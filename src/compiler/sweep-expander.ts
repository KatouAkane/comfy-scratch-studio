import {
  HARDWARE_TIER_PRESETS,
  MAX_BATCH_CELLS,
  SEED_DRAW_ALLOWED_COUNTS,
  inferWorkspaceChainArch,
  type BatchSweepCellSpec,
  type BatchSweepMode,
  type BatchSweepPlanRequest,
  type BatchSweepPromptVariantLegendEntry,
  type BlockParamValue,
  type HardwareTierId,
  type ModelArch,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
  type SeedDrawCount,
  type SweepAxisKind,
  type SweepAxisSpec,
} from '../shared/index.js';
import {
  DEFAULT_FALLBACK_SEED,
  KREA2_LOCKED_CFG,
  expandWorkspaceMacros,
  isHardwareTierId,
  resolveArchSamplingDefaults,
  resolveHardwareTierId,
} from './presets.js';
import { stripTransientWorkspaceFields, walkActiveStackIds } from './workspace-mutations.js';

export class SweepPlanError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = 'SweepPlanError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface ExpandedBatchSweepPlan {
  readonly mode: BatchSweepMode;
  readonly targetQueue: 'normal' | 'idle';
  readonly titleZh: string;
  readonly rows: number;
  readonly cols: number;
  readonly totalCells: number;
  readonly baseSeed: number;
  readonly baseArch: Exclude<ModelArch, 'universal'>;
  readonly baseTier: HardwareTierId;
  readonly xAxisKind?: SweepAxisKind;
  readonly yAxisKind?: SweepAxisKind;
  readonly xAxisLabelZh: string;
  readonly yAxisLabelZh?: string;
  readonly xHeaders: readonly string[];
  readonly yHeaders: readonly string[];
  readonly promptVariantLegend: readonly BatchSweepPromptVariantLegendEntry[];
  readonly cells: readonly BatchSweepCellSpec[];
  readonly generatePoster: boolean;
}

export interface ExpandBatchSweepOptions {
  readonly workspace: ScratchWorkspaceAst;
  readonly request: BatchSweepPlanRequest;
  readonly forbiddenSeeds?: ReadonlySet<number> | readonly number[];
  readonly randomSeedGenerator?: () => number;
  readonly nowIso?: string;
}

const VALID_AXIS_KINDS: ReadonlySet<SweepAxisKind> = new Set<SweepAxisKind>([
  'seed',
  'steps',
  'cfg',
  'denoise',
  'lora_strength',
  'controlnet_strength',
  'prompt_variant',
  'tier',
]);

export const SWEEP_AXIS_LABELS_ZH: Readonly<Record<SweepAxisKind, string>> = {
  seed: '随机种子 (Seed)',
  steps: '采样步数 (Steps)',
  cfg: '引导系数 (CFG)',
  denoise: '重绘幅度 (Denoise)',
  lora_strength: 'LoRA 权重',
  controlnet_strength: 'ControlNet 强度',
  prompt_variant: '提示词变体',
  tier: '硬件安全画幅档位',
};

const TIER_SHORT_ASCII: Readonly<Record<HardwareTierId, string>> = {
  safe_720p: '720P',
  balanced_864p: '864P',
  high_1080p: '1080P',
};

const TIER_SHORT_ZH: Readonly<Record<HardwareTierId, string>> = {
  safe_720p: '保底 720p',
  balanced_864p: '中档 864p',
  high_1080p: '高档 1080p',
};

const MAX_SEED_VALUE = 2_147_000_000;
const MAX_PROMPT_VARIANT_CHARS = 500;
const ASCII_PRINTABLE_RE = /^[\x20-\x7e]+$/;

function defaultRandomSeed(): number {
  return Math.floor(Math.random() * (MAX_SEED_VALUE - 10_000)) + 10_000;
}

function toForbiddenSet(input?: ReadonlySet<number> | readonly number[]): Set<number> {
  const out = new Set<number>();
  if (!input) return out;
  for (const raw of input) {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      out.add(Math.trunc(raw));
    }
  }
  return out;
}

function pickUniqueNonForbiddenSeed(
  forbidden: ReadonlySet<number>,
  used: Set<number>,
  randomSeedGenerator: () => number,
  fallbackBase: number,
): number {
  for (let attempt = 0; attempt < 96; attempt += 1) {
    const raw = randomSeedGenerator();
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const candidate = Math.max(1, Math.min(MAX_SEED_VALUE, Math.trunc(Math.abs(raw)) || 1));
      if (!forbidden.has(candidate) && !used.has(candidate)) {
        used.add(candidate);
        return candidate;
      }
    }
  }
  let deterministic = Math.max(1, Math.trunc(Math.abs(fallbackBase)) % MAX_SEED_VALUE) || 1;
  for (let step = 0; step < 10_000; step += 1) {
    deterministic = ((deterministic + 7919) % MAX_SEED_VALUE) + 1;
    if (!forbidden.has(deterministic) && !used.has(deterministic)) {
      used.add(deterministic);
      return deterministic;
    }
  }
  throw new SweepPlanError('E_SWEEP_SEED_EXHAUSTED', '无法派生可用且未禁用的随机种子，请手动指定 Seed。');
}

function isAllowedSeedDrawCount(value: unknown): value is SeedDrawCount {
  return (
    typeof value === 'number' &&
    (SEED_DRAW_ALLOWED_COUNTS as readonly number[]).includes(value)
  );
}

export function isValidSweepAxisKind(value: unknown): value is SweepAxisKind {
  return typeof value === 'string' && VALID_AXIS_KINDS.has(value as SweepAxisKind);
}

function cloneWorkspaceWithSingleBatch(
  ast: ScratchWorkspaceAst,
  updatedAt: string,
): ScratchWorkspaceAst {
  const blocks: Record<string, ScratchBlockNode> = {};
  for (const [id, block] of Object.entries(ast.blocks)) {
    const nextParams: Record<string, BlockParamValue> = { ...block.params };
    if (block.kind === 'latent_canvas_size') {
      // T016 Iron Law: Every single cell in a batch sweep MUST strictly enforce batch_size = 1.
      nextParams.batchSize = 1;
    }
    blocks[id] = {
      ...block,
      params: nextParams,
      inputs: { ...block.inputs },
    };
  }
  return {
    ...ast,
    blocks,
    detachedRootIds: [...ast.detachedRootIds],
    updatedAt,
  };
}

function getActiveChainBlocks(ast: ScratchWorkspaceAst): ScratchBlockNode[] {
  const ids = walkActiveStackIds(ast);
  const out: ScratchBlockNode[] = [];
  for (const id of ids) {
    const node = ast.blocks[id];
    if (node && !node.disabled) {
      out.push(node);
    }
  }
  return out;
}

function inferConcreteArch(ast: ScratchWorkspaceAst): Exclude<ModelArch, 'universal'> {
  const inferred = inferWorkspaceChainArch(ast);
  return inferred === 'illustrious' ? 'illustrious' : 'krea2';
}

function resolveCurrentWorkspaceTier(ast: ScratchWorkspaceAst): HardwareTierId {
  const rootHat = ast.blocks[ast.rootHatId];
  return resolveHardwareTierId(rootHat?.params.tier, 'balanced_864p');
}

function resolveCurrentWorkspaceSeed(
  ast: ScratchWorkspaceAst,
  forbidden: ReadonlySet<number>,
  randomSeedGenerator: () => number,
): number {
  const active = getActiveChainBlocks(ast);
  const sampler = active.find((b) => b.kind === 'sampler_single_pass');
  const rootHat = ast.blocks[ast.rootHatId];
  const rawSeed = sampler?.params.seed ?? rootHat?.params.seed;
  if (typeof rawSeed === 'number' && Number.isFinite(rawSeed) && Math.trunc(rawSeed) >= 0) {
    return Math.trunc(rawSeed);
  }
  const used = new Set<number>();
  return pickUniqueNonForbiddenSeed(forbidden, used, randomSeedGenerator, DEFAULT_FALLBACK_SEED);
}

interface NormalizedAxisEntry {
  readonly rawValue: number | string;
  readonly displayLabel: string;
  readonly asciiLabel: string;
  readonly legendEntry?: BatchSweepPromptVariantLegendEntry;
}

function formatFloatLabel(num: number): string {
  const rounded = Number(num.toFixed(2));
  return Number.isInteger(rounded) ? `${rounded}.0` : String(rounded);
}

function normalizeAxisEntries(
  axis: SweepAxisSpec,
  role: 'x' | 'y',
  activeBlocks: readonly ScratchBlockNode[],
  forbidden: ReadonlySet<number>,
  usedRandomSeeds: Set<number>,
  randomSeedGenerator: () => number,
): readonly NormalizedAxisEntry[] {
  if (!isValidSweepAxisKind(axis.kind)) {
    throw new SweepPlanError(
      'E_SWEEP_INVALID_AXIS',
      `不支持的参数扫描维度：${String(axis.kind)}。`,
    );
  }
  if (!Array.isArray(axis.values)) {
    throw new SweepPlanError(
      'E_SWEEP_INVALID_AXIS',
      `${role.toUpperCase()} 轴必须提供取值数组。`,
    );
  }
  const minValues = role === 'x' ? 2 : 1;
  if (axis.values.length < minValues || axis.values.length > 4) {
    throw new SweepPlanError(
      'E_SWEEP_AXIS_BOUNDS',
      `${role.toUpperCase()} 轴取值数量须在 ${minValues}～4 档之间（当前 ${axis.values.length} 档）。`,
    );
  }

  // Structural pre-checks for conditional axes
  if (axis.kind === 'denoise') {
    const hasImgOrInpaint = activeBlocks.some(
      (b) => b.kind === 'image_load_img2img' || b.kind === 'image_load_inpaint_mask',
    );
    if (!hasImgOrInpaint) {
      throw new SweepPlanError(
        'E_SWEEP_AXIS_REQUIREMENT',
        '重绘幅度（denoise）扫描要求主链包含启用态的「图生图参考图」或「局部重绘遮罩」积木。',
      );
    }
  }

  if (axis.kind === 'lora_strength') {
    const targetLora = axis.targetBlockId
      ? activeBlocks.find((b) => b.kind === 'lora_stack_item' && b.id === axis.targetBlockId)
      : activeBlocks.find((b) => b.kind === 'lora_stack_item');
    if (!targetLora) {
      throw new SweepPlanError(
        'E_SWEEP_AXIS_REQUIREMENT',
        axis.targetBlockId
          ? `主链未找到指定的启用态 LoRA 积木（${axis.targetBlockId}），无法扫描 LoRA 权重。`
          : 'LoRA 权重扫描要求主链至少包含一个启用态的 LoRA 积木。',
      );
    }
  }

  if (axis.kind === 'controlnet_strength') {
    const targetCn = axis.targetBlockId
      ? activeBlocks.find((b) => b.kind === 'controlnet_guidance' && b.id === axis.targetBlockId)
      : activeBlocks.find((b) => b.kind === 'controlnet_guidance');
    if (!targetCn) {
      throw new SweepPlanError(
        'E_SWEEP_AXIS_REQUIREMENT',
        axis.targetBlockId
          ? `主链未找到指定的启用态 ControlNet 积木（${axis.targetBlockId}），无法扫描 ControlNet 强度。`
          : 'ControlNet 强度扫描要求主链至少包含一个启用态的 ControlNet 控图积木。',
      );
    }
  }

  if (axis.kind === 'prompt_variant') {
    const hasPos = activeBlocks.some((b) => b.kind === 'prompt_positive');
    if (!hasPos) {
      throw new SweepPlanError(
        'E_SWEEP_AXIS_REQUIREMENT',
        '提示词变体扫描要求主链包含启用态的正向提示词积木。',
      );
    }
    if (
      axis.promptVariantMode === 'replace_segment' &&
      (!axis.promptReplaceTarget || !axis.promptReplaceTarget.trim())
    ) {
      throw new SweepPlanError(
        'E_SWEEP_AXIS_REQUIREMENT',
        '片段替换模式（replace_segment）必须指定待替换的原词片段 promptReplaceTarget。',
      );
    }
  }

  const normalized: NormalizedAxisEntry[] = [];
  for (let i = 0; i < axis.values.length; i += 1) {
    const raw = axis.values[i];
    switch (axis.kind) {
      case 'seed': {
        let seedNum: number;
        if (typeof raw === 'string' && raw.trim().toLowerCase() === 'random') {
          seedNum = pickUniqueNonForbiddenSeed(
            forbidden,
            usedRandomSeeds,
            randomSeedGenerator,
            DEFAULT_FALLBACK_SEED + i * 1013,
          );
        } else {
          const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
          if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0 || parsed > MAX_SEED_VALUE) {
            throw new SweepPlanError(
              'E_SWEEP_INVALID_VALUE',
              `${role.toUpperCase()} 轴第 ${i + 1} 档 Seed（${String(raw)}）非法，须为 0～${MAX_SEED_VALUE} 的整数或 "random"。`,
            );
          }
          seedNum = Math.trunc(parsed);
          usedRandomSeeds.add(seedNum);
        }
        normalized.push({
          rawValue: seedNum,
          displayLabel: `#${seedNum}`,
          asciiLabel: `Seed=${seedNum}`,
        });
        break;
      }
      case 'steps': {
        const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
        if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 4 || parsed > 60) {
          throw new SweepPlanError(
            'E_SWEEP_INVALID_VALUE',
            `${role.toUpperCase()} 轴第 ${i + 1} 档步数（${String(raw)}）超出受控范围，须为 4～60 的整数。`,
          );
        }
        const steps = Math.trunc(parsed);
        normalized.push({
          rawValue: steps,
          displayLabel: `${steps} 步`,
          asciiLabel: `Steps=${steps}`,
        });
        break;
      }
      case 'cfg': {
        const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
        if (!Number.isFinite(parsed) || parsed < 1.0 || parsed > 15.0) {
          throw new SweepPlanError(
            'E_SWEEP_INVALID_VALUE',
            `${role.toUpperCase()} 轴第 ${i + 1} 档 CFG（${String(raw)}）超出受控范围，须在 1.0～15.0 之间。`,
          );
        }
        const cfg = Number(parsed.toFixed(2));
        const txt = formatFloatLabel(cfg);
        normalized.push({
          rawValue: cfg,
          displayLabel: `CFG ${txt}`,
          asciiLabel: `CFG=${txt}`,
        });
        break;
      }
      case 'denoise': {
        const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
        if (!Number.isFinite(parsed) || parsed < 0.1 || parsed > 1.0) {
          throw new SweepPlanError(
            'E_SWEEP_INVALID_VALUE',
            `${role.toUpperCase()} 轴第 ${i + 1} 档重绘幅度（${String(raw)}）超出受控范围，须在 0.10～1.00 之间。`,
          );
        }
        const denoise = Number(parsed.toFixed(2));
        const txt = denoise.toFixed(2);
        normalized.push({
          rawValue: denoise,
          displayLabel: `重绘 ${txt}`,
          asciiLabel: `Den=${txt}`,
        });
        break;
      }
      case 'lora_strength': {
        const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
        if (!Number.isFinite(parsed) || parsed < 0.0 || parsed > 1.5) {
          throw new SweepPlanError(
            'E_SWEEP_INVALID_VALUE',
            `${role.toUpperCase()} 轴第 ${i + 1} 档 LoRA 权重（${String(raw)}）超出受控范围，须在 0.0～1.5 之间。`,
          );
        }
        const weight = Number(parsed.toFixed(2));
        const txt = formatFloatLabel(weight);
        normalized.push({
          rawValue: weight,
          displayLabel: `LoRA ${txt}`,
          asciiLabel: `LoRA=${txt}`,
        });
        break;
      }
      case 'controlnet_strength': {
        const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
        if (!Number.isFinite(parsed) || parsed < 0.0 || parsed > 1.5) {
          throw new SweepPlanError(
            'E_SWEEP_INVALID_VALUE',
            `${role.toUpperCase()} 轴第 ${i + 1} 档 ControlNet 强度（${String(raw)}）超出受控范围，须在 0.0～1.5 之间。`,
          );
        }
        const strength = Number(parsed.toFixed(2));
        const txt = formatFloatLabel(strength);
        normalized.push({
          rawValue: strength,
          displayLabel: `CN ${txt}`,
          asciiLabel: `CN=${txt}`,
        });
        break;
      }
      case 'prompt_variant': {
        const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : String(raw ?? '').trim();
        if (!text || text.length > MAX_PROMPT_VARIANT_CHARS) {
          throw new SweepPlanError(
            'E_SWEEP_INVALID_VALUE',
            `${role.toUpperCase()} 轴第 ${i + 1} 档提示词变体不能为空且不超过 ${MAX_PROMPT_VARIANT_CHARS} 字符。`,
          );
        }
        const codePrefix = role === 'x' ? 'V' : 'YV';
        const code = `${codePrefix}${i + 1}`;
        const isShortCleanAscii = ASCII_PRINTABLE_RE.test(text) && text.length <= 16;
        const asciiLabel = isShortCleanAscii ? text : code;
        const displayLabel = text.length > 18 ? `${code}: ${text.slice(0, 16)}…` : text;
        normalized.push({
          rawValue: text,
          displayLabel,
          asciiLabel,
          legendEntry: {
            code: isShortCleanAscii ? code : code,
            axis: role,
            text,
          },
        });
        break;
      }
      case 'tier': {
        const rawStr = typeof raw === 'string' ? raw.trim() : '';
        if (!isHardwareTierId(rawStr)) {
          throw new SweepPlanError(
            'E_SWEEP_INVALID_VALUE',
            `${role.toUpperCase()} 轴第 ${i + 1} 档画幅档位（${String(raw)}）非法，仅允许 safe_720p / balanced_864p / high_1080p。`,
          );
        }
        normalized.push({
          rawValue: rawStr,
          displayLabel: TIER_SHORT_ZH[rawStr],
          asciiLabel: `Tier=${TIER_SHORT_ASCII[rawStr]}`,
        });
        break;
      }
    }
  }
  return normalized;
}

function applyAxisValueToWorkspace(
  ast: ScratchWorkspaceAst,
  axis: SweepAxisSpec,
  value: number | string,
  arch: Exclude<ModelArch, 'universal'>,
): ScratchWorkspaceAst {
  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  const activeIds = walkActiveStackIds(ast);
  const activeBlocks = activeIds
    .map((id) => nextBlocks[id])
    .filter((b): b is ScratchBlockNode => Boolean(b && !b.disabled));

  switch (axis.kind) {
    case 'seed': {
      const seedNum = Math.max(0, Math.trunc(Number(value)));
      for (const b of activeBlocks) {
        if (b.kind === 'sampler_single_pass' || b.kind === 'hat_workflow_entry') {
          nextBlocks[b.id] = {
            ...b,
            params: { ...b.params, seed: seedNum },
          };
        }
      }
      break;
    }
    case 'steps': {
      const steps = Math.trunc(Number(value));
      for (const b of activeBlocks) {
        if (b.kind === 'sampler_single_pass') {
          nextBlocks[b.id] = {
            ...b,
            params: { ...b.params, steps },
          };
        }
      }
      break;
    }
    case 'cfg': {
      const cfg = Number(Number(value).toFixed(2));
      for (const b of activeBlocks) {
        if (b.kind === 'sampler_single_pass') {
          const nextParams: Record<string, BlockParamValue> = {
            ...b.params,
            cfg,
          };
          // §12.2: When Krea 2 unlocks CFG > 1.0 in X/Y sweep, explicitly set cfgExpertUnlocked: true
          // so pure txt2img gets WARN while large/unknown-mask inpaint is STILL statically BLOCKED by Redline 3!
          if (arch === 'krea2' && cfg > KREA2_LOCKED_CFG + 1e-6) {
            nextParams.cfgExpertUnlocked = true;
          }
          nextBlocks[b.id] = {
            ...b,
            params: nextParams,
          };
        }
      }
      break;
    }
    case 'denoise': {
      const denoise = Number(Number(value).toFixed(2));
      for (const b of activeBlocks) {
        if (b.kind === 'sampler_single_pass' || b.kind === 'image_load_img2img') {
          nextBlocks[b.id] = {
            ...b,
            params: { ...b.params, denoise },
          };
        }
      }
      break;
    }
    case 'lora_strength': {
      const weight = Number(Number(value).toFixed(2));
      const target = axis.targetBlockId
        ? activeBlocks.find((b) => b.kind === 'lora_stack_item' && b.id === axis.targetBlockId)
        : activeBlocks.find((b) => b.kind === 'lora_stack_item');
      if (target) {
        nextBlocks[target.id] = {
          ...target,
          params: {
            ...target.params,
            strengthModel: weight,
            strengthClip: weight,
          },
        };
      }
      break;
    }
    case 'controlnet_strength': {
      const strength = Number(Number(value).toFixed(2));
      const target = axis.targetBlockId
        ? activeBlocks.find((b) => b.kind === 'controlnet_guidance' && b.id === axis.targetBlockId)
        : activeBlocks.find((b) => b.kind === 'controlnet_guidance');
      if (target) {
        nextBlocks[target.id] = {
          ...target,
          params: {
            ...target.params,
            strength,
          },
        };
      }
      break;
    }
    case 'prompt_variant': {
      const variant = String(value).trim();
      const mode = axis.promptVariantMode ?? 'append_suffix';
      const replaceTarget = axis.promptReplaceTarget?.trim() ?? '';
      const posBlock = activeBlocks.find((b) => b.kind === 'prompt_positive');
      if (posBlock) {
        const prevText = typeof posBlock.params.text === 'string' ? posBlock.params.text : '';
        const prevTags = Array.isArray(posBlock.params.tags)
          ? posBlock.params.tags.filter((t): t is string => typeof t === 'string')
          : [];
        let nextText = prevText;
        let nextTags = prevTags;

        if (mode === 'replace_segment' && replaceTarget) {
          const escaped = replaceTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp(escaped, 'gi');
          nextText = prevText.replace(re, variant);
          if (prevTags.length > 0) {
            nextTags = prevTags.map((t) => t.replace(re, variant));
          }
          if (nextText === prevText && nextTags.every((t, idx) => t === prevTags[idx])) {
            nextText = prevText.trim() ? `${prevText.trim()}, ${variant}` : variant;
          }
        } else {
          nextText = prevText.trim() ? `${prevText.trim()}, ${variant}` : variant;
        }

        const nextParams: Record<string, BlockParamValue> = {
          ...posBlock.params,
          text: nextText,
        };
        if (Array.isArray(posBlock.params.tags)) {
          nextParams.tags = nextTags;
        }
        nextBlocks[posBlock.id] = {
          ...posBlock,
          params: nextParams,
        };
      }
      break;
    }
    case 'tier': {
      const tier = value as HardwareTierId;
      const defaults = resolveArchSamplingDefaults(arch, tier);
      const rootHat = nextBlocks[ast.rootHatId];
      if (rootHat) {
        nextBlocks[rootHat.id] = {
          ...rootHat,
          params: {
            ...rootHat.params,
            tier,
          },
        };
      }
      // NOTE: Intentionally do NOT touch `vae_unified_codec` here so any Redline 1 violation
      // present on the user's canvas is NEVER silently masked during tier sweep preflight!
      let vaeId: string | undefined;
      let upscaleId: string | undefined;
      let outputId: string | undefined;
      for (const b of activeBlocks) {
        if (b.kind === 'latent_canvas_size') {
          nextBlocks[b.id] = {
            ...b,
            params: {
              ...b.params,
              followHardwareTier: true,
              width: defaults.width,
              height: defaults.height,
              batchSize: 1,
            },
          };
        } else if (b.kind === 'vae_unified_codec') {
          vaeId = b.id;
        } else if (b.kind === 'image_pixel_upscale') {
          upscaleId = b.id;
        } else if (b.kind === 'image_output_stage') {
          outputId = b.id;
        }
      }
      if (defaults.defaultPixelUpscale && !upscaleId && vaeId && outputId) {
        const vaeNode = nextBlocks[vaeId]!;
        const outNode = nextBlocks[outputId]!;
        if (vaeNode.nextId === outputId) {
          const genId = nextBlocks.upscale_tier_auto ? `upscale_sweep_${tier}` : 'upscale_tier_auto';
          nextBlocks[genId] = {
            id: genId,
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
          nextBlocks[vaeId] = { ...vaeNode, nextId: genId };
          nextBlocks[outputId] = {
            ...outNode,
            inputs: { ...outNode.inputs, image_in: genId },
          };
        }
      }
      break;
    }
  }

  return {
    ...ast,
    blocks: nextBlocks,
  };
}

function lockCellSeed(ast: ScratchWorkspaceAst, seed: number): ScratchWorkspaceAst {
  const normalized = Math.max(0, Math.trunc(seed));
  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  const activeIds = walkActiveStackIds(ast);
  for (const id of activeIds) {
    const b = nextBlocks[id];
    if (!b || b.disabled) continue;
    if (b.kind === 'sampler_single_pass' || b.kind === 'hat_workflow_entry') {
      nextBlocks[id] = {
        ...b,
        params: {
          ...b.params,
          seed: normalized,
        },
      };
    }
  }
  return {
    ...ast,
    blocks: nextBlocks,
  };
}

/**
 * Expands a `seed_draw` (2 / 4 / 8) or `xy_grid` (X: 2..4 × Y: 1..4, <= 16 cells) batch request
 * into deterministic single-image (`batch_size = 1`) cell specifications with zero side effects.
 */
export function expandBatchSweepPlan(options: ExpandBatchSweepOptions): ExpandedBatchSweepPlan {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const forbidden = toForbiddenSet(options.forbiddenSeeds);
  const randomSeedGenerator = options.randomSeedGenerator ?? defaultRandomSeed;
  const targetQueue: 'normal' | 'idle' = options.request.targetQueue === 'idle' ? 'idle' : 'normal';
  const generatePoster = options.request.generatePoster !== false;

  const expandedBase = cloneWorkspaceWithSingleBatch(
    expandWorkspaceMacros(options.workspace),
    nowIso,
  );
  const activeBlocks = getActiveChainBlocks(expandedBase);
  const baseArch = inferConcreteArch(expandedBase);
  const baseTier = resolveCurrentWorkspaceTier(expandedBase);

  const hasExplicitBaseSeed =
    typeof options.request.baseSeed === 'number' &&
    Number.isFinite(options.request.baseSeed) &&
    Math.trunc(options.request.baseSeed) >= 0;

  if (options.request.mode === 'seed_draw') {
    const rawCount = options.request.seedDrawCount ?? 4;
    if (!isAllowedSeedDrawCount(rawCount)) {
      throw new SweepPlanError(
        'E_SWEEP_INVALID_COUNT',
        `Seed 串行连抽仅支持 2、4 或 8 张（收到：${String(rawCount)}）。`,
      );
    }

    const usedSeeds = new Set<number>();
    const seeds: number[] = [];
    if (hasExplicitBaseSeed) {
      const explicit = Math.trunc(options.request.baseSeed!);
      if (!forbidden.has(explicit)) {
        usedSeeds.add(explicit);
        seeds.push(explicit);
      }
    }
    while (seeds.length < rawCount) {
      seeds.push(
        pickUniqueNonForbiddenSeed(
          forbidden,
          usedSeeds,
          randomSeedGenerator,
          DEFAULT_FALLBACK_SEED + seeds.length * 4099,
        ),
      );
    }

    const cols = rawCount === 8 ? 4 : 2;
    const rows = rawCount === 2 ? 1 : 2;
    const baseSeed = seeds[0]!;
    const cells: BatchSweepCellSpec[] = [];

    for (let idx = 0; idx < seeds.length; idx += 1) {
      const seed = seeds[idx]!;
      const row = Math.floor(idx / cols);
      const col = idx % cols;
      const cellAst = lockCellSeed(cloneWorkspaceWithSingleBatch(expandedBase, nowIso), seed);
      cells.push({
        cellIndex: idx,
        row,
        col,
        xLabel: `#${seed}`,
        xAxisLabelAscii: `Seed=${seed}`,
        xRawValue: seed,
        seed,
        arch: baseArch,
        tier: baseTier,
        summaryZh: `第 ${idx + 1}/${rawCount} 张 · Seed #${seed} · ${HARDWARE_TIER_PRESETS[baseTier].labelZh}`,
        workspace: stripTransientWorkspaceFields(cellAst, {
          forceReviewFirst: false,
          updatedAt: nowIso,
        }),
      });
    }

    const xHeaders = Array.from({ length: cols }, (_, c) =>
      rows === 1 ? `Seed=${seeds[c]}` : `Col ${c + 1}`,
    );
    const yHeaders = rows > 1 ? Array.from({ length: rows }, (_, r) => `Row ${r + 1}`) : [];

    return {
      mode: 'seed_draw',
      targetQueue,
      titleZh: options.request.titleZh?.trim().slice(0, 48) || `Seed ${rawCount} 连抽（串行安全）`,
      rows,
      cols,
      totalCells: cells.length,
      baseSeed,
      baseArch,
      baseTier,
      xAxisKind: 'seed',
      xAxisLabelZh: `随机种子 ${rawCount} 连抽`,
      xHeaders,
      yHeaders,
      promptVariantLegend: [],
      cells,
      generatePoster,
    };
  }

  if (options.request.mode !== 'xy_grid') {
    throw new SweepPlanError(
      'E_SWEEP_INVALID_MODE',
      `不支持的批次模式：${String(options.request.mode)}，仅允许 seed_draw 或 xy_grid。`,
    );
  }

  const xAxis = options.request.xAxis;
  if (!xAxis) {
    throw new SweepPlanError('E_SWEEP_MISSING_AXIS', 'X/Y 参数对比网格必须配置 X 轴（xAxis）。');
  }

  const yAxis =
    options.request.yAxis && options.request.yAxis.values.length > 0
      ? options.request.yAxis
      : undefined;

  if (yAxis && xAxis.kind === yAxis.kind) {
    const distinctTargets =
      (xAxis.kind === 'lora_strength' || xAxis.kind === 'controlnet_strength') &&
      Boolean(xAxis.targetBlockId && yAxis.targetBlockId && xAxis.targetBlockId !== yAxis.targetBlockId);
    if (!distinctTargets) {
      throw new SweepPlanError(
        'E_SWEEP_DUPLICATE_AXIS',
        `X 轴与 Y 轴不能重复选择同一参数维度（${SWEEP_AXIS_LABELS_ZH[xAxis.kind]}）。`,
      );
    }
  }

  const usedRandomSeeds = new Set<number>();
  const xEntries = normalizeAxisEntries(
    xAxis,
    'x',
    activeBlocks,
    forbidden,
    usedRandomSeeds,
    randomSeedGenerator,
  );
  const yEntries = yAxis
    ? normalizeAxisEntries(yAxis, 'y', activeBlocks, forbidden, usedRandomSeeds, randomSeedGenerator)
    : null;

  const cols = xEntries.length;
  const rows = yEntries ? yEntries.length : 1;
  const totalCells = rows * cols;
  if (totalCells > MAX_BATCH_CELLS) {
    throw new SweepPlanError(
      'E_SWEEP_CELL_LIMIT',
      `网格总格数（${rows} × ${cols} = ${totalCells}）超出单批安全上限 ${MAX_BATCH_CELLS} 格。`,
    );
  }

  const baseSeed = hasExplicitBaseSeed
    ? Math.trunc(options.request.baseSeed!)
    : resolveCurrentWorkspaceSeed(expandedBase, forbidden, randomSeedGenerator);

  const promptVariantLegend: BatchSweepPromptVariantLegendEntry[] = [];
  for (const e of xEntries) {
    if (e.legendEntry) promptVariantLegend.push(e.legendEntry);
  }
  if (yEntries) {
    for (const e of yEntries) {
      if (e.legendEntry) promptVariantLegend.push(e.legendEntry);
    }
  }

  const cells: BatchSweepCellSpec[] = [];
  let cellIndex = 0;

  for (let r = 0; r < rows; r += 1) {
    const yEntry = yEntries ? yEntries[r]! : undefined;
    for (let c = 0; c < cols; c += 1) {
      const xEntry = xEntries[c]!;

      // Lock control-variable baseSeed first so all cells share the exact same seed unless an axis is 'seed'
      let cellAst = lockCellSeed(cloneWorkspaceWithSingleBatch(expandedBase, nowIso), baseSeed);
      cellAst = applyAxisValueToWorkspace(cellAst, xAxis, xEntry.rawValue, baseArch);
      if (yAxis && yEntry) {
        cellAst = applyAxisValueToWorkspace(cellAst, yAxis, yEntry.rawValue, baseArch);
      }

      // Re-clamp batchSize = 1 defensively after any axis mutation
      cellAst = cloneWorkspaceWithSingleBatch(cellAst, nowIso);

      const cellSeed =
        xAxis.kind === 'seed'
          ? Math.trunc(Number(xEntry.rawValue))
          : yAxis?.kind === 'seed' && yEntry
            ? Math.trunc(Number(yEntry.rawValue))
            : baseSeed;

      const cellTier = resolveCurrentWorkspaceTier(cellAst);
      const cellArch = inferConcreteArch(cellAst);
      const summaryParts = [
        yEntry ? `Y:${yEntry.displayLabel}` : null,
        `X:${xEntry.displayLabel}`,
        `Seed #${cellSeed}`,
      ].filter(Boolean);

      cells.push({
        cellIndex,
        row: r,
        col: c,
        xLabel: xEntry.displayLabel,
        ...(yEntry ? { yLabel: yEntry.displayLabel } : {}),
        xAxisLabelAscii: xEntry.asciiLabel,
        ...(yEntry ? { yAxisLabelAscii: yEntry.asciiLabel } : {}),
        xRawValue: xEntry.rawValue,
        ...(yEntry ? { yRawValue: yEntry.rawValue } : {}),
        seed: cellSeed,
        arch: cellArch,
        tier: cellTier,
        summaryZh: summaryParts.join(' · '),
        workspace: stripTransientWorkspaceFields(cellAst, {
          forceReviewFirst: false,
          updatedAt: nowIso,
        }),
      });
      cellIndex += 1;
    }
  }

  const xAxisLabelZh = xAxis.labelZh?.trim() || SWEEP_AXIS_LABELS_ZH[xAxis.kind];
  const yAxisLabelZh = yAxis ? yAxis.labelZh?.trim() || SWEEP_AXIS_LABELS_ZH[yAxis.kind] : undefined;
  const defaultTitle = yAxisLabelZh
    ? `X/Y 网格：${xAxisLabelZh} × ${yAxisLabelZh}`
    : `参数扫描：${xAxisLabelZh} (${cols} 档)`;

  return {
    mode: 'xy_grid',
    targetQueue,
    titleZh: options.request.titleZh?.trim().slice(0, 48) || defaultTitle,
    rows,
    cols,
    totalCells,
    baseSeed,
    baseArch,
    baseTier,
    xAxisKind: xAxis.kind,
    ...(yAxis ? { yAxisKind: yAxis.kind } : {}),
    xAxisLabelZh,
    ...(yAxisLabelZh ? { yAxisLabelZh } : {}),
    xHeaders: xEntries.map((e) => e.asciiLabel),
    yHeaders: yEntries ? yEntries.map((e) => e.asciiLabel) : [],
    promptVariantLegend,
    cells,
    generatePoster,
  };
}
