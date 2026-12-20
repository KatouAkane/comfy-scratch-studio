import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebRoute } from '../src/dsh-ambient.js';
import { apply } from '../src/host/index.js';
import { LoraHub } from '../src/host/lora-hub.js';
import { LoraHubSimulator, Rx9070XtSimulator } from '../src/simulator/index.js';
import {
  COMFY_SCRATCH_BASE_CSS,
  ComfyScratchWorkbench,
  StudioStore,
  applyInpaintRefineIntentHints,
  getActiveChainIds,
  type StudioTransport,
} from '../src/client/index.js';
import { DanbooruTagEditor, resolveDraftToDanbooruTag } from '../src/client/scratch/DanbooruTagEditor.js';
import { getLearningModeContext } from '../src/client/scratch/LearningMode.js';
import { BLOCK_LEARNING_COPY, computeChainGhostSuggestions } from '../src/client/scratch/learning-copy.js';
import {
  BLOCK_CATALOG,
  DANBOORU_BILINGUAL_ENTRIES,
  DANBOORU_CATEGORY_LABELS_ZH,
  buildPresetWorkspaceAst,
  suggestDanbooruTagsForInput,
  translateZhInputToDanbooruTag,
  type BatchSweepCellRuntime,
  type BlockKind,
  type LoraCandidateCard,
  type ScratchWorkspaceAst,
} from '../src/shared/index.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const norm = (v: string) => v.trim().toLowerCase().replace(/[_\s]+/g, ' ');

function makeCard(id: string, extra: Partial<LoraCandidateCard> = {}): LoraCandidateCard {
  return {
    candidateId: id,
    source: 'modelscope',
    title: `Trending ${id}`,
    arch: 'illustrious',
    coverUrl: '',
    triggerWords: ['tw'],
    sizeBytes: 1024 * 1024 * 128,
    downloadUrl: `https://example.invalid/${id}.safetensors`,
    filename: `${id}.safetensors`,
    confirmationToken: `lora_cfm_${id}`,
    ticketExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    ...extra,
  } as LoraCandidateCard;
}

function findChainBlock(ws: ScratchWorkspaceAst, kind: BlockKind) {
  const id = getActiveChainIds(ws).find((bid) => ws.blocks[bid]?.kind === kind);
  return id ? ws.blocks[id] : undefined;
}

describe('T020-W2B: >=500 bilingual Danbooru dictionary & capsule editor', () => {
  it('ships >=500 unique tags with collision-free zh/aliases and substring fallback suggestions', () => {
    expect(new Set(DANBOORU_BILINGUAL_ENTRIES.map((e) => norm(e.en))).size).toBeGreaterThanOrEqual(500);
    const owner = new Map<string, string>();
    for (const entry of DANBOORU_BILINGUAL_ENTRIES) {
      expect(DANBOORU_CATEGORY_LABELS_ZH[entry.category]).toBeTruthy();
      for (const name of new Set([entry.en, entry.zh, ...(entry.aliasesZh ?? [])].map(norm))) {
        const prev = owner.get(name);
        expect(prev === undefined || prev === entry.en, `${name}: ${prev} vs ${entry.en}`).toBe(true);
        owner.set(name, entry.en);
      }
    }
    const ponytail = suggestDanbooruTagsForInput('马尾').map((e) => e.en);
    expect(ponytail[0]).toBe('ponytail');
    expect(ponytail).toEqual(expect.arrayContaining(['high ponytail', 'side ponytail', 'twintails']));
    expect(suggestDanbooruTagsForInput('马尾', 2)).toHaveLength(2);
    expect(suggestDanbooruTagsForInput('剪刀')[0]?.en).toBe('peace sign');
    expect(translateZhInputToDanbooruTag('黑丝').enTag).toBe('black pantyhose');
    expect(translateZhInputToDanbooruTag('(星星眼:1.2)').enTag).toBe('(sparkling eyes:1.2)');
  });

  it('renders English-first capsules with Chinese sub-labels and converts Chinese drafts to English', () => {
    expect(resolveDraftToDanbooruTag(' 马尾 ')).toBe('ponytail');
    expect(resolveDraftToDanbooruTag('(白发:1.2)')).toBe('(white hair:1.2)');
    expect(resolveDraftToDanbooruTag('my custom tag')).toBe('my custom tag');
    const html = renderToStaticMarkup(
      React.createElement(DanbooruTagEditor, {
        tags: ['masterpiece', '(white hair:1.15)', '自创词'],
        onChange: () => {},
      }),
    );
    expect(html).toContain('cs-tag-chip-en');
    expect(html).toContain('大师佳作');
    expect(html).toContain('白发');
    expect(html).toContain('×1.15');
    expect(html).toContain('cs-tag-chip--raw-zh');
    expect(html).toContain('role="combobox"');
    expect(html).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});

describe('T020-W2B: beginner learning mode, encyclopedia cards & ghost slots', () => {
  it('covers every block kind with colloquial copy and computes chain ghost suggestions', () => {
    for (const kind of Object.keys(BLOCK_CATALOG) as BlockKind[]) {
      const copy = BLOCK_LEARNING_COPY[kind];
      expect(copy.nicknameZh.length).toBeGreaterThan(1);
      expect(copy.roleZh.length).toBeGreaterThan(8);
    }
    expect(BLOCK_LEARNING_COPY.model_krea2_loader.nicknameZh).toContain('画风大脑');
    expect(BLOCK_LEARNING_COPY.prompt_positive.nicknameZh).toBe('你想让它长什么样');

    const ws = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
    const kinds = getActiveChainIds(ws).map((id) => ws.blocks[id]!.kind);
    const optional = computeChainGhostSuggestions(kinds, 'illustrious');
    expect(optional.every((s) => !s.required)).toBe(true);
    const missing = computeChainGhostSuggestions(
      kinds.filter((k) => k !== 'prompt_positive' && k !== 'model_illustrious_loader'),
      'illustrious',
    );
    expect(missing.map((s) => s.kind)).toEqual(['model_illustrious_loader', 'prompt_positive']);
    expect(missing.every((s) => s.required)).toBe(true);
  });

  it('toggles learning mode in the store and renders nicknames, ? cards and ghost slots only when on', () => {
    const store = new StudioStore({ transport: {}, initialLearningMode: false });
    expect(store.getSnapshot().learningMode).toBe(false);
    const offHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'right-dock', store }),
    );
    expect(offHtml).toContain('data-action="toggle-learning-mode"');
    expect(offHtml).not.toContain('data-learn-strip');

    store.toggleLearningMode();
    expect(store.getSnapshot().learningMode).toBe(true);
    const promptId = getActiveChainIds(store.getSnapshot().workspace).find(
      (id) => store.getSnapshot().workspace.blocks[id]?.kind === 'prompt_positive',
    )!;
    store.removeBlock(promptId);
    for (const mode of ['main-wide', 'right-dock'] as const) {
      const html = renderToStaticMarkup(React.createElement(ComfyScratchWorkbench, { mode, store }));
      expect(html).toContain('data-cs-learning="on"');
      expect(html).toContain('aria-pressed="true"');
      expect(html).toContain('画风大脑');
      expect(html).toContain('data-learn-strip="sampler_single_pass"');
      expect(html).toContain('data-action="toggle-block-encyclopedia"');
      expect(html).toContain('data-param-hint="steps"');
      expect(html).toContain('data-ghost-kind="prompt_positive"');
      expect(html).toContain('一键补上');
      expect(html).not.toMatch(/\p{Extended_Pictographic}/u);
    }
  });

  it('keeps Wave 2B CSS on the sole dark selector with round corner-shape pills', () => {
    expect(COMFY_SCRATCH_BASE_CSS).toContain('.cs-ghost-slot');
    expect(COMFY_SCRATCH_BASE_CSS.match(/data-ds-dark-theme/g)).toHaveLength(1);
    expect(COMFY_SCRATCH_BASE_CSS).toMatch(/body\[data-ds-dark-theme\] \.cs-studio-root\{[^}]*--cs-text-primary:/);
    expect(COMFY_SCRATCH_BASE_CSS.split('.cs-learn-card{')[1]?.split('}')[0]).toContain('color:var(--cs-ink');
    expect(COMFY_SCRATCH_BASE_CSS).not.toMatch(/prefers-color-scheme:\s*dark/);
    for (const block of COMFY_SCRATCH_BASE_CSS.split('}')) {
      if (/border-radius:\s*(999px|50%)/.test(block)) expect(block).toContain('corner-shape: round');
    }
  });

  it('renders the encyclopedia card body when a block card is expanded under the provider', () => {
    const store = new StudioStore({ transport: {}, initialLearningMode: true });
    const html = renderToStaticMarkup(
      React.createElement(
        getLearningModeContext().Provider,
        { value: true },
        React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store }),
      ),
    );
    expect(html).toContain('cs-learn-role');
    expect(html).toContain('你想让它长什么样');
  });
});

describe('T020-W2B: one-click batch / gallery single-image inpaint refine', () => {
  const makeCell = (overrides: Partial<BatchSweepCellRuntime> = {}): BatchSweepCellRuntime =>
    ({
      cellIndex: 1,
      row: 0,
      col: 1,
      xLabel: 'Seed #4242',
      xAxisLabelAscii: 'seed',
      xRawValue: 4242,
      seed: 4242,
      arch: 'illustrious',
      tier: 'balanced_864p',
      summaryZh: 'cell 2',
      status: 'succeeded',
      outputImageUrl: 'comfy-scratch/api/media/view?type=output&filename=cell2.png',
      galleryEntryId: 'gal_cell2',
      ...overrides,
    }) as BatchSweepCellRuntime;

  it('restores the cell recipe, forces review_first and mounts an inpaint block with hand-fix hints', async () => {
    const cellWorkspace = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', { gateMode: 'auto_run' });
    const calls: string[] = [];
    const transport: StudioTransport = {
      applySweepCell: async (params) => {
        calls.push(`apply:${params.cellIndex}:${params.sweepId}`);
        return { ok: true, workspace: cellWorkspace, seed: 4242 };
      },
      uploadInputImage: async (params) => {
        calls.push(`upload:${params.filename}`);
        return {
          ok: true,
          relativePath: 'comfy_scratch_uploads/refine_mask.png',
          maskAreaKnown: true,
          maskAreaRatio: 0.12,
        };
      },
      submitGenerate: async () => {
        calls.push('generate');
        return { ok: true };
      },
    } as StudioTransport;
    const store = new StudioStore({ transport, initialLearningMode: false });

    expect(await store.sendImageToInpaintRefine({ origin: 'sweep_cell', cell: makeCell({ outputImageUrl: undefined }) })).toBe(false);

    const ok = await store.sendImageToInpaintRefine({ origin: 'sweep_cell', cell: makeCell(), sweepId: 'sw_1' });
    expect(ok).toBe(true);
    let snap = store.getSnapshot();
    expect(calls).toContain('apply:1:sw_1');
    expect(snap.workspace.gateMode).toBe('review_first');
    expect(snap.inpaintModal.open).toBe(true);
    expect(snap.inpaintModal.sourceImageUrl).toContain('cell2.png');
    expect(snap.inpaintModal.refineContext).toMatchObject({
      origin: 'sweep_cell',
      seed: 4242,
      recipeRestored: true,
      gateForcedReview: true,
    });

    const committed = await store.commitInpaintMaskPng({
      filename: 'cell2_mask.png',
      dataBase64: 'AAAA',
      clientMaskAreaRatio: 0.12,
      refineIntent: 'hands',
    });
    expect(committed).toBe(true);
    snap = store.getSnapshot();
    expect(snap.inpaintModal.open).toBe(false);
    expect(snap.workspace.gateMode).toBe('review_first');
    expect(findChainBlock(snap.workspace, 'image_load_inpaint_mask')?.params.maskAreaRatio).toBe(0.12);
    expect(findChainBlock(snap.workspace, 'prompt_positive')?.params.tags).toEqual(
      expect.arrayContaining(['five fingers', 'natural hands']),
    );
    expect(findChainBlock(snap.workspace, 'prompt_negative')?.params.tags).toEqual(
      expect.arrayContaining(['bad hands', 'extra digits']),
    );
    expect(calls).not.toContain('generate');
  });

  it('keeps the Krea 2 25% large-mask CFG red line active on refined masks', async () => {
    let ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const transport = {
      uploadInputImage: async () => ({
        ok: true,
        relativePath: 'comfy_scratch_uploads/big_mask.png',
        maskAreaKnown: true,
        maskAreaRatio: 0.4,
      }),
    } as StudioTransport;
    const store = new StudioStore({ transport, initialWorkspace: ws, initialLearningMode: false });
    const samplerId = getActiveChainIds(ws).find((id) => ws.blocks[id]?.kind === 'sampler_single_pass')!;
    store.updateBlockParam(samplerId, 'cfgExpertUnlocked', true);
    store.updateBlockParam(samplerId, 'cfg', 2);
    expect(
      await store.sendImageToInpaintRefine({ origin: 'stage', imageUrl: 'data:image/png;base64,AA', filename: 'a.png', seed: 7 }),
    ).toBe(true);
    expect(store.getSnapshot().inpaintModal.refineContext?.recipeRestored).toBe(false);
    await store.commitInpaintMaskPng({ filename: 'a_mask.png', dataBase64: 'AAAA', clientMaskAreaRatio: 0.4, refineIntent: 'face' });
    ws = store.getSnapshot().workspace;
    expect(String(findChainBlock(ws, 'prompt_positive')?.params.text)).toContain('detailed eyes');
    expect(store.getSnapshot().compiled.ok).toBe(false);
    expect(
      store.getSnapshot().compiled.diagnostics.some(
        (d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK' && d.severity === 'BLOCK',
      ),
    ).toBe(true);
  });

  it('applies intent hints as a pure AST transform and ignores free painting', () => {
    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    expect(applyInpaintRefineIntentHints(ws, 'free')).toBe(ws);
    const once = applyInpaintRefineIntentHints(ws, 'hands');
    const twice = applyInpaintRefineIntentHints(once, 'hands');
    expect(findChainBlock(twice, 'prompt_positive')?.params.text).toBe(findChainBlock(once, 'prompt_positive')?.params.text);
  });

  it('renders the refine button on finished sweep cells', async () => {
    const store = new StudioStore({
      transport: {
        fetchSweepStatus: async () => ({
          ok: true,
          sweep: {
            sweepId: 'sw_1', mode: 'seed_draw', status: 'completed', origin: 'ui', targetQueue: 'normal',
            titleZh: '4 连抽', rows: 1, cols: 2, totalCells: 2, completedCount: 2, succeededCount: 2,
            failedCount: 0, currentCellIndex: null, baseSeed: 1, xAxisLabelZh: 'Seed', xHeaders: ['a', 'b'],
            yHeaders: [], cells: [makeCell({ cellIndex: 0 }), makeCell()], requiresManualApproval: false,
            createdAt: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-06T00:00:00.000Z',
          },
        }),
      } as StudioTransport,
    });
    store.openSweepDrawer();
    await flush();
    const html = renderToStaticMarkup(React.createElement(ComfyScratchWorkbench, { mode: 'right-dock', store }));
    expect(html).toContain('data-sweep-cell-refine="1"');
    expect(html).toContain('精修');
  });
});

describe('T020-W2B: trending LoRA feed & manual environment paths', () => {
  it('loads character/style trending feeds, filters incompatible cards and keeps manual confirmation', async () => {
    const requests: Array<{ category: string; refresh: boolean; domesticOnly: boolean }> = [];
    const confirmCalls: string[] = [];
    const transport = {
      fetchLoraTrending: async (params: { category: string; refresh: boolean; domesticOnly: boolean }) => {
        requests.push({ category: params.category, refresh: params.refresh, domesticOnly: params.domesticOnly });
        return {
          ok: true,
          category: params.category,
          arch: 'illustrious',
          fromCache: !params.refresh,
          cachedAt: '2026-12-06T10:00:00.000Z',
          expiresAt: '2026-12-06T16:00:00.000Z',
          searchedSources: ['modelscope'],
          sourceErrors: { civitai: 'preflight probe unreachable' },
          proxyRequiredNotice: true,
          candidates: [
            makeCard(`${params.category}_a`),
            makeCard(`${params.category}_bad`, { incompatibleBase: true }),
            makeCard(`${params.category}_noticket`, { confirmationToken: undefined }),
          ],
        };
      },
      confirmDownloadLora: async (params: { candidateId: string; confirmationToken: string }) => {
        confirmCalls.push(`${params.candidateId}:${params.confirmationToken}`);
        return { ok: true, relativeLoraPath: 'character_a.safetensors', localLoras: ['character_a.safetensors'] };
      },
    } as unknown as StudioTransport;
    const store = new StudioStore({
      transport,
      initialWorkspace: buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'),
    });

    store.openLoraDrawer({ autoProbe: false });
    await flush();
    let trending = store.getSnapshot().lora.trending;
    expect(requests[0]).toEqual({ category: 'character', refresh: false, domesticOnly: false });
    expect(trending.candidates.map((c) => c.candidateId)).toEqual(['character_a', 'character_noticket']);
    expect(trending.proxyRequiredNotice).toBe(true);
    expect(trending.sourceErrors[0]?.source).toBe('civitai');
    expect(store.getSnapshot().lora.candidates).toHaveLength(0);

    expect(store.openTrendingConfirmTicket('character_noticket')).toBe(false);
    expect(store.openTrendingConfirmTicket('character_a')).toBe(true);
    expect(store.getSnapshot().lora.confirmingCandidateId).toBe('character_a');
    expect(confirmCalls).toHaveLength(0);
    expect(await store.confirmAndDownloadLora('character_a', { mountToCanvas: false })).toBe(true);
    expect(confirmCalls).toEqual(['character_a:lora_cfm_character_a']);

    store.setLoraTrendingCategory('style');
    await flush();
    trending = store.getSnapshot().lora.trending;
    expect(trending.category).toBe('style');
    expect(trending.candidates[0]?.candidateId).toBe('style_a');
    await store.refreshLoraTrending({ force: true });
    expect(requests.at(-1)).toEqual({ category: 'style', refresh: true, domesticOnly: false });

    const html = renderToStaticMarkup(React.createElement(ComfyScratchWorkbench, { mode: 'right-dock', store }));
    expect(html).toContain('data-lora-trending="true"');
    expect(html).toContain('画风榜');
    expect(html).toContain('核对封面后下载');
  });

  it('validates and applies manually typed install / shared / python / base-url paths', async () => {
    const patches: unknown[] = [];
    const transport = {
      applyEnvironmentConfig: async (patch: unknown) => {
        patches.push(patch);
        return { ok: true };
      },
    } as unknown as StudioTransport;
    const store = new StudioStore({ transport });

    expect(await store.applyManualEnvironmentPaths({})).toBe(false);
    expect(await store.applyManualEnvironmentPaths({ comfyInstallDir: 'relative\\ComfyUI' })).toBe(false);
    expect(store.getSnapshot().env.lastErrorZh).toContain('绝对路径');
    expect(await store.applyManualEnvironmentPaths({ comfySharedDir: 'E:\\Comfy\\..\\Windows' })).toBe(false);
    expect(await store.applyManualEnvironmentPaths({ comfyBaseUrl: 'ftp://host' })).toBe(false);
    expect(await store.applyManualEnvironmentPaths({ comfyBaseUrl: 'http://user:pass@127.0.0.1:8188' })).toBe(false);
    expect(await store.applyManualEnvironmentPaths({ comfyBaseUrl: 'http://192.168.1.20:8188/' })).toBe(false);
    expect(store.getSnapshot().env.lastErrorZh).toContain('非本机地址');
    expect(patches).toHaveLength(0);

    expect(
      await store.applyManualEnvironmentPaths({
        comfyInstallDir: '  "E:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI"  ',
        comfySharedDir: 'E:\\Comfy-Desktop\\ComfyUI-Shared',
        pythonExecPath: '',
        comfyBaseUrl: 'http://192.168.1.20:8188/',
        allowRemoteBaseUrl: true,
      }),
    ).toBe(true);
    expect(patches[0]).toEqual({
      simulatorMode: 'disabled',
      comfyInstallDir: 'E:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI',
      comfySharedDir: 'E:\\Comfy-Desktop\\ComfyUI-Shared',
      comfyBaseUrl: 'http://192.168.1.20:8188',
      allowRemoteComfyBaseUrl: true,
    });
    expect(
      await store.applyManualEnvironmentPaths({
        comfyBaseUrl: 'https://comfy.lan',
        exitSimulator: false,
        allowRemoteBaseUrl: true,
      }),
    ).toBe(true);
    expect(patches[1]).toEqual({ comfyBaseUrl: 'https://comfy.lan', allowRemoteComfyBaseUrl: true });

    store.openEnvDrawer({ tab: 'existing' });
    const html = renderToStaticMarkup(React.createElement(ComfyScratchWorkbench, { mode: 'right-dock', store }));
    expect(html).toContain('data-env-manual-paths="true"');
    expect(html).toContain('手动填写 / 粘贴路径');
  });
});

describe('T020-W2B: absorbed Wave 2A P2 hardening', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 't020w2b-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function openHost() {
    const effects: Array<() => unknown> = [];
    let route: WebRoute | undefined;
    const ctx = {
      webServer: { register(r: WebRoute) { route = r; return () => {}; } },
      connection: { requestRejection: () => undefined },
      tools: { register: () => () => {} }, get: () => undefined, on: () => () => {},
      effect(fn: () => (() => unknown) | void) { const cleanup = fn(); if (cleanup) effects.push(cleanup); },
    };
    apply(ctx as unknown as Context, { simulatorMode: 'rx9070xt_twin', defaultGateMode: 'review_first' },
      { runtimeTempDir: root, simulator: new Rx9070XtSimulator() });
    return {
      async workspace(): Promise<ScratchWorkspaceAst> {
        const req = Object.assign(Readable.from([]), {
          method: 'GET', url: '/comfy-scratch/api/workspace', headers: { 'sec-fetch-site': 'same-origin' },
        });
        let body = '';
        const res = { setHeader() {}, end(chunk: string) { body = chunk; }, statusCode: 0 };
        await route!.handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
        return JSON.parse(body).workspace;
      },
      async dispose() { for (const cleanup of effects.reverse()) await cleanup(); },
    };
  }

  it('adds 角色 / 画风 recall keywords for domestic sources on trending tabs only', async () => {
    const sim = new LoraHubSimulator();
    await sim.start();
    try {
      const hub = new LoraHub({
        settings: { comfySharedDir: root, proxyUrl: '', civitaiApiKey: '', hfToken: '' },
        endpoints: sim.getEndpoints(),
      });
      const spy = vi.spyOn(hub as unknown as { querySource: (...args: unknown[]) => unknown }, 'querySource');
      await hub.getTrendingFeed({ category: 'style', arch: 'illustrious', domesticOnly: true, forceRefresh: true });
      const aliases = spy.mock.calls.map((call) => `${String(call[0])}:${String(call[4])}`);
      expect(aliases).toEqual(expect.arrayContaining(['modelscope:style', 'modelscope:画风']));
      spy.mockClear();
      await hub.search({ query: 'style', domesticOnly: true });
      expect(spy.mock.calls.some((call) => call[4] === '画风')).toBe(false);
    } finally {
      await sim.stop();
    }
  });

  it('falls back to the default preset when last-workspace.json has an illegal gate or dangling root hat', async () => {
    const tampered = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', { gateMode: 'auto_run' });
    for (const bad of [
      { ...tampered, workspaceId: 'ws_bad_gate', gateMode: 'yolo' },
      { ...tampered, workspaceId: 'ws_bad_root', rootHatId: 'missing_hat' },
    ]) {
      await mkdir(path.join(root, 'plugin-state'), { recursive: true });
      await writeFile(path.join(root, 'plugin-state/last-workspace.json'), JSON.stringify(bad));
      const host = openHost();
      try {
        const ws = await host.workspace();
        expect(ws.workspaceId).not.toBe(bad.workspaceId);
        expect(ws.gateMode).toBe('review_first');
        expect(ws.blocks[ws.rootHatId]).toBeTruthy();
      } finally {
        await host.dispose();
      }
    }
  });
});
