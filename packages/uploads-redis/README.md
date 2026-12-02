# @noctcore/uploads-redis

> [!WARNING]
> **Pre-production, 0.x.** Nothing here is released or stable yet. The API will change between minor
> versions; pin an exact version once it is published.

The Redis grant store for `@noctcore/uploads`: each grant is written once with its TTL
(`SET NX PX`) and spent with one `GETDEL`, so of any number of concurrent commits exactly one gets
it. Needs Redis 6.2 or later (an older server is refused with a clear error).

```ts
import { redisGrantStore } from '@noctcore/uploads-redis';
import { Redis } from 'ioredis';

const grants = redisGrantStore(new Redis(redisUrl));
await grants.verify();
```

Peer dependency: `ioredis` 5.4 or later.

Docs: <https://noctcore.github.io/uploads/build/stores/#the-redis-grant-store>. Source and issues:
<https://github.com/noctcore/uploads>.
