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
import { type VramPurgeReason, type VramPurgedEventPayload, type PurgeAuditSnapshot, type PreviewFrameEventPayload, type WatchdogDeadlockEventPayload, type IdleQueuePolicyState, type IdleQueuePolicyPatch, type SubmitWorkspaceParams, type QueueJobLifecycleListener, type SubmitWorkspaceResult, type RetryDeadlockedJobOptions, type QueueSchedulerSettingsView, type PinnedLoraArtifact, type QueueSchedulerOptions, type PreparedSubmission, type InternalJobEntry, type ActiveRunControl } from "./contracts.js";
import { buildRelativeMediaViewUrl, queryWindowsSystemIdleMs } from "./runtime-helpers.js";

export abstract class QueueSchedulerState {
  protected readonly settings: QueueSchedulerSettingsView;
  protected readonly comfyClient: ComfyClient;
  protected readonly processManager: ProcessManager;
  protected readonly watchdog: SilentDeadlockWatchdog;
  protected readonly mediaUrlBuilder: (image: ComfyOutputImageRef) => string;
  protected readonly getActiveInputDirFn?: () => string;
  protected readonly getActiveFrozenInputDirFn?: () => string;
  protected readonly resolveSharedDirFn?: () => Promise<string> | string;
  protected readonly resolveExtraLoraDirsFn?: () => readonly string[];
  protected readonly resolveCustomNodesDirFn?: () => string | null;
  protected readonly getCurrentGateModeFn?: () => ExecutionGateMode;
  protected readonly isEnvSwitchInProgressFn?: () => boolean;
  protected readonly getSystemIdleMs: () => Promise<number> | number;
  protected readonly idlePollIntervalMs: number;
  protected readonly cancelConfirmTimeoutMs: number;
  protected readonly cancelPollIntervalMs: number;
  protected readonly now: () => number;
  protected readonly onJobUpdated?: (job: QueueJobRecord) => void;
  protected readonly onJobSucceeded?: (info: {
    readonly job: QueueJobRecord;
    readonly workspaceSnapshot: ScratchWorkspaceAst;
    readonly outputImages: readonly ComfyOutputImageRef[];
    readonly measuredInputImages?: SubmitWorkspaceParams['measuredInputImages'];
    readonly measuredMasks?: SubmitWorkspaceParams['measuredMasks'];
  }) => void | Promise<void>;
  protected readonly onPreviewFrame?: (frame: PreviewFrameEventPayload) => void;
  protected readonly onDeadlockTerminated?: (event: WatchdogDeadlockEventPayload) => void;
  protected readonly onVramPurged?: (event: VramPurgedEventPayload) => void;
  protected readonly onBackgroundPurgeError?: (reason: VramPurgeReason, error: Error) => void;
  protected readonly onIdleStateChanged?: (state: IdleQueuePolicyState) => void;
  protected readonly pinFsOps?: PinImmutableFileFsOps;
  protected readonly verifyExternalLoraEntityFn?: (
    artifact: PinnedLoraArtifact,
  ) => Promise<ExternalLoraIdentityProof | null>;

  protected readonly jobsById = new Map<string, InternalJobEntry>();
  protected readonly normalQueue: InternalJobEntry[] = [];
  protected readonly idleQueue: InternalJobEntry[] = [];
  protected readonly recoveryOffers = new Map<string, DeadlockRecoveryOffer>();

  protected activeRun: ActiveRunControl | null = null;
  protected activePinWorkPromise: Promise<unknown> | null = null;
  protected pumpInFlight = false;
  protected deadlockRecoveryBarrier: Promise<void> | null = null;
  protected resolveDeadlockBarrier: (() => void) | null = null;
  protected uncertainBackendBarrier: Promise<void> | null = null;
  protected resolveUncertainBackendBarrier: (() => void) | null = null;
  protected uncertainBackendContext: {
    externalUnmanaged: boolean;
    promptId?: string;
    wasAccepted: boolean;
  } | null = null;
  protected uncertainBackendMonitorTimer: ReturnType<typeof setTimeout> | null = null;
  protected cachedResolvedSharedDir: string | null = null;

  protected autoPurgeTimer: ReturnType<typeof setTimeout> | null = null;
  /** R2-16: Shared in-flight auto-purge Promise registered SYNCHRONOUSLY before first `await` so overlapping return/idle triggers coalesce and `pump()` waits until completion. */
  protected activeAutoPurgePromise: Promise<VramPurgedEventPayload> | null = null;
  protected modelsPotentiallyLoaded = false;
  /** R1-19: Monotonic generation incremented whenever a job begins loading models so late /free responses cannot clear a newer job's flag. */
  protected modelLoadGeneration = 0;
  protected purgeCount = 0;
  protected manualPurgeCount = 0;
  protected autoPurgeCount = 0;
  protected lastPurgeReason: VramPurgeReason | null = null;
  protected lastPurgeAt: string | null = null;
  protected lastPurgeReclaimedVramBytes: number | null = null;
  protected lastPurgeError: string | null = null;
  protected pendingImmediatePurgeOnReturn = false;
  protected lastCompletedJobDeferredAutoPurge = false;
  protected readonly jobLifecycleListeners = new Set<QueueJobLifecycleListener>();

  protected awayModeEnabled = false;
  protected autoIdleDetectionEnabled = false;
  protected systemIdleThresholdMs = 15 * 60 * 1_000;
  protected pauseOnUserReturn = true;
  protected pausedByReturn = false;
  protected autoIdleActive = false;
  protected lastObservedSystemIdleMs = 0;
  protected idlePollTimer: ReturnType<typeof setInterval> | null = null;

  protected disposed = false;
  protected readonly unsubscribeStepOutput: () => void;
  protected readonly unsubscribeUnexpectedExit: () => void;
  protected readonly unsubscribeBackendState: () => void;

  protected readonly getVramGb?: () => number;
  protected readonly getRemoteBackend?:()=> 'cuda'|'rocm'|'unknown'|undefined;
  protected readonly getEnabledNodes?: () => Promise<readonly string[]>;
  protected parkingIdle = false;

  constructor(options: QueueSchedulerOptions) {
    this.getVramGb = options.getVramGb;
    this.getRemoteBackend = options.getRemoteBackend;
    this.getEnabledNodes = options.getEnabledNodes;
    this.settings = options.settings;
    this.comfyClient = options.comfyClient;
    this.processManager = options.processManager;
    this.watchdog = options.watchdog;
    this.mediaUrlBuilder = options.mediaUrlBuilder ?? buildRelativeMediaViewUrl;
    if (options.getActiveInputDir) this.getActiveInputDirFn = options.getActiveInputDir;
    if (options.getActiveFrozenInputDir) {
      this.getActiveFrozenInputDirFn = options.getActiveFrozenInputDir;
    }
    if (options.resolveSharedDir) this.resolveSharedDirFn = options.resolveSharedDir;
    if (options.resolveExtraLoraDirs) this.resolveExtraLoraDirsFn = options.resolveExtraLoraDirs;
    if (options.resolveCustomNodesDir) {
      this.resolveCustomNodesDirFn = options.resolveCustomNodesDir;
    }
    if (options.getCurrentGateMode) this.getCurrentGateModeFn = options.getCurrentGateMode;
    if (options.isEnvSwitchInProgress) {
      this.isEnvSwitchInProgressFn = options.isEnvSwitchInProgress;
    }
    this.getSystemIdleMs = options.getSystemIdleMs ?? queryWindowsSystemIdleMs;
    this.idlePollIntervalMs = Math.max(25, options.idlePollIntervalMs ?? 5_000);
    this.cancelConfirmTimeoutMs = Math.max(100, options.cancelConfirmTimeoutMs ?? 5_000);
    this.cancelPollIntervalMs = Math.max(10, options.cancelPollIntervalMs ?? 40);
    this.now = options.now ?? (() => Date.now());
    this.onJobUpdated = options.onJobUpdated;
    if (options.onJobSucceeded) this.onJobSucceeded = options.onJobSucceeded;
    this.onPreviewFrame = options.onPreviewFrame;
    this.onDeadlockTerminated = options.onDeadlockTerminated;
    this.onVramPurged = options.onVramPurged;
    this.onBackgroundPurgeError = options.onBackgroundPurgeError;
    this.onIdleStateChanged = options.onIdleStateChanged;
    if (options.pinFsOps) this.pinFsOps = options.pinFsOps;
    if (options.verifyExternalLoraEntity) {
      this.verifyExternalLoraEntityFn = options.verifyExternalLoraEntity;
    }

    this.unsubscribeStepOutput = this.processManager.onStepOutput((evt) => {
      const parsed = this.watchdog.recordProcessOutputLine(evt.line);
      if (parsed?.secPerIter !== undefined && this.activeRun && !this.activeRun.settled) {
        this.updateJobRecord(this.activeRun.entry, {
          secPerIter: parsed.secPerIter,
        });
      }
    });

    this.unsubscribeUnexpectedExit = this.processManager.onUnexpectedExit(({ code, signal }) => {
      this.modelsPotentiallyLoaded = false;
      this.clearUncertainBackendBarrier();
      if (this.activeRun && !this.activeRun.deadlockOwned && !this.activeRun.settled) {
        this.activeRun.finish(
          'failed',
          `ComfyUI 后端进程异常退出（code=${String(code)}, signal=${String(signal)}）`,
        );
      }
      void this.pump();
    });

    this.unsubscribeBackendState = this.processManager.onStateChange((nextState) => {
      if (
        nextState === 'cold_stopped' &&
        this.uncertainBackendContext?.externalUnmanaged !== true
      ) {
        this.clearUncertainBackendBarrier();
        void this.pump();
      }
    });
  }

  abstract getQueueDepth(): number;

  abstract getIdleQueueDepth(): number;

  abstract getJobsSnapshot(): QueueJobRecord[];

  abstract getJob(jobId: string): QueueJobRecord | undefined;

  abstract getJobWorkspaceSnapshot(jobId: string): ScratchWorkspaceAst | undefined;

  abstract getRecoveryOffersSnapshot(): DeadlockRecoveryOffer[];

  abstract getRecoveryOffer(jobId: string): DeadlockRecoveryOffer | undefined;

  abstract getPurgeCount(): number;

  abstract getPurgeAuditSnapshot(): PurgeAuditSnapshot;

  abstract getIdlePolicyState(): IdleQueuePolicyState;

  abstract notifyWatchdogDeadlockDetected(jobId: string): void;

  abstract handleWatchdogDeadlockRecovered(params: {
    readonly jobId: string;
    readonly deadlockNodeId?: string;
    readonly offer: DeadlockRecoveryOffer;
  }): void;

  abstract handleWatchdogRecoveryFailed(jobId: string, error: Error): void;

  abstract isModelsPotentiallyLoaded(): boolean;

  abstract getLastPurgeError(): string | null;

  abstract addJobLifecycleListener(listener: QueueJobLifecycleListener): () => void;

  abstract isSeedForbidden(workspaceId: string, seed: number): boolean;

  abstract getForbiddenSeeds(workspaceId?: string): readonly number[];

  abstract verifyPinnedLoraShaForWorkspace(workspace: ScratchWorkspaceAst): CompileDiagnostic | null;

  abstract releaseDeferredAutoPurge(options?: {
    readonly immediate?: boolean;
    readonly reason?: VramPurgeReason;
  }): Promise<VramPurgedEventPayload | null>;

  protected abstract engageUncertainBackendBarrier(ctx: {
    readonly externalUnmanaged: boolean;
    readonly promptId?: string;
    readonly wasAccepted: boolean;
  }): void;

  protected abstract clearUncertainBackendBarrier(): void;

  protected abstract scheduleUncertainBackendMonitor(): void;

  protected abstract assertValidQueueSnapshot(raw: unknown): {
    readonly queueRunning: readonly unknown[];
    readonly queuePending: readonly unknown[];
  };

  protected abstract assertValidHistorySnapshot(raw: unknown): ComfyPromptHistoryEntry | null;

  protected abstract probeUncertainBackendTerminalState(): Promise<void>;

  protected abstract resolveFrozenStagingDir(): string;

  abstract resolveEffectiveSharedDirSync(): string;

  protected abstract resolveEffectiveSharedDirAsync(): Promise<string>;

  protected abstract verifyPinnedLoraShaSync(workspace: ScratchWorkspaceAst): CompileDiagnostic | null;

  protected abstract verifyAndPinLoraWeightsAsync(workspace: ScratchWorkspaceAst): Promise<{
    readonly error: string | null;
    readonly pinnedLoraPaths: Readonly<Record<string, string>>;
    readonly pinnedLoraArtifacts: readonly PinnedLoraArtifact[];
    readonly unpinnedLoraNames: readonly string[];
  }>;

  protected abstract verifyExternalPinnedLoraEntitiesAsync(params: {
    readonly pinnedLoraArtifacts: readonly PinnedLoraArtifact[];
    readonly unpinnedLoraNames: readonly string[];
  }): Promise<string | null>;

  protected abstract verifyPromptImpactPackCapabilityAsync(
    prompt: ComfyPromptGraph,
    arch: ModelArch,
    tier: HardwareTierId,
  ): Promise<void>;

  protected abstract resolveMaskMetricsForWorkspaceAsync(
    workspace: ScratchWorkspaceAst,
  ): Promise<{
    readonly workspace: ScratchWorkspaceAst;
    readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
    readonly measuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
    readonly requireHostMaskMeasurement: boolean;
  }>;

  protected abstract resolveMaskMetricsForWorkspace(
    workspace: ScratchWorkspaceAst,
    explicitMeasured?: Readonly<Record<string, MeasuredInpaintMaskInfo>>,
    explicitInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>,
  ): {
    readonly workspace: ScratchWorkspaceAst;
    readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
    readonly measuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
    readonly requireHostMaskMeasurement: boolean;
  };

  abstract verifyStoryboardInputs(p:SubmitWorkspaceParams): Promise<void>;

  abstract submitWorkspace(params: SubmitWorkspaceParams): SubmitWorkspaceResult;

  abstract prepareSubmission(params: SubmitWorkspaceParams): Exclude<SubmitWorkspaceResult,{accepted:true}> | PreparedSubmission;

  abstract canPublishIn(shared: string): boolean;

  abstract publishPrepared(batch: readonly PreparedSubmission[]): void;

  abstract retryDeadlockedJob(jobId: string, options?: RetryDeadlockedJobOptions): SubmitWorkspaceResult;

  abstract cancelJob(jobId: string): Promise<QueueJobRecord | null>;

  protected abstract isPromptInQueue(
    queueInfo: { readonly queueRunning: readonly unknown[]; readonly queuePending: readonly unknown[] },
    promptId: string,
  ): boolean;

  protected abstract settleFromCompletedHistory(
    targetRun: ActiveRunControl,
    history: ComfyPromptHistoryEntry,
    fallbackErrorMsg: string,
  ): void;

  protected abstract reconcileBackendRunUntilTerminal(
    targetRun: ActiveRunControl,
    fallbackErrorMsg: string,
  ): Promise<void>;

  protected abstract waitForBackendCancelConfirmation(targetRun: ActiveRunControl): Promise<void>;

  abstract purgeNow(reason?: VramPurgeReason): Promise<VramPurgedEventPayload>;

  protected abstract runBackgroundPurge(reason: VramPurgeReason): void;

  abstract updateIdlePolicy(patch: IdleQueuePolicyPatch): IdleQueuePolicyState;

  abstract reportUserReturn(): IdleQueuePolicyState;

  abstract evaluateSystemIdleTick(): Promise<IdleQueuePolicyState>;

  abstract dispose(): Promise<void>;

  protected abstract handleReturnWhileIdleQueueActive(): void;

  abstract get pausedIdleDepth(): number;

  protected abstract idleSnapshot(entry: InternalJobEntry): { jobId: QueueJobRecord['jobId']; seed: QueueJobRecord['seed']; workspace: ScratchWorkspaceAst; fingerprints: string[] };

  abstract parkIdleQueue(stateDir: string, waitingSweepJobId?: string): Promise<void>;

  abstract restoreIdleQueue(stateDir: string): Promise<void>;

  protected abstract prepareIdleRestore(data: string): PreparedSubmission[];

  protected abstract isIdleQueueRunnable(): boolean;

  protected abstract ensureIdlePollTimer(): void;

  protected abstract stopIdlePollTimer(): void;

  protected abstract clearAutoPurgeTimer(): void;

  protected abstract scheduleAutoPurgeIfIdle(): void;

  abstract rescheduleAutoPurge(): void;

  protected abstract dequeueNextRunnable(): InternalJobEntry | null;

  protected abstract pump(): Promise<void>;

  protected abstract executeSingleJob(entry: InternalJobEntry): Promise<void>;

  protected abstract finalizeSuccessWithHistoryFallback(
    entry: InternalJobEntry,
    promptId: string,
    collectedImages: ComfyOutputImageRef[],
    runControl: ActiveRunControl,
  ): Promise<void>;

  protected abstract notifyJobUpdated(record: QueueJobRecord): void;

  protected abstract updateJobRecord(
    entry: InternalJobEntry,
    patch: Partial<QueueJobRecord>,
    emitEvent?: boolean,
  ): void;
}
