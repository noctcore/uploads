// U4: swap the bytes after the check (time of check to time of use on a live
// presigned grant).
//
// A presigned URL stays usable until it expires, so a client can re-upload
// different bytes to the staging key while the server is checking it.
//
// Stopped by: seal.ts. Every read of the staging object is pinned to the ETag
//   the head saw, the copy uses CopySourceIfMatch, and the sniff and scan run
//   again on the sealed copy, pinned to its own ETag.
// Learn: The attack table, U4 (/uploads/learn/attacks/#u4)
import { describe, expect, it } from 'vitest';

import type { MemoryObjectStore } from '../../src';
import { HTML, JPEG, PNG, presignedUpload, rig, stagingKeys } from '../support';

/** Run `swap` right before the store serves the `n`th call of `method`. */
function swapBefore(
  store: MemoryObjectStore,
  method: 'readRange' | 'copy' | 'open',
  swap: () => void,
): void {
  const original = store[method].bind(store) as (...args: unknown[]) => Promise<unknown>;

  (store as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
    swap();

    return original(...args);
  };
}

describe('U4 bytes-swapped-mid-commit-answer-changed', () => {
  it("answers 'changed' when the staged bytes move between the head and the sniff", async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const [staging] = stagingKeys(r);

    swapBefore(r.store, 'readRange', () => r.store.write(staging as string, HTML, 'image/png'));

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'changed',
    });

    expect(r.store.keys()).toEqual([]);
  });

  it("answers 'changed' when the staged bytes move between the sniff and the copy", async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const [staging] = stagingKeys(r);
    // Same size and still starts like a PNG, so only the ETag pin catches it.
    const evil = Uint8Array.from(PNG);

    evil[PNG.length - 1] = 0xee;
    swapBefore(r.store, 'copy', () => r.store.write(staging as string, evil, 'image/png'));

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'changed',
    });

    expect(r.store.keys()).toEqual([]);
  });

  it("answers 'changed' when a store's copy ignores the ETag pin and copies swapped bytes", async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const [staging] = stagingKeys(r);
    const evil = Uint8Array.from(PNG);

    evil[PNG.length - 1] = 0xee;

    const copy = r.store.copy.bind(r.store);

    // A store like s3rver: the client swaps the bytes, and the copy ignores CopySourceIfMatch.
    r.store.copy = async (from, to, options) => {
      const swappedEtag = r.store.write(staging as string, evil, 'image/png');

      return copy(from, to, { ...options, ifMatch: swappedEtag });
    };

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'changed',
    });

    expect(r.store.keys()).toEqual([]);
  });

  it('scans the sealed copy, never the staging key the client can still write', async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const opened: string[] = [];
    const open = r.store.open.bind(r.store);

    r.store.open = (key, etag) => {
      opened.push(key);

      return open(key, etag);
    };

    const result = await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' });

    expect(result.ok).toBe(true);
    expect(opened).toEqual([result.ok ? result.key : '']);
    expect(opened[0]?.startsWith('avatars/user-1/')).toBe(true);
  });

  it("answers 'changed' when the sealed copy sniffs as another type than the staged object", async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const readRange = r.store.readRange.bind(r.store);

    // The store serves other leading bytes for the sealed copy than it
    // copied: the second sniff must catch it, not trust the first.
    r.store.readRange = async (key, length, etag) =>
      key.startsWith('avatars/') ? JPEG.subarray(0, length) : readRange(key, length, etag);

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'changed',
    });

    expect(r.store.keys()).toEqual([]);
  });

  it("answers 'size' when the sealed copy has another size than the staged object", async () => {
    const r = await rig();
    const grant = await presignedUpload(r, PNG);
    const head = r.store.head.bind(r.store);

    r.store.head = async (key) => {
      const found = await head(key);

      return key.startsWith('avatars/') && found !== null
        ? { ...found, size: found.size + 1 }
        : found;
    };

    expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
      ok: false,
      reason: 'size',
    });

    expect(r.store.keys()).toEqual([]);
  });
});
