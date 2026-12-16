import type { ComfyNodeSpec, ComfyPromptGraph } from '../../shared/types.js';
import type {
  WorkflowDecompileReview, WorkflowReviewAuxiliaryRole, WorkflowReviewBlockKind,
  WorkflowReviewCapsule, WorkflowReviewEdge,
  WorkflowReviewOpaqueNode, WorkflowReviewProvenance, WorkflowReviewScalar, WorkflowReviewScalarKey,
  WorkflowReviewSource,
} from '../../shared/workflow-review-types.js';
import { safeWeight } from '../creative-guards.js';
import { KNOWN_CORE_NODE_CLASSES } from './graph-helpers.js';
import {
  REVIEW_MAX_LINKS, REVIEW_MAX_NODES, REVIEW_MAX_NODE_FIELDS, reviewNodeKey, reviewScalar, reviewSlot,
  type CapturedLiteGraphReview,
} from './review-litegraph-capture.js';

const MAX_CAPSULES = 16;
const MAX_REVIEW_UTF8_BYTES = 64 * 1024;
const MAX_LORA_CHAIN = 8;
const SCALAR_KEYS = ['enabled', 'strength', 'weight', 'opacity', 'scale', 'iterations', 'start', 'end'] as const;

export interface WorkflowReviewSourceOptions {
  readonly selected: WorkflowReviewSource;
  readonly container: 'json' | 'png';
  readonly otherPngView?: 'not_present' | 'not_examined';
  readonly litegraph?: CapturedLiteGraphReview;
  /** Labels alone never establish weight or runtime authority. */
  readonly validatedIllustriousProjection?: boolean;
  /** Confirmed changes in the separately sanitized workspace, never outgoing metadata. */
  readonly legacyKreaRemediation?: { readonly removedLoraNames: ReadonlySet<string> };
}

interface ActiveReviewGraph {
  readonly nodes: readonly ComfyNodeSpec[];
  readonly index: ReadonlyMap<string, number>;
  readonly edges: readonly WorkflowReviewEdge[];
  readonly parents: ReadonlyMap<number, readonly number[]>;
  readonly outgoing: ReadonlyMap<number, readonly number[]>;
  readonly danglingAt: ReadonlySet<number>;
  readonly danglingLinks: number;
  readonly order: readonly number[];
}

const cmpEdge = (a: WorkflowReviewEdge, b: WorkflowReviewEdge) =>
  a.from - b.from || a.to - b.to || a.outputSlot - b.outputSlot || a.inputSlot - b.inputSlot;

function link(value: unknown): [string, number] | null {
  if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' ||
      !reviewSlot(value[1])) return null;
  const from = reviewNodeKey(value[0]);
  return from === null ? null : [from, value[1]];
}

function indexActiveGraph(graph: ComfyPromptGraph): ActiveReviewGraph | null {
  const keys = Object.keys(graph).sort();
  if (keys.length > REVIEW_MAX_NODES) return null;
  const nodes = keys.map(key => graph[key]!);
  const index = new Map(keys.map((key, n) => [key, n]));
  const parents = new Map<number, number[]>();
  const outgoing = new Map<number, number[]>();
  const danglingAt = new Set<number>();
  const edges: WorkflowReviewEdge[] = [];
  let danglingLinks = 0;
  for (const [to, node] of nodes.entries()) {
    const fields = Object.keys(node.inputs).sort();
    if (fields.length > REVIEW_MAX_NODE_FIELDS) return null;
    parents.set(to, []);
    for (const [inputSlot, field] of fields.entries()) {
      const pair = link(node.inputs[field!]);
      if (!pair) continue;
      const from = index.get(pair[0]);
      if (from === undefined) {
        danglingLinks++;
        danglingAt.add(to);
      } else {
        edges.push({ from, to, inputSlot, outputSlot: pair[1] });
        parents.get(to)!.push(from);
        if (!outgoing.has(from)) outgoing.set(from, []);
        outgoing.get(from)!.push(to);
      }
      if (edges.length + danglingLinks > REVIEW_MAX_LINKS) return null;
    }
  }

  const indegree = nodes.map((_, id) => parents.get(id)!.length);
  const ready = indegree.flatMap((n, id) => n === 0 ? [id] : []);
  const order: number[] = [];
  while (ready.length) {
    ready.sort((a, b) => b - a);
    const id = ready.pop()!;
    order.push(id);
    for (const next of outgoing.get(id) ?? []) {
      const remaining = indegree[next]! - 1;
      indegree[next] = remaining;
      if (remaining === 0) ready.push(next);
    }
  }
  return { nodes, index, edges: edges.sort(cmpEdge), parents, outgoing, order, danglingAt, danglingLinks };
}

const hasOnly = (n: ComfyNodeSpec, keys: readonly string[]) => Object.keys(n.inputs).every(k => keys.includes(k));
const finite = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
const boundedWeight = (x: unknown) => typeof x === 'string' && x.length <= 160 && safeWeight(x);

/** A small structural recognizer, not a Comfy graph converter or a runner. */
function canonicalBlocks(g: ActiveReviewGraph, opts: WorkflowReviewSourceOptions) {
  const blocks = new Map<number, WorkflowReviewBlockKind>();
  const auxiliaries = new Map<number, WorkflowReviewAuxiliaryRole>();
  const none = { blocks, auxiliaries };
  if (!opts.validatedIllustriousProjection || g.order.length !== g.nodes.length) return none;

  const target = (id: number, field: string, slot: number): number | null => {
    const pair = link(g.nodes[id]?.inputs[field]);
    return pair?.[1] === slot ? g.index.get(pair[0]) ?? null : null;
  };
  const finds = (kind: string) => g.nodes.flatMap((n, id) => n.class_type === kind ? [id] : []);
  const outputs = finds('SaveImage');
  if (outputs.length !== 1) return none;
  const output = outputs[0]!;
  const outputNode = g.nodes[output]!;
  const directDecode = hasOnly(outputNode, ['images', 'filename_prefix']) ? target(output, 'images', 0) : null;
  const decoderClass = (id: number) => ['VAEDecode', 'VAEDecodeTiled'].includes(g.nodes[id]!.class_type);
  // A recognized prefix is still review-only. Report an opaque output tail instead of reconstructing it.
  const upstream = new Set<number>();
  const pending = [...(g.parents.get(output) ?? [])];
  while (pending.length) {
    const id = pending.pop()!;
    if (upstream.has(id)) continue;
    upstream.add(id);
    for (const parent of g.parents.get(id) ?? []) pending.push(parent);
  }
  const candidates = [...upstream].filter(decoderClass);
  const decode = directDecode !== null && decoderClass(directDecode) ? directDecode
    : candidates.length === 1 ? candidates[0]! : null;
  if (decode === null) return none;
  const decodeNode = g.nodes[decode]!;
  if (!['VAEDecode', 'VAEDecodeTiled'].includes(decodeNode.class_type) ||
      !hasOnly(decodeNode, ['samples', 'vae', 'tile_size', 'overlap', 'temporal_size', 'temporal_overlap'])) return none;

  const sampler = target(decode, 'samples', 0);
  if (sampler === null) return none;
  const s = g.nodes[sampler]!;
  if (s.class_type !== 'KSampler' ||
      !hasOnly(s, ['model', 'positive', 'negative', 'latent_image', 'seed', 'steps', 'cfg',
        'sampler_name', 'scheduler', 'denoise'])) return none;
  const positive = target(sampler, 'positive', 0);
  const negative = target(sampler, 'negative', 0);
  const latent = target(sampler, 'latent_image', 0);
  let model = target(sampler, 'model', 0);
  if (positive === null || negative === null || positive === negative || latent === null || model === null) return none;
  const encoders = [g.nodes[positive]!, g.nodes[negative]!];
  if (encoders.some(n => n.class_type !== 'CLIPTextEncode' || !hasOnly(n, ['text', 'clip']) ||
      typeof n.inputs.text !== 'string')) return none;
  const canvas = g.nodes[latent]!;
  if (canvas.class_type !== 'EmptyLatentImage' || !hasOnly(canvas, ['width', 'height', 'batch_size']) ||
      !finite(canvas.inputs.width) || !finite(canvas.inputs.height)) return none;
  const verifiedAux: [number, WorkflowReviewAuxiliaryRole][] = [];
  const seq = g.nodes[model]!;
  if (seq.class_type === 'ModelSamplingDiscrete') {
    if (!hasOnly(seq, ['model', 'sampling', 'zsnr']) || seq.inputs.sampling !== 'v_prediction' ||
        seq.inputs.zsnr !== true) return none;
    verifiedAux.push([model, 'vpredict_sampling']);
    model = target(model, 'model', 0);
  }
  if (model === null || target(positive, 'clip', 1) !== model || target(negative, 'clip', 1) !== model) return none;

  const loras: number[] = [];
  while (g.nodes[model]!.class_type === 'LoraLoader') {
    const lora = g.nodes[model]!;
    if (loras.length >= MAX_LORA_CHAIN || !hasOnly(lora, ['model', 'clip', 'lora_name', 'strength_model', 'strength_clip']) ||
        !boundedWeight(lora.inputs.lora_name) || !finite(lora.inputs.strength_model) || !finite(lora.inputs.strength_clip)) {
      return none;
    }
    const upstream = target(model, 'model', 0);
    if (upstream === null || target(model, 'clip', 1) !== upstream) return none;
    loras.push(model);
    model = upstream;
  }
  const loader = g.nodes[model]!;
  if (loader.class_type !== 'CheckpointLoaderSimple' || !hasOnly(loader, ['ckpt_name']) ||
      !boundedWeight(loader.inputs.ckpt_name)) return none;
  if (target(decode, 'vae', 2) !== model) {
    const vae = target(decode, 'vae', 0);
    const n = vae === null ? undefined : g.nodes[vae];
    if (vae === null || !n || n.class_type !== 'VAELoader' || !hasOnly(n, ['vae_name']) ||
        !boundedWeight(n.inputs.vae_name)) return none;
    verifiedAux.push([vae, 'external_vae']);
  }

  blocks.set(model, 'model_illustrious_loader');
  for (const lo of loras) blocks.set(lo, 'lora_stack_item');
  blocks.set(positive, 'prompt_positive');
  blocks.set(negative, 'prompt_negative');
  blocks.set(latent, 'latent_canvas_size');
  blocks.set(sampler, 'sampler_single_pass');
  blocks.set(decode, 'vae_unified_codec');
  if (directDecode === decode) blocks.set(output, 'image_output_stage');
  for (const [id, role] of verifiedAux) auxiliaries.set(id, role);
  for (const id of finds('PreviewImage')) {
    if (hasOnly(g.nodes[id]!, ['images']) && target(id, 'images', 0) === decode) auxiliaries.set(id, 'preview_sink');
  }
  return { blocks, auxiliaries };
}

/**
 * A bounded legacy Krea source may contain recognized settings which the ordinary sanitizer
 * removes or replaces. Attest only this exact built-in chain, never run its original nodes.
 */
function legacyKreaBlocks(g: ActiveReviewGraph, opts: WorkflowReviewSourceOptions) {
  const blocks = new Map<number, WorkflowReviewBlockKind>();
  const auxiliaries = new Map<number, WorkflowReviewAuxiliaryRole>();
  const result = { blocks, auxiliaries };
  if (!opts.legacyKreaRemediation || g.order.length !== g.nodes.length || g.danglingLinks ||
      g.nodes.length < 4 || g.nodes.length > 6) return result;

  const target = (id: number, field: string): number | null => {
    const pair = link(g.nodes[id]?.inputs[field]);
    return pair?.[1] === 0 ? g.index.get(pair[0]) ?? null : null;
  };
  const match = (id: number | null, kind: string, keys: readonly string[]) => {
    const n = id === null ? undefined : g.nodes[id];
    return n?.class_type === kind && hasOnly(n, keys) ? n : undefined;
  };
  const outputs = g.nodes.flatMap((n, id) => n.class_type === 'SaveImage' ? [id] : []);
  if (outputs.length !== 1) return result;
  const output = outputs[0]!;
  const sink = match(output, 'SaveImage', ['images', 'filename_prefix']);
  if (!sink || (sink.inputs.filename_prefix !== undefined && typeof sink.inputs.filename_prefix !== 'string')) {
    return result;
  }
  const decode = target(output, 'images');
  if (decode === null || !match(decode, 'VAEDecode', ['samples'])) return result;
  let primary = target(decode, 'samples');
  if (primary === null) return result;

  const validSettings = (node: ComfyNodeSpec): boolean =>
    typeof node.inputs.steps === 'number' && Number.isInteger(node.inputs.steps) &&
    node.inputs.steps >= 1 && node.inputs.steps <= 150 &&
    typeof node.inputs.cfg === 'number' && Number.isFinite(node.inputs.cfg) &&
    node.inputs.cfg >= 0 && node.inputs.cfg <= 20;
  const normalized: [number, WorkflowReviewAuxiliaryRole][] = [];
  const tail = match(primary, 'KSampler', ['latent_image', 'steps', 'cfg']);
  if (tail && validSettings(tail)) {
    const first = target(primary, 'latent_image');
    if (first === null) return result;
    normalized.push([primary, 'legacy_collapsed_sampler']);
    primary = first;
  }
  const sampler = match(primary, 'KSampler', ['model', 'seed', 'steps', 'cfg']);
  if (!sampler || !validSettings(sampler) || typeof sampler.inputs.seed !== 'number' ||
      !Number.isSafeInteger(sampler.inputs.seed) || sampler.inputs.seed < 0) return result;
  let loader = target(primary, 'model');
  if (loader === null) return result;
  const lora = match(loader, 'LoraLoader', ['model', 'lora_name']);
  if (lora) {
    const name = lora.inputs.lora_name;
    if (typeof name !== 'string' || !/^[A-Za-z0-9_. -]{1,160}$/.test(name) ||
        !/\.(?:ckpt|pt|pickle)$/i.test(name) || !opts.legacyKreaRemediation.removedLoraNames.has(name)) {
      return result;
    }
    const base = target(loader, 'model');
    if (base === null) return result;
    normalized.push([loader, 'legacy_removed_lora']);
    loader = base;
  }
  const model = match(loader, 'UNETLoader', ['unet_name']);
  if (!model || (model.inputs.unet_name !== 'krea2_turbo_fp8_scaled.safetensors' &&
      model.inputs.unet_name !== 'krea2_turbo_nvfp4.safetensors')) return result;
  // No disconnected extras, unknown nodes, dangling edges, or untrusted dependencies can join this path.
  if (4 + normalized.length !== g.nodes.length) return result;
  blocks.set(loader, 'model_krea2_loader');
  blocks.set(primary, 'sampler_single_pass');
  blocks.set(decode, 'vae_unified_codec');
  blocks.set(output, 'image_output_stage');
  for (const [id, role] of normalized) auxiliaries.set(id, role);
  return result;
}

function scalars(n: ComfyNodeSpec): WorkflowReviewScalar[] {
  const out: WorkflowReviewScalar[] = [];
  for (const key of SCALAR_KEYS) {
    const value = Object.hasOwn(n.inputs, key) ? n.inputs[key] : undefined;
    if (reviewScalar(value)) out.push({ key: key as WorkflowReviewScalarKey, value });
    if (out.length === 2) break;
  }
  return out;
}

function opaqueCapsules(g: ActiveReviewGraph, known: ReadonlySet<number>): WorkflowReviewCapsule[] | null {
  const opaque = g.nodes.flatMap((_, id) => known.has(id) ? [] : [id]);
  const unseen = new Set(opaque);
  const orderSet = new Set(g.order);
  const capsules: WorkflowReviewCapsule[] = [];
  for (const root of opaque) {
    if (!unseen.delete(root)) continue;
    if (capsules.length === MAX_CAPSULES) return null;
    const component = new Set([root]);
    const pending = [root];
    while (pending.length) {
      const from = pending.pop()!;
      for (const other of [...(g.parents.get(from) ?? []), ...(g.outgoing.get(from) ?? [])]) {
        if (unseen.delete(other)) {
          component.add(other);
          pending.push(other);
        }
      }
    }
    const nodes: WorkflowReviewOpaqueNode[] = [...component].sort((a, b) => a - b).map(id => ({
      id,
      reason: !orderSet.has(id) ? 'cycle' : g.danglingAt.has(id) ? 'blocked_dependency'
        : KNOWN_CORE_NODE_CLASSES.has(g.nodes[id]!.class_type) ? 'unsupported_shape' : 'unknown_class',
      scalars: scalars(g.nodes[id]!),
    }));
    const edges: WorkflowReviewEdge[] = [];
    const boundaryEdges: WorkflowReviewEdge[] = [];
    for (const e of g.edges) {
      const a = component.has(e.from);
      const b = component.has(e.to);
      if (a && b) edges.push(e);
      else if (a || b) boundaryEdges.push(e);
    }
    capsules.push({ kind: 'passthrough_node_capsule', id: root, nodes, edges, boundaryEdges });
  }
  return capsules;
}

function opaqueOutput(g: ActiveReviewGraph, known: ReadonlySet<number>): boolean {
  const pending = g.nodes.flatMap((n, id) => ['SaveImage', 'PreviewImage'].includes(n.class_type) ? [id] : []);
  if (!pending.length) return true;
  const seen = new Set<number>();
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    if (!known.has(id) || g.danglingAt.has(id)) return true;
    for (const upstream of g.parents.get(id) ?? []) pending.push(upstream);
  }
  return false;
}

function provenance(opts: WorkflowReviewSourceOptions, graph: ActiveReviewGraph | null): WorkflowReviewProvenance {
  const c = opts.litegraph;
  return {
    selected: opts.selected, container: opts.container,
    otherPngView: opts.otherPngView ?? 'not_present',
    detail: opts.selected === 'native_workspace' ? 'not_applicable'
      : opts.selected === 'api_prompt' ? 'redacted' : c && !c.exceedsBudget ? 'redacted' : 'unavailable',
    omittedScalarValues: c?.omittedScalarValues ?? 0, omittedSourceNodes: c?.omittedSourceNodes ?? 0,
    omittedSourceLinks: c?.omittedSourceLinks ?? 0,
    sourceTopology: c && !c.exceedsBudget ? {
      scope: 'litegraph_pre_normalization',
      nodes: c.nodes.map(({ rawKey, ...meta }) => {
        const activeNode = graph?.index.get(rawKey);
        return { ...meta, ...(activeNode === undefined ? {} : { activeNode }) };
      }),
      edges: c.edges,
    } : null,
  };
}

/** Produces bounded report-only data. It cannot turn these records into an executable graph. */
export function buildWorkflowDecompileReview(
  rawGraph: ComfyPromptGraph | null,
  opts: WorkflowReviewSourceOptions,
): WorkflowDecompileReview {
  const graph = rawGraph ? indexActiveGraph(rawGraph) : null;
  const originalNodes = rawGraph ? Math.min(REVIEW_MAX_NODES + 1, Object.keys(rawGraph).length) : 0;
  const common = {
    schemaVersion: 1 as const, execution: 'inert' as const, gateMode: 'review_first' as const,
    scope: 'normalized_active_graph' as const,
  };
  const offer = provenance(opts, graph);
  const limited = (): WorkflowDecompileReview => ({
    ...common, status: 'budget_exceeded', hasOpaqueOutputDependency: true,
    counts: { nodes: originalNodes, edges: graph?.edges.length ?? 0, recognizedBlocks: 0,
      unverifiedNodes: originalNodes, danglingLinks: graph?.danglingLinks ?? 0, unresolvedNodes: 0 },
    provenance: { ...offer, detail: 'unavailable', sourceTopology: null },
    blocks: [], auxiliaryNodes: [], capsules: [],
  });
  if (opts.litegraph?.exceedsBudget || rawGraph && !graph) return limited();
  if (!graph) return { ...limited(), status: 'opaque', provenance: offer };

  const plausible = opts.legacyKreaRemediation ? legacyKreaBlocks(graph, opts) : canonicalBlocks(graph, opts);
  const known = new Set([...plausible.blocks.keys(), ...plausible.auxiliaries.keys()]);
  const capsules = opaqueCapsules(graph, known);
  if (!capsules) return limited();
  const blocks = graph.order.flatMap(node => {
    const kind = plausible.blocks.get(node);
    return kind === undefined ? [] : [{ node, kind, dependencies: [...new Set(graph.parents.get(node) ?? [])] }];
  });
  const auxiliaryNodes = graph.order.flatMap(node => {
    const role = plausible.auxiliaries.get(node);
    return role === undefined ? [] : [{ node, role }];
  });
  const unresolvedNodes = graph.nodes.length - graph.order.length;
  const incompleteSource = offer.omittedSourceNodes > 0 || offer.omittedSourceLinks > 0;
  const result: WorkflowDecompileReview = {
    ...common, provenance: offer, hasOpaqueOutputDependency: opaqueOutput(graph, known),
    blocks, auxiliaryNodes, capsules,
    status: unresolvedNodes || graph.danglingLinks || incompleteSource ? 'invalid_topology'
      : blocks.length === 0 ? 'opaque' : capsules.length ? 'partial' : 'recognized',
    counts: { nodes: graph.nodes.length, edges: graph.edges.length, recognizedBlocks: blocks.length,
      unverifiedNodes: graph.nodes.length - known.size, danglingLinks: graph.danglingLinks, unresolvedNodes },
  };
  return new TextEncoder().encode(JSON.stringify(result)).length <= MAX_REVIEW_UTF8_BYTES ? result : limited();
}
