# @noctcore/uploads-s3

## 0.1.0

### Minor Changes

- [#4](https://github.com/noctcore/uploads/pull/4) [`fb34abc`](https://github.com/noctcore/uploads/commit/fb34abc17b8974baddb4f1886d8ab22f9ac41177) Thanks [@Shironex](https://github.com/Shironex)! - Add the S3 object store: `createS3Client` (connection and socket inactivity timeouts, checksums only where required) and `s3Store` with the `aws`, `r2` and `rustfs` profiles and the development-only `s3rver` profile. Presigned uploads use the strongest bind each store enforces: a POST policy pinning the exact size, key and type, or a PUT that signs `content-length`, `content-type`, `content-md5` and `if-none-match: *`. Reads and copies are pinned to the ETag, `inspect()` reports the `stage/` expiration rule (a dated rule only once its date has come, by the store's `clock` option, and on a versioned bucket only when the same rule expires every noncurrent version too) and public access without guessing, and `scripts/store-probe.ts` runs the conformance suite against a real R2 or AWS bucket.

### Patch Changes

- Updated dependencies [[`7b83782`](https://github.com/noctcore/uploads/commit/7b83782e45327ca4e33781e88ebc50ba93a4f9ca)]:
  - @noctcore/uploads@0.1.0
