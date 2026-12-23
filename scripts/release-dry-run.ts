/**
 * The release workflow's publish step, in dry-run form.
 *
 * For checking a release locally. The release workflow publishes for real with
 * `bun run release`; this builds, then asks npm what each public package would
 * publish, without contacting the registry for a write.
 *
 * It prints no "New tag:" lines, so it creates no tags and no GitHub releases.
 *
 *   bun run release:dry-run
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PACKAGES = join(ROOT, 'packages');

/** Stops the dry run, naming what failed, unless the command exited 0. */
function expectSuccess(result: SpawnSyncReturns<Buffer>, what: string, cwd: string): void {
  if (result.status === 0) return;

  console.error(`${what} failed in ${cwd}`);
  process.exit(result.status ?? 1);
}

/**
 * `npm publish --dry-run`, its arguments written once and apart from the
 * program. On Windows `npm` is a .cmd shim that only a shell can start; the
 * arguments are fixed, so the shell reads nothing a person or a package chose.
 */
function publishDryRun(cwd: string): SpawnSyncReturns<Buffer> {
  return spawnSync('npm', ['publish', '--dry-run', '--provenance=false', '--access', 'public'], {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
}

expectSuccess(
  spawnSync(process.execPath, ['run', 'build'], { cwd: ROOT, stdio: 'inherit' }),
  `${process.execPath} run build`,
  ROOT,
);

for (const dir of readdirSync(PACKAGES).sort()) {
  const cwd = join(PACKAGES, dir);

  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    private?: boolean;
  };

  if (manifest.private === true) continue;

  console.log(`\n=== ${manifest.name}@${manifest.version} (dry run)`);
  expectSuccess(publishDryRun(cwd), 'npm publish --dry-run', cwd);
}
