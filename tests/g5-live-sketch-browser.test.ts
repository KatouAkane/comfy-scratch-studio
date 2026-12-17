import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { inspectSketchReference, SKETCH_REFERENCE_MAX_BYTES } from '../src/client/sketch/sketch-canvas.js';
import { LatestSketchFrames, SketchPresentationGate } from '../src/client/sketch/sketch-client.js';
import { guardedSketchMediaRef } from '../src/client/sketch/use-live-sketch.js';

function pngHeader(width: number, height: number, animated = false): Uint8Array {
  const bytes = new Uint8Array(33 + (animated ? 20 : 0) + 13);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const data = new DataView(bytes.buffer);
  data.setUint32(8, 13);
  data.setUint32(12, 0x49484452);
  data.setUint32(16, width);
  data.setUint32(20, height);
  bytes[24] = 8;
  bytes[25] = 2;
  if (animated) {
    data.setUint32(33, 8);
    data.setUint32(37, 0x6163544c);
  }
  const at = animated ? 53 : 33;
  data.setUint32(at, 1);
  data.setUint32(at + 4, 0x49444154);
  return bytes; // Signature/SOF/IHDR preflight only; browser decode has its own validity check.
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe('D18 sketch local boundary and presentation guards', () => {
  it('rejects oversize, corrupt and animated references before browser decode', () => {
    expect(inspectSketchReference(pngHeader(512, 384))).toEqual({ mime:'image/png', width:512, height:384 });
    expect(inspectSketchReference(pngHeader(2049, 1))).toBeNull();
    expect(inspectSketchReference(pngHeader(2, 2, true))).toBeNull();
    expect(inspectSketchReference(pngHeader(2, 2).subarray(0, 35))).toBeNull();
    expect(inspectSketchReference(new Uint8Array(SKETCH_REFERENCE_MAX_BYTES + 1))).toBeNull();
    expect(inspectSketchReference(new TextEncoder().encode('<svg xmlns="urn:x"/>'))).toBeNull();
    const jpeg = new Uint8Array([0xff,0xd8,0xff,0xc0,0,11,8,0,12,0,16,1,1,0x11,0,0xff,0xd9]);
    expect(inspectSketchReference(jpeg)).toEqual({ mime:'image/jpeg', width:16, height:12 });
    jpeg[5] = 0;
    expect(inspectSketchReference(jpeg)).toBeNull();
  });

  it('posts a running offer and only the most recent unposted snapshot', async () => {
    const first = deferred<string>(), last = deferred<string>();
    const encoded: number[] = [], posted: number[] = [], shown: string[] = [];
    const browser = new LatestSketchFrames<number, string>(
      async (aim, payload) => {
        expect(payload).toBe(aim.sequence);
        posted.push(aim.sequence);
        return posted.length === 1 ? first.promise : last.promise;
      },
      reply => shown.push(reply),
      error => { throw error; },
    );
    async function draw(sequence: number): Promise<void> {
      const tag = { sessionId:'test-session', sequence };
      browser.invalidate(tag);
      expect(browser.submit({ ...tag, trigger:'edit', encode:async () => { encoded.push(sequence); return sequence; } })).toBe(true);
    }
    await draw(1);
    await settle();
    for (let i = 2; i <= 96; i++) await draw(i);
    expect(posted).toEqual([1]);
    expect(encoded).toEqual([1]);
    first.resolve('stale');
    await settle();
    expect(posted).toEqual([1,96]);
    expect(encoded).toEqual([1,96]);
    expect(shown).toEqual([]);
    last.resolve('current');
    await settle();
    expect(shown).toEqual(['current']);
    browser.dispose();
    expect(browser.submit({ sessionId:'test-session', sequence:97, trigger:'edit', encode:async () => 97 })).toBe(false);
  });

  it('does not fork a second browser pump while an old encode drains', async () => {
    const held = deferred<number>();
    const encoded: number[] = [], transmitted: number[] = [];
    const browser = new LatestSketchFrames<number, boolean>(
      async (_aim, value) => { transmitted.push(value); return true; },
      () => {}, error => { throw error; },
    );
    const first = { sessionId: 'old', sequence: 1 };
    browser.invalidate(first);
    browser.submit({ ...first, trigger: 'edit', encode: () => { encoded.push(1); return held.promise; } });
    await settle();
    browser.reset();
    for (const sequence of [3, 4, 5]) {
      const newer = { sessionId: 'reopened', sequence };
      browser.invalidate(newer);
      browser.submit({ ...newer, trigger: 'edit', encode: async () => { encoded.push(sequence); return sequence; } });
    }
    expect(encoded).toEqual([1]);
    expect(transmitted).toEqual([]);
    held.resolve(1);
    await settle();
    expect(encoded).toEqual([1, 5]);
    expect(transmitted).toEqual([5]);
  });

  it('accepts only the existing guarded temporary media shape', () => {
    const ok = 'comfy-scratch/api/media/view?filename=synthetic.png&type=temp';
    expect(guardedSketchMediaRef(ok)).toBe(ok);
    for (const bad of [
      'https://outside.invalid/' + ok, '/' + ok, ok + '#x', ok + '&token=never',
      ok + '&type=temp', ok + '&filename=shadow.png', ok.replace('synthetic','..%2Ffile'),
      ok.replace('synthetic','hi%00'), ok.replace('temp','output'), ok + '&subfolder=..',
    ]) expect(guardedSketchMediaRef(bad)).toBeNull();
  });

  it('renders only the acknowledged authoritative generation for the latest desired sequence', () => {
    const stage = new SketchPresentationGate<string>();
    const a = { sessionId:'s', sequence:1, generation:14 };
    const b = { sessionId:'s', sequence:2, generation:15 };
    stage.seek(a);
    expect(stage.acceptPreview({ tag:a, value:'early' })).toBeNull();
    expect(stage.acknowledge(a)?.value).toBe('early');
    stage.seek(b);
    expect(stage.acceptPreview({ tag:a, value:'stale' })).toBeNull();
    expect(stage.acceptPreview({ tag:{...b, generation:99}, value:'wrong-result' })).toBeNull();
    expect(stage.acknowledge(b)).toBeNull();
    expect(stage.acceptPreview({ tag:b, value:'correct' })?.value).toBe('correct');
    expect(stage.acceptPreview({ tag:{...b, sessionId:'other'}, value:'another session' })).toBeNull();
    stage.seek(null);
    expect(stage.acceptPreview({ tag:b, value:'closed' })).toBeNull();
  });
});

/** Real Chromium through a dynamic localhost socket in a disposable test-only profile. */
const chrome = ['/usr/bin/google-chrome','/usr/bin/chromium','/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(path => existsSync(path));
type PipeResult = Record<string, unknown>;
const browserDelay = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

async function chromeSocket(dir: string) {
  const profile = join(dir, 'profile');
  const child = spawn(chrome!, ['--headless','--disable-background-networking','--disable-component-update',
    '--disable-sync','--disable-dev-shm-usage','--no-first-run','--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0','--window-size=1440,1100','--user-data-dir='+profile,'about:blank'], {
    stdio: 'ignore',
  });
  let exited = false;
  const ended = new Promise<void>(done => {
    const finish = () => { exited = true; done(); };
    child.once('exit', finish);
    child.once('error', finish);
  });
  async function terminate(): Promise<void> {
    if (exited || !child.pid) return;
    child.kill();
    const fallback = setTimeout(() => child.kill('SIGKILL'), 1500);
    try { await ended; } finally { clearTimeout(fallback); }
  }
  try {
    let endpoint: string | undefined;
    const readyBy = Date.now() + 20_000;
    // Chrome publishes its own randomized private endpoint only once DevTools is listening.
    while (Date.now() < readyBy && !exited) {
      try {
        const [port, pathname] = readFileSync(join(profile,'DevToolsActivePort'),'utf8').trim().split(/\r?\n/);
        if (port && /^\d{1,5}$/.test(port) && Number(port)>=1024 && Number(port)<=65535 &&
            pathname && /^\/devtools\/browser\/[0-9a-f-]+$/i.test(pathname)) {
          endpoint = 'ws://127.0.0.1:'+port+pathname;
          break;
        }
      } catch { /* Profile is not ready. No request until Chrome publishes the endpoint. */ }
      await browserDelay(75);
    }
    if (!endpoint) throw new Error('Chromium did not publish its local inspection endpoint');
    const socket = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chromium local socket did not open')), 8_000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once:true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Chromium local socket failed')); }, { once:true });
    });
    let next = 0;
    const pending = new Map<number, { resolve:(v:PipeResult)=>void; reject:(e:Error)=>void }>();
    const fail = () => {
      for (const waiter of pending.values()) waiter.reject(new Error('Chromium inspection socket closed'));
      pending.clear();
    };
    socket.addEventListener('close', fail);
    socket.addEventListener('error', fail);
    socket.addEventListener('message', event => {
      if (typeof event.data !== 'string') return;
      let parsed: { id?:number; error?:{code?:number}; result?:PipeResult };
      try { parsed = JSON.parse(event.data) as typeof parsed; } catch { return; }
      if (parsed.id === undefined) return;
      const waiter = pending.get(parsed.id);
      pending.delete(parsed.id);
      if (!waiter) return;
      if (parsed.error) waiter.reject(new Error('Chromium protocol error '+parsed.error.code));
      else waiter.resolve(parsed.result ?? {});
    });
    function send(method:string,params:Record<string,unknown>={},sessionId?:unknown):Promise<PipeResult> {
      const id = ++next;
      return new Promise<PipeResult>((resolve,reject)=>{
        if (socket.readyState !== WebSocket.OPEN) return reject(new Error('Chromium inspection socket not open'));
        const timer=setTimeout(()=>{
          pending.delete(id);reject(new Error('Chromium did not respond to '+method));
        },12_000);
        pending.set(id,{resolve:v=>{clearTimeout(timer);resolve(v);},reject:e=>{clearTimeout(timer);reject(e);}});
        socket.send(JSON.stringify({id,method,params,sessionId}));
      });
    }
    async function close(): Promise<void> {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!exited && socket.readyState === WebSocket.OPEN) {
          // Let Chrome drain and stop its profile-writing workers before removing the profile.
          socket.send(JSON.stringify({ id: ++next, method: 'Browser.close' }));
          await Promise.race([ended, new Promise<void>(done => { deadline = setTimeout(done, 4000); })]);
        }
      } finally {
        if (deadline) clearTimeout(deadline);
        socket.close();
        await terminate();
      }
    }
    return { send, close };
  } catch (e) {
    await terminate();
    throw e;
  }
}

const fixture = String.raw`import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { apply } from './src/client/index.tsx';
import { getSharedStudioStore, resetSharedStudioStoreForTest } from './src/client/store/studio-store.ts';
import { compileWorkspaceAst, inspectAndSanitizeWildWorkflow } from './src/compiler/index.ts';
import { buildPresetWorkspaceAst } from './src/shared/index.ts';

const host=document.getElementById('host'), status=document.getElementById('status');
const when='2026-01-01T00:00:00Z', metrics=[];
let step='startup';
const tick=()=>new Promise(done=>setTimeout(done,20));
function check(ok,label){if(!ok)throw Error(step+': '+label);}
function note(label){step=label;status.textContent='RUN '+label;}
async function until(predicate,label){
  for(let i=0;i<190;i++){if(predicate())return;await tick();}
  check(false,label);
}
function must(selector){const node=host.querySelector(selector);check(node,'missing '+selector);return node;}
async function click(selector){
  const node=must(selector);check(!node.disabled,'disabled '+selector);
  flushSync(()=>node.click());await tick();
}
function visible(node){
  const a=host.getBoundingClientRect(), b=node.getBoundingClientRect(), hit=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2);
  return b.width>0&&b.height>0&&b.left>=a.left-.5&&b.right<=a.right+.5&&b.top>=a.top-.5&&b.bottom<=a.bottom+.5&&node.contains(hit);
}
function contrast(node){
  check(visible(node),'obstructed control');
  const luminance=color=>{
    const rgb=color.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
    check(rgb,'expected opaque control color');
    const [r,g,b]=rgb.slice(1).map(n=>Number(n)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
    return .2126*r+.7152*g+.0722*b;
  };
  const style=getComputedStyle(node),a=luminance(style.color),b=luminance(style.backgroundColor);
  const ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
  check(ratio>=4.5,'contrast <4.5');return ratio.toFixed(2);
}
const positions={A:[54,61],B:[153,134],Z:[365,250],between:[441,280]};
const pen='[data-sketch-canvas]', live='[data-sketch-live]', preview='[data-sketch-preview-image]', openButton='[data-action="open-run-menu"]';
function alpha(label){return must(pen).getContext('2d').getImageData(...positions[label],1,1).data[3];}
function stroke(label){
  const el=must(pen), [x,y]=positions[label], rect=el.getBoundingClientRect();
  flushSync(()=>{
    const event=(kind,end)=>new PointerEvent(kind,{pointerId:37,pointerType:'mouse',isPrimary:true,
      bubbles:true,cancelable:true,button:0,buttons:end?0:1,
      clientX:rect.x+(x+(end?3:0))*rect.width/512,clientY:rect.y+y*rect.height/384});
    el.dispatchEvent(event('pointerdown',false));el.dispatchEvent(event('pointerup',true));
  });
  check(alpha(label)>200,'stroke did not change actual canvas pixels');
}
function key(key,code,ctrlKey=false){
  flushSync(()=>must(pen).dispatchEvent(new KeyboardEvent('keydown',{key,code,ctrlKey,bubbles:true,cancelable:true})));
}
async function pixels(body){
  check(typeof body.pngBase64==='string'&&!body.pngBase64.includes(':')&&body.pngBase64.length<1750000,'unbounded/non-raw PNG');
  const bytes=Uint8Array.from(atob(body.pngBase64),c=>c.charCodeAt(0));
  const view=new DataView(bytes.buffer);
  check(view.getUint32(16)===512&&view.getUint32(20)===384,'different PNG dimensions');
  const img=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
  const canvas=document.createElement('canvas');canvas.width=512;canvas.height=384;
  const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0);img.close();
  return Object.fromEntries(Object.entries(positions).map(([label,at])=>[label,ctx.getImageData(...at,1,1).data[0]<80]));
}
function source(opaque){
  const graph={
    model:{class_type:'CheckpointLoaderSimple',inputs:{ckpt_name:'Illustrious-example.safetensors'}},
    positive:{class_type:'CLIPTextEncode',inputs:{clip:['model',1],text:'watercolor study'}},
    negative:{class_type:'CLIPTextEncode',inputs:{clip:['model',1],text:'blurry'}},
    latent:{class_type:'EmptyLatentImage',inputs:{width:768,height:1024,batch_size:1}},
    sampler:{class_type:'KSampler',inputs:{model:['model',0],positive:['positive',0],negative:['negative',0],
      latent_image:['latent',0],seed:10,steps:20,cfg:5.5,sampler_name:'euler',scheduler:'normal',denoise:1}},
    decode:{class_type:'VAEDecode',inputs:{samples:['sampler',0],vae:['model',2]}},
    output:{class_type:'SaveImage',inputs:{images:[opaque?'tone':'decode',0]}},
  };
  if(opaque)graph.tone={class_type:'ExampleToneControl',inputs:{source:['decode',0],strength:.25}};
  return JSON.stringify(graph);
}
async function run(){
  // Actual DSH registration, React, store, compiler and CSS; only Host I/O and media are synthetic.
  window.fetch=async()=>{throw Error('network disabled');};
  const slots=new Map(), dispose=[];
  apply({
    effect:fn=>{const off=fn();if(typeof off==='function')dispose.push(off);},
    locale:{register(){},bind:()=>key=>key},sidebarRightTabs:{register(){}},
    slots:{inject:(_,fn)=>fn(),register:({name},component)=>{slots.set(name,component);}},inject(){},
  });
  const store=getSharedStudioStore();
  const log={config:[],offers:[],doctor:[],put:[],normal:[],resolved:[],held:[]};
  let workspace=buildPresetWorkspaceAst('break_dimension_cinema_lighting',{gateMode:'review_first'}),
    rev=7, id=0, gen=100, eventId=0, owner=null, push=null, hold=false;
  const emit=(type,payload)=>{
    const e={type,payload,seq:++eventId,timestamp:when};
    if(push)push(e);else store.applyServerEnvelope(e);
  };
  const state=(session,phase='idle',tag=null)=>({sessionId:session.id,mode:session.mode,
    tag,pending:null,active:null,pendingCount:0,phase});
  const sendState=s=>flushSync(()=>emit('sketch_state',{state:s}));
  const finish=(e,offset=0)=>sendState({...state(e.owner,'succeeded',{...e.tag,generation:e.tag.generation+offset}),
    resultRef:'comfy-scratch/api/media/view?type=temp&filename='+e.tag.sessionId+'-'+e.tag.sequence+'.png'});
  const asset=document.createElement('canvas');asset.width=4;asset.height=4;
  const assetCtx=asset.getContext('2d');assetCtx.fillStyle='#204080';assetCtx.fillRect(0,0,4,4);
  const assetUrl=asset.toDataURL('image/png');
  const resolveNative=store.resolveAssetUrl.bind(store);
  store.resolveAssetUrl=raw=>{
    if(typeof raw!=='string'||!raw.includes('/api/media/view?'))return resolveNative(raw);
    const url=new URL(raw,'https://fixture.invalid/');
    check(url.origin==='https://fixture.invalid'&&url.pathname==='/comfy-scratch/api/media/view'&&url.searchParams.get('type')==='temp',
      'did not use guarded media reference');
    log.resolved.push(url.searchParams.get('filename'));return assetUrl;
  };
  Object.assign(store,{transport:{
    fetchWorkspace:async()=>({workspace,workspaceRevision:rev}),
    putWorkspace:async(next,opts)=>{
      check(opts?.baseRevision===rev,'invalid revision in ordinary PUT');
      log.put.push(next.gateMode);workspace=next;return {ok:true,workspace,workspaceRevision:++rev};
    },
    openEventStream:(fn,health)=>{push=fn;health('connected');return()=>{push=null;};},
    configureLiveSketch:async request=>{
      log.config.push(request);check(request.action==='configure_live_sketch','wrong configure authority');
      if(request.op==='status')return {ok:true,state:owner?state(owner):null,available:true};
      if(request.op==='close'){
        if(owner?.id===request.sessionId){const closed=owner;owner=null;sendState(state(closed,'closed'));}
        return {ok:true,state:null};
      }
      check(!owner&&request.baseRevision===rev,'overlapping or stale configured session');
      check(request.mode==='live'?request.consent===true&&workspace.gateMode==='auto_run':!('consent' in request),
        'live consent missing or leaked into manual request');
      owner={mode:request.mode,id:'session-'+(++id),sequence:0};
      return {ok:true,state:state(owner)};
    },
    offerLiveSketchFrame:async body=>{
      check(body.action==='submit_sketch_frame'&&body.sessionId===owner?.id,'wrong frame session');
      check(Number.isSafeInteger(body.sequence)&&body.sequence>owner.sequence&&!('generation' in body),'wrong sequence authority');
      check(Number.isInteger(body.guidePct)&&body.guidePct>=0&&body.guidePct<=100,'invalid guidance');
      if(body.trigger==='manual')check(body.userApproved===true,'manual frame lacked fresh click');
      if(body.trigger==='edit')check(!('userApproved' in body)&&owner.mode==='live'&&workspace.gateMode==='auto_run',
        'edit minted manual approval');
      owner.sequence=body.sequence;
      const entry={body,owner,tag:{sessionId:owner.id,sequence:body.sequence,generation:++gen}};
      log.offers.push(entry);
      const ack={ok:true,tag:entry.tag,state:state(owner,'pending',entry.tag),readyAt:Date.now()};
      if(hold)return new Promise(resolve=>log.held.push({entry,release:()=>resolve(ack)}));
      finish(entry);
      return ack;
    },
    inspectWorkflow:async args=>{
      log.doctor.push(args);
      const report=inspectAndSanitizeWildWorkflow({kind:'json_text',jsonText:args.jsonText,filename:args.filename},
        {nowIso:when,includeDecompileReview:true});
      if(!args.applyToWorkspace)return {ok:true,appliedToWorkspace:false,report};
      check(!report.decompileReview.hasOpaqueOutputDependency,'opaque source reached Host apply');
      workspace={...report.sanitizedWorkspace,title:'Synthetic Host-confirmed graph',gateMode:'review_first'};
      return {ok:true,appliedToWorkspace:true,workspace,workspaceRevision:++rev,compiled:compileWorkspaceAst(workspace),report};
    },
    submitQueue:async request=>{log.normal.push(request);return {ok:true};},
  }});
  store.setLearningMode(false);
  emit('snapshot',{workspace,workspaceRevision:rev});
  const mounted=createRoot(host);
  async function openPad(){
    await click(openButton);await click('[data-action="open-live-sketch"]');
    check(document.activeElement===must(pen),'canvas focus not transferred');
  }
  async function closePad(){
    await click('[data-sketch-close]');
    check(!host.querySelector('[data-sketch-panel], [data-live-sketch-stage]'),'sketch not dismissed');
    check(document.activeElement===must(openButton),'focus not restored');
    check(must('.cs-stage-host .cs-stage-panel'),'original stage not restored');
  }
  async function doctor(){
    note('D17 mounted known and opaque');
    await click('[data-action="open-workflow-doctor"]');await click('[data-action="toggle-paste-workflow-json"]');
    const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;
    const old=store.getSnapshot().workspace, writes=log.put.length;
    async function paste(opaque){
      const json=source(opaque), el=must('.cs-wf-paste-textarea');
      set.call(el,json);flushSync(()=>el.dispatchEvent(new Event('input',{bubbles:true})));
      await click('[data-action="submit-pasted-workflow"]');
      await until(()=>log.doctor.some(x=>x.jsonText===json),'review source missing');return json;
    }
    await paste(true);
    const apply='[data-action="apply-sanitized-workflow"]';
    check(must(apply).disabled&&!log.doctor.some(x=>x.applyToWorkspace),'opaque output enabled or dispatched apply');
    const known=await paste(false);
    check(store.getSnapshot().workspace===old,'canvas changed on inspection');
    await click(apply);
    await until(()=>!host.querySelector('[data-drawer="workflow-doctor"]'),'authority result not adopted');
    const actions=log.doctor.filter(x=>x.applyToWorkspace);
    check(actions.length===1&&actions[0].jsonText===known,'applied from unmatched source');
    check(store.getSnapshot().workspace.title===workspace.title&&store.getSnapshot().workspace.gateMode==='review_first',
      'wrong Host workspace or gate');
    check(log.put.length===writes&&!log.normal.length,'workflow inspection or apply implicitly wrote or ran');
  }
  async function journey(){
    note('D18 one current manual frame');
    check(!host.querySelector(live)&&!log.config.length&&!log.offers.length,'review-only canvas opened a host session');
    stroke('A');
    await click('[data-sketch-submit]');
    await until(()=>host.querySelector(preview)&&log.offers.length===1,'approved manual preview missing');
    const manual=log.offers[0];
    const a=await pixels(manual.body);
    check(manual.body.userApproved===true&&manual.body.guidePct===55&&a.A&&!a.B&&!a.Z,'manual approval or pixels changed');
    const guide=must('[data-sketch-guide]');
    const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    set.call(guide,'73');flushSync(()=>guide.dispatchEvent(new Event('input',{bubbles:true})));
    await click('[data-gate-mode="auto_run"]');
    await until(()=>log.put.at(-1)==='auto_run'&&store.getSnapshot().hostWorkspaceRevision===rev,'auto_run not synchronized');
    await tick();
    await click(live);await until(()=>must(live).getAttribute('aria-pressed')==='true','consent not installed');
    check(log.offers.length===1,'turning on Live submitted an old drawing');
    hold=true;
    note('D18 held B and only newest Z');
    stroke('B');await until(()=>log.held.length===1,'held B request missing');
    const b=log.held[0], bPixels=await pixels(b.entry.body);
    check(bPixels.A&&bPixels.B&&!bPixels.Z&&b.entry.body.guidePct===73,'B used different input pixels or guide');
    for(let i=0;i<12;i++)stroke('between');
    stroke('Z');check(log.offers.length===2,'busy browser started extra frame requests');
    finish(b.entry);b.release();
    await until(()=>log.held.length===2,'latest pending Z did not post');
    const z=log.held[1], zPixels=await pixels(z.entry.body);
    check(z.entry.tag.sequence>b.entry.tag.sequence+1&&zPixels.A&&zPixels.B&&zPixels.Z&&zPixels.between,
      'pending frames were queued or Z carried stale pixels');
    finish(z.entry,1);finish(z.entry);
    check(!host.querySelector(preview),'unacknowledged/stale image displayed');
    z.release();
    await until(()=>Number(host.querySelector(preview)?.dataset.sketchGeneration)===z.entry.tag.generation,'latest acknowledged generation not shown');
    check(log.resolved.length===2,'stale media unexpectedly resolved');
    await until(()=>must(preview).naturalWidth===4,'synthetic preview image did not load');

    note('D18 held reply across close and reopen');
    stroke('B');await until(()=>log.held.length===3,'second held B request missing');
    const prior=log.held[2];
    await closePad();check(!owner,'Host close not called');
    await openPad();await click(live);await until(()=>must(live).getAttribute('aria-pressed')==='true','no fresh live owner');
    check(owner.id!==prior.entry.owner.id,'reused old session ID');
    stroke('Z');await tick();
    check(log.held.length===3,'browser forked a second active frame during reopen');
    finish(prior.entry);prior.release();
    await until(()=>log.held.length===4,'reopened view did not send newest frame');
    const newest=log.held[3], newPixels=await pixels(newest.entry.body);
    check(newPixels.Z&&!newPixels.A&&!newPixels.B&&!newPixels.between,'reopened view leaked previous draft');
    check(!host.querySelector(preview),'late old frame painted on reopened stage');
    newest.release();finish(newest.entry);
    await until(()=>host.querySelector(preview)&&log.resolved.length===3,'new owner preview not shown');
    check(log.resolved.at(-1).startsWith(owner.id+'-'),'wrong session resolved');
    hold=false;
    await click('[data-sketch-submit]');
    await until(()=>log.resolved.length===4,'explicit Live refresh missing');
    const confirmed=log.offers.at(-1).body;
    check(confirmed.trigger==='manual'&&confirmed.userApproved===true&&confirmed.sessionId===owner.id,
      'explicit Refresh while Live failed to carry its own approval');
    await closePad();await click('[data-action="run-generate"]');
    check(log.normal.length===1&&log.normal[0].targetQueue==='normal','ordinary generate no longer works');
  }
  for(const width of [460,1200]){
    host.style.width=width+'px';
    const Slot=slots.get(width===460?'sidebar.right.pane.tab':'main');
    flushSync(()=>mounted.render(<Slot/>));
    for(const dark of [false,true]){
      note(width+'x840 '+(dark?'dark':'light'));
      document.body.toggleAttribute('data-ds-dark-theme',dark);
      await openPad();
      const root=must('.cs-studio-root');
      check(root.clientWidth===width&&root.clientHeight===840&&root.scrollWidth<=root.clientWidth,'overflow');
      check(visible(must(pen)),'canvas obstructed');
      if((width===460&&!dark)||(width===1200&&dark)){
        status.textContent='SHOT '+width;
        await until(()=>window.__g5Screenshot===width,'Chromium screenshot receipt missing');
      }
      metrics.push(width+(dark?'D':'L')+':'+[contrast(must('[data-live-sketch-stage] [role="status"]')),
        contrast(must('[data-sketch-tool="pen"]')),contrast(must('[data-sketch-close]'))].join('/'));
      const version=store.getSnapshot().localWorkspaceVersion;
      key('ArrowRight','ArrowRight');key(' ','Space');
      check(!must('[data-sketch-undo]').disabled,'keyboard paint failed');
      key('z','KeyZ',true);check(must('[data-sketch-undo]').disabled,'focus-scoped undo failed');
      stroke('A');await click('[data-sketch-undo]');check(alpha('A')===0,'pointer undo did not restore pixel');
      key('Enter','Enter',true);
      check(store.getSnapshot().localWorkspaceVersion===version&&!log.normal.length&&!log.offers.length,'local keys executed global action');
      await closePad();
      if(width===1200&&dark){await doctor();await openPad();await journey();}
    }
  }
  flushSync(()=>mounted.unmount());
  resetSharedStudioStoreForTest();
  for(const cleanup of dispose.reverse())cleanup();
  status.textContent='PASS '+metrics.join(',')+'; D18 manual/latest/reopened; D17 known/opaque';
}
void run().catch(error=>{status.textContent='FAIL '+String(error?.message??error);});
`;

it.skipIf(!chrome)('mounts D18 and D17 in real Chromium without a network or GPU backend', async () => {
  const output = buildSync({ stdin: { contents: fixture, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' } }).outputFiles[0]!.text;
  const dir = mkdtempSync(join(tmpdir(),'comfy-sketch-ui-'));
  let browser: Awaited<ReturnType<typeof chromeSocket>> | undefined;
  try {
    const page=join(dir,'index.html');
    writeFileSync(page, '<!doctype html><meta charset="utf-8">'+
      '<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; img-src data:">'+
      '<body style="margin:0"><div id="host" style="height:840px"></div><pre id="status">before fixture</pre>'+
      '<script>'+output.replace(/<\/script/gi,'<\\/script')+'</script>');
    browser = await chromeSocket(dir);
    const { targetId } = await browser.send('Target.createTarget', {url:'about:blank'});
    const { sessionId } = await browser.send('Target.attachToTarget',{targetId,flatten:true});
    await browser.send('Page.navigate',{url:pathToFileURL(page).href},sessionId);
    let outcome='';
    const shots = new Set<number>();
    for (let attempts=0; attempts<720; attempts++) {
      const response = await browser.send('Runtime.evaluate',{
        expression:"document.getElementById('status')?.textContent",returnByValue:true,
      },sessionId);
      const result = response.result as { value?: unknown } | undefined;
      if (typeof result?.value === 'string') outcome=result.value;
      const shot=/^SHOT (460|1200)$/.exec(outcome);
      if (shot) {
        const width = Number(shot[1]);
        if (!shots.has(width)) {
          const screenshot = await browser.send('Page.captureScreenshot',{
            format:'png',captureBeyondViewport:false,clip:{x:0,y:0,width,height:840,scale:1},
          },sessionId);
          const frame=Buffer.from(String(screenshot.data ?? ''),'base64');
          expect(frame.subarray(1,4).toString()).toBe('PNG');
          expect([frame.readUInt32BE(16),frame.readUInt32BE(20)]).toEqual([width,840]);
          expect(frame.byteLength).toBeGreaterThan(12_000);
          shots.add(width);
          await browser.send('Runtime.evaluate',{expression:'window.__g5Screenshot='+width},sessionId);
        }
      }
      if (/^(PASS |FAIL )/.test(outcome)) break;
      await new Promise(done=>setTimeout(done,50));
    }
    console.info('rendered D18/D17 geometry, contrast, screenshots and interaction:',outcome);
    expect(outcome).toMatch(/^PASS /);
    expect([...shots]).toEqual([460,1200]);
  } finally {
    try { await browser?.close(); }
    finally { await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:175}); }
  }
}, 85_000);

const animaticExportFixture = String.raw`import React, { useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { createHostTransport, StudioStore } from './src/client/store/studio-store.ts';
import { DEFAULT_DSH_CLIENT_BRIDGE } from './src/client/runtime-bridge.ts';
import { StorySheetWorkshopModal } from './src/client/workshop/StorySheetWorkshopModal.tsx';
import { buildPresetWorkspaceAst } from './src/shared/catalog.ts';
import { exportAnimaticText } from './src/shared/animatic-manifest.ts';

const host=document.getElementById('host'), status=document.getElementById('status');
const when='2026-01-01T00:00:00Z';
const check=(ok,message)=>{if(!ok)throw Error(message);};
const tick=()=>new Promise(resolve=>setTimeout(resolve,20));
async function waitFor(predicate,label){for(let i=0;i<220;i++){if(predicate())return;await tick();}check(false,label);}
const selectNode=selector=>{const v=host.querySelector(selector);check(v,'missing '+selector);return v;};
const click=node=>{check(!node.disabled,'disabled '+node.textContent);flushSync(()=>node.click());};
const makeWorkspace=id=>({...buildPresetWorkspaceAst('break_dimension_cinema_lighting',{gateMode:'review_first'}),workspaceId:id});
const workspace=makeWorkspace('animatic-workspace-a'), second=makeWorkspace('animatic-workspace-b');
const tab=(tabId,ws,entry)=>({
  tabId,workspace:ws,shotCode:tabId,titleZh:'镜头 '+tabId,notesZh:'',
  status:entry?'succeeded':'draft',lastJobId:entry?'job-'+tabId:null,lastGalleryEntryId:entry,
  latestOutputUrl:null,updatedAt:when,
});
const storyboard={activeTabId:'shot-a',tabs:[
  tab('shot-a',workspace,'frame-a'),tab('shot-b',second,'frame-b'),tab('shot-incomplete',workspace,null),
]};
const source={projectId:workspace.workspaceId,shots:storyboard.tabs.slice(0,2).map(t=>({
  tabId:t.tabId,frameId:t.lastGalleryEntryId,shotCode:t.shotCode,titleZh:t.titleZh,tier:'safe_720p',
}))};
const grid={
  schema:'MuseWish/beat-grid/1',bpm:120,time_sig:'6/8',duration_ms:3000,
  section_cuts:[{start_ms:0,end_ms:1500,id:'A'},{start_ms:1500,end_ms:3000,id:'B'}],
  impact_peaks_ms:[250,1500],words:[{text:'星',reading:'ほし',start_ms:250,end_ms:750}],
};
const requests=[],downloads=[],blobs=new Map();
window.fetch=(url,init)=>{
  check(url==='comfy-scratch/api/storyboard/export-animatic','unexpected API '+String(url));
  check(init.method==='POST'&&init.headers['content-type']==='application/json'&&
    init.headers['x-comfy-scratch-client']==='1'&&init.redirect==='error','wrong transport fence');
  const request=JSON.parse(init.body);
  check(request.workspaceId===workspace.workspaceId&&request.workspaceRevision===7,'wrong authority anchor');
  check(JSON.stringify(request.tabIds)==='["shot-a","shot-b"]','selected order or unfinished shot leaked');
  check(!('targetProjectDir' in request)&&!('audioPath' in request),'unsafe transport field');
  return new Promise(resolve=>requests.push({request,signal:init.signal,resolve}));
};
const oldBlob=URL.createObjectURL.bind(URL);
URL.createObjectURL=blob=>{const url=oldBlob(blob);blobs.set(url,blob);return url;};
const oldClick=HTMLAnchorElement.prototype.click;
HTMLAnchorElement.prototype.click=function(){
  const blob=blobs.get(this.href);
  if(!blob)return oldClick.call(this);
  downloads.push({name:this.download,blob});
};
const transport=createHostTransport(DEFAULT_DSH_CLIENT_BRIDGE);
const store=new StudioStore();
Object.assign(store,{transport});
store.applyServerEnvelope({type:'snapshot',payload:{workspace,workspaceRevision:7,storyboard},seq:1,timestamp:when});
function Harness(){
  const [open,setOpen]=useState(true);
  const snapshot=useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
  return open?<StorySheetWorkshopModal store={store} snapshot={snapshot} close={()=>setOpen(false)}/>:<p>closed</p>;
}
const mounted=createRoot(host);
const byText=(selector,text)=>{
  const node=Array.from(host.querySelectorAll(selector)).find(el=>el.textContent.trim()===text);
  check(node,'missing '+text);return node;
};
const byFile=name=>selectNode('[data-animatic-file="'+name+'"]');
async function exactUtf8(blob, text){
  // Blob.text() discards a UTF-8 BOM. Compare the actual CSV/download bytes, including the BOM.
  const actual=new Uint8Array(await blob.arrayBuffer()), expected=new TextEncoder().encode(text);
  return actual.length===expected.length&&actual.every((byte,index)=>byte===expected[index]);
}
function okResponse(index, extra=false){
  const {request,resolve}=requests[index];
  const {workspaceId:_id,workspaceRevision:_rev,...timing}=request;
  const files=exportAnimaticText(source,{projectId:source.projectId,...timing});
  if(extra)resolve(new Response(JSON.stringify({ok:true,files:{...files,'other.txt':'not authorized'}}),
    {status:200,headers:{'content-type':'application/json'}}));
  else resolve(new Response(JSON.stringify({ok:true,files}),{status:200,headers:{'content-type':'application/json'}}));
  return files;
}
async function run(){
  flushSync(()=>mounted.render(<Harness/>));
  click(byText('nav button','BPM 卡点'));
  const firstButton=byFile('animatic.json');
  check(firstButton.disabled,'unfinished shot was omitted silently');
  const unfinished=Array.from(host.querySelectorAll('details label')).find(label=>label.textContent.includes('shot-incomplete'));
  check(unfinished,'missing unfinished shot selection');
  click(unfinished.querySelector('input'));
  check(!firstButton.disabled,'owned completed selection still disabled');
  click(firstButton);
  await waitFor(()=>requests.length===1,'missing explicit request');
  check(requests[0].request.bpm===120&&requests[0].request.timeSignature==='4/4'&&
    !('beatGridJson' in requests[0].request),'manual clock not isolated');
  check(firstButton.matches(':disabled'),'pending does not disable');
  firstButton.click();
  await tick();
  check(requests.length===1&&downloads.length===0,'pending duplicate or download');
  requests[0].resolve(new Response('synthetic deny',{status:409}));
  await waitFor(()=>!firstButton.matches(':disabled'),'denial did not settle');
  check(downloads.length===0&&selectNode('output').textContent.includes('重新选择'),'denial downloaded or gave no action');

  const input=selectNode('input[accept=".wav,.mp3,.json"]');
  const transfer=new DataTransfer();
  transfer.items.add(new File([JSON.stringify(grid)],'synthetic-grid.json',{type:'application/json'}));
  input.files=transfer.files;
  flushSync(()=>input.dispatchEvent(new Event('change',{bubbles:true})));
  await waitFor(()=>selectNode('output').textContent.includes('synthetic-grid.json'),'file fixture not read');
  click(firstButton);
  await waitFor(()=>requests.length===2,'missing grid-clock request');
  check(!!requests[1].request.beatGridJson&&!('bpm' in requests[1].request)&&!('timeSignature' in requests[1].request),
    'grid and manual clock conflated');
  okResponse(1,true);
  await waitFor(()=>!firstButton.matches(':disabled'),'wrong envelope did not settle');
  check(downloads.length===0,'unexpected filename accepted');

  click(firstButton);
  await waitFor(()=>requests.length===3,'missing retry');
  const expected=okResponse(2);
  await waitFor(()=>downloads.length===1,'expected a single manifest download');
  check(downloads[0].name==='animatic.json'&&downloads[0].blob.type==='application/json;charset=utf-8'&&
    await exactUtf8(downloads[0].blob,expected['animatic.json']),'manifest Blob mismatch');
  check(JSON.parse(expected['animatic.json']).clock.beatUnitMs===250,'fixture lost MuseWish 6/8');
  click(byText('summary','其他文本格式'));
  for(const filename of ['timeline.json','timeline.srt','timeline.csv']){
    const previous=downloads.length;
    click(byFile(filename));
    await waitFor(()=>requests.length===previous+3,'missing scoped single-file request');
    okResponse(previous+2);
    await waitFor(()=>downloads.length===previous+1,'missing or duplicate text download');
    const item=downloads.at(-1);
    check(item.name===filename&&await exactUtf8(item.blob,expected[filename]),'wrong single-file bytes: '+filename);
  }
  click(firstButton);
  await waitFor(()=>requests.length===7,'missing cancellation request');
  click(byText('header button','关闭'));
  await waitFor(()=>requests[6].signal.aborted&&!host.querySelector('dialog'),'modal did not abort');
  okResponse(6); // Deliberately late despite abort; ensure no stale Blob.
  await tick();await tick();
  check(downloads.length===4,'late reply downloaded after close');
  mounted.unmount();store.dispose();URL.createObjectURL=oldBlob;HTMLAnchorElement.prototype.click=oldClick;
  status.textContent='PASS D19 browser: pending, denial, fixed UTF-8 Blobs and cancel';
}
void run().catch(error=>{status.textContent='FAIL '+String(error?.message??error);});
`;

it.skipIf(!chrome)('mounts D19 Animatic workshop and records only explicit bounded text downloads in real Chromium', async () => {
  const code = buildSync({ stdin: { contents: animaticExportFixture, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' } }).outputFiles[0]!.text;
  const dir = mkdtempSync(join(tmpdir(), 'comfy-animatic-ui-'));
  let browser: Awaited<ReturnType<typeof chromeSocket>> | undefined;
  try {
    const page = join(dir, 'index.html');
    writeFileSync(page, '<!doctype html><meta charset="utf-8">'+
      '<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; img-src data:">'+
      '<body><div id="host"></div><pre id="status">before D19 fixture</pre>'+
      '<script>'+code.replace(/<\/script/gi,'<\\/script')+'</script>');
    browser = await chromeSocket(dir);
    const { targetId } = await browser.send('Target.createTarget', { url:'about:blank' });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId,flatten:true });
    await browser.send('Page.navigate', { url:pathToFileURL(page).href }, sessionId);
    let outcome='';
    for(let attempts=0;attempts<350;attempts++){
      const data=await browser.send('Runtime.evaluate',{expression:"document.getElementById('status')?.textContent",returnByValue:true},sessionId);
      const value=(data.result as {value?:unknown}|undefined)?.value;
      if(typeof value==='string')outcome=value;
      if(/^(PASS |FAIL )/.test(outcome))break;
      await browserDelay(50);
    }
    console.info(outcome);
    expect(outcome).toBe('PASS D19 browser: pending, denial, fixed UTF-8 Blobs and cancel');
  } finally {
    try { await browser?.close(); }
    finally { await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:175}); }
  }
}, 40_000);

const animaticCanvasFixture=String.raw`import { recordAnimaticCanvasWebM } from './src/client/workshop/animatic-canvas-recording.ts';

const status=document.getElementById('status');
const canvas=document.createElement('canvas');
canvas.width=96;canvas.height=64;document.getElementById('host').append(canvas);
const ctx=canvas.getContext('2d');
const check=(ok,label)=>{if(!ok)throw Error(label);};
const shapes=['#f46b43','#7388ef','#30a37a','#ffc570','#7652bc','#ed5d89'];
const draws=[];
function paint(frame){
  draws.push(frame);
  ctx.fillStyle=shapes[frame%shapes.length];ctx.fillRect(0,0,96,64);
  ctx.fillStyle='#292838';ctx.fillRect(6+frame*7,8+frame,18,17);
}
ctx.fillStyle='#0d121a';ctx.fillRect(0,0,96,64);

const nativeCapture=canvas.captureStream.bind(canvas);
const streams=[];
canvas.captureStream=fps=>{
  check(fps===0,'capture requested automatic frames');
  const stream=nativeCapture(fps);
  streams.push({stream,tracks:stream.getTracks()});
  check(stream.getAudioTracks().length===0&&stream.getVideoTracks().length===1,'native capture had non-video tracks');
  return stream;
};
async function rejects(action,name,label){
  let failure;
  try{await action();}catch(e){failure=e;}
  check(failure?.name===name,label+': '+String(failure?.name));
}

// Test-only bounded header walk, not a decoder or a production parser.
function vint(bytes,offset,limit,keepMarker=false){
  check(offset<limit,'truncated EBML vint');
  const first=bytes[offset];
  let width=1,mask=128;
  while(width<=8&&!(first&mask)){mask>>=1;width++;}
  check(width<=8&&offset+width<=limit&&(!keepMarker||width<=4),'invalid EBML vint');
  let value=BigInt(keepMarker?first:first&(mask-1));
  for(let i=1;i<width;i++)value=(value<<8n)+BigInt(bytes[offset+i]);
  const unknown=!keepMarker&&value===(1n<<BigInt(7*width))-1n;
  return {width,value,unknown};
}
function elements(bytes,start,end){
  const result=[];
  while(start<end){
    check(result.length<1024,'too many EBML elements for a short clip');
    const id=vint(bytes,start,end,true);
    const sizeAt=start+id.width, size=vint(bytes,sizeAt,end);
    const payload=sizeAt+size.width, type=Number(id.value);
    if(size.unknown)check(type===0x18538067||type===0x1f43b675,'unexpected unknown EBML size');
    else check(size.value<=BigInt(end-payload),'EBML element exceeds file');
    const stop=size.unknown?end:payload+Number(size.value);
    result.push({type,start:payload,end:stop});
    start=stop;
  }
  return result;
}
const list=(bytes,e)=>{check(e,'missing EBML element');return elements(bytes,e.start,e.end);};
const find=(bytes,e,id)=>list(bytes,e).find(child=>child.type===id);
function number(bytes,e){
  check(e&&e.end-e.start>0&&e.end-e.start<=4,'missing or invalid EBML track number');
  let n=0;for(let a=e.start;a<e.end;a++)n=256*n+bytes[a];return n;
}
function text(bytes,e){check(e,'missing EBML text');return new TextDecoder().decode(bytes.subarray(e.start,e.end));}
async function verifyWebM(blob){
  check(blob.type==='video/webm'&&blob.size>32&&blob.size<=4*1024*1024,'invalid bounded video Blob');
  const bytes=new Uint8Array(await blob.arrayBuffer());
  check(bytes[0]===0x1a&&bytes[1]===0x45&&bytes[2]===0xdf&&bytes[3]===0xa3,'missing EBML signature');
  const root=elements(bytes,0,bytes.length);
  const header=root[0], segment=root.find(x=>x.type===0x18538067);
  check(header.type===0x1a45dfa3&&text(bytes,find(bytes,header,0x4282))==='webm','WebM DocType mismatch');
  const entries=list(bytes,find(bytes,segment,0x1654ae6b)).filter(e=>e.type===0xae);
  check(entries.length===1,'recorded WebM was not video-only');
  const video=entries[0];
  check(number(bytes,find(bytes,video,0x83))===1&&text(bytes,find(bytes,video,0x86))==='V_VP8','unexpected WebM track type or codec');
  const videoGeometry=find(bytes,video,0xe0);
  check(number(bytes,find(bytes,videoGeometry,0xb0))===96&&number(bytes,find(bytes,videoGeometry,0xba))===64,
    'recorded dimensions not equal to approved canvas');
  const track=BigInt(number(bytes,find(bytes,video,0xd7)));
  const blocks=list(bytes,segment).filter(e=>e.type===0x1f43b675).flatMap(cluster=>
    list(bytes,cluster).flatMap(item=>item.type===0xa3?[item]:item.type===0xa0?list(bytes,item).filter(e=>e.type===0xa1):[]));
  const validBlocks=blocks.filter(block=>{
    const blockTrack=vint(bytes,block.start,block.end);
    return blockTrack.value===track&&block.end>block.start+blockTrack.width+3;
  });
  check(validBlocks.length>=2,'expected at least two nonempty video blocks');
}
const opts={confirmed:true,frameCount:6,fps:12};
async function run(){
  check(typeof MediaRecorder==='function'&&MediaRecorder.isTypeSupported('video/webm;codecs=vp8'),'Chromium lacks native VP8 recording');
  await rejects(()=>recordAnimaticCanvasWebM(canvas,paint,{...opts,confirmed:false}),'Error','unconfirmed recording accepted');
  await rejects(()=>recordAnimaticCanvasWebM(canvas,paint,{...opts,frameCount:49}),'RangeError','out-of-bound frame count');
  const pre=new AbortController();pre.abort();
  await rejects(()=>recordAnimaticCanvasWebM(canvas,paint,{...opts,signal:pre.signal}),'AbortError','pre-canceled recording accepted');
  check(streams.length===0&&draws.length===0,'invalid request opened native stream');

  const pending=recordAnimaticCanvasWebM(canvas,paint,opts);
  await rejects(()=>recordAnimaticCanvasWebM(canvas,paint,opts),'Error','concurrent capture opened');
  const result=await pending;
  check(result.requestedFrames===6&&draws.join(',')==='0,1,2,3,4,5','unbounded or skipped draw requests');
  check(result.width===96&&result.height===64&&result.codec==='vp8','incorrect capture metadata');
  check(streams.length===1&&streams[0].tracks.every(track=>track.readyState==='ended'),'native track leaked after success');
  await verifyWebM(result.blob);

  const abort=new AbortController();
  await rejects(()=>recordAnimaticCanvasWebM(canvas,i=>{paint(i);if(i===1)abort.abort();},{...opts,signal:abort.signal}),
    'AbortError','running cancellation did not discard recording');
  const countAfterAbort=draws.length;
  await new Promise(r=>setTimeout(r,140));
  check(draws.length===countAfterAbort,'late drawing after cancel');
  check(streams.length===2&&streams[1].tracks.every(track=>track.readyState==='ended'),'native track leaked after cancel');

  await rejects(()=>recordAnimaticCanvasWebM(canvas,paint,{...opts,byteLimit:32}),'RangeError','oversize WebM returned bytes');
  check(streams.length===3&&streams[2].tracks.every(track=>track.readyState==='ended'),'native track leaked on byte limit');
  await rejects(()=>recordAnimaticCanvasWebM(canvas,i=>{paint(i);if(i===0)canvas.width=128;},opts),
    'Error','resized canvas returned partial clip');
  check(streams.length===4&&streams[3].tracks.every(track=>track.readyState==='ended'),'native track leaked after source change');
  status.textContent='PASS D19 video-only: VP8 WebM, one video track, EBML, cancel and cleanup';
}
void run().catch(error=>{status.textContent='FAIL '+String(error?.message??error);});
`;

it.skipIf(!chrome)('records a bounded synthetic canvas as actual video-only VP8 WebM in Chromium', async () => {
  const code=buildSync({stdin:{contents:animaticCanvasFixture,resolveDir:process.cwd(),loader:'ts'},
    bundle:true,write:false,format:'iife',platform:'browser',logLevel:'error'}).outputFiles[0]!.text;
  const dir=mkdtempSync(join(tmpdir(),'comfy-animatic-video-'));
  let browser: Awaited<ReturnType<typeof chromeSocket>>|undefined;
  try {
    const page=join(dir,'index.html');
    writeFileSync(page,'<!doctype html><meta charset="utf-8">'+
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'">'+
      '<body><div id="host"></div><pre id="status">before video fixture</pre>'+
      '<script>'+code.replace(/<\/script/gi,'<\\/script')+'</script>');
    browser=await chromeSocket(dir);
    const {targetId}=await browser.send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await browser.send('Target.attachToTarget',{targetId,flatten:true});
    await browser.send('Page.navigate',{url:pathToFileURL(page).href},sessionId);
    let outcome='';
    for(let attempts=0;attempts<280;attempts++){
      const result=await browser.send('Runtime.evaluate',{expression:"document.getElementById('status')?.textContent",returnByValue:true},sessionId);
      const value=(result.result as {value?:unknown}|undefined)?.value;
      if(typeof value==='string')outcome=value;
      if(/^(PASS |FAIL )/.test(outcome))break;
      await browserDelay(50);
    }
    console.info(outcome);
    expect(outcome).toBe('PASS D19 video-only: VP8 WebM, one video track, EBML, cancel and cleanup');
  } finally {
    try { await browser?.close(); }
    finally { await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:175}); }
  }
},40_000);

const epPlannerFixture=String.raw`import React, { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { StudioStore } from './src/client/store/studio-store.ts';
import { StorySheetWorkshopModal } from './src/client/workshop/StorySheetWorkshopModal.tsx';
import { buildPresetWorkspaceAst } from './src/shared/catalog.ts';
const host=document.getElementById('host'), status=document.getElementById('status');
function check(ok,label){if(!ok)throw Error(label);}
const pause=()=>new Promise(r=>setTimeout(r,20));
async function expectUntil(fn,label){for(let i=0;i<220;i++){if(fn())return;await pause();}check(false,label);}
function must(query){const node=host.querySelector(query);check(node,'missing '+query);return node;}
function click(el){check(el&&!el.disabled,'missing or disabled control');flushSync(()=>el.click());}
function nav(text){click(Array.from(host.querySelectorAll('nav button')).find(el=>el.textContent===text));}
function select(input,file){const dt=new DataTransfer();dt.items.add(file);input.files=dt.files;flushSync(()=>input.dispatchEvent(new Event('change',{bubbles:true})));}
const date='2026-01-01T00:00:00.000Z', workspace={...buildPresetWorkspaceAst('break_dimension_cinema_lighting',{gateMode:'review_first'}),workspaceId:'ep-workspace'};
const tab=number=>({tabId:'ep-view-'+number,workspace,shotCode:String(number),titleZh:'现有 '+number,notesZh:'',status:'draft',
  lastJobId:null,lastGalleryEntryId:null,latestOutputUrl:null,updatedAt:date});
const store=new StudioStore();
function snapshot(count,seq){store.applyServerEnvelope({type:'snapshot',seq,timestamp:date,payload:{workspace,workspaceRevision:7,
  storyboard:{activeTabId:'ep-view-0',tabs:Array.from({length:count},(_,i)=>tab(i))}}});}
function View(){const snap=useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);return <StorySheetWorkshopModal store={store} snapshot={snap} close={()=>{}}/>;}
const root=createRoot(host), original=File.prototype.arrayBuffer;
let falsify=0, release;
window.fetch=()=>{falsify++;throw Error('EP preview made a network request');};
store.manageStoryboard=async()=>{falsify++;throw Error('EP preview attempted state mutation');};
URL.createObjectURL=()=>{falsify++;throw Error('EP preview attempted media or export');};
Storage.prototype.setItem=function(){falsify++;throw Error('EP preview attempted persistence');};
File.prototype.arrayBuffer=function(){if(this.name==='late.cue')return new Promise(resolve=>{release=async()=>resolve(await original.call(this));});return original.call(this);};
const manifest={schema:'MuseWish/album/1',title:'合成 <img src=x>',sample_rate:44100,signature_sha256:'a'.repeat(64),
  tracks:[{title:'星',file:'first.wav',start_frame:0},{title:'岸',file:'second.wav',start_frame:66150}]};
const grid={schema:'MuseWish/beat-grid/1',bpm:120,time_sig:'6/8',duration_ms:1500,
  beats:Array.from({length:6},(_,i)=>({bar:1,beat:i+1,ms:i*250})),impact_peaks_ms:[250],
  section_cuts:[{id:'A',start_ms:0,end_ms:1500}],words:[{text:'星',reading:'ほし',start_ms:250,end_ms:750}]};
function cue(file){return ['\uFEFFTITLE "合成 CUE"','FILE "'+file+'" WAVE','TRACK 01 AUDIO','TITLE "星"','INDEX 01 00:00:00',
  'TRACK 02 AUDIO','TITLE "岸"','INDEX 01 00:01:37',''].join('\r\n');}
const readEP=(name,data)=>select(must('[data-ep-descriptor]'),new File([data],name));
const state=()=>must('[data-ep-planner]').dataset.epState;
const rows=()=>Array.from(host.querySelectorAll('[data-ep-row]'));
async function run(){
  snapshot(3,1);flushSync(()=>root.render(<View/>));
  nav('BPM 卡点');select(must('input[accept=".wav,.mp3,.json"]'),new File([JSON.stringify(grid)],'ep-grid.json'));
  await expectUntil(()=>must('output').textContent.includes('ep-grid.json'),'old grid input did not finish');
  nav('专辑套图预览');check(must('fieldset').hidden&&must('fieldset').disabled,'legacy export/selection controls stayed active');
  const before=JSON.stringify(store.getSnapshot().storyboard), w=JSON.stringify(store.getSnapshot().workspace);
  check(state()==='idle'&&rows().length===0,'without selection the pane was already populated');
  readEP('native.cue',cue('album_continuous.wav'));
  await expectUntil(()=>state()==='preview','native CUE did not plan');
  check(rows().map(x=>x.dataset.epRow).join(',')==='00,01,02'&&rows()[0].textContent.includes('1:1')&&
    rows()[2].textContent.includes('1.493'),'CUE roles, order, and 75 Hz index');
  readEP('late.cue',cue('album_continuous.wav'));await expectUntil(()=>!!release,'did not hold earlier read');
  readEP('negative.cue',cue('../private.wav'));
  await expectUntil(()=>state()==='rejected','target-like CUE was not blocked');await release();await pause();
  check(state()==='rejected'&&rows().length===0,'stale read replaced newer rejection');
  readEP('synthetic.album.json',JSON.stringify(manifest));
  await expectUntil(()=>state()==='preview','native album descriptor did not plan');
  check(rows()[0].textContent.includes('合成 <img src=x>')&&!must('[data-ep-planner]').querySelector('img')&&
    rows()[2].textContent.includes('1.500')&&must('[data-ep-proof]').textContent.includes('未验证'),'album offset or inert source claims lost');
  check(!host.querySelector('[data-ep-beat-evidence]'),'grid was attached implicitly');
  click(must('[data-ep-include-grid]'));const evidence=must('[data-ep-beat-evidence]');
  check(evidence.textContent.includes('6/8')&&evidence.textContent.includes('250 ms')&&evidence.textContent.includes('星 / ほし')&&
    rows()[2].textContent.includes('1.500'),'grid mutated words or album timing');
  check(before===JSON.stringify(store.getSnapshot().storyboard)&&w===JSON.stringify(store.getSnapshot().workspace),'preview mutated workspace or real tabs');
  flushSync(()=>snapshot(23,2));
  await expectUntil(()=>state()==='capacity','capacity did not follow the real storyboard snapshot');
  check(rows().length===0&&must('[data-ep-planner] [role=alert]').textContent.includes('目前仅余 1'),'capacity was partial or misleading');
  check(falsify===0,'network, state write, storage, media or export side effect');
  nav('BPM 卡点');check(!host.querySelector('[data-ep-planner]')&&!must('fieldset').hidden,'other pane did not return');
  nav('专辑套图预览');check(state()==='idle','closed preview retained the selected descriptor');
  root.unmount();store.dispose();File.prototype.arrayBuffer=original;
  status.textContent='PASS D20 EP: CUE, album, 6/8 evidence, stale and capacity, no side effects';
}
void run().catch(error=>{status.textContent='FAIL '+String(error?.message??error);});
`;

it.skipIf(!chrome)('mounts the D20 EP preview with no network or writes in actual Chromium',async()=>{
  const code=buildSync({stdin:{contents:epPlannerFixture,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,
    format:'iife',platform:'browser',logLevel:'error',define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0]!.text;
  const dir=mkdtempSync(join(tmpdir(),'comfy-ep-preview-'));
  let browser:Awaited<ReturnType<typeof chromeSocket>>|undefined;
  try {
    const page=join(dir,'index.html');
    writeFileSync(page,'<!doctype html><meta charset="utf-8">'+
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'">'+
      '<body><div id="host"></div><pre id="status">before D20 fixture</pre><script>'+code.replace(/<\/script/gi,'<\\/script')+'</script>');
    browser=await chromeSocket(dir);
    const {targetId}=await browser.send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await browser.send('Target.attachToTarget',{targetId,flatten:true});
    await browser.send('Emulation.setDeviceMetricsOverride',{width:460,height:840,deviceScaleFactor:1,mobile:false},sessionId);
    await browser.send('Page.navigate',{url:pathToFileURL(page).href},sessionId);
    let outcome='';
    for(let i=0;i<350;i++){
      const data=await browser.send('Runtime.evaluate',{expression:"document.getElementById('status')?.textContent",returnByValue:true},sessionId);
      const value=(data.result as {value?:unknown}|undefined)?.value;
      if(typeof value==='string')outcome=value;
      if(/^(PASS |FAIL )/.test(outcome))break;
      await browserDelay(50);
    }
    console.info(outcome);
    expect(outcome).toBe('PASS D20 EP: CUE, album, 6/8 evidence, stale and capacity, no side effects');
  } finally {
    try{await browser?.close();}finally{await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:175});}
  }
},40_000);

const animaticStageFixture = String.raw`import React, { useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { StudioStore } from './src/client/store/studio-store.ts';
import { StorySheetWorkshopModal } from './src/client/workshop/StorySheetWorkshopModal.tsx';
import { buildPresetWorkspaceAst } from './src/shared/catalog.ts';

const host=document.getElementById('host'), out=document.getElementById('result');
const assert=(condition,label)=>{if(!condition)throw Error(label);};
const pause=()=>new Promise(resolve=>setTimeout(resolve,20));
async function until(test,label){for(let n=0;n<250;n++){if(test())return;await pause();}throw Error(label);}
const pick=(el,selector)=>{const node=el?.querySelector(selector);assert(node,'missing '+selector);return node;};
const named=(el,text)=>{const node=Array.from(el?.querySelectorAll('button')??[]).find(button=>button.textContent.trim()===text);assert(node,'missing '+text);return node;};
const click=(button)=>{assert(!button.matches(':disabled'),'disabled '+button.textContent);flushSync(()=>button.click());};
const workspace=id=>({...buildPresetWorkspaceAst('break_dimension_cinema_lighting',{gateMode:'review_first'}),workspaceId:id});
const first=workspace('stage-workspace-a'), second=workspace('stage-workspace-b');
const now='2026-01-01T00:00:00Z';
const makeTab=(id,code,title,ws)=>({tabId:id,shotCode:code,titleZh:title,notesZh:'never draw notes',
  workspace:ws,status:'draft',lastJobId:null,lastGalleryEntryId:null,latestOutputUrl:null,updatedAt:now});
const tabs=[makeTab('stage-a','S01','第一镜',first),makeTab('stage-b','S02','第二镜',second)];
const store=new StudioStore();
const send=(ws,tab,revision)=>store.applyServerEnvelope({type:'snapshot',
  payload:{workspace:ws,workspaceRevision:revision,storyboard:{activeTabId:tab,tabs}},seq:revision,timestamp:now});
send(first,'stage-a',7);
const stage=()=>host.querySelector('[aria-label="Animatic 线框舞台"]');
const button=label=>named(stage(),label);
const mode=()=>stage()?.querySelector('[role=status]')?.textContent??'';
const tracks=[], paints=[], downloads=[], blobs=new Map();
let network=0, devices=0, audio=0;
window.fetch=()=>{network++;throw Error('wireframe must not fetch');};
Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
  getUserMedia(){devices++;throw Error('not allowed');},getDisplayMedia(){devices++;throw Error('not allowed');},
}});
window.AudioContext=class {constructor(){audio++;throw Error('not allowed');}};
const originalPaint=CanvasRenderingContext2D.prototype.fillText;
CanvasRenderingContext2D.prototype.fillText=function(text,...args){
  if(this.canvas.getAttribute('aria-label')==='线框舞台画面') paints.push(String(text));
  return originalPaint.call(this,text,...args);
};
const originalStream=HTMLCanvasElement.prototype.captureStream;
HTMLCanvasElement.prototype.captureStream=function(rate){
  assert(this===pick(stage(),'canvas')&&this.isConnected&&this.width===480&&this.height===270&&rate===0,'wrong native capture source');
  const stream=originalStream.call(this,rate);
  const list=stream.getTracks();
  assert(list.length===1&&list[0].kind==='video'&&stream.getAudioTracks().length===0,'unexpected track');
  tracks.push(list[0]);return stream;
};
const oldUrl=URL.createObjectURL.bind(URL);
URL.createObjectURL=blob=>{const url=oldUrl(blob);blobs.set(url,blob);return url;};
HTMLAnchorElement.prototype.click=function(){
  assert(blobs.has(this.href),'not a bounded local Blob');
  downloads.push({filename:this.download,blob:blobs.get(this.href)});
};
const play='播放线框预览', record='录制无声线框 WebM', stop='停止并舍弃', save='下载无声线框 WebM';
function Harness(){
  const [open,setOpen]=useState(true);
  const snapshot=useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
  return open?<StorySheetWorkshopModal store={store} snapshot={snapshot} close={()=>setOpen(false)}/>:null;
}
const root=createRoot(host);
async function run(){
  flushSync(()=>root.render(<Harness/>));
  assert(!stage()&&!tracks.length,'stage mounted or captured before BPM pane');
  click(named(pick(host,'nav'),'BPM 卡点'));
  assert(stage()&&button(save).disabled&&!tracks.length,'unexpected activation');
  const grid={schema:'MuseWish/beat-grid/1',bpm:120,time_sig:'6/8',duration_ms:3000,
    beats:Array.from({length:8},(_,n)=>({bar:Math.floor(n/6)+1,beat:n%6+1,ms:n*250})),
    section_cuts:[{start_ms:0,end_ms:1500,label:'起',motion:'慢推'},{start_ms:1500,end_ms:3000,label:'落'}],
    impact_peaks_ms:[250,1500],words:[{start_ms:250,end_ms:850,text:'星',reading:'ほし'}]};
  const drop=new DataTransfer();
  drop.items.add(new File([JSON.stringify(grid)],'stage-grid.json',{type:'application/json'}));
  const input=pick(host,'input[accept=".wav,.mp3,.json"]');input.files=drop.files;
  flushSync(()=>input.dispatchEvent(new Event('change',{bubbles:true})));
  await until(()=>pick(host,'output').textContent.includes('stage-grid.json'),'fixture grid not loaded');

  click(button(play));
  await until(()=>mode().includes('预览结束'),'visible play did not finish');
  assert(paints.includes('镜头 1 · S01')&&paints.includes('镜头 2 · S02')&&!tracks.length&&!downloads.length,'preview did not draw or started capture');

  click(button(record));
  assert(tracks.length===1&&button(save).disabled&&button(record).disabled,'capture did not require/rate-limit the explicit click');
  click(button(stop));
  await until(()=>tracks[0].readyState==='ended'&&mode().includes('舍弃'),'stop did not release track and discard');
  assert(!downloads.length&&button(save).disabled,'stop exposed a partial clip');

  paints.length=0;
  click(button(record));
  await until(()=>mode().includes('尚未下载')&&tracks[1]?.readyState==='ended','native recorded clip never reached ready state');
  for(const cue of ['6/8 · 第 1 小节 · 第 2 拍','250 ms','6/8 · 第 2 小节 · 第 1 拍','1500 ms',
    '镜头 1 · S01','镜头 2 · S02','星 · ほし','重拍峰','起 · 慢推','落']){
    assert(paints.includes(cue),'missing drawn cue: '+cue);
  }
  assert(!paints.includes('never draw notes')&&!downloads.length&&!button(save).disabled,'clip leaked or downloaded before confirmation');
  const downloadButton=button(save);
  flushSync(()=>{downloadButton.click();downloadButton.click();});
  assert(downloads.length===1&&button(save).disabled,'one finished clip downloaded more than once');
  const item=downloads[0], bytes=new Uint8Array(await item.blob.arrayBuffer());
  assert(item.filename==='animatic-preview.webm'&&/^video\/webm/i.test(item.blob.type),'wrong fixed file name or MIME');
  assert(bytes.length>=256&&bytes.length<=4*1024*1024&&[26,69,223,163].every((byte,i)=>bytes[i]===byte),'missing actual browser EBML');

  click(button(record));
  assert(tracks.length===3,'scope-race capture did not start');
  flushSync(()=>send(second,'stage-b',8));
  await until(()=>tracks[2].readyState==='ended'&&!button(record).disabled,'current project change did not abort');
  assert(button(save).disabled&&downloads.length===1,'stale project leaked partial result');
  click(button(record));
  assert(tracks.length===4,'close-race capture did not start');
  click(named(pick(host,'header'),'关闭'));
  await until(()=>!stage()&&tracks[3].readyState==='ended','close did not release its capture');
  assert(downloads.length===1&&!network&&!devices&&!audio,'unexpected media access or download');
  root.unmount();store.dispose();
  out.textContent='PASS D19 stage: native video Blob, 6/8 cues, no ambient capture, stop/workspace/close';
}
void run().catch(error=>{out.textContent='FAIL '+String(error?.message??error);});
`;

it.skipIf(!chrome)('mounts D19 wireframe Stage playback and explicit native WebM download in real Chromium', async () => {
  const code = buildSync({ stdin: { contents: animaticStageFixture, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' } }).outputFiles[0]!.text;
  const dir = mkdtempSync(join(tmpdir(), 'comfy-animatic-wireframe-'));
  let browser: Awaited<ReturnType<typeof chromeSocket>> | undefined;
  try {
    const page = join(dir, 'index.html');
    writeFileSync(page, '<!doctype html><meta charset="utf-8">'+
      '<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; img-src \'none\'; media-src blob:">'+
      '<body><div id="host"></div><pre id="result">before Stage</pre>'+
      '<script>'+code.replace(/<\/script/gi,'<\\/script')+'</script>');
    browser = await chromeSocket(dir);
    const { targetId } = await browser.send('Target.createTarget', { url:'about:blank' });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId,flatten:true });
    await browser.send('Page.navigate', { url:pathToFileURL(page).href }, sessionId);
    let outcome = '';
    for (let attempts = 0; attempts < 500; attempts++) {
      const data = await browser.send('Runtime.evaluate', { expression:"document.getElementById('result')?.textContent", returnByValue:true }, sessionId);
      const value = (data.result as { value?: unknown } | undefined)?.value;
      if (typeof value === 'string') outcome = value;
      if (/^(PASS |FAIL )/.test(outcome)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(outcome).toMatch(/^PASS D19 stage:/);
  } finally {
    try { await browser?.close(); }
    finally { await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:175}); }
  }
}, 35_000);

const epReviewFixture = String.raw`import React, { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { StudioStore, createHostTransport } from './src/client/store/studio-store.ts';
import { DEFAULT_DSH_CLIENT_BRIDGE } from './src/client/runtime-bridge.ts';
import { StorySheetWorkshopModal } from './src/client/workshop/StorySheetWorkshopModal.tsx';
const host=document.getElementById('host'), out=document.getElementById('result');
const lost=document.body.dataset.lost==='true';
const real=window.fetch.bind(window), get=route=>real('/comfy-scratch/api/'+route).then(r=>r.json());
function check(value,message){if(!value)throw Error(message);}
const find=query=>host.querySelector(query);
function pick(query){const el=find(query);check(el,'missing '+query);return el;}
function click(el,twice=false){check(el&&!el.matches(':disabled'),'disabled control');flushSync(()=>{el.click();if(twice)el.click();});}
function pane(text){click([...host.querySelectorAll('nav button')].find(b=>b.textContent===text));}
const pause=()=>new Promise(resolve=>setTimeout(resolve,20));
async function until(fn,label){for(let i=0;i<200;i++){if(fn())return;await pause();}throw Error(label+' / '+(find('[data-ep-status]')?.textContent??'closed'));}
const state=()=>find('[data-ep-action]')?.dataset.epAction;
const cue=['TITLE "Synthetic CUE"','FILE "not-read.wav" WAVE','TRACK 01 AUDIO','TITLE "云"','INDEX 01 00:00:00',
  'TRACK 02 AUDIO','TITLE "海"','INDEX 01 00:01:37'].join('\r\n');
const album=JSON.stringify({schema:'MuseWish/album/1',title:'合成 <cover>',sample_rate:44100,tracks:[
  {title:'一',file:'synthetic-a.wav',start_frame:0},{title:'二',file:'synthetic-b.wav',start_frame:66150}]});
async function choose(format){
  const dt=new DataTransfer(), input=pick('[data-ep-descriptor]');
  dt.items.add(new File([format==='cue'?cue:album],format==='cue'?'local.cue':'local.album.json'));
  input.files=dt.files;
  flushSync(()=>input.dispatchEvent(new Event('change',{bubbles:true})));
  await until(()=>state()==='idle'&&!!find('[data-ep-prepare]'),'no review control');
}
async function run(){
  const originalBoard=await get('storyboard/list'), baseline=await get('workspace');
  const board={tabs:originalBoard.tabs,activeTabId:originalBoard.activeTabId};
  let skew=0, reads=0, prepares=0, confirms=0, sideEffects=0, tamper=true, hold=false, resume;
  const store=new StudioStore({initialWorkspace:baseline.workspace,now:()=>Date.now()+skew});
  const offOrigin=createHostTransport({...DEFAULT_DSH_CLIENT_BRIDGE,apiBaseUrl:'https://other.invalid/comfy-scratch',authToken:'synthetic'});
  check(!offOrigin.prepareEpDrafts&&!offOrigin.confirmEpDrafts,'cross-origin bridge can send a descriptor');
  const base=document.createElement('base');base.href='https://other.invalid/';document.head.appendChild(base);
  check(!createHostTransport().prepareEpDrafts,'changed base accepted');base.remove();
  const envelope=(type,payload,seq)=>store.applyServerEnvelope({type,payload,seq,timestamp:'2026-01-12T00:00:00.000Z'});
  envelope('snapshot',{workspace:baseline.workspace,workspaceRevision:baseline.workspaceRevision,storyboard:board},1);
  const canvas=store.getSnapshot().workspace;
  check(store.hasEpDraftReview&&canvas.gateMode==='auto_run'&&board.tabs.length===1,'missing live baseline');
  const forbidden=()=>{sideEffects++;throw Error('unexpected side effect');};
  Storage.prototype.setItem=forbidden;URL.createObjectURL=forbidden;store.manageStoryboard=forbidden;
  window.fetch=async(input,options={})=>{
    const target=new URL(input,document.baseURI),route=target.pathname;
    if(target.origin!==location.origin||target.search||target.hash||options.mode!=='same-origin'||options.redirect!=='error')return forbidden();
    if(route==='/comfy-scratch/api/storyboard/list'&&options.method==='GET'&&!options.body){reads++;return real(input,options);}
    if(options.method!=='POST'||new Headers(options.headers).get('x-comfy-scratch-client')!=='1')return forbidden();
    const body=JSON.parse(options.body);
    if(route==='/comfy-scratch/api/storyboard/album-drafts/prepare'){
      prepares++;
      check(Object.keys(body).sort().join(',')==='activeTabId,descriptorBase64,format,workspaceId,workspaceRevision'&&
        body.activeTabId===board.activeTabId&&body.workspaceId===canvas.workspaceId&&body.workspaceRevision===baseline.workspaceRevision&&
        new TextDecoder().decode(Uint8Array.from(atob(body.descriptorBase64),c=>c.charCodeAt(0)))===(body.format==='cue'?cue:album),'incorrect descriptor wire');
      const response=await real(input,options);check(response.status===200,'prepare rejected');
      if(tamper){
        tamper=false;const bad=await response.json();bad.rows[2].offset.ticks++;
        return new Response(JSON.stringify(bad),{status:200,headers:{'content-type':'application/json'}});
      }
      if(hold){hold=false;await new Promise(resolve=>{resume=resolve;});}
      return response;
    }
    if(route==='/comfy-scratch/api/storyboard/album-drafts/confirm'){
      confirms++;
      check(Object.keys(body).sort().join(',')==='confirmed,ticket'&&body.confirmed===true&&body.ticket&&
        !host.textContent.includes(body.ticket)&&!JSON.stringify(store.getSnapshot()).includes(body.ticket),'ticket escaped or confirmation broadened');
      const response=await real(input,options);check(response.status===201,'host did not append');
      if(lost){await response.text();throw Error('synthetic lost receipt after durable append');}
      return response;
    }
    return forbidden();
  };
  function View(){const snapshot=useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
    return <StorySheetWorkshopModal store={store} snapshot={snapshot} close={()=>root.unmount()}/>;}
  const root=createRoot(host);
  flushSync(()=>root.render(<View/>));pane('专辑套图预览');
  const verify=async()=>{const before=prepares;click(pick('[data-ep-prepare]'),true);await until(()=>state()==='verified','no live verification');
    check(prepares===before+1&&host.querySelectorAll('[data-ep-reviewed]').length===3&&
      pick('[data-ep-scope]').textContent.includes('画布版本 '+baseline.workspaceRevision),'duplicate prepare or missing live scope');};
  await choose('cue');
  check(!prepares&&!confirms&&!reads&&!find('[data-ep-confirm]'),'selection contacted Host');
  click(pick('[data-ep-prepare]'));await until(()=>state()==='failed','different rational offset accepted');
  check(!find('[data-ep-confirm]'),'malformed review exposed confirmation');
  await verify();check(pick('[data-ep-reviewed="02"]').textContent.includes('112/75'),'wrong CUE offset');
  skew=120001;click(pick('[data-ep-confirm]'));skew=0;
  await until(()=>state()==='stale','expired confirmation allowed');
  await verify();flushSync(()=>envelope('storyboard_updated',structuredClone(board),2));
  await until(()=>state()==='stale'&&!find('[data-ep-confirm]'),'same-size board did not invalidate');
  await verify();await choose('album');check(!find('[data-ep-confirm]'),'file change retained old review');
  await verify();click(pick('[data-ep-discard]'));check(!find('[data-ep-confirm]'),'cancel retained ticket');
  hold=true;click(pick('[data-ep-prepare]'));await until(()=>!!resume,'no held request');
  pane('BPM 卡点');pane('专辑套图预览');resume();await pause();
  check(!find('[data-ep-confirm]')&&!find('[data-ep-rows]'),'late request revived closed preview');
  await choose('album');await verify();
  const changed={...board,tabs:[{...board.tabs[0],tabId:'different-shot'}],activeTabId:'different-shot'};
  flushSync(()=>envelope('storyboard_updated',changed,3));
  check(!find('[data-ep-confirm]')&&!find('[data-ep-rows]'),'active shot kept old local data');
  flushSync(()=>envelope('storyboard_updated',structuredClone(board),4));
  await choose('album');await verify();
  check(!confirms&&!reads&&prepares===8&&pick('[data-ep-reviewed="02"]').textContent.includes('66150/44100')&&
    !host.querySelector('cover')&&store.getSnapshot().storyboard.tabs.length===1,'preflight changed board or lost data');
  click(pick('[data-ep-confirm]'),true);
  await until(()=>state()===(lost?'unknown':'created'),'wrong confirmation outcome');
  await pause();
  const current=store.getSnapshot();
  check(!find('[data-ep-confirm]')&&!find('[data-ep-prepare]')&&confirms===1&&reads===1&&!sideEffects,'duplicate write, refresh or extra effect');
  check(current.workspace===canvas&&current.hostWorkspaceRevision===baseline.workspaceRevision&&current.storyboard.activeTabId===board.activeTabId&&
    current.storyboard.tabs.length===4&&current.storyboard.tabs.slice(1).every(t=>t.workspace.gateMode==='review_first'&&t.status==='draft'),
    'workbench not reconciled or activated drafts');
  if(lost)check(pick('[data-ep-status]').textContent.includes('不要重复提交'),'ambiguous response treated as success');
  root.unmount();store.dispose();
  out.textContent='PASS D20 mounted: '+(lost?'lost receipt':'receipt')+', 1 confirm, 1 GET, 3 review-first drafts';
}
void run().catch(error=>{out.textContent='FAIL '+String(error?.message??error);});
`;

for (const lost of [false, true]) {
  it.skipIf(!chrome)('mounts D20 explicit review against authenticated real Host in Chromium: '+(lost?'lost response':'normal response'), async () => {
    const { createServer } = await import('node:http');
    const { mkdir, readdir } = await import('node:fs/promises');
    const { createDshHostAdapter, mountComfyScratchHost } = await import('../src/host/index.js');
    const { buildPresetWorkspaceAst } = await import('../src/compiler/index.js');
    const code = buildSync({ stdin:{contents:epReviewFixture,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,
      format:'iife',platform:'browser',logLevel:'error',define:{'process.env.NODE_ENV':'"production"'} }).outputFiles[0]!.text;
    const dir = mkdtempSync(join(tmpdir(),'comfy-ep-real-'));
    const stateDir = join(dir,'plugin-state'), shared = join(dir,'shared'), file = join(stateDir,'storyboard-tabs.json');
    const cookie = 'ep_fixture=synthetic', headers = { cookie };
    let route: import('../src/dsh-ambient.js').WebRoute | undefined;
    const ctx = {
      webServer: { protocol:'http:', register(next:import('../src/dsh-ambient.js').WebRoute) { route=next;return ()=>{route=undefined;}; },getOrigin(){return null;} },
      connection: { requestRejection({headers}: {headers:Record<string,unknown>}) {return headers.cookie===cookie?undefined:401;} },
      tools: { register() {return ()=>{};} }, get(){return undefined;}, on(){return ()=>{};},
      effect(fn:()=>void|(()=>void|Promise<void>)){return fn()??(()=>{});},
    } as unknown as import('@deepseek-ai/cordis').Context;
    const requests: string[] = [];
    const server = createServer((req,res)=>{
      if (req.url === '/index.html') {
        res.writeHead(200,{'content-type':'text/html; charset=utf-8','set-cookie':cookie+'; HttpOnly; SameSite=Strict; Path=/',
          'content-security-policy':"default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'unsafe-inline'"});
        res.end('<!doctype html><meta charset="utf-8"><body data-lost="'+lost+'"><div id="host"></div><pre id="result">starting</pre><script src="/fixture.js"></script>');return;
      }
      if(req.url==='/fixture.js'){res.writeHead(200,{'content-type':'text/javascript; charset=utf-8'}).end(code);return;}
      if(req.url?.startsWith('/comfy-scratch/api/') && route){
        requests.push(req.method+' '+req.url.slice('/comfy-scratch/api/'.length));
        void route.handler(req,res);return;
      }
      res.writeHead(404).end();
    });
    let browser: Awaited<ReturnType<typeof chromeSocket>> | undefined;
    let mounted: ReturnType<typeof mountComfyScratchHost> | undefined;
    try {
      await Promise.all([mkdir(stateDir),mkdir(shared)]);
      const workspace = buildPresetWorkspaceAst('break_dimension_cinema_lighting',{workspaceId:'ep-canvas',gateMode:'auto_run'});
      const original = {tabId:'ep-old',shotCode:'Old',titleZh:'Existing shot',notesZh:'unchanged',workspace,status:'draft',
        lastJobId:null,lastGalleryEntryId:null,latestOutputUrl:null,updatedAt:'2026-01-12T00:00:00.000Z'} as const;
      writeFileSync(file,JSON.stringify({activeTabId:original.tabId,tabs:[original]}));
      mounted = mountComfyScratchHost(createDshHostAdapter(ctx,{
        simulatorMode:'rx9070xt_twin',comfySharedDir:shared,defaultGateMode:'auto_run',
      },{runtimeTempDir:dir}),{runtimeTempDir:dir});
      await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
      const base = 'http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port;
      const get = async (path:string)=>(await fetch(base+'/comfy-scratch/api/'+path,{headers})).json();
      expect((await fetch(base+'/comfy-scratch/api/workspace')).status).toBe(401);
      const before = await get('storyboard/list'), oldCanvas = await get('workspace'), oldQueue = await get('queue');
      expect(before.tabs).toHaveLength(1);
      requests.length=0;
      browser=await chromeSocket(dir);
      const {targetId}=await browser.send('Target.createTarget',{url:'about:blank'});
      const {sessionId}=await browser.send('Target.attachToTarget',{targetId,flatten:true});
      await browser.send('Emulation.setDeviceMetricsOverride',{width:lost?460:1200,height:840,deviceScaleFactor:1,mobile:false},sessionId);
      await browser.send('Page.navigate',{url:base+'/index.html'},sessionId);
      let outcome='';
      for(let attempt=0;attempt<400;attempt++){
        const data=await browser.send('Runtime.evaluate',{expression:"document.getElementById('result')?.textContent",returnByValue:true},sessionId);
        const value=(data.result as {value?:unknown}|undefined)?.value;
        if(typeof value==='string')outcome=value;
        if(/^(PASS |FAIL )/.test(outcome))break;
        await browserDelay(50);
      }
      console.info(outcome);
      expect(outcome).toBe('PASS D20 mounted: '+(lost?'lost receipt':'receipt')+', 1 confirm, 1 GET, 3 review-first drafts');
      expect(requests).toEqual(['GET storyboard/list','GET workspace',...Array(8).fill('POST storyboard/album-drafts/prepare'),
        'POST storyboard/album-drafts/confirm','GET storyboard/list']);
      const persisted=JSON.parse(readFileSync(file,'utf8')) as import('../src/shared/types.js').StoryboardState;
      expect(persisted.activeTabId).toBe(original.tabId);
      expect(persisted.tabs[0]).toEqual(before.tabs[0]);
      expect(persisted.tabs.slice(1).map(tab=>tab.titleZh)).toEqual(['合成 <cover>','一','二']);
      for(const tab of persisted.tabs.slice(1)){
        expect(tab).toMatchObject({status:'draft',lastJobId:null,lastGalleryEntryId:null,latestOutputUrl:null});
        expect(tab.workspace).toMatchObject({gateMode:'review_first',detachedRootIds:[]});
        expect(Object.keys(tab.workspace.blocks)).toEqual([tab.workspace.rootHatId]);
        expect(tab.workspace.blocks[tab.workspace.rootHatId]).toMatchObject({kind:'hat_workflow_entry',params:{gateMode:'review_first'},inputs:{}});
      }
      expect(await get('workspace')).toEqual(oldCanvas);
      expect((await get('queue')).jobs).toEqual(oldQueue.jobs);
      expect(await readdir(shared)).not.toContain('exports');
      expect(readFileSync(file,'utf8')).not.toMatch(/descriptorBase64|\.wav|\.cue|\.album\.json|ticket/);
    } finally {
      try { await browser?.close(); }
      finally {
        server.closeAllConnections();
        if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));
        await mounted?.dispose();
        await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:175});
      }
    }
  },45_000);
}

const cspackBrowserFixture = String.raw`
import React, {useSyncExternalStore} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import { StudioStore, createHostTransport } from './src/client/store/studio-store.ts';
import { DEFAULT_DSH_CLIENT_BRIDGE } from './src/client/runtime-bridge.ts';
import { StorySheetWorkshopModal } from './src/client/workshop/StorySheetWorkshopModal.tsx';
const host=document.getElementById('host'), result=document.getElementById('result');
const real=window.fetch.bind(window), get=p=>real('/comfy-scratch/api/'+p).then(r=>r.json());
const find=q=>host.querySelector(q), phase=()=>find('[data-cspack-action]')?.dataset.cspackAction;
function check(value,message){if(!value)throw Error(message);}
function pick(q){const el=find(q);check(el,'missing '+q);return el;}
function click(el,twice=false){check(!el.matches(':disabled'),'button disabled');flushSync(()=>{el.click();if(twice)el.click();});}
const pause=()=>new Promise(ok=>setTimeout(ok,20));
async function until(ok,label){for(let i=0;i<200;i++){if(ok())return;await pause();}throw Error(label+' / '+phase());}

async function run(){
  const stored=await get('storyboard/list'), start=await get('workspace');
  const board={activeTabId:stored.activeTabId,tabs:stored.tabs};
  const store=new StudioStore({initialWorkspace:start.workspace});
  const offOrigin=createHostTransport({...DEFAULT_DSH_CLIENT_BRIDGE,apiBaseUrl:'https://other.invalid/comfy-scratch',authToken:'synthetic'});
  check(!offOrigin.prepareCspackExport&&!offOrigin.confirmCspackExport,'cross-origin transport exposed archive');
  const envelope=(type,payload,seq)=>store.applyServerEnvelope({type,payload,seq,timestamp:'2026-01-12T00:00:00.000Z'});
  envelope('snapshot',{workspace:start.workspace,workspaceRevision:start.workspaceRevision,storyboard:board},1);
  const original=store.getSnapshot().workspace;
  const prohibited=()=>{throw Error('unexpected side effect');};
  const blobs=[], names=[];
  const createObjectURL=URL.createObjectURL.bind(URL);
  URL.createObjectURL=blob=>{const href=createObjectURL(blob);blobs.push({blob,href});return href;};
  HTMLAnchorElement.prototype.click=function(){names.push({filename:this.download, href:this.href});};
  Storage.prototype.setItem=prohibited;
  store.manageStoryboard=prohibited;
  let prepares=0, confirms=0, activeFetches=0, hold='', release, wrongHash=false, finalHash='';
  window.fetch=async(input,options={})=>{
    const target=new URL(input,document.baseURI), prefix='/comfy-scratch/api/storyboard/recipe-pack/';
    check(target.origin===location.origin&&target.pathname.startsWith(prefix)&&!target.search&&!target.hash&&
      options.method==='POST'&&options.mode==='same-origin'&&options.credentials==='same-origin'&&
      options.redirect==='error'&&options.cache==='no-store'&&new Headers(options.headers).get('x-comfy-scratch-client')==='1',
      'unexpected host request');
    const op=target.pathname.slice(prefix.length), body=JSON.parse(options.body);
    if(op==='prepare') {
      prepares++;
      check(Object.keys(body).sort().join(',')==='activeTabId,workspaceId,workspaceRevision'&&
        body.activeTabId===board.activeTabId&&body.workspaceId===original.workspaceId&&
        body.workspaceRevision===start.workspaceRevision,'incorrect current scope');
    } else if(op==='confirm') {
      confirms++;
      check(Object.keys(body).sort().join(',')==='confirmed,ticket'&&body.confirmed===true&&body.ticket&&
        !host.textContent.includes(body.ticket)&&!JSON.stringify(store.getSnapshot()).includes(body.ticket),'ticket escaped UI');
    } else { return prohibited(); }
    activeFetches++;
    try {
      const response=await real(input,options);
      check(response.status===200,'host refused '+op+' '+response.status);
      if(hold===op){hold='';await new Promise(done=>{release=done;});}
      if(op==='confirm') {
        finalHash=response.headers.get('x-cspack-sha256');
        if(wrongHash) {
          wrongHash=false;
          const headers=new Headers(response.headers);
          headers.set('x-cspack-sha256','0'.repeat(64));
          const marked=new Response(await response.arrayBuffer(),{status:200,headers});
          Object.defineProperty(marked,'url',{value:response.url});
          return marked;
        }
      }
      return response;
    } finally { activeFetches--; }
  };
  let root;
  function View(){const snapshot=useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
    return <StorySheetWorkshopModal store={store} snapshot={snapshot} close={()=>root.unmount()}/>;}
  function mount(){root=createRoot(host);flushSync(()=>root.render(<View/>));}
  const review=async()=>{const before=prepares;click(pick('[data-cspack-prepare]'),true);await until(()=>phase()==='review','not reviewed');
    check(prepares===before+1&&pick('[data-cspack-scope]').textContent.includes('画布版本 '+start.workspaceRevision),'wrong review scope');};
  const nothing=()=>check(!find('[data-cspack-confirm]')&&!blobs.length&&!names.length,'unexpected download or confirmation');
  mount();
  check(phase()==='idle'&&!prepares&&!confirms,'contact without explicit review');nothing();
  await review();click(pick('[data-cspack-cancel]'));nothing();

  hold='prepare';click(pick('[data-cspack-prepare]'));await until(()=>!!release,'not holding review');
  click(pick('[data-cspack-cancel]'));release();release=undefined;
  await until(()=>activeFetches===0,'held prepare not settled');await pause();nothing();

  await review();
  flushSync(()=>envelope('storyboard_updated',structuredClone(board),2));
  await until(()=>phase()==='idle','same revision board change did not invalidate');nothing();
  check(confirms===0,'sent confirmation without the second click');

  await review();wrongHash=true;click(pick('[data-cspack-confirm]'),true);
  await until(()=>phase()==='failed','different digest accepted');nothing();

  await review();hold='confirm';click(pick('[data-cspack-confirm]'),true);
  await until(()=>!!release,'not holding confirmation');
  click(pick('dialog > header button'));release();release=undefined;
  await until(()=>activeFetches===0,'held confirm not settled');await pause();nothing();

  mount();await review();click(pick('[data-cspack-confirm]'),true);
  await until(()=>phase()==='sent','verified zip not offered');
  check(prepares===6&&confirms===3&&blobs.length===1&&names.length===1&&!find('[data-cspack-confirm]'),'extra request or blob');
  check(names[0].filename==='workspace.cspack.zip'&&names[0].href===blobs[0].href&&blobs[0].blob.type==='application/zip',
    'wrong archive name/type');
  const bytes=new Uint8Array(await blobs[0].blob.arrayBuffer());
  check(bytes.length>22&&bytes.length<2*1024*1024&&new DataView(bytes.buffer).getUint32(0,true)===0x04034b50,'not real ZIP bytes');
  const snapshot=store.getSnapshot();
  check(snapshot.workspace===original&&snapshot.workspace.gateMode==='auto_run'&&snapshot.hostWorkspaceRevision===start.workspaceRevision&&
    snapshot.storyboard.activeTabId===board.activeTabId&&snapshot.storyboard.tabs.length===1,'changed editor or board');
  result.dataset.bytes=btoa(String.fromCharCode(...bytes));result.dataset.hash=finalHash;
  root.unmount();store.dispose();
  result.textContent='PASS D20 cspack real Host + Chromium: 6 reviews, 3 confirms, exactly 1 verified ZIP offered';
}
void run().catch(error=>{result.textContent='FAIL '+String(error?.message??error);});
`;

it.skipIf(!chrome)('mounts D20 cspack confirmation and real authenticated ZIP in Chromium', async () => {
  const { createServer } = await import('node:http');
  const { mkdir, readdir } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const { createDshHostAdapter, mountComfyScratchHost } = await import('../src/host/index.js');
  const { buildPresetWorkspaceAst } = await import('../src/compiler/index.js');
  const { importCsrecipeJson } = await import('../src/compiler/csrecipe-codec.js');
  const code = buildSync({ stdin:{contents:cspackBrowserFixture,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,
    format:'iife',platform:'browser',logLevel:'error',define:{'process.env.NODE_ENV':'"production"'} }).outputFiles[0]!.text;
  const dir = mkdtempSync(join(tmpdir(),'comfy-cspack-real-'));
  const stateDir = join(dir,'plugin-state'), shared = join(dir,'shared'), file = join(stateDir,'storyboard-tabs.json');
  const cookie = 'cspack_fixture=synthetic', headers = { cookie };
  let route: import('../src/dsh-ambient.js').WebRoute | undefined;
  const ctx = {
    webServer: { protocol:'http:', register(next:import('../src/dsh-ambient.js').WebRoute) { route=next;return ()=>{route=undefined;}; },getOrigin(){return null;} },
    connection: { requestRejection({headers}: {headers:Record<string,unknown>}) {return headers.cookie===cookie?undefined:401;} },
    tools: { register() {return ()=>{};} }, get(){return undefined;}, on(){return ()=>{};},
    effect(fn:()=>void|(()=>void|Promise<void>)){return fn()??(()=>{});},
  } as unknown as import('@deepseek-ai/cordis').Context;
  const requests: string[] = [];
  const server = createServer((req,res)=>{
    if (req.url === '/index.html') {
      res.writeHead(200,{'content-type':'text/html; charset=utf-8','set-cookie':cookie+'; HttpOnly; SameSite=Strict; Path=/',
        'content-security-policy':"default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'unsafe-inline'"});
      res.end('<!doctype html><meta charset="utf-8"><div id="host"></div><pre id="result">starting</pre><script src="/fixture.js"></script>');return;
    }
    if(req.url==='/fixture.js'){res.writeHead(200,{'content-type':'text/javascript; charset=utf-8'}).end(code);return;}
    if(req.url?.startsWith('/comfy-scratch/api/') && route){
      requests.push(req.method+' '+req.url.slice('/comfy-scratch/api/'.length));
      void route.handler(req,res);return;
    }
    res.writeHead(404).end();
  });
  let browser: Awaited<ReturnType<typeof chromeSocket>> | undefined;
  let mounted: ReturnType<typeof mountComfyScratchHost> | undefined;
  try {
    await Promise.all([mkdir(stateDir),mkdir(shared)]);
    const workspace = buildPresetWorkspaceAst('break_dimension_cinema_lighting',{
      workspaceId:'cspack-canvas',gateMode:'auto_run',subjectPrompt:'合成纸船',
    });
    const original = {tabId:'cspack-shot',shotCode:'Test shot',titleZh:'合成镜头',notesZh:'never in package',workspace,status:'draft',
      lastJobId:null,lastGalleryEntryId:null,latestOutputUrl:null,updatedAt:'2026-01-12T00:00:00.000Z'} as const;
    writeFileSync(file,JSON.stringify({activeTabId:original.tabId,tabs:[original]}));
    mounted = mountComfyScratchHost(createDshHostAdapter(ctx,{
      simulatorMode:'rx9070xt_twin',comfySharedDir:shared,defaultGateMode:'auto_run',
    },{runtimeTempDir:dir}),{runtimeTempDir:dir});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const base = 'http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port;
    const get = async (path:string)=>(await fetch(base+'/comfy-scratch/api/'+path,{headers})).json();
    const oldCanvas = await get('workspace'), oldQueue = await get('queue');
    const boardBytes=readFileSync(file);
    requests.length=0;
    browser=await chromeSocket(dir);
    const {targetId}=await browser.send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await browser.send('Target.attachToTarget',{targetId,flatten:true});
    await browser.send('Page.navigate',{url:base+'/index.html'},sessionId);
    let outcome='';
    for(let attempt=0;attempt<400;attempt++){
      const data=await browser.send('Runtime.evaluate',{expression:"document.getElementById('result')?.textContent",returnByValue:true},sessionId);
      const value=(data.result as {value?:unknown}|undefined)?.value;
      if(typeof value==='string')outcome=value;
      if(/^(PASS |FAIL )/.test(outcome))break;
      await browserDelay(50);
    }
    console.info(outcome);
    expect(outcome).toBe('PASS D20 cspack real Host + Chromium: 6 reviews, 3 confirms, exactly 1 verified ZIP offered');
    const binary=await browser.send('Runtime.evaluate',{
      expression:"[document.getElementById('result').dataset.bytes, document.getElementById('result').dataset.hash]",returnByValue:true,
    },sessionId);
    const pair=(binary.result as {value:[string,string]}).value;
    const archive=Buffer.from(pair[0],'base64');
    expect(createHash('sha256').update(archive).digest('hex')).toBe(pair[1]);
    const manifestEnd=30+archive.readUInt16LE(26)+archive.readUInt32LE(22);
    const recipeLength=archive.readUInt32LE(manifestEnd+22), start=manifestEnd+30+archive.readUInt16LE(manifestEnd+26);
    const member=importCsrecipeJson(archive.toString('utf8',start,start+recipeLength));
    expect(member.workspace).toMatchObject({workspaceId:workspace.workspaceId,gateMode:'review_first'});
    expect(member.workspace.blocks.prompt_pos_1!.params.text).toContain('合成纸船');
    const p='POST storyboard/recipe-pack/prepare', c='POST storyboard/recipe-pack/confirm';
    expect(requests).toEqual(['GET storyboard/list','GET workspace',p,p,p,p,c,p,c,p,c]);
    expect(await get('workspace')).toEqual(oldCanvas);
    expect((await get('queue')).jobs).toEqual(oldQueue.jobs);
    expect(readFileSync(file).equals(boardBytes)).toBe(true);
    expect(await readdir(shared)).not.toContain('exports');
  } finally {
    try { await browser?.close(); }
    finally {
      server.closeAllConnections();
      if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));
      await mounted?.dispose();
      await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:175});
    }
  }
},45_000);

const cspackIntakeFixture = String.raw`
import React, {useSyncExternalStore} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {COMFY_SCRATCH_BASE_CSS} from './src/client/styles.ts';
import {StudioStore} from './src/client/store/studio-store.ts';
import {StorySheetWorkshopModal} from './src/client/workshop/StorySheetWorkshopModal.tsx';
const host=document.getElementById('host'), report=document.getElementById('result');
const style=document.createElement('style'); style.textContent=COMFY_SCRATCH_BASE_CSS; document.head.append(style);
const key=new URL(location.href).searchParams.get('case');
if(key.endsWith('D'))document.body.setAttribute('data-ds-dark-theme','true');
const choose=()=>host.querySelector('[data-cspack-import-file]');
const panel=()=>host.querySelector('[data-cspack-import]');
const phase=()=>panel()?.dataset.cspackImport;
const pick=q=>panel()?.querySelector(q);
function check(ok,label){if(!ok)throw Error(label+' / '+phase());}
async function until(predicate,label){for(let i=0;i<160;i++){if(predicate())return;await new Promise(r=>setTimeout(r,20));}check(false,label);}
function contrast(node){
  function parsed(color){const parts=color.match(/[\d.]+/g)?.map(Number);check(parts&&parts.length>=3,'color unavailable');return parts;}
  function luminance(rgb){const [r,g,b]=rgb.slice(0,3).map(c=>c/255).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4);return .2126*r+.7152*g+.0722*b;}
  const foreground=parsed(getComputedStyle(node).color);
  let n=node, background;
  while(n){const p=parsed(getComputedStyle(n).backgroundColor);if((p[3]??1)===1){background=p;break;}n=n.parentElement;}
  check(background&&((foreground[3]??1)===1),'no opaque contrast baseline');
  const a=luminance(foreground),b=luminance(background),ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
  check(ratio>=4.5,'contrast '+ratio.toFixed(3));
  const rect=node.getBoundingClientRect();check(rect.width>0&&rect.left>=0&&rect.right<=innerWidth+1,'control clipped horizontally');
  return ratio.toFixed(2);
}
async function run(){
  const api='/comfy-scratch/api/', real=window.fetch.bind(window);
  const get=p=>real(api+p).then(r=>r.json());
  const state=await get('workspace'), previous=await get('storyboard/list');
  const store=new StudioStore({initialWorkspace:state.workspace});
  store.applyServerEnvelope({type:'snapshot',seq:1,timestamp:'2026-01-12T00:00:00.000Z',payload:{
    workspace:state.workspace,workspaceRevision:state.workspaceRevision,storyboard:{activeTabId:previous.activeTabId,tabs:previous.tabs}}});
  const original=store.getSnapshot().workspace;
  let prepares=0, confirms=0, refreshes=0;
  window.fetch=(input,opts={})=>{
    const url=new URL(input,document.baseURI);
    check(url.origin===location.origin&&opts.mode==='same-origin'&&opts.cache==='no-store','unexpected transport');
    if(url.pathname===api+'storyboard/recipe-pack/import/prepare')prepares++;
    else if(url.pathname===api+'storyboard/recipe-pack/import/confirm'){
      confirms++;
      const body=JSON.parse(opts.body);
      check(Object.keys(body).sort().join(',')==='confirmed,ticket'&&body.confirmed===true&&
        !JSON.stringify(store.getSnapshot()).includes(body.ticket)&&!panel().textContent.includes(body.ticket),'ticket escaped');
    } else if(url.pathname===api+'storyboard/list'&&opts.method==='GET')refreshes++;
    else check(false,'unexpected request '+url.pathname);
    return real(input,opts);
  };
  const root=createRoot(host);
  function View(){const snapshot=useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
    return <StorySheetWorkshopModal store={store} snapshot={snapshot} close={()=>root.unmount()}/>;}
  flushSync(()=>root.render(<View/>));
  check(phase()==='idle'&&!prepares&&!confirms,'initial interaction not idle');
  const source=Uint8Array.from(atob('__CSPACK_INTAKE_BASE64__'),c=>c.charCodeAt(0));
  const file=new File([source],'synthetic.cspack.zip',{type:'application/zip'});
  function select(){const selection=new DataTransfer();selection.items.add(file);const input=choose();input.files=selection.files;
    flushSync(()=>input.dispatchEvent(new Event('change',{bubbles:true})));}
  select();
  check(!prepares&&!confirms,'select without review sent a request');
  const prepare=pick('[data-cspack-import-prepare]');
  check(prepare&&!prepare.disabled,'prepare disabled');
  const pickedContrast=[contrast(choose()),contrast(prepare)];
  flushSync(()=>prepare.click());
  await until(()=>phase()==='review','not reviewed');
  check(panel().textContent.includes('__CSPACK_INTAKE_SHA__'),'missing digest');
  check(prepares===1&&!confirms&&store.getSnapshot().storyboard.tabs.length===1,'preview changed board');
  const save=pick('[data-cspack-import-confirm]'), cancel=pick('[data-cspack-import-cancel]');
  check(save&&cancel,'confirmation unreadable');
  const measured=pickedContrast.concat(contrast(save),contrast(cancel),contrast(panel().querySelector('ol li')));
  if(key==='1280D'){
    flushSync(()=>{save.click();save.click();});
    await until(()=>phase()==='created','not durably created');
    const done=store.getSnapshot();
    check(confirms===1&&refreshes===1&&done.workspace===original&&done.storyboard.activeTabId===previous.activeTabId&&
      done.storyboard.tabs.length===2&&done.storyboard.tabs[1].importReview==='cspack','wrong applied state');
    measured.push(contrast(pick('[data-cspack-import-status]')));
  } else {
    if(key==='460L')select(); else flushSync(()=>cancel.click());
    check(phase()==='idle'&&!confirms&&!pick('[data-cspack-import-confirm]'),'late or residual confirmation');
  }
  report.textContent='PASS '+key+' '+measured.join('/');
  root.unmount();store.dispose();
}
void run().catch(e=>{report.textContent='FAIL '+String(e?.message??e);});
`;

it.skipIf(!chrome && !process.env.CI)('reviews and saves CSPack drafts in a real authenticated Host at four Chromium theme/layout combinations', async () => {
  expect(chrome, 'Chromium required for CSPack import in CI').toBeTruthy();
  const { createServer } = await import('node:http');
  const { mkdir } = await import('node:fs/promises');
  const { createDshHostAdapter, mountComfyScratchHost } = await import('../src/host/index.js');
  const { buildPresetWorkspaceAst } = await import('../src/compiler/index.js');
  const { encodeCspackRecipes, sealCspackEditorRecipe } = await import('../src/host/cspack-encoder.js');
  const workspace = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
    workspaceId: 'import-live-canvas', gateMode: 'auto_run', subjectPrompt: '合成纸船',
  });
  const pack = encodeCspackRecipes([sealCspackEditorRecipe({ ...workspace, title: '合成待审配方' })]);
  const contents = cspackIntakeFixture.replace('__CSPACK_INTAKE_BASE64__', pack.bytes.toString('base64'))
    .replace('__CSPACK_INTAKE_SHA__', pack.sha256);
  const code = buildSync({ stdin:{contents,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,
    format:'iife',platform:'browser',logLevel:'error',define:{'process.env.NODE_ENV':'"production"'} }).outputFiles[0]!.text;
  const dir=mkdtempSync(join(tmpdir(),'comfy-cspack-intake-')), shared=join(dir,'shared'), stateDir=join(dir,'plugin-state');
  const file=join(stateDir,'storyboard-tabs.json'), cookie='cspack_fixture=synthetic_import';
  let route: import('../src/dsh-ambient.js').WebRoute | undefined;
  const ctx={
    webServer:{protocol:'http:',register(next:import('../src/dsh-ambient.js').WebRoute){route=next;return ()=>{route=undefined;};},getOrigin(){return null;}},
    connection:{requestRejection({headers}:{headers:Record<string,unknown>}){return headers.cookie===cookie?undefined:401;}},
    tools:{register(){return ()=>{};}},get(){return undefined;},on(){return ()=>{};},
    effect(fn:()=>void|(()=>void|Promise<void>)){return fn()??(()=>{});},
  } as unknown as import('@deepseek-ai/cordis').Context;
  const requests:string[]=[];
  const server=createServer((req,res)=>{
    if(req.url?.startsWith('/index.html?case=')){
      res.writeHead(200,{'content-type':'text/html; charset=utf-8','set-cookie':cookie+'; HttpOnly; SameSite=Strict; Path=/',
        'content-security-policy':"default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'unsafe-inline'"});
      res.end('<!doctype html><meta charset="utf-8"><div id="host" class="cs-studio-root"></div><pre id="result">starting</pre><script src="/fixture.js"></script>');return;
    }
    if(req.url==='/fixture.js'){res.writeHead(200,{'content-type':'text/javascript; charset=utf-8'}).end(code);return;}
    if(req.url?.startsWith('/comfy-scratch/api/')&&route){requests.push(req.method+' '+req.url);void route.handler(req,res);return;}
    res.writeHead(404).end();
  });
  let browser:Awaited<ReturnType<typeof chromeSocket>>|undefined;
  let mounted:ReturnType<typeof mountComfyScratchHost>|undefined;
  try{
    await Promise.all([mkdir(stateDir),mkdir(shared)]);
    const original={tabId:'cspack-active',shotCode:'Synthetic',titleZh:'合成镜头',notesZh:'',workspace,status:'draft',
      lastJobId:null,lastGalleryEntryId:null,latestOutputUrl:null,updatedAt:'2026-01-12T00:00:00.000Z'} as const;
    writeFileSync(file,JSON.stringify({activeTabId:original.tabId,tabs:[original]}));
    mounted=mountComfyScratchHost(createDshHostAdapter(ctx,{simulatorMode:'rx9070xt_twin',comfySharedDir:shared,
      defaultGateMode:'auto_run'},{runtimeTempDir:dir}),{runtimeTempDir:dir});
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port;
    const api=base+'/comfy-scratch/api/', origin=base;
    const get=async (p:string)=>(await fetch(api+p,{headers:{cookie}})).json();
    const post=(p:string,body:object,method='POST')=>fetch(api+p,{method,headers:{cookie,origin,
      'content-type':'application/json','sec-fetch-site':'same-origin'},body:JSON.stringify(body)});
    const start=await get('workspace'), jobs=(await get('queue')).jobs;
    const before=readFileSync(file);
    browser=await chromeSocket(dir);
    const metrics:string[]=[];
    for(const [width,height,theme] of [[460,840,'L'],[460,840,'D'],[1280,720,'L'],[1280,720,'D']] as const){
      const {targetId}=await browser.send('Target.createTarget',{url:'about:blank'});
      const {sessionId}=await browser.send('Target.attachToTarget',{targetId,flatten:true});
      await browser.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false},sessionId);
      const label=String(width)+theme;
      await browser.send('Page.navigate',{url:base+'/index.html?case='+label},sessionId);
      let outcome='';
      for(let attempt=0;attempt<400;attempt++){
        const data=await browser.send('Runtime.evaluate',{expression:"document.getElementById('result')?.textContent",returnByValue:true},sessionId);
        const value=(data.result as {value?:unknown}|undefined)?.value;
        if(typeof value==='string')outcome=value;
        if(/^(PASS |FAIL )/.test(outcome))break;
        await browserDelay(30);
      }
      expect(outcome, label).toMatch(new RegExp('^PASS '+label+' '));
      metrics.push(outcome);
      if(label!=='1280D')expect(readFileSync(file).equals(before)).toBe(true);
      await browser.send('Target.closeTarget',{targetId});
    }
    console.info('G10 CSPack actual Chromium contrast',metrics);
    const persisted=JSON.parse(readFileSync(file,'utf8'));
    expect(persisted.tabs).toHaveLength(2);
    expect(persisted.tabs[0]).toEqual(original);
    const added=persisted.tabs[1];
    expect(added).toMatchObject({importReview:'cspack',titleZh:'合成待审配方',status:'draft',lastJobId:null});
    expect(added.workspace.workspaceId).not.toBe(workspace.workspaceId);
    expect(added.workspace.blocks[added.workspace.rootHatId].params.gateMode).toBe('review_first');
    expect(requests.filter(x=>x.endsWith('/recipe-pack/import/prepare'))).toHaveLength(4);
    expect(requests.filter(x=>x.endsWith('/recipe-pack/import/confirm'))).toHaveLength(1);
    expect(await get('workspace')).toEqual(start);
    expect((await get('queue')).jobs).toEqual(jobs);
    const batch=await post('storyboard/run-batch',{tabIds:[added.tabId]});
    expect(await batch.json()).toMatchObject({accepted:false,status:'awaiting_user_approval'});
    expect((await post('storyboard/switch',{tabId:added.tabId})).status).toBe(200);
    const locked=await get('workspace');
    expect(locked.workspace.gateMode).toBe('review_first');
    expect((await post('workspace/gate-mode',{gateMode:'auto_run',baseRevision:locked.workspaceRevision})).status).toBe(409);
    const put=await post('workspace',{workspace:{...locked.workspace,gateMode:'auto_run'},baseRevision:locked.workspaceRevision},'PUT');
    expect(await put.json()).toMatchObject({ok:true,workspace:{gateMode:'review_first'}});
    expect((await get('queue')).jobs).toEqual(jobs);
  }finally{
    try{await browser?.close();}
    finally{server.closeAllConnections();if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));
      await mounted?.dispose();await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:175});}
  }
},80_000);
