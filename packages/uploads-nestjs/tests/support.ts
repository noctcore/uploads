// Shared fixtures: an uploads service on the memory stores, a Nest app on
// Express listening on a loopback port, and a raw HTTP client that can send
// exactly the headers a case needs (chunked bodies, wrong lengths).
import 'reflect-metadata';

import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Controller, Module, type INestApplication, type Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  definePolicy,
  memoryGrantStore,
  memoryObjectStore,
  mib,
  unsniffable,
  type Policy,
  type UploadsConfig,
} from '@noctcore/uploads';
import { scriptedScanner } from '@noctcore/uploads/testing';

import { ProxiedUploadRoute, UploadsModule } from '../src';

export const PDF = Buffer.from('%PDF-1.7\n%âã\n1 0 obj\n<<>>\nendobj\n');

export const documentPolicy = (): Policy =>
  definePolicy('document', {
    prefix: 'docs',
    types: {
      'application/pdf': 'sniffed',
      'text/plain': unsniffable('no magic number; served as an attachment'),
    },
    maxBytes: mib(1),
    shapes: ['proxied'],
    scan: 'required',
  });

export const avatarPolicy = (): Policy =>
  definePolicy('avatar', {
    prefix: 'avatars',
    types: { 'image/png': 'sniffed' },
    maxBytes: mib(1),
    shapes: ['presigned'],
    scan: 'required',
    serve: { disposition: 'inline' },
  });

export function testConfig(policies: readonly Policy[]): UploadsConfig {
  return {
    environment: 'test',
    store: memoryObjectStore(),
    grants: memoryGrantStore(),
    fence: { off: 'tests have no sessions' },
    scanner: scriptedScanner(),
    policies,
  };
}

@Controller('uploads')
export class UploadRoute extends ProxiedUploadRoute {}

export interface BootOptions {
  readonly config: UploadsConfig;
  readonly route?: Type;
  /** Runs on the Express instance before `init`, where Nest adds its body parsers. */
  readonly before?: (app: INestApplication) => void;
}

export interface Running {
  readonly app: INestApplication;
  readonly url: string;
  close(): Promise<void>;
}

/** Boots the module and route on Express with Nest's default JSON and urlencoded parsers on. */
export async function boot(options: BootOptions): Promise<Running> {
  @Module({
    imports: [UploadsModule.forRoot(options.config)],
    controllers: [options.route ?? UploadRoute],
  })
  class AppModule {}

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication({ logger: false });

  options.before?.(app);
  await app.listen(0, '127.0.0.1');

  const server = app.getHttpServer() as Server;
  const { port } = server.address() as AddressInfo;

  return { app, url: `http://127.0.0.1:${port}`, close: () => app.close() };
}

export interface RawResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: unknown;
}

/**
 * POSTs `body` with exactly `headers`. `chunked: true` sends the body without
 * a Content-Length (Node then uses Transfer-Encoding: chunked).
 */
export function post(
  url: string,
  headers: Record<string, string>,
  body: Buffer,
  chunked = false,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: 'POST', headers }, (res) => {
      const chunks: Buffer[] = [];

      res.on('data', (chunk: Buffer) => chunks.push(chunk));

      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');

        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: text === '' ? null : (JSON.parse(text) as unknown),
        });
      });
    });

    // A server that answers before reading the body may reset the socket
    // while the body is still going out; the answer has already arrived.
    req.on('error', reject);

    if (chunked) {
      req.write(body.subarray(0, 4));
      req.end(body.subarray(4));
    } else {
      req.end(body);
    }
  });
}

export const octet = (length: number): Record<string, string> => ({
  'content-type': 'application/octet-stream',
  'content-length': String(length),
});
