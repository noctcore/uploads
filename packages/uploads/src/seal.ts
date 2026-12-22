/**
 * The seal: copy the staged bytes to a server-minted key, then check THAT copy.
 *
 * The attack it exists for is a time-of-check to time-of-use swap. A presigned
 * grant stays usable until it expires, so the bytes under a staging key can
 * change at any moment, half-way through a check included. The checks
 * therefore run on a sealed copy that no presigned URL names: HeadObject on
 * the staging key, a ranged sniff pinned to its ETag (to choose the
 * extension), CopyObject with `CopySourceIfMatch`, then on the sealed key a
 * head, a second pinned sniff and the full malware scan, every read pinned to
 * the sealed ETag. That holds on a store that refuses unsigned writes; boot
 * refuses any other store in production.
 *
 * Every refusal deletes what it made and the staging object, except
 * `missing`, which has nothing to delete. A delete that fails is reported as
 * `cleanup.failed` and never turns a refusal into an acceptance; the sweeps
 * find the object later.
 *
 * An outage (a port that throws, a scanner that cannot judge the file) is
 * not a refusal: it throws `UploadsUnavailableError`. The sealed copy is
 * deleted and the staging object is KEPT, so the caller can put the grant
 * back and the client can retry the same commit. The checks run on a new
 * sealed copy each time, so a kept staging object changes nothing for U4.
 * When the sealed copy cannot be deleted the outage is thrown with
 * `retryable: false`: something sealed may remain, and the grant must not
 * come back.
 */
import { pipeline } from 'node:stream';

import { asOutage, UploadsUnavailableError } from './errors';
import type { GrantRecord } from './grant-token';
import { sealedKey } from './keys';
import { sniffedEntry, type Policy, type TypeEntry } from './policy';
import type { AuditHook } from './ports/audit';
import type { ObjectStore } from './ports/object-store';
import type { Scanner, ScanUnavailableReason, ScanVerdict } from './ports/scanner';
import { looksActive, sniff, SNIFF_BYTES } from './sniff';
import { ExactLengthGuard, LengthMismatchError } from './stream-guard';

/**
 * Why a commit was refused. The same set reaches the client; the detail goes
 * only to the audit hook. The set may gain members in a minor release, so
 * keep a default branch when you switch over it. An outage is not a refusal:
 * it throws `UploadsUnavailableError`.
 */
export type CommitRefusal =
  /** The grant is unknown, expired, spent, another principal's, or its session epoch moved. */
  | 'expired'
  /** Nothing was uploaded under the grant. */
  | 'missing'
  /** The stored size is not the declared size. */
  | 'size'
  /** The bytes are a type the policy does not admit, or a type a browser would execute. */
  | 'type'
  /** The bytes do not start like any sniffed type the policy admits. */
  | 'signature'
  /** The object changed while it was being checked. */
  | 'changed'
  | 'infected';

export interface Accepted {
  readonly ok: true;
  readonly key: string;
  readonly size: number;
  readonly type: string;
  /** The sha256 of the sealed bytes in hex, when they were read in full (the scan, or a proxied upload). */
  readonly sha256: string | null;
}

export interface Refused<Reason extends string = CommitRefusal> {
  readonly ok: false;
  readonly reason: Reason;
}

export type CommitResult = Accepted | Refused;

export interface SealDeps {
  readonly store: ObjectStore;
  readonly scanner: Scanner | null;
  readonly audit: AuditHook;
}

interface Refusal {
  readonly reason: CommitRefusal;
  readonly detail: string;
  /** The size of the sealed copy, when it is what differs from the declared size. */
  readonly actualBytes?: number;
}

type Judged = { readonly entry: TypeEntry } | Refusal;

/**
 * Decide what the leading bytes are under this policy. A sniffed declared type
 * must match a signature the policy admits as sniffed (the sniffed type wins
 * over the declared one); an unsniffable declared type is kept as declared,
 * unless the bytes start like HTML or SVG.
 */
export function judgeBytes(policy: Policy, declaredType: string, leading: Uint8Array): Judged {
  const declared = policy.types.get(declaredType);

  if (declared === undefined)
    return { reason: 'type', detail: `declared ${declaredType} is not admitted` };

  if (declared.rule === 'unsniffable') {
    if (policy.allowActiveContent === null && looksActive(leading)) {
      return { reason: 'type', detail: 'bytes start like HTML or SVG' };
    }

    return { entry: declared };
  }

  const found = sniff(leading);

  if (found === null) return { reason: 'signature', detail: 'bytes match no signature' };

  const entry = sniffedEntry(policy, found);

  return entry === null
    ? { reason: 'type', detail: `bytes are ${found}, not admitted` }
    : { entry };
}

/** Delete `key`; a failure is audited, never thrown. True when the key is gone. */
async function deleteQuietly(deps: SealDeps, key: string): Promise<boolean> {
  try {
    await deps.store.delete(key);

    return true;
  } catch (error) {
    await deps.audit.record({
      type: 'cleanup.failed',
      key,
      error: error instanceof Error ? error.message : String(error),
    });

    return false;
  }
}

/** A scan that reached no verdict: the store's bytes failed to read, or the scanner itself. */
function scanOutage(reason: ScanUnavailableReason): UploadsUnavailableError {
  const source =
    reason === 'source_error' || reason === 'source_stalled' ? 'object_store' : 'scanner';

  return new UploadsUnavailableError(source, `the scan reached no verdict: ${reason}`);
}

interface ScanOutcome {
  readonly refusal: Refusal | null;
  readonly sha256: string | null;
}

async function scanSealed(
  deps: SealDeps,
  policy: Policy,
  key: string,
  etag: string,
  size: number,
): Promise<ScanOutcome> {
  const scanner = deps.scanner;

  if (policy.scan !== 'required' || scanner === null) return { refusal: null, sha256: null };

  const body = await deps.store.open(key, etag);

  if (body === 'changed')
    return {
      refusal: { reason: 'changed', detail: 'sealed copy moved before the scan' },
      sha256: null,
    };

  const guard = new ExactLengthGuard(size);
  let streamError: unknown = null;

  const guarded = pipeline(body, guard, (error) => {
    streamError = error ?? null;
  });

  let verdict: ScanVerdict;

  try {
    verdict = await scanner.scan(guarded, { maxBytes: policy.maxBytes });
  } catch (error) {
    throw asOutage('scanner', error);
  } finally {
    guard.destroy();
    body.destroy();
  }

  if (streamError instanceof LengthMismatchError) {
    return {
      refusal: { reason: 'changed', detail: 'sealed copy length moved during the scan' },
      sha256: null,
    };
  }

  if (verdict.kind === 'infected')
    return { refusal: { reason: 'infected', detail: verdict.signature }, sha256: null };
  // Fail closed by throwing: no verdict is never an acceptance, and the
  // caller can put the grant back because the sealed copy is deleted.
  if (verdict.kind === 'unavailable') throw scanOutage(verdict.reason);
  if (guard.bytesSeen !== size)
    return {
      refusal: { reason: 'changed', detail: 'scanner did not read the whole copy' },
      sha256: null,
    };

  return { refusal: null, sha256: guard.digest() };
}

async function checkSealed(
  deps: SealDeps,
  policy: Policy,
  key: string,
  size: number,
  expected: TypeEntry,
): Promise<Refusal | ScanOutcome> {
  const head = await deps.store.head(key);

  if (head === null || head.etag === null)
    return { reason: 'changed', detail: 'sealed copy missing or without an etag' };
  if (head.size !== size)
    return { reason: 'size', detail: `sealed copy is ${head.size} bytes`, actualBytes: head.size };

  const leading = await deps.store.readRange(key, SNIFF_BYTES, head.etag);

  if (leading === 'changed')
    return { reason: 'changed', detail: 'sealed copy moved before the sniff' };

  const judged = judgeBytes(policy, expected.type, leading);

  if ('reason' in judged) return judged;
  if (judged.entry.type !== expected.type)
    return { reason: 'changed', detail: 'sealed copy sniffs as another type' };

  return scanSealed(deps, policy, key, head.etag, size);
}

/** What the seal answers: the public result plus what only the audit event carries. */
type Sealed =
  | (Accepted & { readonly detail?: undefined })
  | (Refused & { readonly detail: string; readonly actualBytes: number | null });

/**
 * Seal and check the staged object of a spent grant. The staging object is
 * deleted on an acceptance and on every refusal but `missing`; the sealed
 * copy is deleted on any refusal or outage. Returns the accepted record or
 * the refusal with its internal detail and the object size the store showed
 * (null for `missing`); an outage throws (see the header).
 */
export async function sealStaged(
  deps: SealDeps,
  policy: Policy,
  record: GrantRecord,
  knownSha256: string | null,
): Promise<Sealed> {
  const refuse = async (
    reason: CommitRefusal,
    detail: string,
    actualBytes: number | null,
    ...keys: string[]
  ) => {
    for (const key of keys) await deleteQuietly(deps, key);

    return { ok: false as const, reason, detail, actualBytes };
  };

  const staging = record.stagingKey;
  const head = await deps.store.head(staging);

  if (head === null) return refuse('missing', 'no object under the staging key', null);
  if (head.size !== record.size)
    return refuse('size', `staged ${head.size} bytes, declared ${record.size}`, head.size, staging);
  if (head.etag === null)
    return refuse('changed', 'staged object has no etag to pin', head.size, staging);

  const leading = await deps.store.readRange(staging, SNIFF_BYTES, head.etag);

  if (leading === 'changed')
    return refuse('changed', 'staged object moved before the sniff', head.size, staging);

  const judged = judgeBytes(policy, record.type, leading);

  if ('reason' in judged) return refuse(judged.reason, judged.detail, head.size, staging);

  const key = sealedKey(policy, record.scope, judged.entry.ext);

  try {
    return await copyAndCheck(deps, policy, record, knownSha256, head.etag, judged.entry, key);
  } catch (error) {
    // A throw after the copy started (store outage, scanner crash) must not
    // leave an unchecked sealed copy behind. An outage keeps the staging
    // object for the retry; any other throw deletes it too.
    const sealedGone = await deleteQuietly(deps, key);

    if (!(error instanceof UploadsUnavailableError)) {
      await deleteQuietly(deps, staging);

      throw error;
    }

    throw error.withRetryable(error.retryable && sealedGone);
  }
}

async function copyAndCheck(
  deps: SealDeps,
  policy: Policy,
  record: GrantRecord,
  knownSha256: string | null,
  etag: string,
  entry: TypeEntry,
  key: string,
): Promise<Sealed> {
  const staging = record.stagingKey;

  // The staged object was the declared size, or the seal would not be here.
  const refuse = async (reason: CommitRefusal, detail: string, actualBytes = record.size) => {
    await deleteQuietly(deps, key);
    await deleteQuietly(deps, staging);

    return { ok: false as const, reason, detail, actualBytes };
  };

  const copied = await deps.store.copy(staging, key, {
    ifMatch: etag,
    contentType: entry.type,
  });

  if (copied === 'changed') return refuse('changed', 'staged object moved before the copy');
  if (copied.etag !== etag)
    return refuse('changed', 'copy carries another etag than the checked object');

  const checked = await checkSealed(deps, policy, key, record.size, entry);

  if ('reason' in checked) return refuse(checked.reason, checked.detail, checked.actualBytes);
  if (checked.refusal !== null) return refuse(checked.refusal.reason, checked.refusal.detail);

  // Accepted: the staging object has served its purpose.
  await deleteQuietly(deps, staging);

  return {
    ok: true,
    key,
    size: record.size,
    type: entry.type,
    sha256: checked.sha256 ?? knownSha256,
  };
}
