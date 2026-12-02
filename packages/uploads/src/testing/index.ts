/**
 * @noctcore/uploads/testing: the conformance suites every store adapter must
 * pass, and fakes for unit tests. The memory stores themselves are exported
 * from the main entry.
 */
export {
  grantStoreConformance,
  type GrantStoreConformanceContext,
} from './grant-store-conformance';
export {
  runConformance,
  sleep,
  times,
  uniqueId,
  type ConformanceCase,
  type TestApi,
} from './harness';
export {
  objectStoreConformance,
  type ObjectStoreConformanceContext,
  type PresignedSendInput,
  type SkippableConformance,
} from './object-store-conformance';
export {
  bumpableFence,
  manualClock,
  recordingAudit,
  scriptedScanner,
  type BumpableFence,
  type ManualClock,
  type RecordingAudit,
  type ScriptedScanner,
} from './fakes';
