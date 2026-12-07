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

  it('W3R-03: replays concrete diff across 2 clients editing different blocks, preserves recoverable conflictDraft on same-field & double 409, and guards async preset save before commit', async () => {
    // Part 1: Two clients edit DIFFERENT blocks/fields -> 409 replays concrete local diff preserving BOTH sides!
    const host = mountHost({ defaultGateMode: 'review_first' });
    const init = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWs = init.json.workspace as ScratchWorkspaceAst;
    const rev0 = init.json.workspaceRevision as number;

    const putStatuses: number[] = [];
    const storeA = new StudioStore({
      initialWorkspace: initWs,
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
    storeA.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWs, workspaceRevision: rev0 },
    });

    // Client A edits positive prompt at rev0
    storeA.updateBlockParam('prompt_pos_1', 'text', 'clientA_distinct_prompt');

    // Before debounce fires, Client B edits DIFFERENT blocks (latent_1.width + sampler_1.seed) on Host!
    let clientBWs = updateBlockParam(initWs, 'latent_1', 'width', 768);
    clientBWs = updateBlockParam(clientBWs, 'sampler_1', 'seed', 987654);
    const clientBPut = await host.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: clientBWs, baseRevision: rev0 },
    });
    expect(clientBPut.status).toBe(200);
    const rev1 = clientBPut.json.workspaceRevision as number;
    expect(rev1).toBe(rev0 + 1);

    // Wait for Client A 409 -> replay 200
    await waitFor(() => putStatuses.length >= 2);
    expect(putStatuses.slice(0, 2)).toEqual([409, 200]);

    const afterMerge = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const mergedAst = afterMerge.json.workspace as ScratchWorkspaceAst;
    expect(mergedAst.blocks.prompt_pos_1?.params.text).toBe('clientA_distinct_prompt');
    expect(mergedAst.blocks.latent_1?.params.width).toBe(768);
    expect(mergedAst.blocks.sampler_1?.params.seed).toBe(987654);
    expect(storeA.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
      'clientA_distinct_prompt',
    );
    expect(storeA.getSnapshot().workspace.blocks.latent_1?.params.width).toBe(768);
    expect(storeA.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(987654);
    expect(storeA.getSnapshot().conflictDraft).toBeNull();

    // Part 2: Same-field conflict -> adopts Host winner WITHOUT silent clobber AND preserves recoverable conflictDraft!
    const rev2 = afterMerge.json.workspaceRevision as number;
    storeA.updateBlockParam('prompt_pos_1', 'text', 'clientA_same_field_draft');
    const clientBSame = updateBlockParam(mergedAst, 'prompt_pos_1', 'text', 'clientB_same_field_winner');
    const clientBSamePut = await host.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: clientBSame, baseRevision: rev2 },
    });
    expect(clientBSamePut.status).toBe(200);

    await waitFor(() => putStatuses.length >= 3);
    expect(putStatuses[2]).toBe(409);
    await waitFor(() => storeA.getSnapshot().conflictDraft !== null);
    expect(storeA.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
      'clientB_same_field_winner',
    );
    expect(storeA.getSnapshot().conflictDraft?.conflictingFields).toContain(
      'blocks.prompt_pos_1.params.text',
    );
    expect(storeA.getSnapshot().conflictDraft?.draftWorkspace.blocks.prompt_pos_1?.params.text).toBe(
      'clientA_same_field_draft',
    );
    // Recovering draft cleanly restores Client A's text onto latest revision!
    expect(storeA.restoreConflictDraft()).toBe(true);
    await waitFor(() => putStatuses.length >= 4);
    expect(putStatuses[3]).toBe(200);
    expect(storeA.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
      'clientA_same_field_draft',
    );
    expect(storeA.getSnapshot().conflictDraft).toBeNull();
    storeA.dispose();

    // Part 3: Two consecutive 409 conflicts -> preserves recoverable conflictDraft with retry_conflict!
    const curHost = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const curWs = curHost.json.workspace as ScratchWorkspaceAst;
    const curRev = curHost.json.workspaceRevision as number;
    let doubleConflictPutCount = 0;
    const doubleStatuses: number[] = [];
    const storeDouble = new StudioStore({
      initialWorkspace: curWs,
      transport: {
        async putWorkspace(workspace, options) {
          doubleConflictPutCount += 1;
          // Right before the 2nd (replay) PUT hits Host, another client advances Host again!
          if (doubleConflictPutCount === 2) {
            const latest = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
            const latestAst = latest.json.workspace as ScratchWorkspaceAst;
            const latestRev = latest.json.workspaceRevision as number;
            const bump2 = updateBlockParam(latestAst, 'sampler_1', 'seed', 222222);
            await host.request({
              method: 'PUT',
              url: '/comfy-scratch/api/workspace',
              body: { workspace: bump2, baseRevision: latestRev },
            });
          }
          const r = await host.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace,
              ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
            },
          });
          doubleStatuses.push(r.status);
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
    storeDouble.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: curWs, workspaceRevision: curRev },
    });
    storeDouble.updateBlockParam('prompt_pos_1', 'text', 'clientA_survives_double_409');
    // 1st concurrent write on a different field causes 1st 409
    const bump1 = updateBlockParam(curWs, 'sampler_1', 'seed', 111111);
    await host.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: bump1, baseRevision: curRev },
    });

    await waitFor(() => doubleStatuses.length >= 2);
    expect(doubleStatuses).toEqual([409, 409]);
    await waitFor(() => storeDouble.getSnapshot().conflictDraft !== null);
    expect(storeDouble.getSnapshot().conflictDraft?.conflictingFields.length).toBeGreaterThan(0);
    expect(storeDouble.getSnapshot().conflictDraft?.draftWorkspace.blocks.prompt_pos_1?.params.text).toBe(
      'clientA_survives_double_409',
    );
    expect(storeDouble.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(222222);
    // Recoverable draft can still be restored cleanly!
    expect(storeDouble.restoreConflictDraft()).toBe(true);
    expect(storeDouble.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
      'clientA_survives_double_409',
    );
    storeDouble.dispose();

    // Part 4: Async `POST /api/presets/save` checks workspaceRevision right before final commit!
    const presetSaveEntered = createDeferred<void>();
    const releasePresetSave = createDeferred<void>();
    const slowHost = mountHost(
      { defaultGateMode: 'auto_run' },
      {
        beforeWorkspaceCompileHook: async ({ route }) => {
          if (route === 'presets_save') {
            presetSaveEntered.resolve();
            await releasePresetSave.promise;
          }
        },
      },
    );
    const slowInit = await slowHost.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const slowInitWs = slowInit.json.workspace as ScratchWorkspaceAst;
    const slowInitRev = slowInit.json.workspaceRevision as number;

    const savePromise = slowHost.request({
      method: 'POST',
      url: '/comfy-scratch/api/presets/save',
      body: { labelZh: '并发编辑保护预设' },
    });
    await presetSaveEntered.promise;

    // While preset save is paused mid-flight, another client edits prompt & locks review_first!
    const concurrentEdited = updateBlockParam(
      slowInitWs,
      'prompt_pos_1',
      'text',
      'concurrent_edit_during_preset_save',
    );
    const concurrentPut = await slowHost.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: concurrentEdited, baseRevision: slowInitRev },
    });
    expect(concurrentPut.status).toBe(200);
    const gateLock = await slowHost.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/gate-mode',
      body: { gateMode: 'review_first', reason: 'inpaint_refine' },
    });
    expect(gateLock.status).toBe(200);
    const revBeforeSaveCommit = gateLock.json.workspaceRevision as number;
    const sseBeforeRelease = slowHost.sseEvents.length;

    releasePresetSave.resolve();
    const saveResult = await savePromise;
    expect(saveResult.status).toBe(200);
    expect(saveResult.json.ok).toBe(true);
    expect(saveResult.json.workspaceStampSkipped).toBe(true);
    expect(saveResult.json.workspaceRevision).toBe(revBeforeSaveCommit);

    const hostAfterSave = await slowHost.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostAfterSaveWs = hostAfterSave.json.workspace as ScratchWorkspaceAst;
    expect(hostAfterSave.json.workspaceRevision).toBe(revBeforeSaveCommit);
    expect(hostAfterSaveWs.gateMode).toBe('review_first');
    expect(hostAfterSaveWs.blocks.prompt_pos_1?.params.text).toBe(
      'concurrent_edit_during_preset_save',
    );
    // Must NOT emit a stale workspace_updated SSE overwriting the concurrent edit!
    const staleWsSse = slowHost.sseEvents
      .slice(sseBeforeRelease)
      .filter((e) => e.event === 'workspace_updated');
    expect(staleWsSse).toHaveLength(0);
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

  async function runSingleActionEncodeAndUploadRace(
    phase: 'encoding' | 'uploading',
    triggerSingleChange: (
      store: StudioStore,
      ctx: { readonly baseWs: ScratchWorkspaceAst },
    ) => Promise<void> | void,
    extraTransport?: Partial<
      NonNullable<NonNullable<ConstructorParameters<typeof StudioStore>[0]>['transport']>
    >,
  ) {
    const stageReached = createDeferred<void>();
    const releaseStage = createDeferred<void>();
    let uploadCalls = 0;

    const baseWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      workspaceId: 'ws_same_id_w3r08',
      gateMode: 'review_first',
    });

    const store = new StudioStore({
      initialWorkspace: baseWs,
      transport: {
        async uploadInputImage() {
          uploadCalls += 1;
          if (phase === 'uploading') {
            stageReached.resolve();
            await releaseStage.promise;
          }
          return {
            ok: true,
            relativePath: 'inpaint/art_A_mask.png',
            viewUrl: '/comfy-scratch/api/media/view?type=input&filename=inpaint/art_A_mask.png',
            maskAreaKnown: true,
            maskAreaRatio: 0.11,
          };
        },
        ...(extraTransport ?? {}),
      },
    });
    store.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: baseWs, workspaceRevision: 10 },
    });
    store.selectStageJob('job_initial', 0);

    store.openInpaintMaskModal({
      sourceImageUrl: '/comfy-scratch/api/media/view?filename=art_A.png',
      sourceFilename: 'art_A.png',
    });
    const sessionId = store.getSnapshot().inpaintModal.sessionId;

    const commitPromise =
      phase === 'encoding'
        ? store.encodeAndCommitInpaintMask({
            filename: 'art_A_mask.png',
            sourceRgba: new Uint8ClampedArray(2 * 2 * 4),
            maskBitmap: new Uint8Array([1, 0, 0, 0]),
            width: 2,
            height: 2,
            clientMaskAreaRatio: 0.11,
            sessionId,
            encodePng: async () => {
              stageReached.resolve();
              await releaseStage.promise;
              return new Uint8Array([137, 80, 78, 71]);
            },
          })
        : store.commitInpaintMaskPng({
            filename: 'art_A_mask.png',
            dataBase64: 'AAAA',
            clientMaskAreaRatio: 0.11,
            sessionId,
          });

    await stageReached.promise;

    // Trigger ONLY the single isolated state change under test while the modal stays open!
    await triggerSingleChange(store, { baseWs });

    releaseStage.resolve();
    const committed = await commitPromise;
    expect(committed).toBe(false);
    if (phase === 'encoding') {
      // Stale mask aborted right after encoding MUST NEVER even hit uploadInputImage!
      expect(uploadCalls).toBe(0);
    }
    expect(
      Object.values(store.getSnapshot().workspace.blocks).some(
        (b) => b.kind === 'image_load_inpaint_mask',
      ),
    ).toBe(false);
    store.dispose();
  }

  for (const phase of ['encoding', 'uploading'] as const) {
    it(`W3R-08 (${phase}): blocks stale mask when ONLY generation-success auto-select SSE arrives`, async () => {
      await runSingleActionEncodeAndUploadRace(phase, (store) => {
        store.applyServerEnvelope({
          seq: 2,
          type: 'job_progress',
          timestamp: new Date().toISOString(),
          payload: {
            job: {
              jobId: 'job_gen_success',
              status: 'succeeded',
              targetQueue: 'normal',
              progressStep: 8,
              totalSteps: 8,
              outputImages: [
                {
                  filename: 'fresh_out.png',
                  subfolder: '',
                  type: 'output',
                  url: '/comfy-scratch/api/media/view?filename=fresh_out.png',
                },
              ],
            },
          },
        });
      });
    });

    it(`W3R-08 (${phase}): blocks stale mask when ONLY preview_frame SSE switches stage artwork`, async () => {
      await runSingleActionEncodeAndUploadRace(phase, (store) => {
        store.applyServerEnvelope({
          seq: 2,
          type: 'preview_frame',
          timestamp: new Date().toISOString(),
          payload: {
            jobId: 'job_live_preview',
            step: 3,
            totalSteps: 8,
            previewDataUrl: 'data:image/png;base64,AAAA',
          },
        });
      });
    });

    it(`W3R-08 (${phase}): blocks stale mask when ONLY watchdog_deadlock SSE arrives`, async () => {
      await runSingleActionEncodeAndUploadRace(phase, (store) => {
        store.applyServerEnvelope({
          seq: 2,
          type: 'watchdog_deadlock',
          timestamp: new Date().toISOString(),
          payload: {
            job: {
              jobId: 'job_deadlocked_other',
              status: 'deadlocked_restarted',
              targetQueue: 'normal',
              progressStep: 2,
              totalSteps: 8,
              outputImages: [],
            },
          },
        });
      });
    });

    it(`W3R-08 (${phase}): blocks stale mask when ONLY 409 workspace reconciliation adopts same-ID Host canvas`, async () => {
      const hostUpdatedWs = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', {
        workspaceId: 'ws_same_id_w3r08',
        gateMode: 'review_first',
      });
      let putCount = 0;
      const conflictSettled = createDeferred<void>();
      await runSingleActionEncodeAndUploadRace(
        phase,
        async (store) => {
          // Trigger a single debounced edit that hits 409 -> same-ID workspace reconciliation!
          store.updateBlockParam('prompt_pos_1', 'text', 'trigger_409_reconcile_only');
          await conflictSettled.promise;
          await new Promise((r) => setTimeout(r, 25));
        },
        {
          async putWorkspace() {
            putCount += 1;
            if (putCount === 1) {
              conflictSettled.resolve();
              return {
                ok: false,
                status: 409,
                code: 'E_WORKSPACE_REVISION_CONFLICT',
                workspace: hostUpdatedWs,
                workspaceRevision: 11,
              };
            }
            return {
              ok: true,
              status: 200,
              workspace: hostUpdatedWs,
              workspaceRevision: 12,
            };
          },
        },
      );
    });
  }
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

  for (const pathVariant of [
    { label: 'recipe-less stage artwork (no galleryEntryId)', galleryEntryId: undefined },
    { label: 'archived gallery artwork (with galleryEntryId)', galleryEntryId: 'gal_archived_1' },
  ] as const) {
    it(`W3R-09 (${pathVariant.label}): reconciles workspaceConflict, historical gate response, and in-flight edits before opening refine, and preserves conflictDraft on unmergeable conflict`, async () => {
      const host = mountHost({ defaultGateMode: 'auto_run' });
      const init = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
      const initWs = init.json.workspace as ScratchWorkspaceAst;
      const rev0 = init.json.workspaceRevision as number;

      // Case 1: workspaceConflict during refine (another client edited a DIFFERENT field on Host!)
      let restoreCalls1 = 0;
      const store1 = new StudioStore({
        initialWorkspace: initWs,
        initialLearningMode: false,
        transport: {
          fetchWorkspace: async () => {
            const r = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
            return r.json as never;
          },
          putWorkspace: async (ws, opts) => {
            const r = await host.request({
              method: 'PUT',
              url: '/comfy-scratch/api/workspace',
              body: {
                workspace: ws,
                ...(opts?.baseRevision !== undefined ? { baseRevision: opts.baseRevision } : {}),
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
          restoreGalleryEntry: async () => {
            restoreCalls1 += 1;
            return { ok: true, workspace: initWs };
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
      store1.applyServerEnvelope({
        seq: 1,
        type: 'snapshot',
        timestamp: new Date().toISOString(),
        payload: { workspace: initWs, workspaceRevision: rev0 },
      });

      // User edits positive prompt locally (debounced), while another client edits sampler seed on Host!
      store1.updateBlockParam('prompt_pos_1', 'text', 'refine_survives_workspace_conflict');
      const otherClientWs = updateBlockParam(initWs, 'sampler_1', 'seed', 424242);
      const otherPut = await host.request({
        method: 'PUT',
        url: '/comfy-scratch/api/workspace',
        body: { workspace: otherClientWs, baseRevision: rev0 },
      });
      expect(otherPut.status).toBe(200);

      const entered1 = await store1.sendImageToInpaintRefine({
        origin: 'stage',
        imageUrl: '/comfy-scratch/api/media/view?filename=case1.png',
        filename: 'case1.png',
        ...(pathVariant.galleryEntryId ? { galleryEntryId: pathVariant.galleryEntryId } : {}),
        seed: 424242,
      });
      expect(entered1).toBe(true);
      expect(restoreCalls1).toBe(0);
      expect(store1.getSnapshot().inpaintModal.open).toBe(true);

      const hostAfter1 = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
      const hostAst1 = hostAfter1.json.workspace as ScratchWorkspaceAst;
      const hostRev1 = hostAfter1.json.workspaceRevision as number;
      expect(hostAst1.gateMode).toBe('review_first');
      expect(hostAst1.blocks.prompt_pos_1?.params.text).toBe('refine_survives_workspace_conflict');
      expect(hostAst1.blocks.sampler_1?.params.seed).toBe(424242);
      expect(store1.getSnapshot().workspace.gateMode).toBe('review_first');
      expect(store1.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
        'refine_survives_workspace_conflict',
      );
      expect(store1.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(424242);
      expect(store1.getSnapshot().hostWorkspaceRevision).toBe(hostRev1);
      store1.dispose();

      // Case 2: Historical gate response + new local prompt edit made WHILE refine gate request is in flight!
      const gateEntered = createDeferred<void>();
      const releaseGate = createDeferred<void>();
      const beforeCase2 = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
      const ws2 = beforeCase2.json.workspace as ScratchWorkspaceAst;
      const rev2 = beforeCase2.json.workspaceRevision as number;
      let restoreCalls2 = 0;

      const store2 = new StudioStore({
        initialWorkspace: ws2,
        initialLearningMode: false,
        transport: {
          fetchWorkspace: async () => {
            const r = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
            return r.json as never;
          },
          putWorkspace: async (ws, opts) => {
            const r = await host.request({
              method: 'PUT',
              url: '/comfy-scratch/api/workspace',
              body: {
                workspace: ws,
                ...(opts?.baseRevision !== undefined ? { baseRevision: opts.baseRevision } : {}),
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
          restoreGalleryEntry: async () => {
            restoreCalls2 += 1;
            return { ok: true, workspace: ws2 };
          },
          setWorkspaceGateMode: async (payload) => {
            const r = await host.request({
              method: 'POST',
              url: '/comfy-scratch/api/workspace/gate-mode',
              body: payload,
            });
            // Delay returning this response until Host has moved to a NEWER revision (making it historical!)
            gateEntered.resolve();
            await releaseGate.promise;
            return r.json as never;
          },
        },
      });
      store2.applyServerEnvelope({
        seq: 1,
        type: 'snapshot',
        timestamp: new Date().toISOString(),
        payload: { workspace: ws2, workspaceRevision: rev2 },
      });

      const refinePromise2 = store2.sendImageToInpaintRefine({
        origin: 'stage',
        imageUrl: '/comfy-scratch/api/media/view?filename=case2.png',
        filename: 'case2.png',
        ...(pathVariant.galleryEntryId ? { galleryEntryId: pathVariant.galleryEntryId } : {}),
      });
      await gateEntered.promise;

      // While setWorkspaceGateMode response is delayed:
      // (a) Another client advances Host on sampler_1.seed = 777777 and SSE advances hostWorkspaceRevision
      const midHost = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
      const midWs = updateBlockParam(
        midHost.json.workspace as ScratchWorkspaceAst,
        'sampler_1',
        'seed',
        777777,
      );
      const midPut = await host.request({
        method: 'PUT',
        url: '/comfy-scratch/api/workspace',
        body: { workspace: midWs, baseRevision: midHost.json.workspaceRevision as number },
      });
      expect(midPut.status).toBe(200);
      store2.applyServerEnvelope({
        seq: 2,
        type: 'workspace_updated',
        timestamp: new Date().toISOString(),
        payload: {
          workspace: midPut.json.workspace,
          workspaceRevision: midPut.json.workspaceRevision,
          source: 'http_api',
        },
      });
      // (b) User also makes a brand-new local prompt edit while refine request is still awaiting!
      store2.updateBlockParam('prompt_pos_1', 'text', 'edited_during_inflight_refine_gate');

      releaseGate.resolve();
      const entered2 = await refinePromise2;
      expect(entered2).toBe(true);
      expect(restoreCalls2).toBe(pathVariant.galleryEntryId ? 1 : 0);
      expect(store2.getSnapshot().inpaintModal.open).toBe(true);

      const hostAfter2 = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
      const hostAst2 = hostAfter2.json.workspace as ScratchWorkspaceAst;
      const hostRev2 = hostAfter2.json.workspaceRevision as number;
      expect(hostAst2.gateMode).toBe('review_first');
      expect(hostAst2.blocks.prompt_pos_1?.params.text).toBe('edited_during_inflight_refine_gate');
      expect(hostAst2.blocks.sampler_1?.params.seed).toBe(777777);
      expect(store2.getSnapshot().workspace.gateMode).toBe('review_first');
      expect(store2.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
        'edited_during_inflight_refine_gate',
      );
      expect(store2.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(777777);
      expect(store2.getSnapshot().hostWorkspaceRevision).toBe(hostRev2);
      store2.dispose();

      // Case 3: Unmergeable same-field conflict during refine -> preserves conflictDraft and refuses to open modal on wrong canvas!
      const beforeCase3 = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
      const ws3 = beforeCase3.json.workspace as ScratchWorkspaceAst;
      const rev3 = beforeCase3.json.workspaceRevision as number;
      const store3 = new StudioStore({
        initialWorkspace: ws3,
        initialLearningMode: false,
        transport: {
          fetchWorkspace: async () => {
            const r = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
            return r.json as never;
          },
          putWorkspace: async (ws, opts) => {
            const r = await host.request({
              method: 'PUT',
              url: '/comfy-scratch/api/workspace',
              body: {
                workspace: ws,
                ...(opts?.baseRevision !== undefined ? { baseRevision: opts.baseRevision } : {}),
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
      store3.applyServerEnvelope({
        seq: 1,
        type: 'snapshot',
        timestamp: new Date().toISOString(),
        payload: { workspace: ws3, workspaceRevision: rev3 },
      });
      store3.updateBlockParam('prompt_pos_1', 'text', 'my_conflicting_refine_draft');
      // Another client edits the EXACT SAME prompt_pos_1.text field on Host!
      const hostConflictWs = updateBlockParam(ws3, 'prompt_pos_1', 'text', 'remote_conflicting_prompt');
      await host.request({
        method: 'PUT',
        url: '/comfy-scratch/api/workspace',
        body: { workspace: hostConflictWs, baseRevision: rev3 },
      });

      const entered3 = await store3.sendImageToInpaintRefine({
        origin: 'stage',
        imageUrl: '/comfy-scratch/api/media/view?filename=case3.png',
        filename: 'case3.png',
        ...(pathVariant.galleryEntryId ? { galleryEntryId: pathVariant.galleryEntryId } : {}),
      });
      expect(entered3).toBe(false);
      expect(store3.getSnapshot().inpaintModal.open).toBe(false);
      expect(store3.getSnapshot().conflictDraft?.draftWorkspace.blocks.prompt_pos_1?.params.text).toBe(
        'my_conflicting_refine_draft',
      );
      const hostAfter3 = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
      expect((hostAfter3.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');
      expect((hostAfter3.json.workspace as ScratchWorkspaceAst).blocks.prompt_pos_1?.params.text).toBe(
        'remote_conflicting_prompt',
      );
      store3.dispose();
    });
  }

  it('W3R-09 (live echoed SSE): opens Inpaint Mask Modal cleanly without mistaking own Host SSE echoes for continuous local edits', async () => {
    const host = mountHost({ defaultGateMode: 'auto_run' });
    const init = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWs = init.json.workspace as ScratchWorkspaceAst;
    const rev0 = init.json.workspaceRevision as number;

    let sseCursor = host.sseEvents.length;
    const flushLiveSse = (targetStore: StudioStore) => {
      while (sseCursor < host.sseEvents.length) {
        const captured = host.sseEvents[sseCursor++]!;
        targetStore.applyServerEnvelope({
          seq: sseCursor,
          type: captured.event as never,
          timestamp: new Date().toISOString(),
          payload: captured.envelope.payload,
        });
      }
    };

    const store = new StudioStore({
      initialWorkspace: initWs,
      initialLearningMode: false,
      transport: {
        fetchWorkspace: async () => {
          const r = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
          return r.json as never;
        },
        putWorkspace: async (ws, opts) => {
          const r = await host.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace: ws,
              ...(opts?.baseRevision !== undefined ? { baseRevision: opts.baseRevision } : {}),
            },
          });
          // Mirror real browser EventSource: Host SSE arrives BEFORE HTTP response resolves!
          flushLiveSse(store);
          return {
            ok: r.status === 200 && r.json.ok === true,
            status: r.status,
            code: typeof r.json.code === 'string' ? r.json.code : undefined,
            workspace: r.json.workspace as ScratchWorkspaceAst | undefined,
            workspaceRevision: r.json.workspaceRevision as number | undefined,
          };
        },
        setWorkspaceGateMode: async (payload) => {
          const r = await host.request({
            method: 'POST',
            url: '/comfy-scratch/api/workspace/gate-mode',
            body: payload,
          });
          // Mirror real browser EventSource: Host SSE arrives BEFORE HTTP response resolves!
          flushLiveSse(store);
          return r.json as never;
        },
      },
    });
    store.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWs, workspaceRevision: rev0 },
    });

    // User edits prompt + external client concurrently edits seed + live SSE echoes back -> refine MUST merge & OPEN modal!
    store.updateBlockParam('prompt_pos_1', 'text', 'live_sse_refine_prompt');
    const otherWs = updateBlockParam(initWs, 'sampler_1', 'seed', 424242);
    await host.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: otherWs, baseRevision: rev0 },
    });
    flushLiveSse(store);

    const entered = await store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=live_sse.png',
      filename: 'live_sse.png',
    });
    expect(entered).toBe(true);
    expect(store.getSnapshot().inpaintModal.open).toBe(true);
    expect(store.getSnapshot().workspace.gateMode).toBe('review_first');
    expect(store.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe('live_sse_refine_prompt');
    expect(store.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(424242);
    const hostFinal = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((hostFinal.json.workspace as ScratchWorkspaceAst).gateMode).toBe('review_first');
    expect((hostFinal.json.workspace as ScratchWorkspaceAst).blocks.prompt_pos_1?.params.text).toBe(
      'live_sse_refine_prompt',
    );
    expect((hostFinal.json.workspace as ScratchWorkspaceAst).blocks.sampler_1?.params.seed).toBe(424242);
    expect(store.getSnapshot().hostWorkspaceRevision).toBe(hostFinal.json.workspaceRevision);
    store.dispose();
  });
});
