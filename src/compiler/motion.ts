import { BLOCK_CATALOG } from '../shared/index.js';
import type { ComfyNodeSpec, ComfyPromptGraph, CompileDiagnostic, HardwareTierId, ScratchBlockNode } from '../shared/index.js';
import type { ActiveWorkflowTopology, ValidateAstGuardrailsOptions } from './guardrails.js';

export const videoTile = { tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 };
export const videoLimits = {
  safe_720p: [33, 832, 480],
  balanced_864p: [49, 960, 544],
  high_1080p: [65, 1280, 720],
} as const;

export const firstLastNode = 'WanFirstLastFrameToVideo';
export const firstLastMinVramGb = 24;
export const firstLastWeights = {
  videoModelName: 'wan2.1_flf2v_720p_14B_fp8_e4m3fn.safetensors',
  videoTextEncoderName: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
  videoVaeName: 'wan_2.1_vae.safetensors',
  videoClipVisionName: 'CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors',
} as const;

export function isFirstLast(prompt: ComfyPromptGraph) {
  return Object.values(prompt).some(n => n.class_type === firstLastNode ||
    n.inputs.unet_name === firstLastWeights.videoModelName);
}

export function isVideo(prompt: ComfyPromptGraph) {
  return isFirstLast(prompt) || Object.values(prompt).some(n =>
    ['WanImageToVideo', 'EmptyHunyuanLatentVideo', 'SaveAnimatedWEBP'].includes(n.class_type));
}

export function hasFirstLastBinding(block: ScratchBlockNode) {
  return block.params.frameBinding !== undefined || block.params.endImagePath !== undefined;
}

export function firstLastEndKey(id: string) {
  return id + ':end';
}

export function safeFirstLastFramePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 &&
    !/[:\x00-\x1f\x7f\\[\]<>|?*"]/.test(value) &&
    /\.(png|jpe?g|webp)$/i.test(value) &&
    value.split('/').every(part => part && part.trim() === part && !part.endsWith('.'));
}

export function hasFirstLastVram(vramGb: unknown) {
  return typeof vramGb === 'number' && Number.isFinite(vramGb) && vramGb >= firstLastMinVramGb;
}

function firstLastDimensions(width: unknown, height: unknown) {
  return (width === 1280 && height === 720) || (width === 720 && height === 1280);
}

function firstLastProfileDiagnostic(): CompileDiagnostic {
  return { severity: 'BLOCK', code: 'E_VIDEO_TIER_FRAME_RES_EXCEEDED',
    messageZh: 'Wan 2.1 首尾帧仅支持高档 1280×720 或 720×1280，执行前须实测至少 24 GiB GPU 显存。',
    remediationZh: '切换符合此档位的后端；低档请使用原有首帧或视差动效。' };
}

/** Validate actual links, not just the presence of endpoint nodes in the graph. */
function validFirstLastGraph(graph: ComfyPromptGraph): boolean {
  const counts: Record<string, number> = {
    UNETLoader: 1, ModelSamplingSD3: 1, CLIPLoader: 1, CLIPTextEncode: 2,
    VAELoader: 1, CLIPVisionLoader: 1, CLIPVisionEncode: 2, LoadImage: 2,
    ImageFromBatch: 3, ImageScale: 2, [firstLastNode]: 1, KSampler: 1,
    VAEDecodeTiled: 1, ImageBatch: 2, SaveAnimatedWEBP: 1,
  };
  for (const n of Object.values(graph)) {
    const remaining = counts[n.class_type];
    if (!Object.hasOwn(counts, n.class_type) || !remaining) return false;
    counts[n.class_type] = remaining - 1;
  }
  if (Object.values(counts).some(Boolean)) return false;
  function unique(kind: string): ComfyNodeSpec {
    return Object.values(graph).find(n => n.class_type === kind)!;
  }
  function follow(ref: unknown, kind: string, index = 0) {
    if (!Array.isArray(ref) || ref.length !== 2 || typeof ref[0] !== 'string' ||
        ref[1] !== index || !Object.hasOwn(graph, ref[0])) return undefined;
    const n = graph[ref[0]];
    return n?.class_type === kind ? n : undefined;
  }
  const f = unique(firstLastNode).inputs;
  const scaleA = follow(f.start_image, 'ImageScale');
  const scaleB = follow(f.end_image, 'ImageScale');
  function checkScale(n: ComfyNodeSpec | undefined) {
    if (!n || n.inputs.width !== f.width || n.inputs.height !== f.height ||
        n.inputs.crop !== 'center' || n.inputs.upscale_method !== 'lanczos') return undefined;
    const frame = follow(n.inputs.image, 'ImageFromBatch');
    if (frame?.inputs.batch_index !== 0 || frame.inputs.length !== 1) return undefined;
    const input = follow(frame.inputs.image, 'LoadImage');
    return safeFirstLastFramePath(input?.inputs.image) ? input : undefined;
  }
  const a = checkScale(scaleA);
  const b = checkScale(scaleB);
  if (!a || !b || a === b || scaleA === scaleB) return false;
  function validVision(ref: unknown, scale: ComfyNodeSpec | undefined) {
    const v = follow(ref, 'CLIPVisionEncode');
    return v?.inputs.crop === 'none' && follow(v.inputs.image, 'ImageScale') === scale &&
      follow(v.inputs.clip_vision, 'CLIPVisionLoader')?.inputs.clip_name === firstLastWeights.videoClipVisionName;
  }
  if (!validVision(f.clip_vision_start_image, scaleA) || !validVision(f.clip_vision_end_image, scaleB)) return false;
  const clip = unique('CLIPLoader');
  const pos = follow(f.positive, 'CLIPTextEncode');
  const neg = follow(f.negative, 'CLIPTextEncode');
  if (!pos || !neg || pos === neg || follow(pos.inputs.clip, 'CLIPLoader') !== clip ||
      follow(neg.inputs.clip, 'CLIPLoader') !== clip || clip.inputs.type !== 'wan' ||
      clip.inputs.clip_name !== firstLastWeights.videoTextEncoderName) return false;
  const sampler = unique('KSampler');
  const k = sampler.inputs;
  const sampling = follow(k.model, 'ModelSamplingSD3');
  const unet = follow(sampling?.inputs.model, 'UNETLoader');
  const vae = follow(f.vae, 'VAELoader');
  const decoder = unique('VAEDecodeTiled');
  if (sampling?.inputs.shift !== 8 || unet?.inputs.unet_name !== firstLastWeights.videoModelName ||
      unet.inputs.weight_dtype !== 'default' || vae?.inputs.vae_name !== firstLastWeights.videoVaeName ||
      follow(decoder.inputs.vae, 'VAELoader') !== vae || follow(decoder.inputs.samples, 'KSampler') !== sampler ||
      k.cfg !== 1 || k.steps !== 20 || k.sampler_name !== 'uni_pc' || k.scheduler !== 'simple' || k.denoise !== 1 ||
      !follow(k.positive, firstLastNode, 0) || !follow(k.negative, firstLastNode, 1) ||
      !follow(k.latent_image, firstLastNode, 2)) return false;
  const save = unique('SaveAnimatedWEBP').inputs;
  const last = follow(save.images, 'ImageBatch');
  const leading = follow(last?.inputs.image1, 'ImageBatch');
  const middle = follow(leading?.inputs.image2, 'ImageFromBatch');
  return save.lossless === true && typeof save.fps === 'number' && save.fps >= 1 && save.fps <= 60 &&
    !!last && !!leading && last !== leading && follow(last.inputs.image2, 'ImageScale') === scaleB &&
    follow(leading.inputs.image1, 'ImageScale') === scaleA &&
    middle?.inputs.batch_index === 1 && typeof f.length === 'number' &&
    middle.inputs.length === f.length - 2 && follow(middle.inputs.image, 'VAEDecodeTiled') === decoder;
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
  const sources = nodes.filter(n => [firstLastNode, 'WanImageToVideo', 'EmptyHunyuanLatentVideo'].includes(n.class_type));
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
  if (isFirstLast(prompt)) {
    const f = nodes.find(n => n.class_type === firstLastNode)?.inputs;
    if (!f || !firstLastDimensions(f.width, f.height) || tier !== 'high_1080p' ||
        (vramGb !== undefined && !hasFirstLastVram(vramGb))) result.push(firstLastProfileDiagnostic());
    if (!validFirstLastGraph(prompt)) result.push({
      severity: 'BLOCK', code: 'E_SLOT_TYPE_MISMATCH',
      messageZh: '首尾帧视频图必须使用受控 Wan 2.1 FLF 权重和固定的无损首尾帧接线。',
      remediationZh: '使用 bind_first_last_frames 重新绑定两张端点图像。',
    });
  }
  const unetName = String(nodes.find(n => n.class_type === 'UNETLoader' || n.class_type === 'UnetLoaderGGUF')?.inputs.unet_name ?? '');
  if (/minimax_h3_anime_slider_fp8/i.test(unetName) && vramGb !== undefined && vramGb < 16) {
    result.push({
      severity: 'BLOCK',
      code: 'E_VIDEO_TIER_FRAME_RES_EXCEEDED',
      messageZh: `MiniMax H3 高显存单采动漫滑块（0.4MP 起）需 >=16 GiB 显存，当前仅 ${vramGb} GiB。`,
      remediationZh: '请切换为 minimax_h3_anime_slider_low（<16GB 低显存双采 0.6MP 量化卸载档）。',
    });
  } else if (/minimax_h3_anime_slider_int8_offload/i.test(unetName) && vramGb !== undefined && vramGb < 8) {
    result.push({
      severity: 'BLOCK',
      code: 'E_VIDEO_TIER_FRAME_RES_EXCEEDED',
      messageZh: `MiniMax H3 低显存双采动漫滑块（0.6MP 起）至少需 8 GiB 显存，当前仅 ${vramGb} GiB。`,
      remediationZh: '请使用 8 GiB 及以上显卡或云端 L4/A100 执行。',
    });
  }
  if (frames === 65 && !(vramGb && vramGb >= 22 && (backend===undefined || backend==='cuda'))) result.push({ severity: 'WARN', code: 'W_VIDEO_HIGH_VRAM_PAGEFILE',
    messageZh: '高档视频预计耗时数分钟以上，可能耗尽系统页文件。', remediationZh: '监控内存和页文件水位，优先选中档。' });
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
  const diagnostics = videoDiagnostics(graph, t.tier, vramGb,backend);
  if (hasFirstLastBinding(block)) {
    const size = videoInputs(t, block, vramGb);
    if (!firstLastDimensions(size.width, size.height) || t.tier !== 'high_1080p' ||
        (vramGb !== undefined && !hasFirstLastVram(vramGb))) diagnostics.push(firstLastProfileDiagnostic());
  }
  const sliderProfile = typeof p.sliderVramProfile === 'string' ? p.sliderVramProfile : '';
  const minVram = typeof p.minVramGb === 'number' && Number.isFinite(p.minVramGb) ? p.minVramGb : undefined;
  const videoModelName = typeof p.videoModelName === 'string' ? p.videoModelName : '';
  if ((sliderProfile === 'high_vram_single_sample' || (minVram !== undefined && minVram >= 16) ||
        /minimax_h3_anime_slider_fp8/i.test(videoModelName)) &&
      vramGb !== undefined && vramGb < 16 &&
      !diagnostics.some(d => d.code === 'E_VIDEO_TIER_FRAME_RES_EXCEEDED')) {
    diagnostics.push({
      severity: 'BLOCK',
      code: 'E_VIDEO_TIER_FRAME_RES_EXCEEDED',
      blockId: block.id,
      messageZh: `MiniMax H3 高显存单采动漫滑块（0.4MP 起）需 >=16 GiB 显存，当前仅 ${vramGb} GiB。`,
      remediationZh: '请切换为 minimax_h3_anime_slider_low（<16GB 低显存双采 0.6MP 量化卸载档）。',
    });
  } else if ((sliderProfile === 'low_vram_double_sample' ||
        /minimax_h3_anime_slider_int8_offload/i.test(videoModelName)) &&
      vramGb !== undefined && vramGb < 8 &&
      !diagnostics.some(d => d.code === 'E_VIDEO_TIER_FRAME_RES_EXCEEDED')) {
    diagnostics.push({
      severity: 'BLOCK',
      code: 'E_VIDEO_TIER_FRAME_RES_EXCEEDED',
      blockId: block.id,
      messageZh: `MiniMax H3 低显存双采动漫滑块（0.6MP 起）至少需 8 GiB 显存，当前仅 ${vramGb} GiB。`,
      remediationZh: '请使用 8 GiB 及以上显卡或云端 L4/A100 执行。',
    });
  }
  return diagnostics;
}

export function emitWan(t: ActiveWorkflowTopology, block: ScratchBlockNode, seed: number, prefix: string,
  emit: (type: string, inputs: Record<string, unknown>) => string, options?: ValidateAstGuardrailsOptions) {
  const p = { ...BLOCK_CATALOG.video_motion_i2v.defaultParams, ...block.params };
  if (hasFirstLastBinding(block)) return emitFirstLast(t, block, seed, prefix, emit, options);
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

function emitFirstLast(t: ActiveWorkflowTopology, block: ScratchBlockNode, seed: number, prefix: string,
    emit: (type: string, inputs: Record<string, unknown>) => string, options?: ValidateAstGuardrailsOptions) {
  const w = firstLastWeights;
  const p = block.params;
  const params = videoInputs(t, block, options?.vramGb);
  const ref = (kind: string, inputs: Record<string, unknown>) => [emit(kind, inputs), 0] as const;
  const unet = ref('UNETLoader', { unet_name: w.videoModelName, weight_dtype: 'default' });
  const model = ref('ModelSamplingSD3', { model: unet, shift: 8 });
  const clip = ref('CLIPLoader', { clip_name: w.videoTextEncoderName, type: 'wan' });
  const vae = ref('VAELoader', { vae_name: w.videoVaeName });
  const vision = ref('CLIPVisionLoader', { clip_name: w.videoClipVisionName });
  function endpoint(id: string, raw: unknown) {
    const image = options?.measuredInputImages?.[id]?.frozenRelPath ?? raw;
    const loaded = ref('LoadImage', { image });
    const single = ref('ImageFromBatch', { image: loaded, batch_index: 0, length: 1 });
    return ref('ImageScale', { image: single, width: params.width, height: params.height,
      upscale_method: 'lanczos', crop: 'center' });
  }
  const a = endpoint(block.id, p.sourceImagePath);
  const b = endpoint(firstLastEndKey(block.id), p.endImagePath);
  const features = (image: typeof a) => ref('CLIPVisionEncode', { clip_vision: vision, image, crop: 'none' });
  const encode = (value: unknown) => ref('CLIPTextEncode', { clip, text: value });
  const wan = emit(firstLastNode, {
    positive: encode(p.motionPrompt || t.positivePrompts[0]?.params.text || ''),
    negative: encode(t.negativePrompts[0]?.params.text || ''),
    vae, ...params, start_image: a, end_image: b,
    clip_vision_start_image: features(a), clip_vision_end_image: features(b),
  });
  // The existing Krea-workspace cfg lock remains intact even though this is a separate Wan graph.
  const sampler = ref('KSampler', { model, seed, steps: 20, cfg: 1, sampler_name: 'uni_pc', scheduler: 'simple',
    positive: [wan, 0], negative: [wan, 1], latent_image: [wan, 2], denoise: 1 });
  const decoded = ref('VAEDecodeTiled', { samples: sampler, vae, ...videoTile });
  // Latent conditioning alone is not a pixel lock. Preserve only the decoded middle.
  const middle = ref('ImageFromBatch', { image: decoded, batch_index: 1, length: Number(params.length) - 2 });
  const startAndMiddle = ref('ImageBatch', { image1: a, image2: middle });
  const images = ref('ImageBatch', { image1: startAndMiddle, image2: b });
  emit('SaveAnimatedWEBP', { images, filename_prefix: prefix, fps: p.fps ?? 16,
    lossless: true, quality: 100, method: 'default' });
}
