import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { insertBlockAfter } from '../src/client/store/workspace-ops.js';
import { buildPresetWorkspaceAst, compileWorkspaceAst, validateComfyPromptGuardrails } from '../src/compiler/index.js';
import {
  firstLastEndKey, firstLastNode, firstLastWeights, hasFirstLastVram, videoLimits, videoTile,
} from '../src/compiler/motion.js';
import type { WebRoute } from '../src/dsh-ambient.js';
import { createDshHostAdapter, mountComfyScratchHost } from '../src/host/index.js';
import type { HostToolsController } from '../src/host/tools/common.js';
import { createWorkspaceTools } from '../src/host/tools/workspace.js';
import { DEFAULT_RX9070XT_ENV_SNAPSHOT } from '../src/simulator/fixtures/index.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';
import { Rx9070XtSimulator } from '../src/simulator/rx9070xt-simulator.js';
import type { ComfyNodeSpec, ComfyPromptGraph, HardwareTierId, QueueJobRecord } from '../src/shared/index.js';

const args = { action: 'bind_first_last_frames', firstLastFrames: {
  startImagePath: 'first.png', endImagePath: 'last.png', frameCount: 9,
} } as const;
const high = 'high_1080p';

function canvas(tier: HardwareTierId = high, overrides: Record<string, unknown> = {}) {
  const ast = buildPresetWorkspaceAst('break_dimension_cinema_lighting', { tier, gateMode: 'review_first' });
  const loaded = insertBlockAfter(ast, 'video_motion_i2v', 'vae_1', { params: {
    ...firstLastWeights, engineMode: 'wan_i2v', frameBinding: 'first_last',
    sourceImagePath: 'first.png', endImagePath: 'last.png', frameCount: 9,
    width: 1280, height: 720, ...overrides,
  } });
  if (!loaded.ok) throw Error(loaded.check.reasonZh);
  if (!loaded.blockId) throw Error('expected motion block ID');
  return { ...loaded, blockId: loaded.blockId };
}

function nodes(graph: ComfyPromptGraph, kind: string): ComfyNodeSpec[] {
  return Object.values(graph).filter(n => n.class_type === kind);
}

function via(graph: ComfyPromptGraph, ref: unknown) {
  if (!Array.isArray(ref) || ref.length !== 2 || typeof ref[0] !== 'string' || !graph[ref[0]]) {
    throw Error('not a valid graph edge');
  }
  return graph[ref[0]]!;
}

function compiledGraph() {
  const built = compileWorkspaceAst(canvas().ast, { vramGb: 24 });
  expect(built.ok, JSON.stringify(built.diagnostics)).toBe(true);
  return built.comfyPrompt!;
}

it('locks the independently frozen endpoints around the decoded middle, without a second sampler', () => {
  const { blockId, ast } = canvas();
  const options = { requireHostMaskMeasurement: true, vramGb: 24 };
  const a = { sourcePath: 'first.png', frozenRelPath: '_frozen_inputs/a.png',
    valid: true, fingerprint: 'sha256:' + 'a'.repeat(64) };
  const b = { sourcePath: 'last.png', frozenRelPath: '_frozen_inputs/b.png',
    valid: true, fingerprint: 'sha256:' + 'b'.repeat(64) };
  const secondary = firstLastEndKey(blockId);
  expect(compileWorkspaceAst(ast, { ...options, measuredInputImages: { [blockId]: a } }).ok).toBe(false);
  expect(compileWorkspaceAst(ast, { ...options, measuredInputImages: { [blockId]: a, [secondary]: a } }).ok).toBe(false);
  expect(compileWorkspaceAst(ast, { ...options, measuredInputImages: { [blockId]: a,
    [secondary]: { ...b, fingerprint: '' } } }).ok).toBe(false);
  const built = compileWorkspaceAst(ast, { ...options, measuredInputImages: { [blockId]: a, [secondary]: b } });
  expect(built.ok, JSON.stringify(built.diagnostics)).toBe(true);
  const g = built.comfyPrompt!;
  const f = nodes(g, firstLastNode)[0]!;
  const loadFrame = (link: unknown) => via(g, via(g, via(g, link).inputs.image).inputs.image).inputs.image;
  expect(loadFrame(f.inputs.start_image)).toBe(a.frozenRelPath);
  expect(loadFrame(f.inputs.end_image)).toBe(b.frozenRelPath);
  expect(via(g, f.inputs.clip_vision_start_image).inputs.image).toEqual(f.inputs.start_image);
  expect(via(g, f.inputs.clip_vision_end_image).inputs.image).toEqual(f.inputs.end_image);
  expect(nodes(g, 'KSampler')).toHaveLength(1);
  expect(nodes(g, 'VAEDecodeTiled')[0]?.inputs).toMatchObject(videoTile);
  const output = nodes(g, 'SaveAnimatedWEBP')[0]!;
  expect(output.inputs.lossless).toBe(true);
  const batch = via(g, output.inputs.images);
  const preceding = via(g, batch.inputs.image1);
  expect(batch.inputs.image2).toEqual(f.inputs.end_image);
  expect(preceding.inputs.image1).toEqual(f.inputs.start_image);
  expect(via(g, preceding.inputs.image2).inputs).toMatchObject({ batch_index: 1, length: 7 });
  expect(via(g, via(g, preceding.inputs.image2).inputs.image).class_type).toBe('VAEDecodeTiled');
});

it.each(['tile_size', 'overlap', 'temporal_size', 'temporal_overlap'])('blocks modified %s after compilation', field => {
  const g = compiledGraph();
  nodes(g, 'VAEDecodeTiled')[0]!.inputs[field] = 0;
  expect(validateComfyPromptGuardrails(g, { tier: high, vramGb: 24 }).map(d => d.code))
    .toContain('E_RX9070_VIDEO_TEMPORAL_TILE_UNSAFE');
});

it('rejects lossless/export bypass, wrong routes and any extra sampler in the reviewed graph', () => {
  const context = { tier: high, vramGb: 24, allowExpertSecondSampler: true } as const;
  const expectBlocked = (g: ComfyPromptGraph) =>
    expect(validateComfyPromptGuardrails(g, context).some(d => d.severity === 'BLOCK')).toBe(true);
  const g = compiledGraph();
  const wrongOutput = structuredClone(g);
  nodes(wrongOutput, 'SaveAnimatedWEBP')[0]!.inputs.lossless = false;
  expectBlocked(wrongOutput);
  const wrongLast = structuredClone(g);
  nodes(wrongLast, firstLastNode)[0]!.inputs.end_image = nodes(wrongLast, firstLastNode)[0]!.inputs.start_image;
  expectBlocked(wrongLast);
  const wrongBatch = structuredClone(g);
  const endpoint = nodes(wrongBatch, firstLastNode)[0]!;
  via(wrongBatch, via(wrongBatch, endpoint.inputs.end_image).inputs.image).inputs.length = 2;
  expectBlocked(wrongBatch);
  expectBlocked({ ...g, extra: nodes(g, 'KSampler')[0]! });
});

it('preserves legacy Wan limits but never silently falls back for an incompatible FLF profile', () => {
  expect(videoLimits).toEqual({
    safe_720p: [33, 832, 480], balanced_864p: [49, 960, 544], high_1080p: [65, 1280, 720],
  });
  for (const [tier, [cap, width, height]] of Object.entries(videoLimits)) {
    const i2v = { engineMode: 'wan_i2v', frameBinding: undefined, endImagePath: undefined,
      videoModelName: 'wan2.1_i2v_480p_14B_fp8_scaled.safetensors', width, height };
    const accepted = compileWorkspaceAst(canvas(tier as HardwareTierId, { ...i2v, frameCount: cap }).ast);
    expect(accepted.ok, JSON.stringify(accepted.diagnostics)).toBe(true);
    expect(nodes(accepted.comfyPrompt!, 'WanImageToVideo')).toHaveLength(1);
    expect(compileWorkspaceAst(canvas(tier as HardwareTierId, { ...i2v, frameCount: cap + 4 }).ast).ok).toBe(false);
  }
  for (const overrides of [
    { frameCount: 8 }, { frameCount: 12 }, { frameCount: 69 }, { batch_size: 2 },
    { endImagePath: '' }, { endImagePath: 'last.svg' }, { sourceImagePath: '' },
    { width: 832, height: 480 }, { videoModelName: 'wan2.2_ti2v_5B_fp16.safetensors' },
    { engineMode: 'parallax_25d' }, { frameBinding: undefined }, { fps: 61 },
  ]) {
    expect(compileWorkspaceAst(canvas(high, overrides).ast, { vramGb: 24 }).ok, JSON.stringify(overrides)).toBe(false);
  }
  const { ast } = canvas(high, { width: 720, height: 1280, frameCount: 65 });
  expect(compileWorkspaceAst(ast, { vramGb: 24 }).ok).toBe(true);
  expect(compileWorkspaceAst(ast, { vramGb: 23.99 }).ok).toBe(false);
  expect(compileWorkspaceAst(ast, { vramGb: 8 }).ok).toBe(false);
  expect(compileWorkspaceAst(canvas('balanced_864p').ast, { vramGb: 24 }).ok).toBe(false);
  for (const bad of [NaN, Infinity, 0, -1, '24', undefined]) expect(hasFirstLastVram(bad)).toBe(false);
});

it('binds on the existing tool only, commits one review edit and never dispatches', async () => {
  const { ast, blockId } = canvas(high, {
    engineMode: 'parallax_25d', frameBinding: undefined, endImagePath: undefined, videoModelName: undefined,
  });
  let current = { ...ast, gateMode: 'auto_run' as const } as typeof ast;
  const setWorkspace = vi.fn((next: typeof ast) => {
    current = next;
    return compileWorkspaceAst(next);
  });
  const { workspacePatchTool } = createWorkspaceTools({ getWorkspace: () => current, setWorkspace } as unknown as HostToolsController);
  const ctx = { signal: new AbortController().signal };
  expect(await workspacePatchTool.execute({ ...args, firstLastFrames: { ...args.firstLastFrames, frameCount: 13.5 } }, ctx))
    .toMatchObject({ ok: false, applied: false, submittedToQueue: false });
  expect(setWorkspace).not.toHaveBeenCalled();
  expect(await workspacePatchTool.execute(args, ctx))
    .toMatchObject({ ok: true, applied: true, changedBlockIds: [blockId], submittedToQueue: false });
  expect(setWorkspace).toHaveBeenCalledTimes(1);
  expect(setWorkspace).toHaveBeenCalledWith(expect.objectContaining({ gateMode: 'review_first' }),
    expect.objectContaining({ forceReviewFirst: true }));
  expect(current.blocks[blockId]?.params).toMatchObject({ frameBinding: 'first_last', ...firstLastWeights });
});

it('uses measured twin capacity, keeps review-first, and unloads after completion and execution failure', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'd19-wan-flf-'));
  const root = path.join(tmp, 'ComfyUI-Shared-Twin');
  const sim = new Rx9070XtSimulator({ sandboxSharedDir: root, stepIntervalMs: 2,
    envSnapshot: { ...DEFAULT_RX9070XT_ENV_SNAPSHOT, vramTotalBytes: 24 * 2 ** 30 } });
  const deps = { simulator: sim, runtimeTempDir: tmp, dshHome: tmp, pollIntervalMs: 10 };
  let route: WebRoute;
  const adapter = createDshHostAdapter({
    webServer: { register(r: WebRoute) { route = r; return () => {}; } },
    connection: { requestRejection: () => undefined },
    tools: { register: () => () => {} }, effect: () => {}, on: () => {},
  } as never, { simulatorMode: 'rx9070xt_twin', comfySharedDir: root, defaultGateMode: 'review_first',
    autoPurgeIdleMs: 60000 }, deps);
  const host = mountComfyScratchHost(adapter, deps);
  async function request(endpoint: string, body?: unknown) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []) as unknown as IncomingMessage;
    req.headers = { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
    req.method = body ? 'POST' : 'GET';
    req.url = '/comfy-scratch/api/' + endpoint;
    let output = Buffer.alloc(0);
    const res = { setHeader() {}, write() {}, end(chunk: Buffer | string) { output = Buffer.from(chunk ?? ''); } } as unknown as ServerResponse;
    await route.handler(req, res);
    return JSON.parse(output.toString());
  }
  try {
    await mkdir(path.join(root, 'input'), { recursive: true });
    for (const [filename, seed] of [['first.png', 41], ['last.png', 42]] as const) {
      await writeFile(path.join(root, 'input', filename), encodeDeterministicPng({
        arch: 'krea2', width: 64, height: 40, step: 10, totalSteps: 10, seed,
      }));
    }
    const workspace = canvas().ast;
    const review = await request('queue/submit', { workspace });
    expect(review.job == null).toBe(true);
    for (const expected of ['succeeded', 'failed']) {
      const before = sim.getTelemetrySnapshot().freeCallCount;
      if (expected === 'failed') sim.injectHipRuntimeError();
      const reply = await request('queue/submit', { workspace, userApproved: true });
      expect(reply.ok, JSON.stringify(reply).slice(0, 900)).toBe(true);
      await vi.waitFor(async () => {
        const { jobs } = await request('queue');
        const job = jobs.find((j: QueueJobRecord) => j.jobId === reply.job.jobId);
        expect(job?.status, job?.errorMessage).toBe(expected);
        expect(sim.getTelemetrySnapshot().freeCallCount).toBeGreaterThan(before);
      }, { timeout: 10000 });
    }
  } finally {
    await host.dispose();
    await sim.stop();
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30000);
