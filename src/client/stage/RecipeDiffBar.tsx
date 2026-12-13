import {useEffect,useState} from 'react';
import type {StudioStore} from '../store/studio-store.js';
import type {GalleryArtworkRecord} from '../../shared/types.js';
import {computeRecipeDiffItems,type RecipeSide} from './recipe-diff.js';

function useRecipe(store:StudioStore,side:RecipeSide | undefined) {
  const [record,set] = useState<GalleryArtworkRecord>();
  const id = side && 'entryId' in side && !side.workspaceSnapshot ? side.entryId : undefined;
  useEffect(()=>{
    let live=true;
    if (id) void store.fetchGalleryRecipe(id).then(value=>{if(live)set(value)},()=>{
      if(live)store.notifyStatus('完整配方不可用，仅对比摘要');
    });
    return ()=>{live=false};
  },[store,id]);
  return id && record?.entryId===id ? record : side;
}

export function RecipeDiffBar({a,b,store}:{a?:RecipeSide;b?:RecipeSide;store:StudioStore}) {
  const left=useRecipe(store,a),right=useRecipe(store,b);
  const [expanded,set]=useState('');
  const diff=left&&right?computeRecipeDiffItems(left,right):[];
  const short=(s:string)=>s.length>20?s.slice(0,19)+'…':s;
  return <div data-recipe-diff-bar="true" className="cs-w4 cs-mono cs-diff">
    {!left || !right ? '配方摘要不可用' : !diff.length ?
      (left===right || ('workspaceSnapshot' in left && left.workspaceSnapshot && 'workspaceSnapshot' in right && right.workspaceSnapshot)
        ? '配方参数一致（仅原图/成图像素对比）' : '配方摘要一致') :
      diff.map(({label,before,after})=>{
        const fmt=expanded===label?String:short;
        const tokens=(s:string)=>s==='无'?[]:s.split(/[,，]/).map(t=>t.trim()).filter(Boolean);
        const delta=(x:string,y:string)=>tokens(x).filter(t=>!tokens(y).includes(t)).join(', ');
        const removed=delta(before,after),added=delta(after,before);
        const summarize=expanded!==label && ['提示词','负向词','LoRA'].includes(label) && !!(removed || added);
        return <button key={label} title={before+' → '+after} aria-expanded={expanded===label}
          onClick={()=>set(expanded===label?'':label)}>{label} {summarize ?
            [removed && '− '+short(removed),added && '+ '+short(added)].filter(Boolean).join(' ') :
            fmt(before)+' → '+fmt(after)}</button>;
      })}
  </div>;
}
