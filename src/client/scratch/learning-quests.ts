import { buildPresetWorkspaceAst, type ScratchWorkspaceAst, type BlockKind, type CompileOutput, type HardwareTierId, type BlockParamValue } from '../../shared/index.js';
import { collectActiveWorkflowTopology } from '../../compiler/guardrails.js';
import { insertBlockAfter, removeBlockFromWorkspace, updateBlockParam } from '../store/workspace-ops.js';

export const quests = [
  '补上正向提示词和 512/64 分块显影，接通输出',
  '给底座挂载同架构的 LoRA 文件',
  '为左右两人填写不同的服装和发色',
  '上传参考图并将锁脸调到 0.65 至 0.80，或填写改图指令',
  '加入呼吸视差，或将 Wan 帧数调至本档安全范围',
];
export const frameLimit = (tier: HardwareTierId) =>
  ({ safe_720p: 33, balanced_864p: 49, high_1080p: 65 })[tier];

export function evaluateLearningQuests(workspace: ScratchWorkspaceAst, compiled: CompileOutput) {
  const t = collectActiveWorkflowTopology(workspace);
  const has = (kind: BlockKind) => t.activeBlocks.find(b => b.kind === kind)?.params;
  const region = has('regional_multi_subject');
  const first = String(region?.region1Prompt ?? '').trim();
  const second = String(region?.region2Prompt ?? '').trim();
  const weight = Number(has('reference_character_lock')?.weight);
  const video = has('video_motion_i2v');
  const frames = Number(video?.frameCount);
  return [
    compiled.ok && !!t.positivePrompts.some(b => String(b.params.text ?? '').trim() || b.params.tags?.toString().trim())
      && Object.values(compiled.comfyPrompt ?? {}).some(n => n.class_type === 'VAEDecodeTiled'
        && n.inputs.tile_size === 512 && n.inputs.overlap === 64),
    compiled.ok && t.loraBlocks.some(b => (b.arch === t.arch || b.arch === 'universal') &&
      !!String(b.params.loraName ?? '').trim()),
    compiled.ok && !!first && !!second && first.toLowerCase() !== second.toLowerCase(),
    compiled.ok && ((weight >= .65 && weight <= .8) || !!String(has('image_instruction_edit')?.instructionText ?? '').trim()),
    compiled.ok && (video?.engineMode === 'parallax_25d' || (video?.engineMode === 'wan_i2v'
      && frames >= 5 && frames % 4 === 1 && frames <= frameLimit(compiled.tier))),
  ];
}

export function upsertLessonBlock(ast: ScratchWorkspaceAst, kind: BlockKind,
  params: Record<string, BlockParamValue>) {
  const t = collectActiveWorkflowTopology(ast);
  const existing = t.activeBlocks.find(b => b.kind === kind);
  if (existing) {
    for (const [key, value] of Object.entries(params)) ast = updateBlockParam(ast, existing.id, key, value);
    return ast;
  }
  const anchor = kind === 'detailer_face_refine' || kind === 'video_motion_i2v' ? t.vaeBlocks[0]
    : kind === 'lora_stack_item' ? t.modelLoaders[0] : t.positivePrompts[0] ?? t.modelLoaders[0];
  const result = insertBlockAfter(ast, kind, anchor?.id ?? ast.rootHatId, {
    params, collapsed: false, arch: t.arch,
  });
  if (!result.ok) throw new Error(result.check.reasonZh);
  return result.ast;
}

export function questStart(level: number, workspaceId: string) {
  let ast = buildPresetWorkspaceAst(level === 2 ? 'delicate_brush_anime_wallpaper' : 'break_dimension_cinema_lighting',
    { workspaceId, gateMode: 'review_first' });
  if (level === 1) {
    for (const b of Object.values(ast.blocks)) {
      if (b.kind === 'prompt_positive' || b.kind === 'vae_unified_codec') ast = removeBlockFromWorkspace(ast, b.id);
    }
  }
  if (level === 2) ast = updateBlockParam(ast, 'lora_1', 'loraName', '');
  if (level === 3) ast = upsertLessonBlock(ast, 'regional_multi_subject', { region1Prompt: 'red coat, black hair' });
  if (level === 4) ast = upsertLessonBlock(ast, 'reference_character_lock', { weight: .95 });
  return ast;
}
