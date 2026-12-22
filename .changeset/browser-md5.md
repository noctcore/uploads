---
'@noctcore/uploads': minor
---

Add `@noctcore/uploads/browser` with `md5Base64(file)`, the base64 MD5 that a `signed-put` store (R2, RustFS) needs at intent and that WebCrypto cannot compute.

Docs: /build/getting-started/

The helper reads the file as a stream, so a large file is never held in memory, and the entry imports nothing, so it adds no Node code to a browser bundle. Hashing runs on the calling thread; move it into a Web Worker for large files.
