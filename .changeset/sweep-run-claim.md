---
'@noctcore/uploads': minor
---

Add the `runClaim` option to `sweepStaged` and `reconcile`, so a plain cron that fires on every replica runs each tick on one of them.

Behaviour change: both results carry a new `skipped` field, false unless `runClaim` is passed and the run was already claimed within its ttl, by another replica or an earlier run of this one. Code that builds a `StagedSweepResult` or `ReconcileResult` itself, or compares a whole result, needs the field.

Action needed: nothing, unless you want the claim: pass `runClaim: { ttl: minutes(30) }` for an hourly cron, and give each bucket its own `redisGrantStore` prefix when several share one Redis (two apps, two environments, or two `createUploads` in one app).

Docs: /build/sweeps/

The claim uses the grant store's existing `create`, so no adapter changes. It saves list calls and is not a lock. It is held until its ttl, also when the run ends early or throws, so an outage inside a claimed run has `retryable: false`. A grant store that cannot answer throws `UploadsUnavailableError` instead of running unclaimed.
