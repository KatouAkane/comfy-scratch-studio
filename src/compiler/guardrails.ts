import { frozenDenoiseNode, FROZEN_DENOISE_REASON, usesMark1, usesVPrediction } from '../shared/creative-nodes.js';
import { expandCustomMacroGroups } from './macro-expander.js';
import { creativeChecks, assetMismatch, safeWeight } from './creative-guards.js';
import { videoDiagnostics } from './motion.js';
import {
  ARCH_LABEL_ZH_MAP,
  BLOCK_CATALOG,
  checkPortCompatibility,
  SLOT_LABEL_ZH_MAP,
  validateWorkspaceSlotConnections,
  type CompileDiagnostic,
  type ComfyNodeSpec,
  type ComfyPromptGraph,
  type HardwareTierId,
  type MeasuredInpaintMaskInfo,
  type MeasuredInputImageInfo,
  type ModelArch,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../shared/index.js';
import {
  KREA2_LARGE_MASK_RATIO_THRESHOLD,
  KREA2_LOCKED_CFG,
  resolveHardwareTierId,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
} from './presets.js';

const FLOAT_EPSILON = 1e-6;

export interface ActiveWorkflowTopology {
  readonly rootHat?: ScratchBlockNode;
  readonly arch: ModelArch;
  readonly tier: HardwareTierId;
  readonly stackBlocks: readonly ScratchBlockNode[];
  readonly activeBlocks: readonly ScratchBlockNode[];
  readonly activeBlockIds: ReadonlySet<string>;
  readonly hasStackCycle: boolean;
  readonly stackCycleBlockId?: string;
  readonly hasInputCycle: boolean;
  readonly inputCycleBlockId?: string;
  readonly modelLoaders: readonly ScratchBlockNode[];
  readonly loraBlocks: readonly ScratchBlockNode[];
  readonly positivePrompts: readonly ScratchBlockNode[];
  readonly negativePrompts: readonly ScratchBlockNode[];
  readonly controlNetBlocks: readonly ScratchBlockNode[];
  readonly latentBlocks: readonly ScratchBlockNode[];
  readonly inpaintBlocks: readonly ScratchBlockNode[];
  readonly img2imgBlocks: readonly ScratchBlockNode[];
  readonly singleSamplers: readonly ScratchBlockNode[];
  readonly expertSecondSamplers: readonly ScratchBlockNode[];
  readonly vaeBlocks: readonly ScratchBlockNode[];
  readonly faceDetailerBlocks: readonly ScratchBlockNode[];
  readonly upscaleBlocks: readonly ScratchBlockNode[];
  readonly outputBlocks: readonly ScratchBlockNode[];
}

export interface AstGuardrailResult {
  readonly topology: ActiveWorkflowTopology;
  readonly diagnostics: readonly CompileDiagnostic[];
  readonly hasBlockError: boolean;
}

export interface ValidateAstGuardrailsOptions {
  /** Authoritative host-measured PNG alpha mask ratios & SHA-256 fingerprints keyed by block.id. */
  readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
  /** Authoritative host-verified immutable input image snapshots for Img2Img & ControlNet blocks. */
  readonly measuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
  /** When true (host compile/enqueue), unverified AST maskAreaKnown/frozen claims are rejected. */
  readonly requireHostMaskMeasurement?: boolean;
  /** Optional list of enabled custom node IDs known on the active backend. */
  readonly installedCustomNodeIds?: readonly string[];
  readonly vramGb?: number;
  readonly backend?: 'cuda'|'rocm'|'unknown';
}

export interface ComfyPromptGuardrailContext {
  readonly arch?: ModelArch;
  readonly tier?: HardwareTierId;
  readonly allowExpertSecondSampler?: boolean;
  readonly cfgExpertUnlocked?: boolean;
  readonly hasInpaintMask?: boolean;
  readonly maskAreaKnown?: boolean;
  readonly maskAreaRatio?: number;
  readonly installedCustomNodeIds?: readonly string[];
  readonly vramGb?: number;
  readonly backend?: 'cuda'|'rocm'|'unknown';
}

function isSamplerNodeClass(classType: string): boolean {
  return (
    classType === 'KSampler' ||
    classType === 'KSamplerAdvanced' ||
    classType === 'FaceDetailer' ||
    classType.startsWith('SamplerCustom')
  );
}

function isLatentUpscaleNodeClass(classType: string): boolean {
  return (
    classType === 'LatentUpscale' ||
    classType === 'LatentUpscaleBy' ||
    classType === 'NNLatentUpscale'
  );
}

function isInpaintNodeClass(classType: string): boolean {
  return (
    classType === 'VAEEncodeForInpaint' ||
    classType === 'SetLatentNoiseMask' ||
    classType === 'InpaintModelConditioning' ||
    classType === 'LoadImageMask'
  );
}

const DIAGNOSTIC_EMOJI_RE = /[\p{Extended_Pictographic}\uFE0E\uFE0F\u200D]/gu;

/**
 * W3R-13: Strips decorative system emojis (e.g. `🔒` in block titles) when interpolating
 * labels into public compiler/tool diagnostic text.
 */
export function stripDiagnosticEmoji(text: string): string {
  return text
    .replace(DIAGNOSTIC_EMOJI_RE, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim();
}

export function deduplicateDiagnostics(
  diagnostics: readonly CompileDiagnostic[],
): CompileDiagnostic[] {
  const result: CompileDiagnostic[] = [];
  const seen = new Set<string>();
  for (const diag of diagnostics) {
    const key = `${diag.code}::${diag.severity}::${diag.blockId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      ...diag,
      messageZh: stripDiagnosticEmoji(diag.messageZh),
      ...(diag.remediationZh !== undefined
        ? { remediationZh: stripDiagnosticEmoji(diag.remediationZh) }
        : {}),
    });
  }
  return result;
}

/**
 * Collects the active workflow topology starting from `ast.rootHatId` across both
 * vertical Scratch stacking (`nextId`) and embedded port sockets (`inputs`).
 * Detached draft blocks in `detachedRootIds` not connected to `rootHatId` are ignored.
 */
export function collectActiveWorkflowTopology(ast: ScratchWorkspaceAst): ActiveWorkflowTopology {
  const rootHat = ast.blocks[ast.rootHatId];
  const tier = resolveHardwareTierId(rootHat?.params.tier, 'balanced_864p');

  const stackBlocks: ScratchBlockNode[] = [];
  const stackVisited = new Set<string>();
  let hasStackCycle = false;
  let stackCycleBlockId: string | undefined;

  let cursorId: string | undefined = ast.rootHatId;
  while (cursorId) {
    if (stackVisited.has(cursorId)) {
      hasStackCycle = true;
      stackCycleBlockId = cursorId;
      break;
    }
    stackVisited.add(cursorId);
    const node: ScratchBlockNode | undefined = ast.blocks[cursorId];
    if (!node) break;
    if (!node.disabled) {
      stackBlocks.push(node);
    }
    cursorId = node.nextId;
  }

  // Also collect active embedded input sub-blocks recursively and detect input cycles
  const activeBlocks: ScratchBlockNode[] = [];
  const activeBlockIds = new Set<string>();
  const inputVisiting = new Set<string>();
  let hasInputCycle = false;
  let inputCycleBlockId: string | undefined;

  const registerActiveWithInputs = (node: ScratchBlockNode): void => {
    if (node.disabled) return;
    if (inputVisiting.has(node.id)) {
      hasInputCycle = true;
      inputCycleBlockId ??= node.id;
      return;
    }
    inputVisiting.add(node.id);
    for (const sourceId of Object.values(node.inputs)) {
      if (!sourceId) continue;
      const sourceNode = ast.blocks[sourceId];
      if (sourceNode && !sourceNode.disabled) {
        registerActiveWithInputs(sourceNode);
      }
    }
    inputVisiting.delete(node.id);

    if (!activeBlockIds.has(node.id)) {
      activeBlockIds.add(node.id);
      activeBlocks.push(node);
    }
  };

  for (const stackNode of stackBlocks) {
    registerActiveWithInputs(stackNode);
  }

  const modelLoaders = activeBlocks.filter(
    (b) => b.kind === 'model_flux_loader' || b.kind === 'model_krea2_loader' || b.kind === 'model_illustrious_loader',
  );
  const loraBlocks = activeBlocks.filter((b) => b.kind === 'lora_stack_item');
  const positivePrompts = activeBlocks.filter((b) => b.kind === 'prompt_positive');
  const negativePrompts = activeBlocks.filter((b) => b.kind === 'prompt_negative');
  const controlNetBlocks = activeBlocks.filter((b) => b.kind === 'controlnet_guidance');
  const latentBlocks = activeBlocks.filter((b) => b.kind === 'latent_canvas_size');
  const inpaintBlocks = activeBlocks.filter((b) => b.kind === 'image_load_inpaint_mask');
  const img2imgBlocks = activeBlocks.filter((b) => b.kind === 'image_load_img2img');
  const singleSamplers = activeBlocks.filter((b) => b.kind === 'sampler_single_pass');
  const expertSecondSamplers = activeBlocks.filter((b) => b.kind === 'sampler_second_pass_expert');
  const vaeBlocks = activeBlocks.filter((b) => b.kind === 'vae_unified_codec');
  const faceDetailerBlocks = activeBlocks.filter((b) => b.kind === 'detailer_face_refine');
  const upscaleBlocks = activeBlocks.filter((b) => b.kind === 'image_pixel_upscale');
  const outputBlocks = activeBlocks.filter((b) => b.kind === 'image_output_stage');

  let arch: ModelArch = 'universal';
  const firstLoader = modelLoaders[0];
  if (firstLoader?.kind === 'model_flux_loader') arch = 'flux';
  else if (firstLoader?.kind === 'model_krea2_loader') {
    arch = 'krea2';
  } else if (firstLoader?.kind === 'model_illustrious_loader') {
    arch = 'illustrious';
  } else if (rootHat && rootHat.arch !== 'universal') {
    arch = rootHat.arch;
  }

  return {
    ...(rootHat ? { rootHat } : {}),
    arch,
    tier,
    stackBlocks,
    activeBlocks,
    activeBlockIds,
    hasStackCycle,
    ...(stackCycleBlockId !== undefined ? { stackCycleBlockId } : {}),
    hasInputCycle,
    ...(inputCycleBlockId !== undefined ? { inputCycleBlockId } : {}),
    modelLoaders,
    loraBlocks,
    positivePrompts,
    negativePrompts,
    controlNetBlocks,
    latentBlocks,
    inpaintBlocks,
    img2imgBlocks,
    singleSamplers,
    expertSecondSamplers,
    vaeBlocks,
    faceDetailerBlocks,
    upscaleBlocks,
    outputBlocks,
  };
}

function hasNonEmptyNegativePrompt(block: ScratchBlockNode): boolean {
  const text = typeof block.params.text === 'string' ? block.params.text.trim() : '';
  if (text.length > 0) return true;
  if (Array.isArray(block.params.tags)) {
    return block.params.tags.some((t) => typeof t === 'string' && t.trim().length > 0);
  }
  return false;
}

export function resolveEffectiveInpaintMaskMetrics(
  block: ScratchBlockNode,
  options?: ValidateAstGuardrailsOptions,
): { readonly maskAreaKnown: boolean; readonly maskAreaRatio?: number } {
  const maskPath = typeof block.params.maskPath === 'string' ? block.params.maskPath.trim() : '';
  const imagePath = typeof block.params.imagePath === 'string' ? block.params.imagePath.trim() : '';
  const currentSource = maskPath.length > 0 ? maskPath : imagePath;

  const measured = options?.measuredMasks?.[block.id];
  if (measured) {
    if (
      measured.maskAreaKnown === true &&
      measured.sourcePath === currentSource &&
      measured.fingerprint.length > 0 &&
      typeof measured.maskAreaRatio === 'number' &&
      Number.isFinite(measured.maskAreaRatio) &&
      measured.maskAreaRatio >= 0 &&
      measured.maskAreaRatio <= 1
    ) {
      return { maskAreaKnown: true, maskAreaRatio: measured.maskAreaRatio };
    }
    return { maskAreaKnown: false };
  }

  if (options?.requireHostMaskMeasurement === true) {
    return { maskAreaKnown: false };
  }

  if (block.params.maskAreaKnown !== true) {
    return { maskAreaKnown: false };
  }

  // Changing imagePath/maskPath immediately invalidates any previously bound measurement
  if (
    typeof block.params.maskMeasuredSource === 'string' &&
    block.params.maskMeasuredSource.length > 0 &&
    block.params.maskMeasuredSource !== currentSource
  ) {
    return { maskAreaKnown: false };
  }
  if (
    typeof block.params.maskFingerprint === 'string' &&
    block.params.maskFingerprint.length > 0 &&
    currentSource.length === 0
  ) {
    return { maskAreaKnown: false };
  }

  const ratio = block.params.maskAreaRatio;
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    return { maskAreaKnown: false };
  }

  return { maskAreaKnown: true, maskAreaRatio: ratio };
}

function isInpaintMaskLargeOrUnknown(
  inpaintBlocks: readonly ScratchBlockNode[],
  options?: ValidateAstGuardrailsOptions,
): boolean {
  return inpaintBlocks.some((block) => {
    const metrics = resolveEffectiveInpaintMaskMetrics(block, options);
    if (!metrics.maskAreaKnown || typeof metrics.maskAreaRatio !== 'number') return true;
    return metrics.maskAreaRatio >= KREA2_LARGE_MASK_RATIO_THRESHOLD;
  });
}

function validateEmbeddedBlockPorts(
  ast: ScratchWorkspaceAst,
  topology: ActiveWorkflowTopology,
): CompileDiagnostic[] {
  const diagnostics: CompileDiagnostic[] = [];
  const chainArch = topology.arch;

  for (const node of topology.activeBlocks) {
    const nodeSpec = BLOCK_CATALOG[node.kind];

    if (chainArch !== 'universal' && node.arch !== 'universal' && node.arch !== chainArch) {
      diagnostics.push({
        code: 'E_ARCH_SLOT_MISMATCH',
        severity: 'BLOCK',
        blockId: node.id,
        messageZh: `架构隔离：积木「${stripDiagnosticEmoji(nodeSpec.titleZh)}」(${ARCH_LABEL_ZH_MAP[node.arch]}) 与当前主底座 ${ARCH_LABEL_ZH_MAP[chainArch]} 冲突。`,
        remediationZh: `请替换为匹配 ${ARCH_LABEL_ZH_MAP[chainArch]} 的积木，或切换工作流主底座。`,
      });
    }

    for (const [portId, sourceBlockId] of Object.entries(node.inputs)) {
      if (!sourceBlockId) continue;
      const targetPort = nodeSpec.ports.find((p) => p.direction === 'input' && p.portId === portId);
      const sourceNode = ast.blocks[sourceBlockId];

      if (!targetPort) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: node.id,
          messageZh: `未知槽口绑定：积木「${stripDiagnosticEmoji(nodeSpec.titleZh)}」不存在输入槽口「${portId}」。`,
          remediationZh: '请移除无效槽口连线并重新磁吸吸附。',
        });
        continue;
      }

      if (!sourceNode) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: node.id,
          messageZh: `悬空槽口引用：输入槽口「${targetPort.labelZh}」指向不存在的积木 ID「${sourceBlockId}」。`,
          remediationZh: '请将有效积木重新吸附至该槽口。',
        });
        continue;
      }

      if (sourceNode.disabled) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: node.id,
          messageZh: `输入积木已禁用：槽口「${targetPort.labelZh}」连接的积木「${sourceNode.id}」处于禁用状态。`,
          remediationZh: '请启用该输入积木或更换为有效积木。',
        });
        continue;
      }

      const sourceSpec = BLOCK_CATALOG[sourceNode.kind];
      const matchingOutputPort =
        sourceSpec.ports.find((p) => p.direction === 'output' && p.slotType === targetPort.slotType) ??
        sourceSpec.ports.find((p) => p.direction === 'output');

      if (!matchingOutputPort) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: node.id,
          messageZh: `槽口类型不匹配：积木「${stripDiagnosticEmoji(sourceSpec.titleZh)}」没有可连接到「${SLOT_LABEL_ZH_MAP[targetPort.slotType]}」的输出槽口。`,
          remediationZh: `请拖入输出为「${SLOT_LABEL_ZH_MAP[targetPort.slotType]}」的兼容积木。`,
        });
        continue;
      }

      const compat = checkPortCompatibility(matchingOutputPort, sourceNode.arch, targetPort, chainArch);
      if (!compat.compatible && compat.ruleCode) {
        diagnostics.push({
          code: compat.ruleCode,
          severity: 'BLOCK',
          blockId: node.id,
          messageZh: compat.reasonZh ?? '槽口连接不兼容。',
          remediationZh:
            compat.ruleCode === 'E_ARCH_SLOT_MISMATCH'
              ? `请仅连接与 ${ARCH_LABEL_ZH_MAP[chainArch]} 兼容的底座、LoRA 与 VAE 积木。`
              : `请仅将「${SLOT_LABEL_ZH_MAP[targetPort.slotType]}」类型输出接入该槽口。`,
        });
      }
    }
  }

  return diagnostics;
}

/**
 * Stage 1 (AST Pre-Check): Validates structural completeness, unified slot/arch isolation,
 * `.safetensors` safety rules, and all 3 RX 9070 XT 16G crash redlines on the workspace AST.
 */
export function validateAstGuardrails(
  ast: ScratchWorkspaceAst,
  options?: ValidateAstGuardrailsOptions,
): AstGuardrailResult {
  const expanded = expandCustomMacroGroups(ast);
  ast = expanded.workspace;
  const topology = collectActiveWorkflowTopology(ast);
  const diagnostics: CompileDiagnostic[] = [...expanded.diagnostics];

  if (!topology.rootHat || topology.rootHat.disabled || topology.rootHat.kind !== 'hat_workflow_entry') {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      blockId: ast.rootHatId,
      messageZh: '工作流缺少有效的橙色顶帽入口积木（工作流总控帽）。',
      remediationZh: '请在画布顶部放置并启用「工作流总控帽」积木作为唯一执行起点。',
    });
  }

  if (topology.hasStackCycle) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      ...(topology.stackCycleBlockId ? { blockId: topology.stackCycleBlockId } : {}),
      messageZh: '检测到纵向积木链存在循环拼接引用（nextId 环路）。',
      remediationZh: '请断开循环拼接，保持从顶帽积木到舞台输出积木的单向纵向链。',
    });
  }

  if (topology.hasInputCycle) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      ...(topology.inputCycleBlockId ? { blockId: topology.inputCycleBlockId } : {}),
      messageZh: '检测到内嵌参数槽口存在循环依赖（inputs 环路）。',
      remediationZh: '请移除自引用或互相嵌套的槽口绑定。',
    });
  }

  // Slot & architecture matrix validation across both stack and embedded sockets
  diagnostics.push(...validateWorkspaceSlotConnections(ast));
  diagnostics.push(...validateEmbeddedBlockPorts(ast, topology));

  // Model loader presence & dual-architecture isolation
  if (topology.modelLoaders.length === 0) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      ...(topology.rootHat ? { blockId: topology.rootHat.id } : {}),
      messageZh: '工作流未挂载任何模型底座积木（Krea 2 Turbo 或 Illustrious）。',
      remediationZh: '请拖入「Krea 2 Turbo 三件套底座」或「Illustrious (SDXL) 底座加载器」。',
    });
  } else if (topology.modelLoaders.length > 1) {
    const distinctArchs = new Set(topology.modelLoaders.map((m) => m.kind));
    const offending = topology.modelLoaders[1]!;
    if (distinctArchs.size > 1) {
      diagnostics.push({
        code: 'E_ARCH_SLOT_MISMATCH',
        severity: 'BLOCK',
        blockId: offending.id,
        messageZh: '架构隔离：同一条工作流严禁同时混挂 Krea 2 Turbo 与 Illustrious 两个模型底座。',
        remediationZh: '请仅保留一个目标底座加载器，将另一底座移出当前工作流。',
      });
    } else {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: offending.id,
        messageZh: '同一条工作流包含重复的模型底座加载器，会导致 RX 9070 XT 16G 显存无谓双倍占用。',
        remediationZh: '请移除多余的模型底座加载积木，保持单底座单流线。',
      });
    }
  }

  diagnostics.push(...creativeChecks(topology, options));
  const xl = topology.modelLoaders.find(b => b.kind === 'model_illustrious_loader');
  if (xl && usesVPrediction(xl.params)) {
    if (xl.params.zsnr !== undefined && xl.params.zsnr !== true) {
      diagnostics.push({ code: 'E_SLOT_TYPE_MISMATCH', severity: 'BLOCK', blockId: xl.id,
        messageZh: 'V-Pred 配方要求开启 ZSNR。', remediationZh: '请设为布尔值 true，或使用匹配的其他底座。' });
    }
    const differential = topology.activeBlocks.find(b =>
      b.params.differentialDiffusion === true || b.params.differential_diffusion === true);
    if (differential) diagnostics.push({ code: 'E_SLOT_TYPE_MISMATCH', severity: 'BLOCK', blockId: differential.id,
      messageZh: FROZEN_DENOISE_REASON, remediationZh: '请移除 DifferentialDiffusion 并保留普通采样。' });
  }
  if (xl && xl.params.flowShift !== undefined) {
    const fs = xl.params.flowShift;
    if (typeof fs !== 'number' || !Number.isFinite(fs) || fs <= 0 || fs > 20) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: xl.id,
        messageZh: `Anima/AuraFlow flow_shift 参数无效（${String(fs)}，须在 (0, 20] 范围内）。`,
        remediationZh: '请恢复 Anima 黄金配方推荐值 flow_shift = 3.0。',
      });
    }
  }

  // Wave 3.5 Guardrail: Style-Wash low-denoise contract (0.30-0.50, batch_size=1, zero DifferentialDiffusion, zero 2nd KSampler)
  const rootPresetId = typeof topology.rootHat?.params.presetId === 'string' ? topology.rootHat.params.presetId.trim() : '';
  const isStyleWashLowDenoise =
    rootPresetId === 'style_wash_low_denoise' ||
    rootPresetId === 'bunko_style_wash_low_denoise' ||
    /^(?:ws_)?(?:bunko_)?style_wash_low_denoise(?:$|[_-])/i.test(ast.workspaceId) ||
    topology.img2imgBlocks.some((b) => b.params.styleWashLowDenoise === true);
  if (isStyleWashLowDenoise) {
    if (topology.img2imgBlocks.length === 0) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        ...(topology.rootHat ? { blockId: topology.rootHat.id } : {}),
        messageZh: '低重绘洗画风配方缺少必需的「图生图参考底图 (Img2Img)」积木。',
        remediationZh: '请保留 LoadImage 图生图参考底图并将重绘幅度设为 0.30 ~ 0.50。',
      });
    }
    const styleWashDiff = topology.activeBlocks.find(
      (b) => b.params.differentialDiffusion === true || b.params.differential_diffusion === true,
    );
    if (styleWashDiff) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: styleWashDiff.id,
        messageZh: '低重绘洗画风配方禁止启用 DifferentialDiffusion，以免去噪停滞或破坏构图。',
        remediationZh: '请关闭 DifferentialDiffusion 并保持单遍低重绘采样。',
      });
    }
    if (topology.expertSecondSamplers.length > 0 || topology.singleSamplers.length > 1) {
      const offender = topology.expertSecondSamplers[0] ?? topology.singleSamplers[1]!;
      diagnostics.push({
        code: 'E_RX9070_IMPLICIT_SECOND_SAMPLER',
        severity: 'BLOCK',
        blockId: offender.id,
        messageZh: '低重绘洗画风配方强制单遍采样，禁止挂载第二个 KSampler。',
        remediationZh: '请移除第二采样器并保持单遍低重绘（denoise 0.30 ~ 0.50）。',
      });
    }
    for (const latent of topology.latentBlocks) {
      const bs = latent.params.batchSize;
      if (bs !== undefined && (typeof bs !== 'number' || !Number.isInteger(bs) || bs !== 1)) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: latent.id,
          messageZh: `低重绘洗画风配方锁定单批次 batch_size = 1（当前为 ${String(bs)}）。`,
          remediationZh: '请将 batchSize 恢复为 1。',
        });
      }
    }
    const imgBlock = topology.img2imgBlocks[0];
    const samplerBlock = topology.singleSamplers[0];
    const imgDenoise = imgBlock?.params.denoise;
    const samplerDenoise = samplerBlock?.params.denoise;
    const effectiveDenoise =
      typeof samplerDenoise === 'number' && Number.isFinite(samplerDenoise) && Math.abs(samplerDenoise - 1.0) > FLOAT_EPSILON
        ? samplerDenoise
        : imgDenoise;
    if (
      typeof effectiveDenoise !== 'number' ||
      !Number.isFinite(effectiveDenoise) ||
      effectiveDenoise < 0.30 - FLOAT_EPSILON ||
      effectiveDenoise > 0.50 + FLOAT_EPSILON
    ) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: imgBlock?.id ?? samplerBlock?.id,
        messageZh: `低重绘洗画风重绘幅度 denoise 超出安全区间（当前 ${String(effectiveDenoise)}，须锁定在 0.30 ~ 0.50 之间以兼顾构图锁定与去香蕉味）。`,
        remediationZh: '请将 denoise 调整至 0.30 ~ 0.50（推荐 0.40）。',
      });
    } else if (
      typeof imgDenoise === 'number' &&
      Number.isFinite(imgDenoise) &&
      (imgDenoise < 0.30 - FLOAT_EPSILON || imgDenoise > 0.50 + FLOAT_EPSILON)
    ) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: imgBlock!.id,
        messageZh: `图生图低重绘洗画风参数 denoise=${imgDenoise} 超出安全区间（0.30 ~ 0.50）。`,
        remediationZh: '请将图生图 denoise 调整至 0.30 ~ 0.50（推荐 0.40）。',
      });
    }
  }

  // Wave 3.5 Guardrail: Anima-Base forbids stacking 2+ Anima character LoRAs simultaneously (prevents severe color/identity bleed)
  // Word-bounded regex ensures Animagine XL (animagine-xl-4.0-opt.safetensors) is NOT misclassified as Anima-Base DiT.
  const animaModelPattern = /(?:^|[\\/._-])anima(?:[\\/._-]|$)/i;
  const isAnimaWorkflow =
    topology.modelLoaders.some((loader) =>
      animaModelPattern.test(String(loader.params.ckptName ?? loader.params.unetName ?? '')),
    );
  if (isAnimaWorkflow) {
    const charLoraPattern =
      /(?:^|[\\/._-])(?:char|character|chara|char[_-]?diff)(?:[\\/._-]|$)/i;
    const activeCharLoras = topology.loraBlocks.filter((lora) => {
      const name = typeof lora.params.loraName === 'string' ? lora.params.loraName.trim() : '';
      if (!name) return false;
      const role = typeof lora.params.loraRole === 'string' ? lora.params.loraRole.trim().toLowerCase() : '';
      if (role === 'character') return true;
      if (role === 'style') return false;
      return charLoraPattern.test(name) && !/(?:^|[\\/._-])style(?:[\\/._-]|$)/i.test(name);
    });
    if (activeCharLoras.length >= 2) {
      diagnostics.push({
        code: 'E_ARCH_SLOT_MISMATCH',
        severity: 'BLOCK',
        blockId: activeCharLoras[1]!.id,
        messageZh: `Anima 底座严禁同时叠加 2 枚及以上角色 LoRA（当前检测到 ${activeCharLoras.length} 枚），同时挂载必发严重串色与五官混淆。`,
        remediationZh: '单格仅保留 1 枚角色差分 LoRA（建议权重 0.62）搭配对称双核画风 LoRA（0.45 + 0.45），多人画面请改用分区锁或单人合成。',
      });
    }
  }
  if (xl) for (const block of topology.activeBlocks) {
    const p = block.params;
    if ((block.kind === 'prompt_positive' || block.kind === 'prompt_negative') &&
        p.text2 !== undefined && (typeof p.text2 !== 'string' || p.text2.length > 16384)) {
      diagnostics.push({ code: 'E_SLOT_TYPE_MISMATCH', severity: 'BLOCK', blockId: block.id,
        messageZh: '第二段提示词格式或长度无效。', remediationZh: '请提供不超过 16384 字符的文本。' });
    }
    if (block.kind === 'reference_character_lock' && p.engineMode !== 'native_latent_guide' &&
        usesMark1(xl.params, p) && options?.installedCustomNodeIds?.includes('comfyui_ipadapter_plus') === false) {
      diagnostics.push({ code: 'E_SLOT_TYPE_MISMATCH', severity: 'BLOCK', blockId: block.id,
        messageZh: 'MARK1 参考锁需要 IPAdapter Plus。', remediationZh: '请先确认扩展和权重，或显式选择免插件引导。' });
    }
  }
  // Cross-architecture asset filename checks (VAE, LoRA, .safetensors + GGUF UNet/CLIP whitelist)
  for (const loader of topology.modelLoaders) {
    if (loader.kind === 'model_krea2_loader') {
      const rawUnet = String(
        loader.params.unetName ?? BLOCK_CATALOG.model_krea2_loader.defaultParams.unetName,
      ).trim();
      const rawClip = String(
        loader.params.clipName ?? BLOCK_CATALOG.model_krea2_loader.defaultParams.clipName,
      ).trim();
      const rawVae = String(
        loader.params.vaeName ?? BLOCK_CATALOG.model_krea2_loader.defaultParams.vaeName,
      ).trim();
      for (const rawName of [loader.params.unetName, loader.params.clipName]) {
        if (typeof rawName === 'string' && rawName.trim().toLowerCase().endsWith('.gguf') && rawName !== rawName.trim()) {
          diagnostics.push({
            code: 'E_SLOT_TYPE_MISMATCH',
            severity: 'BLOCK',
            blockId: loader.id,
            messageZh: 'GGUF 模型名不能包含首尾空白，必须与磁盘原名完全一致。',
            remediationZh: '重新选择原名无首尾空白的 GGUF 文件。',
          });
        }
      }
      const lowerUnet = rawUnet.toLowerCase();
      const lowerClip = rawClip.toLowerCase();
      const lowerVae = rawVae.toLowerCase();

      if (!lowerUnet.endsWith('.safetensors') && !lowerUnet.endsWith('.gguf')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: loader.id,
          messageZh: `安全格式拦截：多模态主底座「${rawUnet || '(空)'}」仅允许 .safetensors 或 .gguf 量化格式（严禁 .ckpt/.pt/.pth/.pickle）。`,
          remediationZh: '请切换为受信任的 .safetensors 或 .gguf 模型权重文件。',
        });
      }
      if (!lowerClip.endsWith('.safetensors') && !lowerClip.endsWith('.gguf')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: loader.id,
          messageZh: `安全格式拦截：文本编码器「${rawClip || '(空)'}」仅允许 .safetensors 或 .gguf 量化格式。`,
          remediationZh: '请恢复使用 qwen3vl_4b_fp8_scaled.safetensors 或合法的 .gguf 编码器。',
        });
      }
      if (!lowerVae.endsWith('.safetensors')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: loader.id,
          messageZh: `安全格式拦截：VAE 权重「${rawVae || '(空)'}」必须为 .safetensors 格式。`,
          remediationZh: '请恢复使用 qwen_image_vae.safetensors。',
        });
      }
      if (
        (lowerUnet.endsWith('.gguf') || lowerClip.endsWith('.gguf')) &&
        options?.installedCustomNodeIds !== undefined &&
        !options.installedCustomNodeIds.includes('comfyui_gguf')
      ) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: loader.id,
          messageZh: `当前后端尚未安装或启用 ComfyUI-GGUF 扩展包，无法加载低显存量化权重（${lowerUnet.endsWith('.gguf') ? rawUnet : rawClip}）。`,
          remediationZh:
            '点击「一键修复」可自动切回免扩展 .safetensors 底座，或打开「环境/底座 -> 扩展节点」一键免 Git 安装 ComfyUI-GGUF。',
        });
      }
      if (lowerVae.includes('sdxl') || lowerVae.includes('illustrious')) {
        diagnostics.push({
          code: 'E_ARCH_SLOT_MISMATCH',
          severity: 'BLOCK',
          blockId: loader.id,
          messageZh: `架构隔离：Krea 2 Turbo 底座不可混入 SDXL/Illustrious VAE（${String(loader.params.vaeName)}）。`,
          remediationZh: '请恢复使用 qwen_image_vae.safetensors。',
        });
      }
    } else if (loader.kind === 'model_illustrious_loader') {
      const rawCkpt = String(
        loader.params.ckptName ?? BLOCK_CATALOG.model_illustrious_loader.defaultParams.ckptName,
      ).trim();
      const rawExtVae = String(loader.params.externalVaeName ?? '').trim();
      const extVae = rawExtVae.toLowerCase();
      if (!rawCkpt.toLowerCase().endsWith('.safetensors')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: loader.id,
          messageZh: `安全格式拦截：Illustrious 底座「${rawCkpt || '(空)'}」必须为 .safetensors 格式（严禁加载含 Pickle 风险的 .ckpt/.pt）。`,
          remediationZh: '请更换为 .safetensors 格式的 Illustrious / SDXL 底座。',
        });
      }
      if (rawExtVae.length > 0 && !extVae.endsWith('.safetensors')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: loader.id,
          messageZh: `安全格式拦截：外挂 VAE「${rawExtVae}」必须为 .safetensors 格式。`,
          remediationZh: '请留空使用内置 VAE 或选择 sdxl_vae_fp16fix.safetensors。',
        });
      }
      if (extVae.includes('qwen') || extVae.includes('krea2')) {
        diagnostics.push({
          code: 'E_ARCH_SLOT_MISMATCH',
          severity: 'BLOCK',
          blockId: loader.id,
          messageZh: `架构隔离：Illustrious (SDXL) 底座不可混入 Qwen/Krea 2 VAE（${String(loader.params.externalVaeName)}）。`,
          remediationZh: '请留空以使用 Checkpoint 内置 VAE，或选择 sdxl_vae_fp16_fix.safetensors。',
        });
      }
    }
  }

  for (const lora of topology.loraBlocks) {
    const rawLoraName = typeof lora.params.loraName === 'string' ? lora.params.loraName.trim() : '';
    if (rawLoraName.length === 0) continue;

    if (!rawLoraName.toLowerCase().endsWith('.safetensors')) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: lora.id,
        messageZh: `安全格式拦截：LoRA「${rawLoraName}」不是受信任的 .safetensors 格式（严禁 .ckpt/.pt/.pickle）。`,
        remediationZh: '请更换为 .safetensors 格式的 LoRA 权重文件。',
      });
    }

    const lowerLora = rawLoraName.toLowerCase().replace(/\\/g, '/');
    if (topology.arch === 'krea2' && (lowerLora.startsWith('illustrious/') || lowerLora.includes('/illustrious/'))) {
      diagnostics.push({
        code: 'E_ARCH_SLOT_MISMATCH',
        severity: 'BLOCK',
        blockId: lora.id,
        messageZh: `架构隔离：Illustrious 专属目录 LoRA「${rawLoraName}」不可挂载到 Krea 2 Turbo 工作流。`,
        remediationZh: '请更换为 Krea 2 兼容 LoRA 或移除该 LoRA 积木。',
      });
    } else if (
      topology.arch === 'illustrious' &&
      (lowerLora.startsWith('krea2/') || lowerLora.includes('/krea2/'))
    ) {
      diagnostics.push({
        code: 'E_ARCH_SLOT_MISMATCH',
        severity: 'BLOCK',
        blockId: lora.id,
        messageZh: `架构隔离：Krea 2 专属目录 LoRA「${rawLoraName}」不可挂载到 Illustrious (SDXL) 工作流。`,
        remediationZh: '请更换为 Illustrious (SDXL) 兼容 LoRA 或移除该 LoRA 积木。',
      });
    }
  }

  // Required pipeline stage checks
  if (topology.positivePrompts.length === 0) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      ...(topology.rootHat ? { blockId: topology.rootHat.id } : {}),
      messageZh: '工作流缺少「正向提示词」积木。',
      remediationZh: '请拖入琥珀金「正向提示词」积木描述画面内容。',
    });
  }

  if (
    topology.latentBlocks.length === 0 &&
    topology.inpaintBlocks.length === 0 &&
    topology.img2imgBlocks.length === 0 && !topology.activeBlocks.some(b => b.kind === 'image_instruction_edit')
  ) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      ...(topology.rootHat ? { blockId: topology.rootHat.id } : {}),
      messageZh: '工作流缺少潜空间输入源（需「潜空间画幅尺寸」、「图生图参考底图」或「参考图与局部重绘遮罩」）。',
      remediationZh: '请拖入洋红「潜空间画幅尺寸」或青蓝「图生图参考底图」积木。',
    });
  }

  if (topology.inpaintBlocks.length > 0 && topology.img2imgBlocks.length > 0) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      blockId: topology.img2imgBlocks[0]!.id,
      messageZh: '工作流同时挂载了「图生图参考底图」与「参考图与局部重绘遮罩」两个互斥像素源。',
      remediationZh: '全图垫图改画风请仅保留「图生图参考底图」；带 Alpha 涂抹局部修改请仅保留「局部重绘遮罩」。',
    });
  }

  if (topology.img2imgBlocks.length > 1) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      blockId: topology.img2imgBlocks[1]!.id,
      messageZh: '同一条工作流最多仅允许挂载 1 个「图生图参考底图」积木。',
      remediationZh: '请移除多余的图生图底图积木。',
    });
  }

  // Validate Img2Img blocks
  for (const imgBlock of topology.img2imgBlocks) {
    const rawImgPath =
      typeof imgBlock.params.imagePath === 'string' ? imgBlock.params.imagePath.trim() : '';
    if (rawImgPath.length === 0) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: imgBlock.id,
        messageZh: '「图生图参考底图」尚未选择或上传参考图片。',
        remediationZh: '请在积木卡片内点击「上传/选择本地参考图」后再运行。',
      });
    }
    const denoise = imgBlock.params.denoise;
    if (
      denoise !== undefined &&
      (typeof denoise !== 'number' || !Number.isFinite(denoise) || denoise < 0.05 || denoise > 1.0)
    ) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: imgBlock.id,
        messageZh: `图生图重绘幅度 denoise 超出安全范围（${String(denoise)}，须在 0.05 ~ 1.00 之间）。`,
        remediationZh: '请将重绘幅度恢复至推荐值 0.35 ~ 0.75。',
      });
    }
  }

  // Validate ControlNet guidance blocks (.safetensors whitelist + optional aux node check)
  const validPreprocessors = new Set([
    'none',
    'canny_native',
    'openpose_dw',
    'depth_anything_v2',
    'lineart_anime',
  ]);
  const auxPreprocessors = new Set(['openpose_dw', 'depth_anything_v2', 'lineart_anime']);
  for (const cnBlock of topology.controlNetBlocks) {
    const rawCnImg =
      typeof cnBlock.params.imagePath === 'string' ? cnBlock.params.imagePath.trim() : '';
    if (rawCnImg.length === 0) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: cnBlock.id,
        messageZh: '「ControlNet 精准控图」尚未选择或上传控制参考图（线稿/骨骼/构图原图）。',
        remediationZh: '请在积木卡片内点击「上传控图」后再运行。',
      });
    }

    const cnName =
      typeof cnBlock.params.controlNetName === 'string'
        ? cnBlock.params.controlNetName.trim()
        : '';
    if (cnName.length === 0 || !cnName.toLowerCase().endsWith('.safetensors')) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: cnBlock.id,
        messageZh: `安全格式拦截：ControlNet 权重「${cnName || '(空)'}」不是受信任的 .safetensors 格式（严禁 .ckpt/.pt/.pth/.pickle）。`,
        remediationZh: '请在「环境向导 -> 底座商城 -> ControlNet」下载或选择 .safetensors 格式一合一控图模型。',
      });
    }

    const preprocessor = String(cnBlock.params.preprocessor ?? 'canny_native');
    if (!validPreprocessors.has(preprocessor)) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: cnBlock.id,
        messageZh: `ControlNet 预处理器模式无效（${preprocessor}）。`,
        remediationZh: '请选择 canny_native（官方免插件边缘提取）或 none（直传现成线稿/骨骼图）。',
      });
    } else if (
      auxPreprocessors.has(preprocessor) &&
      options?.installedCustomNodeIds !== undefined &&
      !options.installedCustomNodeIds.includes('comfyui_controlnet_aux')
    ) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: cnBlock.id,
        messageZh: `当前后端未安装或未启用 comfyui_controlnet_aux 扩展节点包，无法执行「${preprocessor}」预处理。`,
        remediationZh:
          '点击「一键修复」可自动切回免插件官方「canny_native 线稿提取」，或前往「环境向导 -> 扩展节点」一键安装 comfyui_controlnet_aux。',
      });
    }

    const strength = cnBlock.params.strength ?? 0.85;
    const startPct = cnBlock.params.startPercent ?? 0;
    const endPct = cnBlock.params.endPercent ?? 0.85;
    if (
      typeof strength !== 'number' ||
      !Number.isFinite(strength) ||
      strength < 0 ||
      strength > 2.0 ||
      typeof startPct !== 'number' ||
      !Number.isFinite(startPct) ||
      startPct < 0 ||
      startPct > 1.0 ||
      typeof endPct !== 'number' ||
      !Number.isFinite(endPct) ||
      endPct < 0 ||
      endPct > 1.0 ||
      startPct > endPct + FLOAT_EPSILON
    ) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: cnBlock.id,
        messageZh: `ControlNet 强度或介入区间参数非法（strength=${String(strength)}, range=${String(startPct)}~${String(endPct)}）。`,
        remediationZh: '请设置强度 0.0~2.0 且确保起始步比例 <= 结束步比例（0.0~1.0）。',
      });
    }
  }

  // Validate Face Detailer blocks
  const validDetailerModes = new Set([
    'zero_sampler_enhance',
    'native_crop_512',
    'impact_pack_yolo',
  ]);
  for (const detBlock of topology.faceDetailerBlocks) {
    const engineMode = String(detBlock.params.engineMode ?? 'zero_sampler_enhance');
    if (!validDetailerModes.has(engineMode)) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: detBlock.id,
        messageZh: `面部精修积木引擎模式无效（${engineMode}）。`,
        remediationZh: '请切换为「zero_sampler_enhance（零采样超分锐化）」安全模式。',
      });
    } else if (engineMode === 'zero_sampler_enhance') {
      const upModel = String(
        detBlock.params.upscaleModelName ?? '4x-UltraSharp.safetensors',
      ).trim();
      if (!upModel.toLowerCase().endsWith('.safetensors')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: detBlock.id,
          messageZh: `安全格式拦截：精修超分模型「${upModel}」必须为 .safetensors 格式。`,
          remediationZh: '请恢复使用 4x-UltraSharp.safetensors 或 4x-AnimeSharp.safetensors。',
        });
      }
    } else if (
      engineMode === 'impact_pack_yolo' &&
      options?.installedCustomNodeIds !== undefined &&
      !options.installedCustomNodeIds.includes('comfyui_impact_pack')
    ) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: detBlock.id,
        messageZh: '当前后端未安装或未启用 ComfyUI-Impact-Pack 扩展包，无法启用 YOLO 检测精修引擎。',
        remediationZh: '请切换为免插件的「零采样超分锐化」或高档「原生 512 局部重绘」模式，或安装 Impact-Pack。',
      });
    }
  }

  if (topology.singleSamplers.length === 0) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      ...(topology.rootHat ? { blockId: topology.rootHat.id } : {}),
      messageZh: '工作流缺少主采样器积木「单遍主采样器 (KSampler)」。',
      remediationZh: '请拖入洋红「单遍主采样器 (KSampler)」积木连接模型与潜空间。',
    });
  }

  if (topology.vaeBlocks.length === 0) {
    diagnostics.push({
      code: 'E_RX9070_VAE_TILE_UNSAFE',
      severity: 'BLOCK',
      ...(topology.rootHat ? { blockId: topology.rootHat.id } : {}),
      messageZh: 'RX 9070 XT 红线 1 阻断：工作流缺少翡翠绿「统一 VAE 编解码 (Tiled 512/64 锁定)」积木。',
      remediationZh: '请挂载「统一 VAE 编解码 (Tiled 512/64 锁定)」积木以保障分块安全解码。',
    });
  }

  if (topology.outputBlocks.length === 0) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      ...(topology.rootHat ? { blockId: topology.rootHat.id } : {}),
      messageZh: '工作流缺少终端输出积木「保存与预览舞台输出」。',
      remediationZh: '请在工作流末尾拼接青蓝「保存与预览舞台输出」积木。',
    });
  }

  // ---------------------------------------------------------------------------
  // RX 9070 XT Redline 1 (AST): VAEDecodeTiled hard-locked to tile=512, overlap=64
  // ---------------------------------------------------------------------------
  for (const vaeBlock of topology.vaeBlocks) {
    const mode = vaeBlock.params.mode ?? 'decode_tiled';
    const lockedFlag = vaeBlock.params.locked512x64;
    const tileSize = vaeBlock.params.tileSize ?? RX9070XT_LOCKED_VAE_TILE_SIZE;
    const overlap = vaeBlock.params.overlap ?? RX9070XT_LOCKED_VAE_OVERLAP;
    const temporalSize = vaeBlock.params.temporalSize ?? RX9070XT_LOCKED_VAE_TEMPORAL_SIZE;
    const temporalOverlap =
      vaeBlock.params.temporalOverlap ?? RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP;

    const tileValid =
      typeof tileSize === 'number' &&
      Number.isInteger(tileSize) &&
      tileSize === RX9070XT_LOCKED_VAE_TILE_SIZE;
    const overlapValid =
      typeof overlap === 'number' &&
      Number.isInteger(overlap) &&
      overlap === RX9070XT_LOCKED_VAE_OVERLAP;
    const temporalValid =
      typeof temporalSize === 'number' &&
      Number.isInteger(temporalSize) &&
      temporalSize === RX9070XT_LOCKED_VAE_TEMPORAL_SIZE &&
      typeof temporalOverlap === 'number' &&
      Number.isInteger(temporalOverlap) &&
      temporalOverlap === RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP;

    if (mode !== 'decode_tiled' || lockedFlag === false || !tileValid || !overlapValid || !temporalValid) {
      diagnostics.push({
        code: 'E_RX9070_VAE_TILE_UNSAFE',
        severity: 'BLOCK',
        blockId: vaeBlock.id,
        messageZh: `RX 9070 XT 红线 1 阻断：VAE 解码参数不安全（mode=${String(mode)}, tile_size=${String(tileSize)}, overlap=${String(overlap)}）。下调至 256/48 或裸 VAEDecode 在 gfx1201 ROCm 下必发 HIP 静默死锁且 /interrupt 无效。`,
        remediationZh: '请恢复翡翠绿统一 VAE 积木锁定配置：VAEDecodeTiled tile_size = 512, overlap = 64。',
      });
    }
  }

  // ---------------------------------------------------------------------------
  // RX 9070 XT Redline 2 (AST): No implicit 2nd KSampler; warn on high_1080p expert 2nd pass
  // ---------------------------------------------------------------------------
  for (const upBlock of topology.upscaleBlocks) {
    const mode = upBlock.params.mode ?? 'scale_by';
    const sneakySecondSampler = upBlock.params.useSecondSampler === true;
    if ((mode !== 'scale_by' && mode !== 'upscale_model') || sneakySecondSampler) {
      diagnostics.push({
        code: 'E_RX9070_IMPLICIT_SECOND_SAMPLER',
        severity: 'BLOCK',
        blockId: upBlock.id,
        messageZh: `RX 9070 XT 红线 2 阻断：高清放大积木「${upBlock.id}」试图启用非纯像素放大模式（${String(mode)}）或隐式插入第二 KSampler。`,
        remediationZh: '请改用纯像素插值（scale_by / lanczos）或纯超分模型（upscale_model / 4x-UltraSharp），严禁隐式 Latent 二遍采样。',
      });
    }
  }

  const detailerSecondPassBlocks = topology.faceDetailerBlocks.filter(
    (b) =>
      b.params.engineMode === 'native_crop_512' || b.params.engineMode === 'impact_pack_yolo',
  );
  const totalSamplers =
    topology.singleSamplers.length +
    topology.expertSecondSamplers.length +
    detailerSecondPassBlocks.length;
  if (topology.tier === 'safe_720p' || topology.tier === 'balanced_864p') {
    if (
      totalSamplers > 1 ||
      topology.expertSecondSamplers.length > 0 ||
      detailerSecondPassBlocks.length > 0
    ) {
      const offendingSampler =
        detailerSecondPassBlocks[0] ??
        topology.expertSecondSamplers[0] ??
        topology.singleSamplers[1] ??
        topology.singleSamplers[0];
      const isDetailerOffender = offendingSampler?.kind === 'detailer_face_refine';
      diagnostics.push({
        code: 'E_RX9070_IMPLICIT_SECOND_SAMPLER',
        severity: 'BLOCK',
        ...(offendingSampler ? { blockId: offendingSampler.id } : {}),
        messageZh: isDetailerOffender
          ? `RX 9070 XT 红线 2 阻断：当前硬件档位（${topology.tier === 'safe_720p' ? '保底档 720p' : '中档 864p'}）强制单遍采样，「面部与焦点安全精修」严禁开启二遍重绘采样模式（${String(offendingSampler.params.engineMode)}）。`
          : `RX 9070 XT 红线 2 阻断：当前硬件档位（${topology.tier === 'safe_720p' ? '保底档 720p' : '中档 864p'}）强制单遍采样，严禁挂载第二个 KSampler（当前共 ${totalSamplers} 个）。`,
        remediationZh: isDetailerOffender
          ? '请将面部精修模式切换为「零采样超分锐化融合（全档位通用）」或点击「一键修复」自动切换；若需局部采样重绘请切至「高档 1080p」。'
          : '请移除第二个采样器并改用青蓝「后期纯像素高清放大」积木；若确需专家二遍精修请切换至「高档 1080p」。',
      });
    }
  } else {
    // high_1080p
    if (totalSamplers > 2 || topology.singleSamplers.length > 1) {
      const offendingSampler =
        detailerSecondPassBlocks[1] ??
        (topology.expertSecondSamplers.length > 0 ? detailerSecondPassBlocks[0] : undefined) ??
        topology.singleSamplers[1] ??
        topology.expertSecondSamplers[1] ??
        topology.expertSecondSamplers[0];
      diagnostics.push({
        code: 'E_RX9070_IMPLICIT_SECOND_SAMPLER',
        severity: 'BLOCK',
        ...(offendingSampler ? { blockId: offendingSampler.id } : {}),
        messageZh: `RX 9070 XT 红线 2 阻断：高档最多仅允许 1 个主采样器 + 1 个显式二遍精修采样阶段（当前共检测到 ${totalSamplers} 个采样阶段）。`,
        remediationZh:
          '请勿同时启用「专家二遍采样块」与「重绘型面部精修」，或将面部精修切换为「零采样超分锐化」模式。',
      });
    } else if (
      topology.singleSamplers.length === 1 &&
      topology.expertSecondSamplers.length + detailerSecondPassBlocks.length === 1
    ) {
      const secondBlock = detailerSecondPassBlocks[0] ?? topology.expertSecondSamplers[0]!;
      diagnostics.push({
        code: 'W_RX9070_SECOND_KSAMPLER_SLOW',
        severity: 'WARN',
        blockId: secondBlock.id,
        messageZh:
          'RX 9070 XT 红线 2 标黄告警：已开启第二个采样阶段（专家二遍采样或局部重绘修脸），组件换出可能导致耗时延长并伴随偶发 ROCm 死锁风险。',
        remediationZh:
          '日常快出图建议优先使用「零采样超分锐化」修脸 + 纯像素放大，或将高档任务放入「离开电脑 · 闲时队列」执行。',
      });
    }
  }

  // ---------------------------------------------------------------------------
  // RX 9070 XT Redline 3 (AST): Krea 2 cfg=1.0 lock + large/unknown mask inpaint block
  // ---------------------------------------------------------------------------
  const allSamplers = [...topology.singleSamplers, ...topology.expertSecondSamplers];
  if (topology.arch === 'krea2') {
    const hasInpaint = topology.inpaintBlocks.length > 0;
    const largeOrUnknownMask =
      hasInpaint && isInpaintMaskLargeOrUnknown(topology.inpaintBlocks, options);
    let allSamplersLockedAtOne = true;

    for (const sampler of allSamplers) {
      const rawCfg = sampler.params.cfg ?? KREA2_LOCKED_CFG;
      const unlocked = sampler.params.cfgExpertUnlocked === true;

      if (typeof rawCfg !== 'number' || !Number.isFinite(rawCfg) || rawCfg <= 0) {
        allSamplersLockedAtOne = false;
        diagnostics.push({
          code: 'E_KREA2_CFG_LOCKED',
          severity: 'BLOCK',
          blockId: sampler.id,
          messageZh: `RX 9070 XT 红线 3 阻断：Krea 2 Turbo 采样器传入了非法 CFG 参数（${String(rawCfg)}）。`,
          remediationZh: '请将 Krea 2 Turbo 的 CFG 恢复为锁定值 1.0。',
        });
        continue;
      }

      if (Math.abs(rawCfg - KREA2_LOCKED_CFG) > FLOAT_EPSILON) {
        allSamplersLockedAtOne = false;

        if (hasInpaint && rawCfg > KREA2_LOCKED_CFG + FLOAT_EPSILON && largeOrUnknownMask) {
          diagnostics.push({
            code: 'E_KREA2_CFG_LARGE_MASK_DEADLOCK',
            severity: 'BLOCK',
            blockId: sampler.id,
            messageZh: `RX 9070 XT 红线 3 阻断：检测到 Krea 2 Turbo 开启局部重绘且遮罩面积 >= 25%（或面积未知）时设置 cfg = ${rawCfg} (> 1.0)，实测在 16GB 显存 + 紧页文件下必发死锁或崩溃。`,
            remediationZh: '请立即将 Krea 2 Turbo 的 cfg 锁回 1.0，或缩小局部重绘遮罩占比至 25% 以下。',
          });
        } else if (!unlocked || rawCfg < KREA2_LOCKED_CFG - FLOAT_EPSILON) {
          diagnostics.push({
            code: 'E_KREA2_CFG_LOCKED',
            severity: 'BLOCK',
            blockId: sampler.id,
            messageZh: `RX 9070 XT 红线 3 阻断：Krea 2 Turbo 默认锁死 cfg = 1.0，未显式开启专家超驰开关禁止传入 cfg = ${rawCfg}。`,
            remediationZh: '请将 cfg 恢复为 1.0（推荐极速稳态），或在纯文生图下显式开启 cfgExpertUnlocked。',
          });
        } else {
          diagnostics.push({
            code: 'W_KREA2_CFG_SPEED_HALVED',
            severity: 'WARN',
            blockId: sampler.id,
            messageZh: `Krea 2 性能告警：已手动解锁 cfg = ${rawCfg} (> 1.0)，双路正负条件推理会使 RX 9070 XT 单步耗时翻倍（速度减半）并增加显存换出压力。`,
            remediationZh: '若无特殊引导需求，建议锁回 cfg = 1.0 获得约 1.9 s/it 最佳速率。',
          });
        }
      }
    }

    if (allSamplersLockedAtOne && allSamplers.length > 0) {
      const nonEmptyNeg = topology.negativePrompts.find(hasNonEmptyNegativePrompt);
      if (nonEmptyNeg) {
        diagnostics.push({
          code: 'W_KREA2_NEGATIVE_IGNORED',
          severity: 'INFO',
          blockId: nonEmptyNeg.id,
          messageZh:
            'Krea 2 Turbo 在标准 cfg = 1.0 下不执行负向条件引导，编译器已自动切换为 ConditioningZeroOut 零化节点以节省 RX 9070 XT 显存与算力。',
          remediationZh: '无需修改即可安全运行；若不想看到此提示可移除或禁用负向提示词积木。',
        });
      }
    }
  } else if (topology.arch === 'illustrious') {
    for (const sampler of allSamplers) {
      const rawCfg = sampler.params.cfg;
      if (rawCfg !== undefined && (typeof rawCfg !== 'number' || !Number.isFinite(rawCfg) || rawCfg <= 0 || rawCfg > 30)) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: sampler.id,
          messageZh: `采样器 CFG 参数超出安全范围（${String(rawCfg)}，须为 (0, 30] 内有限数值）。`,
          remediationZh: '请将 Illustrious 采样器的 CFG 恢复为推荐值 5.5。',
        });
      }
    }
  }

  // Basic numeric sanity checks for steps and canvas dimensions
  for (const sampler of allSamplers) {
    const rawSteps = sampler.params.steps;
    if (
      rawSteps !== undefined &&
      (typeof rawSteps !== 'number' || !Number.isFinite(rawSteps) || rawSteps < 1 || rawSteps > 100)
    ) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: sampler.id,
        messageZh: `采样步数参数无效（${String(rawSteps)}，须为 1~100 之间的整数）。`,
        remediationZh: '请恢复默认采样步数（Krea 2 为 12 步，Illustrious 为 24 步）。',
      });
    }
  }

  for (const latent of topology.latentBlocks) {
    if (latent.params.followHardwareTier === false) {
      const w = latent.params.width;
      const h = latent.params.height;
      if (
        typeof w !== 'number' ||
        !Number.isFinite(w) ||
        w < 64 ||
        w > 4096 ||
        typeof h !== 'number' ||
        !Number.isFinite(h) ||
        h < 64 ||
        h > 4096
      ) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: latent.id,
          messageZh: `自定义潜空间画幅尺寸无效（${String(w)}×${String(h)}，须在 64~4096 像素范围内）。`,
          remediationZh: '请开启「跟随硬件安全档位」或输入合法分辨率。',
        });
      }
    }
  }

  // R1-07: When host mask measurement/snapshot isolation is required, EVERY active inpaint block
  // MUST have immutable frozen snapshots for ALL required inputs (both mask and separate reference image);
  // never allow falling back to mutable `rawImagePath` / `rawMaskPath`!
  if (options?.requireHostMaskMeasurement === true) {
    for (const inpaintBlock of topology.inpaintBlocks) {
      const measuredInfo = options.measuredMasks?.[inpaintBlock.id];
      const rawImagePath =
        typeof inpaintBlock.params.imagePath === 'string' &&
        inpaintBlock.params.imagePath.trim().length > 0
          ? inpaintBlock.params.imagePath.trim()
          : 'inpaint_reference.png';
      const rawMaskPath =
        typeof inpaintBlock.params.maskPath === 'string'
          ? inpaintBlock.params.maskPath.trim()
          : '';

      const hydratedFrozenMask =
        typeof inpaintBlock.params.maskFrozenPath === 'string' &&
        inpaintBlock.params.maskFrozenPath.trim().length > 0 &&
        inpaintBlock.params.maskMeasuredSource === (rawMaskPath || rawImagePath)
          ? inpaintBlock.params.maskFrozenPath.trim()
          : '';
      const hydratedFrozenImage =
        typeof inpaintBlock.params.imageFrozenPath === 'string' &&
        inpaintBlock.params.imageFrozenPath.trim().length > 0
          ? inpaintBlock.params.imageFrozenPath.trim()
          : '';

      const effectiveFrozenMask = measuredInfo?.frozenRelPath || hydratedFrozenMask;
      const effectiveFrozenImage = measuredInfo?.frozenImageRelPath || hydratedFrozenImage;
      const needsSeparateImage = rawMaskPath.length > 0 && rawMaskPath !== rawImagePath;

      if (
        !measuredInfo?.maskAreaKnown ||
        !effectiveFrozenMask ||
        (needsSeparateImage && !effectiveFrozenImage)
      ) {
        diagnostics.push({
          code: 'E_INPAINT_INPUT_UNFROZEN',
          severity: 'BLOCK',
          blockId: inpaintBlock.id,
          messageZh:
            measuredInfo?.reasonZh ??
            `局部重绘输入（遮罩「${rawMaskPath || rawImagePath}」${needsSeparateImage ? `或底图「${rawImagePath}」` : ''}）尚未完成安全隔离快照固化，严禁回退使用原可变路径提交。`,
          remediationZh:
            '请确认遮罩 PNG（含 Alpha 通道）与局部重绘底图均存放于 ComfyUI-Shared/input 目录且格式合法。',
        });
      }
    }

    for (const refBlock of [...topology.img2imgBlocks, ...topology.controlNetBlocks]) {
      const rawImgPath =
        typeof refBlock.params.imagePath === 'string' ? refBlock.params.imagePath.trim() : '';
      if (rawImgPath.length === 0) continue; // Already flagged by non-empty imagePath rule
      const measuredImg = options.measuredInputImages?.[refBlock.id];
      const hydratedFrozen =
        typeof refBlock.params.imageFrozenPath === 'string' &&
        refBlock.params.imageFrozenPath.trim().length > 0 &&
        refBlock.params.imageMeasuredSource === rawImgPath
          ? refBlock.params.imageFrozenPath.trim()
          : '';
      const effectiveFrozen = measuredImg?.frozenRelPath || hydratedFrozen;
      if (!measuredImg?.valid || !effectiveFrozen) {
        diagnostics.push({
          code: 'E_INPAINT_INPUT_UNFROZEN',
          severity: 'BLOCK',
          blockId: refBlock.id,
          messageZh:
            measuredImg?.reasonZh ??
            `参考输入图像「${rawImgPath}」尚未完成安全隔离快照固化或文件不存在，严禁回退原可变路径提交。`,
          remediationZh:
            '请通过积木卡片「上传参考图」导入合法 PNG/JPG/WebP 位图，或确认文件位于当前 input 目录。',
        });
      }
    }
  }

  const deduped = deduplicateDiagnostics(diagnostics);
  return {
    topology,
    diagnostics: deduped,
    hasBlockError: deduped.some((d) => d.severity === 'BLOCK'),
  };
}

function inferComfyPromptArch(
  prompt: ComfyPromptGraph,
  explicitArch?: ModelArch,
): {
  readonly arch: ModelArch;
  readonly hasKrea2Loader: boolean;
  readonly hasIllustriousLoader: boolean;
} {
  let hasKrea2Loader = false;
  let hasIllustriousLoader = false;

  for (const node of Object.values(prompt)) {
    if (node.class_type === 'UNETLoader' || node.class_type === 'UnetLoaderGGUF') {
      hasKrea2Loader = true;
    } else if (
      (node.class_type === 'CLIPLoader' || node.class_type === 'CLIPLoaderGGUF') &&
      (node.inputs.type === 'qwen_image' || node.inputs.type === 'krea2')
    ) {
      hasKrea2Loader = true;
    } else if (node.class_type === 'CheckpointLoaderSimple') {
      hasIllustriousLoader = true;
    }
  }

  if (Object.values(prompt).some(n => n.class_type.startsWith('DualCLIPLoader') && n.inputs.type === 'flux'))
    return { arch: 'flux', hasKrea2Loader, hasIllustriousLoader };
  if (explicitArch && explicitArch !== 'universal') {
    return { arch: explicitArch, hasKrea2Loader, hasIllustriousLoader };
  }
  if (hasKrea2Loader && !hasIllustriousLoader) {
    return { arch: 'krea2', hasKrea2Loader, hasIllustriousLoader };
  }
  if (hasIllustriousLoader && !hasKrea2Loader) {
    return { arch: 'illustrious', hasKrea2Loader, hasIllustriousLoader };
  }
  return { arch: explicitArch ?? 'universal', hasKrea2Loader, hasIllustriousLoader };
}

function detectPromptGraphProblems(prompt: ComfyPromptGraph): {
  readonly danglingFromNodeId?: string;
  readonly cycleNodeId?: string;
} {
  const visited = new Set<string>();
  const visiting = new Set<string>();
  let danglingFromNodeId: string | undefined;
  let cycleNodeId: string | undefined;

  const visit = (nodeId: string): void => {
    if (visited.has(nodeId)) return;
    if (visiting.has(nodeId)) {
      cycleNodeId ??= nodeId;
      return;
    }
    const node = prompt[nodeId];
    if (!node) return;
    visiting.add(nodeId);
    for (const val of Object.values(node.inputs)) {
      if (Array.isArray(val) && val.length === 2 && typeof val[0] === 'string' && typeof val[1] === 'number') {
        const refId = val[0];
        if (!prompt[refId]) {
          danglingFromNodeId ??= nodeId;
        } else {
          visit(refId);
        }
      }
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
  };

  for (const id of Object.keys(prompt)) {
    visit(id);
  }

  return {
    ...(danglingFromNodeId !== undefined ? { danglingFromNodeId } : {}),
    ...(cycleNodeId !== undefined ? { cycleNodeId } : {}),
  };
}

/**
 * Stage 2 (`comfyPrompt` Post-Check): Zero-trust static invariant scanner over a raw ComfyUI API
 * prompt graph. Enforces all 3 RX 9070 XT 16G crash redlines, `.safetensors` LoRA whitelist,
 * DAG acyclicity, and Krea 2 / Illustrious architecture isolation before anything can reach `POST /prompt`.
 */
export function validateComfyPromptGuardrails(
  prompt: ComfyPromptGraph,
  context: ComfyPromptGuardrailContext = {},
): CompileDiagnostic[] {
  const diagnostics: CompileDiagnostic[] = [];
  const entries = Object.entries(prompt);

  if (entries.length === 0) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      messageZh: 'ComfyUI 后置校验阻断：生成的节点图为空。',
      remediationZh: '请检查工作流积木链是否完整包含底座、采样器、翡翠绿 VAE 与输出块。',
    });
    return diagnostics;
  }

  const frozen = frozenDenoiseNode(prompt);
  if (frozen !== undefined) diagnostics.push({
    code: 'E_SLOT_TYPE_MISMATCH', severity: 'BLOCK', blockId: frozen,
    messageZh: FROZEN_DENOISE_REASON, remediationZh: '请移除 DifferentialDiffusion 后重新编译。',
  });
  const graphProblems = detectPromptGraphProblems(prompt);
  if (graphProblems.danglingFromNodeId) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      blockId: graphProblems.danglingFromNodeId,
      messageZh: `ComfyUI 后置校验阻断：节点 #${graphProblems.danglingFromNodeId} 引用了不存在的上游节点。`,
      remediationZh: '请重新连接悬空槽口后重试编译。',
    });
  }
  if (graphProblems.cycleNodeId) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      blockId: graphProblems.cycleNodeId,
      messageZh: `ComfyUI 后置校验阻断：节点图存在有向环路（节点 #${graphProblems.cycleNodeId}）。`,
      remediationZh: '请解除节点循环依赖。',
    });
  }

  const { arch, hasKrea2Loader, hasIllustriousLoader } = inferComfyPromptArch(prompt, context.arch);
  const tier: HardwareTierId = context.tier ?? 'balanced_864p';

  diagnostics.push(...videoDiagnostics(prompt, tier, context.vramGb,context.backend));
  if (hasKrea2Loader && hasIllustriousLoader) {
    diagnostics.push({
      code: 'E_ARCH_SLOT_MISMATCH',
      severity: 'BLOCK',
      messageZh: 'ComfyUI 后置校验阻断：节点图同时混入了 Krea 2 (UNETLoader/Qwen) 与 Illustrious (CheckpointLoaderSimple) 底座。',
      remediationZh: '请保持单架构纯净节点图，禁止跨底座混联。',
    });
  }

  const samplerEntries: Array<[string, ComfyNodeSpec]> = [];
  const faceDetailerEntries: Array<[string, ComfyNodeSpec]> = [];
  const tiledVaeEntries: Array<[string, ComfyNodeSpec]> = [];
  const untiledVaeEntries: Array<[string, ComfyNodeSpec]> = [];
  const latentUpscaleEntries: Array<[string, ComfyNodeSpec]> = [];
  let hasGraphInpaintNode = false;

  for (const [nodeId, node] of entries) {
    const dual = node.class_type.startsWith('DualCLIPLoader');
    const ip = node.class_type.startsWith('IPAdapter');
    const fields = dual ? ['clip_name1','clip_name2'] : node.class_type === 'CLIPVisionLoader' ? ['clip_name']
      : node.class_type === 'IPAdapterModelLoader' ? ['ipadapter_file'] : [];
    if (fields.some(k => !safeWeight(node.inputs[k], node.class_type === 'DualCLIPLoaderGGUF')) ||
        (dual && node.class_type.endsWith('GGUF') && context.installedCustomNodeIds?.includes('comfyui_gguf') === false) ||
        (ip && context.installedCustomNodeIds?.includes('comfyui_ipadapter_plus') === false)) {
      diagnostics.push({ code: 'E_SLOT_TYPE_MISMATCH', severity: 'BLOCK', blockId: nodeId,
        messageZh: '编码器或适配器权重不安全，或缺少扩展。', remediationZh: '检查文件名及扩展安装状态。' });
    }
    if (assetMismatch(node.inputs.lora_name ?? node.inputs.control_net_name, arch))
      diagnostics.push({ code: 'E_ARCH_SLOT_MISMATCH', severity: 'BLOCK', blockId: nodeId,
        messageZh: '资产架构不匹配。', remediationZh: '请选择与主模型架构匹配的资产。' });
    if (isSamplerNodeClass(node.class_type)) {
      samplerEntries.push([nodeId, node]);
      if (node.class_type === 'FaceDetailer') {
        faceDetailerEntries.push([nodeId, node]);
      }
    } else if (node.class_type === 'VAEDecodeTiled') {
      tiledVaeEntries.push([nodeId, node]);
    } else if (node.class_type === 'VAEDecode') {
      untiledVaeEntries.push([nodeId, node]);
    } else if (isLatentUpscaleNodeClass(node.class_type)) {
      latentUpscaleEntries.push([nodeId, node]);
    }

    if (isInpaintNodeClass(node.class_type)) {
      hasGraphInpaintNode = true;
    }

    if (node.class_type === 'LoraLoader') {
      const loraName = String(node.inputs.lora_name ?? '').trim();
      if (!loraName.toLowerCase().endsWith('.safetensors')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：LoraLoader 节点 #${nodeId} 引用了非 .safetensors 文件（${loraName}）。`,
          remediationZh: '仅允许加载 .safetensors 格式权重。',
        });
      }
      const lowerLora = loraName.toLowerCase().replace(/\\/g, '/');
      if (arch === 'krea2' && (lowerLora.startsWith('illustrious/') || lowerLora.includes('/illustrious/'))) {
        diagnostics.push({
          code: 'E_ARCH_SLOT_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：Krea 2 节点图混入了 Illustrious LoRA（${loraName}）。`,
          remediationZh: '请移除跨架构 LoRA 节点。',
        });
      } else if (
        arch === 'illustrious' &&
        (lowerLora.startsWith('krea2/') || lowerLora.includes('/krea2/'))
      ) {
        diagnostics.push({
          code: 'E_ARCH_SLOT_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：Illustrious 节点图混入了 Krea 2 LoRA（${loraName}）。`,
          remediationZh: '请移除跨架构 LoRA 节点。',
        });
      }
    }

    if (node.class_type === 'ControlNetLoader') {
      const cnName = String(node.inputs.control_net_name ?? '').trim();
      if (!cnName.toLowerCase().endsWith('.safetensors')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：ControlNetLoader 节点 #${nodeId} 引用了非 .safetensors 权重（${cnName}）。`,
          remediationZh: '仅允许加载 .safetensors 格式的 ControlNet 权重。',
        });
      }
    }

    if (node.class_type === 'UNETLoader') {
      const unetName = String(node.inputs.unet_name ?? '').trim();
      if (!unetName.toLowerCase().endsWith('.safetensors')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：UNETLoader 节点 #${nodeId} 引用了非 .safetensors 文件（${unetName}）。`,
          remediationZh: '.gguf 量化模型请使用 UnetLoaderGGUF，严禁加载 .ckpt/.pt/.pickle。',
        });
      }
    } else if (node.class_type === 'UnetLoaderGGUF') {
      const unetName = String(node.inputs.unet_name ?? '').trim();
      if (!unetName.toLowerCase().endsWith('.gguf')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：UnetLoaderGGUF 节点 #${nodeId} 引用了非 .gguf 文件（${unetName}）。`,
          remediationZh: 'UnetLoaderGGUF 仅允许加载通过魔数校验的 .gguf 量化模型。',
        });
      } else if (
        context.installedCustomNodeIds !== undefined &&
        !context.installedCustomNodeIds.includes('comfyui_gguf')
      ) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：节点 #${nodeId} 需要 ComfyUI-GGUF 扩展支持（当前未安装或已停用）。`,
          remediationZh: '请安装并启用 ComfyUI-GGUF 扩展包，或切换为 .safetensors 底座。',
        });
      }
    } else if (node.class_type === 'CLIPLoader') {
      const clipName = String(node.inputs.clip_name ?? '').trim();
      if (!clipName.toLowerCase().endsWith('.safetensors')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：CLIPLoader 节点 #${nodeId} 引用了非 .safetensors 文件（${clipName}）。`,
          remediationZh: '.gguf 量化编码器请使用 CLIPLoaderGGUF，严禁加载 .ckpt/.pt/.pickle。',
        });
      }
    } else if (node.class_type === 'CLIPLoaderGGUF') {
      const clipName = String(node.inputs.clip_name ?? '').trim();
      if (!clipName.toLowerCase().endsWith('.gguf')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：CLIPLoaderGGUF 节点 #${nodeId} 引用了非 .gguf 文件（${clipName}）。`,
          remediationZh: 'CLIPLoaderGGUF 仅允许加载通过魔数校验的 .gguf 编码器。',
        });
      } else if (
        context.installedCustomNodeIds !== undefined &&
        !context.installedCustomNodeIds.includes('comfyui_gguf')
      ) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：节点 #${nodeId} 需要 ComfyUI-GGUF 扩展支持（当前未安装或已停用）。`,
          remediationZh: '请安装并启用 ComfyUI-GGUF 扩展包，或切换为 .safetensors 编码器。',
        });
      }
    } else if (node.class_type === 'CheckpointLoaderSimple') {
      const ckptName = String(node.inputs.ckpt_name ?? '').trim();
      if (!ckptName.toLowerCase().endsWith('.safetensors')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：CheckpointLoaderSimple 节点 #${nodeId} 引用了非 .safetensors 模型（${ckptName}）。`,
          remediationZh: '严禁加载 .ckpt/.pt/.pickle，仅允许 .safetensors 格式底座。',
        });
      }
    } else if (node.class_type === 'VAELoader') {
      const vaeName = String(node.inputs.vae_name ?? '').trim();
      if (!vaeName.toLowerCase().endsWith('.safetensors')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：VAELoader 节点 #${nodeId} 引用了非 .safetensors VAE（${vaeName}）。`,
          remediationZh: '仅允许加载 .safetensors 格式 VAE。',
        });
      }
    }

    if (node.class_type === 'UpscaleModelLoader') {
      const upName = String(node.inputs.model_name ?? '').trim();
      if (!upName.toLowerCase().endsWith('.safetensors')) {
        diagnostics.push({
          code: 'E_SLOT_TYPE_MISMATCH',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置校验阻断：UpscaleModelLoader 节点 #${nodeId} 引用了非 .safetensors 模型（${upName}）。`,
          remediationZh: '仅允许加载 .safetensors 格式超分模型。',
        });
      }
    }
  }

  // Stage 2 Post-Check: Anima-Base forbids stacking 2+ Anima character LoRAs simultaneously in raw API graph
  const animaModelPattern = /(?:^|[\\/._-])anima(?:[\\/._-]|$)/i;
  const graphHasAnimaModel = entries.some(([, node]) =>
    (node.class_type === 'CheckpointLoaderSimple' && animaModelPattern.test(String(node.inputs.ckpt_name ?? ''))) ||
    ((node.class_type === 'UNETLoader' || node.class_type === 'UnetLoaderGGUF') &&
      animaModelPattern.test(String(node.inputs.unet_name ?? ''))),
  );
  if (graphHasAnimaModel) {
    const charLoraPattern =
      /(?:^|[\\/._-])(?:char|character|chara|char[_-]?diff)(?:[\\/._-]|$)/i;
    const animaCharLoraNodes = entries.filter(([, node]) => {
      if (node.class_type !== 'LoraLoader' && node.class_type !== 'LoraLoaderModelOnly') return false;
      const loraName = String(node.inputs.lora_name ?? '').trim();
      return Boolean(loraName) && charLoraPattern.test(loraName) && !/(?:^|[\\/._-])style(?:[\\/._-]|$)/i.test(loraName);
    });
    if (animaCharLoraNodes.length >= 2) {
      diagnostics.push({
        code: 'E_ARCH_SLOT_MISMATCH',
        severity: 'BLOCK',
        blockId: animaCharLoraNodes[1]![0],
        messageZh: `ComfyUI 后置校验阻断：Anima 节点图同时挂载了 ${animaCharLoraNodes.length} 枚角色 LoRA，严禁叠加 2 枚及以上 Anima 角色 LoRA。`,
        remediationZh: '单格仅限保留 1 枚角色 LoRA（建议权重 0.62），其余请移除。',
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Post-Check Redline 1: Untiled VAEDecode forbidden; VAEDecodeTiled MUST be 512/64
  // ---------------------------------------------------------------------------
  for (const [nodeId] of untiledVaeEntries) {
    diagnostics.push({
      code: 'E_RX9070_VAE_TILE_UNSAFE',
      severity: 'BLOCK',
      blockId: nodeId,
      messageZh: `ComfyUI 后置红线 1 阻断：检测到裸 VAEDecode 节点（#${nodeId}），在 RX 9070 XT 16G 上会引发显存/页文件峰值溢出或 HIP 静默死锁。`,
      remediationZh: '必须替换为 VAEDecodeTiled 且锁死 tile_size = 512, overlap = 64。',
    });
  }

  if (tiledVaeEntries.length === 0 && untiledVaeEntries.length === 0) {
    diagnostics.push({
      code: 'E_RX9070_VAE_TILE_UNSAFE',
      severity: 'BLOCK',
      messageZh: 'ComfyUI 后置红线 1 阻断：节点图缺少必需的 VAEDecodeTiled (512/64) 解码节点。',
      remediationZh: '请确保工作流包含翡翠绿 VAEDecodeTiled 512/64 节点。',
    });
  }

  for (const [nodeId, node] of tiledVaeEntries) {
    const tileSize = node.inputs.tile_size;
    const overlap = node.inputs.overlap;
    const temporalSize = node.inputs.temporal_size;
    const temporalOverlap = node.inputs.temporal_overlap;

    const tileOk =
      typeof tileSize === 'number' &&
      Number.isInteger(tileSize) &&
      tileSize === RX9070XT_LOCKED_VAE_TILE_SIZE &&
      typeof overlap === 'number' &&
      Number.isInteger(overlap) &&
      overlap === RX9070XT_LOCKED_VAE_OVERLAP;

    const temporalOk =
      (temporalSize === undefined && temporalOverlap === undefined && arch !== 'krea2') ||
      (typeof temporalSize === 'number' &&
        Number.isInteger(temporalSize) &&
        temporalSize === RX9070XT_LOCKED_VAE_TEMPORAL_SIZE &&
        typeof temporalOverlap === 'number' &&
        Number.isInteger(temporalOverlap) &&
        temporalOverlap === RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP);

    if (!tileOk || !temporalOk) {
      diagnostics.push({
        code: 'E_RX9070_VAE_TILE_UNSAFE',
        severity: 'BLOCK',
        blockId: nodeId,
        messageZh: `ComfyUI 后置红线 1 阻断：VAEDecodeTiled 节点 #${nodeId} 参数违法（tile_size=${String(tileSize)}, overlap=${String(overlap)}），不等于锁死值 512/64。`,
        remediationZh: '必须硬锁 tile_size = 512, overlap = 64, temporal_size = 64, temporal_overlap = 8。',
      });
    }
  }

  // R2-25: Enforce explicit 512/64 internal VAE decode contract on FaceDetailer nodes
  for (const [nodeId, node] of faceDetailerEntries) {
    if (
      context.installedCustomNodeIds !== undefined &&
      !context.installedCustomNodeIds.includes('comfyui_impact_pack')
    ) {
      diagnostics.push({
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: nodeId,
        messageZh: `ComfyUI 后置校验阻断：FaceDetailer 节点 #${nodeId} 需要固定版本 ComfyUI-Impact-Pack（含 DetailerAdvancedOptionsHook）支持。`,
        remediationZh: '请安装并启用锁定版本的 ComfyUI-Impact-Pack，或改用零采样超分/原生 512 局部精修。',
      });
    }

    const tiledDecodeOk = node.inputs.tiled_decode === true;
    const tiledEncodeOk = node.inputs.tiled_encode === true;
    const hookRef = node.inputs.detailer_hook;
    const hookNodeId =
      Array.isArray(hookRef) &&
      hookRef.length === 2 &&
      typeof hookRef[0] === 'string' &&
      hookRef[1] === 0
        ? hookRef[0]
        : null;
    const hookNode = hookNodeId ? prompt[hookNodeId] : undefined;
    const hookValid =
      hookNode?.class_type === 'DetailerAdvancedOptionsHook' &&
      hookNode.inputs.vae_decode_mode === 'tiled' &&
      hookNode.inputs.vae_encode_mode === 'tiled' &&
      hookNode.inputs.vae_tile_size === RX9070XT_LOCKED_VAE_TILE_SIZE &&
      hookNode.inputs.vae_tile_overlap === RX9070XT_LOCKED_VAE_OVERLAP;

    if (!tiledDecodeOk || !tiledEncodeOk || !hookValid) {
      diagnostics.push({
        code: 'E_RX9070_VAE_TILE_UNSAFE',
        severity: 'BLOCK',
        blockId: nodeId,
        messageZh: `ComfyUI 后置红线 1 阻断：FaceDetailer 节点 #${nodeId} 缺少显式 512/64 内部 VAE 分块解码契约（tiled_decode=${String(node.inputs.tiled_decode)}, tiled_encode=${String(node.inputs.tiled_encode)}, detailer_hook=${hookNode?.class_type ?? 'missing'}）。`,
        remediationZh:
          '必须启用 tiled_decode=true、tiled_encode=true 并绑定 DetailerAdvancedOptionsHook（vae_decode_mode="tiled", vae_encode_mode="tiled", vae_tile_size=512, vae_tile_overlap=64），或切换为受控原生 512 节点组合。',
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Post-Check Redline 2: Sampler count & forbidden implicit Latent Hires.fix
  // ---------------------------------------------------------------------------
  const samplerCount = samplerEntries.length;
  if (samplerCount === 0) {
    diagnostics.push({
      code: 'E_SLOT_TYPE_MISMATCH',
      severity: 'BLOCK',
      messageZh: 'ComfyUI 后置校验阻断：节点图缺少 KSampler 采样器节点。',
      remediationZh: '请添加单遍主采样器积木。',
    });
  } else if (tier === 'safe_720p' || tier === 'balanced_864p') {
    if (samplerCount > 1 || latentUpscaleEntries.length > 0) {
      const offendingId = samplerEntries[1]?.[0] ?? latentUpscaleEntries[0]?.[0] ?? samplerEntries[0]![0];
      diagnostics.push({
        code: 'E_RX9070_IMPLICIT_SECOND_SAMPLER',
        severity: 'BLOCK',
        blockId: offendingId,
        messageZh: `ComfyUI 后置红线 2 阻断：${tier === 'safe_720p' ? '保底档' : '中档'}节点图检测到 ${samplerCount} 个采样器或潜空间放大节点，违反单遍采样铁律。`,
        remediationZh: '请移除第二采样器与 LatentUpscale，仅使用 ImageScaleBy / ImageUpscaleWithModel 纯像素放大。',
      });
    }
  } else {
    // high_1080p
    if (samplerCount > 2) {
      diagnostics.push({
        code: 'E_RX9070_IMPLICIT_SECOND_SAMPLER',
        severity: 'BLOCK',
        blockId: samplerEntries[2]![0],
        messageZh: `ComfyUI 后置红线 2 阻断：高档节点图包含 ${samplerCount} 个采样器（上限 2 个），禁止提交。`,
        remediationZh: '请删减多余采样器节点。',
      });
    } else if (samplerCount === 2) {
      const secondId = samplerEntries[1]![0];
      if (!context.allowExpertSecondSampler || latentUpscaleEntries.length > 0) {
        diagnostics.push({
          code: 'E_RX9070_IMPLICIT_SECOND_SAMPLER',
          severity: 'BLOCK',
          blockId: secondId,
          messageZh: 'ComfyUI 后置红线 2 阻断：检测到未经显式专家授权的隐式第二个 KSampler（或隐式 Latent Hires.fix）。',
          remediationZh: '请移除隐式第二采样器，或仅在高档显式使用「第二遍精细采样（专家块）」。',
        });
      } else {
        diagnostics.push({
          code: 'W_RX9070_SECOND_KSAMPLER_SLOW',
          severity: 'WARN',
          blockId: secondId,
          messageZh:
            'RX 9070 XT 红线 2 标黄告警：已挂载第二个 KSampler，二遍采样将掉速至 25~32 s/it 并存在偶发死锁风险。',
          remediationZh: '建议改用单遍采样 + 纯像素放大，或放入闲时队列执行。',
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Post-Check Redline 3: Krea 2 cfg = 1.0 lock & large/unknown inpaint mask deadlock
  // ---------------------------------------------------------------------------
  if (arch === 'krea2') {
    const hasInpaint = Boolean(context.hasInpaintMask || hasGraphInpaintNode);
    const maskLargeOrUnknown =
      hasInpaint &&
      (context.maskAreaKnown !== true ||
        typeof context.maskAreaRatio !== 'number' ||
        !Number.isFinite(context.maskAreaRatio) ||
        context.maskAreaRatio < 0 ||
        context.maskAreaRatio > 1 ||
        context.maskAreaRatio >= KREA2_LARGE_MASK_RATIO_THRESHOLD);

    for (const [nodeId, samplerNode] of samplerEntries) {
      const cfg = samplerNode.inputs.cfg;
      if (typeof cfg !== 'number' || !Number.isFinite(cfg) || cfg <= 0) {
        diagnostics.push({
          code: 'E_KREA2_CFG_LOCKED',
          severity: 'BLOCK',
          blockId: nodeId,
          messageZh: `ComfyUI 后置红线 3 阻断：Krea 2 采样器节点 #${nodeId} 的 cfg 参数非法（${String(cfg)}）。`,
          remediationZh: '必须锁定 Krea 2 Turbo cfg = 1.0。',
        });
        continue;
      }

      if (Math.abs(cfg - KREA2_LOCKED_CFG) > FLOAT_EPSILON) {
        if (hasInpaint && cfg > KREA2_LOCKED_CFG + FLOAT_EPSILON && maskLargeOrUnknown) {
          diagnostics.push({
            code: 'E_KREA2_CFG_LARGE_MASK_DEADLOCK',
            severity: 'BLOCK',
            blockId: nodeId,
            messageZh: `ComfyUI 后置红线 3 阻断：Krea 2 局部重绘大遮罩/未知面积下检测到 cfg = ${cfg} (> 1.0)，必发显存死锁。`,
            remediationZh: '请将 cfg 锁回 1.0 或将重绘遮罩面积降至 25% 以下。',
          });
        } else if (!context.cfgExpertUnlocked || cfg < KREA2_LOCKED_CFG - FLOAT_EPSILON) {
          diagnostics.push({
            code: 'E_KREA2_CFG_LOCKED',
            severity: 'BLOCK',
            blockId: nodeId,
            messageZh: `ComfyUI 后置红线 3 阻断：Krea 2 采样器节点 #${nodeId} 未经解锁出现 cfg = ${cfg} (!= 1.0)。`,
            remediationZh: '请恢复 cfg = 1.0 锁定状态。',
          });
        } else {
          diagnostics.push({
            code: 'W_KREA2_CFG_SPEED_HALVED',
            severity: 'WARN',
            blockId: nodeId,
            messageZh: `Krea 2 性能告警：采样器节点 #${nodeId} 设置 cfg = ${cfg} (> 1.0)，推理速度将减半。`,
            remediationZh: '建议恢复 cfg = 1.0。',
          });
        }
      }
    }
  }

  return deduplicateDiagnostics(diagnostics);
}
