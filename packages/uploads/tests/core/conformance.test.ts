// The development stores meet the same bar as a real adapter.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { localDiskStore, memoryGrantStore, memoryObjectStore } from '../../src';
import {
  grantStoreConformance,
  manualClock,
  objectStoreConformance,
  runConformance,
} from '../../src/testing';

const api = { describe, it };
const clock = manualClock(Date.now());
const advanceTime = async (ms: number) => clock.advance(ms);

for (const presign of ['signed-put', 'post-policy'] as const) {
  const store = memoryObjectStore({ presign, clock });

  runConformance(
    `memory object store (${presign})`,
    objectStoreConformance(store, {
      send: (upload, input) => store.send(upload, input),
      fetchDownload: (url) => store.serveDownload(url),
      advanceTime,
    }),
    api,
  );
}

const root = mkdtempSync(join(tmpdir(), 'uploads-conformance-'));

afterAll(() => rmSync(root, { recursive: true, force: true }));

// The local disk store has no download URLs (it serves through openDownload).
runConformance(
  'local disk store',
  objectStoreConformance(localDiskStore({ root }), { skip: ['download-pins'] }),
  api,
);

runConformance(
  'memory grant store',
  grantStoreConformance(memoryGrantStore(clock), { advanceTime }),
  api,
);

describe('objectStoreConformance hooks', () => {
  const hookCase = (context: Parameters<typeof objectStoreConformance>[1]) => {
    const found = objectStoreConformance(memoryObjectStore(), context).find((testCase) =>
      testCase.name.startsWith('every hook'),
    );

    if (found === undefined) throw new Error('the hook case is missing');

    return found.run();
  };

  it('fails a run whose missing hook is not named in skip', async () => {
    await expect(hookCase({})).rejects.toThrow(/context\.send/u);
    await expect(hookCase({ skip: ['presign-binds'] })).rejects.toThrow(/fetchDownload/u);
  });

  it('fails a skip that names a hook that was given', async () => {
    const store = memoryObjectStore();

    await expect(
      hookCase({
        send: (upload, input) => store.send(upload, input),
        skip: ['presign-binds', 'download-pins'],
      }),
    ).rejects.toThrow(/is given/u);
  });

  it('passes when every hook is given or skipped by name, and skipped() lists the skips', async () => {
    const context = { skip: ['presign-binds', 'download-pins'] as const };

    await expect(hookCase(context)).resolves.toBeUndefined();

    expect(objectStoreConformance.skipped(memoryObjectStore(), context)).toEqual([
      'presign-binds (no send hook)',
      'download-pins (no fetchDownload hook)',
    ]);
  });

  it('fails the inspect case for a store that answers unknown values', async () => {
    const store = memoryObjectStore({
      bucket: { stageExpiration: 'Absent', publicAccess: 'unknown' } as never,
    });

    const inspect = objectStoreConformance(store, {
      skip: ['presign-binds', 'download-pins'],
    }).find((testCase) => testCase.name.startsWith('inspect'));

    await expect(inspect?.run()).rejects.toThrow(/stageExpiration Absent/u);
  });

  it('fails the tampering case against a store that honours an override added after signing', async () => {
    const store = memoryObjectStore();

    const tampering = objectStoreConformance(store, {
      skip: ['presign-binds'],
      // A careless bucket: serves whatever response-content-type the URL carries last.
      fetchDownload: (url) => {
        const params = new URL(url).searchParams;

        return Promise.resolve({
          status: 200,
          headers: {
            'content-type': params.getAll('response-content-type').at(-1) ?? '',
            'content-disposition': params.getAll('response-content-disposition').at(-1) ?? '',
          },
        });
      },
    }).find((testCase) => testCase.name.startsWith('download-pin-tampering'));

    await expect(tampering?.run()).rejects.toThrow(/tampered download/u);
  });
});
