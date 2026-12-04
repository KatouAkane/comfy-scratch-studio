import type {
  BlockKind,
  BlockModuleCategory,
  BlockParamValue,
  BlockPortSpec,
  ExecutionGateMode,
  HardwareTierId,
  HardwareTierSpec,
  ModelArch,
  QuickStylePresetId,
  ScratchBlockNode,
  ScratchWorkspaceAst,
  UnifiedSlotType,
} from './types.js';

/** Frozen RX 9070 XT 16G hardware constants (PROJECT_RULES.md §1–§2) */
export const RX9070XT_LOCKED_VAE_TILE_SIZE = 512 as const;
export const RX9070XT_LOCKED_VAE_OVERLAP = 64 as const;
export const RX9070XT_LOCKED_VAE_TEMPORAL_SIZE = 64 as const;
export const RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP = 8 as const;
export const KREA2_LOCKED_CFG = 1.0 as const;
export const KREA2_DEFAULT_STEPS = 12 as const;
export const ILLUSTRIOUS_DEFAULT_STEPS = 24 as const;
export const ILLUSTRIOUS_DEFAULT_CFG = 5.5 as const;

/** Modern Scratch SVG geometry constants (docs/DESIGN_TOKENS.md §3.1) */
export const SCRATCH_SVG_GEOMETRY = {
  borderRadius: 8,
  notchStartX: 20,
  notchWidth: 28,
  notchBottomWidth: 18,
  notchChamfer: 5,
  notchDepth: 6,
  hatArchHeight: 10,
  minSocketHeight: 28,
  socketPaddingX: 10,
  socketIconSize: 14,
  snapDistancePx: 24,
  minScale: 0.75,
  maxScale: 1.25,
} as const;

export interface ModuleThemeSpec {
  readonly category: BlockModuleCategory;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly primarySlotType: UnifiedSlotType | null;
  readonly slotGlyph: string;
  readonly lightFill: string;
  readonly lightBorder: string;
  readonly darkFill: string;
  readonly darkBorder: string;
  readonly textColor: string;
}

/** Seven unified ComfyUI module colors & geometric slot glyphs (docs/DESIGN_TOKENS.md §2) */
export const MODULE_THEME_PALETTE: Readonly<Record<BlockModuleCategory, ModuleThemeSpec>> = {
  preset_hat: {
    category: 'preset_hat',
    labelZh: '总控与硬件档位',
    labelEn: 'Control & Hardware Tier',
    primarySlotType: null,
    slotGlyph: '⌒',
    lightFill: '#EA580C',
    lightBorder: '#C2410C',
    darkFill: '#C2410C',
    darkBorder: '#FB923C',
    textColor: '#FFFFFF',
  },
  model: {
    category: 'model',
    labelZh: '模型底座',
    labelEn: 'Model Loader',
    primarySlotType: 'MODEL_PIPE',
    slotGlyph: '◆',
    lightFill: '#3B5BDB',
    lightBorder: '#2B44B8',
    darkFill: '#364FC7',
    darkBorder: '#748FFC',
    textColor: '#FFFFFF',
  },
  lora: {
    category: 'lora',
    labelZh: 'LoRA 风格微调链',
    labelEn: 'LoRA Chain',
    primarySlotType: 'LORA_CHAIN',
    slotGlyph: '◈',
    lightFill: '#7C3AED',
    lightBorder: '#5B21B6',
    darkFill: '#6D28D9',
    darkBorder: '#A78BFA',
    textColor: '#FFFFFF',
  },
  conditioning: {
    category: 'conditioning',
    labelZh: '提示词条件',
    labelEn: 'Conditioning',
    primarySlotType: 'CONDITIONING_TEXT',
    slotGlyph: '●',
    lightFill: '#D97706',
    lightBorder: '#B45309',
    darkFill: '#B45309',
    darkBorder: '#FBBF24',
    textColor: '#FFFFFF',
  },
  sampler: {
    category: 'sampler',
    labelZh: '潜空间画幅与采样器',
    labelEn: 'Latent & Sampler',
    primarySlotType: 'LATENT_TENSOR',
    slotGlyph: '▣',
    lightFill: '#DB2777',
    lightBorder: '#9D174D',
    darkFill: '#BE185D',
    darkBorder: '#F472B6',
    textColor: '#FFFFFF',
  },
  vae: {
    category: 'vae',
    labelZh: 'VAE 统一变分编解码（翡翠绿）',
    labelEn: 'Unified VAE Codec',
    primarySlotType: 'VAE_UNIFIED',
    slotGlyph: '⬡',
    lightFill: '#059669',
    lightBorder: '#047857',
    darkFill: '#047857',
    darkBorder: '#34D399',
    textColor: '#FFFFFF',
  },
  image_io: {
    category: 'image_io',
    labelZh: '像素图像、遮罩与纯像素放大',
    labelEn: 'Image I/O & Pixel Upscale',
    primarySlotType: 'IMAGE_PIXELS',
    slotGlyph: '▲',
    lightFill: '#0284C7',
    lightBorder: '#0369A1',
    darkFill: '#0369A1',
    darkBorder: '#38BDF8',
    textColor: '#FFFFFF',
  },
};

/** Three hardware-tested RX 9070 XT 16G safety presets (PROJECT_RULES.md §2 & ARCHITECTURE.md §4.1) */
export const HARDWARE_TIER_PRESETS: Readonly<Record<HardwareTierId, HardwareTierSpec>> = {
  safe_720p: {
    id: 'safe_720p',
    labelZh: '保底档（绝不崩）',
    labelEn: 'Safe Tier (720p + Pixel Upscale)',
    badgeZh: '🛡 保底 720p+像素超分',
    singlePassEnforced: true,
    allowExpertSecondSamplerWithWarn: false,
    estimatedHintZh: '单遍采样 + 后期纯像素放大（禁止第二 KSampler，零显存峰值压力）',
    krea2: {
      width: 1280,
      height: 720,
      steps: KREA2_DEFAULT_STEPS,
      cfg: KREA2_LOCKED_CFG,
      samplerName: 'euler',
      scheduler: 'simple',
      vaeTileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
      vaeTileOverlap: RX9070XT_LOCKED_VAE_OVERLAP,
      defaultPixelUpscale: true,
      defaultPixelUpscaleFactor: 1.5,
    },
    illustrious: {
      width: 1152,
      height: 648,
      steps: ILLUSTRIOUS_DEFAULT_STEPS,
      cfg: ILLUSTRIOUS_DEFAULT_CFG,
      samplerName: 'euler_ancestral',
      scheduler: 'karras',
      vaeTileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
      vaeTileOverlap: RX9070XT_LOCKED_VAE_OVERLAP,
      defaultPixelUpscale: true,
      defaultPixelUpscaleFactor: 1.5,
    },
  },
  balanced_864p: {
    id: 'balanced_864p',
    labelZh: '中档（稳定优先，默认）',
    labelEn: 'Balanced Tier (864p Default)',
    badgeZh: '⚖ 中档 864p (默认 1.9s/it)',
    singlePassEnforced: true,
    allowExpertSecondSamplerWithWarn: false,
    estimatedHintZh: 'RX 9070 XT 实测约 1.9 s/it，单遍出图稳健均衡',
    krea2: {
      width: 1536,
      height: 864,
      steps: KREA2_DEFAULT_STEPS,
      cfg: KREA2_LOCKED_CFG,
      samplerName: 'euler',
      scheduler: 'simple',
      vaeTileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
      vaeTileOverlap: RX9070XT_LOCKED_VAE_OVERLAP,
      defaultPixelUpscale: false,
      defaultPixelUpscaleFactor: 1.0,
    },
    illustrious: {
      width: 1344,
      height: 768,
      steps: ILLUSTRIOUS_DEFAULT_STEPS,
      cfg: ILLUSTRIOUS_DEFAULT_CFG,
      samplerName: 'euler_ancestral',
      scheduler: 'karras',
      vaeTileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
      vaeTileOverlap: RX9070XT_LOCKED_VAE_OVERLAP,
      defaultPixelUpscale: true,
      defaultPixelUpscaleFactor: 1.5,
    },
  },
  high_1080p: {
    id: 'high_1080p',
    labelZh: '高档（质量优先）',
    labelEn: 'High Tier (1080p)',
    badgeZh: '🎬 高档 1080p',
    singlePassEnforced: false,
    allowExpertSecondSamplerWithWarn: true,
    estimatedHintZh: '单遍 1080p 实测约 6.5~7 分钟；建议配合「离开电脑 · 闲时队列」错峰执行',
    krea2: {
      width: 1920,
      height: 1080,
      steps: KREA2_DEFAULT_STEPS,
      cfg: KREA2_LOCKED_CFG,
      samplerName: 'euler',
      scheduler: 'simple',
      vaeTileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
      vaeTileOverlap: RX9070XT_LOCKED_VAE_OVERLAP,
      defaultPixelUpscale: false,
      defaultPixelUpscaleFactor: 1.0,
    },
    illustrious: {
      width: 1536,
      height: 1024,
      steps: ILLUSTRIOUS_DEFAULT_STEPS,
      cfg: ILLUSTRIOUS_DEFAULT_CFG,
      samplerName: 'euler_ancestral',
      scheduler: 'karras',
      vaeTileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
      vaeTileOverlap: RX9070XT_LOCKED_VAE_OVERLAP,
      defaultPixelUpscale: false,
      defaultPixelUpscaleFactor: 1.0,
    },
  },
};

export interface BlockCatalogEntry {
  readonly kind: BlockKind;
  readonly category: BlockModuleCategory;
  readonly defaultArch: ModelArch;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly subtitleZh: string;
  readonly hasTopNotch: boolean;
  readonly hasBottomTab: boolean;
  readonly expertCollapsedByDefault: boolean;
  readonly ports: readonly BlockPortSpec[];
  readonly defaultParams: Readonly<Record<string, BlockParamValue>>;
}

/** Complete catalog of all 14 frozen Scratch block kinds (ARCHITECTURE.md §3) */
export const BLOCK_CATALOG: Readonly<Record<BlockKind, BlockCatalogEntry>> = {
  hat_workflow_entry: {
    kind: 'hat_workflow_entry',
    category: 'preset_hat',
    defaultArch: 'universal',
    titleZh: '工作流总控帽',
    titleEn: 'Workflow Entry Hat',
    subtitleZh: '设定运行门禁与 RX 9070 XT 硬件安全档位',
    hasTopNotch: false,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [],
    defaultParams: {
      tier: 'balanced_864p',
      gateMode: 'review_first',
      seed: 849201442,
      randomizeSeedOnRun: false,
    },
  },
  macro_quick_preset: {
    kind: 'macro_quick_preset',
    category: 'preset_hat',
    defaultArch: 'universal',
    titleZh: '一键风格快捷预设宏',
    titleEn: 'Quick Style Preset Macro',
    subtitleZh: '展开电影实拍光影（Krea 2）或细腻二次元壁纸（Illustrious）',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [],
    defaultParams: {
      presetId: 'break_dimension_cinema_lighting',
    },
  },
  model_krea2_loader: {
    kind: 'model_krea2_loader',
    category: 'model',
    defaultArch: 'krea2',
    titleZh: 'Krea 2 Turbo 三件套底座',
    titleEn: 'Krea 2 Turbo Model Stack',
    subtitleZh: 'UNet FP8 (12.53GB) + Qwen3VL 4B FP8 (4.9GB) + Qwen VAE (241MB)',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'model_out',
        labelZh: 'Krea 2 模型流',
        direction: 'output',
        slotType: 'MODEL_PIPE',
        acceptedArch: ['krea2'],
        required: true,
      },
      {
        portId: 'vae_out',
        labelZh: '统一 VAE 通道',
        direction: 'output',
        slotType: 'VAE_UNIFIED',
        acceptedArch: ['krea2'],
        required: true,
      },
    ],
    defaultParams: {
      unetName: 'krea2_turbo_fp8_scaled.safetensors',
      weightDtype: 'fp8_e4m3fn',
      clipName: 'qwen3vl_4b_fp8_scaled.safetensors',
      clipType: 'qwen_image',
      vaeName: 'qwen_image_vae.safetensors',
    },
  },
  model_illustrious_loader: {
    kind: 'model_illustrious_loader',
    category: 'model',
    defaultArch: 'illustrious',
    titleZh: 'Illustrious (SDXL) 底座加载器',
    titleEn: 'Illustrious SDXL Loader',
    subtitleZh: 'SDXL 动漫/插画主底座（Danbooru 标签路由域）',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'model_out',
        labelZh: 'Illustrious 模型流',
        direction: 'output',
        slotType: 'MODEL_PIPE',
        acceptedArch: ['illustrious'],
        required: true,
      },
      {
        portId: 'vae_out',
        labelZh: '统一 VAE 通道',
        direction: 'output',
        slotType: 'VAE_UNIFIED',
        acceptedArch: ['illustrious'],
        required: true,
      },
    ],
    defaultParams: {
      ckptName: 'illustrious_xl_v11.safetensors',
      externalVaeName: '',
    },
  },
  lora_stack_item: {
    kind: 'lora_stack_item',
    category: 'lora',
    defaultArch: 'universal',
    titleZh: 'LoRA 风格微调块',
    titleEn: 'LoRA Stack Item',
    subtitleZh: '自动校验底座架构与触发词注入（仅 .safetensors）',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'model_in',
        labelZh: '底座模型流',
        direction: 'input',
        slotType: 'MODEL_PIPE',
        acceptedArch: ['krea2', 'illustrious'],
        required: true,
      },
      {
        portId: 'lora_in',
        labelZh: '上级 LoRA 链',
        direction: 'input',
        slotType: 'LORA_CHAIN',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: false,
      },
      {
        portId: 'lora_out',
        labelZh: 'LoRA 修饰链输出',
        direction: 'output',
        slotType: 'LORA_CHAIN',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      loraName: '',
      strengthModel: 0.75,
      strengthClip: 0.75,
      triggerWords: [],
      autoInjectTriggers: true,
    },
  },
  prompt_positive: {
    kind: 'prompt_positive',
    category: 'conditioning',
    defaultArch: 'universal',
    titleZh: '正向提示词',
    titleEn: 'Positive Prompt',
    subtitleZh: 'Krea 2 自动采用自然语言叙事；Illustrious 自动采用 Danbooru 标签',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'cond_out',
        labelZh: '正向条件向量',
        direction: 'output',
        slotType: 'CONDITIONING_TEXT',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      text: '',
      tags: [],
      autoQualityPrefix: true,
    },
  },
  prompt_negative: {
    kind: 'prompt_negative',
    category: 'conditioning',
    defaultArch: 'universal',
    titleZh: '负向提示词',
    titleEn: 'Negative Prompt',
    subtitleZh: 'Illustrious 默认防护词；Krea 2 cfg=1.0 时自动提示不参与引导',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'cond_out',
        labelZh: '负向条件向量',
        direction: 'output',
        slotType: 'CONDITIONING_TEXT',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      text: 'lowres, bad anatomy, worst quality, blurry, jpeg artifacts',
      tags: ['lowres', 'bad anatomy', 'worst quality', 'blurry'],
    },
  },
  latent_canvas_size: {
    kind: 'latent_canvas_size',
    category: 'sampler',
    defaultArch: 'universal',
    titleZh: '潜空间画幅尺寸',
    titleEn: 'Latent Canvas Size',
    subtitleZh: '跟随橙色硬件安全档位，保障 RX 9070 XT 16G 稳态出图',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'latent_out',
        labelZh: '空白潜空间张量',
        direction: 'output',
        slotType: 'LATENT_TENSOR',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      width: 1536,
      height: 864,
      batchSize: 1,
      followHardwareTier: true,
    },
  },
  sampler_single_pass: {
    kind: 'sampler_single_pass',
    category: 'sampler',
    defaultArch: 'universal',
    titleZh: '单遍主采样器 (KSampler)',
    titleEn: 'Single-Pass KSampler',
    subtitleZh: '保底/中档强制单遍；Krea 2 默认锁死 cfg = 1.0 (12 步)',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'model_in',
        labelZh: '底座模型流',
        direction: 'input',
        slotType: 'MODEL_PIPE',
        acceptedArch: ['krea2', 'illustrious'],
        required: true,
      },
      {
        portId: 'positive_in',
        labelZh: '正向条件',
        direction: 'input',
        slotType: 'CONDITIONING_TEXT',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
      {
        portId: 'negative_in',
        labelZh: '负向条件',
        direction: 'input',
        slotType: 'CONDITIONING_TEXT',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: false,
      },
      {
        portId: 'latent_in',
        labelZh: '输入潜空间',
        direction: 'input',
        slotType: 'LATENT_TENSOR',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
      {
        portId: 'latent_out',
        labelZh: '去噪潜空间输出',
        direction: 'output',
        slotType: 'LATENT_TENSOR',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      steps: KREA2_DEFAULT_STEPS,
      cfg: KREA2_LOCKED_CFG,
      cfgExpertUnlocked: false,
      samplerName: 'euler',
      scheduler: 'simple',
      denoise: 1.0,
      seed: 849201442,
    },
  },
  sampler_second_pass_expert: {
    kind: 'sampler_second_pass_expert',
    category: 'sampler',
    defaultArch: 'universal',
    titleZh: '第二遍精细采样（专家块）',
    titleEn: 'Second-Pass Expert KSampler',
    subtitleZh: '仅高档允许并标黄告警（25~32 s/it 掉速与偶发死锁风险）',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: true,
    ports: [
      {
        portId: 'model_in',
        labelZh: '底座模型流',
        direction: 'input',
        slotType: 'MODEL_PIPE',
        acceptedArch: ['krea2', 'illustrious'],
        required: true,
      },
      {
        portId: 'latent_in',
        labelZh: '初遍潜空间',
        direction: 'input',
        slotType: 'LATENT_TENSOR',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
      {
        portId: 'latent_out',
        labelZh: '精修潜空间输出',
        direction: 'output',
        slotType: 'LATENT_TENSOR',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      steps: 8,
      cfg: KREA2_LOCKED_CFG,
      denoise: 0.42,
      samplerName: 'euler',
      scheduler: 'simple',
    },
  },
  vae_unified_codec: {
    kind: 'vae_unified_codec',
    category: 'vae',
    defaultArch: 'universal',
    titleZh: '统一 VAE 编解码 (Tiled 512/64 🔒)',
    titleEn: 'Unified VAE Codec (Locked 512/64)',
    subtitleZh: '翡翠绿统一槽口；锁死 VAEDecodeTiled tile=512, overlap=64 防 HIP 静默死锁',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'vae_in',
        labelZh: '翡翠绿统一 VAE 槽口',
        direction: 'input',
        slotType: 'VAE_UNIFIED',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
      {
        portId: 'latent_in',
        labelZh: '待解码潜空间',
        direction: 'input',
        slotType: 'LATENT_TENSOR',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
      {
        portId: 'image_out',
        labelZh: '解码像素图像',
        direction: 'output',
        slotType: 'IMAGE_PIXELS',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      mode: 'decode_tiled',
      tileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
      overlap: RX9070XT_LOCKED_VAE_OVERLAP,
      temporalSize: RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
      temporalOverlap: RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
      locked512x64: true,
    },
  },
  image_load_inpaint_mask: {
    kind: 'image_load_inpaint_mask',
    category: 'image_io',
    defaultArch: 'universal',
    titleZh: '参考图与局部重绘遮罩',
    titleEn: 'Reference Image & Inpaint Mask',
    subtitleZh: '实时统计遮罩占比；Krea 2 大遮罩严禁 cfg > 1.0',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'vae_in',
        labelZh: '翡翠绿统一 VAE 编码槽',
        direction: 'input',
        slotType: 'VAE_UNIFIED',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
      {
        portId: 'image_out',
        labelZh: '参考像素图像',
        direction: 'output',
        slotType: 'IMAGE_PIXELS',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: false,
      },
      {
        portId: 'mask_out',
        labelZh: '重绘遮罩 Alpha',
        direction: 'output',
        slotType: 'MASK_ALPHA',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      imagePath: '',
      maskPath: '',
      maskAreaRatio: 0,
      maskAreaKnown: false,
      maskFingerprint: '',
      maskMeasuredSource: '',
    },
  },
  image_load_img2img: {
    kind: 'image_load_img2img',
    category: 'image_io',
    defaultArch: 'universal',
    titleZh: '图生图参考底图 (Img2Img)',
    titleEn: 'Img2Img Reference Image',
    subtitleZh: '垫图改画风/线稿上色/微调重绘；自动缩放对齐安全画幅并固化只读快照',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'vae_in',
        labelZh: '翡翠绿统一 VAE 编码槽',
        direction: 'input',
        slotType: 'VAE_UNIFIED',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
      {
        portId: 'latent_out',
        labelZh: '编码潜空间输出',
        direction: 'output',
        slotType: 'LATENT_TENSOR',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
      {
        portId: 'image_out',
        labelZh: '参考像素图像',
        direction: 'output',
        slotType: 'IMAGE_PIXELS',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: false,
      },
    ],
    defaultParams: {
      imagePath: '',
      denoise: 0.62,
      scaleToTierCanvas: true,
      upscaleMethod: 'lanczos',
      imageFrozenPath: '',
      imageFingerprint: '',
    },
  },
  controlnet_guidance: {
    kind: 'controlnet_guidance',
    category: 'conditioning',
    defaultArch: 'universal',
    titleZh: 'ControlNet 精准控图',
    titleEn: 'ControlNet Structure Guidance',
    subtitleZh: '锁定线稿/边缘/骨骼姿态/空间景深；内置免插件官方 Canny 边缘提取',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'positive_in',
        labelZh: '正向条件输入',
        direction: 'input',
        slotType: 'CONDITIONING_TEXT',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
      {
        portId: 'positive_out',
        labelZh: '受控正向条件输出',
        direction: 'output',
        slotType: 'CONDITIONING_TEXT',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      imagePath: '',
      controlNetName: 'controlnet-union-sdxl-promax.safetensors',
      preprocessor: 'canny_native',
      strength: 0.85,
      startPercent: 0.0,
      endPercent: 0.85,
      cannyLowThreshold: 0.35,
      cannyHighThreshold: 0.75,
      auxResolution: 1024,
      imageFrozenPath: '',
      imageFingerprint: '',
    },
  },
  detailer_face_refine: {
    kind: 'detailer_face_refine',
    category: 'image_io',
    defaultArch: 'universal',
    titleZh: '面部与焦点安全精修',
    titleEn: 'Safe Face & Focus Detailer',
    subtitleZh: '保底/中档走零采样超分锐化融合（0 死锁）；高档可选原生 512 局部重绘',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'image_in',
        labelZh: '待精修像素图像',
        direction: 'input',
        slotType: 'IMAGE_PIXELS',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
      {
        portId: 'image_out',
        labelZh: '精修融合后图像',
        direction: 'output',
        slotType: 'IMAGE_PIXELS',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      engineMode: 'zero_sampler_enhance',
      focusPreset: 'portrait_upper_center',
      cropXRatio: 0.25,
      cropYRatio: 0.08,
      cropSizeRatio: 0.5,
      featherPx: 24,
      denoise: 0.35,
      steps: 8,
      upscaleModelName: '4x-UltraSharp.safetensors',
      detectorModelName: 'bbox/face_yolov8m.pt',
    },
  },
  image_pixel_upscale: {
    kind: 'image_pixel_upscale',
    category: 'image_io',
    defaultArch: 'universal',
    titleZh: '后期纯像素高清放大',
    titleEn: 'Pure Pixel Upscale',
    subtitleZh: '零第二 KSampler（ImageScaleBy / ESRGAN 纯像素超分）',
    hasTopNotch: true,
    hasBottomTab: true,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'image_in',
        labelZh: '输入像素图像',
        direction: 'input',
        slotType: 'IMAGE_PIXELS',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
      {
        portId: 'image_out',
        labelZh: '放大后像素图像',
        direction: 'output',
        slotType: 'IMAGE_PIXELS',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      mode: 'scale_by',
      upscaleMethod: 'lanczos',
      scaleBy: 1.5,
      upscaleModelName: '4x-UltraSharp.safetensors',
    },
  },
  image_output_stage: {
    kind: 'image_output_stage',
    category: 'image_io',
    defaultArch: 'universal',
    titleZh: '保存与预览舞台输出',
    titleEn: 'Save & Preview Stage',
    subtitleZh: '落盘 ComfyUI-Shared/output 并实时推送右侧/独立预览窗',
    hasTopNotch: true,
    hasBottomTab: false,
    expertCollapsedByDefault: false,
    ports: [
      {
        portId: 'image_in',
        labelZh: '成图像素输入',
        direction: 'input',
        slotType: 'IMAGE_PIXELS',
        acceptedArch: ['krea2', 'illustrious', 'universal'],
        required: true,
      },
    ],
    defaultParams: {
      filenamePrefix: 'ComfyScratch',
      autoPurgeAfterSave: true,
    },
  },
};

export interface QuickStylePresetMeta {
  readonly id: QuickStylePresetId;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly arch: Exclude<ModelArch, 'universal'>;
  readonly defaultTier: HardwareTierId;
  readonly summaryZh: string;
}

export const QUICK_STYLE_PRESETS: Readonly<Record<QuickStylePresetId, QuickStylePresetMeta>> = {
  break_dimension_cinema_lighting: {
    id: 'break_dimension_cinema_lighting',
    labelZh: '🎬 打破次元壁·电影实拍光影',
    labelEn: 'Cinema Live-Action Lighting (Krea 2)',
    arch: 'krea2',
    defaultTier: 'balanced_864p',
    summaryZh: 'Krea 2 Turbo · 中档 1536×864 · 12 步 · cfg=1.0 🔒 · VAEDecodeTiled 512/64',
  },
  delicate_brush_anime_wallpaper: {
    id: 'delicate_brush_anime_wallpaper',
    labelZh: '🎨 细腻笔触·二次元壁纸',
    labelEn: 'Delicate Brush Anime Wallpaper (Illustrious)',
    arch: 'illustrious',
    defaultTier: 'balanced_864p',
    summaryZh: 'Illustrious SDXL · 中档 1344×768 · 24 步 · 后期纯像素 1.5x 放大（零第二 KSampler）',
  },
};

export interface BuildPresetWorkspaceOptions {
  readonly workspaceId?: string;
  readonly gateMode?: ExecutionGateMode;
  readonly tier?: HardwareTierId;
  readonly seed?: number;
  readonly subjectPrompt?: string;
}

/**
 * Deterministically constructs a complete, hardware-safe ScratchWorkspaceAst
 * for either of the two built-in quick presets (DESIGN_TOKENS.md §4.2).
 */
export function buildPresetWorkspaceAst(
  presetId: QuickStylePresetId,
  options: BuildPresetWorkspaceOptions = {},
): ScratchWorkspaceAst {
  const meta = QUICK_STYLE_PRESETS[presetId];
  const tier = options.tier ?? meta.defaultTier;
  const gateMode = options.gateMode ?? 'review_first';
  const seed = options.seed ?? (presetId === 'break_dimension_cinema_lighting' ? 849201442 : 527190331);
  const workspaceId = options.workspaceId ?? `ws_${presetId}`;
  const updatedAt = new Date().toISOString();

  if (presetId === 'break_dimension_cinema_lighting') {
    const tierDefaults = HARDWARE_TIER_PRESETS[tier].krea2;
    const subject =
      options.subjectPrompt?.trim() ||
      'a young portrait subject standing near rain-streaked glass at twilight';
    const blocks: Record<string, ScratchBlockNode> = {
      hat_1: {
        id: 'hat_1',
        kind: 'hat_workflow_entry',
        category: 'preset_hat',
        arch: 'krea2',
        params: {
          tier,
          gateMode,
          seed,
          presetId,
        },
        inputs: {},
        nextId: 'model_1',
      },
      model_1: {
        id: 'model_1',
        kind: 'model_krea2_loader',
        category: 'model',
        arch: 'krea2',
        params: { ...BLOCK_CATALOG.model_krea2_loader.defaultParams },
        inputs: {},
        nextId: 'lora_1',
      },
      lora_1: {
        id: 'lora_1',
        kind: 'lora_stack_item',
        category: 'lora',
        arch: 'krea2',
        params: {
          loraName: '',
          strengthModel: 0.7,
          strengthClip: 0.7,
          triggerWords: [],
          autoInjectTriggers: true,
        },
        inputs: { model_in: 'model_1' },
        nextId: 'prompt_pos_1',
      },
      prompt_pos_1: {
        id: 'prompt_pos_1',
        kind: 'prompt_positive',
        category: 'conditioning',
        arch: 'krea2',
        params: {
          text: `Shot on 35mm Kodak Vision3 500T film, ${subject}, natural skin texture, volumetric rim lighting, soft cinematic bokeh, anamorphic depth of field`,
          tags: [],
          autoQualityPrefix: false,
        },
        inputs: {},
        nextId: 'latent_1',
      },
      latent_1: {
        id: 'latent_1',
        kind: 'latent_canvas_size',
        category: 'sampler',
        arch: 'krea2',
        params: {
          width: tierDefaults.width,
          height: tierDefaults.height,
          batchSize: 1,
          followHardwareTier: true,
        },
        inputs: {},
        nextId: 'sampler_1',
      },
      sampler_1: {
        id: 'sampler_1',
        kind: 'sampler_single_pass',
        category: 'sampler',
        arch: 'krea2',
        params: {
          steps: tierDefaults.steps,
          cfg: tierDefaults.cfg,
          cfgExpertUnlocked: false,
          samplerName: tierDefaults.samplerName,
          scheduler: tierDefaults.scheduler,
          denoise: 1.0,
          seed,
        },
        inputs: {
          model_in: 'model_1',
          positive_in: 'prompt_pos_1',
          latent_in: 'latent_1',
        },
        nextId: 'vae_1',
      },
      vae_1: {
        id: 'vae_1',
        kind: 'vae_unified_codec',
        category: 'vae',
        arch: 'krea2',
        params: {
          mode: 'decode_tiled',
          tileSize: tierDefaults.vaeTileSize,
          overlap: tierDefaults.vaeTileOverlap,
          temporalSize: RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
          temporalOverlap: RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
          locked512x64: true,
        },
        inputs: {
          vae_in: 'model_1',
          latent_in: 'sampler_1',
        },
        nextId: tierDefaults.defaultPixelUpscale ? 'upscale_1' : 'output_1',
      },
      ...(tierDefaults.defaultPixelUpscale
        ? {
            upscale_1: {
              id: 'upscale_1',
              kind: 'image_pixel_upscale',
              category: 'image_io',
              arch: 'universal',
              params: {
                mode: 'scale_by',
                upscaleMethod: 'lanczos',
                scaleBy: tierDefaults.defaultPixelUpscaleFactor,
                upscaleModelName: '4x-UltraSharp.safetensors',
              },
              inputs: { image_in: 'vae_1' },
              nextId: 'output_1',
            } satisfies ScratchBlockNode,
          }
        : {}),
      output_1: {
        id: 'output_1',
        kind: 'image_output_stage',
        category: 'image_io',
        arch: 'universal',
        params: {
          filenamePrefix: 'ComfyScratch_Krea2_Cinema',
          autoPurgeAfterSave: true,
        },
        inputs: { image_in: tierDefaults.defaultPixelUpscale ? 'upscale_1' : 'vae_1' },
      },
    };

    return {
      schemaVersion: 1,
      workspaceId,
      title: meta.labelZh,
      gateMode,
      rootHatId: 'hat_1',
      blocks,
      detachedRootIds: [],
      updatedAt,
    };
  }

  // delicate_brush_anime_wallpaper (Illustrious SDXL + pure pixel upscale, zero second KSampler)
  const tierDefaults = HARDWARE_TIER_PRESETS[tier].illustrious;
  const subjectTags = options.subjectPrompt?.trim() || '1girl, solo, windblown hair, sunset rooftop, glowing clouds';
  const blocks: Record<string, ScratchBlockNode> = {
    hat_1: {
      id: 'hat_1',
      kind: 'hat_workflow_entry',
      category: 'preset_hat',
      arch: 'illustrious',
      params: {
        tier,
        gateMode,
        seed,
        presetId,
      },
      inputs: {},
      nextId: 'model_1',
    },
    model_1: {
      id: 'model_1',
      kind: 'model_illustrious_loader',
      category: 'model',
      arch: 'illustrious',
      params: { ...BLOCK_CATALOG.model_illustrious_loader.defaultParams },
      inputs: {},
      nextId: 'lora_1',
    },
    lora_1: {
      id: 'lora_1',
      kind: 'lora_stack_item',
      category: 'lora',
      arch: 'illustrious',
      params: {
        loraName: '',
        strengthModel: 0.75,
        strengthClip: 0.75,
        triggerWords: [],
        autoInjectTriggers: true,
      },
      inputs: { model_in: 'model_1' },
      nextId: 'prompt_pos_1',
    },
    prompt_pos_1: {
      id: 'prompt_pos_1',
      kind: 'prompt_positive',
      category: 'conditioning',
      arch: 'illustrious',
      params: {
        text: `masterpiece, best quality, ultra-detailed illustration, delicate painterly brushstrokes, atmospheric lighting, ${subjectTags}`,
        tags: [
          'masterpiece',
          'best quality',
          'ultra-detailed illustration',
          'delicate painterly brushstrokes',
          'atmospheric lighting',
        ],
        autoQualityPrefix: true,
      },
      inputs: {},
      nextId: 'prompt_neg_1',
    },
    prompt_neg_1: {
      id: 'prompt_neg_1',
      kind: 'prompt_negative',
      category: 'conditioning',
      arch: 'illustrious',
      params: {
        text: 'lowres, bad anatomy, bad hands, text, error, missing fingers, worst quality, low quality, jpeg artifacts',
        tags: ['lowres', 'bad anatomy', 'worst quality', 'low quality', 'jpeg artifacts'],
      },
      inputs: {},
      nextId: 'latent_1',
    },
    latent_1: {
      id: 'latent_1',
      kind: 'latent_canvas_size',
      category: 'sampler',
      arch: 'illustrious',
      params: {
        width: tierDefaults.width,
        height: tierDefaults.height,
        batchSize: 1,
        followHardwareTier: true,
      },
      inputs: {},
      nextId: 'sampler_1',
    },
    sampler_1: {
      id: 'sampler_1',
      kind: 'sampler_single_pass',
      category: 'sampler',
      arch: 'illustrious',
      params: {
        steps: tierDefaults.steps,
        cfg: tierDefaults.cfg,
        cfgExpertUnlocked: false,
        samplerName: tierDefaults.samplerName,
        scheduler: tierDefaults.scheduler,
        denoise: 1.0,
        seed,
      },
      inputs: {
        model_in: 'model_1',
        positive_in: 'prompt_pos_1',
        negative_in: 'prompt_neg_1',
        latent_in: 'latent_1',
      },
      nextId: 'vae_1',
    },
    vae_1: {
      id: 'vae_1',
      kind: 'vae_unified_codec',
      category: 'vae',
      arch: 'illustrious',
      params: {
        mode: 'decode_tiled',
        tileSize: tierDefaults.vaeTileSize,
        overlap: tierDefaults.vaeTileOverlap,
        temporalSize: RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
        temporalOverlap: RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
        locked512x64: true,
      },
      inputs: {
        vae_in: 'model_1',
        latent_in: 'sampler_1',
      },
      nextId: 'upscale_1',
    },
    upscale_1: {
      id: 'upscale_1',
      kind: 'image_pixel_upscale',
      category: 'image_io',
      arch: 'universal',
      params: {
        mode: 'scale_by',
        upscaleMethod: 'lanczos',
        scaleBy: tierDefaults.defaultPixelUpscaleFactor > 1 ? tierDefaults.defaultPixelUpscaleFactor : 1.5,
        upscaleModelName: '4x-AnimeSharp.safetensors',
      },
      inputs: { image_in: 'vae_1' },
      nextId: 'output_1',
    },
    output_1: {
      id: 'output_1',
      kind: 'image_output_stage',
      category: 'image_io',
      arch: 'universal',
      params: {
        filenamePrefix: 'ComfyScratch_Illustrious_Wallpaper',
        autoPurgeAfterSave: true,
      },
      inputs: { image_in: 'upscale_1' },
    },
  };

  return {
    schemaVersion: 1,
    workspaceId,
    title: meta.labelZh,
    gateMode,
    rootHatId: 'hat_1',
    blocks,
    detachedRootIds: [],
    updatedAt,
  };
}
