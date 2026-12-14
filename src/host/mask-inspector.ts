import { referenceInputs } from '../compiler/creative-guards.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { chmod, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { collectActiveWorkflowTopology } from '../compiler/index.js';
import type {
  MeasuredInpaintMaskInfo,
  MeasuredInputImageInfo,
  ScratchBlockNode,
  ScratchWorkspaceAst,
} from '../shared/index.js';
import {
  canonicalTmpdir,
  isPathInsideRoot,
  PathBoundaryViolationError,
  readFileWithinRealRoot,
  resolveRealPathWithinRoot,
  sniffSafeRasterImage,
} from './network-security.js';

export const FROZEN_MASKS_SUBDIR = '_frozen_masks';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_DECOMPRESSED_PNG_BYTES = 128 * 1024 * 1024; // 128 MiB cap against PNG zip bombs
const MAX_MASK_DIMENSION = 16384;

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterScanlines(
  raw: Buffer,
  width: number,
  height: number,
  bytesPerPixel: number,
  strideBytes: number,
): Uint8Array | null {
  const expectedRowBytes = 1 + strideBytes;
  if (raw.length < expectedRowBytes * height) return null;
  const out = new Uint8Array(strideBytes * height);

  for (let y = 0; y < height; y += 1) {
    const srcRowStart = y * expectedRowBytes;
    const dstRowStart = y * strideBytes;
    const filterType = raw[srcRowStart]!;

    for (let x = 0; x < strideBytes; x += 1) {
      const filt = raw[srcRowStart + 1 + x]!;
      const left = x >= bytesPerPixel ? out[dstRowStart + x - bytesPerPixel]! : 0;
      const up = y > 0 ? out[dstRowStart - strideBytes + x]! : 0;
      const upLeft =
        y > 0 && x >= bytesPerPixel ? out[dstRowStart - strideBytes + x - bytesPerPixel]! : 0;

      let recon: number;
      switch (filterType) {
        case 0:
          recon = filt;
          break;
        case 1:
          recon = (filt + left) & 0xff;
          break;
        case 2:
          recon = (filt + up) & 0xff;
          break;
        case 3:
          recon = (filt + ((left + up) >>> 1)) & 0xff;
          break;
        case 4:
          recon = (filt + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          return null;
      }
      out[dstRowStart + x] = recon;
    }
  }
  return out;
}

export interface AnalyzedPngMaskResult {
  readonly maskAreaKnown: boolean;
  readonly maskAreaRatio?: number;
  readonly width?: number;
  readonly height?: number;
  readonly reasonZh?: string;
}

/**
 * Decodes a PNG buffer and measures the real masked area ratio according to ComfyUI's
 * `LoadImage` / `LoadImageMask(channel='alpha')` semantics (`mask = 1 - alpha / maxAlpha`).
 *
 * Fails closed (`maskAreaKnown: false`) when the file is not a valid PNG, is interlaced/unsupported,
 * or carries no alpha channel (so an unverified image can never bypass Redline 3).
 */
export function analyzePngMaskAreaRatio(bytes: Buffer): AnalyzedPngMaskResult {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { maskAreaKnown: false, reasonZh: '遮罩文件不是合法 PNG，按未知面积阻断。' };
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = -1;
  let trnsChunk: Buffer | null = null;
  const idatChunks: Buffer[] = [];
  let sawIhdr = false;

  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      return { maskAreaKnown: false, reasonZh: '遮罩 PNG 块结构截断，无法测量面积。' };
    }
    const data = bytes.subarray(dataStart, dataEnd);

    if (type === 'IHDR') {
      if (length < 13) {
        return { maskAreaKnown: false, reasonZh: '遮罩 PNG IHDR 长度非法。' };
      }
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      const compression = data[10]!;
      const filterMethod = data[11]!;
      interlace = data[12]!;
      if (
        width <= 0 ||
        height <= 0 ||
        width > MAX_MASK_DIMENSION ||
        height > MAX_MASK_DIMENSION ||
        compression !== 0 ||
        filterMethod !== 0
      ) {
        return { maskAreaKnown: false, reasonZh: '遮罩 PNG 分辨率或头参数不受支持。' };
      }
      sawIhdr = true;
    } else if (type === 'tRNS') {
      trnsChunk = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  if (!sawIhdr || idatChunks.length === 0) {
    return { maskAreaKnown: false, reasonZh: '遮罩 PNG 缺少 IHDR 或 IDAT 数据。' };
  }

  if (interlace !== 0) {
    return { maskAreaKnown: false, reasonZh: '暂不支持隔行交错 PNG 遮罩解析，按未知面积阻断。' };
  }

  const hasExplicitAlpha = colorType === 4 || colorType === 6;
  const hasIndexedAlpha = colorType === 3 && trnsChunk !== null && trnsChunk.length > 0;
  if (!hasExplicitAlpha && !hasIndexedAlpha) {
    return {
      maskAreaKnown: false,
      width,
      height,
      reasonZh: '遮罩 PNG 不包含 Alpha 通道，无法确认 ComfyUI LoadImageMask 真实占比。',
    };
  }

  if (
    (hasExplicitAlpha && bitDepth !== 8 && bitDepth !== 16) ||
    (hasIndexedAlpha && bitDepth !== 1 && bitDepth !== 2 && bitDepth !== 4 && bitDepth !== 8)
  ) {
    return {
      maskAreaKnown: false,
      width,
      height,
      reasonZh: `不支持的遮罩 PNG 位深（${bitDepth}-bit），按未知面积阻断。`,
    };
  }

  const channels = colorType === 6 ? 4 : colorType === 4 ? 2 : 1;
  const strideBytes = Math.ceil((width * channels * bitDepth) / 8);
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const expectedInflated = (1 + strideBytes) * height;
  if (expectedInflated > MAX_DECOMPRESSED_PNG_BYTES) {
    return { maskAreaKnown: false, width, height, reasonZh: '遮罩 PNG 解压尺寸超限，按未知面积阻断。' };
  }

  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks), {
      maxOutputLength: Math.min(MAX_DECOMPRESSED_PNG_BYTES, expectedInflated + 4096),
    });
  } catch {
    return { maskAreaKnown: false, width, height, reasonZh: '遮罩 PNG 压缩流损坏，无法测量面积。' };
  }

  const pixels = unfilterScanlines(inflated, width, height, bpp, strideBytes);
  if (!pixels) {
    return { maskAreaKnown: false, width, height, reasonZh: '遮罩 PNG 滤镜解码失败，按未知面积阻断。' };
  }

  let maskSum = 0;
  const totalPixels = width * height;

  if (colorType === 6 || colorType === 4) {
    const bytesPerSample = bitDepth === 16 ? 2 : 1;
    const alphaOffsetInPixel = (channels - 1) * bytesPerSample;
    const maxAlpha = bitDepth === 16 ? 65535 : 255;

    for (let y = 0; y < height; y += 1) {
      const rowBase = y * strideBytes;
      for (let x = 0; x < width; x += 1) {
        const pIdx = rowBase + x * bpp + alphaOffsetInPixel;
        const alpha =
          bitDepth === 16
            ? ((pixels[pIdx]! << 8) | pixels[pIdx + 1]!)
            : pixels[pIdx]!;
        maskSum += 1 - alpha / maxAlpha;
      }
    }
  } else if (colorType === 3 && trnsChunk) {
    const maskBits = (1 << bitDepth) - 1;
    const samplesPerByte = 8 / bitDepth;
    for (let y = 0; y < height; y += 1) {
      const rowBase = y * strideBytes;
      for (let x = 0; x < width; x += 1) {
        const byteIdx = rowBase + Math.floor(x / samplesPerByte);
        const shift = 8 - bitDepth * ((x % samplesPerByte) + 1);
        const paletteIdx = (pixels[byteIdx]! >>> shift) & maskBits;
        const alpha = paletteIdx < trnsChunk.length ? trnsChunk[paletteIdx]! : 255;
        maskSum += 1 - alpha / 255;
      }
    }
  }

  const ratio = Math.max(0, Math.min(1, Number((maskSum / totalPixels).toFixed(6))));
  return {
    maskAreaKnown: true,
    maskAreaRatio: ratio,
    width,
    height,
  };
}

export function resolveEffectiveInpaintMaskSource(block: ScratchBlockNode): string {
  const maskPath = typeof block.params.maskPath === 'string' ? block.params.maskPath.trim() : '';
  if (maskPath.length > 0) return maskPath;
  const imagePath = typeof block.params.imagePath === 'string' ? block.params.imagePath.trim() : '';
  return imagePath;
}

function sanitizeSnapshotExt(sourcePath: string, defaultExt = '.png'): string {
  const rawExt = path.extname(sourcePath).toLowerCase();
  if (rawExt === '.png' || rawExt === '.jpg' || rawExt === '.jpeg' || rawExt === '.webp') {
    return rawExt;
  }
  return defaultExt;
}

/**
 * Derives a write-isolated host-private snapshot staging root that is NEVER inside the mutable
 * shared `ComfyUI-Shared/input` tree (R1-07 P0).
 */
export function resolveIsolatedFrozenStagingRoot(
  sourceInputDir: string,
  explicitFrozenStagingDir?: string,
): string {
  const resolvedSource = path.resolve(sourceInputDir);
  if (explicitFrozenStagingDir && explicitFrozenStagingDir.trim().length > 0) {
    const candidate = path.resolve(explicitFrozenStagingDir);
    if (!isPathInsideRoot(resolvedSource, candidate, { allowEqual: true })) {
      return candidate;
    }
  }
  const sourceBucket = createHash('sha256')
    .update(process.platform === 'win32' ? resolvedSource.toLowerCase() : resolvedSource)
    .digest('hex')
    .slice(0, 16);
  return path.join(canonicalTmpdir(), 'dsh-comfy-scratch-frozen-inputs', sourceBucket);
}

interface PersistedSnapshotLocation {
  readonly relPath: string;
  readonly absPath: string;
}

/**
 * R1-07: Persists verified mask/reference-image bytes into a write-isolated host-private directory
 * (`mode: 0o700`, file `mode: 0o444`) completely outside `ComfyUI-Shared/input`, re-verifying
 * SHA-256 and non-symlink status so shared-input writers cannot tamper with frozen bytes.
 */
async function persistImmutableInputSnapshot(
  frozenStagingRoot: string,
  bytes: Buffer,
  sha256Hex: string,
  ext = '.png',
  subdir = FROZEN_MASKS_SUBDIR,
): Promise<PersistedSnapshotLocation> {
  await mkdir(frozenStagingRoot, { recursive: true, mode: 0o700 });
  const realRoot = await realpath(path.resolve(frozenStagingRoot));
  const frozenDir = path.join(realRoot, subdir);
  await mkdir(frozenDir, { recursive: true, mode: 0o700 });
  await resolveRealPathWithinRoot(realRoot, frozenDir, {
    requireFile: false,
    allowRootDir: false,
  });

  const fileName = `${sha256Hex}${ext}`;
  const targetPath = path.join(frozenDir, fileName);
  const relPath = `${subdir}/${fileName}`;

  try {
    const st = await lstat(targetPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      const existing = await readFile(targetPath);
      const existingSha = createHash('sha256').update(existing).digest('hex');
      if (existingSha === sha256Hex) {
        await chmod(targetPath, 0o444).catch(() => {});
        return { relPath, absPath: targetPath };
      }
    }
    await chmod(targetPath, 0o600).catch(() => {});
    await unlink(targetPath).catch(() => {});
  } catch {
    // Snapshot does not exist yet
  }

  const tmpPath = path.join(frozenDir, `.${fileName}.tmp.${randomBytes(6).toString('hex')}`);
  try {
    await writeFile(tmpPath, bytes, { flag: 'wx', mode: 0o444 });
    await chmod(tmpPath, 0o444).catch(() => {});
    await rename(tmpPath, targetPath);
    await chmod(targetPath, 0o444).catch(() => {});
    const verifyBytes = await readFile(targetPath);
    if (createHash('sha256').update(verifyBytes).digest('hex') !== sha256Hex) {
      throw new Error('固化快照写入后 SHA-256 校验不一致。');
    }
  } catch (err) {
    await chmod(tmpPath, 0o600).catch(() => {});
    await unlink(tmpPath).catch(() => {});
    try {
      const st = await lstat(targetPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const existing = await readFile(targetPath);
        if (createHash('sha256').update(existing).digest('hex') === sha256Hex) {
          await chmod(targetPath, 0o444).catch(() => {});
          return { relPath, absPath: targetPath };
        }
      }
    } catch {
      // fall through
    }
    throw err;
  }
  return { relPath, absPath: targetPath };
}

function persistImmutableInputSnapshotSync(
  frozenStagingRoot: string,
  bytes: Buffer,
  sha256Hex: string,
  ext = '.png',
  subdir = FROZEN_MASKS_SUBDIR,
): PersistedSnapshotLocation {
  mkdirSync(frozenStagingRoot, { recursive: true, mode: 0o700 });
  const realRoot = realpathSync(path.resolve(frozenStagingRoot));
  const frozenDir = path.join(realRoot, subdir);
  mkdirSync(frozenDir, { recursive: true, mode: 0o700 });
  const realFrozenDir = realpathSync(frozenDir);
  if (!isPathInsideRoot(realRoot, realFrozenDir, { allowEqual: false })) {
    throw new PathBoundaryViolationError('_frozen_masks 目录逃逸出隔离快照根边界。');
  }

  const fileName = `${sha256Hex}${ext}`;
  const targetPath = path.join(realFrozenDir, fileName);
  const relPath = `${subdir}/${fileName}`;

  try {
    const st = lstatSync(targetPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      const existing = readFileSync(targetPath);
      if (createHash('sha256').update(existing).digest('hex') === sha256Hex) {
        try {
          chmodSync(targetPath, 0o444);
        } catch {
          // ignore
        }
        return { relPath, absPath: targetPath };
      }
    }
    try {
      chmodSync(targetPath, 0o600);
      unlinkSync(targetPath);
    } catch {
      // ignore
    }
  } catch {
    // Snapshot does not exist yet
  }

  const tmpPath = path.join(realFrozenDir, `.${fileName}.tmp.${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(tmpPath, bytes, { flag: 'wx', mode: 0o444 });
    try {
      chmodSync(tmpPath, 0o444);
    } catch {
      // ignore
    }
    renameSync(tmpPath, targetPath);
    try {
      chmodSync(targetPath, 0o444);
    } catch {
      // ignore
    }
    const verifyBytes = readFileSync(targetPath);
    if (createHash('sha256').update(verifyBytes).digest('hex') !== sha256Hex) {
      throw new Error('固化快照写入后 SHA-256 校验不一致。');
    }
  } catch (err) {
    try {
      chmodSync(tmpPath, 0o600);
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    try {
      const st = lstatSync(targetPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const existing = readFileSync(targetPath);
        if (createHash('sha256').update(existing).digest('hex') === sha256Hex) {
          try {
            chmodSync(targetPath, 0o444);
          } catch {
            // ignore
          }
          return { relPath, absPath: targetPath };
        }
      }
    } catch {
      // fall through
    }
    throw err;
  }
  return { relPath, absPath: targetPath };
}

function inspectMaskBuffer(
  sourcePath: string,
  bytes: Buffer,
  frozenMask?: PersistedSnapshotLocation,
  frozenImage?: PersistedSnapshotLocation,
  imageFingerprint?: string,
): MeasuredInpaintMaskInfo {
  const sha256Hex = createHash('sha256').update(bytes).digest('hex');
  const fingerprint = `sha256:${sha256Hex}`;
  const analyzed = analyzePngMaskAreaRatio(bytes);
  if (!analyzed.maskAreaKnown || typeof analyzed.maskAreaRatio !== 'number') {
    return {
      sourcePath,
      fingerprint,
      maskAreaKnown: false,
      ...(analyzed.reasonZh ? { reasonZh: analyzed.reasonZh } : {}),
    };
  }
  return {
    sourcePath,
    fingerprint,
    maskAreaKnown: true,
    maskAreaRatio: analyzed.maskAreaRatio,
    ...(frozenMask ? { frozenRelPath: frozenMask.relPath, frozenMaskAbsPath: frozenMask.absPath } : {}),
    ...(frozenImage
      ? {
          frozenImageRelPath: frozenImage.relPath,
          frozenImageAbsPath: frozenImage.absPath,
          ...(imageFingerprint ? { imageFingerprint } : {}),
        }
      : {}),
  };
}

export async function measureMaskFileInInputDir(
  inputDir: string,
  relPath: string,
  separateImageRelPath?: string,
  frozenStagingDir?: string,
): Promise<MeasuredInpaintMaskInfo> {
  const cleaned = relPath.trim();
  if (!cleaned) {
    return {
      sourcePath: '',
      fingerprint: '',
      maskAreaKnown: false,
      reasonZh: '未指定遮罩 PNG 文件路径，按未知面积静态阻断。',
    };
  }

  const isolatedStagingRoot = resolveIsolatedFrozenStagingRoot(inputDir, frozenStagingDir);
  const candidatePath = path.resolve(inputDir, cleaned);
  try {
    const read = await readFileWithinRealRoot(inputDir, candidatePath);
    if (!read) {
      return {
        sourcePath: cleaned,
        fingerprint: '',
        maskAreaKnown: false,
        reasonZh: `ComfyUI-Shared/input 下未找到遮罩文件「${cleaned}」，按未知面积静态阻断。`,
      };
    }
    const sha256Hex = createHash('sha256').update(read.bytes).digest('hex');
    const analyzed = analyzePngMaskAreaRatio(read.bytes);
    if (!analyzed.maskAreaKnown || typeof analyzed.maskAreaRatio !== 'number') {
      return inspectMaskBuffer(cleaned, read.bytes);
    }

    const frozenMask = await persistImmutableInputSnapshot(
      isolatedStagingRoot,
      read.bytes,
      sha256Hex,
      '.png',
    );

    // R1-07 P0: NEVER swallow errors when reading, validating, or freezing `separateImageRelPath`!
    // Every required input MUST be frozen into the isolated snapshot directory before submission!
    let frozenImage: PersistedSnapshotLocation | undefined;
    let frozenImageFingerprint: string | undefined;
    const cleanedImg = separateImageRelPath?.trim() ?? '';
    if (cleanedImg && cleanedImg !== cleaned) {
      const imgCandidate = path.resolve(inputDir, cleanedImg);
      let imgRead: { readonly bytes: Buffer; readonly realPath: string } | null;
      try {
        imgRead = await readFileWithinRealRoot(inputDir, imgCandidate);
      } catch (imgErr) {
        if (imgErr instanceof PathBoundaryViolationError) {
          return {
            sourcePath: cleaned,
            fingerprint: `sha256:${sha256Hex}`,
            maskAreaKnown: false,
            reasonZh: `局部重绘底图路径「${cleanedImg}」超出 ComfyUI-Shared/input 安全边界，已静态阻断。`,
          };
        }
        return {
          sourcePath: cleaned,
          fingerprint: `sha256:${sha256Hex}`,
          maskAreaKnown: false,
          reasonZh: `无法读取局部重绘底图「${cleanedImg}」：${imgErr instanceof Error ? imgErr.message : String(imgErr)}`,
        };
      }
      if (!imgRead) {
        return {
          sourcePath: cleaned,
          fingerprint: `sha256:${sha256Hex}`,
          maskAreaKnown: false,
          reasonZh: `ComfyUI-Shared/input 下未找到局部重绘底图「${cleanedImg}」，无法完成快照固化，已阻断提交。`,
        };
      }
      const sniffedImg = sniffSafeRasterImage(imgRead.bytes);
      if (!sniffedImg) {
        return {
          sourcePath: cleaned,
          fingerprint: `sha256:${sha256Hex}`,
          maskAreaKnown: false,
          reasonZh: `局部重绘底图「${cleanedImg}」不是合法完整的位图文件，已阻断提交。`,
        };
      }
      const imgSha = createHash('sha256').update(imgRead.bytes).digest('hex');
      frozenImageFingerprint = `sha256:${imgSha}`;
      frozenImage = await persistImmutableInputSnapshot(
        isolatedStagingRoot,
        imgRead.bytes,
        imgSha,
        sanitizeSnapshotExt(cleanedImg, '.png'),
      );
    }

    return inspectMaskBuffer(cleaned, read.bytes, frozenMask, frozenImage, frozenImageFingerprint);
  } catch (err) {
    if (err instanceof PathBoundaryViolationError) {
      return {
        sourcePath: cleaned,
        fingerprint: '',
        maskAreaKnown: false,
        reasonZh: `遮罩路径「${cleaned}」超出 ComfyUI-Shared/input 安全边界，按未知面积静态阻断。`,
      };
    }
    return {
      sourcePath: cleaned,
      fingerprint: '',
      maskAreaKnown: false,
      reasonZh: `无法读取或固化遮罩文件「${cleaned}」：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function measureMaskFileInInputDirSync(
  inputDir: string,
  relPath: string,
  separateImageRelPath?: string,
  frozenStagingDir?: string,
): MeasuredInpaintMaskInfo {
  const cleaned = relPath.trim();
  if (!cleaned) {
    return {
      sourcePath: '',
      fingerprint: '',
      maskAreaKnown: false,
      reasonZh: '未指定遮罩 PNG 文件路径，按未知面积静态阻断。',
    };
  }
  if (cleaned.includes('\0') || inputDir.includes('\0')) {
    return {
      sourcePath: cleaned,
      fingerprint: '',
      maskAreaKnown: false,
      reasonZh: '遮罩路径包含非法空字节，按未知面积静态阻断。',
    };
  }

  const isolatedStagingRoot = resolveIsolatedFrozenStagingRoot(inputDir, frozenStagingDir);
  const resolvedRoot = path.resolve(inputDir);
  const candidatePath = path.resolve(resolvedRoot, cleaned);
  if (!isPathInsideRoot(resolvedRoot, candidatePath)) {
    return {
      sourcePath: cleaned,
      fingerprint: '',
      maskAreaKnown: false,
      reasonZh: `遮罩路径「${cleaned}」超出 ComfyUI-Shared/input 安全边界，按未知面积静态阻断。`,
    };
  }

  try {
    const realRoot = realpathSync(resolvedRoot);
    const realTarget = realpathSync(candidatePath);
    if (!isPathInsideRoot(realRoot, realTarget)) {
      return {
        sourcePath: cleaned,
        fingerprint: '',
        maskAreaKnown: false,
        reasonZh: `遮罩路径「${cleaned}」通过链接逃逸出 ComfyUI-Shared/input 边界，按未知面积静态阻断。`,
      };
    }
    const st = statSync(realTarget);
    if (!st.isFile()) {
      return {
        sourcePath: cleaned,
        fingerprint: '',
        maskAreaKnown: false,
        reasonZh: `遮罩路径「${cleaned}」不是普通文件，按未知面积静态阻断。`,
      };
    }
    const bytes = readFileSync(realTarget);
    const analyzed = analyzePngMaskAreaRatio(bytes);
    if (!analyzed.maskAreaKnown || typeof analyzed.maskAreaRatio !== 'number') {
      return inspectMaskBuffer(cleaned, bytes);
    }
    const sha256Hex = createHash('sha256').update(bytes).digest('hex');
    const frozenMask = persistImmutableInputSnapshotSync(
      isolatedStagingRoot,
      bytes,
      sha256Hex,
      '.png',
    );

    let frozenImage: PersistedSnapshotLocation | undefined;
    const cleanedImg = separateImageRelPath?.trim() ?? '';
    if (cleanedImg && cleanedImg !== cleaned) {
      if (cleanedImg.includes('\0')) {
        return {
          sourcePath: cleaned,
          fingerprint: `sha256:${sha256Hex}`,
          maskAreaKnown: false,
          reasonZh: '局部重绘底图路径包含非法空字节，已静态阻断。',
        };
      }
      const imgCandidate = path.resolve(resolvedRoot, cleanedImg);
      if (!isPathInsideRoot(resolvedRoot, imgCandidate)) {
        return {
          sourcePath: cleaned,
          fingerprint: `sha256:${sha256Hex}`,
          maskAreaKnown: false,
          reasonZh: `局部重绘底图路径「${cleanedImg}」超出 ComfyUI-Shared/input 安全边界，已静态阻断。`,
        };
      }
      let realImg: string;
      try {
        realImg = realpathSync(imgCandidate);
      } catch {
        return {
          sourcePath: cleaned,
          fingerprint: `sha256:${sha256Hex}`,
          maskAreaKnown: false,
          reasonZh: `ComfyUI-Shared/input 下未找到局部重绘底图「${cleanedImg}」，无法完成快照固化，已阻断提交。`,
        };
      }
      if (!isPathInsideRoot(realRoot, realImg) || !statSync(realImg).isFile()) {
        return {
          sourcePath: cleaned,
          fingerprint: `sha256:${sha256Hex}`,
          maskAreaKnown: false,
          reasonZh: `局部重绘底图「${cleanedImg}」不是受控目录内的普通文件，已静态阻断。`,
        };
      }
      const imgBytes = readFileSync(realImg);
      if (!sniffSafeRasterImage(imgBytes)) {
        return {
          sourcePath: cleaned,
          fingerprint: `sha256:${sha256Hex}`,
          maskAreaKnown: false,
          reasonZh: `局部重绘底图「${cleanedImg}」不是合法完整的位图文件，已阻断提交。`,
        };
      }
      const imgSha = createHash('sha256').update(imgBytes).digest('hex');
      frozenImage = persistImmutableInputSnapshotSync(
        isolatedStagingRoot,
        imgBytes,
        imgSha,
        sanitizeSnapshotExt(cleanedImg, '.png'),
      );
      return inspectMaskBuffer(cleaned, bytes, frozenMask, frozenImage, `sha256:${imgSha}`);
    }

    return inspectMaskBuffer(cleaned, bytes, frozenMask, frozenImage);
  } catch (err) {
    return {
      sourcePath: cleaned,
      fingerprint: '',
      maskAreaKnown: false,
      reasonZh: `ComfyUI-Shared/input 下未找到或无法固化遮罩文件「${cleaned}」（${err instanceof Error ? err.message : String(err)}），按未知面积静态阻断。`,
    };
  }
}

function hydrateWorkspaceWithMeasuredMasks(
  workspace: ScratchWorkspaceAst,
  measuredMasks: Readonly<Record<string, MeasuredInpaintMaskInfo>>,
): ScratchWorkspaceAst {
  const keys = Object.keys(measuredMasks);
  if (keys.length === 0) return workspace;

  let changed = false;
  const nextBlocks: Record<string, ScratchBlockNode> = { ...workspace.blocks };

  for (const blockId of keys) {
    const block = workspace.blocks[blockId];
    const measured = measuredMasks[blockId];
    if (!block || !measured) continue;

    const nextRatio = measured.maskAreaKnown ? (measured.maskAreaRatio ?? 0) : 0;
    const nextKnown = measured.maskAreaKnown === true;
    const nextFingerprint = measured.fingerprint;
    const nextSource = measured.sourcePath;
    const nextFrozenPath = measured.frozenRelPath ?? '';
    const nextFrozenImagePath = measured.frozenImageRelPath ?? '';

    if (
      block.params.maskAreaKnown !== nextKnown ||
      block.params.maskAreaRatio !== nextRatio ||
      block.params.maskFingerprint !== nextFingerprint ||
      block.params.maskMeasuredSource !== nextSource ||
      block.params.maskFrozenPath !== nextFrozenPath ||
      block.params.imageFrozenPath !== nextFrozenImagePath
    ) {
      changed = true;
      nextBlocks[blockId] = {
        ...block,
        params: {
          ...block.params,
          maskAreaKnown: nextKnown,
          maskAreaRatio: nextRatio,
          maskFingerprint: nextFingerprint,
          maskMeasuredSource: nextSource,
          maskFrozenPath: nextFrozenPath,
          imageFrozenPath: nextFrozenImagePath,
        },
      };
    }
  }

  if (!changed) return workspace;
  return {
    ...workspace,
    blocks: nextBlocks,
  };
}

export async function measureWorkspaceInpaintMasks(
  workspace: ScratchWorkspaceAst,
  inputDir: string,
  frozenStagingDir?: string,
): Promise<{
  readonly measuredMasks: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
  readonly hydratedWorkspace: ScratchWorkspaceAst;
}> {
  const measuredMasks: Record<string, MeasuredInpaintMaskInfo> = {};
  const topology = collectActiveWorkflowTopology(workspace);
  for (const block of topology.inpaintBlocks) {
    if (block.disabled) continue;
    const source = resolveEffectiveInpaintMaskSource(block);
    const imagePath = typeof block.params.imagePath === 'string' ? block.params.imagePath.trim() : '';
    measuredMasks[block.id] = await measureMaskFileInInputDir(
      inputDir,
      source,
      imagePath,
      frozenStagingDir,
    );
  }
  return {
    measuredMasks,
    hydratedWorkspace: hydrateWorkspaceWithMeasuredMasks(workspace, measuredMasks),
  };
}

export function measureWorkspaceInpaintMasksSync(
  workspace: ScratchWorkspaceAst,
  inputDir: string,
  frozenStagingDir?: string,
): {
  readonly measuredMasks: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
  readonly hydratedWorkspace: ScratchWorkspaceAst;
} {
  const measuredMasks: Record<string, MeasuredInpaintMaskInfo> = {};
  const topology = collectActiveWorkflowTopology(workspace);
  for (const block of topology.inpaintBlocks) {
    if (block.disabled) continue;
    const source = resolveEffectiveInpaintMaskSource(block);
    const imagePath = typeof block.params.imagePath === 'string' ? block.params.imagePath.trim() : '';
    measuredMasks[block.id] = measureMaskFileInInputDirSync(
      inputDir,
      source,
      imagePath,
      frozenStagingDir,
    );
  }
  return {
    measuredMasks,
    hydratedWorkspace: hydrateWorkspaceWithMeasuredMasks(workspace, measuredMasks),
  };
}

function canonicalExtForMime(mime: string, fallbackName: string): string {
  if (mime === 'image/png') return '.png';
  if (mime === 'image/jpeg') return '.jpg';
  if (mime === 'image/webp') return '.webp';
  if (mime === 'image/gif') return '.gif';
  if (mime === 'image/avif') return '.avif';
  return sanitizeSnapshotExt(fallbackName, '.png');
}

export async function measureInputImageFileInInputDir(
  inputDir: string,
  relPath: string,
  frozenStagingDir?: string,
  creative = false,
): Promise<MeasuredInputImageInfo> {
  const cleaned = relPath.trim();
  if (!cleaned) {
    return {
      sourcePath: '',
      fingerprint: '',
      valid: false,
      reasonZh: '未指定参考输入图像路径，已静态阻断。',
    };
  }
  const isolatedStagingRoot = resolveIsolatedFrozenStagingRoot(inputDir, frozenStagingDir);
  const candidatePath = path.resolve(inputDir, cleaned);

  try {
    const read = await readFileWithinRealRoot(inputDir, candidatePath);
    if (!read) {
      return {
        sourcePath: cleaned,
        fingerprint: '',
        valid: false,
        reasonZh: `input 目录下未找到参考图像文件「${cleaned}」，无法固化只读快照。`,
      };
    }
    const sniffed = sniffSafeRasterImage(read.bytes);
    if (!sniffed) {
      return {
        sourcePath: cleaned,
        fingerprint: '',
        valid: false,
        reasonZh: `文件「${cleaned}」不是合法完整的位图文件（仅允许 PNG/JPG/WebP/GIF/AVIF，严禁 SVG 或脚本伪装）。`,
      };
    }
    const sha256Hex = createHash('sha256').update(read.bytes).digest('hex');
    const frozen = await persistImmutableInputSnapshot(
      isolatedStagingRoot,
      read.bytes,
      sha256Hex,
      canonicalExtForMime(sniffed.mime, cleaned),
      creative ? '_frozen_inputs' : FROZEN_MASKS_SUBDIR,
    );
    return {
      sourcePath: cleaned,
      fingerprint: `sha256:${sha256Hex}`,
      valid: true,
      width: sniffed.width,
      height: sniffed.height,
      mime: sniffed.mime,
      frozenRelPath: frozen.relPath,
      frozenAbsPath: frozen.absPath,
    };
  } catch (err) {
    if (err instanceof PathBoundaryViolationError) {
      return {
        sourcePath: cleaned,
        fingerprint: '',
        valid: false,
        reasonZh: `参考图像路径「${cleaned}」超出 input 安全边界，已静态阻断。`,
      };
    }
    return {
      sourcePath: cleaned,
      fingerprint: '',
      valid: false,
      reasonZh: `无法读取或固化参考图像「${cleaned}」：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function measureInputImageFileInInputDirSync(
  inputDir: string,
  relPath: string,
  frozenStagingDir?: string,
  creative = false,
): MeasuredInputImageInfo {
  const cleaned = relPath.trim();
  if (!cleaned) {
    return {
      sourcePath: '',
      fingerprint: '',
      valid: false,
      reasonZh: '未指定参考输入图像路径，已静态阻断。',
    };
  }
  if (cleaned.includes('\0') || inputDir.includes('\0')) {
    return {
      sourcePath: cleaned,
      fingerprint: '',
      valid: false,
      reasonZh: '参考图像路径包含非法空字节，已静态阻断。',
    };
  }
  const isolatedStagingRoot = resolveIsolatedFrozenStagingRoot(inputDir, frozenStagingDir);
  const resolvedRoot = path.resolve(inputDir);
  const candidatePath = path.resolve(resolvedRoot, cleaned);
  if (!isPathInsideRoot(resolvedRoot, candidatePath)) {
    return {
      sourcePath: cleaned,
      fingerprint: '',
      valid: false,
      reasonZh: `参考图像路径「${cleaned}」超出 input 安全边界，已静态阻断。`,
    };
  }
  try {
    const realRoot = realpathSync(resolvedRoot);
    const realTarget = realpathSync(candidatePath);
    if (!isPathInsideRoot(realRoot, realTarget) || !statSync(realTarget).isFile()) {
      return {
        sourcePath: cleaned,
        fingerprint: '',
        valid: false,
        reasonZh: `参考图像「${cleaned}」不是受控 input 目录内的普通文件，已静态阻断。`,
      };
    }
    const bytes = readFileSync(realTarget);
    const sniffed = sniffSafeRasterImage(bytes);
    if (!sniffed) {
      return {
        sourcePath: cleaned,
        fingerprint: '',
        valid: false,
        reasonZh: `文件「${cleaned}」不是合法完整的位图文件（严禁 SVG 或脚本伪装）。`,
      };
    }
    const sha256Hex = createHash('sha256').update(bytes).digest('hex');
    const frozen = persistImmutableInputSnapshotSync(
      isolatedStagingRoot,
      bytes,
      sha256Hex,
      canonicalExtForMime(sniffed.mime, cleaned),
      creative ? '_frozen_inputs' : FROZEN_MASKS_SUBDIR,
    );
    return {
      sourcePath: cleaned,
      fingerprint: `sha256:${sha256Hex}`,
      valid: true,
      width: sniffed.width,
      height: sniffed.height,
      mime: sniffed.mime,
      frozenRelPath: frozen.relPath,
      frozenAbsPath: frozen.absPath,
    };
  } catch (err) {
    return {
      sourcePath: cleaned,
      fingerprint: '',
      valid: false,
      reasonZh: `input 目录下未找到或无法固化参考图像「${cleaned}」（${err instanceof Error ? err.message : String(err)}）。`,
    };
  }
}

function hydrateWorkspaceWithMeasuredInputImages(
  workspace: ScratchWorkspaceAst,
  measuredInputImages: Readonly<Record<string, MeasuredInputImageInfo>>,
): ScratchWorkspaceAst {
  const keys = Object.keys(measuredInputImages);
  if (keys.length === 0) return workspace;

  let changed = false;
  const nextBlocks: Record<string, ScratchBlockNode> = { ...workspace.blocks };

  for (const blockId of keys) {
    const block = workspace.blocks[blockId];
    const info = measuredInputImages[blockId];
    if (!block || !info) continue;

    const nextFrozen = info.valid ? (info.frozenRelPath ?? '') : '';
    const nextFp = info.valid ? info.fingerprint : '';
    const nextSource = info.sourcePath;

    if (
      block.params.imageFrozenPath !== nextFrozen ||
      block.params.imageFingerprint !== nextFp ||
      block.params.imageMeasuredSource !== nextSource
    ) {
      changed = true;
      nextBlocks[blockId] = {
        ...block,
        params: {
          ...block.params,
          imageFrozenPath: nextFrozen,
          imageFingerprint: nextFp,
          imageMeasuredSource: nextSource,
        },
      };
    }
  }

  return changed ? { ...workspace, blocks: nextBlocks } : workspace;
}

export async function measureWorkspaceInputImages(
  workspace: ScratchWorkspaceAst,
  inputDir: string,
  frozenStagingDir?: string,
): Promise<{
  readonly measuredInputImages: Readonly<Record<string, MeasuredInputImageInfo>>;
  readonly hydratedWorkspace: ScratchWorkspaceAst;
}> {
  const measuredInputImages: Record<string, MeasuredInputImageInfo> = Object.create(null);
  const topology = collectActiveWorkflowTopology(workspace);
  for (const { id, path: imagePath, block } of referenceInputs(topology.activeBlocks)) {
    measuredInputImages[id] = await measureInputImageFileInInputDir(
      inputDir,
      imagePath,
      frozenStagingDir,
      block.kind !== 'image_load_img2img' && block.kind !== 'controlnet_guidance',
    );
  }
  return {
    measuredInputImages,
    hydratedWorkspace: hydrateWorkspaceWithMeasuredInputImages(workspace, measuredInputImages),
  };
}

export function measureWorkspaceInputImagesSync(
  workspace: ScratchWorkspaceAst,
  inputDir: string,
  frozenStagingDir?: string,
): {
  readonly measuredInputImages: Readonly<Record<string, MeasuredInputImageInfo>>;
  readonly hydratedWorkspace: ScratchWorkspaceAst;
} {
  const measuredInputImages: Record<string, MeasuredInputImageInfo> = Object.create(null);
  const topology = collectActiveWorkflowTopology(workspace);
  for (const { id, path: imagePath, block } of referenceInputs(topology.activeBlocks)) {
    measuredInputImages[id] = measureInputImageFileInInputDirSync(
      inputDir,
      imagePath,
      frozenStagingDir,
      block.kind !== 'image_load_img2img' && block.kind !== 'controlnet_guidance',
    );
  }
  return {
    measuredInputImages,
    hydratedWorkspace: hydrateWorkspaceWithMeasuredInputImages(workspace, measuredInputImages),
  };
}
