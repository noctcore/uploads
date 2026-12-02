// The signature table, byte by byte.
import { describe, expect, it } from 'vitest';

import { sniff } from '../../src';
import { looksActive } from '../../src/sniff';
import { HTML, JPEG, PDF, PNG, SVG } from '../support';

const ascii = (text: string) => new TextEncoder().encode(text);

function ftyp(major: string, ...compatible: string[]): Uint8Array {
  const size = 16 + compatible.length * 4;

  return new Uint8Array([
    0,
    0,
    0,
    size,
    ...ascii('ftyp'),
    ...ascii(major),
    0,
    0,
    0,
    0,
    ...compatible.flatMap((brand) => [...ascii(brand)]),
  ]);
}

describe('sniff', () => {
  it('recognises every format in the table', () => {
    expect(sniff(PNG)).toBe('image/png');
    expect(sniff(JPEG)).toBe('image/jpeg');
    expect(sniff(ascii('GIF89a....'))).toBe('image/gif');
    expect(sniff(ascii('GIF87a....'))).toBe('image/gif');
    expect(sniff(ascii('RIFF\u0000\u0000\u0000\u0000WEBPVP8 '))).toBe('image/webp');
    expect(sniff(PDF)).toBe('application/pdf');
    expect(sniff(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0]))).toBe('application/zip');
    expect(sniff(new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0]))).toBe('application/zip');
    expect(sniff(ftyp('avif', 'mif1', 'miaf'))).toBe('image/avif');
    expect(sniff(ftyp('heic', 'mif1'))).toBe('image/heic');
    expect(sniff(ftyp('mif1', 'heic'))).toBe('image/heic');
    expect(sniff(ftyp('mif1', 'avif'))).toBe('image/avif');
  });

  it('answers null for everything else', () => {
    expect(sniff(HTML)).toBeNull();
    expect(sniff(SVG)).toBeNull();
    expect(sniff(new Uint8Array())).toBeNull();
    expect(sniff(ascii('RIFF\u0000\u0000\u0000\u0000WAVEfmt '))).toBeNull();
    expect(sniff(ftyp('isom', 'mp41'))).toBeNull();
    expect(sniff(PNG.subarray(0, 7))).toBeNull();
  });
});

describe('looksActive', () => {
  it('flags HTML, SVG and script starts, after a BOM and whitespace, in any case', () => {
    expect(looksActive(HTML)).toBe(true);
    expect(looksActive(SVG)).toBe(true);
    expect(looksActive(ascii('\uFEFF  \n<HTML>'))).toBe(true);
    expect(looksActive(ascii('<script>x</script>'))).toBe(true);
    expect(looksActive(ascii('<?xml version="1.0"?><data/>'))).toBe(true);
    expect(looksActive(ascii('</p><p>'))).toBe(true);
  });

  it('flags a start hidden by a UTF-16 byte order mark or NULs', () => {
    const utf16be = new Uint8Array([0xfe, 0xff, ...[...ascii('<svg>')].flatMap((b) => [0, b])]);
    const utf32le = new Uint8Array([...ascii('<html>')].flatMap((b) => [b, 0, 0, 0]));

    expect(looksActive(utf16be)).toBe(true);
    expect(looksActive(utf32le)).toBe(true);
  });

  it('flags a window that is only padding, since its start cannot be seen', () => {
    expect(looksActive(ascii(`${' '.repeat(64)}<html>`))).toBe(true);
    expect(looksActive(ascii('   '))).toBe(false);
  });

  it('passes text that does not start with markup', () => {
    expect(looksActive(ascii('name,email\na,b'))).toBe(false);
    expect(looksActive(ascii('<3 to everyone, a < b'))).toBe(false);
    expect(looksActive(ascii('  plain text <html> later on'))).toBe(false);
    expect(looksActive(new Uint8Array())).toBe(false);
  });
});
