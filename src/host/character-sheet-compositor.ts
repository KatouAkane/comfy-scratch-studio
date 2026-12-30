import { buildPresetWorkspaceAst, type ScratchWorkspaceAst } from '../shared/index.js';
import { insertBlockAfter } from '../client/store/workspace-ops.js';
import { blitRgbaLetterbox, drawBitmapText, encodeRgbaToPng, fillRect, type DecodedRgbaImage } from './xy-grid-compositor.js';
import { backdrop, decodeStaticPng } from './postprocess-raster.js';
import type { GalleryLibrary } from './gallery-library.js';
import { slug as validateSlug, workshopWriter } from './ecosystem-bridge.js';

type Args=Record<string,unknown>;
const views={
  front_full:['正面全身','FRONT','front view, full body'],
  back_full:['背面全身','BACK','back view, full body'],
  side_portrait:['侧面半身','PROFILE','profile view, upper body'],
  expressions_4:['四表情特写','EXPRESSIONS','four close up portraits, happy, angry, surprised, sad']
} as const;
type View=keyof typeof views;
const guard='text, watermark, signature, kanji, hanzi, letters, logo, typography';
function tags(v:unknown) {
  if(!Array.isArray(v)||v.some(s=>typeof s!=='string')) throw Error('特征应为文字列表');
  return v.map(s=>String(s).trim()).filter(Boolean);
}
export function characterWorkspaces(a:Args,remaining:number) {
  const selected=a.views??Object.keys(views);
  if(!Array.isArray(selected)||!selected.length||new Set(selected).size!==selected.length||
    selected.some(v=>typeof v!=='string'||!Object.hasOwn(views,v))) throw Error('设定视图无效');
  if(selected.length>remaining) throw Error('最多 24 个分镜');
  const identity=tags(a.identityTags), outfit=tags(a.outfitTags??[]);
  const name=typeof a.characterName==='string' && a.characterName.trim();
  if(!name||!identity.length) throw Error('请填写角色名和身份特征');
  const arch=a.arch??'illustrious';
  if(!['illustrious','krea2','flux'].includes(String(arch))) throw Error('未知底座');
  const weight=typeof a.lockWeight==='number'?Math.min(.8,Math.max(.65,a.lockWeight)):.72;
  return selected.map((view:View)=>{
    const [label,,pose]=views[view];
    const natural=arch!=='illustrious';
    const base=buildPresetWorkspaceAst(natural?'break_dimension_cinema_lighting':'delicate_brush_anime_wallpaper',{gateMode:'review_first'});
    const blocks={...base.blocks};
    const positive=[...identity,...outfit,pose];
    for(const b of Object.values(blocks)){
      if(b.kind==='prompt_positive') blocks[b.id]={...b,params:{...b.params,tags:positive,
        text:positive.join(', ')+(natural?'. Avoid: '+guard:''), identityTags:[...identity],sheetView:view}};
      if(b.kind==='prompt_negative') blocks[b.id]={...b,params:{...b.params,text:guard,tags:guard.split(', ')}};
      if(b.kind==='image_output_stage') blocks[b.id]={...b,params:{...b.params,guidedCleanBackdrop:true}};
    }
    let ws:ScratchWorkspaceAst={...base,blocks,title:name+' · '+label};
    if(arch==='flux'){
      const r=insertBlockAfter(ws,'model_flux_loader',ws.rootHatId);
      if(!r.ok) throw Error(r.check.reasonZh);
      ws=r.ast;
    }
    const ref=typeof a.referenceImagePath==='string'&&a.referenceImagePath.trim();
    if(ref){
      const r=insertBlockAfter(ws,'reference_character_lock','prompt_pos_1',{params:{
        imagePath:ref,weight,identityTags:[...identity]}});
      if(!r.ok) throw Error(r.check.reasonZh);
      ws=r.ast;
    }
    return ws;
  });
}

type RGB=[number,number,number];
const delta=(a:RGB,b:RGB)=>Math.hypot(a[0]-b[0],a[1]-b[1],a[2]-b[2]);
const hex=(rgb:RGB)=>'#'+rgb.map(v=>Math.round(v).toString(16).padStart(2,'0')).join('').toUpperCase();
function rgb(h:string):RGB { return [parseInt(h.slice(1,3),16),parseInt(h.slice(3,5),16),parseInt(h.slice(5),16)]; }

export function extractDominantForegroundPalette(images:readonly DecodedRgbaImage[]) {
  const bins=new Map<number,{sum:RGB;count:number}>();
  for(const im of images){
    const bg=backdrop(im), p=im.rgba;
    const stride=Math.max(1,Math.floor(Math.sqrt(im.width*im.height/80000)));
    for(let y=0;y<im.height;y+=stride) for(let x=0;x<im.width;x+=stride){
      const j=(y*im.width+x)*4;
      if(p[j+3]!<128) continue;
      const r=p[j]!,g=p[j+1]!,b=p[j+2]!;
      if(Math.min(r,g,b)>230 || delta([r,g,b],bg)<32) continue;
      const key=(r>>4)*256+(g>>4)*16+(b>>4);
      const bin=bins.get(key)??{sum:[0,0,0],count:0};
      bin.sum[0]+=r;bin.sum[1]+=g;bin.sum[2]+=b;bin.count++;
      bins.set(key,bin);
    }
  }
  const colors:RGB[]=[];
  for(const {sum,count} of [...bins.values()].sort((a,b)=>b.count-a.count)){
    const color=sum.map(x=>x/count) as RGB;
    if(colors.every(c=>delta(color,c)>34)) colors.push(color);
    if(colors.length===6) break;
  }
  // A flat illustration may have fewer than four inks. Complete the strip with tonal variants.
  const base=colors[0]??[48,57,75];
  for(const target of [0,210,80,150,40,115,180]){
    if(colors.length>=4) break;
    const tone=base.map(v=>v*.25+target*.75) as RGB;
    if(colors.every(c=>delta(tone,c)>30)) colors.push(tone);
  }
  return colors.map(hex);
}

export async function composeCharacterSheet(a:Args,ids:string[],gallery:GalleryLibrary,shared:string,signal?:AbortSignal) {
  if(ids.length<2||ids.length>6) throw Error('请选择 2 至 6 张成图');
  const writer=await workshopWriter(a,shared,signal);
  const sources=[];
  for(const id of ids){
    signal?.throwIfAborted();
    const {entry,asset}=await gallery.sourceImage(id);
    sources.push({entry,image:decodeStaticPng(asset.bytes)});
  }
  const source=sources[0]!.entry, params=source.workspaceSnapshot.blocks.prompt_pos_1?.params;
  const name=String(a.characterName||source.titleZh.split(' · ')[0]||'角色').trim();
  const identityTags=tags(a.identityTags??params?.identityTags??params?.tags??[]);
  if(!identityTags.length) identityTags.push(String(params?.text||source.positivePromptPreview||'character').split('Avoid:')[0]!.trim()||'character');
  const paletteHex=extractDominantForegroundPalette(sources.map(s=>s.image));
  const W=2400,H=ids.length>3?1960:1500,cols=ids.length===2?2:3;
  const canvas=new Uint8Array(W*H*4);
  const ink:RGB=[26,36,54], white:RGB=[255,255,255], accent:RGB=[68,220,193];
  const rect=(x:number,y:number,w:number,h:number,c:RGB)=>fillRect(canvas,W,H,x,y,w,h,c);
  const label=(text:string,x:number,y:number,w:number,c:RGB,size=3)=>drawBitmapText(canvas,W,H,text,x,y,w,52,size,c,'left');
  rect(0,0,W,H,white); rect(0,0,W,105,ink);rect(44,30,7,45,accent);
  label('角色设定原画卡   /   CHARACTER SHEET',66,26,1500,white,4);
  label(source.arch.toUpperCase()+'   /   '+ids.length+' VIEWS',1780,26,600,accent);
  const cw=Math.floor(2320/cols),ch=(H-318)/(ids.length>3?2:1);
  const viewIds=sources.map(({entry,image},i)=>{
    const key=entry.workspaceSnapshot.blocks.prompt_pos_1?.params.sheetView;
    const view=typeof key==='string'&&Object.hasOwn(views,key)?key as View:Object.keys(views)[i] as View|undefined;
    const x=40+(i%cols)*cw,y=136+Math.floor(i/cols)*ch;
    blitRgbaLetterbox(canvas,W,H,image,x,y,cw-16,ch-82,[240,243,247]);
    label(String(i+1).padStart(2,'0')+' / '+(view?views[view].slice(0,2).join('  '):'原画  ART'),x,y+ch-78,cw-310,ink,2);
    label('SEED '+entry.seed,x+cw-310,y+ch-78,300,ink,2);
    return view??'art_'+i;
  });
  label('主色 / PALETTE',36,H-171,500,ink,2);
  const sw=Math.floor(2320/paletteHex.length);
  paletteHex.forEach((h,i)=>{ rect(40+i*sw,H-112,sw-16,48,rgb(h)); label(h,40+i*sw,H-62,sw,ink); });
  const bytes=encodeRgbaToPng(W,H,canvas);
  const slug=a.shotSlug?writer.slug:validateSlug(name.replace(/[^\p{L}\p{N}_-]+/gu,'_').slice(0,64)||writer.slug);
  const referenceImage=slug+'_character_sheet.png';
  const characterCard={schemaVersion:1,id:slug,name:name||slug,engine:source.arch,identityTags,paletteHex,referenceImage,views:viewIds};
  await writer.write(referenceImage,bytes);
  await writer.write(slug+'.character-card.json',JSON.stringify(characterCard,null,2));
  const archived=await gallery.recordDerivative(source,bytes,'角色设定原画卡 · '+name);
  return {archived,result:{ok:true,entryId:archived.entry.entryId,files:writer.files,paletteHex,characterCard}};
}
