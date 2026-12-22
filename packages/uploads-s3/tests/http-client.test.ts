// The test client must send what a case says it sends: a "chunked" signed PUT
// that quietly gains a Content-Length again proves nothing about the store.
// A loopback server records the request as it arrives on the wire.
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { PresignedUpload } from '@noctcore/uploads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { sendPresigned } from './support/http-client';

interface Received {
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

const received: Received[] = [];

const server = createServer((req, res) => {
  const chunks: Buffer[] = [];

  req.on('data', (chunk: Buffer) => chunks.push(chunk));

  req.on('end', () => {
    received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
    res.end('ok');
  });
});

let url = '';

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/bucket/key`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error === undefined ? resolve() : reject(error))),
  );
});

const put = (): PresignedUpload => ({
  kind: 'put',
  url,
  headers: { 'Content-Type': 'image/png', 'Content-Length': '5' },
});

describe('sendPresigned', () => {
  it('sends the signed Content-Length as given', async () => {
    received.length = 0;
    await sendPresigned(put(), { body: new TextEncoder().encode('hello') });

    expect(received[0]?.headers['content-length']).toBe('5');
    expect(received[0]?.headers['transfer-encoding']).toBeUndefined();
  });

  it('sends a chunked PUT chunked, with no Content-Length', async () => {
    received.length = 0;

    await sendPresigned(put(), {
      body: new TextEncoder().encode('hello'),
      headers: { 'Content-Length': '', 'Transfer-Encoding': 'chunked' },
    });

    expect(received[0]?.headers['content-length']).toBeUndefined();
    expect(received[0]?.headers['transfer-encoding']).toBe('chunked');
    expect(received[0]?.body).toBe('hello');
  });

  it('sends one form field per name when an override differs only in casing', async () => {
    received.length = 0;

    await sendPresigned(
      { kind: 'post', url, fields: { 'Content-Type': 'image/png' } },
      { body: new TextEncoder().encode('hello'), fields: { 'content-type': 'image/svg+xml' } },
    );

    expect(received[0]?.body).toContain('name="content-type"\r\n\r\nimage/svg+xml');
    expect(received[0]?.body).not.toContain('name="Content-Type"');
  });
});
