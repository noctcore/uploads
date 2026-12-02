// What each bind actually signs, read back from the URL or policy the real
// presigners produce (offline: signing needs no network). The integration
// suite proves the store refuses each tampered header; this pins the inputs.
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createS3Client, s3Store, SIGNED_PUT_HEADERS, type PresignBind } from '../src';

const body = new TextEncoder().encode('png bytes');
const md5 = createHash('md5').update(body).digest('base64');

function store(presign: PresignBind) {
  return s3Store({
    client: createS3Client({
      profile: 'rustfs',
      region: 'us-east-1',
      endpoint: 'http://127.0.0.1:9',
      credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
    }),
    bucket: 'b',
    profile: 'rustfs',
    presign,
  });
}

const request = {
  key: 'stage/avatar/u1/0b1f3a3e-0000-4000-8000-000000000000',
  size: body.length,
  contentType: 'image/png',
  md5,
  expiresInSeconds: 120,
};

describe('signed PUT', () => {
  it('signs content-length, content-md5, content-type and if-none-match, with nothing hoisted', async () => {
    const upload = await store('signed-put').presign(request);

    if (upload.kind !== 'put') throw new Error('expected a PUT');

    const url = new URL(upload.url);

    expect((url.searchParams.get('X-Amz-SignedHeaders') ?? '').split(';').sort()).toEqual(
      ['host', ...SIGNED_PUT_HEADERS].sort(),
    );

    expect(url.searchParams.get('X-Amz-Expires')).toBe('120');
    expect([...url.searchParams.keys()].filter((name) => /checksum/iu.test(name))).toEqual([]);

    expect(upload.headers).toEqual({
      'Content-Length': String(body.length),
      'Content-Type': 'image/png',
      'Content-MD5': md5,
      'If-None-Match': '*',
    });
  });

  it('refuses to sign without a well-formed MD5', async () => {
    await expect(store('signed-put').presign({ ...request, md5: null })).rejects.toThrow(/MD5/u);

    await expect(store('signed-put').presign({ ...request, md5: 'not-md5' })).rejects.toThrow(
      /MD5/u,
    );
  });
});

describe('POST policy', () => {
  it('pins the exact size, the key and the type, and expires with the grant', async () => {
    const before = Date.now();
    const upload = await store('post-policy').presign(request);

    if (upload.kind !== 'post') throw new Error('expected a POST');

    const policy = JSON.parse(Buffer.from(upload.fields['Policy'] ?? '', 'base64').toString()) as {
      expiration: string;
      conditions: unknown[];
    };

    expect(policy.conditions).toEqual(
      expect.arrayContaining([
        ['content-length-range', body.length, body.length],
        ['eq', '$key', request.key],
        ['eq', '$Content-Type', 'image/png'],
        { bucket: 'b' },
      ]),
    );

    const expires = Date.parse(policy.expiration) - before;

    expect(expires).toBeGreaterThan(110_000);
    expect(expires).toBeLessThanOrEqual(121_000);
    expect(upload.fields).toMatchObject({ key: request.key, 'Content-Type': 'image/png' });
  });

  it('refuses a key the client could extend with ${filename}', async () => {
    await expect(
      store('post-policy').presign({ ...request, key: 'stage/a/${filename}' }),
    ).rejects.toThrow(/filename/u);
  });
});

describe('downloads and limits', () => {
  it('signs the pinned response type and disposition into the URL', async () => {
    const url = new URL(
      await store('signed-put').downloadUrl('avatars/u1/x.png', {
        contentType: 'image/png',
        contentDisposition: 'inline',
        expiresInSeconds: 300,
      }),
    );

    expect(url.searchParams.get('response-content-type')).toBe('image/png');
    expect(url.searchParams.get('response-content-disposition')).toBe('inline');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('refuses expiries that are not a positive whole number of seconds up to 7 days', async () => {
    for (const expiresInSeconds of [0, -1, 1.5, 7 * 24 * 3600 + 1]) {
      await expect(store('signed-put').presign({ ...request, expiresInSeconds })).rejects.toThrow();
    }
  });
});
