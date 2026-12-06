import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { WebRoute } from '../src/dsh-ambient.js';
import {
  encodeNonInterlacedRgbaPng,
  StudioStore,
  updateBlockParam,
} from '../src/client/index.js';
import {
  apply as applyHostPlugin,
  mountInputImageIntoWorkspace,
  type HostPluginRawConfig,
  type HostRuntimeDeps,
} from '../src/host/index.js';
import { buildPresetWorkspaceAst, type ScratchWorkspaceAst } from '../src/shared/index.js';
import { Rx9070XtSimulator } from '../src/simulator/index.js';

function createDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let tempRoot = '';
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'w3r-ws-inpaint-'));
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    tempRoot = '';
  }
});

interface SseCapture {
  readonly event: string;
  readonly envelope: { readonly type: string; readonly payload: Record<string, unknown> };
}

function mountHost(config: HostPluginRawConfig = {}, deps: Partial<HostRuntimeDeps> = {}) {
  const effects: Array<() => unknown> = [];
  let route: WebRoute | undefined;

  const ctx = {
    webServer: {
      register(r: WebRoute) {
        route = r;
        return () => {};
      },
    },
    connection: { requestRejection: () => undefined },
    tools: { register: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    effect(fn: () => (() => unknown) | void) {
      const cleanup = fn();
      if (cleanup) effects.push(cleanup);
    },
  };

  const sim = deps.simulator ?? new Rx9070XtSimulator({ stepIntervalMs: 15 });
  applyHostPlugin(
    ctx as unknown as Context,
    {
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: path.join(tempRoot, 'shared'),
      defaultGateMode: 'review_first',
      ...config,
    },
    {
      runtimeTempDir: path.join(tempRoot, 'rt'),
      simulator: sim,
      ...deps,
    },
  );

  const sseEvents: SseCapture[] = [];
  let sseBuf = '';
  const sseRes = {
    statusCode: 200,
    writableEnded: false,
    setHeader() {},
    writeHead(s: number) {
      this.statusCode = s;
    },
    write(chunk: string | Buffer) {
      sseBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const frames = sseBuf.split('\n\n');
      sseBuf = frames.pop() ?? '';
      for (const frame of frames) {
        let ev = '';
        let data = '';
        for (const line of frame.split('\n')) {
          if (line.startsWith('event: ')) ev = line.slice(7).trim();
          if (line.startsWith('data: ')) data = line.slice(6).trim();
        }
        if (ev && data) {
          try {
            sseEvents.push({
              event: ev,
              envelope: JSON.parse(data) as SseCapture['envelope'],
            });
          } catch {
            // ignore
          }
        }
      }
      return true;
    },
    end() {
      this.writableEnded = true;
    },
  };
  void route!.handler(
    Object.assign(Readable.from([]), {
      method: 'GET',
      url: '/comfy-scratch/api/events',
      headers: { host: '127.0.0.1:4690' },
      socket: { encrypted: false },
    }) as unknown as IncomingMessage,
    sseRes as unknown as ServerResponse,
  );

  const request = async (params: {
    readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    readonly url: string;
    readonly body?: unknown;
  }) => {
    const raw = params.body !== undefined ? JSON.stringify(params.body) : '';
    const req = Object.assign(Readable.from(raw ? [raw] : []), {
      method: params.method,
      url: params.url,
      headers: {
        host: '127.0.0.1:4690',
        'sec-fetch-site': 'same-origin',
        ...(raw ? { 'content-type': 'application/json' } : {}),
      },
      socket: { encrypted: false },
    });
    let text = '';
    const res = {
      statusCode: 0,
      setHeader() {},
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) text = String(chunk);
      },
    };
    await route!.handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return {
      status: res.statusCode,
      json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    };
  };

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    sseRes.writableEnded = true;
    for (const c of [...effects].reverse()) {
      await Promise.resolve(c()).catch(() => {});
    }
  };
  cleanups.push(() => dispose());

  return { request, sseEvents, dispose };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('W3R-03 [P1]: Unified revision propagation, 409 edit reconciliation & unversioned PUT gate protection', () => {
  it('propagates workspaceRevision from custom preset save/delete in HTTP & SSE and prevents spurious 409 on subsequent edits', async () => {
    const host = mountHost({ defaultGateMode: 'review_first' });
    const init = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWs = init.json.workspace as ScratchWorkspaceAst;
    const initRev = init.json.workspaceRevision as number;

    const putStatuses: number[] = [];
    const store = new StudioStore({
      initialWorkspace: initWs,
      transport: {
        async saveCustomPreset(params) {
          const r = await host.request({
            method: 'POST',
            url: '/comfy-scratch/api/presets/save',
            body: params,
          });
          return r.json as never;
        },
        async deleteCustomPreset(presetId) {
          const r = await host.request({
            method: 'POST',
            url: '/comfy-scratch/api/presets/delete',
            body: { presetId },
          });
          return r.json as never;
        },
        async putWorkspace(workspace, options) {
          const r = await host.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace,
              ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
            },
          });
          putStatuses.push(r.status);
          return {
            ok: r.status === 200 && r.json.ok === true,
            status: r.status,
            code: typeof r.json.code === 'string' ? r.json.code : undefined,
            workspace: r.json.workspace as ScratchWorkspaceAst | undefined,
            workspaceRevision: r.json.workspaceRevision as number | undefined,
          };
        },
      },
    });
    store.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWs, workspaceRevision: initRev },
    });

    const sseBeforeSave = host.sseEvents.length;
    const saveRes = await store.saveCurrentAsCustomPreset({ labelZh: '夜景胶片模板' });
    expect(saveRes.ok).toBe(true);

    // Host SSE workspace_updated MUST carry exact bumped workspaceRevision!
    const saveSse = host.sseEvents
      .slice(sseBeforeSave)
      .filter((e) => e.event === 'workspace_updated');
    expect(saveSse.length).toBeGreaterThanOrEqual(1);
    const savedRev = saveSse[saveSse.length - 1]!.envelope.payload.workspaceRevision as number;
    expect(savedRev).toBe(initRev + 1);

    // Normal edit right after saving custom preset MUST NOT hit spurious 409!
    store.updateBlockParam('prompt_pos_1', 'text', 'post-save clean edit');
    await waitFor(() => putStatuses.length >= 1);
    expect(putStatuses).toEqual([200]);

    const afterHost = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((afterHost.json.workspace as ScratchWorkspaceAst).blocks.prompt_pos_1?.params.text).toBe(
      'post-save clean edit',
    );
    store.dispose();
  });

  it('reconciles genuine 409 conflict without losing local edit, binds baseRevision at edit time, blocks unversioned gate flips, and reads revision on awaitingUserApproval SSE', async () => {
    const host = mountHost({ defaultGateMode: 'auto_run' });
    const init = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWs = init.json.workspace as ScratchWorkspaceAst;
    const rev0 = init.json.workspaceRevision as number;

    const capturedPutBases: Array<number | undefined> = [];
    const capturedStatuses: number[] = [];
    const store = new StudioStore({
      initialWorkspace: initWs,
      transport: {
        async putWorkspace(workspace, options) {
          capturedPutBases.push(options?.baseRevision);
          const r = await host.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace,
              ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
            },
          });
          capturedStatuses.push(r.status);
          return {
            ok: r.status === 200 && r.json.ok === true,
            status: r.status,
            code: typeof r.json.code === 'string' ? r.json.code : undefined,
            workspace: r.json.workspace as ScratchWorkspaceAst | undefined,
            workspaceRevision: r.json.workspaceRevision as number | undefined,
          };
        },
      },
    });
    store.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWs, workspaceRevision: rev0 },
    });

    // User edits prompt at rev0 (debounce 180ms starts; baseRevision=rev0 MUST be bound at edit time!)
    store.updateBlockParam('prompt_pos_1', 'text', 'user edit surviving 409');

    // Before 180ms debounce fires, Host switches to review_first (rev0 + 1) AND delivers awaitingUserApproval SSE carrying rev0 + 1!
    const gateRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/gate-mode',
      body: { gateMode: 'review_first', reason: 'inpaint_refine' },
    });
    const revAfterGate = gateRes.json.workspaceRevision as number;
    expect(revAfterGate).toBe(rev0 + 1);

    // Deliver awaitingUserApproval SSE while debounce is still pending:
    // 1. SSE advances hostWorkspaceRevision to revAfterGate (NOT skipped before reading revision!)
    // 2. Pending debounce still sends its edit-time baseRevision=rev0 (NOT borrowing revAfterGate!)
    store.applyServerEnvelope({
      seq: 2,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: gateRes.json.workspace,
        workspaceRevision: revAfterGate,
        source: 'agent_approval_request',
        awaitingUserApproval: true,
      },
    });

    // Wait for first PUT (409 on baseRevision=rev0) + automatic single reconciliation replay (200 on baseRevision=revAfterGate)
    await waitFor(() => capturedStatuses.length >= 2);
    expect(capturedPutBases[0]).toBe(rev0);
    expect(capturedStatuses[0]).toBe(409);
    expect(capturedPutBases[1]).toBe(revAfterGate);
    expect(capturedStatuses[1]).toBe(200);

    // Final Host & Store state MUST preserve BOTH user's local prompt edit AND Host's review_first gate!
    const finalHost = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const finalAst = finalHost.json.workspace as ScratchWorkspaceAst;
    expect(finalAst.gateMode).toBe('review_first');
    expect(finalAst.blocks.prompt_pos_1?.params.text).toBe('user edit surviving 409');
    expect(store.getSnapshot().workspace.gateMode).toBe('review_first');
    expect(store.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
      'user edit surviving 409',
    );

    // Unversioned legacy PUT (omitting baseRevision) MUST NOT be allowed to flip review_first -> auto_run!
    const legacyPut = await host.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: { ...finalAst, gateMode: 'auto_run' } },
    });
    expect(legacyPut.status).toBe(200);
    expect((legacyPut.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');

    store.dispose();
  });
});

describe('W3R-08 [P1]: Single-action stage artwork/index switch and in-place same-ID workspace replacement invalidate slow mask uploads', () => {
  async function runSingleActionUploadRace(triggerAction: (store: StudioStore) => Promise<void> | void) {
    const uploadStarted = createDeferred<void>();
    const releaseUpload = createDeferred<{
      readonly ok: boolean;
      readonly relativePath: string;
      readonly viewUrl: string;
      readonly maskAreaKnown: boolean;
      readonly maskAreaRatio: number;
    }>();

    const baseWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      workspaceId: 'ws_same_id_race',
      gateMode: 'review_first',
    });

    const store = new StudioStore({
      initialWorkspace: baseWs,
      transport: {
        async uploadInputImage() {
          uploadStarted.resolve();
          return await releaseUpload.promise;
        },
        async useInstalledBasePack() {
          // Returns a replaced workspace keeping the EXACT SAME workspaceId!
          const replaced = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', {
            workspaceId: 'ws_same_id_race',
            gateMode: 'review_first',
          });
          return { ok: true, workspace: replaced, workspaceRevision: 5 };
        },
      },
    });

    store.openInpaintMaskModal({
      sourceImageUrl: '/comfy-scratch/api/media/view?filename=art_A.png',
      sourceFilename: 'art_A.png',
    });
    const sessionId = store.getSnapshot().inpaintModal.sessionId;
    const commitPromise = store.commitInpaintMaskPng({
      filename: 'art_A_mask.png',
      dataBase64: 'AAAA',
      clientMaskAreaRatio: 0.12,
      sessionId,
    });
    await uploadStarted.promise;

    // Perform ONLY the single isolated state change under test (modal remains open!)
    await triggerAction(store);

    releaseUpload.resolve({
      ok: true,
      relativePath: 'inpaint/art_A_mask.png',
      viewUrl: '/comfy-scratch/api/media/view?type=input&filename=inpaint/art_A_mask.png',
      maskAreaKnown: true,
      maskAreaRatio: 0.12,
    });

    const committed = await commitPromise;
    expect(committed).toBe(false);
    expect(
      Object.values(store.getSnapshot().workspace.blocks).some(
        (b) => b.kind === 'image_load_inpaint_mask',
      ),
    ).toBe(false);
    store.dispose();
  }

  it('discards slow upload when user ONLY switches stage job', async () => {
    await runSingleActionUploadRace((store) => {
      store.selectStageJob('job_other_artwork', 0);
    });
  });

  it('discards slow upload when user ONLY switches selected image index', async () => {
    await runSingleActionUploadRace((store) => {
      store.setSelectedImageIndex(2);
    });
  });

  it('discards slow upload when user ONLY switches selected gallery artwork on stage', async () => {
    await runSingleActionUploadRace((store) => {
      store.selectGalleryArtworkOnStage('gal_entry_other', 0);
    });
  });

  it('discards slow upload when user ONLY replaces base model pack in-place with the same workspaceId', async () => {
    await runSingleActionUploadRace(async (store) => {
      const ok = await store.applyBasePackToCanvas('illustrious_core' as never);
      expect(ok).toBe(true);
    });
  });
});

describe('W3R-14 [P2]: Real-PNG Host mask ratio boundary (0.249 vs 0.250) on POST /api/media/upload-input + /api/queue/submit', () => {
  async function encodeExactMaskPngBase64(width: number, height: number, paintedPixelCount: number): Promise<string> {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      const p = i * 4;
      rgba[p] = 120;
      rgba[p + 1] = 140;
      rgba[p + 2] = 160;
      // Non-destructive RGBA convention: A=0 marks painted inpaint mask, A=255 preserves pixel
      rgba[p + 3] = i < paintedPixelCount ? 0 : 255;
    }
    const pngBytes = await encodeNonInterlacedRgbaPng(rgba, width, height);
    return Buffer.from(pngBytes).toString('base64');
  }

  it('measures real uploaded PNG bytes on Host: allows 0.249 with speed warning and blocks 0.250 with E_KREA2_CFG_LARGE_MASK_DEADLOCK at queueDepth=0', async () => {
    const host = mountHost({ defaultGateMode: 'review_first' });

    const buildKreaHighCfgInpaintWs = (uploadJson: Record<string, unknown>): ScratchWorkspaceAst => {
      const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'review_first',
      });
      const mounted = mountInputImageIntoWorkspace(base, {
        target: 'inpaint',
        relativePath: String(uploadJson.relativePath ?? ''),
        frozenRelPath: typeof uploadJson.frozenRelPath === 'string' ? uploadJson.frozenRelPath : null,
        maskPath: String(uploadJson.relativePath ?? ''),
        // Deliberately lie on client side (0.05) to prove Host measures real PNG bytes on disk!
        maskAreaKnown: true,
        maskAreaRatio: 0.05,
        ...(typeof uploadJson.maskFingerprint === 'string'
          ? { maskFingerprint: uploadJson.maskFingerprint }
          : {}),
        ...(typeof uploadJson.maskFrozenPath === 'string'
          ? { maskFrozenPath: uploadJson.maskFrozenPath }
          : {}),
      });
      let ws = mounted.workspace;
      ws = updateBlockParam(ws, 'sampler_1', 'cfgExpertUnlocked', true);
      ws = updateBlockParam(ws, 'sampler_1', 'cfg', 4.5);
      return ws;
    };

    // 1. Real 100x10 PNG with 249 transparent pixels -> exact ratio 0.249 (< 0.250)
    const png249B64 = await encodeExactMaskPngBase64(100, 10, 249);
    const up249 = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/media/upload-input',
      body: { filename: 'real_mask_249.png', dataBase64: png249B64 },
    });
    expect(up249.status).toBe(200);
    expect(up249.json.maskAreaKnown).toBe(true);
    expect(up249.json.maskAreaRatio).toBeCloseTo(0.249, 4);

    const compile249 = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/compile',
      body: {
        workspace: buildKreaHighCfgInpaintWs(up249.json),
      },
    });
    expect(compile249.status).toBe(200);
    const compiled249 = compile249.json.compiled as {
      ok: boolean;
      diagnostics: Array<{ code: string; severity: string }>;
    };
    expect(compiled249.ok).toBe(true);
    expect(compiled249.diagnostics.some((d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK')).toBe(
      false,
    );
    expect(compiled249.diagnostics.some((d) => d.code === 'W_KREA2_CFG_SPEED_HALVED')).toBe(true);

    // 2. Real 100x10 PNG with 250 transparent pixels -> exact ratio 0.250 (>= 0.250 threshold!)
    const png250B64 = await encodeExactMaskPngBase64(100, 10, 250);
    const up250 = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/media/upload-input',
      body: { filename: 'real_mask_250.png', dataBase64: png250B64 },
    });
    expect(up250.status).toBe(200);
    expect(up250.json.maskAreaKnown).toBe(true);
    expect(up250.json.maskAreaRatio).toBeCloseTo(0.25, 4);

    const submit250 = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/queue/submit',
      body: {
        workspace: buildKreaHighCfgInpaintWs(up250.json),
        userApproved: true,
      },
    });
    expect(submit250.status).toBe(422);
    const diags250 = ((submit250.json.compiled as { diagnostics?: Array<{ code: string }> })
      ?.diagnostics ?? []) as Array<{ code: string }>;
    expect(diags250.some((d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK')).toBe(true);

    const queueRes = await host.request({ method: 'GET', url: '/comfy-scratch/api/queue' });
    expect(queueRes.json.queueDepth).toBe(0);
  });

  it('W3R-09: preserves unsynced positive prompt edit when immediately clicking stage refine even if stage artwork has an archived galleryEntryId', async () => {
    const host = mountHost({ defaultGateMode: 'auto_run' });
    const initial = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initialWs = initial.json.workspace as ScratchWorkspaceAst;
    const initialRev = initial.json.workspaceRevision as number;

    let restoreCalls = 0;
    const store = new StudioStore({
      initialWorkspace: initialWs,
      initialLearningMode: false,
      transport: {
        putWorkspace: async (ws, opts) => {
          const r = await host.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: { workspace: ws, ...(opts?.baseRevision !== undefined ? { baseRevision: opts.baseRevision } : {}) },
          });
          return r.json as never;
        },
        restoreGalleryEntry: async () => {
          restoreCalls += 1;
          return { ok: true, workspace: initialWs };
        },
        setWorkspaceGateMode: async (payload) => {
          const r = await host.request({
            method: 'POST',
            url: '/comfy-scratch/api/workspace/gate-mode',
            body: payload,
          });
          return r.json as never;
        },
      },
    });
    // Sync initial host revision
    store.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initialWs, workspaceRevision: initialRev },
    });

    const editedText = 'fresh_stage_prompt_edit_before_refine_with_gallery_id';
    store.updateBlockParam('prompt_pos_1', 'text', editedText);

    // Immediately click Stage refine while galleryEntryId is non-null & debounce PUT hasn't fired
    const entered = await store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=gal_1.png',
      filename: 'gal_1.png',
      galleryEntryId: 'gal_archived_1',
      seed: 12345,
    });
    expect(entered).toBe(true);
    expect(restoreCalls).toBe(0);
    expect(store.getSnapshot().workspace.gateMode).toBe('review_first');
    expect(store.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(editedText);

    const hostAfter = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostWsAfter = hostAfter.json.workspace as ScratchWorkspaceAst;
    expect(hostWsAfter.gateMode).toBe('review_first');
    expect(hostWsAfter.blocks.prompt_pos_1?.params.text).toBe(editedText);
  });
});
