// U1: an oversized body to exhaust memory or disk (proxied shape).
//
// A Content-Length header is a claim: the body may be longer, shorter or
// never end, and a chunked body has no length at all.
//
// Stopped by: uploads.ts `receive` (exact Content-Length equal to the declared
//   size, chunked refused) and stream-guard.ts (the counter fails the stream on
//   the first byte past the declared size).
// Learn: The attack table, U1 (/uploads/learn/attacks/#u1)
import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { UploadsUnavailableError, UploadsUsageError } from '../../src';
import { bodyOf, PDF, rig, sizes } from '../support';

async function proxiedGrant(size: number) {
  const r = await rig();

  const intent = await r.uploads.intent(r.document, {
    principalId: 'user-1',
    scope: 'tenant-1',
    size,
    type: 'application/pdf',
  });

  if (!intent.ok) throw new Error(intent.reason);

  return { r, grant: intent.grant };
}

describe('U1 oversize-stream-aborts-at-declared-length', () => {
  it('stops reading an endless body one chunk past the declared size and stores nothing', async () => {
    const { r, grant } = await proxiedGrant(PDF.length);
    let pulled = 0;
    const chunk = Buffer.alloc(1024, 0x41);

    chunk.set(PDF, 0);

    const endless = new Readable({
      read() {
        pulled += chunk.length;
        this.push(chunk);
      },
    });

    const result = await r.uploads.receive(r.document, {
      grant,
      contentType: 'application/octet-stream',
      contentLength: String(PDF.length),
      body: endless,
    });

    expect(result).toEqual({ ok: false, reason: 'length' });
    // Read-ahead is bounded by the stream buffers (the source's and the
    // guard's high-water marks), never by the body; and reading stops.
    const bound = 2 * endless.readableHighWaterMark + chunk.length;
    const pulledAtRefusal = pulled;

    expect(pulled).toBeLessThanOrEqual(bound);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pulled).toBe(pulledAtRefusal);
    expect(r.store.keys()).toEqual([]);
    // Cut off at the first chunk past the declared size: a lower bound of what was coming.
    expect(sizes(r)).toEqual({ declaredBytes: PDF.length, actualBytes: chunk.length });
    endless.destroy();
  });

  it('refuses a body shorter than declared and stores nothing', async () => {
    const { r, grant } = await proxiedGrant(PDF.length + 10);

    const result = await r.uploads.receive(r.document, {
      grant,
      contentType: 'application/octet-stream',
      contentLength: String(PDF.length + 10),
      body: bodyOf(PDF),
    });

    expect(result).toEqual({ ok: false, reason: 'length' });
    expect(r.store.keys()).toEqual([]);
    expect(sizes(r)).toEqual({ declaredBytes: PDF.length + 10, actualBytes: PDF.length });
  });

  it('refuses transfer-encoding even with a Content-Length that matches the declared size', async () => {
    const { r, grant } = await proxiedGrant(PDF.length);

    expect(
      await r.uploads.receive(r.document, {
        grant,
        contentType: 'application/octet-stream',
        contentLength: String(PDF.length),
        transferEncoding: 'chunked',
        body: bodyOf(PDF),
      }),
    ).toEqual({ ok: false, reason: 'length' });

    expect(r.store.keys()).toEqual([]);
    // Refused before the grant was read or a byte counted.
    expect(sizes(r)).toEqual({ declaredBytes: null, actualBytes: null });
  });

  it('refuses a chunked body and a missing or different Content-Length', async () => {
    const { r, grant } = await proxiedGrant(PDF.length);
    const base = { grant, contentType: 'application/octet-stream', body: bodyOf(PDF) };

    expect(
      await r.uploads.receive(r.document, {
        ...base,
        contentLength: undefined,
        transferEncoding: 'chunked',
      }),
    ).toEqual({
      ok: false,
      reason: 'length',
    });

    expect(await r.uploads.receive(r.document, { ...base, contentLength: undefined })).toEqual({
      ok: false,
      reason: 'length',
    });

    expect(await r.uploads.receive(r.document, { ...base, contentLength: '1e3' })).toEqual({
      ok: false,
      reason: 'length',
    });

    // No exact length: nothing was measured and no grant was read.
    for (const event of r.audit.ofType('upload.refused'))
      expect(event).toMatchObject({ declaredBytes: null, actualBytes: null });

    expect(r.audit.ofType('upload.refused')).toHaveLength(3);

    expect(
      await r.uploads.receive(r.document, { ...base, contentLength: String(PDF.length + 1) }),
    ).toStrictEqual({
      ok: false,
      reason: 'length',
    });

    expect(sizes(r)).toEqual({ declaredBytes: PDF.length, actualBytes: PDF.length + 1 });
  });

  it("reports the guard's own count, whatever error the store surfaced", async () => {
    const surfaced = [
      new Error('body is 9999 bytes, expected 1'),
      new UploadsUnavailableError('object_store', 'socket hang up after 9999 bytes'),
    ];

    for (const error of surfaced) {
      const { r, grant } = await proxiedGrant(PDF.length);

      r.store.putStream = async (_key, stream) => {
        await stream.toArray().catch(() => undefined);

        throw error;
      };

      const result = await r.uploads.receive(r.document, {
        grant,
        contentType: 'application/octet-stream',
        contentLength: PDF.length,
        body: bodyOf(new Uint8Array(PDF.length + 7)),
      });

      expect(result).toStrictEqual({ ok: false, reason: 'length' });
      expect(sizes(r)).toEqual({ declaredBytes: PDF.length, actualBytes: PDF.length + 7 });
    }
  });

  it('reports no count when the store failed over a body that was fine', async () => {
    const { r, grant } = await proxiedGrant(PDF.length);

    r.store.putStream = async (_key, stream) => {
      await stream.toArray();

      throw new UploadsUsageError('key is not storable');
    };

    await r.uploads.receive(r.document, {
      grant,
      contentType: 'application/octet-stream',
      contentLength: PDF.length,
      body: bodyOf(PDF),
    });

    expect(sizes(r)).toEqual({ declaredBytes: PDF.length, actualBytes: null });
  });

  it('accepts a body of exactly the declared length', async () => {
    const { r, grant } = await proxiedGrant(PDF.length);

    const result = await r.uploads.receive(r.document, {
      grant,
      contentType: 'application/octet-stream',
      contentLength: PDF.length,
      body: bodyOf(PDF),
    });

    expect(result).toMatchObject({ ok: true, size: PDF.length, type: 'application/pdf' });
  });
});
