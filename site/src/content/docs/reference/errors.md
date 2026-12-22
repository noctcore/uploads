---
title: Errors and refusals
description: 'What each call returns as a refusal, what it throws, and when a spent grant comes back.'
---

Every call answers in one of three ways, and only one of them is about the upload itself:

| Outcome | Means | What to do |
| --- | --- | --- |
| A refusal: `{ ok: false, reason }` | A verdict on this upload or grant: wrong size, wrong type, an expired grant, infected bytes | Show the reason to the client; it is safe to show |
| `UploadsUnavailableError` (thrown) | A port could not answer: the object store, the grant store, the session epoch fence or the scanner | Answer 503; retry when `retryable` is true |
| `UploadsUsageError` (thrown) | Your code broke the call's contract: an unregistered policy, a malformed scope, a raw key where an owned key belongs | Fix the code; it is a bug, answer 500 |

`UploadsConfigError` is thrown only by `createUploads` (and the adapters' constructors) for a setup
that cannot keep the package's promises: see [the boot refusals](../boot-refusals/).

No raw SDK error crosses the API. Each port is wrapped once inside the package; a failure that is
not one of the package's own errors becomes an `UploadsUnavailableError` with the raw error as its
`cause`. Log the cause; send neither it nor the message to the client.

## Per call

| Call | Returns a refusal | Throws `UploadsUnavailableError` | Throws `UploadsUsageError` |
| --- | --- | --- | --- |
| `intent` | `size`, `type`, `md5` | the fence, the store (`presign`) or the grant store failed; no grant exists | unregistered policy, bad scope or principal, ambiguous shape |
| `commit` | `expired`, `missing`, `size`, `type`, `signature`, `changed`, `infected` | the grant store, the fence, the store or the scanner failed | unregistered policy, bad principal (the grant stays unspent) |
| `receive` | the `commit` reasons, plus `media_type` and `length` | as `commit`; also the store failing while the body is written | unregistered policy |
| `downloadUrl`, `openDownload` | none (`openDownload` answers null when the object is gone) | the store failed | raw or foreign key, `inline` on an attachment policy, bad `ttl` |
| `stat` | none (null when the object is gone) | the store failed | raw or foreign key |
| `delete` | none (false when the object was already gone) | the store failed | raw or foreign key |
| `purgeScope` | none | the store failed | unregistered policy, bad scope |
| `sweepStaged`, `reconcile` | none (`skipped: true` when the run was already claimed within its `runClaim.ttl`, by another replica or an earlier run of this one) | listing the store failed (a failed delete is only counted); with `runClaim`, also the grant store, and then the sweep did not run | unregistered policy, bad `runClaim.ttl` |
| `parseKey` | none (null for anything that is not an exact key of the policy) | never | unregistered policy |

A body that fails or has the wrong length on `receive` is the client's fault and stays a `length`
refusal, whatever the store answered after it.

## `UploadsUnavailableError`

```ts
import { UploadsUnavailableError } from '@noctcore/uploads';

try {
  const result = await uploads.commit(avatar, { grant, principalId: user.id });
  if (!result.ok) return refuse(422, result.reason);
} catch (error) {
  if (error instanceof UploadsUnavailableError) {
    log.error('upload port down', { source: error.source, cause: error.cause });
    return refuse(503, 'unavailable', { retryable: error.retryable });
  }
  throw error;
}
```

| Field | Value |
| --- | --- |
| `source` | `object_store`, `grant_store`, `fence` or `scanner`. A scan that failed because the store's bytes stopped arriving is `object_store`. |
| `retryable` | True when the same call with the same input can succeed once the port is back: no grant was spent, or the spent grant was put back. False when a spent grant could not be put back (or had expired meanwhile); the client starts over with a new intent. Also false when a sweep called with `runClaim` failed after it took the claim. See the caveats below. |
| `cause` | The raw error of the port, for your logs. |

Three caveats on `retryable`:

- On Redis, a `take` whose reply is lost (the connection drops after the server ran it) throws
  `retryable: true` although the grant is already gone. It fails closed: the retry finds an
  unknown grant and gets an `expired` refusal, and the client starts over with a new intent. Treat
  `retryable` as "worth trying once", not as a promise that the same grant still works.
- After a commit succeeded, the grant is spent whatever happens next. An `UploadsUnavailableError`
  from your own follow-up work (deleting the replaced file, a read through the instance inside
  `accepted`) says nothing about the grant: `ProxiedUploadRoute` answers it `retryable: false`
  from `accepted`, and in your own code catch it, log it and let the orphan reconciler finish the
  job, as the example app does.
- A sweep called with `runClaim` keeps its claim when it throws, so the same call answers
  `skipped: true` until the ttl ends. An outage after the claim was taken therefore has
  `retryable: false`: let the first tick after the ttl run it. When the claim itself could not be
  made (`source: 'grant_store'`), `retryable` is true and nothing ran. If only the reply was lost on
  Redis, the claim may exist, and the retry then answers `skipped: true`. See
  [a plain cron on several replicas](../../build/sweeps/#a-plain-cron-on-several-replicas).

Only the package's own ports are typed. What your own code supplies is not wrapped: the audit hook
(your `record`) and the `ClaimIndex` you pass to `reconcile` throw what they throw, because only you
can say what their failure means. A `claimed` that throws stops the run before anything is deleted,
and the raw error reaches your scheduler. During boot, a store whose `inspect` fails also throws
`UploadsUnavailableError` from `createUploads`.

A scanner that cannot judge a file (down, timed out, over its stream limit, an answer it does not
understand) is an outage, not a refusal: it throws with `source: 'scanner'`. It still fails
closed: nothing is accepted, and the sealed copy is deleted.

## When a spent grant comes back

A grant is spent with one atomic take before any work starts. It is put back, exactly as it was
and for what is left of its TTL, only when nothing was sealed:

- `missing`: the client committed before its upload finished. It can finish the upload and commit
  again with the same grant.
- An outage before anything sealed remained: the store or the fence failed before the copy, the
  store failed while a proxied body was written, or the copy was made and then deleted again after
  a store or scanner failure. The staging object is kept for the retry.

It is never put back after an acceptance, after any other refusal (`expired`, `size`, `type`,
`signature`, `changed`, `infected`, `length`), or when the sealed copy could not be deleted (the
outage then has `retryable: false`). Only the caller whose take won puts it back, and the next
commit runs every check again on a new sealed copy, so a grant still attaches at most once (attack
U7). The audit hook records `grant.restored`; `grant.restore_failed` when the grant store refused
it; and `grant.restore_skipped` when the grant had expired before it could be put back (nothing was
left to restore, and the outage is `retryable: false`).

### A grant that does not fit the call

`commit` takes the grant before it compares anything, so a grant presented by another principal is
spent, not only refused. Its staged object is deleted and nothing is put back. The owner's own
later `commit` gets `expired`: they ask for a new intent and upload again. This is on purpose. A
grant that reached someone else is cancelled, not left live.

`commit` does the same with a grant that was minted for another policy, or whose principal's
session epoch has moved, and with one past its expiry that the grant store still holds. A grant the
store has already dropped is only unknown: there is no record, so nothing is deleted. A grant for a
policy that this instance does not register (two services sharing a grant store) is spent too, but
its staged object is left to the bucket's expiration rule or `sweepStaged`.

A grant of the other shape is also spent. A proxied grant given to `commit` has anything staged
under it deleted: usually nothing, unless an earlier `receive` met an outage. A presigned grant
given to `receive` leaves its staged object for the expiration rule or `sweepStaged`, because
`receive` deletes nothing for a grant it refuses.

A `principalId` that is not a non-empty string of at most 256 characters is a bug in your code, not
a mismatch: `commit` throws `UploadsUsageError` before it takes the grant.

`receive` is given no principal, so it compares none: on the proxied route the grant itself is the
credential. The policy, the shape, the expiry and the session epoch of the principal the grant was
minted for are still checked. Hand a grant only to the caller you authorized at `intent`. A request
refused for its `Content-Type`, its `Transfer-Encoding` or a missing or malformed `Content-Length`
is turned away before the grant is taken, and leaves it unspent.

## Sizes on the refusal events

The audit hook gets the numbers behind a refusal, so a miss by one byte can be told from a 2 GB
body without parsing `detail`. The client gets no more than before: a refused `intent`, `commit`
or `receive` returns `reason` alone, with no size and no detail.

| Event | `declaredBytes` | `actualBytes` |
| --- | --- | --- |
| `intent.refused` | the `size` passed to `intent`; null when it is not a finite number | the event has no such field |
| `upload.refused` | the size the grant was minted for; null when no grant record was read | what was measured, below; null when nothing was |

Both fields of `upload.refused` are always there. `actualBytes` is:

- The size of the staged or sealed object, when `commit` or `receive` refuses it after the upload
  (`size`, `type`, `signature`, `changed`, `infected`).
- The `Content-Length` of a `receive` request, when it is a valid number that differs from the
  declared size.
- The bytes counted of a `receive` body that was too long, too short or broke off. A body that is
  too long is cut off at the first chunk past the declared size, so this number is a **lower
  bound**, not the size the client was sending.

It is null for `missing`, `expired` and `media_type`, for a request with `Transfer-Encoding` or
without a valid `Content-Length`, and when the store failed to take a body that had nothing wrong
with it.

On a `size` refusal, `declaredBytes` of `intent.refused` is what the caller passed: it can be
zero, negative, fractional or over `maxBytes`. A file over the policy's `maxBytes` is refused
there, so that is where an oversized file usually shows.

## The unions grow

`CommitRefusal`, `ReceiveRefusal`, `IntentRefusal` and the audit hook's `UploadsEvent` may gain
members in a minor release. Keep a default branch when you switch over them. The NestJS route's
`REFUSAL_STATUS` answers a reason it does not list with `DEFAULT_REFUSAL_STATUS` (422); see
[NestJS](../../build/nestjs/).
