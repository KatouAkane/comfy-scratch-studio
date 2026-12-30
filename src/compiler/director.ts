import { BLOCK_CATALOG, inferWorkspaceChainArch, applyCameraLightingToPrompt, alignRegionsFromPoseFigures,
  type ScratchWorkspaceAst,type ScratchBlockNode,type PoseFigure,type CameraLightingSpec,type RegionBox,
  type AlignmentOptions } from '../shared/index.js';
import { resolveArchSamplingDefaults, resolveHardwareTierId } from './presets.js';
import { mountInputImageIntoWorkspace } from './workspace-mutations.js';
import { assetMismatch, safeWeight } from './creative-guards.js';
import { regionBoxes } from './creative.js';

export interface DirectorEdit {
  openposeSkeleton?:{figures:readonly PoseFigure[]};
  regionAlignment?:AlignmentOptions & {
    figures?:readonly PoseFigure[]; boxes?:readonly RegionBox[]; prompts?:string[]; strengths?:number[];
  };
  cameraLighting?:CameraLightingSpec;
}

export function directorChain(ast:ScratchWorkspaceAst) {
  const seen=new Set<string>(),chain:ScratchBlockNode[]=[];
  let current:ScratchBlockNode|undefined=ast.blocks[ast.rootHatId];
  while(current&&!seen.has(current.id)) {
    seen.add(current.id);
    if(!current.disabled) chain.push(current);
    current=current.nextId?ast.blocks[current.nextId]:undefined;
  }
  return chain;
}

export function directorCanvas(ast:ScratchWorkspaceAst) {
  const arch=inferWorkspaceChainArch(ast);
  const tier=resolveHardwareTierId(ast.blocks[ast.rootHatId]?.params.tier);
  const defaults=resolveArchSamplingDefaults(arch==='universal'?'krea2':arch,tier);
  const p=directorChain(ast).find(b=>b.kind==='latent_canvas_size')?.params;
  const size=(n:unknown,fallback:number)=>Math.min(2048,p?.followHardwareTier===false &&
    Number.isFinite(Number(n)) && Number(n)>=64 ? Math.round(Number(n)/8)*8 : fallback);
  return {width:size(p?.width,defaults.width),height:size(p?.height,defaults.height)};
}

const weights={
  illustrious:'controlnet-union-sdxl-promax.safetensors',
  krea2:'flux-krea-union-controlnet-fp8.safetensors',
  flux:'flux1-controlnet-union-pro-2.0.safetensors',
};

export function editDirectorWorkspace(ast:ScratchWorkspaceAst,edit:DirectorEdit,imagePath?:string) {
  const arch=inferWorkspaceChainArch(ast);
  if (arch==='universal') throw new Error('请先选择底座。');
  const mounted=imagePath?mountInputImageIntoWorkspace(ast,{target:'controlnet',relativePath:imagePath}):undefined;
  const workspace=mounted?.workspace??ast;
  const blocks={...workspace.blocks};
  const chain=directorChain(workspace);
  const prompt=chain.find(b=>b.kind==='prompt_positive');
  if (!prompt) throw new Error('主链缺少正向提示词。');
  let cameraPromptFragment:string|undefined,alignedBoxes:RegionBox[]|undefined;
  if (edit.cameraLighting) {
    const tags=prompt.params.tags;
    const merged=applyCameraLightingToPrompt(String(prompt.params.text??''),Array.isArray(tags)?tags:[],edit.cameraLighting,arch);
    cameraPromptFragment=merged.fragment;
    blocks[prompt.id]={...prompt,params:{...prompt.params,text:merged.text,tags:merged.tags}};
  }
  if (mounted) {
    const block=blocks[mounted.mountedBlockId]!;
    const old=ast.blocks[block.id]?.params.controlNetName;
    const controlNetName=typeof old==='string' && safeWeight(old) && !assetMismatch(old,arch)?old:weights[arch];
    blocks[block.id]={...block,params:{...block.params,controlNetName,preprocessor:'none'}};
  }
  const alignment=edit.regionAlignment;
  let regional=chain.find(b=>b.kind==='regional_multi_subject');
  if (alignment) {
    if (!regional) {
      let i=1;
      while(blocks['regional_'+i]) i++;
      const id='regional_'+i;
      regional={id,kind:'regional_multi_subject',category:'conditioning',arch:'universal',
        params:BLOCK_CATALOG.regional_multi_subject.defaultParams,inputs:{positive_in:prompt.id},nextId:blocks[prompt.id]!.nextId};
      blocks[prompt.id]={...blocks[prompt.id]!,nextId:id};
    }
    const boxes=alignment.boxes??alignRegionsFromPoseFigures(alignment.figures??edit.openposeSkeleton?.figures??[],alignment);
    const params:Record<string,import('../shared/types.js').BlockParamValue>={...BLOCK_CATALOG.regional_multi_subject.defaultParams,...regional.params,
      layoutMode:'custom_boxes',customBoxesJson:JSON.stringify(boxes)};
    regional={...regional,params};
    alignedBoxes=regionBoxes(regional);
    if (alignedBoxes.length<2 || !Array.isArray(boxes)) throw new Error('请提供 2 至 4 个有效分区。');
    const {prompts,strengths}=alignment;
    if ((prompts!==undefined && (!Array.isArray(prompts)||prompts.length>4||prompts.some(s=>typeof s!=='string'))) ||
      (strengths!==undefined && (!Array.isArray(strengths)||strengths.length>4||strengths.some(n=>!Number.isFinite(n)||n<0||n>10))))
      throw new Error('请检查分区描述和强度。');
    alignedBoxes.forEach((_,i)=>{
      const key='region'+(i+1);
      if(prompts?.[i]?.trim()) params[key+'Prompt']=prompts[i]!.trim();
      if(strengths?.[i]!==undefined) params[key+'Strength']=strengths[i]!;
    });
    blocks[regional.id]=regional;
  }
  // Keep every conditioning link in stack order, including a previously mounted ControlNet.
  if (alignment||mounted) {
    let positive=prompt.id;
    for (const b of directorChain({...workspace,blocks})) {
      if (b.kind==='regional_multi_subject'||b.kind==='controlnet_guidance') {
        blocks[b.id]={...b,inputs:{...b.inputs,positive_in:positive}};
        positive=b.id;
      }
      if (b.kind==='sampler_single_pass'||b.kind==='sampler_second_pass_expert')
        blocks[b.id]={...b,inputs:{...b.inputs,positive_in:positive}};
    }
  }
  const changedBlockIds=Object.keys(blocks).filter(id=>JSON.stringify(blocks[id])!==JSON.stringify(ast.blocks[id]));
  return {workspace:{...workspace,blocks,updatedAt:new Date().toISOString()},changedBlockIds,alignedBoxes,cameraPromptFragment};
}
