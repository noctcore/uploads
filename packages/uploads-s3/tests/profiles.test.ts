// What each profile declares, and the boot refusals the declarations drive:
// the s3rver profile never boots in production, R2 never claims a POST policy.
import {
  createUploads,
  definePolicy,
  memoryGrantStore,
  mib,
  UploadsConfigError,
  type GrantStore,
} from '@noctcore/uploads';
import { describe, expect, it } from 'vitest';

import {
  createS3Client,
  profileCapabilities,
  s3Store,
  S3_SINGLE_PUT_LIMIT,
  type S3Profile,
} from '../src';

const client = (profile: S3Profile) =>
  createS3Client({
    profile,
    region: 'us-east-1',
    endpoint: 'http://127.0.0.1:9',
    credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
  });

describe('profiles', () => {
  it('declare the bind each store enforces', () => {
    expect(profileCapabilities('aws')).toEqual({
      presign: 'post-policy',
      conditionalCopy: true,
      enforcesSignatures: true,
      maxObjectBytes: S3_SINGLE_PUT_LIMIT,
      developmentOnly: false,
    });

    expect(profileCapabilities('r2').presign).toBe('signed-put');
    expect(profileCapabilities('rustfs').presign).toBe('signed-put');
    expect(profileCapabilities('rustfs', { presign: 'post-policy' }).presign).toBe('post-policy');
    expect(profileCapabilities('aws', { presign: 'signed-put' }).presign).toBe('signed-put');

    expect(profileCapabilities('s3rver')).toMatchObject({
      enforcesSignatures: false,
      conditionalCopy: false,
      developmentOnly: true,
    });
  });

  it('refuse a bind the store does not have, an unknown profile and an impossible size', () => {
    expect(() => profileCapabilities('r2', { presign: 'post-policy' })).toThrow(UploadsConfigError);
    expect(() => profileCapabilities('minio' as S3Profile)).toThrow(/unknown S3 profile/u);

    expect(() => profileCapabilities('aws', { maxObjectBytes: S3_SINGLE_PUT_LIMIT + 1 })).toThrow(
      /single PutObject/u,
    );

    expect(() => profileCapabilities('aws', { maxObjectBytes: 0 })).toThrow(UploadsConfigError);
  });

  it('createS3Client refuses a missing region and a non-positive timeout', () => {
    const base = {
      profile: 'aws' as const,
      credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
    };

    expect(() => createS3Client({ ...base, region: '' })).toThrow(/region/u);

    expect(() => createS3Client({ ...base, region: 'eu-west-1', socketTimeoutMs: 0 })).toThrow(
      /socketTimeoutMs/u,
    );
  });
});

describe('production boot', () => {
  const policy = definePolicy('avatar', {
    prefix: 'avatars',
    types: { 'image/png': 'sniffed' },
    maxBytes: mib(1),
    shapes: ['presigned'],
    scan: { off: 'test' },
  });

  const shared: GrantStore = { scope: 'shared', create: async () => true, take: async () => null };

  const boot = (profile: S3Profile, environment: 'production' | 'development') =>
    createUploads({
      environment,
      store: s3Store({ client: client(profile), bucket: 'b', profile }),
      grants: environment === 'production' ? shared : memoryGrantStore(),
      fence: { off: 'test' },
      scanner: { off: 'test' },
      policies: [policy],
      lifecycle: 'external',
      bucketAccess: 'private-asserted',
    });

  it('refuses the s3rver profile in production, and boots it in development', async () => {
    await expect(boot('s3rver', 'production')).rejects.toThrow(
      /development store|unsigned writes/u,
    );

    await expect(boot('s3rver', 'development')).resolves.toHaveProperty('intent');
  });

  it('boots the enforcing profiles in production when the operator asserts the bucket checks', async () => {
    for (const profile of ['aws', 'r2', 'rustfs'] as const) {
      await expect(boot(profile, 'production')).resolves.toHaveProperty('intent');
    }
  });
});
