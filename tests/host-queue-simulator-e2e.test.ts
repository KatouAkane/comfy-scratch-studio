import { EventEmitter } from 'node:events';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebRoute } from '../src/dsh-ambient.js';
import * as hostPlugin from '../src/host/index.js';
import {
  buildPresetWorkspaceAst,
  type ComfySystemStatsPayload,
  type DeadlockRecoveryOffer,
  type QueueJobRecord,
  type SseEventEnvelope,
} from '../src/shared/index.js';
import { parsePngHeader, Rx9070XtSimulator } from '../src/simulator/index.js';

interface MockResponseCapture {
  statusCode: number;
  headers: Record<string, string>;
  bodyChunks: Buffer[];
  writableEnded: boolean;
  setHeader(key: string, value: string): void;
  flushHeaders(): void;
  write(chunk: string | Buffer): boolean;
  end(chunk?: string | Buffer): void;
  text(): string;
  json<T = unknown>(): T;
  bytes(): Buffer;
}

function createMockRes(): MockResponseCapture {
  return {
    statusCode: 200,
    headers: {},
    bodyChunks: [],
    writableEnded: false,
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = String(value);
    },
    flushHeaders() {},
    write(chunk) {
      this.bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) {
        this.bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
      }
      this.writableEnded = true;
    },
    text() {
      return Buffer.concat(this.bodyChunks).toString('utf8');
    },
    json<T = unknown>() {
      return JSON.parse(this.text()) as T;
    },
    bytes() {
      return Buffer.concat(this.bodyChunks);
    },
  };
}

function createAuthReq(method: string, url: string, body?: unknown, extraHeaders?: IncomingHttpHeaders): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage;
  emitter.method = method;
  emitter.url = url;
  emitter.headers = {
    'x-dsh-desktop-renderer': 'trusted-renderer',
    ...(method !== 'GET' ? { 'sec-fetch-site': 'same-origin' } : {}),
    ...extraHeaders,
  };
  const payload = body === undefined ? '' : JSON.stringify(body);
  (emitter as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
    if (payload.length > 0) {
      yield Buffer.from(payload, 'utf8');
    }
  };
  return emitter;
}

function parseSseEnvelopes(rawSseText: string): SseEventEnvelope[] {
  const blocks = rawSseText.split('\n\n').filter((b) => b.trim().length > 0);
  const envelopes: SseEventEnvelope[] = [];
  for (const block of blocks) {
    const dataLine = block
      .split('\n')
      .find((line) => line.startsWith('data: '));
    if (dataLine) {
      envelopes.push(JSON.parse(dataLine.slice('data: '.length)) as SseEventEnvelope);
    }
  }
  return envelopes;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition timed out after ${timeoutMs}ms`);
}

function createHostTestHarness() {
  let registeredRoute: WebRoute | null = null;
  const cleanups: Array<() => void> = [];

  const ctx = {
    webServer: {
      register(route: WebRoute) {
        registeredRoute = route;
        return () => {
          registeredRoute = null;
        };
      },
    },
    connection: {
      requestRejection({ headers }: { headers: IncomingHttpHeaders }) {
        return headers['x-dsh-desktop-renderer'] === 'trusted-renderer' ? undefined : 401;
      },
    },
    tools: {
      register() {
        return () => {};
      },
    },
    effect(fn: () => void | (() => void)) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    on() {
      return () => {};
    },
  } as unknown as Context;

  return {
    ctx,
    async request(method: string, url: string, body?: unknown, extraHeaders?: IncomingHttpHeaders) {
      if (!registeredRoute) throw new Error('Route not registered');
      const req = createAuthReq(method, url, body, extraHeaders);
      const res = createMockRes();
      await registeredRoute.handler(req, res as unknown as ServerResponse);
      return { req, res };
    },
    dispose() {
      for (const fn of cleanups) fn();
    },
  };
}

describe('Host QueueScheduler + Watchdog + Rx9070XtSimulator deadlock & Auto-Purge E2E', () => {
  let sim: Rx9070XtSimulator | null = null;
  let harnessCleanup: (() => void) | null = null;

  afterEach(async () => {
    harnessCleanup?.();
    harnessCleanup = null;
    if (sim) {
      await sim.stop();
      sim = null;
    }
  });

  it('keeps backend cold until first job, runs concurrency=1 serial queue, streams SSE previews, serves relative PNGs, and Auto-Purges via POST /free', async () => {
    sim = new Rx9070XtSimulator({ stepIntervalMs: 4 });
    const harness = createHostTestHarness();
    harnessCleanup = () => harness.dispose();

    hostPlugin.apply(
      harness.ctx,
      {
        simulatorMode: 'rx9070xt_twin',
        defaultGateMode: 'auto_run',
        autoPurgeIdleMs: 60,
        belowNormalPriority: true,
      },
      {
        simulator: sim,
        pollIntervalMs: 10,
      },
    );

    // 1. Before any job: simulator is NOT running (0 VRAM / 0 RAM cold state)
    expect(sim.getTelemetrySnapshot().running).toBe(false);
    const initialHealth = (await harness.request('GET', '/comfy-scratch/api/health')).res.json<{
      backendState: string;
    }>();
    expect(initialHealth.backendState).toBe('cold_stopped');

    // Open SSE stream to observe live events
    const sse = await harness.request('GET', '/comfy-scratch/api/events');
    expect(sse.res.statusCode).toBe(200);

    // 2. Enqueue two jobs back-to-back -> must execute strictly serially (concurrency = 1)
    const ws1 = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'auto_run',
      tier: 'balanced_864p',
      seed: 1010101,
    });
    const ws2 = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', {
      gateMode: 'auto_run',
      tier: 'safe_720p',
      seed: 2020202,
    });

    const sub1 = (
      await harness.request('POST', '/comfy-scratch/api/queue/submit', {
        workspace: ws1,
        userApproved: true,
      })
    ).res.json<{ ok: boolean; job: QueueJobRecord }>();
    const sub2 = (
      await harness.request('POST', '/comfy-scratch/api/queue/submit', {
        workspace: ws2,
        userApproved: true,
      })
    ).res.json<{ ok: boolean; job: QueueJobRecord }>();

    expect(sub1.ok).toBe(true);
    expect(sub2.ok).toBe(true);

    // Wait for both jobs to succeed
    await waitFor(async () => {
      const q = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
        jobs: QueueJobRecord[];
      }>();
      return (
        q.jobs.length === 2 && q.jobs.every((j) => j.status === 'succeeded')
      );
    });

    const queueDone = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
      belowNormalApplied: boolean;
      jobs: QueueJobRecord[];
    }>();
    expect(queueDone.belowNormalApplied).toBe(true);
    expect(sim.getTelemetrySnapshot().executedSeeds).toEqual([1010101, 2020202]);

    const firstJob = queueDone.jobs.find((j) => j.jobId === sub1.job.jobId)!;
    const secondJob = queueDone.jobs.find((j) => j.jobId === sub2.job.jobId)!;
    expect(new Date(secondJob.startedAt!).getTime()).toBeGreaterThanOrEqual(
      new Date(firstJob.finishedAt!).getTime(),
    );

    // 3. Relative media URL serves authentic PNG behind DSH auth fence (zero port hardcoding)
    expect(firstJob.outputImageUrls.length).toBe(1);
    const relMediaUrl = firstJob.outputImageUrls[0]!;
    expect(relMediaUrl.startsWith('comfy-scratch/api/media/view?')).toBe(true);
    expect(relMediaUrl).not.toContain('http://');

    const mediaRes = (await harness.request('GET', `/${relMediaUrl}`)).res;
    expect(mediaRes.statusCode).toBe(200);
    expect(mediaRes.headers['content-type']).toBe('image/png');
    expect(parsePngHeader(mediaRes.bytes())).toMatchObject({
      validSignature: true,
      width: 128,
      height: 72,
    });

    // 4. Wait for Auto-Purge (`POST /free`) to fire automatically after 60ms idle
    await waitFor(() => sim!.getTelemetrySnapshot().freeCallCount >= 1);
    expect(sim.getTelemetrySnapshot().modelsLoaded).toBeNull();

    const statsResp = await fetch(`${sim.baseUrl}/system_stats`);
    const stats = (await statsResp.json()) as ComfySystemStatsPayload;
    // VRAM is restored to clean idle watermark (~15.4 GiB free out of 15.92 GiB)
    expect(stats.devices[0]!.vram_free).toBeGreaterThan(15 * 1024 * 1024 * 1024);

    // 5. Verify SSE emitted preview_frame, job_progress, and vram_purged events
    // The simulator observes /free before the host reads post-purge stats and broadcasts.
    await waitFor(() => parseSseEnvelopes(sse.res.text()).some(e => e.type === 'vram_purged'));
    const sseEvents = parseSseEnvelopes(sse.res.text());
    expect(sseEvents.some((e) => e.type === 'preview_frame')).toBe(true);
    expect(sseEvents.some((e) => e.type === 'job_progress')).toBe(true);
    expect(sseEvents.some((e) => e.type === 'vram_purged')).toBe(true);
  });

  it('recovers from injected silent deadlock via hard kill + restart (<8s), skips /interrupt, forbids same-seed retry, and succeeds on new-seed downgraded retry', async () => {
    sim = new Rx9070XtSimulator({ stepIntervalMs: 5 });
    sim.injectSilentDeadlock({ afterStep: 6 });

    const harness = createHostTestHarness();
    harnessCleanup = () => harness.dispose();

    hostPlugin.apply(
      harness.ctx,
      {
        simulatorMode: 'rx9070xt_twin',
        defaultGateMode: 'auto_run',
        watchdogSilentMs: 90,
        autoPurgeIdleMs: 5_000,
      },
      {
        simulator: sim,
        watchdogCheckIntervalMs: 20,
        pollIntervalMs: 10,
        restartReadyTimeoutMs: 8_000,
        randomSeedGenerator: () => 98765432,
      },
    );

    const sse = await harness.request('GET', '/comfy-scratch/api/events');

    const highTierAst = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'auto_run',
      tier: 'high_1080p',
      seed: 44556677,
    });

    const submitResp = (
      await harness.request('POST', '/comfy-scratch/api/queue/submit', {
        workspace: highTierAst,
        userApproved: true,
      })
    ).res.json<{ job: QueueJobRecord }>();
    const deadlockingJobId = submitResp.job.jobId;

    // Wait for Watchdog to detect silent hang after step 6, hard-kill & restart simulator
    await waitFor(async () => {
      const q = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
        jobs: QueueJobRecord[];
      }>();
      const target = q.jobs.find((j) => j.jobId === deadlockingJobId);
      return target?.status === 'deadlocked_terminated';
    });

    const telemetryAfterRecovery = sim.getTelemetrySnapshot();
    // Crucial invariants:
    // 1) Watchdog skipped ineffective POST /interrupt
    expect(telemetryAfterRecovery.interruptCallCount).toBe(0);
    // 2) Simulator was hard-killed & restarted cleanly
    expect(telemetryAfterRecovery.restartCount).toBe(1);
    expect(telemetryAfterRecovery.deadlocked).toBe(false);
    // 3) Deadlocked seed was executed ONLY ONCE (strictly zero auto-requeue!)
    await new Promise((r) => setTimeout(r, 60));
    expect(sim.getTelemetrySnapshot().executedSeeds).toEqual([44556677]);

    const queueAfterDeadlock = (
      await harness.request('GET', '/comfy-scratch/api/queue')
    ).res.json<{
      backendState: string;
      jobs: QueueJobRecord[];
      recoveryOffers: DeadlockRecoveryOffer[];
    }>();
    expect(queueAfterDeadlock.backendState).toBe('ready_idle');

    const terminatedJob = queueAfterDeadlock.jobs.find((j) => j.jobId === deadlockingJobId)!;
    expect(terminatedJob.status).toBe('deadlocked_terminated');
    expect(terminatedJob.progressStep).toBe(6);
    expect(terminatedJob.deadlockNodeId).toBe('7');
    expect(terminatedJob.retryForbiddenSameSeed).toBe(true);

    const offer = queueAfterDeadlock.recoveryOffers.find((o) => o.jobId === deadlockingJobId)!;
    expect(offer).toBeDefined();
    expect(offer.forbiddenSeed).toBe(44556677);
    expect(offer.suggestedSeed).toBe(98765432);
    expect(offer.suggestedSeed).not.toBe(offer.forbiddenSeed);
    expect(offer.previousTier).toBe('high_1080p');
    expect(offer.downgradedTier).toBe('balanced_864p');
    expect(offer.recoveredInMs).toBeLessThan(8_000);

    // Verify SSE emitted `watchdog_deadlock` alert frame (and replays it on Last-Event-ID reconnect)
    const sseFrames = parseSseEnvelopes(sse.res.text());
    expect(sseFrames.some((e) => e.type === 'watchdog_deadlock')).toBe(true);

    const reconnectSse = await harness.request('GET', '/comfy-scratch/api/events', undefined, {
      'last-event-id': '1',
    });
    const reconnectedEvents = parseSseEnvelopes(reconnectSse.res.text());
    expect(reconnectedEvents.some((e) => e.type === 'watchdog_deadlock')).toBe(true);

    // 4) Explicitly attempting retry with the same deadlocked seed MUST fail with HTTP 409
    const forbiddenRetry = await harness.request('POST', '/comfy-scratch/api/queue/retry-deadlock', {
      jobId: deadlockingJobId,
      seed: 44556677,
    });
    expect(forbiddenRetry.res.statusCode).toBe(409);
    expect(forbiddenRetry.res.json<{ code: string }>().code).toBe(
      'E_WATCHDOG_SAME_SEED_FORBIDDEN',
    );

    // 5) One-click "换新 Seed 降档重试" uses suggestedSeed (98765432) + downgraded tier (balanced_864p) and succeeds!
    const validRetry = await harness.request('POST', '/comfy-scratch/api/queue/retry-deadlock', {
      jobId: deadlockingJobId,
    });
    expect(validRetry.res.statusCode).toBe(200);
    const retryBody = validRetry.res.json<{ job: QueueJobRecord }>();
    expect(retryBody.job.seed).toBe(98765432);
    expect(retryBody.job.tier).toBe('balanced_864p');

    await waitFor(async () => {
      const q = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
        jobs: QueueJobRecord[];
      }>();
      return q.jobs.find((j) => j.jobId === retryBody.job.jobId)?.status === 'succeeded';
    });

    expect(sim.getTelemetrySnapshot().executedSeeds).toEqual([44556677, 98765432]);
  });

  it('schedules Away/System-Idle queue jobs only when idle, finishes in-flight job on user return, immediately Auto-Purges, and pauses remaining idle jobs', async () => {
    sim = new Rx9070XtSimulator({ stepIntervalMs: 14 });
    let simulatedSystemIdleMs = 0;

    const harness = createHostTestHarness();
    harnessCleanup = () => harness.dispose();

    hostPlugin.apply(
      harness.ctx,
      {
        simulatorMode: 'rx9070xt_twin',
        defaultGateMode: 'auto_run',
        autoPurgeIdleMs: 10_000, // Long timeout to prove return-to-seat purges immediately!
      },
      {
        simulator: sim,
        getSystemIdleMs: () => simulatedSystemIdleMs,
        idlePollIntervalMs: 25,
        pollIntervalMs: 10,
      },
    );

    const idleJob1Ast = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'auto_run',
      tier: 'high_1080p',
      seed: 550011,
    });
    const idleJob2Ast = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'auto_run',
      tier: 'high_1080p',
      seed: 550022,
    });

    const r1 = (
      await harness.request('POST', '/comfy-scratch/api/queue/submit', {
        workspace: idleJob1Ast,
        targetQueue: 'idle',
        userApproved: true,
      })
    ).res.json<{ job: QueueJobRecord }>();
    const r2 = (
      await harness.request('POST', '/comfy-scratch/api/queue/submit', {
        workspace: idleJob2Ast,
        targetQueue: 'idle',
        userApproved: true,
      })
    ).res.json<{ job: QueueJobRecord }>();

    // 1. User is active at desk -> idle queue stays parked, backend stays cold_stopped!
    await new Promise((r) => setTimeout(r, 50));
    expect(sim.getTelemetrySnapshot().running).toBe(false);
    const parkedState = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
      backendState: string;
      idleQueueDepth: number;
      jobs: QueueJobRecord[];
    }>();
    expect(parkedState.backendState).toBe('cold_stopped');
    expect(parkedState.idleQueueDepth).toBe(2);
    expect(parkedState.jobs.every((j) => j.status === 'idle_queued')).toBe(true);

    // 2. Enable auto system-idle detection (threshold 2_000ms) and simulate user away (idle = 5_000ms)
    await harness.request('POST', '/comfy-scratch/api/queue/idle-config', {
      autoIdleDetectionEnabled: true,
      systemIdleThresholdMs: 2_000,
      pauseOnUserReturn: true,
    });
    simulatedSystemIdleMs = 5_000;

    // Wait for idleJob1 to enter active sampling steps
    await waitFor(async () => {
      const q = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
        jobs: QueueJobRecord[];
      }>();
      const j1 = q.jobs.find((j) => j.jobId === r1.job.jobId);
      return j1?.status === 'running' && j1.progressStep >= 2;
    });

    // 3. User returns to seat mid-run (`simulatedSystemIdleMs = 0`)!
    simulatedSystemIdleMs = 0;
    await waitFor(async () => {
      const q = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
        idleState: { pausedByReturn: boolean };
      }>();
      return q.idleState.pausedByReturn === true;
    });

    // 4. In-flight idleJob1 MUST finish safely to `succeeded` AND trigger immediate POST /free,
    //    while idleJob2 MUST remain paused in `idle_queued`!
    await waitFor(async () => {
      const q = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
        jobs: QueueJobRecord[];
      }>();
      return q.jobs.find((j) => j.jobId === r1.job.jobId)?.status === 'succeeded';
    });
    await waitFor(() => sim!.getTelemetrySnapshot().freeCallCount >= 1);

    const afterReturnQueue = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
      jobs: QueueJobRecord[];
      idleQueueDepth: number;
    }>();
    const job2AfterReturn = afterReturnQueue.jobs.find((j) => j.jobId === r2.job.jobId)!;
    expect(job2AfterReturn.status).toBe('idle_queued');
    expect(afterReturnQueue.idleQueueDepth).toBe(1);
    expect(sim.getTelemetrySnapshot().modelsLoaded).toBeNull();
    expect(sim.getTelemetrySnapshot().executedSeeds).toEqual([550011]);

    // 5. User explicitly turns on "我离开电脑了" (`awayModeEnabled: true`) -> resumes and finishes idleJob2!
    await harness.request('POST', '/comfy-scratch/api/queue/idle-config', {
      awayModeEnabled: true,
    });
    await waitFor(async () => {
      const q = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
        jobs: QueueJobRecord[];
      }>();
      return q.jobs.find((j) => j.jobId === r2.job.jobId)?.status === 'succeeded';
    });
    expect(sim.getTelemetrySnapshot().executedSeeds).toEqual([550011, 550022]);
  });

  it('drains subsequent queued jobs cleanly after either a Watchdog deadlock restart or an explicit HIP runtime error', async () => {
    sim = new Rx9070XtSimulator({ stepIntervalMs: 4 });
    sim.injectSilentDeadlock({ afterStep: 4 });

    const harness = createHostTestHarness();
    harnessCleanup = () => harness.dispose();

    hostPlugin.apply(
      harness.ctx,
      {
        simulatorMode: 'rx9070xt_twin',
        defaultGateMode: 'auto_run',
        watchdogSilentMs: 80,
        autoPurgeIdleMs: 5_000,
      },
      {
        simulator: sim,
        watchdogCheckIntervalMs: 20,
        pollIntervalMs: 10,
      },
    );

    const jobA = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'auto_run',
      tier: 'balanced_864p',
      seed: 66112233,
    });
    const jobB = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', {
      gateMode: 'auto_run',
      tier: 'safe_720p',
      seed: 77889900,
    });

    const subA = (
      await harness.request('POST', '/comfy-scratch/api/queue/submit', {
        workspace: jobA,
        userApproved: true,
      })
    ).res.json<{ job: QueueJobRecord }>();
    const subB = (
      await harness.request('POST', '/comfy-scratch/api/queue/submit', {
        workspace: jobB,
        userApproved: true,
      })
    ).res.json<{ job: QueueJobRecord }>();

    // Job A deadlocks -> Watchdog kills & restarts simulator -> Job A stays deadlocked_terminated (never re-queued)
    // -> Job B automatically runs on the recovered simulator to `succeeded`!
    await waitFor(async () => {
      const q = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
        jobs: QueueJobRecord[];
      }>();
      const recA = q.jobs.find((j) => j.jobId === subA.job.jobId);
      const recB = q.jobs.find((j) => j.jobId === subB.job.jobId);
      return recA?.status === 'deadlocked_terminated' && recB?.status === 'succeeded';
    });

    expect(sim.getTelemetrySnapshot().executedSeeds).toEqual([66112233, 77889900]);
    expect(sim.getTelemetrySnapshot().restartCount).toBe(1);

    // Next, inject a non-deadlock explicit HIP runtime error on Job C followed by healthy Job D
    sim.injectHipRuntimeError({ atStep: 2, message: 'HIP error: out of memory' });
    const jobC = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'auto_run',
      tier: 'balanced_864p',
      seed: 88112233,
    });
    const jobD = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: 'auto_run',
      tier: 'safe_720p',
      seed: 99112233,
    });

    const subC = (
      await harness.request('POST', '/comfy-scratch/api/queue/submit', {
        workspace: jobC,
        userApproved: true,
      })
    ).res.json<{ job: QueueJobRecord }>();
    sim.clearFaultInjections();
    sim.injectHipRuntimeError({ atStep: 2, message: 'HIP error: out of memory' });

    await waitFor(async () => {
      const q = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
        jobs: QueueJobRecord[];
      }>();
      return q.jobs.find((j) => j.jobId === subC.job.jobId)?.status === 'failed';
    });

    // Clear one-shot HIP error and verify subsequent Job D succeeds without any extra Watchdog restart
    sim.clearFaultInjections();
    const subD = (
      await harness.request('POST', '/comfy-scratch/api/queue/submit', {
        workspace: jobD,
        userApproved: true,
      })
    ).res.json<{ job: QueueJobRecord }>();

    await waitFor(async () => {
      const q = (await harness.request('GET', '/comfy-scratch/api/queue')).res.json<{
        jobs: QueueJobRecord[];
      }>();
      return q.jobs.find((j) => j.jobId === subD.job.jobId)?.status === 'succeeded';
    });

    expect(sim.getTelemetrySnapshot().restartCount).toBe(1);
    expect(sim.getTelemetrySnapshot().executedSeeds).toEqual([
      66112233,
      77889900,
      88112233,
      99112233,
    ]);
  });
});
