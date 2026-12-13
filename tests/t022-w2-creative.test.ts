import { CustomNodeManager } from '../src/host/custom-node-manager.js';
import { CustomNodeSimulator } from '../src/simulator/custom-node-simulator.js';
import { verifyPromptGgufAssetsOnDisk } from '../src/host/queue-scheduler.js';
import { expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildPresetWorkspaceAst, compileWorkspaceAst, exportAnnotatedLiteGraphJson,
  inspectAndSanitizeWildWorkflow, validateComfyPromptGuardrails } from '../src/compiler/index.js';
import { insertBlockAfter } from '../src/client/store/workspace-ops.js';
import { BLOCK_CATALOG, CURATED_BASE_MODEL_PACK_MAP, inferWorkspaceChainArch,
  type BlockKind, type ScratchWorkspaceAst, type ScratchBlockNode, type HardwareTierId } from '../src/shared/index.js';
import { measureWorkspaceInputImages } from '../src/host/mask-inspector.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';
import { estimatePromptMemoryFootprint } from '../src/simulator/rx9070xt-simulator.js';

function base(tier: HardwareTierId = 'balanced_864p') {
  return buildPresetWorkspaceAst('break_dimension_cinema_lighting',{tier});
}
const sdxl = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
function insert(ws: ScratchWorkspaceAst, kind: BlockKind, params: ScratchBlockNode['params'] = {}) {
  const result = insertBlockAfter(ws,kind,kind === 'video_motion_i2v' ? 'vae_1' : 'prompt_pos_1',{ params });
  if (!result.ok) throw new Error(result.check.reasonZh);
  return result.ast;
}
const flux = insert(base(),'model_flux_loader');
function graph(ws: ScratchWorkspaceAst, installedCustomNodeIds?: string[]) {
  const result = compileWorkspaceAst(ws,{installedCustomNodeIds});
  expect(result.ok,JSON.stringify(result.diagnostics)).toBe(true);
  return result.comfyPrompt!;
}
function types(ws: ScratchWorkspaceAst, ids?: string[]) {
  return Object.values(graph(ws,ids)).map(n=>n.class_type);
}
const codes = (ws: ScratchWorkspaceAst) => compileWorkspaceAst(ws).diagnostics.map(d=>d.code);

it('isolates FLUX weights, supports FP8 and dual GGUF and keeps universal blocks portable',()=>{
  expect(Object.keys(BLOCK_CATALOG)).toHaveLength(22);
  expect(inferWorkspaceChainArch(flux)).toBe('flux');
  expect(types(flux)).toEqual(expect.arrayContaining(['UNETLoader','DualCLIPLoader','FluxGuidance','ConditioningZeroOut']));
  const quant = insert(base(),'model_flux_loader',{unetName:'flux.gguf',clipName2:'t5.gguf'});
  expect(types(quant,['comfyui_gguf'])).toEqual(expect.arrayContaining(['UnetLoaderGGUF','DualCLIPLoaderGGUF']));
  expect(estimatePromptMemoryFootprint(graph(quant)).modelBytes).toBeLessThan(estimatePromptMemoryFootprint(graph(flux)).modelBytes);
  expect(types(insert(base(),'model_flux_loader',{fluxVariant:'schnell'}))).not.toContain('FluxGuidance');
  for (const arch of ['krea2','illustrious']) {
    expect(codes(insert(flux,'lora_stack_item',{loraName:arch+'/paint.safetensors'}))).toContain('E_ARCH_SLOT_MISMATCH');
    expect(codes(insert(flux,'controlnet_guidance',{controlNetName:arch+'/line.safetensors',imagePath:'a.png'}))).toContain('E_ARCH_SLOT_MISMATCH');
  }
  expect(types(insert(flux,'regional_multi_subject',{region1Prompt:'forest'}))).toContain('ConditioningSetArea');
});

it.each(['left_right','left_center_right','top_bottom','custom_boxes'])('round trips %s via native areas', layoutMode=>{
  const ws = insert(flux,'regional_multi_subject',{layoutMode,region1Prompt:'blue eyes',region2Prompt:'red coat',
    region3Prompt:'snow',customBoxesJson:'[[0,0,0.2,1],[0.2,0,0.8,1]]'});
  const areas = Object.values(graph(ws)).filter(n=>n.class_type==='ConditioningSetArea');
  expect(areas.length).toBe(layoutMode==='left_center_right'?3:2);
  for (const a of areas) for (const k of ['width','height','x','y']) expect(Number(a.inputs[k])%8).toBe(0);
  const report = inspectAndSanitizeWildWorkflow({kind:'json_object',data:exportAnnotatedLiteGraphJson(ws)});
  expect(report.compileVerifiedOk,JSON.stringify(report.compileDiagnostics)).toBe(true);
  expect(report.extracted.inferredArch).toBe('flux');
  expect(types(report.sanitizedWorkspace!).filter(x=>x==='ConditioningCombine')).toHaveLength(areas.length);
});

it('selects IPAdapter when installed, native when absent and blocks an unavailable forced engine',()=>{
  const params = {imagePath:'hero.png', identityTags:['scar','scar']};
  const ws = insert(sdxl,'reference_character_lock',params);
  const ip = Object.values(graph(ws,['comfyui_ipadapter_plus'])).find(n=>n.class_type==='IPAdapterAdvanced');
  expect(ip?.inputs.weight).toBe(.72);
  expect(types(ws,[])).toContain('VAEEncode');
  expect(types(ws,[])).not.toContain('IPAdapterAdvanced');
  expect(compileWorkspaceAst(insert(sdxl,'reference_character_lock',{...params,engineMode:'ipadapter_plus'}),
    {installedCustomNodeIds:[]}).ok).toBe(false);
  for (const ast of [base(),flux]) expect(types(insert(ast,'reference_character_lock',params),[])).toContain('ReferenceLatent');
});

it('binds both edit references, isolates SDXL and shares the exact CLIP and VAE artifacts',async()=>{
  const dir = await mkdtemp(path.join(os.tmpdir(),'w2-edit-'));
  try {
    const input = path.join(dir,'input');
    await mkdir(input);
    const params = {imagePath:'a.png',instructionText:'change light'};
    const both = {...params,secondaryImagePath:'b.png'};
    const context = insert(base(),'model_flux_loader',{fluxVariant:'kontext'});
    expect(types(insert(base(),'image_instruction_edit',params))).toContain('TextEncodeQwenImageEdit');
    expect(types(insert(context,'image_instruction_edit',params))).toContain('ReferenceLatent');
    expect(types(insert(context,'image_instruction_edit',both))).toContain('ImageStitch');
    expect(codes(insert(sdxl,'image_instruction_edit',both))).toContain('E_ARCH_INSTRUCTION_EDIT_UNSUPPORTED');
    const ws = insert(base(),'image_instruction_edit',both);
    for (const seed of [1,2]) await writeFile(path.join(input,seed===1?'a.png':'b.png'),
      encodeDeterministicPng({arch:'krea2',seed,width:32,height:32,step:1,totalSteps:1}));
    const {measuredInputImages} = await measureWorkspaceInputImages(ws,input,path.join(dir,'staging'));
    const verified = compileWorkspaceAst(ws,{measuredInputImages,requireHostMaskMeasurement:true});
    expect(verified.ok,JSON.stringify(verified.diagnostics)).toBe(true);
    const nodes = Object.values(verified.comfyPrompt!);
    expect(nodes.some(n=>n.class_type==='TextEncodeQwenImageEditPlus')).toBe(true);
    const paths = nodes.filter(n=>n.class_type==='LoadImage').map(n=>n.inputs.image);
    expect(new Set(paths).size).toBe(2);
    expect(paths.every(x=>String(x).includes('_frozen_inputs/'))).toBe(true);
    expect(compileWorkspaceAst(ws,{requireHostMaskMeasurement:true}).ok).toBe(false);
    for (const pack of [CURATED_BASE_MODEL_PACK_MAP.qwen_image_edit_fp8,CURATED_BASE_MODEL_PACK_MAP.qwen_image_edit_gguf_q4km])
    {
      for (const i of [1,2]) expect(pack.files[i]).toBe(CURATED_BASE_MODEL_PACK_MAP.krea2_turbo_gguf_q4km.files[i]);
      const model = ws.blocks.model_1!;
      const qwen = { ...ws, blocks: { ...ws.blocks, model_1: { ...model,
        params: { ...model.params, unetName:pack.files[0]!.filename } } } };
      expect(types(qwen)).toContain('TextEncodeQwenImageEditPlus');
      expect(codes(qwen)).not.toContain('W_QWEN_EDIT_MODEL');
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
});

it.each([['safe_720p',33,832],['balanced_864p',49,960],['high_1080p',65,1280]] as const)(
  'enforces video limits on %s before and after compilation',(tier,cap,edge)=>{
    const params = {engineMode:'wan_i2v',sourceImagePath:'start.png',frameCount:cap};
    const make = (overrides={})=>insert(base(tier),'video_motion_i2v',{...params,...overrides});
    const prompt = graph(make());
    const wan = Object.values(prompt).find(n=>n.class_type==='WanImageToVideo')!;
    expect(wan.inputs.width).toBe(edge);
    for (const changes of [{frameCount:cap+4},{width:edge+8},{batchSize:2},{frameCount:10}])
      expect(codes(make(changes))).toContain('E_VIDEO_TIER_FRAME_RES_EXCEEDED');
    const check = (extra: typeof prompt) => validateComfyPromptGuardrails({...prompt,...extra},{tier}).map(d=>d.code);
    expect(codes(insert(make(),'sampler_second_pass_expert'))).toContain('E_VIDEO_SECOND_SAMPLER_FORBIDDEN');
    expect(check({extra:{class_type:'FaceDetailer',inputs:{}}})).toContain('E_VIDEO_SECOND_SAMPLER_FORBIDDEN');
    if (tier!=='safe_720p') expect(compileWorkspaceAst(make(),{vramGb:8}).ok).toBe(false);
    expect(check({extra:{class_type:'KSampler',inputs:{}}})).toContain('E_VIDEO_SECOND_SAMPLER_FORBIDDEN');
    expect(check({extra:{class_type:'VAEDecode',inputs:{}}})).toContain('E_RX9070_VIDEO_TEMPORAL_TILE_UNSAFE');
    for (const key of ['tile_size','overlap','temporal_size','temporal_overlap']) {
      const broken = structuredClone(prompt);
      const decode = Object.values(broken).find(n=>n.class_type==='VAEDecodeTiled')!;
      Object.assign(decode.inputs,{[key]:1});
      expect(check(broken)).toContain('E_RX9070_VIDEO_TEMPORAL_TILE_UNSAFE');
      expect(codes(make({[key]:1}))).toContain('E_RX9070_VIDEO_TEMPORAL_TILE_UNSAFE');
      const report = inspectAndSanitizeWildWorkflow({kind:'json_object',data:broken});
      expect(report.findings.some(f=>f.category==='redline_4_video')).toBe(true);
      expect(report.compileVerifiedOk,JSON.stringify(report.compileDiagnostics)).toBe(true);
    }
    if (tier==='high_1080p') expect(codes(make())).toContain('W_VIDEO_HIGH_VRAM_PAGEFILE');
  });
it('checks both GGUF encoder files against the real root',async()=>{
  const dir = await mkdtemp(path.join(os.tmpdir(),'w2-dual-'));
  try {
    await mkdir(path.join(dir,'models','clip'),{recursive:true});
    await writeFile(path.join(dir,'models','clip','invalid.gguf'),'bad magic');
    for (const key of ['clipName1','clipName2']) {
      const ws = insert(base(),'model_flux_loader',{[key]:'invalid.gguf'});
      await expect(verifyPromptGgufAssetsOnDisk(graph(ws),dir)).rejects.toThrow(/GGUF/);
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
});

it('installs, disables and uninstalls the offline IPAdapter archive without pip',async()=>{
  const dir = await mkdtemp(path.join(os.tmpdir(),'w2-ip-'));
  const simulator = new CustomNodeSimulator();
  try {
    await simulator.start();
    const nodeId = 'comfyui_ipadapter_plus';
    const manager = new CustomNodeManager({
      getTargetEnvironment:()=>({ simulatorMode:'rx9070xt_twin',comfyCodeDir:dir,
        customNodesDir:path.join(dir,'custom_nodes'),pythonExecPath:'',pythonExists:false,
        detectedTorchVersion:'2.12.0',proxyUrl:'' }),
      simulator, allowedOutboundOrigins:[simulator.baseUrl],
      subprocessRunner:async()=>{throw Error('unexpected pip invocation');},
    });
    const {ticket} = await manager.prepareInstall({selectedNodes:[nodeId],origin:'ui'});
    const installed = await manager.startApprovedInstall({ticketId:ticket!.ticketId,
      confirmationToken:ticket!.confirmationToken!,userConfirmed:true});
    expect(installed.status,JSON.stringify(installed).slice(-600)).toBe('completed');
    expect(await manager.getEnabledNodeIds()).toContain(nodeId);
    const disabled = await manager.toggleNode({nodeId,enabled:false});
    expect(disabled.find(n=>n.nodeId===nodeId)?.state).toBe('installed_disabled');
    expect((await manager.uninstallSimulatedNode(nodeId)).find(n=>n.nodeId===nodeId)?.state).toBe('not_installed');
  } finally { await simulator.stop(); await rm(dir,{recursive:true,force:true}); }
});
