/**
 * Rewrites the workspace dev dependencies to the oldest or the newest version
 * every peer range allows, so CI can prove the ranges the packages publish.
 *
 *   bun scripts/peer-matrix.ts floor    # each peer at the lower bound of its range
 *   bun scripts/peer-matrix.ts latest   # each peer at the newest version its range allows
 *   bun scripts/peer-matrix.ts show     # the version each package actually resolves, after the install
 *
 * The script edits the package.json files of `packages/*` and `examples/*`
 * (an example that pins an exact version holds the whole workspace on that
 * version, so it moves too) and, for `latest`, deletes bun.lock (a
 * lockfile that still satisfies the range would keep the pinned dev version).
 * The job that runs it then installs without a frozen lockfile (the change is
 * thrown away with the checkout), builds and runs the unit tests. Run it in a scratch checkout, not
 * in a working tree you want to keep.
 *
 * `latest` writes the peer range itself, so bun resolves the newest release
 * that is at least `minimumReleaseAge` old: an exact pin of a version that is
 * younger than that window would fail the install.
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const WORKSPACES = ['packages', 'examples'] as const;

/** Peers that are not part of the matrix: the sibling package is tested at its workspace version. */
const SKIPPED = new Set(['@noctcore/jobs']);

/**
 * Dev dependencies that must move with a peer, because the peer's own major
 * decides which version of them works (Nest's platform and testing packages
 * share the version of `@nestjs/common`).
 */
const COMPANIONS: Record<string, readonly string[]> = {
  '@nestjs/common': ['@nestjs/platform-express', '@nestjs/testing'],
};

type Manifest = {
  peerDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

const mode = process.argv[2];

if (mode !== 'floor' && mode !== 'latest' && mode !== 'show') {
  console.error('usage: bun scripts/peer-matrix.ts <floor|latest|show>');
  process.exit(2);
}

/** The lower bound of a range such as `>=3.729.0 <4`. */
function lowerBound(name: string, range: string): string {
  const match = /^>=\s*(\d+\.\d+\.\d+)(?:\s|$)/u.exec(range);

  if (!match?.[1]) throw new Error(`${name}: cannot read a lower bound from "${range}"`);

  return match[1];
}

const manifests = WORKSPACES.flatMap((workspace) =>
  readdirSync(join(ROOT, workspace), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((dir) => {
      const file = join(ROOT, workspace, dir.name, 'package.json');

      return { file, manifest: JSON.parse(readFileSync(file, 'utf8')) as Manifest };
    }),
);

const TESTED = [
  '@aws-sdk/client-s3',
  '@aws-sdk/s3-request-presigner',
  '@aws-sdk/s3-presigned-post',
  '@nestjs/common',
  '@nestjs/core',
  'ioredis',
];

/** Prints the installed version of each tested peer as every package resolves it. */
function show(): void {
  for (const { file } of manifests) {
    const dir = file.slice(0, -'package.json'.length);

    for (const name of TESTED) {
      for (const base of [dir, ROOT]) {
        const installed = join(base, 'node_modules', name, 'package.json');

        if (!existsSync(installed)) continue;

        const { version } = JSON.parse(readFileSync(installed, 'utf8')) as { version: string };

        console.log(`${file.slice(ROOT.length, -'/package.json'.length)}: ${name}@${version}`);
        break;
      }
    }
  }
}

if (mode === 'show') {
  show();
  process.exit(0);
}

// What each tested peer should be installed as, across every package.
const wanted = new Map<string, string>();

for (const { manifest } of manifests) {
  for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
    if (SKIPPED.has(name)) continue;

    const spec = mode === 'floor' ? lowerBound(name, range) : range;

    wanted.set(name, spec);

    for (const companion of COMPANIONS[name] ?? []) wanted.set(companion, spec);
  }
}

for (const { file, manifest } of manifests) {
  for (const section of ['dependencies', 'devDependencies'] as const) {
    const deps = manifest[section];

    if (!deps) continue;

    for (const [name, spec] of wanted) {
      if (name in deps) {
        console.log(`${file.slice(ROOT.length)}: ${name} ${deps[name]} -> ${spec}`);
        deps[name] = spec;
      }
    }
  }

  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

// A lockfile that satisfies the range would pin the newest version we already had.
if (mode === 'latest') rmSync(join(ROOT, 'bun.lock'), { force: true });
