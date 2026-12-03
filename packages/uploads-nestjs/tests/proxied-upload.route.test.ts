// The proxied route over real HTTP on Express, with Nest's default JSON and
// urlencoded parsers on: what it accepts, what it refuses, and that a refused
// request neither spends the grant nor is read.
import type { IncomingMessage } from 'node:http';

import { Controller } from '@nestjs/common';
import { UploadsUnavailableError } from '@noctcore/uploads';
import type { MemoryGrantStore, Policy, Uploads } from '@noctcore/uploads';
import type { ScriptedScanner } from '@noctcore/uploads/testing';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_REFUSAL_STATUS,
  ProxiedUploadRoute,
  refusalStatus,
  UPLOADS,
  type AcceptedUpload,
} from '../src';
import {
  avatarPolicy,
  boot,
  documentPolicy,
  octet,
  PDF,
  post,
  testConfig,
  type Running,
} from './support';

let running: Running | null = null;

afterEach(async () => {
  await running?.close();
  running = null;
});

async function start(options: Partial<Parameters<typeof boot>[0]> = {}) {
  const document = documentPolicy();
  const avatar = avatarPolicy();
  const config = testConfig([document, avatar]);

  running = await boot({ config, ...options });

  const uploads = running.app.get<string, Uploads>(UPLOADS);

  const grant = async (size = PDF.length, type = 'application/pdf') => {
    const intent = await uploads.intent(document, { principalId: 'u1', scope: 'u1', size, type });

    if (!intent.ok) throw new Error(`intent refused: ${intent.reason}`);

    return intent.grant;
  };

  return {
    url: running.url,
    uploads,
    grants: config.grants as MemoryGrantStore,
    scanner: config.scanner as ScriptedScanner,
    grant,
  };
}

describe('ProxiedUploadRoute', () => {
  it('accepts a raw octet-stream body of the declared length and seals it', async () => {
    const { url, grant } = await start();

    const answer = await post(`${url}/uploads/document/${await grant()}`, octet(PDF.length), PDF);

    expect(answer.status).toBe(201);

    expect(answer.body).toEqual({
      key: expect.stringMatching(/^docs\/u1\/[0-9a-f-]{36}\.pdf$/u) as unknown,
      size: PDF.length,
      type: 'application/pdf',
    });
  });

  it('refuses a JSON body with 415 and leaves the grant unspent', async () => {
    const { url, grant } = await start();
    const secret = await grant();
    const json = Buffer.from(JSON.stringify({ file: PDF.toString('base64') }));

    const refused = await post(
      `${url}/uploads/document/${secret}`,
      { 'content-type': 'application/json', 'content-length': String(json.length) },
      json,
    );

    expect(refused).toMatchObject({
      status: 415,
      headers: { connection: 'close' },
      body: { error: { code: 'media_type' } },
    });

    const accepted = await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF);

    expect(accepted.status).toBe(201);
  });

  it('refuses multipart and urlencoded bodies with 415', async () => {
    const { url, grant } = await start();

    for (const type of ['multipart/form-data; boundary=x', 'application/x-www-form-urlencoded']) {
      const answer = await post(
        `${url}/uploads/document/${await grant()}`,
        { 'content-type': type, 'content-length': String(PDF.length) },
        PDF,
      );

      expect(answer, type).toMatchObject({ status: 415, body: { error: { code: 'media_type' } } });
    }
  });

  it('refuses a chunked body before spending the grant', async () => {
    const { url, grant } = await start();
    const secret = await grant();

    const chunked = await post(
      `${url}/uploads/document/${secret}`,
      { 'content-type': 'application/octet-stream' },
      PDF,
      true,
    );

    expect(chunked).toMatchObject({ status: 400, body: { error: { code: 'length' } } });

    const accepted = await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF);

    expect(accepted.status).toBe(201);
  });

  it('refuses a Content-Length other than the declared size', async () => {
    const { url, grant } = await start();
    const longer = Buffer.concat([PDF, Buffer.from('extra')]);

    const answer = await post(
      `${url}/uploads/document/${await grant()}`,
      octet(longer.length),
      longer,
    );

    expect(answer).toMatchObject({ status: 400, body: { error: { code: 'length' } } });
  });

  it('answers 403 for an unknown or spent grant', async () => {
    const { url, grant } = await start();
    const secret = await grant();

    expect((await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF)).status).toBe(
      201,
    );

    const again = await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF);

    const unknown = await post(`${url}/uploads/document/${'x'.repeat(43)}`, octet(PDF.length), PDF);

    expect(again).toMatchObject({ status: 403, body: { error: { code: 'expired' } } });
    expect(unknown).toMatchObject({ status: 403, body: { error: { code: 'expired' } } });
  });

  it('answers 404 for a policy that is unknown or not proxied', async () => {
    const { url, grant } = await start();

    const unknown = await post(`${url}/uploads/nope/${await grant()}`, octet(PDF.length), PDF);
    const presigned = await post(`${url}/uploads/avatar/${await grant()}`, octet(PDF.length), PDF);

    expect(unknown).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } });
    expect(presigned).toMatchObject({ status: 404, body: { error: { code: 'not_found' } } });
  });

  it('refuses bytes the policy does not admit with 422', async () => {
    const { url, grant } = await start();
    const html = Buffer.from('<html><script>alert(1)</script></html>');

    const answer = await post(
      `${url}/uploads/document/${await grant(html.length, 'text/plain')}`,
      octet(html.length),
      html,
    );

    expect(answer).toMatchObject({ status: 422, body: { error: { code: 'type' } } });
  });

  it('answers 500 without spending the grant when a parser already read the body', async () => {
    const { url, grants, grant } = await start({
      // The misconfiguration: a global raw parser claims octet-stream.
      before: (app) => app.use(express.raw({ type: 'application/octet-stream' })),
    });

    const secret = await grant();

    const answer = await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF);

    expect(answer).toMatchObject({ status: 500, body: { error: { code: 'body_consumed' } } });
    expect(secret).not.toBe('');
    expect(grants.size).toBe(1);
  });

  it('runs allow before anything else and answers 429 when it says no', async () => {
    const seen: string[] = [];

    @Controller('uploads')
    class Limited extends ProxiedUploadRoute {
      protected override allow(_request: IncomingMessage, policy: Policy): boolean {
        seen.push(policy.name);

        return false;
      }
    }

    const { url, grant } = await start({ route: Limited });
    const secret = await grant();

    const limited = await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF);

    expect(limited).toMatchObject({ status: 429, body: { error: { code: 'rate_limited' } } });
    expect(seen).toEqual(['document']);
  });

  it('keeps the route body when a subclass defines a member named handle', async () => {
    @Controller('uploads')
    class Handling extends ProxiedUploadRoute {
      static calls = 0;

      // An app's own helper that happens to be called handle.
      handle(): string {
        Handling.calls += 1;

        return 'mine';
      }
    }

    const { url, grant } = await start({ route: Handling });

    const answer = await post(`${url}/uploads/document/${await grant()}`, octet(PDF.length), PDF);

    expect(answer.status).toBe(201);
    expect(Handling.calls).toBe(0);
  });

  it('answers with what accepted returns', async () => {
    const recorded: AcceptedUpload[] = [];

    @Controller('uploads')
    class Recording extends ProxiedUploadRoute {
      protected override accepted(upload: AcceptedUpload): unknown {
        recorded.push(upload);

        return { id: 'row-1' };
      }
    }

    const { url, grant } = await start({ route: Recording });
    const secret = await grant();

    const answer = await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF);

    expect(answer).toMatchObject({ status: 201, body: { id: 'row-1' } });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ grant: secret, policy: { name: 'document' } });
  });

  it('answers 503 unavailable with Connection: close when the grant store throws', async () => {
    const { url, grant, grants } = await start();
    const secret = await grant();

    grants.take = () => Promise.reject(new Error('redis down'));

    const failed = await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF);

    expect(failed).toMatchObject({
      status: 503,
      headers: { connection: 'close' },
      body: { error: { code: 'unavailable', retryable: true } },
    });
  });

  it('answers 503 unavailable when the scanner cannot judge, and the grant works again after', async () => {
    const { url, grant, scanner } = await start();
    const secret = await grant();

    scanner.setVerdict({ kind: 'unavailable', reason: 'connect_failed' });

    const failed = await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF);

    expect(failed).toMatchObject({
      status: 503,
      body: { error: { code: 'unavailable', retryable: true } },
    });

    scanner.setVerdict({ kind: 'clean' });

    const retried = await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF);

    expect(retried.status).toBe(201);
  });

  it('gives every refusal a status, and a reason added later the default', () => {
    expect(refusalStatus('scan_unavailable' as never)).toBe(DEFAULT_REFUSAL_STATUS);
    expect(refusalStatus('expired')).toBe(403);
    expect(DEFAULT_REFUSAL_STATUS).toBe(422);
  });

  it('answers 500 internal with Connection: close when allow or accepted throws', async () => {
    @Controller('uploads')
    class Throwing extends ProxiedUploadRoute {
      static where: 'allow' | 'accepted' = 'allow';

      protected override allow(): boolean {
        if (Throwing.where === 'allow') throw new Error('limiter down');

        return true;
      }

      protected override accepted(): unknown {
        throw new Error('database down');
      }
    }

    const { url, grant } = await start({ route: Throwing });

    for (const where of ['allow', 'accepted'] as const) {
      Throwing.where = where;

      const failed = await post(`${url}/uploads/document/${await grant()}`, octet(PDF.length), PDF);

      expect(failed).toMatchObject({
        status: 500,
        headers: { connection: 'close' },
        body: { error: { code: 'internal' } },
      });
    }
  });

  it('answers an outage thrown after the upload sealed as not retryable: the grant is spent', async () => {
    @Controller('uploads')
    class Recording extends ProxiedUploadRoute {
      static where: 'allow' | 'accepted' = 'allow';

      protected override allow(): boolean {
        if (Recording.where === 'allow')
          throw new UploadsUnavailableError('grant_store', 'limiter store down', {
            retryable: true,
          });

        return true;
      }

      protected override accepted(): unknown {
        throw new UploadsUnavailableError('object_store', 'row store down', { retryable: true });
      }
    }

    const { url, grant } = await start({ route: Recording });

    // Before anything ran the same outage is retryable: no grant was spent.
    const early = await post(`${url}/uploads/document/${await grant()}`, octet(PDF.length), PDF);

    expect(early).toMatchObject({
      status: 503,
      body: { error: { code: 'unavailable', retryable: true } },
    });

    Recording.where = 'accepted';

    const secret = await grant();
    const late = await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF);

    expect(late).toMatchObject({
      status: 503,
      headers: { connection: 'close' },
      body: { error: { code: 'unavailable', retryable: false } },
    });

    // And it is true: the grant is gone.
    const again = await post(`${url}/uploads/document/${secret}`, octet(PDF.length), PDF);

    expect(again).toMatchObject({ status: 403, body: { error: { code: 'expired' } } });
  });
});
