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

import { bodyOf, PDF, rig } from '../support';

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

    expect(
      await r.uploads.receive(r.document, { ...base, contentLength: String(PDF.length + 1) }),
    ).toEqual({
      ok: false,
      reason: 'length',
    });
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
