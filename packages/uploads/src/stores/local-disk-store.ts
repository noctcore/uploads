/**
 * A local-disk object store for development, and the package's one path
 * traversal surface.
 *
 * The attacks it exists for: a key that escapes the root (`..`, an absolute
 * path, a Windows drive or backslash separator, a NUL byte that truncates the
 * path in a lower layer) and a symlink planted inside the root that points
 * outside it. Every key is checked against a strict segment grammar, resolved
 * under the root with a containment check, and every existing path component
 * is checked with `lstat` so no symlink is ever followed; files are opened
 * with `O_NOFOLLOW` where the platform has it.
 *
 * Each object is one file: a fixed 512-byte header (the content ETag and
 * type) followed by the bytes, written to a temp file and renamed into place,
 * so a reader always sees a whole object and a header that matches it. It is
 * `developmentOnly` and cannot presign: production refuses it at boot.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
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
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';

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

const HEADER_BYTES = 512;
const MAGIC = 'NCU1';
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u;
const MAX_KEY = 1024;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

interface Header {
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
    if (!SEGMENT.test(segment) || segment.includes('..'))
      throw new UploadsUsageError('invalid object key');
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

  if (typeof parsed.etag !== 'string' || typeof parsed.contentType !== 'string')
    throw new Error('corrupt object header');

  return { etag: parsed.etag, contentType: parsed.contentType };
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;

  return code === 'ENOENT' || code === 'ENOTDIR';
}

export class LocalDiskStore implements ObjectStore {
  readonly capabilities: StoreCapabilities;
  private readonly root: string;
  private realRoot: string | null = null;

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

    for (const dir of ['objects', 'tmp']) {
      const info = await lstat(join(this.realRoot, dir));

      if (!info.isDirectory() || info.isSymbolicLink())
        throw new UploadsUsageError(`local store ${dir} directory is not a plain directory`);
    }

    return { objects: join(this.realRoot, 'objects'), tmp: join(this.realRoot, 'tmp') };
  }

  /**
   * Resolve a key to a path inside the root. Every existing component must be
   * a plain directory (the last one a plain file); a symlink anywhere refuses.
   * With `create`, missing parent directories are made.
   */
  private async pathOf(key: string, create = false): Promise<string> {
    const segments = keySegments(key);
    const { objects } = await this.base();
    const target = resolve(objects, ...segments);
    const rel = relative(objects, target);

    if (
      rel === '' ||
      rel.startsWith('..') ||
      isAbsolute(rel) ||
      !target.startsWith(objects + sep)
    ) {
      throw new UploadsUsageError('object key escapes the store root');
    }

    let current = objects;

    for (const [index, segment] of segments.entries()) {
      current = join(current, segment);

      const last = index === segments.length - 1;
      let info;

      try {
        info = await lstat(current);
      } catch (error) {
        if (!isMissing(error)) throw error;
        if (create && !last) await mkdir(current);
        if (!create) return target;

        continue;
      }

      if (info.isSymbolicLink()) throw new UploadsUsageError('object key crosses a symbolic link');
      if (!last && !info.isDirectory()) throw new UploadsUsageError('object key crosses a file');
      if (last && !info.isFile()) throw new UploadsUsageError('object key names a directory');
    }

    return target;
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

      if (!info.isFile()) throw new UploadsUsageError('object key names a directory');

      const head = Buffer.alloc(HEADER_BYTES);

      await handle.read(head, 0, HEADER_BYTES, 0);

      return {
        handle,
        header: decodeHeader(head),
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

  /** Write `body` behind `header` into a temp file; returns its path and the body's MD5 ETag. */
  private async writeTemp(
    body: Readable,
    length: number,
    contentType: string,
    etag: string | null,
  ): Promise<{ path: string; etag: string }> {
    const { tmp } = await this.base();
    const path = join(tmp, randomUUID());

    const handle = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
      0o600,
    );

    const md5 = createHash('md5');
    let written = 0;

    try {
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

      await handle.write(encodeHeader({ etag: finalEtag, contentType }), 0, HEADER_BYTES, 0);
      await handle.close();

      return { path, etag: finalEtag };
    } catch (error) {
      body.destroy();
      await handle.close();
      await rm(path, { force: true });
      throw error;
    }
  }

  async putStream(key: string, body: Readable, options: PutOptions): Promise<{ etag: string }> {
    keySegments(key);

    if (options.length > this.capabilities.maxObjectBytes) {
      body.destroy();
      throw new Error(`object of ${options.length} bytes is above the store limit`);
    }

    const written = await this.writeTemp(body, options.length, options.contentType, null);

    try {
      await rename(written.path, await this.pathOf(key, true));
    } catch (error) {
      await rm(written.path, { force: true });
      throw error;
    }

    return { etag: written.etag };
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

    const written = await this.writeTemp(
      stream,
      object.size,
      options.contentType,
      object.header.etag,
    );

    try {
      await rename(written.path, await this.pathOf(to, true));
    } catch (error) {
      await rm(written.path, { force: true });
      throw error;
    }

    return { etag: written.etag };
  }

  async delete(key: string): Promise<void> {
    const path = await this.pathOf(key);

    try {
      await unlink(path);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  private async walk(dir: string, keyPrefix: string, out: ListedObject[]): Promise<void> {
    let entries: Dirent[];

    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return;

      throw error;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink() || !SEGMENT.test(entry.name)) continue;

      const path = join(dir, entry.name);
      const key = keyPrefix === '' ? entry.name : `${keyPrefix}/${entry.name}`;

      if (entry.isDirectory()) await this.walk(path, key, out);
      else if (entry.isFile()) {
        const info = await lstat(path);

        out.push({ key, size: Math.max(0, info.size - HEADER_BYTES), lastModified: info.mtime });
      }
    }
  }

  async list(prefix: string, limit: number): Promise<Listing> {
    const { objects } = await this.base();
    const dirPart = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/')) : '';
    const segments = dirPart === '' ? [] : keySegments(dirPart);

    let start = objects;

    for (const segment of segments) {
      start = join(start, segment);

      try {
        const info = await lstat(start);

        if (info.isSymbolicLink() || !info.isDirectory()) return { objects: [], truncated: false };
      } catch (error) {
        if (isMissing(error)) return { objects: [], truncated: false };

        throw error;
      }
    }

    const found: ListedObject[] = [];

    await this.walk(start, segments.join('/'), found);

    const matching = found
      .filter((object) => object.key.startsWith(prefix))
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
