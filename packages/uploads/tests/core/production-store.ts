// A store double that answers like a real S3 bucket for the production boot
// checks; every capability and bucket answer can be overridden per test.
import {
  memoryObjectStore,
  type BucketReport,
  type ObjectStore,
  type StoreCapabilities,
} from '../../src';

export function productionStore(
  overrides: Partial<StoreCapabilities> & Partial<BucketReport> = {},
): ObjectStore & { inspected: number } {
  const { stageExpiration, publicAccess, ...capabilities } = overrides;
  const base = memoryObjectStore();

  const report: BucketReport = {
    stageExpiration: stageExpiration ?? 'present',
    publicAccess: publicAccess ?? 'private',
  };

  const store = Object.create(base) as ObjectStore & { inspected: number };

  Object.defineProperty(store, 'capabilities', {
    value: {
      ...base.capabilities,
      enforcesSignatures: true,
      developmentOnly: false,
      ...capabilities,
    },
  });

  store.inspected = 0;

  store.inspect = () => {
    store.inspected += 1;

    return Promise.resolve(report);
  };

  return store;
}
