import {useRef} from 'react';
import { POSE_LIMBS,POSE_COLORS,COCO_JOINTS,clampPose,translatePoseFigure,
  type PoseFigure,type RegionBox } from '../../shared/index.js';

export const inks=['#3B82F6','#F59E0B','#10B981','#EC4899'];
const rgb=(i:number)=>'rgb('+POSE_COLORS[i]!.join(',')+')';
interface Props {
  figures:readonly PoseFigure[];
  update:(i:number,f:PoseFigure)=>void;
  select:(i:number)=>void;
  selected:number;
  width:number;
  height:number;
  reference?:string;
  boxes?:RegionBox[];
  changeBox:(i:number,box:RegionBox)=>void;
  activeBox:number;
  selectBox:(i:number)=>void;
}

export function PoseCanvasPanel(p:Props) {
  const {width:w,height:h,figures,boxes}=p;
  const drag=useRef<((dx:number,dy:number)=>void)|null>(null);
  const stage=useRef<SVGSVGElement>(null);
  const start=(event:React.PointerEvent,move:(dx:number,dy:number)=>void)=>{
    const svg=stage.current!;
    const bounds=svg.getBoundingClientRect();
    svg.setPointerCapture(event.pointerId);
    const x=event.clientX,y=event.clientY;
    drag.current=(u,v)=>move((u-x)/bounds.width,(v-y)/bounds.height);
  };
  const unit=Math.max(w,h)/680;
  const radius=Math.min(w,h)/160;
  const updateBox=(i:number,resize:boolean)=>(e:React.PointerEvent)=>{
    const [x,y,bw,bh]=boxes![i]!;
    p.selectBox(i);
    start(e,(dx,dy)=>p.changeBox(i,resize?
      [x,y,clampPose(bw+dx,Math.min(.08,1-x),1-x),clampPose(bh+dy,Math.min(.08,1-y),1-y)]:
      [clampPose(x+dx,0,1-bw),clampPose(y+dy,0,1-bh),bw,bh]));
  };
  return <section className="cs-dir-stage">
    <svg ref={stage} className="cs-dir-canvas" aria-label={boxes?'分区画板':'OpenPose 摆姿画板'}
      style={{width:'min(100%, '+(46*w/h)+'dvh)'}} viewBox={'0 0 '+w+' '+h}
      onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))drag.current?.(e.clientX,e.clientY)}}
      onLostPointerCapture={()=>{drag.current=null}}>
      {p.reference&&<image href={p.reference} width={w} height={h} opacity=".42" preserveAspectRatio="xMidYMid meet"/>}
      {[1/3,2/3].map(n=><g key={n} stroke="rgba(255,255,255,0.14)" strokeWidth={unit}>
        <line x1={n*w} x2={n*w} y2={h}/><line y1={n*h} y2={n*h} x2={w}/>
      </g>)}
      {figures.map((f,i)=><g key={i} opacity={boxes ? .55:p.selected===i?1:.75}
        pointerEvents={boxes?'none':'visiblePainted'}>
        {POSE_LIMBS.map(([a,b],index)=>{
          const from=f.keypoints[a]!,to=f.keypoints[b]!;
          if (from.visible===false||to.visible===false) return null;
          return <line key={index} x1={from.x*w} y1={from.y*h} x2={to.x*w} y2={to.y*h}
            stroke={rgb(index)} strokeWidth={2*radius} strokeLinecap="round" cursor="move"
            onPointerDown={e=>{p.select(i);start(e,(dx,dy)=>p.update(i,translatePoseFigure(f,dx,dy)))}}/>;
        })}
        {f.keypoints.map((joint,j)=>joint.visible!==false&&<circle key={j} cx={joint.x*w} cy={joint.y*h}
          r={Math.max(radius*1.55,4*unit)} fill={rgb(j)} stroke={p.selected===i&&!boxes?'white':'none'}
          strokeWidth={unit} cursor="grab" onPointerDown={e=>{
            p.select(i);
            start(e,(dx,dy)=>p.update(i,{...f,keypoints:f.keypoints.map((k,index)=>index===j?
              {...k,x:clampPose(joint.x+dx),y:clampPose(joint.y+dy)}:k)}));
          }}><title>{COCO_JOINTS[j]}</title></circle>)}
      </g>)}
      {boxes?.map((box,i)=>({box,i})).sort((a,b)=>Number(a.i===p.activeBox)-Number(b.i===p.activeBox))
        .map(({box:[x,y,bw,bh],i})=><g key={i} transform={'translate('+x*w+' '+y*h+')'} cursor="move">
          <rect width={bw*w} height={bh*h} stroke={inks[i]} strokeWidth={(p.activeBox===i?3:1.5)*unit}
            fill={inks[i]} fillOpacity=".15" onPointerDown={updateBox(i,false)}/>
          <g onPointerDown={updateBox(i,false)}>
            <rect width={24*unit} height={22*unit} fill="#111827" stroke={inks[i]} strokeWidth={unit}/>
            <text fill="white" fontSize={16*unit} x={7*unit} y={17*unit}>{i+1}</text>
          </g>
          <rect x={bw*w-17*unit} y={bh*h-17*unit} width={17*unit} height={17*unit}
            fill={inks[i]} stroke="white" strokeWidth={unit} cursor="nwse-resize" onPointerDown={updateBox(i,true)}/>
        </g>)}
    </svg>
    <span>{w} × {h} px · {boxes?'拖动框体移动，拖动右下角缩放':'拖动关节摆姿，拖动彩骨移动整个人偶'}</span>
  </section>;
}
