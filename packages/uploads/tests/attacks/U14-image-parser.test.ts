// U14: an image parser CVE on the API process.
//
// sharp, libvips, libheif and image-size all had 2026 advisories; decoding an
// untrusted image on the API process puts that CVE surface in the request
// path.
//
// Stopped by: the package itself. The core has no runtime dependency and
// decodes nothing (`check:deps` keeps the dependency list empty; this test
// keeps the sources on Node built-ins and relative imports only).
// Learn: The attack table, U14 (/uploads/learn/attacks/#u14)
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : [],
  );
}

describe('U14 no-image-decoder-in-dependency-tree', () => {
  it('the core declares no runtime dependency or peer', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;

    expect(manifest['dependencies'] ?? {}).toEqual({});
    expect(manifest['peerDependencies'] ?? {}).toEqual({});
    expect(manifest['optionalDependencies'] ?? {}).toEqual({});
  });

  it('every source file imports only node: built-ins and relative modules', () => {
    const offenders: string[] = [];

    for (const file of sources(join(ROOT, 'src'))) {
      for (const match of readFileSync(file, 'utf8').matchAll(/from '([^']+)'/gu)) {
        const specifier = match[1] ?? '';

        if (!specifier.startsWith('node:') && !specifier.startsWith('.'))
          offenders.push(`${file}: ${specifier}`);
      }
    }

    expect(offenders).toEqual([]);
  });
});
