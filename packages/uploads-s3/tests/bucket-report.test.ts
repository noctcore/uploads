// The bucket report never guesses: a rule that does not expire every staged
// object is not coverage, a refusal or an unsupported API is unreadable, an
// outage throws, and "private" needs both the policy and the ACL read.
import { describe, expect, it } from 'vitest';

import {
  aclIsPublic,
  ask,
  coversStage,
  policyAllowsEveryone,
  publicAccessOf,
} from '../src/bucket-report';
import { s3Store } from '../src';
import { networkError, s3Error, stubClient } from './support/stub-client';

const stage = 'stage/';

describe('coversStage', () => {
  it('counts only an enabled expiration whose filter is a prefix of stage/', () => {
    const expire = { Days: 1 };

    expect(
      coversStage([{ Status: 'Enabled', Filter: { Prefix: 'stage/' }, Expiration: expire }], stage),
    ).toBe(true);

    expect(coversStage([{ Status: 'Enabled', Filter: {}, Expiration: expire }], stage)).toBe(true);

    expect(coversStage([{ Status: 'Enabled', Prefix: 'st', Expiration: expire }], stage)).toBe(
      true,
    );

    for (const rule of [
      { Status: 'Disabled' as const, Filter: { Prefix: 'stage/' }, Expiration: expire },
      { Status: 'Enabled' as const, Filter: { Prefix: 'stage/avatar/' }, Expiration: expire },
      { Status: 'Enabled' as const, Filter: { Prefix: 'avatars/' }, Expiration: expire },
      { Status: 'Enabled' as const, Filter: { Tag: { Key: 'a', Value: 'b' } }, Expiration: expire },
      { Status: 'Enabled' as const, Filter: { And: { Prefix: 'stage/' } }, Expiration: expire },
      {
        Status: 'Enabled' as const,
        Filter: { Prefix: 'stage/', ObjectSizeGreaterThan: 10 },
        Expiration: expire,
      },
      {
        Status: 'Enabled' as const,
        Filter: { Prefix: 'stage/' },
        Expiration: { ExpiredObjectDeleteMarker: true },
      },
      { Status: 'Enabled' as const, Filter: { Prefix: 'stage/' }, Expiration: { Days: 0 } },
      {
        Status: 'Enabled' as const,
        Filter: { Prefix: 'stage/' },
        AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
      },
    ]) {
      expect(coversStage([rule], stage), JSON.stringify(rule)).toBe(false);
    }
  });
});

describe('ask', () => {
  it('maps a "none" code at any status to none, other refusals to unreadable, outages to a throw', async () => {
    expect(
      await ask(
        () => Promise.reject(s3Error(404, 'NoSuchLifecycleConfiguration')),
        ['NoSuchLifecycleConfiguration'],
      ),
    ).toEqual({ kind: 'none' });

    expect(
      await ask(
        () => Promise.reject(s3Error(500, 'NoSuchPublicAccessBlockConfiguration')),
        ['NoSuchPublicAccessBlockConfiguration'],
      ),
    ).toEqual({ kind: 'none' });

    for (const [status, code] of [
      [403, 'AccessDenied'],
      [405, 'MethodNotAllowed'],
      [501, 'NotImplemented'],
      [404, 'NoSuchThing'],
    ] as const) {
      expect(await ask(() => Promise.reject(s3Error(status, code)), [])).toEqual({
        kind: 'unreadable',
      });
    }

    for (const error of [
      networkError(),
      s3Error(500, 'InternalError'),
      s3Error(503, 'SlowDown'),
      s3Error(404, 'NoSuchBucket'),
    ]) {
      await expect(ask(() => Promise.reject(error), [])).rejects.toBe(error);
    }
  });
});

describe('public access', () => {
  it('reads a policy document conservatively', () => {
    const doc = (statement: object) => JSON.stringify({ Statement: [statement] });

    expect(policyAllowsEveryone(doc({ Effect: 'Allow', Principal: '*' }))).toBe(true);

    expect(policyAllowsEveryone(doc({ Effect: 'Allow', Principal: { AWS: ['arn:x', '*'] } }))).toBe(
      true,
    );

    expect(
      policyAllowsEveryone(
        JSON.stringify({ Statement: { Effect: 'Allow', Principal: { AWS: '*' } } }),
      ),
    ).toBe(true);

    expect(
      policyAllowsEveryone(doc({ Effect: 'Allow', Principal: '*', Condition: { Bool: {} } })),
    ).toBeNull();

    expect(policyAllowsEveryone(doc({ Effect: 'Deny', Principal: '*' }))).toBe(false);

    expect(
      policyAllowsEveryone(doc({ Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::1:root' } })),
    ).toBe(false);

    expect(policyAllowsEveryone('{not json')).toBeNull();
  });

  it('flags ACL grants to everyone or to every AWS account', () => {
    expect(
      aclIsPublic([
        { Grantee: { Type: 'Group', URI: 'http://acs.amazonaws.com/groups/global/AllUsers' } },
      ]),
    ).toBe(true);

    expect(
      aclIsPublic([
        {
          Grantee: {
            Type: 'Group',
            URI: 'http://acs.amazonaws.com/groups/global/AuthenticatedUsers',
          },
        },
      ]),
    ).toBe(true);

    expect(aclIsPublic([{ Grantee: { Type: 'CanonicalUser', ID: 'me' } }])).toBe(false);
  });

  it('is private only with every block switch on, or with the policy and ACL both read and neither public', () => {
    const all = {
      BlockPublicAcls: true,
      IgnorePublicAcls: true,
      BlockPublicPolicy: true,
      RestrictPublicBuckets: true,
    };

    const none = { kind: 'none' } as const;
    const unreadable = { kind: 'unreadable' } as const;
    const value = <T>(v: T) => ({ kind: 'value', value: v }) as const;

    expect(publicAccessOf(value(all), value(true), unreadable)).toBe('private');

    expect(
      publicAccessOf(value({ ...all, RestrictPublicBuckets: false }), value(true), value([])),
    ).toBe('public');

    expect(publicAccessOf(none, value(false), value([]))).toBe('private');
    expect(publicAccessOf(none, unreadable, value([]))).toBe('unreadable');
    expect(publicAccessOf(none, value(false), unreadable)).toBe('unreadable');
    expect(publicAccessOf(unreadable, unreadable, unreadable)).toBe('unreadable');
  });
});

describe('inspect', () => {
  it('answers unreadable for everything on a store that implements none of the bucket APIs', async () => {
    const notImplemented = () => {
      throw s3Error(501, 'NotImplemented');
    };

    const { client } = stubClient({
      GetBucketLifecycleConfigurationCommand: notImplemented,
      GetPublicAccessBlockCommand: notImplemented,
      GetBucketPolicyStatusCommand: notImplemented,
      GetBucketAclCommand: notImplemented,
    });

    expect(await s3Store({ client, bucket: 'b', profile: 'r2' }).inspect(stage)).toEqual({
      stageExpiration: 'unreadable',
      publicAccess: 'unreadable',
    });
  });

  it('uses the policy status on aws and the policy document on rustfs', async () => {
    const handlers = {
      GetBucketLifecycleConfigurationCommand: () => ({ Rules: [] }),
      GetPublicAccessBlockCommand: () => {
        throw s3Error(404, 'NoSuchPublicAccessBlockConfiguration');
      },
      GetBucketPolicyStatusCommand: () => ({ PolicyStatus: { IsPublic: false } }),
      GetBucketPolicyCommand: () => ({
        Policy: JSON.stringify({ Statement: [{ Effect: 'Allow', Principal: '*' }] }),
      }),
      GetBucketAclCommand: () => ({ Grants: [] }),
    };

    const aws = stubClient(handlers);
    const rustfs = stubClient(handlers);

    expect(
      (await s3Store({ client: aws.client, bucket: 'b', profile: 'aws' }).inspect(stage))
        .publicAccess,
    ).toBe('private');

    expect(
      (await s3Store({ client: rustfs.client, bucket: 'b', profile: 'rustfs' }).inspect(stage))
        .publicAccess,
    ).toBe('public');

    expect(aws.calls.map((call) => call.command)).not.toContain('GetBucketPolicyCommand');
    expect(rustfs.calls.map((call) => call.command)).not.toContain('GetBucketPolicyStatusCommand');
  });
});
