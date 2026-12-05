import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_INPUT_PNG_DIMENSION = 8192;
const MAX_INFLATED_PNG_BYTES = 64 * 1024 * 1024; // 64 MiB decompression cap (R2 zip-bomb guard)
const MAX_POSTER_DIMENSION = 2400;

export class XyGridCompositorError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'XyGridCompositorError';
    this.code = code;
  }
}

export interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  /** Tightly packed RGBA8 pixel buffer (length === width * height * 4). */
  readonly rgba: Uint8Array;
}

export interface XyGridPosterCellInput {
  readonly row: number;
  readonly col: number;
  readonly pngBytes?: Buffer | null;
  readonly captionAscii: string;
  readonly statusTagAscii?: string;
}

export interface ComposeXyGridPosterParams {
  readonly titleAscii: string;
  readonly rows: number;
  readonly cols: number;
  readonly xHeaders: readonly string[];
  readonly yHeaders?: readonly string[];
  readonly cells: readonly XyGridPosterCellInput[];
  readonly maxCellWidth?: number;
  readonly maxCellHeight?: number;
}

export interface ComposeXyGridPosterResult {
  readonly pngBytes: Buffer;
  readonly width: number;
  readonly height: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
}

/* -------------------------------------------------------------------------- */
/* IEEE 802.3 CRC-32 & Pure-Node PNG Codec (Zero Native C++ Dependencies)     */
/* -------------------------------------------------------------------------- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  if (typeBytes.length !== 4) {
    throw new XyGridCompositorError('E_PNG_CHUNK', `Invalid PNG chunk type: ${type}`);
  }
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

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
  height: number,
  bytesPerPixel: number,
  strideBytes: number,
): Uint8Array {
  const expectedRowBytes = 1 + strideBytes;
  if (raw.length < expectedRowBytes * height) {
    throw new XyGridCompositorError('E_PNG_TRUNCATED', 'PNG 解压后的扫描行字节不足。');
  }
  const out = new Uint8Array(strideBytes * height);

  for (let y = 0; y < height; y += 1) {
    const srcRow = y * expectedRowBytes;
    const dstRow = y * strideBytes;
    const filterType = raw[srcRow]!;

    for (let x = 0; x < strideBytes; x += 1) {
      const filt = raw[srcRow + 1 + x]!;
      const left = x >= bytesPerPixel ? out[dstRow + x - bytesPerPixel]! : 0;
      const up = y > 0 ? out[dstRow - strideBytes + x]! : 0;
      const upLeft =
        y > 0 && x >= bytesPerPixel ? out[dstRow - strideBytes + x - bytesPerPixel]! : 0;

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
          throw new XyGridCompositorError('E_PNG_FILTER', `不支持的 PNG 滤镜类型：${filterType}`);
      }
      out[dstRow + x] = recon;
    }
  }
  return out;
}

/**
 * Pure-Node non-interlaced PNG decoder (supports color types 0, 2, 3, 4, 6; bit depths 1/2/4/8/16)
 * with strict decompression budget guards against PNG zip bombs.
 */
export function decodePngToRgba(bytes: Buffer): DecodedRgbaImage {
  if (!Buffer.isBuffer(bytes) || bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new XyGridCompositorError('E_PNG_SIGNATURE', '输入数据不是合法 PNG 文件。');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = -1;
  let sawIhdr = false;
  let plteChunk: Buffer | null = null;
  let trnsChunk: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      throw new XyGridCompositorError('E_PNG_TRUNCATED', `PNG 块 ${type} 长度越界。`);
    }
    const data = bytes.subarray(dataStart, dataEnd);

    if (type === 'IHDR') {
      if (length < 13) {
        throw new XyGridCompositorError('E_PNG_IHDR', 'PNG IHDR 块长度非法。');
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
        width > MAX_INPUT_PNG_DIMENSION ||
        height > MAX_INPUT_PNG_DIMENSION ||
        compression !== 0 ||
        filterMethod !== 0
      ) {
        throw new XyGridCompositorError(
          'E_PNG_UNSUPPORTED',
          `不支持的 PNG 分辨率或头参数（${width}×${height}）。`,
        );
      }
      sawIhdr = true;
    } else if (type === 'PLTE') {
      plteChunk = data;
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
    throw new XyGridCompositorError('E_PNG_INCOMPLETE', 'PNG 缺少 IHDR 或 IDAT 数据块。');
  }
  if (interlace !== 0) {
    throw new XyGridCompositorError('E_PNG_INTERLACED', '暂不支持隔行交错 PNG 解码。');
  }

  let channels = 0;
  switch (colorType) {
    case 0:
      channels = 1;
      if (![1, 2, 4, 8, 16].includes(bitDepth)) {
        throw new XyGridCompositorError('E_PNG_DEPTH', `不支持的灰度 PNG 位深：${bitDepth}`);
      }
      break;
    case 2:
      channels = 3;
      if (bitDepth !== 8 && bitDepth !== 16) {
        throw new XyGridCompositorError('E_PNG_DEPTH', `不支持的 RGB PNG 位深：${bitDepth}`);
      }
      break;
    case 3:
      channels = 1;
      if (!plteChunk || plteChunk.length < 3) {
        throw new XyGridCompositorError('E_PNG_PALETTE', '索引色 PNG 缺少 PLTE 调色板。');
      }
      if (![1, 2, 4, 8].includes(bitDepth)) {
        throw new XyGridCompositorError('E_PNG_DEPTH', `不支持的索引色 PNG 位深：${bitDepth}`);
      }
      break;
    case 4:
      channels = 2;
      if (bitDepth !== 8 && bitDepth !== 16) {
        throw new XyGridCompositorError('E_PNG_DEPTH', `不支持的灰度+Alpha PNG 位深：${bitDepth}`);
      }
      break;
    case 6:
      channels = 4;
      if (bitDepth !== 8 && bitDepth !== 16) {
        throw new XyGridCompositorError('E_PNG_DEPTH', `不支持的 RGBA PNG 位深：${bitDepth}`);
      }
      break;
    default:
      throw new XyGridCompositorError('E_PNG_COLOR_TYPE', `不支持的 PNG 色彩类型：${colorType}`);
  }

  const strideBytes = Math.ceil((width * channels * bitDepth) / 8);
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const expectedInflated = (1 + strideBytes) * height;
  if (expectedInflated > MAX_INFLATED_PNG_BYTES) {
    throw new XyGridCompositorError('E_PNG_DECOMPRESS_LIMIT', 'PNG 解压体积超过安全上限。');
  }

  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks), {
      maxOutputLength: Math.min(MAX_INFLATED_PNG_BYTES, expectedInflated + 4096),
    });
  } catch {
    throw new XyGridCompositorError('E_PNG_INFLATE', 'PNG zlib 数据流损坏或超出解压安全限制。');
  }

  const pixels = unfilterScanlines(inflated, height, bpp, strideBytes);
  const rgba = new Uint8Array(width * height * 4);

  if (colorType === 6 && bitDepth === 8) {
    rgba.set(pixels.subarray(0, width * height * 4));
    return { width, height, rgba };
  }

  for (let y = 0; y < height; y += 1) {
    const rowBase = y * strideBytes;
    const dstRowBase = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const dstIdx = dstRowBase + x * 4;
      if (colorType === 6 && bitDepth === 16) {
        const p = rowBase + x * 8;
        rgba[dstIdx] = pixels[p]!;
        rgba[dstIdx + 1] = pixels[p + 2]!;
        rgba[dstIdx + 2] = pixels[p + 4]!;
        rgba[dstIdx + 3] = pixels[p + 6]!;
      } else if (colorType === 2) {
        const step = bitDepth === 16 ? 2 : 1;
        const p = rowBase + x * 3 * step;
        const r = pixels[p]!;
        const g = pixels[p + step]!;
        const b = pixels[p + step * 2]!;
        let a = 255;
        if (trnsChunk && trnsChunk.length >= 6) {
          if (bitDepth === 16) {
            const r16 = (pixels[p]! << 8) | pixels[p + 1]!;
            const g16 = (pixels[p + 2]! << 8) | pixels[p + 3]!;
            const b16 = (pixels[p + 4]! << 8) | pixels[p + 5]!;
            if (
              r16 === trnsChunk.readUInt16BE(0) &&
              g16 === trnsChunk.readUInt16BE(2) &&
              b16 === trnsChunk.readUInt16BE(4)
            ) {
              a = 0;
            }
          } else if (
            r === trnsChunk.readUInt16BE(0) &&
            g === trnsChunk.readUInt16BE(2) &&
            b === trnsChunk.readUInt16BE(4)
          ) {
            a = 0;
          }
        }
        rgba[dstIdx] = r;
        rgba[dstIdx + 1] = g;
        rgba[dstIdx + 2] = b;
        rgba[dstIdx + 3] = a;
      } else if (colorType === 4) {
        const step = bitDepth === 16 ? 2 : 1;
        const p = rowBase + x * 2 * step;
        const g = pixels[p]!;
        const a = pixels[p + step]!;
        rgba[dstIdx] = g;
        rgba[dstIdx + 1] = g;
        rgba[dstIdx + 2] = g;
        rgba[dstIdx + 3] = a;
      } else if (colorType === 0) {
        let gray8 = 0;
        let grayRaw = 0;
        if (bitDepth === 16) {
          const p = rowBase + x * 2;
          grayRaw = (pixels[p]! << 8) | pixels[p + 1]!;
          gray8 = pixels[p]!;
        } else if (bitDepth === 8) {
          grayRaw = pixels[rowBase + x]!;
          gray8 = grayRaw;
        } else {
          const samplesPerByte = 8 / bitDepth;
          const byteVal = pixels[rowBase + Math.floor(x / samplesPerByte)]!;
          const shift = 8 - bitDepth * ((x % samplesPerByte) + 1);
          const maxVal = (1 << bitDepth) - 1;
          grayRaw = (byteVal >>> shift) & maxVal;
          gray8 = Math.round((grayRaw * 255) / maxVal);
        }
        const a = trnsChunk && trnsChunk.length >= 2 && grayRaw === trnsChunk.readUInt16BE(0) ? 0 : 255;
        rgba[dstIdx] = gray8;
        rgba[dstIdx + 1] = gray8;
        rgba[dstIdx + 2] = gray8;
        rgba[dstIdx + 3] = a;
      } else if (colorType === 3 && plteChunk) {
        const samplesPerByte = 8 / bitDepth;
        const byteVal = pixels[rowBase + Math.floor(x / samplesPerByte)]!;
        const shift = 8 - bitDepth * ((x % samplesPerByte) + 1);
        const palIdx = (byteVal >>> shift) & ((1 << bitDepth) - 1);
        const palOff = palIdx * 3;
        rgba[dstIdx] = palOff + 2 < plteChunk.length ? plteChunk[palOff]! : 0;
        rgba[dstIdx + 1] = palOff + 2 < plteChunk.length ? plteChunk[palOff + 1]! : 0;
        rgba[dstIdx + 2] = palOff + 2 < plteChunk.length ? plteChunk[palOff + 2]! : 0;
        rgba[dstIdx + 3] = trnsChunk && palIdx < trnsChunk.length ? trnsChunk[palIdx]! : 255;
      }
    }
  }

  return { width, height, rgba };
}

/**
 * Encodes an RGBA8 buffer as a standard non-interlaced 8-bit RGB PNG (colorType=2) using
 * Node built-in `zlib.deflateSync` with zero external/native dependencies.
 */
export function encodeRgbaToPng(
  width: number,
  height: number,
  rgba: Uint8Array,
  options?: { readonly softwareTag?: string },
): Buffer {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    throw new XyGridCompositorError('E_PNG_ENCODE_INPUT', 'PNG 编码尺寸或像素缓冲区非法。');
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 2; // color type 2 (Truecolor RGB)
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const rowStride = width * 3;
  const rawScanlines = Buffer.allocUnsafe((1 + rowStride) * height);

  for (let y = 0; y < height; y += 1) {
    const dstRow = y * (1 + rowStride);
    const srcRow = y * width * 4;
    // PNG Sub filter (type 1) significantly improves compression on flat UI header regions
    rawScanlines[dstRow] = 1;
    let prevR = 0;
    let prevG = 0;
    let prevB = 0;
    for (let x = 0; x < width; x += 1) {
      const s = srcRow + x * 4;
      const r = rgba[s]!;
      const g = rgba[s + 1]!;
      const b = rgba[s + 2]!;
      const d = dstRow + 1 + x * 3;
      rawScanlines[d] = (r - prevR) & 0xff;
      rawScanlines[d + 1] = (g - prevG) & 0xff;
      rawScanlines[d + 2] = (b - prevB) & 0xff;
      prevR = r;
      prevG = g;
      prevB = b;
    }
  }

  const compressed = deflateSync(rawScanlines, { level: 4 });
  const chunks: Buffer[] = [PNG_SIGNATURE, makePngChunk('IHDR', ihdr)];

  const softwareTag = options?.softwareTag ?? 'dsh-plugin-comfy-scratch-xy-grid';
  if (softwareTag) {
    const keyBuf = Buffer.from('Software', 'latin1');
    const valBuf = Buffer.from(softwareTag, 'latin1');
    chunks.push(makePngChunk('tEXt', Buffer.concat([keyBuf, Buffer.from([0]), valBuf])));
  }

  chunks.push(makePngChunk('IDAT', compressed));
  chunks.push(makePngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

/* -------------------------------------------------------------------------- */
/* Built-in Crisp 5x7 ASCII Bitmap Font (Zero External Font Dependencies)     */
/* -------------------------------------------------------------------------- */

const FONT_5X7: Readonly<Record<string, readonly [number, number, number, number, number, number, number]>> = {
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  '!': [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
  '"': [0x0a, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00],
  '#': [0x0a, 0x1f, 0x0a, 0x0a, 0x1f, 0x0a, 0x00],
  '$': [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04],
  '%': [0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13],
  '&': [0x0c, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0d],
  "'": [0x04, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00],
  '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  '*': [0x00, 0x0a, 0x04, 0x1f, 0x04, 0x0a, 0x00],
  '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  ',': [0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x08],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
  '/': [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f],
  '3': [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  ':': [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x00],
  ';': [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x08],
  '<': [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
  '=': [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
  '>': [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
  '?': [0x0e, 0x11, 0x01, 0x02, 0x04, 0x00, 0x04],
  '@': [0x0e, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0e],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  '[': [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
  '\\': [0x10, 0x10, 0x08, 0x04, 0x02, 0x01, 0x01],
  ']': [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
  '^': [0x04, 0x0a, 0x11, 0x00, 0x00, 0x00, 0x00],
  _: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  a: [0x00, 0x00, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
  b: [0x10, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x1e],
  c: [0x00, 0x00, 0x0e, 0x10, 0x10, 0x10, 0x0e],
  d: [0x01, 0x01, 0x0f, 0x11, 0x11, 0x11, 0x0f],
  e: [0x00, 0x00, 0x0e, 0x11, 0x1f, 0x10, 0x0e],
  f: [0x06, 0x08, 0x1e, 0x08, 0x08, 0x08, 0x08],
  g: [0x00, 0x0f, 0x11, 0x11, 0x0f, 0x01, 0x0e],
  h: [0x10, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x11],
  i: [0x04, 0x00, 0x0c, 0x04, 0x04, 0x04, 0x0e],
  j: [0x02, 0x00, 0x06, 0x02, 0x02, 0x12, 0x0c],
  k: [0x10, 0x10, 0x12, 0x14, 0x18, 0x14, 0x12],
  l: [0x0c, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  m: [0x00, 0x00, 0x1a, 0x15, 0x15, 0x15, 0x15],
  n: [0x00, 0x00, 0x1e, 0x11, 0x11, 0x11, 0x11],
  o: [0x00, 0x00, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  p: [0x00, 0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10],
  q: [0x00, 0x0f, 0x11, 0x11, 0x0f, 0x01, 0x01],
  r: [0x00, 0x00, 0x16, 0x19, 0x10, 0x10, 0x10],
  s: [0x00, 0x00, 0x0f, 0x10, 0x0e, 0x01, 0x1e],
  t: [0x08, 0x08, 0x1e, 0x08, 0x08, 0x09, 0x06],
  u: [0x00, 0x00, 0x11, 0x11, 0x11, 0x11, 0x0f],
  v: [0x00, 0x00, 0x11, 0x11, 0x11, 0x0a, 0x04],
  w: [0x00, 0x00, 0x11, 0x11, 0x15, 0x15, 0x0a],
  x: [0x00, 0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11],
  y: [0x00, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  z: [0x00, 0x00, 0x1f, 0x02, 0x04, 0x08, 0x1f],
  '{': [0x02, 0x04, 0x04, 0x08, 0x04, 0x04, 0x02],
  '|': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  '}': [0x08, 0x04, 0x04, 0x02, 0x04, 0x04, 0x08],
  '~': [0x00, 0x00, 0x08, 0x15, 0x02, 0x00, 0x00],
};

function sanitizeToCleanAscii(raw: string, fallback = 'CELL'): string {
  const cleaned = raw
    .replace(/×/g, 'x')
    .replace(/·/g, '|')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

type RgbColor = readonly [number, number, number];

function fillRect(
  canvas: Uint8Array,
  canvasW: number,
  canvasH: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  color: RgbColor,
): void {
  const startX = Math.max(0, Math.floor(x0));
  const startY = Math.max(0, Math.floor(y0));
  const endX = Math.min(canvasW, Math.floor(x0 + w));
  const endY = Math.min(canvasH, Math.floor(y0 + h));
  const [r, g, b] = color;
  for (let y = startY; y < endY; y += 1) {
    let idx = (y * canvasW + startX) * 4;
    for (let x = startX; x < endX; x += 1) {
      canvas[idx] = r;
      canvas[idx + 1] = g;
      canvas[idx + 2] = b;
      canvas[idx + 3] = 255;
      idx += 4;
    }
  }
}

function strokeRect(
  canvas: Uint8Array,
  canvasW: number,
  canvasH: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  color: RgbColor,
): void {
  fillRect(canvas, canvasW, canvasH, x0, y0, w, 1, color);
  fillRect(canvas, canvasW, canvasH, x0, y0 + h - 1, w, 1, color);
  fillRect(canvas, canvasW, canvasH, x0, y0, 1, h, color);
  fillRect(canvas, canvasW, canvasH, x0 + w - 1, y0, 1, h, color);
}

function drawBitmapText(
  canvas: Uint8Array,
  canvasW: number,
  canvasH: number,
  text: string,
  boxX: number,
  boxY: number,
  boxW: number,
  boxH: number,
  scale: number,
  color: RgbColor,
  align: 'left' | 'center' = 'center',
): void {
  const safe = sanitizeToCleanAscii(text, '');
  if (!safe || boxW <= 4 || boxH <= 4) return;

  const glyphAdvance = 6 * scale;
  const maxChars = Math.max(1, Math.floor((boxW - 8) / glyphAdvance));
  const display =
    safe.length > maxChars
      ? maxChars >= 4
        ? `${safe.slice(0, maxChars - 3)}...`
        : safe.slice(0, maxChars)
      : safe;

  const textW = display.length * glyphAdvance - scale;
  const textH = 7 * scale;
  const startX =
    align === 'left'
      ? Math.floor(boxX + 10)
      : Math.floor(boxX + Math.max(4, (boxW - textW) / 2));
  const startY = Math.floor(boxY + Math.max(2, (boxH - textH) / 2));

  const [r, g, b] = color;
  for (let i = 0; i < display.length; i += 1) {
    const ch = display[i]!;
    const rows = FONT_5X7[ch] ?? FONT_5X7['?']!;
    const gx = startX + i * glyphAdvance;
    for (let ry = 0; ry < 7; ry += 1) {
      const mask = rows[ry]!;
      for (let rx = 0; rx < 5; rx += 1) {
        if ((mask & (1 << (4 - rx))) === 0) continue;
        const px0 = gx + rx * scale;
        const py0 = startY + ry * scale;
        for (let sy = 0; sy < scale; sy += 1) {
          const py = py0 + sy;
          if (py < 0 || py >= canvasH) continue;
          for (let sx = 0; sx < scale; sx += 1) {
            const px = px0 + sx;
            if (px < 0 || px >= canvasW) continue;
            const dst = (py * canvasW + px) * 4;
            canvas[dst] = r;
            canvas[dst + 1] = g;
            canvas[dst + 2] = b;
            canvas[dst + 3] = 255;
          }
        }
      }
    }
  }
}

/**
 * Aspect-preserving letterbox blit with bilinear interpolation (zero stretch distortion).
 */
function blitRgbaLetterbox(
  canvas: Uint8Array,
  canvasW: number,
  canvasH: number,
  src: DecodedRgbaImage,
  dstX: number,
  dstY: number,
  dstW: number,
  dstH: number,
  matBg: RgbColor,
): void {
  fillRect(canvas, canvasW, canvasH, dstX, dstY, dstW, dstH, matBg);
  if (src.width <= 0 || src.height <= 0 || dstW <= 0 || dstH <= 0) return;

  const scale = Math.min(dstW / src.width, dstH / src.height);
  const drawW = Math.max(1, Math.round(src.width * scale));
  const drawH = Math.max(1, Math.round(src.height * scale));
  const offX = dstX + Math.floor((dstW - drawW) / 2);
  const offY = dstY + Math.floor((dstH - drawH) / 2);

  const [bgR, bgG, bgB] = matBg;

  for (let dy = 0; dy < drawH; dy += 1) {
    const py = offY + dy;
    if (py < 0 || py >= canvasH) continue;

    const srcYf = drawH === 1 ? 0 : ((dy + 0.5) * src.height) / drawH - 0.5;
    const y0 = Math.max(0, Math.min(src.height - 1, Math.floor(srcYf)));
    const y1 = Math.max(0, Math.min(src.height - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, srcYf - y0));

    for (let dx = 0; dx < drawW; dx += 1) {
      const px = offX + dx;
      if (px < 0 || px >= canvasW) continue;

      const srcXf = drawW === 1 ? 0 : ((dx + 0.5) * src.width) / drawW - 0.5;
      const x0 = Math.max(0, Math.min(src.width - 1, Math.floor(srcXf)));
      const x1 = Math.max(0, Math.min(src.width - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, srcXf - x0));

      const i00 = (y0 * src.width + x0) * 4;
      const i10 = (y0 * src.width + x1) * 4;
      const i01 = (y1 * src.width + x0) * 4;
      const i11 = (y1 * src.width + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const r =
        src.rgba[i00]! * w00 +
        src.rgba[i10]! * w10 +
        src.rgba[i01]! * w01 +
        src.rgba[i11]! * w11;
      const g =
        src.rgba[i00 + 1]! * w00 +
        src.rgba[i10 + 1]! * w10 +
        src.rgba[i01 + 1]! * w01 +
        src.rgba[i11 + 1]! * w11;
      const b =
        src.rgba[i00 + 2]! * w00 +
        src.rgba[i10 + 2]! * w10 +
        src.rgba[i01 + 2]! * w01 +
        src.rgba[i11 + 2]! * w11;
      const a =
        (src.rgba[i00 + 3]! * w00 +
          src.rgba[i10 + 3]! * w10 +
          src.rgba[i01 + 3]! * w01 +
          src.rgba[i11 + 3]! * w11) /
        255;

      const dst = (py * canvasW + px) * 4;
      canvas[dst] = Math.round(r * a + bgR * (1 - a));
      canvas[dst + 1] = Math.round(g * a + bgG * (1 - a));
      canvas[dst + 2] = Math.round(b * a + bgB * (1 - a));
      canvas[dst + 3] = 255;
    }
  }
}

/**
 * Composes an N × M parameter-comparison contact sheet PNG with top title banner,
 * X column headers, optional Y row headers, per-cell micro captions, and aspect-preserving
 * letterboxed thumbnails using pure Node built-in `zlib` (zero native C++ packages).
 */
export function composeXyGridPosterPng(
  params: ComposeXyGridPosterParams,
): ComposeXyGridPosterResult {
  const rows = Math.max(1, Math.min(4, Math.trunc(params.rows)));
  const cols = Math.max(1, Math.min(4, Math.trunc(params.cols)));

  const decodedByCoord = new Map<string, DecodedRgbaImage>();
  let referenceAspect = 16 / 9;
  let foundAspect = false;
  let maxSourceWidth = 0;

  for (const cell of params.cells) {
    if (!cell.pngBytes || cell.pngBytes.length === 0) continue;
    try {
      const decoded = decodePngToRgba(cell.pngBytes);
      decodedByCoord.set(`${cell.row}:${cell.col}`, decoded);
      if (decoded.width > maxSourceWidth) {
        maxSourceWidth = decoded.width;
      }
      if (!foundAspect && decoded.width > 0 && decoded.height > 0) {
        referenceAspect = Math.max(0.45, Math.min(2.4, decoded.width / decoded.height));
        foundAspect = true;
      }
    } catch {
      // Fall back to clean status placeholder tile for unreadable cells
    }
  }

  const hasRowHeaderGutter =
    Array.isArray(params.yHeaders) && params.yHeaders.length >= rows && rows > 1;
  const pad = 16;
  const gap = 12;
  const titleBarH = 46;
  const colHeaderH = 34;
  const rowHeaderW = hasRowHeaderGutter ? 132 : 0;
  const cellCaptionH = 26;

  // Choose balanced tile size while strictly respecting MAX_POSTER_DIMENSION
  // and avoiding wasteful 4x upscaling of tiny source images while keeping headers crisp (>= 220px).
  const availW = MAX_POSTER_DIMENSION - pad * 2 - rowHeaderW - (hasRowHeaderGutter ? gap : 0) - gap * (cols - 1);
  const availH = MAX_POSTER_DIMENSION - pad * 2 - titleBarH - colHeaderH - gap * (rows + 1) - cellCaptionH * rows;
  const defaultMaxW = cols >= 4 ? 380 : cols === 3 ? 440 : 512;
  const naturalTargetW = maxSourceWidth > 0 ? Math.max(220, maxSourceWidth) : defaultMaxW;
  const maxCellW = Math.max(
    120,
    Math.min(params.maxCellWidth ?? Math.min(defaultMaxW, naturalTargetW), Math.floor(availW / cols)),
  );
  const maxCellH = Math.max(120, Math.min(params.maxCellHeight ?? 420, Math.floor(availH / rows)));

  let cellImgW = maxCellW;
  let cellImgH = Math.round(cellImgW / referenceAspect);
  if (cellImgH > maxCellH) {
    cellImgH = maxCellH;
    cellImgW = Math.round(cellImgH * referenceAspect);
  }
  cellImgW = Math.max(120, Math.min(maxCellW, cellImgW));
  cellImgH = Math.max(96, Math.min(maxCellH, cellImgH));

  const cellBoxH = cellImgH + cellCaptionH;
  const gridLeft = pad + (hasRowHeaderGutter ? rowHeaderW + gap : 0);
  const gridTop = titleBarH + pad + colHeaderH + gap;

  const posterW = gridLeft + cols * cellImgW + (cols - 1) * gap + pad;
  const posterH = gridTop + rows * cellBoxH + (rows - 1) * gap + pad;

  const BG_OUTER: RgbColor = [16, 20, 30];
  const BG_BANNER: RgbColor = [23, 29, 43];
  const ACCENT_LINE: RgbColor = [59, 130, 246];
  const BG_HEADER: RgbColor = [28, 35, 52];
  const BORDER_HEADER: RgbColor = [51, 65, 92];
  const BG_CELL_MAT: RgbColor = [11, 14, 21];
  const BG_CAPTION: RgbColor = [22, 27, 40];
  const BORDER_CELL: RgbColor = [46, 58, 82];
  const TEXT_PRIMARY: RgbColor = [241, 245, 249];
  const TEXT_MUTED: RgbColor = [148, 163, 184];
  const TEXT_ACCENT: RgbColor = [147, 197, 253];

  const canvas = new Uint8Array(posterW * posterH * 4);
  fillRect(canvas, posterW, posterH, 0, 0, posterW, posterH, BG_OUTER);

  // Top title banner
  fillRect(canvas, posterW, posterH, 0, 0, posterW, titleBarH, BG_BANNER);
  fillRect(canvas, posterW, posterH, 0, titleBarH - 2, posterW, 2, ACCENT_LINE);
  drawBitmapText(
    canvas,
    posterW,
    posterH,
    params.titleAscii,
    10,
    4,
    posterW - 20,
    titleBarH - 8,
    2,
    TEXT_PRIMARY,
    'left',
  );

  // Top-left corner badge when Y gutter is active
  if (hasRowHeaderGutter) {
    const cornerY = titleBarH + pad;
    fillRect(canvas, posterW, posterH, pad, cornerY, rowHeaderW, colHeaderH, BG_HEADER);
    strokeRect(canvas, posterW, posterH, pad, cornerY, rowHeaderW, colHeaderH, BORDER_HEADER);
    drawBitmapText(
      canvas,
      posterW,
      posterH,
      'Y \\ X',
      pad,
      cornerY,
      rowHeaderW,
      colHeaderH,
      2,
      TEXT_ACCENT,
      'center',
    );
  }

  // X column headers
  const colHeaderY = titleBarH + pad;
  for (let c = 0; c < cols; c += 1) {
    const cx = gridLeft + c * (cellImgW + gap);
    fillRect(canvas, posterW, posterH, cx, colHeaderY, cellImgW, colHeaderH, BG_HEADER);
    strokeRect(canvas, posterW, posterH, cx, colHeaderY, cellImgW, colHeaderH, BORDER_HEADER);
    const label = params.xHeaders[c] ?? `X${c + 1}`;
    drawBitmapText(canvas, posterW, posterH, label, cx, colHeaderY, cellImgW, colHeaderH, 2, TEXT_PRIMARY, 'center');
  }

  // Y row headers
  if (hasRowHeaderGutter && params.yHeaders) {
    for (let r = 0; r < rows; r += 1) {
      const ry = gridTop + r * (cellBoxH + gap);
      fillRect(canvas, posterW, posterH, pad, ry, rowHeaderW, cellBoxH, BG_HEADER);
      strokeRect(canvas, posterW, posterH, pad, ry, rowHeaderW, cellBoxH, BORDER_HEADER);
      const label = params.yHeaders[r] ?? `Y${r + 1}`;
      drawBitmapText(canvas, posterW, posterH, label, pad, ry, rowHeaderW, cellBoxH, 2, TEXT_PRIMARY, 'center');
    }
  }

  // Index cell metadata by coordinate
  const cellMetaByCoord = new Map<string, XyGridPosterCellInput>();
  for (const cell of params.cells) {
    cellMetaByCoord.set(`${cell.row}:${cell.col}`, cell);
  }

  // Render each N × M cell frame
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const coord = `${r}:${c}`;
      const cx = gridLeft + c * (cellImgW + gap);
      const cy = gridTop + r * (cellBoxH + gap);
      const cellMeta = cellMetaByCoord.get(coord);
      const decoded = decodedByCoord.get(coord);

      if (decoded) {
        blitRgbaLetterbox(canvas, posterW, posterH, decoded, cx, cy, cellImgW, cellImgH, BG_CELL_MAT);
      } else {
        fillRect(canvas, posterW, posterH, cx, cy, cellImgW, cellImgH, BG_CELL_MAT);
        const tag = cellMeta?.statusTagAscii ?? 'NO IMAGE';
        drawBitmapText(canvas, posterW, posterH, tag, cx, cy, cellImgW, cellImgH, 2, TEXT_MUTED, 'center');
      }

      // Micro caption footer strip
      const capY = cy + cellImgH;
      fillRect(canvas, posterW, posterH, cx, capY, cellImgW, cellCaptionH, BG_CAPTION);
      const caption = cellMeta?.captionAscii ?? `R${r + 1} C${c + 1}`;
      drawBitmapText(canvas, posterW, posterH, caption, cx, capY, cellImgW, cellCaptionH, 1, TEXT_MUTED, 'center');

      strokeRect(canvas, posterW, posterH, cx, cy, cellImgW, cellBoxH, BORDER_CELL);
    }
  }

  const pngBytes = encodeRgbaToPng(posterW, posterH, canvas);
  return {
    pngBytes,
    width: posterW,
    height: posterH,
    cellWidth: cellImgW,
    cellHeight: cellImgH,
  };
}
