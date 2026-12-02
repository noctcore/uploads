// ATTACKS.md and the files in this folder agree: every numbered file is in
// the table, every row has its file, every file has the header the table
// promises, and the numbers have no gaps.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const DIR = fileURLToPath(new URL('./', import.meta.url));

const files = readdirSync(DIR)
  .filter((name) => /^U\d{2}-.+\.test\.ts$/u.test(name))
  .sort();

const table = readFileSync(`${DIR}ATTACKS.md`, 'utf8');

const rows = [...table.matchAll(/^\| U(\d+) \|.*\[(U\d{2}-[^\]]+)\]\(\2\.test\.ts\)/gmu)].map(
  (match) => ({
    id: Number(match[1]),
    file: `${match[2] ?? ''}.test.ts`,
  }),
);

describe('attack table', () => {
  it('lists every file once, in order, with no gaps', () => {
    expect(rows.map((row) => row.file)).toEqual(files);
    expect(rows.map((row) => row.id)).toEqual(files.map((_, index) => index + 1));
  });

  it('every file is headed with its attack, what stops it and its Learn page', () => {
    for (const row of rows) {
      const head = readFileSync(`${DIR}${row.file}`, 'utf8').split('\n').slice(0, 20).join('\n');

      expect(head, row.file).toMatch(new RegExp(`^// U${row.id}: `, 'u'));
      expect(head, row.file).toMatch(/\/\/ Stopped by: /u);
      expect(head, row.file).toMatch(new RegExp(`// Learn: .*#u${row.id}\\)`, 'u'));
    }
  });
});
