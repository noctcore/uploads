// The core's ObjectStore conformance suite against a real RustFS, through
// both presigned binds, with every hook given and nothing skipped.
import { randomUUID } from 'node:crypto';

import { objectStoreConformance, runConformance } from '@noctcore/uploads/testing';
import { beforeAll, describe, expect, it } from 'vitest';

import { s3Store } from '../../src';
import {
  RUSTFS_ENDPOINT,
  bucketName,
  clientFor,
  createBucket,
  describeWith,
  fetchDownload,
  objectUrl,
  raw,
  sendPresigned,
} from '../support/services';

const api = { describe, it };

describeWith(RUSTFS_ENDPOINT, 'RustFS conformance', (endpoint) => {
  const client = clientFor('rustfs', endpoint);
  const bucket = bucketName();

  beforeAll(async () => createBucket(client, bucket));

  const context = {
    send: sendPresigned,
    sendUnsigned: async (key: string, body: Uint8Array) =>
      raw('PUT', objectUrl(endpoint, bucket, key), { 'Content-Length': String(body.length) }, body),
    fetchDownload,
  };

  for (const presign of ['signed-put', 'post-policy'] as const) {
    const store = s3Store({ client, bucket, profile: 'rustfs', presign });

    it(`(${presign}) skips nothing`, () => {
      expect(objectStoreConformance.skipped(store, context)).toEqual([]);
    });

    runConformance(`rustfs (${presign})`, objectStoreConformance(store, context), api);
  }

  // The memory store matches POST field names in any casing; this is the real
  // store that claim rests on. The client replaces the field, so a store that
  // compared names by casing would find no Content-Type in either request.
  it.each([
    ['content-type', 'image/png', 204],
    ['content-type', 'image/svg+xml', 400],
  ])('(post-policy) reads a field named %s with %s', async (name, value, status) => {
    const store = s3Store({ client, bucket, profile: 'rustfs', presign: 'post-policy' });
    const body = new TextEncoder().encode('png bytes');
    const key = `post-fields/${randomUUID()}`;

    const upload = await store.presign({
      key,
      size: body.length,
      contentType: 'image/png',
      md5: null,
      expiresInSeconds: 60,
    });

    const response = await sendPresigned(upload, { body, fields: { [name]: value } });

    expect(response.status, response.body).toBe(status);
    expect((await store.head(key))?.size ?? null).toBe(status === 204 ? body.length : null);
  });
});
