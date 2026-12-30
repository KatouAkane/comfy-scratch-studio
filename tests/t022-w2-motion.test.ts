import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { insertBlockAfter } from '../src/client/store/workspace-ops.js';
import { buildPresetWorkspaceAst } from '../src/compiler/index.js';
import type { WebRoute } from '../src/dsh-ambient.js';
import { createDshHostAdapter, mountComfyScratchHost } from '../src/host/index.js';
import { sniffSafeRasterImage } from '../src/host/network-security.js';
import { decodeMotionSource, renderParallaxWebP } from '../src/host/webp-motion-synthesizer.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';
import { Rx9070XtSimulator } from '../src/simulator/rx9070xt-simulator.js';
import type { QueueJobRecord } from '../src/shared/index.js';

const png = encodeDeterministicPng({arch:'krea2',width:64,height:40,step:10,totalSteps:10,seed:123});
function frames(webp: Buffer) {
  const decoded: Uint8Array[] = [];
  for (let i=12;i<webp.length;) {
    const size = webp.readUInt32LE(i+4);
    if (webp.toString('ascii',i,i+4)==='ANMF') {
      const still = Buffer.concat([webp.subarray(0,12),webp.subarray(i+24,i+8+size)]);
      still.writeUInt32LE(still.length-8,4);
      decoded.push(decodeMotionSource(still).rgba);
    }
    i+=8+size+(size&1);
  }
  return decoded;
}

it.each(['gentle_breath','pan_horizontal','slow_push_in','cinematic_drift'])('animates and closes %s',motionPreset=>{
  const bytes = renderParallaxWebP(png,{frameCount:9,motionPreset});
  expect(sniffSafeRasterImage(bytes)?.mime).toBe('image/webp');
  const images = frames(bytes);
  expect(images).toHaveLength(9);
  expect(images[0]).toEqual(decodeMotionSource(png).rgba);
  expect(images[8]).toEqual(images[0]);
  expect(images[2]).not.toEqual(images[0]);
  expect(renderParallaxWebP(bytes,{frameCount:9,motionPreset})).toEqual(bytes);
});

it('serves cold parallax, runs FLUX and Wan on the twin and archives WebP before forced unload',async()=>{
  const sandbox = await mkdtemp(path.join(os.tmpdir(),'w2-motion-'));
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
    await mkdir(path.join(root,'input'),{recursive:true});
    await writeFile(path.join(root,'input','hero.png'),png);
    const options = {sourceImagePath:'hero.png',frameCount:9,archive:true};
    const endpoint = 'motion/render-parallax';
    expect((await request(endpoint,options,'cross-site')).status).toBe(403);
    expect((await request(endpoint,{filename:'../escape.png'})).status).toBeGreaterThanOrEqual(400);
    const res = await request(endpoint,options);
    expect(res.status,res.bytes.toString('utf8',0,300)).toBe(200);
    expect(sseFrames.at(-1)).toContain('gallery_updated');
    expect(sseFrames.at(-1)).not.toContain('workspaceSnapshot');
    expect(frames(res.bytes)).toHaveLength(9);
    const entry = (await request('gallery/list')).json().entries[0];
    expect(frames((await request(endpoint,{entryId:entry.entryId,frameCount:9})).bytes)).toHaveLength(9);
    expect(sim.getTelemetrySnapshot().running).toBe(false);
    const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting',{gateMode:'auto_run'});
    const flux = insertBlockAfter(base,'model_flux_loader',base.rootHatId);
    if (!flux.ok) throw Error(flux.check.reasonZh);
    for (const engineMode of ['parallax_25d','wan_i2v']) {
      const motion = insertBlockAfter(flux.ast,'video_motion_i2v','vae_1',{params:{
        engineMode,frameCount:9,sourceImagePath:engineMode==='wan_i2v' ? 'hero.png' : '',
      }});
      if (!motion.ok) throw Error(motion.check.reasonZh);
      const sub = (await request('queue/submit',{workspace:motion.ast,userApproved:true})).json();
      expect(sub.ok,JSON.stringify(sub).slice(0,700)).toBe(true);
      await vi.waitFor(async()=>{
        const job = (await request('queue')).json().jobs.find((j:QueueJobRecord)=>j.jobId===sub.job.jobId);
        expect(job.status,job.errorMessage).toBe('succeeded');
      },{timeout:6000});
      const latest = (await request('gallery/list')).json().entries[0];
      expect(latest.arch).toBe('flux');
      expect(latest.imageUrls[0]).toContain('.webp');
    }
    await vi.waitFor(()=>expect(sim.getTelemetrySnapshot().freeCallCount).toBeGreaterThan(0));
    const output = (await readdir(sim.outputDir)).find(n=>n.endsWith('.webp'));
    expect(frames(await readFile(path.join(sim.outputDir,output!)))).toHaveLength(9);
    const history = await (await fetch(sim.baseUrl+'/history')).json();
    expect(JSON.stringify(history)).toContain(output);
    const before = sim.getTelemetrySnapshot().freeCallCount;
    sim.injectHipRuntimeError();
    const failed = insertBlockAfter(base,'video_motion_i2v','vae_1',{params:{...options,engineMode:'wan_i2v'}});
    if (!failed.ok) throw Error(failed.check.reasonZh);
    const sub = (await request('queue/submit',{workspace:failed.ast,userApproved:true})).json();
    await vi.waitFor(async()=>{
      const job = (await request('queue')).json().jobs.find((j:QueueJobRecord)=>j.jobId===sub.job.jobId);
      expect(job.status).toBe('failed');
      expect(sim.getTelemetrySnapshot().freeCallCount).toBeGreaterThan(before);
    },{timeout:5000});
  } finally {
    await host.dispose();
    await sim.stop();
    await rm(sandbox,{recursive:true,force:true,maxRetries:3});
  }
},20000);
it('deadlocks on unsafe raw temporal decode with strict HIP enabled',async()=>{
  const sim = new Rx9070XtSimulator({stepIntervalMs:1});
  try {
    await sim.start();
    const info = await (await fetch(sim.baseUrl+'/object_info')).json();
    for (const name of ['WanImageToVideo','SaveAnimatedWEBP','FluxGuidance','ConditioningSetArea',
      'ConditioningCombine','ReferenceLatent','ImageStitch','DualCLIPLoader','TextEncodeQwenImageEditPlus'])
      expect(info).toHaveProperty(name);
    const raw = { prompt: {
      '1':{class_type:'WanImageToVideo',inputs:{width:832,height:480,length:9,batch_size:1}},
      '2':{class_type:'VAEDecodeTiled',inputs:{tile_size:512,overlap:64,temporal_size:32,temporal_overlap:8}},
    }};
    const r = await fetch(sim.baseUrl+'/prompt',{method:'POST',body:JSON.stringify(raw)});
    expect(r.ok).toBe(true);
    await vi.waitFor(()=>expect(sim.getTelemetrySnapshot().deadlockNodeId).toBe('2'));
  } finally { await sim.stop(); }
});
