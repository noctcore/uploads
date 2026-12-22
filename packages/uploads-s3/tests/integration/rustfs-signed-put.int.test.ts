// The signed PUT bind against a real RustFS, header by header (the cases are
// shared with the owner-run R2 probe in scripts/store-probe.ts).
import { randomUUID } from 'node:crypto';

import { md5Base64 } from '@noctcore/uploads/browser';
import { runConformance } from '@noctcore/uploads/testing';
import { beforeAll, describe, expect, it } from 'vitest';

import { s3Store } from '../../src';
import {
  RUSTFS_ENDPOINT,
  bucketName,
  clientFor,
  createBucket,
  describeWith,
} from '../support/services';
import { sendPresigned } from '../support/http-client';
import { signedPutCases } from '../support/signed-put-cases';

describeWith(RUSTFS_ENDPOINT, 'signed PUT on RustFS', (endpoint) => {
  const client = clientFor('rustfs', endpoint);
  const bucket = bucketName();
  const store = s3Store({ client, bucket, profile: 'rustfs', presign: 'signed-put' });

  beforeAll(async () => createBucket(client, bucket));

  it('accepts a PUT signed with the MD5 the browser helper computes', async () => {
    const body = new TextEncoder().encode('\u0089PNG hashed the way a browser hashes it');

    const upload = await store.presign({
      key: `stage/browser-md5/${randomUUID()}`,
      size: body.length,
      contentType: 'image/png',
      md5: await md5Base64(new Blob([body])),
      expiresInSeconds: 60,
    });

    const response = await sendPresigned(upload, { body });

    expect(response.status, response.body).toBe(200);
  });

  runConformance('header by header', signedPutCases(store, 'stage'), { describe, it });
});
