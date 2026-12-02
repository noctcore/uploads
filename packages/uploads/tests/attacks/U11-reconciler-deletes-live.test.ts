// U11: the reconciler deletes a live upload.
//
// Between a commit and the app writing its row, a sealed object is claimed
// by nothing; a reconciler without an age floor deletes somebody's upload. A
// database restore brings back rows whose objects a reconciler already
// judged orphans.
//
// Stopped by: sweeps.ts `reconcile` (24 h age floor, undated objects kept,
//   objects written before the newest restore plus 1 h kept, report-only
//   until armed, a per-scope delete cap) and boot.ts (the floor may not be
//   below 12x the longest grant TTL).
// Learn: The attack table, U11 (/uploads/learn/attacks/#u11)
import { describe, expect, it } from 'vitest';

import { hours, minutes, UploadsConfigError } from '../../src';
import { PNG, presignedUpload, rig } from '../support';

const nothingClaimed = { claimed: async () => new Set<string>() };

async function sealedObjects(count: number, restoreMarker?: () => Promise<number | null>) {
  const r = await rig(
    restoreMarker === undefined ? {} : { config: { orphans: { restoreMarker } } },
  );

  for (let i = 0; i < count; i += 1) {
    await r.uploads.commit(r.avatar, {
      grant: await presignedUpload(r, PNG),
      principalId: 'user-1',
    });
  }

  return r;
}

describe('U11 young-object-never-deleted', () => {
  it('keeps an unclaimed object younger than the 24 h floor', async () => {
    const r = await sealedObjects(1);

    r.clock.advance(hours(23));

    expect(
      await r.uploads.reconcile(r.avatar, { claimIndex: nothingClaimed, armed: true }),
    ).toMatchObject({ young: 1, deleted: 0 });

    expect(r.store.keys()).toHaveLength(1);
  });

  it('only reports until armed', async () => {
    const r = await sealedObjects(1);

    r.clock.advance(hours(25));

    expect(
      await r.uploads.reconcile(r.avatar, { claimIndex: nothingClaimed, armed: false }),
    ).toMatchObject({ orphans: 1, deleted: 0, armed: false });

    expect(r.store.keys()).toHaveLength(1);
  });

  it('caps deletes per scope per run', async () => {
    const r = await rig({ config: { orphans: { deleteCapPerScope: 2 } } });

    for (let i = 0; i < 3; i += 1)
      await r.uploads.commit(r.avatar, {
        grant: await presignedUpload(r, PNG),
        principalId: 'user-1',
      });

    r.clock.advance(hours(25));

    expect(
      await r.uploads.reconcile(r.avatar, { claimIndex: nothingClaimed, armed: true }),
    ).toMatchObject({ orphans: 3, deleted: 2, capped: 1 });
  });

  it('keeps an object without a lastModified', async () => {
    const r = await sealedObjects(1);
    const list = r.store.list.bind(r.store);

    r.store.list = async (prefix, limit) => {
      const listing = await list(prefix, limit);

      return {
        ...listing,
        objects: listing.objects.map((object) => ({ ...object, lastModified: null })),
      };
    };

    r.clock.advance(hours(48));

    expect(
      await r.uploads.reconcile(r.avatar, { claimIndex: nothingClaimed, armed: true }),
    ).toMatchObject({ undated: 1, deleted: 0 });
  });

  it('refuses at boot an age floor below 12x the longest grant TTL', async () => {
    await expect(rig({ config: { orphans: { ageFloor: minutes(59) } } })).rejects.toThrow(
      UploadsConfigError,
    );

    await expect(rig({ config: { orphans: { ageFloor: minutes(60) } } })).resolves.toHaveProperty(
      'uploads.policies',
    );
  });

  it('a claim index that throws stops the run instead of deleting', async () => {
    const r = await sealedObjects(1);

    r.clock.advance(hours(25));

    const broken = { claimed: async () => Promise.reject(new Error('database down')) };

    await expect(
      r.uploads.reconcile(r.avatar, { claimIndex: broken, armed: true }),
    ).rejects.toThrow('database down');

    expect(r.store.keys()).toHaveLength(1);
  });
});

describe('U11 pre-restore-object-kept', () => {
  it('keeps objects written before the newest restore plus 1 h skew', async () => {
    let restoredAt: number | null = null;
    const r = await sealedObjects(1, async () => restoredAt);

    restoredAt = r.clock.now() - minutes(30);
    r.clock.advance(hours(30));

    expect(
      await r.uploads.reconcile(r.avatar, { claimIndex: nothingClaimed, armed: true }),
    ).toMatchObject({ preRestore: 1, deleted: 0 });

    expect(r.store.keys()).toHaveLength(1);
  });
});

describe('U11 foreign-object-never-deleted', () => {
  it('never deletes an object under the prefix that is not a key the package builds', async () => {
    const r = await sealedObjects(1);

    const foreign = [
      'avatars/user-1/notes.txt',
      'avatars/user-1/0b4f3c1e-7d2a-4c55-9f00-1a2b3c4d5e6f.exe',
      'avatars/user-1/nested/0b4f3c1e-7d2a-4c55-9f00-1a2b3c4d5e6f.png',
      'avatars/CON/0b4f3c1e-7d2a-4c55-9f00-1a2b3c4d5e6f.png',
      'avatars/backup.tar',
    ];

    for (const key of foreign) r.store.write(key, PNG);

    r.clock.advance(hours(25));

    expect(
      await r.uploads.reconcile(r.avatar, { claimIndex: nothingClaimed, armed: true }),
    ).toMatchObject({ foreign: foreign.length, orphans: 1, deleted: 1 });

    expect(r.store.keys()).toEqual([...foreign].sort());
  });
});

describe('U11 reconciler-resumes-past-scan-cap', () => {
  const orphanKeys = (r: Awaited<ReturnType<typeof rig>>) =>
    r.store.keys().filter((key) => key.startsWith('avatars/'));

  it('covers a prefix larger than scanCap over several runs, then starts over', async () => {
    const r = await rig({ config: { orphans: { scanCap: 2 } } });

    for (let i = 0; i < 5; i += 1) {
      await r.uploads.commit(r.avatar, {
        grant: await presignedUpload(r, PNG),
        principalId: 'user-1',
      });
    }

    r.clock.advance(hours(25));

    const runs = [];

    for (let i = 0; i < 3; i += 1)
      runs.push(await r.uploads.reconcile(r.avatar, { claimIndex: nothingClaimed, armed: true }));

    expect(runs.map((run) => [run.listed, run.deleted, run.truncated])).toEqual([
      [2, 2, true],
      [2, 2, true],
      [1, 1, false],
    ]);

    expect(runs.map((run) => run.resumeAfter === null)).toEqual([false, false, true]);
    expect(orphanKeys(r)).toEqual([]);
  });

  it('lets the caller choose where to start, null for the beginning', async () => {
    const r = await rig({ config: { orphans: { scanCap: 2 } } });

    for (let i = 0; i < 3; i += 1) {
      await r.uploads.commit(r.avatar, {
        grant: await presignedUpload(r, PNG),
        principalId: 'user-1',
      });
    }

    r.clock.advance(hours(25));

    const [first, , last] = orphanKeys(r);

    const rest = await r.uploads.reconcile(r.avatar, {
      claimIndex: nothingClaimed,
      armed: false,
      startAfter: first ?? null,
    });

    expect(rest).toMatchObject({ listed: 2, orphans: 2, truncated: false, resumeAfter: null });

    const fresh = await r.uploads.reconcile(r.avatar, {
      claimIndex: nothingClaimed,
      armed: false,
      startAfter: null,
    });

    expect(fresh).toMatchObject({ listed: 2, truncated: true });
    expect(fresh.resumeAfter).not.toBe(last);
  });

  it('reaches the tail of a prefix above the cap while reporting only', async () => {
    const r = await rig({ config: { orphans: { scanCap: 2 } } });

    for (let i = 0; i < 5; i += 1) {
      await r.uploads.commit(r.avatar, {
        grant: await presignedUpload(r, PNG),
        principalId: 'user-1',
      });
    }

    r.clock.advance(hours(25));

    const runs = [];

    for (let i = 0; i < 3; i += 1) {
      const run = await r.uploads.reconcile(r.avatar, { claimIndex: nothingClaimed, armed: false });

      runs.push(run);
    }

    expect(runs.map((run) => [run.orphans, run.deleted])).toEqual([
      [2, 0],
      [2, 0],
      [1, 0],
    ]);

    expect(orphanKeys(r)).toHaveLength(5);
  });
});
