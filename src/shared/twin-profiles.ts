import type {
  BuiltinTwinGpuProfileId,
  CustomTwinGpuProfileInput,
  DetectedGpuHardwareInfo,
  DetectedGpuVendor,
  EnvSnapshotManifest,
  HardwareBackendProfile,
  TwinGpuProfileId,
  TwinGpuProfileSpec,
} from './types.js';

const GB = 1024 * 1024 * 1024;

export const SANDBOX_DISPLAY_NAME_ZH = '内置零显存体验沙盒';

export const DEFAULT_TWIN_CONTROLNET_MODELS: readonly string[] = [
  'controlnet-union-sdxl-promax.safetensors',
  'flux-krea-union-controlnet-fp8.safetensors',
];

export const BUILTIN_TWIN_GPU_PROFILES: readonly TwinGpuProfileSpec[] = [
  {
    profileId: 'mirror_host_gpu',
    builtin: true,
    labelZh: '🪞 自动镜像本机显卡（默认无感体验）',
    badgeZh: '推荐默认',
    summaryZh:
      '0 显存占用 · 自动镜像本机探测到的真实显卡型号与显存推荐策略，未安装 ComfyUI 也能秒试全部积木与控图生图流程',
    vendor: 'nvidia',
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
    profileId: 'rx9070xt_16g_rocm',
    builtin: true,
    labelZh: '🔴 AMD Radeon RX 9070 XT (16GB ROCm 严苛压力档)',
    badgeZh: 'ROCm 红线基准',
    summaryZh:
      '模拟 gfx1201 15.92GB 可用显存 + 8.7GB 页文件高压环境，严格执行裸 VAE / 小分块 HIP 静默死锁与二遍采样压力仿真',
    vendor: 'amd',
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
    profileId: 'rtx5070_8g_blackwell',
    builtin: true,
    labelZh: '🟢 NVIDIA GeForce RTX 5070 Laptop (8GB Blackwell sm_120)',
    badgeZh: 'RTX 50系 NVFP4',
    summaryZh:
      '模拟新一代 Blackwell 架构（Compute 12.0），自动高亮 Krea 2 NVFP4 硬件原生加速包与 8G 免换页极速推荐',
    vendor: 'nvidia',
    modelName: 'NVIDIA GeForce RTX 5070 Laptop GPU',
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
    profileId: 'rtx4060_8g_cuda',
    builtin: true,
    labelZh: '🔵 NVIDIA GeForce RTX 4060 (8GB Ada 甜品卡档)',
    badgeZh: '8G 主流甜品卡',
    summaryZh:
      '模拟主流 8G 显存甜品卡（sm_89），验证 SDXL 二次元/写实免换页高速推荐与 >12G 大模型换页预警',
    vendor: 'nvidia',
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
    profileId: 'igpu_ultrabook',
    builtin: true,
    labelZh: '💻 核显轻薄本 (Intel Iris Xe / Radeon 780M 无独显档)',
    badgeZh: '核显兜底测试',
    summaryZh:
      '模拟无独立大显存轻薄本环境，自动禁用重型本地部署按钮并引导零显存沙盒或远端算力附着',
    vendor: 'intel_or_igpu',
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

const BUILTIN_ID_SET = new Set<string>(BUILTIN_TWIN_GPU_PROFILES.map((p) => p.profileId));

export function isBuiltinTwinGpuProfileId(value: string): value is BuiltinTwinGpuProfileId {
  return BUILTIN_ID_SET.has(value);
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

  const vendor: Exclude<DetectedGpuVendor, 'unknown'> =
    input.vendor === 'amd' || input.vendor === 'intel_or_igpu' ? input.vendor : 'nvidia';

  const vramGb = Number(input.vramGb);
  if (!Number.isFinite(vramGb) || vramGb < 0.5 || vramGb > 192) {
    throw new Error('仿真显存容量需在 0.5 GB ~ 192 GB 范围内。');
  }
  const ramGb = input.ramGb !== undefined ? Number(input.ramGb) : 32;
  const clampedRamGb = Number.isFinite(ramGb) ? Math.max(4, Math.min(512, ramGb)) : 32;

  const isBlackwellSm120 =
    vendor === 'nvidia' &&
    (input.isBlackwellSm120 === true || /\brtx\s*50\d{2}\b|blackwell|sm_?120/i.test(modelName));
  const isRdna3Or4 =
    vendor === 'amd' &&
    (input.isRdna3Or4 === true || /\brx\s*(?:7\d{3}|9\d{3})\b|rdna\s*[34]|gfx1[12]/i.test(modelName));

  const recommendedProfile: HardwareBackendProfile =
    vendor === 'amd' ? 'rocm_rx9070xt' : 'cuda_nvidia';

  const pytorchVersion =
    vendor === 'amd'
      ? '2.12.0+rocm7.14.0'
      : vendor === 'intel_or_igpu'
        ? '2.6.0+cpu'
        : isBlackwellSm120
          ? '2.7.0+cu128'
          : '2.6.0+cu126';

  const profileId = sanitizeCustomProfileSlug(input.profileId ?? modelName);
  if (BUILTIN_ID_SET.has(profileId)) {
    throw new Error(`仿真画像 ID「${profileId}」与内置预设保留名冲突。`);
  }

  const computeCap =
    vendor === 'nvidia' ? (isBlackwellSm120 ? '12.0' : '8.9') : undefined;

  return {
    profileId,
    builtin: false,
    labelZh,
    badgeZh: `自定义 ${vramGb}G`,
    summaryZh:
      input.summaryZh?.trim() ||
      `用户自定义仿真显卡画像：${modelName}（${vramGb} GB 显存 / ${clampedRamGb} GB 内存）`,
    vendor,
    modelName,
    vramTotalBytes: Math.round(vramGb * GB),
    ramTotalBytes: Math.round(clampedRamGb * GB),
    pagefileTotalBytes: Math.round(Math.max(8, Math.min(64, clampedRamGb * 0.5)) * GB),
    ...(computeCap ? { computeCapability: computeCap } : {}),
    isBlackwellSm120,
    isRdna3Or4,
    pytorchVersion,
    recommendedProfile,
    hipTileCrashStrict: vendor === 'amd',
  };
}

export function mergeTwinGpuProfiles(
  customProfiles: readonly TwinGpuProfileSpec[] = [],
): readonly TwinGpuProfileSpec[] {
  const seen = new Set<string>();
  const merged: TwinGpuProfileSpec[] = [];
  for (const item of [...BUILTIN_TWIN_GPU_PROFILES, ...customProfiles]) {
    if (!item?.profileId || seen.has(item.profileId)) continue;
    seen.add(item.profileId);
    merged.push(item);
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
  if (
    profile.profileId === 'mirror_host_gpu' &&
    hostDetectedGpu &&
    hostDetectedGpu.vendor !== 'unknown'
  ) {
    return hostDetectedGpu;
  }

  const vramGb = profile.vramTotalBytes / GB;
  const canBootstrapLocal =
    (profile.vendor === 'nvidia' || profile.vendor === 'amd') && vramGb >= 5.5;

  const recommendedKreaVariant: DetectedGpuHardwareInfo['recommendedKreaVariant'] =
    profile.vendor === 'nvidia' && profile.isBlackwellSm120
      ? 'nvfp4'
      : vramGb >= 11.5
        ? 'fp8_scaled'
        : 'warn_low_vram';

  const limitationReasonZh = !canBootstrapLocal
    ? profile.vendor === 'intel_or_igpu'
      ? '当前仿真画像为核显/轻薄本无独显环境（< 6GB 独显显存），不建议直接部署重型本地生图引擎，推荐使用零显存体验沙盒或连接远端算力。'
      : `当前仿真画像显存仅 ${vramGb.toFixed(1)} GB（低于 6 GB 安全下限），建议连接远端算力或使用零显存沙盒体验。`
    : undefined;

  return {
    vendor: profile.vendor,
    modelName: profile.modelName,
    vramTotalBytes: profile.vramTotalBytes,
    ...(profile.computeCapability ? { computeCapability: profile.computeCapability } : {}),
    isBlackwellSm120: profile.isBlackwellSm120,
    isRdna3Or4: profile.isRdna3Or4,
    recommendedProfile: profile.recommendedProfile,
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
  const effectiveGpu = resolveTwinProfileDetectedGpu(profile, hostDetectedGpu);

  const pytorchVersion =
    profile.profileId === 'mirror_host_gpu' && hostDetectedGpu
      ? hostDetectedGpu.vendor === 'amd'
        ? '2.12.0+rocm7.14.0'
        : hostDetectedGpu.isBlackwellSm120
          ? '2.7.0+cu128'
          : '2.6.0+cu126'
      : profile.pytorchVersion;

  const unetModels = new Set<string>(baseSnapshot.unetModels);
  if (effectiveGpu.isBlackwellSm120) {
    unetModels.add('krea2_turbo_nvfp4_mixed.safetensors');
  }

  return {
    ...baseSnapshot,
    gpuDeviceName: effectiveGpu.modelName,
    vramTotalBytes: effectiveGpu.vramTotalBytes,
    ramTotalBytes: profile.ramTotalBytes,
    pagefileTotalBytes: profile.pagefileTotalBytes,
    pytorchVersion,
    unetModels: [...unetModels],
    controlnetModels:
      baseSnapshot.controlnetModels && baseSnapshot.controlnetModels.length > 0
        ? [...baseSnapshot.controlnetModels]
        : [...DEFAULT_TWIN_CONTROLNET_MODELS],
    ...(enabledCustomNodeIds ? { customNodes: [...enabledCustomNodeIds] } : {}),
  };
}
