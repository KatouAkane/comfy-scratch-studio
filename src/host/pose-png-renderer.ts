import { crc32, deflateSync } from 'node:zlib';
import { clampPose, POSE_COLORS, POSE_LIMBS, validatePoseFigures, type PoseFigure, type PoseKeypoint18 } from '../shared/pose-skeleton.js';

function chunk(name:string,data:Buffer) {
  const result=Buffer.alloc(data.length+12);
  result.writeUInt32BE(data.length);
  result.write(name,4,'ascii');
  data.copy(result,8);
  result.writeUInt32BE(crc32(result.subarray(4,-4)),data.length+8);
  return result;
}

export function renderOpenPoseSkeletonPng({figures,width,height}:{
  figures:readonly PoseFigure[]; width:number; height:number;
}):Buffer {
  validatePoseFigures(figures);
  if (![width,height].every(n=>Number.isInteger(n)&&n>=64&&n<=2048&&n%8===0))
    throw new RangeError('骨骼画幅要求 64 至 2048 像素，宽高均须为 8 的倍数。');
  // The leading zero byte on each RGB row is the PNG None filter.
  const stride=1+width*3, rows=Buffer.alloc(stride*height);
  const radius=Math.max(1,Math.min(width,height)/160);
  function capsule(a:PoseKeypoint18,b:PoseKeypoint18,r:number,index:number) {
    if (a.visible===false||b.visible===false) return;
    const ax=a.x*(width-1),ay=a.y*(height-1),bx=b.x*(width-1),by=b.y*(height-1);
    const dx=bx-ax,dy=by-ay,len2=dx*dx+dy*dy;
    const left=Math.max(0,Math.floor(Math.min(ax,bx)-r-1));
    const top=Math.max(0,Math.floor(Math.min(ay,by)-r-1));
    const right=Math.min(width-1,Math.ceil(Math.max(ax,bx)+r+1));
    const bottom=Math.min(height-1,Math.ceil(Math.max(ay,by)+r+1));
    const color=POSE_COLORS[index]!;
    for (let y=top;y<=bottom;y++) for (let x=left;x<=right;x++) {
      const t=len2?clampPose(((x-ax)*dx+(y-ay)*dy)/len2):0;
      const u=x-ax-t*dx,v=y-ay-t*dy;
      const alpha=clampPose(r+.5-Math.sqrt(u*u+v*v));
      if (!alpha) continue;
      for(let c=0;c<3;c++) {
        const offset=y*stride+1+x*3+c;
        rows[offset]=Math.round(rows[offset]!*(1-alpha)+color[c]!*alpha);
      }
    }
  }
  for (const f of figures) POSE_LIMBS.forEach(([a,b],i)=>capsule(f.keypoints[a]!,f.keypoints[b]!,radius,i));
  for (const f of figures) f.keypoints.forEach((p,i)=>capsule(p,p,radius*1.55,i));
  const header=Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height,4);
  header[8]=8; header[9]=2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))]);
}
