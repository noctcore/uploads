---
'@noctcore/uploads': minor
---

The `upload.refused` audit event now carries `declaredBytes` and `actualBytes`, and `intent.refused` carries `declaredBytes`, so a near miss can be told from abuse without reading the detail.

Behaviour change: your audit hook receives the new fields on these two events. Both are always present and null when unknown. What `intent`, `commit` and `receive` return to the caller is unchanged. `commit` now also throws `UploadsUsageError` for a `principalId` that is not a non-empty string of at most 256 characters.

Action needed: a test or fake that builds one of these events by hand must add the new fields. An audit sink with a fixed set of columns needs room for them.

Docs: /reference/errors/

`actualBytes` is a lower bound for a proxied body that ran too long, because reading stops at the first chunk past the declared size. The `declaredBytes` of `intent.refused` is what the caller passed (unchecked on a `size` refusal), and null when it is not a finite number. The docs also say now that a grant presented by another principal is spent: its staged object is deleted and the owner starts over with a new intent.

The `UploadsUsageError` for a malformed `principalId` is thrown before the grant is taken, so the grant stays unspent. Before this, a `null` principal from untyped code skipped the comparison and the upload was accepted, and any other malformed value spent the grant.
