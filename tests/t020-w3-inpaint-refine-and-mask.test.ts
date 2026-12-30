import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';
import { apply as applyHostPlugin } from '../src/host/index.js';
import {
  StudioStore,
  applyInpaintRefineIntentHints,
  getActiveChainIds,
  type StudioTransport,
} from '../src/client/index.js';
import {
  buildPresetWorkspaceAst,
  type BlockKind,
  type ScratchWorkspaceAst,
} from '../src/shared/index.js';
import { Rx9070XtSimulator } from '../src/simulator/index.js';

let root = '';
const activeCleanups: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 't020-w3-g2-'));
});

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => {});
  }
  if (root) {
    await rm(root, { recursive: true, force: true }).catch(() => {});
    root = '';
  }
});

function findChainBlock(ws: ScratchWorkspaceAst, kind: BlockKind) {
  const id = getActiveChainIds(ws).find((bid) => ws.blocks[bid]?.kind === kind);
  return id ? ws.blocks[id] : undefined;
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function openLiveHostWithTools(initialGateMode: 'auto_run' | 'review_first' = 'auto_run') {
  const effects: Array<() => unknown> = [];
  let route: WebRoute | undefined;
  const tools = new Map<string, ToolDefinition>();

  const ctx = {
    webServer: {
      register(r: WebRoute) {
        route = r;
        return () => {};
      },
    },
    connection: { requestRejection: () => undefined },
    tools: {
      register(def: ToolDefinition) {
        tools.set(def.name, def);
        return () => {
          tools.delete(def.name);
        };
      },
    },
    get: () => undefined,
    on: () => () => {},
    effect(fn: () => (() => unknown) | void) {
      const cleanup = fn();
      if (cleanup) effects.push(cleanup);
    },
  };

  const sim = new Rx9070XtSimulator({ stepIntervalMs: 30 });
  applyHostPlugin(
    ctx as unknown as Context,
    { simulatorMode: 'rx9070xt_twin', defaultGateMode: initialGateMode },
    { runtimeTempDir: path.join(root, 'rt'), simulator: sim },
  );

  const callHttp = async (method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) => {
    const raw = body !== undefined ? JSON.stringify(body) : '';
    const req = Object.assign(Readable.from(raw ? [raw] : []), {
      method,
      url,
      headers: {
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

  const dispose = async () => {
    for (const cleanup of [...effects].reverse()) {
      await cleanup();
    }
  };
  activeCleanups.push(() => dispose().catch(() => {}));

  return { callHttp, tools, dispose };
}

describe('W3-04 [P1]: Host-authoritative refine gate switch, stale PUT 409 rejection & SSE race guard', () => {
  it('atomically switches Host to review_first before opening refine modal, blocks concurrent Agent generate with queueDepth=0, and rejects stale auto_run PUT (409)', async () => {
    const host = openLiveHostWithTools('auto_run');
    const initial = await host.callHttp('GET', '/comfy-scratch/api/workspace');
    expect(initial.status).toBe(200);
    const initialWs = initial.json.workspace as ScratchWorkspaceAst;
    const initialRev = initial.json.workspaceRevision as number;
    expect(initialWs.gateMode).toBe('auto_run');

    const transport: StudioTransport = {
      fetchWorkspace: async () => {
        const r = await host.callHttp('GET', '/comfy-scratch/api/workspace');
        return r.json as { workspace?: ScratchWorkspaceAst; workspaceRevision?: number };
      },
      putWorkspace: async (workspace, options) => {
        const r = await host.callHttp('PUT', '/comfy-scratch/api/workspace', {
          workspace,
          ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
        });
        return { ...(r.json as Record<string, unknown>), status: r.status } as {
          ok?: boolean;
          status?: number;
          code?: string;
          workspaceRevision?: number;
        };
      },
      setWorkspaceGateMode: async (params) => {
        const r = await host.callHttp('POST', '/comfy-scratch/api/workspace/gate-mode', params);
        return r.json as {
          ok: boolean;
          workspace?: ScratchWorkspaceAst;
          workspaceRevision?: number;
          error?: string;
        };
      },
    };

    const store = new StudioStore({
      transport,
      initialWorkspace: initialWs,
      initialLearningMode: false,
    });

    // Stage image with NO gallery entry -> must still confirm review_first with Host atomically
    const entered = await store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: 'data:image/png;base64,AA',
      filename: 'stage_only.png',
      seed: 99,
    });
    expect(entered).toBe(true);
    expect(store.getSnapshot().workspace.gateMode).toBe('review_first');
    expect(store.getSnapshot().inpaintModal.open).toBe(true);

    // Concurrent Agent Tool `comfy_generate_submit` MUST see `review_first` and leave Host queue empty!
    const genTool = host.tools.get('comfy_generate_submit');
    expect(genTool).toBeTruthy();
    const toolRes = (await genTool!.execute(
      {},
      { signal: new AbortController().signal },
    )) as { accepted: boolean; status: string; gateMode: string };
    expect(toolRes.accepted).toBe(false);
    expect(toolRes.status).toBe('awaiting_user_approval');
    expect(toolRes.gateMode).toBe('review_first');

    const queueSnap = await host.callHttp('GET', '/comfy-scratch/api/queue');
    expect(queueSnap.status).toBe(200);
    expect(queueSnap.json.queueDepth).toBe(0);
    expect(queueSnap.json.idleQueueDepth).toBe(0);
    expect(queueSnap.json.jobs).toEqual([]);

    // Delayed stale PUT carrying old `auto_run` and old `baseRevision` MUST be rejected with 409!
    const stalePut = await host.callHttp('PUT', '/comfy-scratch/api/workspace', {
      workspace: initialWs,
      baseRevision: initialRev,
    });
    expect(stalePut.status).toBe(409);
    expect(stalePut.json.code).toBe('E_WORKSPACE_STALE_REVISION');

    // Host workspace remains `review_first` and queue remains 0
    const afterStale = await host.callHttp('GET', '/comfy-scratch/api/workspace');
    expect((afterStale.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');
    const queueAfterStale = await host.callHttp('GET', '/comfy-scratch/api/queue');
    expect(queueAfterStale.json.queueDepth).toBe(0);

    // Stale SSE `workspace_updated` with older revision must NOT revert client to `auto_run`
    store.applyServerEnvelope({
      seq: 10,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: initialWs,
        workspaceRevision: initialRev,
      },
    });
    expect(store.getSnapshot().workspace.gateMode).toBe('review_first');
  });

  it('refuses to open refine modal or report gate switched when Host gate confirmation fails', async () => {
    const ws = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', { gateMode: 'auto_run' });
    const store = new StudioStore({
      initialWorkspace: ws,
      transport: {
        setWorkspaceGateMode: async () => ({ ok: false, error: 'Host unreachable' }),
      },
    });
    const ok = await store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: 'data:image/png;base64,AA',
      filename: 'stage.png',
    });
    expect(ok).toBe(false);
    expect(store.getSnapshot().inpaintModal.open).toBe(false);
    expect(store.getSnapshot().workspace.gateMode).toBe('auto_run');
  });

  it('syncs workspaceRevision on preset switch without triggering spurious 409 and emits emoji-free undo toast', async () => {
    const host = openLiveHostWithTools('review_first');
    const init = await host.callHttp('GET', '/comfy-scratch/api/workspace');
    const putStatuses: number[] = [];
    const store = new StudioStore({
      initialWorkspace: init.json.workspace as ScratchWorkspaceAst,
      transport: {
        applyPreset: async (presetId, tier) => {
          const r = await host.callHttp('POST', '/comfy-scratch/api/workspace/preset', { presetId, tier });
          return r.json as { ok?: boolean; workspaceRevision?: number };
        },
        putWorkspace: async (workspace, options) => {
          const r = await host.callHttp('PUT', '/comfy-scratch/api/workspace', {
            workspace,
            ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
          });
          putStatuses.push(r.status);
          return { ...(r.json as Record<string, unknown>), status: r.status } as {
            ok?: boolean;
            status?: number;
            workspaceRevision?: number;
          };
        },
      },
    });
    store.setGateMode('auto_run');
    store.applyQuickPreset('break_dimension_cinema_lighting');
    await new Promise((r) => setTimeout(r, 20));
    expect(store.getSnapshot().undoToast?.messageZh).toBeTruthy();
    expect(store.getSnapshot().undoToast?.messageZh).not.toMatch(/\p{Extended_Pictographic}/u);
    store.setGateMode('review_first');
    await new Promise((r) => setTimeout(r, 240));
    expect(putStatuses).toEqual([200]);
  });
});

describe('W3-05 [P1]: Async inpaint upload cancellation when modal closes, reopens, or artwork switches', () => {
  it('discards stale upload when modal is closed mid-flight', async () => {
    const uploadGate = deferred<{
      ok: boolean;
      relativePath: string;
      maskAreaKnown: boolean;
      maskAreaRatio: number;
    }>();
    const store = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'),
      transport: {
        uploadInputImage: () => uploadGate.promise,
      },
    });

    await store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: 'data:image/png;base64,AA',
      filename: 'art_a.png',
    });
    const sessionId = store.getSnapshot().inpaintModal.sessionId;
    const commitPromise = store.commitInpaintMaskPng({
      filename: 'art_a_mask.png',
      dataBase64: 'AAAA',
      clientMaskAreaRatio: 0.12,
      refineIntent: 'hands',
      sessionId,
    });

    // User closes the modal while upload is still pending
    store.closeInpaintMaskModal();
    uploadGate.resolve({
      ok: true,
      relativePath: 'comfy_scratch_uploads/art_a_mask.png',
      maskAreaKnown: true,
      maskAreaRatio: 0.12,
    });

    expect(await commitPromise).toBe(false);
    expect(findChainBlock(store.getSnapshot().workspace, 'image_load_inpaint_mask')).toBeUndefined();
  });

  it('discards old upload when user switches preset/artwork or reopens modal for another image mid-flight', async () => {
    const uploadA = deferred<{
      ok: boolean;
      relativePath: string;
      maskAreaKnown: boolean;
      maskAreaRatio: number;
    }>();
    const store = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'),
      transport: {
        uploadInputImage: () => uploadA.promise,
      },
    });

    await store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: 'data:image/png;base64,AA',
      filename: 'art_a.png',
    });
    const sessionA = store.getSnapshot().inpaintModal.sessionId;
    const commitA = store.commitInpaintMaskPng({
      filename: 'art_a_mask.png',
      dataBase64: 'AAAA',
      clientMaskAreaRatio: 0.1,
      refineIntent: 'hands',
      sessionId: sessionA,
    });

    // Mid-flight: switch workspace to Krea 2 preset AND reopen modal for Artwork B
    store.applyQuickPreset('break_dimension_cinema_lighting');
    await store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: 'data:image/png;base64,BB',
      filename: 'art_b.png',
    });
    const sessionB = store.getSnapshot().inpaintModal.sessionId;
    expect(sessionB).not.toBe(sessionA);

    // Now stale upload A resolves -> MUST be dropped without clobbering Artwork B's workspace or modal!
    uploadA.resolve({
      ok: true,
      relativePath: 'comfy_scratch_uploads/art_a_mask.png',
      maskAreaKnown: true,
      maskAreaRatio: 0.1,
    });

    expect(await commitA).toBe(false);
    expect(store.getSnapshot().inpaintModal.open).toBe(true);
    expect(store.getSnapshot().inpaintModal.sessionId).toBe(sessionB);
    expect(store.getSnapshot().inpaintModal.sourceFilename).toBe('art_b.png');
    expect(findChainBlock(store.getSnapshot().workspace, 'image_load_inpaint_mask')).toBeUndefined();
  });
});

describe('W3-06 [P1]: Fail-closed Krea 2 mask area guardrail with exact diagnostic code & 25% boundary', () => {
  async function runMaskScenario(params: {
    readonly clientRatio: number;
    readonly hostMaskAreaKnown: boolean;
    readonly hostMaskAreaRatio?: number;
  }) {
    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const store = new StudioStore({
      initialWorkspace: ws,
      transport: {
        uploadInputImage: async () => ({
          ok: true,
          relativePath: 'comfy_scratch_uploads/mask.png',
          maskAreaKnown: params.hostMaskAreaKnown,
          ...(params.hostMaskAreaRatio !== undefined
            ? { maskAreaRatio: params.hostMaskAreaRatio }
            : {}),
        }),
      },
    });
    const samplerId = getActiveChainIds(ws).find((id) => ws.blocks[id]?.kind === 'sampler_single_pass')!;
    store.updateBlockParam(samplerId, 'cfgExpertUnlocked', true);
    store.updateBlockParam(samplerId, 'cfg', 2.0);
    await store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: 'data:image/png;base64,AA',
      filename: 'krea.png',
    });
    expect(
      await store.commitInpaintMaskPng({
        filename: 'krea_mask.png',
        dataBase64: 'AAAA',
        clientMaskAreaRatio: params.clientRatio,
        refineIntent: 'free',
      }),
    ).toBe(true);
    return store.getSnapshot();
  }

  it('keeps maskAreaKnown=false when Host omits measurement and blocks with exact E_KREA2_CFG_LARGE_MASK_DEADLOCK', async () => {
    const snap = await runMaskScenario({
      clientRatio: 0.08,
      hostMaskAreaKnown: false,
    });
    const inpaintBlock = findChainBlock(snap.workspace, 'image_load_inpaint_mask')!;
    expect(inpaintBlock.params.maskAreaKnown).toBe(false);
    expect(snap.compiled.ok).toBe(false);
    expect(
      snap.compiled.diagnostics.some(
        (d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK' && d.severity === 'BLOCK',
      ),
    ).toBe(true);
  });

  it('enforces exact 25% boundary (0.249 allowed with speed warning; 0.250 blocked with E_KREA2_CFG_LARGE_MASK_DEADLOCK) and trusts Host on client/Host mismatch', async () => {
    const under = await runMaskScenario({
      clientRatio: 0.249,
      hostMaskAreaKnown: true,
      hostMaskAreaRatio: 0.249,
    });
    expect(
      under.compiled.diagnostics.some((d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK'),
    ).toBe(false);
    expect(under.compiled.diagnostics.some((d) => d.code === 'W_KREA2_CFG_SPEED_HALVED')).toBe(true);

    const exactBoundary = await runMaskScenario({
      clientRatio: 0.25,
      hostMaskAreaKnown: true,
      hostMaskAreaRatio: 0.25,
    });
    expect(exactBoundary.compiled.ok).toBe(false);
    expect(
      exactBoundary.compiled.diagnostics.some(
        (d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    // Mismatch A: small client estimate (0.10) vs large Host measurement (0.30) -> Host wins -> BLOCK
    const mismatchHostLarge = await runMaskScenario({
      clientRatio: 0.1,
      hostMaskAreaKnown: true,
      hostMaskAreaRatio: 0.3,
    });
    expect(findChainBlock(mismatchHostLarge.workspace, 'image_load_inpaint_mask')?.params.maskAreaRatio).toBe(0.3);
    expect(
      mismatchHostLarge.compiled.diagnostics.some(
        (d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    // Mismatch B: large client estimate (0.40) vs small Host measurement (0.15) -> Host wins -> allowed
    const mismatchHostSmall = await runMaskScenario({
      clientRatio: 0.4,
      hostMaskAreaKnown: true,
      hostMaskAreaRatio: 0.15,
    });
    expect(findChainBlock(mismatchHostSmall.workspace, 'image_load_inpaint_mask')?.params.maskAreaRatio).toBe(0.15);
    expect(
      mismatchHostSmall.compiled.diagnostics.some((d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK'),
    ).toBe(false);
  });
});

describe('W3-12 & W3-13 [P2]: Honest seed reporting & unified Danbooru tag deduplication', () => {
  it('W3-12: reports current recipe/seed honestly when source recipe was not restored', async () => {
    const store = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'),
      transport: {},
    });
    await store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: 'data:image/png;base64,AA',
      filename: 'stage.png',
      seed: 777,
    });
    const snap = store.getSnapshot();
    expect(snap.inpaintModal.refineContext?.recipeRestored).toBe(false);
    expect(snap.inpaintModal.refineContext?.seed).toBeNull();
    expect(snap.statusMessageZh).toContain('沿用当前画布配方与种子');
    expect(snap.statusMessageZh).not.toContain('Seed #777 已锁定');
  });

  it('W3-13: deduplicates weighted underscore, signed-weight, and Chinese-alias Danbooru tags without altering original weights', () => {
    let ws = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
    const posId = getActiveChainIds(ws).find((id) => ws.blocks[id]?.kind === 'prompt_positive')!;
    const negId = getActiveChainIds(ws).find((id) => ws.blocks[id]?.kind === 'prompt_negative')!;
    ws = {
      ...ws,
      blocks: {
        ...ws.blocks,
        [posId]: {
          ...ws.blocks[posId]!,
          params: { ...ws.blocks[posId]!.params, tags: ['masterpiece', '(five_fingers:+1.15)'] },
        },
        [negId]: {
          ...ws.blocks[negId]!,
          params: {
            ...ws.blocks[negId]!.params,
            tags: ['(bad_hands:1.2)', '(extra_digits:1.1)', '(眼睛崩坏:1.25)'],
          },
        },
      },
    };

    const handHinted = applyInpaintRefineIntentHints(ws, 'hands');
    const posTags = findChainBlock(handHinted, 'prompt_positive')!.params.tags as string[];
    const negTags = findChainBlock(handHinted, 'prompt_negative')!.params.tags as string[];
    expect(posTags).toContain('(five_fingers:+1.15)');
    expect(posTags).not.toContain('five fingers');
    expect(posTags).toContain('natural hands');
    expect(negTags).toContain('(bad_hands:1.2)');
    expect(negTags).not.toContain('bad hands');
    expect(negTags).toContain('(extra_digits:1.1)');
    expect(negTags).not.toContain('extra digits');

    const faceHinted = applyInpaintRefineIntentHints(ws, 'face');
    const faceNegTags = findChainBlock(faceHinted, 'prompt_negative')!.params.tags as string[];
    expect(faceNegTags).toContain('(bad eyes:1.25)');
    expect(faceNegTags).not.toContain('bad eyes');
    expect(faceNegTags).toContain('poorly drawn face');
  });
});
