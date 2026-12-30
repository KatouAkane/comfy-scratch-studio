import { creativeNodes } from '../../shared/creative-nodes.js';
import type { ComfyPromptGraph, HardwareTierId, ScratchBlockNode, ScratchWorkspaceAst } from '../../shared/index.js';

export const KNOWN_CORE_NODE_CLASSES = new Set<string>([
  ...Object.keys(creativeNodes), 'Note', 'IPAdapterUnifiedLoader', 'EmptyHunyuanLatentVideo',
  'CheckpointLoaderSimple',
  'UNETLoader',
  'UnetLoaderGGUF',
  'CLIPLoader',
  'CLIPLoaderGGUF',
  'DualCLIPLoader',
  'DualCLIPLoaderGGUF',
  'VAELoader',
  'LoraLoader',
  'LoraLoaderModelOnly',
  'CLIPTextEncode',
  'ConditioningZeroOut',
  'ConditioningCombine',
  'ConditioningSetArea',
  'EmptyLatentImage',
  'EmptySD3LatentImage',
  'KSampler',
  'KSamplerAdvanced',
  'SamplerCustom',
  'SamplerCustomAdvanced',
  'VAEDecode',
  'VAEDecodeTiled',
  'VAEEncode',
  'VAEEncodeForInpaint',
  'SetLatentNoiseMask',
  'LatentUpscale',
  'LatentUpscaleBy',
  'ImageScale',
  'ImageScaleBy',
  'UpscaleModelLoader',
  'ImageUpscaleWithModel',
  'ControlNetLoader',
  'ControlNetApply',
  'ControlNetApplyAdvanced',
  'Canny',
  'DWPreprocessor',
  'DepthAnythingV2Preprocessor',
  'AnimeLineArtPreprocessor',
  'LoadImage',
  'LoadImageMask',
  'ImageCrop',
  'ImageCompositeMasked',
  'FaceDetailer',
  'UltralyticsDetectorProvider',
  'SaveImage',
  'PreviewImage',
]);

export function mapDimensionsToTier(width: number, height: number): HardwareTierId {
  const pixels = width * height;
  if (pixels <= 1280 * 720 * 1.06) return 'safe_720p';
  if (pixels <= 1536 * 864 * 1.15) return 'balanced_864p';
  return 'high_1080p';
}

export function clampSafeDimension(raw: number, fallback: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  const clamped = Math.max(512, Math.min(1920, Math.round(raw / 8) * 8));
  return clamped;
}

export function followPromptTextUpstream(
  graph: ComfyPromptGraph,
  linkVal: unknown,
  visited = new Set<string>(),
): string | null {
  if (!Array.isArray(linkVal) || typeof linkVal[0] !== 'string') return null;
  const nodeId = linkVal[0];
  if (visited.has(nodeId)) return null;
  visited.add(nodeId);
  const node = graph[nodeId];
  if (!node) return null;
  if (node.class_type.startsWith('TextEncodeQwenImageEdit')) return String(node.inputs.prompt ?? '');
  if (node.class_type === 'CLIPTextEncode') {
    return typeof node.inputs.text === 'string' ? node.inputs.text.trim() : '';
  }
  if (node.class_type === 'ConditioningConcat') {
    return followPromptTextUpstream(graph, node.inputs.conditioning_to, visited);
  }
  if (node.class_type === 'ConditioningZeroOut') {
    return '';
  }
  if (
    node.class_type === 'ControlNetApplyAdvanced' ||
    node.class_type === 'ControlNetApply'
  ) {
    const slot = Number(linkVal[1] ?? 0);
    const branch = slot === 1 ? node.inputs.negative : (node.inputs.positive ?? node.inputs.conditioning);
    return followPromptTextUpstream(graph, branch, visited);
  }
  for (const v of Object.values(node.inputs)) {
    const found = followPromptTextUpstream(graph, v, visited);
    if (found !== null) return found;
  }
  return null;
}

export function appendBlockToWorkspaceChain(
  ast: ScratchWorkspaceAst,
  newBlock: ScratchBlockNode,
  beforeOutput = true,
): ScratchWorkspaceAst {
  const blocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  let cursorId: string | undefined = ast.rootHatId;
  const chain: string[] = [];
  const seen = new Set<string>();
  while (cursorId && blocks[cursorId] && !seen.has(cursorId)) {
    seen.add(cursorId);
    chain.push(cursorId);
    cursorId = blocks[cursorId]!.nextId;
  }

  let insertAfterId = ast.rootHatId;
  if (beforeOutput) {
    const outIdx = chain.findIndex((id) => blocks[id]?.kind === 'image_output_stage');
    if (outIdx > 0) {
      insertAfterId = chain[outIdx - 1]!;
    } else if (chain.length > 0) {
      insertAfterId = chain[chain.length - 1]!;
    }
  } else if (chain.length > 0) {
    insertAfterId = chain[chain.length - 1]!;
  }

  const prev = blocks[insertAfterId]!;
  const oldNext = prev.nextId;
  blocks[insertAfterId] = { ...prev, nextId: newBlock.id };
  blocks[newBlock.id] = {
    ...newBlock,
    ...(oldNext ? { nextId: oldNext } : {}),
  };
  return { ...ast, blocks };
}

export function insertBlockRightAfterKind(
  ast: ScratchWorkspaceAst,
  afterKinds: readonly string[],
  newBlock: ScratchBlockNode,
): ScratchWorkspaceAst {
  const blocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  let cursorId: string | undefined = ast.rootHatId;
  let targetId = ast.rootHatId;
  const seen = new Set<string>();
  while (cursorId && blocks[cursorId] && !seen.has(cursorId)) {
    seen.add(cursorId);
    if (afterKinds.includes(blocks[cursorId]!.kind)) {
      targetId = cursorId;
    }
    cursorId = blocks[cursorId]!.nextId;
  }
  const prev = blocks[targetId]!;
  const oldNext = prev.nextId;
  blocks[targetId] = { ...prev, nextId: newBlock.id };
  blocks[newBlock.id] = {
    ...newBlock,
    ...(oldNext ? { nextId: oldNext } : {}),
  };
  return { ...ast, blocks };
}
