import { clampPose, validatePoseFigures, type PoseFigure } from './pose-skeleton.js';

export type RegionBox = [number,number,number,number];
export interface AlignmentOptions { paddingRatio?:number; includeBackgroundRegion?:boolean }

function span(values:number[],padding:number,head:boolean) {
  const lo=Math.min(...values), hi=Math.max(...values);
  const pad=Math.max(.02,(hi-lo)*padding);
  const start=clampPose(lo-pad-(head ? .05 : 0),0,.92);
  return {start,end:clampPose(hi+pad,start+.08,1),center:(lo+hi)/2};
}

export function alignRegionsFromPoseFigures(figures:readonly PoseFigure[], options:AlignmentOptions={}):RegionBox[] {
  validatePoseFigures(figures);
  const padding=options.paddingRatio??.1;
  if (!Number.isFinite(padding)||padding<0||padding>1) throw new Error('分区余量应在 0 至 1 之间。');
  const bounds=figures.map(f=>{
    const visible=f.keypoints.filter(p=>p.visible!==false);
    return {x:span(visible.map(p=>p.x),padding,false),y:span(visible.map(p=>p.y),padding,true)};
  });
  // Split on the dominant axis of each pair. Keep original figure order for prompt assignments.
  for (const [i,a] of bounds.entries()) for (const b of bounds.slice(i+1)) {
    const overlap=(k:'x'|'y')=>Math.min(a[k].end,b[k].end)-Math.max(a[k].start,b[k].start);
    if (overlap('x')<=.01 || overlap('y')<=.01) continue;
    const axis=Math.abs(a.x.center-b.x.center)>=Math.abs(a.y.center-b.y.center)?'x':'y';
    const [first,last]=a[axis].center<=b[axis].center?[a[axis],b[axis]]:[b[axis],a[axis]];
    const mid=(first.center+last.center)/2;
    first.end=clampPose(mid+.005,first.start+.08,first.end);
    last.start=clampPose(mid-.005,last.start,last.end-.08);
  }
  const result=bounds.map(({x,y}):RegionBox=>[x.start,y.start,Math.max(.08,x.end-x.start),Math.max(.08,y.end-y.start)]);
  if (figures.length===1 || options.includeBackgroundRegion) result.push([0,0,1,1]);
  return result;
}
