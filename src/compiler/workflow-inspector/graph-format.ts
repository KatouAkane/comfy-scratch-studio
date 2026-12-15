import { creativeNodes } from '../../shared/creative-nodes.js';
import type { ComfyNodeSpec, ComfyPromptGraph } from '../../shared/index.js';

import { WorkflowInspectError } from './types.js';

export function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

interface LiteGraphLinkEdge {
  readonly originId: string;
  readonly originSlot: number;
  readonly targetId: string;
  readonly targetSlot: number;
}

function parseLiteGraphLinks(rawLinks: unknown): Map<number, LiteGraphLinkEdge> {
  const linkMap = new Map<number, LiteGraphLinkEdge>();
  if (!Array.isArray(rawLinks)) return linkMap;
  for (const entry of rawLinks) {
    if (Array.isArray(entry) && entry.length >= 5) {
      const linkId = Number(entry[0]);
      const originId = String(entry[1]);
      const originSlot = Number(entry[2]) || 0;
      const targetId = String(entry[3]);
      const targetSlot = Number(entry[4]) || 0;
      if (Number.isFinite(linkId)) {
        linkMap.set(linkId, { originId, originSlot, targetId, targetSlot });
      }
    } else {
      const obj = asRecord(entry);
      if (obj && typeof obj.id === 'number') {
        linkMap.set(obj.id, {
          originId: String(obj.origin_id ?? ''),
          originSlot: Number(obj.origin_slot ?? 0) || 0,
          targetId: String(obj.target_id ?? ''),
          targetSlot: Number(obj.target_slot ?? 0) || 0,
        });
      }
    }
  }
  return linkMap;
}

function mapWidgetsForLiteGraphNode(classType: string, rawWidgets: unknown): Record<string, unknown> {
  if (rawWidgets && !Array.isArray(rawWidgets) && typeof rawWidgets === 'object') {
    return { ...(rawWidgets as Record<string, unknown>) };
  }
  const w = Array.isArray(rawWidgets) ? rawWidgets : [];
  if (Object.hasOwn(creativeNodes, classType)) {
    const widgets = creativeNodes[classType]!.inputs.split(' ').filter(x => /:(INT|FLOAT|BOOLEAN|STRING|COMBO)$/.test(x));
    return Object.fromEntries(widgets.map((field,i) => [field.split(':')[0],w[i]]));
  }
  switch (classType) {
    case 'CheckpointLoaderSimple':
      return { ckpt_name: w[0] ?? '' };
    case 'UNETLoader':
      return { unet_name: w[0] ?? '', weight_dtype: w[1] ?? 'default' };
    case 'UnetLoaderGGUF':
      return { unet_name: w[0] ?? '' };
    case 'CLIPLoader':
    case 'CLIPLoaderGGUF':
      return { clip_name: w[0] ?? '', type: w[1] ?? 'stable_diffusion' };
    case 'DualCLIPLoader':
    case 'DualCLIPLoaderGGUF':
      return { clip_name1: w[0] ?? '', clip_name2: w[1] ?? '', type: w[2] ?? 'flux' };
    case 'VAELoader':
      return { vae_name: w[0] ?? '' };
    case 'LoraLoader':
      return {
        lora_name: w[0] ?? '',
        strength_model: typeof w[1] === 'number' ? w[1] : 0.8,
        strength_clip: typeof w[2] === 'number' ? w[2] : 0.8,
      };
    case 'LoraLoaderModelOnly':
      return {
        lora_name: w[0] ?? '',
        strength_model: typeof w[1] === 'number' ? w[1] : 0.8,
        strength_clip: 0,
      };
    case 'CLIPTextEncode':
      return { text: typeof w[0] === 'string' ? w[0] : '' };
    case 'EmptyLatentImage':
    case 'EmptySD3LatentImage':
      return {
        width: typeof w[0] === 'number' ? w[0] : 1024,
        height: typeof w[1] === 'number' ? w[1] : 1024,
        batch_size: typeof w[2] === 'number' ? w[2] : 1,
      };
    case 'KSampler': {
      // ComfyUI UI LiteGraph inserts `control_after_generate` ("randomize"|"fixed"|...) at index 1!
      const hasControlWidget = typeof w[1] === 'string';
      const offset = hasControlWidget ? 1 : 0;
      return {
        seed: typeof w[0] === 'number' ? w[0] : 849201442,
        steps: typeof w[1 + offset] === 'number' ? w[1 + offset] : 20,
        cfg: typeof w[2 + offset] === 'number' ? w[2 + offset] : 7.0,
        sampler_name: typeof w[3 + offset] === 'string' ? w[3 + offset] : 'euler',
        scheduler: typeof w[4 + offset] === 'string' ? w[4 + offset] : 'normal',
        denoise: typeof w[5 + offset] === 'number' ? w[5 + offset] : 1.0,
      };
    }
    case 'KSamplerAdvanced': {
      // ["enable", noise_seed, "randomize", steps, cfg, sampler_name, scheduler, start, end, "disable"]
      const hasControlWidget = typeof w[2] === 'string';
      const offset = hasControlWidget ? 1 : 0;
      return {
        noise_seed: typeof w[1] === 'number' ? w[1] : 849201442,
        steps: typeof w[2 + offset] === 'number' ? w[2 + offset] : 20,
        cfg: typeof w[3 + offset] === 'number' ? w[3 + offset] : 7.0,
        sampler_name: typeof w[4 + offset] === 'string' ? w[4 + offset] : 'euler',
        scheduler: typeof w[5 + offset] === 'string' ? w[5 + offset] : 'normal',
      };
    }
    case 'VAEDecodeTiled':
      return {
        tile_size: typeof w[0] === 'number' ? w[0] : 512,
        overlap: typeof w[1] === 'number' ? w[1] : 64,
        ...(typeof w[2] === 'number' ? { temporal_size: w[2] } : {}),
        ...(typeof w[3] === 'number' ? { temporal_overlap: w[3] } : {}),
      };
    case 'LatentUpscale':
      return { upscale_method: w[0] ?? 'nearest-exact', width: w[1] ?? 1536, height: w[2] ?? 1536 };
    case 'LatentUpscaleBy':
    case 'ImageScaleBy':
      return { upscale_method: w[0] ?? 'lanczos', scale_by: typeof w[1] === 'number' ? w[1] : 1.5 };
    case 'UpscaleModelLoader':
      return { model_name: w[0] ?? '' };
    case 'ControlNetLoader':
      return { control_net_name: w[0] ?? '' };
    case 'ControlNetApplyAdvanced':
      return {
        strength: typeof w[0] === 'number' ? w[0] : 0.85,
        start_percent: typeof w[1] === 'number' ? w[1] : 0,
        end_percent: typeof w[2] === 'number' ? w[2] : 0.85,
      };
    case 'LoadImage':
      return { image: typeof w[0] === 'string' ? w[0] : '' };
    case 'SaveImage':
      return { filename_prefix: typeof w[0] === 'string' ? w[0] : 'ComfyScratch' };
    default:
      return {};
  }
}

/**
 * Converts a ComfyUI UI LiteGraph JSON (`{ nodes: [...], links: [...] }`) into a normalized
 * `ComfyPromptGraph`, skipping muted (`mode=2`) or bypassed (`mode=4`) UI nodes.
 */
export function convertLiteGraphToPromptGraph(uiWorkflow: Record<string, unknown>): ComfyPromptGraph {
  const rawNodes = Array.isArray(uiWorkflow.nodes) ? uiWorkflow.nodes : [];
  const linkMap = parseLiteGraphLinks(uiWorkflow.links);
  const bypassForward = new Map<string, [string, number]>();

  // Pre-pass: record bypassed (`mode=4`) first-linked-input pass-throughs
  for (const item of rawNodes) {
    const n = asRecord(item);
    if (!n) continue;
    const mode = Number(n.mode ?? 0);
    if (mode !== 4) continue;
    const nodeId = String(n.id ?? '');
    const inputsArr = Array.isArray(n.inputs) ? n.inputs : [];
    for (const inp of inputsArr) {
      const inpRec = asRecord(inp);
      const linkId = typeof inpRec?.link === 'number' ? inpRec.link : null;
      if (linkId !== null && linkMap.has(linkId)) {
        const edge = linkMap.get(linkId)!;
        bypassForward.set(nodeId, [edge.originId, edge.originSlot]);
        break;
      }
    }
  }

  const resolveUpstream = (originId: string, originSlot: number): [string, number] => {
    let curId = originId;
    let curSlot = originSlot;
    const seen = new Set<string>();
    while (bypassForward.has(curId) && !seen.has(curId)) {
      seen.add(curId);
      const next = bypassForward.get(curId)!;
      curId = next[0];
      curSlot = next[1];
    }
    return [curId, curSlot];
  };

  const graph: Record<string, ComfyNodeSpec> = {};
  const uiNoteTypes = new Set(['Note', 'MarkdownNote', 'Reroute', 'PrimitiveNode']);

  for (const item of rawNodes) {
    const n = asRecord(item);
    if (!n) continue;
    const mode = Number(n.mode ?? 0);
    if (mode === 2 || mode === 4) continue; // Muted or Bypassed
    const classType = typeof n.type === 'string' ? n.type.trim() : '';
    const nodeId = String(n.id ?? '').trim();
    if (!classType || !nodeId || uiNoteTypes.has(classType)) continue;

    const inputs: Record<string, unknown> = mapWidgetsForLiteGraphNode(classType, n.widgets_values);
    const inputsArr = Array.isArray(n.inputs) ? n.inputs : [];
    for (const inp of inputsArr) {
      const inpRec = asRecord(inp);
      const name = typeof inpRec?.name === 'string' ? inpRec.name : '';
      const linkId = typeof inpRec?.link === 'number' ? inpRec.link : null;
      if (name && linkId !== null && linkMap.has(linkId)) {
        const edge = linkMap.get(linkId)!;
        const [upId, upSlot] = resolveUpstream(edge.originId, edge.originSlot);
        inputs[name] = [upId, upSlot];
      }
    }

    graph[nodeId] = { class_type: classType, inputs };
  }

  return graph;
}

export function isScratchWorkspaceRecord(obj: Record<string, unknown>): boolean {
  return (
    obj.schemaVersion === 1 &&
    typeof obj.rootHatId === 'string' &&
    asRecord(obj.blocks) !== null
  );
}

export function tryExtractApiPromptGraph(obj: Record<string, unknown>): ComfyPromptGraph | null {
  const candidate = asRecord(obj.prompt) ?? obj;
  const entries = Object.entries(candidate);
  if (entries.length === 0) return null;
  const out: Record<string, ComfyNodeSpec> = {};
  let validNodeCount = 0;
  for (const [key, val] of entries) {
    const rec = asRecord(val);
    if (!rec || typeof rec.class_type !== 'string') continue;
    const inputs = asRecord(rec.inputs) ?? {};
    out[key] = {
      class_type: rec.class_type.trim(),
      inputs: { ...inputs },
    };
    validNodeCount += 1;
  }
  return validNodeCount > 0 ? out : null;
}
