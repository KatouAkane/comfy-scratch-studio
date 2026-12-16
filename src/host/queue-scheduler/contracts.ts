import { requestLoopbackRelease } from '../loopback-federation.js';
import { expandCustomMacroGroups } from '../../compiler/macro-expander.js';
import { isVideo, videoDiagnostics } from '../../compiler/motion.js';
import { safeWeight } from '../../compiler/creative-guards.js';
import { referenceInputs } from '../../compiler/creative-guards.js';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, readFileSync } from 'node:fs';
import { lstat, readFile, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyHardwareTierToWorkspace,
  collectActiveWorkflowTopology,
  compileWorkspaceAst,
  extractWorkspaceReferenceInputPath,
  resolveArchSamplingDefaults,
  validateComfyPromptGuardrails,
} from '../../compiler/index.js';
import type {
  CompileDiagnostic,
  CompileOutput,
  ComfyPromptGraph,
  DeadlockRecoveryOffer,
  ExecutionGateMode,
  HardwareTierId,
  MeasuredInpaintMaskInfo,
  MeasuredInputImageInfo,
  ModelArch,
  QueueJobRecord,
  ScratchBlockNode,
  ScratchWorkspaceAst,
  SimulatorMode,
} from '../../shared/index.js';
import {
  ComfyPromptRejectedError,
  extractModelsFromObjectInfo,
  extractRawLoraChoicesFromObjectInfo,
  isConfirmedTerminalHistoryEntry,
  isValidComfyQueueEntry,
  validateUploadedInputImageReceipt,
  type ComfyClient,
  type ComfyOutputImageRef,
  type ComfyPromptHistoryEntry,
  type ComfyWsMessageEvent,
  type ComfyWsSession,
  type ExternalLoraIdentityProof,
} from '../comfy-client.js';
import { EnvSecurityError } from '../env-security.js';
import {
  assertSafeGgufFilename,
  verifyGgufFileWithinRealRoot,
} from '../gguf-security.js';
import { verifyImpactPackDecodeCapability } from '../custom-node-manager.js';
import {
  measureWorkspaceInpaintMasks,
  measureWorkspaceInpaintMasksSync,
  measureWorkspaceInputImages,
  measureWorkspaceInputImagesSync,
  resolveIsolatedFrozenStagingRoot,
} from '../mask-inspector.js';
import {
  canonicalTmpdir,
  getCommittedWeightRecord,
  isPathInsideRoot,
  materializeImmutablePinnedFileWithinRealRoot,
  PathBoundaryViolationError,
  type PinImmutableFileFsOps,
  readFileWithinRealRoot,
  writeFileAtomicallyWithinRealRoot,
  resolveRealPathWithinRoot,
  runWithWeightCommitLock,
} from '../network-security.js';
import type { ProcessManager } from '../process-manager.js';
import type { SilentDeadlockWatchdog } from '../watchdog.js';

/** Internal non-serializable capability; only the reserved D18 consumer passes it. */
export const SKETCH_PREVIEW_COMPILATION = Symbol('d18-compile-preview');

export type QueueLane = 'normal' | 'idle';

export type VramPurgeReason = 'idle_timeout' | 'manual' | 'idle_queue_paused_on_return';

export interface VramPurgedEventPayload {
  readonly reason: VramPurgeReason;
  readonly timestamp: string;
  readonly purgeCount: number;
  readonly manualPurgeCount?: number;
  readonly autoPurgeCount?: number;
  readonly skippedColdBackend: boolean;
  readonly vramFreeBeforeBytes?: number | null;
  readonly vramFreeAfterBytes?: number | null;
  readonly vramTotalBytes?: number | null;
  readonly reclaimedVramBytes?: number | null;
  readonly pagefileFreeBeforeBytes?: number | null;
  readonly pagefileFreeAfterBytes?: number | null;
  readonly reclaimedPagefileBytes?: number | null;
}

export interface PurgeAuditSnapshot {
  readonly purgeCount: number;
  readonly manualPurgeCount: number;
  readonly autoPurgeCount: number;
  readonly lastPurgeReason: VramPurgeReason | null;
  readonly lastPurgeAt: string | null;
  readonly lastPurgeReclaimedVramBytes: number | null;
}

export interface PreviewFrameEventPayload {
  readonly jobId: string;
  readonly promptId?: string;
  readonly step: number;
  readonly totalSteps: number;
  readonly previewDataUrl: string;
}

export interface WatchdogDeadlockEventPayload {
  readonly job: QueueJobRecord;
  readonly recoveryOffer: DeadlockRecoveryOffer;
}

export interface IdleQueuePolicyState {
  readonly awayModeEnabled: boolean;
  readonly autoIdleDetectionEnabled: boolean;
  readonly systemIdleThresholdMs: number;
  readonly pauseOnUserReturn: boolean;
  readonly pausedByReturn: boolean;
  readonly autoIdleActive: boolean;
  readonly lastObservedSystemIdleMs: number;
}

export interface IdleQueuePolicyPatch {
  readonly awayModeEnabled?: boolean;
  readonly autoIdleDetectionEnabled?: boolean;
  readonly systemIdleThresholdMs?: number;
  readonly pauseOnUserReturn?: boolean;
}

export interface SubmitWorkspaceParams {
  readonly workspace: ScratchWorkspaceAst;
  readonly targetQueue?: QueueLane;
  readonly seedOverride?: number;
  /** When false and workspace.gateMode === 'review_first', does NOT enqueue (PROJECT_RULES.md §4.2). */
  readonly userApproved?: boolean;
  /** Optional pre-measured inpaint mask metrics from Host filesystem inspection (R1-07). */
  readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
  /** Optional pre-measured input reference image snapshots for Img2Img & ControlNet (R1-07). */
  readonly measuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
  /** When true, unmeasured AST mask claims cannot satisfy maskAreaKnown. */
  readonly requireHostMaskMeasurement?: boolean;
  /**
   * T016 §12.1: When true, defers idle-timeout Auto-Purge after this job succeeds so the next
   * same-architecture serial batch cell can reuse warm VRAM without redundant unload/reload.
   * Always overridden by user-return pause, failure, cancel, deadlock, or explicit release.
   */
  readonly deferAutoPurge?: boolean;
}

export interface QueueJobLifecycleListener {
  readonly onJobUpdated?: (job: QueueJobRecord) => void;
  readonly onJobSucceeded?: (info: {
    readonly job: QueueJobRecord;
    readonly workspaceSnapshot: ScratchWorkspaceAst;
    readonly outputImages: readonly ComfyOutputImageRef[];
    readonly measuredInputImages?: SubmitWorkspaceParams['measuredInputImages'];
    readonly measuredMasks?: SubmitWorkspaceParams['measuredMasks'];
  }) => void;
  readonly onDeadlockTerminated?: (event: WatchdogDeadlockEventPayload) => void;
}

export type SubmitWorkspaceResult =
  | {
      readonly accepted: true;
      readonly status: 'enqueued';
      readonly job: QueueJobRecord;
      readonly compiled: CompileOutput;
    }
  | {
      readonly accepted: false;
      readonly status: 'awaiting_user_approval';
      readonly compiled: CompileOutput;
      readonly preparedWorkspace?: ScratchWorkspaceAst;
    }
  | {
      readonly accepted: false;
      readonly status: 'blocked_by_guardrails';
      readonly compiled: CompileOutput;
    };

export interface RetryDeadlockedJobOptions {
  readonly seed?: number;
  readonly tier?: HardwareTierId;
  readonly targetQueue?: QueueLane;
  /** Authoritative active canvas gate mode (overrides stale deadlocked job snapshot; R1-08). */
  readonly currentGateMode?: ExecutionGateMode;
  /** Explicit human UI confirmation; defaults to false so Agent Tools never bypass review_first (R1-08). */
  readonly userApproved?: boolean;
}

export interface QueueSchedulerSettingsView {
  readonly autoPurgeIdleMs: number;
  readonly belowNormalPriority: boolean;
  readonly comfySharedDir?: string;
  readonly simulatorMode?: SimulatorMode;
}

export interface PinnedLoraArtifact {
  readonly blockId: string;
  readonly requestedLoraName: string;
  readonly pinnedRelPath: string;
  readonly expectedSha256: string;
  readonly pinnedAbsPath: string;
  readonly pinnedRealPath: string;
  readonly lorasBaseDir: string;
}

export interface QueueSchedulerOptions {
  readonly getVramGb?: () => number;
  readonly getRemoteBackend?:()=> 'cuda'|'rocm'|'unknown'|undefined;
  readonly getEnabledNodes?: () => Promise<readonly string[]>;
  readonly settings: QueueSchedulerSettingsView;
  readonly comfyClient: ComfyClient;
  readonly processManager: ProcessManager;
  readonly watchdog: SilentDeadlockWatchdog;
  readonly mediaUrlBuilder?: (image: ComfyOutputImageRef) => string;
  readonly getActiveInputDir?: () => string;
  readonly getActiveFrozenInputDir?: () => string;
  readonly resolveSharedDir?: () => Promise<string> | string;
  readonly resolveExtraLoraDirs?: () => readonly string[];
  /** R2-25: Resolves ComfyUI `custom_nodes` dir so QueueScheduler can verify pinned Impact-Pack receipt before submitting FaceDetailer. */
  readonly resolveCustomNodesDir?: () => string | null;
  readonly getCurrentGateMode?: () => ExecutionGateMode;
  readonly isEnvSwitchInProgress?: () => boolean;
  readonly getSystemIdleMs?: () => Promise<number> | number;
  readonly idlePollIntervalMs?: number;
  readonly cancelConfirmTimeoutMs?: number;
  readonly cancelPollIntervalMs?: number;
  readonly now?: () => number;
  readonly onJobUpdated?: (job: QueueJobRecord) => void;
  readonly onJobSucceeded?: (info: {
    readonly job: QueueJobRecord;
    readonly workspaceSnapshot: ScratchWorkspaceAst;
    readonly outputImages: readonly ComfyOutputImageRef[];
    readonly measuredInputImages?: SubmitWorkspaceParams['measuredInputImages'];
    readonly measuredMasks?: SubmitWorkspaceParams['measuredMasks'];
  }) => void | Promise<void>;
  readonly onPreviewFrame?: (frame: PreviewFrameEventPayload) => void;
  readonly onDeadlockTerminated?: (event: WatchdogDeadlockEventPayload) => void;
  readonly onVramPurged?: (event: VramPurgedEventPayload) => void;
  readonly onBackgroundPurgeError?: (reason: VramPurgeReason, error: Error) => void;
  readonly onIdleStateChanged?: (state: IdleQueuePolicyState) => void;
  /** Optional FS hooks for deterministic `_pinned` read-only / boundary fault-injection testing (R1-17). */
  readonly pinFsOps?: PinImmutableFileFsOps;
  /** Optional authoritative verifier returning the external backend's resolved LoRA entity proof (R2-06). */
  readonly verifyExternalLoraEntity?: (
    artifact: PinnedLoraArtifact,
  ) => Promise<ExternalLoraIdentityProof | null>;
}

/**
 * R1-10 P0: 4-state backend submission lifecycle:
 * - `not_submitted`: never sent OR ComfyUI explicitly rejected prompt validation (`ComfyPromptRejectedError`)
 * - `submitting`: `POST /prompt` currently in flight
 * - `unknown_submitted`: `POST /prompt` failed with transport/timeout/5xx — backend MAY have accepted `promptId`!
 * - `accepted`: ComfyUI HTTP 200 confirmed `promptId` accepted
 */
export type BackendSubmitPhase = 'not_submitted' | 'submitting' | 'unknown_submitted' | 'accepted';

export interface InternalJobEntry {
  record: QueueJobRecord;
  /** Internal only; never read from an untrusted route, workspace or prompt. */
  readonly ephemeralSketch?: true;
  readonly lane: QueueLane;
  readonly originalWorkspace?:ScratchWorkspaceAst;
  readonly workspaceSnapshot: ScratchWorkspaceAst;
  comfyPrompt: ComfyPromptGraph;
  /** R2-15: Immutable enqueue-time frozen mask/inpaint-base bindings (never re-read from mutable inputDir). */
  readonly boundMeasuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
  /** R2-15: Immutable enqueue-time frozen Img2Img/ControlNet reference bindings (never re-read from mutable inputDir). */
  readonly boundMeasuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
  /** T016 §12.1: Defer idle-timeout Auto-Purge when succeeding mid-batch on unchanged arch. */
  readonly deferAutoPurge: boolean;
}

export interface PreparedSubmission {
  readonly entry: InternalJobEntry;
  readonly compiled: CompileOutput;
}

export interface ActiveRunControl {
  readonly entry: InternalJobEntry;
  readonly clientId: string;
  readonly promptId: string;
  readonly collectedImages: ComfyOutputImageRef[];
  readonly donePromise: Promise<void>;
  wsSession: ComfyWsSession | null;
  wsClosedBeforeSubmit: boolean;
  lastStepTimestampMs: number;
  submitPhase: BackendSubmitPhase;
  submitPromise: Promise<void> | null;
  reconcilePromise: Promise<void> | null;
  readonly reconcileBarrierEngagedPromise: Promise<void>;
  notifyReconcileBarrierEngaged: () => void;
  /** R1-10: Cancel fence — Job B MUST NOT start until both A's terminal state AND A's cancel/interrupt request finish. */
  cancelOperationPromise: Promise<void> | null;
  cancelRequested: boolean;
  deadlockOwned: boolean;
  settled: boolean;
  finish: (outcome: 'succeeded' | 'failed' | 'cancelled' | 'deadlock', errorMsg?: string) => void;
}
