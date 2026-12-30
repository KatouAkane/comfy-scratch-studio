import { afterEach, expect, it } from 'vitest';
import { mkdtemp,readFile,rm,symlink,mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildPresetWorkspaceAst, type ScratchWorkspaceAst, type ScratchBlockNode } from '../src/shared/index.js';
import { compileWorkspaceAst, validateAstGuardrails, packContiguousBlocksIntoMacro as pack, unpackMacroGroupInWorkspace,
  exportAnnotatedLiteGraphJson, readMacroPayload, macroInstance } from '../src/compiler/index.js';
import { exportCsrecipeJson,importCsrecipeJson } from '../src/compiler/csrecipe-codec.js';
import { MacroLibrary } from '../src/host/macro-library.js';
import { StudioStore } from '../src/client/store/studio-store.js';
import { insertBlockAfter, updateBlockParam } from '../src/client/store/workspace-ops.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';

const base=buildPresetWorkspaceAst('break_dimension_cinema_lighting',{seed:123});
const args={labelZh:'采样解码',blockIds:['sampler_1','vae_1'],exposedKnobs:[{targetInnerBlockId:'sampler_1',paramKey:'steps',knobId:'steps'}]};
const dirs:string[]=[];
afterEach(async()=>{for(const d of dirs.splice(0)) await rm(d,{force:true,recursive:true});});

it('round trips stack and input ports, inline knobs, owner maps and undo',()=>{
  const {workspace,block}=pack(base,args);
  expect(compileWorkspaceAst(workspace).comfyPrompt).toEqual(compileWorkspaceAst(base).comfyPrompt);
  const nested=pack(workspace,{labelZh:'二层',blockIds:['latent_1',block.id]});
  expect(compileWorkspaceAst(nested.workspace).comfyPrompt).toEqual(compileWorkspaceAst(base).comfyPrompt);
  expect(compileWorkspaceAst(unpackMacroGroupInWorkspace(nested.workspace,nested.block.id)).ok).toBe(true);
  const edited=updateBlockParam(workspace,block.id,'knob__steps',9);
  const compiled=compileWorkspaceAst(edited);
  const sampler=Object.entries(compiled.comfyPrompt!).find(([,n])=>n.class_type==='KSampler')!;
  expect(sampler[1].inputs.steps).toBe(9);
  expect(compiled.nodeToBlockId![sampler[0]]).toBe(block.id);
  expect(JSON.stringify(exportAnnotatedLiteGraphJson(edited))).toContain('KSampler');
  expect(unpackMacroGroupInWorkspace(edited,block.id).blocks.sampler_1?.params.steps).toBe(9);
  const store=new StudioStore({transport:{},initialWorkspace:edited});
  try {
    store.unpackMacro(block.id);
    expect(store.getSnapshot().workspace.blocks.sampler_1?.params.steps).toBe(9);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot().workspace).toEqual(edited);
  } finally {store.dispose();}
  for(const blockIds of [['hat_1','model_1'],['vae_1','output_1'],['vae_1','model_1'],['model_1']])
    expect(()=>pack(base,{...args,blockIds})).toThrow();
  expect(()=>pack(base,{...args,exposedKnobs:Array(5).fill(args.exposedKnobs[0])})).toThrow(/1~4/);
  const auto=pack(base,{blockIds:['model_1','lora_1'],labelZh:'底座'});
  expect(auto.macro.exposedKnobs).toHaveLength(2);
  expect(compileWorkspaceAst(auto.workspace).ok).toBe(true);
});

it('serializes independent writers, rejects junctions and does not publish failed writes',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'w5-macro-')); dirs.push(root);
  const options={resolveSharedDir:()=>root};
  await Promise.all(['a','b'].map(macroId=>new MacroLibrary(options).saveMacro(pack(base,{...args,macroId}).macro)));
  const library=new MacroLibrary(options);
  expect(JSON.parse(await readFile(path.join(root,'templates/custom-macros.json'),'utf8')).macros).toHaveLength(2);
  const broken=new MacroLibrary({...options,persistFileAtomically:async()=>{throw Error('disk');}});
  await expect(broken.deleteMacro('a')).rejects.toThrow('disk');
  expect(await library.listMacros()).toHaveLength(2);
  const other=path.join(root,'other');await mkdir(other);
  await symlink(path.join(root,'templates'),path.join(other,'templates'),'junction');
  await expect(new MacroLibrary({resolveSharedDir:()=>other}).listMacros()).rejects.toThrow();
});

function insert(ws:ScratchWorkspaceAst,kind:ScratchBlockNode['kind'],after:string,params:ScratchBlockNode['params']={}) {
  const result=insertBlockAfter(ws,kind,after,{params});
  if (!result.ok) throw Error(result.check.reasonZh);
  return result;
}
it('blocks hardware and file hazards even when hidden inside a group',()=>{
  const second=insert(buildPresetWorkspaceAst('break_dimension_cinema_lighting',{tier:'safe_720p'}),'sampler_second_pass_expert','sampler_1');
  const mask=insert(updateBlockParam(base,'sampler_1','cfg',3),'image_load_inpaint_mask','latent_1',
    {imagePath:'src.png',maskPath:'mask.png',maskAreaKnown:true,maskAreaRatio:.9});
  const video=insert(base,'video_motion_i2v','vae_1',{engineMode:'wan_i2v',sourceImagePath:'a.png',frameCount:65});
  for (const [ws,blockIds,rule] of [
    [{...base,blocks:{...base.blocks,vae_1:{...base.blocks.vae_1!,params:{...base.blocks.vae_1!.params,tileSize:256}}}},args.blockIds,'E_RX9070_VAE_TILE_UNSAFE'],
    [second.ast,['sampler_1',second.blockId!],'E_RX9070_IMPLICIT_SECOND_SAMPLER'],
    [mask.ast,[mask.blockId!,'sampler_1'],'E_KREA2_CFG_LARGE_MASK_DEADLOCK'],
    [updateBlockParam(base,'lora_1','loraName','bad.ckpt'),['model_1','lora_1'],'safetensors'],
    [video.ast,['vae_1',video.blockId!],'E_VIDEO_TIER_FRAME_RES_EXCEEDED'],
  ] as const) {
    const result=compileWorkspaceAst(pack(ws,{labelZh:'体检',blockIds}).workspace);
    expect(result.ok,rule).toBe(false);expect(JSON.stringify(result.diagnostics)).toContain(rule);
  }
});

it('limits depth, cycles, forged blocks and total expansion without throwing',()=>{
  const packed=pack(base,{...args,macroId:'A'});
  function wrap(node:ScratchBlockNode,macroId:string) {
    return macroInstance({...packed.macro,macroId,innerBlocks:[...packed.macro.innerBlocks,node]},'node_'+macroId);
  }
  for (const b of [wrap(wrap(packed.block,'B'),'A'),wrap(wrap(wrap(packed.block,'B'),'C'),'D'),
    wrap(base.blocks.hat_1!,'H'),wrap({...base.blocks.vae_1!,id:'bad',kind:'unknown' as never},'Z'),
    {...packed.block,params:{...packed.block.params,macroPayloadJson:'{'}}]) {
    const ws={...packed.workspace,blocks:{...packed.workspace.blocks,[packed.block.id]:{...b,id:packed.block.id}}};
    expect(compileWorkspaceAst(ws).ok).toBe(false);
    expect(validateAstGuardrails(ws).diagnostics).toContainEqual(expect.objectContaining({blockId:packed.block.id,code:'E_MACRO_EXPANSION_UNSAFE'}));
  }
  const many=Object.fromEntries(Array.from({length:40},(_,i)=>['b'+i,{...packed.block,id:'b'+i}]));
  expect(compileWorkspaceAst({...packed.workspace,blocks:{...packed.workspace.blocks,...many}}).ok).toBe(false);
});

it('derives dependencies, strips nested paths and secrets, checks image bytes and forces review',()=>{
  const dirty=updateBlockParam(updateBlockParam(updateBlockParam(base,'sampler_1','file','C:\\private\\a.png'),
    'vae_1','path','/Users/example/b.webp'),'vae_1','authToken','bad-token');
  const ref=insert(dirty,'reference_character_lock','prompt_pos_1',{imagePath:'hero.png'});
  const {workspace,block}=pack(ref.ast,args);
  expect(readMacroPayload(block).innerBlocks).toHaveLength(2);
  const image=encodeDeterministicPng({width:32,height:32,step:1,totalSteps:1,seed:1,arch:'krea2'});
  const thumbnailDataUrl='data:image/png;base64,'+image.toString('base64');
  const json=exportCsrecipeJson(workspace,{thumbnailDataUrl});
  expect(json).not.toMatch(/private|Users|bad-token/);
  expect(json).toContain('a.png'); expect(json).toContain('b.webp');
  const parsed=JSON.parse(json);
  parsed.workspace.gateMode='auto_run';
  const imported=importCsrecipeJson(JSON.stringify(parsed));
  expect(imported.workspace.gateMode).toBe('review_first');
  expect(imported.dependencyReport.missingModelPacks).toContain('krea2_turbo_fp8');
  expect(importCsrecipeJson(exportCsrecipeJson(updateBlockParam(base,'model_1','unetName','krea2_turbo_q4_k_m.gguf')))
    .dependencyReport.missingCustomNodes).toContain('comfyui_gguf');
  for (const bytes of [Buffer.alloc(65537),Buffer.from('<svg/>')]) {
    parsed.thumbnailDataUrl='data:image/png;base64,'+bytes.toString('base64');
    expect(()=>importCsrecipeJson(JSON.stringify(parsed))).toThrow();
    expect(()=>exportCsrecipeJson(base,{thumbnailDataUrl:parsed.thumbnailDataUrl})).toThrow();
  }
  expect(()=>importCsrecipeJson(json+' '.repeat(524288))).toThrow();
});
