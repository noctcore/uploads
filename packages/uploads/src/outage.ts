/**
 * The ports as the lifecycle sees them: every failure typed at the boundary.
 *
 * The mistake it exists for: a raw SDK error (an `ECONNREFUSED` from ioredis,
 * a `ServiceUnavailable` from the S3 client) crossing the package's API, so
 * a caller cannot tell an outage worth retrying from a bug, and a route
 * answers 500 for what is a 503. Each port is wrapped once, here; a failure
 * that is not one of the package's own errors becomes an
 * `UploadsUnavailableError` naming the port, with the raw error as its cause.
 * The wrappers look the method up at call time, so a test that swaps a
 * method on the store after boot is still seen.
 */
import { asOutage, type UploadsOutageSource } from './errors';
import type { EpochFence } from './ports/epoch-fence';
import type { GrantStore } from './ports/grant-store';
import type { ObjectStore } from './ports/object-store';

async function call<T>(source: UploadsOutageSource, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw asOutage(source, error);
  }
}

export function guardStore(store: ObjectStore): ObjectStore {
  const run = <T>(fn: () => Promise<T>): Promise<T> => call('object_store', fn);

  return {
    get capabilities() {
      return store.capabilities;
    },
    head: (key) => run(() => store.head(key)),
    readRange: (key, length, ifMatch) => run(() => store.readRange(key, length, ifMatch)),
    open: (key, ifMatch) => run(() => store.open(key, ifMatch)),
    putStream: (key, body, options) => run(() => store.putStream(key, body, options)),
    copy: (from, to, options) => run(() => store.copy(from, to, options)),
    delete: (key) => run(() => store.delete(key)),
    list: (prefix, limit, startAfter) =>
      run(() =>
        startAfter === undefined
          ? store.list(prefix, limit)
          : store.list(prefix, limit, startAfter),
      ),
    deletePrefix: (prefix) => run(() => store.deletePrefix(prefix)),
    presign: (request) => run(() => store.presign(request)),
    downloadUrl: (key, pins) => run(() => store.downloadUrl(key, pins)),
    inspect: (stagePrefix) => run(() => store.inspect(stagePrefix)),
  };
}

export function guardGrants(grants: GrantStore): GrantStore {
  return {
    get scope() {
      return grants.scope;
    },
    create: (id, record, ttlMs) => call('grant_store', () => grants.create(id, record, ttlMs)),
    take: (id) => call('grant_store', () => grants.take(id)),
  };
}

export function guardFence(fence: EpochFence): EpochFence {
  return { read: (principalId) => call('fence', () => fence.read(principalId)) };
}
