/**
 * The content sniff: what the first bytes of an object say it is.
 *
 * The attack it exists for is stored XSS through a renamed file: an HTML or
 * SVG document uploaded as `image/png` passes every metadata check and runs
 * script when a browser renders it. A client-claimed type proves nothing, so
 * the sealed copy's leading bytes are matched against a fixed signature table.
 *
 * Deliberately small and boring: no dependency (a general purpose detector
 * calls malformed input "not a security issue" and has had parser advisories),
 * no decoding, and never more than {@link SNIFF_BYTES} bytes read, so archives
 * and decompression bombs are out of reach by construction. A sniff proves
 * "starts like a PNG", not "is a safe PNG"; the served type pin, `attachment`
 * and `nosniff` are the defences that do not depend on it.
 */

/** The most bytes the sniff ever reads. */
export const SNIFF_BYTES = 64;

/** Every type the table can recognise from bytes. */
export const SNIFFABLE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/heic',
  'application/pdf',
  'application/zip',
] as const;

export type SniffableType = (typeof SNIFFABLE_TYPES)[number];

function bytesAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return expected.every((byte, index) => bytes[offset + index] === byte);
}

function asciiAt(bytes: Uint8Array, offset: number, expected: string): boolean {
  return bytesAt(
    bytes,
    offset,
    [...expected].map((char) => char.charCodeAt(0)),
  );
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

const AVIF_BRANDS = new Set(['avif', 'avis']);
const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis']);

/**
 * ISO BMFF: `<size:4>ftyp<major:4><minor:4><compatible:4>*`. The major brand
 * decides, and for the generic HEIF brands (`mif1`, `msf1`) the compatible
 * brands inside the first box and inside the bytes read decide.
 */
function isoBmffType(bytes: Uint8Array): SniffableType | null {
  if (bytes.length < 16 || !asciiAt(bytes, 4, 'ftyp')) return null;

  const boxSize =
    ((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0);

  const end = Math.min(boxSize >>> 0, bytes.length);
  const brands = [ascii(bytes, 8, 12)];

  for (let offset = 16; offset + 4 <= end; offset += 4)
    brands.push(ascii(bytes, offset, offset + 4));

  if (brands.some((brand) => AVIF_BRANDS.has(brand))) return 'image/avif';
  if (brands.some((brand) => HEIC_BRANDS.has(brand))) return 'image/heic';

  return null;
}

/** The type the leading bytes match, or null when they match none in the table. */
export function sniff(leading: Uint8Array): SniffableType | null {
  const bytes = leading.subarray(0, SNIFF_BYTES);

  if (bytesAt(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (bytesAt(bytes, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) return 'image/gif';
  if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) return 'image/webp';
  if (asciiAt(bytes, 0, '%PDF-')) return 'application/pdf';

  if (bytesAt(bytes, 0, [0x50, 0x4b, 0x03, 0x04]) || bytesAt(bytes, 0, [0x50, 0x4b, 0x05, 0x06])) {
    return 'application/zip';
  }

  return isoBmffType(bytes);
}

/** The text the leading bytes decode to, honouring a UTF-16 or UTF-32 byte order mark. */
function decodeLeading(bytes: Uint8Array): string {
  // UTF-32 has no decoder: drop its byte order mark and read the rest as
  // UTF-8, where dropping NULs (below) leaves the ASCII markup it spells.
  const utf32 =
    (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe && bytes[3] === 0xff) ||
    (bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0 && bytes[3] === 0);

  const body = utf32 ? bytes.subarray(4) : bytes;

  const encoding = utf32
    ? 'utf-8'
    : bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : 'utf-8';

  // A NUL is never part of markup, and dropping it also reads UTF-16 and
  // UTF-32 text without a byte order mark as the ASCII it spells.
  return [...new TextDecoder(encoding, { fatal: false }).decode(body)]
    .filter((char) => char !== '\u0000')
    .join('');
}

/**
 * Whether the leading bytes could start a document a browser would parse as
 * markup (HTML, SVG, XML, XSLT). Used on types that cannot be sniffed (text,
 * csv): they are served as `attachment` with `nosniff` anyway, and this
 * refuses the smuggling attempt on top.
 *
 * Fail closed rather than a list of known tags: after any byte order marks
 * (UTF-8, UTF-16 LE and BE), NULs and whitespace, a `<` followed by a letter,
 * `!` (doctype, comment, CDATA), `?` (XML declaration, processing
 * instruction) or `/` is refused, so namespaced tags (`<a:script>`), leading
 * comments and tags no list names are all covered. A full window that is
 * nothing but padding, or padding and a final bare `<` whose next character
 * was cut off, is refused too, since the start cannot be seen.
 */
export function looksActive(leading: Uint8Array): boolean {
  const window = leading.subarray(0, SNIFF_BYTES);
  const full = window.length >= SNIFF_BYTES;
  let text = decodeLeading(window).trimStart();

  // A character cut in half by the window decodes as U+FFFD: it was not seen.
  // Only after a `<` is the cut character the one that would have said what
  // the tag is; a window of bytes that are not text (all 0xFF) is binary,
  // not a hidden start.
  if (full && /<\uFFFD+$/u.test(text)) text = text.replace(/\uFFFD+$/u, '');

  if (text === '' || text === '<') return full;

  return /^<[A-Za-z!?/]/u.test(text);
}
