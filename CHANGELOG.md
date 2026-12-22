# Changelog

<!-- Generated from changelog/releases.json by harness release-notes. Edit the changesets, not this file. -->

Every `@noctcore/uploads*` package shares one version, so one section covers all of them. The same notes are on the [docs site](https://noctcore.github.io/uploads/changelog/) and in the GitHub release of each version.

> [!WARNING]
> Early 0.x releases are not meant for production apps yet.

## 0.4.0 (2026-12-22)

### Behaviour changes and actions needed

- `@noctcore/uploads-s3`: The docs and the README no longer say that the `aws` profile is proved by the store probe: it has not been run against real S3 yet. ([#51](https://github.com/noctcore/uploads/pull/51), [docs](https://noctcore.github.io/uploads/build/stores/))

  **Action needed:** if you use the `aws` profile, run the store probe against a test bucket of your own before you rely on it.

  <details><summary>Details</summary>

  No code changed. The same two binds pass the conformance suite on RustFS in CI, R2 has passed the probe, and the probe runs on AWS before 1.0.

  </details>

- `@noctcore/uploads`: The memory store matches header and form field names in any casing, and refuses a signed PUT whose `If-None-Match` was changed or left out, as a real store does. ([#45](https://github.com/noctcore/uploads/pull/45), [docs](https://noctcore.github.io/uploads/build/stores/))

  **Behaviour change:** a test that sends a tampered header or form field under another casing, changes `If-None-Match`, or adds `Transfer-Encoding`, got 200 or 204 and is now refused. An override with an empty value now leaves that name out. So an empty `Content-Length` under the name as `presign` spells it, refused before, is accepted when the body has the signed length, because the client then sends the real length. Of two casings of one name the last non-empty value now counts, so a wrong value under the name as `presign` spells it, followed by the right one in another casing, refused before, is accepted. No running app is affected: production refuses the memory store.

  <details><summary>Details</summary>

  Header names returned by `presign` are unchanged.

  </details>

- `@noctcore/uploads`: The `upload.refused` audit event now carries `declaredBytes` and `actualBytes`, and `intent.refused` carries `declaredBytes`, so a near miss can be told from abuse without reading the detail. ([#46](https://github.com/noctcore/uploads/pull/46), [docs](https://noctcore.github.io/uploads/reference/errors/))

  **Behaviour change:** your audit hook receives the new fields on these two events. Both are always present and null when unknown. What `intent`, `commit` and `receive` return to the caller is unchanged. `commit` now also throws `UploadsUsageError` for a `principalId` that is not a non-empty string of at most 256 characters.

  **Action needed:** a test or fake that builds one of these events by hand must add the new fields. An audit sink with a fixed set of columns needs room for them.

  <details><summary>Details</summary>

  `actualBytes` is a lower bound for a proxied body that ran too long, because reading stops at the first chunk past the declared size. The `declaredBytes` of `intent.refused` is what the caller passed (unchecked on a `size` refusal), and null when it is not a finite number. The docs also say now that a grant presented by another principal is spent: its staged object is deleted and the owner starts over with a new intent.

  The `UploadsUsageError` for a malformed `principalId` is thrown before the grant is taken, so the grant stays unspent. Before this, a `null` principal from untyped code skipped the comparison and the upload was accepted, and any other malformed value spent the grant.

  </details>

- `@noctcore/uploads`: Add the `runClaim` option to `sweepStaged` and `reconcile`, so a plain cron that fires on every replica runs each tick on one of them. ([#47](https://github.com/noctcore/uploads/pull/47), [docs](https://noctcore.github.io/uploads/build/sweeps/))

  **Behaviour change:** both results carry a new `skipped` field, false unless `runClaim` is passed and the run was already claimed within its ttl, by another replica or an earlier run of this one. Code that builds a `StagedSweepResult` or `ReconcileResult` itself, or compares a whole result, needs the field.

  **Action needed:** nothing, unless you want the claim: pass `runClaim: { ttl: minutes(30) }` for an hourly cron, and give each bucket its own `redisGrantStore` prefix when several share one Redis (two apps, two environments, or two `createUploads` in one app).

  <details><summary>Details</summary>

  The claim uses the grant store's existing `create`, so no adapter changes. It saves list calls and is not a lock. It is held until its ttl, also when the run ends early or throws, so an outage inside a claimed run has `retryable: false`. A grant store that cannot answer throws `UploadsUnavailableError` instead of running unclaimed.

  </details>

### New

- `@noctcore/uploads`: Add `@noctcore/uploads/browser` with `md5Base64(file)`, the base64 MD5 that a `signed-put` store (R2, RustFS) needs at intent and that WebCrypto cannot compute. ([#48](https://github.com/noctcore/uploads/pull/48), [docs](https://noctcore.github.io/uploads/build/getting-started/))

  <details><summary>Details</summary>

  The helper reads the file as a stream, so a large file is never held in memory, and the entry imports nothing, so it adds no Node code to a browser bundle. Hashing runs on the calling thread; move it into a Web Worker for large files.

  </details>

## 0.3.0 (2026-12-03)

### Behaviour changes and actions needed

- `@noctcore/uploads`, `@noctcore/uploads-s3`: Narrow the root exports of @noctcore/uploads to what an app uses, and publish the stability policy and support matrix. ([#35](https://github.com/noctcore/uploads/pull/35), [docs](https://noctcore.github.io/uploads/reference/stability/))

  **Behaviour change:** these root exports are gone: `ExactLengthGuard`, `LengthMismatchError`, `downloadHeaders`, `contentDisposition`, `sniff`, `SNIFF_BYTES`, `PROXIED_GRANT_TTL` and `STAGE_PREFIX`. The API snapshot no longer lists the Node `Transform` surface.

  **Action needed:** use `openDownload()` instead of `downloadHeaders` and `contentDisposition` (its `headers` include `Content-Disposition`; pass the disposition as an option) and `downloadUrl()` for links; use the literal `stage` (keys start with `stage/`) where you wrote `STAGE_PREFIX`; for `sniff` and the sniff size, read `SNIFFABLE_TYPES` or copy the check you need. `ExactLengthGuard` and `LengthMismatchError` have no replacement: no app could see an error of that class, the checks turn it into a refusal. The sibling store packages import the one helper they need from `@noctcore/uploads/internal`, which is not covered by semver.

### Docs

- Test the peer dependency floors and the newest releases in CI, and check the jobs peer range against the registry. No package change. ([#34](https://github.com/noctcore/uploads/pull/34))

## 0.2.0 (2026-12-03)

### Behaviour changes and actions needed

- `@noctcore/uploads`, `@noctcore/uploads-nestjs`, `@noctcore/uploads-s3`: Make `purgeScope` erase a scope for real, let the orphan reconciler resume past its scan cap, and close the follow-ups from the core and Nest gates. ([#21](https://github.com/noctcore/uploads/pull/21))

  **Behaviour change:** the `ObjectStore.deletePrefix` contract now promises that nothing stays readable under the prefix by any handle the store keeps, so a store that keeps object versions must delete every version and delete marker too (the S3 store does; custom adapters that keep versions must do the same). `purgeScope` also deletes the scope's staged objects under `stage/<policy>/<scope>/`, so its returned count includes them. On AWS a purge now needs `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` as well, and fails without them; the `r2` profile never asks about versions.

  **Action needed:** if you wrote an adapter for a versioned store, list and delete versions in `deletePrefix`; the conformance suite has a new case for it (pass `listAllVersions` in its context on a versioned store). On AWS, add the three version permissions to the credentials that purge. Erase in this order: revoke the principal's grants (epoch bump), `purgeScope`, then again after the longest grant TTL.

  <details><summary>Details</summary>

  `reconcile` takes `startAfter` and returns `resumeAfter`, and each uploads instance continues where its last run for the policy stopped, so a prefix above `orphans.scanCap` is covered over several runs.

  The local disk store reports only failures on its own directories as a moved directory (and lock errors only on Windows), and no longer crashes when a body stream fails before the store reads it. A full window of non-text bytes is no longer taken for markup when sniffing text types. `ProxiedUploadRoute` keeps its route body in a `#handle` private name, so a subclass can define its own `handle`.

  </details>

- `@noctcore/uploads`, `@noctcore/uploads-nestjs`, `@noctcore/uploads-redis`: Settle the error contract (a refusal is a verdict on the upload, an outage throws one typed error, a spent grant comes back when nothing was sealed) and add `stat` and `delete` for one owned key. ([#22](https://github.com/noctcore/uploads/pull/22))

  **Behaviour change:** a port that cannot answer (the object store, the grant store, the session epoch fence or the scanner) now throws `UploadsUnavailableError` with `source`, `retryable` and the raw error as `cause`, instead of the raw SDK error. A scanner that cannot judge a file is one of those outages: `scan_unavailable` is no longer a `CommitRefusal` or `ReceiveRefusal`, and the commit throws `UploadsUnavailableError` with `source: 'scanner'` (still never an acceptance). `ProxiedUploadRoute` answers every outage with 503 `{ error: { code: 'unavailable', retryable } }` instead of 500 `internal`, and `REFUSAL_STATUS` is now a partial table read through `refusalStatus(reason)`, which answers `DEFAULT_REFUSAL_STATUS` (422) for a reason it does not list. The staged object now lives until the verdict instead of being deleted right after the copy.

  **Action needed:** replace checks for `reason === 'scan_unavailable'` with a catch of `UploadsUnavailableError` (answer 503, retry when `retryable` is true); if you index `REFUSAL_STATUS` yourself, call `refusalStatus(reason)`; keep a default branch when you switch over the refusal unions or `UploadsEvent`, which may gain members in a minor from now on.

  <details><summary>Details</summary>

  A grant spent by a commit that sealed nothing (`missing`, or an outage before anything sealed remained) is put back with its remaining TTL by the caller whose take won, so the client retries with the same grant and it still attaches at most once; the audit hook records `grant.restored` or `grant.restore_failed`.

  `uploads.stat(policy, ownedKey)` returns the size, pinned type and last modified time of one sealed object (or null), and `uploads.delete(policy, ownedKey)` deletes it and says whether it existed; both refuse a raw key, like downloads. The grant store conformance suite has a case for putting a taken grant back, and the object store suite checks that `lastModified` is a valid date.

  </details>

- `@noctcore/uploads`, `@noctcore/uploads-nestjs`, `@noctcore/uploads-s3`: Close the follow-ups from the error contract and erasure gates: `ObjectStore.delete` now erases every version of the key, and `UploadsEvent` gains `grant.restore_skipped`. ([#25](https://github.com/noctcore/uploads/pull/25))

  **Behaviour change:** minor because a port promise changes: `ObjectStore.delete` now says that a store keeping object versions erases every version and delete marker of the key (and only that key), like `deletePrefix`, and the audit hook's `UploadsEvent` gains `grant.restore_skipped`. The S3 store's `delete` reads the bucket's versioning first and, on a versioned bucket (or one whose versioning it cannot read), deletes by version id instead of adding a delete marker, so `purgeScope`, `uploads.delete`, `reconcile`, `sweepStaged` and the cleanup of a copy after a refused upload now need `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` on AWS, also on an unversioned bucket whose credentials cannot read its versioning (unreadable counts as versioned); the `r2` profile never calls them. `purgeScope` and `uploads.delete` throw without them, but `reconcile` and `sweepStaged` do not: each failure becomes a `cleanup.failed` event and a `failed` count, so orphans can quietly stop being collected.

  **Action needed:** check the permissions before upgrading and alert on `cleanup.failed`. Add `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` to the credentials, and if you wrote an adapter for a versioned store, delete every version of the key in `delete` (the conformance suite has a new case; pass `listAllVersions` in its context).

  <details><summary>Details</summary>

  `ProxiedUploadRoute` answers an `UploadsUnavailableError` thrown by `accepted` as 503 with `retryable: false`, because the upload is sealed and the grant spent. `createUploads` types a failing `store.inspect` as `UploadsUnavailableError`. A grant that expired before it could be put back is audited as `grant.restore_skipped`. The S3 `deletePrefix` count no longer counts a key twice when its versions straddle a page.

  The docs now say what `retryable` can and cannot promise (a lost Redis reply, work after a commit), which errors are not typed (your audit hook and `ClaimIndex`), and what the epoch bump covers before `purgeScope`. The example app logs a failed delete after a commit instead of answering 503, and its filter no longer writes into a response that already started.

  </details>

## 0.1.0 (2026-12-02)

### New

- `@noctcore/uploads`: Add the core: `definePolicy`, `createUploads` with the intent, commit and proxied receive lifecycle, the sealed-copy check with a 64-byte signature table, keys built only by the package with `parseKey(...).ownedBy`, pinned downloads that take only an owned key, `displayName`, the staged sweep and the orphan reconciler, boot refusals for unsafe configuration, the frozen `ObjectStore` and `GrantStore` ports with their conformance suites (`@noctcore/uploads/testing`), memory and local-disk stores for development, and a clamd scanner (`@noctcore/uploads/clamd`). ([#1](https://github.com/noctcore/uploads/pull/1))

- `@noctcore/uploads-nestjs`: Add the NestJS module: `UploadsModule.forRoot` and `forRootAsync` create the uploads service once and stop the boot when the core refuses the configuration; `ProxiedUploadRoute` is the proxied byte route (`POST :policy/:grant`, raw `application/octet-stream` with an exact length, the grant as its credential so the route is `@Public()` while CSRF stays on, a 500 without spending the grant when a body parser read the body first, `allow` and `accepted` hooks); `fenceFromAuth(auth)` connects the session epoch of `@noctcore/auth`; and `@noctcore/uploads-nestjs/sweeps` registers `uploads.staged` and `uploads.orphans.<policy>` as `@noctcore/jobs` sweeps, so one replica runs each tick. ([#7](https://github.com/noctcore/uploads/pull/7))

- `@noctcore/uploads-redis`: Add the Redis grant store: `redisGrantStore(redis)` writes each grant once with its TTL (`SET NX PX`) and spends it with one `GETDEL`, under a configurable key prefix. ([#4](https://github.com/noctcore/uploads/pull/4))

  <details><summary>Details</summary>

  Add the Redis grant store: `redisGrantStore(redis)` writes each grant once with its TTL (`SET NX PX`) and spends it with one `GETDEL`, under a configurable key prefix. Redis older than 6.2 is refused with a clear error at the first call or at `verify()`.

  </details>

- `@noctcore/uploads-s3`: Add the S3 object store: `createS3Client` (connection and socket inactivity timeouts, checksums only where required) and `s3Store` with the `aws`, `r2` and `rustfs` profiles and the development-only `s3rver` profile. ([#4](https://github.com/noctcore/uploads/pull/4))

  <details><summary>Details</summary>

  Add the S3 object store: `createS3Client` (connection and socket inactivity timeouts, checksums only where required) and `s3Store` with the `aws`, `r2` and `rustfs` profiles and the development-only `s3rver` profile. Presigned uploads use the strongest bind each store enforces: a POST policy pinning the exact size, key and type, or a PUT that signs `content-length`, `content-type`, `content-md5` and `if-none-match: *`. Reads and copies are pinned to the ETag, `inspect()` reports the `stage/` expiration rule (a dated rule only once its date has come, by the store's `clock` option, and on a versioned bucket only when the same rule expires every noncurrent version too) and public access without guessing, and `scripts/store-probe.ts` runs the conformance suite against a real R2 or AWS bucket.

  </details>
