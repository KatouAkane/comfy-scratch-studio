import type {
  BuiltinTwinGpuProfileId,
  CustomTwinGpuProfileInput,
  DetectedGpuHardwareInfo,
  DetectedGpuVendor,
  EnvSnapshotManifest,
  GpuArchitectureFamily,
  HardwareBackendProfile,
  TwinGpuProfileId,
  TwinGpuProfileSpec,
  WindowsGpuSkuPreset,
} from './types.js';

const GB = 1024 * 1024 * 1024;

export const SANDBOX_DISPLAY_NAME_ZH = '内置零显存体验沙盒';

export const DEFAULT_TWIN_CONTROLNET_MODELS: readonly string[] = [
  'controlnet-union-sdxl-promax.safetensors',
  'flux-krea-union-controlnet-fp8.safetensors',
];

export const GPU_ARCH_FAMILY_LABELS_ZH: Readonly<Record<GpuArchitectureFamily, string>> = {
  nvidia_blackwell: 'NVIDIA Blackwell (RTX 50系 · sm_120 · NVFP4+FP8)',
  nvidia_ada: 'NVIDIA Ada (RTX 40系 · sm_89 · 原生FP8)',
  nvidia_ampere: 'NVIDIA Ampere (RTX 30系 · sm_86 · 无原生FP8)',
  nvidia_turing: 'NVIDIA Turing (RTX 20 / GTX 16系 · sm_75 · FP16)',
  amd_rdna4: 'AMD RDNA 4 (RX 9000系 · gfx1201 · ROCm+FP8)',
  amd_rdna3: 'AMD RDNA 3 (RX 7000系 · gfx1100 · ROCm)',
  amd_rdna2: 'AMD RDNA 2 (RX 6000系 · gfx1030 · ROCm)',
  intel_arc_xpu: 'Intel Arc 独显 (A/B系 · XPU)',
  igpu_shared: '轻薄本核显 / 共享显存 (Iris Xe / Radeon 780M)',
};

const VALID_ARCH_FAMILIES = new Set<string>(Object.keys(GPU_ARCH_FAMILY_LABELS_ZH));

export function isGpuArchitectureFamily(value: unknown): value is GpuArchitectureFamily {
  return typeof value === 'string' && VALID_ARCH_FAMILIES.has(value);
}

export interface InferredGpuArchitectureDetails {
  readonly vendor: Exclude<DetectedGpuVendor, 'unknown'>;
  readonly archFamily: GpuArchitectureFamily;
  readonly supportsNativeFp8: boolean;
  readonly isBlackwellSm120: boolean;
  readonly isRdna3Or4: boolean;
  readonly computeCapability?: string;
  readonly computeThroughputIndex: number;
  readonly pytorchVersion: string;
  readonly recommendedProfile: HardwareBackendProfile;
  readonly defaultHipTileCrashStrict: boolean;
}

function clampThroughputIndex(value: number): number {
  if (!Number.isFinite(value)) return 1.0;
  return Math.round(Math.max(0.25, Math.min(3.2, value)) * 100) / 100;
}

function deriveThroughputIndex(archFamily: GpuArchitectureFamily, vramGb: number): number {
  switch (archFamily) {
    case 'nvidia_blackwell':
      if (vramGb >= 24) return 3.2;
      if (vramGb >= 15) return 2.25;
      if (vramGb >= 11) return 1.75;
      return 1.35;
    case 'nvidia_ada':
      if (vramGb >= 22) return 2.95;
      if (vramGb >= 15) return 2.05;
      if (vramGb >= 11) return 1.65;
      return 1.0;
    case 'nvidia_ampere':
      if (vramGb >= 22) return 1.85;
      if (vramGb >= 15) return 1.45;
      if (vramGb >= 9.5) return 1.05;
      if (vramGb >= 7.5) return 0.98;
      return 0.72;
    case 'nvidia_turing':
      if (vramGb >= 10) return 0.75;
      if (vramGb >= 7.5) return 0.65;
      return 0.55;
    case 'amd_rdna4':
      if (vramGb >= 22) return 2.15;
      if (vramGb >= 15) return 1.75;
      return 1.4;
    case 'amd_rdna3':
      if (vramGb >= 22) return 1.8;
      if (vramGb >= 15) return 1.35;
      if (vramGb >= 11) return 1.15;
      return 0.92;
    case 'amd_rdna2':
      if (vramGb >= 15) return 1.05;
      if (vramGb >= 11) return 0.85;
      return 0.72;
    case 'intel_arc_xpu':
      if (vramGb >= 15) return 1.05;
      if (vramGb >= 11) return 0.95;
      return 0.82;
    case 'igpu_shared':
      return 0.28;
  }
}

export function inferGpuArchitectureDetails(params: {
  readonly vendor: DetectedGpuVendor;
  readonly modelName: string;
  readonly vramTotalBytes?: number;
  readonly computeCapability?: string;
  readonly isBlackwellSm120?: boolean;
  readonly isRdna3Or4?: boolean;
  readonly explicitArchFamily?: GpuArchitectureFamily;
}): InferredGpuArchitectureDetails {
  const modelName = params.modelName || '';
  const vramGb =
    typeof params.vramTotalBytes === 'number' && params.vramTotalBytes > 0
      ? params.vramTotalBytes / GB
      : 8;
  const computeCapRaw = params.computeCapability?.trim() ?? '';
  const computeMajor = Number.parseInt(computeCapRaw.split('.')[0] ?? '', 10);
  const computeMinor = Number.parseInt(computeCapRaw.split('.')[1] ?? '', 10);

  let archFamily: GpuArchitectureFamily;
  if (params.explicitArchFamily && isGpuArchitectureFamily(params.explicitArchFamily)) {
    archFamily = params.explicitArchFamily;
  } else if (params.vendor === 'nvidia') {
    if (
      params.isBlackwellSm120 === true ||
      (Number.isFinite(computeMajor) && computeMajor >= 12) ||
      /\brtx\s*50\d{2}\b|blackwell|sm_?120/i.test(modelName)
    ) {
      archFamily = 'nvidia_blackwell';
    } else if (
      (computeMajor === 8 && computeMinor === 9) ||
      /\brtx\s*40\d{2}\b|ada\s*lovelace|sm_?89|\bl40s?\b/i.test(modelName)
    ) {
      archFamily = 'nvidia_ada';
    } else if (
      (computeMajor === 8 && (computeMinor === 6 || computeMinor === 0 || computeMinor === 7)) ||
      /\brtx\s*30\d{2}\b|ampere|sm_?86|\ba(?:100|6000|5000|4000|40|30)\b/i.test(modelName)
    ) {
      archFamily = 'nvidia_ampere';
    } else if (
      (Number.isFinite(computeMajor) && computeMajor <= 7) ||
      /\b(?:rtx\s*20\d{2}|gtx\s*16\d{2}|gtx\s*10\d{2})\b|turing|sm_?75/i.test(modelName)
    ) {
      archFamily = 'nvidia_turing';
    } else {
      archFamily = vramGb >= 8 ? 'nvidia_ada' : 'nvidia_ampere';
    }
  } else if (params.vendor === 'amd') {
    if (/\b(?:780m|890m|680m|vega\s*\d+)\b|integrated/i.test(modelName) || vramGb < 3.5) {
      archFamily = 'igpu_shared';
    } else if (/\brx\s*9\d{3}\b|rdna\s*4|gfx12/i.test(modelName)) {
      archFamily = 'amd_rdna4';
    } else if (
      /\brx\s*7\d{3}\b|rdna\s*3|gfx11/i.test(modelName) ||
      params.isRdna3Or4 === true
    ) {
      archFamily = 'amd_rdna3';
    } else if (/\brx\s*6\d{3}\b|rdna\s*2|gfx10/i.test(modelName)) {
      archFamily = 'amd_rdna2';
    } else {
      archFamily = 'amd_rdna3';
    }
  } else {
    const looksDiscreteArc =
      /\barc\b.*\b[ab]\d{3}\b|\barc\s+(?:a|b)\d{3}/i.test(modelName) ||
      (/\bintel\b.*\barc\b/i.test(modelName) &&
        !/iris|integrated|uhd|graphics\s*\d*$/i.test(modelName) &&
        vramGb >= 6);
    archFamily = looksDiscreteArc ? 'intel_arc_xpu' : 'igpu_shared';
  }

  const vendor: Exclude<DetectedGpuVendor, 'unknown'> =
    archFamily.startsWith('nvidia_')
      ? 'nvidia'
      : archFamily.startsWith('amd_')
        ? 'amd'
        : 'intel_or_igpu';

  const isBlackwellSm120 = archFamily === 'nvidia_blackwell';
  const isRdna3Or4 = archFamily === 'amd_rdna4' || archFamily === 'amd_rdna3';
  const supportsNativeFp8 =
    archFamily === 'nvidia_blackwell' ||
    archFamily === 'nvidia_ada' ||
    archFamily === 'amd_rdna4';

  const computeCapability =
    vendor === 'nvidia'
      ? computeCapRaw ||
        (archFamily === 'nvidia_blackwell'
          ? '12.0'
          : archFamily === 'nvidia_ada'
            ? '8.9'
            : archFamily === 'nvidia_ampere'
              ? '8.6'
              : '7.5')
      : undefined;

  const pytorchVersion =
    vendor === 'amd'
      ? '2.12.0+rocm7.14.0'
      : archFamily === 'intel_arc_xpu'
        ? '2.6.0+xpu'
        : archFamily === 'igpu_shared'
          ? '2.6.0+cpu'
          : isBlackwellSm120
            ? '2.7.0+cu128'
            : '2.6.0+cu126';

  const recommendedProfile: HardwareBackendProfile =
    vendor === 'amd' ? 'rocm_rx9070xt' : 'cuda_nvidia';

  const defaultHipTileCrashStrict =
    archFamily === 'amd_rdna4' || archFamily === 'amd_rdna3' || archFamily === 'amd_rdna2';

  return {
    vendor,
    archFamily,
    supportsNativeFp8,
    isBlackwellSm120,
    isRdna3Or4,
    ...(computeCapability ? { computeCapability } : {}),
    computeThroughputIndex: clampThroughputIndex(deriveThroughputIndex(archFamily, vramGb)),
    pytorchVersion,
    recommendedProfile,
    defaultHipTileCrashStrict,
  };
}

/**
 * T014: 10-tier full-spectrum Windows GPU built-in sandbox profiles
 * (preserves all 5 original T012 profile IDs for 100% backward compatibility).
 */
export const BUILTIN_TWIN_GPU_PROFILES: readonly TwinGpuProfileSpec[] = [
  {
    profileId: 'mirror_host_gpu',
    builtin: true,
    labelZh: '🪞 自动镜像本机显卡（默认无感体验）',
    badgeZh: '推荐默认',
    summaryZh:
      '0 显存占用 · 自动镜像本机探测到的真实显卡型号与显存推荐策略，未安装 ComfyUI 也能秒试全部积木与控图生图流程',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    supportsNativeFp8: true,
    computeThroughputIndex: 1.0,
    modelName: 'NVIDIA GeForce RTX 4060 (Mirrored Fallback)',
    vramTotalBytes: 8 * GB,
    ramTotalBytes: 32 * GB,
    pagefileTotalBytes: 16 * GB,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    pytorchVersion: '2.6.0+cu126',
    recommendedProfile: 'cuda_nvidia',
    hipTileCrashStrict: true,
  },
  {
    profileId: 'nvidia_entry_6g_ampere',
    builtin: true,
    labelZh: '🟡 6GB 入门量化档 · RTX 3060 Laptop / 2060 6G',
    badgeZh: '6G 入门量化',
    summaryZh:
      '模拟 Ampere 6GB 独显（sm_86，无原生 FP8 Tensor Core），优先推荐 SDXL 免换页与 Krea 2 GGUF Q4 量化加载',
    vendor: 'nvidia',
    archFamily: 'nvidia_ampere',
    supportsNativeFp8: false,
    computeThroughputIndex: 0.72,
    modelName: 'NVIDIA GeForce RTX 3060 Laptop GPU (6GB)',
    vramTotalBytes: 6 * GB,
    ramTotalBytes: 16 * GB,
    pagefileTotalBytes: 12 * GB,
    computeCapability: '8.6',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    pytorchVersion: '2.6.0+cu126',
    recommendedProfile: 'cuda_nvidia',
    hipTileCrashStrict: false,
  },
  {
    profileId: 'rtx4060_8g_cuda',
    builtin: true,
    labelZh: '🔵 8GB 主流甜品档 · RTX 4060 / 4060 Laptop (Ada FP8)',
    badgeZh: '8G 主流甜品卡',
    summaryZh:
      '模拟主流 8GB 显存甜品卡（sm_89，支持原生 FP8），验证 SDXL 二次元/写实免换页高速推荐与 >12G 大模型换页预警',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    supportsNativeFp8: true,
    computeThroughputIndex: 1.0,
    modelName: 'NVIDIA GeForce RTX 4060',
    vramTotalBytes: 8 * GB,
    ramTotalBytes: 16 * GB,
    pagefileTotalBytes: 12 * GB,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    pytorchVersion: '2.6.0+cu126',
    recommendedProfile: 'cuda_nvidia',
    hipTileCrashStrict: false,
  },
  {
    profileId: 'rtx5070_8g_blackwell',
    builtin: true,
    labelZh: '🟢 8GB 次世代甜品档 · RTX 5060 8GB (Blackwell NVFP4)',
    badgeZh: 'RTX 50系 NVFP4',
    summaryZh:
      '模拟新一代 Blackwell 架构（sm_120），自动高亮 Krea 2 NVFP4 硬件原生加速包与 8G 轻量化高速推荐',
    vendor: 'nvidia',
    archFamily: 'nvidia_blackwell',
    supportsNativeFp8: true,
    computeThroughputIndex: 1.35,
    modelName: 'NVIDIA GeForce RTX 5060 (8GB)',
    vramTotalBytes: 8 * GB,
    ramTotalBytes: 32 * GB,
    pagefileTotalBytes: 16 * GB,
    computeCapability: '12.0',
    isBlackwellSm120: true,
    isRdna3Or4: false,
    pytorchVersion: '2.7.0+cu128',
    recommendedProfile: 'cuda_nvidia',
    hipTileCrashStrict: false,
  },
  {
    profileId: 'nvidia_mid_12g_cuda',
    builtin: true,
    labelZh: '🟣 12GB 均衡黄金档 · RTX 4070 Super / 5070 / 3060 12G',
    badgeZh: '12G 均衡黄金档',
    summaryZh:
      '模拟 12GB 显存主流中高端卡（sm_89），流畅运行 SDXL + ControlNet 与 GGUF/FP8 多模态管线',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    supportsNativeFp8: true,
    computeThroughputIndex: 1.65,
    modelName: 'NVIDIA GeForce RTX 4070 SUPER (12GB)',
    vramTotalBytes: 12 * GB,
    ramTotalBytes: 32 * GB,
    pagefileTotalBytes: 16 * GB,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    pytorchVersion: '2.6.0+cu126',
    recommendedProfile: 'cuda_nvidia',
    hipTileCrashStrict: false,
  },
  {
    profileId: 'nvidia_high_16g_cuda',
    builtin: true,
    labelZh: '⚡ 16GB 高清进阶档 N 卡 · RTX 4070 Ti Super / 5070 Ti / 4060 Ti 16G',
    badgeZh: '16G CUDA 进阶',
    summaryZh:
      '模拟 16GB 大显存 N 卡（sm_89，原生 FP8），适合 Krea 2 / Qwen FP8 高分辨率出图与多 ControlNet 联动',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    supportsNativeFp8: true,
    computeThroughputIndex: 2.05,
    modelName: 'NVIDIA GeForce RTX 4070 Ti SUPER (16GB)',
    vramTotalBytes: 16 * GB,
    ramTotalBytes: 32 * GB,
    pagefileTotalBytes: 16 * GB,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    pytorchVersion: '2.6.0+cu126',
    recommendedProfile: 'cuda_nvidia',
    hipTileCrashStrict: false,
  },
  {
    profileId: 'rx9070xt_16g_rocm',
    builtin: true,
    labelZh: '🔴 16GB 高清进阶档 A 卡 · RX 9070 XT (ROCm + 紧页文件红线)',
    badgeZh: 'ROCm 红线基准',
    summaryZh:
      '模拟 gfx1201 16GB 显存 + 紧页文件高压环境，严格执行裸 VAE / 小分块 HIP 静默死锁与换页压力仿真',
    vendor: 'amd',
    archFamily: 'amd_rdna4',
    supportsNativeFp8: true,
    computeThroughputIndex: 1.75,
    modelName: 'AMD Radeon RX 9070 XT (gfx1201)',
    vramTotalBytes: 17_093_969_920,
    ramTotalBytes: 34_359_738_368,
    pagefileTotalBytes: 9_341_553_664,
    isBlackwellSm120: false,
    isRdna3Or4: true,
    pytorchVersion: '2.12.0+rocm7.14.0',
    recommendedProfile: 'rocm_rx9070xt',
    hipTileCrashStrict: true,
  },
  {
    profileId: 'flagship_24g_plus',
    builtin: true,
    labelZh: '🚀 24GB–32GB 旗舰满血档 · RTX 4090 / 5090 / RX 7900 XTX',
    badgeZh: '24G+ 零换页满血',
    summaryZh:
      '模拟 24GB 旗舰独显 + 64GB 内存 + 32GB 页文件，Krea 2 / Qwen FP8 全驻留显存零换页极速直出，本地炼丹余量充裕',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    supportsNativeFp8: true,
    computeThroughputIndex: 2.95,
    modelName: 'NVIDIA GeForce RTX 4090 (24GB)',
    vramTotalBytes: 24 * GB,
    ramTotalBytes: 64 * GB,
    pagefileTotalBytes: 32 * GB,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    pytorchVersion: '2.6.0+cu126',
    recommendedProfile: 'cuda_nvidia',
    hipTileCrashStrict: false,
  },
  {
    profileId: 'intel_arc_12g_xpu',
    builtin: true,
    labelZh: '🔷 12GB–16GB Intel Arc 独显档 · Arc B580 12G / A770 16G',
    badgeZh: 'Intel Arc XPU',
    summaryZh:
      '模拟 Intel Arc Battlemage / Alchemist 独立显卡（XPU 栈），>=8GB 显存可流畅体验 SDXL 与 GGUF Q4 量化工作流',
    vendor: 'intel_or_igpu',
    archFamily: 'intel_arc_xpu',
    supportsNativeFp8: false,
    computeThroughputIndex: 0.95,
    modelName: 'Intel(R) Arc(TM) B580 Graphics (12GB)',
    vramTotalBytes: 12 * GB,
    ramTotalBytes: 32 * GB,
    pagefileTotalBytes: 16 * GB,
    isBlackwellSm120: false,
    isRdna3Or4: false,
    pytorchVersion: '2.6.0+xpu',
    recommendedProfile: 'cuda_nvidia',
    hipTileCrashStrict: false,
  },
  {
    profileId: 'igpu_ultrabook',
    builtin: true,
    labelZh: '💻 轻薄本核显兜底档 · Intel Iris Xe / Radeon 780M',
    badgeZh: '核显兜底测试',
    summaryZh:
      '模拟无独立大显存轻薄本环境，自动禁用重型本地部署按钮并引导零显存沙盒或远端算力附着',
    vendor: 'intel_or_igpu',
    archFamily: 'igpu_shared',
    supportsNativeFp8: false,
    computeThroughputIndex: 0.28,
    modelName: 'Intel(R) Arc / Iris Xe Integrated Graphics',
    vramTotalBytes: 1 * GB,
    ramTotalBytes: 16 * GB,
    pagefileTotalBytes: 8 * GB,
    isBlackwellSm120: false,
    isRdna3Or4: false,
    pytorchVersion: '2.6.0+cpu',
    recommendedProfile: 'cuda_nvidia',
    hipTileCrashStrict: false,
  },
] as const;

/**
 * T014: Real-world Windows GPU SKU quick-pick dictionary (31 SKUs covering NVIDIA 50/40/30/20/16,
 * AMD RX 9000/7000/6000, Intel Arc A/B discrete XPU, and ultrabook iGPUs).
 */
export const WINDOWS_GPU_SKU_CATALOG: readonly WindowsGpuSkuPreset[] = [
  // ---- NVIDIA RTX 50 Series (Blackwell, sm_120, NVFP4 + FP8) ----
  {
    skuId: 'rtx_5090_32g',
    labelZh: 'RTX 5090 32GB (Blackwell 旗舰)',
    modelName: 'NVIDIA GeForce RTX 5090',
    vendor: 'nvidia',
    archFamily: 'nvidia_blackwell',
    vramGb: 32,
    defaultRamGb: 64,
    defaultPagefileGb: 32,
    computeCapability: '12.0',
    isBlackwellSm120: true,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 3.2,
    tierHintZh: '32G 旗舰 · NVFP4/FP8 全驻留零换页',
  },
  {
    skuId: 'rtx_5080_16g',
    labelZh: 'RTX 5080 16GB (Blackwell 次旗舰)',
    modelName: 'NVIDIA GeForce RTX 5080',
    vendor: 'nvidia',
    archFamily: 'nvidia_blackwell',
    vramGb: 16,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    computeCapability: '12.0',
    isBlackwellSm120: true,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 2.45,
    tierHintZh: '16G Blackwell · NVFP4 极速直出',
  },
  {
    skuId: 'rtx_5070_ti_16g',
    labelZh: 'RTX 5070 Ti 16GB (Blackwell 进阶)',
    modelName: 'NVIDIA GeForce RTX 5070 Ti',
    vendor: 'nvidia',
    archFamily: 'nvidia_blackwell',
    vramGb: 16,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    computeCapability: '12.0',
    isBlackwellSm120: true,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 2.15,
    tierHintZh: '16G 高清进阶 · NVFP4 + FP8 双优',
  },
  {
    skuId: 'rtx_5070_12g',
    labelZh: 'RTX 5070 12GB (Blackwell 均衡)',
    modelName: 'NVIDIA GeForce RTX 5070',
    vendor: 'nvidia',
    archFamily: 'nvidia_blackwell',
    vramGb: 12,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    computeCapability: '12.0',
    isBlackwellSm120: true,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 1.75,
    tierHintZh: '12G 均衡 · NVFP4 免换页高速',
  },
  {
    skuId: 'rtx_5060_8g_blackwell',
    labelZh: 'RTX 5060 8GB (Blackwell 入门甜品)',
    modelName: 'NVIDIA GeForce RTX 5060 (8GB)',
    vendor: 'nvidia',
    archFamily: 'nvidia_blackwell',
    vramGb: 8,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    computeCapability: '12.0',
    isBlackwellSm120: true,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 1.35,
    tierHintZh: '8G 移动 Blackwell · NVFP4 首选',
  },
  {
    skuId: 'rtx_5060_ti_16g',
    labelZh: 'RTX 5060 Ti 16GB (Blackwell 大显存甜品)',
    modelName: 'NVIDIA GeForce RTX 5060 Ti 16GB',
    vendor: 'nvidia',
    archFamily: 'nvidia_blackwell',
    vramGb: 16,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    computeCapability: '12.0',
    isBlackwellSm120: true,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 1.45,
    tierHintZh: '16G 大显存 · NVFP4/FP8 从容运行',
  },
  {
    skuId: 'rtx_5060_8g',
    labelZh: 'RTX 5060 8GB (Blackwell 甜品)',
    modelName: 'NVIDIA GeForce RTX 5060',
    vendor: 'nvidia',
    archFamily: 'nvidia_blackwell',
    vramGb: 8,
    defaultRamGb: 16,
    defaultPagefileGb: 12,
    computeCapability: '12.0',
    isBlackwellSm120: true,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 1.2,
    tierHintZh: '8G 次世代甜品 · NVFP4 + SDXL',
  },

  // ---- NVIDIA RTX 40 Series (Ada Lovelace, sm_89, native FP8) ----
  {
    skuId: 'rtx_4090_24g',
    labelZh: 'RTX 4090 24GB (Ada 旗舰)',
    modelName: 'NVIDIA GeForce RTX 4090',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    vramGb: 24,
    defaultRamGb: 64,
    defaultPagefileGb: 32,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 2.95,
    tierHintZh: '24G 旗舰 · FP8 全驻留零换页',
  },
  {
    skuId: 'rtx_4080_super_16g',
    labelZh: 'RTX 4080 SUPER 16GB (Ada 高阶)',
    modelName: 'NVIDIA GeForce RTX 4080 SUPER',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    vramGb: 16,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 2.3,
    tierHintZh: '16G 高阶 · 原生 FP8 高速出图',
  },
  {
    skuId: 'rtx_4070_ti_super_16g',
    labelZh: 'RTX 4070 Ti SUPER 16GB (Ada 进阶)',
    modelName: 'NVIDIA GeForce RTX 4070 Ti SUPER',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    vramGb: 16,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 2.05,
    tierHintZh: '16G 进阶 · Krea 2 FP8 / 多控图',
  },
  {
    skuId: 'rtx_4070_super_12g',
    labelZh: 'RTX 4070 SUPER 12GB (Ada 黄金均衡)',
    modelName: 'NVIDIA GeForce RTX 4070 SUPER',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    vramGb: 12,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 1.65,
    tierHintZh: '12G 黄金均衡 · 原生 FP8 流畅',
  },
  {
    skuId: 'rtx_4060_ti_16g',
    labelZh: 'RTX 4060 Ti 16GB (Ada 大显存性价比)',
    modelName: 'NVIDIA GeForce RTX 4060 Ti 16GB',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    vramGb: 16,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 1.25,
    tierHintZh: '16G 性价比 · 可完整装入大模型',
  },
  {
    skuId: 'rtx_4060_8g',
    labelZh: 'RTX 4060 8GB (Ada 主流甜品)',
    modelName: 'NVIDIA GeForce RTX 4060',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    vramGb: 8,
    defaultRamGb: 16,
    defaultPagefileGb: 12,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 1.0,
    tierHintZh: '8G 主流基准 · SDXL + GGUF Q4',
  },
  {
    skuId: 'rtx_4060_laptop_8g',
    labelZh: 'RTX 4060 Laptop 8GB (Ada 移动甜品)',
    modelName: 'NVIDIA GeForce RTX 4060 Laptop GPU',
    vendor: 'nvidia',
    archFamily: 'nvidia_ada',
    vramGb: 8,
    defaultRamGb: 16,
    defaultPagefileGb: 12,
    computeCapability: '8.9',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: true,
    hipTileCrashStrict: false,
    computeThroughputIndex: 0.92,
    tierHintZh: '8G 游戏本主力 · SDXL + GGUF Q4',
  },

  // ---- NVIDIA RTX 30 Series (Ampere, sm_86, BF16/FP16, NO native FP8) ----
  {
    skuId: 'rtx_3090_24g',
    labelZh: 'RTX 3090 24GB (Ampere 经典 24G)',
    modelName: 'NVIDIA GeForce RTX 3090',
    vendor: 'nvidia',
    archFamily: 'nvidia_ampere',
    vramGb: 24,
    defaultRamGb: 64,
    defaultPagefileGb: 32,
    computeCapability: '8.6',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 1.85,
    tierHintZh: '24G 经典神卡 · 全驻留零换页（无原生FP8）',
  },
  {
    skuId: 'rtx_3070_ti_8g',
    labelZh: 'RTX 3070 Ti 8GB (Ampere GDDR6X 高带宽)',
    modelName: 'NVIDIA GeForce RTX 3070 Ti',
    vendor: 'nvidia',
    archFamily: 'nvidia_ampere',
    vramGb: 8,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    computeCapability: '8.6',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 1.25,
    tierHintZh: '8G Ampere 高带宽 · 优选 SDXL 与 GGUF Q4',
  },
  {
    skuId: 'rtx_3060_ti_8g',
    labelZh: 'RTX 3060 Ti 8GB (Ampere 经典甜品)',
    modelName: 'NVIDIA GeForce RTX 3060 Ti',
    vendor: 'nvidia',
    archFamily: 'nvidia_ampere',
    vramGb: 8,
    defaultRamGb: 16,
    defaultPagefileGb: 12,
    computeCapability: '8.6',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 0.96,
    tierHintZh: '8G 经典甜品 · 无原生FP8，GGUF Q4 更轻快',
  },
  {
    skuId: 'rtx_3070_8g',
    labelZh: 'RTX 3070 8GB (Ampere 中端)',
    modelName: 'NVIDIA GeForce RTX 3070',
    vendor: 'nvidia',
    archFamily: 'nvidia_ampere',
    vramGb: 8,
    defaultRamGb: 16,
    defaultPagefileGb: 12,
    computeCapability: '8.6',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 1.1,
    tierHintZh: '8G Ampere · 优选 SDXL 与 GGUF Q4',
  },
  {
    skuId: 'rtx_3060_12g',
    labelZh: 'RTX 3060 12GB (Ampere 炼丹性价比神卡)',
    modelName: 'NVIDIA GeForce RTX 3060 12GB',
    vendor: 'nvidia',
    archFamily: 'nvidia_ampere',
    vramGb: 12,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    computeCapability: '8.6',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 0.85,
    tierHintZh: '12G 无原生FP8 · GGUF Q4 更轻快',
  },
  {
    skuId: 'rtx_3060_laptop_6g',
    labelZh: 'RTX 3060 Laptop 6GB (Ampere 6G 入门)',
    modelName: 'NVIDIA GeForce RTX 3060 Laptop GPU',
    vendor: 'nvidia',
    archFamily: 'nvidia_ampere',
    vramGb: 6,
    defaultRamGb: 16,
    defaultPagefileGb: 12,
    computeCapability: '8.6',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 0.72,
    tierHintZh: '6G 入门 · SDXL 与 GGUF Q4 首选',
  },

  // ---- NVIDIA RTX 20 / GTX 16 Series (Turing, sm_75, FP16 only) ----
  {
    skuId: 'rtx_2060_6g',
    labelZh: 'RTX 2060 6GB (Turing 入门)',
    modelName: 'NVIDIA GeForce RTX 2060',
    vendor: 'nvidia',
    archFamily: 'nvidia_turing',
    vramGb: 6,
    defaultRamGb: 16,
    defaultPagefileGb: 12,
    computeCapability: '7.5',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 0.58,
    tierHintZh: '6G Turing (仅FP16) · 推荐 SDXL / GGUF Q4',
  },
  {
    skuId: 'gtx_1660_super_6g',
    labelZh: 'GTX 1660 SUPER 6GB (Turing 老卡)',
    modelName: 'NVIDIA GeForce GTX 1660 SUPER',
    vendor: 'nvidia',
    archFamily: 'nvidia_turing',
    vramGb: 6,
    defaultRamGb: 16,
    defaultPagefileGb: 12,
    computeCapability: '7.5',
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 0.45,
    tierHintZh: '6G 老卡 · 推荐保底档与 GGUF Q4',
  },

  // ---- AMD Radeon RX 9000 / 7000 / 6000 Series (ROCm, strict tile guard) ----
  {
    skuId: 'rx_9070_xt_16g',
    labelZh: 'RX 9070 XT 16GB (RDNA 4 · ROCm 红线基准)',
    modelName: 'AMD Radeon RX 9070 XT (gfx1201)',
    vendor: 'amd',
    archFamily: 'amd_rdna4',
    vramGb: 15.92,
    defaultRamGb: 32,
    defaultPagefileGb: 8.7,
    isBlackwellSm120: false,
    isRdna3Or4: true,
    supportsNativeFp8: true,
    hipTileCrashStrict: true,
    computeThroughputIndex: 1.75,
    tierHintZh: '15.92G + 8.7G 紧页文件 · ROCm 严苛基准',
  },
  {
    skuId: 'rx_9070_16g',
    labelZh: 'RX 9070 16GB (RDNA 4 · ROCm)',
    modelName: 'AMD Radeon RX 9070 (gfx1201)',
    vendor: 'amd',
    archFamily: 'amd_rdna4',
    vramGb: 16,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    isBlackwellSm120: false,
    isRdna3Or4: true,
    supportsNativeFp8: true,
    hipTileCrashStrict: true,
    computeThroughputIndex: 1.55,
    tierHintZh: '16G RDNA 4 · ROCm + 原生 FP8',
  },
  {
    skuId: 'rx_7900_xtx_24g',
    labelZh: 'RX 7900 XTX 24GB (RDNA 3 旗舰)',
    modelName: 'AMD Radeon RX 7900 XTX (gfx1100)',
    vendor: 'amd',
    archFamily: 'amd_rdna3',
    vramGb: 24,
    defaultRamGb: 64,
    defaultPagefileGb: 24,
    isBlackwellSm120: false,
    isRdna3Or4: true,
    supportsNativeFp8: false,
    hipTileCrashStrict: true,
    computeThroughputIndex: 1.8,
    tierHintZh: '24G A卡旗舰 · 全驻留零换页 + ROCm 护栏',
  },
  {
    skuId: 'rx_7800_xt_16g',
    labelZh: 'RX 7800 XT 16GB (RDNA 3 中高端)',
    modelName: 'AMD Radeon RX 7800 XT (gfx1101)',
    vendor: 'amd',
    archFamily: 'amd_rdna3',
    vramGb: 16,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    isBlackwellSm120: false,
    isRdna3Or4: true,
    supportsNativeFp8: false,
    hipTileCrashStrict: true,
    computeThroughputIndex: 1.35,
    tierHintZh: '16G RDNA 3 · 启用 ROCm 分块保护',
  },
  {
    skuId: 'rx_7700_xt_12g',
    labelZh: 'RX 7700 XT 12GB (RDNA 3 主流)',
    modelName: 'AMD Radeon RX 7700 XT (gfx1101)',
    vendor: 'amd',
    archFamily: 'amd_rdna3',
    vramGb: 12,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    isBlackwellSm120: false,
    isRdna3Or4: true,
    supportsNativeFp8: false,
    hipTileCrashStrict: true,
    computeThroughputIndex: 1.15,
    tierHintZh: '12G RDNA 3 · SDXL / GGUF Q4',
  },
  {
    skuId: 'rx_6700_xt_12g',
    labelZh: 'RX 6700 XT 12GB (RDNA 2 经典)',
    modelName: 'AMD Radeon RX 6700 XT (gfx1031)',
    vendor: 'amd',
    archFamily: 'amd_rdna2',
    vramGb: 12,
    defaultRamGb: 16,
    defaultPagefileGb: 12,
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: true,
    computeThroughputIndex: 0.82,
    tierHintZh: '12G RDNA 2 · 建议社区整合包或沙盒',
  },

  // ---- Intel Arc Discrete GPUs (XPU) ----
  {
    skuId: 'arc_b580_12g',
    labelZh: 'Intel Arc B580 12GB (Battlemage XPU)',
    modelName: 'Intel(R) Arc(TM) B580 Graphics',
    vendor: 'intel_or_igpu',
    archFamily: 'intel_arc_xpu',
    vramGb: 12,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 0.95,
    tierHintZh: '12G Arc 独显 · SDXL / GGUF Q4 流畅',
  },
  {
    skuId: 'arc_a770_16g',
    labelZh: 'Intel Arc A770 16GB (Alchemist XPU)',
    modelName: 'Intel(R) Arc(TM) A770 Graphics',
    vendor: 'intel_or_igpu',
    archFamily: 'intel_arc_xpu',
    vramGb: 16,
    defaultRamGb: 32,
    defaultPagefileGb: 16,
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 0.9,
    tierHintZh: '16G Arc 独显 · 大显存体验 GGUF/SDXL',
  },

  // ---- Mainstream Integrated GPUs (Ultrabook Fallback) ----
  {
    skuId: 'radeon_780m_igpu',
    labelZh: 'AMD Radeon 780M / 890M 核显 (轻薄本)',
    modelName: 'AMD Radeon 780M Integrated Graphics',
    vendor: 'intel_or_igpu',
    archFamily: 'igpu_shared',
    vramGb: 2,
    defaultRamGb: 16,
    defaultPagefileGb: 8,
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 0.32,
    tierHintZh: '共享显存核显 · 禁用重型本地部署',
  },
  {
    skuId: 'intel_iris_xe_igpu',
    labelZh: 'Intel Iris Xe 核显 (轻薄本)',
    modelName: 'Intel(R) Iris(R) Xe Graphics',
    vendor: 'intel_or_igpu',
    archFamily: 'igpu_shared',
    vramGb: 1,
    defaultRamGb: 16,
    defaultPagefileGb: 8,
    isBlackwellSm120: false,
    isRdna3Or4: false,
    supportsNativeFp8: false,
    hipTileCrashStrict: false,
    computeThroughputIndex: 0.25,
    tierHintZh: '共享显存核显 · 引导零显存沙盒或远端算力',
  },
] as const;

const BUILTIN_ID_SET = new Set<string>(BUILTIN_TWIN_GPU_PROFILES.map((p) => p.profileId));

export function isBuiltinTwinGpuProfileId(value: string): value is BuiltinTwinGpuProfileId {
  return BUILTIN_ID_SET.has(value);
}

export function findWindowsGpuSkuById(skuId: string): WindowsGpuSkuPreset | undefined {
  return WINDOWS_GPU_SKU_CATALOG.find((item) => item.skuId === skuId);
}

/**
 * Losslessly hydrates legacy persisted `TwinGpuProfileSpec` objects (e.g. from T012
 * `twin-profiles-state.json` lacking `archFamily`, `supportsNativeFp8`, or `computeThroughputIndex`).
 */
export function normalizeTwinGpuProfile(
  raw: Partial<TwinGpuProfileSpec> & {
    readonly profileId: TwinGpuProfileId;
    readonly modelName: string;
    readonly vendor: DetectedGpuVendor;
    readonly vramTotalBytes: number;
  },
): TwinGpuProfileSpec {
  const inferred = inferGpuArchitectureDetails({
    vendor: raw.vendor,
    modelName: raw.modelName,
    vramTotalBytes: raw.vramTotalBytes,
    ...(raw.computeCapability ? { computeCapability: raw.computeCapability } : {}),
    ...(raw.isBlackwellSm120 !== undefined ? { isBlackwellSm120: raw.isBlackwellSm120 } : {}),
    ...(raw.isRdna3Or4 !== undefined ? { isRdna3Or4: raw.isRdna3Or4 } : {}),
    ...(raw.archFamily && isGpuArchitectureFamily(raw.archFamily)
      ? { explicitArchFamily: raw.archFamily }
      : {}),
  });

  const ramTotalBytes =
    typeof raw.ramTotalBytes === 'number' && Number.isFinite(raw.ramTotalBytes) && raw.ramTotalBytes > 0
      ? raw.ramTotalBytes
      : 32 * GB;
  const pagefileTotalBytes =
    typeof raw.pagefileTotalBytes === 'number' &&
    Number.isFinite(raw.pagefileTotalBytes) &&
    raw.pagefileTotalBytes > 0
      ? raw.pagefileTotalBytes
      : Math.round(Math.max(8, Math.min(64, (ramTotalBytes / GB) * 0.5)) * GB);
  const vramGbDisplay = (raw.vramTotalBytes / GB).toFixed(raw.vramTotalBytes % GB === 0 ? 0 : 1);

  return {
    profileId: raw.profileId,
    builtin: Boolean(raw.builtin),
    labelZh: raw.labelZh?.trim() || `自定义 · ${raw.modelName}`,
    badgeZh: raw.badgeZh?.trim() || `自定义 ${vramGbDisplay}G`,
    summaryZh:
      raw.summaryZh?.trim() ||
      `仿真显卡画像：${raw.modelName}（${vramGbDisplay} GB 显存 / ${Math.round(ramTotalBytes / GB)} GB 内存）`,
    vendor: raw.vendor === 'unknown' ? inferred.vendor : raw.vendor,
    archFamily: inferred.archFamily,
    supportsNativeFp8:
      typeof raw.supportsNativeFp8 === 'boolean'
        ? raw.supportsNativeFp8
        : inferred.supportsNativeFp8,
    computeThroughputIndex:
      typeof raw.computeThroughputIndex === 'number' && Number.isFinite(raw.computeThroughputIndex)
        ? clampThroughputIndex(raw.computeThroughputIndex)
        : inferred.computeThroughputIndex,
    modelName: raw.modelName,
    vramTotalBytes: raw.vramTotalBytes,
    ramTotalBytes,
    pagefileTotalBytes,
    ...(raw.computeCapability ?? inferred.computeCapability
      ? { computeCapability: raw.computeCapability ?? inferred.computeCapability }
      : {}),
    isBlackwellSm120:
      typeof raw.isBlackwellSm120 === 'boolean' ? raw.isBlackwellSm120 : inferred.isBlackwellSm120,
    isRdna3Or4: typeof raw.isRdna3Or4 === 'boolean' ? raw.isRdna3Or4 : inferred.isRdna3Or4,
    pytorchVersion: raw.pytorchVersion?.trim() || inferred.pytorchVersion,
    recommendedProfile: raw.recommendedProfile ?? inferred.recommendedProfile,
    hipTileCrashStrict:
      typeof raw.hipTileCrashStrict === 'boolean'
        ? raw.hipTileCrashStrict
        : inferred.defaultHipTileCrashStrict,
  };
}

function sanitizeCustomProfileSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  const base = cleaned.length > 0 ? cleaned : `gpu_${Date.now().toString(36)}`;
  return base.startsWith('custom_') ? base : `custom_${base}`;
}

export function buildCustomTwinGpuProfile(input: CustomTwinGpuProfileInput): TwinGpuProfileSpec {
  const modelName = input.modelName.trim();
  if (modelName.length < 2 || modelName.length > 120) {
    throw new Error('仿真显卡型号名称长度需在 2~120 字符之间。');
  }
  const labelZh = input.labelZh.trim() || `🛠 自定义 · ${modelName}`;
  if (labelZh.length > 120) {
    throw new Error('仿真画像显示标题过长（上限 120 字符）。');
  }

  const rawVendor: Exclude<DetectedGpuVendor, 'unknown'> =
    input.vendor === 'amd' || input.vendor === 'intel_or_igpu' ? input.vendor : 'nvidia';

  const vramGb = Number(input.vramGb);
  if (!Number.isFinite(vramGb) || vramGb < 0.5 || vramGb > 192) {
    throw new Error('仿真显存容量需在 0.5 GB ~ 192 GB 范围内。');
  }
  const ramGb = input.ramGb !== undefined ? Number(input.ramGb) : 32;
  const clampedRamGb = Number.isFinite(ramGb) ? Math.max(4, Math.min(512, ramGb)) : 32;

  let pagefileGb: number;
  if (input.pagefileGb !== undefined) {
    const parsedPf = Number(input.pagefileGb);
    if (!Number.isFinite(parsedPf) || parsedPf < 2 || parsedPf > 256) {
      throw new Error('仿真虚拟内存(页文件)容量需在 2 GB ~ 256 GB 范围内。');
    }
    pagefileGb = Math.round(parsedPf * 10) / 10;
  } else {
    pagefileGb = Math.max(8, Math.min(64, Math.round(clampedRamGb * 0.5)));
  }

  const explicitArch =
    input.archFamily && isGpuArchitectureFamily(input.archFamily) ? input.archFamily : undefined;

  const inferred = inferGpuArchitectureDetails({
    vendor: rawVendor,
    modelName,
    vramTotalBytes: Math.round(vramGb * GB),
    ...(input.isBlackwellSm120 !== undefined ? { isBlackwellSm120: input.isBlackwellSm120 } : {}),
    ...(input.isRdna3Or4 !== undefined ? { isRdna3Or4: input.isRdna3Or4 } : {}),
    ...(explicitArch ? { explicitArchFamily: explicitArch } : {}),
  });

  const profileId = sanitizeCustomProfileSlug(input.profileId ?? modelName);
  if (BUILTIN_ID_SET.has(profileId)) {
    throw new Error(`仿真画像 ID「${profileId}」与内置预设保留名冲突。`);
  }

  const hipTileCrashStrict =
    typeof input.hipTileCrashStrict === 'boolean'
      ? input.hipTileCrashStrict
      : inferred.defaultHipTileCrashStrict;

  const vramDisplay = Number.isInteger(vramGb) ? String(vramGb) : vramGb.toFixed(1);

  return {
    profileId,
    builtin: false,
    labelZh,
    badgeZh: `自定义 ${vramDisplay}G`,
    summaryZh:
      input.summaryZh?.trim() ||
      `用户自定义仿真显卡画像：${modelName}（${vramDisplay} GB 显存 / ${clampedRamGb} GB 内存 / ${pagefileGb} GB 页文件）`,
    vendor: inferred.vendor,
    archFamily: inferred.archFamily,
    supportsNativeFp8: inferred.supportsNativeFp8,
    computeThroughputIndex: inferred.computeThroughputIndex,
    modelName,
    vramTotalBytes: Math.round(vramGb * GB),
    ramTotalBytes: Math.round(clampedRamGb * GB),
    pagefileTotalBytes: Math.round(pagefileGb * GB),
    ...(inferred.computeCapability ? { computeCapability: inferred.computeCapability } : {}),
    isBlackwellSm120: inferred.isBlackwellSm120,
    isRdna3Or4: inferred.isRdna3Or4,
    pytorchVersion: inferred.pytorchVersion,
    recommendedProfile: inferred.recommendedProfile,
    hipTileCrashStrict,
  };
}

export function mergeTwinGpuProfiles(
  customProfiles: readonly TwinGpuProfileSpec[] = [],
): readonly TwinGpuProfileSpec[] {
  const seen = new Set<string>();
  const merged: TwinGpuProfileSpec[] = [];
  for (const item of BUILTIN_TWIN_GPU_PROFILES) {
    seen.add(item.profileId);
    merged.push(item);
  }
  for (const rawItem of customProfiles) {
    if (!rawItem?.profileId || seen.has(rawItem.profileId)) continue;
    seen.add(rawItem.profileId);
    merged.push(normalizeTwinGpuProfile({ ...rawItem, builtin: false }));
  }
  return merged;
}

export function findTwinGpuProfileById(
  profileId: TwinGpuProfileId | undefined,
  customProfiles: readonly TwinGpuProfileSpec[] = [],
): TwinGpuProfileSpec {
  const all = mergeTwinGpuProfiles(customProfiles);
  if (profileId) {
    const matched = all.find((p) => p.profileId === profileId);
    if (matched) return matched;
  }
  return BUILTIN_TWIN_GPU_PROFILES[0]!;
}

export function resolveTwinProfileDetectedGpu(
  profile: TwinGpuProfileSpec,
  hostDetectedGpu?: DetectedGpuHardwareInfo,
): DetectedGpuHardwareInfo {
  const normalized = normalizeTwinGpuProfile(profile);

  if (
    normalized.profileId === 'mirror_host_gpu' &&
    hostDetectedGpu &&
    hostDetectedGpu.vendor !== 'unknown'
  ) {
    const inferredHost = inferGpuArchitectureDetails({
      vendor: hostDetectedGpu.vendor,
      modelName: hostDetectedGpu.modelName,
      vramTotalBytes: hostDetectedGpu.vramTotalBytes,
      ...(hostDetectedGpu.computeCapability
        ? { computeCapability: hostDetectedGpu.computeCapability }
        : {}),
      isBlackwellSm120: hostDetectedGpu.isBlackwellSm120,
      isRdna3Or4: hostDetectedGpu.isRdna3Or4,
      ...(hostDetectedGpu.archFamily ? { explicitArchFamily: hostDetectedGpu.archFamily } : {}),
    });
    return {
      ...hostDetectedGpu,
      archFamily: hostDetectedGpu.archFamily ?? inferredHost.archFamily,
      supportsNativeFp8: hostDetectedGpu.supportsNativeFp8 ?? inferredHost.supportsNativeFp8,
      computeThroughputIndex:
        hostDetectedGpu.computeThroughputIndex ?? inferredHost.computeThroughputIndex,
      pagefileTotalBytes: hostDetectedGpu.pagefileTotalBytes ?? normalized.pagefileTotalBytes,
    };
  }

  const vramGb = normalized.vramTotalBytes / GB;
  const canBootstrapLocal =
    (normalized.vendor === 'nvidia' || normalized.vendor === 'amd') &&
    normalized.archFamily !== 'igpu_shared' &&
    vramGb >= 5.5;

  const recommendedKreaVariant: DetectedGpuHardwareInfo['recommendedKreaVariant'] =
    normalized.vendor === 'nvidia' && normalized.isBlackwellSm120
      ? 'nvfp4'
      : vramGb >= 11.5 && normalized.supportsNativeFp8
        ? 'fp8_scaled'
        : vramGb >= 11.5 && normalized.vendor !== 'intel_or_igpu'
          ? 'fp8_scaled'
          : 'warn_low_vram';

  const limitationReasonZh = !canBootstrapLocal
    ? normalized.archFamily === 'intel_arc_xpu'
      ? `当前仿真画像为 Intel Arc 独显（${vramGb.toFixed(0)} GB XPU），可在外部 Intel XPU ComfyUI 整合包流畅体验 SDXL / GGUF Q4；内置一键部署默认面向 CUDA/ROCm，建议接入外部整合包或使用零显存沙盒。`
      : normalized.vendor === 'intel_or_igpu' || normalized.archFamily === 'igpu_shared'
        ? '当前仿真画像为核显/轻薄本无独显环境（< 6GB 独显显存），不建议直接部署重型本地生图引擎，推荐使用零显存体验沙盒或连接远端算力。'
        : `当前仿真画像显存仅 ${vramGb.toFixed(1)} GB（低于 6 GB 安全下限），建议连接远端算力或使用零显存沙盒体验。`
    : undefined;

  return {
    vendor: normalized.vendor,
    modelName: normalized.modelName,
    vramTotalBytes: normalized.vramTotalBytes,
    ...(normalized.computeCapability ? { computeCapability: normalized.computeCapability } : {}),
    archFamily: normalized.archFamily,
    supportsNativeFp8: normalized.supportsNativeFp8,
    pagefileTotalBytes: normalized.pagefileTotalBytes,
    computeThroughputIndex: normalized.computeThroughputIndex,
    isBlackwellSm120: normalized.isBlackwellSm120,
    isRdna3Or4: normalized.isRdna3Or4,
    recommendedProfile: normalized.recommendedProfile,
    recommendedKreaVariant,
    canBootstrapLocal,
    ...(limitationReasonZh ? { limitationReasonZh } : {}),
  };
}

export function buildTwinEnvSnapshotManifest(params: {
  readonly profile: TwinGpuProfileSpec;
  readonly baseSnapshot: EnvSnapshotManifest;
  readonly hostDetectedGpu?: DetectedGpuHardwareInfo;
  readonly enabledCustomNodeIds?: readonly string[];
}): EnvSnapshotManifest {
  const { profile, baseSnapshot, hostDetectedGpu, enabledCustomNodeIds } = params;
  const normalized = normalizeTwinGpuProfile(profile);
  const effectiveGpu = resolveTwinProfileDetectedGpu(normalized, hostDetectedGpu);

  const pytorchVersion =
    normalized.profileId === 'mirror_host_gpu' && hostDetectedGpu
      ? hostDetectedGpu.vendor === 'amd'
        ? '2.12.0+rocm7.14.0'
        : effectiveGpu.archFamily === 'intel_arc_xpu'
          ? '2.6.0+xpu'
          : effectiveGpu.archFamily === 'igpu_shared'
            ? '2.6.0+cpu'
            : hostDetectedGpu.isBlackwellSm120
              ? '2.7.0+cu128'
              : '2.6.0+cu126'
      : normalized.pytorchVersion;

  const unetModels = new Set<string>(baseSnapshot.unetModels);
  if (effectiveGpu.isBlackwellSm120) {
    unetModels.add('krea2_turbo_nvfp4_mixed.safetensors');
  }

  return {
    ...baseSnapshot,
    gpuDeviceName: effectiveGpu.modelName,
    vramTotalBytes: effectiveGpu.vramTotalBytes,
    ramTotalBytes: normalized.ramTotalBytes,
    pagefileTotalBytes: effectiveGpu.pagefileTotalBytes ?? normalized.pagefileTotalBytes,
    pytorchVersion,
    ...(effectiveGpu.archFamily ? { archFamily: effectiveGpu.archFamily } : {}),
    ...(effectiveGpu.computeThroughputIndex !== undefined
      ? { computeThroughputIndex: effectiveGpu.computeThroughputIndex }
      : {}),
    unetModels: [...unetModels],
    controlnetModels:
      baseSnapshot.controlnetModels && baseSnapshot.controlnetModels.length > 0
        ? [...baseSnapshot.controlnetModels]
        : [...DEFAULT_TWIN_CONTROLNET_MODELS],
    ...(enabledCustomNodeIds ? { customNodes: [...enabledCustomNodeIds] } : {}),
  };
}
/** Approximate resident weight set in GiB, including offloaded text encoders. */
export function creativeFootprint(unet: string, flux: boolean, video: boolean) {
  const q4 = /\.gguf$/i.test(unet);
  const lowVramOffload = /int8[_-]?offload|minimax_h3.*low/i.test(unet);
  if (video) return { gib: lowVramOffload ? 7.1 : q4 ? 12 : 19, stepFactor: lowVramOffload ? 3.1 : 2.6 };
  if (/qwen[_-]image[_-]edit/i.test(unet)) return { gib: q4 ? 17.3 : 24.2, stepFactor: 1.65 };
  if (flux) return { gib: q4 ? 11.6 : 16.8, stepFactor: 1.15 };
  return undefined;
}
