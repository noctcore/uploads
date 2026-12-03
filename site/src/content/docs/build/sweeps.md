---
title: Sweeps
description: The staged sweep and the orphan reconciler, on @noctcore/jobs or any scheduler.
---

Two kinds of bytes outlive their request: staged objects nobody committed, and sealed objects whose
row was never written (a crash between the commit and your database write). Two sweeps clean them
up. Both are plain functions on the uploads instance; `@noctcore/uploads-nestjs/sweeps` registers
them on `@noctcore/jobs`.

## The staged sweep

`uploads.sweepStaged({ limit })` deletes objects under `stage/` older than the longest grant TTL
plus one hour. It looks at up to `limit` keys per run (default 1000) and continues where the
previous run stopped, so young objects at the front of the prefix never hide old ones behind them.

It backs up the bucket's lifecycle rule on `stage/`; it does not replace it. Production refuses to
boot without that rule (or `lifecycle: 'external'` written out). An AWS rule:

```json
{
  "Rules": [
    {
      "ID": "expire-staged-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "stage/" },
      "Expiration": { "Days": 1 }
    }
  ]
}
```

## The orphan reconciler

`uploads.reconcile(policy, { claimIndex, armed })` lists the policy's prefix, asks your
`ClaimIndex` which keys your rows hold (in batches of 500), and treats the rest as orphans:

```ts
const avatarClaims: ClaimIndex = {
  claimed: async (keys) => {
    const rows = await db.user.findMany({ where: { avatarKey: { in: [...keys] } }, select: { avatarKey: true } });

    return new Set(rows.map((row) => row.avatarKey));
  },
};
```

What it never deletes:

- objects younger than the age floor (default 24 hours; boot refuses a floor below 12 times the
  longest grant TTL);
- objects without a last-modified date;
- objects written before your newest database restore plus one hour, when you pass
  `orphans.restoreMarker`;
- keys the package did not build (counted as `foreign`);
- anything at all until `armed: true`. Run it report-only first and arm it when the counts look
  right.

It deletes at most 200 objects per scope per run and lists at most 50,000 (`orphans.deleteCapPerScope`,
`orphans.scanCap`). A prefix larger than the cap is covered over several runs: a run that stopped
early reports `truncated: true` and a `resumeAfter` key, and the next run of the same instance for
that policy continues after it, starting over once it reaches the end (pass `startAfter` with a key,
or `null` for the start, to choose yourself). Each replica keeps its own position in memory, so a
restart begins again at the start of the prefix. Every run returns its counts (`listed`, `claimed`,
`orphans`, `young`, `undated`, `preRestore`, `foreign`, `capped`, `deleted`, `failed`) for your
metrics.

## Erasing a scope

`uploads.purgeScope(policy, scope)` deletes everything one scope (usually one user) holds under a
policy at the moment it runs and returns how many keys held a current object. It deletes the sealed
objects under the policy's prefix and the staged objects of the same scope under
`stage/<policy>/<scope>/`. It throws when any delete fails, and resolving means nothing of the scope
was left under those two prefixes when it finished listing them. When the store cannot answer (an outage, a refused credential),
it throws `UploadsUnavailableError` with its `retryable` flag; the purge is safe to run again.

That is a statement about the bucket at that moment, not about the account's uploads. An upload in
flight can still write after it: a presigned URL or POST policy the scope already holds can put an
object into `stage/<policy>/<scope>/` until the URL expires (at most the longest grant TTL), and a
commit that is already running can copy a staged object into the sealed prefix after the purge
listed it. So erase in this order:

1. Revoke the principal's grants: bump the session epoch your `EpochFence` reads (with
   `@noctcore/auth`, revoking the user's sessions does it). Every grant minted before the bump is
   refused at `commit` and `receive`, so no new object gets sealed.
2. Call `purgeScope`.
3. Wait out the longest grant TTL (the window in which an already signed URL can still write into
   `stage/`), then call `purgeScope` again, or let `sweepStaged` and the orphan reconciler collect
   what lands there later. Staged objects are never served. The epoch is per principal, so
   this order covers a scope only when the scope is that user (scope equals user id, as in the
   examples): a scope shared by several principals keeps accepting the others' grants. After the
   bump no new commit starts for that principal, but a commit already past its epoch check can
   still seal one object, which the second purge (or the reconciler) collects, so the window is
   bounded by the TTL plus one in-flight commit.

On a versioned bucket (versioning `Enabled` or `Suspended`) the S3 store lists every object version
and delete marker under the prefix and deletes them by version id, so nothing of the scope stays
readable by version id either. When the store cannot say whether the bucket is versioned, it takes
the safe side and deletes by version. Unversioned buckets, and Cloudflare R2 (which has no object
versioning and is never asked about it), delete the current objects as before. The permissions the
version path needs are listed under [Object stores](../stores/#erasing-a-prefix).

What it cannot do: backups, replicas and snapshots of the bucket, a CDN cache that already holds a
download, and copies your own code made elsewhere.

### Deleting one key and the sweeps

Deleting one key erases it the same way: the S3 store's `delete` reads the bucket's versioning first
and, on a versioned bucket (or one whose versioning it cannot read), removes every version and
delete marker of exactly that key, never a neighbour that merely shares its start. It follows the
same rule for R2 (never asked about versions), at the price of one GetBucketVersioning call per
delete until the bucket has answered versioned. A refused sealed copy is therefore erased at refusal
time on a versioned bucket too.

Every caller of that delete needs `s3:GetBucketVersioning`, `s3:ListBucketVersions` and
`s3:DeleteObjectVersion` on a versioned bucket, and on any bucket whose versioning the credentials
cannot read: `purgeScope`, `uploads.delete`, `reconcile`, `sweepStaged` and the cleanup of the
staged or sealed copy after a refused upload. `purgeScope` and `uploads.delete` throw without them.
**`reconcile` and `sweepStaged` do not throw**: each key that cannot be deleted becomes a
`cleanup.failed` audit event and a `failed` count in the result, and the run resolves. After an
upgrade, orphans and abandoned staged objects can therefore quietly stop being collected. Check the
permissions before upgrading, and alert on `cleanup.failed` events (and a non-zero `failed`).

The boot check still asks for a `NoncurrentVersionExpiration` rule on `stage/`, because the
bucket's own expiry rule (which no delete of the package triggers) only adds delete markers.

## On @noctcore/jobs

```ts
import { UploadsSweepsModule } from '@noctcore/uploads-nestjs/sweeps';

UploadsSweepsModule.register({
  imports: [UsersModule], // exports the AvatarClaims provider
  staged: { schedule: { every: '30m' } }, // default every hour; false leaves it out
  orphans: [
    { policy: avatar, claimIndex: AvatarClaims, armed: false }, // default daily 03:30 UTC
  ],
});
```

| Sweep | Runs | Default schedule |
| --- | --- | --- |
| `uploads.staged` | `sweepStaged({ limit })` | `{ every: '1h' }` |
| `uploads.orphans.<policy>` | `reconcile(policy, { claimIndex, armed })` | `{ cron: '30 3 * * *', tz: 'UTC' }` |

A jobs sweep runs once per tick across every replica, and a failed tick is counted and retried at
the next one, so there is no hand-written lock. Each tick logs its counts through Nest's `Logger`
and returns them as the job's result. The module refuses a policy `UploadsModule` does not know, the
same policy twice, and a `claimIndex` provider that is not a `ClaimIndex`.

## Without jobs

Call the functions from whatever runs your scheduled work, on one replica at a time:

```ts
await uploads.sweepStaged();
await uploads.reconcile(avatar, { claimIndex: avatarClaims, armed: true });
```
