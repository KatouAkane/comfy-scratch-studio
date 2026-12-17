import { useEffect, useMemo, useRef, useState } from 'react';
import type { PanelProps } from '../scratch/LearningCoach.js';
import { CSPACK_EXPORT_FILENAME, type AnimaticTextFilename } from '../store/studio-types.js';
import { ComicEditor, download } from './ComicEditor.js';
import { AnimaticStageCapture } from './AnimaticStageCapture.js';
import { AlbumVisualPlanner } from './AlbumVisualPlanner.js';
import { alignBpmTimeline, estimateBpmFromMp3, estimateBpmFromPcmMono, estimateBpmFromWav,
  parseBeatGridJson, timelineFiles, type Timeline } from '../../shared/bpm-analyzer.js';
import { resolveHardwareTierId } from '../../compiler/presets.js';

const split=(s:string)=>s.split(/[,，\n]/).map(t=>t.trim()).filter(Boolean);
const pages=['角色原画设定卡','漫格对白','BPM 卡点','专辑套图预览'];
async function measure(file:File){
  const bytes=await file.arrayBuffer();
  if(typeof AudioContext!=='undefined'){
    const ctx=new AudioContext();
    try{
      const audio=await ctx.decodeAudioData(bytes.slice(0));
      const mono=new Float32Array(audio.length);
      for(let c=0;c<audio.numberOfChannels;c++){
        const samples=audio.getChannelData(c);
        for(let i=0;i<mono.length;i++) mono[i]=mono[i]!+samples[i]!/audio.numberOfChannels;
      }
      return estimateBpmFromPcmMono(mono,audio.sampleRate);
    } catch(e){ if(!/\.(wav|mp3)$/i.test(file.name)) throw e; }
    finally {await ctx.close();}
  }
  return (/\.wav$/i.test(file.name)?estimateBpmFromWav:estimateBpmFromMp3)(new Uint8Array(bytes));
}

function CspackDownloadPanel({store, snapshot}:PanelProps) {
  type Preview = Awaited<ReturnType<typeof store.reviewCspackExport>>;
  type Session = { controller: AbortController; preview?: Preview; confirming: boolean };
  const session = useRef<Session|null>(null);
  const [phase, setPhase] = useState<'idle'|'checking'|'review'|'sending'|'sent'|'failed'>('idle');
  const [scope, setScope] = useState<Preview['scope']>();
  const available = store.hasCspackExport;

  function clear() {
    session.current?.controller.abort();
    session.current = null;
  }
  useEffect(() => {
    clear();
    setScope(undefined);
    setPhase('idle');
    return clear;
  }, [store, snapshot.workspace, snapshot.storyboard, snapshot.hostWorkspaceRevision, snapshot.localWorkspaceVersion, available]);

  const current = (item:Session) => session.current === item && !item.controller.signal.aborted;
  function abandon() { clear(); setScope(undefined); setPhase('idle'); }
  function prepare() {
    if (!available || session.current) return;
    const item: Session = { controller: new AbortController(), confirming: false };
    session.current = item;
    setPhase('checking');
    void store.reviewCspackExport(item.controller.signal).then(preview => {
      if (!current(item)) return;
      item.preview = preview;
      setScope(preview.scope);
      setPhase('review');
    }).catch(() => {
      if (current(item)) { clear(); setScope(undefined); setPhase('failed'); }
    });
  }
  function confirm() {
    const item = session.current, preview = item?.preview;
    if (!item || !preview || item.confirming || !current(item)) return;
    item.confirming = true;
    setPhase('sending');
    void store.confirmCspackDownload(preview, true, item.controller.signal).then(bytes => {
      if (!current(item)) return;
      download(CSPACK_EXPORT_FILENAME, new Blob([bytes], {type:'application/zip'}));
      clear();
      setScope(undefined);
      setPhase('sent');
    }).catch(() => {
      if (current(item)) { clear(); setScope(undefined); setPhase('failed'); }
    });
  }

  const active = snapshot.storyboard?.tabs.find(t=>t.tabId===snapshot.storyboard?.activeTabId);
  const status = phase==='checking'?'正在核对当前画布…':phase==='sending'?'正在验证下载字节…':
    phase==='sent'?'已发起配方包下载。':phase==='failed'?'配方包核对失败或已失效，未下载。':null;
  return <section aria-label="当前画布配方包" data-cspack-action={available?phase:'unavailable'}>
    <h3>当前画布配方包</h3>
    {available ? <>
      <p>只下载当前画布的一份内置配方，包含提示词和积木设置。不包含图片、权重或本地路径，不会启动任务。</p>
      {(phase==='idle'||phase==='sent'||phase==='failed') &&
        <button type="button" data-cspack-prepare onClick={prepare} disabled={!active}>核对当前画布</button>}
      {scope && phase==='review' && <p data-cspack-scope>当前分镜 {active?.titleZh} · 画布版本 {scope.workspaceRevision} · 1 份配方（先审后跑）</p>}
      {scope && phase==='review' &&
        <button type="button" data-cspack-confirm onClick={confirm}>确认下载 .cspack.zip</button>}
      {(phase==='checking'||phase==='review'||phase==='sending') &&
        <button type="button" data-cspack-cancel onClick={abandon}>取消配方包下载</button>}
      {status && <output aria-live="polite" data-cspack-status>{status}</output>}
    </> : <p>配方包下载仅在支持完整性校验的同源网页工作台可用。</p>}
  </section>;
}

function CspackImportPanel({store, snapshot}: PanelProps) {
  type Preview = Awaited<ReturnType<typeof store.reviewCspackImport>>;
  type Phase = 'idle'|'checking'|'review'|'creating'|'created'|'stale'|'failed'|'unknown';
  const [file, select] = useState<File>();
  const [review, setReview] = useState<Preview>();
  const [phase, setPhase] = useState<Phase>('idle');
  const session = useRef<{ controller: AbortController; confirming: boolean } | null>(null);
  const available = store.hasCspackImport;
  const active = snapshot.storyboard?.activeTabId;
  const clear = (next: Phase) => {
    session.current?.controller.abort();
    session.current = null;
    setReview(undefined);
    setPhase(next);
  };
  useEffect(() => () => { session.current?.controller.abort(); session.current = null; }, [store]);
  useEffect(() => {
    if (session.current) clear('stale');
  }, [snapshot.workspace, snapshot.hostWorkspaceRevision, snapshot.localWorkspaceVersion, available]);
  useEffect(() => {
    if (session.current && !session.current.confirming) clear('stale');
  }, [snapshot.storyboard]);
  useEffect(() => {
    if (!review) return;
    const timer = setTimeout(() => { if (!session.current?.confirming) clear('stale'); }, store.cspackImportTimeLeft(review));
    return () => clearTimeout(timer);
  }, [review, store]);

  async function prepare() {
    if (!file || !available || !active || session.current || phase === 'unknown') return;
    if (!file.name.toLowerCase().endsWith('.cspack.zip') || file.size < 22 || file.size > 2 * 1024 * 1024) {
      clear('failed'); return;
    }
    const item = { controller: new AbortController(), confirming: false };
    session.current = item;
    setPhase('checking');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (session.current !== item) return;
      const result = await store.reviewCspackImport(bytes, item.controller.signal);
      if (session.current !== item) return;
      if (!store.cspackImportTimeLeft(result)) { clear('stale'); return; }
      setReview(result);
      setPhase('review');
    } catch { if (session.current === item) clear('failed'); }
  }

  async function confirm() {
    const item = session.current;
    if (!review || !item || item.confirming || !store.cspackImportTimeLeft(review)) return;
    item.confirming = true;
    setPhase('creating');
    let result: Phase = 'unknown';
    try { result = await store.saveCspackDrafts(review, true); }
    finally {
      if (session.current === item) { select(undefined); clear(result); }
    }
  }

  const status = phase === 'checking' ? '正在核对配方包…' : phase === 'creating' ? '正在追加待审分镜…' :
    phase === 'created' ? '已追加待审分镜；未切换画布，未入队。' : phase === 'unknown' ? '无法确认追加结果。请先查看现有分镜，不要重复提交。' :
    phase === 'stale' ? '核对已过期或工作区发生变化，请重新核对。' : phase === 'failed' ? '配方包无效、容量不足或画布尚未同步；未提交导入。' : '';
  return <section aria-label="导入配方包" data-cspack-import={available ? phase : 'unavailable'} style={{ overflowWrap: 'anywhere' }}>
    <h3>导入配方包</h3>
    {!available ? <p>请在支持完整性校验的同源网页工作台导入。</p> : <>
      <p>选取本地 .cspack.zip（最大 2 MiB），核对后才可追加待审分镜。不会应用到当前画布、出图或安装依赖。</p>
      <label>本地配方包 <input data-cspack-import-file type="file" accept=".cspack.zip" disabled={phase === 'creating'} onChange={event => {
        const list = event.currentTarget.files;
        const chosen = list?.length === 1 ? list.item(0) ?? undefined : undefined;
        event.currentTarget.value = '';
        if (session.current?.confirming) return;
        select(chosen);
        clear('idle');
      }}/></label>
      {file && !review && phase !== 'checking' && phase !== 'creating' && phase !== 'unknown' &&
        <button type="button" data-cspack-import-prepare disabled={!active} onClick={() => void prepare()}>核对选中的配方包</button>}
      {review && phase === 'review' && <>
        <p>共 {review.titles.length} 份待审配方，SHA-256 <code>{review.sha256}</code></p>
        <ol>{review.titles.map((item, index) => <li key={index}>{item}</li>)}</ol>
        <button type="button" data-cspack-import-confirm className="cs-primary" onClick={() => void confirm()}>确认追加 {review.titles.length} 个待审分镜</button>
      </>}
      {(phase === 'checking' || phase === 'review') && <button type="button" data-cspack-import-cancel onClick={() => clear('idle')}>取消导入核对</button>}
      <output data-cspack-import-status aria-live="polite">{status}</output>
    </>}
  </section>;
}

export function StorySheetWorkshopModal({store,snapshot,close}:PanelProps & {close:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const animaticExport=useRef<AbortController|null>(null);
  const [page,go]=useState(0);
  const [busy,setBusy]=useState(false);
  const [status,report]=useState('');
  const [dir,folder]=useState('');
  const [name,rename]=useState('');
  const [identity,describe]=useState('');
  const [palette,colors]=useState<string[]>([]);
  const [bpm,tempo]=useState(120);
  const [fps,rate]=useState(16);
  const [sig,meter]=useState('4/4');
  const [beats,count]=useState('4');
  const [grid,setGrid]=useState('');
  const [timeline,show]=useState<Timeline>([]);
  const tabs=snapshot.storyboard?.tabs;
  const [ids,select]=useState(()=>tabs?.map(t=>t.tabId)??[]);
  const selected=useMemo(()=>tabs?.filter(t=>ids.includes(t.tabId))??[],[tabs,ids]);
  const finished=useMemo(()=>selected.filter(t=>t.lastGalleryEntryId&&t.latestOutputUrl),[selected]);
  const tabIds=finished.map(t=>t.tabId);
  useEffect(()=>{
    const el=dialog.current!;
    el.showModal();
    el.querySelector<HTMLButtonElement>('nav button')?.focus();
    return ()=>{animaticExport.current?.abort();el.close();};
  },[]);
  async function run(fn:()=>Promise<void>){
    setBusy(true);report('');
    try{await fn();}catch(e){report(String(e));}finally{setBusy(false);}
  }
  function execute(route:'create-character-sheet-tabs'|'compose-character-sheet'|'export-comic-layout'|'align-bpm-timeline',args:Record<string,unknown>){
    void run(async()=>{
      const ok=await store.manageStoryboard(route,{...args,...dir.trim()?{targetProjectDir:dir.trim()}:{}},result=>{
        if(result.createdTabIds) select(result.createdTabIds);
        if(result.paletteHex) colors(result.paletteHex);
        if(result.timeline) show(result.timeline);
        report(result.files?.join(' · ')||'已创建待审分镜');
      });
      if(!ok) report(store.getSnapshot().statusMessageZh || '分镜操作未完成');
    });
  }
  function load(file?:File){
    if(!file)return;
    void run(async()=>{
      if(file.size>64*1024*1024) throw Error('文件超过 64 MiB');
      if(/\.json$/i.test(file.name)){
        const text=await file.text(),parsed=parseBeatGridJson(text);
        tempo(parsed.bpm);meter(parsed.timeSignature);setGrid(text);count('');
      }else{
        tempo(await measure(file));setGrid('');
      }
      report('已读取 '+file.name);
    });
  }
  const values=split(beats).map(Number);
  const timing={bpm,fps,timeSignature:sig,...grid?{beatGridJson:grid}:{},
    ...values.length>1?{shotBeats:values}:{beatsPerShot:values[0]}};
  function localTimeline(){
    if(!selected.length) throw Error('请选择分镜');
    return alignBpmTimeline(selected.map(({workspace,shotCode,titleZh,tabId,notesZh})=>({
      shotCode,titleZh,tabId,notesZh:notesZh.replace(/^\[BPM .*?\]\n?/,''),
      tier:resolveHardwareTierId(workspace.blocks[workspace.rootHatId]?.params.tier,'balanced_864p')
    })),timing);
  }
  const canExport=store.hasAnimaticTextExport && selected.length>0 && selected.every(t=>t.status==='succeeded' && !!t.lastGalleryEntryId);
  function downloadAnimatic(file:AnimaticTextFilename){
    if(!canExport || animaticExport.current) return;
    const pending=new AbortController();
    animaticExport.current=pending;
    void run(async()=>{
      try {
        if(sig!=='4/4'&&sig!=='3/4'&&sig!=='6/8') throw new Error('分镜拍号无效。');
        // The Host will not accept a beat-grid and a manual clock in one request.
        const clock=grid?{beatGridJson:grid}:{bpm,timeSignature:sig} as const;
        const counts=values.length>1?{shotBeats:values}:values.length===1?{beatsPerShot:values[0]}:{};
        const files=await store.requestAnimaticText({tabIds:selected.map(tab=>tab.tabId),fps,...clock,...counts},pending.signal);
        if(pending.signal.aborted||animaticExport.current!==pending) return;
        const mime=file.endsWith('.json')?'application/json':file.endsWith('.csv')?'text/csv':'text/plain';
        download(file,files[file],mime);
        report('已下载 '+file);
      }catch(error){
        if(!pending.signal.aborted) throw error;
      }finally{
        if(animaticExport.current===pending) animaticExport.current=null;
      }
    });
  }
  return <dialog ref={dialog} aria-label="设定卡与漫格卡点" className="cs-w4 cs-workshop" onCancel={close}>
    <header className="cs-sheet-row"><strong>设定卡与漫格卡点</strong><button onClick={close}>关闭</button></header>
    <nav className="cs-sheet-row">{pages.map((label,i)=><button key={i} ref={el=>el?.toggleAttribute('autofocus',i===0)}
      aria-pressed={page===i} onClick={()=>{go(i);report('');}}>{label}</button>)}</nav>
    <CspackDownloadPanel store={store} snapshot={snapshot}/>
    <CspackImportPanel store={store} snapshot={snapshot}/>
    <fieldset disabled={busy||page===3} hidden={page===3} style={page===3?{display:'none'}:undefined}>
      <details><summary>已选 {selected.length} 镜 · 可用成图 {finished.length} 张</summary>
        {tabs?.map(t=><label key={t.tabId}><input type="checkbox" checked={ids.includes(t.tabId)}
          onChange={e=>select(e.target.checked?[...ids,t.tabId]:ids.filter(id=>id!==t.tabId))}/>
          {t.shotCode} · {t.titleZh} · {t.lastGalleryEntryId?'已出图':'待出图'}</label>)}
      </details>
      <label>导出目录<input placeholder="默认使用共享目录下的 exports" value={dir} onChange={e=>folder(e.target.value)}/></label>
      <div hidden={page!==0} className="cs-sheet-grid">
        <form onSubmit={e=>{
          e.preventDefault();
          const data=new FormData(e.currentTarget);
          execute('create-character-sheet-tabs',{characterName:name,identityTags:split(identity),
            outfitTags:split(String(data.get('outfit'))),referenceImagePath:data.get('ref'),
            arch:data.get('arch'),lockWeight:Number(data.get('weight')),views:data.getAll('views')});
        }}>
          <label>角色名<input required value={name} onChange={e=>rename(e.target.value)} placeholder="仅用于设定卡和镜头标题"/></label>
          <label>身份特征<textarea rows={3} required value={identity} onChange={e=>describe(e.target.value)} placeholder="silver hair, amber eyes"/></label>
          <label>服装特征<input name="outfit" placeholder="以逗号分隔"/></label>
          <label>底座<select name="arch"><option value="illustrious">Illustrious</option><option value="krea2">Krea 2</option><option value="flux">Flux</option></select></label>
          <label>参考图<input name="ref" placeholder="可选，输入目录内的相对路径"/></label>
          <label>锁脸权重<input name="weight" type="number" min={.65} max={.80} step={.01} defaultValue={.72}/></label>
          <div className="cs-sheet-row">{['front_full','back_full','side_portrait','expressions_4'].map((v,i)=>
            <label key={v}><input name="views" type="checkbox" defaultChecked value={v}/>{['正面全身','背面全身','侧面半身','四表情特写'][i]}</label>)}</div>
          <button className="cs-primary">创建待审分镜</button>
        </form>
        <section><h3>拼合角色原画卡</h3>
          <p>在分镜列表勾选 2 至 6 张成图。按镜头顺序拼版，提取主色并导出角色设定卡 JSON。</p>
          <div className="cs-sheet-row">{finished.slice(0,6).map(t=><img key={t.tabId} width="112" alt={t.titleZh} src={store.resolveAssetUrl(t.latestOutputUrl)}/>)}</div>
          <button disabled={tabIds.length<2||tabIds.length>6} onClick={()=>execute('compose-character-sheet',
            {tabIds,characterName:name,...identity.trim()?{identityTags:split(identity)}:{}})}>合成并归档 PNG + JSON</button>
          {palette.map(h=><div className="cs-mono" key={h}><i style={{background:h}}/>{h}</div>)}
        </section>
      </div>
      {page===1 && <ComicEditor key={tabIds.join()} store={store} shots={finished} report={report}
        save={a=>execute('export-comic-layout',{...a,tabIds})}/>}
      {page===2 && <div className="cs-sheet-grid">
        <section>
          <label className="cs-sheet-drop" onDragOver={e=>e.preventDefault()} onDrop={e=>{
            e.preventDefault();e.stopPropagation();load(e.dataTransfer.files[0]);
          }}>拖入本地 WAV / MP3，或导入节拍网格 JSON
            <input type="file" accept=".wav,.mp3,.json" onChange={e=>load(e.target.files?.[0])}/></label>
          <label>BPM<input type="number" min={30} max={240} value={bpm} onChange={e=>{tempo(+e.target.value);setGrid('');}}/></label>
          <label>拍号<select value={sig} onChange={e=>{meter(e.target.value);setGrid('');}}>{['4/4','3/4','6/8'].map(v=><option key={v}>{v}</option>)}</select></label>
          <label>帧率<select value={fps} onChange={e=>rate(+e.target.value)}>{[8,12,16,24].map(v=><option key={v}>{v}</option>)}</select></label>
          <label>每镜拍数<input value={beats} placeholder="默认按段落，或输入 4,8,4" onChange={e=>count(e.target.value)}/></label>
          <div className="cs-sheet-row">
            <button onClick={()=>void run(async()=>show(localTimeline()))}>预览时间轴</button>
            <button onClick={()=>void run(async()=>{
              const t=localTimeline();show(t);
              for(const [ext,data] of Object.entries(timelineFiles(t))) download('timeline.'+ext,data);
            })}>下载 SRT / CSV / JSON</button>
            <button className="cs-primary" disabled={!selected.length} onClick={()=>execute('align-bpm-timeline',
              {...timing,tabIds:selected.map(t=>t.tabId),applyToTabs:true})}>回写待审分镜并导出</button>
          </div>
          <div className="cs-sheet-row" aria-label="Animatic 文本导出">
            <button type="button" data-animatic-file="animatic.json" disabled={!canExport}
              onClick={()=>downloadAnimatic('animatic.json')}>下载 Animatic JSON</button>
            <details>
              <summary>其他文本格式</summary>
              <button type="button" data-animatic-file="timeline.json" disabled={!canExport}
                onClick={()=>downloadAnimatic('timeline.json')}>时间轴 JSON</button>
              <button type="button" data-animatic-file="timeline.srt" disabled={!canExport}
                onClick={()=>downloadAnimatic('timeline.srt')}>SRT</button>
              <button type="button" data-animatic-file="timeline.csv" disabled={!canExport}
                onClick={()=>downloadAnimatic('timeline.csv')}>CSV</button>
            </details>
          </div>
          <p>上述按钮仅导出文本。请选择已有完成成图的分镜。</p>
        </section>
        <AnimaticStageCapture store={store} snapshot={snapshot} shots={selected} timing={{ bpm, signature: sig, fps, counts: beats, grid }}/>
        <section><h3>剪辑场记 · 4k+1 帧</h3>
          {timeline.map(t=><p key={t.tabId} className="cs-mono">{t.shotCode} · {t.startSec.toFixed(3)} – {t.endSec.toFixed(3)} s · {t.frameCount} 帧</p>)}
        </section>
      </div>}
    </fieldset>
    {page===3?<AlbumVisualPlanner
      key={JSON.stringify([snapshot.workspace.workspaceId, snapshot.storyboard?.activeTabId])}
      store={store} snapshot={snapshot} existingTabs={tabs?.length} openedBeatGrid={grid}/>:<output aria-live="polite">{busy?'处理中…':status||snapshot.statusMessageZh}</output>}
  </dialog>;
}
