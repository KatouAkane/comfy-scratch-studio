import { inflateSync } from 'node:zlib';

export const MAX_RASTER_DIMENSION = 16_384;

export const MAX_RASTER_PIXELS = 67_108_864; // 64 MP decode resource ceiling (R1-04)

export const MAX_PNG_INFLATED_BYTES = 128 * 1024 * 1024;

export const SAFE_IMAGE_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
};

/* -------------------------------------------------------------------------- */
/* R1-04: Safe Raster Image Magic-Byte Sniffing (Zero SVG / Active Docs)      */
/* -------------------------------------------------------------------------- */

export type SafeRasterImageMime =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'
  | 'image/avif';

export interface SniffedRasterImage {
  readonly mime: SafeRasterImageMime;
  readonly width?: number;
  readonly height?: number;
}

function isValidBoundedDimensions(width: number, height: number): boolean {
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= MAX_RASTER_DIMENSION &&
    height <= MAX_RASTER_DIMENSION &&
    width * height <= MAX_RASTER_PIXELS
  );
}

function readLeb128Unsigned(
  buf: Buffer,
  startOffset: number,
): { readonly value: number; readonly bytesRead: number } | null {
  let value = 0;
  for (let i = 0; i < 8; i += 1) {
    if (startOffset + i >= buf.length) return null;
    const byte = buf[startOffset + i]!;
    const low = byte & 0x7f;
    if (i === 4 && low > 0x0f) return null;
    if (i > 4 && low !== 0) return null;
    value = (value + low * 2 ** (7 * i)) >>> 0;
    if ((byte & 0x80) === 0) {
      return { value, bytesRead: i + 1 };
    }
  }
  return null;
}

function validateAv1ObuStream(mdatPayload: Buffer): boolean {
  if (mdatPayload.length < 4) return false;
  let pos = 0;
  let sawSequenceHeader = false;
  let sawCodedFramePayload = false;
  let obusVisited = 0;

  while (pos < mdatPayload.length && obusVisited < 64) {
    obusVisited += 1;
    const header = mdatPayload[pos]!;
    // AV1 spec §5.3.2: obu_forbidden_bit MUST be 0
    if ((header & 0x80) !== 0) return false;
    const obuType = (header >>> 3) & 0x0f;
    const extensionFlag = (header >>> 2) & 0x01;
    const hasSizeField = (header >>> 1) & 0x01;
    const reserved1Bit = header & 0x01;
    if (reserved1Bit !== 0) return false;
    if (obuType === 0 || (obuType > 8 && obuType !== 15)) return false;
    pos += 1;

    if (extensionFlag === 1) {
      if (pos >= mdatPayload.length) return false;
      pos += 1;
    }

    let payloadSize = mdatPayload.length - pos;
    if (hasSizeField === 1) {
      const leb = readLeb128Unsigned(mdatPayload, pos);
      if (!leb) return false;
      pos += leb.bytesRead;
      payloadSize = leb.value;
      if (pos + payloadSize > mdatPayload.length) return false;
    }

    if (obuType === 1 && payloadSize >= 3) {
      sawSequenceHeader = true;
    } else if (
      (obuType === 3 || obuType === 4 || obuType === 6 || obuType === 7) &&
      payloadSize >= 1
    ) {
      sawCodedFramePayload = true;
    }

    pos += payloadSize;
    if (sawSequenceHeader && sawCodedFramePayload) {
      return true;
    }
  }

  return sawSequenceHeader && sawCodedFramePayload;
}

function parseIsoBmffBoxHeader(
  bytes: Buffer,
  offset: number,
  endOffset: number,
): { readonly boxType: string; readonly headerSize: number; readonly boxSize: number } | null {
  if (offset + 8 > endOffset) return null;
  const size32 = bytes.readUInt32BE(offset);
  const boxType = bytes.subarray(offset + 4, offset + 8).toString('ascii');
  let headerSize = 8;
  let boxSize = size32;

  if (size32 === 1) {
    if (offset + 16 > endOffset) return null;
    const size64 = bytes.readBigUInt64BE(offset + 8);
    if (size64 < 16n || size64 > BigInt(endOffset - offset)) return null;
    boxSize = Number(size64);
    headerSize = 16;
  } else if (size32 === 0) {
    boxSize = endOffset - offset;
  }

  if (boxSize < headerSize || offset + boxSize > endOffset) {
    return null;
  }
  return { boxType, headerSize, boxSize };
}

function parseAvifMetaBox(
  bytes: Buffer,
  metaPayloadStart: number,
  metaEnd: number,
): { readonly width: number; readonly height: number } | null {
  if (metaPayloadStart + 4 > metaEnd) return null;
  if (bytes[metaPayloadStart] !== 0) return null;

  let offset = metaPayloadStart + 4;
  let hasPictHandler = false;
  let hasPitm = false;
  let hasIloc = false;
  let hasAv01Infe = false;
  let hasAv1C = false;
  let width = 0;
  let height = 0;
  let childrenVisited = 0;

  while (offset < metaEnd && childrenVisited < 256) {
    childrenVisited += 1;
    const hdr = parseIsoBmffBoxHeader(bytes, offset, metaEnd);
    if (!hdr) return null;
    const childPayload = offset + hdr.headerSize;
    const childEnd = offset + hdr.boxSize;

    if (hdr.boxType === 'hdlr') {
      if (childPayload + 12 > childEnd) return null;
      const handlerType = bytes.subarray(childPayload + 8, childPayload + 12).toString('ascii');
      if (handlerType === 'pict') {
        hasPictHandler = true;
      }
    } else if (hdr.boxType === 'pitm') {
      const ver = childPayload < childEnd ? bytes[childPayload]! : 255;
      const minBytes = ver === 0 ? 6 : 8;
      if (childPayload + minBytes > childEnd) return null;
      hasPitm = true;
    } else if (hdr.boxType === 'iloc') {
      if (childPayload + 8 > childEnd) return null;
      hasIloc = true;
    } else if (hdr.boxType === 'iinf') {
      if (childPayload + 6 > childEnd) return null;
      const iinfVer = bytes[childPayload]!;
      const countSize = iinfVer === 0 ? 2 : 4;
      if (childPayload + 4 + countSize > childEnd) return null;
      let infePos = childPayload + 4 + countSize;
      let infeVisited = 0;
      while (infePos < childEnd && infeVisited < 128) {
        infeVisited += 1;
        const infeHdr = parseIsoBmffBoxHeader(bytes, infePos, childEnd);
        if (!infeHdr) return null;
        const infePayload = infePos + infeHdr.headerSize;
        const infeEnd = infePos + infeHdr.boxSize;
        if (infeHdr.boxType === 'infe' && infePayload + 12 <= infeEnd) {
          const infeVer = bytes[infePayload]!;
          if (infeVer >= 2) {
            const idBytes = infeVer === 2 ? 2 : 4;
            const typeOffset = infePayload + 4 + idBytes + 2;
            if (typeOffset + 4 <= infeEnd) {
              const itemType = bytes.subarray(typeOffset, typeOffset + 4).toString('ascii');
              if (itemType === 'av01') {
                hasAv01Infe = true;
              }
            }
          }
        }
        infePos = infeEnd;
      }
    } else if (hdr.boxType === 'iprp') {
      let iprpPos = childPayload;
      let iprpVisited = 0;
      while (iprpPos < childEnd && iprpVisited < 64) {
        iprpVisited += 1;
        const subHdr = parseIsoBmffBoxHeader(bytes, iprpPos, childEnd);
        if (!subHdr) return null;
        const subPayload = iprpPos + subHdr.headerSize;
        const subEnd = iprpPos + subHdr.boxSize;
        if (subHdr.boxType === 'ipco') {
          let propPos = subPayload;
          let propVisited = 0;
          while (propPos < subEnd && propVisited < 128) {
            propVisited += 1;
            const propHdr = parseIsoBmffBoxHeader(bytes, propPos, subEnd);
            if (!propHdr) return null;
            const propPayload = propPos + propHdr.headerSize;
            const propEnd = propPos + propHdr.boxSize;
            if (propHdr.boxType === 'ispe') {
              if (propPayload + 12 > propEnd) return null;
              const candW = bytes.readUInt32BE(propPayload + 4);
              const candH = bytes.readUInt32BE(propPayload + 8);
              if (!isValidBoundedDimensions(candW, candH)) return null;
              if (width === 0) {
                width = candW;
                height = candH;
              }
            } else if (propHdr.boxType === 'av1C') {
              if (propPayload + 4 > propEnd) return null;
              if (bytes[propPayload] === 0x81) {
                hasAv1C = true;
              }
            }
            propPos = propEnd;
          }
        }
        iprpPos = subEnd;
      }
    }

    offset = childEnd;
  }

  if (
    offset === metaEnd &&
    hasPictHandler &&
    hasPitm &&
    hasIloc &&
    hasAv01Infe &&
    hasAv1C &&
    isValidBoundedDimensions(width, height)
  ) {
    return { width, height };
  }
  return null;
}

/**
 * Strictly validates raster image binary magic bytes, structural headers, resource ceilings
 * (`<= 16384x16384` & `<= 64 MP`), AND decodable payload/container integrity:
 * - PNG: `IHDR + IDAT + IEND` + bounded zlib inflate & scanline filter verification
 * - JPEG: `SOI + DQT + SOF + SOS + entropy scan + EOI`
 * - WebP: `RIFF` size + `VP8 ` (`9D 01 2A` keyframe) / `VP8L` (`0x2F`) / `VP8X`
 * - GIF: color table + image descriptor + LZW code size (`2..8`) & non-empty sub-blocks + `0x3B`
 * - AVIF: complete ISO BMFF boxes with valid `meta` (`hdlr=pict`, `pitm`, `iloc`, `infe=av01`, `ispe`, `av1C`) + `mdat` AV1 OBU sequence & frame headers (R1-04)
 */
export function sniffSafeRasterImage(bytes: Buffer): SniffedRasterImage | null {
  if (bytes.length < 12) return null;

  const headAscii = bytes
    .subarray(0, Math.min(bytes.length, 64))
    .toString('utf8')
    .trimStart()
    .toLowerCase();
  if (
    headAscii.startsWith('<svg') ||
    headAscii.startsWith('<?xml') ||
    headAscii.startsWith('<!doctype') ||
    headAscii.startsWith('<html') ||
    headAscii.startsWith('<script')
  ) {
    return null;
  }

  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A + complete chunks (IHDR -> >=1 IDAT -> IEND) + bounded inflate verify
  if (
    bytes.length >= 33 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    let seenIhdr = false;
    let seenIend = false;
    let chunksVisited = 0;
    const idatSlices: Buffer[] = [];
    let idatBytes = 0;

    while (offset + 12 <= bytes.length && chunksVisited < 8192) {
      chunksVisited += 1;
      const chunkLen = bytes.readUInt32BE(offset);
      const chunkType = bytes.subarray(offset + 4, offset + 8).toString('ascii');
      const chunkEnd = offset + 12 + chunkLen;
      if (chunkEnd > bytes.length) {
        return null;
      }
      if (!seenIhdr) {
        if (chunkType !== 'IHDR' || chunkLen !== 13) return null;
        width = bytes.readUInt32BE(offset + 8);
        height = bytes.readUInt32BE(offset + 12);
        bitDepth = bytes[offset + 16]!;
        colorType = bytes[offset + 17]!;
        const compression = bytes[offset + 18]!;
        const filterMethod = bytes[offset + 19]!;
        interlace = bytes[offset + 20]!;
        if (
          !isValidBoundedDimensions(width, height) ||
          compression !== 0 ||
          filterMethod !== 0 ||
          (interlace !== 0 && interlace !== 1)
        ) {
          return null;
        }
        seenIhdr = true;
      } else if (chunkType === 'IDAT' && chunkLen > 0) {
        idatSlices.push(bytes.subarray(offset + 8, offset + 8 + chunkLen));
        idatBytes += chunkLen;
      } else if (chunkType === 'IEND') {
        if (chunkLen !== 0) return null;
        seenIend = true;
        break;
      }
      offset = chunkEnd;
    }

    if (!seenIhdr || idatBytes <= 0 || !seenIend) {
      return null;
    }

    const validDepthsByColorType: Readonly<Record<number, readonly number[]>> = {
      0: [1, 2, 4, 8, 16],
      2: [8, 16],
      3: [1, 2, 4, 8],
      4: [8, 16],
      6: [8, 16],
    };
    const channels =
      colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
    const allowedDepths = validDepthsByColorType[colorType];
    if (channels === 0 || !allowedDepths || !allowedDepths.includes(bitDepth)) {
      return null;
    }

    // R1-04 P2: Exact expected scanline byte length for both non-interlaced (interlace=0)
    // and Adam7 interlaced (interlace=1, 7 sub-images with per-pass filter bytes) PNGs.
    const passLayouts: Array<{ readonly rowBytes: number; readonly rows: number }> = [];
    let expectedExactBytes = 0;
    if (interlace === 0) {
      const rowBytes = 1 + Math.ceil((width * channels * bitDepth) / 8);
      passLayouts.push({ rowBytes, rows: height });
      expectedExactBytes = rowBytes * height;
    } else {
      const adam7Passes = [
        [0, 8, 0, 8],
        [4, 8, 0, 8],
        [0, 4, 4, 8],
        [2, 4, 0, 4],
        [0, 2, 2, 4],
        [1, 2, 0, 2],
        [0, 1, 1, 2],
      ] as const;
      for (const [x0, dx, y0, dy] of adam7Passes) {
        if (width <= x0 || height <= y0) continue;
        const passWidth = Math.ceil((width - x0) / dx);
        const passHeight = Math.ceil((height - y0) / dy);
        if (passWidth <= 0 || passHeight <= 0) continue;
        const passRowBytes = 1 + Math.ceil((passWidth * channels * bitDepth) / 8);
        passLayouts.push({ rowBytes: passRowBytes, rows: passHeight });
        expectedExactBytes += passRowBytes * passHeight;
      }
    }

    if (expectedExactBytes <= 0 || expectedExactBytes > MAX_PNG_INFLATED_BYTES) {
      return null;
    }
    try {
      const inflated = inflateSync(Buffer.concat(idatSlices), {
        maxOutputLength: Math.min(MAX_PNG_INFLATED_BYTES, expectedExactBytes * 2 + 4096),
      });
      if (inflated.length !== expectedExactBytes) return null;
      let cursor = 0;
      for (const pass of passLayouts) {
        for (let r = 0; r < pass.rows; r += 1) {
          const filterByte = inflated[cursor + r * pass.rowBytes]!;
          if (filterByte > 4) return null;
        }
        cursor += pass.rowBytes * pass.rows;
      }
    } catch {
      return null;
    }
    return { mime: 'image/png', width, height };
  }

  // 2. JPEG: FF D8 FF ... valid DQT + SOF + SOS + non-empty entropy scan + terminating EOI (FF D9)
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let offset = 2;
    let width = 0;
    let height = 0;
    let foundDqt = false;
    let foundSof = false;
    let foundSos = false;
    let foundEoi = false;
    let entropyBytes = 0;

    while (offset + 2 <= bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      while (offset < bytes.length && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= bytes.length) return null;
      const marker = bytes[offset]!;
      offset += 1;

      if (marker === 0xd9) {
        foundEoi = true;
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        continue;
      }
      if (offset + 2 > bytes.length) return null;
      const segLen = bytes.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > bytes.length) return null;

      if (marker === 0xdb && segLen >= 67) {
        foundDqt = true;
      } else if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (segLen < 7) return null;
        height = bytes.readUInt16BE(offset + 3);
        width = bytes.readUInt16BE(offset + 5);
        if (!isValidBoundedDimensions(width, height)) return null;
        foundSof = true;
      }

      offset += segLen;

      if (marker === 0xda) {
        foundSos = true;
        const scanStart = offset;
        let scanDone = false;
        while (offset + 1 < bytes.length) {
          if (bytes[offset] !== 0xff) {
            offset += 1;
            continue;
          }
          let nextIdx = offset + 1;
          while (nextIdx < bytes.length && bytes[nextIdx] === 0xff) {
            nextIdx += 1;
          }
          if (nextIdx >= bytes.length) return null;
          const nextByte = bytes[nextIdx]!;
          if (nextByte === 0x00 || (nextByte >= 0xd0 && nextByte <= 0xd7)) {
            offset = nextIdx + 1;
            continue;
          }
          entropyBytes += offset - scanStart;
          if (nextByte === 0xd9) {
            foundEoi = true;
            scanDone = true;
            offset = nextIdx + 1;
            break;
          }
          offset = nextIdx - 1;
          scanDone = true;
          break;
        }
        if (foundEoi) break;
        if (!scanDone) return null;
      }
    }

    if (foundDqt && foundSof && foundSos && entropyBytes > 0 && foundEoi) {
      return { mime: 'image/jpeg', width, height };
    }
    return null;
  }

  // 3. WebP: RIFF<size>WEBP with complete container & verified VP8 / VP8L / ANMF image bitstream header
  if (
    bytes.length >= 21 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const riffSize = bytes.readUInt32LE(4);
    const totalExpected = 8 + riffSize;
    if (riffSize < 12 || bytes.length < totalExpected) {
      return null;
    }

    let width = 0;
    let height = 0;
    let hasImagePayload = false;
    let offset = 12;
    let chunksVisited = 0;

    while (offset + 8 <= totalExpected && chunksVisited < 4096) {
      chunksVisited += 1;
      const fourcc = bytes.subarray(offset, offset + 4).toString('ascii');
      const chunkLen = bytes.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      const paddedEnd = dataStart + chunkLen + (chunkLen % 2);
      if (dataStart + chunkLen > totalExpected) {
        return null;
      }

      if (fourcc === 'VP8X' && chunkLen >= 10 && width === 0) {
        width = 1 + (bytes[dataStart + 4]! | (bytes[dataStart + 5]! << 8) | (bytes[dataStart + 6]! << 16));
        height = 1 + (bytes[dataStart + 7]! | (bytes[dataStart + 8]! << 8) | (bytes[dataStart + 9]! << 16));
      } else if (
        fourcc === 'VP8 ' &&
        chunkLen >= 10 &&
        (bytes[dataStart]! & 0x01) === 0 &&
        bytes[dataStart + 3] === 0x9d &&
        bytes[dataStart + 4] === 0x01 &&
        bytes[dataStart + 5] === 0x2a
      ) {
        if (width === 0) {
          width = bytes.readUInt16LE(dataStart + 6) & 0x3fff;
          height = bytes.readUInt16LE(dataStart + 8) & 0x3fff;
        }
        hasImagePayload = true;
      } else if (fourcc === 'VP8L' && chunkLen >= 6 && bytes[dataStart] === 0x2f) {
        const bits = bytes.readUInt32LE(dataStart + 1);
        const version = (bits >>> 29) & 0x07;
        if (version !== 0) return null;
        if (width === 0) {
          width = (bits & 0x3fff) + 1;
          height = ((bits >>> 14) & 0x3fff) + 1;
        }
        hasImagePayload = true;
      } else if (fourcc === 'ANMF' && chunkLen >= 24) {
        hasImagePayload = true;
      }

      offset = paddedEnd;
    }

    if (offset >= totalExpected && hasImagePayload && isValidBoundedDimensions(width, height)) {
      return { mime: 'image/webp', width, height };
    }
    return null;
  }

  // 4. GIF: GIF87a / GIF89a + color table + image descriptor + valid LZW sub-blocks + 0x3B trailer
  if (bytes.length >= 14) {
    const sig = bytes.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      const width = bytes.readUInt16LE(6);
      const height = bytes.readUInt16LE(8);
      if (!isValidBoundedDimensions(width, height)) return null;

      const packed = bytes[10]!;
      const hasGct = (packed & 0x80) !== 0;
      let offset = 13;
      if (hasGct) {
        const gctSize = 3 * (1 << ((packed & 0x07) + 1));
        offset += gctSize;
      }
      if (offset > bytes.length) return null;

      let seenImage = false;
      let seenTrailer = false;
      let blocksVisited = 0;

      const consumeSubBlocks = (): { readonly ok: boolean; readonly totalBytes: number } => {
        let totalBytes = 0;
        while (offset < bytes.length) {
          const subLen = bytes[offset]!;
          offset += 1;
          if (subLen === 0) return { ok: true, totalBytes };
          if (offset + subLen > bytes.length) return { ok: false, totalBytes: 0 };
          totalBytes += subLen;
          offset += subLen;
        }
        return { ok: false, totalBytes: 0 };
      };

      while (offset < bytes.length && blocksVisited < 8192) {
        blocksVisited += 1;
        const intro = bytes[offset]!;
        offset += 1;
        if (intro === 0x3b) {
          seenTrailer = true;
          break;
        }
        if (intro === 0x21) {
          if (offset >= bytes.length) return null;
          offset += 1;
          if (!consumeSubBlocks().ok) return null;
        } else if (intro === 0x2c) {
          if (offset + 9 > bytes.length) return null;
          const imgW = bytes.readUInt16LE(offset + 4);
          const imgH = bytes.readUInt16LE(offset + 6);
          const imgPacked = bytes[offset + 8]!;
          const hasLct = (imgPacked & 0x80) !== 0;
          if (!isValidBoundedDimensions(imgW, imgH) || (!hasGct && !hasLct)) return null;
          offset += 9;
          if (hasLct) {
            const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));
            offset += lctSize;
          }
          if (offset >= bytes.length) return null;
          const lzwMinCodeSize = bytes[offset]!;
          if (lzwMinCodeSize < 2 || lzwMinCodeSize > 11) return null;
          offset += 1;
          const lzwData = consumeSubBlocks();
          if (!lzwData.ok || lzwData.totalBytes <= 0) return null;
          seenImage = true;
        } else {
          return null;
        }
      }

      if (seenImage && seenTrailer) {
        return { mime: 'image/gif', width, height };
      }
      return null;
    }
  }

  // 5. AVIF: complete ISO BMFF boxes + valid `meta` (`hdlr=pict`, `pitm`, `iloc`, `infe=av01`, `ispe`, `av1C`) + AV1 OBU `mdat`
  if (bytes.length >= 24 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    let offset = 0;
    let hasAvifFtyp = false;
    let parsedMeta: { readonly width: number; readonly height: number } | null = null;
    let hasValidAv1Mdat = false;
    let boxesVisited = 0;

    while (offset < bytes.length && boxesVisited < 1024) {
      boxesVisited += 1;
      const hdr = parseIsoBmffBoxHeader(bytes, offset, bytes.length);
      if (!hdr) return null;

      if (offset === 0) {
        if (hdr.boxType !== 'ftyp' || hdr.boxSize < 16 || hdr.boxSize > 4096) return null;
        const majorBrand = bytes.subarray(8, 12).toString('ascii');
        if (majorBrand === 'avif' || majorBrand === 'avis') {
          hasAvifFtyp = true;
        } else {
          for (let pos = 16; pos + 4 <= hdr.boxSize; pos += 4) {
            const brand = bytes.subarray(pos, pos + 4).toString('ascii');
            if (brand === 'avif' || brand === 'avis') {
              hasAvifFtyp = true;
              break;
            }
          }
        }
        if (!hasAvifFtyp) return null;
      } else if (hdr.boxType === 'meta') {
        parsedMeta = parseAvifMetaBox(bytes, offset + hdr.headerSize, offset + hdr.boxSize);
        if (!parsedMeta) return null;
      } else if (hdr.boxType === 'mdat' && hdr.boxSize > hdr.headerSize) {
        const mdatPayload = bytes.subarray(offset + hdr.headerSize, offset + hdr.boxSize);
        if (validateAv1ObuStream(mdatPayload)) {
          hasValidAv1Mdat = true;
        }
      }

      offset += hdr.boxSize;
    }

    if (offset === bytes.length && hasAvifFtyp && parsedMeta && hasValidAv1Mdat) {
      return { mime: 'image/avif', width: parsedMeta.width, height: parsedMeta.height };
    }
  }

  return null;
}
