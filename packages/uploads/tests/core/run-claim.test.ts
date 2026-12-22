// The optional run claim: of the replicas whose cron fires together one runs
// the sweep, the others say `skipped` and call nothing. Two instances on one
// grant store, one bucket and one clock stand in for two replicas.
import { describe, expect, it } from 'vitest';

import { hours, memoryGrantStore, minutes, UploadsUsageError, type ClaimIndex } from '../../src';
import { parseGrantRecord } from '../../src/grant-token';
import { PNG, rig } from '../support';

const runClaim = { ttl: minutes(30) };

const EMPTY = {
  listed: 0,
  deleted: 0,
  failed: 0,
  truncated: false,
  resumeAfter: null,
};

const RECONCILE_EMPTY = {
  ...EMPTY,
  foreign: 0,
  young: 0,
  undated: 0,
  preRestore: 0,
  claimed: 0,
  orphans: 0,
  capped: 0,
};

function countingIndex(): ClaimIndex & { calls: number } {
  return {
    calls: 0,
    claimed() {
      this.calls += 1;

      return Promise.resolve(new Set<string>());
    },
  };
}

/** Two instances (a policy object belongs to one instance's rig) on shared ports, with every list call recorded. */
async function replicas(scanCap?: number) {
  const a = await rig();
  const shared = { store: a.store, grants: a.grants, clock: a.clock };
  const orphans = scanCap === undefined ? {} : { orphans: { scanCap } };
  const first = await rig({ config: { ...shared, ...orphans } });
  const second = await rig({ config: { ...shared, ...orphans } });
  const lists: { prefix: string; startAfter: string | undefined }[] = [];
  const list = a.store.list.bind(a.store);

  a.store.list = (prefix, limit, startAfter) => {
    lists.push({ prefix, startAfter });

    return list(prefix, limit, startAfter);
  };

  return { store: a.store, grants: a.grants, clock: a.clock, first, second, lists };
}

describe('run claim on sweepStaged', () => {
  it('one replica runs the tick, the other skips it without a list call', async () => {
    const { store, first, second, lists } = await replicas();

    store.write('stage/avatar/a/1', PNG);

    const results = await Promise.all([
      first.uploads.sweepStaged({ runClaim }),
      second.uploads.sweepStaged({ runClaim }),
    ]);

    expect(results).toEqual([
      { ...EMPTY, skipped: false, listed: 1, kept: 1 },
      { ...EMPTY, skipped: true, kept: 0 },
    ]);

    expect(lists).toHaveLength(1);
  });

  it('holds the claim after the run and frees it with its ttl', async () => {
    const { clock, first, second } = await replicas();

    const tick = async () => [
      (await first.uploads.sweepStaged({ runClaim })).skipped,
      (await second.uploads.sweepStaged({ runClaim })).skipped,
    ];

    expect(await tick()).toEqual([false, true]);
    clock.advance(runClaim.ttl - 1);
    expect(await tick()).toEqual([true, true]);
    clock.advance(1);
    expect(await tick()).toEqual([false, true]);
  });

  it('a skipped call keeps the position of its own instance', async () => {
    const { store, clock, first, second, lists } = await replicas();

    for (let i = 1; i <= 4; i += 1) store.write(`stage/avatar/a/${i}`, PNG);

    await second.uploads.sweepStaged({ limit: 2, runClaim });
    clock.advance(runClaim.ttl);
    await first.uploads.sweepStaged({ limit: 1, runClaim });
    expect((await second.uploads.sweepStaged({ limit: 2, runClaim })).skipped).toBe(true);
    clock.advance(runClaim.ttl);
    await second.uploads.sweepStaged({ limit: 2, runClaim });

    expect(lists.map(({ startAfter }) => startAfter)).toEqual([
      undefined,
      undefined,
      'stage/avatar/a/2',
    ]);
  });

  it('replicas that pass a stored position share it, and null starts over', async () => {
    const { store, clock, first, second, lists } = await replicas();

    for (let i = 1; i <= 5; i += 1) store.write(`stage/avatar/a/${i}`, PNG);

    const start = { limit: 2, startAfter: null, runClaim };
    const { resumeAfter } = await first.uploads.sweepStaged(start);

    clock.advance(runClaim.ttl);
    await second.uploads.sweepStaged({ ...start, startAfter: resumeAfter });
    clock.advance(runClaim.ttl);
    // The second instance now has a position of its own, which null must override.
    await second.uploads.sweepStaged(start);

    expect(lists.map(({ startAfter }) => startAfter)).toEqual([
      undefined,
      'stage/avatar/a/2',
      undefined,
    ]);
  });

  it('a run that throws keeps its claim: the tick is lost, the next one runs', async () => {
    const { store, clock, first, second } = await replicas();
    const { list } = store;

    store.list = () => Promise.reject(new Error('store down'));

    // Not retryable: a retry would answer `skipped`, and the outage would look like a clean tick.
    await expect(first.uploads.sweepStaged({ runClaim })).rejects.toMatchObject({
      name: 'UploadsUnavailableError',
      source: 'object_store',
      retryable: false,
      cause: { message: 'store down' },
    });

    store.list = list;
    expect((await first.uploads.sweepStaged({ runClaim })).skipped).toBe(true);
    expect((await second.uploads.sweepStaged({ runClaim })).skipped).toBe(true);
    clock.advance(runClaim.ttl);
    expect((await second.uploads.sweepStaged({ runClaim })).skipped).toBe(false);
  });

  it('without a claim the same outage stays retryable, and the retry runs', async () => {
    const { store, first } = await replicas();
    const { list } = store;

    store.list = () => Promise.reject(new Error('store down'));

    await expect(first.uploads.sweepStaged()).rejects.toMatchObject({
      source: 'object_store',
      retryable: true,
    });

    store.list = list;
    expect((await first.uploads.sweepStaged()).skipped).toBe(false);
  });
});

describe('run claim on reconcile', () => {
  it('one replica runs, the other asks neither the store nor the claim index and keeps its position', async () => {
    const { store, clock, first, second, lists } = await replicas(1);
    const keys = [1, 2, 3].map((i) => `avatars/a/0b8f9a52-5f3c-4a52-9a83-4d1b8c8e1f0${i}.png`);
    const index = countingIndex();
    const options = { claimIndex: index, armed: false, runClaim };

    for (const key of keys) store.write(key, PNG, 'image/png');

    clock.advance(hours(25));

    await second.uploads.reconcile(second.avatar, options);
    clock.advance(runClaim.ttl);

    expect(await first.uploads.reconcile(first.avatar, options)).toMatchObject({
      skipped: false,
      listed: 1,
      orphans: 1,
    });

    expect(await second.uploads.reconcile(second.avatar, { ...options, armed: true })).toEqual({
      ...RECONCILE_EMPTY,
      skipped: true,
      armed: true,
    });

    expect([lists.length, index.calls]).toEqual([2, 2]);
    clock.advance(runClaim.ttl);
    await second.uploads.reconcile(second.avatar, options);

    expect(lists.at(-1)?.startAfter).toBe(keys[0]);
  });

  it('replicas that pass a stored position share it, and null starts over', async () => {
    const { store, clock, first, second, lists } = await replicas(1);
    const keys = [1, 2, 3].map((i) => `avatars/a/0b8f9a52-5f3c-4a52-9a83-4d1b8c8e1f0${i}.png`);
    const start = { claimIndex: countingIndex(), armed: false, startAfter: null, runClaim };

    for (const key of keys) store.write(key, PNG, 'image/png');

    const { resumeAfter } = await first.uploads.reconcile(first.avatar, start);

    clock.advance(runClaim.ttl);
    await second.uploads.reconcile(second.avatar, { ...start, startAfter: resumeAfter });
    clock.advance(runClaim.ttl);
    await second.uploads.reconcile(second.avatar, start);

    expect(lists.map(({ startAfter }) => startAfter)).toEqual([undefined, keys[0], undefined]);
  });

  it('each policy and the staged sweep have their own claim', async () => {
    const { first } = await replicas();
    const options = { claimIndex: countingIndex(), armed: false, runClaim };

    const runs = [
      await first.uploads.sweepStaged({ runClaim }),
      await first.uploads.reconcile(first.avatar, options),
      await first.uploads.reconcile(first.document, options),
    ];

    expect(runs.map(({ skipped }) => skipped)).toEqual([false, false, false]);

    // A skipped run reports the `armed` it was called with.
    expect(await first.uploads.reconcile(first.avatar, options)).toEqual({
      ...RECONCILE_EMPTY,
      skipped: true,
      armed: false,
    });
  });

  it('a run that throws keeps its claim: an outage is not retryable, your own error is unchanged', async () => {
    const { store, clock, first } = await replicas();
    const options = { claimIndex: countingIndex(), armed: true };
    const { list } = store;

    store.list = () => Promise.reject(new Error('store down'));

    await expect(first.uploads.reconcile(first.avatar, options)).rejects.toMatchObject({
      source: 'object_store',
      retryable: true,
    });

    await expect(
      first.uploads.reconcile(first.avatar, { ...options, runClaim }),
    ).rejects.toMatchObject({
      name: 'UploadsUnavailableError',
      source: 'object_store',
      retryable: false,
    });

    store.list = list;

    expect((await first.uploads.reconcile(first.avatar, { ...options, runClaim })).skipped).toBe(
      true,
    );

    const raw = new Error('database down');
    const claimIndex: ClaimIndex = { claimed: () => Promise.reject(raw) };

    store.write('docs/a/0b8f9a52-5f3c-4a52-9a83-4d1b8c8e1f01.pdf', PNG, 'application/pdf');
    clock.advance(hours(25));

    await expect(
      first.uploads.reconcile(first.document, { claimIndex, armed: true, runClaim }),
    ).rejects.toBe(raw);
  });

  it('refuses an unregistered policy before it takes the claim of the registered one', async () => {
    const { grants, first, second } = await replicas();
    const options = { claimIndex: countingIndex(), armed: false, runClaim };

    // Same name as the registered policy, another object.
    await expect(first.uploads.reconcile(second.avatar, options)).rejects.toThrow(
      UploadsUsageError,
    );

    expect(grants.size).toBe(0);
  });
});

describe('run claim and the grant store', () => {
  it('without the option neither sweep calls the grant store, and both say skipped: false', async () => {
    const grants = memoryGrantStore();
    const calls: string[] = [];

    grants.create = (id) => {
      calls.push(id);

      return Promise.resolve(false);
    };

    const r = await rig({ config: { grants } });

    expect((await r.uploads.sweepStaged()).skipped).toBe(false);

    expect(
      (await r.uploads.reconcile(r.avatar, { claimIndex: countingIndex(), armed: false })).skipped,
    ).toBe(false);

    expect(calls).toEqual([]);
  });

  it('stores the name of the run, which never parses as a grant', async () => {
    const { grants, first } = await replicas();
    const records: string[] = [];
    const create = grants.create.bind(grants);

    grants.create = (id, record, ttl) => {
      records.push(record);

      return create(id, record, ttl);
    };

    await first.uploads.sweepStaged({ runClaim });

    await first.uploads.reconcile(first.avatar, {
      claimIndex: countingIndex(),
      armed: false,
      runClaim,
    });

    expect(records).toEqual(['{"run":"staged"}', '{"run":"reconcile:avatar"}']);
    expect(records.map(parseGrantRecord)).toEqual([null, null]);
  });

  it('a claim whose reply was lost throws retryable, and the retry is skipped', async () => {
    const { grants, clock, first, lists } = await replicas();
    const create = grants.create.bind(grants);

    grants.create = async (id, record, ttl) => {
      await create(id, record, ttl);
      throw new Error('read ECONNRESET');
    };

    await expect(first.uploads.sweepStaged({ runClaim })).rejects.toMatchObject({
      source: 'grant_store',
      retryable: true,
    });

    grants.create = create;
    expect((await first.uploads.sweepStaged({ runClaim })).skipped).toBe(true);
    expect(lists).toEqual([]);
    clock.advance(runClaim.ttl);
    expect((await first.uploads.sweepStaged({ runClaim })).skipped).toBe(false);
  });

  it('an outage of the grant store throws and the sweep does not run unclaimed', async () => {
    const { grants, first, lists } = await replicas();
    const outage = { name: 'UploadsUnavailableError', source: 'grant_store', retryable: true };

    grants.create = () => Promise.reject(new Error('read ECONNRESET'));

    await expect(first.uploads.sweepStaged({ runClaim })).rejects.toMatchObject(outage);

    await expect(
      first.uploads.reconcile(first.avatar, {
        claimIndex: countingIndex(),
        armed: true,
        runClaim,
      }),
    ).rejects.toMatchObject(outage);

    expect(lists).toEqual([]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '60000', undefined])(
    'refuses the ttl %s before any call',
    async (ttl) => {
      const { grants, first, lists } = await replicas();
      const bad = { ttl } as { ttl: number };

      await expect(first.uploads.sweepStaged({ runClaim: bad })).rejects.toThrow(UploadsUsageError);

      await expect(
        first.uploads.reconcile(first.avatar, {
          claimIndex: countingIndex(),
          armed: false,
          runClaim: bad,
        }),
      ).rejects.toThrow(/runClaim\.ttl must be a positive whole number of ms/u);

      expect([grants.size, lists.length]).toEqual([0, 0]);
    },
  );

  it('refuses a null claim instead of running unclaimed', async () => {
    const { first, lists } = await replicas();

    await expect(
      first.uploads.sweepStaged({ runClaim: null as unknown as { ttl: number } }),
    ).rejects.toThrow(UploadsUsageError);

    expect(lists).toEqual([]);
  });
});
