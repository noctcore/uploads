/**
 * The session epoch fence: a grant must not outlive the session that asked
 * for it.
 *
 * An upload grant is a bearer credential. Without a fence, "sign out
 * everywhere", a password change or a role change leaves every grant minted
 * before it usable until it expires. The epoch is read when the grant is
 * minted and read again when it is spent; any move refuses the grant.
 *
 * With `@noctcore/auth` the adapter is one line:
 * `{ read: (id) => auth.context.sessions.readEpoch(id) }`.
 */
export interface EpochFence {
  /**
   * The principal's current epoch. Must read the authoritative value (not a
   * cache that a revocation does not clear) and throw when it cannot be read:
   * a guessed epoch would let a revoked grant through.
   */
  read(principalId: string): Promise<number>;
}
