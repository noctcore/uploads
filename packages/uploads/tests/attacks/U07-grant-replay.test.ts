// U7: replay or double-spend of a grant.
//
// A grant spent with GET then DEL can be redeemed by two concurrent requests,
// and a grant stored under its own secret turns a keyspace dump into live
// credentials.
//
// A grant put back after a commit that sealed nothing (the client committed
// before its PUT finished, or a port was down) must not become a second
// credential: it is put back only by the one caller that took it, with its
// original expiry, and only when no sealed copy exists.
//
// Stopped by: uploads.ts (one atomic `take` per spend; `restore` only after
//   a refusal or outage that left nothing sealed), the GrantStore contract
//   (exactly one concurrent take wins; a taken id is free for `create`;
//   proved by the conformance suite) and grant-token.ts (stored as
//   sha256(secret), short TTL).
// Learn: The attack table, U7 (/uploads/learn/attacks/#u7)
import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { MemoryGrantStore, type PresignedUpload } from '../../src';
import { avatarIntent, PNG, presignedUpload, rig, stagingKeys } from '../support';

describe('U7 grant-spent-once-under-concurrency', () => {
  it('of 20 concurrent commits of one grant exactly one is accepted', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        r.uploads.commit(r.avatar, { grant, principalId: 'user-1' }),
      ),
    );

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok && result.reason === 'expired')).toHaveLength(19);
    expect(r.store.keys().filter((key) => key.startsWith('avatars/'))).toHaveLength(1);
  });

  it('never stores the grant secret, only its sha256', async () => {
    const r = await rig();
    const ids: string[] = [];
    const create = MemoryGrantStore.prototype.create;

    r.grants.create = function (this: MemoryGrantStore, id, record, ttl) {
      ids.push(id, record);

      return create.call(this, id, record, ttl);
    };

    const intent = await r.uploads.intent(r.avatar, {
      principalId: 'user-1',
      scope: 'user-1',
      size: PNG.length,
      type: 'image/png',
      md5: 'AAAAAAAAAAAAAAAAAAAAAA==',
    });

    expect(intent.ok).toBe(true);
    expect(ids[0]).toMatch(/^[0-9a-f]{64}$/u);
    expect(ids.join(' ')).not.toContain(intent.ok ? intent.grant : 'x');
  });

  it('a grant past its TTL is refused', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    r.clock.advance(5 * 60_000 + 1);

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('a malformed or guessed grant is refused without touching the store', async () => {
    const r = await rig();

    for (const grant of ['', 'x', 'a'.repeat(43), '../../etc', null as unknown as string]) {
      expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
        ok: false,
        reason: 'expired',
      });
    }
  });
});

describe('U7 put-back-grant-is-not-a-replay', () => {
  it('of 20 concurrent early commits one puts the grant back; after the PUT one of 20 commits wins', async () => {
    const r = await rig();
    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG));

    if (!intent.ok) throw new Error('intent refused');

    const commit = () => r.uploads.commit(r.avatar, { grant: intent.grant, principalId: 'user-1' });
    const early = await Promise.all(Array.from({ length: 20 }, commit));

    expect(early.filter((result) => !result.ok && result.reason === 'missing')).toHaveLength(1);
    expect(early.filter((result) => !result.ok && result.reason === 'expired')).toHaveLength(19);
    expect(r.audit.ofType('grant.restored')).toHaveLength(1);

    await r.store.send(intent.upload as PresignedUpload, { body: PNG });

    const late = await Promise.all(Array.from({ length: 20 }, commit));

    expect(late.filter((result) => result.ok)).toHaveLength(1);
    expect(r.store.keys().filter((key) => key.startsWith('avatars/'))).toHaveLength(1);
    expect(await commit()).toEqual({ ok: false, reason: 'expired' });
  });

  it('an accepted commit never puts its grant back, even when a later call fails', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toMatchObject({
      ok: true,
    });

    r.store.head = () => Promise.reject(new Error('store down'));

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'expired',
    });

    expect(r.audit.ofType('grant.restored')).toEqual([]);
  });

  it('an outage racing concurrent commits seals at most once', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    let failures = 1;

    r.scanner.setVerdict(() => {
      if (failures > 0) {
        failures -= 1;

        return { kind: 'unavailable', reason: 'timeout' };
      }

      return { kind: 'clean' };
    });

    const commit = () =>
      r.uploads.commit(r.avatar, { grant, principalId: 'user-1' }).catch((error: unknown) => error);

    const first = await Promise.all(Array.from({ length: 10 }, commit));
    const after = await Promise.all(Array.from({ length: 10 }, commit));
    const accepted = [...first, ...after].filter((result) => (result as { ok?: boolean }).ok);

    expect(accepted).toHaveLength(1);
    expect(r.store.keys().filter((key) => key.startsWith('avatars/'))).toHaveLength(1);
  });

  it('a put back grant re-runs every check: bytes swapped under the staging key are refused', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    r.scanner.setVerdict({ kind: 'unavailable', reason: 'timeout' });

    await expect(
      r.uploads.commit(r.avatar, { grant, principalId: 'user-1' }),
    ).rejects.toMatchObject({ retryable: true });

    // The staging key is the only place the put back grant reads from; an
    // overwrite there (a store whose presigned form can be reused) is checked
    // again from the start on a new sealed copy.
    const [staging = ''] = stagingKeys(r);
    const notPng = new Uint8Array(PNG.length).fill(0x3c);

    await r.store.putStream(staging, Readable.from([Buffer.from(notPng)]), {
      length: notPng.length,
      contentType: 'image/png',
    });

    r.scanner.setVerdict({ kind: 'clean' });

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'signature',
    });

    expect(r.store.keys()).toEqual([]);

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'expired',
    });
  });
});
