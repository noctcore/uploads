/**
 * Upload policies: one named, frozen description of what an upload may be.
 *
 * The mistakes it exists for, each a refusal here rather than a review
 * comment later: no size cap (multer's default is Infinity), a client-claimed
 * type taken on trust, an SVG or HTML allowlist entry (stored XSS), an
 * `inline` disposition on a type nobody sniffed, a key derived from the
 * filename, and grant or link lifetimes long enough to leak.
 */
import { isDeviceName } from './device-names';
import { UploadsConfigError } from './errors';
import { SNIFFABLE_TYPES, type SniffableType } from './sniff';
import { hours, minutes, seconds } from './units';

/** A type the package cannot recognise from bytes, admitted with the author's written reason. */
export interface Unsniffable {
  readonly kind: 'unsniffable';
  readonly reason: string;
  /** The key extension for this type. */
  readonly ext: string;
}

export type TypeRule = 'sniffed' | Unsniffable;

/** Extensions for types an unsniffable rule may omit `ext` for. */
const KNOWN_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/json': 'json',
  'application/rtf': 'rtf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
};

/**
 * Types a browser may execute when it renders them (any XML can carry XHTML
 * script or an XSLT stylesheet). Refused in `types`, together with every
 * `+xml` type, unless the policy names an `allowActiveContent` reason.
 */
const ACTIVE_TYPES = new Set([
  'application/xml',
  'text/xml',
  'application/x-javascript',
  'application/vnd.mozilla.xul+xml',
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'application/x-shockwave-flash',
  'text/xsl',
  'application/xslt+xml',
]);

const NAME = /^[a-z][a-z0-9-]{0,47}$/u;
const PREFIX = /^[a-z0-9][a-z0-9_-]{0,62}$/u;
const EXT = /^[a-z0-9]{1,10}$/u;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/u;

/** The staging prefix every policy shares; no policy may use it. */
export const STAGE_PREFIX = 'stage';

/** Proxied grants only cover "the intent returned and the POST arrived", never the transfer. */
export const PROXIED_GRANT_TTL = seconds(120);
export const MAX_GRANT_TTL = minutes(15);
export const DEFAULT_GRANT_TTL = minutes(5);
export const DEFAULT_DOWNLOAD_TTL = minutes(5);
export const MAX_DOWNLOAD_TTL = hours(1);

export type UploadShape = 'proxied' | 'presigned';

export interface PolicyOptions {
  /** Constant first key segment: keys are `<prefix>/<scope>/<uuid>.<ext>`. */
  readonly prefix: string;
  /** Allowed declared types and how each is checked. */
  readonly types: Readonly<Record<string, TypeRule>>;
  /** Largest upload in bytes. Required: there is no default size. */
  readonly maxBytes: number;
  readonly shapes: readonly UploadShape[];
  /** `'required'`, or `{ off: reason }` to skip the scan for this policy. */
  readonly scan: 'required' | { readonly off: string };
  /** Presigned grant (and URL) lifetime in ms, at most 15 minutes. Default 5 minutes. */
  readonly grantTtl?: number;
  readonly serve?: {
    /** `inline` only when every type is a sniffed image. Default `attachment`. */
    readonly disposition?: 'inline' | 'attachment';
    /** Download URL lifetime in ms, at most 1 hour. Default 5 minutes. */
    readonly downloadTtl?: number;
  };
  /** The reason this policy admits a type a browser may execute. Without it such types throw. */
  readonly allowActiveContent?: string;
}

export interface TypeEntry {
  readonly type: string;
  readonly rule: 'sniffed' | 'unsniffable';
  readonly ext: string;
  readonly reason: string | null;
}

export interface Policy {
  readonly name: string;
  readonly prefix: string;
  readonly types: ReadonlyMap<string, TypeEntry>;
  readonly maxBytes: number;
  readonly shapes: readonly UploadShape[];
  readonly scan: 'required' | { readonly off: string };
  readonly grantTtl: number;
  readonly disposition: 'inline' | 'attachment';
  readonly downloadTtl: number;
  readonly allowActiveContent: string | null;
}

/** Admit a type that has no magic number, with the reason written down. */
export function unsniffable(reason: string, options: { readonly ext?: string } = {}): Unsniffable {
  return { kind: 'unsniffable', reason, ext: options.ext ?? '' };
}

function fail(name: string, message: string): never {
  throw new UploadsConfigError(`upload policy "${name}": ${message}`);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function readType(name: string, type: string, rule: TypeRule, activeAllowed: boolean): TypeEntry {
  if (!MEDIA_TYPE.test(type))
    fail(name, `"${type}" is not a lowercase type/subtype; wildcards are refused`);

  if ((ACTIVE_TYPES.has(type) || type.endsWith('+xml')) && !activeAllowed) {
    fail(
      name,
      `"${type}" can run script in a browser; set allowActiveContent with a reason to admit it`,
    );
  }

  if (rule === 'sniffed') {
    if (!(SNIFFABLE_TYPES as readonly string[]).includes(type)) {
      fail(name, `"${type}" has no signature in the table; admit it with unsniffable(reason)`);
    }

    return { type, rule: 'sniffed', ext: KNOWN_EXTENSIONS[type] ?? '', reason: null };
  }

  if (typeof rule !== 'object' || rule.kind !== 'unsniffable')
    fail(name, `"${type}" needs 'sniffed' or unsniffable(reason)`);
  if (!nonEmpty(rule.reason)) fail(name, `unsniffable "${type}" needs a reason`);

  const ext = rule.ext === '' ? KNOWN_EXTENSIONS[type] : rule.ext;

  if (ext === undefined || !EXT.test(ext))
    fail(name, `unsniffable "${type}" needs an ext of 1 to 10 lowercase letters or digits`);

  return { type, rule: 'unsniffable', ext, reason: rule.reason };
}

/** Extensions the signature table can give a sealed key. */
const SNIFFED_EXTENSIONS = new Set(SNIFFABLE_TYPES.map((type) => KNOWN_EXTENSIONS[type]));

/**
 * A key's extension names its type when the key is parsed back, so two types
 * of one policy may not share one, and an unsniffable type may not take an
 * extension the signature table gives (a `.png` key whose bytes were never
 * sniffed as a PNG).
 */
function checkExtensions(name: string, types: ReadonlyMap<string, TypeEntry>): void {
  const owners = new Map<string, string>();

  for (const entry of types.values()) {
    const owner = owners.get(entry.ext);

    if (owner !== undefined)
      fail(name, `"${entry.type}" and "${owner}" share the extension "${entry.ext}"`);

    if (entry.rule === 'unsniffable' && SNIFFED_EXTENSIONS.has(entry.ext)) {
      fail(
        name,
        `unsniffable "${entry.type}" takes the extension "${entry.ext}", which a sniffed type uses`,
      );
    }

    owners.set(entry.ext, entry.type);
  }
}

function readDuration(
  name: string,
  label: string,
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  const ms = value ?? fallback;

  if (!Number.isInteger(ms) || ms <= 0)
    fail(name, `${label} must be a positive whole number of milliseconds`);
  if (ms > max) fail(name, `${label} ${ms} ms is above the ${max} ms maximum`);

  return ms;
}

/**
 * Define and validate a policy. Throws {@link UploadsConfigError} for every
 * unsafe shape, so a bad policy stops the app at import time.
 */
export function definePolicy(name: string, options: PolicyOptions): Policy {
  if (typeof name !== 'string' || !NAME.test(name))
    fail(String(name), 'the name must match ^[a-z][a-z0-9-]{0,47}$');

  const input = options as Partial<PolicyOptions> | undefined;

  if (input === undefined || input === null) fail(name, 'options are required');
  if (!nonEmpty(input.prefix) || !PREFIX.test(input.prefix))
    fail(name, 'prefix is required and must match ^[a-z0-9][a-z0-9_-]{0,62}$');
  if (isDeviceName(input.prefix))
    fail(name, `the prefix "${input.prefix}" is a Windows device name`);
  if (input.prefix === STAGE_PREFIX)
    fail(name, `the prefix "${STAGE_PREFIX}" is the staging quarantine`);

  if (
    typeof input.maxBytes !== 'number' ||
    !Number.isSafeInteger(input.maxBytes) ||
    input.maxBytes <= 0
  ) {
    fail(name, 'maxBytes is required and must be a positive whole number of bytes');
  }

  if (input.types === undefined || input.types === null || Object.keys(input.types).length === 0) {
    fail(name, 'types is required and must list at least one type');
  }

  if (!Array.isArray(input.shapes) || input.shapes.length === 0)
    fail(name, "shapes must list 'proxied', 'presigned' or both");

  for (const shape of input.shapes) {
    if (shape !== 'proxied' && shape !== 'presigned')
      fail(name, `unknown shape "${String(shape)}"`);
  }

  const scan = input.scan;

  if (scan !== 'required' && !(typeof scan === 'object' && scan !== null && nonEmpty(scan.off))) {
    fail(name, "scan must be 'required' or { off: reason }");
  }

  if (input.allowActiveContent !== undefined && !nonEmpty(input.allowActiveContent)) {
    fail(name, 'allowActiveContent must be a reason, not an empty string');
  }

  const activeAllowed = input.allowActiveContent !== undefined;
  const types = new Map<string, TypeEntry>();

  for (const [type, rule] of Object.entries(input.types))
    types.set(type, readType(name, type, rule, activeAllowed));

  checkExtensions(name, types);

  const disposition = input.serve?.disposition ?? 'attachment';

  if (disposition !== 'inline' && disposition !== 'attachment')
    fail(name, "serve.disposition must be 'inline' or 'attachment'");

  if (disposition === 'inline') {
    for (const entry of types.values()) {
      if (entry.rule !== 'sniffed' || !entry.type.startsWith('image/')) {
        fail(name, `inline serving needs every type to be a sniffed image; "${entry.type}" is not`);
      }
    }
  }

  return Object.freeze({
    name,
    prefix: input.prefix,
    types,
    maxBytes: input.maxBytes,
    shapes: Object.freeze([...new Set(input.shapes)]),
    scan: scan === 'required' ? 'required' : Object.freeze({ off: scan.off }),
    grantTtl: readDuration(name, 'grantTtl', input.grantTtl, DEFAULT_GRANT_TTL, MAX_GRANT_TTL),
    disposition,
    downloadTtl: readDuration(
      name,
      'serve.downloadTtl',
      input.serve?.downloadTtl,
      DEFAULT_DOWNLOAD_TTL,
      MAX_DOWNLOAD_TTL,
    ),
    allowActiveContent: input.allowActiveContent ?? null,
  });
}

/** How long a grant of this shape lives under this policy. */
export function grantTtlFor(policy: Policy, shape: UploadShape): number {
  return shape === 'proxied' ? PROXIED_GRANT_TTL : policy.grantTtl;
}

/** The longest grant any of these policies can mint. */
export function longestGrantTtl(policies: readonly Policy[]): number {
  return Math.max(
    0,
    ...policies.flatMap((policy) => policy.shapes.map((shape) => grantTtlFor(policy, shape))),
  );
}

/** The type entry for a sniffed type, when the policy admits it as sniffed. */
export function sniffedEntry(policy: Policy, type: SniffableType): TypeEntry | null {
  const entry = policy.types.get(type);

  return entry?.rule === 'sniffed' ? entry : null;
}
