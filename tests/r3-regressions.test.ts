import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { startStandalone, type StandaloneOptions } from '../src/adapters/standalone/index.js';
import { createAgyMcpAppServer, pickBoundedStructuredContent } from '../src/adapters/agy/mcp-server.js';
import { StoryboardManager } from '../src/host/storyboard-manager.js';
import { writeFileAtomicallyWithinRealRoot } from '../src/host/network-security.js';
import { CloudComputeHub } from '../src/host/cloud-compute-hub.js';
import { alignShots } from '../src/host/storyboard-workshop.js';
import { CreativeBlockControls } from '../src/client/scratch/CreativeBlockControls.js';
import { getCoachContext } from '../src/client/scratch/LearningCoach.js';
import { insertBlockAfter } from '../src/client/store/workspace-ops.js';
import { buildPresetWorkspaceAst, compileWorkspaceAst } from '../src/compiler/index.js';
import { packContiguousBlocksIntoMacro } from '../src/compiler/macro-expander.js';
import { exportCsrecipeJson } from '../src/compiler/csrecipe-codec.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';
import { Rx9070XtSimulator } from '../src/simulator/index.js';
import type { ScratchWorkspaceAst, StoryboardState, StoryboardTab } from '../src/shared/index.js';

let root: string;
const cleanup: Array<() => Promise<unknown>> = [];
const base = () => buildPresetWorkspaceAst('break_dimension_cinema_lighting', {tier:'high_1080p',seed:513});
beforeEach(async () => {
  vi.stubEnv('COMFY_SCRATCH_NO_BROWSER','1');
  root = await mkdtemp(path.join(os.tmpdir(),'r3-fix-'));
  await writeFile(path.join(root,'app.html'),'<html><head></head><body>test</body></html>');
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  try { for (const dispose of cleanup.splice(0).reverse()) await dispose(); }
  finally {
    vi.unstubAllEnvs();
    await rm(root,{recursive:true,force:true,maxRetries:3});
  }
});
function options() {
  const shared = path.join(root,'shared');
  return {dataDir:root,dshHome:root,appHtmlPath:path.join(root,'app.html'),autoDiscoverSharedDir:false,
    fallbackSharedDir:shared,initialSettings:{simulatorMode:'rx9070xt_twin' as const,comfySharedDir:shared},
    runtimeDeps:{runtimeTempDir:path.join(root,'runtime'),pollIntervalMs:10,
      simulator:new Rx9070XtSimulator({sandboxSharedDir:shared,stepIntervalMs:2})}};
}
async function start(extra: StandaloneOptions = {}) {
  const app = await startStandalone({...options(),...extra});
  if (app.reused) throw Error('未获得独立测试实例');
  cleanup.push(app.close);
  return app;
}
type Studio = Awaited<ReturnType<typeof start>>['localServer'];
const headers = (s:Studio) => ({'x-comfy-scratch-token':s.authToken,'sec-fetch-site':'same-origin','content-type':'application/json'});
async function api(s:Studio,route:string,body?:unknown) {
  const response = await fetch(s.apiBaseUrl+'/api/'+route,{headers:headers(s),method:body?'POST':'GET',body:JSON.stringify(body)});
  const data = await response.json();
  expect(response.ok,JSON.stringify(data).slice(0,300)).toBe(true);
  return data;
}
function manager(server:Studio, persist = writeFileAtomicallyWithinRealRoot) {
  const {queueScheduler,galleryLibrary} = server.mounted.runtime;
  let canvas=base(), rev=0;
  function change(ws:ScratchWorkspaceAst) { canvas=ws; rev++; }
  const board=new StoryboardManager({
    root:path.join(root,'tabs'),queueScheduler,galleryLibrary,persist,
    current:()=>canvas,gate:()=>canvas.gateMode,revision:()=>rev,activate:change,restore:change,publish:()=>{},
    compileWorkspaceOnHost:async workspace=>({workspace,compiled:compileWorkspaceAst(workspace)}),
  });
  cleanup.push(()=>board.dispose());
  return {board,edit:(title:string)=>change({...canvas,title}),canvas:()=>canvas};
}
const disk = async (dir='tabs'):Promise<StoryboardState> =>
  JSON.parse(await readFile(path.join(root,dir,'storyboard-tabs.json'),'utf8'));

it('R3-01 binds local edits to their original tab and rejects concurrent overwrites',async()=>{
  const {localServer:s}=await start();
  const a=manager(s), b=manager(s);
  await a.board.listTabs();
  const first=await disk();
  await b.board.listTabs();
  await a.board.createTab({blank:true});
  const saved=await disk();
  await b.board.listTabs();
  expect(await disk()).toEqual(saved);
  b.edit('B first');
  await b.board.saveBoundWorkspace();
  const state=await disk();
  expect(state.tabs.find(t=>t.tabId===first.activeTabId)?.workspace.title).toBe('B first');
  expect(state.tabs[1]).toEqual(saved.tabs[1]);
  await a.board.switchTab(first.activeTabId);
  a.edit('A edit');
  await a.board.saveBoundWorkspace();
  b.edit('B edit');
  await expect(b.board.saveBoundWorkspace()).rejects.toThrow('另一实例');
  expect((await disk()).tabs[0]?.workspace.title).toBe('A edit');
  expect(b.canvas().title).toBe('B edit');
});

it('R3-01 restores the active storyboard over a stale debounced workspace',async()=>{
  const first=await start();
  const state:StoryboardState=await api(first.localServer,'storyboard/create',{blank:true});
  await first.close();
  await writeFile(path.join(root,'state','last-workspace.json'),JSON.stringify(base()));
  const next=await start();
  await api(next.localServer,'storyboard/list');
  expect(next.localServer.mounted.getHealthSnapshot().activeWorkspaceId).toBe(state.tabs[1]!.workspace.workspaceId);
  expect((await disk('state')).tabs[1]).toEqual(state.tabs[1]);
});

it('R3-02 commits all job links before dispatch and publishes none on ENOSPC',async()=>{
  const {localServer:s}=await start();
  const q=s.mounted.runtime.queueScheduler;
  let fail=false;
  const {board}=manager(s,async params=>{
    if(fail) throw Object.assign(Error('ENOSPC'),{code:'ENOSPC'});
    return writeFileAtomicallyWithinRealRoot(params);
  });
  await board.createTab();
  const run=()=>board.runBatch({origin:'http_ui',targetQueue:'idle',userApproved:true});
  fail=true;
  await expect(run()).rejects.toThrow('ENOSPC');
  expect(q.getJobsSnapshot()).toHaveLength(0);
  expect((await disk()).tabs.map(t=>t.lastJobId)).toEqual([null,null]);
  fail=false;
  const seen:number[]=[];
  const off=q.addJobLifecycleListener({onJobUpdated:()=>seen.push(q.getIdleQueueDepth())});
  try {
    expect(await run()).toMatchObject({accepted:true});
    expect(seen).toEqual([2,2]);
    expect((await disk()).tabs.map(t=>t.lastJobId)).toEqual(q.getJobsSnapshot().reverse().map(j=>j.jobId));
  } finally {off()}
});

it('R3-02 rolls back links when the canvas changes during persistence',async()=>{
  const {localServer:s}=await start();
  let editDuringWrite=false;
  const a=manager(s,async params=>{
    const written=await writeFileAtomicallyWithinRealRoot(params);
    if(editDuringWrite){
      editDuringWrite=false;
      a.edit('new version');
    }
    return written;
  });
  await a.board.listTabs();
  const before=await disk();
  editDuringWrite=true;
  await expect(a.board.runBatch({origin:'http_ui',targetQueue:'normal',userApproved:true})).rejects.toThrow('画布或环境已变化');
  expect(await disk()).toEqual(before);
  expect(s.mounted.runtime.queueScheduler.getJobsSnapshot()).toHaveLength(0);
});

function motion(engineMode:'wan_i2v'|'parallax_25d') {
  const result=insertBlockAfter(base(),'video_motion_i2v','vae_1',{params:{
    engineMode,sourceImagePath:'hero.png',frameCount:9,fps:16,
  }});
  if(!result.ok) throw Error(result.check.reasonZh);
  return result.ast;
}

it('R3-03 archives frozen parallax with and without a macro and retains the PNG on derivative failure',async()=>{
  const {localServer:s}=await start();
  const rt=s.mounted.runtime;
  const dir=rt.processManager.activeInputDir;
  expect(dir.startsWith(root)).toBe(true);
  await mkdir(dir,{recursive:true});
  const png=encodeDeterministicPng({arch:'krea2',width:64,height:40,step:10,totalSteps:10,seed:123});
  await writeFile(path.join(dir,'hero.png'),png);
  const ast=motion('parallax_25d');
  const packed=packContiguousBlocksIntoMacro(ast,{blockIds:['sampler_1','vae_1'],labelZh:'双块'}).workspace;
  const submit=async(workspace:ScratchWorkspaceAst)=>{
    const {job}=await api(s,'queue/submit',{workspace,userApproved:true});
    await vi.waitFor(()=>expect(rt.queueScheduler.getJob(job.jobId)?.status).toBe('succeeded'),{timeout:7000});
    const entry=rt.galleryLibrary.getCachedList().find(e=>e.jobId===job.jobId);
    expect(entry?.imageUrls.some(u=>u.includes('.png'))).toBe(true);
    return entry!;
  };
  for(const workspace of [ast,packed]) expect((await submit(workspace)).imageUrls[0]).toContain('.webp');
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
  const broken=structuredClone(ast);
  const block=Object.values(broken.blocks).find(b=>b.kind==='video_motion_i2v')!;
  Object.assign(block.params,{motionPreset:'invalid'});
  await submit(broken);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('保留主成图'),expect.any(Error));
},25000);

it('R3-04 gives first and reused windows startup grace then uses the last SSE idle timeout',async()=>{
  const app=await start({idleExitMs:80,startupGraceMs:5000});
  const s=app.localServer;
  const purge=vi.spyOn(s.mounted.runtime.queueScheduler,'purgeNow');
  const connect=()=>fetch(s.apiBaseUrl+'/api/events',{headers:headers(s)});
  await new Promise(resolve=>setTimeout(resolve,160));
  expect(purge).not.toHaveBeenCalled();
  const first=await connect();
  expect(first.status).toBe(200);
  const other=await startStandalone(options());
  expect(other.reused).toBe(true);
  await first.body!.cancel();
  await new Promise(resolve=>setTimeout(resolve,160));
  expect(purge).not.toHaveBeenCalled();
  const second=await connect();
  await second.body!.cancel();
  await vi.waitFor(()=>expect(purge).toHaveBeenCalledOnce(),{timeout:1200});
  await app.closed;
});

it('R3-04 expires an unclaimed launch without waiting forever',async()=>{
  const app=await start({idleExitMs:5000,startupGraceMs:60});
  await app.closed;
},3000);

it('R3-05 parks paused idle work without execution and restores the original job once',async()=>{
  const opts=options();
  const app=await start({...opts,idleExitMs:75});
  const s=app.localServer;
  const stream=await fetch(s.apiBaseUrl+'/api/events',{headers:headers(s)});
  const queue=s.mounted.runtime.queueScheduler;
  const purge=vi.spyOn(queue,'purgeNow');
  const sub=queue.submitWorkspace({workspace:base(),userApproved:true,targetQueue:'idle'});
  if(!sub.accepted) throw Error(sub.status);
  await stream.body!.cancel();
  await app.closed;
  expect(purge).toHaveBeenCalledOnce();
  expect(queue.getIdleQueueDepth()).toBe(0);
  expect(opts.runtimeDeps.simulator.getTelemetrySnapshot().executedSeeds).toHaveLength(0);
  const file=path.join(root,'state','paused-idle-queue.json');
  expect(JSON.parse(await readFile(file,'utf8')).jobs).toMatchObject([{jobId:sub.job.jobId,seed:sub.job.seed}]);
  const next=await start();
  const restored=next.localServer.mounted.runtime.queueScheduler;
  expect(restored.getJobsSnapshot()).toMatchObject([{jobId:sub.job.jobId,status:'idle_queued',seed:sub.job.seed}]);
  expect(restored.getIdleQueueDepth()).toBe(1);
  await restored.cancelJob(sub.job.jobId);
  await next.close();
  await expect(readFile(file)).rejects.toMatchObject({code:'ENOENT'});
});

it('R3-05 preserves a rejected idle snapshot for recovery without blocking startup',async()=>{
  const dir=path.join(root,'state');
  await mkdir(dir);
  await writeFile(path.join(dir,'paused-idle-queue.json'),'{');
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
  const app=await start();
  expect(app.localServer.mounted.runtime.queueScheduler.getIdleQueueDepth()).toBe(0);
  const rejected=(await readdir(dir)).find(n=>n.endsWith('.rejected.json'));
  expect(await readFile(path.join(dir,rejected!),'utf8')).toBe('{');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('闲时队列未执行'),expect.any(Error));
});

it.each(['{','null','{"pid":-1}'])('R3-06 replaces broken instance record %s',async raw=>{
  await writeFile(path.join(root,'standalone-instance.json'),raw);
  const app=await start();
  expect((await startStandalone(options())).origin).toBe(app.origin);
});
it.each([true,false])('R3-06 recovers a reused PID with an unrelated or refused port (live=%s)',async live=>{
  const received:string[]=[];
  const other=createServer((req,res)=>{received.push(JSON.stringify(req.headers));res.writeHead(200);res.end()});
  other.listen(0,'127.0.0.1');
  await once(other,'listening');
  const address=other.address();
  if(!address || typeof address==='string') throw Error('未获取测试端口');
  const close=async()=>{if(other.listening) await new Promise<void>(resolve=>other.close(()=>resolve()))};
  cleanup.push(close);
  if(!live) await close();
  const key='a'.repeat(64);
  await writeFile(path.join(root,'standalone-instance.json'),JSON.stringify({pid:process.pid,port:address.port,key}));
  const app=await start();
  expect(app.reused).toBe(false);
  expect(received).toHaveLength(live?1:0);
  expect(received.join('')).not.toContain(key);
});

it('R3-07 prioritizes remote VRAM and restores the local limit on disconnect',()=>{
  const block=Object.values(motion('wan_i2v').blocks).find(b=>b.kind==='video_motion_i2v')!;
  const button=(local:number,remote?:number)=>{
    const snapshot={env:{report:{detectedGpu:{vramTotalBytes:local*2**30}}},
      health:{simulatorMode:'disabled',remoteCompute:remote?{connected:true,backend:'cuda',vramTotalBytes:remote*2**30}:undefined},
      compiled:{tier:'high_1080p'}};
    const html=renderToStaticMarkup(h(getCoachContext().Provider,{value:{snapshot,store:{resolveAssetUrl:()=>''}} as never},
      h(CreativeBlockControls,{block,onUpdateParam:()=>{}})));
    const match=html.match(/<button[^>]*>65 帧<\/button>/);
    expect(match).not.toBeNull();
    return match![0].includes('disabled');
  };
  expect(button(8,24)).toBe(false);
  expect(button(24,8)).toBe(true);
  expect(button(8)).toBe(true);
  expect(button(24)).toBe(false);
});

it('R3-08 applies fps and identifies tier-clamped durations for both motion engines',async()=>{
  for(const engine of ['wan_i2v','parallax_25d'] as const){
    const tab:StoryboardTab={tabId:'a',workspace:motion(engine),titleZh:'A',shotCode:'01',notesZh:'对白',
      status:'draft',updatedAt:'',lastJobId:null,lastGalleryEntryId:null,latestOutputUrl:null};
    const run=(beatsPerShot:number)=>alignShots([tab],{bpm:120,beatsPerShot,fps:8,applyToTabs:true},root);
    const plan=await run(4);
    expect(plan.timeline[0]).toMatchObject({fps:8,frameCount:17,clampedByTier:false});
    const video=Object.values(tab.workspace.blocks).find(b=>b.kind==='video_motion_i2v')!;
    expect(video.params).toMatchObject({fps:8,frameCount:17});
    if(engine==='wan_i2v'){
      const compiled=compileWorkspaceAst(tab.workspace);
      expect(Object.values(compiled.comfyPrompt!).find(n=>n.class_type==='SaveAnimatedWEBP')?.inputs.fps).toBe(8);
    }
    const clamped=await run(40);
    expect(clamped.timeline[0]).toMatchObject({clampedByTier:true,frameCount:65,actualClipSec:65/8});
    expect(tab.notesZh).toContain('截断');
    expect(tab.notesZh).toContain('8.125');
    expect(tab.workspace.gateMode).toBe('review_first');
  }
});

it('R3-09 keeps warnings for implausible and inconsistent telemetry',async()=>{
  for(const [total,free] of [[Number.MAX_SAFE_INTEGER,1],[24*2**30,25*2**30],[1,0],[24*2**30,10*2**30]] as const) {
    const hub=new CloudComputeHub({stateDir:()=>root,trust:()=>new Set(),attach:()=>{},
      transport:{fetchImpl:async()=>Response.json({devices:[{type:'cuda',name:'NVIDIA',vram_total:total,vram_free:free}]})}});
    const result=await hub.connectRemoteComfy({remoteBaseUrl:'http://127.0.0.1:8188'},true);
    const valid=free===10*2**30;
    expect(result.remoteCompute?.vramTotalBytes).toBe(valid?total:0);
    expect(result.summaryZh.includes('核对')).toBe(!valid);
    const compiled=compileWorkspaceAst(motion('wan_i2v'),{vramGb:result.remoteCompute!.vramTotalBytes/2**30,backend:'cuda'});
    expect(compiled.diagnostics.some(d=>d.code==='W_VIDEO_HIGH_VRAM_PAGEFILE')).toBe(!valid);
  }
});

it('R3-10 isolates interleaved recipe launches and refreshes after context expiry',async()=>{
  const s=(await start()).localServer;
  async function page(filename:string) {
    const url=s.issueAppLaunchTicket({platform:'generic_mcp',initialView:'studio',
      loadedRecipe:{filename,ok:true,recipePath:'',appliedToCanvas:true,summaryZh:'test'}});
    const r=await fetch(url,{redirect:'manual'});
    expect(r.status).toBe(303);
    const location=r.headers.get('location')!;
    const headers={cookie:r.headers.get('set-cookie')!.split(';')[0]!};
    expect((await fetch(s.origin+location)).status).toBe(401);
    return async()=>{
      const response=await fetch(s.origin+location,{headers});
      expect(response.status).toBe(200);
      return response.text();
    };
  }
  const a=await page('A.json'), b=await page('B.json');
  expect(await a()).toContain('A.json');
  expect(await b()).toContain('B.json');
  expect(await a()).not.toContain('B.json');
  vi.spyOn(Date,'now').mockReturnValue(Date.now()+301000);
  expect(await a()).not.toContain('A.json');
});

it('R3-11 preserves required schema fields on oversized MCP results and offers file export',async()=>{
  const app=await createAgyMcpAppServer(options());
  cleanup.push(()=>app.close());
  const client=new Client({name:'test',version:'1'},{capabilities:{}});
  cleanup.push(()=>client.close());
  const [a,b]=InMemoryTransport.createLinkedPair();
  await app.mcpServer.connect(b);
  await client.connect(a);
  const name='comfy_preset_manage';
  const spec=app.localServer.tools.find(t=>t.name===name)!;
  const validate=new AjvJsonSchemaValidator().getValidator(spec.output.schema);
  const make=(n:number)=>{
    const ws=base();
    Object.assign(ws.blocks.prompt_pos_1!.params,{text:'sky '.repeat(Math.floor(n/4))});
    return exportCsrecipeJson(ws);
  };
  const json=make(523900-Buffer.byteLength(make(0)));
  const call=async(action:string,extra={})=>(await client.callTool({name,arguments:{action,...extra}})).structuredContent as Record<string,unknown>;
  expect((await call('import_csrecipe',{csrecipeJson:json})).ok).toBe(true);
  const result=await call('export_csrecipe');
  expect(validate(result).valid).toBe(true);
  expect(result.ok).toBe(false);
  expect(result.messageZh).toContain('outputPath');
  const outputPath='exports/work.csrecipe.json';
  const saved=await call('export_csrecipe',{outputPath});
  expect(validate(saved).valid).toBe(true);
  expect(saved.ok).toBe(true);
  expect(JSON.parse(await readFile(path.join(root,'shared',outputPath),'utf8')).workspace).toBeTruthy();
  const reduced=pickBoundedStructuredContent({...result,customPresets:[{large:'x'.repeat(530000)}]});
  expect(reduced).toMatchObject({ok:false,truncatedForMcpBudget:true,customPresets:[],action:'export_csrecipe'});
  expect(validate(reduced).valid).toBe(true);
});
