// U10: unchecked bytes left in the bucket (abandoned uploads, orphans).
//
// A presigned upload that is never committed, or a presigned URL reused after
// the commit, leaves bytes nobody checked; a row deleted without its object
// leaves a file nobody owns.
//
// Stopped by: the staging prefix (nothing serves it), the production boot
//   check for a lifecycle rule on stage/ (boot.ts), sweeps.ts `sweepStaged`
//   (backs the rule up), `reconcile` (unclaimed sealed objects) and seal.ts
//   (a throw after the copy deletes the sealed copy; an outage keeps only the
//   staging object, for the retry with the put back grant, and the sweeps
//   take it when no retry comes).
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

describe('U10 staged-sweep-does-not-starve', () => {
  it('pages past young objects at the front of stage/ to old ones behind them', async () => {
    const r = await rig();
    const young = ['stage/avatar/a/1', 'stage/avatar/a/2', 'stage/avatar/a/3'];
    const old = ['stage/avatar/z/1', 'stage/avatar/z/2'];

    for (const key of old) r.store.write(key, PNG);

    r.clock.advance(minutes(5) + hours(1) + 1);

    for (const key of young) r.store.write(key, PNG);

    // Each run looks at two keys; the third run reaches the old objects.
    const runs = [];

    for (let i = 0; i < 3; i += 1) runs.push(await r.uploads.sweepStaged({ limit: 2 }));

    expect(runs.map((run) => [run.kept, run.deleted, run.resumeAfter])).toEqual([
      [2, 0, 'stage/avatar/a/2'],
      [1, 1, 'stage/avatar/z/1'],
      [0, 1, null],
    ]);

    expect(stagingKeys(r)).toEqual(young);
  });

  it('pages within one run when the limit is above the page size', async () => {
    const r = await rig();

    for (let i = 0; i < 1200; i += 1)
      r.store.write(`stage/avatar/a/${String(i).padStart(4, '0')}`, PNG);

    r.store.write('stage/avatar/z/old', PNG);
    r.store.age('stage/avatar/z/old', new Date(0));

    expect(await r.uploads.sweepStaged({ limit: 5000, startAfter: null })).toMatchObject({
      listed: 1201,
      kept: 1200,
      deleted: 1,
      truncated: false,
      resumeAfter: null,
    });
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

describe('U10 sealed-copy-deleted-on-throw', () => {
  const sealedKeys = (r: Awaited<ReturnType<typeof rig>>) =>
    r.store.keys().filter((key) => key.startsWith('avatars/'));

  const outage = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });

  it('deletes the sealed copy and keeps only the staged object when the store throws on the scan read', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    r.store.open = () => Promise.reject(outage());

    await expect(r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).rejects.toThrow(
      /ECONNRESET/u,
    );

    expect(sealedKeys(r)).toEqual([]);
    expect(stagingKeys(r)).toHaveLength(1);

    r.clock.advance(hours(1) + minutes(6));

    expect((await r.uploads.sweepStaged()).deleted).toBe(1);
    expect(r.store.keys()).toEqual([]);
  });

  it('deletes the sealed copy when the head of the copy or the scanner throws', async () => {
    const r = await rig();
    const head = r.store.head.bind(r.store);

    r.store.head = (key) => (key.startsWith('avatars/') ? Promise.reject(outage()) : head(key));

    await expect(
      r.uploads.commit(r.avatar, { grant: await presignedUpload(r, PNG), principalId: 'user-1' }),
    ).rejects.toThrow(/ECONNRESET/u);

    expect(sealedKeys(r)).toEqual([]);

    r.store.head = head;
    r.scanner.scan = () => Promise.reject(new Error('scanner crashed'));

    await expect(
      r.uploads.commit(r.avatar, { grant: await presignedUpload(r, PNG), principalId: 'user-1' }),
    ).rejects.toThrow(/scanner crashed/u);

    expect(sealedKeys(r)).toEqual([]);
  });

  it('records cleanup.failed when the delete after a throw fails too', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    r.store.open = () => Promise.reject(outage());
    r.store.delete = () => Promise.reject(outage());

    // A sealed copy may remain, so the grant is not put back.
    const failed = r.uploads.commit(r.avatar, { grant, principalId: 'user-1' });

    await expect(failed).rejects.toThrow(/ECONNRESET/u);
    await expect(failed).rejects.toMatchObject({ retryable: false });

    expect(r.audit.ofType('grant.restored')).toEqual([]);

    expect(r.audit.ofType('cleanup.failed').map((event) => event.key)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^avatars\//u)]),
    );
  });
});
