/** Public compatibility entry for the QueueScheduler; internal modules have no facade import. */
export type {
  QueueLane,
  VramPurgeReason,
  VramPurgedEventPayload,
  PurgeAuditSnapshot,
  PreviewFrameEventPayload,
  WatchdogDeadlockEventPayload,
  IdleQueuePolicyState,
  IdleQueuePolicyPatch,
  SubmitWorkspaceParams,
  QueueJobLifecycleListener,
  SubmitWorkspaceResult,
  RetryDeadlockedJobOptions,
  QueueSchedulerSettingsView,
  PinnedLoraArtifact,
  QueueSchedulerOptions,
  PreparedSubmission,
} from "./queue-scheduler/contracts.js";
export {
  SameSeedForbiddenError,
  buildRelativeMediaViewUrl,
  verifyPromptGgufAssetsOnDisk,
  verifyCreativeWeights,
  adaptComfyPromptForRealBackend,
  queryWindowsSystemIdleMs,
} from "./queue-scheduler/runtime-helpers.js";
export {
  QueueScheduler,
} from "./queue-scheduler/execution.js";
