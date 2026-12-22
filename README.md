<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/readme-header-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/readme-header-light.svg">
    <img src="assets/brand/readme-header-light.svg" width="100%" alt="noctcore/uploads. Only checked bytes land. Every grant works once. Checks read a sealed copy. Diagram: an upload intent passes the grant, the seal, the sniff and the scan and ends committed; the seal copies the staged bytes to a key the client cannot write, and the checks read that copy; a replayed grant stops at the grant, a renamed HTML file at the sniff and malware at the scan.">
  </picture>

  <h1>@noctcore/uploads</h1>

  <p><strong>Safe uploads for Node and NestJS: a single-use grant, a sealed copy that is checked instead of the bytes the client can still change, a content sniff, a fail-closed malware scan and a sweep for what was never claimed.</strong></p>

  <p>
    <a href="https://github.com/noctcore/uploads/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/noctcore/uploads/ci.yml?branch=main&style=flat&label=ci" alt="CI status"></a>
    <a href="https://scorecard.dev/viewer/?uri=github.com/noctcore/uploads"><img src="https://api.scorecard.dev/projects/github.com/noctcore/uploads/badge" alt="OpenSSF Scorecard"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3b4a8c?style=flat" alt="MIT license"></a>
    <a href="#status"><img src="https://img.shields.io/badge/status-0.x%20pre--production-b45309?style=flat" alt="Status: 0.x, pre-production"></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-3b4a8c?style=flat" alt="Node 22 or later">
  </p>

  <p>
    <a href="https://noctcore.github.io/uploads/"><strong>Docs</strong></a>
    &nbsp;·&nbsp;
    <a href="CONTRIBUTING.md"><strong>Contributing</strong></a>
    &nbsp;·&nbsp;
    <a href="SECURITY.md"><strong>Security</strong></a>
  </p>
</div>

<a id="status"></a>

> [!WARNING]
> **Pre-production, 0.x.** 0.1.0 of all four packages is on npm, but nothing here is stable yet.
> The API will change between minor versions before 1.0; pin an exact version.

## What it is

Upload libraries parse bytes and leave the lifecycle to the caller: where bytes land before anyone
has checked them, who may attach them, what happens to the ones nobody claims. `@noctcore/uploads`
covers that lifecycle. An upload moves through **intent, staged, committed** (or **refused**), and
the app never sees bytes in a final key that were not checked.

- A single-use grant per upload, stored hashed and bound to the principal and the session epoch.
- A staging prefix that nothing reads except the sealer, backed by a lifecycle rule the package
  checks at boot.
- A seal step: copy to a server-minted key with an ETag condition, then check the copy.
- A content sniff on 64 bytes with its own signature table. No decoding.
- A malware scan that fails closed.
- Sweeps for staged objects and for orphans, report-only until armed.
- A configuration that refuses to start in production when it is unsafe.

No multipart parsing, no image processing, no fetch-by-URL import.

## Packages

| Package | What it is | Peers |
| --- | --- | --- |
| [`@noctcore/uploads`](packages/uploads) | The core: policies, keys, grants, sniffing, sealing, sweeps, boot refusals, memory and local-disk stores (development only), the clamd scanner (`/clamd`), the browser's MD5 helper (`/browser`) and the conformance suites (`/testing`). No runtime dependencies. | none |
| [`@noctcore/uploads-s3`](packages/uploads-s3) | The S3 store with `aws`, `r2` and `rustfs` profiles (and `s3rver` for local development), each declaring the presigned bind the store enforces. | the AWS SDK v3 S3 packages |
| [`@noctcore/uploads-redis`](packages/uploads-redis) | The Redis grant store: written once, spent with one `GETDEL`. | `ioredis` |
| [`@noctcore/uploads-nestjs`](packages/uploads-nestjs) | The NestJS module, the proxied upload route (CSRF left on) and the sweeps on `@noctcore/jobs` (`/sweeps`). | `@nestjs/common`, `@nestjs/core`, optionally `@noctcore/jobs` |

[`examples/basic`](examples/basic) is a NestJS app on `@noctcore/auth` with both upload shapes,
runnable against the Docker rig.

## Quick start

```ts
import { createUploads, definePolicy, mib } from '@noctcore/uploads';
import { clamd } from '@noctcore/uploads/clamd';
import { redisGrantStore } from '@noctcore/uploads-redis';
import { createS3Client, s3Store } from '@noctcore/uploads-s3';

const avatar = definePolicy('avatar', {
  prefix: 'avatars', // keys are avatars/<scope>/<uuid>.<ext>, never a filename
  types: { 'image/png': 'sniffed', 'image/jpeg': 'sniffed' },
  maxBytes: mib(5), // required: there is no default size
  shapes: ['presigned'], // the browser uploads straight to the bucket
  scan: 'required',
});

// Refuses to start on an unsafe setup: a public bucket, no lifecycle rule on stage/, ...
const uploads = await createUploads({
  environment: 'production',
  store: s3Store({ client: createS3Client({ profile: 'aws', region, credentials }), bucket, profile: 'aws' }),
  grants: redisGrantStore(redis),
  fence: { read: (userId) => auth.context.sessions.readEpoch(userId) },
  scanner: clamd({ host: 'clamd', port: 3310, streamMaxBytes: mib(25) }),
  policies: [avatar],
});

// In an authorized handler: the app decides who and which scope.
const intent = await uploads.intent(avatar, { principalId: user.id, scope: user.id, size, type, md5 });
if (!intent.ok) return refuse(intent.reason); // 'size' | 'type' | 'md5'
// On a signed-put store the browser computes md5 with md5Base64 from '@noctcore/uploads/browser'
// (post-policy needs none). It uploads with intent.upload, then:
const result = await uploads.commit(avatar, { grant: intent.grant, principalId: user.id });
// { ok: true, key, size, type, sha256 } or { ok: false, reason }
```

The whole walk, the NestJS route and the sweeps are in
[Getting started](https://noctcore.github.io/uploads/build/getting-started/); every attack the
package stops, with its test, is in [the attack table](https://noctcore.github.io/uploads/learn/attacks/).

## Docs

<https://noctcore.github.io/uploads/>

## Development

```sh
bun install
bun run gate          # everything CI runs; see CONTRIBUTING.md
```

## License

[MIT](LICENSE)
