/**
 * Decides what the release workflow does on a push to main, before any job that
 * holds a write token or the `release` environment starts.
 *
 * - `changesets=true`: pending changesets exist, so the version job runs (no approval
 *   needed, nothing is published). It opens or updates the Version Packages PR, except
 *   when every pending changeset is empty: then the action opens none. npm is still
 *   asked, only to print a `::warning::` for a version it does not have: this run
 *   will not publish it. A lookup that fails here warns and does not fail the run.
 * - `unpublished=true`: no changesets are pending and at least one public package
 *   has a version npm does not know yet, so the publish job (which waits for the
 *   `release` environment) has something to do.
 * - both false: nothing to do, and nobody is asked for an approval.
 *
 * npm is asked with `npm view <name>@<version> version` (no token, no shell): exit 0
 * with the version on stdout means published, an E404 means not on npm, and anything
 * else (a network error, a registry outage, unexpected output) fails the run:
 * guessing "published" would skip a release and guessing "unpublished" would prompt
 * for an approval that does nothing. On an E404 the release tag on origin
 * (`git ls-remote --tags origin`: `<name>@<version>`) also counts as
 * published, because npm shows a trusted publish a few minutes after the job ends. The name
 * and version read from each manifest must look like a package name and a semver
 * version before they reach the command.
 *
 * With GITHUB_OUTPUT set (in the workflow) the two values are appended to it; the
 * values are always printed too, so `bun scripts/release-plan.ts` shows the plan
 * locally.
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

export interface Manifest {
  name: string;
  version: string;
  private?: boolean;
}

/** Markdown in `.changeset` that changesets never reads as a changeset. */
const NOT_CHANGESETS = [/^README\.md$/iu, /^AGENTS\.md$/u, /^CLAUDE\.md$/u, /^GEMINI\.md$/u];

function changesetFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];

  return readdirSync(dir).filter(
    (file) =>
      file.endsWith('.md') &&
      !file.startsWith('.') &&
      !NOT_CHANGESETS.some((pattern) => pattern.test(file)),
  );
}

/**
 * The changesets the Changesets action would see, so the plan and the action never
 * disagree (`readChangesetState` over `@changesets/read`): the ones in `.changeset`
 * and the ones in `.changeset/pre`, which holds what each prerelease consumed. The
 * latter do not count while `pre.json` says `pre`; after `changeset pre exit` they do.
 */
function pendingChangesets(root: string): string[] {
  const dir = join(root, '.changeset');
  const preFile = join(dir, 'pre.json');

  const inPreMode =
    existsSync(preFile) &&
    (JSON.parse(readFileSync(preFile, 'utf8')) as { mode?: unknown }).mode === 'pre';

  return [...changesetFiles(dir), ...(inPreMode ? [] : changesetFiles(join(dir, 'pre')))];
}

function publicPackages(root: string): Manifest[] {
  return readdirSync(join(root, 'packages'))
    .sort()
    .map(
      (dir) =>
        JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8')) as Manifest,
    )
    .filter((manifest) => manifest.private !== true);
}

const PACKAGE_NAME = /^@[a-z0-9-]+\/[a-z0-9-]+$/u;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
/** A package name, `@`, a version: the one argument `npm view` gets. */
const NPM_SPEC = /^@[a-z0-9-]+\/[a-z0-9-]+@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

export interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type Runner = (command: string, args: string[]) => Run;

const TIMEOUT_MS = 60_000;

function toRun(result: SpawnSyncReturns<string>): Run {
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr || String(result.error ?? ''),
  };
}

/**
 * `npm view <name>@<version> version`, the one npm call the plan makes. `npm`
 * is a .cmd shim on Windows, which only a shell can start, so the spec is
 * checked against the exact shape of a published version first: nothing in it
 * can be read by that shell.
 */
function runNpmView(args: string[]): Run {
  const [verb, spec, field, ...rest] = args;

  if (
    verb !== 'view' ||
    spec === undefined ||
    !NPM_SPEC.test(spec) ||
    field !== 'version' ||
    rest.length > 0
  )
    throw new Error(`refusing to run npm ${args.join(' ')}`);

  return toRun(
    spawnSync('npm', ['view', spec, 'version'], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
      timeout: TIMEOUT_MS,
    }),
  );
}

export const runCommand: Runner = (command, args) =>
  command === 'npm'
    ? runNpmView(args)
    : toRun(spawnSync(command, args, { encoding: 'utf8', timeout: TIMEOUT_MS }));

/**
 * The tag the release workflow pushes for a version of one package. The combined
 * `v<version>` tag is not used: it is created only after the per-package tags
 * exist, and it could hide a package that was never part of that release.
 */
export function releaseTag({ name, version }: Manifest): string {
  return `${name}@${version}`;
}

/** Parses `git ls-remote --tags` output into tag names (peeled `^{}` lines folded in). */
export function parseTags(output: string): Set<string> {
  const tags = new Set<string>();

  for (const line of output.split('\n')) {
    const ref = line.split('\t')[1]?.trim();

    if (ref?.startsWith('refs/tags/'))
      tags.add(ref.slice('refs/tags/'.length).replace(/\^\{\}$/u, ''));
  }

  return tags;
}

/**
 * Whether a version counts as published. npm answering is the proof; when npm says
 * E404 the release tag on origin is the second proof, because npm shows a trusted
 * publish a few minutes after the job ends while the tag is pushed only after a
 * successful publish. `remoteTags` is called only when npm says E404.
 */
export function isPublished(
  manifest: Manifest,
  run: Runner,
  remoteTags: () => Set<string>,
  log: (line: string) => void = console.log,
): boolean {
  const { name, version } = manifest;

  if (!PACKAGE_NAME.test(name) || !SEMVER.test(version))
    throw new Error(`unexpected package name or version: ${name}@${version}`);

  const result = run('npm', ['view', `${name}@${version}`, 'version']);

  if (result.status === 0) {
    if (result.stdout.trim() === version) return true;

    throw new Error(`npm view returned "${result.stdout.trim()}" for ${name}@${version}`);
  }

  if (!result.stderr.includes('E404'))
    throw new Error(`npm view failed for ${name}@${version}: ${result.stderr}`);

  const tag = releaseTag(manifest);

  if (!remoteTags().has(tag)) return false;

  log(`npm does not show ${name}@${version} yet, but the tag ${tag} exists: counted as published`);

  return true;
}

function fetchRemoteTags(run: Runner): () => Set<string> {
  let cached: Set<string> | undefined;

  return () => {
    if (cached) return cached;

    const result = run('git', ['ls-remote', '--tags', 'origin']);

    if (result.status !== 0) throw new Error(`git ls-remote failed: ${result.stderr}`);

    cached = parseTags(result.stdout);

    return cached;
  };
}

export interface Plan {
  changesets: boolean;
  unpublished: boolean;
}

function unpublishedVersions(root: string, run: Runner, log: (line: string) => void): Manifest[] {
  const remoteTags = fetchRemoteTags(run);

  return publicPackages(root).filter((manifest) => !isPublished(manifest, run, remoteTags, log));
}

/**
 * A run that takes the version path publishes nothing, so a version left over from
 * a publish that did not finish would otherwise go unnoticed.
 */
function warnLeftBehind(root: string, run: Runner, log: (line: string) => void): void {
  try {
    for (const { name, version } of unpublishedVersions(root, run, log))
      log(
        `::warning::${name}@${version} is not on npm and this run will not publish it, ` +
          'because changesets are pending. Re-run the original run that should have published ' +
          'it, from the Actions page (see RELEASING.md).',
      );
  } catch (error) {
    const reason = String(error).replace(/\s+/gu, ' ');

    log(`::warning::could not check npm for versions this run leaves unpublished: ${reason}`);
  }
}

/** Reads the tree at `root` and says which path a push to main takes. */
export function planRelease(
  root: string,
  run: Runner,
  log: (line: string) => void = console.log,
): Plan {
  if (pendingChangesets(root).length > 0) {
    warnLeftBehind(root, run, log);

    return { changesets: true, unpublished: false };
  }

  const waiting = unpublishedVersions(root, run, log);

  for (const { name, version } of waiting) log(`not on npm yet: ${name}@${version}`);

  return { changesets: false, unpublished: waiting.length > 0 };
}

function main(): void {
  const { changesets, unpublished } = planRelease(ROOT, runCommand);
  const lines = [`changesets=${changesets}`, `unpublished=${unpublished}`];

  console.log(lines.join('\n'));

  const output = process.env['GITHUB_OUTPUT'];

  if (output) appendFileSync(output, `${lines.join('\n')}\n`);
}

if (import.meta.main) main();
