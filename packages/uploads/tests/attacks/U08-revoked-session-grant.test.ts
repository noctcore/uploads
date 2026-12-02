// U8: a grant outliving a revoked session.
//
// "Sign out everywhere", a password change or a role change should kill every
// credential minted before it; a bearer grant without a fence stays usable
// until it expires.
//
// Stopped by: uploads.ts `spend` (the session epoch read at mint is read
//   again at commit and at the proxied redeem; any move refuses).
// Learn: The attack table, U8 (/uploads/learn/attacks/#u8)
import { describe, expect, it } from 'vitest';

import { bodyOf, PDF, PNG, presignedUpload, rig } from '../support';

describe('U8 logout-all-kills-outstanding-grant', () => {
  it('refuses a presigned commit after the epoch moved, and deletes the staged bytes', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    r.fence.bump('user-1');

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'expired',
    });

    expect(r.store.keys()).toEqual([]);
    expect(r.audit.ofType('upload.refused')[0]?.detail).toBe('session epoch moved');
  });

  it('refuses a proxied upload after the epoch moved, before reading the body', async () => {
    const r = await rig();

    const intent = await r.uploads.intent(r.document, {
      principalId: 'user-1',
      scope: 't',
      size: PDF.length,
      type: 'application/pdf',
    });

    if (!intent.ok) throw new Error(intent.reason);

    r.fence.bump('user-1');

    const body = bodyOf(PDF);

    const result = await r.uploads.receive(r.document, {
      grant: intent.grant,
      contentType: 'application/octet-stream',
      contentLength: PDF.length,
      body,
    });

    expect(result).toEqual({ ok: false, reason: 'expired' });
    expect(body.readableFlowing).toBeNull();
    expect(r.store.keys()).toEqual([]);
  });

  it("another principal's epoch moving does not touch this grant", async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    r.fence.bump('user-2');
    expect((await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).ok).toBe(true);
  });
});
