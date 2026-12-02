/**
 * @noctcore/uploads-nestjs: the NestJS wiring for @noctcore/uploads. A global
 * module that creates the uploads service once and fails the boot when the
 * core refuses the configuration, the proxied upload route (raw octet-stream,
 * exact length, the grant as its credential, CSRF left on) and the epoch fence
 * for @noctcore/auth. The sweeps on @noctcore/jobs are in
 * `@noctcore/uploads-nestjs/sweeps`, so jobs stays optional.
 */
export { UploadsModule, type UploadsModuleAsyncOptions } from './uploads.module';
export { UPLOADS, InjectUploads } from './tokens';
export {
  DEFAULT_REFUSAL_STATUS,
  ProxiedUploadRoute,
  REFUSAL_STATUS,
  refusalStatus,
  type AcceptedUpload,
} from './proxied-upload.route';
export { fenceFromAuth, type SessionEpochSource } from './auth-fence';
