import { compileWorkspaceAst, resolveHardwareTierId } from '../../compiler/index.js';
import {
  HARDWARE_TIER_PRESETS,
  QUICK_STYLE_PRESETS,
  SCRATCH_SVG_GEOMETRY,
  buildPresetWorkspaceAst,
  inferWorkspaceChainArch,
  type BlockKind,
  type BlockModuleCategory,
  type BlockParamValue,
  type CompileOutput,
  type CustomStylePresetRecord,
  type DeadlockRecoveryOffer,
  type ExecutionGateMode,
  type HardwareTierId,
  type HealthSnapshotPayload,
  type HostCapabilities,
  type ModelArch,
  type QueueJobRecord,
  type QuickStylePresetId,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
  type SlotSnapCheckResult,
  type StagePopoutInfoPayload,
} from '../../shared/index.js';
import {
  getDefaultClientRuntimeBridge,
  resolveRuntimeAssetUrl,
  type ClientRuntimeBridge,
} from '../runtime-bridge.js';
import {
  addDetachedDraftBlock,
  applyWorkspaceQuickPreset,
  autoFixGuardrailDiagnostics,
  bindPortConnection,
  detachBlockToDraft,
  insertBlockAfter,
  isWorkspaceSmartCompact,
  moveBlockAfter,
  removeBlockFromWorkspace,
  setSmartCompactWorkspace,
  setWorkspaceGateMode,
  setWorkspaceHardwareTier,
  toggleBlockCollapsed,
  toggleBlockDisabled,
  updateBlockParam,
  type AstMutationResult,
  type CreateBlockOptions,
} from './workspace-ops.js';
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
  writeLearningModePreference,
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
import { reconcileWorkspaceEditsFromBaseline } from './workspace-reconcile.js';
import { createHostTransport } from './host-transport.js';

export abstract class WorkspaceStore {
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
  private lastTier: Exclude<import('../../shared/types.js').LearningTier,'pro_compact'> = 'beginner_colloquial';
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

  async syncWorkspaceFromHost(): Promise<void> {
    if (!this.transport.fetchWorkspace) return;
    try {
      const data = await this.transport.fetchWorkspace();
      if (!data?.workspace) return;
      const rev =
        typeof data.workspaceRevision === 'number' && data.workspaceRevision > 0
          ? data.workspaceRevision
          : null;
      const outcome = this.reconcileIncomingAuthoritativeWorkspace(
        data.workspace,
        rev,
        'snapshot',
      );
      if (outcome === 'adopted' || outcome === 'merged' || outcome === 'conflict_draft') {
        this.emit();
      }
    } catch {
      // Best-effort refresh; SSE remains the authoritative live stream
    }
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

  protected recordHostRevision(rev: unknown): void {
    if (typeof rev === 'number' && Number.isFinite(rev) && rev > 0) {
      this.hostWorkspaceRevision = Math.max(this.hostWorkspaceRevision, rev);
    }
  }

  /**
   * W3R-03 / W3R-09 / W3R-10: Always store the highest-revision authoritative Host AST and revision
   * as an atomic pair so an in-flight PUT or slow GET can NEVER combine an older AST with a newer revision.
   */
  protected recordAuthoritativeHostSnapshot(
    workspace: ScratchWorkspaceAst,
    rev: unknown,
  ): void {
    if (typeof rev === 'number' && Number.isFinite(rev) && rev > 0) {
      if (
        !this.latestAuthoritativeHostSnapshot ||
        rev > this.latestAuthoritativeHostSnapshot.revision ||
        (rev === this.latestAuthoritativeHostSnapshot.revision &&
          workspace.updatedAt !== this.latestAuthoritativeHostSnapshot.workspace.updatedAt)
      ) {
        this.latestAuthoritativeHostSnapshot = { workspace, revision: rev };
      }
      this.hostWorkspaceRevision = Math.max(
        this.hostWorkspaceRevision,
        this.latestAuthoritativeHostSnapshot.revision,
      );
    }
  }

  protected adoptAuthoritativeWorkspace(
    nextAst: ScratchWorkspaceAst,
    options?: {
      readonly compiled?: CompileOutput;
      readonly workspaceRevision?: number;
      readonly markSynced?: boolean;
      readonly updateBaseline?: boolean;
      readonly clearPendingBase?: boolean;
      readonly recordAuthoritative?: boolean;
    },
  ): void {
    const prevArch = inferWorkspaceChainArch(this.workspace);
    this.workspace = nextAst;
    this.localWorkspaceVersion += 1;
    this.compiled = options?.compiled ?? this.compileForDevice(nextAst);
    if (options?.markSynced !== false) {
      this.lastSyncedUpdatedAt = nextAst.updatedAt;
    }
    if (options?.recordAuthoritative !== false) {
      this.recordAuthoritativeHostSnapshot(nextAst, options?.workspaceRevision);
    } else {
      this.recordHostRevision(options?.workspaceRevision);
    }
    if (options?.updateBaseline !== false) {
      this.syncedBaselineWorkspace = nextAst;
      this.lastSyncedUserEditSeq = this.localUserEditSeq;
      if (
        typeof options?.workspaceRevision === 'number' &&
        Number.isFinite(options.workspaceRevision) &&
        options.workspaceRevision > 0
      ) {
        this.syncedBaselineRevision = options.workspaceRevision;
      }
    }
    if (options?.clearPendingBase !== false) {
      this.pendingEditBaseRevision = null;
    }
    this.reconcileLoraTrendingForWorkspaceArchChange(prevArch);
  }

  protected hasUncommittedLocalWorkspaceEdits(): boolean {
    return (
      this.localUserEditSeq !== this.lastSyncedUserEditSeq &&
      this.workspace !== this.syncedBaselineWorkspace
    );
  }

  /**
   * W3R-03 / W3R-10 / W3R6-05: Unified authoritative workspace reconciliation for `snapshot`
   * (including SSE reconnect), regular `workspace_updated`, and `agent_tool` envelopes.
   * ALWAYS persists the highest-revision `(AST, revision)` pair FIRST (before dirty / undo-history /
   * in-flight checks), then adopts, 3-way merges, defers, or preserves `conflictDraft`.
   */
  protected reconcileIncomingAuthoritativeWorkspace(
    incoming: ScratchWorkspaceAst,
    incomingRev: number | null,
    kind: 'snapshot' | 'workspace_updated',
    preserveDraftOnFailure = false,
  ): 'ignored' | 'deferred' | 'adopted' | 'merged' | 'conflict_draft' {
    const prevHostRev = this.hostWorkspaceRevision;
    if (incomingRev !== null && prevHostRev > 0 && incomingRev < prevHostRev) {
      return 'ignored';
    }
    if (incomingRev !== null && incomingRev > 0) {
      this.recordAuthoritativeHostSnapshot(incoming, incomingRev);
    }

    if (incomingRev === null) {
      if (
        this.syncTimer !== null ||
        this.pendingWorkspaceSyncCount > 0 ||
        this.activeRefineRequestCount > 0
      ) {
        return 'deferred';
      }
      if (
        this.lastSyncedUpdatedAt &&
        Date.parse(incoming.updatedAt) < Date.parse(this.lastSyncedUpdatedAt)
      ) {
        return 'ignored';
      }
      if (
        this.inpaintModal.open &&
        this.inpaintModal.refineContext &&
        this.workspace.gateMode === 'review_first' &&
        incoming.gateMode === 'auto_run'
      ) {
        return 'ignored';
      }
      if (kind === 'snapshot' && (this.dirtyFromPreset || this.past.length > 0)) {
        return 'ignored';
      }
    }

    if (
      this.syncTimer !== null ||
      this.pendingWorkspaceSyncCount > 0 ||
      this.activeRefineRequestCount > 0
    ) {
      if (this.inpaintModal.open && incomingRev !== null && incomingRev > prevHostRev) {
        this.localWorkspaceVersion += 1;
      }
      return 'deferred';
    }

    const isNewerThanSyncedBaseline =
      (incomingRev !== null && incomingRev > 0 && incomingRev > this.syncedBaselineRevision) ||
      (incoming.updatedAt !== this.syncedBaselineWorkspace.updatedAt &&
        incoming.updatedAt !== this.lastSyncedUpdatedAt);

    if (this.hasUncommittedLocalWorkspaceEdits()) {
      if (!isNewerThanSyncedBaseline) {
        if (incomingRev !== null && incomingRev > 0 && this.syncedBaselineRevision === 0) {
          this.syncedBaselineWorkspace = incoming;
          this.syncedBaselineRevision = incomingRev;
        }
        return 'ignored';
      }

      const merge = reconcileWorkspaceEditsFromBaseline(
        this.syncedBaselineWorkspace,
        this.workspace,
        incoming,
      );
      if (merge.ok && merge.mergedWorkspace) {
        const reconciledAst = merge.mergedWorkspace;
        this.adoptAuthoritativeWorkspace(reconciledAst, {
          workspaceRevision: incomingRev ?? undefined,
          updateBaseline: false,
          clearPendingBase: false,
          recordAuthoritative: false,
        });
        this.syncedBaselineWorkspace = incoming;
        if (incomingRev !== null && incomingRev > 0) {
          this.syncedBaselineRevision = incomingRev;
          this.pendingEditBaseRevision = incomingRev;
        }
        if (this.transport.putWorkspace) {
          this.scheduleWorkspaceSync(reconciledAst, { preserveDraftOnFailure });
        }
        return 'merged';
      }

      this.preserveConflictDraft({
        draftWorkspace: this.workspace,
        baselineWorkspace: this.syncedBaselineWorkspace,
        hostWorkspace: incoming,
        hostRevision: incomingRev ?? this.syncedBaselineRevision,
        conflictingFields:
          merge.conflictingFields.length > 0
            ? merge.conflictingFields
            : ['workspace.concurrent_conflict'],
        reasonZh:
          merge.conflictingFields.length > 0
            ? `重连同步检测到同字段冲突（${merge.conflictingFields.join(', ')}），已采纳后端最新画布并完整保留您的本地草稿（可一键恢复）`
            : '重连同步检测到画布更新冲突，已采纳后端最新画布并保留您的本地草稿（可一键恢复）',
      });
      return 'conflict_draft';
    }

    if (
      incoming.updatedAt !== this.lastSyncedUpdatedAt ||
      (incomingRev !== null && incomingRev > 0 && incomingRev > this.syncedBaselineRevision) ||
      (incomingRev !== null && incomingRev > prevHostRev)
    ) {
      this.adoptAuthoritativeWorkspace(incoming, {
        workspaceRevision: incomingRev ?? undefined,
      });
      return 'adopted';
    }
    if (incomingRev !== null && incomingRev > 0) {
      this.syncedBaselineWorkspace = incoming;
      this.syncedBaselineRevision = Math.max(this.syncedBaselineRevision, incomingRev);
      this.lastSyncedUserEditSeq = this.localUserEditSeq;
    }
    return 'ignored';
  }

  protected applyAgentWorkspaceSideEffects(
    outcome: 'adopted' | 'merged' | 'conflict_draft',
    prevWorkspace: ScratchWorkspaceAst,
    notice: {
      readonly changedBlockIds: readonly string[];
      readonly actionSummaryZh?: string;
    },
  ): void {
    this.past = [
      ...this.past.slice(-(this.maxUndo - 1)),
      {
        workspace: prevWorkspace,
        labelZh: notice.actionSummaryZh ? `AI 编辑：${notice.actionSummaryZh}` : 'DeepSeek 自动拼装积木',
        timestamp: this.now(),
      },
    ];
    this.future = [];
    this.dirtyFromPreset = true;
    if (notice.changedBlockIds.length > 0) {
      this.flashHighlight(notice.changedBlockIds);
    }
    if (outcome === 'adopted') {
      this.showUndoToast(
        notice.actionSummaryZh ? `DeepSeek 已更新积木：${notice.actionSummaryZh}` : 'DeepSeek 已更新积木画布',
      );
    } else if (outcome === 'merged') {
      this.showUndoToast(
        notice.actionSummaryZh
          ? `已合并 DeepSeek 更新与本地编辑：${notice.actionSummaryZh}`
          : '已合并 DeepSeek 更新与本地编辑',
      );
    }
  }

  protected consumePendingAgentUpdateNotice(
    resolvedHostRev: number,
    outcome: 'adopted' | 'merged' | 'conflict_draft',
    prevWorkspace: ScratchWorkspaceAst,
  ): void {
    const notice = this.pendingAgentUpdateNotice;
    if (!notice) return;
    if (resolvedHostRev > 0 && notice.revision > 0 && resolvedHostRev < notice.revision) {
      return;
    }
    this.pendingAgentUpdateNotice = null;
    this.applyAgentWorkspaceSideEffects(outcome, prevWorkspace, notice);
  }

  protected saveRefineFailureRecoveryDraft(): void {
    const fallbackHostPair = this.latestAuthoritativeHostSnapshot;
    this.conflictDraft = {
      draftWorkspace: this.workspace,
      baselineWorkspace: this.syncedBaselineWorkspace,
      hostWorkspace: fallbackHostPair?.workspace ?? this.syncedBaselineWorkspace,
      hostRevision: fallbackHostPair?.revision ?? this.syncedBaselineRevision,
      conflictingFields: ['workspace.refine_gate_failed'],
      reasonZh: '进入精修失败，已保留您未同步的本地草稿（可一键恢复）',
      createdAt: new Date(this.now()).toISOString(),
    };
    this.emit();
  }

  /**
   * W3R6-06: Whenever an in-flight workspace PUT / preset sync finishes and drops `pendingWorkspaceSyncCount`
   * to zero, verify whether newer uncommitted local edits remain without an armed save timer (for example,
   * when an earlier PUT A was in flight while B's debounce timer was cancelled by a failed refine request).
   */
  protected flushDeferredRecoveryAfterSyncSettles(wasSupersededAttempt: boolean): void {
    if (
      this.pendingWorkspaceSyncCount !== 0 ||
      this.activeRefineRequestCount !== 0 ||
      this.syncTimer !== null ||
      this.conflictDraft !== null ||
      !this.hasUncommittedLocalWorkspaceEdits()
    ) {
      if (this.pendingWorkspaceSyncCount === 0 && !this.hasUncommittedLocalWorkspaceEdits()) {
        this.pendingRecoveryAfterInflightSync = false;
      }
      return;
    }
    const host = this.latestAuthoritativeHostSnapshot;
    if (
      host &&
      host.revision > this.syncedBaselineRevision &&
      (!this.pendingAgentUpdateNotice || host.revision >= this.pendingAgentUpdateNotice.revision)
    ) {
      const previous = this.workspace;
      const outcome = this.reconcileIncomingAuthoritativeWorkspace(
        host.workspace,
        host.revision,
        'workspace_updated',
        true,
      );
      if (outcome === 'merged' || outcome === 'adopted' || outcome === 'conflict_draft') {
        if (outcome === 'adopted' || outcome === 'conflict_draft') {
          this.pendingRecoveryAfterInflightSync = false;
        }
        this.consumePendingAgentUpdateNotice(host.revision, outcome, previous);
        this.emit();
        return;
      }
    }
    if (!this.pendingRecoveryAfterInflightSync && !wasSupersededAttempt) {
      return;
    }
    const preserveDraft = this.pendingRecoveryAfterInflightSync;
    this.pendingRecoveryAfterInflightSync = false;
    if (this.transport.putWorkspace) {
      this.scheduleWorkspaceSync(this.workspace, { preserveDraftOnFailure: preserveDraft });
    } else {
      this.saveRefineFailureRecoveryDraft();
    }
  }

  /**
   * W3R-08: Single unified stage selection mutator so manual switches, generation auto-select,
   * live preview SSE, deadlock events, and gallery deletion all deterministically bump
   * `stageSelectionVersion` whenever the stage's active artwork/index changes.
   */
  protected setStageSelection(next: {
    readonly jobId?: string | null;
    readonly galleryEntryId?: string | null;
    readonly imageIndex?: number;
    readonly markManualSelectEditVersion?: boolean;
    readonly forceBumpVersion?: boolean;
  }): boolean {
    const nextJobId = next.jobId !== undefined ? next.jobId : this.selectedStageJobId;
    const nextGalleryEntryId =
      next.galleryEntryId !== undefined ? next.galleryEntryId : this.selectedGalleryEntryId;
    const nextImageIndex =
      next.imageIndex !== undefined
        ? Math.max(0, Math.trunc(next.imageIndex))
        : this.selectedImageIndex;
    const changed =
      this.selectedStageJobId !== nextJobId ||
      this.selectedGalleryEntryId !== nextGalleryEntryId ||
      this.selectedImageIndex !== nextImageIndex;
    if (!changed && !next.forceBumpVersion) {
      return false;
    }
    this.selectedStageJobId = nextJobId;
    this.selectedGalleryEntryId = nextGalleryEntryId;
    this.selectedImageIndex = nextImageIndex;
    this.stageSelectionVersion += 1;
    if (next.markManualSelectEditVersion) {
      this.lastStageSelectionEditVersion = this.localWorkspaceVersion;
    }
    return true;
  }

  protected preserveConflictDraft(params: {
    readonly draftWorkspace: ScratchWorkspaceAst;
    readonly baselineWorkspace: ScratchWorkspaceAst;
    readonly hostWorkspace: ScratchWorkspaceAst;
    readonly hostRevision: number;
    readonly conflictingFields: readonly string[];
    readonly reasonZh: string;
  }): void {
    this.conflictDraft = {
      draftWorkspace: params.draftWorkspace,
      baselineWorkspace: params.baselineWorkspace,
      hostWorkspace: params.hostWorkspace,
      hostRevision: params.hostRevision,
      conflictingFields: [...params.conflictingFields],
      reasonZh: params.reasonZh,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.past = [
      ...this.past.slice(-(this.maxUndo - 1)),
      {
        workspace: params.draftWorkspace,
        labelZh: '冲突保留的本地草稿',
        timestamp: this.now(),
      },
    ];
    this.future = [];
    this.adoptAuthoritativeWorkspace(params.hostWorkspace, {
      workspaceRevision: params.hostRevision,
    });
    this.flashStatus(params.reasonZh);
  }

  restoreConflictDraft(): boolean {
    const draft = this.conflictDraft;
    if (!draft) return false;
    // Preserve Host's authoritative review_first lock when restoring a conflicted draft!
    const restoredAst =
      this.workspace.gateMode === 'review_first' && draft.draftWorkspace.gateMode === 'auto_run'
        ? setWorkspaceGateMode(draft.draftWorkspace, 'review_first')
        : draft.draftWorkspace;
    this.conflictDraft = null;
    if (restoredAst === this.workspace) {
      this.localWorkspaceVersion += 1;
      this.localUserEditSeq += 1;
      this.scheduleWorkspaceSync(this.workspace, { preserveDraftOnFailure: true });
    } else {
      this.commitWorkspace(restoredAst, '恢复冲突前本地草稿', { markDirty: true });
    }
    this.flashStatus('已恢复冲突前的本地草稿，正在按最新画布版本重新同步');
    this.emit();
    return true;
  }

  dismissConflictDraft(): void {
    if (!this.conflictDraft) return;
    this.conflictDraft = null;
    this.emit();
  }

  protected scheduleWorkspaceSync(
    ast: ScratchWorkspaceAst,
    options?: { readonly preserveDraftOnFailure?: boolean },
  ): void {
    this.lastSyncedUpdatedAt = ast.updatedAt;
    if (!this.transport.putWorkspace) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    // W3R-09: While an active refine request is orchestrating archive restore / review_first gate / reconciliation,
    // do not fire a racing debounced PUT (refine captures & reconciles all localUserEditSeq mutations itself).
    if (this.activeRefineRequestCount > 0) {
      this.syncTimer = null;
      return;
    }
    if (!options?.preserveDraftOnFailure) {
      this.pendingRecoveryAfterInflightSync = false;
    }
    // W3R-03: Capture baseRevision & edit baseline AST AT EDIT TIME from the PAIRED synced baseline
    // (NEVER from an unadopted newer `hostWorkspaceRevision`!), so a stale canvas can NEVER send a newer revision!
    const effectiveBaselineRev =
      this.syncedBaselineRevision > 0
        ? this.syncedBaselineRevision
        : this.latestAuthoritativeHostSnapshot
          ? 0
          : this.hostWorkspaceRevision;
    if (this.pendingEditBaseRevision === null && effectiveBaselineRev > 0) {
      this.pendingEditBaseRevision = effectiveBaselineRev;
    }
    const editBaseRevision =
      this.pendingEditBaseRevision ?? (effectiveBaselineRev > 0 ? effectiveBaselineRev : undefined);
    const editBaselineAst = this.syncedBaselineWorkspace;
    let expectedLocalVersion = this.localWorkspaceVersion;
    this.syncAttemptSeq += 1;
    let attemptId = this.syncAttemptSeq;

    const sendPutWithConflictReconcile = async (
      payloadAst: ScratchWorkspaceAst,
      baselineAst: ScratchWorkspaceAst,
      baseRev: number | undefined,
      retriesLeft: number,
    ): Promise<void> => {
      this.pendingWorkspaceSyncCount += 1;
      let wasSupersededAttempt = false;
      try {
        const res = await Promise.resolve(
          this.transport.putWorkspace?.(
            payloadAst,
            baseRev !== undefined ? { baseRevision: baseRev } : undefined,
          ),
        );
        if (!res || typeof res !== 'object') return;
        const resRev =
          typeof res.workspaceRevision === 'number' && Number.isFinite(res.workspaceRevision) && res.workspaceRevision > 0
            ? res.workspaceRevision
            : 0;
        if (res.workspace && resRev > 0) {
          this.recordAuthoritativeHostSnapshot(res.workspace, resRev);
        } else if (resRev > 0) {
          this.recordHostRevision(resRev);
        }

        if (res.ok === false && res.status === 409) {
          // Newer local edit already superseded this attempt
          if (attemptId !== this.syncAttemptSeq || this.localWorkspaceVersion !== expectedLocalVersion) {
            wasSupersededAttempt = true;
            return;
          }
          const latestPair =
            this.latestAuthoritativeHostSnapshot &&
            this.latestAuthoritativeHostSnapshot.revision >= resRev
              ? this.latestAuthoritativeHostSnapshot
              : res.workspace && resRev > 0
                ? { workspace: res.workspace, revision: resRev }
                : null;
          const latestHostAst = latestPair?.workspace ?? res.workspace;
          const latestHostRev =
            latestPair?.revision ?? (resRev > 0 ? resRev : this.syncedBaselineRevision);

          if (latestHostAst && retriesLeft > 0 && latestHostRev > 0) {
            // W3R-03: Replay ONLY the concrete local diff from `baselineAst` onto `latestHostAst`,
            // preserving the other side's edits on different blocks/fields!
            const prevWorkspaceBeforeMerge = this.workspace;
            const merge = reconcileWorkspaceEditsFromBaseline(baselineAst, payloadAst, latestHostAst);
            if (merge.ok && merge.mergedWorkspace) {
              const reconciledAst = merge.mergedWorkspace;
              // W3R-08 / W3R-10: Route in-place 409 reconciliation through adoptAuthoritativeWorkspace so
              // `localWorkspaceVersion` bumps (invalidating slow inpaint uploads) & LoRA arch reconciles!
              this.recordAuthoritativeHostSnapshot(latestHostAst, latestHostRev);
              this.adoptAuthoritativeWorkspace(reconciledAst, {
                workspaceRevision: latestHostRev,
                updateBaseline: false,
                clearPendingBase: false,
                recordAuthoritative: false,
              });
              this.syncedBaselineWorkspace = latestHostAst;
              this.syncedBaselineRevision = latestHostRev;
              this.pendingEditBaseRevision = latestHostRev;
              expectedLocalVersion = this.localWorkspaceVersion;
              this.consumePendingAgentUpdateNotice(latestHostRev, 'merged', prevWorkspaceBeforeMerge);
              this.emit();
              await sendPutWithConflictReconcile(
                reconciledAst,
                latestHostAst,
                latestHostRev,
                retriesLeft - 1,
              );
              return;
            }

            // Same-field conflict: preserve recoverable local draft instead of silently discarding!
            this.preserveConflictDraft({
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: latestHostAst,
              hostRevision: latestHostRev,
              conflictingFields: merge.conflictingFields,
              reasonZh: `检测到同字段编辑冲突（${merge.conflictingFields.join(', ')}），已同步后端最新画布并完整保留您的本地草稿（可一键恢复）`,
            });
            this.consumePendingAgentUpdateNotice(latestHostRev, 'conflict_draft', prevWorkspaceBeforeMerge);
            this.emit();
            return;
          }

          // Second consecutive 409 (or missing Host AST): preserve recoverable local draft!
          if (latestHostAst) {
            const prevWorkspaceBeforeConflict = this.workspace;
            this.preserveConflictDraft({
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: latestHostAst,
              hostRevision: latestHostRev,
              conflictingFields: ['workspace.concurrent_conflict'],
              reasonZh:
                res.error ??
                '画布连续版本冲突，已同步后端最新状态并保留您的本地草稿（可一键恢复后重试）',
            });
            this.consumePendingAgentUpdateNotice(
              latestHostRev,
              'conflict_draft',
              prevWorkspaceBeforeConflict,
            );
          } else {
            this.flashStatus(res.error ?? '画布版本冲突，本地草稿已保留，请重试保存');
          }
          this.emit();
          return;
        }

        if (res.ok !== false) {
          const syncedAst = res.workspace ?? payloadAst;
          if (resRev > 0) {
            this.recordAuthoritativeHostSnapshot(syncedAst, resRev);
          }

          // W3R-03 / W3R-10: Check whether a NEWER Host SSE snapshot arrived while this PUT was in flight!
          const effectiveCompareRev =
            resRev > 0 ? resRev : (baseRev ?? this.syncedBaselineRevision);
          const newerHost =
            this.latestAuthoritativeHostSnapshot &&
            this.latestAuthoritativeHostSnapshot.revision > effectiveCompareRev
              ? this.latestAuthoritativeHostSnapshot
              : null;

          if (newerHost) {
            // If another newer PUT is already in flight, let that newer attempt reconcile against `newerHost`.
            if (this.pendingWorkspaceSyncCount > 1) {
              wasSupersededAttempt = true;
              return;
            }
            // If a newer sync/adoption already settled `newerHost.revision` cleanly (or preserved conflictDraft),
            // do not re-reconcile or overwrite it when this delayed older PUT 200 arrives.
            if (
              this.syncedBaselineRevision >= newerHost.revision &&
              this.localUserEditSeq === this.lastSyncedUserEditSeq
            ) {
              return;
            }
            const hasNewerLocalEdits =
              attemptId !== this.syncAttemptSeq || this.localWorkspaceVersion !== expectedLocalVersion;
            const prevWorkspaceBeforeNewerHost = this.workspace;
            if (!hasNewerLocalEdits) {
              // No further local edits since our committed PUT -> immediately adopt the newer paired Host snapshot
              // (preserving B's edits AND triggering unified LoRA trending arch refresh!).
              this.adoptAuthoritativeWorkspace(newerHost.workspace, {
                workspaceRevision: newerHost.revision,
              });
              this.consumePendingAgentUpdateNotice(
                newerHost.revision,
                'adopted',
                prevWorkspaceBeforeNewerHost,
              );
              this.emit();
              return;
            }

            // Local user edited AGAIN while our older PUT 200 was delayed and newer SSE arrived!
            // `syncedAst` (what our PUT actually committed at `resRev`) is the exact common ancestor of
            // `this.workspace` (subsequent local edits) and `newerHost.workspace` (subsequent remote edits).
            if (this.syncTimer) {
              clearTimeout(this.syncTimer);
              this.syncTimer = null;
            }
            const merge = reconcileWorkspaceEditsFromBaseline(
              syncedAst,
              this.workspace,
              newerHost.workspace,
            );
            if (merge.ok && merge.mergedWorkspace && retriesLeft > 0) {
              const reconciledAst = merge.mergedWorkspace;
              this.adoptAuthoritativeWorkspace(reconciledAst, {
                workspaceRevision: newerHost.revision,
                updateBaseline: false,
                clearPendingBase: false,
                recordAuthoritative: false,
              });
              this.syncedBaselineWorkspace = newerHost.workspace;
              this.syncedBaselineRevision = newerHost.revision;
              this.pendingEditBaseRevision = newerHost.revision;
              this.syncAttemptSeq += 1;
              attemptId = this.syncAttemptSeq;
              expectedLocalVersion = this.localWorkspaceVersion;
              this.consumePendingAgentUpdateNotice(
                newerHost.revision,
                'merged',
                prevWorkspaceBeforeNewerHost,
              );
              this.emit();
              await sendPutWithConflictReconcile(
                reconciledAst,
                newerHost.workspace,
                newerHost.revision,
                retriesLeft - 1,
              );
              return;
            }

            // Unmergeable local edit against newer Host snapshot -> preserve recoverable conflictDraft & adopt newer Host!
            this.preserveConflictDraft({
              draftWorkspace: this.workspace,
              baselineWorkspace: syncedAst,
              hostWorkspace: newerHost.workspace,
              hostRevision: newerHost.revision,
              conflictingFields:
                merge.conflictingFields.length > 0
                  ? merge.conflictingFields
                  : ['workspace.concurrent_conflict'],
              reasonZh:
                merge.conflictingFields.length > 0
                  ? `检测到并发同字段冲突（${merge.conflictingFields.join(', ')}），已采纳后端最新画布并完整保留您的本地草稿（可一键恢复）`
                  : '检测到并发画布更新冲突，已采纳后端最新画布并保留您的本地草稿（可一键恢复）',
            });
            this.consumePendingAgentUpdateNotice(
              newerHost.revision,
              'conflict_draft',
              prevWorkspaceBeforeNewerHost,
            );
            this.emit();
            return;
          }

          if (attemptId === this.syncAttemptSeq && this.localWorkspaceVersion === expectedLocalVersion) {
            const prevRev = this.hostWorkspaceRevision;
            this.syncedBaselineWorkspace = syncedAst;
            if (resRev > 0) {
              this.syncedBaselineRevision = resRev;
            }
            this.lastSyncedUserEditSeq = this.localUserEditSeq;
            this.pendingEditBaseRevision = null;
            this.lastSyncedUpdatedAt = syncedAst.updatedAt;
            if (resRev > 0 && this.hostWorkspaceRevision >= prevRev) {
              this.emit();
            }
          } else {
            // W3R6-06: This older PUT succeeded on Host while newer local edits (e.g. prompt B) already exist.
            // Advance the synced baseline to what Host just committed (`syncedAst` @ `resRev`) WITHOUT advancing
            // `lastSyncedUserEditSeq`, so any rescheduled conditional save for B chains cleanly onto `resRev`!
            wasSupersededAttempt = true;
            if (resRev >= this.syncedBaselineRevision) {
              this.syncedBaselineWorkspace = syncedAst;
              if (resRev > 0) {
                this.syncedBaselineRevision = resRev;
                this.pendingEditBaseRevision = resRev;
              }
              this.lastSyncedUpdatedAt = syncedAst.updatedAt;
            }
          }
          return;
        }

        if (attemptId !== this.syncAttemptSeq || this.localWorkspaceVersion !== expectedLocalVersion) {
          wasSupersededAttempt = true;
        }

        const shouldPreserveRecoveryDraft =
          Boolean(options?.preserveDraftOnFailure) || this.pendingRecoveryAfterInflightSync;

        const preserveRecoveryDraft = (reasonText: string): void => {
          if (
            !shouldPreserveRecoveryDraft ||
            attemptId !== this.syncAttemptSeq ||
            this.localWorkspaceVersion !== expectedLocalVersion ||
            this.conflictDraft !== null
          ) {
            return;
          }
          this.pendingRecoveryAfterInflightSync = false;
          const fallbackHostPair = this.latestAuthoritativeHostSnapshot;
          if (fallbackHostPair && fallbackHostPair.revision > this.syncedBaselineRevision) {
            this.preserveConflictDraft({
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: fallbackHostPair.workspace,
              hostRevision: fallbackHostPair.revision,
              conflictingFields: ['workspace.sync_recovery_failed'],
              reasonZh: reasonText,
            });
          } else {
            this.conflictDraft = {
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: fallbackHostPair?.workspace ?? this.syncedBaselineWorkspace,
              hostRevision: fallbackHostPair?.revision ?? this.syncedBaselineRevision,
              conflictingFields: ['workspace.sync_recovery_failed'],
              reasonZh: reasonText,
              createdAt: new Date(this.now()).toISOString(),
            };
            this.flashStatus(reasonText);
          }
          this.emit();
        };

        if (shouldPreserveRecoveryDraft && !wasSupersededAttempt) {
          preserveRecoveryDraft(
            res.error ??
              '画布补救同步失败，已完整保留您的本地草稿（可一键恢复后重试保存）',
          );
          return;
        }
        if (!wasSupersededAttempt) {
          this.flashStatus(res.error ?? '画布同步后端失败，请重试保存');
          this.emit();
        }
      } catch {
        // Offline / transient network error
        if (attemptId !== this.syncAttemptSeq || this.localWorkspaceVersion !== expectedLocalVersion) {
          wasSupersededAttempt = true;
        }
        const shouldPreserveRecoveryDraft =
          Boolean(options?.preserveDraftOnFailure) || this.pendingRecoveryAfterInflightSync;
        if (
          shouldPreserveRecoveryDraft &&
          attemptId === this.syncAttemptSeq &&
          this.localWorkspaceVersion === expectedLocalVersion &&
          this.conflictDraft === null
        ) {
          this.pendingRecoveryAfterInflightSync = false;
          const reasonText =
            '后端暂时不可达，未确认的画布编辑已保留为可恢复本地草稿，网络恢复后可一键恢复并保存';
          const fallbackHostPair = this.latestAuthoritativeHostSnapshot;
          if (fallbackHostPair && fallbackHostPair.revision > this.syncedBaselineRevision) {
            this.preserveConflictDraft({
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: fallbackHostPair.workspace,
              hostRevision: fallbackHostPair.revision,
              conflictingFields: ['workspace.sync_recovery_failed'],
              reasonZh: reasonText,
            });
          } else {
            this.conflictDraft = {
              draftWorkspace: payloadAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: fallbackHostPair?.workspace ?? this.syncedBaselineWorkspace,
              hostRevision: fallbackHostPair?.revision ?? this.syncedBaselineRevision,
              conflictingFields: ['workspace.sync_recovery_failed'],
              reasonZh: reasonText,
              createdAt: new Date(this.now()).toISOString(),
            };
            this.flashStatus(reasonText);
          }
          this.emit();
        }
      } finally {
        this.pendingWorkspaceSyncCount = Math.max(0, this.pendingWorkspaceSyncCount - 1);
        this.flushDeferredRecoveryAfterSyncSettles(wasSupersededAttempt);
      }
    };

    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      const useOwnCommittedBaseline = this.syncedBaselineRevision > (editBaseRevision ?? 0);
      const effectiveAstBaseline = useOwnCommittedBaseline ? this.syncedBaselineWorkspace : editBaselineAst;
      const effectiveRevBaseline = useOwnCommittedBaseline ? this.syncedBaselineRevision : editBaseRevision;
      void sendPutWithConflictReconcile(ast, effectiveAstBaseline, effectiveRevBaseline, 1);
    }, 180);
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

  applyQuickPreset(presetId: QuickStylePresetId): void {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    const presetMeta = QUICK_STYLE_PRESETS[presetId];
    const cleanLabel = presetMeta.labelZh
      .replace(/^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2})\uFE0F?\s*/u, '')
      .trim();
    const shouldShowUndoToast = this.dirtyFromPreset || this.past.length > 0;
    const nextAst = applyWorkspaceQuickPreset(this.workspace, presetId);
    this.selectedBlockId = 'prompt_pos_1';
    this.commitWorkspace(nextAst, `切换预设：${cleanLabel}`, {
      syncHost: false,
      markDirty: false,
      focusPromptBlockId: 'prompt_pos_1',
      highlightBlockIds: ['hat_1', 'model_1', 'prompt_pos_1', 'vae_1'],
      ...(shouldShowUndoToast
        ? {
            showUndoToastMessage: `已展开「${cleanLabel}」，原画布已保留至撤销栈`,
          }
        : {}),
    });
    this.lastSyncedUpdatedAt = nextAst.updatedAt;
    const presetBaseRev =
      this.syncedBaselineRevision > 0
        ? this.syncedBaselineRevision
        : this.hostWorkspaceRevision > 0
          ? this.hostWorkspaceRevision
          : undefined;
    const localVerAtPreset = this.localWorkspaceVersion;
    if (this.transport.applyPreset) {
      this.pendingWorkspaceSyncCount += 1;
      void Promise.resolve(
        this.transport.applyPreset(
          presetId,
          presetMeta.defaultTier,
          presetBaseRev !== undefined ? { baseRevision: presetBaseRev } : undefined,
        ),
      )
        .then((res) => {
          if (!res || typeof res !== 'object') return;
          const resRev =
            typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0
              ? res.workspaceRevision
              : 0;
          if (res.workspace && resRev > 0) {
            this.recordAuthoritativeHostSnapshot(res.workspace, resRev);
          } else if (resRev > 0) {
            this.recordHostRevision(resRev);
          }
          if (res.ok === false && res.status === 409 && res.workspace) {
            // Stale preset conflicted with a newer Host revision/gate (e.g. review_first):
            // W3R-10 / W3R-08: Adopt through unified handler so LoRA auto-arch trending & localWorkspaceVersion sync!
            const bestPair =
              this.latestAuthoritativeHostSnapshot &&
              this.latestAuthoritativeHostSnapshot.revision > resRev
                ? this.latestAuthoritativeHostSnapshot
                : { workspace: res.workspace, revision: resRev || undefined };
            this.adoptAuthoritativeWorkspace(bestPair.workspace, {
              workspaceRevision: bestPair.revision,
            });
            this.emit();
          } else if (res.ok !== false && res.workspace) {
            if (
              this.latestAuthoritativeHostSnapshot &&
              resRev > 0 &&
              this.latestAuthoritativeHostSnapshot.revision > resRev &&
              this.localWorkspaceVersion === localVerAtPreset
            ) {
              this.adoptAuthoritativeWorkspace(this.latestAuthoritativeHostSnapshot.workspace, {
                workspaceRevision: this.latestAuthoritativeHostSnapshot.revision,
              });
              this.emit();
            } else if (this.localWorkspaceVersion === localVerAtPreset) {
              this.syncedBaselineWorkspace = res.workspace;
              if (resRev > 0) this.syncedBaselineRevision = resRev;
              this.lastSyncedUserEditSeq = this.localUserEditSeq;
              this.pendingEditBaseRevision = null;
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          this.pendingWorkspaceSyncCount = Math.max(0, this.pendingWorkspaceSyncCount - 1);
          this.flushDeferredRecoveryAfterSyncSettles(this.localWorkspaceVersion !== localVerAtPreset);
        });
    }
  }

  applyCustomPreset(presetId: string): boolean {
    const record = this.customPresets.find((item) => item.presetId === presetId);
    if (!record) return false;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }

    const safeGate: ExecutionGateMode = this.workspace.gateMode;
    const rootId = record.workspace.rootHatId;
    const rootBlock = record.workspace.blocks[rootId];
    const blocks: Record<string, ScratchBlockNode> = { ...record.workspace.blocks };
    if (rootBlock) {
      blocks[rootId] = {
        ...rootBlock,
        params: {
          ...rootBlock.params,
          presetId: record.presetId,
          gateMode: safeGate,
        },
      };
    }
    const nextAst: ScratchWorkspaceAst = {
      ...record.workspace,
      workspaceId: this.workspace.workspaceId,
      title: record.labelZh,
      gateMode: safeGate,
      blocks,
      updatedAt: new Date().toISOString(),
    };
    const shouldShowUndoToast = this.dirtyFromPreset || this.past.length > 0;
    const highlightIds = [rootId, 'model_1', 'prompt_pos_1', 'vae_1'].filter((id) =>
      Boolean(nextAst.blocks[id]),
    );
    this.selectedBlockId = nextAst.blocks.prompt_pos_1 ? 'prompt_pos_1' : rootId;
    this.commitWorkspace(nextAst, `切换自定义模板：${record.labelZh}`, {
      syncHost: false,
      markDirty: false,
      focusPromptBlockId: nextAst.blocks.prompt_pos_1 ? 'prompt_pos_1' : null,
      highlightBlockIds: highlightIds,
      ...(shouldShowUndoToast
        ? {
            showUndoToastMessage: `已展开自定义模板「${record.labelZh}」，原画布已保留至撤销栈`,
          }
        : {}),
    });
    this.lastSyncedUpdatedAt = nextAst.updatedAt;
    const customPresetBaseRev =
      this.syncedBaselineRevision > 0
        ? this.syncedBaselineRevision
        : this.hostWorkspaceRevision > 0
          ? this.hostWorkspaceRevision
          : undefined;
    const localVerAtCustomPreset = this.localWorkspaceVersion;
    if (this.transport.applyPreset) {
      this.pendingWorkspaceSyncCount += 1;
      void Promise.resolve(
        this.transport.applyPreset(
          record.presetId,
          undefined,
          customPresetBaseRev !== undefined ? { baseRevision: customPresetBaseRev } : undefined,
        ),
      )
        .then((res) => {
          if (!res || typeof res !== 'object') return;
          const resRev =
            typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0
              ? res.workspaceRevision
              : 0;
          if (res.workspace && resRev > 0) {
            this.recordAuthoritativeHostSnapshot(res.workspace, resRev);
          } else if (resRev > 0) {
            this.recordHostRevision(resRev);
          }
          if (res.ok === false && res.status === 409 && res.workspace) {
            // W3R-10 / W3R-08: Route custom preset 409 fallback through unified authoritative adopt!
            const bestPair =
              this.latestAuthoritativeHostSnapshot &&
              this.latestAuthoritativeHostSnapshot.revision > resRev
                ? this.latestAuthoritativeHostSnapshot
                : { workspace: res.workspace, revision: resRev || undefined };
            this.adoptAuthoritativeWorkspace(bestPair.workspace, {
              workspaceRevision: bestPair.revision,
            });
            this.emit();
          } else if (res.ok !== false && res.workspace) {
            if (
              this.latestAuthoritativeHostSnapshot &&
              resRev > 0 &&
              this.latestAuthoritativeHostSnapshot.revision > resRev &&
              this.localWorkspaceVersion === localVerAtCustomPreset
            ) {
              this.adoptAuthoritativeWorkspace(this.latestAuthoritativeHostSnapshot.workspace, {
                workspaceRevision: this.latestAuthoritativeHostSnapshot.revision,
              });
              this.emit();
            } else if (this.localWorkspaceVersion === localVerAtCustomPreset) {
              this.syncedBaselineWorkspace = res.workspace;
              if (resRev > 0) this.syncedBaselineRevision = resRev;
              this.lastSyncedUserEditSeq = this.localUserEditSeq;
              this.pendingEditBaseRevision = null;
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          this.pendingWorkspaceSyncCount = Math.max(0, this.pendingWorkspaceSyncCount - 1);
          this.flushDeferredRecoveryAfterSyncSettles(
            this.localWorkspaceVersion !== localVerAtCustomPreset,
          );
        });
    }
    return true;
  }

  async saveCurrentAsCustomPreset(params: {
    readonly labelZh: string;
    readonly summaryZh?: string;
    readonly presetId?: string;
  }): Promise<{ readonly ok: boolean; readonly preset?: CustomStylePresetRecord; readonly error?: string }> {
    const labelZh = params.labelZh.trim().slice(0, 48);
    if (!labelZh) {
      return { ok: false, error: '请输入自定义模板名称' };
    }
    if (!this.compiled.ok) {
      return { ok: false, error: `当前画布存在红线或编译错误，请先修复后再存为模板` };
    }

    if (this.transport.saveCustomPreset) {
      try {
        const baseRevForSave =
          this.hostWorkspaceRevision > 0 ? this.hostWorkspaceRevision : undefined;
        const res = await this.transport.saveCustomPreset({
          workspace: this.workspace,
          labelZh,
          ...(params.summaryZh?.trim() ? { summaryZh: params.summaryZh.trim() } : {}),
          ...(params.presetId?.trim() ? { presetId: params.presetId.trim() } : {}),
          ...(baseRevForSave !== undefined ? { baseRevision: baseRevForSave } : {}),
        });
        if (!res.ok || !res.preset) {
          return { ok: false, error: res.error ?? '保存自定义模板失败' };
        }
        if (Array.isArray(res.customPresets)) {
          this.customPresets = res.customPresets;
        } else {
          const idx = this.customPresets.findIndex((p) => p.presetId === res.preset!.presetId);
          this.customPresets =
            idx >= 0
              ? this.customPresets.map((p, i) => (i === idx ? res.preset! : p))
              : [...this.customPresets, res.preset];
        }
        if (res.workspace && !res.workspaceStampSkipped) {
          this.adoptAuthoritativeWorkspace(res.workspace, {
            workspaceRevision: res.workspaceRevision,
          });
        } else {
          this.recordHostRevision(res.workspaceRevision);
        }
        this.dirtyFromPreset = false;
        this.flashStatus(
          `已${res.created === false ? '更新' : '保存'}自定义模板「${res.preset.labelZh}」`,
        );
        this.emit();
        return { ok: true, preset: res.preset };
      } catch {
        return { ok: false, error: '保存自定义模板请求异常' };
      }
    }

    // Offline / in-memory fallback (unit tests without HTTP host)
    const rawArch = inferWorkspaceChainArch(this.workspace);
    const arch: Exclude<ModelArch, 'universal'> =
      this.compiled.arch === 'flux' ? 'flux' : rawArch === 'illustrious' || this.compiled.arch === 'illustrious' ? 'illustrious' : 'krea2';
    const defaultTier = resolveHardwareTierId(
      this.workspace.blocks[this.workspace.rootHatId]?.params.tier,
      'balanced_864p',
    );
    const loraNames = Object.values(this.workspace.blocks)
      .filter((b) => b.kind === 'lora_stack_item' && !b.disabled)
      .map((b) => String(b.params.loraName ?? '').trim())
      .filter(Boolean);
    const existing = this.customPresets.find(
      (p) =>
        (params.presetId && p.presetId === params.presetId) ||
        p.labelZh.toLowerCase() === labelZh.toLowerCase(),
    );
    const targetId = existing?.presetId ?? `custom_${Date.now().toString(36)}`;
    const nowIso = new Date().toISOString();
    const tierDefaults =
      arch === 'illustrious'
        ? HARDWARE_TIER_PRESETS[defaultTier].illustrious
        : HARDWARE_TIER_PRESETS[defaultTier].krea2;
    const summaryZh =
      params.summaryZh?.trim() ||
      `${arch === 'krea2' ? 'Krea 2' : 'Illustrious'} · ${tierDefaults.width}×${tierDefaults.height} · ${tierDefaults.steps} 步`;
    const rootHat = this.workspace.blocks[this.workspace.rootHatId];
    const stampedWs: ScratchWorkspaceAst = rootHat
      ? {
          ...this.workspace,
          title: labelZh,
          blocks: {
            ...this.workspace.blocks,
            [this.workspace.rootHatId]: {
              ...rootHat,
              params: {
                ...rootHat.params,
                presetId: targetId,
              },
            },
          },
          updatedAt: nowIso,
        }
      : this.workspace;
    const record: CustomStylePresetRecord = {
      presetId: targetId,
      labelZh,
      summaryZh,
      arch,
      defaultTier,
      loraNames,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      workspace: {
        ...stampedWs,
        gateMode: 'review_first',
      },
    };
    this.customPresets = existing
      ? this.customPresets.map((p) => (p.presetId === targetId ? record : p))
      : [...this.customPresets, record];
    this.adoptAuthoritativeWorkspace(stampedWs, { markSynced: false });
    this.dirtyFromPreset = false;
    this.flashStatus(`已保存自定义模板「${labelZh}」`);
    this.emit();
    return { ok: true, preset: record };
  }

  async deleteCustomPreset(presetId: string): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const target = presetId.trim();
    if (!target) return { ok: false, error: '未指定要删除的模板 ID' };
    if (this.transport.deleteCustomPreset) {
      try {
        const res = await this.transport.deleteCustomPreset(target);
        if (!res.ok) {
          return { ok: false, error: res.error ?? '删除自定义模板失败' };
        }
        this.customPresets = Array.isArray(res.customPresets)
          ? res.customPresets
          : this.customPresets.filter((p) => p.presetId !== target);
        if (res.workspace) {
          this.adoptAuthoritativeWorkspace(res.workspace, {
            workspaceRevision: res.workspaceRevision,
          });
        } else {
          this.recordHostRevision(res.workspaceRevision);
        }
        this.flashStatus('已删除自定义模板');
        this.emit();
        return { ok: true };
      } catch {
        return { ok: false, error: '删除自定义模板请求异常' };
      }
    }
    this.customPresets = this.customPresets.filter((p) => p.presetId !== target);
    this.flashStatus('已删除自定义模板');
    this.emit();
    return { ok: true };
  }

  setHardwareTier(tier: HardwareTierId): void {
    const nextAst = setWorkspaceHardwareTier(this.workspace, tier);
    this.commitWorkspace(nextAst, `切换硬件安全档位：${tier}`, {
      markDirty: true,
      highlightBlockIds: ['hat_1', 'latent_1'],
    });
  }

  setGateMode(mode: ExecutionGateMode): void {
    if (mode === 'auto_run' && this.storyboard?.tabs.some(t => t.importReview === 'cspack' &&
        (t.tabId === this.storyboard?.activeTabId || t.workspace.workspaceId === this.workspace.workspaceId))) {
      this.flashStatus('配方包分镜固定先审后跑，请手动确认每次生成。');
      this.emit();
      return;
    }
    if (this.workspace.gateMode === mode) return;
    const nextAst = setWorkspaceGateMode(this.workspace, mode);
    this.commitWorkspace(
      nextAst,
      mode === 'auto_run' ? '切换为自动直出模式' : '切换为先审积木再跑模式',
      { markDirty: true },
    );
  }

  /* ------------------------------------------------------------------------ */
  /* v0.2.3 Wave 2B: 萌新学习模式                                              */
  /* ------------------------------------------------------------------------ */

  setLearningTier(tier: import('../../shared/types.js').LearningTier) {
    if (tier !== 'pro_compact') this.lastTier = tier;
    if (this.learningMode === (tier !== 'pro_compact')) this.emit();
    else this.setLearningMode(tier !== 'pro_compact');
  }

  applyLesson(next: ScratchWorkspaceAst, label: string) {
    this.commitWorkspace(setWorkspaceGateMode(next,'review_first'),label,{
      markDirty:true, showUndoToastMessage:label,
    });
  }

  cloneSelected(id = this.selectedBlockId) {
    const block = id && this.workspace.blocks[id];
    if (!block) return this.notifyStatus('请先选择积木');
    const options = {arch:block.arch, params:block.params, collapsed:block.collapsed};
    if (this.workspace.detachedRootIds.includes(block.id)) this.addDetachedBlock(block.kind,options);
    else if (block.kind === 'lora_stack_item' || block.kind === 'image_pixel_upscale')
      this.addBlockAfter(block.kind,block.id,options);
    else this.notifyStatus('此积木在单链中只需一份，可复制整个分镜');
  }

  setLearningMode(on: boolean): void {
    if (this.learningMode === on) return;
    this.learningMode = on;
    writeLearningModePreference(on);
    this.flashStatus(
      on
        ? this.lastTier === 'advanced_bilingual' ? '已开启进阶双语节点透视镜' : '已开启萌新学习模式：积木会用大白话介绍自己，点「?」看小百科'
        : '已关闭萌新学习模式，恢复精简界面',
    );
    this.emit();
  }

  toggleLearningMode(): void {
    this.setLearningMode(!this.learningMode);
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

  toggleSmartCompactView(): void {
    const currentlyCompact = isWorkspaceSmartCompact(this.workspace);
    const errorIds = new Set(
      this.compiled.diagnostics
        .filter((d) => d.severity === 'BLOCK' && d.blockId)
        .map((d) => d.blockId!),
    );
    const nextAst = setSmartCompactWorkspace(this.workspace, !currentlyCompact, errorIds);
    if (nextAst === this.workspace) return;
    this.commitWorkspace(
      nextAst,
      !currentlyCompact ? '切换至精简创作视图' : '展开全部积木详情',
      { markDirty: false },
    );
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
    if (
      !this.setStageSelection({
        jobId,
        galleryEntryId: null,
        imageIndex,
        markManualSelectEditVersion: true,
      })
    ) {
      return;
    }
    this.emit();
  }

  selectGalleryArtworkOnStage(entryId: string | null, imageIndex = 0): void {
    const nextJobId = entryId
      ? (this.gallery.entries.find((e) => e.entryId === entryId)?.jobId ?? this.selectedStageJobId)
      : this.selectedStageJobId;
    if (
      !this.setStageSelection({
        jobId: nextJobId,
        galleryEntryId: entryId,
        imageIndex,
        markManualSelectEditVersion: true,
      })
    ) {
      return;
    }
    this.emit();
  }

  setSelectedImageIndex(imageIndex: number): void {
    if (!this.setStageSelection({ imageIndex })) return;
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
        userApproved: true,
      });
      if (result?.ok && result.status === 'awaiting_user_approval') {
        this.flashStatus('当前处于「先审积木再跑」模式，请在画布确认新 Seed 与档位后再执行');
        return false;
      }
      if (result?.ok) {
        this.recoveryOffers = this.recoveryOffers.filter((item) => item.jobId !== jobId);
        if (result.job) {
          this.upsertJobRecord(result.job);
          this.setStageSelection({ jobId: result.job.jobId, galleryEntryId: null, imageIndex: 0 });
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
          this.adoptAuthoritativeWorkspace(nextWs, { markSynced: false });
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

  protected upsertJobRecord(updatedJob: QueueJobRecord): void {
    const idx = this.jobs.findIndex((j) => j.jobId === updatedJob.jobId);
    if (idx >= 0) {
      const prev = this.jobs[idx]!;
      const statusRank = (status: QueueJobRecord['status']): number => {
        switch (status) {
          case 'queued':
          case 'idle_queued':
            return 1;
          case 'submitting':
            return 2;
          case 'running':
            return 3;
          case 'succeeded':
          case 'failed':
          case 'cancelled':
          case 'deadlocked_terminated':
            return 4;
        }
      };
      const prevRank = statusRank(prev.status);
      const nextRank = statusRank(updatedJob.status);
      // Never allow an older HTTP submit response (`queued`/`submitting`) to overwrite a newer SSE terminal or running state
      if (nextRank < prevRank) {
        return;
      }
      if (prevRank === 4 && nextRank === 4 && prev.status !== updatedJob.status) {
        return;
      }
      const merged: QueueJobRecord = {
        ...updatedJob,
        progressStep:
          nextRank === prevRank
            ? Math.max(prev.progressStep, updatedJob.progressStep)
            : updatedJob.progressStep,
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
          this.setStageSelection({ jobId: result.job.jobId, galleryEntryId: null, imageIndex: 0 });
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

}
