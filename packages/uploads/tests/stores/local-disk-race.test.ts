// Local disk store: a directory swapped for a symlink in the middle of a write
// (a time-of-check to time-of-use race on the path) must not put bytes
// outside the root.
//
// Stopped by: stores/local-disk-store.ts (directory identity checked before
//   and after every path lookup, the written file compared by inode with the
//   path it was renamed to, and a write that landed elsewhere emptied through
//   its open handle and refused).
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

  it('puts no bytes outside the root while another process swaps objects/ and tmp/ for 1.5 s', async () => {
    const swapper = fileURLToPath(new URL('fixtures/dir-swapper.mjs', import.meta.url));

    await put('seed/first.txt');

    const children = ['objects', 'tmp'].map((dir) => {
      const child = spawn(process.execPath, [swapper, join(root, dir), outside, '1500']);
      let output = '';

      child.stdout.on('data', (data: Buffer) => {
        output += data.toString();
      });

      return new Promise<number>((resolve) => child.on('exit', () => resolve(Number(output))));
    });

    let accepted = 0;
    let refused = 0;
    const end = Date.now() + 1500;

    while (Date.now() < end) {
      try {
        await put(`race/${accepted + refused}.txt`);
        accepted += 1;
      } catch {
        refused += 1;
      }
    }

    const swaps = await Promise.all(children);

    expect(leaked()).toEqual([]);
    expect(accepted + refused).toBeGreaterThan(0);

    // Once the swaps stopped, every listed write is readable inside the root,
    // or, when a directory came back with another identity (a Windows rename
    // can do that), the store refuses to work at all instead of guessing.
    const outcome = await store.list('race/', 100_000).then(
      async (listing) => {
        for (const object of listing.objects)
          if ((await store.head(object.key)) === null) return `missing ${object.key}`;

        return 'readable';
      },
      (error: unknown) =>
        error instanceof UploadsUsageError &&
        /directory (was replaced|is not a plain directory)/u.test(error.message) &&
        swaps.some((count) => count > 0)
          ? 'refused'
          : error,
    );

    expect(['readable', 'refused']).toContain(outcome);
  }, 15_000);
});
