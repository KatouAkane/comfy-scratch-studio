import type { ScratchBlockNode, ScratchWorkspaceAst } from '../shared/index.js';
import { firstLastWeights } from './motion.js';

const source = 'bunko_k1k2_v1';
const fieldKeys = ['keyframeSource', 'stageDepthGuidePath', 'stageLineartGuidePath'] as const;
const permitted = new Set([
  ...fieldKeys, ...Object.keys(firstLastWeights),
  'engineMode', 'frameBinding', 'sourceImagePath', 'endImagePath', 'width', 'height',
  'frameCount', 'fps', 'motionPrompt',
]);
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\.png$/i;
const file = (name: unknown): name is string => typeof name === 'string' &&
  name.length <= 84 && /^[a-z0-9][a-z0-9_-]{0,79}\.png(?![\s\S])/i.test(name) && !reserved.test(name);
const prohibited = /banana[\s_.-]*3|image[\s_-]*generator|\.vrm\b|\bvroid\b|(?:head|neck)[\s_-]*(?:cut|paste|swap|composite)|paste.{0,16}head|(?:颈部|脖子|肩膀).{0,8}(?:抠头|拼贴|贴头)|抠头(?:贴肩|拼贴)?/iu;

function requireBinding(condition: unknown): asserts condition {
  if (!condition) throw new Error('Bunko K1/K2 原画、双导轨或高档审阅绑定无效');
}

/**
 * Validate opt-in Bunko metadata without reading any named assets.
 * Stage rails are review references; they are never emitted to the Wan graph.
 */
export function findBunkoDualKeyframeMotion(workspace: ScratchWorkspaceAst): ScratchBlockNode | undefined {
  const tagged = Object.values(workspace.blocks).filter(block =>
    fieldKeys.some(key => Object.hasOwn(block.params, key)));
  if (!tagged.length) return undefined;
  requireBinding(tagged.length === 1 && workspace.gateMode === 'review_first' &&
    workspace.detachedRootIds.length === 0);
  const block = tagged[0]!;
  const p = block.params;
  const hat = workspace.blocks[workspace.rootHatId];
  requireBinding(hat?.params.gateMode === 'review_first' && hat.params.tier === 'high_1080p' &&
    block.kind === 'video_motion_i2v' && !block.disabled && p.keyframeSource === source &&
    p.engineMode === 'wan_i2v' && p.frameBinding === 'first_last' &&
    Object.keys(p).every(key => permitted.has(key)) &&
    Object.entries(firstLastWeights).every(([key, name]) => p[key] === name));
  const ids = new Set<string>();
  let next: string | undefined = workspace.rootHatId;
  while (next !== undefined) {
    requireBinding(Object.hasOwn(workspace.blocks, next) && !ids.has(next));
    ids.add(next);
    next = workspace.blocks[next]!.nextId;
  }
  requireBinding(ids.has(block.id) && ids.size === Object.keys(workspace.blocks).length &&
    Object.values(workspace.blocks).filter(b => b.kind === 'video_motion_i2v').length === 1);
  requireBinding((p.width === 1280 && p.height === 720 || p.width === 720 && p.height === 1280) &&
    typeof p.frameCount === 'number' && Number.isSafeInteger(p.frameCount) &&
    p.frameCount >= 9 && p.frameCount <= 65 && p.frameCount % 4 === 1 &&
    typeof p.fps === 'number' && Number.isSafeInteger(p.fps) && p.fps >= 1 && p.fps <= 60);
  const hasDepth = Object.hasOwn(p, 'stageDepthGuidePath');
  const hasLineart = Object.hasOwn(p, 'stageLineartGuidePath');
  requireBinding(hasDepth === hasLineart);
  const names = [p.sourceImagePath, p.endImagePath,
    ...(hasDepth ? [p.stageDepthGuidePath, p.stageLineartGuidePath] : [])];
  requireBinding(names.every(file) && new Set(names.map(name => name.toLowerCase())).size === names.length);
  requireBinding(typeof p.motionPrompt === 'string' && [...p.motionPrompt].length <= 2048 &&
    !/[/\\:\x00-\x1f\x7f\uD800-\uDFFF]/u.test(p.motionPrompt) &&
    !prohibited.test([workspace.title, p.motionPrompt, ...names].join(' ').normalize('NFKC')));
  return block;
}
