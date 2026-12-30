/** Shared native signatures for LiteGraph export, import and the offline twin. */
export const creativeNodes: Record<string, {
  output: string[]; title: string; note: string; inputs: string;
}> = {
  ModelSamplingDiscrete: {
    output: ['MODEL'], title: '离散采样模式', note: '为 V-Pred 底座启用零终端信噪比。',
    inputs: 'model:MODEL sampling:COMBO zsnr:BOOLEAN',
  },
  ModelSamplingAuraFlow: {
    output: ['MODEL'], title: 'Anima/AuraFlow 流匹配曲线', note: '为 Anima/DiT 底座设置 flow_shift 噪声调度偏移。',
    inputs: 'model:MODEL shift:FLOAT',
  },
  ConditioningConcat: {
    output: ['CONDITIONING'], title: '双段条件拼接', note: '顺序拼接两段独立的文本编码。',
    inputs: 'conditioning_to:CONDITIONING conditioning_from:CONDITIONING',
  },
  DualCLIPLoader: {
    output: ['CLIP'], title: '双编码器', note: '共同编码画面描述。',
    inputs: 'clip_name1:COMBO clip_name2:COMBO type:COMBO',
  },
  DualCLIPLoaderGGUF: {
    output: ['CLIP'], title: '量化双编码器', note: '核验量化文件后再加载。',
    inputs: 'clip_name1:COMBO clip_name2:COMBO type:COMBO',
  },
  FluxGuidance: {
    output: ['CONDITIONING'], title: '引导强度', note: '控制 FLUX 对提示词的遵循程度。',
    inputs: 'conditioning:CONDITIONING guidance:FLOAT',
  },
  ConditioningSetArea: {
    output: ['CONDITIONING'], title: '分区条件', note: '为单一角色设定区域和强度。',
    inputs: 'conditioning:CONDITIONING width:INT height:INT x:INT y:INT strength:FLOAT',
  },
  ConditioningCombine: {
    output: ['CONDITIONING'], title: '条件合并', note: '把分区描述与全局背景合并。',
    inputs: 'conditioning_1:CONDITIONING conditioning_2:CONDITIONING',
  },
  CLIPVisionLoader: {
    output: ['CLIP_VISION'], title: '视觉编码器', note: '提取角色的图像特征。',
    inputs: 'clip_name:COMBO',
  },
  IPAdapterModelLoader: {
    output: ['IPADAPTER'], title: '适配器', note: '选择与底座匹配的参考权重。',
    inputs: 'ipadapter_file:COMBO',
  },
  IPAdapterAdvanced: {
    output: ['MODEL'], title: '角色锁', note: '调节参考强度和生效区间。',
    inputs: 'model:MODEL ipadapter:IPADAPTER image:IMAGE weight:FLOAT weight_type:COMBO combine_embeds:COMBO start_at:FLOAT end_at:FLOAT embeds_scaling:COMBO clip_vision:CLIP_VISION',
  },
  ReferenceLatent: {
    output: ['CONDITIONING'], title: '潜空间参考', note: '把参考图特征注入正向条件。',
    inputs: 'conditioning:CONDITIONING latent:LATENT',
  },
  TextEncodeQwenImageEdit: {
    output: ['CONDITIONING'], title: '单图改图', note: '按文字指令修改参考图。',
    inputs: 'clip:CLIP prompt:STRING vae:VAE image:IMAGE',
  },
  TextEncodeQwenImageEditPlus: {
    output: ['CONDITIONING'], title: '多图改图', note: '将第二参考图的细节融入主图。',
    inputs: 'clip:CLIP prompt:STRING vae:VAE image1:IMAGE image2:IMAGE',
  },
  ImageStitch: {
    output: ['IMAGE'], title: '拼合参考图', note: '让两幅图共享上下文。',
    inputs: 'image1:IMAGE image2:IMAGE direction:COMBO match_image_size:BOOLEAN spacing_width:INT spacing_color:COMBO',
  },
  WanImageToVideo: {
    output: ['CONDITIONING', 'CONDITIONING', 'LATENT'], title: '图生视频', note: '起始帧与动作提示词共同控制单次时序采样。',
    inputs: 'positive:CONDITIONING negative:CONDITIONING vae:VAE width:INT height:INT length:INT batch_size:INT start_image:IMAGE',
  },
  WanFirstLastFrameToVideo: {
    output: ['CONDITIONING', 'CONDITIONING', 'LATENT'], title: '首尾帧图生视频', note: '两张归一化端点图及两路视觉特征约束单次时序采样。',
    inputs: 'positive:CONDITIONING negative:CONDITIONING vae:VAE width:INT height:INT length:INT batch_size:INT start_image:IMAGE end_image:IMAGE clip_vision_start_image:CLIP_VISION_OUTPUT clip_vision_end_image:CLIP_VISION_OUTPUT',
  },
  CLIPVisionEncode: {
    output: ['CLIP_VISION_OUTPUT'], title: '端点图像编码', note: '提取归一化端点的视觉特征。',
    inputs: 'clip_vision:CLIP_VISION image:IMAGE crop:COMBO',
  },
  ModelSamplingSD3: {
    output: ['MODEL'], title: 'Wan 采样曲线', note: '调整单一扩散模型的时序调度。',
    inputs: 'model:MODEL shift:FLOAT',
  },
  ImageFromBatch: {
    output: ['IMAGE'], title: '提取图帧', note: '提取起始单帧或中间帧切片。',
    inputs: 'image:IMAGE batch_index:INT length:INT',
  },
  ImageBatch: {
    output: ['IMAGE'], title: '按顺序拼接图帧', note: '拼接同尺寸图帧，不追加采样。',
    inputs: 'image1:IMAGE image2:IMAGE',
  },
  SaveAnimatedWEBP: {
    output: [], title: '循环输出', note: '帧率决定循环播放速度。',
    inputs: 'images:IMAGE filename_prefix:STRING fps:FLOAT lossless:BOOLEAN quality:INT method:COMBO',
  },
};

/** Explicit recipe fields take priority; old recipes may only name the model. */
type OpenParams = Readonly<Record<string, unknown>>;
export function usesVPrediction(p: OpenParams): boolean {
  if (p.sampling !== undefined && p.sampling !== 'auto') return p.sampling === 'v_prediction';
  const file = String(p.ckptName ?? '').split(/[\\/]/).pop() ?? '';
  return /noobai[-_ .]*xl[-_ .]*v[-_ .]*pred(?:iction)?(?:[-_ .]|$)/i.test(file);
}

export const NOOB_IPA = 'noobIPAMARK1_mark1.safetensors';
export const BIG_G_VISION = 'CLIP-ViT-bigG-14-laion2B-39B-b160k.safetensors';
export function usesMark1(loader: OpenParams, reference: OpenParams): boolean {
  if (reference.ipadapterFile) return /(?:^|[\\/])noobipamark1(?:[_ .-]|$)/i.test(String(reference.ipadapterFile));
  return usesVPrediction(loader) && /noobai/i.test(String(loader.ckptName));
}

/** The combination freezes denoising; check the actual graph, not only editor flags. */
export function frozenDenoiseNode(graph: Readonly<Record<string, { class_type: string; inputs: OpenParams }>>) {
  const nodes = Object.entries(graph);
  if (!nodes.some(([, n]) => n.class_type === 'ModelSamplingDiscrete' &&
      n.inputs.sampling === 'v_prediction' && [true, 1, 'true', '1'].includes(n.inputs.zsnr as boolean | number | string))) return;
  return nodes.find(([, n]) => n.class_type === 'DifferentialDiffusion')?.[0];
}
export const FROZEN_DENOISE_REASON = 'V-Pred (ZSNR) 不能与 DifferentialDiffusion 共用，否则去噪可能停滞。';
