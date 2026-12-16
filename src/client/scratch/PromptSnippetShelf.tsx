import React, { useContext, useMemo, useRef, useState } from 'react';
import { PROMPT_SNIPPET_KINDS, findPromptConflicts, removePromptConflictToken,
  type PromptSnippet, type PromptSnippetKind } from '../../shared/prompt-snippets.js';
import type { StudioStore } from '../store/index.js';

const kinds = {tags:'标签组', style:'画风前缀', negative:'负向避坑', natural:'摄影模板'};
const valid = (value:unknown):value is PromptSnippet => {
  if (!value || typeof value!=='object') return false;
  const row = value as Partial<PromptSnippet>;
  return typeof row.id==='string' && !!row.id && typeof row.labelZh==='string' &&
    typeof row.english==='string' && typeof row.chinese==='string' && !!row.kind &&
    PROMPT_SNIPPET_KINDS.includes(row.kind);
};

interface ShelfState {
  readonly rows: readonly PromptSnippet[];
  readonly pending: boolean;
  readonly message: string;
  act(action:'list'|'delete'|'save', body?:Record<string,unknown>):Promise<boolean>;
}
let context:React.Context<ShelfState|null>|undefined;
function shelfContext() {
  return context ??= React.createContext<ShelfState|null>(null);
}

/** Scope data and pending writes to one active canvas; don't poll closed editors. */
export function PromptLibrary({store,children}:{store:StudioStore; children:React.ReactNode}) {
  const [rows,setRows] = useState<readonly PromptSnippet[]>([]);
  const [pending,busy] = useState(false);
  const [message,tell] = useState('');
  const locked = useRef(false);
  const Shelf = shelfContext();
  async function act(action:'list'|'delete'|'save', body:Record<string,unknown>={}) {
    if (locked.current) return false;
    locked.current=true; busy(true); tell('正在读取本地收藏…');
    try {
      const result:unknown = await store.studioAction('presets/snippets/'+action,body);
      if (!result || typeof result!=='object' || !('ok' in result) || result.ok!==true) throw Error('response');
      if (action==='list' && 'snippets' in result && Array.isArray(result.snippets) && result.snippets.every(valid)) {
        setRows(result.snippets); tell(result.snippets.length+' 条本地收藏');
      } else if (action==='save' && 'snippet' in result && valid(result.snippet)) {
        const row=result.snippet;
        setRows(old=>[row,...old.filter(s=>s.id!==row.id)]); tell('已保存：'+row.labelZh);
      } else if (action==='delete' && 'deleted' in result && typeof result.deleted==='boolean') {
        setRows(old=>old.filter(s=>s.id!==body.id)); tell(result.deleted?'已移除收藏':'收藏已不存在');
      } else throw Error('schema');
      return true;
    } catch {
      tell('无法确认本地收藏状态。请刷新后核对，草稿不会清空。'); return false;
    } finally {locked.current=false; busy(false);}
  }
  return <Shelf.Provider value={{rows,pending,message,act}}>{children}</Shelf.Provider>;
}

interface Props {
  text:string;
  kind:PromptSnippetKind;
  onReplace:(next:string)=>void;
  onInsert:(value:string, prefix:boolean)=>void;
}
export function PromptSnippetShelf({text,kind,onReplace,onInsert}:Props) {
  const shelf = useContext(shelfContext());
  const conflicts = useMemo(()=>findPromptConflicts(text),[text]);
  const [open,setOpen] = useState(false);
  return <div className="cs-w4" onPointerDown={e=>e.stopPropagation()}>
    {conflicts.map(({group,labelZh,tokens},index)=><div key={group+index} data-snippet-warning={group}>
      <mark style={{color:'#412605',background:'#ffe19b'}}>{labelZh}，可以保留或任选一项移除</mark>
      {tokens.map(token=><button key={token.start} type="button" onClick={()=>{
        const next = removePromptConflictToken(text,token);
        if (next!==text) onReplace(next);
      }}>移除 {token.text}</button>)}
    </div>)}
    {shelf && <details data-snippet-library={kind} onToggle={e=>{
      const next=e.currentTarget.open;
      setOpen(next);
      if (next) void shelf.act('list');
    }}>
      <summary>中英片段与画风收藏</summary>
      {open && <ShelfEditor shelf={shelf} text={text} kind={kind} onInsert={onInsert}/>}
    </details>}
  </div>;
}

function ShelfEditor({shelf,text,kind,onInsert}:Pick<Props,'text'|'kind'|'onInsert'>&{shelf:ShelfState}) {
  const {rows,pending,message,act} = shelf;
  const [query,search] = useState('');
  const [removing,remove] = useState<string>();
  const [labelZh,label] = useState('');
  const [english,en] = useState('');
  const [chinese,zh] = useState('');
  const [category,choose] = useState(kind);
  const filtered = rows.filter(s=>[s.labelZh,s.english,s.chinese,kinds[s.kind]].join(' ')
    .toLowerCase().includes(query.trim().toLowerCase()));
  const save = async()=>{
    if (await act('save',{labelZh:labelZh.trim(),english:english.trim(),chinese:chinese.trim(),kind:category})) {
      label('');en('');zh('');search('');
    }
  };
  return <div aria-busy={pending}>
    <label>搜索<input value={query} placeholder="名称、片段、类别" onChange={e=>search(e.currentTarget.value)}/></label>
    <button type="button" disabled={pending} onClick={()=>{remove(undefined);void act('list');}}>刷新收藏</button>
    <output role="status">{message}</output>
    <div style={{maxHeight:206,overflow:'auto'}}>
      {filtered.map(row=><div key={row.id} style={{marginBlock:8}}>
        <strong>{row.labelZh} · {kinds[row.kind]}</strong>
        {([['英文',row.english],['中文',row.chinese]] as const).map(([lang,value])=>value && <div key={lang}>
          <button type="button" onClick={()=>onInsert(value,row.kind==='style')}>
            {row.kind==='style'?'前置':'插入'}{lang}</button> <bdi>{value}</bdi>
        </div>)}
        {removing===row.id ? <>
          <button type="button" disabled={pending} onClick={()=>remove(undefined)}>取消</button>
          <button type="button" disabled={pending} onClick={()=>{remove(undefined);void act('delete',{id:row.id});}}>
            确认移除「{row.labelZh}」</button>
        </> : <button type="button" disabled={pending} onClick={()=>remove(row.id)}>移除收藏</button>}
      </div>)}
    </div>
    <details>
      <summary>收藏新片段</summary>
      <fieldset disabled={pending} style={{minWidth:0,border:0,padding:0}}>
        <label>名称<input maxLength={80} value={labelZh} onChange={e=>label(e.currentTarget.value)}/></label>
        <label>类别<select value={category} onChange={e=>choose(e.currentTarget.value as PromptSnippetKind)}>
          {PROMPT_SNIPPET_KINDS.map(id=><option key={id} value={id}>{kinds[id]}</option>)}
        </select></label>
        <label>英文<textarea maxLength={768} value={english} onChange={e=>en(e.currentTarget.value)}/></label>
        <label>中文<textarea maxLength={768} value={chinese} onChange={e=>zh(e.currentTarget.value)}/></label>
        <button type="button" disabled={!text.trim() || text.length>768} onClick={()=>en(text)}>用当前提示词填英文</button>
        <button type="button" disabled={!text.trim() || text.length>768} onClick={()=>zh(text)}>用当前提示词填中文</button>
        <small>任填一种语言，每种最多 768 字。</small>
        <button type="button" disabled={!labelZh.trim() || !(english.trim()||chinese.trim()) || rows.length>=128}
          onClick={()=>void save()}>{rows.length>=128?'已满 128 条':'保存到本地'}</button>
      </fieldset>
    </details>
  </div>;
}
