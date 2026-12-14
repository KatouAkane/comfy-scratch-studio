import { useEffect, useMemo, useRef, useState } from 'react';
import { comicLayout, templates, bubbleStyles, type ComicPanel, type SpeechBubble } from '../../shared/comic-layout.js';
import type { StudioStore } from '../store/studio-store.js';
import type { StoryboardTab } from '../../shared/types.js';

export function download(name:string,content:string|Blob,type='text/plain'){
  const link=document.createElement('a');
  link.href=URL.createObjectURL(typeof content==='string'?new Blob([content],{type:type+';charset=utf-8'}):content);
  link.download=name;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),30000);
}
async function png(svg:string){
  const src=URL.createObjectURL(new Blob([svg],{type:'image/svg+xml'}));
  try{
    const image=new Image();
    image.src=src;
    await image.decode();
    const canvas=document.createElement('canvas');
    canvas.width=image.naturalWidth;
    canvas.height=image.naturalHeight;
    canvas.getContext('2d')!.drawImage(image,0,0);
    const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve));
    if(!blob) throw Error('PNG 编码失败');
    download('comic.png',blob);
  }finally{URL.revokeObjectURL(src);}
}
async function embedded(url:string,signal:AbortSignal){
  if(/^data:image\/(png|jpeg|webp);base64,/.test(url)) return url;
  const response=await fetch(url,{signal});
  if(!response.ok) throw Error('读取分镜图片失败');
  const blob=await response.blob();
  return new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onerror=()=>reject(reader.error);
    reader.onload=()=>resolve(String(reader.result));
    reader.readAsDataURL(blob);
  });
}
type Props={store:StudioStore;shots:StoryboardTab[];report:(s:string)=>void;
  save:(args:Record<string,unknown>)=>void};
export function ComicEditor({store,shots,report,save}:Props){
  const [layout,setLayout]=useState<string>(templates[0]);
  const [panels,setPanels]=useState<ComicPanel[]>([]);
  const [items,set]=useState<SpeechBubble[]>([]);
  const [selected,select]=useState(0);
  const [panel,choose]=useState(0);
  const drag=useRef<{x:number;y:number;index:number;start:SpeechBubble}>();
  const current=items[selected];
  const update=(patch:Partial<SpeechBubble>,index=selected)=>set(old=>old.map((b,i)=>i===index?{...b,...patch}:b));
  useEffect(()=>{
    const controller=new AbortController();
    setPanels([]);
    Promise.all(shots.map(async t=>{
      const timing=t.notesZh.match(/^\[BPM .*? · ([\d.]+) s · (\d+) F\]/);
      const image=await embedded(store.resolveAssetUrl(t.latestOutputUrl),controller.signal);
      return {image,title:t.shotCode+' · '+t.titleZh,notes:t.notesZh.replace(/^\[BPM .*?\]\n?/,''),
        frameCount:Number(timing?.[2]??33),durationSec:Number(timing?.[1]??2)};
    })).then(data=>{if(!controller.signal.aborted)setPanels(data);}).catch(e=>{if(!controller.signal.aborted)report(String(e));});
    return ()=>controller.abort();
  },[shots,store,report]);
  const art=useMemo(()=>panels.length?comicLayout(layout,panels,items):null,[layout,items,panels]);
  const clamp=(v:number,max:number)=>Math.min(max,Math.max(0,v));
  return <div className="cs-sheet-grid">
    <section>
      <label>版式<select value={layout} onChange={e=>setLayout(e.target.value)}>
        {templates.map((v,i)=><option value={v} key={v}>{['竖版条漫四格','日漫非对称分格','导演分镜场记表'][i]}</option>)}
      </select></label>
      <label>目标格<select value={panel} onChange={e=>choose(+e.target.value)}>
        {shots.map((s,i)=><option key={s.tabId} value={i}>{i+1} · {s.titleZh}</option>)}
      </select></label>
      <div className="cs-sheet-row">{bubbleStyles.map((style,i)=>
        <button key={style} disabled={!art||items.length>=24} onClick={()=>{
          const n=items.filter(b=>b.panelIndex===panel).length%4;
          select(items.length);
          set([...items,{panelIndex:panel,x:.06+n*.07,y:.05+n*.08,width:.46,height:.31,style,text:'对白'}]);
        }}>+ {['圆角对白','爆炸','心声'][i]}</button>)}</div>
      {current && <>
        <label>编辑气泡<select value={selected} onChange={e=>select(+e.target.value)}>
          {items.map((b,i)=><option key={i} value={i}>{i+1} · {b.text.slice(0,12)}</option>)}
        </select></label>
        <textarea aria-label="多行对白" rows={4} maxLength={4096} value={current.text} onChange={e=>update({text:e.target.value})}/>
        {(['width','height','tailX','tailY'] as const).map((key,i)=>
          <label key={key}>{['宽','高','尖角 X','尖角 Y'][i]}
            <input type="range" min={i<2?.12:0} max={1} step={.01}
              value={current[key]??(i===2?Math.min(1,current.x+.72*current.width):Math.min(1,current.y+current.height+.12))}
              onChange={e=>{
                const v=+e.target.value;
                update({[key]:v,...key==='width'?{x:clamp(current.x,1-v)}:key==='height'?{y:clamp(current.y,1-v)}:{}});
              }}/>
          </label>)}
        <button onClick={()=>{set(items.filter((_,i)=>i!==selected));select(0);}}>删除气泡</button>
      </>}
      {art && <div className="cs-sheet-row">
        <button className="cs-primary" onClick={()=>void png(art.svg).catch(e=>report(String(e)))}>下载 PNG · 2400 px</button>
        <button onClick={()=>download('comic.svg',art.svg,'image/svg+xml')}>下载 SVG</button>
        <button onClick={()=>download('comic.html',art.html,'text/html')}>打印 HTML</button>
        <button onClick={()=>save({layoutTemplate:layout,speechBubbles:items})}>导出 SVG 到目录</button>
      </div>}
    </section>
    {art?<div className="cs-comic-preview" onPointerDown={e=>{
      const target=(e.target as Element).closest<SVGGElement>('[data-bubble]');
      if(!target) return;
      const index=Number(target.dataset.bubble);
      select(index);
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current={x:e.clientX,y:e.clientY,index,start:items[index]!};
    }} onPointerMove={e=>{
      const d=drag.current;
      if(!d||!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const scale=e.currentTarget.querySelector('svg')!.getBoundingClientRect().width/art.width;
      const b=d.start,box=art.boxes[b.panelIndex]!;
      update({x:clamp(b.x+(e.clientX-d.x)/scale/box.w,1-b.width),
        y:clamp(b.y+(e.clientY-d.y)/scale/box.h,1-b.height)},d.index);
    }} onLostPointerCapture={()=>{drag.current=undefined;}}
      dangerouslySetInnerHTML={{__html:art.svg}}/>:<p>{shots.length?'正在读取成图…':'请先选择已完成的分镜。'}</p>}
  </div>;
}
