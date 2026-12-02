/**
 * The epoch fence for an app on `@noctcore/auth`.
 *
 * The mistake it exists for: a grant that outlives the session that asked for
 * it. Logout-all, a password change or a role change move the user's session
 * epoch in auth; the core reads the epoch when it mints a grant and again when
 * the grant is spent, so a moved epoch kills every outstanding grant. This is
 * the one line that connects the two, typed structurally so this package
 * needs no dependency on auth.
 */
import type { EpochFence } from '@noctcore/uploads';

/** The part of an `@noctcore/auth` instance the fence reads. */
export interface SessionEpochSource {
  readonly context: {
    readonly sessions: { readEpoch(userId: string): Promise<number> };
  };
}

/** `fence: fenceFromAuth(auth)` in the uploads config. */
export function fenceFromAuth(auth: SessionEpochSource): EpochFence {
  return { read: (principalId) => auth.context.sessions.readEpoch(principalId) };
}
