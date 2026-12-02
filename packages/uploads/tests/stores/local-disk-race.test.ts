// Local disk store under concurrent writes and directory swaps. What is
// asserted is exactly what the store's header claims: keys never choose a
// path, a swap the store observes is refused with UploadsUsageError, and
// without anyone tampering with the root every concurrent write lands inside
// it and is readable. A process that can write to the root is outside the
// threat model (bytes may land elsewhere), so no test claims otherwise.
//
// Stopped by: stores/local-disk-store.ts (one flat file per key named by its
//   SHA-256, directory identity checked around every path lookup, the written
//   file compared by inode with the path it was renamed to).
// Learn: The attack table, U5 (/uploads/learn/attacks/#u5)
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { localDiskStore, UploadsUsageError, type LocalDiskStore } from '../../src';

let root: string;
let outside: string;
let store: LocalDiskStore;

const put = (key: string, text = 'payload') =>
  store.putStream(key, Readable.from([Buffer.from(text)]), {
    length: text.length,
    contentType: 'text/plain',
  });

/** Files outside the root that hold bytes (an emptied escaped file holds none). */
const leaked = () => readdirSync(outside).filter((name) => statSync(join(outside, name)).size > 0);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uploads-race-'));
  outside = mkdtempSync(join(tmpdir(), 'uploads-race-outside-'));
  store = localDiskStore({ root });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('local disk store under a directory swap', () => {
  it('refuses and removes a write whose objects directory was swapped between the check and the rename', async () => {
    await put('seed/first.txt');

    const objects = join(root, 'objects');
    const internals = store as unknown as { pathOf(key: string): Promise<string> };
    const pathOf = internals.pathOf.bind(store);
    let swapped = false;

    // Swap right after the store resolved the final path, just before its rename.
    internals.pathOf = async (key) => {
      const path = await pathOf(key);

      if (key === 'seed/second.txt') {
        renameSync(objects, `${objects}.real`);

        try {
          symlinkSync(outside, objects, 'dir');
          swapped = true;
        } catch {
          renameSync(`${objects}.real`, objects);
        }
      }

      return path;
    };

    const outcome: unknown = await put('seed/second.txt', 'escaped bytes').catch(
      (error: unknown) => error,
    );

    // Without the symlink privilege (Windows) the swap cannot be set up.
    if (!swapped) return;

    expect(outcome).toBeInstanceOf(UploadsUsageError);
    expect(leaked()).toEqual([]);
  });

  // Keys a careless app might build: separators, case, dots and devices are
  // refused or hashed, never a path.
  const keyOf = (index: number) =>
    [`race/${index}.txt`, `Race/${index}.TXT`, `race/sub/dir/${index}.bin`][index % 3] ?? '';

  /** Run `count` puts at once; their keys and outcomes. */
  const concurrentPuts = (offset: number, count: number) =>
    Promise.all(
      Array.from({ length: count }, (_, index) => {
        const key = keyOf(offset + index);

        return put(key, `bytes of ${key}`).then(
          () => ({ key, error: null as unknown }),
          (error: unknown) => ({ key, error }),
        );
      }),
    );

  it('lands every one of 48 concurrent writes inside the root, readable, under its hashed name', async () => {
    const results = await concurrentPuts(0, 48);

    expect(results.filter((result) => result.error !== null)).toEqual([]);

    for (const { key } of results) {
      const head = await store.head(key);

      expect(head?.size).toBe(`bytes of ${key}`.length);
    }

    expect(readdirSync(root).sort()).toEqual(['objects', 'tmp']);
    expect(readdirSync(join(root, 'tmp'))).toEqual([]);

    expect(readdirSync(join(root, 'objects')).every((name) => /^[0-9a-f]{64}$/u.test(name))).toBe(
      true,
    );

    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses only with UploadsUsageError while another process swaps objects/ and tmp/, and works again after', async () => {
    const swapper = fileURLToPath(new URL('fixtures/dir-swapper.mjs', import.meta.url));

    await put('seed/first.txt');

    // Each swapper reports how many swaps it made on stdout when it exits.
    const children = ['objects', 'tmp'].map((dir) => {
      const child = spawn(process.execPath, [swapper, join(root, dir), outside, '1500']);
      let out = '';

      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));

      return new Promise<number>((resolve) => child.on('exit', () => resolve(Number(out) || 0)));
    });

    const outcomes: { key: string; error: unknown }[] = [];
    const end = Date.now() + 1500;

    while (Date.now() < end) outcomes.push(...(await concurrentPuts(outcomes.length, 16)));

    const swaps = (await Promise.all(children)).reduce((sum, count) => sum + count, 0);

    // Without the symlink privilege (Windows) the swapper cannot swap; anywhere
    // else a swapper that never ran, or never swapped, would make this test
    // pass without testing anything.
    const canSwap = process.platform !== 'win32';

    expect(!canSwap || swaps > 0).toBe(true);

    expect(!canSwap || outcomes.some((outcome) => outcome.error instanceof UploadsUsageError)).toBe(
      true,
    );

    const strays = outcomes
      .map((outcome) => outcome.error)
      .filter((error) => error !== null && !(error instanceof UploadsUsageError));

    expect(outcomes.length).toBeGreaterThan(0);
    expect(strays).toEqual([]);

    // Once nobody tampers, the same store takes concurrent writes again and
    // every one is readable. A Windows rename can bring a directory back with
    // another identity, and then the store keeps refusing (fails closed).
    if (process.platform === 'win32') return;

    const after = await concurrentPuts(100_000, 16);

    expect(after.filter((result) => result.error !== null)).toEqual([]);

    for (const { key } of after) expect(await store.head(key)).not.toBeNull();
  }, 15_000);
});
