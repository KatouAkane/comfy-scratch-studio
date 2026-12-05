import { deflateSync } from 'node:zlib';
import type { ModelArch } from '../shared/types.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i] ?? 0;
    const entry = CRC32_TABLE[(c ^ byte) & 0xff] ?? 0;
    c = entry ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function hashNoise(x: number, y: number, seed: number): number {
  let h = (Math.imul(x + 37, 374761393) + Math.imul(y + 17, 668265263) + Math.imul(seed | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 0xffffffff;
}

export interface DeterministicPngOptions {
  readonly width: number;
  readonly height: number;
  readonly step: number;
  readonly totalSteps: number;
  readonly seed: number;
  readonly arch: ModelArch;
  /** Optional uncompressed PNG `tEXt` metadata chunks (e.g. ComfyUI `prompt` & `workflow`). */
  readonly textChunks?: Readonly<Record<string, string>>;
  /** Optional compressed PNG `zTXt` metadata chunks. */
  readonly ztxtChunks?: Readonly<Record<string, string>>;
  /** Optional UTF-8 PNG `iTXt` metadata chunks. */
  readonly itxtChunks?: Readonly<Record<string, { readonly text: string; readonly compressed?: boolean }>>;
}

/**
 * Encodes a valid 24-bit RGB PNG whose noise level diminishes smoothly as
 * `step / totalSteps` approaches 1.0, simulating progressive diffusion denoising.
 */
export function encodeDeterministicPng(options: DeterministicPngOptions): Buffer {
  const width = Math.max(8, Math.min(256, Math.round(options.width)));
  const height = Math.max(8, Math.min(256, Math.round(options.height)));
  const totalSteps = Math.max(1, options.totalSteps);
  const progress = Math.max(0, Math.min(1, options.step / totalSteps));
  const noiseAmount = Math.pow(1 - progress, 1.35);

  const rowStride = 1 + width * 3;
  const rawScanlines = Buffer.alloc(rowStride * height);
  const isKrea = options.arch === 'krea2';
  const seedShift = (Math.abs(options.seed) % 97) / 97;

  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * rowStride;
    rawScanlines[rowOffset] = 0; // Filter type 0 (None)
    const ny = y / Math.max(1, height - 1);

    for (let x = 0; x < width; x += 1) {
      const nx = x / Math.max(1, width - 1);
      const dx = nx - (0.38 + seedShift * 0.24);
      const dy = ny - (0.36 + seedShift * 0.18);
      const glow = Math.exp(-(dx * dx + dy * dy) * 7.5);

      let baseR: number;
      let baseG: number;
      let baseB: number;
      if (isKrea) {
        // Cinema warm-amber rim light over deep teal shadow
        baseR = 24 + 195 * glow + 42 * (1 - ny);
        baseG = 38 + 132 * glow + 56 * nx * (1 - ny);
        baseB = 56 + 74 * glow + 88 * (1 - nx);
      } else {
        // Illustrious vibrant dusk violet-coral illustration palette
        baseR = 62 + 168 * glow + 68 * ny;
        baseG = 52 + 114 * glow + 94 * (1 - ny);
        baseB = 112 + 120 * glow + 58 * nx;
      }

      const grain = (hashNoise(x, y, options.seed + options.step * 131) - 0.5) * 230 * noiseAmount;
      const px = rowOffset + 1 + x * 3;
      rawScanlines[px] = Math.max(0, Math.min(255, Math.round(baseR + grain)));
      rawScanlines[px + 1] = Math.max(0, Math.min(255, Math.round(baseG + grain * 0.92)));
      rawScanlines[px + 2] = Math.max(0, Math.min(255, Math.round(baseB + grain * 1.05)));
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: Truecolor RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idatData = deflateSync(rawScanlines, { level: 3 });

  const metaChunks: Buffer[] = [];
  if (options.textChunks) {
    for (const [key, val] of Object.entries(options.textChunks)) {
      const keyBuf = Buffer.from(key, 'latin1');
      const valBuf = Buffer.from(val, 'utf8');
      metaChunks.push(makeChunk('tEXt', Buffer.concat([keyBuf, Buffer.from([0]), valBuf])));
    }
  }
  if (options.ztxtChunks) {
    for (const [key, val] of Object.entries(options.ztxtChunks)) {
      const keyBuf = Buffer.from(key, 'latin1');
      const compressed = deflateSync(Buffer.from(val, 'utf8'), { level: 6 });
      metaChunks.push(makeChunk('zTXt', Buffer.concat([keyBuf, Buffer.from([0, 0]), compressed])));
    }
  }
  if (options.itxtChunks) {
    for (const [key, spec] of Object.entries(options.itxtChunks)) {
      const keyBuf = Buffer.from(key, 'latin1');
      const rawText = Buffer.from(spec.text, 'utf8');
      const isComp = spec.compressed === true;
      const body = isComp ? deflateSync(rawText, { level: 6 }) : rawText;
      // keyword\0 + compression_flag(1B) + compression_method(1B) + lang_tag\0 + translated_key\0 + text
      metaChunks.push(
        makeChunk(
          'iTXt',
          Buffer.concat([keyBuf, Buffer.from([0, isComp ? 1 : 0, 0, 0, 0]), body]),
        ),
      );
    }
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    ...metaChunks,
    makeChunk('IDAT', idatData),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

export interface ParsedPngHeader {
  readonly validSignature: boolean;
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
}

export function parsePngHeader(buffer: Buffer): ParsedPngHeader {
  const validSignature = buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_SIGNATURE);
  if (!validSignature || buffer.subarray(12, 16).toString('ascii') !== 'IHDR') {
    return { validSignature: false, width: 0, height: 0, bitDepth: 0, colorType: 0 };
  }
  return {
    validSignature: true,
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
    bitDepth: buffer[24] ?? 0,
    colorType: buffer[25] ?? 0,
  };
}
