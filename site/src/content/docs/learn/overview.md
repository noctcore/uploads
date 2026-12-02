---
title: Why this exists
description: The gap between upload parsers and the upload lifecycle, and what @noctcore/uploads covers.
---

Upload libraries parse bytes. They leave the lifecycle to the caller: where the bytes land before
anyone has checked them, who may attach them, what happens to the ones nobody claims. That is where
the incidents are.

The common defaults bite. A multipart parser with no limits buffers a whole file in memory. A
presigned PUT that signs only the content type has no size cap at the store. A client-claimed
`image/*` type is not a check. A key built from a filename is a path traversal waiting for one
caller to forget. An upload that was never attached stays in the bucket forever.

`@noctcore/uploads` is a thin package that closes those gaps once. It covers the lifecycle, not the
parser:

- a single-use grant per upload, stored hashed and bound to the principal and the session epoch;
- a staging area that nothing reads except the sealer;
- a seal step that copies the staged object to a key the server minted, then checks the copy
  instead of the bytes the client can still change;
- a content sniff on 64 bytes, with its own signature table and no decoding;
- a malware scan that fails closed;
- sweeps for staged objects and for orphans nobody claimed.

It refuses to start in production when the setup is unsafe: a public bucket, no expiry rule on the
staging prefix, a required scan with no scanner, a size cap the store cannot enforce.

## What it does not do

No multipart parsing in 0.x: proxied uploads are `application/octet-stream` with an exact length,
and browsers upload straight to the store with a presigned request. No image decoding, resizing or
EXIF stripping. No fetch-by-URL import. Archives are never opened.

## Status

The workspace is scaffolded and the packages are empty shells. The core, the S3 and Redis adapters
and the NestJS module land one after another; this site grows with them.
