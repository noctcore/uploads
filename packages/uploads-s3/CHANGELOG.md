# @noctcore/uploads-s3

## 0.4.0

Release notes for every `@noctcore/uploads*` package in 0.4.0, with the full text of each entry: [v0.4.0](https://github.com/noctcore/uploads/releases/tag/v0.4.0).

### Patch Changes

- The docs and the README no longer say that the `aws` profile is proved by the store probe: it has not been run against real S3 yet. ([#51](https://github.com/noctcore/uploads/pull/51), [docs](https://noctcore.github.io/uploads/build/stores/))

  **Action needed:** if you use the `aws` profile, run the store probe against a test bucket of your own before you rely on it.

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

- Close the follow-ups from the error contract and erasure gates: `ObjectStore.delete` now erases every version of the key, and `UploadsEvent` gains `grant.restore_skipped`. ([#25](https://github.com/noctcore/uploads/pull/25))

  **Behaviour change:** minor because a port promise changes: `ObjectStore.delete` now says that a store keeping object versions erases every version and delete marker of the key (and only that key), like `deletePrefix`, and the audit hook's `UploadsEvent` gains `grant.restore_skipped`. The S3 store's `delete` reads the bucket's versioning first and, on a versioned bucket (or one whose versioning it cannot read), deletes by version id instead of adding a delete marker, so `purgeScope`, `uploads.delete`, `reconcile`, `sweepStaged` and the cleanup of a copy after a refused upload now need `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` on AWS, also on an unversioned bucket whose credentials cannot read its versioning (unreadable counts as versioned); the `r2` profile never calls them. `purgeScope` and `uploads.delete` throw without them, but `reconcile` and `sweepStaged` do not: each failure becomes a `cleanup.failed` event and a `failed` count, so orphans can quietly stop being collected.

  **Action needed:** check the permissions before upgrading and alert on `cleanup.failed`. Add `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` to the credentials, and if you wrote an adapter for a versioned store, delete every version of the key in `delete` (the conformance suite has a new case; pass `listAllVersions` in its context).

## 0.1.0

### Minor Changes

- [#4](https://github.com/noctcore/uploads/pull/4) [`fb34abc`](https://github.com/noctcore/uploads/commit/fb34abc17b8974baddb4f1886d8ab22f9ac41177) Thanks [@Shironex](https://github.com/Shironex)! - Add the S3 object store: `createS3Client` (connection and socket inactivity timeouts, checksums only where required) and `s3Store` with the `aws`, `r2` and `rustfs` profiles and the development-only `s3rver` profile. Presigned uploads use the strongest bind each store enforces: a POST policy pinning the exact size, key and type, or a PUT that signs `content-length`, `content-type`, `content-md5` and `if-none-match: *`. Reads and copies are pinned to the ETag, `inspect()` reports the `stage/` expiration rule (a dated rule only once its date has come, by the store's `clock` option, and on a versioned bucket only when the same rule expires every noncurrent version too) and public access without guessing, and `scripts/store-probe.ts` runs the conformance suite against a real R2 or AWS bucket.

### Patch Changes

- Updated dependencies [[`7b83782`](https://github.com/noctcore/uploads/commit/7b83782e45327ca4e33781e88ebc50ba93a4f9ca)]:
  - @noctcore/uploads@0.1.0
