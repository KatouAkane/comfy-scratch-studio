import {
  BLOCK_CATALOG,
  type CompileOutput,
  type ExecutionGateMode,
  type ModelArch,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
  type TrainingCaptionStyle,
  type TrainingCloudCostEstimate,
  type TrainingCloudProviderId,
  type TrainingLocalRiskPrecheck,
} from '../../shared/index.js';
import { buildPresetWorkspaceAst, compileWorkspaceAst } from '../../compiler/index.js';
import { mountLoraIntoWorkspace } from '../lora-hub.js';
import {
  RX9070XT_VRAM_BYTES,
  WINDOWS_PAGEFILE_BYTES,
  KREA2_BASE_FOOTPRINT_BYTES,
  ILLUSTRIOUS_BASE_FOOTPRINT_BYTES,
  TrainerHubError,
} from './contracts.js';

interface CloudProviderRateSpec {
  readonly providerName: string;
  readonly gpuSpec: string;
  readonly currency: 'USD' | 'CNY';
  readonly hourlyRateByArch: Readonly<Record<Exclude<ModelArch, 'universal'>, number>>;
  readonly storageFee: number;
  readonly speedMultiplier: number;
  readonly billingNoteZh: string;
}

const CLOUD_PROVIDER_CATALOG: Readonly<Record<TrainingCloudProviderId, CloudProviderRateSpec>> = {
  runpod: {
    providerName: 'RunPod · ai-toolkit Cloud GPU (RTX 4090)',
    gpuSpec: 'NVIDIA RTX 4090 24GB',
    currency: 'USD',
    hourlyRateByArch: { krea2: 0.79, flux: 0.79, illustrious: 0.49 },
    storageFee: 0.04,
    speedMultiplier: 1.0,
    billingNoteZh: '按秒计费，含容器卷临时缓存与 .safetensors 权重回传估算（实际以 RunPod 账单为准）',
  },
  autodl: {
    providerName: 'AutoDL 国内算力 · ai-toolkit (RTX 4090D)',
    gpuSpec: 'NVIDIA RTX 4090D 24GB',
    currency: 'CNY',
    hourlyRateByArch: { krea2: 2.58, flux: 2.58, illustrious: 1.98 },
    storageFee: 0.2,
    speedMultiplier: 1.05,
    billingNoteZh: '国内直连低延迟，按分钟计费，含系统盘数据挂载与模型回传预估',
  },
  modal: {
    providerName: 'Modal Serverless · ai-toolkit (A100 40GB)',
    gpuSpec: 'NVIDIA A100 40GB',
    currency: 'USD',
    hourlyRateByArch: { krea2: 1.1, flux: 1.1, illustrious: 0.78 },
    storageFee: 0.05,
    speedMultiplier: 0.76,
    billingNoteZh: '大显存免梯度检查点抖动，训练速度提升约 24%，按 GPU 实际占用秒数计费',
  },
  custom_worker: {
    providerName: '自定义远端 ai-toolkit Worker',
    gpuSpec: '自托管远端 GPU',
    currency: 'USD',
    hourlyRateByArch: { krea2: 0, flux: 0, illustrious: 0 },
    storageFee: 0,
    speedMultiplier: 1.0,
    billingNoteZh: '连接您自建的远端 ostris/ai-toolkit HTTP Worker（无第三方云端算力扣费）',
  },
};

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function yamlQuote(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${clean}"`;
}

export function sanitizeLoraSlug(
  raw: string,
  baseArch: Exclude<ModelArch, 'universal'>,
): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.safetensors$/i, '')
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  const core = cleaned || 'custom_lora';
  return core.startsWith(`${baseArch}_`) ? core : `${baseArch}_${core}`;
}

export function getCaptionStyleForArch(
  baseArch: Exclude<ModelArch, 'universal'>,
): TrainingCaptionStyle {
  return baseArch !== 'illustrious' ? 'natural_language' : 'danbooru_tags';
}

export function normalizeCaptionForArch(
  caption: string,
  baseArch: Exclude<ModelArch, 'universal'>,
  triggerWord: string,
  ensureTrigger = true,
): string {
  const cleanTrigger = triggerWord.trim();
  const normalizedRaw = caption.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();

  if (baseArch === 'illustrious') {
    const rawTags = normalizedRaw
      .split(/[,，]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const deduped: string[] = [];
    const seen = new Set<string>();
    if (ensureTrigger && cleanTrigger) {
      deduped.push(cleanTrigger);
      seen.add(cleanTrigger.toLowerCase());
    }
    for (const tag of rawTags) {
      const key = tag.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(tag);
      }
    }
    return deduped.join(', ');
  }

  // Krea 2 Turbo natural language sentence style
  if (!normalizedRaw) {
    return ensureTrigger && cleanTrigger
      ? `${cleanTrigger}, crisp cinematic natural lighting, authentic fine texture`
      : 'crisp cinematic natural lighting, authentic fine texture';
  }
  // Collapse accidentally repeated leading trigger tokens (e.g. "foo, foo, ...")
  const escapedTrigger = cleanTrigger.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const dedupedRaw = cleanTrigger
    ? normalizedRaw.replace(
        new RegExp(`^(${escapedTrigger}(?:\\s*[,，]\\s*${escapedTrigger})+)`, 'i'),
        cleanTrigger,
      )
    : normalizedRaw;
  if (!ensureTrigger || !cleanTrigger) {
    return dedupedRaw;
  }
  if (dedupedRaw.toLowerCase().includes(cleanTrigger.toLowerCase())) {
    return dedupedRaw;
  }
  return `${cleanTrigger}, ${dedupedRaw}`;
}

export function formatAspectRatioLabel(width: number, height: number): string {
  if (width <= 0 || height <= 0) return '1:1';
  const ratio = width / height;
  if (Math.abs(ratio - 1) <= 0.1) return '1:1';
  if (Math.abs(ratio - 3 / 4) <= 0.1) return '3:4';
  if (Math.abs(ratio - 4 / 3) <= 0.1) return '4:3';
  if (Math.abs(ratio - 2 / 3) <= 0.1) return '2:3';
  if (Math.abs(ratio - 3 / 2) <= 0.1) return '3:2';
  if (Math.abs(ratio - 9 / 16) <= 0.12) return '9:16';
  if (Math.abs(ratio - 16 / 9) <= 0.12) return '16:9';
  return `${width}:${height}`;
}

export function buildCropPreviewHint(
  width: number,
  height: number,
  baseArch: Exclude<ModelArch, 'universal'>,
): string {
  const ratio = height > 0 ? width / height : 1;
  if (baseArch !== 'illustrious') {
    if (ratio > 1.2) return '自动分桶 1536×1024 (横向居中裁切)';
    if (ratio < 0.82) return '自动分桶 1024×1536 (纵向居中裁切)';
    return '自动分桶 1024×1024 (等比居中裁切)';
  }
  if (ratio > 1.2) return 'SDXL 分桶 1152×896 (横向居中裁切)';
  if (ratio < 0.82) return 'SDXL 分桶 896×1152 (纵向居中裁切)';
  return 'SDXL 分桶 1024×1024 (方图居中裁切)';
}

/**
 * Extracts real pixel dimensions & MIME type from PNG / JPEG / WebP binary headers.
 */
export function parseImageDimensions(
  buffer: Buffer,
): { readonly width: number; readonly height: number; readonly mime: string; readonly ext: string } | null {
  if (buffer.length < 16) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { width, height, mime: 'image/png', ext: '.png' };
    }
  }

  // JPEG: FF D8 ... SOF0 (C0) / SOF2 (C2)
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1] ?? 0;
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buffer.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        const height = buffer.readUInt16BE(offset + 5);
        const width = buffer.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) {
          return { width, height, mime: 'image/jpeg', ext: '.jpg' };
        }
      }
      offset += 2 + segLen;
    }
    return { width: 1024, height: 1024, mime: 'image/jpeg', ext: '.jpg' };
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 30 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunk = buffer.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buffer.length >= 30) {
      const width = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16));
      const height = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16));
      return { width, height, mime: 'image/webp', ext: '.webp' };
    }
    if (chunk === 'VP8 ' && buffer.length >= 30) {
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) {
        return { width, height, mime: 'image/webp', ext: '.webp' };
      }
    }
    return { width: 1024, height: 1024, mime: 'image/webp', ext: '.webp' };
  }

  return null;
}

/**
 * Generates an authentic `ostris/ai-toolkit` YAML configuration tailored for
 * Krea 2 Turbo (flow-matching FP8/BF16) or Illustrious (SDXL Danbooru tags).
 */
export function buildAiToolkitYamlConfig(params: {
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly triggerWord: string;
  readonly loraSlug?: string;
  readonly datasetDir: string;
  readonly steps: number;
  readonly loraRank: number;
  readonly learningRate: number;
  readonly providerId?: TrainingCloudProviderId;
}): string {
  const usesFlow = params.baseArch !== 'illustrious';
  const slug = sanitizeLoraSlug(params.loraSlug ?? params.triggerWord, params.baseArch);
  const modelRef = params.baseArch === 'flux' ? 'flux1-dev-fp8.safetensors' : usesFlow
    ? 'krea2_turbo_fp8_scaled.safetensors'
    : 'illustrious_xl_v1.safetensors';
  const resolution = usesFlow ? '[768, 1024, 1536]' : '[1024]';
  const samplePrompt = usesFlow
    ? `${params.triggerWord}, 35mm Kodak Vision3 cinematic portrait, volumetric rim light, natural skin texture`
    : `${params.triggerWord}, masterpiece, best quality, ultra-detailed illustration, delicate painterly brushstrokes`;
  const sampleNeg = usesFlow
    ? ''
    : 'lowres, bad anatomy, bad hands, worst quality, blurry, watermark';

  const lines = [
    '# Generated by dsh-plugin-comfy-scratch (ostris/ai-toolkit v1 compatible)',
    'job: extension',
    'config:',
    `  name: ${yamlQuote(slug)}`,
    '  process:',
    '    - type: sd_trainer',
    `      training_folder: ${yamlQuote(`output/${params.baseArch}_loras`)}`,
    '      device: cuda:0',
    `      trigger_word: ${yamlQuote(params.triggerWord)}`,
    '      network:',
    '        type: lora',
    `        linear: ${params.loraRank}`,
    `        linear_alpha: ${params.loraRank}`,
    '      save:',
    '        dtype: float16',
    `        save_every: ${Math.max(200, Math.round(params.steps / 3))}`,
    '        max_step_saves_to_keep: 2',
    '        format: safetensors',
    '      datasets:',
    `        - folder_path: ${yamlQuote(params.datasetDir)}`,
    '          caption_ext: "txt"',
    '          caption_dropout_rate: 0.05',
    `          shuffle_tokens: ${usesFlow ? 'false' : 'true'}`,
    ...(usesFlow ? [] : ['          keep_tokens: 1']),
    '          cache_latents_to_disk: true',
    `          resolution: ${resolution}`,
    '      train:',
    `        batch_size: ${usesFlow ? 1 : 2}`,
    `        steps: ${params.steps}`,
    '        gradient_accumulation_steps: 1',
    '        train_unet: true',
    '        train_text_encoder: false',
    '        gradient_checkpointing: true',
    `        noise_scheduler: ${usesFlow ? 'flowmatch' : 'ddpm'}`,
    '        optimizer: adamw8bit',
    `        lr: ${params.learningRate}`,
    '        dtype: bf16',
    '      model:',
    `        name_or_path: ${yamlQuote(modelRef)}`,
    `        arch: ${yamlQuote(usesFlow ? params.baseArch : 'sdxl')}`,
    ...(usesFlow ? ['        quantize: true'] : ['        is_xl: true', '        quantize: false']),
    '      sample:',
    '        sampler: flowmatch',
    `        sample_every: ${Math.max(200, Math.round(params.steps / 3))}`,
    `        width: ${usesFlow ? 1536 : 1024}`,
    `        height: ${usesFlow ? 864 : 1024}`,
    '        prompts:',
    `          - ${yamlQuote(samplePrompt)}`,
    `        neg: ${yamlQuote(sampleNeg)}`,
    '        seed: 42',
    `        guidance_scale: ${usesFlow ? 1.0 : 5.5}`,
    `        sample_steps: ${usesFlow ? 12 : 24}`,
  ];
  return lines.join('\n');
}

/**
 * Itemized cloud GPU cost & duration estimator for `ai-toolkit` runs.
 */
export function estimateCloudTrainingCost(params: {
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly providerId: TrainingCloudProviderId;
  readonly approvedImageCount: number;
  readonly steps: number;
  readonly loraRank: number;
}): { readonly estimatedMinutes: number; readonly cloudCostEstimate: TrainingCloudCostEstimate } {
  const provider = CLOUD_PROVIDER_CATALOG[params.providerId] ?? CLOUD_PROVIDER_CATALOG.runpod;
  const baseMinutesAt1200 = params.baseArch !== 'illustrious' ? 28 : 18;
  const rankFactor = params.loraRank >= 64 ? 1.24 : params.loraRank >= 32 ? 1.12 : 1.0;
  const datasetPrepOverheadMin = Math.min(6, Math.max(1, Math.round(params.approvedImageCount / 16)));
  const estimatedMinutes = Math.max(
    12,
    Math.round(
      (params.steps / 1200) * baseMinutesAt1200 * rankFactor * provider.speedMultiplier +
        datasetPrepOverheadMin,
    ),
  );
  const unitPricePerHour = provider.hourlyRateByArch[params.baseArch];
  const computeAmount = Math.round(((estimatedMinutes / 60) * unitPricePerHour) * 100) / 100;
  const storageTransferAmount = provider.storageFee;
  const estimatedAmount = Math.round((computeAmount + storageTransferAmount) * 100) / 100;

  return {
    estimatedMinutes,
    cloudCostEstimate: {
      providerId: params.providerId,
      providerName: provider.providerName,
      gpuSpec: provider.gpuSpec,
      currency: provider.currency,
      unitPricePerHour,
      computeAmount,
      storageTransferAmount,
      estimatedAmount,
      billingNoteZh: provider.billingNoteZh,
    },
  };
}

/**
 * Evaluates local training OOM/pagefile crash risk against the verified target hardware baseline:
 * AMD Radeon RX 9070 XT (15.92GB usable VRAM) + 32GB RAM with only 8.7GB Windows pagefile.
 */
export function evaluateLocalHardwareRiskPrecheck(params: {
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly loraRank: number;
  readonly gpuName?: string;
  readonly vramTotalBytes?: number;
  readonly pagefileTotalBytes?: number;
}): TrainingLocalRiskPrecheck {
  const GB = 1024 * 1024 * 1024;
  const gpuName = params.gpuName?.trim() || 'AMD Radeon RX 9070 XT (gfx1201)';
  const vramTotalBytes = params.vramTotalBytes ?? RX9070XT_VRAM_BYTES;
  const pagefileTotalBytes = params.pagefileTotalBytes ?? WINDOWS_PAGEFILE_BYTES;
  const usesFlow = params.baseArch !== 'illustrious';
  const baseModelFootprintBytes = usesFlow
    ? KREA2_BASE_FOOTPRINT_BYTES
    : ILLUSTRIOUS_BASE_FOOTPRINT_BYTES;
  const rankOverheadBytes = params.loraRank * 24 * 1024 * 1024;
  const estimatedPeakVramBytes = usesFlow
    ? baseModelFootprintBytes + 8_200_000_000 + rankOverheadBytes
    : baseModelFootprintBytes + 7_400_000_000 + rankOverheadBytes;
  const overflowBytes = Math.max(0, estimatedPeakVramBytes - vramTotalBytes);
  const estimatedPagefilePressureBytes = usesFlow
    ? overflowBytes + 3_200_000_000
    : Math.max(2_400_000_000, overflowBytes + 1_800_000_000);

  const highOomRisk = usesFlow
    ? vramTotalBytes < 22 * GB ||
      overflowBytes >= 4 * GB ||
      estimatedPagefilePressureBytes >= pagefileTotalBytes * 0.85 ||
      params.loraRank >= 64
    : overflowBytes >= 4 * GB ||
      estimatedPagefilePressureBytes >= pagefileTotalBytes * 0.85 ||
      params.loraRank >= 64;

  const vramGb = (vramTotalBytes / GB).toFixed(2);
  const pagefileGb = (pagefileTotalBytes / GB).toFixed(1);
  const peakGb = (estimatedPeakVramBytes / GB).toFixed(1);
  const spillGb = (estimatedPagefilePressureBytes / GB).toFixed(1);

  if (usesFlow) {
    return {
      gpuName,
      vramTotalBytes,
      pagefileTotalBytes,
      baseModelFootprintBytes,
      estimatedPeakVramBytes,
      estimatedPagefilePressureBytes,
      riskLevel: highOomRisk ? 'critical' : 'elevated',
      highOomRisk,
      recommendationZh: highOomRisk
        ? '强烈建议保持「☁ 云端 ai-toolkit 训练（默认推荐）」，避免本机显存与页文件双重打爆。'
        : '当前显卡显存与页文件余量较充裕，仍优先推荐云端 ai-toolkit 以保持本机零阻塞流畅体验。',
      warningZh: highOomRisk
        ? `高危预警：${params.baseArch === 'flux' ? 'FLUX.1 按多模态档估算' : 'Krea 2 三件套基座'} 17.43GB，当前 ${gpuName} 显存 ${vramGb}GB，训练梯度峰值约 ${peakGb}GB，预计向 Windows 页文件溢出 ${spillGb}GB（当前页文件上限仅 ${pagefileGb}GB），本地训练极易触发页文件耗尽 OOM / 驱动重置，强烈建议保持云端 ai-toolkit 训练。`
        : `风险可控：当前 ${gpuName}（${vramGb}GB 显存 / ${pagefileGb}GB 页文件）运行 ${params.baseArch === 'flux' ? 'FLUX.1' : 'Krea 2'}（基座 17.43GB，训练峰值约 ${peakGb}GB）页文件压力约 ${spillGb}GB，在安全阈值内；如需解放电脑仍推荐使用云端 ai-toolkit。`,
    };
  }

  return {
    gpuName,
    vramTotalBytes,
    pagefileTotalBytes,
    baseModelFootprintBytes,
    estimatedPeakVramBytes,
    estimatedPagefilePressureBytes,
    riskLevel: highOomRisk ? 'critical' : 'elevated',
    highOomRisk,
    recommendationZh: '推荐使用云端 ai-toolkit（24GB+ 独立显存），本机保持 0 显存占用与流畅体验。',
    warningZh: highOomRisk
      ? `高危预警：Illustrious (Rank ${params.loraRank}) 训练峰值约 ${peakGb}GB，超出或逼近 ${gpuName} ${vramGb}GB 显存上限且挤压仅 ${pagefileGb}GB 的系统页文件（预计占用 ${spillGb}GB），强烈建议改用云端 ai-toolkit。`
      : vramTotalBytes >= 22 * GB
        ? `风险可控：当前 ${gpuName}（${vramGb}GB 显存 / ${pagefileGb}GB 页文件）本地训练 Illustrious (SDXL) 峰值约 ${peakGb}GB，显存与页文件余量充裕；优先推荐云端 ai-toolkit 以避免长时间占用本机。`
        : `风险提示：Illustrious (SDXL) 本地训练峰值约 ${peakGb}GB，仍会显著占用 ${gpuName} ${vramGb}GB 显存与 ${pagefileGb}GB 系统页文件并阻塞电脑，优先推荐云端 ai-toolkit 训练。`,
  };
}

/**
 * Pure helper: constructs a guardrail-safe Scratch verification canvas populated with
 * the newly trained `.safetensors` LoRA, its trigger word, and balanced hardware preset
 * (VAE Tiled 512/64 locked, single KSampler, Krea 2 cfg=1.0 locked).
 */
export function buildVerificationCanvasWorkspace(params: {
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly relativeLoraPath: string;
  readonly triggerWord: string;
  readonly gateMode: ExecutionGateMode;
  readonly strengthModel?: number;
  readonly expectedLoraSha256?: string;
  readonly sourceTrainingSessionId?: string;
}): {
  readonly workspace: ScratchWorkspaceAst;
  readonly compiled: CompileOutput;
  readonly mountedBlockId: string;
  readonly promptBlockId: string;
  readonly summaryZh: string;
} {
  const usesFlow = params.baseArch !== 'illustrious';
  const presetId = usesFlow
    ? 'break_dimension_cinema_lighting'
    : 'delicate_brush_anime_wallpaper';
  let baseWs = buildPresetWorkspaceAst(presetId, {
    gateMode: params.gateMode,
    tier: 'balanced_864p',
  });

  if (params.baseArch === 'flux') {
    const fluxBlocks: Record<string, ScratchBlockNode> = {};
    for (const block of Object.values(baseWs.blocks)) {
      fluxBlocks[block.id] = block.kind === 'model_krea2_loader'
        ? { ...block, arch: 'flux', kind: 'model_flux_loader', params: BLOCK_CATALOG.model_flux_loader.defaultParams }
        : { ...block, arch: block.arch === 'universal' ? 'universal' : 'flux' };
    }
    baseWs = { ...baseWs, blocks: fluxBlocks };
  }
  const cleanTrigger = params.triggerWord.trim() || 'custom_lora';
  const mounted = mountLoraIntoWorkspace(baseWs, {
    loraName: params.relativeLoraPath,
    arch: params.baseArch,
    triggerWords: [cleanTrigger],
    strengthModel: params.strengthModel ?? 0.8,
    strengthClip: params.strengthModel ?? 0.8,
    autoInjectTriggers: true,
    ...(params.expectedLoraSha256 ? { expectedLoraSha256: params.expectedLoraSha256 } : {}),
    ...(params.sourceTrainingSessionId
      ? { sourceTrainingSessionId: params.sourceTrainingSessionId }
      : {}),
  });

  if (!mounted.mounted) {
    throw new TrainerHubError('INVALID_INPUT', mounted.reasonZh, 422);
  }

  const blocks: Record<string, ScratchBlockNode> = { ...mounted.workspace.blocks };
  let promptBlockId = '';
  for (const node of Object.values(blocks)) {
    if (node.kind === 'prompt_positive') {
      promptBlockId = node.id;
      if (usesFlow) {
        const verificationPrompt = `${cleanTrigger}, cinematic 35mm Kodak Vision3 500T film photograph, authentic skin and material texture, dramatic volumetric rimlight, shallow depth of field, LoRA acceptance test shot`;
        blocks[node.id] = {
          ...node,
          params: {
            ...node.params,
            text: verificationPrompt,
          },
        };
      } else {
        const existingTags = Array.isArray(node.params.tags)
          ? node.params.tags.filter((t): t is string => typeof t === 'string')
          : [];
        const dedupedTags = [
          cleanTrigger,
          ...existingTags.filter((t) => t.toLowerCase() !== cleanTrigger.toLowerCase()),
        ];
        blocks[node.id] = {
          ...node,
          params: {
            ...node.params,
            tags: dedupedTags,
          },
        };
      }
      break;
    }
  }

  const workspace: ScratchWorkspaceAst = {
    ...mounted.workspace,
    title: `验收画布 · ${cleanTrigger} (${params.baseArch === 'flux' ? 'FLUX.1 中档' : usesFlow ? 'Krea 2 中档' : 'Illustrious 中档'})`,
    blocks,
    updatedAt: new Date().toISOString(),
  };

  const compiled = compileWorkspaceAst(workspace);
  if (!compiled.ok) {
    throw new TrainerHubError(
      'INVALID_INPUT',
      `验收画布未能通过 RX 9070 XT 硬件红线编译校验：${compiled.summaryZh}`,
      422,
    );
  }

  return {
    workspace,
    compiled,
    mountedBlockId: mounted.blockId,
    promptBlockId,
    summaryZh: `已一键生成「${cleanTrigger}」验收画布（${params.baseArch === 'flux' ? 'FLUX.1 中档' : usesFlow ? 'Krea 2 中档 1536×864 · cfg=1.0' : 'Illustrious 中档 1344×768 · 纯像素放大'} · ⬡ VAE 512/64 锁定），请审阅后点击「▶ 生成」验收首图。`,
  };
}
