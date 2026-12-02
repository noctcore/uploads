// U16: a public bucket exposes every upload.
//
// A bucket policy or ACL that opens the bucket makes every staged and sealed
// object readable by anyone who can guess or list a key, whatever the app's
// own checks say.
//
// Stopped by: boot.ts (production refuses a bucket that answers as public,
//   and one whose access the credentials cannot read unless the operator
//   asserts `bucketAccess: 'private-asserted'`) and short presigned GETs.
// Learn: The attack table, U16 (/uploads/learn/attacks/#u16)
import { describe, expect, it } from 'vitest';

import {
  createUploads,
  memoryGrantStore,
  UploadsConfigError,
  type GrantStore,
  type ObjectStore,
} from '../../src';
import { bumpableFence, recordingAudit, scriptedScanner } from '../../src/testing';
import { avatarPolicy } from '../support';
import { productionStore } from '../core/production-store';

const sharedGrants = (): GrantStore =>
  Object.assign(memoryGrantStore(), { scope: 'shared' as const });

function boot(store: ObjectStore, extra: { bucketAccess?: 'checked' | 'private-asserted' } = {}) {
  const audit = recordingAudit();

  return {
    audit,
    ready: createUploads({
      environment: 'production',
      store,
      grants: sharedGrants(),
      fence: bumpableFence(),
      scanner: scriptedScanner(),
      policies: [avatarPolicy()],
      audit,
      ...extra,
    }),
  };
}

describe('U16 public-bucket-refused-in-production', () => {
  it('refuses a bucket that answers as public', async () => {
    await expect(boot(productionStore({ publicAccess: 'public' })).ready).rejects.toThrow(
      /public/u,
    );
  });

  it('refuses unreadable public access without an assertion', async () => {
    await expect(boot(productionStore({ publicAccess: 'unreadable' })).ready).rejects.toThrow(
      UploadsConfigError,
    );
  });

  it('accepts unreadable public access with private-asserted and records the assertion', async () => {
    const { ready, audit } = boot(productionStore({ publicAccess: 'unreadable' }), {
      bucketAccess: 'private-asserted',
    });

    await expect(ready).resolves.toHaveProperty('policies');
    expect(audit.ofType('config.asserted').map((event) => event.setting)).toContain('bucketAccess');
  });

  it('still refuses a bucket that answers public when private is asserted', async () => {
    await expect(
      boot(productionStore({ publicAccess: 'public' }), { bucketAccess: 'private-asserted' }).ready,
    ).rejects.toThrow(/public/u);
  });

  it('a download link is short-lived and pins type and disposition', async () => {
    const { rig, owned, PNG, presignedUpload } = await import('../support');
    const r = await rig();

    const result = await r.uploads.commit(r.avatar, {
      grant: await presignedUpload(r, PNG),
      principalId: 'user-1',
    });

    const key = owned(r, r.avatar, result.ok ? result.key : '');
    const url = new URL(await r.uploads.downloadUrl(r.avatar, key));

    expect(url.searchParams.get('response-content-type')).toBe('image/png');
    expect(url.searchParams.get('response-content-disposition')).toBe('inline');
    expect(Number(url.searchParams.get('expires'))).toBe(300);

    await expect(r.uploads.downloadUrl(r.avatar, key, { ttl: 3_600_001 })).rejects.toThrow();
  });
});
