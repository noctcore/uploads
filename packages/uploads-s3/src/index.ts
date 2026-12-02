/**
 * @noctcore/uploads-s3: the ObjectStore port on S3-compatible stores (AWS S3,
 * Cloudflare R2, RustFS, and s3rver for local development), each profile
 * declaring the strongest presigned bind the store itself enforces, so the
 * core refuses at boot what a store cannot back.
 */
export {
  createS3Client,
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_SOCKET_TIMEOUT_MS,
  type S3ClientOptions,
} from './client';
export {
  profileCapabilities,
  S3_SINGLE_PUT_LIMIT,
  type PresignBind,
  type S3Profile,
} from './profiles';
export { S3ObjectStore, s3Store, SIGNED_PUT_HEADERS, type S3StoreOptions } from './store';
