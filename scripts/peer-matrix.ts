/**
 * Rewrites the workspace dev dependencies to the oldest or the newest version
 * every peer range allows, so CI can prove the ranges the packages publish.
 *
 *   bun scripts/peer-matrix.ts floor    # each peer at the lower bound of its range
 *   bun scripts/peer-matrix.ts latest   # each peer at the newest version its range allows
 *
 * The script edits package.json files and, for `latest`, deletes bun.lock (a
 * lockfile that still satisfies the range would keep the pinned dev version).
 * The job that runs it then installs without a frozen lockfile (the change is
 * thrown away with the checkout), builds and runs the unit tests. Run it in a scratch checkout, not
 * in a working tree you want to keep.
 *
 * `latest` writes the peer range itself, so bun resolves the newest release
 * that is at least `minimumReleaseAge` old: an exact pin of a version that is
 * younger than that window would fail the install.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGES = fileURLToPath(new URL('../packages/', import.meta.url));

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

if (mode !== 'floor' && mode !== 'latest') {
  console.error('usage: bun scripts/peer-matrix.ts <floor|latest>');
  process.exit(2);
}

/** The lower bound of a range such as `>=3.729.0 <4`. */
function lowerBound(name: string, range: string): string {
  const match = /^>=\s*(\d+\.\d+\.\d+)(?:\s|$)/u.exec(range);

  if (!match?.[1]) throw new Error(`${name}: cannot read a lower bound from "${range}"`);

  return match[1];
}

const dirs = readdirSync(PACKAGES, { withFileTypes: true }).filter((entry) => entry.isDirectory());

const manifests = dirs.map((dir) => {
  const file = join(PACKAGES, dir.name, 'package.json');

  return { file, manifest: JSON.parse(readFileSync(file, 'utf8')) as Manifest };
});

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
        console.log(`${file.slice(PACKAGES.length)}: ${name} ${deps[name]} -> ${spec}`);
        deps[name] = spec;
      }
    }
  }

  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

// A lockfile that satisfies the range would pin the newest version we already had.
if (mode === 'latest')
  rmSync(fileURLToPath(new URL('../bun.lock', import.meta.url)), { force: true });
