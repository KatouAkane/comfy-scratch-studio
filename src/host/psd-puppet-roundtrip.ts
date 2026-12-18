/**
 * G20 offline PSD roundtrip. This module plans bytes; it never opens a path, modifies source data,
 * submits a recipe, or writes an active project. Its two manifests are disjoint, pinned contracts.
 */
import { createHash } from 'node:crypto';
import { findBunkoDualKeyframeMotion } from '../compiler/bunko-dual-keyframes.js';
import { importCsrecipeJson } from '../compiler/csrecipe-codec.js';
import { pngCrc32 } from './png-crc32.js';
import { decodePsdV1, type PsdLayer } from './psd-v1.js';
import { decodePngToRgba, encodeRgbaToPng, type DecodedRgbaImage } from './xy-grid-compositor.js';

type Mode = 'puppet' | 'k1k2';
type Obj = Record<string, unknown>;
type Rect = readonly [number, number, number, number];
type Size = readonly [number, number];
type RefBinding = { role: string; short: string; path: string; rect: Rect; write: (path: string) => void };

export const G20_MAX_PSD_BYTES = 64 * 1024 * 1024;
export const G20_MAX_PNG_BYTES = 8 * 1024 * 1024;
export const G20_MAX_PUPPET_JSON_BYTES = 16 * 1024;
export const G20_MAX_RECIPE_JSON_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_PIXELS = 1920 * 1080;
const EYES = [['open', 'eo'], ['half', 'eh'], ['closed', 'ec']] as const;
const MOUTHS = [['closed', 'mc'], ['half_a_e', 'me'], ['open_a_o', 'mo']] as const;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

function requireRoundtrip(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error('G20 PSD roundtrip: ' + label);
}

function object(value: unknown, fields?: readonly string[]): Obj {
  requireRoundtrip(value !== null && typeof value === 'object' && !Array.isArray(value), 'expected JSON object');
  const obj = value as Obj;
  if (fields) requireRoundtrip(Object.keys(obj).length === fields.length
    && fields.every(key => Object.hasOwn(obj, key)), 'unexpected manifest fields');
  return obj;
}

function jsonInput(bytes: Uint8Array, max: number): { obj: Obj; text: string } {
  requireRoundtrip(bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= max, 'manifest byte budget');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const obj = object(JSON.parse(text) as unknown);
  // Match downstream duplicate-key rejection, including escaped equivalent property names.
  const scopes: (Set<string> | null)[] = [];
  const tokens = text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]/gs);
  let cursor = tokens.next();
  while (!cursor.done) {
    const token = cursor.value[0]!;
    cursor = tokens.next();
    if (token === '{') scopes.push(new Set<string>());
    else if (token === '[') scopes.push(null);
    else if (token === '}' || token === ']') scopes.pop();
    else if (token.startsWith('"') && !cursor.done && cursor.value[0] === ':') {
      const scope = scopes.at(-1), key = JSON.parse(token) as string;
      requireRoundtrip(scope && !scope.has(key), 'duplicate manifest key');
      scope.add(key);
    }
  }
  return { obj, text };
}

function vector(value: unknown, size: 2): Size;
function vector(value: unknown, size: 4): Rect;
function vector(value: unknown, size: 2 | 4): Size | Rect {
  requireRoundtrip(Array.isArray(value) && value.length === size && value.every(Number.isSafeInteger), 'invalid coordinates');
  return [...value] as [number, number] | [number, number, number, number];
}

function boundedRect(value: unknown, [w, h]: Size): Rect {
  const box = vector(value, 4), [x0, y0, x1, y1] = box;
  requireRoundtrip(0 <= x0 && x0 < x1 && x1 <= w && 0 <= y0 && y0 < y1 && y1 <= h, 'ROI outside canvas');
  return box;
}

function puppetRef(value: unknown): string {
  requireRoundtrip(typeof value === 'string' && value.length <= 230 && value.endsWith('.png'), 'invalid PNG reference');
  const parts = value.split('/');
  requireRoundtrip(parts.length <= 8 && parts.every(part => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(part)
    && !part.endsWith('.') && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)), 'nonportable PNG reference');
  return value;
}

function puppetBinding(bytes: Uint8Array) {
  const { obj } = jsonInput(bytes, G20_MAX_PUPPET_JSON_BYTES);
  object(obj, ['schema_version', 'character_id', 'canvas_size', 'height_cm', 'head_pivot_xy',
    'eye_roi', 'mouth_roi', 'body_base_rgba', 'eye_layers', 'mouth_layers']);
  requireRoundtrip(obj.schema_version === '1.0' && typeof obj.character_id === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(obj.character_id)
    && typeof obj.height_cm === 'number' && obj.height_cm >= 5 && obj.height_cm <= 400, 'invalid frozen B identity');
  const size = vector(obj.canvas_size, 2), [w, h] = size, [px, py] = vector(obj.head_pivot_xy, 2);
  requireRoundtrip(w >= 16 && h >= 16 && w <= 1920 && h <= 1920 && w * h <= MAX_PIXELS
    && px >= 0 && px < w && py >= 0 && py < h, 'invalid B canvas or pivot');
  const eye = boundedRect(obj.eye_roi, size), mouth = boundedRect(obj.mouth_roi, size);
  requireRoundtrip(!(Math.min(eye[2], mouth[2]) > Math.max(eye[0], mouth[0])
    && Math.min(eye[3], mouth[3]) > Math.max(eye[1], mouth[1])), 'overlapping B ROI');
  const eyes = object(obj.eye_layers, EYES.map(([state]) => state)), mouths = object(obj.mouth_layers, MOUTHS.map(([state]) => state));
  const refs: RefBinding[] = [{
    role: 'Char_Body_RGBA', short: 'b', path: puppetRef(obj.body_base_rgba), rect: [0, 0, w, h],
    write(path) { obj.body_base_rgba = path; },
  }];
  for (const [state, short] of EYES) {
    refs.push({ role: 'Eye_' + state, short, path: puppetRef(eyes[state]), rect: eye, write(path) { eyes[state] = path; } });
  }
  for (const [state, short] of MOUTHS) {
    refs.push({ role: 'Mouth_' + state, short, path: puppetRef(mouths[state]), rect: mouth, write(path) { mouths[state] = path; } });
  }
  requireRoundtrip(new Set(refs.map(r => r.path.toLowerCase())).size === refs.length, 'B role path collision');
  return { obj, size, refs, guides: [] as string[] };
}

function keyframeRef(value: unknown): string {
  // The G15 contract permits ASCII mixed-case filenames, including the PNG extension.
  requireRoundtrip(typeof value === 'string' && /\.png$/i.test(value), 'invalid Bunko keyframe PNG reference');
  return value;
}

function keyframeBinding(bytes: Uint8Array) {
  const { obj, text } = jsonInput(bytes, G20_MAX_RECIPE_JSON_BYTES);
  const validated = importCsrecipeJson(text);
  const motion = findBunkoDualKeyframeMotion(validated.workspace);
  requireRoundtrip(motion, 'expected approved-shape Bunko review_first keyframe recipe');
  const p = motion.params;
  requireRoundtrip(typeof p.width === 'number' && typeof p.height === 'number', 'invalid keyframe geometry');
  const size: Size = [p.width, p.height], rect: Rect = [0, 0, p.width, p.height];
  const raw = object(object(object(object(obj.workspace).blocks)[motion.id]).params);
  const refs: RefBinding[] = [];
  for (const [role, short, field] of [['K1_Original_RGBA', 'k1', 'sourceImagePath'],
    ['K2_Original_RGBA', 'k2', 'endImagePath']] as const) {
    refs.push({ role, short, path: keyframeRef(p[field]), rect, write(path) { raw[field] = path; } });
  }
  const guides: string[] = [];
  for (const name of ['stageDepthGuidePath', 'stageLineartGuidePath'] as const) {
    if (p[name] !== undefined) guides.push(keyframeRef(p[name]));
  }
  return { obj, size, refs, guides };
}

function binding(mode: Mode, bytes: Uint8Array) {
  if (mode === 'puppet') return puppetBinding(bytes);
  requireRoundtrip(mode === 'k1k2', 'unknown import mode');
  return keyframeBinding(bytes);
}

/** Metadata-only extraction for a trusted local caller to read exact bound references. */
export function getPsdRoundtripRefs(mode: Mode, sourceDocument: Uint8Array) {
  const { refs, guides } = binding(mode, sourceDocument);
  return { artwork: refs.map(({ path }) => path), guides };
}

function pngRaster(bytes: Uint8Array, shapes: readonly Size[], puppet: boolean): DecodedRgbaImage {
  requireRoundtrip(bytes instanceof Uint8Array && bytes.byteLength >= 45 && bytes.byteLength <= G20_MAX_PNG_BYTES, 'asset PNG byte budget');
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  requireRoundtrip(png.subarray(0, 8).equals(PNG_SIGNATURE) && png.readUInt32BE(8) === 13
    && png.toString('ascii', 12, 16) === 'IHDR'
    && shapes.some(([w, h]) => png.readUInt32BE(16) === w && png.readUInt32BE(20) === h)
    && png[24] === 8 && (png[25] === 6 || (!puppet && png[25] === 2))
    && png[26] === 0 && png[27] === 0 && png[28] === 0, 'invalid straight PNG geometry or mode');
  let at = 8, chunks = 0, seenData = false, srgb = false, gamma = false;
  for (; at + 12 <= png.length;) {
    const end = at + 12 + png.readUInt32BE(at), kind = png.toString('latin1', at + 4, at + 8);
    requireRoundtrip(++chunks <= 4096 && end <= png.length && /^[A-Za-z]{4}$/.test(kind)
      && pngCrc32(png.subarray(at + 4, end - 4)) === png.readUInt32BE(end - 4), 'invalid PNG chunk');
    requireRoundtrip(!(kind === 'IHDR' && at !== 8) && !['acTL', 'fcTL', 'fdAT', 'iCCP'].includes(kind),
      'ambiguous PNG animation or ICC profile');
    if (kind === 'IDAT') seenData = true;
    if (kind === 'sRGB') srgb = true;
    if (kind === 'gAMA') gamma = true;
    if (kind === 'IEND') {
      if (end === png.length && end === at + 12 && seenData && (!gamma || srgb)) return decodePngToRgba(png);
      break;
    }
    at = end;
  }
  throw new Error('G20 PSD roundtrip: incomplete PNG or ambiguous gamma');
}

function extent([x0, y0, x1, y1]: Rect): Size { return [x1 - x0, y1 - y0]; }

function project(
  image: DecodedRgbaImage, left: number, top: number, [x0, y0, x1, y1]: Rect, puppet: boolean, source = false,
): Uint8Array {
  const width = x1 - x0, pixels = new Uint8Array(width * (y1 - y0) * 4);
  for (let y = 0, at = 0; y < image.height; ++y) for (let x = 0; x < image.width; ++x, at += 4) {
    const nx = x + left, ny = y + top, alpha = image.rgba[at + 3]!;
    if (nx < x0 || ny < y0 || nx >= x1 || ny >= y1) {
      requireRoundtrip(alpha <= (puppet ? 2 : 0), 'visible art outside its assigned fold or canvas');
      continue;
    }
    const dest = ((ny - y0) * width + nx - x0) * 4;
    if (!puppet || alpha > 2) {
      pixels[dest] = image.rgba[at]!;
      pixels[dest + 1] = image.rgba[at + 1]!;
      pixels[dest + 2] = image.rgba[at + 2]!;
    } else if (source) {
      requireRoundtrip(!(image.rgba[at] || image.rgba[at + 1] || image.rgba[at + 2]), 'B source has nonzero transparent RGB');
    }
    pixels[dest + 3] = alpha;
  }
  return pixels;
}

function existingRaster(bytes: Uint8Array, size: Size, rect: Rect, puppet: boolean): Uint8Array {
  const dimensions = extent(rect);
  const png = pngRaster(bytes, [dimensions, size], puppet);
  const cropped = png.width === dimensions[0] && png.height === dimensions[1];
  return project(png, cropped ? rect[0] : 0, cropped ? rect[1] : 0, rect, puppet, true);
}

function layersByName(layers: readonly PsdLayer[]) {
  const map = new Map<string, PsdLayer>(), names = new Set<string>();
  for (const layer of layers) {
    const lower = layer.name.toLowerCase();
    requireRoundtrip(!names.has(lower), 'ambiguous PSD layer names');
    map.set(layer.name, layer);
    names.add(lower);
  }
  return map;
}

function fileBytes(v: Uint8Array): string { return createHash('sha256').update(v).digest('hex'); }
function same(a: Uint8Array, b: Uint8Array): boolean { return Buffer.compare(a, b) === 0; }
function alphaBlank(v: Uint8Array, puppet: boolean): boolean {
  return !v.some((n, i) => i % 4 === 3 && n > (puppet ? 2 : 0));
}
function readLayer(layer: PsdLayer, rect: Rect, puppet: boolean): Uint8Array {
  requireRoundtrip(layer.blendMode === 'norm' && layer.opacity === 255, 'bound PSD layer has unsupported blend or opacity');
  return project(layer, layer.left, layer.top, rect, puppet);
}

export interface PsdRoundtripInput {
  readonly mode: Mode;
  readonly sourceDocument: Uint8Array;
  readonly baselinePsd: Uint8Array;
  readonly editedPsd: Uint8Array;
  readonly sourceArtwork: ReadonlyMap<string, Uint8Array>;
}

export function importPsdToPuppetPack(input: PsdRoundtripInput) {
  const spec = binding(input.mode, input.sourceDocument), puppet = input.mode === 'puppet', [width, height] = spec.size;
  requireRoundtrip(input.sourceArtwork.size === spec.refs.length && spec.refs.every(ref => input.sourceArtwork.has(ref.path)),
    'expected exactly the bound source artwork snapshots');
  const before = input.baselinePsd, after = input.editedPsd;
  requireRoundtrip(before instanceof Uint8Array && after instanceof Uint8Array && before.byteLength <= G20_MAX_PSD_BYTES
    && after.byteLength <= G20_MAX_PSD_BYTES
    && before.byteLength + after.byteLength + [...input.sourceArtwork.values()].reduce((n, v) => n + v.byteLength, 0) <= MAX_TOTAL_BYTES,
  'PSD input aggregate byte budget');
  const original = decodePsdV1(before), edited = decodePsdV1(after);
  requireRoundtrip(original.width === width && edited.width === width && original.height === height && edited.height === height,
    'PSD canvas differs from approved project');
  const prior = layersByName(original.layers), updated = layersByName(edited.layers);
  const expectedRoles = new Set(spec.refs.map(r => r.role));
  const roleKeys = new Set([...expectedRoles].map(role => role.toLowerCase()));
  for (const name of [...prior.keys(), ...updated.keys()]) {
    requireRoundtrip(!roleKeys.has(name.toLowerCase()) || expectedRoles.has(name), 'bound PSD layer case mismatch');
  }
  const ignoredLayers = [...new Set([...prior.keys(), ...updated.keys()].filter(name => !expectedRoles.has(name)))].sort();
  const visibilityChanges: string[] = [];
  const newPngs = new Map<string, Buffer>();
  const changes: { role: string; from: string; to: string; rgba_sha256: string; png_sha256: string }[] = [];
  for (const ref of spec.refs) {
    const asset = existingRaster(input.sourceArtwork.get(ref.path)!, spec.size, ref.rect, puppet);
    const a = prior.get(ref.role), b = updated.get(ref.role);
    if (a) {
      requireRoundtrip(same(asset, readLayer(a, ref.rect, puppet)), 'baseline PSD and source asset differ for ' + ref.role);
      requireRoundtrip(b, 'edited PSD removed bound layer ' + ref.role);
    } else requireRoundtrip(alphaBlank(asset, puppet), 'absent original PSD role is not a blank bound placeholder');
    if (!b) continue;
    if (a && a.visible !== b.visible) visibilityChanges.push(ref.role);
    const pixels = readLayer(b, ref.rect, puppet);
    if (same(asset, pixels)) continue;
    const [w, h] = extent(ref.rect);
    const png = encodeRgbaToPng(w, h, pixels, { alpha: true, softwareTag: '' });
    requireRoundtrip(same(pngRaster(png, [[w, h]], puppet).rgba, pixels), 're-emitted PNG changed RGBA');
    const pngHash = fileBytes(png), leaf = 'g20_' + ref.short + '_' + pngHash + '.png';
    const to = puppet ? 'layers/' + leaf : leaf;
    requireRoundtrip(!newPngs.has(to) && !input.sourceArtwork.has(to), 'new role path would collide with an original');
    ref.write(to);
    newPngs.set(to, png);
    changes.push({ role: ref.role, from: ref.path, to, rgba_sha256: fileBytes(pixels), png_sha256: pngHash });
  }
  const document = changes.length ? Buffer.from(JSON.stringify(spec.obj, null, 2) + '\n', 'utf8') : Buffer.from(input.sourceDocument);
  // Re-run the same parser and compiler gates on the new frozen B or reviewed recipe; never publish code first.
  binding(input.mode, document);
  return { document, newPngs, changes, ignoredLayers, visibilityChanges };
}
