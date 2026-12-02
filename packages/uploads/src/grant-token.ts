/**
 * Grant secrets and the records behind them.
 *
 * The mistakes it exists for: a guessable grant, a grant stored under its own
 * secret (a keyspace dump becomes a list of live credentials), and a record
 * read back without checking its shape (a record written by another version
 * is silently misread as a different scope).
 */
import { createHash, randomBytes } from 'node:crypto';

import type { UploadShape } from './policy';

const TOKEN = /^[A-Za-z0-9_-]{43}$/u;

/** 32 random bytes, base64url without padding (43 characters). */
export function mintGrant(): string {
  return randomBytes(32).toString('base64url');
}

export function isGrantShape(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.test(value);
}

/** The id a grant is stored under: `sha256(secret)` in hex. */
export function grantId(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export interface GrantRecord {
  readonly v: 1;
  readonly policy: string;
  readonly shape: UploadShape;
  readonly scope: string;
  readonly principalId: string;
  readonly epoch: number;
  readonly size: number;
  readonly type: string;
  readonly md5: string | null;
  readonly stagingKey: string;
  readonly expiresAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Parse a stored record; null for anything that is not exactly a v1 record. */
export function parseGrantRecord(raw: string): GrantRecord | null {
  let value: unknown;

  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(value) || value['v'] !== 1) return null;

  const { policy, shape, scope, principalId, epoch, size, type, md5, stagingKey, expiresAt } =
    value;

  if (typeof policy !== 'string' || typeof scope !== 'string' || typeof principalId !== 'string')
    return null;
  if (shape !== 'proxied' && shape !== 'presigned') return null;
  if (typeof epoch !== 'number' || typeof size !== 'number' || typeof expiresAt !== 'number')
    return null;
  if (typeof type !== 'string' || typeof stagingKey !== 'string') return null;
  if (md5 !== null && typeof md5 !== 'string') return null;

  return { v: 1, policy, shape, scope, principalId, epoch, size, type, md5, stagingKey, expiresAt };
}
