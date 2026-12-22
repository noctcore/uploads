/**
 * Configuration mistakes throw; upload refusals never do.
 *
 * A setup that cannot keep the package's promises (an inline SVG policy, a
 * scanner that cannot hold the policy's largest file, a public bucket in
 * production) must stop the process at boot, with a message that names the
 * fix. A refusal of one upload is an ordinary answer and comes back as a
 * result, so a caller cannot turn it into an acceptance by forgetting a catch.
 */
export class UploadsConfigError extends Error {
  override readonly name = 'UploadsConfigError';
}

/**
 * A call the package cannot serve because the caller broke its contract (an
 * unknown policy, a malformed scope), as opposed to a client that sent
 * something wrong, which is a refusal.
 */
export class UploadsUsageError extends Error {
  override readonly name = 'UploadsUsageError';
}

/** Which port was down: the object store, the grant store, the session epoch fence or the scanner. */
export type UploadsOutageSource = 'object_store' | 'grant_store' | 'fence' | 'scanner';

/**
 * A port the package depends on could not answer: the store or Redis was
 * unreachable, the fence read failed, the scanner could not judge the file.
 * It is never a verdict on the upload, so it is thrown instead of returned:
 * a caller that forgets the catch fails the request, it never accepts.
 *
 * `retryable` is true when the same call with the same input can succeed
 * once the port is back: no grant was spent, or the spent grant was put back
 * with its remaining TTL because nothing was sealed. It is false when a
 * spent grant could not be put back; the client then starts over with a new
 * intent. It is also false when a sweep called with `runClaim` failed after it
 * took the claim: the claim is kept, so the same call would only answer
 * `skipped: true` until the ttl ends. The raw error of the port is kept as
 * `cause` for your logs; send neither it nor the message to the client.
 */
export class UploadsUnavailableError extends Error {
  override readonly name = 'UploadsUnavailableError';
  readonly source: UploadsOutageSource;
  readonly retryable: boolean;

  constructor(
    source: UploadsOutageSource,
    message: string,
    options: { readonly cause?: unknown; readonly retryable?: boolean } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.source = source;
    this.retryable = options.retryable ?? true;
  }

  /** The same outage with another `retryable` answer (a lost grant, a sweep that keeps its claim). */
  withRetryable(retryable: boolean): UploadsUnavailableError {
    if (retryable === this.retryable) return this;

    return new UploadsUnavailableError(this.source, this.message, {
      cause: this.cause,
      retryable,
    });
  }
}

/** True for the errors the package throws on purpose; anything else from a port is an outage. */
export function isUploadsError(error: unknown): boolean {
  return (
    error instanceof UploadsConfigError ||
    error instanceof UploadsUsageError ||
    error instanceof UploadsUnavailableError
  );
}

/** `error` as the package throws it: its own errors unchanged, anything else as an outage of `source`. */
export function asOutage(source: UploadsOutageSource, error: unknown): unknown {
  if (isUploadsError(error)) return error;

  const detail = error instanceof Error ? error.message : String(error);

  return new UploadsUnavailableError(source, `${source.replace('_', ' ')} unavailable: ${detail}`, {
    cause: error,
  });
}
