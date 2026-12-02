// U10: unchecked bytes left in the bucket (abandoned uploads, orphans).
//
// A presigned upload that is never committed, or a presigned URL reused after
// the commit, leaves bytes nobody checked; a row deleted without its object
// leaves a file nobody owns.
//
// Stopped by: the staging prefix (nothing serves it), the production boot
//   check for a lifecycle rule on stage/ (boot.ts), sweeps.ts `sweepStaged`
//   (backs the rule up) and `reconcile` (unclaimed sealed objects).
// Learn: The attack table, U10 (/uploads/learn/attacks/#u10)
import { describe, expect, it } from 'vitest';

import { hours, minutes, type PresignedUpload } from '../../src';
import { avatarIntent, PNG, presignedUpload, rig, stagingKeys } from '../support';

describe('U10 staged-object-swept-after-ttl', () => {
  it('deletes a staged object older than the longest grant TTL plus 1 h, keeps a younger one', async () => {
    const r = await rig();
    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG));

    if (!intent.ok) throw new Error(intent.reason);

    await r.store.send(intent.upload as PresignedUpload, { body: PNG });

    const [old] = stagingKeys(r);

    r.clock.advance(minutes(5) + hours(1) + 1);
    await presignedUpload(r, PNG);

    const result = await r.uploads.sweepStaged();

    expect(result).toMatchObject({ listed: 2, deleted: 1, kept: 1, failed: 0, truncated: false });
    expect(r.store.keys()).not.toContain(old);
    expect(stagingKeys(r)).toHaveLength(1);
  });

  it('reports a truncated staged listing', async () => {
    const r = await rig();

    for (let i = 0; i < 3; i += 1) await presignedUpload(r, PNG);

    expect((await r.uploads.sweepStaged({ limit: 2 })).truncated).toBe(true);
  });
});

describe('U10 orphan-reconciled-when-armed', () => {
  it('deletes an old sealed object nothing claims, keeps the claimed one', async () => {
    const r = await rig();
    const keys: string[] = [];

    for (let i = 0; i < 2; i += 1) {
      const result = await r.uploads.commit(r.avatar, {
        grant: await presignedUpload(r, PNG),
        principalId: 'user-1',
      });

      if (result.ok) keys.push(result.key);
    }

    r.clock.advance(hours(25));

    const claimIndex = {
      claimed: async (batch: readonly string[]) => new Set(batch.filter((key) => key === keys[0])),
    };

    const result = await r.uploads.reconcile(r.avatar, { claimIndex, armed: true });

    expect(result).toMatchObject({ listed: 2, claimed: 1, orphans: 1, deleted: 1, armed: true });
    expect(r.store.keys()).toEqual([keys[0]]);
  });
});
