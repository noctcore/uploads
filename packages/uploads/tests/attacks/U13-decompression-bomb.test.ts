// U13: a decompression bomb.
//
// A type detector that opens ZIP containers to tell docx from xlsx can be
// made to inflate gigabytes from a few kilobytes.
//
// Stopped by: sniff.ts (reads at most 64 bytes and never opens an archive)
//   and seal.ts (every sniff is a ranged read of SNIFF_BYTES).
// Learn: The attack table, U13 (/uploads/learn/attacks/#u13)
import { describe, expect, it } from 'vitest';

import { definePolicy, mib, unsniffable } from '../../src';
import { sniff, SNIFF_BYTES } from '../../src/sniff';
import { createUploads, memoryGrantStore, memoryObjectStore } from '../../src';
import { bumpableFence, scriptedScanner } from '../../src/testing';
import { bodyOf } from '../support';

describe('U13 sniff-reads-at-most-64-bytes', () => {
  it('the seal never asks the store for more than 64 bytes', async () => {
    const store = memoryObjectStore();

    const docx = definePolicy('docx', {
      prefix: 'docx',
      types: {
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document': unsniffable(
          'a ZIP container; the package never opens archives',
        ),
      },
      maxBytes: mib(10),
      shapes: ['proxied'],
      scan: { off: 'test' },
    });

    const uploads = await createUploads({
      environment: 'test',
      store,
      grants: memoryGrantStore(),
      fence: bumpableFence(),
      scanner: scriptedScanner(),
      policies: [docx],
    });

    // A ZIP local header followed by a megabyte of zeros: a bomb's shape.
    const bomb = new Uint8Array(mib(1));

    bomb.set([0x50, 0x4b, 0x03, 0x04], 0);

    const intent = await uploads.intent(docx, {
      principalId: 'u',
      scope: 't',
      size: bomb.length,
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });

    if (!intent.ok) throw new Error(intent.reason);

    const result = await uploads.receive(docx, {
      grant: intent.grant,
      contentType: 'application/octet-stream',
      contentLength: bomb.length,
      body: bodyOf(bomb),
    });

    expect(result.ok).toBe(true);
    expect(store.rangeReads.length).toBeGreaterThan(0);
    expect(Math.max(...store.rangeReads)).toBeLessThanOrEqual(64);
  });

  it('sniff looks at no byte past the 64th', () => {
    const late = new Uint8Array(200);

    late.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 64);

    expect(SNIFF_BYTES).toBe(64);
    expect(sniff(late)).toBeNull();
  });
});
