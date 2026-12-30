import {useEffect, useRef, useState} from 'react';
import { BLOCK_CATALOG, type ModelArch, type BlockKind, type LearningTier } from '../../shared/index.js';
import {getActiveChainIds} from '../store/workspace-ops.js';
import {BLOCK_LEARNING_COPY,NODE_XRAY} from './learning-copy.js';
import {tiers, type PanelProps} from './LearningCoach.js';

const commands = {
  ...tiers,
  recipe: '导出 .csrecipe.json 配方',
  templates: '打开模板库',
  import_workflow: '导入外部工作流 (.png / .json)',
  gallery: '打开作品画廊',
  lora: '搜索 / 挂载 LoRA',
  train: '打开 LoRA 炼丹工坊',
  sweep: '打开批量对比 / X-Y 网格',
  env: '打开环境与系统设置',
  toggle_mode: '切换简易模式 / 积木模式',
  focus_canvas: '专注画布模式 (Ctrl+`)',
  purge_vram: '立即释放显存 (/free)',
  undo: '撤销上一步 (Ctrl+Z)',
  redo: '重做 (Ctrl+Y)',
  doctor: '打开症状急救箱',
  native: '导出原生 LiteGraph JSON',
  shot: '新建分镜 Tab',
  workshop: '设定卡与漫格卡点 · BPM 工坊',
};
export function searchCommands(query:string,arch: ModelArch,fluxVariant?:string) {
  const q = query.toLowerCase().replace(/\s/g,'');
  function score(field:string) {
    const s = field.toLowerCase().replace(/\s/g,'');
    if (!q || q===s) return 0;
    if (s.includes(q)) return 1+s.indexOf(q);
    let i=0;
    for (const c of q) {
      const j=s.indexOf(c,i);
      if (j<0) return Infinity;
      i=j+1;
    }
    return 100+i;
  }
  const choices = Object.values(BLOCK_CATALOG).map(b=>{
    const name=BLOCK_LEARNING_COPY[b.kind].nicknameZh;
    const nodes=NODE_XRAY[b.kind][0];
    const incompatible = arch!=='universal' && ((b.defaultArch!=='universal' && b.defaultArch!==arch)
      || (b.kind==='image_instruction_edit' && (arch==='illustrious' || (arch==='flux' && fluxVariant!=='kontext'))));
    return {key:String(b.kind),label:b.titleZh+' · '+name,detail:nodes,
      reason:incompatible ? (b.kind==='image_instruction_edit'?'Krea 2 / Flux Kontext':b.defaultArch)+' · 仅放草稿' : '',
      rank:Math.min(...[name,b.titleZh,b.titleEn,b.subtitleZh,BLOCK_LEARNING_COPY[b.kind].tipsZh.join(' '),b.kind,nodes,...nodes.split(/ [+/] /)].map(score))};
  });
  for (const [key,label] of Object.entries(commands)) choices.push({key,label,detail:'工作台',reason:'',rank:score(label)});
  for (const [key,alias] of Object.entries({pose:'OpenPose 摆姿',regions:'分区对齐',camera:'机位罗盘'})) {
    const label='构图导演板 · '+alias;
    choices.push({key:'director:'+key,label,detail:'工作台',reason:'',rank:Math.min(score(label),score(alias),score(alias.split(' ').at(-1)!))});
  }
  return choices.filter(b=>Number.isFinite(b.rank)).sort((a,b)=>a.rank-b.rank);
}

export function CommandPaletteModal({store,snapshot,close,doctor,director,workshop,onOpenTemplates,onToggleViewMode,onToggleFocusCanvas}:PanelProps & {
  workshop?:()=>void;
  close:()=>void;doctor:()=>void;director?:(tab:'pose'|'regions'|'camera')=>void;
  onOpenTemplates?:()=>void;
  onToggleViewMode?:()=>void;
  onToggleFocusCanvas?:()=>void;
}) {
  const [query,setQuery]=useState('');
  const [cursor,setCursor]=useState(0);
  const list=useRef<HTMLDivElement>(null);
  const {workspace,compiled}=snapshot;
  const loader=getActiveChainIds(workspace).map(id=>workspace.blocks[id]).find(b=>b?.kind==='model_flux_loader');
  const choices=searchCommands(query,compiled.arch,String(loader?.params.fluxVariant)).filter(x=>x.key!=='macro_custom_group');
  for (const m of snapshot.customMacros??[]) if (('自制组合积木 '+m.labelZh).toLowerCase().includes(query.toLowerCase()))
    choices.unshift({key:'macro:'+m.macroId,label:m.labelZh,detail:m.summaryZh,reason:'',rank:0});
  useEffect(()=>{list.current?.children[cursor]?.scrollIntoView({block:'nearest'});},[cursor]);
  function run(i:number) {
    const item=choices[i];
    if (!item) return;
    const {key,reason}=item;
    if (key.startsWith('macro:')) store.insertMacro(key.slice(6));
    else if (key in tiers) store.setLearningTier(key as LearningTier);
    else if (key.startsWith('director:')) director?.(key.slice(9) as 'pose'|'regions'|'camera');
    else if (key==='doctor') doctor();
    else if (key==='workshop') workshop?.();
    else if (key==='recipe') void store.recipe();
    else if (key==='templates') onOpenTemplates?.();
    else if (key==='import_workflow') store.openWorkflowDoctorDrawer();
    else if (key==='gallery') store.openGalleryDrawer();
    else if (key==='lora') store.openLoraDrawer();
    else if (key==='train') store.openTrainingDrawer();
    else if (key==='sweep') store.openSweepDrawer('xy_grid');
    else if (key==='env') store.openEnvDrawer();
    else if (key==='toggle_mode') onToggleViewMode?.();
    else if (key==='focus_canvas') onToggleFocusCanvas?.();
    else if (key==='purge_vram') void store.purgeVramNow();
    else if (key==='undo') store.undo();
    else if (key==='redo') store.redo();
    else if (key==='native') void store.exportNative();
    else if (key==='shot') void store.manageStoryboard('create');
    else {
      const kind=key as BlockKind;
      const chain=getActiveChainIds(workspace).map(id=>workspace.blocks[id]!);
      const spec=BLOCK_CATALOG[kind];
      const existing=chain.find(b=>b.kind===kind);
      if (reason) store.addDetachedBlock(kind);
      else if (existing && !['lora_stack_item','image_pixel_upscale','controlnet_guidance'].includes(kind)) {
        store.selectBlock(existing.id);
        store.notifyStatus('主链已有该积木，已选中');
      } else {
        const preferred=kind==='lora_stack_item'?'model':kind==='prompt_positive'?'lora':kind==='vae_unified_codec'?'sampler':'conditioning';
        const anchor=[...chain].reverse().find(b=>b.category===preferred && b.kind!=='image_output_stage')
          ?? [...chain].reverse().find(b=>BLOCK_CATALOG[b.kind].hasBottomTab);
        const arch=spec.defaultArch==='universal' ? compiled.arch : spec.defaultArch;
        store.addBlockAfter(kind,kind==='image_output_stage'?chain.at(-1)!.id:anchor?.id ?? workspace.rootHatId,{arch,collapsed:false});
      }
    }
    close();
  }
  return <div role="dialog" aria-label="搜索积木" className="cs-w4 cs-floating" data-command-palette="true">
    <button onClick={close}>关闭</button>
    <input autoFocus placeholder="中文、昵称或原生节点名" value={query} onChange={e=>{setQuery(e.target.value);setCursor(0)}}
      onKeyDown={e=>{
        if (e.nativeEvent.isComposing) return;
        if (e.key==='Enter') run(cursor);
        else if (e.key==='Escape') close();
        else if (['ArrowUp','ArrowDown'].includes(e.key) && choices.length)
          setCursor((cursor+(e.key==='ArrowUp'?-1:1)+choices.length)%choices.length);
        else return;
        e.preventDefault();e.stopPropagation();
      }}/>
    <div ref={list}>{choices.map((choice,i)=><button key={choice.key} className="cs-command" aria-pressed={i===cursor}
      onClick={()=>run(i)}>{choice.label} <small>{choice.detail}</small> <b>{choice.reason}</b></button>)}</div>
    {!choices.length && '没有匹配项'}
    <div className="cs-cmd-shortcuts" aria-hidden="true">
      <span><kbd>Ctrl+K</kbd> 命令面板</span>
      <span><kbd>Ctrl+Enter</kbd> 出图</span>
      <span><kbd>Esc</kbd> 中止/关闭</span>
      <span><kbd>Ctrl+`</kbd> 专注画布</span>
    </div>
  </div>;
}
