/**
 * Sweeps for unchecked and unclaimed bytes, as plain functions any scheduler
 * can call.
 *
 * The mistakes they exist for: abandoned uploads that stay in the bucket
 * forever (a grant that was never committed, a presigned URL reused after the
 * commit), objects whose row was never written or was deleted, and the
 * opposite failure, a reconciler that deletes a live upload because its row
 * was a few seconds behind. So the staged sweep only backs up the bucket's
 * lifecycle rule, and the orphan reconciler keeps a 24 h age floor, keeps
 * undated objects, keeps what a database restore may bring back, reports only
 * until it is armed, caps deletes per scope and says when it saw only part of
 * the prefix.
 */
import { scopePrefix } from './keys';
import { STAGE_PREFIX, type Policy } from './policy';
import type { AuditHook } from './ports/audit';
import type { ClaimIndex } from './ports/claim-index';
import type { Clock } from './ports/clock';
import type { ListedObject, ObjectStore } from './ports/object-store';
import { hours } from './units';

export const STAGED_SWEEP_SLACK = hours(1);
export const RESTORE_SKEW = hours(1);
export const CLAIM_BATCH = 500;

export interface SweepDeps {
  readonly store: ObjectStore;
  readonly clock: Clock;
  readonly audit: AuditHook;
}

export interface StagedSweepResult {
  readonly listed: number;
  readonly deleted: number;
  /** Younger than the longest grant TTL plus 1 h, or without a date. */
  readonly kept: number;
  readonly failed: number;
  readonly truncated: boolean;
}

async function tryDelete(deps: SweepDeps, key: string): Promise<boolean> {
  try {
    await deps.store.delete(key);

    return true;
  } catch (error) {
    await deps.audit.record({
      type: 'cleanup.failed',
      key,
      error: error instanceof Error ? error.message : String(error),
    });

    return false;
  }
}

/** Delete staged objects older than the longest grant TTL plus 1 h. */
export async function sweepStaged(
  deps: SweepDeps,
  longestTtl: number,
  limit: number,
): Promise<StagedSweepResult> {
  const listing = await deps.store.list(`${STAGE_PREFIX}/`, limit);
  const cutoff = deps.clock.now() - longestTtl - STAGED_SWEEP_SLACK;
  let deleted = 0;
  let kept = 0;
  let failed = 0;

  for (const object of listing.objects) {
    if (object.lastModified === null || object.lastModified.getTime() > cutoff) {
      kept += 1;
      continue;
    }

    if (await tryDelete(deps, object.key)) deleted += 1;
    else failed += 1;
  }

  return { listed: listing.objects.length, deleted, kept, failed, truncated: listing.truncated };
}

export interface ReconcileOptions {
  readonly claimIndex: ClaimIndex;
  /** Report only unless true. */
  readonly armed: boolean;
}

export interface ReconcileSettings {
  readonly ageFloor: number;
  readonly deleteCapPerScope: number;
  readonly scanCap: number;
  readonly restoreMarker: (() => Promise<number | null>) | null;
}

export interface ReconcileResult {
  readonly listed: number;
  readonly truncated: boolean;
  /** Younger than the age floor. */
  readonly young: number;
  /** No `lastModified`, so no age: kept. */
  readonly undated: number;
  /** Written before the newest restore plus 1 h: kept. */
  readonly preRestore: number;
  readonly claimed: number;
  /** Unclaimed and old enough: deleted when armed. */
  readonly orphans: number;
  readonly deleted: number;
  /** Orphans left because a scope hit its delete cap. */
  readonly capped: number;
  readonly failed: number;
  readonly armed: boolean;
}

function scopeOf(policy: Policy, key: string): string {
  return key.slice(policy.prefix.length + 1).split('/')[0] ?? '';
}

/** List a policy's sealed objects, ask the claim index, and delete (when armed) what nothing claims. */
export async function reconcile(
  deps: SweepDeps,
  policy: Policy,
  settings: ReconcileSettings,
  options: ReconcileOptions,
): Promise<ReconcileResult> {
  const listing = await deps.store.list(`${policy.prefix}/`, settings.scanCap);
  const now = deps.clock.now();
  const restoredAt = settings.restoreMarker === null ? null : await settings.restoreMarker();
  const candidates: ListedObject[] = [];
  let young = 0;
  let undated = 0;
  let preRestore = 0;

  for (const object of listing.objects) {
    const written = object.lastModified?.getTime();

    if (written === undefined) undated += 1;
    else if (now - written < settings.ageFloor) young += 1;
    else if (restoredAt !== null && written < restoredAt + RESTORE_SKEW) preRestore += 1;
    else candidates.push(object);
  }

  const orphans: ListedObject[] = [];

  for (let start = 0; start < candidates.length; start += CLAIM_BATCH) {
    const batch = candidates.slice(start, start + CLAIM_BATCH);
    const claimed = await options.claimIndex.claimed(batch.map((object) => object.key));

    for (const object of batch) if (!claimed.has(object.key)) orphans.push(object);
  }

  const perScope = new Map<string, number>();
  let deleted = 0;
  let capped = 0;
  let failed = 0;

  if (options.armed) {
    for (const object of orphans) {
      const scope = scopeOf(policy, object.key);
      const used = perScope.get(scope) ?? 0;

      if (used >= settings.deleteCapPerScope) {
        capped += 1;
        continue;
      }

      perScope.set(scope, used + 1);

      if (await tryDelete(deps, object.key)) deleted += 1;
      else failed += 1;
    }
  }

  return {
    listed: listing.objects.length,
    truncated: listing.truncated,
    young,
    undated,
    preRestore,
    claimed: candidates.length - orphans.length,
    orphans: orphans.length,
    deleted,
    capped,
    failed,
    armed: options.armed,
  };
}

/** Delete every object of one scope under a policy (account erasure). Throws on any per-key failure. */
export async function purgeScope(
  store: ObjectStore,
  policy: Policy,
  scope: string,
): Promise<number> {
  return store.deletePrefix(scopePrefix(policy, scope));
}
