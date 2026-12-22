/**
 * The GrantStore port on Redis (ioredis).
 *
 * The mistakes it exists for:
 *
 * - A grant spent with GET then DEL: two concurrent commits both read it
 *   before either deletes it, and one grant attaches twice. `take` is one
 *   GETDEL, atomic on the server.
 * - A live grant overwritten by a second create: `create` is SET NX, so an id
 *   is written once until it expires.
 * - A grant that never expires: every grant is written with its TTL (PX) in
 *   the same command, never a SET followed by an EXPIRE that can be lost.
 * - A Redis older than 6.2, which has no GETDEL: refused with a clear error
 *   at the first call (or at `verify()` during boot), instead of an "unknown
 *   command" in the middle of a commit.
 * - An outage read as "no such grant": every Redis error throws, `take`
 *   answers null only when Redis said the key does not exist. The core turns
 *   the throw into `UploadsUnavailableError` (source `grant_store`).
 * - A grant put back twice: after a commit that sealed nothing, the core puts
 *   the grant back with `create` (SET NX PX, the remaining TTL), so it is
 *   live once more and still taken exactly once.
 *
 * The store never sees a grant secret: the core hands it `sha256(secret)` as
 * the id and an already serialized record, and both are stored as given. A
 * sweep's run claim is one more `create`: a key with the same prefix that
 * nobody takes, so it stays until its TTL. Uploads instances that sweep
 * different buckets need their own prefixes, or the sweep of one bucket skips
 * because the other's claimed.
 */
import { UploadsConfigError, type GrantStore } from '@noctcore/uploads';
import type { Cluster, Redis } from 'ioredis';

/** Default key prefix; every grant key is `<prefix><id>`. */
export const DEFAULT_GRANT_PREFIX = 'uploads:grant:';
/** The oldest Redis with GETDEL. */
export const MIN_REDIS_VERSION = '6.2.0';

export interface RedisGrantStoreOptions {
  /**
   * Key prefix, so the grants share a Redis with other data safely. Default
   * `uploads:grant:`. With `runClaim`, give each bucket its own when several
   * share one Redis (another app, another environment, or a second
   * `createUploads` in one app): a run claim is per prefix.
   */
  readonly prefix?: string;
}

type Client = Redis | Cluster;

/** Parse `redis_version:x.y.z` out of INFO server; null when absent. */
export function redisVersionOf(info: string): [number, number, number] | null {
  const match = /^redis_version:(\d+)\.(\d+)\.(\d+)/mu.exec(info);

  if (match === null) return null;

  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function atLeast(version: readonly number[], floor: readonly number[]): boolean {
  for (let i = 0; i < floor.length; i += 1) {
    const have = version[i] ?? 0;
    const need = floor[i] ?? 0;

    if (have !== need) return have > need;
  }

  return true;
}

const FLOOR = MIN_REDIS_VERSION.split('.').map(Number);

function isUnknownCommand(error: unknown): boolean {
  return error instanceof Error && /unknown command/iu.test(error.message);
}

function tooOld(detail: string): UploadsConfigError {
  return new UploadsConfigError(
    `the Redis grant store needs Redis ${MIN_REDIS_VERSION} or later (GETDEL spends a grant atomically); ${detail}`,
  );
}

export class RedisGrantStore implements GrantStore {
  readonly scope = 'shared' as const;
  private readonly prefix: string;
  private checked: Promise<void> | null = null;

  constructor(
    private readonly redis: Client,
    options: RedisGrantStoreOptions = {},
  ) {
    const prefix = options.prefix ?? DEFAULT_GRANT_PREFIX;

    if (typeof prefix !== 'string' || prefix === '')
      throw new UploadsConfigError('the grant key prefix must be a non-empty string');

    this.prefix = prefix;
  }

  /**
   * Refuse a Redis older than 6.2. Runs once, at the first call; call it at
   * boot to fail the deploy instead of the first upload. A server that hides
   * INFO (a managed Redis with the command renamed) is checked by GETDEL
   * itself: an "unknown command" there is the same refusal.
   */
  verify(): Promise<void> {
    this.checked ??= this.readVersion().catch((error: unknown) => {
      this.checked = null;

      throw error;
    });

    return this.checked;
  }

  private async readVersion(): Promise<void> {
    let info: string;

    try {
      info = await this.redis.info('server');
    } catch (error) {
      // INFO refused (renamed or not permitted): GETDEL itself decides at use.
      if (error instanceof Error && /NOPERM|unknown command/iu.test(error.message)) return;

      throw error;
    }

    const version = redisVersionOf(info);

    if (version !== null && !atLeast(version, FLOOR))
      throw tooOld(`this server reports ${version.join('.')}`);
  }

  private key(id: string): string {
    if (typeof id !== 'string' || id === '')
      throw new TypeError('a grant id must be a non-empty string');

    return `${this.prefix}${id}`;
  }

  async create(id: string, record: string, ttlMs: number): Promise<boolean> {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0)
      throw new TypeError(`a grant TTL must be a positive whole number of ms, got ${ttlMs}`);

    await this.verify();

    return (await this.redis.set(this.key(id), record, 'PX', ttlMs, 'NX')) === 'OK';
  }

  async take(id: string): Promise<string | null> {
    await this.verify();

    try {
      return await this.redis.getdel(this.key(id));
    } catch (error) {
      if (isUnknownCommand(error)) throw tooOld('this server has no GETDEL');

      throw error;
    }
  }
}

/** The grant store on a Redis client the app owns (and closes). */
export function redisGrantStore(redis: Client, options?: RedisGrantStoreOptions): RedisGrantStore {
  return new RedisGrantStore(redis, options);
}
