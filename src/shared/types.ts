/**
 * Frozen shared contracts for `dsh-plugin-comfy-scratch` (T000/T001).
 * Upstream ground truth: docs/ARCHITECTURE.md §3–§9 & PROJECT_RULES.md.
 */

import type { WorkflowDecompileReview } from './workflow-review-types.js';

/**
 * Non-CORS-safelisted custom header attached by Client & `/stage` write `fetch()` calls.
 * Preserved by all DSH Desktop `forwardWebRequest` shells (including older builds that strip
 * `Sec-Fetch-Site` & `Origin`) and plain-HTTP LAN browsers, while impossible to forge via
 * cross-site HTML `<form>` / `sendBeacon` / `no-cors` requests without failing CORS preflight.
 */
export const COMFY_SCRATCH_CLIENT_CSRF_HEADER = 'x-comfy-scratch-client' as const;
export const COMFY_SCRATCH_CLIENT_CSRF_VALUE = '1' as const;

/**
 * Per-session authentication header used by non-same-origin loopback hosts
 * (Antigravity MCP App sandbox, standalone desktop, generic MCP hosts).
 */
export const COMFY_SCRATCH_AUTH_TOKEN_HEADER = 'x-comfy-scratch-token' as const;

export type HostPlatformKind = 'dsh' | 'agy_mcp' | 'standalone_desktop' | 'generic_mcp';

export interface HostCapabilities {
  readonly platform: HostPlatformKind;
  readonly showBuiltinSettingsTab: boolean;
  readonly supportsNativeFloat: boolean;
  readonly supportsBrowserPopout: boolean;
  readonly supportsChatBridge: boolean;
}

export const DEFAULT_DSH_HOST_CAPABILITIES: HostCapabilities = {
  platform: 'dsh',
  showBuiltinSettingsTab: false,
  supportsNativeFloat: true,
  supportsBrowserPopout: true,
  supportsChatBridge: false,
};

export type ComfyScratchSecretKey = 'civitaiApiKey' | 'hfToken' | 'cloudTrainerApiKey';

export const COMFY_SCRATCH_SECRET_KEYS: readonly ComfyScratchSecretKey[] = [
  'civitaiApiKey',
  'hfToken',
  'cloudTrainerApiKey',
];

export interface ComfyScratchSecretsConfigured {
  readonly civitaiApiKey: boolean;
  readonly hfToken: boolean;
  readonly cloudTrainerApiKey: boolean;
}

/**
 * Sanitized public settings view exposed by `GET/POST /comfy-scratch/api/settings`.
 * NEVER includes plaintext secret values; sensitive credentials appear strictly as booleans.
 */
export interface ComfyScratchPublicSettings {
  readonly comfyBaseUrl: string;
  readonly comfyInstallDir: string;
  readonly comfySharedDir: string;
  readonly simulatorMode: SimulatorMode;
  readonly hardwareProfile: HardwareProfileSetting;
  readonly pythonExecPath: string;
  readonly defaultGateMode: ExecutionGateMode;
  readonly defaultTier: HardwareTierId;
  readonly watchdogSilentMs: number;
  readonly autoPurgeIdleMs: number;
  readonly belowNormalPriority: boolean;
  readonly staticColdStartOnly?: boolean;
  readonly githubMirrorPrefix?: string;
  readonly systemProxyDetected?: boolean;
  readonly proxyUrl: string;
  readonly cloudTrainerBaseUrl: string;
  readonly secretsConfigured: ComfyScratchSecretsConfigured;
  readonly hostCapabilities: HostCapabilities;
}

export interface ComfyScratchSettingsPatchRequest {
  readonly comfyBaseUrl?: string;
  readonly allowRemoteComfyBaseUrl?: boolean;
  readonly defaultGateMode?: ExecutionGateMode;
  readonly defaultTier?: HardwareTierId;
  readonly watchdogSilentMs?: number;
  readonly autoPurgeIdleMs?: number;
  readonly belowNormalPriority?: boolean;
  readonly staticColdStartOnly?: boolean;
  readonly githubMirrorPrefix?: string;
  readonly proxyUrl?: string;
  readonly cloudTrainerBaseUrl?: string;
  readonly secrets?: Partial<Record<ComfyScratchSecretKey, string>>;
  readonly clearSecrets?: readonly ComfyScratchSecretKey[];
}

export interface SettingsUpdatedEventPayload {
  readonly settings: ComfyScratchPublicSettings;
}

/** 模型架构域：严格隔离 Krea 2 自然语言流与 Illustrious (SDXL) Danbooru 标签流 */
export type ModelArch = 'krea2' | 'illustrious' | 'flux' | 'universal';

/**
 * 按 ComfyUI 模块统一的七大积木分类与槽口值类型：
 * 特别是 VAE 模块不论 Loader / Encode / DecodeTiled 均统一归属 'vae' 模块与 'VAE_UNIFIED' 翡翠绿六角槽口。
 */
export type BlockModuleCategory =
  | 'preset_hat'   // 橙色：总控帽积木、硬件安全档位、快捷风格宏
  | 'model'        // 皇家蓝：Checkpoint / UNet+CLIP 底座加载
  | 'lora'         // 紫罗兰：LoRA 风格微调链
  | 'conditioning' // 琥珀金：正/负向提示词（自然语言 / Danbooru 标签胶囊）
  | 'sampler'      // 洋红：潜空间尺寸与单遍 KSampler
  | 'vae'          // 翡翠绿：统一 VAE 模块（VAELoader / VAEEncode / VAEDecodeTiled 512/64）
  | 'image_io';    // 青蓝：参考图输入、遮罩、后期纯像素放大（无第二 KSampler）、保存输出

export type UnifiedSlotType =
  | 'MODEL_PIPE'        // ◆ 菱形槽：承载底座模型流（携带 ModelArch 标签）
  | 'LORA_CHAIN'        // ◈ 六角胶囊槽：LoRA 串联修饰链（校验底座 ModelArch）
  | 'CONDITIONING_TEXT' // ● 圆形槽：已编码正/负条件向量
  | 'LATENT_TENSOR'     // ▣ 圆角方槽：潜空间张量
  | 'VAE_UNIFIED'       // ⬡ 翡翠绿统一六角槽：VAE 实例与编解码通道统一接口
  | 'IMAGE_PIXELS'      // ▲ 青蓝梯形槽：RGB 像素图像
  | 'MASK_ALPHA';       // ◐ 半圆遮罩槽：局部重绘遮罩（携带 maskAreaRatio 元数据）

/** RX 9070 XT 16G 三档实测安全预设 */
export type HardwareTierId = 'safe_720p' | 'balanced_864p' | 'high_1080p';

/** 内置官方快捷预设 ID */
export type QuickStylePresetId =
  | 'break_dimension_cinema_lighting' // 打破次元壁·电影实拍光影（Krea 2 Turbo）
  | 'delicate_brush_anime_wallpaper'  // 细腻笔触·二次元壁纸（Illustrious SDXL）
  | 'style_wash_low_denoise'          // 布局图→低重绘洗画风 / 去香蕉味（Img2Img 单遍低重绘）
  | 'minimax_h3_anime_slider_high'    // MiniMax H3 动漫滑块 · 高显存单采（>=16GB, 0.4MP 起）
  | 'minimax_h3_anime_slider_low';    // MiniMax H3 动漫滑块 · 低显存双采（<16GB, 0.6MP 起）

/** 顶栏运行审批模式：下载线上 LoRA 与启动炼丹始终强制人工确认，不受 auto_run 豁免 */
export type ExecutionGateMode = 'auto_run' | 'review_first';

/** 单个槽口连接点定义 */
export interface BlockPortSpec {
  readonly portId: string;
  readonly labelZh: string;
  readonly direction: 'input' | 'output';
  readonly slotType: UnifiedSlotType;
  readonly acceptedArch: readonly ModelArch[];
  readonly required: boolean;
}

export type BlockParamValue = string | number | boolean | readonly string[];

export type BlockKind =
  | 'macro_custom_group'
  | 'model_flux_loader'
  | 'reference_character_lock'
  | 'regional_multi_subject'
  | 'image_instruction_edit'
  | 'video_motion_i2v'
  | 'hat_workflow_entry'          // 橙色帽积木：选择运行模式 + 硬件安全档位（高/中/保底）
  | 'macro_quick_preset'          // 橙色快捷预设宏（一键展开或内联承载两大预设）
  | 'model_krea2_loader'          // 皇家蓝：Krea 2 Turbo 三件套（UNet FP8 + Qwen3VL 4B FP8 + Qwen VAE）
  | 'model_illustrious_loader'    // 皇家蓝：Illustrious SDXL Checkpoint 加载器
  | 'lora_stack_item'             // 紫罗兰：单个 LoRA 挂载块（含触发词自动注入开关与权重）
  | 'prompt_positive'             // 琥珀金：正向提示词（依底座自动切换自然语言段 vs Danbooru 标签）
  | 'prompt_negative'             // 琥珀金：负向提示词（Krea 2 cfg=1.0 时静态提示负向词不参与引导）
  | 'latent_canvas_size'          // 洋红：画幅比例与分辨率（受硬件档位约束）
  | 'sampler_single_pass'         // 洋红：主 KSampler（保底/中档锁死单遍）
  | 'sampler_second_pass_expert'  // 洋红（专家块，默认折叠）：第二遍精细采样（触发标黄降速/死锁告警）
  | 'vae_unified_codec'           // 翡翠绿：统一 VAE 编解码积木（DecodeTiled 硬锁 tile=512, overlap=64）
  | 'image_load_inpaint_mask'     // 青蓝：参考图与重绘遮罩输入（计算 maskAreaRatio）
  | 'image_load_img2img'          // 青蓝：图生图参考底图与重绘幅度 denoise（免插件官方内核）
  | 'controlnet_guidance'         // 琥珀金：ControlNet 精准构图锁定（内置免插件 Canny + 可选 Aux 骨骼/景深）
  | 'detailer_face_refine'        // 青蓝：面部与焦点安全精修（零采样超分锐化 / 高档原生 512 局部重绘 / Impact-Pack）
  | 'image_pixel_upscale'         // 青蓝：纯像素/ESRGAN 后期放大（零 KSampler，保底档黄金搭档）
  | 'image_output_stage';         // 青蓝：保存至 ComfyUI-Shared/output 并推送预览舞台

export type ControlNetPreprocessorMode =
  | 'none'
  | 'canny_native'
  | 'openpose_dw'
  | 'depth_anything_v2'
  | 'lineart_anime';

export type FaceDetailerEngineMode =
  | 'zero_sampler_enhance'
  | 'native_crop_512'
  | 'impact_pack_yolo';

export type FaceDetailerFocusPreset =
  | 'portrait_upper_center'
  | 'center_square'
  | 'custom_box';

/** 类 Scratch 积木实例节点（支持纵向凸榫堆叠 Stack 与嵌入式参数槽 Reporter） */
export interface ScratchBlockNode {
  readonly id: string;
  readonly kind: BlockKind;
  readonly category: BlockModuleCategory;
  readonly arch: ModelArch;
  readonly collapsed?: boolean;
  readonly disabled?: boolean;
  /** 字面量参数（如 prompt 文本、seed、tier、loraWeight、upscaleFactor 等） */
  readonly params: Readonly<Record<string, BlockParamValue>>;
  /** 嵌入到本积木槽口内的子积木 ID 映射（portId -> childBlockId） */
  readonly inputs: Readonly<Record<string, string | undefined>>;
  /** 纵向凸榫下一块积木 ID */
  readonly nextId?: string;
}

/** 完整积木画布工作区文档（支持 JSON 导入/导出、撤销栈与 Agent Tool 原子 Patch） */
export interface MacroKnobSpec {
  knobId: string; labelZh: string; targetInnerBlockId: string; paramKey: string;
  valueType: 'number' | 'string' | 'boolean'; defaultValue: string | number | boolean;
  min?: number; max?: number; step?: number;
}
export interface CustomMacroRecord {
  macroId: string; labelZh: string; summaryZh: string; arch: ModelArch;
  innerBlocks: readonly ScratchBlockNode[]; exposedKnobs: readonly MacroKnobSpec[];
  createdAt: string; updatedAt: string;
}

export interface ScratchWorkspaceAst {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly title: string;
  readonly gateMode: ExecutionGateMode;
  readonly rootHatId: string;
  readonly blocks: Readonly<Record<string, ScratchBlockNode>>;
  /** 游离未吸附的草稿积木根 ID 列表（不参与编译） */
  readonly detachedRootIds: readonly string[];
  readonly updatedAt: string;
}

/** 编译器静态诊断分级：`BLOCK` 直接拦截禁止提交 ComfyUI，`WARN` 标黄警示但允许运行 */
export type DiagnosticSeverity = 'BLOCK' | 'WARN' | 'INFO';

export type GuardrailRuleCode =
  | 'E_MACRO_EXPANSION_UNSAFE'
  | 'E_RX9070_VIDEO_TEMPORAL_TILE_UNSAFE'
  | 'E_VIDEO_TIER_FRAME_RES_EXCEEDED'
  | 'E_VIDEO_SECOND_SAMPLER_FORBIDDEN'
  | 'W_VIDEO_HIGH_VRAM_PAGEFILE'
  | 'W_QWEN_EDIT_MODEL'
  | 'E_ARCH_INSTRUCTION_EDIT_UNSUPPORTED'
  | 'E_RX9070_VAE_TILE_UNSAFE'          // [BLOCK] 红线 1：VAEDecodeTiled tile_size != 512 或 overlap != 64
  | 'E_RX9070_IMPLICIT_SECOND_SAMPLER'  // [BLOCK] 红线 2a：保底档/中档出现第二个 KSampler
  | 'W_RX9070_SECOND_KSAMPLER_SLOW'     // [WARN]  红线 2b：高档手动挂载第二 KSampler（25~32 s/it + 偶发死锁风险）
  | 'E_KREA2_CFG_LARGE_MASK_DEADLOCK'   // [BLOCK] 红线 3a：Krea 2 Turbo cfg > 1.0 且大遮罩局部重绘
  | 'E_KREA2_CFG_LOCKED'                // [BLOCK] 红线 3b：Krea 2 Turbo 未显式解锁却传入 cfg != 1.0
  | 'W_KREA2_CFG_SPEED_HALVED'          // [WARN]  Krea 2 纯文生图手动超驰 cfg > 1.0（速度减半告警）
  | 'E_ARCH_SLOT_MISMATCH'              // [BLOCK] Krea 2 与 Illustrious 模型/LoRA/VAE 跨架构混插
  | 'E_SLOT_TYPE_MISMATCH'              // [BLOCK] 槽口几何类型不匹配（如非 VAE 接入翡翠绿六角槽）
  | 'E_INPAINT_INPUT_UNFROZEN'          // [BLOCK] R1-07：局部重绘遮罩或独立参考图未完成安全隔离快照固化，禁止回退原路径
  | 'E_LORA_ARTIFACT_SUPERSEDED'        // [BLOCK] R1-17：验收画布绑定的 LoRA 权重文件摘要已被替换失效，禁止错挂提交
  | 'E_WATCHDOG_SAME_SEED_FORBIDDEN'    // [BLOCK] R1-09 / T016：Seed 已被 Watchdog 标记为静默死锁禁用种子，严禁重排
  | 'E_GGUF_SECURITY_INVALID'           // [BLOCK] T013 / T016：GGUF 量化模型魔数/路径/实体核验未通过
  | 'W_KREA2_NEGATIVE_IGNORED';         // [INFO]  Krea 2 cfg=1.0 下负向提示词不生效提示

export interface CompileDiagnostic {
  readonly code: GuardrailRuleCode;
  readonly severity: DiagnosticSeverity;
  readonly blockId?: string;
  readonly messageZh: string;
  readonly remediationZh: string;
}

export interface ComfyNodeSpec {
  readonly class_type: string;
  readonly inputs: Record<string, unknown>;
}

export type ComfyPromptGraph = Record<string, ComfyNodeSpec>;

export interface MeasuredInpaintMaskInfo {
  readonly sourcePath: string;
  readonly fingerprint: string;
  readonly maskAreaKnown: boolean;
  readonly maskAreaRatio?: number;
  readonly reasonZh?: string;
  /** R1-07: Immutable SHA-256 content-addressed snapshot path relative to isolated `--input-directory` (e.g. `_frozen_masks/<sha256>.png`). */
  readonly frozenRelPath?: string;
  /** Optional immutable snapshot path for `imagePath` when `maskPath` is supplied separately. */
  readonly frozenImageRelPath?: string;
  /** Absolute path to the isolated read-only frozen mask snapshot on host disk. */
  readonly frozenMaskAbsPath?: string;
  /** Absolute path to the isolated read-only frozen reference image snapshot on host disk. */
  readonly frozenImageAbsPath?: string;
  /** R2-15: SHA-256 fingerprint of the separate frozen reference image snapshot (e.g. `sha256:...`). */
  readonly imageFingerprint?: string;
}

export interface MeasuredInputImageInfo {
  readonly sourcePath: string;
  readonly fingerprint: string;
  readonly valid: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly mime?: string;
  readonly frozenRelPath?: string;
  readonly frozenAbsPath?: string;
  readonly reasonZh?: string;
}

export type LearningTier = 'beginner_colloquial' | 'advanced_bilingual' | 'pro_compact';

export interface CompileOutput {
  readonly nodeToBlockId?: Readonly<Record<string, string>>;
  readonly blockToNodeTypes?: Readonly<Record<string, readonly string[]>>;
  readonly ok: boolean;
  readonly arch: ModelArch;
  readonly tier: HardwareTierId;
  readonly seed: number;
  readonly diagnostics: readonly CompileDiagnostic[];
  /** 仅当 ok === true（零 BLOCK 诊断）时生成可提交给 ComfyUI POST /prompt 的节点图 */
  readonly comfyPrompt?: ComfyPromptGraph;
  readonly summaryZh: string;
}

/* -------------------------------------------------------------------------- */
/* Hardware, Simulator, Queue, Watchdog, LoRA, Trainer & SSE Shared Contracts */
/* -------------------------------------------------------------------------- */

export interface ArchSamplingDefaults {
  readonly width: number;
  readonly height: number;
  readonly steps: number;
  readonly cfg: number;
  readonly samplerName: string;
  readonly scheduler: string;
  readonly vaeTileSize: 512;
  readonly vaeTileOverlap: 64;
  readonly defaultPixelUpscale: boolean;
  readonly defaultPixelUpscaleFactor: number;
}

export interface HardwareTierSpec {
  readonly id: HardwareTierId;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly badgeZh: string;
  readonly singlePassEnforced: boolean;
  readonly allowExpertSecondSamplerWithWarn: boolean;
  readonly estimatedHintZh: string;
  readonly krea2: ArchSamplingDefaults;
  readonly illustrious: ArchSamplingDefaults;
}

export type SimulatorMode = 'disabled' | 'rx9070xt_twin';

export type HardwareBackendProfile = 'rocm_rx9070xt' | 'cuda_nvidia';

export type HardwareProfileSetting = HardwareBackendProfile | 'auto';

export type ComfyDistroKind =
  | 'akibanzu_launcher'
  | 'portable_embeded'
  | 'comfy_desktop'
  | 'stability_matrix'
  | 'dsh_managed_venv'
  | 'custom_venv'
  | 'simulator_twin'
  | 'unconfigured';

export type BackendOwnershipMode =
  | 'simulator_twin'
  | 'external_attached'
  | 'managed_child'
  | 'cold_unstarted';

export type BackendProcessState =
  | 'cold_stopped'
  | 'starting'
  | 'ready_idle'
  | 'executing'
  | 'deadlocked'
  | 'restarting'
  | 'error';

export type JobStatus =
  | 'queued'
  | 'idle_queued'
  | 'submitting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'deadlocked_terminated';

export interface QueueJobRecord {
  readonly executingNodeId?: string | null;
  readonly executingClassType?: string | null;
  readonly jobId: string;
  readonly promptId?: string;
  readonly workspaceId: string;
  readonly arch: ModelArch;
  readonly tier: HardwareTierId;
  readonly seed: number;
  readonly status: JobStatus;
  readonly progressStep: number;
  readonly totalSteps: number;
  readonly secPerIter?: number;
  readonly previewDataUrl?: string;
  readonly outputImageUrls: readonly string[];
  /** T015: Optional persisted/input reference image URL for one-click Before/After split compare. */
  readonly beforeReferenceImageUrl?: string;
  readonly deadlockNodeId?: string;
  readonly retryForbiddenSameSeed: boolean;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly errorMessage?: string;
}

export interface DeadlockRecoveryOffer {
  readonly jobId: string;
  readonly forbiddenSeed: number;
  readonly suggestedSeed: number;
  readonly previousTier: HardwareTierId;
  readonly downgradedTier: HardwareTierId;
  readonly reasonZh: string;
  readonly recoveredInMs: number;
}

export type LoraSourceId = 'modelscope' | 'liblib' | 'civitai' | 'huggingface';

export type LoraSourceRegion = 'domestic' | 'overseas';

export interface LoraSourceProbeDetail {
  readonly source: LoraSourceId;
  readonly region: LoraSourceRegion;
  readonly reachable: boolean;
  readonly latencyMs: number;
  readonly viaProxy: boolean;
  readonly statusCode?: number;
  readonly error?: string;
}

export type LoraCandidateDownloadState =
  | 'pending_confirmation'
  | 'downloading'
  | 'verifying'
  | 'installed'
  | 'failed';

export interface LoraCandidateCard {
  readonly candidateId: string;
  readonly title: string;
  readonly source: LoraSourceId;
  readonly arch: ModelArch;
  readonly coverUrl: string;
  readonly triggerWords: readonly string[];
  readonly sizeBytes: number;
  readonly fileExtension: '.safetensors';
  readonly downloadUrl: string;
  readonly sha256?: string;
  readonly confirmationRequired: true;
  readonly filename?: string;
  readonly baseModelLabel?: string;
  readonly incompatibleBase?: boolean;
  readonly incompatibleReasonZh?: string;
  readonly author?: string;
  readonly homepageUrl?: string;
  readonly descriptionZh?: string;
  readonly confirmationToken?: string;
  readonly ticketExpiresAt?: string;
  readonly downloadState?: LoraCandidateDownloadState;
  readonly installedRelPath?: string;
  readonly installedBlockId?: string;
  readonly downloadErrorZh?: string;
}

export interface ProxyProbeStatus {
  readonly probedAt: string;
  readonly domesticReachable: boolean;
  readonly overseasReachable: boolean;
  readonly requiresProxyNotice: boolean;
  readonly domesticOnlyFallbackAvailable: boolean;
  readonly noticeZh?: string;
  readonly timeoutMs?: number;
  readonly proxyConfigured?: boolean;
  readonly sources?: readonly LoraSourceProbeDetail[];
}

export interface LoraSearchSourceError {
  readonly source: LoraSourceId;
  readonly message: string;
}

export type LoraRemoteSearchStatus = 'OK' | 'NO_MATCH' | 'UNREACHABLE' | 'PARTIAL_ERROR';

export interface LoraLocalScanStats {
  readonly sharedDir: string;
  readonly lorasDir: string;
  readonly directoryExists: boolean;
  readonly lorasDirExists: boolean;
  readonly totalSafetensorsFiles: number;
  readonly matchedCount: number;
}

export interface LoraSearchResultPayload {
  readonly query: string;
  readonly arch: ModelArch;
  readonly domesticOnly: boolean;
  readonly searchedSources: readonly LoraSourceId[];
  readonly localMatches: readonly string[];
  readonly candidates: readonly LoraCandidateCard[];
  readonly proxyProbe: ProxyProbeStatus;
  readonly sourceErrors: readonly LoraSearchSourceError[];
  readonly searchedAt: string;
  readonly origin?: 'ui' | 'agent_tool';
  readonly remoteStatus?: LoraRemoteSearchStatus;
  readonly backendMode?: 'rx9070xt_twin' | 'real_comfyui';
  readonly localScan?: LoraLocalScanStats;
}

export interface LoraDownloadProgressPayload {
  readonly downloadId: string;
  readonly candidateId: string;
  readonly title: string;
  readonly source: LoraSourceId;
  readonly arch: ModelArch;
  readonly status: 'downloading' | 'verifying' | 'completed' | 'failed';
  readonly receivedBytes: number;
  readonly totalBytes: number;
  readonly relativeLoraPath?: string;
  readonly mountedBlockId?: string;
  readonly errorZh?: string;
}

export interface LoraDownloadResultPayload {
  readonly ok: true;
  readonly downloadId: string;
  readonly candidateId: string;
  readonly relativeLoraPath: string;
  readonly absolutePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly mountedToCanvas: boolean;
  readonly mountedBlockId?: string;
  readonly mountRejectedReasonZh?: string;
  readonly localLoras: readonly string[];
  readonly workspace?: ScratchWorkspaceAst;
  readonly compiled?: CompileOutput;
}

export type TrainingTargetMode = 'cloud_ai_toolkit' | 'local_rocm_reserved';

export type TrainingCloudProviderId = 'runpod' | 'autodl' | 'modal' | 'custom_worker';

export type TrainingDatasetSourceKind =
  | 'local_drop'
  | 'local_folder'
  | 'ai_web_ref'
  | 'local_synth_multiview';

export type TrainingCaptionStyle = 'natural_language' | 'danbooru_tags';

export type TrainingJobStatus =
  | 'draft_curation'
  | 'grid_confirmed'
  | 'awaiting_manual_approval'
  | 'uploading_dataset'
  | 'training_running'
  | 'cancelling'
  | 'downloading_artifact'
  | 'verifying_safetensors'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface TrainingDatasetImage {
  readonly imageId: string;
  readonly filename: string;
  readonly source: TrainingDatasetSourceKind;
  readonly sourceLabelZh: string;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
  readonly aspectLabel: string;
  readonly cropPreviewHintZh: string;
  readonly included: boolean;
  readonly caption: string;
  readonly captionVerified: boolean;
  readonly qualityScore: number;
  readonly qualityWarningZh?: string;
  readonly previewUrl: string;
}

export interface TrainingCloudCostEstimate {
  readonly providerId?: TrainingCloudProviderId;
  readonly providerName: string;
  readonly gpuSpec?: string;
  readonly currency: string;
  readonly unitPricePerHour: number;
  readonly computeAmount?: number;
  readonly storageTransferAmount?: number;
  readonly estimatedAmount: number;
  readonly billingNoteZh?: string;
}

export interface TrainingLocalRiskPrecheck {
  readonly gpuName?: string;
  readonly vramTotalBytes: number;
  readonly pagefileTotalBytes: number;
  readonly baseModelFootprintBytes?: number;
  readonly estimatedPeakVramBytes?: number;
  readonly estimatedPagefilePressureBytes?: number;
  readonly riskLevel?: 'critical' | 'elevated';
  readonly highOomRisk: boolean;
  readonly recommendationZh?: string;
  readonly warningZh: string;
}

export interface TrainingApprovalTicket {
  readonly ticketId: string;
  readonly sessionId?: string;
  readonly triggerWord?: string;
  readonly loraSlug?: string;
  readonly targetMode: TrainingTargetMode;
  readonly cloudProviderId?: TrainingCloudProviderId;
  readonly customWorkerUrl?: string;
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly approvedImageCount: number;
  readonly steps: number;
  readonly loraRank: number;
  readonly learningRate?: number;
  readonly resolutionBuckets?: readonly number[];
  readonly estimatedMinutes: number;
  readonly cloudCostEstimate: TrainingCloudCostEstimate;
  readonly localRiskPrecheck: TrainingLocalRiskPrecheck;
  readonly requiresManualApproval: true;
  /** Enforced server-side: auto_run NEVER exempts training launch. */
  readonly autoRunExemptBlocked?: true;
  readonly gridConfirmed?: boolean;
  readonly datasetTargetRange?: readonly [number, number];
  /** Cryptographic UI-only single-session approval token (stripped from Agent Tool returns). */
  readonly confirmationToken?: string;
  readonly issuedAt?: string;
  readonly expiresAt?: string;
}

export interface TrainingArtifactRecord {
  readonly filename: string;
  readonly relativeLoraPath: string;
  readonly absolutePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly verifiedHeader: true;
  readonly installedAt: string;
  readonly triggerWord: string;
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly verificationCanvasBuilt?: boolean;
  /** R1-17: True when a later training session overwrote the same disk path with a different artifact SHA-256. */
  readonly superseded?: boolean;
  readonly supersededBySessionId?: string;
  readonly supersededAt?: string;
}

export interface TrainingSessionSnapshot {
  readonly sessionId: string;
  readonly title: string;
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly captionStyle: TrainingCaptionStyle;
  readonly triggerWord: string;
  readonly loraSlug: string;
  readonly targetMode: TrainingTargetMode;
  readonly cloudProviderId: TrainingCloudProviderId;
  readonly customWorkerUrl: string;
  readonly steps: number;
  readonly loraRank: number;
  readonly learningRate: number;
  readonly status: TrainingJobStatus;
  readonly images: readonly TrainingDatasetImage[];
  readonly includedCount: number;
  readonly recommendedMinImages: number;
  readonly recommendedMaxImages: number;
  readonly gridConfirmed: boolean;
  readonly gridConfirmedAt: string | null;
  readonly aiToolkitYaml: string;
  readonly ticket: TrainingApprovalTicket;
  readonly remoteJobId: string | null;
  readonly progressStep: number;
  readonly totalSteps: number;
  readonly currentLoss: number | null;
  readonly etaSeconds: number | null;
  readonly logTail: readonly string[];
  readonly artifact: TrainingArtifactRecord | null;
  readonly errorZh: string | null;
  readonly origin: 'ui' | 'agent_tool';
  readonly updatedAt: string;
}

export interface TrainingVerifyCanvasResultPayload {
  readonly ok: true;
  readonly sessionId: string;
  readonly relativeLoraPath: string;
  readonly triggerWord: string;
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly mountedBlockId: string;
  readonly promptBlockId: string;
  readonly workspace: ScratchWorkspaceAst;
  readonly compiled: CompileOutput;
  readonly summaryZh: string;
}

export interface ComfySystemDeviceStats {
  readonly name: string;
  readonly type: string;
  readonly index: number;
  readonly vram_total: number;
  readonly vram_free: number;
  readonly torch_vram_total: number;
  readonly torch_vram_free: number;
}

export interface ComfySystemStatsPayload {
  readonly system: {
    readonly os: string;
    readonly ram_total: number;
    readonly ram_free: number;
    readonly pagefile_total?: number;
    readonly pagefile_free?: number;
    readonly comfyui_version: string;
    readonly python_version: string;
    readonly pytorch_version: string;
    readonly embedded_python: boolean;
    readonly argv: readonly string[];
  };
  readonly devices: readonly ComfySystemDeviceStats[];
}

export interface EnvSnapshotManifest {
  readonly schemaVersion: 1;
  readonly capturedAt: string;
  readonly comfyuiVersion: string;
  readonly pythonVersion: string;
  readonly pytorchVersion: string;
  readonly launchArgs: readonly string[];
  readonly gpuDeviceName: string;
  readonly vramTotalBytes: number;
  readonly ramTotalBytes: number;
  readonly pagefileTotalBytes: number;
  readonly comfyRoot: string;
  readonly sharedRoot: string;
  readonly unetModels: readonly string[];
  readonly clipModels: readonly string[];
  readonly vaeModels: readonly string[];
  readonly checkpoints: readonly string[];
  readonly loras: readonly string[];
  readonly upscaleModels: readonly string[];
  readonly controlnetModels?: readonly string[];
  readonly customNodes?: readonly string[];
  /** T014: Optional hardware architecture family for generation-aware simulation & telemetry. */
  readonly archFamily?: GpuArchitectureFamily;
  /** T014: Optional relative compute throughput index (0.25~3.2, baseline 1.0 = 8G Ada). */
  readonly computeThroughputIndex?: number;
}

export interface CustomStylePresetRecord {
  readonly presetId: string;
  readonly labelZh: string;
  readonly summaryZh: string;
  readonly arch: Exclude<ModelArch, 'universal'>;
  readonly defaultTier: HardwareTierId;
  readonly loraNames: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly workspace: ScratchWorkspaceAst;
}

export type SseEventType =
  | 'snapshot'
  | 'workspace_updated'
  | 'presets_updated'
  | 'job_progress'
  | 'preview_frame'
  | 'watchdog_deadlock'
  | 'vram_purged'
  | 'lora_candidates'
  | 'lora_download_progress'
  | 'training_status'
  | 'bootstrap_progress'
  | 'custom_nodes_progress'
  | 'env_updated'
  | 'workflow_inspected'
  | 'sketch_state'
  | 'macros_updated'
  | 'storyboard_updated'
  | 'gallery_updated'
  | 'sweep_updated'
  | 'settings_updated';

export interface SseEventEnvelope<TPayload = unknown> {
  readonly seq: number;
  readonly type: SseEventType;
  readonly timestamp: string;
  readonly payload: TPayload;
}

export type CloudProvider = 'autodl_linux' | 'colab_free_15g' | 'colab_drive_pro';
export interface RemoteCompute {
  connected:boolean; provider:CloudProvider|'local_ssh_tunnel'|'lan_or_https';
  baseUrlRedacted:string; gpuName:string; backend:'cuda'|'rocm'|'unknown';
  vramTotalBytes:number; vramFreeBytes:number; hasAuthToken:boolean;
}
export interface HealthSnapshotPayload {
  readonly remoteCompute?: RemoteCompute;
  readonly pendingRemoteConnection?: {origin:string};
  readonly ok: true;
  readonly plugin: 'dsh-plugin-comfy-scratch';
  readonly version: string;
  readonly simulatorMode: SimulatorMode;
  readonly configuredHardwareProfile?: HardwareProfileSetting;
  readonly hardwareProfile?: HardwareBackendProfile;
  readonly ownershipMode?: BackendOwnershipMode;
  readonly distroKind?: ComfyDistroKind;
  readonly distroLabelZh?: string;
  readonly hasExistingLocalDistro?: boolean;
  readonly canBootstrapLocalGpu?: boolean;
  readonly gpuLabel?: string;
  readonly backendState: BackendProcessState;
  readonly defaultGateMode: ExecutionGateMode;
  readonly defaultTier: HardwareTierId;
  readonly activeWorkspaceId: string;
  readonly queueDepth: number;
  readonly idleQueueDepth: number;
  readonly hostCapabilities?: HostCapabilities;
}

export type ComfyAgentToolName =
  | 'comfy_workspace_get'
  | 'comfy_workspace_patch'
  | 'comfy_preset_manage'
  | 'comfy_generate_submit'
  | 'comfy_queue_control'
  | 'comfy_lora_search'
  | 'comfy_train_prepare'
  | 'comfy_env_setup'
  | 'comfy_workflow_import'
  | 'comfy_gallery_manage'
  | 'comfy_batch_sweep'
  | 'comfy_storyboard_manage';

export type StagePopoutChannelMode = 'same_origin' | 'browser_auth' | 'native_float_only';

export interface StagePopoutInfoPayload {
  readonly ok: true;
  readonly mode: StagePopoutChannelMode;
  readonly browserAccessEnabled: boolean;
  readonly relativeStagePath: string;
  readonly stageUrl?: string;
  readonly authEntryUrl?: string;
  readonly hintZh: string;
}

export type DetectedGpuVendor = 'nvidia' | 'amd' | 'intel_or_igpu' | 'unknown';

export type GpuArchitectureFamily =
  | 'nvidia_blackwell'
  | 'nvidia_ada'
  | 'nvidia_ampere'
  | 'nvidia_turing'
  | 'amd_rdna4'
  | 'amd_rdna3'
  | 'amd_rdna2'
  | 'intel_arc_xpu'
  | 'igpu_shared';

export interface DetectedGpuHardwareInfo {
  readonly vendor: DetectedGpuVendor;
  readonly modelName: string;
  readonly vramTotalBytes: number;
  readonly computeCapability?: string;
  readonly archFamily?: GpuArchitectureFamily;
  readonly supportsNativeFp8?: boolean;
  readonly pagefileTotalBytes?: number;
  readonly computeThroughputIndex?: number;
  readonly isBlackwellSm120: boolean;
  readonly isRdna3Or4: boolean;
  readonly recommendedProfile: HardwareBackendProfile;
  readonly recommendedKreaVariant: 'nvfp4' | 'fp8_scaled' | 'warn_low_vram';
  readonly canBootstrapLocal: boolean;
  readonly limitationReasonZh?: string;
}

export interface DiskVolumeSpaceInfo {
  readonly mountPath: string;
  readonly defaultInstallRoot: string;
  readonly freeBytes: number;
  readonly totalBytes: number;
  readonly isSystemDrive: boolean;
  readonly recommended: boolean;
}

export interface DiscoveredDistroCandidate {
  readonly candidateId: string;
  readonly distroKind: Exclude<ComfyDistroKind, 'simulator_twin' | 'unconfigured'>;
  readonly labelZh: string;
  readonly rootDir: string;
  readonly comfyCodeDir: string;
  readonly pythonExecPath: string;
  readonly pythonExists: boolean;
  readonly primaryAssetRoot: string;
  readonly inPlaceAssetMode: boolean;
  readonly extraModelConfigPath: string | null;
  readonly extraModelRootsCount: number;
  readonly detectedTorchBackend: 'cuda' | 'rocm' | 'cpu_or_unknown';
  readonly detectedTorchVersion: string | null;
  readonly recommendedHardwareProfile: HardwareBackendProfile;
  readonly modelSummaryCount: number;
  readonly coldStartTrusted?: boolean;
  readonly coldStartTrustAnchor?:
    | 'host_trust_record'
    | 'host_static_config'
    | 'os_registered_distro'
    | 'untrusted_portable';
  readonly coldStartNoticeZh?: string;
}

export interface OperatorEnrollmentTicket {
  readonly ticketId: string;
  readonly installRootDir: string;
  readonly comfyCodeDir: string;
  readonly mainPyPath: string;
  readonly pythonExecPath: string | null;
  readonly comfySharedDir: string | null;
  readonly customNodeDirs: readonly string[];
  readonly customNodeFiles: readonly string[];
  readonly riskWarningsZh: readonly string[];
  readonly expiresAt: string;
}

export interface EnvironmentDiagnosticReport {
  readonly checkedAt: string;
  readonly simulatorMode: SimulatorMode;
  readonly configuredHardwareProfile: HardwareProfileSetting;
  readonly effectiveHardwareProfile: HardwareBackendProfile;
  readonly ownershipMode: BackendOwnershipMode;
  readonly backendState: BackendProcessState;
  readonly distroKind: ComfyDistroKind;
  readonly distroLabelZh: string;
  readonly gpuLabel: string;
  readonly detectedGpu: DetectedGpuHardwareInfo;
  /** Physical host GPU detected prior to twin sandbox profile override (for `mirror_host_gpu` UI card). */
  readonly hostPhysicalGpu?: DetectedGpuHardwareInfo;
  readonly diskVolumes: readonly DiskVolumeSpaceInfo[];
  readonly dshBundledPythonPath: string | null;
  readonly dshBundledPythonReady: boolean;
  readonly comfyBaseUrl: string;
  readonly externalEndpointReachable: boolean;
  readonly comfyCodeDir: string;
  readonly mainPyExists: boolean;
  readonly pythonExecPath: string;
  readonly pythonExists: boolean;
  readonly primaryAssetRoot: string;
  readonly inPlaceAssetMode: boolean;
  readonly extraModelPathsFile: string | null;
  readonly mergedExtraRoots: readonly string[];
  readonly detectedTorchBackend: 'cuda' | 'rocm' | 'cpu_or_unknown';
  readonly detectedTorchVersion: string | null;
  readonly modelCounts: {
    readonly checkpoints: number;
    readonly unet: number;
    readonly clip: number;
    readonly vae: number;
    readonly loras: number;
    readonly upscaleModels: number;
    readonly controlnet?: number;
  };
  readonly installedModelFiles: {
    readonly checkpoints: readonly string[];
    readonly unetModels: readonly string[];
    readonly clipModels: readonly string[];
    readonly vaeModels: readonly string[];
    readonly loras: readonly string[];
    readonly upscaleModels: readonly string[];
    readonly controlnetModels?: readonly string[];
    readonly clipVisionModels?: readonly string[];
    readonly ipadapterModels?: readonly string[];
  };
  readonly krea2Ready: boolean;
  readonly illustriousReady: boolean;
  readonly discoveredDistrosCount: number;
  readonly activeTwinProfileId?: TwinGpuProfileId;
  readonly activeTwinProfileLabelZh?: string;
  readonly installedCustomNodes?: readonly InstalledCustomNodeStatus[];
  readonly warningsZh: readonly string[];
  readonly tipsZh: readonly string[];
}

export type BootstrapModelCategory =
  | 'anime_illustration'
  | 'photoreal_oriental'
  | 'fast_concept'
  | 'multimodal_llm'
  | 'controlnet_models'
  | 'essential_kit';

export type BootstrapModelPackId =
  | 'illustrious_xl_v20'
  | 'noobai_xl_v11'
  | 'animagine_xl_40'
  | 'juggernaut_xl_v11'
  | 'realvis_xl_v50'
  | 'helloworld_xl_70'
  | 'dreamshaper_xl_lightning'
  | 'krea2_turbo_nvfp4'
  | 'krea2_turbo_gguf_q4km'
  | 'krea2_turbo_fp8'
  | 'qwen_image_fp8'
  | 'controlnet_union_sdxl_promax'
  | 'controlnet_union_krea_flux_fp8'
  | 'qwen_image_edit_fp8'
  | 'qwen_image_edit_gguf_q4km'
  | 'ipadapter_plus_sdxl_kit'
  | 'controlnet_union_flux1_pro2'
  | 'wan21_flf2v_720p_14b_fp8'
  | 'wan22_ti2v_5b_fp16'
  | 'essential_upscale_vae_kit';

export type CuratedModelArtifactSubfolder = ModelSubfolderKind;
export type ModelSubfolderKind =
  | 'ipadapter'
  | 'clip_vision'
  | 'checkpoints'
  | 'unet'
  | 'clip'
  | 'vae'
  | 'controlnet'
  | 'upscale_models';

export interface CuratedModelArtifactFile {
  readonly artifactKey: string;
  readonly subfolder: ModelSubfolderKind;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly sha256?: string;
  readonly architecture?: string;
  readonly quantization?: string;
  readonly modelscopeUrl?: string;
  readonly domesticUrl: string;
  readonly fallbackUrl: string;
  readonly sharedAcrossPacks?: boolean;
}

export interface CuratedModelPackSpec {
  readonly packId: BootstrapModelPackId;
  readonly category: BootstrapModelCategory;
  readonly titleZh: string;
  readonly subtitleZh: string;
  readonly styleTagsZh: readonly string[];
  readonly arch: ModelArch;
  readonly minVramGbRecommended: number;
  readonly requiresBlackwellNvfp4?: boolean;
  readonly requiresCustomNodeId?: CuratedCustomNodeId;
  /** R2-12: Tracks whether upstream weights/architecture/quantization/SHA-256 have been verified. */
  readonly sourceVerificationStatus?: 'verified' | 'unverified_paused';
  /** R2-12: When true, entry is paused from all automatic GPU recommendations until upstream is confirmed. */
  readonly recommendationPaused?: boolean;
  readonly files: readonly CuratedModelArtifactFile[];
  readonly nominalTotalBytes: number;
  readonly canvasBinding?: {
    readonly arch: Exclude<ModelArch, 'universal'>;
    readonly ckptName?: string;
    readonly externalVaeName?: string;
    readonly unetName?: string;
    readonly weightDtype?: string;
    readonly clipName?: string;
    readonly vaeName?: string;
    readonly recommendedSteps?: number;
    readonly recommendedCfg?: number;
    readonly samplePromptZhOrTags: string;
    readonly sampleTags?: readonly string[];
  };
}

export type PackGpuFitBadgeKind =
  | 'recommended_best'
  | 'smooth_fit'
  | 'blackwell_exclusive'
  | 'swap_warning';

export interface HydratedModelPackCard extends CuratedModelPackSpec {
  readonly missingFiles: readonly CuratedModelArtifactFile[];
  readonly downloadRouteTier: 'domestic_direct' | 'cross_border_fallback';
  readonly installed: boolean;
  readonly partiallyInstalledCount: number;
  readonly missingBytesToDownload: number;
  readonly deduplicatedSharedBytesSaved: number;
  readonly fitBadgeKind: PackGpuFitBadgeKind;
  readonly fitBadgeZh: string;
  readonly defaultRecommended: boolean;
}

export type BootstrapJobMode = 'full_engine_and_models' | 'models_only';

export type BootstrapStageId =
  | 'preflight'
  | 'create_venv'
  | 'fetch_comfy'
  | 'install_torch_deps'
  | 'download_models'
  | 'smoke_verify';

export type BootstrapJobStatus =
  | 'idle'
  | 'awaiting_confirmation'
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface BootstrapMirrorStatus {
  readonly pypiSourceLabelZh: string;
  readonly pypiIndexUrl: string;
  readonly modelMirrorLabelZh: string;
  readonly domesticPreferred: boolean;
  readonly requiresProxyWarning: boolean;
  readonly noticeZh: string;
}

export interface BootstrapApprovalTicket {
  readonly localReleaseZipPath?: string;
  readonly planId: string;
  readonly mode: BootstrapJobMode;
  readonly targetRootDir: string;
  readonly comfyCodeDir: string;
  readonly primaryAssetRoot: string;
  readonly effectiveHardwareProfile: HardwareBackendProfile;
  readonly gpuModelName: string;
  readonly selectedPacks: readonly BootstrapModelPackId[];
  readonly deduplicatedFilesCount: number;
  readonly engineEstimatedBytes: number;
  readonly modelsDownloadBytes: number;
  readonly deduplicatedSavedBytes: number;
  readonly totalRequiredBytes: number;
  readonly safetyMarginBytes: number;
  readonly targetFreeBytes: number;
  readonly diskSpaceSufficient: boolean;
  readonly diskCheckSummaryZh: string;
  readonly mirrorStatus: BootstrapMirrorStatus;
  readonly confirmationRequired: true;
  readonly confirmationToken?: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface BootstrapStageProgress {
  readonly stageId: BootstrapStageId;
  readonly labelZh: string;
  readonly status: 'pending' | 'running' | 'completed' | 'skipped' | 'failed';
  readonly detailZh?: string;
}

export interface BootstrapJobSnapshot {
  readonly jobId: string;
  readonly mode: BootstrapJobMode;
  readonly status: BootstrapJobStatus;
  readonly targetRootDir: string;
  readonly effectiveHardwareProfile: HardwareBackendProfile;
  readonly selectedPacks: readonly BootstrapModelPackId[];
  readonly currentStage: BootstrapStageId | null;
  readonly overallPercent: number;
  readonly downloadedBytes: number;
  readonly totalDownloadBytes: number;
  readonly speedBytesPerSec: number;
  readonly activeFileLabel: string | null;
  readonly stages: readonly BootstrapStageProgress[];
  readonly logTail: readonly string[];
  readonly ticket: BootstrapApprovalTicket | null;
  readonly resumableCheckpointExists: boolean;
  readonly errorZh: string | null;
  readonly origin: 'ui' | 'agent_tool';
  readonly updatedAt: string;
}

/* -------------------------------------------------------------------------- */
/* T012: Extensible Twin Sandbox Profiles & Whitelisted Custom Node Manager   */
/* -------------------------------------------------------------------------- */

export type BuiltinTwinGpuProfileId =
  | 'mirror_host_gpu'
  | 'nvidia_entry_6g_ampere'
  | 'rtx4060_8g_cuda'
  | 'rtx5070_8g_blackwell'
  | 'nvidia_mid_12g_cuda'
  | 'nvidia_high_16g_cuda'
  | 'rx9070xt_16g_rocm'
  | 'flagship_24g_plus'
  | 'intel_arc_12g_xpu'
  | 'igpu_ultrabook';

export type TwinGpuProfileId = BuiltinTwinGpuProfileId | (string & {});

export interface TwinGpuProfileSpec {
  readonly profileId: TwinGpuProfileId;
  readonly builtin: boolean;
  readonly labelZh: string;
  readonly badgeZh: string;
  readonly summaryZh: string;
  readonly vendor: DetectedGpuVendor;
  readonly archFamily: GpuArchitectureFamily;
  readonly supportsNativeFp8: boolean;
  readonly computeThroughputIndex: number;
  readonly modelName: string;
  readonly vramTotalBytes: number;
  readonly ramTotalBytes: number;
  readonly pagefileTotalBytes: number;
  readonly computeCapability?: string;
  readonly isBlackwellSm120: boolean;
  readonly isRdna3Or4: boolean;
  readonly pytorchVersion: string;
  readonly recommendedProfile: HardwareBackendProfile;
  readonly hipTileCrashStrict: boolean;
}

export interface CustomTwinGpuProfileInput {
  readonly profileId?: string;
  readonly labelZh: string;
  readonly summaryZh?: string;
  readonly vendor: Exclude<DetectedGpuVendor, 'unknown'>;
  readonly archFamily?: GpuArchitectureFamily;
  readonly modelName: string;
  readonly vramGb: number;
  readonly ramGb?: number;
  readonly pagefileGb?: number;
  readonly isBlackwellSm120?: boolean;
  readonly isRdna3Or4?: boolean;
  readonly hipTileCrashStrict?: boolean;
}

export interface WindowsGpuSkuPreset {
  readonly skuId: string;
  readonly labelZh: string;
  readonly modelName: string;
  readonly vendor: Exclude<DetectedGpuVendor, 'unknown'>;
  readonly archFamily: GpuArchitectureFamily;
  readonly vramGb: number;
  readonly defaultRamGb: number;
  readonly defaultPagefileGb: number;
  readonly computeCapability?: string;
  readonly isBlackwellSm120: boolean;
  readonly isRdna3Or4: boolean;
  readonly supportsNativeFp8: boolean;
  readonly hipTileCrashStrict: boolean;
  readonly computeThroughputIndex: number;
  readonly tierHintZh: string;
}

export type CuratedCustomNodeId =
  | 'comfyui_ipadapter_plus'
  | 'comfyui_controlnet_aux'
  | 'comfyui_gguf'
  | 'comfyui_kjnodes'
  | 'comfyui_impact_pack';

export interface CuratedCustomNodePackSpec {
  readonly nodeId: CuratedCustomNodeId;
  readonly dirName: string;
  readonly titleZh: string;
  readonly subtitleZh: string;
  readonly licenseSpdx: string;
  readonly pinnedTag: string;
  readonly pinnedCommit: string;
  /** R2-08: Verified SHA-256 hex digest of the pinned upstream archive (null disables real unverified install). */
  readonly trustedArchiveSha256: string | null;
  readonly repoUrl: string;
  readonly domesticZipUrl: string;
  readonly fallbackZipUrl: string;
  readonly estimatedSizeBytes: number;
  readonly heavyDepsWarningZh?: string;
  readonly verifyNodeClasses: readonly string[];
  readonly unlocksSummaryZh: string;
}

export interface CustomNodePinnedArchiveBinding {
  readonly nodeId: CuratedCustomNodeId;
  readonly pinnedTag: string;
  readonly pinnedCommit: string;
  readonly archiveSha256: string;
}

export interface InstalledCustomNodeStatus extends CuratedCustomNodePackSpec {
  readonly state: 'not_installed' | 'installed_enabled' | 'installed_disabled';
  readonly installedPath: string | null;
  readonly runtimeLoaded: boolean | null;
}

export interface CustomNodeInstallTicket {
  readonly ticketId: string;
  readonly comfyCodeDir: string;
  readonly customNodesDir: string;
  readonly pythonExecPath: string;
  readonly detectedTorchVersion: string | null;
  readonly torchPinProtected: boolean;
  readonly selectedNodes: readonly CuratedCustomNodeId[];
  /** R2-08: Per-node immutable version + trusted SHA-256 digest bound into the approval ticket. */
  readonly pinnedArchives: Readonly<Partial<Record<CuratedCustomNodeId, CustomNodePinnedArchiveBinding>>>;
  readonly estimatedTotalBytes: number;
  readonly confirmationRequired: true;
  readonly confirmationToken?: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export type CustomNodeJobStatus =
  | 'idle'
  | 'awaiting_confirmation'
  | 'running'
  | 'completed'
  | 'failed';

export interface CustomNodeRollbackBackupEntry {
  readonly backupPath: string;
  readonly targetPath: string;
}

export interface CustomNodeRollbackRecoveryInfo {
  readonly jobId: string;
  readonly nodeId: CuratedCustomNodeId;
  readonly dirName: string;
  readonly originalError: string;
  readonly unrestoredPaths: readonly string[];
  readonly retainedBackups: readonly CustomNodeRollbackBackupEntry[];
  readonly failures: readonly string[];
}

export interface CustomNodeJobSnapshot {
  readonly jobId: string;
  readonly status: CustomNodeJobStatus;
  readonly selectedNodes: readonly CuratedCustomNodeId[];
  readonly activeNodeId: CuratedCustomNodeId | null;
  readonly overallPercent: number;
  readonly stepDetailZh: string | null;
  readonly torchPinSummaryZh: string | null;
  readonly logTail: readonly string[];
  readonly ticket: CustomNodeInstallTicket | null;
  readonly errorZh: string | null;
  readonly rollbackRecovery?: CustomNodeRollbackRecoveryInfo | null;
  readonly origin: 'ui' | 'agent_tool';
  readonly updatedAt: string;
}

/* -------------------------------------------------------------------------- */
/* T013: GGUF Binary Security & Wild .png / .json Workflow Doctor Contracts   */
/* -------------------------------------------------------------------------- */

export interface GgufHeaderMetadataSummary {
  readonly version: 2 | 3;
  readonly tensorCount: number;
  readonly metadataKvCount: number;
  readonly architecture: string | null;
  readonly modelName: string | null;
  readonly fileTypeCode: number | null;
  readonly quantizationLabel: string;
  readonly alignment: number;
  readonly headerBytes: number;
  readonly dataSectionOffset: number;
  readonly sizeBytes: number;
}

export type WildWorkflowSourceFormat =
  | 'png_embedded'
  | 'api_json'
  | 'ui_litegraph_json'
  | 'scratch_workspace_json';

export type WorkflowFindingCategory =
  | 'redline_4_video'
  | 'redline_1_vae'
  | 'redline_2_sampler'
  | 'redline_3_cfg'
  | 'security_weight'
  | 'custom_node_compat'
  | 'model_availability'
  | 'topology_normalized';

export type WorkflowFindingSeverity =
  | 'CRITICAL_REDLINE'
  | 'SECURITY_BLOCK'
  | 'COMPAT_WARN'
  | 'AUTO_OPTIMIZED';

export interface WorkflowHealthFinding {
  readonly id: string;
  readonly category: WorkflowFindingCategory;
  readonly severity: WorkflowFindingSeverity;
  readonly titleZh: string;
  readonly beforeSummaryZh: string;
  readonly afterActionZh: string;
  readonly nodeRef?: string;
}

export interface WorkflowExtractedLoraRef {
  readonly loraName: string;
  readonly strengthModel: number;
  readonly strengthClip: number;
}

export interface WorkflowExtractedProfile {
  readonly inferredArch: Exclude<ModelArch, 'universal'>;
  readonly archConfidence: 'exact' | 'heuristic_fallback';
  readonly rawNodeCount: number;
  readonly rawSamplerCount: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly mappedTier: HardwareTierId;
  readonly seed: number;
  readonly steps: number;
  readonly rawCfg: number;
  readonly sanitizedCfg: number;
  readonly samplerName: string;
  readonly scheduler: string;
  readonly positivePrompt: string;
  readonly negativePrompt: string;
  readonly detectedBaseModel: string | null;
  readonly usesGgufQuantization: boolean;
  readonly keptSafeLoras: readonly WorkflowExtractedLoraRef[];
  readonly strippedUnsafeWeights: readonly string[];
  readonly unsupportedCustomNodesSkipped: readonly string[];
  readonly requiredCustomNodeIds: readonly CuratedCustomNodeId[];
  readonly missingCustomNodeIds: readonly CuratedCustomNodeId[];
}

export interface WorkflowInspectionReport {
  readonly inspectionId: string;
  readonly inspectedAt: string;
  readonly sourceFilename: string;
  readonly sourceFormat: WildWorkflowSourceFormat;
  readonly pngChunkSource?: 'prompt_and_workflow' | 'prompt_only' | 'workflow_only';
  readonly headlineZh: string;
  readonly safeWithoutChanges: boolean;
  readonly redlineInterceptCount: number;
  readonly securityInterceptCount: number;
  readonly compatNoticeCount: number;
  readonly findings: readonly WorkflowHealthFinding[];
  readonly extracted: WorkflowExtractedProfile;
  readonly sanitizedWorkspace: ScratchWorkspaceAst;
  readonly compileVerifiedOk: boolean;
  readonly compileDiagnostics: readonly CompileDiagnostic[];
  /** D17: explicitly requested review projection; never an executable workspace. */
  readonly decompileReview?: WorkflowDecompileReview;
}

/* -------------------------------------------------------------------------- */
/* T015: Persistent Artwork Gallery, A/B Compare & RGBA Inpaint Mask Painter  */
/* -------------------------------------------------------------------------- */

export type GallerySendToInputTarget = 'img2img' | 'controlnet' | 'inpaint';

export interface GalleryArtworkRecord {
  readonly entryId: string;
  readonly jobId: string;
  readonly createdAt: string;
  readonly starred: boolean;
  readonly titleZh: string;
  readonly arch: Exclude<ModelArch, 'universal'>;
  readonly tier: HardwareTierId;
  readonly seed: number;
  readonly totalSteps: number;
  readonly secPerIter?: number;
  readonly positivePromptPreview: string;
  readonly baseModelName: string;
  readonly loraNames: readonly string[];
  readonly imageUrls: readonly string[];
  readonly beforeReferenceImageUrl?: string;
  readonly workspaceId?: string;
  readonly workspaceSnapshot?: ScratchWorkspaceAst;
}

export interface GalleryFilterQuery {
  readonly q?: string;
  readonly arch?: 'all' | Exclude<ModelArch, 'universal'>;
  readonly starredOnly?: boolean;
}

export interface GalleryUpdatedEventPayload {
  readonly entries: readonly GalleryArtworkRecord[];
  readonly latestEntry?: GalleryArtworkRecord | null;
}

export interface GallerySendToInputResultPayload {
  readonly ok: true;
  readonly entryId: string;
  readonly target: GallerySendToInputTarget;
  readonly relativePath: string;
  readonly viewUrl: string;
  readonly frozenRelPath: string | null;
  readonly mountedBlockId: string;
  readonly removedBlockIds: readonly string[];
  readonly workspace: ScratchWorkspaceAst;
  readonly compiled: CompileOutput;
}

/* -------------------------------------------------------------------------- */
/* T016: Serial Safe Seed N-Draw & X/Y Parameter Grid Studio Contracts        */
/* -------------------------------------------------------------------------- */

export const MAX_BATCH_CELLS = 16 as const;
export const SEED_DRAW_ALLOWED_COUNTS = [2, 4, 8] as const;
export type SeedDrawCount = (typeof SEED_DRAW_ALLOWED_COUNTS)[number];

export type BatchSweepMode = 'seed_draw' | 'xy_grid';

export type SweepAxisKind =
  | 'seed'
  | 'steps'
  | 'cfg'
  | 'denoise'
  | 'lora_strength'
  | 'controlnet_strength'
  | 'prompt_variant'
  | 'tier';

export type SweepPromptVariantMode = 'append_suffix' | 'replace_segment';

export interface SweepAxisSpec {
  readonly kind: SweepAxisKind;
  readonly values: readonly (number | string)[];
  readonly labelZh?: string;
  readonly targetBlockId?: string;
  readonly promptVariantMode?: SweepPromptVariantMode;
  readonly promptReplaceTarget?: string;
}

export interface BatchSweepPlanRequest {
  readonly mode: BatchSweepMode;
  readonly targetQueue?: 'normal' | 'idle';
  readonly seedDrawCount?: SeedDrawCount;
  readonly baseSeed?: number;
  readonly xAxis?: SweepAxisSpec;
  readonly yAxis?: SweepAxisSpec;
  readonly generatePoster?: boolean;
  readonly titleZh?: string;
  readonly workspace?: ScratchWorkspaceAst;
}

export type BatchSweepCellStatus =
  | 'pending'
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'skipped_cancelled'
  | 'deadlocked_stopped';

export interface BatchSweepPromptVariantLegendEntry {
  readonly code: string;
  readonly axis: 'x' | 'y';
  readonly text: string;
}

export interface BatchSweepCellSpec {
  readonly cellIndex: number;
  readonly row: number;
  readonly col: number;
  readonly xLabel: string;
  readonly yLabel?: string;
  readonly xAxisLabelAscii: string;
  readonly yAxisLabelAscii?: string;
  readonly xRawValue: number | string;
  readonly yRawValue?: number | string;
  readonly seed: number;
  readonly arch: Exclude<ModelArch, 'universal'>;
  readonly tier: HardwareTierId;
  readonly summaryZh: string;
  readonly workspace: ScratchWorkspaceAst;
}

export interface BatchSweepCellRuntime {
  readonly cellIndex: number;
  readonly row: number;
  readonly col: number;
  readonly xLabel: string;
  readonly yLabel?: string;
  readonly xAxisLabelAscii: string;
  readonly yAxisLabelAscii?: string;
  readonly xRawValue: number | string;
  readonly yRawValue?: number | string;
  readonly seed: number;
  readonly arch: Exclude<ModelArch, 'universal'>;
  readonly tier: HardwareTierId;
  readonly summaryZh: string;
  readonly status: BatchSweepCellStatus;
  readonly jobId?: string;
  readonly galleryEntryId?: string;
  readonly outputImageUrl?: string;
  readonly progressStep?: number;
  readonly totalSteps?: number;
  readonly secPerIter?: number;
  readonly errorMessage?: string;
  readonly compileOk: boolean;
  readonly diagnostics: readonly CompileDiagnostic[];
  readonly workspaceSnapshot: ScratchWorkspaceAst;
}

export interface BatchSweepPreviewResult {
  readonly ok: boolean;
  readonly mode: BatchSweepMode;
  readonly targetQueue: 'normal' | 'idle';
  readonly rows: number;
  readonly cols: number;
  readonly totalCells: number;
  readonly baseSeed: number;
  readonly xAxisKind?: SweepAxisKind;
  readonly yAxisKind?: SweepAxisKind;
  readonly xAxisSummaryZh: string;
  readonly yAxisSummaryZh?: string;
  readonly xHeaders: readonly string[];
  readonly yHeaders: readonly string[];
  readonly blockedCellIndices: readonly number[];
  readonly warningCount: number;
  readonly promptVariantLegend?: readonly BatchSweepPromptVariantLegendEntry[];
  readonly cells: readonly BatchSweepCellRuntime[];
  readonly summaryZh: string;
}

export type BatchSweepStatus =
  | 'draft_awaiting_approval'
  | 'running'
  | 'completed'
  | 'partial_stopped'
  | 'cancelled'
  | 'failed';

export interface BatchSweepSnapshot {
  readonly sweepId: string;
  readonly mode: BatchSweepMode;
  readonly status: BatchSweepStatus;
  readonly origin: 'ui' | 'agent_tool';
  readonly targetQueue: 'normal' | 'idle';
  readonly titleZh: string;
  readonly rows: number;
  readonly cols: number;
  readonly totalCells: number;
  readonly completedCount: number;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly currentCellIndex: number | null;
  readonly baseSeed: number;
  readonly xAxisKind?: SweepAxisKind;
  readonly yAxisKind?: SweepAxisKind;
  readonly xAxisLabelZh: string;
  readonly yAxisLabelZh?: string;
  readonly xHeaders: readonly string[];
  readonly yHeaders: readonly string[];
  readonly promptVariantLegend?: readonly BatchSweepPromptVariantLegendEntry[];
  readonly cells: readonly BatchSweepCellRuntime[];
  readonly posterImageUrl?: string;
  readonly posterGalleryEntryId?: string;
  readonly posterErrorZh?: string;
  readonly stopReasonZh?: string;
  readonly deadlockForbiddenSeed?: number;
  readonly requiresManualApproval: boolean;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly updatedAt: string;
}

export interface SweepUpdatedEventPayload {
  readonly sweep: BatchSweepSnapshot | null;
  readonly origin?: 'ui' | 'agent_tool';
}

export type LoraTrendingCategory = 'character' | 'style' | 'all';

export interface LoraTrendingFeedResult {
  readonly candidates: readonly LoraCandidateCard[];
  readonly category: LoraTrendingCategory;
  readonly arch: ModelArch;
  readonly fromCache: boolean;
  readonly cachedAt: string;
  readonly expiresAt: string;
  readonly searchedSources: readonly LoraSourceId[];
  readonly sourceErrors: Partial<Record<LoraSourceId, string>>;
  readonly proxyRequiredNotice: boolean;
}

export interface LocalInspectItem {
  filename:string; triggerWords:string[]; detectedArch:ModelArch; compatibleWithActiveArch:boolean;
  totalFrequency:number; uniqueTags:number; training:Record<string,string>; previewUrl:string|null; messageZh:string;
}
export interface StoryboardTab {
  importReview?: 'cspack';
  tabId:string; shotCode:string; titleZh:string; notesZh:string; workspace:ScratchWorkspaceAst;
  status:'draft'|'queued'|'running'|'succeeded'|'failed'; lastJobId:string|null;
  lastGalleryEntryId:string|null; latestOutputUrl:string|null; updatedAt:string;
}
export interface StoryboardState {activeTabId:string; tabs:StoryboardTab[]}
export interface ColabBundle {localPath:string; sizeBytes:number; sha256:string; files:string[]; aiToolkitYaml:string}
