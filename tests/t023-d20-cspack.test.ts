import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildPresetWorkspaceAst, type ScratchWorkspaceAst } from '../src/shared/index.js';
import { importCsrecipeJson } from '../src/compiler/csrecipe-codec.js';
import { encodeCspackRecipes, sealCspackEditorRecipe } from '../src/host/cspack-encoder.js';

const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const fixture = (index: number) => buildPresetWorkspaceAst(
  index % 2 ? 'delicate_brush_anime_wallpaper' : 'break_dimension_cinema_lighting',
  { workspaceId: 'sample_' + index, gateMode: 'auto_run', seed: 10 + index, subjectPrompt: '蓝色纸船' },
);

// Independent table-based check; no ZIP loader, file writes, or extraction.
const lookup = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let b = 0; b < 8; b++) i = i % 2 ? 0xedb88320 ^ (i >>> 1) : i >>> 1;
  return i;
});
function checksum(data: Buffer) {
  let n = 0xffffffff;
  for (const byte of data) n = lookup[(byte ^ n) & 255]! ^ (n >>> 8);
  return (n ^ 0xffffffff) >>> 0;
}

// Inspect only the exact fixed layout emitted in this test, not arbitrary archives.
function witness(buf: Buffer, sources: readonly ScratchWorkspaceAst[]) {
  const u16 = (i: number) => buf.readUInt16LE(i);
  const u32 = (i: number) => buf.readUInt32LE(i);
  const end = buf.length - 22, count = sources.length + 1;
  expect([u32(end), u32(end + 4), u16(end + 8), u16(end + 10), u16(end + 20)])
    .toEqual([0x06054b50, 0, count, count, 0]);
  const directory = u32(end + 16);
  expect(directory + u32(end + 12)).toBe(end);
  let local = 0, central = directory;
  const members: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    const name = i === 0 ? 'manifest.json' : 'recipes/' + String(i).padStart(2, '0') + '.csrecipe';
    const n = name.length;
    const size = u32(local + 22);
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThanOrEqual(512 * 1024);
    expect([u32(local), u16(local + 4), u16(local + 6), u16(local + 8), u16(local + 10),
      u16(local + 12), u32(local + 18), u16(local + 26), u16(local + 28)])
      .toEqual([0x04034b50, 20, 0, 0, 0, 33, size, n, 0]);
    expect([u32(central), u16(central + 4), u32(central + 32), u16(central + 36),
      u32(central + 38), u32(central + 42)]).toEqual([0x02014b50, 20, 0, 0, 0, local]);
    expect(buf.subarray(central + 6, central + 32).equals(buf.subarray(local + 4, local + 30))).toBe(true);
    expect(buf.subarray(local + 30, local + 30 + n).equals(Buffer.from(name))).toBe(true);
    expect(buf.subarray(central + 46, central + 46 + n).equals(Buffer.from(name))).toBe(true);
    const data = buf.subarray(local + 30 + n, local + 30 + n + size);
    expect(data.length).toBe(size);
    expect(checksum(data)).toBe(u32(local + 14));
    members.push(data);
    central += 46 + n;
    local += 30 + n + size;
  }
  expect([local, central]).toEqual([directory, end]);
  const manifest = JSON.parse(members[0]!.toString());
  const rows = sources.map((source, index) => {
    const data = members[index + 1]!;
    const json = data.toString('utf8');
    const recipe = JSON.parse(json);
    expect(recipe).not.toHaveProperty('thumbnailDataUrl');
    expect(recipe.macros).toEqual([]);
    expect(recipe.workspace.gateMode).toEqual('review_first');
    expect(recipe.workspace.blocks[source.rootHatId].params.gateMode).toEqual('review_first');
    const parsed = importCsrecipeJson(json);
    expect(parsed.workspace).toEqual(recipe.workspace);
    expect(parsed.workspace.workspaceId).toBe(source.workspaceId);
    expect(parsed.workspace.title).toBe(source.title);
    expect(parsed.workspace.blocks.prompt_pos_1!.params.text).toContain('蓝色纸船');
    return { name: 'recipes/0' + (index + 1) + '.csrecipe', bytes: data.length,
      sourceSha256: hash(JSON.stringify(source)), sha256: hash(data), crc32: checksum(data) };
  });
  expect(manifest).toEqual({ format: 'comfy-scratch-pack', schemaVersion: 1, recipes: rows });
}

describe('D20 sealed editor recipe ZIP STORE proof', () => {
  it('retains only review-first recipe bytes, hashes and fixed non-executable metadata', () => {
    expect(checksum(Buffer.from('123456789'))).toBe(0xcbf43926);
    const sources = [fixture(0), fixture(1)];
    const result = encodeCspackRecipes(sources.map(sealCspackEditorRecipe));
    expect(result.sha256).toBe(hash(result.bytes));
    witness(result.bytes, sources);
    expect(sources.map(s => s.gateMode)).toEqual(['auto_run', 'auto_run']);
  });

  it('keeps a sealed snapshot independent of later source and caller-buffer edits', () => {
    const graph = { ...fixture(1), title: '小纸船' };
    const before = { ...graph };
    const seal = sealCspackEditorRecipe(graph);
    expect(Object.isFrozen(seal)).toBe(true);
    expect(Reflect.ownKeys(seal)).toEqual([]);
    graph.title = '已改名';
    const a = encodeCspackRecipes([seal]);
    witness(a.bytes, [before]);
    const b = encodeCspackRecipes([seal]);
    expect(a.bytes.equals(b.bytes)).toBe(true);
    a.bytes.fill(0);
    const c = encodeCspackRecipes([seal]);
    expect(c.bytes.equals(b.bytes)).toBe(true);
    expect(c.sha256).toBe(b.sha256);
  });

  it('admits eight distinct editor seals but not empty, duplicate, unissued or extra members', () => {
    const sources = Array.from({ length: 8 }, (_, i) => fixture(i));
    const seals = sources.map(sealCspackEditorRecipe);
    witness(encodeCspackRecipes(seals).bytes, sources);
    const first = seals[0]!;
    expect(() => encodeCspackRecipes([])).toThrow();
    expect(() => encodeCspackRecipes([first, first])).toThrow();
    expect(() => encodeCspackRecipes([{ ...first }])).toThrow();
    expect(() => encodeCspackRecipes([...seals, sealCspackEditorRecipe(fixture(8))])).toThrow();
  });

  it('bounds each exported recipe and the full archive by UTF-8 bytes', () => {
    const large = (i: number, size: number) => sealCspackEditorRecipe({ ...fixture(i), title: '舟'.repeat(size) });
    expect(() => large(0, 90000)).toThrow();
    const seals = Array.from({ length: 8 }, (_, i) => large(i, 45000));
    expect(encodeCspackRecipes(seals.slice(0, 7)).bytes.length).toBeLessThan(2 * 1024 * 1024);
    expect(() => encodeCspackRecipes(seals)).toThrow();
  });

  it('refuses nonportable editor metadata and unsupported graph fields rather than packaging them', () => {
    const ws = fixture(0);
    const b = ws.blocks.output_1!;
    const extra = { ...ws, targetProjectDir: 'album' };
    expect(() => sealCspackEditorRecipe(extra)).toThrow();
    expect(() => sealCspackEditorRecipe({ ...ws, title: 'album/shot' })).toThrow();
    expect(() => sealCspackEditorRecipe({ ...ws, detachedRootIds: ['output_1'] })).toThrow();
    const next = { ...b, params: { ...b.params, imagePath: 'photo.png' } };
    expect(() => sealCspackEditorRecipe({ ...ws, blocks: { ...ws.blocks, output_1: next } })).toThrow();
    expect(() => sealCspackEditorRecipe({ ...ws, rootHatId: 'missing' })).toThrow();
  });
});
