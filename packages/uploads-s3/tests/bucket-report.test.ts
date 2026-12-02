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
  stageExpirationOf,
  versioningOf,
} from '../src/bucket-report';
import { s3Store } from '../src';
import { networkError, s3Error, stubClient } from './support/stub-client';

const stage = 'stage/';
const NOW = Date.UTC(2026, 11, 2, 12);
const plain = { now: NOW, versioning: 'unversioned' } as const;
const versioned = { now: NOW, versioning: 'versioned' } as const;
const fixedClock = { now: () => NOW };

describe('coversStage', () => {
  it('counts only an enabled expiration whose filter is a prefix of stage/', () => {
    const expire = { Days: 1 };

    expect(
      coversStage(
        [{ Status: 'Enabled', Filter: { Prefix: 'stage/' }, Expiration: expire }],
        stage,
        plain,
      ),
    ).toBe(true);

    expect(coversStage([{ Status: 'Enabled', Filter: {}, Expiration: expire }], stage, plain)).toBe(
      true,
    );

    expect(
      coversStage([{ Status: 'Enabled', Prefix: 'st', Expiration: expire }], stage, plain),
    ).toBe(true);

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
      expect(coversStage([rule], stage, plain), JSON.stringify(rule)).toBe(false);
    }
  });

  it('counts a dated expiration only once its date is at or before now', () => {
    const dated = (offsetMs: number) => [
      {
        Status: 'Enabled' as const,
        Filter: { Prefix: 'stage/' },
        Expiration: { Date: new Date(NOW + offsetMs) },
      },
    ];

    expect(coversStage(dated(-86_400_000), stage, plain)).toBe(true);
    expect(coversStage(dated(0), stage, plain)).toBe(true);
    expect(coversStage(dated(1), stage, plain)).toBe(false);
    expect(coversStage(dated(73 * 365 * 86_400_000), stage, plain)).toBe(false);
  });

  it('on a versioned bucket counts only a rule that also expires noncurrent versions', () => {
    const rule = (extra: object) => [
      {
        Status: 'Enabled' as const,
        Filter: { Prefix: 'stage/' },
        Expiration: { Days: 1 },
        ...extra,
      },
    ];

    expect(coversStage(rule({}), stage, plain)).toBe(true);
    expect(coversStage(rule({}), stage, versioned)).toBe(false);

    expect(
      coversStage(rule({ NoncurrentVersionExpiration: { NoncurrentDays: 1 } }), stage, versioned),
    ).toBe(true);

    expect(
      coversStage(
        rule({ NoncurrentVersionExpiration: { NoncurrentDays: 1, NewerNoncurrentVersions: 0 } }),
        stage,
        versioned,
      ),
    ).toBe(true);

    for (const noncurrent of [
      { NoncurrentDays: 0 },
      { NewerNoncurrentVersions: 2 },
      { NoncurrentDays: 1, NewerNoncurrentVersions: 5 },
      {},
    ]) {
      expect(
        coversStage(rule({ NoncurrentVersionExpiration: noncurrent }), stage, versioned),
        JSON.stringify(noncurrent),
      ).toBe(false);
    }
  });

  it('needs the current and noncurrent expirations in the same rule: split rules fail closed', () => {
    const split = [
      { Status: 'Enabled' as const, Filter: { Prefix: 'stage/' }, Expiration: { Days: 1 } },
      {
        Status: 'Enabled' as const,
        Filter: { Prefix: 'stage/' },
        NoncurrentVersionExpiration: { NoncurrentDays: 1 },
      },
    ];

    expect(coversStage(split, stage, plain)).toBe(true);
    expect(coversStage(split, stage, versioned)).toBe(false);
  });
});

describe('stageExpirationOf', () => {
  const none = { kind: 'none' } as const;
  const unreadable = { kind: 'unreadable' } as const;
  const value = <T>(v: T) => ({ kind: 'value', value: v }) as const;

  const current = [{ Status: 'Enabled' as const, Filter: {}, Expiration: { Days: 1 } }];

  const both = [
    {
      Status: 'Enabled' as const,
      Filter: {},
      Expiration: { Days: 1 },
      NoncurrentVersionExpiration: { NoncurrentDays: 1 },
    },
  ];

  it('reads the versioning status: Enabled and Suspended keep versions', () => {
    expect(versioningOf('Enabled')).toBe('versioned');
    expect(versioningOf('Suspended')).toBe('versioned');
    expect(versioningOf(undefined)).toBe('unversioned');
  });

  it('needs the lifecycle read, and the versioning read whenever a rule could cover stage/', () => {
    expect(stageExpirationOf(unreadable, value('unversioned'), stage, NOW)).toBe('unreadable');
    expect(stageExpirationOf(none, unreadable, stage, NOW)).toBe('absent');
    expect(stageExpirationOf(value([]), unreadable, stage, NOW)).toBe('absent');
    expect(stageExpirationOf(value(current), unreadable, stage, NOW)).toBe('unreadable');
    expect(stageExpirationOf(value(both), unreadable, stage, NOW)).toBe('unreadable');
    expect(stageExpirationOf(value(current), value('unversioned'), stage, NOW)).toBe('present');
    expect(stageExpirationOf(value(current), none, stage, NOW)).toBe('present');
    expect(stageExpirationOf(value(current), value('versioned'), stage, NOW)).toBe('absent');
    expect(stageExpirationOf(value(both), value('versioned'), stage, NOW)).toBe('present');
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

  it('needs every block switch on before it trusts the block over a public policy or ACL', () => {
    const all = {
      BlockPublicAcls: true,
      IgnorePublicAcls: true,
      BlockPublicPolicy: true,
      RestrictPublicBuckets: true,
    };

    const value = <T>(v: T) => ({ kind: 'value', value: v }) as const;

    const publicAcl = [
      {
        Grantee: { Type: 'Group' as const, URI: 'http://acs.amazonaws.com/groups/global/AllUsers' },
      },
    ];

    // IgnorePublicAcls off: a public ACL is still served.
    expect(
      publicAccessOf(value({ ...all, IgnorePublicAcls: false }), value(false), value(publicAcl)),
    ).toBe('public');

    // RestrictPublicBuckets off: a public policy is still served.
    expect(
      publicAccessOf(value({ ...all, RestrictPublicBuckets: false }), value(true), value([])),
    ).toBe('public');

    for (const name of ['BlockPublicAcls', 'BlockPublicPolicy'] as const) {
      expect(
        publicAccessOf(value({ ...all, [name]: false }), value(true), value(publicAcl)),
        name,
      ).toBe('public');
    }
  });
});

describe('inspect', () => {
  it('answers unreadable for everything on a store that implements none of the bucket APIs', async () => {
    const notImplemented = () => {
      throw s3Error(501, 'NotImplemented');
    };

    const { client } = stubClient({
      GetBucketLifecycleConfigurationCommand: notImplemented,
      GetBucketVersioningCommand: notImplemented,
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
      GetBucketVersioningCommand: () => ({}),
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

  it('judges a dated rule against the store clock and a versioned bucket by its noncurrent expiry', async () => {
    const report = async (rules: object[], versioning: () => unknown) => {
      const { client } = stubClient({
        GetBucketLifecycleConfigurationCommand: () => ({ Rules: rules }),
        GetBucketVersioningCommand: versioning,
        GetPublicAccessBlockCommand: () => ({}),
        GetBucketPolicyCommand: () => {
          throw s3Error(404, 'NoSuchBucketPolicy');
        },
        GetBucketAclCommand: () => ({ Grants: [] }),
      });

      return (
        await s3Store({ client, bucket: 'b', profile: 'rustfs', clock: fixedClock }).inspect(stage)
      ).stageExpiration;
    };

    const dated = (ms: number) => [
      { Status: 'Enabled', Filter: { Prefix: 'stage/' }, Expiration: { Date: new Date(ms) } },
    ];

    const days = [{ Status: 'Enabled', Filter: { Prefix: 'stage/' }, Expiration: { Days: 1 } }];
    const unversioned = () => ({});

    expect(await report(dated(NOW - 1000), unversioned)).toBe('present');
    expect(await report(dated(NOW + 1000), unversioned)).toBe('absent');
    expect(await report(days, () => ({ Status: 'Enabled' }))).toBe('absent');
    expect(await report(days, () => ({ Status: 'Suspended' }))).toBe('absent');

    expect(
      await report([{ ...days[0], NoncurrentVersionExpiration: { NoncurrentDays: 1 } }], () => ({
        Status: 'Enabled',
      })),
    ).toBe('present');

    expect(
      await report(days, () => {
        throw s3Error(403, 'AccessDenied');
      }),
    ).toBe('unreadable');
  });
});
