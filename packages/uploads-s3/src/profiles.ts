/**
 * What each S3-compatible store can promise, declared once per profile.
 *
 * The mistake it exists for is an adapter that claims the strongest bind on
 * every store: a POST policy handed to a store that has no POST (R2) fails at
 * the first upload, and a "size-capped" upload on a store that ignores the
 * signature (s3rver) caps nothing. Each profile states the bind the store
 * itself enforces, so the core's boot checks refuse what the store cannot
 * back instead of the app finding out in production.
 *
 * - `aws`: Amazon S3. POST policy by default (`content-length-range` pinned to
 *   the exact size); a signed PUT is the other bind. The `rustfs` profile
 *   passes both in CI; this profile has not been run against real S3 yet (the
 *   store probe does it before 1.0).
 * - `r2`: Cloudflare R2. No POST uploads, so the signed PUT (content-length,
 *   content-type, content-md5 and if-none-match in the signature). The
 *   owner-run R2 probe in RELEASING.md proves R2 refuses each tampered header.
 * - `rustfs`: RustFS, the store the integration suite runs. Both binds pass the
 *   conformance suite on it; the signed PUT is the default.
 * - `s3rver`: local development only. It accepts unsigned writes and ignores
 *   conditional headers, so it declares that it enforces nothing and the core
 *   refuses it in production.
 *
 * MinIO has no profile: its image is no longer published and nothing here
 * runs against it. It speaks the AWS path (POST policy, path-style); use the
 * `aws` profile with `forcePathStyle` at your own risk and run the
 * conformance suite against it first.
 */
import { UploadsConfigError, type StoreCapabilities } from '@noctcore/uploads';

export type S3Profile = 'aws' | 'r2' | 'rustfs' | 's3rver';

export type PresignBind = 'post-policy' | 'signed-put';

/** The largest object one PutObject may write on AWS S3 and R2 (5 GiB). */
export const S3_SINGLE_PUT_LIMIT = 5 * 1024 * 1024 * 1024;

interface ProfileRule {
  readonly binds: readonly PresignBind[];
  readonly defaultBind: PresignBind;
  readonly conditionalCopy: boolean;
  readonly enforcesSignatures: boolean;
  readonly developmentOnly: boolean;
  /** Path-style URLs (`endpoint/bucket/key`) by default. */
  readonly forcePathStyle: boolean;
  /**
   * GetBucketPolicyStatus tells the truth. RustFS 1.0.7 answers
   * `IsPublic: false` for a policy that lets anyone read (integration test
   * `rustfs-bucket-report`), so its policy document is read instead.
   */
  readonly trustsPolicyStatus: boolean;
  /**
   * The store has object versioning. False for R2, which has none: erasing a
   * prefix there never asks for versions (R2 does not implement the version
   * listing, and its documented token cannot read the versioning status).
   */
  readonly hasVersioning: boolean;
}

const PROFILES: Readonly<Record<S3Profile, ProfileRule>> = {
  aws: {
    binds: ['post-policy', 'signed-put'],
    defaultBind: 'post-policy',
    conditionalCopy: true,
    enforcesSignatures: true,
    developmentOnly: false,
    forcePathStyle: false,
    trustsPolicyStatus: true,
    hasVersioning: true,
  },
  r2: {
    binds: ['signed-put'],
    defaultBind: 'signed-put',
    conditionalCopy: true,
    enforcesSignatures: true,
    developmentOnly: false,
    forcePathStyle: false,
    trustsPolicyStatus: true,
    hasVersioning: false,
  },
  rustfs: {
    binds: ['signed-put', 'post-policy'],
    defaultBind: 'signed-put',
    conditionalCopy: true,
    enforcesSignatures: true,
    developmentOnly: false,
    forcePathStyle: true,
    trustsPolicyStatus: false,
    hasVersioning: true,
  },
  s3rver: {
    binds: ['post-policy', 'signed-put'],
    defaultBind: 'post-policy',
    conditionalCopy: false,
    enforcesSignatures: false,
    developmentOnly: true,
    forcePathStyle: true,
    trustsPolicyStatus: false,
    hasVersioning: true,
  },
};

export function isProfile(value: unknown): value is S3Profile {
  return typeof value === 'string' && Object.hasOwn(PROFILES, value);
}

function ruleOf(profile: S3Profile): ProfileRule {
  if (!isProfile(profile))
    throw new UploadsConfigError(
      `unknown S3 profile ${String(profile)}: use one of ${Object.keys(PROFILES).join(', ')}`,
    );

  return PROFILES[profile];
}

export function trustsPolicyStatus(profile: S3Profile): boolean {
  return ruleOf(profile).trustsPolicyStatus;
}

export function profileHasVersioning(profile: S3Profile): boolean {
  return ruleOf(profile).hasVersioning;
}

export function profileUsesPathStyle(profile: S3Profile): boolean {
  return ruleOf(profile).forcePathStyle;
}

/** The capabilities a profile declares, with the bind chosen (or refused) for it. */
export function profileCapabilities(
  profile: S3Profile,
  options: { readonly presign?: PresignBind; readonly maxObjectBytes?: number } = {},
): StoreCapabilities {
  const rule = ruleOf(profile);
  const bind = options.presign ?? rule.defaultBind;

  if (!rule.binds.includes(bind))
    throw new UploadsConfigError(
      `the ${profile} profile cannot bind a presigned upload with ${bind}: use ${rule.binds.join(' or ')}`,
    );

  const maxObjectBytes = options.maxObjectBytes ?? S3_SINGLE_PUT_LIMIT;

  if (!Number.isSafeInteger(maxObjectBytes) || maxObjectBytes <= 0)
    throw new UploadsConfigError(
      `maxObjectBytes must be a positive whole number, got ${maxObjectBytes}`,
    );

  if (maxObjectBytes > S3_SINGLE_PUT_LIMIT)
    throw new UploadsConfigError(
      `maxObjectBytes ${maxObjectBytes} is above the single PutObject limit ${S3_SINGLE_PUT_LIMIT}`,
    );

  return Object.freeze({
    presign: bind,
    conditionalCopy: rule.conditionalCopy,
    enforcesSignatures: rule.enforcesSignatures,
    maxObjectBytes,
    developmentOnly: rule.developmentOnly,
  });
}
