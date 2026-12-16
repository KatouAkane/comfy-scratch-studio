import { useEffect, useMemo, useRef, useState } from 'react';
import {
  EP_DESCRIPTOR_MAX_BYTES, parseEpDescriptor, planEpVisualTabs, readEpBeatGridEvidence,
  type EpDescriptor,
} from '../../shared/ep-visual-plan.js';

interface Props { readonly existingTabs?: number; readonly openedBeatGrid?: string }
interface Reading { readonly descriptor: EpDescriptor; readonly rawSha256?: string }

/** Read-only preview. There are intentionally no store, transport, queue, or export props. */
export function AlbumVisualPlanner({existingTabs, openedBeatGrid}:Props) {
  const revision = useRef(0);
  const [reading,setReading] = useState<Reading>();
  const [state,setState] = useState<'idle'|'reading'|'rejected'|'loaded'>('idle');
  const [includeGrid,setIncludeGrid] = useState(false);
  useEffect(()=>()=>{revision.current++;},[]);
  const plan = useMemo(()=>{
    if (!reading || existingTabs===undefined) return;
    try {return planEpVisualTabs(reading.descriptor,existingTabs);} catch {return;}
  },[reading,existingTabs]);
  const evidence = useMemo(()=>{
    if (!includeGrid || !openedBeatGrid) return;
    try {return readEpBeatGridEvidence(openedBeatGrid);} catch {return;}
  },[includeGrid,openedBeatGrid]);

  async function read(file?:File) {
    const mine = ++revision.current;
    setReading(undefined);
    setIncludeGrid(false);
    if (!file) {setState('idle');return;}
    const ext=file.name.toLowerCase();
    const format=ext.endsWith('.cue')?'cue':ext.endsWith('.json')?'album':undefined;
    if (!format || file.size<1 || file.size>EP_DESCRIPTOR_MAX_BYTES) {setState('rejected');return;}
    setState('reading');
    try {
      const data=await file.arrayBuffer();
      if (mine!==revision.current) return;
      const descriptor=parseEpDescriptor(new Uint8Array(data),format);
      let rawSha256: string | undefined;
      try {
        if (globalThis.crypto?.subtle) {
          const digest=await globalThis.crypto.subtle.digest('SHA-256',data);
          rawSha256=Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
        }
      } catch { /* a browser without WebCrypto may still display local timings */ }
      if (mine!==revision.current) return;
      setReading({descriptor,rawSha256});setState('loaded');
    } catch {if (mine===revision.current) setState('rejected');}
  }
  const current = reading?.descriptor;
  const displayState=state==='loaded'?(plan?.status??'unknown'):state;
  return <section aria-label="专辑套图预览" data-ep-planner="true" data-ep-state={displayState} style={{overflowWrap:'anywhere'}}>
    <h3>专辑套图预览</h3>
    <p>选一份本地 CUE 或专辑 JSON（2–12 首，最大 256 KiB）。仅预览占位：不创建分镜、不读关联音频、不入队、不导出。</p>
    <label>专辑描述 <input data-ep-descriptor="true" type="file" accept=".cue,.json" onChange={e=>{
      const chosen=e.currentTarget.files;
      const file=chosen?.length===1?chosen.item(0)??undefined:undefined;
      e.currentTarget.value='';
      void read(file);
    }}/></label>
    {state==='reading'&&<p role="status">正在本地读取描述。</p>}
    {state==='rejected'&&<p role="alert">描述无效或超出容量。请选 2–12 首的 UTF-8 专辑 JSON，或单一连续音频的 CUE；不会读取任何关联文件。</p>}
    {current&&<>
      <h4 data-ep-title="true">{current.title}</h4>
      <p data-ep-proof="true">{current.format==='cue'?'CUE 时间：每秒 75 帧':'专辑清单时间：采样帧'} · {current.byteLength} 字节
        {reading?.rawSha256&&<> · 描述 SHA-256 <code title={reading.rawSha256}>{reading.rawSha256.slice(0,12)}</code></>}
        {current.claimedCertificateSha256&&<> · 来源声明 <code title={current.claimedCertificateSha256}>{current.claimedCertificateSha256.slice(0,12)}</code>（未验证）</>}
      </p>
    </>}
    {state==='loaded'&&!plan&&<p role="status">当前分镜容量未知，先不排位。</p>}
    {plan?.status==='capacity'&&<p role="alert">需要 {plan.count} 个分镜位，目前仅余 {plan.remaining} 个；未排位。</p>}
    {plan?.status==='preview'&&<>
      <p role="status">预览 {plan.count} 项，目前剩余 {plan.remaining} 个分镜位。统一画风占位，尚未绑定参考图或生成成图。</p>
      <ol aria-label="套图方案" data-ep-rows="true">{plan.rows.map(row=><li key={row.slot} data-ep-row={row.slot}>
        <strong>Tab {row.slot}</strong> · {row.role==='ep_cover'?'方形主封':'单曲封面占位'} · {row.title} · {row.aspect}
        {row.offset&&<> · {(row.offset.ticks/row.offset.ticksPerSecond).toFixed(3)} 秒（曲目起点）</>}
      </li>)}</ol>
    </>}
    {!!openedBeatGrid&&<label><input data-ep-include-grid="true" type="checkbox" checked={includeGrid}
      onChange={e=>setIncludeGrid(e.currentTarget.checked)}/>并列显示已打开的独立节拍网格</label>}
    {includeGrid&&!evidence&&<p role="status">当前节拍不是可显示的版本 1 网格。</p>}
    {evidence&&<details data-ep-beat-evidence="true">
      <summary>独立节拍：{evidence.timeSignature} · BPM {evidence.bpm} · 每拍头 {Number(evidence.beatUnitMs.toFixed(3))} ms</summary>
      <p>与专辑曲目起点无关联。{evidence.beats.length} 个拍头、{evidence.words.length} 个词、{evidence.impactPeaksMs.length} 个峰值、{evidence.cuts.length} 个段落。</p>
      {evidence.words.length>0&&<ol>{evidence.words.slice(0,8).map((item,index)=><li key={index}>
        {item.start_ms}–{item.end_ms} ms：{item.text}{item.reading?' / '+item.reading:''}
      </li>)}</ol>}
    </details>}
  </section>;
}
