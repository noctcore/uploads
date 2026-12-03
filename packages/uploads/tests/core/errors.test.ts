// The error contract: refusals come back as results, outages of the ports
// (object store, grant store, fence, scanner) throw one typed error with a
// `retryable` flag, and a spent grant is put back with its remaining TTL
// when nothing was sealed, so a client that committed too early or met an
// outage can retry with the same grant.
import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { UploadsUnavailableError, UploadsUsageError } from '../../src';
import { avatarIntent, bodyOf, PDF, PNG, presignedUpload, rig, stagingKeys } from '../support';

const down = (): Promise<never> => Promise.reject(new Error('ECONNREFUSED 127.0.0.1:9000'));

async function proxiedIntent(r: Awaited<ReturnType<typeof rig>>): Promise<string> {
  const intent = await r.uploads.intent(r.document, {
    principalId: 'user-1',
    scope: 't',
    size: PDF.length,
    type: 'application/pdf',
  });

  if (!intent.ok) throw new Error(`intent refused: ${intent.reason}`);

  return intent.grant;
}

describe('outages throw UploadsUnavailableError, never a raw error', () => {
  it('a grant store outage on intent and on commit names its source and is retryable', async () => {
    const r = await rig();

    r.grants.create = down;

    const intent = r.uploads.intent(r.avatar, avatarIntent(PNG));

    await expect(intent).rejects.toBeInstanceOf(UploadsUnavailableError);
    await expect(intent).rejects.toMatchObject({ source: 'grant_store', retryable: true });

    const r2 = await rig();
    const grant = await presignedUpload(r2, PNG);

    r2.grants.take = down;

    const commit = r2.uploads.commit(r2.avatar, { grant, principalId: 'user-1' });

    await expect(commit).rejects.toMatchObject({
      name: 'UploadsUnavailableError',
      source: 'grant_store',
      retryable: true,
    });
  });

  it('keeps the raw error as its cause', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    r.store.head = down;

    const error: unknown = await r.uploads
      .commit(r.avatar, { grant, principalId: 'user-1' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(UploadsUnavailableError);
    expect((error as UploadsUnavailableError).source).toBe('object_store');
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(((error as Error).cause as Error).message).toMatch(/ECONNREFUSED/u);
  });

  it('a fence outage is typed too', async () => {
    const r = await rig();

    r.fence.read = down;

    await expect(r.uploads.intent(r.avatar, avatarIntent(PNG))).rejects.toMatchObject({
      source: 'fence',
      retryable: true,
    });
  });

  it('a store outage on downloads, purge and sweeps is typed', async () => {
    const r = await rig();

    r.store.head = down;
    r.store.deletePrefix = down;
    r.store.list = down;

    const key = r.uploads
      .parseKey(r.avatar, 'avatars/user-1/00000000-0000-4000-8000-000000000000.png')
      ?.ownedBy('user-1');

    if (key === null || key === undefined) throw new Error('fixture key does not parse');

    for (const call of [
      r.uploads.openDownload(r.avatar, key),
      r.uploads.stat(r.avatar, key),
      r.uploads.delete(r.avatar, key),
      r.uploads.purgeScope(r.avatar, 'user-1'),
      r.uploads.sweepStaged(),
    ]) {
      await expect(call).rejects.toMatchObject({ source: 'object_store', retryable: true });
    }
  });

  it('a usage error stays a usage error', async () => {
    const r = await rig();

    r.store.head = () => Promise.reject(new UploadsUsageError('key is not storable'));

    const grant = await presignedUpload(r, PNG);

    await expect(r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).rejects.toThrow(
      UploadsUsageError,
    );
  });
});

describe('a spent grant is put back when nothing was sealed', () => {
  it("'missing' puts the grant back, so the client can finish its PUT and commit again", async () => {
    const r = await rig();
    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG));

    if (!intent.ok) throw new Error('intent refused');

    expect(
      await r.uploads.commit(r.avatar, { grant: intent.grant, principalId: 'user-1' }),
    ).toEqual({ ok: false, reason: 'missing' });

    expect(r.audit.ofType('grant.restored')).toHaveLength(1);

    await r.store.send(intent.upload as never, { body: PNG });

    expect(
      await r.uploads.commit(r.avatar, { grant: intent.grant, principalId: 'user-1' }),
    ).toMatchObject({ ok: true });
  });

  it('the put back grant keeps its original expiry', async () => {
    const r = await rig();
    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG));

    if (!intent.ok) throw new Error('intent refused');

    r.clock.advance(4 * 60_000);
    await r.uploads.commit(r.avatar, { grant: intent.grant, principalId: 'user-1' });
    await r.store.send(intent.upload as never, { body: PNG });
    r.clock.advance(60_000 + 1);

    expect(
      await r.uploads.commit(r.avatar, { grant: intent.grant, principalId: 'user-1' }),
    ).toEqual({ ok: false, reason: 'expired' });
  });

  it('a store outage before the seal puts the grant back and keeps the staged object', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const head = r.store.head.bind(r.store);

    r.store.head = down;

    await expect(
      r.uploads.commit(r.avatar, { grant, principalId: 'user-1' }),
    ).rejects.toMatchObject({ source: 'object_store', retryable: true });

    expect(stagingKeys(r)).toHaveLength(1);
    r.store.head = head;

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toMatchObject({
      ok: true,
    });
  });

  it('a scanner outage puts the grant back and leaves no sealed copy', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    r.scanner.setVerdict({ kind: 'unavailable', reason: 'connect_failed' });

    await expect(
      r.uploads.commit(r.avatar, { grant, principalId: 'user-1' }),
    ).rejects.toMatchObject({ source: 'scanner', retryable: true });

    expect(r.store.keys().filter((key) => key.startsWith('avatars/'))).toEqual([]);
    expect(stagingKeys(r)).toHaveLength(1);

    r.scanner.setVerdict({ kind: 'clean' });

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toMatchObject({
      ok: true,
    });
  });

  it('a fence outage after the take puts the grant back', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const read = r.fence.read;

    r.fence.read = down;

    await expect(
      r.uploads.commit(r.avatar, { grant, principalId: 'user-1' }),
    ).rejects.toMatchObject({ source: 'fence', retryable: true });

    r.fence.read = read;

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toMatchObject({
      ok: true,
    });
  });

  it('an outage whose grant cannot be put back is not retryable', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    r.store.head = down;
    r.grants.create = down;

    await expect(
      r.uploads.commit(r.avatar, { grant, principalId: 'user-1' }),
    ).rejects.toMatchObject({ source: 'object_store', retryable: false });

    expect(r.audit.ofType('grant.restore_failed')).toHaveLength(1);
  });

  it('a grant that expired before it could be put back is audited as skipped', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    // The outage lasts past the grant's TTL, so there is nothing left to put back.
    r.store.head = async () => {
      r.clock.advance(10 * 60_000);

      return down();
    };

    await expect(
      r.uploads.commit(r.avatar, { grant, principalId: 'user-1' }),
    ).rejects.toMatchObject({ source: 'object_store', retryable: false });

    expect(r.audit.ofType('grant.restore_skipped')).toMatchObject([
      { policy: 'avatar', principalId: 'user-1', reason: 'object_store' },
    ]);

    expect(r.audit.ofType('grant.restore_failed')).toEqual([]);
  });

  it('a store outage while a proxied body is written puts the grant back', async () => {
    const r = await rig();
    const grant = await proxiedIntent(r);
    const putStream = r.store.putStream.bind(r.store);

    r.store.putStream = async (key, body) => {
      body.resume();

      return down();
    };

    await expect(
      r.uploads.receive(r.document, {
        grant,
        contentType: 'application/octet-stream',
        contentLength: PDF.length,
        body: bodyOf(PDF),
      }),
    ).rejects.toMatchObject({ source: 'object_store', retryable: true });

    r.store.putStream = putStream;

    expect(
      await r.uploads.receive(r.document, {
        grant,
        contentType: 'application/octet-stream',
        contentLength: PDF.length,
        body: bodyOf(PDF),
      }),
    ).toMatchObject({ ok: true });
  });

  it('a client body that fails is still a length refusal and burns the grant', async () => {
    const r = await rig();
    const grant = await proxiedIntent(r);

    const body = new Readable({
      read() {
        this.destroy(new Error('reset by peer'));
      },
    });

    expect(
      await r.uploads.receive(r.document, {
        grant,
        contentType: 'application/octet-stream',
        contentLength: PDF.length,
        body,
      }),
    ).toEqual({ ok: false, reason: 'length' });

    expect(r.audit.ofType('grant.restored')).toEqual([]);
  });

  it('a refusal after the seal never puts the grant back', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, new Uint8Array([...PNG].reverse()));

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'signature',
    });

    expect(r.grants.size).toBe(0);
    expect(stagingKeys(r)).toEqual([]);
  });
});
