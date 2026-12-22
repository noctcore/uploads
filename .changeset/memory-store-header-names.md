---
'@noctcore/uploads': patch
---

The memory store matches header and form field names in any casing, and refuses a signed PUT whose `If-None-Match` was changed or left out, as a real store does.

Behaviour change: a test that sends a tampered header or form field under another casing, changes `If-None-Match`, or adds `Transfer-Encoding`, got 200 or 204 and is now refused. An override with an empty value now leaves that name out. So an empty `Content-Length`, refused before, is accepted when the body has the signed length, because the client then sends the real length. No running app is affected: production refuses the memory store.

Docs: /build/stores/

Header names returned by `presign` are unchanged.
