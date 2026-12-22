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
import { parseKey, scopePrefix, stagingScopePrefix } from './keys';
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
  /**
   * True when the run was already claimed within its ttl, by another replica or
   * by an earlier run of this one: this call listed nothing, every count is 0
   * and `resumeAfter` is null, so do not save that position. Always false
   * without `runClaim`.
   */
  readonly skipped: boolean;
  readonly listed: number;
  readonly deleted: number;
  /** Younger than the longest grant TTL plus 1 h, or without a date. */
  readonly kept: number;
  readonly failed: number;
  /** True when the run stopped at its limit with more of `stage/` after it. */
  readonly truncated: boolean;
  /** The last key this run looked at when it stopped early, else null: where the next run starts. */
  readonly resumeAfter: string | null;
}

/** The answer of a staged sweep whose run was already claimed. */
export function skippedStagedSweep(): StagedSweepResult {
  return {
    skipped: true,
    listed: 0,
    deleted: 0,
    kept: 0,
    failed: 0,
    truncated: false,
    resumeAfter: null,
  };
}

/** Most keys asked of the store per list call. */
export const SWEEP_PAGE = 1000;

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

/**
 * Delete staged objects older than the longest grant TTL plus 1 h, looking at
 * up to `limit` keys from just after `startAfter` (or the start of `stage/`),
 * page by page. Young objects are skipped, never a reason to stop, so they
 * cannot starve old objects behind them: a run that hits `limit` returns
 * `resumeAfter`, and the next run continues from there.
 */
export async function sweepStaged(
  deps: SweepDeps,
  longestTtl: number,
  limit: number,
  startAfter: string | null,
): Promise<StagedSweepResult> {
  const cutoff = deps.clock.now() - longestTtl - STAGED_SWEEP_SLACK;
  let cursor = startAfter ?? undefined;
  let listed = 0;
  let deleted = 0;
  let kept = 0;
  let failed = 0;
  let more = true;

  while (more && listed < limit) {
    const page = await deps.store.list(
      `${STAGE_PREFIX}/`,
      Math.min(SWEEP_PAGE, limit - listed),
      cursor,
    );

    for (const object of page.objects) {
      listed += 1;
      cursor = object.key;

      if (object.lastModified === null || object.lastModified.getTime() > cutoff) kept += 1;
      else if (await tryDelete(deps, object.key)) deleted += 1;
      else failed += 1;
    }

    more = page.truncated && page.objects.length > 0;
  }

  return {
    skipped: false,
    listed,
    deleted,
    kept,
    failed,
    truncated: more,
    resumeAfter: more ? (cursor ?? null) : null,
  };
}

export interface ReconcileOptions {
  readonly claimIndex: ClaimIndex;
  /** Report only unless true. */
  readonly armed: boolean;
  /**
   * Where to start in the policy's prefix: a key (list only keys after it) or
   * null (the start). Left out, the uploads instance continues where its last
   * run for the policy stopped.
   */
  readonly startAfter?: string | null;
}

export interface ReconcileSettings {
  readonly ageFloor: number;
  readonly deleteCapPerScope: number;
  readonly scanCap: number;
  readonly restoreMarker: (() => Promise<number | null>) | null;
}

export interface ReconcileResult {
  /**
   * True when the policy's run was already claimed within its ttl, by another
   * replica or by an earlier run of this one: this call listed nothing, every
   * count is 0 and `resumeAfter` is null, so do not save that position. Always
   * false without `runClaim`.
   */
  readonly skipped: boolean;
  readonly listed: number;
  /** True when the run stopped at `scanCap` with more of the prefix after it. */
  readonly truncated: boolean;
  /** The last key this run looked at when it stopped early, else null: where the next run starts. */
  readonly resumeAfter: string | null;
  /** Under the prefix but not a key this package builds for the policy: never deleted. */
  readonly foreign: number;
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

/** The answer of a reconcile whose run was already claimed. */
export function skippedReconcile(armed: boolean): ReconcileResult {
  return {
    skipped: true,
    listed: 0,
    truncated: false,
    resumeAfter: null,
    foreign: 0,
    young: 0,
    undated: 0,
    preRestore: 0,
    claimed: 0,
    orphans: 0,
    deleted: 0,
    capped: 0,
    failed: 0,
    armed,
  };
}

/**
 * List a policy's sealed objects (up to `scanCap` keys, from just after
 * `startAfter`), ask the claim index, and delete (when armed) what nothing
 * claims. A prefix larger than `scanCap` is covered over several runs: a run
 * that stops early returns `resumeAfter`, and the next one starts there.
 */
export async function reconcile(
  deps: SweepDeps,
  policy: Policy,
  settings: ReconcileSettings,
  options: ReconcileOptions,
): Promise<ReconcileResult> {
  const listing = await deps.store.list(
    `${policy.prefix}/`,
    settings.scanCap,
    options.startAfter ?? undefined,
  );

  const now = deps.clock.now();
  const restoredAt = settings.restoreMarker === null ? null : await settings.restoreMarker();
  const candidates: { readonly object: ListedObject; readonly scope: string }[] = [];
  let foreign = 0;
  let young = 0;
  let undated = 0;
  let preRestore = 0;

  for (const object of listing.objects) {
    const written = object.lastModified?.getTime();
    // Only a key this package built for the policy is ever a candidate: an
    // object some other writer put under the prefix is not ours to delete.
    const parsed = parseKey(policy, object.key);

    if (parsed === null) foreign += 1;
    else if (written === undefined) undated += 1;
    else if (now - written < settings.ageFloor) young += 1;
    else if (restoredAt !== null && written < restoredAt + RESTORE_SKEW) preRestore += 1;
    else candidates.push({ object, scope: parsed.scope });
  }

  const orphans: (typeof candidates)[number][] = [];

  for (let start = 0; start < candidates.length; start += CLAIM_BATCH) {
    const batch = candidates.slice(start, start + CLAIM_BATCH);
    const claimed = await options.claimIndex.claimed(batch.map(({ object }) => object.key));

    for (const candidate of batch) if (!claimed.has(candidate.object.key)) orphans.push(candidate);
  }

  const perScope = new Map<string, number>();
  let deleted = 0;
  let capped = 0;
  let failed = 0;

  if (options.armed) {
    for (const { object, scope } of orphans) {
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
    skipped: false,
    listed: listing.objects.length,
    truncated: listing.truncated,
    resumeAfter: listing.truncated ? (listing.objects.at(-1)?.key ?? null) : null,
    foreign,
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

/**
 * Delete every object of one scope under a policy (account erasure): the
 * sealed objects and the staged ones an unfinished upload left. Throws on any
 * per-key failure. A store that keeps object versions removes them too (the
 * port's `deletePrefix` promises that).
 */
export async function purgeScope(
  store: ObjectStore,
  policy: Policy,
  scope: string,
): Promise<number> {
  const sealed = await store.deletePrefix(scopePrefix(policy, scope));
  const staged = await store.deletePrefix(stagingScopePrefix(policy, scope));

  return sealed + staged;
}
