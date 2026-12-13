import type { ScratchWorkspaceAst, CompileOutput, ScratchBlockNode } from '../../shared/index.js';
import { collectActiveWorkflowTopology } from '../../compiler/guardrails.js';
import { updateBlockParam } from '../store/workspace-ops.js';
import { upsertLessonBlock } from './learning-quests.js';

export function computeLiveCoachAdvisories(workspace: ScratchWorkspaceAst, compiled: CompileOutput) {
  const t = collectActiveWorkflowTopology(workspace);
  const notes: { blockId: string; code: string; message: string; apply: (ast: ScratchWorkspaceAst) => ScratchWorkspaceAst }[] = [];
  function recommend(block: ScratchBlockNode, key: string, value: number, message: string) {
    notes.push({ blockId: block.id, code: key, message: message + '，建议 ' + value,
      apply: ast => updateBlockParam(ast, block.id, key, value) });
  }
  const s = t.singleSamplers[0];
  const illustrious = compiled.arch === 'illustrious';
  const schnell = t.modelLoaders[0]?.params.fluxVariant === 'schnell';
  if (s) {
    const steps = Number(s.params.steps);
    const cfg = Number(s.params.cfg);
    const [low, high, target] = illustrious ? [16,40,28] as const : schnell ? [1,8,4] as const
      : compiled.arch === 'krea2' ? [6,18,12] as const : [0,Infinity,20] as const;
    if (steps < low || steps > high) recommend(s,'steps',target,steps < low ? '细节还没展开' : '继续加步会变慢，细节提升有限');
    if (illustrious && (cfg > 8.5 || cfg < 3.5)) recommend(s,'cfg',6,cfg > 8.5 ? '颜色容易焦糊' : '画面容易发灰');
    const source = t.img2imgBlocks[0] ?? (t.inpaintBlocks.length ? s : undefined);
    const amount = Number(source?.params.denoise);
    if (source && (amount > .88 || amount < .2)) recommend(source,'denoise',.55,amount > .88 ? '原图可能被重画' : '几乎看不出改动');
  }
  const layers = t.loraBlocks.filter(b => b.params.loraName);
  const sum = layers.reduce((v,b) => v + Math.abs(Number(b.params.strengthModel)), 0);
  if (layers.length > 1 && sum > 1.5) notes.push({
    blockId: layers[0]!.id, code: 'lora', message: '多层 LoRA 叠加过重，五官可能变形。按比例降至 1.5',
    apply: ast => layers.reduce((next,b) => {
      for (const key of ['strengthModel','strengthClip']) {
        if (typeof b.params[key] === 'number') next = updateBlockParam(next,b.id,key,b.params[key] * (1.5 / sum));
      }
      return next;
    },ast),
  });
  for (const b of t.activeBlocks) if (b.kind === 'reference_character_lock' && Number(b.params.weight) > .88)
    recommend(b,'weight',.72,'锁得太紧，表情会僵硬');
  return notes;
}

export const symptoms = {
  hands: ['手指扭曲或多指','手部结构容易混在一起。补充手部负向词，CFG 为 1 时建议在舞台选修手重绘。'],
  face: ['远景五官模糊','脸部占用像素太少。只做快速高清锐化，保持单遍采样。'],
  colors: ['两人发色串色','同一句描述作用在整张图上。给左右人物各分一块区域。'],
  burned: ['过曝或对比焦糊','提示词或风格叠加过强。降低偏高的 CFG 和 LoRA 权重。'],
  seams: ['局部重绘有接缝','重画幅度过大或边缘太硬。使用 16 px 羽化和适中重绘幅度。'],
  motion: ['微动效太慢','视频时序占用显存。切换到零显存呼吸视差。'],
} as const;
export type Symptom = keyof typeof symptoms;

export function prescribe(ast: ScratchWorkspaceAst, compiled: CompileOutput, symptom: Symptom) {
  const t = collectActiveWorkflowTopology(ast);
  switch (symptom) {
    case 'hands': {
      const neg = t.negativePrompts[0];
      const handTags = ['bad hands','extra fingers','fused fingers'];
      if (compiled.arch === 'illustrious') {
        const cur = Array.isArray(neg?.params.tags) && neg.params.tags.length > 0
          ? neg.params.tags.map(v => String(v).trim()).filter(Boolean)
          : String(neg?.params.text ?? '').split(/,\s*/).map(v => v.trim()).filter(Boolean);
        return upsertLessonBlock(ast,'prompt_negative',{ tags: [...new Set([...cur, ...handTags])] });
      }
      const text = String(neg?.params.text ?? '');
      return upsertLessonBlock(ast,'prompt_negative',{ text: [...new Set([...text.split(/,\s*/), ...handTags])].filter(Boolean).join(', ') });
    }
    case 'face': return upsertLessonBlock(ast,'detailer_face_refine',{ engineMode:'zero_sampler_enhance' });
    case 'colors': {
      const p = t.activeBlocks.find(b=>b.kind==='regional_multi_subject')?.params;
      return upsertLessonBlock(ast,'regional_multi_subject',{layoutMode:'left_right',
        region1Prompt:p?.region1Prompt || 'red jacket, dark hair', region2Prompt:p?.region2Prompt || 'blue jacket, silver hair'});
    }
    case 'burned': {
      const s = t.singleSamplers[0];
      const cfg = compiled.arch === 'illustrious' ? 6 : 1;
      if (s && Number(s.params.cfg) > cfg) ast = updateBlockParam(ast,s.id,'cfg',cfg);
      return computeLiveCoachAdvisories(ast, compiled).find(a=>a.code==='lora')?.apply(ast) ?? ast;
    }
    case 'seams': {
      ast = upsertLessonBlock(ast,'image_load_inpaint_mask',{featherPx:16});
      return t.singleSamplers[0] ? updateBlockParam(ast,t.singleSamplers[0].id,'denoise',.55) : ast;
    }
    case 'motion': return upsertLessonBlock(ast,'video_motion_i2v',{engineMode:'parallax_25d',motionPreset:'gentle_breath',frameCount:33});
  }
}
