import { constants as fsConstants, type BigIntStats, type Stats } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { GgufHeaderMetadataSummary } from '../shared/index.js';
import { isPathInsideRoot, PathBoundaryViolationError } from './network-security.js';

export const ALLOWED_GGUF_EXTENSION = '.gguf';

const GGUF_MAGIC_BYTES = [0x47, 0x47, 0x55, 0x46] as const; // 'GGUF'
const MAX_GGUF_HEADER_SCAN_BYTES = 8 * 1024 * 1024; // 8 MiB bounded header read
const MAX_GGUF_TENSOR_COUNT = 100_000;
const MAX_GGUF_KV_COUNT = 65_536;
const MAX_GGUF_STRING_BYTES = 256 * 1024;
const MAX_GGUF_ARRAY_LEN = 65_536;
const MAX_GGUF_DIMS = 8;
const MAX_GGML_TYPE_ENUM = 39;

export type GgufSecurityErrorCode =
  | 'E_GGUF_EXTENSION_FORBIDDEN'
  | 'E_GGUF_PATH_TRAVERSAL'
  | 'E_GGUF_DISGUISED_FORMAT'
  | 'E_GGUF_INVALID_MAGIC'
  | 'E_GGUF_UNSUPPORTED_VERSION'
  | 'E_GGUF_UNSUPPORTED_TENSOR_TYPE'
  | 'E_GGUF_CORRUPT_HEADER'
  | 'E_GGUF_TENSOR_OUT_OF_BOUNDS';

export class GgufSecurityError extends Error {
  readonly code: GgufSecurityErrorCode;
  readonly httpStatus: number;

  constructor(code: GgufSecurityErrorCode, httpStatus: number, message: string) {
    super(message);
    this.name = 'GgufSecurityError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const GGUF_FILE_TYPE_LABELS: Readonly<Record<number, string>> = {
  0: 'F32',
  1: 'F16',
  2: 'Q4_0',
  3: 'Q4_1',
  7: 'Q8_0',
  8: 'Q5_0',
  9: 'Q5_1',
  10: 'Q2_K',
  11: 'Q3_K_S',
  12: 'Q3_K_M',
  13: 'Q3_K_L',
  14: 'Q4_K_S',
  15: 'Q4_K_M',
  16: 'Q5_K_S',
  17: 'Q5_K_M',
  18: 'Q6_K',
  19: 'IQ2_XXS',
  20: 'IQ2_XS',
  21: 'IQ3_XXS',
  22: 'IQ1_S',
  23: 'IQ4_NL',
  24: 'IQ3_S',
  25: 'IQ2_S',
  26: 'IQ4_XS',
  30: 'BF16',
};

/**
 * GGML block geometry `[blockElements, typeSizeBytes]` for common quantized & float tensor types
 * so we can catch truncated tensor payloads deterministically without reading multi-GB weights.
 */
const GGML_BLOCK_SPECS: Readonly<Record<number, readonly [number, number]>> = {
  0: [1, 4], // F32
  1: [1, 2], // F16
  2: [32, 18], // Q4_0
  3: [32, 20], // Q4_1
  6: [32, 22], // Q5_0
  7: [32, 24], // Q5_1
  8: [32, 34], // Q8_0
  9: [32, 36], // Q8_1
  10: [256, 84], // Q2_K
  11: [256, 110], // Q3_K
  12: [256, 144], // Q4_K
  13: [256, 176], // Q5_K
  14: [256, 210], // Q6_K
  15: [256, 292], // Q8_K
  24: [1, 1], // I8
  25: [1, 2], // I16
  26: [1, 4], // I32
  27: [1, 8], // I64
  28: [1, 8], // F64
  30: [1, 2], // BF16
};

export function mapGgufFileTypeToQuantLabel(
  fileTypeCode: number | null | undefined,
  filenameHint?: string,
): string {
  if (typeof fileTypeCode === 'number' && GGUF_FILE_TYPE_LABELS[fileTypeCode]) {
    return GGUF_FILE_TYPE_LABELS[fileTypeCode]!;
  }
  if (filenameHint) {
    const match = /\b(iq[1-4]_[a-z]+|q[2-8]_[01klms_]+|bf16|f16|f32)\b/i.exec(
      filenameHint.replace(/[.-]/g, '_'),
    );
    if (match?.[1]) {
      return match[1].toUpperCase();
    }
  }
  return 'GGUF';
}

const STRICT_SAFE_GGUF_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,122}\.gguf$/;
const WINDOWS_RESERVED_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * R2-13: Strictly validates a GGUF filename WITHOUT rewriting, mutating, collapsing, or truncating it.
 * The verified filename MUST be byte-for-byte identical to the submitted filename (`returned === rawName`);
 * any filename containing unsupported characters, spaces, leading dots, path separators, uppercase suffix,
 * or excessive length is rejected outright rather than silently mapped onto a sibling file!
 */
export function assertSafeGgufFilename(rawName: string, label = '文件名'): string {
  if (typeof rawName !== 'string' || rawName.length === 0 || rawName.trim().length === 0) {
    throw new GgufSecurityError(
      'E_GGUF_EXTENSION_FORBIDDEN',
      422,
      `${label}为空，GGUF 量化加载器仅允许 .gguf 格式文件。`,
    );
  }
  if (rawName !== rawName.trim()) {
    throw new GgufSecurityError(
      'E_GGUF_EXTENSION_FORBIDDEN',
      422,
      `安全白名单拦截：${label}包含首尾空白字符（${JSON.stringify(rawName)}），禁止改写文件名，已拒绝加载。`,
    );
  }
  if (
    rawName.includes('..') ||
    rawName.includes('/') ||
    rawName.includes('\\') ||
    rawName.includes('\0') ||
    /[\x00-\x1f\x7f]/.test(rawName)
  ) {
    throw new GgufSecurityError(
      'E_GGUF_PATH_TRAVERSAL',
      403,
      `检测到非法路径字符（${rawName}），已拦截越界访问尝试。`,
    );
  }
  if (!rawName.endsWith(ALLOWED_GGUF_EXTENSION)) {
    const ext = path.extname(rawName) || '(无扩展名)';
    throw new GgufSecurityError(
      'E_GGUF_EXTENSION_FORBIDDEN',
      422,
      `安全白名单拦截：禁止将 ${ext} 格式（${rawName}）作为 .gguf 量化模型加载（仅支持小写 .gguf 原名）。`,
    );
  }
  const stem = rawName.slice(0, -ALLOWED_GGUF_EXTENSION.length);
  if (
    !STRICT_SAFE_GGUF_FILENAME_RE.test(rawName) ||
    stem.length === 0 ||
    WINDOWS_RESERVED_STEM_RE.test(stem)
  ) {
    throw new GgufSecurityError(
      'E_GGUF_EXTENSION_FORBIDDEN',
      422,
      `安全白名单拦截：GGUF 文件名「${rawName}」包含无法原样支持的字符或长度超限（仅允许 [A-Za-z0-9._-] 且以字母/数字开头、<=128 字符），拒绝清洗改写以免校验与提交对象不一致。`,
    );
  }
  return rawName;
}

function alignOffset(offset: number, alignment: number): number {
  const rem = offset % alignment;
  return rem === 0 ? offset : offset + (alignment - rem);
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && (n & (n - 1)) === 0;
}

/**
 * Pure binary GGUF v2/v3 header, KV metadata, and tensor info bounds validator.
 * Strictly blocks disguised PyTorch ZIP (`.pt`/`.ckpt`), Python Pickle, HTML error pages,
 * executables, unsupported GGUF versions, malformed KV entries, and out-of-bounds tensor offsets.
 */
export function inspectGgufHeaderBuffer(
  buf: Buffer,
  totalFileSizeBytes?: number,
  filenameHint?: string,
): GgufHeaderMetadataSummary {
  const sizeBytes = totalFileSizeBytes ?? buf.length;
  if (sizeBytes < 28 || buf.length < Math.min(28, sizeBytes)) {
    throw new GgufSecurityError(
      'E_GGUF_CORRUPT_HEADER',
      422,
      `文件体积过小（${sizeBytes} bytes），不是完整的 .gguf 量化权重文件。`,
    );
  }

  // 1. Explicit high-risk disguised payload traps BEFORE magic check for crystal-clear diagnostics
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    throw new GgufSecurityError(
      'E_GGUF_DISGUISED_FORMAT',
      422,
      'GGUF 魔数安全拦截：检测到 ZIP / PyTorch 归档魔数（PK\\x03\\x04），严禁将 .pt/.ckpt 伪装为 .gguf 加载。',
    );
  }
  if (buf[0] === 0x80 && (buf[1] ?? 0) >= 0x02 && (buf[1] ?? 0) <= 0x05) {
    throw new GgufSecurityError(
      'E_GGUF_DISGUISED_FORMAT',
      422,
      'GGUF 魔数安全拦截：检测到 Python Pickle 序列化字节流，已拒收高危可执行权重。',
    );
  }
  if ((buf[0] === 0x4d && buf[1] === 0x5a) || (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46)) {
    throw new GgufSecurityError(
      'E_GGUF_DISGUISED_FORMAT',
      422,
      'GGUF 魔数安全拦截：检测到可执行二进制头（PE/ELF），严禁伪装为模型权重。',
    );
  }
  const asciiPrefix = buf.toString('utf8', 0, Math.min(buf.length, 24)).trimStart().toLowerCase();
  if (
    asciiPrefix.startsWith('<!doctype') ||
    asciiPrefix.startsWith('<html') ||
    asciiPrefix.startsWith('<?xml') ||
    asciiPrefix.startsWith('{"error"')
  ) {
    throw new GgufSecurityError(
      'E_GGUF_DISGUISED_FORMAT',
      422,
      'GGUF 响应校验拦截：文件头为 HTML/XML/JSON 错误响应（可能需鉴权或链接失效），并非真实 .gguf 权重。',
    );
  }

  // 2. Exact 4-byte ASCII 'GGUF' magic check
  if (
    buf[0] !== GGUF_MAGIC_BYTES[0] ||
    buf[1] !== GGUF_MAGIC_BYTES[1] ||
    buf[2] !== GGUF_MAGIC_BYTES[2] ||
    buf[3] !== GGUF_MAGIC_BYTES[3]
  ) {
    const hexHead = buf.subarray(0, 4).toString('hex').toUpperCase();
    throw new GgufSecurityError(
      'E_GGUF_INVALID_MAGIC',
      422,
      `GGUF 魔数校验失败：首 4 字节为 0x${hexHead}，不等于标准 GGUF 魔数（0x47475546）。`,
    );
  }

  // 3. Version check (GGUF v2 or v3 LE)
  const version = buf.readUInt32LE(4);
  if (version !== 2 && version !== 3) {
    throw new GgufSecurityError(
      'E_GGUF_UNSUPPORTED_VERSION',
      422,
      `不受支持的 GGUF 规范版本（v${version}），仅支持标准 GGUF v2 / v3 格式。`,
    );
  }

  // 4. Tensor & KV count bounds
  const tensorCountBig = buf.readBigUInt64LE(8);
  const kvCountBig = buf.readBigUInt64LE(16);
  if (tensorCountBig < 1n || tensorCountBig > BigInt(MAX_GGUF_TENSOR_COUNT)) {
    throw new GgufSecurityError(
      'E_GGUF_CORRUPT_HEADER',
      422,
      `GGUF 张量数量异常（tensor_count=${tensorCountBig.toString()}），文件头已损坏。`,
    );
  }
  if (kvCountBig > BigInt(MAX_GGUF_KV_COUNT)) {
    throw new GgufSecurityError(
      'E_GGUF_CORRUPT_HEADER',
      422,
      `GGUF 元数据条目数超出安全上限（kv_count=${kvCountBig.toString()}）。`,
    );
  }

  const tensorCount = Number(tensorCountBig);
  const metadataKvCount = Number(kvCountBig);
  let cursor = 24;

  const ensureAvail = (bytes: number, context: string): void => {
    if (cursor + bytes > buf.length) {
      throw new GgufSecurityError(
        'E_GGUF_CORRUPT_HEADER',
        422,
        `GGUF 头部在解析「${context}」时提前截断（offset=${cursor}, need=${bytes}, buf=${buf.length}）。`,
      );
    }
  };

  const readGgufString = (context: string, maxLen = MAX_GGUF_STRING_BYTES): string => {
    ensureAvail(8, `${context}.len`);
    const lenBig = buf.readBigUInt64LE(cursor);
    cursor += 8;
    if (lenBig > BigInt(maxLen)) {
      throw new GgufSecurityError(
        'E_GGUF_CORRUPT_HEADER',
        422,
        `GGUF 字符串「${context}」长度超出安全上限（${lenBig.toString()} bytes）。`,
      );
    }
    const len = Number(lenBig);
    ensureAvail(len, `${context}.bytes`);
    const str = buf.toString('utf8', cursor, cursor + len);
    cursor += len;
    return str;
  };

  const readTypedValue = (valueType: number, context: string, depth: number): unknown => {
    if (depth > 2) {
      throw new GgufSecurityError('E_GGUF_CORRUPT_HEADER', 422, `GGUF 数组嵌套深度越界（${context}）。`);
    }
    switch (valueType) {
      case 0: {
        ensureAvail(1, context);
        const v = buf.readUInt8(cursor);
        cursor += 1;
        return v;
      }
      case 1: {
        ensureAvail(1, context);
        const v = buf.readInt8(cursor);
        cursor += 1;
        return v;
      }
      case 2: {
        ensureAvail(2, context);
        const v = buf.readUInt16LE(cursor);
        cursor += 2;
        return v;
      }
      case 3: {
        ensureAvail(2, context);
        const v = buf.readInt16LE(cursor);
        cursor += 2;
        return v;
      }
      case 4: {
        ensureAvail(4, context);
        const v = buf.readUInt32LE(cursor);
        cursor += 4;
        return v;
      }
      case 5: {
        ensureAvail(4, context);
        const v = buf.readInt32LE(cursor);
        cursor += 4;
        return v;
      }
      case 6: {
        ensureAvail(4, context);
        const v = buf.readFloatLE(cursor);
        cursor += 4;
        return v;
      }
      case 7: {
        ensureAvail(1, context);
        const raw = buf.readUInt8(cursor);
        cursor += 1;
        if (raw !== 0 && raw !== 1) {
          throw new GgufSecurityError(
            'E_GGUF_CORRUPT_HEADER',
            422,
            `GGUF 布尔元数据值非法（${context}=${raw}）。`,
          );
        }
        return raw === 1;
      }
      case 8:
        return readGgufString(context);
      case 9: {
        ensureAvail(12, `${context}.arrayHeader`);
        const elemType = buf.readUInt32LE(cursor);
        const arrLenBig = buf.readBigUInt64LE(cursor + 4);
        cursor += 12;
        if (arrLenBig > BigInt(MAX_GGUF_ARRAY_LEN)) {
          throw new GgufSecurityError(
            'E_GGUF_CORRUPT_HEADER',
            422,
            `GGUF 数组长度超出上限（${context}: ${arrLenBig.toString()}）。`,
          );
        }
        const arrLen = Number(arrLenBig);
        // Fast-skip fixed-width numeric arrays without allocating huge JS arrays
        const fixedSizes: Readonly<Record<number, number>> = {
          0: 1,
          1: 1,
          2: 2,
          3: 2,
          4: 4,
          5: 4,
          6: 4,
          10: 8,
          11: 8,
          12: 8,
        };
        const fixedWidth = fixedSizes[elemType];
        if (fixedWidth !== undefined) {
          ensureAvail(arrLen * fixedWidth, `${context}.fixedElements`);
          cursor += arrLen * fixedWidth;
          return null;
        }
        for (let i = 0; i < arrLen; i += 1) {
          readTypedValue(elemType, `${context}[${i}]`, depth + 1);
        }
        return null;
      }
      case 10: {
        ensureAvail(8, context);
        const v = Number(buf.readBigUInt64LE(cursor));
        cursor += 8;
        return v;
      }
      case 11: {
        ensureAvail(8, context);
        const v = Number(buf.readBigInt64LE(cursor));
        cursor += 8;
        return v;
      }
      case 12: {
        ensureAvail(8, context);
        const v = buf.readDoubleLE(cursor);
        cursor += 8;
        return v;
      }
      default:
        throw new GgufSecurityError(
          'E_GGUF_CORRUPT_HEADER',
          422,
          `未知的 GGUF 元数据值类型（type=${valueType}, key=${context}）。`,
        );
    }
  };

  let architecture: string | null = null;
  let modelName: string | null = null;
  let fileTypeCode: number | null = null;
  let alignment = 32;

  for (let i = 0; i < metadataKvCount; i += 1) {
    const key = readGgufString(`kv[${i}].key`, 1024);
    if (!key) {
      throw new GgufSecurityError('E_GGUF_CORRUPT_HEADER', 422, `GGUF 第 ${i} 项元数据键名为空。`);
    }
    ensureAvail(4, `kv[${key}].type`);
    const valueType = buf.readUInt32LE(cursor);
    cursor += 4;
    const val = readTypedValue(valueType, key, 0);

    if (key === 'general.architecture' && typeof val === 'string' && val.trim()) {
      architecture = val.trim();
    } else if (key === 'general.name' && typeof val === 'string' && val.trim()) {
      modelName = val.trim();
    } else if (key === 'general.file_type' && typeof val === 'number' && Number.isInteger(val)) {
      fileTypeCode = val;
    } else if (key === 'general.alignment' && typeof val === 'number' && Number.isInteger(val)) {
      if (!isPowerOfTwo(val) || val > 4096) {
        throw new GgufSecurityError(
          'E_GGUF_CORRUPT_HEADER',
          422,
          `GGUF general.alignment 参数非法（${val}，必须为 <=4096 的 2 的幂）。`,
        );
      }
      alignment = val;
    }
  }

  // 5. Parse tensor_info table & check bounds against data section
  const seenTensorNames = new Set<string>();
  const tensorSpans: Array<{
    readonly name: string;
    readonly offset: bigint;
    readonly minBytes: bigint;
  }> = [];

  for (let t = 0; t < tensorCount; t += 1) {
    const name = readGgufString(`tensor[${t}].name`, 512);
    if (!name || seenTensorNames.has(name)) {
      throw new GgufSecurityError(
        'E_GGUF_CORRUPT_HEADER',
        422,
        `GGUF 张量名称为空或重复（${name || `#${t}`}）。`,
      );
    }
    seenTensorNames.add(name);

    ensureAvail(4, `tensor[${name}].n_dims`);
    const nDims = buf.readUInt32LE(cursor);
    cursor += 4;
    if (nDims < 1 || nDims > MAX_GGUF_DIMS) {
      throw new GgufSecurityError(
        'E_GGUF_CORRUPT_HEADER',
        422,
        `GGUF 张量「${name}」维度数非法（n_dimensions=${nDims}）。`,
      );
    }

    ensureAvail(nDims * 8 + 4 + 8, `tensor[${name}].dimsAndOffset`);
    let elementCount = 1n;
    let firstDim = 0n;
    for (let d = 0; d < nDims; d += 1) {
      const dim = buf.readBigUInt64LE(cursor);
      cursor += 8;
      if (dim < 1n || dim > 1_073_741_824n) {
        throw new GgufSecurityError(
          'E_GGUF_CORRUPT_HEADER',
          422,
          `GGUF 张量「${name}」第 ${d} 维尺寸非法（${dim.toString()}）。`,
        );
      }
      if (d === 0) firstDim = dim;
      elementCount *= dim;
    }

    const ggmlType = buf.readUInt32LE(cursor);
    cursor += 4;
    if (ggmlType > MAX_GGML_TYPE_ENUM || !Object.prototype.hasOwnProperty.call(GGML_BLOCK_SPECS, ggmlType)) {
      throw new GgufSecurityError(
        'E_GGUF_UNSUPPORTED_TENSOR_TYPE',
        422,
        `GGUF 张量「${name}」使用未受支持的量化类型（ggml_type=${ggmlType}，缺少明确块布局定义，已拒绝）。`,
      );
    }

    const relOffset = buf.readBigUInt64LE(cursor);
    cursor += 8;

    const [blockElems, blockBytes] = GGML_BLOCK_SPECS[ggmlType]!;
    const blockElemsBig = BigInt(blockElems);
    if (blockElems > 1 && firstDim % blockElemsBig !== 0n) {
      throw new GgufSecurityError(
        'E_GGUF_CORRUPT_HEADER',
        422,
        `GGUF 量化张量「${name}」内层维度（${firstDim.toString()}）未按块大小（${blockElems}）对齐。`,
      );
    }
    const blocks = elementCount / blockElemsBig;
    const minBytes = blocks * BigInt(blockBytes);
    tensorSpans.push({ name, offset: relOffset, minBytes });
  }

  const headerBytes = cursor;
  const dataSectionOffset = alignOffset(headerBytes, alignment);
  if (dataSectionOffset >= sizeBytes) {
    throw new GgufSecurityError(
      'E_GGUF_TENSOR_OUT_OF_BOUNDS',
      422,
      `GGUF 数据段偏移（${dataSectionOffset}）超出文件总大小（${sizeBytes}），权重文件已截断。`,
    );
  }

  const dataSectionBytesBig = BigInt(sizeBytes - dataSectionOffset);
  for (const span of tensorSpans) {
    if (span.offset >= dataSectionBytesBig || span.offset + span.minBytes > dataSectionBytesBig) {
      throw new GgufSecurityError(
        'E_GGUF_TENSOR_OUT_OF_BOUNDS',
        422,
        `GGUF 张量「${span.name}」数据区间越界（offset=${span.offset.toString()}, minBytes=${span.minBytes.toString()}, avail=${dataSectionBytesBig.toString()}），文件可能下载不完整。`,
      );
    }
  }

  return {
    version,
    tensorCount,
    metadataKvCount,
    architecture,
    modelName,
    fileTypeCode,
    quantizationLabel: mapGgufFileTypeToQuantLabel(fileTypeCode, filenameHint),
    alignment,
    headerBytes,
    dataSectionOffset,
    sizeBytes,
  };
}

/**
 * Opens a `.gguf` file on disk, reads its bounded prefix (up to 8 MiB), and validates
 * GGUF v2/v3 magic, KV metadata schema, and tensor payload boundaries.
 */
export async function verifyGgufFile(filePath: string): Promise<GgufHeaderMetadataSummary> {
  const st = await stat(filePath);
  if (!st.isFile()) {
    throw new GgufSecurityError('E_GGUF_CORRUPT_HEADER', 422, `路径不是普通文件：${filePath}`);
  }
  const sizeBytes = st.size;
  const readLen = Math.min(sizeBytes, MAX_GGUF_HEADER_SCAN_BYTES);
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, 0);
    return inspectGgufHeaderBuffer(
      bytesRead === readLen ? buf : buf.subarray(0, bytesRead),
      sizeBytes,
      path.basename(filePath),
    );
  } finally {
    await fh.close();
  }
}

/**
 * R2-13: Verifies a `.gguf` file strictly within a trusted `rootDir` using non-following `lstat`
 * chain validation + `O_NOFOLLOW` single-handle open + `(dev, ino)` handle verification, reading
 * ONLY the bounded GGUF header prefix (<= 8 MiB) from the already-opened handle.
 *
 * Returns `null` if the path does not exist inside `rootDir`; throws `PathBoundaryViolationError`
 * when any intermediate directory (e.g. `models/unet` or `models/clip`) or leaf is a symlink/junction.
 */
export async function verifyGgufFileWithinRealRoot(
  rootDir: string,
  candidatePath: string,
): Promise<GgufHeaderMetadataSummary | null> {
  if (rootDir.includes('\0') || candidatePath.includes('\0')) {
    throw new PathBoundaryViolationError('GGUF 路径包含非法空字节，已拒绝访问。');
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isPathInsideRoot(resolvedRoot, resolvedCandidate, { allowEqual: false })) {
    throw new PathBoundaryViolationError('GGUF 路径超出可信共享根目录边界，已拒绝访问。');
  }

  let realRoot: string;
  try {
    const rootLstat = await lstat(resolvedRoot);
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
      throw new PathBoundaryViolationError('受控共享根目录为符号链接或目录联接，已拒绝访问。');
    }
    realRoot = await realpath(resolvedRoot);
  } catch (err) {
    if (err instanceof PathBoundaryViolationError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }

  const relSegments = path
    .relative(resolvedRoot, resolvedCandidate)
    .split(path.sep)
    .filter((s) => s.length > 0);
  if (relSegments.length === 0 || relSegments.some((s) => s === '.' || s === '..')) {
    throw new PathBoundaryViolationError('GGUF 相对路径非法，已拒绝访问。');
  }

  let walk = realRoot;
  for (let i = 0; i < relSegments.length; i += 1) {
    walk = path.join(walk, relSegments[i]!);
    let st: Stats;
    try {
      st = await lstat(walk);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new PathBoundaryViolationError(
        '检测到 GGUF 模型目录或文件包含符号链接/目录联接（Junction），已拒绝访问。',
      );
    }
    if (i < relSegments.length - 1 && !st.isDirectory()) return null;
    if (i === relSegments.length - 1 && !st.isFile()) {
      throw new PathBoundaryViolationError('GGUF 目标路径不是普通文件，已拒绝访问。');
    }
  }

  const canonicalTarget = walk;
  if (!isPathInsideRoot(realRoot, canonicalTarget, { allowEqual: false })) {
    throw new PathBoundaryViolationError('GGUF 规范路径超出可信共享根目录边界，已拒绝访问。');
  }

  const openFlags =
    fsConstants.O_RDONLY |
    (typeof (fsConstants as Record<string, number>).O_NOFOLLOW === 'number'
      ? (fsConstants as Record<string, number>).O_NOFOLLOW!
      : 0);

  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(canonicalTarget, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new PathBoundaryViolationError('检测到 GGUF 符号链接打开拦截（O_NOFOLLOW），已拒绝访问。');
    }
    throw err;
  }

  try {
    const handleStat = await fh.stat({ bigint: true });
    if (!handleStat.isFile()) {
      throw new PathBoundaryViolationError('GGUF 句柄不是普通文件，已拒绝访问。');
    }
    const postLeaf: BigIntStats = await lstat(canonicalTarget, { bigint: true });
    if (
      postLeaf.isSymbolicLink() ||
      postLeaf.dev !== handleStat.dev ||
      postLeaf.ino !== handleStat.ino
    ) {
      throw new PathBoundaryViolationError('GGUF 打开核验期间目标文件发生并发替换，已拒绝访问。');
    }
    const sizeBytes = Number(handleStat.size);
    const readLen = Math.min(sizeBytes, MAX_GGUF_HEADER_SCAN_BYTES);
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, 0);
    return inspectGgufHeaderBuffer(
      bytesRead === readLen ? buf : buf.subarray(0, bytesRead),
      sizeBytes,
      path.basename(canonicalTarget),
    );
  } finally {
    await fh.close().catch(() => {});
  }
}
