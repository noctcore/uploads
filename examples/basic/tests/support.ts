// Boots the real AppModule with test settings, the same csrfGate wiring as
// main.ts, and a browser-like client that keeps cookies and sends what a
// same-origin page sends.
import 'reflect-metadata';

import { createHash, randomUUID } from 'node:crypto';
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { memoryObjectStore, type ObjectStore, type Scanner } from '@noctcore/uploads';
import { scriptedScanner } from '@noctcore/uploads/testing';
import request from 'supertest';

import { configureApp } from '../src/app';
import { AppModule } from '../src/app.module';
import { readConfig } from '../src/config';
import { SCANNER, STORE } from '../src/infra.module';

export const ORIGIN = 'http://app.test';

export const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);
export const PDF = Buffer.from('%PDF-1.7\n%âã\n1 0 obj\n<<>>\nendobj\n');

export const md5 = (bytes: Buffer): string => createHash('md5').update(bytes).digest('base64');

export interface BootOptions {
  readonly vars?: Record<string, string | undefined>;
  /** Defaults to a memory store and a scanner that answers clean. */
  readonly store?: ObjectStore | null;
  readonly scanner?: Scanner | null;
}

export async function bootApp(options: BootOptions = {}) {
  const config = readConfig({
    AUTH_SECRET: 'example-auth-secret-at-least-32-bytes!',
    CSRF_SECRET: 'example-csrf-secret-at-least-32-bytes!',
    APP_ORIGIN: ORIGIN,
    STORE: 'memory',
    JOBS_PREFIX: `uploads-example-${randomUUID()}`,
    ...options.vars,
  });

  const store = options.store === undefined ? memoryObjectStore() : options.store;
  const scanner = options.scanner === undefined ? scriptedScanner() : options.scanner;
  let builder = Test.createTestingModule({ imports: [AppModule.withConfig(config)] });

  if (store !== null) builder = builder.overrideProvider(STORE).useValue(store);
  if (scanner !== null) builder = builder.overrideProvider(SCANNER).useValue(scanner);

  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication({ logger: false });

  configureApp(app);

  // Mounted right after configureApp and before init, which is where Nest adds
  // its body parsers: every request recorded here got past csrfGate and would
  // reach the parsers. The CSRF test asserts a forged request never shows up.
  const pastGate: IncomingHttpHeaders[] = [];

  app.use((req: IncomingMessage, _res: ServerResponse, next: () => void) => {
    pastGate.push(req.headers);
    next();
  });

  await app.init();

  return { app, config, store, pastGate };
}

type Method = 'GET' | 'POST' | 'DELETE';

export interface Sent {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Record<string, string>;
  readonly raw: Buffer;
}

export class Browser {
  readonly cookies = new Map<string, string>();

  constructor(private readonly app: INestApplication) {}

  /** A same-origin page: Origin, Sec-Fetch-Site and the CSRF header from its cookie. */
  send(method: Method, path: string, body?: object): Promise<Sent> {
    return this.raw(method, path, {
      headers: {
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
        'x-csrf-token': this.cookies.get('csrf') ?? '',
      },
      ...(body === undefined ? {} : { json: body }),
    });
  }

  /** Sends exactly these headers (plus the cookies the browser holds). */
  async raw(
    method: Method,
    path: string,
    options: { headers: Record<string, string>; json?: object; bytes?: Buffer },
  ): Promise<Sent> {
    const server = request(this.app.getHttpServer() as Parameters<typeof request>[0]);

    const pending =
      method === 'GET'
        ? server.get(path)
        : method === 'DELETE'
          ? server.delete(path)
          : server.post(path);

    for (const [name, value] of Object.entries(options.headers)) void pending.set(name, value);

    void pending
      .set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '))
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];

        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });

    const response =
      options.json !== undefined
        ? await pending.send(options.json)
        : options.bytes !== undefined
          ? await pending.send(options.bytes)
          : await pending;

    this.keepCookies(response.headers['set-cookie'] as string[] | string | undefined);

    const raw = response.body as Buffer;
    const type = String(response.headers['content-type'] ?? '');

    return {
      status: response.status,
      headers: response.headers as Record<string, string>,
      raw,
      body:
        type.includes('json') && raw.length > 0
          ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>)
          : {},
    };
  }

  private keepCookies(raw: string[] | string | undefined): void {
    for (const line of raw === undefined ? [] : [raw].flat()) {
      const [pair = '', ...attributes] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);

      if (attributes.some((a) => a.trim().toLowerCase() === 'max-age=0')) this.cookies.delete(name);
      else this.cookies.set(name, decodeURIComponent(pair.slice(eq + 1)));
    }
  }
}

/** Registers and signs in a fresh user; the browser then holds a session and a CSRF cookie. */
export async function signedIn(app: INestApplication): Promise<Browser> {
  const browser = new Browser(app);
  const email = `u-${randomUUID()}@example.test`;
  const password = 'a long enough example password';

  await browser.send('GET', '/auth/session');
  await expectStatus(browser.send('POST', '/auth/register', { email, password }), 201);
  await expectStatus(browser.send('POST', '/auth/login', { email, password }), 201);
  // A page load after sign-in hands out a CSRF cookie bound to the new session.
  await browser.send('GET', '/auth/session');

  return browser;
}

async function expectStatus(pending: Promise<Sent>, status: number): Promise<void> {
  const sent = await pending;

  if (sent.status !== status)
    throw new Error(`expected ${status}, got ${sent.status}: ${JSON.stringify(sent.body)}`);
}

/** One request straight to the store (a presigned PUT, a download link), with exactly these headers. */
export function storeRequest(
  method: 'GET' | 'PUT',
  url: string,
  headers: Readonly<Record<string, string>> = {},
  body?: Buffer,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(url), { method, headers }, (res) => {
      const chunks: Buffer[] = [];

      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);

      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
      );
    });

    req.on('error', reject);
    req.end(body);
  });
}
