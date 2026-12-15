import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { insertBlockAfter } from '../src/client/store/workspace-ops.js';
import { compileWorkspaceAst } from '../src/compiler/compile.js';
import { exportCsrecipeJson, importCsrecipeJson } from '../src/compiler/csrecipe-codec.js';
import { validateComfyPromptGuardrails } from '../src/compiler/guardrails.js';
import { inspectAndSanitizeWildWorkflow } from '../src/compiler/workflow-inspector.js';
import { importCharacterCard } from '../src/host/ecosystem-bridge.js';
import { askMuseWish, releaseReply, requestLoopbackRelease } from '../src/host/loopback-federation.js';
import { alignBpmTimeline, parseBeatGridJson, timelineFiles } from '../src/shared/bpm-analyzer.js';
import { buildPresetWorkspaceAst } from '../src/shared/catalog.js';
import type { ScratchWorkspaceAst } from '../src/shared/types.js';

// Shared, synthetic UTF-8 fixtures. No workstation paths, real assets or live peers.
const bunkoRecipe = '{"format":"comfy-scratch-recipe","schemaVersion":1,"review_first":true,"metadata":{"recipeId":"bunko_demo_iris","titleZh":"潮路文库 · iris (cover/full_color)","summaryZh":"单遍安全配方，提交前请复核节点与参考图","exportedAt":"2026-12-15T00:00:00.000Z","pluginVersion":"0.3.2","arch":"illustrious","recommendedTier":"safe_720p"},"dependencies":{"requiredModelPacks":[],"requiredCustomNodes":["comfyui_ipadapter_plus"],"referencedLoras":[]},"workspace":{"schemaVersion":1,"workspaceId":"bunko_demo_iris","title":"潮路文库 · iris (cover/full_color)","gateMode":"review_first","rootHatId":"hat_1","blocks":{"hat_1":{"id":"hat_1","kind":"hat_workflow_entry","category":"preset_hat","arch":"illustrious","params":{"tier":"safe_720p","gateMode":"review_first","seed":12345,"presetId":"delicate_brush_anime_wallpaper"},"inputs":{},"nextId":"model_1"},"model_1":{"id":"model_1","kind":"model_illustrious_loader","category":"model","arch":"illustrious","params":{"ckptName":"NoobAI-XL-Vpred-1.0.safetensors","sampling":"v_prediction","zsnr":true,"externalVaeName":""},"inputs":{},"nextId":"reference_1"},"prompt_pos_1":{"id":"prompt_pos_1","kind":"prompt_positive","category":"conditioning","arch":"illustrious","params":{"text":"Iris, blue eyes","text2":"soft daylight","tags":[],"autoQualityPrefix":false},"inputs":{},"nextId":"prompt_neg_1"},"prompt_neg_1":{"id":"prompt_neg_1","kind":"prompt_negative","category":"conditioning","arch":"illustrious","params":{"text":"text, watermark","tags":[],"autoSafetyBaseline":true},"inputs":{},"nextId":"latent_1"},"latent_1":{"id":"latent_1","kind":"latent_canvas_size","category":"sampler","arch":"illustrious","params":{"width":768,"height":1024,"batchSize":1,"followHardwareTier":false},"inputs":{},"nextId":"sampler_1"},"sampler_1":{"id":"sampler_1","kind":"sampler_single_pass","category":"sampler","arch":"illustrious","params":{"steps":24,"cfg":5.5,"cfgExpertUnlocked":false,"samplerName":"euler_ancestral","scheduler":"karras","denoise":1.0,"seed":12345},"inputs":{"model_in":"model_1","positive_in":"prompt_pos_1","latent_in":"latent_1","negative_in":"prompt_neg_1"},"nextId":"vae_1"},"vae_1":{"id":"vae_1","kind":"vae_unified_codec","category":"vae","arch":"illustrious","params":{"mode":"decode_tiled","tileSize":512,"overlap":64,"temporalSize":64,"temporalOverlap":8,"locked512x64":true},"inputs":{"vae_in":"model_1","latent_in":"sampler_1"},"nextId":"output_1"},"output_1":{"id":"output_1","kind":"image_output_stage","category":"image_io","arch":"universal","params":{"filenamePrefix":"Bunko_demo_iris","autoPurgeAfterSave":true},"inputs":{"image_in":"vae_1"}},"inpaint_dock_1":{"id":"inpaint_dock_1","kind":"image_load_inpaint_mask","category":"image_io","arch":"universal","params":{"imagePath":"iris.png","maskPath":"","maskAreaRatio":0.0},"inputs":{}},"reference_1":{"id":"reference_1","kind":"reference_character_lock","category":"lora","arch":"illustrious","inputs":{"model_in":"model_1"},"params":{"engineMode":"ipadapter_plus","ipadapterFile":"noobIPAMARK1_mark1.safetensors","imagePath":"iris_character_sheet.png","clipVisionName":"CLIP-ViT-bigG-14-laion2B-39B-b160k.safetensors","weight":0.7,"startAt":0.0,"endAt":0.85,"weightMode":"face_and_style"},"nextId":"prompt_pos_1"}},"detachedRootIds":["inpaint_dock_1"],"updatedAt":"2026-12-15T00:00:00.000Z"},"macros":[]}';
const irisRecipe = '{"format":"comfy-scratch-recipe","schemaVersion":1,"review_first":true,"macros":[],"metadata":{"recipeId":"musewish_b2513621aa63da0f","titleZh":"Iris · 单曲封面","summaryZh":"导入后先预览，再人工确认生成。","exportedAt":"2026-12-15T00:00:00.000Z","pluginVersion":"0.3.2","arch":"illustrious","recommendedTier":"safe_720p"},"dependencies":{"requiredModelPacks":[],"requiredCustomNodes":[],"referencedLoras":[]},"workspace":{"schemaVersion":1,"workspaceId":"musewish_b2513621aa63da0f","title":"Iris · 单曲封面","updatedAt":"2026-12-15T00:00:00.000Z","rootHatId":"hat_1","detachedRootIds":[],"gateMode":"review_first","blocks":{"hat_1":{"id":"hat_1","kind":"hat_workflow_entry","category":"preset_hat","arch":"illustrious","params":{"tier":"safe_720p","gateMode":"review_first","seed":186979170},"inputs":{},"nextId":"macro_1"},"macro_1":{"id":"macro_1","kind":"macro_quick_preset","category":"preset_hat","arch":"universal","params":{"presetId":"delicate_brush_anime_wallpaper","subjectPrompt":"album cover, hand-painted portrait, Iris, blue eyes, #123456, #ABCDEF","tier":"safe_720p"},"inputs":{}}}}}';
const irisGrid = '{"schema":"MuseWish/beat-grid/1","title":"Iris","key":"C","bpm":120,"time_sig":"6/8","duration_ms":1500,"bars":[{"bar":1,"ms":0,"chord":"C"}],"beats":[{"bar":1,"beat":1,"ms":0,"accent":"strong"},{"bar":1,"beat":2,"ms":250,"accent":"weak"},{"bar":1,"beat":3,"ms":500,"accent":"weak"},{"bar":1,"beat":4,"ms":750,"accent":"secondary"},{"bar":1,"beat":5,"ms":1000,"accent":"weak"},{"bar":1,"beat":6,"ms":1250,"accent":"weak"}],"section_cuts":[{"id":"A","start_ms":0,"end_ms":1500,"energy":0.8,"motion":"cut","climax":true}],"impact_peaks_ms":[250,750],"words":[{"start_ms":250,"end_ms":750,"text":"星","reading":"ほし","pitch":60,"line":1,"lang":"ja","section":"A"}]}';
const irisCard = '{"schemaVersion":1,"id":"iris","name":"Iris","engine":"illustrious","identityTags":["blue eyes"],"paletteHex":["#123456","#ABCDEF"],"referenceImage":"iris_character_sheet.png","views":["front_full","side_portrait"]}';

function preset() {
  return buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', { tier: 'safe_720p', gateMode: 'review_first' });
}
function patch(ws: ScratchWorkspaceAst, id: string, fields: Record<string, string | boolean>) {
  const b = ws.blocks[id]!;
  return { ...ws, blocks: { ...ws.blocks, [id]: { ...b, params: { ...b.params, ...fields } } } };
}
function noob() {
  return patch(preset(), 'model_1', {
    ckptName: 'NoobAI-XL-Vpred-1.0.safetensors', sampling: 'v_prediction', zsnr: true,
  });
}
function compiled(ws: ScratchWorkspaceAst) {
  const result = compileWorkspaceAst(ws);
  expect(result.diagnostics.filter(d => d.severity === 'BLOCK')).toEqual([]);
  expect(result.ok).toBe(true);
  return result.comfyPrompt!;
}

function followNode(graph: ReturnType<typeof compiled>) {
  return (link: unknown) => {
    if (!Array.isArray(link) || link.length !== 2 || link[1] !== 0) throw Error('missing node connection');
    return graph[String(link[0])]!;
  };
}
const digest = (raw: string) => createHash('sha256').update(raw, 'utf8').digest('hex');

describe('G1: real protocol boundaries', () => {
  it('compiles the byte-identical Bunko export through the strict importer, not a sibling checkout', () => {
    expect(Buffer.byteLength(bunkoRecipe)).toBe(3352);
    expect(digest(bunkoRecipe)).toBe('8d033e4c43379d8444f3da61bddd37457345cd7b8d071bb2c46e25b7ca98938f');
    const { workspace, dependencyReport } = importCsrecipeJson(bunkoRecipe);
    expect(workspace.gateMode).toBe('review_first');
    expect(workspace.detachedRootIds).toEqual(['inpaint_dock_1']);
    expect(workspace.blocks.inpaint_dock_1?.kind).toBe('image_load_inpaint_mask');
    expect(dependencyReport.requiredCustomNodes).toContain('comfyui_ipadapter_plus');
    expect(dependencyReport.requiredModelPacks).not.toContain('ipadapter_plus_sdxl_kit');
    const graph = compiled(workspace);
    const follow = followNode(graph);
    const nodes = Object.values(graph);
    const samplers = nodes.filter(n => n.class_type === 'KSampler');
    expect(samplers).toHaveLength(1);
    const sampler = samplers[0]!;
    const lock = follow(sampler.inputs.model);
    expect(lock.class_type).toBe('IPAdapterAdvanced');
    expect(follow(lock.inputs.ipadapter).inputs.ipadapter_file).toBe('noobIPAMARK1_mark1.safetensors');
    expect(follow(lock.inputs.clip_vision).inputs.clip_name).toBe('CLIP-ViT-bigG-14-laion2B-39B-b160k.safetensors');
    const mode = follow(lock.inputs.model);
    expect(mode).toMatchObject({ class_type: 'ModelSamplingDiscrete', inputs: { sampling: 'v_prediction', zsnr: true } });
    expect(follow(mode.inputs.model).inputs.ckpt_name).toBe('NoobAI-XL-Vpred-1.0.safetensors');
    const joined = follow(sampler.inputs.positive);
    expect(joined.class_type).toBe('ConditioningConcat');
    expect(follow(joined.inputs.conditioning_from).inputs.text).toBe('soft daylight');
    const tiled = nodes.find(n => n.class_type === 'VAEDecodeTiled')!;
    expect(tiled.inputs).toMatchObject({ tile_size: 512, overlap: 64 });
    expect(follow(tiled.inputs.samples)).toBe(sampler);
    // A reference block modifies the active model; it does not expose a MODEL_PIPE output.
    const invalid = JSON.parse(bunkoRecipe);
    invalid.workspace.blocks.sampler_1.inputs.model_in = 'reference_1';
    expect(() => importCsrecipeJson(JSON.stringify(invalid))).toThrow(/E_SLOT_TYPE_MISMATCH/);
  });

  it('imports a review-first MuseWish cover through the native recipe codec and compiler', () => {
    expect(digest(irisRecipe)).toBe('27f5062e026c455a9316875cb9ab843ccbd5e1d458a5269185204beca7fc1dcc');
    const { workspace } = importCsrecipeJson(irisRecipe);
    expect(workspace.gateMode).toBe('review_first');
    expect(workspace.blocks.macro_1?.params.subjectPrompt).toContain('blue eyes');
    const graph = compiled(workspace);
    expect(Object.values(graph).some(n => n.class_type === 'KSampler')).toBe(true);
    expect(Object.values(graph).some(n => n.class_type === 'ModelSamplingDiscrete')).toBe(false);
  });

  it('maps six written eighth notes at quarter BPM 120 to one 1.5 second shot', () => {
    expect(digest(irisGrid)).toBe('475e906136ea30183aeb2e6f7f6bd79ef14b3c082e94fdb57bb63ff1a9fd8b7e');
    const grid = parseBeatGridJson(irisGrid);
    expect(grid.sections[0]).toMatchObject({ id: 'A', beats: 6 });
    expect(grid).toMatchObject({
      duration_ms: 1500, impact_peaks_ms: [250, 750],
      words: [{ text: '星', reading: 'ほし', start_ms: 250, end_ms: 750 }],
      section_cuts: [{ id: 'A', start_ms: 0, end_ms: 1500, climax: true }],
    });
    const headsOnly = { ...JSON.parse(irisGrid), section_cuts: [] };
    expect(parseBeatGridJson(JSON.stringify(headsOnly)).sections[0]?.beats).toBe(6);
    const nonIntegral = parseBeatGridJson(JSON.stringify({
      schema: 'MuseWish/beat-grid/1', time_sig: '6/8', bpm: 137,
      section_cuts: [{ start_ms: 0, end_ms: 1314 }, { start_ms: 1314, end_ms: 2628 }],
    }));
    expect(nonIntegral.sections.map(s => s.beats)).toEqual([6, 6]);
    const [shot] = alignBpmTimeline([
      { tabId: 'iris', titleZh: 'Iris', shotCode: 's01', notesZh: 'Track a wave to shore', tier: 'safe_720p' },
    ], { beatGridJson: irisGrid });
    expect(shot).toMatchObject({ beats: 6, startSec: 0, endSec: 1.5, durationSec: 1.5 });
    const exported = timelineFiles([shot!]).json;
    expect(Buffer.byteLength(exported)).toBe(412);
    expect(digest(exported)).toBe('446926228a1812b55f3a1dc8022f6786be007aa472649fcd2ff02c42f7e5bd1b');
  });

  it('imports the flat character card and copies a real synthetic PNG into the input root', async () => {
    expect(digest(irisCard)).toBe('d20ccaa135baab763bf5d223911540440e14fea762dcce01b35b3e74db21eb53');
    const root = await mkdtemp(path.join(tmpdir(), 'iris-g1-'));
    try {
      const characterCardPath = path.join(root, 'iris.character.json');
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      await mkdir(path.join(root, 'input'));
      await writeFile(characterCardPath, irisCard);
      await writeFile(path.join(root, 'iris_character_sheet.png'), png);
      const [ws] = await importCharacterCard({ characterCardPath }, root);
      expect(ws?.gateMode).toBe('review_first');
      expect(ws?.blocks.prompt_pos_1?.params).toMatchObject({
        characterId: 'iris', identityTags: ['blue eyes'], paletteHex: ['#123456', '#ABCDEF'],
        sheetViews: ['front_full', 'side_portrait'],
      });
      const lock = Object.values(ws!.blocks).find(b => b.kind === 'reference_character_lock');
      const name = String(lock?.params.imagePath);
      expect(name).toMatch(/^char_ref_[a-f0-9-]+[.]png$/);
      expect(await readFile(path.join(root, 'input', name))).toEqual(png);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('round-trips V-Pred, MARK1 + bigG and both ordered text pairs into the sampler', () => {
    const ws = patch(patch(noob(), 'prompt_pos_1', { text2: 'blue eyes' }), 'prompt_neg_1', { text2: 'watermark' });
    const added = insertBlockAfter(ws, 'reference_character_lock', 'prompt_pos_1', {
      params: { imagePath: 'iris_character_sheet.png', engineMode: 'ipadapter_plus', weight: 0.72 },
    });
    if (!added.ok) throw Error(added.check.reasonZh);
    const { workspace, dependencyReport } = importCsrecipeJson(exportCsrecipeJson(added.ast));
    expect(dependencyReport.requiredCustomNodes).toContain('comfyui_ipadapter_plus');
    expect(dependencyReport.requiredModelPacks).not.toContain('ipadapter_plus_sdxl_kit');
    const graph = compiled(workspace);
    const follow = followNode(graph);
    const sampler = Object.values(graph).find(n => n.class_type === 'KSampler')!;
    const lock = follow(sampler.inputs.model);
    expect(lock.class_type).toBe('IPAdapterAdvanced');
    expect(follow(lock.inputs.model)).toMatchObject({ class_type: 'ModelSamplingDiscrete',
      inputs: { sampling: 'v_prediction', zsnr: true } });
    expect(follow(lock.inputs.ipadapter).inputs.ipadapter_file).toBe('noobIPAMARK1_mark1.safetensors');
    expect(follow(lock.inputs.clip_vision).inputs.clip_name).toBe('CLIP-ViT-bigG-14-laion2B-39B-b160k.safetensors');
    for (const [side, tail] of [['positive', 'blue eyes'], ['negative', 'watermark']] as const) {
      const joined = follow(sampler.inputs[side]);
      expect(joined.class_type).toBe('ConditioningConcat');
      expect(follow(joined.inputs.conditioning_to).class_type).toBe('CLIPTextEncode');
      expect(follow(joined.inputs.conditioning_from)).toMatchObject({ class_type: 'CLIPTextEncode', inputs: { text: tail } });
    }
    expect(compileWorkspaceAst(workspace, { installedCustomNodeIds: [] }).ok).toBe(false);
  });

  it('blocks incompatible denoising in the AST, raw API graph, and LiteGraph before sanitization', () => {
    expect(compileWorkspaceAst(patch(noob(), 'model_1', { zsnr: false })).ok).toBe(false);
    const bad = compileWorkspaceAst(patch(noob(), 'sampler_1', { differentialDiffusion: true }));
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics.some(d => d.severity === 'BLOCK' && d.messageZh.includes('DifferentialDiffusion'))).toBe(true);
    const graph = { ...compiled(noob()), differential: { class_type: 'DifferentialDiffusion', inputs: {} } };
    expect(validateComfyPromptGuardrails(graph).some(d =>
      d.severity === 'BLOCK' && d.messageZh.includes('DifferentialDiffusion'))).toBe(true);
    expect(() => inspectAndSanitizeWildWorkflow({ kind: 'json_object', data: graph })).toThrow(/DifferentialDiffusion/);
    const lite = { nodes: [
      { id: 1, type: 'ModelSamplingDiscrete', widgets_values: ['v_prediction', true] },
      { id: 2, type: 'DifferentialDiffusion', inputs: [{ name: 'model', link: 1 }] },
    ], links: [[1, 1, 0, 2, 0, 'MODEL']] };
    expect(() => inspectAndSanitizeWildWorkflow({ kind: 'json_object', data: lite })).toThrow(/DifferentialDiffusion/);
  });

  it('does not release on older workers, auth failure or cancellation during discovery', async () => {
    const requests: string[] = [];
    const probe = (payload: string, status = 200) => async (route: string) => {
      requests.push(route);
      return route === '/health' ? { status, body: payload } : { status: 200, body: '{"freed":true}' };
    };
    const ready = '{"free_if_idle":true}';
    expect(await askMuseWish(() => false, probe('{"ok":true}'))).toBe('unavailable');
    expect(await askMuseWish(() => false, probe(ready, 401))).toBe('unavailable');
    expect(await askMuseWish(() => true, probe(ready))).toBe('unavailable');
    expect(await askMuseWish(() => false, probe('{"free_if_idle":true,"busy":true}'))).toBe('busy');
    expect(requests).toEqual(['/health', '/health', '/health', '/health']);
    expect(await askMuseWish(() => false, probe(ready))).toBe('released');
    expect(requests.slice(-2)).toEqual(['/health', '/v1/free']);
  });

  it('contacts a peer only for confirmed local small cards; busy and missing are not an eviction', async () => {
    let sends = 0;
    const send = async () => { sends++; return 'busy' as const; };
    const local = { local: true, baseUrl: 'http://127.0.0.1:8188', vramGb: 8,
      measureGb: async () => 0, cancelled: () => false };
    for (const change of [{ local: false }, { vramGb: 0 }, { vramGb: 12 }, { baseUrl: 'http://localhost:8189' },
      { baseUrl: 'http://example.invalid:8188' }, { cancelled: () => true }]) {
      expect(await requestLoopbackRelease({ ...local, ...change }, send)).toBe('skipped');
    }
    expect(sends).toBe(0);
    expect(await requestLoopbackRelease(local, send)).toBe('busy');
    expect(sends).toBe(1);
    expect(await requestLoopbackRelease({ ...local, vramGb: 0, measureGb: async () => 8 },
      async () => { throw Error('offline'); })).toBe('unavailable');
    expect(releaseReply(409, '')).toBe('busy');
    expect(releaseReply(200, '{"busy":true}')).toBe('busy');
    expect(releaseReply(200, '{"freed":true}')).toBe('released');
    expect(releaseReply(401, '{"freed":true}')).toBe('unavailable');
    expect(releaseReply(200, '{"freed":false}')).toBe('unavailable');
    expect(releaseReply(200, 'bad')).toBe('unavailable');
  });
});
