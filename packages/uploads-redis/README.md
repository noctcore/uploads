# @noctcore/uploads-redis

> [!WARNING]
> **Pre-production, 0.x.** Nothing here is released or stable yet. The API will change between minor
> versions; pin an exact version once it is published.

The Redis grant store for `@noctcore/uploads`: single-use grants stored as a hash with an expiry and spent with one `GETDEL` (Redis 6.2 or later).

Docs: <https://noctcore.github.io/uploads/>. Source and issues: <https://github.com/noctcore/uploads>.
