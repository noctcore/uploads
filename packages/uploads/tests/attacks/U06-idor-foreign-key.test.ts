// U6: IDOR, attaching or deleting another user's object by naming its key.
//
// An endpoint that takes `{ key }` from the client and checks only that the
// key exists lets any user point their profile at, or delete, someone else's
// file.
//
// Stopped by: keys.ts `parseKey(...).ownedBy(scope)` (exact key shape, then
//   the owner check), uploads.ts (downloads, `stat` and `delete` take only a
//   key `ownedBy` made;
//   a grant is bound to its principal and scope, and another principal's
//   commit burns it).
// Learn: The attack table, U6 (/uploads/learn/attacks/#u6)
import { describe, expect, it } from 'vitest';

import {
  definePolicy,
  mib,
  UploadsUnavailableError,
  UploadsUsageError,
  type OwnedKey,
  type Policy,
} from '../../src';
import {
  bodyOf,
  documentPolicy,
  laxGrantStore,
  PDF,
  PNG,
  presignedUpload,
  rig,
  stagingKeys,
  type Rig,
} from '../support';

/** A proxied grant for a PDF under `policy`, for user-1. */
async function proxiedGrant(r: Rig, policy: Policy): Promise<string> {
  const intent = await r.uploads.intent(policy, {
    principalId: 'user-1',
    scope: 'user-1',
    size: PDF.length,
    type: 'application/pdf',
  });

  if (!intent.ok) throw new Error(`intent refused: ${intent.reason}`);

  return intent.grant;
}

/** The request a client makes to redeem a proxied grant. */
function send(r: Rig, policy: Policy, grant: string, body: ReturnType<typeof bodyOf>) {
  return r.uploads.receive(policy, {
    grant,
    contentType: 'application/octet-stream',
    contentLength: PDF.length,
    body,
  });
}

describe('U6 foreign-key-refused-on-attach-and-delete', () => {
  it("parseKey(...).ownedBy refuses another scope's key and every malformed key", async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const result = await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' });
    const key = result.ok ? result.key : '';

    expect(r.uploads.parseKey(r.avatar, key)?.ownedBy('user-1')?.key).toBe(key);
    expect(r.uploads.parseKey(r.avatar, key)?.ownedBy('user-2')).toBeNull();

    for (const hostile of [
      `${key}/../other.png`,
      key.replace('avatars/', 'docs/'),
      key.replace('.png', '.svg'),
      `/${key}`,
      `${key} `,
      'stage/avatar/user-1/00000000-0000-4000-8000-000000000000',
      'avatars/user-1/../../etc/passwd',
      null,
      42,
    ]) {
      expect(r.uploads.parseKey(r.avatar, hostile)).toBeNull();
    }
  });

  it('downloads take only a key ownedBy made, never a raw key or a look-alike', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const result = await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' });
    const key = result.ok ? result.key : '';
    const parsed = r.uploads.parseKey(r.avatar, key);
    const lookAlike = { ...parsed, owner: 'user-1' } as OwnedKey;

    for (const unchecked of [key, parsed, lookAlike] as OwnedKey[]) {
      await expect(r.uploads.downloadUrl(r.avatar, unchecked)).rejects.toThrow(/ownedBy/u);
      await expect(r.uploads.openDownload(r.avatar, unchecked)).rejects.toThrow(/ownedBy/u);
    }

    const ownKey = parsed?.ownedBy('user-1');

    expect(ownKey).not.toBeNull();
    await expect(r.uploads.downloadUrl(r.avatar, ownKey as OwnedKey)).resolves.toMatch(/^memory:/u);
    expect(Object.isFrozen(ownKey)).toBe(true);
  });

  it('refuses a commit by another principal, burns the grant and deletes the staged bytes', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-2' })).toEqual({
      ok: false,
      reason: 'expired',
    });

    // Gone at once, before the owner does anything.
    expect(r.store.keys()).toEqual([]);
    expect(r.grants.size).toBe(0);

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'expired',
    });

    expect(r.audit.ofType('grant.restored')).toEqual([]);

    // The owner starts over: a fresh intent and a new upload work.
    const fresh = await presignedUpload(r, PNG);

    expect(await r.uploads.commit(r.avatar, { grant: fresh, principalId: 'user-1' })).toMatchObject(
      { ok: true },
    );
  });

  it('accepts a principal of exactly 256 characters, the longest one allowed', async () => {
    const r = await rig();
    const principalId = 'u'.repeat(256);
    const grant = await presignedUpload(r, PNG, { principalId });

    expect(await r.uploads.commit(r.avatar, { grant, principalId })).toMatchObject({ ok: true });
  });

  it('throws for a commit that names no principal, and leaves the grant unspent', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    // What a route that forgot its 401 passes, whatever the types say.
    for (const principalId of [null, undefined, '', 42, 'u'.repeat(257)]) {
      await expect(
        r.uploads.commit(r.avatar, { grant, principalId: principalId as string }),
      ).rejects.toThrow(UploadsUsageError);
    }

    expect(r.grants.size).toBe(1);
    expect(stagingKeys(r)).toHaveLength(1);
    expect((await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).ok).toBe(true);
  });

  it('spends a presigned grant sent to receive, and leaves its staged object to the sweeps', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    expect(
      await r.uploads.receive(r.avatar, {
        grant,
        contentType: 'application/octet-stream',
        contentLength: PNG.length,
        body: bodyOf(PNG),
      }),
    ).toEqual({ ok: false, reason: 'expired' });

    expect(r.grants.size).toBe(0);
    expect(stagingKeys(r)).toHaveLength(1);
  });

  it('spends a grant committed under another policy and deletes its staged object', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    expect(await r.uploads.commit(r.document, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'expired',
    });

    expect(r.grants.size).toBe(0);
    expect(r.store.keys()).toEqual([]);
  });

  it('leaves the staged object of a grant for a policy this instance does not register', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const document = documentPolicy();

    // A second service on the same grant store and bucket.
    const other = await rig({
      config: { store: r.store, grants: r.grants, policies: [document] },
    });

    expect(await other.uploads.commit(document, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'expired',
    });

    expect(r.grants.size).toBe(0);
    expect(stagingKeys(r)).toHaveLength(1);
  });

  it('spends a grant whose epoch moved, deletes its staged object and restores nothing', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);

    r.fence.bump('user-1');

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'expired',
    });

    expect(r.grants.size).toBe(0);
    expect(r.store.keys()).toEqual([]);
    expect(r.audit.ofType('grant.restored')).toEqual([]);
  });

  it('deletes the staged object of an expired grant only when the grant store still holds it', async () => {
    for (const { grants, staged } of [
      { grants: laxGrantStore(), staged: 0 },
      // The store dropped the record, so the commit cannot know what was staged.
      { grants: undefined, staged: 1 },
    ]) {
      const r = await rig({ config: grants === undefined ? {} : { grants } });
      const held = grants ?? r.grants;
      const grant = await presignedUpload(r, PNG);

      r.clock.advance(5 * 60_000 + 1);

      expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
        ok: false,
        reason: 'expired',
      });

      expect(held.size).toBe(0);
      expect(stagingKeys(r)).toHaveLength(staged);
    }
  });

  it('spends a proxied grant given to commit and deletes what an outage left staged', async () => {
    const r = await rig();
    const grant = await proxiedGrant(r, r.document);

    r.scanner.setVerdict({ kind: 'unavailable', reason: 'source_error' });
    await expect(send(r, r.document, grant, bodyOf(PDF))).rejects.toThrow(UploadsUnavailableError);
    expect(r.grants.size).toBe(1);
    expect(stagingKeys(r)).toHaveLength(1);

    expect(await r.uploads.commit(r.document, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'expired',
    });

    expect(r.grants.size).toBe(0);
    expect(r.store.keys()).toEqual([]);
  });

  it('receive spends and refuses a grant of another policy, past its expiry or its epoch', async () => {
    const document = documentPolicy();

    const report = definePolicy('report', {
      prefix: 'reports',
      types: { 'application/pdf': 'sniffed' },
      maxBytes: mib(5),
      shapes: ['proxied'],
      scan: 'required',
    });

    const cases = [
      { redeem: report, spoil: () => undefined },
      // The lax store still holds the record after the clock passed it.
      { redeem: document, spoil: (r: Rig) => r.clock.advance(60 * 60_000) },
      { redeem: document, spoil: (r: Rig) => r.fence.bump('user-1') },
    ];

    for (const { redeem, spoil } of cases) {
      const grants = laxGrantStore();
      const r = await rig({ config: { grants, policies: [document, report] } });
      const grant = await proxiedGrant(r, document);
      const body = bodyOf(PDF);

      spoil(r);

      expect(await send(r, redeem, grant, body)).toEqual({ ok: false, reason: 'expired' });
      expect(body.readableFlowing).toBeNull();
      expect(grants.size).toBe(0);
      expect(r.store.keys()).toEqual([]);
      expect(r.audit.ofType('grant.restored')).toEqual([]);
    }
  });

  it('leaves the grant unspent when receive turns a request away by its headers', async () => {
    const r = await rig();
    const grant = await proxiedGrant(r, r.document);

    for (const headers of [
      { contentType: 'text/plain' },
      { transferEncoding: 'chunked' },
      { contentLength: undefined },
      { contentLength: '1e3' },
    ]) {
      const result = await r.uploads.receive(r.document, {
        grant,
        contentType: 'application/octet-stream',
        contentLength: PDF.length,
        body: bodyOf(PDF),
        ...headers,
      });

      expect(result.ok).toBe(false);
    }

    expect(r.grants.size).toBe(1);
    expect((await send(r, r.document, grant, bodyOf(PDF))).ok).toBe(true);
  });

  it('purgeScope deletes only the named scope', async () => {
    const r = await rig();

    for (const user of ['user-1', 'user-10']) {
      const grant = await presignedUpload(r, PNG, { principalId: user, scope: user });

      await r.uploads.commit(r.avatar, { grant, principalId: user });
    }

    expect(await r.uploads.purgeScope(r.avatar, 'user-1')).toBe(1);
    expect(r.store.keys().every((key) => key.startsWith('avatars/user-10/'))).toBe(true);
  });

  it('stat and delete take only a key ownedBy made, and never reach another policy', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const result = await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' });
    const key = result.ok ? result.key : '';
    const parsed = r.uploads.parseKey(r.avatar, key);
    const lookAlike = { ...parsed, owner: 'user-1' } as OwnedKey;

    for (const unchecked of [key, parsed, lookAlike, null] as OwnedKey[]) {
      await expect(r.uploads.stat(r.avatar, unchecked)).rejects.toThrow(/ownedBy/u);
      await expect(r.uploads.delete(r.avatar, unchecked)).rejects.toThrow(/ownedBy/u);
    }

    // user-2 asking for user-1's key gets no owned key to pass at all.
    expect(parsed?.ownedBy('user-2')).toBeNull();

    // An owned key of one policy is refused under another.
    const own = parsed?.ownedBy('user-1') as OwnedKey;

    await expect(r.uploads.stat(r.document, own)).rejects.toThrow(/not a key of policy/u);
    await expect(r.uploads.delete(r.document, own)).rejects.toThrow(/not a key of policy/u);
    expect(r.store.keys()).toEqual([key]);
  });

  it("purgeScope also deletes the scope's staged objects and no other scope's", async () => {
    const r = await rig();

    await presignedUpload(r, PNG, { principalId: 'user-1', scope: 'user-1' });
    await presignedUpload(r, PNG, { principalId: 'user-10', scope: 'user-10' });

    const committed = await r.uploads.commit(r.avatar, {
      grant: await presignedUpload(r, PNG, { principalId: 'user-1', scope: 'user-1' }),
      principalId: 'user-1',
    });

    expect(committed.ok).toBe(true);
    expect(await r.uploads.purgeScope(r.avatar, 'user-1')).toBeGreaterThanOrEqual(1);
    expect(r.store.keys().filter((key) => key.includes('/user-1/'))).toEqual([]);
    expect(r.store.keys().some((key) => key.includes('/user-10/'))).toBe(true);
  });
});
