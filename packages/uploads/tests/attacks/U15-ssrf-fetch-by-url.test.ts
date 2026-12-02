// U15: server-side request forgery through a fetch-by-URL import.
//
// "Import from URL" features make the API fetch an address the client chose:
// cloud metadata endpoints, internal admin panels, localhost services.
//
// Stopped by: a non-feature. No API takes a URL to fetch, and the core never
// makes an outbound HTTP request (the clamd client speaks TCP to the
// configured host only).
// Learn: The attack table, U15 (/uploads/learn/attacks/#u15)
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import * as core from '../../src';
import { rig } from '../support';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : [],
  );
}

describe('U15 no-fetch-by-url', () => {
  it('no source makes an HTTP request', () => {
    const offenders = sources(SRC).filter((file) =>
      /\bfetch\(|node:https?'|XMLHttpRequest/u.test(readFileSync(file, 'utf8')),
    );

    expect(offenders).toEqual([]);
  });

  it('the service and the exports offer no URL import', async () => {
    const r = await rig();
    const names = [...Object.keys(r.uploads), ...Object.keys(core)];

    expect(
      names.filter((name) => /url|fetch|import|remote/iu.test(name) && name !== 'downloadUrl'),
    ).toEqual([]);
  });
});
