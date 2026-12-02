/**
 * @noctcore/uploads/clamd: a ClamAV scanner on clamd's INSTREAM protocol,
 * with no dependency.
 *
 * The mistake it exists for is a scanner that fails open or that refuses
 * large files only by accident. Every non-verdict refuses (see `client.ts`),
 * and `streamMaxBytes` must be written out to match clamd's configured
 * `StreamMaxLength` (25M on clamd 0.103, 100M on current Debian builds), so
 * boot can refuse a policy larger than the scanner takes instead of
 * discovering it per upload.
 */
import type { Readable } from 'node:stream';

import { UploadsConfigError } from '../errors';
import type { ScanOptions, Scanner, ScanVerdict } from '../ports/scanner';
import { clamdInstream, clamdPing, type ClamdConnectionOptions, type ClamdTarget } from './client';

export { CLAMD_CHUNK_BYTES, clamdInstream, clamdPing, parseClamdReply } from './client';
export type { ClamdConnectionOptions, ClamdTarget } from './client';

export interface ClamdOptions {
  readonly host: string;
  readonly port: number;
  /** clamd's configured `StreamMaxLength` in bytes. Required: the default differs between versions. */
  readonly streamMaxBytes: number;
  /** Default 2 s. */
  readonly connectTimeoutMs?: number;
  /** Default 30 s. */
  readonly idleTimeoutMs?: number;
  /** Opens the socket; tests substitute one. */
  readonly connect?: ClamdConnectionOptions['connect'];
}

export interface ClamdScanner extends Scanner {
  /** Whether clamd answers PING; for a health probe. */
  ping(): Promise<boolean>;
}

function positiveInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new UploadsConfigError(`clamd ${label} must be a positive whole number`);

  return value;
}

/** A Scanner backed by clamd. Throws at construction for a config it cannot honour. */
export function clamd(options: ClamdOptions): ClamdScanner {
  if (typeof options.host !== 'string' || options.host === '')
    throw new UploadsConfigError('clamd host is required');

  const target: ClamdTarget = { host: options.host, port: positiveInt(options.port, 'port') };
  const streamMaxBytes = positiveInt(options.streamMaxBytes, 'streamMaxBytes');

  const base = {
    connectTimeoutMs: positiveInt(options.connectTimeoutMs ?? 2000, 'connectTimeoutMs'),
    idleTimeoutMs: positiveInt(options.idleTimeoutMs ?? 30_000, 'idleTimeoutMs'),
    ...(options.connect === undefined ? {} : { connect: options.connect }),
  };

  return {
    streamMaxBytes,
    scan(source: Readable, scan: ScanOptions): Promise<ScanVerdict> {
      return clamdInstream(target, source, {
        ...base,
        maxStreamBytes: Math.min(streamMaxBytes, scan.maxBytes),
        ...(scan.signal === undefined ? {} : { signal: scan.signal }),
      });
    },
    ping: () => clamdPing(target, { ...base, maxStreamBytes: streamMaxBytes }),
  };
}
