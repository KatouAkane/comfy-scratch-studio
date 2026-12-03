import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { compileWorkspaceAst } from '../src/compiler/index.js';
import {
  ComfyScratchWorkbench,
  ComfyToolViewCard,
  LoraSearchDrawer,
  StudioStore,
} from '../src/client/index.js';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';
import * as hostPlugin from '../src/host/index.js';
import {
  assertSafetensorsFilename,
  LoraHub,
  LoraHubError,
  mountLoraIntoWorkspace,
  verifySafetensorsFile,
} from '../src/host/lora-hub.js';
import {
  buildPresetWorkspaceAst,
  type LoraDownloadResultPayload,
  type LoraSearchResultPayload,
  type SseEventEnvelope,
} from '../src/shared/index.js';
import {
  createValidSafetensorsBuffer,
  DEFAULT_SIMULATED_LORA_ITEMS,
  LoraHubSimulator,
  parsePngHeader,
} from '../src/simulator/index.js';

interface MockResCapture {
  statusCode: number;
  headers: Record<string, string>;
  chunks: Buffer[];
  writableEnded: boolean;
  setHeader(key: string, value: string): void;
  flushHeaders(): void;
  write(chunk: string | Buffer): boolean;
  end(chunk?: string | Buffer): void;
  text(): string;
  buffer(): Buffer;
  json<T = Record<string, unknown>>(): T;
}

function createMockResponse(): MockResCapture {
  const res: MockResCapture = {
    statusCode: 200,
    headers: {},
    chunks: [],
    writableEnded: false,
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = String(value);
    },
    flushHeaders() {},
    write(chunk) {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) {
        this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      }
      this.writableEnded = true;
    },
    buffer() {
      return Buffer.concat(this.chunks);
    },
    text() {
      return this.buffer().toString('utf8');
    },
    json<T = Record<string, unknown>>() {
      return JSON.parse(this.text()) as T;
    },
  };
  return res;
}

function createMockRequest(
  method: string,
  url: string,
  headers: IncomingHttpHeaders = {},
  body?: unknown,
): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage;
  emitter.method = method;
  emitter.url = url;
  emitter.headers = headers;
  const serialized = body === undefined ? '' : JSON.stringify(body);
  (emitter as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
    if (serialized.length > 0) {
      yield Buffer.from(serialized, 'utf8');
    }
  };
  return emitter;
}

function parseSseEnvelopes(rawText: string): SseEventEnvelope[] {
  const envelopes: SseEventEnvelope[] = [];
  for (const frame of rawText.split('\n\n')) {
    const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
    if (dataLine) {
      envelopes.push(JSON.parse(dataLine.slice(6)) as SseEventEnvelope);
    }
  }
  return envelopes;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
});

async function createLoraHostHarness(options?: {
  readonly overseasBlocked?: boolean;
  readonly proxyUrl?: string;
  readonly probeTimeoutMs?: number;
  readonly items?: typeof DEFAULT_SIMULATED_LORA_ITEMS;
}) {
  const tempSharedDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-lora-shared-'));
  const loraSim = new LoraHubSimulator({
    overseasBlocked: options?.overseasBlocked ?? true,
    overseasTimeoutDelayMs: (options?.probeTimeoutMs ?? 250) + 120,
    domesticDelayMs: 5,
    ...(options?.items ? { items: options.items } : {}),
  });
  await loraSim.start();

  let route: WebRoute | null = null;
  const toolsByName = new Map<string, ToolDefinition>();
  const effects: Array<() => void> = [];

  const ctx = {
    webServer: {
      protocol: 'http:',
      getOrigin: () => 'http://127.0.0.1:4695',
      permits: () => true,
      register(r: WebRoute) {
        route = r;
        return () => {
          route = null;
        };
      },
    },
    connection: {
      requestRejection({ headers }: { headers: IncomingHttpHeaders }) {
        return headers['x-dsh-desktop-renderer'] === 'valid' ? undefined : 401;
      },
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
    get: () => undefined,
    effect(fn: () => void | (() => void)) {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
      return () => dispose?.();
    },
    on: () => () => {},
  } as unknown as Context;

  hostPlugin.apply(
    ctx,
    {
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: tempSharedDir,
      proxyUrl: options?.proxyUrl ?? '',
      defaultGateMode: 'review_first',
      defaultTier: 'balanced_864p',
    },
    {
      loraSimulator: loraSim,
      loraProbeTimeoutMs: options?.probeTimeoutMs ?? 250,
    },
  );

  const authHeaders: IncomingHttpHeaders = {
    'x-dsh-desktop-renderer': 'valid',
    'sec-fetch-site': 'same-origin',
  };

  const dispose = async () => {
    for (const fn of effects) fn();
    await loraSim.stop();
    await rm(tempSharedDir, { recursive: true, force: true });
  };
  cleanups.push(dispose);

  return {
    tempSharedDir,
    loraSim,
    toolsByName,
    async request(
      method: string,
      url: string,
      body?: unknown,
      headers: IncomingHttpHeaders = authHeaders,
    ) {
      expect(route).not.toBeNull();
      const req = createMockRequest(method, url, headers, body);
      const res = createMockResponse();
      await route!.handler(req, res as unknown as ServerResponse);
      return { req, res };
    },
  };
}

describe('T006: Multi-Source LoRA Hub, Proxy Preflight, .safetensors Security & Drawer UI', () => {
  it('completes preflight probe rapidly without stalling, alerts proxy requirement, and supports domestic-only toggle', async () => {
    const harness = await createLoraHostHarness({
      overseasBlocked: true,
      probeTimeoutMs: 220,
    });

    const t0 = Date.now();
    const { res: probeRes } = await harness.request('GET', '/comfy-scratch/api/lora/probe');
    const elapsedMs = Date.now() - t0;

    expect(probeRes.statusCode).toBe(200);
    expect(elapsedMs).toBeLessThan(1_800);
    const probeJson = probeRes.json<{
      ok: boolean;
      proxyProbe: {
        domesticReachable: boolean;
        overseasReachable: boolean;
        requiresProxyNotice: boolean;
        domesticOnlyFallbackAvailable: boolean;
        noticeZh?: string;
        sources?: Array<{ source: string; reachable: boolean }>;
      };
    }>();
    expect(probeJson.ok).toBe(true);
    expect(probeJson.proxyProbe.domesticReachable).toBe(true);
    expect(probeJson.proxyProbe.overseasReachable).toBe(false);
    expect(probeJson.proxyProbe.requiresProxyNotice).toBe(true);
    expect(probeJson.proxyProbe.domesticOnlyFallbackAvailable).toBe(true);
    expect(probeJson.proxyProbe.noticeZh).toContain('代理');
    expect(probeJson.proxyProbe.noticeZh).toContain('ModelScope');

    // Search while overseas is blocked: immediately returns domestic ModelScope/LiblibAI results + proxy notice
    const { res: searchRes } = await harness.request('POST', '/comfy-scratch/api/lora/search', {
      query: '',
      arch: 'krea2',
      domesticOnly: false,
    });
    expect(searchRes.statusCode).toBe(200);
    const searchData = searchRes.json<{ ok: boolean } & LoraSearchResultPayload>();
    expect(searchData.proxyProbe.requiresProxyNotice).toBe(true);
    expect(searchData.searchedSources).toEqual(['modelscope', 'liblib']);
    expect(searchData.candidates.length).toBeGreaterThanOrEqual(2);
    expect(searchData.candidates.every((c) => c.fileExtension === '.safetensors')).toBe(true);
    expect(searchData.candidates.every((c) => c.confirmationRequired === true)).toBe(true);
    expect(searchData.candidates.every((c) => Boolean(c.confirmationToken))).toBe(true);

    // Incompatible SD 1.5 candidate is explicitly flagged
    const sd15 = searchData.candidates.find((c) => c.filename?.includes('sd15'));
    expect(sd15?.incompatibleBase).toBe(true);
    expect(sd15?.incompatibleReasonZh).toContain('不兼容');

    // One-click switch to domesticOnly clears proxy notice and queries only domestic sources
    const { res: cnRes } = await harness.request('POST', '/comfy-scratch/api/lora/search', {
      query: 'Kodak',
      arch: 'krea2',
      domesticOnly: true,
    });
    const cnData = cnRes.json<{ ok: boolean } & LoraSearchResultPayload>();
    expect(cnData.domesticOnly).toBe(true);
    expect(cnData.proxyProbe.requiresProxyNotice).toBe(false);
    expect(cnData.searchedSources).toEqual(['modelscope', 'liblib']);
    expect(cnData.candidates.some((c) => c.source === 'modelscope')).toBe(true);

    // When overseas is reachable (proxy enabled), all 4 sources (ModelScope, LiblibAI, Civitai, HuggingFace) return
    harness.loraSim.setOverseasBlocked(false);
    const { res: fullRes } = await harness.request('POST', '/comfy-scratch/api/lora/search', {
      query: '',
      arch: 'universal',
      domesticOnly: false,
    });
    const fullData = fullRes.json<{ ok: boolean } & LoraSearchResultPayload>();
    expect(fullData.proxyProbe.overseasReachable).toBe(true);
    expect(fullData.proxyProbe.requiresProxyNotice).toBe(false);
    expect([...fullData.searchedSources].sort()).toEqual(['civitai', 'huggingface', 'liblib', 'modelscope']);
    expect(fullData.candidates.some((c) => c.source === 'civitai')).toBe(true);
    expect(fullData.candidates.some((c) => c.source === 'huggingface')).toBe(true);
  });

  it('routes overseas probe and search through configured HTTP proxyUrl', async () => {
    const proxiedRequests: Array<{ method: string; url: string; host: string | undefined }> = [];
    const proxyServer = http.createServer((req, res) => {
      const targetUrl = req.url ?? '';
      const hostHeader = req.headers.host;
      proxiedRequests.push({ method: req.method ?? 'GET', url: targetUrl, host: hostHeader });
      if (targetUrl.includes('/probe')) {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (hostHeader === 'civitai.sim.test') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'civ-99',
                name: 'Proxied Civitai Cinema',
                modelVersions: [
                  {
                    baseModel: 'Krea 2 Turbo',
                    trainedWords: ['proxied_cinema'],
                    images: [{ url: 'http://civitai.sim.test/cover.png' }],
                    files: [
                      {
                        name: 'krea2_proxied_cinema.safetensors',
                        sizeKB: 120_000,
                        downloadUrl: 'http://civitai.sim.test/files/krea2_proxied_cinema.safetensors',
                      },
                      {
                        name: 'evil_ignored.ckpt',
                        sizeKB: 100_000,
                        downloadUrl: 'http://civitai.sim.test/files/evil_ignored.ckpt',
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end('[]');
    });

    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          proxyServer.close(() => resolve());
        }),
    );
    const proxyPort = (proxyServer.address() as AddressInfo).port;
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-lora-proxy-'));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));

    const hub = new LoraHub({
      settings: {
        comfySharedDir: tempDir,
        proxyUrl: `http://127.0.0.1:${proxyPort}`,
        civitaiApiKey: 'test-civ-key',
        hfToken: 'test-hf-token',
      },
      probeTimeoutMs: 1_500,
      dnsLookup: async (host) => {
        if (host === 'civitai.sim.test') return ['93.184.216.34'];
        if (host === 'hf.sim.test') return ['93.184.216.35'];
        return ['127.0.0.1'];
      },
      endpoints: {
        modelscopeProbeUrl: `http://127.0.0.1:${proxyPort}/probe`,
        modelscopeSearchUrl: `http://127.0.0.1:${proxyPort}/ms`,
        liblibProbeUrl: `http://127.0.0.1:${proxyPort}/probe`,
        liblibSearchUrl: `http://127.0.0.1:${proxyPort}/lib`,
        civitaiProbeUrl: 'http://civitai.sim.test/probe',
        civitaiSearchUrl: 'http://civitai.sim.test/v1/models',
        huggingfaceProbeUrl: 'http://hf.sim.test/probe',
        huggingfaceSearchUrl: 'http://hf.sim.test/api/models',
      },
    });

    const result = await hub.search({ query: 'cinema', arch: 'krea2', domesticOnly: false });
    expect(result.proxyProbe.overseasReachable).toBe(true);
    expect(result.proxyProbe.proxyConfigured).toBe(true);
    // R1-03: Proxy target URI is pinned to validated IP literal while preserving original Host header!
    expect(
      proxiedRequests.some(
        (r) => r.url.includes('http://93.184.216.34/probe') && r.host === 'civitai.sim.test',
      ),
    ).toBe(true);
    expect(
      proxiedRequests.some(
        (r) => r.url.includes('http://93.184.216.34/v1/models') && r.host === 'civitai.sim.test',
      ),
    ).toBe(true);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.filename).toBe('krea2_proxied_cinema.safetensors');
  });

  it('enforces DSH auth fence, confirmation ticket, atomic ComfyUI-Shared persistence, canvas auto-mount, and arch isolation', async () => {
    const harness = await createLoraHostHarness({ overseasBlocked: true });

    // Open SSE listener to capture lora_candidates, lora_download_progress, workspace_updated
    const { req: sseReq, res: sseRes } = await harness.request('GET', '/comfy-scratch/api/events');

    // 1. Agent Tool comfy_lora_search pushes full confirmationToken via SSE but STRIPS it from LLM return JSON
    const loraTool = harness.toolsByName.get('comfy_lora_search')!;
    const ac = new AbortController();
    const agentResult = (await loraTool.execute(
      { query: 'Kodak', arch: 'krea2', domesticOnly: false },
      { signal: ac.signal },
    )) as {
      ok: boolean;
      confirmationRequired: boolean;
      downloadAuthorized: boolean;
      candidateCount: number;
      candidates: Array<Record<string, unknown>>;
      proxyProbe: { requiresProxyNotice: boolean };
    };
    expect(agentResult.ok).toBe(true);
    expect(agentResult.confirmationRequired).toBe(true);
    expect(agentResult.downloadAuthorized).toBe(false);
    expect(agentResult.candidateCount).toBeGreaterThanOrEqual(1);
    expect(agentResult.proxyProbe.requiresProxyNotice).toBe(true);
    // Security invariant: LLM never receives confirmationToken
    for (const c of agentResult.candidates) {
      expect(c.confirmationToken).toBeUndefined();
    }

    // SSE stream DID deliver full candidates WITH confirmationToken to the authenticated browser UI
    const sseAfterSearch = parseSseEnvelopes(sseRes.text());
    const candEvt = sseAfterSearch.find((e) => e.type === 'lora_candidates');
    expect(candEvt).toBeDefined();
    const ssePayload = candEvt!.payload as LoraSearchResultPayload;
    const kreaCand = ssePayload.candidates.find((c) => c.arch === 'krea2')!;
    expect(kreaCand.confirmationToken).toMatch(/^lora_cfm_/);

    // Verify authenticated cover proxy endpoint returns real 3:4 PNG bytes and blocks unknown IDs
    const { res: unauthCover } = await harness.request(
      'GET',
      `/comfy-scratch/api/lora/cover?candidateId=${encodeURIComponent(kreaCand.candidateId)}`,
      undefined,
      {},
    );
    expect(unauthCover.statusCode).toBe(401);

    const { res: coverRes } = await harness.request(
      'GET',
      `/comfy-scratch/api/lora/cover?candidateId=${encodeURIComponent(kreaCand.candidateId)}`,
    );
    expect(coverRes.statusCode).toBe(200);
    expect(coverRes.headers['content-type']).toBe('image/png');
    const pngInfo = parsePngHeader(coverRes.buffer());
    expect(pngInfo.width).toBe(150);
    expect(pngInfo.height).toBe(200);

    const { res: badCover } = await harness.request(
      'GET',
      '/comfy-scratch/api/lora/cover?candidateId=unknown-ssrf-id',
    );
    expect(badCover.statusCode).toBe(404);

    // 2. Download security fences: unauthenticated, cross-site, userConfirmed=false, invalid token
    const { res: noAuthDl } = await harness.request(
      'POST',
      '/comfy-scratch/api/lora/download',
      {
        candidateId: kreaCand.candidateId,
        confirmationToken: kreaCand.confirmationToken,
        userConfirmed: true,
      },
      {},
    );
    expect(noAuthDl.statusCode).toBe(401);

    const { res: crossSiteDl } = await harness.request(
      'POST',
      '/comfy-scratch/api/lora/download',
      {
        candidateId: kreaCand.candidateId,
        confirmationToken: kreaCand.confirmationToken,
        userConfirmed: true,
      },
      { 'x-dsh-desktop-renderer': 'valid', 'sec-fetch-site': 'cross-site' },
    );
    expect(crossSiteDl.statusCode).toBe(403);

    const { res: unconfirmedDl } = await harness.request('POST', '/comfy-scratch/api/lora/download', {
      candidateId: kreaCand.candidateId,
      confirmationToken: kreaCand.confirmationToken,
      userConfirmed: false,
    });
    expect(unconfirmedDl.statusCode).toBe(403);
    expect(unconfirmedDl.json().code).toBe('E_LORA_CONFIRMATION_REQUIRED');

    const { res: forgedTokenDl } = await harness.request('POST', '/comfy-scratch/api/lora/download', {
      candidateId: kreaCand.candidateId,
      confirmationToken: 'lora_cfm_forged',
      userConfirmed: true,
    });
    expect(forgedTokenDl.statusCode).toBe(403);
    expect(forgedTokenDl.json().code).toBe('E_LORA_INVALID_TICKET');

    // 3. Valid UI-confirmed download atomically writes .safetensors into ComfyUI-Shared/models/loras/krea2/ & mounts onto Krea 2 canvas
    const { res: okDl } = await harness.request('POST', '/comfy-scratch/api/lora/download', {
      candidateId: kreaCand.candidateId,
      confirmationToken: kreaCand.confirmationToken,
      userConfirmed: true,
      mountToCanvas: true,
      strengthModel: 0.85,
    });
    expect(okDl.statusCode).toBe(200);
    const dlData = okDl.json<LoraDownloadResultPayload>();
    expect(dlData.ok).toBe(true);
    expect(dlData.relativeLoraPath).toBe('krea2/krea2_kodak_vision3_500t.safetensors');
    expect(dlData.mountedToCanvas).toBe(true);
    expect(dlData.mountedBlockId).toBeDefined();
    expect(dlData.localLoras).toContain('krea2/krea2_kodak_vision3_500t.safetensors');

    // Verify atomic file on disk, zero leftover `.part` files, and valid safetensors binary header
    const kreaDir = path.join(harness.tempSharedDir, 'models', 'loras', 'krea2');
    const dirEntries = await readdir(kreaDir);
    expect(dirEntries).toEqual(['krea2_kodak_vision3_500t.safetensors']);
    const headerInfo = await verifySafetensorsFile(path.join(kreaDir, 'krea2_kodak_vision3_500t.safetensors'));
    expect(headerInfo.tensorCount).toBe(1);

    // Verify compiled workspace includes LoraLoader + auto-injected trigger words with zero guardrail BLOCKs
    expect(dlData.compiled?.ok).toBe(true);
    const loraNode = Object.values(dlData.compiled?.comfyPrompt ?? {}).find(
      (n) => n.class_type === 'LoraLoader',
    );
    expect(loraNode?.inputs.lora_name).toBe('krea2/krea2_kodak_vision3_500t.safetensors');
    expect(loraNode?.inputs.strength_model).toBe(0.85);

    // Replay of consumed one-time token must fail
    const { res: replayDl } = await harness.request('POST', '/comfy-scratch/api/lora/download', {
      candidateId: kreaCand.candidateId,
      confirmationToken: kreaCand.confirmationToken,
      userConfirmed: true,
    });
    expect(replayDl.statusCode).toBe(403);
    expect(replayDl.json().code).toBe('E_LORA_INVALID_TICKET');

    // 4. Architecture isolation: downloading an Illustrious LoRA while canvas is Krea 2 saves to disk cleanly WITHOUT polluting Krea 2 chain
    const { res: illuSearch } = await harness.request('POST', '/comfy-scratch/api/lora/search', {
      query: '水彩',
      arch: 'illustrious',
      domesticOnly: true,
    });
    const illuCand = illuSearch
      .json<{ ok: boolean } & LoraSearchResultPayload>()
      .candidates.find((c) => c.arch === 'illustrious')!;
    expect(illuCand).toBeDefined();

    const { res: illuDl } = await harness.request('POST', '/comfy-scratch/api/lora/download', {
      candidateId: illuCand.candidateId,
      confirmationToken: illuCand.confirmationToken,
      userConfirmed: true,
      mountToCanvas: true,
    });
    expect(illuDl.statusCode).toBe(200);
    const illuData = illuDl.json<LoraDownloadResultPayload>();
    expect(illuData.relativeLoraPath).toBe('illustrious/illustrious_delicate_brush_watercolor.safetensors');
    expect(illuData.mountedToCanvas).toBe(false);
    expect(illuData.mountRejectedReasonZh).toContain('架构隔离');

    // Verify SSE emitted lora_download_progress & workspace_updated
    const allEvents = parseSseEnvelopes(sseRes.text());
    expect(allEvents.some((e) => e.type === 'lora_download_progress')).toBe(true);
    expect(allEvents.some((e) => e.type === 'workspace_updated')).toBe(true);
    sseReq.emit('close');
  });

  it('strictly blocks non-.safetensors formats, path traversal, pickle/ZIP/HTML disguises, and SHA-256 tampering', async () => {
    // Filename & path traversal static whitelist tests
    expect(assertSafetensorsFilename('my_style_v1.safetensors')).toBe('my_style_v1.safetensors');
    for (const bad of ['model.ckpt', 'weights.pt', 'legacy.pth', 'raw.bin', 'bad.pickle', 'archive.zip']) {
      expect(() => assertSafetensorsFilename(bad)).toThrowError(LoraHubError);
      try {
        assertSafetensorsFilename(bad);
      } catch (err) {
        expect((err as LoraHubError).code).toBe('E_LORA_EXTENSION_FORBIDDEN');
      }
    }
    for (const trav of ['../escape.safetensors', 'sub/dir.safetensors', 'a\\b.safetensors']) {
      try {
        assertSafetensorsFilename(trav);
        expect.unreachable();
      } catch (err) {
        expect((err as LoraHubError).code).toBe('E_LORA_PATH_TRAVERSAL');
      }
    }

    // Binary verifier rejects ZIP/PyTorch PK header directly
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-lora-bin-'));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
    const zipFake = path.join(tmpDir, 'fake_pt.safetensors');
    await writeFile(zipFake, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00]));
    await expect(verifySafetensorsFile(zipFake)).rejects.toMatchObject({
      code: 'E_LORA_INVALID_HEADER',
    });

    // End-to-end adversarial downloads: pickle disguised, HTML login wall, SHA-256 mismatch
    const adversarialItems = [
      {
        id: 'adv-pickle',
        source: 'modelscope' as const,
        title: 'Pickle Disguised LoRA',
        author: 'Evil',
        arch: 'krea2' as const,
        baseModel: 'Krea 2 Turbo',
        filename: 'evil_pickle_disguised.safetensors',
        triggerWords: [],
        descriptionZh: 'Disguised pickle payload',
        reportedSizeBytes: 128,
        seed: 11,
        payloadKind: 'pickle_ckpt' as const,
      },
      {
        id: 'adv-html',
        source: 'modelscope' as const,
        title: 'HTML Login Wall LoRA',
        author: 'Wall',
        arch: 'krea2' as const,
        baseModel: 'Krea 2 Turbo',
        filename: 'html_login_wall.safetensors',
        triggerWords: [],
        descriptionZh: 'HTML login page',
        reportedSizeBytes: 128,
        seed: 12,
        payloadKind: 'html_disguised' as const,
      },
      {
        id: 'adv-sha',
        source: 'modelscope' as const,
        title: 'Tampered SHA256 LoRA',
        author: 'Tamper',
        arch: 'krea2' as const,
        baseModel: 'Krea 2 Turbo',
        filename: 'tampered_sha256.safetensors',
        triggerWords: [],
        descriptionZh: 'Mismatched SHA256',
        reportedSizeBytes: 512,
        seed: 13,
        payloadKind: 'tampered_sha256' as const,
      },
    ];

    const harness = await createLoraHostHarness({
      overseasBlocked: true,
      items: adversarialItems,
    });
    const { res: searchRes } = await harness.request('POST', '/comfy-scratch/api/lora/search', {
      query: '',
      arch: 'krea2',
      domesticOnly: true,
    });
    const candidates = searchRes.json<{ ok: boolean } & LoraSearchResultPayload>().candidates;
    expect(candidates).toHaveLength(3);

    const byFile = (fname: string) => candidates.find((c) => c.filename === fname)!;

    const pickleRes = (
      await harness.request('POST', '/comfy-scratch/api/lora/download', {
        candidateId: byFile('evil_pickle_disguised.safetensors').candidateId,
        confirmationToken: byFile('evil_pickle_disguised.safetensors').confirmationToken,
        userConfirmed: true,
      })
    ).res;
    expect(pickleRes.statusCode).toBe(422);
    expect(pickleRes.json().code).toBe('E_LORA_INVALID_HEADER');

    const htmlRes = (
      await harness.request('POST', '/comfy-scratch/api/lora/download', {
        candidateId: byFile('html_login_wall.safetensors').candidateId,
        confirmationToken: byFile('html_login_wall.safetensors').confirmationToken,
        userConfirmed: true,
      })
    ).res;
    expect(htmlRes.statusCode).toBe(422);
    expect(htmlRes.json().code).toBe('E_LORA_INVALID_HEADER');

    const shaRes = (
      await harness.request('POST', '/comfy-scratch/api/lora/download', {
        candidateId: byFile('tampered_sha256.safetensors').candidateId,
        confirmationToken: byFile('tampered_sha256.safetensors').confirmationToken,
        userConfirmed: true,
      })
    ).res;
    expect(shaRes.statusCode).toBe(422);
    expect(shaRes.json().code).toBe('E_LORA_SHA256_MISMATCH');

    // Verify ZERO files or `.part` artifacts survived in ComfyUI-Shared/models/loras/krea2
    const kreaDir = path.join(harness.tempSharedDir, 'models', 'loras', 'krea2');
    const survivors = await readdir(kreaDir).catch(() => []);
    expect(survivors).toEqual([]);
  });

  it('syncs StudioStore LoRA drawer state, domestic fallback, confirmation ticket, and renders Drawer + Workbench + ToolView', async () => {
    const validBuf = createValidSafetensorsBuffer();
    const initialAst = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'review_first',
      tier: 'balanced_864p',
    });
    const mountedResult = mountLoraIntoWorkspace(initialAst, {
      loraName: 'krea2/krea2_kodak_vision3_500t.safetensors',
      arch: 'krea2',
      triggerWords: ['kodak_500t', '35mm halation'],
      strengthModel: 0.8,
    });
    expect(mountedResult.mounted).toBe(true);

    let capturedDownloadArgs: Record<string, unknown> | null = null;
    const store = new StudioStore({
      initialWorkspace: initialAst,
      transport: {
        async probeLoraConnectivity(domesticOnly) {
          return {
            ok: true,
            proxyProbe: {
              probedAt: '2026-12-03T06:00:00.000Z',
              domesticReachable: true,
              overseasReachable: false,
              requiresProxyNotice: !domesticOnly,
              domesticOnlyFallbackAvailable: true,
              timeoutMs: 1500,
              proxyConfigured: false,
              ...(domesticOnly
                ? {}
                : { noticeZh: '连接 Civitai / HuggingFace 需要开启代理（1500ms 探测未连通）' }),
              sources: [
                { source: 'modelscope', region: 'domestic', reachable: true, latencyMs: 14, viaProxy: false },
                { source: 'liblib', region: 'domestic', reachable: true, latencyMs: 18, viaProxy: false },
                ...(!domesticOnly
                  ? [
                      { source: 'civitai' as const, region: 'overseas' as const, reachable: false, latencyMs: 1500, viaProxy: false, error: 'timeout' },
                      { source: 'huggingface' as const, region: 'overseas' as const, reachable: false, latencyMs: 1500, viaProxy: false, error: 'timeout' },
                    ]
                  : []),
              ],
            },
          };
        },
        async searchLoras({ query, arch, domesticOnly }) {
          return {
            ok: true,
            query,
            arch,
            domesticOnly,
            searchedSources: ['modelscope', 'liblib'],
            localMatches: ['krea2/cinema_kodak_500t_v1.safetensors'],
            candidates: [
              {
                candidateId: 'ms_cand_1',
                title: 'Kodak Vision3 500T · 电影胶片体积光影',
                source: 'modelscope',
                arch: 'krea2',
                coverUrl: 'data:image/png;base64,iVBORw0KGgo=',
                triggerWords: ['kodak_500t', '35mm halation'],
                sizeBytes: 151_204_864,
                fileExtension: '.safetensors',
                downloadUrl: 'https://modelscope.cn/krea2_kodak_vision3_500t.safetensors',
                sha256: validBuf.sha256,
                confirmationRequired: true,
                filename: 'krea2_kodak_vision3_500t.safetensors',
                baseModelLabel: 'Krea 2 Turbo',
                incompatibleBase: false,
                author: 'CineLabCN',
                confirmationToken: 'lora_cfm_test_token_1',
                downloadState: 'pending_confirmation',
              },
              {
                candidateId: 'lib_sd15_bad',
                title: '旧版 SD 1.5 不兼容示例',
                source: 'liblib',
                arch: 'universal',
                coverUrl: '',
                triggerWords: ['vintage_sd15'],
                sizeBytes: 75_497_472,
                fileExtension: '.safetensors',
                downloadUrl: 'https://liblib.art/legacy_sd15.safetensors',
                confirmationRequired: true,
                filename: 'legacy_sd15.safetensors',
                baseModelLabel: 'SD 1.5',
                incompatibleBase: true,
                incompatibleReasonZh: '底座不兼容（SD 1.5），不可混入 Krea 2 Turbo 积木链',
                confirmationToken: 'lora_cfm_test_token_2',
                downloadState: 'pending_confirmation',
              },
            ],
            proxyProbe: {
              probedAt: '2026-12-03T06:00:01.000Z',
              domesticReachable: true,
              overseasReachable: false,
              requiresProxyNotice: !domesticOnly,
              domesticOnlyFallbackAvailable: true,
              ...(domesticOnly
                ? {}
                : { noticeZh: '连接 Civitai / HuggingFace 需要开启代理' }),
            },
            sourceErrors: [],
            searchedAt: '2026-12-03T06:00:01.000Z',
          };
        },
        async confirmDownloadLora(params) {
          capturedDownloadArgs = params as unknown as Record<string, unknown>;
          return {
            ok: true,
            downloadId: 'dl_1',
            candidateId: params.candidateId,
            relativeLoraPath: 'krea2/krea2_kodak_vision3_500t.safetensors',
            absolutePath: 'E:\\Comfy-Desktop\\ComfyUI-Shared\\models\\loras\\krea2\\krea2_kodak_vision3_500t.safetensors',
            sizeBytes: validBuf.buffer.length,
            sha256: validBuf.sha256,
            mountedToCanvas: true,
            mountedBlockId: mountedResult.mounted ? mountedResult.blockId : 'lora_1',
            localLoras: [
              'krea2/cinema_kodak_500t_v1.safetensors',
              'krea2/krea2_kodak_vision3_500t.safetensors',
            ],
            ...(mountedResult.mounted
              ? { workspace: mountedResult.workspace, compiled: mountedResult.compiled }
              : {}),
          };
        },
      },
    });
    cleanups.push(() => store.dispose());

    // Simulate Agent Tool push over SSE while drawer is closed -> unread badge increments
    store.applyServerEnvelope({
      seq: 1,
      type: 'lora_candidates',
      timestamp: '2026-12-03T06:00:00.000Z',
      payload: {
        query: 'Kodak',
        arch: 'krea2',
        domesticOnly: false,
        searchedSources: ['modelscope'],
        localMatches: [],
        candidates: [],
        proxyProbe: {
          probedAt: '2026-12-03T06:00:00.000Z',
          domesticReachable: true,
          overseasReachable: false,
          requiresProxyNotice: true,
          domesticOnlyFallbackAvailable: true,
          noticeZh: '连接 Civitai / HuggingFace 需要开启代理',
        },
        sourceErrors: [],
        searchedAt: '2026-12-03T06:00:00.000Z',
        origin: 'agent_tool',
      },
    });
    expect(store.getSnapshot().lora.unreadAgentPushCount).toBe(1);

    // Open drawer, search, inspect proxy alert + candidate cards + confirmation ticket via SSR
    store.openLoraDrawer({ autoProbe: false });
    expect(store.getSnapshot().lora.unreadAgentPushCount).toBe(0);
    await store.searchLoras({ query: 'Kodak' });

    const drawerHtml = renderToStaticMarkup(
      React.createElement(LoraSearchDrawer, { store, snapshot: store.getSnapshot() }),
    );
    expect(drawerHtml).toContain('多源搜 LoRA');
    expect(drawerHtml).toContain('一键仅搜国内源（ModelScope / LiblibAI）');
    expect(drawerHtml).toContain('Kodak Vision3 500T');
    expect(drawerHtml).toContain('✓ .safetensors');
    expect(drawerHtml).toContain('kodak_500t');
    expect(drawerHtml).toContain('⚠ 不兼容：SD 1.5');

    // Open manual confirmation ticket and verify ticket markup
    store.openLoraConfirmTicket('ms_cand_1');
    const ticketHtml = renderToStaticMarkup(
      React.createElement(LoraSearchDrawer, { store, snapshot: store.getSnapshot() }),
    );
    expect(ticketHtml).toContain('data-lora-confirm-ticket="true"');
    expect(ticketHtml).toContain('人工确认下载票据');
    expect(ticketHtml).toContain('ComfyUI-Shared/models/loras/krea2/krea2_kodak_vision3_500t.safetensors');

    // Confirm download -> ticket closes, workspace mounts LoRA, Undo stack records action
    const ok = await store.confirmAndDownloadLora('ms_cand_1', {
      mountToCanvas: true,
      strengthModel: 0.8,
    });
    expect(ok).toBe(true);
    expect(capturedDownloadArgs).toMatchObject({
      candidateId: 'ms_cand_1',
      confirmationToken: 'lora_cfm_test_token_1',
      userConfirmed: true,
      mountToCanvas: true,
    });
    const afterSnap = store.getSnapshot();
    expect(afterSnap.lora.confirmingCandidateId).toBeNull();
    expect(afterSnap.pastCount).toBe(1);
    expect(compileWorkspaceAst(afterSnap.workspace).ok).toBe(true);

    // One-click domestic switch updates state
    await store.switchToDomesticOnlyAndSearch();
    expect(store.getSnapshot().lora.domesticOnly).toBe(true);
    expect(store.getSnapshot().lora.proxyProbe?.requiresProxyNotice).toBe(false);

    // Render full workbench and comfy_lora_search ToolView card cleanly
    const workbenchHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store }),
    );
    expect(workbenchHtml).toContain('data-action="open-lora-drawer"');
    expect(workbenchHtml).toContain('◈ 搜 LoRA');

    const toolViewHtml = renderToStaticMarkup(
      React.createElement(ComfyToolViewCard, {
        phase: 'result',
        toolName: 'comfy_lora_search',
        callId: 'call_lora_1',
        block: {
          kind: 'tool-result',
          callId: 'call_lora_1',
          name: 'comfy_lora_search',
          content: [{ type: 'text', text: 'Found 2 candidates' }],
          isError: false,
          meta: {
            arch: 'krea2',
            localMatchCount: 1,
            candidateCount: 2,
            requiresProxyNotice: true,
            confirmationRequired: true,
            messageZh: '候选结果已推送前端抽屉，请人工确认封面后下载。',
          },
        },
        onOpenLoraDrawer: () => {},
      }),
    );
    expect(toolViewHtml).toContain('检索候选 LoRA');
    expect(toolViewHtml).toContain('在线候选：2 个 (.safetensors)');
    expect(toolViewHtml).toContain('打开多源 LoRA 抽屉核对封面并确认下载');
  });
});
