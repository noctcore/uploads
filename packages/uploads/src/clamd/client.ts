/**
 * A clamd client speaking the daemon's own TCP protocol, INSTREAM and PING,
 * with no shelling out and no dependency.
 *
 *   zINSTREAM\0  then  <uint32 BE length><bytes>  repeated  then  <uint32 0>
 *   reply: "stream: OK\0" | "stream: <signature> FOUND\0" | "<message> ERROR\0"
 *
 *   zPING\0  reply: "PONG\0"
 *
 * The `z` prefix asks for NUL-terminated replies, which is how the end of a
 * reply is recognised without waiting for the connection to close.
 *
 * The mistake it exists for is a scanner integration that fails open: a
 * timeout, a dropped connection, a size limit or a reply nobody parsed that
 * ends up storing the file. Every failure to get a verdict here is a verdict
 * of its own (`unavailable`, with the reason), never an exception, and a
 * `clean` that arrived before the whole stream went out is not believed.
 */
import { connect as netConnect, type Socket } from 'node:net';
import type { Readable } from 'node:stream';

import type { ScanUnavailableReason, ScanVerdict } from '../ports/scanner';

/** Bytes per INSTREAM chunk. clamd has no per-chunk limit; this bounds one socket write. */
export const CLAMD_CHUNK_BYTES = 64 * 1024;

const MAX_SIGNATURE_LENGTH = 128;
const MAX_REPLY_BYTES = 4096;
const INSTREAM_COMMAND = Buffer.from('zINSTREAM\0', 'latin1');
const PING_COMMAND = Buffer.from('zPING\0', 'latin1');
const END_OF_STREAM = Buffer.alloc(4);

export interface ClamdTarget {
  readonly host: string;
  readonly port: number;
}

export interface ClamdConnectionOptions {
  /** Time allowed to open the TCP connection. */
  readonly connectTimeoutMs: number;
  /** Socket inactivity budget once connected: while streaming and while waiting for the verdict. */
  readonly idleTimeoutMs: number;
  /**
   * The most bytes sent in one INSTREAM, matched to clamd's `StreamMaxLength`.
   * A longer source is refused before clamd would refuse it.
   */
  readonly maxStreamBytes: number;
  /** Opens the socket; tests substitute one. Defaults to `net.connect`. */
  readonly connect?: (target: ClamdTarget) => Socket;
  readonly signal?: AbortSignal;
}

const unavailable = (reason: ScanUnavailableReason): ScanVerdict => ({
  kind: 'unavailable',
  reason,
});

/** A signature name as it may go into an audit row: printable and bounded. */
function sanitizeSignature(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._:/-]/gu, '').slice(0, MAX_SIGNATURE_LENGTH);

  return cleaned === '' ? 'unknown' : cleaned;
}

/**
 * Turn one clamd INSTREAM reply into a verdict. Anything unrecognised refuses,
 * and `clean` is believed only from a reply that ends with its NUL terminator:
 * `stream: OK` cut off by a reset or a close is not an answer.
 */
export function parseClamdReply(reply: string): ScanVerdict {
  const end = reply.indexOf('\0');
  const terminated = end !== -1 && reply.slice(end).replace(/\0/gu, '') === '';
  const text = (end === -1 ? reply : reply.slice(0, end)).trim();

  if (text === '') return unavailable('connection_closed');
  if (text === 'stream: OK')
    return terminated
      ? { kind: 'clean' }
      : unavailable(end === -1 ? 'connection_closed' : 'unexpected_reply');

  const found = /^stream: (.+) FOUND$/u.exec(text);

  if (found?.[1] !== undefined) return { kind: 'infected', signature: sanitizeSignature(found[1]) };
  if (/ERROR$/u.test(text))
    return unavailable(/size limit exceeded/iu.test(text) ? 'too_large' : 'scanner_error');

  return unavailable('unexpected_reply');
}

type ConnectionEnd =
  | { readonly kind: 'reply'; readonly text: string }
  | { readonly kind: 'failed'; readonly reason: ScanUnavailableReason };

/**
 * One connection to clamd: connects under a deadline, collects the reply up to
 * its NUL, and settles `ended` exactly once, with the reply or with why there
 * is none. The socket is destroyed as soon as it settles.
 */
class ClamdConnection {
  readonly ended: Promise<ConnectionEnd>;
  readonly connected: Promise<boolean>;
  /** Set while the scan waits on the source: an idle timeout then is the source stalling, not clamd. */
  awaitingSource = false;
  private done = false;
  private readonly socket: Socket;

  constructor(target: ClamdTarget, options: ClamdConnectionOptions) {
    let settle: (end: ConnectionEnd) => void = () => undefined;
    let reply = '';
    let isConnected = false;

    this.ended = new Promise<ConnectionEnd>((resolve) => {
      settle = resolve;
    });

    this.socket = (options.connect ?? defaultConnect)(target);

    const finish = (end: ConnectionEnd): void => {
      if (this.done) return;

      this.done = true;
      clearTimeout(connectTimer);
      options.signal?.removeEventListener('abort', onAbort);
      this.socket.destroy();
      settle(end);
    };

    const onAbort = (): void => finish({ kind: 'failed', reason: 'aborted' });

    const connectTimer = setTimeout(
      () => finish({ kind: 'failed', reason: 'timeout' }),
      options.connectTimeoutMs,
    );

    if (options.signal?.aborted === true) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    this.connected = Promise.race([
      new Promise<boolean>((resolve) => {
        this.socket.once('connect', () => {
          isConnected = true;
          clearTimeout(connectTimer);
          this.socket.setTimeout(options.idleTimeoutMs);
          resolve(true);
        });
      }),
      this.ended.then(() => false),
    ]);

    this.socket.on('timeout', () =>
      finish({ kind: 'failed', reason: this.awaitingSource ? 'source_stalled' : 'timeout' }),
    );

    // A reply is complete only at its NUL (the data handler settles then); an
    // error or a close before it is a dropped connection, whatever came first.
    this.socket.on('error', () =>
      finish({
        kind: 'failed',
        reason: isConnected ? 'connection_closed' : 'connect_failed',
      }),
    );

    this.socket.on('data', (data: Buffer) => {
      reply += data.toString('latin1');

      if (reply.includes('\0')) finish({ kind: 'reply', text: reply });
      else if (reply.length > MAX_REPLY_BYTES)
        finish({ kind: 'failed', reason: 'unexpected_reply' });
    });

    this.socket.on('close', () => finish({ kind: 'failed', reason: 'connection_closed' }));
  }

  get isDone(): boolean {
    return this.done;
  }

  /**
   * Write and wait for the socket to take more. Resolves, never hangs, when the
   * connection ends meanwhile: clamd may answer (an error) and close before the
   * stream is through, and a writer waiting on `drain` would wait forever.
   */
  write(buffer: Buffer): Promise<void> {
    if (this.done || this.socket.write(buffer)) return Promise.resolve();

    return new Promise<void>((resolve) => {
      const onDrain = (): void => resolve();

      this.socket.once('drain', onDrain);

      void this.ended.then(() => {
        this.socket.off('drain', onDrain);
        resolve();
      });
    });
  }

  close(): void {
    if (this.done) return;

    this.done = true;
    this.socket.destroy();
  }
}

function defaultConnect(target: ClamdTarget): Socket {
  return netConnect({ host: target.host, port: target.port });
}

function frame(piece: Buffer): Buffer {
  const header = Buffer.alloc(4);

  header.writeUInt32BE(piece.length, 0);

  return Buffer.concat([header, piece]);
}

function verdictOf(end: ConnectionEnd): ScanVerdict {
  return end.kind === 'reply' ? parseClamdReply(end.text) : unavailable(end.reason);
}

/**
 * Stream `source` to clamd and return its verdict. `source` is consumed to
 * its end, or destroyed when the scan stops early.
 */
export async function clamdInstream(
  target: ClamdTarget,
  source: Readable,
  options: ClamdConnectionOptions,
): Promise<ScanVerdict> {
  const connection = new ClamdConnection(target, options);

  if (!(await connection.connected)) {
    source.destroy();

    return verdictOf(await connection.ended);
  }

  await connection.write(INSTREAM_COMMAND);

  const iterator = (source as AsyncIterable<Buffer | string>)[Symbol.asyncIterator]();
  // Resolves when the connection ends, so a source that never yields again
  // cannot hold the scan past the idle budget.
  const connectionEnded = connection.ended.then(() => null);
  let sent = 0;
  let sourceEnded = false;
  let stopped: ScanUnavailableReason | null = null;

  try {
    for (;;) {
      connection.awaitingSource = true;

      const pending = iterator.next();

      // The race may leave it pending; the source is destroyed then and its
      // rejection is expected, not a failure of this scan.
      pending.catch(() => undefined);

      const next = await Promise.race([pending, connectionEnded]);

      connection.awaitingSource = false;

      if (next === null) break;

      if (next.done === true) {
        sourceEnded = true;
        break;
      }

      const bytes = typeof next.value === 'string' ? Buffer.from(next.value) : next.value;

      if (sent + bytes.length > options.maxStreamBytes) {
        stopped = 'too_large';
        break;
      }

      for (
        let offset = 0;
        offset < bytes.length && !connection.isDone;
        offset += CLAMD_CHUNK_BYTES
      ) {
        await connection.write(frame(bytes.subarray(offset, offset + CLAMD_CHUNK_BYTES)));
      }

      sent += bytes.length;

      if (connection.isDone) break;
    }
  } catch {
    stopped = 'source_error';
  }

  connection.awaitingSource = false;

  if (!sourceEnded) source.destroy();

  if (stopped !== null) {
    connection.close();

    return unavailable(stopped);
  }

  // A verdict covers the whole stream only once its terminator went out on a
  // live connection. A reply that came first judged part of the bytes: clean
  // is not believed then (an error or a finding still is).
  const terminated = !connection.isDone;

  await connection.write(END_OF_STREAM);

  const verdict = verdictOf(await connection.ended);

  return verdict.kind === 'clean' && !terminated ? unavailable('unexpected_reply') : verdict;
}

/** Whether clamd answers PING with PONG. False for any other answer or no answer. */
export async function clamdPing(
  target: ClamdTarget,
  options: ClamdConnectionOptions,
): Promise<boolean> {
  const connection = new ClamdConnection(target, options);

  if (await connection.connected) await connection.write(PING_COMMAND);

  const end = await connection.ended;

  return end.kind === 'reply' && end.text === 'PONG\0';
}
