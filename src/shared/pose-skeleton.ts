export interface PoseKeypoint18 { readonly x:number; readonly y:number; readonly visible?:boolean }
export interface PoseFigure {
  readonly figureId:string;
  readonly labelZh:string;
  readonly keypoints:readonly PoseKeypoint18[];
}

export const COCO_JOINTS = ['nose','neck','r_shoulder','r_elbow','r_wrist','l_shoulder','l_elbow','l_wrist',
  'r_hip','r_knee','r_ankle','l_hip','l_knee','l_ankle','r_eye','l_eye','r_ear','l_ear'] as const;
export const POSE_LIMBS = [[1,2],[1,5],[2,3],[3,4],[5,6],[6,7],[1,8],[8,9],[9,10],
  [1,11],[11,12],[12,13],[1,0],[0,14],[14,16],[0,15],[15,17]] as const;
export const POSE_COLORS = [
  [255,0,0],[255,85,0],[255,170,0],[255,255,0],[170,255,0],[85,255,0],
  [0,255,0],[0,255,85],[0,255,170],[0,255,255],[0,170,255],[0,85,255],
  [0,0,255],[85,0,255],[170,0,255],[255,0,255],[255,0,170],[255,0,85],
] as const;

export function validatePoseFigures(figures:readonly PoseFigure[]) {
  if (!Array.isArray(figures) || figures.length < 1 || figures.length > 3 ||
      figures.some((f:PoseFigure)=>!f || typeof f.figureId !== 'string' || typeof f.labelZh !== 'string' ||
        !Array.isArray(f.keypoints) || f.keypoints.length !== 18 ||
        f.keypoints.some(p=>!p || ![p.x,p.y].every(v=>Number.isFinite(v) && v>=0 && v<=1) ||
          (p.visible !== undefined && typeof p.visible !== 'boolean')) ||
        !f.keypoints.some(p=>p.visible !== false))) throw new Error('请使用 1 至 3 个有效的 COCO-18 人偶。');
}

export function clampPose(n:number, low=0, high=1) {
  return Math.min(high,Math.max(low,n));
}
export function translatePoseFigure(f:PoseFigure, dx:number, dy:number):PoseFigure {
  const xs=f.keypoints.map(p=>p.x), ys=f.keypoints.map(p=>p.y);
  dx=clampPose(dx,-Math.min(...xs),1-Math.max(...xs));
  dy=clampPose(dy,-Math.min(...ys),1-Math.max(...ys));
  return {...f,keypoints:f.keypoints.map(p=>({...p,x:p.x+dx,y:p.y+dy}))};
}
export function scalePoseFigure(f:PoseFigure, factor:number):PoseFigure {
  const points=f.keypoints;
  const scale=(key:'x'|'y')=>{
    const center=points.reduce((n,p)=>n+p[key],0)/points.length;
    return (p:PoseKeypoint18)=>clampPose(center+(p[key]-center)*clampPose(factor,.25,2));
  };
  const x=scale('x'),y=scale('y');
  return {...f,keypoints:points.map(p=>({...p,x:x(p),y:y(p)}))};
}
export function mirrorPoseFigureHorizontal(f:PoseFigure):PoseFigure {
  return {...f,keypoints:[0,1,5,6,7,2,3,4,11,12,13,8,9,10,15,14,17,16].map(i=>{
    const p=f.keypoints[i]!;
    return {...p,x:1-p.x};
  })};
}

// Coordinates in hundredths of the canvas. Eyes and ears follow the nose and head turn.
function pose(id:string,labelZh:string,coords:number[],turn=0) {
  const nx=coords[0]!, ny=coords[1]!;
  const face=[nx-1.7-turn,ny-1.8,nx+1.7-turn,ny-1.8,nx-4-turn,ny,nx+4-turn,ny];
  const values=[...coords,...face];
  const figure:PoseFigure={figureId:'1',labelZh:'人偶 1',keypoints:Array.from({length:18},(_,i)=>({
    x:values[2*i]!/100,y:values[2*i+1]!/100,
  }))};
  return {id,labelZh,figures:[figure]};
}
const talk=pose('duo_facing_talk','双人对视交流',
  [33,12,30,21,24,22,21,37,32,43,36,22,39,36,47,30,25,51,24,72,22,94,35,51,36,71,40,93],2);
talk.figures.push({...mirrorPoseFigureHorizontal(talk.figures[0]!),figureId:'2',labelZh:'人偶 2'});
export const POSE_TEMPLATES = [
  pose('standing_neutral','自然标准站姿',[50,12,50,21,40,22,38,37,37,51,60,22,62,37,63,51,44,51,43,72,42,94,56,51,57,72,58,94]),
  pose('contrapposto_fashion','时尚重心侧移站姿',[47,12,48,21,38,20,31,35,43,42,58,23,60,38,62,52,47,52,47,73,48,94,59,49,54,71,65,92]),
  pose('walking_forward','自然迈步前行',[51,12,51,21,42,23,39,36,44,47,60,20,64,36,57,49,45,51,42,72,36,95,56,52,60,70,57,88]),
  pose('running_dynamic','动态冲刺奔跑',[62,14,57,23,49,23,34,31,23,21,65,25,69,38,78,27,39,48,31,66,11,57,51,50,70,57,64,82],2),
  pose('sitting_relaxed','端坐椅姿',[47,19,47,28,38,29,37,43,48,55,56,29,60,43,68,54,42,58,55,62,53,84,53,58,72,60,74,83],1),
  pose('crossed_arms','双臂胸前环抱',[50,12,50,21,40,22,38,38,56,32,60,22,62,36,44,30,44,51,43,72,42,94,56,51,58,72,62,94]),
  pose('waving_greeting','单手挥手致意',[50,13,50,22,40,23,28,20,26,5,60,23,63,38,62,52,44,52,45,73,46,95,56,52,58,73,64,94]),
  pose('reaching_hand','向前伸手互动',[49,13,47,22,39,23,33,36,30,49,55,21,66,28,77,24,39,52,36,73,32,95,51,51,57,71,62,92],2),
  pose('combat_guard','格斗戒备架势',[54,17,51,26,42,28,38,42,47,29,60,26,71,34,69,19,41,54,29,70,20,91,53,54,69,68,75,90],1),
  pose('looking_back','侧身回眸',[43,12,47,21,52,20,55,35,56,48,42,23,39,38,44,51,55,51,58,73,59,94,46,51,42,72,49,93],-2),
  pose('kneeling_crouch','单膝半蹲',[51,20,49,29,41,30,37,44,34,58,57,31,62,45,72,55,39,59,36,81,15,82,51,59,71,58,74,81],1),
  talk,
] as const;
