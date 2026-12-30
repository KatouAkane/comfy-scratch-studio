import { expect, it } from 'vitest';
import { mkdtemp,readFile,rm,writeFile,truncate,symlink,mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { alignBpmTimeline,estimateBpmFromMp3,estimateBpmFromWav,parseBeatGridJson, timelineFiles } from '../src/shared/bpm-analyzer.js';
import { bubbleStyles,comicLayout,templates } from '../src/shared/comic-layout.js';
import { alignShots } from '../src/host/storyboard-workshop.js';
import { buildPresetWorkspaceAst, type StoryboardTab } from '../src/shared/index.js';
import { insertBlockAfter } from '../src/client/store/workspace-ops.js';

const text='中日英\n<script>&"\'';
const panel={title:'Shot 01',notes:text,durationSec:1.5,frameCount:25,image:'data:image/png;base64,iVBORw0KGgo='};
it.each([...templates])('escapes every bubble and builds a self-contained %s page',layout=>{
  const bubbles=bubbleStyles.map((style,panelIndex)=>({style,panelIndex,x:.05,y:.05,width:.8,height:.6,text}));
  const {svg,html}=comicLayout(layout,[panel,panel,panel,panel],bubbles);
  expect(svg.match(/data:image\/png;base64/g)).toHaveLength(4);
  expect(svg).toContain('stroke-dasharray');
  expect(svg).toContain('<polygon');
  expect(svg).toContain('<path');
  expect(html).not.toContain('<script>');
  expect(html).toContain('&lt;script&gt;&amp;&quot;&apos;');
  expect(html).toContain('中日英');
  expect(svg).toContain('2400');
  if(layout==='director_shot_table') expect(svg).toContain('25 F');
  expect(()=>comicLayout(layout,[panel],[{...bubbles[0],x:NaN}])).toThrow();
  expect(()=>comicLayout(layout,[panel],Array(25).fill(bubbles[0]))).toThrow();
});

function wav(bytes:number,float=false,channels=2){
  const rate=8000,stride=bytes*channels;
  const b=Buffer.alloc(44+rate*8*stride);
  b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
  b.writeUInt16LE(float?3:1,20);b.writeUInt16LE(channels,22);b.writeUInt32LE(rate,24);
  b.writeUInt32LE(rate*stride,28);b.writeUInt16LE(stride,32);b.writeUInt16LE(bytes*8,34);
  b.write('data',36);b.writeUInt32LE(b.length-44,40);
  for(let i=44;i<b.length;i+=bytes){
    const hit=(i-44)%(rate*stride/2)<stride*80;
    if(float) b.writeFloatLE(hit?.7:0,i);
    else if(bytes===1)b[i]=hit?240:128;
    else b.writeIntLE(hit?2**(8*bytes-2):0,i,bytes);
  }
  return b;
}
it.each([1,2,3,4,0])('measures 120 BPM from PCM width %d (0=float)',bytes=>{
  expect(Math.abs(estimateBpmFromWav(wav(bytes||4,!bytes,bytes===3?1:2))-120)).toBeLessThanOrEqual(2);
});
it('reads ID3v2 TBPM and estimates untagged Layer III side information',()=>{
  const tag=Buffer.from('4944330300000000000e5442504d00000004000000313335','hex');
  expect(estimateBpmFromMp3(tag)).toBe(135);
  const b=Buffer.alloc(417*384);
  for(let i=0;i<384;i++){
    b.writeUInt32BE(0xfffb9000,i*417);
    if(i===Math.round(Math.round(i*1152/22050)*22050/1152)) b.fill(190,i*417+4,i*417+36);
  }
  expect(Math.abs(estimateBpmFromMp3(b)-120)).toBeLessThanOrEqual(2);
  expect(()=>estimateBpmFromMp3(Buffer.alloc(100))).toThrow();
});
const shots=(['safe_720p','balanced_864p','high_1080p'] as const).map((tier,i)=>({
  tier,shotCode:'S'+i,tabId:String(i),titleZh:'镜头',notesZh:'对白'
}));

it('counts six eighths per 6/8 bar at quarter-note BPM without changing simple meters',()=>{
  const heads=[0,250,500,750,1000,1250];
  const ticks=heads.map(()=>shots[0]!);
  const clock=alignBpmTimeline(ticks,{bpm:120,timeSignature:'6/8',beatsPerShot:1});
  expect(clock.map(row=>row.startSec*1000)).toEqual(heads);
  expect(clock[5]?.endSec).toBe(1.5);
  expect(alignBpmTimeline(shots,{bpm:120,timeSignature:'4/4'})[0]?.durationSec).toBe(2);
  expect(alignBpmTimeline(shots,{bpm:120,timeSignature:'3/4',beatsPerShot:3})[0]?.durationSec).toBe(1.5);
  const grid={schema:'MuseWish/beat-grid/1',bpm:120,time_sig:'6/8',
    beats:heads.map((ms,i)=>({bar:1,beat:i+1,ms})),bars:[{bar:1,ms:0}]};
  for(const input of [grid,{...grid,sections:[{beats:grid.beats},{bars:1}]},
      {...grid,section_cuts:[{start_ms:0,end_ms:1500},{start_ms:1500,end_ms:3000}]},
      {blueprint:{time_signature:'6/8',beats_per_bar:6,bpm:120,sections:[{bars:1}]}}]){
    const t=alignBpmTimeline(shots,{beatGridJson:JSON.stringify(input)});
    expect(t.map(row=>row.startSec)).toEqual([0,1.5,3]);
    expect(t[0]).toMatchObject({beats:6,durationSec:1.5,frameCount:25});
    expect(timelineFiles(t).srt).toContain('00:00:01,500 --> 00:00:03,000');
  }
  const tail=alignBpmTimeline(Array.from({length:100},()=>shots[0]!),{bpm:137,timeSignature:'6/8'});
  expect(tail[99]?.endSec).toBe(600*30/137);
});

it('keeps exact timestamps and clamps to each tier, including nested grids',()=>{
  const grid={bpm:90,timeSignature:'3/4',sections:[{bars:2,lyricsLines:['甲','乙']}]};
  const nested={blueprint:{bpm:90,time_sig:'3/4',sections:[{bars:2,lyrics_lines:['甲','乙']}]}};
  expect(parseBeatGridJson(JSON.stringify(grid))).toEqual(parseBeatGridJson(JSON.stringify(nested)));
  const t=alignBpmTimeline(shots,{beatGridJson:JSON.stringify(nested)});
  expect(t[0]).toMatchObject({durationSec:4,frameCount:33,text:'甲\n乙'});
  expect(t[1]?.startSec).toBe(4);
  const manual=alignBpmTimeline(shots,{bpm:60,shotBeats:[6,8,12]});
  expect(manual.map(r=>r.frameCount)).toEqual([33,49,65]);
  for(const fps of [8,12,16,24]) for(const bpm of [30,90,120,240]){
    const rows=alignBpmTimeline(shots,{bpm,fps});
    rows.forEach((r,i)=>{
      expect(r.frameCount%4).toBe(1);expect(r.frameCount).toBeGreaterThanOrEqual(9);
      expect(r.frameCount).toBeLessThanOrEqual([33,49,65][i]!);
    });
  }
  const files=timelineFiles(manual);
  expect(files.srt).toContain('00:00:06,000 --> 00:00:14,000');
  expect(files.csv).toContain('frameCount');
  expect(JSON.parse(files.json)).toEqual(manual);
});

it('reads bounded audio and grids, refuses junctions and updates only the active motion under review',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'w7-audio-'));
  try {
    const ws=buildPresetWorkspaceAst('break_dimension_cinema_lighting',{tier:'safe_720p',gateMode:'auto_run'});
    const r=insertBlockAfter(ws,'video_motion_i2v','vae_1',{params:{frameCount:9}});
    if(!r.ok) throw Error(r.check.reasonZh);
    const tab:StoryboardTab={...shots[0]!,workspace:r.ast,status:'draft',lastJobId:null,lastGalleryEntryId:null,latestOutputUrl:null,updatedAt:''};
    const audioPath=path.join(dir,'pulse.wav'),beatJsonPath=path.join(dir,'grid.json');
    await writeFile(audioPath,wav(2));await writeFile(beatJsonPath,JSON.stringify({bpm:80}));
    const res=await alignShots([tab],{audioPath,applyToTabs:true},dir);
    expect(res.timeline[0]?.bpm).toBe(120);
    expect(tab.workspace.gateMode).toBe('review_first');
    expect(tab.workspace.blocks[tab.workspace.rootHatId]?.params.gateMode).toBe('review_first');
    expect(Object.values(tab.workspace.blocks).find(b=>b.kind==='video_motion_i2v')?.params.frameCount).toBe(33);
    expect(tab.notesZh).toContain('对白');
    expect((await readFile(res.files[0]!,'utf8'))).toContain('00:00:02,000');
    const next=await alignShots([tab],{beatJsonPath,applyToTabs:true},dir);
    expect(next.timeline[0]?.bpm).toBe(80);
    expect(tab.notesZh.match(/BPM/g)).toHaveLength(1);
    await truncate(audioPath,64*1024*1024+1);
    await expect(alignShots([tab],{audioPath},dir)).rejects.toThrow();
    const out=path.join(dir,'out'),link=path.join(dir,'link');
    await mkdir(out);await symlink(out,link,'junction');
    await expect(alignShots([tab],{bpm:90,targetProjectDir:link},dir)).rejects.toThrow();
  } finally {await rm(dir,{recursive:true,force:true});}
});
