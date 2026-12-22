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
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';

import { describe, expect, it } from 'vitest';

import type { MemoryObjectStore } from '../../src';
import { HTML, JPEG, PNG, presignedUpload, rig, sizes, stagingKeys, type Rig } from '../support';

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

    expect(sizes(r)).toEqual({ declaredBytes: PNG.length, actualBytes: PNG.length });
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

    expect(sizes(r)).toEqual({ declaredBytes: PNG.length, actualBytes: PNG.length });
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

    expect(sizes(r)).toEqual({ declaredBytes: PNG.length, actualBytes: PNG.length });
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

    expect(sizes(r)).toEqual({ declaredBytes: PNG.length, actualBytes: PNG.length });
    expect(r.store.keys()).toEqual([]);
  });

  it("answers 'changed' with the object size on every other check that cannot be trusted", async () => {
    // Each spoil names the check it must reach: several of them would
    // otherwise be caught by a later one with the same reason.
    const spoils: [detail: string, spoil: (r: Rig) => void][] = [
      [
        'staged object has no etag to pin',
        (r) => {
          const head = r.store.head.bind(r.store);

          r.store.head = async (key) => {
            const found = await head(key);

            return found === null ? null : { ...found, etag: null };
          };
        },
      ],
      [
        'sealed copy missing or without an etag',
        (r) => {
          const head = r.store.head.bind(r.store);

          r.store.head = async (key) => (key.startsWith('avatars/') ? null : head(key));
        },
      ],
      [
        'sealed copy moved before the sniff',
        (r) => {
          const readRange = r.store.readRange.bind(r.store);

          r.store.readRange = async (key, length, etag) =>
            key.startsWith('avatars/') ? 'changed' : readRange(key, length, etag);
        },
      ],
      [
        'sealed copy moved before the scan',
        (r) => {
          r.store.open = async () => 'changed';
        },
      ],
      [
        'sealed copy length moved during the scan',
        (r) => {
          // One byte more than the head saw, under a scanner that still says clean.
          r.store.open = async () => Readable.from([Buffer.from(PNG), Buffer.from([0])]);

          r.scanner.scan = async (source) => {
            await finished(source.resume()).catch(() => undefined);
            // A turn later: the seal hears of the mismatch from the pipeline's
            // callback, which runs after the stream's own error.
            await setImmediate();

            return { kind: 'clean' };
          };
        },
      ],
      [
        'scanner did not read the whole copy',
        (r) => {
          r.scanner.scan = async (source) => {
            source.destroy();

            return { kind: 'clean' };
          };
        },
      ],
    ];

    for (const [detail, spoil] of spoils) {
      const r = await rig();
      const grant = await presignedUpload(r, PNG);

      spoil(r);

      expect(await r.uploads.commit(r.avatar, { grant, principalId: 'user-1' })).toEqual({
        ok: false,
        reason: 'changed',
      });

      expect(r.audit.ofType('upload.refused').at(-1)?.detail).toBe(detail);
      expect(sizes(r)).toEqual({ declaredBytes: PNG.length, actualBytes: PNG.length });
      expect(r.store.keys()).toEqual([]);
    }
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
