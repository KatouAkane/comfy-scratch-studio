import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { expect, it } from 'vitest';
import type { ToolDefinition } from '../src/dsh-ambient.js';
import { apply } from '../src/host/index.js';
import type { ComfyPromptGraph } from '../src/shared/index.js';

const CAPTION = 'synthetic caption not for review output';
const CLASS = 'ExampleToneControl';

function graph(includeOpaqueTail: boolean): ComfyPromptGraph {
  const core: ComfyPromptGraph = {
    checkpoint: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'Illustrious-example.safetensors' } },
    positive: { class_type: 'CLIPTextEncode', inputs: { clip: ['checkpoint', 1], text: CAPTION } },
    negative: { class_type: 'CLIPTextEncode', inputs: { clip: ['checkpoint', 1], text: 'blurry' } },
    latent: { class_type: 'EmptyLatentImage', inputs: { width: 768, height: 1024, batch_size: 1 } },
    sampler: { class_type: 'KSampler', inputs: {
      model: ['checkpoint', 0], positive: ['positive', 0], negative: ['negative', 0], latent_image: ['latent', 0],
      seed: 10, steps: 20, cfg: 5.5, sampler_name: 'euler', scheduler: 'normal', denoise: 1,
    } },
    decode: { class_type: 'VAEDecodeTiled', inputs: {
      samples: ['sampler', 0], vae: ['checkpoint', 2], tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8,
    } },
    save: { class_type: 'SaveImage', inputs: { images: [includeOpaqueTail ? 'tone' : 'decode', 0], filename_prefix: 'Study' } },
  };
  if (includeOpaqueTail) core.tone = { class_type: CLASS, inputs: { source: ['decode', 0], strength: 0.25, label: CAPTION } };
  return core;
}

it('D17 HTTP and registered tool reviews stay inert; unresolved source output never applies or queues', async () => {
  const shared = await mkdtemp(path.join(os.tmpdir(), 'comfy-d17-host-'));
  const tools = new Map<string, ToolDefinition>();
  const cleanups: Array<() => void | Promise<void>> = [];
  let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined;
  const context = {
    webServer: {
      register(spec: { handler: typeof handler }) {
        handler = spec.handler;
        return () => { handler = undefined; };
      },
    },
    connection: { requestRejection: () => undefined },
    tools: {
      register(tool: ToolDefinition) {
        tools.set(tool.name, tool);
        return () => { tools.delete(tool.name); };
      },
    },
    get() { return undefined; },
    on() { return () => {}; },
    effect(fn: () => void | (() => void | Promise<void>)) {
      const cleanup = fn();
      if (cleanup) cleanups.push(cleanup);
      return () => cleanup?.();
    },
  } as unknown as Context;
  const server = createServer((req, res) => {
    if (handler) void handler(req, res);
    else res.writeHead(503).end();
  });

  try {
    apply(context, { simulatorMode: 'rx9070xt_twin', comfySharedDir: shared, defaultGateMode: 'auto_run' },
      { maxWorkflowImportBytes: 16 * 1024 });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/comfy-scratch';
    const get = async (route: string) => (await fetch(origin + route)).json();
    const post = (query: string, body: object) => fetch(origin + '/api/workflow/inspect' + query, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify(body),
    });
    const baseline = await get('/api/workspace');
    const initialQueue = await get('/api/queue');
    const unknown = graph(true);
    const recognized = graph(false);

    const original = { filename: 'mounted-study.json', jsonText: JSON.stringify(recognized) };
    const beforeReview = await post('', original);
    expect(beforeReview.status).toBe(200);
    expect((await beforeReview.json()).report.decompileReview).toBeUndefined();
    const mountedReview = await post('', { ...original, includeDecompileReview: true });
    expect(mountedReview.status).toBe(200);
    const mounted = await mountedReview.json();
    expect(mounted).toMatchObject({ ok: true, appliedToWorkspace: false, report: {
      compileVerifiedOk: true, decompileReview: { execution: 'inert', hasOpaqueOutputDependency: false },
    } });
    expect(mounted.workspace).toBeUndefined();
    expect(mounted.workspaceRevision).toBeUndefined();
    expect((await get('/api/workspace')).workspaceRevision).toBe(baseline.workspaceRevision);

    const recognizedResponse = await post('?action=decompile_to_blocks', { workflowJson: recognized });
    expect(recognizedResponse.status).toBe(200);
    const recognizedBody = await recognizedResponse.json();
    expect(recognizedBody).toMatchObject({
      ok: true, action: 'decompile_to_blocks', appliedToWorkspace: false,
      review: { status: 'recognized', execution: 'inert', hasOpaqueOutputDependency: false },
    });
    expect(Object.keys(recognizedBody).sort()).toEqual(['action', 'appliedToWorkspace', 'ok', 'review']);
    expect(JSON.stringify(recognizedBody)).not.toContain(CAPTION);

    const opaqueResponse = await post('', { action: 'inspect_capsule_nodes', workflowJson: unknown });
    expect(opaqueResponse.status).toBe(200);
    const opaqueBody = await opaqueResponse.json();
    expect(opaqueBody.review).toMatchObject({
      hasOpaqueOutputDependency: true,
      capsules: [{ kind: 'passthrough_node_capsule' }],
    });
    expect(JSON.stringify(opaqueBody)).not.toContain(CLASS);
    expect(JSON.stringify(opaqueBody)).not.toContain(CAPTION);
    const contradictory = await post('?action=decompile_to_blocks', { applyToWorkspace: true, workflowJson: recognized });
    expect(contradictory.status).toBe(400);
    const oversized = await post('?action=inspect_capsule_nodes', { jsonText: ' '.repeat(16 * 1024) + '{}' });
    expect(oversized.status).toBe(413);

    const noApply = await post('?apply=true', { workflowJson: unknown });
    expect(noApply.status).toBe(422);
    expect(await noApply.json()).toMatchObject({
      appliedToWorkspace: false, report: null, review: { hasOpaqueOutputDependency: true },
    });
    const tool = tools.get('comfy_workflow_import')!;
    const invoke = (action: string, workflow: ComfyPromptGraph) =>
      tool.execute({ action, workflowJson: JSON.stringify(workflow) }, { signal: new AbortController().signal });
    const observed = await invoke('inspect_capsule_nodes', unknown);
    expect(observed).toMatchObject({
      ok: true, appliedToCanvas: false, autoRunExemptBlocked: true, report: null,
      review: { execution: 'inert', hasOpaqueOutputDependency: true },
    });
    expect(JSON.stringify(observed)).not.toContain(CLASS);
    expect(JSON.stringify(observed)).not.toContain(CAPTION);
    expect(await invoke('apply_sanitized', unknown)).toMatchObject({
      ok: false, appliedToCanvas: false, report: null, review: { hasOpaqueOutputDependency: true },
    });
    expect((await get('/api/workspace')).workspaceRevision).toBe(baseline.workspaceRevision);
    expect((await get('/api/queue')).jobs).toEqual(initialQueue.jobs);

    const accepted = await post('', { ...original, applyToWorkspace: true });
    expect(accepted.status).toBe(200);
    const applied = await accepted.json();
    expect(applied).toMatchObject({ appliedToWorkspace: true, workspace: { gateMode: 'review_first' } });
    expect(applied.workspaceRevision).toBeGreaterThan(baseline.workspaceRevision);
    expect((await get('/api/workspace')).workspaceRevision).toBe(applied.workspaceRevision);
    expect((await get('/api/queue')).jobs).toEqual(initialQueue.jobs);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const cleanup of cleanups.reverse()) await cleanup();
    await rm(shared, { recursive: true, force: true });
  }
});
