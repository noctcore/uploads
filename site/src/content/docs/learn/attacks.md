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

## U1

**Oversized body to exhaust memory or disk (proxied).** A `Content-Length` header is a claim; a
body can be longer, shorter or endless, and a chunked body has no length at all. The proxied route
accepts only an exact `Content-Length` equal to the declared size, refuses chunked bodies, and a
counting guard fails the stream on the first byte past the declared size.

## U2

**Oversized object through a presigned URL.** A presigned PUT that signs only the type lets the
client upload any size. The store enforces the bind itself: a POST policy with
`content-length-range` pinned to the exact size (AWS S3, RustFS) or a PUT that signs
`content-length`, `content-type`, `content-md5` and `if-none-match: *` (Cloudflare R2, RustFS); see
[Object stores](../../build/stores/) for which store gets which. The size is
checked again at commit.

## U3

**HTML or SVG renamed to `.png` (stored XSS).** The sealed copy's first 64 bytes are matched
against a signature table; the stored type and the key's extension come from what the bytes are,
not from what the client declared. SVG, HTML, XML and other types a browser executes are refused
in a policy unless it names an `allowActiveContent` reason. A type that has no signature (text,
CSV) is refused when its first bytes start any markup: a tag, a doctype, a comment or an XML
declaration, after byte order marks (UTF-8 or UTF-16) and whitespace.

## U4

**Swapping the bytes after the check.** A presigned URL stays usable until it expires, so the
staged bytes can change while the server checks them. The package copies the staged object to a
server-minted key with `CopySourceIfMatch`, then checks and scans that sealed copy, every read
pinned to its ETag.

## U5

**Path traversal or key choice through the filename.** Keys are `<prefix>/<scope>/<uuid>.<ext>`,
built only by the package. No API takes a filename; the original name goes through
`displayName()` and is used only in `Content-Disposition`. A scope or prefix may not be a Windows
device name. The local-disk development store never turns a key into a path: each object is one
file named by the SHA-256 of its key, so no key picks a directory and keys that differ only in
case stay apart on a case-insensitive disk. It refuses `..`, absolute paths, NUL bytes, Windows
separators and device names, never follows a symlink, and refuses the directory swaps it observes.
It does not defend against another process with write access to its root: such a process can make
bytes land elsewhere, or a write report done and then be missing. It is a development store, and
production refuses it at boot.

## U6

**IDOR through a key.** `parseKey(policy, key).ownedBy(scope)` is the only way to accept a key
back from a client: an exact match of the policy's key shape, then the owner check. Downloads
take only a key `ownedBy` made, never a raw string, so a key from a request cannot be served
without an owner check. A grant is bound to its principal and scope.

## U7

**Replaying a grant.** A grant is 32 random bytes stored as its SHA-256, spent with one atomic
take, and short-lived: 120 seconds for the proxied shape, the policy's TTL (at most 15 minutes)
for the presigned one.

## U8

**A grant outliving a revoked session.** The session epoch is read when the grant is minted and
again when it is spent. Logout-all, a password change or a role change kills outstanding grants.

## U9

**Malware stored and served.** The sealed copy is scanned in full, and a clean verdict from a
scanner that did not read every byte is not believed. Infected and unavailable both refuse: a
scanner that is down, slow, over its stream limit, cut off before its reply ends or answering
something unexpected never lets a file through.

## U10

**Unchecked bytes left in the bucket.** The `stage/` prefix is the quarantine: nothing serves it.
Production refuses to start without an expiration rule on it (or `lifecycle: 'external'` written
out), and `sweepStaged()` backs the rule up, paging so young objects never hide old ones. A seal
that throws part way deletes its sealed copy. `reconcile()` finds sealed objects no row claims.

## U11

**The reconciler deleting a live upload.** Objects younger than 24 hours are never deleted (boot
refuses a floor below 12 times the longest grant TTL), undated objects are kept, objects written
before the newest database restore plus one hour are kept, objects whose key the package did not
build are never touched, and nothing is deleted until the reconciler is armed.

## U12

**Multipart parser denial of service.** The proxied route takes `application/octet-stream` only.
There is no multipart parser in the package.

## U13

**Decompression bomb.** The sniff reads at most 64 bytes and never opens an archive.

## U14

**Image parser CVE on the API process.** The package decodes nothing and has no runtime
dependency.

## U15

**SSRF through fetch-by-URL import.** A non-feature: no API takes a URL to fetch, and the core
makes no outbound HTTP request.

## U16

**A public bucket exposing every upload.** Production refuses a bucket that answers as public, and
one whose access the credentials cannot read unless `bucketAccess: 'private-asserted'` is written
out. Downloads go through short-lived URLs that pin the response type and disposition.

## U17

**Unsigned writes accepted by the store.** A store that accepts unsigned writes can overwrite a
sealed copy after it was checked. Production refuses such a store, every development store, and a
store whose copy ignores the source ETag.

## U18

**A body parser consuming the stream, or CSRF switched off to make uploads work.** The upload body
is raw `application/octet-stream`, a type no global parser claims, and a refused body is never
read. The grant is the credential, so the route keeps its CSRF check.
