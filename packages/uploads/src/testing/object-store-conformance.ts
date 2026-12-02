/**
 * ObjectStore conformance: the contract in `ports/object-store.ts`, case by
 * case, including the hostile ones. A store passes only if it refuses an
 * oversized or retyped presigned upload ITSELF, refuses a second write to a
 * write-once PUT, answers `'changed'` to a stale ETag, keeps ETags
 * content-derived across a copy, never leaves a partial object behind, and
 * reports a truncated listing as truncated.
 *
 * The presign cases need a way to perform the upload as a client would
 * (`context.send`); the unsigned-write case needs `context.sendUnsigned`; the
 * download case needs `context.fetchDownload`. Cases whose hook or capability
 * is missing are left out, and `objectStoreConformance.skipped` names them.
 *
 * Guide: Build, "Writing a store adapter".
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import type { ObjectStore, PresignedUpload } from '../ports/object-store';
import { sleep, uniqueId, type ConformanceCase } from './harness';

export interface PresignedSendInput {
  readonly body: Uint8Array;
  /** Header overrides for a PUT (a hostile client sends other values than it was told to). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Field overrides for a POST. */
  readonly fields?: Readonly<Record<string, string>>;
}

export interface ObjectStoreConformanceContext {
  /** First key segment for every case, so a shared bucket stays tidy. Default `conformance`. */
  readonly prefix?: string;
  /** Moves time forward for presign expiry. Real backends sleep (the default). */
  readonly advanceTime?: (ms: number) => Promise<void>;
  /** Perform a presigned upload as a browser would; answers the HTTP status. */
  readonly send?: (
    upload: PresignedUpload,
    input: PresignedSendInput,
  ) => Promise<{ readonly status: number }>;
  /** Write `body` to `key` with no signature at all; answers the HTTP status. */
  readonly sendUnsigned?: (key: string, body: Uint8Array) => Promise<{ readonly status: number }>;
  /** Fetch a download URL; answers the status and response headers (lowercase names). */
  readonly fetchDownload?: (
    url: string,
  ) => Promise<{ readonly status: number; readonly headers: Readonly<Record<string, string>> }>;
}

const encoder = new TextEncoder();

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text);
}

function md5(bytes: Uint8Array): string {
  return createHash('md5').update(bytes).digest('base64');
}

async function drain(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];

  for await (const chunk of stream as AsyncIterable<Buffer>) chunks.push(chunk);

  return Buffer.concat(chunks);
}

function failingBody(first: Uint8Array): Readable {
  let sent = false;

  return new Readable({
    read() {
      if (!sent) {
        sent = true;
        this.push(Buffer.from(first));

        return;
      }

      this.destroy(new Error('the client went away'));
    },
  });
}

export function objectStoreConformance(
  store: ObjectStore,
  context: ObjectStoreConformanceContext = {},
): ConformanceCase[] {
  const root = context.prefix ?? 'conformance';
  const wait = context.advanceTime ?? sleep;
  const key = (name: string): string => `${root}/${uniqueId('c')}/${name}`;

  const put = async (target: string, body: Uint8Array, contentType = 'application/octet-stream') =>
    store.putStream(target, Readable.from([Buffer.from(body)]), {
      length: body.length,
      contentType,
    });

  const headOf = async (target: string) => {
    const head = await store.head(target);

    assert.ok(head !== null, `expected an object under ${target}`);
    assert.ok(head.etag !== null, 'a stored object must carry an etag');

    return { ...head, etag: head.etag };
  };

  const cases: ConformanceCase[] = [
    {
      name: 'declares coherent capabilities',
      run() {
        const caps = store.capabilities;

        assert.ok(['post-policy', 'signed-put', 'none'].includes(caps.presign));
        assert.ok(Number.isSafeInteger(caps.maxObjectBytes) && caps.maxObjectBytes > 0);
        assert.equal(typeof caps.conditionalCopy, 'boolean');
        assert.equal(typeof caps.enforcesSignatures, 'boolean');
        assert.equal(typeof caps.developmentOnly, 'boolean');

        return Promise.resolve();
      },
    },
    {
      name: 'head answers null for a missing key',
      async run() {
        assert.equal(await store.head(key('missing.bin')), null);
      },
    },
    {
      name: 'putStream stores the bytes, size, type and an etag',
      async run() {
        const target = key('a.bin');
        const body = bytesOf('hello, uploads');
        const written = await put(target, body, 'text/plain');
        const head = await headOf(target);

        assert.equal(head.size, body.length);
        assert.equal(head.etag, written.etag);
        assert.equal(head.contentType, 'text/plain');
        assert.ok(head.lastModified === null || head.lastModified instanceof Date);

        const stream = await store.open(target, head.etag);

        assert.notEqual(stream, 'changed');
        assert.deepEqual(new Uint8Array(await drain(stream as Readable)), body);
      },
    },
    {
      name: 'etags are content-derived: same bytes same etag, other bytes another',
      async run() {
        const one = await put(key('one.bin'), bytesOf('same bytes'));
        const two = await put(key('two.bin'), bytesOf('same bytes'));
        const three = await put(key('three.bin'), bytesOf('other bytes'));

        assert.equal(one.etag, two.etag);
        assert.notEqual(one.etag, three.etag);
      },
    },
    {
      name: 'putStream replaces an existing object and moves its etag',
      async run() {
        const target = key('replace.bin');
        const first = await put(target, bytesOf('first'));
        const second = await put(target, bytesOf('second!'));

        assert.notEqual(first.etag, second.etag);
        assert.equal((await headOf(target)).size, 7);
      },
    },
    {
      name: 'a body shorter than the declared length rejects and leaves no object',
      async run() {
        const target = key('short.bin');

        await assert.rejects(
          store.putStream(target, Readable.from([Buffer.from('abc')]), {
            length: 10,
            contentType: 'application/octet-stream',
          }),
        );

        assert.equal(await store.head(target), null);
      },
    },
    {
      name: 'a body longer than the declared length rejects and leaves no object',
      async run() {
        const target = key('long.bin');

        await assert.rejects(
          store.putStream(target, Readable.from([Buffer.from('abcdefghijklmnop')]), {
            length: 4,
            contentType: 'application/octet-stream',
          }),
        );

        assert.equal(await store.head(target), null);
      },
    },
    {
      name: 'a body that errors mid-stream rejects and leaves no object',
      async run() {
        const target = key('broken.bin');

        await assert.rejects(
          store.putStream(target, failingBody(bytesOf('part')), {
            length: 100,
            contentType: 'application/octet-stream',
          }),
        );

        assert.equal(await store.head(target), null);
      },
    },
    {
      name: 'readRange returns the leading bytes, never more, and fewer for a short object',
      async run() {
        const target = key('range.bin');
        const body = bytesOf('0123456789abcdef');
        const { etag } = await put(target, body);

        assert.deepEqual(
          new Uint8Array((await store.readRange(target, 4, etag)) as Uint8Array),
          body.subarray(0, 4),
        );

        assert.deepEqual(
          new Uint8Array((await store.readRange(target, 64, etag)) as Uint8Array),
          body,
        );
      },
    },
    {
      name: "readRange and open answer 'changed' for a stale etag or a missing object",
      async run() {
        const target = key('stale.bin');
        const { etag } = await put(target, bytesOf('before'));

        await put(target, bytesOf('after!!'));
        assert.equal(await store.readRange(target, 4, etag), 'changed');
        assert.equal(await store.open(target, etag), 'changed');
        assert.equal(await store.readRange(key('gone.bin'), 4, etag), 'changed');
        assert.equal(await store.open(key('gone.bin'), etag), 'changed');
      },
    },
    {
      name: 'copy with the current etag copies the bytes, keeps the etag and stores the new type',
      async run() {
        const from = key('from.bin');
        const to = key('to.png');
        const body = bytesOf('copied bytes');
        const { etag } = await put(from, body, 'application/octet-stream');
        const copied = await store.copy(from, to, { ifMatch: etag, contentType: 'image/png' });

        assert.notEqual(copied, 'changed');
        assert.equal((copied as { etag: string }).etag, etag);

        const head = await headOf(to);

        assert.equal(head.etag, etag);
        assert.equal(head.size, body.length);
        assert.equal(head.contentType, 'image/png');
        assert.equal((await headOf(from)).contentType, 'application/octet-stream');
      },
    },
    {
      name: "copy answers 'changed' for a stale etag or a missing source and writes nothing",
      async run() {
        const from = key('moving.bin');
        const to = key('never.bin');
        const { etag } = await put(from, bytesOf('one'));

        await put(from, bytesOf('two'));

        assert.equal(
          await store.copy(from, to, { ifMatch: etag, contentType: 'image/png' }),
          'changed',
        );

        assert.equal(await store.head(to), null);

        assert.equal(
          await store.copy(key('absent.bin'), to, { ifMatch: etag, contentType: 'image/png' }),
          'changed',
        );

        assert.equal(await store.head(to), null);
      },
    },
    {
      name: 'delete removes the object and is idempotent',
      async run() {
        const target = key('delete.bin');

        await put(target, bytesOf('x'));
        await store.delete(target);
        assert.equal(await store.head(target), null);
        await store.delete(target);
        await store.delete(key('never-existed.bin'));
      },
    },
    {
      name: 'list filters by prefix, orders by key, pages with startAfter and reports truncation honestly',
      async run() {
        const base = `${root}/${uniqueId('list')}`;
        const names = ['c.bin', 'a.bin', 'b.bin', 'sub/d.bin'];

        for (const name of names) await put(`${base}/${name}`, bytesOf(name));

        await put(`${base}x/other.bin`, bytesOf('sibling'));

        const all = await store.list(`${base}/`, 10);

        assert.deepEqual(
          all.objects.map((object) => object.key),
          ['a.bin', 'b.bin', 'c.bin', 'sub/d.bin'].map((name) => `${base}/${name}`),
        );

        assert.equal(all.truncated, false);
        assert.equal(all.objects[0]?.size, 5);

        const exact = await store.list(`${base}/`, 4);

        assert.equal(exact.truncated, false);

        const part = await store.list(`${base}/`, 2);

        assert.equal(part.objects.length, 2);
        assert.equal(part.truncated, true);
        assert.deepEqual((await store.list(`${base}/nothing/`, 10)).objects, []);

        // Paging: startAfter lists only later keys, truncated speaks of the rest.
        const next = await store.list(`${base}/`, 1, `${base}/b.bin`);

        assert.deepEqual(
          next.objects.map((object) => object.key),
          [`${base}/c.bin`],
        );

        assert.equal(next.truncated, true);

        const last = await store.list(`${base}/`, 10, `${base}/c.bin`);

        assert.deepEqual(
          last.objects.map((object) => object.key),
          [`${base}/sub/d.bin`],
        );

        assert.equal(last.truncated, false);
      },
    },
    {
      name: 'deletePrefix deletes everything under the prefix and nothing beside it',
      async run() {
        const base = `${root}/${uniqueId('purge')}`;

        await put(`${base}/u1/a.bin`, bytesOf('a'));
        await put(`${base}/u1/nested/b.bin`, bytesOf('b'));
        await put(`${base}/u10/keep.bin`, bytesOf('keep'));

        assert.equal(await store.deletePrefix(`${base}/u1/`), 2);
        assert.deepEqual((await store.list(`${base}/u1/`, 10)).objects, []);
        assert.notEqual(await store.head(`${base}/u10/keep.bin`), null);
        assert.equal(await store.deletePrefix(`${base}/empty/`), 0);
      },
    },
    {
      name: 'deletePrefix refuses an empty prefix or one without a trailing slash',
      async run() {
        await assert.rejects(async () => store.deletePrefix(''));
        await assert.rejects(async () => store.deletePrefix(`${root}/no-slash`));
      },
    },
  ];

  const send = context.send;

  if (store.capabilities.presign !== 'none' && send !== undefined) {
    const presign = async (
      target: string,
      body: Uint8Array,
      contentType: string,
      expiresInSeconds = 60,
    ) =>
      store.presign({
        key: target,
        size: body.length,
        contentType,
        md5: md5(body),
        expiresInSeconds,
      });

    cases.push(
      {
        name: 'store-accepts-exact-presigned-upload: stores the declared bytes and type',
        async run() {
          const target = key('exact');
          const body = bytesOf('exactly these bytes');
          const status = await send(await presign(target, body, 'image/png'), { body });

          assert.ok(status.status >= 200 && status.status < 300, `status ${status.status}`);

          const head = await headOf(target);

          assert.equal(head.size, body.length);
          assert.equal(head.contentType, 'image/png');
        },
      },
      {
        name: 'store-refuses-oversize: a longer body than declared is refused by the store',
        async run() {
          const target = key('oversize');
          const declared = bytesOf('small');
          const upload = await presign(target, declared, 'image/png');

          const status = await send(upload, {
            body: bytesOf('much larger than declared'),
            headers: {
              'Content-Length': String(25),
              'Content-MD5': md5(bytesOf('much larger than declared')),
            },
          });

          assert.ok(status.status >= 400, `oversize upload answered ${status.status}`);
          assert.equal(await store.head(target), null);
        },
      },
      {
        name: 'store-refuses-undersize: a shorter body than declared is refused by the store',
        async run() {
          const target = key('undersize');
          const upload = await presign(target, bytesOf('declared length'), 'image/png');

          const status = await send(upload, {
            body: bytesOf('short'),
            headers: { 'Content-Length': '5', 'Content-MD5': md5(bytesOf('short')) },
          });

          assert.ok(status.status >= 400, `undersize upload answered ${status.status}`);
          assert.equal(await store.head(target), null);
        },
      },
      {
        name: 'store-refuses-other-type: a different Content-Type than signed is refused',
        async run() {
          const target = key('retyped');
          const body = bytesOf('<svg onload=alert(1)>');
          const upload = await presign(target, body, 'image/png');

          const status = await send(upload, {
            body,
            headers: { 'Content-Type': 'image/svg+xml' },
            fields: { 'Content-Type': 'image/svg+xml' },
          });

          assert.ok(status.status >= 400, `retyped upload answered ${status.status}`);
          assert.equal(await store.head(target), null);
        },
      },
      {
        name: 'store-refuses-expired: an upload after the URL expired is refused',
        async run() {
          const target = key('expired');
          const body = bytesOf('late');
          const upload = await presign(target, body, 'image/png', 1);

          await wait(2500);

          const status = await send(upload, { body });

          assert.ok(status.status >= 400, `expired upload answered ${status.status}`);
          assert.equal(await store.head(target), null);
        },
      },
    );

    if (store.capabilities.presign === 'signed-put') {
      cases.push(
        {
          name: 'store-refuses-other-md5: a body whose MD5 differs from the signed one is refused',
          async run() {
            const target = key('md5');
            const declared = bytesOf('declared body');
            const swapped = bytesOf('swapped body!');
            const upload = await presign(target, declared, 'image/png');
            const status = await send(upload, { body: swapped });

            assert.ok(status.status >= 400, `md5 mismatch answered ${status.status}`);
            assert.equal(await store.head(target), null);
          },
        },
        {
          name: 'store-refuses-second-put: if-none-match makes the presigned PUT write once',
          async run() {
            const target = key('once');
            const body = bytesOf('first write');
            const upload = await presign(target, body, 'image/png');
            const first = await send(upload, { body });
            const { etag } = await headOf(target);
            const second = await send(upload, { body });

            assert.ok(first.status < 300, `first write answered ${first.status}`);
            assert.ok(second.status >= 400, `second write answered ${second.status}`);
            assert.equal((await headOf(target)).etag, etag);
          },
        },
      );
    } else {
      cases.push({
        name: 'store-refuses-other-key: a POST naming another key is refused',
        async run() {
          const target = key('pinned');
          const other = key('elsewhere');
          const body = bytesOf('pinned key');

          const status = await send(await presign(target, body, 'image/png'), {
            body,
            fields: { key: other },
          });

          assert.ok(status.status >= 400, `rekeyed POST answered ${status.status}`);
          assert.equal(await store.head(other), null);
        },
      });
    }
  }

  const sendUnsigned = context.sendUnsigned;

  if (store.capabilities.enforcesSignatures && sendUnsigned !== undefined) {
    cases.push({
      name: 'unsigned-put-refused: a write with no signature is refused',
      async run() {
        const target = key('unsigned');
        const status = await sendUnsigned(target, bytesOf('anonymous write'));

        assert.ok(status.status >= 400, `unsigned write answered ${status.status}`);
        assert.equal(await store.head(target), null);
      },
    });
  }

  const fetchDownload = context.fetchDownload;

  if (fetchDownload !== undefined) {
    cases.push({
      name: 'downloadUrl pins the response type and disposition',
      async run() {
        const target = key('served.txt');

        await put(target, bytesOf('<html>not html</html>'), 'text/html');

        const url = await store.downloadUrl(target, {
          contentType: 'text/plain',
          contentDisposition: 'attachment; filename="a.txt"',
          expiresInSeconds: 60,
        });

        const response = await fetchDownload(url);

        assert.equal(response.status, 200);
        assert.equal(response.headers['content-type'], 'text/plain');
        assert.equal(response.headers['content-disposition'], 'attachment; filename="a.txt"');
      },
    });
  }

  return cases;
}

/** The hostile cases a store's context left out, so a CI log says what was not proved. */
objectStoreConformance.skipped = (
  store: ObjectStore,
  context: ObjectStoreConformanceContext = {},
): string[] => {
  const skipped: string[] = [];

  if (store.capabilities.presign !== 'none' && context.send === undefined)
    skipped.push('presign binds (no send hook)');
  if (store.capabilities.enforcesSignatures && context.sendUnsigned === undefined)
    skipped.push('unsigned-put-refused (no sendUnsigned hook)');
  if (context.fetchDownload === undefined) skipped.push('download pins (no fetchDownload hook)');

  return skipped;
};
