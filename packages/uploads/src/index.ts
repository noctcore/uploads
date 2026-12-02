/**
 * @noctcore/uploads: safe uploads for Node. Single-use grants bound to the
 * session epoch, a sealed copy that is checked instead of the bytes a client
 * can still change, a content sniff, a fail-closed malware scan, keys the
 * client never chooses, pinned downloads and sweeps for what was never
 * claimed. Configuration that cannot keep those promises refuses to start.
 */
export { createUploads, downloadHeaders } from './uploads';
export type {
  CommitInput,
  DownloadOptions,
  IntentInput,
  IntentRefusal,
  IntentResult,
  ProxiedDownload,
  ProxiedUpload,
  ReceiveInput,
  ReceiveRefusal,
  ReceiveResult,
  Uploads,
  UploadsConfig,
  UploadStat,
} from './uploads';
export type { Accepted, CommitRefusal, CommitResult, Refused } from './seal';
export type { Environment, OrphanOptions } from './boot';
export type { ReconcileResult, StagedSweepResult } from './sweeps';

export {
  definePolicy,
  unsniffable,
  DEFAULT_DOWNLOAD_TTL,
  DEFAULT_GRANT_TTL,
  MAX_DOWNLOAD_TTL,
  MAX_GRANT_TTL,
  PROXIED_GRANT_TTL,
  STAGE_PREFIX,
} from './policy';
export type {
  Policy,
  PolicyOptions,
  TypeEntry,
  TypeRule,
  UploadShape,
  Unsniffable,
} from './policy';
export { parseKey, type OwnedKey, type ParsedKey } from './keys';
export { contentDisposition, displayName } from './display-name';
export { sniff, SNIFF_BYTES, SNIFFABLE_TYPES, type SniffableType } from './sniff';
export { ExactLengthGuard, LengthMismatchError } from './stream-guard';
export { hours, kib, mib, minutes, seconds } from './units';
export {
  UploadsConfigError,
  UploadsUnavailableError,
  UploadsUsageError,
  type UploadsOutageSource,
} from './errors';

export { silentAudit, type AuditHook, type UploadsEvent } from './ports/audit';
export type { ClaimIndex } from './ports/claim-index';
export { systemClock, type Clock } from './ports/clock';
export type { EpochFence } from './ports/epoch-fence';
export type { GrantStore } from './ports/grant-store';
export type {
  BucketReport,
  CopyOptions,
  DownloadPins,
  ListedObject,
  Listing,
  ObjectHead,
  ObjectStore,
  PresignedUpload,
  PresignRequest,
  PutOptions,
  StoreCapabilities,
} from './ports/object-store';
export type {
  ScanOptions,
  Scanner,
  ScannerOff,
  ScanUnavailableReason,
  ScanVerdict,
} from './ports/scanner';

export {
  LocalDiskStore,
  localDiskStore,
  type LocalDiskStoreOptions,
} from './stores/local-disk-store';
export { MemoryGrantStore, memoryGrantStore } from './stores/memory-grant-store';
export {
  MemoryObjectStore,
  memoryObjectStore,
  type MemoryObjectStoreOptions,
  type PresignedSend,
} from './stores/memory-object-store';
