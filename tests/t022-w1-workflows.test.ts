import { readFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  buildPresetWorkspaceAst, exportAnnotatedLiteGraphJson,
  extractComfyMetadataFromPng, inspectAndSanitizeWildWorkflow,
} from '../src/compiler/index.js';
import { injectSanitizedScratchAstIntoPng } from '../src/compiler/png-ast-codec.js';
import { composeXyGridPosterPng, decodePngToRgba } from '../src/host/xy-grid-compositor.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';
import type { ScratchWorkspaceAst } from '../src/shared/index.js';

const png = encodeDeterministicPng({ arch: 'krea2', width: 32, height: 32, seed: 1, step: 12, totalSteps: 12 });
const inflateZlibBytes = (bytes: Uint8Array, maxOutputLength: number) => inflateSync(bytes, { maxOutputLength });
const inspect = (bytes: Buffer) => inspectAndSanitizeWildWorkflow({ kind: 'bytes', bytes }, { inflateZlibBytes });
const workspace = buildPresetWorkspaceAst('break_dimension_cinema_lighting', { gateMode: 'auto_run' });

function chunks(bytes: Buffer, type: string): Buffer[] {
  const matches = [];
  for (let start = 8; start < bytes.length;) {
    const end = start + 12 + bytes.readUInt32BE(start);
    if (bytes.toString('ascii', start + 4, start + 8) === type) matches.push(bytes.subarray(start, end));
    start = end;
  }
  return matches;
}

describe('T022-W1 portable PNG', () => {
  it('round-trips the complete block graph without local paths, credentials or pixel changes', () => {
    const root = workspace.blocks[workspace.rootHatId]!;
    const draft = { ...root, id: 'draft', collapsed: true, kind: 'prompt_positive' as const,
      params: {
        tags: ['光影', 'high contrast'], imagePath: 'C:\\private\\source.png',
        maskPath: '/Users/private/mask.png', ckptName: '\\\\server\\private\\model.safetensors',
        maskFrozenPath: '/private/frozen', url: 'https://artist:secret@example.org/item',
      } };
    const original: ScratchWorkspaceAst = { ...workspace, blocks: { ...workspace.blocks, draft }, detachedRootIds: ['draft'] };
    const first = injectSanitizedScratchAstIntoPng(png, original);
    const second = injectSanitizedScratchAstIntoPng(first, original);
    expect(second).toEqual(first);
    expect(chunks(second, 'IDAT')).toEqual(chunks(png, 'IDAT'));
    expect(chunks(second, 'zTXt')).toHaveLength(2);
    const meta = extractComfyMetadataFromPng(second, { inflateZlibBytes });
    expect(meta.promptRaw).toBeTruthy();
    expect(meta.scratchAstRaw).not.toMatch(/private|server|secret|artist:|maskFrozenPath/);
    const report = inspect(second);
    expect(report.compileVerifiedOk).toBe(true);
    expect(report.sanitizedWorkspace.blocks).toEqual({
      ...original.blocks,
      [root.id]: { ...root, params: { ...root.params, gateMode: 'review_first' } },
      draft: { ...draft, params: { tags: draft.params.tags, imagePath: 'source.png', maskPath: 'mask.png',
        ckptName: 'model.safetensors', url: 'https://example.org/item' } },
    });
    expect(report.sanitizedWorkspace.detachedRootIds).toEqual(['draft']);
    expect(report.sanitizedWorkspace.gateMode).toBe('review_first');
    expect(original.blocks.draft?.params.imagePath).toContain('private');
    expect(() => injectSanitizedScratchAstIntoPng(png.subarray(1), original)).toThrow();
    expect(() => extractComfyMetadataFromPng(second, {
      inflateZlibBytes, maxTotalDecodedBytes: Buffer.byteLength(meta.promptRaw!) + 20,
    })).toThrow(/预算/);
    const duplicate = Buffer.concat([second.subarray(0, -12), chunks(second, 'zTXt').at(-1)!, second.subarray(-12)]);
    expect(() => inspect(duplicate)).toThrow(/重复键/);
  });

  it('checks tampered VAE, Krea CFG and LoRA even when an innocent native prompt exists', () => {
    const clean = injectSanitizedScratchAstIntoPng(png, workspace);
    const blocks = { ...workspace.blocks };
    for (const [id, block] of Object.entries(blocks)) {
      const params = { ...block.params };
      if (block.kind === 'vae_unified_codec') Object.assign(params, { tileSize: 256, overlap: 48 });
      if (block.kind === 'sampler_single_pass') Object.assign(params, { cfg: 4.5, cfgExpertUnlocked: true });
      if (block.kind === 'lora_stack_item') params.loraName = 'unsafe.ckpt';
      blocks[id] = { ...block, params };
    }
    const bad = { ...workspace, blocks };
    const report = inspect(injectSanitizedScratchAstIntoPng(clean, bad));
    expect(report.securityInterceptCount).toBeGreaterThanOrEqual(1);
    expect(report.redlineInterceptCount).toBeGreaterThanOrEqual(2);
    expect(report.extracted.strippedUnsafeWeights).toContain('unsafe.ckpt');
    expect(report.sanitizedWorkspace.gateMode).toBe('review_first');
    const restored = Object.values(report.sanitizedWorkspace.blocks);
    expect(restored.find(b => b.kind === 'vae_unified_codec')?.params).toMatchObject({ tileSize: 512, overlap: 64 });
    expect(restored.find(b => b.kind === 'sampler_single_pass')?.params.cfg).toBe(1);
    expect(JSON.stringify(restored)).not.toContain('.ckpt');
  });
});

it.each(['break_dimension_cinema_lighting', 'delicate_brush_anime_wallpaper'] as const)(
  'exports %s as a connected, annotated, non-overlapping LiteGraph', preset => {
    const graph = exportAnnotatedLiteGraphJson(buildPresetWorkspaceAst(preset));
    const notes = graph.nodes.filter(n => n.type === 'Note');
    expect(notes.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(notes)).toContain('512/64');
    expect(graph.groups.every(g => /[\u4e00-\u9fff]/.test(g.title))).toBe(true);
    expect(graph.last_link_id).toBe(graph.links.length);
    for (const [link, from, slot, to, input] of graph.links) {
      expect(graph.nodes.find(n => n.id === from)?.outputs[slot]?.links).toContain(link);
      expect(graph.nodes.find(n => n.id === to)?.inputs[input]?.link).toBe(link);
    }
    for (const a of graph.nodes) for (const b of graph.nodes) {
      if (a.id === b.id) continue;
      expect(a.pos[0] + a.size[0] <= b.pos[0] || b.pos[0] + b.size[0] <= a.pos[0] ||
        a.pos[1] + a.size[1] <= b.pos[1] || b.pos[1] + b.size[1] <= a.pos[1]).toBe(true);
    }
    expect(inspectAndSanitizeWildWorkflow({ kind: 'json_object', data: graph })).toMatchObject({
      sourceFormat: 'ui_litegraph_json', compileVerifiedOk: true, redlineInterceptCount: 0, securityInterceptCount: 0,
    });
  },
);

it('renders distinct Chinese ink in title, column and row bands, including rare glyph fallback', () => {
  function ink(label: string) {
    const { width, rgba } = decodePngToRgba(composeXyGridPosterPng({
      titleAscii: label, rows: 2, cols: 1, xHeaders: [label], yHeaders: [label, '夜景'], cells: [],
    }).pngBytes);
    const bands = ['', '', ''];
    for (let y = 0; y < 400; y++) for (let x = 0; x < width; x++) {
      const band = y < 46 ? 0 : y >= 62 && y < 96 && x >= 160 ? 1 : y > 108 && x < 148 ? 2 : -1;
      if (band >= 0 && rgba[(y * width + x) * 4]! > 220) bands[band] += x + ',' + y + ' ';
    }
    return bands;
  }
  const title = ink('光影');
  for (const [i, pixels] of title.entries()) {
    expect(pixels.length).toBeGreaterThan(100);
    for (const label of ['画风', '??', '龘龘']) expect(ink(label)[i]).not.toEqual(pixels);
  }
  expect(ink('龘')[0]!.length).toBeGreaterThan(50);
});

it('keeps system emoji out of both shared data sources', async () => {
  for (const file of ['model-packs', 'catalog']) {
    expect(await readFile('src/shared/' + file + '.ts', 'utf8')).not.toMatch(/\p{Extended_Pictographic}/u);
  }
});

it.each(['tEXt', 'iTXt'])('accepts an uncompressed %s recipe and replaces it once', type => {
  const data = Buffer.from('comfy_scratch_ast\0' + (type === 'iTXt' ? '\0\0\0\0' : '') + JSON.stringify(workspace));
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((~crc) >>> 0, chunk.length - 4);
  const source = Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
  const report = inspectAndSanitizeWildWorkflow({ kind: 'bytes', bytes: source });
  expect(report.sanitizedWorkspace.gateMode).toBe('review_first');
  expect(report.sanitizedWorkspace.workspaceId).toBe(workspace.workspaceId);
  expect(inspect(injectSanitizedScratchAstIntoPng(source, workspace)).compileVerifiedOk).toBe(true);
});
