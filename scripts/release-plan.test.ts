import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  isPublished,
  parseTags,
  releasePlan,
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

describe('the plan for a tree', () => {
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

    expect(releasePlan(root, noCommand, quiet)).toEqual({ changesets: true, unpublished: false });
  });

  test('no changesets and a version npm does not have is a publish', () => {
    const lines: string[] = [];
    const plan = releasePlan(tree(published), registry(), (line) => lines.push(line));

    expect(plan).toEqual({ changesets: false, unpublished: true });
    expect(lines).toEqual(['not on npm yet: @noctcore/uploads@0.4.0']);
  });

  test('no changesets and every version on npm is nothing to do', () => {
    const plan = releasePlan(tree(published), registry('@noctcore/uploads'), quiet);

    expect(plan).toEqual({ changesets: false, unpublished: false });
  });

  test('a private package is never a reason to publish', () => {
    const root = tree({
      ...published,
      'packages/shell/package.json': packageJson('@noctcore/uploads-shell', { private: true }),
    });

    const plan = releasePlan(root, registry('@noctcore/uploads'), quiet);

    expect(plan).toEqual({ changesets: false, unpublished: false });
  });

  test('in prerelease mode a released changeset is not pending', () => {
    const root = tree({
      ...published,
      '.changeset/pre.json': '{"mode":"pre"}',
      '.changeset/pre/released.md': '---\n---\n',
    });

    const plan = releasePlan(root, registry(), quiet);

    expect(plan).toEqual({ changesets: false, unpublished: true });
  });

  test('after pre exit the released changesets are pending again', () => {
    const root = tree({
      ...published,
      '.changeset/pre.json': '{"mode":"exit"}',
      '.changeset/pre/released.md': '---\n---\n',
    });

    expect(releasePlan(root, noCommand, quiet)).toEqual({ changesets: true, unpublished: false });
  });
});
