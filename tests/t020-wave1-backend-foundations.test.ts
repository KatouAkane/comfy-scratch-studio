import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WebRoute } from '../src/dsh-ambient.js';
import { apply, createHostRuntime, createHostSettingsReader, parseNvidiaSmiGpuOutput } from '../src/host/index.js';
import { scanMergedModelsCatalog } from '../src/host/comfy-client.js';
import { resolveDistroLayout, readComfyDesktopUserConfig, extractRuntimeModelPathsFromArgv, scanLocalComfyDistributions } from '../src/host/distro-detector.js';
import { LoraHub, expandCharacterSearchAliases, mountLoraIntoWorkspace } from '../src/host/lora-hub.js';
import { LoraHubSimulator, Rx9070XtSimulator } from '../src/simulator/index.js';
import { compileWorkspaceAst } from '../src/compiler/index.js';
import { buildPresetWorkspaceAst, DANBOORU_BILINGUAL_ENTRIES, translateZhInputToDanbooruTag,
  lookupDanbooruZhLabel, suggestDanbooruTagsForInput, type ScratchWorkspaceAst } from '../src/shared/index.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 't020-')); });
afterEach(async () => { vi.restoreAllMocks(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }); });

async function put(file: string, content = '') {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

it('keeps a mounted default Desktop shared path', async () => {
  const shared = 'E:\\Comfy-Desktop\\ComfyUI-Shared';
  await put(path.join(root, 'main.py'));
  const exists = fs.existsSync;
  vi.spyOn(fs, 'existsSync').mockImplementation(file => file === shared || exists(file));
  const stat = fs.statSync;
  vi.spyOn(fs, 'statSync').mockImplementation(((file: string) =>
    stat(file === shared ? root : file)) as typeof stat);
  syncBuiltinESMExports();
  expect(resolveDistroLayout({ comfyInstallDir: root, comfySharedDir: shared, dshHome: root }).primaryAssetRoot)
    .toBe(path.resolve(shared));
});

it('resolves Desktop instance YAML, local installations and shared models', async () => {
  const code = path.join(root, 'env', 'ComfyUI');
  const shared = path.join(root, 'assets');
  const models = path.join(shared, 'models');
  const desktop = path.join(root, 'Comfy Desktop');
  await put(path.join(code, 'main.py'));
  await put(path.join(root, 'env/python/python.exe'));
  await mkdir(path.join(root, 'env/standalone-env'));
  await put(path.join(models, 'alt', 'hero.safetensors'));
  await put(path.join(desktop, 'config.json'), JSON.stringify({ basePath: root }));
  await put(path.join(desktop, 'installations.json'), JSON.stringify([code, '//remote/share']));
  await put(path.join(desktop, 'instance-model-paths/inst-1.yaml'),
    "instance:\n  is_default: true\n  base_path: '" + models + "'\n  checkpoints: alt\n");
  expect(readComfyDesktopUserConfig(root).installDirs).toEqual([code]);
  const layout = resolveDistroLayout({ comfyInstallDir: code, appDataDir: root });
  expect(layout.distroKind).toBe('comfy_desktop');
  expect(layout.primaryAssetRoot).toBe(shared);
  expect((await scanMergedModelsCatalog(shared, layout)).checkpoints).toContain('hero.safetensors');
  expect((await scanLocalComfyDistributions({ appDataDir: root, dshHome: root, extraCandidateDirs: [] }))
    .some(d => d.comfyCodeDir === code)).toBe(true);
});

it('merges live system_stats argv configs and base-directory models', async () => {
  const yaml = path.join(root, 'paths.yaml');
  const other = path.join(root, 'more.yaml');
  await put(yaml, 'assets:\n  loras: external');
  await put(other, 'assets:\n  checkpoints: external');
  await put(path.join(root, 'external/test.safetensors'));
  await put(path.join(root, 'models/vae/runtime.safetensors'));
  const argv = ['main.py', '--extra-model-paths-config', yaml, '--extra-model-paths-config=' + other,
    '--base-directory=' + root, '--extra-model-paths-config=//remote/share'];
  const read = vi.fn((file: string) => fs.readFileSync(file, 'utf8'));
  expect(extractRuntimeModelPathsFromArgv(argv, fs.existsSync, file => String(read(file))).baseDirectory).toBe(root);
  expect(read.mock.calls.map(call => call[0])).toEqual([yaml, other]);
  const settings = createHostSettingsReader({ simulatorMode: 'disabled', comfyInstallDir: root,
    comfySharedDir: path.join(root, 'empty') });
  const runtime = createHostRuntime(settings, {
    dshHome: root, runtimeTempDir: root, distroScanner: async () => [], diskScanner: async () => [],
    gpuDetector: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 4090, 24576, 0')!,
    fetchImpl: async url => Response.json(String(url).endsWith('/system_stats') ? { system: { argv }, devices: [] } : {}),
  });
  try {
    const report = await runtime.inspectEnvironment();
    expect(report.ownershipMode).toBe('external_attached');
    expect(report.installedModelFiles.loras).toEqual(['test.safetensors']);
    expect(report.installedModelFiles.checkpoints).toEqual(['test.safetensors']);
    expect(report.installedModelFiles.vaeModels).toEqual(['runtime.safetensors']);
    expect(report.mergedExtraRoots).toContain(path.join(root, 'models'));
  } finally { await runtime.dispose(); }
});

it('translates weighted Illustrious tags and preserves Krea narrative', () => {
  expect(new Set(DANBOORU_BILINGUAL_ENTRIES.map(e => e.en)).size).toBeGreaterThanOrEqual(260);
  expect(lookupDanbooruZhLabel('(masterpiece:1.15)')).toBe('大师佳作');
  expect(lookupDanbooruZhLabel('side_ponytail')).toBe('侧马尾');
  expect(suggestDanbooruTagsForInput('剪刀')[0]?.en).toBe('peace sign');
  expect(translateZhInputToDanbooruTag('(白发:1.15)').enTag).toBe('(white hair:1.15)');
  for (const [preset, expected] of [
    ['delicate_brush_anime_wallpaper', '(white hair:1.15)'],
    ['break_dimension_cinema_lighting', '(白发:1.15)'],
  ] as const) {
    const ast = buildPresetWorkspaceAst(preset, { subjectPrompt: '(白发:1.15)' });
    const compiled = compileWorkspaceAst(ast);
    expect(compiled.ok).toBe(true);
    expect(JSON.stringify(compiled.comfyPrompt)).toContain(expected);
  }
});

function openHost() {
  const effects: Array<() => unknown> = [];
  let route: WebRoute;
  const ctx = {
    webServer: { register(r: WebRoute) { route = r; return () => {}; } },
    connection: { requestRejection: () => undefined },
    tools: { register: () => () => {} }, get: () => undefined, on: () => () => {},
    effect(fn: () => (() => unknown) | void) { const cleanup = fn(); if (cleanup) effects.push(cleanup); },
  };
  apply(ctx as unknown as Context, { simulatorMode: 'rx9070xt_twin', defaultGateMode: 'review_first' },
    { runtimeTempDir: root, simulator: new Rx9070XtSimulator() });
  return {
    async workspace(ws?: ScratchWorkspaceAst): Promise<ScratchWorkspaceAst> {
      const req = Object.assign(Readable.from(ws ? [JSON.stringify({ workspace: ws })] : []),
        { method: ws ? 'PUT' : 'GET', url: '/comfy-scratch/api/workspace', headers: { 'sec-fetch-site': 'same-origin' } });
      let body = '';
      const res = { setHeader() {}, end(chunk: string) { body = chunk; }, statusCode: 0 };
      await route.handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
      expect(res.statusCode, body).toBe(200);
      return JSON.parse(body).workspace;
    },
    async dispose() { for (const cleanup of effects.reverse()) await cleanup(); },
  };
}

it('flushes the last edit on unload and restores prompts, gate and both LoRAs', async () => {
  let host = openHost();
  let ws = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', { gateMode: 'auto_run', subjectPrompt: '白发, 比耶' });
  for (const [name, weight] of [['first', 0.6], ['second', 0.85]] as const) {
    const result = mountLoraIntoWorkspace(ws, { loraName: name + '.safetensors', arch: 'illustrious',
      strengthModel: weight, strengthClip: weight, triggerWords: [name] });
    if (!result.mounted) throw Error(result.reasonZh);
    ws = result.workspace;
  }
  try {
    await host.workspace(ws);
    ws = await host.workspace({ ...ws, title: 'final edit' });
  } finally { await host.dispose(); }
  host = openHost();
  try { expect(await host.workspace()).toEqual(ws); } finally { await host.dispose(); }
  await put(path.join(root, 'plugin-state/last-workspace.json'), '{');
  host = openHost();
  try { expect((await host.workspace()).gateMode).toBe('review_first'); } finally { await host.dispose(); }
});

it('renews cached tickets after restart, expires feeds after six hours and downloads only on confirmation', async () => {
  const sim = new LoraHubSimulator();
  await sim.start();
  try {
    let now = Date.now();
    const cache = path.join(root, 'feed.json');
    const create = () => new LoraHub({ settings: { comfySharedDir: root, proxyUrl: '', civitaiApiKey: '', hfToken: '' },
      now: () => now, endpoints: sim.getEndpoints(), trendingCacheFilePath: cache });
    const firstHub = create();
    expect(expandCharacterSearchAliases('千夏')).toContain('chinatsu');
    const search = await firstHub.search({ query: '千夏', domesticOnly: true });
    expect(search.candidates.some(card => card.title.includes('chinatsu'))).toBe(true);
    const options = { category: 'character', arch: 'illustrious', domesticOnly: true } as const;
    const first = await firstHub.getTrendingFeed(options);
    expect(first.fromCache).toBe(false);
    expect(first.candidates.length).toBeGreaterThan(0);
    expect(await readFile(cache, 'utf8')).not.toContain('lora_cfm_');
    now += 60 * 60_000;
    const secondHub = create();
    const hit = await secondHub.getTrendingFeed(options);
    expect(hit.fromCache).toBe(true);
    const card = hit.candidates[0]!;
    expect(card.confirmationToken).not.toBe(first.candidates[0]!.confirmationToken);
    expect(fs.existsSync(path.join(root, 'models/loras'))).toBe(false);
    const downloaded = await secondHub.downloadConfirmedCandidate({ candidateId: card.candidateId, confirmationToken: card.confirmationToken!, userConfirmed: true });
    expect(downloaded.absolutePath.startsWith(path.join(root, 'models/loras') + path.sep)).toBe(true);
    expect(fs.existsSync(downloaded.absolutePath)).toBe(true);
    now += 5 * 60 * 60_000;
    expect((await secondHub.getTrendingFeed(options)).fromCache).toBe(false);
  } finally { await sim.stop(); }
});
