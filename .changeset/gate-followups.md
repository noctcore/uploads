---
'@noctcore/uploads': minor
'@noctcore/uploads-s3': minor
'@noctcore/uploads-nestjs': minor
---

Close the follow-ups from the error contract and erasure gates. Minor because a port promise changes: `ObjectStore.delete` now says that a store keeping object versions erases every version and delete marker of the key (and only that key), like `deletePrefix`, and the audit hook's `UploadsEvent` gains `grant.restore_skipped`.

Breaking: the S3 store's `delete` reads the bucket's versioning first and, on a versioned bucket (or one whose versioning it cannot read), deletes by version id instead of adding a delete marker, so `uploads.delete`, the orphan reconciler and the removal of a refused sealed copy now need `s3:GetBucketVersioning`, `s3:ListBucketVersions` and `s3:DeleteObjectVersion` on AWS, as a purge does; the `r2` profile never calls them. Migration: add those permissions to the credentials, and if you wrote an adapter for a versioned store, delete every version of the key in `delete` (the conformance suite has a new case; pass `listAllVersions` in its context).

Fixed: `ProxiedUploadRoute` answers an `UploadsUnavailableError` thrown by `accepted` as 503 with `retryable: false`, because the upload is sealed and the grant spent; `createUploads` types a failing `store.inspect` as `UploadsUnavailableError`; a grant that expired before it could be put back is audited as `grant.restore_skipped`; the S3 `deletePrefix` count no longer counts a key twice when its versions straddle a page. The docs now say what `retryable` can and cannot promise (a lost Redis reply, work after a commit), which errors are not typed (your audit hook and `ClaimIndex`), and what the epoch bump covers before `purgeScope`. The example app logs a failed delete after a commit instead of answering 503, and its filter no longer writes into a response that already started.
