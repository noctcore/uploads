/**
 * GrantStore conformance: what the grant lifecycle relies on. A grant is
 * taken exactly once, even by many concurrent commits; a live id is never
 * overwritten; every grant expires; a taken id is free again, so the core
 * can put a grant back after a commit that sealed nothing.
 *
 * Guide: Build, "Writing a store adapter".
 */
import assert from 'node:assert/strict';

import type { GrantStore } from '../ports/grant-store';
import { sleep, times, uniqueId, type ConformanceCase } from './harness';

export interface GrantStoreConformanceContext {
  /** Moves time forward for the store. Real backends sleep (the default). */
  readonly advanceTime?: (ms: number) => Promise<void>;
}

export function grantStoreConformance(
  store: GrantStore,
  context: GrantStoreConformanceContext = {},
): ConformanceCase[] {
  const wait = context.advanceTime ?? sleep;

  return [
    {
      name: 'declares its scope',
      run() {
        assert.ok(store.scope === 'shared' || store.scope === 'process');

        return Promise.resolve();
      },
    },
    {
      name: 'takes a created grant once, then answers null',
      async run() {
        const id = uniqueId('grant');

        assert.equal(await store.create(id, '{"a":1}', 60_000), true);
        assert.equal(await store.take(id), '{"a":1}');
        assert.equal(await store.take(id), null);
      },
    },
    {
      name: 'answers null for an id that was never created',
      async run() {
        assert.equal(await store.take(uniqueId('grant')), null);
      },
    },
    {
      name: 'never overwrites a live grant',
      async run() {
        const id = uniqueId('grant');

        assert.equal(await store.create(id, 'first', 60_000), true);
        assert.equal(await store.create(id, 'second', 60_000), false);
        assert.equal(await store.take(id), 'first');
      },
    },
    {
      name: 'a grant expires with its TTL and its id can be reused after',
      async run() {
        const id = uniqueId('grant');

        assert.equal(await store.create(id, 'short', 1000), true);
        await wait(1500);
        assert.equal(await store.take(id), null);
        assert.equal(await store.create(id, 'again', 60_000), true);
        assert.equal(await store.take(id), 'again');
      },
    },
    {
      name: 'of 50 concurrent takes exactly one gets the grant',
      async run() {
        const id = uniqueId('grant');

        await store.create(id, 'once', 60_000);

        const results = await times(50, () => store.take(id));

        assert.equal(results.filter((value) => value === 'once').length, 1);
        assert.equal(results.filter((value) => value === null).length, 49);
      },
    },
    {
      name: 'a taken grant can be put back with create, and is taken once more',
      async run() {
        const id = uniqueId('grant');

        await store.create(id, 'kept', 60_000);
        assert.equal(await store.take(id), 'kept');
        assert.equal(await store.create(id, 'kept', 30_000), true);

        const results = await times(20, () => store.take(id));

        assert.equal(results.filter((value) => value === 'kept').length, 1);
        assert.equal(results.filter((value) => value === null).length, 19);
      },
    },
    {
      name: 'of 20 concurrent creates of one id exactly one succeeds',
      async run() {
        const id = uniqueId('grant');
        const results = await times(20, (i) => store.create(id, `v${i}`, 60_000));

        assert.equal(results.filter(Boolean).length, 1);
      },
    },
  ];
}
