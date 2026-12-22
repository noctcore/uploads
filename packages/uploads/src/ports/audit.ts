/**
 * The audit hook: every grant, commit, refusal and boot assertion leaves a
 * trail the app can store.
 *
 * Ordering is the point. A grant's event is awaited BEFORE the grant exists,
 * so a live grant always has a row behind it; when the hook throws, no grant
 * is created. Other events are awaited too, and a hook that throws there fails
 * the call after the package has finished cleaning up, so a broken audit
 * pipeline is loud instead of silently dropping rows. Events carry ids,
 * sizes, types and reasons, never a grant secret. The union may gain event
 * types in a minor release; keep a default branch when you switch over it.
 */
export type UploadsEvent =
  | {
      readonly type: 'grant.issued';
      readonly policy: string;
      readonly principalId: string;
      readonly scope: string;
      readonly shape: 'proxied' | 'presigned';
      readonly size: number;
      readonly contentType: string;
      readonly expiresAt: number;
    }
  | {
      readonly type: 'intent.refused';
      readonly policy: string;
      readonly principalId: string;
      readonly scope: string;
      readonly reason: string;
      /**
       * The size the caller asked for, in bytes, so a `size` refusal shows by
       * how much. On that refusal it is unchecked input: it can be zero,
       * negative, fractional or over `maxBytes`. Null when what was passed is
       * not a finite number.
       */
      readonly declaredBytes: number | null;
    }
  | {
      readonly type: 'upload.committed';
      readonly policy: string;
      readonly principalId: string;
      readonly scope: string;
      readonly key: string;
      readonly size: number;
      readonly contentType: string;
    }
  | {
      readonly type: 'upload.refused';
      readonly policy: string;
      /** Null when the grant could not be read (unknown, expired or spent). */
      readonly principalId: string | null;
      readonly scope: string | null;
      /** The public reason the caller sees. */
      readonly reason: string;
      /** The internal cause (a scanner signature, which fence moved); never shown to the client. */
      readonly detail: string;
      /**
       * The size the grant was minted for, in bytes. Null when no grant record
       * was read.
       */
      readonly declaredBytes: number | null;
      /**
       * What the store or the request showed, in bytes: the staged or sealed
       * object's size when `commit` or `receive` refuses it after the upload, a
       * valid `Content-Length` that differs from the declared size, or what was
       * counted of a body that was too long, too short or broke off. A body
       * that is too long is cut off at the first chunk past the declared size,
       * so then this is a lower bound, not the size of what was being sent.
       * Null when nothing was measured. Never shown to the client.
       */
      readonly actualBytes: number | null;
    }
  | {
      /**
       * A spent grant was put back with its remaining TTL because nothing was
       * sealed: the client committed before its upload finished (`missing`),
       * or a port was down (the outage source).
       */
      readonly type: 'grant.restored';
      readonly policy: string;
      readonly principalId: string;
      readonly scope: string;
      readonly reason: string;
      readonly expiresAt: number;
    }
  | {
      /**
       * A spent grant that should have been put back had expired meanwhile, so
       * there was nothing to put back; the client starts over with an intent.
       */
      readonly type: 'grant.restore_skipped';
      readonly policy: string;
      readonly principalId: string;
      readonly scope: string;
      readonly reason: string;
    }
  | {
      /** A spent grant that should have been put back could not be; the client starts over. */
      readonly type: 'grant.restore_failed';
      readonly policy: string;
      readonly principalId: string;
      readonly scope: string;
      readonly reason: string;
      readonly error: string;
    }
  | {
      /** A refused or spent object could not be deleted; the sweeps will find it. */
      readonly type: 'cleanup.failed';
      readonly key: string;
      readonly error: string;
    }
  | {
      /** An operator assertion the package could not check itself, named at boot. */
      readonly type: 'config.asserted';
      readonly setting: string;
      readonly reason: string;
    };

export interface AuditHook {
  record(event: UploadsEvent): void | Promise<void>;
}

export const silentAudit: AuditHook = { record: () => undefined };
