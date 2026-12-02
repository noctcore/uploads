/**
 * The bucket report for the production boot checks: does an expiration rule
 * cover the staging prefix, and does the bucket answer as public.
 *
 * The mistake it exists for is a check that guesses: a rule filtered by tag or
 * size counted as covering every staged object, a rule that only removes
 * delete markers counted as an expiration, a 403 or an unsupported API read as
 * "no public access". Only an answer the store actually gave counts; anything
 * the credentials or the store cannot answer is `unreadable`, which the core
 * refuses unless the operator asserts it (`lifecycle: 'external'`,
 * `bucketAccess: 'private-asserted'`).
 */
import type { Grant, LifecycleRule, PublicAccessBlockConfiguration } from '@aws-sdk/client-s3';

import { codeOf, statusOf } from './errors';

/** An answer to one bucket question: the value, `null` for "no such configuration", or unreadable. */
export type Answer<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'none' }
  | { readonly kind: 'unreadable' };

/**
 * Turn one bucket call into an answer. `noneCodes` are the 404 codes that mean
 * "this bucket has no such configuration", whatever the status. No response at all (network,
 * timeout), a missing bucket and a server error throw: an outage is not a
 * report. Any other refusal (403, 405, 501 Not Implemented) is unreadable.
 */
export async function ask<T>(
  call: () => Promise<T>,
  noneCodes: readonly string[],
): Promise<Answer<T>> {
  try {
    return { kind: 'value', value: await call() };
  } catch (error) {
    const status = statusOf(error);
    const code = codeOf(error);

    if (status === null) throw error;
    // Matched by code alone: RustFS answers "no public access block" with a 500.
    if (code !== null && noneCodes.includes(code)) return { kind: 'none' };
    if (code === 'NoSuchBucket') throw error;
    if (status >= 500 && status !== 501) throw error;

    return { kind: 'unreadable' };
  }
}

/** The prefix a rule applies to, or null when the rule narrows by anything but a prefix. */
function rulePrefix(rule: LifecycleRule): string | null {
  const filter = rule.Filter;

  if (filter === undefined) return rule.Prefix ?? '';

  if (
    filter.Tag !== undefined ||
    filter.And !== undefined ||
    filter.ObjectSizeGreaterThan !== undefined ||
    filter.ObjectSizeLessThan !== undefined
  )
    return null;

  return filter.Prefix ?? '';
}

/** Whether the bucket keeps versions: `Enabled` or `Suspended` both leave noncurrent versions behind. */
export type Versioning = 'unversioned' | 'versioned';

export interface StageCoverage {
  /** The store's notion of now, in ms since the epoch: a dated expiration counts only once it is due. */
  readonly now: number;
  readonly versioning: Versioning;
}

/** Whether a rule's current-version expiration has taken effect by `now`. */
function expiresCurrent(rule: LifecycleRule, now: number): boolean {
  const expiration = rule.Expiration;

  if (expiration === undefined) return false;
  if (typeof expiration.Days === 'number' && expiration.Days > 0) return true;

  // A dated rule expires objects only from that date on: a rule dated 2099
  // leaves every staged object in place until then.
  return expiration.Date instanceof Date && expiration.Date.getTime() <= now;
}

/**
 * Whether a rule removes every noncurrent version (on a versioned bucket,
 * expiry only adds a delete marker). A rule that keeps the newest N
 * noncurrent versions (`NewerNoncurrentVersions`) leaves those bytes forever.
 */
function expiresNoncurrent(rule: LifecycleRule): boolean {
  const noncurrent = rule.NoncurrentVersionExpiration;
  const days = noncurrent?.NoncurrentDays;
  const kept = noncurrent?.NewerNoncurrentVersions;

  return typeof days === 'number' && days > 0 && (kept === undefined || kept === 0);
}

/**
 * Whether an enabled rule removes every object under `stagePrefix` after a
 * time. On a versioned bucket (versioning `Enabled` or `Suspended`) expiring
 * the current version only writes a delete marker and keeps the bytes as a
 * noncurrent version, so the rule must expire noncurrent versions too.
 */
export function coversStage(
  rules: readonly LifecycleRule[],
  stagePrefix: string,
  coverage: StageCoverage,
): boolean {
  return rules.some((rule) => {
    if (rule.Status !== 'Enabled') return false;
    if (!expiresCurrent(rule, coverage.now)) return false;
    if (coverage.versioning === 'versioned' && !expiresNoncurrent(rule)) return false;

    const prefix = rulePrefix(rule);

    return prefix !== null && stagePrefix.startsWith(prefix);
  });
}

/** The versioning answer of GetBucketVersioning: no status means never versioned. */
export function versioningOf(status: string | undefined): Versioning {
  return status === 'Enabled' || status === 'Suspended' ? 'versioned' : 'unversioned';
}

/**
 * The `stageExpiration` verdict. A bucket with no rule that could cover
 * `stage/` is absent whatever its versioning; a rule that could is only
 * present when versioning was read and the rule still covers it.
 */
export function stageExpirationOf(
  lifecycle: Answer<readonly LifecycleRule[]>,
  versioning: Answer<Versioning>,
  stagePrefix: string,
  now: number,
): 'present' | 'absent' | 'unreadable' {
  if (lifecycle.kind === 'unreadable') return 'unreadable';

  const rules = lifecycle.kind === 'value' ? lifecycle.value : [];

  if (!coversStage(rules, stagePrefix, { now, versioning: 'unversioned' })) return 'absent';
  if (versioning.kind === 'unreadable') return 'unreadable';

  const kind = versioning.kind === 'value' ? versioning.value : 'unversioned';

  return coversStage(rules, stagePrefix, { now, versioning: kind }) ? 'present' : 'absent';
}

const PUBLIC_GROUPS = new Set([
  'http://acs.amazonaws.com/groups/global/AllUsers',
  'http://acs.amazonaws.com/groups/global/AuthenticatedUsers',
]);

/** Whether the bucket ACL grants anything to everyone or to every AWS account. */
export function aclIsPublic(grants: readonly Grant[]): boolean {
  return grants.some(
    (grant) => grant.Grantee?.URI !== undefined && PUBLIC_GROUPS.has(grant.Grantee.URI),
  );
}

/** All four Block Public Access switches on: neither a policy nor an ACL can make the bucket public. */
export function blocksAllPublicAccess(block: PublicAccessBlockConfiguration): boolean {
  return (
    block.BlockPublicAcls === true &&
    block.IgnorePublicAcls === true &&
    block.BlockPublicPolicy === true &&
    block.RestrictPublicBuckets === true
  );
}

interface PolicyStatement {
  readonly Effect?: unknown;
  readonly Principal?: unknown;
  readonly Condition?: unknown;
}

function namesEveryone(principal: unknown): boolean {
  if (principal === '*') return true;
  if (typeof principal !== 'object' || principal === null) return false;

  const aws = (principal as { AWS?: unknown }).AWS;

  return aws === '*' || (Array.isArray(aws) && aws.includes('*'));
}

/**
 * Whether a bucket policy document lets anyone in, read from the document
 * itself (for stores whose GetBucketPolicyStatus cannot be trusted): `true`
 * when an Allow statement names every principal with no condition, `null`
 * when one does with a condition (this adapter does not evaluate conditions),
 * `false` otherwise. A document that does not parse is `null`.
 */
export function policyAllowsEveryone(document: string): boolean | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(document);
  } catch {
    return null;
  }

  const raw = (parsed as { Statement?: unknown } | null)?.Statement;
  const statements: unknown[] = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  let conditional = false;

  for (const statement of statements as PolicyStatement[]) {
    if (statement.Effect !== 'Allow' || !namesEveryone(statement.Principal)) continue;
    if (statement.Condition === undefined) return true;

    conditional = true;
  }

  return conditional ? null : false;
}

/**
 * The public-access verdict from the three answers. Block Public Access with
 * every switch on settles it as private. Otherwise the bucket is public when
 * its policy status or its ACL says so, private only when both were read and
 * neither does, and unreadable in every other case.
 */
export function publicAccessOf(
  block: Answer<PublicAccessBlockConfiguration>,
  policyIsPublic: Answer<boolean>,
  acl: Answer<readonly Grant[]>,
): 'private' | 'public' | 'unreadable' {
  if (block.kind === 'value' && blocksAllPublicAccess(block.value)) return 'private';
  if (policyIsPublic.kind === 'value' && policyIsPublic.value) return 'public';
  if (acl.kind === 'value' && aclIsPublic(acl.value)) return 'public';

  const policyRead = policyIsPublic.kind !== 'unreadable';
  const aclRead = acl.kind === 'value';

  return policyRead && aclRead ? 'private' : 'unreadable';
}
