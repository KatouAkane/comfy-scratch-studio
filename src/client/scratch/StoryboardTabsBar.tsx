import {useState} from 'react';
import type {PanelProps} from './LearningCoach.js';

export function StoryboardTabsBar({store,snapshot,search,workshop}:PanelProps & {search:()=>void;workshop?:()=>void}) {
  const board = snapshot.storyboard;
  const tabs = board?.tabs ?? [];
  const active = tabs.find(t=>t.tabId===board?.activeTabId);
  const [panel,set] = useState<'edit'|'batch'|'bridge'>();
  const [queue,setQueue] = useState('normal');
  const [busy,setBusy] = useState(false);
  const run = async (...args:Parameters<typeof store.manageStoryboard>)=>{
    setBusy(true);
    if (await store.manageStoryboard(...args)) set(undefined);
    setBusy(false);
  };
  const entryId = snapshot.selectedGalleryEntryId ??
    snapshot.gallery.entries.find(g=>g.jobId===snapshot.selectedStageJobId)?.entryId ?? active?.lastGalleryEntryId;
  return <div className="cs-w4 cs-story" data-storyboard-bar="true">
    <nav aria-label="分镜">
      <button onClick={search}>搜索积木 Ctrl+K</button>
      <button onClick={workshop}>设定卡与漫格卡点</button>
      {tabs.map(t=><button key={t.tabId} aria-pressed={active===t} disabled={busy}
        onClick={()=>void run('switch',{tabId:t.tabId})}>
        <span title={t.status} data-shot-state={t.status}>●</span> {t.shotCode} {t.titleZh}
      </button>)}
      <button disabled={busy} onClick={()=>void run('create')}>+ 新建分镜</button>
      <button disabled={!active || busy} onClick={()=>set('edit')}>编辑分镜</button>
      <button disabled={!active || busy} onClick={()=>void run('duplicate',{tabId:active?.tabId})}>复制当前镜</button>
      <button disabled={!active || busy} onClick={()=>set('batch')}>串行批跑分镜</button>
      <button onClick={()=>set('bridge')}>角色卡与资产直通</button>
    </nav>
    {panel && <div role="dialog" key={active?.tabId} className="cs-w4 cs-floating" onKeyDown={e=>{if(e.key==='Escape')set(undefined)}}>
      <button autoFocus onClick={()=>set(undefined)}>关闭面板</button>
      {panel==='edit' && active && <form onSubmit={e=>{
        e.preventDefault();
        void run('update-meta',{tabId:active.tabId,...Object.fromEntries(new FormData(e.currentTarget))});
      }}>
        <label>镜号<input name="shotCode" defaultValue={active.shotCode} required/></label>
        <label>标题<input name="titleZh" defaultValue={active.titleZh} required/></label>
        <label>导演备注<textarea name="notesZh" defaultValue={active.notesZh}/></label>
        <button disabled={busy}>保存</button>
        <button type="button" disabled={busy || tabs.length<2} onClick={()=>void run('close',{tabId:active.tabId})}>关闭分镜</button>
      </form>}
      {panel==='batch' && <section>
        <h3>串行批跑审批 · concurrency = 1</h3>
        {tabs.map(t=><p key={t.tabId}>{t.shotCode} · {t.titleZh} · {t.status}</p>)}
        <select aria-label="目标队列" value={queue} onChange={e=>setQueue(e.target.value)}>
          <option value="normal">立即串行队列</option><option value="idle">离开电脑 · 闲时队列</option>
        </select>
        <button disabled={busy || !tabs.length || !snapshot.compiled.ok} onClick={()=>void run('run-batch',{
          tabIds:tabs.map(t=>t.tabId),targetQueue:queue,userApproved:true,
        })}>确认开始串行批跑</button>
      </section>}
      {panel==='bridge' && <>
        <form onSubmit={e=>{
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const ids = String(data.get('ids')).split(/[,，]/).map(s=>s.trim()).filter(Boolean);
          void run('import-character-card',{characterCardPath:data.get('path'),...(ids.length && {characterIds:ids}),combineMultiCharacterRegional:true});
        }}>
          <label>角色设定卡 JSON 路径<input name="path" required/></label>
          <label>角色 ID（可选，逗号分隔）<input name="ids"/></label>
          <button disabled={busy}>导入角色设定卡 JSON</button>
        </form>
        <form onSubmit={e=>{
          e.preventDefault();
          void run('export-project-asset',{entryId,...Object.fromEntries(new FormData(e.currentTarget))});
        }}>
          <label>资产目录结构预设<select name="targetPreset">
            <option value="generic_project">通用项目资产目录 (成图 + .csrecipe.json)</option>
            <option value="illustrated_book">图文 / 轻小说章节插画目录 (assets/illust/volXX/)</option>
            <option value="video_storyboard">视频分镜与净底动效素材目录 (input/ + inbox/)</option>
          </select></label>
          <label>目标工程资产目录<input name="targetProjectDir" required/></label>
          <button disabled={!entryId || busy}>{entryId?'导出成图/动效到项目资产目录':'请先选择画廊成图'}</button>
        </form>
      </>}
      <output>{snapshot.statusMessageZh}</output>
    </div>}
  </div>;
}
