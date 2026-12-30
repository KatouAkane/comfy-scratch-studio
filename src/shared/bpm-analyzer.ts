import type { HardwareTierId } from './types.js';

function tempo(n:unknown) {
  if(typeof n!=='number'||!Number.isFinite(n)||n<30||n>240) throw Error('BPM 应为 30 至 240');
  return n;
}

// Compare rising edges, with a small tolerance for pulses falling between analysis frames.
function correlate(energy:number[],hz:number) {
  const onset=energy.map((e,i)=>Math.max(0,e-(energy[i-1]??0)));
  const power=onset.reduce((sum,n)=>sum+n*n,0);
  if(!power||!Number.isFinite(power)) throw Error('未检测到有效节拍');
  const scores:number[]=[];
  for(let lag=1;lag<=Math.min(onset.length-1,Math.ceil(hz*2)+2);lag++){
    let sum=0;
    for(let i=lag;i<onset.length;i++) sum+=onset[i]!*onset[i-lag]!;
    scores[lag]=sum/power;
  }
  let best=0,period=0;
  for(let lag=Math.round(hz/4);lag<=Math.min(Math.round(hz*2),scores.length-1);lag++){
    const bpm=60*hz/lag;
    const center=scores[lag]!,left=scores[lag-1]??0,right=scores[lag+1]??0;
    if(!center||center<left||center<right) continue;
    const score=(center+.65*(left+right))*(bpm>=75&&bpm<=165?1.12:1);
    if(score>best){
      best=score;
      period=lag+(right-left)/(center+left+right);
    }
  }
  if(!period) throw Error('节拍不足，请手填 BPM');
  return Math.max(30,Math.min(240,Math.round(600*hz/period)/10));
}
function envelope(count:number,rate:number,read:(i:number)=>number) {
  if(!Number.isFinite(rate)||rate<1000||rate>384000) throw Error('采样率无效');
  const window=Math.round(rate/100),energy:number[]=[];
  for(let start=0;start<Math.min(count,rate*180);start+=window){
    let sum=0;
    for(let i=start;i<Math.min(count,start+window);i++) sum+=read(i)**2;
    energy.push(Math.sqrt(sum/window));
  }
  return correlate(energy,rate/window);
}
export function estimateBpmFromPcmMono(pcm:Float32Array,sampleRate:number) {
  return envelope(pcm.length,sampleRate,i=>pcm[i]!);
}
const ascii=(b:Uint8Array,i:number,n:number)=>String.fromCharCode(...b.subarray(i,i+n));
export function estimateBpmFromWav(b:Uint8Array) {
  const d=new DataView(b.buffer,b.byteOffset,b.byteLength);
  if(ascii(b,0,4)!=='RIFF'||ascii(b,8,4)!=='WAVE') throw Error('无效 WAV 文件');
  let fmt=0,data=0,size=0;
  for(let i=12;i+8<=b.length;){
    const n=d.getUint32(i+4,true),type=ascii(b,i,4);
    if(i+8+n>b.length) throw Error('WAV 块被截断');
    if(type==='fmt '&&n>=16) fmt=i+8;
    if(type==='data'){ data=i+8;size=n; }
    i+=8+n+(n&1);
  }
  if(!fmt||!data) throw Error('缺少 WAV 数据');
  const format=d.getUint16(fmt,true),channels=d.getUint16(fmt+2,true),rate=d.getUint32(fmt+4,true);
  const bytes=d.getUint16(fmt+14,true)/8, stride=channels*bytes;
  if(![1,2].includes(channels)||!(format===1&&[1,2,3,4].includes(bytes)||format===3&&bytes===4)) throw Error('仅支持单声道或双声道 PCM');
  function sample(i:number) {
    if(format===3) return d.getFloat32(i,true);
    if(bytes===1) return (b[i]!-128)/128;
    if(bytes===2) return d.getInt16(i,true)/32768;
    if(bytes===3) return (d.getUint16(i,true)+(d.getInt8(i+2)<<16))/8388608;
    return d.getInt32(i,true)/2147483648;
  }
  return envelope(Math.floor(size/stride),rate,i=>{
    const j=data+i*stride;
    return channels===1?sample(j):(sample(j)+sample(j+bytes))*.5;
  });
}

export function estimateBpmFromMp3(b:Uint8Array) {
  const d=new DataView(b.buffer,b.byteOffset,b.byteLength);
  const syncSize=(p:number)=>b[p]!*2097152+b[p+1]!*16384+b[p+2]!*128+b[p+3]!;
  let i=0;
  if(b.length>=10 && ascii(b,0,3)==='ID3'){
    i=10+syncSize(6);
    for(let k=10;k+10<=Math.min(i,b.length);){
      const n=b[3]===4?syncSize(k+4):d.getUint32(k+4);
      if(!n||k+10+n>Math.min(i,b.length)) break;
      if(ascii(b,k,4)==='TBPM'&&n<128){
        const bpm=Number(ascii(b,k+11,n-1).replace(/[\x00\xff\xfe]/g,'').trim());
        if(bpm>=30&&bpm<=240) return bpm;
      }
      k+=10+n;
    }
  }
  const energy:number[]=[];
  let hz=0;
  while(i+4<=b.length && energy.length<16000){
    const header=b[i+1]!,version=(header>>3)&3,full=version===3,meta=b[i+2]!;
    const rate=[44100,48000,32000][(meta>>2)&3];
    const kbps=(full?[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]:[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160])[meta>>4];
    if(b[i]!==255||(header&0xe6)!==0xe2||version===1||!rate||!kbps){ i++;continue; }
    const sampleRate=rate/(full?1:version===2?2:4);
    const length=Math.floor((full?144000:72000)*kbps/sampleRate)+((meta>>1)&1);
    if(i+length>b.length) break;
    hz=sampleRate/(full?1152:576);
    const mono=b[i+3]!>>6===3,side=i+4+((header&1)?0:2);
    const end=side+(full?(mono?17:32):(mono?9:17));
    // global_gain follows part2_3_length and big_values in each granule/channel.
    let gain=0,sum=0;
    for(let bit=(full?(mono?18:20):(mono?9:10))+21;bit+8<=(end-side)*8;bit+=full?59:63)
      gain+=d.getUint16(side+(bit>>3))>>(8-(bit&7))&255;
    for(let k=side;k<end;k++) sum+=b[k]!**2;
    energy.push(gain+Math.sqrt(sum/(end-side)));
    i+=length;
  }
  if(!hz) throw Error('未找到 MPEG Layer III 帧');
  return correlate(energy,hz);
}

type Args=Record<string,unknown>;
// Only carry timing and display fields from versioned grids. Never spread opaque
// project metadata into the shot timeline or send it as a command.
function gridRows(value:unknown, fields:readonly string[]):Args[] {
  if(!Array.isArray(value)) return [];
  return value.filter(v=>v && typeof v==='object' && !Array.isArray(v)).map(v=>{
    const row:Args={};
    for(const key of fields){
      const x:unknown=v[key];
      if(typeof x==='string'||typeof x==='boolean'||(typeof x==='number'&&Number.isFinite(x))) row[key]=x;
    }
    return row;
  });
}
export function parseBeatGridJson(raw:string) {
  const json=JSON.parse(raw);
  const grid=json.blueprint??json, timeSignature=grid.timeSignature??grid.time_signature??grid.time_sig??'4/4';
  if(!['4/4','3/4','6/8'].includes(timeSignature)) throw Error('无效拍号');
  const beatsPerBar=grid.beatsPerBar??grid.beats_per_bar??parseInt(timeSignature,10);
  if(!Number.isInteger(beatsPerBar)||beatsPerBar<1||beatsPerBar>32) throw Error('无效小节拍数');
  const protocol=grid.schema==='MuseWish/beat-grid/1'||json.schema==='MuseWish/beat-grid/1';
  const bpm=tempo(grid.bpm);
  const unitMs=(timeSignature==='6/8'?30_000:60_000)/bpm;
  const beats=protocol?gridRows(grid.beats,['bar','beat','ms','accent']):[];
  const cuts=protocol?gridRows(grid.section_cuts,['id','label','start_ms','end_ms','energy','motion','climax']):[];
  const source=grid.sections??[];
  if(!Array.isArray(source)) throw Error('无效段落列表');
  const inferred=new Map<number,number>();
  if(!source.length&&!cuts.length){
    for(const head of beats){
      if(typeof head.bar==='number'&&Number.isInteger(head.bar)&&head.bar>0)
        inferred.set(head.bar,(inferred.get(head.bar)??0)+1);
    }
  }
  const byBar=Array.from(inferred,([bar,n])=>({id:String(bar),beats:n}));
  const sections=(source.length?source:cuts.length?grid.section_cuts:byBar).map((s:Args)=>{
    // Version 1 exports may contain beat heads instead of a scalar count, or cuts only.
    const count=protocol&&Array.isArray(s.beats)?s.beats.length:s.beats;
    const exact=protocol&&typeof s.start_ms==='number'&&typeof s.end_ms==='number'
      ?(s.end_ms-s.start_ms)/unitMs:undefined;
    // Independently rounded millisecond endpoints can differ from the clock by up to 1 ms.
    const cutBeats=exact!==undefined&&Math.abs(exact-Math.round(exact))*unitMs<=1
      ?Math.round(exact):exact;
    const beats=count??(s.bars===undefined?cutBeats:undefined)??Number(s.bars??1)*beatsPerBar;
    if(typeof beats!=='number'||!Number.isFinite(beats)||beats<=0) throw Error('无效段落拍数');
    const lyrics=s.lyricsLines??s.lyrics_lines;
    return {id:String(s.id??''),label:String(s.label??''),beats,lyricsLines:Array.isArray(lyrics)?lyrics.map(String):[]};
  }) as {id:string;label:string;beats:number;lyricsLines:string[]}[];
  return {bpm,timeSignature,beatsPerBar,sections,...(protocol?{
    schema:'MuseWish/beat-grid/1',
    beats, bars:gridRows(grid.bars,['bar','ms','chord']), section_cuts:cuts,
    impact_peaks_ms:Array.isArray(grid.impact_peaks_ms)?grid.impact_peaks_ms.filter(
      (ms:unknown)=>typeof ms==='number'&&Number.isFinite(ms)&&ms>=0):[],
    words:gridRows(grid.words,['start_ms','end_ms','text','reading','pitch','line','lang','section']),
    ...(typeof grid.duration_ms==='number'&&Number.isFinite(grid.duration_ms)&&grid.duration_ms>=0
      ?{duration_ms:grid.duration_ms}:{}),
  }:{})};
}

const frameCap=(tier:HardwareTierId)=>({safe_720p:33,balanced_864p:49,high_1080p:65}[tier]??33);
export function safeFrameCount(seconds:number,fps:number,tier:HardwareTierId){
  const cap=frameCap(tier);
  return Math.max(9,Math.min(cap,4*Math.round((seconds*fps-1)/4)+1));
}
export interface Shot {tabId:string;titleZh:string;shotCode:string;notesZh:string;tier:HardwareTierId}
export function alignBpmTimeline(shots:Shot[],a:Args){
  const grid=parseBeatGridJson(typeof a.beatGridJson==='string'?a.beatGridJson:JSON.stringify({bpm:a.bpm,timeSignature:a.timeSignature}));
  const fps=a.fps??16;
  if(typeof fps!=='number'||![8,12,16,24].includes(fps)) throw Error('帧率无效');
  const list=a.shotBeats;
  if(list!==undefined&&(!Array.isArray(list)||list.length!==shots.length)) throw Error('每镜拍数列表与分镜数不一致');
  // MuseWish/beat-grid/1 uses quarter-note BPM; the numerator counts written notes.
  // Convert cumulative positions, never rounded per-shot frame or millisecond durations.
  const secondsAt=(beat:number)=>beat*(grid.timeSignature==='6/8'?30:60)/grid.bpm;
  let offset=0;
  return shots.map((shot,i)=>{
    const section=grid.sections[i];
    const beats=Array.isArray(list)?list[i]:a.beatsPerShot??section?.beats??(grid.timeSignature==='6/8'?grid.beatsPerBar:4);
    if(typeof beats!=='number'||!Number.isFinite(beats)||beats<.01||beats>4096) throw Error('每镜拍数无效');
    const startSec=secondsAt(offset);
    offset+=beats;
    const endSec=secondsAt(offset),durationSec=secondsAt(beats);
    const frameCount=safeFrameCount(durationSec,fps,shot.tier);
    const clampedByTier=durationSec*fps>frameCap(shot.tier);
    const actualClipSec=frameCount/fps;
    return {...shot,bpm:grid.bpm,timeSignature:grid.timeSignature,fps,beats,startSec,endSec,durationSec,
      frameCount,actualClipSec,clampedByTier,label:section?.label??'',
      text:section?.lyricsLines.join('\n')||shot.notesZh||shot.titleZh||shot.shotCode};
  });
}
export function timecode(sec:number){
  const ms=Math.round(sec*1000);
  return [Math.floor(ms/3600000),Math.floor(ms/60000)%60,Math.floor(ms/1000)%60]
    .map(n=>String(n).padStart(2,'0')).join(':')+','+String(ms%1000).padStart(3,'0');
}
export type Timeline=ReturnType<typeof alignBpmTimeline>;
export function timelineFiles(t:Timeline) {
  const quote=(s:unknown)=>'"'+String(s).replace(/^([\s]*[=+@-])/,"'$1").replace(/"/g,'""')+'"';
  const keys=Object.keys(t[0]??{}) as (keyof Timeline[number])[];
  return {
    srt:t.map((r,i)=>[i+1,timecode(r.startSec)+' --> '+timecode(r.endSec),r.text.replace(/\r?\n\s*\n/g,'\n'),''].join('\r\n')).join('\r\n'),
    csv:'\ufeff'+[keys.join(','),...t.map(r=>keys.map(k=>quote(r[k])).join(','))].join('\r\n'),
    json:JSON.stringify(t,null,2)
  };
}
