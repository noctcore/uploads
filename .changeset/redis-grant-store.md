---
'@noctcore/uploads-redis': minor
---

Add the Redis grant store: `redisGrantStore(redis)` writes each grant once with its TTL (`SET NX PX`) and spends it with one `GETDEL`, under a configurable key prefix. Redis older than 6.2 is refused with a clear error at the first call or at `verify()`.
