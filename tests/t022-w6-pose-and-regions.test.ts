import {inflateSync} from 'node:zlib';
import {afterEach,expect,it} from 'vitest';
import {mkdtemp,mkdir,rm,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {buildPresetWorkspaceAst,POSE_TEMPLATES,translatePoseFigure,mirrorPoseFigureHorizontal,scalePoseFigure,
  alignRegionsFromPoseFigures,COMFY_SCRATCH_AUTH_TOKEN_HEADER,type ScratchWorkspaceAst} from '../src/shared/index.js';
import {renderOpenPoseSkeletonPng} from '../src/host/pose-png-renderer.js';
import {sniffSafeRasterImage} from '../src/host/network-security.js';
import {parsePngHeader,Rx9070XtSimulator} from '../src/simulator/index.js';
import {startLocalStudioServer} from '../src/adapters/agy/local-studio-server.js';
import {compileWorkspaceAst,exportAnnotatedLiteGraphJson,inspectAndSanitizeWildWorkflow} from '../src/compiler/index.js';
import {directorChain,editDirectorWorkspace} from '../src/compiler/director.js';
import {insertBlockAfter} from '../src/client/store/workspace-ops.js';

const one=POSE_TEMPLATES[0].figures[0]!;
const pair=POSE_TEMPLATES[11].figures;
const trio=[...pair,{...one,figureId:'3'}];
const base=buildPresetWorkspaceAst('break_dimension_cinema_lighting',{gateMode:'review_first'});
const prompts=['red cape','white coat','black hair','forest'];
const strengths=[.8,.9,1,1.1];

it('has twelve COCO-18 poses and mirrors every anatomical pair including eyes and ears',()=>{
  expect(POSE_TEMPLATES).toHaveLength(12);
  expect(pair).toHaveLength(2);
  for(const t of POSE_TEMPLATES) for(const f of t.figures) {
    expect(f.keypoints).toHaveLength(18);
    expect(f.keypoints.every(p=>[p.x,p.y].every(n=>n>=0&&n<=1))).toBe(true);
  }
  const waving=POSE_TEMPLATES[6].figures[0]!;
  const mirrored=mirrorPoseFigureHorizontal(waving);
  [0,1,5,6,7,2,3,4,11,12,13,8,9,10,15,14,17,16].forEach((j,i)=>{
    const k=waving.keypoints[j]!;
    expect(mirrored.keypoints[i]).toEqual({...k,x:1-k.x});
  });
  const shifted=translatePoseFigure(one,.1,-.05);
  expect(shifted.keypoints[1]!.x).toBeCloseTo(.6);
  expect(shifted.keypoints[1]!.y).toBeCloseTo(.16);
  expect(Math.max(...translatePoseFigure(one,4,3).keypoints.map(p=>p.x))).toBe(1);
  expect(scalePoseFigure(one,.5).keypoints[2]!.x).toBeCloseTo(.45);
  expect(scalePoseFigure(one,.1)).toEqual(scalePoseFigure(one,.25));
  expect(scalePoseFigure(one,3)).toEqual(scalePoseFigure(one,2));
});

it('encodes real RGB scanlines, black margins, exact limb and joint colors and invisible joints',()=>{
  const width=512,height=512;
  for(const figures of [[one],pair,trio]) {
    const buffer=renderOpenPoseSkeletonPng({figures,width,height});
    expect(parsePngHeader(buffer)).toEqual({validSignature:true,width,height,bitDepth:8,colorType:2});
    expect(sniffSafeRasterImage(buffer)).toEqual({mime:'image/png',width,height});
    const rows=inflateSync(buffer.subarray(41,41+buffer.readUInt32BE(33)));
    const pixel=(x:number,y:number)=>{
      const offset=(width*3+1)*y+1+3*x;
      return [...rows.subarray(offset,offset+3)];
    };
    for(const x of [0,511]) for(const y of [0,511]) expect(pixel(x,y)).toEqual([0,0,0]);
    expect(pixel(52,255)).toEqual([0,0,0]);
    const neck=figures[0]!.keypoints[1]!,shoulder=figures[0]!.keypoints[2]!;
    expect(pixel(Math.round(neck.x*511),Math.round(neck.y*511))).toEqual([255,85,0]);
    expect(pixel(Math.round((neck.x+shoulder.x)*255.5),Math.round((neck.y+shoulder.y)*255.5))).toEqual([255,0,0]);
  }
  const hidden={...one,keypoints:one.keypoints.map((k,i)=>({...k,visible:i!==2}))};
  const png=renderOpenPoseSkeletonPng({figures:[hidden],width,height});
  const decoded=inflateSync(png.subarray(41,-16));
  const pos=110*1537+1+230*3;
  expect([...decoded.subarray(pos,pos+3)]).toEqual([0,0,0]);
  for(const n of [56,65,2056]) expect(()=>renderOpenPoseSkeletonPng({figures:[one],width:n,height})).toThrow();
  expect(()=>renderOpenPoseSkeletonPng({figures:[...trio,one],width,height})).toThrow();
});

it('splits horizontal and vertical overlaps in figure order and optionally adds background',()=>{
  for(const [figures,count,includeBackgroundRegion] of [[[one],2,false],[pair,2,false],[trio,3,false],[trio,4,true]] as const) {
    const boxes=alignRegionsFromPoseFigures(figures,{includeBackgroundRegion});
    expect(boxes).toHaveLength(count);
    for(const [x,y,w,h] of boxes) expect(x>=0&&y>=0&&w>=.08&&h>=.08&&x+w<=1&&y+h<=1).toBe(true);
  }
  for(const axis of [0,1] as const) {
    const [a,b]=alignRegionsFromPoseFigures([one,translatePoseFigure(one,axis?0:.05,axis ? .05 : 0)]);
    expect(a![axis]+a![axis+2]!-b![axis]).toBeCloseTo(.01);
  }
});

it('wires four valid area pairs with aligned coordinates, preserves prompts and defaults missing strength',()=>{
  const edit={regionAlignment:{figures:trio,includeBackgroundRegion:true,prompts,strengths}};
  const first=editDirectorWorkspace(base,edit).workspace;
  const ws=editDirectorWorkspace(first,{regionAlignment:{...edit.regionAlignment,prompts:['']}}).workspace;
  const region=directorChain(ws).find(b=>b.kind==='regional_multi_subject')!;
  expect(region.params.region1Prompt).toBe(prompts[0]);
  expect(ws.blocks.sampler_1!.inputs.positive_in).toBe(region.id);
  const result=compileWorkspaceAst(ws);
  expect(result.ok,JSON.stringify(result.diagnostics)).toBe(true);
  const graph=Object.values(result.comfyPrompt!);
  expect(graph.filter(n=>n.class_type==='ConditioningCombine')).toHaveLength(4);
  const areas=graph.filter(n=>n.class_type==='ConditioningSetArea');
  expect(areas.map(a=>a.inputs.strength)).toEqual(strengths);
  const imported=inspectAndSanitizeWildWorkflow({kind:'json_object',data:exportAnnotatedLiteGraphJson(ws)});
  expect(imported.compileVerifiedOk).toBe(true);
  expect(directorChain(imported.sanitizedWorkspace!).find(b=>b.kind==='regional_multi_subject')?.params.region4Prompt).toBe('forest');
  for(const {inputs:p} of areas) {
    for(const k of ['width','height','x','y']) expect(Number(p[k])%8).toBe(0);
    expect(Number(p.x)+Number(p.width)).toBeLessThanOrEqual(1536);
    expect(Number(p.y)+Number(p.height)).toBeLessThanOrEqual(864);
  }
  const params={...region.params};
  delete params.region4Strength;
  const check=()=>compileWorkspaceAst({...ws,blocks:{...ws.blocks,[region.id]:{...region,params}}});
  expect(check().ok).toBe(true);
  params.region4Strength=11;
  expect(check().ok).toBe(false);
});

const dirs:string[]=[];
afterEach(async()=>{for(const d of dirs.splice(0)) await rm(d,{recursive:true,force:true,maxRetries:5})});

it('freezes HTTP and tool compositions across all architectures, waits for approval and renders in the twin',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'cs-w6-'));
  dirs.push(dir);
  const shared=path.join(dir,'shared');
  await mkdir(path.join(shared,'input'),{recursive:true});
  const server=await startLocalStudioServer({dataDir:path.join(dir,'data'),fallbackSharedDir:shared,
    autoDiscoverSharedDir:false,initialSettings:{simulatorMode:'rx9070xt_twin',comfySharedDir:shared},
    runtimeDeps:{runtimeTempDir:path.join(dir,'runtime')}});
  try {
    const headers={[COMFY_SCRATCH_AUTH_TOKEN_HEADER]:server.authToken,'content-type':'application/json','x-comfy-scratch-client':'1'};
    async function post(route:string,body:object) {
      const res=await fetch(server.apiBaseUrl+'/api/'+route,{method:'POST',headers,body:JSON.stringify(body)});
      const data=await res.json();
      expect(res.status,JSON.stringify(data.error)).toBe(200);
      return data;
    }
    const {runtime}=server.mounted;
    const patch=server.tools.find(t=>t.name==='comfy_workspace_patch')!;
    const run=async(args:object)=>JSON.parse(JSON.stringify(await patch.execute(args,{signal:new AbortController().signal})));
    const flux=insertBlockAfter(base,'model_flux_loader','prompt_pos_1');
    if(!flux.ok) throw Error(flux.check.reasonZh);
    const openposeSkeleton={figures:[one]};
    const action='compose_openpose_skeleton';
    for(const [workspace,name] of [[flux.ast,'flux1-controlnet-union-pro-2.0'],[buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'),
      'controlnet-union-sdxl-promax'],[base,'flux-krea-union-controlnet-fp8']] as const) {
      const result=await post('workspace/director',{workspace:{...workspace,gateMode:'auto_run'},action,openposeSkeleton});
      expect(result).toMatchObject({ok:true,gateMode:'review_first',submittedToQueue:false,compiled:{ok:true}});
      const check=async(ws:ScratchWorkspaceAst)=>{
        const cn=directorChain(ws).find(b=>b.kind==='controlnet_guidance')!;
        expect(cn.params).toMatchObject({preprocessor:'none',controlNetName:name+'.safetensors'});
        expect(cn.params.imageFrozenPath).toBeTruthy();
        expect(cn.params.imagePath).toMatch(/^openpose_[a-f0-9-]+\.png$/);
        const png=await readFile(path.join(shared,'input',String(cn.params.imagePath)));
        expect(parsePngHeader(png).colorType).toBe(2);
        expect(ws.gateMode).toBe('review_first');
        expect(runtime.queueScheduler.getQueueDepth()).toBe(0);
        return cn.params.imagePath;
      };
      const original=await check(result.workspace);
      const tool=await run({action,openposeSkeleton});
      expect(tool).toMatchObject({ok:true,applied:true,submittedToQueue:false,summary:{compileOk:true}});
      const after=await (await fetch(server.apiBaseUrl+'/api/workspace',{headers})).json();
      expect(await check(after.workspace)).not.toBe(original);
    }
    expect(await run({action,openposeSkeleton:{figures:[]}})).toMatchObject({ok:false,submittedToQueue:false});
    const all=await post('workspace/director',{openposeSkeleton,regionAlignment:{figures:trio,includeBackgroundRegion:true,prompts},
      cameraLighting:{elevation:'eye_level',azimuth:'front',shotFraming:'wide_16mm',keyLightDeg:45,
        rimLightEnabled:true,rimLightDeg:225,lightingMood:'soft_studio'}});
    expect(all.compiled.ok,JSON.stringify(all.compiled.diagnostics)).toBe(true);
    expect(all.alignedBoxes).toHaveLength(4);
    expect(all.cameraPromptFragment).toContain('16mm');
    expect(runtime.queueScheduler.getQueueDepth()).toBe(0);
    expect((await post('queue/submit',{userApproved:true,workspace:all.workspace})).accepted).toBe(true);
    await expect.poll(()=>runtime.queueScheduler.getJobsSnapshot()[0]?.status,{timeout:20000}).toBe('succeeded');
    expect(runtime.processManager.activeSimulator).toBeInstanceOf(Rx9070XtSimulator);
    await runtime.waitForGalleryArchiveIdle();
    expect(runtime.galleryLibrary.getCachedList().length).toBeGreaterThan(0);
  } finally {await server.close()}
},40000);
