/**
 * The optional run claim: one replica per tick for a sweep on a plain cron.
 *
 * The mistake it exists for: a cron that fires on every replica, so N replicas
 * list the same bucket N times a tick. The sweeps are safe to run twice, so
 * this only saves the calls. It is a cost saver, not a lock: a run that
 * outlives the claim's ttl may overlap the next one, and nothing about what a
 * sweep deletes rests on the claim.
 *
 * A claim is one `create` on the grant store (store only when the id is not
 * live), so every adapter already has it. The id is the sha256 of a name with
 * a prefix no client can present as a grant: `isGrantShape` refuses it before
 * the store is asked, so nobody can `take` a claim and free it. A claim is
 * never released either: replicas' clocks differ, a late one would run the
 * same tick again, and a release after the ttl could free a claim another
 * replica holds by then. So a run that fails after it took the claim cannot be
 * retried within the ttl, and its outage must not say it can: a retry would
 * answer `skipped` and the outage would look like a clean tick.
 */
import { UploadsUnavailableError, UploadsUsageError } from './errors';
import { grantId } from './grant-token';
import type { Policy } from './policy';
import type { GrantStore } from './ports/grant-store';

/**
 * Run a sweep only when nobody on the same grant store has claimed it within
 * `ttl`. For a plain cron that fires on every replica.
 *
 * The package names the claim: one for `sweepStaged`, one per policy for
 * `reconcile`. Uploads instances on one grant store share those names, which
 * is right for replicas and wrong for instances that sweep different buckets.
 * Give each bucket its own key prefix, whether the other one belongs to
 * another app, another environment or a second `createUploads` in this app.
 *
 * A sweep that throws keeps its claim, so its `UploadsUnavailableError` has
 * `retryable: false`: the first tick after the ttl runs again.
 */
export interface RunClaim {
  /**
   * How long the claim is held, in ms. It is not released when the run ends
   * or throws, so pick it longer than the clock difference between replicas
   * (or a late replica repeats the tick) and shorter than the schedule's
   * interval minus that difference (or the next tick is skipped). Half the
   * interval fits most schedules: `minutes(30)` for an hourly cron.
   */
  readonly ttl: number;
}

/**
 * The `.` and `:` are outside the grant alphabet, so `isGrantShape` refuses
 * every claim name and no client string that reaches `take` hashes to a claim
 * id. Only those characters do that: a name can have the length of a grant
 * (`reconcile:avatar` gives exactly 43), so keep them in the prefix.
 */
const RUN_CLAIM_PREFIX = 'noctcore.uploads:run-claim:';

export const STAGED_RUN = 'staged';

export function reconcileRun(policy: Pick<Policy, 'name'>): string {
  return `reconcile:${policy.name}`;
}

/** What a run's claim id is the sha256 of. */
export function runClaimName(run: string): string {
  return `${RUN_CLAIM_PREFIX}${run}`;
}

/**
 * Whether this call may run: true without a claim to make (the grant store is
 * not asked), false when the claim is already held. Throws when the grant store
 * cannot answer.
 */
async function claimRun(
  grants: GrantStore,
  run: string,
  claim: RunClaim | undefined,
): Promise<boolean> {
  if (claim === undefined) return true;

  // Plain JavaScript may pass null or leave the ttl out.
  const ttl = (claim as Partial<RunClaim> | null)?.ttl;

  if (ttl === undefined || !Number.isSafeInteger(ttl) || ttl <= 0)
    throw new UploadsUsageError('runClaim.ttl must be a positive whole number of ms');

  // The record only tells an operator what the key is; it never parses as a grant record.
  return grants.create(grantId(runClaimName(run)), JSON.stringify({ run }), ttl);
}

/**
 * Run `sweep` under the claim of `run`, or answer `skipped` when it is held.
 * An outage inside a claimed run is thrown as not retryable, because the claim
 * it leaves behind would skip the retry. An outage of the claim itself stays
 * retryable: nothing ran, and normally nothing was stored.
 */
export async function withRunClaim<Result>(
  grants: GrantStore,
  run: string,
  claim: RunClaim | undefined,
  skipped: () => Result,
  sweep: () => Promise<Result>,
): Promise<Result> {
  if (!(await claimRun(grants, run, claim))) return skipped();

  try {
    return await sweep();
  } catch (error) {
    throw claim !== undefined && error instanceof UploadsUnavailableError
      ? error.withRetryable(false)
      : error;
  }
}
