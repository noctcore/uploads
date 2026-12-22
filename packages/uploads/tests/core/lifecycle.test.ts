// The lifecycle end to end on the memory stores: audit ordering, intent
// refusals, both presign binds, proxied receive, downloads and usage errors.
import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  createUploads,
  memoryGrantStore,
  memoryObjectStore,
  UploadsUsageError,
  type PresignedUpload,
} from '../../src';
import { bumpableFence, scriptedScanner } from '../../src/testing';
import {
  avatarIntent,
  avatarPolicy,
  bodyOf,
  documentPolicy,
  md5,
  owned,
  PDF,
  PNG,
  presignedUpload,
  rig,
  sizes,
} from '../support';

describe('intent', () => {
  it('records the grant before the grant exists, and creates none when the audit hook throws', async () => {
    const order: string[] = [];
    const grants = memoryGrantStore();
    const create = grants.create.bind(grants);

    grants.create = async (...args) => {
      order.push('grant');

      return create(...args);
    };

    const uploads = await createUploads({
      environment: 'test',
      store: memoryObjectStore(),
      grants,
      fence: bumpableFence(),
      scanner: scriptedScanner(),
      policies: [avatarPolicy()],
      audit: {
        record: (event) => {
          order.push(event.type);

          if (order.includes('fail')) throw new Error('audit down');
        },
      },
    });

    const avatar = uploads.policies[0];

    if (avatar === undefined) throw new Error('no policy');

    await uploads.intent(avatar, avatarIntent(PNG));
    expect(order).toEqual(['grant.issued', 'grant']);

    order.push('fail');
    await expect(uploads.intent(avatar, avatarIntent(PNG))).rejects.toThrow('audit down');
    expect(grants.size).toBe(1);
  });

  it('refuses an undeclared type, a bad md5 and a missing md5 on a signed-put store', async () => {
    const r = await rig();

    expect(await r.uploads.intent(r.avatar, avatarIntent(PNG, { type: 'image/gif' }))).toEqual({
      ok: false,
      reason: 'type',
    });

    expect(await r.uploads.intent(r.avatar, avatarIntent(PNG, { md5: 'nope' }))).toEqual({
      ok: false,
      reason: 'md5',
    });

    const { md5: _drop, ...noMd5 } = avatarIntent(PNG);

    expect(await r.uploads.intent(r.avatar, noMd5)).toEqual({ ok: false, reason: 'md5' });

    expect(await r.uploads.intent(r.avatar, avatarIntent(PNG, { size: 0 }))).toEqual({
      ok: false,
      reason: 'size',
    });

    expect(r.audit.ofType('intent.refused')).toHaveLength(4);
    expect(r.grants.size).toBe(0);
  });

  it('throws for an unregistered policy, a bad principal or an ambiguous shape', async () => {
    const r = await rig();

    await expect(r.uploads.intent(avatarPolicy(), avatarIntent(PNG))).rejects.toThrow(
      UploadsUsageError,
    );

    await expect(
      r.uploads.intent(r.avatar, avatarIntent(PNG, { principalId: '' })),
    ).rejects.toThrow(UploadsUsageError);

    await expect(
      r.uploads.intent(r.avatar, avatarIntent(PNG, { shape: 'proxied' })),
    ).rejects.toThrow(/shape/u);
  });

  it('signs a PUT with length, type, md5 and if-none-match, and a POST without md5', async () => {
    const put = await rig();
    const intent = await put.uploads.intent(put.avatar, avatarIntent(PNG));

    expect(intent.ok && intent.upload).toMatchObject({
      kind: 'put',
      headers: {
        'Content-Length': String(PNG.length),
        'Content-Type': 'image/png',
        'Content-MD5': md5(PNG),
        'If-None-Match': '*',
      },
    });

    const post = await rig({ store: { presign: 'post-policy' } });
    const { md5: _drop, ...noMd5 } = avatarIntent(PNG);
    const postIntent = await post.uploads.intent(post.avatar, noMd5);

    expect(postIntent.ok && postIntent.upload.kind).toBe('post');
    expect(postIntent.ok && postIntent.expiresAt).toBe(post.clock.now() + 5 * 60_000);
  });
});

describe('commit', () => {
  it('seals under avatars/<scope>/, deletes the staging object and audits the commit', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const result = await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' });

    expect(result).toMatchObject({ ok: true, size: PNG.length, type: 'image/png' });
    expect(r.store.keys()).toEqual([result.ok ? result.key : '']);
    expect(r.audit.ofType('upload.committed')).toHaveLength(1);
  });

  it("answers 'expired' for a grant past its expiry even when the grant store still holds it", async () => {
    // A grant store that ignores the TTL (a Redis without expiry, a bug):
    // the record's own expiresAt still ends the grant.
    const lax = memoryGrantStore();
    const create = lax.create.bind(lax);

    lax.create = (id, record) => create(id, record, 365 * 24 * 60 * 60_000);

    const r = await rig({ config: { grants: lax } });
    const grant = await presignedUpload(r, PNG);

    r.clock.advance(5 * 60_000 + 1);

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it("answers 'missing' when nothing was uploaded", async () => {
    const r = await rig();
    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG));

    expect(
      await r.uploads.commit(r.avatar, {
        grant: intent.ok ? intent.grant : '',
        principalId: 'user-1',
      }),
    ).toEqual({ ok: false, reason: 'missing' });
  });

  it('refuses a grant of another policy or shape', async () => {
    const r = await rig();

    const intent = await r.uploads.intent(r.document, {
      principalId: 'user-1',
      scope: 't',
      size: PDF.length,
      type: 'application/pdf',
    });

    expect(
      await r.uploads.commit(r.document, {
        grant: intent.ok ? intent.grant : '',
        principalId: 'user-1',
      }),
    ).toEqual({ ok: false, reason: 'expired' });
  });

  it('reports a failed cleanup and still refuses', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, new Uint8Array([...PNG].reverse()));

    r.store.delete = () => Promise.reject(new Error('store down'));

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'signature',
    });

    expect(r.audit.ofType('cleanup.failed')).toHaveLength(1);
  });
});

describe('receive', () => {
  it('stores a proxied upload, seals it and returns the sha256 of what arrived', async () => {
    const r = await rig();

    const intent = await r.uploads.intent(r.document, {
      principalId: 'user-1',
      scope: 'tenant-1',
      size: PDF.length,
      type: 'application/pdf',
    });

    const result = await r.uploads.receive(r.document, {
      grant: intent.ok ? intent.grant : '',
      contentType: 'application/octet-stream',
      contentLength: String(PDF.length),
      body: bodyOf(PDF),
    });

    expect(result).toMatchObject({ ok: true, type: 'application/pdf', size: PDF.length });
    expect(result.ok && result.key).toMatch(/^docs\/tenant-1\/.+\.pdf$/u);
    expect(result.ok && result.sha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('a body that errors mid-stream is refused and leaves nothing', async () => {
    const r = await rig();

    const intent = await r.uploads.intent(r.document, {
      principalId: 'user-1',
      scope: 't',
      size: 100,
      type: 'application/pdf',
    });

    let sent = false;

    const body = new Readable({
      read() {
        if (sent) {
          this.destroy(new Error('reset by peer'));

          return;
        }

        sent = true;
        this.push(Buffer.from(PDF));
      },
    });

    expect(
      await r.uploads.receive(r.document, {
        grant: intent.ok ? intent.grant : '',
        contentType: 'application/octet-stream',
        contentLength: 100,
        body,
      }),
    ).toEqual({
      ok: false,
      reason: 'length',
    });

    expect(r.store.keys()).toEqual([]);
    // The count is what arrived before the break.
    expect(sizes(r)).toEqual({ declaredBytes: 100, actualBytes: PDF.length });
  });
});

describe('sizes on the refusal events', () => {
  it('intent.refused carries the size asked for, and only ever a finite number', async () => {
    const r = await rig();

    const cases: readonly [unknown, number | null][] = [
      [0, 0],
      [-5, -5],
      [1.5, 1.5],
      [Number.NaN, null],
      [Number.POSITIVE_INFINITY, null],
      ['10', null],
      [undefined, null],
      [{ size: 1 }, null],
    ];

    for (const [size, declaredBytes] of cases) {
      await r.uploads.intent(r.avatar, avatarIntent(PNG, { size: size as number }));
      expect(r.audit.ofType('intent.refused').at(-1)?.declaredBytes).toBe(declaredBytes);
    }

    // Refused for something else: the size asked for is still there.
    await r.uploads.intent(r.avatar, avatarIntent(PNG, { type: 'image/gif' }));
    expect(r.audit.ofType('intent.refused').at(-1)?.declaredBytes).toBe(PNG.length);
  });

  it('carries no size when no grant record was read', async () => {
    const r = await rig();
    const grant = 'A'.repeat(43);

    await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' });
    expect(sizes(r)).toEqual({ declaredBytes: null, actualBytes: null });

    await r.uploads.receive(r.document, {
      grant,
      contentType: 'text/plain',
      contentLength: 10,
      body: bodyOf(PDF),
    });

    expect(sizes(r)).toEqual({ declaredBytes: null, actualBytes: null });

    await r.uploads.receive(r.document, {
      grant,
      contentType: 'application/octet-stream',
      contentLength: 10,
      body: bodyOf(PDF),
    });

    expect(sizes(r)).toEqual({ declaredBytes: null, actualBytes: null });
  });

  it('expired carries the declared size of the record it read, and nothing measured', async () => {
    const lax = memoryGrantStore();
    const create = lax.create.bind(lax);

    // Keeps the record past its expiry, so the record's own expiresAt decides.
    lax.create = (id, record) => create(id, record, 365 * 24 * 60 * 60_000);

    const r = await rig({ config: { grants: lax } });
    const expired = { declaredBytes: PNG.length, actualBytes: null };
    const commit = { principalId: 'user-1' };

    await r.uploads.commit(r.avatar, {
      grant: await presignedUpload(r, PNG),
      principalId: 'user-2',
    });

    expect(sizes(r)).toEqual(expired);

    await r.uploads.commit(r.document, { ...commit, grant: await presignedUpload(r, PNG) });
    expect(sizes(r)).toEqual(expired);

    await r.uploads.receive(r.avatar, {
      grant: await presignedUpload(r, PNG),
      contentType: 'application/octet-stream',
      contentLength: 999,
      body: bodyOf(PNG),
    });

    expect(sizes(r)).toEqual(expired);

    const moved = await presignedUpload(r, PNG);

    r.fence.bump('user-1');
    await r.uploads.commit(r.avatar, { ...commit, grant: moved });
    expect(sizes(r)).toEqual(expired);

    const late = await presignedUpload(r, PNG);

    r.clock.advance(5 * 60_000 + 1);
    await r.uploads.commit(r.avatar, { ...commit, grant: late });
    expect(sizes(r)).toEqual(expired);

    expect(r.audit.ofType('upload.refused').map((event) => event.detail)).toEqual([
      'grant presented by another principal',
      'grant is for policy avatar',
      'grant is for the presigned shape',
      'session epoch moved',
      'grant expired',
    ]);
  });

  it('a presigned commit reports the staged size, and the client gets the reason alone', async () => {
    const r = await rig();

    const commit = async (grant: string) =>
      r.uploads.commit(r.avatar, { grant, principalId: 'user-1' });

    const measured = { declaredBytes: PNG.length, actualBytes: PNG.length };

    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG));

    expect(await commit(intent.ok ? intent.grant : '')).toStrictEqual({
      ok: false,
      reason: 'missing',
    });

    expect(sizes(r)).toEqual({ declaredBytes: PNG.length, actualBytes: null });

    const reversed = new Uint8Array([...PNG].reverse());

    expect(await commit(await presignedUpload(r, reversed))).toStrictEqual({
      ok: false,
      reason: 'signature',
    });

    expect(sizes(r)).toEqual(measured);

    const pdf = new Uint8Array(PNG.length);

    pdf.set(PDF.subarray(0, PNG.length));

    expect(await commit(await presignedUpload(r, pdf))).toStrictEqual({
      ok: false,
      reason: 'type',
    });

    expect(sizes(r)).toEqual(measured);

    r.scanner.setVerdict({ kind: 'infected', signature: 'Eicar-Test-Signature' });

    expect(await commit(await presignedUpload(r, PNG))).toStrictEqual({
      ok: false,
      reason: 'infected',
    });

    expect(sizes(r)).toEqual(measured);

    const moved = await presignedUpload(r, PNG);

    r.store.copy = () => Promise.resolve('changed');

    expect(await commit(moved)).toStrictEqual({ ok: false, reason: 'changed' });
    expect(sizes(r)).toEqual(measured);
  });

  it('a proxied upload reports the sealed size on the seal refusals', async () => {
    const r = await rig();

    const send = async (bytes: Uint8Array) => {
      const intent = await r.uploads.intent(r.document, {
        principalId: 'user-1',
        scope: 't',
        size: bytes.length,
        type: 'application/pdf',
      });

      return r.uploads.receive(r.document, {
        grant: intent.ok ? intent.grant : '',
        contentType: 'application/octet-stream',
        contentLength: bytes.length,
        body: bodyOf(bytes),
      });
    };

    const sized = (bytes: Uint8Array) => ({
      declaredBytes: bytes.length,
      actualBytes: bytes.length,
    });

    expect(await send(PNG)).toStrictEqual({ ok: false, reason: 'type' });
    expect(sizes(r)).toEqual(sized(PNG));

    const junk = new Uint8Array(12).fill(1);

    expect(await send(junk)).toStrictEqual({ ok: false, reason: 'signature' });
    expect(sizes(r)).toEqual(sized(junk));

    r.scanner.setVerdict({ kind: 'infected', signature: 'Eicar-Test-Signature' });
    expect(await send(PDF)).toStrictEqual({ ok: false, reason: 'infected' });
    expect(sizes(r)).toEqual(sized(PDF));

    r.store.copy = () => Promise.resolve('changed');
    expect(await send(PDF)).toStrictEqual({ ok: false, reason: 'changed' });
    expect(sizes(r)).toEqual(sized(PDF));
  });
});

describe('downloads', () => {
  it('openDownload pins the type, the disposition, nosniff and a sandbox CSP', async () => {
    const r = await rig();

    const intent = await r.uploads.intent(r.document, {
      principalId: 'u',
      scope: 't',
      size: PDF.length,
      type: 'application/pdf',
    });

    const result = await r.uploads.receive(r.document, {
      grant: intent.ok ? intent.grant : '',
      contentType: 'application/octet-stream',
      contentLength: PDF.length,
      body: bodyOf(PDF),
    });

    const download = await r.uploads.openDownload(
      r.document,
      owned(r, r.document, result.ok ? result.key : ''),
      {
        filename: 'Umowa ż.pdf',
      },
    );

    expect(download?.headers).toEqual({
      'Content-Type': 'application/pdf',
      'Content-Length': String(PDF.length),
      'Content-Disposition': `attachment; filename="Umowa z.pdf"; filename*=UTF-8''Umowa%20%C5%BC.pdf`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-store',
    });

    download?.body.destroy();
  });

  it('refuses inline on an attachment policy and keys of another policy', async () => {
    const r = await rig();
    const missing = owned(r, r.document, 'docs/t/00000000-0000-4000-8000-000000000000.pdf');

    await expect(
      r.uploads.openDownload(r.document, missing, { disposition: 'inline' }),
    ).rejects.toThrow(/attachments only/u);

    await expect(r.uploads.downloadUrl(r.avatar, missing)).rejects.toThrow(UploadsUsageError);
    expect(await r.uploads.openDownload(r.document, missing)).toBeNull();
  });

  it('downloadUrl lets an inline policy force attachment', async () => {
    const r = await rig();

    const result = await r.uploads.commit(r.avatar, {
      grant: await presignedUpload(r, PNG),
      principalId: 'user-1',
    });

    const url = new URL(
      await r.uploads.downloadUrl(r.avatar, owned(r, r.avatar, result.ok ? result.key : ''), {
        disposition: 'attachment',
        filename: 'me.png',
      }),
    );

    expect(url.searchParams.get('response-content-disposition')).toBe(
      `attachment; filename="me.png"; filename*=UTF-8''me.png`,
    );
  });

  it('the presigned PUT can only be used once (store if-none-match)', async () => {
    const r = await rig();
    const intent = await r.uploads.intent(r.avatar, avatarIntent(PNG));
    const upload = (intent.ok ? intent.upload : null) as PresignedUpload;

    expect((await r.store.send(upload, { body: PNG })).status).toBe(200);
    expect((await r.store.send(upload, { body: PNG })).status).toBe(412);
  });
});

describe('stat and delete', () => {
  it('stat answers size, the pinned type and last modified for an owned key, null when gone', async () => {
    const r = await rig();

    const result = await r.uploads.commit(r.avatar, {
      grant: await presignedUpload(r, PNG),
      principalId: 'user-1',
    });

    const key = owned(r, r.avatar, result.ok ? result.key : '');
    const stat = await r.uploads.stat(r.avatar, key);

    expect(stat).toMatchObject({ key: key.key, size: PNG.length, type: 'image/png' });
    expect(stat?.lastModified).toBeInstanceOf(Date);

    const missing = owned(r, r.avatar, 'avatars/user-1/00000000-0000-4000-8000-000000000000.png');

    expect(await r.uploads.stat(r.avatar, missing)).toBeNull();
  });

  it('delete removes one owned object, says whether it existed and leaves the rest', async () => {
    const r = await rig();
    const keys: string[] = [];

    for (let i = 0; i < 2; i += 1) {
      const result = await r.uploads.commit(r.avatar, {
        grant: await presignedUpload(r, PNG),
        principalId: 'user-1',
      });

      keys.push(result.ok ? result.key : '');
    }

    const [first = '', second = ''] = keys;

    expect(await r.uploads.delete(r.avatar, owned(r, r.avatar, first))).toBe(true);
    expect(await r.uploads.delete(r.avatar, owned(r, r.avatar, first))).toBe(false);
    expect(r.store.keys()).toEqual([second]);
    expect(await r.uploads.stat(r.avatar, owned(r, r.avatar, first))).toBeNull();
  });
});

describe('documentPolicy fixture', () => {
  it('is proxied only', () => {
    expect(documentPolicy().shapes).toEqual(['proxied']);
  });
});
