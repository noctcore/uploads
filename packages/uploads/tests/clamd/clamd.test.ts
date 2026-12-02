// The clamd INSTREAM client against a fake clamd on a local socket: every way
// to not get a verdict refuses (fail closed).
//
// Stopped by: clamd/client.ts (typed `unavailable` verdicts, a clean reply
//   before the terminator is not believed, the stream cap) and clamd/index.ts
//   (the configured StreamMaxLength).
// Learn: The attack table, U9 (/uploads/learn/attacks/#u9)
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import { UploadsConfigError } from '../../src';
import { clamd, parseClamdReply } from '../../src/clamd';
import { EICAR } from '../support';

type Behaviour = (socket: Socket, received: () => Buffer) => void;

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

/** A fake clamd: collects the INSTREAM frames, then answers per `behaviour`. */
async function fakeClamd(behaviour: Behaviour): Promise<number> {
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);

    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
    });

    socket.on('error', () => undefined);
    behaviour(socket, () => buffer);
  });

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return (server.address() as AddressInfo).port;
}

/** Parse the frames after `zINSTREAM\0`; null until the zero-length terminator arrived. */
function payloadOf(buffer: Buffer): Buffer | null {
  const command = 'zINSTREAM\0';

  if (buffer.length < command.length) return null;

  let offset = command.length;
  const parts: Buffer[] = [];

  while (offset + 4 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);

    offset += 4;

    if (length === 0) return Buffer.concat(parts);
    if (offset + length > buffer.length) return null;

    parts.push(buffer.subarray(offset, offset + length));
    offset += length;
  }

  return null;
}

/** Answer like clamd once the stream terminator arrives: FOUND for EICAR, OK otherwise. */
const realistic: Behaviour = (socket, received) => {
  socket.on('data', () => {
    const payload = payloadOf(received());

    if (payload === null) return;

    socket.end(
      payload.includes(Buffer.from(EICAR))
        ? 'stream: Eicar-Test-Signature FOUND\0'
        : 'stream: OK\0',
    );
  });
};

const scanner = (port: number, overrides: Partial<Parameters<typeof clamd>[0]> = {}) =>
  clamd({
    host: '127.0.0.1',
    port,
    streamMaxBytes: 1024 * 1024,
    connectTimeoutMs: 500,
    idleTimeoutMs: 300,
    ...overrides,
  });

const source = (bytes: Uint8Array | string) => Readable.from([Buffer.from(bytes)]);

describe('clamd scanner', () => {
  it('answers clean for clean bytes and infected with the signature for EICAR', async () => {
    const port = await fakeClamd(realistic);

    expect(await scanner(port).scan(source('hello'), { maxBytes: 1000 })).toEqual({
      kind: 'clean',
    });

    expect(await scanner(port).scan(source(EICAR), { maxBytes: 1000 })).toEqual({
      kind: 'infected',
      signature: 'Eicar-Test-Signature',
    });
  });

  it('streams large sources in bounded chunks and delivers every byte', async () => {
    let seen = 0;

    const port = await fakeClamd((socket, received) => {
      socket.on('data', () => {
        const payload = payloadOf(received());

        if (payload === null) return;

        seen = payload.length;
        socket.end('stream: OK\0');
      });
    });

    const big = new Uint8Array(300 * 1024).fill(7);

    expect(await scanner(port).scan(source(big), { maxBytes: big.length })).toEqual({
      kind: 'clean',
    });

    expect(seen).toBe(big.length);
  });

  it('refuses when nothing listens (connect_failed)', async () => {
    const port = await fakeClamd(() => undefined);

    await new Promise((resolve) => servers.pop()?.close(resolve));

    expect(await scanner(port).scan(source('x'), { maxBytes: 10 })).toEqual({
      kind: 'unavailable',
      reason: 'connect_failed',
    });
  });

  it('refuses when clamd goes quiet (timeout)', async () => {
    const port = await fakeClamd(() => undefined);

    expect(await scanner(port).scan(source('x'), { maxBytes: 10 })).toEqual({
      kind: 'unavailable',
      reason: 'timeout',
    });
  });

  it('refuses when clamd drops the connection (connection_closed)', async () => {
    const port = await fakeClamd((socket) => socket.destroy());

    expect((await scanner(port).scan(source('x'), { maxBytes: 10 })).kind).toBe('unavailable');
  });

  it('refuses a source over the policy or the scanner limit (too_large) without sending it all', async () => {
    const port = await fakeClamd(realistic);

    expect(await scanner(port).scan(source(new Uint8Array(2048)), { maxBytes: 1024 })).toEqual({
      kind: 'unavailable',
      reason: 'too_large',
    });

    expect(
      await scanner(port, { streamMaxBytes: 100 }).scan(source(new Uint8Array(200)), {
        maxBytes: 1024,
      }),
    ).toEqual({
      kind: 'unavailable',
      reason: 'too_large',
    });
  });

  it("refuses clamd's own size limit error and any unknown reply", async () => {
    const sizeError = await fakeClamd((socket) =>
      socket.end('INSTREAM size limit exceeded. ERROR\0'),
    );

    const garbage = await fakeClamd((socket) => socket.end('hello there\0'));

    expect(await scanner(sizeError).scan(source('x'), { maxBytes: 10 })).toEqual({
      kind: 'unavailable',
      reason: 'too_large',
    });

    expect(await scanner(garbage).scan(source('x'), { maxBytes: 10 })).toEqual({
      kind: 'unavailable',
      reason: 'unexpected_reply',
    });
  });

  it('does not believe a clean reply that arrives before the stream terminator', async () => {
    const port = await fakeClamd((socket) => {
      socket.once('data', () => socket.end('stream: OK\0'));
    });

    let pushes = 0;

    const slow = new Readable({
      read() {
        pushes += 1;

        if (pushes > 20) this.push(null);
        else setTimeout(() => this.push(Buffer.alloc(1024, 1)), 5);
      },
    });

    expect(await scanner(port).scan(slow, { maxBytes: 1024 * 1024 })).toEqual({
      kind: 'unavailable',
      reason: 'unexpected_reply',
    });
  });

  it('does not believe stream: OK without its NUL, cut off by a close or a reset', async () => {
    const closed = await fakeClamd((socket, received) => {
      socket.on('data', () => {
        if (payloadOf(received()) !== null) socket.end('stream: OK');
      });
    });

    const reset = await fakeClamd((socket, received) => {
      socket.on('data', () => {
        if (payloadOf(received()) === null) return;

        socket.write('stream: OK', () => socket.resetAndDestroy());
      });
    });

    for (const port of [closed, reset]) {
      expect(await scanner(port).scan(source('hello'), { maxBytes: 1000 })).toEqual({
        kind: 'unavailable',
        reason: 'connection_closed',
      });
    }
  });

  it('gives up on a reply longer than 4 KiB that never ends instead of buffering it', async () => {
    const port = await fakeClamd((socket, received) => {
      socket.on('data', () => {
        if (payloadOf(received()) !== null) socket.write('A'.repeat(5000));
      });
    });

    expect(
      await scanner(port, { idleTimeoutMs: 2000 }).scan(source('hello'), { maxBytes: 1000 }),
    ).toEqual({ kind: 'unavailable', reason: 'unexpected_reply' });
  });

  it('refuses a source that errors (source_error) and one that stalls (source_stalled)', async () => {
    const port = await fakeClamd(realistic);

    const broken = new Readable({
      read() {
        this.destroy(new Error('client went away'));
      },
    });

    const stalled = new Readable({ read: () => undefined });

    expect(await scanner(port).scan(broken, { maxBytes: 10 })).toEqual({
      kind: 'unavailable',
      reason: 'source_error',
    });

    expect(await scanner(port).scan(stalled, { maxBytes: 10 })).toEqual({
      kind: 'unavailable',
      reason: 'source_stalled',
    });
  });

  it('refuses when the caller aborts', async () => {
    const port = await fakeClamd(() => undefined);
    const controller = new AbortController();

    const pending = scanner(port, { idleTimeoutMs: 5000 }).scan(
      new Readable({ read: () => undefined }),
      { maxBytes: 10, signal: controller.signal },
    );

    setTimeout(() => controller.abort(), 20);
    expect(await pending).toEqual({ kind: 'unavailable', reason: 'aborted' });
  });

  it('pings', async () => {
    const pong = await fakeClamd((socket) => socket.on('data', () => socket.end('PONG\0')));
    const silent = await fakeClamd(() => undefined);

    expect(await scanner(pong).ping()).toBe(true);
    expect(await scanner(silent).ping()).toBe(false);
  });

  it('refuses a config without streamMaxBytes, port or host', () => {
    expect(() => clamd({ host: 'clamd', port: 3310 } as never)).toThrow(UploadsConfigError);
    expect(() => clamd({ host: 'clamd', port: 0, streamMaxBytes: 10 })).toThrow(UploadsConfigError);
    expect(() => clamd({ host: '', port: 3310, streamMaxBytes: 10 })).toThrow(UploadsConfigError);
  });
});

describe('parseClamdReply', () => {
  it('maps every reply shape', () => {
    expect(parseClamdReply('stream: OK\0')).toEqual({ kind: 'clean' });

    expect(parseClamdReply('stream: Win.Test.EICAR_HDB-1 FOUND\0')).toEqual({
      kind: 'infected',
      signature: 'Win.Test.EICAR_HDB-1',
    });

    expect(parseClamdReply('stream: <script>x FOUND')).toEqual({
      kind: 'infected',
      signature: 'scriptx',
    });

    expect(parseClamdReply('')).toEqual({ kind: 'unavailable', reason: 'connection_closed' });
    expect(parseClamdReply('Some ERROR')).toEqual({ kind: 'unavailable', reason: 'scanner_error' });

    expect(parseClamdReply('stream: OK')).toEqual({
      kind: 'unavailable',
      reason: 'connection_closed',
    });

    expect(parseClamdReply('stream: OK\0stream: OK')).toEqual({
      kind: 'unavailable',
      reason: 'unexpected_reply',
    });

    expect(parseClamdReply('stream: OK extra')).toEqual({
      kind: 'unavailable',
      reason: 'unexpected_reply',
    });
  });
});
