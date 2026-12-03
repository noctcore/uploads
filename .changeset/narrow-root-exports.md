---
'@noctcore/uploads': minor
'@noctcore/uploads-s3': minor
---

Narrow the root exports of @noctcore/uploads to what an app uses, and publish the stability policy and support matrix.

Behaviour change: these root exports are gone: `ExactLengthGuard`, `LengthMismatchError`, `downloadHeaders`, `contentDisposition`, `sniff`, `SNIFF_BYTES`, `PROXIED_GRANT_TTL` and `STAGE_PREFIX`. The API snapshot no longer lists the Node `Transform` surface.

Action needed: use `openDownload()` instead of `downloadHeaders` and `contentDisposition` (its `headers` include `Content-Disposition`; pass the disposition as an option) and `downloadUrl()` for links; use the literal `stage` (keys start with `stage/`) where you wrote `STAGE_PREFIX`; for `sniff` and the sniff size, read `SNIFFABLE_TYPES` or copy the check you need. `ExactLengthGuard` and `LengthMismatchError` have no replacement: no app could see an error of that class, the checks turn it into a refusal. The sibling store packages import the one helper they need from `@noctcore/uploads/internal`, which is not covered by semver.

Docs: /reference/stability/
