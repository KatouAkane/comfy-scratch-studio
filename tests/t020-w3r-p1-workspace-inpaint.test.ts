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
  type StudioTransport,
  updateBlockParam,
} from '../src/client/index.js';
import {
  apply as applyHostPlugin,
  mountInputImageIntoWorkspace,
  type HostPluginRawConfig,
  type HostRuntimeDeps,
} from '../src/host/index.js';
import {
  buildPresetWorkspaceAst,
  type ModelArch,
  type ScratchWorkspaceAst,
} from '../src/shared/index.js';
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

  it('W3R-03 / W3R-10 (delayed PUT success vs newer Host SSE): preserves both clients edits after late PUT 200, keeps conflictDraft when unmergeable, and immediately refreshes open LoRA trending on arch switch', async () => {
    // Part A: Client A PUT commits rev 2 on Host (HTTP 200 delayed via barrier), Client B commits rev 3
    //         and SSE (rev 3) arrives at A BEFORE A's old HTTP 200 (rev 2) resolves!
    const host = mountHost({ defaultGateMode: 'review_first' });
    const init = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWs = init.json.workspace as ScratchWorkspaceAst;
    const rev0 = init.json.workspaceRevision as number;

    const put1Committed = createDeferred<void>();
    const releasePut1Resp = createDeferred<void>();
    let putCountA = 0;
    const putBaseRevsA: Array<number | undefined> = [];

    const storeA = new StudioStore({
      initialWorkspace: initWs,
      transport: {
        async putWorkspace(workspace, options) {
          putCountA += 1;
          putBaseRevsA.push(options?.baseRevision);
          const myCall = putCountA;
          const r = await host.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace,
              ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
            },
          });
          if (myCall === 1) {
            put1Committed.resolve();
            await releasePut1Resp.promise;
          }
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

    // 1. A edits prompt -> PUT #1 hits Host & commits rev0+1, HTTP 200 held at barrier
    storeA.updateBlockParam('prompt_pos_1', 'text', 'clientA_put1_prompt');
    await put1Committed.promise;

    // 2. B reads rev0+1, edits DIFFERENT block (sampler_1.seed = 888888), commits rev0+2 on Host,
    //    and Host SSE (rev0+2) arrives at A WHILE A's PUT #1 HTTP 200 is still delayed!
    const afterPut1Host = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const revAfterPut1 = afterPut1Host.json.workspaceRevision as number;
    const clientBWs = updateBlockParam(
      afterPut1Host.json.workspace as ScratchWorkspaceAst,
      'sampler_1',
      'seed',
      888888,
    );
    const clientBPut = await host.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: clientBWs, baseRevision: revAfterPut1 },
    });
    expect(clientBPut.status).toBe(200);
    const revAfterB = clientBPut.json.workspaceRevision as number;
    expect(revAfterB).toBe(revAfterPut1 + 1);

    storeA.applyServerEnvelope({
      seq: 2,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: clientBPut.json.workspace,
        workspaceRevision: revAfterB,
        source: 'http_api',
      },
    });

    // 3. Release A's delayed old PUT #1 HTTP 200 response (revAfterPut1 < revAfterB)
    releasePut1Resp.resolve();
    await waitFor(() => storeA.getSnapshot().workspace.blocks.sampler_1?.params.seed === 888888);

    // 4. A edits prompt again -> BOTH A's second edit AND B's seed=888888 MUST be preserved on Host & A!
    storeA.updateBlockParam('prompt_pos_1', 'text', 'clientA_after_late_put_prompt');
    await waitFor(() => putCountA >= 2);
    await waitFor(
      () => storeA.getSnapshot().workspace.blocks.prompt_pos_1?.params.text === 'clientA_after_late_put_prompt',
    );
    const hostFinalA = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostFinalAstA = hostFinalA.json.workspace as ScratchWorkspaceAst;
    expect(hostFinalAstA.blocks.prompt_pos_1?.params.text).toBe('clientA_after_late_put_prompt');
    expect(hostFinalAstA.blocks.sampler_1?.params.seed).toBe(888888);
    expect(storeA.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
      'clientA_after_late_put_prompt',
    );
    expect(storeA.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(888888);
    expect(storeA.getSnapshot().conflictDraft).toBeNull();
    storeA.dispose();
  });

  it('W3R-03 (delayed PUT success vs newer Host SSE with conflicting local edit): preserves conflictDraft without overwriting newer Host edit', async () => {
    // Part B: Same delayed PUT #1 barrier, EXCEPT A makes a conflicting same-field edit BEFORE PUT #1 resolves ->
    //         MUST adopt B's Host snapshot AND preserve recoverable conflictDraft!
    const hostB = mountHost({ defaultGateMode: 'review_first' });
    const initB = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsB = initB.json.workspace as ScratchWorkspaceAst;
    const rev0B = initB.json.workspaceRevision as number;
    const put1BCommitted = createDeferred<void>();
    const releasePut1B = createDeferred<void>();
    let putCountB = 0;

    const storeConflict = new StudioStore({
      initialWorkspace: initWsB,
      transport: {
        async putWorkspace(workspace, options) {
          putCountB += 1;
          const myCall = putCountB;
          const r = await hostB.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace,
              ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
            },
          });
          if (myCall === 1) {
            put1BCommitted.resolve();
            await releasePut1B.promise;
          }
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
    storeConflict.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsB, workspaceRevision: rev0B },
    });
    storeConflict.updateBlockParam('prompt_pos_1', 'text', 'conflict_put1');
    await put1BCommitted.promise;

    const afterPut1B = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const clientBSameSeed = updateBlockParam(
      afterPut1B.json.workspace as ScratchWorkspaceAst,
      'sampler_1',
      'seed',
      999111,
    );
    const clientBSameRes = await hostB.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: clientBSameSeed, baseRevision: afterPut1B.json.workspaceRevision as number },
    });
    expect(clientBSameRes.status).toBe(200);
    storeConflict.applyServerEnvelope({
      seq: 2,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: clientBSameRes.json.workspace,
        workspaceRevision: clientBSameRes.json.workspaceRevision,
        source: 'http_api',
      },
    });
    // Before PUT #1 resolves, A edits the SAME sampler_1.seed field locally!
    storeConflict.updateBlockParam('sampler_1', 'seed', 555222);
    releasePut1B.resolve();

    await waitFor(() => storeConflict.getSnapshot().conflictDraft !== null);
    expect(storeConflict.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(999111);
    expect(storeConflict.getSnapshot().conflictDraft?.draftWorkspace.blocks.sampler_1?.params.seed).toBe(
      555222,
    );
    expect(storeConflict.getSnapshot().conflictDraft?.conflictingFields).toContain(
      'blocks.sampler_1.params.seed',
    );
    const hostAfterConflict = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((hostAfterConflict.json.workspace as ScratchWorkspaceAst).blocks.sampler_1?.params.seed).toBe(
      999111,
    );
    storeConflict.dispose();
  });

  it('W3R-10 (delayed PUT success vs newer Host SSE switching architecture): clears old trending cards immediately, rejects late old-arch response, and finishes isLoading cleanly', async () => {
    // Part C (W3R-10): B switches architecture (krea2 -> illustrious) via Host SSE while A's PUT is in flight ->
    //                  old krea2 cards MUST clear immediately, late krea2 response CANNOT restore old cards, isLoading ends false!
    const hostC = mountHost({ defaultGateMode: 'review_first' });
    const initC = await hostC.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsC = initC.json.workspace as ScratchWorkspaceAst;
    const rev0C = initC.json.workspaceRevision as number;
    const put1CCommitted = createDeferred<void>();
    const releasePut1C = createDeferred<void>();
    let putCountC = 0;
    const nowMs = 1_700_000_000_000;
    const trendingCalls: Array<{
      readonly arch: ModelArch;
      readonly deferred: ReturnType<typeof createDeferred<Record<string, unknown>>>;
    }> = [];
    const makeTrendingOk = (arch: ModelArch, cardId: string) => ({
      ok: true,
      arch,
      category: 'all',
      fromCache: false,
      cachedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
      searchedSources: ['modelscope'],
      candidates: [
        {
          candidateId: cardId,
          source: 'modelscope',
          name: cardId,
          displayTitle: cardId,
          arch,
          triggerWords: [],
          sizeBytes: 1024,
          downloadUrl: `https://www.modelscope.cn/${cardId}.safetensors`,
          filename: `${cardId}.safetensors`,
          confirmationToken: `tok_${cardId}`,
          ticketExpiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        },
      ],
    });

    const storeArch = new StudioStore({
      initialWorkspace: initWsC,
      now: () => nowMs,
      transport: {
        async putWorkspace(workspace, options) {
          putCountC += 1;
          const myCall = putCountC;
          const r = await hostC.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace,
              ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
            },
          });
          if (myCall === 1) {
            put1CCommitted.resolve();
            await releasePut1C.promise;
          }
          return {
            ok: r.status === 200 && r.json.ok === true,
            status: r.status,
            code: typeof r.json.code === 'string' ? r.json.code : undefined,
            workspace: r.json.workspace as ScratchWorkspaceAst | undefined,
            workspaceRevision: r.json.workspaceRevision as number | undefined,
          };
        },
        fetchLoraTrending: (async (params: { arch: ModelArch; category: string }) => {
          const d = createDeferred<Record<string, unknown>>();
          trendingCalls.push({ arch: params.arch, deferred: d });
          return await d.promise;
        }) as unknown as StudioTransport['fetchLoraTrending'],
      },
    });
    storeArch.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsC, workspaceRevision: rev0C },
    });

    // Open LoRA drawer and load initial krea2 card, then trigger a slow refresh to also test late old-arch drop
    storeArch.openLoraDrawer({ autoProbe: false });
    expect(trendingCalls).toHaveLength(1);
    expect(trendingCalls[0]!.arch).toBe('krea2');
    trendingCalls[0]!.deferred.resolve(makeTrendingOk('krea2', 'old_krea2_card'));
    await waitFor(
      () => storeArch.getSnapshot().lora.trending.candidates.map((c) => c.candidateId).join(',') === 'old_krea2_card',
    );
    // Start a krea2 force-refresh that stays in-flight (late response test!)
    void storeArch.refreshLoraTrending({ force: true });
    expect(trendingCalls).toHaveLength(2);
    const lateKrea2Req = trendingCalls[1]!;

    // A edits prompt -> PUT #1 commits rev0C+1, HTTP 200 held at barrier
    storeArch.updateBlockParam('prompt_pos_1', 'text', 'krea2_edit_before_b_switches_arch');
    await put1CCommitted.promise;

    // B switches Host preset to Illustrious (rev0C+2) and SSE arrives at A BEFORE A's old PUT #1 resolves!
    const presetRes = await hostC.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/preset',
      body: { presetId: 'delicate_brush_anime_wallpaper' },
    });
    expect(presetRes.status).toBe(200);
    storeArch.applyServerEnvelope({
      seq: 2,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: presetRes.json.workspace,
        workspaceRevision: presetRes.json.workspaceRevision,
        source: 'http_api',
      },
    });

    // Release A's delayed PUT #1 HTTP 200 -> old krea2 card MUST clear immediately & illustrious reload starts!
    releasePut1C.resolve();
    await waitFor(() => trendingCalls.length >= 3);
    expect(storeArch.getSnapshot().lora.trending.candidates).toEqual([]);
    expect(storeArch.getSnapshot().lora.trending.isLoading).toBe(true);
    expect(trendingCalls[2]!.arch).toBe('illustrious');

    // Late krea2 trending response MUST NOT restore old krea2 card or corrupt isLoading!
    lateKrea2Req.deferred.resolve(makeTrendingOk('krea2', 'late_stale_krea2_card'));
    await new Promise((r) => setTimeout(r, 10));
    expect(storeArch.getSnapshot().lora.trending.candidates).toEqual([]);
    expect(storeArch.getSnapshot().lora.trending.isLoading).toBe(true);

    // Resolve fresh illustrious trending response -> fresh card appears & isLoading ends false!
    trendingCalls[2]!.deferred.resolve(makeTrendingOk('illustrious', 'fresh_illustrious_card'));
    await waitFor(() => !storeArch.getSnapshot().lora.trending.isLoading);
    expect(storeArch.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual([
      'fresh_illustrious_card',
    ]);
    expect(storeArch.getSnapshot().lora.trending.isLoading).toBe(false);
    storeArch.dispose();
  });

  it('W3R5-04 (reconnect snapshot with undo history + delayed PUT): preserves paired authoritative snapshot & both clients edits after delayed PUT 200', async () => {
    const host = mountHost({ defaultGateMode: 'review_first' });
    const init = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWs = init.json.workspace as ScratchWorkspaceAst;
    const rev0 = init.json.workspaceRevision as number;

    const put1Done = createDeferred<void>();
    const put2Committed = createDeferred<void>();
    const releasePut2Resp = createDeferred<void>();
    let putCount = 0;

    const storeA = new StudioStore({
      initialWorkspace: initWs,
      transport: {
        async putWorkspace(workspace, options) {
          putCount += 1;
          const myCall = putCount;
          const r = await host.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace,
              ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
            },
          });
          if (myCall === 1) {
            put1Done.resolve();
          } else if (myCall === 2) {
            put2Committed.resolve();
            await releasePut2Resp.promise;
          }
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

    // Establish existing undo history (`pastCount >= 1`) & `dirtyFromPreset = true` BEFORE the delayed PUT race!
    storeA.updateBlockParam('prompt_pos_1', 'text', 'clientA_initial_edit_for_undo_history');
    await put1Done.promise;
    await new Promise((r) => setTimeout(r, 25));
    expect(storeA.getSnapshot().pastCount).toBeGreaterThanOrEqual(1);
    expect(storeA.getSnapshot().dirtyFromPreset).toBe(true);

    // 1. A edits prompt again -> PUT #2 commits rev0+2 on Host, HTTP 200 HELD at barrier
    storeA.updateBlockParam('prompt_pos_1', 'text', 'clientA_put2_delayed');
    await put2Committed.promise;

    // 2. B reads rev0+2, edits DIFFERENT field `sampler_1.seed = 888888`, commits rev0+3 on Host
    const afterPut2Host = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const revAfterPut2 = afterPut2Host.json.workspaceRevision as number;
    const clientBWs = updateBlockParam(
      afterPut2Host.json.workspace as ScratchWorkspaceAst,
      'sampler_1',
      'seed',
      888888,
    );
    const clientBPut = await host.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: clientBWs, baseRevision: revAfterPut2 },
    });
    expect(clientBPut.status).toBe(200);
    const revAfterB = clientBPut.json.workspaceRevision as number;
    expect(revAfterB).toBe(revAfterPut2 + 1);

    // 3. A reconnects and receives Host's `snapshot` (NOT `workspace_updated`) with B's rev0+3 BEFORE PUT #2 HTTP 200 resolves!
    storeA.applyServerEnvelope({
      seq: 2,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: clientBPut.json.workspace,
        workspaceRevision: revAfterB,
      },
    });
    expect(storeA.getSnapshot().hostWorkspaceRevision).toBe(revAfterB);

    // 4. Release A's delayed old PUT #2 HTTP 200 -> A MUST adopt B's paired snapshot (`seed === 888888`)!
    releasePut2Resp.resolve();
    await waitFor(() => storeA.getSnapshot().workspace.blocks.sampler_1?.params.seed === 888888);
    expect(storeA.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe('clientA_put2_delayed');
    expect(storeA.getSnapshot().conflictDraft).toBeNull();

    // 5. A edits prompt again -> BOTH A's new edit and B's seed=888888 MUST converge on Host and A!
    storeA.updateBlockParam('prompt_pos_1', 'text', 'clientA_after_reconnect_snapshot');
    await waitFor(() => putCount >= 3);
    await waitFor(
      () => storeA.getSnapshot().hostWorkspaceRevision >= revAfterB + 1,
    );
    const hostFinal = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostAst = hostFinal.json.workspace as ScratchWorkspaceAst;
    expect(hostAst.blocks.prompt_pos_1?.params.text).toBe('clientA_after_reconnect_snapshot');
    expect(hostAst.blocks.sampler_1?.params.seed).toBe(888888);
    expect(storeA.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
      'clientA_after_reconnect_snapshot',
    );
    expect(storeA.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(888888);
    expect(storeA.getSnapshot().conflictDraft).toBeNull();
    storeA.dispose();
  });

  it('W3R5-04 (reconnect snapshot + same-field conflict & offline uncommitted local edits): preserves recoverable conflictDraft and merges non-conflicting offline edits', async () => {
    // Part 1: Delayed PUT + reconnect `snapshot` + same-field edit BEFORE old 200 resolves (with existing undo history)
    const host = mountHost({ defaultGateMode: 'review_first' });
    const init = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWs = init.json.workspace as ScratchWorkspaceAst;
    const rev0 = init.json.workspaceRevision as number;

    const put1DoneB = createDeferred<void>();
    const put2Committed = createDeferred<void>();
    const releasePut2 = createDeferred<void>();
    let putCount = 0;

    const store = new StudioStore({
      initialWorkspace: initWs,
      transport: {
        async putWorkspace(workspace, options) {
          putCount += 1;
          const myCall = putCount;
          const r = await host.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace,
              ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
            },
          });
          if (myCall === 1) {
            put1DoneB.resolve();
          } else if (myCall === 2) {
            put2Committed.resolve();
            await releasePut2.promise;
          }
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

    // Build undo history first
    store.updateBlockParam('prompt_pos_1', 'text', 'history_edit_1');
    await put1DoneB.promise;
    await new Promise((r) => setTimeout(r, 25));
    expect(store.getSnapshot().pastCount).toBeGreaterThanOrEqual(1);

    // Delayed PUT #2
    store.updateBlockParam('prompt_pos_1', 'text', 'delayed_before_conflict_snapshot');
    await put2Committed.promise;

    // B updates sampler_1.seed = 999111 on Host
    const midHost = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const bWs = updateBlockParam(midHost.json.workspace as ScratchWorkspaceAst, 'sampler_1', 'seed', 999111);
    const bPut = await host.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: bWs, baseRevision: midHost.json.workspaceRevision as number },
    });
    expect(bPut.status).toBe(200);

    // Reconnect `snapshot` arrives with B's rev while PUT #2 is held
    store.applyServerEnvelope({
      seq: 2,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: bPut.json.workspace,
        workspaceRevision: bPut.json.workspaceRevision,
      },
    });

    // A edits SAME field `sampler_1.seed = 555222` locally before old PUT #2 returns
    store.updateBlockParam('sampler_1', 'seed', 555222);
    releasePut2.resolve();

    await waitFor(() => store.getSnapshot().conflictDraft !== null);
    expect(store.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(999111);
    expect(store.getSnapshot().conflictDraft?.draftWorkspace.blocks.sampler_1?.params.seed).toBe(555222);
    expect(store.getSnapshot().conflictDraft?.conflictingFields).toContain('blocks.sampler_1.params.seed');
    const hostAfterConflict = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((hostAfterConflict.json.workspace as ScratchWorkspaceAst).blocks.sampler_1?.params.seed).toBe(
      999111,
    );

    // User clicks restore draft -> recovers 555222 and commits cleanly onto Host!
    const revBeforeRestore = store.getSnapshot().hostWorkspaceRevision;
    expect(store.restoreConflictDraft()).toBe(true);
    await waitFor(
      () => store.getSnapshot().conflictDraft === null && store.getSnapshot().hostWorkspaceRevision > revBeforeRestore,
    );
    const hostAfterRestore = await host.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((hostAfterRestore.json.workspace as ScratchWorkspaceAst).blocks.sampler_1?.params.seed).toBe(555222);
    store.dispose();

    // Part 2: Idle offline uncommitted edit (previous PUT failed with network error) + reconnect `snapshot`
    //         merges non-conflicting B edit and syncs both to Host!
    const hostOff = mountHost({ defaultGateMode: 'review_first' });
    const initOff = await hostOff.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initOffWs = initOff.json.workspace as ScratchWorkspaceAst;
    const revOff0 = initOff.json.workspaceRevision as number;
    let offlineMode = true;
    let failedPutSeen = false;
    let mergedPutSucceeded = false;

    const storeOff = new StudioStore({
      initialWorkspace: initOffWs,
      transport: {
        async putWorkspace(workspace, options) {
          if (offlineMode) {
            failedPutSeen = true;
            throw new Error('simulated_offline_put_failure');
          }
          const r = await hostOff.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace,
              ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
            },
          });
          if (r.status === 200) mergedPutSucceeded = true;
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
    storeOff.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initOffWs, workspaceRevision: revOff0 },
    });

    // A edits prompt while offline -> PUT fails, store is now idle with uncommitted local edit
    storeOff.updateBlockParam('prompt_pos_1', 'text', 'offline_local_prompt');
    await waitFor(() => failedPutSeen);
    await new Promise((r) => setTimeout(r, 30));

    // Meanwhile B edits seed on Host
    const bOffWs = updateBlockParam(initOffWs, 'sampler_1', 'seed', 717171);
    const bOffPut = await hostOff.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: bOffWs, baseRevision: revOff0 },
    });
    expect(bOffPut.status).toBe(200);

    // Connection restores -> reconnect `snapshot` arrives!
    offlineMode = false;
    storeOff.applyServerEnvelope({
      seq: 2,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: bOffPut.json.workspace,
        workspaceRevision: bOffPut.json.workspaceRevision,
      },
    });

    await waitFor(() => mergedPutSucceeded);
    const hostOffFinal = await hostOff.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostOffAst = hostOffFinal.json.workspace as ScratchWorkspaceAst;
    expect(hostOffAst.blocks.prompt_pos_1?.params.text).toBe('offline_local_prompt');
    expect(hostOffAst.blocks.sampler_1?.params.seed).toBe(717171);
    expect(storeOff.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe('offline_local_prompt');
    expect(storeOff.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(717171);
    expect(storeOff.getSnapshot().conflictDraft).toBeNull();
    storeOff.dispose();

    // Part 3: Idle offline uncommitted edit + `workspace_updated` with SAME-FIELD conflict ->
    //         MUST adopt Host's newer value AND preserve recoverable conflictDraft!
    const hostOffConflict = mountHost({ defaultGateMode: 'review_first' });
    const initOffC = await hostOffConflict.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initOffCWs = initOffC.json.workspace as ScratchWorkspaceAst;
    const revOffC0 = initOffC.json.workspaceRevision as number;
    let offlineConflictPutSeen = false;
    const storeOffConflict = new StudioStore({
      initialWorkspace: initOffCWs,
      transport: {
        async putWorkspace() {
          offlineConflictPutSeen = true;
          throw new Error('simulated_offline_put_failure_conflict');
        },
      },
    });
    storeOffConflict.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initOffCWs, workspaceRevision: revOffC0 },
    });
    storeOffConflict.updateBlockParam('sampler_1', 'seed', 333444);
    await waitFor(() => offlineConflictPutSeen);
    await new Promise((r) => setTimeout(r, 30));

    const bOffCWs = updateBlockParam(initOffCWs, 'sampler_1', 'seed', 666777);
    const bOffCPut = await hostOffConflict.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: bOffCWs, baseRevision: revOffC0 },
    });
    expect(bOffCPut.status).toBe(200);
    storeOffConflict.applyServerEnvelope({
      seq: 2,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: bOffCPut.json.workspace,
        workspaceRevision: bOffCPut.json.workspaceRevision,
        source: 'http_api',
      },
    });
    expect(storeOffConflict.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(666777);
    expect(
      storeOffConflict.getSnapshot().conflictDraft?.draftWorkspace.blocks.sampler_1?.params.seed,
    ).toBe(333444);
    expect(storeOffConflict.getSnapshot().conflictDraft?.conflictingFields).toContain(
      'blocks.sampler_1.params.seed',
    );
    storeOffConflict.dispose();
  });

  it('W3R5-04 (reconnect snapshot switching architecture with open LoRA trending drawer & undo history): clears old cards immediately, rejects late old-arch response, and loads new arch cleanly', async () => {
    const hostC = mountHost({ defaultGateMode: 'review_first' });
    const initC = await hostC.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsC = initC.json.workspace as ScratchWorkspaceAst;
    const rev0C = initC.json.workspaceRevision as number;
    const put1CDone = createDeferred<void>();
    const put2CCommitted = createDeferred<void>();
    const releasePut2C = createDeferred<void>();
    let putCountC = 0;
    const nowMs = 1_700_000_000_000;
    const trendingCalls: Array<{
      readonly arch: ModelArch;
      readonly deferred: ReturnType<typeof createDeferred<Record<string, unknown>>>;
    }> = [];
    const makeTrendingOk = (arch: ModelArch, cardId: string) => ({
      ok: true,
      arch,
      category: 'all',
      fromCache: false,
      cachedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
      searchedSources: ['modelscope'],
      candidates: [
        {
          candidateId: cardId,
          source: 'modelscope',
          name: cardId,
          displayTitle: cardId,
          arch,
          triggerWords: [],
          sizeBytes: 1024,
          downloadUrl: `https://www.modelscope.cn/${cardId}.safetensors`,
          filename: `${cardId}.safetensors`,
          confirmationToken: `tok_${cardId}`,
          ticketExpiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        },
      ],
    });

    const storeArch = new StudioStore({
      initialWorkspace: initWsC,
      now: () => nowMs,
      transport: {
        async putWorkspace(workspace, options) {
          putCountC += 1;
          const myCall = putCountC;
          const r = await hostC.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace,
              ...(options?.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
            },
          });
          if (myCall === 1) {
            put1CDone.resolve();
          } else if (myCall === 2) {
            put2CCommitted.resolve();
            await releasePut2C.promise;
          }
          return {
            ok: r.status === 200 && r.json.ok === true,
            status: r.status,
            code: typeof r.json.code === 'string' ? r.json.code : undefined,
            workspace: r.json.workspace as ScratchWorkspaceAst | undefined,
            workspaceRevision: r.json.workspaceRevision as number | undefined,
          };
        },
        fetchLoraTrending: (async (params: { arch: ModelArch; category: string }) => {
          const d = createDeferred<Record<string, unknown>>();
          trendingCalls.push({ arch: params.arch, deferred: d });
          return await d.promise;
        }) as unknown as StudioTransport['fetchLoraTrending'],
      },
    });
    storeArch.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsC, workspaceRevision: rev0C },
    });

    // Establish undo history & dirtyFromPreset = true first
    storeArch.updateBlockParam('prompt_pos_1', 'text', 'krea2_history_seed_edit');
    await put1CDone.promise;
    await new Promise((r) => setTimeout(r, 25));
    expect(storeArch.getSnapshot().pastCount).toBeGreaterThanOrEqual(1);
    expect(storeArch.getSnapshot().dirtyFromPreset).toBe(true);

    // Open LoRA trending drawer on krea2 and start a slow krea2 refresh
    storeArch.openLoraDrawer({ autoProbe: false });
    expect(trendingCalls).toHaveLength(1);
    expect(trendingCalls[0]!.arch).toBe('krea2');
    trendingCalls[0]!.deferred.resolve(makeTrendingOk('krea2', 'old_krea2_card'));
    await waitFor(
      () => storeArch.getSnapshot().lora.trending.candidates.map((c) => c.candidateId).join(',') === 'old_krea2_card',
    );
    void storeArch.refreshLoraTrending({ force: true });
    expect(trendingCalls).toHaveLength(2);
    const lateKrea2Req = trendingCalls[1]!;

    // A edits prompt -> PUT #2 commits on Host, HTTP 200 held at barrier
    storeArch.updateBlockParam('prompt_pos_1', 'text', 'krea2_edit_before_reconnect_arch_switch');
    await put2CCommitted.promise;

    // B switches Host preset to Illustrious -> A reconnects and receives `snapshot` (NOT `workspace_updated`)!
    const presetRes = await hostC.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/preset',
      body: { presetId: 'delicate_brush_anime_wallpaper' },
    });
    expect(presetRes.status).toBe(200);
    storeArch.applyServerEnvelope({
      seq: 2,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: presetRes.json.workspace,
        workspaceRevision: presetRes.json.workspaceRevision,
      },
    });

    // Release A's delayed PUT #2 HTTP 200 -> old krea2 card MUST clear immediately & illustrious reload starts!
    releasePut2C.resolve();
    await waitFor(() => trendingCalls.length >= 3);
    expect(storeArch.getSnapshot().lora.trending.candidates).toEqual([]);
    expect(storeArch.getSnapshot().lora.trending.isLoading).toBe(true);
    expect(trendingCalls[2]!.arch).toBe('illustrious');

    // Late krea2 trending response MUST NOT restore old cards or corrupt isLoading!
    lateKrea2Req.deferred.resolve(makeTrendingOk('krea2', 'late_stale_krea2_card'));
    await new Promise((r) => setTimeout(r, 10));
    expect(storeArch.getSnapshot().lora.trending.candidates).toEqual([]);
    expect(storeArch.getSnapshot().lora.trending.isLoading).toBe(true);

    // Resolve fresh illustrious trending response -> fresh illustrious card appears & isLoading === false!
    trendingCalls[2]!.deferred.resolve(makeTrendingOk('illustrious', 'fresh_illustrious_card'));
    await waitFor(() => !storeArch.getSnapshot().lora.trending.isLoading);
    expect(storeArch.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual([
      'fresh_illustrious_card',
    ]);
    expect(storeArch.getSnapshot().lora.trending.candidates.every((c) => c.arch === 'illustrious')).toBe(true);
    expect(storeArch.getSnapshot().lora.trending.isLoading).toBe(false);
    expect(storeArch.getSnapshot().lora.trending.loadedKey?.startsWith('illustrious:')).toBe(true);

    // Also verify IDLE reconnect `snapshot` (with existing `pastCount > 0`) switches arch back `illustrious -> krea2`!
    const backKrea2Res = await hostC.request({
      method: 'POST',
      url: '/comfy-scratch/api/workspace/preset',
      body: { presetId: 'break_dimension_cinema_lighting' },
    });
    expect(backKrea2Res.status).toBe(200);
    storeArch.applyServerEnvelope({
      seq: 3,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: backKrea2Res.json.workspace,
        workspaceRevision: backKrea2Res.json.workspaceRevision,
      },
    });
    await waitFor(() => trendingCalls.length >= 4);
    expect(trendingCalls[3]!.arch).toBe('krea2');
    expect(storeArch.getSnapshot().lora.trending.candidates).toEqual([]);
    expect(storeArch.getSnapshot().lora.trending.isLoading).toBe(true);
    trendingCalls[3]!.deferred.resolve(makeTrendingOk('krea2', 'fresh_krea2_after_idle_reconnect'));
    await waitFor(() => !storeArch.getSnapshot().lora.trending.isLoading);
    expect(storeArch.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual([
      'fresh_krea2_after_idle_reconnect',
    ]);
    expect(storeArch.getSnapshot().lora.trending.candidates.every((c) => c.arch === 'krea2')).toBe(true);
    expect(storeArch.getSnapshot().lora.trending.isLoading).toBe(false);
    expect(storeArch.getSnapshot().lora.trending.loadedKey?.startsWith('krea2:')).toBe(true);
    storeArch.dispose();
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

  it('W3R-09 (slow GET race, GET failure, slow archive restore prompt edit): pairs snapshot AST & revision, preserves conflictDraft on GET failure, and keeps prompt edited during slow gallery restore', async () => {
    // Case A: Historical gate response triggers slow GET; while GET is in flight another client advances Host & SSE arrives!
    const hostA = mountHost({ defaultGateMode: 'auto_run' });
    const initA = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsA = initA.json.workspace as ScratchWorkspaceAst;
    const rev0A = initA.json.workspaceRevision as number;

    const gateEnteredA = createDeferred<void>();
    const releaseGateA = createDeferred<void>();
    const getEnteredA = createDeferred<void>();
    const releaseGetA = createDeferred<void>();
    let getCallsA = 0;

    const storeA = new StudioStore({
      initialWorkspace: initWsA,
      initialLearningMode: false,
      transport: {
        fetchWorkspace: async () => {
          getCallsA += 1;
          const r = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
          if (getCallsA === 1) {
            getEnteredA.resolve();
            await releaseGetA.promise;
          }
          return r.json as never;
        },
        putWorkspace: async (ws, opts) => {
          const r = await hostA.request({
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
          const r = await hostA.request({
            method: 'POST',
            url: '/comfy-scratch/api/workspace/gate-mode',
            body: payload,
          });
          gateEnteredA.resolve();
          await releaseGateA.promise;
          return r.json as never;
        },
      },
    });
    storeA.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsA, workspaceRevision: rev0A },
    });

    storeA.updateBlockParam('prompt_pos_1', 'text', 'slow_get_local_prompt');
    const refinePromiseA = storeA.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=slow_get.png',
      filename: 'slow_get.png',
    });
    await gateEnteredA.promise;

    // Advance Host once while gate response is paused (making gate response historical)
    const mid1Host = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const mid1Ws = updateBlockParam(
      mid1Host.json.workspace as ScratchWorkspaceAst,
      'sampler_1',
      'seed',
      333333,
    );
    const mid1Put = await hostA.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: mid1Ws, baseRevision: mid1Host.json.workspaceRevision as number },
    });
    expect(mid1Put.status).toBe(200);
    storeA.applyServerEnvelope({
      seq: 2,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: mid1Put.json.workspace,
        workspaceRevision: mid1Put.json.workspaceRevision,
        source: 'http_api',
      },
    });

    // Release historical gate response -> triggers slow GET (which captures rev with seed=333333)
    releaseGateA.resolve();
    await getEnteredA.promise;

    // WHILE slow GET is paused, another client updates Host AGAIN (seed=444444, width=768) & SSE arrives!
    let mid2Ws = updateBlockParam(
      mid1Put.json.workspace as ScratchWorkspaceAst,
      'sampler_1',
      'seed',
      444444,
    );
    mid2Ws = updateBlockParam(mid2Ws, 'latent_1', 'width', 768);
    const mid2Put = await hostA.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: mid2Ws, baseRevision: mid1Put.json.workspaceRevision as number },
    });
    expect(mid2Put.status).toBe(200);
    storeA.applyServerEnvelope({
      seq: 3,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: mid2Put.json.workspace,
        workspaceRevision: mid2Put.json.workspaceRevision,
        source: 'http_api',
      },
    });

    // Release slow GET -> MUST NOT mix rev-3 AST with rev-4 revision; MUST preserve seed=444444 & width=768!
    releaseGetA.resolve();
    expect(await refinePromiseA).toBe(true);
    expect(storeA.getSnapshot().inpaintModal.open).toBe(true);
    expect(storeA.getSnapshot().conflictDraft).toBeNull();
    const hostFinalA = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostAstA = hostFinalA.json.workspace as ScratchWorkspaceAst;
    expect(hostAstA.gateMode).toBe('review_first');
    expect(hostAstA.blocks.prompt_pos_1?.params.text).toBe('slow_get_local_prompt');
    expect(hostAstA.blocks.sampler_1?.params.seed).toBe(444444);
    expect(hostAstA.blocks.latent_1?.params.width).toBe(768);
    expect(storeA.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe('slow_get_local_prompt');
    expect(storeA.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(444444);
    expect(storeA.getSnapshot().workspace.blocks.latent_1?.params.width).toBe(768);
    expect(storeA.getSnapshot().hostWorkspaceRevision).toBe(hostFinalA.json.workspaceRevision);
    storeA.dispose();
  });

  it('W3R-09 (historical gate GET failure): preserves conflictDraft and stops opening inpaint modal without clobbering newer Host state', async () => {
    // Case B: Historical gate response triggers GET which FAILS -> MUST preserve conflictDraft & refuse to open modal!
    const hostB = mountHost({ defaultGateMode: 'auto_run' });
    const initB = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsB = initB.json.workspace as ScratchWorkspaceAst;
    const rev0B = initB.json.workspaceRevision as number;
    const gateEnteredB = createDeferred<void>();
    const releaseGateB = createDeferred<void>();

    const storeB = new StudioStore({
      initialWorkspace: initWsB,
      initialLearningMode: false,
      transport: {
        fetchWorkspace: async () => {
          throw new Error('simulated_network_error_on_get_workspace');
        },
        putWorkspace: async (ws, opts) => {
          const r = await hostB.request({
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
          const r = await hostB.request({
            method: 'POST',
            url: '/comfy-scratch/api/workspace/gate-mode',
            body: payload,
          });
          gateEnteredB.resolve();
          await releaseGateB.promise;
          return r.json as never;
        },
      },
    });
    storeB.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsB, workspaceRevision: rev0B },
    });

    storeB.updateBlockParam('prompt_pos_1', 'text', 'draft_survives_failed_get');
    const refinePromiseB = storeB.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=fail_get.png',
      filename: 'fail_get.png',
    });
    await gateEnteredB.promise;

    const midBHost = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const midBWs = updateBlockParam(
      midBHost.json.workspace as ScratchWorkspaceAst,
      'sampler_1',
      'seed',
      616161,
    );
    const midBPut = await hostB.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: midBWs, baseRevision: midBHost.json.workspaceRevision as number },
    });
    expect(midBPut.status).toBe(200);
    storeB.applyServerEnvelope({
      seq: 2,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: midBPut.json.workspace,
        workspaceRevision: midBPut.json.workspaceRevision,
        source: 'http_api',
      },
    });

    releaseGateB.resolve();
    expect(await refinePromiseB).toBe(false);
    expect(storeB.getSnapshot().inpaintModal.open).toBe(false);
    expect(storeB.getSnapshot().conflictDraft?.draftWorkspace.blocks.prompt_pos_1?.params.text).toBe(
      'draft_survives_failed_get',
    );
    const hostFinalB = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostAstB = hostFinalB.json.workspace as ScratchWorkspaceAst;
    expect(hostAstB.gateMode).toBe('review_first');
    expect(hostAstB.blocks.sampler_1?.params.seed).toBe(616161);
    expect(storeB.getSnapshot().hostWorkspaceRevision).toBe(hostFinalB.json.workspaceRevision);
    storeB.dispose();
  });

  it('W3R-09 (slow archived gallery restore with galleryEntryId): preserves user prompt edited during slow restore and locks review_first before opening modal', async () => {
    // Case C: Slow archived gallery restore (with galleryEntryId, no pending edit at entry) ->
    //         user types a new prompt DURING restore -> MUST preserve prompt + locked seed + review_first + open modal!
    const hostC = mountHost({ defaultGateMode: 'auto_run' });
    const initC = await hostC.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsC = initC.json.workspace as ScratchWorkspaceAst;
    const rev0C = initC.json.workspaceRevision as number;
    const archivedRecipeWs = updateBlockParam(initWsC, 'sampler_1', 'seed', 777001);

    const restoreEnteredC = createDeferred<void>();
    const releaseRestoreC = createDeferred<void>();

    const storeC = new StudioStore({
      initialWorkspace: initWsC,
      initialLearningMode: false,
      transport: {
        fetchWorkspace: async () => {
          const r = await hostC.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
          return r.json as never;
        },
        putWorkspace: async (ws, opts) => {
          const r = await hostC.request({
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
          // Commit archived recipe onto Host (as real /api/gallery/restore does), then pause response!
          const cur = await hostC.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
          const r = await hostC.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: { workspace: archivedRecipeWs, baseRevision: cur.json.workspaceRevision as number },
          });
          restoreEnteredC.resolve();
          await releaseRestoreC.promise;
          return {
            ok: true,
            workspace: r.json.workspace as ScratchWorkspaceAst,
            workspaceRevision: r.json.workspaceRevision as number,
          };
        },
        setWorkspaceGateMode: async (payload) => {
          const r = await hostC.request({
            method: 'POST',
            url: '/comfy-scratch/api/workspace/gate-mode',
            body: payload,
          });
          return r.json as never;
        },
      },
    });
    storeC.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsC, workspaceRevision: rev0C },
    });

    // No pending edits at entry -> refine enters restoreGalleryEntry('gal_slow_1')
    const refinePromiseC = storeC.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=slow_archive.png',
      filename: 'slow_archive.png',
      galleryEntryId: 'gal_slow_1',
      seed: 777001,
    });
    await restoreEnteredC.promise;

    // User types prompt WHILE slow archive restore is still in flight!
    storeC.updateBlockParam('prompt_pos_1', 'text', 'typed_during_slow_archive_restore');
    releaseRestoreC.resolve();

    expect(await refinePromiseC).toBe(true);
    expect(storeC.getSnapshot().inpaintModal.open).toBe(true);
    expect(storeC.getSnapshot().conflictDraft).toBeNull();
    const hostFinalC = await hostC.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostAstC = hostFinalC.json.workspace as ScratchWorkspaceAst;
    expect(hostAstC.gateMode).toBe('review_first');
    expect(hostAstC.blocks.prompt_pos_1?.params.text).toBe('typed_during_slow_archive_restore');
    expect(hostAstC.blocks.sampler_1?.params.seed).toBe(777001);
    expect(storeC.getSnapshot().workspace.gateMode).toBe('review_first');
    expect(storeC.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
      'typed_during_slow_archive_restore',
    );
    expect(storeC.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(777001);
    expect(storeC.getSnapshot().hostWorkspaceRevision).toBe(hostFinalC.json.workspaceRevision);
    storeC.dispose();

    // Case C2: Slow archived gallery restore where archived prompt DIFFERS from canvas prompt AND user edits
    //          prompt during slow restore -> unmergeable same-field conflict -> MUST preserve conflictDraft,
    //          lock Host to review_first, and STOP opening modal!
    const hostC2 = mountHost({ defaultGateMode: 'auto_run' });
    const initC2 = await hostC2.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsC2 = initC2.json.workspace as ScratchWorkspaceAst;
    const rev0C2 = initC2.json.workspaceRevision as number;
    let conflictingArchiveWs = updateBlockParam(initWsC2, 'sampler_1', 'seed', 777002);
    conflictingArchiveWs = updateBlockParam(conflictingArchiveWs, 'prompt_pos_1', 'text', 'archived_different_prompt');

    const restoreEnteredC2 = createDeferred<void>();
    const releaseRestoreC2 = createDeferred<void>();
    const storeC2 = new StudioStore({
      initialWorkspace: initWsC2,
      initialLearningMode: false,
      transport: {
        fetchWorkspace: async () => {
          const r = await hostC2.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
          return r.json as never;
        },
        putWorkspace: async (ws, opts) => {
          const r = await hostC2.request({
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
          const cur = await hostC2.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
          const r = await hostC2.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: { workspace: conflictingArchiveWs, baseRevision: cur.json.workspaceRevision as number },
          });
          restoreEnteredC2.resolve();
          await releaseRestoreC2.promise;
          return {
            ok: true,
            workspace: r.json.workspace as ScratchWorkspaceAst,
            workspaceRevision: r.json.workspaceRevision as number,
          };
        },
        setWorkspaceGateMode: async (payload) => {
          const r = await hostC2.request({
            method: 'POST',
            url: '/comfy-scratch/api/workspace/gate-mode',
            body: payload,
          });
          return r.json as never;
        },
      },
    });
    storeC2.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsC2, workspaceRevision: rev0C2 },
    });

    const refinePromiseC2 = storeC2.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=slow_archive_conflict.png',
      filename: 'slow_archive_conflict.png',
      galleryEntryId: 'gal_slow_conflict_2',
      seed: 777002,
    });
    await restoreEnteredC2.promise;
    storeC2.updateBlockParam('prompt_pos_1', 'text', 'user_conflicting_prompt_during_restore');
    releaseRestoreC2.resolve();

    expect(await refinePromiseC2).toBe(false);
    expect(storeC2.getSnapshot().inpaintModal.open).toBe(false);
    expect(storeC2.getSnapshot().conflictDraft?.draftWorkspace.blocks.prompt_pos_1?.params.text).toBe(
      'user_conflicting_prompt_during_restore',
    );
    expect(storeC2.getSnapshot().conflictDraft?.conflictingFields).toContain('blocks.prompt_pos_1.params.text');
    const hostFinalC2 = await hostC2.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostAstC2 = hostFinalC2.json.workspace as ScratchWorkspaceAst;
    expect(hostAstC2.gateMode).toBe('review_first');
    expect(hostAstC2.blocks.prompt_pos_1?.params.text).toBe('archived_different_prompt');
    expect(storeC2.getSnapshot().hostWorkspaceRevision).toBe(hostFinalC2.json.workspaceRevision);
    storeC2.dispose();
  });

  it('W3R5-06 (refine gate rejected / threw exception): restores conditional save for unconfirmed prompt edits without further user input and preserves recoverable draft when recovery PUT also fails', async () => {
    // Sub-case A: User types prompt -> immediately clicks refine -> setWorkspaceGateMode returns { ok: false } ->
    //             user stops typing -> modal MUST stay closed AND prompt MUST reach Host via conditional PUT!
    const hostA = mountHost({ defaultGateMode: 'auto_run' });
    const initA = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsA = initA.json.workspace as ScratchWorkspaceAst;
    const rev0A = initA.json.workspaceRevision as number;
    let putCountA = 0;
    const putBaseRevsA: Array<number | undefined> = [];

    const storeA = new StudioStore({
      initialWorkspace: initWsA,
      initialLearningMode: false,
      transport: {
        putWorkspace: async (ws, opts) => {
          putCountA += 1;
          putBaseRevsA.push(opts?.baseRevision);
          const r = await hostA.request({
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
        setWorkspaceGateMode: async () => ({
          ok: false,
          error: 'simulated_gate_rejected',
        }),
      },
    });
    storeA.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsA, workspaceRevision: rev0A },
    });

    storeA.updateBlockParam('prompt_pos_1', 'text', 'prompt_before_gate_reject');
    const refineOkA = await storeA.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=gate_reject.png',
      filename: 'gate_reject.png',
    });
    expect(refineOkA).toBe(false);
    expect(storeA.getSnapshot().inpaintModal.open).toBe(false);

    // User stops typing completely -> conditional save MUST still fire and persist onto Host!
    await waitFor(() => putCountA >= 1 && storeA.getSnapshot().hostWorkspaceRevision > rev0A);
    expect(putBaseRevsA[0]).toBe(rev0A);
    const hostFinalA = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((hostFinalA.json.workspace as ScratchWorkspaceAst).blocks.prompt_pos_1?.params.text).toBe(
      'prompt_before_gate_reject',
    );
    expect(storeA.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
      'prompt_before_gate_reject',
    );
    expect(storeA.getSnapshot().conflictDraft).toBeNull();
    storeA.dispose();

    // Sub-case B: Gate request THROWS exception while B concurrently edits a DIFFERENT field on Host ->
    //             user stops typing -> conditional recovery PUT sends baseRevision=rev0B, gets 409,
    //             and 3-way merges BOTH edits cleanly onto Host!
    const hostB = mountHost({ defaultGateMode: 'auto_run' });
    const initB = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsB = initB.json.workspace as ScratchWorkspaceAst;
    const rev0B = initB.json.workspaceRevision as number;
    const gateEnteredB = createDeferred<void>();
    const releaseGateThrowB = createDeferred<void>();
    let putCountB = 0;
    const putStatusesB: number[] = [];

    const storeB = new StudioStore({
      initialWorkspace: initWsB,
      initialLearningMode: false,
      transport: {
        putWorkspace: async (ws, opts) => {
          putCountB += 1;
          const r = await hostB.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace: ws,
              ...(opts?.baseRevision !== undefined ? { baseRevision: opts.baseRevision } : {}),
            },
          });
          putStatusesB.push(r.status);
          return {
            ok: r.status === 200 && r.json.ok === true,
            status: r.status,
            code: typeof r.json.code === 'string' ? r.json.code : undefined,
            workspace: r.json.workspace as ScratchWorkspaceAst | undefined,
            workspaceRevision: r.json.workspaceRevision as number | undefined,
          };
        },
        setWorkspaceGateMode: async () => {
          gateEnteredB.resolve();
          await releaseGateThrowB.promise;
          throw new Error('simulated_gate_network_exception');
        },
      },
    });
    storeB.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsB, workspaceRevision: rev0B },
    });

    storeB.updateBlockParam('prompt_pos_1', 'text', 'prompt_before_gate_throw');
    const refinePromiseB = storeB.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=gate_throw.png',
      filename: 'gate_throw.png',
    });
    await gateEnteredB.promise;

    // Concurrent B edit on sampler_1.seed while gate request is pending
    const bWs = updateBlockParam(initWsB, 'sampler_1', 'seed', 424242);
    const bPut = await hostB.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: bWs, baseRevision: rev0B },
    });
    expect(bPut.status).toBe(200);
    const revAfterB = bPut.json.workspaceRevision as number;

    releaseGateThrowB.resolve();
    expect(await refinePromiseB).toBe(false);
    expect(storeB.getSnapshot().inpaintModal.open).toBe(false);

    // Recovery conditional PUT hits 409 then 200 with 3-way merge preserving BOTH edits!
    await waitFor(() => putCountB >= 2 && storeB.getSnapshot().hostWorkspaceRevision > revAfterB);
    expect(putStatusesB).toEqual([409, 200]);
    const hostFinalB = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostAstB = hostFinalB.json.workspace as ScratchWorkspaceAst;
    expect(hostAstB.blocks.prompt_pos_1?.params.text).toBe('prompt_before_gate_throw');
    expect(hostAstB.blocks.sampler_1?.params.seed).toBe(424242);
    expect(storeB.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe('prompt_before_gate_throw');
    expect(storeB.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(424242);
    expect(storeB.getSnapshot().conflictDraft).toBeNull();
    storeB.dispose();

    // Sub-case C: Both gate AND recovery PUT fail (total outage) -> MUST preserve recoverable `conflictDraft`,
    //             and once Host recovers, `restoreConflictDraft()` commits the exact prompt onto Host!
    const hostC = mountHost({ defaultGateMode: 'auto_run' });
    const initC = await hostC.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsC = initC.json.workspace as ScratchWorkspaceAst;
    const rev0C = initC.json.workspaceRevision as number;
    let hostDown = true;

    const storeC = new StudioStore({
      initialWorkspace: initWsC,
      initialLearningMode: false,
      transport: {
        putWorkspace: async (ws, opts) => {
          if (hostDown) {
            throw new Error('simulated_total_host_outage');
          }
          const r = await hostC.request({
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
        setWorkspaceGateMode: async () => {
          throw new Error('simulated_total_host_outage_gate');
        },
      },
    });
    storeC.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsC, workspaceRevision: rev0C },
    });

    storeC.updateBlockParam('prompt_pos_1', 'text', 'prompt_survives_total_outage');
    const refineOkC = await storeC.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=gate_outage.png',
      filename: 'gate_outage.png',
    });
    expect(refineOkC).toBe(false);
    expect(storeC.getSnapshot().inpaintModal.open).toBe(false);

    // Without further typing, recovery PUT fails -> MUST populate recoverable `conflictDraft`!
    await waitFor(() => storeC.getSnapshot().conflictDraft !== null);
    expect(storeC.getSnapshot().conflictDraft?.draftWorkspace.blocks.prompt_pos_1?.params.text).toBe(
      'prompt_survives_total_outage',
    );

    // Once Host recovers, clicking restore draft persists the exact prompt onto Host!
    hostDown = false;
    expect(storeC.restoreConflictDraft()).toBe(true);
    await waitFor(
      () => storeC.getSnapshot().conflictDraft === null && storeC.getSnapshot().hostWorkspaceRevision > rev0C,
    );
    const hostFinalC = await hostC.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((hostFinalC.json.workspace as ScratchWorkspaceAst).blocks.prompt_pos_1?.params.text).toBe(
      'prompt_survives_total_outage',
    );
    storeC.dispose();
  });

  it('W3R6-05 (agent_tool workspace_updated reconciliation): merges non-overlapping local edits with Agent updates, preserves conflictDraft on same-field Agent conflict, and preserves clean Agent adopt/undo behavior', async () => {
    // Sub-case A (exact R5 repro): User edits local prompt -> before debounced PUT fires, Agent tool updates ONLY seed ->
    //             conditional PUT gets 409, reconciles 3-way, and BOTH local prompt AND Agent seed persist onto Host!
    const hostA = mountHost();
    const initA = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsA = initA.json.workspace as ScratchWorkspaceAst;
    const rev0A = initA.json.workspaceRevision as number;
    const putStatusesA: number[] = [];

    const storeA = new StudioStore({
      initialWorkspace: initWsA,
      initialLearningMode: false,
      transport: {
        putWorkspace: async (ws, opts) => {
          const r = await hostA.request({
            method: 'PUT',
            url: '/comfy-scratch/api/workspace',
            body: {
              workspace: ws,
              ...(opts?.baseRevision !== undefined ? { baseRevision: opts.baseRevision } : {}),
            },
          });
          putStatusesA.push(r.status);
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
      payload: { workspace: initWsA, workspaceRevision: rev0A },
    });

    // User types local positive prompt (debounce pending)
    storeA.updateBlockParam('prompt_pos_1', 'text', 'LOCAL_PROMPT_BEFORE_AGENT_SEED');

    // Host applies Agent tool update modifying ONLY sampler_1.seed and broadcasts `source: 'agent_tool'` SSE
    const agentWsA = updateBlockParam(initWsA, 'sampler_1', 'seed', 777777);
    const agentPutA = await hostA.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: agentWsA, baseRevision: rev0A },
    });
    expect(agentPutA.status).toBe(200);
    const rev1A = agentPutA.json.workspaceRevision as number;

    storeA.applyServerEnvelope({
      seq: 2,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: agentPutA.json.workspace,
        workspaceRevision: rev1A,
        source: 'agent_tool',
        changedBlockIds: ['sampler_1'],
        actionSummaryZh: '调整随机种子为 777777',
      },
    });

    // Wait for debounced conditional PUT to hit 409 -> 3-way merge -> 200!
    await waitFor(() => putStatusesA.length >= 2 && storeA.getSnapshot().hostWorkspaceRevision > rev1A);
    expect(putStatusesA).toEqual([409, 200]);

    const snapA = storeA.getSnapshot();
    expect(snapA.workspace.blocks.prompt_pos_1?.params.text).toBe('LOCAL_PROMPT_BEFORE_AGENT_SEED');
    expect(snapA.workspace.blocks.sampler_1?.params.seed).toBe(777777);
    expect(snapA.conflictDraft).toBeNull();
    expect(snapA.pastCount).toBeGreaterThanOrEqual(2);
    expect(snapA.undoToast?.messageZh).toMatch(/DeepSeek|合并/);

    const hostFinalA = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostAstA = hostFinalA.json.workspace as ScratchWorkspaceAst;
    expect(hostAstA.blocks.prompt_pos_1?.params.text).toBe('LOCAL_PROMPT_BEFORE_AGENT_SEED');
    expect(hostAstA.blocks.sampler_1?.params.seed).toBe(777777);
    storeA.dispose();

    // Sub-case B: Same-field conflict with Agent tool update (both edit `prompt_pos_1.text`) ->
    //             MUST adopt Agent update AND preserve user's edit in recoverable `conflictDraft`!
    const hostB = mountHost();
    const initB = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsB = initB.json.workspace as ScratchWorkspaceAst;
    const rev0B = initB.json.workspaceRevision as number;

    const storeB = new StudioStore({
      initialWorkspace: initWsB,
      initialLearningMode: false,
      transport: {
        putWorkspace: async (ws, opts) => {
          const r = await hostB.request({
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
      },
    });
    storeB.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsB, workspaceRevision: rev0B },
    });

    storeB.updateBlockParam('prompt_pos_1', 'text', 'LOCAL_CONFLICT_PROMPT');
    const agentWsB = updateBlockParam(initWsB, 'prompt_pos_1', 'text', 'AGENT_CONFLICT_PROMPT');
    const agentPutB = await hostB.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: agentWsB, baseRevision: rev0B },
    });
    const rev1B = agentPutB.json.workspaceRevision as number;
    storeB.applyServerEnvelope({
      seq: 2,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: agentPutB.json.workspace,
        workspaceRevision: rev1B,
        source: 'agent_tool',
        changedBlockIds: ['prompt_pos_1'],
        actionSummaryZh: '改写正向提示词',
      },
    });

    await waitFor(() => storeB.getSnapshot().conflictDraft !== null);
    expect(storeB.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe('AGENT_CONFLICT_PROMPT');
    expect(storeB.getSnapshot().conflictDraft?.draftWorkspace.blocks.prompt_pos_1?.params.text).toBe(
      'LOCAL_CONFLICT_PROMPT',
    );
    expect(storeB.restoreConflictDraft()).toBe(true);
    await waitFor(
      () => storeB.getSnapshot().conflictDraft === null && storeB.getSnapshot().hostWorkspaceRevision > rev1B,
    );
    const hostFinalB = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((hostFinalB.json.workspace as ScratchWorkspaceAst).blocks.prompt_pos_1?.params.text).toBe(
      'LOCAL_CONFLICT_PROMPT',
    );
    storeB.dispose();

    // Sub-case C: Clean idle canvas receiving `agent_tool` update still adopts immediately, pushes undo & shows toast!
    const hostC = mountHost();
    const initC = await hostC.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsC = initC.json.workspace as ScratchWorkspaceAst;
    const rev0C = initC.json.workspaceRevision as number;
    const storeC = new StudioStore({ initialWorkspace: initWsC, initialLearningMode: false });
    storeC.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsC, workspaceRevision: rev0C },
    });
    const agentWsC = updateBlockParam(initWsC, 'sampler_1', 'seed', 333333);
    storeC.applyServerEnvelope({
      seq: 2,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: agentWsC,
        workspaceRevision: rev0C + 1,
        source: 'agent_tool',
        changedBlockIds: ['sampler_1'],
        actionSummaryZh: '一键锁定种子',
      },
    });
    expect(storeC.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(333333);
    expect(storeC.getSnapshot().pastCount).toBe(1);
    expect(storeC.getSnapshot().undoToast?.messageZh).toContain('一键锁定种子');
    storeC.dispose();

    // Sub-case D: Uncommitted offline local edit (no syncTimer running) receiving `agent_tool` SSE ->
    //             immediately 3-way merges BOTH fields, updates Agent undo/toast, and schedules conditional PUT!
    const hostD = mountHost();
    const initD = await hostD.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsD = initD.json.workspace as ScratchWorkspaceAst;
    const rev0D = initD.json.workspaceRevision as number;
    let offlineD = true;
    const storeD = new StudioStore({
      initialWorkspace: initWsD,
      initialLearningMode: false,
      transport: {
        putWorkspace: async (ws, opts) => {
          if (offlineD) {
            throw new Error('offline_before_agent_sse');
          }
          const r = await hostD.request({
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
      },
    });
    storeD.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsD, workspaceRevision: rev0D },
    });
    storeD.updateBlockParam('prompt_pos_1', 'text', 'OFFLINE_LOCAL_PROMPT_D');
    await new Promise((r) => setTimeout(r, 260)); // Let initial offline PUT fail & clear syncTimer
    offlineD = false;

    const agentWsD = updateBlockParam(initWsD, 'sampler_1', 'seed', 666666);
    const agentPutD = await hostD.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: agentWsD, baseRevision: rev0D },
    });
    const rev1D = agentPutD.json.workspaceRevision as number;
    storeD.applyServerEnvelope({
      seq: 2,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: agentPutD.json.workspace,
        workspaceRevision: rev1D,
        source: 'agent_tool',
        changedBlockIds: ['sampler_1'],
        actionSummaryZh: '离线重连后调种子',
      },
    });
    await waitFor(() => storeD.getSnapshot().hostWorkspaceRevision > rev1D);
    expect(storeD.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe('OFFLINE_LOCAL_PROMPT_D');
    expect(storeD.getSnapshot().workspace.blocks.sampler_1?.params.seed).toBe(666666);
    expect(storeD.getSnapshot().undoToast?.messageZh).toContain('离线重连后调种子');
    const hostFinalD = await hostD.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostAstD = hostFinalD.json.workspace as ScratchWorkspaceAst;
    expect(hostAstD.blocks.prompt_pos_1?.params.text).toBe('OFFLINE_LOCAL_PROMPT_D');
    expect(hostAstD.blocks.sampler_1?.params.seed).toBe(666666);
    storeD.dispose();
  });

  it.each([false, true])('reconciles a deferred Agent update after ordinary PUT 503 (conflict=%s)', async (conflict) => {
    const host = mountHost();
    const url = '/comfy-scratch/api/workspace';
    const initial = await host.request({ method: 'GET', url });
    const workspace = initial.json.workspace as ScratchWorkspaceAst;
    const revision = initial.json.workspaceRevision as number;
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const bases: (number | undefined)[] = [];
    const store = new StudioStore({
      initialWorkspace: workspace,
      transport: {
        putWorkspace: async (next, opts) => {
          bases.push(opts?.baseRevision);
          if (bases.length === 1) {
            entered.resolve();
            await release.promise;
            return { ok: false, status: 503 };
          }
          const res = await host.request({ method: 'PUT', url, body: { workspace: next, ...opts } });
          return { ok: res.status === 200, workspace: res.json.workspace as ScratchWorkspaceAst,
            workspaceRevision: res.json.workspaceRevision as number, status: res.status };
        },
      },
    });
    try {
      store.applyServerEnvelope({ seq: 1, type: 'snapshot', timestamp: workspace.updatedAt,
        payload: { workspace, workspaceRevision: revision } });
      store.updateBlockParam('prompt_pos_1', 'text', 'local edit');
      await entered.promise;
      const remote = conflict ? updateBlockParam(workspace, 'prompt_pos_1', 'text', 'agent edit')
        : updateBlockParam(workspace, 'sampler_1', 'seed', 778899);
      const committed = await host.request({ method: 'PUT', url, body: { workspace: remote, baseRevision: revision } });
      expect(committed.status).toBe(200);
      store.applyServerEnvelope({ seq: 2, type: 'workspace_updated', timestamp: remote.updatedAt,
        payload: { workspace: committed.json.workspace, workspaceRevision: committed.json.workspaceRevision, source: 'agent_tool' } });
      release.resolve();
      if (conflict) {
        await waitFor(() => store.getSnapshot().conflictDraft !== null);
        expect(store.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe('agent edit');
        expect(store.getSnapshot().conflictDraft?.draftWorkspace.blocks.prompt_pos_1?.params.text).toBe('local edit');
        expect(bases).toEqual([revision]);
      } else {
        await waitFor(() => store.getSnapshot().hostWorkspaceRevision > revision + 1);
        const saved = (await host.request({ method: 'GET', url })).json.workspace as ScratchWorkspaceAst;
        expect(saved.blocks.sampler_1?.params.seed).toBe(778899);
        expect(saved.blocks.prompt_pos_1?.params.text).toBe('local edit');
        expect(bases).toEqual([revision, revision + 1]);
      }
    } finally {
      release.resolve();
      store.dispose();
    }
  });

  it.each([false, true])(
    'reconciles a deferred non-Agent workspace_updated after ordinary PUT 503 without spurious Agent undo toast (conflict=%s)',
    async (conflict) => {
      const host = mountHost();
      const url = '/comfy-scratch/api/workspace';
      const initial = await host.request({ method: 'GET', url });
      const workspace = initial.json.workspace as ScratchWorkspaceAst;
      const revision = initial.json.workspaceRevision as number;
      const entered = createDeferred<void>();
      const release = createDeferred<void>();
      const bases: (number | undefined)[] = [];
      const store = new StudioStore({
        initialWorkspace: workspace,
        transport: {
          putWorkspace: async (next, opts) => {
            bases.push(opts?.baseRevision);
            if (bases.length === 1) {
              entered.resolve();
              await release.promise;
              return { ok: false, status: 503 };
            }
            const res = await host.request({ method: 'PUT', url, body: { workspace: next, ...opts } });
            return {
              ok: res.status === 200,
              workspace: res.json.workspace as ScratchWorkspaceAst,
              workspaceRevision: res.json.workspaceRevision as number,
              status: res.status,
            };
          },
        },
      });
      try {
        store.applyServerEnvelope({
          seq: 1,
          type: 'snapshot',
          timestamp: workspace.updatedAt,
          payload: { workspace, workspaceRevision: revision },
        });
        store.updateBlockParam('prompt_pos_1', 'text', 'local non-agent edit');
        await entered.promise;
        const remote = conflict
          ? updateBlockParam(workspace, 'prompt_pos_1', 'text', 'remote tab edit')
          : updateBlockParam(workspace, 'sampler_1', 'seed', 665544);
        const committed = await host.request({
          method: 'PUT',
          url,
          body: { workspace: remote, baseRevision: revision },
        });
        expect(committed.status).toBe(200);
        store.applyServerEnvelope({
          seq: 2,
          type: 'workspace_updated',
          timestamp: remote.updatedAt,
          payload: {
            workspace: committed.json.workspace,
            workspaceRevision: committed.json.workspaceRevision,
            source: 'http_api',
          },
        });
        release.resolve();
        if (conflict) {
          await waitFor(() => store.getSnapshot().conflictDraft !== null);
          expect(store.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe('remote tab edit');
          expect(store.getSnapshot().conflictDraft?.draftWorkspace.blocks.prompt_pos_1?.params.text).toBe(
            'local non-agent edit',
          );
          expect(store.getSnapshot().undoToast).toBeNull();
          expect(bases).toEqual([revision]);
          expect(store.restoreConflictDraft()).toBe(true);
          await waitFor(
            () => store.getSnapshot().conflictDraft === null && store.getSnapshot().hostWorkspaceRevision > revision + 1,
          );
          const restored = (await host.request({ method: 'GET', url })).json.workspace as ScratchWorkspaceAst;
          expect(restored.blocks.prompt_pos_1?.params.text).toBe('local non-agent edit');
        } else {
          await waitFor(() => store.getSnapshot().hostWorkspaceRevision > revision + 1);
          const saved = (await host.request({ method: 'GET', url })).json.workspace as ScratchWorkspaceAst;
          expect(saved.blocks.sampler_1?.params.seed).toBe(665544);
          expect(saved.blocks.prompt_pos_1?.params.text).toBe('local non-agent edit');
          expect(store.getSnapshot().undoToast).toBeNull();
          expect(bases).toEqual([revision, revision + 1]);
        }
      } finally {
        release.resolve();
        store.dispose();
      }
    },
  );

  it('W3R6-06 (earlier PUT in flight during failed refine): reschedules latest edit B after earlier PUT A settles (200, outage draft fallback, and 409 merge) without further user input', async () => {
    // Sub-case A (exact R5 repro): Hold PUT(A) in flight -> edit B -> immediately click refine -> gate fails ->
    //             release PUT(A) 200 -> wait with zero further typing -> B MUST reach Host cleanly!
    const hostA = mountHost({ defaultGateMode: 'auto_run' });
    const initA = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsA = initA.json.workspace as ScratchWorkspaceAst;
    const rev0A = initA.json.workspaceRevision as number;

    const putAEntered = createDeferred<void>();
    const releasePutA = createDeferred<void>();
    const sentPromptsA: string[] = [];
    const sentBaseRevsA: Array<number | undefined> = [];

    const storeA = new StudioStore({
      initialWorkspace: initWsA,
      initialLearningMode: false,
      transport: {
        putWorkspace: async (ws, opts) => {
          const promptText = String(ws.blocks.prompt_pos_1?.params.text ?? '');
          sentPromptsA.push(promptText);
          sentBaseRevsA.push(opts?.baseRevision);
          if (promptText === 'PROMPT_A_INFLIGHT') {
            putAEntered.resolve();
            await releasePutA.promise;
          }
          const r = await hostA.request({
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
        setWorkspaceGateMode: async () => ({
          ok: false,
          error: 'simulated_gate_failed_while_put_a_inflight',
        }),
      },
    });
    storeA.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsA, workspaceRevision: rev0A },
    });

    // 1. Edit A and wait for PUT(A) to enter flight
    storeA.updateBlockParam('prompt_pos_1', 'text', 'PROMPT_A_INFLIGHT');
    await putAEntered.promise;

    // 2. While PUT(A) is in flight, edit B and immediately click refine -> gate fails!
    storeA.updateBlockParam('prompt_pos_1', 'text', 'PROMPT_B_LATEST_BEFORE_REFINE');
    const refineOkA = await storeA.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: '/comfy-scratch/api/media/view?filename=inflight_a.png',
      filename: 'inflight_a.png',
    });
    expect(refineOkA).toBe(false);
    expect(storeA.getSnapshot().inpaintModal.open).toBe(false);

    // 3. Release older PUT(A) to finish with 200 OK -> Store MUST reschedule & commit B without further typing!
    releasePutA.resolve();
    await waitFor(
      () =>
        sentPromptsA.includes('PROMPT_B_LATEST_BEFORE_REFINE') &&
        storeA.getSnapshot().hostWorkspaceRevision >= rev0A + 2,
      2500,
    );

    expect(sentPromptsA).toEqual(['PROMPT_A_INFLIGHT', 'PROMPT_B_LATEST_BEFORE_REFINE']);
    expect(sentBaseRevsA).toEqual([rev0A, rev0A + 1]);
    expect(storeA.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
      'PROMPT_B_LATEST_BEFORE_REFINE',
    );
    expect(storeA.getSnapshot().inpaintModal.open).toBe(false);
    expect(storeA.getSnapshot().conflictDraft).toBeNull();

    // Host authoritative value (what survives a page reload) MUST equal B!
    const hostFinalA = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((hostFinalA.json.workspace as ScratchWorkspaceAst).blocks.prompt_pos_1?.params.text).toBe(
      'PROMPT_B_LATEST_BEFORE_REFINE',
    );
    storeA.dispose();

    // Sub-case B: Earlier PUT(A) succeeds 200, then Host goes down before recovery PUT(B) ->
    //             MUST preserve recoverable `conflictDraft` for B, and restoreConflictDraft() commits B once Host recovers!
    const hostB = mountHost({ defaultGateMode: 'auto_run' });
    const initB = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsB = initB.json.workspace as ScratchWorkspaceAst;
    const rev0B = initB.json.workspaceRevision as number;
    const putBEntered = createDeferred<void>();
    const releasePutB = createDeferred<void>();
    let rejectRecoveryPutB = true;

    const storeB = new StudioStore({
      initialWorkspace: initWsB,
      initialLearningMode: false,
      transport: {
        putWorkspace: async (ws, opts) => {
          const promptText = String(ws.blocks.prompt_pos_1?.params.text ?? '');
          if (promptText === 'PROMPT_A_COMMITTED') {
            putBEntered.resolve();
            await releasePutB.promise;
          } else if (rejectRecoveryPutB) {
            return { ok: false, status: 503, error: 'simulated_recovery_put_503' };
          }
          const r = await hostB.request({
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
        setWorkspaceGateMode: async () => ({
          ok: false,
          error: 'simulated_gate_failed_outage',
        }),
      },
    });
    storeB.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsB, workspaceRevision: rev0B },
    });

    storeB.updateBlockParam('prompt_pos_1', 'text', 'PROMPT_A_COMMITTED');
    await putBEntered.promise;
    storeB.updateBlockParam('prompt_pos_1', 'text', 'PROMPT_B_DRAFT_ON_OUTAGE');
    expect(
      await storeB.sendImageToInpaintRefine({
        origin: 'stage',
        imageUrl: '/comfy-scratch/api/media/view?filename=outage_b.png',
        filename: 'outage_b.png',
      }),
    ).toBe(false);
    releasePutB.resolve();

    await waitFor(() => storeB.getSnapshot().conflictDraft !== null, 2500);
    expect(storeB.getSnapshot().conflictDraft?.draftWorkspace.blocks.prompt_pos_1?.params.text).toBe(
      'PROMPT_B_DRAFT_ON_OUTAGE',
    );
    rejectRecoveryPutB = false;
    expect(storeB.restoreConflictDraft()).toBe(true);
    await waitFor(
      () => storeB.getSnapshot().conflictDraft === null && storeB.getSnapshot().hostWorkspaceRevision >= rev0B + 2,
      2500,
    );
    const hostFinalB = await hostB.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect((hostFinalB.json.workspace as ScratchWorkspaceAst).blocks.prompt_pos_1?.params.text).toBe(
      'PROMPT_B_DRAFT_ON_OUTAGE',
    );
    storeB.dispose();

    // Sub-case C: Earlier PUT(A) gets 409 (remote changed seed=888888) while B was pending recovery after failed refine ->
    //             Store MUST reschedule B, 3-way merge B + seed=888888, and commit BOTH onto Host!
    const hostC = mountHost({ defaultGateMode: 'auto_run' });
    const initC = await hostC.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const initWsC = initC.json.workspace as ScratchWorkspaceAst;
    const rev0C = initC.json.workspaceRevision as number;
    const putCEntered = createDeferred<void>();
    const releasePutC = createDeferred<void>();

    const storeC = new StudioStore({
      initialWorkspace: initWsC,
      initialLearningMode: false,
      transport: {
        putWorkspace: async (ws, opts) => {
          const promptText = String(ws.blocks.prompt_pos_1?.params.text ?? '');
          if (promptText === 'PROMPT_A_409') {
            putCEntered.resolve();
            await releasePutC.promise;
          }
          const r = await hostC.request({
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
        setWorkspaceGateMode: async () => ({
          ok: false,
          error: 'simulated_gate_failed_409',
        }),
      },
    });
    storeC.applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: { workspace: initWsC, workspaceRevision: rev0C },
    });

    storeC.updateBlockParam('prompt_pos_1', 'text', 'PROMPT_A_409');
    await putCEntered.promise;

    // Concurrent remote edit on sampler_1.seed advances Host to rev0C + 1 before PUT(A) lands
    const remoteWsC = updateBlockParam(initWsC, 'sampler_1', 'seed', 888888);
    const remotePutC = await hostC.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: remoteWsC, baseRevision: rev0C },
    });
    expect(remotePutC.status).toBe(200);
    const revRemoteC = remotePutC.json.workspaceRevision as number;

    storeC.updateBlockParam('prompt_pos_1', 'text', 'PROMPT_B_MERGED_AFTER_409');
    expect(
      await storeC.sendImageToInpaintRefine({
        origin: 'stage',
        imageUrl: '/comfy-scratch/api/media/view?filename=conflict_409_c.png',
        filename: 'conflict_409_c.png',
      }),
    ).toBe(false);

    releasePutC.resolve();
    await waitFor(() => storeC.getSnapshot().hostWorkspaceRevision > revRemoteC, 2500);
    const hostFinalC = await hostC.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const hostAstC = hostFinalC.json.workspace as ScratchWorkspaceAst;
    expect(hostAstC.blocks.prompt_pos_1?.params.text).toBe('PROMPT_B_MERGED_AFTER_409');
    expect(hostAstC.blocks.sampler_1?.params.seed).toBe(888888);
    expect(storeC.getSnapshot().conflictDraft).toBeNull();
    storeC.dispose();
  });
});
