import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPresetWorkspaceAst,
  compileWorkspaceAst,
  expandBatchSweepPlan,
  mountInputImageIntoWorkspace,
  SweepPlanError,
} from '../src/compiler/index.js';
import {
  BatchSweepDrawer,
  COMFY_TOOLVIEW_KEYS,
  ComfyScratchWorkbench,
  ComfyToolViewCard,
  PreviewStagePanel,
  StudioStore,
} from '../src/client/index.js';
import { encodeNonInterlacedRgbaPng } from '../src/client/inpaint/index.js';
import {
  apply as applyHostPlugin,
  BatchSweepManager,
  COMFY_AGENT_TOOL_NAMES,
  composeXyGridPosterPng,
  createHostRuntime,
  createHostSettingsReader,
  decodePngToRgba,
  encodeRgbaToPng,
  GalleryLibrary,
  SAFE_IMAGE_RESPONSE_HEADERS,
  sniffSafeRasterImage,
  XyGridCompositorError,
} from '../src/host/index.js';
import type {
  BatchSweepPreviewResult,
  BatchSweepSnapshot,
  ScratchBlockNode,
  ScratchWorkspaceAst,
  SseEventEnvelope,
} from '../src/shared/index.js';
import { encodeDeterministicPng, Rx9070XtSimulator } from '../src/simulator/index.js';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';

const tempDirs: string[] = [];
const activeDisposers: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeDisposers.length > 0) {
    const fn = activeDisposers.pop();
    try {
      await fn?.();
    } catch {
      // ignore cleanup error
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

interface MockHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  bodyBuffer: Buffer;
  bodyText: string;
  json<T = Record<string, unknown>>(): T;
}

async function invokeWebRoute(
  route: WebRoute,
  params: {
    readonly method?: string;
    readonly url: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  },
): Promise<MockHttpResponse> {
  const method = (params.method ?? 'GET').toUpperCase();
  const rawBody =
    params.body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(params.body)
        ? params.body
        : Buffer.from(JSON.stringify(params.body), 'utf8');
  const req = Readable.from(rawBody.length > 0 ? [rawBody] : []) as unknown as IncomingMessage;
  req.method = method;
  req.url = params.url;
  req.headers = {
    host: '127.0.0.1:4691',
    ...(params.body !== undefined && !Buffer.isBuffer(params.body)
      ? { 'content-type': 'application/json' }
      : {}),
    ...(method !== 'GET' ? { 'sec-fetch-site': 'same-origin' } : {}),
    ...(params.headers ?? {}),
  };

  const chunks: Buffer[] = [];
  const headers: Record<string, string> = {};
  let statusCode = 200;

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const resObj = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(val: number) {
      statusCode = val;
    },
    setHeader(k: string, v: string | number | readonly string[]) {
      headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
    },
    write(chunk: Buffer | string) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      }
      resObj.writableEnded = true;
      resolveDone();
    },
    flushHeaders() {},
    writableEnded: false,
  };
  const res = resObj as unknown as ServerResponse;

  await route.handler(req, res);
  await donePromise;
  const bodyBuffer = Buffer.concat(chunks);
  const bodyText = bodyBuffer.toString('utf8');
  return {
    statusCode,
    headers,
    bodyBuffer,
    bodyText,
    json<T = Record<string, unknown>>() {
      return JSON.parse(bodyText) as T;
    },
  };
}

function createHostHarness(
  sharedDir: string,
  options?: {
    readonly stepIntervalMs?: number;
    readonly autoPurgeIdleMs?: number;
    readonly watchdogSilentMs?: number;
    readonly defaultGateMode?: 'review_first' | 'auto_run';
  },
) {
  let registeredRoute: WebRoute | null = null;
  const toolsByName = new Map<string, ToolDefinition>();
  const cleanups: Array<() => void> = [];
  const simulator = new Rx9070XtSimulator({
    stepIntervalMs: options?.stepIntervalMs ?? 8,
  });

  const mockCtx = {
    webServer: {
      protocol: 'http:',
      getOrigin: () => 'http://127.0.0.1:4691',
      permits: () => true,
      register(route: WebRoute) {
        registeredRoute = route;
        return () => {
          registeredRoute = null;
        };
      },
    },
    connection: {
      requestRejection: () => undefined,
      authenticatedUrl: (u: string) => u,
    },
    tools: {
      register(def: ToolDefinition) {
        toolsByName.set(def.name, def);
        return () => {
          toolsByName.delete(def.name);
        };
      },
    },
    effect(fn: () => void | (() => void)) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
    on() {
      return () => {};
    },
    get() {
      return undefined;
    },
  };

  applyHostPlugin(
    mockCtx as never,
    {
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: sharedDir,
      defaultGateMode: options?.defaultGateMode ?? 'review_first',
      defaultTier: 'balanced_864p',
      autoPurgeIdleMs: options?.autoPurgeIdleMs ?? 0,
      watchdogSilentMs: options?.watchdogSilentMs ?? 1_500,
    },
    {
      simulator,
      watchdogCheckIntervalMs: 20,
    },
  );

  return {
    simulator,
    toolsByName,
    getRoute(): WebRoute {
      if (!registeredRoute) throw new Error('Route not registered');
      return registeredRoute;
    },
    async dispose() {
      for (const fn of cleanups.splice(0)) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
      await simulator.stop();
    },
  };
}

async function waitUntil<T>(
  check: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function attachBlockToActiveChain(
  ast: ScratchWorkspaceAst,
  afterBlockId: string,
  newBlock: ScratchBlockNode,
): ScratchWorkspaceAst {
  const prev = ast.blocks[afterBlockId];
  if (!prev) throw new Error(`Missing block ${afterBlockId}`);
  const oldNextId = prev.nextId;
  return {
    ...ast,
    blocks: {
      ...ast.blocks,
      [afterBlockId]: { ...prev, nextId: newBlock.id },
      [newBlock.id]: { ...newBlock, ...(oldNextId ? { nextId: oldNextId } : {}) },
    },
  };
}

describe('T016: Sweep Expander (batch_size=1 lock, bounds & all 8 controlled axes)', () => {
  it('enforces batch_size=1, unique non-forbidden seeds for seed_draw (2/4/8), and rejects invalid counts', () => {
    const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'review_first',
      tier: 'balanced_864p',
    });
    const latentId = Object.keys(base.blocks).find(
      (id) => base.blocks[id]!.kind === 'latent_canvas_size',
    )!;
    const tamperedBase: ScratchWorkspaceAst = {
      ...base,
      blocks: {
        ...base.blocks,
        [latentId]: {
          ...base.blocks[latentId]!,
          params: { ...base.blocks[latentId]!.params, batchSize: 4 },
        },
      },
    };

    const forbidden = new Set<number>([10001, 10002]);
    let seq = 10000;
    const expanded = expandBatchSweepPlan({
      workspace: tamperedBase,
      request: { mode: 'seed_draw', seedDrawCount: 8 },
      forbiddenSeeds: forbidden,
      randomSeedGenerator: () => {
        seq += 1;
        return seq;
      },
    });

    expect(expanded.rows).toBe(2);
    expect(expanded.cols).toBe(4);
    expect(expanded.totalCells).toBe(8);

    const seenSeeds = new Set<number>();
    for (const cell of expanded.cells) {
      expect(forbidden.has(cell.seed)).toBe(false);
      expect(seenSeeds.has(cell.seed)).toBe(false);
      seenSeeds.add(cell.seed);
      const cellLatent = Object.values(cell.workspace.blocks).find(
        (b) => b.kind === 'latent_canvas_size',
      )!;
      expect(cellLatent.params.batchSize).toBe(1);
      const compiled = compileWorkspaceAst(cell.workspace, { seedOverride: cell.seed });
      expect(compiled.ok).toBe(true);
      const emptyLatent = Object.values(compiled.comfyPrompt!).find(
        (n) => n.class_type === 'EmptyLatentImage',
      )!;
      expect(emptyLatent.inputs.batch_size).toBe(1);
    }

    expect(() =>
      expandBatchSweepPlan({
        workspace: base,
        request: { mode: 'seed_draw', seedDrawCount: 6 as never },
      }),
    ).toThrow(SweepPlanError);
  });

  it('expands X/Y grids across controlled axes (steps, cfg, tier, prompt_variant Chinese legend, lora_strength, denoise, controlnet_strength) with locked baseSeed', () => {
    const base = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', {
      gateMode: 'review_first',
      tier: 'balanced_864p',
    });

    // 1. Steps × Prompt Variant (with Chinese labels -> ASCII V1..V2 + full Chinese legend preserved)
    const xyPrompt = expandBatchSweepPlan({
      workspace: base,
      request: {
        mode: 'xy_grid',
        baseSeed: 777888,
        xAxis: { kind: 'steps', values: [20, 28, 36] },
        yAxis: { kind: 'prompt_variant', values: ['柔光电影氛围', '星夜逆光剪影'] },
      },
    });

    expect(xyPrompt.rows).toBe(2);
    expect(xyPrompt.cols).toBe(3);
    expect(xyPrompt.totalCells).toBe(6);
    expect(xyPrompt.xHeaders).toEqual(['Steps=20', 'Steps=28', 'Steps=36']);
    expect(xyPrompt.yHeaders).toEqual(['YV1', 'YV2']);
    expect(xyPrompt.promptVariantLegend).toEqual([
      { code: 'YV1', axis: 'y', text: '柔光电影氛围' },
      { code: 'YV2', axis: 'y', text: '星夜逆光剪影' },
    ]);
    expect(xyPrompt.cells.every((c) => c.seed === 777888)).toBe(true);
    const cell0Prompt = Object.values(xyPrompt.cells[0]!.workspace.blocks).find(
      (b) => b.kind === 'prompt_positive',
    )!;
    expect(String(cell0Prompt.params.text)).toContain('柔光电影氛围');

    // 2. Denoise rejects when Img2Img/Inpaint is absent; succeeds when Img2Img is mounted
    expect(() =>
      expandBatchSweepPlan({
        workspace: base,
        request: { mode: 'xy_grid', xAxis: { kind: 'denoise', values: [0.35, 0.65] } },
      }),
    ).toThrow(SweepPlanError);

    const mountedImg = mountInputImageIntoWorkspace(base, {
      target: 'img2img',
      relativePath: 'sample.png',
    });
    const denoisePlan = expandBatchSweepPlan({
      workspace: mountedImg.workspace,
      request: { mode: 'xy_grid', xAxis: { kind: 'denoise', values: [0.35, 0.75] } },
    });
    expect(denoisePlan.totalCells).toBe(2);
    const sampler0 = Object.values(denoisePlan.cells[0]!.workspace.blocks).find(
      (b) => b.kind === 'sampler_single_pass',
    )!;
    expect(sampler0.params.denoise).toBe(0.35);

    // 3. LoRA strength updates both strengthModel & strengthClip; ControlNet updates strength
    const modelId = Object.keys(base.blocks).find(
      (id) => base.blocks[id]!.kind === 'model_illustrious_loader',
    )!;
    const posId = Object.keys(base.blocks).find(
      (id) => base.blocks[id]!.kind === 'prompt_positive',
    )!;
    let richAst = attachBlockToActiveChain(base, modelId, {
      id: 'lora_test_1',
      kind: 'lora_stack_item',
      category: 'lora',
      arch: 'illustrious',
      params: { loraName: 'anime_line.safetensors', strengthModel: 0.7, strengthClip: 0.7 },
      inputs: {},
    });
    richAst = attachBlockToActiveChain(richAst, posId, {
      id: 'cn_test_1',
      kind: 'controlnet_guidance',
      category: 'conditioning',
      arch: 'universal',
      params: { imagePath: 'pose.png', strength: 0.8, preprocessor: 'canny_native' },
      inputs: { positive_in: posId },
    });

    const loraCnPlan = expandBatchSweepPlan({
      workspace: richAst,
      request: {
        mode: 'xy_grid',
        xAxis: { kind: 'lora_strength', values: [0.4, 0.9] },
        yAxis: { kind: 'controlnet_strength', values: [0.5, 1.0] },
      },
    });
    expect(loraCnPlan.totalCells).toBe(4);
    expect(loraCnPlan.cells[3]!.workspace.blocks.lora_test_1!.params.strengthModel).toBe(0.9);
    expect(loraCnPlan.cells[3]!.workspace.blocks.lora_test_1!.params.strengthClip).toBe(0.9);
    expect(loraCnPlan.cells[3]!.workspace.blocks.cn_test_1!.params.strength).toBe(1.0);

    // 4. Krea 2 CFG > 1.0 unlocks cfgExpertUnlocked so Guardrails Redline 3 decides (txt2img WARN, large-mask inpaint BLOCK)
    const kreaBase = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'review_first',
      tier: 'balanced_864p',
    });
    const kreaCfgPlan = expandBatchSweepPlan({
      workspace: kreaBase,
      request: { mode: 'xy_grid', xAxis: { kind: 'cfg', values: [1.0, 1.8] } },
    });
    const kreaSampler1 = Object.values(kreaCfgPlan.cells[1]!.workspace.blocks).find(
      (b) => b.kind === 'sampler_single_pass',
    )!;
    expect(kreaSampler1.params.cfg).toBe(1.8);
    expect(kreaSampler1.params.cfgExpertUnlocked).toBe(true);
    const compiledKreaCfg18 = compileWorkspaceAst(kreaCfgPlan.cells[1]!.workspace);
    expect(compiledKreaCfg18.ok).toBe(true);
    expect(
      compiledKreaCfg18.diagnostics.some((d) => d.code === 'W_KREA2_CFG_SPEED_HALVED'),
    ).toBe(true);

    // 5. Rejects > 4 values on X axis and duplicate X/Y axis kinds
    expect(() =>
      expandBatchSweepPlan({
        workspace: base,
        request: { mode: 'xy_grid', xAxis: { kind: 'steps', values: [8, 12, 16, 20, 24] } },
      }),
    ).toThrow(SweepPlanError);
    expect(() =>
      expandBatchSweepPlan({
        workspace: base,
        request: {
          mode: 'xy_grid',
          xAxis: { kind: 'steps', values: [12, 20] },
          yAxis: { kind: 'steps', values: [24, 30] },
        },
      }),
    ).toThrow(SweepPlanError);
  });
});

describe('T016: Pure-Node zlib PNG Grid Poster Compositor (zero native dependencies)', () => {
  it('round-trips RGBA/RGB PNGs and composes an aspect-preserving N×M header contact sheet PNG', () => {
    const cell0Png = encodeDeterministicPng({
      arch: 'krea2',
      width: 160,
      height: 90,
      seed: 1001,
      step: 12,
      totalSteps: 12,
    });
    const cell1Png = encodeDeterministicPng({
      arch: 'krea2',
      width: 90,
      height: 160,
      seed: 2002,
      step: 12,
      totalSteps: 12,
    });

    const decoded0 = decodePngToRgba(cell0Png);
    expect(decoded0.width).toBe(160);
    expect(decoded0.height).toBe(90);
    expect(decoded0.rgba.length).toBe(160 * 90 * 4);

    const reencoded = encodeRgbaToPng(decoded0.width, decoded0.height, decoded0.rgba);
    expect(sniffSafeRasterImage(reencoded)?.mime).toBe('image/png');
    const redecoded = decodePngToRgba(reencoded);
    expect(redecoded.width).toBe(160);
    expect(redecoded.height).toBe(90);

    const poster = composeXyGridPosterPng({
      titleAscii: 'COMFY SCRATCH X/Y GRID | STEPS x TIER | BASE #849201442',
      rows: 2,
      cols: 2,
      xHeaders: ['Steps=8', 'Steps=16'],
      yHeaders: ['Tier=720P', 'Tier=864P'],
      cells: [
        { row: 0, col: 0, pngBytes: cell0Png, captionAscii: 'Steps=8 | 720P' },
        { row: 0, col: 1, pngBytes: cell1Png, captionAscii: 'Steps=16 | 720P' },
        { row: 1, col: 0, pngBytes: cell0Png, captionAscii: 'Steps=8 | 864P' },
        { row: 1, col: 1, pngBytes: null, captionAscii: 'Steps=16 | 864P', statusTagAscii: 'SKIPPED' },
      ],
    });

    expect(sniffSafeRasterImage(poster.pngBytes)?.mime).toBe('image/png');
    expect(poster.width).toBeGreaterThan(400);
    expect(poster.height).toBeGreaterThan(260);
    expect(poster.pngBytes.readUInt32BE(16)).toBe(poster.width);
    expect(poster.pngBytes.readUInt32BE(20)).toBe(poster.height);
    expect(poster.pngBytes[24]).toBe(8); // 8-bit
    expect(poster.pngBytes[28]).toBe(0); // non-interlaced

    const decodedPoster = decodePngToRgba(poster.pngBytes);
    expect(decodedPoster.width).toBe(poster.width);
    expect(decodedPoster.height).toBe(poster.height);

    expect(() => decodePngToRgba(Buffer.from('not-a-png'))).toThrow(XyGridCompositorError);
  });
});

describe('T016: Serial BatchSweepManager Engine (concurrency=1, deferAutoPurge, Redline Preflight, Deadlock Stop & Cancel)', () => {
  it('runs strictly serially (concurrency=1, batch_size=1), defers Auto-Purge mid-batch, auto-purges on final cell, and persists PNG poster to GalleryLibrary', async () => {
    const sharedDir = await makeTempDir('cs-t016-serial-');
    const simulator = new Rx9070XtSimulator({ stepIntervalMs: 8 });
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: sharedDir,
      autoPurgeIdleMs: 0,
      watchdogSilentMs: 2_000,
    });
    const purgeEvents: Array<{ reason: string; autoPurgeCount?: number }> = [];
    let maxConcurrentActive = 0;

    const runtime = createHostRuntime(
      settings,
      { simulator, watchdogCheckIntervalMs: 20 },
      {
        onSseBroadcast: (type, payload) => {
          if (type === 'vram_purged') {
            purgeEvents.push(payload as { reason: string; autoPurgeCount?: number });
          }
          if (type === 'job_progress') {
            const activeCount = runtime.queueScheduler
              .getJobsSnapshot()
              .filter((j) => j.status === 'running' || j.status === 'submitting').length;
            if (activeCount > maxConcurrentActive) maxConcurrentActive = activeCount;
          }
        },
      },
    );
    activeDisposers.push(async () => {
      await runtime.dispose();
    });

    const manager = new BatchSweepManager({
      queueScheduler: runtime.queueScheduler,
      comfyClient: runtime.comfyClient,
      processManager: runtime.processManager,
      galleryLibrary: runtime.galleryLibrary,
      compileWorkspaceOnHost: async (ws, opts) => ({
        workspace: ws,
        compiled: compileWorkspaceAst(ws, opts),
      }),
      resolveSharedDir: () => sharedDir,
    });
    activeDisposers.push(() => manager.dispose());

    const baseWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'review_first',
      tier: 'balanced_864p',
    });

    const started = await manager.startSweep({
      request: {
        mode: 'seed_draw',
        seedDrawCount: 4,
        targetQueue: 'normal',
        generatePoster: true,
      },
      baseWorkspace: baseWs,
      userApproved: true,
      origin: 'ui',
    });
    expect(started.accepted).toBe(true);

    const finished = await manager.waitForCompletion();
    expect(finished?.status).toBe('completed');
    expect(finished?.succeededCount).toBe(4);
    expect(finished?.totalCells).toBe(4);
    expect(maxConcurrentActive).toBeLessThanOrEqual(1);

    await waitUntil(() => purgeEvents.length >= 1 && !runtime.queueScheduler.isModelsPotentiallyLoaded());
    // Same-arch warm continuation deferred mid-batch purges -> strictly 1 tail-cell Auto-Purge for all 4 cells!
    expect(purgeEvents).toHaveLength(1);
    expect(purgeEvents[0]!.reason).toBe('idle_timeout');
    expect(runtime.queueScheduler.isModelsPotentiallyLoaded()).toBe(false);

    // Poster automatically composed & persisted in GalleryLibrary (<ComfyUI-Shared>/gallery/assets/)
    expect(finished?.posterImageUrl).toMatch(/^comfy-scratch\/api\/media\/view\?type=gallery&filename=/);
    expect(finished?.posterGalleryEntryId).toBeTruthy();

    // Survives a fresh GalleryLibrary instance restart!
    const reloadedGallery = new GalleryLibrary({ resolveSharedDir: () => sharedDir });
    const reloadedEntries = await reloadedGallery.listEntries();
    const posterEntry = reloadedEntries.find((e) => e.entryId === finished?.posterGalleryEntryId);
    expect(posterEntry).toBeDefined();
    expect(posterEntry!.titleZh).toContain('总览海报');
  });

  it('rejects whole batch with 0 jobs enqueued when ANY cell violates RX 9070 XT Redline 3 (Krea 2 large mask + CFG > 1.0) or Redline 1', async () => {
    const sharedDir = await makeTempDir('cs-t016-redline-');
    const harness = createHostHarness(sharedDir);
    activeDisposers.push(() => harness.dispose());

    const w = 64;
    const h = 64;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = (y * w + x) * 4;
        rgba[idx] = 180;
        rgba[idx + 1] = 120;
        rgba[idx + 2] = 90;
        rgba[idx + 3] = x < w / 2 ? 0 : 255; // 50% masked (>= 25%)
      }
    }
    const maskPng = Buffer.from(await encodeNonInterlacedRgbaPng(new Uint8ClampedArray(rgba), w, h));
    const uploadResp = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/media/upload-input',
      body: {
        filename: 'big_mask.png',
        dataBase64: maskPng.toString('base64'),
      },
    });
    expect(uploadResp.statusCode).toBe(200);
    const up = uploadResp.json<{ relativePath: string; maskAreaKnown: boolean; maskAreaRatio: number }>();
    expect(up.maskAreaKnown).toBe(true);
    expect(up.maskAreaRatio).toBeGreaterThanOrEqual(0.49);

    const kreaBase = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'review_first',
      tier: 'balanced_864p',
    });
    const inpaintWs = mountInputImageIntoWorkspace(kreaBase, {
      target: 'inpaint',
      relativePath: up.relativePath,
      maskPath: up.relativePath,
      maskAreaKnown: true,
      maskAreaRatio: up.maskAreaRatio,
    }).workspace;

    const previewResp = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/sweep/preview',
      body: {
        mode: 'xy_grid',
        workspace: inpaintWs,
        xAxis: { kind: 'cfg', values: [1.0, 1.5, 2.0] },
      },
    });
    expect(previewResp.statusCode).toBe(200);
    const previewBody = previewResp.json<{ ok: boolean; preview: BatchSweepPreviewResult }>();
    expect(previewBody.preview.ok).toBe(false);
    expect(previewBody.preview.blockedCellIndices).toEqual([1, 2]);
    expect(
      previewBody.preview.cells[1]!.diagnostics.some(
        (d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    const startResp = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/sweep/start',
      body: {
        mode: 'xy_grid',
        workspace: inpaintWs,
        xAxis: { kind: 'cfg', values: [1.0, 1.5, 2.0] },
        userApproved: true,
      },
    });
    expect(startResp.statusCode).toBe(422);

    const healthResp = await invokeWebRoute(harness.getRoute(), {
      method: 'GET',
      url: '/comfy-scratch/api/health',
    });
    expect(healthResp.json<{ queueDepth: number }>().queueDepth).toBe(0);

    // Redline 1: VAE tileSize 256/48 + tier sweep MUST NOT be masked and MUST block with 0 side effects!
    const vaeId = Object.keys(kreaBase.blocks).find(
      (id) => kreaBase.blocks[id]!.kind === 'vae_unified_codec',
    )!;
    const badVaeWs: ScratchWorkspaceAst = {
      ...kreaBase,
      blocks: {
        ...kreaBase.blocks,
        [vaeId]: {
          ...kreaBase.blocks[vaeId]!,
          params: { ...kreaBase.blocks[vaeId]!.params, tileSize: 256, overlap: 48 },
        },
      },
    };
    const vaeStart = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/sweep/start',
      body: {
        mode: 'xy_grid',
        workspace: badVaeWs,
        xAxis: { kind: 'tier', values: ['safe_720p', 'balanced_864p'] },
        userApproved: true,
      },
    });
    expect(vaeStart.statusCode).toBe(422);
    expect(
      vaeStart.json<{ preview: BatchSweepPreviewResult }>().preview.blockedCellIndices,
    ).toEqual([0, 1]);
  });

  it('halts batch safely as partial_stopped on mid-batch Watchdog deadlock without retrying same seed, and preserves earlier images', async () => {
    const sharedDir = await makeTempDir('cs-t016-deadlock-');
    const simulator = new Rx9070XtSimulator({ stepIntervalMs: 12 });
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: sharedDir,
      autoPurgeIdleMs: 0,
      watchdogSilentMs: 120,
    });
    const runtime = createHostRuntime(settings, { simulator, watchdogCheckIntervalMs: 15 });
    activeDisposers.push(async () => {
      await runtime.dispose();
    });

    const manager = new BatchSweepManager({
      queueScheduler: runtime.queueScheduler,
      comfyClient: runtime.comfyClient,
      processManager: runtime.processManager,
      galleryLibrary: runtime.galleryLibrary,
      compileWorkspaceOnHost: async (ws, opts) => ({
        workspace: ws,
        compiled: compileWorkspaceAst(ws, opts),
      }),
      resolveSharedDir: () => sharedDir,
    });
    activeDisposers.push(() => manager.dispose());

    const unsubArm = runtime.queueScheduler.addJobLifecycleListener({
      onJobUpdated: (job) => {
        if (job.status === 'succeeded' && job.seed === 11101) {
          simulator.injectSilentDeadlock({ afterStep: 2 });
        }
      },
    });
    activeDisposers.push(unsubArm);

    const baseWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'review_first',
      tier: 'balanced_864p',
    });
    const started = await manager.startSweep({
      request: {
        mode: 'xy_grid',
        xAxis: { kind: 'seed', values: [11101, 22202, 33303] },
      },
      baseWorkspace: baseWs,
      userApproved: true,
      origin: 'ui',
    });
    expect(started.accepted).toBe(true);

    const terminal = await manager.waitForCompletion();
    expect(terminal?.status).toBe('partial_stopped');
    expect(terminal?.deadlockForbiddenSeed).toBe(22202);
    expect(terminal?.cells[0]!.status).toBe('succeeded');
    expect(terminal?.cells[0]!.outputImageUrl).toBeTruthy();
    expect(terminal?.cells[1]!.status).toBe('deadlocked_stopped');
    expect(terminal?.cells[2]!.status).toBe('skipped_cancelled');

    expect(runtime.watchdog.isSeedForbidden(baseWs.workspaceId, 22202)).toBe(true);
    const allJobs = runtime.queueScheduler.getJobsSnapshot();
    expect(allJobs.filter((j) => j.seed === 22202)).toHaveLength(1);
    expect(allJobs.some((j) => j.seed === 33303)).toBe(false);

    const recheck = await manager.previewSweep(
      { mode: 'xy_grid', xAxis: { kind: 'seed', values: [22202, 44404] } },
      baseWs,
    );
    expect(recheck.ok).toBe(false);
    expect(recheck.blockedCellIndices).toEqual([0]);
  });

  it('supports mid-batch cancel (marking remaining cells skipped_cancelled + releasing deferred Auto-Purge) and user-return idle purge', async () => {
    const sharedDir = await makeTempDir('cs-t016-cancel-');
    const simulator = new Rx9070XtSimulator({ stepIntervalMs: 25 });
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: sharedDir,
      autoPurgeIdleMs: 5_000,
      watchdogSilentMs: 3_000,
    });
    const purgeReasons: string[] = [];
    const runtime = createHostRuntime(
      settings,
      { simulator, watchdogCheckIntervalMs: 25 },
      {
        onSseBroadcast: (type, payload) => {
          if (type === 'vram_purged') {
            purgeReasons.push((payload as { reason: string }).reason);
          }
        },
      },
    );
    activeDisposers.push(async () => {
      await runtime.dispose();
    });

    const manager = new BatchSweepManager({
      queueScheduler: runtime.queueScheduler,
      comfyClient: runtime.comfyClient,
      processManager: runtime.processManager,
      galleryLibrary: runtime.galleryLibrary,
      compileWorkspaceOnHost: async (ws, opts) => ({
        workspace: ws,
        compiled: compileWorkspaceAst(ws, opts),
      }),
      resolveSharedDir: () => sharedDir,
    });
    activeDisposers.push(() => manager.dispose());

    const baseWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'review_first',
      tier: 'balanced_864p',
    });

    await manager.startSweep({
      request: { mode: 'seed_draw', seedDrawCount: 4 },
      baseWorkspace: baseWs,
      userApproved: true,
      origin: 'ui',
    });

    await waitUntil(() => {
      const s = manager.getActiveSweep();
      return s && s.cells[0]!.status === 'succeeded' && s.cells[1]!.status === 'running';
    });

    const cancelled = await manager.cancelSweep();
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelled?.cells[0]!.status).toBe('succeeded');
    expect(cancelled?.cells[2]!.status).toBe('skipped_cancelled');
    expect(cancelled?.cells[3]!.status).toBe('skipped_cancelled');
    expect(purgeReasons).toContain('idle_timeout');
    expect(runtime.queueScheduler.isModelsPotentiallyLoaded()).toBe(false);

    // Idle lane + user-return pause triggers immediate `idle_queue_paused_on_return` purge!
    runtime.queueScheduler.updateIdlePolicy({
      awayModeEnabled: true,
      pauseOnUserReturn: true,
    });
    await manager.startSweep({
      request: { mode: 'seed_draw', seedDrawCount: 2, targetQueue: 'idle' },
      baseWorkspace: baseWs,
      userApproved: true,
      origin: 'ui',
    });
    await waitUntil(() => manager.getActiveSweep()?.cells[0]?.status === 'running');
    runtime.queueScheduler.reportUserReturn();
    await waitUntil(() => purgeReasons.includes('idle_queue_paused_on_return'));
    expect(purgeReasons).toContain('idle_queue_paused_on_return');
    await manager.cancelSweep();
  });
});

describe('T016: Host HTTP Routes, CSRF Fence, 11th Agent Tool comfy_batch_sweep & Client UI SSR', () => {
  it('enforces CSRF fence, non-silent Agent Tool draft gate, apply-cell review_first & renders BatchSweepDrawer + ComfyToolViewCard', async () => {
    const sharedDir = await makeTempDir('cs-t016-http-');
    const harness = createHostHarness(sharedDir, { stepIntervalMs: 8, autoPurgeIdleMs: 0 });
    activeDisposers.push(() => harness.dispose());

    expect(COMFY_AGENT_TOOL_NAMES).toHaveLength(11);
    expect(COMFY_AGENT_TOOL_NAMES).toContain('comfy_batch_sweep');
    expect(COMFY_TOOLVIEW_KEYS).toHaveLength(11);
    expect(COMFY_TOOLVIEW_KEYS).toContain('comfy_batch_sweep');

    // CSRF rejection on POST /api/sweep/start
    const csrfResp = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/sweep/start',
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { mode: 'seed_draw', seedDrawCount: 2, userApproved: true },
    });
    expect(csrfResp.statusCode).toBe(403);

    // 11th Agent Tool `comfy_batch_sweep` under review_first -> creates draft with 0 jobs enqueued!
    const sweepTool = harness.toolsByName.get('comfy_batch_sweep')!;
    expect(sweepTool).toBeDefined();
    expect(sweepTool.isConcurrencySafe?.({ action: 'status' })).toBe(true);
    expect(sweepTool.isConcurrencySafe?.({ action: 'plan_xy_grid' })).toBe(false);

    const abortCtrl = new AbortController();
    abortCtrl.abort(new Error('cancelled by user'));
    await expect(
      sweepTool.execute({ action: 'status' }, { signal: abortCtrl.signal }),
    ).rejects.toThrow('cancelled by user');

    const draftRes = (await sweepTool.execute(
      {
        action: 'plan_xy_grid',
        baseSeed: 909090,
        xAxisKind: 'steps',
        xValues: [8, 12],
        titleZh: '步数快测',
      },
      { signal: new AbortController().signal },
    )) as {
      ok: boolean;
      status: string;
      sweepStatus: string;
      requiresManualApproval: boolean;
      sweepId: string;
      totalCells: number;
    };
    expect(draftRes.ok).toBe(true);
    expect(draftRes.status).toBe('awaiting_user_approval');
    expect(draftRes.sweepStatus).toBe('draft_awaiting_approval');
    expect(draftRes.requiresManualApproval).toBe(true);
    expect(draftRes.totalCells).toBe(2);

    const healthBefore = await invokeWebRoute(harness.getRoute(), {
      method: 'GET',
      url: '/comfy-scratch/api/health',
    });
    expect(healthBefore.json<{ queueDepth: number }>().queueDepth).toBe(0);

    // Human approves draft via POST /api/sweep/start
    const approveResp = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/sweep/start',
      body: { sweepId: draftRes.sweepId, userApproved: true },
    });
    expect(approveResp.statusCode).toBe(200);

    const doneSweep = await waitUntil(async () => {
      const resp = await invokeWebRoute(harness.getRoute(), {
        method: 'GET',
        url: '/comfy-scratch/api/sweep/status',
      });
      const sweep = resp.json<{ ok: boolean; sweep: BatchSweepSnapshot | null }>().sweep;
      return sweep?.status === 'completed' ? sweep : null;
    });
    expect(doneSweep.succeededCount).toBe(2);
    expect(doneSweep.posterImageUrl).toBeTruthy();

    // Fetch synthesized poster via /api/media/view?type=gallery and verify safe headers + PNG bytes
    const posterUrl = new URL(doneSweep.posterImageUrl!, 'http://127.0.0.1:4691');
    const mediaResp = await invokeWebRoute(harness.getRoute(), {
      method: 'GET',
      url: `/comfy-scratch/api/media/view${posterUrl.search}`,
    });
    expect(mediaResp.statusCode).toBe(200);
    expect(mediaResp.headers['content-type']).toBe('image/png');
    expect(mediaResp.headers['x-content-type-options']).toBe(
      SAFE_IMAGE_RESPONSE_HEADERS['x-content-type-options'],
    );
    expect(sniffSafeRasterImage(mediaResp.bodyBuffer)?.mime).toBe('image/png');

    // Apply cell 1 (steps=12, seed=909090) back to canvas -> forced review_first, 0 jobs enqueued!
    const applyResp = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/sweep/apply-cell',
      body: { sweepId: doneSweep.sweepId, cellIndex: 1 },
    });
    expect(applyResp.statusCode).toBe(200);
    const applied = applyResp.json<{
      ok: boolean;
      seed: number;
      workspace: ScratchWorkspaceAst;
    }>();
    expect(applied.ok).toBe(true);
    expect(applied.seed).toBe(909090);
    expect(applied.workspace.gateMode).toBe('review_first');
    const appliedSampler = Object.values(applied.workspace.blocks).find(
      (b) => b.kind === 'sampler_single_pass',
    )!;
    expect(appliedSampler.params.steps).toBe(12);
    expect(appliedSampler.params.seed).toBe(909090);

    // Store SSE hydration + SSR rendering of BatchSweepDrawer, Workbench split menu, Stage bar, & ComfyToolViewCard
    const store = new StudioStore();
    store.applyServerEnvelope({
      seq: 1,
      type: 'sweep_updated',
      timestamp: new Date().toISOString(),
      payload: { sweep: doneSweep, origin: 'ui' },
    } as SseEventEnvelope);
    store.openSweepDrawer('xy_grid');
    const snap = store.getSnapshot();
    expect(snap.sweep.activeSweep?.sweepId).toBe(doneSweep.sweepId);

    const drawerHtml = renderToStaticMarkup(
      React.createElement(BatchSweepDrawer, { store, snapshot: snap }),
    );
    expect(drawerHtml).toContain('data-sweep-drawer="true"');
    expect(drawerHtml).toContain('data-sweep-poster="true"');
    expect(drawerHtml).toContain('data-sweep-matrix="true"');
    expect(drawerHtml).toContain('总览对比海报');

    const wbHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store }),
    );
    expect(wbHtml).toContain('data-action="open-run-menu"');

    const stageHtml = renderToStaticMarkup(
      React.createElement(PreviewStagePanel, { store, snapshot: snap, variant: 'dock' }),
    );
    expect(stageHtml).toContain('data-stage-sweep-bar="completed"');

    const cardHtml = renderToStaticMarkup(
      React.createElement(ComfyToolViewCard, {
        callId: 'call_t016_1',
        phase: 'result',
        toolName: 'comfy_batch_sweep',
        block: {
          content: [{ type: 'text', text: 'BatchSweep (plan_xy_grid): 已创建 2 格待确认草案' }],
          isError: false,
          meta: {
            status: 'awaiting_user_approval',
            requiresManualApproval: true,
            actionSummaryZh: '已规划步数快测草案（2 格），等待用户人工确认',
          },
        },
        onOpenSweepDrawer: () => {},
      } as never),
    );
    expect(cardHtml).toContain('连抽与 X/Y 参数对比');
    expect(cardHtml).toContain('打开连抽与 X/Y 参数对比工坊');

    // P2-01: Seed-labelled cell Pin-A does NOT duplicate (#seed)
    store.pinSweepCellAsAnchorA({
      ...doneSweep.cells[0]!,
      xLabel: `#${doneSweep.cells[0]!.seed}`,
    });
    expect(store.getSnapshot().stageCompare.pinnedAnchorA?.labelZh).toBe(
      `A · #${doneSweep.cells[0]!.seed}`,
    );

    // P2-03: Unapproved POST /api/sweep/start cannot bypass host review_first via body workspace.gateMode='auto_run'
    const spoofedAutoRunWs: ScratchWorkspaceAst = {
      ...applied.workspace,
      gateMode: 'auto_run',
    };
    const bypassAttempt = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/sweep/start',
      body: {
        mode: 'seed_draw',
        seedDrawCount: 2,
        workspace: spoofedAutoRunWs,
        userApproved: false,
      },
    });
    expect(bypassAttempt.statusCode).toBe(202);
    expect(bypassAttempt.json<{ status: string }>().status).toBe('draft_awaiting_approval');
    const healthAfterSpoof = await invokeWebRoute(harness.getRoute(), {
      method: 'GET',
      url: '/comfy-scratch/api/health',
    });
    expect(healthAfterSpoof.json<{ queueDepth: number }>().queueDepth).toBe(0);

    // P1-01: Continuous concurrent GET /api/media/view?type=gallery reads NEVER return 403 while cells & poster write to gallery/assets/
    const cellImgUrl = new URL(doneSweep.cells[0]!.outputImageUrl!, 'http://127.0.0.1:4691');
    const approvedId = bypassAttempt.json<{ sweep: BatchSweepSnapshot }>().sweep.sweepId;
    const approveRace = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/sweep/start',
      body: { sweepId: approvedId, userApproved: true },
    });
    expect(approveRace.statusCode).toBe(200);

    let raceSweepDone = false;
    const pollSweepDone = (async () => {
      await waitUntil(async () => {
        const resp = await invokeWebRoute(harness.getRoute(), {
          method: 'GET',
          url: '/comfy-scratch/api/sweep/status',
        });
        const s = resp.json<{ sweep: BatchSweepSnapshot | null }>().sweep;
        return s?.sweepId === approvedId && s.status === 'completed' ? s : null;
      });
      raceSweepDone = true;
    })();

    const mediaStatuses: number[] = [];
    while (!raceSweepDone) {
      const batchReads = await Promise.all(
        Array.from({ length: 4 }, () =>
          invokeWebRoute(harness.getRoute(), {
            method: 'GET',
            url: `/comfy-scratch/api/media/view${cellImgUrl.search}`,
          }),
        ),
      );
      for (const r of batchReads) {
        mediaStatuses.push(r.statusCode);
      }
    }
    await pollSweepDone;
    expect(mediaStatuses.length).toBeGreaterThan(0);
    expect(mediaStatuses.every((code) => code === 200)).toBe(true);
  });
});
