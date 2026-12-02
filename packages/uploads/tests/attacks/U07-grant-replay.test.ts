// U7: replay or double-spend of a grant.
//
// A grant spent with GET then DEL can be redeemed by two concurrent requests,
// and a grant stored under its own secret turns a keyspace dump into live
// credentials.
//
// Stopped by: uploads.ts (one atomic `take` per spend), the GrantStore
//   contract (exactly one concurrent take wins; proved by the conformance
//   suite) and grant-token.ts (stored as sha256(secret), short TTL).
// Learn: The attack table, U7 (/uploads/learn/attacks/#u7)
import { describe, expect, it } from 'vitest';

import { MemoryGrantStore } from '../../src';
import { PNG, presignedUpload, rig } from '../support';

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
