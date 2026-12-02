/**
 * Object keys: built only here, accepted back only through `parseKey`.
 *
 * The attacks it exists for: path traversal or key choice through a filename
 * (`../../avatars/admin.png`), and IDOR, where a client names another user's
 * object by key to attach or delete it. A key is `<prefix>/<scope>/<uuid>.<ext>`
 * where every part comes from the server: a policy constant, an owner segment
 * the app supplies and this module validates, a random UUID and the extension
 * of the checked type. User filenames never reach a key.
 */
import { randomUUID } from 'node:crypto';

import { isDeviceName } from './device-names';
import { UploadsUsageError } from './errors';
import { STAGE_PREFIX, type Policy } from './policy';

const SCOPE = /^[A-Za-z0-9_-]{1,64}$/u;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';

const STAGING = new RegExp(
  `^${STAGE_PREFIX}/([a-z][a-z0-9-]{0,47})/([A-Za-z0-9_-]{1,64})/(${UUID})$`,
  'u',
);

export function isValidScope(scope: unknown): scope is string {
  return typeof scope === 'string' && SCOPE.test(scope) && !isDeviceName(scope);
}

/**
 * Throws for a scope that is not 1 to 64 of `[A-Za-z0-9_-]`, or is a Windows
 * device name (`CON`, `nul`, `com1`): the app passed something it should not.
 */
export function assertScope(scope: unknown): asserts scope is string {
  if (!isValidScope(scope)) {
    throw new UploadsUsageError(
      'scope must be 1 to 64 characters of [A-Za-z0-9_-] (a user or tenant id) and not a Windows device name',
    );
  }
}

/** The quarantine key a grant uploads to: no extension, no filename. */
export function stagingKey(policy: Policy, scope: string): string {
  assertScope(scope);

  return `${STAGE_PREFIX}/${policy.name}/${scope}/${randomUUID()}`;
}

export function isStagingKey(key: string): boolean {
  return STAGING.test(key);
}

/** A fresh final key for a checked object. */
export function sealedKey(policy: Policy, scope: string, ext: string): string {
  assertScope(scope);

  return `${policy.prefix}/${scope}/${randomUUID()}.${ext}`;
}

/** The prefix that holds every staged (unchecked) object of one scope under a policy. */
export function stagingScopePrefix(policy: Policy, scope: string): string {
  assertScope(scope);

  return `${STAGE_PREFIX}/${policy.name}/${scope}/`;
}

/** The prefix that holds every object of one scope under a policy. */
export function scopePrefix(policy: Policy, scope: string): string {
  assertScope(scope);

  return `${policy.prefix}/${scope}/`;
}

export interface ParsedKey {
  readonly key: string;
  readonly scope: string;
  readonly ext: string;
  /** The type the extension stands for under this policy. */
  readonly type: string;
  /** This key when it belongs to `scope`, otherwise null. */
  ownedBy(scope: string): OwnedKey | null;
}

/**
 * A parsed key that `ownedBy` matched to its owner scope: the only key
 * `downloadUrl` and `openDownload` take. Only `ownedBy` makes one; a raw
 * string or a hand-built object is refused.
 *
 * The mark is a module-level WeakSet, so it belongs to one loaded copy of
 * the package. An app that loads both the ESM and the CJS build (the dual
 * package hazard) gets keys from one copy refused by the other: downloads
 * throw, they never serve an unchecked key. Load one build. A global
 * `Symbol.for` mark was rejected because any code could set it on a
 * hand-built object, which is the forgery the brand exists to refuse.
 */
export interface OwnedKey extends ParsedKey {
  readonly owner: string;
}

const ownedKeys = new WeakSet<object>();

/** Whether `value` is an {@link OwnedKey} made by `ownedBy` (not a look-alike object). */
export function isOwnedKey(value: unknown): value is OwnedKey {
  return typeof value === 'object' && value !== null && ownedKeys.has(value);
}

/**
 * The only way to accept a key back from a client: an exact match of the
 * policy's key shape with an extension the policy admits, then `ownedBy` to
 * check the owner. Null for anything else, including keys of other policies,
 * staging keys and keys with extra segments.
 */
export function parseKey(policy: Policy, input: unknown): ParsedKey | null {
  if (typeof input !== 'string' || input.length > 256) return null;

  const match = new RegExp(
    `^${policy.prefix}/([A-Za-z0-9_-]{1,64})/${UUID}\\.([a-z0-9]{1,10})$`,
    'u',
  ).exec(input);

  const scope = match?.[1];
  const ext = match?.[2];

  if (scope === undefined || ext === undefined || !isValidScope(scope)) return null;

  const entry = [...policy.types.values()].find((candidate) => candidate.ext === ext);

  if (entry === undefined) return null;

  const parsed: ParsedKey = Object.freeze({
    key: input,
    scope,
    ext,
    type: entry.type,
    ownedBy: (owner: string) => {
      if (!isValidScope(owner) || owner !== scope) return null;

      const owned: OwnedKey = Object.freeze({ ...parsed, owner });

      ownedKeys.add(owned);

      return owned;
    },
  });

  return parsed;
}
