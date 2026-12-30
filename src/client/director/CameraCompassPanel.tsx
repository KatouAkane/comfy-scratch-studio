import {useState} from 'react';
import { elevations,azimuths,framings,moods,translateCameraAndLighting,
  type ModelArch,type CameraLightingSpec } from '../../shared/index.js';

const point=(deg:number,r:number)=>[160+r*Math.sin(deg*Math.PI/180),160+r*Math.cos(deg*Math.PI/180)];
export function CameraCompassPanel({spec,change,arch}:{spec:CameraLightingSpec;change:React.Dispatch<React.SetStateAction<CameraLightingSpec>>;arch:ModelArch}) {
  const [rim,setRim]=useState(false);
  function steer(e:React.PointerEvent<SVGSVGElement>) {
    const rect=e.currentTarget.getBoundingClientRect();
    const angle=Math.atan2(e.clientX-rect.left-rect.width/2,e.clientY-rect.top-rect.height/2);
    change({...spec,[rim?'rimLightDeg':'keyLightDeg']:(Math.round(angle*180/Math.PI)+360)%360});
  }
  function group(label:string,key:keyof CameraLightingSpec,map:Record<string,readonly string[]>) {
    return <div><strong>{label}</strong><div className="cs-dir-row">
      {Object.entries(map).map(([v,row])=><button key={v} aria-pressed={spec[key]===v}
        onClick={()=>change(previous=>({...previous,[key]:v}))}>{row[0]}</button>)}
    </div></div>;
  }
  return <>
    <section className="cs-dir-stage">
      <svg className="cs-dir-dial" viewBox="0 0 320 320" aria-label="主光与轮廓光方位"
        onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);steer(e)}}
        onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))steer(e)}}>
        <circle cx="160" cy="160" r="115" fill="#161b27" stroke="#667085"/>
        {Array.from({length:24},(_,i)=>{
          const [x,y]=point(i*15,115),[u,v]=point(i*15,i%3?110:104);
          return <line key={i} x1={x} y1={y} x2={u} y2={v} stroke="#a1aaba"/>;
        })}
        {['正面 0°','90°','背面 180°','270°'].map((name,i)=>{
          const [x,y]=point(i*90,137);
          return <text key={name} x={x} y={y!+5} fill="white" textAnchor="middle" fontSize="13">{name}</text>;
        })}
        {[spec.keyLightDeg,...(spec.rimLightEnabled?[spec.rimLightDeg]:[])].map((deg,i)=>{
          const color=i?'#70CEFF':'#FFCD68';
          return <g key={i} transform={'rotate('+(-deg)+' 160 160)'} fill={color}>
            <path d="M160 160 L119 256 Q160 275 201 256Z" opacity=".24"/>
            <path d="M160 160V265" stroke={color} strokeWidth="2"/>
            <circle cx="160" cy="267" r={Number(rim)===i?11:8} stroke="white"/>
          </g>;
        })}
        <ellipse cx="160" cy="156" rx="37" ry="16" fill="#808b9d"/>
        <path d="M152 175L160 186L168 175" fill="#dfe6ed"/>
        <circle cx="160" cy="158" r="21" fill="#dfe6ed" stroke="#212632"/>
      </svg>
      <div className="cs-dir-row">
        <button aria-pressed={!rim} onClick={()=>setRim(false)}>主光 Key {spec.keyLightDeg}°</button>
        <button aria-pressed={rim} onClick={()=>{setRim(true);change({...spec,rimLightEnabled:true})}}>轮廓光 Rim {spec.rimLightDeg}°</button>
        <label><input type="checkbox" checked={spec.rimLightEnabled}
          onChange={e=>{setRim(e.target.checked);change({...spec,rimLightEnabled:e.target.checked})}}/>辅光</label>
      </div>
      <input aria-label="调整光位" type="range" min="0" max="359" value={rim?spec.rimLightDeg:spec.keyLightDeg}
        onChange={e=>change({...spec,[rim?'rimLightDeg':'keyLightDeg']:Number(e.target.value)})}/>
    </section>
    <section className="cs-dir-tools">
      {group('俯仰角','elevation',elevations)}
      {group('水平方位','azimuth',azimuths)}
      {group('景别与焦段','shotFraming',framings)}
      {group('光影氛围','lightingMood',moods)}
      <div className="cs-dir-preview"><strong>{arch==='illustrious'?'Illustrious · Danbooru 标签':'Krea 2 / Flux · 摄影描述'}</strong>
        <div>{translateCameraAndLighting(spec,arch)}</div></div>
    </section>
  </>;
}
