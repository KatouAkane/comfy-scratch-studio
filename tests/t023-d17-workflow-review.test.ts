import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { canApplySanitizedWorkflow, compileWorkspaceAst, inspectAndSanitizeWildWorkflow } from '../src/compiler/index.js';
import { type ComfyPromptGraph } from '../src/shared/index.js';

const WHEN = '2026-01-01T00:00:00.000Z';
const inspect = (data: Record<string, unknown>) =>
  inspectAndSanitizeWildWorkflow({ kind: 'json_object', data }, { nowIso: WHEN, includeDecompileReview: true });

function core(): ComfyPromptGraph {
  return {
    checkpoint: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'Illustrious-example.safetensors' } },
    positive: { class_type: 'CLIPTextEncode', inputs: { clip: ['checkpoint', 1], text: 'watercolor study' } },
    negative: { class_type: 'CLIPTextEncode', inputs: { clip: ['checkpoint', 1], text: 'blurry' } },
    latent: { class_type: 'EmptyLatentImage', inputs: { width: 768, height: 1024, batch_size: 1 } },
    sampler: { class_type: 'KSampler', inputs: { model: ['checkpoint', 0], positive: ['positive', 0],
      negative: ['negative', 0], latent_image: ['latent', 0], seed: 10, steps: 20, cfg: 5.5,
      sampler_name: 'euler', scheduler: 'normal', denoise: 1 } },
    decode: { class_type: 'VAEDecodeTiled', inputs: { samples: ['sampler', 0], vae: ['checkpoint', 2],
      tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 } },
    save: { class_type: 'SaveImage', inputs: { images: ['decode', 0], filename_prefix: 'Study' } },
  };
}

const bytes = (...n: number[]) => Buffer.from(n);
function chunk(kind: string, data: Buffer): Buffer {
  const label = Buffer.from(kind, 'ascii');
  const payload = Buffer.concat([label, data]);
  let crc = 0xffffffff;
  for (const octet of payload) {
    crc ^= octet;
    for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, payload, checksum]);
}

function previewPng(workflow: unknown): Buffer {
  return Buffer.concat([
    bytes(137, 80, 78, 71, 13, 10, 26, 10),
    chunk('IHDR', bytes(0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0)),
    chunk('tEXt', Buffer.concat([Buffer.from('workflow'), bytes(0), Buffer.from(JSON.stringify(workflow), 'ascii')])),
    chunk('IDAT', deflateSync(bytes(0, 90, 120, 150, 255))),
    chunk('IEND', bytes()),
  ]);
}

describe('D17 bounded inert workflow decompile review', () => {
  it('recognizes verified plain API topology and orders every dependency before its consumers', () => {
    const graph = core();
    graph.preview = { class_type: 'PreviewImage', inputs: { images: ['decode', 0] } };
    const old = inspectAndSanitizeWildWorkflow({ kind: 'json_object', data: graph }, { nowIso: WHEN });
    expect(old.decompileReview).toBeUndefined();
    const reviewed = inspect(graph);
    const view = reviewed.decompileReview;
    expect(view?.status).toBe('recognized');
    expect(view?.execution).toBe('inert');
    expect(view?.gateMode).toBe('review_first');
    expect(view?.hasOpaqueOutputDependency).toBe(false);
    expect(canApplySanitizedWorkflow(reviewed).allowed).toBe(true);
    expect(view?.blocks.map(x => x.kind)).toEqual(expect.arrayContaining([
      'model_illustrious_loader', 'prompt_positive', 'prompt_negative', 'latent_canvas_size',
      'sampler_single_pass', 'vae_unified_codec', 'image_output_stage',
    ]));
    expect(view?.auxiliaryNodes.map(n => n.role)).toContain('preview_sink');
    const ranks = new Map(view?.blocks.map((v, rank) => [v.node, rank]));
    for (const b of view?.blocks ?? []) {
      for (const dep of b.dependencies) if (ranks.has(dep)) expect(ranks.get(dep)).toBeLessThan(ranks.get(b.node)!);
    }
    expect(inspect(Object.fromEntries(Object.entries(graph).reverse())).decompileReview).toEqual(view);
    expect(reviewed.sanitizedWorkspace.gateMode).toBe('review_first');
    const compiled = compileWorkspaceAst(reviewed.sanitizedWorkspace);
    expect(compiled.ok).toBe(true);
    const detached = inspect({ ...graph, example: { class_type: 'ExampleToneControl', inputs: { enabled: false } } });
    expect(detached.decompileReview?.status).toBe('partial');
    expect(detached.decompileReview?.hasOpaqueOutputDependency).toBe(false);
    expect(canApplySanitizedWorkflow(detached, compileWorkspaceAst(detached.sanitizedWorkspace)).allowed).toBe(true);
  });

  it('keeps opaque output dependencies inert and projects only permitted scalar keys', () => {
    const graph = core();
    graph.tone = { class_type: 'ExampleToneControl', inputs: {
      source: ['decode', 0], strength: .25, enabled: true, label: 'synthetic user caption',
    } };
    graph.save = { class_type: 'SaveImage', inputs: { images: ['tone', 0], filename_prefix: 'Study' } };
    const reviewed = inspect(graph);
    const view = reviewed.decompileReview;
    expect(view?.hasOpaqueOutputDependency).toBe(true);
    expect(canApplySanitizedWorkflow(reviewed).allowed).toBe(false);
    expect(canApplySanitizedWorkflow(reviewed, compileWorkspaceAst(reviewed.sanitizedWorkspace)).allowed).toBe(false);
    expect(view?.status).toBe('partial');
    expect(view?.blocks.map(b => b.kind)).toContain('vae_unified_codec');
    expect(view?.blocks.map(b => b.kind)).not.toContain('image_output_stage');
    expect(view?.capsules[0]?.kind).toBe('passthrough_node_capsule');
    const values = view?.capsules.flatMap(c => c.nodes.flatMap(n => n.scalars));
    expect(values).toContainEqual({ key: 'strength', value: .25 });
    expect(values).toContainEqual({ key: 'enabled', value: true });
    const json = JSON.stringify(view);
    expect(json.includes('synthetic user caption')).toBe(false);
    expect(json.includes('ExampleToneControl')).toBe(false);
    expect(json.includes('class_type')).toBe(false);
    expect(JSON.stringify(reviewed.sanitizedWorkspace).includes('passthrough_node_capsule')).toBe(false);
  });

  it('keeps bounded positional widgets and source-edge provenance for selected LiteGraph in JSON and PNG', () => {
    const ui = {
      nodes: [
        { id: 11, type: 'ExampleToneControl', widgets_values: [.75, true, 'display caption'] },
        { id: 12, type: 'ExampleColorAdjust', inputs: [{ name: 'source', link: 1 }] },
      ],
      links: [[1, 11, 0, 12, 0]],
    };
    const throughJson = inspect(ui).decompileReview;
    const throughPng = inspectAndSanitizeWildWorkflow(
      { kind: 'bytes', bytes: previewPng(ui), filename: 'synthetic.png' },
      { includeDecompileReview: true, nowIso: WHEN },
    ).decompileReview;
    expect(throughJson?.provenance).toMatchObject({
      selected: 'litegraph', container: 'json', detail: 'redacted', omittedScalarValues: 1,
    });
    expect(throughPng?.provenance.container).toBe('png');
    expect(throughPng?.provenance.sourceTopology).toEqual(throughJson?.provenance.sourceTopology);
    expect(throughPng?.provenance.sourceTopology?.nodes[0]).toMatchObject({
      sourceId: 11, activeNode: 0,
      widgets: [{ position: 0, value: .75 }, { position: 1, value: true }],
    });
    expect(throughPng?.provenance.sourceTopology?.edges).toEqual([{ from: 0, to: 1, inputSlot: 0, outputSlot: 0 }]);
    expect(JSON.stringify(throughPng).includes('display caption')).toBe(false);
  });

  it('recognizes only the bounded built-in Krea legacy remediation and blocks an opaque dependency', () => {
    const graph: ComfyPromptGraph = {
      model: { class_type: 'UNETLoader', inputs: { unet_name: 'krea2_turbo_fp8_scaled.safetensors' } },
      lora: { class_type: 'LoraLoader', inputs: { lora_name: 'placeholder.ckpt', model: ['model', 0] } },
      sampler: { class_type: 'KSampler', inputs: { model: ['lora', 0], seed: 31, steps: 15, cfg: 3 } },
      second: { class_type: 'KSampler', inputs: { latent_image: ['sampler', 0], steps: 8, cfg: 3 } },
      decode: { class_type: 'VAEDecode', inputs: { samples: ['second', 0] } },
      output: { class_type: 'SaveImage', inputs: { images: ['decode', 0] } },
    };
    const reviewed = inspect(graph);
    expect(reviewed.redlineInterceptCount).toBe(3);
    expect(reviewed.securityInterceptCount).toBe(1);
    expect(reviewed.decompileReview?.status).toBe('recognized');
    expect(reviewed.decompileReview?.execution).toBe('inert');
    expect(reviewed.decompileReview?.hasOpaqueOutputDependency).toBe(false);
    expect(reviewed.decompileReview?.auxiliaryNodes.map(n => n.role)).toEqual([
      'legacy_removed_lora', 'legacy_collapsed_sampler',
    ]);
    expect(JSON.stringify(reviewed.decompileReview).includes('placeholder.ckpt')).toBe(false);
    const compiled = compileWorkspaceAst(reviewed.sanitizedWorkspace);
    expect(canApplySanitizedWorkflow(reviewed, compiled).allowed).toBe(true);
    expect(canApplySanitizedWorkflow({ ...reviewed, compileVerifiedOk: false }, compiled).allowed).toBe(false);

    graph.second = { class_type: 'ExampleToneControl', inputs: { source: ['sampler', 0], strength: .25 } };
    const unresolved = inspect(graph);
    expect(unresolved.decompileReview?.hasOpaqueOutputDependency).toBe(true);
    expect(unresolved.decompileReview?.status).toBe('opaque');
    expect(canApplySanitizedWorkflow(unresolved, compileWorkspaceAst(unresolved.sanitizedWorkspace)).allowed).toBe(false);
  });

  it('keeps cyclic and over-budget review summaries inert and bounded', () => {
    const cycle = inspect({
      a: { class_type: 'ExampleToneControl', inputs: { source: ['b', 0] } },
      b: { class_type: 'ExampleColorAdjust', inputs: { source: ['a', 0] } },
    }).decompileReview;
    expect(cycle?.status).toBe('invalid_topology');
    expect(cycle?.counts.unresolvedNodes).toBe(2);
    const many = Object.fromEntries(Array.from({ length: 257 }, (_, i) =>
      ['note' + i, { class_type: 'ExampleToneControl', inputs: { enabled: false } }]));
    const capped = inspect(many).decompileReview;
    expect(capped?.status).toBe('budget_exceeded');
    expect(capped?.blocks).toEqual([]);
    expect(capped?.capsules).toEqual([]);
  });
});
