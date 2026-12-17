import { createPresetTools } from '../src/host/tools/presets.js';
import { expect, it } from 'vitest';
import { buildPresetWorkspaceAst } from '../src/shared/index.js';
import { encodeCspackRecipes, sealCspackEditorRecipe } from '../src/host/cspack-encoder.js';
import { exportCsrecipeJson } from '../src/compiler/csrecipe-codec.js';
import { checkCspackV1Envelope, decodeCspackRecipes } from '../src/host/cspack-decoder.js';

const fixture = (index: number) => buildPresetWorkspaceAst(
  index % 2 === 0 ? 'break_dimension_cinema_lighting' : 'delicate_brush_anime_wallpaper',
  { workspaceId: 'sample_' + index, gateMode: 'auto_run', seed: 10 + index, subjectPrompt: '蓝色纸船' },
);

it.each([1, 8])('reads %i sealed recipes in exporter order without applying them', (count) => {
  const sources = Array.from({ length: count }, (_, index) => fixture(index));
  const original = JSON.stringify(sources);
  const encoded = encodeCspackRecipes(sources.map(sealCspackEditorRecipe));
  const result = decodeCspackRecipes(encoded.bytes);
  expect(result.sha256).toBe(encoded.sha256);
  expect(result.recipes.map(({ workspace }) => workspace.workspaceId)).toEqual(sources.map(w => w.workspaceId));
  for (const { workspace, macros } of result.recipes) {
    expect(workspace.gateMode).toBe('review_first');
    expect(workspace.blocks[workspace.rootHatId]!.params.gateMode).toBe('review_first');
    expect(macros).toEqual([]);
  }
  expect(JSON.stringify(sources)).toBe(original);
  expect(sources.every(w => w.gateMode === 'auto_run')).toBe(true);
});

it('rejects a truncated, accidentally changed, or oversized local copy', () => {
  const { bytes } = encodeCspackRecipes([sealCspackEditorRecipe(fixture(0))]);
  const damaged = Buffer.from(bytes);
  damaged[45] = damaged[45]! ^ 1;
  expect(() => decodeCspackRecipes(bytes.subarray(0, -1))).toThrow();
  expect(() => decodeCspackRecipes(damaged)).toThrow();
  expect(() => decodeCspackRecipes(Buffer.alloc(2 * 1024 * 1024 + 1))).toThrow();
  expect(decodeCspackRecipes(bytes).recipes).toHaveLength(1);
});

it('reports only a verified pack summary through the existing preset tool', async () => {
  const controller = new Proxy({}, { get() { throw new Error('Preview must not read or mutate host state'); } });
  const { presetManageTool: tool } = createPresetTools(controller as Parameters<typeof createPresetTools>[0]);
  const exec = { signal: new AbortController().signal };
  const pack = encodeCspackRecipes([sealCspackEditorRecipe(fixture(0))]);
  const input = { action: 'import_cspack', cspackBase64: pack.bytes.toString('base64') };
  const result = await tool.execute(input, exec);
  expect(result).toMatchObject({ ok: true, submittedToQueue: false,
    cspackReview: { count: 1, sha256: pack.sha256, gateMode: 'review_first' } });
  expect(tool.output.presentationMeta?.(input, result)).toMatchObject({ ok: true, applied: false });
  expect(JSON.stringify(result)).not.toContain('sample_0');
  expect(await tool.execute({ ...input, tier: 'safe_720p' }, exec)).toMatchObject({ ok: false });
  expect(await tool.execute({ ...input, cspackBase64: ' ' + input.cspackBase64 }, exec)).toMatchObject({ ok: false });
});

it('checks the raw sealed envelope before normalizing a workspace into review mode', () => {
  const original = exportCsrecipeJson(fixture(0));
  const recipe = JSON.parse(original);
  expect(() => checkCspackV1Envelope(recipe)).not.toThrow();
  expect(JSON.stringify(recipe)).toBe(original);
  for (const target of [recipe, recipe.metadata, recipe.dependencies]) {
    target.annotation = 'synthetic';
    expect(() => checkCspackV1Envelope(recipe)).toThrow();
    delete target.annotation;
  }
  // Older genuine v1 exports remain supported; this is not a version upgrade.
  recipe.metadata.pluginVersion = '0.3.2';
  expect(() => checkCspackV1Envelope(recipe)).not.toThrow();
  recipe.metadata.titleZh = '另一个标题';
  expect(() => checkCspackV1Envelope(recipe)).toThrow();
  recipe.metadata.titleZh = recipe.workspace.title;
  recipe.workspace.blocks[recipe.workspace.rootHatId].params.gateMode = 'auto_run';
  expect(() => checkCspackV1Envelope(recipe)).toThrow();
  expect(() => checkCspackV1Envelope({ ...JSON.parse(original), thumbnailDataUrl: '' })).toThrow();
});
