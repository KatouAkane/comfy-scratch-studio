import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { WorkflowDoctorDrawer } from '../src/client/drawers/WorkflowDoctorDrawer.js';
import { StudioStore, type StudioTransport } from '../src/client/store/index.js';
import { WORKFLOW_DOCTOR_SOURCE_TTL_MS } from '../src/client/store/workflow-doctor-source.js';
import { compileWorkspaceAst, inspectAndSanitizeWildWorkflow } from '../src/compiler/index.js';
import type { ComfyPromptGraph } from '../src/shared/index.js';

const when = '2026-01-01T00:00:00.000Z';
const sourceName = 'local-study.json';
type Inspect = NonNullable<StudioTransport['inspectWorkflow']>;
type Reply = Awaited<ReturnType<Inspect>>;

function source(opaque = false): string {
  const graph: ComfyPromptGraph = {
    model: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'Illustrious-example.safetensors' } },
    positive: { class_type: 'CLIPTextEncode', inputs: { clip: ['model', 1], text: 'watercolor study' } },
    negative: { class_type: 'CLIPTextEncode', inputs: { clip: ['model', 1], text: 'blurry' } },
    latent: { class_type: 'EmptyLatentImage', inputs: { width: 768, height: 1024, batch_size: 1 } },
    sampler: { class_type: 'KSampler', inputs: { model: ['model', 0], positive: ['positive', 0],
      negative: ['negative', 0], latent_image: ['latent', 0], seed: 10, steps: 20, cfg: 5.5,
      sampler_name: 'euler', scheduler: 'normal', denoise: 1 } },
    decode: { class_type: 'VAEDecode', inputs: { samples: ['sampler', 0], vae: ['model', 2] } },
    output: { class_type: 'SaveImage', inputs: { images: [opaque ? 'tone' : 'decode', 0] } },
  };
  if (opaque) graph.tone = { class_type: 'ExampleToneControl', inputs: { source: ['decode', 0], strength: .25 } };
  return JSON.stringify(graph);
}

const review = (jsonText: string) => inspectAndSanitizeWildWorkflow({ kind: 'json_text', jsonText, filename: sourceName },
  { nowIso: when, includeDecompileReview: true });
const applyButton = (store: StudioStore) => renderToStaticMarkup(createElement(WorkflowDoctorDrawer,
  { store, snapshot: store.getSnapshot() })).match(/<button\b[^>]*data-action="apply-sanitized-workflow"[^>]*>/)?.[0];

describe('D17 mounted Workflow Doctor application authority', () => {
  it('reuses only the reviewed source once and adopts the Host revision, not an optimistic PUT', async () => {
    const jsonText = source();
    const report = review(jsonText);
    const ws = { ...report.sanitizedWorkspace, title: 'Host-confirmed study' };
    const compiled = compileWorkspaceAst(ws);
    let reply!: (value: Reply) => void;
    let posted!: () => void;
    const pending = new Promise<Reply>(resolve => { reply = resolve; });
    const sent = new Promise<void>(resolve => { posted = resolve; });
    const inspectWorkflow = vi.fn<Inspect>(async args => {
      if (!args.applyToWorkspace) return { ok: true, appliedToWorkspace: false, report };
      posted();
      return pending;
    });
    const putWorkspace = vi.fn(async () => ({ ok: true }));
    const store = new StudioStore({ transport: { inspectWorkflow, putWorkspace } });
    try {
      const before = store.getSnapshot().workspace;
      await store.inspectWildWorkflowInput({ filename: sourceName, jsonText });
      expect(inspectWorkflow).toHaveBeenCalledTimes(1);
      expect(inspectWorkflow).toHaveBeenCalledWith({ filename: sourceName, jsonText, includeDecompileReview: true });
      expect(store.workflowDoctorApplyBlockReason).toBeNull();
      expect(applyButton(store)).toBeTruthy();
      expect(applyButton(store)).not.toContain('disabled');
      const applying = store.applyInspectedWorkflowToCanvas();
      await sent;
      expect(store.getSnapshot().workspace).toBe(before);
      expect(inspectWorkflow.mock.calls[1]?.[0]).toEqual({ filename: sourceName, jsonText, applyToWorkspace: true });
      expect(store.applyInspectedWorkflowToCanvas()).toBe(false);
      store.applyServerEnvelope({ type: 'workspace_updated', seq: 1, timestamp: when,
        payload: { workspace: ws, workspaceRevision: 12, compiled, source: 'http_api' } });
      reply({ ok: true, appliedToWorkspace: true, report, workspace: ws, workspaceRevision: 12, compiled });
      expect(await applying).toBe(true);
      expect(store.getSnapshot().workspace).toEqual(ws);
      expect(putWorkspace).not.toHaveBeenCalled();
      expect(store.getSnapshot().workflowDoctor.open).toBe(false);
      expect(store.undo()).toBe(true);
      expect(store.getSnapshot().workspace).toBe(before);
    } finally {
      store.dispose();
    }
  });

  it('never applies an SSE-only report, an expired or closed source, or a superseded inspection', async () => {
    vi.useFakeTimers();
    const jsonText = source();
    const report = review(jsonText);
    const inspectWorkflow = vi.fn<Inspect>(async () => ({ ok: true, report }));
    const store = new StudioStore({ transport: { inspectWorkflow } });
    try {
      store.applyServerEnvelope({ type: 'workflow_inspected', seq: 1, timestamp: when,
        payload: { report, origin: 'agent_tool' } });
      store.openWorkflowDoctorDrawer();
      expect(applyButton(store)).toContain('disabled');
      expect(store.applyInspectedWorkflowToCanvas()).toBe(false);
      expect(inspectWorkflow).not.toHaveBeenCalled();
      await store.inspectWildWorkflowInput({ filename: sourceName, jsonText });
      vi.advanceTimersByTime(WORKFLOW_DOCTOR_SOURCE_TTL_MS + 1);
      expect(store.applyInspectedWorkflowToCanvas()).toBe(false);
      expect(inspectWorkflow).toHaveBeenCalledTimes(1);
      await store.inspectWildWorkflowInput({ filename: sourceName, jsonText });
      store.closeWorkflowDoctorDrawer();
      store.openWorkflowDoctorDrawer();
      expect(store.applyInspectedWorkflowToCanvas()).toBe(false);
      expect(inspectWorkflow).toHaveBeenCalledTimes(2);
      const superseded = store.inspectWildWorkflowInput({ filename: sourceName, jsonText });
      store.setWorkflowDoctorJsonDraft('{"notes":"new draft"}');
      expect(await superseded).toBeNull();
      expect(store.applyInspectedWorkflowToCanvas()).toBe(false);
      expect(inspectWorkflow).toHaveBeenCalledTimes(2);
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });

  it('refuses opaque offline output and a Host response without application proof', async () => {
    const offline = new StudioStore({ transport: {} });
    const jsonText = source();
    const report = review(jsonText);
    const inspectWorkflow = vi.fn<Inspect>(async args => args.applyToWorkspace
      ? { ok: true, report, workspace: report.sanitizedWorkspace }
      : { ok: true, report });
    const putWorkspace = vi.fn(async () => ({ ok: true }));
    const online = new StudioStore({ transport: { inspectWorkflow, putWorkspace } });
    try {
      const before = offline.getSnapshot().workspace;
      await offline.inspectWildWorkflowInput({ filename: sourceName, jsonText: source(true) });
      expect(offline.getSnapshot().workflowDoctor.report?.decompileReview?.hasOpaqueOutputDependency).toBe(true);
      expect(applyButton(offline)).toContain('disabled');
      expect(offline.applyInspectedWorkflowToCanvas()).toBe(false);
      expect(offline.getSnapshot().workspace).toBe(before);

      const hostBefore = online.getSnapshot().workspace;
      await online.inspectWildWorkflowInput({ filename: sourceName, jsonText });
      expect(await online.applyInspectedWorkflowToCanvas()).toBe(false);
      expect(online.getSnapshot().workspace).toBe(hostBefore);
      expect(putWorkspace).not.toHaveBeenCalled();
      expect(online.applyInspectedWorkflowToCanvas()).toBe(false);
      expect(inspectWorkflow).toHaveBeenCalledTimes(2);
    } finally {
      online.dispose();
      offline.dispose();
    }
  });
});
