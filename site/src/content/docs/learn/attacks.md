---
title: The attack table
description: 'Every attack the package is built to stop, what stops it, and the test that proves it.'
---

Each row is an attack an upload path invites, the part of `@noctcore/uploads` that stops it, and
the regression test that fails if the protection is removed. The tests live in
[`packages/uploads/tests/attacks/`](https://github.com/noctcore/uploads/tree/main/packages/uploads/tests/attacks);
attacks whose proof lives in the store also run in the conformance suite that every store adapter
must pass against a real backend.

A sniff proves that a file starts like a PNG, not that it is a safe PNG. The defences that do not
depend on it are the pinned served type, `attachment` for anything not sniffed as an image,
`X-Content-Type-Options: nosniff`, and the fact that the package never decodes an image.

| # | Attack | Test |
|---|---|---|
| [U1](#u1) | Oversized proxied body | [U01-oversize-proxied-body](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U01-oversize-proxied-body.test.ts) |
| [U2](#u2) | Oversized object through a presigned URL | [U02-oversize-presigned](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U02-oversize-presigned.test.ts) |
| [U3](#u3) | HTML or SVG renamed to .png | [U03-renamed-html](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U03-renamed-html.test.ts) |
| [U4](#u4) | Bytes swapped after the check | [U04-toctou-swap](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U04-toctou-swap.test.ts) |
| [U5](#u5) | Path traversal through the filename | [U05-filename-traversal](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U05-filename-traversal.test.ts) |
| [U6](#u6) | IDOR through a key | [U06-idor-foreign-key](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U06-idor-foreign-key.test.ts) |
| [U7](#u7) | Replaying a grant | [U07-grant-replay](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U07-grant-replay.test.ts) |
| [U8](#u8) | A grant outliving a revoked session | [U08-revoked-session-grant](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U08-revoked-session-grant.test.ts) |
| [U9](#u9) | Malware stored and served | [U09-malware](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U09-malware.test.ts) |
| [U10](#u10) | Unchecked bytes left in the bucket | [U10-unchecked-leftovers](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U10-unchecked-leftovers.test.ts) |
| [U11](#u11) | The reconciler deleting a live upload | [U11-reconciler-deletes-live](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U11-reconciler-deletes-live.test.ts) |
| [U12](#u12) | Multipart parser denial of service | [U12-multipart](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U12-multipart.test.ts) |
| [U13](#u13) | Decompression bomb | [U13-decompression-bomb](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U13-decompression-bomb.test.ts) |
| [U14](#u14) | Image parser CVE on the API process | [U14-image-parser](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U14-image-parser.test.ts) |
| [U15](#u15) | SSRF through fetch-by-URL import | [U15-ssrf-fetch-by-url](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U15-ssrf-fetch-by-url.test.ts) |
| [U16](#u16) | A public bucket | [U16-public-bucket](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U16-public-bucket.test.ts) |
| [U17](#u17) | Unsigned writes accepted by the store | [U17-unsigned-writes](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U17-unsigned-writes.test.ts) |
| [U18](#u18) | A parser reading the stream, or CSRF switched off | [U18-parser-consumes-stream](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U18-parser-consumes-stream.test.ts) |

## U1

**Oversized body to exhaust memory or disk (proxied).** A `Content-Length` header is a claim; a
body can be longer, shorter or endless, and a chunked body has no length at all. The proxied route
accepts only an exact `Content-Length` equal to the declared size, refuses chunked bodies, and a
counting guard fails the stream on the first byte past the declared size.

Test: [U01-oversize-proxied-body](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U01-oversize-proxied-body.test.ts). Stopped in: [`uploads.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/uploads.ts), [`stream-guard.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/stream-guard.ts).

## U2

**Oversized object through a presigned URL.** A presigned PUT that signs only the type lets the
client upload any size. The store enforces the bind itself: a POST policy with
`content-length-range` pinned to the exact size (AWS S3, RustFS) or a PUT that signs
`content-length`, `content-type`, `content-md5` and `if-none-match: *` (Cloudflare R2, RustFS); see
[Object stores](../../build/stores/) for which store gets which. The size is
checked again at commit.

Test: [U02-oversize-presigned](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U02-oversize-presigned.test.ts). Stopped in: [`ports/object-store.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/ports/object-store.ts), [`seal.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/seal.ts). The store half runs in the conformance suite (`store-refuses-oversize`, `store-refuses-undersize`) against RustFS in CI and against R2 or AWS with the store probe.

## U3

**HTML or SVG renamed to `.png` (stored XSS).** The sealed copy's first 64 bytes are matched
against a signature table; the stored type and the key's extension come from what the bytes are,
not from what the client declared. SVG, HTML, XML and other types a browser executes are refused
in a policy unless it names an `allowActiveContent` reason. A type that has no signature (text,
CSV) is refused when its first bytes start any markup: a tag, a doctype, a comment or an XML
declaration, after byte order marks (UTF-8 or UTF-16) and whitespace.

Test: [U03-renamed-html](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U03-renamed-html.test.ts). Stopped in: [`seal.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/seal.ts), [`sniff.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/sniff.ts), [`policy.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/policy.ts).

## U4

**Swapping the bytes after the check.** A presigned URL stays usable until it expires, so the
staged bytes can change while the server checks them. The package copies the staged object to a
server-minted key with `CopySourceIfMatch`, then checks and scans that sealed copy, every read
pinned to its ETag.

Test: [U04-toctou-swap](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U04-toctou-swap.test.ts). Stopped in: [`seal.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/seal.ts).

## U5

**Path traversal or key choice through the filename.** Keys are `<prefix>/<scope>/<uuid>.<ext>`,
built only by the package. No API takes a filename; the original name goes through
`displayName()` and is used only in `Content-Disposition`. A scope or prefix may not be a Windows
device name. The local-disk development store never turns a key into a path: each object is one
file named by the SHA-256 of its key, so no key picks a directory and keys that differ only in
case stay apart on a case-insensitive disk. It refuses `..`, absolute paths, NUL bytes, Windows
separators and device names, never reads or lists a symlink in `objects/`, and refuses the directory swaps it observes.
It does not defend against another process with write access to its root: such a process can make
bytes land elsewhere, or a write report done and then be missing. It is a development store, and
production refuses it at boot.

Test: [U05-filename-traversal](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U05-filename-traversal.test.ts). Stopped in: [`keys.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/keys.ts), [`device-names.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/device-names.ts), [`display-name.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/display-name.ts), [`stores/local-disk-store.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/stores/local-disk-store.ts).

## U6

**IDOR through a key.** `parseKey(policy, key).ownedBy(scope)` is the only way to accept a key
back from a client: an exact match of the policy's key shape, then the owner check. Downloads,
`stat` and `delete` take only a key `ownedBy` made, never a raw string, so a key from a request
cannot be served, inspected or deleted without an owner check. A grant is bound to its principal
and scope.

Test: [U06-idor-foreign-key](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U06-idor-foreign-key.test.ts). Stopped in: [`keys.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/keys.ts), [`uploads.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/uploads.ts).

## U7

**Replaying a grant.** A grant is 32 random bytes stored as its SHA-256, spent with one atomic
take, and short-lived: 120 seconds for the proxied shape, the policy's TTL (at most 15 minutes)
for the presigned one. A grant put back after a commit that sealed nothing (`missing`, or an
outage) is put back only by the caller whose take won, with its original expiry, and never after
an acceptance; the retry runs every check again, so it still attaches at most once. A sweep's run
claim sits in the same store under the hash of a name that is never a valid grant, so no client can
spend one.

Test: [U07-grant-replay](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U07-grant-replay.test.ts). Stopped in: [`uploads.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/uploads.ts), [`grant-token.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/grant-token.ts), [`ports/grant-store.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/ports/grant-store.ts), [`run-claim.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/run-claim.ts).

## U8

**A grant outliving a revoked session.** The session epoch is read when the grant is minted and
again when it is spent. Logout-all, a password change or a role change kills outstanding grants.

Test: [U08-revoked-session-grant](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U08-revoked-session-grant.test.ts). Stopped in: [`uploads.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/uploads.ts).

## U9

**Malware stored and served.** The sealed copy is scanned in full, and a clean verdict from a
scanner that did not read every byte is not believed. Infected refuses; unavailable throws
`UploadsUnavailableError`: a scanner that is down, slow, over its stream limit, cut off before its
reply ends or answering something unexpected never lets a file through, and the sealed copy is
deleted either way.

Test: [U09-malware](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U09-malware.test.ts). Stopped in: [`seal.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/seal.ts), [`ports/scanner.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/ports/scanner.ts), [`clamd/client.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/clamd/client.ts).

## U10

**Unchecked bytes left in the bucket.** The `stage/` prefix is the quarantine: nothing serves it.
Production refuses to start without an expiration rule on it (or `lifecycle: 'external'` written
out), and `sweepStaged()` backs the rule up, paging so young objects never hide old ones. A seal
that throws part way deletes its sealed copy; an outage keeps the staged object for the retry,
and the rule and the sweep take it when no retry comes. `reconcile()` finds sealed objects no row claims.

Test: [U10-unchecked-leftovers](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U10-unchecked-leftovers.test.ts). Stopped in: [`boot.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/boot.ts), [`sweeps.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/sweeps.ts), [`seal.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/seal.ts).

## U11

**The reconciler deleting a live upload.** Objects younger than 24 hours are never deleted (boot
refuses a floor below 12 times the longest grant TTL), undated objects are kept, objects written
before the newest database restore plus one hour are kept, objects whose key the package did not
build are never touched, and nothing is deleted until the reconciler is armed.

Test: [U11-reconciler-deletes-live](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U11-reconciler-deletes-live.test.ts). Stopped in: [`sweeps.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/sweeps.ts), [`boot.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/boot.ts).

## U12

**Multipart parser denial of service.** The proxied route takes `application/octet-stream` only.
There is no multipart parser in the package.

Test: [U12-multipart](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U12-multipart.test.ts). Stopped in: [`uploads.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/uploads.ts).

## U13

**Decompression bomb.** The sniff reads at most 64 bytes and never opens an archive.

Test: [U13-decompression-bomb](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U13-decompression-bomb.test.ts). Stopped in: [`sniff.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/sniff.ts), [`seal.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/seal.ts).

## U14

**Image parser CVE on the API process.** The package decodes nothing and has no runtime
dependency.

Test: [U14-image-parser](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U14-image-parser.test.ts). `bun run check:deps` fails on any new runtime dependency.

## U15

**SSRF through fetch-by-URL import.** A non-feature: no API takes a URL to fetch, and the core
makes no outbound HTTP request.

Test: [U15-ssrf-fetch-by-url](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U15-ssrf-fetch-by-url.test.ts).

## U16

**A public bucket exposing every upload.** Production refuses a bucket that answers as public, and
one whose access the credentials cannot read unless `bucketAccess: 'private-asserted'` is written
out. Downloads go through short-lived URLs that pin the response type and disposition.

Test: [U16-public-bucket](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U16-public-bucket.test.ts). Stopped in: [`boot.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/boot.ts).

## U17

**Unsigned writes accepted by the store.** A store that accepts unsigned writes can overwrite a
sealed copy after it was checked. Production refuses such a store, every development store, and a
store whose copy ignores the source ETag.

Test: [U17-unsigned-writes](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U17-unsigned-writes.test.ts). Stopped in: [`boot.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/boot.ts). The store half is the conformance case `unsigned-put-refused`.

## U18

**A body parser consuming the stream, or CSRF switched off to make uploads work.** The upload body
is raw `application/octet-stream`, a type no global parser claims, and a refused body is never
read. The grant is the credential, so the route is `@Public()` to the session guard and keeps its
CSRF check: auth's `csrfGate` runs ahead of every body parser and reads headers only.

Test: [U18-parser-consumes-stream](https://github.com/noctcore/uploads/blob/main/packages/uploads/tests/attacks/U18-parser-consumes-stream.test.ts). Stopped in: [`uploads.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads/src/uploads.ts). The NestJS half: [`proxied-upload.route.test.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads-nestjs/tests/proxied-upload.route.test.ts) (Nest's default parsers on, a raw parser that read the body answered 500 without spending the grant, chunked and wrong lengths refused) in [`proxied-upload.route.ts`](https://github.com/noctcore/uploads/blob/main/packages/uploads-nestjs/src/proxied-upload.route.ts), and `upload-route-requires-csrf-header` in [`examples/basic/tests/app.test.ts`](https://github.com/noctcore/uploads/blob/main/examples/basic/tests/app.test.ts): a cross-site POST without the CSRF header is refused by `csrfGate` before any parser or the route reads it (a probe mounted where Nest adds its parsers never sees it), and the grant stays unspent.
