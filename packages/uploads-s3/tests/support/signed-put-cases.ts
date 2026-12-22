/**
 * The signed PUT bind, header by header: each header the bind rests on is in
 * the signature, so a client that changes it or leaves it out must be refused
 * BY THE STORE, with nothing written. Runner-agnostic cases (node:assert), run
 * by the RustFS integration suite and by the owner-run store probe against R2,
 * and by a unit test against the memory store, so the two cannot drift apart.
 * Each tampered header is sent twice, as `presign` spells its name and in
 * lowercase: a store that compares names by casing never sees the second.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

import type { ObjectStore, PresignedUpload } from '@noctcore/uploads';
import type { ConformanceCase, PresignedSendInput } from '@noctcore/uploads/testing';

import { SIGNED_PUT_HEADERS } from '../../src';
import { sendPresigned } from './http-client';

const encoder = new TextEncoder();
const md5 = (bytes: Uint8Array) => createHash('md5').update(bytes).digest('base64');

const lowercased = (headers: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

export function signedPutCases(
  store: Pick<ObjectStore, 'presign' | 'head'>,
  prefix: string,
  send: (
    upload: PresignedUpload,
    input: PresignedSendInput,
  ) => Promise<{ readonly status: number; readonly body?: string }> = sendPresigned,
): ConformanceCase[] {
  const body = encoder.encode('\u0089PNG exactly these bytes');
  const other = encoder.encode('\u0089PNG different bytes!!!!');
  const longer = new Uint8Array([...body, 1, 2, 3, 4]);

  const presigned = async () => {
    const key = `${prefix}/signed-put/${randomUUID()}`;

    const upload = await store.presign({
      key,
      size: body.length,
      contentType: 'image/png',
      md5: md5(body),
      expiresInSeconds: 60,
    });

    return { key, upload };
  };

  const tampered: [string, Record<string, string>, Uint8Array][] = [
    ['content-type changed', { 'Content-Type': 'image/svg+xml' }, body],
    ['content-type left out', { 'Content-Type': '' }, body],
    ['content-md5 changed to the md5 of the bytes sent', { 'Content-MD5': md5(other) }, other],
    ['content-md5 left out', { 'Content-MD5': '' }, body],
    ['if-none-match left out (an overwrite)', { 'If-None-Match': '' }, body],
    ['if-none-match changed', { 'If-None-Match': '"0123456789abcdef0123456789abcdef"' }, body],
    [
      'content-length changed to the length sent',
      { 'Content-Length': String(longer.length), 'Content-MD5': md5(longer) },
      longer,
    ],
  ];

  // No Content-Length, so the client sends the body chunked. A store may refuse
  // that outright (RustFS) or take it; what the bind forbids is anything but
  // the signed bytes ending up stored.
  const chunked = { 'Content-Length': '', 'Transfer-Encoding': 'chunked' };

  const chunkedTampered: [string, Record<string, string>, Uint8Array][] = [
    ['a longer chunked body and the signed md5', chunked, longer],
    ['a longer chunked body and its own md5', { ...chunked, 'Content-MD5': md5(longer) }, longer],
    ['other chunked bytes of the same length and the signed md5', chunked, other],
    ['a shorter chunked body and the signed md5', chunked, body.slice(0, body.length - 4)],
  ];

  return [
    {
      name: 'signs every bind header and hoists none of them into the query',
      async run() {
        const { upload } = await presigned();
        const url = new URL(upload.url);
        const signed = new Set((url.searchParams.get('X-Amz-SignedHeaders') ?? '').split(';'));

        for (const header of ['host', ...SIGNED_PUT_HEADERS])
          assert.ok(signed.has(header), `${header} is not in X-Amz-SignedHeaders`);

        for (const name of url.searchParams.keys())
          assert.doesNotMatch(name.toLowerCase(), /checksum|content-md5|if-none-match/u);
      },
    },
    {
      name: 'accepts the PUT exactly as signed',
      async run() {
        const { key, upload } = await presigned();
        const response = await send(upload, { body });

        assert.equal(response.status, 200, response.body);
        assert.equal((await store.head(key))?.size, body.length);
      },
    },
    {
      name: 'accepts the PUT with every header name in lowercase',
      async run() {
        const { key, upload } = await presigned();

        if (upload.kind !== 'put') assert.fail('expected a PUT');

        const response = await send(upload, { body, headers: lowercased(upload.headers) });

        assert.equal(response.status, 200, response.body);
        assert.equal((await store.head(key))?.size, body.length);
      },
    },
    {
      name: 'refuses a chunked PUT, or stores exactly the signed bytes and nothing else',
      async run() {
        const { key, upload } = await presigned();
        const response = await send(upload, { body, headers: chunked });
        const head = await store.head(key);

        if (response.status >= 400) {
          assert.equal(head, null, `refused with ${response.status} but wrote an object`);

          return;
        }

        assert.ok(head, `answered ${response.status} but stored nothing`);
        assert.equal(head.size, body.length);
        assert.equal(head.contentType, 'image/png');
        assert.equal(head.etag?.replaceAll('"', ''), createHash('md5').update(body).digest('hex'));
      },
    },
    ...[...tampered, ...chunkedTampered]
      .flatMap<[string, Record<string, string>, Uint8Array]>(([name, headers, sent]) => [
        [name, headers, sent],
        [`${name} (lowercase names)`, lowercased(headers), sent],
      ])
      .map(([name, headers, sent]) => ({
        name: `refuses a PUT with ${name}, and writes nothing`,
        async run() {
          const { key, upload } = await presigned();
          const response = await send(upload, { body: sent, headers });

          assert.ok(response.status >= 400, `answered ${response.status}: ${response.body}`);
          assert.equal(await store.head(key), null);
        },
      })),
  ];
}
