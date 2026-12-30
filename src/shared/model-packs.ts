import type {
  BootstrapModelCategory,
  BootstrapModelPackId,
  CuratedCustomNodeId,
  CuratedCustomNodePackSpec,
  CuratedModelArtifactFile,
  CuratedModelPackSpec,
  DetectedGpuHardwareInfo,
  HydratedModelPackCard,
  PackGpuFitBadgeKind,
} from './types.js';
import { inferGpuArchitectureDetails } from './twin-profiles.js';

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

export interface ModelCategoryMeta {
  readonly id: BootstrapModelCategory;
  readonly labelZh: string;
  readonly badgeZh: string;
  readonly summaryZh: string;
}

export const BOOTSTRAP_MODEL_CATEGORIES: readonly ModelCategoryMeta[] = [
  {
    id: 'anime_illustration',
    labelZh: '二次元·插画·番剧',
    badgeZh: '二次元三强',
    summaryZh: '6G/8G/16G 显卡全通吃，覆盖厚涂光影、高上限画师串与清新日漫赛璐璐三大流派',
  },
  {
    id: 'photoreal_oriental',
    labelZh: '写实摄影·人像·东方国风',
    badgeZh: '写实三强',
    summaryZh: '免显存换页秒出好莱坞电影商业大片、毛孔级真实人像与汉服东方纪实审美',
  },
  {
    id: 'fast_concept',
    labelZh: '低显存极速·游戏原画',
    badgeZh: '闪电出图',
    summaryZh: '6~8 步极速采样，轻薄本/低显存也能快速生成奇幻原画与 2.5D 概念图',
  },
  {
    id: 'multimodal_llm',
    labelZh: '新一代多模态自然语言',
    badgeZh: '共享 CLIP/VAE 去重',
    summaryZh: 'Krea 2 / Qwen-Image 自然语言叙事与中英文字海报底座，自动共享 Qwen3VL 与 VAE 免重复下载',
  },
  {
    id: 'controlnet_models',
    labelZh: 'ControlNet 精准控图权重',
    badgeZh: '一合一通吃',
    summaryZh: '单文件 Union ProMax 通吃姿态骨骼、线稿边缘、空间景深与涂鸦控图，搭配控图积木开箱即用',
  },
  {
    id: 'essential_kit',
    labelZh: '超分与防黑图增强微包',
    badgeZh: '黄金配套',
    summaryZh: '配齐保底档纯像素 4x 双超分模型与 SDXL FP16 防溢出黑图修复版 VAE',
  },
] as const;

export const SHARED_QWEN3VL_CLIP_ARTIFACT: CuratedModelArtifactFile = {
  artifactKey: 'clip/qwen3vl_4b_fp8_scaled.safetensors',
  subfolder: 'clip',
  filename: 'qwen3vl_4b_fp8_scaled.safetensors',
  sizeBytes: 5_242_467_968,
  sha256: '54bd5144df0bbc25dd6ccadfcb826b521445a1b06ae5a42570bdd2974ca87094',
  architecture: 'qwen3vl_4b',
  quantization: 'fp8_scaled',
  modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Krea-2/resolve/master/text_encoders/qwen3vl_4b_fp8_scaled.safetensors',
  domesticUrl:
    'https://hf-mirror.com/Comfy-Org/Krea-2/resolve/main/text_encoders/qwen3vl_4b_fp8_scaled.safetensors',
  fallbackUrl:
    'https://huggingface.co/Comfy-Org/Krea-2/resolve/main/text_encoders/qwen3vl_4b_fp8_scaled.safetensors',
  sharedAcrossPacks: true,
};

export const SHARED_QWEN_IMAGE_VAE_ARTIFACT: CuratedModelArtifactFile = {
  artifactKey: 'vae/qwen_image_vae.safetensors',
  subfolder: 'vae',
  filename: 'qwen_image_vae.safetensors',
  sizeBytes: 253_806_246,
  sha256: 'a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f',
  architecture: 'qwen_image_vae',
  quantization: 'bf16',
  modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Krea-2/resolve/master/vae/qwen_image_vae.safetensors',
  domesticUrl:
    'https://hf-mirror.com/Comfy-Org/Krea-2/resolve/main/vae/qwen_image_vae.safetensors',
  fallbackUrl:
    'https://huggingface.co/Comfy-Org/Krea-2/resolve/main/vae/qwen_image_vae.safetensors',
  sharedAcrossPacks: true,
};

function sumArtifactBytes(files: readonly CuratedModelArtifactFile[]): number {
  return files.reduce((acc, item) => acc + item.sizeBytes, 0);
}

const RAW_PACKS: readonly Omit<CuratedModelPackSpec, 'nominalTotalBytes'>[] = [
  {
    packId: 'illustrious_xl_v20',
    category: 'anime_illustration',
    titleZh: 'Illustrious XL v2.0 · 全能二次元旗舰',
    subtitleZh: '厚涂光影、精细人体与高稳定 Danbooru 标签响应的综合标杆底座',
    styleTagsZh: ['二次元首选', '厚涂氛围', '6G+ 丝滑'],
    arch: 'illustrious',
    minVramGbRecommended: 6,
    files: [
      {
        artifactKey: 'checkpoints/Illustrious-XL-v2.0.safetensors',
        subfolder: 'checkpoints',
        filename: 'Illustrious-XL-v2.0.safetensors',
        sizeBytes: Math.round(6.46 * GB),
        modelscopeUrl: 'https://www.modelscope.cn/models/OnomaAIResearch/Illustrious-XL-v2.0/resolve/master/Illustrious-XL-v2.0.safetensors',
        domesticUrl:
          'https://hf-mirror.com/OnomaAIResearch/Illustrious-XL-v2.0/resolve/main/Illustrious-XL-v2.0.safetensors',
        fallbackUrl:
          'https://huggingface.co/OnomaAIResearch/Illustrious-XL-v2.0/resolve/main/Illustrious-XL-v2.0.safetensors',
      },
    ],
    canvasBinding: {
      arch: 'illustrious',
      ckptName: 'Illustrious-XL-v2.0.safetensors',
      recommendedSteps: 24,
      recommendedCfg: 5.5,
      samplePromptZhOrTags:
        'masterpiece, best quality, ultra-detailed illustration, atmospheric lighting, 1girl, solo, windblown hair, twilight sky, glowing particles',
      sampleTags: [
        'masterpiece',
        'best quality',
        'ultra-detailed illustration',
        'atmospheric lighting',
        '1girl',
        'solo',
        'twilight sky',
      ],
    },
  },
  {
    packId: 'noobai_xl_v11',
    category: 'anime_illustration',
    titleZh: 'NoobAI-XL Eps v1.1 · 高上限同人/画师串神器',
    subtitleZh: '社区人气极高的进阶动漫底座，角色还原度、多画风融合与复杂构图表现突出',
    styleTagsZh: ['画师串强项', '角色同人', '高细节上限'],
    arch: 'illustrious',
    minVramGbRecommended: 6,
    files: [
      {
        artifactKey: 'checkpoints/NoobAI-XL-v1.1.safetensors',
        subfolder: 'checkpoints',
        filename: 'NoobAI-XL-v1.1.safetensors',
        sizeBytes: Math.round(6.46 * GB),
        domesticUrl:
          'https://hf-mirror.com/Laxhar/noobai-XL-1.1/resolve/main/NoobAI-XL-v1.1.safetensors',
        fallbackUrl:
          'https://huggingface.co/Laxhar/noobai-XL-1.1/resolve/main/NoobAI-XL-v1.1.safetensors',
      },
    ],
    canvasBinding: {
      arch: 'illustrious',
      ckptName: 'NoobAI-XL-v1.1.safetensors',
      recommendedSteps: 26,
      recommendedCfg: 5.0,
      samplePromptZhOrTags:
        'masterpiece, best quality, newest, absurdres, dynamic angle, 1girl, silver hair, starry night balcony, cinematic rim light',
      sampleTags: [
        'masterpiece',
        'best quality',
        'newest',
        'absurdres',
        'dynamic angle',
        '1girl',
        'starry night balcony',
      ],
    },
  },
  {
    packId: 'animagine_xl_40',
    category: 'anime_illustration',
    titleZh: 'Animagine XL 4.0 Opt · 清新日系赛璐璐番剧风',
    subtitleZh: '通透干净的日漫番剧色彩与新海诚式云海光影，新手零复杂调参即可直出壁纸',
    styleTagsZh: ['日系番剧', '赛璐璐清新', '新手友好'],
    arch: 'illustrious',
    minVramGbRecommended: 6,
    files: [
      {
        artifactKey: 'checkpoints/Animagine-XL-4.0-Opt.safetensors',
        subfolder: 'checkpoints',
        filename: 'Animagine-XL-4.0-Opt.safetensors',
        sizeBytes: Math.round(6.46 * GB),
        modelscopeUrl: 'https://www.modelscope.cn/models/cagliostrolab/animagine-xl-4.0/resolve/master/animagine-xl-4.0-opt.safetensors',
        domesticUrl:
          'https://hf-mirror.com/cagliostrolab/animagine-xl-4.0/resolve/main/animagine-xl-4.0-opt.safetensors',
        fallbackUrl:
          'https://huggingface.co/cagliostrolab/animagine-xl-4.0/resolve/main/animagine-xl-4.0-opt.safetensors',
      },
    ],
    canvasBinding: {
      arch: 'illustrious',
      ckptName: 'Animagine-XL-4.0-Opt.safetensors',
      recommendedSteps: 25,
      recommendedCfg: 5.0,
      samplePromptZhOrTags:
        'masterpiece, best quality, anime screencap, vibrant summer sky, cumulus clouds, 1girl, school uniform, seaside train station',
      sampleTags: [
        'masterpiece',
        'best quality',
        'anime screencap',
        'vibrant summer sky',
        'cumulus clouds',
        'seaside train station',
      ],
    },
  },
  {
    packId: 'juggernaut_xl_v11',
    category: 'photoreal_oriental',
    titleZh: 'Juggernaut XL v11 · 好莱坞电影写实全能王',
    subtitleZh: '全球装机量最高的商业摄影、电影剧照、建筑空间与产品写实底座，8G 卡免换页秒出',
    styleTagsZh: ['写实首选', '商业摄影', '电影剧照'],
    arch: 'illustrious',
    minVramGbRecommended: 6,
    files: [
      {
        artifactKey: 'checkpoints/Juggernaut-XL-v11.safetensors',
        subfolder: 'checkpoints',
        filename: 'Juggernaut-XL-v11.safetensors',
        sizeBytes: Math.round(6.62 * GB),
        modelscopeUrl: 'https://www.modelscope.cn/models/RunDiffusion/Juggernaut-XI-v11/resolve/master/Juggernaut-XI-byRunDiffusion.safetensors',
        domesticUrl:
          'https://hf-mirror.com/RunDiffusion/Juggernaut-XI-v11/resolve/main/Juggernaut-XI-byRunDiffusion.safetensors',
        fallbackUrl:
          'https://huggingface.co/RunDiffusion/Juggernaut-XI-v11/resolve/main/Juggernaut-XI-byRunDiffusion.safetensors',
      },
    ],
    canvasBinding: {
      arch: 'illustrious',
      ckptName: 'Juggernaut-XL-v11.safetensors',
      recommendedSteps: 26,
      recommendedCfg: 4.5,
      samplePromptZhOrTags:
        'cinematic film still, 35mm lens, natural golden hour sunlight, architectural glass atrium, shallow depth of field, Kodak Portra 400',
      sampleTags: [
        'cinematic film still',
        '35mm lens',
        'natural golden hour sunlight',
        'shallow depth of field',
        'Kodak Portra 400',
      ],
    },
  },
  {
    packId: 'realvis_xl_v50',
    category: 'photoreal_oriental',
    titleZh: 'RealVisXL V5.0 · 真实肤质人像与街拍标杆',
    subtitleZh: '专注毛孔级真实人像肤质、胶片自然光抓拍与时尚棚拍，告别 AI 塑料磨皮感',
    styleTagsZh: ['真实人像', '自然肤质', '胶片街拍'],
    arch: 'illustrious',
    minVramGbRecommended: 6,
    files: [
      {
        artifactKey: 'checkpoints/RealVisXL_V5.0_fp16.safetensors',
        subfolder: 'checkpoints',
        filename: 'RealVisXL_V5.0_fp16.safetensors',
        sizeBytes: Math.round(6.46 * GB),
        domesticUrl:
          'https://hf-mirror.com/SG161222/RealVisXL_V5.0/resolve/main/RealVisXL_V5.0_fp16.safetensors',
        fallbackUrl:
          'https://huggingface.co/SG161222/RealVisXL_V5.0/resolve/main/RealVisXL_V5.0_fp16.safetensors',
      },
    ],
    canvasBinding: {
      arch: 'illustrious',
      ckptName: 'RealVisXL_V5.0_fp16.safetensors',
      recommendedSteps: 25,
      recommendedCfg: 4.5,
      samplePromptZhOrTags:
        'raw candid portrait photo, 85mm f/1.4, soft window daylight, natural skin texture, subtle freckles, rainy cafe reflection',
      sampleTags: [
        'raw candid portrait photo',
        '85mm f/1.4',
        'soft window daylight',
        'natural skin texture',
      ],
    },
  },
  {
    packId: 'helloworld_xl_70',
    category: 'photoreal_oriental',
    titleZh: 'LEOSAM HelloWorld XL 7.0 · 东方审美与国风写实',
    subtitleZh: '国内社区口碑代表底座，针对亚洲人像骨相、汉服非遗、中式园林与人文纪实深度优化',
    styleTagsZh: ['东方国风', '汉服人像', '中式美学'],
    arch: 'illustrious',
    minVramGbRecommended: 6,
    files: [
      {
        artifactKey: 'checkpoints/LEOSAM_HelloWorldXL_v7.0.safetensors',
        subfolder: 'checkpoints',
        filename: 'LEOSAM_HelloWorldXL_v7.0.safetensors',
        sizeBytes: Math.round(6.46 * GB),
        domesticUrl:
          'https://hf-mirror.com/LEOSAM/HelloWorld_XL/resolve/main/leosamsHelloworldXL_helloworldXL70.safetensors',
        fallbackUrl:
          'https://huggingface.co/LEOSAM/HelloWorld_XL/resolve/main/leosamsHelloworldXL_helloworldXL70.safetensors',
      },
    ],
    canvasBinding: {
      arch: 'illustrious',
      ckptName: 'LEOSAM_HelloWorldXL_v7.0.safetensors',
      recommendedSteps: 26,
      recommendedCfg: 5.0,
      samplePromptZhOrTags:
        'masterpiece, photorealistic, traditional Chinese hanfu, misty Jiangnan courtyard, warm paper lantern glow, delicate embroidery, 85mm portrait',
      sampleTags: [
        'photorealistic',
        'traditional Chinese hanfu',
        'misty Jiangnan courtyard',
        'warm paper lantern glow',
      ],
    },
  },
  {
    packId: 'dreamshaper_xl_lightning',
    category: 'fast_concept',
    titleZh: 'DreamShaper XL Lightning · 极速奇幻原画与概念设计',
    subtitleZh: '6~8 步闪电出图，兼顾奇幻游戏场景、国风厚涂与 2.5D 概念草图，低显存轻薄本利器',
    styleTagsZh: ['6步闪电出图', '游戏原画', '轻薄本友好'],
    arch: 'illustrious',
    minVramGbRecommended: 6,
    files: [
      {
        artifactKey: 'checkpoints/DreamShaperXL_Lightning.safetensors',
        subfolder: 'checkpoints',
        filename: 'DreamShaperXL_Lightning.safetensors',
        sizeBytes: Math.round(6.46 * GB),
        domesticUrl:
          'https://hf-mirror.com/Lykon/dreamshaper-xl-v2-turbo/resolve/main/DreamShaperXL_Turbo_v2_1.safetensors',
        fallbackUrl:
          'https://huggingface.co/Lykon/dreamshaper-xl-v2-turbo/resolve/main/DreamShaperXL_Turbo_v2_1.safetensors',
      },
    ],
    canvasBinding: {
      arch: 'illustrious',
      ckptName: 'DreamShaperXL_Lightning.safetensors',
      recommendedSteps: 8,
      recommendedCfg: 2.0,
      samplePromptZhOrTags:
        'epic fantasy concept art, floating celestial library, volumetric sunbeams, intricate golden clockwork, painterly detail',
      sampleTags: [
        'epic fantasy concept art',
        'floating celestial library',
        'volumetric sunbeams',
        'painterly detail',
      ],
    },
  },
  {
    packId: 'krea2_turbo_nvfp4',
    category: 'multimodal_llm',
    titleZh: 'Krea 2 Turbo (NVFP4) · RTX 50系硬件加速写真',
    subtitleZh: '专为 NVIDIA Blackwell (RTX 5070/5080/5090) 打造的 4-bit 硬件加速自然语言电影写真三件套',
    styleTagsZh: ['RTX 50系专享', '自然语言直输', '8G可跑1080p'],
    arch: 'krea2',
    minVramGbRecommended: 8,
    requiresBlackwellNvfp4: true,
    sourceVerificationStatus: 'verified',
    files: [
      {
        artifactKey: 'unet/krea2_turbo_nvfp4.safetensors',
        subfolder: 'unet',
        filename: 'krea2_turbo_nvfp4.safetensors',
        sizeBytes: 7_673_668_448,
        sha256: '61527003b2d537055494d01bc8efe51d6e86e64192ba23e3721a5647231fe394',
        architecture: 'krea2',
        quantization: 'nvfp4',
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Krea-2/resolve/master/diffusion_models/krea2_turbo_nvfp4.safetensors',
        domesticUrl:
          'https://hf-mirror.com/Comfy-Org/Krea-2/resolve/main/diffusion_models/krea2_turbo_nvfp4.safetensors',
        fallbackUrl:
          'https://huggingface.co/Comfy-Org/Krea-2/resolve/main/diffusion_models/krea2_turbo_nvfp4.safetensors',
      },
      SHARED_QWEN3VL_CLIP_ARTIFACT,
      SHARED_QWEN_IMAGE_VAE_ARTIFACT,
    ],
    canvasBinding: {
      arch: 'krea2',
      unetName: 'krea2_turbo_nvfp4.safetensors',
      weightDtype: 'default',
      clipName: 'qwen3vl_4b_fp8_scaled.safetensors',
      vaeName: 'qwen_image_vae.safetensors',
      recommendedSteps: 12,
      recommendedCfg: 1.0,
      samplePromptZhOrTags:
        '电影感实拍特写，雨夜霓虹街角咖啡馆橱窗，柔和暖黄钨丝灯光映照在玻璃水珠上，浅景深自然虚化，胶片颗粒质感',
    },
  },
  {
    packId: 'krea2_turbo_gguf_q4km',
    category: 'multimodal_llm',
    titleZh: 'Krea 2 Turbo (GGUF Q4_K_M) · 6G/8G 全显卡低显存量化版',
    subtitleZh:
      '专为 6G/8G 主流显卡（RTX 30/40系、AMD RX 6000/7000系）打造的 GGUF 4-bit 量化多模态底座，与 Krea 2 共享 CLIP/VAE（需启用 ComfyUI-GGUF 扩展）',
    styleTagsZh: ['6G/8G全卡可跑', 'GGUF Q4量化', '共享CLIP免重下'],
    arch: 'krea2',
    minVramGbRecommended: 6,
    requiresCustomNodeId: 'comfyui_gguf',
    sourceVerificationStatus: 'verified',
    files: [
      {
        artifactKey: 'unet/krea2_turbo_q4_k_m.gguf',
        subfolder: 'unet',
        filename: 'krea2_turbo_q4_k_m.gguf',
        sizeBytes: 7_486_289_184,
        sha256: 'bc12f539de7a7a6ddf9bac17ec6e5bfecd42c3517190f491131d8464a1034b40',
        architecture: 'krea2',
        quantization: 'gguf_q4_k_m',
        modelscopeUrl: 'https://www.modelscope.cn/models/vantagewithai/Krea-2-Turbo-GGUF/resolve/master/krea2_turbo-Q4_K_M.gguf',
        domesticUrl:
          'https://hf-mirror.com/vantagewithai/Krea-2-Turbo-GGUF/resolve/main/krea2_turbo-Q4_K_M.gguf',
        fallbackUrl:
          'https://huggingface.co/vantagewithai/Krea-2-Turbo-GGUF/resolve/main/krea2_turbo-Q4_K_M.gguf',
      },
      SHARED_QWEN3VL_CLIP_ARTIFACT,
      SHARED_QWEN_IMAGE_VAE_ARTIFACT,
    ],
    canvasBinding: {
      arch: 'krea2',
      unetName: 'krea2_turbo_q4_k_m.gguf',
      weightDtype: 'default',
      clipName: 'qwen3vl_4b_fp8_scaled.safetensors',
      vaeName: 'qwen_image_vae.safetensors',
      recommendedSteps: 12,
      recommendedCfg: 1.0,
      samplePromptZhOrTags:
        '电影级雨夜霓虹街角咖啡馆特写，暖黄钨丝灯光透过雨滴玻璃形成柔和焦外散景，35mm胶片颗粒质感',
    },
  },
  {
    packId: 'krea2_turbo_fp8',
    category: 'multimodal_llm',
    titleZh: 'Krea 2 Turbo (FP8) · 满血自然语言电影光影',
    subtitleZh: '面向 RX 9070 XT 16G 与 12G+ N卡的满血自然语言美学底座（B站 @黑鹤001 同款热门生态）',
    styleTagsZh: ['16G满血旗舰', '电影级光影', '黑鹤同款体系'],
    arch: 'krea2',
    minVramGbRecommended: 12,
    sourceVerificationStatus: 'verified',
    files: [
      {
        artifactKey: 'unet/krea2_turbo_fp8_scaled.safetensors',
        subfolder: 'unet',
        filename: 'krea2_turbo_fp8_scaled.safetensors',
        sizeBytes: 13_141_730_784,
        sha256: 'eb4dd8c612cfd10f64f25b057e6e6bbcb5737c94a7372177e456dbf7579502f1',
        architecture: 'krea2',
        quantization: 'fp8_scaled',
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Krea-2/resolve/master/diffusion_models/krea2_turbo_fp8_scaled.safetensors',
        domesticUrl:
          'https://hf-mirror.com/Comfy-Org/Krea-2/resolve/main/diffusion_models/krea2_turbo_fp8_scaled.safetensors',
        fallbackUrl:
          'https://huggingface.co/Comfy-Org/Krea-2/resolve/main/diffusion_models/krea2_turbo_fp8_scaled.safetensors',
      },
      SHARED_QWEN3VL_CLIP_ARTIFACT,
      SHARED_QWEN_IMAGE_VAE_ARTIFACT,
    ],
    canvasBinding: {
      arch: 'krea2',
      unetName: 'krea2_turbo_fp8_scaled.safetensors',
      weightDtype: 'default',
      clipName: 'qwen3vl_4b_fp8_scaled.safetensors',
      vaeName: 'qwen_image_vae.safetensors',
      recommendedSteps: 12,
      recommendedCfg: 1.0,
      samplePromptZhOrTags:
        '打破次元壁电影感光影写真，晨雾穿过古老红杉林的丁达尔体积光，35mm定焦镜头，胶片层次与细腻明暗过渡',
    },
  },
  {
    packId: 'qwen_image_fp8',
    category: 'multimodal_llm',
    titleZh: 'Qwen-Image (FP8) · 原生中文海报与精准文字渲染',
    subtitleZh: '与 Krea 2 零字节共享 Qwen3VL CLIP 与 VAE，擅长复杂中文提示词理解、电商海报与中英文字直出',
    styleTagsZh: ['中文文字渲染', '海报排版', '共享CLIP免重下'],
    arch: 'krea2',
    minVramGbRecommended: 12,
    files: [
      {
        artifactKey: 'unet/qwen_image_fp8_e4m3fn.safetensors',
        subfolder: 'unet',
        filename: 'qwen_image_fp8_e4m3fn.safetensors',
        sizeBytes: 20_430_635_136,
        sha256: '98763a127701eb6fb59096f7742cb3aa7d64ed510b9f4e882d8351f8176e3ce3',
        architecture: 'qwen_image',
        quantization: 'fp8_e4m3fn',
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Qwen-Image_ComfyUI/resolve/master/split_files/diffusion_models/qwen_image_fp8_e4m3fn.safetensors',
        domesticUrl:
          'https://hf-mirror.com/Comfy-Org/Qwen-Image_ComfyUI/resolve/main/split_files/diffusion_models/qwen_image_fp8_e4m3fn.safetensors',
        fallbackUrl:
          'https://huggingface.co/Comfy-Org/Qwen-Image_ComfyUI/resolve/main/split_files/diffusion_models/qwen_image_fp8_e4m3fn.safetensors',
      },
      SHARED_QWEN3VL_CLIP_ARTIFACT,
      SHARED_QWEN_IMAGE_VAE_ARTIFACT,
    ],
    canvasBinding: {
      arch: 'krea2',
      unetName: 'qwen_image_fp8_e4m3fn.safetensors',
      weightDtype: 'fp8_e4m3fn',
      clipName: 'qwen3vl_4b_fp8_scaled.safetensors',
      vaeName: 'qwen_image_vae.safetensors',
      recommendedSteps: 16,
      recommendedCfg: 1.0,
      samplePromptZhOrTags:
        '国潮复古咖啡馆主题海报，木质招牌上清晰写着书法字「山海咖啡 · 晨光特调」，暖色晨光与手冲壶蒸汽细节',
    },
  },
  {
    packId: 'controlnet_union_sdxl_promax',
    category: 'controlnet_models',
    titleZh: 'ControlNet Union ProMax (SDXL 一合一全能控图)',
    subtitleZh: '单个 .safetensors 通吃 Illustrious / NoobAI / Juggernaut 的骨骼姿态、Canny 线稿、景深与涂鸦控图',
    styleTagsZh: ['一合一控图', '骨骼/线稿/景深', 'SDXL全系列通用'],
    arch: 'illustrious',
    minVramGbRecommended: 6,
    files: [
      {
        artifactKey: 'controlnet/controlnet-union-sdxl-promax.safetensors',
        subfolder: 'controlnet',
        filename: 'controlnet-union-sdxl-promax.safetensors',
        sizeBytes: Math.round(2.51 * GB),
        modelscopeUrl: 'https://www.modelscope.cn/models/AI-ModelScope/controlnet-union-sdxl-1.0/resolve/master/diffusion_pytorch_model_promax.safetensors',
        domesticUrl:
          'https://hf-mirror.com/xinsir/controlnet-union-sdxl-1.0/resolve/main/diffusion_pytorch_model_promax.safetensors',
        fallbackUrl:
          'https://huggingface.co/xinsir/controlnet-union-sdxl-1.0/resolve/main/diffusion_pytorch_model_promax.safetensors',
      },
    ],
  },
  {
    packId: 'controlnet_union_krea_flux_fp8',
    category: 'controlnet_models',
    titleZh: 'Union ControlNet Pro FP8（Krea 2 上游待确认·暂缓推荐）',
    subtitleZh: '当前上游仓库仅提供 FLUX.1-dev 架构权重，尚未确认官方 Krea 2 专属 ControlNet 实体与摘要，已暂缓自动推荐',
    styleTagsZh: ['暂缓推荐', '上游待确认'],
    arch: 'krea2',
    minVramGbRecommended: 12,
    sourceVerificationStatus: 'unverified_paused',
    recommendationPaused: true,
    files: [
      {
        artifactKey: 'controlnet/flux-krea-union-controlnet-fp8.safetensors',
        subfolder: 'controlnet',
        filename: 'flux-krea-union-controlnet-fp8.safetensors',
        sizeBytes: Math.round(2.85 * GB),
        modelscopeUrl: 'https://www.modelscope.cn/models/AI-ModelScope/FLUX.1-dev-ControlNet-Union-Pro/resolve/master/diffusion_pytorch_model.safetensors',
        domesticUrl:
          'https://hf-mirror.com/Shakker-Labs/FLUX.1-dev-ControlNet-Union-Pro/resolve/main/diffusion_pytorch_model.safetensors',
        fallbackUrl:
          'https://huggingface.co/Shakker-Labs/FLUX.1-dev-ControlNet-Union-Pro/resolve/main/diffusion_pytorch_model.safetensors',
      },
    ],
  },
  {
    packId: 'essential_upscale_vae_kit',
    category: 'essential_kit',
    titleZh: '4x 超分双模型 + SDXL 防黑图 VAE 增强微包',
    subtitleZh: '含 4x-UltraSharp（写实超分）、4x-AnimeSharp（二次元超分）与 sdxl_vae_fp16fix（防溢出黑图）',
    styleTagsZh: ['保底档超分必备', '防SDXL黑图', '轻量469MB'],
    arch: 'universal',
    minVramGbRecommended: 4,
    files: [
      {
        artifactKey: 'upscale_models/4x-UltraSharp.safetensors',
        subfolder: 'upscale_models',
        filename: '4x-UltraSharp.safetensors',
        sizeBytes: 67 * MB,
        domesticUrl:
          'https://hf-mirror.com/Kim2091/UltraSharp/resolve/main/4x-UltraSharp.safetensors',
        fallbackUrl:
          'https://huggingface.co/Kim2091/UltraSharp/resolve/main/4x-UltraSharp.safetensors',
      },
      {
        artifactKey: 'upscale_models/4x-AnimeSharp.safetensors',
        subfolder: 'upscale_models',
        filename: '4x-AnimeSharp.safetensors',
        sizeBytes: 67 * MB,
        domesticUrl:
          'https://hf-mirror.com/Kim2091/AnimeSharp/resolve/main/4x-AnimeSharp.safetensors',
        fallbackUrl:
          'https://huggingface.co/Kim2091/AnimeSharp/resolve/main/4x-AnimeSharp.safetensors',
      },
      {
        artifactKey: 'vae/sdxl_vae_fp16fix.safetensors',
        subfolder: 'vae',
        filename: 'sdxl_vae_fp16fix.safetensors',
        sizeBytes: 335 * MB,
        modelscopeUrl: 'https://www.modelscope.cn/models/madebyollin/sdxl-vae-fp16-fix/resolve/master/sdxl.vae.safetensors',
        domesticUrl:
          'https://hf-mirror.com/madebyollin/sdxl-vae-fp16-fix/resolve/main/sdxl.vae.safetensors',
        fallbackUrl:
          'https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/main/sdxl.vae.safetensors',
      },
    ],
  },
  {
    packId: 'qwen_image_edit_fp8',
    category: 'multimodal_llm',
    arch: 'krea2',
    minVramGbRecommended: 12,
    sourceVerificationStatus: 'verified',
    titleZh: 'Qwen Image Edit 2509 FP8',
    subtitleZh: '与 Krea 2 共用文本编码器和 VAE，适合指令改图',
    styleTagsZh: ['指令改图'],
    files: [
      {
        artifactKey: 'unet/qwen_image_edit_2509_fp8_e4m3fn.safetensors',
        subfolder: 'unet', filename: 'qwen_image_edit_2509_fp8_e4m3fn.safetensors',
        sizeBytes: 20_430_698_424,
        sha256: '318568f61951ab9da21100c7b896e3c1da67f0d2efad6421545e022cfaa2b2b4',
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Qwen-Image-Edit_ComfyUI/resolve/master/split_files/diffusion_models/qwen_image_edit_2509_fp8_e4m3fn.safetensors',
        domesticUrl: 'https://hf-mirror.com/Comfy-Org/Qwen-Image-Edit_ComfyUI/resolve/main/split_files/diffusion_models/qwen_image_edit_2509_fp8_e4m3fn.safetensors',
        fallbackUrl: 'https://huggingface.co/Comfy-Org/Qwen-Image-Edit_ComfyUI/resolve/main/split_files/diffusion_models/qwen_image_edit_2509_fp8_e4m3fn.safetensors',
      },
      SHARED_QWEN3VL_CLIP_ARTIFACT,
      SHARED_QWEN_IMAGE_VAE_ARTIFACT,
    ],
    canvasBinding: {
      arch: 'krea2', unetName: 'qwen_image_edit_2509_fp8_e4m3fn.safetensors', weightDtype: 'default',
      clipName: SHARED_QWEN3VL_CLIP_ARTIFACT.filename, vaeName: SHARED_QWEN_IMAGE_VAE_ARTIFACT.filename,
      recommendedSteps: 20, recommendedCfg: 1, samplePromptZhOrTags: '保持主体，改为暖色黄昏光线',
    },
  },
  {
    packId: 'qwen_image_edit_gguf_q4km',
    category: 'multimodal_llm',
    arch: 'krea2',
    minVramGbRecommended: 6,
    requiresCustomNodeId: 'comfyui_gguf',
    sourceVerificationStatus: 'verified',
    titleZh: 'Qwen Image Edit GGUF Q4_K_M',
    subtitleZh: '低显存量化指令改图，复用 Krea 2 编码器与 VAE',
    styleTagsZh: ['低显存改图'],
    files: [
      {
        artifactKey: 'unet/Qwen_Image_Edit-Q4_K_M.gguf',
        subfolder: 'unet', filename: 'Qwen_Image_Edit-Q4_K_M.gguf',
        sizeBytes: 13_065_746_976,
        sha256: '52fde8590c26b361158bf40c573cc18805c65279cdd86fb38710863771c8eaf0',
        modelscopeUrl: 'https://www.modelscope.cn/models/QuantStack/Qwen-Image-Edit-GGUF/resolve/master/Qwen_Image_Edit-Q4_K_M.gguf',
        domesticUrl: 'https://hf-mirror.com/QuantStack/Qwen-Image-Edit-GGUF/resolve/main/Qwen_Image_Edit-Q4_K_M.gguf',
        fallbackUrl: 'https://huggingface.co/QuantStack/Qwen-Image-Edit-GGUF/resolve/main/Qwen_Image_Edit-Q4_K_M.gguf',
      },
      SHARED_QWEN3VL_CLIP_ARTIFACT,
      SHARED_QWEN_IMAGE_VAE_ARTIFACT,
    ],
    canvasBinding: {
      arch: 'krea2', unetName: 'Qwen_Image_Edit-Q4_K_M.gguf', weightDtype: 'default',
      clipName: SHARED_QWEN3VL_CLIP_ARTIFACT.filename, vaeName: SHARED_QWEN_IMAGE_VAE_ARTIFACT.filename,
      recommendedSteps: 20, recommendedCfg: 1, samplePromptZhOrTags: '保持主体，改为暖色黄昏光线',
    },
  },
  {
    packId: 'ipadapter_plus_sdxl_kit',
    category: 'controlnet_models',
    arch: 'illustrious',
    minVramGbRecommended: 6,
    requiresCustomNodeId: 'comfyui_ipadapter_plus',
    sourceVerificationStatus: 'verified',
    titleZh: 'IPAdapter Plus SDXL 角色套件',
    subtitleZh: '含视觉编码器、面部与风格两套权重',
    styleTagsZh: ['角色一致性'],
    files: [
      {
        artifactKey: 'clip_vision/CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors',
        subfolder: 'clip_vision', filename: 'CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors',
        sizeBytes: 1_264_219_396, sharedAcrossPacks: true,
        sha256: '64a7ef761bfccbadbaa3da77366aac4185a6c58fa5de5f589b42a65bcc21f161',
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/master/split_files/clip_vision/clip_vision_h.safetensors',
        domesticUrl: 'https://hf-mirror.com/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/main/split_files/clip_vision/clip_vision_h.safetensors',
        fallbackUrl: 'https://huggingface.co/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/main/split_files/clip_vision/clip_vision_h.safetensors',
      },
      {
        artifactKey: 'ipadapter/ip-adapter-plus-face_sdxl_vit-h.safetensors',
        subfolder: 'ipadapter', filename: 'ip-adapter-plus-face_sdxl_vit-h.safetensors',
        sizeBytes: 847_517_512,
        sha256: '677ad8860204f7d0bfba12d29e6c31ded9beefdf3e4bbd102518357d31a292c1',
        modelscopeUrl: 'https://www.modelscope.cn/models/AI-ModelScope/IP-Adapter/resolve/master/sdxl_models/ip-adapter-plus-face_sdxl_vit-h.safetensors',
        domesticUrl: 'https://hf-mirror.com/h94/IP-Adapter/resolve/main/sdxl_models/ip-adapter-plus-face_sdxl_vit-h.safetensors',
        fallbackUrl: 'https://huggingface.co/h94/IP-Adapter/resolve/main/sdxl_models/ip-adapter-plus-face_sdxl_vit-h.safetensors',
      },
      {
        artifactKey: 'ipadapter/ip-adapter-plus_sdxl_vit-h.safetensors',
        subfolder: 'ipadapter', filename: 'ip-adapter-plus_sdxl_vit-h.safetensors',
        sizeBytes: 847_517_512,
        sha256: '3f5062b8400c94b7159665b21ba5c62acdcd7682262743d7f2aefedef00e6581',
        modelscopeUrl: 'https://www.modelscope.cn/models/AI-ModelScope/IP-Adapter/resolve/master/sdxl_models/ip-adapter-plus_sdxl_vit-h.safetensors',
        domesticUrl: 'https://hf-mirror.com/h94/IP-Adapter/resolve/main/sdxl_models/ip-adapter-plus_sdxl_vit-h.safetensors',
        fallbackUrl: 'https://huggingface.co/h94/IP-Adapter/resolve/main/sdxl_models/ip-adapter-plus_sdxl_vit-h.safetensors',
      },
    ],
  },
  {
    packId: 'wan21_flf2v_720p_14b_fp8',
    category: 'essential_kit',
    arch: 'universal',
    minVramGbRecommended: 24,
    sourceVerificationStatus: 'verified',
    titleZh: 'Wan 2.1 FLF2V 720p 14B FP8 · 权重包',
    subtitleZh: 'Apache-2.0；首尾帧专用权重。仅交付模型，不代表已通过本机显存或渲染验收。',
    styleTagsZh: ['视频', '720p', '待真机验证'],
    files: [
      {
        artifactKey: 'unet/wan2.1_flf2v_720p_14B_fp8_e4m3fn.safetensors', subfolder: 'unet', filename: 'wan2.1_flf2v_720p_14B_fp8_e4m3fn.safetensors',
        sizeBytes: 16397952536, sha256: 'd68ca694a695274e48e00974128337e06e497d95a1dc09e86fd2a01a405f455f',
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/master/split_files/diffusion_models/wan2.1_flf2v_720p_14B_fp8_e4m3fn.safetensors',
        domesticUrl: 'https://hf-mirror.com/Comfy-Org/Wan-2.1/resolve/main/split_files/diffusion_models/wan2.1_flf2v_720p_14B_fp8_e4m3fn.safetensors',
        fallbackUrl: 'https://huggingface.co/Comfy-Org/Wan-2.1/resolve/main/split_files/diffusion_models/wan2.1_flf2v_720p_14B_fp8_e4m3fn.safetensors',
      },
      {
        artifactKey: 'clip/umt5_xxl_fp8_e4m3fn_scaled.safetensors', subfolder: 'clip', filename: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        sizeBytes: 6735906897, sha256: 'c3355d30191f1f066b26d93fba017ae9809dce6c627dda5f6a66eaa651204f68', sharedAcrossPacks: true,
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/master/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        domesticUrl: 'https://hf-mirror.com/Comfy-Org/Wan-2.1/resolve/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        fallbackUrl: 'https://huggingface.co/Comfy-Org/Wan-2.1/resolve/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
      },
      {
        artifactKey: 'vae/wan_2.1_vae.safetensors', subfolder: 'vae', filename: 'wan_2.1_vae.safetensors',
        sizeBytes: 253815318, sha256: '2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b',
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/master/split_files/vae/wan_2.1_vae.safetensors',
        domesticUrl: 'https://hf-mirror.com/Comfy-Org/Wan-2.1/resolve/main/split_files/vae/wan_2.1_vae.safetensors',
        fallbackUrl: 'https://huggingface.co/Comfy-Org/Wan-2.1/resolve/main/split_files/vae/wan_2.1_vae.safetensors',
      },
      {
        artifactKey: 'clip_vision/CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors', subfolder: 'clip_vision', filename: 'CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors',
        sizeBytes: 1264219396, sha256: '64a7ef761bfccbadbaa3da77366aac4185a6c58fa5de5f589b42a65bcc21f161', sharedAcrossPacks: true,
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/master/split_files/clip_vision/clip_vision_h.safetensors',
        domesticUrl: 'https://hf-mirror.com/Comfy-Org/Wan-2.1/resolve/main/split_files/clip_vision/clip_vision_h.safetensors',
        fallbackUrl: 'https://huggingface.co/Comfy-Org/Wan-2.1/resolve/main/split_files/clip_vision/clip_vision_h.safetensors',
      },
    ],
  },
  {
    packId: 'wan22_ti2v_5b_fp16',
    category: 'essential_kit',
    arch: 'universal',
    minVramGbRecommended: 24,
    sourceVerificationStatus: 'verified',
    titleZh: 'Wan 2.2 TI2V 5B FP16 · 权重包',
    subtitleZh: 'Apache-2.0；首帧档，不是首尾帧或 8G 量化档。仅交付模型。',
    styleTagsZh: ['视频', '仅首帧', '待真机验证'],
    files: [
      {
        artifactKey: 'unet/wan2.2_ti2v_5B_fp16.safetensors', subfolder: 'unet', filename: 'wan2.2_ti2v_5B_fp16.safetensors',
        sizeBytes: 9999658848, sha256: '456f901338bd9eadbded3828b819109a9b68e8a525ca5cf8d0049a69fcfeca1e',
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/master/split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors',
        domesticUrl: 'https://hf-mirror.com/Comfy-Org/Wan-2.2/resolve/main/split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors',
        fallbackUrl: 'https://huggingface.co/Comfy-Org/Wan-2.2/resolve/main/split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors',
      },
      {
        artifactKey: 'clip/umt5_xxl_fp8_e4m3fn_scaled.safetensors', subfolder: 'clip', filename: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        sizeBytes: 6735906897, sha256: 'c3355d30191f1f066b26d93fba017ae9809dce6c627dda5f6a66eaa651204f68', sharedAcrossPacks: true,
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Wan_2.1_ComfyUI_repackaged/resolve/master/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        domesticUrl: 'https://hf-mirror.com/Comfy-Org/Wan-2.1/resolve/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        fallbackUrl: 'https://huggingface.co/Comfy-Org/Wan-2.1/resolve/main/split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
      },
      {
        artifactKey: 'vae/wan2.2_vae.safetensors', subfolder: 'vae', filename: 'wan2.2_vae.safetensors',
        sizeBytes: 1409400960, sha256: 'e40321bd36b9709991dae2530eb4ac303dd168276980d3e9bc4b6e2b75fed156',
        modelscopeUrl: 'https://www.modelscope.cn/models/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/master/split_files/vae/wan2.2_vae.safetensors',
        domesticUrl: 'https://hf-mirror.com/Comfy-Org/Wan-2.2/resolve/main/split_files/vae/wan2.2_vae.safetensors',
        fallbackUrl: 'https://huggingface.co/Comfy-Org/Wan-2.2/resolve/main/split_files/vae/wan2.2_vae.safetensors',
      },
    ],
  },
  {
    packId: 'controlnet_union_flux1_pro2',
    category: 'controlnet_models',
    arch: 'flux',
    minVramGbRecommended: 12,
    sourceVerificationStatus: 'verified',
    titleZh: 'FLUX.1 ControlNet Union Pro 2.0',
    subtitleZh: '仅用于 FLUX.1 的结构引导',
    styleTagsZh: ['结构引导'],
    files: [
      {
        artifactKey: 'controlnet/flux1-controlnet-union-pro-2.0.safetensors',
        subfolder: 'controlnet', filename: 'flux1-controlnet-union-pro-2.0.safetensors',
        sizeBytes: 4_281_779_224,
        sha256: '9d03f63f36206bab2f36aed5cfedc8693c2881397534e9d5f9ae9a0a41362517',
        domesticUrl: 'https://hf-mirror.com/Shakker-Labs/FLUX.1-dev-ControlNet-Union-Pro-2.0/resolve/main/diffusion_pytorch_model.safetensors',
        fallbackUrl: 'https://huggingface.co/Shakker-Labs/FLUX.1-dev-ControlNet-Union-Pro-2.0/resolve/main/diffusion_pytorch_model.safetensors',
      },
    ],
  },
];

export const CURATED_BASE_MODEL_PACKS: readonly CuratedModelPackSpec[] = RAW_PACKS.map((spec) => ({
  ...spec,
  nominalTotalBytes: sumArtifactBytes(spec.files),
}));

export const CURATED_BASE_MODEL_PACK_MAP: Readonly<
  Record<BootstrapModelPackId, CuratedModelPackSpec>
> = Object.fromEntries(CURATED_BASE_MODEL_PACKS.map((p) => [p.packId, p])) as Record<
  BootstrapModelPackId,
  CuratedModelPackSpec
>;

export function isBootstrapModelPackId(value: unknown): value is BootstrapModelPackId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CURATED_BASE_MODEL_PACK_MAP, value);
}

/**
 * Evaluates how well a curated base model pack fits the detected local GPU and whether it should
 * be highlighted in the default "Recommended for Your GPU" view.
 */
export function evaluatePackGpuFit(
  pack: CuratedModelPackSpec,
  gpu: DetectedGpuHardwareInfo,
): {
  readonly fitBadgeKind: PackGpuFitBadgeKind;
  readonly fitBadgeZh: string;
  readonly defaultRecommended: boolean;
} {
  if (pack.recommendationPaused || pack.sourceVerificationStatus === 'unverified_paused') {
    return {
      fitBadgeKind: 'swap_warning',
      fitBadgeZh: '暂缓推荐（上游架构与摘要待核验）',
      defaultRecommended: false,
    };
  }
  const vramGb = gpu.vramTotalBytes > 0 ? gpu.vramTotalBytes / GB : 8;
  const inferredArch = inferGpuArchitectureDetails({
    vendor: gpu.vendor,
    modelName: gpu.modelName,
    vramTotalBytes: gpu.vramTotalBytes,
    ...(gpu.computeCapability ? { computeCapability: gpu.computeCapability } : {}),
    isBlackwellSm120: gpu.isBlackwellSm120,
    isRdna3Or4: gpu.isRdna3Or4,
    ...(gpu.archFamily ? { explicitArchFamily: gpu.archFamily } : {}),
  });
  const archFamily = gpu.archFamily ?? inferredArch.archFamily;
  const supportsNativeFp8 =
    typeof gpu.supportsNativeFp8 === 'boolean'
      ? gpu.supportsNativeFp8
      : inferredArch.supportsNativeFp8;
  const tightPagefile =
    typeof gpu.pagefileTotalBytes === 'number' &&
    gpu.pagefileTotalBytes > 0 &&
    gpu.pagefileTotalBytes < 12 * GB;
  const isAmpereOrTuring = archFamily === 'nvidia_ampere' || archFamily === 'nvidia_turing';

  if (pack.packId === 'essential_upscale_vae_kit') {
    return {
      fitBadgeKind: 'recommended_best',
      fitBadgeZh: '必备增强 · 全显卡通用',
      defaultRecommended: true,
    };
  }

  if (pack.packId === 'controlnet_union_sdxl_promax') {
    return {
      fitBadgeKind: 'recommended_best',
      fitBadgeZh: '一合一通吃线稿/骨骼/景深 · 6G+ 可跑',
      defaultRecommended: false,
    };
  }

  if (pack.packId === 'controlnet_union_krea_flux_fp8') {
    if (vramGb >= 11.5) {
      return {
        fitBadgeKind: 'smooth_fit',
        fitBadgeZh: '12G+ 多模态一合一精准控图',
        defaultRecommended: false,
      };
    }
    return {
      fitBadgeKind: 'swap_warning',
      fitBadgeZh: '建议 >=12G 显存开启多模态控图',
      defaultRecommended: false,
    };
  }

  if (pack.requiresBlackwellNvfp4) {
    if (gpu.vendor === 'nvidia' && gpu.isBlackwellSm120) {
      return {
        fitBadgeKind: 'recommended_best',
        fitBadgeZh: 'RTX 50系 NVFP4 硬件加速首选',
        defaultRecommended: true,
      };
    }
    return {
      fitBadgeKind: 'blackwell_exclusive',
      fitBadgeZh: '需 RTX 50系 Blackwell 架构支持',
      defaultRecommended: false,
    };
  }

  if (pack.packId === 'krea2_turbo_gguf_q4km') {
    if (gpu.vendor === 'nvidia' && gpu.isBlackwellSm120) {
      return {
        fitBadgeKind: 'smooth_fit',
        fitBadgeZh: '可选 GGUF Q4 量化（50系推荐优先选 NVFP4）',
        defaultRecommended: false,
      };
    }
    if (isAmpereOrTuring && vramGb >= 5.8) {
      const genTag = archFamily === 'nvidia_ampere' ? '30系' : '20/16系';
      if (vramGb >= 11.5) {
        return {
          fitBadgeKind: 'recommended_best',
          fitBadgeZh: `${genTag}无原生 FP8 硬件加速，GGUF Q4 往往更轻快 · 需启用 ComfyUI-GGUF`,
          defaultRecommended: false,
        };
      }
      return {
        fitBadgeKind: 'recommended_best',
        fitBadgeZh: `6G/8G 且${genTag}无原生 FP8 硬件加速，GGUF Q4 更轻快 · 需启用 ComfyUI-GGUF`,
        defaultRecommended: false,
      };
    }
    if (archFamily === 'intel_arc_xpu' && vramGb >= 7.5) {
      return {
        fitBadgeKind: 'recommended_best',
        fitBadgeZh: 'Intel Arc 独显优选 GGUF Q4 量化 · 需启用 ComfyUI-GGUF',
        defaultRecommended: false,
      };
    }
    if (vramGb >= 5.8 && vramGb < 11.5) {
      return {
        fitBadgeKind: 'recommended_best',
        fitBadgeZh: '6G/8G 跑多模态首选 · 需启用 ComfyUI-GGUF',
        defaultRecommended: false,
      };
    }
    if (vramGb >= 11.5) {
      return {
        fitBadgeKind: 'smooth_fit',
        fitBadgeZh:
          vramGb >= 22
            ? '极省显存备用版（24G+ 推荐直选 FP8 全驻留满血版）'
            : !supportsNativeFp8
              ? '无原生 FP8 硬件加速，GGUF Q4 往往更轻快 · 需启用 ComfyUI-GGUF'
              : '极省显存量化版（12G+ 亦可直选 FP8 满血版）',
        defaultRecommended: false,
      };
    }
    return {
      fitBadgeKind: 'swap_warning',
      fitBadgeZh: '建议 >=6G 显存配合 ComfyUI-GGUF 运行',
      defaultRecommended: false,
    };
  }

  if (pack.packId === 'krea2_turbo_fp8') {
    if (gpu.vendor === 'nvidia' && gpu.isBlackwellSm120 && vramGb < 12) {
      return {
        fitBadgeKind: 'swap_warning',
        fitBadgeZh: '8G 50系卡建议改选上方 NVFP4 专享版',
        defaultRecommended: false,
      };
    }
    if (vramGb >= 22) {
      return {
        fitBadgeKind: 'recommended_best',
        fitBadgeZh: '24G+ 全驻留零换页满血直出',
        defaultRecommended: true,
      };
    }
    if (vramGb >= 11.5) {
      const tightPfSuffix =
        vramGb < 18 && tightPagefile ? ' · 页文件 <12G，17.4GB 大模型存在换出风险' : '';
      if (isAmpereOrTuring) {
        return {
          fitBadgeKind: 'smooth_fit',
          fitBadgeZh: `12G+ 可运行（30/20系无原生 FP8 硬件加速，可对比 GGUF Q4）${tightPfSuffix}`,
          defaultRecommended: true,
        };
      }
      if (archFamily === 'intel_arc_xpu') {
        return {
          fitBadgeKind: 'smooth_fit',
          fitBadgeZh: `12G+ Arc 独显可运行（无原生 FP8，推荐优先 GGUF Q4）${tightPfSuffix}`,
          defaultRecommended: false,
        };
      }
      const baseText =
        gpu.vendor === 'amd'
          ? vramGb >= 15
            ? '完美适配你的 AMD 16G 大显存'
            : '适配 AMD 12G+ 显存'
          : '12G+ 显存满血流畅运行';
      return {
        fitBadgeKind: 'recommended_best',
        fitBadgeZh: `${baseText}${tightPfSuffix}`,
        defaultRecommended: true,
      };
    }
    return {
      fitBadgeKind: 'swap_warning',
      fitBadgeZh: tightPagefile
        ? '<12G 显存且页文件 <12G，17.4GB 大模型换出风险高（建议选 GGUF Q4）'
        : '<12G 显存会触发内存换页降速',
      defaultRecommended: false,
    };
  }

  if (pack.packId === 'qwen_image_fp8') {
    if (vramGb >= 22) {
      return {
        fitBadgeKind: 'recommended_best',
        fitBadgeZh: '24G+ 全驻留零换页满血直出 · 与 Krea 2 共享 CLIP/VAE',
        defaultRecommended: true,
      };
    }
    if (vramGb >= 11.5) {
      const tightPfSuffix =
        vramGb < 18 && tightPagefile ? ' · 页文件 <12G 存在换出风险' : '';
      return {
        fitBadgeKind: 'smooth_fit',
        fitBadgeZh: `12G+ 推荐 · 与 Krea 2 共享 CLIP/VAE${tightPfSuffix}`,
        defaultRecommended: vramGb >= 15,
      };
    }
    return {
      fitBadgeKind: 'swap_warning',
      fitBadgeZh: tightPagefile
        ? '<12G 显存且页文件 <12G，建议 >=12G 显存再启用'
        : '建议 >=12G 显存（共享 CLIP/VAE 免重下）',
      defaultRecommended: false,
    };
  }

  if (pack.packId === 'wan21_flf2v_720p_14b_fp8' || pack.packId === 'wan22_ti2v_5b_fp16') {
    return { fitBadgeKind: 'swap_warning', fitBadgeZh: '仅权重包；显存与编译需真机验证', defaultRecommended: false };
  }

  if (/^(qwen_image_edit_|ipadapter_plus_|controlnet_union_flux1)/.test(pack.packId)) {
    const tight = vramGb < pack.minVramGbRecommended;
    return {
      fitBadgeKind: tight ? 'swap_warning' : 'smooth_fit',
      fitBadgeZh: `建议 ${pack.minVramGbRecommended}G 以上显存${tight ? '，有换出风险' : ''}`,
      defaultRecommended: false,
    };
  }

  // 6GB SDXL family checkpoints (Anime / Photoreal / Fast Concept)
  if (
    pack.packId === 'illustrious_xl_v20' ||
    pack.packId === 'juggernaut_xl_v11' ||
    (vramGb <= 8.5 && pack.packId === 'dreamshaper_xl_lightning')
  ) {
    return {
      fitBadgeKind: 'recommended_best',
      fitBadgeZh: vramGb <= 8.5 ? '6G/8G 免换页秒出高优推荐' : '全显卡丝滑直出推荐',
      defaultRecommended: true,
    };
  }

  return {
    fitBadgeKind: 'smooth_fit',
    fitBadgeZh: '6G+ 显存丝滑运行',
    defaultRecommended: pack.packId === 'helloworld_xl_70' || pack.packId === 'noobai_xl_v11',
  };
}

function normalizeModelBasenameSet(installedFiles: {
  readonly checkpoints: readonly string[];
  readonly unetModels: readonly string[];
  readonly clipModels: readonly string[];
  readonly vaeModels: readonly string[];
  readonly upscaleModels: readonly string[];
  readonly controlnetModels?: readonly string[];
  readonly clipVisionModels?: readonly string[];
  readonly ipadapterModels?: readonly string[];
}): ReadonlySet<string> {
  const keys = new Set<string>();
  const addItems = (prefix: string, items: readonly string[]) => {
    for (const raw of items) {
      const normalized = raw.replace(/\\/g, '/').split('/').pop()?.trim().toLowerCase();
      if (normalized) {
        keys.add(`${prefix}/${normalized}`);
      }
    }
  };
  addItems('checkpoints', installedFiles.checkpoints);
  addItems('unet', installedFiles.unetModels);
  addItems('clip', installedFiles.clipModels);
  addItems('vae', installedFiles.vaeModels);
  addItems('upscale_models', installedFiles.upscaleModels);
  addItems('clip_vision', installedFiles.clipVisionModels ?? []);
  addItems('ipadapter', installedFiles.ipadapterModels ?? []);
  if (installedFiles.controlnetModels) {
    addItems('controlnet', installedFiles.controlnetModels);
  }
  return keys;
}

export function isArtifactAlreadyInstalled(
  file: CuratedModelArtifactFile,
  installedKeySet: ReadonlySet<string>,
): boolean {
  return installedKeySet.has(`${file.subfolder}/${file.filename.toLowerCase()}`);
}

export function hydrateCuratedModelPacks(params: {
  readonly gpu: DetectedGpuHardwareInfo;
  readonly installedFiles: {
    readonly checkpoints: readonly string[];
    readonly unetModels: readonly string[];
    readonly clipModels: readonly string[];
    readonly vaeModels: readonly string[];
    readonly upscaleModels: readonly string[];
    readonly controlnetModels?: readonly string[];
    readonly clipVisionModels?: readonly string[];
    readonly ipadapterModels?: readonly string[];
  };
  readonly selectedPackIds?: readonly BootstrapModelPackId[];
}): readonly HydratedModelPackCard[] {
  const installedSet = normalizeModelBasenameSet(params.installedFiles);
  const selectedSet = new Set<BootstrapModelPackId>(params.selectedPackIds ?? []);

  // Track shared artifacts already covered by ANOTHER selected pack so UI can show shared savings
  const sharedClaimedByPack = new Map<string, BootstrapModelPackId>();
  for (const packId of selectedSet) {
    const spec = CURATED_BASE_MODEL_PACK_MAP[packId];
    if (!spec) continue;
    for (const file of spec.files) {
      if (file.sharedAcrossPacks && !isArtifactAlreadyInstalled(file, installedSet)) {
        if (!sharedClaimedByPack.has(file.artifactKey)) {
          sharedClaimedByPack.set(file.artifactKey, packId);
        }
      }
    }
  }

  return CURATED_BASE_MODEL_PACKS.map((spec) => {
    const fit = evaluatePackGpuFit(spec, params.gpu);
    const missingFiles: CuratedModelArtifactFile[] = [];
    let installedCount = 0;
    let missingBytes = 0;
    let sharedSavedBytes = 0;

    for (const file of spec.files) {
      if (isArtifactAlreadyInstalled(file, installedSet)) {
        installedCount += 1;
        if (file.sharedAcrossPacks) {
          sharedSavedBytes += file.sizeBytes;
        }
      } else {
        missingFiles.push(file);
        const ownerPack = sharedClaimedByPack.get(file.artifactKey);
        if (file.sharedAcrossPacks && ownerPack && ownerPack !== spec.packId) {
          sharedSavedBytes += file.sizeBytes;
        } else {
          missingBytes += file.sizeBytes;
        }
      }
    }

    return {
      ...spec,
      missingFiles,
      downloadRouteTier: (missingFiles.length ? missingFiles : spec.files).every((file) => file.modelscopeUrl)
        ? 'domestic_direct' : 'cross_border_fallback',
      installed: installedCount === spec.files.length,
      partiallyInstalledCount: installedCount,
      missingBytesToDownload: missingBytes,
      deduplicatedSharedBytesSaved: sharedSavedBytes,
      fitBadgeKind: fit.fitBadgeKind,
      fitBadgeZh: fit.fitBadgeZh,
      defaultRecommended: fit.defaultRecommended,
    };
  });
}

export function computeDeduplicatedSelectionPlan(params: {
  readonly selectedPackIds: readonly BootstrapModelPackId[];
  readonly installedFiles: {
    readonly checkpoints: readonly string[];
    readonly unetModels: readonly string[];
    readonly clipModels: readonly string[];
    readonly vaeModels: readonly string[];
    readonly upscaleModels: readonly string[];
    readonly controlnetModels?: readonly string[];
    readonly clipVisionModels?: readonly string[];
    readonly ipadapterModels?: readonly string[];
  };
}): {
  readonly orderedUniqueFiles: readonly CuratedModelArtifactFile[];
  readonly nominalSelectedBytes: number;
  readonly modelsDownloadBytes: number;
  readonly deduplicatedSavedBytes: number;
} {
  const installedSet = normalizeModelBasenameSet(params.installedFiles);
  const seenKeys = new Set<string>();
  const orderedUniqueFiles: CuratedModelArtifactFile[] = [];
  let nominalSelectedBytes = 0;
  let modelsDownloadBytes = 0;

  for (const packId of params.selectedPackIds) {
    const spec = CURATED_BASE_MODEL_PACK_MAP[packId];
    if (!spec) continue;
    nominalSelectedBytes += spec.nominalTotalBytes;
    for (const file of spec.files) {
      if (isArtifactAlreadyInstalled(file, installedSet)) {
        continue;
      }
      if (seenKeys.has(file.artifactKey)) {
        continue;
      }
      seenKeys.add(file.artifactKey);
      orderedUniqueFiles.push(file);
      modelsDownloadBytes += file.sizeBytes;
    }
  }

  return {
    orderedUniqueFiles,
    nominalSelectedBytes,
    modelsDownloadBytes,
    deduplicatedSavedBytes: Math.max(0, nominalSelectedBytes - modelsDownloadBytes),
  };
}

export function getRecommendedInitialPacksForGpu(
  gpu: DetectedGpuHardwareInfo,
): readonly BootstrapModelPackId[] {
  if (!gpu.canBootstrapLocal) {
    return [];
  }
  const raw: BootstrapModelPackId[] =
    gpu.vendor === 'nvidia' && gpu.isBlackwellSm120
      ? ['illustrious_xl_v20', 'krea2_turbo_nvfp4', 'essential_upscale_vae_kit']
      : gpu.vramTotalBytes >= 11.5 * GB
        ? ['illustrious_xl_v20', 'krea2_turbo_fp8', 'essential_upscale_vae_kit']
        : ['illustrious_xl_v20', 'juggernaut_xl_v11', 'essential_upscale_vae_kit'];
  return raw.filter((id) => {
    const spec = CURATED_BASE_MODEL_PACK_MAP[id];
    return !spec.recommendationPaused && spec.sourceVerificationStatus !== 'unverified_paused';
  });
}

export const CURATED_CUSTOM_NODE_PACKS: readonly CuratedCustomNodePackSpec[] = [
  {
    nodeId: 'comfyui_controlnet_aux',
    dirName: 'comfyui_controlnet_aux',
    titleZh: 'ControlNet 预处理器全家桶 (controlnet_aux)',
    subtitleZh:
      '解锁全身+手部骨骼姿态 (DW OpenPose)、空间景深 (Depth Anything V2) 与二次元动漫精细线稿提取',
    licenseSpdx: 'Apache-2.0',
    pinnedTag: 'commit-c2655d29',
    pinnedCommit: 'c2655d2970d810d8a3d71deed204cdf416b66132',
    trustedArchiveSha256: '1afd3b708bce982edca19a4a142289eea2e325af45f3839645541afdca1fb2df',
    repoUrl: 'https://github.com/Fannovel16/comfyui_controlnet_aux',
    domesticZipUrl:
      'https://v6.gh-proxy.org/https://github.com/Fannovel16/comfyui_controlnet_aux/archive/c2655d2970d810d8a3d71deed204cdf416b66132.zip',
    fallbackZipUrl:
      'https://github.com/Fannovel16/comfyui_controlnet_aux/archive/c2655d2970d810d8a3d71deed204cdf416b66132.zip',
    estimatedSizeBytes: 39_937_261,
    verifyNodeClasses: [
      'DWPreprocessor',
      'DepthAnythingV2Preprocessor',
      'AnimeLineArtPreprocessor',
    ],
    unlocksSummaryZh: '解锁 ControlNet 积木内的骨骼姿态、空间景深与动漫线稿预处理',
  },
  {
    nodeId: 'comfyui_gguf',
    dirName: 'ComfyUI-GGUF',
    titleZh: 'GGUF 低显存量化模型加载器 (ComfyUI-GGUF)',
    subtitleZh: '极轻量量化推理算子，支持 6G/8G 显卡流畅运行 Q4/Q5/Q8 大参数多模态底座',
    licenseSpdx: 'Apache-2.0',
    pinnedTag: 'commit-6ea2651e',
    pinnedCommit: '6ea2651e7df66d7585f6ffee804b20e92fb38b8a',
    trustedArchiveSha256: 'aad273a0b774684285b4496f6edff7e2293bd29d71ef89926d6861bfdf4947ac',
    repoUrl: 'https://github.com/city96/ComfyUI-GGUF',
    domesticZipUrl:
      'https://v6.gh-proxy.org/https://github.com/city96/ComfyUI-GGUF/archive/6ea2651e7df66d7585f6ffee804b20e92fb38b8a.zip',
    fallbackZipUrl:
      'https://github.com/city96/ComfyUI-GGUF/archive/6ea2651e7df66d7585f6ffee804b20e92fb38b8a.zip',
    estimatedSizeBytes: 38_051,
    verifyNodeClasses: ['UnetLoaderGGUF', 'CLIPLoaderGGUF'],
    unlocksSummaryZh: '解锁 GGUF 低显存量化加载生态',
  },
  {
    nodeId: 'comfyui_kjnodes',
    dirName: 'ComfyUI-KJNodes',
    titleZh: 'KJNodes 色彩对齐与画幅工具箱',
    subtitleZh:
      '社区高频图像变换、色彩匹配、遮罩羽化与显存优化算子合集（外部独立下载，不随插件本体分发）',
    licenseSpdx: 'GPL-3.0-only (External)',
    pinnedTag: 'commit-e44b59ea',
    pinnedCommit: 'e44b59eac99910372ccc14d55f8ac377a254c5c7',
    trustedArchiveSha256: 'ba8b4024fd4803ea96407b0bbd0da1d6e1ca745fd9d121c042cdb3ed63e79ab5',
    repoUrl: 'https://github.com/kijai/ComfyUI-KJNodes',
    domesticZipUrl:
      'https://v6.gh-proxy.org/https://github.com/kijai/ComfyUI-KJNodes/archive/e44b59eac99910372ccc14d55f8ac377a254c5c7.zip',
    fallbackZipUrl:
      'https://github.com/kijai/ComfyUI-KJNodes/archive/e44b59eac99910372ccc14d55f8ac377a254c5c7.zip',
    estimatedSizeBytes: 1_221_644,
    verifyNodeClasses: ['ImageResizeKJv2', 'ColorMatch'],
    unlocksSummaryZh: '增强社区工作流色彩匹配与画幅处理算子兼容性',
  },
  {
    nodeId: 'comfyui_impact_pack',
    dirName: 'ComfyUI-Impact-Pack',
    titleZh: 'Impact-Pack 多人脸检测细节精修包',
    subtitleZh:
      '面向多人合照场景的自动检测框精修节点包（单人修脸推荐优先使用本插件免安装的原生精修模式）',
    licenseSpdx: 'GPL-3.0-only (External)',
    pinnedTag: 'commit-7185cc86',
    pinnedCommit: '7185cc86a2552fbc2b50f5d1161c8396055474e6',
    trustedArchiveSha256: 'caf61c0635f2a3e70ce8fc9db84eb4ed4d53e101a3f33fb77986f1e54158b668',
    repoUrl: 'https://github.com/ltdrdata/ComfyUI-Impact-Pack',
    domesticZipUrl:
      'https://v6.gh-proxy.org/https://github.com/ltdrdata/ComfyUI-Impact-Pack/archive/7185cc86a2552fbc2b50f5d1161c8396055474e6.zip',
    fallbackZipUrl:
      'https://github.com/ltdrdata/ComfyUI-Impact-Pack/archive/7185cc86a2552fbc2b50f5d1161c8396055474e6.zip',
    estimatedSizeBytes: 3_095_897,
    heavyDepsWarningZh:
      '包含 ultralytics / opencv 等较重 Python 依赖；已自动开启 PyTorch 版本防覆盖保护锁',
    verifyNodeClasses: [
      'FaceDetailer',
      'UltralyticsDetectorProvider',
      'DetailerAdvancedOptionsHook',
    ],
    unlocksSummaryZh: '解锁面部精修积木的 Impact-Pack 多人脸检测模式',
  },
  {
    nodeId: 'comfyui_ipadapter_plus',
    dirName: 'ComfyUI_IPAdapter_plus',
    licenseSpdx: 'GPL-3.0 (External)',
    pinnedTag: 'commit-a0f451a5',
    pinnedCommit: 'a0f451a5113cf9becb0847b92884cb10cbdec0ef',
    trustedArchiveSha256: 'c6c49c82aa65cb96b93bdf9f9b547f9c95310a2668a7a9aaa0285cccf4590347',
    estimatedSizeBytes: 306_422,
    repoUrl: 'https://github.com/cubiq/ComfyUI_IPAdapter_plus',
    domesticZipUrl: 'https://v6.gh-proxy.org/https://github.com/cubiq/ComfyUI_IPAdapter_plus/archive/a0f451a5113cf9becb0847b92884cb10cbdec0ef.zip',
    fallbackZipUrl: 'https://github.com/cubiq/ComfyUI_IPAdapter_plus/archive/a0f451a5113cf9becb0847b92884cb10cbdec0ef.zip',
    verifyNodeClasses: ['IPAdapterUnifiedLoader', 'IPAdapterModelLoader', 'IPAdapterAdvanced'],
    titleZh: 'IPAdapter Plus 角色参考',
    subtitleZh: '为 SDXL 注入面部和构图特征，无额外 Python 依赖',
    unlocksSummaryZh: '启用角色锁的面部、风格与构图模式',
  },
] as const;

export const CURATED_CUSTOM_NODE_PACK_MAP: Readonly<
  Record<CuratedCustomNodeId, CuratedCustomNodePackSpec>
> = Object.fromEntries(CURATED_CUSTOM_NODE_PACKS.map((p) => [p.nodeId, p])) as Record<
  CuratedCustomNodeId,
  CuratedCustomNodePackSpec
>;

export function isCuratedCustomNodeId(value: unknown): value is CuratedCustomNodeId {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(CURATED_CUSTOM_NODE_PACK_MAP, value)
  );
}
