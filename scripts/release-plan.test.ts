import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isPublished,
  parseTags,
  planRelease,
  releaseTag,
  runCommand,
  type Manifest,
  type Runner,
} from './release-plan.js';

const manifest: Manifest = { name: '@noctcore/uploads-nestjs', version: '0.4.0' };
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
    const tags = new Set(['@noctcore/uploads-nestjs@0.4.0']);

    expect(
      isPublished(
        manifest,
        runner(notFound),
        () => tags,
        (line) => lines.push(line),
      ),
    ).toBe(true);

    expect(lines[0]).toContain('tag @noctcore/uploads-nestjs@0.4.0 exists');
  });

  test('E404 with only the combined v tag is still unpublished', () => {
    expect(isPublished(manifest, runner(notFound), () => new Set(['v0.4.0']), quiet)).toBe(false);
  });

  test('E404 with no tag for this version is unpublished', () => {
    const tags = new Set(['@noctcore/uploads-nestjs@0.3.0', 'v0.3.0']);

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
    expect(releaseTag(manifest)).toBe('@noctcore/uploads-nestjs@0.4.0');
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

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A repository with the given files, the changesets README among them. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'release-plan-'));

  roots.push(root);

  for (const [path, content] of Object.entries({ '.changeset/README.md': '#', ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  return root;
}

function packageJson(name: string, extra: object = {}): string {
  return JSON.stringify({ name, version: '0.4.0', ...extra });
}

const published = { 'packages/uploads/package.json': packageJson('@noctcore/uploads') };

describe('the plan for a tree', () => {
  /** npm knows the listed package names at 0.4.0, and origin has no tags. */
  function registry(...names: string[]): Runner {
    return (command, args) => {
      if (command === 'git') return { status: 0, stdout: '', stderr: '' };

      return names.some((name) => args[1] === `${name}@0.4.0`)
        ? { status: 0, stdout: '0.4.0\n', stderr: '' }
        : notFound;
    };
  }

  const noCommand: Runner = () => {
    throw new Error('no command may run');
  };

  test('a pending changeset opens the version PR without asking npm', () => {
    const root = tree({ ...published, '.changeset/some-change.md': '---\n---\n' });

    expect(planRelease(root, noCommand, quiet)).toEqual({ changesets: true, unpublished: false });
  });

  test('no changesets and a version npm does not have is a publish', () => {
    const lines: string[] = [];
    const plan = planRelease(tree(published), registry(), (line) => lines.push(line));

    expect(plan).toEqual({ changesets: false, unpublished: true });
    expect(lines).toEqual(['not on npm yet: @noctcore/uploads@0.4.0']);
  });

  test('no changesets and every version on npm is nothing to do', () => {
    const plan = planRelease(tree(published), registry('@noctcore/uploads'), quiet);

    expect(plan).toEqual({ changesets: false, unpublished: false });
  });

  test('a private package is never a reason to publish', () => {
    const root = tree({
      ...published,
      'packages/shell/package.json': packageJson('@noctcore/uploads-shell', { private: true }),
    });

    const plan = planRelease(root, registry('@noctcore/uploads'), quiet);

    expect(plan).toEqual({ changesets: false, unpublished: false });
  });

  test('in prerelease mode a released changeset is not pending', () => {
    const root = tree({
      ...published,
      '.changeset/pre.json': '{"mode":"pre"}',
      '.changeset/pre/released.md': '---\n---\n',
    });

    const plan = planRelease(root, registry(), quiet);

    expect(plan).toEqual({ changesets: false, unpublished: true });
  });

  test('after pre exit the released changesets are pending again', () => {
    const root = tree({
      ...published,
      '.changeset/pre.json': '{"mode":"exit"}',
      '.changeset/pre/released.md': '---\n---\n',
    });

    expect(planRelease(root, noCommand, quiet)).toEqual({ changesets: true, unpublished: false });
  });

  test('README.md and the agent instruction files are never pending', () => {
    const files = ['README.md', 'readme.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.hidden.md'];

    const root = tree({
      ...published,
      ...Object.fromEntries(files.map((file) => [`.changeset/${file}`, '#'])),
    });

    const plan = planRelease(root, registry('@noctcore/uploads'), quiet);

    expect(plan).toEqual({ changesets: false, unpublished: false });
  });

  test('without pre.json a changeset left in pre/ is pending', () => {
    const root = tree({ ...published, '.changeset/pre/left.md': '---\n---\n' });

    expect(planRelease(root, noCommand, quiet)).toEqual({ changesets: true, unpublished: false });
  });
});

describe('the script as release.yml runs it', () => {
  const SCRIPT = fileURLToPath(new URL('release-plan.ts', import.meta.url));
  const WORKFLOW = fileURLToPath(new URL('../.github/workflows/release.yml', import.meta.url));
  const SLOW = 60_000;

  /** A tree holding a copy of the script, so the copy reads that tree. */
  function checkout(files: Record<string, string>): string {
    const root = tree(files);

    mkdirSync(join(root, 'scripts'), { recursive: true });
    copyFileSync(SCRIPT, join(root, 'scripts', 'release-plan.ts'));
    writeFileSync(join(root, 'npmrc'), '');

    return root;
  }

  /** `origin` as a local repository without tags. */
  function addOrigin(root: string): void {
    for (const args of [
      ['init', '--quiet'],
      ['init', '--quiet', '--bare', 'origin.git'],
      ['remote', 'add', 'origin', join(root, 'origin.git')],
    ])
      expect(spawnSync('git', args, { cwd: root }).status).toBe(0);
  }

  /** Runs the copy, with npm pointed at a local registry that answers `status`. */
  async function execute(
    root: string,
    status: number,
  ): Promise<{ code: number; output: string; stderr: string }> {
    const server = Bun.serve({ port: 0, fetch: () => new Response('{}', { status }) });
    const output = join(root, 'github-output');

    writeFileSync(output, '');

    try {
      const child = Bun.spawn([process.execPath, join(root, 'scripts', 'release-plan.ts')], {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          npm_config_registry: server.url.href,
          npm_config_userconfig: join(root, 'npmrc'),
          npm_config_cache: join(root, 'npm-cache'),
          npm_config_fetch_retries: '0',
        },
        stdout: 'ignore',
        stderr: 'pipe',
      });

      const stderr = await new Response(child.stderr).text();

      return { code: await child.exited, output: readFileSync(output, 'utf8'), stderr };
    } finally {
      await server.stop(true);
    }
  }

  function names(text: string, pattern: RegExp): string[] {
    return [...new Set([...text.matchAll(pattern)].map((match) => match[1] ?? ''))].sort();
  }

  test(
    'writes to GITHUB_OUTPUT the two keys release.yml reads',
    async () => {
      const root = checkout({ ...published, '.changeset/some-change.md': '---\n---\n' });
      const run = await execute(root, 404);
      const workflow = readFileSync(WORKFLOW, 'utf8');
      const written = names(run.output, /^(\w+)=/gmu);

      expect(run.output).toBe('changesets=true\nunpublished=false\n');
      expect(workflow).toContain('id: plan\n        run: bun scripts/release-plan.ts');
      expect(names(workflow, /steps\.plan\.outputs\.(\w+)/gu)).toEqual(written);
      expect(names(workflow, /needs\.plan\.outputs\.(\w+)/gu)).toEqual(written);
    },
    SLOW,
  );

  test(
    'reports a version neither npm nor origin knows',
    async () => {
      const root = checkout(published);

      addOrigin(root);

      const run = await execute(root, 404);

      expect(run.code).toBe(0);
      expect(run.output).toBe('changesets=false\nunpublished=true\n');
    },
    SLOW,
  );

  test(
    'exits non-zero and writes nothing when the npm lookup fails',
    async () => {
      const root = checkout(published);

      addOrigin(root);

      const run = await execute(root, 500);

      expect(run.stderr).toContain('npm view failed');
      expect(run.code).not.toBe(0);
      expect(run.output).toBe('');
    },
    SLOW,
  );

  test(
    'exits non-zero and writes nothing when git ls-remote fails',
    async () => {
      // No repository, so there is no origin to list.
      const run = await execute(checkout(published), 404);

      expect(run.stderr).toContain('git ls-remote failed');
      expect(run.code).not.toBe(0);
      expect(run.output).toBe('');
    },
    SLOW,
  );
});
