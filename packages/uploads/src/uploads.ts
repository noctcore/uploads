/**
 * The upload lifecycle: intent, then staged, then committed or refused.
 *
 * The mistakes it exists for: an upload route that decides access from a
 * body it has not authenticated, a grant that can be spent twice or after a
 * revoked session, a proxied body parsed by a multipart or JSON parser before
 * anyone checked its size, bytes in a final key that nobody checked, and a
 * download served with whatever type the uploader claimed.
 *
 * The package makes no access decision. The app authorizes the caller and the
 * scope, then calls `intent`; the grant it gets back is the only credential
 * the upload needs, and it is spent exactly once.
 */
import type { Readable } from 'node:stream';

import {
  isFenceOff,
  isScannerOff,
  runBootChecks,
  DEFAULT_ORPHAN_AGE_FLOOR,
  type Environment,
  type OrphanOptions,
} from './boot';
import { contentDisposition } from './display-name';
import { UploadsUsageError } from './errors';
import {
  grantId,
  isGrantShape,
  mintGrant,
  parseGrantRecord,
  type GrantRecord,
} from './grant-token';
import {
  assertScope,
  isOwnedKey,
  parseKey,
  stagingKey,
  type OwnedKey,
  type ParsedKey,
} from './keys';
import { grantTtlFor, longestGrantTtl, type Policy, type UploadShape } from './policy';
import { silentAudit, type AuditHook } from './ports/audit';
import type { ClaimIndex } from './ports/claim-index';
import { systemClock, type Clock } from './ports/clock';
import type { EpochFence } from './ports/epoch-fence';
import type { GrantStore } from './ports/grant-store';
import type { ObjectStore, PresignedUpload } from './ports/object-store';
import type { Scanner, ScannerOff } from './ports/scanner';
import {
  sealStaged,
  type CommitRefusal,
  type CommitResult,
  type Refused,
  type SealDeps,
} from './seal';
import { ExactLengthGuard } from './stream-guard';
import * as sweeps from './sweeps';

export interface UploadsConfig {
  /** Written out, never read from the environment: production turns on the strict boot checks. */
  readonly environment: Environment;
  readonly store: ObjectStore;
  readonly grants: GrantStore;
  /** The session epoch fence, or `{ off: reason }` for an app without revocable sessions. */
  readonly fence: EpochFence | { readonly off: string };
  /** A malware scanner, or `{ off: reason }`; off refuses every `scan: 'required'` policy. */
  readonly scanner: Scanner | ScannerOff;
  readonly policies: readonly Policy[];
  readonly audit?: AuditHook;
  readonly clock?: Clock;
  /**
   * `checked` (default): production reads the bucket's lifecycle rules and
   * refuses without an expiration rule on `stage/`. `external`: the operator
   * asserts the rule exists (for credentials that cannot read it).
   */
  readonly lifecycle?: 'checked' | 'external';
  /** `checked` (default), or `private-asserted` when the credentials cannot read the bucket's public access. */
  readonly bucketAccess?: 'checked' | 'private-asserted';
  readonly orphans?: OrphanOptions;
}

export interface IntentInput {
  /** The authorized caller; the grant is bound to them and to their session epoch. */
  readonly principalId: string;
  /** The owner segment of the key (a user or tenant id), already authorized by the app. */
  readonly scope: string;
  /** Exact size in bytes the client will upload. */
  readonly size: number;
  /** The declared type; refused unless the policy lists it. */
  readonly type: string;
  /** Base64 MD5 of the file; required for presigned uploads on a `signed-put` store. */
  readonly md5?: string;
  /** Needed only when the policy allows both shapes. */
  readonly shape?: UploadShape;
}

export type IntentRefusal = 'size' | 'type' | 'md5';

export type ProxiedUpload = {
  readonly kind: 'proxied';
  readonly method: 'POST';
  /** Headers the client must send with the raw body. */
  readonly headers: Readonly<Record<string, string>>;
};

export type IntentResult =
  | {
      readonly ok: true;
      /** The single-use secret. Hand it to the client; it is never stored in clear. */
      readonly grant: string;
      readonly expiresAt: number;
      readonly upload: PresignedUpload | ProxiedUpload;
    }
  | Refused<IntentRefusal>;

export interface CommitInput {
  readonly grant: string;
  /** The authorized caller committing; must be the principal the grant was minted for. */
  readonly principalId: string;
}

export interface ReceiveInput {
  readonly grant: string;
  /** The request's `Content-Type` header. */
  readonly contentType: string | undefined;
  /** The request's `Content-Length` header. */
  readonly contentLength: string | number | undefined;
  /** The request's `Transfer-Encoding` header; any value is refused. */
  readonly transferEncoding?: string | undefined;
  /** The raw request body. Not read when the request is refused before the grant is spent. */
  readonly body: Readable;
}

export type ReceiveRefusal = CommitRefusal | 'media_type' | 'length';
export type ReceiveResult = CommitResult | Refused<ReceiveRefusal>;

export interface DownloadOptions {
  /** Shown to the user in the download dialog; passed through `displayName`. */
  readonly filename?: string;
  /** Force `attachment` on an inline policy. `inline` on an attachment policy is refused. */
  readonly disposition?: 'inline' | 'attachment';
  /** Link lifetime in ms, at most the policy's `downloadTtl`. */
  readonly ttl?: number;
}

export interface ProxiedDownload {
  readonly body: Readable;
  readonly headers: Readonly<Record<string, string>>;
}

export interface Uploads {
  readonly policies: readonly Policy[];
  intent(policy: Policy, input: IntentInput): Promise<IntentResult>;
  commit(policy: Policy, input: CommitInput): Promise<CommitResult>;
  receive(policy: Policy, input: ReceiveInput): Promise<ReceiveResult>;
  parseKey(policy: Policy, key: unknown): ParsedKey | null;
  /**
   * A short-lived URL that serves the object with its type and disposition
   * pinned. `key` must be `parseKey(policy, key)?.ownedBy(scope)`: the scope
   * of the user asking for their own file, or the owner scope your database
   * row records for a file someone may read because the row says so. A raw
   * string from a request is refused, so authorization is never skipped by
   * passing a key straight through. The key must come from this same loaded
   * copy of the package (see {@link OwnedKey} on mixing the ESM and CJS builds).
   */
  downloadUrl(policy: Policy, key: OwnedKey, options?: DownloadOptions): Promise<string>;
  /** The object as a stream with download headers; `key` as for {@link Uploads.downloadUrl}. Null when gone. */
  openDownload(
    policy: Policy,
    key: OwnedKey,
    options?: Omit<DownloadOptions, 'ttl'>,
  ): Promise<ProxiedDownload | null>;
  purgeScope(policy: Policy, scope: string): Promise<number>;
  /**
   * Delete staged objects older than the longest grant TTL plus 1 h, looking
   * at up to `limit` keys (default 1000). Each run continues where the
   * previous run of this instance stopped and starts over once it reaches the
   * end, so young objects at the front of `stage/` cannot starve old ones
   * behind them; `startAfter` (a key, or null for the start) overrides that.
   * The bucket's lifecycle rule stays the primary cleanup.
   */
  sweepStaged(options?: {
    readonly limit?: number;
    readonly startAfter?: string | null;
  }): Promise<sweeps.StagedSweepResult>;
  reconcile(
    policy: Policy,
    options: { readonly claimIndex: ClaimIndex; readonly armed: boolean },
  ): Promise<sweeps.ReconcileResult>;
}

const OCTET_STREAM = 'application/octet-stream';
const MD5_BASE64 = /^[A-Za-z0-9+/]{22}==$/u;
const MAX_PRINCIPAL = 256;

/** Response headers for a proxied download: the pinned type, the disposition, no sniffing, no script. */
export function downloadHeaders(
  contentType: string,
  disposition: string,
  size: number,
): Record<string, string> {
  return {
    'Content-Type': contentType,
    'Content-Length': String(size),
    'Content-Disposition': disposition,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store',
  };
}

/**
 * Build the uploads service. Runs every boot refusal first (see `boot.ts`), so
 * awaiting this is what fails a deploy whose configuration is unsafe.
 */
export async function createUploads(config: UploadsConfig): Promise<Uploads> {
  const audit = config.audit ?? silentAudit;
  const clock = config.clock ?? systemClock;
  const orphans = config.orphans ?? {};

  await runBootChecks({
    environment: config.environment,
    store: config.store,
    grants: config.grants,
    fence: config.fence,
    scanner: config.scanner,
    policies: config.policies,
    lifecycle: config.lifecycle ?? 'checked',
    bucketAccess: config.bucketAccess ?? 'checked',
    orphans,
    audit,
  });

  const { store, grants, fence } = config;
  const policies = Object.freeze([...config.policies]);
  const byName = new Map(policies.map((policy) => [policy.name, policy]));
  const scanner = isScannerOff(config.scanner) ? null : config.scanner;
  const sealDeps: SealDeps = { store, scanner, audit };
  const sweepDeps: sweeps.SweepDeps = { store, clock, audit };
  const longestTtl = longestGrantTtl(policies);

  const reconcileSettings: sweeps.ReconcileSettings = {
    ageFloor: orphans.ageFloor ?? DEFAULT_ORPHAN_AGE_FLOOR,
    deleteCapPerScope: orphans.deleteCapPerScope ?? 200,
    scanCap: orphans.scanCap ?? 50_000,
    restoreMarker: orphans.restoreMarker ?? null,
  };

  // Where the next staged sweep starts: after the last key the previous run saw.
  let stagedCursor: string | null = null;

  const registered = (policy: Policy): Policy => {
    if (byName.get(policy.name) !== policy)
      throw new UploadsUsageError(
        `policy "${String(policy.name)}" is not registered with createUploads`,
      );

    return policy;
  };

  const readEpoch = (principalId: string): Promise<number> =>
    isFenceOff(fence) ? Promise.resolve(0) : fence.read(principalId);

  const refuseUpload = async <R extends string>(
    reason: R,
    detail: string,
    policy: Policy,
    record: GrantRecord | null,
  ): Promise<Refused<R>> => {
    await audit.record({
      type: 'upload.refused',
      policy: policy.name,
      principalId: record?.principalId ?? null,
      scope: record?.scope ?? null,
      reason,
      detail,
    });

    return { ok: false, reason };
  };

  const refuseIntent = async (
    policy: Policy,
    input: IntentInput,
    reason: IntentRefusal,
  ): Promise<Refused<IntentRefusal>> => {
    await audit.record({
      type: 'intent.refused',
      policy: policy.name,
      principalId: input.principalId,
      scope: input.scope,
      reason,
    });

    return { ok: false, reason };
  };

  /** Spend a grant and check that it is still good for this policy, shape and caller. */
  const spend = async (
    policy: Policy,
    secret: unknown,
    shape: UploadShape,
    principalId: string | null,
  ): Promise<{ record: GrantRecord } | { detail: string; record: GrantRecord | null }> => {
    if (!isGrantShape(secret)) return { detail: 'malformed grant', record: null };

    const raw = await grants.take(grantId(secret));

    if (raw === null) return { detail: 'unknown, expired or spent grant', record: null };

    const record = parseGrantRecord(raw);

    if (record === null) return { detail: 'unreadable grant record', record: null };
    if (record.policy !== policy.name)
      return { detail: `grant is for policy ${record.policy}`, record };
    if (record.shape !== shape) return { detail: `grant is for the ${record.shape} shape`, record };
    if (record.expiresAt <= clock.now()) return { detail: 'grant expired', record };
    if (principalId !== null && record.principalId !== principalId)
      return { detail: 'grant presented by another principal', record };
    if ((await readEpoch(record.principalId)) !== record.epoch)
      return { detail: 'session epoch moved', record };

    return { record };
  };

  const deleteStaging = async (record: GrantRecord | null): Promise<void> => {
    if (record === null || byName.get(record.policy) === undefined) return;

    try {
      await store.delete(record.stagingKey);
    } catch (error) {
      await audit.record({
        type: 'cleanup.failed',
        key: record.stagingKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const finish = async (
    policy: Policy,
    record: GrantRecord,
    knownSha256: string | null,
  ): Promise<CommitResult> => {
    const sealed = await sealStaged(sealDeps, policy, record, knownSha256);

    if (!sealed.ok) return refuseUpload(sealed.reason, sealed.detail, policy, record);

    await audit.record({
      type: 'upload.committed',
      policy: policy.name,
      principalId: record.principalId,
      scope: record.scope,
      key: sealed.key,
      size: sealed.size,
      contentType: sealed.type,
    });

    return {
      ok: true,
      key: sealed.key,
      size: sealed.size,
      type: sealed.type,
      sha256: sealed.sha256,
    };
  };

  const resolveDownload = (policy: Policy, key: OwnedKey, options: DownloadOptions) => {
    if (!isOwnedKey(key)) {
      throw new UploadsUsageError(
        'downloads take parseKey(policy, key)?.ownedBy(scope), never a raw key: check who may read it first',
      );
    }

    const parsed = parseKey(registered(policy), key.key);

    if (parsed === null)
      throw new UploadsUsageError(`"${key.key}" is not a key of policy "${policy.name}"`);

    const wanted = options.disposition ?? policy.disposition;

    if (wanted === 'inline' && policy.disposition !== 'inline') {
      throw new UploadsUsageError(`policy "${policy.name}" serves attachments only`);
    }

    return { parsed, disposition: contentDisposition(wanted, options.filename) };
  };

  return {
    policies,

    async intent(policy, input) {
      registered(policy);
      assertScope(input.scope);

      if (
        typeof input.principalId !== 'string' ||
        input.principalId === '' ||
        input.principalId.length > MAX_PRINCIPAL
      ) {
        throw new UploadsUsageError(
          'principalId must be a non-empty string of at most 256 characters',
        );
      }

      const onlyShape = policy.shapes.length === 1 ? policy.shapes[0] : undefined;
      const shape = input.shape ?? onlyShape;

      if (shape === undefined || !policy.shapes.includes(shape)) {
        throw new UploadsUsageError(
          `policy "${policy.name}" needs shape to be one of ${policy.shapes.join(', ')}`,
        );
      }

      if (!Number.isSafeInteger(input.size) || input.size <= 0 || input.size > policy.maxBytes) {
        return refuseIntent(policy, input, 'size');
      }

      if (typeof input.type !== 'string' || !policy.types.has(input.type))
        return refuseIntent(policy, input, 'type');

      const md5 = input.md5 ?? null;

      if (md5 !== null && !MD5_BASE64.test(md5)) return refuseIntent(policy, input, 'md5');

      if (shape === 'presigned' && store.capabilities.presign === 'signed-put' && md5 === null) {
        return refuseIntent(policy, input, 'md5');
      }

      const ttl = grantTtlFor(policy, shape);
      const expiresAt = clock.now() + ttl;

      const record: GrantRecord = {
        v: 1,
        policy: policy.name,
        shape,
        scope: input.scope,
        principalId: input.principalId,
        epoch: await readEpoch(input.principalId),
        size: input.size,
        type: input.type,
        md5,
        stagingKey: stagingKey(policy, input.scope),
        expiresAt,
      };

      const upload: PresignedUpload | ProxiedUpload =
        shape === 'presigned'
          ? await store.presign({
              key: record.stagingKey,
              size: record.size,
              contentType: record.type,
              md5,
              expiresInSeconds: Math.floor(ttl / 1000),
            })
          : {
              kind: 'proxied',
              method: 'POST',
              headers: { 'Content-Type': OCTET_STREAM, 'Content-Length': String(record.size) },
            };

      // The audit row first: a live grant always has a trail behind it.
      await audit.record({
        type: 'grant.issued',
        policy: policy.name,
        principalId: record.principalId,
        scope: record.scope,
        shape,
        size: record.size,
        contentType: record.type,
        expiresAt,
      });

      const grant = mintGrant();

      if (!(await grants.create(grantId(grant), JSON.stringify(record), ttl))) {
        throw new UploadsUsageError('the grant store refused a fresh grant id');
      }

      return { ok: true, grant, expiresAt, upload };
    },

    async commit(policy, input) {
      registered(policy);

      const spent = await spend(policy, input.grant, 'presigned', input.principalId);

      if ('detail' in spent) {
        await deleteStaging(spent.record);

        return refuseUpload('expired', spent.detail, policy, spent.record);
      }

      return finish(policy, spent.record, null);
    },

    async receive(policy, input) {
      registered(policy);

      const mediaType = input.contentType?.split(';')[0]?.trim().toLowerCase();

      if (mediaType !== OCTET_STREAM)
        return refuseUpload(
          'media_type',
          `content type ${String(input.contentType)}`,
          policy,
          null,
        );

      if (input.transferEncoding !== undefined && input.transferEncoding !== '') {
        return refuseUpload(
          'length',
          'transfer-encoding is refused; send an exact Content-Length',
          policy,
          null,
        );
      }

      const length =
        typeof input.contentLength === 'number'
          ? input.contentLength
          : Number(input.contentLength ?? Number.NaN);

      if (
        !Number.isSafeInteger(length) ||
        length <= 0 ||
        !/^\d+$/u.test(String(input.contentLength))
      ) {
        return refuseUpload('length', 'no exact Content-Length', policy, null);
      }

      // Spent before the first byte is read.
      const spent = await spend(policy, input.grant, 'proxied', null);

      if ('detail' in spent) return refuseUpload('expired', spent.detail, policy, spent.record);

      const record = spent.record;

      if (length !== record.size)
        return refuseUpload(
          'length',
          `Content-Length ${length}, declared ${record.size}`,
          policy,
          record,
        );

      const guard = new ExactLengthGuard(record.size);

      input.body.once('error', (error) => guard.destroy(error));

      try {
        await store.putStream(record.stagingKey, input.body.pipe(guard), {
          length: record.size,
          contentType: OCTET_STREAM,
        });
      } catch (error) {
        input.body.unpipe(guard);
        guard.destroy();
        await deleteStaging(record);

        return refuseUpload(
          'length',
          error instanceof Error ? error.message : String(error),
          policy,
          record,
        );
      }

      return finish(policy, record, guard.digest());
    },

    parseKey: (policy, key) => parseKey(registered(policy), key),

    async downloadUrl(policy, key, options = {}) {
      const { parsed, disposition } = resolveDownload(policy, key, options);
      const ttl = options.ttl ?? policy.downloadTtl;

      if (!Number.isInteger(ttl) || ttl <= 0 || ttl > policy.downloadTtl) {
        throw new UploadsUsageError(
          `ttl must be a positive whole number of ms up to ${policy.downloadTtl}`,
        );
      }

      return store.downloadUrl(parsed.key, {
        contentType: parsed.type,
        contentDisposition: disposition,
        expiresInSeconds: Math.max(1, Math.floor(ttl / 1000)),
      });
    },

    async openDownload(policy, key, options = {}) {
      const { parsed, disposition } = resolveDownload(policy, key, options);
      const head = await store.head(parsed.key);

      if (head === null || head.etag === null) return null;

      const body = await store.open(parsed.key, head.etag);

      if (body === 'changed') return null;

      return { body, headers: downloadHeaders(parsed.type, disposition, head.size) };
    },

    purgeScope: (policy, scope) => sweeps.purgeScope(store, registered(policy), scope),

    sweepStaged: async (options = {}) => {
      const startAfter = options.startAfter === undefined ? stagedCursor : options.startAfter;

      const result = await sweeps.sweepStaged(
        sweepDeps,
        longestTtl,
        options.limit ?? 1000,
        startAfter,
      );

      stagedCursor = result.resumeAfter;

      return result;
    },

    reconcile: (policy, options) =>
      sweeps.reconcile(sweepDeps, registered(policy), reconcileSettings, options),
  };
}
