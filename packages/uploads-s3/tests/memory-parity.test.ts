// The memory store stands in for the S3 store in a consumer's tests. It drifts
// when nothing ties the two: other header names at presign, or a tampered
// upload that one refuses and the other stores. So the headers are compared
// with each other, and the signed PUT cases the real stores answer run here too.
import { createHash } from 'node:crypto';

import { memoryObjectStore } from '@noctcore/uploads';
import { runConformance } from '@noctcore/uploads/testing';
import { describe, expect, it } from 'vitest';

import { createS3Client, s3Store } from '../src';
import { signedPutCases } from './support/signed-put-cases';

const real = s3Store({
  client: createS3Client({
    profile: 'rustfs',
    region: 'us-east-1',
    endpoint: 'http://127.0.0.1:9',
    credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
  }),
  bucket: 'b',
  profile: 'rustfs',
  presign: 'signed-put',
});

const memory = memoryObjectStore();

it('hands out the same signed PUT headers as the S3 store', async () => {
  const body = new TextEncoder().encode('png bytes');

  const request = {
    key: 'stage/a',
    size: body.length,
    contentType: 'image/png',
    md5: createHash('md5').update(body).digest('base64'),
    expiresInSeconds: 60,
  };

  const [fromS3, fromMemory] = await Promise.all([real.presign(request), memory.presign(request)]);

  if (fromS3.kind !== 'put' || fromMemory.kind !== 'put') throw new Error('expected two PUTs');

  expect(fromMemory.headers).toStrictEqual(fromS3.headers);
});

// The first case reads the SigV4 query, which only a real presigned URL has.
runConformance(
  'memory store, header by header',
  signedPutCases(memory, 'stage', (upload, input) => memory.send(upload, input)).filter(
    ({ name }) => !name.startsWith('signs every bind header'),
  ),
  { describe, it },
);
