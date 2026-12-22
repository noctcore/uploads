# @noctcore/uploads

> [!WARNING]
> **Pre-production, 0.x.** 0.1.0 is on npm, but nothing here is stable yet. The API will change
> between minor versions before 1.0; pin an exact version.

Safe uploads for Node, with the dangerous defaults closed: a single-use grant per upload, a sealed copy that is checked instead of the bytes the client can still change, a content sniff, a fail-closed malware scan and a sweep for what was never claimed. Zero runtime dependencies.

Docs: <https://noctcore.github.io/uploads/>. Source and issues: <https://github.com/noctcore/uploads>.

## What it does

```ts
import { createUploads, definePolicy, memoryGrantStore, localDiskStore, mib } from '@noctcore/uploads';
import { clamd } from '@noctcore/uploads/clamd';

const avatar = definePolicy('avatar', {
  prefix: 'avatars', // keys are avatars/<scope>/<uuid>.<ext>, never a filename
  types: { 'image/png': 'sniffed', 'image/jpeg': 'sniffed' },
  maxBytes: mib(5), // required: there is no default size
  shapes: ['presigned'], // or 'proxied' (raw octet-stream through your API)
  scan: 'required',
  serve: { disposition: 'inline' }, // only allowed when every type is a sniffed image
});

const uploads = await createUploads({
  environment: 'production', // turns on the strict boot checks
  store, // an ObjectStore, e.g. from @noctcore/uploads-s3
  grants, // a GrantStore, e.g. from @noctcore/uploads-redis
  fence: { read: (userId) => auth.context.sessions.readEpoch(userId) },
  scanner: clamd({ host: 'clamd', port: 3310, streamMaxBytes: mib(25) }),
  policies: [avatar],
});

// In an authorized procedure: the app decides who and which scope.
const intent = await uploads.intent(avatar, { principalId: user.id, scope: user.id, size, type, md5 });
// The browser uploads with intent.upload (a POST policy or a signed PUT), then:
const result = await uploads.commit(avatar, { grant: intent.grant, principalId: user.id });
// { ok: true, key, size, type, sha256 } or { ok: false, reason }
```

- **Grants**: single use, stored hashed, bound to the principal, the scope and the session epoch.
- **The seal**: commit copies the staged object to a server-minted key with an ETag condition and
  checks THAT copy, so bytes swapped through a still-valid presigned URL never reach a final key.
- **Sniff and scan**: a 64-byte signature table (no decoding, no dependency) and a fail-closed
  scanner port with a clamd INSTREAM client at `@noctcore/uploads/clamd`.
- **In the browser**: a `signed-put` store needs the file's base64 MD5 at intent, and WebCrypto has
  none. `md5Base64(file)` from `@noctcore/uploads/browser` reads the file as a stream and imports
  nothing else; [Getting started](https://noctcore.github.io/uploads/build/getting-started/) shows
  the whole upload.
- **Keys**: built only by the package; `uploads.parseKey(policy, key)?.ownedBy(scope)` is the only
  way to accept one back, and the only key `downloadUrl`, `openDownload`, `stat` and `delete` take. The owned-key
  mark lives in the module instance, so load the package once: if one part of an app `import`s it
  (ESM build) and another `require`s it (CJS build), a key made by one copy is refused by the
  other. That fails closed (a download throws), never open.
- **Sweeps**: `sweepStaged()` and `reconcile()` as plain functions for any scheduler, with an age
  floor, report-only until armed. With `runClaim: { ttl }` a plain cron on several replicas runs each
  tick once.
- **Refuses to start** on a configuration that cannot keep these promises: see
  [the lifecycle page](https://noctcore.github.io/uploads/learn/lifecycle/) and
  [the attack table](https://noctcore.github.io/uploads/learn/attacks/).

Store adapters prove themselves with the conformance suites in `@noctcore/uploads/testing`
(`objectStoreConformance`, `grantStoreConformance`). The memory and local-disk stores in the main
entry are for tests and development; production refuses them at boot. The local-disk store keeps
keys out of paths (one file per key, named by its SHA-256) and refuses the directory swaps it
observes, but it does not defend against another process with write access to its root: bytes may
land elsewhere, and a write may report done and then be missing.
