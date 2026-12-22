// Shared fixtures for the core and attack tests: real file signatures, a
// configured uploads service on the memory stores, and a client that performs
// presigned uploads the way a browser would.
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import {
  createUploads,
  definePolicy,
  memoryGrantStore,
  memoryObjectStore,
  mib,
  unsniffable,
  type IntentInput,
  type MemoryObjectStoreOptions,
  type OwnedKey,
  type Policy,
  type PresignedUpload,
  type Uploads,
  type UploadsConfig,
} from '../src';
import { bumpableFence, manualClock, recordingAudit, scriptedScanner } from '../src/testing';

export const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);
export const JPEG = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1,
]);
export const PDF = new TextEncoder().encode('%PDF-1.7\n%âã\n1 0 obj\n<<>>\nendobj\n');
export const HTML = new TextEncoder().encode(
  '<!DOCTYPE html><html><script>alert(document.cookie)</script></html>',
);
export const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
);
// The EICAR test string, the industry standard harmless "virus" every scanner flags.
export const EICAR = new TextEncoder().encode(
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
);

export function md5(bytes: Uint8Array): string {
  return createHash('md5').update(bytes).digest('base64');
}

export function bodyOf(bytes: Uint8Array): Readable {
  return Readable.from([Buffer.from(bytes)]);
}

export const avatarPolicy = (): Policy =>
  definePolicy('avatar', {
    prefix: 'avatars',
    types: { 'image/png': 'sniffed', 'image/jpeg': 'sniffed' },
    maxBytes: mib(5),
    shapes: ['presigned'],
    scan: 'required',
    serve: { disposition: 'inline' },
  });

export const documentPolicy = (): Policy =>
  definePolicy('document', {
    prefix: 'docs',
    types: {
      'application/pdf': 'sniffed',
      'text/plain': unsniffable('no magic number; served as an attachment'),
    },
    maxBytes: mib(25),
    shapes: ['proxied'],
    scan: 'required',
  });

export interface Rig {
  readonly uploads: Uploads;
  readonly store: ReturnType<typeof memoryObjectStore>;
  readonly grants: ReturnType<typeof memoryGrantStore>;
  readonly audit: ReturnType<typeof recordingAudit>;
  readonly clock: ReturnType<typeof manualClock>;
  readonly fence: ReturnType<typeof bumpableFence>;
  readonly scanner: ReturnType<typeof scriptedScanner>;
  readonly avatar: Policy;
  readonly document: Policy;
}

export async function rig(
  options: {
    readonly store?: MemoryObjectStoreOptions;
    readonly config?: Partial<UploadsConfig>;
  } = {},
): Promise<Rig> {
  const clock = manualClock(Date.UTC(2026, 5, 1));
  const store = memoryObjectStore({ clock, ...options.store });
  const grants = memoryGrantStore(clock);
  const audit = recordingAudit();
  const fence = bumpableFence();
  const scanner = scriptedScanner();
  const avatar = avatarPolicy();
  const document = documentPolicy();

  const uploads = await createUploads({
    environment: 'test',
    store,
    grants,
    fence,
    scanner,
    policies: [avatar, document],
    audit,
    clock,
    ...options.config,
  });

  return { uploads, store, grants, audit, clock, fence, scanner, avatar, document };
}

export function avatarIntent(bytes: Uint8Array, overrides: Partial<IntentInput> = {}): IntentInput {
  return {
    principalId: 'user-1',
    scope: 'user-1',
    size: bytes.length,
    type: 'image/png',
    md5: md5(bytes),
    ...overrides,
  };
}

/** Intent plus a browser upload of `bytes` through the presigned URL. */
export async function presignedUpload(
  r: Rig,
  bytes: Uint8Array,
  overrides: Partial<IntentInput> = {},
): Promise<string> {
  const intent = await r.uploads.intent(r.avatar, avatarIntent(bytes, overrides));

  if (!intent.ok) throw new Error(`intent refused: ${intent.reason}`);

  const sent = await r.store.send(intent.upload as PresignedUpload, { body: bytes });

  if (sent.status >= 300) throw new Error(`presigned upload refused: ${sent.status}`);

  return intent.grant;
}

/** `key` as a download takes it: parsed under `policy` and owned by `scope` (its own scope by default). */
export function owned(r: Rig, policy: Policy, key: string, scope?: string): OwnedKey {
  const parsed = r.uploads.parseKey(policy, key);
  const result = parsed?.ownedBy(scope ?? parsed.scope) ?? null;

  if (result === null) throw new Error(`not an owned key of ${policy.name}: ${key}`);

  return result;
}

/**
 * A grant store that keeps records long past their TTL (a Redis without expiry,
 * a bug), so only the record's own `expiresAt` ends a grant.
 */
export function laxGrantStore(): ReturnType<typeof memoryGrantStore> {
  const lax = memoryGrantStore();
  const create = lax.create.bind(lax);

  lax.create = (id, record) => create(id, record, 365 * 24 * 60 * 60_000);

  return lax;
}

/** The staging key a grant points at, read from the store (tests only). */
export function stagingKeys(r: Rig): string[] {
  return r.store.keys().filter((key) => key.startsWith('stage/'));
}

/** The sizes on the newest `upload.refused` event. */
export function sizes(r: Rig): { declaredBytes: number | null; actualBytes: number | null } {
  const event = r.audit.ofType('upload.refused').at(-1);

  if (event === undefined) throw new Error('no upload.refused event');

  return { declaredBytes: event.declaredBytes, actualBytes: event.actualBytes };
}
