---
title: The upload lifecycle
description: 'Intent, staged, committed or refused, the one state machine behind both upload shapes.'
---

Both upload shapes end in the same state machine: **intent**, **staged**, **committed** (or
**refused**). The app never sees bytes in a final key that were not checked.

## 1. Intent

An authorized call asks for an upload under a named policy. The package mints a staging key
(`stage/<policy>/<scope>/<uuid>`, no extension, no filename) and a single-use grant: 32 random
bytes, stored as `sha256(grant)` with the policy, scope, principal, epoch and declared size and
type. A declared type the policy refuses never gets a grant.

## 2. Staged

Two ways to get bytes to the staging key:

- **Proxied.** The browser posts `application/octet-stream` to your API with an exact
  `Content-Length`. The grant is spent before the first byte is read; a guard counts the bytes,
  refuses more or fewer than declared and hashes on the fly.
- **Presigned.** The browser uploads straight to the store. The store enforces the strongest bind it
  supports: a POST policy with `content-length-range`, or a PUT that signs `content-length`,
  `content-md5` and `if-none-match`.

## 3. Commit

Committing spends the grant, then seals: the staged object is copied to a server-minted final key
with an ETag condition, the staging key is deleted, and the checks run on the sealed copy, every
read pinned to the ETag. A presigned grant stays usable until it expires, so the staged bytes can
change mid-check; the sealed copy cannot. Any refusal deletes the sealed key and returns a typed
reason.

## 4. Claimed

Commit returns the key, size and type. The app writes its own row. The gap between commit and that
row is covered by the orphan sweep's age floor, never by a reverse index.

## Configuration that refuses to start

`createUploads` runs these checks before it returns, so an unsafe setup fails the deploy instead
of a later upload:

| Unsafe setup | Refusal |
|---|---|
| A policy without `types`, `maxBytes` or `prefix` | does not type-check, and `definePolicy` throws |
| SVG, HTML, XML (any `+xml` type), script or a wildcard type in `types` | throws unless `allowActiveContent` names a reason |
| Two types sharing a key extension, or an unsniffable type taking a sniffed extension (`png`, `pdf`, ...) | throws |
| A prefix or scope that is a Windows device name (`con`, `nul`, `com1`, ...) | throws |
| `serve.disposition: 'inline'` with a type that is not a sniffed image | throws |
| `maxBytes` above the store's single-put limit, or above the scanner's stream maximum with `scan: 'required'` | throws at boot |
| A limit (`maxBytes`, the store's `maxObjectBytes`, the scanner's `streamMaxBytes`, an orphan option) that is not a positive safe integer | throws at boot |
| `scan: 'required'` with the scanner off; a scanner or fence off without a reason | throws at boot |
| `grantTtl` above 15 minutes, `downloadTtl` above 1 hour | throws |
| A presigned policy on a store that cannot bind the size | throws at boot |
| Production on a bucket that does not answer `present` for an expiration rule on `stage/` (unless `lifecycle: 'external'`) | throws at boot |
| Production on a development store, a store that accepts unsigned writes, a copy that ignores the ETag, or a process-local grant store | throws at boot |
| Production on a bucket that answers as public, or that does not answer `private` without `bucketAccess: 'private-asserted'` | throws at boot |
| An orphan age floor below 12 times the longest grant TTL | throws at boot |

Every operator assertion that replaces a check (an external lifecycle rule, a private bucket, a
scanner or a fence switched off, a policy without a scan) is recorded as a `config.asserted` audit
event at boot.

The attacks this lifecycle is built to stop are in [the attack table](../attacks/).
