import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { findBunkoDualKeyframeMotion } from '../src/compiler/bunko-dual-keyframes.js';
import { compileWorkspaceAst } from '../src/compiler/index.js';
import { importCsrecipeJson } from '../src/compiler/csrecipe-codec.js';
import { firstLastNode, videoTile } from '../src/compiler/motion.js';
import { encodeBunkoKeyframeCspack } from '../src/host/bunko-keyframe-cspack.js';
import { decodeCspackRecipes } from '../src/host/cspack-decoder.js';
import { sealCspackEditorRecipe } from '../src/host/cspack-encoder.js';

const raw = readFileSync(new URL('./fixtures/g15-bunko-k1k2.csrecipe.json', import.meta.url), 'utf8');

it('imports the Bunko v1 K1/K2 fixture and packs a still-unsubmitted reviewed chain offline', () => {
  const { workspace } = importCsrecipeJson(raw);
  const motion = findBunkoDualKeyframeMotion(workspace);
  expect(motion?.params).toMatchObject({
    sourceImagePath: 'k1.png', endImagePath: 'k2.png',
    stageDepthGuidePath: 'depth.png', stageLineartGuidePath: 'lineart.png', frameCount: 9, fps: 24,
  });
  expect(workspace.gateMode).toBe('review_first');
  const blocked = compileWorkspaceAst(workspace, { vramGb: 8 });
  expect(blocked.ok).toBe(false);
  expect(blocked.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'E_VIDEO_TIER_FRAME_RES_EXCEEDED', severity: 'BLOCK' }),
  ]));
  const ready = compileWorkspaceAst(workspace, { vramGb: 24 });
  expect(ready.diagnostics.filter(d => d.severity === 'BLOCK')).toEqual([]);
  expect(ready.ok).toBe(true);
  const nodes = Object.values(ready.comfyPrompt!);
  expect(nodes.filter(n => n.class_type === firstLastNode)).toHaveLength(1);
  expect(nodes.filter(n => n.class_type === 'KSampler')).toHaveLength(1);
  expect(nodes.find(n => n.class_type === 'VAEDecodeTiled')?.inputs).toMatchObject(videoTile);
  expect(nodes.filter(n => n.class_type === 'LoadImage').map(n => n.inputs.image)).toEqual(['k1.png', 'k2.png']);
  const pack = encodeBunkoKeyframeCspack(raw);
  const decoded = decodeCspackRecipes(pack.bytes);
  expect(decoded.sha256).toBe(pack.sha256);
  expect(decoded.recipes).toHaveLength(1);
  expect(findBunkoDualKeyframeMotion(decoded.recipes[0]!.workspace)?.params).toEqual(motion?.params);
  expect(decoded.recipes[0]!.workspace.gateMode).toBe('review_first');
  expect(pack.bytes.includes(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(false);
});

it('does not allow untagged motion to broaden legacy CSPACK eligibility', () => {
  const recipe = JSON.parse(raw);
  const params = recipe.workspace.blocks.flf_1.params;
  delete params.keyframeSource;
  delete params.stageDepthGuidePath;
  delete params.stageLineartGuidePath;
  const { workspace } = importCsrecipeJson(JSON.stringify(recipe));
  expect(() => sealCspackEditorRecipe(workspace)).toThrow();
});

it.each(['alias', 'missing rail', 'unsafe tier', 'auto-run', 'extra knob'])(
  'rejects inconsistent Bunko bindings before portable review projection: %s', reason => {
    const recipe = JSON.parse(raw);
    const ws = recipe.workspace, p = ws.blocks.flf_1.params;
    if (reason === 'alias') p.endImagePath = 'K1.PNG';
    if (reason === 'missing rail') delete p.stageLineartGuidePath;
    if (reason === 'unsafe tier') ws.blocks.hat_1.params.tier = 'safe_720p';
    if (reason === 'auto-run') ws.blocks.hat_1.params.gateMode = 'auto_run';
    if (reason === 'extra knob') p.loopSeamless = true;
    expect(() => importCsrecipeJson(JSON.stringify(recipe))).toThrow();
  },
);
