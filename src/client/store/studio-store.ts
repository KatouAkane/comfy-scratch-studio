import { compileWorkspaceAst, resolveHardwareTierId } from '../../compiler/index.js';
import {
  QUICK_STYLE_PRESETS,
  SCRATCH_SVG_GEOMETRY,
  buildPresetWorkspaceAst,
  inferWorkspaceChainArch,
  type BlockKind,
  type BlockModuleCategory,
  type BlockParamValue,
  type CompileOutput,
  type DeadlockRecoveryOffer,
  type ExecutionGateMode,
  type HardwareTierId,
  type HealthSnapshotPayload,
  type LoraCandidateCard,
  type LoraDownloadProgressPayload,
  type LoraDownloadResultPayload,
  type LoraSearchResultPayload,
  type LoraSearchSourceError,
  type LoraSourceId,
  type ModelArch,
  type ProxyProbeStatus,
  type QueueJobRecord,
  type QuickStylePresetId,
  type ScratchWorkspaceAst,
  type SlotSnapCheckResult,
  type SseEventEnvelope,
  type StagePopoutInfoPayload,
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

export interface LivePreviewFrame {
  readonly jobId: string;
  readonly step: number;
  readonly totalSteps: number;
  readonly previewDataUrl: string;
  readonly receivedAt: number;
}

export interface AwaitingApprovalNotice {
  readonly summaryZh: string;
  readonly changedBlockIds: readonly string[];
  readonly timestamp: number;
}

export interface LoraDrawerState {
  readonly open: boolean;
  readonly query: string;
  readonly archFilter: ModelArch | 'auto';
  readonly domesticOnly: boolean;
  readonly isProbing: boolean;
  readonly isSearching: boolean;
  readonly proxyProbe: ProxyProbeStatus | null;
  readonly localMatches: readonly string[];
  readonly allLocalLoras: readonly string[];
  readonly candidates: readonly LoraCandidateCard[];
  readonly searchedSources: readonly LoraSourceId[];
  readonly sourceErrors: readonly LoraSearchSourceError[];
  readonly searchedAt: string | null;
  readonly confirmingCandidateId: string | null;
  readonly downloadsByCandidateId: Readonly<Record<string, LoraDownloadProgressPayload>>;
  readonly lastErrorZh: string | null;
  readonly unreadAgentPushCount: number;
}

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
  readonly selectedStageJobId: string | null;
  readonly selectedImageIndex: number;
  readonly livePreview: LivePreviewFrame | null;
  readonly pipStageOpen: boolean;
  readonly popoutGuideNoticeZh: string | null;
  readonly awaitingApprovalNotice: AwaitingApprovalNotice | null;
  readonly lora: LoraDrawerState;
}

export interface StudioTransport {
  readonly fetchWorkspace?: () => Promise<{ workspace?: ScratchWorkspaceAst } | null>;
  readonly putWorkspace?: (workspace: ScratchWorkspaceAst) => Promise<void>;
  readonly applyPreset?: (presetId: QuickStylePresetId, tier: HardwareTierId) => Promise<void>;
  readonly submitQueue?: (params: {
    readonly workspace: ScratchWorkspaceAst;
    readonly targetQueue: 'normal' | 'idle';
    readonly userApproved: boolean;
  }) => Promise<{ ok: boolean; status?: string; job?: QueueJobRecord; error?: string }>;
  readonly retryDeadlockedJob?: (params: {
    readonly jobId: string;
    readonly seed?: number;
    readonly tier?: HardwareTierId;
  }) => Promise<{ ok: boolean; status?: string; job?: QueueJobRecord; error?: string }>;
  readonly cancelJob?: (
    jobId: string,
  ) => Promise<{ ok: boolean; job?: QueueJobRecord; error?: string }>;
  readonly purgeVram?: () => Promise<{ ok: boolean }>;
  readonly updateIdlePolicy?: (patch: { awayModeEnabled: boolean }) => Promise<{
    ok: boolean;
    idleState?: Partial<IdlePolicyView>;
  }>;
  readonly fetchPopoutInfo?: () => Promise<StagePopoutInfoPayload | null>;
  readonly fetchLocalModels?: () => Promise<{
    ok: boolean;
    catalog?: { readonly loras?: readonly string[] };
  }>;
  readonly probeLoraConnectivity?: (domesticOnly?: boolean) => Promise<{
    ok: boolean;
    proxyProbe?: ProxyProbeStatus;
    error?: string;
  }>;
  readonly searchLoras?: (params: {
    readonly query: string;
    readonly arch: ModelArch;
    readonly domesticOnly: boolean;
  }) => Promise<({ ok: boolean; error?: string } & Partial<LoraSearchResultPayload>)>;
  readonly confirmDownloadLora?: (params: {
    readonly candidateId: string;
    readonly confirmationToken: string;
    readonly userConfirmed: true;
    readonly mountToCanvas: boolean;
    readonly strengthModel?: number;
  }) => Promise<LoraDownloadResultPayload | { readonly ok: false; readonly code?: string; readonly error?: string }>;
  readonly mountLocalLora?: (params: {
    readonly loraName: string;
    readonly arch: ModelArch;
    readonly triggerWords?: readonly string[];
    readonly strengthModel?: number;
  }) => Promise<{
    readonly ok: boolean;
    readonly blockId?: string;
    readonly workspace?: ScratchWorkspaceAst;
    readonly error?: string;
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

const DEFAULT_LORA_STATE: LoraDrawerState = {
  open: false,
  query: '',
  archFilter: 'auto',
  domesticOnly: false,
  isProbing: false,
  isSearching: false,
  proxyProbe: null,
  localMatches: [],
  allLocalLoras: [],
  candidates: [],
  searchedSources: [],
  sourceErrors: [],
  searchedAt: null,
  confirmingCandidateId: null,
  downloadsByCandidateId: {},
  lastErrorZh: null,
  unreadAgentPushCount: 0,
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
      return (await resp.json()) as { ok: boolean; status?: string; job?: QueueJobRecord; error?: string };
    },
    async retryDeadlockedJob(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持重试请求' };
      const resp = await fetch('comfy-scratch/api/queue/retry-deadlock', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      return (await resp.json()) as { ok: boolean; status?: string; job?: QueueJobRecord; error?: string };
    },
    async cancelJob(jobId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持取消请求' };
      const resp = await fetch('comfy-scratch/api/queue/cancel', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jobId }),
      });
      return (await resp.json()) as { ok: boolean; job?: QueueJobRecord; error?: string };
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
    async fetchPopoutInfo() {
      if (typeof fetch !== 'function') return null;
      const resp = await fetch('comfy-scratch/api/stage/popout-info', { cache: 'no-store' });
      if (!resp.ok) return null;
      return (await resp.json()) as StagePopoutInfoPayload;
    },
    async fetchLocalModels() {
      if (typeof fetch !== 'function') return { ok: false };
      const resp = await fetch('comfy-scratch/api/models', { cache: 'no-store' });
      if (!resp.ok) return { ok: false };
      return (await resp.json()) as {
        ok: boolean;
        catalog?: { readonly loras?: readonly string[] };
      };
    },
    async probeLoraConnectivity(domesticOnly = false) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持连通性探测' };
      const resp = await fetch(
        `comfy-scratch/api/lora/probe?domesticOnly=${domesticOnly ? 'true' : 'false'}`,
        { cache: 'no-store' },
      );
      return (await resp.json()) as {
        ok: boolean;
        proxyProbe?: ProxyProbeStatus;
        error?: string;
      };
    },
    async searchLoras(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持搜 LoRA 请求' };
      const resp = await fetch('comfy-scratch/api/lora/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      return (await resp.json()) as { ok: boolean; error?: string } & Partial<LoraSearchResultPayload>;
    },
    async confirmDownloadLora(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持 LoRA 下载' };
      const resp = await fetch('comfy-scratch/api/lora/download', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      return (await resp.json()) as
        | LoraDownloadResultPayload
        | { readonly ok: false; readonly code?: string; readonly error?: string };
    },
    async mountLocalLora(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持挂载请求' };
      const resp = await fetch('comfy-scratch/api/lora/mount', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly blockId?: string;
        readonly workspace?: ScratchWorkspaceAst;
        readonly error?: string;
      };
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
        'lora_candidates',
        'lora_download_progress',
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
  private selectedStageJobId: string | null = null;
  private selectedImageIndex = 0;
  private livePreview: LivePreviewFrame | null = null;
  private pipStageOpen = false;
  private popoutGuideNoticeZh: string | null = null;
  private awaitingApprovalNotice: AwaitingApprovalNotice | null = null;
  private lora: LoraDrawerState = DEFAULT_LORA_STATE;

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
      selectedStageJobId: this.selectedStageJobId,
      selectedImageIndex: this.selectedImageIndex,
      livePreview: this.livePreview,
      pipStageOpen: this.pipStageOpen,
      popoutGuideNoticeZh: this.popoutGuideNoticeZh,
      awaitingApprovalNotice: this.awaitingApprovalNotice,
      lora: this.lora,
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

  selectStageJob(jobId: string | null, imageIndex = 0): void {
    if (this.selectedStageJobId === jobId && this.selectedImageIndex === imageIndex) return;
    this.selectedStageJobId = jobId;
    this.selectedImageIndex = Math.max(0, imageIndex);
    this.emit();
  }

  setSelectedImageIndex(imageIndex: number): void {
    const safe = Math.max(0, Math.trunc(imageIndex));
    if (this.selectedImageIndex === safe) return;
    this.selectedImageIndex = safe;
    this.emit();
  }

  setPipStageOpen(open: boolean): void {
    if (this.pipStageOpen === open) return;
    this.pipStageOpen = open;
    this.emit();
  }

  togglePipStage(): void {
    this.pipStageOpen = !this.pipStageOpen;
    this.emit();
  }

  setPopoutGuideNotice(noticeZh: string | null): void {
    if (this.popoutGuideNoticeZh === noticeZh) return;
    this.popoutGuideNoticeZh = noticeZh;
    this.emit();
  }

  dismissAwaitingApproval(): void {
    if (this.awaitingApprovalNotice === null) return;
    this.awaitingApprovalNotice = null;
    this.emit();
  }

  dismissRecoveryOffer(jobId: string): void {
    const next = this.recoveryOffers.filter((item) => item.jobId !== jobId);
    if (next.length === this.recoveryOffers.length) return;
    this.recoveryOffers = next;
    this.emit();
  }

  async fetchStagePopoutInfo(): Promise<StagePopoutInfoPayload | null> {
    try {
      return (await this.transport.fetchPopoutInfo?.()) ?? null;
    } catch {
      return null;
    }
  }

  async retryDeadlockedJob(
    jobId: string,
    mode: 'downgrade' | 'same_tier' = 'downgrade',
  ): Promise<boolean> {
    const offer = this.recoveryOffers.find((item) => item.jobId === jobId);
    if (!offer) return false;
    const targetTier = mode === 'downgrade' ? offer.downgradedTier : offer.previousTier;
    // Never send offer.forbiddenSeed — always send offer.suggestedSeed (guaranteed != forbiddenSeed)
    const replacementSeed =
      offer.suggestedSeed !== offer.forbiddenSeed
        ? offer.suggestedSeed
        : Math.max(1, offer.forbiddenSeed + 7919);

    this.isSubmitting = true;
    this.emit();
    try {
      const result = await this.transport.retryDeadlockedJob?.({
        jobId,
        seed: replacementSeed,
        tier: targetTier,
      });
      if (result?.ok) {
        this.recoveryOffers = this.recoveryOffers.filter((item) => item.jobId !== jobId);
        if (result.job) {
          this.upsertJobRecord(result.job);
          this.selectedStageJobId = result.job.jobId;
          this.selectedImageIndex = 0;
        }
        let nextWs = mode === 'downgrade'
          ? setWorkspaceHardwareTier(this.workspace, targetTier)
          : this.workspace;
        const samplerBlock = Object.values(nextWs.blocks).find(
          (b) => b.kind === 'sampler_single_pass',
        );
        if (samplerBlock) {
          nextWs = updateBlockParam(nextWs, samplerBlock.id, 'seed', replacementSeed);
        }
        if (nextWs !== this.workspace) {
          this.workspace = nextWs;
          this.compiled = compileWorkspaceAst(this.workspace);
        }
        this.flashStatus(
          mode === 'downgrade'
            ? `已启用新 Seed #${replacementSeed} 并降档安全重试`
            : `已启用新 Seed #${replacementSeed} 原档安全重试`,
        );
        return true;
      }
      this.flashStatus(result?.error ?? '换新 Seed 重试未成功');
      return false;
    } catch {
      this.flashStatus('当前处于离线模式，无法联系 Host 执行重试');
      return false;
    } finally {
      this.isSubmitting = false;
      this.emit();
    }
  }

  async cancelJob(jobId: string): Promise<boolean> {
    try {
      const result = await this.transport.cancelJob?.(jobId);
      if (result?.ok && result.job) {
        this.upsertJobRecord(result.job);
        this.flashStatus(`已取消任务 ${jobId}`);
        this.emit();
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private upsertJobRecord(updatedJob: QueueJobRecord): void {
    const idx = this.jobs.findIndex((j) => j.jobId === updatedJob.jobId);
    if (idx >= 0) {
      const prev = this.jobs[idx]!;
      const merged: QueueJobRecord = {
        ...updatedJob,
        ...(updatedJob.previewDataUrl === undefined && prev.previewDataUrl
          ? { previewDataUrl: prev.previewDataUrl }
          : {}),
      };
      const nextJobs = [...this.jobs];
      nextJobs[idx] = merged;
      this.jobs = nextJobs;
    } else {
      this.jobs = [updatedJob, ...this.jobs];
    }
  }

  async submitGenerate(targetQueue: 'normal' | 'idle' = 'normal'): Promise<void> {
    if (!this.compiled.ok) {
      this.flashStatus('存在硬件安全红线阻断，请先点击一键修复');
      this.emit();
      return;
    }
    this.isSubmitting = true;
    this.awaitingApprovalNotice = null;
    this.emit();
    try {
      const result = await this.transport.submitQueue?.({
        workspace: this.workspace,
        targetQueue,
        userApproved: true,
      });
      if (result?.ok) {
        if (result.job) {
          this.upsertJobRecord(result.job);
          this.selectedStageJobId = result.job.jobId;
          this.selectedImageIndex = 0;
        }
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

  openLoraDrawer(options?: {
    readonly query?: string;
    readonly archFilter?: ModelArch | 'auto';
    readonly autoProbe?: boolean;
  }): void {
    this.lora = {
      ...this.lora,
      open: true,
      unreadAgentPushCount: 0,
      lastErrorZh: null,
      ...(options?.query !== undefined ? { query: options.query } : {}),
      ...(options?.archFilter !== undefined ? { archFilter: options.archFilter } : {}),
    };
    this.emit();

    if (this.lora.allLocalLoras.length === 0 && this.transport.fetchLocalModels) {
      void this.transport
        .fetchLocalModels()
        .then((res) => {
          if (res.ok && Array.isArray(res.catalog?.loras)) {
            this.lora = { ...this.lora, allLocalLoras: res.catalog.loras };
            this.emit();
          }
        })
        .catch(() => {});
    }

    if (options?.autoProbe !== false && !this.lora.proxyProbe && !this.lora.isProbing) {
      void this.probeLoraConnectivity(this.lora.domesticOnly);
    }
  }

  closeLoraDrawer(): void {
    if (!this.lora.open && this.lora.confirmingCandidateId === null) return;
    this.lora = {
      ...this.lora,
      open: false,
      confirmingCandidateId: null,
    };
    this.emit();
  }

  setLoraQuery(query: string): void {
    if (this.lora.query === query) return;
    this.lora = { ...this.lora, query };
    this.emit();
  }

  setLoraArchFilter(archFilter: ModelArch | 'auto'): void {
    if (this.lora.archFilter === archFilter) return;
    this.lora = { ...this.lora, archFilter };
    this.emit();
  }

  setLoraDomesticOnly(domesticOnly: boolean, rerunSearch = false): void {
    this.lora = { ...this.lora, domesticOnly, lastErrorZh: null };
    this.emit();
    if (rerunSearch) {
      void this.searchLoras({ domesticOnly });
    }
  }

  openLoraConfirmTicket(candidateId: string | null): void {
    this.lora = {
      ...this.lora,
      confirmingCandidateId: candidateId,
      lastErrorZh: null,
    };
    this.emit();
  }

  async probeLoraConnectivity(domesticOnly = this.lora.domesticOnly): Promise<ProxyProbeStatus | null> {
    if (!this.transport.probeLoraConnectivity) return null;
    this.lora = { ...this.lora, isProbing: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.probeLoraConnectivity(domesticOnly);
      if (res.ok && res.proxyProbe) {
        this.lora = {
          ...this.lora,
          isProbing: false,
          proxyProbe: res.proxyProbe,
        };
        this.emit();
        return res.proxyProbe;
      }
      this.lora = {
        ...this.lora,
        isProbing: false,
        lastErrorZh: res.error ?? '连通性探测未成功',
      };
      this.emit();
      return null;
    } catch {
      this.lora = {
        ...this.lora,
        isProbing: false,
        lastErrorZh: '离线预览模式无法执行 Host 连通性探测',
      };
      this.emit();
      return null;
    }
  }

  async searchLoras(overrides?: {
    readonly query?: string;
    readonly archFilter?: ModelArch | 'auto';
    readonly domesticOnly?: boolean;
  }): Promise<boolean> {
    const query = overrides?.query ?? this.lora.query;
    const archFilter = overrides?.archFilter ?? this.lora.archFilter;
    const domesticOnly = overrides?.domesticOnly ?? this.lora.domesticOnly;
    const effectiveArch: ModelArch =
      archFilter === 'auto' ? inferWorkspaceChainArch(this.workspace) : archFilter;

    this.lora = {
      ...this.lora,
      query,
      archFilter,
      domesticOnly,
      isSearching: true,
      lastErrorZh: null,
      confirmingCandidateId: null,
    };
    this.emit();

    if (!this.transport.searchLoras) {
      this.lora = { ...this.lora, isSearching: false };
      this.emit();
      return false;
    }

    try {
      const res = await this.transport.searchLoras({
        query,
        arch: effectiveArch,
        domesticOnly,
      });
      if (res.ok) {
        this.lora = {
          ...this.lora,
          isSearching: false,
          proxyProbe: res.proxyProbe ?? this.lora.proxyProbe,
          localMatches: res.localMatches ?? [],
          candidates: res.candidates ?? [],
          searchedSources: res.searchedSources ?? [],
          sourceErrors: res.sourceErrors ?? [],
          searchedAt: res.searchedAt ?? new Date().toISOString(),
          lastErrorZh: null,
        };
        this.emit();
        return true;
      }
      this.lora = {
        ...this.lora,
        isSearching: false,
        lastErrorZh: res.error ?? '检索候选 LoRA 失败',
      };
      this.emit();
      return false;
    } catch {
      this.lora = {
        ...this.lora,
        isSearching: false,
        lastErrorZh: '当前处于离线模式，无法联系 Host 执行多源搜 LoRA',
      };
      this.emit();
      return false;
    }
  }

  async switchToDomesticOnlyAndSearch(): Promise<boolean> {
    return await this.searchLoras({ domesticOnly: true });
  }

  async confirmAndDownloadLora(
    candidateId: string,
    options?: { readonly mountToCanvas?: boolean; readonly strengthModel?: number },
  ): Promise<boolean> {
    const candidate = this.lora.candidates.find((c) => c.candidateId === candidateId);
    if (!candidate || !candidate.confirmationToken) {
      this.lora = {
        ...this.lora,
        lastErrorZh: '缺少有效人工确认票据，请重新搜索 LoRA。',
      };
      this.emit();
      return false;
    }
    if (!this.transport.confirmDownloadLora) {
      return false;
    }

    const mountToCanvas = options?.mountToCanvas !== false;
    this.lora = {
      ...this.lora,
      lastErrorZh: null,
      candidates: this.lora.candidates.map((c) =>
        c.candidateId === candidateId ? { ...c, downloadState: 'downloading' } : c,
      ),
    };
    this.emit();

    try {
      const res = await this.transport.confirmDownloadLora({
        candidateId,
        confirmationToken: candidate.confirmationToken,
        userConfirmed: true,
        mountToCanvas,
        ...(options?.strengthModel !== undefined ? { strengthModel: options.strengthModel } : {}),
      });

      if (res.ok) {
        const nextCandidates = this.lora.candidates.map((c) =>
          c.candidateId === candidateId
            ? {
                ...c,
                downloadState: 'installed' as const,
                installedRelPath: res.relativeLoraPath,
                ...(res.mountedBlockId ? { installedBlockId: res.mountedBlockId } : {}),
              }
            : c,
        );
        this.lora = {
          ...this.lora,
          candidates: nextCandidates,
          allLocalLoras: res.localLoras,
          localMatches: res.localLoras.includes(res.relativeLoraPath)
            ? [...new Set([res.relativeLoraPath, ...this.lora.localMatches])]
            : this.lora.localMatches,
          confirmingCandidateId: null,
          lastErrorZh: null,
        };

        if (res.workspace && res.mountedToCanvas) {
          this.past = [
            ...this.past.slice(-(this.maxUndo - 1)),
            {
              workspace: this.workspace,
              labelZh: `挂载 LoRA「${candidate.title}」`,
              timestamp: Date.now(),
            },
          ];
          this.future = [];
          this.workspace = res.workspace;
          this.compiled = res.compiled ?? compileWorkspaceAst(res.workspace);
          this.lastSyncedUpdatedAt = res.workspace.updatedAt;
          this.dirtyFromPreset = true;
          if (res.mountedBlockId) {
            this.selectedBlockId = res.mountedBlockId;
            this.flashHighlight([res.mountedBlockId]);
          }
          this.showUndoToast(`已下载 .safetensors 并回挂画布：${res.relativeLoraPath}`);
        } else if (res.mountRejectedReasonZh) {
          this.flashStatus(res.mountRejectedReasonZh);
        } else {
          this.flashStatus(`已原子落盘至 ComfyUI-Shared：${res.relativeLoraPath}`);
        }

        this.emit();
        return true;
      }

      const errorZh = res.error ?? 'LoRA 下载或校验未通过';
      this.lora = {
        ...this.lora,
        confirmingCandidateId: null,
        lastErrorZh: errorZh,
        candidates: this.lora.candidates.map((c) =>
          c.candidateId === candidateId
            ? { ...c, downloadState: 'failed', downloadErrorZh: errorZh }
            : c,
        ),
      };
      this.flashStatus(errorZh);
      this.emit();
      return false;
    } catch {
      const errorZh = '连接 Host 下载服务失败，请检查网络或代理设置';
      this.lora = {
        ...this.lora,
        confirmingCandidateId: null,
        lastErrorZh: errorZh,
        candidates: this.lora.candidates.map((c) =>
          c.candidateId === candidateId
            ? { ...c, downloadState: 'failed', downloadErrorZh: errorZh }
            : c,
        ),
      };
      this.emit();
      return false;
    }
  }

  async mountLocalLora(
    loraName: string,
    options?: {
      readonly arch?: ModelArch;
      readonly triggerWords?: readonly string[];
      readonly strengthModel?: number;
    },
  ): Promise<boolean> {
    const targetArch = options?.arch ?? inferWorkspaceChainArch(this.workspace);
    if (this.transport.mountLocalLora) {
      try {
        const res = await this.transport.mountLocalLora({
          loraName,
          arch: targetArch,
          ...(options?.triggerWords ? { triggerWords: options.triggerWords } : {}),
          ...(options?.strengthModel !== undefined ? { strengthModel: options.strengthModel } : {}),
        });
        if (res.ok && res.workspace) {
          this.past = [
            ...this.past.slice(-(this.maxUndo - 1)),
            {
              workspace: this.workspace,
              labelZh: `挂载本地 LoRA「${loraName}」`,
              timestamp: Date.now(),
            },
          ];
          this.future = [];
          this.workspace = res.workspace;
          this.compiled = compileWorkspaceAst(res.workspace);
          this.lastSyncedUpdatedAt = res.workspace.updatedAt;
          this.dirtyFromPreset = true;
          if (res.blockId) {
            this.selectedBlockId = res.blockId;
            this.flashHighlight([res.blockId]);
          }
          this.showUndoToast(`已挂载本地 LoRA：${loraName}`);
          this.emit();
          return true;
        }
        if (res.error) {
          this.lora = { ...this.lora, lastErrorZh: res.error };
          this.flashStatus(res.error);
          this.emit();
        }
        return false;
      } catch {
        // Fall back to local canvas update below when offline
      }
    }

    const existingLora = Object.values(this.workspace.blocks).find(
      (b) => b.kind === 'lora_stack_item',
    );
    if (existingLora) {
      this.updateBlockParam(existingLora.id, 'loraName', loraName);
      if (options?.triggerWords) {
        this.updateBlockParam(existingLora.id, 'triggerWords', options.triggerWords);
      }
      this.flashHighlight([existingLora.id]);
      this.flashStatus(`已挂载本地 LoRA：${loraName}`);
      return true;
    }
    return false;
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
      if (payload.loraProbe && typeof payload.loraProbe === 'object') {
        this.lora = { ...this.lora, proxyProbe: payload.loraProbe as ProxyProbeStatus };
      }
      if (payload.loraSearch && typeof payload.loraSearch === 'object') {
        const prevSearch = payload.loraSearch as Partial<LoraSearchResultPayload>;
        this.lora = {
          ...this.lora,
          ...(typeof prevSearch.query === 'string' ? { query: prevSearch.query } : {}),
          ...(typeof prevSearch.domesticOnly === 'boolean'
            ? { domesticOnly: prevSearch.domesticOnly }
            : {}),
          ...(prevSearch.proxyProbe ? { proxyProbe: prevSearch.proxyProbe } : {}),
          ...(Array.isArray(prevSearch.localMatches)
            ? { localMatches: prevSearch.localMatches }
            : {}),
          ...(Array.isArray(prevSearch.candidates) ? { candidates: prevSearch.candidates } : {}),
          ...(Array.isArray(prevSearch.searchedSources)
            ? { searchedSources: prevSearch.searchedSources }
            : {}),
          ...(Array.isArray(prevSearch.sourceErrors)
            ? { sourceErrors: prevSearch.sourceErrors }
            : {}),
          ...(typeof prevSearch.searchedAt === 'string'
            ? { searchedAt: prevSearch.searchedAt }
            : {}),
        };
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
      const source = typeof payload.source === 'string' ? payload.source : undefined;
      const changedIds = Array.isArray(payload.changedBlockIds)
        ? payload.changedBlockIds.filter((id): id is string => typeof id === 'string')
        : [];
      const actionSummaryZh =
        typeof payload.actionSummaryZh === 'string' ? payload.actionSummaryZh : undefined;

      if (source === 'agent_approval_request' || payload.awaitingUserApproval === true) {
        this.awaitingApprovalNotice = {
          summaryZh:
            actionSummaryZh ??
            'DeepSeek 已拼装积木并请求出图：当前为「先审积木再跑」安全模式，请审阅后点击「▶ 生成」',
          changedBlockIds: changedIds,
          timestamp: Date.now(),
        };
        if (changedIds.length > 0) {
          this.flashHighlight(changedIds);
        }
        this.flashStatus('待人工审阅：请确认高亮积木后点击「▶ 生成」');
        this.emit();
        return;
      }

      if (source === 'agent_tool') {
        if (incoming.updatedAt !== this.lastSyncedUpdatedAt) {
          this.past = [
            ...this.past.slice(-(this.maxUndo - 1)),
            {
              workspace: this.workspace,
              labelZh: actionSummaryZh ? `AI 编辑：${actionSummaryZh}` : 'DeepSeek 自动拼装积木',
              timestamp: Date.now(),
            },
          ];
          this.future = [];
          this.workspace = incoming;
          this.compiled = compileWorkspaceAst(incoming);
          this.lastSyncedUpdatedAt = incoming.updatedAt;
          this.dirtyFromPreset = true;
          if (changedIds.length > 0) {
            this.flashHighlight(changedIds);
          }
          this.showUndoToast(
            actionSummaryZh ? `DeepSeek 已更新积木：${actionSummaryZh}` : 'DeepSeek 已更新积木画布',
          );
          this.emit();
        }
        return;
      }

      if (incoming.updatedAt !== this.lastSyncedUpdatedAt) {
        this.workspace = incoming;
        this.compiled = compileWorkspaceAst(incoming);
        this.emit();
      }
      return;
    }

    if (envelope.type === 'job_progress') {
      const nestedJob =
        payload.job && typeof payload.job === 'object'
          ? (payload.job as QueueJobRecord)
          : typeof payload.jobId === 'string'
            ? (payload as unknown as QueueJobRecord)
            : null;
      if (!nestedJob) return;

      this.upsertJobRecord(nestedJob);
      if (
        nestedJob.status === 'running' ||
        nestedJob.status === 'submitting' ||
        nestedJob.status === 'succeeded' ||
        this.selectedStageJobId === null
      ) {
        this.selectedStageJobId = nestedJob.jobId;
        this.selectedImageIndex = 0;
      }
      if (nestedJob.status === 'succeeded' && this.livePreview?.jobId === nestedJob.jobId) {
        this.livePreview = null;
      }
      const nextHealth: HealthSnapshotPayload = {
        ...this.health,
        ...(typeof payload.backendState === 'string'
          ? { backendState: payload.backendState as HealthSnapshotPayload['backendState'] }
          : {}),
        ...(typeof payload.queueDepth === 'number' ? { queueDepth: payload.queueDepth } : {}),
        ...(typeof payload.idleQueueDepth === 'number'
          ? { idleQueueDepth: payload.idleQueueDepth }
          : {}),
      };
      this.health = nextHealth;
      this.emit();
      return;
    }

    if (
      envelope.type === 'preview_frame' &&
      typeof payload.jobId === 'string' &&
      typeof payload.previewDataUrl === 'string'
    ) {
      const jobId = payload.jobId;
      const step = typeof payload.step === 'number' ? payload.step : 0;
      const totalSteps = typeof payload.totalSteps === 'number' ? payload.totalSteps : 12;
      const previewDataUrl = payload.previewDataUrl;

      this.livePreview = {
        jobId,
        step,
        totalSteps,
        previewDataUrl,
        receivedAt: Date.now(),
      };
      const existing = this.jobs.find((j) => j.jobId === jobId);
      if (existing) {
        this.upsertJobRecord({
          ...existing,
          progressStep: step > 0 ? step : existing.progressStep,
          totalSteps: totalSteps > 0 ? totalSteps : existing.totalSteps,
          previewDataUrl,
        });
      }
      this.selectedStageJobId = jobId;
      this.emit();
      return;
    }

    if (envelope.type === 'vram_purged') {
      this.flashStatus('已自动释放显存与页文件缓存 (Auto-Purge)');
      this.emit();
      return;
    }

    if (envelope.type === 'watchdog_deadlock') {
      const deadlockedJob =
        payload.job && typeof payload.job === 'object' ? (payload.job as QueueJobRecord) : null;
      if (deadlockedJob) {
        this.upsertJobRecord(deadlockedJob);
        this.selectedStageJobId = deadlockedJob.jobId;
      }
      const offer = payload.recoveryOffer as DeadlockRecoveryOffer | undefined;
      if (offer) {
        this.recoveryOffers = [
          offer,
          ...this.recoveryOffers.filter((item) => item.jobId !== offer.jobId),
        ];
      }
      this.health = {
        ...this.health,
        backendState: 'ready_idle',
      };
      this.flashStatus('检测到静默死锁，已触发 8s 重启并禁止同 Seed 重排');
      this.emit();
      return;
    }

    if (envelope.type === 'lora_candidates') {
      const incoming = payload as Partial<LoraSearchResultPayload>;
      const candidates = Array.isArray(incoming.candidates) ? incoming.candidates : [];
      const fromAgent = incoming.origin === 'agent_tool';
      this.lora = {
        ...this.lora,
        ...(typeof incoming.query === 'string' ? { query: incoming.query } : {}),
        ...(typeof incoming.domesticOnly === 'boolean'
          ? { domesticOnly: incoming.domesticOnly }
          : {}),
        ...(incoming.proxyProbe ? { proxyProbe: incoming.proxyProbe } : {}),
        ...(Array.isArray(incoming.localMatches) ? { localMatches: incoming.localMatches } : {}),
        candidates,
        ...(Array.isArray(incoming.searchedSources)
          ? { searchedSources: incoming.searchedSources }
          : {}),
        ...(Array.isArray(incoming.sourceErrors) ? { sourceErrors: incoming.sourceErrors } : {}),
        searchedAt:
          typeof incoming.searchedAt === 'string'
            ? incoming.searchedAt
            : new Date().toISOString(),
        isSearching: false,
        lastErrorZh: null,
        unreadAgentPushCount:
          fromAgent && !this.lora.open
            ? Math.max(1, candidates.length)
            : this.lora.unreadAgentPushCount,
      };
      if (fromAgent) {
        this.flashStatus(
          candidates.length > 0
            ? `DeepSeek 推送 ${candidates.length} 个候选 LoRA 至确认抽屉（需人工核对封面后下载）`
            : 'DeepSeek 已完成 LoRA 检索与 1500ms 代理探测',
        );
      }
      this.emit();
      return;
    }

    if (
      envelope.type === 'lora_download_progress' &&
      typeof payload.candidateId === 'string'
    ) {
      const progress = payload as unknown as LoraDownloadProgressPayload;
      const mappedState =
        progress.status === 'completed'
          ? 'installed'
          : progress.status === 'failed'
            ? 'failed'
            : progress.status;
      this.lora = {
        ...this.lora,
        downloadsByCandidateId: {
          ...this.lora.downloadsByCandidateId,
          [progress.candidateId]: progress,
        },
        candidates: this.lora.candidates.map((c) =>
          c.candidateId === progress.candidateId
            ? {
                ...c,
                downloadState: mappedState,
                ...(progress.relativeLoraPath ? { installedRelPath: progress.relativeLoraPath } : {}),
                ...(progress.mountedBlockId ? { installedBlockId: progress.mountedBlockId } : {}),
                ...(progress.errorZh ? { downloadErrorZh: progress.errorZh } : {}),
              }
            : c,
        ),
      };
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
