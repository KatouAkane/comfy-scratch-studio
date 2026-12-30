import {useEffect,useRef,useState} from 'react';
import { directorCanvas,directorChain,type DirectorEdit } from '../../compiler/director.js';
import { regionBoxes } from '../../compiler/creative.js';
import { DEFAULT_CAMERA,POSE_TEMPLATES,alignRegionsFromPoseFigures,inferWorkspaceChainArch,
  mirrorPoseFigureHorizontal,scalePoseFigure,translatePoseFigure,type PoseFigure,type RegionBox,
  type ScratchWorkspaceAst } from '../../shared/index.js';
import { CameraCompassPanel } from './CameraCompassPanel.js';
import { PoseCanvasPanel,inks } from './PoseCanvasPanel.js';

const tabs={pose:'彩骨摆姿',regions:'分区框与骨骼对齐',camera:'机位焦段与布光罗盘'};
const actions={pose:'应用 OpenPose 骨骼',regions:'应用分区到积木链',camera:'写入正向提示词'};
export type DirectorTab=keyof typeof tabs;
interface Props {
  workspace:ScratchWorkspaceAst;
  initialTab:DirectorTab;
  apply:(edit:DirectorEdit)=>Promise<void>;
  close:()=>void;
}
const replace=<T,>(array:readonly T[],index:number,item:T)=>array.map((v,i)=>index===i?item:v);
const halves:RegionBox[]=[[0,0,.5,1],[.5,0,.5,1]];

export function DirectorBoardDrawer({workspace,initialTab,apply,close}:Props) {
  const dialog=useRef<HTMLDialogElement>(null);
  const [tab,setTab]=useState(initialTab);
  const [figures,setFigures]=useState<readonly PoseFigure[]>(POSE_TEMPLATES[0].figures);
  const [selected,select]=useState(0);
  const current=figures[selected]!;
  const update=(i:number,f:PoseFigure)=>setFigures(old=>replace(old,i,f));
  const [reference,setReference]=useState<string>();
  const regional=directorChain(workspace).find(b=>b.kind==='regional_multi_subject');
  const [boxes,setBoxes]=useState<RegionBox[]>(()=>{
    const raw=regional?regionBoxes(regional):[];
    return raw.length>=2?raw:halves;
  });
  const [fields,setFields]=useState(()=>inks.map((_,i)=>({
    prompt:String(regional?.params['region'+(i+1)+'Prompt']??''),
    strength:Number(regional?.params['region'+(i+1)+'Strength']??1),
  })));
  const [activeBox,selectBox]=useState(0);
  const [background,setBackground]=useState(false);
  const [camera,setCamera]=useState(DEFAULT_CAMERA);
  const [busy,setBusy]=useState(false);
  const [status,setStatus]=useState('');
  const {width,height}=directorCanvas(workspace);
  const arch=inferWorkspaceChainArch(workspace);
  useEffect(()=>{
    const modal=dialog.current!;
    modal.showModal();
    modal.querySelector<HTMLElement>('nav button[aria-pressed="true"]')?.focus();
    return ()=>modal.close();
  },[]);
  useEffect(()=>()=>{if(reference) URL.revokeObjectURL(reference)},[reference]);
  function load(index:number) {
    const list=POSE_TEMPLATES[index]!.figures;
    if(list.length>1) {setFigures(list);select(0);return}
    const next=list[0]!;
    const neck=current.keypoints[1]!,origin=next.keypoints[1]!;
    update(selected,{...translatePoseFigure(next,figures.length===1?0:neck.x-origin.x,0),
      figureId:current.figureId,labelZh:current.labelZh});
  }
  function addFigure() {
    const i=figures.length;
    const first=POSE_TEMPLATES[0].figures[0]!;
    const next=translatePoseFigure(first,i===1?-.29:.29,0);
    setFigures([...figures,{...next,figureId:String(i+1),labelZh:'人偶 '+(i+1)}]);
    select(i);
  }
  async function submit(all=false) {
    const edit:DirectorEdit={};
    if(all||tab==='pose') edit.openposeSkeleton={figures};
    if(all||tab==='regions') edit.regionAlignment={boxes,prompts:fields.map(f=>f.prompt),strengths:fields.map(f=>f.strength)};
    if(all||tab==='camera') edit.cameraLighting=camera;
    setBusy(true);
    try {
      await apply(edit);
      setStatus('已写入画布，可撤销');
    } catch(error) {setStatus(error instanceof Error?error.message:String(error))}
    finally {setBusy(false)}
  }
  return <dialog className="cs-director cs-mono" ref={dialog} aria-label="构图导演板"
    onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <header className="cs-dir-row"><strong>构图导演板</strong><span>{arch.toUpperCase()}</span>
      <button disabled={busy} onClick={close}>关闭</button></header>
    <nav className="cs-dir-row">{(Object.keys(tabs) as DirectorTab[]).map(k=>
      <button type="button" key={k} ref={el=>el?.toggleAttribute('autofocus',tab===k)} aria-pressed={tab===k} onClick={()=>{setTab(k);setStatus('')}}>{tabs[k]}</button>)}</nav>
    <div className="cs-dir-layout" key={tab}>
      {tab==='camera'?<CameraCompassPanel spec={camera} change={setCamera} arch={arch}/>:<>
        <PoseCanvasPanel {...{figures,update,selected,select,reference,width,height,activeBox,selectBox}}
          boxes={tab==='regions'?boxes:undefined} changeBox={(i,b)=>setBoxes(old=>replace(old,i,b))}/>
        {tab==='pose'?<section className="cs-dir-tools">
          <div className="cs-dir-row">
            {figures.map((f,i)=><button key={i} aria-pressed={selected===i} onClick={()=>select(i)}>{f.labelZh}</button>)}
            <button disabled={figures.length===3} onClick={addFigure}>+ 人偶</button>
            <button disabled={figures.length===1} onClick={()=>{
              setFigures(figures.filter((_,i)=>i!==selected).map((f,i)=>({...f,figureId:String(i+1),labelZh:'人偶 '+(i+1)})));
              select(0);
            }}>删除人偶</button>
          </div>
          <div className="cs-dir-row">
            <button onClick={()=>update(selected,scalePoseFigure(current,.9))}>缩小 10%</button>
            <button onClick={()=>update(selected,scalePoseFigure(current,1.1))}>放大 10%</button>
            <button onClick={()=>update(selected,mirrorPoseFigureHorizontal(current))}>水平镜像</button>
          </div>
          <strong>姿势模板</strong>
          <div className="cs-dir-templates">{POSE_TEMPLATES.map((t,i)=>
            <button key={t.id} onClick={()=>load(i)}>{t.labelZh}</button>)}</div>
          <label>本地参考垫图 · 仅在画板显示
            <input type="file" accept="image/png,image/jpeg,image/webp" onChange={e=>{
              const file=e.target.files?.[0];
              if(file) setReference(URL.createObjectURL(file));
              e.target.value='';
            }}/></label>
          {reference&&<button onClick={()=>setReference(undefined)}>移除垫图</button>}
        </section>:<section className="cs-dir-tools">
          <div className="cs-dir-row">
            <button onClick={()=>{
              setBoxes(alignRegionsFromPoseFigures(figures,{includeBackgroundRegion:background}));selectBox(0);
            }}>按当前人偶骨骼自动对齐分区</button>
            <label><input type="checkbox" checked={background||figures.length===1} disabled={figures.length===1}
              onChange={e=>setBackground(e.target.checked)}/>含背景</label>
          </div>
          <div className="cs-dir-row">
            <button disabled={boxes.length>=4} onClick={()=>{selectBox(boxes.length);setBoxes([...boxes,[.3,.3,.4,.4]])}}>+ 新增分区</button>
            <button disabled={boxes.length<=2} onClick={()=>{
              setBoxes(boxes.filter((_,i)=>i!==activeBox));
              setFields([...fields.filter((_,i)=>i!==activeBox),{prompt:'',strength:1}]);selectBox(0);
            }}>删除分区</button>
          </div>
          {boxes.map(([x,y,w,h],i)=>{
            const f=fields[i]!;
            return <div className="cs-dir-region" key={i} style={{borderLeftColor:inks[i]}} onFocus={()=>selectBox(i)}>
              <div className="cs-dir-row"><button aria-pressed={activeBox===i} onClick={()=>selectBox(i)}>区域 {i+1}</button>
                <span>{(x*100).toFixed(1)}%, {(y*100).toFixed(1)}% · {Math.round(w*width)} × {Math.round(h*height)} px</span></div>
              <input aria-label={'区域'+(i+1)+'描述'} placeholder="角色、服饰或环境" type="text" value={f.prompt}
                onChange={e=>setFields(replace(fields,i,{...f,prompt:e.target.value}))}/>
              <label className="cs-dir-row">强度 {f.strength.toFixed(2)}
                <input type="range" min="0" max="10" step=".05" value={f.strength}
                  onChange={e=>setFields(replace(fields,i,{...f,strength:Number(e.target.value)}))}/></label>
            </div>;
          })}
        </section>}
      </>}
    </div>
    <footer className="cs-dir-row"><span role="status">{status}</span>
      <button disabled={busy} onClick={()=>void submit(true)}>应用全部三项</button>
      <button className="cs-dir-apply" disabled={busy} onClick={()=>void submit()}>{actions[tab]}</button>
    </footer>
  </dialog>;
}
