// Local disk store: path traversal attacks against the one store that maps
// keys onto a filesystem.
//
// Stopped by: stores/local-disk-store.ts (segment grammar with no device names
//   or trailing dots, one flat file per key named by its SHA-256, a real path
//   check after every write and before every read and delete, O_NOFOLLOW).
// Learn: The attack table, U5 (/uploads/learn/attacks/#u5)
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { FileHandle } from 'node:fs/promises';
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

/** Where the store keeps a key: one flat file named by the key's SHA-256. */
const fileOf = (key: string) =>
  join(root, 'objects', createHash('sha256').update(key).digest('hex'));

describe('local disk store never follows a symlink', () => {
  it('keys never become directories, so a key cannot reach a planted directory', async () => {
    await put('stage/a/b/c.txt');

    expect(readdirSync(join(root, 'objects'))).toEqual([basename(fileOf('stage/a/b/c.txt'))]);
  });

  it('replaces a symlink planted under a key on write instead of following it', async () => {
    writeFileSync(join(outside, 'target.txt'), 'untouched');

    if (!trySymlink(join(outside, 'target.txt'), fileOf('a/planted.txt'), 'file')) return;

    await put('a/planted.txt', 'mine');

    expect(readFileSync(join(outside, 'target.txt'), 'utf8')).toBe('untouched');
    expect(lstatSync(fileOf('a/planted.txt')).isSymbolicLink()).toBe(false);
  });

  it('refuses to read or delete through a symlinked file', async () => {
    writeFileSync(join(outside, 'secret.txt'), 'top secret');

    if (!trySymlink(join(outside, 'secret.txt'), fileOf('a/secret.txt'), 'file')) return;

    await expect(store.head('a/secret.txt')).rejects.toThrow(/symbolic link/u);
    await expect(store.delete('a/secret.txt')).rejects.toThrow(/symbolic link/u);
    expect(existsSync(join(outside, 'secret.txt'))).toBe(true);
  });

  it('does not list or delete through a symlink', async () => {
    await put('p/real.txt');
    writeFileSync(join(outside, 'leak.txt'), 'x');

    if (!trySymlink(join(outside, 'leak.txt'), fileOf('p/link.txt'), 'file')) return;

    expect((await store.list('p/', 10)).objects.map((object) => object.key)).toEqual([
      'p/real.txt',
    ]);

    expect(await store.deletePrefix('p/')).toBe(1);
    expect(existsSync(join(outside, 'leak.txt'))).toBe(true);
  });

  it('refuses when the objects directory itself was replaced by a symlink', async () => {
    await put('x/y.txt');
    rmSync(join(root, 'objects'), { recursive: true });

    if (!trySymlink(outside, join(root, 'objects'), 'dir')) return;

    await expect(put('x/z.txt')).rejects.toThrow(/plain directory/u);
    await expect(store.head('x/y.txt')).rejects.toThrow(/plain directory/u);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe('local disk store on case-insensitive and Windows disks', () => {
  it('keeps keys that differ only in case apart on any disk', async () => {
    await put('avatars/Alice/f.png', 'alice upper');
    await put('avatars/alice/f.png', 'alice lower');

    const read = async (key: string) => {
      const head = await store.head(key);
      const bytes = await store.readRange(key, 100, head?.etag ?? '');

      return Buffer.from(bytes as Uint8Array).toString();
    };

    expect(await read('avatars/Alice/f.png')).toBe('alice upper');
    expect(await read('avatars/alice/f.png')).toBe('alice lower');
    expect(await store.deletePrefix('avatars/alice/')).toBe(1);
    expect(await read('avatars/Alice/f.png')).toBe('alice upper');
  });

  const DEVICES = [
    'CON',
    'con',
    'Prn',
    'aux',
    'NUL',
    'nul.txt',
    'COM1',
    'com9.log',
    'LPT1',
    'lpt5.x',
  ];

  for (const name of [...DEVICES, 'trailing.', 'a.b.']) {
    it(`refuses the Windows-unsafe segment ${JSON.stringify(name)}`, async () => {
      await expect(put(`a/${name}`)).rejects.toThrow(UploadsUsageError);
      await expect(put(`${name}/b`)).rejects.toThrow(UploadsUsageError);
      await expect(store.head(`a/${name}`)).rejects.toThrow(UploadsUsageError);
    });
  }

  it('still admits names that only start like a device', async () => {
    await expect(put('a/console.txt')).resolves.toHaveProperty('etag');
    await expect(put('a/com10')).resolves.toHaveProperty('etag');
    await expect(put('a/nullable')).resolves.toHaveProperty('etag');
  });
});

describe('local disk store contract details', () => {
  it('refuses a relative root and cannot presign or sign downloads', async () => {
    expect(() => localDiskStore({ root: 'relative/dir' })).toThrow(UploadsUsageError);
    await expect(store.presign()).rejects.toThrow(/proxied/u);
    await expect(store.downloadUrl()).rejects.toThrow(/openDownload/u);
  });
});

describe('local disk store checks that only a tampered disk reaches', () => {
  it('refuses a read whose objects directory was swapped between the lookup and the open', async () => {
    await put('r/a.txt', 'inside');

    const objects = join(root, 'objects');
    const name = basename(fileOf('r/a.txt'));

    // The swapped-in directory holds a copy, so the open itself succeeds there.
    copyFileSync(fileOf('r/a.txt'), join(outside, name));

    const internals = store as unknown as { pathOf(key: string): Promise<string> };
    const pathOf = internals.pathOf.bind(store);
    let swapped = false;

    internals.pathOf = async (key) => {
      const path = await pathOf(key);

      renameSync(objects, `${objects}.real`);
      swapped = trySymlink(outside, objects, 'dir');

      if (!swapped) renameSync(`${objects}.real`, objects);

      return path;
    };

    const outcome: unknown = await store.head('r/a.txt').catch((error: unknown) => error);

    // Without the symlink privilege (Windows) the swap cannot be set up.
    if (!swapped) return;

    expect(outcome).toBeInstanceOf(UploadsUsageError);
    expect(String(outcome)).toMatch(/outside the store root/u);
  });

  it('refuses to work once objects/ was replaced by another directory', async () => {
    await put('i/a.txt');

    const objects = join(root, 'objects');
    const name = basename(fileOf('i/a.txt'));

    renameSync(objects, `${objects}.old`);
    mkdirSync(objects);
    copyFileSync(join(`${objects}.old`, name), join(objects, name));

    await expect(store.head('i/a.txt')).rejects.toThrow(/objects directory was replaced/u);
    await expect(put('i/b.txt')).rejects.toThrow(/objects directory was replaced/u);
  });

  it('refuses a file whose header holds another key than the one asked for', async () => {
    await put('h/a.txt', 'aaaa');
    await put('h/b.txt', 'bbbb');
    copyFileSync(fileOf('h/b.txt'), fileOf('h/a.txt'));

    await expect(store.head('h/a.txt')).rejects.toThrow(/another key/u);
  });
});

describe('local disk store releases what it was given on failure', () => {
  const emfile = () =>
    Promise.reject(Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }));

  it('copy closes the source handle when the temp file cannot be opened', async () => {
    await put('c/src.txt');

    const head = await store.head('c/src.txt');

    const internals = store as unknown as {
      openObject(key: string): Promise<{ handle: FileHandle } | null>;
      writeTemp(): Promise<never>;
    };

    const openObject = internals.openObject.bind(store);
    let handle: FileHandle | undefined;

    internals.openObject = async (key) => {
      const object = await openObject(key);

      handle = object?.handle;

      return object;
    };

    internals.writeTemp = emfile;

    await expect(
      store.copy('c/src.txt', 'c/dst.txt', {
        ifMatch: head?.etag ?? '',
        contentType: 'text/plain',
      }),
    ).rejects.toThrow(/EMFILE/u);

    expect(handle?.fd).toBe(-1);
  });

  it('putStream destroys the body when the write fails before reading it', async () => {
    const internals = store as unknown as { writeTemp(): Promise<never> };
    const body = new Readable({ read: () => undefined });

    internals.writeTemp = emfile;

    await expect(
      store.putStream('p/a.txt', body, { length: 3, contentType: 'text/plain' }),
    ).rejects.toThrow(/EMFILE/u);

    expect(body.destroyed).toBe(true);
  });

  it('reports a missing path on its own directories (and a lock error on Windows) as the store refusal', async () => {
    await put('w/first.txt');

    const internals = store as unknown as { refusalFor(error: unknown): Promise<unknown> };

    const codes =
      process.platform === 'win32' ? ['ENOENT', 'EPERM', 'EACCES', 'EBUSY'] : ['ENOENT'];

    for (const code of codes) {
      const cause = Object.assign(new Error(`${code}: open tmp/x`), {
        code,
        path: join(root, 'tmp', 'x'),
      });

      const refusal = await internals.refusalFor(cause);

      expect(refusal).toBeInstanceOf(UploadsUsageError);
      expect((refusal as Error).cause).toBe(cause);
    }

    // A path outside the root, or none, is not the store's directory moving.
    for (const path of [join(outside, 'x'), undefined]) {
      const foreign = Object.assign(new Error('ENOENT: elsewhere'), { code: 'ENOENT', path });

      expect(await internals.refusalFor(foreign)).toBe(foreign);
    }

    // Lock codes are ordinary errors off Windows.
    const passThrough = process.platform === 'win32' ? [] : ['EPERM', 'EACCES', 'EBUSY'];

    for (const code of passThrough) {
      const locked = Object.assign(new Error(code), { code, path: join(root, 'tmp', 'x') });

      expect(await internals.refusalFor(locked)).toBe(locked);
    }

    // Anything else stays what it was.
    const other = Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });

    expect(await internals.refusalFor(other)).toBe(other);
  });

  it("does not report the caller's own body stream failure as a moved store directory", async () => {
    await put('b/first.txt');

    const missing = join(outside, 'no-such-file');

    const failure = store.putStream('b/second.txt', createReadStream(missing), {
      length: 3,
      contentType: 'text/plain',
    });

    await expect(failure).rejects.toMatchObject({ code: 'ENOENT', path: missing });
    await expect(failure).rejects.not.toBeInstanceOf(UploadsUsageError);

    // A permission error from the caller's stream is not a store lock error off Windows.
    if (process.platform === 'win32') return;

    const denied = Object.assign(new Error('EACCES: permission denied, open body'), {
      code: 'EACCES',
      path: join(outside, 'body'),
    });

    const body = new Readable({
      read() {
        this.destroy(denied);
      },
    });

    await expect(
      store.putStream('b/third.txt', body, { length: 3, contentType: 'text/plain' }),
    ).rejects.toBe(denied);
  });

  it('putStream destroys the body and refuses with the store error when tmp/ was replaced', async () => {
    await put('t/first.txt');

    const tmp = join(root, 'tmp');
    const body = new Readable({ read: () => undefined });

    renameSync(tmp, `${tmp}.old`);
    mkdirSync(tmp);

    await expect(
      store.putStream('t/second.txt', body, { length: 3, contentType: 'text/plain' }),
    ).rejects.toThrow(/tmp directory was replaced/u);

    expect(body.destroyed).toBe(true);
  });
});
