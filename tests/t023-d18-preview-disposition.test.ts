import { readdir } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { buildPresetWorkspaceAst, compileWorkspaceAst } from '../src/compiler/index.js';
import { compileLiveSketchPreviewOnHost } from '../src/compiler/compile.js';
import type { ComfyPromptGraph } from '../src/shared/index.js';
import { Rx9070XtSimulator } from '../src/simulator/index.js';

const workspace = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', {
  gateMode: 'review_first',
  tier: 'safe_720p',
});
const isSink = (kind: string) => kind === 'SaveImage' || kind === 'PreviewImage';

it('D18 trusted preview compiles the same still graph before checks without a saved sink', () => {
  const saved = compileWorkspaceAst(workspace);
  const preview = compileLiveSketchPreviewOnHost(workspace);
  expect(saved.ok).toBe(true);
  expect(preview.ok).toBe(true);
  const regularNodes = Object.values(saved.comfyPrompt!);
  const previewNodes = Object.values(preview.comfyPrompt!);
  const save = regularNodes.filter(node => isSink(node.class_type));
  const temp = previewNodes.filter(node => isSink(node.class_type));
  expect(save).toHaveLength(1);
  expect(save[0]?.class_type).toBe('SaveImage');
  expect(temp).toEqual([{ class_type: 'PreviewImage', inputs: { images: save[0]?.inputs.images } }]);
  expect(previewNodes.filter(node => !isSink(node.class_type))).toEqual(regularNodes.filter(node => !isSink(node.class_type)));
  expect(preview.diagnostics).toEqual(saved.diagnostics);
  const invalid = { ...workspace, blocks: {} };
  expect(compileLiveSketchPreviewOnHost(invalid)).toMatchObject({ ok: false });
  expect(compileLiveSketchPreviewOnHost(invalid).comfyPrompt).toBeUndefined();
});

it('D18 simulator serves only the latest temporary PNG and creates no output or prompt history', async () => {
  const sim = new Rx9070XtSimulator({ stepIntervalMs: 1 });
  const compiled = compileLiveSketchPreviewOnHost(workspace);
  expect(compiled.ok).toBe(true);
  const prompt: ComfyPromptGraph = compiled.comfyPrompt!;
  type Image = { filename: string; subfolder: string; type: string };
  type History = { prompt: unknown[]; outputs: Record<string, { images?: Image[] }> };
  try {
    await sim.start();
    const get = (route: string) => fetch(sim.baseUrl + route);
    const run = async (id: string) => {
      const received = await fetch(sim.baseUrl + '/prompt', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt_id: id, prompt }),
      });
      expect(received.status).toBe(200);
      return vi.waitFor(async () => {
        const entry = ((await (await get('/history/' + id)).json()) as Record<string, History>)[id];
        expect(entry).toBeDefined();
        expect(entry!.prompt[2]).toEqual({});
        expect(entry!.prompt[3]).toEqual({});
        const images = Object.values(entry!.outputs).flatMap(output => output.images ?? []);
        expect(images).toHaveLength(1);
        expect(images[0]).toMatchObject({ subfolder: '', type: 'temp' });
        return images[0]!;
      });
    };
    const first = await run('synthetic-preview-a');
    const view = (image: Image, type = image.type) =>
      get('/view?' + new URLSearchParams({ filename: image.filename, subfolder: image.subfolder, type }));
    const initial = await view(first);
    expect(initial.status).toBe(200);
    expect(initial.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await initial.arrayBuffer()).includes(Buffer.from('tEXtprompt'))).toBe(false);
    expect((await view(first, 'output')).status).toBe(404);

    const latest = await run('synthetic-preview-b');
    expect(latest.filename).not.toBe(first.filename);
    expect((await view(latest)).status).toBe(200);
    expect((await view(first)).status).toBe(404);
    expect(await (await get('/history/synthetic-preview-a')).json()).toEqual({});
    expect(await (await get('/history')).json()).toEqual({});
    expect(await readdir(sim.outputDir)).toEqual([]);
  } finally {
    await sim.stop();
  }
});
