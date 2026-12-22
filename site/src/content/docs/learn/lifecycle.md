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
with an ETag condition, and the checks run on the sealed copy, every read pinned to the ETag. A
presigned grant stays usable until it expires, so the staged bytes can change mid-check; the
sealed copy cannot. The staged object lives until the verdict: it is deleted on an acceptance and
on any refusal, which also deletes the sealed key and returns a typed reason.

The grant is taken before it is compared with the caller. A grant presented by another principal is
therefore spent and its staged object deleted: the owner gets `expired` and asks for a new intent.
The proxied shape has no caller to compare, so there the grant itself is the credential. The other
mismatches are in [Errors and refusals](../../reference/errors/#a-grant-that-does-not-fit-the-call).

Two cases put the grant back with its remaining TTL, because nothing was sealed: `missing` (the
client committed before its upload finished) and an outage (a store, Redis, fence or scanner
failure throws `UploadsUnavailableError`; the sealed copy is deleted and the staged object kept for
the retry). The retry runs every check again on a new sealed copy, so a grant still attaches at
most once. A staged object nobody retries is removed by the bucket's expiration rule and
`sweepStaged`, as an abandoned upload is. What throws and what refuses, call by call, is in
[Errors and refusals](../../reference/errors/).

## 4. Claimed

Commit returns the key, size and type. The app writes its own row. The gap between commit and that
row is covered by the orphan sweep's age floor, never by a reverse index.

## Configuration that refuses to start

`createUploads` runs its checks before it returns, so an unsafe setup fails the deploy instead of a
later upload: a public bucket, no expiration rule on `stage/`, a required scan with the scanner
off, a size the store or the scanner cannot take, a development store or a process-local grant
store in production. The full list, with what to do about each, is in
[the boot refusals](../../reference/boot-refusals/).

The attacks this lifecycle is built to stop are in [the attack table](../attacks/).
