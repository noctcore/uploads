// The core's ObjectStore conformance suite against a real RustFS, through
// both presigned binds, with every hook given and nothing skipped.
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
});
