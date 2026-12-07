import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';
import { StudioStore, type StudioTransport } from '../src/client/store/studio-store.js';
import { buildPresetWorkspaceAst, compileWorkspaceAst } from '../src/compiler/index.js';
import {
  apply as applyHostPlugin,
  LoraHub,
  LoraHubError,
} from '../src/host/index.js';
import type { LoraCandidateCard, ModelArch, ScratchWorkspaceAst } from '../src/shared/index.js';
import { LoraHubSimulator, Rx9070XtSimulator } from '../src/simulator/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

const SYSTEM_EMOJI_RE = /[\p{Extended_Pictographic}]/u;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCard(
  id: string,
  overrides: Partial<LoraCandidateCard> & { readonly ticketExpiresAt?: string | undefined } = {},
): LoraCandidateCard {
  const base = {
    candidateId: id,
    source: 'modelscope' as const,
    title: `Trending ${id}`,
    arch: 'illustrious' as const,
    filename: `${id}.safetensors`,
    fileExtension: '.safetensors' as const,
    downloadUrl: `https://modelscope.cn/models/test/${id}.safetensors`,
    sizeBytes: 64 * 1024 * 1024,
    coverUrl: `https://modelscope.cn/models/test/${id}.jpg`,
    triggerWords: [id],
    confirmationRequired: true,
    confirmationToken: `lora_cfm_${id}`,
    ticketExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    downloadState: 'pending_confirmation' as const,
    ...overrides,
  } as LoraCandidateCard;
  if ('ticketExpiresAt' in overrides && overrides.ticketExpiresAt === undefined) {
    const copy = { ...base };
    delete (copy as { ticketExpiresAt?: string }).ticketExpiresAt;
    return copy;
  }
  return base;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('W3R-10 [P1]: Auto-arch trending reacts to workspace arch changes and never leaves stale cards or stuck isLoading', () => {
  it('clears stale auto-arch cards on preset switch when drawer is closed and fetches new arch upon reopen', async () => {
    const requestedArches: ModelArch[] = [];
    const nowMs = 1_700_000_000_000;
    const transport = {
      fetchLoraTrending: async (params: { arch: ModelArch; category: string; domesticOnly: boolean }) => {
        requestedArches.push(params.arch);
        return {
          ok: true,
          arch: params.arch,
          category: params.category,
          fromCache: false,
          cachedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + 3600_000).toISOString(),
          searchedSources: ['modelscope'],
          candidates: [
            makeCard(`card_${params.arch}`, {
              arch: params.arch,
              ticketExpiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
            }),
          ],
        };
      },
    } as unknown as StudioTransport;

    const store = new StudioStore({
      transport,
      initialWorkspace: buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'),
      now: () => nowMs,
    });

    // 1. Open drawer in auto arch (illustrious) -> loads illustrious card
    store.openLoraDrawer({ autoProbe: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(requestedArches).toEqual(['illustrious']);
    expect(store.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual([
      'card_illustrious',
    ]);
    expect(store.getSnapshot().lora.trending.loadedKey).toContain('illustrious:');

    // 2. Close drawer, then switch canvas preset to Krea 2
    store.closeLoraDrawer();
    store.applyQuickPreset('break_dimension_cinema_lighting');

    // Stale illustrious cards MUST be cleared immediately & isLoading MUST be false!
    const afterPreset = store.getSnapshot().lora.trending;
    expect(afterPreset.candidates).toEqual([]);
    expect(afterPreset.loadedKey).toBeNull();
    expect(afterPreset.isLoading).toBe(false);

    // 3. Re-open drawer -> MUST fetch krea2 trending cards automatically!
    store.openLoraDrawer({ autoProbe: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(requestedArches).toEqual(['illustrious', 'krea2']);
    expect(store.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual([
      'card_krea2',
    ]);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(false);
  });

  it('reloads open auto-arch drawer on preset switch, drops late old-arch response, and never leaves isLoading stuck true', async () => {
    const nowMs = 1_700_000_000_000;
    const req1 = createDeferred<Record<string, unknown>>();
    const req2 = createDeferred<Record<string, unknown>>();
    let callCount = 0;

    const transport = {
      fetchLoraTrending: async (params: { arch: ModelArch; category: string }) => {
        callCount += 1;
        if (callCount === 1) {
          expect(params.arch).toBe('illustrious');
          return await req1.promise;
        }
        expect(params.arch).toBe('krea2');
        return await req2.promise;
      },
    } as unknown as StudioTransport;

    const store = new StudioStore({
      transport,
      initialWorkspace: buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'),
      now: () => nowMs,
    });

    // Open drawer -> req1 (illustrious) in flight
    store.openLoraDrawer({ autoProbe: false });
    expect(store.getSnapshot().lora.trending.isLoading).toBe(true);

    // Switch preset while drawer is open and req1 is STILL in flight -> triggers req2 (krea2)
    store.applyQuickPreset('break_dimension_cinema_lighting');
    expect(callCount).toBe(2);

    // Resolve req2 (krea2) first, then resolve late req1 (illustrious)
    req2.resolve({
      ok: true,
      arch: 'krea2',
      category: 'all',
      fromCache: false,
      cachedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
      searchedSources: ['modelscope'],
      candidates: [
        makeCard('krea_fresh', {
          arch: 'krea2',
          ticketExpiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        }),
      ],
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual(['krea_fresh']);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(false);

    req1.resolve({
      ok: true,
      arch: 'illustrious',
      category: 'all',
      fromCache: false,
      cachedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
      searchedSources: ['modelscope'],
      candidates: [makeCard('stale_illustrious', { arch: 'illustrious' })],
    });
    await new Promise((r) => setTimeout(r, 0));

    // Late old-arch response MUST be discarded and isLoading MUST stay false!
    expect(store.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual(['krea_fresh']);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(false);

    // Also test closing drawer during an in-flight request + switching arch -> no new fetch, isLoading MUST NOT stay stuck true!
    const req3 = createDeferred<Record<string, unknown>>();
    let req3Started = false;
    const store2 = new StudioStore({
      transport: {
        fetchLoraTrending: async () => {
          req3Started = true;
          return await req3.promise;
        },
      } as unknown as StudioTransport,
      initialWorkspace: buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'),
      now: () => nowMs,
    });
    store2.openLoraDrawer({ autoProbe: false });
    expect(req3Started).toBe(true);
    expect(store2.getSnapshot().lora.trending.isLoading).toBe(true);
    store2.closeLoraDrawer();
    store2.applyQuickPreset('break_dimension_cinema_lighting');
    expect(store2.getSnapshot().lora.trending.isLoading).toBe(false);
    req3.resolve({ ok: true, candidates: [makeCard('should_drop')] });
    await new Promise((r) => setTimeout(r, 0));
    expect(store2.getSnapshot().lora.trending.isLoading).toBe(false);
    expect(store2.getSnapshot().lora.trending.candidates).toEqual([]);
  });

  it('W3R-10: routes preset 409, custom preset 409, Host SSE, and Agent SSE arch replacements through unified clearing/reload and drops late old-arch responses', async () => {
    const nowMs = 1_700_000_000_000;
    const inflightByArch: Array<{
      readonly arch: ModelArch;
      readonly deferred: ReturnType<typeof createDeferred<Record<string, unknown>>>;
    }> = [];

    const kreaWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const illustriousWs = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');

    const transport = {
      fetchLoraTrending: async (params: { arch: ModelArch; category: string }) => {
        const d = createDeferred<Record<string, unknown>>();
        inflightByArch.push({ arch: params.arch, deferred: d });
        return await d.promise;
      },
      applyPreset: async (presetId: string) =>
        presetId === 'custom_stale_id'
          ? {
              ok: false,
              status: 409,
              code: 'E_WORKSPACE_REVISION_CONFLICT',
              workspace: illustriousWs,
              workspaceRevision: 6,
            }
          : {
              ok: false,
              status: 409,
              code: 'E_WORKSPACE_REVISION_CONFLICT',
              workspace: kreaWs,
              workspaceRevision: 5,
            },
    } as unknown as StudioTransport;

    const makeOkTrending = (arch: ModelArch, cardId: string) => ({
      ok: true,
      arch,
      category: 'all',
      fromCache: false,
      cachedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
      searchedSources: ['modelscope'],
      candidates: [
        makeCard(cardId, {
          arch,
          ticketExpiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        }),
      ],
    });

    const store = new StudioStore({
      transport,
      initialWorkspace: illustriousWs,
      now: () => nowMs,
    });
    // Seed a custom preset so `applyCustomPreset('custom_stale_id')` executes the real Host call + 409 fallback
    store.applyServerEnvelope({
      seq: 1,
      type: 'presets_updated',
      timestamp: new Date().toISOString(),
      payload: {
        customPresets: [
          {
            presetId: 'custom_stale_id',
            labelZh: '测试自定义预设',
            createdAt: new Date(nowMs).toISOString(),
            updatedAt: new Date(nowMs).toISOString(),
            workspace: kreaWs,
          },
        ],
      },
    });

    // 0. Open drawer -> loads initial illustrious card
    store.openLoraDrawer({ autoProbe: false });
    expect(inflightByArch).toHaveLength(1);
    expect(inflightByArch[0]!.arch).toBe('illustrious');
    inflightByArch[0]!.deferred.resolve(makeOkTrending('illustrious', 'init_illus'));
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual(['init_illus']);

    // 1. Built-in preset 409 replaces canvas with krea2 (from Host 409 payload!)
    store.applyQuickPreset('delicate_brush_anime_wallpaper');
    await new Promise((r) => setTimeout(r, 0));
    // Immediately cleared old cards & kicked off new krea2 fetch!
    expect(store.getSnapshot().lora.trending.candidates).toEqual([]);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(true);
    expect(inflightByArch).toHaveLength(2);
    expect(inflightByArch[1]!.arch).toBe('krea2');
    const reqPreset409 = inflightByArch[1]!;

    // 2. Custom preset 409 replaces canvas back to illustrious BEFORE krea2 resolves!
    expect(store.applyCustomPreset('custom_stale_id')).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getSnapshot().lora.trending.candidates).toEqual([]);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(true);
    expect(inflightByArch).toHaveLength(3);
    expect(inflightByArch[2]!.arch).toBe('illustrious');
    const reqCustom409 = inflightByArch[2]!;

    // Resolve custom-409 illustrious first, then late preset-409 krea2 -> late response MUST be dropped!
    reqCustom409.deferred.resolve(makeOkTrending('illustrious', 'fresh_custom409_illus'));
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual([
      'fresh_custom409_illus',
    ]);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(false);

    reqPreset409.deferred.resolve(makeOkTrending('krea2', 'late_stale_krea2'));
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual([
      'fresh_custom409_illus',
    ]);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(false);

    // 3. Host HTTP SSE workspace_updated switches arch to krea2 while drawer is open!
    store.applyServerEnvelope({
      seq: 10,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: kreaWs,
        workspaceRevision: 7,
        source: 'http_api',
      },
    });
    expect(store.getSnapshot().lora.trending.candidates).toEqual([]);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(true);
    expect(inflightByArch).toHaveLength(4);
    expect(inflightByArch[3]!.arch).toBe('krea2');
    const reqHostSse = inflightByArch[3]!;

    // 4. Agent SSE workspace_updated (`source: 'agent_tool'`) switches arch to illustrious while reqHostSse is still in flight!
    store.applyServerEnvelope({
      seq: 11,
      type: 'workspace_updated',
      timestamp: new Date().toISOString(),
      payload: {
        workspace: illustriousWs,
        workspaceRevision: 8,
        source: 'agent_tool',
      },
    });
    expect(store.getSnapshot().lora.trending.candidates).toEqual([]);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(true);
    expect(inflightByArch).toHaveLength(5);
    expect(inflightByArch[4]!.arch).toBe('illustrious');
    const reqAgentSse = inflightByArch[4]!;

    reqAgentSse.deferred.resolve(makeOkTrending('illustrious', 'fresh_agent_illus'));
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual([
      'fresh_agent_illus',
    ]);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(false);

    // Late Host SSE krea2 response MUST NOT restore old cards or leave isLoading stuck!
    reqHostSse.deferred.resolve(makeOkTrending('krea2', 'late_host_sse_krea2'));
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual([
      'fresh_agent_illus',
    ]);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(false);
    store.dispose();
  });
});

describe('W3R-12 [P2]: LoraHub cold-cache coalescing, mid-flight caller-1 abort isolation & empty/failed forceRefresh cooldown', () => {
  it('coalesces two concurrent cold-cache normal reads into 1 upstream query and survives caller-1 mid-flight abort with caller-3 joining', async () => {
    const root = await makeTempDir('w3r12-hub-');
    const sim = new LoraHubSimulator();
    await sim.start();
    cleanups.push(() => sim.stop());

    let nowMs = 1_700_000_000_000;
    const hub = new LoraHub({
      settings: { comfySharedDir: root, proxyUrl: '', civitaiApiKey: '', hfToken: '' },
      endpoints: sim.getEndpoints(),
      trendingCacheFilePath: path.join(root, 'trending.json'),
      trendingForceRefreshMinIntervalMs: 30_000,
      now: () => nowMs,
    });

    // 1. Two concurrent COLD-CACHE normal reads (`forceRefresh` omitted!) -> MUST coalesce to 1 upstream call!
    const coldEntered = createDeferred<void>();
    const coldRelease = createDeferred<void>();
    const origSearchSources = (
      hub as unknown as { searchSources: (...args: unknown[]) => Promise<unknown> }
    ).searchSources.bind(hub);

    let searchCount = 0;
    const spy = vi
      .spyOn(
        hub as unknown as { searchSources: (...args: unknown[]) => Promise<unknown> },
        'searchSources',
      )
      .mockImplementation(async (...args: unknown[]) => {
        searchCount += 1;
        if (searchCount === 1) {
          coldEntered.resolve();
          await coldRelease.promise;
        }
        return await origSearchSources(...args);
      });

    const pNormal1 = hub.getTrendingFeed({
      arch: 'illustrious',
      category: 'character',
      domesticOnly: true,
    });
    const pNormal2 = hub.getTrendingFeed({
      arch: 'illustrious',
      category: 'character',
      domesticOnly: true,
    });

    await coldEntered.promise;
    coldRelease.resolve();
    const [res1, res2] = await Promise.all([pNormal1, pNormal2]);
    expect(searchCount).toBe(1);
    expect(res1.candidates.length).toBeGreaterThan(0);
    expect(res2.candidates[0]!.confirmationToken).not.toBe(res1.candidates[0]!.confirmationToken);

    // 2. Caller 1 starts a slow fetch (different category 'style'), Caller 2 joins,
    //    Caller 1 aborts MID-FLIGHT, Caller 3 joins while still pending -> total upstream calls MUST stay +1 (not +2)!
    const abortEntered = createDeferred<void>();
    const abortRelease = createDeferred<void>();
    spy.mockImplementation(async (...args: unknown[]) => {
      searchCount += 1;
      abortEntered.resolve();
      await abortRelease.promise;
      return await origSearchSources(...args);
    });

    const ac1 = new AbortController();
    const pCaller1 = hub.getTrendingFeed({
      arch: 'illustrious',
      category: 'style',
      domesticOnly: true,
      signal: ac1.signal,
    });
    await abortEntered.promise;
    expect(searchCount).toBe(2);

    const pCaller2 = hub.getTrendingFeed({
      arch: 'illustrious',
      category: 'style',
      domesticOnly: true,
    });

    // Abort caller 1 MID-FLIGHT while upstream searchSources is still blocked!
    ac1.abort(new Error('caller1_cancelled_mid_flight'));
    await expect(pCaller1).rejects.toThrow(/caller1_cancelled_mid_flight|abort/i);

    // Caller 3 joins AFTER caller 1 aborted while underlying task is STILL running -> MUST reuse the same in-flight task!
    const pCaller3 = hub.getTrendingFeed({
      arch: 'illustrious',
      category: 'style',
      domesticOnly: true,
    });

    abortRelease.resolve();
    const [r2, r3] = await Promise.all([pCaller2, pCaller3]);
    expect(searchCount).toBe(2);
    expect(r2.candidates.length).toBeGreaterThan(0);
    expect(r3.candidates.length).toBeGreaterThan(0);
    expect(r2.candidates[0]!.confirmationToken).not.toBe(r3.candidates[0]!.confirmationToken);

    // 3. forceRefresh cooldown MUST still block repeated upstream hammering when cache is empty / previous fetch failed!
    spy.mockImplementationOnce(async () => {
      searchCount += 1;
      throw new Error('upstream_503_outage');
    });
    await expect(
      hub.getTrendingFeed({
        arch: 'krea2',
        category: 'character',
        domesticOnly: true,
        forceRefresh: true,
      }),
    ).rejects.toThrow('upstream_503_outage');
    expect(searchCount).toBe(3);

    // Within 30s cooldown with EMPTY cache -> MUST reject with 429 E_LORA_TRENDING_COOLDOWN without hitting upstream again!
    nowMs += 5_000;
    await expect(
      hub.getTrendingFeed({
        arch: 'krea2',
        category: 'character',
        domesticOnly: true,
        forceRefresh: true,
      }),
    ).rejects.toMatchObject({
      code: 'E_LORA_TRENDING_COOLDOWN',
      status: 429,
    } satisfies Partial<LoraHubError>);
    expect(searchCount).toBe(3);

    // After cooldown expires (> 30s) -> upstream fetch is permitted again!
    nowMs += 31_000;
    spy.mockImplementationOnce(async (...args: unknown[]) => {
      searchCount += 1;
      return await origSearchSources(...args);
    });
    const recovered = await hub.getTrendingFeed({
      arch: 'krea2',
      category: 'character',
      domesticOnly: true,
      forceRefresh: true,
    });
    expect(searchCount).toBe(4);
    expect(recovered.fromCache).toBe(false);
  });
});

describe('W3R-13 [P2]: Dynamic compiler & tool diagnostics strip emojis from block titles (e.g. VAE 🔒)', () => {
  it('strips lock emoji from VAE block title in unknown-slot compile diagnostics and comfy_generate_submit tool output', async () => {
    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const vaeBlock = Object.values(ws.blocks).find((b) => b.kind === 'vae_unified_codec');
    expect(vaeBlock).toBeDefined();

    // Attach an unknown input slot onto `vae_unified_codec` (whose catalog titleZh contains `🔒`)
    const brokenWs: ScratchWorkspaceAst = {
      ...ws,
      blocks: {
        ...ws.blocks,
        [vaeBlock!.id]: {
          ...vaeBlock!,
          inputs: {
            ...vaeBlock!.inputs,
            nonexistent_slot_probe: 'prompt_pos_1',
          },
        },
      },
    };

    const compiled = compileWorkspaceAst(brokenWs);
    expect(compiled.ok).toBe(false);
    const slotDiag = compiled.diagnostics.find(
      (d) => d.code === 'E_SLOT_TYPE_MISMATCH' && d.blockId === vaeBlock!.id,
    );
    expect(slotDiag).toBeDefined();
    expect(slotDiag!.messageZh).toContain('统一 VAE 编解码 (Tiled 512/64)');
    expect(slotDiag!.messageZh).not.toContain('🔒');
    expect(SYSTEM_EMOJI_RE.test(slotDiag!.messageZh)).toBe(false);
    expect(SYSTEM_EMOJI_RE.test(compiled.summaryZh)).toBe(false);

    // Verify real Agent tool `comfy_generate_submit` also returns emoji-free VAE diagnostic!
    const root = await makeTempDir('w3r13-tools-');
    const tools = new Map<string, ToolDefinition>();
    let webRoute: WebRoute | undefined;
    const effects: Array<() => unknown> = [];
    const ctx = {
      webServer: {
        register(r: WebRoute) {
          webRoute = r;
          return () => {};
        },
      },
      connection: { requestRejection: () => undefined },
      tools: {
        register(def: ToolDefinition) {
          tools.set(def.name, def);
          return () => {};
        },
      },
      get: () => undefined,
      on: () => () => {},
      effect(fn: () => (() => unknown) | void) {
        const c = fn();
        if (c) effects.push(c);
      },
    };
    const sim = new Rx9070XtSimulator({ stepIntervalMs: 30 });
    applyHostPlugin(
      ctx as unknown as Context,
      { simulatorMode: 'rx9070xt_twin', defaultGateMode: 'auto_run' },
      { runtimeTempDir: path.join(root, 'rt'), simulator: sim },
    );
    cleanups.push(async () => {
      while (effects.length > 0) {
        const fn = effects.pop();
        if (fn) await Promise.resolve(fn()).catch(() => {});
      }
      await sim.stop().catch(() => {});
    });

    // Install broken VAE workspace into Host via PUT /api/workspace
    const putBody = JSON.stringify({ workspace: brokenWs });
    const putReq = Object.assign(Readable.from([putBody]), {
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      socket: { encrypted: false },
    });
    const putRes = { statusCode: 0, setHeader() {}, end() {} };
    await webRoute!.handler(putReq as unknown as IncomingMessage, putRes as unknown as ServerResponse);
    expect(putRes.statusCode).toBe(200);

    const generateTool = tools.get('comfy_generate_submit');
    expect(generateTool).toBeDefined();
    const res = (await generateTool!.execute({}, { signal: new AbortController().signal })) as {
      readonly ok: boolean;
      readonly status: string;
      readonly diagnostics: readonly { readonly code: string; readonly messageZh: string }[];
      readonly messageZh: string;
    };
    expect(res.ok).toBe(false);
    expect(res.status).toBe('blocked_by_guardrails');
    const toolSlotDiag = res.diagnostics.find((d) => d.code === 'E_SLOT_TYPE_MISMATCH');
    expect(toolSlotDiag).toBeDefined();
    expect(toolSlotDiag!.messageZh).toContain('统一 VAE 编解码 (Tiled 512/64)');
    expect(toolSlotDiag!.messageZh).not.toContain('🔒');
    for (const d of res.diagnostics) {
      expect(SYSTEM_EMOJI_RE.test(d.messageZh)).toBe(false);
    }
    expect(SYSTEM_EMOJI_RE.test(res.messageZh)).toBe(false);
  });
});

describe('W3R-15 [P2]: Trending tickets with missing or unparseable ticketExpiresAt are treated as expired and auto-renewed', () => {
  it('rejects confirmation and auto-renews when ticketExpiresAt is missing or unparseable', async () => {
    const nowMs = 1_700_000_000_000;

    for (const badExpiry of [undefined, 'not-a-valid-iso-date', '   '] as const) {
      let fetchCount = 0;
      const transport = {
        fetchLoraTrending: async () => {
          fetchCount += 1;
          return {
            ok: true,
            arch: 'illustrious',
            category: 'all',
            fromCache: false,
            cachedAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(nowMs + 6 * 60 * 60_000).toISOString(),
            searchedSources: ['modelscope'],
            candidates: [
              makeCard('char_missing_ttl', {
                confirmationToken: fetchCount === 1 ? 'lora_cfm_bad_ttl' : 'lora_cfm_renewed_ok',
                ticketExpiresAt:
                  fetchCount === 1 ? badExpiry : new Date(nowMs + 30 * 60_000).toISOString(),
              }),
            ],
          };
        },
      } as unknown as StudioTransport;

      const store = new StudioStore({
        transport,
        initialWorkspace: buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'),
        now: () => nowMs,
      });

      store.openLoraDrawer({ autoProbe: false });
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchCount).toBe(1);
      expect(store.getSnapshot().lora.trending.candidates[0]!.confirmationToken).toBe(
        'lora_cfm_bad_ttl',
      );

      // Opening confirmation MUST reject card with missing/unparseable ticketExpiresAt & trigger renewal!
      expect(store.openTrendingConfirmTicket('char_missing_ttl')).toBe(false);
      expect(store.getSnapshot().lora.confirmingCandidateId).toBeNull();
      expect(store.getSnapshot().lora.lastErrorZh).toContain('自动续签');

      await new Promise((r) => setTimeout(r, 0));
      expect(fetchCount).toBe(2);
      expect(store.getSnapshot().lora.trending.candidates[0]!.confirmationToken).toBe(
        'lora_cfm_renewed_ok',
      );

      // Now renewed card with valid TTL opens confirmation cleanly!
      expect(store.openTrendingConfirmTicket('char_missing_ttl')).toBe(true);
      expect(store.getSnapshot().lora.confirmingCandidateId).toBe('char_missing_ttl');
    }
  });
});
