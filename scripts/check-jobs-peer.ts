/**
 * Fails when the newest stable `@noctcore/jobs` on the npm registry falls
 * outside the `@noctcore/jobs` peer range of `@noctcore/uploads-nestjs`, so a
 * jobs release (1.0 above all) cannot leave the Nest package refusing the
 * version everyone installs. A release candidate on the `rc` dist-tag is
 * reported as a warning: it is outside `<1` by design and needs the range
 * widened before the Nest package can be used with it.
 *
 * The range check understands only the shape these peers use, `>=X.Y.Z <N`
 * (or `<X.Y.Z`), and refuses any other shape, so a changed range cannot pass
 * by being misread. A prerelease never satisfies a range, as with npm.
 *
 *   bun scripts/check-jobs-peer.ts
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PACKAGE = '@noctcore/jobs';
const MANIFEST = fileURLToPath(new URL('../packages/uploads-nestjs/package.json', import.meta.url));
const REGISTRY = 'https://registry.npmjs.org';

type Triple = readonly [number, number, number];

function parseVersion(text: string): Triple | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(text);

  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function compare(a: Triple, b: Triple): number {
  for (const index of [0, 1, 2] as const) {
    const diff = a[index] - b[index];

    if (diff !== 0) return diff;
  }

  return 0;
}

/** True when a stable `version` is inside `>=X.Y.Z <bound`. */
function satisfies(version: string, range: string): boolean {
  const match = /^>=\s*(\d+\.\d+\.\d+)\s+<\s*(\d+(?:\.\d+(?:\.\d+)?)?)$/u.exec(range);
  const lower = match?.[1] ? parseVersion(match[1]) : undefined;
  const [upperMajor = '', upperMinor = '0', upperPatch = '0'] = (match?.[2] ?? '').split('.');
  const upper = parseVersion(`${upperMajor}.${upperMinor}.${upperPatch}`);

  if (!lower || !upper) throw new Error(`cannot read the peer range "${range}"`);

  const parsed = parseVersion(version);

  return parsed !== undefined && compare(parsed, lower) >= 0 && compare(parsed, upper) < 0;
}

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as {
  peerDependencies?: Record<string, string>;
};

const range = manifest.peerDependencies?.[PACKAGE];

if (!range) throw new Error(`${MANIFEST}: no ${PACKAGE} peer range to check`);

const response = await fetch(`${REGISTRY}/-/package/${encodeURIComponent(PACKAGE)}/dist-tags`, {
  signal: AbortSignal.timeout(20_000),
});

if (!response.ok) throw new Error(`registry answered ${response.status} for the ${PACKAGE} tags`);

const tags = (await response.json()) as Partial<Record<string, string>>;
const { latest, rc } = tags;

if (!latest) throw new Error(`${PACKAGE} has no latest dist-tag`);

if (rc && !satisfies(rc, range))
  console.warn(`::warning::${PACKAGE}@${rc} (rc) is outside the peer range "${range}"`);

if (!satisfies(latest, range)) {
  console.error(
    `${PACKAGE}@${latest} (latest) is outside the @noctcore/uploads-nestjs peer range "${range}": ` +
      'widen peerDependencies in packages/uploads-nestjs/package.json and add a changeset.',
  );

  process.exit(1);
}

console.log(`${PACKAGE}@${latest} satisfies "${range}"`);
