import { afterEach, describe, expect, it } from 'vitest';
import { buildPresetWorkspaceAst } from '../src/compiler/index.js';
import {
  ComfyClient, createHostSettingsReader, ProcessManager, QueueScheduler, SilentDeadlockWatchdog,
} from '../src/host/index.js';
import type { SketchState } from '../src/host/queue-scheduler/sketch-lifecycle.js';
import type { ExecutionGateMode } from '../src/shared/index.js';
import { encodeDeterministicPng, Rx9070XtSimulator } from '../src/simulator/index.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deferred() {
  let finish!: () => void;
  const promise = new Promise<void>((resolve) => { finish = resolve; });
  return { finish, promise };
}

async function waitFor(predicate: () => boolean, timeoutMs = 6000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Synthetic scheduler transition was not observed');
}

class ClockedScheduler extends QueueScheduler {
  // The production wake is a single timer. Replay it explicitly from an injected clock so
  // this test never advances the unrelated simulator, WS, or watchdog I/O timers.
  protected override armSketchWake(): void { this.clearSketchWake(); }
  tick() { return this.pump(); }
}

function setup() {
  let now = 1000;
  let gateMode: ExecutionGateMode = 'auto_run';
  const settings = createHostSettingsReader({
    simulatorMode: 'rx9070xt_twin', autoPurgeIdleMs: 120_000, watchdogSilentMs: 600_000,
  });
  const simulator = new Rx9070XtSimulator({ stepIntervalMs: 20 });
  let pmRef: ProcessManager | null = null;
  const client = new ComfyClient({ getBaseUrl: () => pmRef?.activeBaseUrl ?? 'http://127.0.0.1:1' });
  const manager = new ProcessManager({
    settings, simulator, pollIntervalMs: 10, probeReady: (ms) => client.probeReady(ms),
  });
  pmRef = manager;
  let schedulerRef: QueueScheduler | null = null;
  const watchdog = new SilentDeadlockWatchdog({
    getSilentThresholdMs: () => 600_000, checkIntervalMs: 600_000,
    forceKillAndRestart: () => manager.forceKillAndRestart(),
    onDeadlockDetected: ({ jobId }) => schedulerRef?.notifyWatchdogDeadlockDetected(jobId),
    onDeadlockRecovered: ({ jobId, offer }) => schedulerRef?.handleWatchdogDeadlockRecovered({ jobId, offer }),
  });
  const scheduler = new ClockedScheduler({ settings, comfyClient: client, processManager: manager, watchdog,
    now: () => now, getCurrentGateMode: () => gateMode });
  schedulerRef = scheduler;
  cleanups.push(async () => {
    watchdog.dispose();
    await scheduler.dispose();
    await manager.stop();
    await simulator.stop();
  });
  const events: SketchState[] = [];
  expect(scheduler.openSketchSession({ sessionId: 'sketch-test', mode: 'live',
    isCurrent: () => true, onChange: (state) => events.push(state) })).toBe(true);

  const calls: Array<number | 'free'> = [];
  const submit = client.submitPrompt.bind(client);
  client.submitPrompt = async (args) => {
    const node = Object.values(args.prompt).find((entry) => entry.class_type === 'KSampler');
    const seed = node?.inputs.seed;
    if (typeof seed !== 'number') throw new Error('Synthetic seed witness missing');
    if (seed < 20000) {
      const sinks = Object.values(args.prompt).filter((node) => /^(Save|Preview)/.test(node.class_type));
      expect(sinks.map((node) => node.class_type)).toEqual(['PreviewImage']);
    }
    calls.push(seed);
    return submit(args);
  };
  const release = client.freeMemory.bind(client);
  client.freeMemory = async (args) => { calls.push('free'); return release(args); };

  const workspace = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', { gateMode: 'auto_run', tier: 'safe_720p' });
  const png = encodeDeterministicPng({ width: 32, height: 32, step: 1, totalSteps: 1, seed: 7, arch: 'krea2' });
  const offer = (
    sequence: number,
    opts: { readonly manual?: boolean; readonly approved?: boolean; readonly beforePrepare?: () => Promise<void>;
      readonly cleanup?: () => Promise<void> } = {},
  ) => scheduler.offerSketchFrame({
    sessionId: 'sketch-test', sequence, bytes: png, trigger: opts.manual ? 'manual' : 'edit',
    requiresReview: gateMode === 'review_first', approvedCurrentFrame: opts.approved === true,
  }, async (owned, tag) => {
    expect(owned).not.toBe(png);
    expect(owned).toEqual(Uint8Array.from(png));
    expect(tag.sequence).toBe(sequence);
    await opts.beforePrepare?.();
    return { params: { workspace, seedOverride: 10000 + sequence }, isCurrent: () => true,
      ...(opts.cleanup ? { cleanup: opts.cleanup } : {}) };
  });
  return { scheduler, manager, client, simulator, calls, events, offer, workspace,
    advance: (ms: number) => { now += ms; },
    gate: (mode: ExecutionGateMode) => { gateMode = mode; },
  };
}

describe('D18 shares the original queue and VRAM lifecycle in the loopback simulator', () => {
  it('promotes A then only Z, discards stale previews, and releases once after a virtual 60s', async () => {
    const h = setup();
    expect(h.offer(1).accepted).toBe(true);
    h.advance(399);
    await h.scheduler.tick();
    expect(h.calls).toEqual([]);
    h.advance(1);
    void h.scheduler.tick();
    await waitFor(() => h.calls.includes(10001) &&
      h.events.some((e) => e.phase === 'running' && e.tag?.sequence === 1));
    for (let seq = 2; seq <= 26; ++seq) {
      expect(h.offer(seq).accepted).toBe(true);
      expect(h.scheduler.getSketchState()?.pendingCount).toBe(1);
    }
    h.advance(400);
    await waitFor(() => h.events.some((e) => e.phase === 'succeeded' && e.tag?.sequence === 26));
    await waitFor(() => !h.scheduler.hasSketchBackendWork());
    expect(h.calls).toEqual([10001, 10026]);
    expect(h.events.filter((e) => !!e.resultRef).map((e) => e.tag?.sequence)).toEqual([26]);
    const ref = h.events.find((e) => !!e.resultRef)?.resultRef;
    expect(ref).toContain('type=temp');
    const query = ref!.slice(ref!.indexOf('?'));
    const png = await fetch(new URL('/view' + query, h.simulator.baseUrl));
    expect(png.ok).toBe(true);
    expect([...new Uint8Array(await png.arrayBuffer()).subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(h.scheduler.getJobsSnapshot()).toHaveLength(0);
    h.advance(59_999);
    await h.scheduler.tick();
    expect(h.calls).toEqual([10001, 10026]);
    h.advance(1);
    await h.scheduler.tick();
    await h.scheduler.tick();
    expect(h.calls).toEqual([10001, 10026, 'free']);
  });

  it('blocks manual freeing during sketch preparation and retirement, then releases before an ordinary job', async () => {
    const h = setup();
    await h.manager.ensureReady();
    const prep = deferred();
    const cleanup = deferred();
    let reachedPrep = false;
    let reachedCleanup = false;
    try {
      expect(h.offer(1, { manual: true,
        beforePrepare: async () => { reachedPrep = true; await prep.promise; },
        cleanup: async () => { reachedCleanup = true; await cleanup.promise; } }).accepted).toBe(true);
      await waitFor(() => reachedPrep);
      expect(h.scheduler.hasSketchBackendWork()).toBe(true);
      expect((await h.scheduler.purgeNow('manual')).skippedColdBackend).toBe(true);
      expect(h.calls).toEqual([]);
      prep.finish();
      await waitFor(() => reachedCleanup);
      expect(h.scheduler.hasSketchBackendWork()).toBe(true);
      expect((await h.scheduler.purgeNow('manual')).skippedColdBackend).toBe(true);
      const ordinary = h.scheduler.submitWorkspace({ workspace: h.workspace, seedOverride: 20001 });
      expect(ordinary.accepted).toBe(true);
      expect(h.calls).toEqual([10001]);
      cleanup.finish();
      await waitFor(() => h.calls.includes(20001));
      expect(h.calls).toEqual([10001, 'free', 20001]);
    } finally {
      prep.finish();
      cleanup.finish();
    }
  });

  it('does not post a newly unapproved frame or produce another generation after close', async () => {
    const h = setup();
    const held = deferred();
    let reached = false;
    try {
      expect(h.offer(1, { manual: true, beforePrepare: async () => {
        reached = true; await held.promise;
      } }).accepted).toBe(true);
      await waitFor(() => reached);
      h.gate('review_first');
      held.finish();
      await waitFor(() => !h.scheduler.hasSketchBackendWork());
      expect(h.calls).toEqual([]);
      expect(h.offer(2, { manual: true }).accepted).toBe(true);
      await h.scheduler.tick();
      expect(h.calls).toEqual([]);
      expect(h.offer(3, { manual: true, approved: true }).accepted).toBe(true);
      await waitFor(() => h.calls.includes(10003));
      expect(h.offer(4).accepted).toBe(true);
      expect(h.scheduler.closeSketchSession('sketch-test')).toBe(true);
      await waitFor(() => !h.scheduler.hasSketchBackendWork());
      await h.scheduler.tick();
      expect(h.calls.filter((x) => typeof x === 'number')).toEqual([10003]);
      expect(h.events.at(-1)?.phase).toBe('closed');
      expect(h.events.some((e) => e.tag?.sequence === 3 && !!e.resultRef)).toBe(false);
    } finally {
      held.finish();
    }
  });

  it('holds sketch staging until an already-running manual release finishes', async () => {
    const h = setup();
    await h.manager.ensureReady();
    const releaseEntered = deferred();
    const releaseFinish = deferred();
    let prepared = false;
    const recordedFree = h.client.freeMemory.bind(h.client);
    h.client.freeMemory = async (args) => {
      releaseEntered.finish();
      await releaseFinish.promise;
      return recordedFree(args);
    };
    const manual = h.scheduler.purgeNow('manual');
    try {
      await releaseEntered.promise;
      expect(h.offer(1, { manual: true, beforePrepare: async () => { prepared = true; } }).accepted).toBe(true);
      await h.scheduler.tick();
      expect(prepared).toBe(false);
      expect(h.scheduler.getSketchState()?.pendingCount).toBe(1);
      expect(h.calls).toEqual([]);
      releaseFinish.finish();
      await manual;
      await waitFor(() => h.events.some((e) => e.phase === 'succeeded' && e.tag?.sequence === 1));
      expect(prepared).toBe(true);
      expect(h.calls).toEqual(['free', 10001]);
    } finally {
      releaseFinish.finish();
      await manual.catch(() => {});
    }
  });
});
