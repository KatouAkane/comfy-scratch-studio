import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  applyHardwareTierToWorkspace,
  compileWorkspaceAst,
  resolveArchSamplingDefaults,
} from '../compiler/index.js';
import type {
  CompileOutput,
  ComfyPromptGraph,
  DeadlockRecoveryOffer,
  HardwareTierId,
  QueueJobRecord,
  ScratchBlockNode,
  ScratchWorkspaceAst,
} from '../shared/index.js';
import type {
  ComfyClient,
  ComfyOutputImageRef,
  ComfyWsMessageEvent,
  ComfyWsSession,
} from './comfy-client.js';
import type { ProcessManager } from './process-manager.js';
import type { SilentDeadlockWatchdog } from './watchdog.js';

export type QueueLane = 'normal' | 'idle';

export type VramPurgeReason = 'idle_timeout' | 'manual' | 'idle_queue_paused_on_return';

export interface VramPurgedEventPayload {
  readonly reason: VramPurgeReason;
  readonly timestamp: string;
  readonly purgeCount: number;
  readonly skippedColdBackend: boolean;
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
}

export interface QueueSchedulerSettingsView {
  readonly autoPurgeIdleMs: number;
  readonly belowNormalPriority: boolean;
}

export interface QueueSchedulerOptions {
  readonly settings: QueueSchedulerSettingsView;
  readonly comfyClient: ComfyClient;
  readonly processManager: ProcessManager;
  readonly watchdog: SilentDeadlockWatchdog;
  readonly mediaUrlBuilder?: (image: ComfyOutputImageRef) => string;
  readonly getSystemIdleMs?: () => Promise<number> | number;
  readonly idlePollIntervalMs?: number;
  readonly now?: () => number;
  readonly onJobUpdated?: (job: QueueJobRecord) => void;
  readonly onPreviewFrame?: (frame: PreviewFrameEventPayload) => void;
  readonly onDeadlockTerminated?: (event: WatchdogDeadlockEventPayload) => void;
  readonly onVramPurged?: (event: VramPurgedEventPayload) => void;
  readonly onIdleStateChanged?: (state: IdleQueuePolicyState) => void;
}

interface InternalJobEntry {
  record: QueueJobRecord;
  readonly lane: QueueLane;
  readonly workspaceSnapshot: ScratchWorkspaceAst;
  readonly comfyPrompt: ComfyPromptGraph;
}

interface ActiveRunControl {
  readonly entry: InternalJobEntry;
  readonly clientId: string;
  wsSession: ComfyWsSession | null;
  lastStepTimestampMs: number;
  deadlockOwned: boolean;
  settled: boolean;
  finish: (outcome: 'succeeded' | 'failed' | 'cancelled' | 'deadlock', errorMsg?: string) => void;
}

export class SameSeedForbiddenError extends Error {
  readonly code = 'E_WATCHDOG_SAME_SEED_FORBIDDEN' as const;
  readonly forbiddenSeed: number;

  constructor(forbiddenSeed: number, message?: string) {
    super(
      message ??
        `禁止使用触发静默死锁的原 Seed (${forbiddenSeed}) 重新入队；请更换新 Seed 并降档重试。`,
    );
    this.name = 'SameSeedForbiddenError';
    this.forbiddenSeed = forbiddenSeed;
  }
}

export function buildRelativeMediaViewUrl(image: ComfyOutputImageRef): string {
  const params = new URLSearchParams({
    filename: image.filename,
    type: image.type || 'output',
  });
  if (image.subfolder) {
    params.set('subfolder', image.subfolder);
  }
  return `comfy-scratch/api/media/view?${params.toString()}`;
}

/**
 * Queries Windows user input idle duration via `GetLastInputInfo` (returns 0 on non-Windows or error).
 */
export function queryWindowsSystemIdleMs(): Promise<number> {
  if (process.platform !== 'win32') {
    return Promise.resolve(0);
  }
  const psScript = [
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class IdleProbe {',
    '  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
    '  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
    '  public static uint GetIdleMs() {',
    '    LASTINPUTINFO lii = new LASTINPUTINFO();',
    '    lii.cbSize = (uint)Marshal.SizeOf(lii);',
    '    if (!GetLastInputInfo(ref lii)) return 0;',
    '    return unchecked((uint)Environment.TickCount - lii.dwTime);',
    '  }',
    '}',
    '"@;',
    '[IdleProbe]::GetIdleMs()',
  ].join(' ');

  return new Promise<number>((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { windowsHide: true, timeout: 2_500 },
      (err, stdout) => {
        if (err) {
          resolve(0);
          return;
        }
        const parsed = Number.parseInt(String(stdout).trim(), 10);
        resolve(Number.isFinite(parsed) && parsed >= 0 ? parsed : 0);
      },
    );
  });
}

function applySeedToWorkspace(ast: ScratchWorkspaceAst, seed: number): ScratchWorkspaceAst {
  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  for (const [id, block] of Object.entries(nextBlocks)) {
    if (block.kind === 'hat_workflow_entry' || block.kind === 'sampler_single_pass') {
      nextBlocks[id] = {
        ...block,
        params: {
          ...block.params,
          seed,
        },
      };
    }
  }
  return {
    ...ast,
    blocks: nextBlocks,
    updatedAt: new Date().toISOString(),
  };
}

function computeTotalStepsFromPrompt(
  prompt: ComfyPromptGraph,
  arch: ScratchWorkspaceAst['blocks'][string]['arch'],
  tier: HardwareTierId,
): number {
  let total = 0;
  for (const node of Object.values(prompt)) {
    if (node.class_type === 'KSampler' || node.class_type === 'KSamplerAdvanced') {
      const steps = Number(node.inputs.steps ?? 0);
      if (Number.isFinite(steps) && steps > 0) {
        total += Math.trunc(steps);
      }
    }
  }
  if (total > 0) return total;
  return resolveArchSamplingDefaults(arch, tier).steps;
}

/**
 * Enforces `concurrency = 1` strict serial execution, Auto-Purge (`POST /free`),
 * Watchdog deadlock termination & recovery offer registration (zero auto-requeue of same seed),
 * and Away / System-Idle off-peak queue (`IdleQueueScheduler`).
 */
export class QueueScheduler {
  private readonly settings: QueueSchedulerSettingsView;
  private readonly comfyClient: ComfyClient;
  private readonly processManager: ProcessManager;
  private readonly watchdog: SilentDeadlockWatchdog;
  private readonly mediaUrlBuilder: (image: ComfyOutputImageRef) => string;
  private readonly getSystemIdleMs: () => Promise<number> | number;
  private readonly idlePollIntervalMs: number;
  private readonly now: () => number;
  private readonly onJobUpdated?: (job: QueueJobRecord) => void;
  private readonly onPreviewFrame?: (frame: PreviewFrameEventPayload) => void;
  private readonly onDeadlockTerminated?: (event: WatchdogDeadlockEventPayload) => void;
  private readonly onVramPurged?: (event: VramPurgedEventPayload) => void;
  private readonly onIdleStateChanged?: (state: IdleQueuePolicyState) => void;

  private readonly jobsById = new Map<string, InternalJobEntry>();
  private readonly normalQueue: InternalJobEntry[] = [];
  private readonly idleQueue: InternalJobEntry[] = [];
  private readonly recoveryOffers = new Map<string, DeadlockRecoveryOffer>();

  private activeRun: ActiveRunControl | null = null;
  private pumpInFlight = false;
  private deadlockRecoveryBarrier: Promise<void> | null = null;
  private resolveDeadlockBarrier: (() => void) | null = null;

  private autoPurgeTimer: ReturnType<typeof setTimeout> | null = null;
  private modelsPotentiallyLoaded = false;
  private purgeCount = 0;
  private pendingImmediatePurgeOnReturn = false;

  private awayModeEnabled = false;
  private autoIdleDetectionEnabled = false;
  private systemIdleThresholdMs = 15 * 60 * 1_000;
  private pauseOnUserReturn = true;
  private pausedByReturn = false;
  private autoIdleActive = false;
  private lastObservedSystemIdleMs = 0;
  private idlePollTimer: ReturnType<typeof setInterval> | null = null;

  private disposed = false;
  private readonly unsubscribeStepOutput: () => void;
  private readonly unsubscribeUnexpectedExit: () => void;

  constructor(options: QueueSchedulerOptions) {
    this.settings = options.settings;
    this.comfyClient = options.comfyClient;
    this.processManager = options.processManager;
    this.watchdog = options.watchdog;
    this.mediaUrlBuilder = options.mediaUrlBuilder ?? buildRelativeMediaViewUrl;
    this.getSystemIdleMs = options.getSystemIdleMs ?? queryWindowsSystemIdleMs;
    this.idlePollIntervalMs = Math.max(25, options.idlePollIntervalMs ?? 5_000);
    this.now = options.now ?? (() => Date.now());
    this.onJobUpdated = options.onJobUpdated;
    this.onPreviewFrame = options.onPreviewFrame;
    this.onDeadlockTerminated = options.onDeadlockTerminated;
    this.onVramPurged = options.onVramPurged;
    this.onIdleStateChanged = options.onIdleStateChanged;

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
      if (this.activeRun && !this.activeRun.deadlockOwned && !this.activeRun.settled) {
        this.activeRun.finish(
          'failed',
          `ComfyUI 后端进程异常退出（code=${String(code)}, signal=${String(signal)}）`,
        );
      }
    });
  }

  getQueueDepth(): number {
    const activeNormal =
      this.activeRun && this.activeRun.entry.lane === 'normal' && !this.activeRun.settled ? 1 : 0;
    return this.normalQueue.length + activeNormal;
  }

  getIdleQueueDepth(): number {
    const activeIdle =
      this.activeRun && this.activeRun.entry.lane === 'idle' && !this.activeRun.settled ? 1 : 0;
    return this.idleQueue.length + activeIdle;
  }

  getJobsSnapshot(): QueueJobRecord[] {
    return [...this.jobsById.values()].map((e) => e.record);
  }

  getJob(jobId: string): QueueJobRecord | undefined {
    return this.jobsById.get(jobId)?.record;
  }

  getRecoveryOffersSnapshot(): DeadlockRecoveryOffer[] {
    return [...this.recoveryOffers.values()];
  }

  getRecoveryOffer(jobId: string): DeadlockRecoveryOffer | undefined {
    return this.recoveryOffers.get(jobId);
  }

  getPurgeCount(): number {
    return this.purgeCount;
  }

  getIdlePolicyState(): IdleQueuePolicyState {
    return {
      awayModeEnabled: this.awayModeEnabled,
      autoIdleDetectionEnabled: this.autoIdleDetectionEnabled,
      systemIdleThresholdMs: this.systemIdleThresholdMs,
      pauseOnUserReturn: this.pauseOnUserReturn,
      pausedByReturn: this.pausedByReturn,
      autoIdleActive: this.autoIdleActive,
      lastObservedSystemIdleMs: this.lastObservedSystemIdleMs,
    };
  }

  /**
   * Called by Watchdog's `onDeadlockDetected` hook right BEFORE killing the backend process
   * so closing WebSocket streams do not misclassify the deadlocked job as a generic crash.
   */
  notifyWatchdogDeadlockDetected(jobId: string): void {
    this.processManager.markDeadlocked();
    this.modelsPotentiallyLoaded = false;
    this.clearAutoPurgeTimer();

    if (!this.deadlockRecoveryBarrier) {
      this.deadlockRecoveryBarrier = new Promise<void>((resolve) => {
        this.resolveDeadlockBarrier = resolve;
      });
    }

    if (this.activeRun && this.activeRun.entry.record.jobId === jobId) {
      this.activeRun.deadlockOwned = true;
      this.activeRun.wsSession?.close();
      this.activeRun.wsSession = null;
    }
  }

  /**
   * Called by Watchdog's `onDeadlockRecovered` hook after hard kill & 8s cold restart succeed.
   * Marks job `deadlocked_terminated` with `retryForbiddenSameSeed: true` and NEVER auto-requeues it.
   */
  handleWatchdogDeadlockRecovered(params: {
    readonly jobId: string;
    readonly deadlockNodeId?: string;
    readonly offer: DeadlockRecoveryOffer;
  }): void {
    this.modelsPotentiallyLoaded = false;
    const entry = this.jobsById.get(params.jobId);
    if (entry) {
      this.recoveryOffers.set(params.jobId, params.offer);
      this.updateJobRecord(
        entry,
        {
          status: 'deadlocked_terminated',
          retryForbiddenSameSeed: true,
          finishedAt: new Date(this.now()).toISOString(),
          errorMessage: params.offer.reasonZh,
          ...(params.deadlockNodeId ? { deadlockNodeId: params.deadlockNodeId } : {}),
        },
        false,
      );
      if (this.activeRun?.entry.record.jobId === params.jobId) {
        this.activeRun.finish('deadlock');
      }
      this.onJobUpdated?.(entry.record);
      this.onDeadlockTerminated?.({
        job: entry.record,
        recoveryOffer: params.offer,
      });
    }

    const release = this.resolveDeadlockBarrier;
    this.resolveDeadlockBarrier = null;
    this.deadlockRecoveryBarrier = null;
    release?.();

    void this.pump();
  }

  handleWatchdogRecoveryFailed(jobId: string, error: Error): void {
    const entry = this.jobsById.get(jobId);
    if (entry) {
      this.updateJobRecord(entry, {
        status: 'deadlocked_terminated',
        retryForbiddenSameSeed: true,
        finishedAt: new Date(this.now()).toISOString(),
        errorMessage: `Watchdog 重启恢复失败：${error.message}`,
      });
      if (this.activeRun?.entry.record.jobId === jobId) {
        this.activeRun.finish('deadlock');
      }
    }
    const release = this.resolveDeadlockBarrier;
    this.resolveDeadlockBarrier = null;
    this.deadlockRecoveryBarrier = null;
    release?.();
  }

  submitWorkspace(params: SubmitWorkspaceParams): SubmitWorkspaceResult {
    const targetQueue: QueueLane = params.targetQueue ?? 'normal';
    const compiled = compileWorkspaceAst(params.workspace, {
      ...(params.seedOverride !== undefined ? { seedOverride: params.seedOverride } : {}),
    });

    if (!compiled.ok || !compiled.comfyPrompt) {
      return {
        accepted: false,
        status: 'blocked_by_guardrails',
        compiled,
      };
    }

    if (params.workspace.gateMode === 'review_first' && params.userApproved !== true) {
      return {
        accepted: false,
        status: 'awaiting_user_approval',
        compiled,
      };
    }

    if (this.watchdog.isSeedForbidden(params.workspace.workspaceId, compiled.seed)) {
      throw new SameSeedForbiddenError(compiled.seed);
    }

    const nowIso = new Date(this.now()).toISOString();
    const totalSteps = computeTotalStepsFromPrompt(
      compiled.comfyPrompt,
      compiled.arch,
      compiled.tier,
    );
    const jobRecord: QueueJobRecord = {
      jobId: `job_${randomUUID()}`,
      workspaceId: params.workspace.workspaceId,
      arch: compiled.arch,
      tier: compiled.tier,
      seed: compiled.seed,
      status: targetQueue === 'idle' ? 'idle_queued' : 'queued',
      progressStep: 0,
      totalSteps,
      outputImageUrls: [],
      retryForbiddenSameSeed: false,
      createdAt: nowIso,
    };

    const entry: InternalJobEntry = {
      record: jobRecord,
      lane: targetQueue,
      workspaceSnapshot: applySeedToWorkspace(params.workspace, compiled.seed),
      comfyPrompt: compiled.comfyPrompt,
    };

    this.jobsById.set(jobRecord.jobId, entry);
    if (targetQueue === 'idle') {
      this.idleQueue.push(entry);
      this.ensureIdlePollTimer();
    } else {
      this.normalQueue.push(entry);
      this.clearAutoPurgeTimer();
    }

    this.onJobUpdated?.(entry.record);
    void this.pump();

    return {
      accepted: true,
      status: 'enqueued',
      job: entry.record,
      compiled,
    };
  }

  /**
   * Executes the user-initiated "换新 Seed 降档重试" flow for a deadlocked job.
   * Strictly rejects retrying with the forbidden deadlocked seed!
   */
  retryDeadlockedJob(jobId: string, options?: RetryDeadlockedJobOptions): SubmitWorkspaceResult {
    const entry = this.jobsById.get(jobId);
    if (!entry || entry.record.status !== 'deadlocked_terminated') {
      throw new Error(`未找到处于死锁终止态的任务: ${jobId}`);
    }

    const offer = this.recoveryOffers.get(jobId);
    const forbiddenSeed = entry.record.seed;

    if (
      options?.seed !== undefined &&
      (Math.trunc(options.seed) === forbiddenSeed ||
        this.watchdog.isSeedForbidden(entry.record.workspaceId, options.seed))
    ) {
      throw new SameSeedForbiddenError(Math.trunc(options.seed));
    }

    const replacementSeed =
      options?.seed !== undefined
        ? Math.max(1, Math.trunc(Math.abs(options.seed)))
        : (offer?.suggestedSeed ??
          this.watchdog.generateReplacementSeed(forbiddenSeed, entry.record.workspaceId));

    if (replacementSeed === forbiddenSeed) {
      throw new SameSeedForbiddenError(forbiddenSeed);
    }

    const targetTier: HardwareTierId =
      options?.tier ?? offer?.downgradedTier ?? entry.record.tier;

    const downgradedWorkspace = applySeedToWorkspace(
      applyHardwareTierToWorkspace(entry.workspaceSnapshot, targetTier),
      replacementSeed,
    );

    const retryResult = this.submitWorkspace({
      workspace: downgradedWorkspace,
      targetQueue: options?.targetQueue ?? entry.lane,
      seedOverride: replacementSeed,
      userApproved: true,
    });
    if (retryResult.accepted) {
      this.recoveryOffers.delete(jobId);
    }
    return retryResult;
  }

  async cancelJob(jobId: string): Promise<QueueJobRecord | null> {
    const normalIdx = this.normalQueue.findIndex((e) => e.record.jobId === jobId);
    if (normalIdx >= 0) {
      const [removed] = this.normalQueue.splice(normalIdx, 1);
      if (removed) {
        this.updateJobRecord(removed, {
          status: 'cancelled',
          finishedAt: new Date(this.now()).toISOString(),
        });
        return removed.record;
      }
    }

    const idleIdx = this.idleQueue.findIndex((e) => e.record.jobId === jobId);
    if (idleIdx >= 0) {
      const [removed] = this.idleQueue.splice(idleIdx, 1);
      if (removed) {
        this.updateJobRecord(removed, {
          status: 'cancelled',
          finishedAt: new Date(this.now()).toISOString(),
        });
        return removed.record;
      }
    }

    if (this.activeRun?.entry.record.jobId === jobId && !this.activeRun.deadlockOwned) {
      await this.comfyClient.interrupt().catch(() => {});
      this.activeRun.finish('cancelled');
      return this.jobsById.get(jobId)?.record ?? null;
    }

    return this.jobsById.get(jobId)?.record ?? null;
  }

  /**
   * Manually or automatically runs `POST /free` (`{"unload_models": true, "free_memory": true}`).
   * Never cold-starts a stopped ComfyUI backend!
   */
  async purgeNow(reason: VramPurgeReason = 'manual'): Promise<VramPurgedEventPayload> {
    this.clearAutoPurgeTimer();
    const state = this.processManager.state;
    const timestamp = new Date(this.now()).toISOString();

    if (state === 'cold_stopped' || state === 'error') {
      this.modelsPotentiallyLoaded = false;
      const skippedPayload: VramPurgedEventPayload = {
        reason,
        timestamp,
        purgeCount: this.purgeCount,
        skippedColdBackend: true,
      };
      return skippedPayload;
    }

    await this.comfyClient.freeMemory({ unloadModels: true, freeMemory: true });
    this.modelsPotentiallyLoaded = false;
    this.purgeCount += 1;

    const payload: VramPurgedEventPayload = {
      reason,
      timestamp,
      purgeCount: this.purgeCount,
      skippedColdBackend: false,
    };
    this.onVramPurged?.(payload);
    return payload;
  }

  updateIdlePolicy(patch: IdleQueuePolicyPatch): IdleQueuePolicyState {
    if (typeof patch.systemIdleThresholdMs === 'number' && Number.isFinite(patch.systemIdleThresholdMs)) {
      this.systemIdleThresholdMs = Math.max(1_000, Math.trunc(patch.systemIdleThresholdMs));
    }
    if (typeof patch.pauseOnUserReturn === 'boolean') {
      this.pauseOnUserReturn = patch.pauseOnUserReturn;
    }
    if (typeof patch.autoIdleDetectionEnabled === 'boolean') {
      this.autoIdleDetectionEnabled = patch.autoIdleDetectionEnabled;
      if (!this.autoIdleDetectionEnabled) {
        this.autoIdleActive = false;
      }
    }
    if (typeof patch.awayModeEnabled === 'boolean') {
      const prevAway = this.awayModeEnabled;
      this.awayModeEnabled = patch.awayModeEnabled;
      if (this.awayModeEnabled) {
        this.pausedByReturn = false;
        this.pendingImmediatePurgeOnReturn = false;
        void this.processManager.syncPriorityPolicy(true);
      } else if (prevAway && this.pauseOnUserReturn) {
        this.handleReturnWhileIdleQueueActive();
      }
    }

    this.ensureIdlePollTimer();
    const snapshot = this.getIdlePolicyState();
    this.onIdleStateChanged?.(snapshot);

    if (this.isIdleQueueRunnable()) {
      this.clearAutoPurgeTimer();
      void this.pump();
    }
    return snapshot;
  }

  /**
   * Signals that the user has returned to the computer ("回座暂停后续闲时单"):
   * - Current running idle job completes safely without abrupt kill
   * - Triggers immediate Auto-Purge (`POST /free`) right after it finishes
   * - Pauses pulling subsequent `idleQueue` jobs until user re-enables away mode or clears return pause
   */
  reportUserReturn(): IdleQueuePolicyState {
    this.awayModeEnabled = false;
    this.autoIdleActive = false;
    this.lastObservedSystemIdleMs = 0;

    if (this.pauseOnUserReturn) {
      this.handleReturnWhileIdleQueueActive();
    }

    const snapshot = this.getIdlePolicyState();
    this.onIdleStateChanged?.(snapshot);
    return snapshot;
  }

  async evaluateSystemIdleTick(): Promise<IdleQueuePolicyState> {
    if (this.disposed || !this.autoIdleDetectionEnabled) {
      return this.getIdlePolicyState();
    }
    const idleMs = Math.max(0, await this.getSystemIdleMs());
    this.lastObservedSystemIdleMs = idleMs;

    if (idleMs >= this.systemIdleThresholdMs) {
      if (!this.autoIdleActive && !this.pausedByReturn) {
        this.autoIdleActive = true;
        void this.processManager.syncPriorityPolicy(true);
        this.onIdleStateChanged?.(this.getIdlePolicyState());
        void this.pump();
      }
    } else if (this.autoIdleActive) {
      // User interacted with mouse/keyboard after having entered system-idle mode
      this.reportUserReturn();
    }

    return this.getIdlePolicyState();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearAutoPurgeTimer();
    this.stopIdlePollTimer();
    this.unsubscribeStepOutput();
    this.unsubscribeUnexpectedExit();
    if (this.activeRun) {
      this.activeRun.wsSession?.close();
      this.activeRun.finish('cancelled');
    }
  }

  private handleReturnWhileIdleQueueActive(): void {
    this.pausedByReturn = true;
    if (this.activeRun && this.activeRun.entry.lane === 'idle' && !this.activeRun.settled) {
      this.pendingImmediatePurgeOnReturn = true;
    } else if (!this.activeRun && this.modelsPotentiallyLoaded) {
      void this.purgeNow('idle_queue_paused_on_return');
    }
  }

  private isIdleQueueRunnable(): boolean {
    if (this.pausedByReturn) return false;
    return this.awayModeEnabled || this.autoIdleActive;
  }

  private ensureIdlePollTimer(): void {
    const shouldPoll =
      !this.disposed &&
      this.autoIdleDetectionEnabled &&
      (this.idleQueue.length > 0 || this.autoIdleActive);

    if (shouldPoll && !this.idlePollTimer) {
      this.idlePollTimer = setInterval(() => {
        void this.evaluateSystemIdleTick();
      }, this.idlePollIntervalMs);
    } else if (!shouldPoll && this.idlePollTimer) {
      this.stopIdlePollTimer();
    }
  }

  private stopIdlePollTimer(): void {
    if (this.idlePollTimer) {
      clearInterval(this.idlePollTimer);
      this.idlePollTimer = null;
    }
  }

  private clearAutoPurgeTimer(): void {
    if (this.autoPurgeTimer) {
      clearTimeout(this.autoPurgeTimer);
      this.autoPurgeTimer = null;
    }
  }

  private scheduleAutoPurgeIfIdle(): void {
    this.clearAutoPurgeTimer();
    if (this.disposed || this.activeRun) return;
    if (this.normalQueue.length > 0) return;
    if (this.idleQueue.length > 0 && this.isIdleQueueRunnable()) return;

    if (this.pendingImmediatePurgeOnReturn) {
      this.pendingImmediatePurgeOnReturn = false;
      void this.purgeNow('idle_queue_paused_on_return');
      return;
    }

    if (!this.modelsPotentiallyLoaded || this.processManager.state !== 'ready_idle') {
      return;
    }

    const delayMs = Math.max(0, this.settings.autoPurgeIdleMs);
    if (delayMs === 0) {
      void this.purgeNow('idle_timeout');
      return;
    }

    this.autoPurgeTimer = setTimeout(() => {
      this.autoPurgeTimer = null;
      if (this.disposed || this.activeRun || this.normalQueue.length > 0) return;
      if (this.idleQueue.length > 0 && this.isIdleQueueRunnable()) return;
      if (this.modelsPotentiallyLoaded && this.processManager.state === 'ready_idle') {
        void this.purgeNow('idle_timeout');
      }
    }, delayMs);
  }

  private dequeueNextRunnable(): InternalJobEntry | null {
    if (this.normalQueue.length > 0) {
      return this.normalQueue.shift() ?? null;
    }
    if (this.idleQueue.length > 0 && this.isIdleQueueRunnable()) {
      const nextIdle = this.idleQueue.shift() ?? null;
      this.ensureIdlePollTimer();
      return nextIdle;
    }
    return null;
  }

  private async pump(): Promise<void> {
    if (this.disposed || this.pumpInFlight || this.activeRun) return;
    this.pumpInFlight = true;
    try {
      while (!this.disposed && !this.activeRun) {
        if (this.deadlockRecoveryBarrier) {
          await this.deadlockRecoveryBarrier;
          if (this.disposed) return;
        }

        const nextEntry = this.dequeueNextRunnable();
        if (!nextEntry) {
          this.scheduleAutoPurgeIfIdle();
          return;
        }

        this.clearAutoPurgeTimer();
        await this.executeSingleJob(nextEntry);
      }
    } finally {
      this.pumpInFlight = false;
    }
  }

  private async executeSingleJob(entry: InternalJobEntry): Promise<void> {
    const clientId = `dsh_cs_${randomUUID()}`;
    const promptId = randomUUID();
    const collectedImages: ComfyOutputImageRef[] = [];

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const runControl: ActiveRunControl = {
      entry,
      clientId,
      wsSession: null,
      lastStepTimestampMs: this.now(),
      deadlockOwned: false,
      settled: false,
      finish: (outcome, errorMsg) => {
        if (runControl.settled) return;
        runControl.settled = true;
        runControl.wsSession?.close();
        runControl.wsSession = null;

        if (outcome !== 'deadlock') {
          this.watchdog.stopMonitoring(entry.record.jobId);
          this.processManager.markIdle();
        }

        const finishedAt = new Date(this.now()).toISOString();
        if (outcome === 'succeeded') {
          const urls = collectedImages.map((img) => this.mediaUrlBuilder(img));
          this.updateJobRecord(entry, {
            status: 'succeeded',
            progressStep: entry.record.totalSteps,
            outputImageUrls: urls.length > 0 ? urls : entry.record.outputImageUrls,
            finishedAt,
          });
        } else if (outcome === 'failed') {
          this.updateJobRecord(entry, {
            status: 'failed',
            finishedAt,
            errorMessage: errorMsg ?? '任务执行失败',
          });
        } else if (outcome === 'cancelled') {
          this.updateJobRecord(entry, {
            status: 'cancelled',
            finishedAt,
          });
        }

        if (this.activeRun === runControl) {
          this.activeRun = null;
        }
        resolveDone();
      },
    };

    this.activeRun = runControl;
    this.updateJobRecord(entry, {
      promptId,
      status: 'submitting',
    });

    try {
      // On-demand cold start (0 VRAM/RAM used prior to this point)
      await this.processManager.ensureReady();
      if (entry.lane === 'idle' || this.settings.belowNormalPriority) {
        await this.processManager.syncPriorityPolicy(
          entry.lane === 'idle' ? true : this.settings.belowNormalPriority,
        );
      }

      if (runControl.settled || this.disposed) {
        return;
      }

      const handleWsEvent = (ev: ComfyWsMessageEvent): void => {
        if (runControl.settled || runControl.deadlockOwned) return;

        switch (ev.kind) {
          case 'execution_start': {
            if (ev.promptId === promptId) {
              runControl.lastStepTimestampMs = this.now();
              this.watchdog.recordHeartbeat({ source: 'ws_execution_start' });
            }
            break;
          }
          case 'executing': {
            if (ev.promptId && ev.promptId !== promptId) break;
            if (ev.nodeId !== null) {
              this.watchdog.recordHeartbeat({ source: 'ws_executing', nodeId: ev.nodeId });
            } else if (ev.promptId === promptId) {
              // ComfyUI signals end of prompt graph execution via executing: { node: null }
              void this.finalizeSuccessWithHistoryFallback(entry, promptId, collectedImages, runControl);
            }
            break;
          }
          case 'progress': {
            if (ev.promptId && ev.promptId !== promptId) break;
            const nowMs = this.now();
            const elapsedSec = Math.max(0.001, (nowMs - runControl.lastStepTimestampMs) / 1_000);
            runControl.lastStepTimestampMs = nowMs;
            const secPerIter = Number(elapsedSec.toFixed(2));
            this.watchdog.recordHeartbeat({
              source: 'ws_progress',
              nodeId: ev.nodeId,
              step: ev.value,
              totalSteps: ev.max,
              secPerIter,
            });
            this.updateJobRecord(entry, {
              progressStep: ev.value,
              totalSteps: ev.max,
              secPerIter,
            });
            break;
          }
          case 'preview_binary': {
            this.watchdog.recordHeartbeat({ source: 'ws_preview_binary' });
            this.updateJobRecord(
              entry,
              {
                previewDataUrl: ev.preview.dataUrl,
              },
              false,
            );
            this.onPreviewFrame?.({
              jobId: entry.record.jobId,
              promptId,
              step: entry.record.progressStep,
              totalSteps: entry.record.totalSteps,
              previewDataUrl: ev.preview.dataUrl,
            });
            break;
          }
          case 'executed': {
            if (ev.promptId && ev.promptId !== promptId) break;
            this.watchdog.recordHeartbeat({ source: 'ws_executed', nodeId: ev.nodeId });
            for (const img of ev.images) {
              if (!collectedImages.some((existing) => existing.filename === img.filename)) {
                collectedImages.push(img);
              }
            }
            break;
          }
          case 'execution_success': {
            if (ev.promptId === promptId) {
              void this.finalizeSuccessWithHistoryFallback(entry, promptId, collectedImages, runControl);
            }
            break;
          }
          case 'execution_error': {
            if (ev.promptId && ev.promptId !== promptId) break;
            runControl.finish('failed', ev.exceptionMessage);
            break;
          }
          case 'execution_interrupted': {
            if (ev.promptId && ev.promptId !== promptId) break;
            runControl.finish('cancelled');
            break;
          }
          case 'status':
          case 'unknown_json':
            break;
        }
      };

      // Open WS BEFORE POST /prompt so fast nodes never miss initial executing/progress frames
      const wsSession = await this.comfyClient.connectWs({
        clientId,
        onEvent: handleWsEvent,
        onClose: () => {
          if (!runControl.settled && !runControl.deadlockOwned) {
            runControl.finish('failed', 'ComfyUI WebSocket 连接在任务运行期间意外断开');
          }
        },
      });
      runControl.wsSession = wsSession;

      this.processManager.markExecuting();
      this.watchdog.startMonitoring({
        jobId: entry.record.jobId,
        workspaceId: entry.record.workspaceId,
        arch: entry.record.arch,
        tier: entry.record.tier,
        seed: entry.record.seed,
      });

      this.modelsPotentiallyLoaded = true;
      await this.comfyClient.submitPrompt({
        prompt: entry.comfyPrompt,
        clientId,
        promptId,
      });

      if (!runControl.settled && !runControl.deadlockOwned) {
        this.watchdog.recordHeartbeat({ source: 'job_submitted' });
        this.updateJobRecord(entry, {
          status: 'running',
          startedAt: new Date(this.now()).toISOString(),
        });
      }

      await donePromise;
    } catch (err) {
      if (!runControl.deadlockOwned) {
        runControl.finish(
          'failed',
          err instanceof Error ? err.message : '提交或执行 ComfyUI 任务失败',
        );
      } else {
        await donePromise;
      }
    }
  }

  private async finalizeSuccessWithHistoryFallback(
    entry: InternalJobEntry,
    promptId: string,
    collectedImages: ComfyOutputImageRef[],
    runControl: ActiveRunControl,
  ): Promise<void> {
    if (runControl.settled || runControl.deadlockOwned) return;
    if (collectedImages.length === 0) {
      const history = await this.comfyClient.getHistory(promptId).catch(() => null);
      if (history) {
        for (const outVal of Object.values(history.outputs)) {
          for (const img of outVal.images ?? []) {
            if (!collectedImages.some((existing) => existing.filename === img.filename)) {
              collectedImages.push(img);
            }
          }
        }
      }
    }
    runControl.finish('succeeded');
  }

  private updateJobRecord(
    entry: InternalJobEntry,
    patch: Partial<QueueJobRecord>,
    emitEvent = true,
  ): void {
    entry.record = {
      ...entry.record,
      ...patch,
    };
    if (emitEvent) {
      this.onJobUpdated?.(entry.record);
    }
  }
}
