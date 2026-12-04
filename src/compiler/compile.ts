import {
  ARCH_LABEL_ZH_MAP,
  BLOCK_CATALOG,
  HARDWARE_TIER_PRESETS,
  type CompileDiagnostic,
  type CompileOutput,
  type ComfyNodeSpec,
  type ComfyPromptGraph,
  type HardwareTierId,
  type MeasuredInpaintMaskInfo,
  type ModelArch,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../shared/index.js';
import {
  deduplicateDiagnostics,
  resolveEffectiveInpaintMaskMetrics,
  validateAstGuardrails,
  validateComfyPromptGuardrails,
  type ActiveWorkflowTopology,
} from './guardrails.js';
import {
  DEFAULT_FALLBACK_SEED,
  expandWorkspaceMacros,
  formatNegativePrompt,
  formatPositivePrompt,
  KREA2_LOCKED_CFG,
  normalizeDeterministicSeed,
  resolveArchSamplingDefaults,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
} from './presets.js';

export interface CompileWorkspaceOptions {
  /** Explicit seed override (e.g. Watchdog new-seed retry or explicit run seed); keeps compilation pure. */
  readonly seedOverride?: number;
  /** Host-measured PNG mask ratios & SHA-256 fingerprints keyed by inpaint block.id (R1-07). */
  readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
  /** When true, unmeasured AST mask claims are treated as unknown area (R1-07). */
  readonly requireHostMaskMeasurement?: boolean;
  /** R1-17 P1: Content-addressed immutable LoRA relative paths keyed by `lora_stack_item` block.id. */
  readonly pinnedLoraPaths?: Readonly<Record<string, string>>;
}

type NodeLinkRef = readonly [string, number];

function resolveWorkflowSeed(
  topology: ActiveWorkflowTopology,
  options?: CompileWorkspaceOptions,
): number {
  if (options?.seedOverride !== undefined) {
    return normalizeDeterministicSeed(options.seedOverride, DEFAULT_FALLBACK_SEED);
  }

  const primarySampler = topology.singleSamplers[0];
  const samplerSeed = primarySampler?.params.seed;
  const hatSeed = topology.rootHat?.params.seed;
  const defaultSamplerSeed = BLOCK_CATALOG.sampler_single_pass.defaultParams.seed;
  const defaultHatSeed = BLOCK_CATALOG.hat_workflow_entry.defaultParams.seed;

  if (
    typeof hatSeed === 'number' &&
    Number.isFinite(hatSeed) &&
    hatSeed !== defaultHatSeed &&
    samplerSeed === defaultSamplerSeed
  ) {
    return normalizeDeterministicSeed(hatSeed, DEFAULT_FALLBACK_SEED);
  }

  if (typeof samplerSeed === 'number' && Number.isFinite(samplerSeed)) {
    return normalizeDeterministicSeed(samplerSeed, DEFAULT_FALLBACK_SEED);
  }

  if (typeof hatSeed === 'number' && Number.isFinite(hatSeed)) {
    return normalizeDeterministicSeed(hatSeed, DEFAULT_FALLBACK_SEED);
  }

  return DEFAULT_FALLBACK_SEED;
}

function orderActiveLoraBlocks(loraBlocks: readonly ScratchBlockNode[]): ScratchBlockNode[] {
  const nonEmpty = loraBlocks.filter(
    (b) => typeof b.params.loraName === 'string' && b.params.loraName.trim().length > 0,
  );
  if (nonEmpty.length <= 1) return nonEmpty;

  const byId = new Map(nonEmpty.map((b) => [b.id, b] as const));
  const visited = new Set<string>();
  const ordered: ScratchBlockNode[] = [];

  const visit = (block: ScratchBlockNode): void => {
    if (visited.has(block.id)) return;
    visited.add(block.id);
    const parentLoraId = block.inputs.lora_in;
    if (parentLoraId) {
      const parentLora = byId.get(parentLoraId);
      if (parentLora) {
        visit(parentLora);
      }
    }
    ordered.push(block);
  };

  for (const block of nonEmpty) {
    visit(block);
  }
  return ordered;
}

function orderUpscaleBlocks(
  upscaleBlocks: readonly ScratchBlockNode[],
  outputBlock: ScratchBlockNode,
): ScratchBlockNode[] {
  if (upscaleBlocks.length <= 1) return [...upscaleBlocks];

  const byId = new Map(upscaleBlocks.map((b) => [b.id, b] as const));
  const orderedFromOutput: ScratchBlockNode[] = [];
  const visited = new Set<string>();

  let cursorId = outputBlock.inputs.image_in;
  while (cursorId && byId.has(cursorId) && !visited.has(cursorId)) {
    visited.add(cursorId);
    const up = byId.get(cursorId)!;
    orderedFromOutput.unshift(up);
    cursorId = up.inputs.image_in;
  }

  if (orderedFromOutput.length > 0) {
    return orderedFromOutput;
  }
  return [...upscaleBlocks];
}

function alignDimensionTo8(value: number, fallback: number): number {
  const safe = Number.isFinite(value) && value >= 64 ? value : fallback;
  return Math.max(64, Math.min(4096, Math.round(safe / 8) * 8));
}

function sanitizeFilenamePrefix(raw: unknown): string {
  if (typeof raw !== 'string') return 'ComfyScratch';
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned.length > 0 ? cleaned : 'ComfyScratch';
}

function buildCompileSummaryZh(
  ok: boolean,
  arch: ModelArch,
  tier: HardwareTierId,
  seed: number,
  diagnostics: readonly CompileDiagnostic[],
  nodeCount = 0,
): string {
  const tierLabel = HARDWARE_TIER_PRESETS[tier].labelZh;
  const archLabel = ARCH_LABEL_ZH_MAP[arch];
  const blockCount = diagnostics.filter((d) => d.severity === 'BLOCK').length;
  const warnCount = diagnostics.filter((d) => d.severity === 'WARN').length;

  if (!ok) {
    return `静态编译已拦截（${blockCount} 项红线阻断${warnCount > 0 ? `，${warnCount} 项告警` : ''}）· ${archLabel} · ${tierLabel}`;
  }

  return `编译通过（${nodeCount} 个 ComfyUI 节点${warnCount > 0 ? `，含 ${warnCount} 项性能告警` : '，零红线阻断'}）· ${archLabel} · ${tierLabel} · Seed ${seed} · VAE 512/64 🔒`;
}

/**
 * Deterministically compiles a `ScratchWorkspaceAst` into a ComfyUI API prompt graph
 * (`ComfyPromptGraph`) with dual-stage RX 9070 XT 16G static guardrail enforcement:
 * 1. Expands `macro_quick_preset` blocks deterministically
 * 2. Runs AST pre-check (`validateAstGuardrails`)
 * 3. Synthesizes architecture-specific (`krea2` vs `illustrious`) ComfyUI node graph
 * 4. Runs zero-trust `comfyPrompt` post-check (`validateComfyPromptGuardrails`)
 */
export function compileWorkspaceAst(
  ast: ScratchWorkspaceAst,
  options?: CompileWorkspaceOptions,
): CompileOutput {
  const expandedAst = expandWorkspaceMacros(ast);
  const preCheck = validateAstGuardrails(expandedAst, options);
  const { topology } = preCheck;
  const seed = resolveWorkflowSeed(topology, options);

  if (preCheck.hasBlockError || topology.arch === 'universal') {
    return {
      ok: false,
      arch: topology.arch,
      tier: topology.tier,
      seed,
      diagnostics: preCheck.diagnostics,
      summaryZh: buildCompileSummaryZh(
        false,
        topology.arch,
        topology.tier,
        seed,
        preCheck.diagnostics,
      ),
    };
  }

  const concreteArch: Exclude<ModelArch, 'universal'> = topology.arch;
  const tierDefaults = resolveArchSamplingDefaults(concreteArch, topology.tier);

  const promptGraph: ComfyPromptGraph = {};
  let nextNodeIndex = 1;
  const emitNode = (classType: string, inputs: Record<string, unknown>): string => {
    const nodeId = String(nextNodeIndex);
    nextNodeIndex += 1;
    const spec: ComfyNodeSpec = {
      class_type: classType,
      inputs,
    };
    promptGraph[nodeId] = spec;
    return nodeId;
  };

  // 1. Base Model + CLIP + Emerald Unified VAE Loader
  const modelBlock = topology.modelLoaders[0]!;
  let modelRef: NodeLinkRef;
  let clipRef: NodeLinkRef;
  let vaeRef: NodeLinkRef;

  if (concreteArch === 'krea2') {
    const unetName =
      typeof modelBlock.params.unetName === 'string' && modelBlock.params.unetName.trim().length > 0
        ? modelBlock.params.unetName.trim()
        : String(BLOCK_CATALOG.model_krea2_loader.defaultParams.unetName);
    const rawWeightDtype =
      typeof modelBlock.params.weightDtype === 'string' && modelBlock.params.weightDtype.trim().length > 0
        ? modelBlock.params.weightDtype.trim()
        : String(BLOCK_CATALOG.model_krea2_loader.defaultParams.weightDtype);
    const lowerUnet = unetName.toLowerCase();
    const weightDtype =
      lowerUnet.includes('nvfp4') || lowerUnet.includes('int8') || lowerUnet.includes('mxfp8')
        ? 'default'
        : rawWeightDtype;
    const clipName =
      typeof modelBlock.params.clipName === 'string' && modelBlock.params.clipName.trim().length > 0
        ? modelBlock.params.clipName.trim()
        : String(BLOCK_CATALOG.model_krea2_loader.defaultParams.clipName);
    const clipType =
      typeof modelBlock.params.clipType === 'string' && modelBlock.params.clipType.trim().length > 0
        ? modelBlock.params.clipType.trim()
        : String(BLOCK_CATALOG.model_krea2_loader.defaultParams.clipType);
    const vaeName =
      typeof modelBlock.params.vaeName === 'string' && modelBlock.params.vaeName.trim().length > 0
        ? modelBlock.params.vaeName.trim()
        : String(BLOCK_CATALOG.model_krea2_loader.defaultParams.vaeName);

    const unetNodeId = emitNode('UNETLoader', {
      unet_name: unetName,
      weight_dtype: weightDtype,
    });
    const clipNodeId = emitNode('CLIPLoader', {
      clip_name: clipName,
      type: clipType,
    });
    const vaeNodeId = emitNode('VAELoader', {
      vae_name: vaeName,
    });

    modelRef = [unetNodeId, 0];
    clipRef = [clipNodeId, 0];
    vaeRef = [vaeNodeId, 0];
  } else {
    const ckptName =
      typeof modelBlock.params.ckptName === 'string' && modelBlock.params.ckptName.trim().length > 0
        ? modelBlock.params.ckptName.trim()
        : String(BLOCK_CATALOG.model_illustrious_loader.defaultParams.ckptName);
    const externalVaeName =
      typeof modelBlock.params.externalVaeName === 'string'
        ? modelBlock.params.externalVaeName.trim()
        : '';

    const ckptNodeId = emitNode('CheckpointLoaderSimple', {
      ckpt_name: ckptName,
    });

    modelRef = [ckptNodeId, 0];
    clipRef = [ckptNodeId, 1];

    if (externalVaeName.length > 0) {
      const extVaeNodeId = emitNode('VAELoader', {
        vae_name: externalVaeName,
      });
      vaeRef = [extVaeNodeId, 0];
    } else {
      vaeRef = [ckptNodeId, 2];
    }
  }

  // 2. LoRA Modifier Chain (only active LoRAs with non-empty .safetensors filename)
  const orderedLoras = orderActiveLoraBlocks(topology.loraBlocks);
  const activeTriggerWords: string[] = [];

  for (const loraBlock of orderedLoras) {
    const pinnedOverride = options?.pinnedLoraPaths?.[loraBlock.id]?.trim();
    const loraName =
      pinnedOverride && pinnedOverride.length > 0
        ? pinnedOverride
        : String(loraBlock.params.loraName).trim();
    const strengthModel =
      typeof loraBlock.params.strengthModel === 'number' && Number.isFinite(loraBlock.params.strengthModel)
        ? loraBlock.params.strengthModel
        : 0.75;
    const strengthClip =
      typeof loraBlock.params.strengthClip === 'number' && Number.isFinite(loraBlock.params.strengthClip)
        ? loraBlock.params.strengthClip
        : 0.75;

    const loraNodeId = emitNode('LoraLoader', {
      model: [...modelRef],
      clip: [...clipRef],
      lora_name: loraName,
      strength_model: strengthModel,
      strength_clip: strengthClip,
    });
    modelRef = [loraNodeId, 0];
    clipRef = [loraNodeId, 1];

    if (loraBlock.params.autoInjectTriggers !== false && Array.isArray(loraBlock.params.triggerWords)) {
      for (const word of loraBlock.params.triggerWords) {
        if (typeof word === 'string' && word.trim().length > 0) {
          activeTriggerWords.push(word.trim());
        }
      }
    }
  }

  // 3. Conditioning (Krea 2 natural narrative + ConditioningZeroOut vs Illustrious Danbooru tags)
  const primarySampler = topology.singleSamplers[0]!;
  const boundPositiveBlock =
    (primarySampler.inputs.positive_in ? expandedAst.blocks[primarySampler.inputs.positive_in] : undefined) ??
    topology.positivePrompts[0]!;
  const boundNegativeBlock =
    (primarySampler.inputs.negative_in ? expandedAst.blocks[primarySampler.inputs.negative_in] : undefined) ??
    topology.negativePrompts[0];

  const positiveText = formatPositivePrompt(concreteArch, boundPositiveBlock, activeTriggerWords);
  const posNodeId = emitNode('CLIPTextEncode', {
    text: positiveText,
    clip: [...clipRef],
  });
  const positiveCondRef: NodeLinkRef = [posNodeId, 0];

  const primaryCfg =
    concreteArch === 'krea2'
      ? primarySampler.params.cfgExpertUnlocked === true &&
        typeof primarySampler.params.cfg === 'number' &&
        Number.isFinite(primarySampler.params.cfg)
        ? primarySampler.params.cfg
        : KREA2_LOCKED_CFG
      : typeof primarySampler.params.cfg === 'number' && Number.isFinite(primarySampler.params.cfg)
        ? primarySampler.params.cfg
        : tierDefaults.cfg;

  const secondExpertSampler = topology.expertSecondSamplers[0];
  const anyKrea2UnlockedCfgAboveOne =
    concreteArch === 'krea2' &&
    (primaryCfg > KREA2_LOCKED_CFG + 1e-6 ||
      (secondExpertSampler?.params.cfgExpertUnlocked === true &&
        typeof secondExpertSampler.params.cfg === 'number' &&
        secondExpertSampler.params.cfg > KREA2_LOCKED_CFG + 1e-6));

  let negativeCondRef: NodeLinkRef;
  if (concreteArch === 'krea2' && !anyKrea2UnlockedCfgAboveOne) {
    const zeroOutNodeId = emitNode('ConditioningZeroOut', {
      conditioning: [...positiveCondRef],
    });
    negativeCondRef = [zeroOutNodeId, 0];
  } else {
    const negativeText = formatNegativePrompt(concreteArch, boundNegativeBlock);
    const negNodeId = emitNode('CLIPTextEncode', {
      text: negativeText,
      clip: [...clipRef],
    });
    negativeCondRef = [negNodeId, 0];
  }

  // 4. Latent Source (EmptyLatentImage or Inpaint LoadImage + VAEEncodeForInpaint)
  let initialLatentRef: NodeLinkRef;
  const activeInpaintBlock = topology.inpaintBlocks[0];
  if (activeInpaintBlock) {
    const measuredInfo = options?.measuredMasks?.[activeInpaintBlock.id];
    const rawImagePath =
      typeof activeInpaintBlock.params.imagePath === 'string' &&
      activeInpaintBlock.params.imagePath.trim().length > 0
        ? activeInpaintBlock.params.imagePath.trim()
        : 'inpaint_reference.png';
    const rawMaskPath =
      typeof activeInpaintBlock.params.maskPath === 'string'
        ? activeInpaintBlock.params.maskPath.trim()
        : '';

    const hydratedFrozenMask =
      typeof activeInpaintBlock.params.maskFrozenPath === 'string' &&
      activeInpaintBlock.params.maskFrozenPath.trim().length > 0 &&
      activeInpaintBlock.params.maskMeasuredSource === (rawMaskPath || rawImagePath)
        ? activeInpaintBlock.params.maskFrozenPath.trim()
        : '';
    const hydratedFrozenImage =
      typeof activeInpaintBlock.params.imageFrozenPath === 'string' &&
      activeInpaintBlock.params.imageFrozenPath.trim().length > 0
        ? activeInpaintBlock.params.imageFrozenPath.trim()
        : '';

    // R1-07: Bind compiled LoadImage / LoadImageMask nodes strictly to write-isolated `_frozen_masks/<sha256>`
    // snapshots; when `requireHostMaskMeasurement === true`, NEVER fall back to mutable `rawImagePath`!
    const effectiveFrozenMaskPath = measuredInfo?.frozenRelPath || hydratedFrozenMask;
    const effectiveFrozenImagePath = measuredInfo?.frozenImageRelPath || hydratedFrozenImage;
    const strictFrozen = options?.requireHostMaskMeasurement === true;
    const sameMaskAndImage = rawMaskPath.length > 0 && rawMaskPath === rawImagePath;

    const compiledImagePath =
      rawMaskPath.length > 0
        ? sameMaskAndImage
          ? effectiveFrozenMaskPath || (strictFrozen ? '' : rawImagePath)
          : effectiveFrozenImagePath || (strictFrozen ? '' : rawImagePath)
        : effectiveFrozenMaskPath || (strictFrozen ? '' : rawImagePath);
    const compiledMaskPath =
      rawMaskPath.length > 0
        ? effectiveFrozenMaskPath || (strictFrozen ? '' : rawMaskPath)
        : '';

    const loadImgId = emitNode('LoadImage', {
      image: compiledImagePath,
    });

    let maskRef: NodeLinkRef = [loadImgId, 1];
    if (compiledMaskPath.length > 0) {
      const loadMaskId = emitNode('LoadImageMask', {
        image: compiledMaskPath,
        channel: 'alpha',
      });
      maskRef = [loadMaskId, 0];
    }

    const inpaintEncodeId = emitNode('VAEEncodeForInpaint', {
      pixels: [loadImgId, 0],
      vae: [...vaeRef],
      mask: [...maskRef],
      grow_mask_by: 6,
    });
    initialLatentRef = [inpaintEncodeId, 0];
  } else {
    const latentBlock =
      (primarySampler.inputs.latent_in ? expandedAst.blocks[primarySampler.inputs.latent_in] : undefined) ??
      topology.latentBlocks[0]!;
    const followTier = latentBlock.params.followHardwareTier !== false;
    const width = followTier
      ? tierDefaults.width
      : alignDimensionTo8(Number(latentBlock.params.width ?? tierDefaults.width), tierDefaults.width);
    const height = followTier
      ? tierDefaults.height
      : alignDimensionTo8(Number(latentBlock.params.height ?? tierDefaults.height), tierDefaults.height);
    const batchSize = Math.max(
      1,
      Math.min(4, Math.trunc(Number(latentBlock.params.batchSize ?? 1) || 1)),
    );

    const latentNodeId = emitNode('EmptyLatentImage', {
      width,
      height,
      batch_size: batchSize,
    });
    initialLatentRef = [latentNodeId, 0];
  }

  // 5. Primary Single-Pass KSampler (+ optional High-Tier Expert Second-Pass KSampler)
  const primarySteps = Math.max(
    1,
    Math.min(100, Math.trunc(Number(primarySampler.params.steps ?? tierDefaults.steps))),
  );
  const primarySamplerName =
    typeof primarySampler.params.samplerName === 'string' &&
    primarySampler.params.samplerName.trim().length > 0
      ? primarySampler.params.samplerName.trim()
      : tierDefaults.samplerName;
  const primaryScheduler =
    typeof primarySampler.params.scheduler === 'string' &&
    primarySampler.params.scheduler.trim().length > 0
      ? primarySampler.params.scheduler.trim()
      : tierDefaults.scheduler;
  const primaryDenoise =
    typeof primarySampler.params.denoise === 'number' && Number.isFinite(primarySampler.params.denoise)
      ? Math.max(0, Math.min(1, primarySampler.params.denoise))
      : 1.0;

  const sampler1NodeId = emitNode('KSampler', {
    model: [...modelRef],
    seed,
    steps: primarySteps,
    cfg: primaryCfg,
    sampler_name: primarySamplerName,
    scheduler: primaryScheduler,
    positive: [...positiveCondRef],
    negative: [...negativeCondRef],
    latent_image: [...initialLatentRef],
    denoise: primaryDenoise,
  });

  let sampledLatentRef: NodeLinkRef = [sampler1NodeId, 0];

  if (secondExpertSampler) {
    const secondSteps = Math.max(
      1,
      Math.min(100, Math.trunc(Number(secondExpertSampler.params.steps ?? 8))),
    );
    const secondCfg =
      concreteArch === 'krea2'
        ? secondExpertSampler.params.cfgExpertUnlocked === true &&
          typeof secondExpertSampler.params.cfg === 'number' &&
          Number.isFinite(secondExpertSampler.params.cfg)
          ? secondExpertSampler.params.cfg
          : KREA2_LOCKED_CFG
        : typeof secondExpertSampler.params.cfg === 'number' &&
            Number.isFinite(secondExpertSampler.params.cfg)
          ? secondExpertSampler.params.cfg
          : primaryCfg;
    const secondSamplerName =
      typeof secondExpertSampler.params.samplerName === 'string' &&
      secondExpertSampler.params.samplerName.trim().length > 0
        ? secondExpertSampler.params.samplerName.trim()
        : primarySamplerName;
    const secondScheduler =
      typeof secondExpertSampler.params.scheduler === 'string' &&
      secondExpertSampler.params.scheduler.trim().length > 0
        ? secondExpertSampler.params.scheduler.trim()
        : primaryScheduler;
    const secondDenoise =
      typeof secondExpertSampler.params.denoise === 'number' &&
      Number.isFinite(secondExpertSampler.params.denoise)
        ? Math.max(0.01, Math.min(1, secondExpertSampler.params.denoise))
        : 0.42;
    const secondSeed =
      typeof secondExpertSampler.params.seed === 'number' &&
      Number.isFinite(secondExpertSampler.params.seed)
        ? normalizeDeterministicSeed(secondExpertSampler.params.seed, seed)
        : seed;

    const sampler2NodeId = emitNode('KSampler', {
      model: [...modelRef],
      seed: secondSeed,
      steps: secondSteps,
      cfg: secondCfg,
      sampler_name: secondSamplerName,
      scheduler: secondScheduler,
      positive: [...positiveCondRef],
      negative: [...negativeCondRef],
      latent_image: [...sampledLatentRef],
      denoise: secondDenoise,
    });
    sampledLatentRef = [sampler2NodeId, 0];
  }

  // 6. Emerald Unified VAEDecodeTiled (Hard-Locked tile_size=512, overlap=64)
  const vaeDecodeNodeId = emitNode('VAEDecodeTiled', {
    samples: [...sampledLatentRef],
    vae: [...vaeRef],
    tile_size: RX9070XT_LOCKED_VAE_TILE_SIZE,
    overlap: RX9070XT_LOCKED_VAE_OVERLAP,
    temporal_size: RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
    temporal_overlap: RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
  });
  let currentImageRef: NodeLinkRef = [vaeDecodeNodeId, 0];

  // 7. Optional Pure-Pixel Upscale (ImageScaleBy or UpscaleModelLoader + ImageUpscaleWithModel, ZERO KSampler)
  const outputBlock = topology.outputBlocks[0]!;
  const orderedUpscales = orderUpscaleBlocks(topology.upscaleBlocks, outputBlock);
  for (const upBlock of orderedUpscales) {
    const mode = upBlock.params.mode ?? 'scale_by';
    if (mode === 'upscale_model') {
      const modelName =
        typeof upBlock.params.upscaleModelName === 'string' &&
        upBlock.params.upscaleModelName.trim().length > 0
          ? upBlock.params.upscaleModelName.trim()
          : concreteArch === 'illustrious'
            ? '4x-AnimeSharp.safetensors'
            : '4x-UltraSharp.safetensors';

      const upLoaderId = emitNode('UpscaleModelLoader', {
        model_name: modelName,
      });
      const upApplyId = emitNode('ImageUpscaleWithModel', {
        upscale_model: [upLoaderId, 0],
        image: [...currentImageRef],
      });
      currentImageRef = [upApplyId, 0];
    } else {
      const upscaleMethod =
        typeof upBlock.params.upscaleMethod === 'string' &&
        upBlock.params.upscaleMethod.trim().length > 0
          ? upBlock.params.upscaleMethod.trim()
          : 'lanczos';
      const scaleBy =
        typeof upBlock.params.scaleBy === 'number' &&
        Number.isFinite(upBlock.params.scaleBy) &&
        upBlock.params.scaleBy > 0
          ? upBlock.params.scaleBy
          : 1.5;

      const scaleNodeId = emitNode('ImageScaleBy', {
        image: [...currentImageRef],
        upscale_method: upscaleMethod,
        scale_by: scaleBy,
      });
      currentImageRef = [scaleNodeId, 0];
    }
  }

  // 8. SaveImage Stage Output
  emitNode('SaveImage', {
    images: [...currentImageRef],
    filename_prefix: sanitizeFilenamePrefix(outputBlock.params.filenamePrefix),
  });

  // 9. Stage 2 Post-Check over the synthesized ComfyPromptGraph
  const firstInpaint = topology.inpaintBlocks[0];
  const firstInpaintMetrics = firstInpaint
    ? resolveEffectiveInpaintMaskMetrics(firstInpaint, options)
    : null;
  const postDiagnostics = validateComfyPromptGuardrails(promptGraph, {
    arch: concreteArch,
    tier: topology.tier,
    allowExpertSecondSampler:
      topology.tier === 'high_1080p' && topology.expertSecondSamplers.length === 1,
    cfgExpertUnlocked:
      primarySampler.params.cfgExpertUnlocked === true ||
      secondExpertSampler?.params.cfgExpertUnlocked === true,
    hasInpaintMask: Boolean(firstInpaint),
    ...(firstInpaintMetrics
      ? {
          maskAreaKnown: firstInpaintMetrics.maskAreaKnown,
          ...(typeof firstInpaintMetrics.maskAreaRatio === 'number'
            ? { maskAreaRatio: firstInpaintMetrics.maskAreaRatio }
            : {}),
        }
      : {}),
  });

  // Merge AST diagnostics with any new post-check diagnostics (avoiding duplicate rule codes when blockId differs between AST block id and Comfy node id)
  const astRuleCodes = new Set(preCheck.diagnostics.map((d) => `${d.code}::${d.severity}`));
  const additionalPostDiags = postDiagnostics.filter(
    (d) => d.severity === 'BLOCK' || !astRuleCodes.has(`${d.code}::${d.severity}`),
  );
  const mergedDiagnostics = deduplicateDiagnostics([
    ...preCheck.diagnostics,
    ...additionalPostDiags,
  ]);
  const hasAnyBlock = mergedDiagnostics.some((d) => d.severity === 'BLOCK');

  if (hasAnyBlock) {
    return {
      ok: false,
      arch: concreteArch,
      tier: topology.tier,
      seed,
      diagnostics: mergedDiagnostics,
      summaryZh: buildCompileSummaryZh(
        false,
        concreteArch,
        topology.tier,
        seed,
        mergedDiagnostics,
      ),
    };
  }

  return {
    ok: true,
    arch: concreteArch,
    tier: topology.tier,
    seed,
    diagnostics: mergedDiagnostics,
    comfyPrompt: promptGraph,
    summaryZh: buildCompileSummaryZh(
      true,
      concreteArch,
      topology.tier,
      seed,
      mergedDiagnostics,
      Object.keys(promptGraph).length,
    ),
  };
}
