// Local disk store: path traversal attacks against the one store that maps
// keys onto a filesystem.
//
// Stopped by: stores/local-disk-store.ts (segment grammar, containment check
//   under the real root, lstat on every component, O_NOFOLLOW).
// Learn: The attack table, U5 (/uploads/learn/attacks/#u5)
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { localDiskStore, UploadsUsageError, type LocalDiskStore } from '../../src';

let root: string;
let outside: string;
let store: LocalDiskStore;

const put = (key: string, text = 'payload') =>
  store.putStream(key, Readable.from([Buffer.from(text)]), {
    length: text.length,
    contentType: 'text/plain',
  });

function trySymlink(target: string, path: string, type: 'dir' | 'file'): boolean {
  try {
    symlinkSync(target, path, type);

    return true;
  } catch {
    // Windows without the symlink privilege: the case cannot be set up.
    return false;
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uploads-disk-'));
  outside = mkdtempSync(join(tmpdir(), 'uploads-outside-'));
  store = localDiskStore({ root });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const HOSTILE = [
  '../escape.txt',
  'a/../../escape.txt',
  'a/..',
  './a',
  '/etc/passwd',
  '/tmp/x',
  'C:\\Windows\\win.ini',
  'C:/Windows/win.ini',
  'a\\..\\..\\escape.txt',
  '..\\escape.txt',
  'a/b\u0000.txt',
  'a\u0000/../../x',
  'a//b',
  'a/',
  '',
  '.hidden',
  'a/.git/config',
  'a/b c',
  `a/${'x'.repeat(200)}`,
];

describe('local disk store refuses hostile keys', () => {
  for (const key of HOSTILE) {
    it(`refuses ${JSON.stringify(key)} on write, read, copy and delete`, async () => {
      await expect(put(key)).rejects.toThrow(UploadsUsageError);
      await expect(store.head(key)).rejects.toThrow(UploadsUsageError);
      await expect(store.readRange(key, 4, '"x"')).rejects.toThrow(UploadsUsageError);
      await expect(store.delete(key)).rejects.toThrow(UploadsUsageError);

      await put('ok/source.txt');

      const head = await store.head('ok/source.txt');

      await expect(
        store.copy('ok/source.txt', key, { ifMatch: head?.etag ?? '', contentType: 'text/plain' }),
      ).rejects.toThrow(UploadsUsageError);
    });
  }

  it('wrote nothing outside the root', async () => {
    for (const key of HOSTILE) await put(key).catch(() => undefined);

    expect(existsSync(join(root, '..', 'escape.txt'))).toBe(false);
    expect(existsSync(join(outside, 'escape.txt'))).toBe(false);
  });
});

describe('local disk store never follows a symlink', () => {
  it('refuses to write through a symlinked directory planted in the root', async () => {
    await put('stage/first.txt');

    if (!trySymlink(outside, join(root, 'objects', 'stage', 'link'), 'dir')) return;

    await expect(put('stage/link/escape.txt')).rejects.toThrow(/symbolic link/u);
    expect(existsSync(join(outside, 'escape.txt'))).toBe(false);
  });

  it('refuses to read or delete through a symlinked file', async () => {
    writeFileSync(join(outside, 'secret.txt'), 'top secret');
    mkdirSync(join(root, 'objects', 'a'), { recursive: true });

    if (!trySymlink(join(outside, 'secret.txt'), join(root, 'objects', 'a', 'secret.txt'), 'file'))
      return;

    await expect(store.head('a/secret.txt')).rejects.toThrow(/symbolic link/u);
    await expect(store.delete('a/secret.txt')).rejects.toThrow(/symbolic link/u);
    expect(existsSync(join(outside, 'secret.txt'))).toBe(true);
  });

  it('does not list through a symlinked directory', async () => {
    writeFileSync(join(outside, 'leak.txt'), 'x');
    mkdirSync(join(root, 'objects', 'p'), { recursive: true });

    if (!trySymlink(outside, join(root, 'objects', 'p', 'link'), 'dir')) return;

    expect((await store.list('p/', 10)).objects).toEqual([]);
    expect(await store.deletePrefix('p/')).toBe(0);
    expect(existsSync(join(outside, 'leak.txt'))).toBe(true);
  });

  it('refuses when the objects directory itself was replaced by a symlink', async () => {
    await put('x/y.txt');
    rmSync(join(root, 'objects'), { recursive: true });

    if (!trySymlink(outside, join(root, 'objects'), 'dir')) return;

    await expect(put('x/z.txt')).rejects.toThrow(/plain directory/u);
  });
});

describe('local disk store contract details', () => {
  it('refuses a relative root and cannot presign or sign downloads', async () => {
    expect(() => localDiskStore({ root: 'relative/dir' })).toThrow(UploadsUsageError);
    await expect(store.presign()).rejects.toThrow(/proxied/u);
    await expect(store.downloadUrl()).rejects.toThrow(/openDownload/u);
  });
});
