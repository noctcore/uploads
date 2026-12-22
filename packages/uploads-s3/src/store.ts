/**
 * The ObjectStore port on S3 (AWS SDK v3).
 *
 * The mistakes it exists for, each a promise of the port the S3 API makes easy
 * to break:
 *
 * - A presigned PUT whose "signed" headers were never in the signature. The
 *   presigner leaves `content-type` unsigned by default and hoists `x-amz-*`
 *   headers into the query, where a client may drop them; the signed PUT here
 *   names `content-type`, `content-length`, `content-md5` and `if-none-match`
 *   as signable, so the store refuses a request that changes or drops any of
 *   them.
 * - A POST policy that pins the type but not the size or the key.
 * - A conditional read or copy that trusts the store to honour the ETag pin:
 *   the response ETag is compared too, so a store that ignores `If-Match`
 *   still answers `'changed'`.
 * - A read that downloads the whole object to look at 64 bytes.
 * - A failed streaming PUT that leaves an object behind (the response was
 *   lost after the store committed it), and a prefix delete that half fails
 *   with a success code.
 */
import { Readable } from 'node:stream';

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetBucketAclCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketPolicyCommand,
  GetBucketPolicyStatusCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  GetPublicAccessBlockCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { exactLengthStream } from '@noctcore/uploads/internal';
import {
  systemClock,
  UploadsConfigError,
  UploadsUsageError,
  type BucketReport,
  type Clock,
  type CopyOptions,
  type DownloadPins,
  type ListedObject,
  type Listing,
  type ObjectHead,
  type ObjectStore,
  type PresignedUpload,
  type PresignRequest,
  type PutOptions,
  type StoreCapabilities,
} from '@noctcore/uploads';

import {
  ask,
  policyAllowsEveryone,
  publicAccessOf,
  stageExpirationOf,
  versioningOf,
  type Answer,
} from './bucket-report';
import { isMissing, isPreconditionFailed, statusOf } from './errors';
import {
  profileCapabilities,
  profileHasVersioning,
  trustsPolicyStatus,
  type PresignBind,
  type S3Profile,
} from './profiles';

/** The longest a SigV4 presigned URL may live (7 days). */
const MAX_PRESIGN_SECONDS = 7 * 24 * 60 * 60;
/** The most keys ListObjectsV2 returns and DeleteObjects takes per call. */
const S3_PAGE = 1000;

/**
 * The headers a signed PUT carries in its signature, lowercase as SigV4 canonicalizes them. Only
 * this list is lowercase: `presign` returns `Content-Type` and so on in the usual HTTP casing, and
 * HTTP compares header names in any casing.
 */
export const SIGNED_PUT_HEADERS: readonly string[] = [
  'content-length',
  'content-md5',
  'content-type',
  'if-none-match',
];

const MD5_BASE64 = /^[A-Za-z0-9+/]{22}==$/u;

export interface S3StoreOptions {
  /** Build it with `createS3Client`: the presigned PUT needs its checksum settings. */
  readonly client: S3Client;
  readonly bucket: string;
  readonly profile: S3Profile;
  /** Overrides the profile's default bind when the store supports both. */
  readonly presign?: PresignBind;
  /** The largest object a policy may allow. Default and maximum 5 GiB (one PutObject). */
  readonly maxObjectBytes?: number;
  /** The clock `inspect` reads to decide whether a dated lifecycle rule is in effect. Default the system clock. */
  readonly clock?: Clock;
}

const changed = 'changed' as const;

function positiveInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new UploadsUsageError(`${name} must be a positive whole number, got ${value}`);

  return value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A failed put whose cleanup delete failed too. The put's error stays the
 * story (its message leads, and it is `cause` and `errors[0]`); the delete's
 * error rides along as `errors[1]`, so an outage during cleanup cannot hide
 * why the put failed.
 */
function cleanupFailed(error: unknown, cleanup: unknown, key: string): AggregateError {
  return new AggregateError(
    [error, cleanup],
    `${messageOf(error)} (and deleting ${key} after it failed: ${messageOf(cleanup)})`,
    { cause: error },
  );
}

/** Read at most `limit` bytes from a stream, then stop and release it. */
async function readAtMost(body: Readable, limit: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let seen = 0;

  try {
    for await (const chunk of body as AsyncIterable<Buffer>) {
      const room = limit - seen;

      chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      seen += Math.min(chunk.length, room);

      if (seen >= limit) break;
    }
  } finally {
    body.destroy();
  }

  return new Uint8Array(Buffer.concat(chunks));
}

function asReadable(body: unknown): Readable {
  if (body instanceof Readable) return body;

  throw new Error('the S3 client returned a body that is not a Node stream');
}

export class S3ObjectStore implements ObjectStore {
  readonly capabilities: StoreCapabilities;
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly profile: S3Profile;
  private readonly clock: Clock;

  constructor(options: S3StoreOptions) {
    if (typeof options.bucket !== 'string' || options.bucket === '')
      throw new UploadsConfigError('bucket is required');

    this.client = options.client;
    this.bucket = options.bucket;
    this.profile = options.profile;
    this.clock = options.clock ?? systemClock;

    this.capabilities = profileCapabilities(options.profile, {
      ...(options.presign === undefined ? {} : { presign: options.presign }),
      ...(options.maxObjectBytes === undefined ? {} : { maxObjectBytes: options.maxObjectBytes }),
    });
  }

  async head(key: string): Promise<ObjectHead | null> {
    try {
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));

      return {
        size: head.ContentLength ?? 0,
        etag: head.ETag ?? null,
        lastModified: head.LastModified ?? null,
        contentType: head.ContentType ?? 'application/octet-stream',
      };
    } catch (error) {
      if (isMissing(error)) return null;

      throw error;
    }
  }

  /** GetObject pinned to `ifMatch`; `'changed'` for a 412, a 404 or another ETag in the answer. */
  private async getPinned(
    key: string,
    ifMatch: string,
    range?: string,
  ): Promise<Readable | typeof changed> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          IfMatch: ifMatch,
          ...(range === undefined ? {} : { Range: range }),
        }),
      );

      const body = asReadable(response.Body);

      if (response.ETag !== ifMatch) {
        body.destroy();

        return changed;
      }

      return body;
    } catch (error) {
      if (isMissing(error) || isPreconditionFailed(error)) return changed;

      throw error;
    }
  }

  async readRange(key: string, length: number, ifMatch: string): Promise<Uint8Array | 'changed'> {
    positiveInt(length, 'length');

    let body: Readable | typeof changed;

    try {
      body = await this.getPinned(key, ifMatch, `bytes=0-${length - 1}`);
    } catch (error) {
      // An empty object has no byte 0, so a range is unsatisfiable (416);
      // read it whole instead, still pinned.
      if (statusOf(error) !== 416) throw error;

      body = await this.getPinned(key, ifMatch);
    }

    if (body === changed) return changed;

    return readAtMost(body, length);
  }

  async open(key: string, ifMatch: string): Promise<Readable | 'changed'> {
    return this.getPinned(key, ifMatch);
  }

  async putStream(
    key: string,
    body: Readable,
    options: PutOptions,
  ): Promise<{ readonly etag: string }> {
    const length = options.length;

    if (!Number.isSafeInteger(length) || length < 0)
      throw new UploadsUsageError(`length must be a whole number of bytes, got ${length}`);

    const guard = exactLengthStream(body, length);
    const abort = new AbortController();

    const piped = guard.done.catch((error: unknown) => {
      abort.abort(error);

      throw error;
    });

    try {
      const [put] = await Promise.all([
        this.client.send(
          new PutObjectCommand({
            Bucket: this.bucket,
            Key: key,
            Body: guard.stream,
            ContentLength: length,
            ContentType: options.contentType,
          }),
          { abortSignal: abort.signal },
        ),
        piped,
      ]);

      if (put.ETag === undefined) throw new Error(`the store returned no ETag for ${key}`);

      return { etag: put.ETag };
    } catch (error) {
      abort.abort(error);
      body.destroy();

      // The store may have committed the object before the failure reached
      // us (a lost response); a rejected put must leave nothing behind.
      try {
        await this.deleteCurrent(key);
      } catch (cleanup) {
        throw cleanupFailed(error, cleanup, key);
      }

      throw error;
    }
  }

  async copy(
    from: string,
    to: string,
    options: CopyOptions,
  ): Promise<{ readonly etag: string } | 'changed'> {
    const source = `${this.bucket}/${from.split('/').map(encodeURIComponent).join('/')}`;

    try {
      const copied = await this.client.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          Key: to,
          CopySource: source,
          CopySourceIfMatch: options.ifMatch,
          MetadataDirective: 'REPLACE',
          ContentType: options.contentType,
        }),
      );

      const etag = copied.CopyObjectResult?.ETag;

      if (etag === undefined) throw new Error(`the store returned no ETag for the copy to ${to}`);

      return { etag };
    } catch (error) {
      if (isMissing(error) || isPreconditionFailed(error)) return changed;

      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    // On a bucket that keeps versions a plain delete only adds a delete marker
    // and leaves the bytes readable by version id, which is not erasing: the
    // same profile rules as deletePrefix (R2 is never asked, unreadable counts
    // as versioned).
    if (await this.keepsVersions()) return this.deleteKeyVersions(key);

    await this.deleteCurrent(key);
  }

  private async deleteCurrent(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** Delete every version and delete marker of exactly this key (not keys that merely start with it). */
  private async deleteKeyVersions(key: string): Promise<void> {
    let previousFirst: string | undefined;

    for (;;) {
      const page = await this.client.send(
        new ListObjectVersionsCommand({ Bucket: this.bucket, Prefix: key, MaxKeys: S3_PAGE }),
      );

      const entries = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
        .filter((entry) => entry.Key === key)
        .map((entry) => {
          if (entry.VersionId === undefined)
            throw new Error('the store listed an object version without a version id');

          return { Key: key, VersionId: entry.VersionId };
        });

      const first = entries[0];

      if (first === undefined) return;

      // The same first version after a successful delete: the store is not deleting.
      if (first.VersionId === previousFirst)
        throw new Error(`delete ${key}: versions remain after every delete succeeded`);

      previousFirst = first.VersionId;

      await this.sendDeletes(`delete ${key}`, entries);
    }
  }

  async list(prefix: string, limit: number, startAfter?: string): Promise<Listing> {
    positiveInt(limit, 'limit');

    const objects: ListedObject[] = [];
    let token: string | undefined;

    for (;;) {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          MaxKeys: Math.min(S3_PAGE, limit - objects.length),
          ...(token === undefined
            ? startAfter === undefined
              ? {}
              : { StartAfter: startAfter }
            : { ContinuationToken: token }),
        }),
      );

      for (const entry of page.Contents ?? []) {
        if (entry.Key === undefined) throw new Error('the store listed an object without a key');

        objects.push({
          key: entry.Key,
          size: entry.Size ?? 0,
          lastModified: entry.LastModified ?? null,
        });
      }

      const more = page.IsTruncated === true;

      if (!more) return { objects, truncated: false };
      if (objects.length >= limit) return { objects, truncated: true };

      token = page.NextContinuationToken;

      if (token === undefined)
        throw new Error('the store said the listing is truncated and gave no continuation token');
    }
  }

  async deletePrefix(prefix: string): Promise<number> {
    if (typeof prefix !== 'string' || prefix === '' || !prefix.endsWith('/'))
      throw new UploadsUsageError(
        `deletePrefix needs a non-empty prefix ending in /, got "${prefix}"`,
      );

    // A bucket that keeps versions hides a plain delete behind a delete marker
    // and keeps the bytes: an erased account would still be readable by
    // version id. Unknown counts as versioned, the safe side (the version
    // listing works on any bucket).
    return (await this.keepsVersions())
      ? this.deleteEveryVersion(prefix)
      : this.deleteCurrentObjects(prefix);
  }

  private sawVersioned = false;

  /**
   * False when the profile has no versioning (R2: no versioning call is sent)
   * or the bucket answers that it was never versioned.
   */
  private async keepsVersions(): Promise<boolean> {
    if (!profileHasVersioning(this.profile)) return false;
    // S3 cannot turn versioning off once it was on (only suspend it, which
    // still keeps versions), so a versioned answer holds for the store's life.
    // "Never versioned" and unreadable are asked again: it may be enabled later.
    if (this.sawVersioned) return true;

    try {
      const { Status } = await this.client.send(
        new GetBucketVersioningCommand({ Bucket: this.bucket }),
      );

      this.sawVersioned = versioningOf(Status) === 'versioned';

      return this.sawVersioned;
    } catch {
      return true;
    }
  }

  private async deleteCurrentObjects(prefix: string): Promise<number> {
    let deleted = 0;
    let after: string | undefined;

    for (;;) {
      const page = await this.list(prefix, S3_PAGE, after);

      if (page.objects.length === 0) break;

      await this.sendDeletes(
        `deletePrefix ${prefix}`,
        page.objects.map(({ key }) => ({ Key: key })),
      );

      deleted += page.objects.length;
      after = page.objects.at(-1)?.key;

      if (!page.truncated) break;
    }

    // Resolving promises that nothing is left: a store that answered success
    // without deleting is caught here instead of in an erased account.
    const left = await this.list(prefix, 1);

    if (left.objects.length > 0)
      throw new Error(`deletePrefix ${prefix}: objects remain after every delete succeeded`);

    return deleted;
  }

  /**
   * Delete every version and delete marker under the prefix; counts the keys
   * that held a current object. Each page is deleted and the listing starts again
   * from the beginning, never from a marker that points at a deleted version.
   */
  private async deleteEveryVersion(prefix: string): Promise<number> {
    let keys = 0;
    let previousFirst: string | undefined;
    // Keys are deleted in key order and each page is listed again from the
    // top, so a key at or before the last key of the previous page was seen
    // already: what is left of it (older versions that became current, or
    // versions behind a delete marker that just went) is not a new key.
    let seenThrough: string | undefined;

    for (;;) {
      const page = await this.client.send(
        new ListObjectVersionsCommand({ Bucket: this.bucket, Prefix: prefix, MaxKeys: S3_PAGE }),
      );

      const entries = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
        .map((entry) => {
          if (entry.Key === undefined || entry.VersionId === undefined)
            throw new Error('the store listed an object version without a key or a version id');

          return { Key: entry.Key, VersionId: entry.VersionId };
        })
        .sort((a, b) => (a.Key < b.Key ? -1 : a.Key > b.Key ? 1 : 0));

      const first = entries[0];

      if (first === undefined) break;

      // The same first entry after a successful delete: the store is not deleting.
      const firstId = `${first.Key}\u0000${first.VersionId}`;

      if (firstId === previousFirst)
        throw new Error(`deletePrefix ${prefix}: versions remain after every delete succeeded`);

      previousFirst = firstId;

      // A key counts once when its current version is an object (not a delete
      // marker), the same keys an unversioned bucket would have listed.
      for (const { Key, IsLatest } of page.Versions ?? []) {
        if (
          IsLatest === true &&
          Key !== undefined &&
          (seenThrough === undefined || Key > seenThrough)
        )
          keys += 1;
      }

      seenThrough = entries.at(-1)?.Key;

      await this.sendDeletes(`deletePrefix ${prefix}`, entries);

      if (page.IsTruncated !== true) break;
    }

    const left = await this.client.send(
      new ListObjectVersionsCommand({ Bucket: this.bucket, Prefix: prefix, MaxKeys: 1 }),
    );

    if ((left.Versions?.length ?? 0) + (left.DeleteMarkers?.length ?? 0) > 0)
      throw new Error(`deletePrefix ${prefix}: versions remain after every delete succeeded`);

    return keys;
  }

  private async sendDeletes(
    what: string,
    objects: { Key: string; VersionId?: string }[],
  ): Promise<void> {
    const result = await this.client.send(
      new DeleteObjectsCommand({
        Bucket: this.bucket,
        Delete: { Objects: objects, Quiet: true },
      }),
    );

    const failed = result.Errors ?? [];
    const first = failed[0];

    if (first === undefined) return;

    throw new Error(
      `${what}: ${failed.length} object(s) were not deleted (first: ${first.Key ?? '?'} ${first.Code ?? ''})`,
    );
  }

  async presign(request: PresignRequest): Promise<PresignedUpload> {
    const size = positiveInt(request.size, 'size');
    const expiresIn = positiveInt(request.expiresInSeconds, 'expiresInSeconds');

    if (expiresIn > MAX_PRESIGN_SECONDS)
      throw new UploadsUsageError(`expiresInSeconds ${expiresIn} is above 7 days`);
    if (typeof request.contentType !== 'string' || request.contentType === '')
      throw new UploadsUsageError('contentType is required');
    // createPresignedPost turns a key ending in ${filename} into a starts-with
    // condition, which would let the client choose the key.
    if (request.key.includes('${filename}'))
      throw new UploadsUsageError('a presigned key may not contain ${filename}');

    if (this.capabilities.presign === 'post-policy') {
      const post = await createPresignedPost(this.client, {
        Bucket: this.bucket,
        Key: request.key,
        Conditions: [
          ['content-length-range', size, size],
          ['eq', '$key', request.key],
          ['eq', '$Content-Type', request.contentType],
        ],
        Fields: { 'Content-Type': request.contentType },
        Expires: expiresIn,
      });

      return { kind: 'post', url: post.url, fields: post.fields };
    }

    const md5 = request.md5;

    if (md5 === null || !MD5_BASE64.test(md5))
      throw new UploadsUsageError(
        'a signed PUT needs the base64 MD5 of the body the client declared',
      );

    const url = await getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: request.key,
        ContentLength: size,
        ContentType: request.contentType,
        ContentMD5: md5,
        IfNoneMatch: '*',
      }),
      { expiresIn, signableHeaders: new Set(SIGNED_PUT_HEADERS) },
    );

    return {
      kind: 'put',
      url,
      headers: {
        'Content-Length': String(size),
        'Content-Type': request.contentType,
        'Content-MD5': md5,
        'If-None-Match': '*',
      },
    };
  }

  async downloadUrl(key: string, pins: DownloadPins): Promise<string> {
    const expiresIn = positiveInt(pins.expiresInSeconds, 'expiresInSeconds');

    if (expiresIn > MAX_PRESIGN_SECONDS)
      throw new UploadsUsageError(`expiresInSeconds ${expiresIn} is above 7 days`);

    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentType: pins.contentType,
        ResponseContentDisposition: pins.contentDisposition,
      }),
      { expiresIn },
    );
  }

  async inspect(stagePrefix: string): Promise<BucketReport> {
    const Bucket = this.bucket;

    const [lifecycle, versioning, block, policy, acl] = await Promise.all([
      ask(
        async () =>
          (await this.client.send(new GetBucketLifecycleConfigurationCommand({ Bucket }))).Rules ??
          [],
        ['NoSuchLifecycleConfiguration'],
      ),
      ask(
        async () =>
          versioningOf((await this.client.send(new GetBucketVersioningCommand({ Bucket }))).Status),
        [],
      ),
      ask(
        async () =>
          (await this.client.send(new GetPublicAccessBlockCommand({ Bucket })))
            .PublicAccessBlockConfiguration ?? {},
        ['NoSuchPublicAccessBlockConfiguration'],
      ),
      this.policyIsPublic(),
      ask(
        async () => (await this.client.send(new GetBucketAclCommand({ Bucket }))).Grants ?? [],
        [],
      ),
    ]);

    const stageExpiration = stageExpirationOf(lifecycle, versioning, stagePrefix, this.clock.now());

    return { stageExpiration, publicAccess: publicAccessOf(block, policy, acl) };
  }

  /**
   * Whether the bucket policy makes the bucket public. AWS evaluates its own
   * policy (GetBucketPolicyStatus, conditions included); a store whose status
   * call cannot be trusted has its policy document read instead, and a
   * conditional grant to everyone there is unreadable.
   */
  private async policyIsPublic(): Promise<Answer<boolean>> {
    const Bucket = this.bucket;

    if (trustsPolicyStatus(this.profile)) {
      const status = await ask(
        async () =>
          (await this.client.send(new GetBucketPolicyStatusCommand({ Bucket }))).PolicyStatus
            ?.IsPublic === true,
        ['NoSuchBucketPolicy'],
      );

      return status.kind === 'none' ? { kind: 'value', value: false } : status;
    }

    const policy = await ask(
      async () => (await this.client.send(new GetBucketPolicyCommand({ Bucket }))).Policy ?? '',
      ['NoSuchBucketPolicy'],
    );

    if (policy.kind === 'none') return { kind: 'value', value: false };
    if (policy.kind === 'unreadable') return policy;

    const everyone = policyAllowsEveryone(policy.value);

    return everyone === null ? { kind: 'unreadable' } : { kind: 'value', value: everyone };
  }
}

/** The S3 object store for one bucket, with the capabilities of its profile. */
export function s3Store(options: S3StoreOptions): S3ObjectStore {
  return new S3ObjectStore(options);
}
