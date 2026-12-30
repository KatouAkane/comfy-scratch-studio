import { frozenDenoiseNode, FROZEN_DENOISE_REASON } from '../../shared/creative-nodes.js';
import { isVideo, videoDiagnostics, videoLimits } from '../motion.js';
import { safeWeight } from '../creative-guards.js';
import {
  BLOCK_CATALOG,
  buildPresetWorkspaceAst,
  KREA2_LOCKED_CFG,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  type BlockParamValue,
  type ComfyNodeSpec,
  type ComfyPromptGraph,
  type CuratedCustomNodeId,
  type ModelArch,
  type ScratchBlockNode,
  type WorkflowExtractedLoraRef,
  type WorkflowHealthFinding,
  type WorkflowInspectionReport,
} from '../../shared/index.js';
import { compileWorkspaceAst } from '../compile.js';
import { normalizeDeterministicSeed, resolveArchSamplingDefaults } from '../presets.js';

import { WorkflowInspectError, type InspectWildWorkflowOptions, type WorkflowReportContext } from './types.js';
import { KNOWN_CORE_NODE_CLASSES, mapDimensionsToTier, clampSafeDimension, followPromptTextUpstream, appendBlockToWorkspaceChain, insertBlockRightAfterKind } from './graph-helpers.js';

export function inspectApiGraph(
  rawGraph: ComfyPromptGraph,
  options: InspectWildWorkflowOptions,
  context: WorkflowReportContext,
): WorkflowInspectionReport {
  const { inspectionId, inspectedAt, sourceFilename, sourceFormat, pngChunkSource } = context;

  // Branch B: Full X-Ray Inspection & Automatic Redline Sanitization over Wild ComfyUI Graph
  // Check API graphs and normalized LiteGraph widgets before any sanitization
  // drops a node and hides the reason a recipe would freeze.
  if (frozenDenoiseNode(rawGraph) !== undefined) {
    throw new WorkflowInspectError('E_WORKFLOW_FROZEN_DENOISE', 422, FROZEN_DENOISE_REASON);
  }
  const entries = Object.entries(rawGraph);
  const findings: WorkflowHealthFinding[] = [];
  const strippedUnsafeWeights: string[] = [];
  const keptSafeLoras: WorkflowExtractedLoraRef[] = [];
  const unsupportedCustomNodes = new Set<string>();
  const requiredCustomNodes = new Set<CuratedCustomNodeId>();

  const first = (type: string) => entries.find(([,n]) => n.class_type === type)?.[1].inputs;
  const dual = first('DualCLIPLoader') ?? first('DualCLIPLoaderGGUF');
  const video = isVideo(rawGraph);
  const wan = first('WanImageToVideo') ?? first('EmptyHunyuanLatentVideo');
  const weight = (name: unknown, fallback: string, gguf = false) => {
    if (!name) return fallback;
    if (safeWeight(name,gguf)) return String(name);
    strippedUnsafeWeights.push(String(name));
    findings.push({ id: 'weight_' + findings.length, category: 'security_weight', severity: 'SECURITY_BLOCK',
      titleZh: '已隔离不安全权重', beforeSummaryZh: String(name), afterActionZh: '恢复为受信任的默认文件。' });
    return fallback;
  };
  const linked = (ref: unknown) => Array.isArray(ref) ? rawGraph?.[String(ref[0])]?.inputs : undefined;
  const imageName = (ref: unknown) => {
    const name = linked(ref)?.image;
    return typeof name === 'string' && !/[\\/:]/.test(name) && !name.includes('..') ? name : '';
  };
  let hasExplicitKrea = false;
  let hasExplicitIllustrious = false;
  let detectedBaseModel: string | null = null;
  let detectedClipModel: string | null = null;
  let detectedVaeModel: string | null = null;
  let usesGgufQuantization = false;

  const samplerNodes: Array<[string, ComfyNodeSpec]> = [];
  const bareVaeNodes: string[] = [];
  const unsafeTiledVaeNodes: Array<{ id: string; tile: unknown; overlap: unknown }> = [];
  let validTiledVaeCount = 0;
  const latentUpscaleNodes: string[] = [];
  let pixelUpscaleScaleBy: number | null = null;
  let pixelUpscaleModelName: string | null = null;
  let detectedControlNet: {
    readonly name: string;
    readonly strength: number;
    readonly image: string;
    readonly preprocessor: 'none' | 'canny_native' | 'openpose_dw' | 'depth_anything_v2' | 'lineart_anime';
  } | null = null;
  let hasInpaintNode = false;

  for (const [nodeId, node] of entries) {
    const ct = node.class_type;
    if (ct.startsWith('IPAdapter')) requiredCustomNodes.add('comfyui_ipadapter_plus');
    if (!KNOWN_CORE_NODE_CLASSES.has(ct)) {
      unsupportedCustomNodes.add(ct);
    }

    if (ct === 'UNETLoader' || ct === 'UnetLoaderGGUF') {
      hasExplicitKrea = true;
      const rawUnet = String(node.inputs.unet_name ?? '').trim();
      if (rawUnet) {
        const lower = rawUnet.toLowerCase();
        if (lower.endsWith('.gguf')) {
          detectedBaseModel = rawUnet;
          usesGgufQuantization = true;
          requiredCustomNodes.add('comfyui_gguf');
        } else if (lower.endsWith('.safetensors')) {
          detectedBaseModel = rawUnet;
        } else {
          strippedUnsafeWeights.push(rawUnet);
          findings.push({
            id: `sec_unet_${nodeId}`,
            category: 'security_weight',
            severity: 'SECURITY_BLOCK',
            titleZh: '已隔离高危非安全格式主底座',
            beforeSummaryZh: `节点 #${nodeId} (${ct}) 引用了「${rawUnet}」（可能含可执行 Pickle 载荷）`,
            afterActionZh: '已拦截原危险权重并自动重绑至安全 .safetensors 多模态底座',
            nodeRef: nodeId,
          });
        }
      }
    } else if (ct === 'CLIPLoader' || ct === 'CLIPLoaderGGUF') {
      const rawClip = String(node.inputs.clip_name ?? '').trim();
      const lower = rawClip.toLowerCase();
      if (lower.includes('qwen') || lower.includes('krea') || node.inputs.type === 'krea2' || node.inputs.type === 'qwen_image') {
        hasExplicitKrea = true;
      }
      if (rawClip) {
        if (lower.endsWith('.gguf')) {
          detectedClipModel = rawClip;
          usesGgufQuantization = true;
          requiredCustomNodes.add('comfyui_gguf');
        } else if (lower.endsWith('.safetensors')) {
          detectedClipModel = rawClip;
        } else {
          strippedUnsafeWeights.push(rawClip);
        }
      }
    } else if (ct === 'DualCLIPLoader' || ct === 'DualCLIPLoaderGGUF' || ct === 'EmptySD3LatentImage') {
      hasExplicitKrea = true;
      if (ct === 'DualCLIPLoaderGGUF') {
        usesGgufQuantization = true;
        requiredCustomNodes.add('comfyui_gguf');
      }
    } else if (ct === 'CheckpointLoaderSimple') {
      const rawCkpt = String(node.inputs.ckpt_name ?? '').trim();
      const lower = rawCkpt.toLowerCase();
      if (lower.includes('krea') || lower.includes('flux')) {
        hasExplicitKrea = true;
      } else {
        hasExplicitIllustrious = true;
      }
      if (rawCkpt) {
        if (lower.endsWith('.safetensors')) {
          detectedBaseModel = rawCkpt;
        } else {
          strippedUnsafeWeights.push(rawCkpt);
          findings.push({
            id: `sec_ckpt_${nodeId}`,
            category: 'security_weight',
            severity: 'SECURITY_BLOCK',
            titleZh: '已拦截高危 .ckpt / Pickle 底座权重',
            beforeSummaryZh: `CheckpointLoaderSimple (#${nodeId}) 引用了「${rawCkpt}」（存在反序列化任意代码执行风险）`,
            afterActionZh: '已剥离 .ckpt 引用并切换至受信任的 Illustrious-XL-v2.0.safetensors 底座',
            nodeRef: nodeId,
          });
        }
      }
    } else if (ct === 'VAELoader') {
      const rawVae = String(node.inputs.vae_name ?? '').trim();
      if (rawVae) {
        if (rawVae.toLowerCase().endsWith('.safetensors')) {
          detectedVaeModel = rawVae;
        } else {
          strippedUnsafeWeights.push(rawVae);
          findings.push({
            id: `sec_vae_${nodeId}`,
            category: 'security_weight',
            severity: 'SECURITY_BLOCK',
            titleZh: '已拦截非 .safetensors 格式外挂 VAE',
            beforeSummaryZh: `VAELoader (#${nodeId}) 引用了「${rawVae}」`,
            afterActionZh: '已自动切换为安全内置或官方 .safetensors VAE',
            nodeRef: nodeId,
          });
        }
      }
    } else if (ct === 'LoraLoader' || ct === 'LoraLoaderModelOnly') {
      const rawLora = String(node.inputs.lora_name ?? '').trim();
      const sm = typeof node.inputs.strength_model === 'number' ? node.inputs.strength_model : 0.75;
      const sc = typeof node.inputs.strength_clip === 'number' ? node.inputs.strength_clip : sm;
      if (rawLora) {
        if (rawLora.toLowerCase().endsWith('.safetensors') && !rawLora.includes('..')) {
          keptSafeLoras.push({
            loraName: rawLora,
            strengthModel: Math.max(-2, Math.min(2, Number(sm.toFixed(2)))),
            strengthClip: Math.max(-2, Math.min(2, Number(sc.toFixed(2)))),
          });
        } else {
          strippedUnsafeWeights.push(rawLora);
          findings.push({
            id: `sec_lora_${nodeId}`,
            category: 'security_weight',
            severity: 'SECURITY_BLOCK',
            titleZh: '已剥离高危非 .safetensors 格式 LoRA',
            beforeSummaryZh: `${ct} (#${nodeId}) 引用了「${rawLora}」（违反仅限 .safetensors 安全铁律）`,
            afterActionZh: '已从导入积木链中隔离移除该危险 LoRA 节点',
            nodeRef: nodeId,
          });
        }
      }
    } else if (
      ct === 'KSampler' ||
      ct === 'KSamplerAdvanced' ||
      ct === 'SamplerCustom' ||
      ct === 'SamplerCustomAdvanced' ||
      ct === 'FaceDetailer'
    ) {
      samplerNodes.push([nodeId, node]);
      if (ct === 'FaceDetailer') {
        requiredCustomNodes.add('comfyui_impact_pack');
      }
    } else if (ct === 'VAEDecode') {
      bareVaeNodes.push(nodeId);
    } else if (ct === 'VAEDecodeTiled') {
      const tile = node.inputs.tile_size;
      const overlap = node.inputs.overlap;
      if (tile === RX9070XT_LOCKED_VAE_TILE_SIZE && overlap === RX9070XT_LOCKED_VAE_OVERLAP) {
        validTiledVaeCount += 1;
      } else {
        unsafeTiledVaeNodes.push({ id: nodeId, tile, overlap });
      }
    } else if (ct === 'LatentUpscale' || ct === 'LatentUpscaleBy') {
      latentUpscaleNodes.push(nodeId);
    } else if (ct === 'ImageScaleBy') {
      const sb = Number(node.inputs.scale_by ?? 1.5);
      if (Number.isFinite(sb) && sb > 1.01) {
        pixelUpscaleScaleBy = Math.min(4.0, Math.max(1.1, Number(sb.toFixed(2))));
      }
    } else if (ct === 'UpscaleModelLoader') {
      const um = String(node.inputs.model_name ?? '').trim();
      if (um.toLowerCase().endsWith('.safetensors')) {
        pixelUpscaleModelName = um;
      } else if (um) {
        strippedUnsafeWeights.push(um);
        pixelUpscaleModelName = '4x-UltraSharp.safetensors';
        findings.push({
          id: `sec_upscale_${nodeId}`,
          category: 'security_weight',
          severity: 'SECURITY_BLOCK',
          titleZh: '已替换非 .safetensors 超分权重',
          beforeSummaryZh: `UpscaleModelLoader (#${nodeId}) 引用了旧式「${um}」`,
          afterActionZh: '已自动替换为安全纯净的 4x-UltraSharp.safetensors 超分模型',
          nodeRef: nodeId,
        });
      }
    } else if (ct === 'VAEEncodeForInpaint' || ct === 'SetLatentNoiseMask') {
      hasInpaintNode = true;
    } else if (ct === 'DWPreprocessor' || ct === 'DepthAnythingV2Preprocessor' || ct === 'AnimeLineArtPreprocessor') {
      requiredCustomNodes.add('comfyui_controlnet_aux');
    }
  }

  // Detect optional ControlNet chain
  for (const [, node] of entries) {
    if (node.class_type === 'ControlNetLoader') {
      const rawCn = String(node.inputs.control_net_name ?? '').trim();
      let strength = 0.85;
      let prep: 'none' | 'canny_native' | 'openpose_dw' | 'depth_anything_v2' | 'lineart_anime' =
        'canny_native';
      let cnImage = 'controlnet_reference.png';

      for (const [, applyNode] of entries) {
        if (
          applyNode.class_type === 'ControlNetApplyAdvanced' ||
          applyNode.class_type === 'ControlNetApply'
        ) {
          if (typeof applyNode.inputs.strength === 'number') {
            strength = Math.max(0, Math.min(2, applyNode.inputs.strength));
          }
          const imgLink = applyNode.inputs.image;
          if (Array.isArray(imgLink) && typeof imgLink[0] === 'string') {
            const upstreamImgNode = rawGraph[imgLink[0]];
            if (upstreamImgNode?.class_type === 'Canny') prep = 'canny_native';
            else if (upstreamImgNode?.class_type === 'DWPreprocessor') prep = 'openpose_dw';
            else if (upstreamImgNode?.class_type === 'DepthAnythingV2Preprocessor') prep = 'depth_anything_v2';
            else if (upstreamImgNode?.class_type === 'AnimeLineArtPreprocessor') prep = 'lineart_anime';
            else if (upstreamImgNode?.class_type === 'LoadImage') {
              prep = 'none';
              if (typeof upstreamImgNode.inputs.image === 'string' && upstreamImgNode.inputs.image.trim()) {
                cnImage = upstreamImgNode.inputs.image.trim();
              }
            }
          }
        }
      }

      if (rawCn && !rawCn.toLowerCase().endsWith('.safetensors')) {
        strippedUnsafeWeights.push(rawCn);
        findings.push({
          id: 'sec_cn_weight',
          category: 'security_weight',
          severity: 'SECURITY_BLOCK',
          titleZh: '已替换非 .safetensors ControlNet 权重',
          beforeSummaryZh: `ControlNetLoader 引用了「${rawCn}」`,
          afterActionZh: '已自动切换为一合一 .safetensors 安全控图模型',
        });
      }
      detectedControlNet = {
        name: rawCn.toLowerCase().endsWith('.safetensors') ? rawCn : '',
        strength,
        image: cnImage,
        preprocessor: prep,
      };
    }
  }

  const inferredArch: Exclude<ModelArch, 'universal'> =
    dual?.type === 'flux' || first('FluxGuidance') ? 'flux' :
    hasExplicitKrea && !hasExplicitIllustrious
      ? 'krea2'
      : hasExplicitIllustrious && !hasExplicitKrea
        ? 'illustrious'
        : hasExplicitKrea
          ? 'krea2'
          : 'illustrious';
  const archConfidence =
    hasExplicitKrea || hasExplicitIllustrious ? 'exact' : 'heuristic_fallback';

  // Extract dimensions from EmptyLatentImage / EmptySD3LatentImage
  let originalWidth = inferredArch === 'krea2' ? 1536 : 1344;
  let originalHeight = inferredArch === 'krea2' ? 864 : 768;
  for (const [, node] of entries) {
    if (node.class_type === 'EmptyLatentImage' || node.class_type === 'EmptySD3LatentImage') {
      const w = Number(node.inputs.width);
      const h = Number(node.inputs.height);
      if (Number.isFinite(w) && w >= 64 && Number.isFinite(h) && h >= 64) {
        originalWidth = Math.round(w);
        originalHeight = Math.round(h);
        break;
      }
    }
  }
  if (wan) {
    originalWidth = Number(wan.width) || 832;
    originalHeight = Number(wan.height) || 480;
  }
  const edge = Math.max(originalWidth,originalHeight);
  const mappedTier = video ? (edge <= 832 ? 'safe_720p' : edge <= 960 ? 'balanced_864p' : 'high_1080p')
    : mapDimensionsToTier(originalWidth, originalHeight);
  for (const diag of videoDiagnostics(rawGraph,mappedTier)) {
    if (diag.severity !== 'BLOCK') continue;
    findings.push({ id: diag.code, category: 'redline_4_video', severity: 'CRITICAL_REDLINE',
      titleZh: '视频时序安全修复', beforeSummaryZh: diag.messageZh, afterActionZh: diag.remediationZh });
  }
  const tierDefaults = resolveArchSamplingDefaults(inferredArch, mappedTier);

  // Extract primary sampler settings & prompts
  const primarySamplerTuple = samplerNodes[0];
  const primarySampler = primarySamplerTuple?.[1];
  const rawSeed = Number(primarySampler?.inputs.seed ?? primarySampler?.inputs.noise_seed ?? 849201442);
  const seed = normalizeDeterministicSeed(Number.isFinite(rawSeed) ? rawSeed : 849201442);
  const rawSteps = Number(primarySampler?.inputs.steps ?? tierDefaults.steps);
  const steps = Math.max(1, Math.min(60, Math.round(Number.isFinite(rawSteps) ? rawSteps : tierDefaults.steps)));
  const rawCfgVal = Number(primarySampler?.inputs.cfg ?? tierDefaults.cfg);
  const rawCfg = Number.isFinite(rawCfgVal) && rawCfgVal > 0 ? Number(rawCfgVal.toFixed(2)) : tierDefaults.cfg;
  const samplerName =
    typeof primarySampler?.inputs.sampler_name === 'string' && primarySampler.inputs.sampler_name.trim()
      ? primarySampler.inputs.sampler_name.trim()
      : tierDefaults.samplerName;
  const scheduler =
    typeof primarySampler?.inputs.scheduler === 'string' && primarySampler.inputs.scheduler.trim()
      ? primarySampler.inputs.scheduler.trim()
      : tierDefaults.scheduler;

  // Follow only the active sampler branch, never an unrelated disconnected encode.
  const secondChunk = (link: unknown): string => {
    const seen = new Set<string>();
    while (Array.isArray(link) && typeof link[0] === 'string' && !seen.has(link[0])) {
      seen.add(link[0]);
      const current: ComfyNodeSpec | undefined = rawGraph?.[link[0]];
      if (!current) break;
      if (current.class_type === 'ConditioningConcat') {
        return followPromptTextUpstream(rawGraph!, current.inputs.conditioning_from) ?? '';
      }
      if (current.class_type === 'ConditioningCombine') link = current.inputs.conditioning_1;
      else if (/^ControlNetApply(?:Advanced)?$/.test(current.class_type)) {
        link = Number(link[1]) === 1 ? current.inputs.negative : current.inputs.positive;
      } else break;
    }
    return '';
  };
  const positiveTail = secondChunk(primarySampler?.inputs.positive);
  const negativeTail = secondChunk(primarySampler?.inputs.negative);
  let positivePrompt =
    (primarySampler ? followPromptTextUpstream(rawGraph, primarySampler.inputs.positive) : null) ?? '';
  let negativePrompt =
    (primarySampler ? followPromptTextUpstream(rawGraph, primarySampler.inputs.negative) : null) ?? '';

  if (!positivePrompt) {
    const textNodes = entries
      .filter(([, n]) => n.class_type === 'CLIPTextEncode' && typeof n.inputs.text === 'string')
      .map(([, n]) => String(n.inputs.text).trim())
      .filter(Boolean);
    if (textNodes[0]) positivePrompt = textNodes[0];
    if (!negativePrompt && textNodes[1]) negativePrompt = textNodes[1];
  }

  // -------------------------------------------------------------------------
  // Redline 1 Check: Bare VAEDecode or unsafe VAEDecodeTiled != 512/64
  // -------------------------------------------------------------------------
  if (bareVaeNodes.length > 0) {
    findings.push({
      id: 'redline_1_bare_vae',
      category: 'redline_1_vae',
      severity: 'CRITICAL_REDLINE',
      titleZh: '红线 1 拦截：裸 VAEDecode 全图硬解码死锁风险',
      beforeSummaryZh: `原工作流使用未分块的 VAEDecode (#${bareVaeNodes.join(', #')})，在 16G ROCm / 8G 显存下极易爆显存或触发 HIP 静默死锁`,
      afterActionZh: '已自动替换为翡翠绿分块解码 VAEDecodeTiled（锁死 tile_size = 512, overlap = 64）',
      nodeRef: bareVaeNodes[0]!,
    });
  }
  if (unsafeTiledVaeNodes.length > 0) {
    const firstBad = unsafeTiledVaeNodes[0]!;
    findings.push({
      id: 'redline_1_bad_tile',
      category: 'redline_1_vae',
      severity: 'CRITICAL_REDLINE',
      titleZh: '红线 1 拦截：高危 VAE 分块尺寸已修正',
      beforeSummaryZh: `节点 #${firstBad.id} 设置了 tile_size=${String(firstBad.tile)}, overlap=${String(firstBad.overlap)}（256/48 在 RX 9070 XT 下必发静默死锁且 /interrupt 无效）`,
      afterActionZh: '已强制锁回实测安全分块 tile_size = 512, overlap = 64',
      nodeRef: firstBad.id,
    });
  }
  if (bareVaeNodes.length === 0 && unsafeTiledVaeNodes.length === 0 && validTiledVaeCount === 0) {
    findings.push({
      id: 'opt_missing_vae',
      category: 'redline_1_vae',
      severity: 'AUTO_OPTIMIZED',
      titleZh: '已自动补齐安全分块 VAE 解码积木',
      beforeSummaryZh: '原节点图未显式包含 VAEDecodeTiled (512/64) 解码节点',
      afterActionZh: '已挂载翡翠绿统一分块 VAE 编解码积木（512/64 锁定）',
    });
  }

  // -------------------------------------------------------------------------
  // Redline 2 Check: Multi-KSampler / Implicit Latent Hires.fix
  // -------------------------------------------------------------------------
  const hadMultiSamplerOrLatentHires = samplerNodes.length > 1 || latentUpscaleNodes.length > 0;
  if (hadMultiSamplerOrLatentHires) {
    findings.push({
      id: 'redline_2_multi_sampler',
      category: 'redline_2_sampler',
      severity: 'CRITICAL_REDLINE',
      titleZh: '红线 2 拦截：潜空间二遍采样 (Hires.fix) 防崩改写',
      beforeSummaryZh: `原工作流串联了 ${samplerNodes.length} 个采样器${latentUpscaleNodes.length > 0 ? '与 LatentUpscale 潜空间放大' : ''}，会掉速至 25~32 s/it 并有页文件耗尽死机风险`,
      afterActionZh: '已自动剥离第二采样器与潜空间放大，无损改写为「单遍采样 + 后期纯像素高清放大」',
      ...(samplerNodes[1]?.[0] ? { nodeRef: samplerNodes[1][0] } : {}),
    });
  }

  // -------------------------------------------------------------------------
  // Redline 3 Check: Krea 2 CFG != 1.0 & Inpaint Guardrail
  // -------------------------------------------------------------------------
  let sanitizedCfg = rawCfg;
  if (inferredArch === 'krea2') {
    if (Math.abs(rawCfg - KREA2_LOCKED_CFG) > 1e-4) {
      sanitizedCfg = KREA2_LOCKED_CFG;
      findings.push({
        id: 'redline_3_krea2_cfg',
        category: 'redline_3_cfg',
        severity: 'CRITICAL_REDLINE',
        titleZh: hasInpaintNode
          ? '红线 3 拦截：Krea 2 局部重绘 CFG > 1.0 必死锁风险'
          : '红线 3 拦截：Krea 2 多模态 CFG 偏离 1.0 掉速修正',
        beforeSummaryZh: `原工作流将采样器 CFG 设为 ${rawCfg}${hasInpaintNode ? ' 且含局部重绘节点（必发显存死锁）' : '（会导致推理速度减半）'}`,
        afterActionZh: '已自动锁回 Krea 2 最佳安全值 CFG = 1.0 并启用零开销负向条件',
        ...(primarySamplerTuple?.[0] ? { nodeRef: primarySamplerTuple[0] } : {}),
      });
    }
  } else {
    sanitizedCfg = Math.max(1.0, Math.min(15.0, rawCfg));
  }

  // Cross-arch mix check in wild graph
  if (hasExplicitKrea && hasExplicitIllustrious) {
    findings.push({
      id: 'arch_mixed_sanitized',
      category: 'topology_normalized',
      severity: 'SECURITY_BLOCK',
      titleZh: '已解除跨底座架构混联冲突',
      beforeSummaryZh: '原节点图同时混入了 Krea 2 多模态加载器与 SDXL Checkpoint 加载器',
      afterActionZh: `已按主链路收敛为单一纯净的 ${inferredArch === 'krea2' ? 'Krea 2 Turbo' : 'Illustrious (SDXL)'} 积木流`,
    });
  }

  // Custom node & local availability checks
  const installedCustomSet = options.installedCustomNodeIds
    ? new Set(options.installedCustomNodeIds)
    : null;
  const missingCustomNodeIds: CuratedCustomNodeId[] = [];
  for (const reqNodeId of requiredCustomNodes) {
    if (installedCustomSet && !installedCustomSet.has(reqNodeId)) {
      missingCustomNodeIds.push(reqNodeId);
    }
  }

  if (usesGgufQuantization && missingCustomNodeIds.includes('comfyui_gguf')) {
    findings.push({
      id: 'compat_gguf_node_missing',
      category: 'custom_node_compat',
      severity: 'COMPAT_WARN',
      titleZh: '该工作流使用了 GGUF 低显存量化模型',
      beforeSummaryZh: `原工作流加载了「${detectedBaseModel ?? detectedClipModel ?? '*.gguf'}」，但当前尚未启用 ComfyUI-GGUF 扩展包`,
      afterActionZh:
        '已在积木链中保留该 .gguf 模型配置；运行前可在「环境/底座 -> 扩展节点」一键安装 ComfyUI-GGUF，或点击顶栏「一键修复」切回 .safetensors',
    });
  }

  if (unsupportedCustomNodes.size > 0) {
    const skippedList = [...unsupportedCustomNodes].slice(0, 6);
    findings.push({
      id: 'compat_wild_nodes_skipped',
      category: 'custom_node_compat',
      severity: 'COMPAT_WARN',
      titleZh: `已忽略 ${unsupportedCustomNodes.size} 类非核心野生插件节点`,
      beforeSummaryZh: `包含社区自定义算子：${skippedList.join(', ')}${unsupportedCustomNodes.size > 6 ? ' 等' : ''}`,
      afterActionZh: '已完整保留核心底座、提示词、LoRA 链、画幅与安全采样主干，剔除易缺失报错的野路子节点',
    });
  }

  // -------------------------------------------------------------------------
  // Synthesize Clean, Editable ScratchWorkspaceAst
  // -------------------------------------------------------------------------
  const presetSeedId =
    inferredArch !== 'illustrious'
      ? 'break_dimension_cinema_lighting'
      : 'delicate_brush_anime_wallpaper';
  let sanitizedWs = buildPresetWorkspaceAst(presetSeedId, {
    tier: mappedTier,
    gateMode: 'review_first',
    seed,
  });

  const cleanTitleBase = sourceFilename
    .replace(/\.(png|json)$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim()
    .slice(0, 36);
  sanitizedWs = {
    ...sanitizedWs,
    title: cleanTitleBase ? `导入清洗 · ${cleanTitleBase}` : '导入清洗工作流',
    gateMode: 'review_first',
    updatedAt: inspectedAt,
  };

  // Patch built-in blocks in sanitizedWs
  const patchedBlocks: Record<string, ScratchBlockNode> = { ...sanitizedWs.blocks };
  const safeWidth = clampSafeDimension(originalWidth, tierDefaults.width);
  const safeHeight = clampSafeDimension(originalHeight, tierDefaults.height);

  for (const [bid, block] of Object.entries(patchedBlocks)) {
    if (block.kind === 'model_krea2_loader') {
      const nextParams: Record<string, BlockParamValue> = { ...block.params };
      if (detectedBaseModel) {
        nextParams.unetName = detectedBaseModel;
        if (detectedBaseModel.toLowerCase().endsWith('.gguf')) {
          nextParams.weightDtype = 'default';
        }
      }
      if (detectedClipModel) {
        nextParams.clipName = detectedClipModel;
      }
      if (
        detectedVaeModel &&
        !detectedVaeModel.toLowerCase().includes('sdxl') &&
        !detectedVaeModel.toLowerCase().includes('illustrious')
      ) {
        nextParams.vaeName = detectedVaeModel;
      }
      patchedBlocks[bid] = { ...block, params: nextParams };
    } else if (block.kind === 'model_illustrious_loader') {
      const nextParams: Record<string, BlockParamValue> = { ...block.params };
      if (detectedBaseModel) {
        nextParams.ckptName = detectedBaseModel;
        if (entries.some(([, n]) => n.class_type === 'ModelSamplingDiscrete' &&
            n.inputs.sampling === 'v_prediction' && n.inputs.zsnr === true)) {
          nextParams.sampling = 'v_prediction';
          nextParams.zsnr = true;
        }
        const auraFlowNode = entries.find(([, n]) => n.class_type === 'ModelSamplingAuraFlow');
        const shift = auraFlowNode?.[1].inputs.shift;
        if (typeof shift === 'number' && Number.isFinite(shift) && shift > 0 && shift <= 20) {
          nextParams.flowShift = shift;
        }
      }
      if (
        detectedVaeModel &&
        !detectedVaeModel.toLowerCase().includes('qwen') &&
        !detectedVaeModel.toLowerCase().includes('krea2')
      ) {
        nextParams.externalVaeName = detectedVaeModel;
      }
      patchedBlocks[bid] = { ...block, params: nextParams };
    } else if (block.kind === 'prompt_positive' && positivePrompt) {
      if (inferredArch !== 'illustrious') {
        patchedBlocks[bid] = {
          ...block,
          params: { ...block.params, text: positivePrompt, narrativeText: positivePrompt },
        };
      } else {
        const parsedTags = positivePrompt
          .split(/[,，\n]+/)
          .map((t) => t.trim())
          .filter(Boolean);
        patchedBlocks[bid] = {
          ...block,
          params: {
            ...block.params,
            tags: parsedTags.slice(0, 48),
            text: positivePrompt,
            ...(positiveTail ? { text2: positiveTail } : {}),
            narrativeText: positivePrompt,
          },
        };
      }
    } else if (block.kind === 'prompt_negative' && negativePrompt) {
      patchedBlocks[bid] = {
        ...block,
        params: { ...block.params, negativeText: negativePrompt,
          ...(negativeTail ? { text: negativePrompt, text2: negativeTail, tags: [] } : {}) },
      };
    } else if (block.kind === 'latent_canvas_size') {
      patchedBlocks[bid] = {
        ...block,
        params: {
          ...block.params,
          width: safeWidth,
          height: safeHeight,
          lockToTier: safeWidth === tierDefaults.width && safeHeight === tierDefaults.height,
        },
      };
    } else if (block.kind === 'sampler_single_pass') {
      patchedBlocks[bid] = {
        ...block,
        params: {
          ...block.params,
          seed,
          steps,
          cfg: sanitizedCfg,
          cfgExpertUnlocked: false,
          samplerName,
          scheduler,
        },
      };
    } else if (block.kind === 'vae_unified_codec') {
      patchedBlocks[bid] = {
        ...block,
        params: {
          ...block.params,
          mode: 'decode_tiled',
          locked512x64: true,
          tileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
          overlap: RX9070XT_LOCKED_VAE_OVERLAP,
          temporalSize: RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
          temporalOverlap: RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
        },
      };
    }
  }
  if (inferredArch === 'flux') {
    for (const [id,b] of Object.entries(patchedBlocks)) {
      if (b.arch !== 'universal') patchedBlocks[id] = { ...b, arch: 'flux' };
      if (b.kind !== 'model_krea2_loader') continue;
      const defaults = BLOCK_CATALOG.model_flux_loader.defaultParams;
      patchedBlocks[id] = { ...b, kind: 'model_flux_loader', arch: 'flux', params: {
        ...defaults, unetName: weight(detectedBaseModel,String(defaults.unetName),true),
        clipName1: weight(dual?.clip_name1,String(defaults.clipName1),true),
        clipName2: weight(dual?.clip_name2,String(defaults.clipName2),true),
        vaeName: weight(detectedVaeModel,String(defaults.vaeName)),
        guidance: Number(first('FluxGuidance')?.guidance ?? 1),
        fluxVariant: /kontext/i.test(detectedBaseModel ?? '') ? 'kontext' : first('FluxGuidance') ? 'dev' : 'schnell',
      } };
    }
  }
  sanitizedWs = { ...sanitizedWs, blocks: patchedBlocks };

  // Attach safe `.safetensors` LoRAs (filtering cross-arch incompatible paths)
  const archCompatibleLoras = keptSafeLoras.filter((item) => {
    const lower = item.loraName.toLowerCase().replace(/\\/g, '/');
    if (inferredArch === 'krea2' && (lower.startsWith('illustrious/') || lower.includes('/illustrious/'))) {
      return false;
    }
    if (inferredArch === 'illustrious' && (lower.startsWith('krea2/') || lower.includes('/krea2/'))) {
      return false;
    }
    return true;
  });

  archCompatibleLoras.slice(0, 6).forEach((loraRef, idx) => {
    const loraNode: ScratchBlockNode = {
      id: `imported_lora_${idx + 1}`,
      kind: 'lora_stack_item',
      category: 'lora',
      arch: 'universal',
      params: {
        ...BLOCK_CATALOG.lora_stack_item.defaultParams,
        loraName: loraRef.loraName,
        strengthModel: loraRef.strengthModel,
        strengthClip: inferredArch === 'krea2' ? 0 : loraRef.strengthClip,
        autoInjectTriggers: false,
      },
      inputs: {},
    };
    sanitizedWs = insertBlockRightAfterKind(
      sanitizedWs,
      ['model_krea2_loader', 'model_illustrious_loader', 'lora_stack_item'],
      loraNode,
    );
  });

  // Attach ControlNet block if present (auto-downgrading aux preprocessor to `canny_native` when `comfyui_controlnet_aux` is uninstalled)
  if (detectedControlNet) {
    const canUseAux = !installedCustomSet || installedCustomSet.has('comfyui_controlnet_aux');
    const effectivePrep =
      detectedControlNet.preprocessor !== 'none' &&
      detectedControlNet.preprocessor !== 'canny_native' &&
      !canUseAux
        ? 'canny_native'
        : detectedControlNet.preprocessor;
    const fallbackCnModel =
      inferredArch === 'krea2'
        ? 'flux-krea-union-controlnet-fp8.safetensors'
        : 'controlnet-union-sdxl-promax.safetensors';
    const cnNode: ScratchBlockNode = {
      id: 'imported_controlnet_1',
      kind: 'controlnet_guidance',
      category: 'conditioning',
      arch: 'universal',
      params: {
        ...BLOCK_CATALOG.controlnet_guidance.defaultParams,
        imagePath: detectedControlNet.image,
        controlNetName: detectedControlNet.name || fallbackCnModel,
        preprocessor: effectivePrep,
        strength: detectedControlNet.strength,
      },
      inputs: {},
    };
    sanitizedWs = insertBlockRightAfterKind(
      sanitizedWs,
      ['prompt_positive', 'prompt_negative'],
      cnNode,
    );
  }

  // Ensure pure-pixel upscale block exists when converting Latent Hires.fix or when original workflow had Upscale
  const alreadyHasUpscaleBlock = Object.values(sanitizedWs.blocks).some(
    (b) => b.kind === 'image_pixel_upscale',
  );
  if (hadMultiSamplerOrLatentHires || pixelUpscaleModelName || pixelUpscaleScaleBy !== null) {
    if (alreadyHasUpscaleBlock) {
      const nextBlocks = { ...sanitizedWs.blocks };
      for (const [bid, b] of Object.entries(nextBlocks)) {
        if (b.kind === 'image_pixel_upscale') {
          nextBlocks[bid] = {
            ...b,
            params: {
              ...b.params,
              mode: pixelUpscaleModelName ? 'upscale_model' : 'scale_by',
              scaleFactor: pixelUpscaleScaleBy ?? 1.5,
              upscaleModelName: pixelUpscaleModelName ?? '4x-UltraSharp.safetensors',
              useSecondSampler: false,
            },
          };
        }
      }
      sanitizedWs = { ...sanitizedWs, blocks: nextBlocks };
    } else {
      const upNode: ScratchBlockNode = {
        id: 'imported_upscale_1',
        kind: 'image_pixel_upscale',
        category: BLOCK_CATALOG.image_pixel_upscale.category,
        arch: 'universal',
        params: {
          ...BLOCK_CATALOG.image_pixel_upscale.defaultParams,
          mode: pixelUpscaleModelName ? 'upscale_model' : 'scale_by',
          scaleFactor: pixelUpscaleScaleBy ?? 1.5,
          upscaleModelName: pixelUpscaleModelName ?? '4x-UltraSharp.safetensors',
          useSecondSampler: false,
        },
        inputs: {},
      };
      sanitizedWs = appendBlockToWorkspaceChain(sanitizedWs, upNode, true);
    }
  }

  function appendCreative(kind: ScratchBlockNode['kind'], params: Record<string,BlockParamValue>) {
    const spec = BLOCK_CATALOG[kind];
    sanitizedWs = appendBlockToWorkspaceChain(sanitizedWs, {
      kind, category: spec.category, arch: 'universal', id: 'import_' + kind, inputs: {},
      params: { ...spec.defaultParams, ...params },
    });
  }
  const areas = entries.filter(([,n]) => n.class_type === 'ConditioningSetArea').slice(0,4);
  if (areas.length) {
    const params: Record<string,BlockParamValue> = { layoutMode: 'custom_boxes', overlapFeatherPx: 0 };
    const boxes = areas.map(([,n],i) => {
      const p = n.inputs;
      params['region'+(i+1)+'Prompt'] = followPromptTextUpstream(rawGraph!,p.conditioning) ?? '';
      params['region'+(i+1)+'Strength'] = Number(p.strength ?? 1);
      return [Number(p.x)/safeWidth,Number(p.y)/safeHeight,Number(p.width)/safeWidth,Number(p.height)/safeHeight];
    });
    appendCreative('regional_multi_subject',{ ...params,customBoxesJson: JSON.stringify(boxes) });
  }
  const ip = first('IPAdapterAdvanced');
  const edit = first('TextEncodeQwenImageEdit') ?? first('TextEncodeQwenImageEditPlus');
  const reference = linked(first('ReferenceLatent')?.latent);
  const scaled = linked(reference?.pixels);
  const stitch = first('ImageStitch');
  if (ip) {
    appendCreative('reference_character_lock', {
      engineMode: 'ipadapter_plus', weight: Number(ip.weight ?? .72),
      startAt: Number(ip.start_at ?? 0), endAt: Number(ip.end_at ?? .9),
      weightMode: ip.weight_type === 'composition' ? 'composition' : ip.weight_type === 'style transfer' ? 'style_transfer' : 'face_and_style',
      imagePath: imageName(ip.image),
      clipVisionName: weight(first('CLIPVisionLoader')?.clip_name, String(BLOCK_CATALOG.reference_character_lock.defaultParams.clipVisionName)),
      ipadapterFile: weight(first('IPAdapterModelLoader')?.ipadapter_file,''),
    });
  }
  if (edit || stitch || (reference && /kontext/i.test(detectedBaseModel ?? ''))) {
    appendCreative('image_instruction_edit', {
      imagePath: imageName(edit?.image ?? edit?.image1 ?? stitch?.image1 ?? scaled?.image),
      secondaryImagePath: imageName(edit?.image2 ?? stitch?.image2),
      instructionText: String(edit?.prompt ?? positivePrompt ?? ''),
    });
  } else if (reference && !ip) {
    appendCreative('reference_character_lock',{ imagePath: imageName(scaled?.image) });
  }
  if (video) {
    const [cap,maxW,maxH] = videoLimits[mappedTier];
    const defaults = BLOCK_CATALOG.video_motion_i2v.defaultParams;
    const length = Math.min(cap,Math.max(9,Number(wan?.length) || 33));
    appendCreative('video_motion_i2v', {
      engineMode: 'wan_i2v', frameCount: 4*Math.floor((length-1)/4)+1,
      width: Math.min(maxW,Math.max(64, Math.floor(originalWidth/8)*8 || maxW)),
      height: Math.min(maxW,Math.max(64, Math.floor(originalHeight/8)*8 || maxH)),
      sourceImagePath: imageName(wan?.start_image),
      videoModelName: weight(detectedBaseModel,String(defaults.videoModelName),true),
      videoTextEncoderName: weight(detectedClipModel,String(defaults.videoTextEncoderName),true),
      videoVaeName: weight(detectedVaeModel,String(defaults.videoVaeName)),
      fps: Math.min(60, Math.max(1,Number(first('SaveAnimatedWEBP')?.fps) || 16)),
      motionPrompt: positivePrompt ?? '',
    });
  }

  // Final compile verification (without blocking on uninstalled optional GGUF node so the AST itself is structurally verified;
  // also report runtime custom-node readiness diagnostics honestly)
  const compileCheck = compileWorkspaceAst(sanitizedWs);
  const remainingBranchBBlocks = compileCheck.diagnostics.filter((d) => d.severity === 'BLOCK');
  const redlineInterceptCount = findings.filter((f) => f.severity === 'CRITICAL_REDLINE').length;
  const securityInterceptCount = findings.filter((f) => f.severity === 'SECURITY_BLOCK').length;
  const compatNoticeCount = findings.filter((f) => f.severity === 'COMPAT_WARN').length;
  const safeWithoutChanges =
    compileCheck.ok &&
    remainingBranchBBlocks.length === 0 &&
    redlineInterceptCount === 0 &&
    securityInterceptCount === 0;

  let headlineZh: string;
  if (!compileCheck.ok || remainingBranchBBlocks.length > 0) {
    headlineZh = `清洗后仍有 ${Math.max(1, remainingBranchBBlocks.length)} 项未解决的阻断红线/冲突，禁止直接替换当前画布`;
  } else if (redlineInterceptCount > 0 && securityInterceptCount > 0) {
    headlineZh = `已拦截 ${redlineInterceptCount} 项显卡死锁红线与 ${securityInterceptCount} 项危险权重，自动清洗为安全单遍积木流`;
  } else if (redlineInterceptCount > 0) {
    headlineZh = `已自动修复 ${redlineInterceptCount} 项高危崩溃红线（分块 VAE 512/64 与单遍采样保护已生效）`;
  } else if (securityInterceptCount > 0) {
    headlineZh = `已隔离 ${securityInterceptCount} 项危险权重格式，仅保留安全 .safetensors / .gguf 配置`;
  } else {
    headlineZh = '工作流体检健康：未发现死锁红线或高危权重，可直接导入积木画布';
  }

  return {
    inspectionId,
    inspectedAt,
    sourceFilename,
    sourceFormat,
    ...(pngChunkSource ? { pngChunkSource } : {}),
    headlineZh,
    safeWithoutChanges,
    redlineInterceptCount,
    securityInterceptCount,
    compatNoticeCount,
    findings,
    extracted: {
      inferredArch,
      archConfidence,
      rawNodeCount: entries.length,
      rawSamplerCount: samplerNodes.length,
      originalWidth,
      originalHeight,
      mappedTier,
      seed,
      steps,
      rawCfg,
      sanitizedCfg,
      samplerName,
      scheduler,
      positivePrompt,
      negativePrompt,
      detectedBaseModel,
      usesGgufQuantization,
      keptSafeLoras: archCompatibleLoras,
      strippedUnsafeWeights,
      unsupportedCustomNodesSkipped: [...unsupportedCustomNodes],
      requiredCustomNodeIds: [...requiredCustomNodes],
      missingCustomNodeIds,
    },
    sanitizedWorkspace: sanitizedWs,
    compileVerifiedOk: compileCheck.ok,
    compileDiagnostics: compileCheck.diagnostics,
  };
}
