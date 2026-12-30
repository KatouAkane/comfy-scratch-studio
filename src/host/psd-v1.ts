/**
 * Bounded 8-bit RGB Photoshop PSD v1 raster subset, from Adobe's file-format spec.
 * https://www.adobe.com/devnet-apps/photoshop/fileformatashtml/
 * Public order is bottom -> top; PSD stores layer records top -> bottom.
 */
export type PsdBlendMode = "norm" | "mul " | "scrn";

export interface PsdLayer {
  name: string;
  left: number;
  top: number;
  width: number;
  height: number;
  blendMode: PsdBlendMode;
  /** Exact PSD byte, not a percent. */
  opacity: number;
  visible: boolean;
  /** Straight, not premultiplied; hidden RGB is retained byte for byte. */
  rgba: Uint8Array;
}

export interface PsdDocument {
  width: number;
  height: number;
  layers: readonly PsdLayer[];
}

export interface DecodedPsd extends PsdDocument {
  /** Stored compatibility image, not a re-render of the layer stack. */
  compositeRgba: Uint8Array;
}

const MAX_SIDE = 4096;
const MAX_BYTES = 96 * 1024 * 1024;
const MAX_LAYERS = 64;
const IDS = [-1, 0, 1, 2] as const;

function requirePsd(ok: unknown, label: string): asserts ok {
  if (!ok) throw new Error("PSD v1: " + label);
}

function int(value: number, lo: number, hi: number): boolean {
  return Number.isInteger(value) && value >= lo && value <= hi;
}

function area(width: number, height: number): number {
  requirePsd(int(width, 1, MAX_SIDE) && int(height, 1, MAX_SIDE), "unsupported dimensions");
  return width * height;
}

function offsetRange(left: number, top: number, width: number, height: number): void {
  requirePsd(int(left, -32768, 32767) && int(top, -32768, 32767)
    && int(left + width, -32768, 32767) && int(top + height, -32768, 32767), "unsupported layer position");
}

function blendMode(key: string): PsdBlendMode {
  requirePsd(key === "norm" || key === "mul " || key === "scrn", "unsupported blend mode");
  return key;
}

function align4(n: number): number {
  return Math.ceil(n / 4) * 4;
}

class Writer {
  pos = 0;
  readonly bytes: Uint8Array;
  readonly view: DataView;

  constructor(length: number) {
    this.bytes = new Uint8Array(length);
    this.view = new DataView(this.bytes.buffer);
  }
  u8(n: number): void { this.view.setUint8(this.pos, n); this.pos += 1; }
  u16(n: number): void { this.view.setUint16(this.pos, n, false); this.pos += 2; }
  i16(n: number): void { this.view.setInt16(this.pos, n, false); this.pos += 2; }
  u32(n: number): void { this.view.setUint32(this.pos, n, false); this.pos += 4; }
  i32(n: number): void { this.view.setInt32(this.pos, n, false); this.pos += 4; }
  ascii(s: string): void { for (let i = 0; i < s.length; ++i) this.u8(s.charCodeAt(i)); }
}

class Reader {
  pos = 0;
  readonly view: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get remaining(): number { return this.bytes.length - this.pos; }
  span(n: number): number {
    requirePsd(int(n, 0, this.remaining), "truncated or invalid section length");
    const p = this.pos;
    this.pos += n;
    return p;
  }
  u8(): number { return this.view.getUint8(this.span(1)); }
  i8(): number { return this.view.getInt8(this.span(1)); }
  u16(): number { return this.view.getUint16(this.span(2), false); }
  i16(): number { return this.view.getInt16(this.span(2), false); }
  u32(): number { return this.view.getUint32(this.span(4), false); }
  i32(): number { return this.view.getInt32(this.span(4), false); }
  take(n: number): Uint8Array { const p = this.span(n); return this.bytes.subarray(p, p + n); }
  slice(n: number): Reader { return new Reader(this.take(n)); }
  ascii(n: number): string {
    let str = "";
    for (const n1 of this.take(n)) str += String.fromCharCode(n1);
    return str;
  }
  end(): void { requirePsd(this.remaining === 0, "unexpected trailing section bytes"); }
}

function compositeRgb(document: PsdDocument): Uint8Array {
  const { width, height, layers } = document;
  // Compatibility RGB has a white backing; the editable layer channels keep exact alpha.
  const rgb = new Float32Array(width * height * 3).fill(1);
  for (const layer of layers) {
    if (!layer.visible || !layer.opacity) continue;
    const { left, top, rgba } = layer;
    const x0 = Math.max(0, left), x1 = Math.min(width, left + layer.width);
    const y0 = Math.max(0, top), y1 = Math.min(height, top + layer.height);
    for (let y = y0; y < y1; ++y) {
      for (let x = x0; x < x1; ++x) {
        const at = (y * width + x) * 3, s = ((y - top) * layer.width + x - left) * 4;
        const alpha = rgba[s + 3]! * layer.opacity / 65025;
        if (alpha === 0) continue;
        for (let c = 0; c < 3; ++c) {
          const backdrop = rgb[at + c]!, src = rgba[s + c]! / 255;
          const mixed = layer.blendMode === "mul " ? src * backdrop
            : layer.blendMode === "scrn" ? src + backdrop - src * backdrop : src;
          rgb[at + c] = backdrop + alpha * (mixed - backdrop);
        }
      }
    }
  }
  return Uint8Array.from(rgb, n => Math.round(n * 255));
}

export function encodePsdV1(document: PsdDocument): Uint8Array {
  const { width, height, layers } = document;
  const pixels = area(width, height);
  requirePsd(int(layers.length, 1, MAX_LAYERS), "unsupported layer count");
  const topFirst = [...layers].reverse();
  let info = 2, decodedBytes = 4 * pixels;
  for (const layer of topFirst) {
    const count = area(layer.width, layer.height);
    offsetRange(layer.left, layer.top, layer.width, layer.height);
    requirePsd(/^[\x20-\x7e]{1,127}$/.test(layer.name), "invalid raster layer name");
    requirePsd(int(layer.opacity, 0, 255) && typeof layer.visible === "boolean", "invalid layer flags");
    blendMode(layer.blendMode);
    requirePsd(layer.rgba instanceof Uint8Array && layer.rgba.length === 4 * count, "RGBA size mismatch");
    decodedBytes += 4 * count;
    info += 58 + 8 + align4(layer.name.length + 1) + 4 * (count + 2);
  }
  const alignedInfo = info + info % 2;
  const length = 48 + alignedInfo + 3 * pixels;
  requirePsd(length <= MAX_BYTES && decodedBytes <= MAX_BYTES, "pixel/byte budget exceeded");
  const w = new Writer(length);
  w.ascii("8BPS"); w.u16(1); w.u32(0); w.u16(0); w.u16(3); // RGB compatibility image
  w.u32(height); w.u32(width); w.u16(8); w.u16(3);
  w.u32(0); w.u32(0); // color mode data, image resources
  w.u32(alignedInfo + 8); w.u32(alignedInfo); w.i16(topFirst.length);
  for (const l of topFirst) {
    w.i32(l.top); w.i32(l.left); w.i32(l.top + l.height); w.i32(l.left + l.width);
    w.u16(4);
    for (const id of IDS) { w.i16(id); w.u32(l.width * l.height + 2); }
    w.ascii("8BIM"); w.ascii(l.blendMode); w.u8(l.opacity); w.u8(0);
    w.u8(l.visible ? 0 : 2); w.u8(0);
    const nameLen = l.name.length + 1;
    w.u32(8 + align4(nameLen)); w.u32(0); w.u32(0);
    w.u8(l.name.length); w.ascii(l.name); w.pos += align4(nameLen) - nameLen;
  }
  for (const { rgba } of topFirst) {
    for (const id of IDS) {
      w.u16(0); // raw channel bytes
      for (let i = id === -1 ? 3 : id; i < rgba.length; i += 4) w.u8(rgba[i]!);
    }
  }
  w.pos += info % 2;
  w.u32(0); // global layer mask
  w.u16(0); // raw planar compatibility image
  const rgb = compositeRgb(document);
  for (let c = 0; c < 3; ++c) for (let i = c; i < rgb.length; i += 3) w.u8(rgb[i]!);
  requirePsd(w.pos === length, "internal section size mismatch");
  return w.bytes;
}

function layerName(extra: Reader): string {
  requirePsd(extra.u32() === 0, "layer masks not supported");
  requirePsd(extra.u32() === 0, "layer blending ranges not supported");
  const length = extra.u8();
  const legacy = extra.ascii(length);
  extra.span(align4(length + 1) - length - 1);
  let name = legacy;
  let unicode = false;
  while (extra.remaining) {
    requirePsd(extra.ascii(4) === "8BIM", "unsupported layer metadata signature");
    const key = extra.ascii(4), count = extra.u32();
    const block = extra.slice(count);
    if (count % 2) extra.span(1);
    if (key === "luni") {
      requirePsd(!unicode, "duplicate Unicode name");
      unicode = true;
      const chars = block.u32();
      requirePsd(int(chars, 1, 128) && block.remaining === chars * 2, "invalid Unicode name");
      name = "";
      for (let i = 0; i < chars; i++) {
        const cp = block.u16();
        if (cp === 0 && i === chars - 1) break;
        name += String.fromCharCode(cp);
      }
      block.end();
    } else {
      // Only identify/label/protection record types; effects/groups need explicit handling.
      requirePsd(key === "lyid" || key === "lclr" || key === "lspf", "unsupported tagged layer record");
    }
  }
  requirePsd(name.length <= 127 && name.trim() && !/[\u0000-\u001f\u007f]/.test(name), "invalid layer name");
  return name;
}

type Channel = { id: number; bytes: number };
type LayerHeader = Omit<PsdLayer, "rgba"> & { channels: Channel[] };

function layerHeader(r: Reader): LayerHeader {
  const top = r.i32(), left = r.i32(), height = r.i32() - top, width = r.i32() - left;
  area(width, height); offsetRange(left, top, width, height);
  const count = r.u16();
  requirePsd(count === 4, "expected four raster channels");
  const channels: Channel[] = [];
  for (let i = 0; i < count; i++) {
    const id = r.i16(), bytes = r.u32();
    requirePsd(int(id, -1, 2) && int(bytes, 2, MAX_BYTES) && !channels.some(c => c.id === id), "invalid channel record");
    channels.push({ id, bytes });
  }
  requirePsd(r.ascii(4) === "8BIM", "invalid blend signature");
  const mode = blendMode(r.ascii(4)), opacity = r.u8(), clipped = r.u8(), flags = r.u8(), filler = r.u8();
  requirePsd(clipped === 0 && (flags & ~11) === 0 && filler === 0, "unsupported clipping or layer flags");
  return { left, top, width, height, name: layerName(r.slice(r.u32())),
    channels, blendMode: mode, opacity, visible: !(flags & 2) };
}

function rowPackBits(row: Reader, dest: Uint8Array, at: number, width: number): void {
  const end = at + width;
  while (row.remaining && at < end) {
    const n = row.i8();
    if (n >= 0) {
      const size = n + 1;
      requirePsd(size <= end - at, "RLE literal exceeds row");
      for (const b of row.take(size)) { dest[at] = b; at++; }
    } else if (n !== -128) {
      const size = 1 - n;
      requirePsd(size <= end - at, "RLE repeat exceeds row");
      const b = row.u8();
      dest.fill(b, at, at + size);
      at += size;
    }
  }
  requirePsd(at === end, "RLE scanline incomplete");
  while (row.remaining) {
    const b = row.u8();
    requirePsd(b === 128 || (b === 0 && row.remaining === 0 && row.pos % 2 === 0), "invalid RLE row padding");
  }
}

function packedPlanes(r: Reader, width: number, height: number, planes: number): Uint8Array {
  const sizes: number[] = [];
  for (let i = 0; i < height * planes; ++i) sizes.push(r.u16());
  const out = new Uint8Array(width * height * planes);
  for (const [i, count] of sizes.entries()) rowPackBits(r.slice(count), out, i * width, width);
  return out;
}

function raster(r: Reader, width: number, height: number, planes: number): Uint8Array {
  const compression = r.u16();
  const pixels = area(width, height);
  requirePsd(compression === 0 || compression === 1, "only raw and PackBits raster data supported");
  return compression === 0 ? r.take(pixels * planes) : packedPlanes(r, width, height, planes);
}

export function decodePsdV1(bytes: Uint8Array): DecodedPsd {
  requirePsd(bytes instanceof Uint8Array && bytes.length <= MAX_BYTES, "file byte budget exceeded");
  const r = new Reader(bytes);
  requirePsd(r.ascii(4) === "8BPS" && r.u16() === 1, "invalid PSD v1 signature");
  requirePsd(r.u32() === 0 && r.u16() === 0, "reserved header must be zero");
  const compositeChannels = r.u16(), height = r.u32(), width = r.u32();
  const pixels = area(width, height);
  requirePsd((compositeChannels === 3 || compositeChannels === 4)
    && r.u16() === 8 && r.u16() === 3, "expected 8-bit RGB raster");
  requirePsd(r.u32() === 0, "RGB color-mode data not supported");
  r.span(r.u32()); // bounded image resources, never interpreted or exposed
  const layerMask = r.slice(r.u32());
  const layersReader = layerMask.slice(layerMask.u32());
  const signed = layersReader.i16();
  const layerCount = Math.abs(signed);
  requirePsd(int(layerCount, 1, MAX_LAYERS), "unsupported layer count");
  requirePsd((signed < 0) === (compositeChannels === 4), "ambiguous merged transparency plane");
  requirePsd(layerMask.u32() === 0, "global layer masks not supported");
  layerMask.end();

  let decodedBytes = 4 * pixels;
  const records: LayerHeader[] = [];
  for (let i = 0; i < layerCount; ++i) {
    const record = layerHeader(layersReader);
    decodedBytes += record.width * record.height * 4;
    requirePsd(decodedBytes <= MAX_BYTES, "decoded pixel budget exceeded");
    records.push(record);
  }
  const layers = records.map(({ channels, ...l }) => {
    const count = l.width * l.height, rgba = new Uint8Array(count * 4);
    for (const channel of channels) {
      const bytesReader = layersReader.slice(channel.bytes);
      const plane = raster(bytesReader, l.width, l.height, 1);
      bytesReader.end();
      const c = channel.id === -1 ? 3 : channel.id;
      for (let i = 0; i < count; ++i) rgba[i * 4 + c] = plane[i]!;
    }
    return { ...l, rgba };
  });
  if (layersReader.remaining === 1) requirePsd(layersReader.u8() === 0, "invalid layer padding");
  layersReader.end();
  const merged = raster(r, width, height, compositeChannels);
  r.end();
  const compositeRgba = new Uint8Array(4 * pixels);
  for (let i = 0; i < pixels; i++) {
    compositeRgba[4 * i] = merged[i]!;
    compositeRgba[4 * i + 1] = merged[pixels + i]!;
    compositeRgba[4 * i + 2] = merged[2 * pixels + i]!;
    compositeRgba[4 * i + 3] = compositeChannels === 4 ? merged[3 * pixels + i]! : 255;
  }
  return { width, height, layers: layers.reverse(), compositeRgba };
}
