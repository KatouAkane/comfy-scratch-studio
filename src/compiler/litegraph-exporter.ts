import { expandCustomMacroGroups } from './macro-expander.js';
import { creativeNodes } from '../shared/creative-nodes.js';
import type { ScratchWorkspaceAst } from '../shared/index.js';
import { compileWorkspaceAst } from './compile.js';

const OUTPUT_TYPES: Record<string, string[]> = {
  ...Object.fromEntries(Object.entries(creativeNodes).map(([name, n]) => [name, n.output])),
  EmptySD3LatentImage: ['LATENT'],
  CheckpointLoaderSimple: ['MODEL', 'CLIP', 'VAE'],
  UNETLoader: ['MODEL'], UnetLoaderGGUF: ['MODEL'],
  CLIPLoader: ['CLIP'], CLIPLoaderGGUF: ['CLIP'], VAELoader: ['VAE'],
  LoraLoader: ['MODEL', 'CLIP'], CLIPTextEncode: ['CONDITIONING'],
  ConditioningZeroOut: ['CONDITIONING'], ControlNetLoader: ['CONTROL_NET'],
  ControlNetApplyAdvanced: ['CONDITIONING', 'CONDITIONING'],
  EmptyLatentImage: ['LATENT'], VAEEncode: ['LATENT'], VAEEncodeForInpaint: ['LATENT'],
  KSampler: ['LATENT'], LoadImage: ['IMAGE', 'MASK'], LoadImageMask: ['MASK'],
  SolidMask: ['MASK'], FeatherMask: ['MASK'], UpscaleModelLoader: ['UPSCALE_MODEL'],
  UltralyticsDetectorProvider: ['BBOX_DETECTOR', 'SEGM_DETECTOR'],
  DetailerAdvancedOptionsHook: ['DETAILER_HOOK'],
  FaceDetailer: ['IMAGE', 'IMAGE', 'IMAGE', 'MASK', 'DETAILER_PIPE', 'IMAGE'],
  DWPreprocessor: ['IMAGE', 'POSE_KEYPOINT'], SaveImage: [],
};

function lesson(type: string, krea: boolean): [string, string?] {
  const creative = creativeNodes[type];
  if (creative) return [creative.title,creative.note];
  switch (type) {
    case 'CheckpointLoaderSimple':
    case 'UNETLoader':
    case 'UnetLoaderGGUF':
      return ['模型底座', '底座决定画风和模型架构。请选择与它匹配的文本编码器、VAE 和 LoRA。'];
    case 'CLIPTextEncode':
      return ['提示词', '将提示词编码成采样条件。正向描述想画的内容，负向描述需要排除的特征。'];
    case 'KSampler':
      return ['采样器', '固定种子便于对照。保底档和中档只采样一遍，避免重复采样拖慢速度和增加死锁风险。'
        + (krea ? ' Krea 2 Turbo 将 CFG 锁为 1.0，避免大遮罩重绘死锁。' : '')];
    case 'VAEDecodeTiled':
      return ['分块解码', 'VAE 把潜空间还原为像素。RX 9070 XT 固定分块和重叠为 512/64，避免 256/48 触发 HIP 静默死锁。'];
    case 'LoraLoader': return ['风格与角色'];
    case 'SaveImage': return ['保存成图'];
    case 'EmptyLatentImage': return ['画幅尺寸'];
    default: return [/Loader/.test(type) ? '加载组件' : '图像与条件处理'];
  }
}

type Link = [number, number, number, number, number, string];
interface NativeNode {
  id: number;
  type: string;
  pos: [number, number];
  size: [number, number];
  order: number;
  flags: Record<string, boolean>;
  mode: number;
  properties: Record<string, string>;
  inputs: { name: string; type: string; link: number }[];
  outputs: { name: string; type: string; links: number[]; slot_index: number }[];
  widgets_values: unknown[];
}

/** Compiler emits numeric IDs in dependency order. Lay out each layer independently. */
export function exportAnnotatedLiteGraphJson(workspace: ScratchWorkspaceAst) {
  const expanded = expandCustomMacroGroups(workspace);
  if (expanded.diagnostics.length) throw Error(expanded.diagnostics[0]!.messageZh);
  workspace = expanded.workspace;
  const compiled = compileWorkspaceAst(workspace);
  if (!compiled.ok || !compiled.comfyPrompt) throw new Error(compiled.summaryZh);
  const graph = compiled.comfyPrompt;
  const nodes: NativeNode[] = [];
  const links: Link[] = [];
  const groups: { title: string; bounding: number[]; color: string; font_size: number }[] = [];
  const previous = new Map<number, { depth: number; node: NativeNode }>();
  const bottom = new Map<number, number>();
  let lastId = Math.max(...Object.keys(graph).map(Number));

  for (const [key, spec] of Object.entries(graph)) {
    const id = Number(key);
    const type = spec.class_type;
    const inputs: NativeNode['inputs'] = [];
    const widgets: unknown[] = [];
    let depth = 0;
    for (const [name, value] of Object.entries(spec.inputs)) {
      if (!Array.isArray(value)) {
        widgets.push(value);
        if (name === 'seed') widgets.push('fixed');
        continue;
      }
      const source = Number(value[0]);
      const slot = Number(value[1]);
      const upstream = previous.get(source);
      const output = upstream?.node.outputs[slot];
      if (!upstream || !output) throw new Error('无法解析上游节点 ' + source);
      depth = Math.max(depth, upstream.depth + 1);
      const link = links.length + 1;
      links.push([link, source, slot, id, inputs.length, output.type]);
      output.links.push(link);
      inputs.push({ name, type: output.type, link });
    }
    const [title, note] = lesson(type, compiled.arch === 'krea2');
    const x = 80 + depth * 460;
    const y = bottom.get(depth) ?? 100;
    const height = Math.max(190, 70 + (widgets.length + inputs.length) * 26);
    const node: NativeNode = {
      id, type, pos: [x, y], size: [360, height], order: nodes.length, mode: 0, flags: {},
      properties: { 'Node name for S&R': type }, inputs, widgets_values: widgets,
      outputs: (OUTPUT_TYPES[type] ?? ['IMAGE']).map((name, slot_index) => ({
        name, type: name, links: [], slot_index,
      })),
    };
    previous.set(id, { depth, node });
    nodes.push(node);
    if (note) {
      nodes.push({
        id: ++lastId, type: 'Note', pos: [x, y + height + 56], size: [360, 120],
        order: nodes.length, flags: {}, mode: 0, inputs: [], outputs: [],
        properties: {}, widgets_values: [note],
      });
    }
    const groupHeight = height + (note ? 176 : 0) + 100;
    groups.push({ title, bounding: [x - 24, y - 76, 408, groupHeight], color: '#426883', font_size: 22 });
    bottom.set(depth, y + groupHeight + 36);
  }
  return { last_node_id: lastId, last_link_id: links.length, nodes, links, groups, config: {}, extra: {}, version: 0.4 };
}
