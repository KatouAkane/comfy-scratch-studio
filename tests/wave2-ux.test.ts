import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { COMFY_SCRATCH_BASE_CSS as css } from '../src/client/styles.js';
import { splitWeightedTag, toggleTagWeight } from '../src/client/scratch/DanbooruTagEditor.js';
import { StudioStore, formatCollapsedBlockSummary } from '../src/client/store/index.js';
import { EnvironmentSetupDrawer } from '../src/client/drawers/EnvironmentSetupDrawer.js';
import { ComfyScratchWorkbench, companionPrompt } from '../src/client/scratch/ComfyScratchWorkbench.js';
import { SimpleModePanel } from '../src/client/scratch/SimpleModePanel.js';
import { buildPresetWorkspaceAst, CURATED_BASE_MODEL_PACKS } from '../src/shared/index.js';
import { assertStaticLaunch, ProcessManager } from '../src/host/process-manager.js';
import { createHostSettingsReader } from '../src/host/host-settings.js';
import { createMockTrustedComfyLayout } from './helpers/trusted-comfy-fixture.js';

it('keeps one theme entry and every rounded capsule pair', () => {
  expect(css).toContain('--cs-nav-bg:#32465d;--cs-nav-fg:#edf5ff');
  expect(css).toContain('--cs-warn:var(--cs-state-warn)');
  expect(css.match(/data-ds-dark-theme/g)).toHaveLength(1);
  expect(css.match(/corner-shape: round/g)).toHaveLength(65);
  expect(css).not.toContain('var(--action)');
  expect(css).toContain('.cs-env-sidebar-nav .cs-drawer-tab--active{background:var(--cs-accent);color:var(--cs-on)');
});

it('rejects hardcoded light-surface #fff/#fde68a foregrounds and unsynced background transitions in static CSS', () => {
  const allowColor = new Set(['.cs-param-hint-bubble strong', '.cs-stage-arch-tag']);
  const allowTransition = new Set(['.cs-split-handle', '.cs-stack-dropzone']);
  const lightSurfaceBgs = ['var(--cs-card', 'var(--cs-muted', 'var(--cs-lift', 'transparent', 'none'];
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const violations: string[] = [];
  for (const m of stripped.matchAll(/([^{}@;]+?)\{([^{}]+)\}/g)) {
    const sel = m[1]!.replace(/\s+/g, ' ').trim();
    const body = m[2]!;
    if (/(?<![-\w])color\s*:\s*(?:#fff\b|#ffffff\b|#fde68a\b|white\b)/i.test(body) && !allowColor.has(sel)) {
      const bg = body.match(/(?<![-\w])background(?:-color)?\s*:\s*([^;]+)/i)?.[1]?.trim() ?? '';
      const isPaleYellow = body.toLowerCase().includes('#fde68a');
      const isLightOrMissing = !bg || lightSurfaceBgs.some((tok) => bg.includes(tok));
      if (isLightOrMissing || (isPaleYellow && !/rgba\(\s*[0-4]?\d\s*,|#[0-3]/i.test(bg))) {
        violations.push(`COLOR [${sel}] bg=${bg || 'NONE'}`);
      }
    }
    const tr = body.match(/(?<![-\w])transition\s*:\s*([^;]+)/i)?.[1];
    if (tr && !allowTransition.has(sel) && /\bbackground(?:-color)?\b/i.test(tr) && !/(?<![-\w])color\b/i.test(tr)) {
      violations.push(`TRANSITION [${sel}] ${tr.trim()}`);
    }
  }
  expect(violations).toEqual([]);
});

it('shows three light models, accounts for hidden selections, and keeps all categories reachable', () => {
  const store = new StudioStore({ transport: {} });
  const render = () => renderToStaticMarkup(React.createElement(EnvironmentSetupDrawer, {
    store, snapshot: store.getSnapshot(), fullPage: true,
  }));
  try {
    store.openEnvDrawer({ tab: 'bootstrap' });
    const initial = render();
    expect(initial.match(/data-pack-card=/g)).toHaveLength(3);
    expect(initial.match(/class="cs-env-fit[ "]/g)).toHaveLength(6);
    expect(initial).toContain('data-hidden-selection="essential_upscale_vae_kit"');
    expect(initial).not.toMatch(/ROCm|RX 9070 XT/);
    for (const pack of CURATED_BASE_MODEL_PACKS.filter(p => p.minVramGbRecommended > 8)) {
      expect(initial).not.toContain('data-pack-card="' + pack.packId + '"');
    }
    store.setEnvCategoryFilter('all');
    expect(render().match(/data-pack-card=/g)).toHaveLength(20);
    store.setEnvTab('existing');
    expect(render()).toContain('扫描不会授权启动');
  } finally { store.dispose(); }
});

it.each(['break_dimension_cinema_lighting', 'delicate_brush_anime_wallpaper'] as const)(
  'shows Chinese scenes without altering model inputs for %s', preset => {
    const store = new StudioStore({ transport: {}, initialWorkspace: buildPresetWorkspaceAst(preset) });
    try {
      const snapshot = store.getSnapshot();
      const original = companionPrompt(snapshot.workspace)!;
      const simple = (value: string) => renderToStaticMarkup(React.createElement(SimpleModePanel, {
        snapshot, store, activeTier: 'balanced_864p', promptBinding: { ...original, value },
        onExpandBlocks() {}, onOpenTemplates() {},
      }));
      const html = simple(original.value);
      expect(html).toMatch(/<textarea[^>]*>[\u4e00-\u9fff]/);
      expect(html).toContain('查看英文生图词</summary><p>' + original.value);
      expect(simple('my own light')).toContain('>my own light</textarea>');
      expect(html).not.toContain('cs-run-btn');
      expect(companionPrompt(store.getSnapshot().workspace)).toEqual(original);
      store.selectBlock(snapshot.workspace.rootHatId);
      store.toggleSmartCompactView();
      if (!store.getSnapshot().workspace.blocks[original.id]?.collapsed) {
        store.toggleBlockCollapsed(original.id);
      }
      const wide = renderToStaticMarkup(React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store }));
      expect(wide).toContain('class="cs-scene"');
      expect(wide).not.toContain('让 DeepSeek');
      const foldedPrompt = wide.split('data-block-kind="prompt_positive"')[1]?.split('data-block-kind=')[0];
      expect(foldedPrompt).toContain('data-block-collapsed="true"');
      expect(foldedPrompt).toContain('cs-block-summary-pill');
      expect(foldedPrompt).toContain(preset === 'break_dimension_cinema_lighting' ? '暮色里' : '少女独自');
      expect(foldedPrompt).not.toContain(original.value.slice(0, 20));
      expect(wide).toContain('data-block-collapsed="true"');
      for (const row of wide.split('data-block-collapsed="true"').slice(1)) {
        const header = row.split('aria-label="展开积木"')[0]!;
        expect(header).toContain('cs-block-summary-pill');
        expect(header).not.toMatch(/cs-block-badge|aria-label="移除积木"|cs-arch-pill/);
      }
    } finally { store.dispose(); }
  });

it('pins both executable paths and rejects missing static configuration', () => {
  const root = mkdtempSync(join(tmpdir(), 'comfy-launch-'));
  try {
    const cwd = join(root, 'ComfyUI');
    const pythonCommand = join(root, 'python.exe');
    mkdirSync(cwd);
    writeFileSync(pythonCommand, 'synthetic fixture');
    const spec = { cwd, pythonCommand };
    const config = { hostConfiguredInstallDir: root, hostConfiguredPythonPath: pythonCommand };
    expect(() => assertStaticLaunch(spec, config)).not.toThrow();
    expect(() => assertStaticLaunch(spec)).toThrow(/静态配置/);
    const other = join(root, 'other');
    mkdirSync(other);
    const alternate = join(other, 'python.exe');
    writeFileSync(alternate, 'synthetic fixture');
    expect(() => assertStaticLaunch({ ...spec, cwd: other }, config)).toThrow(/静态配置/);
    expect(() => assertStaticLaunch({ ...spec, pythonCommand: alternate }, config)).toThrow(/静态配置/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('rejects a previously trusted layout before spawn in static-only mode and still allows external attachment', async () => {
  const root = mkdtempSync(join(tmpdir(), 'comfy-static-policy-'));
  try {
    const fixture = await createMockTrustedComfyLayout(root);
    let staticOnly = true;
    let externalReady = false;
    let launches = 0;
    const settings = createHostSettingsReader({
      comfyInstallDir: fixture.comfyCodeDir, comfySharedDir: fixture.sharedDir,
      simulatorMode: 'disabled', staticColdStartOnly: { get: () => staticOnly },
    });
    const manager = (pinned: boolean) => new ProcessManager({
      settings, runtimeTempDir: join(root, 'runtime'), probeReady: async () => externalReady,
      trustContext: {
        ...fixture.trustContext,
        ...(pinned ? {
          hostConfiguredInstallDir: fixture.packageRoot, hostConfiguredPythonPath: fixture.pythonExecPath,
        } : {}),
      },
      resolvePythonExecutable: () => fixture.pythonExecPath,
      spawner: () => { launches++; throw new Error('fixture reached spawn'); },
    });

    const existing = manager(false);
    await expect(existing.ensureReady()).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(launches).toBe(0);
    externalReady = true;
    await existing.ensureReady();
    expect(existing.ownershipMode).toBe('external_attached');
    expect(launches).toBe(0);
    externalReady = false;
    await expect(manager(true).ensureReady()).rejects.toThrow('fixture reached spawn');
    staticOnly = false;
    await expect(existing.ensureReady()).rejects.toThrow('fixture reached spawn');
    expect(launches).toBe(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('renders literal tag parentheses while preserving prompt escapes and control filenames', () => {
  const tag = 'sky_\\(blue\\)';
  expect(splitWeightedTag(tag).body).toBe('sky_(blue)');
  expect(splitWeightedTag(toggleTagWeight(tag))).toEqual({ body: 'sky_(blue)', weight: '1.15' });
  expect(toggleTagWeight(toggleTagWeight(tag))).toBe(tag);
  const ws = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
  const summary = formatCollapsedBlockSummary({
    ...ws.blocks[ws.rootHatId]!, kind: 'controlnet_guidance',
    params: { imagePath: 'input\\pose.png', controlNetName: 'models/union.safetensors' },
  }, 'illustrious', 'safe_720p');
  expect(summary).toBe('Canny 线稿 · 0.85 · pose.png · union.safetensors');
});

it('refreshes and saves only the active shot title on recipe import', async () => {
  const before = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
  const workspace = { ...before, title: '新配方' };
  const tab = { tabId: 'a', shotCode: 'Shot 1', titleZh: '原镜头', notesZh: '', workspace: before,
    status: 'draft' as const, lastJobId: null, lastGalleryEntryId: null, latestOutputUrl: null, updatedAt: before.updatedAt };
  const writes: unknown[] = [];
  const store = new StudioStore({ initialWorkspace: before, transport: {
    studioAction: async () => ({ workspace, dependencyReport: { missingModelPacks: [], missingCustomNodes: [] } }),
    storyboard: async (route, body) => {
      if (route === 'list') return { ok: true, activeTabId: 'a', tabs: [tab, { ...tab, tabId: 'b' }] };
      writes.push([route, body]);
      return { ok: true };
    },
  } });
  try {
    await store.manageStoryboard('list');
    await store.recipe('{}');
    expect(store.getSnapshot().storyboard?.tabs.map(t => t.titleZh)).toEqual(['新配方', '原镜头']);
    expect(writes).toEqual([['update-meta', { tabId: 'a', titleZh: '新配方' }]]);
  } finally { store.dispose(); }
});
