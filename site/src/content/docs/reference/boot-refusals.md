---
title: Boot refusals
description: Every configuration createUploads refuses, the message it throws and what to change.
---

`createUploads` (and so `UploadsModule`) runs these checks before it returns and throws an
`UploadsConfigError` on the first one that fails. An unsafe setup fails the deploy, never a later
upload. `definePolicy` runs the policy checks when the policy is defined.

## Everywhere

| Unsafe setup | Refusal |
|---|---|
| A policy without `types`, `maxBytes` or `prefix` | does not type-check, and `definePolicy` throws |
| A policy name not matching `^[a-z][a-z0-9-]{0,47}$`, or a prefix not matching `^[a-z0-9][a-z0-9_-]{0,62}$` | `definePolicy` throws |
| The prefix `stage` (the staging quarantine) | `definePolicy` throws |
| SVG, HTML, XML (any `+xml` type), script or a wildcard type in `types` | `definePolicy` throws unless `allowActiveContent` names a reason |
| A sniffed type with no signature in the table; an unsniffable type without a reason | `definePolicy` throws |
| Two types sharing a key extension, or an unsniffable type taking a sniffed extension (`png`, `pdf`, ...) | `definePolicy` throws |
| A prefix or scope that is a Windows device name (`con`, `nul`, `com1`, ...) | throws |
| `serve.disposition: 'inline'` with a type that is not a sniffed image | `definePolicy` throws |
| `grantTtl` above 15 minutes, `downloadTtl` above 1 hour, or either not a positive whole number of ms | `definePolicy` throws |
| No policies, a policy not made by `definePolicy`, two policies with one name or one prefix | throws at boot |
| `environment` not `'production'`, `'development'` or `'test'`; `lifecycle` or `bucketAccess` not one of their values | throws at boot |
| No `fence`; `fence: { off }` or `scanner: { off }` without a reason | throws at boot |
| `scan: 'required'` with the scanner off | throws at boot |
| `maxBytes` above the store's single-put limit, or above the scanner's stream maximum with `scan: 'required'` | throws at boot |
| A limit (`maxBytes`, the store's `maxObjectBytes`, the scanner's `streamMaxBytes`, an orphan option) that is not a positive safe integer | throws at boot |
| A presigned policy on a store that cannot bind the size (`presign: 'none'`) | throws at boot |
| An orphan age floor below 12 times the longest grant TTL | throws at boot |

## In production only

| Unsafe setup | Refusal | What to do |
|---|---|---|
| A development store (memory, local disk, the `s3rver` profile) | throws at boot | Use a real store |
| A store that accepts unsigned writes (`enforcesSignatures: false`) | throws at boot | Use a store that verifies signatures |
| A store whose copy ignores the source ETag (`conditionalCopy: false`) | throws at boot | Use a store with `CopySourceIfMatch` |
| A process-local grant store (the memory grant store) | throws at boot | `redisGrantStore`: a grant spent on one replica must be spent on all |
| A bucket that does not answer `present` for an expiration rule on `stage/` | throws at boot | Add the rule; if the credentials cannot read it, add it and set `lifecycle: 'external'` |
| A bucket that answers as public | throws at boot, always | Make it private |
| A bucket that does not answer `private` | throws at boot | Make it private; if the credentials cannot read its access, set `bucketAccess: 'private-asserted'` |

## Assertions recorded at boot

Every setting that replaces a check with your word is recorded as a `config.asserted` audit event
when the service starts: an external lifecycle rule, a private bucket asserted, the scanner or the
fence switched off, a policy without a scan, a policy that admits active content.

The settings themselves are in [Configuration](../configuration/).
