---
title: API reports
description: Where the public API of each package is recorded, entry by entry.
---

Every public entry has an API report in the repository: the runtime export names and every
declaration as the compiler emits it. CI compares the build with these files (`bun run check:api`),
so any change to the public API shows up in a pull request's diff.

| Entry | Report |
| --- | --- |
| `@noctcore/uploads` | [`api/uploads.index.api.txt`](https://github.com/noctcore/uploads/blob/main/api/uploads.index.api.txt) |
| `@noctcore/uploads/internal` (sibling packages only, not covered by semver) | [`api/uploads.internal.api.txt`](https://github.com/noctcore/uploads/blob/main/api/uploads.internal.api.txt) |
| `@noctcore/uploads/clamd` | [`api/uploads.clamd.api.txt`](https://github.com/noctcore/uploads/blob/main/api/uploads.clamd.api.txt) |
| `@noctcore/uploads/browser` | [`api/uploads.browser.api.txt`](https://github.com/noctcore/uploads/blob/main/api/uploads.browser.api.txt) |
| `@noctcore/uploads/testing` | [`api/uploads.testing.api.txt`](https://github.com/noctcore/uploads/blob/main/api/uploads.testing.api.txt) |
| `@noctcore/uploads-s3` | [`api/uploads-s3.index.api.txt`](https://github.com/noctcore/uploads/blob/main/api/uploads-s3.index.api.txt) |
| `@noctcore/uploads-redis` | [`api/uploads-redis.index.api.txt`](https://github.com/noctcore/uploads/blob/main/api/uploads-redis.index.api.txt) |
| `@noctcore/uploads-nestjs` | [`api/uploads-nestjs.index.api.txt`](https://github.com/noctcore/uploads/blob/main/api/uploads-nestjs.index.api.txt) |
| `@noctcore/uploads-nestjs/sweeps` | [`api/uploads-nestjs.sweeps.api.txt`](https://github.com/noctcore/uploads/blob/main/api/uploads-nestjs.sweeps.api.txt) |

The settings and what each refuses are in [Configuration](../configuration/).
