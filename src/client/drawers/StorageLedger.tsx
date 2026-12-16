import { useEffect, useRef, useState } from 'react';
import type { ModelStorageEntry, ModelStoragePlan, ModelStorageResult, ModelStorageScan,
  ModelStorageStatus } from '../../shared/model-storage.js';
import type { StudioStore } from '../store/index.js';

const labels = {curated:'精选清单匹配', external:'外部资源', duplicate:'重复权重',
  orphan:'孤立文件', partial:'下载残片'} satisfies Record<ModelStorageStatus,string>;
const roots = {installation:'安装目录', shared:'共享目录'};
const displayPath = (path:string) => path.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
  c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
const amount = (n:number) => n.toLocaleString('zh-CN') + ' B';
const operation = (a:ModelStorageEntry['action']) => a === 'archive' ? '校验并归档' : '清理';
const isBytes = (n:unknown):n is number => typeof n==='number' && Number.isSafeInteger(n) && n>=0;
const record = (x:unknown):x is Record<string,unknown> => !!x && typeof x==='object' && !Array.isArray(x);
const isEntry = (e:unknown):e is ModelStorageEntry => record(e) && typeof e.id==='string' && !!e.id &&
  (e.root==='installation' || e.root==='shared') && typeof e.relativePath==='string' && !!e.relativePath &&
  isBytes(e.bytes) && typeof e.category==='string' && typeof e.status==='string' && Object.hasOwn(labels,e.status) &&
  (e.action===null || (e.action==='cleanup' && e.root==='shared' && (e.status==='orphan'||e.status==='partial')) ||
    (e.action==='archive' && e.root==='installation' && e.bytes>0 && (e.status==='external'||e.status==='curated')));
const isScan = (x:unknown):x is ModelStorageScan => record(x) && x.ok===true && isBytes(x.totalBytes) &&
  Array.isArray(x.entries) && x.entries.every(isEntry) && record(x.byCategory) &&
  Object.values(x.byCategory).every(isBytes) && typeof x.truncated==='boolean';
const isResult = (x:unknown):x is ModelStorageResult => record(x) && x.ok===true &&
  isBytes(x.bytes) && Array.isArray(x.affected) && x.affected.every(id=>typeof id==='string');

/** Tickets stay in memory. Refuse stale, substituted, multi-entry or advisory-only previews. */
export function matchesStoragePlan(x:unknown, selected:ModelStorageEntry, now:number):x is ModelStoragePlan {
  if (!selected.action || !record(x) || x.ok!==true || x.operation!==selected.action ||
      typeof x.ticket!=='string' || !x.ticket || !isBytes(x.expiresAt) || x.expiresAt<=now ||
      x.totalBytes!==selected.bytes || !Array.isArray(x.entries) || x.entries.length!==1) return false;
  const entry:unknown = x.entries[0];
  return isEntry(entry) && entry.id===selected.id && entry.root===selected.root &&
    entry.relativePath===selected.relativePath && entry.status===selected.status &&
    entry.category===selected.category && entry.action===selected.action && entry.bytes===selected.bytes;
}

function Paths({entry}:{entry:ModelStorageEntry}) {
  return <div><strong>{roots[entry.root]} / models · {displayPath(entry.category)} · {labels[entry.status]} · {amount(entry.bytes)}</strong>
    <div><bdi dir="ltr">{displayPath(entry.relativePath)}</bdi></div></div>;
}

export function StorageLedger({store}:{store:StudioStore}) {
  const [open,setOpen] = useState(false);
  return <details className="cs-w4" data-storage-ledger="true" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>本地模型与磁盘占用 · 盘点、归档和清理</summary>
    {open && <Inventory store={store}/>}
  </details>;
}

function Inventory({store}:{store:StudioStore}) {
  const [scan,setScan] = useState<ModelStorageScan>();
  const [plan,setPlan] = useState<ModelStoragePlan>();
  const [reviewed,review] = useState(false);
  const [status,filter] = useState('all');
  const [page,go] = useState(0);
  const [message,tell] = useState('仅扫描安装目录和共享目录。重复或受保护的权重仅作提示。');
  const [busy,setBusy] = useState(false);
  const pending = useRef(false);
  const expires = plan?.expiresAt;
  useEffect(()=>{
    if (!expires) return;
    const timer = window.setTimeout(()=>{setPlan(undefined); review(false); tell('预览已过期，请重新核对。');},
      Math.max(0, expires-Date.now()));
    return ()=>window.clearTimeout(timer);
  },[expires]);
  async function run(work:()=>Promise<void>) {
    if (pending.current) return;
    pending.current=true; setBusy(true); setPlan(undefined); review(false); tell('处理中…');
    try {await work();} catch {tell('操作未确认完成，请重新盘点，核对文件状态后再试。');}
    finally {pending.current=false;setBusy(false);}
  }
  function refresh() {
    void run(async()=>{
      setScan(undefined); go(0); filter('all');
      const result:unknown = await store.studioAction('env/storage/scan',{});
      if (!isScan(result)) throw Error('scan');
      setScan(result); tell('盘点完成，未更改文件。');
    });
  }
  function preview(item:ModelStorageEntry) {
    if (!item.action || plan) return;
    void run(async()=>{
      const p:unknown = await store.studioAction('env/storage/prepare',{operation:item.action,ids:[item.id]});
      if (!matchesStoragePlan(p,item,Date.now())) throw Error('preview');
      setPlan(p); tell('仅生成预览，尚未更改文件。');
    });
  }
  function commit() {
    if (!plan || !reviewed || Date.now()>=plan.expiresAt) return;
    void run(async()=>{
      setScan(undefined);
      const result:unknown = await store.studioAction('env/storage/commit',{ticket:plan.ticket,confirmed:true});
      if (!isResult(result) || result.affected.length!==1 || result.affected[0]!==plan.entries[0]?.id ||
        result.bytes!==plan.totalBytes) throw Error('commit');
      tell(operation(plan.operation)+'完成：'+result.affected.length+' 项，'+amount(result.bytes)+'。请重新盘点以更新账本。');
    });
  }
  const entries = scan?.entries.filter(e=>status==='all' || status===e.status) ?? [];
  const current = plan?.entries[0];
  const limit = 20;
  return <div aria-busy={busy}>
    <button type="button" disabled={busy} onClick={refresh}>重新盘点</button>
    <p role="status">{message}</p>
    {scan && !plan && <>
      <strong>{scan.entries.length} 项 · 已统计 {amount(scan.totalBytes)}</strong>
      <p>归档前请先初始化共享库的 models 目录。归档校验后仅复制，不覆盖也不删除原文件。</p>
      {scan.truncated && <p role="alert">已达盘点上限，以下仅为部分结果。</p>}
      {Object.entries(scan.byCategory).sort((a,b)=>b[1]-a[1]).map(([name,n])=><label key={name}>
        {name}<meter min={0} max={Math.max(1,scan.totalBytes)} value={n}/>{amount(n)}</label>)}
      <label>按状态查看<select value={status} onChange={e=>{filter(e.target.value);go(0);}}>
        <option value="all">全部</option>
        {Object.entries(labels).map(([key,name])=>{
          const rows = scan.entries.filter(e=>e.status===key);
          return <option key={key} value={key}>{name} · {rows.length} 项 · {amount(rows.reduce((s,e)=>s+e.bytes,0))}</option>;
        })}
      </select></label>
      {entries.length===0 && <p>未发现符合条件的项目。</p>}
      {entries.slice(page*limit,(page+1)*limit).map(item=><div key={item.id} style={{marginBlock:10}}>
        <Paths entry={item}/>
        {item.action ? <button type="button" disabled={busy} onClick={()=>preview(item)}>
          预览{operation(item.action)}</button> : <span>仅供参考，不可操作</span>}
      </div>)}
      {entries.length>limit && <nav aria-label="盘点分页">
        <button type="button" disabled={page===0} onClick={()=>go(page-1)}>上一页</button>
        {page+1} / {Math.ceil(entries.length/limit)}
        <button type="button" disabled={(page+1)*limit>=entries.length} onClick={()=>go(page+1)}>下一页</button>
      </nav>}
    </>}
    {plan && current && <section aria-label="操作确认" className="cs-env-warn-inline">
      <h4>{operation(plan.operation)}预览 · 仅此一项</h4>
      <Paths entry={current}/>
      {plan.operation==='archive' && <div>目标：共享目录 / <bdi dir="ltr">{displayPath('models/'+current.category+'/'+
        current.relativePath.split(/[\\/]/).at(-1))}</bdi></div>}
      <p>{plan.operation==='archive' ? '校验后复制，不覆盖目标，保留原文件。' : '清理后无法撤销。'}
        有效至 {new Date(plan.expiresAt).toLocaleString('zh-CN')}。</p>
      <label><input type="checkbox" checked={reviewed} onChange={e=>review(e.currentTarget.checked)}/>
        我已核对目录、文件、大小及操作</label>
      <button type="button" onClick={()=>{setPlan(undefined);review(false);tell('已取消，未更改文件。');}}>取消</button>
      <button type="button" data-storage-confirm="true" disabled={busy || !reviewed || Date.now()>=plan.expiresAt}
        onClick={commit}>确认{operation(plan.operation)}</button>
    </section>}
  </div>;
}
