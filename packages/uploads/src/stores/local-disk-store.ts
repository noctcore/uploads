/**
 * A local-disk object store for development only, and the package's one
 * filesystem surface. Production refuses it at boot (`developmentOnly`).
 *
 * The attacks it exists for: a key that escapes the root (`..`, an absolute
 * path, a Windows drive or backslash separator, a NUL byte that truncates the
 * path in a lower layer), a symlink planted inside the root, two keys that one
 * case-insensitive disk would merge (`Alice` and `alice`) and Windows device
 * names (`CON`, `nul.txt`).
 *
 * What holds:
 *
 * - Keys never become paths. Every object is one flat file in `objects/`
 *   named by the lowercase hex SHA-256 of its key, and the key itself is kept
 *   in the file's header. No key, however hostile, chooses a directory, and
 *   two keys that differ only in case are two files on any disk.
 * - Keys are still checked against a strict segment grammar (no `..`, no
 *   leading dot, no trailing dot, no Windows device name) so the store refuses
 *   what no real bucket key built by this package looks like.
 * - Files are opened with `O_NOFOLLOW` where the platform has it, a symlink in
 *   `objects/` is never read or listed, and a rename replaces a planted
 *   symlink instead of following it.
 * - The store detects and refuses the directory swaps it observes:
 *   `objects/` and `tmp/` must stay plain directories with the device and
 *   inode first seen, a written file must be found where it was renamed to,
 *   and a read must open the file its path names. Each failure is an
 *   `UploadsUsageError`.
 *
 * What does NOT hold: the store does not defend against another process with
 * write access to the store root. Node has no `openat` or `renameat`, so a
 * path check can see the real directory before and after a rename while the
 * rename itself went through a swapped one: bytes may land outside the root,
 * and a write may be reported as done and then be missing. That is outside
 * this store's job. It is a development store, and production refuses it at
 * boot; production uses a real bucket.
 *
 * Each file is a fixed 4096-byte header (the key, the content ETag and type)
 * followed by the bytes, written to a temp file and renamed into place, so a
 * reader always sees a whole object and a header that matches it.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import process from 'node:process';
import type { Readable } from 'node:stream';

import { isDeviceName } from '../device-names';
import { UploadsUsageError } from '../errors';
import type {
  BucketReport,
  CopyOptions,
  Listing,
  ListedObject,
  ObjectHead,
  ObjectStore,
  PutOptions,
  StoreCapabilities,
} from '../ports/object-store';

const HEADER_BYTES = 4096;
const MAGIC = 'NCU2';
const FILE_NAME = /^[0-9a-f]{64}$/u;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u;
const MAX_KEY = 1024;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

interface Header {
  readonly key: string;
  readonly etag: string;
  readonly contentType: string;
}

export interface LocalDiskStoreOptions {
  /** The directory that holds every object. Created when missing. */
  readonly root: string;
  readonly maxObjectBytes?: number;
}

/** Split and validate a key; throws for anything that is not plain segments. */
export function keySegments(key: unknown, allowTrailingSlash = false): string[] {
  if (typeof key !== 'string' || key === '' || key.length > MAX_KEY)
    throw new UploadsUsageError('invalid object key');

  const body = allowTrailingSlash && key.endsWith('/') ? key.slice(0, -1) : key;
  const segments = body.split('/');

  for (const segment of segments) {
    if (
      !SEGMENT.test(segment) ||
      segment.includes('..') ||
      segment.endsWith('.') ||
      isDeviceName(segment)
    ) {
      throw new UploadsUsageError('invalid object key');
    }
  }

  return segments;
}

function encodeHeader(header: Header): Buffer {
  const json = Buffer.from(MAGIC + JSON.stringify(header), 'utf8');

  if (json.length > HEADER_BYTES)
    throw new UploadsUsageError('content type too long for the local store');

  return Buffer.concat([json, Buffer.alloc(HEADER_BYTES - json.length, 0x20)]);
}

function decodeHeader(bytes: Buffer): Header {
  const text = bytes.toString('utf8').trimEnd();

  if (!text.startsWith(MAGIC)) throw new Error('not an object file');

  const parsed = JSON.parse(text.slice(MAGIC.length)) as Partial<Header>;

  if (
    typeof parsed.key !== 'string' ||
    typeof parsed.etag !== 'string' ||
    typeof parsed.contentType !== 'string'
  ) {
    throw new Error('corrupt object header');
  }

  return { key: parsed.key, etag: parsed.etag, contentType: parsed.contentType };
}

/** The file name of a key: lowercase hex, so case, dots and device names never reach the disk. */
function fileNameOf(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

interface Written {
  readonly path: string;
  readonly etag: string;
  readonly handle: FileHandle;
}

function idOf(info: { readonly dev: number; readonly ino: number }): string {
  return `${info.dev}:${info.ino}`;
}

/** Empty and close a written file through its handle, wherever its path now points. */
async function neutralize(handle: FileHandle): Promise<void> {
  try {
    await handle.truncate(0);
  } finally {
    await handle.close();
  }
}

/** An error listener that only keeps an error event from being uncaught. */
function ignore(): void {
  // The failure is reported by whatever reads the stream.
}

function isLocked(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;

  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;

  return code === 'ENOENT' || code === 'ENOTDIR';
}

export class LocalDiskStore implements ObjectStore {
  readonly capabilities: StoreCapabilities;
  private readonly root: string;
  private realRoot: string | null = null;
  /** The identity (device and inode) of `objects/` and `tmp/` when the store first saw them. */
  private dirIds: Record<'objects' | 'tmp', string> | null = null;

  constructor(options: LocalDiskStoreOptions) {
    if (typeof options.root !== 'string' || !isAbsolute(options.root))
      throw new UploadsUsageError('root must be an absolute path');

    this.root = resolve(options.root);

    this.capabilities = Object.freeze({
      presign: 'none',
      conditionalCopy: true,
      enforcesSignatures: false,
      maxObjectBytes: options.maxObjectBytes ?? 1024 ** 3,
      developmentOnly: true,
    });
  }

  private async base(): Promise<{ objects: string; tmp: string }> {
    if (this.realRoot === null) {
      await mkdir(this.root, { recursive: true });
      this.realRoot = await realpath(this.root);
      await mkdir(join(this.realRoot, 'objects'), { recursive: true });
      await mkdir(join(this.realRoot, 'tmp'), { recursive: true });
    }

    const ids = { objects: '', tmp: '' };

    for (const dir of ['objects', 'tmp'] as const) {
      const info = await lstat(join(this.realRoot, dir)).catch((error: unknown) => {
        if (!isMissing(error)) throw error;

        throw new UploadsUsageError(`local store ${dir} directory is missing`, { cause: error });
      });

      if (!info.isDirectory() || info.isSymbolicLink())
        throw new UploadsUsageError(`local store ${dir} directory is not a plain directory`);

      ids[dir] = idOf(info);

      if (this.dirIds !== null && this.dirIds[dir] !== ids[dir])
        throw new UploadsUsageError(`local store ${dir} directory was replaced`);
    }

    this.dirIds ??= ids;

    return { objects: join(this.realRoot, 'objects'), tmp: join(this.realRoot, 'tmp') };
  }

  /**
   * The error to throw for a failed write: the store's own refusal when its
   * directories were swapped or replaced, so a swap surfaces as the
   * documented `UploadsUsageError` and not a stray ENOENT. A path the store
   * itself just created or checked going missing (a temp file, `tmp/`,
   * `objects/`) means a directory moved during the call, even when it is
   * back by the time this runs.
   */
  private async refusalFor(error: unknown): Promise<unknown> {
    if (error instanceof UploadsUsageError) return error;

    // Only a failure on a path inside the store's own root says the store's
    // directories moved. An error from the caller's body stream (a missing
    // source file, a permission error on it) names a path elsewhere and stays
    // what it was.
    if (this.isOwnPath(error)) {
      if (isMissing(error)) {
        return new UploadsUsageError('local store directory moved during the call', {
          cause: error,
        });
      }

      // Windows answers a directory that is being renamed with a lock error
      // instead of ENOENT. The cause cannot be told apart from a real
      // permission problem on the store's own directory, so the message names
      // both and the original error is kept as the cause. On other platforms
      // these codes are ordinary errors and pass through.
      if (process.platform === 'win32' && isLocked(error)) {
        return new UploadsUsageError(
          'local store directory was moved, locked or not writable during the call',
          { cause: error },
        );
      }
    }

    try {
      await this.base();
    } catch (refusal) {
      if (refusal instanceof UploadsUsageError) return refusal;
    }

    return error;
  }

  /** Whether a filesystem error names a path under this store's root (as given or as resolved). */
  private isOwnPath(error: unknown): boolean {
    const path = (error as { path?: unknown } | null)?.path;

    if (typeof path !== 'string') return false;

    return [this.root, this.realRoot].some(
      (root) => root !== null && (path === root || path.startsWith(`${root}${sep}`)),
    );
  }

  /** The path of a key's file. The key is validated; it never becomes part of the path. */
  private async pathOf(key: string): Promise<string> {
    keySegments(key);

    const { objects } = await this.base();

    return join(objects, fileNameOf(key));
  }

  /**
   * Whether the open `handle` is the file at `path` inside the store's own
   * directories: the directories still have the identity first seen, before
   * and after the path is looked up, and the path names the handle's inode
   * without crossing a symlink. A directory swapped for a symlink (or for
   * another directory) mid-call fails this.
   */
  private async isInside(path: string, handle: FileHandle): Promise<boolean> {
    try {
      await this.base();

      const info = await lstat(path);

      await this.base();

      return !info.isSymbolicLink() && idOf(info) === idOf(await handle.stat());
    } catch {
      return false;
    }
  }

  private async openObject(
    key: string,
  ): Promise<{ handle: FileHandle; header: Header; size: number; mtime: Date } | null> {
    const path = await this.pathOf(key);
    let handle: FileHandle;

    try {
      handle = await open(path, constants.O_RDONLY | NOFOLLOW);
    } catch (error) {
      if (isMissing(error)) return null;
      if ((error as { code?: unknown }).code === 'ELOOP')
        throw new UploadsUsageError('object key crosses a symbolic link', { cause: error });

      throw error;
    }

    try {
      const info = await handle.stat();

      if (!info.isFile()) throw new UploadsUsageError('object file is not a plain file');

      if (!(await this.isInside(path, handle)))
        throw new UploadsUsageError('object file resolves outside the store root');

      const head = Buffer.alloc(HEADER_BYTES);

      await handle.read(head, 0, HEADER_BYTES, 0);

      const header = decodeHeader(head);

      if (header.key !== key) throw new Error('object file holds another key');

      return {
        handle,
        header,
        size: info.size - HEADER_BYTES,
        mtime: info.mtime,
      };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async head(key: string): Promise<ObjectHead | null> {
    const object = await this.openObject(key);

    if (object === null) return null;

    await object.handle.close();

    return {
      size: object.size,
      etag: object.header.etag,
      lastModified: object.mtime,
      contentType: object.header.contentType,
    };
  }

  async readRange(key: string, length: number, ifMatch: string): Promise<Uint8Array | 'changed'> {
    const object = await this.openObject(key);

    if (object === null) return 'changed';

    try {
      if (object.header.etag !== ifMatch) return 'changed';

      const want = Math.max(0, Math.min(length, object.size));
      const bytes = Buffer.alloc(want);
      const { bytesRead } = await object.handle.read(bytes, 0, want, HEADER_BYTES);

      return bytes.subarray(0, bytesRead);
    } finally {
      await object.handle.close();
    }
  }

  async open(key: string, ifMatch: string): Promise<Readable | 'changed'> {
    const object = await this.openObject(key);

    if (object === null) return 'changed';

    if (object.header.etag !== ifMatch) {
      await object.handle.close();

      return 'changed';
    }

    return object.handle.createReadStream({ start: HEADER_BYTES, autoClose: true });
  }

  /**
   * Write `body` behind its header into a temp file and return its path, the
   * body's MD5 ETag and the still open handle (closed by {@link place}).
   */
  private async writeTemp(
    key: string,
    body: Readable,
    length: number,
    contentType: string,
    etag: string | null,
  ): Promise<Written> {
    let path: string;
    let handle: FileHandle;

    // The body may fail (a missing source file) while the store is still
    // opening its temp file, before anything reads it; without a listener
    // that error would crash the process. The read below still throws it.
    body.on('error', ignore);

    try {
      const { tmp } = await this.base();

      path = join(tmp, randomUUID());

      handle = await open(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
        0o600,
      );
    } catch (error) {
      body.destroy();
      throw await this.refusalFor(error);
    }

    const md5 = createHash('md5');
    let written = 0;

    try {
      if (!(await this.isInside(path, handle)))
        throw new UploadsUsageError('temp file resolves outside the store root');

      await handle.write(Buffer.alloc(HEADER_BYTES, 0x20), 0, HEADER_BYTES, 0);

      for await (const chunk of body as AsyncIterable<Buffer | string>) {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;

        if (written + bytes.length > length) throw new Error(`body is longer than ${length} bytes`);

        await handle.write(bytes, 0, bytes.length, HEADER_BYTES + written);
        md5.update(bytes);
        written += bytes.length;
      }

      if (written !== length) throw new Error(`body is ${written} bytes, expected ${length}`);

      const finalEtag = etag ?? `"${md5.digest('hex')}"`;

      await handle.write(encodeHeader({ key, etag: finalEtag, contentType }), 0, HEADER_BYTES, 0);

      return { path, etag: finalEtag, handle };
    } catch (error) {
      body.destroy();
      await neutralize(handle);
      await rm(path, { force: true });
      throw await this.refusalFor(error);
    }
  }

  /**
   * Move a finished temp file into place, then prove it landed inside the
   * root. A write that landed anywhere else is emptied through its still open
   * handle (wherever it is now), removed where it can be found, and refused.
   */
  private async place(written: Written, key: string): Promise<void> {
    const { handle } = written;

    try {
      const path = await this.pathOf(key);

      await rename(written.path, path);

      if (await this.isInside(path, handle)) {
        await handle.close();

        return;
      }

      await neutralize(handle);
      await rm(path, { force: true }).catch(() => undefined);
    } catch (error) {
      await neutralize(handle);
      await rm(written.path, { force: true });
      throw await this.refusalFor(error);
    }

    throw new UploadsUsageError('object write landed outside the store root');
  }

  async putStream(key: string, body: Readable, options: PutOptions): Promise<{ etag: string }> {
    try {
      keySegments(key);
    } catch (error) {
      body.destroy();
      throw error;
    }

    if (options.length > this.capabilities.maxObjectBytes) {
      body.destroy();
      throw new Error(`object of ${options.length} bytes is above the store limit`);
    }

    try {
      const written = await this.writeTemp(key, body, options.length, options.contentType, null);

      await this.place(written, key);

      return { etag: written.etag };
    } catch (error) {
      // Whatever failed, the caller's body is not left open.
      body.destroy();
      throw error;
    }
  }

  async copy(
    from: string,
    to: string,
    options: CopyOptions,
  ): Promise<{ etag: string } | 'changed'> {
    keySegments(to);

    const object = await this.openObject(from);

    if (object === null) return 'changed';

    if (object.header.etag !== options.ifMatch) {
      await object.handle.close();

      return 'changed';
    }

    const stream = object.handle.createReadStream({ start: HEADER_BYTES, autoClose: true });

    try {
      const written = await this.writeTemp(
        to,
        stream,
        object.size,
        options.contentType,
        object.header.etag,
      );

      await this.place(written, to);

      return { etag: written.etag };
    } finally {
      // The source handle is closed however the copy ended, even when the
      // temp file could not be opened (EMFILE, ENOSPC, a refused directory).
      stream.destroy();
      await object.handle.close().catch(() => undefined);
    }
  }

  async delete(key: string): Promise<void> {
    const path = await this.pathOf(key);
    let info;

    try {
      info = await lstat(path);
    } catch (error) {
      if (isMissing(error)) return;

      throw error;
    }

    // Never unlink through a symlink or a swapped directory.
    if (info.isSymbolicLink()) throw new UploadsUsageError('object file is a symbolic link');

    await this.base();

    try {
      await unlink(path);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  /** Every object file's key and size; symlinks, foreign files and unreadable headers are skipped. */
  private async scan(): Promise<ListedObject[]> {
    const { objects } = await this.base();
    const entries = await readdir(objects, { withFileTypes: true });
    const found: ListedObject[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !FILE_NAME.test(entry.name)) continue;

      let handle: FileHandle;

      try {
        handle = await open(join(objects, entry.name), constants.O_RDONLY | NOFOLLOW);
      } catch (error) {
        if (isMissing(error) || (error as { code?: unknown }).code === 'ELOOP') continue;

        throw error;
      }

      try {
        const info = await handle.stat();
        const head = Buffer.alloc(HEADER_BYTES);

        await handle.read(head, 0, HEADER_BYTES, 0);

        const header = decodeHeader(head);

        if (fileNameOf(header.key) !== entry.name) continue;

        found.push({
          key: header.key,
          size: Math.max(0, info.size - HEADER_BYTES),
          lastModified: info.mtime,
        });
      } catch {
        // Not an object file (a partial copy, someone else's file): not listed.
        continue;
      } finally {
        await handle.close();
      }
    }

    return found;
  }

  async list(prefix: string, limit: number, startAfter?: string): Promise<Listing> {
    const after = startAfter === undefined ? null : Buffer.from(startAfter);

    const matching = (await this.scan())
      .filter(
        (object) =>
          object.key.startsWith(prefix) &&
          (after === null || Buffer.compare(Buffer.from(object.key), after) > 0),
      )
      .sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));

    return { objects: matching.slice(0, limit), truncated: matching.length > limit };
  }

  async deletePrefix(prefix: string): Promise<number> {
    if (typeof prefix !== 'string' || prefix === '' || !prefix.endsWith('/')) {
      throw new UploadsUsageError('deletePrefix needs a non-empty prefix ending with /');
    }

    keySegments(prefix, true);

    const { objects } = await this.list(prefix, Number.MAX_SAFE_INTEGER);

    for (const object of objects) await this.delete(object.key);

    return objects.length;
  }

  presign(): Promise<never> {
    return Promise.reject(
      new UploadsUsageError('the local disk store cannot presign uploads; use the proxied shape'),
    );
  }

  downloadUrl(): Promise<never> {
    return Promise.reject(
      new UploadsUsageError('the local disk store has no download URLs; serve with openDownload'),
    );
  }

  inspect(): Promise<BucketReport> {
    return Promise.resolve({ stageExpiration: 'absent', publicAccess: 'private' });
  }
}

export function localDiskStore(options: LocalDiskStoreOptions): LocalDiskStore {
  return new LocalDiskStore(options);
}
