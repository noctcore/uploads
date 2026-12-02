<div align="center">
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
> **Pre-production, 0.x.** Nothing is released and nothing here is stable. The packages are empty
> shells while the first version is built; do not depend on them yet.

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

| Package | What it is |
| --- | --- |
| [`@noctcore/uploads`](packages/uploads) | The core: policies, keys, grants, sniffing, sealing, sweeps, memory and local-disk stores, the clamd scanner, the conformance suite. No runtime dependencies. |
| [`@noctcore/uploads-s3`](packages/uploads-s3) | The S3 store with `aws`, `r2` and `rustfs` profiles (and `s3rver` for local development), each declaring the presigned bind the store enforces. |
| [`@noctcore/uploads-redis`](packages/uploads-redis) | The Redis grant store. |
| [`@noctcore/uploads-nestjs`](packages/uploads-nestjs) | The NestJS module, the proxied upload route and the sweeps on `@noctcore/jobs`. |

## Docs

<https://noctcore.github.io/uploads/>

## Development

```sh
bun install
bun run gate          # everything CI runs; see CONTRIBUTING.md
```

## License

[MIT](LICENSE)
