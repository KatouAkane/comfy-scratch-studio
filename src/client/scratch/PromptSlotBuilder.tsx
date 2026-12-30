import { PromptSnippetShelf } from './PromptSnippetShelf.js';
import { useState } from 'react';
import { normalizeDanbooruTags } from '../../compiler/presets.js';
import { type ModelArch } from '../../shared/index.js';

const slots = ['主体角色','动作神态','服装器物','场景环境','光影氛围','镜头与画质'];
export function composePromptSlots(arch: ModelArch, existing: string, values: readonly string[]) {
  const parts = values.map(s=>s.trim());
  if (arch === 'illustrious') return normalizeDanbooruTags([], [existing,...parts].join(', ')).join(', ');
  const scene = parts.map((v,i) => v ? ['','，','，身着或手持','，置身于','，光影呈现','，镜头采用'][i] + v : '')
    .join('').replace(/^，/,'');
  return [existing.trim(),scene && scene + '。'].filter(Boolean).join(' ');
}
export function PromptSlotBuilder({arch, text, onApply}: {arch: ModelArch; text:string; onApply:(text:string)=>void}) {
  const [values,set] = useState(slots.map(()=>''));
  const tags = arch==='illustrious';
  return <>
  <details className="cs-w4">
    <summary>6 槽填空向导 · {tags?'英文标签':'自然语言'}</summary>
    {slots.map((label,i)=><label key={label}>{label}
      <input className="cs-well-input" placeholder={tags ? ['1girl','smile','red dress','garden','sunlight','highres'][i] : label}
        value={values[i]} onChange={e=>set(values.map((v,j)=>i===j?e.target.value:v))}/>
    </label>)}
    <button type="button" disabled={!values.some(v=>v.trim())} onClick={()=>onApply(composePromptSlots(arch,text,values))}>合并到提示词</button>
  </details>
  {!tags && <PromptSnippetShelf kind="natural" text={text} onReplace={onApply}
    onInsert={(value,prefix)=>onApply((prefix?[value,text]:[text,value]).filter(Boolean).join(', '))}/>}
  </>;
}
