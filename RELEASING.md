# Releasing

Releases are made by the `release` workflow (`.github/workflows/release.yml`) with
[changesets](https://github.com/changesets/changesets). Publishing goes through npm trusted
publishing (GitHub OIDC), so there is no npm token anywhere, and every version carries provenance.

## The flow

1. **Pull requests carry a changeset.** A PR that changes the package runs `bun run changeset` and
   writes the entry in the format of [.changeset/README.md](.changeset/README.md); a PR that
   releases nothing runs `bun run changeset --empty`. The `changeset status` check enforces it, and
   `bun run check:changesets` fails an entry that breaks the format.
2. **Merging to `main` opens or updates the "Version Packages" PR.** The `version` job runs
   `bun run version-packages`, which runs `harness release-notes version`: it bumps the version,
   writes the package CHANGELOGs, records the version in `changelog/releases.json` and rewrites the
   root `CHANGELOG.md`, then refreshes `bun.lock`. The PR shows the exact notes.
3. **Review the Version Packages PR.** Check the version and the changelog text. Edit a changeset on
   `main` if the wording is wrong, and the PR updates itself. Ignore the PR text that says to
   publish to npm yourself or to set up the action: publishing happens in the `publish` job, after
   the approval.
4. **Merging the Version Packages PR publishes, after an approval.** With no changesets pending and
   a version that npm does not have, the `publish` job starts and waits for the `release`
   environment's required reviewer (see [The release approval](#the-release-approval)). Once
   approved it builds and tests, then runs `bun run release` (`changeset publish`). The new version
   goes to npm with provenance, the workflow pushes a `@noctcore/uploads@<version>` tag for each
   package, and one GitHub release `v<version>` covers all four packages (one version, so one
   release), with the behaviour changes and actions needed first. The docs changelog page
   (`/changelog/`) is rebuilt from the same data file.

If a publish was rejected, stopped part way or left no GitHub release, see [Recovery](#recovery).

The release jobs run only on `main`. Never run `npm publish` by hand for a real version and never
push release tags by hand, with one exception: a version that is on npm but lacks its tags (see
[Recovery](#recovery)).

## The release approval

`release.yml` has three jobs. `plan` (read only) picks the path with `scripts/release-plan.ts`,
which you can run locally. `version` (write token, no OIDC) opens or updates the Version Packages PR
whenever changesets are pending, with no approval. `publish` is the only job with `id-token: write`
and the only one in `environment: release`: it runs only when no changesets are pending and a public
package's version is not on npm, or on a manual run from `main` with no changesets pending, and it
stops until the required reviewer approves the run in the Actions UI (or a repository admin bypasses
the protection, which the environment allows). A push with nothing to publish skips the job.

A waiting `publish` run holds the workflow's concurrency group, so later pushes to `main` queue
behind it. Approve or reject it promptly.

npm shows a trusted publish a few minutes after the job ends, so `plan` also counts a version as
published when its `<name>@<version>` tag is on origin.

## Recovery

"Re-run the original run" means its own page under Actions. A re-run plans at that run's commit, so
it publishes that commit's version after later merges. GitHub allows a re-run up to 30 days after
the initial run; after that the run cannot be re-run, and if a manual run no longer reaches
`publish`, that version stays unpublished until the next Version Packages PR releases a newer one.
**Never re-run an old publish once a newer version is out:** it may move the `latest` tag back
(inferred, npm's docs do not say what a late publish of an older version does here).

- **A publish was rejected, or failed before any package was published:** re-run the original run
  and approve `publish`. With nothing merged since, a manual run from `main` does the same.
  Once a new changeset has landed, a manual run only updates the Version Packages PR.
- **A queued run was cancelled because a newer push replaced it,** and it was the one that had a
  version to publish: re-run it, as for a rejected one. The `plan` job of a run that sees pending
  changesets and an unpublished version prints a warning that says so.
- **A publish stopped part way:** re-run the original run. Do not start a manual run: when `main`
  has moved, it would build the remaining packages from another commit under the same version and
  tag them there. The re-run publishes the rest (`changeset publish` skips what is on npm) and
  creates the GitHub release.
- **A dependency update (or any PR with no changeset) was merged after a partial or rejected
  publish:** the push starts a new `publish` run on the newer commit. Reject it and re-run the
  original run.
- **Everything is on npm but tags are missing** (and with them, usually, the GitHub release): a
  re-run of the original run ends green and creates neither, and a manual run, when the
  `@noctcore/uploads` tag is one of the missing ones, fails with "the publish run did not finish, so
  the tags and the release need a person". Tag the commit of the run that published (the run's page
  shows it; for a normal release it is the merge commit of the Version Packages PR). Fill in the two
  values, create only the tags that are missing (`git tag` refuses one that exists; stop if an
  existing one points at another commit), push them, and create the release from that commit:

  ```sh
  sha=COMMIT_OF_THE_PUBLISH_RUN
  version=VERSION
  git fetch origin --tags
  for pkg in uploads uploads-s3 uploads-redis uploads-nestjs; do
    git tag -a "@noctcore/$pkg@$version" "$sha" -m "@noctcore/$pkg@$version"
  done
  for pkg in uploads uploads-s3 uploads-redis uploads-nestjs; do
    git push origin "refs/tags/@noctcore/$pkg@$version"
  done
  git switch --detach "$sha"
  bun install --frozen-lockfile
  bun run release-notes release --recover
  git switch main
  ```

  The last step needs `gh auth login`. It marks the release as "Latest", so if a newer release
  already exists, set that one back to "Latest" on GitHub.
- **Everything is published but the GitHub release is missing:** run the workflow by hand from
  `main` and approve `publish`. It creates the release when the `@noctcore/uploads@<version>` tag
  exists, and does nothing when the release is already there. With a changeset pending on `main` a
  manual run does not get there: on an up to date `main` with the tags fetched, run `bun install`
  and then `bun run release-notes release --recover` (needs `gh auth login`).

## npm

Publishing uses npm trusted publishing (OIDC). There is no npm token in this repository. Each
package needs a trusted publisher on npmjs.com: repository `noctcore/uploads`, workflow
`release.yml`, environment `release`. A new package name has to exist on npm before a trusted
publisher can be added, so its first version is a placeholder publish (see
[Once, for the first publish](#once-for-the-first-publish)).

### Owner steps: bind the trusted publishers to `release`

The `release` environment exists: the owner is its required reviewer and its deployment branches are
limited to `main`. Keep it: a job that names a missing environment makes GitHub create it with no
protection.

The four trusted publishers were registered with no environment. npm's docs call the environment
optional and do not say what a connection without one accepts. The inference here is that it accepts
`release.yml` from any job, so a copy on another branch that drops `environment:` and the `main`
guard could publish. A connection cannot be edited, and one that no publish has used expires after 2
days. The four packages are one fixed group and publish together, so do each step for all four
(`npx npm@12` because `npm trust` needs a newer npm than Node 22 ships; log in with 2FA):

1. Right after the merge, delete the connection that has no environment on every package. From then
   on a publish fails until step 2 is done, which is the safe side. List the connections first:

   ```sh
   for pkg in uploads uploads-s3 uploads-redis uploads-nestjs; do
     npx npm@12 trust list "@noctcore/$pkg"
   done
   ```

   Each package has its own id. Replace each placeholder with the id that the list shows for that
   package's entry with no environment:

   ```sh
   npx npm@12 trust revoke @noctcore/uploads --id=ID_FOR_UPLOADS
   npx npm@12 trust revoke @noctcore/uploads-s3 --id=ID_FOR_UPLOADS_S3
   npx npm@12 trust revoke @noctcore/uploads-redis --id=ID_FOR_UPLOADS_REDIS
   npx npm@12 trust revoke @noctcore/uploads-nestjs --id=ID_FOR_UPLOADS_NESTJS
   ```

2. When the `publish` run is waiting for approval, and not before, add the connection bound to
   `release`, then approve the run.

   ```sh
   for pkg in uploads uploads-s3 uploads-redis uploads-nestjs; do
     npx npm@12 trust github "@noctcore/$pkg" --repo noctcore/uploads --file release.yml \
       --environment release --allow-publish
   done
   ```

A connection that expired has to be deleted before a new one is added. Keep `--allow-publish`: a
connection that allows staged publishing only refuses `changeset publish`. Afterwards
`npx npm@12 trust list` shows, for each package, repository `noctcore/uploads`, workflow
`release.yml` and environment `release`.

At that first gated publish, check that the `version` job did not run, that `publish` waited for the
approval, and that the version has provenance and a GitHub release.

## Packages that do not ship yet

A package that is not ready to release keeps `"private": true` in its `package.json`. Changesets
never publishes a private package, so a push to `main` with no changeset pending cannot publish an
empty shell. The lane that ships a package removes the flag in the same pull request as the
package's first changeset. Today all four packages are publishable: `@noctcore/uploads`,
`@noctcore/uploads-s3`, `@noctcore/uploads-redis` and `@noctcore/uploads-nestjs`.

## Checks before a release

`bun run check:package` (publint and arethetypeswrong) and `bun run release:dry-run` (build, then
`npm publish --dry-run`) show what would be published. The package ships only `dist`, `README.md`,
`LICENSE` and `package.json`.

## Owner-only steps

### Once, to set up the repository

1. The public repository `noctcore/uploads` exists and `main` holds the scaffold commit.
2. Copy the settings of `noctcore/auth`:
   - the `main` ruleset: pull request required, the required checks
     `build · lint · typecheck · package shape`, `test`, `test · windows`,
     `integration · rustfs · s3rver · clamd · redis`, `changeset status`,
     `codeql · javascript-typescript`, `dependency review` and `peers · floor`, no force push, no
     deletion;
   - Actions: "Allow GitHub Actions to create and approve pull requests" on (the Version Packages
     PR). The default workflow permissions are `write` today; every workflow sets its own
     `permissions`, so none depends on that default;
   - private vulnerability reporting, Dependabot alerts and security updates, secret scanning and
     push protection on; Discussions as on auth.
3. Create the labels the workflows and templates use (the labeler never creates one):
   `release`, `dependencies`, `ci`, `bug`, `enhancement`, `pkg: uploads`, `pkg: uploads-s3`,
   `pkg: uploads-redis`, `pkg: uploads-nestjs`, `area: testing`, `area: docs`.

### Once, for the first publish

npm only lets you register a trusted publisher on a package that exists, so each name is created
first, then the workflow publishes 0.1.0. There are four packages: `@noctcore/uploads`,
`@noctcore/uploads-s3`, `@noctcore/uploads-redis` and `@noctcore/uploads-nestjs`. Repeat steps 1 to
3 for each.

1. Create the package with a placeholder, from a clean directory outside the repository, logged in
   with 2FA (shown for `uploads`; change the name for the others):

   ```sh
   mkdir uploads-placeholder && cd uploads-placeholder
   printf '{ "name": "@noctcore/uploads", "version": "0.0.1", "description": "Placeholder; the first release is 0.1.0.", "license": "MIT", "repository": { "type": "git", "url": "git+https://github.com/noctcore/uploads.git" } }\n' > package.json
   printf '# @noctcore/uploads\n\nPlaceholder. See https://github.com/noctcore/uploads\n' > README.md
   npm publish --access public
   npm deprecate @noctcore/uploads@0.0.1 "Placeholder, use 0.1.0 or later."
   ```

2. When the first `publish` run of the package is waiting for approval (step 5), register the
   trusted publisher, either on npmjs.com (package, Settings, Trusted publisher, GitHub Actions:
   organization or user `noctcore`, repository `uploads`, workflow `release.yml`, environment
   `release`, direct `npm publish` allowed) or from the command line:

   ```sh
   npx npm@12 trust github @noctcore/uploads --repo noctcore/uploads --file release.yml \
     --environment release --allow-publish
   ```

   Then approve the run: a connection that no publish has used expires after 2 days, and an expired
   one has to be deleted before it is registered again.
3. On the package's npm settings, set publishing access to "Require two-factor authentication and
   disallow tokens", so trusted publishing is the only way in.
4. Run [the R2 probe](#the-r2-probe) against a real R2 bucket and record the result before 0.1.0.
5. Merge the first pull request that carries a changeset into `main`. The release workflow opens the
   Version Packages PR for `0.1.0`; review the changelog and merge it. After step 2 and the
   approval, the workflow publishes every package with provenance, tags each and creates the GitHub
   releases.
6. Check the result: `npm view @noctcore/uploads@0.1.0 dist.attestations` shows the provenance, and
   the npm page shows the "Built and signed on GitHub Actions" badge.

### Every release

- Merge the Version Packages PR, then approve the `publish` run waiting on the `release`
  environment. Nothing else publishes.
- Moving dist-tags needs an interactive npm login with 2FA. npm can let a trusted publisher run
  `npm dist-tag` too (the "Allow npm dist-tag" option, off by default); ours do not allow it.

## Prereleases

1. Run `bun run changeset pre enter rc` and merge the result into `main` through a PR. The Version
   Packages PR then carries `x.y.z-rc.0`, and each further round of changesets the next `rc`.
2. Merging it publishes after the usual approval, under the `rc` dist-tag. The GitHub release is
   marked as a prerelease and not as "Latest".
3. The `next` dist-tag is moved by hand, for each of the four packages:
   `npm dist-tag add @noctcore/uploads@VERSION next`.
4. To leave, run `bun run changeset pre exit` and merge that. The next Version Packages PR releases
   the stable version.

## The R2 probe

CI has no R2 or AWS credentials, so the `r2` profile's bind is proved by the owner before 0.1.0 (and
again when the profile changes). The probe runs the core's ObjectStore conformance suite and the
signed PUT cases, header by header, against a real bucket: R2 itself must refuse every tampered
upload. It is the same code CI runs against RustFS (`packages/uploads-s3/scripts/store-probe.ts`).

1. In the Cloudflare dashboard, create an empty R2 bucket for the probe only (for example
   `uploads-probe`), and an R2 API token with "Object Read & Write" on that bucket alone. Note the
   account id, the access key id and the secret access key; they replace `ACCOUNT_ID`,
   `ACCESS_KEY_ID` and `SECRET_ACCESS_KEY` below.
2. From the repository root, after `bun install` and `bun run build`:

   ```sh
   PROBE_PROFILE=r2 \
   PROBE_ENDPOINT=https://ACCOUNT_ID.r2.cloudflarestorage.com \
   PROBE_BUCKET=uploads-probe \
   PROBE_ACCESS_KEY_ID=ACCESS_KEY_ID \
   PROBE_SECRET_ACCESS_KEY=SECRET_ACCESS_KEY \
   bun run --filter @noctcore/uploads-s3 probe
   ```

3. What it proves, each by R2's own answer, with no object left behind:
   - an exact signed PUT is stored with the declared type;
   - a body longer or shorter than the signed `content-length` is refused;
   - a chunked request (no `content-length`) either is refused or stores exactly the signed bytes,
     and a chunked body that is longer, shorter or other bytes is refused, with nothing written;
   - a different `Content-Type`, or none, is refused;
   - the signed headers are accepted with their names in lowercase, and each tampered header is
     refused under both casings;
   - a body whose MD5 is not the signed `content-md5`, or a request without it, is refused;
   - a second PUT to the same URL (`if-none-match: *`), and a PUT without `if-none-match`, are
     refused;
   - a PUT with no signature at all is refused;
   - an expired URL is refused;
   - a copy pinned to a stale ETag answers `changed`, and a download URL serves the pinned type and
     disposition even when its query is tampered with.

   It also prints what `inspect()` reads from R2 (`stageExpiration`, `publicAccess`); R2 does not
   implement every bucket API, so expect `unreadable` where it does not answer, and set
   `lifecycle: 'external'` or `bucketAccess: 'private-asserted'` accordingly.
4. Record what R2 answers to the bucket reads `inspect()` makes. The probe prints
   `GetBucketVersioning: Status ...` (or `GetBucketVersioning: HTTP <status> <code>`) as its own
   line, and the `inspect` line. What R2 answered on 2026-12-02:
   - With a token that only has the bucket's "Object Read & Write" (Workers R2 Storage Bucket Item
     Read and Write): GetBucketVersioning, GetBucketLifecycleConfiguration and GetBucketAcl answer
     403, so `stageExpiration` is `unreadable` and production boot needs `lifecycle: 'external'`.
   - With the account-level "Workers R2 Storage Read" permission added to the token:
     GetBucketVersioning answers `{}` (an unversioned bucket), the lifecycle rule is read (a
     `stage/` expiration set through the Cloudflare API, such as `deleteObjectsTransition` with
     `maxAge` 86400, reads back as `Expiration.Days: 1` on `Filter.Prefix: stage/`), and the ACL
     is read, so `stageExpiration` is `present`.
   - `purgeScope` on R2 uses the unversioned delete only (the `r2` profile never calls
     GetBucketVersioning or ListObjectVersions), so the Object Read & Write token is enough. This
     path changed after the 2026-12-02 run and passed the re-run of 2026-12-03, before 0.3.0.
   - GetBucketPolicyStatus, GetPublicAccessBlock and GetBucketPolicy answer 501 with either token,
     so `publicAccess` is always `unreadable` on R2 and production boot needs
     `bucketAccess: 'private-asserted'`.
5. Paste the whole output into the release PR (or the issue tracking 0.1.0): the line
   `store probe: <n> passed, 0 failed`, every `FAIL` line if there are any, the
   `GetBucketVersioning` line and the `inspect` line.
   Any `FAIL` blocks the release of the `r2` profile, unless the case asserts more than the bind
   needs: judge a failure by what R2 stored, not by the status alone. The 2026-12-02 run
   against a real R2 bucket passed every bind check; the one early failure (an exact chunked PUT
   answered 200) was a case that asserted more than the bind, since R2 stored exactly the signed
   bytes and refused every chunked tampering. Delete the bucket and the token afterwards;
   the probe already deletes what it wrote (`store-probe-<id>/`).

The same probe runs against AWS S3 with `PROBE_PROFILE=aws`, `PROBE_REGION=<region>` and no
`PROBE_ENDPOINT` (POST policy by default; `PROBE_PRESIGN=signed-put` for the other bind). It has not
been run there yet. Run both binds against the 1.0 release candidate, and until they pass keep the
docs saying that `aws` is not proved.
