# Contributing

## Before you start

- Open an issue with one of the forms first for anything larger than a small fix, so we agree on
  the shape before you write code. A stricter default or a trap the package should prevent goes in
  the "Feature or safer default" form.
- A vulnerability never goes in a public issue: see [SECURITY.md](SECURITY.md).
- Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Layout

```
packages/uploads            core: policies, keys, grants, sniffing, sealing, sweeps, stores, clamd,
                            and the browser MD5 helper (src/browser, no Node imports)
packages/uploads-s3         S3 adapter (aws, r2, rustfs and s3rver profiles), the store probe
packages/uploads-redis      Redis grant store
packages/uploads-nestjs     NestJS module, the proxied upload route, sweeps on @noctcore/jobs
examples/basic              a NestJS app on @noctcore/auth with both upload shapes (smoke and integration tests)
site/                       the docs site (Starlight)
docker-compose.yml          RustFS, s3rver, clamd and Redis for the integration suites
```

Each package (and the example) has `src/` and `tests/`; integration suites are
`tests/integration/*.int.test.ts`.

## Checks

```sh
bun run services:up          # docker compose: RustFS, s3rver, clamd and Redis
bun run gate                 # everything CI runs, in order
bun run services:down
```

`bun run gate` runs `format:check`, `build`, `typecheck`, `lint`, `check:api`, `check:deps`,
`check:workflows`, `check:package`, `test` and `test:integration`.

- `test:integration` reads the service URLs from the environment (values in `.env.example`, matching
  `docker-compose.yml`; export them, or copy the file to `.env`, which Bun loads). Without them the
  integration suites skip locally; CI sets `UPLOADS_REQUIRE_SERVICES=1` so they can never skip there.
- RustFS runs the S3 conformance and integration suites. s3rver is there for quick local development
  and gets a smoke test only: it accepts unsigned writes and ignores the conditional headers the seal
  and the size cap rest on. R2 is proved by the owner-run store probe (RELEASING.md);
  AWS has not been probed yet.
- `bun run format` rewrites every file with Prettier; `format:check` only reports.
- `bun run lint` uses type information, so never run it with `--cache`. `bunx eslint . --fix`
  applies the blank-line rules.
- `bun run check:api` compares the public API (runtime export names and the emitted declarations)
  with the reports in `api/`. When a change to the API is intended, run `bun run api:update` after
  the build and commit the new report with the change.
- `bun run check:deps` fails when a package gains a runtime dependency or peer that is not in
  `scripts/runtime-dependencies.json`. The core package has no runtime dependencies, and adding one
  needs a reason.

## Conventions

- Commits are `type(scope): lowercase summary`, one logical change each.
- Every source module starts with a comment that says which trap or mistake it exists for.
- A default that prevents a trap gets a test that shows the trap: an attack test under
  `tests/attacks/`, an integration test against a real store when the behaviour lives in the store,
  a type test (`@ts-expect-error`) when the protection is a type.
- Library code never calls `console`: the core reports through its audit and telemetry ports, the
  Nest package through Nest's `Logger` with a static message and a fields object.
- No em or en dashes in code, comments or docs.
- One blank line between logical steps: lint asks for one before a `return`, after a run of
  declarations, and around blocks and multi-line statements.
- A lint exception goes in a scoped `files` override in `eslint.config.js` with the reason, never
  in an inline disable comment.

## Required checks

| Gate | CI job | Locally |
|---|---|---|
| Formatting, types, lint, API report, runtime deps, workflows, package shape | `build · lint · typecheck · package shape` | `bun run gate` (first eight steps) |
| Unit and type tests | `test`, `test · windows` | `bun run test` |
| Integration on real services | `integration · rustfs · s3rver · clamd · redis` | `bun run services:up && bun run test:integration` |
| Peer ranges: the lowest and the newest AWS SDK, ioredis and Nest | `peers · floor`, `peers · latest` | `bun scripts/peer-matrix.ts floor` in a scratch copy, then `bun install`, `bun run build`, `bun run test` |
| The `@noctcore/jobs` peer range holds the newest jobs release | `jobs peer range` (workflow `peer ranges`, also weekdays) | `bun scripts/check-jobs-peer.ts` |
| A changeset on every package change | `changeset status` | `bun run changeset` |
| CodeQL, dependency review | `codeql`, `dependency review` | CI only |

## Changesets

A pull request that changes a published package carries a changeset (`bun run changeset`) written
for someone reading the changelog, in the entry format of [.changeset/README.md](.changeset/README.md):
a one-line summary, then the optional `Behaviour change:`, `Action needed:` and `Docs:` paragraphs.
`bun run check:changesets` checks it. Changes that release nothing opt out with
`bun run changeset --empty`.

## Releasing

Releases go out through the `release` workflow. The flow and the owner-only steps are in
[RELEASING.md](RELEASING.md).
