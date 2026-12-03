# Changelog

<!-- Generated from changelog/releases.json by harness release-notes. Edit the changesets, not this file. -->

Every `@noctcore/uploads*` package shares one version, so one section covers all of them. The same notes are on the [docs site](https://noctcore.github.io/uploads/changelog/) and in the GitHub release of each version.

> [!WARNING]
> Early 0.x releases are not meant for production apps yet.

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
