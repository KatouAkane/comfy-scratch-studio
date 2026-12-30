import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';
import { StudioStore } from '../src/client/index.js';
import {
  apply as applyHostPlugin,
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
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'w3r02-gate-'));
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

interface CapturedSseEvent {
  readonly event: string;
  readonly envelope: {
    readonly seq: number;
    readonly type: string;
    readonly payload: Record<string, unknown>;
  };
}

function mountHostWithToolsAndSse(
  config: HostPluginRawConfig = {},
  deps: Partial<HostRuntimeDeps> = {},
) {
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

  const sim = deps.simulator ?? new Rx9070XtSimulator({ stepIntervalMs: 30 });
  const sharedDir = path.join(tempRoot, 'shared');
  const rtDir = deps.runtimeTempDir ?? path.join(tempRoot, 'rt');

  applyHostPlugin(
    ctx as unknown as Context,
    {
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: sharedDir,
      defaultGateMode: 'auto_run',
      ...config,
    },
    {
      runtimeTempDir: rtDir,
      simulator: sim,
      ...deps,
    },
  );

  // Connect a real SSE listener to `/comfy-scratch/api/events`
  const sseEvents: CapturedSseEvent[] = [];
  let sseBuffer = '';
  const sseRes = {
    statusCode: 200,
    writableEnded: false,
    setHeader() {},
    writeHead(status: number) {
      this.statusCode = status;
    },
    write(chunk: string | Buffer) {
      sseBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const frames = sseBuffer.split('\n\n');
      sseBuffer = frames.pop() ?? '';
      for (const frame of frames) {
        let ev = '';
        let dataLine = '';
        for (const line of frame.split('\n')) {
          if (line.startsWith('event: ')) ev = line.slice(7).trim();
          if (line.startsWith('data: ')) dataLine = line.slice(6).trim();
        }
        if (ev && dataLine) {
          try {
            sseEvents.push({
              event: ev,
              envelope: JSON.parse(dataLine) as CapturedSseEvent['envelope'],
            });
          } catch {
            // ignore non-json comment
          }
        }
      }
      return true;
    },
    end() {
      this.writableEnded = true;
    },
  };
  const sseReq = Object.assign(Readable.from([]), {
    method: 'GET',
    url: '/comfy-scratch/api/events',
    headers: { host: '127.0.0.1:4690' },
    socket: { encrypted: false },
  });
  void route!.handler(sseReq as unknown as IncomingMessage, sseRes as unknown as ServerResponse);

  const request = async (params: {
    readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    readonly url: string;
    readonly body?: unknown;
  }): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> => {
    const rawBody = params.body !== undefined ? JSON.stringify(params.body) : '';
    const req = Object.assign(Readable.from(rawBody ? [rawBody] : []), {
      method: params.method,
      url: params.url,
      headers: {
        host: '127.0.0.1:4690',
        'sec-fetch-site': 'same-origin',
        ...(rawBody ? { 'content-type': 'application/json' } : {}),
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

  const invokeTool = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Tool ${name} not registered`);
    return (await tool.execute(args, {
      signal: new AbortController().signal,
    } as never)) as Record<string, unknown>;
  };

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    sseRes.writableEnded = true;
    for (const cleanup of [...effects].reverse()) {
      await Promise.resolve(cleanup()).catch(() => {});
    }
  };
  cleanups.push(() => dispose());

  return { request, invokeTool, sseEvents, dispose };
}

describe('W3R-02 [P0]: Unified Host gate, workspace commit & revision protocol under compile-barrier races', () => {
  it('blocks stale built-in preset that read auto_run before review_first confirmed, keeps AST/SSE/revision consistent, and holds Agent generate at queueDepth=0', async () => {
    const presetEnteredCompile = createDeferred<void>();
    const releasePresetCompile = createDeferred<void>();

    const host = mountHostWithToolsAndSse(
      { defaultGateMode: 'auto_run' },
      {
        beforeWorkspaceCompileHook: async ({ route }) => {
          if (route === 'preset_builtin') {
            presetEnteredCompile.resolve();
            await releasePresetCompile.promise;
          }
        },
      },
    );

    const initWs = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((initWs.json.workspace as ScratchWorkspaceAst).gateMode).toBe('auto_run');
    const rev0 = initWs.json.workspaceRevision as number;

    // 1. Start built-in preset switch while Host is auto_run; pause right inside compile barrier!
    const stalePresetPromise = host.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/preset',
      body: { presetId: 'delicate_brush_anime_wallpaper', baseRevision: rev0 },
    });
    await presetEnteredCompile.promise;

    // 2. While built-in preset is paused in compile, switch Host gate to review_first and confirm!
    const sseBeforeGate = host.sseEvents.length;
    const gateRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/gate-mode',
      body: { gateMode: 'review_first', reason: 'inpaint_refine' },
    });
    expect(gateRes.status).toBe(200);
    expect(gateRes.json.ok).toBe(true);
    expect(gateRes.json.gateMode).toBe('review_first');
    const confirmedRev = gateRes.json.workspaceRevision as number;
    expect(confirmedRev).toBeGreaterThan(rev0);
    expect((gateRes.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');

    const gateSseEvents = host.sseEvents
      .slice(sseBeforeGate)
      .filter((e) => e.event === 'workspace_updated');
    expect(gateSseEvents).toHaveLength(1);
    expect(gateSseEvents[0]!.envelope.payload.workspaceRevision).toBe(confirmedRev);
    expect((gateSseEvents[0]!.envelope.payload.workspace as ScratchWorkspaceAst).gateMode).toBe(
      'review_first',
    );
    expect((gateSseEvents[0]!.envelope.payload.workspace as ScratchWorkspaceAst).workspaceId).toBe(
      (gateRes.json.workspace as ScratchWorkspaceAst).workspaceId,
    );

    // 3. Now release the stale built-in preset from compile barrier!
    const sseBeforeRelease = host.sseEvents.length;
    releasePresetCompile.resolve();
    const stalePresetRes = await stalePresetPromise;

    expect(stalePresetRes.status).toBe(409);
    expect(stalePresetRes.json.code).toBe('E_WORKSPACE_STALE_REVISION');
    expect(stalePresetRes.json.workspaceRevision).toBe(confirmedRev);
    expect(stalePresetRes.json.gateMode).toBe('review_first');
    expect((stalePresetRes.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');

    // Rejected preset MUST NOT emit any stale workspace_updated SSE event!
    const postReleaseWorkspaceSse = host.sseEvents
      .slice(sseBeforeRelease)
      .filter((e) => e.event === 'workspace_updated');
    expect(postReleaseWorkspaceSse).toHaveLength(0);

    // 4. Verify Host workspace stays review_first & concurrent Agent generate returns awaiting_user_approval with queueDepth === 0!
    const afterWs = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((afterWs.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');
    expect(afterWs.json.workspaceRevision).toBe(confirmedRev);

    const agentGen = await host.invokeTool('comfy_generate_submit', {});
    expect(agentGen.accepted).toBe(false);
    expect(agentGen.status).toBe('awaiting_user_approval');
    expect(agentGen.gateMode).toBe('review_first');

    const queueRes = await host.request({ method: 'GET', url: '/comfy-scratch/api/queue' });
    expect(queueRes.json.queueDepth).toBe(0);
    expect(queueRes.json.idleQueueDepth).toBe(0);
  });

  it('blocks stale custom preset that read auto_run before review_first confirmed and holds Agent generate at queueDepth=0', async () => {
    const customEnteredCompile = createDeferred<void>();
    const releaseCustomCompile = createDeferred<void>();

    const host = mountHostWithToolsAndSse(
      { defaultGateMode: 'auto_run' },
      {
        beforeWorkspaceCompileHook: async ({ route }) => {
          if (route === 'preset_custom') {
            customEnteredCompile.resolve();
            await releaseCustomCompile.promise;
          }
        },
      },
    );

    // Save a genuine custom preset first
    const customAst = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', { gateMode: 'auto_run' });
    const saveRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/presets/save',
      body: {
        labelZh: '测试自定义二次元模板',
        workspace: customAst,
      },
    });
    expect(saveRes.status).toBe(200);
    const customPresetId = (saveRes.json.preset as { presetId: string }).presetId;

    const beforeRaceWs = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((beforeRaceWs.json.workspace as ScratchWorkspaceAst).gateMode).toBe('auto_run');

    // 1. Trigger custom preset apply while Host is auto_run; pause inside compile barrier!
    const staleCustomPromise = host.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/preset',
      body: { presetId: customPresetId },
    });
    await customEnteredCompile.promise;

    // 2. Confirm review_first gate while custom preset is paused
    const gateRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/gate-mode',
      body: { gateMode: 'review_first', reason: 'inpaint_refine' },
    });
    expect(gateRes.status).toBe(200);
    const confirmedRev = gateRes.json.workspaceRevision as number;
    expect((gateRes.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');

    // 3. Release stale custom preset -> MUST reject 409 and NOT restore auto_run!
    releaseCustomCompile.resolve();
    const staleCustomRes = await staleCustomPromise;
    expect(staleCustomRes.status).toBe(409);
    expect(staleCustomRes.json.code).toBe('E_WORKSPACE_STALE_REVISION');
    expect(staleCustomRes.json.gateMode).toBe('review_first');
    expect(staleCustomRes.json.workspaceRevision).toBe(confirmedRev);

    const afterWs = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((afterWs.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');
    expect(afterWs.json.workspaceRevision).toBe(confirmedRev);

    const agentGen = await host.invokeTool('comfy_generate_submit', {});
    expect(agentGen.accepted).toBe(false);
    expect(agentGen.status).toBe('awaiting_user_approval');
    expect(agentGen.gateMode).toBe('review_first');

    const queueRes = await host.request({ method: 'GET', url: '/comfy-scratch/api/queue' });
    expect(queueRes.json.queueDepth).toBe(0);
  });

  it('preserves unsynced pre-refine local edits when entering refine from auto_run and refuses inconsistent gate responses', async () => {
    const host = mountHostWithToolsAndSse({ defaultGateMode: 'auto_run' });
    const initWs = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initialAst = initWs.json.workspace as ScratchWorkspaceAst;
    const initialRev = initWs.json.workspaceRevision as number;

    let gateModeCalls = 0;
    const store = new StudioStore({
      initialWorkspace: initialAst,
      transport: {
        async putWorkspace(workspace, options) {
          const r = await host.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace,
              ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
            },
          });
          return {
            ok: r.status === 200 && r.json.ok === true,
            status: r.status,
            code: typeof r.json.code === 'string' ? r.json.code : undefined,
            workspace: r.json.workspace as ScratchWorkspaceAst | undefined,
            workspaceRevision: r.json.workspaceRevision as number | undefined,
          };
        },
        async setWorkspaceGateMode(params) {
          gateModeCalls += 1;
          const r = await host.request({
            method: 'POST',
            url: '/comfy-scratch/api/workspace/gate-mode',
            body: params,
          });
          return {
            ok: r.status === 200 && r.json.ok === true,
            workspace: r.json.workspace as ScratchWorkspaceAst | undefined,
            workspaceRevision: r.json.workspaceRevision as number | undefined,
            gateMode: r.json.gateMode as 'review_first' | 'auto_run' | undefined,
            workspaceConflict: r.json.workspaceConflict === true,
            error: typeof r.json.error === 'string' ? r.json.error : undefined,
          };
        },
      },
    });
    // Hydrate hostWorkspaceRevision via snapshot event just like live SSE
    store.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: initialAst,
        workspaceRevision: initialRev,
      },
    });

    // 1. User edits positive prompt in auto_run and IMMEDIATELY enters refine BEFORE 180ms debounce PUT fires!
    const uniqueEdit = 'golden hour cathedral stained glass unsynced prompt edit';
    store.updateBlockParam('prompt_pos_1', 'text', uniqueEdit);
    const entered = await store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=stage-1.png',
      filename: 'stage-1.png',
    });
    expect(entered).toBe(true);
    expect(gateModeCalls).toBe(1);

    // Both client AND Host preserve the unsynced edit AND hold review_first!
    expect(store.getSnapshot().inpaintModal.open).toBe(true);
    expect(store.getSnapshot().workspace.gateMode).toBe('review_first');
    expect(store.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(uniqueEdit);

    const hostWsAfter = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((hostWsAfter.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');
    expect(
      (hostWsAfter.json.workspace as ScratchWorkspaceAst).blocks.prompt_pos_1?.params.text,
    ).toBe(uniqueEdit);

    // 2. Even when local state ALREADY shows review_first, entering refine STILL asks Host to confirm!
    store.closeInpaintMaskModal();
    const enteredAgain = await store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=stage-2.png',
      filename: 'stage-2.png',
    });
    expect(enteredAgain).toBe(true);
    expect(gateModeCalls).toBe(2);

    // 3. Fail-closed: if Host returns ok:true with auto_run workspace (inconsistent), Store MUST refuse to open refine modal!
    const storeBadGate = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'auto_run',
      }),
      transport: {
        async setWorkspaceGateMode() {
          return {
            ok: true,
            workspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
              gateMode: 'auto_run',
            }),
            workspaceRevision: 9,
            gateMode: 'auto_run',
          };
        },
      },
    });
    const badEntered = await storeBadGate.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=stage-bad.png',
      filename: 'stage-bad.png',
    });
    expect(badEntered).toBe(false);
    expect(storeBadGate.getSnapshot().inpaintModal.open).toBe(false);
    expect(storeBadGate.getSnapshot().workspace.gateMode).toBe('auto_run');

    store.dispose();
    storeBadGate.dispose();
  });

  it('never pairs stale committedRevision with a newer post-await activeWorkspace in gate-mode responses or SSE', async () => {
    const gateEnteredCompile = createDeferred<void>();
    const releaseGateCompile = createDeferred<void>();
    const host = mountHostWithToolsAndSse(
      { defaultGateMode: 'auto_run' },
      {
        beforeWorkspaceCompileHook: async ({ route }) => {
          if (route === 'gate_mode') {
            gateEnteredCompile.resolve();
            await releaseGateCompile.promise;
          }
        },
      },
    );

    const gatePromise = host.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/gate-mode',
      body: { gateMode: 'review_first', reason: 'inpaint_refine' },
    });
    await gateEnteredCompile.promise;

    // While gate_mode is compiling, a newer valid PUT updates prompt at the bumped revision (keeping review_first)
    const midWs = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const revDuringGate = midWs.json.workspaceRevision as number;
    const midAst = midWs.json.workspace as ScratchWorkspaceAst;
    expect(midAst.gateMode).toBe('review_first');
    const newerAst: ScratchWorkspaceAst = {
      ...midAst,
      blocks: {
        ...midAst.blocks,
        prompt_pos_1: {
          ...midAst.blocks.prompt_pos_1!,
          params: {
            ...midAst.blocks.prompt_pos_1!.params,
            text: 'newer prompt written during gate compile',
          },
        },
      },
      updatedAt: new Date(Date.now() + 50).toISOString(),
    };
    const putRes = await host.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: newerAst, baseRevision: revDuringGate },
    });
    expect(putRes.status).toBe(200);
    const revAfterPut = putRes.json.workspaceRevision as number;
    expect(revAfterPut).toBe(revDuringGate + 1);

    const sseCountBeforeRelease = host.sseEvents.length;
    releaseGateCompile.resolve();
    const gateRes = await gatePromise;
    expect(gateRes.status).toBe(200);
    expect(gateRes.json.workspaceRevision).toBe(revDuringGate);
    // Must return revDuringGate's AST (NOT newerAst from revAfterPut!), and must NOT emit an out-of-order older SSE!
    expect((gateRes.json.workspace as ScratchWorkspaceAst).blocks.prompt_pos_1?.params.text).not.toBe(
      'newer prompt written during gate compile',
    );
    const outOfOrderSse = host.sseEvents
      .slice(sseCountBeforeRelease)
      .filter((e) => e.event === 'workspace_updated');
    expect(outOfOrderSse).toHaveLength(0);
  });

  it('W3R-02 [P0]: rejects stale-baseline, unversioned, and in-flight auto_run downgrade after review_first confirmed with zero revoking SSE, holding Agent generate at awaiting_user_approval & queue depths 0', async () => {
    const autoEnteredCompile = createDeferred<void>();
    const releaseAutoCompile = createDeferred<void>();
    let holdNextAutoCompile = false;

    const host = mountHostWithToolsAndSse(
      { defaultGateMode: 'auto_run' },
      {
        beforeWorkspaceCompileHook: async ({ route, workspace }) => {
          if (route === 'gate_mode' && workspace.gateMode === 'auto_run' && holdNextAutoCompile) {
            holdNextAutoCompile = false;
            autoEnteredCompile.resolve();
            await releaseAutoCompile.promise;
          }
        },
      },
    );

    const initWs = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const rev0 = initWs.json.workspaceRevision as number;
    const initAst = initWs.json.workspace as ScratchWorkspaceAst;
    expect(initAst.gateMode).toBe('auto_run');

    // 1. Start an in-flight auto_run gate-mode request at rev0 and hold it inside compile barrier
    holdNextAutoCompile = true;
    const inflightAutoPromise = host.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/gate-mode',
      body: { gateMode: 'auto_run', baseRevision: rev0, workspace: initAst },
    });
    await autoEnteredCompile.promise;

    // 2. Confirm review_first on Host!
    const confirmReviewRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/gate-mode',
      body: { gateMode: 'review_first', reason: 'inpaint_refine' },
    });
    expect(confirmReviewRes.status).toBe(200);
    expect(confirmReviewRes.json.gateMode).toBe('review_first');
    const confirmedRev = confirmReviewRes.json.workspaceRevision as number;
    expect(confirmedRev).toBeGreaterThan(rev0);

    const sseAfterReview = host.sseEvents.length;

    // 3a. Release the in-flight auto_run request -> MUST reject 409 without modifying gate or emitting revoking SSE!
    releaseAutoCompile.resolve();
    const inflightAutoRes = await inflightAutoPromise;
    expect(inflightAutoRes.status).toBe(409);
    expect(inflightAutoRes.json.code).toBe('E_WORKSPACE_STALE_REVISION');
    expect(inflightAutoRes.json.gateMode).toBe('review_first');
    expect(inflightAutoRes.json.workspaceRevision).toBe(confirmedRev);

    // 3b. Late arriving auto_run with stale baseline rev0 -> MUST reject 409 before mutating gateMode/epoch/canvas!
    const staleAutoRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/gate-mode',
      body: { gateMode: 'auto_run', baseRevision: rev0, workspace: initAst },
    });
    expect(staleAutoRes.status).toBe(409);
    expect(staleAutoRes.json.code).toBe('E_WORKSPACE_STALE_REVISION');
    expect(staleAutoRes.json.gateMode).toBe('review_first');
    expect(staleAutoRes.json.workspaceRevision).toBe(confirmedRev);
    expect((staleAutoRes.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');

    // 3c. Unversioned auto_run downgrade while review_first is active -> MUST also reject 409!
    const unversionedAutoRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/gate-mode',
      body: { gateMode: 'auto_run' },
    });
    expect(unversionedAutoRes.status).toBe(409);
    expect(unversionedAutoRes.json.code).toBe('E_WORKSPACE_STALE_REVISION');
    expect(unversionedAutoRes.json.gateMode).toBe('review_first');

    // Assert ZERO SSE events revoking review_first!
    const postReviewSse = host.sseEvents
      .slice(sseAfterReview)
      .filter((e) => e.event === 'workspace_updated');
    expect(postReviewSse).toHaveLength(0);

    // Assert Host authoritative workspace remains review_first at confirmedRev
    const wsNow = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((wsNow.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');
    expect(wsNow.json.workspaceRevision).toBe(confirmedRev);

    // 4. Invoke real Agent generate tool -> MUST return awaiting_user_approval with normal & idle queue depths = 0!
    const agentGen = await host.invokeTool('comfy_generate_submit', {});
    expect(agentGen.accepted).toBe(false);
    expect(agentGen.status).toBe('awaiting_user_approval');
    expect(agentGen.gateMode).toBe('review_first');

    const queueRes = await host.request({ method: 'GET', url: '/comfy-scratch/api/queue' });
    expect(queueRes.json.queueDepth).toBe(0);
    expect(queueRes.json.idleQueueDepth).toBe(0);
  });
});
