import { createElement as h, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach,expect,it,vi } from 'vitest';
import { mkdtemp,rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage,ServerResponse } from 'node:http';
import type { WebRoute } from '../src/dsh-ambient.js';
import { createDshHostAdapter,mountComfyScratchHost } from '../src/host/index.js';
import { Rx9070XtSimulator } from '../src/simulator/index.js';
import { renderStandaloneStageHtml } from '../src/host/stage-page.js';
import { BLOCK_CATALOG,buildPresetWorkspaceAst,type BlockKind,type ScratchWorkspaceAst,type GalleryArtworkRecord,
  type StoryboardTab,type LocalInspectItem } from '../src/shared/index.js';
import { compileWorkspaceAst } from '../src/compiler/compile.js';
import { StudioStore } from '../src/client/store/studio-store.js';
import { createBlockFromCatalog, insertBlockAfter,updateBlockParam } from '../src/client/store/workspace-ops.js';
import { ComfyScratchWorkbench } from '../src/client/scratch/ComfyScratchWorkbench.js';
import { CreativeBlockControls } from '../src/client/scratch/CreativeBlockControls.js';
import { BLOCK_LEARNING_COPY,NODE_XRAY } from '../src/client/scratch/learning-copy.js';
import { evaluateLearningQuests,questStart,upsertLessonBlock } from '../src/client/scratch/learning-quests.js';
import { computeLiveCoachAdvisories,prescribe,symptoms,type Symptom } from '../src/client/scratch/live-coach.js';
import { composePromptSlots } from '../src/client/scratch/PromptSlotBuilder.js';
import { detectDanbooruTagConflicts,DanbooruTagEditor } from '../src/client/scratch/DanbooruTagEditor.js';
import { computeWorkspaceVramLedger } from '../src/client/scratch/vram-ledger.js';
import { StoryboardTabsBar } from '../src/client/scratch/StoryboardTabsBar.js';
import { searchCommands,CommandPaletteModal } from '../src/client/scratch/CommandPaletteModal.js';
import { BundleExport } from '../src/client/drawers/TrainingStudioDrawer.js';
import { LocalLoraItem,LoraSearchDrawer } from '../src/client/drawers/LoraSearchDrawer.js';
import { ComfyToolViewCard } from '../src/client/stage/ComfyToolViewCard.js';
import { computeRecipeDiffItems } from '../src/client/stage/recipe-diff.js';
import { PreviewStagePanel } from '../src/client/stage/PreviewStagePanel.js';
import { buildFeatheredOverlayAlpha,featheredAreaRatio,fillRectOnMask,fillPolygonOnMask } from '../src/client/inpaint/mask-geometry.js';
import { invertWithHistory } from '../src/client/inpaint/InpaintMaskModal.js';
import { invertMaskBitmap,computeMaskAreaRatio } from '../src/client/inpaint/rgba-mask-synth.js';
import { COMFY_SCRATCH_BASE_CSS } from '../src/client/styles.js';

const base=buildPresetWorkspaceAst('break_dimension_cinema_lighting');
const anime=buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
const stores:StudioStore[]=[];
const dirs:string[]=[];
function studio(opts:ConstructorParameters<typeof StudioStore>[0]={}) {
  const store=new StudioStore({transport:{},initialLearningMode:false,...opts});
  stores.push(store);
  return store;
}
afterEach(async()=>{
  stores.splice(0).forEach(s=>s.dispose());
  for(const dir of dirs.splice(0)) await rm(dir,{recursive:true,force:true,maxRetries:4});
});
function html(el:ReactElement) {
  const result=renderToStaticMarkup(el);
  expect(result).not.toMatch(/\p{Extended_Pictographic}/u);
  return result;
}
function insert(ast:ScratchWorkspaceAst,kind:BlockKind,params:Record<string,string|number>={},after='prompt_pos_1') {
  const result=insertBlockAfter(ast,kind,after,{params});
  if(!result.ok) throw Error(result.check.reasonZh);
  return result.ast;
}
const flux=insert(base,'model_flux_loader');
const wan=insert(base,'video_motion_i2v',{engineMode:'wan_i2v',sourceImagePath:'start.png',frameCount:33},'vae_1');

it('remembers the learning tier, renders all teaching controls and exports native notes',async()=>{
  const exportNative=vi.fn(async()=>({filename:'ComfyScratch-test.json',litegraphJson:{nodes:[{type:'Note'}]}}));
  const store=studio({transport:{exportNative}});
  const render=()=>html(h(ComfyScratchWorkbench,{store,mode:'main-wide'}));
  expect(store.getSnapshot().learningTier).toBe('pro_compact');
  expect(render()).not.toContain('data-learn-strip');
  store.toggleLearningMode();
  expect(store.getSnapshot().learningTier).toBe('beginner_colloquial');
  expect(render()).toContain('data-vram-ledger');
  store.setLearningTier('advanced_bilingual');
  store.toggleLearningMode();
  expect(store.getSnapshot().learningMode).toBe(false);
  store.toggleLearningMode();
  expect(store.getSnapshot().learningTier).toBe('advanced_bilingual');
  expect(render()).toContain('data-node-xray="sampler_single_pass"');
  expect(render()).toContain('VAEDecodeTiled(512/64)');
  await store.exportNative();
  expect(exportNative).toHaveBeenCalledWith(store.getSnapshot().workspace);
  expect(Object.keys(BLOCK_CATALOG)).toHaveLength(23);
  for(const b of Object.values(BLOCK_CATALOG)) {
    const copy=BLOCK_LEARNING_COPY[b.kind];
    expect(copy.nicknameZh && copy.analogyZh && copy.tipsZh.length && Object.keys(copy.params).length).toBeTruthy();
    expect(NODE_XRAY[b.kind].every(Boolean)).toBe(true);
  }
});

it.each([1,2,3,4,5])('loads and solves quest %i with one undoable review-first edit',level=>{
  const store=studio({initialWorkspace:anime});
  const start=questStart(level,anime.workspaceId);
  const result=(ast:ScratchWorkspaceAst)=>evaluateLearningQuests(ast,compileWorkspaceAst(ast))[level-1];
  expect(result(start)).toBe(false);
  store.applyLesson(start,'闯关');
  expect(store.getSnapshot().workspace.gateMode).toBe('review_first');
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot().workspace).toEqual(anime);
  let solved=start;
  if(level===1) solved=insert(insert(start,'prompt_positive',{text:'evening'},'lora_1'),'vae_unified_codec',{},'sampler_1');
  if(level===2) solved=updateBlockParam(start,'lora_1','loraName','illustrious/style.safetensors');
  if(level===3) solved=upsertLessonBlock(start,'regional_multi_subject',{region2Prompt:'blue shirt'});
  if(level===4) solved=upsertLessonBlock(start,'reference_character_lock',{imagePath:'hero.png',weight:.72});
  if(level===5) solved=insert(start,'video_motion_i2v',{},'vae_1');
  expect(result(solved),JSON.stringify(compileWorkspaceAst(solved).diagnostics)).toBe(true);
});

it('maps each actual class to a block without mutating the prompt schema',()=>{
  for(const ws of [base,anime,flux,wan,insert(base,'regional_multi_subject',{region1Prompt:'a',region2Prompt:'b'})]) {
    const c=compileWorkspaceAst(ws);
    expect(c.ok).toBe(true);
    for(const [id,node] of Object.entries(c.comfyPrompt!)) {
      const owner=c.nodeToBlockId![id]!;
      expect(Object.keys(node).sort()).toEqual(['class_type','inputs']);
      expect(ws.blocks[owner]).toBeDefined();
      expect(c.blockToNodeTypes![owner]).toContain(node.class_type);
      if(node.class_type==='WanImageToVideo') expect(ws.blocks[owner]?.kind).toBe('video_motion_i2v');
      if(node.class_type==='ConditioningSetArea') expect(ws.blocks[owner]?.kind).toBe('regional_multi_subject');
    }
  }
  expect(compileWorkspaceAst(flux).blockToNodeTypes?.model_1).toContain('DualCLIPLoader');
});

it('normalizes recommendations without changing unrelated parameters',()=>{
  let ws=updateBlockParam(anime,'sampler_1','steps',45);
  ws=updateBlockParam(ws,'sampler_1','cfg',10);
  ws=updateBlockParam(ws,'lora_1','loraName','a.safetensors');
  ws=insert(ws,'lora_stack_item',{loraName:'b.safetensors',strengthModel:1.25},'lora_1');
  ws=insert(ws,'image_load_img2img',{imagePath:'base.png',denoise:.92});
  ws=insert(ws,'reference_character_lock',{weight:.94,imagePath:'ref.png'});
  const advice=(ast:ScratchWorkspaceAst)=>computeLiveCoachAdvisories(ast,compileWorkspaceAst(ast));
  const notes=advice(ws);
  expect(notes.map(n=>n.code).sort()).toEqual(['cfg','denoise','lora','steps','weight']);
  const fixed=notes.reduce((ast,n)=>n.apply(ast),ws);
  expect(advice(fixed)).toHaveLength(0);
  expect(fixed.blocks.sampler_1?.params.cfg).toBe(6);
  expect(fixed.blocks.lora_1?.params.strengthModel).toBeCloseTo(.5625);
  expect(advice(updateBlockParam(base,'sampler_1','steps',19))[0]?.code).toBe('steps');
});

it.each(Object.keys(symptoms) as Symptom[])('applies %s as a single reversible prescription',key=>{
  const ws=updateBlockParam(buildPresetWorkspaceAst('delicate_brush_anime_wallpaper',{gateMode:'auto_run'}),'sampler_1','cfg',10);
  const store=studio({initialWorkspace:ws});
  const next=prescribe(ws,compileWorkspaceAst(ws),key);
  expect(next.blocks).not.toEqual(ws.blocks);
  store.applyLesson(next,key);
  expect(store.getSnapshot().workspace.gateMode).toBe('review_first');
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot().workspace).toEqual(ws);
});

it('merges six slots, identifies contradictory tags and compares actual hardware capacity',()=>{
  const slots=['1girl','standing','red dress','garden','sunlight','highres'];
  expect(composePromptSlots('illustrious','solo, 1girl',slots)).toBe('solo, '+slots.join(', '));
  expect(composePromptSlots('flux','原文',slots)).toContain('原文 1girl，standing');
  const tags=['solo','2girls','short hair','long_hair','day','night','standing','sitting','open mouth','closed mouth','smile','expressionless','monochrome','colorful'];
  expect(detectDanbooruTagConflicts(tags)).toHaveLength(7);
  expect(html(h(DanbooruTagEditor,{tags,onChange:vi.fn()}))).toContain('data-tag-conflict-bar');
  expect(detectDanbooruTagConflicts(tags.filter((_,i)=>i%2===0))).toHaveLength(0);
  const ledger=computeWorkspaceVramLedger(base);
  expect(ledger.status).toBe('swap_managed');
  expect(computeWorkspaceVramLedger(base,{vramTotalBytes:8*2**30}).status).toBe('tight');
  expect(computeWorkspaceVramLedger(updateBlockParam(base,'model_1','unetName','q4_k_m.gguf')).total).toBeLessThan(ledger.total);
  expect(computeWorkspaceVramLedger(anime).total).toBeLessThan(ledger.total);
});

it('reflects real simulator executing/progress events and clears the terminal job', async()=>{
  const sandbox = await mkdtemp(path.join(os.tmpdir(),'w4-pulse-'));
  dirs.push(sandbox);
  const root = path.join(sandbox,'ComfyUI-Shared-Twin');
  const sim = new Rx9070XtSimulator({sandboxSharedDir:root,stepIntervalMs:2});
  const deps = { simulator:sim, runtimeTempDir:sandbox, dshHome:sandbox, pollIntervalMs:10 };
  let route: WebRoute;
  const adapter = createDshHostAdapter({
    webServer: { register(r: WebRoute) { route = r; return () => {}; } },
    connection: { requestRejection: () => undefined },
    tools: { register: () => () => {} }, effect: () => {}, on: () => {},
  } as never, { simulatorMode:'rx9070xt_twin', comfySharedDir:root, defaultGateMode:'auto_run', autoPurgeIdleMs:60000 }, deps);
  const host = mountComfyScratchHost(adapter,deps);
  const sseFrames: string[] = [];
  async function request(endpoint:string,body?:unknown,site='same-origin') {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []) as unknown as IncomingMessage;
    req.headers = { 'sec-fetch-site':site, 'content-type':'application/json' };
    req.method = body ? 'POST' : 'GET';
    req.url = '/comfy-scratch/api/'+endpoint;
    let bytes = Buffer.alloc(0);
    const res = {
      setHeader() {},
      write(frame: string) { sseFrames.push(frame); return true; },
      end(chunk: Buffer | string) { bytes = Buffer.from(chunk ?? ''); },
    } as unknown as ServerResponse;
    await route.handler(req,res);
    return { status:res.statusCode, bytes, json:()=>JSON.parse(bytes.toString()) };
  }
  try {
    await request('events');
    const sub=(await request('queue/submit',{workspace:base,userApproved:true})).json();
    expect(sub.ok).toBe(true);
    await vi.waitFor(async()=>{
      const job=(await request('queue')).json().jobs[0];
      expect(job).toMatchObject({status:'succeeded',executingNodeId:null,executingClassType:null});
    },{timeout:6000});
    const events=sseFrames.filter(f=>f.includes('job_progress') && /"executingNodeId":"[^"]+"/.test(f));
    expect(events.length).toBeGreaterThan(0);
    expect(events.join('')).toContain('"executingClassType":"KSampler"');
  } finally { await host.dispose();await sim.stop(); }
},15000);

it('synchronizes storyboard tabs, bridge routes and explicit batch approval',async()=>{
  const tab=(shotCode:string,workspace:ScratchWorkspaceAst):StoryboardTab=>({
    shotCode,workspace,tabId:shotCode,status:'draft',titleZh:'场景'+shotCode,notesZh:'',lastJobId:null,
    lastGalleryEntryId:null,latestOutputUrl:null,updatedAt:workspace.updatedAt,
  });
  const tabs=[tab('S01',base),tab('S02',anime)];
  const storyboard=vi.fn(async(route:string,body?:Record<string,unknown>)=>({
    ok:true,tabs,activeTabId:String(body?.tabId ?? 'S01'),
  }));
  const store=studio({initialWorkspace:base,transport:{storyboard}});
  await store.manageStoryboard('list');
  const bar=html(h(StoryboardTabsBar,{store,snapshot:store.getSnapshot(),search:vi.fn()}));
  expect(bar).toContain('S02');
  expect(bar).toContain('串行批跑分镜');
  expect(await store.manageStoryboard('switch',{tabId:'S02'})).toBe(true);
  expect(store.getSnapshot().workspace).toEqual(anime);
  await store.manageStoryboard('create');
  expect(await store.manageStoryboard('run-batch')).toBe(false);
  expect(storyboard).toHaveBeenCalledTimes(3);
  await store.manageStoryboard('run-batch',{targetQueue:'idle',userApproved:true});
  await store.manageStoryboard('import-visual-dna',{visualDnaPath:'visual_dna.json'});
  await store.manageStoryboard('export-ecosystem',{targetPlugin:'flow_video_director'});
  expect(storyboard.mock.calls.map(args=>args[0])).toEqual(['list','switch','create','run-batch','import-visual-dna','export-ecosystem']);
  expect(html(h(ComfyToolViewCard,{phase:'result',toolName:'comfy_storyboard_manage',
    block:{meta:{tabs,activeTabId:'S02'},content:[]}} as never))).toContain('S02');
});

it('renders five dedicated editors and guards search across architectures',()=>{
  for(const kind of ['model_flux_loader','reference_character_lock','regional_multi_subject','image_instruction_edit','video_motion_i2v'] as const) {
    const block=createBlockFromCatalog(base,kind);
    const card=html(h(CreativeBlockControls,{block,onUpdateParam:vi.fn()}));
    expect(card).toContain('data-creative-kind="'+kind+'"');
    if(kind==='regional_multi_subject') expect(card).not.toContain('区域3描述');
    if(kind==='video_motion_i2v') expect(card).toContain('512/64/64/8');
  }
  const store=studio();
  expect(html(h(CommandPaletteModal,{store,snapshot:store.getSnapshot(),close:vi.fn(),doctor:vi.fn()}))).toContain('data-command-palette');
  for(const [query,kind] of [['画风大脑','model_krea2_loader'],['KSamp','sampler_single_pass'],
    ['ConditioningSetArea','regional_multi_subject'],['WanImageToVideo','video_motion_i2v'],['锁脸','reference_character_lock']] as const)
    expect(searchCommands(query,'krea2')[0]?.key).toBe(kind);
  expect(searchCommands('DualCLIPLoader','illustrious')[0]?.reason).toContain('草稿');
});

it('checks local compatibility and offline training approval before export',async()=>{
  const bundle={localPath:'work.zip',sizeBytes:13,sha256:'abc',files:['dataset/'],aiToolkitYaml:''};
  const exportColabBundle=vi.fn(async()=>bundle);
  const store=studio({transport:{exportColabBundle}});
  const snap=store.getSnapshot();
  expect(html(h(LoraSearchDrawer,{store,snapshot:{...snap,lora:{...snap.lora,open:true}}}))).toContain('本机已装自省');
  const item:LocalInspectItem={filename:'a.safetensors',triggerWords:['ink'],detectedArch:'krea2',
    compatibleWithActiveArch:true,training:{},totalFrequency:1,uniqueTags:1,previewUrl:null,messageZh:''};
  expect(html(h(LocalLoraItem,{item,store,arch:'krea2'}))).not.toContain('disabled');
  expect(html(h(LocalLoraItem,{item,store,arch:'flux'}))).toContain('disabled');
  expect(await store.mountInspected(item,'flux')).toBe(false);
  for(const confirmed of [false,true]) {
    store.applyServerEnvelope({seq:confirmed?2:1,type:'training_status',timestamp:'',payload:{session:{sessionId:'abc',gridConfirmed:confirmed}}});
    expect(html(h(BundleExport,{store,confirmed})).includes('disabled')).toBe(!confirmed);
    if (!confirmed) await expect(store.exportColabBundle()).rejects.toThrow('筛图');
    else expect(await store.exportColabBundle()).toEqual(bundle);
  }
  expect(exportColabBundle).toHaveBeenCalledTimes(1);
});

it('loads deep diffs once and preserves loop downloads on both stages',async()=>{
  const record:GalleryArtworkRecord={entryId:'a',jobId:'1',seed:1,arch:'krea2',tier:'balanced_864p',totalSteps:12,
    loraNames:[],baseModelName:'krea',imageUrls:['./api/media/view?filename=hero.webp'],createdAt:'',starred:false,
    titleZh:'微动效',positivePromptPreview:''};
  const second={...record,entryId:'b',seed:2};
  const fetchGalleryRecipe=vi.fn(async(id:string)=>({...id==='a'?record:second,
    workspaceSnapshot:id==='a'?base:updateBlockParam(base,'sampler_1','cfg',2)}));
  const store=studio({transport:{fetchGalleryRecipe}});
  expect(computeRecipeDiffItems(record,second).map(d=>d.label)).toEqual(['Seed']);
  const [a,b]=await Promise.all(['a','b','a'].map(id=>store.fetchGalleryRecipe(id)));
  expect(fetchGalleryRecipe).toHaveBeenCalledTimes(2);
  expect(computeRecipeDiffItems(a!,b!).map(d=>d.label)).toContain('CFG');
  const snap=store.getSnapshot();
  const panel=html(h(PreviewStagePanel,{store,variant:'wide',snapshot:{...snap,gallery:{...snap.gallery,entries:[a!,b!]},
    stageCompare:{...snap.stageCompare,pinnedAnchorA:{sourceId:'gal_b',imageUrl:'b.png',labelZh:'基准'}}}}));
  expect(panel).toContain('LOOP WEBP');
  expect(panel).toContain('data-recipe-diff-bar');
  const page=renderStandaloneStageHtml();
  expect(page).toContain('comfy-scratch-stage.webp');
  expect(page).toContain('LOOP WEBP');
  expect(page).toContain('./api/gallery/recipe');
  const source=page.match(/<script[^>]*>([\s\S]+?)<\/script>/)?.[1];
  expect(source).toBeTruthy();
  expect(()=>new Function(source!)).not.toThrow();
  expect(page).toContain('data-recipe-diff-bar');
});

it('fills concave selections, restores inversion and exports matching feather coverage without RGB loss',async()=>{
  const mask=new Uint8Array(64);
  fillPolygonOnMask(mask,8,8,[{x:0,y:0},{x:4,y:0},{x:4,y:2},{x:2,y:2},{x:2,y:4},{x:0,y:4}],1);
  expect(computeMaskAreaRatio(mask).paintedPixels).toBe(12);
  fillRectOnMask(mask,8,8,4,4,2,2,1);
  expect(computeMaskAreaRatio(mask).maskAreaRatio).toBe(.25);
  const undo=mask.slice();
  expect(computeMaskAreaRatio(invertMaskBitmap(mask)).maskAreaRatio).toBe(.75);
  expect(mask).toEqual(undo);
  const history:Uint8Array[]=[];
  const inverted=invertWithHistory(mask,history);
  expect(inverted).toEqual(invertMaskBitmap(mask));
  expect(history.pop()).toEqual(undo);
  const alpha=buildFeatheredOverlayAlpha(mask,8,8,1);
  expect(alpha[3]).toBeGreaterThan(alpha[4]!);
  expect(alpha[4]).toBeGreaterThan(0);
  expect(featheredAreaRatio(alpha)).toBeCloseTo(.25,3);
  const store=studio({transport:{uploadInputImage:async()=>({ok:true,relativePath:'test.png',maskAreaKnown:true,maskAreaRatio:.25})}});
  store.openInpaintMaskModal();
  const sourceRgba=Uint8ClampedArray.from({length:256},(_,i)=>i);
  const encodePng=vi.fn(async(bytes:Uint8ClampedArray)=>{
    for(let i=0;i<64;i++){
      expect(bytes.slice(i*4,i*4+3)).toEqual(sourceRgba.slice(i*4,i*4+3));
      expect(bytes[i*4+3]).toBe(255-alpha[i]!);
    }
    return new Uint8Array([1]);
  });
  expect(await store.encodeAndCommitInpaintMask({filename:'test.png',sourceRgba,maskBitmap:mask,
    width:8,height:8,clientMaskAreaRatio:.25,featherPx:1,encodePng})).toBe(true);
  expect(encodePng).toHaveBeenCalledOnce();
  expect(Object.values(store.getSnapshot().workspace.blocks).find(b=>b.kind==='image_load_inpaint_mask')?.params.featherPx).toBe(1);
  expect(store.undo()).toBe(true);
});

it('lights only the active card, falls back by class, then removes the pulse',()=>{
  const store=studio({initialWorkspace:base});
  const job={jobId:'job',workspaceId:base.workspaceId,status:'running',arch:'krea2',tier:'balanced_864p',
    progressStep:7,totalSteps:12,executingClassType:'KSampler',outputImageUrls:[],seed:9};
  const send=(extra:object)=>store.applyServerEnvelope({type:'job_progress',timestamp:'',seq:1,payload:{job:{...job,...extra}}});
  const render=()=>html(h(ComfyScratchWorkbench,{mode:'right-dock',store}));
  send({});
  expect(render().match(/data-executing-pulse="true"/g)).toHaveLength(1);
  expect(render()).toContain('7/12 步采样去噪');
  const node=Object.entries(store.getSnapshot().compiled.nodeToBlockId!).find(([,id])=>id==='vae_1')![0];
  send({executingNodeId:node,executingClassType:'VAEDecodeTiled'});
  expect(render()).toContain('正在以 512/64 分块安全解码像素');
  send({status:'succeeded',executingNodeId:null,executingClassType:null});
  expect(render()).not.toContain('data-executing-pulse');
});

it('appends local triggers to the prompt and clones a layer with undo',async()=>{
  const mounted=updateBlockParam(base,'lora_1','loraName','style.safetensors');
  const mountLocalLora=vi.fn(async()=>({ok:true,workspace:mounted,workspaceRevision:2}));
  const store=studio({initialWorkspace:base,transport:{mountLocalLora}});
  const item:LocalInspectItem={filename:'style.safetensors',triggerWords:['film grain'],detectedArch:'krea2',
    compatibleWithActiveArch:true,training:{},totalFrequency:2,uniqueTags:1,previewUrl:null,messageZh:''};
  expect(await store.mountInspected(item,'krea2')).toBe(true);
  expect(store.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(base.blocks.prompt_pos_1!.params.text+', film grain');
  const animeMounted=updateBlockParam(anime,'lora_1','loraName','anime_style.safetensors');
  const animeStore=studio({initialWorkspace:anime,transport:{mountLocalLora:vi.fn(async()=>({ok:true,workspace:animeMounted,workspaceRevision:2}))}});
  expect(await animeStore.mountInspected({...item,filename:'anime_style.safetensors',detectedArch:'illustrious',triggerWords:['watercolor']},'illustrious')).toBe(true);
  expect(animeStore.getSnapshot().workspace.blocks.prompt_pos_1?.params.tags).toContain('watercolor');
  expect(prescribe(anime,compileWorkspaceAst(anime),'hands').blocks.prompt_neg_1?.params.tags).toEqual(expect.arrayContaining(['bad hands','extra fingers']));
  store.cloneSelected('lora_1');
  expect(Object.values(store.getSnapshot().workspace.blocks).filter(b=>b.kind==='lora_stack_item')).toHaveLength(2);
  expect(store.undo()).toBe(true);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot().workspace).toEqual(base);
  store.cloneSelected('model_1');
  expect(store.getSnapshot().pastCount).toBe(0);
});

it('flushes the edited canvas before switching storyboard tabs',async()=>{
  const events:string[]=[];
  const store=studio({initialWorkspace:base,transport:{
    putWorkspace:async workspace=>{events.push(String(workspace.blocks.prompt_pos_1?.params.text));return {ok:true,workspace,workspaceRevision:2}},
    storyboard:async route=>{events.push(route);return {ok:true}},
  }});
  store.updateBlockParam('prompt_pos_1','text','updated prompt');
  expect(await store.manageStoryboard('switch',{tabId:'next'})).toBe(true);
  expect(events).toEqual(['updated prompt','switch']);
});

it('keeps the adaptive grid, host theme and round capsules',()=>{
  for(const marker of ['@container (min-width: 780px)','@container (min-width: 1020px)','overflow-wrap: anywhere','prefers-reduced-motion'])
    expect(COMFY_SCRATCH_BASE_CSS).toContain(marker);
  expect(COMFY_SCRATCH_BASE_CSS).not.toMatch(/prefers-color-scheme:\s*dark|\.dark\b/);
  for(const rule of (COMFY_SCRATCH_BASE_CSS+renderStandaloneStageHtml()).split('}'))
    if(/border-radius:\s*(999px|50%)/.test(rule)) expect(rule).toContain('corner-shape: round');
});
