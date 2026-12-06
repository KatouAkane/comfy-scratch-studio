import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { WriteStream } from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPresetWorkspaceAst } from '../src/compiler/index.js';
import { createMockTrustedComfyLayout } from './helpers/trusted-comfy-fixture.js';
import {
  ComfyClient,
  ComfyPromptRejectedError,
  createHostRuntime,
  createHostSettingsReader,
  defaultForceKillProcessTree,
  DownloadTimeoutError,
  LoraHub,
  LoraHubError,
  performSafeHttpRequest,
  ProcessManager,
  QueueScheduler,
  registerComfyAgentTools,
  SilentDeadlockWatchdog,
  streamDownloadToPartFile,
  TrainerHub,
  TrainerHubError,
  verifySafetensorsFile,
  type ComfyWsMessageEvent,
  type ManagedChildProcessHandle,
} from '../src/host/index.js';
import type { ExecutionGateMode, QueueJobRecord, ScratchWorkspaceAst } from '../src/shared/index.js';
import {
  createValidSafetensorsBuffer,
  encodeDeterministicPng,
  LoraHubSimulator,
  Rx9070XtSimulator,
  TrainerCloudSimulator,
} from '../src/simulator/index.js';

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeChildProcess extends EventEmitter implements ManagedChildProcessHandle {
  readonly pid: number;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function startTempServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ readonly baseUrl: string; readonly close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  cleanups.push(close);
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 6_000,
  describeState?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  const detail = describeState ? ` (${describeState()})` : '';
  throw new Error(`waitUntil timed out after ${timeoutMs}ms${detail}`);
}

function buildRawSafetensorsBuffer(headerObj: Record<string, unknown>, dataBytes: Buffer): Buffer {
  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const lenPrefix = Buffer.alloc(8);
  lenPrefix.writeBigUInt64LE(BigInt(headerBuf.length), 0);
  return Buffer.concat([lenPrefix, headerBuf, dataBytes]);
}

describe('R1 Concurrency, Lifecycle & Reliability Regression Suite (R1-08..R1-20)', () => {
  it('R1-08: Agent deadlock retry obeys current review_first gate (for both approved old jobs and auto_run->review_first switches) with zero enqueue side effect', async () => {
    const sim = new Rx9070XtSimulator({ stepIntervalMs: 12 });
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      watchdogSilentMs: 120,
      autoPurgeIdleMs: 60_000,
    });
    let currentGateMode: ExecutionGateMode = 'auto_run';
    let workspace: ScratchWorkspaceAst = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: currentGateMode,
      tier: 'high_1080p',
    });

    let pmRef: ProcessManager | null = null;
    const comfyClient = new ComfyClient({
      getBaseUrl: (): string => pmRef?.activeBaseUrl ?? 'http://127.0.0.1:8188',
    });
    const pm = new ProcessManager({
      settings,
      simulator: sim,
      probeReady: (t) => comfyClient.probeReady(t),
      pollIntervalMs: 10,
    });
    pmRef = pm;
    let schedulerRef: QueueScheduler | null = null;
    const watchdog = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 120,
      checkIntervalMs: 25,
      forceKillAndRestart: () => pm.forceKillAndRestart(),
      onDeadlockDetected: (info) => schedulerRef?.notifyWatchdogDeadlockDetected(info.jobId),
      onDeadlockRecovered: (info) =>
        schedulerRef?.handleWatchdogDeadlockRecovered({ jobId: info.jobId, offer: info.offer }),
    });
    const scheduler = new QueueScheduler({
      settings,
      comfyClient,
      processManager: pm,
      watchdog,
      getCurrentGateMode: () => workspace.gateMode,
    });
    schedulerRef = scheduler;

    cleanups.push(async () => {
      watchdog.dispose();
      await scheduler.dispose();
      await pm.stop();
      await sim.stop();
    });

    // Register Agent Tools on minimal mock context
    const tools = new Map<string, { execute: (args: unknown, exec: { signal: AbortSignal }) => Promise<Record<string, unknown>> }>();
    const mockCtx = {
      tools: {
        register(def: { name: string; execute: (args: unknown, exec: { signal: AbortSignal }) => Promise<Record<string, unknown>> }) {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
      effect(fn: () => void) {
        fn();
      },
    } as unknown as Context;

    registerComfyAgentTools(mockCtx, {
      settings,
      comfyClient,
      processManager: pm,
      queueScheduler: scheduler,
      getWorkspace: () => workspace,
      setWorkspace: (next) => {
        workspace = next;
        return {
          ok: true,
          arch: 'krea2',
          tier: 'balanced_864p',
          seed: 1,
          diagnostics: [],
          summaryZh: 'ok',
        };
      },
      broadcastSse: () => {},
    });

    // Case 1: Job originally ran under auto_run, deadlocked, then user switched canvas to review_first
    sim.injectSilentDeadlock({ afterStep: 1 });
    const submittedAuto = scheduler.submitWorkspace({
      workspace,
      seedOverride: 112233,
      userApproved: false, // allowed in auto_run
    });
    expect(submittedAuto.accepted).toBe(true);
    const deadJob1Id = submittedAuto.accepted ? submittedAuto.job.jobId : '';

    await waitUntil(() => scheduler.getRecoveryOffersSnapshot().some((o) => o.jobId === deadJob1Id));
    sim.clearFaultInjections();

    // User switches active canvas to review_first AFTER the deadlock!
    workspace = { ...workspace, gateMode: 'review_first' };

    const queueTool = tools.get('comfy_queue_control')!;
    const agentRetry1 = await queueTool.execute(
      { action: 'retry_deadlock', jobId: deadJob1Id },
      { signal: new AbortController().signal },
    );
    expect(agentRetry1.ok).toBe(true);
    expect(agentRetry1.status).toBe('awaiting_user_approval');
    expect(agentRetry1.awaitingUserApproval).toBe(true);
    expect(agentRetry1.retriedJob).toBeNull();
    // ZERO background side effect: still only the 1 original deadlocked job, queueDepth === 0!
    expect(scheduler.getQueueDepth()).toBe(0);
    expect(scheduler.getJobsSnapshot()).toHaveLength(1);
    expect(scheduler.getRecoveryOffersSnapshot()).toHaveLength(1);

    // Case 2: Job originally ran under review_first (human clicked userApproved=true), then deadlocked
    sim.injectSilentDeadlock({ afterStep: 1 });
    const submittedManual = scheduler.submitWorkspace({
      workspace,
      seedOverride: 445566,
      userApproved: true,
    });
    expect(submittedManual.accepted).toBe(true);
    const deadJob2Id = submittedManual.accepted ? submittedManual.job.jobId : '';
    await waitUntil(() => scheduler.getRecoveryOffersSnapshot().some((o) => o.jobId === deadJob2Id));
    sim.clearFaultInjections();

    const agentRetry2 = await queueTool.execute(
      { action: 'retry_deadlock', jobId: deadJob2Id },
      { signal: new AbortController().signal },
    );
    expect(agentRetry2.status).toBe('awaiting_user_approval');
    expect(agentRetry2.retriedJob).toBeNull();
    expect(scheduler.getQueueDepth()).toBe(0);
    expect(scheduler.getJobsSnapshot()).toHaveLength(2);
  });

  it('R1-09: blocks pre-queued same-Seed duplicates in both normal & idle queues after deadlock while executing subsequent different-Seed jobs', async () => {
    const sim = new Rx9070XtSimulator({ stepIntervalMs: 8 });
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      watchdogSilentMs: 600_000,
      autoPurgeIdleMs: 60_000,
    });
    let pmRef: ProcessManager | null = null;
    const comfyClient = new ComfyClient({
      getBaseUrl: (): string => pmRef?.activeBaseUrl ?? 'http://127.0.0.1:8188',
    });
    const submittedSeeds: number[] = [];
    const origSubmitPrompt = comfyClient.submitPrompt.bind(comfyClient);
    comfyClient.submitPrompt = async (params) => {
      const ksampler = Object.values(params.prompt).find((n) => n.class_type === 'KSampler');
      if (ksampler && typeof ksampler.inputs.seed === 'number') {
        submittedSeeds.push(ksampler.inputs.seed);
      }
      return origSubmitPrompt(params);
    };

    const pm = new ProcessManager({
      settings,
      simulator: sim,
      probeReady: (t) => comfyClient.probeReady(t),
      pollIntervalMs: 10,
    });
    pmRef = pm;

    // R1-09 P2 (R1-V6): Drive Watchdog via controllable virtual clock + step-1 freeze event instead of a
    // fragile 110ms real wall-clock timer so cold-start CPU contention can NEVER false-kill Job 4 (seed 88888)!
    let virtualNowMs = 1_000_000;
    const job1Step1FrozenBarrier = createDeferred<void>();
    const deadlockRecoveredBarrier = createDeferred<void>();
    let job1Id = '';
    let schedulerRef: QueueScheduler | null = null;
    const watchdog = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 600_000,
      checkIntervalMs: 60_000,
      now: () => virtualNowMs,
      forceKillAndRestart: async () => {
        sim.clearFaultInjections();
        return pm.forceKillAndRestart();
      },
      onDeadlockDetected: (info) => schedulerRef?.notifyWatchdogDeadlockDetected(info.jobId),
      onDeadlockRecovered: (info) => {
        schedulerRef?.handleWatchdogDeadlockRecovered({ jobId: info.jobId, offer: info.offer });
        deadlockRecoveredBarrier.resolve();
      },
    });
    const scheduler = new QueueScheduler({
      settings,
      comfyClient,
      processManager: pm,
      watchdog,
      onJobUpdated: (job) => {
        if (job1Id && job.jobId === job1Id && job.progressStep >= 1) {
          job1Step1FrozenBarrier.resolve();
        }
      },
    });
    schedulerRef = scheduler;

    cleanups.push(async () => {
      watchdog.dispose();
      await scheduler.dispose();
      await pm.stop();
      await sim.stop();
    });

    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting', { gateMode: 'auto_run' });
    sim.injectSilentDeadlock({ afterStep: 1 });

    // Pre-queue BEFORE Job 1 deadlocks:
    // Job 1 (normal, seed 77777) -> will deadlock after step 1
    // Job 2 (normal, SAME seed 77777) -> MUST be rejected on dequeue!
    // Job 3 (idle, SAME seed 77777) -> MUST be rejected on dequeue when idle lane activates!
    // Job 4 (normal, DIFFERENT seed 88888) -> MUST execute and succeed!
    const j1 = scheduler.submitWorkspace({ workspace: ws, targetQueue: 'normal', seedOverride: 77777, userApproved: true });
    job1Id = j1.accepted ? j1.job.jobId : '';
    const j2 = scheduler.submitWorkspace({ workspace: ws, targetQueue: 'normal', seedOverride: 77777, userApproved: true });
    const j3 = scheduler.submitWorkspace({ workspace: ws, targetQueue: 'idle', seedOverride: 77777, userApproved: true });
    const j4 = scheduler.submitWorkspace({ workspace: ws, targetQueue: 'normal', seedOverride: 88888, userApproved: true });
    expect(j1.accepted && j2.accepted && j3.accepted && j4.accepted).toBe(true);

    await job1Step1FrozenBarrier.promise;
    // Deterministically advance virtual clock past the 10-minute silent threshold and trigger Watchdog check:
    virtualNowMs += 600_001;
    await watchdog.checkNow();
    await deadlockRecoveredBarrier.promise;

    // Enable away mode so idle queue (Job 3) is also drained and verified!
    scheduler.updateIdlePolicy({ awayModeEnabled: true });

    const job2Id = j2.accepted ? j2.job.jobId : '';
    const job3Id = j3.accepted ? j3.job.jobId : '';
    const job4Id = j4.accepted ? j4.job.jobId : '';

    await waitUntil(
      () => {
        const snap = scheduler.getJobsSnapshot();
        const r2 = snap.find((j) => j.jobId === job2Id);
        const r3 = snap.find((j) => j.jobId === job3Id);
        const r4 = snap.find((j) => j.jobId === job4Id);
        return (
          r2?.status === 'failed' &&
          r3?.status === 'failed' &&
          r4?.status === 'succeeded'
        );
      },
      6_000,
      () => {
        const snap = scheduler.getJobsSnapshot();
        return JSON.stringify({
          jobs: snap.map((j) => ({
            jobId: j.jobId,
            seed: j.seed,
            status: j.status,
            step: j.progressStep,
            err: j.errorMessage,
          })),
          submittedSeeds,
        });
      },
    );

    const snap = scheduler.getJobsSnapshot();
    expect(snap.find((j) => j.jobId === job1Id)?.status).toBe('deadlocked_terminated');
    expect(snap.find((j) => j.jobId === job2Id)?.retryForbiddenSameSeed).toBe(true);
    expect(snap.find((j) => j.jobId === job3Id)?.retryForbiddenSameSeed).toBe(true);
    // ComfyUI POST /prompt received seed 77777 ONLY ONCE (Job 1), NEVER for Job 2 or Job 3, and DID receive 88888 (Job 4)!
    expect(submittedSeeds).toEqual([77777, 88888]);
  });

  it('accepts only an empty plain map or a single own history entry for the requested ID', async () => {
    const entry = { status: { status_str: 'success', completed: true }, outputs: {} };
    let payload: unknown = {};
    const client = new ComfyClient({
      getBaseUrl: () => 'http://localhost',
      fetchImpl: async () => Object.assign(new Response(), { json: async () => payload }),
    });
    expect(await client.getHistory('constructor')).toBeNull();
    for (payload of [Object.create({ p1: entry }), { p1: undefined }, [], { p1: entry, other: entry }]) {
      await expect(client.getHistory('p1')).rejects.toThrow();
    }
    payload = { p1: entry };
    expect(await client.getHistory('p1')).not.toBeNull();
  });

  it('R1-10: sends promptId on /interrupt, blocks Job B behind cancel fence until A terminal & /interrupt settle, and never settles cancelled during slow submitting', async () => {
    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting', { gateMode: 'auto_run' });

    const createControlledScheduler = (opts?: {
      cancelConfirmTimeoutMs?: number;
      cancelPollIntervalMs?: number;
      onForceRestart?: () => Promise<void>;
    }) => {
      const wsHandlers: Array<{
        promptId: string;
        onEvent: (ev: ComfyWsMessageEvent) => void;
        onClose?: () => void;
        closed: boolean;
      }> = [];
      let submittedCount = 0;
      const submittedPromptIds: string[] = [];
      const interruptPromptIds: Array<string | undefined> = [];
      const runningPromptIds = new Set<string>();
      const historyByPromptId = new Map<
        string,
        {
          status: { status_str: string; completed: boolean };
          outputs: Record<string, { images?: Array<{ filename: string; subfolder: string; type: string }> }>;
        }
      >();
      let interruptHandler: (promptId?: string) => Promise<void> = async () => {};
      let submitGate: (() => Promise<void>) | null = null;
      let submitOverride:
        | ((
            params: { promptId?: string },
            pid: string,
          ) => Promise<{ promptId: string; number: number; nodeErrors: Record<string, unknown> }>)
        | null = null;
      let onGetQueue: (() => void) | null = null;
      let onGetHistory: ((promptId: string) => Promise<void> | void) | null = null;
      const promptSubmittedDefers: Array<Deferred<string>> = [createDeferred(), createDeferred(), createDeferred()];
      const submitEnteredDefers: Array<Deferred<string>> = [createDeferred(), createDeferred(), createDeferred()];

      const fakeClient = {
        async probeReady() {
          return true;
        },
        async connectWs(params: {
          clientId: string;
          onEvent: (ev: ComfyWsMessageEvent) => void;
          onClose?: () => void;
        }) {
          const slot = { promptId: '', onEvent: params.onEvent, onClose: params.onClose, closed: false };
          wsHandlers.push(slot);
          return {
            clientId: params.clientId,
            wsUrl: 'ws://mock',
            get isOpen() {
              return !slot.closed;
            },
            close() {
              slot.closed = true;
            },
          };
        },
        async submitPrompt(params: { promptId?: string }) {
          const idx = submittedCount;
          const pid = params.promptId ?? `p-${idx + 1}`;
          wsHandlers[wsHandlers.length - 1]!.promptId = pid;
          submitEnteredDefers[idx]?.resolve(pid);
          if (submitOverride) {
            return submitOverride(params, pid);
          }
          if (submitGate) {
            await submitGate();
          }
          submittedPromptIds.push(pid);
          runningPromptIds.add(pid);
          submittedCount += 1;
          promptSubmittedDefers[idx]?.resolve(pid);
          return { promptId: pid, number: submittedCount, nodeErrors: {} };
        },
        async interrupt(optsArg?: { readonly promptId?: string }) {
          interruptPromptIds.push(optsArg?.promptId);
          await interruptHandler(optsArg?.promptId);
        },
        async getQueue() {
          onGetQueue?.();
          return {
            queueRunning: [...runningPromptIds].map((id, i) => [i, id]),
            queuePending: [],
          };
        },
        async getHistory(promptId: string) {
          if (onGetHistory) {
            await onGetHistory(promptId);
          }
          return historyByPromptId.get(promptId) ?? null;
        },
        async freeMemory() {},
      } as unknown as ComfyClient;

      const settings = createHostSettingsReader({
        simulatorMode: 'disabled',
        autoPurgeIdleMs: 60_000,
      });
      const pm = new ProcessManager({
        settings,
        probeReady: async () => true,
      });
      if (opts?.onForceRestart) {
        const restartHook = opts.onForceRestart;
        pm.forceKillAndRestart = async () => {
          await restartHook();
          return { baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 5, generation: 2 };
        };
      }
      const watchdog = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 600_000,
        forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 10, generation: 2 }),
      });
      const scheduler = new QueueScheduler({
        settings,
        comfyClient: fakeClient,
        processManager: pm,
        watchdog,
        cancelConfirmTimeoutMs: opts?.cancelConfirmTimeoutMs ?? 400,
        cancelPollIntervalMs: opts?.cancelPollIntervalMs ?? 15,
      });
      cleanups.push(async () => {
        watchdog.dispose();
        await scheduler.dispose();
      });

      return {
        scheduler,
        pm,
        wsHandlers,
        submittedPromptIds,
        interruptPromptIds,
        runningPromptIds,
        historyByPromptId,
        promptSubmittedDefers,
        submitEnteredDefers,
        setInterruptHandler(fn: (promptId?: string) => Promise<void>) {
          interruptHandler = fn;
        },
        setSubmitGate(fn: (() => Promise<void>) | null) {
          submitGate = fn;
        },
        setSubmitOverride(
          fn:
            | ((
                params: { promptId?: string },
                pid: string,
              ) => Promise<{ promptId: string; number: number; nodeErrors: Record<string, unknown> }>)
            | null,
        ) {
          submitOverride = fn;
        },
        setOnGetQueue(fn: (() => void) | null) {
          onGetQueue = fn;
        },
        setOnGetHistory(fn: ((promptId: string) => Promise<void> | void) | null) {
          onGetHistory = fn;
        },
      };
    };

    // --- Race 1 (Cancel Fence + promptId): Cancel A starts; /interrupt is delayed; WS finishes A.
    //     Job B MUST NOT start until A's /interrupt request has ALSO finished! ---
    {
      const env = createControlledScheduler();
      const interruptEntered = createDeferred<void>();
      const releaseInterrupt = createDeferred<void>();
      env.setInterruptHandler(async () => {
        interruptEntered.resolve();
        await releaseInterrupt.promise;
      });

      const a = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 101, userApproved: true });
      const b = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 202, userApproved: true });
      expect(a.accepted && b.accepted).toBe(true);
      const jobAId = a.accepted ? a.job.jobId : '';
      const jobBId = b.accepted ? b.job.jobId : '';

      const promptA = await env.promptSubmittedDefers[0]!.promise;
      const cancelAPromise = env.scheduler.cancelJob(jobAId);
      await interruptEntered.promise;
      expect(env.interruptPromptIds).toEqual([promptA]);

      // WS finishes A while /interrupt is STILL in flight
      env.runningPromptIds.delete(promptA);
      env.wsHandlers[0]!.onEvent({ kind: 'execution_success', promptId: promptA });
      await waitUntil(() => env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobAId)?.status === 'succeeded');

      // Flush microtask turns: cancel fence MUST hold back Job B while /interrupt is unresolved!
      await Promise.resolve();
      await Promise.resolve();
      expect(env.submittedPromptIds).toEqual([promptA]);
      expect(env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobBId)?.status).toBe('queued');

      // Now /interrupt resolves -> fence opens -> ONLY NOW does Job B start!
      releaseInterrupt.resolve();
      const cancelledRecordA = await cancelAPromise;
      expect(cancelledRecordA?.status).toBe('succeeded');
      const promptB = await env.promptSubmittedDefers[1]!.promise;
      expect(env.submittedPromptIds).toEqual([promptA, promptB]);
      await waitUntil(() => env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobBId)?.status === 'running');

      env.runningPromptIds.delete(promptB);
      env.wsHandlers[1]!.onEvent({ kind: 'execution_success', promptId: promptB });
      await waitUntil(() => env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobBId)?.status === 'succeeded');
    }

    // --- Race 2 (Deterministic latch, zero wall-clock sleep): /interrupt succeeds immediately,
    //     backend still reports promptA running on /queue -> B MUST wait until execution_interrupted! ---
    {
      const env = createControlledScheduler();
      const queuePolled = createDeferred<void>();
      env.setOnGetQueue(() => queuePolled.resolve());

      const a = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 303, userApproved: true });
      const b = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 404, userApproved: true });
      const jobAId = a.accepted ? a.job.jobId : '';
      const jobBId = b.accepted ? b.job.jobId : '';

      const promptA = await env.promptSubmittedDefers[0]!.promise;
      let cancelDone = false;
      const cancelPromise = env.scheduler.cancelJob(jobAId).then((r) => {
        cancelDone = true;
        return r;
      });

      // Deterministic latch: wait until waitForBackendCancelConfirmation has actively polled GET /queue
      await queuePolled.promise;
      expect(cancelDone).toBe(false);
      expect(env.submittedPromptIds).toEqual([promptA]);

      // Backend finally emits execution_interrupted -> A settles, cancel resolves, THEN B starts!
      env.runningPromptIds.delete(promptA);
      env.wsHandlers[0]!.onEvent({ kind: 'execution_interrupted', promptId: promptA });
      const resA = await cancelPromise;
      expect(resA?.status).toBe('cancelled');
      const promptB = await env.promptSubmittedDefers[1]!.promise;
      expect(promptB).toBeTruthy();
      await waitUntil(() => env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobBId)?.status === 'running');
      expect(env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobBId)?.status).toBe('running');
    }

    // --- Race 3: /interrupt HTTP fails (500) -> cancel rejects, slot stays locked, B NEVER starts concurrently! ---
    {
      const env = createControlledScheduler();
      env.setInterruptHandler(async () => {
        throw new Error('POST /interrupt failed with HTTP 500');
      });

      const a = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 505, userApproved: true });
      const b = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 606, userApproved: true });
      const jobAId = a.accepted ? a.job.jobId : '';
      const jobBId = b.accepted ? b.job.jobId : '';

      const promptA = await env.promptSubmittedDefers[0]!.promise;
      await expect(env.scheduler.cancelJob(jobAId)).rejects.toThrow(/HTTP 500/);

      expect(env.submittedPromptIds).toEqual([promptA]);
      expect(env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobAId)?.status).toBe('running');
      expect(env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobBId)?.status).toBe('queued');
    }

    // --- Race 4 (3-state submitting phase): Cancel while `POST /prompt` is STILL in flight (`submitting`)
    //     and `/queue` is temporarily empty -> MUST NOT settle `cancelled` prematurely! ---
    {
      const env = createControlledScheduler();
      const releaseSubmit = createDeferred<void>();
      const interruptCalled = createDeferred<void>();
      env.setSubmitGate(async () => {
        await releaseSubmit.promise;
      });
      env.setInterruptHandler(async () => {
        interruptCalled.resolve();
      });

      const a = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 707, userApproved: true });
      const b = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 808, userApproved: true });
      const jobAId = a.accepted ? a.job.jobId : '';
      const jobBId = b.accepted ? b.job.jobId : '';

      const promptA = await env.submitEnteredDefers[0]!.promise;
      let cancelResolved = false;
      const cancelPromise = env.scheduler.cancelJob(jobAId).then((r) => {
        cancelResolved = true;
        return r;
      });

      // Even though `/queue` is empty right now, submitPhase is `'submitting'` so cancel MUST wait!
      await Promise.resolve();
      await Promise.resolve();
      expect(cancelResolved).toBe(false);
      expect(env.interruptPromptIds).toEqual([]);
      expect(env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobBId)?.status).toBe('queued');

      // Backend now accepts slow POST /prompt -> cancelJob immediately fires POST /interrupt { promptId: promptA }!
      env.setSubmitGate(null);
      releaseSubmit.resolve();
      await interruptCalled.promise;
      expect(env.interruptPromptIds).toEqual([promptA]);
      expect(cancelResolved).toBe(false); // Still awaiting backend terminal confirmation!

      // Backend emits execution_interrupted -> A settles as cancelled, THEN B starts!
      env.runningPromptIds.delete(promptA);
      env.wsHandlers[0]!.onEvent({ kind: 'execution_interrupted', promptId: promptA });
      const resA = await cancelPromise;
      expect(resA?.status).toBe('cancelled');
      const promptB = await env.promptSubmittedDefers[1]!.promise;
      expect(promptB).toBeTruthy();
    }

    // --- Race 5 (R1-10 P0: Ambiguous `POST /prompt` response loss vs definitive 400 rejection):
    //     Backend enqueues `promptA` then drops HTTP socket -> `unknown_submitted` MUST hold serial slot,
    //     send `POST /interrupt { promptId }` on cancel, and NEVER launch Job B until `promptA` leaves `/queue`! ---
    {
      const env = createControlledScheduler({ cancelConfirmTimeoutMs: 600, cancelPollIntervalMs: 15 });
      let firstAttempt = true;
      env.setSubmitOverride(async (_params, pid) => {
        if (firstAttempt) {
          firstAttempt = false;
          env.submittedPromptIds.push(pid);
          env.runningPromptIds.add(pid); // Backend genuinely accepted & started `promptA`!
          throw new Error('socket hang up after backend enqueue');
        }
        env.submittedPromptIds.push(pid);
        env.runningPromptIds.add(pid);
        env.promptSubmittedDefers[1]!.resolve(pid);
        return { promptId: pid, number: 2, nodeErrors: {} };
      });

      const a = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 901, userApproved: true });
      const b = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 902, userApproved: true });
      const jobAId = a.accepted ? a.job.jobId : '';
      const jobBId = b.accepted ? b.job.jobId : '';

      const promptA = await env.submitEnteredDefers[0]!.promise;
      await new Promise((r) => setTimeout(r, 45));
      // Job B MUST remain queued while `promptA` is still in `/queue` despite `submitPrompt` throwing!
      expect(env.submittedPromptIds).toEqual([promptA]);
      expect(env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobBId)?.status).toBe('queued');

      let cancelSettled = false;
      const cancelPromise = env.scheduler.cancelJob(jobAId).then((r) => {
        cancelSettled = true;
        return r;
      });
      await waitUntil(() => env.interruptPromptIds.includes(promptA));
      expect(cancelSettled).toBe(false);
      expect(env.submittedPromptIds).toEqual([promptA]);

      // Backend finishes interrupting `promptA` and removes it from `/queue` -> A settles `cancelled`, THEN B starts!
      env.runningPromptIds.delete(promptA);
      const cancelledA = await cancelPromise;
      expect(cancelledA?.status).toBe('cancelled');
      const promptB = await env.promptSubmittedDefers[1]!.promise;
      expect(promptB).toBeTruthy();

      // Definitive HTTP 400 validation error (`ComfyPromptRejectedError`) immediately fails without blocking next job
      const env400 = createControlledScheduler();
      let callIdx = 0;
      env400.setSubmitOverride(async (_p, pid) => {
        callIdx += 1;
        if (callIdx === 1) {
          throw new ComfyPromptRejectedError('Prompt validation failed', 400);
        }
        env400.submittedPromptIds.push(pid);
        env400.promptSubmittedDefers[1]!.resolve(pid);
        return { promptId: pid, number: 2, nodeErrors: {} };
      });
      const r400A = env400.scheduler.submitWorkspace({ workspace: ws, seedOverride: 903, userApproved: true });
      env400.scheduler.submitWorkspace({ workspace: ws, seedOverride: 904, userApproved: true });
      const promptAfter400 = await env400.promptSubmittedDefers[1]!.promise;
      expect(promptAfter400).toBeTruthy();
      expect(
        env400.scheduler.getJobsSnapshot().find((j) => j.jobId === (r400A.accepted ? r400A.job.jobId : ''))?.status,
      ).toBe('failed');
    }

    // --- Race 6 (R1-10 P0: Mid-run WebSocket disconnect reconciles via `/queue` + `/history` or escalates to restart): ---
    {
      const env = createControlledScheduler({ cancelConfirmTimeoutMs: 600, cancelPollIntervalMs: 15 });
      const a = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 911, userApproved: true });
      const b = env.scheduler.submitWorkspace({ workspace: ws, seedOverride: 912, userApproved: true });
      const jobAId = a.accepted ? a.job.jobId : '';
      const jobBId = b.accepted ? b.job.jobId : '';

      const promptA = await env.promptSubmittedDefers[0]!.promise;
      // Drop WS mid-run while `promptA` is STILL executing in `runningPromptIds`!
      env.wsHandlers[0]!.closed = true;
      env.wsHandlers[0]!.onClose?.();

      await new Promise((r) => setTimeout(r, 45));
      // Job A MUST NOT settle early as failed, and Job B MUST NOT start while `promptA` is in `/queue`!
      expect(env.submittedPromptIds).toEqual([promptA]);
      expect(env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobBId)?.status).toBe('queued');

      // Backend finishes `promptA`, records `/history/{promptA}`, and removes `promptA` from `/queue`
      env.historyByPromptId.set(promptA, {
        status: { status_str: 'success', completed: true },
        outputs: { '9': { images: [{ filename: 'ws_recovered.png', subfolder: '', type: 'output' }] } },
      });
      env.runningPromptIds.delete(promptA);

      await waitUntil(() => env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobAId)?.status === 'succeeded');
      expect(env.scheduler.getJobsSnapshot().find((j) => j.jobId === jobAId)?.outputImageUrls[0]).toContain(
        'ws_recovered.png',
      );
      const promptB = await env.promptSubmittedDefers[1]!.promise;
      expect(promptB).toBeTruthy();

      // Subcase 6b: Reconciliation timeout while `promptA` stays wedged -> escalates to `forceKillAndRestart` BEFORE Job B!
      let restartCalls = 0;
      let restartCompletedBeforeB = false;
      const envTimeout = createControlledScheduler({
        cancelConfirmTimeoutMs: 90,
        cancelPollIntervalMs: 15,
        onForceRestart: async () => {
          restartCalls += 1;
          envTimeout.runningPromptIds.clear();
        },
      });
      const origSubmit = envTimeout.setSubmitGate;
      void origSubmit;
      let seenFirst = false;
      envTimeout.setSubmitOverride(async (_p, pid) => {
        if (!seenFirst) {
          seenFirst = true;
          envTimeout.submittedPromptIds.push(pid);
          envTimeout.runningPromptIds.add(pid);
          envTimeout.promptSubmittedDefers[0]!.resolve(pid);
          return { promptId: pid, number: 1, nodeErrors: {} };
        }
        restartCompletedBeforeB = restartCalls === 1;
        envTimeout.submittedPromptIds.push(pid);
        envTimeout.promptSubmittedDefers[1]!.resolve(pid);
        return { promptId: pid, number: 2, nodeErrors: {} };
      });
      const ta = envTimeout.scheduler.submitWorkspace({ workspace: ws, seedOverride: 921, userApproved: true });
      envTimeout.scheduler.submitWorkspace({ workspace: ws, seedOverride: 922, userApproved: true });
      await envTimeout.promptSubmittedDefers[0]!.promise;
      envTimeout.wsHandlers[0]!.closed = true;
      envTimeout.wsHandlers[0]!.onClose?.();

      await envTimeout.promptSubmittedDefers[1]!.promise;
      expect(restartCalls).toBe(1);
      expect(restartCompletedBeforeB).toBe(true);
      expect(
        envTimeout.scheduler.getJobsSnapshot().find((j) => j.jobId === (ta.accepted ? ta.job.jobId : ''))?.status,
      ).toBe('failed');
    }

    // --- Race 7 (R1-10 P0#2: Delayed-enqueue `unknown_submitted` race — `POST /prompt` times out WHILE
    //     backend is still validating A so BOTH `/queue` and `/history` are initially empty!):
    //     Neither `reconcileBackendRunUntilTerminal` nor `cancelJob` may release the serial slot on empty reads! ---
    {
      // 7a: Reconcile path — multiple empty `/queue` + `/history` polls MUST NOT settle A or start B;
      //     A later finishes validation, enters `/queue`, completes in `/history`, and ONLY THEN does B start!
      let emptyQueuePollsObserved = 0;
      const threeEmptyPollsSeen = createDeferred<void>();
      const envDelayed = createControlledScheduler({
        cancelConfirmTimeoutMs: 1_200,
        cancelPollIntervalMs: 15,
      });
      envDelayed.setOnGetQueue(() => {
        if (envDelayed.runningPromptIds.size === 0 && envDelayed.historyByPromptId.size === 0) {
          emptyQueuePollsObserved += 1;
          if (emptyQueuePollsObserved >= 3) {
            threeEmptyPollsSeen.resolve();
          }
        }
      });

      let firstCall = true;
      envDelayed.setSubmitOverride(async (_p, pid) => {
        if (firstCall) {
          firstCall = false;
          envDelayed.submittedPromptIds.push(pid);
          // Notice: DO NOT add `pid` to `runningPromptIds` yet — backend is still inside `validate_prompt`!
          throw new Error('HTTP request timeout while ComfyUI is still validating promptA');
        }
        envDelayed.submittedPromptIds.push(pid);
        envDelayed.runningPromptIds.add(pid);
        envDelayed.promptSubmittedDefers[1]!.resolve(pid);
        return { promptId: pid, number: 2, nodeErrors: {} };
      });

      const da = envDelayed.scheduler.submitWorkspace({ workspace: ws, seedOverride: 931, userApproved: true });
      const db = envDelayed.scheduler.submitWorkspace({ workspace: ws, seedOverride: 932, userApproved: true });
      const jobAId = da.accepted ? da.job.jobId : '';
      const jobBId = db.accepted ? db.job.jobId : '';

      const promptA = await envDelayed.submitEnteredDefers[0]!.promise;
      await threeEmptyPollsSeen.promise;
      // Even after >=3 polls where BOTH `/queue` and `/history` returned empty, A is STILL active and B is STILL queued!
      expect(envDelayed.submittedPromptIds).toEqual([promptA]);
      expect(envDelayed.scheduler.getJob(jobAId)?.status).toBe('submitting');
      expect(envDelayed.scheduler.getJob(jobBId)?.status).toBe('queued');

      // Now backend finishes `validate_prompt` and enqueues `promptA`, then completes `promptA` in `/history`!
      envDelayed.runningPromptIds.add(promptA);
      await new Promise((r) => setTimeout(r, 25));
      expect(envDelayed.submittedPromptIds).toEqual([promptA]);

      envDelayed.historyByPromptId.set(promptA, {
        status: { status_str: 'success', completed: true },
        outputs: { '9': { images: [{ filename: 'late_enqueued_ok.png', subfolder: '', type: 'output' }] } },
      });
      envDelayed.runningPromptIds.delete(promptA);

      await waitUntil(() => envDelayed.scheduler.getJob(jobAId)?.status === 'succeeded');
      const promptB = await envDelayed.promptSubmittedDefers[1]!.promise;
      expect(promptB).toBeTruthy();

      // 7b: `cancelJob` path under delayed-enqueue `unknown_submitted` — empty `/queue` + `/history` MUST NOT
      //     resolve `cancelJob` or release B; once `promptA` enters `/queue`, scheduler re-interrupts it!
      let cancelEmptyPolls = 0;
      const twoCancelEmptyPolls = createDeferred<void>();
      const envCancelDelayed = createControlledScheduler({
        cancelConfirmTimeoutMs: 1_200,
        cancelPollIntervalMs: 15,
      });
      envCancelDelayed.setOnGetQueue(() => {
        if (envCancelDelayed.runningPromptIds.size === 0) {
          cancelEmptyPolls += 1;
          if (cancelEmptyPolls >= 2) {
            twoCancelEmptyPolls.resolve();
          }
        }
      });

      let firstCancelSubmit = true;
      envCancelDelayed.setSubmitOverride(async (_p, pid) => {
        if (firstCancelSubmit) {
          firstCancelSubmit = false;
          envCancelDelayed.submittedPromptIds.push(pid);
          throw new Error('timeout prior to prompt_queue.put');
        }
        envCancelDelayed.submittedPromptIds.push(pid);
        envCancelDelayed.runningPromptIds.add(pid);
        envCancelDelayed.promptSubmittedDefers[1]!.resolve(pid);
        return { promptId: pid, number: 2, nodeErrors: {} };
      });

      const ca = envCancelDelayed.scheduler.submitWorkspace({ workspace: ws, seedOverride: 933, userApproved: true });
      const cb = envCancelDelayed.scheduler.submitWorkspace({ workspace: ws, seedOverride: 934, userApproved: true });
      const cJobAId = ca.accepted ? ca.job.jobId : '';
      const cJobBId = cb.accepted ? cb.job.jobId : '';

      const cPromptA = await envCancelDelayed.submitEnteredDefers[0]!.promise;
      let cancelFinished = false;
      const cancelTask = envCancelDelayed.scheduler.cancelJob(cJobAId).then((r) => {
        cancelFinished = true;
        return r;
      });

      await twoCancelEmptyPolls.promise;
      expect(cancelFinished).toBe(false);
      expect(envCancelDelayed.submittedPromptIds).toEqual([cPromptA]);
      expect(envCancelDelayed.scheduler.getJob(cJobBId)?.status).toBe('queued');

      // Backend now finishes validation and enqueues `cPromptA` -> scheduler detects it in `/queue` and interrupts it!
      const prevInterruptCount = envCancelDelayed.interruptPromptIds.length;
      envCancelDelayed.runningPromptIds.add(cPromptA);
      await waitUntil(() => envCancelDelayed.interruptPromptIds.length > prevInterruptCount);
      envCancelDelayed.runningPromptIds.delete(cPromptA);

      const cancelledRec = await cancelTask;
      expect(cancelledRec?.status).toBe('cancelled');
      const cPromptB = await envCancelDelayed.promptSubmittedDefers[1]!.promise;
      expect(cPromptB).toBeTruthy();
    }

    // --- Race 8 (R1-10 P0#3: Watchdog recovery failure on external unmanaged instance OR surviving child PID
    //     MUST engage `uncertainBackendBarrier` and NEVER release Job B until original job/process terminates): ---
    {
      // 8a: External unmanaged instance (`pm.forceKillAndRestart()` rejects) — Job B stays queued while `promptA` lives!
      const extRunning = new Set<string>();
      const extHistory = new Map<
        string,
        { status: { status_str: string; completed: boolean }; outputs: Record<string, never> }
      >();
      const extSubmitted: string[] = [];
      const extSecondSubmitted = createDeferred<string>();

      const extSettings = createHostSettingsReader({
        simulatorMode: 'disabled',
        watchdogSilentMs: 50,
        autoPurgeIdleMs: 60_000,
      });
      const extPm = new ProcessManager({
        settings: extSettings,
        probeReady: async () => true, // Attaches as external unmanaged instance!
      });
      let recoveryFailedNotified = false;
      let schedulerRef: QueueScheduler | null = null;
      const extWatchdog = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 50,
        checkIntervalMs: 25,
        forceKillAndRestart: () => extPm.forceKillAndRestart(),
        onDeadlockDetected: (info) => {
          schedulerRef?.notifyWatchdogDeadlockDetected(info.jobId);
        },
        onDeadlockRecovered: (info) => {
          schedulerRef?.handleWatchdogDeadlockRecovered({ jobId: info.jobId, offer: info.offer });
        },
        onRecoveryError: (jobId, error) => {
          recoveryFailedNotified = true;
          schedulerRef?.handleWatchdogRecoveryFailed(jobId, error);
        },
      });
      const extClient = {
        async probeReady() {
          return true;
        },
        async connectWs(params: { clientId: string }) {
          return {
            clientId: params.clientId,
            wsUrl: 'ws://mock-ext',
            isOpen: true,
            close() {},
          };
        },
        async submitPrompt(params: { promptId?: string }) {
          const pid = params.promptId ?? `ext-${extSubmitted.length + 1}`;
          extSubmitted.push(pid);
          extRunning.add(pid);
          if (extSubmitted.length === 2) {
            extSecondSubmitted.resolve(pid);
          }
          return { promptId: pid, number: extSubmitted.length, nodeErrors: {} };
        },
        async getQueue() {
          return {
            queueRunning: [...extRunning].map((id, idx) => [idx, id]),
            queuePending: [],
          };
        },
        async getHistory(pid: string) {
          return extHistory.get(pid) ?? null;
        },
        async freeMemory() {},
      } as unknown as ComfyClient;

      const extScheduler = new QueueScheduler({
        settings: extSettings,
        comfyClient: extClient,
        processManager: extPm,
        watchdog: extWatchdog,
        cancelPollIntervalMs: 15,
      });
      schedulerRef = extScheduler;
      cleanups.push(async () => {
        extWatchdog.dispose();
        await extScheduler.dispose();
      });

      const wa = extScheduler.submitWorkspace({ workspace: ws, seedOverride: 941, userApproved: true });
      const wb = extScheduler.submitWorkspace({ workspace: ws, seedOverride: 942, userApproved: true });
      const wJobAId = wa.accepted ? wa.job.jobId : '';
      const wJobBId = wb.accepted ? wb.job.jobId : '';

      await waitUntil(() => recoveryFailedNotified);
      expect(extPm.isExternalUnmanagedInstance).toBe(true);
      expect(extScheduler.getJob(wJobAId)?.status).toBe('deadlocked_terminated');

      // Wait across several monitor ticks: because `promptA` is STILL in `extRunning`, Job B MUST remain locked!
      await new Promise((r) => setTimeout(r, 65));
      expect(extSubmitted).toHaveLength(1);
      expect(extScheduler.getJob(wJobBId)?.status).toBe('queued');

      // Now original external job terminates (or external ComfyUI is restarted clean -> `extRunning` cleared):
      const promptA = extSubmitted[0]!;
      extRunning.delete(promptA);
      extHistory.set(promptA, { status: { status_str: 'error', completed: false }, outputs: {} });

      const promptB = await extSecondSubmitted.promise;
      expect(promptB).toBeTruthy();
      expect(extSubmitted).toHaveLength(2);
    }

    // --- Race 9 (R1-10 P0#1 R1-V5: Late WS `execution_start` arriving AFTER pre-enqueue empty `/queue` snapshot
    //     while `getHistory(promptA)` is awaiting MUST NEVER release the serial slot using the stale empty snapshot!): ---
    {
      // 9a: `reconcileBackendRunUntilTerminal` path
      const envLateWs = createControlledScheduler({
        cancelConfirmTimeoutMs: 1_500,
        cancelPollIntervalMs: 15,
      });
      let firstSubmit = true;
      envLateWs.setSubmitOverride(async (_p, pid) => {
        if (firstSubmit) {
          firstSubmit = false;
          envLateWs.submittedPromptIds.push(pid);
          throw new Error('POST /prompt client timeout before enqueue completed');
        }
        envLateWs.submittedPromptIds.push(pid);
        envLateWs.runningPromptIds.add(pid);
        envLateWs.promptSubmittedDefers[1]!.resolve(pid);
        return { promptId: pid, number: 2, nodeErrors: {} };
      });

      let injectedLateWsOnFirstHistory = false;
      const lateWsInjected = createDeferred<void>();
      envLateWs.setOnGetHistory((pid) => {
        if (!injectedLateWsOnFirstHistory) {
          injectedLateWsOnFirstHistory = true;
          // At this exact instant, `getQueue()` ALREADY returned empty `[]` while `submitPhase` was `'unknown_submitted'`.
          // Now Job A finishes validation, enters `runningPromptIds`, and emits WS `execution_start` (`submitPhase -> 'accepted'`),
          // while `getHistory(pid)` returns `null` because Job A JUST started executing!
          envLateWs.runningPromptIds.add(pid);
          envLateWs.wsHandlers[0]?.onEvent({ kind: 'execution_start', promptId: pid });
          lateWsInjected.resolve();
        }
      });

      const la = envLateWs.scheduler.submitWorkspace({ workspace: ws, seedOverride: 951, userApproved: true });
      const lb = envLateWs.scheduler.submitWorkspace({ workspace: ws, seedOverride: 952, userApproved: true });
      const lJobAId = la.accepted ? la.job.jobId : '';
      const lJobBId = lb.accepted ? lb.job.jobId : '';

      const lPromptA = await envLateWs.submitEnteredDefers[0]!.promise;
      await lateWsInjected.promise;
      // Wait across multiple reconcile ticks while `lPromptA` is actively executing in `runningPromptIds`:
      // Job A MUST NOT be settled from the pre-enqueue empty snapshot, and Job B MUST remain queued!
      await new Promise((r) => setTimeout(r, 60));
      expect(envLateWs.submittedPromptIds).toEqual([lPromptA]);
      expect(envLateWs.scheduler.getJob(lJobBId)?.status).toBe('queued');
      expect(['submitting', 'running']).toContain(envLateWs.scheduler.getJob(lJobAId)?.status);

      // Now Job A genuinely finishes and writes `/history/{lPromptA}`:
      envLateWs.historyByPromptId.set(lPromptA, {
        status: { status_str: 'success', completed: true },
        outputs: { '9': { images: [{ filename: 'race9a_ok.png', subfolder: '', type: 'output' }] } },
      });
      envLateWs.runningPromptIds.delete(lPromptA);
      await waitUntil(() => envLateWs.scheduler.getJob(lJobAId)?.status === 'succeeded');
      expect(await envLateWs.promptSubmittedDefers[1]!.promise).toBeTruthy();

      // 9b: `waitForBackendCancelConfirmation` path — exact same TOCTOU order during `cancelJob`!
      const envCancelLateWs = createControlledScheduler({
        cancelConfirmTimeoutMs: 1_500,
        cancelPollIntervalMs: 15,
      });
      let firstCancelSub = true;
      envCancelLateWs.setSubmitOverride(async (_p, pid) => {
        if (firstCancelSub) {
          firstCancelSub = false;
          envCancelLateWs.submittedPromptIds.push(pid);
          throw new Error('POST /prompt timeout prior to enqueue');
        }
        envCancelLateWs.submittedPromptIds.push(pid);
        envCancelLateWs.runningPromptIds.add(pid);
        envCancelLateWs.promptSubmittedDefers[1]!.resolve(pid);
        return { promptId: pid, number: 2, nodeErrors: {} };
      });

      let injectedCancelLateWs = false;
      const cancelLateWsInjected = createDeferred<void>();
      envCancelLateWs.setOnGetHistory((pid) => {
        if (!injectedCancelLateWs) {
          injectedCancelLateWs = true;
          envCancelLateWs.runningPromptIds.add(pid);
          envCancelLateWs.wsHandlers[0]?.onEvent({ kind: 'execution_start', promptId: pid });
          cancelLateWsInjected.resolve();
        }
      });

      const cla = envCancelLateWs.scheduler.submitWorkspace({ workspace: ws, seedOverride: 953, userApproved: true });
      const clb = envCancelLateWs.scheduler.submitWorkspace({ workspace: ws, seedOverride: 954, userApproved: true });
      const clJobAId = cla.accepted ? cla.job.jobId : '';
      const clJobBId = clb.accepted ? clb.job.jobId : '';

      const clPromptA = await envCancelLateWs.submitEnteredDefers[0]!.promise;
      let cancelDone = false;
      const cancelPromise = envCancelLateWs.scheduler.cancelJob(clJobAId).then((r) => {
        cancelDone = true;
        return r;
      });

      await cancelLateWsInjected.promise;
      const interruptsAtInjection = envCancelLateWs.interruptPromptIds.length;
      await new Promise((r) => setTimeout(r, 45));
      // While `clPromptA` is still in `runningPromptIds`, `cancelJob` MUST NOT have resolved from the stale empty snapshot!
      expect(cancelDone).toBe(false);
      expect(envCancelLateWs.submittedPromptIds).toEqual([clPromptA]);
      expect(envCancelLateWs.scheduler.getJob(clJobBId)?.status).toBe('queued');
      // Next fresh `getQueue()` observed `clPromptA` running and re-issued `/interrupt`:
      expect(envCancelLateWs.interruptPromptIds.length).toBeGreaterThan(interruptsAtInjection);

      envCancelLateWs.runningPromptIds.delete(clPromptA);
      const cancelResult = await cancelPromise;
      expect(cancelResult?.status).toBe('cancelled');
      expect(await envCancelLateWs.promptSubmittedDefers[1]!.promise).toBeTruthy();
    }

    // --- Race 10 (R1-10 P0#2 R1-V5: Incomplete / malformed HTTP 200 `/queue` & `/history` payloads MUST be rejected
    //     and MUST NEVER clear Watchdog `uncertainBackendBarrier` while original accepted job may still be running!): ---
    {
      for (const badQueuePayload of [
        {},
        [],
        { queue_running: [] },
        { queue_pending: [] },
        { queue_running: 'busy', queue_pending: [] },
        { queue_running: [{ id: 'not-a-tuple' }], queue_pending: [] },
        { queue_running: [[0, '']], queue_pending: [] },
      ]) {
        const strictQueueClient = new ComfyClient({
          getBaseUrl: () => 'http://127.0.0.1:8188',
          fetchImpl: (async () =>
            new Response(JSON.stringify(badQueuePayload), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch,
        });
        await expect(strictQueueClient.getQueue()).rejects.toThrow();
      }

      for (const badHistoryPayload of [[], 'bad', { p1: null }, { p1: [] }]) {
        const strictHistClient = new ComfyClient({
          getBaseUrl: () => 'http://127.0.0.1:8188',
          fetchImpl: (async () =>
            new Response(JSON.stringify(badHistoryPayload), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch,
        });
        await expect(strictHistClient.getHistory('p1')).rejects.toThrow();
      }

      let serveValidEmptyQueue = false;
      let malformedQueuePolls = 0;
      const threeMalformedPolls = createDeferred<void>();
      const barrierSubmitted: string[] = [];
      const secondBarrierSubmitted = createDeferred<string>();

      const extHttpClient = new ComfyClient({
        getBaseUrl: () => 'http://127.0.0.1:8188',
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/queue')) {
            if (!serveValidEmptyQueue) {
              malformedQueuePolls += 1;
              if (malformedQueuePolls >= 3) threeMalformedPolls.resolve();
              // Degraded gateway returns HTTP 200 `{ status: "degraded" }` missing `queue_running` & `queue_pending`!
              return new Response(JSON.stringify({ status: 'degraded' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(JSON.stringify({ queue_running: [], queue_pending: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url.includes('/history/')) {
            return new Response(JSON.stringify({}), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }) as typeof fetch,
      });

      const malformedSettings = createHostSettingsReader({
        simulatorMode: 'disabled',
        watchdogSilentMs: 45,
        autoPurgeIdleMs: 60_000,
      });
      const malformedPm = new ProcessManager({
        settings: malformedSettings,
        probeReady: async () => true,
      });
      let malformedSchedRef: QueueScheduler | null = null;
      const malformedWd = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 45,
        checkIntervalMs: 20,
        forceKillAndRestart: () => malformedPm.forceKillAndRestart(),
        onDeadlockDetected: (info) => malformedSchedRef?.notifyWatchdogDeadlockDetected(info.jobId),
        onDeadlockRecovered: (info) =>
          malformedSchedRef?.handleWatchdogDeadlockRecovered({ jobId: info.jobId, offer: info.offer }),
        onRecoveryError: (jobId, err) => malformedSchedRef?.handleWatchdogRecoveryFailed(jobId, err),
      });
      const wrappedClient = {
        async probeReady() {
          return true;
        },
        async connectWs(params: { clientId: string }) {
          return { clientId: params.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} };
        },
        async submitPrompt(params: { promptId?: string }) {
          const pid = params.promptId ?? `b-${barrierSubmitted.length + 1}`;
          barrierSubmitted.push(pid);
          if (barrierSubmitted.length === 2) secondBarrierSubmitted.resolve(pid);
          return { promptId: pid, number: barrierSubmitted.length, nodeErrors: {} };
        },
        getQueue: () => extHttpClient.getQueue(),
        getHistory: (pid: string) => extHttpClient.getHistory(pid),
        async freeMemory() {},
      } as unknown as ComfyClient;

      const malformedSched = new QueueScheduler({
        settings: malformedSettings,
        comfyClient: wrappedClient,
        processManager: malformedPm,
        watchdog: malformedWd,
        cancelPollIntervalMs: 15,
      });
      malformedSchedRef = malformedSched;
      cleanups.push(async () => {
        malformedWd.dispose();
        await malformedSched.dispose();
      });

      const ma = malformedSched.submitWorkspace({ workspace: ws, seedOverride: 961, userApproved: true });
      const mb = malformedSched.submitWorkspace({ workspace: ws, seedOverride: 962, userApproved: true });
      await threeMalformedPolls.promise;
      // Even though job A was `wasAccepted === true` and HTTP 200 `/queue` + `/history` returned `{}` >= 3 times,
      // `uncertainBackendBarrier` MUST stay locked and Job B MUST remain queued!
      expect(malformedSched.getJob(ma.accepted ? ma.job.jobId : '')?.status).toBe('deadlocked_terminated');
      expect(barrierSubmitted).toHaveLength(1);
      expect(malformedSched.getJob(mb.accepted ? mb.job.jobId : '')?.status).toBe('queued');

      // Once `/queue` returns a contract-valid `{ queue_running: [], queue_pending: [] }`, barrier releases cleanly:
      serveValidEmptyQueue = true;
      expect(await secondBarrierSubmitted.promise).toBeTruthy();
      expect(barrierSubmitted).toHaveLength(2);
    }

    // --- Race 11 (R1-10 P0#1 & P1#1 R1-V6: History objects lacking confirmed terminal status AND
    //     whitespace-padded queue tuple IDs MUST be rejected and NEVER release serial slot or Watchdog barrier!): ---
    {
      for (const unconfirmedHistPayload of [
        { error: 'busy' },
        { otherId: { status: { status_str: 'success', completed: true } } },
        { p1: { status: { status_str: 'success', completed: true }, outputs: {} }, error: 'busy' },
        { p1: {} },
        { p1: { outputs: {} } },
        { p1: { status: {}, outputs: {} } },
        { p1: { status: { status_str: 'success' }, outputs: {} } },
        { p1: { status: { status_str: 'success', completed: 'true' }, outputs: {} } },
        { p1: { status: { status_str: 'success', completed: false }, outputs: {} } },
        { p1: { status: { status_str: 'running', completed: false }, outputs: {} } },
        { p1: { status: { status_str: 'unknown', completed: false }, outputs: {} } },
        { p1: { status: { status_str: ' success ', completed: true }, outputs: {} } },
        { p1: { status: { status_str: 'error', completed: false } } },
      ]) {
        const strictClient = new ComfyClient({
          getBaseUrl: () => 'http://127.0.0.1:8188',
          fetchImpl: (async () =>
            new Response(JSON.stringify(unconfirmedHistPayload), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch,
        });
        await expect(strictClient.getHistory('p1')).rejects.toThrow();
      }

      for (const paddedQueuePayload of [
        { queue_running: [[0, ' p1 ']], queue_pending: [] },
        { queue_running: [[0, 'p1\n']], queue_pending: [] },
        { queue_running: [], queue_pending: [[0, '\tp1']] },
        { queue_running: [[0, 'p1\x00']], queue_pending: [] },
      ]) {
        const strictQClient = new ComfyClient({
          getBaseUrl: () => 'http://127.0.0.1:8188',
          fetchImpl: (async () =>
            new Response(JSON.stringify(paddedQueuePayload), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch,
        });
        await expect(strictQClient.getQueue()).rejects.toThrow();
      }

      // 11a: Pre-enqueue empty `/queue` + HTTP 200 `/history/{promptA}` returning `{ [promptA]: {} }`
      //      MUST NOT settle Job A or allow Job B to submit (both reconcile & Watchdog barrier paths)!
      let historyPhase: 'empty_entry_object' | 'confirmed_success' = 'empty_entry_object';
      let queuePhase: 'padded_id' | 'empty_valid' = 'empty_valid';
      let foreignHistory: Record<string, unknown> | undefined;
      let foreignPolls = 0;
      let repeatedForeignHistory = createDeferred<void>();
      let histPolls = 0;
      const threeEmptyEntryPolls = createDeferred<void>();
      let paddedPolls = 0;
      const threePaddedQueuePolls = createDeferred<void>();
      const race11Submitted: string[] = [];
      const race11SecondSubmitted = createDeferred<string>();
      const race11SubmitEntered = createDeferred<string>();
      let firstRace11Submit = true;

      const race11Http = new ComfyClient({
        getBaseUrl: () => 'http://127.0.0.1:8188',
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/queue')) {
            if (queuePhase === 'padded_id' && race11Submitted[0]) {
              paddedPolls += 1;
              if (paddedPolls >= 3) threePaddedQueuePolls.resolve();
              return new Response(
                JSON.stringify({
                  queue_running: [[0, ` ${race11Submitted[0]} `]],
                  queue_pending: [],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            }
            return new Response(JSON.stringify({ queue_running: [], queue_pending: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url.includes('/history/')) {
            const pid = decodeURIComponent(url.slice(url.lastIndexOf('/history/') + '/history/'.length));
            if (foreignHistory) {
              if (++foreignPolls === 2) repeatedForeignHistory.resolve();
              return Response.json(foreignHistory);
            }
            if (historyPhase === 'empty_entry_object') {
              histPolls += 1;
              if (histPolls >= 3) threeEmptyEntryPolls.resolve();
              return new Response(JSON.stringify({ [pid]: {} }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(
              JSON.stringify({
                [pid]: {
                  status: { status_str: 'success', completed: true },
                  outputs: { '9': { images: [{ filename: 'r11_done.png', subfolder: '', type: 'output' }] } },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }) as typeof fetch,
      });

      const r11Settings = createHostSettingsReader({
        simulatorMode: 'disabled',
        autoPurgeIdleMs: 60_000,
      });
      const r11Pm = new ProcessManager({
        settings: r11Settings,
        probeReady: async () => true,
      });
      const r11Wd = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 600_000,
        forceKillAndRestart: () => r11Pm.forceKillAndRestart(),
      });
      let r11WsHandler = null as ((ev: ComfyWsMessageEvent) => void) | null;
      const r11Client = {
        async probeReady() {
          return true;
        },
        async connectWs(params: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
          r11WsHandler = params.onEvent;
          return { clientId: params.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} };
        },
        async submitPrompt(params: { promptId?: string }) {
          const pid = params.promptId ?? `r11-${race11Submitted.length + 1}`;
          race11Submitted.push(pid);
          if (firstRace11Submit) {
            firstRace11Submit = false;
            race11SubmitEntered.resolve(pid);
            throw new Error('POST /prompt timeout prior to enqueue');
          }
          race11SecondSubmitted.resolve(pid);
          setTimeout(() => r11WsHandler?.({ kind: 'execution_success', promptId: pid }), 5);
          return { promptId: pid, number: 2, nodeErrors: {} };
        },
        getQueue: () => race11Http.getQueue(),
        getHistory: (pid: string) => race11Http.getHistory(pid),
        async freeMemory() {},
      } as unknown as ComfyClient;

      const r11Sched = new QueueScheduler({
        settings: r11Settings,
        comfyClient: r11Client,
        processManager: r11Pm,
        watchdog: r11Wd,
        cancelConfirmTimeoutMs: 1_500,
        cancelPollIntervalMs: 15,
      });
      cleanups.push(async () => {
        r11Wd.dispose();
        await r11Sched.dispose();
      });

      const jA = r11Sched.submitWorkspace({ workspace: ws, seedOverride: 971, userApproved: true });
      const jB = r11Sched.submitWorkspace({ workspace: ws, seedOverride: 972, userApproved: true });
      const jAId = jA.accepted ? jA.job.jobId : '';
      const jBId = jB.accepted ? jB.job.jobId : '';

      const pA = await race11SubmitEntered.promise;
      await threeEmptyEntryPolls.promise;
      // Despite >=3 HTTP 200 `{ [pA]: {} }` history responses after pre-enqueue empty `/queue`,
      // Job A MUST NOT settle and Job B MUST remain queued!
      expect(race11Submitted).toEqual([pA]);
      expect(r11Sched.getJob(jBId)?.status).toBe('queued');

      // 11b: Transition Job A to `accepted` via WS frame, then serve whitespace-padded `[[0, " <pA> "]]` in `/queue`!
      queuePhase = 'padded_id';
      r11WsHandler?.({ kind: 'execution_start', promptId: pA });
      await threePaddedQueuePolls.promise;
      expect(race11Submitted).toEqual([pA]);
      expect(r11Sched.getJob(jBId)?.status).toBe('queued');

      // Once `/queue` is valid empty AND `/history/{pA}` contains a confirmed terminal `success` entry, A settles & B runs:
      queuePhase = 'empty_valid';
      for (const payload of [{ error: 'busy' }, { otherId: {} }]) {
        foreignHistory = payload;
        foreignPolls = 0;
        repeatedForeignHistory = createDeferred<void>();
        await repeatedForeignHistory.promise;
        expect(race11Submitted).toEqual([pA]);
        expect(r11Sched.getJob(jBId)?.status).toBe('queued');
        expect(['failed', 'succeeded', 'cancelled']).not.toContain(r11Sched.getJob(jAId)?.status);
      }
      foreignHistory = undefined;
      historyPhase = 'confirmed_success';
      await waitUntil(() => r11Sched.getJob(jAId)?.status === 'succeeded');
      expect(await race11SecondSubmitted.promise).toBeTruthy();
      expect(race11Submitted).toHaveLength(2);
    }
  });

  it('R1-11: verifies managed PID exit on Windows kill failures/timeouts and refuses to fake-restart unmanaged external ComfyUI instances', async () => {
    // 1. defaultForceKillProcessTree rejects on Access Denied (PID still alive) and on timeout
    if (process.platform === 'win32') {
      await expect(
        defaultForceKillProcessTree(99999, {
          isPidAlive: () => true,
          execFileImpl: ((_cmd: string, _args: readonly string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
            cb(Object.assign(new Error('Access is denied'), { code: 1 }), '', 'ERROR: Access is denied.');
          }) as unknown as typeof import('node:child_process').execFile,
        }),
      ).rejects.toThrow(/失败且目标进程仍存活/);

      await expect(
        defaultForceKillProcessTree(99999, {
          isPidAlive: () => true,
          timeoutMs: 200,
          execFileImpl: ((_cmd: string, _args: readonly string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
            cb(Object.assign(new Error('Command timed out'), { killed: true, code: 'ETIMEDOUT' }), '', '');
          }) as unknown as typeof import('node:child_process').execFile,
        }),
      ).rejects.toThrow(/超时/);
    }

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-11-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));
    const r11Layout = await createMockTrustedComfyLayout(tmpRoot, {
      codeDir: path.join(tmpRoot, 'install'),
      sharedDir: path.join(tmpRoot, 'shared'),
    });
    const baseSettings = createHostSettingsReader({
      comfyBaseUrl: 'http://127.0.0.1:18188',
      comfyInstallDir: r11Layout.comfyCodeDir,
      comfySharedDir: r11Layout.sharedDir,
      pythonExecPath: r11Layout.pythonExecPath,
      simulatorMode: 'disabled',
    });

    // 2. ProcessManager: killer rejects (Access Denied) -> NO replacement spawned, AND subsequent ensureReady() after error MUST ALSO refuse to spawn!
    {
      let spawnCount = 0;
      let ready = false;
      let firstChild: FakeChildProcess | null = null;
      let pidStillAlive = true;
      const pmDeny = new ProcessManager({
        settings: baseSettings,
        probeReady: async () => ready,
        runtimeTempDir: path.join(tmpRoot, 'rt-deny'),
        trustContext: r11Layout.trustContext,
        pollIntervalMs: 10,
        spawner: () => {
          spawnCount += 1;
          ready = true;
          const child = new FakeChildProcess(5200 + spawnCount);
          if (!firstChild) firstChild = child;
          return child;
        },
        processTreeKiller: async () => {
          throw new Error('Access denied');
        },
        isPidAlive: () => pidStillAlive,
      });
      await pmDeny.ensureReady();
      expect(spawnCount).toBe(1);
      await expect(pmDeny.forceKillAndRestart()).rejects.toThrow(/Access denied/);
      expect(spawnCount).toBe(1);
      expect(pmDeny.state).toBe('error');

      // R1-11: Next `ensureReady()` after error state MUST NOT bypass live-PID guard to spawn a 2nd process!
      await expect(pmDeny.ensureReady()).rejects.toThrow(/尚未确认退出/);
      expect(spawnCount).toBe(1);
      expect(pmDeny.state).toBe('error');

      // Once old process genuinely exits & PID is dead, ensureReady() can cleanly start a replacement!
      pidStillAlive = false;
      firstChild!.emit('exit', 1, null);
      ready = false;
      await pmDeny.ensureReady();
      expect(spawnCount).toBe(2);
      expect(pmDeny.state).toBe('ready_idle');
    }

    // 3. ProcessManager: killer resolves, but old PID refuses to exit within killVerifyTimeoutMs -> rejects & subsequent ensureReady() ALSO blocks!
    {
      let spawnCount = 0;
      let ready = false;
      const pmHang = new ProcessManager({
        settings: baseSettings,
        probeReady: async () => ready,
        runtimeTempDir: path.join(tmpRoot, 'rt-hang'),
        trustContext: r11Layout.trustContext,
        pollIntervalMs: 10,
        killVerifyTimeoutMs: 80,
        spawner: () => {
          spawnCount += 1;
          ready = true;
          return new FakeChildProcess(5300 + spawnCount);
        },
        processTreeKiller: async () => {
          // Resolves without terminating child!
        },
        isPidAlive: () => true,
      });
      await pmHang.ensureReady();
      expect(spawnCount).toBe(1);
      await expect(pmHang.forceKillAndRestart()).rejects.toThrow(/未确认退出/);
      expect(spawnCount).toBe(1);
      expect(pmHang.state).toBe('error');
      await expect(pmHang.ensureReady()).rejects.toThrow(/尚未确认退出/);
      expect(spawnCount).toBe(1);
    }

    // 4. ProcessManager attached to an already-online external unmanaged instance -> explicit error, zero fake restart!
    {
      let spawnCount = 0;
      const pmExternal = new ProcessManager({
        settings: baseSettings,
        probeReady: async () => true, // External ComfyUI already online before ensureReady()!
        runtimeTempDir: path.join(tmpRoot, 'rt-ext'),
        trustContext: r11Layout.trustContext,
        spawner: () => {
          spawnCount += 1;
          return new FakeChildProcess(5400);
        },
      });
      await pmExternal.ensureReady();
      expect(pmExternal.isExternalUnmanagedInstance).toBe(true);
      expect(spawnCount).toBe(0);
      await expect(pmExternal.forceKillAndRestart()).rejects.toThrow(/外部非托管/);
      expect(spawnCount).toBe(0);
      expect(pmExternal.state).toBe('error');
    }

    // 5. R1-11 P0: Concurrent `ensureReady()` calls when external instance goes offline MUST serialize
    //    behind a single transition mutex and spawn ONLY ONE managed ComfyUI process!
    {
      let spawnCount = 0;
      let externalOnline = true;
      let managedOnline = false;
      const probeGate = createDeferred<void>();
      let gatedProbesEntered = 0;
      const bothProbesEntered = createDeferred<void>();

      const pmRace = new ProcessManager({
        settings: baseSettings,
        probeReady: async () => {
          if (externalOnline) return true;
          if (managedOnline) return true;
          gatedProbesEntered += 1;
          if (gatedProbesEntered >= 1) {
            bothProbesEntered.resolve();
          }
          await probeGate.promise;
          return managedOnline;
        },
        runtimeTempDir: path.join(tmpRoot, 'rt-concurrent-ready'),
        trustContext: r11Layout.trustContext,
        pollIntervalMs: 10,
        spawner: () => {
          spawnCount += 1;
          managedOnline = true;
          return new FakeChildProcess(5500 + spawnCount);
        },
      });

      // Initially attach to external instance (`ready_idle`, `managedChild === null`)
      await pmRace.ensureReady();
      expect(pmRace.isExternalUnmanagedInstance).toBe(true);
      expect(spawnCount).toBe(0);

      // External instance disappears; two callers invoke `ensureReady()` concurrently!
      externalOnline = false;
      const p1 = pmRace.ensureReady();
      const p2 = pmRace.ensureReady();
      await bothProbesEntered.promise;
      probeGate.resolve();

      await Promise.all([p1, p2]);
      expect(spawnCount).toBe(1);
      expect(pmRace.isExternalUnmanagedInstance).toBe(false);
      expect(pmRace.state).toBe('ready_idle');
    }
  });

  it('R1-12: binds customWorkerUrl to approval ticket version and synchronously locks & freezes session before first await', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-12-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const trainerSim = new TrainerCloudSimulator({ stepDelayMs: 15, totalSimTicks: 2 });
    const simInfo = await trainerSim.start();
    cleanups.push(() => trainerSim.stop());

    let remoteCallCount = 0;
    const countingWorker = await startTempServer((_req, res) => {
      remoteCallCount += 1;
      res.statusCode = 500;
      res.end();
    });

    const sharedDirGate = createDeferred<string>();
    let gateEnabled = false;

    const hub = new TrainerHub({
      settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: 'key' },
      resolveSharedDir: async () => {
        if (gateEnabled) return await sharedDirGate.promise;
        return tmpRoot;
      },
      cloudWorkerBaseUrl: simInfo.baseUrl,
      allowedOutboundOrigins: [countingWorker.baseUrl],
      pollIntervalMs: 20,
    });
    cleanups.push(() => hub.dispose());

    const png = encodeDeterministicPng({ width: 32, height: 32, step: 4, totalSteps: 4, seed: 5, arch: 'krea2' });
    const draft = hub.createOrUpdateSession({
      baseArch: 'krea2',
      triggerWord: 'lock_test',
      cloudProviderId: 'custom_worker',
      customWorkerUrl: simInfo.baseUrl,
    });
    await hub.importDatasetImages({
      sessionId: draft.sessionId,
      mode: 'local_drop',
      files: [{ filename: 'img1.png', base64: png.toString('base64') }],
    });
    const confirmed1 = await hub.confirmDatasetGrid(draft.sessionId);
    expect(confirmed1.ticket.customWorkerUrl).toBe(simInfo.baseUrl);

    // 1. Mutating ONLY customWorkerUrl MUST rotate ticketId & confirmationToken and reject old ticket with zero remote side effect!
    const mutated = hub.createOrUpdateSession({
      sessionId: draft.sessionId,
      customWorkerUrl: countingWorker.baseUrl,
    });
    expect(mutated.ticket.ticketId).not.toBe(confirmed1.ticket.ticketId);
    expect(mutated.ticket.confirmationToken).not.toBe(confirmed1.ticket.confirmationToken);
    expect(mutated.ticket.customWorkerUrl).toBe(countingWorker.baseUrl);

    await expect(
      hub.approveAndStartTraining({
        sessionId: draft.sessionId,
        ticketId: confirmed1.ticket.ticketId,
        confirmationToken: confirmed1.ticket.confirmationToken!,
        userApproved: true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIRMATION_TOKEN', status: 403 } satisfies Partial<TrainerHubError>);
    expect(remoteCallCount).toBe(0);

    // Switch back to simulator URL and freeze on first await inside approveAndStartTraining!
    const readyToApprove = hub.createOrUpdateSession({
      sessionId: draft.sessionId,
      customWorkerUrl: simInfo.baseUrl,
    });
    gateEnabled = true;

    const approvalPromise = hub.approveAndStartTraining({
      sessionId: draft.sessionId,
      ticketId: readyToApprove.ticket.ticketId,
      confirmationToken: readyToApprove.ticket.confirmationToken!,
      userApproved: true,
    });

    // Session MUST ALREADY be locked in `uploading_dataset` synchronously before first await completes!
    expect(hub.getSession(draft.sessionId)?.status).toBe('uploading_dataset');
    expect(() =>
      hub.createOrUpdateSession({ sessionId: draft.sessionId, steps: 9999, customWorkerUrl: countingWorker.baseUrl }),
    ).toThrowError(TrainerHubError);
    await expect(
      hub.curateDataset({
        sessionId: draft.sessionId,
        action: 'toggle_include',
        imageId: readyToApprove.images[0]!.imageId,
        included: false,
      }),
    ).rejects.toMatchObject({ code: 'TRAINING_ALREADY_RUNNING', status: 409 } satisfies Partial<TrainerHubError>);

    sharedDirGate.resolve(tmpRoot);
    await approvalPromise;
    const settled = await hub.waitForSessionSettlement(draft.sessionId, 5_000);
    expect(settled.status).toBe('completed');
    expect(remoteCallCount).toBe(0);

    // 2. R1-12 Lock-generation guard: an async `importDatasetImages` started BEFORE approval
    //    MUST NOT overwrite `session.images` or revert `session.status` back to `draft_curation`!
    const collectEntered = createDeferred<void>();
    const releaseCollect = createDeferred<void>();
    const slowCollectWorker = await startTempServer(async (req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/collect') {
        collectEntered.resolve();
        await releaseCollect.promise;
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            items: [{ filename: 'late_import.png', width: 32, height: 32, caption: 'late', pngBase64: png.toString('base64') }],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const raceHub = new TrainerHub({
      settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
      cloudWorkerBaseUrl: simInfo.baseUrl,
      allowedOutboundOrigins: [slowCollectWorker.baseUrl],
      pollIntervalMs: 25,
    });
    cleanups.push(() => raceHub.dispose());

    const raceSess = raceHub.createOrUpdateSession({
      baseArch: 'krea2',
      triggerWord: 'import_race',
      cloudProviderId: 'custom_worker',
      customWorkerUrl: slowCollectWorker.baseUrl,
    });
    await raceHub.importDatasetImages({
      sessionId: raceSess.sessionId,
      mode: 'local_drop',
      files: [{ filename: 'base.png', base64: png.toString('base64') }],
    });
    const confirmedRace = await raceHub.confirmDatasetGrid(raceSess.sessionId);

    // Start async `importDatasetImages` BEFORE approval (blocks inside slowCollectWorker)
    const staleImportPromise = raceHub.importDatasetImages({
      sessionId: raceSess.sessionId,
      mode: 'ai_web_ref',
      count: 1,
    });
    await collectEntered.promise;

    // Now switch customWorkerUrl back? No — approve with the ALREADY confirmed ticket on slowCollectWorker?
    // Even cleaner: lock session synchronously via approveAndStartTraining right while import is awaiting!
    const startRacePromise = raceHub.approveAndStartTraining({
      sessionId: raceSess.sessionId,
      ticketId: confirmedRace.ticket.ticketId,
      confirmationToken: confirmedRace.ticket.confirmationToken!,
      userApproved: true,
    });
    expect(raceHub.getSession(raceSess.sessionId)?.status).toBe('uploading_dataset');

    // Now release the stale async import -> MUST reject with 409 TRAINING_ALREADY_RUNNING and leave images=1!
    releaseCollect.resolve();
    await expect(staleImportPromise).rejects.toMatchObject({
      code: 'TRAINING_ALREADY_RUNNING',
      status: 409,
    } satisfies Partial<TrainerHubError>);
    await startRacePromise.catch(() => {}); // slowCollectWorker returns 404 on /init, which is expected here
    expect(raceHub.getSession(raceSess.sessionId)?.images).toHaveLength(1);
    expect(raceHub.getSession(raceSess.sessionId)?.status).not.toBe('draft_curation');

    // R1-12 P1: Batch import with duplicate/omitted filenames (`ai_web_ref.png`) NEVER overwrites earlier files on disk,
    // and overflow beyond `MAX_SESSION_DATASET_IMAGES` (80) cleans up excess staged files without race leaks!
    const png1 = encodeDeterministicPng({ width: 32, height: 32, step: 1, totalSteps: 4, seed: 11, arch: 'krea2' });
    const png2 = encodeDeterministicPng({ width: 32, height: 32, step: 2, totalSteps: 4, seed: 22, arch: 'krea2' });
    const png3 = encodeDeterministicPng({ width: 32, height: 32, step: 3, totalSteps: 4, seed: 33, arch: 'krea2' });
    const dupCollectWorker = await startTempServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/collect') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        // Deliberately omit `filename` on all 3 items so all default to `'ai_web_ref.png'`!
        res.end(
          JSON.stringify({
            items: [
              { pngBase64: png1.toString('base64'), caption: 'ref one' },
              { pngBase64: png2.toString('base64'), caption: 'ref two' },
              { pngBase64: png3.toString('base64'), caption: 'ref three' },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const dupHub = new TrainerHub({
      settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
      cloudWorkerBaseUrl: dupCollectWorker.baseUrl,
    });
    cleanups.push(() => dupHub.dispose());
    const dupSess = dupHub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'dup_batch' });
    const afterDupImport = await dupHub.importDatasetImages({
      sessionId: dupSess.sessionId,
      mode: 'ai_web_ref',
      count: 3,
    });
    expect(afterDupImport.session.images.map((i) => i.filename)).toEqual([
      '01_ai_web_ref.png',
      '02_ai_web_ref.png',
      '03_ai_web_ref.png',
    ]);
    const dupStagingDir = path.join(tmpRoot, 'datasets', dupSess.sessionId);
    expect((await readFile(path.join(dupStagingDir, '01_ai_web_ref.png'))).equals(png1)).toBe(true);
    expect((await readFile(path.join(dupStagingDir, '02_ai_web_ref.png'))).equals(png2)).toBe(true);
    expect((await readFile(path.join(dupStagingDir, '03_ai_web_ref.png'))).equals(png3)).toBe(true);

    // Pre-fill 75 more (`3 + 75 = 78`), then fire TWO concurrent imports of 2 images each (`78 + 2 + 2 = 82` ->
    // synchronously capped at 80 before async overflow cleanup, leaving exact 80 `.png` files on disk!)
    const fill75 = Array.from({ length: 75 }, (_, idx) => ({
      filename: 'same_name.png',
      base64: png1.toString('base64'),
      caption: `bulk ${idx}`,
    }));
    await dupHub.importDatasetImages({
      sessionId: dupSess.sessionId,
      mode: 'local_drop',
      files: fill75,
    });
    const twoPair = [
      { filename: 'race_cap.png', base64: png2.toString('base64'), caption: 'pair a' },
      { filename: 'race_cap.png', base64: png3.toString('base64'), caption: 'pair b' },
    ];
    await Promise.all([
      dupHub.importDatasetImages({ sessionId: dupSess.sessionId, mode: 'local_drop', files: twoPair }),
      dupHub.importDatasetImages({ sessionId: dupSess.sessionId, mode: 'local_drop', files: twoPair }),
    ]);
    expect(dupHub.getSession(dupSess.sessionId)?.images).toHaveLength(80);
    const stagedFilesAfterCap = await readdir(dupStagingDir);
    expect(stagedFilesAfterCap.filter((f) => f.endsWith('.png'))).toHaveLength(80);
    expect(stagedFilesAfterCap.filter((f) => f.endsWith('.txt'))).toHaveLength(80);

    // R1-12 P1 (R1-V4): Concurrent `batch_sync_trigger` + `remove_image` MUST NEVER resurrect deleted images
    // in `session.images` or leave orphaned `.txt` sidecar files on disk!
    const syncDelHub = new TrainerHub({
      settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
    });
    cleanups.push(() => syncDelHub.dispose());
    const syncDelSess = syncDelHub.createOrUpdateSession({
      baseArch: 'illustrious',
      triggerWord: 'hana_sync_tag',
    });
    const imported4 = await syncDelHub.importDatasetImages({
      sessionId: syncDelSess.sessionId,
      mode: 'local_drop',
      files: [
        { filename: 'f1.png', base64: png1.toString('base64'), caption: '1girl, solo' },
        { filename: 'f2.png', base64: png2.toString('base64'), caption: '1girl, smile' },
        { filename: 'f3.png', base64: png3.toString('base64'), caption: '1girl, outdoor' },
        { filename: 'f4.png', base64: png1.toString('base64'), caption: '1girl, sunset' },
      ],
    });
    const [img1, img2, img3, img4] = imported4.session.images;
    expect(img1 && img2 && img3 && img4).toBeTruthy();

    // Update triggerWord so `batch_sync_trigger` rewrites captions while `remove_image` concurrently deletes img1 & img3!
    syncDelHub.createOrUpdateSession({
      sessionId: syncDelSess.sessionId,
      triggerWord: 'hana_v2_tag',
    });
    await Promise.all([
      syncDelHub.curateDataset({
        sessionId: syncDelSess.sessionId,
        action: 'batch_sync_trigger',
      }),
      syncDelHub.curateDataset({
        sessionId: syncDelSess.sessionId,
        action: 'remove_image',
        imageId: img1!.imageId,
      }),
      syncDelHub.curateDataset({
        sessionId: syncDelSess.sessionId,
        action: 'remove_image',
        imageId: img3!.imageId,
      }),
    ]);

    const afterSyncDel = syncDelHub.getSession(syncDelSess.sessionId)!;
    expect(afterSyncDel.images.map((i) => i.imageId)).toEqual([img2!.imageId, img4!.imageId]);
    expect(afterSyncDel.images.every((i) => i.caption.includes('hana_v2_tag') && i.captionVerified)).toBe(true);

    const syncDelDir = path.join(tmpRoot, 'datasets', syncDelSess.sessionId);
    const remainingDiskFiles = (await readdir(syncDelDir)).sort();
    const expectedStem2 = path.basename(img2!.filename, path.extname(img2!.filename));
    const expectedStem4 = path.basename(img4!.filename, path.extname(img4!.filename));
    expect(remainingDiskFiles).toEqual(
      [img2!.filename, `${expectedStem2}.txt`, img4!.filename, `${expectedStem4}.txt`].sort(),
    );

    // R1-12 P1 (R1-V5): Sidecar `.txt` write failure MUST reject and keep `captionVerified = false`;
    // partial/failed `remove_image` deletion MUST reject and retain a retryable `pendingDelete` record!
    {
      let failCaptionPathSuffix = '';
      let failDeleteSuffix = '';
      const ioHub = new TrainerHub({
        settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
        datasetFsOps: {
          writeCaption: async (captionPath, content) => {
            if (failCaptionPathSuffix && captionPath.endsWith(failCaptionPathSuffix)) {
              throw Object.assign(new Error('EBUSY: sidecar file locked'), { code: 'EBUSY' });
            }
            await writeFile(captionPath, content, 'utf8');
          },
          removeFile: async (filePath) => {
            if (failDeleteSuffix && filePath.endsWith(failDeleteSuffix)) {
              throw Object.assign(new Error('EBUSY: sidecar locked during delete'), { code: 'EBUSY' });
            }
            await rm(filePath, { force: true });
          },
        },
      });
      cleanups.push(() => ioHub.dispose());

      const ioSess = ioHub.createOrUpdateSession({
        baseArch: 'illustrious',
        triggerWord: 'io_guard_tag',
      });
      const ioImported = await ioHub.importDatasetImages({
        sessionId: ioSess.sessionId,
        mode: 'local_drop',
        files: [
          { filename: 'io1.png', base64: png1.toString('base64'), caption: '1girl, alpha' },
          { filename: 'io2.png', base64: png2.toString('base64'), caption: '1girl, beta' },
        ],
      });
      const [ioImg1, ioImg2] = ioImported.session.images;
      expect(ioImg1 && ioImg2).toBeTruthy();
      const ioStem2 = `${path.basename(ioImg2!.filename, path.extname(ioImg2!.filename))}.txt`;

      // 1) `update_caption` write failure -> rejects with `DATASET_IO_FAILED` and keeps `captionVerified = false`
      failCaptionPathSuffix = ioStem2;
      await expect(
        ioHub.curateDataset({
          sessionId: ioSess.sessionId,
          action: 'update_caption',
          imageId: ioImg2!.imageId,
          caption: 'io_guard_tag, 1girl, updated',
          captionVerified: true,
        }),
      ).rejects.toMatchObject({ code: 'DATASET_IO_FAILED' });
      expect(
        ioHub.getSession(ioSess.sessionId)?.images.find((i) => i.imageId === ioImg2!.imageId)?.captionVerified,
      ).toBe(false);

      // 2) `batch_sync_trigger` write failure on `ioImg2` -> rejects, `ioImg1` verified, `ioImg2` stays `captionVerified = false`!
      ioHub.createOrUpdateSession({ sessionId: ioSess.sessionId, triggerWord: 'io_v2_tag' });
      await expect(
        ioHub.curateDataset({
          sessionId: ioSess.sessionId,
          action: 'batch_sync_trigger',
        }),
      ).rejects.toMatchObject({ code: 'DATASET_IO_FAILED' });
      const afterFailedSync = ioHub.getSession(ioSess.sessionId)!;
      expect(afterFailedSync.images.find((i) => i.imageId === ioImg1!.imageId)?.captionVerified).toBe(true);
      expect(afterFailedSync.images.find((i) => i.imageId === ioImg2!.imageId)?.captionVerified).toBe(false);
      failCaptionPathSuffix = '';

      // 3) Partial `remove_image` failure (`.png` deleted, `.txt` locked) -> rejects, keeps `ioImg2` in `session.images`
      //    with `included = false`, blocks `confirmDatasetGrid`, and allows clean retry by `imageId`!
      failDeleteSuffix = ioStem2;
      await expect(
        ioHub.curateDataset({
          sessionId: ioSess.sessionId,
          action: 'remove_image',
          imageId: ioImg2!.imageId,
        }),
      ).rejects.toMatchObject({ code: 'DATASET_IO_FAILED' });

      const afterPartialDel = ioHub.getSession(ioSess.sessionId)!;
      const retainedImg2 = afterPartialDel.images.find((i) => i.imageId === ioImg2!.imageId);
      expect(retainedImg2).toBeDefined();
      expect(retainedImg2?.included).toBe(false);
      expect(retainedImg2?.captionVerified).toBe(false);

      // Grid confirmation MUST block while partial-delete cleanup is pending:
      await expect(ioHub.confirmDatasetGrid(ioSess.sessionId)).rejects.toMatchObject({
        code: 'DATASET_IO_FAILED',
      });

      // Clear lock and retry `remove_image(ioImg2.imageId)` -> succeeds and cleans remaining `.txt`!
      failDeleteSuffix = '';
      const afterRetryDel = await ioHub.curateDataset({
        sessionId: ioSess.sessionId,
        action: 'remove_image',
        imageId: ioImg2!.imageId,
      });
      expect(afterRetryDel.images.map((i) => i.imageId)).toEqual([ioImg1!.imageId]);
      const ioDiskAfterRetry = await readdir(path.join(tmpRoot, 'datasets', ioSess.sessionId));
      expect(ioDiskAfterRetry.some((f) => f.includes(path.basename(ioImg2!.filename, '.png')))).toBe(false);
    }

    // R1-12 P1#3 & P1#4 (R1-V6):
    // (4) `remove_image` MUST revoke approval ticket & mark `pendingDelete` BEFORE the first unlink `await`
    //     so concurrent `approveAndStartTraining` can NEVER freeze a half-deleted image or skip `pendingDelete`!
    // (5) `confirmDatasetGrid` MUST re-verify dataset mutation counter & `pendingDelete` AFTER `await queryHardwareTelemetry()`!
    {
      const delEntered = createDeferred<void>();
      const releaseDel = createDeferred<void>();
      let blockDeleteOnce = false;
      let failTxtDelete = false;
      let blockTelemetry = false;
      const telemetryEntered = createDeferred<void>();
      const releaseTelemetry = createDeferred<void>();

      let captionGate: { entered: Deferred<string>; release: Deferred<void> } | undefined;
      const raceIoHub = new TrainerHub({
        settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
        cloudWorkerBaseUrl: simInfo.baseUrl,
        isBackendWarm: () => blockTelemetry,
        comfyClient: {
          getSystemStats: async () => {
            telemetryEntered.resolve();
            await releaseTelemetry.promise;
            return {
              system: { os: 'win32', ram_total: 32e9, ram_free: 16e9, comfyui_version: '0.42.1', python_version: '3.13', pytorch_version: '2.12', embedded_python: true, argv: [] },
              devices: [{ name: 'RX 9070 XT', type: 'cuda', index: 0, vram_total: 17_093_969_838, vram_free: 15e9, torch_vram_total: 0, torch_vram_free: 0 }],
            };
          },
        } as unknown as ComfyClient,
        datasetFsOps: {
          writeCaption: async (file, content) => {
            if (captionGate) {
              captionGate.entered.resolve(file);
              await captionGate.release.promise;
            }
            await writeFile(file, content, 'utf8');
          },
          removeFile: async (filePath) => {
            if (blockDeleteOnce && filePath.endsWith('.txt')) {
              blockDeleteOnce = false;
              delEntered.resolve();
              await releaseDel.promise;
            }
            if (failTxtDelete && filePath.endsWith('.txt')) {
              throw Object.assign(new Error('EBUSY: sidecar locked mid-delete'), { code: 'EBUSY' });
            }
            await rm(filePath, { force: true });
          },
        },
      });
      cleanups.push(() => raceIoHub.dispose());

      const rSess = raceIoHub.createOrUpdateSession({
        baseArch: 'krea2',
        triggerWord: 'del_approve_race',
      });
      const rImp = await raceIoHub.importDatasetImages({
        sessionId: rSess.sessionId,
        mode: 'local_drop',
        files: [
          { filename: 'keep.png', base64: png1.toString('base64'), caption: 'keep' },
          { filename: 'victim.png', base64: png2.toString('base64'), caption: 'victim' },
        ],
      });
      const [keepImg, victimImg] = rImp.session.images;
      expect(keepImg && victimImg).toBeTruthy();

      const preDelConfirmed = await raceIoHub.confirmDatasetGrid(rSess.sessionId);
      expect(preDelConfirmed.ticket.confirmationToken).toBeTruthy();

      // Start `remove_image(victimImg)` and pause mid-I/O (after `.png` unlinks, while `.txt` is awaiting `releaseDel`!)
      blockDeleteOnce = true;
      failTxtDelete = true;
      const inFlightDelete = raceIoHub.curateDataset({
        sessionId: rSess.sessionId,
        action: 'remove_image',
        imageId: victimImg!.imageId,
      });
      await delEntered.promise;

      // Attempt `approveAndStartTraining` with the pre-existing ticket WHILE `remove_image` is mid-unlink -> MUST reject!
      await expect(
        raceIoHub.approveAndStartTraining({
          sessionId: rSess.sessionId,
          ticketId: preDelConfirmed.ticket.ticketId,
          confirmationToken: preDelConfirmed.ticket.confirmationToken!,
          userApproved: true,
        }),
      ).rejects.toMatchObject({ code: 'DATASET_IO_FAILED', status: 409 });

      // Release blocked `.txt` unlink (which throws EBUSY) -> half-deleted record MUST remain retryable!
      releaseDel.resolve();
      await expect(inFlightDelete).rejects.toMatchObject({ code: 'DATASET_IO_FAILED', status: 500 });
      const snapAfterHalfDel = raceIoHub.getSession(rSess.sessionId)!;
      expect(snapAfterHalfDel.gridConfirmed).toBe(false);
      expect(snapAfterHalfDel.images.find((i) => i.imageId === victimImg!.imageId)?.included).toBe(false);

      // Clear EBUSY and complete retry delete of `victimImg`:
      failTxtDelete = false;
      await raceIoHub.curateDataset({
        sessionId: rSess.sessionId,
        action: 'remove_image',
        imageId: victimImg!.imageId,
      });
      expect(raceIoHub.getSession(rSess.sessionId)?.images.map((i) => i.imageId)).toEqual([keepImg!.imageId]);

      for (const action of ['update_caption', 'batch_sync_trigger'] as const) {
        const ticket = (await raceIoHub.confirmDatasetGrid(rSess.sessionId)).ticket;
        captionGate = { entered: createDeferred<string>(), release: createDeferred<void>() };
        const editing = raceIoHub.curateDataset({
          sessionId: rSess.sessionId, action, imageId: keepImg!.imageId, caption: 'updated caption',
        });
        const file = await captionGate.entered.promise;
        try {
          await expect(raceIoHub.confirmDatasetGrid(rSess.sessionId))
            .rejects.toMatchObject({ code: 'DATASET_IO_FAILED', status: 409 });
          await expect(raceIoHub.approveAndStartTraining({
            sessionId: rSess.sessionId, ticketId: ticket.ticketId,
            confirmationToken: ticket.confirmationToken!, userApproved: true,
          })).rejects.toMatchObject({ code: 'DATASET_IO_FAILED', status: 409 });
        } finally {
          captionGate.release.resolve();
          captionGate = undefined;
        }
        const edited = await editing;
        expect(await readFile(file, 'utf8')).toBe(edited.images[0]!.caption);
      }

      // Add a second image, pause `confirmDatasetGrid` inside `queryHardwareTelemetry()`, and inject a half-failed delete mid-await!
      const rImp2 = await raceIoHub.importDatasetImages({
        sessionId: rSess.sessionId,
        mode: 'local_drop',
        files: [{ filename: 'victim2.png', base64: png3.toString('base64'), caption: 'victim2' }],
      });
      const victim2 = rImp2.session.images.find((i) => i.filename.includes('victim2'))!;
      blockTelemetry = true;
      const staleConfirmPromise = raceIoHub.confirmDatasetGrid(rSess.sessionId);
      await telemetryEntered.promise;

      failTxtDelete = true;
      await expect(
        raceIoHub.curateDataset({
          sessionId: rSess.sessionId,
          action: 'remove_image',
          imageId: victim2.imageId,
        }),
      ).rejects.toMatchObject({ code: 'DATASET_IO_FAILED' });

      // Now let `queryHardwareTelemetry()` finish -> `confirmDatasetGrid` MUST NOT re-confirm stale state!
      releaseTelemetry.resolve();
      await expect(staleConfirmPromise).rejects.toMatchObject({ code: 'DATASET_IO_FAILED', status: 409 });
      expect(raceIoHub.getSession(rSess.sessionId)?.gridConfirmed).toBe(false);
      expect(raceIoHub.getSession(rSess.sessionId)?.ticket.confirmationToken).toBeUndefined();

      // Clean up `victim2`, then verify concurrent benign `toggle_include` across telemetry await ALSO rejects `GRID_NOT_CONFIRMED`:
      failTxtDelete = false;
      await raceIoHub.curateDataset({
        sessionId: rSess.sessionId,
        action: 'remove_image',
        imageId: victim2.imageId,
      });
      const telemetryEntered2 = createDeferred<void>();
      const releaseTelemetry2 = createDeferred<void>();
      (raceIoHub as unknown as { comfyClient: { getSystemStats: () => Promise<unknown> } }).comfyClient = {
        getSystemStats: async () => {
          telemetryEntered2.resolve();
          await releaseTelemetry2.promise;
          return { system: {}, devices: [] };
        },
      };
      const staleConfirm2 = raceIoHub.confirmDatasetGrid(rSess.sessionId);
      await telemetryEntered2.promise;
      await raceIoHub.curateDataset({
        sessionId: rSess.sessionId,
        action: 'toggle_include',
        imageId: keepImg!.imageId,
        included: true,
      });
      releaseTelemetry2.resolve();
      await expect(staleConfirm2).rejects.toMatchObject({ code: 'GRID_NOT_CONFIRMED', status: 409 });
      expect(raceIoHub.getSession(rSess.sessionId)?.gridConfirmed).toBe(false);

      const oldEntered = createDeferred<void>();
      const finishOld = createDeferred<void>();
      (raceIoHub as unknown as { comfyClient: { getSystemStats: () => Promise<unknown> } }).comfyClient = {
        getSystemStats: async () => {
          oldEntered.resolve();
          await finishOld.promise;
          return { system: {}, devices: [] };
        },
      };
      const stale = raceIoHub.confirmDatasetGrid(rSess.sessionId);
      await oldEntered.promise;
      await raceIoHub.curateDataset({
        sessionId: rSess.sessionId, action: 'update_caption', imageId: keepImg!.imageId, caption: 'final',
      });
      blockTelemetry = false;
      const fresh = await raceIoHub.confirmDatasetGrid(rSess.sessionId);
      finishOld.resolve();
      await expect(stale).rejects.toMatchObject({ code: 'GRID_NOT_CONFIRMED', status: 409 });
      expect(raceIoHub.getSession(rSess.sessionId)?.ticket).toEqual(fresh.ticket);
      const started = await raceIoHub.approveAndStartTraining({
        sessionId: rSess.sessionId, ticketId: fresh.ticket.ticketId,
        confirmationToken: fresh.ticket.confirmationToken!, userApproved: true,
      });
      expect(started.remoteJobId).toBeTruthy();
    }
  });

  it('R1-13: occupies LoRA confirmation ticket synchronously before first await so concurrent downloads with the same ticket allow only one download', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-13-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const validLora = createValidSafetensorsBuffer({ tensorByteLength: 256 });
    let downloadHits = 0;
    const srcServer = await startTempServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/probe') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (u.pathname === '/search') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'race-lora',
                title: 'Race LoRA',
                baseModel: 'Krea 2 Turbo',
                filename: 'race_lora.safetensors',
                sizeBytes: validLora.buffer.length,
                downloadUrl: `${srcServer.baseUrl}/files/race_lora.safetensors`,
                sha256: validLora.sha256,
              },
            ],
          }),
        );
        return;
      }
      if (u.pathname === '/files/race_lora.safetensors') {
        downloadHits += 1;
        res.statusCode = 200;
        res.setHeader('content-type', 'application/octet-stream');
        res.setHeader('content-length', String(validLora.buffer.length));
        res.end(validLora.buffer);
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const dirGate = createDeferred<string>();
    let delayDir = false;
    let failDirOnce = false;

    const hub = new LoraHub({
      settings: { comfySharedDir: tmpRoot, proxyUrl: '', civitaiApiKey: '', hfToken: '' },
      resolveSharedDir: async () => {
        if (failDirOnce) {
          failDirOnce = false;
          throw new Error('transient shared dir error');
        }
        if (delayDir) return await dirGate.promise;
        return tmpRoot;
      },
      endpoints: {
        modelscopeProbeUrl: `${srcServer.baseUrl}/probe`,
        modelscopeSearchUrl: `${srcServer.baseUrl}/search`,
        liblibProbeUrl: `${srcServer.baseUrl}/probe`,
        liblibSearchUrl: `${srcServer.baseUrl}/search`,
      },
    });

    const searchRes = await hub.search({ query: 'Race', arch: 'krea2', domesticOnly: true });
    const cand = searchRes.candidates[0]!;

    // Unconfirmed approval gate MUST reject with 403 and cause ZERO remote download side effect!
    await expect(
      hub.downloadConfirmedCandidate({
        candidateId: cand.candidateId,
        confirmationToken: cand.confirmationToken!,
        userConfirmed: false,
      }),
    ).rejects.toMatchObject({ code: 'E_LORA_CONFIRMATION_REQUIRED', status: 403 } satisfies Partial<LoraHubError>);
    expect(downloadHits).toBe(0);

    // Preprocessing failure MUST release ticket.inFlight cleanly
    failDirOnce = true;
    await expect(
      hub.downloadConfirmedCandidate({
        candidateId: cand.candidateId,
        confirmationToken: cand.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toThrow(/transient shared dir error/);

    // Now block resolveSharedDir on Deferred and fire TWO concurrent downloads with the exact same ticket!
    delayDir = true;
    const dl1 = hub.downloadConfirmedCandidate({
      candidateId: cand.candidateId,
      confirmationToken: cand.confirmationToken!,
      userConfirmed: true,
    });
    const dl2 = hub.downloadConfirmedCandidate({
      candidateId: cand.candidateId,
      confirmationToken: cand.confirmationToken!,
      userConfirmed: true,
    });

    await expect(dl2).rejects.toMatchObject({ code: 'E_LORA_DOWNLOAD_FAILED', status: 409 } satisfies Partial<LoraHubError>);
    dirGate.resolve(tmpRoot);
    const res1 = await dl1;
    expect(res1.ok).toBe(true);
    expect(downloadHits).toBe(1);
  });

  it('R1-14: exports immutable curated bundle containing ONLY included images and uploads real pixel bytes + remote datasetId to a worker without host FS access', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-14-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const trainerSim = new TrainerCloudSimulator({ stepDelayMs: 15, totalSimTicks: 2 });
    const simInfo = await trainerSim.start();
    cleanups.push(() => trainerSim.stop());

    const hub = new TrainerHub({
      settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
      cloudWorkerBaseUrl: simInfo.baseUrl,
      pollIntervalMs: 20,
    });
    cleanups.push(() => hub.dispose());

    const imgA = encodeDeterministicPng({ width: 32, height: 32, step: 4, totalSteps: 4, seed: 11, arch: 'krea2' });
    const imgB = encodeDeterministicPng({ width: 32, height: 32, step: 4, totalSteps: 4, seed: 22, arch: 'krea2' });
    const imgC = encodeDeterministicPng({ width: 32, height: 32, step: 4, totalSteps: 4, seed: 33, arch: 'krea2' });

    const draft = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'bundle_v1' });
    const imported = await hub.importDatasetImages({
      sessionId: draft.sessionId,
      mode: 'local_drop',
      files: [
        { filename: 'keep_a.png', base64: imgA.toString('base64'), caption: 'bundle_v1, keep a' },
        { filename: 'drop_b.png', base64: imgB.toString('base64'), caption: 'bundle_v1, drop b' },
        { filename: 'keep_c.png', base64: imgC.toString('base64'), caption: 'bundle_v1, keep c' },
      ],
    });

    // Uncheck image B (excluded!)
    const excludedId = imported.session.images[1]!.imageId;
    await hub.curateDataset({
      sessionId: draft.sessionId,
      action: 'toggle_include',
      imageId: excludedId,
      included: false,
    });

    const confirmed = await hub.confirmDatasetGrid(draft.sessionId);
    expect(confirmed.includedCount).toBe(2);

    const started = await hub.approveAndStartTraining({
      sessionId: draft.sessionId,
      ticketId: confirmed.ticket.ticketId,
      confirmationToken: confirmed.ticket.confirmationToken!,
      userApproved: true,
    });
    const settled = await hub.waitForSessionSettlement(draft.sessionId, 5_000);
    expect(settled.status).toBe('completed');

    // Inspect remote worker's in-memory uploaded dataset (zero host FS access!)
    const uploaded = trainerSim.getLastUploadedDataset();
    expect(uploaded).not.toBeNull();
    expect(uploaded!.files).toHaveLength(2);
    expect(uploaded!.files.map((f) => f.filename).some((n) => n.includes('drop_b'))).toBe(false);
    expect(uploaded!.files[0]!.bytes.equals(imgA)).toBe(true);
    expect(uploaded!.files[1]!.bytes.equals(imgC)).toBe(true);

    // Submitted remote YAML MUST reference remote dataset path, NOT host local tmpRoot!
    const remoteJob = trainerSim.getJob(started.remoteJobId!);
    expect(remoteJob?.aiToolkitYaml).toContain(uploaded!.datasetPath);
    expect(remoteJob?.aiToolkitYaml).not.toContain(tmpRoot);

    // 2. R1-14 Chunked binary streaming upload: split multi-file dataset into <= 1024-byte PUT chunks
    //    (zero single-JSON Base64 blowup) and verify exact byte reassembly!
    let putChunkCount = 0;
    let maxPutChunkBytes = 0;
    const leakedPutMetaHeaders: string[] = [];
    const chunkedHub = new TrainerHub({
      settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
      cloudWorkerBaseUrl: simInfo.baseUrl,
      datasetUploadChunkBytes: 1024,
      pollIntervalMs: 20,
      fetchImpl: async (input, init) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT' && urlStr.includes('/files/')) {
          putChunkCount += 1;
          const bodyLen = init?.body instanceof Uint8Array ? init.body.byteLength : 0;
          maxPutChunkBytes = Math.max(maxPutChunkBytes, bodyLen);
          const hdrs = new Headers(init?.headers);
          for (const k of ['x-dataset-caption-base64', 'x-dataset-sha256', 'x-dataset-total-bytes']) {
            if (hdrs.has(k)) leakedPutMetaHeaders.push(k);
          }
        }
        return fetch(input, init);
      },
    });
    cleanups.push(() => chunkedHub.dispose());

    const largeImg = encodeDeterministicPng({ width: 96, height: 96, step: 8, totalSteps: 8, seed: 44, arch: 'krea2' });
    expect(largeImg.length).toBeGreaterThan(1024);
    const longCaption = `chunked_ds, ${'cinematic volumetric rim lighting and crisp micro-texture detail, '.repeat(200)}`;
    expect(Buffer.byteLength(longCaption, 'utf8')).toBeGreaterThan(12_000);
    const chunkSess = chunkedHub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'chunked_ds' });
    const importedChunkSess = await chunkedHub.importDatasetImages({
      sessionId: chunkSess.sessionId,
      mode: 'local_drop',
      files: [
        { filename: 'big_1.png', base64: largeImg.toString('base64'), caption: longCaption },
        { filename: 'big_2.png', base64: largeImg.toString('base64') },
      ],
    });
    expect(Buffer.byteLength(importedChunkSess.session.images[0]!.caption, 'utf8')).toBeGreaterThan(12_000);
    const chunkConfirmed = await chunkedHub.confirmDatasetGrid(chunkSess.sessionId);
    await chunkedHub.approveAndStartTraining({
      sessionId: chunkSess.sessionId,
      ticketId: chunkConfirmed.ticket.ticketId,
      confirmationToken: chunkConfirmed.ticket.confirmationToken!,
      userApproved: true,
    });
    const chunkSettled = await chunkedHub.waitForSessionSettlement(chunkSess.sessionId, 5_000);
    expect(chunkSettled.status).toBe('completed');
    expect(putChunkCount).toBeGreaterThanOrEqual(4); // Multiple chunks per image
    expect(maxPutChunkBytes).toBeLessThanOrEqual(1024);
    expect(leakedPutMetaHeaders).toEqual([]); // R1-14 P1: Zero metadata/caption headers on chunk PUT!
    const chunkedRemote = trainerSim.getLastUploadedDataset();
    expect(chunkedRemote?.files).toHaveLength(2);
    expect(chunkedRemote?.files[0]!.bytes.equals(largeImg)).toBe(true);
    expect(chunkedRemote?.files[0]!.caption).toBe(importedChunkSess.session.images[0]!.caption);

    // 3. R1-14 Cross-origin 307 redirect AND multi-hop 303->302 cross-origin redirect MUST BOTH be rejected!
    let foreignOriginHits = 0;
    const foreignSink = await startTempServer((_req, res) => {
      foreignOriginHits += 1;
      res.statusCode = 200;
      res.end();
    });
    let redirectMode: 'direct_307' | 'chain_303_to_cross_302' = 'direct_307';
    const redirectorWorker = await startTempServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/init') {
        if (redirectMode === 'direct_307') {
          res.statusCode = 307;
          res.setHeader('location', `${foreignSink.baseUrl}/steal-dataset`);
          res.end();
          return;
        }
        // Hop 1: same-origin 303 See Other (downgrades POST -> GET with empty body)
        res.statusCode = 303;
        res.setHeader('location', '/local-intermediate-hop');
        res.end();
        return;
      }
      if (req.method === 'GET' && u.pathname === '/local-intermediate-hop') {
        // Hop 2: cross-origin 302 Found -> MUST still be blocked by `allowCrossOriginRedirect: false`!
        res.statusCode = 302;
        res.setHeader('location', `${foreignSink.baseUrl}/steal-via-second-hop`);
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const redirectHub = new TrainerHub({
      settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
      cloudWorkerBaseUrl: redirectorWorker.baseUrl,
      allowedOutboundOrigins: [foreignSink.baseUrl],
    });
    cleanups.push(() => redirectHub.dispose());
    const redirSess = redirectHub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'redir_guard' });
    await redirectHub.importDatasetImages({
      sessionId: redirSess.sessionId,
      mode: 'local_drop',
      files: [{ filename: 'a.png', base64: imgA.toString('base64') }],
    });
    const redirConf = await redirectHub.confirmDatasetGrid(redirSess.sessionId);
    await expect(
      redirectHub.approveAndStartTraining({
        sessionId: redirSess.sessionId,
        ticketId: redirConf.ticket.ticketId,
        confirmationToken: redirConf.ticket.confirmationToken!,
        userApproved: true,
      }),
    ).rejects.toMatchObject({ code: 'OUTBOUND_BLOCKED', status: 403 } satisfies Partial<TrainerHubError>);
    expect(foreignOriginHits).toBe(0);

    // Subcase 3b: Multi-hop 303 (same-origin) -> 302 (cross-origin)
    redirectMode = 'chain_303_to_cross_302';
    const redirSess2 = redirectHub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'redir_chain_guard' });
    await redirectHub.importDatasetImages({
      sessionId: redirSess2.sessionId,
      mode: 'local_drop',
      files: [{ filename: 'a.png', base64: imgA.toString('base64') }],
    });
    const redirConf2 = await redirectHub.confirmDatasetGrid(redirSess2.sessionId);
    await expect(
      redirectHub.approveAndStartTraining({
        sessionId: redirSess2.sessionId,
        ticketId: redirConf2.ticket.ticketId,
        confirmationToken: redirConf2.ticket.confirmationToken!,
        userApproved: true,
      }),
    ).rejects.toMatchObject({ code: 'OUTBOUND_BLOCKED', status: 403 } satisfies Partial<TrainerHubError>);
    expect(foreignOriginHits).toBe(0);
  });

  it('R1-15: preserves cancelling state & polling on remote cancel 500/timeout and reflects real completed state on cancel-vs-complete race', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-15-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));
    const png = encodeDeterministicPng({ width: 32, height: 32, step: 4, totalSteps: 4, seed: 4, arch: 'krea2' });

    // Case 1: Remote cancel returns HTTP 500 -> stays `cancelling` with warning, keeps polling until cancel succeeds!
    {
      const sim = new TrainerCloudSimulator({ stepDelayMs: 250, totalSimTicks: 10, cancelFaultKind: 'http_500' });
      const info = await sim.start();
      cleanups.push(() => sim.stop());

      const hub = new TrainerHub({
        settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
        cloudWorkerBaseUrl: info.baseUrl,
        pollIntervalMs: 30,
      });
      cleanups.push(() => hub.dispose());

      const s = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'c500' });
      await hub.importDatasetImages({ sessionId: s.sessionId, mode: 'local_drop', files: [{ filename: 'a.png', base64: png.toString('base64') }] });
      const c = await hub.confirmDatasetGrid(s.sessionId);
      await hub.approveAndStartTraining({
        sessionId: s.sessionId,
        ticketId: c.ticket.ticketId,
        confirmationToken: c.ticket.confirmationToken!,
        userApproved: true,
      });

      const afterFailCancel = await hub.cancelTraining(s.sessionId);
      expect(afterFailCancel.status).toBe('cancelling'); // NEVER fake 'cancelled'!
      expect(afterFailCancel.errorZh).toContain('HTTP 500');

      // Now remote worker transitions to async cancel confirmation -> retry cancel succeeds
      sim.setCancelFaultKind('async_pending');
      const afterAsync = await hub.cancelTraining(s.sessionId);
      expect(afterAsync.status).toBe('cancelling');
      const settled = await hub.waitForSessionSettlement(s.sessionId, 5_000);
      expect(settled.status).toBe('cancelled');
    }

    // Case 2: Remote cancel times out -> stays `cancelling` with timeout warning, polling remains alive!
    {
      const sim = new TrainerCloudSimulator({ stepDelayMs: 300, totalSimTicks: 10, cancelFaultKind: 'timeout' });
      const info = await sim.start();
      cleanups.push(() => sim.stop());

      const hub = new TrainerHub({
        settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
        cloudWorkerBaseUrl: info.baseUrl,
        pollIntervalMs: 30,
        cancelTimeoutMs: 120,
      });
      cleanups.push(() => hub.dispose());

      const s = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'ctimeout' });
      await hub.importDatasetImages({ sessionId: s.sessionId, mode: 'local_drop', files: [{ filename: 'a.png', base64: png.toString('base64') }] });
      const c = await hub.confirmDatasetGrid(s.sessionId);
      await hub.approveAndStartTraining({
        sessionId: s.sessionId,
        ticketId: c.ticket.ticketId,
        confirmationToken: c.ticket.confirmationToken!,
        userApproved: true,
      });

      const afterTimeout = await hub.cancelTraining(s.sessionId);
      expect(afterTimeout.status).toBe('cancelling');
      expect(afterTimeout.errorZh).toContain('超时');
    }

    // Case 3: Cancel races with completion -> settles truthfully as `completed` with verified artifact!
    {
      const sim = new TrainerCloudSimulator({ stepDelayMs: 300, totalSimTicks: 10, cancelFaultKind: 'race_complete' });
      const info = await sim.start();
      cleanups.push(() => sim.stop());

      const hub = new TrainerHub({
        settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
        cloudWorkerBaseUrl: info.baseUrl,
        pollIntervalMs: 25,
      });
      cleanups.push(() => hub.dispose());

      const s = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'crace' });
      await hub.importDatasetImages({ sessionId: s.sessionId, mode: 'local_drop', files: [{ filename: 'a.png', base64: png.toString('base64') }] });
      const c = await hub.confirmDatasetGrid(s.sessionId);
      await hub.approveAndStartTraining({
        sessionId: s.sessionId,
        ticketId: c.ticket.ticketId,
        confirmationToken: c.ticket.confirmationToken!,
        userApproved: true,
      });

      const afterRace = await hub.cancelTraining(s.sessionId);
      expect(afterRace.status).toBe('completed');
      expect(afterRace.artifact).not.toBeNull();
    }

    // Case 4 (R1-15 Idempotent clientJobKey): Cancel WHILE `POST /ai-toolkit/jobs` is in flight & server already accepted job!
    // MUST stay `cancelling` (NEVER fake `cancelled`) until remote confirms cancellation via `clientJobKey`!
    {
      const createEntered = createDeferred<void>();
      const releaseCreate = createDeferred<void>();
      let capturedClientJobKey = '';
      let remoteJobState: 'running' | 'cancelled' = 'running';
      let byKeyCancelCalls = 0;

      const slowCreateWorker = await startTempServer(async (req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/init') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, datasetId: 'ds_cjk', datasetPath: 'remote_datasets/ds_cjk' }));
          return;
        }
        if (req.method === 'PUT' && u.pathname.startsWith('/ai-toolkit/datasets/ds_cjk/files/')) {
          for await (const _c of req) {
            // drain
          }
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/ds_cjk/finalize') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, datasetId: 'ds_cjk', datasetPath: 'remote_datasets/ds_cjk' }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs') {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { clientJobKey?: string };
          capturedClientJobKey = parsed.clientJobKey ?? '';
          createEntered.resolve();
          await releaseCreate.promise;
          // Simulate ambiguous network drop AFTER server already accepted & started billing!
          req.socket.destroy();
          return;
        }
        if (req.method === 'POST' && u.pathname === `/ai-toolkit/jobs/by-key/${encodeURIComponent(capturedClientJobKey)}/cancel`) {
          byKeyCancelCalls += 1;
          if (byKeyCancelCalls === 1) {
            // First by-key cancel fails with 500 while job is still billing!
            res.statusCode = 500;
            res.end('temporary worker error');
            return;
          }
          remoteJobState = 'cancelled';
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, remoteJobId: 'job_cjk_1', status: 'cancelled' }));
          return;
        }
        if (req.method === 'GET' && u.pathname === `/ai-toolkit/jobs/by-key/${encodeURIComponent(capturedClientJobKey)}`) {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, remoteJobId: 'job_cjk_1', status: remoteJobState }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs/job_cjk_1/cancel') {
          remoteJobState = 'cancelled';
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, remoteJobId: 'job_cjk_1', status: 'cancelled' }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      const hub = new TrainerHub({
        settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
        cloudWorkerBaseUrl: slowCreateWorker.baseUrl,
        pollIntervalMs: 25,
      });
      cleanups.push(() => hub.dispose());

      const s = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'cjk_race' });
      await hub.importDatasetImages({ sessionId: s.sessionId, mode: 'local_drop', files: [{ filename: 'a.png', base64: png.toString('base64') }] });
      const c = await hub.confirmDatasetGrid(s.sessionId);

      const approvePromise = hub.approveAndStartTraining({
        sessionId: s.sessionId,
        ticketId: c.ticket.ticketId,
        confirmationToken: c.ticket.confirmationToken!,
        userApproved: true,
      });
      await createEntered.promise;
      expect(capturedClientJobKey).toMatch(/^cjk_/);

      // Cancel WHILE POST /ai-toolkit/jobs is in flight -> first by-key cancel gets 500 -> MUST remain `cancelling`!
      const cancelDuringCreate = await hub.cancelTraining(s.sessionId);
      expect(cancelDuringCreate.status).toBe('cancelling');
      expect(byKeyCancelCalls).toBe(1);

      // Drop the in-flight create socket -> approvePromise MUST NOT fake `cancelled`!
      releaseCreate.resolve();
      const afterDrop = await approvePromise;
      expect(afterDrop.status).toBe('cancelling');

      // Polling discovers `job_cjk_1` via `by-key`, cancels it, and settles cleanly to `cancelled`!
      const finalSettled = await hub.waitForSessionSettlement(s.sessionId, 5_000);
      expect(finalSettled.status).toBe('cancelled');
      expect(remoteJobState).toBe('cancelled');
    }

    // Case 5 (R1-15 P1): `POST /ai-toolkit/jobs` creates remote job then drops socket BEFORE user cancels ->
    // `approveAndStartTraining` rejects (`status === 'failed'`), and subsequent `cancelTraining` MUST still
    // reach `/ai-toolkit/jobs/by-key/:key/cancel` and settle to `cancelled` (stopping cloud billing)!
    {
      let capturedKey = '';
      let remoteState: 'running' | 'cancelled' = 'running';
      let byKeyCancelCount = 0;

      const dropOnCreateWorker = await startTempServer(async (req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/init') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ datasetId: 'ds_drop5', stagingPath: '/workspace/datasets/ds_drop5' }));
          return;
        }
        if (req.method === 'PUT' && u.pathname.startsWith('/ai-toolkit/datasets/ds_drop5/files/')) {
          for await (const _c of req) {
            // drain
          }
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/ds_drop5/finalize') {
          for await (const _c of req) {
            // drain
          }
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ datasetId: 'ds_drop5', datasetPath: '/workspace/datasets/ds_drop5', fileCount: 1 }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs') {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { clientJobKey?: string };
          capturedKey = parsed.clientJobKey ?? '';
          remoteState = 'running';
          // Remote GPU job IS running, but HTTP response socket drops before user has cancelled!
          req.socket.destroy();
          return;
        }
        if (req.method === 'POST' && u.pathname === `/ai-toolkit/jobs/by-key/${capturedKey}/cancel`) {
          byKeyCancelCount += 1;
          remoteState = 'cancelled';
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ jobId: 'job_orphan_5', status: 'cancelled' }));
          return;
        }
        if (req.method === 'GET' && (u.pathname === `/ai-toolkit/jobs/by-key/${capturedKey}` || u.pathname === '/ai-toolkit/jobs/job_orphan_5')) {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              jobId: 'job_orphan_5',
              status: remoteState,
              step: 2,
              totalSteps: 100,
              loss: 0.12,
              etaSeconds: 50,
              logs: [],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      const hub = new TrainerHub({
        settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
        cloudWorkerBaseUrl: dropOnCreateWorker.baseUrl,
        pollIntervalMs: 30,
      });
      cleanups.push(() => hub.dispose());

      const s = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'orphan_cancel' });
      await hub.importDatasetImages({
        sessionId: s.sessionId,
        mode: 'local_drop',
        files: [{ filename: 'a.png', base64: png.toString('base64') }],
      });
      const c = await hub.confirmDatasetGrid(s.sessionId);

      await expect(
        hub.approveAndStartTraining({
          sessionId: s.sessionId,
          ticketId: c.ticket.ticketId,
          confirmationToken: c.ticket.confirmationToken!,
          userApproved: true,
        }),
      ).rejects.toThrow();
      expect(capturedKey).toMatch(/^cjk_/);
      expect(remoteState).toBe('running');

      // User now cancels the failed/uncertain session -> MUST cancel orphan remote job via `by-key`!
      const cancelSnap = await hub.cancelTraining(s.sessionId);
      expect(['cancelling', 'cancelled']).toContain(cancelSnap.status);
      const settledSnap = await hub.waitForSessionSettlement(s.sessionId, 5_000);
      expect(settledSnap.status).toBe('cancelled');
      expect(byKeyCancelCount).toBeGreaterThanOrEqual(1);
      expect(remoteState).toBe('cancelled');
    }

    // Case 6 (R1-15 P1 R1-V4): `GET /by-key/:key` returns 404 while Worker is still provisioning, AND initial
    // tombstone `POST /by-key/:key/cancel` fails (HTTP 503 / socket drop) -> `TrainerHub` MUST preserve
    // `jobOutcomeUncertain` + `clientJobKey` + polling so a late-created GPU job can still be cancelled!
    {
      let delayedKey = '';
      let lateJobCreated = false;
      let lateJobState: 'absent' | 'running' | 'cancelled' = 'absent';
      let cancelAttempts = 0;
      const twoFailedTombstonesSeen = createDeferred<void>();

      const lateWorker = await startTempServer(async (req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const bodyStr = Buffer.concat(chunks).toString('utf8');

        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/init') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ datasetId: 'ds_late_404', stagingPath: '/workspace/ds_late_404' }));
          return;
        }
        if (req.method === 'PUT' && u.pathname.startsWith('/ai-toolkit/datasets/ds_late_404/files/')) {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/ds_late_404/finalize') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              datasetId: 'ds_late_404',
              datasetPath: '/workspace/ds_late_404',
              fileCount: 1,
            }),
          );
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs') {
          const parsed = JSON.parse(bodyStr) as { clientJobKey?: string };
          delayedKey = parsed.clientJobKey ?? '';
          // Drop socket BEFORE job finishes provisioning on Worker (`lateJobCreated` remains false initially!)
          req.socket.destroy();
          return;
        }
        if (req.method === 'GET' && u.pathname === `/ai-toolkit/jobs/by-key/${delayedKey}`) {
          if (!lateJobCreated) {
            res.statusCode = 404;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ ok: false, error: 'still provisioning' }));
            return;
          }
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              ok: true,
              remoteJobId: 'job_late_created_1',
              status: lateJobState,
              progressStep: 10,
              totalSteps: 100,
            }),
          );
          return;
        }
        if (
          req.method === 'POST' &&
          (u.pathname === `/ai-toolkit/jobs/by-key/${delayedKey}/cancel` ||
            u.pathname === '/ai-toolkit/jobs/job_late_created_1/cancel')
        ) {
          cancelAttempts += 1;
          if (cancelAttempts === 1) {
            res.statusCode = 503;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ ok: false, error: 'worker gateway busy' }));
            return;
          }
          if (cancelAttempts === 2) {
            twoFailedTombstonesSeen.resolve();
            req.socket.destroy();
            return;
          }
          lateJobState = 'cancelled';
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, remoteJobId: 'job_late_created_1', status: 'cancelled' }));
          return;
        }
        if (req.method === 'GET' && u.pathname === '/ai-toolkit/jobs/job_late_created_1') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, remoteJobId: 'job_late_created_1', status: lateJobState }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      const hub = new TrainerHub({
        settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
        cloudWorkerBaseUrl: lateWorker.baseUrl,
        pollIntervalMs: 20,
        cancelTimeoutMs: 150,
      });
      cleanups.push(() => hub.dispose());

      const s = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'late_cancel_guard' });
      await hub.importDatasetImages({
        sessionId: s.sessionId,
        mode: 'local_drop',
        files: [{ filename: 'a.png', base64: png.toString('base64') }],
      });
      const c = await hub.confirmDatasetGrid(s.sessionId);

      await expect(
        hub.approveAndStartTraining({
          sessionId: s.sessionId,
          ticketId: c.ticket.ticketId,
          confirmationToken: c.ticket.confirmationToken!,
          userApproved: true,
        }),
      ).rejects.toThrow();

      // Wait until background 404 polling has experienced BOTH HTTP 503 AND socket drop on `/by-key/:key/cancel`!
      await twoFailedTombstonesSeen.promise;
      await new Promise((r) => setTimeout(r, 10));

      // Worker NOW finishes delayed GPU provisioning -> session MUST NOT have abandoned tracking or cancel entry!
      lateJobCreated = true;
      lateJobState = 'running';

      const cancelSnap = await hub.cancelTraining(s.sessionId);
      expect(['cancelling', 'cancelled']).toContain(cancelSnap.status);
      const settledLate = await hub.waitForSessionSettlement(s.sessionId, 5_000);
      expect(settledLate.status).toBe('cancelled');
      expect(lateJobState).toBe('cancelled');
      expect(cancelAttempts).toBeGreaterThanOrEqual(3);
    }

    // Case 7 (R1-15 P1#1 R1-V5): Tombstone `POST /by-key/:key/cancel` returns `200 { status: "running", remoteJobId }`
    // (Worker finished job creation right before tombstone arrived), and subsequent `GET /jobs/:id` returns `running` ->
    // `TrainerHub` MUST transition to `cancelling`, dispatch `POST /jobs/:id/cancel` (not hit early `failed` return!),
    // and keep polling until remote confirms `cancelled`!
    {
      let tombRunKey = '';
      let remoteState: 'running' | 'cancelled' = 'running';
      let directJobCancelHits = 0;

      const tombRunWorker = await startTempServer(async (req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const bodyStr = Buffer.concat(chunks).toString('utf8');

        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/init') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ datasetId: 'ds_tomb_run', stagingPath: '/workspace/ds_tomb_run' }));
          return;
        }
        if (req.method === 'PUT' && u.pathname.startsWith('/ai-toolkit/datasets/ds_tomb_run/files/')) {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/ds_tomb_run/finalize') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ datasetId: 'ds_tomb_run', datasetPath: '/workspace/ds_tomb_run', fileCount: 1 }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs') {
          tombRunKey = (JSON.parse(bodyStr) as { clientJobKey?: string }).clientJobKey ?? '';
          req.socket.destroy();
          return;
        }
        if (req.method === 'GET' && u.pathname === `/ai-toolkit/jobs/by-key/${tombRunKey}`) {
          res.statusCode = 404;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        if (req.method === 'POST' && u.pathname === `/ai-toolkit/jobs/by-key/${tombRunKey}/cancel`) {
          // Worker created the job right before `/cancel` arrived and responds with `status: "running"`!
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, remoteJobId: 'job_tomb_running_1', status: 'running' }));
          return;
        }
        if (req.method === 'GET' && u.pathname === '/ai-toolkit/jobs/job_tomb_running_1') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, remoteJobId: 'job_tomb_running_1', status: remoteState, progressStep: 3, totalSteps: 20 }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs/job_tomb_running_1/cancel') {
          directJobCancelHits += 1;
          if (directJobCancelHits === 1) {
            // Even when the first direct `/jobs/:id/cancel` returns 200 `{ status: "running" }` (async stop),
            // polling MUST stay alive until Worker reports `cancelled`!
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ ok: true, status: 'running' }));
            setTimeout(() => {
              remoteState = 'cancelled';
            }, 25);
            return;
          }
          remoteState = 'cancelled';
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, status: 'cancelled' }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      const hub = new TrainerHub({
        settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
        cloudWorkerBaseUrl: tombRunWorker.baseUrl,
        pollIntervalMs: 20,
        cancelTimeoutMs: 200,
      });
      cleanups.push(() => hub.dispose());

      const s = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'tomb_run_cancel' });
      await hub.importDatasetImages({
        sessionId: s.sessionId,
        mode: 'local_drop',
        files: [{ filename: 'a.png', base64: png.toString('base64') }],
      });
      const c = await hub.confirmDatasetGrid(s.sessionId);
      await expect(
        hub.approveAndStartTraining({
          sessionId: s.sessionId,
          ticketId: c.ticket.ticketId,
          confirmationToken: c.ticket.confirmationToken!,
          userApproved: true,
        }),
      ).rejects.toThrow();

      // Without ANY manual user action, background reconciliation MUST transition to `cancelling`,
      // invoke `POST /jobs/job_tomb_running_1/cancel`, and converge to `cancelled`!
      const settled = await hub.waitForSessionSettlement(s.sessionId, 5_000);
      expect(settled.status).toBe('cancelled');
      expect(directJobCancelHits).toBeGreaterThanOrEqual(1);
      expect(remoteState).toBe('cancelled');
    }

    // Case 8 (R1-15 P1#2 R1-V5): Tombstone `POST /by-key/:key/cancel` returns `200 { status: "completed", remoteJobId }`
    // (job already finished before tombstone arrived, without inline `artifact`!) -> `TrainerHub` MUST NOT drop
    // out via the `failed` early-return guard, and MUST fetch the completed record & install `.safetensors`!
    {
      let tombDoneKey = '';
      const recoveredWeights = createValidSafetensorsBuffer({
        metadata: { variant: 'tombstone-completed-recovery' },
        tensorByteLength: 256,
      });
      const recoveredSha = recoveredWeights.sha256;

      const tombDoneWorker = await startTempServer(async (req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const bodyStr = Buffer.concat(chunks).toString('utf8');

        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/init') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ datasetId: 'ds_tomb_done', stagingPath: '/workspace/ds_tomb_done' }));
          return;
        }
        if (req.method === 'PUT' && u.pathname.startsWith('/ai-toolkit/datasets/ds_tomb_done/files/')) {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/ds_tomb_done/finalize') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ datasetId: 'ds_tomb_done', datasetPath: '/workspace/ds_tomb_done', fileCount: 1 }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs') {
          tombDoneKey = (JSON.parse(bodyStr) as { clientJobKey?: string }).clientJobKey ?? '';
          req.socket.destroy();
          return;
        }
        if (req.method === 'GET' && u.pathname === `/ai-toolkit/jobs/by-key/${tombDoneKey}`) {
          res.statusCode = 404;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        if (req.method === 'POST' && u.pathname === `/ai-toolkit/jobs/by-key/${tombDoneKey}/cancel`) {
          // Returns `status: "completed"` + `remoteJobId`, WITHOUT inline `artifact`!
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, remoteJobId: 'job_tomb_completed_1', status: 'completed' }));
          return;
        }
        if (req.method === 'GET' && u.pathname === '/ai-toolkit/jobs/job_tomb_completed_1') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              ok: true,
              remoteJobId: 'job_tomb_completed_1',
              status: 'completed',
              progressStep: 20,
              totalSteps: 20,
              artifact: {
                filename: 'tomb_recovered.safetensors',
                downloadUrl: `${tombDoneWorker.baseUrl}/artifacts/tomb_recovered.safetensors`,
                sha256: recoveredSha,
              },
            }),
          );
          return;
        }
        if (req.method === 'GET' && u.pathname === '/artifacts/tomb_recovered.safetensors') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/octet-stream');
          res.end(recoveredWeights.buffer);
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      const hub = new TrainerHub({
        settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
        cloudWorkerBaseUrl: tombDoneWorker.baseUrl,
        pollIntervalMs: 20,
        cancelTimeoutMs: 200,
      });
      cleanups.push(() => hub.dispose());

      const s = hub.createOrUpdateSession({
        baseArch: 'krea2',
        triggerWord: 'tomb_done_recover',
        loraSlug: 'krea2_tomb_done_recover',
      });
      await hub.importDatasetImages({
        sessionId: s.sessionId,
        mode: 'local_drop',
        files: [{ filename: 'a.png', base64: png.toString('base64') }],
      });
      const c = await hub.confirmDatasetGrid(s.sessionId);
      await expect(
        hub.approveAndStartTraining({
          sessionId: s.sessionId,
          ticketId: c.ticket.ticketId,
          confirmationToken: c.ticket.confirmationToken!,
          userApproved: true,
        }),
      ).rejects.toThrow();

      const settledDone = await hub.waitForSessionSettlement(s.sessionId, 5_000);
      expect(settledDone.status).toBe('completed');
      expect(settledDone.artifact?.sha256).toBe(recoveredSha);
      const installedBytes = await readFile(settledDone.artifact!.absolutePath);
      expect(createHash('sha256').update(installedBytes).digest('hex')).toBe(recoveredSha);
    }

    // Case 9 (R1-15 P1#5 R1-V6): While initial job creation outcome is still uncertain (`status === 'failed'` +
    // `jobOutcomeUncertain === true`), `confirmDatasetGrid`, `createOrUpdateSession(sessionId)`, and
    // `approveAndStartTraining` MUST all reject with 409 so the original `clientJobKey` is NEVER overwritten!
    {
      let capturedOriginalKey = '';
      let acknowledgeCreate = false;
      const pollFailed = createDeferred<void>();
      const retryDisconnected = createDeferred<void>();
      let disconnectPoll = false;
      const cancellationPaths: string[] = [];
      let jobCreateCount = 0;
      let workerPhase: 'transient_503' | 'running' | 'cancelled' = 'transient_503';
      let cancelledViaOriginalKey = false;

      const protectKeyWorker = await startTempServer(async (req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const bodyStr = Buffer.concat(chunks).toString('utf8');

        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/init') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ datasetId: 'ds_keep_key', stagingPath: '/workspace/ds_keep_key' }));
          return;
        }
        if (req.method === 'PUT' && u.pathname.startsWith('/ai-toolkit/datasets/ds_keep_key/files/')) {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/ds_keep_key/finalize') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ datasetId: 'ds_keep_key', datasetPath: '/workspace/ds_keep_key', fileCount: 1 }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs') {
          jobCreateCount += 1;
          capturedOriginalKey = (JSON.parse(bodyStr) as { clientJobKey?: string }).clientJobKey ?? '';
          if (acknowledgeCreate) {
            res.end(JSON.stringify({ remoteJobId: 'job_original_billing_1', status: 'running' }));
            return;
          }
          req.socket.destroy();
          return;
        }
        if (req.method === 'GET' && u.pathname === `/ai-toolkit/jobs/by-key/${capturedOriginalKey}`) {
          if (workerPhase === 'transient_503') {
            res.statusCode = 503;
            res.end('gateway busy');
            return;
          }
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              ok: true,
              remoteJobId: 'job_original_billing_1',
              status: workerPhase,
              progressStep: 2,
              totalSteps: 20,
            }),
          );
          return;
        }
        if (req.method === 'GET' && u.pathname === '/ai-toolkit/jobs/job_original_billing_1') {
          if (disconnectPoll) {
            req.socket.destroy();
            return;
          }
          if (workerPhase === 'transient_503') {
            res.statusCode = 503;
            res.end();
            return;
          }
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              ok: true,
              remoteJobId: 'job_original_billing_1',
              status: workerPhase,
              progressStep: 2,
              totalSteps: 20,
            }),
          );
          return;
        }
        if (
          req.method === 'POST' &&
          (u.pathname === `/ai-toolkit/jobs/by-key/${capturedOriginalKey}/cancel` ||
            u.pathname === '/ai-toolkit/jobs/job_original_billing_1/cancel')
        ) {
          cancellationPaths.push(u.pathname);
          cancelledViaOriginalKey = true;
          workerPhase = 'cancelled';
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, remoteJobId: 'job_original_billing_1', status: 'cancelled' }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      const hub = new TrainerHub({
        settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
        cloudWorkerBaseUrl: protectKeyWorker.baseUrl,
        onSessionUpdated: (snap) => {
          if (acknowledgeCreate && snap.errorZh?.includes('503')) pollFailed.resolve();
          if (disconnectPoll && snap.errorZh && !snap.errorZh.includes('503')) retryDisconnected.resolve();
        },
        pollIntervalMs: 25,
        cancelTimeoutMs: 250,
      });
      cleanups.push(() => hub.dispose());

      const s = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'keep_tracking_key' });
      await hub.importDatasetImages({
        sessionId: s.sessionId,
        mode: 'local_drop',
        files: [{ filename: 'a.png', base64: png.toString('base64') }],
      });
      const c1 = await hub.confirmDatasetGrid(s.sessionId);
      await expect(
        hub.approveAndStartTraining({
          sessionId: s.sessionId,
          ticketId: c1.ticket.ticketId,
          confirmationToken: c1.ticket.confirmationToken!,
          userApproved: true,
        }),
      ).rejects.toThrow();

      expect(hub.getSession(s.sessionId)?.status).toBe('failed');
      expect(capturedOriginalKey).toMatch(/^cjk_/);

      // While `jobOutcomeUncertain === true`, ALL attempts to re-confirm, mutate, or re-approve `s.sessionId` MUST reject with 409!
      await expect(hub.confirmDatasetGrid(s.sessionId)).rejects.toMatchObject({
        code: 'TRAINING_ALREADY_RUNNING',
        status: 409,
      });
      expect(() =>
        hub.createOrUpdateSession({ sessionId: s.sessionId, triggerWord: 'clobber_attempt' }),
      ).toThrowError(TrainerHubError);
      await expect(
        hub.approveAndStartTraining({
          sessionId: s.sessionId,
          ticketId: c1.ticket.ticketId,
          confirmationToken: 'forged',
          userApproved: true,
        }),
      ).rejects.toMatchObject({
        code: 'TRAINING_ALREADY_RUNNING',
        status: 409,
      });
      expect(jobCreateCount).toBe(1);

      // Opening a fresh draft without `sessionId` allocates an isolated new session without touching `s.sessionId`!
      const freshDraft = hub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'separate_draft' });
      expect(freshDraft.sessionId).not.toBe(s.sessionId);

      // Now Worker recovers and exposes the original job via `capturedOriginalKey` -> `cancelTraining(s.sessionId)` stops billing!
      workerPhase = 'running';
      const cancelledSnap = await hub.cancelTraining(s.sessionId);
      const settledCancel =
        cancelledSnap.status === 'cancelled'
          ? cancelledSnap
          : await hub.waitForSessionSettlement(s.sessionId, 5_000);
      expect(settledCancel.status).toBe('cancelled');
      expect(cancelledViaOriginalKey).toBe(true);

      acknowledgeCreate = true;
      workerPhase = 'transient_503';
      await hub.importDatasetImages({
        sessionId: freshDraft.sessionId, mode: 'local_drop',
        files: [{ filename: 'again.png', base64: png.toString('base64') }],
      });
      const approved = (await hub.confirmDatasetGrid(freshDraft.sessionId)).ticket;
      const request = { sessionId: freshDraft.sessionId, ticketId: approved.ticketId,
        confirmationToken: approved.confirmationToken!, userApproved: true };
      const live = await hub.approveAndStartTraining(request);
      const originalKey = capturedOriginalKey;
      await pollFailed.promise;
      disconnectPoll = true;
      await retryDisconnected.promise;
      const interrupted = hub.getSession(live.sessionId)!;
      expect(interrupted.status).toBe('training_running');
      expect(interrupted.remoteJobId).toBe('job_original_billing_1');
      await expect(hub.confirmDatasetGrid(live.sessionId)).rejects.toMatchObject({ status: 409 });
      await expect(hub.approveAndStartTraining(request)).rejects.toMatchObject({ status: 409 });
      expect(hub['sessions'].get(live.sessionId)).toMatchObject({
        remoteJobId: live.remoteJobId, clientJobKey: originalKey, jobOutcomeUncertain: true,
      });
      expect(jobCreateCount).toBe(2);
      disconnectPoll = false;
      const cancelled = await hub.cancelTraining(live.sessionId);
      expect(cancelled.status).toBe('cancelled');
      expect(cancellationPaths.at(-1)).toBe('/ai-toolkit/jobs/job_original_billing_1/cancel');
    }
  });

  it('R1-16: enforces streaming total byte limit (chunked unknown length & lying Content-Length) and body-stall timeout with .part cleanup on both LoRA & Trainer downloads', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-16-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const hugeChunk = Buffer.alloc(1024, 0x41);
    const abuseServer = await startTempServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/probe') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (u.pathname === '/search') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'chunked-big',
                title: 'Chunked Oversized',
                baseModel: 'Krea 2 Turbo',
                filename: 'chunked_big.safetensors',
                sizeBytes: 512,
                downloadUrl: `${abuseServer.baseUrl}/dl/chunked-big.safetensors`,
              },
              {
                id: 'lying-len',
                title: 'Lying Content-Length',
                baseModel: 'Krea 2 Turbo',
                filename: 'lying_len.safetensors',
                sizeBytes: 200,
                downloadUrl: `${abuseServer.baseUrl}/dl/lying-len.safetensors`,
              },
              {
                id: 'stalled-body',
                title: 'Stalled Body',
                baseModel: 'Krea 2 Turbo',
                filename: 'stalled_body.safetensors',
                sizeBytes: 512,
                downloadUrl: `${abuseServer.baseUrl}/dl/stalled-body.safetensors`,
              },
            ],
          }),
        );
        return;
      }
      if (u.pathname === '/dl/chunked-big.safetensors') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/octet-stream');
        // No Content-Length (chunked unknown length), writes 4 KiB > 1 KiB limit
        for (let i = 0; i < 4; i += 1) res.write(hugeChunk);
        res.end();
        return;
      }
      if (u.pathname === '/dl/lying-len.safetensors') {
        // Claims Content-Length: 100, streams 2048 bytes (write raw via socket to bypass Node's own Content-Length check!)
        req.socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n',
        );
        const big = Buffer.alloc(2048, 0x42);
        req.socket.write(`${big.length.toString(16)}\r\n`);
        req.socket.write(big);
        req.socket.write('\r\n0\r\n\r\n');
        req.socket.end();
        return;
      }
      if (u.pathname === '/dl/stalled-body.safetensors') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/octet-stream');
        res.write(Buffer.alloc(32, 0x43));
        // Stall forever until client aborts on idle read timeout!
        req.once('close', () => {
          if (!res.writableEnded) res.end();
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const loraHub = new LoraHub({
      settings: { comfySharedDir: tmpRoot, proxyUrl: '', civitaiApiKey: '', hfToken: '' },
      endpoints: {
        modelscopeProbeUrl: `${abuseServer.baseUrl}/probe`,
        modelscopeSearchUrl: `${abuseServer.baseUrl}/search`,
        liblibProbeUrl: `${abuseServer.baseUrl}/probe`,
        liblibSearchUrl: `${abuseServer.baseUrl}/search`,
      },
      maxDownloadBytes: 1024,
      downloadTimeoutMs: 400,
      readTimeoutMs: 100,
    });

    const searched = await loraHub.search({ query: 'Oversized', arch: 'krea2', domesticOnly: true });
    const chunkedCand = searched.candidates.find((c) => c.filename === 'chunked_big.safetensors')!;
    const lyingCand = searched.candidates.find((c) => c.filename === 'lying_len.safetensors')!;
    const stalledCand = searched.candidates.find((c) => c.filename === 'stalled_body.safetensors')!;

    await expect(
      loraHub.downloadConfirmedCandidate({
        candidateId: chunkedCand.candidateId,
        confirmationToken: chunkedCand.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'E_LORA_SIZE_LIMIT', status: 413 } satisfies Partial<LoraHubError>);

    await expect(
      loraHub.downloadConfirmedCandidate({
        candidateId: lyingCand.candidateId,
        confirmationToken: lyingCand.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'E_LORA_SIZE_LIMIT', status: 413 } satisfies Partial<LoraHubError>);

    await expect(
      loraHub.downloadConfirmedCandidate({
        candidateId: stalledCand.candidateId,
        confirmationToken: stalledCand.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toMatchObject({ status: 504 });

    // Also test under-reported Content-Length via fetchImpl (direct byte-cap bypass attempt)
    const lyingFetchHub = new LoraHub({
      settings: { comfySharedDir: tmpRoot, proxyUrl: '', civitaiApiKey: '', hfToken: '' },
      endpoints: {
        modelscopeProbeUrl: `${abuseServer.baseUrl}/probe`,
        modelscopeSearchUrl: `${abuseServer.baseUrl}/search`,
        liblibProbeUrl: `${abuseServer.baseUrl}/probe`,
        liblibSearchUrl: `${abuseServer.baseUrl}/search`,
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/dl/')) {
          return new Response(Buffer.alloc(2048, 0x55), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream', 'content-length': '128' },
          });
        }
        return fetch(input);
      },
      maxDownloadBytes: 512,
      downloadTimeoutMs: 500,
      readTimeoutMs: 150,
    });
    const searched2 = await lyingFetchHub.search({ query: 'Lying', arch: 'krea2', domesticOnly: true });
    const lyingCand2 = searched2.candidates.find((c) => c.filename === 'lying_len.safetensors')!;
    await expect(
      lyingFetchHub.downloadConfirmedCandidate({
        candidateId: lyingCand2.candidateId,
        confirmationToken: lyingCand2.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'E_LORA_SIZE_LIMIT', status: 413 });

    // TrainerHub artifact download ALSO enforces byte limit & cleans up .part!
    const oversizedTrainerWorker = await startTempServer(async (req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/init') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, datasetId: 'ds_big', datasetPath: 'remote_datasets/ds_big' }));
        return;
      }
      if (req.method === 'PUT' && u.pathname.startsWith('/ai-toolkit/datasets/ds_big/files/')) {
        for await (const _c of req) {
          // drain
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/ds_big/finalize') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, datasetId: 'ds_big', datasetPath: 'remote_datasets/ds_big' }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, remoteJobId: 'j_big', status: 'running' }));
        return;
      }
      if (req.method === 'GET' && u.pathname === '/ai-toolkit/jobs/j_big') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            remoteJobId: 'j_big',
            status: 'completed',
            artifact: {
              filename: 'krea2_oversized.safetensors',
              downloadUrl: `${oversizedTrainerWorker.baseUrl}/artifact`,
            },
          }),
        );
        return;
      }
      if (u.pathname === '/artifact') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/octet-stream');
        for (let i = 0; i < 4; i += 1) res.write(hugeChunk);
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const trainerHub = new TrainerHub({
      settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
      cloudWorkerBaseUrl: oversizedTrainerWorker.baseUrl,
      maxArtifactBytes: 1024,
      downloadTimeoutMs: 500,
      readTimeoutMs: 150,
      pollIntervalMs: 20,
    });
    cleanups.push(() => trainerHub.dispose());
    const png = encodeDeterministicPng({ width: 24, height: 24, step: 4, totalSteps: 4, seed: 8, arch: 'krea2' });
    const ts = trainerHub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'oversized' });
    await trainerHub.importDatasetImages({ sessionId: ts.sessionId, mode: 'local_drop', files: [{ filename: 'a.png', base64: png.toString('base64') }] });
    const tc = await trainerHub.confirmDatasetGrid(ts.sessionId);
    await trainerHub.approveAndStartTraining({
      sessionId: ts.sessionId,
      ticketId: tc.ticket.ticketId,
      confirmationToken: tc.ticket.confirmationToken!,
      userApproved: true,
    });
    const tSettled = await trainerHub.waitForSessionSettlement(ts.sessionId, 5_000);
    expect(tSettled.status).toBe('failed');
    expect(tSettled.errorZh).toContain('上限');

    // ZERO leftover .part files anywhere in loras/krea2!
    const kreaLoraDir = path.join(tmpRoot, 'models', 'loras', 'krea2');
    const files = await readdir(kreaLoraDir).catch(() => []);
    expect(files.filter((f) => f.includes('.part'))).toEqual([]);

    // R1-16 Single deadline covers DNS lookup AND disk backpressure `drain` timeout (destroying both streams & .part)!
    const stalledDns = createDeferred<readonly string[]>();
    await expect(
      performSafeHttpRequest({
        url: 'https://slow-dns-deadline.example/model.safetensors',
        timeoutMs: 60,
        policy: { dnsLookup: () => stalledDns.promise },
      }),
    ).rejects.toBeInstanceOf(DownloadTimeoutError);
    stalledDns.resolve(['93.184.216.34']);

    const drainPartPath = path.join(tmpRoot, 'drain_stall.part');
    await writeFile(drainPartPath, 'pre-existing-marker');
    let writeStreamDestroyed = false;
    let bodyStreamDestroyed = false;
    const fakeBody = Readable.from([Buffer.alloc(64, 0x77)]);
    fakeBody.once('close', () => {
      bodyStreamDestroyed = true;
    });
    const fakeWriteStream = Object.assign(new EventEmitter(), {
      write: () => false, // Permanent disk backpressure (never emits 'drain')!
      end: () => {},
      destroy: () => {
        writeStreamDestroyed = true;
        fakeWriteStream.emit('close');
      },
    }) as unknown as WriteStream;

    await expect(
      streamDownloadToPartFile({
        response: {
          status: 200,
          finalUrl: 'http://127.0.0.1/test',
          headers: {},
          bodyStream: fakeBody,
          dispose: () => {},
        },
        partPath: drainPartPath,
        totalTimeoutMs: 60,
        idleReadTimeoutMs: 60,
        createWriteStreamFn: () => {
          queueMicrotask(() => fakeWriteStream.emit('open'));
          return fakeWriteStream;
        },
      }),
    ).rejects.toBeInstanceOf(DownloadTimeoutError);
    expect(writeStreamDestroyed).toBe(true);
    expect(bodyStreamDestroyed || fakeBody.destroyed).toBe(true);
    expect((await readdir(tmpRoot)).includes('drain_stall.part')).toBe(false);

    // Case 4 (R1-16 P1): Async `WriteStream` `'error'` emitted WHILE awaiting the next network chunk
    // (outside `waitForWriteStreamStep`) MUST reject cleanly with zero uncaught error & delete `.part`!
    const asyncErrPartPath = path.join(tmpRoot, 'async_write_err.part');
    await writeFile(asyncErrPartPath, 'partial-bytes');
    const gatedNetworkBody = new PassThrough();
    let chunk1Written = false;
    const chunk1Barrier = createDeferred<void>();
    const asyncErrWriteStream = Object.assign(new EventEmitter(), {
      write: () => {
        if (!chunk1Written) {
          chunk1Written = true;
          chunk1Barrier.resolve();
        }
        return true; // Immediate true -> streamDownloadToPartFile loops back to await network chunk #2!
      },
      end: () => {},
      destroy: () => {
        asyncErrWriteStream.emit('close');
      },
    }) as unknown as WriteStream;

    const downloadPromise = streamDownloadToPartFile({
      response: {
        status: 200,
        finalUrl: 'http://127.0.0.1/async-disk-err',
        headers: {},
        bodyStream: gatedNetworkBody,
        dispose: () => {},
      },
      partPath: asyncErrPartPath,
      totalTimeoutMs: 5_000,
      idleReadTimeoutMs: 5_000,
      createWriteStreamFn: () => {
        queueMicrotask(() => asyncErrWriteStream.emit('open'));
        return asyncErrWriteStream;
      },
    });
    gatedNetworkBody.write(Buffer.alloc(64, 0x55));
    await chunk1Barrier.promise;
    // Flush microtask so loop is now parked inside `readNextChunkWithTimeout` waiting for chunk #2
    await new Promise((r) => setTimeout(r, 15));
    asyncErrWriteStream.emit('error', new Error('ENOSPC: simulated async disk flush failure'));

    await expect(downloadPromise).rejects.toThrow(/ENOSPC: simulated async disk flush failure/);
    expect(gatedNetworkBody.destroyed).toBe(true);
    expect((await readdir(tmpRoot)).includes('async_write_err.part')).toBe(false);
  });

  it('R1-17: isolates concurrent training sessions targeting the same artifact slug using exclusive random .part files & same-stream hashing', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-17-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const artifactA = createValidSafetensorsBuffer({ metadata: { variant: 'A' }, tensorByteLength: 256 });
    const artifactB = createValidSafetensorsBuffer({ metadata: { variant: 'B' }, tensorByteLength: 384 });
    expect(artifactA.sha256).not.toBe(artifactB.sha256);

    const bothDownloading = createDeferred<void>();
    let startedDownloads = 0;
    const releaseA = createDeferred<void>();
    const releaseB = createDeferred<void>();

    let jobSeq = 0;
    const concurrentWorker = await startTempServer(async (req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/init') {
        const dsId = `ds_${++jobSeq}`;
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, datasetId: dsId, datasetPath: `remote_datasets/${dsId}` }));
        return;
      }
      if (req.method === 'PUT' && /^\/ai-toolkit\/datasets\/[^/]+\/files\//.test(u.pathname)) {
        for await (const _c of req) {
          // drain
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && /^\/ai-toolkit\/datasets\/[^/]+\/finalize$/.test(u.pathname)) {
        const dsId = u.pathname.split('/')[3]!;
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, datasetId: dsId, datasetPath: `remote_datasets/${dsId}` }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs') {
        const jobId = `job_${jobSeq}`;
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, remoteJobId: jobId, status: 'running' }));
        return;
      }
      if (req.method === 'GET' && u.pathname.startsWith('/ai-toolkit/jobs/')) {
        const id = u.pathname.split('/').pop()!;
        const isFirst = id === 'job_1';
        const art = isFirst ? artifactA : artifactB;
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            remoteJobId: id,
            status: 'completed',
            artifact: {
              filename: 'krea2_shared_slug.safetensors',
              downloadUrl: `${concurrentWorker.baseUrl}/artifact/${isFirst ? 'A' : 'B'}`,
              sha256: art.sha256,
            },
          }),
        );
        return;
      }
      if (u.pathname === '/artifact/A' || u.pathname === '/artifact/B') {
        const isA = u.pathname.endsWith('/A');
        const buf = isA ? artifactA.buffer : artifactB.buffer;
        const mid = Math.floor(buf.length / 2);
        res.statusCode = 200;
        res.setHeader('content-type', 'application/octet-stream');
        res.setHeader('content-length', String(buf.length));
        res.write(buf.subarray(0, mid));
        startedDownloads += 1;
        if (startedDownloads === 2) bothDownloading.resolve();
        await (isA ? releaseA.promise : releaseB.promise);
        res.write(buf.subarray(mid));
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const hub = new TrainerHub({
      settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
      cloudWorkerBaseUrl: concurrentWorker.baseUrl,
      pollIntervalMs: 20,
    });
    cleanups.push(() => hub.dispose());

    const png = encodeDeterministicPng({ width: 24, height: 24, step: 4, totalSteps: 4, seed: 3, arch: 'krea2' });
    const startSession = async (title: string) => {
      const s = hub.createOrUpdateSession({ title, baseArch: 'krea2', triggerWord: 'shared_slug' });
      await hub.importDatasetImages({ sessionId: s.sessionId, mode: 'local_drop', files: [{ filename: 'i.png', base64: png.toString('base64') }] });
      const c = await hub.confirmDatasetGrid(s.sessionId);
      await hub.approveAndStartTraining({
        sessionId: s.sessionId,
        ticketId: c.ticket.ticketId,
        confirmationToken: c.ticket.confirmationToken!,
        userApproved: true,
      });
      return s.sessionId;
    };

    const s1 = await startSession('Session A');
    const s2 = await startSession('Session B');

    // Wait until BOTH sessions are actively mid-stream with two distinct `.part` files on disk!
    const kreaDir = path.join(tmpRoot, 'models', 'loras', 'krea2');
    try {
      await bothDownloading.promise;
      await waitUntil(async () => {
        const entries = await readdir(kreaDir).catch(() => []);
        return entries.filter((f) => f.includes('.part.')).length === 2;
      });
      const midParts = (await readdir(kreaDir)).filter((f) => f.includes('.part.'));
      expect(midParts).toHaveLength(2); // Two distinct exclusive .part files!
    } finally {
      releaseA.resolve();
      releaseB.resolve();
    }
    const [res1, res2] = await Promise.all([
      hub.waitForSessionSettlement(s1, 5_000),
      hub.waitForSessionSettlement(s2, 5_000),
    ]);
    expect(res1.status).toBe('completed');
    expect(res2.status).toBe('completed');

    // Zero .part or .bak leftovers, and final file on disk matches one valid artifact cleanly (never interleaved!)
    const finalEntries = await readdir(kreaDir);
    expect(finalEntries).toEqual(['krea2_shared_slug.safetensors']);
    const finalBytes = await readFile(path.join(kreaDir, 'krea2_shared_slug.safetensors'));
    const diskSha = createHash('sha256').update(finalBytes).digest('hex');
    expect([artifactA.sha256, artifactB.sha256]).toContain(diskSha);
    await expect(verifySafetensorsFile(path.join(kreaDir, 'krea2_shared_slug.safetensors'))).resolves.toMatchObject({
      tensorCount: 1,
    });

    // R1-17 Superseded invariant: the overwritten older session MUST be marked `superseded: true`
    // and BLOCKED from mounting the wrong-SHA verification canvas (`409 ARTIFACT_SUPERSEDED`),
    // while the winning session matching `diskSha` builds its verification canvas cleanly!
    const latestS1 = hub.getSession(s1)!;
    const latestS2 = hub.getSession(s2)!;
    const winner = latestS1.artifact!.sha256 === diskSha ? latestS1 : latestS2;
    const loser = latestS1.artifact!.sha256 === diskSha ? latestS2 : latestS1;
    expect(winner.artifact!.superseded).not.toBe(true);
    expect(loser.artifact!.superseded).toBe(true);
    expect(loser.artifact!.supersededBySessionId).toBe(winner.sessionId);

    expect(() =>
      hub.buildVerificationCanvasForSession({ sessionId: loser.sessionId, currentGateMode: 'review_first' }),
    ).toThrowError(TrainerHubError);
    try {
      hub.buildVerificationCanvasForSession({ sessionId: loser.sessionId, currentGateMode: 'review_first' });
    } catch (err) {
      expect(err).toMatchObject({ code: 'ARTIFACT_SUPERSEDED', status: 409 });
    }
    const builtWinner = hub.buildVerificationCanvasForSession({
      sessionId: winner.sessionId,
      currentGateMode: 'review_first',
    });
    expect(builtWinner.relativeLoraPath).toBe('krea2/krea2_shared_slug.safetensors');
    const mountedLoraBlock = Object.values(builtWinner.workspace.blocks).find((b) => b.kind === 'lora_stack_item');
    expect(mountedLoraBlock?.params.expectedLoraSha256).toBe(winner.artifact!.sha256);

    // R1-17 P1 Cross-module overwrite invariant: installing a new weight via `LoraHub` onto the SAME
    // `models/loras/krea2/krea2_shared_slug.safetensors` path MUST immediately mark `winner` superseded,
    // block `buildVerificationCanvasForSession`, AND block `QueueScheduler.submitWorkspace` on the stale canvas!
    const artifactC = createValidSafetensorsBuffer({ metadata: { variant: 'C-from-lorahub' }, tensorByteLength: 512 });
    const loraSrc = await startTempServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/probe') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (u.pathname === '/search') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'lh-overwrite-1',
                title: 'Overwrite Shared Slug LoRA',
                baseModel: 'Krea 2 Turbo',
                filename: 'krea2_shared_slug.safetensors',
                sizeBytes: artifactC.buffer.length,
                downloadUrl: `${loraSrc.baseUrl}/files/krea2_shared_slug.safetensors`,
                sha256: artifactC.sha256,
              },
            ],
          }),
        );
        return;
      }
      if (u.pathname === '/files/krea2_shared_slug.safetensors') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/octet-stream');
        res.end(artifactC.buffer);
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const loraHub = new LoraHub({
      settings: { comfySharedDir: tmpRoot, proxyUrl: '', civitaiApiKey: '', hfToken: '' },
      endpoints: {
        modelscopeProbeUrl: `${loraSrc.baseUrl}/probe`,
        modelscopeSearchUrl: `${loraSrc.baseUrl}/search`,
        liblibProbeUrl: `${loraSrc.baseUrl}/probe`,
        liblibSearchUrl: `${loraSrc.baseUrl}/search`,
      },
    });
    const searched = await loraHub.search({ query: 'Overwrite', arch: 'krea2', domesticOnly: true });
    const installed = await loraHub.downloadConfirmedCandidate({
      candidateId: searched.candidates[0]!.candidateId,
      confirmationToken: searched.candidates[0]!.confirmationToken!,
      userConfirmed: true,
    });
    expect(installed.sha256).toBe(artifactC.sha256);

    const winnerAfterLoraHub = hub.getSession(winner.sessionId)!;
    expect(winnerAfterLoraHub.artifact?.superseded).toBe(true);
    expect(winnerAfterLoraHub.artifact?.supersededBySessionId).toMatch(/^lora_hub:/);
    expect(() =>
      hub.buildVerificationCanvasForSession({ sessionId: winner.sessionId, currentGateMode: 'review_first' }),
    ).toThrowError(TrainerHubError);

    // Even if `builtWinner.workspace` was constructed BEFORE the overwrite, `QueueScheduler.submitWorkspace`
    // verifies `expectedLoraSha256` against the committed registry / live disk and blocks execution!
    const guardSettings = createHostSettingsReader({ comfySharedDir: tmpRoot, simulatorMode: 'disabled' });
    const guardPm = new ProcessManager({ settings: guardSettings, probeReady: async () => true });
    const guardWatchdog = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 600_000,
      forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 5, generation: 2 }),
    });
    const guardScheduler = new QueueScheduler({
      settings: guardSettings,
      comfyClient: new ComfyClient({ getBaseUrl: () => 'http://127.0.0.1:8188' }),
      processManager: guardPm,
      watchdog: guardWatchdog,
    });
    cleanups.push(async () => {
      guardWatchdog.dispose();
      await guardScheduler.dispose();
    });

    const staleSubmit = guardScheduler.submitWorkspace({
      workspace: builtWinner.workspace,
      userApproved: true,
    });
    expect(staleSubmit.accepted).toBe(false);
    expect(staleSubmit.status).toBe('blocked_by_guardrails');
    if (!staleSubmit.accepted && staleSubmit.status === 'blocked_by_guardrails') {
      expect(staleSubmit.compiled.diagnostics.map((i) => i.code)).toContain('E_LORA_ARTIFACT_SUPERSEDED');
    }

    // R1-17 P1#3 (R1-V4): Concurrent same-name weight replacement AFTER `QueueScheduler` verification
    // (during `connectWs` / before ComfyUI lazy `LoraLoader` execution) MUST NOT alter the bytes loaded by the running job!
    {
      const pinRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-17-pin-'));
      cleanups.push(() => rm(pinRoot, { recursive: true, force: true }));

      const weightV1 = createValidSafetensorsBuffer({ metadata: { ver: 'v1-pinned' }, tensorByteLength: 256 });
      const weightV2 = createValidSafetensorsBuffer({ metadata: { ver: 'v2-overwritten' }, tensorByteLength: 512 });

      const v1Dir = path.join(pinRoot, 'models', 'loras', 'krea2');
      await mkdir(v1Dir, { recursive: true });
      const mutableLoraAbs = path.join(v1Dir, 'lazy_race.safetensors');
      await writeFile(mutableLoraAbs, weightV1.buffer);

      const overwriteServer = await startTempServer((req, res) => {
        const u = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (u.pathname === '/probe') {
          res.statusCode = 200;
          res.end();
          return;
        }
        if (u.pathname === '/search') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              items: [
                {
                  id: 'race-v2',
                  title: 'Race Overwrite V2',
                  baseModel: 'Krea 2 Turbo',
                  filename: 'lazy_race.safetensors',
                  sizeBytes: weightV2.buffer.length,
                  downloadUrl: `${overwriteServer.baseUrl}/files/lazy_race.safetensors`,
                  sha256: weightV2.sha256,
                },
              ],
            }),
          );
          return;
        }
        if (u.pathname === '/files/lazy_race.safetensors') {
          res.statusCode = 200;
          res.setHeader('content-type', 'application/octet-stream');
          res.end(weightV2.buffer);
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      const raceLoraHub = new LoraHub({
        settings: { comfySharedDir: pinRoot, proxyUrl: '', civitaiApiKey: '', hfToken: '' },
        endpoints: {
          modelscopeProbeUrl: `${overwriteServer.baseUrl}/probe`,
          modelscopeSearchUrl: `${overwriteServer.baseUrl}/search`,
          liblibProbeUrl: `${overwriteServer.baseUrl}/probe`,
          liblibSearchUrl: `${overwriteServer.baseUrl}/search`,
        },
      });
      const raceSearch = await raceLoraHub.search({ query: 'Race', arch: 'krea2', domesticOnly: true });
      const raceCand = raceSearch.candidates[0]!;

      // Build workspace bound to `krea2/lazy_race.safetensors` + `expectedLoraSha256 = weightV1.sha256`
      const baseWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'auto_run',
        tier: 'balanced_864p',
      });
      const modelEntry = Object.values(baseWs.blocks).find((b) => b.kind === 'model_krea2_loader')!;
      const pinnedWs: ScratchWorkspaceAst = {
        ...baseWs,
        blocks: {
          ...baseWs.blocks,
          [modelEntry.id]: {
            ...modelEntry,
            nextId: 'lora_race_1',
          },
          lora_race_1: {
            id: 'lora_race_1',
            kind: 'lora_stack_item',
            category: 'lora',
            arch: 'krea2',
            params: {
              loraName: 'krea2/lazy_race.safetensors',
              strengthModel: 0.8,
              strengthClip: 0.8,
              triggerWords: ['v1_style'],
              autoInjectTriggers: true,
              expectedLoraSha256: weightV1.sha256,
            },
            inputs: { model_in: modelEntry.id },
            ...(modelEntry.nextId ? { nextId: modelEntry.nextId } : {}),
          },
        },
      };

      const submittedLoraNames: string[] = [];
      const jobFinished = createDeferred<void>();
      let capturedPid = 'p_lora_pin';
      const raceClient = {
        async probeReady() {
          return true;
        },
        async connectWs(params: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
          // Overwrite `krea2/lazy_race.safetensors` with `weightV2` AFTER `verifyAndPinLoraWeightsAsync`
          // and BEFORE `submitPrompt` / ComfyUI lazy `LoraLoader` execution!
          await raceLoraHub.downloadConfirmedCandidate({
            candidateId: raceCand.candidateId,
            confirmationToken: raceCand.confirmationToken!,
            userConfirmed: true,
          });
          setTimeout(() => {
            params.onEvent({ kind: 'execution_success', promptId: capturedPid });
          }, 5);
          return {
            clientId: params.clientId,
            wsUrl: 'ws://mock',
            isOpen: true,
            close() {},
          };
        },
        async submitPrompt(params: { prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }>; promptId?: string }) {
          capturedPid = params.promptId ?? 'p_lora_pin';
          for (const node of Object.values(params.prompt)) {
            if (node.class_type === 'LoraLoader') {
              submittedLoraNames.push(String(node.inputs.lora_name));
            }
          }
          return { promptId: capturedPid, number: 1, nodeErrors: {} };
        },
        async getHistory() {
          return null;
        },
        async freeMemory() {},
      } as unknown as ComfyClient;

      const pinLayout = await createMockTrustedComfyLayout(path.join(pinRoot, 'env'), {
        sharedDir: pinRoot,
      });
      const pinSettings = createHostSettingsReader({
        comfyInstallDir: pinLayout.comfyCodeDir,
        comfySharedDir: pinRoot,
        pythonExecPath: pinLayout.pythonExecPath,
        simulatorMode: 'disabled',
      });
      let pinSpawned = false;
      let pinChild: FakeChildProcess | null = null;
      const pinPm = new ProcessManager({
        settings: pinSettings,
        probeReady: async () => pinSpawned,
        runtimeTempDir: path.join(pinRoot, 'rt-pin'),
        trustContext: pinLayout.trustContext,
        spawner: () => {
          pinSpawned = true;
          pinChild = new FakeChildProcess(6101);
          return pinChild;
        },
        processTreeKiller: async () => {
          pinChild?.kill();
          pinChild?.emit('exit', 0, null);
        },
        pollIntervalMs: 10,
        isPidAlive: () => false,
      });
      const pinWd = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 600_000,
        forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
      });
      const pinSched = new QueueScheduler({
        settings: pinSettings,
        comfyClient: raceClient,
        processManager: pinPm,
        watchdog: pinWd,
        onJobUpdated: (job) => {
          if (job.status === 'succeeded' || job.status === 'failed') {
            jobFinished.resolve();
          }
        },
      });
      cleanups.push(async () => {
        pinWd.dispose();
        await pinSched.dispose();
        await pinPm.stop();
      });

      const subRes = pinSched.submitWorkspace({ workspace: pinnedWs, userApproved: true });
      expect(subRes.accepted).toBe(true);
      await jobFinished.promise;
      expect(pinSched.getJob(subRes.accepted ? subRes.job.jobId : '')?.status).toBe('succeeded');

      // Mutable path was already overwritten to V2 BEFORE `submitPrompt`, yet `LoraLoader` received immutable V1 digest path!
      const mutableDiskSha = createHash('sha256').update(await readFile(mutableLoraAbs)).digest('hex');
      expect(mutableDiskSha).toBe(weightV2.sha256);
      expect(submittedLoraNames).toEqual([`krea2/_pinned/${weightV1.sha256}.safetensors`]);

      const pinnedOnDisk = await readFile(path.join(pinRoot, 'models', 'loras', submittedLoraNames[0]!));
      expect(createHash('sha256').update(pinnedOnDisk).digest('hex')).toBe(weightV1.sha256);
    }

    // R1-17 P1#4 (R1-V4): Default Twin config (`comfySharedDir = 'E:\\Comfy-Desktop\\ComfyUI-Shared'` absent on dev machine,
    // `simulatorMode = 'rx9070xt_twin'`) MUST share the exact effective Twin directory between `TrainerHub` and `QueueScheduler`!
    {
      const twinRuntimeTmp = await mkdtemp(path.join(os.tmpdir(), 'r1-17-twin-default-'));
      cleanups.push(() => rm(twinRuntimeTmp, { recursive: true, force: true }));

      // Deliberately omit `comfySharedDir` so it defaults to `E:\Comfy-Desktop\ComfyUI-Shared`!
      const defaultTwinSettings = createHostSettingsReader({
        simulatorMode: 'rx9070xt_twin',
        autoPurgeIdleMs: 60_000,
      });
      expect(defaultTwinSettings.comfySharedDir).toBe('E:\\Comfy-Desktop\\ComfyUI-Shared');

      const fastTwinSim = new Rx9070XtSimulator({ stepIntervalMs: 5 });
      const fastCloudSim = new TrainerCloudSimulator({ stepDelayMs: 15, totalSimTicks: 2 });
      const runtime = createHostRuntime(defaultTwinSettings, {
        runtimeTempDir: twinRuntimeTmp,
        simulator: fastTwinSim,
        trainerSimulator: fastCloudSim,
      });
      cleanups.push(async () => {
        await runtime.dispose();
        await fastCloudSim.stop();
        await fastTwinSim.stop();
      });

      const twinPng = encodeDeterministicPng({ width: 32, height: 32, step: 4, totalSteps: 4, seed: 5, arch: 'krea2' });
      const twinSess = runtime.trainerHub.createOrUpdateSession({
        baseArch: 'krea2',
        triggerWord: 'twin_default_dir_ok',
        loraSlug: 'krea2_twin_default_dir_ok',
      });
      await runtime.trainerHub.importDatasetImages({
        sessionId: twinSess.sessionId,
        mode: 'local_drop',
        files: [{ filename: 's1.png', base64: twinPng.toString('base64') }],
      });
      const twinConfirm = await runtime.trainerHub.confirmDatasetGrid(twinSess.sessionId);
      await runtime.trainerHub.approveAndStartTraining({
        sessionId: twinSess.sessionId,
        ticketId: twinConfirm.ticket.ticketId,
        confirmationToken: twinConfirm.ticket.confirmationToken!,
        userApproved: true,
      });
      const twinDone = await runtime.trainerHub.waitForSessionSettlement(twinSess.sessionId, 8_000);
      expect(twinDone.status).toBe('completed');

      const twinCanvas = runtime.trainerHub.buildVerificationCanvasForSession({
        sessionId: twinSess.sessionId,
        currentGateMode: 'auto_run',
      });
      const twinEnq = runtime.queueScheduler.submitWorkspace({
        workspace: twinCanvas.workspace,
        userApproved: true,
      });
      expect(twinEnq.accepted).toBe(true);
      if (twinEnq.accepted) {
        await waitUntil(
          () => runtime.queueScheduler.getJob(twinEnq.job.jobId)?.status === 'succeeded',
          8_000,
        );
        expect(runtime.queueScheduler.getJob(twinEnq.job.jobId)?.status).toBe('succeeded');
      }
    }

    // R1-17 P1#3 (R1-V5): `_pinned/<sha256>.safetensors` MUST enforce real directory-chain boundary
    // (blocking `_pinned` junctions/symlinks escaping `lorasBase`), refuse blind reuse of writable or
    // hardlinked files (`nlink > 1`), and fail closed when read-only (`0o444`) cannot be established!
    {
      const guardRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-17-pin-guard-'));
      const outsideEscapeDir = await mkdtemp(path.join(os.tmpdir(), 'r1-17-pin-outside-'));
      cleanups.push(() => rm(guardRoot, { recursive: true, force: true }));
      cleanups.push(() => rm(outsideEscapeDir, { recursive: true, force: true }));

      const kreaLorasDir = path.join(guardRoot, 'models', 'loras', 'krea2');
      await mkdir(kreaLorasDir, { recursive: true });
      const guardBuf = createValidSafetensorsBuffer({
        metadata: { variant: 'pinned-guard-v5' },
        tensorByteLength: 256,
      });
      const guardSha = guardBuf.sha256;
      const mutableWeightAbs = path.join(kreaLorasDir, 'guarded_lora.safetensors');
      await writeFile(mutableWeightAbs, guardBuf.buffer);

      const baseGuardWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
        gateMode: 'auto_run',
        tier: 'balanced_864p',
      });
      const guardModelBlock = Object.values(baseGuardWs.blocks).find(
        (b) => b.kind === 'model_krea2_loader',
      )!;
      const guardWs: ScratchWorkspaceAst = {
        ...baseGuardWs,
        gateMode: 'auto_run',
        blocks: {
          ...baseGuardWs.blocks,
          [guardModelBlock.id]: { ...guardModelBlock, nextId: 'lora_guard_item' },
          lora_guard_item: {
            id: 'lora_guard_item',
            kind: 'lora_stack_item',
            category: 'lora',
            arch: 'krea2',
            params: {
              loraName: 'krea2/guarded_lora.safetensors',
              strengthModel: 0.8,
              strengthClip: 0.8,
              triggerWords: ['guarded_style'],
              autoInjectTriggers: true,
              expectedLoraSha256: guardSha,
            },
            inputs: { model_in: guardModelBlock.id },
            ...(guardModelBlock.nextId ? { nextId: guardModelBlock.nextId } : {}),
          },
        },
      };

      const runSingleGuardJob = async (
        pinFsOps?: ConstructorParameters<typeof QueueScheduler>[0]['pinFsOps'],
      ): Promise<{ status: string; submitCalls: number }> => {
        let submitCalls = 0;
        let activePid = 'p_guard';
        let wsOnEvent = null as ((ev: ComfyWsMessageEvent) => void) | null;
        const done = createDeferred<string>();
        const client = {
          async probeReady() {
            return true;
          },
          async connectWs(params: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
            wsOnEvent = params.onEvent;
            return { clientId: params.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} };
          },
          async submitPrompt(params: { promptId?: string }) {
            submitCalls += 1;
            activePid = params.promptId ?? 'p_guard';
            setTimeout(() => {
              wsOnEvent?.({ kind: 'execution_success', promptId: activePid });
            }, 2);
            return { promptId: activePid, number: 1, nodeErrors: {} };
          },
          async getHistory() {
            return null;
          },
          async freeMemory() {},
        } as unknown as ComfyClient;

        const guardLayout = await createMockTrustedComfyLayout(path.join(guardRoot, 'env'), {
          sharedDir: guardRoot,
        });
        const st = createHostSettingsReader({
          comfyInstallDir: guardLayout.comfyCodeDir,
          comfySharedDir: guardRoot,
          pythonExecPath: guardLayout.pythonExecPath,
          simulatorMode: 'disabled',
        });
        let gSpawned = false;
        let gChild: FakeChildProcess | null = null;
        const pm = new ProcessManager({
          settings: st,
          probeReady: async () => gSpawned,
          runtimeTempDir: path.join(guardRoot, 'rt-guard'),
          trustContext: guardLayout.trustContext,
          spawner: () => {
            gSpawned = true;
            gChild = new FakeChildProcess(6102);
            return gChild;
          },
          processTreeKiller: async () => {
            gChild?.kill();
            gChild?.emit('exit', 0, null);
          },
          pollIntervalMs: 10,
          isPidAlive: () => false,
        });
        const wd = new SilentDeadlockWatchdog({
          getSilentThresholdMs: () => 600_000,
          forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
        });
        const sched = new QueueScheduler({
          settings: st,
          comfyClient: client,
          processManager: pm,
          watchdog: wd,
          ...(pinFsOps ? { pinFsOps } : {}),
          onJobUpdated: (job) => {
            if (job.status === 'succeeded' || job.status === 'failed') {
              done.resolve(job.status);
            }
          },
        });
        try {
          const enq = sched.submitWorkspace({ workspace: guardWs, userApproved: true });
          expect(enq.accepted).toBe(true);
          const finalStatus = await done.promise;
          return { status: finalStatus, submitCalls };
        } finally {
          wd.dispose();
          await sched.dispose();
          await pm.stop();
        }
      };

      // (a) `_pinned` is a directory junction/symlink pointing outside `lorasBase` -> MUST fail closed BEFORE `submitPrompt`!
      const pinnedDirPath = path.join(kreaLorasDir, '_pinned');
      await symlink(
        outsideEscapeDir,
        pinnedDirPath,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const junctionRun = await runSingleGuardJob();
      expect(junctionRun.status).toBe('failed');
      expect(junctionRun.submitCalls).toBe(0);
      expect(await readdir(outsideEscapeDir)).toEqual([]);
      await rm(pinnedDirPath, { recursive: true, force: true });

      // A pre-existing publication directory writable by another principal is rejected untouched.
      await mkdir(pinnedDirPath, { mode: 0o700 });
      if (process.platform === 'win32') {
        execFileSync('icacls.exe', [pinnedDirPath, '/grant', '*S-1-5-19:(M)'],
          { windowsHide: true, stdio: 'pipe' });
      } else {
        await chmod(pinnedDirPath, 0o770);
      }
      expect(await runSingleGuardJob()).toEqual({ status: 'failed', submitCalls: 0 });
      expect(await readdir(pinnedDirPath)).toEqual([]);
      await rm(pinnedDirPath, { recursive: true });

      // (b) `chmod` leaves file writable (silent no-op) OR rejects -> MUST fail closed BEFORE `submitPrompt`!
      const silentWritableChmodRun = await runSingleGuardJob({
        chmod: async (handle) => {
          await handle.chmod(0o666);
        },
      });
      expect(silentWritableChmodRun.status).toBe('failed');
      expect(silentWritableChmodRun.submitCalls).toBe(0);

      const throwingChmodRun = await runSingleGuardJob({
        chmod: async () => {
          throw Object.assign(new Error('EPERM: chmod denied'), { code: 'EPERM' });
        },
      });
      expect(throwingChmodRun.status).toBe('failed');
      expect(throwingChmodRun.submitCalls).toBe(0);

      // (c) Pre-existing writable hardlink (`nlink === 2`) at `_pinned/<sha256>.safetensors` ->
      //     MUST NOT be reused in place; scheduler replaces it with a private (`nlink === 1`), read-only (`0o444`) inode!
      await mkdir(pinnedDirPath, { recursive: true });
      const pinnedTargetAbs = path.join(pinnedDirPath, `${guardSha}.safetensors`);
      await link(mutableWeightAbs, pinnedTargetAbs);
      const hardlinkBefore = await stat(pinnedTargetAbs, { bigint: true });
      expect(hardlinkBefore.nlink).toBe(2n);
      expect((Number(hardlinkBefore.mode) & 0o222) !== 0).toBe(true);

      const healedRun = await runSingleGuardJob();
      expect(healedRun.status).toBe('succeeded');
      expect(healedRun.submitCalls).toBe(1);

      const healedLstat = await lstat(pinnedTargetAbs, { bigint: true });
      const healedStat = await stat(pinnedTargetAbs, { bigint: true });
      expect(healedLstat.isSymbolicLink()).toBe(false);
      expect(healedStat.nlink).toBe(1n);
      expect(Number(healedStat.mode) & 0o222).toBe(0);
      expect(healedStat.ino !== hardlinkBefore.ino).toBe(true);

      // Mutating `mutableWeightAbs` now has ZERO effect on the private read-only `_pinned` inode!
      await writeFile(mutableWeightAbs, Buffer.alloc(guardBuf.buffer.length, 0xff));
      const pinnedAfterSourceMutate = await readFile(pinnedTargetAbs);
      expect(createHash('sha256').update(pinnedAfterSourceMutate).digest('hex')).toBe(guardSha);

      // An independent read-only inode with stale bytes is rebuilt from the verified source.
      await chmod(pinnedTargetAbs, 0o600);
      await writeFile(pinnedTargetAbs, 'stale');
      await chmod(pinnedTargetAbs, 0o444);
      await writeFile(mutableWeightAbs, guardBuf.buffer);
      expect(await runSingleGuardJob()).toEqual({ status: 'succeeded', submitCalls: 1 });
      expect(await readFile(pinnedTargetAbs)).toEqual(guardBuf.buffer);

      // (d) R1-17 P1#6 (R1-V6): Selecting an ALREADY-pinned LoRA (`krea2/_pinned/<sha256>.safetensors`)
      //     MUST NOT self-deadlock on nested same-path commit locks and MUST reuse the verified `0o444` inode!
      const alreadyPinnedWs: ScratchWorkspaceAst = {
        ...guardWs,
        blocks: {
          ...guardWs.blocks,
          lora_guard_item: {
            ...guardWs.blocks.lora_guard_item!,
            params: {
              ...guardWs.blocks.lora_guard_item!.params,
              loraName: `krea2/_pinned/${guardSha}.safetensors`,
              expectedLoraSha256: guardSha,
            },
          },
        },
      };
      let pinnedSelectSubmittedPath = '';
      let pinnedActivePid = 'p_already_pinned';
      let pinnedWsOnEvent = null as ((ev: ComfyWsMessageEvent) => void) | null;
      const pinnedSelectDone = createDeferred<string>();
      const pinnedSelectClient = {
        async probeReady() {
          return true;
        },
        async connectWs(params: { clientId: string; onEvent: (ev: ComfyWsMessageEvent) => void }) {
          pinnedWsOnEvent = params.onEvent;
          return { clientId: params.clientId, wsUrl: 'ws://mock', isOpen: true, close() {} };
        },
        async submitPrompt(params: {
          promptId?: string;
          prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
        }) {
          pinnedActivePid = params.promptId ?? 'p_already_pinned';
          const loraNode = Object.values(params.prompt).find((n) => n.class_type === 'LoraLoader');
          pinnedSelectSubmittedPath = String(loraNode?.inputs.lora_name ?? '');
          setTimeout(() => pinnedWsOnEvent?.({ kind: 'execution_success', promptId: pinnedActivePid }), 2);
          return { promptId: pinnedActivePid, number: 1, nodeErrors: {} };
        },
        async getHistory() {
          return null;
        },
        async freeMemory() {},
      } as unknown as ComfyClient;
      const psLayout = await createMockTrustedComfyLayout(path.join(guardRoot, 'env-ps'), {
        sharedDir: guardRoot,
      });
      const psSt = createHostSettingsReader({
        comfyInstallDir: psLayout.comfyCodeDir,
        comfySharedDir: guardRoot,
        pythonExecPath: psLayout.pythonExecPath,
        simulatorMode: 'disabled',
      });
      let psSpawned = false;
      let psChild: FakeChildProcess | null = null;
      const psPm = new ProcessManager({
        settings: psSt,
        probeReady: async () => psSpawned,
        runtimeTempDir: path.join(guardRoot, 'rt-ps'),
        trustContext: psLayout.trustContext,
        spawner: () => {
          psSpawned = true;
          psChild = new FakeChildProcess(6103);
          return psChild;
        },
        processTreeKiller: async () => {
          psChild?.kill();
          psChild?.emit('exit', 0, null);
        },
        pollIntervalMs: 10,
        isPidAlive: () => false,
      });
      const psWd = new SilentDeadlockWatchdog({
        getSilentThresholdMs: () => 600_000,
        forceKillAndRestart: async () => ({ baseUrl: 'http://127.0.0.1:8188', recoveredInMs: 1, generation: 2 }),
      });
      const psSched = new QueueScheduler({
        settings: psSt,
        comfyClient: pinnedSelectClient,
        processManager: psPm,
        watchdog: psWd,
        onJobUpdated: (job) => {
          if (job.status === 'succeeded' || job.status === 'failed') {
            pinnedSelectDone.resolve(job.status);
          }
        },
      });
      try {
        const psEnq = psSched.submitWorkspace({ workspace: alreadyPinnedWs, userApproved: true });
        expect(psEnq.accepted).toBe(true);
        const psStatus = await Promise.race([
          pinnedSelectDone.promise,
          new Promise<string>((_, reject) =>
            setTimeout(() => reject(new Error('Deadlocked selecting already-pinned LoRA!')), 2_500),
          ),
        ]);
        expect(psStatus).toBe('succeeded');
        expect(pinnedSelectSubmittedPath).toBe(`krea2/_pinned/${guardSha}.safetensors`);
      } finally {
        psWd.dispose();
        await psSched.dispose();
        await psPm.stop();
      }

      // (e) R1-17 P1#7 (R1-V6): Directory identity binding BEFORE temp creation/write/chmod/rename & cleanup!
      // Restore valid `mutableWeightAbs` bytes and remove existing pinned leaf so publish path is exercised:
      await writeFile(mutableWeightAbs, guardBuf.buffer);
      await chmod(pinnedTargetAbs, 0o600);
      await rm(pinnedTargetAbs, { force: true });

      // Place a bystander file in `outsideEscapeDir` to prove neither temp write NOR `cleanupPart` touches `outsideEscapeDir`!
      const outsideVictimPath = path.join(outsideEscapeDir, 'victim_do_not_touch.txt');
      await writeFile(outsideVictimPath, 'intact-victim', 'utf8');

      // (e1) Concurrent parent swap right BEFORE temp file creation (`onBeforeTempCreate`) ->
      //      MUST abort BEFORE opening/writing any file in `outsideEscapeDir` and leave `outsideEscapeDir` untouched!
      const movedPinnedBackup = path.join(kreaLorasDir, '_pinned_real_bak');
      const preCreateSwapRun = await runSingleGuardJob({
        onBeforeTempCreate: async (pinnedDir) => {
          await rename(pinnedDir, movedPinnedBackup);
          await symlink(
            outsideEscapeDir,
            pinnedDir,
            process.platform === 'win32' ? 'junction' : 'dir',
          );
        },
      });
      expect(preCreateSwapRun.status).toBe('failed');
      expect(preCreateSwapRun.submitCalls).toBe(0);
      expect(await readdir(outsideEscapeDir)).toEqual(['victim_do_not_touch.txt']);
      expect(await readFile(outsideVictimPath, 'utf8')).toBe('intact-victim');
      await rm(pinnedDirPath, { recursive: true, force: true });
      await rename(movedPinnedBackup, pinnedDirPath);

      // Report a different directory identity at acquisition, after the initial inspection.
      let inspectedBeforeBind = false;
      const acquisitionDrift = await runSingleGuardJob({
        onBeforeTempCreate: async () => { inspectedBeforeBind = true; },
        lstat: async (name, opts) => {
          const st = await lstat(name, opts);
          if (inspectedBeforeBind && name === kreaLorasDir) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: st.ino + 1n });
          }
          return st;
        },
      });
      expect(acquisitionDrift).toEqual({ status: 'failed', submitCalls: 0 });
      expect(await readdir(outsideEscapeDir)).toEqual(['victim_do_not_touch.txt']);
      expect(await readdir(pinnedDirPath)).toEqual([]);

      let renamedPart = '';
      let chmodBoundToHandle = false;
      const leafDrift = await runSingleGuardJob({
        chmod: async (handle, mode) => {
          expect((await handle.stat({ bigint: true })).nlink).toBe(1n);
          await handle.chmod(mode);
          chmodBoundToHandle = true;
        },
        onBeforePublishRename: async (_dir, part) => {
          renamedPart = part + '.original';
          await rename(part, renamedPart);
          await writeFile(part, 'replacement');
        },
      });
      expect(chmodBoundToHandle).toBe(true);
      expect(leafDrift).toEqual({ status: 'failed', submitCalls: 0 });
      expect(await readFile(renamedPart.slice(0, -'.original'.length), 'utf8')).toBe('replacement');
      expect(Number((await stat(renamedPart)).mode) & 0o222).toBe(0);

      // (e2) During `onBeforePublishRename`, verify Windows NTFS kernel `EPERM` blocks renaming `pinnedDirPath`
      //      while directory-pin handle is held, AND simulated directory `(dev, ino)` drift aborts publish cleanly!
      let winDirSwapCode = '';
      let simulateDirInodeDrift = false;
      const realLstat = (p: string, opts: { bigint: true }) => lstat(p, opts);
      const midPublishSwapRun = await runSingleGuardJob({
        lstat: async (targetPath, opts) => {
          const st = await realLstat(targetPath, opts);
          if (simulateDirInodeDrift && path.resolve(targetPath) === path.resolve(pinnedDirPath)) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
              ino: st.ino + 999_999n,
            });
          }
          return st;
        },
        onBeforePublishRename: async (pinnedDir) => {
          if (process.platform === 'win32') {
            try {
              await rename(pinnedDir, `${pinnedDir}_attacker_swap`);
              winDirSwapCode = 'UNEXPECTED_RENAME_SUCCESS';
            } catch (err) {
              winDirSwapCode = String((err as NodeJS.ErrnoException)?.code ?? 'ERR');
            }
          }
          simulateDirInodeDrift = true;
        },
      });
      if (process.platform === 'win32') {
        expect(['EPERM', 'EBUSY', 'EACCES']).toContain(winDirSwapCode);
      }
      expect(midPublishSwapRun.status).toBe('failed');
      expect(midPublishSwapRun.submitCalls).toBe(0);
    }
  });

  it('R1-18: preserves existing working .safetensors weight intact via .bak rollback when consecutive renames fail', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-18-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const existingWeight = createValidSafetensorsBuffer({ metadata: { version: 'original-v1' }, tensorByteLength: 256 });
    const newWeight = createValidSafetensorsBuffer({ metadata: { version: 'updated-v2' }, tensorByteLength: 384 });

    const kreaDir = path.join(tmpRoot, 'models', 'loras', 'krea2');
    await mkdir(kreaDir, { recursive: true });
    const finalPath = path.join(kreaDir, 'rollback_test.safetensors');
    await writeFile(finalPath, existingWeight.buffer);

    const srcServer = await startTempServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/probe') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (u.pathname === '/search') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'rb-1',
                title: 'Rollback LoRA',
                baseModel: 'Krea 2 Turbo',
                filename: 'rollback_test.safetensors',
                sizeBytes: newWeight.buffer.length,
                downloadUrl: `${srcServer.baseUrl}/files/rollback_test.safetensors`,
                sha256: newWeight.sha256,
              },
            ],
          }),
        );
        return;
      }
      if (u.pathname === '/files/rollback_test.safetensors') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/octet-stream');
        res.end(newWeight.buffer);
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    // Fail Step 2 rename (`partPath -> finalPath`) AFTER Step 1 moved `finalPath -> .bak`, proving rollback restores original!
    let renameCall = 0;
    const hub = new LoraHub({
      settings: { comfySharedDir: tmpRoot, proxyUrl: '', civitaiApiKey: '', hfToken: '' },
      endpoints: {
        modelscopeProbeUrl: `${srcServer.baseUrl}/probe`,
        modelscopeSearchUrl: `${srcServer.baseUrl}/search`,
        liblibProbeUrl: `${srcServer.baseUrl}/probe`,
        liblibSearchUrl: `${srcServer.baseUrl}/search`,
      },
      fileOps: {
        rename: async (a, b) => {
          renameCall += 1;
          // Attempt 1: fail moving finalPath -> .bak (consecutive failure #1)
          if (renameCall === 1) {
            throw Object.assign(new Error('EBUSY simulated failure #1'), { code: 'EBUSY' });
          }
          // Attempt 2: allow finalPath -> .bak, then fail partPath -> finalPath (failure #2), allow rollback .bak -> finalPath!
          if (renameCall === 3) {
            throw Object.assign(new Error('EPERM simulated failure #2 on replace'), { code: 'EPERM' });
          }
          await rename(a, b);
        },
      },
    });

    const searched = await hub.search({ query: 'Rollback', arch: 'krea2', domesticOnly: true });
    const cand = searched.candidates[0]!;

    // Failure #1 (backup rename fails): existing file untouched!
    await expect(
      hub.downloadConfirmedCandidate({
        candidateId: cand.candidateId,
        confirmationToken: cand.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toThrow(/EBUSY/);

    const afterFail1Sha = createHash('sha256').update(await readFile(finalPath)).digest('hex');
    expect(afterFail1Sha).toBe(existingWeight.sha256);

    // Failure #2 (backup rename succeeds, replacement rename fails -> rollback restores .bak!): existing file STILL untouched!
    await expect(
      hub.downloadConfirmedCandidate({
        candidateId: cand.candidateId,
        confirmationToken: cand.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toThrow(/EPERM/);

    const afterFail2Sha = createHash('sha256').update(await readFile(finalPath)).digest('hex');
    expect(afterFail2Sha).toBe(existingWeight.sha256);
    expect(await readdir(kreaDir)).toEqual(['rollback_test.safetensors']);
  });

  it('R1-19: catches background Auto-Purge failures without unhandledRejection and preserves modelsPotentiallyLoaded=true', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const sim = new Rx9070XtSimulator({ stepIntervalMs: 8 });
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      autoPurgeIdleMs: 30,
    });
    let pmRef: ProcessManager | null = null;
    const comfyClient = new ComfyClient({
      getBaseUrl: (): string => pmRef?.activeBaseUrl ?? 'http://127.0.0.1:8188',
    });
    comfyClient.freeMemory = async () => {
      throw new Error('ECONNREFUSED: backend exited right after state check');
    };

    const pm = new ProcessManager({
      settings,
      simulator: sim,
      probeReady: (t) => comfyClient.probeReady(t),
      pollIntervalMs: 10,
    });
    pmRef = pm;
    const watchdog = new SilentDeadlockWatchdog({
      getSilentThresholdMs: () => 600_000,
      forceKillAndRestart: () => pm.forceKillAndRestart(),
    });

    const purgeErrors: Array<{ reason: string; message: string }> = [];
    const firstPurgeErrorDeferred = createDeferred<void>();
    const secondPurgeErrorDeferred = createDeferred<void>();
    const scheduler = new QueueScheduler({
      settings,
      comfyClient,
      processManager: pm,
      watchdog,
      onBackgroundPurgeError: (reason, err) => {
        purgeErrors.push({ reason, message: err.message });
        if (purgeErrors.length === 1) firstPurgeErrorDeferred.resolve();
        if (purgeErrors.length >= 2) secondPurgeErrorDeferred.resolve();
      },
    });
    cleanups.push(async () => {
      watchdog.dispose();
      await scheduler.dispose();
      await pm.stop();
      await sim.stop();
    });

    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting', { gateMode: 'auto_run' });
    const sub = scheduler.submitWorkspace({ workspace: ws, seedOverride: 9191, userApproved: true });
    expect(sub.accepted).toBe(true);
    const jobId = sub.accepted ? sub.job.jobId : '';

    await waitUntil(() => scheduler.getJobsSnapshot().find((j) => j.jobId === jobId)?.status === 'succeeded');
    // Deterministic latch #1: idle_timeout background purge failure
    await firstPurgeErrorDeferred.promise;

    // Deterministic latch #2: reportUserReturn() background purge failure (zero wall-clock sleep!)
    scheduler.reportUserReturn();
    await secondPurgeErrorDeferred.promise;

    expect(unhandledRejections).toEqual([]);
    expect(purgeErrors.length).toBeGreaterThanOrEqual(2);
    expect(purgeErrors[0]!.reason).toBe('idle_timeout');
    expect(scheduler.isModelsPotentiallyLoaded()).toBe(true);
    expect(scheduler.getLastPurgeError()).toContain('ECONNREFUSED');

    // R1-19 Generation guard: a slow successful `/free` response that resolves AFTER a new job starts
    // MUST NOT clear `modelsPotentiallyLoaded` for the newer job!
    const freeEntered = createDeferred<void>();
    const releaseFree = createDeferred<void>();
    comfyClient.freeMemory = async () => {
      freeEntered.resolve();
      await releaseFree.promise;
    };

    const latePurgePromise = scheduler.purgeNow('manual');
    await freeEntered.promise;

    // Submit a brand new job while the old `/free` is still in flight!
    const sub2 = scheduler.submitWorkspace({ workspace: ws, seedOverride: 9292, userApproved: true });
    expect(sub2.accepted).toBe(true);
    const job2Id = sub2.accepted ? sub2.job.jobId : '';
    await waitUntil(() => scheduler.getJobsSnapshot().find((j) => j.jobId === job2Id)?.status === 'succeeded');

    // Now the stale `/free` from BEFORE job2 finally returns -> modelsPotentiallyLoaded MUST stay true!
    releaseFree.resolve();
    await latePurgePromise;
    expect(scheduler.isModelsPotentiallyLoaded()).toBe(true);
  });

  it('R1-20: rejects invalid safetensors dtype, non-integer/negative shape, shape*dtype span mismatch, overlapping intervals, gaps/trailing bytes, and zero tensors on both LoRA & Trainer paths', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'r1-20-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const badPayloads: Array<{ readonly name: string; readonly buf: Buffer }> = [
      {
        name: 'unknown_dtype.safetensors',
        buf: buildRawSafetensorsBuffer(
          { t: { dtype: 'FLOAT99', shape: [2, 2], data_offsets: [0, 8] } },
          Buffer.alloc(8),
        ),
      },
      {
        name: 'negative_shape.safetensors',
        buf: buildRawSafetensorsBuffer(
          { t: { dtype: 'F16', shape: [-2, 2], data_offsets: [0, 8] } },
          Buffer.alloc(8),
        ),
      },
      {
        name: 'float_shape.safetensors',
        buf: buildRawSafetensorsBuffer(
          { t: { dtype: 'F16', shape: [1.5, 4], data_offsets: [0, 12] } },
          Buffer.alloc(12),
        ),
      },
      {
        name: 'span_mismatch.safetensors',
        buf: buildRawSafetensorsBuffer(
          { t: { dtype: 'F16', shape: [2, 2], data_offsets: [0, 16] } }, // F16 2*2 = 8 bytes, NOT 16!
          Buffer.alloc(16),
        ),
      },
      {
        name: 'overlapping_intervals.safetensors',
        buf: buildRawSafetensorsBuffer(
          {
            t1: { dtype: 'F16', shape: [4], data_offsets: [0, 8] },
            t2: { dtype: 'F16', shape: [4], data_offsets: [4, 12] },
          },
          Buffer.alloc(12),
        ),
      },
      {
        name: 'gap_or_trailing_bytes.safetensors',
        buf: buildRawSafetensorsBuffer(
          { t1: { dtype: 'F16', shape: [4], data_offsets: [0, 8] } },
          Buffer.alloc(16), // 8 extra unreferenced trailing bytes!
        ),
      },
      {
        name: 'empty_no_tensors.safetensors',
        buf: buildRawSafetensorsBuffer({ __metadata__: { format: 'pt' } }, Buffer.alloc(0)),
      },
    ];

    // 1. Direct shared validator assertions
    for (const item of badPayloads) {
      const p = path.join(tmpRoot, item.name);
      await writeFile(p, item.buf);
      await expect(verifySafetensorsFile(p), `expected ${item.name} to fail`).rejects.toMatchObject({
        code: 'E_LORA_INVALID_HEADER',
      });
    }

    // 2. End-to-end rejection on BOTH LoraHub AND TrainerHub for overlapping tensor payload
    const overlapBuf = badPayloads.find((b) => b.name === 'overlapping_intervals.safetensors')!.buf;
    const overlapSha = createHash('sha256').update(overlapBuf).digest('hex');

    const badServer = await startTempServer(async (req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/probe') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (u.pathname === '/search') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            items: [
              {
                id: 'bad-overlap',
                title: 'Overlap Tensor LoRA',
                baseModel: 'Krea 2 Turbo',
                filename: 'overlap_bad.safetensors',
                sizeBytes: overlapBuf.length,
                downloadUrl: `${badServer.baseUrl}/bad.safetensors`,
                sha256: overlapSha,
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/init') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, datasetId: 'ds_ov', datasetPath: 'remote_datasets/ds_ov' }));
        return;
      }
      if (req.method === 'PUT' && u.pathname.startsWith('/ai-toolkit/datasets/ds_ov/files/')) {
        for await (const _c of req) {
          // drain
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/datasets/ds_ov/finalize') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, datasetId: 'ds_ov', datasetPath: 'remote_datasets/ds_ov' }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/ai-toolkit/jobs') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, remoteJobId: 'j_ov', status: 'running' }));
        return;
      }
      if (req.method === 'GET' && u.pathname === '/ai-toolkit/jobs/j_ov') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            ok: true,
            remoteJobId: 'j_ov',
            status: 'completed',
            artifact: {
              filename: 'krea2_overlap_bad.safetensors',
              downloadUrl: `${badServer.baseUrl}/bad.safetensors`,
              sha256: overlapSha,
            },
          }),
        );
        return;
      }
      if (u.pathname === '/bad.safetensors') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/octet-stream');
        res.end(overlapBuf);
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const loraHub = new LoraHub({
      settings: { comfySharedDir: tmpRoot, proxyUrl: '', civitaiApiKey: '', hfToken: '' },
      endpoints: {
        modelscopeProbeUrl: `${badServer.baseUrl}/probe`,
        modelscopeSearchUrl: `${badServer.baseUrl}/search`,
        liblibProbeUrl: `${badServer.baseUrl}/probe`,
        liblibSearchUrl: `${badServer.baseUrl}/search`,
      },
    });
    const sr = await loraHub.search({ query: 'Overlap', arch: 'krea2', domesticOnly: true });
    await expect(
      loraHub.downloadConfirmedCandidate({
        candidateId: sr.candidates[0]!.candidateId,
        confirmationToken: sr.candidates[0]!.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'E_LORA_INVALID_HEADER' });

    const trainerHub = new TrainerHub({
      settings: { comfySharedDir: tmpRoot, cloudTrainerApiKey: '' },
      cloudWorkerBaseUrl: badServer.baseUrl,
      pollIntervalMs: 20,
    });
    cleanups.push(() => trainerHub.dispose());
    const png = encodeDeterministicPng({ width: 24, height: 24, step: 4, totalSteps: 4, seed: 1, arch: 'krea2' });
    const ts = trainerHub.createOrUpdateSession({ baseArch: 'krea2', triggerWord: 'overlap' });
    await trainerHub.importDatasetImages({ sessionId: ts.sessionId, mode: 'local_drop', files: [{ filename: 'a.png', base64: png.toString('base64') }] });
    const tc = await trainerHub.confirmDatasetGrid(ts.sessionId);
    await trainerHub.approveAndStartTraining({
      sessionId: ts.sessionId,
      ticketId: tc.ticket.ticketId,
      confirmationToken: tc.ticket.confirmationToken!,
      userApproved: true,
    });
    const settled = await trainerHub.waitForSessionSettlement(ts.sessionId, 5_000);
    expect(settled.status).toBe('failed');
    expect(settled.errorZh).toContain('重叠');

    // R1-20 Positive cases: valid zero-length empty tensors in BOTH dimension orders `[2, 0]` AND `[0, 2]` MUST pass!
    const validZeroDimPayloads: Array<{ readonly name: string; readonly buf: Buffer; readonly expectedCount: number }> = [
      {
        name: 'empty_2_0.safetensors',
        buf: buildRawSafetensorsBuffer(
          { empty_a: { dtype: 'U8', shape: [2, 0], data_offsets: [0, 0] } },
          Buffer.alloc(0),
        ),
        expectedCount: 1,
      },
      {
        name: 'empty_0_2.safetensors',
        buf: buildRawSafetensorsBuffer(
          { empty_b: { dtype: 'F16', shape: [0, 2], data_offsets: [0, 0] } },
          Buffer.alloc(0),
        ),
        expectedCount: 1,
      },
      {
        name: 'empty_mixed.safetensors',
        buf: buildRawSafetensorsBuffer(
          {
            empty_a: { dtype: 'U8', shape: [2, 0], data_offsets: [0, 0] },
            real_w: { dtype: 'F16', shape: [2, 2], data_offsets: [0, 8] },
            empty_b: { dtype: 'F32', shape: [0, 4, 2], data_offsets: [8, 8] },
          },
          Buffer.alloc(8),
        ),
        expectedCount: 3,
      },
    ];
    for (const item of validZeroDimPayloads) {
      const p = path.join(tmpRoot, item.name);
      await writeFile(p, item.buf);
      const verified = await verifySafetensorsFile(p);
      expect(verified.tensorCount).toBe(item.expectedCount);
    }
  });
});
