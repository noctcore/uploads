import { describe, expect, it } from 'vitest';

import type { PresignedUpload } from '../../src';
import { md5Base64 } from '../../src/browser';
import { PNG, avatarIntent, rig } from '../support';

describe('md5Base64 with a signed-put store', () => {
  it('gives the md5 an intent takes and the store accepts the upload under', async () => {
    const r = await rig({ store: { presign: 'signed-put' } });
    const md5 = await md5Base64(new Blob([PNG]));
    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG, { md5 }));

    if (!intent.ok) throw new Error(`intent refused: ${intent.reason}`);

    const upload = intent.upload as PresignedUpload;
    const sent = await r.store.send(upload, { body: PNG });

    expect(upload).toMatchObject({ kind: 'put', headers: { 'Content-MD5': md5 } });
    expect(sent.status).toBe(200);

    await expect(
      r.uploads.commit(r.avatar, { grant: intent.grant, principalId: 'user-1' }),
    ).resolves.toMatchObject({ ok: true, size: PNG.length });
  });
});
