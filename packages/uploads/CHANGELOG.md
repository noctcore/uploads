# @noctcore/uploads

## 0.1.0

### Minor Changes

- [#1](https://github.com/noctcore/uploads/pull/1) [`7b83782`](https://github.com/noctcore/uploads/commit/7b83782e45327ca4e33781e88ebc50ba93a4f9ca) Thanks [@Shironex](https://github.com/Shironex)! - Add the core: `definePolicy`, `createUploads` with the intent, commit and proxied receive lifecycle, the sealed-copy check with a 64-byte signature table, keys built only by the package with `parseKey(...).ownedBy`, pinned downloads that take only an owned key, `displayName`, the staged sweep and the orphan reconciler, boot refusals for unsafe configuration, the frozen `ObjectStore` and `GrantStore` ports with their conformance suites (`@noctcore/uploads/testing`), memory and local-disk stores for development, and a clamd scanner (`@noctcore/uploads/clamd`).
