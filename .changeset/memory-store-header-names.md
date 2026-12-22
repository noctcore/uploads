---
'@noctcore/uploads': patch
---

The memory store matches header and form field names in any casing, and refuses a signed PUT whose `If-None-Match` was changed or left out, as a real store does.

Behaviour change: a test that sends a tampered header under another casing, or changes `If-None-Match`, got 200 or 204 and is now refused. An override with an empty value now leaves that header out. No running app is affected: production refuses the memory store.

Docs: /build/stores/

Header names returned by `presign` are unchanged.
