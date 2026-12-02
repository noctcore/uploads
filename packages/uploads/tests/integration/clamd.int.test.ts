// The clamd scanner against the real daemon: the compose clamd runs the
// shipped engine with a one-line signature set (docker/clamd), so this
// proves the INSTREAM exchange, the verdict parsing and the stream limit on
// a real clamd. It does not prove what the real signature feed detects.
import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { clamd } from '../../src/clamd';

const HOST = process.env['CLAMD_HOST'];
const PORT = Number(process.env['CLAMD_PORT'] ?? '3410');
/** docker/clamd/clamd.conf `StreamMaxLength 2M`. */
const STREAM_MAX = 2 * 1024 * 1024;

if (process.env['UPLOADS_REQUIRE_SERVICES'] === '1' && HOST === undefined)
  throw new Error('UPLOADS_REQUIRE_SERVICES=1 but CLAMD_HOST is not set.');

// The EICAR test file, joined from two halves so this source is not itself a sample.
const EICAR = Buffer.from(
  ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''),
  'latin1',
);

const scan = (scanner: ReturnType<typeof clamd>, bytes: Buffer, maxBytes = STREAM_MAX) =>
  scanner.scan(Readable.from([bytes]), { maxBytes });

(HOST === undefined ? describe.skip : describe)('clamd on the real daemon', () => {
  const scanner = clamd({ host: HOST ?? '', port: PORT, streamMaxBytes: STREAM_MAX });

  it('answers PING', async () => {
    expect(await scanner.ping()).toBe(true);
  });

  it('judges clean bytes clean', async () => {
    expect(await scan(scanner, Buffer.from('plain bytes, nothing to find'))).toEqual({
      kind: 'clean',
    });
  });

  it('finds the EICAR test file, alone and after other bytes, and names the signature', async () => {
    for (const bytes of [EICAR, Buffer.concat([Buffer.alloc(100_000, 0x41), EICAR])]) {
      expect(await scan(scanner, bytes)).toEqual({
        kind: 'infected',
        signature: 'Uploads.Test.EICAR.UNOFFICIAL',
      });
    }
  });

  it("is unavailable (fail closed) when the stream passes clamd's own StreamMaxLength", async () => {
    // A client configured above clamd's limit: clamd refuses, the scan does not pass.
    const loose = clamd({ host: HOST ?? '', port: PORT, streamMaxBytes: 8 * 1024 * 1024 });
    const verdict = await scan(loose, Buffer.alloc(STREAM_MAX + 1024, 0x41), 8 * 1024 * 1024);

    expect(verdict).toEqual({ kind: 'unavailable', reason: 'too_large' });
  });

  it('is unavailable when nothing listens', async () => {
    const nowhere = clamd({ host: '127.0.0.1', port: 9, streamMaxBytes: STREAM_MAX });

    expect(await scan(nowhere, Buffer.from('x'))).toEqual({
      kind: 'unavailable',
      reason: 'connect_failed',
    });
  });
});
