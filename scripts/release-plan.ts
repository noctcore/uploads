/**
 * Decides what the release workflow does on a push to main, before any job that
 * holds a write token or the `release` environment starts.
 *
 * - `changesets=true`: pending changesets exist, so the Version Packages PR is
 *   opened or updated (no approval needed, nothing is published). In prerelease
 *   mode the ones already released into `.changeset/pre/` do not count; after
 *   `changeset pre exit` they do, because the next version run releases them.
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

/** Markdown files changesets never reads as a changeset (`@changesets/read`). */
const IGNORED = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);

function isChangeset(file: string): boolean {
  if (file.startsWith('.') || !file.endsWith('.md')) return false;

  return !IGNORED.has(file) && !/^readme\.md$/iu.test(file);
}

function changesetFiles(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter(isChangeset) : [];
}

/** Whether `changeset pre enter` is in force (and `changeset pre exit` has not run). */
function inPrereleaseMode(dir: string): boolean {
  const state = join(dir, 'pre.json');

  if (!existsSync(state)) return false;

  return (JSON.parse(readFileSync(state, 'utf8')) as { mode?: string }).mode === 'pre';
}

/**
 * What the next version run would consume, by the rule of the Changesets action:
 * `.changeset/*.md`, and also `.changeset/pre/*.md` unless in prerelease mode.
 */
function pendingChangesets(root: string): string[] {
  const dir = join(root, '.changeset');
  const added = changesetFiles(dir);

  return inPrereleaseMode(dir) ? added : [...added, ...changesetFiles(join(dir, 'pre'))];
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

/** The plan for the tree at `root`. npm and origin are asked only with no changesets pending. */
export function planRelease(
  root: string,
  run: Runner,
  log: (line: string) => void = console.log,
): Plan {
  if (pendingChangesets(root).length > 0) return { changesets: true, unpublished: false };

  const remoteTags = fetchRemoteTags(run);
  let unpublished = false;

  for (const manifest of publicPackages(root)) {
    if (isPublished(manifest, run, remoteTags, log)) continue;

    unpublished = true;
    log(`not on npm yet: ${manifest.name}@${manifest.version}`);
  }

  return { changesets: false, unpublished };
}

function main(): void {
  const { changesets, unpublished } = planRelease(ROOT, runCommand);
  const lines = [`changesets=${changesets}`, `unpublished=${unpublished}`];

  console.log(lines.join('\n'));

  const output = process.env['GITHUB_OUTPUT'];

  if (output) appendFileSync(output, `${lines.join('\n')}\n`);
}

if (import.meta.main) main();
