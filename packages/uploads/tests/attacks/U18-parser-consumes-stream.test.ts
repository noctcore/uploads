// U18: a body parser consumes the upload stream, or CSRF is switched off to
// make uploads work.
//
// Global JSON, urlencoded or multipart parsers read the body before the
// upload route sees it; the usual "fix" is a CSRF exemption for the route.
//
// Stopped by: uploads.ts `receive` takes the raw octet-stream body (a type
// no global parser claims) and never reads a refused body; the grant, not the
// session, is the credential, so the route needs no CSRF exemption. The Nest
// route is proved in packages/uploads-nestjs/tests/proxied-upload.route.test.ts
// and the CSRF half (auth's csrfGate reads headers before any parser) in
// examples/basic/tests/app.test.ts, `upload-route-requires-csrf-header`.
// Learn: The attack table, U18 (/uploads/learn/attacks/#u18)
import { describe, expect, it } from 'vitest';

import { bodyOf, PDF, rig } from '../support';

describe('U18 refused-body-is-never-read', () => {
  it('a refused request leaves the body untouched for the route to discard', async () => {
    const r = await rig();
    const body = bodyOf(PDF);

    const result = await r.uploads.receive(r.document, {
      grant: 'x'.repeat(43),
      contentType: 'application/json',
      contentLength: PDF.length,
      body,
    });

    expect(result).toEqual({ ok: false, reason: 'media_type' });
    expect(body.readableFlowing).toBeNull();
    expect(body.readableLength).toBe(0);
  });

  it('the intent tells the client to send raw octet-stream with an exact length', async () => {
    const r = await rig();

    const intent = await r.uploads.intent(r.document, {
      principalId: 'u',
      scope: 't',
      size: PDF.length,
      type: 'application/pdf',
    });

    expect(intent.ok && intent.upload).toEqual({
      kind: 'proxied',
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(PDF.length) },
    });
  });
});
