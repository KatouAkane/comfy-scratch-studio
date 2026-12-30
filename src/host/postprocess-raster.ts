import { decodePngToRgba, encodeRgbaToPng, type DecodedRgbaImage } from './xy-grid-compositor.js';

type RGB = [number, number, number];
const unit = (x: number) => Math.min(1, Math.max(0, x));
const byte = (x: number) => Math.round(unit(x / 255) * 255);

export function decodeStaticPng(bytes: Buffer) {
  const unsupported = () => Object.assign(new Error('后处理仅支持非隔行 8/16 位静态 PNG，请先导出静帧。'),
    { code: 'E_POSTPROCESS_UNSUPPORTED_FORMAT', statusCode: 415 });
  if (!bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) ||
      ![8,16].includes(bytes[24]!) || bytes[28] !== 0) throw unsupported();
  for (let i=8; i+12<=bytes.length; i+=12+bytes.readUInt32BE(i)) {
    if (bytes.toString('ascii',i+4,i+8)==='acTL') throw unsupported();
  }
  return decodePngToRgba(bytes);
}

function border(w:number,h:number,visit:(i:number)=>void) {
  for(let x=0;x<w;x++){ visit(x); visit((h-1)*w+x); }
  for(let y=1;y<h-1;y++){ visit(y*w); visit((y+1)*w-1); }
}
export function backdrop({width,height,rgba}:DecodedRgbaImage): RGB {
  return [0,1,2].map(c=>{
    const edge:number[]=[];
    border(width,height,i=>{ if(rgba[i*4+3]!>=128) edge.push(rgba[i*4+c]!); });
    return edge.sort((a,b)=>a-b)[edge.length>>1] ?? 255;
  }) as RGB;
}
export function extractCleanCutoutPng(bytes:Buffer, options:{
  tolerance?:number; defringeStrength?:number; backdropHex?:string
}={}) {
  const image=decodeStaticPng(bytes);
  const {width:w,height:h,rgba:p}=image;
  const hex=options.backdropHex;
  if(hex && !/^#[0-9a-f]{6}$/i.test(hex)) throw Error('背景色应为 #RRGGBB');
  const bg=hex ? [1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)) as RGB : backdrop(image);
  const tolerance=Math.min(96,Math.max(8,options.tolerance??28));
  const strength=unit(options.defringeStrength??.85);
  const mask=new Uint8Array(w*h), queue=new Uint32Array(w*h);
  let end=0;
  function distance(i:number) {
    const j=i*4;
    return Math.sqrt(.30*(p[j]!-bg[0])**2+.5*(p[j+1]!-bg[1])**2+.20*(p[j+2]!-bg[2])**2);
  }
  function visit(i:number) {
    if(mask[i]) return;
    mask[i]=1;
    if(!p[i*4+3] || distance(i)<=tolerance) {
      mask[i]=2;
      queue[end++]=i;
    }
  }
  border(w,h,visit);
  for(let k=0;k<end;k++) {
    const i=queue[k]!;
    if(i%w) visit(i-1);
    if(i%w<w-1) visit(i+1);
    if(i>=w) visit(i-w);
    if(i+w<w*h) visit(i+w);
  }
  // Only refine the two inner rings. Use the original samples throughout to avoid scan-order bias.
  // Mark the second ring once, avoiding a 5x5 scan for every interior foreground pixel.
  for(let i=0;i<mask.length;i++){
    if(mask[i]!==1) continue;
    const x=i%w,y=Math.floor(i/w);
    for(let v=Math.max(0,y-1);v<=Math.min(h-1,y+1);v++)
      for(let u=Math.max(0,x-1);u<=Math.min(w-1,x+1);u++)
        if(!mask[v*w+u]) mask[v*w+u]=3;
  }
  const out=p.slice();
  for(let i=0;i<w*h;i++){
    const j=i*4;
    if(mask[i]===2){ out[j+3]=0; continue; }
    if(!mask[i]) continue;
    const x=i%w,y=Math.floor(i/w);
    let outside=0, near=0, core=i, contrast=distance(i);
    for(let v=Math.max(0,y-2);v<=Math.min(h-1,y+2);v++)
      for(let u=Math.max(0,x-2);u<=Math.min(w-1,x+2);u++){
        const k=v*w+u;
        if(mask[k]===2){
          outside++;
          if(Math.abs(v-y)<=1 && Math.abs(u-x)<=1) near++;
        } else if(mask[k]!==1 && p[k*4+3]!>=250) {
          const d=distance(k);
          if(d>contrast){ contrast=d; core=k; }
        }
      }
    if(!outside) continue;
    const ratio=unit(distance(i)/Math.max(contrast,1));
    // Do not erode enclosed highlights on the second ring.
    if(!near && (ratio<.2 || ratio>=.99 || Math.min(p[j]!,p[j+1]!,p[j+2]!)>=245)) continue;
    const alpha=near ? .8*ratio+.2*(1-near/9) : .75+.25*ratio;
    out[j+3]=byte(p[j+3]!*alpha);
    if(alpha<=.02 || alpha>=.99) continue;
    for(let c=0;c<3;c++){
      const value=p[j+c]!;
      const clean=byte((value-(1-alpha)*bg[c]!)/Math.max(alpha,.15));
      const mix=core===i ? 0 : 1-alpha;
      out[j+c]=byte(value+strength*(clean*(1-mix)+p[core*4+c]!*mix-value));
    }
  }
  return encodeRgbaToPng(w,h,out,{alpha:true,softwareTag:''});
}

export function renderMangaScreentonePng(bytes:Buffer, options:{
  lpi?:number; preserveLineArt?:boolean; paperWhiteThreshold?:number
}={}) {
  const {width:w,height:h,rgba:p}=decodeStaticPng(bytes);
  const step=300/Math.max(25,Math.min(90,options.lpi??45));
  const paper=options.paperWhiteThreshold??240;
  const luminance=new Float32Array(w*h);
  for(let i=0;i<w*h;i++) luminance[i]=.2126*p[i*4]!+.7152*p[i*4+1]!+.0722*p[i*4+2]!;
  const cell=(t:number)=>t*Math.SQRT1_2/step-Math.round(t*Math.SQRT1_2/step);
  for(let i=0;i<w*h;i++){
    const x=i%w,y=Math.floor(i/w), l=luminance[i]!;
    const peak=Math.max(luminance[x?i-1:i]!,luminance[x<w-1?i+1:i]!,luminance[i-w]??l,luminance[i+w]??l);
    let shade=255;
    if(l<36 || (options.preserveLineArt!==false && l<132 && peak-l>44)) shade=0;
    else if(l<paper){
      const tone=unit((l-38)/(paper-38));
      const ink=1-tone*tone*(3-2*tone);
      const radius=Math.sqrt(Math.min(ink,1-ink)/Math.PI);
      const u=Math.abs(cell(x+y)),v=Math.abs(cell(y-x));
      const d=ink>.5 ? Math.hypot(.5-u,.5-v) : Math.hypot(u,v);
      const dot=unit(.5+(radius-d)*step);
      shade=byte(255*(ink>.5 ? dot : 1-dot));
    }
    p.fill(shade,i*4,i*4+3);
  }
  return encodeRgbaToPng(w,h,p,{alpha:true,softwareTag:''});
}
