---
title: The threat model
description: Who the package defends against, what it trusts, and what it does not defend.
---

The package sits between an authenticated user and an object store. It assumes the user is
hostile, the bytes are hostile and the network between the browser and the store is the
internet. It trusts the app's authorization, the store's enforcement of what it declares, and the
operator's written assertions.

## Who the attacker is

- **A signed-in user** uploading their own files: oversized bodies, HTML or SVG renamed to an
  image, malware, a filename built to escape a directory, a grant replayed or used after their
  session was revoked, bytes swapped through a presigned URL that is still valid.
- **A signed-in user reaching for someone else's files**: another user's key in a commit, a
  delete or a download.
- **A site the user visits** that posts at the upload route with the user's cookies (CSRF).
- **Anyone on the internet** who finds the bucket's address.

Every row of [the attack table](../attacks/) is one of these, with the test that proves the defence.

## What the package trusts

- **Your authorization.** The package makes no access decision. You authorize the caller and the
  scope before `intent`, and you decide who may read a file before `ownedBy(scope)`. A grant then
  carries that decision to the byte route, and only that decision.
- **The store's capabilities.** A store says what it enforces (a POST policy, a signed PUT,
  signatures, the copy ETag pin). The `rustfs` profile is proved in CI and `r2` by the
  [store probe](../../build/stores/#proving-a-store-the-store-probe); `aws` has not been run against
  real S3 yet. A store that claims more than it enforces breaks the guarantees that rest on it, so
  run the probe before you rely on AWS or on a new S3-compatible store.
- **The scanner.** A clean verdict from clamd means clamd's signatures did not match. The package
  makes the scan fail closed (down, slow, cut off, over its limit, or a verdict without the whole
  file read all refuse), but it cannot make the signatures better.
- **Operator assertions.** `lifecycle: 'external'`, `bucketAccess: 'private-asserted'`, a scanner
  or fence switched off, a policy without a scan: each replaces a check the package cannot make
  with your word, and each is recorded as a `config.asserted` audit event at boot.

## What it does not defend

- **A file that is safe to sniff but unsafe to open.** The sniff proves a file starts like a PNG,
  not that it is a safe PNG. The package never decodes an image, serves the sealed type with
  `nosniff` and serves everything that is not a sniffed image as an attachment. Decoding,
  thumbnails and EXIF stripping belong in a sandboxed worker of your own.
- **Archives.** They are never opened: a ZIP is accepted only where a policy admits
  `application/zip`, and its contents are the downloader's problem.
- **The content of unsniffable types.** Text and CSV have no magic number. The package refuses a
  markup start and serves them as attachments, but a CSV with a formula in it is still a CSV.
- **Another process with write access to the local-disk store's root.** The local-disk store keeps
  keys out of paths (one file per key, named by its SHA-256), never follows a symlink and refuses
  the directory swaps it observes. It does not defend against another process that can write to
  its root: such a process can make bytes land outside it, or a write report done and then be
  missing. It is a development store, and production refuses it at boot.
- **The memory stores.** They hold everything in the process and share nothing between replicas;
  production refuses them.
- **Rows your app never wrote.** Between a commit and the row you write, a crash leaves a sealed
  object nobody claims. The orphan reconciler finds it after the age floor; until it runs (and
  until you arm it), the object stays.
- **Denial of service by volume.** The grant caps each upload to one use and one size, and the
  route answers refusals with `Connection: close`. Rate limits per client are yours: override
  `allow` on the route, or put a limit in front of it.
- **Credentials.** Whoever holds the store's keys can do anything the keys allow. Give the app
  keys scoped to its bucket.
