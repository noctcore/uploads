# Attack regression suite

One test file per attack, numbered as in the design's attack table. A number is never reused and a
file is never deleted: an attack that stops applying keeps its file and says why. Every security
fix adds a test here, in the file of the attack it closes or in a new numbered file.

Learn pages are under <https://noctcore.github.io/uploads/learn/attacks/>. Module paths are
relative to `packages/uploads/src/`. Attacks whose proof lives in a store (U2, U17) also run in the
conformance suite (`@noctcore/uploads/testing`), which every store adapter runs against a real
backend. `index.test.ts` checks that this table and the files agree and that the numbers have no
gaps.

| ID | Attack | Stopped by | Test | Also covered by |
|---|---|---|---|---|
| U1 | Oversized body to exhaust memory or disk (proxied) | `uploads.ts` (exact `Content-Length`, chunked refused), `stream-guard.ts` | [U01-oversize-proxied-body](U01-oversize-proxied-body.test.ts) | conformance: short, long and failing bodies leave no object |
| U2 | Oversized object through a presigned URL | store bind (`ports/object-store.ts` `presign`), `seal.ts` (size re-checked at commit) | [U02-oversize-presigned](U02-oversize-presigned.test.ts) | conformance `store-refuses-oversize`, `store-refuses-undersize` |
| U3 | HTML or SVG renamed to `.png` (stored XSS) | `seal.ts` `judgeBytes`, `sniff.ts` (`looksActive`: any markup start), `policy.ts` (active and `+xml` types refused) | [U03-renamed-html](U03-renamed-html.test.ts) | `tests/core/sniff.test.ts`, conformance `store-refuses-other-type` |
| U4 | Swapping the bytes after the check (TOCTOU on a live presigned grant) | `seal.ts` (ETag-pinned reads, `CopySourceIfMatch`, checks on the sealed copy) | [U04-toctou-swap](U04-toctou-swap.test.ts) | conformance: stale ETag answers `changed` on read, open and copy |
| U5 | Path traversal or key choice through the filename | `keys.ts`, `device-names.ts`, `display-name.ts` | [U05-filename-traversal](U05-filename-traversal.test.ts) | `tests/stores/local-disk-attacks.test.ts` (`..`, absolute, symlinks, NUL, Windows separators and device names, case), `tests/stores/local-disk-race.test.ts` (concurrent writes; an observed swap refuses with `UploadsUsageError`; a process that can write to the root is out of scope) |
| U6 | IDOR: attaching, deleting or downloading another user's object by key | `keys.ts` `parseKey(...).ownedBy`, `uploads.ts` (downloads, `stat` and `delete` take only an owned key; grant bound to principal and scope) | [U06-idor-foreign-key](U06-idor-foreign-key.test.ts) | |
| U7 | Replay or double-spend of a grant | `uploads.ts` `spend` and `restore` (put back only by the winning take, only when nothing was sealed), `grant-token.ts`, `ports/grant-store.ts` (atomic `take`), `run-claim.ts` (a sweep's claim is never a grant) | [U07-grant-replay](U07-grant-replay.test.ts) | conformance: 50 concurrent takes, one winner; a taken grant put back is taken once more; `tests/core/errors.test.ts` (when a grant is put back) |
| U8 | A grant outliving a revoked session | `uploads.ts` `spend` (epoch fence re-read at commit and redeem) | [U08-revoked-session-grant](U08-revoked-session-grant.test.ts) | |
| U9 | Malware stored and served | `seal.ts` `scanSealed` (the scanner must read every byte; no verdict throws, never accepts), `ports/scanner.ts`, `clamd/client.ts` | [U09-malware](U09-malware.test.ts) | `tests/clamd/clamd.test.ts` (every non-verdict is `unavailable`, clean only with its terminator) |
| U10 | Unchecked bytes left in the bucket (abandoned uploads, orphans) | staging prefix, `boot.ts` (lifecycle rule), `sweeps.ts` (paged staged sweep), `seal.ts` (a throw deletes the sealed copy; an outage keeps only the staged object, which the sweep takes) | [U10-unchecked-leftovers](U10-unchecked-leftovers.test.ts) | `tests/core/boot.test.ts` (lifecycle refusal) |
| U11 | The reconciler deleting a live upload | `sweeps.ts` `reconcile` (only package keys), `boot.ts` (age floor at least 12x the longest grant TTL) | [U11-reconciler-deletes-live](U11-reconciler-deletes-live.test.ts) | |
| U12 | Multipart parser denial of service | `uploads.ts` `receive` (octet-stream only; no multipart parser exists) | [U12-multipart](U12-multipart.test.ts) | |
| U13 | Decompression bomb | `sniff.ts` (at most 64 bytes, archives never opened), `seal.ts` | [U13-decompression-bomb](U13-decompression-bomb.test.ts) | |
| U14 | Image parser CVE on the API process | no decoding, no runtime dependency | [U14-image-parser](U14-image-parser.test.ts) | `bun run check:deps` |
| U15 | SSRF through fetch-by-URL import | a non-feature: no URL import, no outbound HTTP | [U15-ssrf-fetch-by-url](U15-ssrf-fetch-by-url.test.ts) | |
| U16 | A public bucket exposing every upload | `boot.ts` (public bucket refused in production), short pinned download URLs | [U16-public-bucket](U16-public-bucket.test.ts) | |
| U17 | Unsigned writes accepted by the store | `boot.ts` (`enforcesSignatures`, development stores and copies without the ETag pin refused in production) | [U17-unsigned-writes](U17-unsigned-writes.test.ts) | conformance `unsigned-put-refused` (run by each real store adapter) |
| U18 | A body parser consuming the stream, or CSRF exempted to make uploads work | `uploads.ts` `receive` (raw octet-stream, refused bodies never read) | [U18-parser-consumes-stream](U18-parser-consumes-stream.test.ts) | `packages/uploads-nestjs/tests/proxied-upload.route.test.ts` (Nest's default parsers on; a parser that read the body answers 500 without spending the grant), `upload-route-requires-csrf-header` in `examples/basic/tests/app.test.ts` (`csrfGate` refuses a cross-site POST before any parser or the route reads it) |
