import { compileWorkspaceAst, resolveHardwareTierId } from '../../compiler/index.js';
import {
  QUICK_STYLE_PRESETS,
  SCRATCH_SVG_GEOMETRY,
  buildPresetWorkspaceAst,
  type BlockKind,
  type BlockModuleCategory,
  type BlockParamValue,
  type CompileOutput,
  type DeadlockRecoveryOffer,
  type ExecutionGateMode,
  type HardwareTierId,
  type HealthSnapshotPayload,
  type ModelArch,
  type QueueJobRecord,
  type QuickStylePresetId,
  type ScratchWorkspaceAst,
  type SlotSnapCheckResult,
  type SseEventEnvelope,
} from '../../shared/index.js';
import {
  addDetachedDraftBlock,
  applyWorkspaceQuickPreset,
  autoFixGuardrailDiagnostics,
  bindPortConnection,
  detachBlockToDraft,
  insertBlockAfter,
  moveBlockAfter,
  removeBlockFromWorkspace,
  setWorkspaceGateMode,
  setWorkspaceHardwareTier,
  toggleBlockCollapsed,
  toggleBlockDisabled,
  updateBlockParam,
  type AstMutationResult,
  type CreateBlockOptions,
} from './workspace-ops.js';

export interface UndoHistoryEntry {
  readonly workspace: ScratchWorkspaceAst;
  readonly labelZh: string;
  readonly timestamp: number;
}

export interface UndoToastNotice {
  readonly id: number;
  readonly messageZh: string;
  readonly canUndo: boolean;
}

export interface RejectedSnapFeedback {
  readonly id: number;
  readonly targetBlockId: string;
  readonly targetPortId?: string;
  readonly shakingBlockId?: string;
  readonly ruleCode?: 'E_SLOT_TYPE_MISMATCH' | 'E_ARCH_SLOT_MISMATCH';
  readonly reasonZh: string;
}

export interface IdlePolicyView {
  readonly awayModeEnabled: boolean;
  readonly autoIdleDetectionEnabled: boolean;
  readonly systemIdleThresholdMs: number;
  readonly pauseOnUserReturn: boolean;
  readonly pausedByReturn: boolean;
  readonly autoIdleActive: boolean;
}

export type SseConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'offline';

export interface StudioStoreSnapshot {
  readonly workspace: ScratchWorkspaceAst;
  readonly compiled: CompileOutput;
  readonly pastCount: number;
  readonly futureCount: number;
  readonly lastUndoLabelZh: string | null;
  readonly lastRedoLabelZh: string | null;
  readonly undoToast: UndoToastNotice | null;
  readonly selectedBlockId: string | null;
  readonly highlightedBlockIds: readonly string[];
  readonly rejectedFeedback: RejectedSnapFeedback | null;
  readonly zoom: number;
  readonly paletteCategory: BlockModuleCategory | 'all';
  readonly health: HealthSnapshotPayload;
  readonly jobs: readonly QueueJobRecord[];
  readonly recoveryOffers: readonly DeadlockRecoveryOffer[];
  readonly idleState: IdlePolicyView;
  readonly sseStatus: SseConnectionState;
  readonly isSubmitting: boolean;
  readonly statusMessageZh: string | null;
  readonly focusPromptBlockId: string | null;
  readonly dirtyFromPreset: boolean;
  readonly activePresetId: QuickStylePresetId | null;
}

export interface StudioTransport {
  readonly fetchWorkspace?: () => Promise<{ workspace?: ScratchWorkspaceAst } | null>;
  readonly putWorkspace?: (workspace: ScratchWorkspaceAst) => Promise<void>;
  readonly applyPreset?: (presetId: QuickStylePresetId, tier: HardwareTierId) => Promise<void>;
  readonly submitQueue?: (params: {
    readonly workspace: ScratchWorkspaceAst;
    readonly targetQueue: 'normal' | 'idle';
    readonly userApproved: boolean;
  }) => Promise<{ ok: boolean; status?: string; error?: string }>;
  readonly purgeVram?: () => Promise<{ ok: boolean }>;
  readonly updateIdlePolicy?: (patch: { awayModeEnabled: boolean }) => Promise<{
    ok: boolean;
    idleState?: Partial<IdlePolicyView>;
  }>;
  readonly openEventStream?: (
    onEvent: (envelope: SseEventEnvelope) => void,
    onStatus: (status: SseConnectionState) => void,
  ) => () => void;
}

export interface CreateStudioStoreOptions {
  readonly initialWorkspace?: ScratchWorkspaceAst;
  readonly maxUndoHistory?: number;
  readonly rejectFeedbackMs?: number;
  readonly undoToastMs?: number;
  readonly transport?: StudioTransport;
}

const DEFAULT_MAX_UNDO = 50;
const DEFAULT_REJECT_MS = 2800;
const DEFAULT_UNDO_TOAST_MS = 5000;

function inferActivePresetId(ast: ScratchWorkspaceAst): QuickStylePresetId | null {
  const rootHat = ast.blocks[ast.rootHatId];
  const presetId = rootHat?.params.presetId;
  if (
    presetId === 'break_dimension_cinema_lighting' ||
    presetId === 'delicate_brush_anime_wallpaper'
  ) {
    return presetId;
  }
  return null;
}

function createDefaultHealth(workspace: ScratchWorkspaceAst): HealthSnapshotPayload {
  return {
    ok: true,
    plugin: 'dsh-plugin-comfy-scratch',
    version: '0.1.0',
    simulatorMode: 'rx9070xt_twin',
    backendState: 'cold_stopped',
    defaultGateMode: workspace.gateMode,
    defaultTier: resolveHardwareTierId(workspace.blocks[workspace.rootHatId]?.params.tier),
    activeWorkspaceId: workspace.workspaceId,
    queueDepth: 0,
    idleQueueDepth: 0,
  };
}

const DEFAULT_IDLE_STATE: IdlePolicyView = {
  awayModeEnabled: false,
  autoIdleDetectionEnabled: true,
  systemIdleThresholdMs: 15 * 60_000,
  pauseOnUserReturn: true,
  pausedByReturn: false,
  autoIdleActive: false,
};

/**
 * Creates the default relative-path browser transport (PROJECT_RULES.md §1 & §6.3).
 * Never hardcodes localhost ports or assumes an `http:` origin.
 */
export function createRelativeHostTransport(): StudioTransport {
  return {
    async fetchWorkspace() {
      if (typeof fetch !== 'function') return null;
      const resp = await fetch('comfy-scratch/api/workspace', { cache: 'no-store' });
      if (!resp.ok) return null;
      return (await resp.json()) as { workspace?: ScratchWorkspaceAst };
    },
    async putWorkspace(workspace) {
      if (typeof fetch !== 'function') return;
      await fetch('comfy-scratch/api/workspace', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspace }),
      });
    },
    async applyPreset(presetId, tier) {
      if (typeof fetch !== 'function') return;
      await fetch('comfy-scratch/api/workspace/preset', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ presetId, tier }),
      });
    },
    async submitQueue(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持提交请求' };
      const resp = await fetch('comfy-scratch/api/queue/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      return (await resp.json()) as { ok: boolean; status?: string; error?: string };
    },
    async purgeVram() {
      if (typeof fetch !== 'function') return { ok: false };
      const resp = await fetch('comfy-scratch/api/queue/free', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      return { ok: resp.ok };
    },
    async updateIdlePolicy(patch) {
      if (typeof fetch !== 'function') return { ok: false };
      const resp = await fetch('comfy-scratch/api/queue/idle-config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!resp.ok) return { ok: false };
      return (await resp.json()) as { ok: boolean; idleState?: Partial<IdlePolicyView> };
    },
    openEventStream(onEvent, onStatus) {
      if (typeof EventSource !== 'function') {
        onStatus('offline');
        return () => {};
      }
      onStatus('connecting');
      const es = new EventSource('comfy-scratch/api/events');
      const eventTypes: readonly SseEventEnvelope['type'][] = [
        'snapshot',
        'workspace_updated',
        'job_progress',
        'preview_frame',
        'watchdog_deadlock',
        'vram_purged',
      ];
      const handleMessage = (raw: Event) => {
        const msg = raw as MessageEvent<string>;
        if (typeof msg.data !== 'string') return;
        try {
          const parsed = JSON.parse(msg.data) as SseEventEnvelope;
          onEvent(parsed);
        } catch {
          // ignore malformed SSE payload
        }
      };
      es.onopen = () => {
        onStatus('connected');
      };
      es.onerror = () => {
        onStatus(es.readyState === EventSource.CLOSED ? 'offline' : 'reconnecting');
      };
      for (const evt of eventTypes) {
        es.addEventListener(evt, handleMessage);
      }
      return () => {
        for (const evt of eventTypes) {
          es.removeEventListener(evt, handleMessage);
        }
        es.close();
      };
    },
  };
}

export class StudioStore {
  private readonly listeners = new Set<() => void>();
  private readonly maxUndo: number;
  private readonly rejectFeedbackMs: number;
  private readonly undoToastMs: number;
  private readonly transport: StudioTransport;

  private workspace: ScratchWorkspaceAst;
  private compiled: CompileOutput;
  private past: UndoHistoryEntry[] = [];
  private future: UndoHistoryEntry[] = [];
  private undoToast: UndoToastNotice | null = null;
  private selectedBlockId: string | null = 'prompt_pos_1';
  private highlightedBlockIds: readonly string[] = [];
  private rejectedFeedback: RejectedSnapFeedback | null = null;
  private zoom = 1.0;
  private paletteCategory: BlockModuleCategory | 'all' = 'all';
  private health: HealthSnapshotPayload;
  private jobs: readonly QueueJobRecord[] = [];
  private recoveryOffers: readonly DeadlockRecoveryOffer[] = [];
  private idleState: IdlePolicyView = DEFAULT_IDLE_STATE;
  private sseStatus: SseConnectionState = 'idle';
  private isSubmitting = false;
  private statusMessageZh: string | null = null;
  private focusPromptBlockId: string | null = null;
  private dirtyFromPreset = false;

  private noticeSeq = 0;
  private rejectTimer: ReturnType<typeof setTimeout> | null = null;
  private undoToastTimer: ReturnType<typeof setTimeout> | null = null;
  private highlightTimer: ReturnType<typeof setTimeout> | null = null;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSyncedUpdatedAt: string | null = null;
  private activeConnections = 0;
  private closeEventStream: (() => void) | null = null;
  private cachedSnapshot: StudioStoreSnapshot;

  constructor(options: CreateStudioStoreOptions = {}) {
    this.maxUndo = options.maxUndoHistory ?? DEFAULT_MAX_UNDO;
    this.rejectFeedbackMs = options.rejectFeedbackMs ?? DEFAULT_REJECT_MS;
    this.undoToastMs = options.undoToastMs ?? DEFAULT_UNDO_TOAST_MS;
    this.transport = options.transport ?? createRelativeHostTransport();
    this.workspace =
      options.initialWorkspace ??
      buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'review_first',
        tier: 'balanced_864p',
      });
    this.compiled = compileWorkspaceAst(this.workspace);
    this.health = createDefaultHealth(this.workspace);
    this.cachedSnapshot = this.buildSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): StudioStoreSnapshot => {
    return this.cachedSnapshot;
  };

  private buildSnapshot(): StudioStoreSnapshot {
    const lastUndo = this.past[this.past.length - 1];
    const lastRedo = this.future[this.future.length - 1];
    return {
      workspace: this.workspace,
      compiled: this.compiled,
      pastCount: this.past.length,
      futureCount: this.future.length,
      lastUndoLabelZh: lastUndo?.labelZh ?? null,
      lastRedoLabelZh: lastRedo?.labelZh ?? null,
      undoToast: this.undoToast,
      selectedBlockId: this.selectedBlockId,
      highlightedBlockIds: this.highlightedBlockIds,
      rejectedFeedback: this.rejectedFeedback,
      zoom: this.zoom,
      paletteCategory: this.paletteCategory,
      health: this.health,
      jobs: this.jobs,
      recoveryOffers: this.recoveryOffers,
      idleState: this.idleState,
      sseStatus: this.sseStatus,
      isSubmitting: this.isSubmitting,
      statusMessageZh: this.statusMessageZh,
      focusPromptBlockId: this.focusPromptBlockId,
      dirtyFromPreset: this.dirtyFromPreset,
      activePresetId: inferActivePresetId(this.workspace),
    };
  }

  private emit(): void {
    this.cachedSnapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      listener();
    }
  }

  private scheduleWorkspaceSync(ast: ScratchWorkspaceAst): void {
    this.lastSyncedUpdatedAt = ast.updatedAt;
    if (!this.transport.putWorkspace) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.transport.putWorkspace?.(ast).catch(() => {});
    }, 180);
  }

  private flashHighlight(blockIds: readonly string[]): void {
    this.highlightedBlockIds = blockIds;
    if (this.highlightTimer) clearTimeout(this.highlightTimer);
    this.highlightTimer = setTimeout(() => {
      this.highlightTimer = null;
      this.highlightedBlockIds = [];
      this.emit();
    }, 900);
  }

  private flashStatus(messageZh: string): void {
    this.statusMessageZh = messageZh;
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.statusMessageZh = null;
      this.emit();
    }, 3200);
  }

  private showUndoToast(messageZh: string): void {
    this.noticeSeq += 1;
    this.undoToast = {
      id: this.noticeSeq,
      messageZh,
      canUndo: this.past.length > 0,
    };
    if (this.undoToastTimer) clearTimeout(this.undoToastTimer);
    this.undoToastTimer = setTimeout(() => {
      this.undoToastTimer = null;
      this.undoToast = null;
      this.emit();
    }, this.undoToastMs);
  }

  dismissUndoToast(): void {
    if (this.undoToastTimer) {
      clearTimeout(this.undoToastTimer);
      this.undoToastTimer = null;
    }
    if (this.undoToast !== null) {
      this.undoToast = null;
      this.emit();
    }
  }

  triggerRejectFeedback(payload: {
    readonly targetBlockId: string;
    readonly targetPortId?: string;
    readonly shakingBlockId?: string;
    readonly check: SlotSnapCheckResult;
  }): void {
    this.noticeSeq += 1;
    this.rejectedFeedback = {
      id: this.noticeSeq,
      targetBlockId: payload.targetBlockId,
      ...(payload.targetPortId ? { targetPortId: payload.targetPortId } : {}),
      ...(payload.shakingBlockId ? { shakingBlockId: payload.shakingBlockId } : {}),
      ...(payload.check.ruleCode ? { ruleCode: payload.check.ruleCode } : {}),
      reasonZh: payload.check.reasonZh ?? '积木槽口类型或底座架构不兼容，已拒绝吸附。',
    };
    if (this.rejectTimer) clearTimeout(this.rejectTimer);
    this.rejectTimer = setTimeout(() => {
      this.rejectTimer = null;
      this.rejectedFeedback = null;
      this.emit();
    }, this.rejectFeedbackMs);
    this.emit();
  }

  clearRejectFeedback(): void {
    if (this.rejectTimer) {
      clearTimeout(this.rejectTimer);
      this.rejectTimer = null;
    }
    if (this.rejectedFeedback !== null) {
      this.rejectedFeedback = null;
      this.emit();
    }
  }

  private commitWorkspace(
    nextAst: ScratchWorkspaceAst,
    labelZh: string,
    options: {
      readonly syncHost?: boolean;
      readonly showUndoToastMessage?: string;
      readonly highlightBlockIds?: readonly string[];
      readonly markDirty?: boolean;
      readonly focusPromptBlockId?: string | null;
    } = {},
  ): void {
    if (nextAst === this.workspace) return;
    this.past = [
      ...this.past.slice(-(this.maxUndo - 1)),
      {
        workspace: this.workspace,
        labelZh,
        timestamp: Date.now(),
      },
    ];
    this.future = [];
    this.workspace = nextAst;
    this.compiled = compileWorkspaceAst(nextAst);
    this.rejectedFeedback = null;
    if (options.markDirty !== undefined) {
      this.dirtyFromPreset = options.markDirty;
    }
    if (options.focusPromptBlockId !== undefined) {
      this.focusPromptBlockId = options.focusPromptBlockId;
    }
    if (options.highlightBlockIds && options.highlightBlockIds.length > 0) {
      this.flashHighlight(options.highlightBlockIds);
    }
    if (options.showUndoToastMessage) {
      this.showUndoToast(options.showUndoToastMessage);
    }
    if (options.syncHost !== false) {
      this.scheduleWorkspaceSync(nextAst);
    }
    this.emit();
  }

  undo(): boolean {
    const previous = this.past[this.past.length - 1];
    if (!previous) return false;
    this.past = this.past.slice(0, -1);
    this.future = [
      ...this.future.slice(-(this.maxUndo - 1)),
      {
        workspace: this.workspace,
        labelZh: previous.labelZh,
        timestamp: Date.now(),
      },
    ];
    this.workspace = previous.workspace;
    this.compiled = compileWorkspaceAst(this.workspace);
    this.undoToast = null;
    this.scheduleWorkspaceSync(this.workspace);
    this.flashStatus(`已撤销：${previous.labelZh}`);
    this.emit();
    return true;
  }

  redo(): boolean {
    const nextEntry = this.future[this.future.length - 1];
    if (!nextEntry) return false;
    this.future = this.future.slice(0, -1);
    this.past = [
      ...this.past.slice(-(this.maxUndo - 1)),
      {
        workspace: this.workspace,
        labelZh: nextEntry.labelZh,
        timestamp: Date.now(),
      },
    ];
    this.workspace = nextEntry.workspace;
    this.compiled = compileWorkspaceAst(this.workspace);
    this.scheduleWorkspaceSync(this.workspace);
    this.flashStatus(`已重做：${nextEntry.labelZh}`);
    this.emit();
    return true;
  }

  applyQuickPreset(presetId: QuickStylePresetId): void {
    const presetMeta = QUICK_STYLE_PRESETS[presetId];
    const shouldShowUndoToast = this.dirtyFromPreset || this.past.length > 0;
    const nextAst = applyWorkspaceQuickPreset(this.workspace, presetId);
    this.selectedBlockId = 'prompt_pos_1';
    this.commitWorkspace(nextAst, `切换预设：${presetMeta.labelZh}`, {
      syncHost: false,
      markDirty: false,
      focusPromptBlockId: 'prompt_pos_1',
      highlightBlockIds: ['hat_1', 'model_1', 'prompt_pos_1', 'vae_1'],
      ...(shouldShowUndoToast
        ? {
            showUndoToastMessage: `已展开「${presetMeta.labelZh}」，原画布已保留至撤销栈`,
          }
        : {}),
    });
    this.lastSyncedUpdatedAt = nextAst.updatedAt;
    void this.transport.applyPreset?.(presetId, presetMeta.defaultTier).catch(() => {});
  }

  setHardwareTier(tier: HardwareTierId): void {
    const nextAst = setWorkspaceHardwareTier(this.workspace, tier);
    this.commitWorkspace(nextAst, `切换硬件安全档位：${tier}`, {
      markDirty: true,
      highlightBlockIds: ['hat_1', 'latent_1'],
    });
  }

  setGateMode(mode: ExecutionGateMode): void {
    if (this.workspace.gateMode === mode) return;
    const nextAst = setWorkspaceGateMode(this.workspace, mode);
    this.commitWorkspace(
      nextAst,
      mode === 'auto_run' ? '切换为自动直出模式' : '切换为先审积木再跑模式',
      { markDirty: true },
    );
  }

  updateBlockParam(blockId: string, key: string, value: BlockParamValue): void {
    const nextAst = updateBlockParam(this.workspace, blockId, key, value);
    if (nextAst === this.workspace) return;
    this.commitWorkspace(nextAst, `修改积木参数 (${key})`, { markDirty: true });
  }

  toggleBlockCollapsed(blockId: string): void {
    const nextAst = toggleBlockCollapsed(this.workspace, blockId);
    this.commitWorkspace(nextAst, '折叠/展开积木', { markDirty: false });
  }

  toggleBlockDisabled(blockId: string): void {
    const nextAst = toggleBlockDisabled(this.workspace, blockId);
    if (nextAst === this.workspace) return;
    this.commitWorkspace(nextAst, '切换积木启用状态', { markDirty: true });
  }

  addBlockAfter(
    kind: BlockKind,
    afterBlockId: string,
    options?: CreateBlockOptions,
  ): AstMutationResult {
    const result = insertBlockAfter(this.workspace, kind, afterBlockId, options);
    if (!result.ok) {
      this.triggerRejectFeedback({
        targetBlockId: afterBlockId,
        check: result.check,
      });
      return result;
    }
    this.selectedBlockId = result.blockId ?? null;
    this.commitWorkspace(result.ast, `拼接积木：${kind}`, {
      markDirty: true,
      ...(result.blockId ? { highlightBlockIds: [result.blockId] } : {}),
    });
    return result;
  }

  addDetachedBlock(kind: BlockKind, options?: CreateBlockOptions): string {
    const { ast, blockId } = addDetachedDraftBlock(this.workspace, kind, options);
    this.selectedBlockId = blockId;
    this.commitWorkspace(ast, `添加草稿积木：${kind}`, {
      markDirty: true,
      highlightBlockIds: [blockId],
    });
    return blockId;
  }

  moveBlockAfter(blockId: string, afterBlockId: string): AstMutationResult {
    const result = moveBlockAfter(this.workspace, blockId, afterBlockId);
    if (!result.ok) {
      this.triggerRejectFeedback({
        targetBlockId: afterBlockId,
        shakingBlockId: blockId,
        check: result.check,
      });
      return result;
    }
    this.selectedBlockId = blockId;
    this.commitWorkspace(result.ast, '磁吸重排积木顺序', {
      markDirty: true,
      highlightBlockIds: [blockId],
    });
    return result;
  }

  bindPort(
    sourceBlockId: string,
    targetBlockId: string,
    targetPortId: string,
  ): AstMutationResult {
    const result = bindPortConnection(this.workspace, sourceBlockId, targetBlockId, targetPortId);
    if (!result.ok) {
      this.triggerRejectFeedback({
        targetBlockId,
        targetPortId,
        shakingBlockId: sourceBlockId,
        check: result.check,
      });
      return result;
    }
    this.commitWorkspace(result.ast, `磁吸槽口连接 (${targetPortId})`, {
      markDirty: true,
      highlightBlockIds: [targetBlockId],
    });
    return result;
  }

  detachBlock(blockId: string): void {
    const nextAst = detachBlockToDraft(this.workspace, blockId);
    if (nextAst === this.workspace) return;
    this.commitWorkspace(nextAst, '移出积木至游离草稿区', { markDirty: true });
  }

  removeBlock(blockId: string): void {
    const nextAst = removeBlockFromWorkspace(this.workspace, blockId);
    if (nextAst === this.workspace) return;
    if (this.selectedBlockId === blockId) {
      this.selectedBlockId = nextAst.rootHatId;
    }
    this.commitWorkspace(nextAst, '删除积木', { markDirty: true });
  }

  fixGuardrails(): void {
    const nextAst = autoFixGuardrailDiagnostics(this.workspace, this.compiled.diagnostics);
    this.commitWorkspace(nextAst, '一键修复 RX 9070 XT 硬件红线', {
      markDirty: true,
      highlightBlockIds: ['vae_1', 'sampler_1'],
    });
    this.flashStatus('已自动修复硬件安全红线，当前工作流可安全运行');
  }

  selectBlock(blockId: string | null): void {
    if (this.selectedBlockId === blockId) return;
    this.selectedBlockId = blockId;
    this.emit();
  }

  clearFocusPrompt(): void {
    if (this.focusPromptBlockId === null) return;
    this.focusPromptBlockId = null;
    this.emit();
  }

  setZoom(nextZoom: number): void {
    const clamped = Math.min(
      SCRATCH_SVG_GEOMETRY.maxScale,
      Math.max(SCRATCH_SVG_GEOMETRY.minScale, Math.round(nextZoom * 100) / 100),
    );
    if (clamped === this.zoom) return;
    this.zoom = clamped;
    this.emit();
  }

  setPaletteCategory(category: BlockModuleCategory | 'all'): void {
    if (this.paletteCategory === category) return;
    this.paletteCategory = category;
    this.emit();
  }

  async submitGenerate(targetQueue: 'normal' | 'idle' = 'normal'): Promise<void> {
    if (!this.compiled.ok) {
      this.flashStatus('存在硬件安全红线阻断，请先点击一键修复');
      this.emit();
      return;
    }
    this.isSubmitting = true;
    this.emit();
    try {
      const result = await this.transport.submitQueue?.({
        workspace: this.workspace,
        targetQueue,
        userApproved: true,
      });
      if (result?.ok) {
        this.flashStatus(
          targetQueue === 'idle' ? '已加入「离开电脑 · 闲时队列」' : '已提交至串行生图队列 (concurrency=1)',
        );
      } else {
        this.flashStatus(result?.error ?? '提交未成功（本地预览模式未连接 Host）');
      }
    } catch {
      this.flashStatus('当前处于离线画布预览，连接 DSH Host 后即可实时出图');
    } finally {
      this.isSubmitting = false;
      this.emit();
    }
  }

  async purgeVramNow(): Promise<void> {
    try {
      const result = await this.transport.purgeVram?.();
      this.flashStatus(
        result?.ok ? '已发送 POST /free 释放显存与内存缓存' : '当前后端未运行（0MB 占用）',
      );
    } catch {
      this.flashStatus('当前后端未运行（0MB 占用）');
    }
    this.emit();
  }

  async toggleAwayIdleQueue(): Promise<void> {
    const nextAway = !this.idleState.awayModeEnabled;
    this.idleState = { ...this.idleState, awayModeEnabled: nextAway };
    this.emit();
    try {
      const result = await this.transport.updateIdlePolicy?.({ awayModeEnabled: nextAway });
      if (result?.ok && result.idleState) {
        this.idleState = { ...this.idleState, ...result.idleState };
      }
      this.flashStatus(nextAway ? '已开启「我离开电脑了 · 闲时队列」' : '已关闭闲时队列模式');
    } catch {
      // Keep optimistic toggle in preview mode
    }
    this.emit();
  }

  applyServerEnvelope(envelope: SseEventEnvelope): void {
    const payload = envelope.payload as Record<string, unknown> | null;
    if (!payload) return;

    if (envelope.type === 'snapshot') {
      if (payload.health && typeof payload.health === 'object') {
        this.health = payload.health as HealthSnapshotPayload;
      }
      if (Array.isArray(payload.jobs)) {
        this.jobs = payload.jobs as QueueJobRecord[];
      }
      if (Array.isArray(payload.recoveryOffers)) {
        this.recoveryOffers = payload.recoveryOffers as DeadlockRecoveryOffer[];
      }
      if (payload.idleState && typeof payload.idleState === 'object') {
        this.idleState = { ...this.idleState, ...(payload.idleState as Partial<IdlePolicyView>) };
      }
      if (
        payload.workspace &&
        typeof payload.workspace === 'object' &&
        !this.dirtyFromPreset &&
        this.past.length === 0
      ) {
        const incoming = payload.workspace as ScratchWorkspaceAst;
        if (incoming.updatedAt !== this.lastSyncedUpdatedAt) {
          this.workspace = incoming;
          this.compiled = compileWorkspaceAst(incoming);
        }
      }
      this.emit();
      return;
    }

    if (envelope.type === 'workspace_updated' && payload.workspace && typeof payload.workspace === 'object') {
      const incoming = payload.workspace as ScratchWorkspaceAst;
      if (incoming.updatedAt !== this.lastSyncedUpdatedAt) {
        this.workspace = incoming;
        this.compiled = compileWorkspaceAst(incoming);
        this.emit();
      }
      return;
    }

    if (envelope.type === 'job_progress' && typeof payload.jobId === 'string') {
      const updatedJob = payload as unknown as QueueJobRecord;
      const idx = this.jobs.findIndex((j) => j.jobId === updatedJob.jobId);
      if (idx >= 0) {
        const nextJobs = [...this.jobs];
        nextJobs[idx] = updatedJob;
        this.jobs = nextJobs;
      } else {
        this.jobs = [updatedJob, ...this.jobs];
      }
      this.emit();
      return;
    }

    if (envelope.type === 'vram_purged') {
      this.flashStatus('已自动释放显存与页文件缓存 (Auto-Purge)');
      this.emit();
      return;
    }

    if (envelope.type === 'watchdog_deadlock') {
      const offer = payload.recoveryOffer as DeadlockRecoveryOffer | undefined;
      if (offer) {
        this.recoveryOffers = [
          offer,
          ...this.recoveryOffers.filter((item) => item.jobId !== offer.jobId),
        ];
      }
      this.flashStatus('检测到静默死锁，已触发 8s 重启并禁止同 Seed 重排');
      this.emit();
    }
  }

  connect(): () => void {
    this.activeConnections += 1;
    if (this.activeConnections === 1) {
      if (this.transport.openEventStream) {
        this.closeEventStream = this.transport.openEventStream(
          (envelope) => this.applyServerEnvelope(envelope),
          (status) => {
            this.sseStatus = status;
            this.emit();
          },
        );
      }
      if (this.transport.fetchWorkspace) {
        void this.transport
          .fetchWorkspace()
          .then((data) => {
            if (
              data?.workspace &&
              !this.dirtyFromPreset &&
              this.past.length === 0 &&
              data.workspace.updatedAt !== this.lastSyncedUpdatedAt
            ) {
              this.workspace = data.workspace;
              this.compiled = compileWorkspaceAst(data.workspace);
              this.emit();
            }
          })
          .catch(() => {});
      }
    }

    return () => {
      this.activeConnections = Math.max(0, this.activeConnections - 1);
      if (this.activeConnections === 0) {
        this.closeEventStream?.();
        this.closeEventStream = null;
      }
    };
  }

  dispose(): void {
    this.closeEventStream?.();
    this.closeEventStream = null;
    if (this.rejectTimer) clearTimeout(this.rejectTimer);
    if (this.undoToastTimer) clearTimeout(this.undoToastTimer);
    if (this.highlightTimer) clearTimeout(this.highlightTimer);
    if (this.statusTimer) clearTimeout(this.statusTimer);
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.listeners.clear();
  }
}

let sharedStudioStore: StudioStore | null = null;

export function getSharedStudioStore(): StudioStore {
  if (!sharedStudioStore) {
    sharedStudioStore = new StudioStore();
  }
  return sharedStudioStore;
}

export function resetSharedStudioStoreForTest(): void {
  sharedStudioStore?.dispose();
  sharedStudioStore = null;
}

export type { ModelArch };
