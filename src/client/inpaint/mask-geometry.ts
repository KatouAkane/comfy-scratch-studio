export type Point = {x:number; y:number};

// Half-open boundaries sampled at pixel centers, including for reversed drags.
export function fillRectOnMask(mask:Uint8Array,width:number,height:number,
  x0:number,y0:number,x1:number,y1:number,value:0|1) {
  const left=Math.max(0,Math.ceil(Math.min(x0,x1)-.5));
  const right=Math.min(width,Math.ceil(Math.max(x0,x1)-.5));
  if (left>=right) return;
  for(let y=Math.max(0,Math.ceil(Math.min(y0,y1)-.5)); y<Math.min(height,Math.max(y0,y1)-.5); y++)
    mask.fill(value,y*width+left,y*width+right);
}

export function fillPolygonOnMask(mask:Uint8Array,width:number,height:number,points:readonly Point[],value:0|1) {
  if(points.length<3) return;
  for(let y=0;y<height;y++) {
    const row=y+.5;
    const crossings:number[]=[];
    let a=points.at(-1)!;
    for(const b of points) {
      if((a.y>row)!==(b.y>row)) crossings.push(a.x+(row-a.y)*(b.x-a.x)/(b.y-a.y));
      a=b;
    }
    crossings.sort((x,y)=>x-y);
    for(let i=1;i<crossings.length;i+=2) fillRectOnMask(mask,width,height,crossings[i-1]!,y,crossings[i]!,y+1,value);
  }
}

// Two sliding box passes with clipped edges. Cost is linear in pixel count even at 48 px.
export function buildFeatheredOverlayAlpha(mask:Uint8Array,width:number,height:number,featherRadiusPx:number) {
  const radius=Math.max(0,Math.min(48,Math.round(featherRadiusPx)));
  const out=new Uint8ClampedArray(mask.length);
  if(!radius) {
    for(let i=0;i<mask.length;i++) out[i]=mask[i]?255:0;
    return out;
  }
  const tmp=new Float32Array(mask.length);
  function pass(src:Uint8Array|Float32Array,dst:Uint8ClampedArray|Float32Array,
    rows:number,size:number,stride:number,pitch:number,scale:number) {
    for(let row=0;row<rows;row++) {
      const start=row*pitch;
      let sum=0;
      for(let i=-radius;i<size;i++) {
        if(i+radius<size) sum+=src[start+(i+radius)*stride]!;
        if(i>radius) sum-=src[start+(i-radius-1)*stride]!;
        if(i>=0) dst[start+i*stride]=scale*sum/(Math.min(size,i+radius+1)-Math.max(0,i-radius));
      }
    }
  }
  pass(mask,tmp,height,width,1,width,255);
  pass(tmp,out,width,height,width,1,1);
  return out;
}

export function featheredAreaRatio(alpha:Uint8ClampedArray) {
  let sum=0;
  for(const a of alpha) sum+=a/255;
  return Number((sum/Math.max(1,alpha.length)).toFixed(6));
}
