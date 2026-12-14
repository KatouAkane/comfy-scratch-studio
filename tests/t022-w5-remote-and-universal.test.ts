import { execFileSync } from 'node:child_process';
import { createServer, request } from 'node:http';
import { connect,type AddressInfo, type Socket } from 'node:net';
import { once } from 'node:events';
import { mkdtemp,readFile,rm,mkdir,writeFile,symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach,expect,it } from 'vitest';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAgyMcpAppServer } from '../src/adapters/agy/mcp-server.js';
import { startLocalStudioServer } from '../src/adapters/agy/local-studio-server.js';
import { StudioStore } from '../src/client/store/studio-store.js';
import { ComfyScratchWorkbench } from '../src/client/scratch/ComfyScratchWorkbench.js';
import { StoryboardTabsBar } from '../src/client/scratch/StoryboardTabsBar.js';
import { EnvironmentSetupDrawer } from '../src/client/drawers/EnvironmentSetupDrawer.js';
import { computeWorkspaceVramLedger } from '../src/client/scratch/vram-ledger.js';
import { insertBlockAfter } from '../src/client/store/workspace-ops.js';
import { buildPresetWorkspaceAst,COMFY_SCRATCH_AUTH_TOKEN_HEADER } from '../src/shared/index.js';
import { compileWorkspaceAst } from '../src/compiler/index.js';
import { Rx9070XtSimulator, encodeDeterministicPng } from '../src/simulator/index.js';
import { ComfyClient } from '../src/host/comfy-client.js';
import { importCharacterCard } from '../src/host/ecosystem-bridge.js';

const dirs:string[]=[];
const base=buildPresetWorkspaceAst('break_dimension_cinema_lighting');
const png=encodeDeterministicPng({width:128,height:128,step:1,totalSteps:1,seed:1,arch:'krea2'});
async function options() {
  const dir=await mkdtemp(path.join(os.tmpdir(),'studio-w5-'));
  dirs.push(dir);
  const fallbackSharedDir=path.join(dir,'shared');
  await mkdir(path.join(fallbackSharedDir,'input'),{recursive:true});
  const appHtmlPath=path.join(dir,'app.html');
  await writeFile(appHtmlPath,'<!doctype html><div id="comfy-agy-root"></div>');
  return {dataDir:path.join(dir,'data'),fallbackSharedDir,appHtmlPath,autoDiscoverSharedDir:false,
    initialSettings:{simulatorMode:'rx9070xt_twin' as const,comfySharedDir:fallbackSharedDir},
    runtimeDeps:{runtimeTempDir:path.join(dir,'runtime')}};
}
afterEach(async()=>{for(const dir of dirs.splice(0)) await rm(dir,{recursive:true,force:true,maxRetries:5});});

it('renders public creator terminology and serves exactly 13 public MCP descriptions',async()=>{
  const store=new StudioStore({transport:{},initialLearningMode:false});
  const app=await createAgyMcpAppServer(await options());
  const client=new Client({name:'w5',version:'1'});
  try {
    const [a,b]=InMemoryTransport.createLinkedPair();
    await app.mcpServer.connect(b);await client.connect(a);
    const {tools}=await client.listTools();
    expect(tools).toHaveLength(13);
    store.openEnvDrawer({tab:'remote'});
    const snapshot=store.getSnapshot();
    const html=[h(StoryboardTabsBar,{store,snapshot,search:()=>{}}),h(EnvironmentSetupDrawer,{store,snapshot}),
      h(ComfyScratchWorkbench,{store,mode:'main-wide'})].map(e=>renderToStaticMarkup(e)).join('');
    expect(html).toContain('角色卡与资产直通');expect(html).toContain('连接并探测远程显卡');
    expect(html+tools.map(t=>t.description).join('')).not.toMatch(/bunko|flow-video-director|muse-wish-studio|\p{Extended_Pictographic}/iu);
  } finally {store.dispose();await client.close();await app.close();}
},20000);

it('imports generic single/group and legacy cards, validates local paths and freezes references',async()=>{
  const {fallbackSharedDir:root}=await options();
  await writeFile(path.join(root,'ref.png'),png);
  const card={id:'a',name:'A',identityTags:['hair'],referenceImage:'ref.png',outfits:{default:{tags:['coat']}}};
  const characterCardPath=path.join(root,'character-card.json');
  for(const value of [{...card,engine:'flux'}, {characters:[card,{...card,id:'b'}]},
    {book_id:'x',art_direction:{primary_engine:'illustrious'},characters:[{id:'a',name_zh:'A',locked_ref_image:'ref.png',immutable_identity_tags:['hair']}]}]){
    await writeFile(characterCardPath,JSON.stringify(value));
    const [ws]=await importCharacterCard({characterCardPath},root);
    expect(ws?.gateMode).toBe('review_first');
    const blocks=Object.values(ws!.blocks);
    const ref=blocks.find(b=>b.kind==='reference_character_lock')!;
    expect(ref.params.weight).toBe(.72);expect(ref.params.imagePath).toMatch(/^char_ref_/);
    expect((await readFile(path.join(root,'input',String(ref.params.imagePath)))).equals(png)).toBe(true);
    if(value.characters?.length===2) expect(blocks.some(b=>b.kind==='regional_multi_subject')).toBe(true);
    if('engine' in value) expect(blocks.some(b=>b.kind==='model_flux_loader')).toBe(true);
  }
  for(const file of ['../bad.json','//server/file.json','CON.json','.gemini/test.json','.dsh/test.json'])
    await expect(importCharacterCard({characterCardPath:file},root)).rejects.toThrow();
});

it('exports three offline cloud environments and exchanges macros and recipes without enqueueing',async()=>{
  const server=await startLocalStudioServer(await options());
  const exec={signal:new AbortController().signal};
  try {
    const run=async(name:string,args:Record<string,unknown>)=>JSON.parse(JSON.stringify(await server.tools.find(t=>t.name===name)!.execute(args,exec)));
    for(const cloudProvider of ['autodl_linux','colab_free_15g','colab_drive_pro']){
      const result=await run('comfy_env_setup',{action:'export_cloud_comfy_bundle',cloudProvider});
      expect(result.ok,result.summaryZh).toBe(true);
      const {paths,models}=result.cloudBundle;
      expect(models).toContain('unet/krea2_turbo_fp8_scaled.safetensors');
      const raw=await readFile(paths[0],'utf8');
      expect(raw).not.toMatch(/[a-z]:\\\\|\r/i);
      const source=cloudProvider==='autodl_linux'?raw.split("<<'PY'\n")[1]!.split('\nPY\n')[0]!:JSON.parse(raw).cells.at(-1).source.join('');
      execFileSync('python',['-B','-c','import sys; compile(sys.stdin.buffer.read(), "gateway", "exec")'],{input:source});
      expect(raw).toContain('secrets.token_hex(32)');expect(raw).toContain('hmac.compare_digest');
      expect(raw).toContain('/comfy-scratch-gateway/teardown');
      if (cloudProvider==='autodl_linux'){
        const smoke = source.split('setup()\nrun_gateway()')[0] + `
with http.server.ThreadingHTTPServer(('127.0.0.1',0),Gateway) as server:
    worker = threading.Thread(target=server.serve_forever,daemon=True)
    worker.start()
    try:
        for headers,status in [({},401),({'Upgrade':'websocket','Authorization':'Bearer wrong'},401),({'Authorization':'Bearer '+token},200)]:
            connection = http.client.HTTPConnection(*server.server_address,timeout=3)
            connection.request('POST','/comfy-scratch-gateway/teardown',headers=headers)
            assert connection.getresponse().status == status
            connection.close()
        assert done.wait(1)
    finally:
        server.shutdown()
        worker.join()
`;
        execFileSync('python',['-B','-'],{input:smoke,cwd:server.fallbackSharedDir,timeout:10000});
        expect(raw).toContain('hf-mirror.com');expect(raw).toContain('set -euo pipefail');
        expect(await readFile(paths[1],'utf8')).toContain('18188:127.0.0.1:8188');
      } else {
        const notebook=JSON.parse(raw);expect(notebook.nbformat).toBe(4);
        const code=notebook.cells.at(-1).source.join('');
        expect(code).toMatch(/finally:\s+runtime.unassign\(\)/);
        if (cloudProvider==='colab_free_15g') {
          expect(code).toContain('/content/models');expect(code).toContain('ComfyScratch-Lite');expect(code).toContain('storage = models');
        } else {
          expect(code).toContain('/content/drive/MyDrive/ComfyUI-Shared');expect(code).toContain('/content/nvme_cache');
        }
      }
    }
    const characterCardPath=path.join(server.fallbackSharedDir,'character-card.json');
    await writeFile(characterCardPath,JSON.stringify({name:'hero',engine:'krea2',identityTags:'red hair'}));
    const tabs=await run('comfy_storyboard_manage',{action:'import_character_card',characterCardPath,includeWorkspaces:true});
    expect(tabs.tabs.at(-1).workspace.gateMode).toBe('review_first');
    const preset=(action:string,args={})=>run('comfy_preset_manage',{action,...args});
    const saved=await preset('save_macro',{labelZh:'测试',blockIds:['sampler_1','vae_1']});
    expect(saved.ok,saved.messageZh).toBe(true);
    expect((await preset('list_macros')).customMacros).toHaveLength(1);
    const recipe=JSON.parse((await preset('export_csrecipe')).csrecipeJson);
    recipe.workspace.gateMode='auto_run';
    const imported=await preset('import_csrecipe',{csrecipeJson:JSON.stringify(recipe)});
    expect(imported.workspace.gateMode).toBe('review_first');
    expect(imported.submittedToQueue).toBe(false);
    expect(server.mounted.getHealthSnapshot().queueDepth).toBe(0);
  } finally { await server.close(); }
},20000);

it('pins authenticated HTTP and WS, freezes/uploads inputs, archives remote PNG, exports layouts and releases',async()=>{
  const opts=await options();
  const server=await startLocalStudioServer(opts);
  const {runtime}=server.mounted;
  const simulator=new Rx9070XtSimulator({stepIntervalMs:10,sandboxSharedDir:path.join(opts.dataDir,'cloud')});
  const remote=await simulator.start();
  const secret='w5-private-4544';
  const calls:string[]=[];
  let redirect=false, amd=false;
  const proxy=createServer((req,res)=>{
    if(req.headers.authorization!=='Bearer '+secret){res.writeHead(401).end();return;}
    calls.push(req.url!);
    if(redirect){res.writeHead(302,{location:'http://169.254.169.254/'}).end();return;}
    if(req.url==='/system_stats'){
      res.end(JSON.stringify({system:{pytorch_version:amd?'rocm':'cuda'},devices:[{type:'cuda',name:amd?'AMD gfx1201':'NVIDIA RTX 4090',vram_total:(amd?16:24)*2**30,vram_free:15*2**30}]}));return;
    }
    if(req.url==='/comfy-scratch-gateway/teardown'){res.end('{}');return;}
    const upstream=request(remote.baseUrl+req.url,{method:req.method,headers:req.headers},r=>{
      res.writeHead(r.statusCode!,r.headers);r.pipe(res);
    });
    req.pipe(upstream);
  });
  const sockets=new Set<Socket>();
  proxy.on('upgrade',(req,socket,head)=>{
    if(req.headers.authorization!=='Bearer '+secret){socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');return;}
    calls.push('ws');
    const peer=connect(remote.port,'127.0.0.1');sockets.add(peer);sockets.add(socket as Socket);
    peer.write('GET '+req.url+' HTTP/1.1\r\n'+Object.entries(req.headers).map(([k,v])=>k+': '+v).join('\r\n')+'\r\n\r\n');
    peer.write(head);socket.pipe(peer).pipe(socket);
  });
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
  const remoteBaseUrl='http://127.0.0.1:'+(proxy.address() as AddressInfo).port;
  const headers={[COMFY_SCRATCH_AUTH_TOKEN_HEADER]:server.authToken,'content-type':'application/json','x-comfy-scratch-client':'1'};
  const api=async(route:string,body?:object)=>{
    const response=await fetch(server.apiBaseUrl+'/api/'+route,{headers,...(body&&{method:'POST',body:JSON.stringify(body)})});
    const raw=await response.text();expect(raw).not.toContain(secret);
    return {code:response.status,data:JSON.parse(raw)};
  };
  const controller=new AbortController();
  try {
    const env=server.tools.find(t=>t.name==='comfy_env_setup')!;
    expect(await env.execute({action:'connect_remote_comfy',remoteBaseUrl:'https://unapproved.example'},{signal:controller.signal}))
      .toMatchObject({started:false,autoRunExemptBlocked:true,pendingRemoteConnection:{origin:'https://unapproved.example'}});
    for(const host of ['169.254.169.254','[::ffff:169.254.169.254]','0.0.0.0','metadata.google.internal','[64:ff9b::a9fe:a9fe]'])
      expect((await api('env/remote/connect',{remoteBaseUrl:'http://'+host+':8188'})).code).toBe(400);
    for(const authToken of [undefined,'wrong']) expect((await api('env/remote/connect',{remoteBaseUrl,authToken})).code).toBe(401);
    const noToken=new ComfyClient({getBaseUrl:()=>remoteBaseUrl});
    await expect(noToken.connectWs({clientId:'unauthorized',onEvent:()=>{}})).rejects.toThrow('401');
    redirect=true;
    const client=new ComfyClient({getBaseUrl:()=>remoteBaseUrl,getAuthHeaders:()=>({Authorization:'Bearer '+secret})});
    await expect(client.getSystemStats()).rejects.toMatchObject({code:'E_ENV_REDIRECT_BLOCKED'});
    redirect=false;
    const start=await api('env/remote/connect',{remoteBaseUrl,authToken:secret});
    expect(start.data).toMatchObject({ok:true,remoteCompute:{backend:'cuda',hasAuthToken:true}});
    expect(runtime.processManager.isExternalUnmanagedInstance).toBe(true);
    await api('settings');await api('env/remote/status');
    const stream=await fetch(server.apiBaseUrl+'/api/events',{headers,signal:controller.signal});
    const reader=stream.body!.getReader();
    const snapshot=new TextDecoder().decode((await reader.read()).value);
    expect(snapshot).toContain('RTX 4090');expect(snapshot).not.toContain(secret);
    await reader.cancel();
    expect(computeWorkspaceVramLedger(base,{...server.mounted.getHealthSnapshot(),vramTotalBytes:8*2**30})).toMatchObject({capacity:24,status:'safe'});
    const wan=insertBlockAfter(buildPresetWorkspaceAst('break_dimension_cinema_lighting',{tier:'high_1080p'}),'video_motion_i2v','vae_1',
      {params:{engineMode:'wan_i2v',frameCount:65,sourceImagePath:'a.png'}});
    if(!wan.ok) throw Error(wan.check.reasonZh);
    const video=compileWorkspaceAst(wan.ast,{vramGb:start.data.remoteCompute.vramTotalBytes/2**30});
    expect(video.ok).toBe(true);expect(JSON.stringify(video.diagnostics)).not.toContain('W_VIDEO_HIGH_VRAM_PAGEFILE');
    const root=opts.fallbackSharedDir;
    await writeFile(path.join(root,'input','ref.png'),png);
    const ref=insertBlockAfter(base,'image_load_img2img','latent_1',{params:{imagePath:'ref.png'}});
    if (!ref.ok) throw Error(ref.check.reasonZh);
    const steps:number[]=[];
    const unsubscribe=runtime.queueScheduler.addJobLifecycleListener({onJobUpdated:job=>{
      if(job.status==='running' && job.progressStep>0) steps.push(job.progressStep);
    }});
    const result=await api('queue/submit',{userApproved:true,workspace:ref.ast});
    expect(result.data.accepted,JSON.stringify(result.data)).toBe(true);
    await expect.poll(()=>runtime.queueScheduler.getJobsSnapshot().some(j=>['failed','succeeded'].includes(j.status)),{timeout:14000}).toBe(true);
    expect(runtime.queueScheduler.getJobsSnapshot()[0],JSON.stringify(calls)).toMatchObject({status:'succeeded'});
    unsubscribe();
    expect(steps.some(n=>n>=1 && n<12)).toBe(true);
    await runtime.waitForGalleryArchiveIdle();
    expect(calls).toEqual(expect.arrayContaining(['ws','/upload/image','/prompt',expect.stringMatching(/^\/view\?/)]));
    const entryId=runtime.galleryLibrary.getCachedList()[0]!.entryId;
    const targetProjectDir=path.join(root,'assets-target');await mkdir(targetProjectDir);
    const args={targetProjectDir,entryId,shotSlug:'shot'};
    for(const [targetPreset,file] of [['generic_project','shot.png'],['illustrated_book','assets/illust/vol01/shot.png'],
      ['video_storyboard','input/shot_clean_base.png'],['bunko_illustrator','assets/illust/vol01/shot.png'],['flow_video_director','input/shot_clean_base.png']] as const){
      const exported=await api('storyboard/export-project-asset',{...args,...(targetPreset.includes('director')||targetPreset.includes('bunko')?{targetPlugin:targetPreset}:{targetPreset})});
      expect(exported.data.ok,JSON.stringify(exported)).toBe(true);
      expect((await readFile(path.join(targetProjectDir,file))).length).toBeGreaterThan(100);
    }
    expect((await readFile(path.join(targetProjectDir,'shot.png'))).includes('comfy_scratch_ast')).toBe(true);
    expect(JSON.parse(await readFile(path.join(targetProjectDir,'shot.csrecipe.json'),'utf8')).format).toBe('comfy-scratch-recipe');
    await symlink(targetProjectDir,targetProjectDir+'-junction','junction');
    for (const dir of [process.cwd(),targetProjectDir+'-junction',root+path.sep+'..',path.parse(root).root])
      expect((await api('storyboard/export-project-asset',{...args,targetProjectDir:dir})).code).toBeGreaterThanOrEqual(400);
    amd=true;
    expect((await api('env/remote/connect',{remoteBaseUrl,authToken:secret})).data.remoteCompute.backend).toBe('rocm');
    const unsafe={...base,blocks:{...base.blocks,vae_1:{...base.blocks.vae_1!,params:{...base.blocks.vae_1!.params,tileSize:256}}}};
    expect((await api('queue/submit',{userApproved:true,workspace:unsafe})).data.status).toBe('blocked_by_guardrails');
    expect(compileWorkspaceAst(wan.ast,{vramGb:24,backend:'rocm'}).diagnostics.map(d=>d.code)).toContain('W_VIDEO_HIGH_VRAM_PAGEFILE');
    expect(await env.execute({action:'teardown_remote_comfy',shutdownCloudInstance:true},{signal:controller.signal})).toMatchObject({ok:true});
    expect(calls.slice(-2)).toEqual(['/free','/comfy-scratch-gateway/teardown']);
    expect(server.mounted.getHealthSnapshot().simulatorMode).toBe('rx9070xt_twin');
  } finally {
    controller.abort();await server.close();
    sockets.forEach(s=>s.destroy());proxy.closeAllConnections();proxy.close();await simulator.stop();
  }
},35000);
