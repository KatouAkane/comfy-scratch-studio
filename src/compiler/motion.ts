import { BLOCK_CATALOG } from '../shared/index.js';
import type { ComfyPromptGraph, CompileDiagnostic, HardwareTierId, ScratchBlockNode } from '../shared/index.js';
import type { ActiveWorkflowTopology, ValidateAstGuardrailsOptions } from './guardrails.js';

export const videoTile = { tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 };
export const videoLimits = {
  safe_720p: [33, 832, 480],
  balanced_864p: [49, 960, 544],
  high_1080p: [65, 1280, 720],
} as const;

export function isVideo(prompt: ComfyPromptGraph) {
  return Object.values(prompt).some(n => ['WanImageToVideo', 'EmptyHunyuanLatentVideo', 'SaveAnimatedWEBP'].includes(n.class_type));
}

export function safeVideoTile(inputs: Record<string, unknown>) {
  return Object.entries(videoTile).every(([k, v]) => inputs[k] === v);
}

export function wanSource(t: ActiveWorkflowTopology, motion: ScratchBlockNode) {
  if (String(motion.params.sourceImagePath ?? '').trim()) return motion;
  return t.activeBlocks.find(b => ['image_load_img2img', 'image_instruction_edit', 'reference_character_lock',
    'controlnet_guidance'].includes(b.kind) && String(b.params.imagePath ?? '').trim());
}

export function videoInputs(t: ActiveWorkflowTopology, block: ScratchBlockNode, vramGb?: number) {
  const [, w, h] = videoLimits[vramGb && vramGb < 10 ? 'safe_720p' : t.tier];
  const canvas = t.latentBlocks[0]?.params;
  const custom = canvas?.followHardwareTier === false;
  const p = block.params;
  return {
    width: p.width ?? (custom ? canvas.width : w),
    height: p.height ?? (custom ? canvas.height : h),
    length: p.frameCount ?? 33,
    batch_size: p.batch_size ?? p.batchSize ?? canvas?.batchSize ?? 1,
  };
}

export function videoDiagnostics(prompt: ComfyPromptGraph, tier: HardwareTierId, vramGb?: number,backend?:string) {
  const result: CompileDiagnostic[] = [];
  if (!isVideo(prompt)) return result;
  const [frames, edge] = videoLimits[vramGb && vramGb < 10 ? 'safe_720p' : tier];
  const nodes = Object.values(prompt);
  const decoders = nodes.filter(n => n.class_type.startsWith('VAEDecode'));
  if (!decoders.length || decoders.some(n => n.class_type !== 'VAEDecodeTiled' || !safeVideoTile(n.inputs))) {
    result.push({ severity: 'BLOCK', code: 'E_RX9070_VIDEO_TEMPORAL_TILE_UNSAFE',
      messageZh: '视频解码必须锁定时序分块，避免 HIP 死锁。', remediationZh: '使用 VAEDecodeTiled 512/64/64/8。' });
  }
  if (nodes.some(n => n.class_type === 'FaceDetailer') ||
      nodes.filter(n => /^(KSampler|SamplerCustom)/.test(n.class_type)).length > 1) {
    result.push({ severity: 'BLOCK', code: 'E_VIDEO_SECOND_SAMPLER_FORBIDDEN',
      messageZh: '视频仅允许一次采样。', remediationZh: '移除第二采样器和面部精修。' });
  }
  const sources = nodes.filter(n => ['WanImageToVideo', 'EmptyHunyuanLatentVideo'].includes(n.class_type));
  if (!sources.length || sources.some(({ inputs: p }) => {
    const n = p.length;
    return typeof n !== 'number' || !Number.isInteger(n) || n < 9 || n > frames || n % 4 !== 1 ||
      p.batch_size !== 1 || [p.width, p.height].some(x =>
        typeof x !== 'number' || !Number.isInteger(x) || x < 64 || x > edge);
  })) {
    result.push({ severity: 'BLOCK', code: 'E_VIDEO_TIER_FRAME_RES_EXCEEDED',
      messageZh: `视频超出档位或参数不合法，最多 ${frames} 帧，长边最多 ${edge} 像素。`,
      remediationZh: '单批次，帧数至少 9 且为 4k+1。' });
  }
  if (frames === 65 && !(vramGb && vramGb >= 22 && (backend===undefined || backend==='cuda'))) result.push({ severity: 'WARN', code: 'W_VIDEO_HIGH_VRAM_PAGEFILE',
    messageZh: '高档视频预计耗时数分钟以上，可能耗尽 8.7 GB 页文件。', remediationZh: '监控内存和页文件水位，优先选中档。' });
  return result;
}

export function checkWan(t: ActiveWorkflowTopology, block: ScratchBlockNode, vramGb?: number, backend?:string) {
  const v = t.vaeBlocks[0]?.params;
  const p = block.params;
  const graph: ComfyPromptGraph = {
    source: { class_type: 'WanImageToVideo', inputs: videoInputs(t, block, vramGb) },
    sampler: { class_type: 'KSampler', inputs: {} },
    decode: { class_type: v?.mode === 'decode_tiled' ? 'VAEDecodeTiled' : 'VAEDecode', inputs: {
      tile_size: p.tile_size ?? p.tileSize ?? v?.tileSize,
      overlap: p.overlap ?? v?.overlap,
      temporal_size: p.temporal_size ?? p.temporalSize ?? v?.temporalSize ?? 64,
      temporal_overlap: p.temporal_overlap ?? p.temporalOverlap ?? v?.temporalOverlap ?? 8,
    } },
  };
  if (t.expertSecondSamplers.length || t.singleSamplers.length > 1 || t.faceDetailerBlocks.length)
    graph.second = { class_type: 'KSampler', inputs: {} };
  return videoDiagnostics(graph, t.tier, vramGb,backend);
}

export function emitWan(t: ActiveWorkflowTopology, block: ScratchBlockNode, seed: number, prefix: string,
  emit: (type: string, inputs: Record<string, unknown>) => string, options?: ValidateAstGuardrailsOptions) {
  const p = { ...BLOCK_CATALOG.video_motion_i2v.defaultParams, ...block.params };
  const src = wanSource(t, block)!;
  const image = options?.measuredInputImages?.[src.id]?.frozenRelPath ??
    String(src.kind === 'video_motion_i2v' ? src.params.sourceImagePath : src.params.imagePath).trim();
  const unet = /\.gguf$/i.test(String(p.videoModelName));
  const model = emit(unet ? 'UnetLoaderGGUF' : 'UNETLoader',
    { unet_name: p.videoModelName, ...(!unet && { weight_dtype: 'default' }) });
  const clip = emit(/\.gguf$/i.test(String(p.videoTextEncoderName)) ? 'CLIPLoaderGGUF' : 'CLIPLoader',
    { clip_name: p.videoTextEncoderName, type: 'wan' });
  const vae = [emit('VAELoader', { vae_name: p.videoVaeName }), 0];
  const encode = (text: unknown) => [emit('CLIPTextEncode', { clip: [clip, 0], text }), 0];
  const wan = emit('WanImageToVideo', {
    positive: encode(p.motionPrompt || t.positivePrompts[0]?.params.text || ''),
    negative: encode(t.negativePrompts[0]?.params.text || ''),
    vae, ...videoInputs(t, block, options?.vramGb), start_image: [emit('LoadImage', { image }), 0],
  });
  const sampler = emit('KSampler', { model: [model, 0], seed, steps: t.singleSamplers[0]?.params.steps ?? 20,
    cfg: 1, sampler_name: 'euler', scheduler: 'simple', positive: [wan, 0], negative: [wan, 1],
    latent_image: [wan, 2], denoise: 1 });
  const decode = emit('VAEDecodeTiled', { samples: [sampler, 0], vae, ...videoTile });
  emit('SaveAnimatedWEBP', { images: [decode, 0], filename_prefix: prefix,
    fps: p.fps ?? 16, lossless: false, quality: 85, method: 'default' });
}
