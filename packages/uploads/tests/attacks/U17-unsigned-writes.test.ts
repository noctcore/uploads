// U17: unsigned writes accepted by the store.
//
// s3rver and similar fakes accept writes to any key without a signature; on
// such a store the "sealed" copy can be overwritten after it was checked, so
// the seal guarantees nothing.
//
// Stopped by: boot.ts (production refuses `enforcesSignatures: false`, every
//   development store, and a copy that ignores the source ETag) and the
//   conformance case `unsigned-put-refused` that every real store runs (U2
//   runs it against RustFS).
// Learn: The attack table, U17 (/uploads/learn/attacks/#u17)
import { describe, expect, it } from 'vitest';

import {
  createUploads,
  localDiskStore,
  memoryGrantStore,
  memoryObjectStore,
  type ObjectStore,
} from '../../src';
import { bumpableFence, scriptedScanner } from '../../src/testing';
import { avatarPolicy, documentPolicy } from '../support';
import { productionStore } from '../core/production-store';

const boot = (store: ObjectStore, policy = avatarPolicy()) =>
  createUploads({
    environment: 'production',
    store,
    grants: Object.assign(memoryGrantStore(), { scope: 'shared' as const }),
    fence: bumpableFence(),
    scanner: scriptedScanner(),
    policies: [policy],
  });

describe('U17 unsigned-writes-refused-in-production', () => {
  it('refuses a store that accepts unsigned writes', async () => {
    await expect(boot(productionStore({ enforcesSignatures: false }))).rejects.toThrow(/unsigned/u);
  });

  it('refuses the memory and local disk stores', async () => {
    await expect(boot(memoryObjectStore())).rejects.toThrow(/development store/u);

    await expect(
      boot(localDiskStore({ root: '/tmp/never-created-uploads-test' }), documentPolicy()),
    ).rejects.toThrow(/development store/u);
  });

  it('refuses a store whose copy ignores the source ETag', async () => {
    await expect(boot(productionStore({ conditionalCopy: false }))).rejects.toThrow(/ETag/u);
  });

  it('boots on a store that enforces signatures', async () => {
    await expect(boot(productionStore())).resolves.toHaveProperty('policies');
  });
});
