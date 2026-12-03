// The S3 store's reading of store answers, against a stub client: only a 404
// is missing, only a 412 or another ETag is 'changed', and every outage
// throws; reads stop at the asked length; listings and prefix deletes never
// claim more than the store answered.
import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { s3Store } from '../src';
import { networkError, s3Error, stubClient, type Handler } from './support/stub-client';

const ETAG = '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"';
const OTHER = '"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"';

function storeWith(handlers: Record<string, Handler>) {
  const stub = stubClient(handlers);

  return { ...stub, store: s3Store({ client: stub.client, bucket: 'b', profile: 'rustfs' }) };
}

const fail = (error: Error) => () => {
  throw error;
};

describe('head', () => {
  it('answers null for a 404 and the metadata otherwise', async () => {
    const date = new Date();

    expect(
      await storeWith({ HeadObjectCommand: fail(s3Error(404, 'NotFound')) }).store.head('k'),
    ).toBeNull();

    expect(
      await storeWith({
        HeadObjectCommand: () => ({
          ContentLength: 3,
          ETag: ETAG,
          LastModified: date,
          ContentType: 'image/png',
        }),
      }).store.head('k'),
    ).toEqual({ size: 3, etag: ETAG, lastModified: date, contentType: 'image/png' });
  });

  it('throws for a 403, a 500 and a network failure, never answers missing', async () => {
    for (const error of [
      s3Error(403, 'AccessDenied'),
      s3Error(500, 'InternalError'),
      networkError(),
    ]) {
      await expect(storeWith({ HeadObjectCommand: fail(error) }).store.head('k')).rejects.toBe(
        error,
      );
    }
  });
});

describe('pinned reads', () => {
  it("answer 'changed' for a 412, a 404 and a response carrying another ETag", async () => {
    for (const handler of [
      fail(s3Error(412, 'PreconditionFailed')),
      fail(s3Error(404, 'NoSuchKey')),
      () => ({ ETag: OTHER, Body: Readable.from([Buffer.from('xx')]) }),
    ]) {
      const { store } = storeWith({ GetObjectCommand: handler });

      expect(await store.readRange('k', 4, ETAG)).toBe('changed');
      expect(await store.open('k', ETAG)).toBe('changed');
    }
  });

  it('throw for any other failure', async () => {
    const error = s3Error(403, 'AccessDenied');
    const { store } = storeWith({ GetObjectCommand: fail(error) });

    await expect(store.readRange('k', 4, ETAG)).rejects.toBe(error);
    await expect(store.open('k', ETAG)).rejects.toBe(error);
  });

  it('readRange asks for the range pinned to the ETag and stops at length when the store sends more', async () => {
    let pulled = 0;

    // A store that ignores the Range and sends 64 KiB.
    const endless = new Readable({
      read() {
        pulled += 1;
        this.push(pulled > 4096 ? null : Buffer.alloc(16, 7));
      },
    });

    const { store, calls } = storeWith({ GetObjectCommand: () => ({ ETag: ETAG, Body: endless }) });
    const bytes = await store.readRange('k', 20, ETAG);

    expect(calls[0]?.input).toMatchObject({ Range: 'bytes=0-19', IfMatch: ETAG });
    expect((bytes as Uint8Array).length).toBe(20);
    expect(endless.destroyed).toBe(true);
    expect(pulled).toBeLessThan(5);
  });

  it('reads an empty object whole when its range is unsatisfiable', async () => {
    const { store, calls } = storeWith({
      GetObjectCommand: (input) => {
        if (input['Range'] !== undefined) throw s3Error(416, 'InvalidRange');

        return { ETag: ETAG, Body: Readable.from([]) };
      },
    });

    expect(await store.readRange('k', 64, ETAG)).toEqual(new Uint8Array());
    expect(calls[1]?.input).toMatchObject({ IfMatch: ETAG });
  });
});

describe('copy', () => {
  it('sends the source pin, replaces the metadata with the new type and encodes the source', async () => {
    const { store, calls } = storeWith({
      CopyObjectCommand: () => ({ CopyObjectResult: { ETag: ETAG } }),
    });

    expect(
      await store.copy('stage/a b/c', 'avatars/u/x.png', {
        ifMatch: ETAG,
        contentType: 'image/png',
      }),
    ).toEqual({
      etag: ETAG,
    });

    expect(calls[0]?.input).toMatchObject({
      CopySource: 'b/stage/a%20b/c',
      CopySourceIfMatch: ETAG,
      MetadataDirective: 'REPLACE',
      ContentType: 'image/png',
    });
  });

  it("answers 'changed' for a 412 or a missing source, and throws otherwise", async () => {
    for (const status of [412, 404]) {
      const { store } = storeWith({ CopyObjectCommand: fail(s3Error(status, 'X')) });

      expect(await store.copy('a', 'b', { ifMatch: ETAG, contentType: 'image/png' })).toBe(
        'changed',
      );
    }

    const error = networkError();

    await expect(
      storeWith({ CopyObjectCommand: fail(error) }).store.copy('a', 'b', {
        ifMatch: ETAG,
        contentType: 'image/png',
      }),
    ).rejects.toBe(error);
  });
});

describe('putStream', () => {
  const drainingPut: Handler = (input) =>
    new Promise((resolve, reject) => {
      const body = input['Body'] as Readable;

      body.on('error', reject);
      body.on('data', () => undefined);
      body.on('end', () => resolve({ ETag: ETAG }));
    });

  it('stores exactly the declared length and answers the ETag', async () => {
    const { store, calls } = storeWith({ PutObjectCommand: drainingPut });

    expect(
      await store.putStream('k', Readable.from([Buffer.from('abcd')]), {
        length: 4,
        contentType: 'text/plain',
      }),
    ).toEqual({ etag: ETAG });

    expect(calls[0]?.input).toMatchObject({ ContentLength: 4, ContentType: 'text/plain' });
  });

  for (const [name, chunks, length] of [
    ['longer', ['abcdefgh'], 4],
    ['shorter', ['ab'], 4],
  ] as const) {
    it(`rejects a body ${name} than declared and deletes the key in case the store kept it`, async () => {
      const { store, calls } = storeWith({
        PutObjectCommand: drainingPut,
        DeleteObjectCommand: () => ({}),
      });

      await expect(
        store.putStream('k', Readable.from(chunks.map((chunk) => Buffer.from(chunk))), {
          length,
          contentType: 'text/plain',
        }),
      ).rejects.toThrow(name === 'longer' ? /longer/u : /shorter/u);

      expect(calls.map((call) => call.command)).toContain('DeleteObjectCommand');
    });
  }

  it('deletes the key when the store fails after the body went out (a lost response)', async () => {
    const error = networkError();

    const { store, calls } = storeWith({
      PutObjectCommand: async (input) => {
        await drainingPut(input);

        throw error;
      },
      DeleteObjectCommand: () => ({}),
    });

    await expect(
      store.putStream('k', Readable.from([Buffer.from('abcd')]), { length: 4, contentType: 'x/y' }),
    ).rejects.toBe(error);

    expect(calls.at(-1)).toMatchObject({ command: 'DeleteObjectCommand', input: { Key: 'k' } });
  });

  it('keeps the put error when the cleanup delete fails too, with the delete error attached', async () => {
    const putError = s3Error(400, 'BadDigest');
    const deleteError = networkError();

    const { store } = storeWith({
      PutObjectCommand: async (input) => {
        await drainingPut(input);

        throw putError;
      },
      DeleteObjectCommand: () => {
        throw deleteError;
      },
    });

    const failure: unknown = await store
      .putStream('k', Readable.from([Buffer.from('abcd')]), { length: 4, contentType: 'x/y' })
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).cause).toBe(putError);
    expect((failure as AggregateError).errors).toEqual([putError, deleteError]);

    expect((failure as AggregateError).message).toMatch(
      /^BadDigest \(and deleting k after it failed: connect ECONNREFUSED/u,
    );
  });
});

describe('list', () => {
  const objects = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      Key: `p/${String(from + i).padStart(5, '0')}`,
      Size: 1,
      LastModified: new Date(0),
    }));

  it('pages past 1000 keys up to the limit and reports the rest as truncated', async () => {
    const { store, calls } = storeWith({
      ListObjectsV2Command: (input) => {
        const page = input['ContinuationToken'] === undefined ? 0 : 1;

        return {
          Contents: objects(page * 1000, Number(input['MaxKeys'])),
          IsTruncated: true,
          NextContinuationToken: 'next',
        };
      },
    });

    const listing = await store.list('p/', 1500);

    expect(listing.objects).toHaveLength(1500);
    expect(listing.truncated).toBe(true);
    expect(calls.map((call) => call.input['MaxKeys'])).toEqual([1000, 500]);
  });

  it('passes startAfter on the first page only and says not truncated at the end', async () => {
    const { store, calls } = storeWith({
      ListObjectsV2Command: () => ({ Contents: objects(0, 2), IsTruncated: false }),
    });

    expect((await store.list('p/', 10, 'p/a')).truncated).toBe(false);
    expect(calls[0]?.input).toMatchObject({ Prefix: 'p/', StartAfter: 'p/a', MaxKeys: 10 });
  });

  it('throws when the store says truncated with no continuation token', async () => {
    const { store } = storeWith({
      ListObjectsV2Command: () => ({ Contents: objects(0, 1), IsTruncated: true }),
    });

    await expect(store.list('p/', 10)).rejects.toThrow(/continuation token/u);
  });
});

describe('delete', () => {
  it('deletes the one key on an unversioned bucket', async () => {
    const { store, calls } = storeWith({
      GetBucketVersioningCommand: () => ({}),
      DeleteObjectCommand: () => ({}),
    });

    await store.delete('p/a');

    expect(calls.map((call) => call.command)).toEqual([
      'GetBucketVersioningCommand',
      'DeleteObjectCommand',
    ]);
  });

  it('erases every version and delete marker of that key on a versioned bucket, and no neighbour', async () => {
    let listed = 0;

    const { store, calls } = storeWith({
      GetBucketVersioningCommand: () => ({ Status: 'Enabled' }),
      ListObjectVersionsCommand: () => {
        listed += 1;

        return listed > 1
          ? {}
          : {
              Versions: [
                { Key: 'p/a', VersionId: 'v2', IsLatest: false },
                { Key: 'p/a', VersionId: 'v1', IsLatest: false },
                { Key: 'p/a.bak', VersionId: 'n1', IsLatest: true },
              ],
              DeleteMarkers: [{ Key: 'p/a', VersionId: 'm1', IsLatest: true }],
              IsTruncated: false,
            };
      },
      DeleteObjectsCommand: () => ({}),
    });

    await store.delete('p/a');

    const sent = calls.find((call) => call.command === 'DeleteObjectsCommand');

    expect(sent?.input['Delete']).toEqual({
      Objects: [
        { Key: 'p/a', VersionId: 'v2' },
        { Key: 'p/a', VersionId: 'v1' },
        { Key: 'p/a', VersionId: 'm1' },
      ],
      Quiet: true,
    });

    expect(calls.map((call) => call.command)).not.toContain('DeleteObjectCommand');
  });

  it('resolves for a key that has no versions at all', async () => {
    const { store } = storeWith({
      GetBucketVersioningCommand: () => ({ Status: 'Enabled' }),
      ListObjectVersionsCommand: () => ({ Versions: [{ Key: 'p/other', VersionId: 'x' }] }),
    });

    await expect(store.delete('p/a')).resolves.toBeUndefined();
  });

  it('throws instead of looping when a delete that succeeded leaves the same version', async () => {
    const { store } = storeWith({
      GetBucketVersioningCommand: () => ({ Status: 'Enabled' }),
      ListObjectVersionsCommand: () => ({ Versions: [{ Key: 'p/a', VersionId: 'v1' }] }),
      DeleteObjectsCommand: () => ({}),
    });

    await expect(store.delete('p/a')).rejects.toThrow(/versions remain/u);
  });

  it('asks once across many deletes once the bucket answered versioned, and keeps asking while it did not', async () => {
    const versioned = storeWith({
      GetBucketVersioningCommand: () => ({ Status: 'Enabled' }),
      ListObjectVersionsCommand: () => ({}),
    });

    for (const key of ['p/a', 'p/b', 'p/c']) await versioned.store.delete(key);

    expect(
      versioned.calls.filter((call) => call.command === 'GetBucketVersioningCommand'),
    ).toHaveLength(1);

    // Never versioned can still be turned on later, and an unreadable answer is no answer.
    const never = storeWith({
      GetBucketVersioningCommand: () => ({}),
      DeleteObjectCommand: () => ({}),
    });

    for (const key of ['p/a', 'p/b']) await never.store.delete(key);

    expect(
      never.calls.filter((call) => call.command === 'GetBucketVersioningCommand'),
    ).toHaveLength(2);
  });

  it('erases a key whose versions fill more than one page', async () => {
    const live = Array.from({ length: 2500 }, (_, index) => `v${index}`);

    const { store } = storeWith({
      GetBucketVersioningCommand: () => ({ Status: 'Enabled' }),
      ListObjectVersionsCommand: (input) => {
        const page = live.slice(0, Number(input['MaxKeys']));

        return {
          Versions: page.map((VersionId) => ({ Key: 'p/a', VersionId })),
          IsTruncated: live.length > page.length,
        };
      },
      DeleteObjectsCommand: (input) => {
        const ids = (input['Delete'] as { Objects: { VersionId: string }[] }).Objects.map(
          (object) => object.VersionId,
        );

        for (const id of ids) live.splice(live.indexOf(id), 1);

        return {};
      },
    });

    await store.delete('p/a');

    expect(live).toEqual([]);
  });

  it('throws, naming the key, when DeleteObjects answers an error for a version', async () => {
    const { store } = storeWith({
      GetBucketVersioningCommand: () => ({ Status: 'Enabled' }),
      ListObjectVersionsCommand: () => ({ Versions: [{ Key: 'p/a', VersionId: 'v1' }] }),
      DeleteObjectsCommand: () => ({ Errors: [{ Key: 'p/a', Code: 'AccessDenied' }] }),
    });

    await expect(store.delete('p/a')).rejects.toThrow(
      /delete p\/a: 1 object\(s\) were not deleted.*AccessDenied/u,
    );
  });

  it('never asks R2 about versions: one plain delete', async () => {
    const stub = stubClient({
      GetBucketVersioningCommand: fail(s3Error(403, 'AccessDenied')),
      ListObjectVersionsCommand: fail(s3Error(501, 'NotImplemented')),
      DeleteObjectCommand: () => ({}),
    });

    const store = s3Store({ client: stub.client, bucket: 'b', profile: 'r2' });

    await store.delete('p/a');

    expect(stub.calls.map((call) => call.command)).toEqual(['DeleteObjectCommand']);
  });
});

describe('deletePrefix', () => {
  it('refuses an empty prefix or one without a trailing slash, before any call', async () => {
    const { store, calls } = storeWith({});

    await expect(store.deletePrefix('')).rejects.toThrow(/prefix/u);
    await expect(store.deletePrefix('avatars/u1')).rejects.toThrow(/prefix/u);
    expect(calls).toEqual([]);
  });

  it('throws when any key fails to delete', async () => {
    const { store } = storeWith({
      GetBucketVersioningCommand: () => ({}),
      ListObjectsV2Command: () => ({
        Contents: [{ Key: 'p/a' }, { Key: 'p/b' }],
        IsTruncated: false,
      }),
      DeleteObjectsCommand: () => ({ Errors: [{ Key: 'p/b', Code: 'AccessDenied' }] }),
    });

    await expect(store.deletePrefix('p/')).rejects.toThrow(/1 object\(s\) were not deleted.*p\/b/u);
  });

  it('throws when objects remain after the store answered success', async () => {
    const { store } = storeWith({
      GetBucketVersioningCommand: () => ({}),
      ListObjectsV2Command: () => ({ Contents: [{ Key: 'p/a' }], IsTruncated: false }),
      DeleteObjectsCommand: () => ({}),
    });

    await expect(store.deletePrefix('p/')).rejects.toThrow(/objects remain/u);
  });

  it('deletes by version id on a versioned bucket, delete markers included', async () => {
    const { store, calls } = storeWith({
      GetBucketVersioningCommand: () => ({ Status: 'Enabled' }),
      ListObjectVersionsCommand: (input) =>
        input['MaxKeys'] === 1
          ? {}
          : {
              Versions: [
                { Key: 'p/a', VersionId: 'v2', IsLatest: true },
                { Key: 'p/a', VersionId: 'v1', IsLatest: false },
              ],
              DeleteMarkers: [{ Key: 'p/b', VersionId: 'm1' }],
              IsTruncated: false,
            },
      DeleteObjectsCommand: () => ({}),
    });

    expect(await store.deletePrefix('p/')).toBe(1);

    const sent = calls.find((call) => call.command === 'DeleteObjectsCommand');

    expect(sent?.input['Delete']).toEqual({
      Objects: [
        { Key: 'p/a', VersionId: 'v2' },
        { Key: 'p/a', VersionId: 'v1' },
        { Key: 'p/b', VersionId: 'm1' },
      ],
      Quiet: true,
    });
  });

  it('takes a bucket whose versioning it cannot read for a versioned one', async () => {
    const { store, calls } = storeWith({
      GetBucketVersioningCommand: () => {
        throw s3Error(403, 'AccessDenied');
      },
      ListObjectVersionsCommand: () => ({}),
    });

    expect(await store.deletePrefix('p/')).toBe(0);
    expect(calls.map((call) => call.command)).toContain('ListObjectVersionsCommand');
  });

  it('throws when versions remain after the store answered success', async () => {
    const { store } = storeWith({
      GetBucketVersioningCommand: () => ({ Status: 'Suspended' }),
      ListObjectVersionsCommand: () => ({
        Versions: [{ Key: 'p/a', VersionId: 'v1' }],
        IsTruncated: false,
      }),
      DeleteObjectsCommand: () => ({}),
    });

    await expect(store.deletePrefix('p/')).rejects.toThrow(/versions remain/u);
  });

  it('throws when a truncated page deletes without progress, before listing again forever', async () => {
    const { store, calls } = storeWith({
      GetBucketVersioningCommand: () => ({ Status: 'Enabled' }),
      ListObjectVersionsCommand: () => ({
        Versions: [{ Key: 'p/a', VersionId: 'v1', IsLatest: true }],
        IsTruncated: true,
      }),
      DeleteObjectsCommand: () => ({}),
    });

    await expect(store.deletePrefix('p/')).rejects.toThrow(/versions remain/u);

    // Two listings and two delete calls: the second page was the same first entry.
    expect(calls.filter((call) => call.command === 'ListObjectVersionsCommand')).toHaveLength(2);
    expect(calls.filter((call) => call.command === 'DeleteObjectsCommand')).toHaveLength(1);
  });

  describe('counts a key once across pages', () => {
    /** A stateful versioned bucket: newest version first per key, delete removes by id. */
    function versionedBucket(entries: { Key: string; VersionId: string; marker: boolean }[]) {
      const live = [...entries];

      return storeWith({
        GetBucketVersioningCommand: () => ({ Status: 'Enabled' }),
        ListObjectVersionsCommand: (input) => {
          const page = live.slice(0, Number(input['MaxKeys']));
          const latest = new Set<string>();

          const view = page.map((entry) => {
            const first = !latest.has(entry.Key);

            latest.add(entry.Key);

            return {
              Key: entry.Key,
              VersionId: entry.VersionId,
              IsLatest: first,
              marker: entry.marker,
            };
          });

          return {
            Versions: view.filter((entry) => !entry.marker),
            DeleteMarkers: view.filter((entry) => entry.marker),
            IsTruncated: live.length > page.length,
          };
        },
        DeleteObjectsCommand: (input) => {
          const objects = (input['Delete'] as { Objects: { Key: string; VersionId: string }[] })
            .Objects;

          for (const { Key, VersionId } of objects)
            live.splice(
              live.findIndex((entry) => entry.Key === Key && entry.VersionId === VersionId),
              1,
            );

          return {};
        },
      });
    }

    it('one key holding more than a page of versions is one key', async () => {
      const { store } = versionedBucket(
        Array.from({ length: 2500 }, (_, index) => ({
          Key: 'p/a',
          VersionId: `v${2500 - index}`,
          marker: false,
        })),
      );

      expect(await store.deletePrefix('p/')).toBe(1);
    });

    it('a key whose delete marker went on an earlier page is not counted, a live neighbour is', async () => {
      const { store } = versionedBucket([
        { Key: 'p/a', VersionId: 'm1', marker: true },
        ...Array.from({ length: 1500 }, (_, index) => ({
          Key: 'p/a',
          VersionId: `v${1500 - index}`,
          marker: false,
        })),
        { Key: 'p/b', VersionId: 'b1', marker: false },
      ]);

      expect(await store.deletePrefix('p/')).toBe(1);
    });
  });

  it('never asks R2 about versions: the unversioned path, with no versioning call', async () => {
    let listings = 0;

    const stub = stubClient({
      GetBucketVersioningCommand: fail(s3Error(403, 'AccessDenied')),
      ListObjectVersionsCommand: fail(s3Error(501, 'NotImplemented')),
      // One object on the first listing, none on the left-over check.
      ListObjectsV2Command: () => {
        listings += 1;

        return { Contents: listings === 1 ? [{ Key: 'p/a' }] : [], IsTruncated: false };
      },
      DeleteObjectsCommand: () => ({}),
    });

    const store = s3Store({ client: stub.client, bucket: 'b', profile: 'r2' });

    expect(await store.deletePrefix('p/')).toBe(1);

    const names = stub.calls.map((call) => call.command);

    expect(names).not.toContain('GetBucketVersioningCommand');
    expect(names).not.toContain('ListObjectVersionsCommand');
  });
});
