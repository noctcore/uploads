---
'@noctcore/uploads': minor
---

Add the core: `definePolicy`, `createUploads` with the intent, commit and proxied receive lifecycle, the sealed-copy check with a 64-byte signature table, keys built only by the package with `parseKey(...).ownedBy`, pinned downloads that take only an owned key, `displayName`, the staged sweep and the orphan reconciler, boot refusals for unsafe configuration, the frozen `ObjectStore` and `GrantStore` ports with their conformance suites (`@noctcore/uploads/testing`), memory and local-disk stores for development, and a clamd scanner (`@noctcore/uploads/clamd`).
