// U12: multipart parser denial of service (field names, part counts, nesting).
//
// Every multer advisory of 2026 lives in the multipart parser; a route that
// accepts multipart inherits all of them.
//
// Stopped by: uploads.ts `receive`, which accepts application/octet-stream
//   only and refuses anything else before the grant is spent or a byte read.
//   There is no multipart parser in the package.
// Learn: The attack table, U12 (/uploads/learn/attacks/#u12)
import { describe, expect, it } from 'vitest';

import { bodyOf, PDF, rig } from '../support';

describe('U12 multipart-content-type-refused', () => {
  for (const contentType of [
    'multipart/form-data; boundary=----x',
    'application/x-www-form-urlencoded',
    'application/json',
    'text/plain',
    undefined,
  ]) {
    it(`refuses ${String(contentType)} without reading the body or spending the grant`, async () => {
      const r = await rig();

      const intent = await r.uploads.intent(r.document, {
        principalId: 'u',
        scope: 't',
        size: PDF.length,
        type: 'application/pdf',
      });

      if (!intent.ok) throw new Error(intent.reason);

      const body = bodyOf(PDF);

      expect(
        await r.uploads.receive(r.document, {
          grant: intent.grant,
          contentType,
          contentLength: PDF.length,
          body,
        }),
      ).toEqual({
        ok: false,
        reason: 'media_type',
      });

      expect(body.readableFlowing).toBeNull();
      expect(r.grants.size).toBe(1);
    });
  }

  it('accepts octet-stream with parameters and any letter case', async () => {
    const r = await rig();

    const intent = await r.uploads.intent(r.document, {
      principalId: 'u',
      scope: 't',
      size: PDF.length,
      type: 'application/pdf',
    });

    if (!intent.ok) throw new Error(intent.reason);

    const result = await r.uploads.receive(r.document, {
      grant: intent.grant,
      contentType: 'Application/Octet-Stream; charset=binary',
      contentLength: PDF.length,
      body: bodyOf(PDF),
    });

    expect(result.ok).toBe(true);
  });
});
