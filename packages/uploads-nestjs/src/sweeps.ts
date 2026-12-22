/**
 * `@noctcore/uploads-nestjs/sweeps`: the core's sweeps registered as
 * `@noctcore/jobs` sweeps.
 *
 * The mistake it exists for: running cleanup from `@Cron` on every replica, so
 * three replicas list the bucket three times a tick and race each other's
 * deletes, or guarding it with a hand-written Redis lock that expires mid-run.
 * A jobs sweep runs once per tick across every replica, and a failed tick is
 * counted and retried at the next one.
 *
 * Registered here:
 *
 * - `uploads.staged`: `sweepStaged()`, deleting staged objects older than the
 *   longest grant TTL plus 1 h. It backs up the bucket's lifecycle rule on
 *   `stage/`; it does not replace it. Default every hour.
 * - `uploads.orphans.<policy>`: `reconcile(policy, { claimIndex, armed })`,
 *   one per policy you list, deleting sealed objects no row claims once armed.
 *   Default daily at 03:30 UTC.
 *
 * A separate entry so `@noctcore/jobs` stays an optional peer: the main entry
 * never imports it, and an app without jobs calls `uploads.sweepStaged()` and
 * `uploads.reconcile(...)` from its own scheduler (with `runClaim` when that
 * fires on every replica). The sweeps here pass no claim: the queue already
 * hands each tick to one replica.
 */
import {
  Logger,
  Module,
  type DynamicModule,
  type InjectionToken,
  type ModuleMetadata,
  type Provider,
} from '@nestjs/common';
import { Sweep, type SweepSchedule } from '@noctcore/jobs';
import type {
  ClaimIndex,
  Policy,
  ReconcileResult,
  StagedSweepResult,
  Uploads,
} from '@noctcore/uploads';

import { UPLOADS } from './tokens';

export type { SweepSchedule } from '@noctcore/jobs';

/** The DI token of the provider that carries the sweeps (useful in tests: call its methods). */
export const UPLOADS_SWEEPS = 'noctcore.uploads:sweeps';

/** The name of the staged sweep. */
export const STAGED_SWEEP = 'uploads.staged';

/** The name of a policy's orphan sweep. */
export function orphanSweepName(policy: Pick<Policy, 'name'>): string {
  return `uploads.orphans.${policy.name}`;
}

/** Every hour. */
export const DEFAULT_STAGED_SCHEDULE: SweepSchedule = { every: '1h' };

/** Daily at 03:30 UTC. */
export const DEFAULT_ORPHAN_SCHEDULE: SweepSchedule = { cron: '30 3 * * *', tz: 'UTC' };

export interface StagedSweepOptions {
  readonly schedule?: SweepSchedule;
  /** Keys looked at per tick (the core's default is 1000). */
  readonly limit?: number;
}

export interface OrphanSweepOptions {
  readonly policy: Policy;
  /** A provider token that resolves to the `ClaimIndex` answering which keys your rows hold. */
  readonly claimIndex: InjectionToken;
  /**
   * False reports orphans and deletes nothing. Run report-only first and arm
   * it once the counts look right.
   */
  readonly armed: boolean;
  readonly schedule?: SweepSchedule;
}

export interface UploadsSweepsOptions {
  /** Modules that export the `claimIndex` providers (unless those are global). */
  readonly imports?: ModuleMetadata['imports'];
  /** The staged sweep; on by default, `false` to leave it out. */
  readonly staged?: StagedSweepOptions | false;
  /** One orphan sweep per policy listed. */
  readonly orphans?: readonly OrphanSweepOptions[];
}

/** One sweep as the provider runs it. */
interface SweepRun {
  readonly name: string;
  readonly schedule: SweepSchedule;
  readonly run: () => Promise<StagedSweepResult | ReconcileResult>;
}

/** The provider jobs discovers: one method per sweep, each carrying its `@Sweep` metadata. */
export interface UploadsSweeps {
  /** The sweep names this provider carries, in order. */
  readonly names: readonly string[];
  /** Runs one sweep now, by name (the same call a tick makes). */
  run(name: string): Promise<StagedSweepResult | ReconcileResult>;
}

const logger = new Logger('UploadsSweeps');

function plan(
  options: UploadsSweepsOptions,
  uploads: Uploads,
  indexes: readonly ClaimIndex[],
): SweepRun[] {
  const runs: SweepRun[] = [];

  if (options.staged !== false) {
    const staged = options.staged ?? {};
    const limit = staged.limit;

    runs.push({
      name: STAGED_SWEEP,
      schedule: staged.schedule ?? DEFAULT_STAGED_SCHEDULE,
      run: () => uploads.sweepStaged(limit === undefined ? {} : { limit }),
    });
  }

  (options.orphans ?? []).forEach((orphan, index) => {
    const claimIndex = indexes[index];

    if (!uploads.policies.includes(orphan.policy)) {
      throw new TypeError(
        `orphan sweep for policy "${orphan.policy.name}": the policy is not registered with UploadsModule`,
      );
    }

    if (claimIndex === undefined || typeof claimIndex.claimed !== 'function') {
      throw new TypeError(
        `orphan sweep for policy "${orphan.policy.name}": its claimIndex provider is not a ClaimIndex`,
      );
    }

    runs.push({
      name: orphanSweepName(orphan.policy),
      schedule: orphan.schedule ?? DEFAULT_ORPHAN_SCHEDULE,
      run: () => uploads.reconcile(orphan.policy, { claimIndex, armed: orphan.armed }),
    });
  });

  const seen = new Set<string>();

  for (const { name } of runs) {
    if (seen.has(name)) throw new TypeError(`sweep "${name}" is listed twice`);

    seen.add(name);
  }

  return runs;
}

/**
 * Builds a fresh class per registration, with one method per sweep, and puts
 * the `@Sweep` metadata on each method: jobs discovers sweeps by the metadata
 * on provider methods, and the orphan sweeps are only known at runtime.
 */
function sweepsHost(runs: readonly SweepRun[]): UploadsSweeps {
  const byName = new Map(runs.map((run) => [run.name, run]));

  const run = async (name: string): Promise<StagedSweepResult | ReconcileResult> => {
    const sweep = byName.get(name);

    if (sweep === undefined) throw new TypeError(`no uploads sweep is named "${name}"`);

    const result = await sweep.run();

    logger.log('Uploads sweep finished', { sweep: name, ...result });

    return result;
  };

  class UploadsSweepsHost implements UploadsSweeps {
    readonly names = runs.map((sweep) => sweep.name);

    run(name: string): Promise<StagedSweepResult | ReconcileResult> {
      return run(name);
    }
  }

  runs.forEach((sweep, index) => {
    const method = `sweep${index}`;

    const descriptor: PropertyDescriptor = {
      value: function tick(this: UploadsSweepsHost) {
        return this.run(sweep.name);
      },
      writable: false,
      enumerable: false,
      configurable: false,
    };

    Sweep(sweep.name, sweep.schedule)(UploadsSweepsHost.prototype, method, descriptor);
    Object.defineProperty(UploadsSweepsHost.prototype, method, descriptor);
  });

  return new UploadsSweepsHost();
}

/**
 * Registers the sweeps. Import it next to `UploadsModule` and jobs'
 * `JobsModule.forRoot` (which discovers the sweeps and runs each tick on one
 * replica):
 *
 * ```ts
 * UploadsSweepsModule.register({
 *   imports: [UsersModule], // exports AvatarClaims
 *   orphans: [{ policy: avatar, claimIndex: AvatarClaims, armed: false }],
 * })
 * ```
 */
@Module({})
export class UploadsSweepsModule {
  static register(options: UploadsSweepsOptions = {}): DynamicModule {
    const tokens = (options.orphans ?? []).map((orphan) => orphan.claimIndex);

    const provider: Provider = {
      provide: UPLOADS_SWEEPS,
      inject: [UPLOADS, ...tokens],
      useFactory: (uploads: Uploads, ...indexes: ClaimIndex[]): UploadsSweeps =>
        sweepsHost(plan(options, uploads, indexes)),
    };

    return {
      module: UploadsSweepsModule,
      imports: options.imports ?? [],
      providers: [provider],
      exports: [UPLOADS_SWEEPS],
    };
  }
}
