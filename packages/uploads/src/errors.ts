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
