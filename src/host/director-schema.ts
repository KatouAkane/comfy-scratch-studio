import { elevations,azimuths,framings,moods } from '../shared/camera-lighting-compass.js';

const num={type:'number'} as const;
const str={type:'string'} as const;
const bool={type:'boolean'} as const;
const choice=(values:object)=>({type:'string' as const,enum:Object.keys(values)});
const figures={
  type:'array',description:'1 to 3 figures, each with 18 normalized COCO keypoints in index order.',
  items:{type:'object',additionalProperties:false,required:['figureId','labelZh','keypoints'],properties:{
    figureId:str,labelZh:str,keypoints:{type:'array',items:{
      type:'object',additionalProperties:false,required:['x','y'],properties:{x:num,y:num,visible:bool},
    }},
  }},
} as const;
const camera={
  elevation:choice(elevations),azimuth:choice(azimuths),shotFraming:choice(framings),
  lightingMood:choice(moods),keyLightDeg:num,rimLightEnabled:bool,rimLightDeg:num,
};
export const directorParameters={
  action:{type:'string',enum:['patch_blocks','compose_openpose_skeleton','align_regions_from_pose','apply_camera_lighting']},
  openposeSkeleton:{type:'object',additionalProperties:false,required:['figures'],properties:{figures}},
  regionAlignment:{type:'object',additionalProperties:false,properties:{
    figures,paddingRatio:num,includeBackgroundRegion:bool,
    boxes:{type:'array',description:'2 to 4 normalized [x,y,width,height] rectangles instead of figures.',
      items:{type:'array',items:num}},
    prompts:{type:'array',items:str},strengths:{type:'array',items:num},
  }},
  cameraLighting:{type:'object',additionalProperties:false,required:Object.keys(camera),properties:camera},
} as const;
