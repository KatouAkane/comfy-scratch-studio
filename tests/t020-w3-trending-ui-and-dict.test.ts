import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoraHub } from '../src/host/lora-hub.js';
import { LoraHubSimulator } from '../src/simulator/index.js';
import {
  ComfyScratchWorkbench,
  StudioStore,
  getActiveChainIds,
  type StudioTransport,
} from '../src/client/index.js';
import { resolveDanbooruEnterAction } from '../src/client/scratch/DanbooruTagEditor.js';
import { compileWorkspaceAst } from '../src/compiler/index.js';
import {
  DANBOORU_BILINGUAL_ENTRIES,
  buildPresetWorkspaceAst,
  suggestDanbooruTagsForInput,
  translateZhInputToDanbooruTag,
  type LoraCandidateCard,
} from '../src/shared/index.js';

let root = '';

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 't020-w3-g3-'));
});

afterEach(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true }).catch(() => {});
    root = '';
  }
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCard(id: string, extra: Partial<LoraCandidateCard> = {}): LoraCandidateCard {
  return {
    candidateId: id,
    source: 'modelscope',
    title: `Card ${id}`,
    arch: 'illustrious',
    coverUrl: '',
    triggerWords: ['tw'],
    sizeBytes: 64 * 1024 * 1024,
    downloadUrl: `https://example.invalid/${id}.safetensors`,
    filename: `${id}.safetensors`,
    confirmationToken: `lora_cfm_${id}`,
    ...extra,
  } as LoraCandidateCard;
}

describe('W3-07 [P1]: Trending feed full-scope & request-sequence race protection', () => {
  it('clears stale cards on filter switch and drops slow earlier success AND error responses for prior arch/domestic scopes', async () => {
    const inFlight = new Map<string, ReturnType<typeof deferred<Record<string, unknown>>>>();
    const transport = {
      fetchLoraTrending: (params: { arch: string; category: string; domesticOnly: boolean }) => {
        const key = `${params.arch}:${params.category}:${params.domesticOnly ? 'cn' : 'all'}`;
        const gate = deferred<Record<string, unknown>>();
        inFlight.set(key, gate);
        return gate.promise;
      },
    } as unknown as StudioTransport;

    const store = new StudioStore({
      transport,
      initialWorkspace: buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'),
    });

    // 1. Start request for `illustrious:character:all`
    store.openLoraDrawer({ autoProbe: false });
    expect(inFlight.has('illustrious:character:all')).toBe(true);

    // 2. Rapidly switch archFilter to `krea2` (same category = `character`!)
    store.setLoraArchFilter('krea2');
    expect(store.getSnapshot().lora.trending.candidates).toEqual([]);
    expect(inFlight.has('krea2:character:all')).toBe(true);

    // 3. `krea2` finishes first
    inFlight.get('krea2:character:all')!.resolve({
      ok: true,
      arch: 'krea2',
      category: 'character',
      candidates: [makeCard('krea_new', { arch: 'krea2' })],
      searchedSources: ['modelscope'],
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual(['krea_new']);
    expect(store.getSnapshot().lora.trending.isLoading).toBe(false);

    // 4. Slow earlier `illustrious` response resolves AFTER `krea2` -> MUST be dropped!
    inFlight.get('illustrious:character:all')!.resolve({
      ok: true,
      arch: 'illustrious',
      category: 'character',
      candidates: [makeCard('illu_stale', { arch: 'illustrious' })],
      searchedSources: ['modelscope'],
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getSnapshot().lora.trending.candidates.map((c) => c.candidateId)).toEqual(['krea_new']);

    // 5. Switch domesticOnly -> true (clears old cards immediately), then old domesticOnly=false throws an error
    store.setLoraDomesticOnly(true);
    expect(store.getSnapshot().lora.trending.candidates).toEqual([]);
    const cnGate = inFlight.get('krea2:character:cn')!;
    store.setLoraDomesticOnly(false);
    const allGate2 = inFlight.get('krea2:character:all')!;
    allGate2.resolve({
      ok: true,
      arch: 'krea2',
      category: 'character',
      candidates: [makeCard('krea_all_fresh', { arch: 'krea2' })],
      searchedSources: ['modelscope'],
    });
    await new Promise((r) => setTimeout(r, 0));

    // Late rejection from `krea2:character:cn` MUST NOT clobber `lastErrorZh`, `isLoading`, or `candidates`!
    cnGate.reject(new Error('network timeout'));
    await new Promise((r) => setTimeout(r, 0));
    const finalTrending = store.getSnapshot().lora.trending;
    expect(finalTrending.candidates.map((c) => c.candidateId)).toEqual(['krea_all_fresh']);
    expect(finalTrending.lastErrorZh).toBeNull();
    expect(finalTrending.isLoading).toBe(false);
  });
});

describe('W3-10 [P2]: Host getTrendingFeed in-flight coalescing & forceRefresh cooldown', () => {
  it('coalesces concurrent same-scope refreshes into one upstream query and throttles rapid forceRefresh calls', async () => {
    const sim = new LoraHubSimulator();
    await sim.start();
    try {
      let nowMs = 1_700_000_000_000;
      const hub = new LoraHub({
        settings: { comfySharedDir: root, proxyUrl: '', civitaiApiKey: '', hfToken: '' },
        endpoints: sim.getEndpoints(),
        trendingCacheFilePath: path.join(root, 'trending.json'),
        trendingForceRefreshMinIntervalMs: 30_000,
        now: () => nowMs,
      });

      const searchSpy = vi.spyOn(
        hub as unknown as { searchSources: (...args: unknown[]) => Promise<unknown> },
        'searchSources',
      );

      // 3 concurrent forceRefresh requests for the SAME scope -> ONLY 1 upstream searchSources call!
      const ac = new AbortController();
      const [r1, r2, r3] = await Promise.all([
        hub.getTrendingFeed({ arch: 'illustrious', category: 'character', domesticOnly: true, forceRefresh: true }),
        hub.getTrendingFeed({ arch: 'illustrious', category: 'character', domesticOnly: true, forceRefresh: true }),
        hub.getTrendingFeed({ arch: 'illustrious', category: 'character', domesticOnly: true, forceRefresh: true }),
      ]);
      expect(searchSpy).toHaveBeenCalledTimes(1);
      expect(r1.candidates.length).toBeGreaterThan(0);
      expect(r2.candidates[0]!.confirmationToken).not.toBe(r1.candidates[0]!.confirmationToken);
      expect(r3.candidates[0]!.confirmationToken).not.toBe(r2.candidates[0]!.confirmationToken);

      // Rapid follow-up forceRefresh within 30s cooldown serves from cache (no 2nd upstream call)
      nowMs += 5_000;
      const throttled = await hub.getTrendingFeed({
        arch: 'illustrious',
        category: 'character',
        domesticOnly: true,
        forceRefresh: true,
      });
      expect(throttled.fromCache).toBe(true);
      expect(searchSpy).toHaveBeenCalledTimes(1);

      // After cooldown window passes (> 30s), forceRefresh triggers upstream fetch again
      nowMs += 31_000;
      const refreshed = await hub.getTrendingFeed({
        arch: 'illustrious',
        category: 'character',
        domesticOnly: true,
        forceRefresh: true,
      });
      expect(refreshed.fromCache).toBe(false);
      expect(searchSpy).toHaveBeenCalledTimes(2);

      // Aborted signal rejects cleanly
      ac.abort();
      await expect(
        hub.getTrendingFeed({ arch: 'illustrious', category: 'character', domesticOnly: true, signal: ac.signal }),
      ).rejects.toThrow(/aborted/i);
    } finally {
      await sim.stop();
    }
  });
});

describe('W3-11 [P2]: Client trending cache respects feed expiry and 30-min ticket TTL renewal', () => {
  it('refuses to open confirmation with an expired ticket and automatically renews metadata & tickets', async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;
    const transport = {
      fetchLoraTrending: async () => {
        fetchCount += 1;
        return {
          ok: true,
          arch: 'illustrious',
          category: 'character',
          fromCache: fetchCount > 1,
          cachedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + 6 * 60 * 60_000).toISOString(),
          searchedSources: ['modelscope'],
          candidates: [
            makeCard('char_ttl', {
              confirmationToken: `lora_cfm_v${fetchCount}`,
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

    store.openLoraDrawer({ autoProbe: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchCount).toBe(1);
    expect(store.getSnapshot().lora.trending.candidates[0]!.confirmationToken).toBe('lora_cfm_v1');

    // Within TTL (10 min later): cache stays fresh and confirm ticket opens cleanly
    nowMs += 10 * 60_000;
    expect(await store.refreshLoraTrending()).toBe(true);
    expect(fetchCount).toBe(1);
    expect(store.openTrendingConfirmTicket('char_ttl')).toBe(true);
    expect(store.getSnapshot().lora.confirmingCandidateId).toBe('char_ttl');
    store.openLoraConfirmTicket(null);

    // Advance past 30-min ticket TTL (while 6h feed expiresAt is still hours away!)
    nowMs += 25 * 60_000;
    // Opening confirmation MUST reject expired ticket & auto-renew metadata in background!
    expect(store.openTrendingConfirmTicket('char_ttl')).toBe(false);
    expect(store.getSnapshot().lora.confirmingCandidateId).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchCount).toBe(2);
    expect(store.getSnapshot().lora.trending.candidates[0]!.confirmationToken).toBe('lora_cfm_v2');

    // Now user inspects renewed card and opens confirmation with fresh v2 token
    expect(store.openTrendingConfirmTicket('char_ttl')).toBe(true);
    expect(store.getSnapshot().lora.confirmingCandidateId).toBe('char_ttl');
    expect(
      store.getSnapshot().lora.candidates.find((c) => c.candidateId === 'char_ttl')?.confirmationToken,
    ).toBe('lora_cfm_v2');
  });
});

describe('W3-14, W3-15 & W3-19 [P2]: Zero compiler emojis in UI, combobox user navigation, and nurse uniform tag', () => {
  it('W3-14: emits zero system emojis in compiled summaries, guardrail diagnostics, and rendered UI', () => {
    const baseWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const okCompiled = compileWorkspaceAst(baseWs);
    expect(okCompiled.summaryZh).not.toMatch(/\p{Extended_Pictographic}/u);

    // Remove VAE block -> triggers E_RX9070_VAE_TILE_UNSAFE
    const store = new StudioStore({ initialWorkspace: baseWs, initialLearningMode: false });
    const vaeId = getActiveChainIds(baseWs).find((id) => baseWs.blocks[id]?.kind === 'vae_unified_codec')!;
    store.removeBlock(vaeId);
    const snap = store.getSnapshot();
    expect(snap.compiled.diagnostics.some((d) => d.code === 'E_RX9070_VAE_TILE_UNSAFE')).toBe(true);
    for (const d of snap.compiled.diagnostics) {
      expect(d.messageZh).not.toMatch(/\p{Extended_Pictographic}/u);
      expect(d.remediationZh).not.toMatch(/\p{Extended_Pictographic}/u);
    }

    // Add ControlNet with illegal `.ckpt` -> triggers guardrails.ts:743 remediation
    store.addBlockAfter('controlnet_guidance', baseWs.rootHatId);
    const cnId = getActiveChainIds(store.getSnapshot().workspace).find(
      (id) => store.getSnapshot().workspace.blocks[id]?.kind === 'controlnet_guidance',
    )!;
    store.updateBlockParam(cnId, 'controlNetName', 'bad.ckpt');
    for (const d of store.getSnapshot().compiled.diagnostics) {
      expect(d.messageZh).not.toMatch(/\p{Extended_Pictographic}/u);
      expect(d.remediationZh).not.toMatch(/\p{Extended_Pictographic}/u);
    }

    // Render full workbench with active BLOCK diagnostics -> ZERO pictographic emojis anywhere in HTML!
    const html = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store }),
    );
    expect(html).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it('W3-15: honors user-navigated combobox selection even when draft has an exact dictionary hit', () => {
    const suggestions = suggestDanbooruTagsForInput('马尾');
    const highPonytail = suggestions.find((e) => e.en === 'high ponytail')!;
    expect(highPonytail).toBeTruthy();

    // Auto-preselected (user did NOT arrow down): exact draft `"马尾"` commits `"马尾"` -> `ponytail`
    const autoRes = resolveDanbooruEnterAction({
      draft: '马尾',
      pickedSuggestion: highPonytail,
      userNavigatedSuggest: false,
    });
    expect(autoRes).toEqual({ kind: 'commit', raw: '马尾' });

    // User arrowed down to `"高马尾"` (`userNavigatedSuggest: true`): Enter picks `high ponytail`!
    const navRes = resolveDanbooruEnterAction({
      draft: '马尾',
      pickedSuggestion: highPonytail,
      userNavigatedSuggest: true,
    });
    expect(navRes).toEqual({ kind: 'pick', entry: highPonytail });

    // Partial non-exact draft (`"高马"`) with auto-preselected top hit picks that suggestion
    const partialRes = resolveDanbooruEnterAction({
      draft: '高马',
      pickedSuggestion: highPonytail,
      userNavigatedSuggest: false,
    });
    expect(partialRes).toEqual({ kind: 'pick', entry: highPonytail });
  });

  it('W3-19: separates 护士服 (outfit: nurse uniform) from 护士 (character_trait: nurse)', () => {
    const outfitRes = translateZhInputToDanbooruTag('护士服');
    expect(outfitRes).toEqual({ enTag: 'nurse uniform', zhLabel: '护士服', translated: true });

    const roleRes = translateZhInputToDanbooruTag('护士');
    expect(roleRes).toEqual({ enTag: 'nurse', zhLabel: '护士', translated: true });

    const nurseEntry = DANBOORU_BILINGUAL_ENTRIES.find((e) => e.en === 'nurse')!;
    const uniformEntry = DANBOORU_BILINGUAL_ENTRIES.find((e) => e.en === 'nurse uniform')!;
    expect(nurseEntry.category).toBe('character_trait');
    expect(nurseEntry.aliasesZh ?? []).not.toContain('护士服');
    expect(uniformEntry.category).toBe('outfit');
  });
});
