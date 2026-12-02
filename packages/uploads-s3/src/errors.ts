/**
 * Reading what an S3 error means, by HTTP status and error code.
 *
 * The mistake it exists for is treating every failure as "missing": a
 * timeout, a 403 or a 500 read as "no such object" turns an outage into a
 * refusal elsewhere and, worse, into "nothing to delete" in a sweep. Only a
 * 404 is missing and only a 412 is a moved ETag; anything else throws.
 */
interface SdkErrorShape {
  readonly name?: unknown;
  readonly Code?: unknown;
  readonly $metadata?: { readonly httpStatusCode?: unknown };
}

/** The HTTP status the store answered, or null when no response came back (network, timeout). */
export function statusOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;

  const status = (error as SdkErrorShape).$metadata?.httpStatusCode;

  return typeof status === 'number' ? status : null;
}

/** The S3 error code (`NoSuchKey`, `AccessDenied`, ...), or null. */
export function codeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;

  const { Code, name } = error as SdkErrorShape;

  if (typeof Code === 'string') return Code;

  return typeof name === 'string' ? name : null;
}

export function isMissing(error: unknown): boolean {
  return statusOf(error) === 404;
}

export function isPreconditionFailed(error: unknown): boolean {
  return statusOf(error) === 412;
}
