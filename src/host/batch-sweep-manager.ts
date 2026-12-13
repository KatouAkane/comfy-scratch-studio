import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  applyLockedSeedToWorkspace,
  expandBatchSweepPlan,
  stripTransientWorkspaceFields,
  type ExpandedBatchSweepPlan,
} from '../compiler/index.js';
import type {
  BatchSweepCellRuntime,
  BatchSweepPlanRequest,
  BatchSweepPreviewResult,
  BatchSweepSnapshot,
  CompileDiagnostic,
  CompileOutput,
  ExecutionGateMode,
  GalleryArtworkRecord,
  MeasuredInpaintMaskInfo,
  MeasuredInputImageInfo,
  QueueJobRecord,
  ScratchWorkspaceAst,
} from '../shared/index.js';
import type { ComfyClient, ComfyOutputImageRef } from './comfy-client.js';
import { EnvSecurityError } from './env-security.js';
import type { GalleryLibrary } from './gallery-library.js';
import { readFileWithinRealRoot } from './network-security.js';
import type { ProcessManager } from './process-manager.js';
import {
  verifyPromptGgufAssetsOnDisk,
  type QueueScheduler,
} from './queue-scheduler.js';
import { composeXyGridPosterPng, type XyGridPosterCellInput } from './xy-grid-compositor.js';

export class BatchSweepError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly preview?: BatchSweepPreviewResult;

  constructor(
    code: string,
    message: string,
    httpStatus = 400,
    preview?: BatchSweepPreviewResult,
  ) {
    super(message);
    this.name = 'BatchSweepError';
    this.code = code;
    this.httpStatus = httpStatus;
    if (preview) this.preview = preview;
  }
}

export interface HostCompiledCellBundle {
  readonly workspace: ScratchWorkspaceAst;
  readonly compiled: CompileOutput;
  readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
  readonly measuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
}

export interface BatchSweepManagerOptions {
  readonly queueScheduler: QueueScheduler;
  readonly comfyClient: ComfyClient;
  readonly processManager: ProcessManager;
  readonly galleryLibrary?: GalleryLibrary;
  readonly compileWorkspaceOnHost: (
    workspace: ScratchWorkspaceAst,
    options?: { readonly seedOverride?: number },
  ) => Promise<HostCompiledCellBundle>;
  readonly resolveSharedDir?: () => Promise<string> | string;
  readonly getCurrentGateMode?: () => ExecutionGateMode;
  readonly isEnvSwitchInProgress?: () => boolean;
  readonly onSweepUpdated?: (
    sweep: BatchSweepSnapshot | null,
    origin: 'ui' | 'agent_tool',
  ) => void;
  readonly onGalleryUpdated?: (payload: {
    readonly entries: readonly GalleryArtworkRecord[];
    readonly latestEntry: GalleryArtworkRecord | null;
  }) => void;
  readonly randomSeedGenerator?: () => number;
  readonly now?: () => number;
}

interface PreflightCellEntry {
  readonly cellIndex: number;
  readonly runtime: BatchSweepCellRuntime;
  readonly prepared: HostCompiledCellBundle;
}

interface InternalPreflightBundle {
  readonly plan: ExpandedBatchSweepPlan;
  readonly preview: BatchSweepPreviewResult;
  readonly entries: readonly PreflightCellEntry[];
}

interface ActiveRunTracker {
  readonly sweepId: string;
  readonly origin: 'ui' | 'agent_tool';
  readonly baseWorkspace: ScratchWorkspaceAst;
  readonly plan: ExpandedBatchSweepPlan;
  readonly preparedByIndex: readonly HostCompiledCellBundle[];
  readonly cells: BatchSweepCellRuntime[];
  readonly cellPngBytes: Map<number, Buffer>;
  cancelRequested: boolean;
  deadlockStopped: boolean;
  activeJobId: string | null;
  activeCellIndex: number | null;
  runnerPromise: Promise<void> | null;
}

function buildPosterTitleAscii(plan: ExpandedBatchSweepPlan): string {
  const archTag = plan.baseArch === 'illustrious' ? 'ILLUSTRIOUS' : 'KREA2';
  if (plan.mode === 'seed_draw') {
    return `COMFY SCRATCH SEED DRAW x${plan.totalCells} | ${archTag} | ${plan.baseTier.toUpperCase()}`;
  }
  const xKind = (plan.xAxisKind ?? 'X').toUpperCase();
  const yPart = plan.yAxisKind ? ` x ${plan.yAxisKind.toUpperCase()}` : '';
  return `COMFY SCRATCH X/Y GRID | ${xKind}${yPart} | ${archTag} | BASE #${plan.baseSeed}`;
}

function summarizePosterTitleZh(plan: ExpandedBatchSweepPlan): string {
  const legendSuffix =
    plan.promptVariantLegend.length > 0
      ? ` [${plan.promptVariantLegend.map((item) => `${item.code}=${item.text.slice(0, 12)}`).join('; ')}]`
      : '';
  return `[总览海报] ${plan.titleZh}${legendSuffix}`.slice(0, 48);
}

/**
 * T016 §12.1: Strictly serial (`batch_size = 1, concurrency = 1`) Seed N-Draw & X/Y Parameter Grid Engine.
 *
 * Invariants:
 * - Zero side-effect all-cell static preflight (all 3 RX 9070 XT Redlines, host masks, GGUF, pinned LoRA, forbidden seeds).
 * - Only submits cell `k+1` AFTER cell `k` transitions to `succeeded` (never stacks backend `/prompt` queue).
 * - Defers `idle_timeout` Auto-Purge between same-arch non-final cells; guarantees R2-16 Auto-Purge on last cell, cancel, failure, deadlock, or user return.
 * - On Watchdog silent deadlock, immediately stops batch (`partial_stopped`), preserves `0..k-1` outputs, and NEVER retries same seed.
 * - Composes zero-native-dependency PNG overview poster and persists it into `<ComfyUI-Shared>/gallery/assets/` via `GalleryLibrary`.
 */
export class BatchSweepManager {
  private readonly queueScheduler: QueueScheduler;
  private readonly comfyClient: ComfyClient;
  private readonly processManager: ProcessManager;
  private readonly galleryLibrary?: GalleryLibrary;
  private readonly compileWorkspaceOnHost: BatchSweepManagerOptions['compileWorkspaceOnHost'];
  private readonly resolveSharedDir?: () => Promise<string> | string;
  private readonly getCurrentGateMode?: () => ExecutionGateMode;
  private readonly isEnvSwitchInProgressFn?: () => boolean;
  private readonly onSweepUpdated?: BatchSweepManagerOptions['onSweepUpdated'];
  private readonly onGalleryUpdated?: BatchSweepManagerOptions['onGalleryUpdated'];
  private readonly randomSeedGenerator?: () => number;
  private readonly now: () => number;

  private activeSweep: BatchSweepSnapshot | null = null;
  private draftBundle: {
    readonly sweepId: string;
    readonly baseWorkspace: ScratchWorkspaceAst;
    readonly request: BatchSweepPlanRequest;
    readonly preflight: InternalPreflightBundle;
    readonly origin: 'ui' | 'agent_tool';
  } | null = null;
  private activeTracker: ActiveRunTracker | null = null;
  private disposed = false;

  constructor(options: BatchSweepManagerOptions) {
    this.queueScheduler = options.queueScheduler;
    this.comfyClient = options.comfyClient;
    this.processManager = options.processManager;
    if (options.galleryLibrary) this.galleryLibrary = options.galleryLibrary;
    this.compileWorkspaceOnHost = options.compileWorkspaceOnHost;
    if (options.resolveSharedDir) this.resolveSharedDir = options.resolveSharedDir;
    if (options.getCurrentGateMode) this.getCurrentGateMode = options.getCurrentGateMode;
    if (options.isEnvSwitchInProgress) {
      this.isEnvSwitchInProgressFn = options.isEnvSwitchInProgress;
    }
    if (options.onSweepUpdated) this.onSweepUpdated = options.onSweepUpdated;
    if (options.onGalleryUpdated) this.onGalleryUpdated = options.onGalleryUpdated;
    if (options.randomSeedGenerator) this.randomSeedGenerator = options.randomSeedGenerator;
    this.now = options.now ?? (() => Date.now());
  }

  getActiveSweep(): BatchSweepSnapshot | null {
    return this.activeSweep;
  }

  isRunning(): boolean {
    return this.activeSweep?.status === 'running';
  }

  /**
   * 0-side-effect full-grid preflight across ALL 1..N expanded cells.
   */
  async previewSweep(
    request: BatchSweepPlanRequest,
    baseWorkspace: ScratchWorkspaceAst,
  ): Promise<BatchSweepPreviewResult> {
    const bundle = await this.runAllCellPreflight(request, baseWorkspace);
    return bundle.preview;
  }

  /**
   * Creates an awaiting-approval batch draft (used in `review_first` mode or by Agent Tools
   * when manual human approval is required — strictly 0 jobs enqueued).
   */
  async createDraft(params: {
    readonly request: BatchSweepPlanRequest;
    readonly baseWorkspace: ScratchWorkspaceAst;
    readonly origin: 'ui' | 'agent_tool';
  }): Promise<{
    readonly ok: boolean;
    readonly preview: BatchSweepPreviewResult;
    readonly sweep?: BatchSweepSnapshot;
  }> {
    if (this.isRunning()) {
      throw new BatchSweepError(
        'E_SWEEP_ALREADY_RUNNING',
        '当前已有正在执行的串行批次任务，请等待完成或先停止剩余格后再创建新批次。',
        409,
      );
    }

    const bundle = await this.runAllCellPreflight(params.request, params.baseWorkspace);
    if (!bundle.preview.ok) {
      return { ok: false, preview: bundle.preview };
    }

    const nowIso = new Date(this.now()).toISOString();
    const sweepId = `sweep_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const snapshot = this.buildSnapshot({
      sweepId,
      plan: bundle.plan,
      status: 'draft_awaiting_approval',
      origin: params.origin,
      cells: bundle.entries.map((e) => e.runtime),
      currentCellIndex: null,
      requiresManualApproval: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    this.draftBundle = {
      sweepId,
      baseWorkspace: params.baseWorkspace,
      request: params.request,
      preflight: bundle,
      origin: params.origin,
    };
    this.activeSweep = snapshot;
    this.onSweepUpdated?.(snapshot, params.origin);

    return { ok: true, preview: bundle.preview, sweep: snapshot };
  }

  /**
   * Starts a serial batch sweep from either an existing approved draft (`sweepId`) or a fresh request.
   * Enforces:
   * - 0-side-effect all-cell preflight (rejects whole batch with 0 jobs enqueued if ANY cell is BLOCKED)
   * - Non-silent generation gate (`review_first` without `userApproved: true` -> `draft_awaiting_approval`, 0 jobs enqueued)
   * - Single active batch guard (`409` if already running)
   */
  async startSweep(params: {
    readonly request?: BatchSweepPlanRequest;
    readonly sweepId?: string;
    readonly baseWorkspace: ScratchWorkspaceAst;
    readonly userApproved: boolean;
    readonly origin: 'ui' | 'agent_tool';
  }): Promise<
    | {
        readonly accepted: true;
        readonly status: 'running';
        readonly sweep: BatchSweepSnapshot;
        readonly preview: BatchSweepPreviewResult;
      }
    | {
        readonly accepted: false;
        readonly status: 'draft_awaiting_approval';
        readonly sweep: BatchSweepSnapshot;
        readonly preview: BatchSweepPreviewResult;
      }
    | {
        readonly accepted: false;
        readonly status: 'blocked_by_guardrails';
        readonly preview: BatchSweepPreviewResult;
        readonly errorZh: string;
      }
  > {
    if (this.disposed) {
      throw new BatchSweepError('E_SWEEP_DISPOSED', '批次调度服务已释放。', 503);
    }
    if (this.isEnvSwitchInProgressFn?.()) {
      throw new EnvSecurityError(
        'E_ENV_BUSY_QUEUE',
        409,
        'ComfyUI 环境配置正在切换中，暂时拒绝启动串行批次；请等待环境切换完成后再试。',
      );
    }
    if (this.isRunning()) {
      throw new BatchSweepError(
        'E_SWEEP_ALREADY_RUNNING',
        '当前已有串行批次正在执行中，请等待完成或先点击「停止剩余格」。',
        409,
      );
    }

    let effectiveRequest: BatchSweepPlanRequest;
    let effectiveWorkspace: ScratchWorkspaceAst;
    let sweepId: string;

    if (params.sweepId && this.draftBundle && this.draftBundle.sweepId === params.sweepId) {
      effectiveRequest = params.request ?? this.draftBundle.request;
      effectiveWorkspace = this.draftBundle.baseWorkspace;
      sweepId = this.draftBundle.sweepId;
    } else if (params.request) {
      effectiveRequest = params.request;
      effectiveWorkspace = params.request.workspace ?? params.baseWorkspace;
      sweepId = `sweep_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    } else {
      throw new BatchSweepError(
        'E_SWEEP_MISSING_PLAN',
        '启动批次需要提供批次配置（mode / xAxis 等）或有效的待确认草案 sweepId。',
        400,
      );
    }

    // Re-run full all-cell preflight immediately before enqueuing ANYTHING!
    const preflight = await this.runAllCellPreflight(effectiveRequest, effectiveWorkspace);
    if (!preflight.preview.ok) {
      return {
        accepted: false,
        status: 'blocked_by_guardrails',
        preview: preflight.preview,
        errorZh: preflight.preview.summaryZh,
      };
    }

    // Non-silent generation gate (PROJECT_RULES §4, R1-08 & ARCHITECTURE §12.3):
    // Require manual approval whenever live host gateMode OR target workspace gateMode is review_first.
    const liveGateMode = this.getCurrentGateMode?.();
    const requiresReviewApproval =
      liveGateMode === 'review_first' ||
      effectiveWorkspace.gateMode === 'review_first' ||
      params.baseWorkspace.gateMode === 'review_first';
    if (requiresReviewApproval && params.userApproved !== true) {
      const nowIso = new Date(this.now()).toISOString();
      const draftSnapshot = this.buildSnapshot({
        sweepId,
        plan: preflight.plan,
        status: 'draft_awaiting_approval',
        origin: params.origin,
        cells: preflight.entries.map((e) => e.runtime),
        currentCellIndex: null,
        requiresManualApproval: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      this.draftBundle = {
        sweepId,
        baseWorkspace: effectiveWorkspace,
        request: effectiveRequest,
        preflight,
        origin: params.origin,
      };
      this.activeSweep = draftSnapshot;
      this.onSweepUpdated?.(draftSnapshot, params.origin);
      return {
        accepted: false,
        status: 'draft_awaiting_approval',
        sweep: draftSnapshot,
        preview: preflight.preview,
      };
    }

    // Re-check admission gate synchronously right before activating the running sweep (W3R-04)
    if (this.isEnvSwitchInProgressFn?.()) {
      throw new EnvSecurityError(
        'E_ENV_BUSY_QUEUE',
        409,
        'ComfyUI 环境配置正在切换中，暂时拒绝启动串行批次；请等待环境切换完成后再试。',
      );
    }

    // Approved! Transition cleanly into strictly serial execution (batch_size=1, concurrency=1)
    this.draftBundle = null;
    const nowIso = new Date(this.now()).toISOString();
    const cells = preflight.entries.map((e) => ({ ...e.runtime, status: 'pending' as const }));

    const tracker: ActiveRunTracker = {
      sweepId,
      origin: params.origin,
      baseWorkspace: effectiveWorkspace,
      plan: preflight.plan,
      preparedByIndex: preflight.entries.map((e) => e.prepared),
      cells,
      cellPngBytes: new Map(),
      cancelRequested: false,
      deadlockStopped: false,
      activeJobId: null,
      activeCellIndex: 0,
      runnerPromise: null,
    };

    const runningSnapshot = this.buildSnapshot({
      sweepId,
      plan: preflight.plan,
      status: 'running',
      origin: params.origin,
      cells,
      currentCellIndex: 0,
      requiresManualApproval: false,
      createdAt: nowIso,
      startedAt: nowIso,
      updatedAt: nowIso,
    });

    this.activeTracker = tracker;
    this.activeSweep = runningSnapshot;
    this.onSweepUpdated?.(runningSnapshot, params.origin);

    tracker.runnerPromise = this.runSerialLoop(tracker, nowIso).finally(() => {
      if (this.activeTracker === tracker) {
        this.activeTracker = null;
      }
    });

    return {
      accepted: true,
      status: 'running',
      sweep: runningSnapshot,
      preview: preflight.preview,
    };
  }

  /**
   * Cancels an awaiting-approval draft or an in-flight serial batch sweep.
   * Marks all unsubmitted cells `skipped_cancelled`, awaits active cell `/interrupt` cancel fence,
   * and triggers R2-16 shared Auto-Purge so warm VRAM from earlier cells is released cleanly.
   */
  async cancelSweep(sweepId?: string): Promise<BatchSweepSnapshot | null> {
    if (!this.activeSweep) return null;
    if (sweepId && this.activeSweep.sweepId !== sweepId) {
      throw new BatchSweepError('E_SWEEP_NOT_FOUND', `未找到批次任务：${sweepId}`, 404);
    }

    if (this.activeSweep.status === 'draft_awaiting_approval') {
      const nowIso = new Date(this.now()).toISOString();
      const cancelledDraft: BatchSweepSnapshot = {
        ...this.activeSweep,
        status: 'cancelled',
        requiresManualApproval: false,
        stopReasonZh: '用户已放弃该批次草案（未提交任何生图任务）。',
        cells: this.activeSweep.cells.map((c) => ({ ...c, status: 'skipped_cancelled' })),
        finishedAt: nowIso,
        updatedAt: nowIso,
      };
      this.draftBundle = null;
      this.activeSweep = cancelledDraft;
      this.onSweepUpdated?.(cancelledDraft, cancelledDraft.origin);
      return cancelledDraft;
    }

    const tracker = this.activeTracker;
    if (!tracker || this.activeSweep.status !== 'running') {
      return this.activeSweep;
    }

    tracker.cancelRequested = true;
    const nowIso = new Date(this.now()).toISOString();

    // Immediately mark all not-yet-submitted cells `skipped_cancelled`
    for (let i = 0; i < tracker.cells.length; i += 1) {
      const c = tracker.cells[i]!;
      if (c.status === 'pending') {
        tracker.cells[i] = { ...c, status: 'skipped_cancelled' };
      }
    }
    this.emitTrackerSnapshot(tracker, 'running', {
      updatedAt: nowIso,
      stopReasonZh: '正在中止当前格并跳过剩余未跑格…',
    });

    const jobToCancel = tracker.activeJobId;
    if (jobToCancel) {
      await this.queueScheduler.cancelJob(jobToCancel).catch(() => {});
    }

    if (tracker.runnerPromise) {
      await tracker.runnerPromise.catch(() => {});
    }

    // Guarantee warm VRAM from earlier cells is freed via R2-16 shared Auto-Purge
    await this.queueScheduler.releaseDeferredAutoPurge({ immediate: true });

    return this.activeSweep;
  }

  /**
   * Extracts a clean, transient-stripped, seed-locked, `review_first` workspace AST for the
   * selected grid cell so it can be written back to the main canvas without silent generation.
   */
  getCellWorkspaceForApply(params: {
    readonly cellIndex: number;
    readonly sweepId?: string;
  }): {
    readonly sweepId: string;
    readonly cell: BatchSweepCellRuntime;
    readonly workspace: ScratchWorkspaceAst;
  } {
    const sweep = this.activeSweep;
    if (!sweep) {
      throw new BatchSweepError('E_SWEEP_NOT_FOUND', '当前没有可采纳的批次结果。', 404);
    }
    if (params.sweepId && sweep.sweepId !== params.sweepId) {
      throw new BatchSweepError('E_SWEEP_NOT_FOUND', `未找到批次记录：${params.sweepId}`, 404);
    }
    const idx = Math.trunc(params.cellIndex);
    const cell = sweep.cells.find((c) => c.cellIndex === idx);
    if (!cell) {
      throw new BatchSweepError(
        'E_SWEEP_CELL_NOT_FOUND',
        `批次中不存在第 ${params.cellIndex} 格（共 ${sweep.totalCells} 格）。`,
        404,
      );
    }

    const nowIso = new Date(this.now()).toISOString();
    const locked = applyLockedSeedToWorkspace(cell.workspaceSnapshot, cell.seed, nowIso);
    const sanitized = stripTransientWorkspaceFields(locked, {
      forceReviewFirst: true,
      updatedAt: nowIso,
    });
    return {
      sweepId: sweep.sweepId,
      cell,
      workspace: sanitized,
    };
  }

  /**
   * Waits for an active serial sweep to reach a terminal state (primarily useful in tests/disposal).
   */
  async waitForCompletion(): Promise<BatchSweepSnapshot | null> {
    if (this.activeTracker?.runnerPromise) {
      await this.activeTracker.runnerPromise.catch(() => {});
    }
    return this.activeSweep;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const tracker = this.activeTracker;
    if (tracker) {
      tracker.cancelRequested = true;
      if (tracker.activeJobId) {
        await this.queueScheduler.cancelJob(tracker.activeJobId).catch(() => {});
      }
      if (tracker.runnerPromise) {
        await tracker.runnerPromise.catch(() => {});
      }
    }
    this.draftBundle = null;
  }

  /* ------------------------------------------------------------------------ */
  /* Internal Preflight, Strict Serial Execution Loop & Poster Composition    */
  /* ------------------------------------------------------------------------ */

  private async runAllCellPreflight(
    request: BatchSweepPlanRequest,
    baseWorkspace: ScratchWorkspaceAst,
  ): Promise<InternalPreflightBundle> {
    const nowIso = new Date(this.now()).toISOString();
    const forbiddenSeeds = this.queueScheduler.getForbiddenSeeds(baseWorkspace.workspaceId);
    const plan = expandBatchSweepPlan({
      workspace: baseWorkspace,
      request,
      forbiddenSeeds,
      ...(this.randomSeedGenerator ? { randomSeedGenerator: this.randomSeedGenerator } : {}),
      nowIso,
    });

    const activeSharedDir = this.resolveSharedDir
      ? await Promise.resolve(this.resolveSharedDir()).catch(() => '')
      : '';

    const entries: PreflightCellEntry[] = [];
    const blockedCellIndices: number[] = [];
    let warningCount = 0;

    for (const cellSpec of plan.cells) {
      const prepared = await this.compileWorkspaceOnHost(cellSpec.workspace, {
        seedOverride: cellSpec.seed,
      });

      const diagnostics: CompileDiagnostic[] = [...prepared.compiled.diagnostics];
      let cellOk = prepared.compiled.ok;

      // Check Watchdog forbidden seed ban on every cell (R1-09)
      if (this.queueScheduler.isSeedForbidden(prepared.workspace.workspaceId, cellSpec.seed)) {
        cellOk = false;
        diagnostics.push({
          code: 'E_WATCHDOG_SAME_SEED_FORBIDDEN',
          severity: 'BLOCK',
          messageZh: `第 ${cellSpec.cellIndex + 1} 格 Seed (${cellSpec.seed}) 已被 Watchdog 标记为静默死锁禁用种子，严禁重排。`,
          remediationZh: '请更换其他随机种子或改用 Seed 自动连抽以避开禁用种子。',
        });
      }

      // Check pinned LoRA SHA integrity identically to submitWorkspace
      if (cellOk) {
        const loraDiag = this.queueScheduler.verifyPinnedLoraShaForWorkspace(prepared.workspace);
        if (loraDiag) {
          cellOk = false;
          diagnostics.push(loraDiag);
        }
      }

      // Check GGUF asset integrity on disk when GGUF loaders are compiled
      if (cellOk && prepared.compiled.comfyPrompt) {
        try {
          await verifyPromptGgufAssetsOnDisk(prepared.compiled.comfyPrompt, activeSharedDir);
        } catch (err) {
          cellOk = false;
          diagnostics.push({
            code: 'E_GGUF_SECURITY_INVALID',
            severity: 'BLOCK',
            messageZh: err instanceof Error ? err.message : 'GGUF 量化模型磁盘安全核验未通过。',
            remediationZh: '请检查 ComfyUI-Shared 下对应 .gguf 文件是否完整且位于可信目录内。',
          });
        }
      }

      if (!cellOk) {
        blockedCellIndices.push(cellSpec.cellIndex);
      }
      warningCount += diagnostics.filter((d) => d.severity === 'WARN').length;

      const sanitizedSnapshot = stripTransientWorkspaceFields(
        applyLockedSeedToWorkspace(cellSpec.workspace, cellSpec.seed, nowIso),
        { forceReviewFirst: true, updatedAt: nowIso },
      );

      entries.push({
        cellIndex: cellSpec.cellIndex,
        prepared,
        runtime: {
          cellIndex: cellSpec.cellIndex,
          row: cellSpec.row,
          col: cellSpec.col,
          xLabel: cellSpec.xLabel,
          ...(cellSpec.yLabel ? { yLabel: cellSpec.yLabel } : {}),
          xAxisLabelAscii: cellSpec.xAxisLabelAscii,
          ...(cellSpec.yAxisLabelAscii ? { yAxisLabelAscii: cellSpec.yAxisLabelAscii } : {}),
          xRawValue: cellSpec.xRawValue,
          ...(cellSpec.yRawValue !== undefined ? { yRawValue: cellSpec.yRawValue } : {}),
          seed: cellSpec.seed,
          arch: cellSpec.arch,
          tier: cellSpec.tier,
          summaryZh: cellSpec.summaryZh,
          status: 'pending',
          compileOk: cellOk,
          diagnostics,
          workspaceSnapshot: sanitizedSnapshot,
        },
      });
    }

    const ok = blockedCellIndices.length === 0;
    const summaryZh = ok
      ? `全格预检通过（共 ${plan.totalCells} 格 · 严格 batch_size=1 串行${warningCount > 0 ? `，含 ${warningCount} 项性能提示` : '，零红线阻断'}）。`
      : `批次预检已整体阻断（0 任务入队）：第 ${blockedCellIndices.map((i) => i + 1).join('、')} 格触发安全红线或禁用种子拦截，请调整参数后重试。`;

    const preview: BatchSweepPreviewResult = {
      ok,
      mode: plan.mode,
      targetQueue: plan.targetQueue,
      rows: plan.rows,
      cols: plan.cols,
      totalCells: plan.totalCells,
      baseSeed: plan.baseSeed,
      ...(plan.xAxisKind ? { xAxisKind: plan.xAxisKind } : {}),
      ...(plan.yAxisKind ? { yAxisKind: plan.yAxisKind } : {}),
      xAxisSummaryZh: plan.xAxisLabelZh,
      ...(plan.yAxisLabelZh ? { yAxisSummaryZh: plan.yAxisLabelZh } : {}),
      xHeaders: plan.xHeaders,
      yHeaders: plan.yHeaders,
      blockedCellIndices,
      warningCount,
      ...(plan.promptVariantLegend.length > 0
        ? { promptVariantLegend: plan.promptVariantLegend }
        : {}),
      cells: entries.map((e) => e.runtime),
      summaryZh,
    };

    return { plan, preview, entries };
  }

  private async runSerialLoop(tracker: ActiveRunTracker, createdAt: string): Promise<void> {
    let finalStatus: BatchSweepSnapshot['status'] = 'completed';
    let stopReasonZh: string | undefined;
    let deadlockForbiddenSeed: number | undefined;
    let hadMidBatchDeferral = false;

    for (let idx = 0; idx < tracker.plan.totalCells; idx += 1) {
      if (this.disposed || tracker.cancelRequested) {
        this.markRemainingSkipped(tracker, idx);
        finalStatus = 'cancelled';
        stopReasonZh = '用户已中途停止剩余格，已完成格成图已完整保留。';
        break;
      }

      const cell = tracker.cells[idx]!;
      const prepared = tracker.preparedByIndex[idx]!;
      const nextCell = tracker.cells[idx + 1];
      // §12.1 #2: Keep VRAM warm between same-architecture non-final cells; release on last cell or arch switch
      const deferAutoPurge = Boolean(nextCell && nextCell.arch === cell.arch);
      if (deferAutoPurge) {
        hadMidBatchDeferral = true;
      }

      tracker.activeCellIndex = idx;
      const outcome = await this.executeSingleSweepCell(tracker, idx, prepared, deferAutoPurge);
      tracker.activeJobId = null;

      if (outcome.status === 'succeeded') {
        if (outcome.pngBytes) {
          tracker.cellPngBytes.set(idx, outcome.pngBytes);
        }
        tracker.cells[idx] = {
          ...tracker.cells[idx]!,
          status: 'succeeded',
          ...(outcome.jobId ? { jobId: outcome.jobId } : {}),
          ...(outcome.outputImageUrl ? { outputImageUrl: outcome.outputImageUrl } : {}),
          ...(outcome.galleryEntryId ? { galleryEntryId: outcome.galleryEntryId } : {}),
          ...(outcome.secPerIter !== undefined ? { secPerIter: outcome.secPerIter } : {}),
          ...(outcome.totalSteps !== undefined
            ? { progressStep: outcome.totalSteps, totalSteps: outcome.totalSteps }
            : {}),
        };
        this.emitTrackerSnapshot(tracker, 'running', {
          createdAt,
          startedAt: createdAt,
          currentCellIndex: idx + 1 < tracker.plan.totalCells ? idx + 1 : null,
        });
        continue;
      }

      if (outcome.status === 'deadlocked_terminated') {
        tracker.deadlockStopped = true;
        deadlockForbiddenSeed = cell.seed;
        tracker.cells[idx] = {
          ...tracker.cells[idx]!,
          status: 'deadlocked_stopped',
          ...(outcome.jobId ? { jobId: outcome.jobId } : {}),
          errorMessage:
            outcome.errorMessage ??
            `第 ${idx + 1} 格触发 Watchdog 静默死锁，已拉黑 Seed #${cell.seed} 并停止后续格。`,
        };
        this.markRemainingSkipped(tracker, idx + 1);
        finalStatus = 'partial_stopped';
        stopReasonZh = `第 ${idx + 1}/${tracker.plan.totalCells} 格触发静默死锁（已 8s 重启并禁用 Seed #${cell.seed}），严禁重排同 Seed 且已自动停止后续未跑格；前 ${idx} 格成图已完整保留。`;
        break;
      }

      if (outcome.status === 'cancelled' || tracker.cancelRequested) {
        tracker.cells[idx] = {
          ...tracker.cells[idx]!,
          status: 'skipped_cancelled',
          ...(outcome.jobId ? { jobId: outcome.jobId } : {}),
        };
        this.markRemainingSkipped(tracker, idx + 1);
        finalStatus = 'cancelled';
        stopReasonZh = `批次已于第 ${idx + 1}/${tracker.plan.totalCells} 格停止，前 ${tracker.cells.filter((c) => c.status === 'succeeded').length} 格成图已保留。`;
        break;
      }

      // Failed / guardrail rejection at runtime
      tracker.cells[idx] = {
        ...tracker.cells[idx]!,
        status: 'failed',
        ...(outcome.jobId ? { jobId: outcome.jobId } : {}),
        errorMessage: outcome.errorMessage ?? '该格执行失败，已自动停止后续格。',
      };
      this.markRemainingSkipped(tracker, idx + 1);
      const okSoFar = tracker.cells.filter((c) => c.status === 'succeeded').length;
      finalStatus = okSoFar > 0 ? 'partial_stopped' : 'failed';
      stopReasonZh = `第 ${idx + 1}/${tracker.plan.totalCells} 格执行失败（${outcome.errorMessage ?? '未知错误'}），已停止剩余格。`;
      break;
    }

    // Ensure warm mid-batch deferral is ALWAYS released on early termination (cancel/fail/deadlock)
    if (finalStatus !== 'completed' && hadMidBatchDeferral) {
      await this.queueScheduler.releaseDeferredAutoPurge({ immediate: true });
    } else if (finalStatus === 'completed') {
      // Last cell already had deferAutoPurge = false; release defensively in case of 1-cell edge
      await this.queueScheduler.releaseDeferredAutoPurge({ immediate: false });
    }

    // Compose zero-native-dependency PNG overview poster & persist into GalleryLibrary
    let posterImageUrl: string | undefined;
    let posterGalleryEntryId: string | undefined;
    let posterErrorZh: string | undefined;

    const succeededCount = tracker.cells.filter((c) => c.status === 'succeeded').length;
    if (tracker.plan.generatePoster && succeededCount >= 2 && tracker.cellPngBytes.size >= 1) {
      try {
        const posterInputs: XyGridPosterCellInput[] = tracker.cells.map((c) => ({
          row: c.row,
          col: c.col,
          pngBytes: tracker.cellPngBytes.get(c.cellIndex) ?? null,
          captionAscii:
            tracker.plan.mode === 'seed_draw'
              ? `#${c.seed}`
              : c.yAxisLabelAscii
                ? `${c.xAxisLabelAscii} | ${c.yAxisLabelAscii}`
                : `${c.xAxisLabelAscii} | #${c.seed}`,
          statusTagAscii:
            c.status === 'deadlocked_stopped'
              ? 'DEADLOCK'
              : c.status === 'skipped_cancelled'
                ? 'SKIPPED'
                : c.status === 'failed'
                  ? 'FAILED'
                  : 'EMPTY',
        }));

        const header = (label: string) => {
          const variant = tracker.plan.promptVariantLegend.find(item => item.code === label);
          if (variant) return label + ' · ' + variant.text;
          return label.replace(/^Steps=/, '步数 ').replace(/^Seed=/, '种子 ')
            .replace(/^Den=/, '重绘 ').replace(/^Tier=/, '档位 ');
        };
        const composed = composeXyGridPosterPng({
          titleAscii: tracker.plan.titleZh + ' · ' + buildPosterTitleAscii(tracker.plan),
          rows: tracker.plan.rows,
          cols: tracker.plan.cols,
          xHeaders: tracker.plan.xHeaders.map(header),
          ...(tracker.plan.yHeaders.length > 0 && tracker.plan.mode === 'xy_grid'
            ? { yHeaders: tracker.plan.yHeaders.map(header) }
            : {}),
          cells: posterInputs,
        });

        if (this.galleryLibrary) {
          const nowIso = new Date(this.now()).toISOString();
          const syntheticPosterJob: QueueJobRecord = {
            jobId: `sweep_poster_${tracker.sweepId}`,
            workspaceId: tracker.baseWorkspace.workspaceId,
            arch: tracker.plan.baseArch,
            tier: tracker.plan.baseTier,
            seed: tracker.plan.baseSeed,
            status: 'succeeded',
            progressStep: 1,
            totalSteps: 1,
            outputImageUrls: [],
            retryForbiddenSameSeed: false,
            createdAt,
            startedAt: createdAt,
            finishedAt: nowIso,
          };
          const archived = await this.galleryLibrary.recordCompletedJob({
            job: syntheticPosterJob,
            workspaceSnapshot: tracker.baseWorkspace,
            outputImages: [{ bytes: composed.pngBytes }],
            titleZh: summarizePosterTitleZh(tracker.plan),
          });
          posterImageUrl = archived.entry.imageUrls[0];
          posterGalleryEntryId = archived.entry.entryId;
          this.onGalleryUpdated?.({
            entries: archived.allEntries,
            latestEntry: archived.allEntries[0] ?? null,
          });
        }
      } catch (err) {
        posterErrorZh = `对比总览海报合成或归档失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const finishedAt = new Date(this.now()).toISOString();
    this.emitTrackerSnapshot(tracker, finalStatus, {
      createdAt,
      startedAt: createdAt,
      finishedAt,
      updatedAt: finishedAt,
      currentCellIndex: null,
      ...(posterImageUrl ? { posterImageUrl } : {}),
      ...(posterGalleryEntryId ? { posterGalleryEntryId } : {}),
      ...(posterErrorZh ? { posterErrorZh } : {}),
      ...(stopReasonZh ? { stopReasonZh } : {}),
      ...(deadlockForbiddenSeed !== undefined ? { deadlockForbiddenSeed } : {}),
    });
  }

  private async executeSingleSweepCell(
    tracker: ActiveRunTracker,
    cellIndex: number,
    prepared: HostCompiledCellBundle,
    deferAutoPurge: boolean,
  ): Promise<{
    readonly status: 'succeeded' | 'failed' | 'cancelled' | 'deadlocked_terminated';
    readonly jobId?: string;
    readonly outputImageUrl?: string;
    readonly galleryEntryId?: string;
    readonly pngBytes?: Buffer | null;
    readonly secPerIter?: number;
    readonly totalSteps?: number;
    readonly errorMessage?: string;
  }> {
    const cell = tracker.cells[cellIndex]!;
    let submittedJobId: string | null = null;
    let capturedOutputRefs: readonly ComfyOutputImageRef[] = [];

    let resolveTerminal!: (job: QueueJobRecord) => void;
    const terminalPromise = new Promise<QueueJobRecord>((resolve) => {
      resolveTerminal = resolve;
    });
    let settled = false;

    const unsubscribe = this.queueScheduler.addJobLifecycleListener({
      onJobSucceeded: (info) => {
        if (submittedJobId && info.job.jobId === submittedJobId) {
          capturedOutputRefs = info.outputImages;
        }
      },
      onJobUpdated: (job) => {
        if (!submittedJobId || job.jobId !== submittedJobId) return;

        if (job.status === 'queued' || job.status === 'idle_queued') {
          tracker.cells[cellIndex] = {
            ...tracker.cells[cellIndex]!,
            jobId: job.jobId,
            status: 'queued',
            progressStep: job.progressStep,
            totalSteps: job.totalSteps,
          };
          this.emitTrackerSnapshot(tracker, 'running', { currentCellIndex: cellIndex });
          return;
        }

        if (job.status === 'submitting' || job.status === 'running') {
          tracker.cells[cellIndex] = {
            ...tracker.cells[cellIndex]!,
            jobId: job.jobId,
            status: 'running',
            progressStep: job.progressStep,
            totalSteps: job.totalSteps,
            ...(job.secPerIter !== undefined ? { secPerIter: job.secPerIter } : {}),
          };
          this.emitTrackerSnapshot(tracker, 'running', { currentCellIndex: cellIndex });
          return;
        }

        if (
          !settled &&
          (job.status === 'succeeded' ||
            job.status === 'failed' ||
            job.status === 'cancelled' ||
            job.status === 'deadlocked_terminated')
        ) {
          settled = true;
          resolveTerminal(job);
        }
      },
    });

    try {
      let submitResult;
      try {
        submitResult = this.queueScheduler.submitWorkspace({
          workspace: prepared.workspace,
          targetQueue: tracker.plan.targetQueue,
          seedOverride: cell.seed,
          userApproved: true,
          deferAutoPurge,
          ...(prepared.measuredMasks
            ? {
                measuredMasks: prepared.measuredMasks,
                requireHostMaskMeasurement: true,
              }
            : {}),
          ...(prepared.measuredInputImages
            ? {
                measuredInputImages: prepared.measuredInputImages,
                requireHostMaskMeasurement: true,
              }
            : {}),
        });
      } catch (err) {
        return {
          status: 'failed',
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }

      if (!submitResult.accepted) {
        return {
          status: 'failed',
          errorMessage: submitResult.compiled.summaryZh,
        };
      }

      submittedJobId = submitResult.job.jobId;
      tracker.activeJobId = submittedJobId;
      tracker.cells[cellIndex] = {
        ...tracker.cells[cellIndex]!,
        jobId: submittedJobId,
        status: 'queued',
        progressStep: 0,
        totalSteps: submitResult.job.totalSteps,
      };
      this.emitTrackerSnapshot(tracker, 'running', { currentCellIndex: cellIndex });

      // Handle synchronous immediate settlement edge case (e.g., forbidden seed dequeue rejection)
      const latestNow = this.queueScheduler.getJob(submittedJobId);
      if (
        latestNow &&
        !settled &&
        (latestNow.status === 'succeeded' ||
          latestNow.status === 'failed' ||
          latestNow.status === 'cancelled' ||
          latestNow.status === 'deadlocked_terminated')
      ) {
        settled = true;
        resolveTerminal(latestNow);
      }

      const terminalJob = await terminalPromise;

      if (terminalJob.status === 'succeeded') {
        const galleryMatch = this.galleryLibrary
          ?.getCachedList()
          .find((entry) => entry.jobId === terminalJob.jobId);
        const pngBytes = await this.loadFirstCellImageBytes(
          galleryMatch,
          capturedOutputRefs,
          terminalJob,
        );
        return {
          status: 'succeeded',
          jobId: terminalJob.jobId,
          outputImageUrl: galleryMatch?.imageUrls[0] ?? terminalJob.outputImageUrls[0],
          ...(galleryMatch ? { galleryEntryId: galleryMatch.entryId } : {}),
          pngBytes,
          ...(terminalJob.secPerIter !== undefined ? { secPerIter: terminalJob.secPerIter } : {}),
          totalSteps: terminalJob.totalSteps,
        };
      }

      if (terminalJob.status === 'deadlocked_terminated') {
        return {
          status: 'deadlocked_terminated',
          jobId: terminalJob.jobId,
          ...(terminalJob.errorMessage ? { errorMessage: terminalJob.errorMessage } : {}),
        };
      }

      if (terminalJob.status === 'cancelled') {
        return {
          status: 'cancelled',
          jobId: terminalJob.jobId,
        };
      }

      return {
        status: 'failed',
        jobId: terminalJob.jobId,
        ...(terminalJob.errorMessage ? { errorMessage: terminalJob.errorMessage } : {}),
      };
    } finally {
      unsubscribe();
    }
  }

  private async loadFirstCellImageBytes(
    galleryEntry: GalleryArtworkRecord | undefined,
    outputRefs: readonly ComfyOutputImageRef[],
    job: QueueJobRecord,
  ): Promise<Buffer | null> {
    // 1. Prefer archived gallery asset (already real-root verified)
    if (this.galleryLibrary && galleryEntry?.imageUrls[0]) {
      try {
        const parsed = new URL(galleryEntry.imageUrls[0], 'http://localhost');
        const fname = parsed.searchParams.get('filename');
        if (fname) {
          const media = await this.galleryLibrary.readGalleryAsset(fname);
          if (media?.bytes && media.bytes.length > 0) {
            return media.bytes;
          }
        }
      } catch {
        // fallback below
      }
    }

    // 2. Try reading from active output directory within real root
    const outputDir = path.resolve(this.processManager.activeOutputDir);
    for (const ref of outputRefs) {
      if (!ref.filename || ref.filename.includes('..') || ref.filename.includes('\0')) continue;
      try {
        const localRead = await readFileWithinRealRoot(
          outputDir,
          path.resolve(outputDir, ref.subfolder ?? '', ref.filename),
        );
        if (localRead?.bytes && localRead.bytes.length > 0) {
          return localRead.bytes;
        }
      } catch {
        // fallback to HTTP view
      }
      try {
        const fetched = await this.comfyClient.fetchOutputImage({
          filename: ref.filename,
          ...(ref.subfolder ? { subfolder: ref.subfolder } : {}),
          type: ref.type ?? 'output',
        });
        if (fetched.bytes.length > 0) return fetched.bytes;
      } catch {
        // try next ref
      }
    }

    // 3. Parse filename from job.outputImageUrls[0] as last resort
    const firstUrl = job.outputImageUrls[0];
    if (firstUrl) {
      try {
        const parsed = new URL(firstUrl, 'http://localhost');
        const filename = parsed.searchParams.get('filename') ?? '';
        const subfolder = parsed.searchParams.get('subfolder') ?? '';
        const type = parsed.searchParams.get('type') ?? 'output';
        if (filename && !filename.includes('..') && !filename.includes('\0')) {
          const localRead = await readFileWithinRealRoot(
            outputDir,
            path.resolve(outputDir, subfolder, filename),
          ).catch(() => null);
          if (localRead?.bytes && localRead.bytes.length > 0) return localRead.bytes;
          const fetched = await this.comfyClient.fetchOutputImage({ filename, subfolder, type });
          if (fetched.bytes.length > 0) return fetched.bytes;
        }
      } catch {
        // ignore
      }
    }

    return null;
  }

  private markRemainingSkipped(tracker: ActiveRunTracker, startIdx: number): void {
    for (let i = startIdx; i < tracker.cells.length; i += 1) {
      const c = tracker.cells[i]!;
      if (c.status === 'pending' || c.status === 'queued') {
        tracker.cells[i] = { ...c, status: 'skipped_cancelled' };
      }
    }
  }

  private emitTrackerSnapshot(
    tracker: ActiveRunTracker,
    status: BatchSweepSnapshot['status'],
    extra?: {
      readonly createdAt?: string;
      readonly startedAt?: string;
      readonly finishedAt?: string;
      readonly updatedAt?: string;
      readonly currentCellIndex?: number | null;
      readonly posterImageUrl?: string;
      readonly posterGalleryEntryId?: string;
      readonly posterErrorZh?: string;
      readonly stopReasonZh?: string;
      readonly deadlockForbiddenSeed?: number;
    },
  ): void {
    const nowIso = extra?.updatedAt ?? new Date(this.now()).toISOString();
    const prev = this.activeSweep;
    const snap = this.buildSnapshot({
      sweepId: tracker.sweepId,
      plan: tracker.plan,
      status,
      origin: tracker.origin,
      cells: tracker.cells,
      currentCellIndex:
        extra?.currentCellIndex !== undefined
          ? extra.currentCellIndex
          : tracker.activeCellIndex,
      requiresManualApproval: false,
      createdAt: extra?.createdAt ?? prev?.createdAt ?? nowIso,
      ...(extra?.startedAt ?? prev?.startedAt
        ? { startedAt: extra?.startedAt ?? prev?.startedAt }
        : {}),
      ...(extra?.finishedAt ? { finishedAt: extra.finishedAt } : {}),
      updatedAt: nowIso,
      ...(extra?.posterImageUrl ? { posterImageUrl: extra.posterImageUrl } : {}),
      ...(extra?.posterGalleryEntryId ? { posterGalleryEntryId: extra.posterGalleryEntryId } : {}),
      ...(extra?.posterErrorZh ? { posterErrorZh: extra.posterErrorZh } : {}),
      ...(extra?.stopReasonZh ? { stopReasonZh: extra.stopReasonZh } : {}),
      ...(extra?.deadlockForbiddenSeed !== undefined
        ? { deadlockForbiddenSeed: extra.deadlockForbiddenSeed }
        : {}),
    });
    this.activeSweep = snap;
    this.onSweepUpdated?.(snap, tracker.origin);
  }

  private buildSnapshot(params: {
    readonly sweepId: string;
    readonly plan: ExpandedBatchSweepPlan;
    readonly status: BatchSweepSnapshot['status'];
    readonly origin: 'ui' | 'agent_tool';
    readonly cells: readonly BatchSweepCellRuntime[];
    readonly currentCellIndex: number | null;
    readonly requiresManualApproval: boolean;
    readonly createdAt: string;
    readonly startedAt?: string;
    readonly finishedAt?: string;
    readonly updatedAt: string;
    readonly posterImageUrl?: string;
    readonly posterGalleryEntryId?: string;
    readonly posterErrorZh?: string;
    readonly stopReasonZh?: string;
    readonly deadlockForbiddenSeed?: number;
  }): BatchSweepSnapshot {
    const succeededCount = params.cells.filter((c) => c.status === 'succeeded').length;
    const failedCount = params.cells.filter(
      (c) => c.status === 'failed' || c.status === 'deadlocked_stopped',
    ).length;
    const completedCount = params.cells.filter(
      (c) =>
        c.status === 'succeeded' ||
        c.status === 'failed' ||
        c.status === 'skipped_cancelled' ||
        c.status === 'deadlocked_stopped',
    ).length;

    return {
      sweepId: params.sweepId,
      mode: params.plan.mode,
      status: params.status,
      origin: params.origin,
      targetQueue: params.plan.targetQueue,
      titleZh: params.plan.titleZh,
      rows: params.plan.rows,
      cols: params.plan.cols,
      totalCells: params.plan.totalCells,
      completedCount,
      succeededCount,
      failedCount,
      currentCellIndex: params.currentCellIndex,
      baseSeed: params.plan.baseSeed,
      ...(params.plan.xAxisKind ? { xAxisKind: params.plan.xAxisKind } : {}),
      ...(params.plan.yAxisKind ? { yAxisKind: params.plan.yAxisKind } : {}),
      xAxisLabelZh: params.plan.xAxisLabelZh,
      ...(params.plan.yAxisLabelZh ? { yAxisLabelZh: params.plan.yAxisLabelZh } : {}),
      xHeaders: params.plan.xHeaders,
      yHeaders: params.plan.yHeaders,
      ...(params.plan.promptVariantLegend.length > 0
        ? { promptVariantLegend: params.plan.promptVariantLegend }
        : {}),
      cells: params.cells.map((c) => ({ ...c })),
      ...(params.posterImageUrl ? { posterImageUrl: params.posterImageUrl } : {}),
      ...(params.posterGalleryEntryId
        ? { posterGalleryEntryId: params.posterGalleryEntryId }
        : {}),
      ...(params.posterErrorZh ? { posterErrorZh: params.posterErrorZh } : {}),
      ...(params.stopReasonZh ? { stopReasonZh: params.stopReasonZh } : {}),
      ...(params.deadlockForbiddenSeed !== undefined
        ? { deadlockForbiddenSeed: params.deadlockForbiddenSeed }
        : {}),
      requiresManualApproval: params.requiresManualApproval,
      createdAt: params.createdAt,
      ...(params.startedAt ? { startedAt: params.startedAt } : {}),
      ...(params.finishedAt ? { finishedAt: params.finishedAt } : {}),
      updatedAt: params.updatedAt,
    };
  }
}
