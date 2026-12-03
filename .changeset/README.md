# Changesets

This folder holds [changesets](https://github.com/changesets/changesets): one Markdown file per pending
change, recording how the `@noctcore/uploads*` packages bump and why. They share one version (a fixed
group), so a changeset for one package bumps all four. Add one with `bun run changeset` and commit it with
the change.

During 0.x, a change that weakens a default or removes a check, or one that changes behaviour a running
app would notice (an upload that was accepted before now refused, a different key in the bucket or the
grant store), is `minor` with a "Behaviour change" paragraph. New features are `minor`. Fixes are
`patch`. From 1.0, breaking changes are `major`. See `SECURITY.md`.

## The entry format

The text of a changeset is one entry of the release notes (the GitHub release, the root
CHANGELOG.md and the docs changelog page are all rendered from it):

```md
---
'@noctcore/uploads': minor
---

Add the `exampleOption` policy option, which refuses an upload whose declared name ends in a listed extension.

Behaviour change: a policy that sets `exampleOption` now refuses uploads it accepted before.

Action needed: list the extensions you still accept in `exampleOption.allow`.

Docs: /build/stores/

Any further paragraph is the entry's full text.
```

- The first paragraph is a one-line summary of at most 200 characters.
- `Behaviour change:` what a running app would notice.
- `Action needed:` what a user has to do.
- `Docs:` one path on the docs site.

Each label starts its paragraph, written exactly as above, with the text on the same line. All
three are optional. `bun run check:changesets` checks every pending changeset, and the `changeset`
workflow runs it on every pull request. See the
[release notes guide](https://noctcore.github.io/harness/guides/release-notes/).
