---
'@noctcore/uploads': minor
---

Add the `runClaim` option to `sweepStaged` and `reconcile`, so a plain cron that fires on every replica runs each tick on one of them.

Behaviour change: both results carry a new `skipped` field, false unless `runClaim` is passed and another replica holds the claim. Code that builds a `StagedSweepResult` or `ReconcileResult` itself, or compares a whole result, needs the field.

Action needed: nothing, unless you want the claim: pass `runClaim: { ttl: minutes(30) }` for an hourly cron, and give each app its own `redisGrantStore` prefix when several share one Redis.

Docs: /build/sweeps/

The claim uses the grant store's existing `create`, so no adapter changes. It saves list calls and is not a lock. It is held until its ttl, also when the run ends early or throws, and a grant store that cannot answer throws `UploadsUnavailableError` instead of running unclaimed.
