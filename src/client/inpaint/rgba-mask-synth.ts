/**
 * T015 §11.3: Non-Destructive RGBA Inpaint Mask Synthesis & Standard 8-bit PNG Codec.
 *
 * CRITICAL INVARIANT:
 * Browser `<canvas>` 2D contexts internally store pixels with premultiplied alpha.
 * Using `globalCompositeOperation = 'destination-out'` or round-tripping `A = 0` pixels
 * through `putImageData` + `canvas.toDataURL('image/png')` wipes `(R, G, B)` to `(0, 0, 0)`,
 * causing dark artifacts during ComfyUI `VAEEncodeForInpaint` with `denoise < 1.0`.
 *
 * This module keeps the original RGB pixel buffer (`sourceRgba`) and binary mask layer
 * (`maskBitmap`, 1 = painted to inpaint, 0 = preserved) strictly separated, synthesizes
 * exact non-premultiplied RGBA (`A = 0` where painted, `A = 255` where preserved, original
 * R/G/B bytes 100% untouched), and encodes a standard non-interlaced 8-bit RGBA PNG directly.
 */

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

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

function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function computeAdler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]!) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

function encodeZlibStored(raw: Uint8Array): Uint8Array {
  const maxBlock = 65535;
  const blockCount = Math.max(1, Math.ceil(raw.length / maxBlock));
  const out = new Uint8Array(2 + raw.length + blockCount * 5 + 4);
  let offset = 0;
  // Zlib header (CM=8 deflate, CINFO=7 32K window, FCHECK makes header divisible by 31)
  out[offset++] = 0x78;
  out[offset++] = 0x01;

  let pos = 0;
  for (let b = 0; b < blockCount; b += 1) {
    const remaining = raw.length - pos;
    const len = Math.min(maxBlock, remaining);
    const isFinal = b === blockCount - 1 ? 1 : 0;
    out[offset++] = isFinal; // BTYPE=00 (uncompressed stored block)
    out[offset++] = len & 0xff;
    out[offset++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    out[offset++] = nlen & 0xff;
    out[offset++] = (nlen >>> 8) & 0xff;
    if (len > 0) {
      out.set(raw.subarray(pos, pos + len), offset);
      offset += len;
      pos += len;
    }
  }

  const adler = computeAdler32(raw);
  out[offset++] = (adler >>> 24) & 0xff;
  out[offset++] = (adler >>> 16) & 0xff;
  out[offset++] = (adler >>> 8) & 0xff;
  out[offset++] = adler & 0xff;
  return out;
}

async function compressZlibBytes(raw: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'function') {
    try {
      const cs = new CompressionStream('deflate');
      const writer = cs.writable.getWriter();
      const copy = new Uint8Array(raw.byteLength);
      copy.set(raw);
      void writer.write(copy).then(() => writer.close());
      const reader = cs.readable.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
      const merged = new Uint8Array(total);
      let cursor = 0;
      for (const c of chunks) {
        merged.set(c, cursor);
        cursor += c.byteLength;
      }
      if (merged.length >= 6) {
        return merged;
      }
    } catch {
      // Fall back to deterministic stored-block zlib
    }
  }
  return encodeZlibStored(raw);
}

async function decompressZlibBytes(compressed: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream !== 'function') {
    return null;
  }
  try {
    const ds = new DecompressionStream('deflate');
    const writer = ds.writable.getWriter();
    const copy = new Uint8Array(compressed.byteLength);
    copy.set(compressed);
    void writer.write(copy).then(() => writer.close());
    const reader = ds.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    const merged = new Uint8Array(total);
    let cursor = 0;
    for (const c of chunks) {
      merged.set(c, cursor);
      cursor += c.byteLength;
    }
    return merged;
  } catch {
    return null;
  }
}

function makePngChunk(typeAscii: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i += 1) {
    chunk[4 + i] = typeAscii.charCodeAt(i) & 0xff;
  }
  chunk.set(data, 8);
  const crc = computeCrc32(chunk.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return chunk;
}

/**
 * Paints or erases a smooth circular capsule segment between `(x0, y0)` and `(x1, y1)`
 * into the binary `mask` bitmap (`1` = painted/inpaint, `0` = preserved).
 */
export function stampBrushStroke(
  mask: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  diameterPx: number,
  value: 0 | 1,
): void {
  if (width <= 0 || height <= 0) return;
  const radius = Math.max(1, diameterPx / 2);
  const radiusSq = radius * radius;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  const step = Math.max(1, radius * 0.35);
  const steps = Math.max(1, Math.ceil(dist / step));

  for (let s = 0; s <= steps; s += 1) {
    const t = steps === 0 ? 0 : s / steps;
    const cx = x0 + dx * t;
    const cy = y0 + dy * t;
    const minX = Math.max(0, Math.floor(cx - radius));
    const maxX = Math.min(width - 1, Math.ceil(cx + radius));
    const minY = Math.max(0, Math.floor(cy - radius));
    const maxY = Math.min(height - 1, Math.ceil(cy + radius));

    for (let y = minY; y <= maxY; y += 1) {
      const oy = y + 0.5 - cy;
      const oySq = oy * oy;
      const rowOffset = y * width;
      for (let x = minX; x <= maxX; x += 1) {
        const ox = x + 0.5 - cx;
        if (ox * ox + oySq <= radiusSq) {
          mask[rowOffset + x] = value;
        }
      }
    }
  }
}

export function invertMaskBitmap(mask: Uint8Array): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i += 1) {
    out[i] = mask[i] ? 0 : 1;
  }
  return out;
}

export function computeMaskAreaRatio(mask: Uint8Array): {
  readonly paintedPixels: number;
  readonly totalPixels: number;
  readonly maskAreaRatio: number;
} {
  const totalPixels = mask.length;
  if (totalPixels === 0) {
    return { paintedPixels: 0, totalPixels: 0, maskAreaRatio: 0 };
  }
  let paintedPixels = 0;
  for (let i = 0; i < totalPixels; i += 1) {
    if (mask[i]) paintedPixels += 1;
  }
  const ratio = Math.max(0, Math.min(1, Number((paintedPixels / totalPixels).toFixed(6))));
  return { paintedPixels, totalPixels, maskAreaRatio: ratio };
}

/**
 * Non-destructively merges `sourceRgba` (original unmodified pixels) with binary `mask`
 * (`1` = painted to inpaint -> `A = 0`; `0` = keep intact -> `A = 255`).
 * Guarantees 100% original `(R, G, B)` byte preservation at every pixel, including `A = 0`.
 */
export function synthesizeNonDestructiveRgba(
  sourceRgba: Uint8ClampedArray,
  mask: Uint8Array,
): Uint8ClampedArray {
  const pixelCount = mask.length;
  if (sourceRgba.length < pixelCount * 4) {
    throw new Error('sourceRgba buffer length does not match mask dimensions');
  }
  const out = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0; i < pixelCount; i += 1) {
    const p = i * 4;
    out[p] = sourceRgba[p]!;
    out[p + 1] = sourceRgba[p + 1]!;
    out[p + 2] = sourceRgba[p + 2]!;
    out[p + 3] = mask[i] ? 0 : 255;
  }
  return out;
}

/**
 * Encodes non-premultiplied 8-bit RGBA pixels directly into a standard non-interlaced PNG
 * (`colorType = 6`, `bitDepth = 8`, `interlace = 0`), completely bypassing browser canvas
 * premultiplied-alpha serialization.
 */
export async function encodeNonInterlacedRgbaPng(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<Uint8Array> {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    throw new Error('Invalid RGBA dimensions or pixel buffer');
  }
  const stride = width * 4;
  const rawScanlines = new Uint8Array((1 + stride) * height);
  for (let y = 0; y < height; y += 1) {
    const dstRow = y * (1 + stride);
    rawScanlines[dstRow] = 0; // Filter type 0 (None)
    rawScanlines.set(rgba.subarray(y * stride, (y + 1) * stride), dstRow + 1);
  }

  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdrData[8] = 8; // bit depth = 8
  ihdrData[9] = 6; // color type = 6 (Truecolor with alpha)
  ihdrData[10] = 0; // compression method
  ihdrData[11] = 0; // filter method
  ihdrData[12] = 0; // interlace = 0 (non-interlaced)

  const compressedIdat = await compressZlibBytes(rawScanlines);
  const ihdrChunk = makePngChunk('IHDR', ihdrData);
  const idatChunk = makePngChunk('IDAT', compressedIdat);
  const iendChunk = makePngChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(
    PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  );
  let pos = 0;
  out.set(PNG_SIGNATURE, pos);
  pos += PNG_SIGNATURE.length;
  out.set(ihdrChunk, pos);
  pos += ihdrChunk.length;
  out.set(idatChunk, pos);
  pos += idatChunk.length;
  out.set(iendChunk, pos);
  return out;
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

/**
 * Losslessly decodes a non-interlaced 8-bit RGBA PNG directly into non-premultiplied RGBA
 * bytes so re-opening an existing painted mask retains exact original RGB under `A = 0`.
 */
export async function tryDecodeRawRgbaPng(bytes: Uint8Array): Promise<{
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
} | null> {
  if (bytes.length < 33) return null;
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = -1;
  const idats: Uint8Array[] = [];
  let totalIdat = 0;

  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) return null;

    if (type === 'IHDR' && length >= 13) {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      interlace = bytes[dataStart + 12]!;
    } else if (type === 'IDAT') {
      idats.push(bytes.subarray(dataStart, dataEnd));
      totalIdat += length;
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (
    width <= 0 ||
    height <= 0 ||
    width > 8192 ||
    height > 8192 ||
    bitDepth !== 8 ||
    colorType !== 6 ||
    interlace !== 0 ||
    totalIdat === 0
  ) {
    return null;
  }

  const mergedIdat = new Uint8Array(totalIdat);
  let pos = 0;
  for (const part of idats) {
    mergedIdat.set(part, pos);
    pos += part.length;
  }

  const inflated = await decompressZlibBytes(mergedIdat);
  const stride = width * 4;
  const bpp = 4;
  if (!inflated || inflated.length < (1 + stride) * height) {
    return null;
  }

  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const filterType = inflated[y * (1 + stride)]!;
    const srcRow = y * (1 + stride) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[srcRow + x]!;
      const left = x >= bpp ? out[dstRow + x - bpp]! : 0;
      const up = y > 0 ? out[prevRow + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? out[prevRow + x - bpp]! : 0;
      let val: number;
      if (filterType === 0) val = raw;
      else if (filterType === 1) val = (raw + left) & 0xff;
      else if (filterType === 2) val = (raw + up) & 0xff;
      else if (filterType === 3) val = (raw + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) val = (raw + paethPredictor(left, up, upLeft)) & 0xff;
      else return null;
      out[dstRow + x] = val;
    }
  }
  return { width, height, rgba: out };
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer === 'function') {
    return Buffer.from(bytes).toString('base64');
  }
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    let str = '';
    for (let j = 0; j < slice.length; j += 1) {
      str += String.fromCharCode(slice[j]!);
    }
    parts.push(str);
  }
  return btoa(parts.join(''));
}
