// The whole lifecycle on real services: the core booted in production on a
// RustFS bucket, a browser upload through each bind, the seal and sniff on
// the sealed copy, the real clamd, a pinned download, and the two ways the
// store itself makes the seal fail closed (no lifecycle rule at boot; a copy
// that changes the ETag under SSE-S3).
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import {
  PutBucketEncryptionCommand,
  PutBucketLifecycleConfigurationCommand,
} from '@aws-sdk/client-s3';
import {
  createUploads,
  definePolicy,
  memoryGrantStore,
  mib,
  STAGE_PREFIX,
  type GrantStore,
  type Policy,
  type Uploads,
} from '@noctcore/uploads';
import { clamd } from '@noctcore/uploads/clamd';
import { beforeAll, describe, expect, it } from 'vitest';

import { s3Store, type PresignBind } from '../../src';
import {
  CLAMD_HOST,
  CLAMD_PORT,
  CLAMD_STREAM_MAX_BYTES,
  RUSTFS_ENDPOINT,
  RUSTFS_SSE_ENDPOINT,
  bucketName,
  clientFor,
  createBucket,
  describeWith,
  fetchDownload,
  sendPresigned,
} from '../support/services';

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);

const HTML = new TextEncoder().encode('<!DOCTYPE html><script>alert(1)</script>');

// The EICAR test file, joined from two halves so this source is not itself a sample.
const EICAR = new TextEncoder().encode(
  ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''),
);

const md5 = (bytes: Uint8Array) => createHash('md5').update(bytes).digest('base64');

/** A grant store the production boot accepts; one process is every replica in this test. */
function sharedGrants(): GrantStore {
  const memory = memoryGrantStore();

  return {
    scope: 'shared',
    create: async (id, record, ttlMs) => memory.create(id, record, ttlMs),
    take: async (id) => memory.take(id),
  };
}

const avatar = (shapes: ('presigned' | 'proxied')[]): Policy =>
  definePolicy('avatar', {
    prefix: 'avatars',
    types: { 'image/png': 'sniffed' },
    maxBytes: mib(1),
    shapes,
    scan: 'required',
    serve: { disposition: 'inline' },
  });

const stageRule = (bucket: string) =>
  new PutBucketLifecycleConfigurationCommand({
    Bucket: bucket,
    LifecycleConfiguration: {
      Rules: [
        {
          ID: 'stage',
          Status: 'Enabled',
          Filter: { Prefix: `${STAGE_PREFIX}/` },
          Expiration: { Days: 1 },
        },
      ],
    },
  });

const scanner = () =>
  clamd({ host: CLAMD_HOST, port: CLAMD_PORT, streamMaxBytes: CLAMD_STREAM_MAX_BYTES });

describeWith(RUSTFS_ENDPOINT, 'the lifecycle on RustFS and clamd', (endpoint) => {
  const client = clientFor('rustfs', endpoint);

  async function boot(
    presign: PresignBind,
    policy: Policy,
    options: { readonly rule?: boolean } = {},
  ): Promise<{ uploads: Uploads; store: ReturnType<typeof s3Store> }> {
    const bucket = bucketName();

    await createBucket(client, bucket);

    if (options.rule !== false) await client.send(stageRule(bucket));

    const store = s3Store({ client, bucket, profile: 'rustfs', presign });

    const uploads = await createUploads({
      environment: 'production',
      store,
      grants: sharedGrants(),
      fence: { off: 'integration test without sessions' },
      scanner: scanner(),
      policies: [policy],
    });

    return { uploads, store };
  }

  it('refuses to boot in production on a bucket with no expiration rule on stage/', async () => {
    await expect(boot('signed-put', avatar(['presigned']), { rule: false })).rejects.toThrow(
      /expiration rule/u,
    );
  });

  for (const presign of ['signed-put', 'post-policy'] as const) {
    describe(`a browser upload through ${presign}`, () => {
      const policy = avatar(['presigned']);
      let uploads: Uploads;
      let store: ReturnType<typeof s3Store>;

      beforeAll(async () => {
        ({ uploads, store } = await boot(presign, policy));
      });

      const upload = async (bytes: Uint8Array) => {
        const intent = await uploads.intent(policy, {
          principalId: 'user-1',
          scope: 'u1',
          size: bytes.length,
          type: 'image/png',
          md5: md5(bytes),
        });

        if (!intent.ok) throw new Error(`intent refused: ${intent.reason}`);
        if (intent.upload.kind === 'proxied') throw new Error('expected a presigned upload');

        const sent = await sendPresigned(intent.upload, { body: bytes });

        expect(sent.status, sent.body).toBeLessThan(300);

        return uploads.commit(policy, { grant: intent.grant, principalId: 'user-1' });
      };

      it('seals a PNG to a server-minted key, removes the staged object, serves it pinned', async () => {
        const result = await upload(PNG);

        expect(result).toMatchObject({ ok: true, size: PNG.length, type: 'image/png' });

        if (!result.ok) return;

        expect(result.key).toMatch(/^avatars\/u1\/[0-9a-f-]{36}\.png$/u);
        expect((await store.head(result.key))?.contentType).toBe('image/png');
        expect((await store.list(`${STAGE_PREFIX}/`, 10)).objects).toEqual([]);

        const owned = uploads.parseKey(policy, result.key)?.ownedBy('u1');

        if (owned === null || owned === undefined) throw new Error('the sealed key does not parse');

        const served = await fetchDownload(await uploads.downloadUrl(policy, owned));

        expect(served.status).toBe(200);
        expect(served.headers['content-type']).toBe('image/png');
      });

      it('refuses HTML declared as a PNG and keeps nothing', async () => {
        const result = await upload(HTML);

        expect(result).toEqual({ ok: false, reason: 'signature' });

        expect((await store.list('avatars/', 10)).objects.map((o) => o.key)).not.toContainEqual(
          expect.stringMatching(/\.html$/u),
        );
      });

      it('refuses a PNG carrying the EICAR test file, found by the real clamd', async () => {
        const before = (await store.list('avatars/', 100)).objects.length;
        const result = await upload(new Uint8Array([...PNG, ...EICAR]));

        expect(result).toEqual({ ok: false, reason: 'infected' });
        expect((await store.list('avatars/', 100)).objects.length).toBe(before);
        expect((await store.list(`${STAGE_PREFIX}/`, 10)).objects).toEqual([]);
      });
    });
  }

  it('a proxied upload streams to the store and seals', async () => {
    const policy = avatar(['proxied']);
    const { uploads, store } = await boot('signed-put', policy);

    const intent = await uploads.intent(policy, {
      principalId: 'user-1',
      scope: 'u1',
      size: PNG.length,
      type: 'image/png',
    });

    if (!intent.ok) throw new Error(`intent refused: ${intent.reason}`);

    const result = await uploads.receive(policy, {
      grant: intent.grant,
      contentType: 'application/octet-stream',
      contentLength: PNG.length,
      body: Readable.from([Buffer.from(PNG)]),
    });

    expect(result).toMatchObject({ ok: true, type: 'image/png' });

    const key = result.ok ? result.key : 'not sealed';

    expect((await store.head(key))?.size).toBe(PNG.length);
  });
});

describeWith(RUSTFS_SSE_ENDPOINT, 'SSE-S3 on RustFS', (endpoint) => {
  const client = clientFor('rustfs', endpoint);

  it('a copy gets a new ETag, so the seal refuses every upload as changed (fails closed)', async () => {
    const bucket = bucketName();

    await createBucket(client, bucket);
    await client.send(stageRule(bucket));

    await client.send(
      new PutBucketEncryptionCommand({
        Bucket: bucket,
        ServerSideEncryptionConfiguration: {
          Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
        },
      }),
    );

    const policy = avatar(['presigned']);
    const store = s3Store({ client, bucket, profile: 'rustfs' });

    const uploads = await createUploads({
      environment: 'production',
      store,
      grants: sharedGrants(),
      fence: { off: 'integration test without sessions' },
      scanner: scanner(),
      policies: [policy],
    });

    // The store itself: same bytes, another ETag on the copy.
    const staged = await store.putStream(
      `${STAGE_PREFIX}/probe`,
      Readable.from([Buffer.from(PNG)]),
      {
        length: PNG.length,
        contentType: 'application/octet-stream',
      },
    );

    const copied = await store.copy(`${STAGE_PREFIX}/probe`, 'probe/copy.png', {
      ifMatch: staged.etag,
      contentType: 'image/png',
    });

    expect(copied).not.toBe('changed');
    expect((copied as { etag: string }).etag).not.toBe(staged.etag);

    const intent = await uploads.intent(policy, {
      principalId: 'user-1',
      scope: 'u1',
      size: PNG.length,
      type: 'image/png',
      md5: md5(PNG),
    });

    if (!intent.ok || intent.upload.kind === 'proxied')
      throw new Error('expected a presigned intent');

    expect((await sendPresigned(intent.upload, { body: PNG })).status).toBe(200);

    expect(await uploads.commit(policy, { grant: intent.grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'changed',
    });

    expect((await store.list('avatars/', 10)).objects).toEqual([]);
  });
});
