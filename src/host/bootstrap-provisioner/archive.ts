import { randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { isPathInsideRoot } from '../network-security.js';
import { BootstrapError } from './contract.js';

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Validates and extracts a standard PKZIP buffer (`STORE` or `DEFLATE`) into `destRootDir`
 * while strictly blocking Zip-Slip (`..`, absolute paths, drive letters, null bytes, symlinks)
 * BEFORE writing a single byte to disk.
 */
export const DEFAULT_ZIP_MAX_ENTRIES = 20_000;
export const DEFAULT_ZIP_MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

export interface ExtractZipBufferSafeOptions {
  readonly stripSingleTopFolder?: boolean;
  readonly maxEntries?: number;
  readonly maxSingleFileBytes?: number;
  readonly maxTotalUncompressedBytes?: number;
  readonly trustedRootDir?: string;
}

async function assertNoReparsePointsInExistingTree(rootPath: string): Promise<void> {
  const queue: string[] = [rootPath];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const st = await lstat(cur);
    if (st.isSymbolicLink()) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截（重解析点）：目标目录树包含已有符号链接或目录联接（${cur}），已拒绝写入。`,
      );
    }
    if (st.isDirectory()) {
      const children = await readdir(cur);
      for (const name of children) {
        queue.push(path.join(cur, name));
      }
    }
  }
}

async function ensureParentDirsWithoutSymlinks(
  targetParentDir: string,
  trustedRootDir?: string,
): Promise<void> {
  const resolvedParent = path.resolve(targetParentDir);
  if (trustedRootDir) {
    const resolvedTrusted = path.resolve(trustedRootDir);
    if (!isPathInsideRoot(resolvedTrusted, resolvedParent, { allowEqual: true })) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截：解压目标父目录超出受控根目录边界（${resolvedParent}）。`,
      );
    }
    let rootSt;
    try {
      rootSt = await lstat(resolvedTrusted);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      await mkdir(resolvedTrusted, { recursive: true });
      rootSt = await lstat(resolvedTrusted);
    }
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        '安全拦截：受控根目录为符号链接或目录联接，已拒绝解压。',
      );
    }
    const rel = path.relative(resolvedTrusted, resolvedParent);
    const segs = rel ? rel.split(path.sep).filter((s) => s.length > 0) : [];
    let cur = resolvedTrusted;
    for (const seg of segs) {
      cur = path.join(cur, seg);
      try {
        const st = await lstat(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new BootstrapError(
            'E_BOOTSTRAP_ZIP_SLIP',
            422,
            `安全拦截：解压父路径存在符号链接或目录联接（${cur}），已拒绝解压。`,
          );
        }
      } catch (err) {
        if (err instanceof BootstrapError) throw err;
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          await mkdir(cur);
        } else {
          throw err;
        }
      }
    }
    return;
  }

  // Without explicit trustedRootDir, walk existing ancestors from resolvedParent upward only to reject symlink at resolvedParent,
  // then create missing tail segments without following links.
  const missingTail: string[] = [];
  let cursor = resolvedParent;
  while (true) {
    try {
      const st = await lstat(cursor);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_SLIP',
          422,
          `安全拦截：解压目标父路径包含符号链接或目录联接（${cursor}），已拒绝解压。`,
        );
      }
      break;
    } catch (err) {
      if (err instanceof BootstrapError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      missingTail.push(path.basename(cursor));
      cursor = parent;
    }
  }
  let buildPath = cursor;
  for (let i = missingTail.length - 1; i >= 0; i -= 1) {
    buildPath = path.join(buildPath, missingTail[i]!);
    await mkdir(buildPath);
  }
}

export async function extractZipBufferSafe(
  zipBytes: Buffer,
  destRootDir: string,
  options?: ExtractZipBufferSafeOptions,
): Promise<{ readonly extractedFilesCount: number }> {
  const resolvedDest = path.resolve(destRootDir);
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_ZIP_MAX_ENTRIES);
  const maxSingleFileBytes = Math.max(
    1,
    options?.maxSingleFileBytes ?? DEFAULT_ZIP_MAX_SINGLE_FILE_BYTES,
  );
  const maxTotalUncompressedBytes = Math.max(
    1,
    options?.maxTotalUncompressedBytes ?? DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES,
  );

  if (zipBytes.length < 22) {
    throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, '压缩包体积异常，无法解析 ZIP 中央目录。');
  }

  // Locate End of Central Directory (EOCD: 0x06054b50) scanning backwards
  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBytes.length - 65_557);
  for (let pos = zipBytes.length - 22; pos >= minSearch; pos -= 1) {
    if (zipBytes.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, '未找到合法的 ZIP EOCD 签名，拒绝解压。');
  }

  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0xffff || centralDirSize === 0xffffffff || centralDirOffset === 0xffffffff) {
    throw new BootstrapError(
      'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
      422,
      '安全拦截：不支持超大 ZIP64 归档或溢出条目数，已拒绝解压。',
    );
  }
  if (totalEntries > maxEntries) {
    throw new BootstrapError(
      'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
      422,
      `安全拦截（ZIP 预算超限）：归档条目数（${totalEntries}）超过允许上限（${maxEntries}），零落盘拒绝解压。`,
    );
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 中央目录偏移越界，拒绝解压。');
  }

  interface ValidatedZipItem {
    readonly rawEntryName: string;
    readonly strippedRelPosix: string;
    readonly isDirectory: boolean;
    readonly method: number;
    readonly expectedCrc32: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly localHeaderOffset: number;
  }

  const rawItems: Array<{
    readonly rawEntryName: string;
    readonly normalizedSegments: readonly string[];
    readonly isDirectory: boolean;
    readonly method: number;
    readonly expectedCrc32: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly localHeaderOffset: number;
  }> = [];

  let cursor = centralDirOffset;
  let declaredTotalUncompressed = 0;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > centralDirOffset + centralDirSize) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 中央目录条目截断，拒绝解压。');
    }
    if (zipBytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 中央目录条目签名损坏，拒绝解压。');
    }

    const method = zipBytes.readUInt16LE(cursor + 10);
    const expectedCrc32 = zipBytes.readUInt32LE(cursor + 16);
    const compressedSize = zipBytes.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const externalAttr = zipBytes.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > centralDirOffset + centralDirSize) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 文件名字段越界，拒绝解压。');
    }
    const rawEntryName = zipBytes.subarray(cursor + 46, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    // 1. Block symlinks (`S_IFLNK = 0o120000`)
    const unixModeType = (externalAttr >>> 16) & 0o170000;
    if (unixModeType === 0o120000) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截（Zip-Slip）：检测到 ZIP 符号链接条目「${rawEntryName}」，已拒绝解压。`,
      );
    }

    // 2. Block null bytes, absolute slashes, drive letters, and `..` segments BEFORE any normalization collapse!
    if (
      !rawEntryName ||
      rawEntryName.includes('\0') ||
      rawEntryName.startsWith('/') ||
      rawEntryName.startsWith('\\') ||
      /^[a-zA-Z]:/.test(rawEntryName)
    ) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截（Zip-Slip）：非法绝对路径或驱动器条目「${rawEntryName}」，已拒绝解压。`,
      );
    }

    const unified = rawEntryName.replace(/\\/g, '/');
    const isDirectory = unified.endsWith('/');
    const segments = unified.split('/').filter((s) => s.length > 0);
    for (const seg of segments) {
      if (seg === '..' || seg === '.') {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_SLIP',
          422,
          `安全拦截（Zip-Slip）：检测到路径穿越片段「${rawEntryName}」，已拒绝解压。`,
        );
      }
    }
    if (segments.length === 0) continue;

    // 3. Enforce single-file & cumulative uncompressed budget BEFORE touching disk! (R2-04)
    if (!isDirectory) {
      if (uncompressedSize > maxSingleFileBytes) {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
          422,
          `安全拦截（ZIP 预算超限）：单文件「${rawEntryName}」声明大小（${uncompressedSize}B）超过单文件上限（${maxSingleFileBytes}B），零落盘拒绝解压。`,
        );
      }
      declaredTotalUncompressed += uncompressedSize;
      if (declaredTotalUncompressed > maxTotalUncompressedBytes) {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
          422,
          `安全拦截（ZIP 预算超限）：归档累计展开总量（${declaredTotalUncompressed}B）超过总预算上限（${maxTotalUncompressedBytes}B），零落盘拒绝解压。`,
        );
      }
    }

    rawItems.push({
      rawEntryName,
      normalizedSegments: segments,
      isDirectory,
      method,
      expectedCrc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  // Detect optional single shared top-level directory (e.g. `ComfyUI-0.3.27/...`)
  let sharedTopSegment: string | null = null;
  if (options?.stripSingleTopFolder !== false && rawItems.length > 0) {
    const firstTop = rawItems[0]!.normalizedSegments[0]!;
    const allUnderSameTop = rawItems.every(
      (item) =>
        item.normalizedSegments[0] === firstTop &&
        (item.normalizedSegments.length > 1 || item.isDirectory),
    );
    if (allUnderSameTop) {
      sharedTopSegment = firstTop;
    }
  }

  const validated: ValidatedZipItem[] = [];
  for (const item of rawItems) {
    const effectiveSegs =
      sharedTopSegment && item.normalizedSegments[0] === sharedTopSegment
        ? item.normalizedSegments.slice(1)
        : item.normalizedSegments;
    if (effectiveSegs.length === 0) continue;

    const strippedRelPosix = effectiveSegs.join('/');
    const targetPath = path.resolve(resolvedDest, ...effectiveSegs);
    if (!isPathInsideRoot(resolvedDest, targetPath, { allowEqual: false })) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截（Zip-Slip）：解压目标路径越界「${item.rawEntryName}」。`,
      );
    }

    validated.push({
      rawEntryName: item.rawEntryName,
      strippedRelPosix,
      isDirectory: item.isDirectory,
      method: item.method,
      expectedCrc32: item.expectedCrc32,
      compressedSize: item.compressedSize,
      uncompressedSize: item.uncompressedSize,
      localHeaderOffset: item.localHeaderOffset,
    });
  }

  // R2-05: Pre-flight check destination & existing tree for reparse points (symlinks / junctions) BEFORE staging
  if (options?.trustedRootDir) {
    const resolvedTrusted = path.resolve(options.trustedRootDir);
    if (!isPathInsideRoot(resolvedTrusted, resolvedDest, { allowEqual: false })) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截：解压目标目录超出可信根目录边界（${resolvedDest}）。`,
      );
    }
  }
  let destExisted = false;
  try {
    const destStat = await lstat(resolvedDest);
    if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截（重解析点）：解压目标目录为符号链接、目录联接或非目录（${resolvedDest}），已拒绝写入。`,
      );
    }
    await assertNoReparsePointsInExistingTree(resolvedDest);
    destExisted = true;
  } catch (err) {
    if (err instanceof BootstrapError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }

  // Pass 2: Decompress and verify ALL entries into memory/actual byte accounting BEFORE touching filesystem
  // so that any forged-header deflate bomb fails with ZERO disk writes (R2-04).
  const decodedEntries: Array<{ readonly relPosix: string; readonly isDirectory: boolean; readonly bytes?: Buffer }> = [];
  let actualTotalBytes = 0;

  for (const item of validated) {
    if (item.isDirectory) {
      decodedEntries.push({ relPosix: item.strippedRelPosix, isDirectory: true });
      continue;
    }

    if (item.localHeaderOffset + 30 > zipBytes.length) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 本地文件头越界。');
    }
    if (zipBytes.readUInt32LE(item.localHeaderOffset) !== 0x04034b50) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 本地文件头签名损坏。');
    }

    const localNameLen = zipBytes.readUInt16LE(item.localHeaderOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(item.localHeaderOffset + 28);
    const dataStart = item.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + item.compressedSize;
    if (dataEnd > zipBytes.length) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 压缩数据体越界。');
    }

    const remainingTotalBudget = maxTotalUncompressedBytes - actualTotalBytes;
    const entryBudgetCap = Math.min(maxSingleFileBytes, remainingTotalBudget);
    if (entryBudgetCap < 0 || item.uncompressedSize > entryBudgetCap) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
        422,
        `安全拦截（ZIP 预算超限）：条目「${item.rawEntryName}」超出剩余解压字节预算。`,
      );
    }

    const rawSlice = zipBytes.subarray(dataStart, dataEnd);
    let plainBytes: Buffer;
    if (item.method === 0) {
      if (rawSlice.length > entryBudgetCap) {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
          422,
          `安全拦截（ZIP 预算超限）：条目「${item.rawEntryName}」实际字节数超过预算上限。`,
        );
      }
      plainBytes = rawSlice;
    } else if (item.method === 8) {
      try {
        // Bound inflate directly by product budget (never trusting archive-declared size alone)
        plainBytes = inflateRawSync(rawSlice, {
          maxOutputLength: Math.max(1, entryBudgetCap),
        });
      } catch (inflateErr) {
        const code = (inflateErr as NodeJS.ErrnoException)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE' || inflateErr instanceof RangeError) {
          throw new BootstrapError(
            'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
            422,
            `安全拦截（ZIP 预算超限）：条目「${item.rawEntryName}」实际解压字节数超出安全预算上限（${entryBudgetCap}B），零落盘终止。`,
          );
        }
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_SLIP',
          422,
          `ZIP 条目解压失败（${item.rawEntryName}）：${inflateErr instanceof Error ? inflateErr.message : String(inflateErr)}`,
        );
      }
    } else {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `不支持的 ZIP 压缩算法（method=${item.method}）。`,
      );
    }

    if (plainBytes.length > entryBudgetCap) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
        422,
        `安全拦截（ZIP 预算超限）：条目「${item.rawEntryName}」实际展开字节数（${plainBytes.length}B）超出剩余预算（${entryBudgetCap}B）。`,
      );
    }
    if (plainBytes.length !== item.uncompressedSize) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, `ZIP 条目长度校验不匹配（${item.rawEntryName}）。`);
    }
    if (computeCrc32(plainBytes) !== item.expectedCrc32) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, `ZIP 条目 CRC32 校验失败（${item.rawEntryName}）。`);
    }

    actualTotalBytes += plainBytes.length;
    if (actualTotalBytes > maxTotalUncompressedBytes) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
        422,
        `安全拦截（ZIP 预算超限）：实际累计展开字节数（${actualTotalBytes}B）超出总预算（${maxTotalUncompressedBytes}B）。`,
      );
    }

    decodedEntries.push({
      relPosix: item.strippedRelPosix,
      isDirectory: false,
      bytes: plainBytes,
    });
  }

  // Pass 3 (R2-05): Extract strictly into a brand-new exclusive sibling staging dir, then publish atomically
  const parentDir = path.dirname(resolvedDest);
  await ensureParentDirsWithoutSymlinks(parentDir, options?.trustedRootDir);
  const realParentDir = await realpath(parentDir);
  const stageDir = await mkdtemp(path.join(realParentDir, '.dsh-zip-stage-'));
  let extractedFilesCount = 0;

  try {
    for (const entry of decodedEntries) {
      const outPath = path.resolve(stageDir, ...entry.relPosix.split('/'));
      if (!isPathInsideRoot(stageDir, outPath, { allowEqual: false })) {
        throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, `暂存解压路径越界（${entry.relPosix}）。`);
      }
      if (entry.isDirectory) {
        await mkdir(outPath, { recursive: true });
      } else {
        await mkdir(path.dirname(outPath), { recursive: true });
        await writeFile(outPath, entry.bytes!);
        extractedFilesCount += 1;
      }
    }

    // Final reparse check on destination immediately prior to atomic directory publish
    let liveDestExists = false;
    try {
      const st = await lstat(resolvedDest);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_SLIP',
          422,
          `安全拦截（重解析点）：发布前检测到目标目录变为符号链接或目录联接（${resolvedDest}）。`,
        );
      }
      await assertNoReparsePointsInExistingTree(resolvedDest);
      liveDestExists = true;
    } catch (err) {
      if (err instanceof BootstrapError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }

    if (!liveDestExists && !destExisted) {
      await rename(stageDir, resolvedDest);
    } else if (!liveDestExists) {
      await rename(stageDir, resolvedDest);
    } else {
      const backupDir = path.join(
        realParentDir,
        `.dsh-zip-old-${process.pid}-${randomBytes(6).toString('hex')}`,
      );
      await rename(resolvedDest, backupDir);
      try {
        await rename(stageDir, resolvedDest);
      } catch (swapErr) {
        await rename(backupDir, resolvedDest).catch(() => {});
        throw swapErr;
      }
      await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  return { extractedFilesCount };
}
