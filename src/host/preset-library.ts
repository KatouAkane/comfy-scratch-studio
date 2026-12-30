import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  isPathInsideRoot,
  PathBoundaryViolationError,
  readFileWithinRealRoot,
  withCrossProcessFileLock,
  writeFileAtomicallyWithinRealRoot,
  type WriteFileWithinRealRootParams,
} from './network-security.js';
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
    | 'E_PRESET_LIMIT_EXCEEDED'
    | 'E_PRESET_PATH_BOUNDARY';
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
  /** Optional atomic write hook for deterministic failure-injection testing (R2-18). */
  readonly persistFileAtomically?: (
    params: WriteFileWithinRealRootParams,
  ) => Promise<{ readonly canonicalPath: string; readonly realRoot: string }>;
}

interface PresetStorageLocation {
  readonly sharedDir: string;
  readonly filePath: string;
}

interface StorageIdentitySnapshot {
  readonly filePath: string;
  readonly sharedDirRealPath: string | null;
  readonly sharedDirDev: bigint | null;
  readonly sharedDirIno: bigint | null;
  readonly templatesDirRealPath: string | null;
  readonly templatesDirDev: bigint | null;
  readonly templatesDirIno: bigint | null;
  readonly fileDev: bigint | null;
  readonly fileIno: bigint | null;
  readonly fileMtimeNs: bigint | null;
  readonly fileSize: bigint | null;
}

function sameStorageIdentity(
  a: StorageIdentitySnapshot | null,
  b: StorageIdentitySnapshot,
): boolean {
  if (!a) return false;
  return (
    a.filePath === b.filePath &&
    a.sharedDirRealPath === b.sharedDirRealPath &&
    a.sharedDirDev === b.sharedDirDev &&
    a.sharedDirIno === b.sharedDirIno &&
    a.templatesDirRealPath === b.templatesDirRealPath &&
    a.templatesDirDev === b.templatesDirDev &&
    a.templatesDirIno === b.templatesDirIno &&
    a.fileDev === b.fileDev &&
    a.fileIno === b.fileIno &&
    a.fileMtimeNs === b.fileMtimeNs &&
    a.fileSize === b.fileSize
  );
}

export class PresetLibrary {
  private readonly resolveSharedDirFn: () => Promise<string> | string;
  private readonly now: () => number;
  private readonly persistFileAtomicallyFn: (
    params: WriteFileWithinRealRootParams,
  ) => Promise<{ readonly canonicalPath: string; readonly realRoot: string }>;
  private loadedIdentity: StorageIdentitySnapshot | null = null;
  private presets: CustomStylePresetRecord[] = [];
  private mutexChain: Promise<void> = Promise.resolve();

  constructor(options: PresetLibraryOptions) {
    this.resolveSharedDirFn = options.resolveSharedDir;
    this.now = options.now ?? (() => Date.now());
    this.persistFileAtomicallyFn =
      options.persistFileAtomically ?? writeFileAtomicallyWithinRealRoot;
  }

  private async getStorageLocation(): Promise<PresetStorageLocation> {
    const sharedDirRaw = (await this.resolveSharedDirFn()).trim();
    if (!sharedDirRaw) {
      throw new PresetLibraryError('E_PRESET_INVALID_INPUT', '未配置有效的 ComfyUI-Shared 目录，无法读写自定义模板。');
    }
    const sharedDir = path.resolve(sharedDirRaw);
    return {
      sharedDir,
      filePath: path.join(sharedDir, 'templates', CUSTOM_PRESETS_FILENAME),
    };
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

  /**
   * R2-09: Re-verifies shared root, `templates` directory, and target file identity (rejecting any
   * symlink / Windows directory junction or boundary escape) BEFORE any cache hit or write!
   */
  private async inspectAndVerifyStorageIdentity(location: {
    readonly sharedDir: string;
    readonly filePath: string;
  }): Promise<StorageIdentitySnapshot> {
    const { sharedDir, filePath } = location;
    const templatesDir = path.join(sharedDir, 'templates');

    let sharedStat;
    try {
      sharedStat = await lstat(sharedDir, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return {
          filePath,
          sharedDirRealPath: null,
          sharedDirDev: null,
          sharedDirIno: null,
          templatesDirRealPath: null,
          templatesDirDev: null,
          templatesDirIno: null,
          fileDev: null,
          fileIno: null,
          fileMtimeNs: null,
          fileSize: null,
        };
      }
      throw err;
    }

    if (sharedStat.isSymbolicLink() || !sharedStat.isDirectory()) {
      this.loadedIdentity = null;
      throw new PresetLibraryError(
        'E_PRESET_PATH_BOUNDARY',
        '检测到 ComfyUI-Shared 根目录为符号链接、目录联接（Junction）或非目录，已拒绝访问预设存储。',
        403,
      );
    }
    const sharedDirRealPath = await realpath(sharedDir);

    let templatesStat;
    try {
      templatesStat = await lstat(templatesDir, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return {
          filePath,
          sharedDirRealPath,
          sharedDirDev: sharedStat.dev,
          sharedDirIno: sharedStat.ino,
          templatesDirRealPath: null,
          templatesDirDev: null,
          templatesDirIno: null,
          fileDev: null,
          fileIno: null,
          fileMtimeNs: null,
          fileSize: null,
        };
      }
      throw err;
    }

    if (templatesStat.isSymbolicLink() || !templatesStat.isDirectory()) {
      this.loadedIdentity = null;
      throw new PresetLibraryError(
        'E_PRESET_PATH_BOUNDARY',
        '检测到 templates 目录为符号链接、目录联接（Junction）或非目录，已拒绝访问预设存储。',
        403,
      );
    }
    const templatesDirRealPath = await realpath(templatesDir);
    if (!isPathInsideRoot(sharedDirRealPath, templatesDirRealPath, { allowEqual: false })) {
      this.loadedIdentity = null;
      throw new PresetLibraryError(
        'E_PRESET_PATH_BOUNDARY',
        '检测到 templates 目录规范路径越出 ComfyUI-Shared 受控根目录边界，已拒绝访问预设存储。',
        403,
      );
    }

    let fileStat;
    try {
      fileStat = await lstat(filePath, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return {
          filePath,
          sharedDirRealPath,
          sharedDirDev: sharedStat.dev,
          sharedDirIno: sharedStat.ino,
          templatesDirRealPath,
          templatesDirDev: templatesStat.dev,
          templatesDirIno: templatesStat.ino,
          fileDev: null,
          fileIno: null,
          fileMtimeNs: null,
          fileSize: null,
        };
      }
      throw err;
    }

    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      this.loadedIdentity = null;
      throw new PresetLibraryError(
        'E_PRESET_PATH_BOUNDARY',
        '检测到 custom-presets.json 为符号链接或非常规文件，已拒绝访问预设存储。',
        403,
      );
    }
    const fileRealPath = await realpath(filePath);
    if (!isPathInsideRoot(sharedDirRealPath, fileRealPath, { allowEqual: false })) {
      this.loadedIdentity = null;
      throw new PresetLibraryError(
        'E_PRESET_PATH_BOUNDARY',
        '检测到 custom-presets.json 规范路径越出 ComfyUI-Shared 受控根目录边界，已拒绝访问预设存储。',
        403,
      );
    }

    return {
      filePath,
      sharedDirRealPath,
      sharedDirDev: sharedStat.dev,
      sharedDirIno: sharedStat.ino,
      templatesDirRealPath,
      templatesDirDev: templatesStat.dev,
      templatesDirIno: templatesStat.ino,
      fileDev: fileStat.dev,
      fileIno: fileStat.ino,
      fileMtimeNs: fileStat.mtimeNs,
      fileSize: fileStat.size,
    };
  }

  private runWrite<T>(fn: (location: PresetStorageLocation) => Promise<T>): Promise<T> {
    return this.runExclusive(async () => {
      const location = await this.getStorageLocation();
      return withCrossProcessFileLock(location.sharedDir, location.filePath + '.lock', async () => {
        await this.ensureLoadedUnlocked(location, true);
        return fn(location);
      });
    });
  }

  private async ensureLoadedUnlocked(location: PresetStorageLocation, writing = false): Promise<void> {
    const { sharedDir, filePath } = location;

    // R2-09: ALWAYS verify shared root & templates directory identity BEFORE hitting cache!
    const currentIdentity = await this.inspectAndVerifyStorageIdentity(location);
    if (!writing && sameStorageIdentity(this.loadedIdentity, currentIdentity)) return;
    try {
      const read = await readFileWithinRealRoot(sharedDir, filePath);
      if (!read) {
        this.presets = [];
      } else {
        const parsed = JSON.parse(read.bytes.toString('utf8')) as Partial<StoredPresetsFileV1>;
        if (Array.isArray(parsed.presets)) {
          this.presets = parsed.presets.filter(
            (item): item is CustomStylePresetRecord =>
              Boolean(
                item &&
                  typeof item === 'object' &&
                  typeof item.presetId === 'string' &&
                  item.presetId.startsWith('custom_') &&
                  typeof item.labelZh === 'string' &&
                  (item.arch === 'flux' || item.arch === 'krea2' || item.arch === 'illustrious') &&
                  item.workspace &&
                  typeof item.workspace === 'object',
              ),
          );
        } else {
          this.presets = [];
        }
      }
    } catch (err) {
      if (err instanceof PathBoundaryViolationError) {
        this.loadedIdentity = null;
        throw new PresetLibraryError('E_PRESET_PATH_BOUNDARY', err.message, 403);
      }
      if (writing) throw err;
      this.presets = [];
    }
    this.loadedIdentity = currentIdentity;
  }

  private async persistUnlocked(
    location: {
      readonly sharedDir: string;
      readonly filePath: string;
    },
    candidatePresets: readonly CustomStylePresetRecord[],
  ): Promise<void> {
    const payload: StoredPresetsFileV1 = {
      schemaVersion: 1,
      updatedAt: new Date(this.now()).toISOString(),
      presets: candidatePresets,
    };
    try {
      await this.persistFileAtomicallyFn({
        rootDir: location.sharedDir,
        targetPath: location.filePath,
        data: `${JSON.stringify(payload, null, 2)}\n`,
        encoding: 'utf8',
      });
    } catch (err) {
      if (err instanceof PathBoundaryViolationError) {
        throw new PresetLibraryError('E_PRESET_PATH_BOUNDARY', err.message, 403);
      }
      throw err;
    }
  }

  getCachedList(): readonly CustomStylePresetRecord[] {
    return [...this.presets];
  }

  async listPresets(): Promise<readonly CustomStylePresetRecord[]> {
    return await this.runExclusive(async () => {
      await this.ensureLoadedUnlocked(await this.getStorageLocation());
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
      compiled.arch === 'flux' ? 'flux' : rawArch === 'illustrious' || compiled.arch === 'illustrious' ? 'illustrious' : 'krea2';
    const defaultTier = resolveHardwareTierId(
      params.workspace.blocks[params.workspace.rootHatId]?.params.tier,
      'balanced_864p',
    );
    const loraNames = Object.values(params.workspace.blocks)
      .filter((b) => b.kind === 'lora_stack_item' && !b.disabled)
      .map((b) => String(b.params.loraName ?? '').trim())
      .filter(Boolean);

    return await this.runWrite(async (location) => {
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

      // R2-18: Build candidate array and publish to `this.presets` ONLY AFTER atomic disk commit succeeds!
      const created = existingIdx < 0;
      const candidatePresets = [...this.presets];
      if (existingIdx >= 0) {
        candidatePresets[existingIdx] = record;
      } else {
        candidatePresets.push(record);
      }

      await this.persistUnlocked(location, candidatePresets);
      this.presets = candidatePresets;
      this.loadedIdentity = await this.inspectAndVerifyStorageIdentity(location);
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

    return await this.runWrite(async (location) => {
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
      const candidatePresets = [...this.presets];
      const [removed] = candidatePresets.splice(idx, 1);
      await this.persistUnlocked(location, candidatePresets);
      this.presets = candidatePresets;
      this.loadedIdentity = await this.inspectAndVerifyStorageIdentity(location);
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
