import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';
import * as clientPlugin from '../src/client/index.js';
import {
  COMFY_SCRATCH_BASE_CSS,
  COMFY_TOOLVIEW_KEYS,
  ComfyScratchWorkbench,
  ComfyToolViewCard,
  DeadlockRecoveryBanner,
  FloatingPipStage,
  openPopoutStage,
  PreviewStagePanel,
  StudioStore,
} from '../src/client/index.js';
import * as hostPlugin from '../src/host/index.js';
import { COMFY_AGENT_TOOL_NAMES } from '../src/host/index.js';
import { renderStandaloneStageHtml } from '../src/host/stage-page.js';
import {
  buildPresetWorkspaceAst,
  type CustomStylePresetRecord,
  type DeadlockRecoveryOffer,
  type QueueJobRecord,
  type ScratchWorkspaceAst,
  type SseEventEnvelope,
} from '../src/shared/index.js';
import { Rx9070XtSimulator } from '../src/simulator/index.js';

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
  json<T = unknown>(): T;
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
    text() {
      return Buffer.concat(this.chunks).toString('utf8');
    },
    json<T = unknown>() {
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
  for (const block of rawText.split('\n\n')) {
    const dataLine = block
      .split('\n')
      .find((line) => line.startsWith('data: '));
    if (dataLine) {
      envelopes.push(JSON.parse(dataLine.slice(6)) as SseEventEnvelope);
    }
  }
  return envelopes;
}

/** Validates schema recursively against @deepseek-ai/dsh-tools supported JSON Schema subset. */
function assertDshToolsJsonSchemaSubset(node: unknown, path = 'schema'): void {
  expect(node && typeof node === 'object' && !Array.isArray(node)).toBe(true);
  const record = node as Record<string, unknown>;
  const forbiddenKeywords = ['minimum', 'maximum', 'minLength', 'maxLength', 'format', 'anyOf', 'allOf', 'nullable'];
  for (const key of forbiddenKeywords) {
    expect(Object.prototype.hasOwnProperty.call(record, key), `${path}.${key} is not supported by dsh-tools`).toBe(false);
  }
  if (Object.prototype.hasOwnProperty.call(record, 'type')) {
    expect(typeof record.type, `${path}.type must be a single string`).toBe('string');
  }
  if (Array.isArray(record.oneOf)) {
    expect(record.oneOf.length).toBeGreaterThanOrEqual(2);
    record.oneOf.forEach((branch, i) => assertDshToolsJsonSchemaSubset(branch, `${path}.oneOf[${i}]`));
  }
  if (record.properties && typeof record.properties === 'object') {
    for (const [k, v] of Object.entries(record.properties as Record<string, unknown>)) {
      assertDshToolsJsonSchemaSubset(v, `${path}.properties.${k}`);
    }
  }
  if (record.items !== undefined) {
    assertDshToolsJsonSchemaSubset(record.items, `${path}.items`);
  }
}

function createHostTestHarness(options?: {
  readonly browserAccessEnabled?: boolean;
  readonly origin?: string;
  readonly simulatorStepDelayMs?: number;
  readonly watchdogSilentMs?: number;
  readonly watchdogCheckIntervalMs?: number;
  readonly randomSeedGenerator?: () => number;
  readonly comfySharedDir?: string;
  readonly autoPurgeIdleMs?: number;
  readonly loraFetchImpl?: typeof fetch;
  readonly loraEndpoints?: Record<string, string>;
}) {
  let route: WebRoute | null = null;
  const toolsByName = new Map<string, ToolDefinition>();
  const effects: Array<() => void> = [];
  const simulator = new Rx9070XtSimulator({
    stepIntervalMs: options?.simulatorStepDelayMs ?? 8,
  });
  let browserAccess = options?.browserAccessEnabled ?? true;

  const ctx = {
    webServer: {
      protocol: 'http:',
      getOrigin: () => options?.origin ?? 'http://127.0.0.1:4691',
      permits: () => browserAccess,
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
      authenticatedUrl(baseUrl: string) {
        const u = new URL(baseUrl);
        u.searchParams.set('token', 'mock-launch-token');
        return u.href;
      },
    },
    tools: {
      register(def: ToolDefinition) {
        toolsByName.set(def.name, def);
        return () => {
          toolsByName.delete(def.name);
        };
      },
    },
    get() {
      return undefined;
    },
    effect(fn: () => void | (() => void)) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
      return () => cleanup?.();
    },
    on() {
      return () => {};
    },
  } as unknown as Context;

  hostPlugin.apply(
    ctx,
    {
      simulatorMode: 'rx9070xt_twin',
      defaultGateMode: 'review_first',
      defaultTier: 'balanced_864p',
      watchdogSilentMs: options?.watchdogSilentMs ?? 500,
      autoPurgeIdleMs: options?.autoPurgeIdleMs ?? 60_000,
      ...(options?.comfySharedDir ? { comfySharedDir: options.comfySharedDir } : {}),
    },
    {
      simulator,
      watchdogCheckIntervalMs: options?.watchdogCheckIntervalMs ?? 20,
      ...(options?.randomSeedGenerator ? { randomSeedGenerator: options.randomSeedGenerator } : {}),
      ...(options?.loraFetchImpl ? { loraFetchImpl: options.loraFetchImpl } : {}),
      ...(options?.loraEndpoints ? { loraEndpoints: options.loraEndpoints } : {}),
    },
  );

  const authHeaders: IncomingHttpHeaders = {
    'x-dsh-desktop-renderer': 'valid',
    'sec-fetch-site': 'same-origin',
  };

  return {
    simulator,
    toolsByName,
    setBrowserAccess(next: boolean) {
      browserAccess = next;
    },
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
    async dispose() {
      // Dispose is asynchronous: drain host WebSockets before stopping their server.
      for (const cleanup of effects.splice(0)) await cleanup();
      await simulator.stop();
    },
  };
}

const activeDisposers: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (activeDisposers.length > 0) {
    const fn = activeDisposers.pop();
    await fn?.();
  }
});

describe('T005: Preview Stage, Option B Pop-out, Deadlock Recovery & DeepSeek Agent Tools', () => {
  it('limits federation to an authenticated, read-only health projection', async () => {
    const harness = createHostTestHarness();
    activeDisposers.push(() => harness.dispose());
    const endpoint = '/comfy-scratch/api/health';
    const probe = endpoint + '?federation=1';
    expect((await harness.request('GET', probe, undefined, {})).res.statusCode).toBe(401);
    const { res } = await harness.request('GET', probe);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true, service: 'comfy-scratch-studio', version: expect.any(String),
      backendState: expect.any(String), queueDepth: 0, idleQueueDepth: 0, busy: false,
    });
    const full = (await harness.request('GET', endpoint)).res.json();
    expect(full).toMatchObject({ ok: true, activeWorkspaceId: expect.any(String) });
  });

  it('registers all 7 DeepSeek Agent Tools with dsh-tools JSON Schema compliance, pure-text render & clean disposal', async () => {
    const harness = createHostTestHarness();
    activeDisposers.push(() => harness.dispose());

    expect(COMFY_AGENT_TOOL_NAMES).toHaveLength(12);
    expect([...harness.toolsByName.keys()].sort()).toEqual([...COMFY_AGENT_TOOL_NAMES].sort());

    for (const def of harness.toolsByName.values()) {
      assertDshToolsJsonSchemaSubset(def.parameters, `${def.name}.parameters`);
      assertDshToolsJsonSchemaSubset(def.output.schema, `${def.name}.output.schema`);
    }

    expect(harness.toolsByName.get('comfy_workspace_get')?.isConcurrencySafe?.({})).toBe(true);
    expect(harness.toolsByName.get('comfy_lora_search')?.isConcurrencySafe?.({ query: 'film' })).toBe(true);
    expect(harness.toolsByName.get('comfy_preset_manage')?.isConcurrencySafe?.({ action: 'list' })).toBe(true);
    expect(harness.toolsByName.get('comfy_preset_manage')?.isConcurrencySafe?.({ action: 'save' })).toBe(false);
    expect(harness.toolsByName.get('comfy_env_setup')?.isConcurrencySafe?.({ action: 'inspect' })).toBe(true);
    expect(harness.toolsByName.get('comfy_env_setup')?.isConcurrencySafe?.({ action: 'prepare_bootstrap' })).toBe(false);
    expect(harness.toolsByName.get('comfy_workflow_import')?.isConcurrencySafe?.({ action: 'inspect' })).toBe(true);
    expect(harness.toolsByName.get('comfy_workflow_import')?.isConcurrencySafe?.({ action: 'apply_sanitized' })).toBe(false);
    expect(harness.toolsByName.get('comfy_gallery_manage')?.isConcurrencySafe?.({ action: 'list' })).toBe(true);
    expect(harness.toolsByName.get('comfy_gallery_manage')?.isConcurrencySafe?.({ action: 'restore' })).toBe(false);
    expect(harness.toolsByName.get('comfy_batch_sweep')?.isConcurrencySafe?.({ action: 'status' })).toBe(true);
    expect(harness.toolsByName.get('comfy_batch_sweep')?.isConcurrencySafe?.({ action: 'plan_seed_draw' })).toBe(false);
    expect(harness.toolsByName.get('comfy_workspace_patch')?.isConcurrencySafe?.({})).toBe(false);
    expect(harness.toolsByName.get('comfy_generate_submit')?.isConcurrencySafe?.({})).toBe(false);

    // Cooperative exec.signal cancellation before execution
    const abortedController = new AbortController();
    abortedController.abort(new Error('user cancelled'));
    await expect(
      harness.toolsByName
        .get('comfy_workspace_get')!
        .execute({}, { signal: abortedController.signal }),
    ).rejects.toThrow('user cancelled');

    await harness.dispose();
    expect(harness.toolsByName.size).toBe(0);
  });

  it('enforces review_first approval gate, architecture isolation, and runs auto_run to real simulator PNG via Agent Tools', async () => {
    const harness = createHostTestHarness({ simulatorStepDelayMs: 6 });
    activeDisposers.push(() => harness.dispose());

    const sse = await harness.request('GET', '/comfy-scratch/api/events');
    const signal = new AbortController().signal;

    // 1. Patch workspace via DeepSeek Agent Tool (must NEVER start generation or flip gateMode)
    const patchTool = harness.toolsByName.get('comfy_workspace_patch')!;
    const patchResult = (await patchTool.execute(
      {
        presetId: 'break_dimension_cinema_lighting',
        tier: 'balanced_864p',
        positivePrompt: 'Rain-soaked Kyoto street at dusk, 35mm Kodak Vision3 anamorphic rim light',
        seed: 778899,
        noteZh: '设置电影雨夜光影提示词',
      },
      { signal },
    )) as {
      ok: boolean;
      applied: boolean;
      submittedToQueue: boolean;
      changedBlockIds: string[];
      summary: { gateMode: string; compileOk: boolean; seed: number };
    };
    expect(patchResult.ok).toBe(true);
    expect(patchResult.applied).toBe(true);
    expect(patchResult.submittedToQueue).toBe(false);
    expect(patchResult.summary.gateMode).toBe('review_first');
    expect(patchResult.summary.compileOk).toBe(true);
    expect(patchResult.summary.seed).toBe(778899);

    const renderedPatchText = patchTool.output.render({}, patchResult);
    expect(renderedPatchText[0]?.type).toBe('text');
    expect((renderedPatchText[0] as { text: string }).text).not.toMatch(/<[a-z]+/i);

    // Cross-arch LoRA patch must be rejected cleanly
    const badLoraRes = (await patchTool.execute(
      {
        addLora: {
          loraName: 'illustrious_delicate_brush.safetensors',
          arch: 'illustrious',
        },
      },
      { signal },
    )) as { ok: boolean; applied: boolean; rejectedReasonZh: string | null };
    expect(badLoraRes.ok).toBe(false);
    expect(badLoraRes.applied).toBe(false);
    expect(badLoraRes.rejectedReasonZh).toContain('架构隔离');

    // 2. Under default review_first mode, comfy_generate_submit MUST NOT run silently
    const submitTool = harness.toolsByName.get('comfy_generate_submit')!;
    const blockedReview = (await submitTool.execute({}, { signal })) as {
      ok: boolean;
      accepted: boolean;
      status: string;
      job: null;
    };
    expect(blockedReview.ok).toBe(true);
    expect(blockedReview.accepted).toBe(false);
    expect(blockedReview.status).toBe('awaiting_user_approval');
    expect(blockedReview.job).toBeNull();

    // 3. User explicitly switches top bar to auto_run via versioned PUT /api/workspace
    const wsGet = (await harness.request('GET', '/comfy-scratch/api/workspace')).res.json<{
      workspace: ScratchWorkspaceAst;
      workspaceRevision: number;
    }>();
    const autoRunWs: ScratchWorkspaceAst = { ...wsGet.workspace, gateMode: 'auto_run' };
    const putRes = await harness.request('PUT', '/comfy-scratch/api/workspace', {
      workspace: autoRunWs,
      baseRevision: wsGet.workspaceRevision,
    });
    expect(putRes.res.statusCode).toBe(200);

    // 4. Now comfy_generate_submit runs through Rx9070XtSimulator to a real PNG!
    const genResult = (await submitTool.execute(
      { targetQueue: 'normal', waitForCompletion: true },
      { signal },
    )) as {
      ok: boolean;
      accepted: boolean;
      status: string;
      job: QueueJobRecord;
    };
    expect(genResult.ok).toBe(true);
    expect(genResult.accepted).toBe(true);
    expect(genResult.status).toBe('succeeded');
    expect(genResult.job.seed).toBe(778899);
    expect(genResult.job.outputImageUrls.length).toBeGreaterThanOrEqual(1);
    const mediaUrl = genResult.job.outputImageUrls[0]!;
    expect(mediaUrl).toContain('comfy-scratch/api/media/view?');

    // Verify presentationMeta exposes outputImageUrls for tool.call.toolview card
    const meta = submitTool.output.presentationMeta?.({}, genResult) as {
      outputImageUrls: string[];
      seed: number;
    };
    expect(meta.outputImageUrls).toEqual(genResult.job.outputImageUrls);
    expect(meta.seed).toBe(778899);

    // Verify the generated PNG is actually served with PNG magic signature
    const pngRes = await harness.request('GET', `/${mediaUrl}`);
    expect(pngRes.res.statusCode).toBe(200);
    expect(pngRes.res.headers['content-type']).toBe('image/png');
    const pngBytes = Buffer.concat(pngRes.res.chunks);
    expect(pngBytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

    // Verify SSE streamed workspace_updated, preview_frame, and job_progress
    const events = parseSseEnvelopes(sse.res.text());
    expect(events.some((e) => e.type === 'workspace_updated')).toBe(true);
    expect(events.some((e) => e.type === 'preview_frame')).toBe(true);
    expect(events.some((e) => e.type === 'job_progress')).toBe(true);

    // 5. LoRA search & train prepare ALWAYS enforce manual confirmation / zero silent action
    const loraTool = harness.toolsByName.get('comfy_lora_search')!;
    const loraRes = (await loraTool.execute({ query: 'cinema', arch: 'krea2' }, { signal })) as {
      confirmationRequired: boolean;
      downloadAuthorized: boolean;
      proxyProbe: { requiresProxyNotice: boolean };
    };
    expect(loraRes.confirmationRequired).toBe(true);
    expect(loraRes.downloadAuthorized).toBe(false);
    expect(loraRes.proxyProbe.requiresProxyNotice).toBe(true);

    const trainTool = harness.toolsByName.get('comfy_train_prepare')!;
    const trainRes = (await trainTool.execute(
      { baseArch: 'krea2', triggerWord: 'cinema_neo', approvedImageCount: 28 },
      { signal },
    )) as {
      started: boolean;
      requiresManualApproval: boolean;
      aiToolkitYaml: string;
      ticket: { localRiskPrecheck: { highOomRisk: boolean } };
    };
    expect(trainRes.started).toBe(false);
    expect(trainRes.requiresManualApproval).toBe(true);
    expect(trainRes.ticket.localRiskPrecheck.highOomRisk).toBe(true);
    expect(trainRes.aiToolkitYaml).toContain('trigger_word: "cinema_neo"');
  });

  it('exercises comfy_queue_control across status, Auto-Purge, idle mode, and deadlock new-seed downgrade retry', async () => {
    const harness = createHostTestHarness({
      simulatorStepDelayMs: 12,
      watchdogSilentMs: 120,
      watchdogCheckIntervalMs: 25,
      randomSeedGenerator: () => 66554433,
    });
    activeDisposers.push(() => harness.dispose());

    const signal = new AbortController().signal;
    const queueTool = harness.toolsByName.get('comfy_queue_control')!;

    // 1. Toggle idle mode & purge on cold backend
    const idleOn = (await queueTool.execute(
      { action: 'set_idle_mode', awayModeEnabled: true, pauseOnUserReturn: true },
      { signal },
    )) as { ok: boolean; idleState: { awayModeEnabled: boolean } };
    expect(idleOn.ok).toBe(true);
    expect(idleOn.idleState.awayModeEnabled).toBe(true);

    const coldPurge = (await queueTool.execute({ action: 'purge_vram' }, { signal })) as {
      ok: boolean;
      messageZh: string;
    };
    expect(coldPurge.ok).toBe(true);
    expect(coldPurge.messageZh).toContain('0MB');

    // 2. Inject silent deadlock at step 3 on high_1080p job with Seed 11223344
    harness.simulator.injectSilentDeadlock({ afterStep: 3 });
    const wsBeforeHigh = (await harness.request('GET', '/comfy-scratch/api/workspace')).res.json<{
      workspaceRevision: number;
    }>();
    const highWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'auto_run',
      tier: 'high_1080p',
    });
    await harness.request('PUT', '/comfy-scratch/api/workspace', {
      workspace: highWs,
      baseRevision: wsBeforeHigh.workspaceRevision,
    });

    const submitRes = await harness.request('POST', '/comfy-scratch/api/queue/submit', {
      workspace: highWs,
      seedOverride: 11223344,
      userApproved: true,
    });
    expect(submitRes.res.statusCode).toBe(200);
    const deadJobId = submitRes.res.json<{ job: QueueJobRecord }>().job.jobId;

    // Wait for Watchdog to detect silence, restart backend, and publish recoveryOffer
    let offerFound = false;
    for (let i = 0; i < 60; i++) {
      const statusRes = (await queueTool.execute({ action: 'status' }, { signal })) as {
        recoveryOffers: DeadlockRecoveryOffer[];
      };
      if (statusRes.recoveryOffers.some((o) => o.jobId === deadJobId)) {
        offerFound = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(offerFound).toBe(true);

    // 3. Attempting retry_deadlock with the SAME deadlocked seed MUST fail (SameSeedForbiddenError)
    const sameSeedAttempt = (await queueTool.execute(
      { action: 'retry_deadlock', jobId: deadJobId, seed: 11223344 },
      { signal },
    )) as { ok: boolean; messageZh: string };
    expect(sameSeedAttempt.ok).toBe(false);
    expect(sameSeedAttempt.messageZh).toContain('11223344');

    // 4. Valid retry_deadlock uses replacement seed (66554433) + downgraded tier (balanced_864p) & clears offer!
    harness.simulator.clearFaultInjections();
    const retryOk = (await queueTool.execute(
      { action: 'retry_deadlock', jobId: deadJobId },
      { signal },
    )) as {
      ok: boolean;
      recoveryOffers: DeadlockRecoveryOffer[];
      retriedJob: QueueJobRecord | null;
    };
    expect(retryOk.ok).toBe(true);
    expect(retryOk.retriedJob?.seed).toBe(66554433);
    expect(retryOk.retriedJob?.tier).toBe('balanced_864p');
    expect(retryOk.recoveryOffers.some((o) => o.jobId === deadJobId)).toBe(false);

    // Retry only enqueues; do not race cold-start and simulator teardown.
    await expect.poll(async () => {
      const { res } = await harness.request('GET', '/comfy-scratch/api/queue');
      const { jobs } = res.json<{ jobs: QueueJobRecord[] }>();
      return jobs.find((job) => job.jobId === retryOk.retriedJob?.jobId)?.status;
    }, { timeout: 5000, interval: 40 }).toBe('succeeded');
  });

  it('enforces auth fence on Option B popout-info & /stage HTML routes and resolves BrowserAuth vs native float', async () => {
    const harness = createHostTestHarness({
      origin: 'http://127.0.0.1:4822',
      browserAccessEnabled: true,
    });
    activeDisposers.push(() => harness.dispose());

    // 1. Both routes reject unauthenticated requests with 401
    const unauthInfo = await harness.request('GET', '/comfy-scratch/api/stage/popout-info', undefined, {});
    expect(unauthInfo.res.statusCode).toBe(401);
    const unauthStage = await harness.request('GET', '/comfy-scratch/stage', undefined, {});
    expect(unauthStage.res.statusCode).toBe(401);

    // 2. Desktop with Browser Access enabled -> official BrowserAuth URL (zero sidecar port)
    const authInfo = await harness.request('GET', '/comfy-scratch/api/stage/popout-info');
    expect(authInfo.res.statusCode).toBe(200);
    const infoOn = authInfo.res.json<{
      mode: string;
      browserAccessEnabled: boolean;
      stageUrl: string;
    }>();
    expect(infoOn.mode).toBe('browser_auth');
    expect(infoOn.browserAccessEnabled).toBe(true);
    expect(infoOn.stageUrl).toBe('http://127.0.0.1:4822/comfy-scratch/stage?token=mock-launch-token');

    // 3. Desktop with Browser Access disabled -> native_float_only fallback guidance
    harness.setBrowserAccess(false);
    const infoOff = (await harness.request('GET', '/comfy-scratch/api/stage/popout-info')).res.json<{
      mode: string;
      browserAccessEnabled: boolean;
      hintZh: string;
    }>();
    expect(infoOff.mode).toBe('native_float_only');
    expect(infoOff.browserAccessEnabled).toBe(false);
    expect(infoOff.hintZh).toContain('零端口原生浮窗');

    // 4. Standalone Stage HTML renders relative SSE, dark theme selector & deadlock recovery UI
    const stageHtml = (await harness.request('GET', '/comfy-scratch/stage?theme=dark')).res.text();
    expect(stageHtml).toContain('data-ds-dark-theme="true"');
    expect(stageHtml).toContain("new EventSource('./api/events')");
    expect(stageHtml).toContain('换新 Seed 并降一档安全重试');
    expect(stageHtml).toContain('corner-shape: round');
  });

  it('orchestrates Option B openPopoutStage across web popup, desktop BrowserAuth, and native PiP fallback', async () => {
    const store = new StudioStore({
      transport: {
        fetchPopoutInfo: async () => ({
          ok: true,
          mode: 'native_float_only',
          browserAccessEnabled: false,
          relativeStagePath: 'comfy-scratch/stage',
          hintZh: '桌面端默认关闭外部浏览器访问，已展开画中画悬浮舞台。',
        }),
      },
    });
    activeDisposers.push(() => store.dispose());

    // 1. Web mode -> same-origin popup
    const openedUrls: string[] = [];
    const webResult = await openPopoutStage({
      store,
      isDarkTheme: () => true,
      windowObj: {
        location: { protocol: 'http:' } as Location,
        open: (url) => {
          openedUrls.push(String(url));
          return {} as Window;
        },
      },
    });
    expect(webResult.opened).toBe('popup');
    expect(openedUrls[0]).toBe('comfy-scratch/stage?theme=dark');

    // 2. Desktop dsh-app: with Browser Access disabled -> PiP Floating Stage + single-line guidance
    const desktopFallback = await openPopoutStage({
      store,
      isDarkTheme: () => false,
      windowObj: {
        location: { protocol: 'dsh-app:' } as Location,
        open: () => null,
      },
    });
    expect(desktopFallback.opened).toBe('native_pip');
    expect(store.getSnapshot().pipStageOpen).toBe(true);
    expect(store.getSnapshot().popoutGuideNoticeZh).toContain('画中画悬浮舞台');
  });

  it('syncs nested job_progress, preview_frame, watchdog_deadlock, and safe new-seed retry in StudioStore', async () => {
    const retryCalls: Array<{ jobId: string; seed?: number; tier?: string }> = [];
    const store: StudioStore = new StudioStore({
      transport: {
        retryDeadlockedJob: async (params) => {
          retryCalls.push(params);
          return {
            ok: true,
            status: 'enqueued',
            job: {
              jobId: 'job-recovered-2',
              workspaceId: 'ws-test-deadlock',
              arch: 'krea2',
              tier: params.tier ?? 'balanced_864p',
              seed: params.seed ?? 998877,
              status: 'running',
              progressStep: 1,
              totalSteps: 12,
              outputImageUrls: [],
              retryForbiddenSameSeed: false,
              createdAt: new Date().toISOString(),
            },
          };
        },
      },
    });
    activeDisposers.push(() => store.dispose());

    const baseJob: QueueJobRecord = {
      jobId: 'job-live-1',
      workspaceId: store.getSnapshot().workspace.workspaceId,
      arch: 'krea2',
      tier: 'high_1080p',
      seed: 445566,
      status: 'running',
      progressStep: 5,
      totalSteps: 12,
      secPerIter: 1.92,
      outputImageUrls: [],
      retryForbiddenSameSeed: false,
      createdAt: new Date().toISOString(),
    };

    // Host broadcasts nested `{ job, backendState, queueDepth, idleQueueDepth }`
    store.applyServerEnvelope({
      seq: 1,
      type: 'job_progress',
      timestamp: new Date().toISOString(),
      payload: {
        job: baseJob,
        backendState: 'executing',
        queueDepth: 1,
        idleQueueDepth: 0,
      },
    });
    expect(store.getSnapshot().jobs[0]?.jobId).toBe('job-live-1');
    expect(store.getSnapshot().health.backendState).toBe('executing');

    // Live binary preview frame arrives over SSE
    store.applyServerEnvelope({
      seq: 2,
      type: 'preview_frame',
      timestamp: new Date().toISOString(),
      payload: {
        jobId: 'job-live-1',
        step: 6,
        totalSteps: 12,
        previewDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      },
    });
    expect(store.getSnapshot().livePreview?.step).toBe(6);
    expect(store.getSnapshot().jobs[0]?.previewDataUrl).toBe('data:image/png;base64,iVBORw0KGgo=');

    // Watchdog silent deadlock triggers 8s restart and emits recoveryOffer
    const offer: DeadlockRecoveryOffer = {
      jobId: 'job-live-1',
      forbiddenSeed: 445566,
      suggestedSeed: 998877,
      previousTier: 'high_1080p',
      downgradedTier: 'balanced_864p',
      reasonZh: '检测到静默死锁，已重启并禁止同 Seed 重排',
      recoveredInMs: 8000,
    };
    store.applyServerEnvelope({
      seq: 3,
      type: 'watchdog_deadlock',
      timestamp: new Date().toISOString(),
      payload: {
        job: { ...baseJob, status: 'deadlocked_terminated', retryForbiddenSameSeed: true },
        recoveryOffer: offer,
      },
    });
    expect(store.getSnapshot().recoveryOffers).toHaveLength(1);
    expect(store.getSnapshot().health.backendState).toBe('ready_idle');

    // Click primary "换新 Seed 并降一档安全重试" -> NEVER sends forbiddenSeed!
    const ok = await store.retryDeadlockedJob('job-live-1', 'downgrade');
    expect(ok).toBe(true);
    expect(retryCalls[0]?.seed).toBe(998877);
    expect(retryCalls[0]?.seed).not.toBe(445566);
    expect(retryCalls[0]?.tier).toBe('balanced_864p');
    expect(store.getSnapshot().recoveryOffers).toHaveLength(0);
  });

  it('renders PreviewStagePanel, DeadlockRecoveryBanner, FloatingPipStage, ToolView cards, and registers 6 toolview slots', () => {
    const store = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      transport: {},
    });
    activeDisposers.push(() => store.dispose());

    const offer: DeadlockRecoveryOffer = {
      jobId: 'job-dead-9',
      forbiddenSeed: 849201442,
      suggestedSeed: 551199223,
      previousTier: 'high_1080p',
      downgradedTier: 'balanced_864p',
      reasonZh: '静默超时触发重启',
      recoveredInMs: 8000,
    };

    store.applyServerEnvelope({
      seq: 1,
      type: 'watchdog_deadlock',
      timestamp: new Date().toISOString(),
      payload: {
        job: {
          jobId: 'job-dead-9',
          workspaceId: store.getSnapshot().workspace.workspaceId,
          arch: 'krea2',
          tier: 'high_1080p',
          seed: 849201442,
          status: 'deadlocked_terminated',
          progressStep: 6,
          totalSteps: 12,
          secPerIter: 1.88,
          outputImageUrls: [],
          retryForbiddenSameSeed: true,
          createdAt: new Date().toISOString(),
        },
        recoveryOffer: offer,
      },
    });
    store.setPipStageOpen(true);

    const wbHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store }),
    );
    expect(wbHtml).toContain('实时去噪舞台');
    expect(wbHtml).toContain('检测到 RX 9070 XT 底层静默卡死，已自动重启后端（8s 恢复就绪）');
    expect(wbHtml).toContain('换新 Seed 并降一档安全重试');
    expect(wbHtml).toContain('data-action="retry-deadlock-downgrade"');
    expect(wbHtml).toContain('仅换新 Seed 原档重试');
    expect(wbHtml).toContain('⬡ Tile 512/64');
    expect(wbHtml).toContain('画中画悬浮舞台');

    const bannerHtml = renderToStaticMarkup(
      React.createElement(DeadlockRecoveryBanner, {
        offer,
        onRetryDowngrade: () => {},
        onRetrySameTier: () => {},
      }),
    );
    expect(bannerHtml).toContain('#849201442');
    expect(bannerHtml).toContain('#551199223');

    const pipHtml = renderToStaticMarkup(
      React.createElement(FloatingPipStage, { store, snapshot: store.getSnapshot() }),
    );
    expect(pipHtml).toContain('零端口原生模式');

    const stageHtml = renderToStaticMarkup(
      React.createElement(PreviewStagePanel, {
        variant: 'dock',
        store,
        snapshot: store.getSnapshot(),
      }),
    );
    expect(stageHtml).toContain('data-stage-variant="dock"');

    // Render tool.call.toolview cards (approval CTA + succeeded image thumbnail)
    const approvalCardHtml = renderToStaticMarkup(
      React.createElement(ComfyToolViewCard, {
        phase: 'result',
        callId: 'call-1',
        toolName: 'comfy_generate_submit',
        onOpenWorkbench: () => {},
        block: {
          kind: 'tool-result',
          callId: 'call-1',
          name: 'comfy_generate_submit',
          isError: false,
          content: [{ type: 'text', text: 'awaiting user approval' }],
          meta: {
            status: 'awaiting_user_approval',
            gateMode: 'review_first',
            messageZh: '当前为先审积木再跑模式',
          },
        },
      }),
    );
    expect(approvalCardHtml).toContain('待人工审阅');
    expect(approvalCardHtml).toContain('打开右侧 Comfy 积木工坊审阅并生成');

    const imageCardHtml = renderToStaticMarkup(
      React.createElement(ComfyToolViewCard, {
        phase: 'result',
        callId: 'call-2',
        toolName: 'comfy_generate_submit',
        block: {
          kind: 'tool-result',
          callId: 'call-2',
          name: 'comfy_generate_submit',
          isError: false,
          content: [{ type: 'text', text: 'succeeded' }],
          meta: {
            status: 'succeeded',
            arch: 'krea2',
            tier: 'balanced_864p',
            seed: 778899,
            outputImageUrls: ['comfy-scratch/api/media/view?filename=out.png'],
          },
        },
      }),
    );
    expect(imageCardHtml).toContain('data-toolview-gallery="true"');
    expect(imageCardHtml).toContain('comfy-scratch/api/media/view?filename=out.png');

    // Verify clientPlugin.apply registers all 6 tool.call.toolview keys
    const registeredSlots: Array<{ name: string; key?: string }> = [];
    const mockClientCtx = {
      effect(fn: () => void | (() => void)) {
        fn();
        return () => {};
      },
      locale: {
        register: () => () => {},
        bind: () => (k: string) => k,
      },
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { float: () => {}, toggleFullscreen: () => {}, openTab: () => {} },
      layout: { selectPanel: () => {} },
      slots: {
        inject: (_name: string, factory: () => () => void) => factory(),
        register: (opts: { name: string; key?: string }) => {
          registeredSlots.push(opts);
          return () => {};
        },
      },
      inject: () => () => {},
    } as unknown as Context;
    clientPlugin.apply(mockClientCtx);
    const toolviewKeys = registeredSlots
      .filter((s) => s.name === 'tool.call.toolview')
      .map((s) => s.key)
      .sort();
    expect(toolviewKeys).toEqual([...COMFY_TOOLVIEW_KEYS].sort());

    // Confirm dark theme CSS selector covers toolview cards too
    expect(COMFY_SCRATCH_BASE_CSS.match(/data-ds-dark-theme/g)).toHaveLength(1);
    expect(COMFY_SCRATCH_BASE_CSS).toMatch(/body\[data-ds-dark-theme\] \.cs-studio-root\{[^}]*--cs-text-primary:/);
    expect(COMFY_SCRATCH_BASE_CSS.split('.cs-toolview-card{')[1]?.split('}')[0]).toContain('--cs-tv-text:var(--cs-ink');
  });

  it('closes black-box test report findings D1-D9 and V1 (AST/models render, truncation marker, tokenized/tri-state LoRA search, backend truth, VRAM purge delta, idempotent preset)', async () => {
    const missingSharedDir = 'D:\\__nonexistent_comfy_shared_d7_test__';
    const harness = createHostTestHarness({
      simulatorStepDelayMs: 5,
      comfySharedDir: missingSharedDir,
    });
    activeDisposers.push(() => harness.dispose());

    const signal = new AbortController().signal;
    const getTool = harness.toolsByName.get('comfy_workspace_get')!;
    const patchTool = harness.toolsByName.get('comfy_workspace_patch')!;
    const submitTool = harness.toolsByName.get('comfy_generate_submit')!;
    const loraTool = harness.toolsByName.get('comfy_lora_search')!;
    const queueTool = harness.toolsByName.get('comfy_queue_control')!;

    // D1 + D4 + D9: Cold backend truth + distinct render outputs for includeRawAst vs includeModels
    const rawOnlyVal = await getTool.execute(
      { includeRawAst: true, includeModels: false },
      { signal },
    );
    const modelsOnlyVal = await getTool.execute(
      { includeRawAst: false, includeModels: true },
      { signal },
    );
    const plainVal = await getTool.execute(
      { includeRawAst: false, includeModels: false },
      { signal },
    );

    const rawRendered = (
      getTool.output.render({ includeRawAst: true, includeModels: false }, rawOnlyVal)[0] as {
        text: string;
      }
    ).text;
    const modelsRendered = (
      getTool.output.render({ includeRawAst: false, includeModels: true }, modelsOnlyVal)[0] as {
        text: string;
      }
    ).text;
    const plainRendered = (
      getTool.output.render({ includeRawAst: false, includeModels: false }, plainVal)[0] as {
        text: string;
      }
    ).text;

    expect(rawRendered).not.toBe(modelsRendered);
    expect(rawRendered).toContain('Raw ScratchWorkspaceAst JSON:');
    expect(rawRendered).toContain('"rootHatId"');
    expect(modelsRendered).toContain('Local Models Scan [sharedRoot=');
    expect(modelsRendered).toContain('directoryExists=false');
    expect(plainRendered).not.toContain('Raw ScratchWorkspaceAst JSON:');
    expect(plainRendered).not.toContain('Local Models Scan');
    expect(plainRendered).toContain('mode=rx9070xt_twin');
    expect(plainRendered).toContain('verify=cold_not_listening');
    expect(plainRendered).toContain('Scratch Blocks (');
    expect(plainRendered).toContain('Compiled ComfyUI Nodes (');
    expect(plainRendered).toContain('Resolution:');

    // D8: Preset idempotency distinction (newly_applied vs already_active)
    const firstPreset = (await patchTool.execute(
      { presetId: 'delicate_brush_anime_wallpaper', tier: 'balanced_864p' },
      { signal },
    )) as { presetStatus: string; changedBlockIds: string[] };
    expect(firstPreset.presetStatus).toBe('newly_applied');
    expect(firstPreset.changedBlockIds.length).toBeGreaterThan(0);

    const secondPreset = (await patchTool.execute(
      { presetId: 'delicate_brush_anime_wallpaper', tier: 'balanced_864p' },
      { signal },
    )) as { presetStatus: string; changedBlockIds: string[] };
    expect(secondPreset.presetStatus).toBe('already_active');
    expect(secondPreset.changedBlockIds).toEqual([]);
    const secondPresetRendered = (
      patchTool.output.render({}, secondPreset)[0] as { text: string }
    ).text;
    expect(secondPresetRendered).toContain('[preset=already_active]');
    expect(secondPresetRendered).toContain('(none — idempotent no-op)');

    // D2: Long prompt (>260 chars) MUST emit explicit truncation marker + full char count (never silent cut)
    const longPrompt = Array.from(
      { length: 28 },
      (_, idx) => `glowing_butterfly_starlight_particle_${idx + 1}`,
    ).join(', ');
    expect(longPrompt.length).toBeGreaterThan(320);

    const longPatchRes = await patchTool.execute({ positivePrompt: longPrompt }, { signal });
    const longPatchRendered = (
      patchTool.output.render({}, longPatchRes)[0] as { text: string }
    ).text;
    expect(longPatchRendered).toContain(`len=${longPrompt.length} chars`);
    expect(longPatchRendered).toContain(`(truncated, shown 260 of ${longPrompt.length} chars)`);

    const getSummaryTruncated = (
      getTool.output.render(
        { includeRawAst: false },
        await getTool.execute({ includeRawAst: false }, { signal }),
      )[0] as { text: string }
    ).text;
    expect(getSummaryTruncated).toContain(`(truncated, shown 260 of ${longPrompt.length} chars)`);

    const getFullWhenRawAst = (
      getTool.output.render(
        { includeRawAst: true },
        await getTool.execute({ includeRawAst: true }, { signal }),
      )[0] as { text: string }
    ).text;
    expect(getFullWhenRawAst).toContain('glowing_butterfly_starlight_particle_28');

    // D3 + D7: Multi-keyword natural LoRA queries in rx9070xt_twin mode + explicit NO_MATCH vs OK + dirExists=false
    for (const q of [
      '电影感 胶片 光影 cinematic film lighting',
      'film grain 35mm anamorphic lens flare',
      'cinematic lighting LoRA',
    ]) {
      const searchVal = (await loraTool.execute(
        { query: q, arch: 'krea2', domesticOnly: true },
        { signal },
      )) as {
        remoteStatus: string;
        candidateCount: number;
        localScan: { directoryExists: boolean };
      };
      expect(searchVal.remoteStatus).toBe('OK');
      expect(searchVal.candidateCount).toBeGreaterThanOrEqual(1);
      expect(searchVal.localScan.directoryExists).toBe(false);
      const renderedLora = (loraTool.output.render({}, searchVal)[0] as { text: string }).text;
      expect(renderedLora).toContain('remoteStatus=OK');
      expect(renderedLora).toContain('dirExists=false');
    }

    const noMatchVal = (await loraTool.execute(
      { query: 'zzz_nonexistent_lora_token_999', arch: 'universal', domesticOnly: true },
      { signal },
    )) as { remoteStatus: string; candidateCount: number };
    expect(noMatchVal.remoteStatus).toBe('NO_MATCH');
    expect(noMatchVal.candidateCount).toBe(0);

    // D3 (UNREACHABLE): Simulated TLS handshake failure on all domestic sources must report UNREACHABLE, never NO_MATCH
    const brokenTlsHarness = createHostTestHarness({
      loraEndpoints: {
        modelscopeProbeUrl: 'http://127.0.0.1:1/probe',
        modelscopeSearchUrl: 'http://127.0.0.1:1/search',
        liblibProbeUrl: 'http://127.0.0.1:1/probe',
        liblibSearchUrl: 'http://127.0.0.1:1/search',
      },
      loraFetchImpl: async () => {
        throw new Error('SSL_ERROR_SYSCALL (simulated rc=35 TLS reset)');
      },
    });
    activeDisposers.push(() => brokenTlsHarness.dispose());
    const brokenLoraTool = brokenTlsHarness.toolsByName.get('comfy_lora_search')!;
    const brokenVal = (await brokenLoraTool.execute(
      { query: 'cinematic lighting', arch: 'universal', domesticOnly: true },
      { signal },
    )) as {
      remoteStatus: string;
      candidateCount: number;
      sourceErrors: Array<{ source: string; message: string }>;
    };
    expect(brokenVal.remoteStatus).toBe('UNREACHABLE');
    expect(brokenVal.candidateCount).toBe(0);
    expect(brokenVal.sourceErrors.length).toBeGreaterThanOrEqual(2);
    const brokenRendered = (brokenLoraTool.output.render({}, brokenVal)[0] as { text: string }).text;
    expect(brokenRendered).toContain('remoteStatus=UNREACHABLE');
    expect(brokenRendered).toContain('Source Transport Errors:');

    // D4 + D5 + D6: Warm backend probed /system_stats + manual vs auto_idle purge breakdown + reclaimed VRAM MB
    const wsCurrentResp = (await harness.request('GET', '/comfy-scratch/api/workspace')).res.json<{
      workspace: ScratchWorkspaceAst;
      workspaceRevision: number;
    }>();
    const wsCurrent = wsCurrentResp.workspace;
    await harness.request('PUT', '/comfy-scratch/api/workspace', {
      workspace: { ...wsCurrent, gateMode: 'auto_run' },
      baseRevision: wsCurrentResp.workspaceRevision,
    });
    const runRes = (await submitTool.execute(
      { targetQueue: 'normal', waitForCompletion: true },
      { signal },
    )) as { status: string };
    expect(runRes.status).toBe('succeeded');

    const warmStatusVal = await queueTool.execute({ action: 'status' }, { signal });
    const warmStatusText = (queueTool.output.render({}, warmStatusVal)[0] as { text: string }).text;
    expect(warmStatusText).toContain('verify=probed_system_stats');
    expect(warmStatusText).toContain('endpoint=http://127.0.0.1:');

    const purgeVal = (await queueTool.execute({ action: 'purge_vram' }, { signal })) as {
      purgeAudit: { manualPurgeCount: number; autoPurgeCount: number };
      purgeResult: { reclaimedVramBytes: number };
    };
    expect(purgeVal.purgeAudit.manualPurgeCount).toBe(1);
    expect(purgeVal.purgeAudit.autoPurgeCount).toBe(0);
    expect(purgeVal.purgeResult.reclaimedVramBytes).toBeGreaterThan(1_000_000_000);
    const purgeRendered = (queueTool.output.render({}, purgeVal)[0] as { text: string }).text;
    expect(purgeRendered).toContain('manual=1, auto_idle=0, lastReason=manual');
    expect(purgeRendered).toContain('释放 +');

    // V1: Stage fit mode scales small preview/simulator PNGs to fill viewport while 1:1 preserves intrinsic pixels
    expect(COMFY_SCRATCH_BASE_CSS).toMatch(/\.cs-stage-img\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;/s);
    expect(COMFY_SCRATCH_BASE_CSS).toMatch(
      /\.cs-stage-viewport--actual\s+\.cs-stage-img\s*\{[^}]*width:\s*auto;[^}]*height:\s*auto;/s,
    );
    const standaloneHtml = renderStandaloneStageHtml({ initialTheme: 'dark' });
    expect(standaloneHtml).toMatch(/\.pop-image\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;/s);
    expect(standaloneHtml).toContain('<svg class="pop-icon"');
    expect(standaloneHtml).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(COMFY_SCRATCH_BASE_CSS).toMatch(
      /@container\s*\(min-width:\s*780px\)\s*\{[\s\S]*?\.cs-palette-toggle-btn\s*\{\s*display:\s*none;\s*\}/,
    );
  });

  it('persists, applies, protects, and renders T010 custom workflow templates across Agent Tools, HTTP API, and Workbench UI', async () => {
    const tmpSharedDir = await mkdtemp(path.join(os.tmpdir(), 'comfy-t010-presets-'));
    activeDisposers.push(() => rm(tmpSharedDir, { recursive: true, force: true }));

    const harness = createHostTestHarness({ comfySharedDir: tmpSharedDir });
    activeDisposers.push(() => harness.dispose());

    const signal = new AbortController().signal;
    const patchTool = harness.toolsByName.get('comfy_workspace_patch')!;
    const presetTool = harness.toolsByName.get('comfy_preset_manage')!;

    // 1. Assemble an Illustrious + Pixel Art LoRA workflow via comfy_workspace_patch
    const patchRes = (await patchTool.execute(
      {
        presetId: 'delicate_brush_anime_wallpaper',
        positivePrompt: '1girl, rooftop sunset, pixel art, masterpiece, <lora:pixel>',
        addLora: {
          loraName: 'illustrious_pixel_art_xl.safetensors',
          arch: 'illustrious',
          strengthModel: 0.8,
        },
      },
      { signal },
    )) as { ok: boolean; applied: boolean };
    expect(patchRes.ok).toBe(true);
    expect(patchRes.applied).toBe(true);

    // 2. Save via comfy_preset_manage (action='save') & verify pure-text render + disk persistence
    const savedRes = (await presetTool.execute(
      {
        action: 'save',
        labelZh: '像素黄昏壁纸 <Illustrious>',
      },
      { signal },
    )) as {
      ok: boolean;
      activePresetId: string | null;
      savedPreset: { presetId: string; arch: string; loraNames: string[]; summaryZh: string } | null;
      submittedToQueue: boolean;
    };
    expect(savedRes.ok).toBe(true);
    expect(savedRes.submittedToQueue).toBe(false);
    expect(savedRes.savedPreset?.presetId).toMatch(/^custom_/);
    expect(savedRes.savedPreset?.arch).toBe('illustrious');
    expect(savedRes.savedPreset?.loraNames).toContain('illustrious_pixel_art_xl.safetensors');
    const customId = savedRes.savedPreset!.presetId;

    const renderedSaveText = (presetTool.output.render({ action: 'save' }, savedRes)[0] as { text: string }).text;
    expect(renderedSaveText).toContain(customId);
    expect(renderedSaveText).not.toMatch(/<[a-z]+/i);

    const diskPath = path.join(tmpSharedDir, 'templates', 'custom-presets.json');
    const diskJson = JSON.parse(await readFile(diskPath, 'utf8')) as {
      schemaVersion: number;
      presets: CustomStylePresetRecord[];
    };
    expect(diskJson.schemaVersion).toBe(1);
    expect(diskJson.presets).toHaveLength(1);
    expect(diskJson.presets[0]?.presetId).toBe(customId);
    expect(diskJson.presets[0]?.workspace.gateMode).toBe('review_first');

    // 3. Built-in presets are strictly protected against overwrite & deletion
    const overwriteBuiltin = (await presetTool.execute(
      {
        action: 'save',
        presetId: 'break_dimension_cinema_lighting',
        labelZh: '非法覆盖官方预设',
      },
      { signal },
    )) as { ok: boolean; messageZh: string };
    expect(overwriteBuiltin.ok).toBe(false);
    expect(overwriteBuiltin.messageZh).toContain('受保护');

    const deleteBuiltin = (await presetTool.execute(
      {
        action: 'delete',
        presetId: 'break_dimension_cinema_lighting',
      },
      { signal },
    )) as { ok: boolean; messageZh: string };
    expect(deleteBuiltin.ok).toBe(false);
    expect(deleteBuiltin.messageZh).toContain('保护');

    // 4. Switch to built-in Krea 2 preset, then re-apply saved custom template via comfy_workspace_patch by title
    const backToKrea = (await presetTool.execute(
      {
        action: 'apply',
        presetId: 'break_dimension_cinema_lighting',
      },
      { signal },
    )) as { ok: boolean; activePresetId: string | null };
    expect(backToKrea.ok).toBe(true);
    expect(backToKrea.activePresetId).toBe('break_dimension_cinema_lighting');

    const expandCustomViaPatch = (await patchTool.execute(
      {
        presetId: '像素黄昏壁纸 <Illustrious>',
        tier: 'high_1080p',
      },
      { signal },
    )) as {
      ok: boolean;
      applied: boolean;
      presetStatus: string;
      submittedToQueue: boolean;
      summary: { arch: string; tier: string; gateMode: string; loraNames: string[] };
    };
    expect(expandCustomViaPatch.ok).toBe(true);
    expect(expandCustomViaPatch.applied).toBe(true);
    expect(expandCustomViaPatch.presetStatus).toBe('newly_applied');
    expect(expandCustomViaPatch.submittedToQueue).toBe(false);
    expect(expandCustomViaPatch.summary.arch).toBe('illustrious');
    expect(expandCustomViaPatch.summary.tier).toBe('high_1080p');
    expect(expandCustomViaPatch.summary.gateMode).toBe('review_first');
    expect(expandCustomViaPatch.summary.loraNames).toContain('illustrious_pixel_art_xl.safetensors');

    const unknownPresetPatch = (await patchTool.execute(
      { presetId: 'custom_does_not_exist_999' },
      { signal },
    )) as { ok: boolean; applied: boolean; presetStatus: string };
    expect(unknownPresetPatch.ok).toBe(false);
    expect(unknownPresetPatch.applied).toBe(false);
    expect(unknownPresetPatch.presetStatus).toBe('not_found');

    // 5. Simulate DSH restart on same ComfyUI-Shared folder & test HTTP routes + sec-fetch-site fence
    const restartedHarness = createHostTestHarness({ comfySharedDir: tmpSharedDir });
    activeDisposers.push(() => restartedHarness.dispose());

    const listResp = await restartedHarness.request('GET', '/comfy-scratch/api/presets');
    expect(listResp.res.statusCode).toBe(200);
    const listBody = listResp.res.json<{ ok: boolean; customPresets: CustomStylePresetRecord[] }>();
    expect(listBody.ok).toBe(true);
    expect(listBody.customPresets).toHaveLength(1);
    expect(listBody.customPresets[0]?.presetId).toBe(customId);

    const crossSiteSave = await restartedHarness.request(
      'POST',
      '/comfy-scratch/api/presets/save',
      { labelZh: 'CSRF' },
      { 'x-dsh-desktop-renderer': 'valid', 'sec-fetch-site': 'cross-site' },
    );
    expect(crossSiteSave.res.statusCode).toBe(403);

    const httpSaveResp = await restartedHarness.request('POST', '/comfy-scratch/api/presets/save', {
      labelZh: '雨夜霓虹人像 · Krea2',
      summaryZh: 'Krea 2 · 雨窗光斑与 85mm 景深',
    });
    expect(httpSaveResp.res.statusCode).toBe(200);
    const httpSaved = httpSaveResp.res.json<{
      ok: boolean;
      preset: CustomStylePresetRecord;
      customPresets: CustomStylePresetRecord[];
    }>();
    expect(httpSaved.ok).toBe(true);
    expect(httpSaved.customPresets).toHaveLength(2);

    // 6. StudioStore + ComfyScratchWorkbench SSR + ComfyToolViewCard rendering
    const uiStore = new StudioStore({
      initialCustomPresets: httpSaved.customPresets,
      transport: {},
    });
    uiStore.setGateMode('auto_run');
    expect(uiStore.applyCustomPreset(customId)).toBe(true);
    expect(uiStore.getSnapshot().activePresetId).toBe(customId);
    // Preserves caller's gateMode rather than clobbering it
    expect(uiStore.getSnapshot().workspace.gateMode).toBe('auto_run');

    const workbenchHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store: uiStore }),
    );
    expect(workbenchHtml).toContain(`data-preset-card="${customId}"`);
    expect(workbenchHtml).toContain('★ 自定义');
    expect(workbenchHtml).toContain('存为自定义模板');
    expect(workbenchHtml).toContain('data-action="open-save-preset"');

    const toolCardHtml = renderToStaticMarkup(
      React.createElement(ComfyToolViewCard, {
        phase: 'result',
        callId: 'tc-preset-1',
        toolName: 'comfy_preset_manage',
        block: {
          kind: 'tool-result',
          callId: 'tc-preset-1',
          name: 'comfy_preset_manage',
          content: presetTool.output.render({ action: 'save' }, savedRes),
          meta: presetTool.output.presentationMeta?.({ action: 'save' }, savedRes) ?? {},
          isError: false,
        },
      }),
    );
    expect(toolCardHtml).toContain('管理自定义模板');
    expect(toolCardHtml).toContain('已完成');

    // 7. Delete custom preset via HTTP and verify cleanup
    const delResp = await restartedHarness.request('POST', '/comfy-scratch/api/presets/delete', {
      presetId: customId,
    });
    expect(delResp.res.statusCode).toBe(200);
    expect(
      delResp.res.json<{ customPresets: CustomStylePresetRecord[] }>().customPresets,
    ).toHaveLength(1);
    uiStore.dispose();
  });
});
