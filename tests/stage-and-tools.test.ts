import { EventEmitter } from 'node:events';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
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
import {
  buildPresetWorkspaceAst,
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
      autoPurgeIdleMs: 60_000,
    },
    {
      simulator,
      watchdogCheckIntervalMs: options?.watchdogCheckIntervalMs ?? 20,
      ...(options?.randomSeedGenerator ? { randomSeedGenerator: options.randomSeedGenerator } : {}),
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
      for (const cleanup of effects) cleanup();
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
  it('registers all 6 DeepSeek Agent Tools with dsh-tools JSON Schema compliance, pure-text render & clean disposal', async () => {
    const harness = createHostTestHarness();
    activeDisposers.push(() => harness.dispose());

    expect([...harness.toolsByName.keys()].sort()).toEqual([...COMFY_AGENT_TOOL_NAMES].sort());

    for (const def of harness.toolsByName.values()) {
      assertDshToolsJsonSchemaSubset(def.parameters, `${def.name}.parameters`);
      assertDshToolsJsonSchemaSubset(def.output.schema, `${def.name}.output.schema`);
    }

    expect(harness.toolsByName.get('comfy_workspace_get')?.isConcurrencySafe?.({})).toBe(true);
    expect(harness.toolsByName.get('comfy_lora_search')?.isConcurrencySafe?.({ query: 'film' })).toBe(true);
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

    // 3. User explicitly switches top bar to auto_run via PUT /api/workspace
    const wsGet = (await harness.request('GET', '/comfy-scratch/api/workspace')).res.json<{
      workspace: ScratchWorkspaceAst;
    }>();
    const autoRunWs: ScratchWorkspaceAst = { ...wsGet.workspace, gateMode: 'auto_run' };
    const putRes = await harness.request('PUT', '/comfy-scratch/api/workspace', {
      workspace: autoRunWs,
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
    const highWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'auto_run',
      tier: 'high_1080p',
    });
    await harness.request('PUT', '/comfy-scratch/api/workspace', { workspace: highWs });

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
    expect(wbHtml).toContain('🎲 换新 Seed 并降一档安全重试');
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
    expect(COMFY_SCRATCH_BASE_CSS).toContain('body[data-ds-dark-theme] .cs-toolview-card');
  });
});
