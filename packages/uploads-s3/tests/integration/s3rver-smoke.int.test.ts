// A smoke test of the s3rver profile, NOT a conformance run: s3rver accepts
// unsigned writes and ignores conditional headers, so the hostile cases would
// fail on it by design. This proves only that local development works: the
// basic calls, a presigned POST, a sealed upload in development, and that the
// store says what it does not enforce (which production refuses at boot).
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import {
  createUploads,
  definePolicy,
  memoryGrantStore,
  mib,
  STAGE_PREFIX,
} from '@noctcore/uploads';
import { expect, it } from 'vitest';

import { s3Store } from '../../src';
import { S3RVER_ENDPOINT, clientFor, describeWith, sendPresigned } from '../support/services';

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);

describeWith(S3RVER_ENDPOINT, 's3rver smoke (not a conformance run)', (endpoint) => {
  // The bucket docker-compose.yml creates (BUCKETS).
  const store = s3Store({
    client: clientFor('s3rver', endpoint),
    bucket: 'uploads-dev',
    profile: 's3rver',
  });

  const base = `smoke-${Date.now()}`;

  it('declares that it enforces nothing and is for development only', () => {
    expect(store.capabilities).toMatchObject({
      enforcesSignatures: false,
      conditionalCopy: false,
      developmentOnly: true,
    });
  });

  it('puts, heads, reads, copies, lists and deletes', async () => {
    const key = `${base}/a.bin`;

    const { etag } = await store.putStream(key, Readable.from([Buffer.from(PNG)]), {
      length: PNG.length,
      contentType: 'application/octet-stream',
    });

    expect((await store.head(key))?.size).toBe(PNG.length);
    expect(await store.readRange(key, 8, etag)).toEqual(PNG.subarray(0, 8));

    expect(
      await store.copy(key, `${base}/b.png`, { ifMatch: etag, contentType: 'image/png' }),
    ).not.toBe('changed');

    expect((await store.list(`${base}/`, 10)).objects.map((object) => object.key)).toEqual([
      `${base}/a.bin`,
      `${base}/b.png`,
    ]);

    expect(await store.deletePrefix(`${base}/`)).toBe(2);
  });

  it('takes a presigned POST and seals it in development', async () => {
    const policy = definePolicy('avatar', {
      prefix: 'avatars',
      types: { 'image/png': 'sniffed' },
      maxBytes: mib(1),
      shapes: ['presigned'],
      scan: { off: 'smoke test' },
    });

    const uploads = await createUploads({
      environment: 'development',
      store,
      grants: memoryGrantStore(),
      fence: { off: 'smoke test' },
      scanner: { off: 'smoke test' },
      policies: [policy],
    });

    const intent = await uploads.intent(policy, {
      principalId: 'dev',
      scope: 'dev',
      size: PNG.length,
      type: 'image/png',
      md5: createHash('md5').update(PNG).digest('base64'),
    });

    if (!intent.ok || intent.upload.kind !== 'post') throw new Error('expected a presigned POST');

    expect((await sendPresigned(intent.upload, { body: PNG })).status).toBeLessThan(300);

    const result = await uploads.commit(policy, { grant: intent.grant, principalId: 'dev' });

    expect(result).toMatchObject({ ok: true, type: 'image/png' });
    expect((await store.list(`${STAGE_PREFIX}/`, 10)).objects).toEqual([]);
  });
});
