import {
  translateZhInputToDanbooruTag,
  BLOCK_CATALOG,
  buildPresetWorkspaceAst,
  HARDWARE_TIER_PRESETS,
  ILLUSTRIOUS_DEFAULT_CFG,
  ILLUSTRIOUS_DEFAULT_STEPS,
  KREA2_DEFAULT_STEPS,
  KREA2_LOCKED_CFG,
  QUICK_STYLE_PRESETS,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  type ArchSamplingDefaults,
  type BlockParamValue,
  type ExecutionGateMode,
  type HardwareTierId,
  type ModelArch,
  type QuickStylePresetId,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../shared/index.js';

export {
  buildPresetWorkspaceAst,
  HARDWARE_TIER_PRESETS,
  ILLUSTRIOUS_DEFAULT_CFG,
  ILLUSTRIOUS_DEFAULT_STEPS,
  KREA2_DEFAULT_STEPS,
  KREA2_LOCKED_CFG,
  QUICK_STYLE_PRESETS,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_OVERLAP,
  RX9070XT_LOCKED_VAE_TEMPORAL_SIZE,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
};

/** Krea 2 Turbo inpaint large-mask ratio threshold (ARCHITECTURE.md §4.2 Redline 3) */
export const KREA2_LARGE_MASK_RATIO_THRESHOLD = 0.25 as const;

/** Default deterministic fallback seed when workspace omits explicit seed */
export const DEFAULT_FALLBACK_SEED = 849201442 as const;

/** Standard Illustrious SDXL quality & negative baseline tags (ARCHITECTURE.md §4.1) */
export const ILLUSTRIOUS_QUALITY_PREFIX_TAGS = ['masterpiece', 'best quality'] as const;
export const ILLUSTRIOUS_SAFETY_NEGATIVE_TAGS = ['lowres', 'bad anatomy', 'worst quality'] as const;
export const ILLUSTRIOUS_DEFAULT_NEGATIVE_FALLBACK =
  'lowres, bad anatomy, worst quality, low quality, blurry, jpeg artifacts' as const;

export function isHardwareTierId(value: unknown): value is HardwareTierId {
  return value === 'safe_720p' || value === 'balanced_864p' || value === 'high_1080p';
}

export function isQuickStylePresetId(value: unknown): value is QuickStylePresetId {
  return (
    value === 'break_dimension_cinema_lighting' || value === 'delicate_brush_anime_wallpaper'
  );
}

export function resolveHardwareTierId(
  value: unknown,
  fallback: HardwareTierId = 'balanced_864p',
): HardwareTierId {
  return isHardwareTierId(value) ? value : fallback;
}

export function resolveExecutionGateMode(
  value: unknown,
  fallback: ExecutionGateMode = 'review_first',
): ExecutionGateMode {
  return value === 'auto_run' || value === 'review_first' ? value : fallback;
}

export function resolveArchSamplingDefaults(
  arch: ModelArch,
  tier: HardwareTierId,
): ArchSamplingDefaults {
  const spec = HARDWARE_TIER_PRESETS[tier];
  return arch === 'illustrious' ? spec.illustrious : spec.krea2;
}

/**
 * Returns one step safer hardware tier for Watchdog "换新 Seed 降档重试" recovery.
 */
export function getDowngradedHardwareTier(tier: HardwareTierId): HardwareTierId {
  if (tier === 'high_1080p') return 'balanced_864p';
  return 'safe_720p';
}

/**
 * Normalizes a seed into a non-negative safe integer deterministically.
 */
export function normalizeDeterministicSeed(
  rawSeed: unknown,
  fallback: number = DEFAULT_FALLBACK_SEED,
): number {
  if (typeof rawSeed === 'number' && Number.isFinite(rawSeed)) {
    return Math.max(0, Math.trunc(Math.abs(rawSeed)));
  }
  return Math.max(0, Math.trunc(Math.abs(fallback)));
}

function readStringArrayParam(value: BlockParamValue | undefined): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

/**
 * Splits Danbooru tag arrays and comma-delimited text into clean, case-insensitively
 * deduplicated English comma tags while preserving insertion order.
 */
export function normalizeDanbooruTags(
  rawTags: readonly string[],
  rawText: string,
): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();

  const pushToken = (candidate: string): void => {
    const cleaned = translateZhInputToDanbooruTag(candidate).enTag.replace(/\s+/g, ' ').trim();
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tokens.push(cleaned);
  };

  for (const tag of rawTags) {
    for (const part of tag.split(/[,，\n]+/)) {
      pushToken(part);
    }
  }

  for (const part of rawText.split(/[,，\n]+/)) {
    pushToken(part);
  }

  return tokens;
}

/**
 * Formats positive prompt according to architecture isolation rules (ARCHITECTURE.md §4.1):
 * - `krea2`: preserves natural-language lighting/camera narrative and naturally prepends active LoRA triggers.
 * - `illustrious`: normalizes & deduplicates Danbooru tags and ensures quality prefix (`masterpiece, best quality`).
 */
export function formatPositivePrompt(
  arch: Exclude<ModelArch, 'universal'>,
  promptBlock: ScratchBlockNode,
  activeTriggerWords: readonly string[] = [],
): string {
  const rawText = typeof promptBlock.params.text === 'string' ? promptBlock.params.text.trim() : '';
  const rawTags = readStringArrayParam(promptBlock.params.tags);
  const autoQualityPrefix = promptBlock.params.autoQualityPrefix !== false;

  if (arch !== 'illustrious') {
    const baseNarrative =
      rawText.length > 0
        ? rawText.replace(/\s+/g, ' ').trim()
        : rawTags
            .map((t) => t.trim())
            .filter(Boolean)
            .join(', ');

    const lowerBase = baseNarrative.toLowerCase();
    const missingTriggers: string[] = [];
    const seenTriggers = new Set<string>();

    for (const trigger of activeTriggerWords) {
      const cleaned = trigger.replace(/\s+/g, ' ').trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seenTriggers.has(key) || lowerBase.includes(key)) continue;
      seenTriggers.add(key);
      missingTriggers.push(cleaned);
    }

    if (missingTriggers.length === 0) {
      return baseNarrative;
    }
    if (baseNarrative.length === 0) {
      return missingTriggers.join(', ');
    }
    return `${missingTriggers.join(', ')}, ${baseNarrative}`;
  }

  // Illustrious (SDXL Danbooru tag domain)
  const orderedSeedTags: string[] = [];
  if (autoQualityPrefix) {
    orderedSeedTags.push(...ILLUSTRIOUS_QUALITY_PREFIX_TAGS);
  }
  orderedSeedTags.push(...activeTriggerWords);
  orderedSeedTags.push(...rawTags);

  return normalizeDanbooruTags(orderedSeedTags, rawText).join(', ');
}

/**
 * Formats negative prompt according to architecture domain rules (ARCHITECTURE.md §4.1):
 * - `krea2`: returns cleaned text (note: when `cfg === 1.0`, compiler uses `ConditioningZeroOut`).
 * - `illustrious`: normalizes Danbooru negative tags and appends baseline safety tags (`lowres, bad anatomy, worst quality`).
 */
export function formatNegativePrompt(
  arch: Exclude<ModelArch, 'universal'>,
  negBlock?: ScratchBlockNode,
): string {
  if (arch !== 'illustrious') {
    if (!negBlock) return '';
    const rawText = typeof negBlock.params.text === 'string' ? negBlock.params.text.trim() : '';
    if (rawText.length > 0) return rawText;
    return readStringArrayParam(negBlock.params.tags)
      .map((t) => t.trim())
      .filter(Boolean)
      .join(', ');
  }

  if (!negBlock) {
    return ILLUSTRIOUS_DEFAULT_NEGATIVE_FALLBACK;
  }

  const rawText = typeof negBlock.params.text === 'string' ? negBlock.params.text : '';
  const rawTags = readStringArrayParam(negBlock.params.tags);
  const includeBaseline = negBlock.params.autoSafetyBaseline !== false;
  const combinedTags = includeBaseline
    ? [...rawTags, ...ILLUSTRIOUS_SAFETY_NEGATIVE_TAGS]
    : [...rawTags];

  const normalized = normalizeDanbooruTags(combinedTags, rawText);
  return normalized.length > 0 ? normalized.join(', ') : ILLUSTRIOUS_DEFAULT_NEGATIVE_FALLBACK;
}

/**
 * Deterministically expands any active `macro_quick_preset` blocks in the `rootHatId` chain
 * into concrete hardware-safe Scratch blocks without mutating the input AST or `updatedAt`.
 */
export function expandWorkspaceMacros(ast: ScratchWorkspaceAst): ScratchWorkspaceAst {
  const rootHat = ast.blocks[ast.rootHatId];
  if (!rootHat) {
    return ast;
  }

  // Quick scan for active macro blocks along the primary chain
  const visitedScan = new Set<string>();
  let cursorId: string | undefined = ast.rootHatId;
  let hasActiveMacro = false;
  while (cursorId && !visitedScan.has(cursorId)) {
    visitedScan.add(cursorId);
    const node: ScratchBlockNode | undefined = ast.blocks[cursorId];
    if (!node) break;
    if (!node.disabled && node.kind === 'macro_quick_preset') {
      hasActiveMacro = true;
      break;
    }
    cursorId = node.nextId;
  }

  if (!hasActiveMacro) {
    return ast;
  }

  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  const hatTier = resolveHardwareTierId(rootHat.params.tier, 'balanced_864p');
  const hatSeed = normalizeDeterministicSeed(rootHat.params.seed, DEFAULT_FALLBACK_SEED);
  const hatGateMode = resolveExecutionGateMode(rootHat.params.gateMode, ast.gateMode);

  const visited = new Set<string>();
  let prevId: string | undefined;
  let currentId: string | undefined = ast.rootHatId;
  let inferredMacroArch: Exclude<ModelArch, 'universal'> | undefined;

  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const current: ScratchBlockNode | undefined = nextBlocks[currentId];
    if (!current) break;

    if (!current.disabled && current.kind === 'macro_quick_preset') {
      const presetId: QuickStylePresetId = isQuickStylePresetId(current.params.presetId)
        ? current.params.presetId
        : 'break_dimension_cinema_lighting';
      const macroTier = isHardwareTierId(current.params.tier) ? current.params.tier : hatTier;
      const macroSeed =
        typeof current.params.seed === 'number' && Number.isFinite(current.params.seed)
          ? normalizeDeterministicSeed(current.params.seed, hatSeed)
          : hatSeed;
      const subjectPrompt =
        typeof current.params.subjectPrompt === 'string' ? current.params.subjectPrompt : undefined;

      const templateAst = buildPresetWorkspaceAst(presetId, {
        workspaceId: `${ast.workspaceId}__${current.id}`,
        gateMode: hatGateMode,
        tier: macroTier,
        seed: macroSeed,
        ...(subjectPrompt !== undefined ? { subjectPrompt } : {}),
      });

      const presetMeta = QUICK_STYLE_PRESETS[presetId];
      inferredMacroArch ??= presetMeta.arch;

      const downstreamId: string | undefined = current.nextId;
      const downstreamNode: ScratchBlockNode | undefined = downstreamId
        ? nextBlocks[downstreamId]
        : undefined;
      const hasActiveDownstream = Boolean(downstreamNode && !downstreamNode.disabled);
      const downstreamStartsWithUpscale =
        hasActiveDownstream && downstreamNode?.kind === 'image_pixel_upscale';

      // Collect template chain blocks excluding template's root hat_1
      const templateChain: ScratchBlockNode[] = [];
      const templateHat = templateAst.blocks[templateAst.rootHatId];
      let tCursor = templateHat?.nextId;
      const tVisited = new Set<string>();
      while (tCursor && !tVisited.has(tCursor)) {
        tVisited.add(tCursor);
        const tNode = templateAst.blocks[tCursor];
        if (!tNode) break;
        if (hasActiveDownstream && tNode.kind === 'image_output_stage') {
          tCursor = tNode.nextId;
          continue;
        }
        if (downstreamStartsWithUpscale && tNode.kind === 'image_pixel_upscale') {
          tCursor = tNode.nextId;
          continue;
        }
        templateChain.push(tNode);
        tCursor = tNode.nextId;
      }

      const idMap = new Map<string, string>();
      for (const tNode of templateChain) {
        idMap.set(tNode.id, `${current.id}__${tNode.id}`);
      }

      for (let i = 0; i < templateChain.length; i += 1) {
        const tNode = templateChain[i]!;
        const mappedId = idMap.get(tNode.id)!;
        const nextTemplateNode = templateChain[i + 1];
        const mappedNextId = nextTemplateNode ? idMap.get(nextTemplateNode.id) : downstreamId;

        const mappedInputs: Record<string, string | undefined> = {};
        for (const [portId, refId] of Object.entries(tNode.inputs)) {
          if (!refId) continue;
          mappedInputs[portId] = idMap.get(refId) ?? refId;
        }

        nextBlocks[mappedId] = {
          ...tNode,
          id: mappedId,
          inputs: mappedInputs,
          ...(mappedNextId !== undefined ? { nextId: mappedNextId } : {}),
        };
        if (mappedNextId === undefined) {
          const stripped = { ...nextBlocks[mappedId]! };
          delete (stripped as { nextId?: string }).nextId;
          nextBlocks[mappedId] = stripped;
        }
      }

      const firstExpandedId = templateChain[0] ? idMap.get(templateChain[0].id) : downstreamId;
      const lastExpandedNode = templateChain[templateChain.length - 1];
      const lastExpandedId = lastExpandedNode ? idMap.get(lastExpandedNode.id) : undefined;

      if (prevId && nextBlocks[prevId]) {
        const prevNode = nextBlocks[prevId]!;
        nextBlocks[prevId] = {
          ...prevNode,
          ...(firstExpandedId !== undefined ? { nextId: firstExpandedId } : {}),
        };
      }

      // If downstream block expects image_in and pointed to the macro (or had empty image_in), wire to lastExpandedId
      if (hasActiveDownstream && downstreamId && downstreamNode && lastExpandedId) {
        const hasImageInPort = BLOCK_CATALOG[downstreamNode.kind].ports.some(
          (p) => p.direction === 'input' && p.portId === 'image_in',
        );
        if (
          hasImageInPort &&
          (!downstreamNode.inputs.image_in || downstreamNode.inputs.image_in === current.id)
        ) {
          nextBlocks[downstreamId] = {
            ...downstreamNode,
            inputs: {
              ...downstreamNode.inputs,
              image_in: lastExpandedId,
            },
          };
        }
      }

      delete nextBlocks[current.id];
      prevId = lastExpandedId ?? prevId;
      currentId = downstreamId;
      continue;
    }

    prevId = current.id;
    currentId = current.nextId;
  }

  const latestRootHat = nextBlocks[ast.rootHatId];
  if (latestRootHat && latestRootHat.arch === 'universal' && inferredMacroArch) {
    nextBlocks[ast.rootHatId] = {
      ...latestRootHat,
      arch: inferredMacroArch,
    };
  }

  return {
    ...ast,
    blocks: nextBlocks,
  };
}

/**
 * Deterministically applies one of the three RX 9070 XT 16G safety tiers to an existing workspace:
 * - Updates root hat `tier`
 * - Updates `latent_canvas_size` dimensions (when `followHardwareTier !== false`)
 * - Enforces `vae_unified_codec` locked 512/64 parameters
 * - On tiers with `defaultPixelUpscale === true`, inserts a pure-pixel `image_pixel_upscale`
 *   before `image_output_stage` if not already present (never inserting a second KSampler).
 */
export function applyHardwareTierToWorkspace(
  ast: ScratchWorkspaceAst,
  tier: HardwareTierId,
): ScratchWorkspaceAst {
  const expanded = expandWorkspaceMacros(ast);
  const rootHat = expanded.blocks[expanded.rootHatId];
  if (!rootHat) return expanded;

  const nextBlocks: Record<string, ScratchBlockNode> = { ...expanded.blocks };

  // Infer concrete model architecture
  let arch: ModelArch = rootHat.arch;
  const visited = new Set<string>();
  let cursor: string | undefined = expanded.rootHatId;
  const chainIds: string[] = [];
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const b: ScratchBlockNode | undefined = nextBlocks[cursor];
    if (!b) break;
    chainIds.push(b.id);
    if (!b.disabled) {
      if (b.kind === 'model_flux_loader') arch = 'flux';
      if (b.kind === 'model_krea2_loader') arch = 'krea2';
      if (b.kind === 'model_illustrious_loader') arch = 'illustrious';
    }
    cursor = b.nextId;
  }

  const defaults = resolveArchSamplingDefaults(arch, tier);

  nextBlocks[rootHat.id] = {
    ...rootHat,
    params: {
      ...rootHat.params,
      tier,
    },
  };

  let vaeId: string | undefined;
  let upscaleId: string | undefined;
  let outputId: string | undefined;

  for (const id of chainIds) {
    const node = nextBlocks[id];
    if (!node || node.disabled) continue;

    if (node.kind === 'latent_canvas_size' && node.params.followHardwareTier !== false) {
      nextBlocks[id] = {
        ...node,
        params: {
          ...node.params,
          width: defaults.width,
          height: defaults.height,
        },
      };
    } else if (node.kind === 'vae_unified_codec') {
      vaeId = id;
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
    } else if (node.kind === 'image_pixel_upscale') {
      upscaleId = id;
    } else if (node.kind === 'image_output_stage') {
      outputId = id;
    }
  }

  // Insert pure pixel upscale on safe/defaultPixelUpscale tiers if absent
  if (defaults.defaultPixelUpscale && !upscaleId && vaeId && outputId) {
    const vaeNode = nextBlocks[vaeId]!;
    const outNode = nextBlocks[outputId]!;
    if (vaeNode.nextId === outputId) {
      const generatedUpscaleId = nextBlocks.upscale_tier_auto
        ? `upscale_${tier}`
        : 'upscale_tier_auto';
      nextBlocks[generatedUpscaleId] = {
        id: generatedUpscaleId,
        kind: 'image_pixel_upscale',
        category: 'image_io',
        arch: 'universal',
        params: {
          mode: 'scale_by',
          upscaleMethod: 'lanczos',
          scaleBy: defaults.defaultPixelUpscaleFactor > 1 ? defaults.defaultPixelUpscaleFactor : 1.5,
          upscaleModelName:
            arch === 'illustrious' ? '4x-AnimeSharp.safetensors' : '4x-UltraSharp.safetensors',
        },
        inputs: { image_in: vaeId },
        nextId: outputId,
      };
      nextBlocks[vaeId] = {
        ...vaeNode,
        nextId: generatedUpscaleId,
      };
      nextBlocks[outputId] = {
        ...outNode,
        inputs: {
          ...outNode.inputs,
          image_in: generatedUpscaleId,
        },
      };
    }
  }

  return {
    ...expanded,
    blocks: nextBlocks,
  };
}
