/**
 * The one place an S3Client for the store is built.
 *
 * The mistakes it exists for: a client with no timeouts (a stalled store
 * holds a request, and the grant it spent, forever), a total request timeout
 * that cuts off a large upload that is still moving, and the SDK's default
 * flexible checksums, which add an `x-amz-checksum-crc32` of an EMPTY body to
 * every presigned PUT (the browser's real body then fails it) and frame a
 * streaming PUT as `aws-chunked` with a trailer some stores do not speak.
 * The budgets here are connection and socket INACTIVITY, and checksums are
 * computed only where an operation requires one.
 */
import { S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import { UploadsConfigError } from '@noctcore/uploads';

import { profileUsesPathStyle, type S3Profile } from './profiles';

/** Default time allowed to open a connection to the store. */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 5000;
/** Default time a socket may sit idle (no byte either way) before the request fails. */
export const DEFAULT_SOCKET_TIMEOUT_MS = 60_000;

export interface S3ClientOptions {
  /** Picks the URL style the store expects (path-style for RustFS and s3rver). */
  readonly profile: S3Profile;
  /** The signing region; `auto` for R2. */
  readonly region: string;
  /** The store's endpoint; omit for AWS S3. R2: `https://<account>.r2.cloudflarestorage.com`. */
  readonly endpoint?: string;
  readonly credentials: NonNullable<S3ClientConfig['credentials']>;
  /** Overrides the profile's URL style. */
  readonly forcePathStyle?: boolean;
  /** Default 5 s. */
  readonly connectionTimeoutMs?: number;
  /** Socket inactivity budget. Default 60 s. */
  readonly socketTimeoutMs?: number;
}

function positiveMs(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new UploadsConfigError(`${name} must be a positive whole number of ms, got ${value}`);

  return value;
}

export function createS3Client(options: S3ClientOptions): S3Client {
  if (typeof options.region !== 'string' || options.region === '')
    throw new UploadsConfigError('region is required (auto for R2)');

  return new S3Client({
    region: options.region,
    ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
    credentials: options.credentials,
    forcePathStyle: options.forcePathStyle ?? profileUsesPathStyle(options.profile),
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: {
      connectionTimeout: positiveMs(
        options.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS,
        'connectionTimeoutMs',
      ),
      socketTimeout: positiveMs(
        options.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS,
        'socketTimeoutMs',
      ),
    },
  });
}
