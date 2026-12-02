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
      advanceTime,
    }),
    api,
  );
}

const root = mkdtempSync(join(tmpdir(), 'uploads-conformance-'));

afterAll(() => rmSync(root, { recursive: true, force: true }));
runConformance('local disk store', objectStoreConformance(localDiskStore({ root })), api);

runConformance(
  'memory grant store',
  grantStoreConformance(memoryGrantStore(clock), { advanceTime }),
  api,
);

describe('objectStoreConformance.skipped', () => {
  it('names the hostile cases a context left out', () => {
    expect(objectStoreConformance.skipped(memoryObjectStore())).toEqual([
      'presign binds (no send hook)',
      'download pins (no fetchDownload hook)',
    ]);
  });
});
