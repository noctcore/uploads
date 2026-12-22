---
title: Stability and support
description: What counts as a breaking change, how deprecations and release candidates work, and which Node, Nest, AWS SDK, ioredis, Redis, ClamAV and object store versions are supported and tested.
---

All four packages (`@noctcore/uploads`, `-s3`, `-redis`, `-nestjs`) share one version and move
together. This page says what that version number promises.

Until 1.0 the packages are 0.x: a minor release may break, and the changelog says so with a
`Behaviour change:` and an `Action needed:` line. Pin an exact version until then. The path to 1.0
is under [Release candidates](#release-candidates).

## What is breaking

From 1.0 each of these needs a major release. During 0.x each needs a minor release and a migration
line in the changeset.

- **The public API.** Every entry listed in [API reports](../api/) is compared with the build in CI,
  so a removed or changed export, option or type is visible in a pull request. A new export is not
  breaking. The `@noctcore/uploads/internal` entry is for the sibling packages only and is not
  covered.
- **Refusals.** The `reason` strings of `IntentRefusal`, `ReceiveRefusal` and `CommitRefusal`, and
  the status an app is told to answer with. Removing or renaming a reason, or sending an upload that
  used to land under one reason to another, is breaking. **A refusal union may grow in a minor:**
  write the `switch` over a reason with a default branch.
- **Boot refusals.** A new boot refusal, or a tightened one, for a configuration that worked before
  is breaking, because it fails a deploy that worked yesterday. In 0.x it ships in a minor with a
  `Behaviour change:` and an `Action needed:` line. A refusal that is loosened is not breaking. The
  list is in [Boot refusals](../boot-refusals/).
- **Persisted and observable formats.** Staged and committed key shapes (`stage/<policy>/<scope>/<uuid>`
  and the committed `<prefix>/<scope>/<uuid>.<ext>` shape), the grant record stored in a grant store,
  and the names and fields of audit events. A format change would orphan or misread data that an
  earlier release wrote.
- **The conformance suites.** `@noctcore/uploads/testing` is how a store adapter proves it keeps the
  contract. A new required case that fails an adapter that passed before is breaking.

Not breaking: bug fixes that make an upload check stricter than its documented behaviour (a boot
refusal or a refusal reason is never covered by this, see above), error message text, the exact bytes of a presigned URL, and anything in the docs marked internal.

## Deprecation policy

A feature that is going away is marked `@deprecated` in its declaration and named in the changelog
of the minor release that deprecates it. It keeps working for at least that one minor release and
is removed no earlier than the next. During 0.x a removal may follow in the very next minor; from
1.0 it waits for the next major.

## Release candidates

1.0 is not published until a real consumer has run the packages in a deployed app. That has happened:
since December 2026 an app's beta, with demo accounts, uses 0.3.0 for presigned image uploads, on
production builds with RustFS as the store. It does not cover everything:

- R2 has passed the store probe. AWS has not been probed yet. Step 3 runs the probe on both.
- Proxied uploads, and every change made after 0.3.0, rest on CI and the candidate's soak.

The steps:

1. The remaining 1.0 issues ship as 0.x minors.
2. A release candidate, `1.0.0-rc.N`, is published on the `rc` dist-tag for about four weeks.
   `latest` stays on 0.x meanwhile. Install it with `npm i @noctcore/uploads@rc`.
3. The store probe is run against the candidate, on R2 and on AWS.
4. A problem found during the soak is fixed in a new candidate (`rc.N+1`) on the same tag.
5. 1.0 follows when the soak of the last candidate ends and both probes have passed on it.

## Support matrix

"Declared" is what `engines` and `peerDependencies` let you install. "Tested" is what the repository
runs. Two CI jobs, `peers · floor` and `peers · latest`, install the oldest and the newest version
each peer range allows, build, and run the unit and presign tests of the `uploads-*` packages; each
job prints the installed versions. The integration suites (real services in containers) run on the
lockfile versions only. The newest versions are those at least three days old, so they move; the
numbers below are from the run of 2026-12-03.

| Component | Declared | Tested |
| --- | --- | --- |
| Node.js | `>=22` | The runner's default Node (the jobs do not pin or matrix it); the release job builds on Node 24. 22 and 24 as separate legs are not run |
| NestJS (`uploads-nestjs`) | `@nestjs/common` and `@nestjs/core` `>=11.0.0 <13` | Floor leg 11.0.0; latest leg 12.6.3; integration on the lockfile's 12.5.1 |
| AWS SDK v3 (`uploads-s3`) | `client-s3`, `s3-presigned-post`, `s3-request-presigner` `>=3.729.0 <4` | Floor leg 3.729.0; latest leg 3.1181.0; integration on the lockfile's 3.1179.0 |
| ioredis (`uploads-redis`) | `>=5.4.0 <7` | Floor leg 5.4.0; latest leg 6.1.0 (so 6 is tested through unit tests only); integration on the lockfile's 5.11.1 |
| Redis (grant store) | 6.2 or later | Integration on 6.2 and 7.4, on Linux |
| Browsers (`@noctcore/uploads/browser`) | `Blob.stream()` and `btoa`, in a page or a Worker | Unit tests run it on Node; it is not run in a real browser |
| ClamAV (`@noctcore/uploads/clamd`) | clamd 0.103 or later, 1.x | 1.5; 0.103 rests on the documented defaults in [Scanning](../../build/scanning/) |
| Object stores | AWS S3, Cloudflare R2, RustFS | RustFS in CI; R2 by the owner-run [store probe](../../build/stores/#proving-a-store-the-store-probe) (last run 2026-12-03); AWS S3 not yet, the probe runs there before 1.0; s3rver is a smoke test only |

Other stores that speak the AWS path (MinIO, for one) are not proved: run the store probe first.

- **Integration tests run on Linux only.** Unit tests also run on Windows. Redis, RustFS, s3rver and
  clamd run in containers on Linux runners.
- **The local-disk store is refused in production.** It exists for development and tests.
- **Azure, Fastify, multipart and resumable uploads** are outside the 1.0 promise.

## Grant record versioning

A grant is stored as a JSON record whose first field is `v`. Today `v` is `1`, and an instance
accepts exactly that value.

During a rolling deploy an older instance may read a record written by a newer one. It does not
guess: a record with any other `v` fails `parseGrantRecord`, the grant is refused as `expired`
(the same answer as a grant that is unknown or spent), and nothing is sealed. The record is
consumed by the read, so the client asks for a new intent. This is covered by
`tests/core/grant-record.test.ts`.

A new record version is a breaking change and ships in a major release. Before it, the release
notes say which instances can read the new version, so a deploy order exists in which no older
instance meets a newer record.
