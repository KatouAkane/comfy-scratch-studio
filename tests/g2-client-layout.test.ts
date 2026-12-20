import { browserDelay, chrome, chromeSocket } from './helpers/chromium.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { expect, it } from 'vitest';
import { COMFY_SCRATCH_BASE_CSS } from '../src/client/styles.js';
import { companionPrompt } from '../src/client/scratch/ComfyScratchWorkbench.js';
import { insertBlockAfter, updateBlockParam } from '../src/client/store/workspace-ops.js';
import { buildPresetWorkspaceAst } from '../src/shared/index.js';

import { matchesStoragePlan } from '../src/client/drawers/StorageLedger.js';
import type { ModelStorageEntry } from '../src/shared/model-storage.js';

it('binds disk approval to exactly one reviewed action, file, byte count and expiry', () => {
  const entry:ModelStorageEntry = {id:'demo', root:'shared', relativePath:'test/stale.part',
    category:'test', bytes:17, status:'partial', action:'cleanup'};
  const plan = {ok:true, operation:'cleanup', ticket:'opaque', entries:[{...entry}], totalBytes:17, expiresAt:1500};
  expect(matchesStoragePlan(plan,entry,1499)).toBe(true);
  expect(matchesStoragePlan(plan,entry,1500)).toBe(false);
  expect(matchesStoragePlan(plan,{...entry,action:null},500)).toBe(false);
  for (const change of [{ticket:''},{operation:'archive'},{totalBytes:18},{entries:[entry,entry]},
    ...[{root:'installation'},{id:'changed'},{bytes:0},{category:'x'},{action:null},{status:'duplicate'},
      {relativePath:'other.part'}].map(patch=>({entries:[{...entry,...patch}]}))]) {
    expect(matchesStoragePlan({...plan,...change},entry,500)).toBe(false);
  }
});

it('keeps the entire inline stylesheet at least 40% below G2 baseline', () => {
  // Measured COMFY_SCRATCH_BASE_CSS (including all late patches), not just the facade's source size.
  const baseline = 238805;
  const bytes = Buffer.byteLength(COMFY_SCRATCH_BASE_CSS, 'utf8');
  console.info('initial and total inline CSS bytes', {baseline, bytes});
  expect(bytes).toBeLessThanOrEqual(Math.floor(baseline * .6));
  expect(COMFY_SCRATCH_BASE_CSS).toContain('body[data-ds-dark-theme] .cs-studio-root');
  expect(COMFY_SCRATCH_BASE_CSS).not.toMatch(/@import|\p{Extended_Pictographic}/u);
});

it('uses the active prompt, specialized instruction or Wan motion field', () => {
  const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
  expect(companionPrompt(base)).toMatchObject({key:'text', id:'prompt_pos_1', editable:true});
  const anime = structuredClone(buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'));
  const primary = Object.values(anime.blocks).find(b=>b.kind==='prompt_positive')!;
  Object.assign(primary.params,{tags:['quality'], text:'quality, unique subject'});
  const binding = companionPrompt(anime)!;
  expect(binding).toMatchObject({key:'tags',value:'quality, unique subject'});
  const updated = updateBlockParam(anime,binding.id,binding.key,[...binding.value.split(', '),'sunlight']);
  expect(companionPrompt(updated)?.value).toBe('quality, unique subject, sunlight');
  const edit = insertBlockAfter(base,'image_instruction_edit','prompt_pos_1',{params:{instructionText:'blue hat'}});
  if (!edit.ok) throw Error(edit.check.reasonZh);
  expect(companionPrompt(edit.ast)).toMatchObject({key:'instructionText', value:'blue hat', tags:false});
  const motion = insertBlockAfter(base,'video_motion_i2v','vae_1',{params:{engineMode:'wan_i2v',motionPrompt:'clouds'}});
  if (!motion.ok) throw Error(motion.check.reasonZh);
  expect(companionPrompt(motion.ast)).toMatchObject({key:'motionPrompt', value:'clouds', tags:false});
});


it('follows explicit conditioning inputs before a fallback prompt block', () => {
  const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
  const sampler = base.blocks.sampler_1!;
  const alt = {...base.blocks.prompt_pos_1!,id:'alternate',params:{text:'alternate text'}};
  const routed = {...base, blocks:{...base.blocks,alternate:alt,
    sampler_1:{...sampler,inputs:{...sampler.inputs,positive_in:alt.id}}}};
  expect(companionPrompt(routed)).toMatchObject({id:'alternate',key:'text',value:'alternate text'});
  const control = {...alt,kind:'controlnet_guidance' as const,id:'control',inputs:{positive_in:alt.id}};
  const conditioned = {...routed, blocks:{...routed.blocks,control,
    sampler_1:{...sampler,inputs:{...sampler.inputs,positive_in:control.id}}}};
  expect(companionPrompt(conditioned)).toMatchObject({id:'alternate',key:'text',value:'alternate text'});
});

// No package download, remote driver or sandbox override. The test reports SKIP if no browser is installed.
const fixture = String.raw`
import { PromptLibrary } from './src/client/scratch/PromptSnippetShelf.tsx';
import { DanbooruTagEditor } from './src/client/scratch/DanbooruTagEditor.tsx';
import { PromptSlotBuilder } from './src/client/scratch/PromptSlotBuilder.tsx';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { apply } from './src/client/index.tsx';
import { getSharedStudioStore, resetSharedStudioStoreForTest } from './src/client/store/studio-store.ts';

const slots = new Map(), dispose = [], metrics = [];
const shell = document.getElementById('host');
const wait = () => new Promise(done => setTimeout(done, 60));
const modal = '.cs-drawer-panel,.cs-lora-drawer,.cs-train-drawer';
let phase = 'startup';
function check(ok, message) { if (!ok) throw Error(phase + ': ' + message); }
function must(selector) {
  const node = shell.querySelector(selector);
  check(node, 'missing ' + selector);
  return node;
}
function hit(selector) {
  const node = must(selector);
  const box = node.getBoundingClientRect(), frame = shell.getBoundingClientRect();
  const visible = box.width > 0 && box.height > 0 && box.top >= frame.top - .5 && box.left >= frame.left - .5 &&
    box.right <= frame.right + .5 && box.bottom <= frame.bottom + .5 && getComputedStyle(node).visibility === 'visible';
  check(visible, selector + ' out of bounds ' + JSON.stringify(box));
  const front = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  check(node.contains(front), selector + ' obstructed by ' + front?.className);
  return node;
}
function luminance(color) {
  check(/^rgb\(/.test(color), 'expected opaque foreground/background: ' + color);
  const [r,g,b] = color.match(/[\d.]+/g).map(n => Number(n) / 255)
    .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  return .2126*r + .7152*g + .0722*b;
}
function contrast(selector) {
  const css = getComputedStyle(hit(selector));
  check(css.backgroundImage === 'none' && css.opacity === '1', 'non-solid control ' + selector);
  const a = luminance(css.color), b = luminance(css.backgroundColor);
  const ratio = (Math.max(a,b) + .05) / (Math.min(a,b) + .05);
  check(ratio >= 4.5, selector + ' contrast ' + ratio);
  return ratio.toFixed(2);
}
async function escape() {
  flushSync(() => window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',cancelable:true,bubbles:true})));
  await wait();
  check(!shell.querySelector(modal), 'Escape did not close panel');
}
async function run() {
  // Real client registration, styles, selectors and store; only the host and its I/O are fixtures.
  apply({
    effect: fn => { const off = fn(); if (typeof off === 'function') dispose.push(off); },
    locale: { register() {}, bind: () => key => key }, sidebarRightTabs: { register() {} },
    slots: { inject: (_, fn) => fn(), register: ({name}, component) => {slots.set(name, component);} },
    inject() {},
  });
  const entries = Array.from({length: 33}, (_, i) => ({
    entryId:'art_'+i, jobId:'job_'+i, workspaceId:'ws', tier:'balanced_864p', arch:'krea2',
    titleZh:'作品 '+i, starred:false, seed:i, imageUrls:[], loraNames:[], totalSteps:12,
    createdAt:'2025-12-01T12:00:00.000Z', positivePromptPreview:'studio lighting', baseModelName:'fixture',
  }));
  const store = getSharedStudioStore();
  const file = {id:'stale', root:'shared', relativePath:'test/abandoned.part',
    category:'test', bytes:17, status:'partial', action:'cleanup'};
  const calls = [];
  const snippets = [{id:'s1',labelZh:'视角测试',kind:'style',chinese:'俯拍',english:'from above'}];
  const importedTitle = '潮路文库 · 镜头手部配方';
  const boardTabs = [
    {tabId:'shot_a', shotCode:'Shot 1', titleZh:'原镜头', notesZh:'', workspace:store.getSnapshot().workspace,
      status:'draft', lastJobId:null, lastGalleryEntryId:null, latestOutputUrl:null, updatedAt:store.getSnapshot().workspace.updatedAt},
    {tabId:'shot_b', shotCode:'Shot 2', titleZh:'备选镜头', notesZh:'', workspace:store.getSnapshot().workspace,
      status:'draft', lastJobId:null, lastGalleryEntryId:null, latestOutputUrl:null, updatedAt:store.getSnapshot().workspace.updatedAt},
  ];
  async function studioAction(route,body) {
    calls.push([route,body]);
    if (route==='env/storage/scan') return {ok:true, entries:[file,{...file,id:'notice',status:'duplicate',
      relativePath:'test/keep.gguf',action:null}], totalBytes:34,byCategory:{test:34},truncated:true};
    if (route==='env/storage/prepare' && body.operation==='cleanup' && body.ids.join(',')==='stale') {
      return {ok:true, operation:'cleanup', entries:[file], totalBytes:17, expiresAt:Date.now()+180000, ticket:'opaque-preview'};
    }
    if (route==='presets/snippets/list') return {ok:true,snippets:[...snippets]};
    if (route==='presets/snippets/save') return {ok:true,snippet:{...body,id:'s2'}};
    if (route==='presets/snippets/delete') return {ok:true,deleted:body.id==='s2'};
    if (route==='presets/import-csrecipe') return {ok:true, workspace:{...store.getSnapshot().workspace, title:importedTitle},
      dependencyReport:{missingModelPacks:[], missingCustomNodes:[]}};
    if (route==='macros') return {ok:true,customMacros:[]};
    throw Error('unsupported host fixture: '+route);
  }
  async function storyboard(route, body) {
    calls.push(['storyboard/' + route, body]);
    if (route === 'list') return {ok:true, activeTabId:'shot_a', tabs:boardTabs.map(t=>({...t}))};
    if (route === 'update-meta') {
      const target = boardTabs.find(t=>t.tabId===body.tabId);
      if (target && typeof body.titleZh === 'string') target.titleZh = body.titleZh;
      return {ok:true};
    }
    return {ok:true};
  }
  Object.assign(store, {transport: {studioAction, storyboard, fetchGallery: async () => ({ok:true, entries})}});
  async function click(node) {
    check(node && !node.disabled, 'missing or disabled action');
    flushSync(()=>node.click()); await wait();
  }
  function button(box,label) {
    return [...box.querySelectorAll('button')].find(el=>el.textContent.trim()===label);
  }
  store.setLearningMode(false);
  note('registering slots');
  const view = createRoot(shell);
  const capture = Number(new URL(location.href).searchParams.get('capture'));
  if (capture) {
    document.body.toggleAttribute('data-ds-dark-theme', capture===1200);
    shell.style.width = capture+'px';
    const Slot=slots.get(capture===460?'sidebar.right.pane.tab':'main');
    flushSync(()=>view.render(<Slot/>));
    await wait();
    note('CAPTURE '+capture);
    return;
  }
  // Read back actual PNG pixels for each host; no viewport emulation or component CSS overrides.
  const captures = Array.from(document.querySelectorAll('img[data-capture]'));
  check(captures.length===2, 'missing frame');
  for (const img of captures) {
    const width = Number(img.dataset.capture);
    note('reading '+width+' pixels');
    check(img.naturalWidth>=width && img.naturalHeight>=840, 'incomplete screenshot');
    const canvas=document.createElement('canvas');
    canvas.width=width; canvas.height=840;
    const ctx=canvas.getContext('2d');
    ctx.drawImage(img,0,0);
    const pixels=new Uint32Array(ctx.getImageData(0,0,width,840).data.buffer);
    const colors=(from,to)=>new Set(pixels.subarray(from*width,to*width)).size;
    check(colors(0,165)>25 && colors(165,840)>25, 'empty screenshot for '+width);
  }
  for (const width of [460,1200]) {
    const compact = width === 460;
    const Slot = slots.get(compact ? 'sidebar.right.pane.tab' : 'main');
    shell.style.width = width + 'px';
    note('mount '+width);
    flushSync(() => view.render(<Slot />));
    await wait();
    const root = must(compact ? '.cs-studio-root--right-dock' : '.cs-studio-root--main-wide');
    check(root.clientWidth === width && root.clientHeight === 840, 'incorrect host geometry');
    for (const dark of [false,true]) {
      document.body.toggleAttribute('data-ds-dark-theme', dark);
      await wait();
      phase = width + 'x840 ' + (dark ? 'dark' : 'light');
      note('geometry '+phase);
      check(root.scrollWidth <= root.clientWidth, 'horizontal overflow ' + root.scrollWidth);
      check(!root.querySelector(modal), 'a drawer is open at rest');
      if (compact) {
        await click(hit('[data-aux-tab="simple"]'));
        check(!root.querySelector('.cs-stage-host'), 'duplicate bottom stage');
        const prompt = hit('.cs-simple-textarea');
        check(prompt.clientHeight >= 4 * parseFloat(getComputedStyle(prompt).lineHeight), 'fourth line clipped');
        check(prompt.value.match(/[\u4e00-\u9fff]/), 'default description should be Chinese');
        check(root.querySelectorAll('.cs-run-btn:not(.cs-run-btn--split-idle)').length===1 &&
          root.querySelectorAll('[data-action="run-generate"]').length===1, 'duplicate primary action');
        await click(hit('[data-action="switch-to-blocks-mode"]'));
        const layoutKeys = ['global','aux'].map(k=>'comfy-scratch.layout.'+k+'.v1');
        const saved = layoutKeys.map(k=>localStorage.getItem(k));
        for (const size of [340,599,780,1020,1280,460]) {
          shell.style.width=size+'px';
          await wait();
          check(root.dataset.csViewMode==='blocks', 'blocks lost on resize to '+size);
          check(root.scrollWidth<=size && hit('.cs-header-bar').getBoundingClientRect().height===44,
            'invalid header at '+size+' (root '+root.scrollWidth+', height '+must('.cs-header-bar').getBoundingClientRect().height+')');
          if (size<600) check(!root.querySelector('.cs-stage-host'), 'bottom stage at '+size);
        }
        check(layoutKeys.every((k,i)=>localStorage.getItem(k)===saved[i]), 'resize overwrote a layout key');
        const surface=must('.cs-canvas-surface');
        surface.scrollTop=surface.scrollHeight;
        const scroll=surface.scrollTop;
        flushSync(()=>store.openEnvDrawer({tab:'bootstrap'}));
        await wait();
        const cards=()=>shell.querySelectorAll('[data-pack-card]').length;
        check(cards()===3,'default models');
        const expand=must('[data-action="toggle-model-catalog"]');
        await click(expand);
        check(cards()===20 && must('[data-pack-cat="all"]'),'catalog did not expand');
        await click(must('[data-pack-cat="anime_illustration"]'));
        check(cards()>0 && cards()<20,'category ignored');
        await click(expand);
        check(cards()===3 && !shell.querySelector('[data-pack-cat]'),'failed to return to featured models');
        const sheet=must('.cs-env-drawer .cs-drawer-body');
        sheet.scrollTop=sheet.scrollHeight;
        await click(hit('[data-env-tab="existing"]'));
        check(sheet.scrollTop===0, 'new settings tab retained the previous offset');
        await escape();
        check(must('.cs-canvas-surface')===surface && surface.scrollTop===scroll,
          'studio lost its scroll position '+scroll+' to '+surface.scrollTop);
        await click(hit('[data-aux-tab="preview"]'));
        shell.style.width='340px';await wait();
        check(root.dataset.csViewMode==='preview','preview lost on resize');
        shell.style.width=width+'px';await wait();
        if (!must('.cs-preview-prompt').open) await click(hit('.cs-preview-prompt summary'));
      }
      if (!compact && !dark) {
        const auxKey = 'comfy-scratch.layout.aux.v1', globalKey = 'comfy-scratch.layout.global.v1';
        const previousAux = localStorage.getItem(auxKey);
        check(JSON.parse(previousAux).auxTab==='preview', 'missing dock preference');
        await click(hit('[data-action="switch-to-blocks-mode"]'));
        for (const [pane, start, change] of [['palette',248,8],['stage',384,-8]]) {
          const bar=hit('.cs-v-resizer--'+pane);
          check(bar.parentElement.id===bar.getAttribute('aria-controls'), 'unbound divider');
          const press=key=>flushSync(()=>bar.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true})));
          press('ArrowRight');
          check(Number(bar.getAttribute('aria-valuenow'))===start+change &&
            JSON.parse(localStorage.getItem(globalKey))[pane+'Width']===start+change, 'divider key ignored');
          press('Enter');
          check(Number(bar.getAttribute('aria-valuenow'))===start, 'divider reset failed');
        }
        await click(hit('[data-action="toggle-palette-pane"]'));
        const collapsed = localStorage.getItem(globalKey);
        check(JSON.parse(collapsed).paletteCollapsed, 'desktop palette did not collapse');
        shell.style.width='860px';await wait();
        await click(hit('[data-action="toggle-palette-pane"]'));
        const palette = must('.cs-palette-host--sheet-open');
        await Promise.all(palette.getAnimations().map(animation => animation.finished));
        hit('.cs-palette-host--sheet-open');
        await escape();
        check(!root.querySelector('.cs-palette-scrim'), 'scrim remained after closing palette');
        shell.style.width='460px';await wait();
        await click(hit('[data-aux-tab="simple"]'));
        check(JSON.parse(localStorage.getItem(globalKey)).viewMode==='simple', 'wrong global key');
        check(localStorage.getItem(auxKey)===previousAux, 'narrow desktop changed the dock preference');
        shell.style.width=width+'px';await wait();
      }
      hit('.cs-stage-host');
      if (compact) await click(hit('[data-action="toggle-compute-menu"]'));
      const ratios = [contrast(compact ? '.cs-compute-popover .cs-tier-btn--active' : '.cs-tier-btn--active')];
      if (compact) {
        ratios.push(contrast('.cs-vae-badge-inline'));
        await click(hit('[data-action="toggle-compute-menu"]'));
      }
      ratios.push(contrast('.cs-run-btn'));
      if (compact) {
        ratios.push(contrast('.cs-compact-prompt textarea'));
        const active = must('.cs-compact-prompt textarea');
        check(active.value.trim(), 'prompt is empty');
        const placeholder = getComputedStyle(active,'::placeholder');
        check(placeholder.color===getComputedStyle(active).color && placeholder.opacity==='1',
          'placeholder does not use the measured prompt ink');
      }
      metrics.push([phase, getComputedStyle(root).backgroundColor, ratios]);
      if (compact && !dark) {
        await click(hit('[data-aux-tab="simple"]'));
        await click(hit('[data-action="coach-skip"]'));
        await click(hit('[data-aux-tab="preview"]'));
        await click(hit('[data-action="toggle-compute-menu"]'));
        await click(must('[data-action="reopen-guided-tutorial"]'));
        check(must('[data-coach-mark]').textContent.includes('1/5') && must('.cs-coach-target'),
          'first step did not reopen from preview');
        await click(hit('[data-action="coach-skip"]'));
        check(!root.querySelector('[data-coach-mark]'),'guide did not dismiss');
        await click(hit('[data-aux-tab="preview"]'));
      }
      // Use actual drawer entry points and Escape listeners. No approval, run, or download is submitted.
      for (const [panel, open] of [
        ['.cs-env-drawer', () => store.openEnvDrawer()],
        ['.cs-lora-drawer', () => store.openLoraDrawer({autoProbe:false})],
        ['.cs-train-drawer', () => store.openTrainingDrawer()],
        ['.cs-wf-drawer', () => store.openWorkflowDoctorDrawer()],
        ['.cs-sweep-drawer', () => store.openSweepDrawer()],
        ['.cs-gallery-drawer', () => hit('[data-action="open-gallery-drawer"]').click()],
      ]) {
        phase = width + ' ' + (dark ? 'dark ' : 'light ') + panel;
        note('enter '+phase);
        flushSync(open);
        await wait();
        const drawer = hit(panel);
        luminance(getComputedStyle(drawer).backgroundColor);
        if (panel === '.cs-env-drawer' && compact) {
          const scans = () => calls.filter(([r])=>r==='env/storage/scan');
          check(scans().length===Number(dark), 'automatic storage request before inspection');
          await click(must('[data-env-tab="inspect"]'));
          await click(must('[data-storage-ledger] summary'));
          const ledger = must('[data-storage-ledger]');
          check(scans().length===Number(dark), 'automatic scan on expand');
          await click(button(ledger,'重新盘点'));
          check(scans().length===Number(dark)+1 && JSON.stringify(scans().at(-1)[1])==='{}', 'explicit POST scan');
          check(ledger.querySelector('meter')?.value===34 && ledger.textContent.includes('部分结果'), 'partial totals');
          check(ledger.textContent.includes('仅供参考') && ledger.querySelectorAll('button').length===2, 'advisory action');
          await click(button(ledger,'预览清理'));
          const confirm = must('[data-storage-confirm]');
          check(confirm.disabled && ledger.textContent.includes(file.relativePath), 'no review barrier');
          check(!ledger.textContent.includes('opaque-preview'), 'ticket exposed');
          await click(must('[data-storage-ledger] input[type=checkbox]'));
          check(!confirm.disabled, 'review did not enable explicit confirmation');
          await click(button(ledger,'取消'));
          check(!ledger.querySelector('[data-storage-confirm]'), 'cancel did not disarm');
          check(!calls.some(([route])=>route==='env/storage/commit'), 'unexpected automatic commit');
        }
        if (panel === '.cs-lora-drawer') {
          check(drawer.querySelector('.cs-lora-lock-pill')?.textContent.includes('人工确认'), 'lost confirmation cue');
        }
        if (panel === '.cs-gallery-drawer') {
          const count = () => drawer.querySelectorAll('[data-gallery-entry]').length;
          check(count() >= 8 && count() < entries.length, 'windowing failed: ' + count());
          const lastPage = drawer.querySelectorAll('.cs-gallery-grid[role="group"]')[4];
          lastPage.focus();
          await wait();
          check(lastPage.querySelector('[data-gallery-entry="art_32"]'), 'focus did not mount last page');
          const toggle = [...drawer.querySelectorAll('button')].find(b => b.textContent === '显示全部作品');
          flushSync(() => toggle.click());
          check(count() === entries.length, 'show-all fallback');
          await escape();
          flushSync(() => store.openGalleryDrawer());
          await wait();
          check(must('.cs-gallery-drawer').querySelectorAll('[data-gallery-entry]').length === entries.length,
            'gallery controls reset on close');
          flushSync(() => [...must('.cs-gallery-drawer').querySelectorAll('button')]
            .find(b => b.textContent === '按需显示作品').click());
        }
        await escape();
      }
      if (!compact && dark) {
        phase = 'external recipe import refreshes active shot title';
        if (root.dataset.csViewMode !== 'blocks') {
          await click(hit('[data-action="switch-to-blocks-mode"]'));
        }
        await store.manageStoryboard('list');
        await wait();
        check(root.textContent.includes('Shot 1 原镜头') && root.textContent.includes('Shot 2 备选镜头'),
          'initial storyboard tabs missing before recipe import');
        await store.recipe('{"format":"comfy-scratch-recipe"}');
        await wait();
        check(root.textContent.includes('Shot 1 ' + importedTitle), 'active shot title did not refresh in DOM');
        check(!root.textContent.includes('Shot 1 原镜头'), 'stale active shot title lingered in DOM');
        check(root.textContent.includes('Shot 2 备选镜头'), 'inactive shot title mutated unexpectedly');
      }
    }
  }
  check(metrics[0][1] !== metrics[1][1], 'host theme did not switch');
  // Exercise the actual editors against the same store, without relying on the block's fold state.
  phase = 'offline bilingual snippets';
  function Editors() {
    const [tags,change] = React.useState(['from below','(portrait:1.25)']);
    const [text,set] = React.useState('soft light, studio');
    return <PromptLibrary store={store}>
      <PromptSlotBuilder text={text} arch="krea2" onApply={set}/>
      <DanbooruTagEditor tags={tags} onChange={change}/>
      <output id="natural-value">{text}</output><output id="tags-value">{tags.join(', ')}</output>
    </PromptLibrary>;
  }
  flushSync(()=>view.render(<Editors/>));
  await wait();
  const shelf = must('[data-snippet-library="tags"]');
  const lists = () => calls.filter(([r])=>r==='presets/snippets/list');
  check(!lists().length, 'automatic favorites load');
  await click(shelf.querySelector('summary'));
  check(lists().length===1 && JSON.stringify(lists()[0][1])==='{}', 'explicit POST list');
  await click(button(shelf,'前置英文'));
  check(must('#tags-value').textContent==='from above, from below, (portrait:1.25)', 'tag prefix or weight loss');
  await click(button(must('[data-snippet-warning="view"]'),'移除 from below'));
  check(must('#tags-value').textContent==='from above, (portrait:1.25)', 'wrong conflict removed');
  const natural = must('[data-snippet-library="natural"]');
  await click(natural.querySelector('summary'));
  await click(button(natural,'前置中文'));
  check(must('#natural-value').textContent==='俯拍, soft light, studio', 'Chinese template was not prepended');
  phase = 'save bilingual snippet';
  await click(natural.querySelector(':scope details > summary'));
  const input = natural.querySelector('fieldset input');
  check(input instanceof HTMLInputElement, 'missing save label');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'样例');
  flushSync(()=>input.dispatchEvent(new Event('input',{bubbles:true})));
  await click(button(natural,'用当前提示词填中文'));
  await click(button(natural,'保存到本地'));
  check(shelf.textContent.includes('样例'), 'save not shared with sibling editor');
  await click(button(natural,'移除收藏'));
  check(!calls.some(([route])=>route==='presets/snippets/delete'), 'delete not confirmed');
  await click(button(natural,'确认移除「样例」'));
  check(!shelf.textContent.includes('样例'), 'delete not reflected in other editor');
  view.unmount(); resetSharedStudioStoreForTest();
  for (const off of dispose.reverse()) off();
  check(!document.querySelector('style[data-plugin="dsh-plugin-comfy-scratch"]'), 'stylesheet survived disposal');
  document.getElementById('status').textContent = 'PASS ' + JSON.stringify(metrics);
}
function note(text) { document.getElementById('status').textContent=text; }
window.addEventListener('load',()=>run().catch(error=>note('FAIL '+phase+': '+error.message)), {once:true});
`;

it.skipIf(!chrome)('mounts actual client slots at 460x840 and 1200x840 in both DSH themes (requires Chromium)', async () => {
  const bundle = buildSync({
    stdin: {contents:fixture, resolveDir:process.cwd(), loader:'tsx'}, bundle:true, write:false,
    format:'iife', platform:'browser', jsx:'automatic', target:'chrome124',
    define:{'process.env.NODE_ENV':'"production"'},
  }).outputFiles[0]!.text;
  const dir = mkdtempSync(join(tmpdir(),'comfy-dock-'));
  let browser: Awaited<ReturnType<typeof chromeSocket>> | undefined;
  try {
    const file = join(dir,'index.html');
    // Size the DSH host, not the component. No app styles or browser metrics are overridden.
    const html = '<!doctype html><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; img-src data:">' +
      '<body style="margin:0"><div id="host" style="height:840px"></div><pre id="status">before bundle</pre>' +
      '<script>window.addEventListener("error",e=>{document.getElementById("status").textContent="SCRIPT "+e.message+" line "+e.lineno});</script>' +
      '<script>' + bundle.replace(/<\/script/gi,'<\\/script') + '</script>';
    writeFileSync(file,html);
    const chromeSession = browser = await chromeSocket(dir);
    const { targetId } = await chromeSession.send('Target.createTarget', {url:'about:blank'});
    const { sessionId } = await chromeSession.send('Target.attachToTarget',{targetId,flatten:true});
    async function navigate(capture?: number) {
      const suffix = capture ? '?capture=' + capture : '?verify';
      await chromeSession.send('Page.navigate',{url:pathToFileURL(file).href+suffix},sessionId);
      let outcome = '';
      for (let attempt = 0; attempt < 650; attempt++) {
        const response = await chromeSession.send('Runtime.evaluate', {
          expression: "document.getElementById('status')?.textContent", returnByValue:true,
        },sessionId);
        const current = (response.result as {value?:unknown})?.value;
        if (typeof current === 'string') outcome = current;
        if (/^(FAIL |SCRIPT |PASS )/.test(outcome) || outcome === 'CAPTURE ' + capture) break;
        await browserDelay(50);
      }
      return outcome;
    }
    const captures:[number,string][]=[];
    for (const width of [460,1200]) {
      expect(await navigate(width)).toBe('CAPTURE '+width);
      const png = await chromeSession.send('Page.captureScreenshot', {
        format:'png', captureBeyondViewport:false, clip:{x:0,y:0,width,height:840,scale:1},
      },sessionId);
      const bytes = Buffer.from(String(png.data ?? ''),'base64');
      expect(bytes.subarray(1,4).toString()).toBe('PNG');
      expect([bytes.readUInt32BE(16),bytes.readUInt32BE(20)]).toEqual([width,840]);
      captures.push([width, 'data:image/png;base64,'+bytes.toString('base64')]);
    }
    // Keep only short diagnostics in CI; both profile and screenshots are disposable.
    const images = captures.map(([w,src])=>'<img hidden data-capture="'+w+'" src="'+src+'">').join('');
    writeFileSync(file,html.replace('<script>',()=>images+'<script>'));
    const outcome = await navigate();
    console.info('rendered studio: theme and contrast',outcome);
    expect(outcome).toMatch(/^PASS /);
  } finally {
    try { await browser?.close(); }
    finally { rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:175}); }
  }
}, 85000);
