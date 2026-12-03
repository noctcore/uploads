---
'@noctcore/uploads': minor
'@noctcore/uploads-s3': minor
'@noctcore/uploads-nestjs': minor
---

Make `purgeScope` erase a scope for real, let the orphan reconciler resume past its scan cap, and close the follow-ups from the core and Nest gates.

Behaviour change: the `ObjectStore.deletePrefix` contract now promises that nothing stays readable under the prefix by any handle the store keeps, so a store that keeps object versions must delete every version and delete marker too (the S3 store does; custom adapters that keep versions must do the same). `purgeScope` also deletes the scope's staged objects under `stage/<policy>/<scope>/`, so its returned count includes them. On AWS a purge now needs `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` as well, and fails without them; the `r2` profile never asks about versions.

Action needed: if you wrote an adapter for a versioned store, list and delete versions in `deletePrefix`; the conformance suite has a new case for it (pass `listAllVersions` in its context on a versioned store). On AWS, add the three version permissions to the credentials that purge. Erase in this order: revoke the principal's grants (epoch bump), `purgeScope`, then again after the longest grant TTL.

`reconcile` takes `startAfter` and returns `resumeAfter`, and each uploads instance continues where its last run for the policy stopped, so a prefix above `orphans.scanCap` is covered over several runs.

The local disk store reports only failures on its own directories as a moved directory (and lock errors only on Windows), and no longer crashes when a body stream fails before the store reads it. A full window of non-text bytes is no longer taken for markup when sniffing text types. `ProxiedUploadRoute` keeps its route body in a `#handle` private name, so a subclass can define its own `handle`.
