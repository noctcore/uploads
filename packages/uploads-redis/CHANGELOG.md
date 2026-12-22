# @noctcore/uploads-redis

## 0.4.0

No changes of its own: every `@noctcore/uploads*` package is released together. See the [0.4.0 release notes](https://github.com/noctcore/uploads/releases/tag/v0.4.0).

## 0.3.0

No changes of its own: every `@noctcore/uploads*` package is released together. See the [0.3.0 release notes](https://github.com/noctcore/uploads/releases/tag/v0.3.0).

## 0.2.0

Release notes for every `@noctcore/uploads*` package in 0.2.0, with the full text of each entry: [v0.2.0](https://github.com/noctcore/uploads/releases/tag/v0.2.0).

### Minor Changes

- Settle the error contract (a refusal is a verdict on the upload, an outage throws one typed error, a spent grant comes back when nothing was sealed) and add `stat` and `delete` for one owned key. ([#22](https://github.com/noctcore/uploads/pull/22))

  **Behaviour change:** a port that cannot answer (the object store, the grant store, the session epoch fence or the scanner) now throws `UploadsUnavailableError` with `source`, `retryable` and the raw error as `cause`, instead of the raw SDK error. A scanner that cannot judge a file is one of those outages: `scan_unavailable` is no longer a `CommitRefusal` or `ReceiveRefusal`, and the commit throws `UploadsUnavailableError` with `source: 'scanner'` (still never an acceptance). `ProxiedUploadRoute` answers every outage with 503 `{ error: { code: 'unavailable', retryable } }` instead of 500 `internal`, and `REFUSAL_STATUS` is now a partial table read through `refusalStatus(reason)`, which answers `DEFAULT_REFUSAL_STATUS` (422) for a reason it does not list. The staged object now lives until the verdict instead of being deleted right after the copy.

  **Action needed:** replace checks for `reason === 'scan_unavailable'` with a catch of `UploadsUnavailableError` (answer 503, retry when `retryable` is true); if you index `REFUSAL_STATUS` yourself, call `refusalStatus(reason)`; keep a default branch when you switch over the refusal unions or `UploadsEvent`, which may gain members in a minor from now on.

## 0.1.0

### Minor Changes

- [#4](https://github.com/noctcore/uploads/pull/4) [`d9521a4`](https://github.com/noctcore/uploads/commit/d9521a4dd9dc0aa627026dc153338d533d92b311) Thanks [@Shironex](https://github.com/Shironex)! - Add the Redis grant store: `redisGrantStore(redis)` writes each grant once with its TTL (`SET NX PX`) and spends it with one `GETDEL`, under a configurable key prefix. Redis older than 6.2 is refused with a clear error at the first call or at `verify()`.

### Patch Changes

- Updated dependencies [[`7b83782`](https://github.com/noctcore/uploads/commit/7b83782e45327ca4e33781e88ebc50ba93a4f9ca)]:
  - @noctcore/uploads@0.1.0
