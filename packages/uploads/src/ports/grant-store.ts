/**
 * Where single-use upload grants live, frozen.
 *
 * The mistakes it exists for: a grant spent with GET then DEL (two concurrent
 * commits both read it before either deletes it, so one grant attaches twice),
 * a grant stored under its own secret (a dump of the keyspace is a list of
 * live credentials), and a grant that never expires.
 *
 * The package hands the store an id that is already a sha256 in hex (of the
 * grant secret) and a record that is already serialized; the store keeps both
 * opaque. A sweep called with `runClaim` also stores one short-lived run claim
 * per sweep through `create`, under the sha256 of a reserved name no grant can
 * have. The core never takes it back: it lives until its ttl.
 */
export interface GrantStore {
  /**
   * `shared` when every replica of the app sees the same grants (Redis);
   * `process` when grants live in one process's memory. Production refuses a
   * `process` store at boot: a grant spent on one replica would still be live
   * on another.
   */
  readonly scope: 'shared' | 'process';

  /**
   * Store `record` under `id` for `ttlMs`, only if `id` is not already live.
   * Returns false (and changes nothing) when it is. After `ttlMs` the grant no
   * longer exists. Throws when the store cannot be reached.
   *
   * The core also calls it to put a taken grant back (same id, same record,
   * the remaining TTL) after a commit that sealed nothing; only the caller
   * whose `take` won does that, so a taken id must be free for `create`.
   */
  create(id: string, record: string, ttlMs: number): Promise<boolean>;

  /**
   * Atomically read and delete the grant: of any number of concurrent calls
   * for one id, exactly one gets the record and the rest get null. Null for an
   * unknown or expired id. Throws when the store cannot be reached (never
   * answers null for an outage).
   */
  take(id: string): Promise<string | null>;
}
