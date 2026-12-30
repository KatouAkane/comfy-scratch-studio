import { resolveHardwareTierId } from '../../compiler/index.js';
import {
  BUILTIN_TWIN_GPU_PROFILES,
  CURATED_CUSTOM_NODE_PACKS,
  QUICK_STYLE_PRESETS,
  type CustomStylePresetRecord,
  type HealthSnapshotPayload,
  type InstalledCustomNodeStatus,
  type ScratchWorkspaceAst,
} from '../../shared/index.js';
import type {
  IdlePolicyView,
  LoraDrawerState,
  TrainingDrawerState,
  HostSettingsDrawerState,
  InstalledModelsMap,
  EnvDrawerState,
  WorkflowDoctorDrawerState,
  GalleryDrawerState,
  StageCompareState,
  InpaintMaskModalState,
  BatchSweepDrawerState,
} from './studio-types.js';

/** 萌新学习模式偏好（本地持久化，仅影响展示层） */
export const LEARNING_MODE_STORAGE_KEY = 'comfy-scratch.learning-mode.v1';

export function readLearningModePreference(): boolean {
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    return typeof storage?.getItem === 'function' && storage.getItem(LEARNING_MODE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeLearningModePreference(on: boolean): void {
  try {
    const storage = (globalThis as { localStorage?: Storage }).localStorage;
    if (typeof storage?.setItem === 'function') {
      storage.setItem(LEARNING_MODE_STORAGE_KEY, on ? '1' : '0');
    }
  } catch {
    // private mode / disabled storage: keep the in-memory preference only
  }
}

export const DEFAULT_MAX_UNDO = 50;
export const DEFAULT_REJECT_MS = 2800;
export const DEFAULT_UNDO_TOAST_MS = 5000;

export function inferActivePresetId(
  ast: ScratchWorkspaceAst,
  customPresets: readonly CustomStylePresetRecord[],
): string | null {
  const rootHat = ast.blocks[ast.rootHatId];
  const presetId = rootHat?.params.presetId;
  if (
    typeof presetId === 'string' &&
    Object.prototype.hasOwnProperty.call(QUICK_STYLE_PRESETS, presetId)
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

export function createDefaultHealth(workspace: ScratchWorkspaceAst): HealthSnapshotPayload {
  return {
    ok: true,
    plugin: 'dsh-plugin-comfy-scratch',
    version: '0.3.2',
    simulatorMode: 'rx9070xt_twin',
    backendState: 'cold_stopped',
    defaultGateMode: workspace.gateMode,
    defaultTier: resolveHardwareTierId(workspace.blocks[workspace.rootHatId]?.params.tier),
    activeWorkspaceId: workspace.workspaceId,
    queueDepth: 0,
    idleQueueDepth: 0,
  };
}

export const DEFAULT_IDLE_STATE: IdlePolicyView = {
  awayModeEnabled: false,
  autoIdleDetectionEnabled: true,
  systemIdleThresholdMs: 15 * 60_000,
  pauseOnUserReturn: true,
  pausedByReturn: false,
  autoIdleActive: false,
};

export const DEFAULT_LORA_STATE: LoraDrawerState = {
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

export const DEFAULT_TRAINING_STATE: TrainingDrawerState = {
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

export const EMPTY_INSTALLED_MODELS: InstalledModelsMap = {
  checkpoints: [],
  unetModels: [],
  clipModels: [],
  vaeModels: [],
  loras: [],
  upscaleModels: [],
  controlnetModels: [],
};

export const DEFAULT_CUSTOM_NODE_LIST: readonly InstalledCustomNodeStatus[] = CURATED_CUSTOM_NODE_PACKS.map(
  (spec) => ({
    ...spec,
    state: 'not_installed',
    installedPath: null,
    runtimeLoaded: null,
  }),
);

export const DEFAULT_WORKFLOW_DOCTOR_STATE: WorkflowDoctorDrawerState = {
  open: false,
  isInspecting: false,
  jsonDraftText: '',
  report: null,
  lastErrorZh: null,
  unreadAgentReportCount: 0,
};

export const DEFAULT_GALLERY_STATE: GalleryDrawerState = {
  open: false,
  isLoading: false,
  entries: [],
  query: '',
  archFilter: 'all',
  starredOnly: false,
  lastErrorZh: null,
};

export const DEFAULT_STAGE_COMPARE_STATE: StageCompareState = {
  compareBeforeAfter: false,
  pinnedAnchorA: null,
  splitPct: 50,
};

export const DEFAULT_INPAINT_MODAL_STATE: InpaintMaskModalState = {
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

export const DEFAULT_SWEEP_STATE: BatchSweepDrawerState = {
  open: false,
  activeTab: 'seed_draw',
  isPreviewing: false,
  isSubmitting: false,
  preview: null,
  activeSweep: null,
  unreadAgentDraftCount: 0,
  lastErrorZh: null,
};

export const DEFAULT_ENV_STATE: EnvDrawerState = {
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
  enrollmentTicket: null,
  isEnrollingColdStart: false,
};

export const DEFAULT_HOST_SETTINGS_STATE: HostSettingsDrawerState = {
  data: null,
  isLoading: false,
  isSaving: false,
  lastErrorZh: null,
  lastSavedAt: null,
};
