import { compileWorkspaceAst } from '../../compiler/index.js';
import {
  buildPresetWorkspaceAst,
  inferWorkspaceChainArch,
  type BlockModuleCategory,
  type CompileOutput,
  type CustomStylePresetRecord,
  type DeadlockRecoveryOffer,
  type HealthSnapshotPayload,
  type HostCapabilities,
  type ModelArch,
  type QueueJobRecord,
  type ScratchWorkspaceAst,
  type SlotSnapCheckResult,
} from '../../shared/index.js';
import {
  getDefaultClientRuntimeBridge,
  resolveRuntimeAssetUrl,
  type ClientRuntimeBridge,
} from '../runtime-bridge.js';
import type {
  UndoHistoryEntry,
  UndoToastNotice,
  RejectedSnapFeedback,
  IdlePolicyView,
  SseConnectionState,
  LivePreviewFrame,
  AwaitingApprovalNotice,
  LoraDrawerState,
  TrainingDrawerState,
  HostSettingsDrawerState,
  EnvDrawerState,
  WorkflowDoctorDrawerState,
  GalleryDrawerState,
  StageCompareState,
  InpaintMaskModalState,
  BatchSweepDrawerState,
  WorkspaceConflictDraft,
  StudioStoreSnapshot,
  StudioTransport,
  CreateStudioStoreOptions,
} from './studio-types.js';
import {
  readLearningModePreference,
  DEFAULT_MAX_UNDO,
  DEFAULT_REJECT_MS,
  DEFAULT_UNDO_TOAST_MS,
  inferActivePresetId,
  createDefaultHealth,
  DEFAULT_IDLE_STATE,
  DEFAULT_LORA_STATE,
  DEFAULT_TRAINING_STATE,
  DEFAULT_WORKFLOW_DOCTOR_STATE,
  DEFAULT_GALLERY_STATE,
  DEFAULT_STAGE_COMPARE_STATE,
  DEFAULT_INPAINT_MODAL_STATE,
  DEFAULT_SWEEP_STATE,
  DEFAULT_ENV_STATE,
  DEFAULT_HOST_SETTINGS_STATE,
} from './studio-defaults.js';
import { createHostTransport } from './host-transport.js';

export abstract class WorkspaceState {
  protected abstract reconcileLoraTrendingForWorkspaceArchChange(prevArch: ModelArch): void;

  protected readonly listeners = new Set<() => void>();
  protected readonly maxUndo: number;
  protected readonly rejectFeedbackMs: number;
  protected readonly undoToastMs: number;
  protected readonly runtimeBridge: ClientRuntimeBridge;
  protected readonly transport: StudioTransport;
  protected readonly now: () => number;
  protected loraTrendingReqSeq = 0;

  protected workspace: ScratchWorkspaceAst;
  protected compiled: CompileOutput;
  protected past: UndoHistoryEntry[] = [];
  protected future: UndoHistoryEntry[] = [];
  protected undoToast: UndoToastNotice | null = null;
  protected selectedBlockId: string | null = 'prompt_pos_1';
  protected highlightedBlockIds: readonly string[] = [];
  protected rejectedFeedback: RejectedSnapFeedback | null = null;
  protected zoom = 1.0;
  protected paletteCategory: BlockModuleCategory | 'all' = 'all';
  protected health: HealthSnapshotPayload;
  protected jobs: readonly QueueJobRecord[] = [];
  protected recoveryOffers: readonly DeadlockRecoveryOffer[] = [];
  protected idleState: IdlePolicyView = DEFAULT_IDLE_STATE;
  protected sseStatus: SseConnectionState = 'idle';
  protected isSubmitting = false;
  protected statusMessageZh: string | null = null;
  protected focusPromptBlockId: string | null = null;
  protected dirtyFromPreset = false;
  protected customMacros: import('../../shared/types.js').CustomMacroRecord[] = [];
  protected dependencyHint?:string;
  protected customPresets: readonly CustomStylePresetRecord[] = [];
  protected selectedStageJobId: string | null = null;
  protected selectedGalleryEntryId: string | null = null;
  protected selectedImageIndex = 0;
  protected livePreview: LivePreviewFrame | null = null;
  protected pipStageOpen = false;
  protected popoutGuideNoticeZh: string | null;
  protected awaitingApprovalNotice: AwaitingApprovalNotice | null = null;
  protected lora: LoraDrawerState = DEFAULT_LORA_STATE;
  protected training: TrainingDrawerState = DEFAULT_TRAINING_STATE;
  protected env: EnvDrawerState = DEFAULT_ENV_STATE;
  protected workflowDoctor: WorkflowDoctorDrawerState = DEFAULT_WORKFLOW_DOCTOR_STATE;
  protected storyboard?:import('../../shared/types.js').StoryboardState;
  protected gallery: GalleryDrawerState = DEFAULT_GALLERY_STATE;
  protected stageCompare: StageCompareState = DEFAULT_STAGE_COMPARE_STATE;
  protected inpaintModal: InpaintMaskModalState = DEFAULT_INPAINT_MODAL_STATE;
  protected sweep: BatchSweepDrawerState = DEFAULT_SWEEP_STATE;
  protected learningMode: boolean;
  protected lastTier: Exclude<import('../../shared/types.js').LearningTier,'pro_compact'> = 'beginner_colloquial';
  protected hostCapabilities: HostCapabilities;
  protected lastServerHostCapabilities: HostCapabilities | null = null;
  protected loadedRecipeContext: {
    readonly recipePath: string;
    readonly workspaceId: string;
  } | null = null;
  protected hostSettings: HostSettingsDrawerState = DEFAULT_HOST_SETTINGS_STATE;

  protected noticeSeq = 0;
  protected rejectTimer: ReturnType<typeof setTimeout> | null = null;
  protected undoToastTimer: ReturnType<typeof setTimeout> | null = null;
  protected highlightTimer: ReturnType<typeof setTimeout> | null = null;
  protected statusTimer: ReturnType<typeof setTimeout> | null = null;
  protected syncTimer: ReturnType<typeof setTimeout> | null = null;
  protected lastSyncedUpdatedAt: string | null = null;
  protected syncedBaselineWorkspace: ScratchWorkspaceAst;
  protected syncedBaselineRevision = 0;
  protected latestAuthoritativeHostSnapshot: {
    readonly workspace: ScratchWorkspaceAst;
    readonly revision: number;
  } | null = null;
  protected pendingEditBaseRevision: number | null = null;
  protected conflictDraft: WorkspaceConflictDraft | null = null;
  protected hostWorkspaceRevision = 0;
  protected localWorkspaceVersion = 0;
  protected localUserEditSeq = 0;
  protected lastSyncedUserEditSeq = 0;
  protected lastUserCanvasEditVersion = 0;
  protected lastStageSelectionEditVersion = 0;
  protected stageSelectionVersion = 0;
  protected inpaintSessionSeq = 0;
  protected refineRequestSeq = 0;
  protected activeRefineRequestCount = 0;
  protected pendingWorkspaceSyncCount = 0;
  protected pendingRecoveryAfterInflightSync = false;
  protected pendingAgentUpdateNotice: {
    readonly revision: number;
    readonly changedBlockIds: readonly string[];
    readonly actionSummaryZh?: string;
  } | null = null;
  protected syncAttemptSeq = 0;
  protected activeConnections = 0;
  protected closeEventStream: (() => void) | null = null;
  protected cachedSnapshot: StudioStoreSnapshot;

  constructor(options: CreateStudioStoreOptions = {}) {
    this.popoutGuideNoticeZh = null;
    this.maxUndo = options.maxUndoHistory ?? DEFAULT_MAX_UNDO;
    this.rejectFeedbackMs = options.rejectFeedbackMs ?? DEFAULT_REJECT_MS;
    this.undoToastMs = options.undoToastMs ?? DEFAULT_UNDO_TOAST_MS;
    this.runtimeBridge = options.runtimeBridge ?? getDefaultClientRuntimeBridge();
    this.hostCapabilities = { ...this.runtimeBridge.capabilities };
    this.transport = options.transport ?? createHostTransport(this.runtimeBridge);
    this.now = options.now ?? (() => Date.now());
    this.customPresets = options.initialCustomPresets ? [...options.initialCustomPresets] : [];
    this.learningMode = options.initialLearningMode ?? readLearningModePreference();
    this.workspace =
      options.initialWorkspace ??
      buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'review_first',
        tier: 'balanced_864p',
      });
    this.syncedBaselineWorkspace = this.workspace;
    this.health = createDefaultHealth(this.workspace);
    this.compiled = this.compileForDevice(this.workspace);
    this.cachedSnapshot = this.buildSnapshot();
  }

  getRuntimeBridge(): ClientRuntimeBridge {
    return this.runtimeBridge;
  }

  protected mergeHostCapabilities(incoming: HostCapabilities): HostCapabilities {
    this.lastServerHostCapabilities = { ...incoming };
    const bridgeCaps = this.runtimeBridge.capabilities;
    if (bridgeCaps.platform === 'dsh') {
      return { ...incoming };
    }
    const canSendChat = typeof this.runtimeBridge.sendPathToConversation === 'function';
    return {
      platform: incoming.platform,
      showBuiltinSettingsTab: Boolean(
        bridgeCaps.showBuiltinSettingsTab || incoming.showBuiltinSettingsTab,
      ),
      supportsNativeFloat: Boolean(bridgeCaps.supportsNativeFloat && incoming.supportsNativeFloat),
      supportsBrowserPopout: Boolean(
        bridgeCaps.supportsBrowserPopout && incoming.supportsBrowserPopout,
      ),
      supportsChatBridge: Boolean(
        bridgeCaps.supportsChatBridge && incoming.supportsChatBridge && canSendChat,
      ),
    };
  }

  protected recomputeHostCapabilities(): HostCapabilities {
    if (this.lastServerHostCapabilities) {
      return this.mergeHostCapabilities(this.lastServerHostCapabilities);
    }
    const bridgeCaps = this.runtimeBridge.capabilities;
    if (bridgeCaps.platform === 'dsh') {
      return { ...bridgeCaps };
    }
    const canSendChat = typeof this.runtimeBridge.sendPathToConversation === 'function';
    return {
      ...bridgeCaps,
      supportsChatBridge: Boolean(bridgeCaps.supportsChatBridge && canSendChat),
    };
  }

  updateRuntimeBridgeCapabilities(patch: Partial<HostCapabilities>): void {
    const nextBridgeCaps: HostCapabilities = {
      ...this.runtimeBridge.capabilities,
      ...patch,
    };
    (this.runtimeBridge as { capabilities: HostCapabilities }).capabilities = nextBridgeCaps;
    this.hostCapabilities = this.recomputeHostCapabilities();
    this.emit();
  }

  setLoadedRecipeContext(
    context: { readonly recipePath: string; readonly workspaceId?: string } | null,
  ): void {
    const recipePath = context?.recipePath?.trim();
    if (!recipePath) {
      this.loadedRecipeContext = null;
      return;
    }
    this.loadedRecipeContext = {
      recipePath,
      workspaceId: context?.workspaceId?.trim() || '',
    };
  }

  getActiveLoadedRecipePath(workspaceId?: string | null): string | undefined {
    if (!this.loadedRecipeContext) return undefined;
    const targetWorkspaceId = workspaceId?.trim() || this.workspace.workspaceId;
    if (
      this.loadedRecipeContext.workspaceId &&
      targetWorkspaceId &&
      this.loadedRecipeContext.workspaceId !== targetWorkspaceId
    ) {
      return undefined;
    }
    return this.loadedRecipeContext.recipePath;
  }

  async sendArtworkToConversation(input: {
    readonly title: string;
    readonly imageUrl?: string | null;
    readonly recipePath?: string | null;
    readonly workspaceId?: string | null;
    readonly seed?: number;
    readonly arch?: string;
    readonly tier?: string;
    readonly totalSteps?: number;
    readonly baseModelName?: string;
    readonly loraNames?: readonly string[];
    readonly positivePromptPreview?: string;
  }): Promise<boolean> {
    if (
      !this.hostCapabilities.supportsChatBridge ||
      typeof this.runtimeBridge.sendPathToConversation !== 'function'
    ) {
      return false;
    }

    let resolvedImagePath: string | undefined;
    if (input.imageUrl && this.transport.resolveMediaDiskPath) {
      try {
        const diskPath = await this.transport.resolveMediaDiskPath(input.imageUrl);
        if (diskPath) resolvedImagePath = diskPath;
      } catch {
        // Best-effort path lookup; still deliver recipe summary text even when file path is unavailable
      }
    }

    const effectiveRecipePath =
      input.recipePath?.trim() || this.getActiveLoadedRecipePath(input.workspaceId);

    const lines: string[] = [`【Comfy 积木工坊】${input.title.trim() || '当前作品'}`];
    const metaParts: string[] = [];
    if (input.arch) metaParts.push(`架构: ${input.arch}`);
    if (input.tier) metaParts.push(`档位: ${input.tier}`);
    if (typeof input.totalSteps === 'number' && input.totalSteps > 0) {
      metaParts.push(`步数: ${input.totalSteps}`);
    }
    if (typeof input.seed === 'number' && Number.isFinite(input.seed)) {
      metaParts.push(`Seed: ${input.seed}`);
    }
    if (metaParts.length > 0) lines.push(metaParts.join(' · '));
    if (input.baseModelName?.trim()) lines.push(`底模: ${input.baseModelName.trim()}`);
    if (input.loraNames && input.loraNames.length > 0) {
      lines.push(`LoRA: ${input.loraNames.join(', ')}`);
    }
    if (resolvedImagePath) lines.push(`图像路径: ${resolvedImagePath}`);
    if (effectiveRecipePath) lines.push(`配方路径: ${effectiveRecipePath}`);
    if (input.positivePromptPreview?.trim()) {
      const compactPrompt = input.positivePromptPreview.trim().replace(/\s+/g, ' ').slice(0, 260);
      lines.push(`正向提示词摘要: ${compactPrompt}`);
    }

    try {
      await this.runtimeBridge.sendPathToConversation({
        title: input.title.trim() || '当前作品',
        ...(resolvedImagePath ? { imagePath: resolvedImagePath } : {}),
        ...(effectiveRecipePath ? { recipePath: effectiveRecipePath } : {}),
        ...(typeof input.seed === 'number' && Number.isFinite(input.seed)
          ? { seed: input.seed }
          : {}),
        summaryText: lines.join('\n'),
      });
      this.flashStatus('已发送纯文本路径与配方摘要至当前对话');
      return true;
    } catch (err) {
      this.flashStatus(
        err instanceof Error && err.message ? `发送至对话失败：${err.message}` : '发送至对话失败',
      );
      return false;
    }
  }

  resolveAssetUrl(rawUrl: string | null | undefined): string {
    return resolveRuntimeAssetUrl(this.runtimeBridge, rawUrl);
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

  protected buildSnapshot(): StudioStoreSnapshot {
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
      activePresetId: inferActivePresetId(this.workspace, this.customPresets),
      customPresets: this.customPresets,
      customMacros:this.customMacros,dependencyHint:this.dependencyHint,
      selectedStageJobId: this.selectedStageJobId,
      selectedGalleryEntryId: this.selectedGalleryEntryId,
      selectedImageIndex: this.selectedImageIndex,
      localWorkspaceVersion: this.localWorkspaceVersion,
      hostWorkspaceRevision: this.hostWorkspaceRevision,
      stageSelectionVersion: this.stageSelectionVersion,
      conflictDraft: this.conflictDraft,
      livePreview: this.livePreview,
      pipStageOpen: this.pipStageOpen,
      popoutGuideNoticeZh: this.popoutGuideNoticeZh,
      awaitingApprovalNotice: this.awaitingApprovalNotice,
      lora: this.lora,
      training: this.training,
      env: this.env,
      workflowDoctor: this.workflowDoctor,
      storyboard:this.storyboard,
      gallery: this.gallery,
      stageCompare: this.stageCompare,
      inpaintModal: this.inpaintModal,
      sweep: this.sweep,
      learningMode: this.learningMode,
      learningTier: this.learningMode ? this.lastTier : 'pro_compact',
      hostCapabilities: this.hostCapabilities,
      hostSettings: this.hostSettings,
    };
  }

  protected emit(): void {
    this.cachedSnapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      listener();
    }
  }

  protected flashHighlight(blockIds: readonly string[]): void {
    this.highlightedBlockIds = blockIds;
    if (this.highlightTimer) clearTimeout(this.highlightTimer);
    this.highlightTimer = setTimeout(() => {
      this.highlightTimer = null;
      this.highlightedBlockIds = [];
      this.emit();
    }, 900);
  }

  notifyStatus(messageZh: string): void {
    this.flashStatus(messageZh);
    this.emit();
  }

  protected flashStatus(messageZh: string): void {
    this.statusMessageZh = messageZh;
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.statusMessageZh = null;
      this.emit();
    }, 3200);
  }

  protected showUndoToast(messageZh: string): void {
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

  protected compileForDevice(ws:ScratchWorkspaceAst) {
    const remote=this.health.remoteCompute;
    return compileWorkspaceAst(ws,remote?.connected ? {vramGb:remote.vramTotalBytes/2**30,backend:remote.backend}:undefined);
  }

  protected commitWorkspace(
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
    const prevArch = inferWorkspaceChainArch(this.workspace);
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
    this.localWorkspaceVersion += 1;
    this.localUserEditSeq += 1;
    this.compiled = this.compileForDevice(nextAst);
    this.rejectedFeedback = null;
    if (options.markDirty !== undefined) {
      this.dirtyFromPreset = options.markDirty;
      if (options.markDirty) {
        this.lastUserCanvasEditVersion = this.localWorkspaceVersion;
      }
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
    this.reconcileLoraTrendingForWorkspaceArchChange(prevArch);
    this.emit();
  }

  undo(): boolean {
    const previous = this.past[this.past.length - 1];
    if (!previous) return false;
    const prevArch = inferWorkspaceChainArch(this.workspace);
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
    this.localWorkspaceVersion += 1;
    this.localUserEditSeq += 1;
    this.compiled = this.compileForDevice(this.workspace);
    this.undoToast = null;
    this.scheduleWorkspaceSync(this.workspace);
    this.reconcileLoraTrendingForWorkspaceArchChange(prevArch);
    this.flashStatus(`已撤销：${previous.labelZh}`);
    this.emit();
    return true;
  }

  redo(): boolean {
    const nextEntry = this.future[this.future.length - 1];
    if (!nextEntry) return false;
    const prevArch = inferWorkspaceChainArch(this.workspace);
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
    this.localWorkspaceVersion += 1;
    this.localUserEditSeq += 1;
    this.compiled = this.compileForDevice(this.workspace);
    this.scheduleWorkspaceSync(this.workspace);
    this.reconcileLoraTrendingForWorkspaceArchChange(prevArch);
    this.flashStatus(`已重做：${nextEntry.labelZh}`);
    this.emit();
    return true;
  }

  protected abstract scheduleWorkspaceSync(
    ast: ScratchWorkspaceAst,
    options?: { readonly preserveDraftOnFailure?: boolean },
  ): void;
}
