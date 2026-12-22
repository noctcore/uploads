// A hostile client in a consumer's test writes header and field names in any
// casing. A store that matches them by casing ignores the tampered value,
// answers 200 and proves the opposite of what a real store does.
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { memoryObjectStore, type PresignedSend, type StoreCapabilities } from '../../src';

const encoder = new TextEncoder();
const body = encoder.encode('the declared bytes');
const md5 = createHash('md5').update(body).digest('base64');

async function send(presign: StoreCapabilities['presign'], sent: Omit<PresignedSend, 'body'>) {
  const store = memoryObjectStore({ presign });

  const upload = await store.presign({
    key: 'stage/a',
    size: body.length,
    contentType: 'image/png',
    md5,
    expiresInSeconds: 60,
  });

  return (await store.send(upload, { body, ...sent })).status;
}

describe('signed PUT header names', () => {
  it.each([
    ['content-type', 'image/svg+xml', 403],
    ['CONTENT-TYPE', 'image/svg+xml', 403],
    ['content-length', '5', 403],
    ['content-md5', 'AAAAAAAAAAAAAAAAAAAAAA==', 400],
    ['if-none-match', '"0123"', 403],
    ['If-None-Match', '"0123"', 403],
  ])('an override named %s replaces the signed header', async (name, value, status) => {
    expect(await send('signed-put', { headers: { [name]: value } })).toBe(status);
  });

  it.each([
    ['content-type', 403],
    ['content-md5', 400],
    ['if-none-match', 403],
  ])('an empty %s leaves the header out', async (name, status) => {
    expect(await send('signed-put', { headers: { [name]: '' } })).toBe(status);
  });

  it('sends the length of the body when content-length is left out, unless chunked', async () => {
    expect(await send('signed-put', { headers: { 'content-length': '' } })).toBe(200);

    expect(
      await send('signed-put', {
        headers: { 'content-length': '', 'transfer-encoding': 'chunked' },
      }),
    ).toBe(403);
  });

  it('sends chunked when only transfer-encoding is added, whatever Content-Length says', async () => {
    expect(await send('signed-put', { headers: { 'transfer-encoding': 'chunked' } })).toBe(403);
  });

  it.each(['"0123"', ''])(
    'refuses an overwrite with if-none-match "%s" before it looks for the object',
    async (value) => {
      const store = memoryObjectStore({ presign: 'signed-put' });

      const request = {
        key: 'stage/a',
        size: body.length,
        contentType: 'image/png',
        md5,
        expiresInSeconds: 60,
      };

      expect((await store.send(await store.presign(request), { body })).status).toBe(200);

      const first = await store.head(request.key);
      const again = await store.presign(request);

      expect((await store.send(again, { body })).status).toBe(412);

      const tampered = await store.send(again, { body, headers: { 'if-none-match': value } });

      expect(tampered.status).toBe(403);
      expect(await store.head(request.key)).toStrictEqual(first);
    },
  );

  it('takes the last of two casings of one name, skipping an empty one', async () => {
    const both = (first: string, second: string) =>
      send('signed-put', { headers: { 'content-type': first, 'CONTENT-TYPE': second } });

    expect(await both('image/png', 'image/svg+xml')).toBe(403);
    expect(await both('image/svg+xml', 'image/png')).toBe(200);
    expect(await both('image/png', '')).toBe(200);
  });
});

describe('POST field names', () => {
  it.each([
    ['content-type', 'image/svg+xml'],
    ['Key', 'stage/elsewhere'],
    ['content-type', ''],
  ])('a field named %s with "%s" replaces the signed one', async (name, value) => {
    expect(await send('post-policy', { fields: { [name]: value } })).toBe(403);
  });

  it('skips an empty value beside another casing of the name', async () => {
    const fields = { 'content-type': 'image/png', 'CONTENT-TYPE': '' };

    expect(await send('post-policy', { fields })).toBe(204);
  });

  it('accepts the signed value under another casing', async () => {
    expect(await send('post-policy', { fields: { 'CONTENT-TYPE': 'image/png' } })).toBe(204);
  });
});
