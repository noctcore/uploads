// Erasure on a versioned bucket, against a real RustFS: deletePrefix removes
// every object version and delete marker under the prefix, so a purged scope
// leaves nothing readable by version id either. A plain SDK delete on a versioned
// bucket only hides the object behind a delete marker; the bytes stay as a
// noncurrent version until a lifecycle rule or a purge removes them.
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectVersionsCommand,
  PutBucketVersioningCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { objectStoreConformance, runConformance } from '@noctcore/uploads/testing';
import { Readable } from 'node:stream';
import { beforeAll, describe, expect, it } from 'vitest';

import { s3Store } from '../../src';
import {
  RUSTFS_ENDPOINT,
  bucketName,
  clientFor,
  createBucket,
  describeWith,
} from '../support/services';

async function versionsUnder(client: S3Client, bucket: string, prefix: string) {
  const found: { key: string; versionId: string; marker: boolean }[] = [];
  let keyMarker: string | undefined;
  let versionMarker: string | undefined;

  for (;;) {
    const page = await client.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: prefix,
        ...(keyMarker === undefined ? {} : { KeyMarker: keyMarker }),
        ...(versionMarker === undefined ? {} : { VersionIdMarker: versionMarker }),
      }),
    );

    for (const entry of page.Versions ?? [])
      found.push({ key: entry.Key ?? '', versionId: entry.VersionId ?? '', marker: false });

    for (const entry of page.DeleteMarkers ?? [])
      found.push({ key: entry.Key ?? '', versionId: entry.VersionId ?? '', marker: true });

    if (page.IsTruncated !== true) return found;

    keyMarker = page.NextKeyMarker;
    versionMarker = page.NextVersionIdMarker;
  }
}

const api = { describe, it };

const body = (text: string) => Readable.from([Buffer.from(text)]);

describeWith(RUSTFS_ENDPOINT, 'RustFS versioned bucket erasure', (endpoint) => {
  const client = clientFor('rustfs', endpoint);
  const bucket = bucketName();
  const store = s3Store({ client, bucket, profile: 'rustfs' });

  beforeAll(async () => {
    await createBucket(client, bucket);

    await client.send(
      new PutBucketVersioningCommand({
        Bucket: bucket,
        VersioningConfiguration: { Status: 'Enabled' },
      }),
    );
  });

  it('removes every version and delete marker under the prefix, and nothing beside it', async () => {
    await store.putStream('p/u1/a.bin', body('one'), { length: 3, contentType: 'text/plain' });
    await store.putStream('p/u1/a.bin', body('two!'), { length: 4, contentType: 'text/plain' });
    await store.putStream('p/u1/b.bin', body('bee'), { length: 3, contentType: 'text/plain' });
    await store.putStream('p/u10/keep.bin', body('keep'), { length: 4, contentType: 'text/plain' });
    // A plain delete of the SDK, the way anything outside this package hides a key.
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: 'p/u1/b.bin' }));

    const before = await versionsUnder(client, bucket, 'p/u1/');

    expect(before.filter((entry) => !entry.marker)).toHaveLength(3);
    expect(before.filter((entry) => entry.marker)).toHaveLength(1);

    const oldVersion = before.find((entry) => entry.key === 'p/u1/b.bin' && !entry.marker);

    expect(await store.deletePrefix('p/u1/')).toBe(1);
    expect(await versionsUnder(client, bucket, 'p/u1/')).toEqual([]);
    expect(await store.head('p/u1/a.bin')).toBeNull();

    // The hidden version is not readable by its id either.
    await expect(
      client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: 'p/u1/b.bin',
          VersionId: oldVersion?.versionId,
        }),
      ),
    ).rejects.toThrow();

    expect(await versionsUnder(client, bucket, 'p/u10/')).toHaveLength(1);
    expect(await store.deletePrefix('p/empty/')).toBe(0);
  });

  it('delete erases every version and delete marker of one key, and no neighbour', async () => {
    await store.putStream('k/a.bin', body('one'), { length: 3, contentType: 'text/plain' });
    await store.putStream('k/a.bin', body('two!'), { length: 4, contentType: 'text/plain' });
    await store.putStream('k/a.bin.bak', body('beside'), { length: 6, contentType: 'text/plain' });
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: 'k/gone.bin' }));
    await store.putStream('k/gone.bin', body('x'), { length: 1, contentType: 'text/plain' });
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: 'k/gone.bin' }));

    const before = await versionsUnder(client, bucket, 'k/a.bin');
    const old = before.find((entry) => entry.key === 'k/a.bin' && !entry.marker);

    expect(before.filter((entry) => entry.key === 'k/a.bin')).toHaveLength(2);

    await store.delete('k/a.bin');

    expect((await versionsUnder(client, bucket, 'k/a.bin')).map((entry) => entry.key)).toEqual([
      'k/a.bin.bak',
    ]);

    expect(await store.head('k/a.bin')).toBeNull();

    await expect(
      client.send(
        new GetObjectCommand({ Bucket: bucket, Key: 'k/a.bin', VersionId: old?.versionId }),
      ),
    ).rejects.toThrow();

    // A key already hidden behind a delete marker is erased too; a missing key resolves.
    await store.delete('k/gone.bin');
    expect(await versionsUnder(client, bucket, 'k/gone.bin')).toEqual([]);
    await expect(store.delete('k/never.bin')).resolves.toBeUndefined();
    expect(await store.head('k/a.bin.bak')).not.toBeNull();
  });

  it('pages past 1000 versions', async () => {
    for (let i = 0; i < 3; i += 1)
      await Promise.all(
        Array.from({ length: 400 }, (_, j) =>
          store.putStream(`big/${i}-${j}`, body('x'), { length: 1, contentType: 'text/plain' }),
        ),
      );

    expect(await store.deletePrefix('big/')).toBe(1200);
    expect(await versionsUnder(client, bucket, 'big/')).toEqual([]);
  }, 120_000);

  // The core's conformance suite on the versioned bucket, with the version-aware
  // probe, so the erasure case sees noncurrent versions and delete markers. The
  // presign, unsigned-write and download groups run in the main conformance suite.
  const context = {
    listAllVersions: async (prefix: string) =>
      (await versionsUnder(client, bucket, prefix)).map(
        (entry) => `${entry.key}#${entry.versionId}${entry.marker ? ' (delete marker)' : ''}`,
      ),
    skip: ['presign-binds', 'unsigned-put-refused', 'download-pins'] as const,
  };

  runConformance('rustfs versioned', objectStoreConformance(store, context), api);
});
