---
'@noctcore/uploads-s3': patch
---

The docs and the README no longer say that the `aws` profile is proved by the store probe: it has not been run against real S3 yet.

Action needed: if you use the `aws` profile, run the store probe against a test bucket of your own before you rely on it.

Docs: /build/stores/

No code changed. The same two binds pass the conformance suite on RustFS in CI, R2 has passed the probe, and the probe runs on AWS before 1.0.
