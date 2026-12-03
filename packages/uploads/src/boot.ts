/**
 * Configuration that refuses to start.
 *
 * Each check below is a setup that cannot keep the package's promises: a
 * required scan with no scanner, a policy larger than the scanner or the
 * store can take, a presigned policy on a store that cannot bind the size, and
 * in production a development store, a store that accepts unsigned writes, a
 * process-local grant store, a staging prefix that nothing expires and a
 * public bucket. They throw at boot so the mistake costs a failed deploy, not
 * a breach. Assertions an operator makes in place of a check (an external
 * lifecycle rule, a private bucket the credentials cannot inspect, a scanner
 * or fence switched off) are recorded as `config.asserted` events.
 */
import { UploadsConfigError } from './errors';
import { guardStore } from './outage';
import { longestGrantTtl, STAGE_PREFIX, type Policy } from './policy';
import type { AuditHook } from './ports/audit';
import type { EpochFence } from './ports/epoch-fence';
import type { GrantStore } from './ports/grant-store';
import type { ObjectStore } from './ports/object-store';
import type { Scanner, ScannerOff } from './ports/scanner';
import { hours } from './units';

export type Environment = 'production' | 'development' | 'test';

export interface OrphanOptions {
  /** Objects younger than this are never deleted. Default 24 h; at least 12x the longest grant TTL. */
  readonly ageFloor?: number;
  /** Most objects deleted per scope per run. Default 200. */
  readonly deleteCapPerScope?: number;
  /** Most objects listed per run; more is reported as `truncated`. Default 50,000. */
  readonly scanCap?: number;
  /**
   * When the newest database restore happened (ms since the epoch), or null.
   * Objects written before it plus 1 h are kept: their rows may come back.
   */
  readonly restoreMarker?: () => Promise<number | null>;
}

export interface BootInput {
  readonly environment: Environment;
  readonly store: ObjectStore;
  readonly grants: GrantStore;
  readonly fence: EpochFence | { readonly off: string };
  readonly scanner: Scanner | ScannerOff;
  readonly policies: readonly Policy[];
  readonly lifecycle: 'checked' | 'external';
  readonly bucketAccess: 'checked' | 'private-asserted';
  readonly orphans: OrphanOptions;
  readonly audit: AuditHook;
}

export const DEFAULT_ORPHAN_AGE_FLOOR = hours(24);
export const ORPHAN_FLOOR_FACTOR = 12;

function fail(message: string): never {
  throw new UploadsConfigError(message);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** A limit is a positive safe integer; anything else (NaN, Infinity, 0, a string, undefined) refuses. */
function positiveLimit(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    fail(`${name} must be a positive safe integer, got ${String(value)}`);

  return value;
}

export function isScannerOff(scanner: Scanner | ScannerOff): scanner is ScannerOff {
  return typeof (scanner as Partial<ScannerOff>).off === 'string';
}

export function isFenceOff(
  fence: EpochFence | { readonly off: string },
): fence is { readonly off: string } {
  return typeof (fence as Partial<{ off: string }>).off === 'string';
}

function checkPolicies(policies: readonly Policy[]): void {
  const list: unknown = policies;

  if (!Array.isArray(list) || policies.length === 0)
    fail('policies must list at least one policy from definePolicy');

  const names = new Set<string>();
  const prefixes = new Set<string>();

  for (const policy of policies) {
    if (!(policy.types instanceof Map) || !Object.isFrozen(policy))
      fail('every policy must come from definePolicy');
    if (names.has(policy.name)) fail(`two policies are named "${policy.name}"`);
    if (prefixes.has(policy.prefix)) fail(`two policies share the prefix "${policy.prefix}"`);

    positiveLimit(policy.maxBytes, `policy "${policy.name}" maxBytes`);

    names.add(policy.name);
    prefixes.add(policy.prefix);
  }
}

function checkScanner(input: BootInput): void {
  const { scanner, policies } = input;

  if (scanner === undefined || scanner === null)
    fail('scanner is required: a Scanner, or { off: reason }');

  if (isScannerOff(scanner)) {
    if (!nonEmpty(scanner.off)) fail('scanner { off } needs a reason');

    const required = policies.find((policy) => policy.scan === 'required');

    if (required !== undefined)
      fail(`policy "${required.name}" has scan: 'required' and the scanner is off`);

    return;
  }

  const streamMaxBytes = positiveLimit(scanner.streamMaxBytes, 'scanner streamMaxBytes');

  for (const policy of policies) {
    if (policy.scan === 'required' && policy.maxBytes > streamMaxBytes) {
      fail(
        `policy "${policy.name}" maxBytes ${policy.maxBytes} is above the scanner's stream maximum ${streamMaxBytes}`,
      );
    }
  }
}

function checkStore(input: BootInput): void {
  const capabilities = input.store.capabilities;
  const maxObjectBytes = positiveLimit(capabilities.maxObjectBytes, 'store maxObjectBytes');

  for (const policy of input.policies) {
    if (policy.maxBytes > maxObjectBytes) {
      fail(
        `policy "${policy.name}" maxBytes ${policy.maxBytes} is above the store's single-put limit ${maxObjectBytes}`,
      );
    }

    if (policy.shapes.includes('presigned') && capabilities.presign === 'none') {
      fail(
        `policy "${policy.name}" allows presigned uploads and the store cannot bind them (presign: 'none')`,
      );
    }
  }
}

function checkOrphans(input: BootInput): void {
  const { orphans } = input;

  const floor =
    orphans.ageFloor === undefined
      ? DEFAULT_ORPHAN_AGE_FLOOR
      : positiveLimit(orphans.ageFloor, 'orphans.ageFloor');

  const minimum = ORPHAN_FLOOR_FACTOR * longestGrantTtl(input.policies);

  if (orphans.deleteCapPerScope !== undefined)
    positiveLimit(orphans.deleteCapPerScope, 'orphans.deleteCapPerScope');
  if (orphans.scanCap !== undefined) positiveLimit(orphans.scanCap, 'orphans.scanCap');

  if (floor < minimum) {
    fail(
      `orphans.ageFloor ${floor} ms is below ${ORPHAN_FLOOR_FACTOR}x the longest grant TTL (${minimum} ms)`,
    );
  }
}

async function checkProduction(input: BootInput): Promise<void> {
  const { store, grants } = input;

  if (store.capabilities.developmentOnly)
    fail('production refuses a development store (local disk or memory)');
  if (!store.capabilities.enforcesSignatures)
    fail('production refuses a store that accepts unsigned writes');
  if (!store.capabilities.conditionalCopy)
    fail('production refuses a store whose copy ignores the source ETag');
  if (grants.scope !== 'shared')
    fail(
      'production refuses a process-local grant store: a grant spent on one replica stays live on another',
    );

  // Allowlists: only the one good answer passes. A store that returns null,
  // {}, 'unknown' or 'Absent' has not said the bucket is safe.
  const needsReport = input.lifecycle === 'checked' || input.bucketAccess === 'checked';
  const report: unknown = needsReport ? await guardStore(store).inspect(`${STAGE_PREFIX}/`) : null;

  const answers = (typeof report === 'object' && report !== null ? report : {}) as Partial<
    Record<'stageExpiration' | 'publicAccess', unknown>
  >;

  if (answers.publicAccess === 'public') fail('production refuses a bucket that answers as public');

  if (input.lifecycle === 'checked' && answers.stageExpiration !== 'present') {
    if (answers.stageExpiration === 'unreadable') {
      fail(
        `the lifecycle rules cannot be read with these credentials; add an expiration rule on ${STAGE_PREFIX}/ and set lifecycle: 'external'`,
      );
    }

    fail(
      `production refuses a bucket without an expiration rule on ${STAGE_PREFIX}/ (the store answered ${JSON.stringify(answers.stageExpiration) ?? 'nothing'})`,
    );
  }

  if (input.bucketAccess !== 'checked' || answers.publicAccess === 'private') return;

  if (answers.publicAccess === 'unreadable') {
    fail(
      "the bucket's public access cannot be read with these credentials; confirm it is private and set bucketAccess: 'private-asserted'",
    );
  }

  fail(
    `production refuses a bucket that does not answer as private (the store answered ${JSON.stringify(answers.publicAccess) ?? 'nothing'})`,
  );
}

/**
 * Run every boot refusal, then record the operator assertions. Throws
 * `UploadsConfigError` for a setup that cannot keep the package's
 * promises, and `UploadsUnavailableError` when the object store cannot
 * answer the bucket inspection (an outage, not a verdict on the setup).
 */
export async function runBootChecks(input: BootInput): Promise<void> {
  const environments: readonly string[] = ['production', 'development', 'test'];

  if (!environments.includes(input.environment))
    fail("environment must be 'production', 'development' or 'test'");
  if (input.lifecycle !== 'checked' && input.lifecycle !== 'external')
    fail("lifecycle must be 'checked' or 'external'");

  if (input.bucketAccess !== 'checked' && input.bucketAccess !== 'private-asserted') {
    fail("bucketAccess must be 'checked' or 'private-asserted'");
  }

  if (input.fence === undefined || input.fence === null)
    fail('fence is required: an EpochFence, or { off: reason }');
  if (isFenceOff(input.fence) && !nonEmpty(input.fence.off)) fail('fence { off } needs a reason');

  checkPolicies(input.policies);
  checkScanner(input);
  checkStore(input);
  checkOrphans(input);

  if (input.environment === 'production') await checkProduction(input);

  const asserted: { setting: string; reason: string }[] = [];

  if (isScannerOff(input.scanner)) asserted.push({ setting: 'scanner', reason: input.scanner.off });
  if (isFenceOff(input.fence)) asserted.push({ setting: 'fence', reason: input.fence.off });

  for (const policy of input.policies) {
    if (policy.scan !== 'required')
      asserted.push({ setting: `policy.${policy.name}.scan`, reason: policy.scan.off });

    if (policy.allowActiveContent !== null) {
      asserted.push({
        setting: `policy.${policy.name}.allowActiveContent`,
        reason: policy.allowActiveContent,
      });
    }
  }

  if (input.environment === 'production' && input.lifecycle === 'external') {
    asserted.push({
      setting: 'lifecycle',
      reason: `the operator asserts an expiration rule on ${STAGE_PREFIX}/`,
    });
  }

  if (input.environment === 'production' && input.bucketAccess === 'private-asserted') {
    asserted.push({
      setting: 'bucketAccess',
      reason: 'the operator asserts the bucket is private',
    });
  }

  for (const entry of asserted) await input.audit.record({ type: 'config.asserted', ...entry });
}
