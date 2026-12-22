// U2: an oversized object through a presigned URL.
//
// A presigned PUT that signs only the Content-Type lets the client upload any
// size; a size in the intent is only a claim.
//
// Stopped by: the store-enforced bind (POST content-length-range or a signed
//   content-length on PUT, proved per store by the conformance suite) and
//   seal.ts, which re-checks the stored size at commit.
// Learn: The attack table, U2 (/uploads/learn/attacks/#u2)
import { describe, expect, it } from 'vitest';

import type { PresignedUpload } from '../../src';
import { avatarIntent, PNG, presignedUpload, rig, sizes, stagingKeys } from '../support';

describe('U2 commit-refuses-size-mismatch', () => {
  it('refuses at commit when the staged object is not the declared size, and deletes it', async () => {
    const r = await rig();
    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG));

    if (!intent.ok) throw new Error(intent.reason);

    // A store that failed to enforce the bind: the object is larger than declared.
    const staging = (intent.upload as PresignedUpload & { kind: 'put' }).url;

    expect(staging).toMatch(/^memory:/u);
    await r.store.send(intent.upload as PresignedUpload, { body: PNG });
    const [key] = stagingKeys(r);

    r.store.write(key as string, new Uint8Array([...PNG, ...new Uint8Array(1000)]), 'image/png');

    expect(
      await r.uploads.commit(r.avatar, { grant: intent.grant, principalId: 'user-1' }),
    ).toStrictEqual({ ok: false, reason: 'size' });

    expect(r.store.keys()).toEqual([]);
    expect(sizes(r)).toEqual({ declaredBytes: PNG.length, actualBytes: PNG.length + 1000 });
  });

  it('refuses a sealed copy that is not the declared size, and reports its size', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const copy = r.store.copy.bind(r.store);

    r.store.copy = async (from, to, options) => {
      const copied = await copy(from, to, options);

      r.store.write(to, new Uint8Array(PNG.length + 3), 'image/png');

      return copied;
    };

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toStrictEqual({
      ok: false,
      reason: 'size',
    });

    expect(sizes(r)).toEqual({ declaredBytes: PNG.length, actualBytes: PNG.length + 3 });
  });

  it('the store refuses a body longer than the signed length (store-refuses-oversize-put)', async () => {
    const r = await rig();
    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG));

    if (!intent.ok) throw new Error(intent.reason);

    const big = new Uint8Array(PNG.length * 4);

    const sent = await r.store.send(intent.upload as PresignedUpload, {
      body: big,
      headers: { 'Content-Length': String(big.length) },
    });

    expect(sent.status).toBe(403);
    expect(r.store.keys()).toEqual([]);
  });

  it('the store refuses a body longer than the POST policy range (store-refuses-oversize-post)', async () => {
    const r = await rig({ store: { presign: 'post-policy' } });
    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG));

    if (!intent.ok) throw new Error(intent.reason);

    expect(intent.upload.kind).toBe('post');

    expect(
      (
        await r.store.send(intent.upload as PresignedUpload, {
          body: new Uint8Array(PNG.length + 1),
        })
      ).status,
    ).toBe(400);

    expect(r.store.keys()).toEqual([]);
  });

  it('refuses an intent above maxBytes before any grant exists', async () => {
    const r = await rig();

    expect(
      await r.uploads.intent(r.avatar, avatarIntent(PNG, { size: 5 * 1024 * 1024 + 1 })),
    ).toEqual({ ok: false, reason: 'size' });

    expect(r.grants.size).toBe(0);
    expect(r.audit.ofType('intent.refused')[0]?.declaredBytes).toBe(5 * 1024 * 1024 + 1);
  });

  it('a correctly sized upload commits', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toMatchObject({
      ok: true,
      size: PNG.length,
    });
  });
});
