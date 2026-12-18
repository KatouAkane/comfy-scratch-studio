import type {
  BatchSweepCellRuntime,
  BatchSweepMode,
  BatchSweepPlanRequest,
  BatchSweepPreviewResult,
  BatchSweepSnapshot,
  BlockModuleCategory,
  BootstrapJobMode,
  BootstrapJobSnapshot,
  BootstrapModelCategory,
  BootstrapModelPackId,
  ComfyScratchPublicSettings,
  ComfyScratchSecretKey,
  ComfyScratchSettingsPatchRequest,
  ConfigureLiveSketchRequest,
  LiveSketchResult,
  OfferLiveSketchFrameRequest,
  OfferLiveSketchFrameResult,
  CompileOutput,
  CuratedCustomNodeId,
  CustomNodeJobSnapshot,
  CustomStylePresetRecord,
  CustomTwinGpuProfileInput,
  DeadlockRecoveryOffer,
  DiscoveredDistroCandidate,
  EnvironmentDiagnosticReport,
  ExecutionGateMode,
  GalleryArtworkRecord,
  GalleryFilterQuery,
  GallerySendToInputTarget,
  HardwareProfileSetting,
  HardwareTierId,
  HealthSnapshotPayload,
  HostCapabilities,
  HydratedModelPackCard,
  InstalledCustomNodeStatus,
  LoraCandidateCard,
  LoraDownloadProgressPayload,
  LoraDownloadResultPayload,
  LoraSearchResultPayload,
  LoraSearchSourceError,
  LoraSourceId,
  LoraTrendingCategory,
  LoraTrendingFeedResult,
  ModelArch,
  ProxyProbeStatus,
  QueueJobRecord,
  ScratchWorkspaceAst,
  SseEventEnvelope,
  StagePopoutInfoPayload,
  TrainingCloudProviderId,
  TrainingDatasetSourceKind,
  TrainingSessionSnapshot,
  TrainingTargetMode,
  TrainingVerifyCanvasResultPayload,
  TwinGpuProfileId,
  TwinGpuProfileSpec,
  WorkflowInspectionReport,
} from '../../shared/index.js';
import type { ClientRuntimeBridge } from '../runtime-bridge.js';
import type { EpDescriptorFormat, EpOffset } from '../../shared/ep-visual-plan.js';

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

export type EnvDrawerTab = 'bootstrap' | 'existing' | 'nodes' | 'inspect' | 'remote' | 'settings';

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
  readonly localReleaseZipPath?: string;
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
  readonly enrollmentTicket?: import('../../shared/index.js').OperatorEnrollmentTicket | null;
  readonly isEnrollingColdStart?: boolean;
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
  readonly archFilter: 'all' | 'krea2' | 'illustrious' | 'flux';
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
  readonly customMacros?: readonly import('../../shared/types.js').CustomMacroRecord[];
  readonly dependencyHint?:string;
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
  readonly storyboard?:import('../../shared/types.js').StoryboardState;
  readonly gallery: GalleryDrawerState;
  readonly stageCompare: StageCompareState;
  readonly inpaintModal: InpaintMaskModalState;
  readonly sweep: BatchSweepDrawerState;
  readonly learningMode: boolean;
  readonly learningTier: import('../../shared/types.js').LearningTier;
  readonly hostCapabilities: HostCapabilities;
  readonly hostSettings: HostSettingsDrawerState;
}

export const ANIMATIC_TEXT_FILENAMES = ['animatic.json', 'timeline.json', 'timeline.srt', 'timeline.csv'] as const;
export type AnimaticTextFilename = typeof ANIMATIC_TEXT_FILENAMES[number];
export type AnimaticTextFiles = Readonly<Record<AnimaticTextFilename, string>>;
type AnimaticTextClock =
  | { readonly beatGridJson: string; readonly bpm?: never; readonly timeSignature?: never }
  | { readonly beatGridJson?: never; readonly bpm: number; readonly timeSignature: '4/4' | '3/4' | '6/8' };
export type AnimaticTextOptions = AnimaticTextClock & {
  readonly tabIds: readonly string[];
  readonly fps: number;
  readonly beatsPerShot?: number;
  readonly shotBeats?: readonly number[];
};
export type AnimaticTextRequest = AnimaticTextOptions & {
  readonly workspaceId: string;
  readonly workspaceRevision: number;
};

export interface EpDraftBaseline {
  readonly workspaceId: string;
  readonly workspaceRevision: number;
  readonly activeTabId: string;
}
export interface EpDraftPrepareRequest extends EpDraftBaseline {
  readonly format: EpDescriptorFormat;
  readonly descriptorBase64: string;
}
export interface EpDraftReviewRow {
  readonly slot: string;
  readonly role: 'ep_cover' | 'single_cover';
  readonly title: string;
  readonly aspect: '1:1';
  readonly offset: EpOffset | null;
}
export interface EpDraftReview {
  readonly ticket: string;
  readonly expiresAt: number;
  readonly scope: EpDraftBaseline & { readonly boardRevision: string; readonly existingTabs: number };
  readonly count: number;
  readonly remaining: number;
  readonly rows: readonly EpDraftReviewRow[];
}
export interface EpDraftReceipt {
  readonly activeTabId: string;
  readonly createdTabIds: readonly string[];
}

export const CSPACK_EXPORT_FILENAME = 'workspace.cspack.zip';
export type CspackExportScope = EpDraftBaseline;
export interface CspackExportReview {
  readonly count: 1;
  readonly scope: CspackExportScope;
  readonly expiresAt: number;
  readonly ticket: string;
}

export interface StudioTransport {
  readonly prepareCspackExport?: (scope: CspackExportScope, signal: AbortSignal) => Promise<CspackExportReview>;
  readonly confirmCspackExport?: (ticket: string, signal: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>;
  readonly prepareEpDrafts?: (request: EpDraftPrepareRequest, signal: AbortSignal) => Promise<EpDraftReview>;
  readonly confirmEpDrafts?: (ticket: string) => Promise<EpDraftReceipt>;
  readonly exportAnimaticText?: (request: AnimaticTextRequest, signal: AbortSignal) => Promise<AnimaticTextFiles>;
  readonly configureLiveSketch?: (request: ConfigureLiveSketchRequest) => Promise<LiveSketchResult>;
  readonly offerLiveSketchFrame?: (request: OfferLiveSketchFrameRequest) => Promise<OfferLiveSketchFrameResult>;
  readonly studioAction?:(route:string,body?:Record<string,unknown>)=>Promise<{
    workspace?:ScratchWorkspaceAst; customMacros?:import('../../shared/types.js').CustomMacroRecord[];
    health?:HealthSnapshotPayload; summaryZh?:string; cloudBundle?:{directory:string;models:string[];manualModels:string[]};
    csrecipeJson?:string; dependencyReport?:{missingModelPacks:string[];missingCustomNodes:string[]};
  }>;
  readonly fetchGalleryRecipe?: (entryId:string) => Promise<GalleryArtworkRecord>;
  readonly prepareDirector?: (workspace: ScratchWorkspaceAst,edit:import('../../compiler/director.js').DirectorEdit) =>
    Promise<{workspace:ScratchWorkspaceAst;changedBlockIds:string[]}>;
  readonly exportNative?: (workspace: ScratchWorkspaceAst) => Promise<{ filename:string; litegraphJson:unknown }>;
  readonly inspectLocal?: (arch: ModelArch) => Promise<import('../../shared/types.js').LocalInspectItem[]>;
  readonly exportColabBundle?: (sessionId:string) => Promise<import('../../shared/types.js').ColabBundle>;
  readonly renderParallax?: (body: Record<string,unknown>) => Promise<string>;
  readonly storyboard?: (route:'list'|'create'|'switch'|'update-meta'|'duplicate'|'close'|'run-batch'|'import-character-card'|'export-project-asset'|'import-visual-dna'|'export-ecosystem'
    |'create-character-sheet-tabs'|'compose-character-sheet'|'export-comic-layout'|'align-bpm-timeline',
    body?:Record<string,unknown>)=>Promise<Partial<import('../../shared/types.js').StoryboardState>&{
      ok:boolean;status?:string;error?:string;accepted?:boolean;files?:string[];
      timeline?:import('../../shared/bpm-analyzer.js').Timeline;paletteHex?:string[];createdTabIds?:string[]
    }>;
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
    readonly workspaceRevision?: number;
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
  readonly prepareColdStartEnroll?: (params: {
    readonly comfyInstallDir: string;
    readonly pythonExecPath?: string;
    readonly comfySharedDir?: string;
    readonly hardwareProfile?: HardwareProfileSetting;
  }) => Promise<{
    readonly ok: boolean;
    readonly ticket?: import('../../shared/index.js').OperatorEnrollmentTicket;
    readonly code?: string;
    readonly error?: string;
  }>;
  readonly claimColdStartEnrollToken?: (ticketId: string) => Promise<{
    readonly ok: boolean;
    readonly ticketId?: string;
    readonly confirmationToken?: string;
    readonly expiresAt?: string;
    readonly error?: string;
  }>;
  readonly confirmColdStartEnroll?: (params: {
    readonly ticketId: string;
    readonly confirmationToken: string;
    readonly userConfirmed: true;
    readonly acknowledgeCustomNodes?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly report?: EnvironmentDiagnosticReport;
    readonly discoveredDistros?: readonly DiscoveredDistroCandidate[];
    readonly health?: HealthSnapshotPayload;
    readonly curatedPacks?: readonly HydratedModelPackCard[];
    readonly workspace?: ScratchWorkspaceAst;
    readonly workspaceRevision?: number;
    readonly error?: string;
  }>;
  readonly importLocalModelWeight?: (params: { artifactKey: string; sourceFilePath: string }) => Promise<{
    ok: boolean; curatedPacks?: readonly HydratedModelPackCard[]; error?: string;
  }>;
  readonly prepareBootstrapPlan?: (params: {
    readonly localReleaseZipPath?: string;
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
    readonly includeDecompileReview?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly report?: WorkflowInspectionReport | null;
    readonly appliedToWorkspace?: boolean;
    readonly workspace?: ScratchWorkspaceAst;
    readonly workspaceRevision?: number;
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
