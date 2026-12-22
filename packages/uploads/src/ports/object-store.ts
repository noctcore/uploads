/**
 * The storage port, frozen: every guarantee of the lifecycle rests on what
 * these methods promise, so each one states its contract exactly.
 *
 * The mistakes it exists for: an adapter that treats "the store is down" as
 * "the object is missing" (a refusal turns into a silent accept elsewhere),
 * a conditional read that ignores its ETag (the checked bytes are not the
 * stored bytes), a listing that truncates without saying so (a reconciler
 * reports full coverage it never had), and a prefix delete that half fails
 * with a success code (an erased account keeps its files).
 *
 * Shared rules for every method:
 *
 * - Keys are opaque strings built by the package (`stage/...`,
 *   `<prefix>/<scope>/<uuid>.<ext>`); an adapter must not rewrite them and
 *   must refuse (throw) a key it cannot store verbatim.
 * - "Exists" means a completed write is visible under the key. A write in
 *   progress, a failed write and a deleted object do not exist.
 * - An ETag identifies an object's CONTENT: two objects with the same bytes
 *   written by a single put (or one a copy of the other) have the same ETag,
 *   and any change of bytes changes it. The package compares ETags as opaque
 *   strings, quotes included.
 * - `'changed'` is the answer of a call pinned to an ETag when the object is
 *   no longer the pinned one: the store answered 412, the response carried a
 *   different ETag, or the object is gone. Any other failure (network,
 *   permissions, a missing bucket) THROWS; it is never reported as `'changed'`
 *   or as a missing object.
 */
import type { Readable } from 'node:stream';

/** What a store can promise, read at boot to refuse setups it cannot back. */
export interface StoreCapabilities {
  /**
   * How a browser upload is bound to the declared size and type:
   * - `post-policy`: a presigned POST whose policy pins `content-length-range`
   *   to the exact size, `$key` and `$Content-Type` (AWS S3).
   * - `signed-put`: a presigned PUT that signs `content-length`,
   *   `content-type`, `content-md5` and `if-none-match: *` (Cloudflare R2 and
   *   stores without POST).
   * - `none`: no browser uploads; the presigned shape is refused at boot.
   */
  readonly presign: 'post-policy' | 'signed-put' | 'none';
  /** `copy` honours `ifMatch` on the source (S3 `CopySourceIfMatch`). */
  readonly conditionalCopy: boolean;
  /**
   * The store refuses writes that are not signed with its credentials.
   * False for in-process stores and for s3rver-like fakes; production refuses
   * such a store at boot, because the sealed copy is only sealed when nothing
   * else can write it.
   */
  readonly enforcesSignatures: boolean;
  /** The largest object one `putStream` or one presigned upload may write. */
  readonly maxObjectBytes: number;
  /** A development store (local disk, memory). Refused in production at boot. */
  readonly developmentOnly: boolean;
}

export interface ObjectHead {
  /** Bytes as stored. */
  readonly size: number;
  /** The content ETag, or null when the store returned none (the seal then refuses). */
  readonly etag: string | null;
  /** The store's own clock; null when the store did not say. */
  readonly lastModified: Date | null;
  readonly contentType: string;
}

export interface ListedObject {
  readonly key: string;
  readonly size: number;
  readonly lastModified: Date | null;
}

export interface Listing {
  /** In ascending key order (UTF-8 byte order, as S3 lists). */
  readonly objects: readonly ListedObject[];
  /** True when the prefix holds more objects than `limit` allowed. Never false on a partial read. */
  readonly truncated: boolean;
}

export interface PutOptions {
  /** The exact number of bytes `body` yields. */
  readonly length: number;
  readonly contentType: string;
}

export interface CopyOptions {
  /** The source must still carry this ETag. */
  readonly ifMatch: string;
  /** The Content-Type stored on the destination (replacing the source's). */
  readonly contentType: string;
}

/** What the package asks a store to sign for one browser upload. */
export interface PresignRequest {
  readonly key: string;
  /** Exact size in bytes; the store must refuse any other length. */
  readonly size: number;
  readonly contentType: string;
  /** Base64 MD5 the client declared; required for `signed-put`. */
  readonly md5: string | null;
  readonly expiresInSeconds: number;
}

/** What the client is handed to perform the upload. */
export type PresignedUpload =
  | {
      readonly kind: 'post';
      readonly url: string;
      /** Form fields to send before the file field, in order. */
      readonly fields: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'put';
      readonly url: string;
      /** Headers the client must send with exactly these values (names in any casing); they are signed. */
      readonly headers: Readonly<Record<string, string>>;
    };

/** Response headers a download URL pins in its signature. */
export interface DownloadPins {
  readonly contentType: string;
  /** A complete `Content-Disposition` value. */
  readonly contentDisposition: string;
  readonly expiresInSeconds: number;
}

/** What the store can say about the bucket's own configuration, for the production boot checks. */
export interface BucketReport {
  /**
   * Whether an expiration rule covers the staging prefix: `unreadable` when the
   * credentials may not read the lifecycle configuration.
   */
  readonly stageExpiration: 'present' | 'absent' | 'unreadable';
  /** Whether the bucket answers as public: `unreadable` when the credentials may not ask. */
  readonly publicAccess: 'private' | 'public' | 'unreadable';
}

export interface ObjectStore {
  readonly capabilities: StoreCapabilities;

  /** The object's metadata, or null when it does not exist. */
  head(key: string): Promise<ObjectHead | null>;

  /**
   * The first `length` bytes (fewer when the object is shorter), read only if
   * the object still carries `ifMatch`. Must not read past `length`.
   */
  readRange(key: string, length: number, ifMatch: string): Promise<Uint8Array | 'changed'>;

  /**
   * The whole object as a stream, only if it still carries `ifMatch`. The
   * caller reads it to the end or destroys it.
   */
  open(key: string, ifMatch: string): Promise<Readable | 'changed'>;

  /**
   * Write `body` under `key`, replacing any object there. When `body` errors
   * or yields a length other than `options.length`, the call rejects and no
   * object exists under `key` afterwards (no partial object is ever visible).
   */
  putStream(key: string, body: Readable, options: PutOptions): Promise<{ readonly etag: string }>;

  /**
   * Copy `from` to `to` only if `from` still carries `options.ifMatch`, storing
   * `options.contentType` on the copy. The copy's ETag equals the source's
   * for an object written by one put. `'changed'` when the source moved or is
   * gone.
   */
  copy(
    from: string,
    to: string,
    options: CopyOptions,
  ): Promise<{ readonly etag: string } | 'changed'>;

  /**
   * Delete one object. Idempotent: deleting a missing key resolves. A store
   * that keeps object versions erases every version and delete marker of the
   * key (and only that key), like `deletePrefix`: resolving means the key is
   * not readable by name or by any version handle.
   */
  delete(key: string): Promise<void>;

  /**
   * At most `limit` objects whose key starts with `prefix`, in key order, and
   * whether there were more. With `startAfter`, only keys strictly after it in
   * key order are listed (S3 `StartAfter`), and `truncated` speaks of what
   * follows the returned page; this is how a sweep pages through a prefix.
   */
  list(prefix: string, limit: number, startAfter?: string): Promise<Listing>;

  /**
   * Erase every object under `prefix` and return how many keys held one: a
   * key counts once, however many versions it had, and only keys whose current
   * version is an object count, not keys already hidden by a delete marker. A
   * store without versions returns the number of objects it deleted, the same
   * number.
   * Resolving means nothing remains readable under it, by key or by any other
   * handle the store keeps: a store that keeps object versions deletes every
   * version and delete marker too, not just the current object. Any per-key
   * failure throws. Refuses (throws) an empty prefix or one that does not end
   * with `/`.
   */
  deletePrefix(prefix: string): Promise<number>;

  /**
   * Sign one browser upload that the store itself bounds to `request.size`,
   * `request.contentType` and `request.key` (see `capabilities.presign`).
   * Throws when `capabilities.presign` is `none`.
   */
  presign(request: PresignRequest): Promise<PresignedUpload>;

  /** A short-lived GET URL that pins the response headers in its signature. Throws when unsupported. */
  downloadUrl(key: string, pins: DownloadPins): Promise<string>;

  /** What the store can tell about the bucket, for the production boot checks. */
  inspect(stagePrefix: string): Promise<BucketReport>;
}
