---
'@noctcore/uploads': minor
'@noctcore/uploads-redis': minor
'@noctcore/uploads-nestjs': minor
---

Settle the error contract (a refusal is a verdict on the upload, an outage throws one typed error, a spent grant comes back when nothing was sealed) and add `stat` and `delete` for one owned key.

Behaviour change: a port that cannot answer (the object store, the grant store, the session epoch fence or the scanner) now throws `UploadsUnavailableError` with `source`, `retryable` and the raw error as `cause`, instead of the raw SDK error. A scanner that cannot judge a file is one of those outages: `scan_unavailable` is no longer a `CommitRefusal` or `ReceiveRefusal`, and the commit throws `UploadsUnavailableError` with `source: 'scanner'` (still never an acceptance). `ProxiedUploadRoute` answers every outage with 503 `{ error: { code: 'unavailable', retryable } }` instead of 500 `internal`, and `REFUSAL_STATUS` is now a partial table read through `refusalStatus(reason)`, which answers `DEFAULT_REFUSAL_STATUS` (422) for a reason it does not list. The staged object now lives until the verdict instead of being deleted right after the copy.

Action needed: replace checks for `reason === 'scan_unavailable'` with a catch of `UploadsUnavailableError` (answer 503, retry when `retryable` is true); if you index `REFUSAL_STATUS` yourself, call `refusalStatus(reason)`; keep a default branch when you switch over the refusal unions or `UploadsEvent`, which may gain members in a minor from now on.

A grant spent by a commit that sealed nothing (`missing`, or an outage before anything sealed remained) is put back with its remaining TTL by the caller whose take won, so the client retries with the same grant and it still attaches at most once; the audit hook records `grant.restored` or `grant.restore_failed`.

`uploads.stat(policy, ownedKey)` returns the size, pinned type and last modified time of one sealed object (or null), and `uploads.delete(policy, ownedKey)` deletes it and says whether it existed; both refuse a raw key, like downloads. The grant store conformance suite has a case for putting a taken grant back, and the object store suite checks that `lastModified` is a valid date.
