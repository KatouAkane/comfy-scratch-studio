import {
  compileWorkspaceAst,
  inspectAndSanitizeWildWorkflow,
  mountInputImageIntoWorkspace,
  resolveHardwareTierId,
} from '../../compiler/index.js';
import {
  BUILTIN_TWIN_GPU_PROFILES,
  CURATED_CUSTOM_NODE_PACKS,
  HARDWARE_TIER_PRESETS,
  normalizeDanbooruBareTagKey,
  QUICK_STYLE_PRESETS,
  SCRATCH_SVG_GEOMETRY,
  buildPresetWorkspaceAst,
  getRecommendedInitialPacksForGpu,
  hydrateCuratedModelPacks,
  inferWorkspaceChainArch,
  type BatchSweepCellRuntime,
  type BatchSweepMode,
  type BatchSweepPlanRequest,
  type BatchSweepPreviewResult,
  type BatchSweepSnapshot,
  type BlockKind,
  type BlockModuleCategory,
  type BlockParamValue,
  type BootstrapJobMode,
  type BootstrapJobSnapshot,
  type BootstrapModelCategory,
  type BootstrapModelPackId,
  type ComfyScratchPublicSettings,
  type ComfyScratchSecretKey,
  type ComfyScratchSettingsPatchRequest,
  type CompileOutput,
  type CuratedCustomNodeId,
  type CustomNodeJobSnapshot,
  type CustomStylePresetRecord,
  type CustomTwinGpuProfileInput,
  type DeadlockRecoveryOffer,
  type DiscoveredDistroCandidate,
  type EnvironmentDiagnosticReport,
  type ExecutionGateMode,
  type GalleryArtworkRecord,
  type GalleryFilterQuery,
  type GallerySendToInputTarget,
  type HardwareProfileSetting,
  type HardwareTierId,
  type HealthSnapshotPayload,
  type HostCapabilities,
  type HydratedModelPackCard,
  type InstalledCustomNodeStatus,
  type LoraCandidateCard,
  type LoraDownloadProgressPayload,
  type LoraDownloadResultPayload,
  type LoraSearchResultPayload,
  type LoraSearchSourceError,
  type LoraSourceId,
  type LoraTrendingCategory,
  type LoraTrendingFeedResult,
  type ModelArch,
  type ProxyProbeStatus,
  type QueueJobRecord,
  type QuickStylePresetId,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
  type SeedDrawCount,
  type SlotSnapCheckResult,
  type SseEventEnvelope,
  type StagePopoutInfoPayload,
  type TrainingCloudProviderId,
  type TrainingDatasetSourceKind,
  type TrainingSessionSnapshot,
  type TrainingTargetMode,
  type TrainingVerifyCanvasResultPayload,
  type TwinGpuProfileId,
  type TwinGpuProfileSpec,
  type WorkflowInspectionReport,
} from '../../shared/index.js';
import {
  buildRuntimeApiUrl,
  buildRuntimeEventStreamUrl,
  buildRuntimeFetchHeaders,
  getDefaultClientRuntimeBridge,
  resolveRuntimeAssetUrl,
  type ClientRuntimeBridge,
} from '../runtime-bridge.js';
import {
  encodeNonInterlacedRgbaPng,
  synthesizeNonDestructiveRgba,
  uint8ArrayToBase64,
} from '../inpaint/rgba-mask-synth.js';
import {
  addDetachedDraftBlock,
  applyWorkspaceQuickPreset,
  autoFixGuardrailDiagnostics,
  bindPortConnection,
  detachBlockToDraft,
  getActiveChainIds,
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
  readonly trending: LoraTrendingState;
}

/** v0.2.3 Wave 2B：热门角色 / 画风榜单（仅元数据，下载仍需封面人工确认） */
export type LoraTrendingTab = Exclude<LoraTrendingCategory, 'all'>;

export interface LoraTrendingState {
  readonly category: LoraTrendingTab;
  readonly isLoading: boolean;
  readonly candidates: readonly LoraCandidateCard[];
  readonly fromCache: boolean;
  readonly cachedAt: string | null;
  readonly expiresAt: string | null;
  readonly proxyRequiredNotice: boolean;
  readonly searchedSources: readonly LoraSourceId[];
  readonly sourceErrors: readonly LoraSearchSourceError[];
  readonly loadedKey: string | null;
  readonly lastErrorZh: string | null;
}

export type TrainingDrawerTab = 'dataset' | 'approval' | 'progress';

export interface TrainingDrawerState {
  readonly open: boolean;
  readonly activeTab: TrainingDrawerTab;
  readonly session: TrainingSessionSnapshot | null;
  readonly isLoading: boolean;
  readonly isImporting: boolean;
  readonly isSubmittingApproval: boolean;
  readonly isBuildingCanvas: boolean;
  readonly lastErrorZh: string | null;
  readonly unreadAgentDraftCount: number;
}

export type EnvDrawerTab = 'bootstrap' | 'existing' | 'nodes' | 'inspect' | 'settings';

export interface HostSettingsDrawerState {
  readonly data: ComfyScratchPublicSettings | null;
  readonly isLoading: boolean;
  readonly isSaving: boolean;
  readonly lastErrorZh: string | null;
  readonly lastSavedAt: string | null;
}

export type EnvModelCategoryFilter =
  | BootstrapModelCategory
  | 'recommended_for_gpu'
  | 'all';

export interface InstalledModelsMap {
  readonly checkpoints: readonly string[];
  readonly unetModels: readonly string[];
  readonly clipModels: readonly string[];
  readonly vaeModels: readonly string[];
  readonly loras: readonly string[];
  readonly upscaleModels: readonly string[];
  readonly controlnetModels?: readonly string[];
}

export interface EnvDrawerState {
  readonly open: boolean;
  readonly activeTab: EnvDrawerTab;
  readonly isLoading: boolean;
  readonly isApplying: boolean;
  readonly bannerDismissed: boolean;
  readonly report: EnvironmentDiagnosticReport | null;
  readonly discoveredDistros: readonly DiscoveredDistroCandidate[];
  readonly curatedPacks: readonly HydratedModelPackCard[];
  readonly categoryFilter: EnvModelCategoryFilter;
  readonly selectedPackIds: readonly BootstrapModelPackId[];
  readonly targetRootDirInput: string;
  readonly customScanDirInput: string;
  readonly bootstrapMode: BootstrapJobMode;
  readonly job: BootstrapJobSnapshot | null;
  readonly customNodes: readonly InstalledCustomNodeStatus[];
  readonly selectedNodeIds: readonly CuratedCustomNodeId[];
  readonly customNodeJob: CustomNodeJobSnapshot | null;
  readonly twinActiveProfileId: TwinGpuProfileId;
  readonly twinProfiles: readonly TwinGpuProfileSpec[];
  readonly unreadAgentPlanCount: number;
  readonly lastErrorZh: string | null;
  readonly localModels: InstalledModelsMap;
}

export interface WorkflowDoctorDrawerState {
  readonly open: boolean;
  readonly isInspecting: boolean;
  readonly jsonDraftText: string;
  readonly report: WorkflowInspectionReport | null;
  readonly lastErrorZh: string | null;
  readonly unreadAgentReportCount: number;
}

export interface GalleryDrawerState {
  readonly open: boolean;
  readonly isLoading: boolean;
  readonly entries: readonly GalleryArtworkRecord[];
  readonly query: string;
  readonly archFilter: 'all' | 'krea2' | 'illustrious';
  readonly starredOnly: boolean;
  readonly lastErrorZh: string | null;
}

export interface StageCompareAnchor {
  readonly sourceId: string;
  readonly labelZh: string;
  readonly imageUrl: string;
}

export interface StageCompareState {
  readonly compareBeforeAfter: boolean;
  readonly pinnedAnchorA: StageCompareAnchor | null;
  readonly splitPct: number;
}

export interface InpaintMaskModalState {
  readonly open: boolean;
  readonly sessionId: number;
  readonly boundWorkspaceId: string | null;
  readonly boundWorkspaceVersion: number;
  readonly boundStageSelectionVersion: number;
  readonly targetBlockId: string | null;
  readonly sourceImageUrl: string | null;
  readonly sourceFilename: string;
  readonly sourceEntryId: string | null;
  readonly refineContext: InpaintRefineContext | null;
}

/** 局部精修意图：修手 / 改表情 / 自由涂抹 */
export type InpaintRefineIntent = 'hands' | 'face' | 'free';

/** 从批量单格 / 画廊 / 舞台一键送入局部精修时携带的来源上下文 */
export interface InpaintRefineContext {
  readonly origin: 'sweep_cell' | 'gallery' | 'stage';
  readonly labelZh: string;
  readonly seed: number | null;
  readonly recipeRestored: boolean;
  readonly gateForcedReview: boolean;
}

export type InpaintRefineRequest =
  | {
      readonly origin: 'sweep_cell';
      readonly cell: BatchSweepCellRuntime;
      readonly sweepId?: string;
    }
  | {
      readonly origin: 'gallery';
      readonly entryId: string;
      readonly imageIndex?: number;
    }
  | {
      readonly origin: 'stage';
      readonly imageUrl: string;
      readonly filename: string;
      readonly galleryEntryId?: string | null;
      readonly seed?: number | null;
    };

export interface ManualEnvironmentPathsInput {
  readonly comfyInstallDir?: string;
  readonly comfySharedDir?: string;
  readonly pythonExecPath?: string;
  readonly comfyBaseUrl?: string;
  /** 默认 true：应用手填路径的同时退出零显存沙盒、连接真实 ComfyUI */
  readonly exitSimulator?: boolean;
  /** 显式批准非本机局域网/远端 ComfyUI 地址（W3-03） */
  readonly allowRemoteBaseUrl?: boolean;
}

/** 萌新学习模式偏好（本地持久化，仅影响展示层） */
export const LEARNING_MODE_STORAGE_KEY = 'comfy-scratch.learning-mode.v1';

function readLearningModePreference(): boolean {
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    return typeof storage?.getItem === 'function' && storage.getItem(LEARNING_MODE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeLearningModePreference(on: boolean): void {
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    if (typeof storage?.setItem === 'function') {
      storage.setItem(LEARNING_MODE_STORAGE_KEY, on ? '1' : '0');
    }
  } catch {
    // private mode / disabled storage: keep the in-memory preference only
  }
}

const REFINE_INTENT_HINTS: Readonly<
  Record<Exclude<InpaintRefineIntent, 'free'>, {
    readonly labelZh: string;
    readonly tags: readonly string[];
    readonly negativeTags: readonly string[];
    readonly narrative: string;
  }>
> = {
  hands: {
    labelZh: '修手',
    tags: ['five fingers', 'natural hands'],
    negativeTags: ['bad hands', 'extra digits', 'fused fingers', 'missing fingers'],
    narrative: 'natural relaxed hands with five well-formed fingers',
  },
  face: {
    labelZh: '改表情',
    tags: ['detailed face', 'beautiful detailed eyes'],
    negativeTags: ['poorly drawn face', 'bad eyes'],
    narrative: 'a clear natural facial expression with detailed eyes',
  },
};

function pickDownloadState(card: LoraCandidateCard): Partial<LoraCandidateCard> {
  return {
    ...(card.downloadState ? { downloadState: card.downloadState } : {}),
    ...(card.installedRelPath ? { installedRelPath: card.installedRelPath } : {}),
    ...(card.installedBlockId ? { installedBlockId: card.installedBlockId } : {}),
  };
}

function appendUniqueTags(base: readonly string[], extra: readonly string[]): string[] {
  const next = [...base];
  const seen = new Set(base.map((t) => normalizeDanbooruBareTagKey(t)));
  for (const tag of extra) {
    const key = normalizeDanbooruBareTagKey(tag);
    if (key && !seen.has(key)) {
      seen.add(key);
      next.push(tag);
    }
  }
  return next;
}

function readPromptTags(node: ScratchBlockNode): string[] {
  if (Array.isArray(node.params.tags)) return node.params.tags.map((t) => String(t)).filter(Boolean);
  return String(node.params.text ?? '')
    .split(/[,，\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

/**
 * Appends intent-specific fix hints (修手 / 改表情) to the active positive/negative prompt blocks:
 * Danbooru tags for Illustrious, a natural-language clause for Krea 2. Pure AST transform.
 */
export function applyInpaintRefineIntentHints(
  ast: ScratchWorkspaceAst,
  intent: InpaintRefineIntent,
): ScratchWorkspaceAst {
  if (intent === 'free') return ast;
  const hint = REFINE_INTENT_HINTS[intent];
  const arch = inferWorkspaceChainArch(ast);
  let next = ast;
  for (const id of getActiveChainIds(ast)) {
    const node = next.blocks[id];
    if (!node || node.disabled) continue;
    if (node.kind === 'prompt_positive') {
      if (arch === 'illustrious') {
        next = updateBlockParam(next, id, 'tags', appendUniqueTags(readPromptTags(node), hint.tags));
      } else {
        const text = String(node.params.text ?? '').trim();
        if (!text.toLowerCase().includes(hint.narrative)) {
          next = updateBlockParam(next, id, 'text', text ? `${text.replace(/[.。,，\s]+$/, '')}, ${hint.narrative}` : hint.narrative);
        }
      }
    } else if (node.kind === 'prompt_negative' && arch === 'illustrious') {
      next = updateBlockParam(next, id, 'tags', appendUniqueTags(readPromptTags(node), hint.negativeTags));
    }
  }
  return next;
}

export interface BatchSweepDrawerState {
  readonly open: boolean;
  readonly activeTab: BatchSweepMode;
  readonly isPreviewing: boolean;
  readonly isSubmitting: boolean;
  readonly preview: BatchSweepPreviewResult | null;
  readonly activeSweep: BatchSweepSnapshot | null;
  readonly unreadAgentDraftCount: number;
  readonly lastErrorZh: string | null;
}

export interface WorkspaceConflictDraft {
  readonly draftWorkspace: ScratchWorkspaceAst;
  readonly baselineWorkspace: ScratchWorkspaceAst;
  readonly hostWorkspace: ScratchWorkspaceAst;
  readonly hostRevision: number;
  readonly conflictingFields: readonly string[];
  readonly reasonZh: string;
  readonly createdAt: string;
}

export interface WorkspaceReconcileResult {
  readonly ok: boolean;
  readonly mergedWorkspace?: ScratchWorkspaceAst;
  readonly conflictingFields: readonly string[];
}

function stableValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => stableValuesEqual(item, b[idx]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
    const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => stableValuesEqual(objA[k], objB[k]));
  }
  return false;
}

/**
 * W3R-03 / W3R-09: Deterministic 3-way AST diff replay from the original edit baseline.
 * Replays ONLY the concrete block/field mutations made locally on top of `host`, preserving
 * the other side's edits on different blocks/fields and NEVER relaxing Host's `review_first` gate.
 * Reports exact `conflictingFields` whenever both sides modified the same field to different values.
 */
export function reconcileWorkspaceEditsFromBaseline(
  base: ScratchWorkspaceAst,
  local: ScratchWorkspaceAst,
  host: ScratchWorkspaceAst,
  options?: { readonly forceHostReviewFirst?: boolean },
): WorkspaceReconcileResult {
  if (
    base.workspaceId !== host.workspaceId ||
    local.workspaceId !== host.workspaceId ||
    base.rootHatId !== host.rootHatId ||
    local.rootHatId !== host.rootHatId
  ) {
    return { ok: false, conflictingFields: ['workspace.identity'] };
  }

  const conflictingFields: string[] = [];

  // 1. Resolve gateMode (never relax an authoritative Host review_first lock!)
  let mergedGateMode: ExecutionGateMode = host.gateMode;
  const localGateChanged = local.gateMode !== base.gateMode;
  const hostGateChanged = host.gateMode !== base.gateMode;
  if (options?.forceHostReviewFirst && host.gateMode === 'review_first') {
    mergedGateMode = 'review_first';
  } else if (host.gateMode === 'review_first') {
    if (localGateChanged && local.gateMode === 'auto_run') {
      conflictingFields.push('workspace.gateMode');
    }
    mergedGateMode = 'review_first';
  } else if (localGateChanged && !hostGateChanged) {
    mergedGateMode = local.gateMode;
  } else if (localGateChanged && hostGateChanged && local.gateMode !== host.gateMode) {
    conflictingFields.push('workspace.gateMode');
  }

  // 2. Resolve top-level title & detachedRootIds
  let mergedTitle = host.title;
  const localTitleChanged = local.title !== base.title;
  const hostTitleChanged = host.title !== base.title;
  if (localTitleChanged && !hostTitleChanged) {
    mergedTitle = local.title;
  } else if (localTitleChanged && hostTitleChanged && local.title !== host.title) {
    conflictingFields.push('workspace.title');
  }

  let mergedDetached = host.detachedRootIds;
  const localDetachedChanged = !stableValuesEqual(local.detachedRootIds, base.detachedRootIds);
  const hostDetachedChanged = !stableValuesEqual(host.detachedRootIds, base.detachedRootIds);
  if (localDetachedChanged && !hostDetachedChanged) {
    mergedDetached = [...local.detachedRootIds];
  } else if (
    localDetachedChanged &&
    hostDetachedChanged &&
    !stableValuesEqual(local.detachedRootIds, host.detachedRootIds)
  ) {
    conflictingFields.push('workspace.detachedRootIds');
  }

  // 3. 3-way merge every block and parameter key across union of block IDs
  const allBlockIds = new Set<string>([
    ...Object.keys(base.blocks),
    ...Object.keys(local.blocks),
    ...Object.keys(host.blocks),
  ]);
  const mergedBlocks: Record<string, ScratchBlockNode> = {};

  for (const id of allBlockIds) {
    const baseBlk = base.blocks[id];
    const localBlk = local.blocks[id];
    const hostBlk = host.blocks[id];

    if (!baseBlk) {
      if (localBlk && !hostBlk) {
        mergedBlocks[id] = localBlk;
      } else if (!localBlk && hostBlk) {
        mergedBlocks[id] = hostBlk;
      } else if (localBlk && hostBlk) {
        if (stableValuesEqual(localBlk, hostBlk)) {
          mergedBlocks[id] = hostBlk;
        } else {
          conflictingFields.push(`blocks.${id}`);
        }
      }
      continue;
    }

    if (!localBlk && !hostBlk) {
      continue;
    }
    if (!localBlk && hostBlk) {
      if (!stableValuesEqual(baseBlk, hostBlk)) {
        conflictingFields.push(`blocks.${id}`);
      }
      continue;
    }
    if (localBlk && !hostBlk) {
      if (!stableValuesEqual(baseBlk, localBlk)) {
        conflictingFields.push(`blocks.${id}`);
      }
      continue;
    }

    // Present in base, local, and host: merge scalar fields, inputs, and params individually
    const b = baseBlk;
    const l = localBlk!;
    const h = hostBlk!;

    const mergeField = <T,>(fieldName: string, bv: T, lv: T, hv: T): T => {
      const lc = !stableValuesEqual(lv, bv);
      const hc = !stableValuesEqual(hv, bv);
      if (lc && !hc) return lv;
      if (!lc) return hv;
      if (stableValuesEqual(lv, hv)) return hv;
      conflictingFields.push(`blocks.${id}.${fieldName}`);
      return hv;
    };

    const mergedKind = mergeField('kind', b.kind, l.kind, h.kind);
    const mergedCategory = mergeField('category', b.category, l.category, h.category);
    const mergedArch = mergeField('arch', b.arch, l.arch, h.arch);
    const mergedCollapsed = mergeField('collapsed', b.collapsed, l.collapsed, h.collapsed);
    const mergedDisabled = mergeField('disabled', b.disabled, l.disabled, h.disabled);
    const mergedNextId = mergeField('nextId', b.nextId, l.nextId, h.nextId);

    const inputKeys = new Set<string>([
      ...Object.keys(b.inputs),
      ...Object.keys(l.inputs),
      ...Object.keys(h.inputs),
    ]);
    const mergedInputs: Record<string, string | undefined> = {};
    for (const k of inputKeys) {
      const val = mergeField(`inputs.${k}`, b.inputs[k], l.inputs[k], h.inputs[k]);
      if (val !== undefined) {
        mergedInputs[k] = val;
      }
    }

    const paramKeys = new Set<string>([
      ...Object.keys(b.params),
      ...Object.keys(l.params),
      ...Object.keys(h.params),
    ]);
    const mergedParams: Record<string, BlockParamValue> = {};
    for (const k of paramKeys) {
      if (id === host.rootHatId && k === 'gateMode') {
        mergedParams[k] = mergedGateMode;
        continue;
      }
      const bv = b.params[k];
      const lv = l.params[k];
      const hv = h.params[k];
      const lc = !stableValuesEqual(lv, bv);
      const hc = !stableValuesEqual(hv, bv);
      if (lc && !hc) {
        if (lv !== undefined) mergedParams[k] = lv;
      } else if (!lc) {
        if (hv !== undefined) mergedParams[k] = hv;
      } else if (stableValuesEqual(lv, hv)) {
        if (hv !== undefined) mergedParams[k] = hv;
      } else {
        conflictingFields.push(`blocks.${id}.params.${k}`);
        if (hv !== undefined) mergedParams[k] = hv;
      }
    }

    mergedBlocks[id] = {
      id,
      kind: mergedKind,
      category: mergedCategory,
      arch: mergedArch,
      ...(mergedCollapsed !== undefined ? { collapsed: mergedCollapsed } : {}),
      ...(mergedDisabled !== undefined ? { disabled: mergedDisabled } : {}),
      params: mergedParams,
      inputs: mergedInputs,
      ...(mergedNextId !== undefined ? { nextId: mergedNextId } : {}),
    };
  }

  if (conflictingFields.length > 0) {
    return { ok: false, conflictingFields };
  }

  return {
    ok: true,
    mergedWorkspace: {
      schemaVersion: 1,
      workspaceId: host.workspaceId,
      title: mergedTitle,
      gateMode: mergedGateMode,
      rootHatId: host.rootHatId,
      blocks: mergedBlocks,
      detachedRootIds: mergedDetached,
      updatedAt: new Date().toISOString(),
    },
    conflictingFields: [],
  };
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
  readonly activePresetId: string | null;
  readonly customPresets: readonly CustomStylePresetRecord[];
  readonly selectedStageJobId: string | null;
  readonly selectedGalleryEntryId: string | null;
  readonly selectedImageIndex: number;
  readonly localWorkspaceVersion: number;
  readonly hostWorkspaceRevision: number;
  readonly stageSelectionVersion: number;
  readonly conflictDraft: WorkspaceConflictDraft | null;
  readonly livePreview: LivePreviewFrame | null;
  readonly pipStageOpen: boolean;
  readonly popoutGuideNoticeZh: string | null;
  readonly awaitingApprovalNotice: AwaitingApprovalNotice | null;
  readonly lora: LoraDrawerState;
  readonly training: TrainingDrawerState;
  readonly env: EnvDrawerState;
  readonly workflowDoctor: WorkflowDoctorDrawerState;
  readonly gallery: GalleryDrawerState;
  readonly stageCompare: StageCompareState;
  readonly inpaintModal: InpaintMaskModalState;
  readonly sweep: BatchSweepDrawerState;
  readonly learningMode: boolean;
  readonly hostCapabilities: HostCapabilities;
  readonly hostSettings: HostSettingsDrawerState;
}

export interface StudioTransport {
  readonly fetchWorkspace?: () => Promise<{
    readonly workspace?: ScratchWorkspaceAst;
    readonly workspaceRevision?: number;
  } | null>;
  readonly putWorkspace?: (
    workspace: ScratchWorkspaceAst,
    options?: { readonly baseRevision?: number },
  ) => Promise<{
    readonly ok?: boolean;
    readonly status?: number;
    readonly code?: string;
    readonly workspaceRevision?: number;
    readonly workspace?: ScratchWorkspaceAst;
    readonly error?: string;
  } | void>;
  readonly setWorkspaceGateMode?: (params: {
    readonly gateMode: ExecutionGateMode;
    readonly reason?: string;
    readonly workspace?: ScratchWorkspaceAst;
    readonly baseRevision?: number;
  }) => Promise<{
    readonly ok: boolean;
    readonly status?: number;
    readonly code?: string;
    readonly workspace?: ScratchWorkspaceAst;
    readonly workspaceRevision?: number;
    readonly gateMode?: ExecutionGateMode;
    readonly workspaceConflict?: boolean;
    readonly error?: string;
  }>;
  readonly applyPreset?: (
    presetId: string,
    tier?: HardwareTierId,
    options?: { readonly baseRevision?: number },
  ) => Promise<{
    readonly ok?: boolean;
    readonly status?: number;
    readonly code?: string;
    readonly workspace?: ScratchWorkspaceAst;
    readonly workspaceRevision?: number;
    readonly gateMode?: ExecutionGateMode;
    readonly error?: string;
  } | void>;
  readonly fetchPresets?: () => Promise<{
    readonly ok: boolean;
    readonly customPresets?: readonly CustomStylePresetRecord[];
  }>;
  readonly saveCustomPreset?: (params: {
    readonly workspace: ScratchWorkspaceAst;
    readonly labelZh: string;
    readonly summaryZh?: string;
    readonly presetId?: string;
    readonly baseRevision?: number;
  }) => Promise<{
    readonly ok: boolean;
    readonly created?: boolean;
    readonly preset?: CustomStylePresetRecord;
    readonly customPresets?: readonly CustomStylePresetRecord[];
    readonly workspace?: ScratchWorkspaceAst;
    readonly workspaceRevision?: number;
    readonly workspaceStampSkipped?: boolean;
    readonly error?: string;
  }>;
  readonly deleteCustomPreset?: (presetId: string) => Promise<{
    readonly ok: boolean;
    readonly deletedPresetId?: string;
    readonly customPresets?: readonly CustomStylePresetRecord[];
    readonly workspace?: ScratchWorkspaceAst;
    readonly workspaceRevision?: number;
    readonly error?: string;
  }>;
  readonly submitQueue?: (params: {
    readonly workspace: ScratchWorkspaceAst;
    readonly targetQueue: 'normal' | 'idle';
    readonly userApproved: boolean;
  }) => Promise<{ ok: boolean; status?: string; job?: QueueJobRecord; error?: string }>;
  readonly retryDeadlockedJob?: (params: {
    readonly jobId: string;
    readonly seed?: number;
    readonly tier?: HardwareTierId;
    readonly userApproved?: boolean;
  }) => Promise<{ ok: boolean; accepted?: boolean; status?: string; job?: QueueJobRecord; error?: string }>;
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
    catalog?: Partial<InstalledModelsMap>;
  }>;
  readonly probeLoraConnectivity?: (domesticOnly?: boolean) => Promise<{
    ok: boolean;
    proxyProbe?: ProxyProbeStatus;
    error?: string;
  }>;
  readonly fetchLoraTrending?: (params: {
    readonly arch: ModelArch;
    readonly category: LoraTrendingCategory;
    readonly domesticOnly: boolean;
    readonly refresh: boolean;
  }) => Promise<{ readonly ok: boolean; readonly error?: string } & Partial<LoraTrendingFeedResult>>;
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
  readonly fetchTrainingState?: () => Promise<{
    readonly ok: boolean;
    readonly session?: TrainingSessionSnapshot | null;
    readonly error?: string;
  }>;
  readonly upsertTrainingSession?: (params: {
    readonly sessionId?: string;
    readonly title?: string;
    readonly baseArch?: Exclude<ModelArch, 'universal'>;
    readonly triggerWord?: string;
    readonly loraSlug?: string;
    readonly targetMode?: TrainingTargetMode;
    readonly cloudProviderId?: TrainingCloudProviderId;
    readonly customWorkerUrl?: string;
    readonly steps?: number;
    readonly loraRank?: number;
    readonly learningRate?: number;
  }) => Promise<{
    readonly ok: boolean;
    readonly session?: TrainingSessionSnapshot;
    readonly error?: string;
  }>;
  readonly importTrainingDataset?: (params: {
    readonly sessionId?: string;
    readonly mode: TrainingDatasetSourceKind;
    readonly files?: readonly {
      readonly filename: string;
      readonly dataUrl?: string;
      readonly base64?: string;
      readonly caption?: string;
    }[];
    readonly folderPath?: string;
    readonly query?: string;
    readonly count?: number;
  }) => Promise<{
    readonly ok: boolean;
    readonly session?: TrainingSessionSnapshot;
    readonly addedCount?: number;
    readonly error?: string;
  }>;
  readonly curateTrainingDataset?: (params: {
    readonly sessionId?: string;
    readonly action:
      | 'toggle_include'
      | 'update_caption'
      | 'remove_image'
      | 'include_all'
      | 'batch_sync_trigger';
    readonly imageId?: string;
    readonly included?: boolean;
    readonly caption?: string;
    readonly captionVerified?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly session?: TrainingSessionSnapshot;
    readonly error?: string;
  }>;
  readonly confirmTrainingGrid?: (sessionId?: string) => Promise<{
    readonly ok: boolean;
    readonly session?: TrainingSessionSnapshot;
    readonly error?: string;
  }>;
  readonly approveTraining?: (params: {
    readonly sessionId?: string;
    readonly ticketId: string;
    readonly confirmationToken: string;
    readonly userApproved: true;
    readonly acknowledgedLocalRisk?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly session?: TrainingSessionSnapshot;
    readonly code?: string;
    readonly error?: string;
  }>;
  readonly cancelTraining?: (sessionId?: string) => Promise<{
    readonly ok: boolean;
    readonly session?: TrainingSessionSnapshot;
    readonly error?: string;
  }>;
  readonly buildTrainingVerificationCanvas?: (params: {
    readonly sessionId?: string;
    readonly strengthModel?: number;
  }) => Promise<
    | (TrainingVerifyCanvasResultPayload & { readonly session?: TrainingSessionSnapshot })
    | { readonly ok: false; readonly error?: string }
  >;
  readonly inspectEnvironment?: () => Promise<{
    readonly ok: boolean;
    readonly report?: EnvironmentDiagnosticReport;
    readonly discoveredDistros?: readonly DiscoveredDistroCandidate[];
    readonly curatedPacks?: readonly HydratedModelPackCard[];
    readonly bootstrapJob?: BootstrapJobSnapshot | null;
    readonly customNodes?: readonly InstalledCustomNodeStatus[];
    readonly customNodeJob?: CustomNodeJobSnapshot | null;
    readonly twinProfiles?: {
      readonly activeProfileId: TwinGpuProfileId;
      readonly profiles: readonly TwinGpuProfileSpec[];
    };
    readonly error?: string;
  }>;
  readonly scanExistingDistros?: (customRootDir?: string) => Promise<{
    readonly ok: boolean;
    readonly candidates?: readonly DiscoveredDistroCandidate[];
    readonly error?: string;
  }>;
  readonly applyEnvironmentConfig?: (patch: {
    readonly simulatorMode?: 'disabled' | 'rx9070xt_twin';
    readonly comfyInstallDir?: string;
    readonly comfySharedDir?: string;
    readonly pythonExecPath?: string;
    readonly hardwareProfile?: HardwareProfileSetting;
    readonly comfyBaseUrl?: string;
    readonly allowRemoteComfyBaseUrl?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly report?: EnvironmentDiagnosticReport;
    readonly health?: HealthSnapshotPayload;
    readonly curatedPacks?: readonly HydratedModelPackCard[];
    readonly workspace?: ScratchWorkspaceAst;
    readonly error?: string;
  }>;
  readonly prepareBootstrapPlan?: (params: {
    readonly mode: BootstrapJobMode;
    readonly targetRootDir?: string;
    readonly selectedPacks: readonly BootstrapModelPackId[];
  }) => Promise<{
    readonly ok: boolean;
    readonly job?: BootstrapJobSnapshot;
    readonly code?: string;
    readonly error?: string;
  }>;
  readonly claimBootstrapToken?: (planId: string) => Promise<{
    readonly ok: boolean;
    readonly planId?: string;
    readonly confirmationToken?: string;
    readonly expiresAt?: string;
    readonly error?: string;
  }>;
  readonly startApprovedBootstrap?: (params: {
    readonly planId: string;
    readonly confirmationToken: string;
    readonly userConfirmed: true;
  }) => Promise<{
    readonly ok: boolean;
    readonly job?: BootstrapJobSnapshot;
    readonly code?: string;
    readonly error?: string;
  }>;
  readonly cancelBootstrap?: () => Promise<{
    readonly ok: boolean;
    readonly job?: BootstrapJobSnapshot | null;
    readonly error?: string;
  }>;
  readonly useInstalledBasePack?: (packId: BootstrapModelPackId) => Promise<{
    readonly ok: boolean;
    readonly workspace?: ScratchWorkspaceAst;
    readonly compiled?: CompileOutput;
    readonly error?: string;
  }>;
  readonly uploadInputImage?: (params: {
    readonly filename: string;
    readonly dataBase64: string;
  }) => Promise<{
    readonly ok: boolean;
    readonly filename?: string;
    readonly relativePath?: string;
    readonly viewUrl?: string;
    readonly frozenRelPath?: string | null;
    readonly maskAreaKnown?: boolean;
    readonly maskAreaRatio?: number | null;
    readonly maskFrozenPath?: string | null;
    readonly maskFingerprint?: string | null;
    readonly error?: string;
  }>;
  readonly prepareCustomNodes?: (selectedNodes: readonly CuratedCustomNodeId[]) => Promise<{
    readonly ok: boolean;
    readonly job?: CustomNodeJobSnapshot;
    readonly error?: string;
  }>;
  readonly claimCustomNodeToken?: (ticketId: string) => Promise<{
    readonly ok: boolean;
    readonly ticketId?: string;
    readonly confirmationToken?: string;
    readonly expiresAt?: string;
    readonly error?: string;
  }>;
  readonly startApprovedCustomNodes?: (params: {
    readonly ticketId: string;
    readonly confirmationToken: string;
    readonly userConfirmed: true;
  }) => Promise<{
    readonly ok: boolean;
    readonly job?: CustomNodeJobSnapshot;
    readonly nodes?: readonly InstalledCustomNodeStatus[];
    readonly compiled?: CompileOutput;
    readonly error?: string;
  }>;
  readonly recoverCustomNode?: (jobId: string) => Promise<{
    readonly ok: boolean;
    readonly job?: CustomNodeJobSnapshot;
    readonly error?: string;
  }>;
  readonly toggleCustomNode?: (params: {
    readonly nodeId: CuratedCustomNodeId;
    readonly enabled: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly nodes?: readonly InstalledCustomNodeStatus[];
    readonly compiled?: CompileOutput;
    readonly error?: string;
  }>;
  readonly selectTwinProfile?: (profileId: TwinGpuProfileId) => Promise<{
    readonly ok: boolean;
    readonly activeProfileId?: TwinGpuProfileId;
    readonly profiles?: readonly TwinGpuProfileSpec[];
    readonly report?: EnvironmentDiagnosticReport;
    readonly curatedPacks?: readonly HydratedModelPackCard[];
    readonly health?: HealthSnapshotPayload;
    readonly error?: string;
  }>;
  readonly saveCustomTwinProfile?: (input: CustomTwinGpuProfileInput) => Promise<{
    readonly ok: boolean;
    readonly created?: TwinGpuProfileSpec;
    readonly activeProfileId?: TwinGpuProfileId;
    readonly profiles?: readonly TwinGpuProfileSpec[];
    readonly report?: EnvironmentDiagnosticReport;
    readonly curatedPacks?: readonly HydratedModelPackCard[];
    readonly health?: HealthSnapshotPayload;
    readonly error?: string;
  }>;
  readonly deleteCustomTwinProfile?: (profileId: TwinGpuProfileId) => Promise<{
    readonly ok: boolean;
    readonly activeProfileId?: TwinGpuProfileId;
    readonly profiles?: readonly TwinGpuProfileSpec[];
    readonly report?: EnvironmentDiagnosticReport;
    readonly curatedPacks?: readonly HydratedModelPackCard[];
    readonly health?: HealthSnapshotPayload;
    readonly error?: string;
  }>;
  readonly inspectWorkflow?: (params: {
    readonly filename?: string;
    readonly jsonText?: string;
    readonly dataBase64?: string;
    readonly applyToWorkspace?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly report?: WorkflowInspectionReport;
    readonly workspace?: ScratchWorkspaceAst;
    readonly compiled?: CompileOutput;
    readonly error?: string;
  }>;
  readonly fetchGallery?: (filter?: GalleryFilterQuery) => Promise<{
    readonly ok: boolean;
    readonly entries?: readonly GalleryArtworkRecord[];
    readonly error?: string;
  }>;
  readonly starGalleryEntry?: (params: {
    readonly entryId: string;
    readonly starred: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly entry?: GalleryArtworkRecord;
    readonly entries?: readonly GalleryArtworkRecord[];
    readonly error?: string;
  }>;
  readonly deleteGalleryEntry?: (entryId: string) => Promise<{
    readonly ok: boolean;
    readonly deletedEntryId?: string;
    readonly entries?: readonly GalleryArtworkRecord[];
    readonly error?: string;
  }>;
  readonly restoreGalleryEntry?: (params: {
    readonly entryId: string;
    readonly lockSeed?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly entry?: GalleryArtworkRecord;
    readonly workspace?: ScratchWorkspaceAst;
    readonly workspaceRevision?: number;
    readonly compiled?: CompileOutput;
    readonly error?: string;
  }>;
  readonly sendGalleryToInput?: (params: {
    readonly entryId: string;
    readonly target: GallerySendToInputTarget;
    readonly imageIndex?: number;
    readonly workspace?: ScratchWorkspaceAst;
  }) => Promise<{
    readonly ok: boolean;
    readonly relativePath?: string;
    readonly viewUrl?: string;
    readonly mountedBlockId?: string;
    readonly workspace?: ScratchWorkspaceAst;
    readonly compiled?: CompileOutput;
    readonly error?: string;
  }>;
  readonly fetchSweepStatus?: () => Promise<{
    readonly ok: boolean;
    readonly sweep?: BatchSweepSnapshot | null;
    readonly error?: string;
  }>;
  readonly previewBatchSweep?: (request: BatchSweepPlanRequest) => Promise<{
    readonly ok: boolean;
    readonly preview?: BatchSweepPreviewResult;
    readonly error?: string;
  }>;
  readonly startBatchSweep?: (params: {
    readonly request?: BatchSweepPlanRequest;
    readonly sweepId?: string;
    readonly userApproved: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly status?: string;
    readonly sweep?: BatchSweepSnapshot;
    readonly preview?: BatchSweepPreviewResult;
    readonly error?: string;
  }>;
  readonly cancelBatchSweep?: (sweepId?: string) => Promise<{
    readonly ok: boolean;
    readonly sweep?: BatchSweepSnapshot | null;
    readonly error?: string;
  }>;
  readonly applySweepCell?: (params: {
    readonly cellIndex: number;
    readonly sweepId?: string;
  }) => Promise<{
    readonly ok: boolean;
    readonly cellIndex?: number;
    readonly seed?: number;
    readonly workspace?: ScratchWorkspaceAst;
    readonly workspaceRevision?: number;
    readonly compiled?: CompileOutput;
    readonly error?: string;
  }>;
  readonly fetchHostSettings?: () => Promise<{
    readonly ok: boolean;
    readonly settings?: ComfyScratchPublicSettings;
    readonly error?: string;
  }>;
  readonly updateHostSettings?: (patch: ComfyScratchSettingsPatchRequest) => Promise<{
    readonly ok: boolean;
    readonly settings?: ComfyScratchPublicSettings;
    readonly health?: HealthSnapshotPayload;
    readonly updatedSecretKeys?: readonly ComfyScratchSecretKey[];
    readonly clearedSecretKeys?: readonly ComfyScratchSecretKey[];
    readonly code?: string;
    readonly error?: string;
  }>;
  readonly resolveMediaDiskPath?: (mediaViewUrl: string) => Promise<string | null>;
  readonly openEventStream?: (
    onEvent: (envelope: SseEventEnvelope) => void,
    onStatus: (status: SseConnectionState) => void,
  ) => () => void;
}

export interface CreateStudioStoreOptions {
  readonly initialWorkspace?: ScratchWorkspaceAst;
  readonly initialCustomPresets?: readonly CustomStylePresetRecord[];
  readonly maxUndoHistory?: number;
  readonly rejectFeedbackMs?: number;
  readonly undoToastMs?: number;
  readonly runtimeBridge?: ClientRuntimeBridge;
  readonly transport?: StudioTransport;
  /** Overrides the persisted 萌新学习模式 preference (tests / SSR). */
  readonly initialLearningMode?: boolean;
  /** Injectable clock for deterministic TTL/expiry verification. */
  readonly now?: () => number;
}

const DEFAULT_MAX_UNDO = 50;
const DEFAULT_REJECT_MS = 2800;
const DEFAULT_UNDO_TOAST_MS = 5000;

function inferActivePresetId(
  ast: ScratchWorkspaceAst,
  customPresets: readonly CustomStylePresetRecord[],
): string | null {
  const rootHat = ast.blocks[ast.rootHatId];
  const presetId = rootHat?.params.presetId;
  if (
    presetId === 'break_dimension_cinema_lighting' ||
    presetId === 'delicate_brush_anime_wallpaper'
  ) {
    return presetId;
  }
  if (
    typeof presetId === 'string' &&
    presetId.trim() &&
    customPresets.some((item) => item.presetId === presetId.trim())
  ) {
    return presetId.trim();
  }
  return null;
}

function createDefaultHealth(workspace: ScratchWorkspaceAst): HealthSnapshotPayload {
  return {
    ok: true,
    plugin: 'dsh-plugin-comfy-scratch',
    version: '0.2.3',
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
  trending: {
    category: 'character',
    isLoading: false,
    candidates: [],
    fromCache: false,
    cachedAt: null,
    expiresAt: null,
    proxyRequiredNotice: false,
    searchedSources: [],
    sourceErrors: [],
    loadedKey: null,
    lastErrorZh: null,
  },
};

const DEFAULT_TRAINING_STATE: TrainingDrawerState = {
  open: false,
  activeTab: 'dataset',
  session: null,
  isLoading: false,
  isImporting: false,
  isSubmittingApproval: false,
  isBuildingCanvas: false,
  lastErrorZh: null,
  unreadAgentDraftCount: 0,
};

const EMPTY_INSTALLED_MODELS: InstalledModelsMap = {
  checkpoints: [],
  unetModels: [],
  clipModels: [],
  vaeModels: [],
  loras: [],
  upscaleModels: [],
  controlnetModels: [],
};

const DEFAULT_CUSTOM_NODE_LIST: readonly InstalledCustomNodeStatus[] = CURATED_CUSTOM_NODE_PACKS.map(
  (spec) => ({
    ...spec,
    state: 'not_installed',
    installedPath: null,
    runtimeLoaded: null,
  }),
);

const DEFAULT_WORKFLOW_DOCTOR_STATE: WorkflowDoctorDrawerState = {
  open: false,
  isInspecting: false,
  jsonDraftText: '',
  report: null,
  lastErrorZh: null,
  unreadAgentReportCount: 0,
};

const DEFAULT_GALLERY_STATE: GalleryDrawerState = {
  open: false,
  isLoading: false,
  entries: [],
  query: '',
  archFilter: 'all',
  starredOnly: false,
  lastErrorZh: null,
};

const DEFAULT_STAGE_COMPARE_STATE: StageCompareState = {
  compareBeforeAfter: false,
  pinnedAnchorA: null,
  splitPct: 50,
};

const DEFAULT_INPAINT_MODAL_STATE: InpaintMaskModalState = {
  open: false,
  sessionId: 0,
  boundWorkspaceId: null,
  boundWorkspaceVersion: 0,
  boundStageSelectionVersion: 0,
  targetBlockId: null,
  sourceImageUrl: null,
  sourceFilename: 'inpaint_mask.png',
  sourceEntryId: null,
  refineContext: null,
};

const DEFAULT_SWEEP_STATE: BatchSweepDrawerState = {
  open: false,
  activeTab: 'seed_draw',
  isPreviewing: false,
  isSubmitting: false,
  preview: null,
  activeSweep: null,
  unreadAgentDraftCount: 0,
  lastErrorZh: null,
};

const DEFAULT_ENV_STATE: EnvDrawerState = {
  open: false,
  activeTab: 'bootstrap',
  isLoading: false,
  isApplying: false,
  bannerDismissed: false,
  report: null,
  discoveredDistros: [],
  curatedPacks: [],
  categoryFilter: 'recommended_for_gpu',
  selectedPackIds: ['illustrious_xl_v20', 'essential_upscale_vae_kit'],
  targetRootDirInput: '',
  customScanDirInput: '',
  bootstrapMode: 'full_engine_and_models',
  job: null,
  customNodes: DEFAULT_CUSTOM_NODE_LIST,
  selectedNodeIds: ['comfyui_controlnet_aux'],
  customNodeJob: null,
  twinActiveProfileId: 'mirror_host_gpu',
  twinProfiles: BUILTIN_TWIN_GPU_PROFILES,
  unreadAgentPlanCount: 0,
  lastErrorZh: null,
  localModels: EMPTY_INSTALLED_MODELS,
};

const DEFAULT_HOST_SETTINGS_STATE: HostSettingsDrawerState = {
  data: null,
  isLoading: false,
  isSaving: false,
  lastErrorZh: null,
  lastSavedAt: null,
};

/**
 * Creates the host-agnostic browser transport driven by `ClientRuntimeBridge` (T021-A).
 * Under DSH default bridge: uses relative `'comfy-scratch/api/...'` paths with zero hardcoded ports.
 * Under AGY / Standalone bridge: uses injected loopback `apiBaseUrl` + `X-Comfy-Scratch-Token` / `?token=`.
 */
export function createHostTransport(bridge?: ClientRuntimeBridge): StudioTransport {
  const resolvedBridge = bridge ?? getDefaultClientRuntimeBridge();
  const readHeaders = buildRuntimeFetchHeaders(resolvedBridge);
  const hasReadHeaders = Object.keys(readHeaders).length > 0;
  const writeHeaders = buildRuntimeFetchHeaders(resolvedBridge, { isWrite: true, json: true });

  const fetchGet = (subPath: string): Promise<Response> =>
    fetch(
      buildRuntimeApiUrl(resolvedBridge, subPath),
      hasReadHeaders ? { cache: 'no-store', headers: readHeaders } : { cache: 'no-store' },
    );

  const fetchWrite = (
    subPath: string,
    method: 'POST' | 'PUT',
    body: string,
  ): Promise<Response> =>
    fetch(buildRuntimeApiUrl(resolvedBridge, subPath), {
      method,
      headers: writeHeaders,
      body,
    });

  return {
    async fetchWorkspace() {
      if (typeof fetch !== 'function') return null;
      const resp = await fetchGet('api/workspace');
      if (!resp.ok) return null;
      return (await resp.json()) as {
        readonly workspace?: ScratchWorkspaceAst;
        readonly workspaceRevision?: number;
      };
    },
    async putWorkspace(workspace, options) {
      if (typeof fetch !== 'function') return;
      const resp = await fetchWrite(
        'api/workspace',
        'PUT',
        JSON.stringify({
          workspace,
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
        }),
      );
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly code?: string;
        readonly workspaceRevision?: number;
        readonly workspace?: ScratchWorkspaceAst;
        readonly error?: string;
      };
      return {
        ...parsed,
        ok: resp.ok && parsed.ok !== false,
        status: resp.status,
      };
    },
    async setWorkspaceGateMode(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持切换安全门禁' };
      const resp = await fetchWrite('api/workspace/gate-mode', 'POST', JSON.stringify(params));
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly code?: string;
        readonly workspace?: ScratchWorkspaceAst;
        readonly workspaceRevision?: number;
        readonly gateMode?: ExecutionGateMode;
        readonly workspaceConflict?: boolean;
        readonly error?: string;
      };
      return {
        ok: resp.ok && parsed.ok === true,
        status: resp.status,
        ...(typeof parsed.code === 'string' ? { code: parsed.code } : {}),
        ...(parsed.workspace ? { workspace: parsed.workspace } : {}),
        ...(typeof parsed.workspaceRevision === 'number'
          ? { workspaceRevision: parsed.workspaceRevision }
          : {}),
        ...(parsed.gateMode === 'review_first' || parsed.gateMode === 'auto_run'
          ? { gateMode: parsed.gateMode }
          : {}),
        ...(parsed.workspaceConflict === true ? { workspaceConflict: true } : {}),
        ...(parsed.error ? { error: parsed.error } : {}),
      };
    },
    async applyPreset(presetId, tier, options) {
      if (typeof fetch !== 'function') return;
      const resp = await fetchWrite(
        'api/workspace/preset',
        'POST',
        JSON.stringify({
          presetId,
          ...(tier ? { tier } : {}),
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
        }),
      );
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly code?: string;
        readonly workspace?: ScratchWorkspaceAst;
        readonly workspaceRevision?: number;
        readonly gateMode?: ExecutionGateMode;
        readonly error?: string;
      };
      return {
        ...parsed,
        ok: resp.ok && parsed.ok !== false,
        status: resp.status,
      };
    },
    async fetchPresets() {
      if (typeof fetch !== 'function') return { ok: false };
      const resp = await fetchGet('api/presets');
      if (!resp.ok) return { ok: false };
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly customPresets?: readonly CustomStylePresetRecord[];
      };
    },
    async saveCustomPreset(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持保存模板请求' };
      const resp = await fetchWrite('api/presets/save', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly created?: boolean;
        readonly preset?: CustomStylePresetRecord;
        readonly customPresets?: readonly CustomStylePresetRecord[];
        readonly workspace?: ScratchWorkspaceAst;
        readonly error?: string;
      };
    },
    async deleteCustomPreset(presetId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持删除模板请求' };
      const resp = await fetchWrite('api/presets/delete', 'POST', JSON.stringify({ presetId }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly deletedPresetId?: string;
        readonly customPresets?: readonly CustomStylePresetRecord[];
        readonly error?: string;
      };
    },
    async submitQueue(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持提交请求' };
      const resp = await fetchWrite('api/queue/submit', 'POST', JSON.stringify(params));
      return (await resp.json()) as { ok: boolean; status?: string; job?: QueueJobRecord; error?: string };
    },
    async retryDeadlockedJob(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持重试请求' };
      const resp = await fetchWrite('api/queue/retry-deadlock', 'POST', JSON.stringify(params));
      return (await resp.json()) as { ok: boolean; status?: string; job?: QueueJobRecord; error?: string };
    },
    async cancelJob(jobId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持取消请求' };
      const resp = await fetchWrite('api/queue/cancel', 'POST', JSON.stringify({ jobId }));
      return (await resp.json()) as { ok: boolean; job?: QueueJobRecord; error?: string };
    },
    async purgeVram() {
      if (typeof fetch !== 'function') return { ok: false };
      const resp = await fetchWrite('api/queue/free', 'POST', '{}');
      return { ok: resp.ok };
    },
    async updateIdlePolicy(patch) {
      if (typeof fetch !== 'function') return { ok: false };
      const resp = await fetchWrite('api/queue/idle-config', 'POST', JSON.stringify(patch));
      if (!resp.ok) return { ok: false };
      return (await resp.json()) as { ok: boolean; idleState?: Partial<IdlePolicyView> };
    },
    async fetchPopoutInfo() {
      if (typeof fetch !== 'function') return null;
      const resp = await fetchGet('api/stage/popout-info');
      if (!resp.ok) return null;
      return (await resp.json()) as StagePopoutInfoPayload;
    },
    async fetchLocalModels() {
      if (typeof fetch !== 'function') return { ok: false };
      const resp = await fetchGet('api/models');
      if (!resp.ok) return { ok: false };
      return (await resp.json()) as {
        ok: boolean;
        catalog?: Partial<InstalledModelsMap>;
      };
    },
    async probeLoraConnectivity(domesticOnly = false) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持连通性探测' };
      const resp = await fetchGet(`api/lora/probe?domesticOnly=${domesticOnly ? 'true' : 'false'}`);
      return (await resp.json()) as {
        ok: boolean;
        proxyProbe?: ProxyProbeStatus;
        error?: string;
      };
    },
    async fetchLoraTrending(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持读取热门榜单' };
      const qs = new URLSearchParams({
        arch: params.arch,
        category: params.category,
        domesticOnly: params.domesticOnly ? 'true' : 'false',
        ...(params.refresh ? { refresh: 'true' } : {}),
      });
      const resp = await fetchGet(`api/lora/trending?${qs.toString()}`);
      if (!resp.ok) return { ok: false, error: `热门榜单读取失败（HTTP ${resp.status}）` };
      return (await resp.json()) as { ok: boolean; error?: string } & Partial<LoraTrendingFeedResult>;
    },
    async searchLoras(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持搜 LoRA 请求' };
      const resp = await fetchWrite('api/lora/search', 'POST', JSON.stringify(params));
      return (await resp.json()) as { ok: boolean; error?: string } & Partial<LoraSearchResultPayload>;
    },
    async confirmDownloadLora(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持 LoRA 下载' };
      const resp = await fetchWrite('api/lora/download', 'POST', JSON.stringify(params));
      return (await resp.json()) as
        | LoraDownloadResultPayload
        | { readonly ok: false; readonly code?: string; readonly error?: string };
    },
    async mountLocalLora(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持挂载请求' };
      const resp = await fetchWrite('api/lora/mount', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly blockId?: string;
        readonly workspace?: ScratchWorkspaceAst;
        readonly error?: string;
      };
    },
    async fetchTrainingState() {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持获取炼丹状态' };
      const resp = await fetchGet('api/training/state');
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot | null;
        readonly error?: string;
      };
    },
    async upsertTrainingSession(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持炼丹会话请求' };
      const resp = await fetchWrite('api/training/session', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly error?: string;
      };
    },
    async importTrainingDataset(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持图集导入' };
      const resp = await fetchWrite('api/training/dataset/import', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly addedCount?: number;
        readonly error?: string;
      };
    },
    async curateTrainingDataset(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持图集校对' };
      const resp = await fetchWrite('api/training/dataset/curate', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly error?: string;
      };
    },
    async confirmTrainingGrid(sessionId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持图集确认' };
      const resp = await fetchWrite(
        'api/training/dataset/confirm',
        'POST',
        JSON.stringify(sessionId ? { sessionId } : {}),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly error?: string;
      };
    },
    async approveTraining(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持炼丹审批' };
      const resp = await fetchWrite('api/training/approve', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly code?: string;
        readonly error?: string;
      };
    },
    async cancelTraining(sessionId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持取消炼丹' };
      const resp = await fetchWrite(
        'api/training/cancel',
        'POST',
        JSON.stringify(sessionId ? { sessionId } : {}),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly session?: TrainingSessionSnapshot;
        readonly error?: string;
      };
    },
    async buildTrainingVerificationCanvas(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持生成验收画布' };
      const resp = await fetchWrite('api/training/verify-canvas', 'POST', JSON.stringify(params));
      return (await resp.json()) as
        | (TrainingVerifyCanvasResultPayload & { readonly session?: TrainingSessionSnapshot })
        | { readonly ok: false; readonly error?: string };
    },
    async inspectEnvironment() {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持环境体检' };
      const resp = await fetchGet('api/env/inspect');
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly report?: EnvironmentDiagnosticReport;
        readonly discoveredDistros?: readonly DiscoveredDistroCandidate[];
        readonly curatedPacks?: readonly HydratedModelPackCard[];
        readonly bootstrapJob?: BootstrapJobSnapshot | null;
        readonly customNodes?: readonly InstalledCustomNodeStatus[];
        readonly customNodeJob?: CustomNodeJobSnapshot | null;
        readonly twinProfiles?: {
          readonly activeProfileId: TwinGpuProfileId;
          readonly profiles: readonly TwinGpuProfileSpec[];
        };
        readonly error?: string;
      };
    },
    async scanExistingDistros(customRootDir) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持扫描整合包' };
      const resp = await fetchWrite(
        'api/env/scan',
        'POST',
        JSON.stringify(customRootDir ? { customRootDir } : {}),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly candidates?: readonly DiscoveredDistroCandidate[];
        readonly error?: string;
      };
    },
    async applyEnvironmentConfig(patch) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持切换环境配置' };
      const resp = await fetchWrite('api/env/apply', 'POST', JSON.stringify(patch));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly report?: EnvironmentDiagnosticReport;
        readonly health?: HealthSnapshotPayload;
        readonly curatedPacks?: readonly HydratedModelPackCard[];
        readonly workspace?: ScratchWorkspaceAst;
        readonly error?: string;
      };
    },
    async prepareBootstrapPlan(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持生成部署确认单' };
      const resp = await fetchWrite('api/env/bootstrap/prepare', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly job?: BootstrapJobSnapshot;
        readonly code?: string;
        readonly error?: string;
      };
    },
    async claimBootstrapToken(planId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持领取部署确认凭证' };
      const resp = await fetchWrite('api/env/bootstrap/claim', 'POST', JSON.stringify({ planId }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly planId?: string;
        readonly confirmationToken?: string;
        readonly expiresAt?: string;
        readonly error?: string;
      };
    },
    async startApprovedBootstrap(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持启动部署' };
      const resp = await fetchWrite('api/env/bootstrap/start', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly job?: BootstrapJobSnapshot;
        readonly code?: string;
        readonly error?: string;
      };
    },
    async cancelBootstrap() {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持取消部署' };
      const resp = await fetchWrite('api/env/bootstrap/cancel', 'POST', '{}');
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly job?: BootstrapJobSnapshot | null;
        readonly error?: string;
      };
    },
    async useInstalledBasePack(packId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持切换底座' };
      const resp = await fetchWrite('api/env/bootstrap/use-pack', 'POST', JSON.stringify({ packId }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly workspace?: ScratchWorkspaceAst;
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async uploadInputImage(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持上传参考图' };
      const resp = await fetchWrite('api/media/upload-input', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly filename?: string;
        readonly relativePath?: string;
        readonly viewUrl?: string;
        readonly frozenRelPath?: string | null;
        readonly maskAreaKnown?: boolean;
        readonly maskAreaRatio?: number | null;
        readonly maskFrozenPath?: string | null;
        readonly maskFingerprint?: string | null;
        readonly error?: string;
      };
    },
    async prepareCustomNodes(selectedNodes) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持生成扩展节点确认单' };
      const resp = await fetchWrite('api/env/nodes/prepare', 'POST', JSON.stringify({ selectedNodes }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly job?: CustomNodeJobSnapshot;
        readonly error?: string;
      };
    },
    async claimCustomNodeToken(ticketId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持领取扩展确认凭证' };
      const resp = await fetchWrite('api/env/nodes/claim', 'POST', JSON.stringify({ ticketId }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly ticketId?: string;
        readonly confirmationToken?: string;
        readonly expiresAt?: string;
        readonly error?: string;
      };
    },
    async startApprovedCustomNodes(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持安装扩展节点' };
      const resp = await fetchWrite('api/env/nodes/install', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly job?: CustomNodeJobSnapshot;
        readonly nodes?: readonly InstalledCustomNodeStatus[];
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async recoverCustomNode(jobId) {
      const resp = await fetchWrite('api/env/nodes/recover', 'POST', JSON.stringify({ jobId }));
      return await resp.json();
    },
    async toggleCustomNode(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持切换扩展节点状态' };
      const resp = await fetchWrite('api/env/nodes/toggle', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly nodes?: readonly InstalledCustomNodeStatus[];
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async selectTwinProfile(profileId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持切换仿真显卡画像' };
      const resp = await fetchWrite(
        'api/env/twin-profiles/select',
        'POST',
        JSON.stringify({ profileId }),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly activeProfileId?: TwinGpuProfileId;
        readonly profiles?: readonly TwinGpuProfileSpec[];
        readonly report?: EnvironmentDiagnosticReport;
        readonly curatedPacks?: readonly HydratedModelPackCard[];
        readonly health?: HealthSnapshotPayload;
        readonly error?: string;
      };
    },
    async saveCustomTwinProfile(input) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持保存自定义仿真显卡' };
      const resp = await fetchWrite('api/env/twin-profiles/save', 'POST', JSON.stringify(input));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly created?: TwinGpuProfileSpec;
        readonly activeProfileId?: TwinGpuProfileId;
        readonly profiles?: readonly TwinGpuProfileSpec[];
        readonly report?: EnvironmentDiagnosticReport;
        readonly curatedPacks?: readonly HydratedModelPackCard[];
        readonly health?: HealthSnapshotPayload;
        readonly error?: string;
      };
    },
    async deleteCustomTwinProfile(profileId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持删除自定义仿真显卡' };
      const resp = await fetchWrite(
        'api/env/twin-profiles/delete',
        'POST',
        JSON.stringify({ profileId }),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly activeProfileId?: TwinGpuProfileId;
        readonly profiles?: readonly TwinGpuProfileSpec[];
        readonly report?: EnvironmentDiagnosticReport;
        readonly curatedPacks?: readonly HydratedModelPackCard[];
        readonly health?: HealthSnapshotPayload;
        readonly error?: string;
      };
    },
    async inspectWorkflow(params) {
      const resp = await fetchWrite('api/workflow/inspect', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly report?: WorkflowInspectionReport;
        readonly workspace?: ScratchWorkspaceAst;
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async fetchGallery(filter) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持查询作品画廊' };
      const qs = new URLSearchParams();
      if (filter?.q) qs.set('q', filter.q);
      if (filter?.arch && filter.arch !== 'all') qs.set('arch', filter.arch);
      if (filter?.starredOnly) qs.set('starredOnly', 'true');
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      const resp = await fetchGet(`api/gallery/list${suffix}`);
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly entries?: readonly GalleryArtworkRecord[];
        readonly error?: string;
      };
    },
    async starGalleryEntry(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持星标操作' };
      const resp = await fetchWrite('api/gallery/star', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly entry?: GalleryArtworkRecord;
        readonly entries?: readonly GalleryArtworkRecord[];
        readonly error?: string;
      };
    },
    async deleteGalleryEntry(entryId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持删除作品' };
      const resp = await fetchWrite('api/gallery/delete', 'POST', JSON.stringify({ entryId }));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly deletedEntryId?: string;
        readonly entries?: readonly GalleryArtworkRecord[];
        readonly error?: string;
      };
    },
    async restoreGalleryEntry(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持恢复配方' };
      const resp = await fetchWrite('api/gallery/restore', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly entry?: GalleryArtworkRecord;
        readonly workspace?: ScratchWorkspaceAst;
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async sendGalleryToInput(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持送入参考图' };
      const resp = await fetchWrite('api/gallery/send-to-input', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly relativePath?: string;
        readonly viewUrl?: string;
        readonly mountedBlockId?: string;
        readonly workspace?: ScratchWorkspaceAst;
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async fetchSweepStatus() {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持读取批次状态' };
      const resp = await fetchGet('api/sweep/status');
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly sweep?: BatchSweepSnapshot | null;
        readonly error?: string;
      };
    },
    async previewBatchSweep(request) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持批次预检' };
      const resp = await fetchWrite('api/sweep/preview', 'POST', JSON.stringify(request));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly preview?: BatchSweepPreviewResult;
        readonly error?: string;
      };
    },
    async startBatchSweep(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持启动串行批次' };
      const bodyPayload = params.request
        ? {
            ...params.request,
            ...(params.sweepId ? { sweepId: params.sweepId } : {}),
            userApproved: params.userApproved,
          }
        : {
            ...(params.sweepId ? { sweepId: params.sweepId } : {}),
            userApproved: params.userApproved,
          };
      const resp = await fetchWrite('api/sweep/start', 'POST', JSON.stringify(bodyPayload));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly status?: string;
        readonly sweep?: BatchSweepSnapshot;
        readonly preview?: BatchSweepPreviewResult;
        readonly error?: string;
      };
    },
    async cancelBatchSweep(sweepId) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持停止批次' };
      const resp = await fetchWrite(
        'api/sweep/cancel',
        'POST',
        JSON.stringify(sweepId ? { sweepId } : {}),
      );
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly sweep?: BatchSweepSnapshot | null;
        readonly error?: string;
      };
    },
    async applySweepCell(params) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持采纳网格参数' };
      const resp = await fetchWrite('api/sweep/apply-cell', 'POST', JSON.stringify(params));
      return (await resp.json()) as {
        readonly ok: boolean;
        readonly cellIndex?: number;
        readonly seed?: number;
        readonly workspace?: ScratchWorkspaceAst;
        readonly compiled?: CompileOutput;
        readonly error?: string;
      };
    },
    async fetchHostSettings() {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持读取宿主设置' };
      const resp = await fetchGet('api/settings');
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly settings?: ComfyScratchPublicSettings;
        readonly error?: string;
      };
      return {
        ok: resp.ok && parsed.ok === true,
        ...(parsed.settings ? { settings: parsed.settings } : {}),
        ...(parsed.error ? { error: parsed.error } : {}),
      };
    },
    async updateHostSettings(patch) {
      if (typeof fetch !== 'function') return { ok: false, error: '当前环境不支持保存宿主设置' };
      const resp = await fetchWrite('api/settings', 'POST', JSON.stringify(patch));
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly settings?: ComfyScratchPublicSettings;
        readonly health?: HealthSnapshotPayload;
        readonly updatedSecretKeys?: readonly ComfyScratchSecretKey[];
        readonly clearedSecretKeys?: readonly ComfyScratchSecretKey[];
        readonly code?: string;
        readonly error?: string;
      };
      return {
        ok: resp.ok && parsed.ok === true,
        ...(parsed.settings ? { settings: parsed.settings } : {}),
        ...(parsed.health ? { health: parsed.health } : {}),
        ...(parsed.updatedSecretKeys ? { updatedSecretKeys: parsed.updatedSecretKeys } : {}),
        ...(parsed.clearedSecretKeys ? { clearedSecretKeys: parsed.clearedSecretKeys } : {}),
        ...(parsed.code ? { code: parsed.code } : {}),
        ...(parsed.error ? { error: parsed.error } : {}),
      };
    },
    async resolveMediaDiskPath(mediaViewUrl) {
      if (typeof fetch !== 'function') return null;
      const trimmed = mediaViewUrl.trim();
      if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
        return null;
      }
      const queryIdx = trimmed.indexOf('?');
      if (queryIdx < 0) return null;
      const queryParams = new URLSearchParams(trimmed.slice(queryIdx + 1));
      const filename = queryParams.get('filename') ?? '';
      if (!filename) return null;
      const type = queryParams.get('type') ?? 'output';
      const subfolder = queryParams.get('subfolder') ?? '';
      const nextParams = new URLSearchParams({ type, filename });
      if (subfolder) nextParams.set('subfolder', subfolder);
      const resp = await fetchGet(`api/media/resolve-path?${nextParams.toString()}`);
      if (!resp.ok) return null;
      const parsed = (await resp.json().catch(() => ({}))) as {
        readonly ok?: boolean;
        readonly imagePath?: string;
      };
      return parsed.ok === true && typeof parsed.imagePath === 'string' && parsed.imagePath.trim()
        ? parsed.imagePath.trim()
        : null;
    },
    openEventStream(onEvent, onStatus) {
      if (typeof EventSource !== 'function') {
        onStatus('offline');
        return () => {};
      }
      onStatus('connecting');
      const es = new EventSource(buildRuntimeEventStreamUrl(resolvedBridge));
      const eventTypes: readonly SseEventEnvelope['type'][] = [
        'snapshot',
        'workspace_updated',
        'presets_updated',
        'job_progress',
        'preview_frame',
        'watchdog_deadlock',
        'vram_purged',
        'lora_candidates',
        'lora_download_progress',
        'training_status',
        'bootstrap_progress',
        'custom_nodes_progress',
        'env_updated',
        'workflow_inspected',
        'gallery_updated',
        'sweep_updated',
        'settings_updated',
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

/** Backwards-compatible alias for `createHostTransport`. */
export const createRelativeHostTransport = createHostTransport;

export class StudioStore {
  private readonly listeners = new Set<() => void>();
  private readonly maxUndo: number;
  private readonly rejectFeedbackMs: number;
  private readonly undoToastMs: number;
  private readonly runtimeBridge: ClientRuntimeBridge;
  private readonly transport: StudioTransport;
  private readonly now: () => number;
  private loraTrendingReqSeq = 0;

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
  private customPresets: readonly CustomStylePresetRecord[] = [];
  private selectedStageJobId: string | null = null;
  private selectedGalleryEntryId: string | null = null;
  private selectedImageIndex = 0;
  private livePreview: LivePreviewFrame | null = null;
  private pipStageOpen = false;
  private popoutGuideNoticeZh: string | null;
  private awaitingApprovalNotice: AwaitingApprovalNotice | null = null;
  private lora: LoraDrawerState = DEFAULT_LORA_STATE;
  private training: TrainingDrawerState = DEFAULT_TRAINING_STATE;
  private env: EnvDrawerState = DEFAULT_ENV_STATE;
  private workflowDoctor: WorkflowDoctorDrawerState = DEFAULT_WORKFLOW_DOCTOR_STATE;
  private gallery: GalleryDrawerState = DEFAULT_GALLERY_STATE;
  private stageCompare: StageCompareState = DEFAULT_STAGE_COMPARE_STATE;
  private inpaintModal: InpaintMaskModalState = DEFAULT_INPAINT_MODAL_STATE;
  private sweep: BatchSweepDrawerState = DEFAULT_SWEEP_STATE;
  private learningMode: boolean;
  private hostCapabilities: HostCapabilities;
  private lastServerHostCapabilities: HostCapabilities | null = null;
  private loadedRecipeContext: {
    readonly recipePath: string;
    readonly workspaceId: string;
  } | null = null;
  private hostSettings: HostSettingsDrawerState = DEFAULT_HOST_SETTINGS_STATE;

  private noticeSeq = 0;
  private rejectTimer: ReturnType<typeof setTimeout> | null = null;
  private undoToastTimer: ReturnType<typeof setTimeout> | null = null;
  private highlightTimer: ReturnType<typeof setTimeout> | null = null;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSyncedUpdatedAt: string | null = null;
  private syncedBaselineWorkspace: ScratchWorkspaceAst;
  private syncedBaselineRevision = 0;
  private latestAuthoritativeHostSnapshot: {
    readonly workspace: ScratchWorkspaceAst;
    readonly revision: number;
  } | null = null;
  private pendingEditBaseRevision: number | null = null;
  private conflictDraft: WorkspaceConflictDraft | null = null;
  private hostWorkspaceRevision = 0;
  private localWorkspaceVersion = 0;
  private localUserEditSeq = 0;
  private lastSyncedUserEditSeq = 0;
  private lastUserCanvasEditVersion = 0;
  private lastStageSelectionEditVersion = 0;
  private stageSelectionVersion = 0;
  private inpaintSessionSeq = 0;
  private refineRequestSeq = 0;
  private activeRefineRequestCount = 0;
  private pendingWorkspaceSyncCount = 0;
  private pendingRecoveryAfterInflightSync = false;
  private pendingAgentUpdateNotice: {
    readonly revision: number;
    readonly changedBlockIds: readonly string[];
    readonly actionSummaryZh?: string;
  } | null = null;
  private syncAttemptSeq = 0;
  private activeConnections = 0;
  private closeEventStream: (() => void) | null = null;
  private cachedSnapshot: StudioStoreSnapshot;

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
    this.compiled = compileWorkspaceAst(this.workspace);
    this.health = createDefaultHealth(this.workspace);
    this.cachedSnapshot = this.buildSnapshot();
  }

  getRuntimeBridge(): ClientRuntimeBridge {
    return this.runtimeBridge;
  }

  private mergeHostCapabilities(incoming: HostCapabilities): HostCapabilities {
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

  private recomputeHostCapabilities(): HostCapabilities {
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
      activePresetId: inferActivePresetId(this.workspace, this.customPresets),
      customPresets: this.customPresets,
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
      gallery: this.gallery,
      stageCompare: this.stageCompare,
      inpaintModal: this.inpaintModal,
      sweep: this.sweep,
      learningMode: this.learningMode,
      hostCapabilities: this.hostCapabilities,
      hostSettings: this.hostSettings,
    };
  }

  private emit(): void {
    this.cachedSnapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      listener();
    }
  }

  private recordHostRevision(rev: unknown): void {
    if (typeof rev === 'number' && Number.isFinite(rev) && rev > 0) {
      this.hostWorkspaceRevision = Math.max(this.hostWorkspaceRevision, rev);
    }
  }

  /**
   * W3R-03 / W3R-09 / W3R-10: Always store the highest-revision authoritative Host AST and revision
   * as an atomic pair so an in-flight PUT or slow GET can NEVER combine an older AST with a newer revision.
   */
  private recordAuthoritativeHostSnapshot(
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

  private adoptAuthoritativeWorkspace(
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
    this.compiled = options?.compiled ?? compileWorkspaceAst(nextAst);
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

  private hasUncommittedLocalWorkspaceEdits(): boolean {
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
  private reconcileIncomingAuthoritativeWorkspace(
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

  private applyAgentWorkspaceSideEffects(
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

  private consumePendingAgentUpdateNotice(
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

  private saveRefineFailureRecoveryDraft(): void {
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
  private flushDeferredRecoveryAfterSyncSettles(wasSupersededAttempt: boolean): void {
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
  private setStageSelection(next: {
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

  private preserveConflictDraft(params: {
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

  private scheduleWorkspaceSync(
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

  private flashHighlight(blockIds: readonly string[]): void {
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
    this.compiled = compileWorkspaceAst(nextAst);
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
    this.compiled = compileWorkspaceAst(this.workspace);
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
    this.compiled = compileWorkspaceAst(this.workspace);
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
      rawArch === 'illustrious' || this.compiled.arch === 'illustrious' ? 'illustrious' : 'krea2';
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

  setLearningMode(on: boolean): void {
    if (this.learningMode === on) return;
    this.learningMode = on;
    writeLearningModePreference(on);
    this.flashStatus(
      on
        ? '已开启萌新学习模式：积木会用大白话介绍自己，点「?」看小百科'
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

  private upsertJobRecord(updatedJob: QueueJobRecord): void {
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

    const currentScope = this.computeLoraTrendingScope();
    if (this.lora.trending.loadedKey !== currentScope.key) {
      this.loraTrendingReqSeq += 1;
      this.lora = {
        ...this.lora,
        trending: {
          ...this.lora.trending,
          isLoading: false,
          candidates: [],
          loadedKey: null,
          expiresAt: null,
          lastErrorZh: null,
        },
      };
      this.emit();
      void this.refreshLoraTrending();
    } else if (!this.isTrendingCacheFresh(currentScope.key, this.now()) && !this.lora.trending.isLoading) {
      void this.refreshLoraTrending();
    }
  }

  /* ------------------------------------------------------------------------ */
  /* v0.2.3 Wave 2B: 热门角色 / 画风榜单（GET /api/lora/trending）            */
  /* ------------------------------------------------------------------------ */

  private computeLoraTrendingScope(): {
    readonly arch: ModelArch;
    readonly category: LoraTrendingTab;
    readonly domesticOnly: boolean;
    readonly key: string;
  } {
    const arch: ModelArch =
      this.lora.archFilter === 'auto' ? inferWorkspaceChainArch(this.workspace) : this.lora.archFilter;
    const category = this.lora.trending.category;
    const domesticOnly = this.lora.domesticOnly;
    return {
      arch,
      category,
      domesticOnly,
      key: `${arch}:${category}:${domesticOnly ? 'cn' : 'all'}`,
    };
  }

  /**
   * W3R-10: When `archFilter === 'auto'` and the workspace's derived model arch changes
   * (preset switch, restore, undo/redo, SSE update), immediately invalidate stale trending cards,
   * clear any stuck `isLoading` flag, and reload immediately if the LoRA drawer is open.
   */
  private reconcileLoraTrendingForWorkspaceArchChange(prevArch: ModelArch): void {
    if (this.lora.archFilter !== 'auto') return;
    const nextArch = inferWorkspaceChainArch(this.workspace);
    if (nextArch === prevArch) return;

    const nextScope = this.computeLoraTrendingScope();
    const hadLoadedOrLoading =
      this.lora.trending.loadedKey !== null ||
      this.lora.trending.candidates.length > 0 ||
      this.lora.trending.isLoading;
    if (!hadLoadedOrLoading && !this.lora.open) return;

    if (this.lora.trending.loadedKey !== nextScope.key || this.lora.trending.isLoading) {
      this.loraTrendingReqSeq += 1;
      const confirmingStaleTrending =
        this.lora.confirmingCandidateId !== null &&
        this.lora.trending.candidates.some(
          (c) => c.candidateId === this.lora.confirmingCandidateId,
        );
      this.lora = {
        ...this.lora,
        ...(confirmingStaleTrending ? { confirmingCandidateId: null } : {}),
        trending: {
          ...this.lora.trending,
          isLoading: false,
          candidates: [],
          loadedKey: null,
          expiresAt: null,
          lastErrorZh: null,
        },
      };
      if (this.lora.open) {
        void this.refreshLoraTrending();
      }
    }
  }

  /**
   * W3R-15: Missing or unparseable `ticketExpiresAt` MUST be treated as expired so
   * stale/incomplete confirmation payloads trigger automatic ticket renewal.
   */
  private isTrendingTicketFresh(card: LoraCandidateCard, nowMs: number): boolean {
    if (!card.confirmationToken) return false;
    if (typeof card.ticketExpiresAt !== 'string' || !card.ticketExpiresAt.trim()) {
      return false;
    }
    const expMs = Date.parse(card.ticketExpiresAt);
    return Number.isFinite(expMs) && expMs > nowMs + 15_000;
  }

  private isTrendingCacheFresh(expectedKey: string, nowMs: number): boolean {
    const { trending } = this.lora;
    if (trending.loadedKey !== expectedKey || trending.candidates.length === 0) return false;
    if (trending.expiresAt) {
      const feedExpMs = Date.parse(trending.expiresAt);
      if (!Number.isFinite(feedExpMs) || feedExpMs <= nowMs + 15_000) return false;
    }
    // W3-11 / W3R-15: Any card with a confirmation token whose ticket is expired OR missing/unparseable TTL
    // invalidates the cached trending feed so Host renews tickets before confirmation.
    const anyTicketExpired = trending.candidates.some(
      (c) => Boolean(c.confirmationToken) && !this.isTrendingTicketFresh(c, nowMs),
    );
    return !anyTicketExpired;
  }

  setLoraTrendingCategory(category: LoraTrendingTab): void {
    if (this.lora.trending.category === category) return;
    this.loraTrendingReqSeq += 1;
    this.lora = {
      ...this.lora,
      trending: {
        ...this.lora.trending,
        category,
        isLoading: false,
        candidates: [],
        loadedKey: null,
        expiresAt: null,
        lastErrorZh: null,
      },
    };
    this.emit();
    void this.refreshLoraTrending();
  }

  async refreshLoraTrending(options?: { readonly force?: boolean }): Promise<boolean> {
    const fetchTrending = this.transport.fetchLoraTrending;
    if (!fetchTrending) return false;
    const scope = this.computeLoraTrendingScope();
    const { arch, category, domesticOnly, key } = scope;
    if (!options?.force && this.isTrendingCacheFresh(key, this.now())) {
      return true;
    }
    const reqSeq = ++this.loraTrendingReqSeq;
    const scopeChanged = this.lora.trending.loadedKey !== key;
    this.lora = {
      ...this.lora,
      trending: {
        ...this.lora.trending,
        isLoading: true,
        ...(scopeChanged ? { candidates: [], loadedKey: null, expiresAt: null } : {}),
        lastErrorZh: null,
      },
    };
    this.emit();
    try {
      const res = await fetchTrending({ arch, category, domesticOnly, refresh: options?.force === true });
      // W3-07 / W3R-10: Drop stale responses unless BOTH request sequence AND full (arch/category/domestic) scope match!
      // If reqSeq is still latest yet scope drifted without launching a newer request, never leave isLoading stuck true!
      if (reqSeq !== this.loraTrendingReqSeq) {
        return false;
      }
      if (this.computeLoraTrendingScope().key !== key) {
        if (this.lora.trending.isLoading) {
          this.lora = {
            ...this.lora,
            trending: { ...this.lora.trending, isLoading: false, candidates: [], loadedKey: null },
          };
          this.emit();
        }
        return false;
      }
      if (!res.ok) {
        this.lora = {
          ...this.lora,
          trending: {
            ...this.lora.trending,
            isLoading: false,
            loadedKey: key,
            lastErrorZh: res.error ?? '热门榜单暂时读不到，稍后点「刷新」再试',
          },
        };
        this.emit();
        return false;
      }
      const sourceErrors: LoraSearchSourceError[] = Object.entries(res.sourceErrors ?? {})
        .filter((pair): pair is [string, string] => typeof pair[1] === 'string')
        .map(([source, message]) => ({ source: source as LoraSourceId, message }));
      this.lora = {
        ...this.lora,
        trending: {
          ...this.lora.trending,
          isLoading: false,
          candidates: (res.candidates ?? []).filter((c) => !c.incompatibleBase),
          fromCache: res.fromCache === true,
          cachedAt: res.cachedAt ?? null,
          expiresAt: res.expiresAt ?? null,
          proxyRequiredNotice: res.proxyRequiredNotice === true,
          searchedSources: res.searchedSources ?? [],
          sourceErrors,
          loadedKey: key,
          lastErrorZh: null,
        },
      };
      this.emit();
      return true;
    } catch {
      // W3-07 / W3R-10: Error path MUST also verify request sequence + full scope and clear stuck loading!
      if (reqSeq !== this.loraTrendingReqSeq) {
        return false;
      }
      if (this.computeLoraTrendingScope().key !== key) {
        if (this.lora.trending.isLoading) {
          this.lora = {
            ...this.lora,
            trending: { ...this.lora.trending, isLoading: false, candidates: [], loadedKey: null },
          };
          this.emit();
        }
        return false;
      }
      this.lora = {
        ...this.lora,
        trending: {
          ...this.lora.trending,
          isLoading: false,
          loadedKey: key,
          lastErrorZh: '离线预览模式无法读取热门榜单',
        },
      };
      this.emit();
      return false;
    }
  }

  /**
   * Moves a trending card into the confirmable candidate list and opens the cover
   * confirmation ticket — trending never bypasses manual `.safetensors` confirmation.
   * W3-11 / W3R-10 / W3R-15: Verifies current scope key AND fresh parseable ticket TTL,
   * automatically renewing trending metadata on drift or expiration.
   */
  openTrendingConfirmTicket(candidateId: string): boolean {
    const currentScope = this.computeLoraTrendingScope();
    if (this.lora.trending.loadedKey !== currentScope.key) {
      this.loraTrendingReqSeq += 1;
      this.lora = {
        ...this.lora,
        confirmingCandidateId: null,
        lastErrorZh: '当前画布底座架构或筛选已切换，正在按新架构刷新热门榜单，请稍候重新核对确认',
        trending: {
          ...this.lora.trending,
          isLoading: false,
          candidates: [],
          loadedKey: null,
          expiresAt: null,
        },
      };
      this.emit();
      void this.refreshLoraTrending({ force: false });
      return false;
    }
    const card = this.lora.trending.candidates.find((c) => c.candidateId === candidateId);
    if (!card || !card.confirmationToken) {
      this.lora = { ...this.lora, lastErrorZh: '这张榜单卡片的确认票据已过期，请点「刷新」后再试' };
      this.emit();
      return false;
    }
    if (!this.isTrendingTicketFresh(card, this.now())) {
      this.lora = {
        ...this.lora,
        lastErrorZh: '这张榜单卡片的确认票据已过期或缺少有效期，正在自动续签元数据并刷新卡片，请稍候重新核对确认',
      };
      this.emit();
      void this.refreshLoraTrending({ force: false });
      return false;
    }
    const exists = this.lora.candidates.some((c) => c.candidateId === candidateId);
    this.lora = {
      ...this.lora,
      candidates: exists
        ? this.lora.candidates.map((c) => (c.candidateId === candidateId ? { ...card, ...pickDownloadState(c) } : c))
        : [card, ...this.lora.candidates],
      confirmingCandidateId: candidateId,
      lastErrorZh: null,
    };
    this.emit();
    return true;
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
    this.loraTrendingReqSeq += 1;
    this.lora = {
      ...this.lora,
      archFilter,
      trending: {
        ...this.lora.trending,
        isLoading: false,
        candidates: [],
        loadedKey: null,
        expiresAt: null,
        lastErrorZh: null,
      },
    };
    this.emit();
    if (this.lora.open) void this.refreshLoraTrending();
  }

  setLoraDomesticOnly(domesticOnly: boolean, rerunSearch = false): void {
    const changed = this.lora.domesticOnly !== domesticOnly;
    if (changed) this.loraTrendingReqSeq += 1;
    this.lora = {
      ...this.lora,
      domesticOnly,
      lastErrorZh: null,
      ...(changed
        ? {
            trending: {
              ...this.lora.trending,
              isLoading: false,
              candidates: [],
              loadedKey: null,
              expiresAt: null,
              lastErrorZh: null,
            },
          }
        : {}),
    };
    this.emit();
    if (rerunSearch) {
      void this.searchLoras({ domesticOnly });
    }
    if (this.lora.open) void this.refreshLoraTrending();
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
          this.adoptAuthoritativeWorkspace(res.workspace, {
            ...(res.compiled ? { compiled: res.compiled } : {}),
            workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
          });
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
          this.adoptAuthoritativeWorkspace(res.workspace, {
            workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
          });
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

  // ==================== T007: Cloud-First ai-toolkit LoRA Training Drawer ====================

  openTrainingDrawer(options?: { readonly tab?: TrainingDrawerTab }): void {
    const inferredTab: TrainingDrawerTab =
      options?.tab ??
      (this.training.session &&
      (this.training.session.status === 'training_running' ||
        this.training.session.status === 'cancelling' ||
        this.training.session.status === 'uploading_dataset' ||
        this.training.session.status === 'downloading_artifact' ||
        this.training.session.status === 'verifying_safetensors' ||
        this.training.session.status === 'completed')
        ? 'progress'
        : this.training.session?.gridConfirmed
          ? 'approval'
          : 'dataset');

    this.training = {
      ...this.training,
      open: true,
      activeTab: inferredTab,
      unreadAgentDraftCount: 0,
      lastErrorZh: null,
    };
    this.emit();

    if (!this.training.session) {
      void this.hydrateOrInitTrainingSession();
    }
  }

  closeTrainingDrawer(): void {
    if (!this.training.open) return;
    this.training = {
      ...this.training,
      open: false,
    };
    this.emit();
  }

  setTrainingTab(tab: TrainingDrawerTab): void {
    if (this.training.activeTab === tab) return;
    this.training = {
      ...this.training,
      activeTab: tab,
      lastErrorZh: null,
    };
    this.emit();
  }

  // ==================== T011: Distro Compatibility & Auto-Adaptive Bootstrap ====================

  openEnvDrawer(options?: {
    readonly tab?: EnvDrawerTab;
    readonly categoryFilter?: EnvModelCategoryFilter;
    readonly bootstrapMode?: BootstrapJobMode;
  }): void {
    const inferredMode: BootstrapJobMode =
      options?.bootstrapMode ??
      (this.health.simulatorMode === 'disabled' ? 'models_only' : 'full_engine_and_models');
    const inferredTab: EnvDrawerTab =
      options?.tab ??
      (this.env.job &&
      (this.env.job.status === 'running' || this.env.job.status === 'awaiting_confirmation')
        ? 'bootstrap'
        : this.health.hasExistingLocalDistro && this.health.simulatorMode === 'rx9070xt_twin'
          ? 'existing'
          : 'bootstrap');

    this.env = {
      ...this.env,
      open: true,
      activeTab: inferredTab,
      bootstrapMode: inferredMode,
      ...(options?.categoryFilter ? { categoryFilter: options.categoryFilter } : {}),
      unreadAgentPlanCount: 0,
      lastErrorZh: null,
    };
    this.emit();
    void this.refreshEnvironmentInspection();
    if (inferredTab === 'settings' || this.hostCapabilities.showBuiltinSettingsTab) {
      void this.refreshHostSettings();
    }
  }

  closeEnvDrawer(): void {
    if (!this.env.open) return;
    this.env = {
      ...this.env,
      open: false,
    };
    this.emit();
  }

  dismissEnvBanner(): void {
    if (this.env.bannerDismissed) return;
    this.env = {
      ...this.env,
      bannerDismissed: true,
    };
    this.emit();
  }

  setEnvTab(tab: EnvDrawerTab): void {
    if (this.env.activeTab === tab) return;
    this.env = {
      ...this.env,
      activeTab: tab,
      lastErrorZh: null,
    };
    this.emit();
    if (tab === 'settings') {
      void this.refreshHostSettings();
    }
  }

  async refreshHostSettings(): Promise<ComfyScratchPublicSettings | null> {
    if (!this.transport.fetchHostSettings) return this.hostSettings.data;
    this.hostSettings = {
      ...this.hostSettings,
      isLoading: true,
      lastErrorZh: null,
    };
    this.emit();
    try {
      const res = await this.transport.fetchHostSettings();
      if (res.ok && res.settings) {
        this.hostCapabilities = this.mergeHostCapabilities(res.settings.hostCapabilities);
        this.hostSettings = {
          ...this.hostSettings,
          data: res.settings,
          isLoading: false,
          lastErrorZh: null,
        };
        this.emit();
        return res.settings;
      }
      this.hostSettings = {
        ...this.hostSettings,
        isLoading: false,
        lastErrorZh: res.error ?? '读取运行设置失败',
      };
      this.emit();
      return null;
    } catch {
      this.hostSettings = {
        ...this.hostSettings,
        isLoading: false,
        lastErrorZh: '无法连接宿主读取运行设置',
      };
      this.emit();
      return null;
    }
  }

  async saveHostSettings(patch: ComfyScratchSettingsPatchRequest): Promise<boolean> {
    if (!this.transport.updateHostSettings) return false;
    this.hostSettings = {
      ...this.hostSettings,
      isSaving: true,
      lastErrorZh: null,
    };
    this.emit();
    try {
      const res = await this.transport.updateHostSettings(patch);
      if (res.ok && res.settings) {
        if (res.health) {
          this.health = res.health;
        }
        this.hostCapabilities = this.mergeHostCapabilities(res.settings.hostCapabilities);
        this.hostSettings = {
          data: res.settings,
          isLoading: false,
          isSaving: false,
          lastErrorZh: null,
          lastSavedAt: new Date(this.now()).toISOString(),
        };
        this.flashStatus('运行设置已保存并热生效');
        this.emit();
        return true;
      }
      this.hostSettings = {
        ...this.hostSettings,
        isSaving: false,
        lastErrorZh: res.error ?? '保存设置失败，请检查输入项',
      };
      this.emit();
      return false;
    } catch {
      this.hostSettings = {
        ...this.hostSettings,
        isSaving: false,
        lastErrorZh: '保存设置请求异常',
      };
      this.emit();
      return false;
    }
  }

  setEnvCategoryFilter(categoryFilter: EnvModelCategoryFilter): void {
    this.env = {
      ...this.env,
      categoryFilter,
    };
    this.emit();
  }

  setEnvBootstrapMode(bootstrapMode: BootstrapJobMode): void {
    this.env = {
      ...this.env,
      bootstrapMode,
      lastErrorZh: null,
    };
    this.emit();
  }

  setEnvTargetRootDir(targetRootDirInput: string): void {
    this.env = {
      ...this.env,
      targetRootDirInput,
    };
    this.emit();
  }

  setEnvCustomScanDir(customScanDirInput: string): void {
    this.env = {
      ...this.env,
      customScanDirInput,
    };
    this.emit();
  }

  private recomputeHydratedCuratedPacks(selectedIds: readonly BootstrapModelPackId[]): readonly HydratedModelPackCard[] {
    if (!this.env.report) return this.env.curatedPacks;
    return hydrateCuratedModelPacks({
      gpu: this.env.report.detectedGpu,
      installedFiles: this.env.report.installedModelFiles,
      selectedPackIds: selectedIds,
    });
  }

  toggleSelectedModelPack(packId: BootstrapModelPackId): void {
    const exists = this.env.selectedPackIds.includes(packId);
    const nextSelected = exists
      ? this.env.selectedPackIds.filter((id) => id !== packId)
      : [...this.env.selectedPackIds, packId];
    this.env = {
      ...this.env,
      selectedPackIds: nextSelected,
      curatedPacks: this.recomputeHydratedCuratedPacks(nextSelected),
      lastErrorZh: null,
    };
    this.emit();
  }

  selectQuickPackBundle(
    bundle: 'gpu_recommended' | 'anime_starter' | 'photoreal_oriental' | 'engine_only',
  ): void {
    let nextSelected: BootstrapModelPackId[];
    if (bundle === 'engine_only') {
      nextSelected = [];
    } else if (bundle === 'anime_starter') {
      nextSelected = ['illustrious_xl_v20', 'noobai_xl_v11', 'essential_upscale_vae_kit'];
    } else if (bundle === 'photoreal_oriental') {
      nextSelected = ['juggernaut_xl_v11', 'helloworld_xl_70', 'essential_upscale_vae_kit'];
    } else if (this.env.report) {
      nextSelected = [...getRecommendedInitialPacksForGpu(this.env.report.detectedGpu)];
    } else {
      nextSelected = ['illustrious_xl_v20', 'juggernaut_xl_v11', 'essential_upscale_vae_kit'];
    }

    this.env = {
      ...this.env,
      selectedPackIds: nextSelected,
      curatedPacks: this.recomputeHydratedCuratedPacks(nextSelected),
      lastErrorZh: null,
    };
    this.emit();
  }

  async refreshEnvironmentInspection(): Promise<EnvironmentDiagnosticReport | null> {
    if (!this.transport.inspectEnvironment) return null;
    this.env = { ...this.env, isLoading: true, lastErrorZh: null };
    this.emit();

    try {
      const res = await this.transport.inspectEnvironment();
      if (!res.ok || !res.report) {
        this.env = {
          ...this.env,
          isLoading: false,
          lastErrorZh: res.error ?? '读取环境体检报告失败',
        };
        this.emit();
        return null;
      }

      const recVol =
        res.report.diskVolumes.find((v) => v.recommended) ?? res.report.diskVolumes[0];
      const nextTargetInput =
        this.env.targetRootDirInput.trim() || recVol?.defaultInstallRoot || '';

      const autoSelected =
        this.env.report === null && res.report.detectedGpu.canBootstrapLocal
          ? [...getRecommendedInitialPacksForGpu(res.report.detectedGpu)]
          : this.env.selectedPackIds;

      const hydratedPacks = hydrateCuratedModelPacks({
        gpu: res.report.detectedGpu,
        installedFiles: res.report.installedModelFiles,
        selectedPackIds: autoSelected,
      });

      this.env = {
        ...this.env,
        isLoading: false,
        report: res.report,
        discoveredDistros: res.discoveredDistros ?? this.env.discoveredDistros,
        curatedPacks: hydratedPacks,
        selectedPackIds: autoSelected,
        targetRootDirInput: nextTargetInput,
        bootstrapMode:
          res.report.simulatorMode === 'disabled' ? 'models_only' : this.env.bootstrapMode,
        job: res.bootstrapJob !== undefined ? res.bootstrapJob : this.env.job,
        customNodes:
          res.customNodes ?? res.report.installedCustomNodes ?? this.env.customNodes,
        customNodeJob:
          res.customNodeJob !== undefined ? res.customNodeJob : this.env.customNodeJob,
        ...(res.twinProfiles
          ? {
              twinActiveProfileId: res.twinProfiles.activeProfileId,
              twinProfiles: res.twinProfiles.profiles,
            }
          : {}),
        localModels: res.report.installedModelFiles,
      };
      this.lora = {
        ...this.lora,
        allLocalLoras: res.report.installedModelFiles.loras,
      };
      this.emit();
      return res.report;
    } catch (err) {
      this.env = {
        ...this.env,
        isLoading: false,
        lastErrorZh: err instanceof Error ? err.message : '环境体检请求失败',
      };
      this.emit();
      return null;
    }
  }

  async scanForLocalDistros(customDir?: string): Promise<void> {
    if (!this.transport.scanExistingDistros) return;
    const dir = (customDir ?? this.env.customScanDirInput).trim() || undefined;
    this.env = { ...this.env, isLoading: true, lastErrorZh: null };
    this.emit();

    try {
      const res = await this.transport.scanExistingDistros(dir);
      if (!res.ok) {
        this.env = {
          ...this.env,
          isLoading: false,
          lastErrorZh: res.error ?? '扫描整合包失败',
        };
        this.emit();
        return;
      }
      this.env = {
        ...this.env,
        isLoading: false,
        discoveredDistros: res.candidates ?? [],
      };
      this.emit();
    } catch (err) {
      this.env = {
        ...this.env,
        isLoading: false,
        lastErrorZh: err instanceof Error ? err.message : '扫描整合包异常',
      };
      this.emit();
    }
  }

  async bindDiscoveredDistro(candidate: DiscoveredDistroCandidate): Promise<boolean> {
    if (!this.transport.applyEnvironmentConfig) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();

    try {
      const res = await this.transport.applyEnvironmentConfig({
        simulatorMode: 'disabled',
        comfyInstallDir: candidate.comfyCodeDir,
        comfySharedDir: candidate.primaryAssetRoot,
        pythonExecPath: candidate.pythonExecPath,
        hardwareProfile: 'auto',
      });
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '绑定整合包失败',
        };
        this.emit();
        return false;
      }
      if (res.health) {
        this.health = res.health;
      }
      if (res.workspace) {
        this.adoptAuthoritativeWorkspace(res.workspace, {
          workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
        });
      }
      this.env = {
        ...this.env,
        isApplying: false,
        bootstrapMode: 'models_only',
        ...(res.report
          ? {
              report: res.report,
              localModels: res.report.installedModelFiles,
              curatedPacks: hydrateCuratedModelPacks({
                gpu: res.report.detectedGpu,
                installedFiles: res.report.installedModelFiles,
                selectedPackIds: this.env.selectedPackIds,
              }),
            }
          : {}),
      };
      this.flashStatus(`已无损接入「${candidate.labelZh}」（原位模型互通已激活）`);
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '绑定整合包请求异常',
      };
      this.emit();
      return false;
    }
  }

  /**
   * v0.2.3 Wave 2B: applies manually typed / pasted paths (install dir, shared assets,
   * Python interpreter, ComfyUI base URL) through `POST /comfy-scratch/api/env/apply`.
   */
  async applyManualEnvironmentPaths(input: ManualEnvironmentPathsInput): Promise<boolean> {
    if (!this.transport.applyEnvironmentConfig) return false;
    const clean = (v: string | undefined) =>
      typeof v === 'string' ? v.trim().replace(/^"(.*)"$/, '$1').trim() : '';
    const comfyInstallDir = clean(input.comfyInstallDir);
    const comfySharedDir = clean(input.comfySharedDir);
    const pythonExecPath = clean(input.pythonExecPath);
    const comfyBaseUrl = clean(input.comfyBaseUrl);
    const fail = (msg: string): false => {
      this.env = { ...this.env, lastErrorZh: msg };
      this.emit();
      return false;
    };
    if (!comfyInstallDir && !comfySharedDir && !pythonExecPath && !comfyBaseUrl) {
      return fail('至少填一项路径或地址再应用');
    }
    const absolutePathRe = /^(?:[a-zA-Z]:[\\/]|\/)/;
    for (const [label, value] of [
      ['ComfyUI 安装目录', comfyInstallDir],
      ['共享模型目录', comfySharedDir],
      ['Python 解释器', pythonExecPath],
    ] as const) {
      if (value && !absolutePathRe.test(value)) {
        return fail(`「${label}」需要填完整的绝对路径（以盘符开头，如 E:\\...）`);
      }
      if (value && /(^|[\\/])\.\.([\\/]|$)/.test(value)) {
        return fail(`「${label}」里不能包含 .. 上级目录跳转`);
      }
    }
    let normalizedBaseUrl = '';
    let isRemoteBaseUrl = false;
    if (comfyBaseUrl) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(comfyBaseUrl);
      } catch {
        return fail('ComfyUI 地址格式无效，需要以 http:// 或 https:// 开头');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return fail('ComfyUI 地址需要以 http:// 或 https:// 开头');
      }
      if (parsedUrl.username !== '' || parsedUrl.password !== '') {
        return fail('ComfyUI 地址不能包含内嵌用户名或密码');
      }
      if ((parsedUrl.pathname !== '/' && parsedUrl.pathname !== '') || parsedUrl.search !== '' || parsedUrl.hash !== '') {
        return fail('ComfyUI 地址只能填协议加主机与端口，不能带子路径、查询串或锚点');
      }
      const host = parsedUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      const isLoopback =
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host);
      isRemoteBaseUrl = !isLoopback;
      if (isRemoteBaseUrl && input.allowRemoteBaseUrl !== true) {
        return fail(
          `非本机地址（${parsedUrl.origin}）会将提示词和工作流发往该主机；如确认连接，请勾选「允许连接非本机 ComfyUI 地址」`,
        );
      }
      normalizedBaseUrl = parsedUrl.origin;
    }

    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.applyEnvironmentConfig({
        ...(input.exitSimulator !== false ? { simulatorMode: 'disabled' as const } : {}),
        ...(comfyInstallDir ? { comfyInstallDir } : {}),
        ...(comfySharedDir ? { comfySharedDir } : {}),
        ...(pythonExecPath ? { pythonExecPath } : {}),
        ...(normalizedBaseUrl ? { comfyBaseUrl: normalizedBaseUrl } : {}),
        ...(isRemoteBaseUrl && input.allowRemoteBaseUrl === true
          ? { allowRemoteComfyBaseUrl: true }
          : {}),
      });
      if (!res.ok) {
        this.env = { ...this.env, isApplying: false, lastErrorZh: res.error ?? '应用手动路径失败' };
        this.emit();
        return false;
      }
      if (res.health) this.health = res.health;
      if (res.workspace) {
        this.adoptAuthoritativeWorkspace(res.workspace, {
          workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
        });
      }
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.report
          ? {
              report: res.report,
              localModels: res.report.installedModelFiles,
              curatedPacks:
                res.curatedPacks ??
                hydrateCuratedModelPacks({
                  gpu: res.report.detectedGpu,
                  installedFiles: res.report.installedModelFiles,
                  selectedPackIds: this.env.selectedPackIds,
                }),
            }
          : {}),
      };
      const warn = res.report && (!res.report.mainPyExists || !res.report.pythonExists);
      this.flashStatus(
        warn
          ? '路径已保存，但体检发现 main.py 或 Python 解释器不存在，请核对后重新填写'
          : '已应用手动填写的路径并完成重新体检',
      );
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '应用手动路径请求异常',
      };
      this.emit();
      return false;
    }
  }

  async switchBackToSimulator(): Promise<boolean> {
    if (!this.transport.applyEnvironmentConfig) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();

    try {
      const res = await this.transport.applyEnvironmentConfig({
        simulatorMode: 'rx9070xt_twin',
      });
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '切换仿真器失败',
        };
        this.emit();
        return false;
      }
      if (res.health) {
        this.health = res.health;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        bootstrapMode: 'full_engine_and_models',
        ...(res.report ? { report: res.report } : {}),
      };
      this.flashStatus('已切回内置零显存体验沙盒（0 显存占用）');
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '切换零显存沙盒异常',
      };
      this.emit();
      return false;
    }
  }

  async uploadReferenceImageForBlock(
    blockId: string,
    file: { readonly name: string; readonly dataBase64: string },
  ): Promise<boolean> {
    if (!this.transport.uploadInputImage) return false;
    try {
      const res = await this.transport.uploadInputImage({
        filename: file.name,
        dataBase64: file.dataBase64,
      });
      if (!res.ok || !res.relativePath) {
        this.flashStatus(res.error ?? '参考图安全校验未通过');
        return false;
      }
      this.updateBlockParam(blockId, 'imagePath', res.relativePath);
      if (res.frozenRelPath) {
        this.updateBlockParam(blockId, 'imageFrozenPath', res.frozenRelPath);
        this.updateBlockParam(blockId, 'imageMeasuredSource', res.relativePath);
      }
      const targetBlock = this.workspace.blocks[blockId];
      if (targetBlock?.kind === 'image_load_inpaint_mask' && res.maskAreaKnown === true) {
        this.updateBlockParam(blockId, 'maskPath', res.relativePath);
        this.updateBlockParam(blockId, 'maskAreaKnown', true);
        if (typeof res.maskAreaRatio === 'number') {
          this.updateBlockParam(blockId, 'maskAreaRatio', res.maskAreaRatio);
        }
        this.updateBlockParam(blockId, 'maskMeasuredSource', res.relativePath);
        if (res.maskFrozenPath) {
          this.updateBlockParam(blockId, 'maskFrozenPath', res.maskFrozenPath);
        }
        if (res.maskFingerprint) {
          this.updateBlockParam(blockId, 'maskFingerprint', res.maskFingerprint);
        }
      }
      this.flashStatus(`参考图已通过安全校验并导入：${res.relativePath}`);
      return true;
    } catch (err) {
      this.flashStatus(err instanceof Error ? err.message : '上传参考图异常');
      return false;
    }
  }

  toggleSelectedCustomNode(nodeId: CuratedCustomNodeId): void {
    const exists = this.env.selectedNodeIds.includes(nodeId);
    const nextSelected = exists
      ? this.env.selectedNodeIds.filter((id) => id !== nodeId)
      : [...this.env.selectedNodeIds, nodeId];
    this.env = {
      ...this.env,
      selectedNodeIds: nextSelected,
      lastErrorZh: null,
    };
    this.emit();
  }

  async prepareCustomNodeInstallTicket(): Promise<boolean> {
    if (!this.transport.prepareCustomNodes) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.prepareCustomNodes(this.env.selectedNodeIds);
      if (!res.ok || !res.job) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '生成扩展节点确认单失败',
        };
        this.emit();
        return false;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        customNodeJob: res.job,
      };
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '生成扩展节点确认单异常',
      };
      this.emit();
      return false;
    }
  }

  async confirmAndStartCustomNodeInstall(): Promise<boolean> {
    if (!this.transport.startApprovedCustomNodes) return false;
    let ticket = this.env.customNodeJob?.ticket;
    if (ticket && !ticket.confirmationToken && this.transport.claimCustomNodeToken) {
      const claimed = await this.transport.claimCustomNodeToken(ticket.ticketId);
      if (claimed.ok && claimed.confirmationToken && this.env.customNodeJob?.ticket) {
        ticket = {
          ...this.env.customNodeJob.ticket,
          confirmationToken: claimed.confirmationToken,
        };
        this.env = {
          ...this.env,
          customNodeJob: {
            ...this.env.customNodeJob,
            ticket,
          },
        };
      }
    }
    if (!ticket?.confirmationToken) {
      this.env = {
        ...this.env,
        lastErrorZh: '当前确认单缺少单会话 confirmationToken，请点击重新生成确认单后再确认安装。',
      };
      this.emit();
      return false;
    }
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.startApprovedCustomNodes({
        ticketId: ticket.ticketId,
        confirmationToken: ticket.confirmationToken,
        userConfirmed: true,
      });
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '扩展节点安装失败',
        };
        this.emit();
        return false;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.job ? { customNodeJob: res.job } : {}),
        ...(res.nodes ? { customNodes: res.nodes } : {}),
      };
      if (res.compiled) {
        this.compiled = res.compiled;
      }
      this.flashStatus('✓ 扩展节点安装完成（PyTorch GPU 环境已受锁保护）');
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '安装扩展节点异常',
      };
      this.emit();
      return false;
    }
  }

  async recoverCustomNodeInstall(): Promise<void> {
    const job = this.env.customNodeJob;
    if (!job?.rollbackRecovery || this.env.isApplying || !this.transport.recoverCustomNode) return;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.recoverCustomNode(job.jobId);
      if (!res.ok) throw new Error(res.error ?? '扩展回滚未完成');
      if (res.job && this.env.customNodeJob?.jobId === job.jobId) {
        this.env = { ...this.env, customNodeJob: res.job };
      }
      this.flashStatus('已恢复扩展安装前的状态');
    } catch (err) {
      this.env = { ...this.env, lastErrorZh: err instanceof Error ? err.message : '恢复扩展失败' };
    } finally {
      this.env = { ...this.env, isApplying: false };
      this.emit();
    }
  }

  async toggleInstalledCustomNode(
    nodeId: CuratedCustomNodeId,
    enabled: boolean,
  ): Promise<boolean> {
    if (!this.transport.toggleCustomNode) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.toggleCustomNode({ nodeId, enabled });
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '切换扩展节点启停状态失败',
        };
        this.emit();
        return false;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.nodes ? { customNodes: res.nodes } : {}),
      };
      if (res.compiled) {
        this.compiled = res.compiled;
      }
      this.flashStatus(enabled ? '已重新启用扩展节点包' : '已将扩展节点包隔离停用 (.disabled)');
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '切换扩展节点状态异常',
      };
      this.emit();
      return false;
    }
  }

  async selectTwinGpuProfile(profileId: TwinGpuProfileId): Promise<boolean> {
    if (!this.transport.selectTwinProfile) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.selectTwinProfile(profileId);
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '切换仿真显卡画像失败',
        };
        this.emit();
        return false;
      }
      if (res.health) this.health = res.health;
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.activeProfileId ? { twinActiveProfileId: res.activeProfileId } : {}),
        ...(res.profiles ? { twinProfiles: res.profiles } : {}),
        ...(res.report ? { report: res.report } : {}),
        ...(res.curatedPacks ? { curatedPacks: res.curatedPacks } : {}),
      };
      this.flashStatus(`已切换零显存沙盒仿真显卡：${res.report?.detectedGpu.modelName ?? profileId}`);
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '切换仿真显卡画像异常',
      };
      this.emit();
      return false;
    }
  }

  async saveCustomTwinGpuProfile(input: CustomTwinGpuProfileInput): Promise<boolean> {
    if (!this.transport.saveCustomTwinProfile) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.saveCustomTwinProfile(input);
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '保存自定义仿真显卡失败',
        };
        this.emit();
        return false;
      }
      if (res.health) this.health = res.health;
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.activeProfileId ? { twinActiveProfileId: res.activeProfileId } : {}),
        ...(res.profiles ? { twinProfiles: res.profiles } : {}),
        ...(res.report ? { report: res.report } : {}),
        ...(res.curatedPacks ? { curatedPacks: res.curatedPacks } : {}),
      };
      this.flashStatus(`✓ 已新增并激活自定义仿真显卡：${res.created?.modelName ?? input.modelName}`);
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '保存自定义仿真显卡异常',
      };
      this.emit();
      return false;
    }
  }

  async deleteCustomTwinGpuProfile(profileId: TwinGpuProfileId): Promise<boolean> {
    if (!this.transport.deleteCustomTwinProfile) return false;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.deleteCustomTwinProfile(profileId);
      if (!res.ok) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '删除自定义仿真显卡失败',
        };
        this.emit();
        return false;
      }
      if (res.health) this.health = res.health;
      this.env = {
        ...this.env,
        isApplying: false,
        ...(res.activeProfileId ? { twinActiveProfileId: res.activeProfileId } : {}),
        ...(res.profiles ? { twinProfiles: res.profiles } : {}),
        ...(res.report ? { report: res.report } : {}),
        ...(res.curatedPacks ? { curatedPacks: res.curatedPacks } : {}),
      };
      this.flashStatus('已移除自定义仿真显卡画像');
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '删除自定义仿真显卡异常',
      };
      this.emit();
      return false;
    }
  }

  async prepareBootstrapTicket(overrideMode?: BootstrapJobMode): Promise<boolean> {
    if (!this.transport.prepareBootstrapPlan) return false;
    const mode = overrideMode ?? this.env.bootstrapMode;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();

    try {
      const targetRootDir =
        mode === 'full_engine_and_models'
          ? this.env.targetRootDirInput.trim() || undefined
          : undefined;
      const res = await this.transport.prepareBootstrapPlan({
        mode,
        ...(targetRootDir ? { targetRootDir } : {}),
        selectedPacks: this.env.selectedPackIds,
      });
      if (!res.ok || !res.job) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '生成确认单失败',
        };
        this.emit();
        return false;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        job: res.job,
      };
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '生成确认单请求失败',
      };
      this.emit();
      return false;
    }
  }

  async confirmAndStartBootstrap(): Promise<boolean> {
    if (!this.transport.startApprovedBootstrap) return false;
    let ticket = this.env.job?.ticket;
    if (ticket && !ticket.confirmationToken && this.transport.claimBootstrapToken) {
      const claimed = await this.transport.claimBootstrapToken(ticket.planId);
      if (claimed.ok && claimed.confirmationToken && this.env.job?.ticket) {
        ticket = {
          ...this.env.job.ticket,
          confirmationToken: claimed.confirmationToken,
        };
        this.env = {
          ...this.env,
          job: {
            ...this.env.job,
            ticket,
          },
        };
      }
    }
    if (!ticket || !ticket.confirmationToken) {
      // If ticket came from Agent Tool (stripped token) and claim unavailable, refresh via UI prepare first!
      const prepared = await this.prepareBootstrapTicket(this.env.job?.mode);
      if (!prepared || !this.env.job?.ticket?.confirmationToken) {
        return false;
      }
    }
    const activeTicket = this.env.job!.ticket!;
    this.env = { ...this.env, isApplying: true, lastErrorZh: null };
    this.emit();

    try {
      const res = await this.transport.startApprovedBootstrap({
        planId: activeTicket.planId,
        confirmationToken: activeTicket.confirmationToken!,
        userConfirmed: true,
      });
      if (!res.ok || !res.job) {
        this.env = {
          ...this.env,
          isApplying: false,
          lastErrorZh: res.error ?? '启动部署被拦截',
        };
        this.emit();
        return false;
      }
      this.env = {
        ...this.env,
        isApplying: false,
        job: res.job,
      };
      this.emit();
      return true;
    } catch (err) {
      this.env = {
        ...this.env,
        isApplying: false,
        lastErrorZh: err instanceof Error ? err.message : '启动部署请求异常',
      };
      this.emit();
      return false;
    }
  }

  async cancelActiveBootstrapJob(): Promise<void> {
    if (!this.transport.cancelBootstrap) return;
    const res = await this.transport.cancelBootstrap().catch(() => ({ ok: false, job: null }));
    if (res.ok && res.job) {
      this.env = { ...this.env, job: res.job };
      this.emit();
    }
  }

  async applyBasePackToCanvas(packId: BootstrapModelPackId): Promise<boolean> {
    if (!this.transport.useInstalledBasePack) return false;
    const res = await this.transport.useInstalledBasePack(packId);
    if (!res.ok || !res.workspace) {
      this.env = {
        ...this.env,
        lastErrorZh: res.error ?? '切换画布底座失败',
      };
      this.emit();
      return false;
    }
    this.adoptAuthoritativeWorkspace(res.workspace, {
      ...(res.compiled ? { compiled: res.compiled } : {}),
      workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
    });
    this.flashStatus(`已切换当前画布底座并应用推荐采样参数`);
    this.emit();
    return true;
  }

  /* ------------------------------------------------------------------------ */
  /* T015: Persistent Artwork Gallery, A/B Split Compare & RGBA Inpaint Modal */
  /* ------------------------------------------------------------------------ */

  openGalleryDrawer(): void {
    this.gallery = {
      ...this.gallery,
      open: true,
      lastErrorZh: null,
    };
    this.emit();
    void this.refreshGallery();
  }

  closeGalleryDrawer(): void {
    if (!this.gallery.open) return;
    this.gallery = {
      ...this.gallery,
      open: false,
      lastErrorZh: null,
    };
    this.emit();
  }

  setGalleryFilter(patch: {
    readonly query?: string;
    readonly archFilter?: 'all' | 'krea2' | 'illustrious';
    readonly starredOnly?: boolean;
  }): void {
    this.gallery = {
      ...this.gallery,
      ...(patch.query !== undefined ? { query: patch.query } : {}),
      ...(patch.archFilter !== undefined ? { archFilter: patch.archFilter } : {}),
      ...(patch.starredOnly !== undefined ? { starredOnly: patch.starredOnly } : {}),
    };
    this.emit();
  }

  async refreshGallery(): Promise<void> {
    if (!this.transport.fetchGallery) return;
    this.gallery = { ...this.gallery, isLoading: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.fetchGallery();
      if (res.ok && Array.isArray(res.entries)) {
        this.gallery = {
          ...this.gallery,
          isLoading: false,
          entries: res.entries,
          lastErrorZh: null,
        };
      } else {
        this.gallery = {
          ...this.gallery,
          isLoading: false,
          lastErrorZh: res.error ?? '读取作品画廊失败',
        };
      }
    } catch (err) {
      this.gallery = {
        ...this.gallery,
        isLoading: false,
        lastErrorZh: err instanceof Error ? err.message : '读取作品画廊异常',
      };
    }
    this.emit();
  }

  async toggleGalleryStar(entryId: string, starred: boolean): Promise<boolean> {
    if (!this.transport.starGalleryEntry) {
      this.gallery = {
        ...this.gallery,
        entries: this.gallery.entries.map((e) =>
          e.entryId === entryId ? { ...e, starred } : e,
        ),
      };
      this.emit();
      return true;
    }
    try {
      const res = await this.transport.starGalleryEntry({ entryId, starred });
      if (!res.ok) {
        this.gallery = { ...this.gallery, lastErrorZh: res.error ?? '更新星标失败' };
        this.emit();
        return false;
      }
      if (Array.isArray(res.entries)) {
        this.gallery = { ...this.gallery, entries: res.entries, lastErrorZh: null };
      } else if (res.entry) {
        this.gallery = {
          ...this.gallery,
          entries: this.gallery.entries.map((e) => (e.entryId === entryId ? res.entry! : e)),
          lastErrorZh: null,
        };
      }
      this.flashStatus(starred ? '已星标收藏该作品（永久豁免自动淘汰）' : '已取消星标收藏');
      this.emit();
      return true;
    } catch (err) {
      this.gallery = {
        ...this.gallery,
        lastErrorZh: err instanceof Error ? err.message : '更新星标异常',
      };
      this.emit();
      return false;
    }
  }

  async deleteGalleryEntry(entryId: string): Promise<boolean> {
    if (!this.transport.deleteGalleryEntry) {
      this.gallery = {
        ...this.gallery,
        entries: this.gallery.entries.filter((e) => e.entryId !== entryId),
      };
      if (this.selectedGalleryEntryId === entryId) {
        this.setStageSelection({ galleryEntryId: null });
      }
      if (this.stageCompare.pinnedAnchorA?.sourceId === entryId) {
        this.stageCompare = { ...this.stageCompare, pinnedAnchorA: null };
      }
      this.emit();
      return true;
    }
    try {
      const res = await this.transport.deleteGalleryEntry(entryId);
      if (!res.ok) {
        this.gallery = { ...this.gallery, lastErrorZh: res.error ?? '删除画廊作品失败' };
        this.emit();
        return false;
      }
      if (Array.isArray(res.entries)) {
        this.gallery = { ...this.gallery, entries: res.entries, lastErrorZh: null };
      } else {
        this.gallery = {
          ...this.gallery,
          entries: this.gallery.entries.filter((e) => e.entryId !== entryId),
          lastErrorZh: null,
        };
      }
      if (this.selectedGalleryEntryId === entryId) {
        this.setStageSelection({ galleryEntryId: null });
      }
      if (this.stageCompare.pinnedAnchorA?.sourceId === entryId) {
        this.stageCompare = { ...this.stageCompare, pinnedAnchorA: null };
      }
      this.flashStatus('已删除画廊作品并清理无引用资产文件');
      this.emit();
      return true;
    } catch (err) {
      this.gallery = {
        ...this.gallery,
        lastErrorZh: err instanceof Error ? err.message : '删除画廊作品异常',
      };
      this.emit();
      return false;
    }
  }

  async restoreGalleryEntry(entryId: string, lockSeed = true): Promise<boolean> {
    if (this.transport.restoreGalleryEntry) {
      try {
        const res = await this.transport.restoreGalleryEntry({ entryId, lockSeed });
        if (!res.ok || !res.workspace) {
          this.gallery = { ...this.gallery, lastErrorZh: res.error ?? '恢复配方失败' };
          this.emit();
          return false;
        }
        const resRev =
          typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0
            ? res.workspaceRevision
            : undefined;
        this.recordAuthoritativeHostSnapshot(res.workspace, resRev);
        this.lastSyncedUpdatedAt = res.workspace.updatedAt;
        this.commitWorkspace(
          res.workspace,
          lockSeed ? '从画廊恢复配方并锁定 Seed' : '从画廊恢复配方',
          { syncHost: false, markDirty: true },
        );
        this.syncedBaselineWorkspace = res.workspace;
        if (resRev !== undefined) {
          this.syncedBaselineRevision = resRev;
        }
        this.lastSyncedUserEditSeq = this.localUserEditSeq;
        this.pendingEditBaseRevision = null;
        this.flashStatus(
          lockSeed
            ? `已恢复配方并锁定 Seed #${res.entry?.seed ?? ''}（未自动出图）`
            : '已恢复原作品积木配方（未自动出图）',
        );
        return true;
      } catch (err) {
        this.gallery = {
          ...this.gallery,
          lastErrorZh: err instanceof Error ? err.message : '恢复配方异常',
        };
        this.emit();
        return false;
      }
    }
    const localEntry = this.gallery.entries.find((e) => e.entryId === entryId);
    if (!localEntry) return false;
    this.commitWorkspace(localEntry.workspaceSnapshot, '从画廊恢复配方', { markDirty: true });
    return true;
  }

  async sendGalleryEntryToInput(
    entryId: string,
    target: GallerySendToInputTarget,
    imageIndex = 0,
  ): Promise<boolean> {
    if (!this.transport.sendGalleryToInput) return false;
    try {
      const res = await this.transport.sendGalleryToInput({
        entryId,
        target,
        imageIndex,
        workspace: this.workspace,
      });
      if (!res.ok || !res.workspace) {
        this.gallery = { ...this.gallery, lastErrorZh: res.error ?? '送入画布积木失败' };
        this.emit();
        return false;
      }
      const sendInputRev = (res as { workspaceRevision?: number }).workspaceRevision;
      if (typeof sendInputRev === 'number' && sendInputRev > 0) {
        this.recordAuthoritativeHostSnapshot(res.workspace, sendInputRev);
      } else {
        this.recordHostRevision(sendInputRev);
      }
      this.lastSyncedUpdatedAt = res.workspace.updatedAt;
      this.commitWorkspace(res.workspace, `画廊作品送入 ${target}`, {
        syncHost: false,
        markDirty: true,
        ...(res.mountedBlockId ? { highlightBlockIds: [res.mountedBlockId] } : {}),
      });
      this.syncedBaselineWorkspace = res.workspace;
      if (typeof sendInputRev === 'number' && sendInputRev > 0) {
        this.syncedBaselineRevision = sendInputRev;
      }
      this.lastSyncedUserEditSeq = this.localUserEditSeq;
      this.pendingEditBaseRevision = null;
      if (res.mountedBlockId) {
        this.selectedBlockId = res.mountedBlockId;
      }
      const labelZh =
        target === 'img2img'
          ? '图生图参考底图'
          : target === 'controlnet'
            ? 'ControlNet 精准控图'
            : '局部重绘遮罩';
      this.flashStatus(`已将作品送入「${labelZh}」积木（自动解除互斥冲突，未自动出图）`);
      this.emit();
      return true;
    } catch (err) {
      this.gallery = {
        ...this.gallery,
        lastErrorZh: err instanceof Error ? err.message : '送入参考图异常',
      };
      this.emit();
      return false;
    }
  }

  toggleBeforeAfterCompare(): void {
    this.stageCompare = {
      ...this.stageCompare,
      pinnedAnchorA: null,
      compareBeforeAfter: !this.stageCompare.compareBeforeAfter,
    };
    this.emit();
  }

  pinCompareAnchorA(anchor: StageCompareAnchor): void {
    this.stageCompare = {
      ...this.stageCompare,
      compareBeforeAfter: false,
      pinnedAnchorA: anchor,
    };
    this.flashStatus(`已钉选 ${anchor.labelZh} 为对比基准 A，点选另一张作品即可卷帘对比`);
    this.emit();
  }

  clearCompareAnchorA(): void {
    if (!this.stageCompare.pinnedAnchorA && !this.stageCompare.compareBeforeAfter) return;
    this.stageCompare = {
      ...this.stageCompare,
      pinnedAnchorA: null,
      compareBeforeAfter: false,
    };
    this.emit();
  }

  setCompareSplitPct(pct: number): void {
    const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 50));
    if (this.stageCompare.splitPct === clamped) return;
    this.stageCompare = {
      ...this.stageCompare,
      splitPct: clamped,
    };
    this.emit();
  }

  openInpaintMaskModal(options?: {
    readonly targetBlockId?: string | null;
    readonly sourceImageUrl?: string | null;
    readonly sourceFilename?: string;
    readonly sourceEntryId?: string | null;
    readonly refineContext?: InpaintRefineContext | null;
  }): void {
    this.inpaintSessionSeq += 1;
    this.inpaintModal = {
      open: true,
      sessionId: this.inpaintSessionSeq,
      boundWorkspaceId: this.workspace.workspaceId,
      boundWorkspaceVersion: this.localWorkspaceVersion,
      boundStageSelectionVersion: this.stageSelectionVersion,
      targetBlockId: options?.targetBlockId ?? null,
      sourceImageUrl: options?.sourceImageUrl ?? null,
      sourceFilename: options?.sourceFilename?.trim() || 'inpaint_mask.png',
      sourceEntryId: options?.sourceEntryId ?? null,
      refineContext: options?.refineContext ?? null,
    };
    this.emit();
  }

  /**
   * v0.2.3 Wave 2B + W3-04/W3-12: one-click 「局部精修」 from an N-draw / X-Y grid cell,
   * a gallery artwork or the stage. Restores that image's exact recipe (locked seed) when
   * known, confirms 「先审积木再跑」 with Host BEFORE opening the modal, and reports honestly
   * when falling back to the current canvas recipe & seed.
   */
  async sendImageToInpaintRefine(request: InpaintRefineRequest): Promise<boolean> {
    this.activeRefineRequestCount += 1;
    let ok = false;
    try {
      ok = await this.executeSendImageToInpaintRefine(request);
      return ok;
    } finally {
      this.activeRefineRequestCount = Math.max(0, this.activeRefineRequestCount - 1);
      // W3R-09 / W3R6-06: If refine exited with failure (e.g., gate rejected or threw) after cancelling our
      // debounced save, restore conditional saving for any remaining unconfirmed local edits immediately when
      // idle, OR arm deferred recovery so the moment an earlier in-flight PUT finishes, newer edits are saved!
      if (
        !ok &&
        this.activeRefineRequestCount === 0 &&
        this.conflictDraft === null &&
        this.syncTimer === null &&
        this.hasUncommittedLocalWorkspaceEdits()
      ) {
        if (this.pendingWorkspaceSyncCount > 0) {
          this.pendingRecoveryAfterInflightSync = true;
        } else if (this.transport.putWorkspace) {
          this.pendingRecoveryAfterInflightSync = false;
          this.scheduleWorkspaceSync(this.workspace, { preserveDraftOnFailure: true });
        } else {
          this.pendingRecoveryAfterInflightSync = false;
          this.saveRefineFailureRecoveryDraft();
        }
      }
    }
  }

  private async executeSendImageToInpaintRefine(request: InpaintRefineRequest): Promise<boolean> {
    // W3R-09: Capture request generation, user edit sequence, and edit baseline BEFORE the VERY FIRST async op
    // (including archived recipe restore with `galleryEntryId` and sweep cell restore)!
    const reqSeq = ++this.refineRequestSeq;
    const entryUserEditSeq = this.localUserEditSeq;
    const entryWorkspace = this.workspace;
    const entryBaselineAst = this.syncedBaselineWorkspace;
    const hadPendingLocalSyncAtEntry =
      this.syncTimer !== null || this.pendingWorkspaceSyncCount > 0;
    const userEditedCanvasSinceStageSelect =
      this.lastUserCanvasEditVersion > this.lastStageSelectionEditVersion;
    // Cancel any queued debounced workspace PUT so an older `auto_run` snapshot cannot race ahead
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }

    let imageUrl: string | undefined;
    let filename = 'refine.png';
    let labelZh = '';
    let sourceSeed: number | null = null;
    let sourceEntryId: string | null = null;
    let recipeRestored = false;
    let editedDuringRestore = false;

    const restoreGalleryEntryPreservingConcurrentEdits = async (entryId: string): Promise<boolean> => {
      if (this.transport.restoreGalleryEntry) {
        try {
          const res = await this.transport.restoreGalleryEntry({ entryId, lockSeed: true });
          if (reqSeq !== this.refineRequestSeq) return false;
          if (!res.ok || !res.workspace) {
            this.gallery = { ...this.gallery, lastErrorZh: res.error ?? '恢复配方失败' };
            this.emit();
            return false;
          }
          const resRev =
            typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0
              ? res.workspaceRevision
              : undefined;
          this.recordAuthoritativeHostSnapshot(res.workspace, resRev);

          if (this.localUserEditSeq !== entryUserEditSeq) {
            // W3R-09: User typed/edited while slow gallery restore was in flight!
            // Do NOT clobber `this.workspace` with the archived recipe — keep user's edit for 3-way reconciliation!
            editedDuringRestore = true;
            if (this.syncTimer) {
              clearTimeout(this.syncTimer);
              this.syncTimer = null;
            }
            return true;
          }

          // No concurrent user edits during restore -> adopt latest paired Host snapshot cleanly (with undo entry)
          // without bumping `localUserEditSeq`!
          const adoptedRestorePair =
            this.latestAuthoritativeHostSnapshot &&
            resRev !== undefined &&
            this.latestAuthoritativeHostSnapshot.revision > resRev
              ? this.latestAuthoritativeHostSnapshot
              : { workspace: res.workspace, revision: resRev };
          this.past = [
            ...this.past.slice(-(this.maxUndo - 1)),
            {
              workspace: this.workspace,
              labelZh: '从画廊恢复配方并锁定 Seed',
              timestamp: this.now(),
            },
          ];
          this.future = [];
          this.adoptAuthoritativeWorkspace(adoptedRestorePair.workspace, {
            workspaceRevision: adoptedRestorePair.revision,
          });
          this.dirtyFromPreset = true;
          this.emit();
          return true;
        } catch (err) {
          if (reqSeq !== this.refineRequestSeq) return false;
          this.gallery = {
            ...this.gallery,
            lastErrorZh: err instanceof Error ? err.message : '恢复配方异常',
          };
          this.emit();
          return false;
        }
      }
      const localEntry = this.gallery.entries.find((e) => e.entryId === entryId);
      if (!localEntry) return false;
      this.past = [
        ...this.past.slice(-(this.maxUndo - 1)),
        {
          workspace: this.workspace,
          labelZh: '从画廊恢复配方',
          timestamp: this.now(),
        },
      ];
      this.future = [];
      this.adoptAuthoritativeWorkspace(localEntry.workspaceSnapshot, { markSynced: false });
      this.dirtyFromPreset = true;
      this.emit();
      return true;
    };

    const applySweepCellPreservingConcurrentEdits = async (
      cellIndex: number,
      sweepId?: string,
    ): Promise<boolean> => {
      if (!this.transport.applySweepCell) {
        this.sweep = { ...this.sweep, lastErrorZh: '当前环境不支持采纳单元格参数' };
        this.emit();
        return false;
      }
      try {
        const res = await this.transport.applySweepCell({
          cellIndex,
          ...(sweepId
            ? { sweepId }
            : this.sweep.activeSweep?.sweepId
              ? { sweepId: this.sweep.activeSweep.sweepId }
              : {}),
        });
        if (reqSeq !== this.refineRequestSeq) return false;
        if (!res.ok || !res.workspace) {
          this.sweep = { ...this.sweep, lastErrorZh: res.error ?? '采纳该格参数失败' };
          this.emit();
          return false;
        }
        const resRev =
          typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0
            ? res.workspaceRevision
            : undefined;
        this.recordAuthoritativeHostSnapshot(res.workspace, resRev);
        this.sweep = { ...this.sweep, open: false, lastErrorZh: null };

        if (this.localUserEditSeq !== entryUserEditSeq) {
          editedDuringRestore = true;
          if (this.syncTimer) {
            clearTimeout(this.syncTimer);
            this.syncTimer = null;
          }
          this.emit();
          return true;
        }

        const adoptedSweepPair =
          this.latestAuthoritativeHostSnapshot &&
          resRev !== undefined &&
          this.latestAuthoritativeHostSnapshot.revision > resRev
            ? this.latestAuthoritativeHostSnapshot
            : { workspace: res.workspace, revision: resRev };
        this.past = [
          ...this.past.slice(-(this.maxUndo - 1)),
          {
            workspace: this.workspace,
            labelZh: `采纳批次第 ${cellIndex + 1} 格参数`,
            timestamp: this.now(),
          },
        ];
        this.future = [];
        this.adoptAuthoritativeWorkspace(adoptedSweepPair.workspace, {
          workspaceRevision: adoptedSweepPair.revision,
        });
        this.dirtyFromPreset = true;
        this.emit();
        return true;
      } catch (err) {
        if (reqSeq !== this.refineRequestSeq) return false;
        this.sweep = {
          ...this.sweep,
          lastErrorZh: err instanceof Error ? err.message : '采纳单元格参数异常',
        };
        this.emit();
        return false;
      }
    };

    if (request.origin === 'sweep_cell') {
      const { cell } = request;
      if (!cell.outputImageUrl) {
        this.sweep = { ...this.sweep, lastErrorZh: '这一格还没有成图，等它画完再来精修吧' };
        this.emit();
        return false;
      }
      const sweep = this.sweep.activeSweep;
      recipeRestored = await applySweepCellPreservingConcurrentEdits(
        cell.cellIndex,
        request.sweepId ?? sweep?.sweepId,
      );
      if (reqSeq !== this.refineRequestSeq || !recipeRestored) return false;
      imageUrl = cell.outputImageUrl;
      sourceSeed = cell.seed;
      sourceEntryId = cell.galleryEntryId ?? null;
      filename = `sweep_cell${cell.cellIndex + 1}_seed_${cell.seed}.png`;
      const scope = sweep?.mode === 'xy_grid' ? 'X/Y 网格' : `${sweep?.totalCells ?? ''} 连抽`.trim();
      const cellLabel = cell.yLabel ? `${cell.xLabel} · ${cell.yLabel}` : cell.xLabel;
      labelZh = `${scope}第 ${cell.cellIndex + 1} 张 · ${cellLabel}`;
    } else if (request.origin === 'gallery') {
      const entry = this.gallery.entries.find((e) => e.entryId === request.entryId);
      imageUrl = entry?.imageUrls[request.imageIndex ?? 0] ?? entry?.imageUrls[0];
      if (!entry || !imageUrl) {
        this.gallery = { ...this.gallery, lastErrorZh: '找不到这张作品的原图，可能已被删除' };
        this.emit();
        return false;
      }
      this.closeGalleryDrawer();
      recipeRestored = await restoreGalleryEntryPreservingConcurrentEdits(entry.entryId);
      if (reqSeq !== this.refineRequestSeq) return false;
      sourceSeed = entry.seed;
      sourceEntryId = entry.entryId;
      filename = `${entry.entryId}.png`;
      labelZh = `画廊作品 #${entry.seed}`;
    } else {
      imageUrl = request.imageUrl;
      filename = request.filename;
      sourceSeed = request.seed ?? null;
      sourceEntryId = request.galleryEntryId ?? null;
      // W3R-09: When refining directly from the Stage right after editing the canvas prompt/blocks,
      // preserve the user's fresh edits instead of overwriting them with the archived gallery recipe!
      const preserveFreshStageEdits =
        hadPendingLocalSyncAtEntry || userEditedCanvasSinceStageSelect;
      if (sourceEntryId && !preserveFreshStageEdits) {
        recipeRestored = await restoreGalleryEntryPreservingConcurrentEdits(sourceEntryId);
        if (reqSeq !== this.refineRequestSeq) return false;
      }
      labelZh = sourceSeed !== null ? `舞台成图 #${sourceSeed}` : '舞台成图';
    }

    // W3-04 / W3R-02 / W3R-09: ALWAYS obtain authoritative Host review_first confirmation before
    // entering refine, reconcile workspaceConflict / historical gate responses / in-flight local edits
    // against the latest paired (AST, revision) review_first Host canvas, and preserve recoverable drafts if unmergeable!
    const gateForcedReview =
      entryWorkspace.gateMode === 'auto_run' || this.workspace.gateMode === 'auto_run';
    const hadPendingLocalSync =
      hadPendingLocalSyncAtEntry || this.syncTimer !== null || this.pendingWorkspaceSyncCount > 0;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    const preRequestUserEditSeq = editedDuringRestore ? entryUserEditSeq : this.localUserEditSeq;
    const preRequestBaselineAst = editedDuringRestore ? entryWorkspace : entryBaselineAst;
    const localGatedSnapshot = setWorkspaceGateMode(this.workspace, 'review_first');
    const shouldCarryLocalEdits =
      !recipeRestored &&
      (hadPendingLocalSync || this.dirtyFromPreset || userEditedCanvasSinceStageSelect);

    const reconcileDraftOntoReviewHost = async (
      initialHostAst: ScratchWorkspaceAst,
      initialHostRev: number,
      initialBaselineAst: ScratchWorkspaceAst,
      initialDraftAst: ScratchWorkspaceAst,
    ): Promise<boolean> => {
      let hostAst = initialHostAst;
      let hostRev = initialHostRev;
      let baselineAst = initialBaselineAst;
      let draftAst = setWorkspaceGateMode(initialDraftAst, 'review_first');

      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (reqSeq !== this.refineRequestSeq) return false;
        // Guarantee Host is locked at review_first before committing any reconciled draft!
        if (hostAst.gateMode !== 'review_first') {
          if (!this.transport.setWorkspaceGateMode) {
            this.preserveConflictDraft({
              draftWorkspace: draftAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: hostAst,
              hostRevision: hostRev,
              conflictingFields: ['workspace.gateMode'],
              reasonZh: '后端未能维持「先审积木再跑」门禁，已保留您的草稿并取消进入精修',
            });
            this.emit();
            return false;
          }
          const lockRes = await this.transport.setWorkspaceGateMode({
            gateMode: 'review_first',
            reason: 'inpaint_refine',
          });
          if (reqSeq !== this.refineRequestSeq) return false;
          const lockResRev =
            typeof lockRes.workspaceRevision === 'number' && lockRes.workspaceRevision > 0
              ? lockRes.workspaceRevision
              : 0;
          const lockedOk =
            lockRes.ok === true &&
            (lockRes.gateMode === undefined || lockRes.gateMode === 'review_first') &&
            (lockRes.workspace === undefined || lockRes.workspace.gateMode === 'review_first');
          if (!lockedOk || !lockRes.workspace) {
            this.preserveConflictDraft({
              draftWorkspace: draftAst,
              baselineWorkspace: baselineAst,
              hostWorkspace: hostAst,
              hostRevision: hostRev,
              conflictingFields: ['workspace.gateMode'],
              reasonZh: lockRes.error ?? '后端未能确认「先审积木再跑」安全门禁，已保留草稿并取消进入精修',
            });
            this.emit();
            return false;
          }
          if (lockResRev > 0) {
            this.recordAuthoritativeHostSnapshot(lockRes.workspace, lockResRev);
          }
          // W3R-09: NEVER mix `lockRes.workspace` with a larger unrelated revision!
          if (
            this.latestAuthoritativeHostSnapshot &&
            lockResRev > 0 &&
            this.latestAuthoritativeHostSnapshot.revision > lockResRev
          ) {
            hostAst = this.latestAuthoritativeHostSnapshot.workspace;
            hostRev = this.latestAuthoritativeHostSnapshot.revision;
          } else {
            hostAst = lockRes.workspace;
            hostRev = lockResRev > 0 ? lockResRev : hostRev;
          }
        }

        const merge = reconcileWorkspaceEditsFromBaseline(baselineAst, draftAst, hostAst, {
          forceHostReviewFirst: true,
        });
        if (!merge.ok || !merge.mergedWorkspace) {
          this.preserveConflictDraft({
            draftWorkspace: draftAst,
            baselineWorkspace: baselineAst,
            hostWorkspace: hostAst,
            hostRevision: hostRev,
            conflictingFields: merge.conflictingFields,
            reasonZh: `精修前检测到画布同字段冲突（${merge.conflictingFields.join(', ')}），已锁定先审模式并保留您的本地草稿（可一键恢复）`,
          });
          this.emit();
          return false;
        }

        const mergedToPut = setWorkspaceGateMode(merge.mergedWorkspace, 'review_first');
        if (!this.transport.putWorkspace) {
          this.adoptAuthoritativeWorkspace(mergedToPut, { workspaceRevision: hostRev });
          return true;
        }

        const userEditSeqBeforePut = this.localUserEditSeq;
        const putRes = await this.transport.putWorkspace(
          mergedToPut,
          hostRev > 0 ? { baseRevision: hostRev } : undefined,
        );
        if (reqSeq !== this.refineRequestSeq) return false;

        const putResRev =
          putRes &&
          typeof putRes === 'object' &&
          typeof putRes.workspaceRevision === 'number' &&
          putRes.workspaceRevision > 0
            ? putRes.workspaceRevision
            : 0;
        if (putRes && typeof putRes === 'object' && putRes.workspace && putResRev > 0) {
          this.recordAuthoritativeHostSnapshot(putRes.workspace, putResRev);
        }

        if (putRes && typeof putRes === 'object' && putRes.ok === false && putRes.status === 409) {
          const latestPair =
            this.latestAuthoritativeHostSnapshot &&
            this.latestAuthoritativeHostSnapshot.revision >= putResRev
              ? this.latestAuthoritativeHostSnapshot
              : putRes.workspace && putResRev > 0
                ? { workspace: putRes.workspace, revision: putResRev }
                : null;
          if (latestPair && attempt < 1) {
            baselineAst = hostAst;
            hostAst = latestPair.workspace;
            hostRev = latestPair.revision;
            draftAst = setWorkspaceGateMode(
              this.localUserEditSeq !== userEditSeqBeforePut ? this.workspace : mergedToPut,
              'review_first',
            );
            continue;
          }
          this.preserveConflictDraft({
            draftWorkspace: draftAst,
            baselineWorkspace: baselineAst,
            hostWorkspace: latestPair?.workspace ?? putRes.workspace ?? hostAst,
            hostRevision: latestPair?.revision ?? (putResRev > 0 ? putResRev : hostRev),
            conflictingFields: ['workspace.concurrent_conflict'],
            reasonZh:
              putRes.error ?? '精修前画布连续冲突，已锁定先审模式并完整保留您的本地草稿',
          });
          this.emit();
          return false;
        }

        const putOk =
          putRes === undefined ||
          (putRes.ok !== false &&
            (putRes.workspace === undefined || putRes.workspace.gateMode === 'review_first'));
        if (!putOk) {
          this.preserveConflictDraft({
            draftWorkspace: draftAst,
            baselineWorkspace: baselineAst,
            hostWorkspace: hostAst,
            hostRevision: hostRev,
            conflictingFields: ['workspace.sync_failed'],
            reasonZh:
              (putRes && typeof putRes === 'object' ? putRes.error : undefined) ??
              '精修前同步编辑至先审画布失败，已保留本地草稿',
          });
          this.emit();
          return false;
        }

        const committedRev = putResRev > 0 ? putResRev : hostRev;
        const committedAst =
          putRes && typeof putRes === 'object' && putRes.workspace ? putRes.workspace : mergedToPut;
        if (putResRev > 0) {
          this.recordAuthoritativeHostSnapshot(committedAst, putResRev);
        }

        // If a newer Host SSE arrived while our reconciled PUT was in flight, re-reconcile against that newer paired snapshot!
        const newerAfterPut =
          this.latestAuthoritativeHostSnapshot &&
          putResRev > 0 &&
          this.latestAuthoritativeHostSnapshot.revision > putResRev
            ? this.latestAuthoritativeHostSnapshot
            : null;
        if (newerAfterPut) {
          if (attempt < 1) {
            baselineAst = committedAst;
            hostAst = newerAfterPut.workspace;
            hostRev = newerAfterPut.revision;
            draftAst = setWorkspaceGateMode(
              this.localUserEditSeq !== userEditSeqBeforePut ? this.workspace : committedAst,
              'review_first',
            );
            continue;
          }
          this.preserveConflictDraft({
            draftWorkspace: setWorkspaceGateMode(
              this.localUserEditSeq !== userEditSeqBeforePut ? this.workspace : committedAst,
              'review_first',
            ),
            baselineWorkspace: committedAst,
            hostWorkspace: newerAfterPut.workspace,
            hostRevision: newerAfterPut.revision,
            conflictingFields: ['workspace.concurrent_conflict'],
            reasonZh: '精修提交期间后端再次更新，已保留本地草稿并取消进入精修',
          });
          this.emit();
          return false;
        }

        // If user genuinely edited AGAIN while our reconciled PUT was in flight (excluding our own Host SSE echoes!),
        // capture those fresh edits and reconcile once more!
        if (this.localUserEditSeq !== userEditSeqBeforePut) {
          if (this.syncTimer) {
            clearTimeout(this.syncTimer);
            this.syncTimer = null;
          }
          if (attempt < 1) {
            baselineAst = hostAst;
            hostAst = committedAst;
            hostRev = committedRev;
            draftAst = setWorkspaceGateMode(this.workspace, 'review_first');
            continue;
          }
          this.preserveConflictDraft({
            draftWorkspace: setWorkspaceGateMode(this.workspace, 'review_first'),
            baselineWorkspace: committedAst,
            hostWorkspace: committedAst,
            hostRevision: committedRev,
            conflictingFields: ['workspace.inflight_edit'],
            reasonZh: '精修请求期间检测到持续新编辑，已保留草稿，请稍候重试进入精修',
          });
          this.emit();
          return false;
        }

        this.adoptAuthoritativeWorkspace(committedAst, { workspaceRevision: committedRev });
        this.dirtyFromPreset = this.dirtyFromPreset || shouldCarryLocalEdits || editedDuringRestore;
        return true;
      }
      return false;
    };

    if (this.transport.setWorkspaceGateMode) {
      try {
        const baseRevision =
          this.pendingEditBaseRevision ??
          (this.syncedBaselineRevision > 0
            ? this.syncedBaselineRevision
            : this.hostWorkspaceRevision > 0
              ? this.hostWorkspaceRevision
              : undefined);
        const gateRes = await this.transport.setWorkspaceGateMode({
          gateMode: 'review_first',
          reason: 'inpaint_refine',
          ...(shouldCarryLocalEdits && !editedDuringRestore
            ? {
                workspace: localGatedSnapshot,
                ...(baseRevision !== undefined ? { baseRevision } : {}),
              }
            : {}),
        });
        if (reqSeq !== this.refineRequestSeq) return false;

        const hostConfirmedReview =
          gateRes.ok === true &&
          (gateRes.gateMode === undefined || gateRes.gateMode === 'review_first') &&
          (gateRes.workspace === undefined || gateRes.workspace.gateMode === 'review_first');
        if (!hostConfirmedReview) {
          this.flashStatus(
            gateRes.error ?? '后端未能确认「先审积木再跑」安全门禁，已取消进入精修以防静默出图',
          );
          this.emit();
          return false;
        }

        const respRev =
          typeof gateRes.workspaceRevision === 'number' && gateRes.workspaceRevision > 0
            ? gateRes.workspaceRevision
            : undefined;
        const isHistoricalGateResp =
          respRev !== undefined &&
          this.hostWorkspaceRevision > 0 &&
          respRev < this.hostWorkspaceRevision;
        if (gateRes.workspace && respRev !== undefined) {
          this.recordAuthoritativeHostSnapshot(gateRes.workspace, respRev);
        }

        const editedDuringGateRequest = this.localUserEditSeq !== preRequestUserEditSeq;
        const hasWorkspaceConflict = gateRes.workspaceConflict === true;

        if (isHistoricalGateResp || hasWorkspaceConflict || editedDuringGateRequest || editedDuringRestore) {
          if (this.syncTimer) {
            clearTimeout(this.syncTimer);
            this.syncTimer = null;
          }
          // W3R-09: ALWAYS use an AST and revision from the EXACT SAME authoritative response/snapshot!
          let latestHostAst: ScratchWorkspaceAst;
          let latestHostRev: number;
          if (isHistoricalGateResp) {
            const fetched = this.transport.fetchWorkspace
              ? await this.transport.fetchWorkspace().catch(() => null)
              : null;
            if (reqSeq !== this.refineRequestSeq) return false;

            const fetchedRev =
              fetched &&
              typeof fetched.workspaceRevision === 'number' &&
              Number.isFinite(fetched.workspaceRevision) &&
              fetched.workspaceRevision > 0
                ? fetched.workspaceRevision
                : 0;
            const fetchedOk =
              fetched !== null &&
              (!('ok' in fetched) || (fetched as { readonly ok?: boolean }).ok !== false);
            const fetchedValid = Boolean(fetchedOk && fetched?.workspace && fetchedRev > 0);
            if (!fetchedValid || !fetched?.workspace) {
              // W3R-09: Fetching latest canvas FAILED (or lacked a valid versioned snapshot):
              // NEVER pair old `syncedBaselineWorkspace` with a newer `hostWorkspaceRevision`!
              // Preserve local draft and STOP opening the inpaint refine modal!
              const draftToSave = setWorkspaceGateMode(
                this.localUserEditSeq !== preRequestUserEditSeq ? this.workspace : localGatedSnapshot,
                'review_first',
              );
              const fallbackPair = this.latestAuthoritativeHostSnapshot;
              if (fallbackPair) {
                this.preserveConflictDraft({
                  draftWorkspace: draftToSave,
                  baselineWorkspace: preRequestBaselineAst,
                  hostWorkspace: fallbackPair.workspace,
                  hostRevision: fallbackPair.revision,
                  conflictingFields: ['workspace.fetch_latest_failed'],
                  reasonZh: '获取后端最新画布快照失败，已完整保留您的本地草稿并取消进入精修，请刷新后重试',
                });
              } else {
                this.conflictDraft = {
                  draftWorkspace: draftToSave,
                  baselineWorkspace: preRequestBaselineAst,
                  hostWorkspace: this.syncedBaselineWorkspace,
                  hostRevision: this.syncedBaselineRevision,
                  conflictingFields: ['workspace.fetch_latest_failed'],
                  reasonZh: '获取后端最新画布快照失败，已完整保留您的本地草稿并取消进入精修，请刷新后重试',
                  createdAt: new Date(this.now()).toISOString(),
                };
                this.flashStatus(
                  '获取后端最新画布快照失败，已完整保留您的本地草稿并取消进入精修，请刷新后重试',
                );
              }
              this.emit();
              return false;
            }

            // Record the fetched atomic pair `(fetched.workspace, fetchedRev)`!
            this.recordAuthoritativeHostSnapshot(fetched.workspace, fetchedRev);

            // If another Host update arrived via SSE DURING the slow GET, adopt BOTH the AST AND revision
            // from `latestAuthoritativeHostSnapshot` (never mixing `fetched.workspace` with a larger revision!).
            if (
              this.latestAuthoritativeHostSnapshot &&
              this.latestAuthoritativeHostSnapshot.revision > fetchedRev
            ) {
              latestHostAst = this.latestAuthoritativeHostSnapshot.workspace;
              latestHostRev = this.latestAuthoritativeHostSnapshot.revision;
            } else {
              latestHostAst = fetched.workspace;
              latestHostRev = fetchedRev;
            }
          } else if (
            this.latestAuthoritativeHostSnapshot &&
            (respRev === undefined || this.latestAuthoritativeHostSnapshot.revision > respRev)
          ) {
            latestHostAst = this.latestAuthoritativeHostSnapshot.workspace;
            latestHostRev = this.latestAuthoritativeHostSnapshot.revision;
          } else if (gateRes.workspace && respRev !== undefined) {
            latestHostAst = gateRes.workspace;
            latestHostRev = respRev;
          } else {
            latestHostAst = gateRes.workspace ?? this.syncedBaselineWorkspace;
            latestHostRev = respRev ?? this.syncedBaselineRevision;
          }

          // Sample user's latest draft AFTER any slow GET so edits during slow GET are also preserved!
          const editedSincePreRequest = this.localUserEditSeq !== preRequestUserEditSeq;
          const latestLocalDraft = editedSincePreRequest ? this.workspace : localGatedSnapshot;
          // If Host accepted our pre-request snapshot (no conflict, not historical, not editedDuringRestore)
          // and the user edited further while `setWorkspaceGateMode` was in flight, diff those fresh edits from
          // `localGatedSnapshot` (what Host just committed) rather than the pre-request baseline!
          const mergeBaselineAst =
            !hasWorkspaceConflict &&
            !isHistoricalGateResp &&
            !editedDuringRestore &&
            editedSincePreRequest &&
            shouldCarryLocalEdits
              ? localGatedSnapshot
              : preRequestBaselineAst;
          const reconciledOk = await reconcileDraftOntoReviewHost(
            latestHostAst,
            latestHostRev,
            mergeBaselineAst,
            latestLocalDraft,
          );
          if (!reconciledOk) {
            return false;
          }
        } else {
          const confirmedAst = gateRes.workspace ?? localGatedSnapshot;
          this.adoptAuthoritativeWorkspace(confirmedAst, {
            workspaceRevision: respRev,
          });
          this.dirtyFromPreset = this.dirtyFromPreset || shouldCarryLocalEdits;
        }
      } catch {
        this.flashStatus('切换「先审积木再跑」门禁请求失败，已取消进入精修以防静默出图');
        this.emit();
        return false;
      }
    } else if (this.transport.putWorkspace && (gateForcedReview || hadPendingLocalSync || editedDuringRestore)) {
      try {
        const baseRevision =
          this.pendingEditBaseRevision ??
          (this.syncedBaselineRevision > 0
            ? this.syncedBaselineRevision
            : this.hostWorkspaceRevision > 0
              ? this.hostWorkspaceRevision
              : undefined);
        const putRes = await this.transport.putWorkspace(
          localGatedSnapshot,
          baseRevision !== undefined ? { baseRevision } : undefined,
        );
        if (reqSeq !== this.refineRequestSeq) return false;
        const putResRev =
          putRes && typeof putRes === 'object' && typeof putRes.workspaceRevision === 'number' && putRes.workspaceRevision > 0
            ? putRes.workspaceRevision
            : 0;
        if (putRes && typeof putRes === 'object' && putRes.workspace && putResRev > 0) {
          this.recordAuthoritativeHostSnapshot(putRes.workspace, putResRev);
        }
        if (putRes && typeof putRes === 'object' && putRes.ok === false && putRes.status === 409 && putRes.workspace) {
          const latestPair =
            this.latestAuthoritativeHostSnapshot &&
            this.latestAuthoritativeHostSnapshot.revision > putResRev
              ? this.latestAuthoritativeHostSnapshot
              : { workspace: putRes.workspace, revision: putResRev || this.syncedBaselineRevision };
          const reconciledOk = await reconcileDraftOntoReviewHost(
            latestPair.workspace,
            latestPair.revision,
            preRequestBaselineAst,
            this.localUserEditSeq !== preRequestUserEditSeq ? this.workspace : localGatedSnapshot,
          );
          if (!reconciledOk) return false;
        } else {
          const putConfirmed =
            putRes === undefined ||
            (putRes.ok !== false &&
              (putRes.workspace === undefined || putRes.workspace.gateMode === 'review_first'));
          if (!putConfirmed) {
            this.flashStatus(
              (putRes && typeof putRes === 'object' ? putRes.error : undefined) ??
                '同步「先审积木再跑」门禁到后端失败，已取消进入精修',
            );
            this.emit();
            return false;
          }
          const committedRev = putResRev > 0 ? putResRev : undefined;
          const confirmedAst =
            putRes && typeof putRes === 'object' && putRes.workspace
              ? putRes.workspace
              : localGatedSnapshot;
          if (this.localUserEditSeq !== preRequestUserEditSeq) {
            const reconciledOk = await reconcileDraftOntoReviewHost(
              confirmedAst,
              committedRev ?? this.syncedBaselineRevision,
              localGatedSnapshot,
              this.workspace,
            );
            if (!reconciledOk) return false;
          } else {
            this.adoptAuthoritativeWorkspace(confirmedAst, { workspaceRevision: committedRev });
            this.dirtyFromPreset = this.dirtyFromPreset || shouldCarryLocalEdits || editedDuringRestore;
          }
        }
      } catch {
        this.flashStatus('同步「先审积木再跑」门禁到后端失败，已取消进入精修');
        this.emit();
        return false;
      }
    } else if (gateForcedReview) {
      this.setGateMode('review_first');
    }

    if (reqSeq !== this.refineRequestSeq) return false;

    // W3-12: Only report seed as locked when the source recipe was actually restored onto the canvas!
    const lockedSeed = recipeRestored ? sourceSeed : null;

    this.openInpaintMaskModal({
      sourceImageUrl: imageUrl,
      sourceFilename: filename,
      sourceEntryId,
      refineContext: {
        origin: request.origin,
        labelZh,
        seed: lockedSeed,
        recipeRestored,
        gateForcedReview,
      },
    });
    this.flashStatus(
      recipeRestored
        ? `已载入成图与原配方${lockedSeed !== null ? `（Seed #${lockedSeed} 已锁定）` : ''}，涂抹要修的地方后点「应用」· 不会自动出图`
        : '已载入成图（沿用当前画布配方与种子），涂抹要修的地方后点「应用」· 不会自动出图',
    );
    this.emit();
    return true;
  }

  /**
   * W3R-08: Authoritative synchronous check against live store state (never render-lagged refs)
   * confirming whether an in-flight mask encode or upload still belongs to the active session,
   * workspace version, and stage selection version.
   */
  isInpaintCommitContextCurrent(ctx: {
    readonly wasModalOpen: boolean;
    readonly sessionId: number;
    readonly workspaceId: string;
    readonly workspaceVersion: number;
    readonly stageSelectionVersion: number;
  }): boolean {
    if (ctx.wasModalOpen && !this.inpaintModal.open) return false;
    if (this.inpaintModal.sessionId !== ctx.sessionId) return false;
    if (this.workspace.workspaceId !== ctx.workspaceId) return false;
    if (this.localWorkspaceVersion !== ctx.workspaceVersion) return false;
    if (this.stageSelectionVersion !== ctx.stageSelectionVersion) return false;
    return true;
  }

  /**
   * W3R-08: End-to-end mask encode + upload pipeline that re-checks session, workspace version,
   * and stage selection version BOTH immediately after PNG encoding (preventing stale uploads)
   * AND immediately after upload completion (preventing stale mounting).
   */
  async encodeAndCommitInpaintMask(params: {
    readonly filename: string;
    readonly sourceRgba: Uint8ClampedArray;
    readonly maskBitmap: Uint8Array;
    readonly width: number;
    readonly height: number;
    readonly clientMaskAreaRatio: number;
    readonly refineIntent?: InpaintRefineIntent;
    readonly sessionId?: number;
    readonly encodePng?: (
      rgba: Uint8ClampedArray,
      width: number,
      height: number,
    ) => Promise<Uint8Array>;
  }): Promise<boolean> {
    const capturedModal = this.inpaintModal;
    const wasModalOpen = capturedModal.open;
    if (params.sessionId !== undefined && (!wasModalOpen || params.sessionId !== capturedModal.sessionId)) {
      return false;
    }
    const ctx = {
      wasModalOpen,
      sessionId: capturedModal.sessionId,
      workspaceId: wasModalOpen
        ? (capturedModal.boundWorkspaceId ?? this.workspace.workspaceId)
        : this.workspace.workspaceId,
      workspaceVersion: wasModalOpen ? capturedModal.boundWorkspaceVersion : this.localWorkspaceVersion,
      stageSelectionVersion: wasModalOpen
        ? capturedModal.boundStageSelectionVersion
        : this.stageSelectionVersion,
    };

    const mergedRgba = synthesizeNonDestructiveRgba(params.sourceRgba, params.maskBitmap);
    const encodeFn = params.encodePng ?? encodeNonInterlacedRgbaPng;
    const pngBytes = await encodeFn(mergedRgba, params.width, params.height);

    // W3R-08: Discard immediately if ANY single workspace replacement or stage selection change occurred during encoding!
    if (!this.isInpaintCommitContextCurrent(ctx)) {
      return false;
    }

    const dataBase64 = uint8ArrayToBase64(pngBytes);
    return await this.commitInpaintMaskPng({
      filename: params.filename,
      dataBase64,
      clientMaskAreaRatio: params.clientMaskAreaRatio,
      ...(params.refineIntent ? { refineIntent: params.refineIntent } : {}),
      sessionId: ctx.sessionId,
    });
  }

  closeInpaintMaskModal(): void {
    if (!this.inpaintModal.open) return;
    // W3-05: Invalidate active sessionId so any in-flight encode/upload commit is discarded!
    this.inpaintSessionSeq += 1;
    this.inpaintModal = {
      ...DEFAULT_INPAINT_MODAL_STATE,
      sessionId: this.inpaintSessionSeq,
    };
    this.emit();
  }

  async commitInpaintMaskPng(params: {
    readonly filename: string;
    readonly dataBase64: string;
    readonly clientMaskAreaRatio: number;
    readonly refineIntent?: InpaintRefineIntent;
    readonly sessionId?: number;
  }): Promise<boolean> {
    if (!this.transport.uploadInputImage) {
      this.flashStatus('当前环境不支持上传手绘遮罩 PNG');
      return false;
    }

    // W3-05: Capture session token, workspace identity/version, target block & refineContext BEFORE await
    const capturedModal = this.inpaintModal;
    const wasModalOpen = capturedModal.open;
    if (params.sessionId !== undefined && (!wasModalOpen || params.sessionId !== capturedModal.sessionId)) {
      return false;
    }
    const capturedSessionId = capturedModal.sessionId;
    const capturedWorkspaceId = wasModalOpen
      ? (capturedModal.boundWorkspaceId ?? this.workspace.workspaceId)
      : this.workspace.workspaceId;
    const capturedWorkspaceVersion = wasModalOpen
      ? capturedModal.boundWorkspaceVersion
      : this.localWorkspaceVersion;
    const capturedStageSelectionVersion = wasModalOpen
      ? capturedModal.boundStageSelectionVersion
      : this.stageSelectionVersion;
    const capturedTargetBlockId = capturedModal.targetBlockId;
    const capturedRefineContext = capturedModal.refineContext;

    try {
      const res = await this.transport.uploadInputImage({
        filename: params.filename,
        dataBase64: params.dataBase64,
      });

      // W3-05 / W3R-08: Drop stale/cancelled commits if modal was closed/reopened,
      // workspace was mutated or replaced in-place, OR stage artwork/imageIndex switched mid-flight!
      if (
        (wasModalOpen && !this.inpaintModal.open) ||
        this.inpaintModal.sessionId !== capturedSessionId ||
        this.workspace.workspaceId !== capturedWorkspaceId ||
        this.localWorkspaceVersion !== capturedWorkspaceVersion ||
        this.stageSelectionVersion !== capturedStageSelectionVersion
      ) {
        return false;
      }

      if (!res.ok || !res.relativePath) {
        this.flashStatus(res.error ?? '手绘遮罩 PNG 安全校验未通过');
        return false;
      }

      // W3-06: NEVER promote client-side estimate to `maskAreaKnown = true` when Host measurement is unknown!
      const hostMaskKnown =
        res.maskAreaKnown === true &&
        typeof res.maskAreaRatio === 'number' &&
        Number.isFinite(res.maskAreaRatio) &&
        res.maskAreaRatio >= 0 &&
        res.maskAreaRatio <= 1;
      const authoritativeRatio = hostMaskKnown ? res.maskAreaRatio! : undefined;

      const mounted = mountInputImageIntoWorkspace(this.workspace, {
        target: 'inpaint',
        relativePath: res.relativePath,
        ...(capturedTargetBlockId ? { targetBlockId: capturedTargetBlockId } : {}),
        frozenRelPath: res.frozenRelPath ?? null,
        maskPath: res.relativePath,
        maskAreaKnown: hostMaskKnown,
        ...(authoritativeRatio !== undefined ? { maskAreaRatio: authoritativeRatio } : {}),
        ...(res.maskFingerprint ? { maskFingerprint: res.maskFingerprint } : {}),
        ...(res.maskFrozenPath ? { maskFrozenPath: res.maskFrozenPath } : {}),
      });

      const intent: InpaintRefineIntent = params.refineIntent ?? 'free';
      const hinted = applyInpaintRefineIntentHints(mounted.workspace, intent);
      // Refine flows must never auto-run: keep the 「先审积木再跑」 gate on the mounted AST
      const gated =
        capturedRefineContext && hinted.gateMode === 'auto_run'
          ? setWorkspaceGateMode(hinted, 'review_first')
          : hinted;
      const intentLabel = intent === 'free' ? null : REFINE_INTENT_HINTS[intent].labelZh;

      this.commitWorkspace(
        gated,
        intentLabel ? `应用局部精修遮罩（${intentLabel}）` : '应用手绘局部重绘遮罩',
        {
          markDirty: true,
          highlightBlockIds: [mounted.mountedBlockId],
        },
      );
      this.selectedBlockId = mounted.mountedBlockId;
      this.inpaintSessionSeq += 1;
      this.inpaintModal = {
        ...DEFAULT_INPAINT_MODAL_STATE,
        sessionId: this.inpaintSessionSeq,
      };
      const ratioSummary =
        authoritativeRatio !== undefined
          ? `涂抹 ${Math.round(authoritativeRatio * 100)}%`
          : '遮罩占比待后端实测（Krea 2 红线按未知大遮罩保守拦截）';
      this.flashStatus(
        capturedRefineContext
          ? `局部精修已就绪（${ratioSummary}${intentLabel ? ` · 已补「${intentLabel}」提示词` : ''}），确认积木后再点「生成」`
          : `手绘 RGBA 遮罩已无损导入（${ratioSummary}），已自动挂载至局部重绘积木`,
      );
      this.emit();
      return true;
    } catch (err) {
      if (!this.inpaintModal.open || this.inpaintModal.sessionId !== capturedSessionId) {
        return false;
      }
      this.flashStatus(err instanceof Error ? err.message : '上传手绘遮罩异常');
      return false;
    }
  }

  /* ------------------------------------------------------------------------ */
  /* T016: Serial Safe Seed N-Draw & X/Y Parameter Grid Studio                */
  /* ------------------------------------------------------------------------ */

  openSweepDrawer(tab?: BatchSweepMode): void {
    const inferredTab: BatchSweepMode =
      tab ?? (this.sweep.activeSweep?.mode === 'xy_grid' ? 'xy_grid' : this.sweep.activeTab);
    this.sweep = {
      ...this.sweep,
      open: true,
      activeTab: inferredTab,
      unreadAgentDraftCount: 0,
      lastErrorZh: null,
    };
    this.emit();
    void this.refreshSweepStatus();
  }

  closeSweepDrawer(): void {
    if (!this.sweep.open) return;
    this.sweep = {
      ...this.sweep,
      open: false,
      lastErrorZh: null,
    };
    this.emit();
  }

  setSweepDrawerTab(tab: BatchSweepMode): void {
    if (this.sweep.activeTab === tab) return;
    this.sweep = {
      ...this.sweep,
      activeTab: tab,
      preview: null,
      lastErrorZh: null,
    };
    this.emit();
  }

  async refreshSweepStatus(): Promise<void> {
    if (!this.transport.fetchSweepStatus) return;
    try {
      const res = await this.transport.fetchSweepStatus();
      if (res.ok && res.sweep !== undefined) {
        this.sweep = {
          ...this.sweep,
          activeSweep: res.sweep,
        };
        this.emit();
      }
    } catch {
      // keep existing snapshot
    }
  }

  async previewBatchSweep(request: BatchSweepPlanRequest): Promise<BatchSweepPreviewResult | null> {
    if (!this.transport.previewBatchSweep) {
      this.sweep = { ...this.sweep, lastErrorZh: '当前环境不支持全格红线预检' };
      this.emit();
      return null;
    }
    this.sweep = { ...this.sweep, isPreviewing: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.previewBatchSweep({
        ...request,
        workspace: request.workspace ?? this.workspace,
      });
      if (res.ok && res.preview) {
        this.sweep = {
          ...this.sweep,
          isPreviewing: false,
          preview: res.preview,
          lastErrorZh: res.preview.ok ? null : res.preview.summaryZh,
        };
        this.emit();
        return res.preview;
      }
      this.sweep = {
        ...this.sweep,
        isPreviewing: false,
        lastErrorZh: res.error ?? '批次预检失败',
      };
      this.emit();
      return null;
    } catch (err) {
      this.sweep = {
        ...this.sweep,
        isPreviewing: false,
        lastErrorZh: err instanceof Error ? err.message : '批次预检异常',
      };
      this.emit();
      return null;
    }
  }

  async startBatchSweep(params: {
    readonly request?: BatchSweepPlanRequest;
    readonly sweepId?: string;
    readonly userApproved?: boolean;
  }): Promise<boolean> {
    if (!this.transport.startBatchSweep) {
      this.sweep = { ...this.sweep, lastErrorZh: '当前环境不支持启动串行批次' };
      this.emit();
      return false;
    }
    this.sweep = { ...this.sweep, isSubmitting: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.startBatchSweep({
        ...(params.request
          ? { request: { ...params.request, workspace: params.request.workspace ?? this.workspace } }
          : {}),
        ...(params.sweepId ? { sweepId: params.sweepId } : {}),
        userApproved: params.userApproved !== false,
      });

      if (res.ok && res.sweep) {
        this.sweep = {
          ...this.sweep,
          isSubmitting: false,
          activeSweep: res.sweep,
          ...(res.preview ? { preview: res.preview } : {}),
          unreadAgentDraftCount: 0,
          lastErrorZh: null,
        };
        this.flashStatus(
          res.sweep.status === 'draft_awaiting_approval'
            ? `已创建「${res.sweep.titleZh}」草案（${res.sweep.totalCells} 格），待确认启动`
            : `已启动「${res.sweep.titleZh}」（${res.sweep.totalCells} 格 · batch_size=1 串行安全）`,
        );
        this.emit();
        return true;
      }

      this.sweep = {
        ...this.sweep,
        isSubmitting: false,
        ...(res.preview ? { preview: res.preview } : {}),
        lastErrorZh: res.error ?? '启动串行批次被安全红线拦截',
      };
      this.flashStatus(res.error ?? '启动串行批次失败');
      this.emit();
      return false;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '启动串行批次异常';
      this.sweep = { ...this.sweep, isSubmitting: false, lastErrorZh: msg };
      this.flashStatus(msg);
      this.emit();
      return false;
    }
  }

  async quickSeedDraw(
    count: SeedDrawCount,
    targetQueue: 'normal' | 'idle' = 'normal',
  ): Promise<boolean> {
    this.sweep = {
      ...this.sweep,
      activeTab: 'seed_draw',
      lastErrorZh: null,
    };
    this.emit();
    return await this.startBatchSweep({
      request: {
        mode: 'seed_draw',
        seedDrawCount: count,
        targetQueue,
        generatePoster: true,
        workspace: this.workspace,
      },
      userApproved: true,
    });
  }

  async cancelBatchSweep(sweepId?: string): Promise<void> {
    if (!this.transport.cancelBatchSweep) return;
    try {
      const res = await this.transport.cancelBatchSweep(sweepId ?? this.sweep.activeSweep?.sweepId);
      if (res.ok) {
        this.sweep = {
          ...this.sweep,
          activeSweep: res.sweep ?? this.sweep.activeSweep,
          lastErrorZh: null,
        };
        this.flashStatus('已停止剩余格并释放串行批次显存');
        this.emit();
      } else if (res.error) {
        this.sweep = { ...this.sweep, lastErrorZh: res.error };
        this.emit();
      }
    } catch (err) {
      this.sweep = {
        ...this.sweep,
        lastErrorZh: err instanceof Error ? err.message : '停止批次失败',
      };
      this.emit();
    }
  }

  async applySweepCell(cellIndex: number, sweepId?: string): Promise<boolean> {
    if (!this.transport.applySweepCell) {
      this.sweep = { ...this.sweep, lastErrorZh: '当前环境不支持采纳单元格参数' };
      this.emit();
      return false;
    }
    try {
      const res = await this.transport.applySweepCell({
        cellIndex,
        ...(sweepId ? { sweepId } : this.sweep.activeSweep?.sweepId ? { sweepId: this.sweep.activeSweep.sweepId } : {}),
      });
      if (!res.ok || !res.workspace) {
        this.sweep = { ...this.sweep, lastErrorZh: res.error ?? '采纳该格参数失败' };
        this.emit();
        return false;
      }
      if (typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0) {
        this.recordAuthoritativeHostSnapshot(res.workspace, res.workspaceRevision);
      }
      this.lastSyncedUpdatedAt = res.workspace.updatedAt;
      this.commitWorkspace(res.workspace, `采纳批次第 ${cellIndex + 1} 格参数`, {
        syncHost: false,
        markDirty: true,
      });
      this.syncedBaselineWorkspace = res.workspace;
      if (typeof res.workspaceRevision === 'number' && res.workspaceRevision > 0) {
        this.syncedBaselineRevision = res.workspaceRevision;
      }
      this.lastSyncedUserEditSeq = this.localUserEditSeq;
      this.pendingEditBaseRevision = null;
      this.sweep = { ...this.sweep, open: false, lastErrorZh: null };
      this.flashStatus(
        `已采纳第 ${cellIndex + 1} 格参数与锁定 Seed (#${res.seed ?? ''}) 回画布（已保持「先审积木再跑」）`,
      );
      this.emit();
      return true;
    } catch (err) {
      this.sweep = {
        ...this.sweep,
        lastErrorZh: err instanceof Error ? err.message : '采纳单元格参数异常',
      };
      this.emit();
      return false;
    }
  }

  previewSweepCellOnStage(cell: BatchSweepCellRuntime): void {
    if (cell.galleryEntryId) {
      this.selectGalleryArtworkOnStage(cell.galleryEntryId);
    } else if (cell.jobId) {
      this.selectStageJob(cell.jobId, 0);
    }
    this.closeSweepDrawer();
  }

  pinSweepCellAsAnchorA(cell: BatchSweepCellRuntime): void {
    if (!cell.outputImageUrl) return;
    const seedToken = String(cell.seed);
    const label = cell.yLabel
      ? `${cell.xLabel} · ${cell.yLabel}`
      : cell.xLabel.includes(seedToken)
        ? cell.xLabel
        : `${cell.xLabel} (#${cell.seed})`;
    this.pinCompareAnchorA({
      sourceId: cell.galleryEntryId ?? cell.jobId ?? `sweep_cell_${cell.cellIndex}`,
      labelZh: `A · ${label}`,
      imageUrl: cell.outputImageUrl,
    });
  }

  /* ------------------------------------------------------------------------ */
  /* T013: Wild .png / .json Workflow Doctor & Redline Sanitizer Actions      */
  /* ------------------------------------------------------------------------ */

  openWorkflowDoctorDrawer(): void {
    this.workflowDoctor = {
      ...this.workflowDoctor,
      open: true,
      unreadAgentReportCount: 0,
      lastErrorZh: null,
    };
    this.emit();
  }

  closeWorkflowDoctorDrawer(): void {
    if (!this.workflowDoctor.open) return;
    this.workflowDoctor = {
      ...this.workflowDoctor,
      open: false,
      lastErrorZh: null,
    };
    this.emit();
  }

  setWorkflowDoctorJsonDraft(text: string): void {
    this.workflowDoctor = {
      ...this.workflowDoctor,
      jsonDraftText: text,
      ...(this.workflowDoctor.lastErrorZh ? { lastErrorZh: null } : {}),
    };
    this.emit();
  }

  async inspectWildWorkflowInput(params: {
    readonly filename: string;
    readonly bytes?: Uint8Array;
    readonly dataBase64?: string;
    readonly jsonText?: string;
  }): Promise<WorkflowInspectionReport | null> {
    this.workflowDoctor = {
      ...this.workflowDoctor,
      open: true,
      isInspecting: true,
      unreadAgentReportCount: 0,
      lastErrorZh: null,
    };
    this.emit();

    const enabledCustomNodeIds = this.env.customNodes
      .filter((n) => n.state === 'installed_enabled')
      .map((n) => n.nodeId);

    try {
      if (this.transport.inspectWorkflow) {
        let b64 = params.dataBase64;
        if (!b64 && params.bytes) {
          let binary = '';
          const chunk = 0x8000;
          for (let i = 0; i < params.bytes.length; i += chunk) {
            binary += String.fromCharCode(...params.bytes.subarray(i, i + chunk));
          }
          b64 = typeof btoa === 'function' ? btoa(binary) : '';
        }
        const res = await this.transport.inspectWorkflow({
          filename: params.filename,
          ...(b64 ? { dataBase64: b64 } : {}),
          ...(params.jsonText ? { jsonText: params.jsonText } : {}),
        });
        if (!res.ok || !res.report) {
          this.workflowDoctor = {
            ...this.workflowDoctor,
            isInspecting: false,
            lastErrorZh: res.error ?? '工作流体检未通过，请检查文件完整性',
          };
          this.emit();
          return null;
        }
        this.workflowDoctor = {
          ...this.workflowDoctor,
          isInspecting: false,
          report: res.report,
          lastErrorZh: null,
        };
        this.emit();
        return res.report;
      }

      // Offline / unit-test deterministic fallback
      const report = params.bytes
        ? inspectAndSanitizeWildWorkflow(
            { kind: 'bytes', bytes: params.bytes, filename: params.filename },
            { installedCustomNodeIds: enabledCustomNodeIds },
          )
        : inspectAndSanitizeWildWorkflow(
            {
              kind: 'json_text',
              jsonText: params.jsonText ?? '',
              filename: params.filename,
            },
            { installedCustomNodeIds: enabledCustomNodeIds },
          );
      this.workflowDoctor = {
        ...this.workflowDoctor,
        isInspecting: false,
        report,
        lastErrorZh: null,
      };
      this.emit();
      return report;
    } catch (err) {
      this.workflowDoctor = {
        ...this.workflowDoctor,
        isInspecting: false,
        lastErrorZh: err instanceof Error ? err.message : '解析工作流文件失败',
      };
      this.emit();
      return null;
    }
  }

  applyInspectedWorkflowToCanvas(): boolean {
    const report = this.workflowDoctor.report;
    if (!report) return false;
    const safeWs: ScratchWorkspaceAst = {
      ...report.sanitizedWorkspace,
      gateMode: 'review_first',
      updatedAt: new Date().toISOString(),
    };
    this.commitWorkspace(safeWs, '导入清洗工作流', {
      syncHost: true,
      markDirty: true,
      showUndoToastMessage: '已清洗并导入积木工作流（已开启先审再跑保护，可随时撤销）',
    });
    this.workflowDoctor = {
      ...this.workflowDoctor,
      open: false,
      lastErrorZh: null,
    };
    this.emit();
    return true;
  }

  private async hydrateOrInitTrainingSession(): Promise<TrainingSessionSnapshot | null> {
    this.training = { ...this.training, isLoading: true, lastErrorZh: null };
    this.emit();
    try {
      if (this.transport.fetchTrainingState) {
        const stateRes = await this.transport.fetchTrainingState();
        if (stateRes.ok && stateRes.session) {
          this.training = {
            ...this.training,
            isLoading: false,
            session: stateRes.session,
            lastErrorZh: null,
          };
          this.emit();
          return stateRes.session;
        }
      }
      if (this.transport.upsertTrainingSession) {
        const chainArch = inferWorkspaceChainArch(this.workspace);
        const baseArch: Exclude<ModelArch, 'universal'> =
          chainArch === 'illustrious' ? 'illustrious' : 'krea2';
        const initRes = await this.transport.upsertTrainingSession({ baseArch });
        if (initRes.ok && initRes.session) {
          this.training = {
            ...this.training,
            isLoading: false,
            session: initRes.session,
            lastErrorZh: null,
          };
          this.emit();
          return initRes.session;
        }
        this.training = {
          ...this.training,
          isLoading: false,
          lastErrorZh: initRes.error ?? '初始化炼丹会话失败',
        };
        this.emit();
        return null;
      }
    } catch {
      this.training = {
        ...this.training,
        isLoading: false,
        lastErrorZh: '离线模式无法连接 Host 初始化炼丹会话',
      };
      this.emit();
      return null;
    }
    this.training = { ...this.training, isLoading: false };
    this.emit();
    return null;
  }

  async updateTrainingSession(patch: {
    readonly baseArch?: Exclude<ModelArch, 'universal'>;
    readonly triggerWord?: string;
    readonly loraSlug?: string;
    readonly targetMode?: TrainingTargetMode;
    readonly cloudProviderId?: TrainingCloudProviderId;
    readonly customWorkerUrl?: string;
    readonly steps?: number;
    readonly loraRank?: number;
    readonly learningRate?: number;
    readonly createNew?: boolean;
  }): Promise<TrainingSessionSnapshot | null> {
    if (!this.transport.upsertTrainingSession) return null;
    this.training = { ...this.training, isLoading: true, lastErrorZh: null };
    this.emit();
    try {
      const { createNew, ...rest } = patch;
      const res = await this.transport.upsertTrainingSession({
        ...(!createNew && this.training.session?.sessionId
          ? { sessionId: this.training.session.sessionId }
          : {}),
        ...rest,
      });
      if (res.ok && res.session) {
        this.training = {
          ...this.training,
          isLoading: false,
          session: res.session,
          ...(createNew ? { activeTab: 'dataset' as const } : {}),
          lastErrorZh: null,
        };
        this.emit();
        return res.session;
      }
      this.training = {
        ...this.training,
        isLoading: false,
        lastErrorZh: res.error ?? '更新炼丹参数失败',
      };
      this.emit();
      return null;
    } catch {
      this.training = {
        ...this.training,
        isLoading: false,
        lastErrorZh: '更新炼丹参数请求失败',
      };
      this.emit();
      return null;
    }
  }

  async importTrainingDataset(params: {
    readonly mode: TrainingDatasetSourceKind;
    readonly files?: readonly {
      readonly filename: string;
      readonly dataUrl?: string;
      readonly base64?: string;
      readonly caption?: string;
    }[];
    readonly folderPath?: string;
    readonly query?: string;
    readonly count?: number;
  }): Promise<boolean> {
    if (!this.transport.importTrainingDataset) return false;
    this.training = { ...this.training, isImporting: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.importTrainingDataset({
        ...(this.training.session?.sessionId ? { sessionId: this.training.session.sessionId } : {}),
        ...params,
      });
      if (res.ok && res.session) {
        this.training = {
          ...this.training,
          isImporting: false,
          session: res.session,
          lastErrorZh: null,
        };
        this.flashStatus(`已导入 ${res.addedCount ?? 0} 张图集素材，当前保留 ${res.session.includedCount} 张`);
        this.emit();
        return true;
      }
      this.training = {
        ...this.training,
        isImporting: false,
        lastErrorZh: res.error ?? '导入图集失败',
      };
      this.emit();
      return false;
    } catch {
      this.training = {
        ...this.training,
        isImporting: false,
        lastErrorZh: '导入图集网络请求异常',
      };
      this.emit();
      return false;
    }
  }

  async curateTrainingDataset(params: {
    readonly action:
      | 'toggle_include'
      | 'update_caption'
      | 'remove_image'
      | 'include_all'
      | 'batch_sync_trigger';
    readonly imageId?: string;
    readonly included?: boolean;
    readonly caption?: string;
    readonly captionVerified?: boolean;
  }): Promise<boolean> {
    if (!this.transport.curateTrainingDataset) return false;
    try {
      const res = await this.transport.curateTrainingDataset({
        ...(this.training.session?.sessionId ? { sessionId: this.training.session.sessionId } : {}),
        ...params,
      });
      if (res.ok && res.session) {
        this.training = {
          ...this.training,
          session: res.session,
          lastErrorZh: null,
        };
        this.emit();
        return true;
      }
      this.training = {
        ...this.training,
        lastErrorZh: res.error ?? '更新筛选网格失败',
      };
      this.emit();
      return false;
    } catch {
      this.training = {
        ...this.training,
        lastErrorZh: '筛选网格同步失败',
      };
      this.emit();
      return false;
    }
  }

  async confirmTrainingDatasetGrid(): Promise<boolean> {
    if (!this.transport.confirmTrainingGrid) return false;
    this.training = { ...this.training, isLoading: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.confirmTrainingGrid(this.training.session?.sessionId);
      if (res.ok && res.session) {
        this.training = {
          ...this.training,
          isLoading: false,
          session: res.session,
          activeTab: 'approval',
          lastErrorZh: null,
        };
        this.flashStatus(`已确认 ${res.session.includedCount} 张筛选图集，请核对费用与风险审批单`);
        this.emit();
        return true;
      }
      this.training = {
        ...this.training,
        isLoading: false,
        lastErrorZh: res.error ?? '确认筛选网格失败',
      };
      this.emit();
      return false;
    } catch {
      this.training = {
        ...this.training,
        isLoading: false,
        lastErrorZh: '确认筛选网格请求失败',
      };
      this.emit();
      return false;
    }
  }

  async approveAndStartTraining(options?: {
    readonly acknowledgedLocalRisk?: boolean;
  }): Promise<boolean> {
    const session = this.training.session;
    if (!session || !session.ticket.confirmationToken) {
      this.training = {
        ...this.training,
        lastErrorZh: '请先在图集网格确认素材以生成人工审批票据。',
      };
      this.emit();
      return false;
    }
    if (!this.transport.approveTraining) return false;

    this.training = { ...this.training, isSubmittingApproval: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.approveTraining({
        sessionId: session.sessionId,
        ticketId: session.ticket.ticketId,
        confirmationToken: session.ticket.confirmationToken,
        userApproved: true,
        ...(options?.acknowledgedLocalRisk ? { acknowledgedLocalRisk: true } : {}),
      });
      if (res.ok && res.session) {
        this.training = {
          ...this.training,
          isSubmittingApproval: false,
          session: res.session,
          activeTab: 'progress',
          lastErrorZh: null,
        };
        this.flashStatus('已通过人工审批并启动云端 ai-toolkit 训练');
        this.emit();
        return true;
      }
      this.training = {
        ...this.training,
        isSubmittingApproval: false,
        lastErrorZh: res.error ?? '炼丹审批未通过',
      };
      this.emit();
      return false;
    } catch {
      this.training = {
        ...this.training,
        isSubmittingApproval: false,
        lastErrorZh: '发送炼丹人工审批请求失败',
      };
      this.emit();
      return false;
    }
  }

  async cancelTrainingJob(): Promise<boolean> {
    if (!this.transport.cancelTraining || !this.training.session) return false;
    try {
      const res = await this.transport.cancelTraining(this.training.session.sessionId);
      if (res.session) {
        const nextErr =
          !res.ok
            ? (res.error ?? res.session.errorZh ?? '远端取消失败，远端 GPU 可能仍在计费，系统将继续轮询直至远端确认终态')
            : (res.session.errorZh ?? null);
        this.training = {
          ...this.training,
          session: res.session,
          lastErrorZh: nextErr,
        };
        if (res.session.status === 'cancelled') {
          this.flashStatus('远端已确认中止云端炼丹任务');
        } else if (res.session.status === 'cancelling') {
          this.flashStatus(
            nextErr ?? '已发送远端中止指令，正在轮询等待远端确认停止计费…',
          );
        } else if (res.session.status === 'completed') {
          this.flashStatus('取消与远端完成并发，远端已完成训练并产出权重');
        }
        this.emit();
        return res.ok;
      }
      if (!res.ok) {
        const errMsg = res.error ?? '远端取消请求失败，请检查云端控制台状态';
        this.training = { ...this.training, lastErrorZh: errMsg };
        this.flashStatus(errMsg);
        this.emit();
      }
      return false;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '远端取消请求网络异常';
      this.training = { ...this.training, lastErrorZh: errMsg };
      this.flashStatus(errMsg);
      this.emit();
      return false;
    }
  }

  async buildTrainingVerificationCanvas(strengthModel = 0.8): Promise<boolean> {
    const activeSession = this.training.session;
    if (!this.transport.buildTrainingVerificationCanvas || !activeSession) return false;
    const sessionId = activeSession.sessionId;
    this.training = { ...this.training, isBuildingCanvas: true, lastErrorZh: null };
    this.emit();
    try {
      const res = await this.transport.buildTrainingVerificationCanvas({
        sessionId,
        strengthModel,
      });
      if (res.ok) {
        this.past = [
          ...this.past.slice(-(this.maxUndo - 1)),
          {
            workspace: this.workspace,
            labelZh: `一键生成炼丹验收画布「${res.triggerWord}」`,
            timestamp: Date.now(),
          },
        ];
        this.future = [];
        this.adoptAuthoritativeWorkspace(res.workspace, {
          compiled: res.compiled,
          workspaceRevision: (res as { workspaceRevision?: number }).workspaceRevision,
        });
        this.dirtyFromPreset = true;
        this.selectedBlockId = res.mountedBlockId;
        this.flashHighlight([res.mountedBlockId, res.promptBlockId].filter(Boolean));
        this.training = {
          ...this.training,
          isBuildingCanvas: false,
          open: false,
          ...(res.session ? { session: res.session } : {}),
          lastErrorZh: null,
        };
        this.showUndoToast(res.summaryZh);
        this.emit();
        return true;
      }
      this.training = {
        ...this.training,
        isBuildingCanvas: false,
        lastErrorZh: res.error ?? '生成验收画布失败',
      };
      this.emit();
      return false;
    } catch {
      this.training = {
        ...this.training,
        isBuildingCanvas: false,
        lastErrorZh: '生成炼丹验收画布请求异常',
      };
      this.emit();
      return false;
    }
  }

  applyServerEnvelope(envelope: SseEventEnvelope): void {
    const payload = envelope.payload as Record<string, unknown> | null;
    if (!payload) return;

    if (envelope.type === 'snapshot') {
      if (payload.health && typeof payload.health === 'object') {
        const nextHealth = payload.health as HealthSnapshotPayload;
        this.health = nextHealth;
        if (nextHealth.hostCapabilities) {
          this.hostCapabilities = this.mergeHostCapabilities(nextHealth.hostCapabilities);
        }
      }
      if (payload.publicSettings && typeof payload.publicSettings === 'object') {
        const incomingSettings = payload.publicSettings as ComfyScratchPublicSettings;
        if (incomingSettings.hostCapabilities) {
          this.hostCapabilities = this.mergeHostCapabilities(incomingSettings.hostCapabilities);
        }
        this.hostSettings = {
          ...this.hostSettings,
          data: incomingSettings,
        };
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
      if (payload.trainingSession && typeof payload.trainingSession === 'object') {
        this.training = {
          ...this.training,
          session: payload.trainingSession as TrainingSessionSnapshot,
        };
      }
      if (payload.bootstrapJob && typeof payload.bootstrapJob === 'object') {
        const incomingJob = payload.bootstrapJob as BootstrapJobSnapshot;
        const retainedToken =
          incomingJob.status === 'awaiting_confirmation' &&
          !incomingJob.ticket?.confirmationToken &&
          this.env.job?.jobId === incomingJob.jobId
            ? this.env.job.ticket?.confirmationToken
            : undefined;
        this.env = {
          ...this.env,
          job:
            retainedToken && incomingJob.ticket
              ? { ...incomingJob, ticket: { ...incomingJob.ticket, confirmationToken: retainedToken } }
              : incomingJob,
        };
      }
      if (payload.customNodeJob && typeof payload.customNodeJob === 'object') {
        const incomingNodeJob = payload.customNodeJob as CustomNodeJobSnapshot;
        const retainedToken =
          incomingNodeJob.status === 'awaiting_confirmation' &&
          !incomingNodeJob.ticket?.confirmationToken &&
          this.env.customNodeJob?.jobId === incomingNodeJob.jobId
            ? this.env.customNodeJob.ticket?.confirmationToken
            : undefined;
        this.env = {
          ...this.env,
          customNodeJob:
            retainedToken && incomingNodeJob.ticket
              ? {
                  ...incomingNodeJob,
                  ticket: { ...incomingNodeJob.ticket, confirmationToken: retainedToken },
                }
              : incomingNodeJob,
        };
      }
      if (payload.twinProfiles && typeof payload.twinProfiles === 'object') {
        const tp = payload.twinProfiles as {
          activeProfileId?: TwinGpuProfileId;
          profiles?: readonly TwinGpuProfileSpec[];
        };
        this.env = {
          ...this.env,
          ...(tp.activeProfileId ? { twinActiveProfileId: tp.activeProfileId } : {}),
          ...(Array.isArray(tp.profiles) ? { twinProfiles: tp.profiles } : {}),
        };
      }
      if (Array.isArray(payload.customPresets)) {
        this.customPresets = payload.customPresets as CustomStylePresetRecord[];
      }
      if (Array.isArray(payload.galleryEntries)) {
        this.gallery = {
          ...this.gallery,
          entries: payload.galleryEntries as GalleryArtworkRecord[],
        };
      }
      if ('activeSweep' in payload) {
        this.sweep = {
          ...this.sweep,
          activeSweep: (payload.activeSweep as BatchSweepSnapshot | null) ?? null,
        };
      }
      if (payload.workspace && typeof payload.workspace === 'object') {
        const incoming = payload.workspace as ScratchWorkspaceAst;
        const incomingRev =
          typeof payload.workspaceRevision === 'number' ? payload.workspaceRevision : null;
        this.reconcileIncomingAuthoritativeWorkspace(incoming, incomingRev, 'snapshot');
      }
      this.emit();
      return;
    }

    if (envelope.type === 'presets_updated' && Array.isArray(payload.customPresets)) {
      this.customPresets = payload.customPresets as CustomStylePresetRecord[];
      this.emit();
      return;
    }

    if (envelope.type === 'workspace_updated' && payload.workspace && typeof payload.workspace === 'object') {
      const incoming = payload.workspace as ScratchWorkspaceAst;
      const incomingRev =
        typeof payload.workspaceRevision === 'number' ? payload.workspaceRevision : null;
      const source = typeof payload.source === 'string' ? payload.source : undefined;
      const changedIds = Array.isArray(payload.changedBlockIds)
        ? payload.changedBlockIds.filter((id): id is string => typeof id === 'string')
        : [];
      const actionSummaryZh =
        typeof payload.actionSummaryZh === 'string' ? payload.actionSummaryZh : undefined;

      // W3-04 / W3R-03 / W3R-09 / W3R-10: Always save the highest-revision authoritative Host AST & revision
      // as an atomic pair BEFORE deciding whether to defer adoption during in-flight writes!
      const prevHostRev = this.hostWorkspaceRevision;
      if (incomingRev !== null && prevHostRev > 0 && incomingRev < prevHostRev) {
        return;
      }
      if (incomingRev !== null && incomingRev > 0) {
        this.recordAuthoritativeHostSnapshot(incoming, incomingRev);
      }

      if (source === 'agent_approval_request' || payload.awaitingUserApproval === true) {
        if (source !== 'agent_approval_request') {
          this.reconcileIncomingAuthoritativeWorkspace(incoming, incomingRev, 'workspace_updated');
        }
        this.awaitingApprovalNotice = {
          summaryZh:
            actionSummaryZh ??
            'DeepSeek 已拼装积木并请求出图：当前为「先审积木再跑」安全模式，请审阅后点击「生成」',
          changedBlockIds: changedIds,
          timestamp: Date.now(),
        };
        if (changedIds.length > 0) {
          this.flashHighlight(changedIds);
        }
        this.flashStatus('待人工审阅：请确认高亮积木后点击「生成」');
        this.emit();
        return;
      }

      if (source === 'agent_tool') {
        // W3R6-05: Route `agent_tool` workspace updates through unified reconciliation instead of
        // blindly overwriting uncommitted local edits, then update Agent undo history / highlights / toast!
        const prevWorkspace = this.workspace;
        const agentOutcome = this.reconcileIncomingAuthoritativeWorkspace(
          incoming,
          incomingRev,
          'workspace_updated',
        );
        if (
          agentOutcome === 'adopted' ||
          agentOutcome === 'merged' ||
          agentOutcome === 'conflict_draft'
        ) {
          if (
            this.pendingAgentUpdateNotice &&
            incomingRev !== null &&
            incomingRev >= this.pendingAgentUpdateNotice.revision
          ) {
            this.pendingAgentUpdateNotice = null;
          }
          this.applyAgentWorkspaceSideEffects(agentOutcome, prevWorkspace, {
            changedBlockIds: changedIds,
            ...(actionSummaryZh ? { actionSummaryZh } : {}),
          });
          this.emit();
        } else if (agentOutcome === 'deferred') {
          this.pendingAgentUpdateNotice = {
            revision: incomingRev ?? this.hostWorkspaceRevision,
            changedBlockIds: changedIds,
            ...(actionSummaryZh ? { actionSummaryZh } : {}),
          };
        }
        return;
      }

      const regularOutcome = this.reconcileIncomingAuthoritativeWorkspace(
        incoming,
        incomingRev,
        'workspace_updated',
      );
      if (
        regularOutcome === 'adopted' ||
        regularOutcome === 'merged' ||
        regularOutcome === 'conflict_draft'
      ) {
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

      const prevJobRecord = this.jobs.find((j) => j.jobId === nestedJob.jobId);
      const newlySucceeded =
        nestedJob.status === 'succeeded' && prevJobRecord?.status !== 'succeeded';
      this.upsertJobRecord(nestedJob);
      if (
        nestedJob.status === 'running' ||
        nestedJob.status === 'submitting' ||
        nestedJob.status === 'succeeded' ||
        this.selectedStageJobId === null
      ) {
        // W3R-08: Auto-selection on generation progress/success routes through unified setStageSelection!
        this.setStageSelection({
          jobId: nestedJob.jobId,
          galleryEntryId: null,
          imageIndex: 0,
          forceBumpVersion: newlySucceeded,
        });
      }
      if (
        (nestedJob.status === 'succeeded' ||
          nestedJob.status === 'failed' ||
          nestedJob.status === 'cancelled' ||
          nestedJob.status === 'deadlocked_terminated') &&
        this.livePreview?.jobId === nestedJob.jobId
      ) {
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
      // W3R-08: Preview SSE switching stage job routes through unified setStageSelection!
      this.setStageSelection({ jobId, galleryEntryId: null });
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
        // W3R-08: Deadlock event switching stage job routes through unified setStageSelection!
        this.setStageSelection({ jobId: deadlockedJob.jobId, galleryEntryId: null });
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
      return;
    }

    if (envelope.type === 'training_status') {
      const incomingSession =
        payload.session && typeof payload.session === 'object'
          ? (payload.session as TrainingSessionSnapshot)
          : null;
      if (!incomingSession) return;

      const isAgentDraft = incomingSession.origin === 'agent_tool';
      const isRunningOrFinished =
        incomingSession.status === 'uploading_dataset' ||
        incomingSession.status === 'training_running' ||
        incomingSession.status === 'cancelling' ||
        incomingSession.status === 'downloading_artifact' ||
        incomingSession.status === 'verifying_safetensors' ||
        incomingSession.status === 'completed';

      this.training = {
        ...this.training,
        session: incomingSession,
        activeTab:
          this.training.open && isRunningOrFinished ? 'progress' : this.training.activeTab,
        unreadAgentDraftCount:
          isAgentDraft && !this.training.open ? 1 : this.training.unreadAgentDraftCount,
        lastErrorZh: incomingSession.errorZh ?? (incomingSession.status === 'cancelled' || incomingSession.status === 'completed' ? null : this.training.lastErrorZh),
      };

      if (incomingSession.status === 'completed' && incomingSession.artifact) {
        this.flashStatus(
          `炼丹完成！${incomingSession.artifact.relativeLoraPath} 已校验落盘，可一键生成验收画布`,
        );
      } else if (isAgentDraft && !this.training.open) {
        this.flashStatus('DeepSeek 已起草炼丹审批单（需人工筛选图集并审批，不受自动直出豁免）');
      }
      this.emit();
      return;
    }

    if (envelope.type === 'bootstrap_progress') {
      const incomingJob = payload as unknown as BootstrapJobSnapshot;
      if (!incomingJob || typeof incomingJob.jobId !== 'string') return;
      const isAgentPlan =
        incomingJob.origin === 'agent_tool' && incomingJob.status === 'awaiting_confirmation';
      const retainedToken =
        incomingJob.status === 'awaiting_confirmation' &&
        !incomingJob.ticket?.confirmationToken &&
        this.env.job?.jobId === incomingJob.jobId
          ? this.env.job.ticket?.confirmationToken
          : undefined;
      const mergedJob =
        retainedToken && incomingJob.ticket
          ? { ...incomingJob, ticket: { ...incomingJob.ticket, confirmationToken: retainedToken } }
          : incomingJob;

      this.env = {
        ...this.env,
        job: mergedJob,
        unreadAgentPlanCount:
          isAgentPlan && !this.env.open ? 1 : this.env.unreadAgentPlanCount,
        lastErrorZh: incomingJob.errorZh ?? null,
      };
      if (incomingJob.status === 'completed') {
        this.flashStatus('本地自适应部署/精选底座下载已完成！环境与模型库已就绪');
        void this.refreshEnvironmentInspection();
      } else if (isAgentPlan && !this.env.open) {
        this.flashStatus('DeepSeek 已准备好本地部署/底座下载方案，请在「环境/底座」面板确认后启动');
      }
      this.emit();
      return;
    }

    if (envelope.type === 'custom_nodes_progress') {
      const incomingNodeJob = payload as unknown as CustomNodeJobSnapshot;
      if (!incomingNodeJob || typeof incomingNodeJob.jobId !== 'string') return;
      const isAgentNodePlan =
        incomingNodeJob.origin === 'agent_tool' &&
        incomingNodeJob.status === 'awaiting_confirmation';
      const retainedToken =
        incomingNodeJob.status === 'awaiting_confirmation' &&
        !incomingNodeJob.ticket?.confirmationToken &&
        this.env.customNodeJob?.jobId === incomingNodeJob.jobId
          ? this.env.customNodeJob.ticket?.confirmationToken
          : undefined;
      const mergedNodeJob =
        retainedToken && incomingNodeJob.ticket
          ? {
              ...incomingNodeJob,
              ticket: { ...incomingNodeJob.ticket, confirmationToken: retainedToken },
            }
          : incomingNodeJob;

      this.env = {
        ...this.env,
        customNodeJob: mergedNodeJob,
        activeTab: isAgentNodePlan && this.env.open ? 'nodes' : this.env.activeTab,
        unreadAgentPlanCount:
          isAgentNodePlan && !this.env.open ? 1 : this.env.unreadAgentPlanCount,
        lastErrorZh: incomingNodeJob.errorZh ?? null,
      };
      if (incomingNodeJob.status === 'completed') {
        void this.refreshEnvironmentInspection();
      } else if (isAgentNodePlan && !this.env.open) {
        this.flashStatus('DeepSeek 已起草扩展节点安装确认单，请在「环境/底座 → 扩展节点」页确认');
      }
      this.emit();
      return;
    }

    if (envelope.type === 'env_updated') {
      const rawObj = payload as Record<string, unknown>;
      const rep = (rawObj.report ?? payload) as EnvironmentDiagnosticReport;
      if (rep && typeof rep.checkedAt === 'string') {
        this.env = {
          ...this.env,
          report: rep,
          localModels: rep.installedModelFiles,
          ...(rep.installedCustomNodes ? { customNodes: rep.installedCustomNodes } : {}),
          ...(rep.activeTwinProfileId ? { twinActiveProfileId: rep.activeTwinProfileId } : {}),
          curatedPacks: hydrateCuratedModelPacks({
            gpu: rep.detectedGpu,
            installedFiles: rep.installedModelFiles,
            selectedPackIds: this.env.selectedPackIds,
          }),
        };
        this.lora = {
          ...this.lora,
          allLocalLoras: rep.installedModelFiles.loras,
        };
        this.emit();
      }
      return;
    }

    if (envelope.type === 'workflow_inspected') {
      const rawObj = payload as {
        readonly report?: WorkflowInspectionReport;
        readonly origin?: string;
      };
      if (rawObj?.report && typeof rawObj.report.inspectionId === 'string') {
        const fromAgent = rawObj.origin === 'agent_tool';
        this.workflowDoctor = {
          ...this.workflowDoctor,
          report: rawObj.report,
          isInspecting: false,
          lastErrorZh: null,
          unreadAgentReportCount:
            fromAgent && !this.workflowDoctor.open
              ? this.workflowDoctor.unreadAgentReportCount + 1
              : this.workflowDoctor.unreadAgentReportCount,
        };
        if (fromAgent && !this.workflowDoctor.open) {
          this.flashStatus('DeepSeek 已完成野生工作流体检与红线清洗，点击「导入工作流」可核对详情');
        }
        this.emit();
      }
      return;
    }

    if (envelope.type === 'gallery_updated') {
      const rawObj = payload as {
        readonly entries?: readonly GalleryArtworkRecord[];
      };
      if (Array.isArray(rawObj?.entries)) {
        this.gallery = {
          ...this.gallery,
          entries: rawObj.entries,
        };
        this.emit();
      }
      return;
    }

    if (envelope.type === 'sweep_updated') {
      const rawObj = payload as {
        readonly sweep?: BatchSweepSnapshot | null;
        readonly origin?: 'ui' | 'agent_tool';
      };
      if ('sweep' in rawObj) {
        const incoming = rawObj.sweep ?? null;
        const isAgentDraft =
          incoming?.status === 'draft_awaiting_approval' &&
          (rawObj.origin === 'agent_tool' || incoming.origin === 'agent_tool');
        this.sweep = {
          ...this.sweep,
          activeSweep: incoming,
          unreadAgentDraftCount:
            isAgentDraft && !this.sweep.open
              ? this.sweep.unreadAgentDraftCount + 1
              : this.sweep.open
                ? 0
                : this.sweep.unreadAgentDraftCount,
        };
        if (isAgentDraft && !this.sweep.open && incoming) {
          this.flashStatus(
            `DeepSeek 已规划「${incoming.titleZh}」（${incoming.totalCells} 格），待您打开工坊确认启动`,
          );
        }
        this.emit();
      }
      return;
    }

    if (envelope.type === 'settings_updated') {
      const rawObj = payload as { readonly settings?: ComfyScratchPublicSettings };
      if (rawObj?.settings && typeof rawObj.settings === 'object') {
        if (rawObj.settings.hostCapabilities) {
          this.hostCapabilities = this.mergeHostCapabilities(rawObj.settings.hostCapabilities);
        }
        this.hostSettings = {
          ...this.hostSettings,
          data: rawObj.settings,
          lastErrorZh: null,
        };
        this.emit();
      }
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
      if (this.transport.fetchLocalModels) {
        void this.transport
          .fetchLocalModels()
          .then((res) => {
            if (res.ok && res.catalog) {
              const cat = res.catalog;
              this.env = {
                ...this.env,
                localModels: {
                  checkpoints: cat.checkpoints ?? this.env.localModels.checkpoints,
                  unetModels: cat.unetModels ?? this.env.localModels.unetModels,
                  clipModels: cat.clipModels ?? this.env.localModels.clipModels,
                  vaeModels: cat.vaeModels ?? this.env.localModels.vaeModels,
                  loras: cat.loras ?? this.env.localModels.loras,
                  upscaleModels: cat.upscaleModels ?? this.env.localModels.upscaleModels,
                  controlnetModels:
                    cat.controlnetModels ?? this.env.localModels.controlnetModels ?? [],
                },
              };
              if (cat.loras && cat.loras.length > 0) {
                this.lora = { ...this.lora, allLocalLoras: cat.loras };
              }
              this.emit();
            }
          })
          .catch(() => {});
      }
      if (this.transport.fetchPresets) {
        void this.transport
          .fetchPresets()
          .then((data) => {
            if (data.ok && Array.isArray(data.customPresets)) {
              this.customPresets = data.customPresets;
              this.emit();
            }
          })
          .catch(() => {});
      }
      if (this.transport.fetchGallery) {
        void this.transport
          .fetchGallery()
          .then((data) => {
            if (data.ok && Array.isArray(data.entries)) {
              this.gallery = {
                ...this.gallery,
                entries: data.entries,
              };
              this.emit();
            }
          })
          .catch(() => {});
      }
      if (this.transport.fetchWorkspace) {
        void this.transport
          .fetchWorkspace()
          .then((data) => {
            if (data?.workspace) {
              const rev =
                typeof data.workspaceRevision === 'number' && data.workspaceRevision > 0
                  ? data.workspaceRevision
                  : null;
              const fetchOutcome = this.reconcileIncomingAuthoritativeWorkspace(
                data.workspace,
                rev,
                'snapshot',
              );
              if (
                fetchOutcome === 'adopted' ||
                fetchOutcome === 'merged' ||
                fetchOutcome === 'conflict_draft'
              ) {
                this.emit();
              }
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
