---
title: Getting started
description: Where the packages stand and what each one will be for.
---

Nothing is published yet, so there is nothing to install. The workspace has four packages, each an
empty shell until its lane lands:

| Package | What it is |
| --- | --- |
| `@noctcore/uploads` | The core: policies, keys, grants, sniffing, sealing, sweeps, the memory and local-disk stores (development only: production refuses them, and the local-disk store does not defend against another process writing to its root), the clamd scanner and the conformance suite. No runtime dependencies. |
| `@noctcore/uploads-s3` | The S3 store with `aws`, `r2` and `rustfs` profiles (and `s3rver` for local development): see [Object stores](../stores/). |
| `@noctcore/uploads-redis` | The Redis grant store. |
| `@noctcore/uploads-nestjs` | The NestJS module, the proxied upload route and the sweeps on `@noctcore/jobs`. |

This page becomes the install and first-upload guide with the first release.
