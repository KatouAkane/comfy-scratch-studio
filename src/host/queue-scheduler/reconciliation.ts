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
import { type WatchdogDeadlockEventPayload, type SubmitWorkspaceResult, type RetryDeadlockedJobOptions, type BackendSubmitPhase, type ActiveRunControl } from "./contracts.js";
import { SameSeedForbiddenError, applySeedToWorkspace } from "./runtime-helpers.js";
import { QueueSchedulerState } from "./state.js";

export abstract class QueueSchedulerReconciliation extends QueueSchedulerState {

  /**
   * Called by Watchdog's `onDeadlockDetected` hook right BEFORE killing the backend process
   * so closing WebSocket streams do not misclassify the deadlocked job as a generic crash.
   */
  override notifyWatchdogDeadlockDetected(jobId: string): void {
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
  override handleWatchdogDeadlockRecovered(params: {
    readonly jobId: string;
    readonly deadlockNodeId?: string;
    readonly offer: DeadlockRecoveryOffer;
  }): void {
    this.modelsPotentiallyLoaded = false;
    this.lastCompletedJobDeferredAutoPurge = false;
    const entry = this.jobsById.get(params.jobId);
    if (entry) {
      if (!entry.ephemeralSketch) this.recoveryOffers.set(params.jobId, params.offer);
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
      this.notifyJobUpdated(entry.record);
      if (!entry.ephemeralSketch) {
        const deadlockEvent: WatchdogDeadlockEventPayload = {
          job: entry.record,
          recoveryOffer: params.offer,
        };
        this.onDeadlockTerminated?.(deadlockEvent);
        for (const listener of this.jobLifecycleListeners) {
          try {
            listener.onDeadlockTerminated?.(deadlockEvent);
          } catch {
            // isolate listener errors
          }
        }
      }
    }

    this.clearUncertainBackendBarrier();
    const release = this.resolveDeadlockBarrier;
    this.resolveDeadlockBarrier = null;
    this.deadlockRecoveryBarrier = null;
    release?.();

    void this.pump();
  }

  override handleWatchdogRecoveryFailed(jobId: string, error: Error): void {
    const matchingRun = this.activeRun?.entry.record.jobId === jobId ? this.activeRun : null;
    // R1-10 P0: Managed restart failed or external unmanaged instance refused restart ->
    // the original job/process MAY STILL BE ALIVE! Engage `uncertainBackendBarrier` BEFORE
    // finishing the run or releasing `deadlockRecoveryBarrier` so Job B NEVER overlaps!
    this.engageUncertainBackendBarrier({
      externalUnmanaged: this.processManager.isExternalUnmanagedInstance,
      wasAccepted: matchingRun ? matchingRun.submitPhase === 'accepted' : false,
      ...(matchingRun ? { promptId: matchingRun.promptId } : {}),
    });

    const entry = this.jobsById.get(jobId);
    if (entry) {
      this.updateJobRecord(entry, {
        status: 'deadlocked_terminated',
        retryForbiddenSameSeed: true,
        finishedAt: new Date(this.now()).toISOString(),
        errorMessage: `Watchdog 重启恢复失败：${error.message}（已锁定串行槽位，直至确认原作业终结或原进程退出）`,
      });
      if (matchingRun) {
        matchingRun.finish('deadlock');
      }
    }
    const release = this.resolveDeadlockBarrier;
    this.resolveDeadlockBarrier = null;
    this.deadlockRecoveryBarrier = null;
    release?.();
  }

  protected override engageUncertainBackendBarrier(ctx: {
    readonly externalUnmanaged: boolean;
    readonly promptId?: string;
    readonly wasAccepted: boolean;
  }): void {
    this.uncertainBackendContext = {
      externalUnmanaged: ctx.externalUnmanaged,
      ...(ctx.promptId ? { promptId: ctx.promptId } : {}),
      wasAccepted: ctx.wasAccepted,
    };
    if (!this.uncertainBackendBarrier) {
      this.uncertainBackendBarrier = new Promise<void>((resolve) => {
        this.resolveUncertainBackendBarrier = resolve;
      });
    }
    this.scheduleUncertainBackendMonitor();
  }

  protected override clearUncertainBackendBarrier(): void {
    if (this.uncertainBackendMonitorTimer) {
      clearTimeout(this.uncertainBackendMonitorTimer);
      this.uncertainBackendMonitorTimer = null;
    }
    this.uncertainBackendContext = null;
    const release = this.resolveUncertainBackendBarrier;
    this.resolveUncertainBackendBarrier = null;
    this.uncertainBackendBarrier = null;
    release?.();
  }

  protected override scheduleUncertainBackendMonitor(): void {
    if (this.disposed || !this.uncertainBackendBarrier || this.uncertainBackendMonitorTimer) {
      return;
    }
    const timer = setTimeout(() => {
      this.uncertainBackendMonitorTimer = null;
      void this.probeUncertainBackendTerminalState();
    }, this.cancelPollIntervalMs);
    timer.unref?.();
    this.uncertainBackendMonitorTimer = timer;
  }

  protected override assertValidQueueSnapshot(raw: unknown): {
    readonly queueRunning: readonly unknown[];
    readonly queuePending: readonly unknown[];
  } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Invalid ComfyUI queue snapshot: expected object');
    }
    const rec = raw as Record<string, unknown>;
    if (!Array.isArray(rec.queueRunning) || !Array.isArray(rec.queuePending)) {
      throw new Error(
        'Invalid ComfyUI queue snapshot: missing queueRunning/queuePending arrays',
      );
    }
    if (
      !rec.queueRunning.every((item) => isValidComfyQueueEntry(item)) ||
      !rec.queuePending.every((item) => isValidComfyQueueEntry(item))
    ) {
      throw new Error('Invalid ComfyUI queue snapshot: malformed queue tuple');
    }
    return {
      queueRunning: rec.queueRunning,
      queuePending: rec.queuePending,
    };
  }

  protected override assertValidHistorySnapshot(raw: unknown): ComfyPromptHistoryEntry | null {
    if (raw === null) {
      return null;
    }
    if (!isConfirmedTerminalHistoryEntry(raw)) {
      throw new Error('Invalid or non-terminal ComfyUI history entry');
    }
    return raw;
  }

  protected override async probeUncertainBackendTerminalState(): Promise<void> {
    if (this.disposed || !this.uncertainBackendBarrier || !this.uncertainBackendContext) {
      return;
    }
    const ctx = this.uncertainBackendContext;
    if (
      ctx.promptId &&
      typeof this.comfyClient.getQueue === 'function' &&
      typeof this.comfyClient.getHistory === 'function'
    ) {
      try {
        const wasAcceptedBeforeQueueQuery = ctx.wasAccepted;
        const queueInfo = this.assertValidQueueSnapshot(await this.comfyClient.getQueue());
        if (
          this.disposed ||
          !this.uncertainBackendBarrier ||
          this.uncertainBackendContext !== ctx
        ) {
          return;
        }
        if (this.isPromptInQueue(queueInfo, ctx.promptId)) {
          ctx.wasAccepted = true;
        } else {
          const history = this.assertValidHistorySnapshot(
            await this.comfyClient.getHistory(ctx.promptId),
          );
          if (
            this.disposed ||
            !this.uncertainBackendBarrier ||
            this.uncertainBackendContext !== ctx
          ) {
            return;
          }
          if (history !== null || wasAcceptedBeforeQueueQuery) {
            this.clearUncertainBackendBarrier();
            void this.pump();
            return;
          }
        }
      } catch {
        // Backend still unreachable, wedged, or returned incomplete queue/history payload -> keep uncertainBackendBarrier locked!
      }
    }
    if (!this.disposed && this.uncertainBackendBarrier !== null) {
      this.scheduleUncertainBackendMonitor();
    }
  }


  /**
   * Executes the "换新 Seed 降档重试" flow for a deadlocked job.
   * - Strictly rejects retrying with the forbidden deadlocked seed!
   * - Enforces the CURRENT active canvas `gateMode` (never hardcodes `userApproved: true`; R1-08).
   */
  override retryDeadlockedJob(jobId: string, options?: RetryDeadlockedJobOptions): SubmitWorkspaceResult {
    if (this.isEnvSwitchInProgressFn?.()) {
      throw new EnvSecurityError(
        'E_ENV_BUSY_QUEUE',
        409,
        'ComfyUI 环境配置正在切换中，暂时拒绝死锁任务重试入队；请等待环境切换完成后再试。',
      );
    }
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

    // R1-08: Always enforce CURRENT canvas gate mode rather than stale pre-deadlock job snapshot!
    const effectiveGateMode: ExecutionGateMode =
      options?.currentGateMode ??
      this.getCurrentGateModeFn?.() ??
      entry.workspaceSnapshot.gateMode;

    const downgradedWorkspace: ScratchWorkspaceAst = {
      ...applySeedToWorkspace(
        applyHardwareTierToWorkspace(entry.workspaceSnapshot, targetTier),
        replacementSeed,
      ),
      gateMode: effectiveGateMode,
    };

    const retryResult = this.submitWorkspace({
      workspace: downgradedWorkspace,
      targetQueue: options?.targetQueue ?? entry.lane,
      seedOverride: replacementSeed,
      userApproved: options?.userApproved === true,
    });
    if (retryResult.accepted) {
      this.recoveryOffers.delete(jobId);
    }
    return retryResult;
  }

  override async cancelJob(jobId: string): Promise<QueueJobRecord | null> {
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

    // R1-10: Bind local run handle + register cancel fence BEFORE any await so:
    // 1. Job B NEVER starts before A's /interrupt request AND A's terminal state have BOTH settled;
    // 2. `POST /interrupt` carries `{ prompt_id: targetRun.promptId }`;
    // 3. While `submitPhase === 'submitting'`, cancellation waits for submit settlement and NEVER settles
    //    `cancelled` prematurely on a transiently empty `/queue`.
    const targetRun = this.activeRun;
    if (targetRun && targetRun.entry.record.jobId === jobId && !targetRun.deadlockOwned) {
      targetRun.cancelRequested = true;

      let releaseCancelFence!: () => void;
      const myCancelFence = new Promise<void>((resolve) => {
        releaseCancelFence = resolve;
      });
      const prevFence = targetRun.cancelOperationPromise;
      targetRun.cancelOperationPromise = prevFence
        ? Promise.all([prevFence, myCancelFence]).then(() => {})
        : myCancelFence;

      try {
        // Phase 1: If prompt was never submitted yet (still cold-starting / opening WS), safe to cancel locally
        if (targetRun.submitPhase === 'not_submitted') {
          targetRun.finish('cancelled');
          return targetRun.entry.record;
        }

        // Phase 2: If `POST /prompt` is currently in flight (`submitting`), wait for submission outcome FIRST
        if (targetRun.submitPhase === 'submitting' && targetRun.submitPromise) {
          await targetRun.submitPromise.catch(() => {});
          if (targetRun.settled || targetRun.deadlockOwned) {
            return targetRun.entry.record;
          }
          // R1-10 P0: ONLY settle `cancelled` locally when backend DEFINITIVELY rejected/never received prompt!
          // If `submitPhase === 'unknown_submitted'` (response timeout/drop), proceed to interrupt & reconcile!
          if ((targetRun.submitPhase as BackendSubmitPhase) === 'not_submitted') {
            targetRun.finish('cancelled');
            return targetRun.entry.record;
          }
        }

        // Phase 3: Prompt was accepted OR submission outcome is unknown (`unknown_submitted`) ->
        // send prompt-scoped `POST /interrupt { prompt_id }` and verify terminal state via `/queue` + `/history`!
        let interruptErr: Error | null = null;
        try {
          await this.comfyClient.interrupt({ promptId: targetRun.promptId });
        } catch (err) {
          if (targetRun.settled) {
            return targetRun.entry.record;
          }
          interruptErr = err instanceof Error ? err : new Error(String(err));
          if (targetRun.submitPhase === 'accepted') {
            // Interrupt failed while backend is known executing targetRun -> DO NOT settle or free serial slot!
            targetRun.cancelRequested = false;
            throw interruptErr;
          }
        }

        if (targetRun.settled) {
          return targetRun.entry.record;
        }

        if (targetRun.submitPhase === 'unknown_submitted' && interruptErr) {
          targetRun.cancelRequested = false;
          throw interruptErr;
        }

        await this.waitForBackendCancelConfirmation(targetRun);
        return targetRun.entry.record;
      } finally {
        releaseCancelFence();
      }
    }

    return this.jobsById.get(jobId)?.record ?? null;
  }

  protected override isPromptInQueue(
    queueInfo: { readonly queueRunning: readonly unknown[]; readonly queuePending: readonly unknown[] },
    promptId: string,
  ): boolean {
    const checkList = (items: readonly unknown[]): boolean =>
      items.some((item) => Array.isArray(item) && item[1] === promptId);
    return checkList(queueInfo.queueRunning) || checkList(queueInfo.queuePending);
  }

  protected override settleFromCompletedHistory(
    targetRun: ActiveRunControl,
    history: ComfyPromptHistoryEntry,
    fallbackErrorMsg: string,
  ): void {
    if (history.status.completed && history.status.status_str === 'success') {
      const urls: string[] = [];
      for (const outVal of Object.values(history.outputs)) {
        for (const img of outVal.images ?? []) {
          urls.push(this.mediaUrlBuilder(img));
          if (!targetRun.collectedImages.some((existing) => existing.filename === img.filename)) {
            targetRun.collectedImages.push(img);
          }
        }
      }
      if (urls.length > 0) {
        this.updateJobRecord(targetRun.entry, { outputImageUrls: urls }, false);
      }
      targetRun.finish('succeeded');
      return;
    }
    if (history.status.status_str === 'error') {
      targetRun.finish('failed', fallbackErrorMsg);
      return;
    }
    targetRun.finish(targetRun.cancelRequested ? 'cancelled' : 'failed', fallbackErrorMsg);
  }


  /**
   * R1-10 P0: Reconciles an ambiguous backend run (e.g. `POST /prompt` response timeout/drop OR
   * mid-run WebSocket disconnect) before EVER allowing `executeSingleJob` to release the serial slot!
   * Only releases the slot after `/queue` + `/history/{promptId}` prove `promptId` is no longer active
   * OR after `processManager.forceKillAndRestart()` completes a clean backend recovery.
   */
  protected override reconcileBackendRunUntilTerminal(
    targetRun: ActiveRunControl,
    fallbackErrorMsg: string,
  ): Promise<void> {
    if (targetRun.reconcilePromise) {
      return targetRun.reconcilePromise;
    }

    const runReconcile = async (): Promise<void> => {
      if (targetRun.submitPromise) {
        await targetRun.submitPromise.catch(() => {});
      }
      if (targetRun.settled || targetRun.deadlockOwned) return;

      if (targetRun.submitPhase === 'not_submitted') {
        targetRun.finish(targetRun.cancelRequested ? 'cancelled' : 'failed', fallbackErrorMsg);
        return;
      }

      const deadline = this.now() + this.cancelConfirmTimeoutMs;
      const promptId = targetRun.promptId;

      while (!targetRun.settled && !targetRun.deadlockOwned && !this.disposed) {
        const remaining = deadline - this.now();
        if (remaining <= 0) {
          break;
        }

        if (targetRun.cancelRequested && typeof this.comfyClient.interrupt === 'function') {
          await this.comfyClient.interrupt({ promptId }).catch(() => {});
        }

        if (typeof this.comfyClient.getQueue === 'function') {
          try {
            // R1-10 P0: Snapshot acceptance BEFORE issuing `getQueue()`!
            // If a WS frame or HTTP response transitions `submitPhase -> 'accepted'` AFTER `getQueue()`
            // captured a pre-enqueue empty snapshot (e.g. while `getHistory()` is awaiting), we MUST NOT
            // reinterpret that stale empty `/queue` snapshot as terminal completion!
            const wasAcceptedBeforeQueueQuery = targetRun.submitPhase === 'accepted';
            const queueInfo = this.assertValidQueueSnapshot(await this.comfyClient.getQueue());
            if (targetRun.settled || targetRun.deadlockOwned) return;

            if (this.isPromptInQueue(queueInfo, promptId)) {
              targetRun.submitPhase = 'accepted';
              this.watchdog.recordHeartbeat({ source: 'ws_executing' });
            } else {
              // Query history AFTER confirming `promptId` is absent from both running & pending queues!
              const history =
                typeof this.comfyClient.getHistory === 'function'
                  ? this.assertValidHistorySnapshot(await this.comfyClient.getHistory(promptId))
                  : null;
              if (targetRun.settled || targetRun.deadlockOwned) return;

              if (history) {
                this.settleFromCompletedHistory(targetRun, history, fallbackErrorMsg);
                return;
              }

              // R1-10 P0: Empty `/queue` + empty `/history` ONLY proves completion/removal when
              // `promptId` was ALREADY positively observed as `accepted` BEFORE `getQueue()` started!
              if (
                wasAcceptedBeforeQueueQuery &&
                typeof this.comfyClient.getHistory === 'function'
              ) {
                targetRun.finish(
                  targetRun.cancelRequested ? 'cancelled' : 'failed',
                  fallbackErrorMsg,
                );
                return;
              }
            }
          } catch {
            // Backend HTTP unreachable, errored, or returned incomplete queue/history contract -> NEVER assume idle; retry until deadline!
          }
        }

        const waitSlice = Math.max(5, Math.min(this.cancelPollIntervalMs, deadline - this.now()));
        if (waitSlice <= 0) break;
        await Promise.race([
          targetRun.donePromise,
          new Promise<void>((resolve) => setTimeout(resolve, waitSlice)),
        ]);
      }

      if (targetRun.settled || targetRun.deadlockOwned) return;
      if (this.disposed) {
        targetRun.finish('cancelled');
        return;
      }

      // Reconciliation timed out while backend is unreachable, `unknown_submitted` never resolved,
      // or `promptId` is still wedged in `/queue`:
      // Complete managed hard-kill & restart BEFORE releasing the serial slot to Job B!
      try {
        await this.processManager.forceKillAndRestart();
        this.modelsPotentiallyLoaded = false;
        this.clearUncertainBackendBarrier();
        targetRun.finish(
          targetRun.cancelRequested ? 'cancelled' : 'failed',
          targetRun.cancelRequested
            ? undefined
            : `${fallbackErrorMsg}（后端终态未知超时，已完成受管重启恢复后再释放串行槽位）`,
        );
      } catch (restartErr) {
        // Managed restart unavailable/failed -> hold `uncertainBackendBarrier` so Job B NEVER starts!
        this.engageUncertainBackendBarrier({
          externalUnmanaged: this.processManager.isExternalUnmanagedInstance,
          promptId,
          wasAccepted: targetRun.submitPhase === 'accepted',
        });
        targetRun.notifyReconcileBarrierEngaged();
        const lockReason = `${fallbackErrorMsg}；后端终态未知且无法自动受管重启（${restartErr instanceof Error ? restartErr.message : String(restartErr)}），已保持串行队列锁定防止并发重叠。`;
        this.updateJobRecord(targetRun.entry, { errorMessage: lockReason });
        if (this.uncertainBackendBarrier) {
          await this.uncertainBackendBarrier;
        }
        if (!targetRun.settled) {
          targetRun.finish(
            this.disposed || targetRun.cancelRequested ? 'cancelled' : 'failed',
            targetRun.cancelRequested ? undefined : lockReason,
          );
        }
      }
    };

    const p = runReconcile();
    targetRun.reconcilePromise = p;
    return p;
  }

  protected override async waitForBackendCancelConfirmation(targetRun: ActiveRunControl): Promise<void> {
    const deadline = this.now() + this.cancelConfirmTimeoutMs;
    const promptId = targetRun.promptId;

    while (!targetRun.settled && !targetRun.deadlockOwned) {
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        if (targetRun.submitPhase === 'unknown_submitted') {
          void this.reconcileBackendRunUntilTerminal(targetRun, '取消终态未知任务超时');
          await Promise.race([
            targetRun.donePromise,
            targetRun.reconcileBarrierEngagedPromise,
          ]);
          if (targetRun.settled) {
            return;
          }
        }
        throw new Error(
          `后端在 ${this.cancelConfirmTimeoutMs}ms 内未确认取消任务 ${targetRun.entry.record.jobId}，已保持串行槽位锁定防止并发重叠。`,
        );
      }

      const waitSlice = Math.min(this.cancelPollIntervalMs, remaining);
      await Promise.race([
        targetRun.donePromise,
        new Promise<void>((resolve) => setTimeout(resolve, waitSlice)),
      ]);

      if (targetRun.settled || targetRun.deadlockOwned) {
        return;
      }

      if (targetRun.submitPhase === 'submitting') {
        continue;
      }

      try {
        // R1-10 P0: Snapshot acceptance BEFORE `getQueue()` so a late WS enqueue frame during
        // `getQueue()`/`getHistory()` cannot settle cancellation from a pre-enqueue empty snapshot!
        const wasAcceptedBeforeQueueQuery = targetRun.submitPhase === 'accepted';
        const queueInfo = this.assertValidQueueSnapshot(await this.comfyClient.getQueue());
        if (targetRun.settled || targetRun.deadlockOwned) {
          return;
        }
        if (this.isPromptInQueue(queueInfo, promptId)) {
          targetRun.submitPhase = 'accepted';
          await this.comfyClient.interrupt({ promptId }).catch(() => {});
          continue;
        }
        const history = this.assertValidHistorySnapshot(
          await this.comfyClient.getHistory(promptId),
        );
        if (targetRun.settled || targetRun.deadlockOwned) {
          return;
        }
        if (history) {
          this.settleFromCompletedHistory(targetRun, history, '任务在取消过程中执行异常');
          return;
        }
        if (wasAcceptedBeforeQueueQuery) {
          targetRun.finish('cancelled');
          return;
        }
      } catch {
        // Backend `/queue` or `/history` unreachable or contract-invalid -> DO NOT settle cancelled; keep polling until timeout!
      }
    }
  }
}
