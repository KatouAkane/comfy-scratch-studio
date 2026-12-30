import { useState } from 'react';
import { BLOCK_CATALOG, type ScratchBlockNode, type BlockParamValue } from '../../shared/index.js';
import { knobCandidates, readMacroPayload } from '../../compiler/macro-expander.js';
import type { StudioStore } from '../store/index.js';

export function MacroPackForm({store,blocks}:{store:StudioStore;blocks:ScratchBlockNode[]}) {
  const [ids,select]=useState<string[]>([]);
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState(false);
  const candidates=knobCandidates(blocks.filter(b=>ids.includes(b.id)));
  return <details className="cs-pack cs-mono">
    <summary>打包组合积木</summary>
    <form className="cs-w5" onSubmit={async e=>{
      e.preventDefault();
      const form=e.currentTarget;
      const data=new FormData(form);
      const knobs=data.getAll('knob').map(key=>candidates[Number(key)]);
      setBusy(true);
      try {
        await store.packMacro({blockIds:ids,labelZh:String(data.get('label')),exposedKnobs:knobs});
        form.reset(); select([]); setMessage(''); form.closest('details')!.open=false;
      } catch(e) { setMessage(String(e)); }
      finally {setBusy(false);}
    }}>
      <input required maxLength={64} name="label" aria-label="组合名称" placeholder="组合名称"/>
      <strong>连续选择 2~16 块</strong>
      {blocks.filter(b=>b.kind!=='hat_workflow_entry' && b.kind!=='image_output_stage').map(b=>
        <label key={b.id}><input type="checkbox" checked={ids.includes(b.id)}
          onChange={e=>select(e.target.checked?[...ids,b.id]:ids.filter(id=>id!==b.id))}/>
          {BLOCK_CATALOG[b.kind].titleZh}</label>)}
      <strong>公开 1~4 个旋钮，留空自动选择</strong>
      {candidates.map((k,i)=><label key={k.knobId}><input name="knob" value={i} type="checkbox"/>{k.labelZh}</label>)}
      <button disabled={busy}>保存并替换</button><output>{message}</output>
    </form>
  </details>;
}

export function MacroBlockControls({block,update,unpack}:{block:ScratchBlockNode;
  update:(id:string,k:string,v:BlockParamValue)=>void; unpack?:(id:string)=>void}) {
  let payload;
  try { payload=readMacroPayload(block); } catch { return <strong>组合积木快照无效</strong>; }
  return <div className="cs-w5 cs-macro-controls cs-mono">
    <div><span className="cs-my-block">内含 {payload.innerBlocks.length} 块积木</span>
      <span className="cs-my-block">MY BLOCK · 组合积木</span></div>
    {payload.exposedKnobs.map(k=>{
      const key='knob__'+k.knobId;
      const v=block.params[key]??k.defaultValue;
      return <label key={key}>{k.labelZh}
        {k.valueType==='boolean' ? <input type="checkbox" checked={!!v} onChange={e=>update(block.id,key,e.target.checked)}/> :
          <input type={k.valueType==='number'?'number':'text'} value={String(v)} min={k.min} max={k.max} step={k.step??'any'}
            onChange={e=>update(block.id,key,k.valueType==='number'?Number(e.target.value):e.target.value)}/>}
      </label>;
    })}
    <button type="button" data-action="unpack-macro" onClick={()=>unpack?.(block.id)}>原地拆开还原</button>
  </div>;
}
