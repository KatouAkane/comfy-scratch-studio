/** G18 synthetic producer evidence; no IO, renderer, provider or production import entry point. */
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { decodePsdV1, encodePsdV1, type PsdLayer } from '../../src/host/psd-v1.js';
import { decodePngToRgba, encodeRgbaToPng, type DecodedRgbaImage } from '../../src/host/xy-grid-compositor.js';

const CUT = 'cut_001_clubroom_sunset';
const EYES = ['open', 'half', 'closed'] as const;
const MOUTHS = ['closed', 'half_a_e', 'open_a_o'] as const;
const GROUPS = ['skin', 'hair', 'uniform'] as const;
const TONES = ['base_hex', 'shadow_1_hex', 'highlight_hex'] as const;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
export const G18_MAX_PNG = 8 * 1024 * 1024;
const MAX_PIXELS = 1920 * 1080;
export const G18_MAX_AGGREGATE = 96 * 1024 * 1024;
type Size = [number, number];
type Rect = [number, number, number, number];

interface PuppetPack {
  schema_version: '1.0';
  character_id: string;
  canvas_size: Size;
  height_cm: number;
  head_pivot_xy: Size;
  eye_roi: Rect;
  mouth_roi: Rect;
  body_base_rgba: string;
  eye_layers: Record<(typeof EYES)[number], string>;
  mouth_layers: Record<(typeof MOUTHS)[number], string>;
}

function need(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error('G18 PSD bridge: ' + message);
}

function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  need(value !== null && typeof value === 'object' && !Array.isArray(value), 'expected JSON object');
  const obj = value as Record<string, unknown>;
  const actual = Object.keys(obj);
  need(actual.length === keys.length && keys.every(name => Object.hasOwn(obj, name)), 'unexpected JSON fields');
  return obj;
}

function inputJson(bytes: Buffer): unknown {
  need(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 16_384, 'JSON byte budget');
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed: unknown = JSON.parse(raw);
  // JSON.parse is last-wins, unlike the Bunko and Flow readers. Catch duplicates in valid text.
  const scopes: (Set<string> | null)[] = [];
  const tokens = raw.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]/gs);
  let cursor = tokens.next();
  while (!cursor.done) {
    const token = cursor.value[0]!;
    cursor = tokens.next();
    if (token === '{') scopes.push(new Set<string>());
    else if (token === '[') scopes.push(null);
    else if (token === '}' || token === ']') scopes.pop();
    else if (token.startsWith('"') && !cursor.done && cursor.value[0] === ':') {
      const scope = scopes.at(-1), key = JSON.parse(token) as string;
      need(scope && !scope.has(key), 'duplicate fixture JSON key');
      scope.add(key);
    }
  }
  return parsed;
}

function integers(value: unknown, n: 2): Size;
function integers(value: unknown, n: 4): Rect;
function integers(value: unknown, n: 2 | 4): Size | Rect {
  need(Array.isArray(value) && value.length === n && value.every(Number.isSafeInteger), 'expected integer coordinates');
  return [...value] as Size | Rect;
}

function reference(value: unknown): string {
  // Flow captures these inputs with a bunko/ prefix and up to eight path components.
  need(typeof value === 'string' && value.length <= 224 && value.endsWith('.png'), 'relative PNG path');
  const parts = value.split('/');
  need(parts.length <= 7 && parts.every(part => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(part)
    && !part.endsWith('.') && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:[.]|$)/i.test(part)), 'portable PNG path');
  return value;
}

function bbox(value: unknown, width: number, height: number): Rect {
  const rect = integers(value, 4), [x0, y0, x1, y1] = rect;
  need(0 <= x0 && x0 < x1 && x1 <= width && 0 <= y0 && y0 < y1 && y1 <= height, 'ROI out of canvas');
  return rect;
}

export function getG18PuppetPack(bytes: Buffer): { manifest: PuppetPack; refs: string[] } {
  const d = exactObject(inputJson(bytes), ['schema_version', 'character_id', 'canvas_size', 'height_cm',
    'head_pivot_xy', 'eye_roi', 'mouth_roi', 'body_base_rgba', 'eye_layers', 'mouth_layers']);
  const { character_id, height_cm } = d;
  need(d.schema_version === '1.0' && typeof character_id === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(character_id), 'invalid puppet version or ID');
  need(typeof height_cm === 'number' && height_cm >= 5 && height_cm <= 400, 'invalid height_cm');
  const canvas_size = integers(d.canvas_size, 2), [w, h] = canvas_size;
  need(w >= 16 && h >= 16 && w <= 1920 && h <= 1920 && w * h <= MAX_PIXELS, 'canvas pixel budget');
  const head_pivot_xy = integers(d.head_pivot_xy, 2), [px, py] = head_pivot_xy;
  need(0 <= px && px < w && 0 <= py && py < h, 'pivot out of canvas');
  const eye_roi = bbox(d.eye_roi, w, h), mouth_roi = bbox(d.mouth_roi, w, h);
  need(!(Math.min(eye_roi[2], mouth_roi[2]) > Math.max(eye_roi[0], mouth_roi[0])
    && Math.min(eye_roi[3], mouth_roi[3]) > Math.max(eye_roi[1], mouth_roi[1])), 'overlapping ROIs');
  const body_base_rgba = reference(d.body_base_rgba);
  const e = exactObject(d.eye_layers, EYES), m = exactObject(d.mouth_layers, MOUTHS);
  const eye_layers = { open: reference(e.open), half: reference(e.half), closed: reference(e.closed) };
  const mouth_layers = { closed: reference(m.closed), half_a_e: reference(m.half_a_e), open_a_o: reference(m.open_a_o) };
  const refs = [body_base_rgba, ...Object.values(eye_layers), ...Object.values(mouth_layers)];
  need(new Set(refs.map(path => path.toLowerCase())).size === 7, 'puppet PNG references must be distinct');
  return { refs, manifest: { schema_version: '1.0', character_id, canvas_size, height_cm,
    head_pivot_xy, eye_roi, mouth_roi, body_base_rgba, eye_layers, mouth_layers } };
}

function color(value: unknown): string {
  need(typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value), 'invalid Schema A swatch or contour hex');
  return value;
}

function positive(value: unknown, max: number): number {
  need(typeof value === 'number' && value > 0 && value <= max, 'invalid Schema A numeric cap');
  return value;
}

function celProfile(bytes: Buffer) {
  const a = exactObject(inputJson(bytes), ['schema_version', 'profile_id', 'paper_grain', 'wet_rim',
    'swatches', 'iro_toresu_line_hex', 'line_width_px', 'max_quantized_delta_e2000']);
  const id = a.profile_id;
  need(a.schema_version === '1.0' && typeof id === 'string' && !!id.trim() && [...id].length <= 128
    && a.paper_grain === false && a.wet_rim === false, 'Schema A must be cel style without paper grain or wet rim');
  const swatches = exactObject(a.swatches, GROUPS);
  for (const group of GROUPS) {
    const swatch = exactObject(swatches[group], TONES);
    for (const tone of TONES) color(swatch[tone]);
  }
  return { line_hex: color(a.iro_toresu_line_hex), line_width_px: positive(a.line_width_px, 64),
    max_quantized_delta_e2000: positive(a.max_quantized_delta_e2000, 3.5) };
}

function raster(png: Buffer, sizes: Size[]): DecodedRgbaImage {
  need(Buffer.isBuffer(png) && png.length >= 45 && png.length <= G18_MAX_PNG
    && png.subarray(0, 8).equals(PNG_SIGNATURE)
    && png.readUInt32BE(8) === 13 && png.toString('ascii', 12, 16) === 'IHDR', 'invalid RGBA PNG');
  need(sizes.some(([w, h]) => png.readUInt32BE(16) === w && png.readUInt32BE(20) === h)
    && png[24] === 8 && png[25] === 6 && png[26] === 0 && png[27] === 0 && png[28] === 0,
  'expected declared straight RGBA8 dimensions');
  let offset = 8, chunks = 0, seenEnd = false, seenData = false, seenGamma = false, seenSrgb = false;
  while (offset + 12 <= png.length) {
    const end = offset + 12 + png.readUInt32BE(offset);
    need(++chunks <= 4096 && end <= png.length, 'invalid bounded PNG chunk');
    const kind = png.toString('latin1', offset + 4, offset + 8);
    need(/^[A-Za-z]{4}$/.test(kind) && crc32(png.subarray(offset + 4, end - 4)) === png.readUInt32BE(end - 4),
      'invalid PNG chunk name or CRC');
    need(!(kind === 'IHDR' && offset !== 8) && !['acTL', 'fcTL', 'fdAT', 'iCCP'].includes(kind),
      'ambiguous PNG header, animation or ICC profile');
    if (kind === 'IDAT') seenData = true;
    if (kind === 'gAMA') seenGamma = true;
    if (kind === 'sRGB') seenSrgb = true;
    if (kind === 'IEND') {
      seenEnd = end === offset + 12 && end === png.length;
      break;
    }
    offset = end;
  }
  need(seenEnd && seenData && (!seenGamma || seenSrgb), 'missing end/image data or ambiguous gamma');
  return decodePngToRgba(png);
}

function normalizedPuppetRaster(png: Buffer, size: Size, bounds: Rect): DecodedRgbaImage {
  const [x0, y0, x1, y1] = bounds, extent: Size = [x1 - x0, y1 - y0];
  const source = raster(png, [extent, size]);
  const [width, height] = extent;
  let rgba = source.rgba;
  if (source.width !== width || source.height !== height) {
    // Same full-state -> ROI rule as the Bunko producer. Compare/re-emit every canonical ROI byte.
    for (let y = 0; y < source.height; ++y) for (let x = 0; x < source.width; ++x) {
      if (x < x0 || x >= x1 || y < y0 || y >= y1) {
        need(source.rgba[(y * source.width + x) * 4 + 3]! <= 2, 'state has visible pixels outside ROI');
      }
    }
    rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; ++y) {
      const at = ((y + y0) * source.width + x0) * 4;
      rgba.set(source.rgba.subarray(at, at + width * 4), y * width * 4);
    }
  }
  for (let i = 0; i < rgba.length; i += 4) {
    need(rgba[i + 3]! > 2 || !(rgba[i] || rgba[i + 1] || rgba[i + 2]), 'Bunko transparent RGB is not zero');
  }
  return { width, height, rgba };
}

function outline(body: PsdLayer, lineHex: string, lineWidth: number): Uint8Array {
  const { rgba, width, height } = body;
  const d = new Uint16Array(width * height);
  d.fill(width + height + 1);
  // Two Manhattan distance passes produce a deterministic outer contour with fractional edge alpha.
  for (let y = 0; y < height; ++y) for (let x = 0, i = y * width; x < width; ++x, ++i) {
    if (rgba[i * 4 + 3]! > 2) d[i] = 0;
    else d[i] = Math.min(d[i]!, x ? d[i - 1]! + 1 : d[i]!, y ? d[i - width]! + 1 : d[i]!);
  }
  for (let y = height - 1; y >= 0; --y) for (let x = width - 1, i = (y + 1) * width - 1; x >= 0; --x, --i) {
    d[i] = Math.min(d[i]!, x + 1 < width ? d[i + 1]! + 1 : d[i]!, y + 1 < height ? d[i + width]! + 1 : d[i]!);
  }
  const result = new Uint8Array(rgba.length), rgb = Buffer.from(lineHex.slice(1), 'hex');
  for (let i = 0; i < d.length; ++i) {
    const distance = d[i]!;
    if (distance < 1 || distance >= lineWidth + 1) continue;
    const alpha = Math.round(Math.min(1, lineWidth + 1 - distance) * 255);
    if (alpha <= 2) continue;
    result.set(rgb, i * 4);
    result[i * 4 + 3] = alpha;
  }
  return result;
}

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf-8');
const layerPath = (name: string): string => 'layers/' + name + '.png';

export function buildG18PsdEvidence(input: {
  packBytes: Buffer; profileBytes: Buffer; puppetPngs: ReadonlyMap<string, Buffer>;
  backgroundPng: Buffer; foregroundPng: Buffer;
}): Map<string, Buffer> {
  const { manifest, refs } = getG18PuppetPack(input.packBytes);
  const profile = celProfile(input.profileBytes);
  need(input.puppetPngs.size === refs.length && refs.every(ref => input.puppetPngs.has(ref)), 'seven source snapshots required');
  const { canvas_size: size, eye_roi, mouth_roi } = manifest;
  const [width, height] = size, canvas: Rect = [0, 0, width, height], layers: PsdLayer[] = [], sourceHashes: string[] = [];
  const area = ([left, top, right, bottom]: Rect): number => (right - left) * (bottom - top);
  need(4 * (4 * width * height + 3 * (area(eye_roi) + area(mouth_roi))) <= G18_MAX_AGGREGATE,
    'decoded PSD aggregate pixel budget');
  const compressedBytes = [...input.puppetPngs.values(), input.backgroundPng, input.foregroundPng]
    .reduce((total, png) => total + png.length, 0);
  need(compressedBytes <= G18_MAX_AGGREGATE, 'source PNG aggregate byte budget');
  function add(name: string, png: Buffer, bounds: Rect, blendMode: PsdLayer['blendMode'], visible: boolean, puppet = true) {
    const image = puppet ? normalizedPuppetRaster(png, size, bounds) : raster(png, [size]);
    layers.push({ name, left: bounds[0], top: bounds[1], width: image.width, height: image.height,
      blendMode, opacity: 255, visible, rgba: image.rgba });
    sourceHashes.push(sha(png));
  }
  add('BG_Art', input.backgroundPng, canvas, 'norm', true, false);
  add('Char_Body_RGBA', input.puppetPngs.get(manifest.body_base_rgba)!, canvas, 'norm', true);
  for (const state of EYES) add('Eye_' + state, input.puppetPngs.get(manifest.eye_layers[state])!, eye_roi, 'norm', state === 'open');
  for (const state of MOUTHS) add('Mouth_' + state, input.puppetPngs.get(manifest.mouth_layers[state])!, mouth_roi, 'norm', state === 'closed');
  add('FG_LightWrap', input.foregroundPng, canvas, 'scrn', true, false);
  const psd = Buffer.from(encodePsdV1({ width, height, layers }));
  const decoded = decodePsdV1(psd);
  need(decoded.width === width && decoded.height === height && decoded.layers.length === layers.length
    && psd.equals(encodePsdV1(decoded)), 'PSD round-trip bytes changed');
  const psdName = CUT + '.psd';
  const out = new Map<string, Buffer>([[psdName, psd], ['cel_style_profile.json', Buffer.from(input.profileBytes)]]);
  const snapshots = decoded.layers.map((layer, i) => {
    const original = layers[i]!, { name, left, top, width: w, height: h, blendMode, opacity, visible, rgba } = layer;
    need(name === original.name && left === original.left && top === original.top
      && w === original.width && h === original.height && blendMode === original.blendMode
      && opacity === original.opacity && visible === original.visible
      && Buffer.compare(rgba, original.rgba) === 0, 'PSD changed layer metadata or RGBA');
    const png = layerPath(name), reemitted = encodeRgbaToPng(w, h, rgba, { alpha: true, softwareTag: '' });
    need(Buffer.compare(decodePngToRgba(reemitted).rgba, rgba) === 0, 'snapshot PNG changed RGBA');
    out.set(png, reemitted);
    return { name, bounds_xyxy: [left, top, left + w, top + h], blend_mode: blendMode, opacity, visible,
      png, png_sha256: sha(reemitted), rgba_sha256: sha(rgba), source_png_sha256: sourceHashes[i]! };
  });
  const body = decoded.layers[1]!;
  const guideName = layerPath('Cel_Contour_Guide');
  const contour = outline(body, profile.line_hex, profile.line_width_px);
  need(contour.some((channel, i) => i % 4 === 3 && channel > 0), 'empty profile contour on the cut fixture');
  const guide = encodeRgbaToPng(width, height, contour, { alpha: true, softwareTag: '' });
  out.set(guideName, guide);
  const normalized = json({ ...manifest, body_base_rgba: layerPath('Char_Body_RGBA'),
    eye_layers: { open: layerPath('Eye_open'), half: layerPath('Eye_half'), closed: layerPath('Eye_closed') },
    mouth_layers: { closed: layerPath('Mouth_closed'), half_a_e: layerPath('Mouth_half_a_e'), open_a_o: layerPath('Mouth_open_a_o') } });
  out.set('character_puppet_pack.json', normalized);
  out.set('psd_layer_snapshots.json', json({ schema_version: '1.0', cut_id: CUT, canvas_size: size,
    psd: psdName, psd_sha256: sha(psd), source_puppet_pack_sha256: sha(input.packBytes),
    source_cel_style_profile_sha256: sha(input.profileBytes), normalized_puppet_pack_sha256: sha(normalized),
    layers: snapshots, contour_guide: { png: guideName, png_sha256: sha(guide), ...profile } }));
  return out;
}
