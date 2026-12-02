# Security

Please report vulnerabilities privately.

## Supported versions

During 0.x only the latest release gets fixes. A fix ships as a patch on top of the latest minor;
older 0.x lines are not patched. From 1.0 on, the latest minor of the current major gets fixes, and
the previous major gets security fixes for six months after the next one is released.

| Version | Security fixes |
|---|---|
| Latest 0.x release | Yes |
| Older 0.x releases | No |

## Reporting

Use GitHub's private vulnerability reporting for this repository:
<https://github.com/noctcore/uploads/security/advisories/new>. It opens a draft advisory that only the
maintainer can see.

If that page says reporting is not enabled, open a regular issue whose entire body is "security
report, need a private channel", with no details, and the maintainer will reply with one.

Include the version, what an attacker needs, and what they get. There is no bounty. You get a
reply, a fix released as a patch with a changelog entry that credits you unless you ask otherwise,
and the details published once consumers have had the fix for a day.

## How a report is handled

1. **Acknowledged** within 3 working days, in the draft advisory.
2. **Triaged**: in scope or not, severity (CVSS), affected versions. You hear the outcome and the
   reasoning either way.
3. **Fixed in private**, in a temporary private fork attached to the advisory, with a test that
   fails before the fix.
4. **Released** as a patch with a changeset that describes the impact.
5. **Published** once consumers have had the fixed release for a day.

## What counts

- A way to get bytes into a final key that the policy's size, type signature or scan checks should
  have refused (a grant that can be spent twice, a staging object swapped after the checks, a
  filename or key that reaches another user's prefix, an object kept by a failed refusal).
- A grant that outlives what it is bound to: an expired grant, a different principal or scope, or a
  session whose epoch moved.
- A configuration the package documents as refusing to start that starts anyway (a public bucket in
  production, a scanner required but absent, a size cap above what the store or scanner can
  enforce).
- A credential, grant secret or signed URL that ends up in a log line, an error message or an audit
  record.
- The published artefacts: a tarball on npm that does not match the tagged source, or a way to make
  the release workflow publish something else.

## What does not count

- Anything that needs write access to the bucket, the grant store or the scanner to do something
  those systems allow with it. Protect them with credentials and a private network.
- What the content sniff cannot know. It proves "starts like a PNG", not "is a safe PNG"; the
  served-type pin, `attachment` disposition and `nosniff` are the defences, and the docs say so.
- Configuration the app chose (a long grant lifetime inside the documented maximum, a large size
  cap).
- Advisories in the dev toolchain that never ship in the published `dist/`.

## Versioning policy

Weakening a default or removing a check is a major change from 1.0 and a minor change with a
"Behaviour change" note during 0.x. Fixes are patches. During 0.x, pin exact versions.
