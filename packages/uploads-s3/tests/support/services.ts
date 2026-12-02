import { randomUUID } from 'node:crypto';

import { CreateBucketCommand, type S3Client } from '@aws-sdk/client-s3';
import { describe } from 'vitest';

import { createS3Client, type S3Profile } from '../../src';

export { fetchDownload, objectUrl, raw, sendPresigned, type RawResponse } from './http-client';

/**
 * Shared setup for the integration suites: the store endpoints from the
 * environment (values in .env.example, matching docker-compose.yml) and a
 * fresh bucket per suite.
 */

export const RUSTFS_ENDPOINT = process.env['RUSTFS_ENDPOINT'];
export const RUSTFS_SSE_ENDPOINT = process.env['RUSTFS_SSE_ENDPOINT'];
export const S3RVER_ENDPOINT = process.env['S3RVER_ENDPOINT'];
export const CLAMD_HOST = process.env['CLAMD_HOST'] ?? 'localhost';
export const CLAMD_PORT = Number(process.env['CLAMD_PORT'] ?? '3410');
/** docker/clamd/clamd.conf `StreamMaxLength 2M`. */
export const CLAMD_STREAM_MAX_BYTES = 2 * 1024 * 1024;
const ACCESS_KEY = process.env['S3_ACCESS_KEY'] ?? 'uploads-test';
const SECRET_KEY = process.env['S3_SECRET_KEY'] ?? 'uploads-test-secret';
const REQUIRE = process.env['UPLOADS_REQUIRE_SERVICES'] === '1';

const REQUIRED = { RUSTFS_ENDPOINT, RUSTFS_SSE_ENDPOINT, S3RVER_ENDPOINT };
const missing = Object.entries(REQUIRED).filter(([, value]) => value === undefined);

if (REQUIRE && missing.length > 0) {
  throw new Error(
    `UPLOADS_REQUIRE_SERVICES=1 but ${missing.map(([name]) => name).join(', ')} is not set.`,
  );
}

/** `describe` that skips locally when the endpoint is not configured. */
export function describeWith(
  endpoint: string | undefined,
  name: string,
  suite: (endpoint: string) => void,
): void {
  (endpoint === undefined ? describe.skip : describe)(name, () => suite(endpoint ?? ''));
}

export function clientFor(profile: S3Profile, endpoint: string): S3Client {
  return createS3Client({
    profile,
    region: 'us-east-1',
    endpoint,
    credentials:
      profile === 's3rver'
        ? { accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER' }
        : { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
  });
}

/** A bucket name no other suite uses; create it with `createBucket` in a `beforeAll`. */
export function bucketName(): string {
  return `uploads-${randomUUID().slice(0, 12)}`;
}

export async function createBucket(client: S3Client, bucket: string): Promise<void> {
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
}
