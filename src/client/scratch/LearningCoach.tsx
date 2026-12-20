import { createContext, useContext, useMemo, type Context } from 'react';
import type { ScratchBlockNode, LearningTier } from '../../shared/index.js';
import type { StudioStore, StudioStoreSnapshot } from '../store/studio-store.js';
import { computeLiveCoachAdvisories, prescribe, symptoms, type Symptom } from './live-coach.js';
import { evaluateLearningQuests, quests, questStart } from './learning-quests.js';
import { computeWorkspaceVramLedger } from './vram-ledger.js';
import { NODE_XRAY } from './learning-copy.js';
import { UiIcon } from './UiIcons.js';

export type PanelProps = {store:StudioStore; snapshot:StudioStoreSnapshot};
export const tiers:Record<LearningTier,string> = {
  beginner_colloquial:'萌新口语',advanced_bilingual:'进阶双语 · 节点透视镜',pro_compact:'专业紧凑',
};

export function useCoachValue({store,snapshot}:PanelProps) {
  const {workspace,compiled,learningMode,jobs} = snapshot;
  const notes = useMemo(()=>learningMode ? computeLiveCoachAdvisories(workspace,compiled) : [],
    [learningMode,workspace,compiled]);
  const job = jobs.find(j=>j.workspaceId===workspace.workspaceId && (j.status==='running'||j.status==='submitting'));
  const node = job?.executingNodeId;
  const type = job?.executingClassType ?? (node && compiled.comfyPrompt?.[node]?.class_type);
  const exact = node ? compiled.nodeToBlockId?.[node] : undefined;
  const active = node && exact && (!type || compiled.comfyPrompt?.[node]?.class_type===type) ? exact
    : type && Object.keys(compiled.blockToNodeTypes ?? {}).find(id=>compiled.blockToNodeTypes?.[id]?.includes(type));
  const caption = !type ? '' : /Sampler/.test(type) ? '正在潜空间第 '+job?.progressStep+'/'+job?.totalSteps+' 步采样去噪…'
    : /Decode/.test(type) ? '正在以 512/64 分块安全解码像素…' : /Save/.test(type) ? '正在归档成图…'
    : /Loader/.test(type) ? '正在把模型装入显存…' : /Text|Conditioning/.test(type) ? '正在将提示词编码为条件特征…'
    : '正在执行 '+type+'…';
  return {store,snapshot,notes,active,caption};
}
let context: Context<ReturnType<typeof useCoachValue> | null> | undefined;
export function getCoachContext() {
  return context ??= createContext<ReturnType<typeof useCoachValue> | null>(null);
}
export function useCoach() { return useContext(getCoachContext()); }

export function BlockCoach({block}:{block:ScratchBlockNode}) {
  const coach = useCoach();
  if (!coach) return null;
  const {snapshot,store,notes,active,caption} = coach;
  const [fallback,ports] = NODE_XRAY[block.kind];
  const actual = snapshot.compiled.blockToNodeTypes?.[block.id];
  return <>
    {active===block.id && <div className="cs-w4 cs-mono">{caption}</div>}
    {snapshot.learningTier==='advanced_bilingual' && <div className="cs-w4 cs-xray" data-node-xray={block.kind}>
      {actual ? [...new Set(actual)].map(t=>t==='VAEDecodeTiled' ? t+'(512/64)' : t).join(' + ')
        : block.kind==='video_motion_i2v' && block.params.engineMode==='parallax_25d' ? '本地视差合成' : '节点参考 · '+fallback} → {ports}
    </div>}
    {notes.filter(n=>n.blockId===block.id).map(n=><div key={n.code} className="cs-w4" data-live-coach={n.code}>
      {n.message} <button type="button" onClick={()=>store.applyLesson(n.apply(snapshot.workspace),'调回推荐值')}>一键调回推荐值</button>
    </div>)}
  </>;
}

export function LearningQuestsPanel({store,snapshot,onDoctor,defaultOpen,onOpened}:PanelProps & {onDoctor:()=>void;defaultOpen?:boolean;onOpened?:()=>void}) {
  const {workspace,compiled,env,health,learningTier} = snapshot;
  const passed = evaluateLearningQuests(workspace,compiled);
  const profile = env.twinProfiles.find(p=>p.profileId===env.twinActiveProfileId);
  const hardware = health.simulatorMode==='disabled' || env.twinActiveProfileId==='mirror_host_gpu'
    ? env.report?.detectedGpu : profile;
  const v = computeWorkspaceVramLedger(workspace,{...health,...hardware});
  return <details className="cs-w4 cs-lessons" open={defaultOpen || undefined} onToggle={e => { if (e.currentTarget.open) onOpened?.(); }} onKeyDown={e=>{
    if(e.key==='Escape') e.currentTarget.open=false;
  }}>
    <summary className="cs-mono" title={hardware?.modelName ?? '默认估算 · 当前显卡与多卡兼容护栏'}><UiIcon name="graduation" size={12} /> 积木实战教学（{tiers[learningTier]}）· 已通关 {passed.filter(Boolean).length}/5 · 显存估算 {v.total.toFixed(1)} / {v.capacity.toFixed(1)} GB</summary>
    <div className="cs-coach-panel">
      <p className="cs-simple-hint" style={{margin:'0 0 6px'}}>教学过程：① 点下面任意一关「载入本关小练习」→ ② 按积木上的大白话提示和「?」小百科动手改好 → ③ 改对后自动点亮「已通过」。</p>
      <select aria-label="学习档位" value={learningTier} onChange={e=>store.setLearningTier(e.target.value as LearningTier)}>
        {Object.entries(tiers).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select>
      <button data-action="open-symptom-doctor" onClick={onDoctor}>我的图怎么崩了？</button>
      {learningTier==='advanced_bilingual' && <button onClick={()=>void store.exportNative()}>导出带中文原理便签的原生 ComfyUI 节点图 (.json)</button>}
      <div data-vram-ledger="true" className="cs-mono">
        <div className="cs-water">{Object.entries(v.segments).map(([key,value])=>
          <span key={key} title={key} style={{flex:value}}/>)}</div>
        {v.precision} · {Object.entries(v.segments).map(([k,n])=>k+' '+n.toFixed(2)+' GB').join(' / ')}
        <p>{{safe:'显存充足',swap_managed:'总量接近或超过显存，编码器用完后可换出',tight:'峰值偏高，建议降低分辨率'}[v.status]}。
          对比 FP8，GGUF Q4 可减少约一半主权重。512/64 分块限制单次解码峰值，减轻 {v.pagefile.toFixed(1)} GB 页文件压力。</p>
      </div>
      {quests.map((title,i)=><div className="cs-quest" key={title} data-passed={passed[i]}>
        <span>{passed[i]?'已通过':'第 '+(i+1)+' 关'} · {title}</span>
        <button onClick={e=>{
          store.applyLesson(questStart(i+1,workspace.workspaceId),'载入第 '+(i+1)+' 关');
          e.currentTarget.closest('details')?.removeAttribute('open');
        }}>一键载入本关残局起点</button>
      </div>)}
    </div>
  </details>;
}

export function SymptomDoctorModal({store,snapshot,close}:PanelProps & {close:()=>void}) {
  return <div className="cs-w4 cs-floating" role="dialog" aria-label="症状急救箱">
    <button onClick={close}>关闭</button>
    {(Object.keys(symptoms) as Symptom[]).map(key=>{
      const [title,why]=symptoms[key];
      return <div className="cs-quest" key={key}><span><UiIcon name="shield" size={14}/> <b>{title}</b> · {why}</span>
        <button onClick={()=>{
          try {
            store.applyLesson(prescribe(snapshot.workspace,snapshot.compiled,key),title);
            close();
          } catch(error) { store.notifyStatus(String(error)); }
        }}>应用处方</button>
      </div>;
    })}
  </div>;
}
