import { expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buildPresetWorkspaceAst, compileWorkspaceAst } from '../src/compiler/index.js';
import type { WebRoute } from '../src/dsh-ambient.js';
import { createDshHostAdapter, mountComfyScratchHost } from '../src/host/index.js';
import { Rx9070XtSimulator } from '../src/simulator/rx9070xt-simulator.js';
import { decodePngToRgba,encodeRgbaToPng,fillRect } from '../src/host/xy-grid-compositor.js';
import { extractCleanCutoutPng,renderMangaScreentonePng } from '../src/host/postprocess-raster.js';
import { characterWorkspaces,extractDominantForegroundPalette } from '../src/host/character-sheet-compositor.js';
import type { GalleryArtworkRecord, StoryboardTab } from '../src/shared/index.js';

it('floods only the exterior and decontaminates mixed edges, keeping enclosed white opaque',()=>{
  const p=new Uint8Array(32*32*4).fill(255);
  fillRect(p,32,32,5,5,22,22,[138,148,158]);
  fillRect(p,32,32,6,6,20,20,[21,41,61]);
  fillRect(p,32,32,10,10,12,12,[255,255,255]);
  const png=encodeRgbaToPng(32,32,p);
  const {rgba}=decodePngToRgba(extractCleanCutoutPng(png));
  const edge=(16*32+5)*4;
  expect(rgba[3]).toBe(0);
  expect(rgba[(16*32+16)*4+3]).toBe(255);
  expect(rgba[edge+3]).toBeGreaterThan(50);
  expect(rgba[edge+3]).toBeLessThan(235);
  expect(rgba[edge]).toBeLessThan(70);
  expect(decodePngToRgba(extractCleanCutoutPng(png,{defringeStrength:0})).rgba[edge]).toBe(138);
  expect(()=>extractCleanCutoutPng(Buffer.from('RIFF    WEBP'))).toThrow(expect.objectContaining({code:'E_POSTPROCESS_UNSUPPORTED_FORMAT'}));
});

it('preserves alpha, paper and dark lines while changing diagonal dot spacing',()=>{
  const p=new Uint8Array(80*80*4);
  fillRect(p,80,80,0,0,80,80,[128,128,128]);
  fillRect(p,80,80,0,0,2,80,[241,243,245]);
  fillRect(p,80,80,2,0,1,80,[84,84,84]);
  p[3]=101;
  const png=encodeRgbaToPng(80,80,p,{alpha:true});
  const density=(lpi:number)=>{
    const tone=renderMangaScreentonePng(png,{lpi});
    expect(tone[24]).toBe(8);
    const {rgba}=decodePngToRgba(tone);
    expect([...rgba.subarray(0,4)]).toEqual([255,255,255,101]);
    expect(rgba[8]).toBe(0);
    let n=0;
    for(let i=4;i<80;i++) if(rgba[i*4]!>128&&rgba[i*4-4]!<=128)n++;
    return n;
  };
  expect(density(70)).toBeGreaterThan(density(35));
});

it('extracts deterministic foreground inks without matte or invisible colors',()=>{
  const p=new Uint8Array(20*20*4).fill(255);
  for(const [i,c] of ([[255,0,0],[0,255,0],[0,0,255],[255,194,72]] as const).entries()) fillRect(p,20,20,2+i*4,2,4,16,c);
  p.set([220,70,90,0],0);
  expect(extractDominantForegroundPalette([{width:20,height:20,rgba:p}])).toEqual(['#FF0000','#00FF00','#0000FF','#FFC248']);
});

it.each(['illustrious','krea2','flux'])('creates four reviewed, guided views for %s without rendering the name',arch=>{
  const a={arch,characterName:'青雨',identityTags:['silver hair'],referenceImagePath:'ref.png',lockWeight:2};
  expect(()=>characterWorkspaces(a,3)).toThrow(/24/);
  const shots=characterWorkspaces(a,4);
  expect(shots).toHaveLength(4);
  for(const ws of shots){
    expect(ws.gateMode).toBe('review_first');
    expect(Object.values(ws.blocks).find(b=>b.kind==='reference_character_lock')?.params.weight).toBe(.8);
    const params=ws.blocks.prompt_pos_1!.params;
    expect(params.text).not.toContain('青雨');
    expect(ws.blocks.prompt_neg_1?.params.text??params.text).toContain('text, watermark, signature, kanji, hanzi, letters, logo, typography');
  }
  const ws=characterWorkspaces({...a,referenceImagePath:'   '},4)[0]!;
  expect(Object.values(ws.blocks).some(b=>b.kind==='reference_character_lock')).toBe(false);
  const compiled=compileWorkspaceAst(ws);
  expect(compiled.ok,JSON.stringify(compiled.diagnostics)).toBe(true);
  expect(JSON.stringify(compiled.comfyPrompt)).toContain(arch==='illustrious'?'solid flat neutral gray background':'uniform flat neutral studio backdrop');
  expect(ws.blocks.prompt_pos_1!.params.text).not.toContain('backdrop');
});

it('archives twin output and both derivatives, creates new gallery art and round-trips a sheet through HTTP',async()=>{
  const sandbox=await mkdtemp(path.join(os.tmpdir(),'w7-studio-'));
  const root=path.join(sandbox,'ComfyUI-Shared-Twin');
  const simulator=new Rx9070XtSimulator({sandboxSharedDir:root,stepIntervalMs:2});
  const deps={simulator,runtimeTempDir:sandbox,dshHome:sandbox,pollIntervalMs:10};
  let route:WebRoute;
  const host=mountComfyScratchHost(createDshHostAdapter({
    webServer:{register(r:WebRoute){route=r;return ()=>{};}},connection:{requestRejection:()=>undefined},
    tools:{register:()=>()=>{}},effect:()=>{},on:()=>{}
  } as never,{simulatorMode:'rx9070xt_twin',comfySharedDir:root,defaultGateMode:'review_first'},deps),deps);
  const events:string[]=[];
  async function request(endpoint:string,body?:unknown){
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]) as unknown as IncomingMessage;
    req.headers={'sec-fetch-site':'same-origin','content-type':'application/json'};
    req.method=body?'POST':'GET';req.url='/comfy-scratch/api/'+endpoint;
    let bytes=Buffer.alloc(0);
    const res={setHeader(){},write(frame:string){events.push(frame);return true;},
      end(data:Buffer|string){bytes=Buffer.from(data??'');}} as unknown as ServerResponse;
    await route.handler(req,res);
    expect(res.statusCode,bytes.toString('utf8',0,400)).toBe(200);
    return bytes.length?JSON.parse(bytes.toString()):undefined;
  }
  try{
    await mkdir(root,{recursive:true});
    await request('events');
    const workspace=buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const params=workspace.blocks.output_1!.params;
    expect(params.exportCleanCutout).toBe(false);
    Object.assign(params,{exportCleanCutout:true,exportMangaScreentone:true});
    const sub=await request('queue/submit',{workspace,userApproved:true});
    expect(sub.ok).toBe(true);
    const original:GalleryArtworkRecord=await vi.waitFor(async()=>{
      const entries:GalleryArtworkRecord[]=(await request('gallery/list')).entries;
      const found=entries.find(e=>e.jobId===sub.job.jobId);
      expect(found?.imageUrls).toHaveLength(3);
      return found!;
    },{timeout:12000});
    const derived=await request('gallery/postprocess',{entryId:original.entryId,action:'extract_clean_cutout'});
    expect(derived.entryId).not.toBe(original.entryId);
    const asset=await readFile(path.join(root,'gallery','assets',derived.entryId+'_0.png'));
    expect(asset.includes(Buffer.from('comfy_scratch_ast'))).toBe(true);
    const entryIds=[original.entryId,derived.entryId];
    const meta={characterName:'青雨',identityTags:['silver hair']};
    const created=await request('storyboard/create-character-sheet-tabs',meta);
    expect(created.tabs.slice(1).every((t:StoryboardTab)=>t.workspace.gateMode==='review_first')).toBe(true);
    expect(created.createdTabIds).toHaveLength(4);
    const sheet=await request('storyboard/compose-character-sheet',{...meta,entryIds});
    expect(sheet.paletteHex.length).toBeGreaterThanOrEqual(4);
    expect(sheet.paletteHex.length).toBeLessThanOrEqual(6);
    expect(decodePngToRgba(await readFile(sheet.files[0])).width).toBe(2400);
    expect(JSON.parse(await readFile(sheet.files[1],'utf8'))).toEqual(sheet.characterCard);
    const imported=await request('storyboard/import-character-card',{characterCardPath:sheet.files[1]});
    expect(imported.tabs.at(-1).workspace.blocks.prompt_pos_1.params.tags).toContain('silver hair');
    expect(events.join('')).toContain(sheet.entryId);
    for(const layoutTemplate of ['webtoon_vertical_4','manga_asymmetric','director_shot_table']){
      const response=await request('storyboard/export-comic-layout',{entryIds,layoutTemplate,outputFormat:layoutTemplate==='director_shot_table'?'html':'svg',
        speechBubbles:[{style:'burst',panelIndex:0,x:.2,y:.2,width:.4,height:.5,text:'<script>'}]});
      const text=await readFile(response.files[0],'utf8');
      expect(text).toContain('data:image/png;base64,');
      expect(text).toContain('&lt;script&gt;');
    }
    const aligned=await request('storyboard/align-bpm-timeline',{bpm:120,applyToTabs:true});
    expect(aligned.files).toHaveLength(3);
    expect(aligned.tabs[0].notesZh).toContain('00:00:02,000');
    expect((await request('queue')).jobs).toHaveLength(1);
  } finally {await host.dispose();await simulator.stop();await rm(sandbox,{recursive:true,force:true});}
},30000);
