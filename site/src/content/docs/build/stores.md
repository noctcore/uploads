---
title: Object stores
description: The S3 store's profiles, the presigned bind each store enforces, the capabilities they declare, and the Redis grant store.
---

The core never trusts a store to be safe by default. Each store declares what it can enforce
(`capabilities`), and `createUploads` refuses at boot any policy the store cannot back. The S3 store
(`@noctcore/uploads-s3`) declares its capabilities from a **profile**; the grant store
(`@noctcore/uploads-redis`) keeps the single-use grants.

## The S3 store

```ts
import { createS3Client, s3Store } from '@noctcore/uploads-s3';

const store = s3Store({
  client: createS3Client({
    profile: 'r2',
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  }),
  bucket: 'uploads',
  profile: 'r2',
});
```

Build the client with `createS3Client`. It sets connection and socket inactivity timeouts (5 s and
60 s by default, so a stalled store fails a request while a large upload that is still moving is
never cut off), path-style URLs where the profile needs them, and checksums only where an operation
requires one: the SDK's default adds a checksum of an empty body to every presigned PUT, which the
browser's real body then fails.

## Profiles and binds

A presigned upload goes from the browser straight to the bucket, so only the store can enforce its
size and type. Each profile uses the strongest bind its store enforces:

| Profile | Store | Bind (default first) | Notes |
| --- | --- | --- | --- |
| `aws` | Amazon S3 | `post-policy`, `signed-put` | Not run against real S3 yet. The `rustfs` profile passes the same two binds in CI, and the store probe runs on AWS before 1.0. Run [the probe](#proving-a-store-the-store-probe) on a test bucket of your own first. |
| `r2` | Cloudflare R2 | `signed-put` | R2 has no POST uploads. Proved by the owner-run R2 probe before 0.1.0. |
| `rustfs` | RustFS | `signed-put`, `post-policy` | Runs the conformance suite in CI through both binds. |
| `s3rver` | s3rver | `post-policy` | Local development only, refused in production (below). |

- **`post-policy`**: a presigned POST whose policy pins `content-length-range` to exactly the
  declared size, `$key` to the server-minted staging key and `$Content-Type` to the declared type,
  and expires with the grant.
- **`signed-put`**: a presigned PUT whose signature covers `content-length`, `content-type`,
  `content-md5` (the MD5 the client declared at intent) and `if-none-match: *`. The presigner leaves
  `content-type` unsigned by default and would move `x-amz-*` headers into the query, where a client
  may drop them; the store names all four as signed headers, so a request that changes or leaves out
  any of them is refused by the store, and `if-none-match: *` makes the URL write once. The client
  must send the four headers with exactly the values in the intent's `upload.headers` (a browser sets
  `content-length` itself, see [below](#sending-from-a-browser)). The casing of a header name does
  not matter, as everywhere in HTTP. To read one in a test, do not rely on the casing:
  `new Headers(upload.headers).get('content-md5')`.

Pick the other bind where the store has both: `s3Store({ ..., presign: 'signed-put' })`. A bind the
store does not have (a POST policy on R2) throws at construction.

There is no MinIO profile: its community image is no longer published and nothing here runs
against it. MinIO speaks the AWS path; if you use it, run the store probe against it first.

## Sending from a browser

A `signed-put` intent needs the base64 MD5 of the file, and WebCrypto has no MD5.
`@noctcore/uploads/browser` has it:

```ts
import { md5Base64 } from '@noctcore/uploads/browser';

const md5 = await md5Base64(file);
const { grant, upload } = await api.avatarIntent({ size: file.size, type: file.type, md5 });

// signed-put (upload.kind === 'put'); fetch sets Content-Length itself.
await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: file });
```

A `post-policy` upload (`upload.kind === 'post'`) is a form POST instead, with `upload.fields` first
and the file last; [Getting started](../getting-started/#3-presigned-intent-upload-commit) shows
both. On a `signed-put` store the MD5 binds the upload to the bytes declared at intent: the store
computes it again over what arrives. A `post-policy` upload pins the size, key and type, not the
MD5, so nothing checks it there and you can leave it out. Neither way is the MD5 a way to identify
or trust a file.

The file is read in chunks, so its size does not decide the memory used. The hashing itself runs on
the thread that calls it, and takes noticeable time for a large file: on a page, post the `File` to
a Web Worker and call `md5Base64` there.

The bucket is another origin, so it needs a CORS rule that allows your origin. A PUT with
`Content-MD5` and `If-None-Match` is preflighted: for `signed-put` the rule must also allow the
`PUT` method and the `Content-Type`, `Content-MD5` and `If-None-Match` request headers. For
`post-policy` it must allow `POST`.

## Capabilities

| Capability | `aws` | `r2` | `rustfs` | `s3rver` |
| --- | --- | --- | --- | --- |
| `presign` | `post-policy` | `signed-put` | `signed-put` | `post-policy` |
| `conditionalCopy` | yes | yes | yes | no |
| `enforcesSignatures` | yes | yes | yes | no |
| `developmentOnly` | no | no | no | yes |
| `maxObjectBytes` | 5 GiB | 5 GiB | 5 GiB | 5 GiB |

`maxObjectBytes` is one PutObject's limit; lower it with `maxObjectBytes` and boot refuses a policy
above it.

**s3rver** accepts unsigned writes to any key and ignores the conditional headers the seal and the
size cap rest on, so it declares that it enforces nothing, and production refuses it at boot. It is
for a quick local loop (`docker compose up s3rver`); the conformance suite runs on RustFS.

## What the store does on each call

- Reads and copies are pinned: `If-Match` on reads, `x-amz-copy-source-if-match` on copies, and the
  ETag in the answer is compared too, so a store that ignored the pin still answers `changed`.
- The 64-byte sniff reads a `Range` and stops at 64 bytes even if a store sends more.
- A streaming upload is counted on the way out, refused when it is longer or shorter than declared,
  and the key is deleted after any failure, in case the store kept the object before the failure
  reached the app.
- Listings page with `StartAfter` and report `truncated` honestly; a prefix delete throws on any key
  that failed, and checks that nothing is left.
- Download URLs sign `response-content-type` and `response-content-disposition`, so a tampered query
  is refused.

## Erasing a prefix

`purgeScope` calls the store's `deletePrefix`, and a single-key `delete` follows the same rules. On
`aws`, `rustfs` and `s3rver` the S3 store first reads GetBucketVersioning; a versioned bucket
(`Enabled` or `Suspended`), or one whose versioning it cannot read, is erased version by version.
That includes an unversioned bucket whose credentials lack `s3:GetBucketVersioning`: an unreadable
status counts as versioned. A versioned answer is remembered for the life of the store (S3 cannot
turn versioning off); "never versioned" is asked again on the next delete. The credentials need
these permissions on top of
`s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and `s3:ListBucket`:

- `s3:GetBucketVersioning`
- `s3:ListBucketVersions`
- `s3:DeleteObjectVersion`

Without them a purge or a single delete fails on a versioned bucket, and on any bucket whose
versioning status the credentials cannot read (it throws, it never reports success) rather than
leaving versions behind. The sweeps behave differently, see
[Sweeps](../sweeps/#deleting-one-key-and-the-sweeps). `r2` has no object versioning, so the R2 profile never calls GetBucketVersioning or
ListObjectVersions: the documented "Object Read & Write" token is enough.

## The bucket report

In production, `createUploads` reads the bucket through `store.inspect('stage/')`:

- `stageExpiration` is `present` only for an enabled rule that expires every current object under
  `stage/` (a prefix filter, no tag or size filter, an expiration in days, or by a date that has
  already come: a rule dated in the future removes nothing until then). The date is compared with
  the store's `clock` option, the system clock by default.
- On a versioned bucket (versioning `Enabled` or `Suspended`) expiring the current version only
  adds a delete marker and keeps the bytes, so the same rule must also have a
  `NoncurrentVersionExpiration` in days that keeps no newer noncurrent versions
  (`NewerNoncurrentVersions` absent or 0). The current and noncurrent expirations are read from one
  rule: a bucket that splits them across two rules reports `absent` (it fails closed). When a rule
  could cover `stage/` but the versioning status cannot be read, the answer is `unreadable`.
- `publicAccess` is `private` when Block Public Access has every switch on, or when the bucket
  policy and the ACL were both read and neither grants everyone; `public` when either does.
  AWS's own `GetBucketPolicyStatus` decides on `aws`. RustFS 1.0.7 answers that call with
  `IsPublic: false` for a policy that lets anyone read, so on `rustfs` the policy document is read
  instead, and a grant to everyone with a condition is `unreadable`.

### Cloudflare R2

R2 does not implement every bucket API, and what it answers depends on the token. The numbers are
from the owner-run R2 probe of 2026-12-02, which passed every bind check.

- With only the bucket's "Object Read & Write" permission, GetBucketVersioning,
  GetBucketLifecycleConfiguration and GetBucketAcl answer 403, so `stageExpiration` is
  `unreadable`. Boot then needs `lifecycle: 'external'`.
- Add the account-level "Workers R2 Storage Read" permission to the token and R2 answers
  GetBucketVersioning (`{}` for an unversioned bucket), the lifecycle rule and the ACL. A `stage/`
  expiration rule (for example the Cloudflare API's `deleteObjectsTransition` with `maxAge` 86400)
  then reads back as an expiration in days on the `stage/` prefix, and `stageExpiration` is
  `present`. A token that can read the lifecycle is a read credential on the account, so grant it
  only if you want boot to check the rule rather than assert it.
- GetBucketPolicyStatus, GetPublicAccessBlock and GetBucketPolicy answer 501 with any token, so
  `publicAccess` is always `unreadable` on R2. Boot needs `bucketAccess: 'private-asserted'`, and
  you keep the bucket private (no public development URL, no custom domain) yourself.

Whatever the credentials or the store cannot answer (a 403, an API the store does not implement)
is `unreadable`, never a guess, and boot refuses it until the operator asserts the rule or the
private bucket (`lifecycle: 'external'`, `bucketAccess: 'private-asserted'`). A network failure or
a server error throws.

## Server-side encryption and ETags

The seal checks that the sealed copy carries the ETag of the bytes that were checked. A store whose
copy gets a new ETag therefore refuses every upload as `changed`: it fails closed, it never accepts
unchecked bytes.

- **RustFS with SSE-S3**: a copy gets a new ETag (an integration test proves it), so keep SSE off on
  the uploads bucket, or every commit is refused.
- **AWS with SSE-KMS** (or SSE-C): the ETag is not the MD5 of the content and a copy gets a new one,
  so the same refusal follows. With SSE-S3, the AWS default, the ETag of an upload and of its copy is
  the MD5 of the content
  ([AWS documentation](https://docs.aws.amazon.com/AmazonS3/latest/API/API_Object.html)), so the seal
  should pass. The store probe has not confirmed that on AWS yet.

## Proving a store: the store probe

CI runs the conformance suite on RustFS. For R2, which CI cannot reach, the owner runs the same suite
against a real bucket with `packages/uploads-s3/scripts/store-probe.ts`; the steps, and what to paste
back, are in
[RELEASING.md](https://github.com/noctcore/uploads/blob/main/RELEASING.md#the-r2-probe). The probe has
not been run on AWS yet; that happens before 1.0. The probe is also the way to check any other
S3-compatible store before you rely on it.

## The Redis grant store

```ts
import { redisGrantStore } from '@noctcore/uploads-redis';
import { Redis } from 'ioredis';

const grants = redisGrantStore(new Redis(process.env.REDIS_URL), { prefix: 'uploads:grant:' });

await grants.verify(); // optional: refuse an old Redis at boot instead of at the first upload
```

- A grant is written once with its TTL in the same command (`SET key record PX ttl NX`) and spent
  with one `GETDEL`, so of any number of concurrent commits exactly one gets it.
- It needs Redis 6.2 or later (GETDEL). An older server is refused with a clear error at the first
  call, or at `verify()`; CI runs the grant store conformance on Redis 7.4 and 6.2.
- Keys are `<prefix><sha256 of the grant>`; the store never sees the grant secret, only the hash
  and the serialized record the core hands it.
- A sweep called with [`runClaim`](../sweeps/#a-plain-cron-on-several-replicas) adds one key per
  sweep under the same prefix. It holds only the name of the run, no client can spend it as a grant,
  and it stays until its ttl. Uploads instances that sweep different buckets each need their own
  `prefix` on one Redis (two apps, two environments, or two `createUploads` in one app), or they
  share these claims.
- Any Redis error throws; `take` answers null only when Redis says the grant does not exist.
- The app owns the client and closes it. Use `noeviction` (or a Redis that holds nothing else
  evictable): an evicted grant is a refused upload, never an accepted one.
