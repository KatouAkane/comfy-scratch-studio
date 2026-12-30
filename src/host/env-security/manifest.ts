import { createHash } from 'node:crypto';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { isPathInsideRoot } from '../network-security.js';
import {
  COMFY_REQUIRED_CORE_DIRS,
  EXECUTABLE_PYTHON_FILE_RE,
  PYCACHE_BYTECODE_FILE_RE,
  MAX_EXECUTABLE_MANIFEST_ENTRIES,
  EnvSecurityError,
  type VerifiedExtensionTrustRecord,
} from './contracts.js';
import {
  assertRealMatchesLocalVolume,
  validateLocalFilesystemPath,
} from './local-paths.js';
import {
  computeFileSha256Hex,
  sha256Equal,
  isValidSha256Hex,
} from './trust-store.js';

export interface ExecutableSourceManifest {
  readonly executableFileDigests: Readonly<Record<string, string>>;
  readonly executableManifestSha256: string;
}

export function computeExecutableManifestSha256(
  digests: Readonly<Record<string, string>>,
): string {
  const hash = createHash('sha256');
  const keys = Object.keys(digests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const rel of keys) {
    const sha = digests[rel]?.trim().toLowerCase() ?? '';
    hash.update(`${rel}\0${sha}\n`, 'utf8');
  }
  return hash.digest('hex');
}

export function normalizeManifestRelKey(relPosix: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? relPosix.toLowerCase() : relPosix;
}

function isValidManifestRelPath(relPosix: string): boolean {
  if (!relPosix || relPosix.startsWith('/') || relPosix.includes('\\') || relPosix.includes('\0')) {
    return false;
  }
  const segs = relPosix.split('/');
  return segs.every((s) => s.length > 0 && s !== '.' && s !== '..');
}

/**
 * Collects a complete deterministic relative-path -> SHA-256 manifest for all executable Python/native
 * files under `rootDir`. Rejects any symlink/reparse point encountered during traversal.
 * When `excludeCustomNodeSubdirs` is true (official ComfyUI release tree), files directly under
 * `custom_nodes/` (e.g. `custom_nodes/websocket_image_save.py`) are INCLUDED in the official manifest,
 * while subdirectories `custom_nodes/<ext>/` are excluded so independently authorized extensions are
 * verified via separate `VerifiedExtensionTrustRecord` credentials.
 */
export async function collectExecutableSourceManifestForDirectory(
  rootDir: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly excludeCustomNodeSubdirs?: boolean;
    readonly excludeCustomNodeSingleFiles?: ReadonlySet<string>;
    readonly labelZh?: string;
  } = {},
): Promise<ExecutableSourceManifest> {
  const platform = options.platform ?? process.platform;
  const excludeCustomNodeSubdirs = options.excludeCustomNodeSubdirs === true;
  const excludedSingleFiles = options.excludeCustomNodeSingleFiles;
  const labelZh = options.labelZh ?? 'ComfyUI 源码目录';

  const validatedRoot = await validateLocalFilesystemPath(rootDir, {
    labelZh,
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const rootReal = validatedRoot.realPath;
  const digests: Record<string, string> = Object.create(null);
  const seenNormalizedKeys = new Set<string>();
  let visitedEntries = 0;

  const walk = async (dirPath: string, relPrefix: string, insidePycache: boolean): Promise<void> => {
    const entries = await readdir(dirPath, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > MAX_EXECUTABLE_MANIFEST_ENTRIES) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}文件条目数超出安全扫描上限（${MAX_EXECUTABLE_MANIFEST_ENTRIES}），已拒绝核验。`,
        );
      }

      const fullPath = path.join(dirPath, entry.name);
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink()) {
        // Always reject any symlinked executable file or any symlink inside custom_nodes / nested code packages!
        if (
          EXECUTABLE_PYTHON_FILE_RE.test(entry.name) ||
          relPrefix !== '' ||
          COMFY_REQUIRED_CORE_DIRS.includes(entry.name as (typeof COMFY_REQUIRED_CORE_DIRS)[number]) ||
          entry.name === 'custom_nodes' ||
          entry.name === '__pycache__'
        ) {
          throw new EnvSecurityError(
            'E_ENV_UNTRUSTED_ENTRYPOINT',
            400,
            `${labelZh}包含符号链接/目录联接「${relPosix}」，拒绝作为可信可执行源码。`,
          );
        }
        // Top-level directory junction (e.g. Stability Matrix `models/` or `output/`):
        // Allow ONLY if it resolves to a directory containing ZERO executable Python/loadable files!
        let symStat: Awaited<ReturnType<typeof stat>>;
        try {
          symStat = await stat(fullPath);
        } catch {
          throw new EnvSecurityError(
            'E_ENV_UNTRUSTED_ENTRYPOINT',
            400,
            `${labelZh}包含无法核验的符号链接「${relPosix}」，已拒绝。`,
          );
        }
        if (symStat.isDirectory()) {
          const checkQueue: string[] = [fullPath];
          let symVisited = 0;
          while (checkQueue.length > 0) {
            const cur = checkQueue.pop()!;
            const subEntries = await readdir(cur, { withFileTypes: true });
            for (const sub of subEntries) {
              symVisited += 1;
              if (symVisited > 4096 || sub.isSymbolicLink() || EXECUTABLE_PYTHON_FILE_RE.test(sub.name)) {
                throw new EnvSecurityError(
                  'E_ENV_UNTRUSTED_ENTRYPOINT',
                  400,
                  `${labelZh}的目录联接「${relPosix}」包含可执行源码或嵌套链接，拒绝信任。`,
                );
              }
              if (sub.isDirectory()) {
                checkQueue.push(path.join(cur, sub.name));
              }
            }
          }
          continue;
        }
        // Non-executable non-directory symlink (e.g. `extra_model_paths.yaml`) is handled by its dedicated auditor
        continue;
      }

      if (entry.isDirectory()) {
        // When scanning the official ComfyUI release tree, subdirectories inside `custom_nodes/`
        // belong to independently authorized extensions and are verified separately.
        const isCustomNodeSubdir =
          excludeCustomNodeSubdirs &&
          relPrefix === 'custom_nodes' &&
          entry.name !== '__pycache__';
        if (isCustomNodeSubdir) {
          continue;
        }
        await walk(fullPath, relPosix, insidePycache || entry.name === '__pycache__');
        continue;
      }

      if (!entry.isFile()) continue;
      if (!EXECUTABLE_PYTHON_FILE_RE.test(entry.name)) continue;
      if (
        excludeCustomNodeSubdirs &&
        relPrefix === 'custom_nodes' &&
        excludedSingleFiles &&
        excludedSingleFiles.has(normalizeManifestRelKey(entry.name, platform))
      ) {
        continue;
      }
      if (insidePycache && PYCACHE_BYTECODE_FILE_RE.test(entry.name)) {
        // Managed child launches pass `-B -X pycache_prefix=...` so Python never loads/writes
        // `__pycache__/*.pyc|*.pyo` inside the code tree; still flag any `.py`/`.pyd`/`.dll` dropped there.
        continue;
      }

      // Ancestor directories from `rootReal` down to `dirPath` were already verified non-symlink via
      // `validateLocalFilesystemPath(rootDir)` and per-directory `entry.isSymbolicLink()` checks.
      // Verify the leaf directly with `lstat` + `realpath` + boundary check without re-lstat-ing every
      // volume-root ancestor prefix per file.
      const leafLstat = await lstat(fullPath);
      if (leafLstat.isSymbolicLink() || !leafLstat.isFile()) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}文件「${relPosix}」为符号链接或非常规文件，已拒绝。`,
        );
      }
      const leafRealPath = await realpath(fullPath);
      assertRealMatchesLocalVolume(fullPath, leafRealPath, `${labelZh} ${relPosix}`, platform);
      if (!isPathInsideRoot(rootReal, leafRealPath)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}文件「${relPosix}」越出根目录边界，已拒绝。`,
        );
      }
      const normKey = normalizeManifestRelKey(relPosix, platform);
      if (seenNormalizedKeys.has(normKey)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}存在大小写冲突的可执行文件路径「${relPosix}」，已拒绝。`,
        );
      }
      seenNormalizedKeys.add(normKey);
      digests[relPosix] = await computeFileSha256Hex(leafRealPath);
    }
  };

  await walk(rootReal, '', false);

  const sortedDigests: Record<string, string> = {};
  for (const key of Object.keys(digests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    sortedDigests[key] = digests[key]!;
  }
  return {
    executableFileDigests: sortedDigests,
    executableManifestSha256: computeExecutableManifestSha256(sortedDigests),
  };
}

export async function collectComfyExecutableSourceManifest(
  comfyCodeDir: string,
  platform: NodeJS.Platform = process.platform,
  options?: { readonly excludeCustomNodeSingleFiles?: readonly string[] | ReadonlySet<string> },
): Promise<ExecutableSourceManifest> {
  let excludedSet: ReadonlySet<string> | undefined;
  if (options?.excludeCustomNodeSingleFiles) {
    const normSet = new Set<string>();
    for (const name of options.excludeCustomNodeSingleFiles) {
      if (name) normSet.add(normalizeManifestRelKey(name, platform));
    }
    if (normSet.size > 0) excludedSet = normSet;
  }
  return await collectExecutableSourceManifestForDirectory(comfyCodeDir, {
    platform,
    excludeCustomNodeSubdirs: true,
    ...(excludedSet ? { excludeCustomNodeSingleFiles: excludedSet } : {}),
    labelZh: 'ComfyUI 发行源码目录',
  });
}

/**
 * Computes the expected official executable Python source manifest directly from a verified
 * ComfyUI release ZIP buffer in memory (stripping a single common top-level archive folder,
 * matching `extractZipBufferSafe` semantics).
 */
export function computeExecutableSourceManifestFromZipBuffer(
  zipBytes: Buffer,
  options?: { readonly stripSingleTopFolder?: boolean; readonly excludeCustomNodeSubdirs?: boolean },
): ExecutableSourceManifest {
  const stripSingleTopFolder = options?.stripSingleTopFolder !== false;
  const excludeCustomNodeSubdirs = options?.excludeCustomNodeSubdirs !== false;

  if (zipBytes.length < 22) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档体积异常，无法提取可执行源码清单。');
  }
  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBytes.length - 65_557);
  for (let pos = zipBytes.length - 22; pos >= minSearch; pos -= 1) {
    if (zipBytes.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档缺少有效 ZIP EOCD，无法提取可执行源码清单。');
  }
  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (
    totalEntries === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff ||
    totalEntries > MAX_EXECUTABLE_MANIFEST_ENTRIES ||
    centralDirOffset + centralDirSize > eocdOffset
  ) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档中央目录越界或超限，无法核验清单。');
  }

  interface ParsedZipEntry {
    readonly segments: readonly string[];
    readonly isDirectory: boolean;
    readonly method: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly localHeaderOffset: number;
  }

  const parsedEntries: ParsedZipEntry[] = [];
  let cursor = centralDirOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > centralDirOffset + centralDirSize || zipBytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档中央目录损坏，无法提取源码清单。');
    }
    const method = zipBytes.readUInt16LE(cursor + 10);
    const compressedSize = zipBytes.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const externalAttr = zipBytes.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > centralDirOffset + centralDirSize) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档文件名越界。');
    }
    const rawName = zipBytes.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    // Reject Unix symlink mode (0o120000) inside release archive
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含符号链接条目「${rawName}」，已拒绝。`);
    }
    if (rawName.includes('\0') || rawName.startsWith('/') || rawName.startsWith('\\') || /^[a-zA-Z]:/.test(rawName)) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含非法路径条目「${rawName}」。`);
    }
    const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\');
    const segments = rawName.replace(/\\/g, '/').split('/').filter(Boolean);
    if (segments.some((s) => s === '.' || s === '..')) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含路径穿越条目「${rawName}」。`);
    }
    if (segments.length === 0) continue;
    parsedEntries.push({
      segments,
      isDirectory,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  let stripTopPrefix: string | null = null;
  if (stripSingleTopFolder && parsedEntries.length > 0) {
    const firstRoot = parsedEntries[0]!.segments[0]!;
    const allShareRoot = parsedEntries.every(
      (e) => e.segments[0] === firstRoot && (e.isDirectory || e.segments.length >= 2),
    );
    if (allShareRoot) {
      stripTopPrefix = firstRoot;
    }
  }

  const digests: Record<string, string> = Object.create(null);
  for (const item of parsedEntries) {
    if (item.isDirectory) continue;
    const effectiveSegs = stripTopPrefix ? item.segments.slice(1) : item.segments;
    if (effectiveSegs.length === 0) continue;

    // Exclude custom_nodes/<subdir>/** from the official release manifest
    if (
      excludeCustomNodeSubdirs &&
      effectiveSegs.length >= 3 &&
      effectiveSegs[0] === 'custom_nodes' &&
      effectiveSegs[1] !== '__pycache__'
    ) {
      continue;
    }
    const fileName = effectiveSegs[effectiveSegs.length - 1]!;
    if (!EXECUTABLE_PYTHON_FILE_RE.test(fileName)) continue;
    const insidePycache = effectiveSegs.slice(0, -1).includes('__pycache__');
    if (insidePycache && PYCACHE_BYTECODE_FILE_RE.test(fileName)) continue;

    const relPosix = effectiveSegs.join('/');
    if (item.localHeaderOffset + 30 > zipBytes.length || zipBytes.readUInt32LE(item.localHeaderOffset) !== 0x04034b50) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档局部头损坏：${relPosix}`);
    }
    const localNameLen = zipBytes.readUInt16LE(item.localHeaderOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(item.localHeaderOffset + 28);
    const dataStart = item.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + item.compressedSize;
    if (dataEnd > zipBytes.length) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档压缩数据越界：${relPosix}`);
    }
    const compressedSlice = zipBytes.subarray(dataStart, dataEnd);
    let rawContent: Buffer;
    if (item.method === 0) {
      rawContent = compressedSlice;
    } else if (item.method === 8) {
      rawContent = inflateRawSync(compressedSlice, { maxOutputLength: Math.max(item.uncompressedSize + 1024, 64 * 1024 * 1024) });
    } else {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含不支持的压缩方式（${item.method}）：${relPosix}`);
    }
    digests[relPosix] = createHash('sha256').update(rawContent).digest('hex');
  }

  const sortedDigests: Record<string, string> = {};
  for (const key of Object.keys(digests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    sortedDigests[key] = digests[key]!;
  }
  return {
    executableFileDigests: sortedDigests,
    executableManifestSha256: computeExecutableManifestSha256(sortedDigests),
  };
}

export function assertExecutableManifestExactMatch(
  actual: ExecutableSourceManifest,
  expectedDigests: Readonly<Record<string, string>>,
  expectedManifestSha: string,
  platform: NodeJS.Platform,
  labelZh: string,
): void {
  if (!isValidSha256Hex(expectedManifestSha)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `${labelZh}缺少合法的可执行源码清单根摘要，已拒绝执行。`,
    );
  }
  const recomputedExpectedRoot = computeExecutableManifestSha256(expectedDigests);
  if (!sha256Equal(recomputedExpectedRoot, expectedManifestSha)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `${labelZh}的可执行源码清单摘要自校验失败（疑似记录损坏），已拒绝执行。`,
    );
  }

  const expectedByNorm = new Map<string, { readonly rel: string; readonly sha: string }>();
  for (const [rel, sha] of Object.entries(expectedDigests)) {
    if (!isValidManifestRelPath(rel) || !isValidSha256Hex(sha)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}的可执行源码清单包含非法条目「${rel}」，已拒绝执行。`,
      );
    }
    const norm = normalizeManifestRelKey(rel, platform);
    if (expectedByNorm.has(norm)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}的可执行源码清单存在重复/大小写冲突路径「${rel}」，已拒绝执行。`,
      );
    }
    expectedByNorm.set(norm, { rel, sha: sha.toLowerCase() });
  }

  const actualByNorm = new Map<string, { readonly rel: string; readonly sha: string }>();
  for (const [rel, sha] of Object.entries(actual.executableFileDigests)) {
    actualByNorm.set(normalizeManifestRelKey(rel, platform), { rel, sha: sha.toLowerCase() });
  }

  // Detect unauthorized additions
  for (const [norm, item] of actualByNorm) {
    if (!expectedByNorm.has(norm)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}检测到未登记的新增可执行源码文件「${item.rel}」，已拒绝执行。`,
      );
    }
  }

  // Detect deletions and content modifications
  for (const [norm, exp] of expectedByNorm) {
    const act = actualByNorm.get(norm);
    if (!act) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}缺失已登记的可执行源码文件「${exp.rel}」（疑似被删除），已拒绝执行。`,
      );
    }
    if (!sha256Equal(act.sha, exp.sha)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}的可执行源码文件「${exp.rel}」摘要与清单不一致（疑似被篡改），已拒绝执行。`,
      );
    }
  }
}
