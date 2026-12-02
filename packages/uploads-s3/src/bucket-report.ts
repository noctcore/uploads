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

/** Whether an enabled rule expires every current object under `stagePrefix` after a time. */
export function coversStage(rules: readonly LifecycleRule[], stagePrefix: string): boolean {
  return rules.some((rule) => {
    if (rule.Status !== 'Enabled') return false;

    const expiration = rule.Expiration;

    const expires =
      expiration !== undefined &&
      ((typeof expiration.Days === 'number' && expiration.Days > 0) ||
        expiration.Date instanceof Date);

    if (!expires) return false;

    const prefix = rulePrefix(rule);

    return prefix !== null && stagePrefix.startsWith(prefix);
  });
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
