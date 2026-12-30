import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ComfyScratchWorkbench,
  ComfyToolViewCard,
  StudioStore,
  TrainingStudioDrawer,
} from '../src/client/index.js';
import type { ToolDefinition, WebRoute } from '../src/dsh-ambient.js';
import * as hostPlugin from '../src/host/index.js';
import {
  buildAiToolkitYamlConfig,
  buildVerificationCanvasWorkspace,
  estimateCloudTrainingCost,
  evaluateLocalHardwareRiskPrecheck,
  RX9070XT_VRAM_BYTES,
  TrainerHub,
  TrainerHubError,
  WINDOWS_PAGEFILE_BYTES,
} from '../src/host/trainer-hub.js';
import { verifySafetensorsFile } from '../src/host/lora-hub.js';
import {
  buildPresetWorkspaceAst,
  type QueueJobRecord,
  type SseEventEnvelope,
  type TrainingSessionSnapshot,
  type TrainingVerifyCanvasResultPayload,
} from '../src/shared/index.js';
import {
  encodeDeterministicPng,
  parsePngHeader,
  Rx9070XtSimulator,
  TrainerCloudSimulator,
  type SimulatedTrainingFaultKind,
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

function createTrainingHostHarness(options: {
  readonly sharedDir: string;
  readonly trainerSim: TrainerCloudSimulator;
  readonly comfySim?: Rx9070XtSimulator;
  readonly pollIntervalMs?: number;
  readonly rejectUnauthorized?: boolean;
}) {
  const routes: WebRoute[] = [];
  const toolsByName = new Map<string, ToolDefinition>();
  const cleanups: Array<() => void> = [];

  const mockCtx = {
    webServer: {
      register(route: WebRoute) {
        routes.push(route);
        return () => {
          const idx = routes.indexOf(route);
          if (idx >= 0) routes.splice(idx, 1);
        };
      },
    },
    connection: {
      requestRejection({ headers }: { headers: IncomingHttpHeaders }) {
        if (options.rejectUnauthorized && headers['x-test-auth'] !== 'ok') {
          return 401;
        }
        return undefined;
      },
      browserAccessEnabled: false,
    },
    tools: {
      register(def: ToolDefinition) {
        toolsByName.set(def.name, def);
        return () => {
          toolsByName.delete(def.name);
        };
      },
    },
    effect(fn: () => void | (() => void)) {
      const dispose = fn();
      if (typeof dispose === 'function') cleanups.push(dispose);
      return () => {};
    },
    on() {
      return () => {};
    },
    get() {
      return undefined;
    },
  } as unknown as Context;

  hostPlugin.apply(
    mockCtx,
    {
      comfySharedDir: options.sharedDir,
      simulatorMode: 'rx9070xt_twin',
      defaultGateMode: 'review_first',
      defaultTier: 'balanced_864p',
      autoPurgeIdleMs: 60_000,
    },
    {
      ...(options.comfySim ? { simulator: options.comfySim } : {}),
      trainerSimulator: options.trainerSim,
      trainerPollIntervalMs: options.pollIntervalMs ?? 25,
      runtimeTempDir: options.sharedDir,
    },
  );

  const route = routes[0];
  if (!route) throw new Error('Expected /comfy-scratch route registration');

  const request = async (
    method: string,
    urlPath: string,
    body?: unknown,
    headers: IncomingHttpHeaders = { 'x-test-auth': 'ok', 'sec-fetch-site': 'same-origin' },
  ) => {
    const req = createMockRequest(method, urlPath, headers, body);
    const res = createMockResponse();
    await route.handler(req, res as unknown as ServerResponse);
    return { req, res };
  };

  const openSseCapture = () => {
    const req = createMockRequest('GET', '/comfy-scratch/api/events', { 'x-test-auth': 'ok' });
    const res = createMockResponse();
    void route.handler(req, res as unknown as ServerResponse);
    return {
      readEnvelopes(): SseEventEnvelope[] {
        const raw = res.text();
        const results: SseEventEnvelope[] = [];
        for (const chunk of raw.split('\n\n')) {
          const dataLine = chunk
            .split('\n')
            .find((line) => line.startsWith('data: '));
          if (!dataLine) continue;
          try {
            results.push(JSON.parse(dataLine.slice(6)) as SseEventEnvelope);
          } catch {
            // ignore partial frame
          }
        }
        return results;
      },
      close() {
        req.emit('close');
      },
    };
  };

  return {
    toolsByName,
    request,
    openSseCapture,
    async dispose() {
      for (const cleanup of cleanups) {
        cleanup();
      }
      await options.trainerSim.stop();
      if (options.comfySim) {
        await options.comfySim.stop();
      }
    },
  };
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Condition not satisfied within ${timeoutMs}ms`);
}

describe('T007 — Cloud ai-toolkit Training Hub, Hardware Risk Precheck & Drawer UI', () => {
  const cleanupTasks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupTasks.length > 0) {
      const fn = cleanupTasks.pop();
      if (fn) await fn();
    }
  });

  it('generates authentic ostris/ai-toolkit YAML, itemized cloud cost breakdowns, and 16GB VRAM + tight pagefile risk prechecks', () => {
    const kreaYaml = buildAiToolkitYamlConfig({
      baseArch: 'krea2',
      triggerWord: 'cinema_neo',
      datasetDir: 'X:\\example\\ComfyUI-Shared\\datasets\\tr_1',
      steps: 1200,
      loraRank: 16,
      learningRate: 0.0001,
      providerId: 'runpod',
    });
    expect(kreaYaml).toContain('job: extension');
    expect(kreaYaml).toContain('type: sd_trainer');
    expect(kreaYaml).toContain('trigger_word: "cinema_neo"');
    expect(kreaYaml).toContain('krea2_turbo_fp8_scaled.safetensors');
    expect(kreaYaml).toContain('noise_scheduler: flowmatch');
    expect(kreaYaml).toContain('format: safetensors');
    expect(kreaYaml).toContain('guidance_scale: 1');

    const illYaml = buildAiToolkitYamlConfig({
      baseArch: 'illustrious',
      triggerWord: 'brush_star',
      datasetDir: 'X:\\example\\ComfyUI-Shared\\datasets\\tr_2',
      steps: 1600,
      loraRank: 32,
      learningRate: 0.00015,
      providerId: 'autodl',
    });
    expect(illYaml).toContain('illustrious_xl_v1.safetensors');
    expect(illYaml).toContain('is_xl: true');
    expect(illYaml).toContain('shuffle_tokens: true');
    expect(illYaml).toContain('keep_tokens: 1');
    expect(illYaml).toContain('linear: 32');

    const runpodCost = estimateCloudTrainingCost({
      baseArch: 'krea2',
      providerId: 'runpod',
      approvedImageCount: 28,
      steps: 1200,
      loraRank: 16,
    });
    expect(runpodCost.cloudCostEstimate.currency).toBe('USD');
    expect(runpodCost.cloudCostEstimate.estimatedAmount).toBeCloseTo(
      (runpodCost.cloudCostEstimate.computeAmount ?? 0) +
        (runpodCost.cloudCostEstimate.storageTransferAmount ?? 0),
      2,
    );

    const autodlCost = estimateCloudTrainingCost({
      baseArch: 'illustrious',
      providerId: 'autodl',
      approvedImageCount: 24,
      steps: 1600,
      loraRank: 16,
    });
    expect(autodlCost.cloudCostEstimate.currency).toBe('CNY');
    expect(autodlCost.cloudCostEstimate.providerName).toContain('AutoDL');

    const modalCost = estimateCloudTrainingCost({
      baseArch: 'krea2',
      providerId: 'modal',
      approvedImageCount: 28,
      steps: 1200,
      loraRank: 16,
    });
    expect(modalCost.estimatedMinutes).toBeLessThan(runpodCost.estimatedMinutes);

    const kreaRisk = evaluateLocalHardwareRiskPrecheck({ baseArch: 'krea2', loraRank: 16 });
    expect(kreaRisk.vramTotalBytes).toBe(RX9070XT_VRAM_BYTES);
    expect(kreaRisk.pagefileTotalBytes).toBe(WINDOWS_PAGEFILE_BYTES);
    expect(kreaRisk.highOomRisk).toBe(true);
    expect(kreaRisk.riskLevel).toBe('critical');
    expect(kreaRisk.warningZh).toContain('17.43GB');
    expect(kreaRisk.warningZh).toContain('8.0GB');

    const illRisk = evaluateLocalHardwareRiskPrecheck({ baseArch: 'illustrious', loraRank: 16 });
    expect(illRisk.highOomRisk).toBe(false);
    expect(illRisk.riskLevel).toBe('elevated');
    expect(illRisk.warningZh).toContain('8.0GB');

    const illHighRankRisk = evaluateLocalHardwareRiskPrecheck({
      baseArch: 'illustrious',
      loraRank: 64,
    });
    expect(illHighRankRisk.highOomRisk).toBe(true);
  });

  it('supports multi-source dataset import (local drop, local folder + sidecar .txt, AI web ref, multiview synth), caption proofreading, and grid invalidation on edits', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-t007-dataset-'));
    const sharedDir = path.join(tmpRoot, 'ComfyUI-Shared');
    const localFolder = path.join(tmpRoot, 'local-raw-pics');
    const trainerSim = new TrainerCloudSimulator({ stepDelayMs: 20, totalSimTicks: 4 });
    cleanupTasks.push(async () => {
      await trainerSim.stop();
      await rm(tmpRoot, { recursive: true, force: true });
    });

    const started = await trainerSim.start();
    const hub = new TrainerHub({
      settings: { comfySharedDir: sharedDir, cloudTrainerApiKey: '' },
      cloudWorkerBaseUrl: started.baseUrl,
      pollIntervalMs: 20,
    });
    cleanupTasks.push(async () => hub.dispose());

    const draft = hub.createOrUpdateSession({
      baseArch: 'krea2',
      triggerWord: 'velvet_cinema',
    });

    // 1. Local drag-and-drop PNG import
    const samplePng = encodeDeterministicPng({
      width: 128,
      height: 160,
      step: 12,
      totalSteps: 12,
      seed: 101,
      arch: 'krea2',
    });
    const dropRes = await hub.importDatasetImages({
      sessionId: draft.sessionId,
      mode: 'local_drop',
      files: [
        {
          filename: 'hero_portrait.png',
          dataUrl: `data:image/png;base64,${samplePng.toString('base64')}`,
          caption: 'warm studio portrait with natural skin grain',
        },
      ],
    });
    expect(dropRes.addedCount).toBe(1);
    expect(dropRes.session.images[0]?.source).toBe('local_drop');
    expect(dropRes.session.images[0]?.width).toBe(128);
    expect(dropRes.session.images[0]?.height).toBe(160);
    expect(dropRes.session.images[0]?.caption).toContain('velvet_cinema');

    // 2. Local folder import with sidecar .txt caption
    await mkdir(localFolder, { recursive: true });
    await writeFile(path.join(localFolder, 'shot_a.png'), samplePng);
    await writeFile(
      path.join(localFolder, 'shot_a.txt'),
      'golden hour rim lighting, dramatic shadows',
      'utf8',
    );
    const folderRes = await hub.importDatasetImages({
      sessionId: draft.sessionId,
      mode: 'local_folder',
      folderPath: localFolder,
    });
    expect(folderRes.addedCount).toBe(1);
    expect(folderRes.session.images[1]?.source).toBe('local_folder');
    expect(folderRes.session.images[1]?.caption).toContain('golden hour rim lighting');

    // 3. AI web reference + local multiview synthesis via isolated TrainerCloudSimulator
    const webRes = await hub.importDatasetImages({
      sessionId: draft.sessionId,
      mode: 'ai_web_ref',
      count: 12,
    });
    const synthRes = await hub.importDatasetImages({
      sessionId: draft.sessionId,
      mode: 'local_synth_multiview',
      count: 8,
    });
    expect(webRes.addedCount).toBe(12);
    expect(synthRes.addedCount).toBe(8);
    expect(synthRes.session.includedCount).toBe(22);
    // Regression check from browser QA: collected captions must NOT duplicate the trigger word
    for (const img of synthRes.session.images) {
      expect(img.caption.toLowerCase()).not.toContain('velvet_cinema, velvet_cinema');
    }

    // 4. Read staged PNG thumbnail safely
    const firstId = synthRes.session.images[0]!.imageId;
    const stagedImg = await hub.readStagedImage(draft.sessionId, firstId);
    expect(stagedImg).not.toBeNull();
    expect(stagedImg!.contentType).toBe('image/png');
    expect(parsePngHeader(stagedImg!.bytes).width).toBe(128);

    // 5. Confirm curation grid -> mints cryptographic confirmationToken
    const confirmed = await hub.confirmDatasetGrid(draft.sessionId);
    expect(confirmed.gridConfirmed).toBe(true);
    expect(confirmed.ticket.confirmationToken).toBeTruthy();

    // 6. Editing a caption or toggling inclusion invalidates prior grid confirmation & token
    const curated = await hub.curateDataset({
      sessionId: draft.sessionId,
      action: 'update_caption',
      imageId: firstId,
      caption: 'velvet_cinema, close-up anamorphic film portrait, verified',
    });
    expect(curated.gridConfirmed).toBe(false);
    expect(curated.ticket.confirmationToken).toBeUndefined();
    expect(curated.images[0]?.captionVerified).toBe(true);

    // Verify sidecar .txt written on disk inside ComfyUI-Shared/datasets/<sessionId>
    const stagedDir = path.join(sharedDir, 'datasets', draft.sessionId);
    const stagedFiles = await readdir(stagedDir);
    const firstTxt = stagedFiles.find((f) => f.startsWith('01_') && f.endsWith('.txt'));
    expect(firstTxt).toBeDefined();
    const diskCaption = await readFile(path.join(stagedDir, firstTxt!), 'utf8');
    expect(diskCaption).toContain('close-up anamorphic film portrait, verified');
  });

  it('strictly enforces manual approval (zero auto_run exemption, grid lock, single-use token, local risk ack, and token redaction from comfy_train_prepare)', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-t007-gates-'));
    const sharedDir = path.join(tmpRoot, 'ComfyUI-Shared');
    const trainerSim = new TrainerCloudSimulator({ stepDelayMs: 15, totalSimTicks: 3 });
    const harness = createTrainingHostHarness({
      sharedDir,
      trainerSim,
      pollIntervalMs: 20,
      rejectUnauthorized: true,
    });
    cleanupTasks.push(async () => {
      await harness.dispose();
      await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // Security fence check: unauthenticated & cross-site writes blocked
    const unauth = await harness.request('GET', '/comfy-scratch/api/training/state', undefined, {});
    expect(unauth.res.statusCode).toBe(401);
    const crossSite = await harness.request(
      'POST',
      '/comfy-scratch/api/training/approve',
      { userApproved: true },
      { 'x-test-auth': 'ok', 'sec-fetch-site': 'cross-site' },
    );
    expect(crossSite.res.statusCode).toBe(403);

    // Switch workspace to `auto_run` mode — training MUST STILL NEVER be exempted!
    const wsBeforeAuto = (await harness.request('GET', '/comfy-scratch/api/workspace')).res.json<{
      workspaceRevision: number;
    }>();
    const autoWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'auto_run',
      tier: 'balanced_864p',
    });
    await harness.request('PUT', '/comfy-scratch/api/workspace', {
      workspace: autoWs,
      baseRevision: wsBeforeAuto.workspaceRevision,
    });

    // Agent calls `comfy_train_prepare` -> prepares draft, NEVER starts, NEVER leaks confirmationToken
    const sse = harness.openSseCapture();
    const trainTool = harness.toolsByName.get('comfy_train_prepare')!;
    const toolRes = (await trainTool.execute(
      { baseArch: 'krea2', triggerWord: 'neon_velvet', approvedImageCount: 24, cloudProviderId: 'autodl' },
      { signal: new AbortController().signal },
    )) as {
      ok: boolean;
      started: boolean;
      requiresManualApproval: boolean;
      autoRunExemptBlocked: boolean;
      sessionId: string;
      ticket: { ticketId: string; confirmationToken?: string; localRiskPrecheck: { highOomRisk: boolean } };
      aiToolkitYaml: string;
    };

    expect(toolRes.ok).toBe(true);
    expect(toolRes.started).toBe(false);
    expect(toolRes.requiresManualApproval).toBe(true);
    expect(toolRes.autoRunExemptBlocked).toBe(true);
    expect(toolRes.ticket.confirmationToken).toBeUndefined();
    expect(toolRes.ticket.localRiskPrecheck.highOomRisk).toBe(true);
    expect(toolRes.aiToolkitYaml).toContain('trigger_word: "neon_velvet"');
    expect(sse.readEnvelopes().some((e) => e.type === 'training_status')).toBe(true);
    sse.close();

    // 1. Attempting approve with `userApproved: false` in `auto_run` mode MUST return 403
    const deniedAutoRun = await harness.request('POST', '/comfy-scratch/api/training/approve', {
      sessionId: toolRes.sessionId,
      ticketId: toolRes.ticket.ticketId,
      confirmationToken: 'forged',
      userApproved: false,
    });
    expect(deniedAutoRun.res.statusCode).toBe(403);
    expect(deniedAutoRun.res.json().code).toBe('MANUAL_APPROVAL_REQUIRED');
    expect(String(deniedAutoRun.res.json().error)).toContain('自动直出');

    // 2. Attempting approve before confirming dataset grid MUST return 422
    const deniedNoGrid = await harness.request('POST', '/comfy-scratch/api/training/approve', {
      sessionId: toolRes.sessionId,
      ticketId: toolRes.ticket.ticketId,
      confirmationToken: 'forged',
      userApproved: true,
    });
    expect(deniedNoGrid.res.statusCode).toBe(422);
    expect(deniedNoGrid.res.json().code).toBe('GRID_NOT_CONFIRMED');

    // 3. Import dataset & confirm grid -> get real UI confirmationToken
    await harness.request('POST', '/comfy-scratch/api/training/dataset/import', {
      sessionId: toolRes.sessionId,
      mode: 'local_synth_multiview',
      count: 6,
    });
    const confirmRes = await harness.request('POST', '/comfy-scratch/api/training/dataset/confirm', {
      sessionId: toolRes.sessionId,
    });
    expect(confirmRes.res.statusCode).toBe(200);
    const confirmedSession = confirmRes.res.json<{ session: TrainingSessionSnapshot }>().session;
    const validToken = confirmedSession.ticket.confirmationToken!;
    expect(validToken).toBeTruthy();

    // 4. Forged confirmationToken rejected with 403
    const forgedRes = await harness.request('POST', '/comfy-scratch/api/training/approve', {
      sessionId: toolRes.sessionId,
      ticketId: confirmedSession.ticket.ticketId,
      confirmationToken: '000000000000000000000000000000000000000000000000',
      userApproved: true,
    });
    expect(forgedRes.res.statusCode).toBe(403);
    expect(forgedRes.res.json().code).toBe('INVALID_CONFIRMATION_TOKEN');

    // 5. Switching to local_rocm_reserved requires explicit `acknowledgedLocalRisk: true`
    const switchLocal = await harness.request('POST', '/comfy-scratch/api/training/session', {
      sessionId: toolRes.sessionId,
      targetMode: 'local_rocm_reserved',
    });
    const localSession = switchLocal.res.json<{ session: TrainingSessionSnapshot }>().session;
    const localToken = localSession.ticket.confirmationToken!;
    const deniedLocalNoAck = await harness.request('POST', '/comfy-scratch/api/training/approve', {
      sessionId: toolRes.sessionId,
      ticketId: localSession.ticket.ticketId,
      confirmationToken: localToken,
      userApproved: true,
      acknowledgedLocalRisk: false,
    });
    expect(deniedLocalNoAck.res.statusCode).toBe(422);
    expect(deniedLocalNoAck.res.json().code).toBe('LOCAL_RISK_ACK_REQUIRED');

    // 6. Expired ticket rejected
    let nowMs = 1_700_000_000_000;
    const expiringHub = new TrainerHub({
      settings: { comfySharedDir: sharedDir, cloudTrainerApiKey: '' },
      cloudWorkerBaseUrl: (await trainerSim.start()).baseUrl,
      ticketTtlMs: 5_000,
      now: () => nowMs,
    });
    cleanupTasks.push(async () => expiringHub.dispose());
    const expDraft = expiringHub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'ttl_test' });
    await expiringHub.importDatasetImages({ sessionId: expDraft.sessionId, mode: 'ai_web_ref', count: 2 });
    const expConfirmed = await expiringHub.confirmDatasetGrid(expDraft.sessionId);
    nowMs += 10_000;
    await expect(
      expiringHub.approveAndStartTraining({
        sessionId: expDraft.sessionId,
        ticketId: expConfirmed.ticket.ticketId,
        confirmationToken: expConfirmed.ticket.confirmationToken!,
        userApproved: true,
      }),
    ).rejects.toMatchObject({ code: 'TICKET_EXPIRED' } satisfies Partial<TrainerHubError>);
  });

  it('runs end-to-end cloud ai-toolkit training, verifies .safetensors atomically into ComfyUI-Shared, builds verification canvas, and renders real PNG on Rx9070XtSimulator', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-t007-e2e-'));
    const sharedDir = path.join(tmpRoot, 'ComfyUI-Shared');
    const trainerSim = new TrainerCloudSimulator({ stepDelayMs: 15, totalSimTicks: 4 });
    const comfySim = new Rx9070XtSimulator({
      sandboxSharedDir: sharedDir,
      stepIntervalMs: 8,
    });
    const harness = createTrainingHostHarness({
      sharedDir,
      trainerSim,
      comfySim,
      pollIntervalMs: 20,
    });
    cleanupTasks.push(async () => {
      await harness.dispose();
      await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const sse = harness.openSseCapture();

    // 1. Create Illustrious session, collect 20 multi-source images, confirm grid
    const createRes = await harness.request('POST', '/comfy-scratch/api/training/session', {
      baseArch: 'illustrious',
      triggerWord: 'sakura_ink_v1',
      cloudProviderId: 'autodl',
      steps: 1200,
      loraRank: 16,
    });
    expect(createRes.res.statusCode).toBe(200);
    const sessionId = createRes.res.json<{ session: TrainingSessionSnapshot }>().session.sessionId;

    await harness.request('POST', '/comfy-scratch/api/training/dataset/import', {
      sessionId,
      mode: 'ai_web_ref',
      count: 12,
    });
    await harness.request('POST', '/comfy-scratch/api/training/dataset/import', {
      sessionId,
      mode: 'local_synth_multiview',
      count: 8,
    });

    const confirmRes = await harness.request('POST', '/comfy-scratch/api/training/dataset/confirm', {
      sessionId,
    });
    const confirmed = confirmRes.res.json<{ session: TrainingSessionSnapshot }>().session;
    expect(confirmed.includedCount).toBe(20);
    expect(confirmed.gridConfirmed).toBe(true);

    // 2. Approve and start cloud ai-toolkit training
    const approveRes = await harness.request('POST', '/comfy-scratch/api/training/approve', {
      sessionId,
      ticketId: confirmed.ticket.ticketId,
      confirmationToken: confirmed.ticket.confirmationToken,
      userApproved: true,
    });
    expect(approveRes.res.statusCode).toBe(200);

    // 3. Replaying the same single-use confirmationToken MUST be rejected!
    const replayRes = await harness.request('POST', '/comfy-scratch/api/training/approve', {
      sessionId,
      ticketId: confirmed.ticket.ticketId,
      confirmationToken: confirmed.ticket.confirmationToken,
      userApproved: true,
    });
    expect([403, 409]).toContain(replayRes.res.statusCode);

    // 4. Wait for training completion + `.safetensors` verification + atomic rename
    let finalSession: TrainingSessionSnapshot | null = null;
    await waitUntil(async () => {
      const stateRes = await harness.request('GET', '/comfy-scratch/api/training/state');
      const s = stateRes.res.json<{ session: TrainingSessionSnapshot | null }>().session;
      if (s && (s.status === 'completed' || s.status === 'failed')) {
        finalSession = s;
        return true;
      }
      return false;
    }, 6_000);

    expect(finalSession).not.toBeNull();
    expect(finalSession!.status).toBe('completed');
    expect(finalSession!.artifact).not.toBeNull();
    expect(finalSession!.artifact!.relativeLoraPath).toMatch(/^illustrious\/illustrious_sakura_ink_v1\.safetensors$/);

    // Verify physical atomic `.safetensors` file in ComfyUI-Shared/models/loras/illustrious with ZERO .part leftovers
    const loraDir = path.join(sharedDir, 'models', 'loras', 'illustrious');
    const entries = await readdir(loraDir);
    expect(entries).toContain('illustrious_sakura_ink_v1.safetensors');
    expect(entries.some((f) => f.endsWith('.part'))).toBe(false);
    const verified = await verifySafetensorsFile(finalSession!.artifact!.absolutePath);
    expect(verified.tensorCount).toBeGreaterThan(0);

    // 5. One-click verification canvas with triggerWord + balanced safe preset
    const verifyRes = await harness.request('POST', '/comfy-scratch/api/training/verify-canvas', {
      sessionId,
      strengthModel: 0.85,
    });
    expect(verifyRes.res.statusCode).toBe(200);
    const built = verifyRes.res.json<TrainingVerifyCanvasResultPayload>();
    expect(built.ok).toBe(true);
    expect(built.compiled.ok).toBe(true);
    expect(built.baseArch).toBe('illustrious');
    expect(built.triggerWord).toBe('sakura_ink_v1');

    const loraBlock = built.workspace.blocks[built.mountedBlockId];
    expect(loraBlock?.params.loraName).toBe(finalSession!.artifact!.relativeLoraPath);
    expect(loraBlock?.params.triggerWords).toEqual(['sakura_ink_v1']);
    const promptBlock = built.workspace.blocks[built.promptBlockId];
    expect(promptBlock?.params.tags).toContain('sakura_ink_v1');

    // 6. Execute the generated verification canvas directly on Rx9070XtSimulator to prove real PNG acceptance output
    const submitRes = await harness.request('POST', '/comfy-scratch/api/queue/submit', {
      workspace: built.workspace,
      userApproved: true,
    });
    expect(submitRes.res.statusCode).toBe(200);
    const jobId = submitRes.res.json<{ job: QueueJobRecord }>().job.jobId;

    let doneJob: QueueJobRecord | undefined;
    await waitUntil(async () => {
      const qRes = await harness.request('GET', '/comfy-scratch/api/queue');
      const jobs = qRes.res.json<{ jobs: QueueJobRecord[] }>().jobs;
      const found = jobs.find((j) => j.jobId === jobId);
      if (found && (found.status === 'succeeded' || found.status === 'failed')) {
        doneJob = found;
        return true;
      }
      return false;
    }, 6_000);

    expect(doneJob?.status).toBe('succeeded');
    expect(doneJob?.outputImageUrls.length).toBeGreaterThan(0);
    expect(sse.readEnvelopes().some((e) => e.type === 'training_status')).toBe(true);
    sse.close();
  });

  it.each<SimulatedTrainingFaultKind>(['pickle_ckpt', 'html_disguised', 'tampered_sha256'])(
    'rejects corrupted/disguised post-training artifact (%s) and leaves zero files in ComfyUI-Shared',
    async (faultKind) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), `dsh-t007-fault-${faultKind}-`));
      const sharedDir = path.join(tmpRoot, 'ComfyUI-Shared');
      const trainerSim = new TrainerCloudSimulator({
        stepDelayMs: 12,
        totalSimTicks: 3,
        faultKind,
      });
      cleanupTasks.push(async () => {
        await trainerSim.stop();
        await rm(tmpRoot, { recursive: true, force: true });
      });

      const started = await trainerSim.start();
      const hub = new TrainerHub({
        settings: { comfySharedDir: sharedDir, cloudTrainerApiKey: '' },
        cloudWorkerBaseUrl: started.baseUrl,
        pollIntervalMs: 15,
      });
      cleanupTasks.push(async () => hub.dispose());

      const draft = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: `fault_${faultKind}` });
      await hub.importDatasetImages({ sessionId: draft.sessionId, mode: 'ai_web_ref', count: 3 });
      const confirmed = await hub.confirmDatasetGrid(draft.sessionId);
      await hub.approveAndStartTraining({
        sessionId: draft.sessionId,
        ticketId: confirmed.ticket.ticketId,
        confirmationToken: confirmed.ticket.confirmationToken!,
        userApproved: true,
      });

      const settled = await hub.waitForSessionSettlement(draft.sessionId, 5_000);
      expect(settled.status).toBe('failed');
      expect(settled.artifact).toBeNull();
      expect(settled.errorZh).toBeTruthy();

      const loraDir = path.join(sharedDir, 'models', 'loras', 'krea2');
      const files = await readdir(loraDir).catch(() => []);
      expect(files).toHaveLength(0);
    },
  );

  it('renders TrainingStudioDrawer across curation, 4-cell approval + RX 9070 XT precheck, and verified artifact stages + Workbench & ToolViewCard triggers', () => {
    const store = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'auto_run',
        tier: 'balanced_864p',
      }),
    });
    cleanupTasks.push(async () => store.dispose());

    // Push a realistic training session via SSE `training_status` (as Agent Tool does)
    const kreaRisk = evaluateLocalHardwareRiskPrecheck({ baseArch: 'krea2', loraRank: 16 });
    const kreaCost = estimateCloudTrainingCost({
      baseArch: 'krea2',
      providerId: 'runpod',
      approvedImageCount: 24,
      steps: 1200,
      loraRank: 16,
    });
    const fakeSession: TrainingSessionSnapshot = {
      sessionId: 'tr_ui_demo',
      title: 'Krea 2 LoRA · velvet_neo',
      baseArch: 'krea2',
      captionStyle: 'natural_language',
      triggerWord: 'velvet_neo',
      loraSlug: 'krea2_velvet_neo',
      targetMode: 'cloud_ai_toolkit',
      cloudProviderId: 'runpod',
      customWorkerUrl: '',
      steps: 1200,
      loraRank: 16,
      learningRate: 0.0001,
      status: 'awaiting_manual_approval',
      images: [
        {
          imageId: 'img_1',
          filename: '01_front.png',
          source: 'local_synth_multiview',
          sourceLabelZh: '多角度合成',
          width: 1024,
          height: 1536,
          sizeBytes: 120_000,
          aspectLabel: '2:3',
          cropPreviewHintZh: '自动分桶 1024×1536 (纵向居中裁切)',
          included: true,
          caption: 'velvet_neo, 35mm cinematic portrait',
          captionVerified: true,
          qualityScore: 95,
          previewUrl: 'comfy-scratch/api/training/image?sessionId=tr_ui_demo&imageId=img_1',
        },
      ],
      includedCount: 24,
      recommendedMinImages: 20,
      recommendedMaxImages: 40,
      gridConfirmed: true,
      gridConfirmedAt: new Date().toISOString(),
      aiToolkitYaml: buildAiToolkitYamlConfig({
        baseArch: 'krea2',
        triggerWord: 'velvet_neo',
        datasetDir: 'X:\\example\\ComfyUI-Shared\\datasets\\tr_ui_demo',
        steps: 1200,
        loraRank: 16,
        learningRate: 0.0001,
      }),
      ticket: {
        ticketId: 'train-ui-1',
        sessionId: 'tr_ui_demo',
        triggerWord: 'velvet_neo',
        loraSlug: 'krea2_velvet_neo',
        targetMode: 'cloud_ai_toolkit',
        baseArch: 'krea2',
        approvedImageCount: 24,
        steps: 1200,
        loraRank: 16,
        estimatedMinutes: kreaCost.estimatedMinutes,
        cloudCostEstimate: kreaCost.cloudCostEstimate,
        localRiskPrecheck: kreaRisk,
        requiresManualApproval: true,
        autoRunExemptBlocked: true,
        gridConfirmed: true,
        confirmationToken: 'demo_token_abc123',
      },
      remoteJobId: null,
      progressStep: 0,
      totalSteps: 1200,
      currentLoss: null,
      etaSeconds: null,
      logTail: [],
      artifact: null,
      errorZh: null,
      origin: 'agent_tool',
      updatedAt: new Date().toISOString(),
    };

    store.applyServerEnvelope({
      seq: 1,
      type: 'training_status',
      timestamp: new Date().toISOString(),
      payload: { status: fakeSession.status, session: fakeSession },
    });
    expect(store.getSnapshot().training.unreadAgentDraftCount).toBe(1);

    // Workbench shows 🧪 炼丹 header trigger with unread badge
    const wbHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'right-dock', store }),
    );
    expect(wbHtml).toContain('data-action="open-training-drawer"');
    expect(wbHtml).toContain('炼丹');

    // Open drawer -> defaults to Approval tab since gridConfirmed=true
    store.openTrainingDrawer();
    const approvalHtml = renderToStaticMarkup(
      React.createElement(TrainingStudioDrawer, { store, snapshot: store.getSnapshot() }),
    );
    expect(approvalHtml).toContain('云端炼丹工坊');
    expect(approvalHtml).toContain('强制人工审批铁律（不受「自动直出」豁免）');
    expect(approvalHtml).toContain('data-training-metrics-grid="true"');
    expect(approvalHtml).toContain('16GB 显存 + 紧页文件预检');
    expect(approvalHtml).toContain('data-cost-breakdown="true"');

    // Switch to Dataset tab -> renders curation grid & Caption input
    store.setTrainingTab('dataset');
    const datasetHtml = renderToStaticMarkup(
      React.createElement(TrainingStudioDrawer, { store, snapshot: store.getSnapshot() }),
    );
    expect(datasetHtml).toContain('data-training-curation-grid="true"');
    expect(datasetHtml).toContain('velvet_neo, 35mm cinematic portrait');
    expect(datasetHtml).toContain('自动分桶 1024×1536');

    // Push completed artifact -> renders verified .safetensors card + one-click verification canvas CTA
    store.applyServerEnvelope({
      seq: 2,
      type: 'training_status',
      timestamp: new Date().toISOString(),
      payload: {
        status: 'completed',
        session: {
          ...fakeSession,
          status: 'completed',
          progressStep: 1200,
          artifact: {
            filename: 'krea2_velvet_neo.safetensors',
            relativeLoraPath: 'krea2/krea2_velvet_neo.safetensors',
            absolutePath: 'X:\\example\\ComfyUI-Shared\\models\\loras\\krea2\\krea2_velvet_neo.safetensors',
            sizeBytes: 152_000_000,
            sha256: 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899',
            verifiedHeader: true,
            installedAt: new Date().toISOString(),
            triggerWord: 'velvet_neo',
            baseArch: 'krea2',
          },
        },
      },
    });
    const completedHtml = renderToStaticMarkup(
      React.createElement(TrainingStudioDrawer, { store, snapshot: store.getSnapshot() }),
    );
    expect(completedHtml).toContain('data-training-artifact-card="true"');
    expect(completedHtml).toContain('一键生成含触发词验收画布');
    expect(completedHtml).toContain('krea2/krea2_velvet_neo.safetensors');

    // Verify pure verification canvas builder directly for Krea 2
    const kreaCanvas = buildVerificationCanvasWorkspace({
      baseArch: 'krea2',
      relativeLoraPath: 'krea2/krea2_velvet_neo.safetensors',
      triggerWord: 'velvet_neo',
      gateMode: 'review_first',
    });
    expect(kreaCanvas.compiled.ok).toBe(true);
    expect(kreaCanvas.compiled.tier).toBe('balanced_864p');
    expect(String(kreaCanvas.workspace.blocks[kreaCanvas.promptBlockId]?.params.text)).toContain(
      'velvet_neo',
    );

    // ToolViewCard renders comfy_train_prepare manual approval drawer CTA
    const tvHtml = renderToStaticMarkup(
      React.createElement(ComfyToolViewCard, {
        callId: 'call_train_1',
        toolName: 'comfy_train_prepare',
        phase: 'result',
        block: {
          kind: 'tool-result',
          callId: 'call_train_1',
          name: 'comfy_train_prepare',
          content: [{ type: 'text', text: 'Training Draft Prepared' }],
          isError: false,
          meta: {
            toolKind: 'train_prepare',
            baseArch: 'krea2',
            approvedImageCount: 24,
            estimatedMinutes: 28,
            estimatedAmount: 0.41,
            currency: 'USD',
            highOomRisk: true,
            requiresManualApproval: true,
          },
        },
        onOpenTrainingDrawer: () => {},
      }),
    );
    expect(tvHtml).toContain('打开炼丹抽屉筛选图集并人工审批');
    expect(tvHtml).toContain('本地显存/页文件高危');
  });
});
