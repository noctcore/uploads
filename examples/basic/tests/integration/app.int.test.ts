// The example against docker-compose.yml: RustFS (signed PUT binds), clamd
// (the one-line test signature set) and Redis (grants and the jobs sweeps).
// The same flows as the smoke test, with a real browser-side PUT and a real
// malware verdict.
import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ensureBucket } from '../../src/bucket';
import type { Browser } from '../support';
import { bootApp, md5, PDF, PNG, signedIn, storeRequest } from '../support';

const ENV = {
  RUSTFS_ENDPOINT: process.env['RUSTFS_ENDPOINT'],
  REDIS_URL: process.env['REDIS_URL'],
  CLAMD_HOST: process.env['CLAMD_HOST'],
};

const missing = Object.entries(ENV).filter(([, value]) => value === undefined);

if (process.env['UPLOADS_REQUIRE_SERVICES'] === '1' && missing.length > 0)
  throw new Error(
    `UPLOADS_REQUIRE_SERVICES=1 but ${missing.map(([n]) => n).join(', ')} is not set.`,
  );

// The EICAR test string, the harmless "virus" every scanner flags.
const EICAR = Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*');
const JOBS_PREFIX = `uploads-example-${randomUUID()}`;

let app: INestApplication;

const proxied = (browser: Browser, path: string, bytes: Buffer) =>
  browser.raw('POST', path, {
    headers: {
      origin: 'http://app.test',
      'sec-fetch-site': 'same-origin',
      'x-csrf-token': browser.cookies.get('csrf') ?? '',
      'content-type': 'application/octet-stream',
    },
    bytes,
  });

async function documentPath(browser: Browser, bytes: Buffer, type: string): Promise<string> {
  const intent = await browser.send('POST', '/documents/intent', {
    size: bytes.length,
    type,
    name: 'x',
  });

  expect(intent.status).toBe(201);

  return (intent.body['upload'] as { path: string }).path;
}

(missing.length > 0 ? describe.skip : describe)('the example on RustFS, clamd and Redis', () => {
  beforeAll(async () => {
    const vars = {
      ...process.env,
      STORE: 'rustfs',
      S3_BUCKET: `uploads-example-${randomUUID().slice(0, 12)}`,
      JOBS_PREFIX,
    };

    const booted = await bootApp({ vars, store: null, scanner: null });

    await ensureBucket(booted.config);
    app = booted.app;
  });

  afterAll(async () => {
    await app.close();

    const redis = new Redis(ENV.REDIS_URL ?? '', { maxRetriesPerRequest: 1 });
    const keys = await redis.keys(`${JOBS_PREFIX}:*`);

    if (keys.length > 0) await redis.del(...keys);

    redis.disconnect();
  });

  it('avatar: the browser PUTs to RustFS with the signed headers, then commits', async () => {
    const browser = await signedIn(app);

    const intent = await browser.send('POST', '/avatar/intent', {
      size: PNG.length,
      type: 'image/png',
      md5: md5(PNG),
    });

    const upload = intent.body['upload'] as {
      kind: string;
      url: string;
      headers: Record<string, string>;
    };

    expect(upload.kind).toBe('put');

    const put = await storeRequest('PUT', upload.url, upload.headers, PNG);

    expect(put.status).toBe(200);

    const commit = await browser.send('POST', '/avatar/commit', { grant: intent.body['grant'] });

    expect(commit.status).toBe(201);

    const link = await browser.send('GET', '/avatar');
    const served = await storeRequest('GET', String(link.body['url']));

    expect(served.status).toBe(200);
    expect(served.headers['content-type']).toBe('image/png');
    expect(served.body.equals(PNG)).toBe(true);
  });

  it('avatar: RustFS refuses a PUT with more bytes than the grant signed', async () => {
    const browser = await signedIn(app);

    const intent = await browser.send('POST', '/avatar/intent', {
      size: PNG.length,
      type: 'image/png',
      md5: md5(PNG),
    });

    const upload = intent.body['upload'] as { url: string; headers: Record<string, string> };
    const bigger = Buffer.concat([PNG, Buffer.alloc(1024)]);

    const put = await storeRequest(
      'PUT',
      upload.url,
      { ...upload.headers, 'Content-Length': String(bigger.length) },
      bigger,
    );

    expect(put.status).toBeGreaterThanOrEqual(400);
  });

  it('document: a clean PDF through the route is sealed and scanned by clamd', async () => {
    const browser = await signedIn(app);

    const uploaded = await proxied(
      browser,
      await documentPath(browser, PDF, 'application/pdf'),
      PDF,
    );

    expect(uploaded).toMatchObject({ status: 201, body: { type: 'application/pdf' } });
  });

  it('document: clamd flags EICAR and the upload is refused', async () => {
    const browser = await signedIn(app);

    const uploaded = await proxied(
      browser,
      await documentPath(browser, EICAR, 'text/plain'),
      EICAR,
    );

    expect(uploaded).toMatchObject({ status: 422, body: { error: { code: 'infected' } } });
  });

  it('the sweeps are scheduled on Redis, one scheduler each', async () => {
    const connection = new Redis(ENV.REDIS_URL ?? '', { maxRetriesPerRequest: null });
    const queue = new Queue('jobs-sweeps', { connection, prefix: JOBS_PREFIX });
    const deadline = Date.now() + 10_000;
    let keys: string[] = [];

    while (keys.length < 3 && Date.now() < deadline) {
      keys = (await queue.getJobSchedulers()).map((s) => s.key).sort();

      if (keys.length < 3) await new Promise((resolve) => setTimeout(resolve, 100));
    }

    await queue.close();
    connection.disconnect();

    expect(keys).toEqual(['uploads.orphans.avatar', 'uploads.orphans.document', 'uploads.staged']);
  });
});
