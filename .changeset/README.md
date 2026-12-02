# Changesets

This folder holds [changesets](https://github.com/changesets/changesets): one Markdown file per pending
change, recording how the `@noctcore/uploads*` packages bump and why. They share one version (a fixed
group), so a changeset for one package bumps all four. Add one with `bun run changeset` and commit it with
the change.

During 0.x, a change that weakens a default or removes a check, or one that changes behaviour a running
app would notice (an upload that was accepted before now refused, a different key in the bucket or the
grant store), is `minor` with a "Behaviour change" paragraph. New features are `minor`. Fixes are
`patch`. From 1.0, breaking changes are `major`. See `SECURITY.md`.
