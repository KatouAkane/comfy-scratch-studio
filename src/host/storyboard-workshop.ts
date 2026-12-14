import type { StoryboardTab } from '../shared/types.js';
import { collectActiveWorkflowTopology } from '../compiler/guardrails.js';
import { alignBpmTimeline, estimateBpmFromMp3, estimateBpmFromWav, timecode, timelineFiles, type Timeline } from '../shared/bpm-analyzer.js';
import { comicLayout } from '../shared/comic-layout.js';
import type { GalleryLibrary } from './gallery-library.js';
import { readWorkshopInput, workshopWriter } from './ecosystem-bridge.js';

type Args=Record<string,unknown>;
export function selectShots(tabs:StoryboardTab[],a:Args){
  if(a.tabIds===undefined) return tabs;
  if(!Array.isArray(a.tabIds)||!a.tabIds.length||new Set(a.tabIds).size!==a.tabIds.length) throw Error('分镜列表无效');
  return a.tabIds.map(id=>{
    const t=tabs.find(t=>t.tabId===id);
    if(!t) throw Error('分镜不存在');
    return t;
  });
}
export function artworkIds(tabs:StoryboardTab[],a:Args) {
  const ids=a.entryIds??tabs.map(t=>t.lastGalleryEntryId);
  if(!Array.isArray(ids)||!ids.length||ids.length>24||ids.some(id=>typeof id!=='string'||!id)) throw Error('请为每格选择已完成的画廊成图');
  return ids as string[];
}

const stamp=/^\[BPM .*?\](?:\n|$)/;
export async function alignShots(tabs:StoryboardTab[],a:Args,shared:string,signal?:AbortSignal) {
  let input=a;
  if(a.beatJsonPath) input={...a,beatGridJson:(await readWorkshopInput(a.beatJsonPath,false)).toString('utf8').replace(/^\uFEFF/,'')};
  else if(a.audioPath){
    const bytes=await readWorkshopInput(a.audioPath,true);
    const bpm=/\.wav$/i.test(String(a.audioPath))?estimateBpmFromWav(bytes):estimateBpmFromMp3(bytes);
    input={...a,bpm,beatGridJson:undefined};
  }
  const timeline=alignBpmTimeline(tabs.map(({workspace,tabId,titleZh,shotCode,notesZh})=>({
    tabId,titleZh,shotCode,notesZh:notesZh.replace(stamp,''),tier:collectActiveWorkflowTopology(workspace).tier
  })),input);
  const formats=a.exportFormats??['srt','csv','json'];
  if(!Array.isArray(formats)||formats.some(f=>!['srt','csv','json'].includes(f))) throw Error('时间轴格式无效');
  const writer=await workshopWriter(a,shared,signal);
  const outputs=timelineFiles(timeline);
  for(const f of new Set(formats)) await writer.write(writer.slug+'_timeline.'+f,outputs[f as keyof typeof outputs]);
  signal?.throwIfAborted();
  if(a.applyToTabs===true) tabs.forEach((t,i)=>applyTiming(t,timeline[i]!));
  return {ok:true,timeline,files:writer.files};
}
function applyTiming(t:StoryboardTab,r:Timeline[number]){
  const {workspace}=t,blocks={...workspace.blocks};
  const hat=blocks[workspace.rootHatId]!;
  blocks[hat.id]={...hat,params:{...hat.params,gateMode:'review_first'}};
  for(const b of collectActiveWorkflowTopology(workspace).activeBlocks){
    if(b.kind==='video_motion_i2v') blocks[b.id]={...b,params:{...b.params,frameCount:r.frameCount,fps:r.fps}};
  }
  const warning=r.clampedByTier?' · 已按档位截断，实际 '+r.actualClipSec.toFixed(3)+' s':'';
  t.notesZh=(`[BPM ${r.bpm} · ${r.timeSignature} · ${timecode(r.startSec)} --> ${timecode(r.endSec)} · ${r.durationSec.toFixed(3)} s · ${r.frameCount} F${warning}]\n`+r.notesZh).trimEnd();
  t.updatedAt=new Date().toISOString();
  t.workspace={...workspace,blocks,gateMode:'review_first',updatedAt:t.updatedAt};
}

export async function exportComic(tabs:StoryboardTab[],a:Args,gallery:GalleryLibrary,shared:string,signal?:AbortSignal){
  const ids=artworkIds(tabs,a);
  const output=a.outputFormat??'svg';
  if(output!=='svg'&&output!=='html') throw Error('漫格格式无效');
  const writer=await workshopWriter(a,shared,signal);
  const panels=[];
  for(const [i,id] of ids.entries()){
    signal?.throwIfAborted();
    const {entry,asset}=await gallery.sourceImage(id);
    const t=a.entryIds?tabs.find(s=>s.lastGalleryEntryId===id):tabs[i];
    const notes=t?.notesZh??'';
    const timing=notes.match(/^\[BPM .*? · ([\d.]+) s · (\d+) F(?: · [^\]]*)?\]/);
    const motion=collectActiveWorkflowTopology(t?.workspace??entry.workspaceSnapshot).activeBlocks.find(b=>b.kind==='video_motion_i2v');
    panels.push({image:'data:'+asset.mime+';base64,'+asset.bytes.toString('base64'),
      title:t?t.shotCode+' · '+t.titleZh:String(i+1)+' · '+entry.titleZh,notes:notes.replace(stamp,''),
      durationSec:Number(timing?.[1]??2),frameCount:Number(timing?.[2]??motion?.params.frameCount??33)});
  }
  const result=comicLayout(a.layoutTemplate??'webtoon_vertical_4',panels,a.speechBubbles??[]);
  await writer.write(writer.slug+'_comic.'+output,result[output]);
  return {ok:true,files:writer.files};
}
