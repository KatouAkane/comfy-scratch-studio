import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  applyHardwareTierToWorkspace,
  compileWorkspaceAst,
  HARDWARE_TIER_PRESETS,
  isHardwareTierId,
  isQuickStylePresetId,
  resolveHardwareTierId,
} from '../compiler/index.js';
import {
  inferWorkspaceChainArch,
  QUICK_STYLE_PRESETS,
  type BlockParamValue,
  type CustomStylePresetRecord,
  type ExecutionGateMode,
  type HardwareTierId,
  type ModelArch,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../shared/index.js';

export const MAX_CUSTOM_PRESETS = 48;
export const CUSTOM_PRESETS_FILENAME = 'custom-presets.json';

interface StoredPresetsFileV1 {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly presets: readonly CustomStylePresetRecord[];
}

export class PresetLibraryError extends Error {
  readonly code:
    | 'E_PRESET_INVALID_INPUT'
    | 'E_PRESET_BUILTIN_PROTECTED'
    | 'E_PRESET_NOT_FOUND'
    | 'E_PRESET_LIMIT_EXCEEDED';
  readonly status: number;

  constructor(
    code: PresetLibraryError['code'],
    message: string,
    status = 400,
  ) {
    super(message);
    this.name = 'PresetLibraryError';
    this.code = code;
    this.status = status;
  }
}

function slugifyPresetId(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/^custom_+/i, '')
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  if (ascii.length >= 2) {
    return `custom_${ascii}`;
  }
  return `custom_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
}

function stripTransientBlockFields(ast: ScratchWorkspaceAst, presetId: string): ScratchWorkspaceAst {
  const blocks: Record<string, ScratchBlockNode> = {};
  for (const [id, block] of Object.entries(ast.blocks)) {
    const cleanedParams: Record<string, BlockParamValue> = {};
    for (const [k, v] of Object.entries(block.params)) {
      if (
        k === 'maskFrozenPath' ||
        k === 'imageFrozenPath' ||
        k === 'maskMeasuredSource' ||
        k === 'maskFingerprint' ||
        k === 'expectedLoraSha256'
      ) {
        continue;
      }
      cleanedParams[k] = v;
    }
    if (id === ast.rootHatId) {
      cleanedParams.presetId = presetId;
      cleanedParams.gateMode = 'review_first';
    }
    blocks[id] = {
      ...block,
      params: cleanedParams,
    };
  }
  return {
    ...ast,
    workspaceId: `ws_${presetId}`,
    gateMode: 'review_first',
    blocks,
    updatedAt: new Date().toISOString(),
  };
}

function buildAutoSummaryZh(
  ast: ScratchWorkspaceAst,
  arch: Exclude<ModelArch, 'universal'>,
  tier: HardwareTierId,
  loraNames: readonly string[],
): string {
  const tierDefaults =
    arch === 'illustrious'
      ? HARDWARE_TIER_PRESETS[tier].illustrious
      : HARDWARE_TIER_PRESETS[tier].krea2;
  const blocks = Object.values(ast.blocks);
  const sampler = blocks.find((b) => b.kind === 'sampler_single_pass' && !b.disabled);
  const latent = blocks.find((b) => b.kind === 'latent_canvas_size' && !b.disabled);
  const steps = typeof sampler?.params.steps === 'number' ? sampler.params.steps : tierDefaults.steps;
  const w = typeof latent?.params.width === 'number' ? latent.params.width : tierDefaults.width;
  const h = typeof latent?.params.height === 'number' ? latent.params.height : tierDefaults.height;
  const archLabel = arch === 'krea2' ? 'Krea 2' : 'Illustrious';
  const tierShort =
    tier === 'safe_720p' ? '保底档' : tier === 'high_1080p' ? '高档' : '中档';
  const loraSuffix =
    loraNames.length > 0
      ? ` · LoRA: ${loraNames.map((n) => n.replace(/\.safetensors$/i, '')).slice(0, 2).join('+')}`
      : '';
  return `${archLabel} · ${tierShort} ${w}×${h} · ${steps} 步${loraSuffix}`;
}

export interface PresetLibraryOptions {
  readonly resolveSharedDir: () => Promise<string> | string;
  readonly now?: () => number;
}

export class PresetLibrary {
  private readonly resolveSharedDirFn: () => Promise<string> | string;
  private readonly now: () => number;
  private loadedFromPath: string | null = null;
  private presets: CustomStylePresetRecord[] = [];
  private mutexChain: Promise<void> = Promise.resolve();

  constructor(options: PresetLibraryOptions) {
    this.resolveSharedDirFn = options.resolveSharedDir;
    this.now = options.now ?? (() => Date.now());
  }

  private async getStorageFilePath(): Promise<string> {
    const sharedDir = (await this.resolveSharedDirFn()).trim();
    if (!sharedDir) {
      throw new PresetLibraryError('E_PRESET_INVALID_INPUT', '未配置有效的 ComfyUI-Shared 目录，无法读写自定义模板。');
    }
    return path.join(path.resolve(sharedDir), 'templates', CUSTOM_PRESETS_FILENAME);
  }

  private async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.mutexChain;
    this.mutexChain = prev.then(() => next, () => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async ensureLoadedUnlocked(): Promise<string> {
    const filePath = await this.getStorageFilePath();
    if (this.loadedFromPath === filePath) {
      return filePath;
    }
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredPresetsFileV1>;
      if (Array.isArray(parsed.presets)) {
        this.presets = parsed.presets.filter(
          (item): item is CustomStylePresetRecord =>
            Boolean(
              item &&
                typeof item === 'object' &&
                typeof item.presetId === 'string' &&
                item.presetId.startsWith('custom_') &&
                typeof item.labelZh === 'string' &&
                (item.arch === 'krea2' || item.arch === 'illustrious') &&
                item.workspace &&
                typeof item.workspace === 'object',
            ),
        );
      } else {
        this.presets = [];
      }
    } catch {
      this.presets = [];
    }
    this.loadedFromPath = filePath;
    return filePath;
  }

  private async persistUnlocked(filePath: string): Promise<void> {
    const dir = path.dirname(filePath);
    await mkdir(dir, { recursive: true });
    const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
    const payload: StoredPresetsFileV1 = {
      schemaVersion: 1,
      updatedAt: new Date(this.now()).toISOString(),
      presets: this.presets,
    };
    try {
      await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await rename(tempPath, filePath);
    } catch (err) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  getCachedList(): readonly CustomStylePresetRecord[] {
    return [...this.presets];
  }

  async listPresets(): Promise<readonly CustomStylePresetRecord[]> {
    return await this.runExclusive(async () => {
      await this.ensureLoadedUnlocked();
      return [...this.presets];
    });
  }

  async findPreset(idOrTitle: string): Promise<CustomStylePresetRecord | null> {
    const query = idOrTitle.trim();
    if (!query) return null;
    const list = await this.listPresets();
    const byId = list.find((p) => p.presetId === query);
    if (byId) return byId;
    const lower = query.toLowerCase();
    return (
      list.find((p) => p.labelZh.trim().toLowerCase() === lower) ??
      list.find((p) => p.presetId.toLowerCase() === `custom_${lower}`) ??
      null
    );
  }

  async savePreset(params: {
    readonly workspace: ScratchWorkspaceAst;
    readonly labelZh: string;
    readonly summaryZh?: string;
    readonly presetId?: string;
  }): Promise<{
    readonly preset: CustomStylePresetRecord;
    readonly created: boolean;
    readonly allPresets: readonly CustomStylePresetRecord[];
  }> {
    const labelZh = params.labelZh.trim().slice(0, 48);
    if (!labelZh) {
      throw new PresetLibraryError('E_PRESET_INVALID_INPUT', '模板名称（labelZh）不能为空。');
    }
    if (params.presetId && isQuickStylePresetId(params.presetId.trim())) {
      throw new PresetLibraryError(
        'E_PRESET_BUILTIN_PROTECTED',
        `内置系统预设「${params.presetId}」受保护不可覆盖，请使用自定义名称保存。`,
      );
    }

    const compiled = compileWorkspaceAst(params.workspace);
    if (!compiled.ok) {
      throw new PresetLibraryError(
        'E_PRESET_INVALID_INPUT',
        `当前画布存在未解决的编译或硬件红线错误，请先修复后再存为模板：${compiled.summaryZh}`,
      );
    }
    const rawArch = inferWorkspaceChainArch(params.workspace);
    const arch: Exclude<ModelArch, 'universal'> =
      rawArch === 'illustrious' || compiled.arch === 'illustrious' ? 'illustrious' : 'krea2';
    const defaultTier = resolveHardwareTierId(
      params.workspace.blocks[params.workspace.rootHatId]?.params.tier,
      'balanced_864p',
    );
    const loraNames = Object.values(params.workspace.blocks)
      .filter((b) => b.kind === 'lora_stack_item' && !b.disabled)
      .map((b) => String(b.params.loraName ?? '').trim())
      .filter(Boolean);

    return await this.runExclusive(async () => {
      const filePath = await this.ensureLoadedUnlocked();
      const nowIso = new Date(this.now()).toISOString();

      const explicitId = params.presetId?.trim() ? slugifyPresetId(params.presetId) : '';
      const existingIdx = explicitId
        ? this.presets.findIndex((p) => p.presetId === explicitId)
        : this.presets.findIndex((p) => p.labelZh.trim().toLowerCase() === labelZh.toLowerCase());

      if (existingIdx < 0 && this.presets.length >= MAX_CUSTOM_PRESETS) {
        throw new PresetLibraryError(
          'E_PRESET_LIMIT_EXCEEDED',
          `自定义模板数量已达上限（${MAX_CUSTOM_PRESETS} 个），请先删除不再使用的旧模板。`,
        );
      }

      let targetId =
        existingIdx >= 0
          ? this.presets[existingIdx]!.presetId
          : explicitId || slugifyPresetId(labelZh);

      if (existingIdx < 0 && this.presets.some((p) => p.presetId === targetId)) {
        targetId = `${targetId}_${randomUUID().slice(0, 4)}`;
      }

      const sanitizedWorkspace = stripTransientBlockFields(
        {
          ...params.workspace,
          title: labelZh,
        },
        targetId,
      );
      const summaryZh =
        params.summaryZh?.trim().slice(0, 96) ||
        buildAutoSummaryZh(sanitizedWorkspace, arch, defaultTier, loraNames);

      const record: CustomStylePresetRecord = {
        presetId: targetId,
        labelZh,
        summaryZh,
        arch,
        defaultTier,
        loraNames,
        createdAt: existingIdx >= 0 ? this.presets[existingIdx]!.createdAt : nowIso,
        updatedAt: nowIso,
        workspace: sanitizedWorkspace,
      };

      const created = existingIdx < 0;
      if (existingIdx >= 0) {
        this.presets[existingIdx] = record;
      } else {
        this.presets.push(record);
      }

      await this.persistUnlocked(filePath);
      return {
        preset: record,
        created,
        allPresets: [...this.presets],
      };
    });
  }

  async deletePreset(presetIdOrTitle: string): Promise<{
    readonly deleted: CustomStylePresetRecord;
    readonly allPresets: readonly CustomStylePresetRecord[];
  }> {
    const target = presetIdOrTitle.trim();
    if (!target) {
      throw new PresetLibraryError('E_PRESET_INVALID_INPUT', '请指定要删除的自定义模板 ID 或名称。');
    }
    if (
      isQuickStylePresetId(target) ||
      Object.values(QUICK_STYLE_PRESETS).some((m) => m.labelZh === target)
    ) {
      throw new PresetLibraryError(
        'E_PRESET_BUILTIN_PROTECTED',
        '内置官方基线预设受系统保护，不支持删除。',
      );
    }

    return await this.runExclusive(async () => {
      const filePath = await this.ensureLoadedUnlocked();
      const lower = target.toLowerCase();
      const idx = this.presets.findIndex(
        (p) => p.presetId === target || p.labelZh.trim().toLowerCase() === lower,
      );
      if (idx < 0) {
        throw new PresetLibraryError(
          'E_PRESET_NOT_FOUND',
          `未找到自定义模板「${target}」。`,
          404,
        );
      }
      const [removed] = this.presets.splice(idx, 1);
      await this.persistUnlocked(filePath);
      return {
        deleted: removed!,
        allPresets: [...this.presets],
      };
    });
  }

  instantiateWorkspace(
    record: CustomStylePresetRecord,
    options?: {
      readonly currentGateMode?: ExecutionGateMode;
      readonly tierOverride?: HardwareTierId;
    },
  ): ScratchWorkspaceAst {
    const safeGate: ExecutionGateMode = options?.currentGateMode ?? 'review_first';
    const rootId = record.workspace.rootHatId;
    const rootBlock = record.workspace.blocks[rootId];
    const blocks: Record<string, ScratchBlockNode> = { ...record.workspace.blocks };
    if (rootBlock) {
      blocks[rootId] = {
        ...rootBlock,
        params: {
          ...rootBlock.params,
          presetId: record.presetId,
          gateMode: safeGate,
        },
      };
    }
    let hydrated: ScratchWorkspaceAst = {
      ...record.workspace,
      title: record.labelZh,
      gateMode: safeGate,
      blocks,
      updatedAt: new Date(this.now()).toISOString(),
    };
    if (options?.tierOverride && isHardwareTierId(options.tierOverride)) {
      hydrated = applyHardwareTierToWorkspace(hydrated, options.tierOverride);
    }
    return hydrated;
  }
}
