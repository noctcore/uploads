/**
 * The original filename, made safe to show and to put in a header.
 *
 * The mistakes it exists for: a filename used as a path (`../../etc/passwd`),
 * control characters or CR/LF that split a `Content-Disposition` header, and
 * a non-ASCII name sent raw in a header. A display name is stored in the
 * app's row and used only for `Content-Disposition`; it never reaches a key.
 */
/** C0 and C1 controls, and the bidi marks and overrides that disguise an extension. */
function isUnsafe(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;

  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function stripUnsafe(value: string): string {
  return [...value].filter((char) => !isUnsafe(char)).join('');
}

const MAX_BYTES = 255;

function truncateUtf8(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  let out = '';
  let used = 0;

  for (const char of value) {
    const size = encoder.encode(char).length;

    if (used + size > maxBytes) break;

    out += char;
    used += size;
  }

  return out;
}

/**
 * Strip path segments, control and bidi override characters, normalize to NFC
 * and cap at 255 UTF-8 bytes. Returns `fallback` when nothing printable is left.
 */
export function displayName(raw: unknown, fallback = 'file'): string {
  if (typeof raw !== 'string') return fallback;

  const base = raw.split(/[/\\]/u).pop() ?? '';
  const cleaned = stripUnsafe(base.normalize('NFC')).trim();
  const name = truncateUtf8(cleaned === '.' || cleaned === '..' ? '' : cleaned, MAX_BYTES);

  return name === '' ? fallback : name;
}

function asciiFallback(name: string): string {
  const ascii = name
    .normalize('NFKD')
    .replace(/[^\u0020-\u007e]/gu, '')
    .replace(/["\\%]/gu, '_')
    .trim();

  return ascii === '' ? 'file' : ascii;
}

/** RFC 5987 `attr-char` percent-encoding for `filename*`. */
function encodeExtValue(name: string): string {
  return encodeURIComponent(name).replace(
    /['()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * A `Content-Disposition` value (RFC 6266): an ASCII `filename` fallback and
 * the exact name as `filename*`. Without a name, the bare disposition.
 */
export function contentDisposition(disposition: 'inline' | 'attachment', name?: string): string {
  if (name === undefined) return disposition;

  const safe = displayName(name);

  return `${disposition}; filename="${asciiFallback(safe)}"; filename*=UTF-8''${encodeExtValue(safe)}`;
}
