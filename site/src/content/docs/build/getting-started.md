---
title: Getting started
description: The four packages, what to install, and a first upload from policy to download.
---

0.1.0 is on npm. It is still 0.x, so the API can change between minor versions; pin an exact
version. To see it run end to end, start
[`examples/basic`](https://github.com/noctcore/uploads/tree/main/examples/basic) from a clone.

## The packages

| Package | What it is | Peers |
| --- | --- | --- |
| `@noctcore/uploads` | The core: policies, keys, grants, sniffing, sealing, sweeps, boot refusals, the clamd scanner (`@noctcore/uploads/clamd`), the browser's MD5 helper (`@noctcore/uploads/browser`) and the conformance suites (`@noctcore/uploads/testing`). Memory and local-disk stores for tests and development; production refuses them, and the local-disk store does not defend against another process writing to its root ([threat model](../../learn/threat-model/)). | none |
| `@noctcore/uploads-s3` | The S3 store with the `aws`, `r2` and `rustfs` profiles, and `s3rver` for local development: see [Object stores](../stores/). | `@aws-sdk/client-s3`, `@aws-sdk/s3-presigned-post`, `@aws-sdk/s3-request-presigner` |
| `@noctcore/uploads-redis` | The Redis grant store: single-use grants written once and spent with one `GETDEL`. | `ioredis` |
| `@noctcore/uploads-nestjs` | The NestJS module, the proxied upload route and the sweeps on `@noctcore/jobs`: see [NestJS](../nestjs/). | `@nestjs/common`, `@nestjs/core`, optionally `@noctcore/jobs` |

```sh
bun add @noctcore/uploads @noctcore/uploads-s3 @noctcore/uploads-redis
bun add @aws-sdk/client-s3 @aws-sdk/s3-presigned-post @aws-sdk/s3-request-presigner ioredis
bun add @noctcore/uploads-nestjs   # for a NestJS app
```

## 1. Write the policies

A policy is everything an upload may be, decided once. There is no default size and no wildcard
type.

```ts
import { definePolicy, mib, unsniffable } from '@noctcore/uploads';

export const avatar = definePolicy('avatar', {
  prefix: 'avatars', // keys are avatars/<scope>/<uuid>.<ext>
  types: { 'image/png': 'sniffed', 'image/jpeg': 'sniffed' },
  maxBytes: mib(5),
  shapes: ['presigned'], // the browser uploads straight to the bucket
  scan: 'required',
  serve: { disposition: 'inline' }, // allowed: every type is a sniffed image
});

export const document = definePolicy('document', {
  prefix: 'docs',
  types: {
    'application/pdf': 'sniffed',
    'text/plain': unsniffable('no magic number; served as an attachment'),
  },
  maxBytes: mib(20),
  shapes: ['proxied'], // raw octet-stream through your API
  scan: 'required',
});
```

## 2. Create the service

`createUploads` is async because it runs [the boot refusals](../../reference/boot-refusals/) first:
in production it reads the bucket's lifecycle rules and public access.

```ts
import { createUploads, mib } from '@noctcore/uploads';
import { clamd } from '@noctcore/uploads/clamd';
import { redisGrantStore } from '@noctcore/uploads-redis';
import { createS3Client, s3Store } from '@noctcore/uploads-s3';

const uploads = await createUploads({
  environment: 'production', // written out, never read from NODE_ENV
  store: s3Store({ client: createS3Client({ profile: 'aws', region, credentials }), bucket, profile: 'aws' }),
  grants: redisGrantStore(redis),
  fence: { read: (userId) => auth.context.sessions.readEpoch(userId) },
  scanner: clamd({ host: 'clamd', port: 3310, streamMaxBytes: mib(25) }),
  policies: [avatar, document],
});
```

Every option, and what each refuses, is in [Configuration](../../reference/configuration/).

## 3. Presigned: intent, upload, commit

In an authorized handler, the app decides who and which scope; the package decides everything
about the bytes.

```ts
const intent = await uploads.intent(avatar, {
  principalId: user.id,
  scope: user.id,
  size, // exact bytes the browser will send
  type, // the declared type
  md5, // base64 MD5 of the file; required on a signed-put store (R2, RustFS)
});
if (!intent.ok) return refuse(intent.reason); // 'size' | 'type' | 'md5'

// Hand intent.grant and intent.upload to the browser, which sends the file (below).

const result = await uploads.commit(avatar, { grant, principalId: user.id });
if (!result.ok) return refuse(result.reason); // 'size', 'type', 'signature', 'infected', ...
await db.user.update({ where: { id: user.id }, data: { avatarKey: result.key } });
```

The browser's side is your two API calls and one request to the store, and on a `signed-put` store
the MD5 first. A `post-policy` store (the default on `aws`, as above) checks no MD5: leave out the
`md5Base64` call and the `md5` argument there. `md5Base64` reads the file as a stream and imports
nothing else from the package:

```ts
import { md5Base64 } from '@noctcore/uploads/browser';

const md5 = await md5Base64(file); // signed-put only; file is from an <input type="file">

// Your API calls uploads.intent with these and answers with intent.grant and intent.upload.
const { grant, upload } = await api.avatarIntent({ size: file.size, type: file.type, md5 });

let response: Response;

if (upload.kind === 'put') {
  // signed-put: the file is the body, with the headers as given.
  response = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: file });
} else {
  // post-policy: a form POST, every field first and the file last.
  const form = new FormData();
  for (const [name, value] of Object.entries(upload.fields)) form.append(name, value);
  form.append('file', file);
  response = await fetch(upload.url, { method: 'POST', body: form });
}

if (!response.ok) throw new Error(`upload failed: ${response.status}`);

await api.avatarCommit({ grant }); // your API calls uploads.commit
```

`upload.headers` lists `Content-Length`, which a page may not set: `fetch` leaves it out and sends
the real length of the body, which is the signed one when the file is the one you declared. The
bucket also needs a CORS rule for your origin: see
[Sending from a browser](../stores/#sending-from-a-browser).

A refusal is a verdict on the upload. A store, Redis, fence or scanner that is down throws
`UploadsUnavailableError` instead: answer 503, and when its `retryable` is true the client can
commit again with the same grant. `missing` (committed before the upload finished) also keeps the
grant. See [Errors and refusals](../../reference/errors/).

## 4. Proxied: intent, then the raw body

```ts
const intent = await uploads.intent(document, { principalId: user.id, scope: user.id, size, type });
// The browser posts the raw file:
//   POST /uploads/document/<grant>
//   Content-Type: application/octet-stream
//   Content-Length: <size>
const result = await uploads.receive(document, {
  grant,
  contentType: req.headers['content-type'],
  contentLength: req.headers['content-length'],
  transferEncoding: req.headers['transfer-encoding'],
  body: req,
});
```

In NestJS, `ProxiedUploadRoute` is that route: see [NestJS](../nestjs/).

## 5. Serve it

Keys come back from clients only through `parseKey(...).ownedBy(scope)`, and that owned key is the
only thing a download takes:

```ts
const key = uploads.parseKey(avatar, row.avatarKey)?.ownedBy(user.id);
if (key) return { url: await uploads.downloadUrl(avatar, key) }; // short-lived, type pinned

const file = await uploads.openDownload(document, owned, { filename: row.name });
// file.headers: the pinned type, attachment, nosniff, a sandbox CSP
```

The same owned key is the only thing `stat` and `delete` take, so replacing or removing one file
never needs a raw store call:

```ts
const info = await uploads.stat(avatar, key); // { key, size, type, lastModified } or null
const existed = await uploads.delete(avatar, key); // false when it was already gone
```

Move your row first, then delete the old object (on a versioned bucket that erases every version
of the key): a failed delete leaves an orphan for the reconciler, never a row that points at
nothing. Catch the outage after the commit: the grant is spent, so a 503 would send the client to
retry a commit that cannot succeed again.

## 6. Sweep

Staged objects nobody committed and sealed objects no row claims are cleaned up by
[the sweeps](../sweeps/), on `@noctcore/jobs` or any scheduler.
