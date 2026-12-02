# @noctcore/uploads-redis

## 0.1.0

### Minor Changes

- [#4](https://github.com/noctcore/uploads/pull/4) [`d9521a4`](https://github.com/noctcore/uploads/commit/d9521a4dd9dc0aa627026dc153338d533d92b311) Thanks [@Shironex](https://github.com/Shironex)! - Add the Redis grant store: `redisGrantStore(redis)` writes each grant once with its TTL (`SET NX PX`) and spends it with one `GETDEL`, under a configurable key prefix. Redis older than 6.2 is refused with a clear error at the first call or at `verify()`.

### Patch Changes

- Updated dependencies [[`7b83782`](https://github.com/noctcore/uploads/commit/7b83782e45327ca4e33781e88ebc50ba93a4f9ca)]:
  - @noctcore/uploads@0.1.0
