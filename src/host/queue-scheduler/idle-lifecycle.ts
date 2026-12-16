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
import { type VramPurgeReason, type VramPurgedEventPayload, type PurgeAuditSnapshot, type IdleQueuePolicyState, type IdleQueuePolicyPatch, type QueueJobLifecycleListener, type PreparedSubmission, type InternalJobEntry } from "./contracts.js";
import { QueueSchedulerSketch } from './sketch-lifecycle.js';
import type { SketchReleaseTicket } from './live-sketch-slot.js';

export abstract class QueueSchedulerIdle extends QueueSchedulerSketch {
  // Manual release keeps its ordinary-job generation guard. Only D18 must wait here.
  private readonly activeManualPurges = new Set<Promise<VramPurgedEventPayload>>();
  override getQueueDepth(): number {
    const activeNormal =
      this.activeRun && this.activeRun.entry.lane === 'normal' && !this.activeRun.settled ? 1 : 0;
    return this.normalQueue.length + activeNormal;
  }

  override getIdleQueueDepth(): number {
    const activeIdle =
      this.activeRun && this.activeRun.entry.lane === 'idle' && !this.activeRun.settled ? 1 : 0;
    return this.idleQueue.length + activeIdle;
  }

  override getJobsSnapshot(): QueueJobRecord[] {
    return [...this.jobsById.values()].reverse().filter((e) => !e.ephemeralSketch).map((e) => e.record);
  }

  override getJob(jobId: string): QueueJobRecord | undefined {
    return this.jobsById.get(jobId)?.record;
  }

  override getJobWorkspaceSnapshot(jobId: string): ScratchWorkspaceAst | undefined {
    return this.jobsById.get(jobId)?.workspaceSnapshot;
  }

  override getRecoveryOffersSnapshot(): DeadlockRecoveryOffer[] {
    return [...this.recoveryOffers.values()];
  }

  override getRecoveryOffer(jobId: string): DeadlockRecoveryOffer | undefined {
    return this.recoveryOffers.get(jobId);
  }

  override getPurgeCount(): number {
    return this.purgeCount;
  }

  override getPurgeAuditSnapshot(): PurgeAuditSnapshot {
    return {
      purgeCount: this.purgeCount,
      manualPurgeCount: this.manualPurgeCount,
      autoPurgeCount: this.autoPurgeCount,
      lastPurgeReason: this.lastPurgeReason,
      lastPurgeAt: this.lastPurgeAt,
      lastPurgeReclaimedVramBytes: this.lastPurgeReclaimedVramBytes,
    };
  }

  override getIdlePolicyState(): IdleQueuePolicyState {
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

  override isModelsPotentiallyLoaded(): boolean {
    return this.modelsPotentiallyLoaded;
  }

  override getLastPurgeError(): string | null {
    return this.lastPurgeError;
  }

  override addJobLifecycleListener(listener: QueueJobLifecycleListener): () => void {
    this.jobLifecycleListeners.add(listener);
    return () => {
      this.jobLifecycleListeners.delete(listener);
    };
  }

  override isSeedForbidden(workspaceId: string, seed: number): boolean {
    return this.watchdog.isSeedForbidden(workspaceId, seed);
  }

  override getForbiddenSeeds(workspaceId?: string): readonly number[] {
    return this.watchdog.getForbiddenSeeds(workspaceId);
  }


  /**
   * T016 §12.1: Releases any warm mid-batch Auto-Purge deferral and ensures R2-16 shared
   * idempotent `POST /free` Auto-Purge runs when the queue is idle and models may be loaded.
   */
  override async releaseDeferredAutoPurge(options?: {
    readonly immediate?: boolean;
    readonly reason?: VramPurgeReason;
  }): Promise<VramPurgedEventPayload | null> {
    this.lastCompletedJobDeferredAutoPurge = false;
    if (
      this.disposed ||
      this.activeRun ||
      this.normalQueue.length > 0 ||
      (this.idleQueue.length > 0 && this.isIdleQueueRunnable())
    ) {
      return null;
    }
    if (!this.modelsPotentiallyLoaded || this.processManager.state !== 'ready_idle') {
      return null;
    }
    if (options?.immediate === true) {
      try {
        return await this.purgeNow(options.reason ?? 'idle_timeout');
      } catch (err) {
        const errorObj = err instanceof Error ? err : new Error(String(err));
        this.lastPurgeError = errorObj.message;
        this.onBackgroundPurgeError?.(options.reason ?? 'idle_timeout', errorObj);
        return null;
      }
    }
    this.scheduleAutoPurgeIfIdle();
    return null;
  }


  /**
   * Manually or automatically runs `POST /free` (`{"unload_models": true, "free_memory": true}`).
   * Never cold-starts a stopped ComfyUI backend!
   * R1-19: Binds `modelLoadGeneration` before awaiting `/free` so a late purge response NEVER
   * clears `modelsPotentiallyLoaded` for a newer job that started in the meantime.
   * R2-16: Registers a shared `activeAutoPurgePromise` SYNCHRONOUSLY BEFORE the first `await` so
   * overlapping return-from-away and idle-timeout purges coalesce into a single `/free` operation
   * and `pump()` waits until completion before dispatching any newly enqueued job.
   */
  override purgeNow(reason: VramPurgeReason = 'manual'): Promise<VramPurgedEventPayload> {
    if (reason === 'manual' && !this.disposed && !this.activeRun && !this.retireQueueEntry &&
        !this.hasSketchBackendWork() && this.activeManualPurges.size === 0 && !this.activeAutoPurgePromise &&
        !this.deadlockRecoveryBarrier && !this.uncertainBackendBarrier) {
      const ticket = this.takeSketchPurge('manual_retry');
      if (ticket) return this.purgeWithFence(reason, ticket);
    }
    return this.purgeWithFence(reason);
  }

  private purgeWithFence(reason: VramPurgeReason, sketchTicket?: SketchReleaseTicket): Promise<VramPurgedEventPayload> {
    this.clearAutoPurgeTimer();
    if (sketchTicket) this.lastCompletedJobDeferredAutoPurge = false;
    const isAutoPurge = reason !== 'manual';

    // R2-16: Coalesce overlapping return-from-away / idle auto-purge triggers BEFORE any `await`!
    if (isAutoPurge && this.activeAutoPurgePromise) {
      return this.activeAutoPurgePromise;
    }

    const observedGeneration = this.modelLoadGeneration;
    const state = this.processManager.state;
    const timestamp = new Date(this.now()).toISOString();

    const buildSkippedPayload = (): VramPurgedEventPayload => ({
      reason,
      timestamp,
      purgeCount: this.purgeCount,
      manualPurgeCount: this.manualPurgeCount,
      autoPurgeCount: this.autoPurgeCount,
      skippedColdBackend: true,
      vramFreeBeforeBytes: null,
      vramFreeAfterBytes: null,
      vramTotalBytes: null,
      reclaimedVramBytes: 0,
      pagefileFreeBeforeBytes: null,
      pagefileFreeAfterBytes: null,
      reclaimedPagefileBytes: 0,
    });

    const isAutoPurgeBlockedByWork = (): boolean =>
      this.disposed ||
      Boolean(this.activeRun) ||
      this.modelLoadGeneration !== observedGeneration ||
      (sketchTicket
        ? Boolean(this.retireQueueEntry || this.deadlockRecoveryBarrier || this.uncertainBackendBarrier)
        : this.hasSketchBackendWork() || this.sketchSlot.hasDeferredModels ||
          (isAutoPurge && (this.normalQueue.length > 0 ||
            (this.idleQueue.length > 0 && this.isIdleQueueRunnable()))));

    const skipped = (confirmedCold = false): VramPurgedEventPayload => {
      if (sketchTicket) this.settleSketchPurge(sketchTicket, confirmedCold);
      return buildSkippedPayload();
    };

    if (state === 'cold_stopped' || state === 'error') {
      if (this.modelLoadGeneration === observedGeneration && !this.activeRun) {
        this.modelsPotentiallyLoaded = false;
      }
      this.lastPurgeError = null;
      return Promise.resolve(skipped(state === 'cold_stopped' && !isAutoPurgeBlockedByWork()));
    }

    if (isAutoPurgeBlockedByWork()) {
      return Promise.resolve(skipped());
    }

    const executePurge = async (): Promise<VramPurgedEventPayload> => {
      if (!isAutoPurge && this.activeAutoPurgePromise) {
        await this.activeAutoPurgePromise.catch(() => {});
        if (this.disposed || Boolean(this.activeRun)) return skipped();
      }

      const readStatsSafe = async () => {
        if (typeof this.comfyClient.getSystemStats !== 'function') return null;
        try {
          return await this.comfyClient.getSystemStats();
        } catch {
          return null;
        }
      };

      const beforeStats = await readStatsSafe();

      // This is the shared purge, not an independent /free. Verify the local backend queue too.
      if (sketchTicket && !await this.sketchBackendIsQuiescent()) return skipped();
      // R2-16: Re-check active job, queue, and generation RIGHT BEFORE issuing POST /free!
      if (isAutoPurgeBlockedByWork() || (sketchTicket && this.processManager.state !== 'ready_idle')) return skipped();

      await this.comfyClient.freeMemory({ unloadModels: true, freeMemory: true });
      let afterStats = await readStatsSafe();
      if (this.settings.simulatorMode === 'disabled' && beforeStats) {
        const beforeFree = beforeStats.devices?.[0]?.vram_free;
        for (let i = 0; i < 5; i += 1) {
          const currentFree = afterStats?.devices?.[0]?.vram_free;
          if (
            typeof beforeFree === 'number' &&
            typeof currentFree === 'number' &&
            currentFree - beforeFree >= 64 * 1024 * 1024
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 180));
          afterStats = await readStatsSafe();
        }
      }

      if (this.modelLoadGeneration === observedGeneration && !this.activeRun) {
        this.modelsPotentiallyLoaded = false;
      }
      this.lastPurgeError = null;
      this.purgeCount += 1;
      if (reason === 'manual') {
        this.manualPurgeCount += 1;
      } else {
        this.autoPurgeCount += 1;
      }
      this.lastPurgeReason = reason;
      this.lastPurgeAt = timestamp;

      const beforeDev = beforeStats?.devices?.[0];
      const afterDev = afterStats?.devices?.[0];
      const vramFreeBeforeBytes =
        typeof beforeDev?.vram_free === 'number' ? beforeDev.vram_free : null;
      const vramFreeAfterBytes =
        typeof afterDev?.vram_free === 'number' ? afterDev.vram_free : null;
      const vramTotalBytes =
        typeof afterDev?.vram_total === 'number'
          ? afterDev.vram_total
          : typeof beforeDev?.vram_total === 'number'
            ? beforeDev.vram_total
            : null;
      const reclaimedVramBytes =
        vramFreeBeforeBytes !== null && vramFreeAfterBytes !== null
          ? Math.max(0, vramFreeAfterBytes - vramFreeBeforeBytes)
          : null;

      const pagefileFreeBeforeBytes =
        typeof beforeStats?.system?.pagefile_free === 'number'
          ? beforeStats.system.pagefile_free
          : null;
      const pagefileFreeAfterBytes =
        typeof afterStats?.system?.pagefile_free === 'number'
          ? afterStats.system.pagefile_free
          : null;
      const reclaimedPagefileBytes =
        pagefileFreeBeforeBytes !== null && pagefileFreeAfterBytes !== null
          ? Math.max(0, pagefileFreeAfterBytes - pagefileFreeBeforeBytes)
          : null;

      this.lastPurgeReclaimedVramBytes = reclaimedVramBytes;

      const payload: VramPurgedEventPayload = {
        reason,
        timestamp,
        purgeCount: this.purgeCount,
        manualPurgeCount: this.manualPurgeCount,
        autoPurgeCount: this.autoPurgeCount,
        skippedColdBackend: false,
        vramFreeBeforeBytes,
        vramFreeAfterBytes,
        vramTotalBytes,
        reclaimedVramBytes,
        pagefileFreeBeforeBytes,
        pagefileFreeAfterBytes,
        reclaimedPagefileBytes,
      };
      if (sketchTicket) this.settleSketchPurge(sketchTicket, true);
      this.onVramPurged?.(payload);
      return payload;
    };

    let opPromise!: Promise<VramPurgedEventPayload>;
    opPromise = Promise.resolve().then(executePurge).catch((error: unknown) => {
      if (sketchTicket) this.settleSketchPurge(sketchTicket, false);
      throw error;
    }).finally(() => {
      if (this.activeAutoPurgePromise === opPromise) this.activeAutoPurgePromise = null;
      if (this.activeManualPurges.delete(opPromise) && this.activeManualPurges.size === 0 &&
          (sketchTicket || this.sketchSlot.pendingCount || this.sketchSlot.hasDeferredModels)) {
        void this.pump();
      }
    });
    // Keep the existing auto fence and register manual work before D18 can reserve.
    if (isAutoPurge) this.activeAutoPurgePromise = opPromise;
    else this.activeManualPurges.add(opPromise);
    return opPromise;
  }


  /**
   * R1-19: Background Auto-Purge boundary — catches & records rejections so timers/callbacks
   * NEVER leak `unhandledRejection`, while preserving `modelsPotentiallyLoaded = true`.
   */
  protected override runBackgroundPurge(reason: VramPurgeReason): void {
    void this.purgeNow(reason).catch((err) => {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      this.lastPurgeError = errorObj.message;
      this.onBackgroundPurgeError?.(reason, errorObj);
    });
  }

  override updateIdlePolicy(patch: IdleQueuePolicyPatch): IdleQueuePolicyState {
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
        void this.processManager.syncPriorityPolicy(true).catch(() => {});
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
  override reportUserReturn(): IdleQueuePolicyState {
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

  override async evaluateSystemIdleTick(): Promise<IdleQueuePolicyState> {
    if (this.disposed || !this.autoIdleDetectionEnabled) {
      return this.getIdlePolicyState();
    }
    const idleMs = Math.max(0, await this.getSystemIdleMs());
    this.lastObservedSystemIdleMs = idleMs;

    if (idleMs >= this.systemIdleThresholdMs) {
      if (!this.autoIdleActive && !this.pausedByReturn) {
        this.autoIdleActive = true;
        void this.processManager.syncPriorityPolicy(true).catch(() => {});
        this.onIdleStateChanged?.(this.getIdlePolicyState());
        void this.pump();
      }
    } else if (this.autoIdleActive) {
      // User interacted with mouse/keyboard after having entered system-idle mode
      this.reportUserReturn();
    }

    return this.getIdlePolicyState();
  }

  override async dispose(): Promise<void> {
    this.disposed = true;
    const sketchRetired = this.stopSketchLifecycle();
    this.clearAutoPurgeTimer();
    this.stopIdlePollTimer();
    this.unsubscribeStepOutput();
    this.unsubscribeUnexpectedExit();
    this.unsubscribeBackendState();
    this.clearUncertainBackendBarrier();
    const releaseDeadlock = this.resolveDeadlockBarrier;
    this.resolveDeadlockBarrier = null;
    this.deadlockRecoveryBarrier = null;
    releaseDeadlock?.();
    this.lastCompletedJobDeferredAutoPurge = false;
    this.jobLifecycleListeners.clear();
    if (this.activeRun) {
      this.activeRun.wsSession?.close();
      this.activeRun.finish('cancelled');
    }
    if (this.activePinWorkPromise) {
      await this.activePinWorkPromise.catch(() => {});
    }
    await sketchRetired.catch(() => {});
  }

  protected override handleReturnWhileIdleQueueActive(): void {
    this.pausedByReturn = true;
    this.lastCompletedJobDeferredAutoPurge = false;
    if (this.hasSketchBackendWork() || this.sketchSlot.hasDeferredModels) {
      this.pendingImmediatePurgeOnReturn = true;
      void this.pump();
      return;
    }
    if (this.activeRun && this.activeRun.entry.lane === 'idle' && !this.activeRun.settled) {
      this.pendingImmediatePurgeOnReturn = true;
    } else if (!this.activeRun && this.modelsPotentiallyLoaded) {
      this.runBackgroundPurge('idle_queue_paused_on_return');
    }
  }

  override get pausedIdleDepth() {
    return this.isIdleQueueRunnable() ? 0 : this.idleQueue.length;
  }

  protected override idleSnapshot(entry: InternalJobEntry) {
    // Persist no executable graph. Recompile and remeasure before accepting a restored job.
    return {
      jobId: entry.record.jobId, seed: entry.record.seed,
      workspace: entry.originalWorkspace ?? entry.workspaceSnapshot,
      fingerprints: [
        ...Object.values(entry.boundMeasuredMasks ?? {}).flatMap(m => [m.fingerprint, m.imageFingerprint ?? '']),
        ...Object.values(entry.boundMeasuredInputImages ?? {}).map(m => m.fingerprint),
      ],
    };
  }

  override async parkIdleQueue(stateDir: string, waitingSweepJobId?: string) {
    if (!this.pausedIdleDepth) return;
    this.stopIdlePollTimer();
    this.parkingIdle = true;
    try {
      const jobs = this.idleQueue.map(entry => this.idleSnapshot(entry));
      const data = JSON.stringify({schemaVersion:1, jobs});
      if (Buffer.byteLength(data) > 64 * 1024 * 1024) throw Error('闲时队列快照超过 64 MiB');
      await writeFileAtomicallyWithinRealRoot({rootDir:stateDir,
        targetPath:path.join(stateDir,'paused-idle-queue.json'), data});
      for (const entry of this.idleQueue.splice(0)) {
        this.jobsById.delete(entry.record.jobId);
        // Release a sweep waiting on this cell without dispatching it.
        if (entry.record.jobId === waitingSweepJobId) this.notifyJobUpdated({...entry.record, status:'cancelled'});
      }
    } finally {
      this.parkingIdle = false;
      this.ensureIdlePollTimer();
    }
  }

  override async restoreIdleQueue(stateDir: string) {
    const file = path.join(stateDir,'paused-idle-queue.json');
    const saved = await readFileWithinRealRoot(stateDir,file,{maxBytes:64*1024*1024});
    if (!saved) return;
    let batch: PreparedSubmission[];
    try {
      batch = this.prepareIdleRestore(saved.bytes.toString());
    } catch (error) {
      // Never silently discard a changed input or let a damaged snapshot block every launch.
      const backup = path.join(stateDir, 'paused-idle-queue.' + randomUUID() + '.rejected.json');
      await rename(file, backup);
      console.warn('闲时队列未执行，原始快照已保留至 ' + backup, error);
      return;
    }
    // The standalone instance lock is held throughout restoration.
    await unlink(file);
    this.publishPrepared(batch);
  }

  protected override prepareIdleRestore(data: string) {
    const snapshot = JSON.parse(data);
    if (snapshot?.schemaVersion !== 1 || !Array.isArray(snapshot.jobs)) throw Error('闲时队列快照损坏');
    const ids = new Set<string>();
    const batch: PreparedSubmission[] = [];
    for (const job of snapshot.jobs) {
      if (typeof job?.jobId !== 'string' || !/^job_[0-9a-f-]{36}$/.test(job.jobId) ||
          ids.has(job.jobId) || !Number.isSafeInteger(job.seed)) throw Error('闲时任务记录无效');
      ids.add(job.jobId);
      const prepared = this.prepareSubmission({workspace:job.workspace, seedOverride:job.seed,
        targetQueue:'idle', userApproved:true, requireHostMaskMeasurement:true});
      if (!('entry' in prepared) ||
          JSON.stringify(this.idleSnapshot(prepared.entry).fingerprints) !== JSON.stringify(job.fingerprints)) {
        throw Error('闲时任务输入或硬件条件已变化，请核对后重新提交');
      }
      prepared.entry.record = {...prepared.entry.record,jobId:job.jobId};
      batch.push(prepared);
    }
    return batch;
  }

  protected override isIdleQueueRunnable(): boolean {
    if (this.parkingIdle) return false;
    if (this.pausedByReturn) return false;
    return this.awayModeEnabled || this.autoIdleActive;
  }

  protected override ensureIdlePollTimer(): void {
    const shouldPoll =
      !this.disposed &&
      this.autoIdleDetectionEnabled &&
      (this.idleQueue.length > 0 || this.autoIdleActive);

    if (shouldPoll && !this.idlePollTimer) {
      this.idlePollTimer = setInterval(() => {
        void this.evaluateSystemIdleTick().catch(() => {});
      }, this.idlePollIntervalMs);
    } else if (!shouldPoll && this.idlePollTimer) {
      this.stopIdlePollTimer();
    }
  }

  protected override stopIdlePollTimer(): void {
    if (this.idlePollTimer) {
      clearInterval(this.idlePollTimer);
      this.idlePollTimer = null;
    }
  }

  protected override clearAutoPurgeTimer(): void {
    if (this.autoPurgeTimer) {
      clearTimeout(this.autoPurgeTimer);
      this.autoPurgeTimer = null;
    }
  }

  protected override scheduleAutoPurgeIfIdle(): void {
    this.clearAutoPurgeTimer();
    if (this.disposed || this.activeRun || this.hasSketchBackendWork() || this.sketchSlot.hasDeferredModels) return;
    if (this.normalQueue.length > 0) return;
    if (this.idleQueue.length > 0 && this.isIdleQueueRunnable()) return;

    if (this.pendingImmediatePurgeOnReturn) {
      this.pendingImmediatePurgeOnReturn = false;
      this.lastCompletedJobDeferredAutoPurge = false;
      this.runBackgroundPurge('idle_queue_paused_on_return');
      return;
    }

    if (this.lastCompletedJobDeferredAutoPurge) {
      return;
    }

    if (!this.modelsPotentiallyLoaded || this.processManager.state !== 'ready_idle') {
      return;
    }

    const delayMs = Math.max(0, this.settings.autoPurgeIdleMs);
    if (delayMs === 0) {
      this.runBackgroundPurge('idle_timeout');
      return;
    }

    this.autoPurgeTimer = setTimeout(() => {
      this.autoPurgeTimer = null;
      if (this.disposed || this.activeRun || this.normalQueue.length > 0) return;
      if (this.idleQueue.length > 0 && this.isIdleQueueRunnable()) return;
      if (this.modelsPotentiallyLoaded && this.processManager.state === 'ready_idle') {
        this.runBackgroundPurge('idle_timeout');
      }
    }, delayMs);
  }


  /**
   * Re-arms any pending idle auto-purge timer after a hot settings update
   * (`autoPurgeIdleMs` changed via `POST /api/settings` or host volatile config).
   */
  override rescheduleAutoPurge(): void {
    this.scheduleAutoPurgeIfIdle();
  }

  protected override dequeueNextRunnable(): InternalJobEntry | null {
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

  protected override async pump(): Promise<void> {
    if (this.disposed || this.pumpInFlight || this.activeRun) return;
    this.pumpInFlight = true;
    try {
      while (!this.disposed && !this.activeRun) {
        while (
          this.deadlockRecoveryBarrier ||
          this.uncertainBackendBarrier ||
          this.activeAutoPurgePromise
        ) {
          if (this.deadlockRecoveryBarrier) {
            await this.deadlockRecoveryBarrier;
          }
          if (this.uncertainBackendBarrier) {
            await this.uncertainBackendBarrier;
          }
          if (this.activeAutoPurgePromise) {
            await this.activeAutoPurgePromise.catch(() => {});
          }
          if (this.disposed) return;
        }

        const normalHandover = this.normalQueue.length > 0 ||
          (this.idleQueue.length > 0 && this.isIdleQueueRunnable()) || this.pendingImmediatePurgeOnReturn;
        const confirmedCold = this.processManager.state === 'cold_stopped';
        if (this.sketchSlot.isReleaseBlocked && !confirmedCold) return;
        const manualPurgeBusy = this.activeManualPurges.size > 0;
        const sketchPurge = manualPurgeBusy ? null : this.takeSketchPurge(confirmedCold ? 'manual_retry' :
          normalHandover ? 'normal_transition' : 'idle');
        if (sketchPurge) {
          await this.purgeWithFence('idle_timeout', sketchPurge).catch(() => {});
          if (this.sketchSlot.isReleaseBlocked) return;
          this.pendingImmediatePurgeOnReturn = false;
          continue;
        }
        if (this.sketchSlot.isReleasing) return;
        const nextEntry = this.dequeueNextRunnable();
        if (!nextEntry) {
          const sketch = manualPurgeBusy ? null : this.runSketchIfReady();
          if (sketch) { await sketch; continue; }
          this.scheduleAutoPurgeIfIdle();
          return;
        }

        // R1-09: Re-verify normalized Seed before submitting to backend so pre-queued duplicates
        // scheduled prior to a deadlock NEVER re-run with a Watchdog-forbidden seed!
        const normalizedSeed = Math.trunc(nextEntry.record.seed);
        if (this.watchdog.isSeedForbidden(nextEntry.record.workspaceId, normalizedSeed)) {
          this.updateJobRecord(nextEntry, {
            status: 'failed',
            retryForbiddenSameSeed: true,
            finishedAt: new Date(this.now()).toISOString(),
            errorMessage: `出队前二次核验拦截（E_WATCHDOG_SAME_SEED_FORBIDDEN）：Seed (${normalizedSeed}) 已被 Watchdog 标记为静默死锁禁用种子，已自动终止以避免重复死锁。`,
          });
          continue;
        }

        this.clearAutoPurgeTimer();
        await this.executeSingleJob(nextEntry);
      }
    } finally {
      this.pumpInFlight = false;
      if (this.activeManualPurges.size === 0) this.armSketchWake();
    }
  }

  protected override notifyJobUpdated(record: QueueJobRecord): void {
    if (this.shouldRouteSketchJob(record)) return;
    this.onJobUpdated?.(record);
    for (const listener of this.jobLifecycleListeners) {
      try {
        listener.onJobUpdated?.(record);
      } catch {
        // isolate listener errors
      }
    }
  }

  protected override updateJobRecord(
    entry: InternalJobEntry,
    patch: Partial<QueueJobRecord>,
    emitEvent = true,
  ): void {
    entry.record = {
      ...entry.record,
      ...patch,
      ...(patch.status && ['succeeded', 'failed', 'deadlocked_terminated', 'cancelled'].includes(patch.status)
        ? { executingNodeId: null, executingClassType: null } : {}),
    };
    if (emitEvent) {
      this.notifyJobUpdated(entry.record);
    }
  }
}
