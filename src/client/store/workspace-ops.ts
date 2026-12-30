import { applyHardwareTierToWorkspace, normalizeDanbooruTags } from '../../compiler/index.js';
import {
  ARCH_LABEL_ZH_MAP,
  BLOCK_CATALOG,
  KREA2_LOCKED_CFG,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  buildPresetWorkspaceAst,
  checkPortCompatibility,
  inferWorkspaceChainArch,
  type BlockKind,
  type BlockParamValue,
  type CompileDiagnostic,
  type ExecutionGateMode,
  type HardwareTierId,
  type ModelArch,
  type QuickStylePresetId,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../../shared/index.js';
import { getActiveChainIds, detachBlockToDraft } from './workspace-graph.js';

export * from './workspace-graph.js';

/**
 * Updates a parameter on a block while respecting hardware invariants & bidirectional fields.
 */
export function updateBlockParam(
  ast: ScratchWorkspaceAst,
  blockId: string,
  key: string,
  value: BlockParamValue,
): ScratchWorkspaceAst {
  const target = ast.blocks[blockId];
  if (!target) return ast;

  // Hardware red-line 1: VAE tileSize/overlap are permanently locked at 512/64 in UI
  if (
    target.kind === 'vae_unified_codec' &&
    (key === 'tileSize' || key === 'overlap' || key === 'locked512x64')
  ) {
    return ast;
  }

  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  const nextParams: Record<string, BlockParamValue> = {
    ...target.params,
    [key]: value,
  };

  if (target.kind === 'model_flux_loader' && key === 'fluxVariant') {
    nextParams.guidance = value === 'schnell' ? 1 : 3.5;
  }

  // Keep Danbooru tags array and comma text synchronized on prompt blocks
  if (target.kind === 'prompt_positive' || target.kind === 'prompt_negative') {
    if (key === 'tags' && Array.isArray(value)) {
      const normalized = normalizeDanbooruTags(
        value.map((v) => String(v)),
        '',
      );
      nextParams.tags = normalized;
      nextParams.text = normalized.join(', ');
    } else if (key === 'text' && typeof value === 'string') {
      const chainArch = inferWorkspaceChainArch(ast);
      if (chainArch === 'illustrious' || target.arch === 'illustrious') {
        nextParams.tags = normalizeDanbooruTags([], value);
      }
    }
  }

  nextBlocks[blockId] = {
    ...target,
    params: nextParams,
  };

  let nextGateMode = ast.gateMode;

  // Synchronize seed across hat and primary sampler
  if (key === 'seed' && typeof value === 'number' && Number.isFinite(value)) {
    const normalizedSeed = Math.max(0, Math.floor(value));
    nextBlocks[blockId] = {
      ...nextBlocks[blockId]!,
      params: { ...nextBlocks[blockId]!.params, seed: normalizedSeed },
    };
    for (const [id, node] of Object.entries(nextBlocks)) {
      if (
        id !== blockId &&
        (node.kind === 'hat_workflow_entry' || node.kind === 'sampler_single_pass')
      ) {
        nextBlocks[id] = {
          ...node,
          params: { ...node.params, seed: normalizedSeed },
        };
      }
    }
  }

  if (target.kind === 'hat_workflow_entry' && key === 'gateMode') {
    if (value === 'auto_run' || value === 'review_first') {
      nextGateMode = value;
    }
  }

  return {
    ...ast,
    gateMode: nextGateMode,
    blocks: nextBlocks,
    updatedAt: new Date().toISOString(),
  };
}

export function toggleBlockCollapsed(
  ast: ScratchWorkspaceAst,
  blockId: string,
): ScratchWorkspaceAst {
  const target = ast.blocks[blockId];
  if (!target) return ast;
  return {
    ...ast,
    blocks: {
      ...ast.blocks,
      [blockId]: {
        ...target,
        collapsed: !target.collapsed,
      },
    },
    updatedAt: new Date().toISOString(),
  };
}

export function toggleBlockDisabled(
  ast: ScratchWorkspaceAst,
  blockId: string,
): ScratchWorkspaceAst {
  if (blockId === ast.rootHatId) return ast;
  const target = ast.blocks[blockId];
  if (!target) return ast;
  return {
    ...ast,
    blocks: {
      ...ast.blocks,
      [blockId]: {
        ...target,
        disabled: !target.disabled,
      },
    },
    updatedAt: new Date().toISOString(),
  };
}

export function setWorkspaceGateMode(
  ast: ScratchWorkspaceAst,
  gateMode: ExecutionGateMode,
): ScratchWorkspaceAst {
  const rootHat = ast.blocks[ast.rootHatId];
  const nextBlocks = rootHat
    ? {
        ...ast.blocks,
        [rootHat.id]: {
          ...rootHat,
          params: {
            ...rootHat.params,
            gateMode,
          },
        },
      }
    : ast.blocks;

  return {
    ...ast,
    gateMode,
    blocks: nextBlocks,
    updatedAt: new Date().toISOString(),
  };
}

export function setWorkspaceHardwareTier(
  ast: ScratchWorkspaceAst,
  tier: HardwareTierId,
): ScratchWorkspaceAst {
  const updated = applyHardwareTierToWorkspace(ast, tier);
  return {
    ...updated,
    updatedAt: new Date().toISOString(),
  };
}

export function applyWorkspaceQuickPreset(
  ast: ScratchWorkspaceAst,
  presetId: QuickStylePresetId,
): ScratchWorkspaceAst {
  return buildPresetWorkspaceAst(presetId, {
    gateMode: ast.gateMode,
  });
}

/**
 * One-click automatic remediation for RX 9070 XT BLOCK-level guardrail diagnostics.
 */
export function autoFixGuardrailDiagnostics(
  ast: ScratchWorkspaceAst,
  diagnostics: readonly CompileDiagnostic[],
): ScratchWorkspaceAst {
  let nextAst: ScratchWorkspaceAst = ast;

  for (const diag of diagnostics) {
    if (diag.severity !== 'BLOCK') continue;

    if (diag.code === 'E_RX9070_VAE_TILE_UNSAFE') {
      const nextBlocks: Record<string, ScratchBlockNode> = { ...nextAst.blocks };
      for (const [id, node] of Object.entries(nextBlocks)) {
        if (node.kind === 'vae_unified_codec') {
          nextBlocks[id] = {
            ...node,
            params: {
              ...node.params,
              mode: 'decode_tiled',
              tileSize: RX9070XT_LOCKED_VAE_TILE_SIZE,
              overlap: RX9070XT_LOCKED_VAE_OVERLAP,
              temporalSize: RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
              temporalOverlap: RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
              locked512x64: true,
            },
          };
        }
      }
      nextAst = { ...nextAst, blocks: nextBlocks };
    } else if (diag.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER') {
      const detailerTargetId =
        diag.blockId && nextAst.blocks[diag.blockId]?.kind === 'detailer_face_refine'
          ? diag.blockId
          : getActiveChainIds(nextAst).find(
              (id) =>
                nextAst.blocks[id]?.kind === 'detailer_face_refine' &&
                nextAst.blocks[id]?.params.engineMode !== 'zero_sampler_enhance',
            );
      if (detailerTargetId) {
        const detNode = nextAst.blocks[detailerTargetId]!;
        nextAst = {
          ...nextAst,
          blocks: {
            ...nextAst.blocks,
            [detailerTargetId]: {
              ...detNode,
              params: {
                ...detNode.params,
                engineMode: 'zero_sampler_enhance',
              },
            },
          },
        };
      } else {
        const targetId =
          diag.blockId && nextAst.blocks[diag.blockId]?.kind === 'sampler_second_pass_expert'
            ? diag.blockId
            : getActiveChainIds(nextAst).find(
                (id) => nextAst.blocks[id]?.kind === 'sampler_second_pass_expert',
              );
        if (targetId) {
          nextAst = detachBlockToDraft(nextAst, targetId);
        }
      }
    } else if (
      diag.code === 'E_KREA2_CFG_LOCKED' ||
      diag.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK'
    ) {
      const nextBlocks: Record<string, ScratchBlockNode> = { ...nextAst.blocks };
      for (const [id, node] of Object.entries(nextBlocks)) {
        if (
          node.kind === 'sampler_single_pass' ||
          node.kind === 'sampler_second_pass_expert'
        ) {
          nextBlocks[id] = {
            ...node,
            params: {
              ...node.params,
              cfg: KREA2_LOCKED_CFG,
              cfgExpertUnlocked: false,
            },
          };
        }
      }
      nextAst = { ...nextAst, blocks: nextBlocks };
    } else if (diag.code === 'E_ARCH_SLOT_MISMATCH') {
      if (diag.blockId && diag.blockId !== nextAst.rootHatId && nextAst.blocks[diag.blockId]) {
        nextAst = detachBlockToDraft(nextAst, diag.blockId);
      }
    } else if (diag.code === 'E_SLOT_TYPE_MISMATCH') {
      if (diag.blockId && nextAst.blocks[diag.blockId]) {
        const block = nextAst.blocks[diag.blockId]!;
        const spec = BLOCK_CATALOG[block.kind];
        const cleanedInputs: Record<string, string | undefined> = {};
        const chainArch = inferWorkspaceChainArch(nextAst);
        for (const [portId, sourceId] of Object.entries(block.inputs)) {
          if (!sourceId) continue;
          const source = nextAst.blocks[sourceId];
          const targetPort = spec.ports.find(
            (p) => p.direction === 'input' && p.portId === portId,
          );
          if (!source || !targetPort) continue;
          const sourceSpec = BLOCK_CATALOG[source.kind];
          const outPort = sourceSpec.ports.find(
            (p) => p.direction === 'output' && p.slotType === targetPort.slotType,
          );
          if (outPort && checkPortCompatibility(outPort, source.arch, targetPort, chainArch).compatible) {
            cleanedInputs[portId] = sourceId;
          }
        }
        const extraParamFixes: Record<string, BlockParamValue> = {};
        if (block.kind === 'controlnet_guidance') {
          const prep = String(block.params.preprocessor ?? '');
          if (prep !== 'none' && prep !== 'canny_native') {
            extraParamFixes.preprocessor = 'canny_native';
          }
          const cnName = String(block.params.controlNetName ?? '').trim();
          if (!cnName.toLowerCase().endsWith('.safetensors')) {
            extraParamFixes.controlNetName =
              chainArch === 'krea2'
                ? 'flux-krea-union-controlnet-fp8.safetensors'
                : 'controlnet-union-sdxl-promax.safetensors';
          }
        } else if (block.kind === 'detailer_face_refine') {
          if (block.params.engineMode === 'impact_pack_yolo') {
            extraParamFixes.engineMode = 'zero_sampler_enhance';
          }
        } else if (block.kind === 'model_krea2_loader') {
          extraParamFixes.unetName = String(BLOCK_CATALOG.model_krea2_loader.defaultParams.unetName);
          extraParamFixes.clipName = String(BLOCK_CATALOG.model_krea2_loader.defaultParams.clipName);
          extraParamFixes.vaeName = String(BLOCK_CATALOG.model_krea2_loader.defaultParams.vaeName);
        } else if (block.kind === 'model_illustrious_loader') {
          const ckpt = String(block.params.ckptName ?? '').trim();
          if (!ckpt.toLowerCase().endsWith('.safetensors')) {
            extraParamFixes.ckptName = String(
              BLOCK_CATALOG.model_illustrious_loader.defaultParams.ckptName,
            );
          }
          const extVae = String(block.params.externalVaeName ?? '').trim();
          if (extVae.length > 0 && !extVae.toLowerCase().endsWith('.safetensors')) {
            extraParamFixes.externalVaeName = '';
          }
          const fs = block.params.flowShift;
          if (fs !== undefined && (typeof fs !== 'number' || !Number.isFinite(fs) || fs <= 0 || fs > 20)) {
            extraParamFixes.flowShift = 3.0;
          }
        } else if (block.kind === 'image_load_img2img') {
          const isStyleWash =
            nextAst.blocks[nextAst.rootHatId]?.params.presetId === 'style_wash_low_denoise' ||
            nextAst.blocks[nextAst.rootHatId]?.params.presetId === 'bunko_style_wash_low_denoise' ||
            /^(?:ws_)?(?:bunko_)?style_wash_low_denoise(?:$|[_-])/i.test(nextAst.workspaceId) ||
            block.params.styleWashLowDenoise === true;
          const d = block.params.denoise;
          if (isStyleWash && (typeof d !== 'number' || !Number.isFinite(d) || d < 0.30 || d > 0.50)) {
            extraParamFixes.denoise = 0.40;
          }
        } else if (block.kind === 'sampler_single_pass') {
          const isStyleWash =
            nextAst.blocks[nextAst.rootHatId]?.params.presetId === 'style_wash_low_denoise' ||
            nextAst.blocks[nextAst.rootHatId]?.params.presetId === 'bunko_style_wash_low_denoise' ||
            /^(?:ws_)?(?:bunko_)?style_wash_low_denoise(?:$|[_-])/i.test(nextAst.workspaceId);
          if (block.params.differentialDiffusion === true) {
            extraParamFixes.differentialDiffusion = false;
          }
          if (isStyleWash) {
            const d = block.params.denoise;
            if (typeof d !== 'number' || !Number.isFinite(d) || d < 0.30 || d > 0.50) {
              extraParamFixes.denoise = 0.40;
            }
          }
        }
        const updatedBlocks: Record<string, ScratchBlockNode> = {
          ...nextAst.blocks,
          [diag.blockId]: {
            ...block,
            params: {
              ...block.params,
              ...extraParamFixes,
            },
            inputs: cleanedInputs,
          },
        };
        // Keep paired sampler_1 denoise aligned when fixing style_wash_low_denoise img2img denoise
        if (block.kind === 'image_load_img2img' && extraParamFixes.denoise === 0.40) {
          for (const [id, node] of Object.entries(updatedBlocks)) {
            if (node.kind === 'sampler_single_pass' && !node.disabled) {
              const sd = node.params.denoise;
              if (typeof sd !== 'number' || !Number.isFinite(sd) || sd < 0.30 || sd > 0.50) {
                updatedBlocks[id] = { ...node, params: { ...node.params, denoise: 0.40 } };
              }
            }
          }
        }
        nextAst = {
          ...nextAst,
          blocks: updatedBlocks,
        };
      }
    }
  }

  return {
    ...nextAst,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Formats a concise human-readable architecture pill label.
 */
export function getArchBadgeText(arch: ModelArch): string {
  if (arch === 'flux') return 'FLUX.1 · 双编码器';
  if (arch === 'krea2') return 'KREA 2 · 自然语言';
  if (arch === 'illustrious') return 'ILLUSTRIOUS · TAGS';
  return 'UNIVERSAL · 通用';
}

export function getArchFullLabel(arch: ModelArch): string {
  return ARCH_LABEL_ZH_MAP[arch];
}

const FRIENDLY_MODEL_NAME_MAP: Readonly<Record<string, string>> = {
  'krea2_turbo_fp8_scaled.safetensors': 'Krea 2 Turbo (FP8)',
  'krea2_turbo_nvfp4.safetensors': 'Krea 2 Turbo (NVFP4)',
  'krea2_turbo_nvfp4_mixed.safetensors': 'Krea 2 Turbo (NVFP4)',
  'krea2_turbo_q4_k_m.gguf': 'Krea 2 Turbo (GGUF Q4)',
  'flux1-dev-Q4_K_M.gguf': 'Flux.1 Dev (GGUF Q4)',
  'qwen_image_fp8_e4m3fn.safetensors': 'Qwen-Image (FP8)',
  'Illustrious-XL-v2.0.safetensors': 'Illustrious XL v2.0',
  'illustrious_xl_v11.safetensors': 'Illustrious XL v1.1',
  'NoobAI-XL-v1.1.safetensors': 'NoobAI-XL Eps v1.1',
  'Animagine-XL-4.0-Opt.safetensors': 'Animagine XL 4.0',
  'Juggernaut-XL-v11.safetensors': 'Juggernaut XL v11',
  'RealVisXL_V5.0_fp16.safetensors': 'RealVisXL V5.0',
  'LEOSAM_HelloWorldXL_v7.0.safetensors': 'HelloWorld XL 7.0',
  'DreamShaperXL_Lightning.safetensors': 'DreamShaper XL Lightning',
  'controlnet-union-sdxl-promax.safetensors': 'Union ProMax (SDXL)',
  'flux-krea-union-controlnet-fp8.safetensors': 'Union Pro FP8',
  '4x-UltraSharp.safetensors': '4x-UltraSharp',
  '4x-AnimeSharp.safetensors': '4x-AnimeSharp',
  'sdxl_vae_fp16fix.safetensors': 'SDXL VAE FP16Fix',
};

/**
 * Converts a raw `.safetensors` or `.gguf` filename into a clean, human-readable creator badge.
 */
export function formatFriendlyModelLabel(rawFilename: string): string {
  const trimmed = rawFilename.trim();
  if (!trimmed) return '未选择';
  const base = trimmed.split(/[/\\]/).pop() ?? trimmed;
  const known = FRIENDLY_MODEL_NAME_MAP[base];
  if (known) return known;
  const isGguf = /\.gguf$/i.test(base);
  const cleaned = base
    .replace(/\.(safetensors|gguf)$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  return isGguf ? `${cleaned} (GGUF)` : cleaned;
}

const SMART_COMPACT_PLUMBING_KINDS: ReadonlySet<BlockKind> = new Set<BlockKind>([
  'hat_workflow_entry',
  'model_flux_loader',
  'model_krea2_loader',
  'model_illustrious_loader',
  'prompt_negative',
  'latent_canvas_size',
  'sampler_single_pass',
  'vae_unified_codec',
  'image_pixel_upscale',
  'image_output_stage',
]);

/**
 * Checks whether low-frequency plumbing blocks in the active chain are currently folded into
 * single-row summary bars (`精简视图`).
 */
export function isWorkspaceSmartCompact(ast: ScratchWorkspaceAst): boolean {
  const chainIds = getActiveChainIds(ast);
  const plumbing = chainIds
    .map((id) => ast.blocks[id])
    .filter((b): b is ScratchBlockNode => Boolean(b && SMART_COMPACT_PLUMBING_KINDS.has(b.kind)));
  if (plumbing.length === 0) return false;
  return plumbing.every((b) => b.collapsed === true);
}

/**
 * Folds or unfolds low-frequency plumbing blocks while keeping active creative blocks
 * (Positive Prompt, populated LoRA, ControlNet, Img2Img, Inpaint, Face Detailer, or blocks
 * with blocking guardrail errors) expanded for focused editing.
 */
export function setSmartCompactWorkspace(
  ast: ScratchWorkspaceAst,
  compact: boolean,
  errorBlockIds: ReadonlySet<string> = new Set(),
): ScratchWorkspaceAst {
  let changed = false;
  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };

  for (const id of getActiveChainIds(ast)) {
    const node = ast.blocks[id];
    if (!node) continue;
    if (errorBlockIds.has(id)) {
      if (node.collapsed) {
        nextBlocks[id] = { ...node, collapsed: false };
        changed = true;
      }
      continue;
    }

    const isEmptyLora =
      node.kind === 'lora_stack_item' && !String(node.params.loraName ?? '').trim();
    const shouldFold =
      compact && (SMART_COMPACT_PLUMBING_KINDS.has(node.kind) || isEmptyLora);
    const nextCollapsed = compact ? shouldFold : false;

    if (Boolean(node.collapsed) !== nextCollapsed) {
      nextBlocks[id] = { ...node, collapsed: nextCollapsed };
      changed = true;
    }
  }

  if (!changed) return ast;
  return {
    ...ast,
    blocks: nextBlocks,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Produces a concise (`<= 28` chars) human-readable parameter summary pill shown inside
 * `.cs-block-header` whenever a Scratch block is collapsed.
 */
export function formatCollapsedBlockSummary(
  block: ScratchBlockNode,
  effectiveArch: ModelArch,
  currentTier: HardwareTierId,
): string {
  switch (block.kind) {
    case 'hat_workflow_entry': {
      const tierShort =
        currentTier === 'safe_720p'
          ? '保底 720p'
          : currentTier === 'high_1080p'
            ? '高档 1080p'
            : '中档 864p';
      const seed = Number(block.params.seed ?? 849201442);
      return `${tierShort} · #${String(seed).slice(-6)}`;
    }
    case 'macro_custom_group': return String(block.params.summaryZh);
    case 'macro_quick_preset':
      return String(block.params.presetId ?? '快捷预设');
    case 'model_flux_loader': return String(block.params.unetName ?? '');
    case 'reference_character_lock': return String(block.params.weightMode ?? '');
    case 'regional_multi_subject': return String(block.params.layoutMode ?? '');
    case 'image_instruction_edit': return String(block.params.instructionText ?? '');
    case 'video_motion_i2v': return String(block.params.engineMode ?? '');
    case 'model_krea2_loader':
      return formatFriendlyModelLabel(String(block.params.unetName ?? ''));
    case 'model_illustrious_loader':
      return formatFriendlyModelLabel(String(block.params.ckptName ?? ''));
    case 'lora_stack_item': {
      const raw = String(block.params.loraName ?? '').trim();
      if (!raw) return '待选风格 LoRA';
      const w = Number(block.params.strengthModel ?? 0.75).toFixed(2);
      return `${formatFriendlyModelLabel(raw)} · ${w}`;
    }
    case 'prompt_positive': {
      const text = String(block.params.text ?? '').trim();
      if (!text) return '点击填写画面描述';
      return text.length > 22 ? `${text.slice(0, 22)}…` : text;
    }
    case 'prompt_negative':
      return effectiveArch === 'krea2' ? 'CFG 1.0 自动跳过' : '标准防崩负向签';
    case 'latent_canvas_size': {
      const w = Number(block.params.width ?? 1536);
      const h = Number(block.params.height ?? 864);
      return `${w} × ${h}`;
    }
    case 'sampler_single_pass': {
      const steps = Number(block.params.steps ?? (effectiveArch === 'illustrious' ? 24 : 12));
      const cfg = Number(block.params.cfg ?? (effectiveArch === 'illustrious' ? 5.5 : 1.0));
      const sampler = String(block.params.samplerName ?? 'euler');
      return `${steps}步 · ${sampler} · CFG ${cfg}`;
    }
    case 'sampler_second_pass_expert':
      return `二遍 ${Number(block.params.steps ?? 8)}步 · 重绘 ${Number(block.params.denoise ?? 0.42).toFixed(2)}`;
    case 'vae_unified_codec':
      return `Tiled ${RX9070XT_LOCKED_VAE_TILE_SIZE}/${RX9070XT_LOCKED_VAE_OVERLAP}`;
    case 'image_load_inpaint_mask': {
      const img = String(block.params.imagePath ?? '').trim();
      return img ? `局部重绘 · ${img.slice(0, 14)}` : '待选底图与遮罩';
    }
    case 'image_load_img2img': {
      const denoise = Number(block.params.denoise ?? 0.62).toFixed(2);
      const img = String(block.params.imagePath ?? '').trim();
      return img ? `重绘 ${denoise} · 已选图` : `重绘幅度 ${denoise}`;
    }
    case 'controlnet_guidance': {
      const prep = String(block.params.preprocessor ?? 'canny_native');
      const prepShort =
        prep === 'canny_native'
          ? 'Canny 线稿'
          : prep === 'openpose_dw'
            ? 'DW 姿态'
            : prep === 'depth_anything_v2'
              ? 'Depth 景深'
              : prep === 'lineart_anime'
                ? '动漫线稿'
                : '原图直传';
      const image = String(block.params.imagePath ?? '').trim().split(/[\\/]/).pop();
      const model = String(block.params.controlNetName ?? '').trim().split(/[\\/]/).pop();
      return [prepShort, Number(block.params.strength ?? 0.85).toFixed(2), image, model].filter(Boolean).join(' · ');
    }
    case 'detailer_face_refine': {
      const mode = String(block.params.engineMode ?? 'zero_sampler_enhance');
      return mode === 'zero_sampler_enhance'
        ? '快速高清锐化'
        : mode === 'native_crop_512'
          ? '1080p 局部重绘'
          : '多人脸重绘';
    }
    case 'image_pixel_upscale': {
      const rawMode = String(block.params.mode ?? 'scale_by');
      if (rawMode === 'upscale_model' || rawMode === 'esrgan_model') {
        return formatFriendlyModelLabel(String(block.params.upscaleModelName ?? '4x-UltraSharp'));
      }
      return `${Number(block.params.scaleBy ?? 1.5)}x 像素放大`;
    }
    case 'image_output_stage':
      return block.params.autoPurgeAfterSave !== false ? '保存后自动释显存' : '输出至舞台';
  }
}
