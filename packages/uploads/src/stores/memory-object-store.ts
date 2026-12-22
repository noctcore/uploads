/**
 * An in-memory object store for unit tests and the conformance suite.
 *
 * It exists so the lifecycle and every attack test run without Docker, and
 * so the conformance suite has a reference that passes it. It simulates both
 * presign binds (a POST policy and a signed PUT) through `send`, enforcing
 * the same conditions a real store would: exact length, type, MD5, write once
 * and expiry. Header and form field names match in any casing, as HTTP does for
 * headers and as S3 documents for POST form fields ("The post parameters are
 * case insensitive"): a test that tampers with `content-type` must reach the
 * `Content-Type` it was told to send, or the hostile upload is never made and
 * the test passes (or fails) for the wrong reason. Download URLs are signed over
 * every query parameter, as an S3 presigned GET is, and `serveDownload` answers
 * them, refusing any URL whose query was changed after signing. It is
 * `developmentOnly`, so production refuses it at boot.
 */
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { UploadsUsageError } from '../errors';
import { systemClock, type Clock } from '../ports/clock';
import type {
  BucketReport,
  CopyOptions,
  DownloadPins,
  Listing,
  ObjectHead,
  ObjectStore,
  PresignedUpload,
  PresignRequest,
  PutOptions,
  StoreCapabilities,
} from '../ports/object-store';
import { contentEtag, md5Base64, readAll } from './etag';

interface StoredObject {
  readonly bytes: Uint8Array;
  readonly etag: string;
  readonly contentType: string;
  readonly lastModified: Date;
}

interface PendingUpload {
  readonly request: PresignRequest;
  readonly expiresAt: number;
}

/** What a client sends to a presigned upload, possibly tampered with. */
export interface PresignedSend {
  readonly body: Uint8Array;
  /**
   * Override what the client claims (a hostile client sends other values than it was told to):
   * `headers` for a PUT, `fields` for a POST. Names match in any casing, and an empty value leaves
   * the name out. Of two casings of one name the last non-empty value wins.
   */
  readonly headers?: Readonly<Record<string, string>>;
  readonly fields?: Readonly<Record<string, string>>;
}

export interface MemoryObjectStoreOptions {
  readonly presign?: StoreCapabilities['presign'];
  readonly maxObjectBytes?: number;
  readonly clock?: Clock;
  /** What `inspect` answers; defaults to a compliant bucket. */
  readonly bucket?: BucketReport;
}

const URL_PREFIX = 'memory://upload/';
const DOWNLOAD_PREFIX = 'memory://object/';

interface SignedDownload {
  readonly key: string;
  readonly query: string;
  readonly pins: DownloadPins;
  readonly expiresAt: number;
}

/**
 * What the client was told to send with its overrides on top, keyed by lowercase name. An empty
 * override leaves the name out.
 */
function overlay(
  told: Readonly<Record<string, string>>,
  overrides: Readonly<Record<string, string>>,
): Map<string, string> {
  const sent = new Map(Object.entries(told).map(([name, value]) => [name.toLowerCase(), value]));

  const given = Object.entries(overrides).map(
    ([name, value]) => [name.toLowerCase(), value] as const,
  );

  for (const [name] of given) sent.delete(name);

  for (const [name, value] of given) if (value !== '') sent.set(name, value);

  return sent;
}

export class MemoryObjectStore implements ObjectStore {
  readonly capabilities: StoreCapabilities;
  /** Every `readRange` length asked for, for the sniff-size attack test. */
  readonly rangeReads: number[] = [];
  private readonly objects = new Map<string, StoredObject>();
  private readonly pending = new Map<string, PendingUpload>();
  private readonly downloads = new Map<string, SignedDownload>();
  private readonly clock: Clock;
  private readonly bucket: BucketReport;

  constructor(options: MemoryObjectStoreOptions = {}) {
    this.capabilities = Object.freeze({
      presign: options.presign ?? 'signed-put',
      conditionalCopy: true,
      enforcesSignatures: false,
      maxObjectBytes: options.maxObjectBytes ?? 5 * 1024 ** 3,
      developmentOnly: true,
    });

    this.clock = options.clock ?? systemClock;
    this.bucket = options.bucket ?? { stageExpiration: 'present', publicAccess: 'private' };
  }

  /** Write bytes directly, as a test fixture or as an attacker with write access would. */
  write(key: string, bytes: Uint8Array, contentType = 'application/octet-stream'): string {
    const etag = contentEtag(bytes);

    this.objects.set(key, {
      bytes: Uint8Array.from(bytes),
      etag,
      contentType,
      lastModified: new Date(this.clock.now()),
    });

    return etag;
  }

  /** Move an object's `lastModified`, for the sweep tests. */
  age(key: string, lastModified: Date): void {
    const object = this.objects.get(key);

    if (object !== undefined) this.objects.set(key, { ...object, lastModified });
  }

  keys(): string[] {
    return [...this.objects.keys()].sort();
  }

  head(key: string): Promise<ObjectHead | null> {
    const object = this.objects.get(key);

    return Promise.resolve(
      object === undefined
        ? null
        : {
            size: object.bytes.length,
            etag: object.etag,
            lastModified: object.lastModified,
            contentType: object.contentType,
          },
    );
  }

  readRange(key: string, length: number, ifMatch: string): Promise<Uint8Array | 'changed'> {
    this.rangeReads.push(length);

    const object = this.objects.get(key);

    if (object === undefined || object.etag !== ifMatch) return Promise.resolve('changed');

    return Promise.resolve(object.bytes.slice(0, length));
  }

  open(key: string, ifMatch: string): Promise<Readable | 'changed'> {
    const object = this.objects.get(key);

    if (object === undefined || object.etag !== ifMatch) return Promise.resolve('changed');

    return Promise.resolve(Readable.from([Buffer.from(object.bytes)]));
  }

  async putStream(key: string, body: Readable, options: PutOptions): Promise<{ etag: string }> {
    const bytes = await readAll(body, options.length);

    if (bytes.length !== options.length)
      throw new Error(`body is ${bytes.length} bytes, expected ${options.length}`);

    return { etag: this.write(key, bytes, options.contentType) };
  }

  copy(from: string, to: string, options: CopyOptions): Promise<{ etag: string } | 'changed'> {
    const object = this.objects.get(from);

    if (object === undefined || object.etag !== options.ifMatch) return Promise.resolve('changed');

    this.objects.set(to, {
      ...object,
      contentType: options.contentType,
      lastModified: new Date(this.clock.now()),
    });

    return Promise.resolve({ etag: object.etag });
  }

  delete(key: string): Promise<void> {
    this.objects.delete(key);

    return Promise.resolve();
  }

  list(prefix: string, limit: number, startAfter?: string): Promise<Listing> {
    const keys = this.keys().filter(
      (key) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter),
    );

    const objects = keys.slice(0, limit).map((key) => {
      const object = this.objects.get(key) as StoredObject;

      return { key, size: object.bytes.length, lastModified: object.lastModified };
    });

    return Promise.resolve({ objects, truncated: keys.length > limit });
  }

  deletePrefix(prefix: string): Promise<number> {
    if (prefix === '' || !prefix.endsWith('/'))
      throw new UploadsUsageError('deletePrefix needs a non-empty prefix ending with /');

    const keys = this.keys().filter((key) => key.startsWith(prefix));

    for (const key of keys) this.objects.delete(key);

    return Promise.resolve(keys.length);
  }

  presign(request: PresignRequest): Promise<PresignedUpload> {
    if (this.capabilities.presign === 'none')
      throw new UploadsUsageError('this store cannot presign uploads');

    const token = randomUUID();

    this.pending.set(token, {
      request,
      expiresAt: this.clock.now() + request.expiresInSeconds * 1000,
    });

    if (this.capabilities.presign === 'post-policy') {
      return Promise.resolve({
        kind: 'post',
        url: `${URL_PREFIX}${token}`,
        fields: { key: request.key, 'Content-Type': request.contentType },
      });
    }

    const headers: Record<string, string> = {
      'Content-Length': String(request.size),
      'Content-Type': request.contentType,
      'If-None-Match': '*',
    };

    if (request.md5 !== null) headers['Content-MD5'] = request.md5;

    return Promise.resolve({ kind: 'put', url: `${URL_PREFIX}${token}`, headers });
  }

  /**
   * Perform a presigned upload as a client would, enforcing the bind as a real
   * store does. Answers an HTTP-like status: 200 or 204 stored, 4xx refused.
   */
  send(upload: PresignedUpload, sent: PresignedSend): Promise<{ status: number }> {
    const pending = this.pending.get(upload.url.slice(URL_PREFIX.length));

    if (pending === undefined) return Promise.resolve({ status: 403 });
    if (this.clock.now() > pending.expiresAt) return Promise.resolve({ status: 403 });

    const { request } = pending;
    const body = sent.body;

    if (upload.kind === 'post') {
      const fields = overlay(upload.fields, sent.fields ?? {});

      if (fields.get('key') !== request.key || fields.get('content-type') !== request.contentType)
        return Promise.resolve({ status: 403 });
      if (body.length !== request.size) return Promise.resolve({ status: 400 });

      this.write(request.key, body, request.contentType);

      return Promise.resolve({ status: 204 });
    }

    const headers = overlay(upload.headers, sent.headers ?? {});

    // A browser always sends the length of its body. Chunked transfer carries none,
    // and as in HTTP it wins over any Content-Length the client also names.
    const length = headers.has('transfer-encoding')
      ? undefined
      : (headers.get('content-length') ?? String(body.length));

    if (headers.get('content-type') !== request.contentType)
      return Promise.resolve({ status: 403 });
    if (length !== String(request.size) || body.length !== request.size)
      return Promise.resolve({ status: 403 });

    if (
      request.md5 !== null &&
      (headers.get('content-md5') !== request.md5 || md5Base64(body) !== request.md5)
    ) {
      return Promise.resolve({ status: 400 });
    }

    // Signed, so a client that changes it or leaves it out is refused before
    // the store ever looks for an existing object.
    if (headers.get('if-none-match') !== '*') return Promise.resolve({ status: 403 });
    if (this.objects.has(request.key)) return Promise.resolve({ status: 412 });

    this.write(request.key, body, request.contentType);

    return Promise.resolve({ status: 200 });
  }

  downloadUrl(key: string, pins: DownloadPins): Promise<string> {
    const signature = randomUUID();

    const query = new URLSearchParams({
      'response-content-type': pins.contentType,
      'response-content-disposition': pins.contentDisposition,
      expires: String(pins.expiresInSeconds),
      signature,
    }).toString();

    this.downloads.set(signature, {
      key,
      query,
      pins,
      expiresAt: this.clock.now() + pins.expiresInSeconds * 1000,
    });

    return Promise.resolve(`${DOWNLOAD_PREFIX}${encodeURIComponent(key)}?${query}`);
  }

  /**
   * Serve a download URL as the bucket would: 403 when the signature is
   * unknown, expired, or the query differs in any way from what was signed
   * (an added `response-content-type` included), 404 when the object is gone.
   */
  serveDownload(url: string): Promise<{ status: number; headers: Record<string, string> }> {
    const parsed = new URL(url);
    const signed = this.downloads.get(parsed.searchParams.get('signature') ?? '');
    const path = `${DOWNLOAD_PREFIX}${encodeURIComponent(signed?.key ?? '')}`;

    if (
      signed === undefined ||
      `${parsed.protocol}//${parsed.host}${parsed.pathname}` !== path ||
      parsed.search !== `?${signed.query}` ||
      this.clock.now() > signed.expiresAt
    ) {
      return Promise.resolve({ status: 403, headers: {} });
    }

    if (!this.objects.has(signed.key)) return Promise.resolve({ status: 404, headers: {} });

    return Promise.resolve({
      status: 200,
      headers: {
        'content-type': signed.pins.contentType,
        'content-disposition': signed.pins.contentDisposition,
      },
    });
  }

  inspect(): Promise<BucketReport> {
    return Promise.resolve(this.bucket);
  }
}

export function memoryObjectStore(options: MemoryObjectStoreOptions = {}): MemoryObjectStore {
  return new MemoryObjectStore(options);
}
