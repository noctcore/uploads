// The smoke test: boots the whole AppModule on the memory store with a
// scripted scanner and no Redis, then walks both upload shapes the way a
// browser would. No Docker; runs in every CI leg.
import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

import type { INestApplication } from '@nestjs/common';
import { describeRoutes } from '@noctcore/auth-nestjs';
import type { MemoryObjectStore, PresignedUpload, Uploads } from '@noctcore/uploads';
import { UPLOADS } from '@noctcore/uploads-nestjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { bootApp, Browser, md5, PDF, PNG, signedIn } from './support';

// The routes reachable without a session. Adding one is a decision a reviewer
// should see in the diff. The upload route is public to the session guard
// because the grant is its credential; CSRF still applies to it.
const PUBLIC_ROUTES = [
  'GET /health',
  'GET /auth/session',
  'POST /auth/register',
  'POST /auth/login',
  'POST /auth/logout',
  'POST /uploads/:policy/:grant',
];

let app: INestApplication;
let store: MemoryObjectStore;
let pastGate: IncomingHttpHeaders[];

beforeAll(async () => {
  const booted = await bootApp();

  app = booted.app;
  store = booted.store as MemoryObjectStore;
  pastGate = booted.pastGate;
});

afterAll(async () => {
  await app.close();
});

async function documentIntent(browser: Browser, bytes: Buffer, type = 'application/pdf') {
  const intent = await browser.send('POST', '/documents/intent', {
    size: bytes.length,
    type,
    name: '../../quarterly report.pdf',
  });

  expect(intent.status).toBe(201);

  return (intent.body['upload'] as { path: string }).path;
}

describe('AppModule', () => {
  it('opens exactly the routes on the public list', () => {
    const open = describeRoutes(app)
      .filter((route) => route.public)
      .map((route) => `${route.method} ${route.path}`)
      .sort();

    expect(open).toEqual([...PUBLIC_ROUTES].sort());
  });

  it('refuses the upload routes without a session', async () => {
    const browser = new Browser(app);

    await browser.send('GET', '/health');

    const answer = await browser.send('POST', '/avatar/intent', { size: 1, type: 'image/png' });

    expect(answer.status).toBe(401);
  });

  it('avatar: presigned upload, commit, then a pinned download link', async () => {
    const browser = await signedIn(app);

    const intent = await browser.send('POST', '/avatar/intent', {
      size: PNG.length,
      type: 'image/png',
      md5: md5(PNG),
    });

    expect(intent.status).toBe(201);

    // The browser uploads straight to the store with the signed headers.
    const upload = intent.body['upload'] as PresignedUpload;

    expect(upload.kind).toBe('put');
    expect(await store.send(upload, { body: PNG })).toEqual({ status: 200 });

    const commit = await browser.send('POST', '/avatar/commit', { grant: intent.body['grant'] });

    expect(commit.status).toBe(201);
    expect(commit.body['key']).toMatch(/^avatars\/[^/]+\/[0-9a-f-]{36}\.png$/u);

    const link = await browser.send('GET', '/avatar');
    const served = await store.serveDownload(String(link.body['url']));

    expect(served.status).toBe(200);
    expect(served.headers).toMatchObject({ 'content-type': 'image/png' });

    // A new avatar replaces the old one, and the old object is deleted.
    const next = await browser.send('POST', '/avatar/intent', {
      size: PNG.length,
      type: 'image/png',
      md5: md5(PNG),
    });

    await store.send(next.body['upload'] as PresignedUpload, { body: PNG });

    const replaced = await browser.send('POST', '/avatar/commit', { grant: next.body['grant'] });

    expect(replaced.status).toBe(201);
    expect(store.keys()).not.toContain(commit.body['key']);
    expect(store.keys()).toContain(replaced.body['key']);

    // A store outage is 503 unavailable, never 500.
    const presign = store.presign.bind(store);

    store.presign = () => Promise.reject(new Error('ECONNREFUSED'));

    try {
      const down = await browser.send('POST', '/avatar/intent', {
        size: PNG.length,
        type: 'image/png',
        md5: md5(PNG),
      });

      expect(down).toMatchObject({
        status: 503,
        body: { error: { code: 'unavailable', retryable: true } },
      });
    } finally {
      store.presign = presign;
    }
  });

  it('avatar: an HTML file declared as a PNG is refused at commit', async () => {
    const browser = await signedIn(app);
    const html = Buffer.from('<html><script>alert(1)</script></html>');

    const intent = await browser.send('POST', '/avatar/intent', {
      size: html.length,
      type: 'image/png',
      md5: md5(html),
    });

    await store.send(intent.body['upload'] as PresignedUpload, { body: html });

    const commit = await browser.send('POST', '/avatar/commit', { grant: intent.body['grant'] });

    expect(commit).toMatchObject({ status: 422, body: { error: { code: 'signature' } } });
  });

  it('document: proxied upload through the route, listed, downloaded as an attachment', async () => {
    const browser = await signedIn(app);
    const path = await documentIntent(browser, PDF);

    const uploaded = await browser.raw('POST', path, {
      headers: {
        origin: 'http://app.test',
        'sec-fetch-site': 'same-origin',
        'x-csrf-token': browser.cookies.get('csrf') ?? '',
        'content-type': 'application/octet-stream',
      },
      bytes: PDF,
    });

    expect(uploaded).toMatchObject({
      status: 201,
      body: { name: 'quarterly report.pdf', size: PDF.length, type: 'application/pdf' },
    });

    const list = await browser.send('GET', '/documents');
    const [row] = list.body['documents'] as { id: string }[];
    const download = await browser.send('GET', `/documents/${row?.id ?? ''}/download`);

    expect(download.status).toBe(200);
    expect(download.raw.equals(PDF)).toBe(true);

    expect(download.headers).toMatchObject({
      'content-type': 'application/pdf',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    });

    expect(download.headers['content-disposition']).toMatch(/^attachment;/u);
  });

  it("document: another user's id downloads and deletes nothing; the owner deletes it", async () => {
    const owner = await signedIn(app);
    const other = await signedIn(app);
    const path = await documentIntent(owner, PDF);
    const before = new Set(store.keys());

    await owner.raw('POST', path, {
      headers: {
        origin: 'http://app.test',
        'sec-fetch-site': 'same-origin',
        'x-csrf-token': owner.cookies.get('csrf') ?? '',
        'content-type': 'application/octet-stream',
      },
      bytes: PDF,
    });

    const [row] = (await owner.send('GET', '/documents')).body['documents'] as { id: string }[];
    const id = row?.id ?? '';
    const key = store.keys().find((stored) => !before.has(stored)) ?? '';

    expect(key).toMatch(/^docs\//u);
    expect((await other.send('GET', `/documents/${id}/download`)).status).toBe(404);
    expect((await other.send('DELETE', `/documents/${id}`)).status).toBe(404);
    expect(store.keys()).toContain(key);

    expect(await owner.send('DELETE', `/documents/${id}`)).toMatchObject({
      status: 200,
      body: { deleted: true },
    });

    expect(store.keys()).not.toContain(key);
    expect((await owner.send('GET', '/documents')).body['documents']).toEqual([]);
  });

  it('avatar: a failed delete of the replaced avatar after the commit still answers 201', async () => {
    const browser = await signedIn(app);

    const commitAvatar = async () => {
      const intent = await browser.send('POST', '/avatar/intent', {
        size: PNG.length,
        type: 'image/png',
        md5: md5(PNG),
      });

      await store.send(intent.body['upload'] as PresignedUpload, { body: PNG });

      return browser.send('POST', '/avatar/commit', { grant: intent.body['grant'] });
    };

    const first = await commitAvatar();
    const remove = store.delete.bind(store);

    store.delete = () => Promise.reject(new Error('ECONNREFUSED'));

    try {
      // The grant is spent and the row moved: a 503 here would tell the client
      // to retry a commit that can no longer succeed.
      const second = await commitAvatar();

      expect(second.status).toBe(201);

      // The old object is an orphan for the reconciler; the row names the new one.
      expect(store.keys()).toContain(first.body['key']);
      expect(store.keys()).toContain(second.body['key']);
    } finally {
      store.delete = remove;
    }
  });

  it('document: a failed store delete after the row is gone still answers 200', async () => {
    const owner = await signedIn(app);
    const path = await documentIntent(owner, PDF);

    await owner.raw('POST', path, {
      headers: {
        origin: 'http://app.test',
        'sec-fetch-site': 'same-origin',
        'x-csrf-token': owner.cookies.get('csrf') ?? '',
        'content-type': 'application/octet-stream',
      },
      bytes: PDF,
    });

    const [row] = (await owner.send('GET', '/documents')).body['documents'] as { id: string }[];
    const remove = store.delete.bind(store);

    store.delete = () => Promise.reject(new Error('ECONNREFUSED'));

    try {
      expect(await owner.send('DELETE', `/documents/${row?.id ?? ''}`)).toMatchObject({
        status: 200,
        body: { deleted: true },
      });
    } finally {
      store.delete = remove;
    }

    expect((await owner.send('GET', '/documents')).body['documents']).toEqual([]);
  });

  it('document: a store that fails mid download ends the response instead of hanging', async () => {
    const browser = await signedIn(app);
    const path = await documentIntent(browser, PDF);

    await browser.raw('POST', path, {
      headers: {
        origin: 'http://app.test',
        'sec-fetch-site': 'same-origin',
        'x-csrf-token': browser.cookies.get('csrf') ?? '',
        'content-type': 'application/octet-stream',
      },
      bytes: PDF,
    });

    const [row] = (await browser.send('GET', '/documents')).body['documents'] as { id: string }[];
    const open = store.open.bind(store);
    let source: Readable | null = null;

    store.open = () => {
      const failing = new Readable({ read() {} });

      failing.push(PDF.subarray(0, 4));
      setImmediate(() => failing.destroy(new Error('store connection reset')));
      source = failing;

      return Promise.resolve(failing);
    };

    let timer: NodeJS.Timeout | undefined;

    try {
      const settled = await Promise.race([
        browser.send('GET', `/documents/${row?.id ?? ''}/download`).then(
          () => 'settled',
          () => 'settled',
        ),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve('hung'), 2000);
        }),
      ]);

      expect(settled).toBe('settled');
      expect((source as Readable | null)?.destroyed).toBe(true);
    } finally {
      clearTimeout(timer);
      store.open = open;
    }

    expect((await browser.send('GET', '/health')).status).toBe(200);
  });

  it('document: a client that goes away mid download closes the store stream', async () => {
    const browser = await signedIn(app);
    const path = await documentIntent(browser, PDF);

    await browser.raw('POST', path, {
      headers: {
        origin: 'http://app.test',
        'sec-fetch-site': 'same-origin',
        'x-csrf-token': browser.cookies.get('csrf') ?? '',
        'content-type': 'application/octet-stream',
      },
      bytes: PDF,
    });

    const [row] = (await browser.send('GET', '/documents')).body['documents'] as { id: string }[];
    const open = store.open.bind(store);

    // A store stream that never fails and never ends on its own: only the
    // route can close it, so `destroyed` proves the route did.
    const source = new Readable({ read() {} });

    source.push(PDF.subarray(0, 4));
    store.open = () => Promise.resolve(source);

    await app.listen(0, '127.0.0.1');

    try {
      const { port } = (app.getHttpServer() as Server).address() as AddressInfo;

      await new Promise<void>((resolve, reject) => {
        const abort = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path: `/documents/${row?.id ?? ''}/download`,
            headers: {
              cookie: [...browser.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
            },
          },
          (response) => {
            // The first bytes arrived: the client leaves.
            response.once('data', () => {
              abort.destroy();
              resolve();
            });
          },
        );

        abort.on('error', () => undefined);
        abort.setTimeout(3000, () => reject(new Error('no response')));
        abort.end();
      });

      const deadline = Date.now() + 2000;

      while (!source.destroyed && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));

      expect(source.destroyed).toBe(true);
    } finally {
      store.open = open;
    }
  });

  it('sweeps work as plain functions without Redis', async () => {
    const uploads = app.get<string, Uploads>(UPLOADS);

    await expect(uploads.sweepStaged()).resolves.toMatchObject({ deleted: 0 });
  });
});

// U18, the CSRF half: the proxied route is @Public() to the session guard but
// never exempt from CSRF. csrfGate answers a cross-site post before any body
// parser or the route reads it, so the grant is not spent either. The probe
// middleware bootApp mounts where the parsers run proves the ordering: a
// forged request that reached it got past the gate, even if a later CSRF
// check still answered 403.
describe('upload-route-requires-csrf-header', () => {
  const octet = { 'content-type': 'application/octet-stream' };
  const reachedParsers = (probe: string) => pastGate.some((h) => h['x-probe'] === probe);

  it('refuses a cross-site POST without the CSRF header, and the grant still works after', async () => {
    const browser = await signedIn(app);
    const path = await documentIntent(browser, PDF);

    // A form on another site posting at the route: the browser attaches the
    // cookies, but the page cannot read or send the CSRF token.
    const forged = await browser.raw('POST', path, {
      headers: {
        ...octet,
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
        'x-probe': 'forged',
      },
      bytes: PDF,
    });

    expect(forged).toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } });
    expect(reachedParsers('forged')).toBe(false);

    // Same origin but no CSRF header: refused too, before the parsers.
    const headerless = await browser.raw('POST', path, {
      headers: {
        ...octet,
        origin: 'http://app.test',
        'sec-fetch-site': 'same-origin',
        'x-probe': 'headerless',
      },
      bytes: PDF,
    });

    expect(headerless.status).toBe(403);
    expect(reachedParsers('headerless')).toBe(false);

    // The refused requests never reached the route: the grant is unspent.
    const real = await browser.raw('POST', path, {
      headers: {
        ...octet,
        origin: 'http://app.test',
        'sec-fetch-site': 'same-origin',
        'x-csrf-token': browser.cookies.get('csrf') ?? '',
        'x-probe': 'real',
      },
      bytes: PDF,
    });

    expect(real.status).toBe(201);
    expect(reachedParsers('real')).toBe(true);
  });
});
