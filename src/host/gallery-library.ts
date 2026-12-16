import { deflateSync, inflateSync } from 'node:zlib';
import { extractCleanCutoutPng, renderMangaScreentonePng } from './postprocess-raster.js';
import { injectSanitizedScratchAstIntoPng } from '../compiler/png-ast-codec.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  applyLockedSeedToWorkspace,
  compileWorkspaceAst,
  extractWorkspaceReferenceInputPath,
  inspectAndSanitizeWildWorkflow,
  mountInputImageIntoWorkspace,
  resolveHardwareTierId,
  stripTransientWorkspaceFields,
  walkActiveStackIds,
} from '../compiler/index.js';
import {
  buildPresetWorkspaceAst,
  inferWorkspaceChainArch,
  type ExecutionGateMode,
  type GalleryArtworkRecord,
  type GalleryFilterQuery,
  type GallerySendToInputTarget,
  type HardwareTierId,
  type ModelArch,
  type QueueJobRecord,
  type ScratchWorkspaceAst,
} from '../shared/index.js';
import {
  analyzePngMaskAreaRatio,
  measureInputImageFileInInputDir,
  measureMaskFileInInputDir,
} from './mask-inspector.js';
import {
  isPathInsideRoot,
  PathBoundaryViolationError,
  readFileWithinRealRoot,
  sniffSafeRasterImage,
  withCrossProcessFileLock,
  writeFileAtomicallyWithinRealRoot,
  type WriteFileWithinRealRootParams,
} from './network-security.js';

export const MAX_GALLERY_ENTRIES = 200;
export const GALLERY_DIRNAME = 'gallery';
export const GALLERY_ASSETS_DIRNAME = 'assets';
export const GALLERY_INDEX_FILENAME = 'gallery-index.json';

const SAFE_GALLERY_ASSET_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
]);

const MIME_TO_CANONICAL_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
};

interface StoredGalleryIndexFileV1 {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly entries: readonly GalleryArtworkRecord[];
  readonly seenLegacyOutputFiles?: readonly string[];
}

interface StoredGalleryIndexFileV2 {
  readonly schemaVersion: 2;
  readonly updatedAt: string;
  readonly entries: readonly Pick<GalleryArtworkRecord, 'entryId' | 'workspaceId' | 'jobId' | 'starred'>[];
  /** Parallel array of display fields only. Compress repeated URLs, prompts and model names together. */
  readonly summariesDeflate: string;
  readonly seenLegacyOutputFiles?: readonly string[];
}

type GalleryRecipe = GalleryArtworkRecord & { readonly workspaceSnapshot: ScratchWorkspaceAst };

function summary({ workspaceSnapshot, ...entry }: GalleryArtworkRecord): GalleryArtworkRecord {
  return { ...entry, workspaceId: workspaceSnapshot?.workspaceId ?? entry.workspaceId };
}

function unpackIndex(index: StoredGalleryIndexFileV1 | StoredGalleryIndexFileV2): GalleryArtworkRecord[] {
  if (!index || typeof index !== 'object') {
    throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '画廊索引损坏，已停止写入。');
  }
  let entries: readonly GalleryArtworkRecord[];
  if (index.schemaVersion === 2) {
    if (typeof index.summariesDeflate !== 'string' || !Array.isArray(index.entries)) {
      throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '画廊索引摘要缺失或损坏。');
    }
    const fields = JSON.parse(inflateSync(Buffer.from(index.summariesDeflate, 'base64'), {
      maxOutputLength: 16 * 1024 * 1024,
    }).toString('utf8'));
    if (!Array.isArray(fields) || fields.length !== index.entries.length) {
      throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '画廊摘要数量不匹配。');
    }
    entries = index.entries.map((header, i) => summary({ ...fields[i], ...header }));
  } else if (index.schemaVersion === 1) {
    entries = index.entries;
  } else {
    throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '无法识别的画廊索引版本。');
  }
  if (!Array.isArray(entries) || !entries.every(isValidGalleryRecord)) {
    throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '画廊索引损坏，已停止写入。');
  }
  return [...entries];
}

function recipePath(location: GalleryStorageLocation, id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new GalleryLibraryError('E_GALLERY_PATH_BOUNDARY', '配方标识无效。', 403);
  }
  return path.join(location.galleryDir, 'recipes', id + '.json');
}

// Pin the directory and file identities before committing a removal. An index
// rename changes the parent clock, so recheck identity, not timestamps, afterwards.
async function prepareRecipeRemoval(location: GalleryStorageLocation, id: string) {
  const target = recipePath(location, id);
  const file = await readFileWithinRealRoot(location.sharedDir, target);
  if (!file) return null;
  const dir = path.dirname(file.realPath);
  const chain = [path.dirname(dir), dir, file.realPath];
  const pinned = await Promise.all(chain.map(p => lstat(p, { bigint: true })));
  return async () => {
    for (const [i, name] of chain.entries()) {
      const stat = await lstat(name, { bigint: true });
      if (stat.isSymbolicLink() || stat.dev !== pinned[i]!.dev || stat.ino !== pinned[i]!.ino ||
          path.relative(name, await realpath(name)) !== '') {
        throw new GalleryLibraryError('E_GALLERY_PATH_BOUNDARY', '配方路径标识已变化，拒绝删除。', 403);
      }
    }
    await unlink(file.realPath);
  };
}

async function loadRecipe(location: GalleryStorageLocation, entry: GalleryArtworkRecord): Promise<GalleryRecipe> {
  if (entry.workspaceSnapshot) return { ...summary(entry), workspaceSnapshot: entry.workspaceSnapshot };
  let file: { readonly bytes: Buffer; readonly realPath: string } | null;
  try {
    file = await readFileWithinRealRoot(location.sharedDir, recipePath(location, entry.entryId));
  } catch (err) {
    if (err instanceof PathBoundaryViolationError) {
      throw new GalleryLibraryError('E_GALLERY_PATH_BOUNDARY', err.message, 403);
    }
    throw err;
  }
  if (!file) throw new GalleryLibraryError('E_GALLERY_NOT_FOUND', '作品配方文件缺失。', 404);
  let workspaceSnapshot: ScratchWorkspaceAst;
  try {
    workspaceSnapshot = JSON.parse(file.bytes.toString('utf8')) as ScratchWorkspaceAst;
  } catch {
    throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '作品配方文件损坏。');
  }
  if (
    !workspaceSnapshot ||
    typeof workspaceSnapshot !== 'object' ||
    workspaceSnapshot.workspaceId !== entry.workspaceId ||
    !workspaceSnapshot.blocks?.[workspaceSnapshot.rootHatId]
  ) {
    throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '作品配方与索引不匹配。');
  }
  return { ...entry, workspaceSnapshot };
}

export class GalleryLibraryError extends Error {
  readonly code:
    | 'E_GALLERY_INVALID_INPUT'
    | 'E_GALLERY_NOT_FOUND'
    | 'E_GALLERY_PATH_BOUNDARY'
    | 'E_GALLERY_INVALID_IMAGE';
  readonly status: number;

  constructor(code: GalleryLibraryError['code'], message: string, status = 400) {
    super(message);
    this.name = 'GalleryLibraryError';
    this.code = code;
    this.status = status;
  }
}

export interface AnimaticGalleryIdentity {
  readonly entryId: string;
  readonly jobId: string;
  readonly workspaceId: string;
}
export interface AnimaticGalleryFrame extends AnimaticGalleryIdentity {
  readonly tier: GalleryArtworkRecord['tier'];
  readonly previewUrl: string | undefined;
}

export interface GalleryLibraryOptions {
  readonly resolveSharedDir: () => Promise<string> | string;
  readonly maxEntries?: number;
  readonly now?: () => number;
  /** Optional atomic write hook for deterministic failure-injection testing (R2-18). */
  readonly persistFileAtomically?: (
    params: WriteFileWithinRealRootParams,
  ) => Promise<{ readonly canonicalPath: string; readonly realRoot: string }>;
}

interface GalleryStorageLocation {
  readonly sharedDir: string;
  readonly galleryDir: string;
  readonly assetsDir: string;
  readonly indexPath: string;
}

interface GalleryStorageIdentitySnapshot {
  readonly indexPath: string;
  readonly sharedDirRealPath: string | null;
  readonly sharedDirDev: bigint | null;
  readonly sharedDirIno: bigint | null;
  readonly galleryDirRealPath: string | null;
  readonly galleryDirDev: bigint | null;
  readonly galleryDirIno: bigint | null;
  readonly assetsDirRealPath: string | null;
  readonly assetsDirDev: bigint | null;
  readonly assetsDirIno: bigint | null;
  readonly fileDev: bigint | null;
  readonly fileIno: bigint | null;
  readonly fileMtimeNs: bigint | null;
  readonly fileSize: bigint | null;
}

function sameGalleryStorageIdentity(
  a: GalleryStorageIdentitySnapshot | null,
  b: GalleryStorageIdentitySnapshot,
): boolean {
  if (!a) return false;
  return (
    a.indexPath === b.indexPath &&
    a.sharedDirRealPath === b.sharedDirRealPath &&
    a.sharedDirDev === b.sharedDirDev &&
    a.sharedDirIno === b.sharedDirIno &&
    a.galleryDirRealPath === b.galleryDirRealPath &&
    a.galleryDirDev === b.galleryDirDev &&
    a.galleryDirIno === b.galleryDirIno &&
    a.assetsDirRealPath === b.assetsDirRealPath &&
    a.assetsDirDev === b.assetsDirDev &&
    a.assetsDirIno === b.assetsDirIno &&
    a.fileDev === b.fileDev &&
    a.fileIno === b.fileIno &&
    a.fileMtimeNs === b.fileMtimeNs &&
    a.fileSize === b.fileSize
  );
}

export function buildGalleryAssetViewUrl(filename: string): string {
  return `comfy-scratch/api/media/view?type=gallery&filename=${encodeURIComponent(filename)}`;
}

export function extractGalleryAssetFilenameFromUrl(url: string | undefined): string | null {
  if (typeof url !== 'string' || !url.trim()) return null;
  try {
    const parsed = new URL(url, 'http://localhost/');
    if ((parsed.searchParams.get('type') ?? '').trim().toLowerCase() !== 'gallery') {
      return null;
    }
    const rawName = (parsed.searchParams.get('filename') ?? '').trim();
    if (!isSafeSingleAssetFilename(rawName)) return null;
    return rawName;
  } catch {
    return null;
  }
}

export function isSafeSingleAssetFilename(filename: string): boolean {
  const trimmed = filename.trim();
  if (!trimmed || trimmed.length > 160) return false;
  if (
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0')
  ) {
    return false;
  }
  const ext = path.extname(trimmed).toLowerCase();
  return SAFE_GALLERY_ASSET_EXTENSIONS.has(ext);
}

function extractArtworkMetadataFromWorkspace(
  ast: ScratchWorkspaceAst,
  job: Pick<QueueJobRecord, 'arch' | 'tier' | 'seed'>,
): {
  readonly arch: Exclude<ModelArch, 'universal'>;
  readonly tier: HardwareTierId;
  readonly positivePromptPreview: string;
  readonly baseModelName: string;
  readonly loraNames: readonly string[];
  readonly titleZh: string;
} {
  const activeIds = walkActiveStackIds(ast);
  const activeBlocks = activeIds
    .map((id) => ast.blocks[id])
    .filter((b): b is NonNullable<typeof b> => Boolean(b && !b.disabled));

  const inferred = inferWorkspaceChainArch(ast);
  const arch: Exclude<ModelArch, 'universal'> =
    job.arch === 'flux' || inferred === 'flux' ? 'flux' : job.arch === 'illustrious' || inferred === 'illustrious' ? 'illustrious' : 'krea2';
  const tier = resolveHardwareTierId(
    job.tier ?? ast.blocks[ast.rootHatId]?.params.tier,
    'balanced_864p',
  );

  const posBlock = activeBlocks.find((b) => b.kind === 'prompt_positive');
  const rawPromptText =
    typeof posBlock?.params.text === 'string' && posBlock.params.text.trim().length > 0
      ? posBlock.params.text.trim()
      : Array.isArray(posBlock?.params.tags)
        ? posBlock.params.tags
            .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            .join(', ')
        : '';
  const compactPrompt = rawPromptText.replace(/\s+/g, ' ').trim();
  const positivePromptPreview =
    compactPrompt.length > 160 ? `${compactPrompt.slice(0, 159)}…` : compactPrompt;

  const kreaLoader = activeBlocks.find((b) => b.kind === 'model_krea2_loader' || b.kind === 'model_flux_loader');
  const illuLoader = activeBlocks.find((b) => b.kind === 'model_illustrious_loader');
  const baseModelName =
    arch === 'illustrious'
      ? String(illuLoader?.params.ckptName ?? 'illustrious_xl_v20.safetensors').trim()
      : String(kreaLoader?.params.unetName ?? 'krea2_turbo_fp8_scaled.safetensors').trim();

  const loraNames = activeBlocks
    .filter((b) => b.kind === 'lora_stack_item')
    .map((b) => String(b.params.loraName ?? '').trim())
    .filter(Boolean);

  const cleanTitleCandidate =
    positivePromptPreview
      .replace(/^[\s,，。.:：;；-]+/, '')
      .slice(0, 28)
      .trim() ||
    ast.title?.trim().slice(0, 28) ||
    `${arch === 'krea2' ? 'Krea 2' : 'Illustrious'} #${job.seed}`;

  return {
    arch,
    tier,
    positivePromptPreview,
    baseModelName,
    loraNames,
    titleZh: cleanTitleCandidate,
  };
}

function collectReferencedAssetFilenames(entries: readonly GalleryArtworkRecord[]): Set<string> {
  const refs = new Set<string>();
  for (const entry of entries) {
    for (const url of entry.imageUrls) {
      const name = extractGalleryAssetFilenameFromUrl(url);
      if (name) refs.add(name);
    }
    const beforeName = extractGalleryAssetFilenameFromUrl(entry.beforeReferenceImageUrl);
    if (beforeName) refs.add(beforeName);
  }
  return refs;
}

function isValidGalleryRecord(raw: unknown): raw is GalleryArtworkRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.entryId === 'string' &&
    r.entryId.length > 0 &&
    typeof r.jobId === 'string' &&
    typeof r.createdAt === 'string' &&
    typeof r.starred === 'boolean' &&
    typeof r.titleZh === 'string' &&
    (r.arch === 'flux' || r.arch === 'krea2' || r.arch === 'illustrious') &&
    typeof r.tier === 'string' &&
    typeof r.seed === 'number' &&
    Array.isArray(r.imageUrls) &&
    r.imageUrls.length > 0 &&
    (typeof r.workspaceId === 'string' || (r.workspaceSnapshot !== null && typeof r.workspaceSnapshot === 'object'))
  );
}

/**
 * T015 Persistent Artwork Gallery with R2-09 (non-following directory identity verification)
 * and R2-18 (atomic disk commit prior to in-memory cache mutation) security invariants.
 *
 * Stores:
 * - Index:  `<ComfyUI-Shared>/gallery/gallery-index.json`
 * - Assets: `<ComfyUI-Shared>/gallery/assets/<entryId>_<idx>.<ext>` (+ optional `_before.<ext>`)
 */
export class GalleryLibrary {
  private readonly resolveSharedDirFn: () => Promise<string> | string;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly persistFileAtomicallyFn: (
    params: WriteFileWithinRealRootParams,
  ) => Promise<{ readonly canonicalPath: string; readonly realRoot: string }>;
  private loadedIdentity: GalleryStorageIdentitySnapshot | null = null;
  private entries: GalleryArtworkRecord[] = [];
  private seenLegacyOutputFiles = new Set<string>();
  private mutexChain: Promise<void> = Promise.resolve();

  constructor(options: GalleryLibraryOptions) {
    this.resolveSharedDirFn = options.resolveSharedDir;
    this.maxEntries = Math.max(1, Math.min(1000, Math.trunc(options.maxEntries ?? MAX_GALLERY_ENTRIES)));
    this.now = options.now ?? (() => Date.now());
    this.persistFileAtomicallyFn =
      options.persistFileAtomically ?? writeFileAtomicallyWithinRealRoot;
  }

  private async getStorageLocation(): Promise<GalleryStorageLocation> {
    const sharedDirRaw = (await this.resolveSharedDirFn()).trim();
    if (!sharedDirRaw) {
      throw new GalleryLibraryError(
        'E_GALLERY_INVALID_INPUT',
        '未配置有效的 ComfyUI-Shared 目录，无法读写持久化作品画廊。',
      );
    }
    const sharedDir = path.resolve(sharedDirRaw);
    const galleryDir = path.join(sharedDir, GALLERY_DIRNAME);
    const assetsDir = path.join(galleryDir, GALLERY_ASSETS_DIRNAME);
    const indexPath = path.join(galleryDir, GALLERY_INDEX_FILENAME);
    return { sharedDir, galleryDir, assetsDir, indexPath };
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
   * R2-09: Re-verifies `sharedDir`, `gallery`, `gallery/assets`, and `gallery-index.json`
   * via non-following `lstat` + `realpath` + `(dev, ino)` BEFORE any cache hit, read, or write.
   * Rejects any symlink or Windows directory junction immediately.
   */
  private async inspectAndVerifyStorageIdentity(location: {
    readonly sharedDir: string;
    readonly galleryDir: string;
    readonly assetsDir: string;
    readonly indexPath: string;
  }): Promise<GalleryStorageIdentitySnapshot> {
    const { sharedDir, galleryDir, assetsDir, indexPath } = location;

    let sharedStat;
    try {
      sharedStat = await lstat(sharedDir, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return {
          indexPath,
          sharedDirRealPath: null,
          sharedDirDev: null,
          sharedDirIno: null,
          galleryDirRealPath: null,
          galleryDirDev: null,
          galleryDirIno: null,
          assetsDirRealPath: null,
          assetsDirDev: null,
          assetsDirIno: null,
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
      throw new GalleryLibraryError(
        'E_GALLERY_PATH_BOUNDARY',
        '检测到 ComfyUI-Shared 根目录为符号链接、目录联接（Junction）或非目录，已拒绝访问作品画廊。',
        403,
      );
    }
    const sharedDirRealPath = await realpath(sharedDir);

    let galleryStat;
    try {
      galleryStat = await lstat(galleryDir, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return {
          indexPath,
          sharedDirRealPath,
          sharedDirDev: sharedStat.dev,
          sharedDirIno: sharedStat.ino,
          galleryDirRealPath: null,
          galleryDirDev: null,
          galleryDirIno: null,
          assetsDirRealPath: null,
          assetsDirDev: null,
          assetsDirIno: null,
          fileDev: null,
          fileIno: null,
          fileMtimeNs: null,
          fileSize: null,
        };
      }
      throw err;
    }

    if (galleryStat.isSymbolicLink() || !galleryStat.isDirectory()) {
      this.loadedIdentity = null;
      throw new GalleryLibraryError(
        'E_GALLERY_PATH_BOUNDARY',
        '检测到 gallery 目录为符号链接、目录联接（Junction）或非目录，已拒绝访问作品画廊。',
        403,
      );
    }
    const galleryDirRealPath = await realpath(galleryDir);
    if (!isPathInsideRoot(sharedDirRealPath, galleryDirRealPath, { allowEqual: false })) {
      this.loadedIdentity = null;
      throw new GalleryLibraryError(
        'E_GALLERY_PATH_BOUNDARY',
        '检测到 gallery 目录规范路径越出 ComfyUI-Shared 受控根目录边界，已拒绝访问作品画廊。',
        403,
      );
    }

    let assetsDirRealPath: string | null = null;
    let assetsDirDev: bigint | null = null;
    let assetsDirIno: bigint | null = null;
    try {
      const assetsStat = await lstat(assetsDir, { bigint: true });
      if (assetsStat.isSymbolicLink() || !assetsStat.isDirectory()) {
        this.loadedIdentity = null;
        throw new GalleryLibraryError(
          'E_GALLERY_PATH_BOUNDARY',
          '检测到 gallery/assets 目录为符号链接、目录联接（Junction）或非目录，已拒绝访问作品画廊。',
          403,
        );
      }
      const realAssets = await realpath(assetsDir);
      if (!isPathInsideRoot(galleryDirRealPath, realAssets, { allowEqual: false })) {
        this.loadedIdentity = null;
        throw new GalleryLibraryError(
          'E_GALLERY_PATH_BOUNDARY',
          '检测到 gallery/assets 目录规范路径越出受控目录边界，已拒绝访问作品画廊。',
          403,
        );
      }
      assetsDirRealPath = realAssets;
      assetsDirDev = assetsStat.dev;
      assetsDirIno = assetsStat.ino;
    } catch (err) {
      if (err instanceof GalleryLibraryError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
    }

    let fileStat;
    try {
      fileStat = await lstat(indexPath, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return {
          indexPath,
          sharedDirRealPath,
          sharedDirDev: sharedStat.dev,
          sharedDirIno: sharedStat.ino,
          galleryDirRealPath,
          galleryDirDev: galleryStat.dev,
          galleryDirIno: galleryStat.ino,
          assetsDirRealPath,
          assetsDirDev,
          assetsDirIno,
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
      throw new GalleryLibraryError(
        'E_GALLERY_PATH_BOUNDARY',
        '检测到 gallery-index.json 为符号链接或非常规文件，已拒绝访问作品画廊。',
        403,
      );
    }
    const fileRealPath = await realpath(indexPath);
    if (!isPathInsideRoot(galleryDirRealPath, fileRealPath, { allowEqual: false })) {
      this.loadedIdentity = null;
      throw new GalleryLibraryError(
        'E_GALLERY_PATH_BOUNDARY',
        '检测到 gallery-index.json 规范路径越出 ComfyUI-Shared/gallery 受控根目录边界，已拒绝访问作品画廊。',
        403,
      );
    }

    return {
      indexPath,
      sharedDirRealPath,
      sharedDirDev: sharedStat.dev,
      sharedDirIno: sharedStat.ino,
      galleryDirRealPath,
      galleryDirDev: galleryStat.dev,
      galleryDirIno: galleryStat.ino,
      assetsDirRealPath,
      assetsDirDev,
      assetsDirIno,
      fileDev: fileStat.dev,
      fileIno: fileStat.ino,
      fileMtimeNs: fileStat.mtimeNs,
      fileSize: fileStat.size,
    };
  }

  private withLockedIndex<T>(fn: (location: GalleryStorageLocation) => Promise<T>): Promise<T> {
    return this.runExclusive(async () => {
      const location = await this.getStorageLocation();
      return withCrossProcessFileLock(location.sharedDir, location.indexPath + '.lock', async () => {
        await this.ensureLoadedUnlocked(location, true);
        return fn(location);
      });
    });
  }

  private async ensureLoadedUnlocked(location: GalleryStorageLocation, writing = false): Promise<void> {
    const currentIdentity = await this.inspectAndVerifyStorageIdentity(location);
    const unchanged = sameGalleryStorageIdentity(this.loadedIdentity, currentIdentity);
    if (!writing && unchanged) return;

    let shouldRunInitialBackfill = false;
    try {
      const read = await readFileWithinRealRoot(location.sharedDir, location.indexPath);
      if (!read) {
        this.entries = [];
        this.seenLegacyOutputFiles = new Set();
        shouldRunInitialBackfill = true;
      } else {
        const parsed = JSON.parse(read.bytes.toString('utf8')) as StoredGalleryIndexFileV1 | StoredGalleryIndexFileV2;
        this.entries = unpackIndex(parsed);
        if (Array.isArray(parsed.seenLegacyOutputFiles)) {
          this.seenLegacyOutputFiles = new Set(
            parsed.seenLegacyOutputFiles.filter((f): f is string => typeof f === 'string' && f.length > 0),
          );
        } else {
          this.seenLegacyOutputFiles = new Set();
          shouldRunInitialBackfill = true;
        }
      }
    } catch (err) {
      if (err instanceof PathBoundaryViolationError) {
        this.loadedIdentity = null;
        throw new GalleryLibraryError('E_GALLERY_PATH_BOUNDARY', err.message, 403);
      }
      if (writing) throw err;
      this.entries = [];
      this.seenLegacyOutputFiles = new Set();
    }

    if (shouldRunInitialBackfill && !unchanged && existsSync(path.join(location.sharedDir, 'output'))) {
      // A cold list may itself migrate historical outputs. Re-read inside the write lock.
      if (!writing) {
        return withCrossProcessFileLock(location.sharedDir, location.indexPath + '.lock', () =>
          this.ensureLoadedUnlocked(location, true),
        );
      }
      if (await this.backfillUnseenLegacyOutputsUnlocked(location)) {
        this.loadedIdentity = await this.inspectAndVerifyStorageIdentity(location);
        return;
      }
    }
    this.loadedIdentity = currentIdentity;
  }

  private async backfillUnseenLegacyOutputsUnlocked(location: {
    readonly sharedDir: string;
    readonly galleryDir: string;
    readonly assetsDir: string;
    readonly indexPath: string;
  }): Promise<number> {
    const outputDir = path.join(location.sharedDir, 'output');
    let realRoot: string;
    let realOutputDir: string;
    try {
      const outStat = await lstat(outputDir);
      if (outStat.isSymbolicLink() || !outStat.isDirectory()) return 0;
      realRoot = await realpath(location.sharedDir);
      realOutputDir = await realpath(outputDir);
      if (!isPathInsideRoot(realRoot, realOutputDir, { allowEqual: false })) return 0;
    } catch {
      return 0;
    }

    let names: string[];
    try {
      names = await readdir(realOutputDir);
    } catch {
      return 0;
    }

    const existingJobIds = new Set(this.entries.map((e) => e.jobId));
    const candidates: Array<{ name: string; mtimeMs: number }> = [];
    for (const name of names) {
      if (!/^ComfyScratch_.*\.(png|webp|jpe?g)$/i.test(name)) continue;
      if (!isSafeSingleAssetFilename(name)) continue;
      if (this.seenLegacyOutputFiles.has(name)) continue;
      if (existingJobIds.has(`legacy_output_${name}`)) continue;
      try {
        const st = await lstat(path.join(realOutputDir, name));
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 32 * 1024 * 1024) {
          continue;
        }
        candidates.push({ name, mtimeMs: st.mtimeMs });
      } catch {
        continue;
      }
    }

    if (candidates.length === 0) return 0;
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const capped = candidates.slice(0, Math.min(50, this.maxEntries));

    const importedRecords: GalleryArtworkRecord[] = [];
    const writtenAssets: string[] = [];
    const nextSeen = new Set(this.seenLegacyOutputFiles);
    const beforeCommit = this.entries;

    try {
      for (const item of capped) {
        const read = await readFileWithinRealRoot(
          location.sharedDir,
          path.join(outputDir, item.name),
        );
        if (!read) continue;
        const sniffed = sniffSafeRasterImage(read.bytes);
        if (!sniffed) continue;
        const ext = MIME_TO_CANONICAL_EXT[sniffed.mime] ?? '.png';
        const shortHash = createHash('sha256').update(item.name).digest('hex').slice(0, 10);
        const entryId = `gal_legacy_${shortHash}`;
        const assetFilename = `${entryId}_0${ext}`;

        await this.persistFileAtomicallyFn({
          rootDir: location.sharedDir,
          targetPath: path.join(location.assetsDir, assetFilename),
          data: read.bytes,
        });
        writtenAssets.push(assetFilename);

        let recoveredWs: ScratchWorkspaceAst | null = null;
        try {
          const inspected = inspectAndSanitizeWildWorkflow({
            kind: 'bytes',
            filename: item.name,
            bytes: read.bytes,
          }, { inflateZlibBytes: (data, limit) => inflateSync(data, { maxOutputLength: limit }) });
          if (inspected.compileVerifiedOk && inspected.sanitizedWorkspace) {
            recoveredWs = inspected.sanitizedWorkspace;
          }
        } catch {
          recoveredWs = null;
        }

        const fallbackPreset = item.name.toLowerCase().includes('illustrious')
          ? 'delicate_brush_anime_wallpaper'
          : 'break_dimension_cinema_lighting';
        const effectiveWs = stripTransientWorkspaceFields(
          recoveredWs ?? buildPresetWorkspaceAst(fallbackPreset),
          {
            forceReviewFirst: true,
            updatedAt: new Date(item.mtimeMs || this.now()).toISOString(),
          },
        );
        const compiled = compileWorkspaceAst(effectiveWs);
        const syntheticJob: QueueJobRecord = {
          jobId: `legacy_output_${item.name}`,
          workspaceId: effectiveWs.workspaceId,
          status: 'succeeded',
          arch: compiled.arch,
          tier: resolveHardwareTierId(effectiveWs.blocks[effectiveWs.rootHatId]?.params.tier),
          seed: compiled.seed,
          progressStep: 12,
          totalSteps: 12,
          outputImageUrls: [buildGalleryAssetViewUrl(assetFilename)],
          retryForbiddenSameSeed: false,
          createdAt: new Date(item.mtimeMs || this.now()).toISOString(),
          finishedAt: new Date(item.mtimeMs || this.now()).toISOString(),
        };
        const meta = extractArtworkMetadataFromWorkspace(effectiveWs, syntheticJob);

        importedRecords.push({
          entryId,
          jobId: syntheticJob.jobId,
          createdAt: syntheticJob.finishedAt!,
          starred: false,
          titleZh: recoveredWs
            ? meta.titleZh
            : `历史成图 · ${item.name.replace(/\.[^.]+$/, '').slice(0, 36)}`,
          arch: meta.arch,
          tier: meta.tier,
          seed: syntheticJob.seed,
          totalSteps: syntheticJob.totalSteps,
          positivePromptPreview: recoveredWs ? meta.positivePromptPreview : `回填自 output/${item.name}`,
          baseModelName: meta.baseModelName,
          loraNames: meta.loraNames,
          imageUrls: [buildGalleryAssetViewUrl(assetFilename)],
          workspaceSnapshot: effectiveWs,
        });
        nextSeen.add(item.name);
      }

      if (importedRecords.length === 0) return 0;

      const merged = [...this.entries, ...importedRecords].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
      const cappedMerged = [...merged];
      while (cappedMerged.length > this.maxEntries) {
        const index = cappedMerged.findLastIndex((entry) => !entry.starred);
        if (index < 0) break;
        cappedMerged.splice(index, 1);
      }
      await this.persistIndexUnlocked(location, cappedMerged, [...nextSeen]);
      const retained = collectReferencedAssetFilenames(this.entries);
      const removed = collectReferencedAssetFilenames(merged);
      await this.safeUnlinkAssetsUnlocked(location, [...removed].filter(name => !retained.has(name)));
      this.seenLegacyOutputFiles = nextSeen;
      return importedRecords.length;
    } catch (err) {
      if (this.entries !== beforeCommit) throw err; // Index committed. Never remove live assets.
      await this.safeUnlinkAssetsUnlocked(location, writtenAssets);
      if (err instanceof PathBoundaryViolationError) {
        throw new GalleryLibraryError('E_GALLERY_PATH_BOUNDARY', err.message, 403);
      }
      return 0;
    }
  }

  async syncLegacyOutputs(): Promise<{
    readonly importedCount: number;
    readonly allEntries: readonly GalleryArtworkRecord[];
  }> {
    return await this.withLockedIndex(async (location) => {
      const importedCount = await this.backfillUnseenLegacyOutputsUnlocked(location);
      if (importedCount > 0) {
        this.loadedIdentity = await this.inspectAndVerifyStorageIdentity(location);
      }
      return {
        importedCount,
        allEntries: this.getCachedList(),
      };
    });
  }

  private async persistIndexUnlocked(
    location: {
      readonly sharedDir: string;
      readonly galleryDir: string;
      readonly assetsDir: string;
      readonly indexPath: string;
    },
    candidateEntries: readonly GalleryArtworkRecord[],
    seenLegacyOverride?: readonly string[],
  ): Promise<void> {
    const seenList = seenLegacyOverride ?? [...this.seenLegacyOutputFiles];
    const summaries = candidateEntries.map(summary);
    const entries = summaries.map(({ entryId, workspaceId, jobId, starred }) => ({
      entryId, workspaceId, jobId, starred,
    }));
    const displayFields = summaries.map(({ entryId, workspaceId, jobId, starred, ...fields }) => fields);
    const payload: StoredGalleryIndexFileV2 = {
      schemaVersion: 2,
      updatedAt: new Date(this.now()).toISOString(),
      entries,
      summariesDeflate: deflateSync(JSON.stringify(displayFields)).toString('base64'),
      seenLegacyOutputFiles: seenList,
    };
    // The v1 snapshot remains authoritative until the atomic index rename.
    // Replaying an interrupted migration can safely reuse already written bodies.
    const staged: string[] = [];
    const keep = new Set(entries.map(entry => entry.entryId));
    const removals: Array<() => Promise<void>> = [];
    try {
      for (const entry of this.entries) {
        if (keep.has(entry.entryId)) continue;
        const remove = await prepareRecipeRemoval(location, entry.entryId);
        if (remove) removals.push(remove);
      }
      for (const { entryId, workspaceSnapshot } of candidateEntries) {
        if (!workspaceSnapshot) continue;
        const targetPath = recipePath(location, entryId);
        const existing = await readFileWithinRealRoot(location.sharedDir, targetPath);
        const data = JSON.stringify(stripTransientWorkspaceFields(workspaceSnapshot));
        if (existing?.bytes.toString('utf8') === data) continue;
        await writeFileAtomicallyWithinRealRoot({
          rootDir: location.sharedDir, targetPath, data, encoding: 'utf8',
        });
        if (!existing) staged.push(entryId);
      }
      await this.persistFileAtomicallyFn({
        rootDir: location.sharedDir,
        targetPath: location.indexPath,
        data: JSON.stringify(payload) + '\n',
        encoding: 'utf8',
      });
    } catch (err) {
      for (const id of staged) {
        const remove = await prepareRecipeRemoval(location, id);
        if (remove) await remove();
      }
      if (err instanceof PathBoundaryViolationError) {
        throw new GalleryLibraryError('E_GALLERY_PATH_BOUNDARY', err.message, 403);
      }
      throw err;
    }
    this.entries = summaries;
    for (const remove of removals) await remove();
  }

  private async safeUnlinkAssetsUnlocked(
    location: {
      readonly sharedDir: string;
      readonly galleryDir: string;
      readonly assetsDir: string;
      readonly indexPath: string;
    },
    filenames: readonly string[],
  ): Promise<void> {
    if (filenames.length === 0) return;
    let identity: GalleryStorageIdentitySnapshot;
    try {
      identity = await this.inspectAndVerifyStorageIdentity(location);
    } catch {
      return;
    }
    if (!identity.assetsDirRealPath) return;

    for (const filename of filenames) {
      if (!isSafeSingleAssetFilename(filename)) continue;
      const targetPath = path.join(identity.assetsDirRealPath, filename);
      try {
        const st = await lstat(targetPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const realTarget = await realpath(targetPath);
        if (!isPathInsideRoot(identity.assetsDirRealPath, realTarget, { allowEqual: false })) {
          continue;
        }
        await unlink(realTarget);
      } catch {
        // Ignore ENOENT or transient removal errors during best-effort cleanup
      }
    }
  }

  getCachedList(): readonly GalleryArtworkRecord[] {
    return this.entries.map(summary);
  }

  /** Use only the already-bound cache if its configured root and index identity still agree.
   *  Never load, migrate, scan, lock on disk or create files for a metadata-only export. */
  private async readVerifiedCache<T>(read: () => T): Promise<T | null> {
    return this.runExclusive(async () => {
      const loaded = this.loadedIdentity;
      if (!loaded || loaded.fileIno === null || !loaded.assetsDirRealPath) return null;
      const location = await this.getStorageLocation();
      if (location.indexPath !== loaded.indexPath) return null;
      const current = await this.inspectAndVerifyStorageIdentity(location);
      const latest = await this.getStorageLocation();
      if (latest.indexPath !== location.indexPath || this.loadedIdentity !== loaded ||
          !sameGalleryStorageIdentity(loaded, current)) return null;
      return read();
    });
  }

  async getVerifiedCachedList(): Promise<readonly GalleryArtworkRecord[] | null> {
    return this.readVerifiedCache(() => this.getCachedList());
  }

  /** D19 only: capture requested ownership, then copy at most 24 small metadata rows.
   * Scan the verified warm cache once by entry ID; a duplicate remains ambiguous even
   * when its job/workspace differs. Do not return early just because all IDs were found. */
  async getVerifiedAnimaticFrames(scope: readonly AnimaticGalleryIdentity[]):
    Promise<ReadonlyMap<string, AnimaticGalleryFrame> | null> {
    if (scope.length < 1 || scope.length > 24) return null;
    const expected = new Map<string, AnimaticGalleryIdentity>();
    for (const { entryId, jobId, workspaceId } of scope) {
      const prior = expected.get(entryId);
      if (prior && (prior.jobId !== jobId || prior.workspaceId !== workspaceId)) return null;
      expected.set(entryId, { entryId, jobId, workspaceId });
    }
    return this.readVerifiedCache(() => {
      const result = new Map<string, AnimaticGalleryFrame>();
      for (const item of this.entries) {
        const requested = expected.get(item.entryId);
        if (!requested) continue;
        const workspaceId = item.workspaceSnapshot?.workspaceId ?? item.workspaceId;
        if (result.has(item.entryId) || requested.jobId !== item.jobId || requested.workspaceId !== workspaceId) return null;
        result.set(item.entryId, {
          entryId: item.entryId, jobId: item.jobId, workspaceId: requested.workspaceId,
          tier: item.tier, previewUrl: item.imageUrls[0],
        });
      }
      return result.size === expected.size ? result : null;
    });
  }

  async listEntries(filter?: GalleryFilterQuery & { includeSnapshots?: boolean }): Promise<readonly GalleryArtworkRecord[]> {
    if (filter?.includeSnapshots) {
      return this.withLockedIndex(async location => {
        const result: GalleryRecipe[] = [];
        for (const entry of this.applyFilter(this.entries, filter)) result.push(await loadRecipe(location, entry));
        return result;
      });
    }
    return this.runExclusive(async () => {
      await this.ensureLoadedUnlocked(await this.getStorageLocation());
      return this.applyFilter(this.getCachedList(), filter);
    });
  }

  private applyFilter(
    list: readonly GalleryArtworkRecord[],
    filter?: GalleryFilterQuery,
  ): readonly GalleryArtworkRecord[] {
    if (!filter) return [...list];
    const q = (filter.q ?? '').trim().toLowerCase();
    const arch = filter.arch && filter.arch !== 'all' ? filter.arch : null;
    const starredOnly = filter.starredOnly === true;

    return list.filter((entry) => {
      if (starredOnly && !entry.starred) return false;
      if (arch && entry.arch !== arch) return false;
      if (q) {
        const haystack = [
          entry.entryId,
          entry.jobId,
          entry.titleZh,
          entry.positivePromptPreview,
          entry.baseModelName,
          String(entry.seed),
          ...entry.loraNames,
        ]
          .join('\n')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }

  async getEntryRecipe(entryIdOrJobId: string): Promise<GalleryRecipe | null> {
    const query = entryIdOrJobId.trim();
    if (!query) return null;
    return this.withLockedIndex(async location => {
      const entry = this.entries.find(e => e.entryId === query || e.jobId === query);
      return entry ? loadRecipe(location, entry) : null;
    });
  }

  async findEntry(entryIdOrJobId: string): Promise<GalleryRecipe | null> {
    return this.getEntryRecipe(entryIdOrJobId);
  }

  async sourceImage(entryId:string, imageIndex=0) {
    const entry=await this.getEntryRecipe(entryId);
    const filename=entry && extractGalleryAssetFilenameFromUrl(entry.imageUrls[imageIndex]);
    const asset=filename && await this.readGalleryAsset(filename);
    if(!entry || !asset) throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT','未找到指定作品或图片。');
    return {entry,asset};
  }

  recordDerivative(source:GalleryRecipe,bytes:Buffer,titleZh:string) {
    const {arch,tier,seed,totalSteps,workspaceSnapshot}=source;
    return this.recordCompletedJob({job:{arch,tier,seed,totalSteps,jobId:'derived_'+randomUUID()},
      workspaceSnapshot,outputImages:[{bytes}],titleZh});
  }

  async postprocess(a:Record<string,unknown>,signal?:AbortSignal) {
    const cut=a.action==='extract_clean_cutout';
    if(!cut && a.action!=='render_manga_screentone') throw Error('未知后处理方式');
    const index=a.imageIndex??0;
    if(typeof index!=='number'||!Number.isInteger(index)||index<0) throw Error('图片序号无效');
    const {entry,asset}=await this.sourceImage(String(a.entryId??''),index);
    signal?.throwIfAborted();
    const number=(n:unknown)=>typeof n==='number' && Number.isFinite(n) ? n : undefined;
    const bytes=cut ? extractCleanCutoutPng(asset.bytes,{
      tolerance:number(a.tolerance),defringeStrength:number(a.defringeStrength),
      backdropHex:typeof a.backdropHex==='string'?a.backdropHex:undefined
    }) : renderMangaScreentonePng(asset.bytes,{lpi:number(a.screentoneLpi),preserveLineArt:a.preserveLineArt!==false});
    return this.recordDerivative(entry,bytes,(cut?'透明立绘':'黑白网点')+' · '+entry.titleZh);
  }

  async restoreEntry(entryId: string): Promise<GalleryRecipe | null> {
    return this.getEntryRecipe(entryId);
  }

  /**
   * Persists all validated raster output images (and optional before-reference image) of a
   * succeeded generation job into `<ComfyUI-Shared>/gallery/assets/` and updates `gallery-index.json`
   * atomically. Starred entries are exempt from `MAX_GALLERY_ENTRIES` eviction.
   */
  async recordCompletedJob(params: {
    readonly job: Pick<QueueJobRecord,'arch'|'tier'|'seed'|'jobId'|'totalSteps'|'finishedAt'|'secPerIter'> | QueueJobRecord;
    readonly workspaceSnapshot: ScratchWorkspaceAst;
    readonly outputImages: readonly { readonly bytes: Buffer }[];
    readonly beforeReferenceImage?: { readonly bytes: Buffer } | null;
    readonly fallbackBeforeReferenceImageUrl?: string;
    readonly titleZh?: string;
  }): Promise<{
    readonly entry: GalleryRecipe;
    readonly allEntries: readonly GalleryArtworkRecord[];
  }> {
    if (!params.outputImages || params.outputImages.length === 0) {
      throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '没有可归档的有效成图数据。');
    }

    const validatedOutputs: { readonly bytes: Buffer; readonly ext: string }[] = [];
    for (const img of params.outputImages) {
      const sniffed = sniffSafeRasterImage(img.bytes);
      if (!sniffed) {
        throw new GalleryLibraryError(
          'E_GALLERY_INVALID_IMAGE',
          '安全拦截：成图文件未通过安全位图魔数校验，已拒绝写入画廊。',
          415,
        );
      }
      validatedOutputs.push({
        bytes: img.bytes,
        ext: MIME_TO_CANONICAL_EXT[sniffed.mime] ?? '.png',
      });
    }

    let validatedBefore: { readonly bytes: Buffer; readonly ext: string } | null = null;
    if (params.beforeReferenceImage?.bytes && params.beforeReferenceImage.bytes.length > 0) {
      const sniffedBefore = sniffSafeRasterImage(params.beforeReferenceImage.bytes);
      if (sniffedBefore) {
        validatedBefore = {
          bytes: params.beforeReferenceImage.bytes,
          ext: MIME_TO_CANONICAL_EXT[sniffedBefore.mime] ?? '.png',
        };
      }
    }

    return await this.withLockedIndex(async (location) => {
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      const entryId = `gal_${nowMs.toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;

      const writtenAssetNames: string[] = [];
      const imageUrls: string[] = [];
      let beforeReferenceImageUrl: string | undefined = params.fallbackBeforeReferenceImageUrl;

      try {
        for (let idx = 0; idx < validatedOutputs.length; idx += 1) {
          const item = validatedOutputs[idx]!;
          const filename = `${entryId}_${idx}${item.ext}`;
          await this.persistFileAtomicallyFn({
            rootDir: location.sharedDir,
            targetPath: path.join(location.assetsDir, filename),
            data: item.ext === '.png'
              ? injectSanitizedScratchAstIntoPng(item.bytes, params.workspaceSnapshot)
              : item.bytes,
          });
          writtenAssetNames.push(filename);
          imageUrls.push(buildGalleryAssetViewUrl(filename));
        }

        if (validatedBefore) {
          const beforeName = `${entryId}_before${validatedBefore.ext}`;
          await this.persistFileAtomicallyFn({
            rootDir: location.sharedDir,
            targetPath: path.join(location.assetsDir, beforeName),
            data: validatedBefore.bytes,
          });
          writtenAssetNames.push(beforeName);
          beforeReferenceImageUrl = buildGalleryAssetViewUrl(beforeName);
        }
      } catch (err) {
        await this.safeUnlinkAssetsUnlocked(location, writtenAssetNames);
        if (err instanceof PathBoundaryViolationError) {
          throw new GalleryLibraryError('E_GALLERY_PATH_BOUNDARY', err.message, 403);
        }
        throw err;
      }

      const meta = extractArtworkMetadataFromWorkspace(params.workspaceSnapshot, params.job);
      const sanitizedWorkspace = stripTransientWorkspaceFields(params.workspaceSnapshot, {
        forceReviewFirst: true,
        updatedAt: nowIso,
      });

      const record: GalleryRecipe = {
        workspaceId: sanitizedWorkspace.workspaceId,
        entryId,
        jobId: params.job.jobId,
        createdAt: params.job.finishedAt ?? nowIso,
        starred: false,
        titleZh: params.titleZh?.trim().slice(0, 48) || meta.titleZh,
        arch: meta.arch,
        tier: meta.tier,
        seed: Math.trunc(params.job.seed),
        totalSteps: params.job.totalSteps,
        ...(typeof params.job.secPerIter === 'number' ? { secPerIter: params.job.secPerIter } : {}),
        positivePromptPreview: meta.positivePromptPreview,
        baseModelName: meta.baseModelName,
        loraNames: meta.loraNames,
        imageUrls,
        ...(beforeReferenceImageUrl ? { beforeReferenceImageUrl } : {}),
        workspaceSnapshot: sanitizedWorkspace,
      };

      // Deduplicate same jobId if re-recorded, newest first
      const candidate: GalleryArtworkRecord[] = [
        record,
        ...this.entries.filter((e) => e.jobId !== params.job.jobId),
      ];

      // Auto-evict oldest UNSTARRED entries beyond maxEntries; starred entries are ALWAYS exempt
      const evicted = this.entries.filter(entry => entry.jobId === params.job.jobId);
      while (candidate.length > this.maxEntries) {
        let evictIdx = -1;
        for (let i = candidate.length - 1; i >= 0; i -= 1) {
          if (!candidate[i]!.starred) {
            evictIdx = i;
            break;
          }
        }
        if (evictIdx < 0) {
          break; // Every remaining artwork is starred — honor exemption
        }
        const [removed] = candidate.splice(evictIdx, 1);
        if (removed) evicted.push(removed);
      }

      const beforeCommit = this.entries;
      try {
        await this.persistIndexUnlocked(location, candidate);
      } catch (err) {
        if (this.entries !== beforeCommit) throw err; // Only roll back pre-commit failures.
        await this.safeUnlinkAssetsUnlocked(location, writtenAssetNames);
        throw err;
      }

      this.loadedIdentity = await this.inspectAndVerifyStorageIdentity(location);

      if (evicted.length > 0) {
        const stillReferenced = collectReferencedAssetFilenames(this.entries);
        const orphanNames: string[] = [];
        for (const old of evicted) {
          for (const url of old.imageUrls) {
            const name = extractGalleryAssetFilenameFromUrl(url);
            if (name && !stillReferenced.has(name)) orphanNames.push(name);
          }
          const beforeName = extractGalleryAssetFilenameFromUrl(old.beforeReferenceImageUrl);
          if (beforeName && !stillReferenced.has(beforeName)) orphanNames.push(beforeName);
        }
        await this.safeUnlinkAssetsUnlocked(location, orphanNames);
      }

      return {
        entry: record,
        allEntries: [...this.entries],
      };
    });
  }

  async setStarred(
    entryId: string,
    starred: boolean,
  ): Promise<{
    readonly entry: GalleryArtworkRecord;
    readonly allEntries: readonly GalleryArtworkRecord[];
  }> {
    const targetId = entryId.trim();
    if (!targetId) {
      throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '作品 entryId 不能为空。');
    }
    return await this.withLockedIndex(async (location) => {
      const idx = this.entries.findIndex((e) => e.entryId === targetId || e.jobId === targetId);
      if (idx < 0) {
        throw new GalleryLibraryError('E_GALLERY_NOT_FOUND', `未找到画廊作品「${targetId}」。`, 404);
      }
      const updated: GalleryArtworkRecord = {
        ...this.entries[idx]!,
        starred,
      };
      const candidate = [...this.entries];
      candidate[idx] = updated;

      // R2-18: Only update memory cache AFTER atomic index commit succeeds
      await this.persistIndexUnlocked(location, candidate);
      this.loadedIdentity = await this.inspectAndVerifyStorageIdentity(location);
      return {
        entry: summary(updated),
        allEntries: [...this.entries],
      };
    });
  }

  async deleteEntry(entryId: string): Promise<{
    readonly deleted: GalleryArtworkRecord;
    readonly removedAssetFiles: readonly string[];
    readonly allEntries: readonly GalleryArtworkRecord[];
  }> {
    const targetId = entryId.trim();
    if (!targetId) {
      throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '请指定要删除的画廊作品 entryId。');
    }
    return await this.withLockedIndex(async (location) => {
      const idx = this.entries.findIndex((e) => e.entryId === targetId || e.jobId === targetId);
      if (idx < 0) {
        throw new GalleryLibraryError('E_GALLERY_NOT_FOUND', `未找到画廊作品「${targetId}」。`, 404);
      }
      const candidate = [...this.entries];
      const [removed] = candidate.splice(idx, 1);

      // R2-18: Commit index removal first, then clean unreferenced asset files
      await this.persistIndexUnlocked(location, candidate);
      this.loadedIdentity = await this.inspectAndVerifyStorageIdentity(location);

      const stillReferenced = collectReferencedAssetFilenames(this.entries);
      const toRemove: string[] = [];
      for (const url of removed!.imageUrls) {
        const name = extractGalleryAssetFilenameFromUrl(url);
        if (name && !stillReferenced.has(name)) toRemove.push(name);
      }
      const beforeName = extractGalleryAssetFilenameFromUrl(removed!.beforeReferenceImageUrl);
      if (beforeName && !stillReferenced.has(beforeName)) toRemove.push(beforeName);

      await this.safeUnlinkAssetsUnlocked(location, toRemove);

      return {
        deleted: removed!,
        removedAssetFiles: toRemove,
        allEntries: [...this.entries],
      };
    });
  }

  /**
   * Securely reads a persisted gallery asset file for `GET /api/media/view?type=gallery&filename=...`
   * or internal input-copy operations. Rejects symlinks, directory junctions, path traversal, and
   * non-raster magic bytes.
   */
  async readGalleryAsset(filename: string): Promise<{
    readonly bytes: Buffer;
    readonly mime: string;
    readonly width: number;
    readonly height: number;
    readonly realPath: string;
  } | null> {
    const trimmed = filename.trim();
    if (!isSafeSingleAssetFilename(trimmed)) {
      throw new GalleryLibraryError(
        'E_GALLERY_INVALID_INPUT',
        '非法画廊图像文件名或不受支持的扩展名。',
        400,
      );
    }

    return await this.runExclusive(async () => {
      const location = await this.getStorageLocation();
      const identity = await this.inspectAndVerifyStorageIdentity(location);
      if (!identity.assetsDirRealPath) {
        return null;
      }

      const targetPath = path.join(identity.assetsDirRealPath, trimmed);
      let read: { readonly bytes: Buffer; readonly realPath: string } | null;
      try {
        read = await readFileWithinRealRoot(identity.assetsDirRealPath, targetPath);
      } catch (err) {
        if (err instanceof PathBoundaryViolationError) {
          throw new GalleryLibraryError('E_GALLERY_PATH_BOUNDARY', err.message, 403);
        }
        throw err;
      }
      if (!read) return null;

      const sniffed = sniffSafeRasterImage(read.bytes);
      if (!sniffed) {
        throw new GalleryLibraryError(
          'E_GALLERY_INVALID_IMAGE',
          '画廊图像文件未通过安全位图魔数校验。',
          415,
        );
      }

      return {
        bytes: read.bytes,
        mime: sniffed.mime,
        width: sniffed.width ?? 0,
        height: sniffed.height ?? 0,
        realPath: read.realPath,
      };
    });
  }

  /**
   * Builds a clean restored workspace AST from a gallery record.
   * NEVER triggers generation; optionally locks active sampler seed to `entry.seed`.
   */
  instantiateRestoredWorkspace(
    entry: GalleryArtworkRecord,
    options?: {
      readonly lockSeed?: boolean;
      readonly currentGateMode?: ExecutionGateMode;
      readonly forceReviewFirst?: boolean;
    },
  ): ScratchWorkspaceAst {
    const nowIso = new Date(this.now()).toISOString();
    if (!entry.workspaceSnapshot) {
      throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '请先读取作品配方。');
    }
    let restored = stripTransientWorkspaceFields(entry.workspaceSnapshot, {
      forceReviewFirst: options?.forceReviewFirst !== false,
      updatedAt: nowIso,
    });
    if (options?.forceReviewFirst === false && options.currentGateMode) {
      const rootBlock = restored.blocks[restored.rootHatId];
      restored = {
        ...restored,
        gateMode: options.currentGateMode,
        blocks: rootBlock
          ? {
              ...restored.blocks,
              [restored.rootHatId]: {
                ...rootBlock,
                params: {
                  ...rootBlock.params,
                  gateMode: options.currentGateMode,
                },
              },
            }
          : restored.blocks,
      };
    }
    if (options?.lockSeed) {
      restored = applyLockedSeedToWorkspace(restored, entry.seed, nowIso);
    }
    return restored;
  }

  /**
   * Copies a persisted gallery image atomically into `<ComfyUI-Shared>/input/` and mounts/updates
   * the requested `img2img` / `controlnet` / `inpaint` block on `currentWorkspace`, automatically
   * clearing mutually exclusive Img2Img <-> Inpaint conflicts.
   */
  async sendEntryToWorkspaceInput(params: {
    readonly entryId: string;
    readonly imageIndex?: number;
    readonly target: GallerySendToInputTarget;
    readonly currentWorkspace: ScratchWorkspaceAst;
    readonly inputDir: string;
    readonly frozenInputDir?: string;
  }): Promise<{
    readonly entry: GalleryArtworkRecord;
    readonly relativePath: string;
    readonly viewUrl: string;
    readonly frozenRelPath: string | null;
    readonly maskAreaKnown: boolean;
    readonly maskAreaRatio: number | null;
    readonly mountedBlockId: string;
    readonly removedBlockIds: readonly string[];
    readonly workspace: ScratchWorkspaceAst;
    readonly compiled: ReturnType<typeof compileWorkspaceAst>;
  }> {
    const entry = await this.findEntry(params.entryId);
    if (!entry) {
      throw new GalleryLibraryError(
        'E_GALLERY_NOT_FOUND',
        `未找到画廊作品「${params.entryId}」。`,
        404,
      );
    }

    const idx = Math.max(0, Math.min(entry.imageUrls.length - 1, Math.trunc(params.imageIndex ?? 0)));
    const selectedUrl = entry.imageUrls[idx] ?? entry.imageUrls[0];
    const assetFilename = extractGalleryAssetFilenameFromUrl(selectedUrl);
    if (!assetFilename) {
      throw new GalleryLibraryError('E_GALLERY_INVALID_INPUT', '画廊作品缺少有效的图像资源路径。');
    }

    const asset = await this.readGalleryAsset(assetFilename);
    if (!asset) {
      throw new GalleryLibraryError(
        'E_GALLERY_NOT_FOUND',
        `画廊图像文件「${assetFilename}」已不存在，无法送入参考图目录。`,
        404,
      );
    }

    const canonicalExt = MIME_TO_CANONICAL_EXT[asset.mime] ?? '.png';
    const sha10 = createHash('sha256').update(asset.bytes).digest('hex').slice(0, 10);
    const safeStem = entry.entryId.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32);
    const destFilename = `${safeStem}_img${idx}_${sha10}${canonicalExt}`;

    const resolvedInputDir = path.resolve(params.inputDir);
    const trustedRoot = path.dirname(resolvedInputDir);
    const destPath = path.join(resolvedInputDir, destFilename);

    try {
      await this.persistFileAtomicallyFn({
        rootDir: trustedRoot,
        targetPath: destPath,
        data: asset.bytes,
      });
    } catch (err) {
      if (err instanceof PathBoundaryViolationError) {
        throw new GalleryLibraryError('E_GALLERY_PATH_BOUNDARY', err.message, 403);
      }
      throw err;
    }

    const measuredRef = await measureInputImageFileInInputDir(
      resolvedInputDir,
      destFilename,
      params.frozenInputDir,
    );

    const pngMaskAnalysis =
      asset.mime === 'image/png' ? analyzePngMaskAreaRatio(asset.bytes) : null;
    const hasPaintedAlphaMask =
      pngMaskAnalysis?.maskAreaKnown === true &&
      typeof pngMaskAnalysis.maskAreaRatio === 'number' &&
      pngMaskAnalysis.maskAreaRatio > 0;
    let maskFrozenPath = '';
    let maskFingerprint = '';
    if (params.target === 'inpaint' && hasPaintedAlphaMask) {
      const measuredMask = await measureMaskFileInInputDir(
        resolvedInputDir,
        destFilename,
        destFilename,
        params.frozenInputDir,
      );
      maskFrozenPath = measuredMask.frozenRelPath ?? '';
      maskFingerprint = measuredMask.fingerprint;
    }

    const mounted = mountInputImageIntoWorkspace(params.currentWorkspace, {
      target: params.target,
      relativePath: destFilename,
      frozenRelPath: measuredRef.frozenRelPath ?? null,
      ...(params.target === 'inpaint' && hasPaintedAlphaMask
        ? {
            maskPath: destFilename,
            maskAreaKnown: true,
            maskAreaRatio: pngMaskAnalysis!.maskAreaRatio ?? 0,
            maskFingerprint,
            maskFrozenPath,
          }
        : {}),
      nowIso: new Date(this.now()).toISOString(),
    });

    const compiled = compileWorkspaceAst(mounted.workspace);
    return {
      entry,
      relativePath: destFilename,
      viewUrl: `comfy-scratch/api/media/view?type=input&filename=${encodeURIComponent(destFilename)}`,
      frozenRelPath: measuredRef.frozenRelPath ?? null,
      maskAreaKnown: pngMaskAnalysis?.maskAreaKnown ?? false,
      maskAreaRatio:
        pngMaskAnalysis?.maskAreaKnown && typeof pngMaskAnalysis.maskAreaRatio === 'number'
          ? pngMaskAnalysis.maskAreaRatio
          : null,
      mountedBlockId: mounted.mountedBlockId,
      removedBlockIds: mounted.removedBlockIds,
      workspace: mounted.workspace,
      compiled,
    };
  }
}

export { extractWorkspaceReferenceInputPath, mountInputImageIntoWorkspace };
