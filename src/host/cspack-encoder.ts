import { createHash } from 'node:crypto';
import { isProxy } from 'node:util/types';
import { exportCsrecipeJson } from '../compiler/csrecipe-codec.js';
import { findBunkoDualKeyframeMotion } from '../compiler/bunko-dual-keyframes.js';
import { BLOCK_CATALOG, QUICK_STYLE_PRESETS, type ScratchWorkspaceAst } from '../shared/index.js';

// In-memory encoder only. Inputs are editor graphs, never file names, archive
// entries, raw recipe JSON, media, or installation instructions. The one tagged
// Bunko motion block only carries validated PNG basenames for later review.
const MEMBER = 512 * 1024, TOTAL = 2 * 1024 * 1024;
declare const brand: unique symbol;
export type CspackRecipeSeal = { readonly [brand]: true };
const issued = new WeakMap<CspackRecipeSeal, { data: Buffer; sourceSha256: string }>();
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
function requireThat(ok: unknown): asserts ok {
  if (!ok) throw Error('仅支持有界的可移植编辑器配方');
}

const kinds = new Set([
  'hat_workflow_entry', 'model_krea2_loader', 'model_illustrious_loader', 'model_flux_loader',
  'lora_stack_item', 'prompt_positive', 'prompt_negative', 'latent_canvas_size',
  'sampler_single_pass', 'vae_unified_codec', 'image_pixel_upscale', 'image_output_stage',
]);

// Refuse non-data graphs before calling the codec. This first subset excludes
// custom/macro payloads, external images and all non-catalogue parameter keys.
function plain(root: unknown) {
  let count = 0, size = 0;
  const seen = new WeakSet<object>();
  function visit(value: unknown, depth: number) {
    requireThat(depth <= 8 && ++count <= 4096);
    if (typeof value === 'string') {
      requireThat(value.length <= 96 * 1024 && (size += Buffer.byteLength(value)) <= MEMBER);
      requireThat(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
        !/[\\/\x00-\x1f\x7f:]/.test(value));
      return;
    }
    if (typeof value === 'boolean' || Number.isFinite(value) || value === undefined) return;
    requireThat(typeof value === 'object' && value !== null && !isProxy(value) && !seen.has(value));
    seen.add(value);
    const array = Array.isArray(value);
    requireThat(Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype));
    const keys = Reflect.ownKeys(value);
    requireThat(keys.length <= 513 && (!array || value.length + 1 === keys.length));
    for (const key of keys) {
      if (array && key === 'length') continue;
      requireThat(typeof key === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(key) &&
        !Object.hasOwn(Object.prototype, key) && key !== 'prototype' && key !== 'toJSON');
      if (array) requireThat(String(Number(key)) === key && Number.isInteger(+key) && +key >= 0 && +key < value.length);
      const d = Object.getOwnPropertyDescriptor(value, key);
      requireThat(d?.enumerable && 'value' in d);
      visit(d.value, depth + 1);
    }
    seen.delete(value);
  }
  visit(root, 0);
}

function portable(ws: ScratchWorkspaceAst) {
  requireThat(Object.keys(ws).every(k => [
    'schemaVersion', 'workspaceId', 'title', 'gateMode', 'rootHatId', 'blocks', 'detachedRootIds', 'updatedAt',
  ].includes(k)) && Object.keys(ws.blocks).length <= 64 && ws.detachedRootIds.length === 0);
  requireThat(ws.gateMode === 'review_first' || ws.gateMode === 'auto_run');
  requireThat(ws.blocks[ws.rootHatId]?.kind === 'hat_workflow_entry');
  const active = new Set<string>();
  let id: string | undefined = ws.rootHatId;
  while (id !== undefined) {
    requireThat(Object.hasOwn(ws.blocks, id) && !active.has(id));
    active.add(id);
    id = ws.blocks[id]!.nextId;
  }
  requireThat(active.size === Object.keys(ws.blocks).length);
  const keyframes = findBunkoDualKeyframeMotion(ws);
  for (const b of Object.values(ws.blocks)) {
    requireThat(!b.disabled && (kinds.has(b.kind) || b === keyframes) && (b.kind !== 'hat_workflow_entry' || b.id === ws.rootHatId));
    requireThat(Object.keys(b).every(k => [
      'id', 'kind', 'category', 'arch', 'collapsed', 'disabled', 'params', 'inputs', 'nextId',
    ].includes(k)));
    const defaults = BLOCK_CATALOG[b.kind].defaultParams;
    // Bunko motion has an exact parameter whitelist and fixed Wan weights.
    for (const [k, value] of b === keyframes ? [] : Object.entries(b.params)) {
      if (b.kind === 'hat_workflow_entry' && k === 'presetId') {
        requireThat(typeof value === 'string' && Object.prototype.hasOwnProperty.call(QUICK_STYLE_PRESETS, value));
        continue;
      }
      requireThat(Object.hasOwn(defaults, k) && typeof value === typeof defaults[k]);
      if (/Name[12]?$/.test(k) && k !== 'samplerName') {
        requireThat(value === defaults[k] || (k === 'upscaleModelName' && value === '4x-AnimeSharp.safetensors'));
      }
      if (k === 'filenamePrefix') requireThat(typeof value === 'string' && /^[\w-]{1,96}$/.test(value));
    }
    for (const [port, target] of Object.entries(b.inputs)) {
      requireThat(BLOCK_CATALOG[b.kind].ports.some(p => p.direction === 'input' && p.portId === port) &&
        (target === undefined || Object.hasOwn(ws.blocks, target)));
    }
  }
}

export function sealCspackEditorRecipe(ast: ScratchWorkspaceAst): CspackRecipeSeal {
  plain(ast);
  portable(ast);
  // The source digest covers the pre-projection editor JSON in its original key order.
  const source = Buffer.from(JSON.stringify(ast));
  requireThat(source.length <= MEMBER);
  // The existing codec validates the source AND its review-first projection.
  // A fresh export has a UUID and timestamp. Only repeated encoding of the
  // same ordered seals promises byte stability, not a new export of an AST.
  const data = Buffer.from(exportCsrecipeJson(ast));
  requireThat(data.length <= MEMBER);
  const r = JSON.parse(data.toString('utf8'));
  requireThat(!Object.hasOwn(r, 'thumbnailDataUrl') && r.macros.length === 0 &&
    r.workspace.gateMode === 'review_first' &&
    r.workspace.blocks[r.workspace.rootHatId].params.gateMode === 'review_first');
  // Only the compiler's own summary has display separators, never editor text.
  r.metadata.summaryZh = r.metadata.summaryZh.replaceAll(' / ', ' · ').replace('VAE 512/64', 'VAE 512·64');
  plain(r);
  portable(r.workspace);
  const token = Object.freeze({}) as CspackRecipeSeal;
  issued.set(token, { data, sourceSha256: sha(source) });
  return token;
}

function crc32(data: Buffer) {
  let n = 0xffffffff;
  for (const byte of data) {
    n ^= byte;
    for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  }
  return ~n >>> 0;
}

export function encodeCspackRecipes(seals: readonly CspackRecipeSeal[]) {
  requireThat(!isProxy(seals) && Array.isArray(seals) && seals.length >= 1 && seals.length <= 8 &&
    Object.getPrototypeOf(seals) === Array.prototype && Reflect.ownKeys(seals).length === seals.length + 1);
  const seen = new Set<CspackRecipeSeal>();
  const files: { name: string; data: Buffer; crc32: number }[] = [];
  const recipes = [];
  let total = 0;
  for (let i = 0; i < seals.length; i++) {
    const token = Object.getOwnPropertyDescriptor(seals, i)?.value as CspackRecipeSeal;
    const entry = issued.get(token);
    requireThat(entry && !seen.has(token) && (total += entry.data.length) <= TOTAL);
    seen.add(token);
    const name = 'recipes/0' + (i + 1) + '.csrecipe';
    const { data, sourceSha256 } = entry;
    const crc = crc32(data);
    recipes.push({ name, bytes: data.length, sourceSha256, sha256: sha(data), crc32: crc });
    files.push({ name, data, crc32: crc });
  }
  const manifest = Buffer.from(JSON.stringify({ format: 'comfy-scratch-pack', schemaVersion: 1, recipes }));
  files.unshift({ name: 'manifest.json', data: manifest, crc32: crc32(manifest) });

  // Classic single-disk ZIP STORE, ASCII names, 1980-01-01, no permissions,
  // extra fields, data descriptors or comments. All offsets fit the cap.
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0, directorySize = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'ascii'), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(33, 12);
    h.writeUInt32LE(file.crc32, 14);
    h.writeUInt32LE(file.data.length, 18);
    h.writeUInt32LE(file.data.length, 22);
    h.writeUInt16LE(name.length, 26);
    c.writeUInt32LE(0x02014b50);
    c.writeUInt16LE(20, 4);
    h.copy(c, 6, 4);
    c.writeUInt32LE(offset, 42);
    local.push(h, name, file.data);
    central.push(c, name);
    offset += h.length + name.length + file.data.length;
    directorySize += c.length + name.length;
  }
  const end = Buffer.alloc(22);
  requireThat(offset + directorySize + end.length <= TOTAL);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  const bytes = Buffer.concat([...local, ...central, end]);
  return { bytes, sha256: sha(bytes) };
}
