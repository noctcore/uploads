# noctcore/uploads identity

The README header, the social preview, the icons and the docs hero follow the noctcore blueprint
brand ([`noctcore/.github` `brand/BRAND.md`](https://github.com/noctcore/.github/blob/main/brand/BRAND.md)).
Everything here is generated, not hand edited.

**The mark.** A drop slot: a box closed on every side but the one slot a grant opens, with the file,
the visible core, resting inside below it, where only the checks reach it. One way in, and what is
kept is the sealed copy. It uses the family's parts (a 64 unit canvas, a four unit grid, eight unit
strokes and an eight unit core) and is stored as rectangles, both in `design.mjs` and as
`marks.uploads` in the shared generator. It is the only family mark closed on three sides, which
keeps it apart from the auth, jobs, harness and eslint marks at 16 px.

**The banner.** One upload on its way from `intent` to `committed`, through four steps in the
order the code runs them:

| Step | What it stops | Where it lives |
| --- | --- | --- |
| grant | a replayed grant: 32 random bytes stored as their SHA-256 and spent with one atomic take, the session epoch read again when it is spent (U7, U8) | `src/uploads.ts`, `src/grant-token.ts`, `src/ports/grant-store.ts` |
| seal | (no label) the staged object is copied to a server-minted key with the ETag pinned, so the bytes checked are bytes the client can no longer change (U4) | `src/seal.ts` |
| sniff | a renamed HTML file: the sealed copy's first 64 bytes decide the type (U3) | `src/sniff.ts`, `src/seal.ts`, `src/policy.ts` |
| scan | malware: the whole sealed copy is scanned and every failure refuses (U9) | `src/seal.ts`, `src/ports/scanner.ts`, `src/clamd/client.ts` |

Paths are under `packages/uploads/`; the U numbers are rows of the
[attack table](https://noctcore.github.io/uploads/learn/attacks/). The banner carries at most three
stopped labels, so the seal is unlabelled there and named in the subline instead. Before the copy,
`sealStaged()` also checks the staged size and sniffs the staged object to pick the type; the sniff
drawn is the second one, pinned to the sealed ETag, which is the one that decides.

**The docs hero** adds the second path the package owns: one proxied body through your API into
`stage/`. Auth's `csrfGate` reads headers only and refuses a cross-site POST before any body parser
runs (U18); `receive()` takes only `application/octet-stream` with an exact `Content-Length`, so a
chunked body is refused, and spends the grant before the first byte (U1, U12); the
`ExactLengthGuard` counts every byte and refuses a body past the declared size (U1). Those live in
`src/uploads.ts` and `src/stream-guard.ts`, with the NestJS route in
`packages/uploads-nestjs/src/proxied-upload.route.ts`.

## Sources

| Files | Source |
| --- | --- |
| `readme-header-dark.svg`, `readme-header-light.svg`, `social-preview.svg`, `social-preview.png` | `brand/specs/uploads.json` in `noctcore/.github`, rendered with `node render.mjs ../specs/uploads.json <out>` from `brand/generator` |
| `icon.svg`, `icon-mono.svg`, `favicon.svg`, `logo*.svg`, `hero-dark.svg`, `hero-light.svg` | `design.mjs` in this folder |
| `icon-{16,32,64,180,512}.png`, `social-preview.png` (checked) | `export.mjs` in this folder |

```sh
cd assets/brand
bun install
node design.mjs        # writes the outlined SVGs
node export.mjs        # writes and checks the PNGs; --check verifies they are current
```

The docs site uses copies of `logo-*.svg` and `hero-*.svg` (in `site/src/assets/brand/`) and of
`favicon.svg` (in `site/public/`). Copy them again after a change.

| File | Purpose |
| --- | --- |
| `readme-header-dark.svg`, `readme-header-light.svg` | 1280 x 360 README header for a dark or light surface |
| `social-preview.png` | 1280 x 640 GitHub social preview; upload it in Settings, General, Social preview |
| `icon.svg`, `icon-*.png` | Night tile icon and its exports (favicon, app icon, avatar) |
| `icon-mono.svg` | Transparent single colour mark using `currentColor` |
| `favicon.svg` | The docs site favicon |
| `logo-light.svg`, `logo-dark.svg`, `logo.svg` | Lockups for a light or dark surface |
| `hero-light.svg`, `hero-dark.svg` | 1040 x 680 docs hero |

All lettering is outlined: the SVGs load no fonts, scripts or images. Manrope and DM Mono are used
under the SIL Open Font License 1.1; the fonts are in `fonts/` and the notices in `licenses/`.
