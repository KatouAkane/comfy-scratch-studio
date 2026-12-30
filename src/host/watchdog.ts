import { randomInt } from 'node:crypto';
import { getDowngradedHardwareTier } from '../compiler/index.js';
import type { DeadlockRecoveryOffer, HardwareTierId, ModelArch } from '../shared/index.js';
import type { ProcessRestartResult } from './process-manager.js';

export type WatchdogHeartbeatSource =
  | 'job_submitted'
  | 'ws_execution_start'
  | 'ws_executing'
  | 'ws_progress'
  | 'ws_preview_binary'
  | 'ws_executed'
  | 'stdout_step';

export interface WatchdogHeartbeatInput {
  readonly source: WatchdogHeartbeatSource;
  readonly nodeId?: string | null;
  readonly step?: number;
  readonly totalSteps?: number;
  readonly secPerIter?: number;
}

export interface ParsedStdoutStepHeartbeat {
  readonly matched: true;
  readonly step?: number;
  readonly totalSteps?: number;
  readonly secPerIter?: number;
}

export interface WatchdogJobContext {
  readonly jobId: string;
  readonly workspaceId: string;
  readonly arch: ModelArch;
  readonly tier: HardwareTierId;
  readonly seed: number;
}

export interface WatchdogDeadlockDetectedInfo {
  readonly jobId: string;
  readonly workspaceId: string;
  readonly seed: number;
  readonly lastNodeId?: string;
  readonly silentDurationMs: number;
}

export interface WatchdogDeadlockRecoveredInfo {
  readonly jobId: string;
  readonly workspaceId: string;
  readonly deadlockNodeId?: string;
  readonly silentDurationMs: number;
  readonly offer: DeadlockRecoveryOffer;
}

export interface WatchdogOptions {
  /** Default 600_000 ms (10 minutes) per PROJECT_RULES.md §3.2. */
  readonly getSilentThresholdMs: () => number;
  readonly forceKillAndRestart: () => Promise<ProcessRestartResult>;
  readonly checkIntervalMs?: number;
  readonly now?: () => number;
  readonly randomSeedGenerator?: () => number;
  readonly onDeadlockDetected?: (info: WatchdogDeadlockDetectedInfo) => void;
  readonly onDeadlockRecovered?: (info: WatchdogDeadlockRecoveredInfo) => void | Promise<void>;
  readonly onRecoveryError?: (jobId: string, error: Error) => void;
}

interface ActiveWatchState extends WatchdogJobContext {
  readonly startedAtMs: number;
  lastActivityAtMs: number;
  lastNodeId?: string;
  lastStep: number;
  triggered: boolean;
}

const STEP_RATE_SECONDS_PER_IT_RE = /(\d+(?:\.\d+)?)\s*s\/it\b/i;
const STEP_RATE_IT_PER_SECOND_RE = /(\d+(?:\.\d+)?)\s*it\/s\b/i;
const TQDM_BAR_FRACTION_RE = /\b(\d+)\s*\/\s*(\d+)\s*\[/;

/**
 * Recognizes ComfyUI/tqdm sampler step lines on stdout/stderr (e.g. `50%|████| 6/12 [00:12<00:08, 1.89s/it]`).
 */
export function parseStdoutStepHeartbeat(line: string): ParsedStdoutStepHeartbeat | null {
  const hasProgressIndicator =
    line.includes('%|') || STEP_RATE_SECONDS_PER_IT_RE.test(line) || STEP_RATE_IT_PER_SECOND_RE.test(line);
  if (!hasProgressIndicator) return null;

  let secPerIter: number | undefined;
  const sPerItMatch = STEP_RATE_SECONDS_PER_IT_RE.exec(line);
  if (sPerItMatch?.[1]) {
    const parsed = Number(sPerItMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) secPerIter = parsed;
  } else {
    const itPerSMatch = STEP_RATE_IT_PER_SECOND_RE.exec(line);
    if (itPerSMatch?.[1]) {
      const rate = Number(itPerSMatch[1]);
      if (Number.isFinite(rate) && rate > 0) {
        secPerIter = Number((1 / rate).toFixed(3));
      }
    }
  }

  let step: number | undefined;
  let totalSteps: number | undefined;
  const fractionMatch = TQDM_BAR_FRACTION_RE.exec(line);
  if (fractionMatch?.[1] && fractionMatch[2]) {
    step = Number(fractionMatch[1]);
    totalSteps = Number(fractionMatch[2]);
  }

  return {
    matched: true,
    ...(step !== undefined ? { step } : {}),
    ...(totalSteps !== undefined ? { totalSteps } : {}),
    ...(secPerIter !== undefined ? { secPerIter } : {}),
  };
}

function formatSilenceDurationZh(ms: number): string {
  if (ms >= 60_000) {
    const minutes = (ms / 60_000).toFixed(1).replace(/\.0$/, '');
    return `${minutes} 分钟`;
  }
  if (ms >= 1_000) {
    return `${(ms / 1_000).toFixed(1)} 秒`;
  }
  return `${ms} ms`;
}

/**
 * RX 9070 XT 16G Silent Deadlock Watchdog (PROJECT_RULES.md §3.2 & ARCHITECTURE.md §5.2):
 * - Monitors WS (`progress`, `executing`, binary preview) + child process stdout/stderr step heartbeats.
 * - When silent beyond `watchdogSilentMs` (default 10 minutes), skips ineffective `POST /interrupt`,
 *   hard-kills & restarts ComfyUI (~8s), and NEVER auto-requeues the deadlocked seed.
 */
export class SilentDeadlockWatchdog {
  private readonly getSilentThresholdMs: () => number;
  private readonly forceKillAndRestart: () => Promise<ProcessRestartResult>;
  private readonly configuredCheckIntervalMs?: number;
  private readonly now: () => number;
  private readonly randomSeedGenerator: () => number;
  private readonly onDeadlockDetected?: (info: WatchdogDeadlockDetectedInfo) => void;
  private readonly onDeadlockRecovered?: (
    info: WatchdogDeadlockRecoveredInfo,
  ) => void | Promise<void>;
  private readonly onRecoveryError?: (jobId: string, error: Error) => void;

  private activeWatch: ActiveWatchState | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private checkInFlight: Promise<DeadlockRecoveryOffer | null> | null = null;
  private disposed = false;

  /** Tracks seeds that triggered a ROCm HIP silent deadlock per workspace to block same-seed retries. */
  private readonly forbiddenSeedsByWorkspace = new Map<string, Set<number>>();
  private readonly globalForbiddenSeeds = new Set<number>();

  constructor(options: WatchdogOptions) {
    this.getSilentThresholdMs = options.getSilentThresholdMs;
    this.forceKillAndRestart = options.forceKillAndRestart;
    this.configuredCheckIntervalMs = options.checkIntervalMs;
    this.now = options.now ?? (() => Date.now());
    this.randomSeedGenerator =
      options.randomSeedGenerator ?? (() => randomInt(100_000_000, 2_147_483_000));
    this.onDeadlockDetected = options.onDeadlockDetected;
    this.onDeadlockRecovered = options.onDeadlockRecovered;
    this.onRecoveryError = options.onRecoveryError;
  }

  get isMonitoring(): boolean {
    return this.activeWatch !== null && !this.activeWatch.triggered;
  }

  get activeJobId(): string | null {
    return this.activeWatch?.jobId ?? null;
  }

  get lastActivityAtMs(): number | null {
    return this.activeWatch?.lastActivityAtMs ?? null;
  }

  get lastExecutingNodeId(): string | undefined {
    return this.activeWatch?.lastNodeId;
  }

  startMonitoring(context: WatchdogJobContext): void {
    this.stopTimer();
    const nowMs = this.now();
    this.activeWatch = {
      ...context,
      startedAtMs: nowMs,
      lastActivityAtMs: nowMs,
      lastStep: 0,
      triggered: false,
    };

    const thresholdMs = Math.max(50, this.getSilentThresholdMs());
    const intervalMs =
      this.configuredCheckIntervalMs ??
      Math.min(1_000, Math.max(15, Math.floor(thresholdMs / 4)));

    this.timer = setInterval(() => {
      void this.checkNow();
    }, intervalMs);
  }

  stopMonitoring(jobId?: string): void {
    if (jobId !== undefined && this.activeWatch?.jobId !== jobId) {
      return;
    }
    this.stopTimer();
    this.activeWatch = null;
  }

  recordHeartbeat(input: WatchdogHeartbeatInput): void {
    if (!this.activeWatch || this.activeWatch.triggered) return;
    this.activeWatch.lastActivityAtMs = this.now();
    if (typeof input.nodeId === 'string' && input.nodeId.length > 0) {
      this.activeWatch.lastNodeId = input.nodeId;
    }
    if (typeof input.step === 'number' && Number.isFinite(input.step)) {
      this.activeWatch.lastStep = input.step;
    }
  }

  /** Feeds a raw child process stdout/stderr line; refreshes heartbeat only if it carries sampler progress. */
  recordProcessOutputLine(line: string): ParsedStdoutStepHeartbeat | null {
    const parsed = parseStdoutStepHeartbeat(line);
    if (!parsed) return null;
    this.recordHeartbeat({
      source: 'stdout_step',
      ...(parsed.step !== undefined ? { step: parsed.step } : {}),
      ...(parsed.totalSteps !== undefined ? { totalSteps: parsed.totalSteps } : {}),
      ...(parsed.secPerIter !== undefined ? { secPerIter: parsed.secPerIter } : {}),
    });
    return parsed;
  }

  isSeedForbidden(workspaceId: string, seed: number): boolean {
    const normalized = Math.trunc(seed);
    return Boolean(this.forbiddenSeedsByWorkspace.get(workspaceId)?.has(normalized));
  }

  getForbiddenSeeds(workspaceId?: string): readonly number[] {
    const merged = new Set<number>(this.globalForbiddenSeeds);
    if (workspaceId) {
      const scoped = this.forbiddenSeedsByWorkspace.get(workspaceId);
      if (scoped) {
        for (const s of scoped) merged.add(s);
      }
    }
    return [...merged];
  }

  generateReplacementSeed(forbiddenSeed: number, workspaceId?: string): number {
    const normalizedForbidden = Math.trunc(forbiddenSeed);
    const workspaceSet = workspaceId ? this.forbiddenSeedsByWorkspace.get(workspaceId) : undefined;
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = Math.max(1, Math.trunc(Math.abs(this.randomSeedGenerator())));
      if (
        candidate !== normalizedForbidden &&
        !workspaceSet?.has(candidate) &&
        !this.globalForbiddenSeeds.has(candidate)
      ) {
        return candidate;
      }
    }
    return ((normalizedForbidden + 7919) % 2_147_000_000) + 1;
  }

  async checkNow(): Promise<DeadlockRecoveryOffer | null> {
    if (this.disposed) return null;
    if (this.checkInFlight) return this.checkInFlight;

    const watch = this.activeWatch;
    if (!watch || watch.triggered) return null;

    const thresholdMs = Math.max(50, this.getSilentThresholdMs());
    const silentDurationMs = this.now() - watch.lastActivityAtMs;
    if (silentDurationMs <= thresholdMs) {
      return null;
    }

    watch.triggered = true;
    this.stopTimer();
    this.markForbiddenSeed(watch.workspaceId, watch.seed);

    const runRecovery = async (): Promise<DeadlockRecoveryOffer | null> => {
      try {
        this.onDeadlockDetected?.({
          jobId: watch.jobId,
          workspaceId: watch.workspaceId,
          seed: watch.seed,
          silentDurationMs,
          ...(watch.lastNodeId ? { lastNodeId: watch.lastNodeId } : {}),
        });

        const restartResult = await this.forceKillAndRestart();
        const downgradedTier = getDowngradedHardwareTier(watch.tier);
        const suggestedSeed = this.generateReplacementSeed(watch.seed, watch.workspaceId);

        const offer: DeadlockRecoveryOffer = {
          jobId: watch.jobId,
          forbiddenSeed: watch.seed,
          suggestedSeed,
          previousTier: watch.tier,
          downgradedTier,
          reasonZh: `检测到 ComfyUI 静默死锁（连续 ${formatSilenceDurationZh(silentDurationMs)} 无 WS/日志步进心跳${watch.lastNodeId ? `，冻结节点 #${watch.lastNodeId}` : ''}）。已跳过无效的 /interrupt，强杀后端进程树并在 ${restartResult.recoveredInMs}ms 内重启恢复；严禁重排相同 Seed (${watch.seed})，请使用新 Seed 降档重试。`,
          recoveredInMs: restartResult.recoveredInMs,
        };

        if (this.activeWatch?.jobId === watch.jobId) {
          this.activeWatch = null;
        }

        await this.onDeadlockRecovered?.({
          jobId: watch.jobId,
          workspaceId: watch.workspaceId,
          silentDurationMs,
          offer,
          ...(watch.lastNodeId ? { deadlockNodeId: watch.lastNodeId } : {}),
        });

        return offer;
      } catch (err) {
        if (this.activeWatch?.jobId === watch.jobId) {
          this.activeWatch = null;
        }
        const errorObj = err instanceof Error ? err : new Error(String(err));
        this.onRecoveryError?.(watch.jobId, errorObj);
        return null;
      }
    };

    this.checkInFlight = runRecovery();
    try {
      return await this.checkInFlight;
    } finally {
      this.checkInFlight = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopTimer();
    this.activeWatch = null;
  }

  private markForbiddenSeed(workspaceId: string, seed: number): void {
    const normalized = Math.trunc(seed);
    this.globalForbiddenSeeds.add(normalized);
    let set = this.forbiddenSeedsByWorkspace.get(workspaceId);
    if (!set) {
      set = new Set<number>();
      this.forbiddenSeedsByWorkspace.set(workspaceId, set);
    }
    set.add(normalized);
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
