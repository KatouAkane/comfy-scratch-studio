import { regionBoxes } from '../../compiler/creative.js';
import { useId, useState } from 'react';
import { BLOCK_CATALOG, type BlockParamValue } from '../../shared/index.js';
import { ParamHint } from './LearningMode.js';
import { BLOCK_LEARNING_COPY } from './learning-copy.js';
import { frameLimit } from './learning-quests.js';
import { useCoach } from './LearningCoach.js';
import type { ScratchBlockCardProps } from './ScratchBlockCard.js';

type Props = Pick<ScratchBlockCardProps,'block'|'onUpdateParam'|'localModels'|'installedCustomNodes'>;

export function CreativeBlockControls({block,onUpdateParam,localModels,installedCustomNodes}:Props) {
  const coach = useCoach();
  const id = useId();
  const [images,setImages] = useState<Record<string,string>>({});
  const kind = block.kind;
  const p = {...BLOCK_CATALOG[kind].defaultParams,...block.params};
  const update = (key:string,value:BlockParamValue)=>onUpdateParam(block.id,key,value);
  const label = (key:string)=><span>{BLOCK_LEARNING_COPY[kind].params[key]?.labelZh}<ParamHint kind={kind} param={key}/></span>;
  const select = (key:string,choices:Record<string,string>)=><label>{label(key)}
    <select className="cs-well-select" value={String(p[key])} onChange={e=>update(key,e.target.value)}>
      {Object.entries(choices).map(([value,text])=><option key={value} value={value}>{text}</option>)}
    </select></label>;
  const text = (key:string,list?:readonly string[],placeholder?:string)=><label>{label(key)}
    {placeholder ? <textarea className="cs-well-textarea" value={String(p[key])} placeholder={placeholder}
      onChange={e=>update(key,e.target.value)}/> : <input className="cs-well-input" value={String(p[key] ?? '')}
      list={list ? id+key : undefined} onChange={e=>update(key,e.target.value)}/>}
    {list && <datalist id={id+key}>{list.map(name=><option key={name} value={name}/>)}</datalist>}
  </label>;
  const slider = (key:string,max=1,step=.01,min=0)=><label className="cs-mono">{label(key)}
    <input type="range" min={min} max={max} step={step} value={Number(p[key])} onChange={e=>update(key,Number(e.target.value))}/>
    <output>{Number(p[key]).toFixed(step>=1?0:step===.001?3:2)}</output></label>;
  const image = (key:string)=>{
    const filename=String(p[key] ?? '').trim();
    const preview = images[filename] ?? (/^[^/\\:]+\.(png|jpe?g|webp|gif|avif)$/i.test(filename)
      ? coach?.store.resolveAssetUrl('comfy-scratch/api/media/view?type=input&filename='+encodeURIComponent(filename))
      : undefined);
    return <div>{text(key)}
      {preview && <img width="72" alt="参考图" src={preview}/>}
      <label>上传<input type="file" accept="image/png,image/jpeg,image/webp" onChange={async e=>{
        const file = e.target.files?.[0];
        e.target.value='';
        if (!file || !coach) return;
        const url = await coach.store.uploadCreative(block.id,key,file);
        const name = coach.store.getSnapshot().workspace.blocks[block.id]?.params[key];
        if (url && name) setImages(old=>({...old,[String(name)]:coach.store.resolveAssetUrl(url)}));
      }}/></label>
      <small>也可从画廊送入输入目录，填入文件名。</small>
    </div>;
  };
  const active = (node:string)=>installedCustomNodes?.some(x=>x.nodeId===node && x.state==='installed_enabled');
  const wan = p.engineMode==='wan_i2v';
  const triple = p.layoutMode==='left_center_right';
  const custom = p.layoutMode==='custom_boxes';
  const vertical = p.layoutMode==='top_bottom';
  const env=coach?.snapshot.env;
  const remote=coach?.snapshot.health.remoteCompute;
  const vram=remote?.connected ? remote.vramTotalBytes : env?.twinActiveProfileId==='mirror_host_gpu' || coach?.snapshot.health.simulatorMode==='disabled'
    ? env?.report?.detectedGpu.vramTotalBytes : env?.twinProfiles.find(t=>t.profileId===env.twinActiveProfileId)?.vramTotalBytes;
  const limit = frameLimit(vram && vram < 10*2**30 ? 'safe_720p' : coach?.snapshot.compiled.tier ?? 'balanced_864p');
  return <div className="cs-w4 cs-ctrl-stack cs-creative" data-creative-kind={kind}>
    {kind==='model_flux_loader' && <>
      {select('fluxVariant',{dev:'Flux.1 Dev 高画质',schnell:'Flux.1 Schnell 4步极速',kontext:'Flux Kontext 指令改图'})}
      {text('unetName',localModels?.unetModels)}
      {/\.gguf$/i.test(String(p.unetName)) && <span>GGUF 量化 {!active('comfyui_gguf') && '· 请在环境抽屉安装并启用 ComfyUI-GGUF'}</span>}
      {text('clipName1',localModels?.clipModels)}{text('clipName2',localModels?.clipModels)}{text('vaeName',localModels?.vaeModels)}
      {select('weightDtype',{default:'跟随文件',fp8_e4m3fn:'FP8',fp8_e4m3fn_fast:'FP8 快速'})}
      {slider('guidance',10,.1)}
    </>}
    {kind==='reference_character_lock' && <>
      {image('imagePath')}
      {select('engineMode',{auto:'自动适配',ipadapter_plus:'IPAdapter Plus 锁脸',native_latent_guide:'原生潜空间参考引导'})}
      {p.engineMode==='ipadapter_plus' && !active('comfyui_ipadapter_plus') && <span>请安装并启用 comfyui_ipadapter_plus</span>}
      {slider('weight')}<b className="cs-mono">黄金区间 0.65 至 0.80</b>
      {select('weightMode',{face_and_style:'脸部与画风',style_transfer:'风格迁移',composition:'构图'})}
      {slider('startAt')}{slider('endAt')}{text('identityTags')}
      <details><summary>高级编码器与适配器文件名</summary>{text('clipVisionName')}{text('ipadapterFile')}</details>
    </>}
    {kind==='regional_multi_subject' && <>
      {select('layoutMode',{left_right:'左右双人防串色',top_bottom:'上下远近分层',left_center_right:'左中右三人',custom_boxes:'自定义坐标框'})}
      <svg width="80" height="40" viewBox="0 0 90 45" fill="none" stroke="currentColor" aria-label="分区示意">
        <rect x="1" y="1" width="88" height="43"/>
        <path d={vertical?'M1 22H89':triple?'M30 1V44M60 1V44':custom?'M8 8h35v25H8ZM48 18h33v22H48Z':'M45 1V44'}/>
      </svg>
      <button type="button" data-director-tab="regions" className="cs-toolbar-btn">打开构图导演板</button>
      {Array.from({length:custom?Math.max(2,Math.min(4,regionBoxes(block).length)):triple?3:2},(_,i)=><div key={i}>
        {text('region'+(i+1)+'Prompt',undefined,'只描述这一侧的角色')}{slider('region'+(i+1)+'Strength',2)}
      </div>)}
      {custom && text('customBoxesJson',undefined,'[[0,0,0.5,1],[0.5,0,0.5,1]]')}{slider('overlapFeatherPx',256,8)}
    </>}
    {kind==='image_instruction_edit' && <>
      {image('imagePath')}{image('secondaryImagePath')}
      {text('instructionText',undefined,'把外套换成蓝色牛仔夹克，保留表情与背景光线')}{slider('preserveStrength')}
      <small>Qwen-Image-Edit 可零字节共享已有的 Qwen3VL CLIP + VAE。</small>
    </>}
    {kind==='video_motion_i2v' && <>
      {label('engineMode')}
      <div>{['parallax_25d','wan_i2v'].map((value,i)=><button type="button" key={value} aria-pressed={value===p.engineMode}
        onClick={()=>update('engineMode',value)}>{i?'Wan 2.1/2.2 AI 微动效':'0 显存 2.5D 呼吸视差'}</button>)}</div>
      {image('sourceImagePath')}
      {select('motionPreset',{gentle_breath:'呼吸',slow_push_in:'缓慢推近',pan_horizontal:'横移',cinematic_drift:'电影漂移'})}
      {slider('motionAmplitude',.25,.001)}
      <div>{label('frameCount')}{[17,33,49,65].map(n=><button type="button" key={n} aria-pressed={n===p.frameCount}
        disabled={wan && n>limit} onClick={()=>update('frameCount',n)}>{n} 帧</button>)}
        <span className="cs-mono"> {(Number(p.frameCount)/Number(p.fps)).toFixed(2)} 秒</span></div>
      {slider('fps',60,1,1)}
      <label>{label('loopSeamless')}<input type="checkbox" checked={Boolean(p.loopSeamless)} onChange={e=>update('loopSeamless',e.target.checked)}/></label>
      <b className="cs-video-lock cs-mono">Wan · 4k+1 上限 {limit} 帧 · ⬡ VAEDecodeTiled 512/64/64/8</b>
      {wan ? <>{text('videoModelName',localModels?.unetModels)}{text('videoTextEncoderName',localModels?.clipModels)}
        {text('videoVaeName',localModels?.vaeModels)}{text('motionPrompt',undefined,'发丝随风轻轻摆动')}</>
        : <button type="button" onClick={()=>void coach?.store.renderParallax(block.id)}>零显存秒出 2.5D 微动效 (.webp)</button>}
    </>}
  </div>;
}
