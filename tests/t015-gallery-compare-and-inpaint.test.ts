import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPresetWorkspaceAst,
  compileWorkspaceAst,
  KREA2_LARGE_MASK_RATIO_THRESHOLD,
} from '../src/compiler/index.js';
import {
  COMFY_TOOLVIEW_KEYS,
  ComfyToolViewCard,
  GalleryDrawer,
  PreviewStagePanel,
  SplitCurtainCompare,
  StudioStore,
} from '../src/client/index.js';
import {
  computeMaskAreaRatio,
  encodeNonInterlacedRgbaPng,
  invertMaskBitmap,
  stampBrushStroke,
  synthesizeNonDestructiveRgba,
  tryDecodeRawRgbaPng,
  uint8ArrayToBase64,
} from '../src/client/inpaint/index.js';
import {
  analyzePngMaskAreaRatio,
  apply as applyHostPlugin,
  COMFY_AGENT_TOOL_NAMES,
  GalleryLibrary,
  GalleryLibraryError,
  renderStandaloneStageHtml,
  SAFE_IMAGE_RESPONSE_HEADERS,
} from '../src/host/index.js';
import type {
  GalleryArtworkRecord,
  QueueJobRecord,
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

  const res = {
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
      resolveDone();
    },
    on() {
      return res;
    },
  } as unknown as ServerResponse;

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

function createHostHarness(sharedDir: string) {
  let route: WebRoute | null = null;
  const toolsByName = new Map<string, ToolDefinition>();
  const effects: Array<() => void> = [];
  const simulator = new Rx9070XtSimulator({ stepIntervalMs: 5 });

  const ctx = {
    webServer: {
      protocol: 'http:',
      getOrigin: () => 'http://127.0.0.1:4691',
      permits: () => true,
      register(r: WebRoute) {
        route = r;
        return () => {
          route = null;
        };
      },
    },
    connection: {
      requestRejection: () => undefined,
      browserAuthRedirectUrl: () => undefined,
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
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
      return () => {};
    },
    on() {
      return () => {};
    },
    get() {
      return undefined;
    },
  };

  applyHostPlugin(
    ctx as never,
    {
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: sharedDir,
      defaultGateMode: 'review_first',
      defaultTier: 'balanced_864p',
      autoPurgeIdleMs: 60_000,
    },
    { simulator },
  );

  return {
    simulator,
    toolsByName,
    getRoute: () => {
      if (!route) throw new Error('WebRoute not registered');
      return route;
    },
    async dispose() {
      for (const fn of effects.splice(0)) fn();
      await simulator.stop().catch(() => {});
    },
  };
}

function makeFakeJob(seed: number, jobId = `job_${seed}`): QueueJobRecord {
  return {
    jobId,
    workspaceId: 'ws_test',
    arch: 'krea2',
    tier: 'balanced_864p',
    seed,
    status: 'succeeded',
    progressStep: 12,
    totalSteps: 12,
    secPerIter: 1.85,
    outputImageUrls: [`comfy-scratch/api/media/view?type=output&filename=out_${seed}.png`],
    retryForbiddenSameSeed: false,
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  };
}

describe('T015: Persistent Artwork Gallery, A/B Split Curtain & Non-Destructive RGBA Inpaint Painter', () => {
  it('persists artwork assets + index atomically across restarts, exempts starred entries from cap, and cleans evicted/deleted orphans', async () => {
    const sharedDir = await makeTempDir('cs-t015-gallery-');
    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'review_first',
      tier: 'balanced_864p',
    });

    const lib = new GalleryLibrary({
      resolveSharedDir: () => sharedDir,
      maxEntries: 3,
    });

    const png1 = encodeDeterministicPng({ arch: 'krea2', width: 64, height: 64, seed: 101, step: 12, totalSteps: 12 });
    const png2 = encodeDeterministicPng({ arch: 'krea2', width: 64, height: 64, seed: 102, step: 12, totalSteps: 12 });
    const png3 = encodeDeterministicPng({ arch: 'krea2', width: 64, height: 64, seed: 103, step: 12, totalSteps: 12 });
    const png4 = encodeDeterministicPng({ arch: 'krea2', width: 64, height: 64, seed: 104, step: 12, totalSteps: 12 });
    const beforePng = encodeDeterministicPng({ arch: 'krea2', width: 64, height: 64, seed: 999, step: 1, totalSteps: 1 });

    const r1 = await lib.recordCompletedJob({
      job: makeFakeJob(101),
      workspaceSnapshot: ws,
      outputImages: [{ bytes: png1 }],
      beforeReferenceImage: { bytes: beforePng },
      titleZh: '星标老作品',
    });
    expect(r1.entry.beforeReferenceImageUrl).toContain('type=gallery&filename=');
    await lib.setStarred(r1.entry.entryId, true);

    const r2 = await lib.recordCompletedJob({
      job: makeFakeJob(102),
      workspaceSnapshot: ws,
      outputImages: [{ bytes: png2 }],
      titleZh: '未星标最老作品',
    });
    await lib.recordCompletedJob({
      job: makeFakeJob(103),
      workspaceSnapshot: ws,
      outputImages: [{ bytes: png3 }],
      titleZh: '作品3',
    });
    // Adding 4th entry exceeds maxEntries=3 -> must evict r2 (oldest unstarred), NOT r1 (starred!)
    await lib.recordCompletedJob({
      job: makeFakeJob(104),
      workspaceSnapshot: ws,
      outputImages: [{ bytes: png4 }],
      titleZh: '最新作品4',
    });

    const list = await lib.listEntries();
    expect(list.map((e) => e.seed)).toEqual([104, 103, 101]);
    expect(list.find((e) => e.entryId === r1.entry.entryId)?.starred).toBe(true);
    expect(list.find((e) => e.entryId === r2.entry.entryId)).toBeUndefined();

    // Evicted r2 asset file must be cleaned up on disk while r1 & r1_before remain
    const assetsDir = path.join(sharedDir, 'gallery', 'assets');
    const filesOnDisk = await readdir(assetsDir);
    expect(filesOnDisk.some((f) => f.startsWith(r2.entry.entryId))).toBe(false);
    expect(filesOnDisk.some((f) => f.startsWith(`${r1.entry.entryId}_0`))).toBe(true);
    expect(filesOnDisk.some((f) => f.startsWith(`${r1.entry.entryId}_before`))).toBe(true);

    // Simulate full DSH NEXT restart: fresh GalleryLibrary instance reloads everything intact
    const reloaded = new GalleryLibrary({ resolveSharedDir: () => sharedDir });
    const reloadedList = await reloaded.listEntries();
    expect(reloadedList).toHaveLength(3);
    expect(reloadedList[2]!.entryId).toBe(r1.entry.entryId);
    expect(reloadedList[2]!.starred).toBe(true);
    expect(reloadedList[2]!.beforeReferenceImageUrl).toBe(r1.entry.beforeReferenceImageUrl);

    // Delete entry 103 -> asset file removed from disk
    const entry103 = reloadedList.find((e) => e.seed === 103)!;
    const deleted = await reloaded.deleteEntry(entry103.entryId);
    expect(deleted.removedAssetFiles.length).toBe(1);
    expect(existsSync(path.join(assetsDir, deleted.removedAssetFiles[0]!))).toBe(false);

    // Non-raster fake SVG rejected with 415
    await expect(
      reloaded.recordCompletedJob({
        job: makeFakeJob(555),
        workspaceSnapshot: ws,
        outputImages: [{ bytes: Buffer.from('<svg onload="alert(1)"/>', 'utf8') }],
      }),
    ).rejects.toMatchObject({ code: 'E_GALLERY_INVALID_IMAGE', status: 415 });
  });

  it('enforces R2-18 (failed atomic disk commit never mutates memory cache) and R2-09 (rejects gallery symlink/junction escape)', async () => {
    const sharedDir = await makeTempDir('cs-t015-r2-');
    const outsideDir = await makeTempDir('cs-t015-outside-');
    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const validPng = encodeDeterministicPng({ arch: 'krea2', width: 32, height: 32, seed: 77, step: 12, totalSteps: 12 });

    let shouldFailIndexWrite = false;
    const { writeFileAtomicallyWithinRealRoot } = await import('../src/host/network-security.js');
    const lib = new GalleryLibrary({
      resolveSharedDir: () => sharedDir,
      persistFileAtomically: async (params) => {
        if (shouldFailIndexWrite && params.targetPath.endsWith('gallery-index.json')) {
          throw new Error('Injected EACCES index write failure');
        }
        return await writeFileAtomicallyWithinRealRoot(params);
      },
    });

    const first = await lib.recordCompletedJob({
      job: makeFakeJob(77),
      workspaceSnapshot: ws,
      outputImages: [{ bytes: validPng }],
    });
    expect(lib.getCachedList()).toHaveLength(1);

    // R2-18: Fail atomic write on star, delete, and record -> memory cache MUST remain untouched
    shouldFailIndexWrite = true;
    await expect(lib.setStarred(first.entry.entryId, true)).rejects.toThrow('Injected EACCES');
    expect(lib.getCachedList()[0]!.starred).toBe(false);

    await expect(lib.deleteEntry(first.entry.entryId)).rejects.toThrow('Injected EACCES');
    expect(lib.getCachedList()).toHaveLength(1);

    const assetsBefore = await readdir(path.join(sharedDir, 'gallery', 'assets'));
    await expect(
      lib.recordCompletedJob({
        job: makeFakeJob(88),
        workspaceSnapshot: ws,
        outputImages: [{ bytes: validPng }],
      }),
    ).rejects.toThrow('Injected EACCES');
    expect(lib.getCachedList()).toHaveLength(1);
    // Staged orphan asset from failed recordCompletedJob must be rolled back
    const assetsAfter = await readdir(path.join(sharedDir, 'gallery', 'assets'));
    expect(assetsAfter).toEqual(assetsBefore);

    // R2-09: Replace `gallery/assets` with a directory junction pointing outside `sharedDir`
    shouldFailIndexWrite = false;
    const assetsPath = path.join(sharedDir, 'gallery', 'assets');
    await rm(assetsPath, { recursive: true, force: true });
    await symlink(outsideDir, assetsPath, process.platform === 'win32' ? 'junction' : 'dir');

    // Warm memory cache MUST NOT bypass non-following lstat/realpath verification!
    await expect(lib.listEntries()).rejects.toThrow(GalleryLibraryError);
    await expect(lib.listEntries()).rejects.toMatchObject({
      code: 'E_GALLERY_PATH_BOUNDARY',
      status: 403,
    });
    await expect(lib.readGalleryAsset('anything.png')).rejects.toMatchObject({
      code: 'E_GALLERY_PATH_BOUNDARY',
      status: 403,
    });
  });

  it('synthesizes non-destructive RGBA mask PNGs preserving 100% original RGB under A=0 and links with Host analyzePngMaskAreaRatio + Redline 3', async () => {
    const width = 40;
    const height = 20;
    const sourceRgba = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const p = (y * width + x) * 4;
        sourceRgba[p] = (x * 6 + 17) & 0xff; // non-zero distinct R
        sourceRgba[p + 1] = (y * 11 + 53) & 0xff; // non-zero distinct G
        sourceRgba[p + 2] = ((x + y) * 4 + 91) & 0xff; // non-zero distinct B
        sourceRgba[p + 3] = 255;
      }
    }

    // Paint left half (~50% area, well above Krea 2 Redline 3 25% threshold)
    const mask = new Uint8Array(width * height);
    stampBrushStroke(mask, width, height, 6, 4, 6, 16, 14, 1);
    stampBrushStroke(mask, width, height, 14, 4, 14, 16, 14, 1);

    const clientMetrics = computeMaskAreaRatio(mask);
    expect(clientMetrics.paintedPixels).toBeGreaterThan(0);
    expect(clientMetrics.maskAreaRatio).toBeGreaterThanOrEqual(KREA2_LARGE_MASK_RATIO_THRESHOLD);

    // Invert sanity check
    const inverted = invertMaskBitmap(mask);
    expect(computeMaskAreaRatio(inverted).maskAreaRatio).toBeCloseTo(
      1 - clientMetrics.maskAreaRatio,
      5,
    );

    // Synthesize non-destructive RGBA & encode directly to non-interlaced 8-bit RGBA PNG
    const merged = synthesizeNonDestructiveRgba(sourceRgba, mask);
    const pngBytes = await encodeNonInterlacedRgbaPng(merged, width, height);

    // 1. Decode back directly and assert ZERO RGB zeroing at every A=0 pixel!
    const decoded = await tryDecodeRawRgbaPng(pngBytes);
    expect(decoded).not.toBeNull();
    expect(decoded!.width).toBe(width);
    expect(decoded!.height).toBe(height);
    let verifiedPaintedCount = 0;
    let verifiedKeptCount = 0;
    for (let i = 0; i < width * height; i += 1) {
      const p = i * 4;
      expect(decoded!.rgba[p]).toBe(sourceRgba[p]);
      expect(decoded!.rgba[p + 1]).toBe(sourceRgba[p + 1]);
      expect(decoded!.rgba[p + 2]).toBe(sourceRgba[p + 2]);
      if (mask[i]) {
        expect(decoded!.rgba[p + 3]).toBe(0);
        verifiedPaintedCount += 1;
      } else {
        expect(decoded!.rgba[p + 3]).toBe(255);
        verifiedKeptCount += 1;
      }
    }
    expect(verifiedPaintedCount).toBe(clientMetrics.paintedPixels);
    expect(verifiedKeptCount).toBe(width * height - clientMetrics.paintedPixels);

    // 2. Host analyzePngMaskAreaRatio MUST agree with exact painted ratio
    const hostAnalyzed = analyzePngMaskAreaRatio(Buffer.from(pngBytes));
    expect(hostAnalyzed.maskAreaKnown).toBe(true);
    expect(hostAnalyzed.maskAreaRatio).toBeCloseTo(clientMetrics.maskAreaRatio, 5);

    // 3. Upload via Host POST /api/media/upload-input and verify synchronous maskAreaRatio + Redline 3 linkage
    const sharedDir = await makeTempDir('cs-t015-inpaint-host-');
    const harness = createHostHarness(sharedDir);
    activeDisposers.push(() => harness.dispose());

    const uploadResp = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/media/upload-input',
      body: {
        filename: 'portrait_painted_mask.png',
        dataBase64: uint8ArrayToBase64(pngBytes),
      },
    });
    expect(uploadResp.statusCode).toBe(200);
    const uploadJson = uploadResp.json<{
      ok: boolean;
      relativePath: string;
      maskAreaKnown: boolean;
      maskAreaRatio: number;
      maskFrozenPath: string | null;
      maskFingerprint: string | null;
    }>();
    expect(uploadJson.ok).toBe(true);
    expect(uploadJson.maskAreaKnown).toBe(true);
    expect(uploadJson.maskAreaRatio).toBeCloseTo(clientMetrics.maskAreaRatio, 5);
    expect(uploadJson.maskFrozenPath).toBeTruthy();
    expect(uploadJson.maskFingerprint).toBeTruthy();

    // Test StudioStore commitInpaintMaskPng + Redline 3: Krea 2 CFG=1.0 OK, unlocked CFG=2.5 BLOCKED!
    const store = new StudioStore({
      transport: {
        uploadInputImage: async () => uploadJson,
      },
    });
    // P2-03: Also verify adopting a detached `image_load_inpaint_mask` via `targetBlockId` leaves ZERO orphan detached duplicates
    const detachedStore = new StudioStore({
      transport: {
        uploadInputImage: async () => uploadJson,
      },
    });
    const detachedId = detachedStore.addDetachedBlock('image_load_inpaint_mask');
    expect(detachedStore.getSnapshot().workspace.detachedRootIds).toContain(detachedId);
    detachedStore.openInpaintMaskModal({ targetBlockId: detachedId });
    const detachedCommitted = await detachedStore.commitInpaintMaskPng({
      filename: 'portrait_painted_mask.png',
      dataBase64: uint8ArrayToBase64(pngBytes),
      clientMaskAreaRatio: clientMetrics.maskAreaRatio,
    });
    expect(detachedCommitted).toBe(true);
    const detachedSnap = detachedStore.getSnapshot();
    expect(detachedSnap.workspace.detachedRootIds).not.toContain(detachedId);
    const allInpaintBlocks = Object.values(detachedSnap.workspace.blocks).filter(
      (b) => b.kind === 'image_load_inpaint_mask',
    );
    expect(allInpaintBlocks).toHaveLength(1);
    expect(allInpaintBlocks[0]!.id).toBe(detachedId);

    const committed = await store.commitInpaintMaskPng({
      filename: 'portrait_painted_mask.png',
      dataBase64: uint8ArrayToBase64(pngBytes),
      clientMaskAreaRatio: clientMetrics.maskAreaRatio,
    });
    expect(committed).toBe(true);
    const snap = store.getSnapshot();
    expect(snap.compiled.ok).toBe(true);
    const inpaintBlock = Object.values(snap.workspace.blocks).find(
      (b) => b.kind === 'image_load_inpaint_mask',
    );
    expect(inpaintBlock).toBeDefined();
    expect(inpaintBlock!.params.maskAreaKnown).toBe(true);
    expect(inpaintBlock!.params.maskAreaRatio).toBeCloseTo(clientMetrics.maskAreaRatio, 5);

    // Unlocking Krea 2 CFG > 1.0 with this >= 25% painted mask MUST trigger Redline 3 BLOCK
    const samplerBlock = Object.values(snap.workspace.blocks).find(
      (b) => b.kind === 'sampler_single_pass',
    )!;
    const violatedAst: ScratchWorkspaceAst = {
      ...snap.workspace,
      blocks: {
        ...snap.workspace.blocks,
        [samplerBlock.id]: {
          ...samplerBlock,
          params: {
            ...samplerBlock.params,
            cfgExpertUnlocked: true,
            cfg: 2.5,
          },
        },
      },
    };
    const violatedCompile = compileWorkspaceAst(violatedAst);
    expect(violatedCompile.ok).toBe(false);
    expect(
      violatedCompile.diagnostics.some(
        (d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK' && d.severity === 'BLOCK',
      ),
    ).toBe(true);
  });

  it('auto-archives simulator job outputs, serves type=gallery securely, enforces CSRF fence, and runs 10th Agent Tool comfy_gallery_manage without silent generation', async () => {
    const sharedDir = await makeTempDir('cs-t015-e2e-');
    const harness = createHostHarness(sharedDir);
    activeDisposers.push(() => harness.dispose());

    // 11 tools registered on both Host and Client toolviews (including T015 comfy_gallery_manage)
    expect(COMFY_AGENT_TOOL_NAMES.length).toBeGreaterThanOrEqual(10);
    expect(COMFY_AGENT_TOOL_NAMES).toContain('comfy_gallery_manage');
    expect(COMFY_TOOLVIEW_KEYS.length).toBeGreaterThanOrEqual(10);
    expect(COMFY_TOOLVIEW_KEYS).toContain('comfy_gallery_manage');

    // Run real simulator generation end-to-end via HTTP API
    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'review_first',
      tier: 'balanced_864p',
    });
    const submitResp = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/queue/submit',
      body: {
        workspace: ws,
        targetQueue: 'normal',
        seedOverride: 20261205,
        userApproved: true,
      },
    });
    expect(submitResp.statusCode).toBe(200);
    expect(submitResp.json<{ ok: boolean }>().ok).toBe(true);

    // Wait for simulator job completion + async persistent gallery archiving
    let archivedEntries: GalleryArtworkRecord[] = [];
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const poll = await invokeWebRoute(harness.getRoute(), {
        method: 'GET',
        url: '/comfy-scratch/api/gallery/list',
      });
      const parsed = poll.json<{ ok: boolean; entries: GalleryArtworkRecord[] }>();
      if (parsed.ok && parsed.entries.length > 0) {
        archivedEntries = parsed.entries;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(archivedEntries).toHaveLength(1);

    // Stop simulator completely (simulating temp output dir gone / cold stop) -> gallery assets MUST still load!
    await harness.simulator.stop();

    // GET /api/gallery/list
    const listResp = await invokeWebRoute(harness.getRoute(), {
      method: 'GET',
      url: '/comfy-scratch/api/gallery/list',
    });
    expect(listResp.statusCode).toBe(200);
    const listBody = listResp.json<{ ok: boolean; entries: GalleryArtworkRecord[] }>();
    expect(listBody.ok).toBe(true);
    expect(listBody.entries).toHaveLength(1);
    const archived = listBody.entries[0]!;
    expect(archived.seed).toBe(20261205);
    expect(archived.arch).toBe('krea2');
    expect(archived.imageUrls[0]).toMatch(/^comfy-scratch\/api\/media\/view\?type=gallery&filename=/);

    // GET /api/media/view?type=gallery&filename=... serves verified PNG with SAFE_IMAGE_RESPONSE_HEADERS
    const mediaPath = `/${archived.imageUrls[0]}`;
    const mediaResp = await invokeWebRoute(harness.getRoute(), {
      method: 'GET',
      url: mediaPath,
    });
    expect(mediaResp.statusCode).toBe(200);
    expect(mediaResp.headers['content-type']).toBe('image/png');
    for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) {
      expect(mediaResp.headers[k.toLowerCase()]).toBe(v);
    }

    // Subfolder or traversal on type=gallery is blocked
    const badMedia = await invokeWebRoute(harness.getRoute(), {
      method: 'GET',
      url: '/comfy-scratch/api/media/view?type=gallery&subfolder=sub&filename=test.png',
    });
    expect(badMedia.statusCode).toBe(400);

    // CSRF cross-site write fence blocks POST /api/gallery/star
    const crossSite = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/gallery/star',
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { entryId: archived.entryId, starred: true },
    });
    expect(crossSite.statusCode).toBe(403);

    const getQueueDepth = async (): Promise<number> => {
      const h = await invokeWebRoute(harness.getRoute(), {
        method: 'GET',
        url: '/comfy-scratch/api/health',
      });
      return h.json<{ queueDepth: number }>().queueDepth;
    };

    // Agent Tool `comfy_gallery_manage`: list / star / send_to_img2img / send_to_inpaint / send_to_controlnet / restore / abort / delete
    const tool = harness.toolsByName.get('comfy_gallery_manage')!;
    expect(tool).toBeDefined();
    const ac = new AbortController();

    const toolList = (await tool.execute({ action: 'list', q: '20261205' }, {
      signal: ac.signal,
    } as never)) as Record<string, unknown>;
    expect(toolList.ok).toBe(true);
    expect(toolList.totalCount).toBe(1);

    const toolStar = (await tool.execute(
      { action: 'star', entryId: archived.entryId, starred: true },
      { signal: ac.signal } as never,
    )) as Record<string, unknown>;
    expect(toolStar.ok).toBe(true);

    // send_to_img2img -> mounts image_load_img2img and NEVER silently triggers generation!
    const sentImg2Img = (await tool.execute(
      { action: 'send_to_img2img', entryId: archived.entryId },
      { signal: ac.signal } as never,
    )) as Record<string, unknown>;
    expect(sentImg2Img.ok).toBe(true);
    expect(sentImg2Img.compileOk).toBe(true);
    expect(sentImg2Img.autoRunExemptBlocked).toBe(true);
    expect(await getQueueDepth()).toBe(0);

    // send_to_controlnet alongside img2img -> mounts controlnet_guidance cleanly and compiles OK
    const sentCn = (await tool.execute(
      { action: 'send_to_controlnet', entryId: archived.entryId },
      { signal: ac.signal } as never,
    )) as Record<string, unknown>;
    expect(sentCn.ok).toBe(true);
    expect(sentCn.compileOk).toBe(true);

    // send_to_inpaint right after send_to_img2img -> MUST auto-clear mutually exclusive image_load_img2img!
    // Meanwhile R1-07 still holds E_INPAINT_INPUT_UNFROZEN until user paints an RGBA Alpha mask.
    const sentInpaintResp = await invokeWebRoute(harness.getRoute(), {
      method: 'POST',
      url: '/comfy-scratch/api/gallery/send-to-input',
      body: { entryId: archived.entryId, target: 'inpaint' },
    });
    expect(sentInpaintResp.statusCode).toBe(200);
    const sentInpaint = sentInpaintResp.json<{
      ok: boolean;
      removedBlockIds: string[];
      workspace: ScratchWorkspaceAst;
      compiled: { ok: boolean; diagnostics: Array<{ code: string; severity: string }> };
    }>();
    expect(sentInpaint.ok).toBe(true);
    expect(sentInpaint.removedBlockIds.length).toBeGreaterThanOrEqual(1);
    expect(
      Object.values(sentInpaint.workspace.blocks).some((b) => b.kind === 'image_load_img2img'),
    ).toBe(false);
    expect(
      Object.values(sentInpaint.workspace.blocks).some((b) => b.kind === 'image_load_inpaint_mask'),
    ).toBe(true);
    expect(
      sentInpaint.compiled.diagnostics.some((d) => d.code === 'E_SLOT_TYPE_MISMATCH'),
    ).toBe(false);
    expect(
      sentInpaint.compiled.diagnostics.some(
        (d) => d.code === 'E_INPAINT_INPUT_UNFROZEN' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    // restore with lockSeed=true -> restores original seed and NEVER triggers generation
    const restored = (await tool.execute(
      { action: 'restore', entryId: archived.entryId, lockSeed: true },
      { signal: ac.signal } as never,
    )) as Record<string, unknown>;
    expect(restored.ok).toBe(true);
    expect(restored.seed).toBe(20261205);
    expect(restored.autoRunExemptBlocked).toBe(true);
    expect(await getQueueDepth()).toBe(0);

    // AbortSignal obeyed immediately
    const abortedAc = new AbortController();
    abortedAc.abort(new Error('User stopped'));
    await expect(
      tool.execute({ action: 'list' }, { signal: abortedAc.signal } as never),
    ).rejects.toThrow('User stopped');

    // delete via tool
    const delRes = (await tool.execute(
      { action: 'delete', entryId: archived.entryId },
      { signal: ac.signal } as never,
    )) as Record<string, unknown>;
    expect(delRes.ok).toBe(true);
    expect(delRes.totalCount).toBe(0);
  });

  it('renders SplitCurtainCompare with zero-distortion clip-path, GalleryDrawer, PreviewStagePanel compare controls, ToolViewCard & standalone stage HTML', () => {
    // 1. SplitCurtainCompare geometry & ARIA attributes
    const splitHtml = renderToStaticMarkup(
      React.createElement(SplitCurtainCompare, {
        imageAUrl: 'comfy-scratch/api/media/view?type=gallery&filename=a.png',
        imageBUrl: 'comfy-scratch/api/media/view?type=gallery&filename=b.png',
        labelA: 'A · 基准',
        labelB: 'B · 当前',
        splitPct: 35,
        onChangeSplitPct: () => {},
      }),
    );
    expect(splitHtml).toContain('clip-path:inset(0 65% 0 0)');
    expect(splitHtml).toContain('role="slider"');
    expect(splitHtml).toContain('aria-valuemin="0"');
    expect(splitHtml).toContain('aria-valuemax="100"');
    expect(splitHtml).toContain('aria-valuenow="35"');
    expect(splitHtml).toContain('A · 基准');
    expect(splitHtml).toContain('B · 当前');

    // 2. StudioStore SSE `gallery_updated` + Before/After & Pin-A rendering in PreviewStagePanel + GalleryDrawer
    let emitSse: ((env: SseEventEnvelope) => void) | null = null;
    const store = new StudioStore({
      transport: {
        openEventStream: (onEvent, onStatus) => {
          emitSse = onEvent;
          onStatus('connected');
          return () => {};
        },
      },
    });
    const disconnect = store.connect();
    activeDisposers.push(() => disconnect());

    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const mockEntry: GalleryArtworkRecord = {
      entryId: 'gal_test_1',
      jobId: 'job_test_1',
      createdAt: new Date().toISOString(),
      starred: true,
      titleZh: '电影感雨夜书店',
      arch: 'krea2',
      tier: 'balanced_864p',
      seed: 849201442,
      totalSteps: 12,
      positivePromptPreview: '35mm Kodak film rainy street bookstore',
      baseModelName: 'krea2_turbo_fp8_scaled.safetensors',
      loraNames: [],
      imageUrls: ['comfy-scratch/api/media/view?type=gallery&filename=gal_test_1_0.png'],
      beforeReferenceImageUrl: 'comfy-scratch/api/media/view?type=gallery&filename=gal_test_1_before.png',
      workspaceSnapshot: ws,
    };

    emitSse!({
      seq: 1,
      type: 'gallery_updated',
      timestamp: new Date().toISOString(),
      payload: { entries: [mockEntry], latestEntry: mockEntry },
    });

    expect(store.getSnapshot().gallery.entries).toHaveLength(1);
    store.toggleBeforeAfterCompare();
    store.setCompareSplitPct(62);
    const stageHtml = renderToStaticMarkup(
      React.createElement(PreviewStagePanel, {
        variant: 'wide',
        store,
        snapshot: store.getSnapshot(),
      }),
    );
    expect(stageHtml).toContain('data-split-compare="true"');
    expect(stageHtml).toContain('clip-path:inset(0 38% 0 0)');
    expect(stageHtml).toContain('对比原图');
    expect(stageHtml).toContain('涂抹重绘');

    store.openGalleryDrawer();
    const drawerHtml = renderToStaticMarkup(
      React.createElement(GalleryDrawer, {
        store,
        snapshot: store.getSnapshot(),
      }),
    );
    expect(drawerHtml).toContain('data-gallery-drawer="true"');
    expect(drawerHtml).toContain('电影感雨夜书店');
    expect(drawerHtml).toContain('钉为基准 A');
    expect(drawerHtml).toContain('局部重绘');

    // 3. ComfyToolViewCard renders 10th tool `comfy_gallery_manage`
    const tvHtml = renderToStaticMarkup(
      React.createElement(ComfyToolViewCard, {
        callId: 'call_gal_1',
        toolName: 'comfy_gallery_manage',
        phase: 'result',
        block: {
          content: [{ type: 'text', text: 'Gallery (list): 共找到 1 件持久化作品' }],
          isError: false,
          meta: { ok: true, action: 'list', summaryZh: '共找到 1 件持久化作品' },
        },
        onOpenGalleryDrawer: () => {},
      } as never),
    );
    expect(tvHtml).toContain('作品画廊管理');
    expect(tvHtml).toContain('打开作品画廊查看历史成图与对比');

    // 4. Standalone popout stage HTML supports A/B split curtain, inline SVG handle & `gallery_updated` fallback
    const standaloneHtml = renderStandaloneStageHtml({ initialTheme: 'dark' });
    expect(standaloneHtml).toContain('data-split-compare="true"');
    expect(standaloneHtml).toContain('role="slider"');
    expect(standaloneHtml).toContain('gallery_updated');
    expect(standaloneHtml).toContain('selectedGalleryEntryId');
    expect(standaloneHtml).toContain('clipPath');
    expect(standaloneHtml).not.toContain('>⇄<');
  });
});
