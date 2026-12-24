import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, test } from 'bun:test';

import {
  isPublished,
  type Manifest,
  parseTags,
  planRelease,
  releaseTag,
  runCommand,
  type Runner,
} from './release-plan.js';

const manifest: Manifest = { name: '@noctcore/uploads-s3', version: '0.4.0' };
const notFound = { status: 1, stdout: '', stderr: 'npm error code E404' };

function runner(result: { status: number | null; stdout: string; stderr: string }): Runner {
  return () => result;
}

const quiet = (): void => {};

describe('release plan', () => {
  test('npm showing the version counts as published without asking git', () => {
    const run = runner({ status: 0, stdout: '0.4.0\n', stderr: '' });

    expect(
      isPublished(manifest, run, () => {
        throw new Error('git must not be asked');
      }),
    ).toBe(true);
  });

  test('exit 0 with other output is an error, not a publish', () => {
    const run = runner({ status: 0, stdout: '0.3.0\n', stderr: '' });

    expect(() => isPublished(manifest, run, () => new Set())).toThrow('returned');
  });

  test('E404 with the per-package tag counts as published and prints a note', () => {
    const lines: string[] = [];
    const tags = new Set(['@noctcore/uploads-s3@0.4.0']);

    expect(
      isPublished(
        manifest,
        runner(notFound),
        () => tags,
        (line) => lines.push(line),
      ),
    ).toBe(true);

    expect(lines[0]).toContain('tag @noctcore/uploads-s3@0.4.0 exists');
  });

  test('E404 with only the combined v tag is still unpublished', () => {
    expect(isPublished(manifest, runner(notFound), () => new Set(['v0.4.0']), quiet)).toBe(false);
  });

  test('E404 with no tag for this version is unpublished', () => {
    const tags = new Set(['@noctcore/uploads-s3@0.3.0', 'v0.3.0']);

    expect(isPublished(manifest, runner(notFound), () => tags, quiet)).toBe(false);
  });

  test('other npm failures fail the run', () => {
    const run = runner({ status: 1, stdout: '', stderr: 'npm error code ENOTFOUND' });

    expect(() => isPublished(manifest, run, () => new Set())).toThrow('npm view failed');
  });

  test('a hostile name or version never reaches a command', () => {
    const run: Runner = () => {
      throw new Error('no command may run');
    };

    const none = (): Set<string> => new Set();

    expect(() => isPublished({ name: '@a/b; rm -rf', version: '1.0.0' }, run, none)).toThrow(
      'unexpected package name',
    );

    expect(() => isPublished({ name: '@a/b', version: '1.0.0 && x' }, run, none)).toThrow(
      'unexpected package name',
    );
  });

  test('parseTags reads ls-remote output and folds peeled lines', () => {
    const output = [
      'abc\trefs/tags/v0.4.0',
      'def\trefs/tags/@noctcore/uploads@0.4.0',
      'def\trefs/tags/@noctcore/uploads@0.4.0^{}',
      'ghi\trefs/heads/main',
    ].join('\n');

    expect([...parseTags(output)].sort()).toEqual(['@noctcore/uploads@0.4.0', 'v0.4.0']);
  });

  test('the release tag is the per-package shape the workflow pushes', () => {
    expect(releaseTag(manifest)).toBe('@noctcore/uploads-s3@0.4.0');
  });
});

describe('runCommand', () => {
  const refused: readonly (readonly [string, string[]])[] = [
    ['a spec with a shell word in it', ['view', '@noctcore/uploads@1.0.0 & calc', 'version']],
    ['a spec that is not a package version', ['view', 'left-pad', 'version']],
    ['another npm command', ['publish', '@noctcore/uploads@1.0.0', 'version']],
    ['an extra argument', ['view', '@noctcore/uploads@1.0.0', 'version', '--json']],
    ['another field', ['view', '@noctcore/uploads@1.0.0', 'scripts']],
  ];

  for (const [what, args] of refused)
    test(`refuses npm with ${what}`, () => {
      expect(() => runCommand('npm', args)).toThrow(/refusing to run npm/u);
    });
});

const trees: string[] = [];

afterEach(() => {
  for (const tree of trees.splice(0)) rmSync(tree, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'release-plan-'));

  trees.push(dir);

  return dir;
}

/** A repo with the given files under `.changeset` and package manifests. */
function tree(changesets: string[], manifests: Manifest[], preMode?: 'pre' | 'exit'): string {
  const root = scratch();

  mkdirSync(join(root, '.changeset'));
  mkdirSync(join(root, 'packages'));

  for (const file of ['README.md', 'config.json', ...changesets]) {
    mkdirSync(dirname(join(root, '.changeset', file)), { recursive: true });
    writeFileSync(join(root, '.changeset', file), '');
  }

  if (preMode)
    writeFileSync(join(root, '.changeset', 'pre.json'), JSON.stringify({ mode: preMode }));

  manifests.forEach((entry, index) => {
    mkdirSync(join(root, 'packages', `p${index}`));
    writeFileSync(join(root, 'packages', `p${index}`, 'package.json'), JSON.stringify(entry));
  });

  return root;
}

const core: Manifest = { name: '@noctcore/uploads', version: '0.4.0' };
const s3: Manifest = { name: '@noctcore/uploads-s3', version: '0.4.0' };

describe('planRelease', () => {
  /** npm has exactly the specs in `onNpm`; origin has no tags. Calls are recorded. */
  function registry(onNpm: string[]): { run: Runner; calls: string[] } {
    const calls: string[] = [];

    const run: Runner = (command, args) => {
      calls.push([command, ...args].join(' '));

      if (command === 'git') return { status: 0, stdout: '', stderr: '' };

      const spec = args[1] ?? '';

      return onNpm.includes(spec)
        ? { status: 0, stdout: `${spec.slice(spec.lastIndexOf('@') + 1)}\n`, stderr: '' }
        : notFound;
    };

    return { run, calls };
  }

  test('pending changesets take the Version Packages path, silently when npm has all', () => {
    const { run } = registry(['@noctcore/uploads@0.4.0']);
    const lines: string[] = [];
    const root = tree(['quiet-owls-sing.md'], [core]);
    const plan = planRelease(root, run, (line) => lines.push(line));

    expect(plan).toEqual({ changesets: true, unpublished: false });
    expect(lines).toEqual([]);
  });

  test('pending changesets with a version npm lacks warn, with the same outputs', () => {
    const { run } = registry(['@noctcore/uploads@0.4.0']);
    const lines: string[] = [];
    const root = tree(['quiet-owls-sing.md'], [core, s3]);
    const plan = planRelease(root, run, (line) => lines.push(line));

    expect(plan).toEqual({ changesets: true, unpublished: false });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith('::warning::@noctcore/uploads-s3@0.4.0 is not on npm');
    expect(lines[0]).toContain('Re-run the original run');
  });

  test('a failing lookup on the version path warns and does not fail the plan', () => {
    const run = runner({ status: 1, stdout: '', stderr: 'npm error\ncode ENOTFOUND' });
    const lines: string[] = [];
    const root = tree(['quiet-owls-sing.md'], [core]);
    const plan = planRelease(root, run, (line) => lines.push(line));

    expect(plan).toEqual({ changesets: true, unpublished: false });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith('::warning::could not check npm');
    expect(lines[0]).not.toContain('\n');
  });

  test('no changesets and one version npm does not have is unpublished', () => {
    const { run } = registry(['@noctcore/uploads@0.4.0']);
    const lines: string[] = [];
    const plan = planRelease(tree([], [core, s3]), run, (line) => lines.push(line));

    expect(plan).toEqual({ changesets: false, unpublished: true });
    expect(lines).toEqual(['not on npm yet: @noctcore/uploads-s3@0.4.0']);
  });

  test('no changesets and every version on npm is nothing to do', () => {
    const { run } = registry(['@noctcore/uploads@0.4.0', '@noctcore/uploads-s3@0.4.0']);
    const plan = planRelease(tree([], [core, s3]), run, quiet);

    expect(plan).toEqual({ changesets: false, unpublished: false });
  });

  test('a private package is never asked for', () => {
    const { run, calls } = registry(['@noctcore/uploads@0.4.0']);
    const hidden: Manifest = { name: '@noctcore/internal', version: '0.0.0', private: true };

    expect(planRelease(tree([], [core, hidden]), run, quiet)).toEqual({
      changesets: false,
      unpublished: false,
    });

    expect(calls).toEqual(['npm view @noctcore/uploads@0.4.0 version']);
  });
});

describe('which files are pending changesets', () => {
  const published = runner({ status: 0, stdout: '0.4.0\n', stderr: '' });

  function pending(files: string[], preMode?: 'pre' | 'exit'): boolean {
    return planRelease(tree(files, [core], preMode), published, quiet).changesets;
  }

  for (const file of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'readme.md', '.hidden.md'])
    test(`${file} is not a changeset`, () => {
      expect(pending([file])).toBe(false);
      expect(pending([`pre/${file}`], 'exit')).toBe(false);
    });

  test('after pre exit the consumed changesets count', () => {
    expect(pending(['pre/quiet-owls-sing.md'], 'exit')).toBe(true);
  });

  test('in pre mode the consumed changesets do not count and new ones do', () => {
    expect(pending(['pre/quiet-owls-sing.md'], 'pre')).toBe(false);
    expect(pending(['pre/quiet-owls-sing.md', 'loud-cats-nap.md'], 'pre')).toBe(true);
  });

  test('a consumed changeset left without pre.json counts, as the action counts it', () => {
    expect(pending(['pre/quiet-owls-sing.md'])).toBe(true);
  });
});

/**
 * The file run as the workflow runs it: a copy in a scratch repo, with real `git`
 * against a local origin and real `npm` against a registry served from here.
 */
describe('release-plan.ts run by the workflow', () => {
  const SCRIPT = fileURLToPath(new URL('./release-plan.ts', import.meta.url));
  const WORKFLOW = fileURLToPath(new URL('../.github/workflows/release.yml', import.meta.url));
  const SLOW = 60_000;

  function repo(changesets: string[], manifests: Manifest[], origin: 'bare' | 'none'): string {
    const root = tree(changesets, manifests);

    mkdirSync(join(root, 'scripts'));
    copyFileSync(SCRIPT, join(root, 'scripts', 'release-plan.ts'));
    Bun.spawnSync(['git', 'init', '--quiet'], { cwd: root });

    if (origin === 'bare') {
      const bare = scratch();

      Bun.spawnSync(['git', 'init', '--quiet', '--bare'], { cwd: bare });
      Bun.spawnSync(['git', 'remote', 'add', 'origin', bare], { cwd: root });
    }

    return root;
  }

  /** Executes the copy; `answer` is the HTTP status the registry gives every package. */
  async function execute(
    root: string,
    answer: 200 | 404 | 500,
  ): Promise<{ status: number; written: string }> {
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        const name = decodeURIComponent(new URL(request.url).pathname.slice(1));
        const manifest = { name, version: core.version, dist: { tarball: 'x', shasum: 'x' } };

        return answer === 200
          ? Response.json({
              name,
              'dist-tags': { latest: core.version },
              versions: { [core.version]: manifest },
            })
          : Response.json({ error: 'no' }, { status: answer });
      },
    });

    const outputs = scratch();
    const output = join(outputs, 'output');

    writeFileSync(output, '');
    writeFileSync(join(outputs, 'npmrc'), `@noctcore:registry=${server.url}\n`);

    try {
      const child = Bun.spawn([process.execPath, join(root, 'scripts', 'release-plan.ts')], {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          npm_config_userconfig: join(outputs, 'npmrc'),
          npm_config_registry: server.url.href,
          npm_config_cache: join(outputs, 'cache'),
          npm_config_fetch_retries: '0',
        },
        stdout: 'ignore',
        stderr: 'ignore',
      });

      return { status: await child.exited, written: readFileSync(output, 'utf8') };
    } finally {
      await server.stop(true);
    }
  }

  test(
    'writes to GITHUB_OUTPUT exactly the keys release.yml reads',
    async () => {
      const { status, written } = await execute(repo(['a.md'], [core], 'none'), 200);

      const keys = written
        .trim()
        .split('\n')
        .map((line) => line.split('=')[0] ?? '');

      const workflow = readFileSync(WORKFLOW, 'utf8');

      const read = (pattern: RegExp): string[] =>
        [...new Set([...workflow.matchAll(pattern)].map((match) => match[1] ?? ''))].sort();

      expect(status).toBe(0);
      expect(written).toBe('changesets=true\nunpublished=false\n');
      expect(read(/needs\.plan\.outputs\.(\w+)/gu)).toEqual([...keys].sort());
      expect(read(/steps\.plan\.outputs\.(\w+)/gu)).toEqual([...keys].sort());
    },
    SLOW,
  );

  test(
    'asks npm and git and reports an unpublished version',
    async () => {
      const { status, written } = await execute(repo([], [core], 'bare'), 404);

      expect(status).toBe(0);
      expect(written).toBe('changesets=false\nunpublished=true\n');
    },
    SLOW,
  );

  test(
    'a failing git ls-remote exits non-zero and writes nothing',
    async () => {
      const { status, written } = await execute(repo([], [core], 'none'), 404);

      expect(status).not.toBe(0);
      expect(written).toBe('');
    },
    SLOW,
  );

  test(
    'a failing npm lookup exits non-zero and writes nothing',
    async () => {
      const { status, written } = await execute(repo([], [core], 'bare'), 500);

      expect(status).not.toBe(0);
      expect(written).toBe('');
    },
    SLOW,
  );
});

interface Job {
  if?: string;
  needs?: string;
  environment?: unknown;
  permissions?: unknown;
  outputs?: unknown;
  steps: { id?: string; run?: string }[];
}

/** The approval holds only while the workflow keeps this shape. */
describe('release.yml guards the approval', () => {
  const workflow = Bun.YAML.parse(
    readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'),
  ) as { permissions?: unknown; jobs: Record<string, Job> };

  const { plan, version, publish } = workflow.jobs;

  test('publish runs in the release environment', () => {
    expect(publish?.environment).toBe('release');
  });

  test('only publish holds id-token: write', () => {
    expect(workflow.permissions).toEqual({});

    const holders = Object.entries(workflow.jobs)
      .filter(([, job]) => {
        // A missing block or `write-all` would hand out the token without naming it.
        if (typeof job.permissions !== 'object' || job.permissions === null) return true;

        return 'id-token' in job.permissions;
      })
      .map(([name]) => name);

    expect(holders).toEqual(['publish']);
  });

  test('plan keeps to main, and version and publish run only on its outputs', () => {
    expect(plan?.if).toBe("github.ref == 'refs/heads/main'");
    expect(version?.needs).toBe('plan');
    expect(version?.if).toBe("needs.plan.outputs.changesets == 'true'");
    expect(publish?.needs).toBe('plan');

    expect(publish?.if).toBe(
      "needs.plan.outputs.changesets == 'false' && " +
        "(needs.plan.outputs.unpublished == 'true' || github.event_name == 'workflow_dispatch')",
    );
  });

  test('each plan output is the step output of the same name', () => {
    expect(plan?.outputs).toEqual({
      changesets: '${{ steps.plan.outputs.changesets }}',
      unpublished: '${{ steps.plan.outputs.unpublished }}',
    });
  });

  test('the plan step runs this script', () => {
    const step = plan?.steps.find((candidate) => candidate.id === 'plan');

    expect(step?.run).toBe('bun scripts/release-plan.ts');
  });
});
