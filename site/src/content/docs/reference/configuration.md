---
title: Configuration
description: Every option of every package, its default, and what it refuses.
---

Defaults are the safe choice. Where there is no safe default (a size, a scanner's stream limit,
the environment) the option is required. What each refusal throws is in
[Boot refusals](../boot-refusals/).

## createUploads

| Option | Required | Default | Refuses |
| --- | --- | --- | --- |
| `environment` | yes | none: written out, never read from `NODE_ENV` | anything but `'production'`, `'development'`, `'test'`; `'production'` turns on the production checks |
| `store` | yes | | an `ObjectStore`; production refuses development stores, unsigned writes and copies without the ETag pin |
| `grants` | yes | | a `GrantStore`; production refuses a process-local one |
| `fence` | yes | | an `EpochFence`, or `{ off: reason }` (empty reason refused) |
| `scanner` | yes | | a `Scanner`, or `{ off: reason }`; off refuses every `scan: 'required'` policy |
| `policies` | yes | | at least one, each from `definePolicy`, unique names and prefixes |
| `audit` | no | `silentAudit` | an `AuditHook`; `grant.issued` is awaited before the grant exists, and a throwing hook fails the call |
| `clock` | no | `systemClock` | |
| `lifecycle` | no | `'checked'` | `'external'` asserts the rule on `stage/` exists (recorded at boot) |
| `bucketAccess` | no | `'checked'` | `'private-asserted'` asserts a private bucket the credentials cannot read (recorded at boot) |
| `orphans.ageFloor` | no | 24 hours | below 12 times the longest grant TTL |
| `orphans.deleteCapPerScope` | no | 200 | not a positive safe integer |
| `orphans.scanCap` | no | 50,000 | not a positive safe integer |
| `orphans.restoreMarker` | no | none | a function answering the newest restore time in ms, or null |

## definePolicy(name, options)

`name` matches `^[a-z][a-z0-9-]{0,47}$`.

| Option | Required | Default | Refuses |
| --- | --- | --- | --- |
| `prefix` | yes | | not matching `^[a-z0-9][a-z0-9_-]{0,62}$`, `stage`, a Windows device name |
| `types` | yes | | none listed; a wildcard; an active type without `allowActiveContent`; a sniffed type with no signature; an unsniffable type without a reason; two types sharing an extension |
| `maxBytes` | yes | none: there is no default size | not a positive whole number; above the store's single-put limit or the scanner's stream maximum (at boot) |
| `shapes` | yes | | anything but `'proxied'`, `'presigned'` or both |
| `scan` | yes | | anything but `'required'` or `{ off: reason }` |
| `grantTtl` | no | 5 minutes (proxied grants are always 120 s) | above 15 minutes |
| `serve.disposition` | no | `'attachment'` | `'inline'` unless every type is a sniffed image |
| `serve.downloadTtl` | no | 5 minutes | above 1 hour |
| `allowActiveContent` | no | none | an empty string; set, it is recorded at boot |

A type is `'sniffed'` (it must match a signature: PNG, JPEG, GIF, WebP, AVIF, HEIC, PDF, ZIP) or
`unsniffable(reason, { ext })` (no signature; served as an attachment; a markup start is refused).
Sizes and durations: `kib`, `mib`, `seconds`, `minutes`, `hours` from `@noctcore/uploads`.

## Per call

| Call | Option | Notes |
| --- | --- | --- |
| `intent` | `principalId`, `scope`, `size`, `type` | required; `scope` matches `^[A-Za-z0-9_-]{1,64}$` and is not a device name |
| `intent` | `md5` | base64 MD5; required for presigned uploads on a `signed-put` store |
| `intent` | `shape` | required only when the policy allows both shapes |
| `downloadUrl`, `openDownload` | `filename` | passed through `displayName`, used only in `Content-Disposition` |
| `downloadUrl`, `openDownload` | `disposition` | `'attachment'` on an inline policy; `'inline'` on an attachment policy is refused |
| `downloadUrl` | `ttl` | at most the policy's `downloadTtl` |
| `sweepStaged` | `limit`, `startAfter` | keys per run (default 1000); where to start (default: where the last run stopped) |
| `sweepStaged`, `reconcile` | `runClaim: { ttl }` | off by default; for a plain cron on several replicas: one replica runs, the others return `skipped: true`. `ttl` is a positive whole number of ms, see [Sweeps](../../build/sweeps/#a-plain-cron-on-several-replicas) |
| `reconcile` | `claimIndex`, `armed`, `startAfter` | required; nothing is deleted until `armed: true`; where to start (default: where the last run for the policy stopped) |

## clamd (`@noctcore/uploads/clamd`)

| Option | Required | Default | Refuses |
| --- | --- | --- | --- |
| `host`, `port` | yes | | an empty host, a port that is not a positive whole number |
| `streamMaxBytes` | yes | none: clamd's default differs by version | not a positive whole number; must equal clamd's `StreamMaxLength` |
| `connectTimeoutMs` | no | 2000 | not a positive whole number |
| `idleTimeoutMs` | no | 30,000 | not a positive whole number |

## S3 store (`@noctcore/uploads-s3`)

| Option | Required | Default | Notes |
| --- | --- | --- | --- |
| `createS3Client({ profile, region, credentials })` | yes | | `endpoint` for anything but AWS; `forcePathStyle` follows the profile |
| `connectionTimeoutMs`, `socketTimeoutMs` | no | 5000, 60,000 | |
| `s3Store({ client, bucket, profile })` | yes | | `profile`: `'aws'`, `'r2'`, `'rustfs'`, `'s3rver'` (development only) |
| `presign` | no | per profile (`aws`: post-policy, `r2`: signed-put only, `rustfs`: signed-put) | a bind the profile cannot enforce throws |
| `maxObjectBytes` | no | 5 GiB, the single-PUT limit | above 5 GiB |

The binds and capabilities of each profile are in [Object stores](../../build/stores/).

## Redis grant store (`@noctcore/uploads-redis`)

| Option | Required | Default | Notes |
| --- | --- | --- | --- |
| `redisGrantStore(redis)` | yes | | an `ioredis` client the app owns and closes; Redis 6.2 or later |
| `prefix` | no | `'uploads:grant:'` | with `runClaim`, give each bucket its own when several share one Redis (two apps, two environments, or two `createUploads` in one app) |

## NestJS (`@noctcore/uploads-nestjs`)

| API | Options |
| --- | --- |
| `UploadsModule.forRoot(config)` | the `createUploads` options above |
| `UploadsModule.forRootAsync({ imports, inject, useFactory })` | `useFactory` returns the `createUploads` options (or a promise of them) |
| `ProxiedUploadRoute` | extend it with `@Controller(path)`; override `allow(request, policy)` and `accepted(upload)` |
| `fenceFromAuth(auth)` | an `@noctcore/auth` instance |
| `UploadsSweepsModule.register({ imports, staged, orphans })` | `staged`: `{ schedule, limit }` or `false` (default every hour); `orphans`: `{ policy, claimIndex, armed, schedule }` per policy (default daily 03:30 UTC) |

See [NestJS](../../build/nestjs/) and [Sweeps](../../build/sweeps/).
