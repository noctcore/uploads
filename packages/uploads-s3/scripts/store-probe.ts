/**
 * The owner-run store probe: the core's ObjectStore conformance suite, and
 * for a signed PUT store the header-by-header bind cases, against a real
 * bucket whose credentials come from the environment. CI has no R2 or AWS
 * credentials, so this is how a profile that CI cannot reach is proved before
 * a release (RELEASING.md, "The R2 probe").
 *
 * The mistake it exists for is shipping a profile whose bind was only ever
 * read in the store's docs: "R2 refuses an oversized signed PUT" is a claim
 * until R2 itself has refused one.
 *
 *   PROBE_PROFILE=r2 PROBE_ENDPOINT=https://<account>.r2.cloudflarestorage.com \
 *   PROBE_BUCKET=<empty throwaway bucket> PROBE_ACCESS_KEY_ID=... \
 *   PROBE_SECRET_ACCESS_KEY=... bun run --filter @noctcore/uploads-s3 probe
 *
 * Optional: PROBE_REGION (default `auto` for r2, `us-east-1` otherwise),
 * PROBE_PRESIGN (`post-policy` or `signed-put`, default the profile's).
 * Everything it writes is under `store-probe-<id>/` and deleted at the end.
 * Exit code 0 only when every case passed.
 */
import { randomUUID } from 'node:crypto';

import { GetBucketVersioningCommand } from '@aws-sdk/client-s3';
import { objectStoreConformance, type ConformanceCase } from '@noctcore/uploads/testing';

import { createS3Client, s3Store, type PresignBind, type S3Profile } from '../src';
import { codeOf, statusOf } from '../src/errors';
import { fetchDownload, raw, sendPresigned } from '../tests/support/http-client';
import { signedPutCases } from '../tests/support/signed-put-cases';

function required(name: string): string {
  const value = process.env[name];

  if (value === undefined || value === '') {
    console.error(`${name} is required (see the comment at the top of scripts/store-probe.ts)`);
    process.exit(2);
  }

  return value;
}

const profile = required('PROBE_PROFILE') as S3Profile;
const bucket = required('PROBE_BUCKET');
const endpoint = process.env['PROBE_ENDPOINT'];
const presign = process.env['PROBE_PRESIGN'] as PresignBind | undefined;
const prefix = `store-probe-${randomUUID().slice(0, 8)}`;

const client = createS3Client({
  profile,
  region: process.env['PROBE_REGION'] ?? (profile === 'r2' ? 'auto' : 'us-east-1'),
  ...(endpoint === undefined || endpoint === '' ? {} : { endpoint }),
  credentials: {
    accessKeyId: required('PROBE_ACCESS_KEY_ID'),
    secretAccessKey: required('PROBE_SECRET_ACCESS_KEY'),
  },
});

const store = s3Store({
  client,
  bucket,
  profile,
  ...(presign === undefined ? {} : { presign }),
});

/** The object's URL with no signature at all: a presigned GET with its query removed. */
async function unsignedUrl(key: string): Promise<string> {
  const url = new URL(
    await store.downloadUrl(key, {
      contentType: 'application/octet-stream',
      contentDisposition: 'attachment',
      expiresInSeconds: 60,
    }),
  );

  url.search = '';

  return url.toString();
}

const cases: ConformanceCase[] = [
  ...objectStoreConformance(store, {
    prefix,
    send: sendPresigned,
    sendUnsigned: async (key, body) =>
      raw('PUT', await unsignedUrl(key), { 'Content-Length': String(body.length) }, body),
    fetchDownload,
  }),
  ...(store.capabilities.presign === 'signed-put' ? signedPutCases(store, prefix) : []),
];

console.log(
  `store probe: profile ${profile}, bind ${store.capabilities.presign}, bucket ${bucket}, prefix ${prefix}/`,
);

let passed = 0;
let failed = 0;

for (const testCase of cases) {
  try {
    await testCase.run();
    passed += 1;
    console.log(`ok    ${testCase.name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL  ${testCase.name}:`, error);
  }
}

// inspect() reads the versioning status on every call; a store that answers
// it with an error (a 501, a 403) makes stageExpiration unreadable whenever a
// lifecycle rule could cover stage/. Record the raw answer.
try {
  const versioning = await client.send(new GetBucketVersioningCommand({ Bucket: bucket }));

  console.log(`GetBucketVersioning: Status ${versioning.Status ?? '(none: never versioned)'}`);
} catch (error) {
  console.log(
    `GetBucketVersioning: HTTP ${statusOf(error) ?? 'no response'} ${codeOf(error) ?? ''}`.trimEnd(),
  );
}

try {
  console.log(`inspect('stage/'): ${JSON.stringify(await store.inspect('stage/'))}`);
  passed += 1;
} catch (error) {
  failed += 1;
  console.log('FAIL  inspect:', error);
}

try {
  console.log(
    `cleanup: deleted ${await store.deletePrefix(`${prefix}/`)} object(s) under ${prefix}/`,
  );
} catch (error) {
  console.log(`cleanup failed, delete ${prefix}/ by hand:`, error);
}

console.log(`store probe: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
