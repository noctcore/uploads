// inspect() against a real RustFS: the lifecycle rule on stage/ and public
// access are read from what the store answers, and RustFS's policy status
// (which says "not public" for a policy that lets anyone read) is not trusted.
import {
  DeleteBucketPolicyCommand,
  DeletePublicAccessBlockCommand,
  GetBucketPolicyStatusCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketPolicyCommand,
  PutObjectCommand,
  PutPublicAccessBlockCommand,
  type LifecycleRule,
} from '@aws-sdk/client-s3';
import { STAGE_PREFIX } from '@noctcore/uploads';
import { beforeAll, describe, expect, it } from 'vitest';

import { s3Store } from '../../src';
import {
  RUSTFS_ENDPOINT,
  bucketName,
  clientFor,
  createBucket,
  describeWith,
  objectUrl,
  raw,
} from '../support/services';

const stage = `${STAGE_PREFIX}/`;

describeWith(RUSTFS_ENDPOINT, 'bucket report on RustFS', (endpoint) => {
  const client = clientFor('rustfs', endpoint);

  const freshStore = async () => {
    const bucket = bucketName();

    await createBucket(client, bucket);

    return { bucket, store: s3Store({ client, bucket, profile: 'rustfs' }) };
  };

  const setRules = async (bucket: string, Rules: LifecycleRule[]) =>
    client.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: bucket,
        LifecycleConfiguration: { Rules },
      }),
    );

  const everyoneReads = (bucket: string, condition?: Record<string, unknown>) =>
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: '*',
          Action: ['s3:GetObject'],
          Resource: [`arn:aws:s3:::${bucket}/*`],
          ...(condition === undefined ? {} : { Condition: condition }),
        },
      ],
    });

  it('a new bucket: no expiration rule, private', async () => {
    const { store } = await freshStore();

    expect(await store.inspect(stage)).toEqual({
      stageExpiration: 'absent',
      publicAccess: 'private',
    });
  });

  it('an enabled expiration rule on stage/ is present; one elsewhere or disabled is not', async () => {
    const { bucket, store } = await freshStore();

    await setRules(bucket, [
      { ID: 'other', Status: 'Enabled', Filter: { Prefix: 'avatars/' }, Expiration: { Days: 1 } },
      { ID: 'off', Status: 'Disabled', Filter: { Prefix: stage }, Expiration: { Days: 1 } },
    ]);

    expect((await store.inspect(stage)).stageExpiration).toBe('absent');

    await setRules(bucket, [
      { ID: 'stage', Status: 'Enabled', Filter: { Prefix: stage }, Expiration: { Days: 1 } },
    ]);

    expect((await store.inspect(stage)).stageExpiration).toBe('present');
  });

  describe('a policy that lets anyone read', () => {
    let bucket = '';
    let store: ReturnType<typeof s3Store>;

    beforeAll(async () => {
      ({ bucket, store } = await freshStore());

      await client.send(
        new PutBucketPolicyCommand({ Bucket: bucket, Policy: everyoneReads(bucket) }),
      );

      await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: 'a.txt', Body: 'hi', ContentLength: 2 }),
      );
    });

    it('is public: an anonymous GET reads the object, and RustFS policy status says otherwise', async () => {
      expect((await raw('GET', objectUrl(endpoint, bucket, 'a.txt'), {})).status).toBe(200);

      // The store's own verdict, which the rustfs profile therefore does not use.
      const status = await client.send(new GetBucketPolicyStatusCommand({ Bucket: bucket }));

      expect(status.PolicyStatus?.IsPublic).toBe(false);
      expect((await store.inspect(stage)).publicAccess).toBe('public');
    });

    it('is private once every Block Public Access switch is on, and the store enforces it', async () => {
      await client.send(
        new PutPublicAccessBlockCommand({
          Bucket: bucket,
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: true,
            RestrictPublicBuckets: true,
          },
        }),
      );

      expect((await raw('GET', objectUrl(endpoint, bucket, 'a.txt'), {})).status).toBe(403);
      expect((await store.inspect(stage)).publicAccess).toBe('private');

      await client.send(new DeletePublicAccessBlockCommand({ Bucket: bucket }));
      expect((await store.inspect(stage)).publicAccess).toBe('public');
    });

    it('with a condition it cannot evaluate, is unreadable, never private', async () => {
      await client.send(
        new PutBucketPolicyCommand({
          Bucket: bucket,
          Policy: everyoneReads(bucket, { IpAddress: { 'aws:SourceIp': '203.0.113.0/24' } }),
        }),
      );

      expect((await store.inspect(stage)).publicAccess).toBe('unreadable');

      await client.send(new DeleteBucketPolicyCommand({ Bucket: bucket }));
      expect((await store.inspect(stage)).publicAccess).toBe('private');
    });
  });
});
