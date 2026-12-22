# @noctcore/uploads

## 0.4.0

Release notes for every `@noctcore/uploads*` package in 0.4.0, with the full text of each entry: [v0.4.0](https://github.com/noctcore/uploads/releases/tag/v0.4.0).

### Minor Changes

- Add `@noctcore/uploads/browser` with `md5Base64(file)`, the base64 MD5 that a `signed-put` store (R2, RustFS) needs at intent and that WebCrypto cannot compute. ([#48](https://github.com/noctcore/uploads/pull/48), [docs](https://noctcore.github.io/uploads/build/getting-started/))

- The `upload.refused` audit event now carries `declaredBytes` and `actualBytes`, and `intent.refused` carries `declaredBytes`, so a near miss can be told from abuse without reading the detail. ([#46](https://github.com/noctcore/uploads/pull/46), [docs](https://noctcore.github.io/uploads/reference/errors/))

  **Behaviour change:** your audit hook receives the new fields on these two events. Both are always present and null when unknown. What `intent`, `commit` and `receive` return to the caller is unchanged. `commit` now also throws `UploadsUsageError` for a `principalId` that is not a non-empty string of at most 256 characters.

  **Action needed:** a test or fake that builds one of these events by hand must add the new fields. An audit sink with a fixed set of columns needs room for them.

- Add the `runClaim` option to `sweepStaged` and `reconcile`, so a plain cron that fires on every replica runs each tick on one of them. ([#47](https://github.com/noctcore/uploads/pull/47), [docs](https://noctcore.github.io/uploads/build/sweeps/))

  **Behaviour change:** both results carry a new `skipped` field, false unless `runClaim` is passed and the run was already claimed within its ttl, by another replica or an earlier run of this one. Code that builds a `StagedSweepResult` or `ReconcileResult` itself, or compares a whole result, needs the field.

  **Action needed:** nothing, unless you want the claim: pass `runClaim: { ttl: minutes(30) }` for an hourly cron, and give each bucket its own `redisGrantStore` prefix when several share one Redis (two apps, two environments, or two `createUploads` in one app).

### Patch Changes

- The memory store matches header and form field names in any casing, and refuses a signed PUT whose `If-None-Match` was changed or left out, as a real store does. ([#45](https://github.com/noctcore/uploads/pull/45), [docs](https://noctcore.github.io/uploads/build/stores/))

  **Behaviour change:** a test that sends a tampered header or form field under another casing, changes `If-None-Match`, or adds `Transfer-Encoding`, got 200 or 204 and is now refused. An override with an empty value now leaves that name out. So an empty `Content-Length` under the name as `presign` spells it, refused before, is accepted when the body has the signed length, because the client then sends the real length. Of two casings of one name the last non-empty value now counts, so a wrong value under the name as `presign` spells it, followed by the right one in another casing, refused before, is accepted. No running app is affected: production refuses the memory store.

## 0.3.0

Release notes for every `@noctcore/uploads*` package in 0.3.0, with the full text of each entry: [v0.3.0](https://github.com/noctcore/uploads/releases/tag/v0.3.0).

### Minor Changes

- Narrow the root exports of @noctcore/uploads to what an app uses, and publish the stability policy and support matrix. ([#35](https://github.com/noctcore/uploads/pull/35), [docs](https://noctcore.github.io/uploads/reference/stability/))

  **Behaviour change:** these root exports are gone: `ExactLengthGuard`, `LengthMismatchError`, `downloadHeaders`, `contentDisposition`, `sniff`, `SNIFF_BYTES`, `PROXIED_GRANT_TTL` and `STAGE_PREFIX`. The API snapshot no longer lists the Node `Transform` surface.

  **Action needed:** use `openDownload()` instead of `downloadHeaders` and `contentDisposition` (its `headers` include `Content-Disposition`; pass the disposition as an option) and `downloadUrl()` for links; use the literal `stage` (keys start with `stage/`) where you wrote `STAGE_PREFIX`; for `sniff` and the sniff size, read `SNIFFABLE_TYPES` or copy the check you need. `ExactLengthGuard` and `LengthMismatchError` have no replacement: no app could see an error of that class, the checks turn it into a refusal. The sibling store packages import the one helper they need from `@noctcore/uploads/internal`, which is not covered by semver.

## 0.2.0

Release notes for every `@noctcore/uploads*` package in 0.2.0, with the full text of each entry: [v0.2.0](https://github.com/noctcore/uploads/releases/tag/v0.2.0).

### Minor Changes

- Make `purgeScope` erase a scope for real, let the orphan reconciler resume past its scan cap, and close the follow-ups from the core and Nest gates. ([#21](https://github.com/noctcore/uploads/pull/21))

  **Behaviour change:** the `ObjectStore.deletePrefix` contract now promises that nothing stays readable under the prefix by any handle the store keeps, so a store that keeps object versions must delete every version and delete marker too (the S3 store does; custom adapters that keep versions must do the same). `purgeScope` also deletes the scope's staged objects under `stage/<policy>/<scope>/`, so its returned count includes them. On AWS a purge now needs `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` as well, and fails without them; the `r2` profile never asks about versions.

  **Action needed:** if you wrote an adapter for a versioned store, list and delete versions in `deletePrefix`; the conformance suite has a new case for it (pass `listAllVersions` in its context on a versioned store). On AWS, add the three version permissions to the credentials that purge. Erase in this order: revoke the principal's grants (epoch bump), `purgeScope`, then again after the longest grant TTL.

- Settle the error contract (a refusal is a verdict on the upload, an outage throws one typed error, a spent grant comes back when nothing was sealed) and add `stat` and `delete` for one owned key. ([#22](https://github.com/noctcore/uploads/pull/22))

  **Behaviour change:** a port that cannot answer (the object store, the grant store, the session epoch fence or the scanner) now throws `UploadsUnavailableError` with `source`, `retryable` and the raw error as `cause`, instead of the raw SDK error. A scanner that cannot judge a file is one of those outages: `scan_unavailable` is no longer a `CommitRefusal` or `ReceiveRefusal`, and the commit throws `UploadsUnavailableError` with `source: 'scanner'` (still never an acceptance). `ProxiedUploadRoute` answers every outage with 503 `{ error: { code: 'unavailable', retryable } }` instead of 500 `internal`, and `REFUSAL_STATUS` is now a partial table read through `refusalStatus(reason)`, which answers `DEFAULT_REFUSAL_STATUS` (422) for a reason it does not list. The staged object now lives until the verdict instead of being deleted right after the copy.

  **Action needed:** replace checks for `reason === 'scan_unavailable'` with a catch of `UploadsUnavailableError` (answer 503, retry when `retryable` is true); if you index `REFUSAL_STATUS` yourself, call `refusalStatus(reason)`; keep a default branch when you switch over the refusal unions or `UploadsEvent`, which may gain members in a minor from now on.

- Close the follow-ups from the error contract and erasure gates: `ObjectStore.delete` now erases every version of the key, and `UploadsEvent` gains `grant.restore_skipped`. ([#25](https://github.com/noctcore/uploads/pull/25))

  **Behaviour change:** minor because a port promise changes: `ObjectStore.delete` now says that a store keeping object versions erases every version and delete marker of the key (and only that key), like `deletePrefix`, and the audit hook's `UploadsEvent` gains `grant.restore_skipped`. The S3 store's `delete` reads the bucket's versioning first and, on a versioned bucket (or one whose versioning it cannot read), deletes by version id instead of adding a delete marker, so `purgeScope`, `uploads.delete`, `reconcile`, `sweepStaged` and the cleanup of a copy after a refused upload now need `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` on AWS, also on an unversioned bucket whose credentials cannot read its versioning (unreadable counts as versioned); the `r2` profile never calls them. `purgeScope` and `uploads.delete` throw without them, but `reconcile` and `sweepStaged` do not: each failure becomes a `cleanup.failed` event and a `failed` count, so orphans can quietly stop being collected.

  **Action needed:** check the permissions before upgrading and alert on `cleanup.failed`. Add `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` to the credentials, and if you wrote an adapter for a versioned store, delete every version of the key in `delete` (the conformance suite has a new case; pass `listAllVersions` in its context).

## 0.1.0

### Minor Changes

- [#1](https://github.com/noctcore/uploads/pull/1) [`7b83782`](https://github.com/noctcore/uploads/commit/7b83782e45327ca4e33781e88ebc50ba93a4f9ca) Thanks [@Shironex](https://github.com/Shironex)! - Add the core: `definePolicy`, `createUploads` with the intent, commit and proxied receive lifecycle, the sealed-copy check with a 64-byte signature table, keys built only by the package with `parseKey(...).ownedBy`, pinned downloads that take only an owned key, `displayName`, the staged sweep and the orphan reconciler, boot refusals for unsafe configuration, the frozen `ObjectStore` and `GrantStore` ports with their conformance suites (`@noctcore/uploads/testing`), memory and local-disk stores for development, and a clamd scanner (`@noctcore/uploads/clamd`).
