import { usesVPrediction } from '../shared/creative-nodes.js';
import { expandCustomMacroGroups } from './macro-expander.js';
import { controlWeight } from './creative-guards.js';
import { applyCreativeBlocks } from './creative.js';
import { emitWan } from './motion.js';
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
  type MeasuredInputImageInfo,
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
  readonly vramGb?: number;
  readonly backend?: 'cuda'|'rocm'|'unknown';
  /** Explicit seed override (e.g. Watchdog new-seed retry or explicit run seed); keeps compilation pure. */
  readonly seedOverride?: number;
  /** Host-measured PNG mask ratios & SHA-256 fingerprints keyed by inpaint block.id (R1-07). */
  readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
  /** Host-verified immutable input image snapshots for Img2Img & ControlNet blocks (R1-07). */
  readonly measuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
  /** When true, unmeasured AST mask/image claims are treated as unfrozen (R1-07). */
  readonly requireHostMaskMeasurement?: boolean;
  /** R1-17 P1: Content-addressed immutable LoRA relative paths keyed by `lora_stack_item` block.id. */
  readonly pinnedLoraPaths?: Readonly<Record<string, string>>;
  /** Enabled custom node pack IDs available on the active backend. */
  readonly installedCustomNodeIds?: readonly string[];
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

  return `编译通过（${nodeCount} 个 ComfyUI 节点${warnCount > 0 ? `，含 ${warnCount} 项性能告警` : '，零红线阻断'}）· ${archLabel} · ${tierLabel} · Seed ${seed} · VAE 512/64 锁定`;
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
  return compileWithOutputDisposition(ast, options, 'save');
}

/** Host-only, direct import in the trusted sketch slot. Never selected by an AST or API option. */
export function compileLiveSketchPreviewOnHost(
  ast: ScratchWorkspaceAst,
  options?: CompileWorkspaceOptions,
): CompileOutput {
  return compileWithOutputDisposition(ast, options, 'preview');
}

function compileWithOutputDisposition(
  ast: ScratchWorkspaceAst,
  options: CompileWorkspaceOptions | undefined,
  disposition: 'save' | 'preview',
): CompileOutput {
  const custom = expandCustomMacroGroups(ast);
  const expandedAst = expandWorkspaceMacros(custom.workspace);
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
  const nodeToBlockId: Record<string, string> = {};
  const blockToNodeTypes: Record<string, string[]> = Object.create(null);
  const emitNode = (classType: string, inputs: Record<string, unknown>, owner: ScratchBlockNode): string => {
    const nodeId = String(nextNodeIndex);
    nextNodeIndex += 1;
    const spec: ComfyNodeSpec = {
      class_type: classType,
      inputs,
    };
    const ownerId = custom.expandedBlockOwnerMap[owner.id] ?? owner.id;
    nodeToBlockId[nodeId] = ownerId;
    (blockToNodeTypes[ownerId] ??= []).push(classType);
    promptGraph[nodeId] = spec;
    return nodeId;
  };

  const emitFor = (block: ScratchBlockNode | undefined) =>
    (type: string, inputs: Record<string, unknown>) => emitNode(type, inputs, block ?? topology.rootHat!);

  const motion = topology.activeBlocks.find(b => b.kind === 'video_motion_i2v' && b.params.engineMode === 'wan_i2v');
  if (motion) {
    if (disposition === 'preview') {
      const diagnostics: CompileDiagnostic[] = [...preCheck.diagnostics, {
        code: 'E_SLOT_TYPE_MISMATCH',
        severity: 'BLOCK',
        blockId: motion.id,
        messageZh: '草图预览只允许临时静态图像，不能提交视频输出。',
        remediationZh: '请切换到本地静态图像工作流，再预览草图。',
      }];
      return { ok: false, arch: concreteArch, tier: topology.tier, seed, diagnostics,
        summaryZh: buildCompileSummaryZh(false, concreteArch, topology.tier, seed, diagnostics) };
    }
    emitWan(topology, motion, seed, sanitizeFilenamePrefix(topology.outputBlocks[0]?.params.filenamePrefix), emitFor(motion), options);
    const diagnostics = deduplicateDiagnostics([...preCheck.diagnostics, ...validateComfyPromptGuardrails(
      promptGraph, { ...options, tier: topology.tier, arch: concreteArch })]);
    const ok = !diagnostics.some(d => d.severity === 'BLOCK');
    return { ok, arch: concreteArch, tier: topology.tier, seed, diagnostics,
      ...(ok && { comfyPrompt: promptGraph, nodeToBlockId, blockToNodeTypes }),
      summaryZh: buildCompileSummaryZh(ok, concreteArch, topology.tier, seed, diagnostics, nextNodeIndex - 1) };
  }

  // 1. Base Model + CLIP + Emerald Unified VAE Loader
  const modelBlock = topology.modelLoaders[0]!;
  let modelRef: NodeLinkRef;
  let clipRef: NodeLinkRef;
  let vaeRef: NodeLinkRef;

  if (concreteArch === 'flux') {
    const p = { ...BLOCK_CATALOG.model_flux_loader.defaultParams, ...modelBlock.params };
    const gguf = /\.gguf$/i.test(String(p.unetName));
    modelRef = [emitFor(modelBlock)(gguf ? 'UnetLoaderGGUF' : 'UNETLoader', {
      unet_name: p.unetName, ...(!gguf && { weight_dtype: p.weightDtype }),
    }), 0];
    const dualGguf = [p.clipName1, p.clipName2].some(v => /\.gguf$/i.test(String(v)));
    clipRef = [emitFor(modelBlock)(dualGguf ? 'DualCLIPLoaderGGUF' : 'DualCLIPLoader', {
      clip_name1: p.clipName1, clip_name2: p.clipName2, type: 'flux',
    }), 0];
    vaeRef = [emitFor(modelBlock)('VAELoader', { vae_name: p.vaeName }), 0];
  } else if (concreteArch === 'krea2') {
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

    const unetNodeId = lowerUnet.endsWith('.gguf')
      ? emitFor(modelBlock)('UnetLoaderGGUF', {
          unet_name: unetName,
        })
      : emitFor(modelBlock)('UNETLoader', {
          unet_name: unetName,
          weight_dtype: weightDtype,
        });
    const clipNodeId = clipName.toLowerCase().endsWith('.gguf')
      ? emitFor(modelBlock)('CLIPLoaderGGUF', {
          clip_name: clipName,
          type: clipType,
        })
      : emitFor(modelBlock)('CLIPLoader', {
          clip_name: clipName,
          type: clipType,
        });
    const vaeNodeId = emitFor(modelBlock)('VAELoader', {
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

    const ckptNodeId = emitFor(modelBlock)('CheckpointLoaderSimple', {
      ckpt_name: ckptName,
    });

    modelRef = [ckptNodeId, 0];
    if (usesVPrediction(modelBlock.params)) {
      modelRef = [emitFor(modelBlock)('ModelSamplingDiscrete', {
        model: modelRef, sampling: 'v_prediction', zsnr: true,
      }), 0];
    }
    if (
      typeof modelBlock.params.flowShift === 'number' &&
      Number.isFinite(modelBlock.params.flowShift) &&
      modelBlock.params.flowShift > 0
    ) {
      modelRef = [emitFor(modelBlock)('ModelSamplingAuraFlow', {
        model: modelRef,
        shift: modelBlock.params.flowShift,
      }), 0];
    }
    clipRef = [ckptNodeId, 1];

    if (externalVaeName.length > 0) {
      const extVaeNodeId = emitFor(modelBlock)('VAELoader', {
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

    const loraNodeId = emitFor(loraBlock)('LoraLoader', {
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
  const upstreamPositiveCandidate = primarySampler.inputs.positive_in
    ? expandedAst.blocks[primarySampler.inputs.positive_in]
    : undefined;
  const boundPositiveBlock =
    upstreamPositiveCandidate?.kind === 'prompt_positive'
      ? upstreamPositiveCandidate
      : upstreamPositiveCandidate?.kind === 'controlnet_guidance' &&
          upstreamPositiveCandidate.inputs.positive_in &&
          expandedAst.blocks[upstreamPositiveCandidate.inputs.positive_in]?.kind === 'prompt_positive'
        ? expandedAst.blocks[upstreamPositiveCandidate.inputs.positive_in]!
        : topology.positivePrompts[0]!;
  const boundNegativeBlock =
    (primarySampler.inputs.negative_in ? expandedAst.blocks[primarySampler.inputs.negative_in] : undefined) ??
    topology.negativePrompts[0];

  // Resolve target canvas resolution (shared across EmptyLatentImage, Img2Img scaling & Face Detailer focus box)
  const canvasLatentBlock = topology.latentBlocks[0];
  const followTierCanvas = canvasLatentBlock ? canvasLatentBlock.params.followHardwareTier !== false : true;
  const canvasWidth = followTierCanvas
    ? tierDefaults.width
    : alignDimensionTo8(
        Number(canvasLatentBlock?.params.width ?? tierDefaults.width),
        tierDefaults.width,
      );
  const canvasHeight = followTierCanvas
    ? tierDefaults.height
    : alignDimensionTo8(
        Number(canvasLatentBlock?.params.height ?? tierDefaults.height),
        tierDefaults.height,
      );

  for (const b of topology.activeBlocks) {
    if (b.kind === 'reference_character_lock') activeTriggerWords.push(...String(b.params.identityTags ?? '').split(/[,，\n]/));
  }
  const edit = topology.activeBlocks.find(b => b.kind === 'image_instruction_edit');
  let positiveText = formatPositivePrompt(concreteArch, edit
    ? { ...boundPositiveBlock, params: { text: String(edit.params.instructionText ?? '') } }
    : boundPositiveBlock, activeTriggerWords);
  if (topology.activeBlocks.some(b => b.kind === 'image_output_stage' && b.params.guidedCleanBackdrop === true)) {
    const guide = concreteArch === 'illustrious'
      ? 'simple background, solid flat neutral gray background, crisp silhouette'
      : 'isolated full subject on a uniform flat neutral studio backdrop, crisp silhouette edges';
    const avoid = positiveText.search(/\bAvoid:/i);
    positiveText = avoid < 0 ? [positiveText, guide].filter(Boolean).join(', ')
      : positiveText.slice(0, avoid) + guide + '. ' + positiveText.slice(avoid);
  }
  // Keep pooled metadata from the first chunk. Concatenation happens before
  // regional, reference, and ControlNet conditioning, never after the sampler.
  const encodeText = (owner: ScratchBlockNode, text: string): NodeLinkRef => {
    const emit = emitFor(owner);
    const first: NodeLinkRef = [emit('CLIPTextEncode', { text, clip: [...clipRef] }), 0];
    const extra = owner.params.text2;
    if (concreteArch !== 'illustrious' || typeof extra !== 'string' || !extra.trim()) return first;
    const second = emit('CLIPTextEncode', { text: extra.trim(), clip: [...clipRef] });
    return [emit('ConditioningConcat', { conditioning_to: first, conditioning_from: [second, 0] }), 0];
  };
  let positiveCondRef = encodeText(edit ?? boundPositiveBlock, positiveText);

  const creative = applyCreativeBlocks(topology.activeBlocks, concreteArch, modelBlock, canvasWidth,
    canvasHeight, clipRef, vaeRef, modelRef, positiveCondRef, positiveText, options, emitNode);
  modelRef = creative.model;
  positiveCondRef = creative.conditioning;

  const primaryCfg = edit && concreteArch === 'krea2' ? 1 :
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
  if ((concreteArch === 'krea2' && !anyKrea2UnlockedCfgAboveOne) || (concreteArch === 'flux' && primaryCfg === 1)) {
    const zeroOutNodeId = emitFor(boundNegativeBlock ?? primarySampler)('ConditioningZeroOut', {
      conditioning: [...positiveCondRef],
    });
    negativeCondRef = [zeroOutNodeId, 0];
  } else {
    const negativeText = formatNegativePrompt(concreteArch, boundNegativeBlock);
    negativeCondRef = encodeText(boundNegativeBlock ?? primarySampler, negativeText);
  }

  // 3.5 Optional ControlNet Structure Guidance Chain
  const strictFrozenInputs = options?.requireHostMaskMeasurement === true;
  for (const cnBlock of topology.controlNetBlocks) {
    const rawCnImg =
      typeof cnBlock.params.imagePath === 'string' && cnBlock.params.imagePath.trim().length > 0
        ? cnBlock.params.imagePath.trim()
        : 'controlnet_reference.png';
    const measuredCnImg = options?.measuredInputImages?.[cnBlock.id];
    const hydratedCnFrozen =
      typeof cnBlock.params.imageFrozenPath === 'string' &&
      cnBlock.params.imageFrozenPath.trim().length > 0 &&
      cnBlock.params.imageMeasuredSource === rawCnImg
        ? cnBlock.params.imageFrozenPath.trim()
        : '';
    const compiledCnImagePath =
      measuredCnImg?.frozenRelPath || hydratedCnFrozen || (strictFrozenInputs ? '' : rawCnImg);

    const cnLoadId = emitFor(cnBlock)('LoadImage', {
      image: compiledCnImagePath,
    });
    let cnImageRef: NodeLinkRef = [cnLoadId, 0];

    const preprocessor = String(cnBlock.params.preprocessor ?? 'canny_native');
    const auxRes = Math.max(
      256,
      Math.min(2048, Math.round(Number(cnBlock.params.auxResolution ?? 1024) / 64) * 64),
    );
    if (preprocessor === 'canny_native') {
      const lowThresh = Math.max(
        0.01,
        Math.min(0.98, Number(cnBlock.params.cannyLowThreshold ?? 0.35)),
      );
      const highThresh = Math.max(
        lowThresh + 0.01,
        Math.min(0.99, Number(cnBlock.params.cannyHighThreshold ?? 0.75)),
      );
      const cannyId = emitFor(cnBlock)('Canny', {
        image: [...cnImageRef],
        low_threshold: lowThresh,
        high_threshold: highThresh,
      });
      cnImageRef = [cannyId, 0];
    } else if (preprocessor === 'openpose_dw') {
      const dwId = emitFor(cnBlock)('DWPreprocessor', {
        image: [...cnImageRef],
        detect_hand: 'enable',
        detect_body: 'enable',
        detect_face: 'enable',
        resolution: auxRes,
      });
      cnImageRef = [dwId, 0];
    } else if (preprocessor === 'depth_anything_v2') {
      const depthId = emitFor(cnBlock)('DepthAnythingV2Preprocessor', {
        image: [...cnImageRef],
        ckpt_name: 'depth_anything_v2_vitl.safetensors',
        resolution: auxRes,
      });
      cnImageRef = [depthId, 0];
    } else if (preprocessor === 'lineart_anime') {
      const lineId = emitFor(cnBlock)('AnimeLineArtPreprocessor', {
        image: [...cnImageRef],
        resolution: auxRes,
      });
      cnImageRef = [lineId, 0];
    }

    const cnModelName =
      typeof cnBlock.params.controlNetName === 'string' &&
      cnBlock.params.controlNetName.trim().length > 0
        ? String(controlWeight(cnBlock, concreteArch)).trim()
        : concreteArch === 'krea2'
          ? 'flux-krea-union-controlnet-fp8.safetensors'
          : 'controlnet-union-sdxl-promax.safetensors';
    const cnLoaderId = emitFor(cnBlock)('ControlNetLoader', {
      control_net_name: cnModelName,
    });
    const cnStrength = Math.max(0, Math.min(2.0, Number(cnBlock.params.strength ?? 0.85)));
    const cnStart = Math.max(0, Math.min(1.0, Number(cnBlock.params.startPercent ?? 0.0)));
    const cnEnd = Math.max(cnStart, Math.min(1.0, Number(cnBlock.params.endPercent ?? 0.85)));

    const cnApplyId = emitFor(cnBlock)('ControlNetApplyAdvanced', {
      positive: [...positiveCondRef],
      negative: [...negativeCondRef],
      control_net: [cnLoaderId, 0],
      image: [...cnImageRef],
      strength: cnStrength,
      start_percent: cnStart,
      end_percent: cnEnd,
      vae: [...vaeRef],
    });
    positiveCondRef = [cnApplyId, 0];
    negativeCondRef = [cnApplyId, 1];
  }

  // 4. Latent Source (Inpaint LoadImage + VAEEncodeForInpaint | Img2Img LoadImage + ImageScale + VAEEncode | EmptyLatentImage)
  let initialLatentRef: NodeLinkRef;
  const activeInpaintBlock = topology.inpaintBlocks[0];
  const activeImg2ImgBlock = topology.img2imgBlocks[0];
  if (creative.initial) {
    initialLatentRef = creative.initial;
  } else if (activeInpaintBlock) {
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

    const loadImgId = emitFor(activeInpaintBlock)('LoadImage', {
      image: compiledImagePath,
    });

    let maskRef: NodeLinkRef = [loadImgId, 1];
    if (compiledMaskPath.length > 0) {
      const loadMaskId = emitFor(activeInpaintBlock)('LoadImageMask', {
        image: compiledMaskPath,
        channel: 'alpha',
      });
      maskRef = [loadMaskId, 0];
    }

    const inpaintEncodeId = emitFor(activeInpaintBlock)('VAEEncodeForInpaint', {
      pixels: [loadImgId, 0],
      vae: [...vaeRef],
      mask: [...maskRef],
      grow_mask_by: 6,
    });
    initialLatentRef = [inpaintEncodeId, 0];
  } else if (activeImg2ImgBlock) {
    const rawRefPath =
      typeof activeImg2ImgBlock.params.imagePath === 'string' &&
      activeImg2ImgBlock.params.imagePath.trim().length > 0
        ? activeImg2ImgBlock.params.imagePath.trim()
        : 'img2img_reference.png';
    const measuredRef = options?.measuredInputImages?.[activeImg2ImgBlock.id];
    const hydratedRefFrozen =
      typeof activeImg2ImgBlock.params.imageFrozenPath === 'string' &&
      activeImg2ImgBlock.params.imageFrozenPath.trim().length > 0 &&
      activeImg2ImgBlock.params.imageMeasuredSource === rawRefPath
        ? activeImg2ImgBlock.params.imageFrozenPath.trim()
        : '';
    const compiledRefPath =
      measuredRef?.frozenRelPath || hydratedRefFrozen || (strictFrozenInputs ? '' : rawRefPath);

    const loadRefId = emitFor(activeImg2ImgBlock)('LoadImage', {
      image: compiledRefPath,
    });
    let refPixels: NodeLinkRef = [loadRefId, 0];

    if (activeImg2ImgBlock.params.scaleToTierCanvas !== false) {
      const upscaleMethod =
        typeof activeImg2ImgBlock.params.upscaleMethod === 'string' &&
        activeImg2ImgBlock.params.upscaleMethod.trim().length > 0
          ? activeImg2ImgBlock.params.upscaleMethod.trim()
          : 'lanczos';
      const scaledId = emitFor(activeImg2ImgBlock)('ImageScale', {
        image: [...refPixels],
        upscale_method: upscaleMethod,
        width: canvasWidth,
        height: canvasHeight,
        crop: 'center',
      });
      refPixels = [scaledId, 0];
    }

    const encodeId = emitFor(activeImg2ImgBlock)('VAEEncode', {
      pixels: [...refPixels],
      vae: [...vaeRef],
    });
    initialLatentRef = [encodeId, 0];
  } else {
    const latentBlock =
      (primarySampler.inputs.latent_in &&
      expandedAst.blocks[primarySampler.inputs.latent_in]?.kind === 'latent_canvas_size'
        ? expandedAst.blocks[primarySampler.inputs.latent_in]
        : undefined) ?? topology.latentBlocks[0]!;
    const batchSize = Math.max(
      1,
      Math.min(4, Math.trunc(Number(latentBlock.params.batchSize ?? 1) || 1)),
    );

    const latentNodeId = emitFor(canvasLatentBlock)(concreteArch === 'flux' ? 'EmptySD3LatentImage' : 'EmptyLatentImage', {
      width: canvasWidth,
      height: canvasHeight,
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
  const rawSamplerDenoise =
    typeof primarySampler.params.denoise === 'number' && Number.isFinite(primarySampler.params.denoise)
      ? Math.max(0, Math.min(1, primarySampler.params.denoise))
      : 1.0;
  const primaryDenoise =
    activeImg2ImgBlock &&
    Math.abs(rawSamplerDenoise - 1.0) < 1e-6 &&
    typeof activeImg2ImgBlock.params.denoise === 'number' &&
    Number.isFinite(activeImg2ImgBlock.params.denoise)
      ? Math.max(0.05, Math.min(1, activeImg2ImgBlock.params.denoise))
      : rawSamplerDenoise;

  const sampler1NodeId = emitFor(primarySampler)('KSampler', {
    model: [...modelRef],
    seed,
    steps: primarySteps,
    cfg: primaryCfg,
    sampler_name: primarySamplerName,
    scheduler: primaryScheduler,
    positive: [...positiveCondRef],
    negative: [...negativeCondRef],
    latent_image: [...initialLatentRef],
    denoise: creative.denoise ?? primaryDenoise,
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

    const sampler2NodeId = emitFor(secondExpertSampler)('KSampler', {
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
  const vaeDecodeNodeId = emitFor(topology.vaeBlocks[0])('VAEDecodeTiled', {
    samples: [...sampledLatentRef],
    vae: [...vaeRef],
    tile_size: RX9070XT_LOCKED_VAE_TILE_SIZE,
    overlap: RX9070XT_LOCKED_VAE_OVERLAP,
    temporal_size: RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
    temporal_overlap: RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
  });
  let currentImageRef: NodeLinkRef = [vaeDecodeNodeId, 0];

  // 6.5 Optional Safe Face & Focus Detailer (3-Mode Adaptive: Zero-Sampler Enhance / Native 512 Crop Redraw / Impact-Pack)
  for (const detBlock of topology.faceDetailerBlocks) {
    const engineMode = String(detBlock.params.engineMode ?? 'zero_sampler_enhance');
    const focusPreset = String(detBlock.params.focusPreset ?? 'portrait_upper_center');
    const featherPx = Math.max(
      4,
      Math.min(96, Math.trunc(Number(detBlock.params.featherPx ?? 24) || 24)),
    );

    if (engineMode === 'impact_pack_yolo') {
      const detectorName =
        typeof detBlock.params.detectorModelName === 'string' &&
        detBlock.params.detectorModelName.trim().length > 0
          ? detBlock.params.detectorModelName.trim()
          : 'bbox/face_yolov8m.pt';
      const detSteps = Math.max(1, Math.min(40, Math.trunc(Number(detBlock.params.steps ?? 8))));
      const detDenoise = Math.max(
        0.1,
        Math.min(0.85, Number(detBlock.params.denoise ?? 0.35)),
      );
      const providerId = emitFor(detBlock)('UltralyticsDetectorProvider', {
        model_name: detectorName,
      });
      // R2-25: Verified pinned Impact-Pack (commit 7185cc86, modules/impact/hook_nodes.py + core.py:248-284)
      // explicitly locks internal VAEEncodeTiled & VAEDecodeTiled to 512/64 via DetailerAdvancedOptionsHook
      // + tiled_encode/tiled_decode = true, eliminating untiled vae.decode and 64x64 fallback deadlocks.
      const detailerHookId = emitFor(detBlock)('DetailerAdvancedOptionsHook', {
        return_by_cycle_step: false,
        vae_encode_mode: 'tiled',
        vae_decode_mode: 'tiled',
        vae_tile_size: RX9070XT_LOCKED_VAE_TILE_SIZE,
        vae_tile_overlap: RX9070XT_LOCKED_VAE_OVERLAP,
        return_upscaled_crops: false,
      });
      const faceDetId = emitFor(detBlock)('FaceDetailer', {
        image: [...currentImageRef],
        model: [...modelRef],
        clip: [...clipRef],
        vae: [...vaeRef],
        positive: [...positiveCondRef],
        negative: [...negativeCondRef],
        bbox_detector: [providerId, 0],
        detailer_hook: [detailerHookId, 0],
        guide_size: 512,
        guide_size_for: true,
        max_size: 1024,
        seed,
        steps: detSteps,
        cfg: primaryCfg,
        sampler_name: primarySamplerName,
        scheduler: primaryScheduler,
        denoise: detDenoise,
        feather: featherPx,
        noise_mask: true,
        force_inpaint: true,
        bbox_threshold: 0.5,
        bbox_dilation: 10,
        bbox_crop_factor: 3.0,
        sam_detection_hint: 'none',
        sam_dilation: 0,
        sam_threshold: 0.93,
        sam_bbox_expansion: 0,
        sam_mask_hint_threshold: 0.7,
        sam_mask_hint_use_negative: 'False',
        drop_size: 10,
        wildcard: '',
        cycle: 1,
        tiled_encode: true,
        tiled_decode: true,
      });
      currentImageRef = [faceDetId, 0];
      continue;
    }

    // Compute aligned 8x focus crop region on [canvasWidth, canvasHeight]
    let cropSize: number;
    let cropX: number;
    let cropY: number;
    if (engineMode === 'native_crop_512') {
      cropSize = Math.min(512, canvasWidth, canvasHeight);
      cropSize = Math.max(64, Math.floor(cropSize / 8) * 8);
    } else {
      const ratio = Math.max(0.25, Math.min(0.85, Number(detBlock.params.cropSizeRatio ?? 0.5)));
      cropSize = Math.max(
        128,
        Math.min(
          Math.min(canvasWidth, canvasHeight),
          Math.round((Math.min(canvasWidth, canvasHeight) * ratio) / 8) * 8,
        ),
      );
    }

    if (focusPreset === 'center_square') {
      cropX = Math.max(0, Math.floor((canvasWidth - cropSize) / 2 / 8) * 8);
      cropY = Math.max(0, Math.floor((canvasHeight - cropSize) / 2 / 8) * 8);
    } else if (focusPreset === 'custom_box') {
      const rx = Math.max(0, Math.min(0.9, Number(detBlock.params.cropXRatio ?? 0.25)));
      const ry = Math.max(0, Math.min(0.9, Number(detBlock.params.cropYRatio ?? 0.08)));
      cropX = Math.max(0, Math.min(canvasWidth - cropSize, Math.floor((canvasWidth * rx) / 8) * 8));
      cropY = Math.max(0, Math.min(canvasHeight - cropSize, Math.floor((canvasHeight * ry) / 8) * 8));
    } else {
      // portrait_upper_center (upper-third centered for character face & bust)
      cropX = Math.max(0, Math.floor((canvasWidth - cropSize) / 2 / 8) * 8);
      cropY = Math.max(0, Math.min(canvasHeight - cropSize, Math.floor((canvasHeight * 0.08) / 8) * 8));
    }

    const cropId = emitFor(detBlock)('ImageCrop', {
      image: [...currentImageRef],
      width: cropSize,
      height: cropSize,
      x: cropX,
      y: cropY,
    });

    let refinedPatchRef: NodeLinkRef;
    if (engineMode === 'native_crop_512') {
      const detSteps = Math.max(1, Math.min(40, Math.trunc(Number(detBlock.params.steps ?? 8))));
      const detDenoise = Math.max(
        0.1,
        Math.min(0.75, Number(detBlock.params.denoise ?? 0.35)),
      );
      const cropEncodeId = emitFor(detBlock)('VAEEncode', {
        pixels: [cropId, 0],
        vae: [...vaeRef],
      });
      const detSamplerId = emitFor(detBlock)('KSampler', {
        model: [...modelRef],
        seed: normalizeDeterministicSeed(seed + 17, seed),
        steps: detSteps,
        cfg: primaryCfg,
        sampler_name: primarySamplerName,
        scheduler: primaryScheduler,
        positive: [...positiveCondRef],
        negative: [...negativeCondRef],
        latent_image: [cropEncodeId, 0],
        denoise: detDenoise,
      });
      // Redline 1 strictly upheld even on local face crop decode: VAEDecodeTiled 512/64!
      const detDecodeId = emitFor(detBlock)('VAEDecodeTiled', {
        samples: [detSamplerId, 0],
        vae: [...vaeRef],
        tile_size: RX9070XT_LOCKED_VAE_TILE_SIZE,
        overlap: RX9070XT_LOCKED_VAE_OVERLAP,
        temporal_size: RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
        temporal_overlap: RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
      });
      refinedPatchRef = [detDecodeId, 0];
    } else {
      // zero_sampler_enhance (0 extra KSampler: 4x super-res + Lanczos downscale + feathered composite)
      const upModelName =
        typeof detBlock.params.upscaleModelName === 'string' &&
        detBlock.params.upscaleModelName.trim().length > 0
          ? detBlock.params.upscaleModelName.trim()
          : concreteArch === 'illustrious'
            ? '4x-AnimeSharp.safetensors'
            : '4x-UltraSharp.safetensors';
      const upLoaderId = emitFor(detBlock)('UpscaleModelLoader', {
        model_name: upModelName,
      });
      const upApplyId = emitFor(detBlock)('ImageUpscaleWithModel', {
        upscale_model: [upLoaderId, 0],
        image: [cropId, 0],
      });
      const downscaleId = emitFor(detBlock)('ImageScale', {
        image: [upApplyId, 0],
        upscale_method: 'lanczos',
        width: cropSize,
        height: cropSize,
        crop: 'disabled',
      });
      refinedPatchRef = [downscaleId, 0];
    }

    const solidMaskId = emitFor(detBlock)('SolidMask', {
      value: 1.0,
      width: cropSize,
      height: cropSize,
    });
    const safeFeather = Math.min(featherPx, Math.floor(cropSize / 4));
    const featherMaskId = emitFor(detBlock)('FeatherMask', {
      mask: [solidMaskId, 0],
      left: safeFeather,
      top: safeFeather,
      right: safeFeather,
      bottom: safeFeather,
    });
    const compositeId = emitFor(detBlock)('ImageCompositeMasked', {
      destination: [...currentImageRef],
      source: [...refinedPatchRef],
      x: cropX,
      y: cropY,
      resize_source: false,
      mask: [featherMaskId, 0],
    });
    currentImageRef = [compositeId, 0];
  }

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

      const upLoaderId = emitFor(upBlock)('UpscaleModelLoader', {
        model_name: modelName,
      });
      const upApplyId = emitFor(upBlock)('ImageUpscaleWithModel', {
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

      const scaleNodeId = emitFor(upBlock)('ImageScaleBy', {
        image: [...currentImageRef],
        upscale_method: upscaleMethod,
        scale_by: scaleBy,
      });
      currentImageRef = [scaleNodeId, 0];
    }
  }

  // 8. Each trusted disposition goes through the same post-check below.
  if (disposition === 'preview') {
    emitFor(outputBlock)('PreviewImage', { images: [...currentImageRef] });
  } else {
    emitFor(outputBlock)('SaveImage', {
      images: [...currentImageRef],
      filename_prefix: sanitizeFilenamePrefix(outputBlock.params.filenamePrefix),
    });
  }

  // 9. Stage 2 Post-Check over the synthesized ComfyPromptGraph
  const firstInpaint = topology.inpaintBlocks[0];
  const firstInpaintMetrics = firstInpaint
    ? resolveEffectiveInpaintMaskMetrics(firstInpaint, options)
    : null;
  const detailerSecondPassCount = topology.faceDetailerBlocks.filter(
    (b) =>
      b.params.engineMode === 'native_crop_512' || b.params.engineMode === 'impact_pack_yolo',
  ).length;
  const postDiagnostics = validateComfyPromptGuardrails(promptGraph, {
    arch: concreteArch,
    tier: topology.tier,
    allowExpertSecondSampler:
      topology.tier === 'high_1080p' &&
      topology.expertSecondSamplers.length + detailerSecondPassCount === 1,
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
    ...(options?.installedCustomNodeIds !== undefined
      ? { installedCustomNodeIds: options.installedCustomNodeIds }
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
    comfyPrompt: promptGraph, nodeToBlockId, blockToNodeTypes,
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
