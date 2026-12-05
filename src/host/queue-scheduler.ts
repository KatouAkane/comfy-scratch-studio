import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyHardwareTierToWorkspace,
  compileWorkspaceAst,
  resolveArchSamplingDefaults,
} from '../compiler/index.js';
import type {
  CompileDiagnostic,
  CompileOutput,
  ComfyPromptGraph,
  DeadlockRecoveryOffer,
  ExecutionGateMode,
  HardwareTierId,
  MeasuredInpaintMaskInfo,
  MeasuredInputImageInfo,
  QueueJobRecord,
  ScratchBlockNode,
  ScratchWorkspaceAst,
  SimulatorMode,
} from '../shared/index.js';
import {
  ComfyPromptRejectedError,
  extractModelsFromObjectInfo,
  isConfirmedTerminalHistoryEntry,
  isValidComfyQueueEntry,
  validateUploadedInputImageReceipt,
  type ComfyClient,
  type ComfyOutputImageRef,
  type ComfyPromptHistoryEntry,
  type ComfyWsMessageEvent,
  type ComfyWsSession,
} from './comfy-client.js';
import { verifyGgufFile } from './gguf-security.js';
import {
  measureWorkspaceInpaintMasks,
  measureWorkspaceInpaintMasksSync,
  measureWorkspaceInputImages,
  measureWorkspaceInputImagesSync,
} from './mask-inspector.js';
import {
  getCommittedWeightRecord,
  isPathInsideRoot,
  materializeImmutablePinnedFileWithinRealRoot,
  PathBoundaryViolationError,
  type PinImmutableFileFsOps,
  readFileWithinRealRoot,
  runWithWeightCommitLock,
} from './network-security.js';
import type { ProcessManager } from './process-manager.js';
import type { SilentDeadlockWatchdog } from './watchdog.js';

export type QueueLane = 'normal' | 'idle';

export type VramPurgeReason = 'idle_timeout' | 'manual' | 'idle_queue_paused_on_return';

export interface VramPurgedEventPayload {
  readonly reason: VramPurgeReason;
  readonly timestamp: string;
  readonly purgeCount: number;
  readonly manualPurgeCount?: number;
  readonly autoPurgeCount?: number;
  readonly skippedColdBackend: boolean;
  readonly vramFreeBeforeBytes?: number | null;
  readonly vramFreeAfterBytes?: number | null;
  readonly vramTotalBytes?: number | null;
  readonly reclaimedVramBytes?: number | null;
  readonly pagefileFreeBeforeBytes?: number | null;
  readonly pagefileFreeAfterBytes?: number | null;
  readonly reclaimedPagefileBytes?: number | null;
}

export interface PurgeAuditSnapshot {
  readonly purgeCount: number;
  readonly manualPurgeCount: number;
  readonly autoPurgeCount: number;
  readonly lastPurgeReason: VramPurgeReason | null;
  readonly lastPurgeAt: string | null;
  readonly lastPurgeReclaimedVramBytes: number | null;
}

export interface PreviewFrameEventPayload {
  readonly jobId: string;
  readonly promptId?: string;
  readonly step: number;
  readonly totalSteps: number;
  readonly previewDataUrl: string;
}

export interface WatchdogDeadlockEventPayload {
  readonly job: QueueJobRecord;
  readonly recoveryOffer: DeadlockRecoveryOffer;
}

export interface IdleQueuePolicyState {
  readonly awayModeEnabled: boolean;
  readonly autoIdleDetectionEnabled: boolean;
  readonly systemIdleThresholdMs: number;
  readonly pauseOnUserReturn: boolean;
  readonly pausedByReturn: boolean;
  readonly autoIdleActive: boolean;
  readonly lastObservedSystemIdleMs: number;
}

export interface IdleQueuePolicyPatch {
  readonly awayModeEnabled?: boolean;
  readonly autoIdleDetectionEnabled?: boolean;
  readonly systemIdleThresholdMs?: number;
  readonly pauseOnUserReturn?: boolean;
}

export interface SubmitWorkspaceParams {
  readonly workspace: ScratchWorkspaceAst;
  readonly targetQueue?: QueueLane;
  readonly seedOverride?: number;
  /** When false and workspace.gateMode === 'review_first', does NOT enqueue (PROJECT_RULES.md §4.2). */
  readonly userApproved?: boolean;
  /** Optional pre-measured inpaint mask metrics from Host filesystem inspection (R1-07). */
  readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
  /** Optional pre-measured input reference image snapshots for Img2Img & ControlNet (R1-07). */
  readonly measuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
  /** When true, unmeasured AST mask claims cannot satisfy maskAreaKnown. */
  readonly requireHostMaskMeasurement?: boolean;
}

export type SubmitWorkspaceResult =
  | {
      readonly accepted: true;
      readonly status: 'enqueued';
      readonly job: QueueJobRecord;
      readonly compiled: CompileOutput;
    }
  | {
      readonly accepted: false;
      readonly status: 'awaiting_user_approval';
      readonly compiled: CompileOutput;
      readonly preparedWorkspace?: ScratchWorkspaceAst;
    }
  | {
      readonly accepted: false;
      readonly status: 'blocked_by_guardrails';
      readonly compiled: CompileOutput;
    };

export interface RetryDeadlockedJobOptions {
  readonly seed?: number;
  readonly tier?: HardwareTierId;
  readonly targetQueue?: QueueLane;
  /** Authoritative active canvas gate mode (overrides stale deadlocked job snapshot; R1-08). */
  readonly currentGateMode?: ExecutionGateMode;
  /** Explicit human UI confirmation; defaults to false so Agent Tools never bypass review_first (R1-08). */
  readonly userApproved?: boolean;
}

export interface QueueSchedulerSettingsView {
  readonly autoPurgeIdleMs: number;
  readonly belowNormalPriority: boolean;
  readonly comfySharedDir?: string;
  readonly simulatorMode?: SimulatorMode;
}

export interface QueueSchedulerOptions {
  readonly settings: QueueSchedulerSettingsView;
  readonly comfyClient: ComfyClient;
  readonly processManager: ProcessManager;
  readonly watchdog: SilentDeadlockWatchdog;
  readonly mediaUrlBuilder?: (image: ComfyOutputImageRef) => string;
  readonly getActiveInputDir?: () => string;
  readonly getActiveFrozenInputDir?: () => string;
  readonly resolveSharedDir?: () => Promise<string> | string;
  readonly resolveExtraLoraDirs?: () => readonly string[];
  readonly getCurrentGateMode?: () => ExecutionGateMode;
  readonly getSystemIdleMs?: () => Promise<number> | number;
  readonly idlePollIntervalMs?: number;
  readonly cancelConfirmTimeoutMs?: number;
  readonly cancelPollIntervalMs?: number;
  readonly now?: () => number;
  readonly onJobUpdated?: (job: QueueJobRecord) => void;
  readonly onPreviewFrame?: (frame: PreviewFrameEventPayload) => void;
  readonly onDeadlockTerminated?: (event: WatchdogDeadlockEventPayload) => void;
  readonly onVramPurged?: (event: VramPurgedEventPayload) => void;
  readonly onBackgroundPurgeError?: (reason: VramPurgeReason, error: Error) => void;
  readonly onIdleStateChanged?: (state: IdleQueuePolicyState) => void;
  /** Optional FS hooks for deterministic `_pinned` read-only / boundary fault-injection testing (R1-17). */
  readonly pinFsOps?: PinImmutableFileFsOps;
}

/**
 * R1-10 P0: 4-state backend submission lifecycle:
 * - `not_submitted`: never sent OR ComfyUI explicitly rejected prompt validation (`ComfyPromptRejectedError`)
 * - `submitting`: `POST /prompt` currently in flight
 * - `unknown_submitted`: `POST /prompt` failed with transport/timeout/5xx — backend MAY have accepted `promptId`!
 * - `accepted`: ComfyUI HTTP 200 confirmed `promptId` accepted
 */
type BackendSubmitPhase = 'not_submitted' | 'submitting' | 'unknown_submitted' | 'accepted';

interface InternalJobEntry {
  record: QueueJobRecord;
  readonly lane: QueueLane;
  readonly workspaceSnapshot: ScratchWorkspaceAst;
  comfyPrompt: ComfyPromptGraph;
}

interface ActiveRunControl {
  readonly entry: InternalJobEntry;
  readonly clientId: string;
  readonly promptId: string;
  readonly donePromise: Promise<void>;
  wsSession: ComfyWsSession | null;
  wsClosedBeforeSubmit: boolean;
  lastStepTimestampMs: number;
  submitPhase: BackendSubmitPhase;
  submitPromise: Promise<void> | null;
  reconcilePromise: Promise<void> | null;
  readonly reconcileBarrierEngagedPromise: Promise<void>;
  notifyReconcileBarrierEngaged: () => void;
  /** R1-10: Cancel fence — Job B MUST NOT start until both A's terminal state AND A's cancel/interrupt request finish. */
  cancelOperationPromise: Promise<void> | null;
  cancelRequested: boolean;
  deadlockOwned: boolean;
  settled: boolean;
  finish: (outcome: 'succeeded' | 'failed' | 'cancelled' | 'deadlock', errorMsg?: string) => void;
}

export class SameSeedForbiddenError extends Error {
  readonly code = 'E_WATCHDOG_SAME_SEED_FORBIDDEN' as const;
  readonly forbiddenSeed: number;

  constructor(forbiddenSeed: number, message?: string) {
    super(
      message ??
        `禁止使用触发静默死锁的原 Seed (${forbiddenSeed}) 重新入队；请更换新 Seed 并降档重试。`,
    );
    this.name = 'SameSeedForbiddenError';
    this.forbiddenSeed = forbiddenSeed;
  }
}

export function buildRelativeMediaViewUrl(image: ComfyOutputImageRef): string {
  const params = new URLSearchParams({
    filename: image.filename,
    type: image.type || 'output',
  });
  if (image.subfolder) {
    params.set('subfolder', image.subfolder);
  }
  return `comfy-scratch/api/media/view?${params.toString()}`;
}

function sharedModelFileExists(
  sharedDir: string,
  subdirs: readonly string[],
  filename: string,
): boolean {
  if (!sharedDir || !filename) return false;
  for (const sub of subdirs) {
    try {
      accessSync(path.join(sharedDir, 'models', sub, filename));
      return true;
    } catch {
      // try next subdir
    }
  }
  return false;
}

/**
 * Adapts a compiled Krea 2 ComfyPromptGraph to real ComfyUI backend semantics (`simulatorMode === 'disabled'`):
 * 1. Maps `CLIPLoader(qwen3vl*, type='qwen_image')` -> `type='krea2'` (`comfy.sd.CLIPType.KREA2`).
 * 2. When `krea2_turbo_fp8_scaled.safetensors` is absent on disk and `krea2_turbo_nvfp4.safetensors` is installed
 *    (RTX 50-series Blackwell 8GB/12GB hardware quantization), upgrades `unet_name` -> `krea2_turbo_nvfp4.safetensors`.
 * 3. Preserves native pre-scaled quantization (`weight_dtype='default'`) for `nvfp4`/`fp8_scaled`/`int8`/`mxfp8`.
 * 4. Sets `strength_clip=0` on Krea 2 `LoraLoader` nodes (official Krea 2 LoRAs are UNet-only weights).
 */
function resolveExistingSharedModelPath(
  sharedDir: string,
  subdirs: readonly string[],
  filename: string,
): string | null {
  if (!sharedDir || !filename) return null;
  const cleanRel = filename.replace(/\\/g, '/');
  if (cleanRel.includes('..') || path.isAbsolute(cleanRel)) return null;
  for (const sub of subdirs) {
    const candidate = path.join(sharedDir, 'models', sub, cleanRel);
    try {
      accessSync(candidate);
      return candidate;
    } catch {
      // try next subdir
    }
  }
  return null;
}

export async function verifyPromptGgufAssetsOnDisk(
  prompt: ComfyPromptGraph,
  sharedDir: string,
): Promise<void> {
  if (!sharedDir) return;
  for (const [nodeId, spec] of Object.entries(prompt)) {
    if (spec.class_type === 'UnetLoaderGGUF') {
      const unetName = typeof spec.inputs.unet_name === 'string' ? spec.inputs.unet_name.trim() : '';
      const resolved = resolveExistingSharedModelPath(
        sharedDir,
        ['unet', 'diffusion_models'],
        unetName,
      );
      if (resolved) {
        await verifyGgufFile(resolved).catch((err: unknown) => {
          throw new ComfyPromptRejectedError(
            `UnetLoaderGGUF (#${nodeId}) GGUF 安全校验拦截：${err instanceof Error ? err.message : String(err)}`,
            422,
          );
        });
      }
    } else if (spec.class_type === 'CLIPLoaderGGUF') {
      const clipName = typeof spec.inputs.clip_name === 'string' ? spec.inputs.clip_name.trim() : '';
      const resolved = resolveExistingSharedModelPath(
        sharedDir,
        ['clip', 'text_encoders'],
        clipName,
      );
      if (resolved) {
        await verifyGgufFile(resolved).catch((err: unknown) => {
          throw new ComfyPromptRejectedError(
            `CLIPLoaderGGUF (#${nodeId}) GGUF 安全校验拦截：${err instanceof Error ? err.message : String(err)}`,
            422,
          );
        });
      }
    }
  }
}

export function adaptComfyPromptForRealBackend(
  prompt: ComfyPromptGraph,
  sharedDir: string,
  options?: { readonly normalizeWindowsBackslash?: boolean },
): ComfyPromptGraph {
  const hasKrea2Unet = Object.values(prompt).some(
    (n) => n.class_type === 'UNETLoader' || n.class_type === 'UnetLoaderGGUF',
  );
  const useWinSep = options?.normalizeWindowsBackslash === true;
  const normWinRel = (val: unknown): unknown =>
    useWinSep && typeof val === 'string' ? val.replace(/\//g, '\\') : val;

  const nextGraph: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {};
  for (const [nodeId, spec] of Object.entries(prompt)) {
    const inputs = { ...spec.inputs };
    if (spec.class_type === 'CheckpointLoaderSimple' && typeof inputs.ckpt_name === 'string') {
      inputs.ckpt_name = normWinRel(inputs.ckpt_name);
    } else if (spec.class_type === 'VAELoader' && typeof inputs.vae_name === 'string') {
      inputs.vae_name = normWinRel(inputs.vae_name);
    } else if (spec.class_type === 'UnetLoaderGGUF' && typeof inputs.unet_name === 'string') {
      inputs.unet_name = normWinRel(inputs.unet_name.trim());
    } else if (spec.class_type === 'UNETLoader') {
      let unetName = typeof inputs.unet_name === 'string' ? inputs.unet_name.trim() : '';
      if (
        unetName === 'krea2_turbo_fp8_scaled.safetensors' &&
        !sharedModelFileExists(sharedDir, ['unet', 'diffusion_models'], unetName) &&
        sharedModelFileExists(
          sharedDir,
          ['unet', 'diffusion_models'],
          'krea2_turbo_nvfp4.safetensors',
        )
      ) {
        unetName = 'krea2_turbo_nvfp4.safetensors';
      }
      inputs.unet_name = normWinRel(unetName);
      const lower = unetName.toLowerCase();
      if (
        lower.includes('nvfp4') ||
        lower.includes('fp8_scaled') ||
        lower.includes('int8') ||
        lower.includes('mxfp8')
      ) {
        inputs.weight_dtype = 'default';
      }
    } else if (spec.class_type === 'CLIPLoader' || spec.class_type === 'CLIPLoaderGGUF') {
      inputs.clip_name = normWinRel(inputs.clip_name);
      const clipName = typeof inputs.clip_name === 'string' ? inputs.clip_name.toLowerCase() : '';
      if (hasKrea2Unet && clipName.includes('qwen3vl') && inputs.type === 'qwen_image') {
        inputs.type = 'krea2';
      }
    } else if (spec.class_type === 'LoraLoader') {
      inputs.lora_name = normWinRel(inputs.lora_name);
      if (hasKrea2Unet) {
        inputs.strength_clip = 0;
      }
    }
    nextGraph[nodeId] = {
      class_type: spec.class_type,
      inputs,
    };
  }
  return nextGraph;
}

/**
 * Queries Windows user input idle duration via `GetLastInputInfo` (returns 0 on non-Windows or error).
 */
export function queryWindowsSystemIdleMs(): Promise<number> {
  if (process.platform !== 'win32') {
    return Promise.resolve(0);
  }
  const psScript = [
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class IdleProbe {',
    '  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
    '  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
    '  public static uint GetIdleMs() {',
    '    LASTINPUTINFO lii = new LASTINPUTINFO();',
    '    lii.cbSize = (uint)Marshal.SizeOf(lii);',
    '    if (!GetLastInputInfo(ref lii)) return 0;',
    '    return unchecked((uint)Environment.TickCount - lii.dwTime);',
    '  }',
    '}',
    '"@;',
    '[IdleProbe]::GetIdleMs()',
  ].join(' ');

  return new Promise<number>((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { windowsHide: true, timeout: 2_500 },
      (err, stdout) => {
        if (err) {
          resolve(0);
          return;
        }
        const parsed = Number.parseInt(String(stdout).trim(), 10);
        resolve(Number.isFinite(parsed) && parsed >= 0 ? parsed : 0);
      },
    );
  });
}

function applySeedToWorkspace(ast: ScratchWorkspaceAst, seed: number): ScratchWorkspaceAst {
  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  for (const [id, block] of Object.entries(nextBlocks)) {
    if (block.kind === 'hat_workflow_entry' || block.kind === 'sampler_single_pass') {
      nextBlocks[id] = {
        ...block,
        params: {
          ...block.params,
          seed,
        },
      };
    }
  }
  return {
    ...ast,
    blocks: nextBlocks,
    updatedAt: new Date().toISOString(),
  };
}

function computeTotalStepsFromPrompt(
  prompt: ComfyPromptGraph,
  arch: ScratchWorkspaceAst['blocks'][string]['arch'],
  tier: HardwareTierId,
): number {
  let total = 0;
  for (const node of Object.values(prompt)) {
    if (node.class_type === 'KSampler' || node.class_type === 'KSamplerAdvanced') {
      const steps = Number(node.inputs.steps ?? 0);
      if (Number.isFinite(steps) && steps > 0) {
        total += Math.trunc(steps);
      }
    }
  }
  if (total > 0) return total;
  return resolveArchSamplingDefaults(arch, tier).steps;
}

/**
 * Enforces `concurrency = 1` strict serial execution, Auto-Purge (`POST /free`),
 * Watchdog deadlock termination & recovery offer registration (zero auto-requeue of same seed),
 * and Away / System-Idle off-peak queue (`IdleQueueScheduler`).
 */
export class QueueScheduler {
  private readonly settings: QueueSchedulerSettingsView;
  private readonly comfyClient: ComfyClient;
  private readonly processManager: ProcessManager;
  private readonly watchdog: SilentDeadlockWatchdog;
  private readonly mediaUrlBuilder: (image: ComfyOutputImageRef) => string;
  private readonly getActiveInputDirFn?: () => string;
  private readonly getActiveFrozenInputDirFn?: () => string;
  private readonly resolveSharedDirFn?: () => Promise<string> | string;
  private readonly resolveExtraLoraDirsFn?: () => readonly string[];
  private readonly getCurrentGateModeFn?: () => ExecutionGateMode;
  private readonly getSystemIdleMs: () => Promise<number> | number;
  private readonly idlePollIntervalMs: number;
  private readonly cancelConfirmTimeoutMs: number;
  private readonly cancelPollIntervalMs: number;
  private readonly now: () => number;
  private readonly onJobUpdated?: (job: QueueJobRecord) => void;
  private readonly onPreviewFrame?: (frame: PreviewFrameEventPayload) => void;
  private readonly onDeadlockTerminated?: (event: WatchdogDeadlockEventPayload) => void;
  private readonly onVramPurged?: (event: VramPurgedEventPayload) => void;
  private readonly onBackgroundPurgeError?: (reason: VramPurgeReason, error: Error) => void;
  private readonly onIdleStateChanged?: (state: IdleQueuePolicyState) => void;
  private readonly pinFsOps?: PinImmutableFileFsOps;

  private readonly jobsById = new Map<string, InternalJobEntry>();
  private readonly normalQueue: InternalJobEntry[] = [];
  private readonly idleQueue: InternalJobEntry[] = [];
  private readonly recoveryOffers = new Map<string, DeadlockRecoveryOffer>();

  private activeRun: ActiveRunControl | null = null;
  private pumpInFlight = false;
  private deadlockRecoveryBarrier: Promise<void> | null = null;
  private resolveDeadlockBarrier: (() => void) | null = null;
  private uncertainBackendBarrier: Promise<void> | null = null;
  private resolveUncertainBackendBarrier: (() => void) | null = null;
  private uncertainBackendContext: {
    externalUnmanaged: boolean;
    promptId?: string;
    wasAccepted: boolean;
  } | null = null;
  private uncertainBackendMonitorTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedResolvedSharedDir: string | null = null;

  private autoPurgeTimer: ReturnType<typeof setTimeout> | null = null;
  private modelsPotentiallyLoaded = false;
  /** R1-19: Monotonic generation incremented whenever a job begins loading models so late /free responses cannot clear a newer job's flag. */
  private modelLoadGeneration = 0;
  private purgeCount = 0;
  private manualPurgeCount = 0;
  private autoPurgeCount = 0;
  private lastPurgeReason: VramPurgeReason | null = null;
  private lastPurgeAt: string | null = null;
  private lastPurgeReclaimedVramBytes: number | null = null;
  private lastPurgeError: string | null = null;
  private pendingImmediatePurgeOnReturn = false;

  private awayModeEnabled = false;
  private autoIdleDetectionEnabled = false;
  private systemIdleThresholdMs = 15 * 60 * 1_000;
  private pauseOnUserReturn = true;
  private pausedByReturn = false;
  private autoIdleActive = false;
  private lastObservedSystemIdleMs = 0;
  private idlePollTimer: ReturnType<typeof setInterval> | null = null;

  private disposed = false;
  private readonly unsubscribeStepOutput: () => void;
  private readonly unsubscribeUnexpectedExit: () => void;
  private readonly unsubscribeBackendState: () => void;

  constructor(options: QueueSchedulerOptions) {
    this.settings = options.settings;
    this.comfyClient = options.comfyClient;
    this.processManager = options.processManager;
    this.watchdog = options.watchdog;
    this.mediaUrlBuilder = options.mediaUrlBuilder ?? buildRelativeMediaViewUrl;
    if (options.getActiveInputDir) this.getActiveInputDirFn = options.getActiveInputDir;
    if (options.getActiveFrozenInputDir) {
      this.getActiveFrozenInputDirFn = options.getActiveFrozenInputDir;
    }
    if (options.resolveSharedDir) this.resolveSharedDirFn = options.resolveSharedDir;
    if (options.resolveExtraLoraDirs) this.resolveExtraLoraDirsFn = options.resolveExtraLoraDirs;
    if (options.getCurrentGateMode) this.getCurrentGateModeFn = options.getCurrentGateMode;
    this.getSystemIdleMs = options.getSystemIdleMs ?? queryWindowsSystemIdleMs;
    this.idlePollIntervalMs = Math.max(25, options.idlePollIntervalMs ?? 5_000);
    this.cancelConfirmTimeoutMs = Math.max(100, options.cancelConfirmTimeoutMs ?? 5_000);
    this.cancelPollIntervalMs = Math.max(10, options.cancelPollIntervalMs ?? 40);
    this.now = options.now ?? (() => Date.now());
    this.onJobUpdated = options.onJobUpdated;
    this.onPreviewFrame = options.onPreviewFrame;
    this.onDeadlockTerminated = options.onDeadlockTerminated;
    this.onVramPurged = options.onVramPurged;
    this.onBackgroundPurgeError = options.onBackgroundPurgeError;
    this.onIdleStateChanged = options.onIdleStateChanged;
    if (options.pinFsOps) this.pinFsOps = options.pinFsOps;

    this.unsubscribeStepOutput = this.processManager.onStepOutput((evt) => {
      const parsed = this.watchdog.recordProcessOutputLine(evt.line);
      if (parsed?.secPerIter !== undefined && this.activeRun && !this.activeRun.settled) {
        this.updateJobRecord(this.activeRun.entry, {
          secPerIter: parsed.secPerIter,
        });
      }
    });

    this.unsubscribeUnexpectedExit = this.processManager.onUnexpectedExit(({ code, signal }) => {
      this.modelsPotentiallyLoaded = false;
      this.clearUncertainBackendBarrier();
      if (this.activeRun && !this.activeRun.deadlockOwned && !this.activeRun.settled) {
        this.activeRun.finish(
          'failed',
          `ComfyUI 后端进程异常退出（code=${String(code)}, signal=${String(signal)}）`,
        );
      }
      void this.pump();
    });

    this.unsubscribeBackendState = this.processManager.onStateChange((nextState) => {
      if (
        nextState === 'cold_stopped' &&
        this.uncertainBackendContext?.externalUnmanaged !== true
      ) {
        this.clearUncertainBackendBarrier();
        void this.pump();
      }
    });
  }

  getQueueDepth(): number {
    const activeNormal =
      this.activeRun && this.activeRun.entry.lane === 'normal' && !this.activeRun.settled ? 1 : 0;
    return this.normalQueue.length + activeNormal;
  }

  getIdleQueueDepth(): number {
    const activeIdle =
      this.activeRun && this.activeRun.entry.lane === 'idle' && !this.activeRun.settled ? 1 : 0;
    return this.idleQueue.length + activeIdle;
  }

  getJobsSnapshot(): QueueJobRecord[] {
    return [...this.jobsById.values()].map((e) => e.record);
  }

  getJob(jobId: string): QueueJobRecord | undefined {
    return this.jobsById.get(jobId)?.record;
  }

  getRecoveryOffersSnapshot(): DeadlockRecoveryOffer[] {
    return [...this.recoveryOffers.values()];
  }

  getRecoveryOffer(jobId: string): DeadlockRecoveryOffer | undefined {
    return this.recoveryOffers.get(jobId);
  }

  getPurgeCount(): number {
    return this.purgeCount;
  }

  getPurgeAuditSnapshot(): PurgeAuditSnapshot {
    return {
      purgeCount: this.purgeCount,
      manualPurgeCount: this.manualPurgeCount,
      autoPurgeCount: this.autoPurgeCount,
      lastPurgeReason: this.lastPurgeReason,
      lastPurgeAt: this.lastPurgeAt,
      lastPurgeReclaimedVramBytes: this.lastPurgeReclaimedVramBytes,
    };
  }

  getIdlePolicyState(): IdleQueuePolicyState {
    return {
      awayModeEnabled: this.awayModeEnabled,
      autoIdleDetectionEnabled: this.autoIdleDetectionEnabled,
      systemIdleThresholdMs: this.systemIdleThresholdMs,
      pauseOnUserReturn: this.pauseOnUserReturn,
      pausedByReturn: this.pausedByReturn,
      autoIdleActive: this.autoIdleActive,
      lastObservedSystemIdleMs: this.lastObservedSystemIdleMs,
    };
  }

  /**
   * Called by Watchdog's `onDeadlockDetected` hook right BEFORE killing the backend process
   * so closing WebSocket streams do not misclassify the deadlocked job as a generic crash.
   */
  notifyWatchdogDeadlockDetected(jobId: string): void {
    this.processManager.markDeadlocked();
    this.modelsPotentiallyLoaded = false;
    this.clearAutoPurgeTimer();

    if (!this.deadlockRecoveryBarrier) {
      this.deadlockRecoveryBarrier = new Promise<void>((resolve) => {
        this.resolveDeadlockBarrier = resolve;
      });
    }

    if (this.activeRun && this.activeRun.entry.record.jobId === jobId) {
      this.activeRun.deadlockOwned = true;
      this.activeRun.wsSession?.close();
      this.activeRun.wsSession = null;
    }
  }

  /**
   * Called by Watchdog's `onDeadlockRecovered` hook after hard kill & 8s cold restart succeed.
   * Marks job `deadlocked_terminated` with `retryForbiddenSameSeed: true` and NEVER auto-requeues it.
   */
  handleWatchdogDeadlockRecovered(params: {
    readonly jobId: string;
    readonly deadlockNodeId?: string;
    readonly offer: DeadlockRecoveryOffer;
  }): void {
    this.modelsPotentiallyLoaded = false;
    const entry = this.jobsById.get(params.jobId);
    if (entry) {
      this.recoveryOffers.set(params.jobId, params.offer);
      this.updateJobRecord(
        entry,
        {
          status: 'deadlocked_terminated',
          retryForbiddenSameSeed: true,
          finishedAt: new Date(this.now()).toISOString(),
          errorMessage: params.offer.reasonZh,
          ...(params.deadlockNodeId ? { deadlockNodeId: params.deadlockNodeId } : {}),
        },
        false,
      );
      if (this.activeRun?.entry.record.jobId === params.jobId) {
        this.activeRun.finish('deadlock');
      }
      this.onJobUpdated?.(entry.record);
      this.onDeadlockTerminated?.({
        job: entry.record,
        recoveryOffer: params.offer,
      });
    }

    this.clearUncertainBackendBarrier();
    const release = this.resolveDeadlockBarrier;
    this.resolveDeadlockBarrier = null;
    this.deadlockRecoveryBarrier = null;
    release?.();

    void this.pump();
  }

  handleWatchdogRecoveryFailed(jobId: string, error: Error): void {
    const matchingRun = this.activeRun?.entry.record.jobId === jobId ? this.activeRun : null;
    // R1-10 P0: Managed restart failed or external unmanaged instance refused restart ->
    // the original job/process MAY STILL BE ALIVE! Engage `uncertainBackendBarrier` BEFORE
    // finishing the run or releasing `deadlockRecoveryBarrier` so Job B NEVER overlaps!
    this.engageUncertainBackendBarrier({
      externalUnmanaged: this.processManager.isExternalUnmanagedInstance,
      wasAccepted: matchingRun ? matchingRun.submitPhase === 'accepted' : false,
      ...(matchingRun ? { promptId: matchingRun.promptId } : {}),
    });

    const entry = this.jobsById.get(jobId);
    if (entry) {
      this.updateJobRecord(entry, {
        status: 'deadlocked_terminated',
        retryForbiddenSameSeed: true,
        finishedAt: new Date(this.now()).toISOString(),
        errorMessage: `Watchdog 重启恢复失败：${error.message}（已锁定串行槽位，直至确认原作业终结或原进程退出）`,
      });
      if (matchingRun) {
        matchingRun.finish('deadlock');
      }
    }
    const release = this.resolveDeadlockBarrier;
    this.resolveDeadlockBarrier = null;
    this.deadlockRecoveryBarrier = null;
    release?.();
  }

  isModelsPotentiallyLoaded(): boolean {
    return this.modelsPotentiallyLoaded;
  }

  getLastPurgeError(): string | null {
    return this.lastPurgeError;
  }

  private engageUncertainBackendBarrier(ctx: {
    readonly externalUnmanaged: boolean;
    readonly promptId?: string;
    readonly wasAccepted: boolean;
  }): void {
    this.uncertainBackendContext = {
      externalUnmanaged: ctx.externalUnmanaged,
      ...(ctx.promptId ? { promptId: ctx.promptId } : {}),
      wasAccepted: ctx.wasAccepted,
    };
    if (!this.uncertainBackendBarrier) {
      this.uncertainBackendBarrier = new Promise<void>((resolve) => {
        this.resolveUncertainBackendBarrier = resolve;
      });
    }
    this.scheduleUncertainBackendMonitor();
  }

  private clearUncertainBackendBarrier(): void {
    if (this.uncertainBackendMonitorTimer) {
      clearTimeout(this.uncertainBackendMonitorTimer);
      this.uncertainBackendMonitorTimer = null;
    }
    this.uncertainBackendContext = null;
    const release = this.resolveUncertainBackendBarrier;
    this.resolveUncertainBackendBarrier = null;
    this.uncertainBackendBarrier = null;
    release?.();
  }

  private scheduleUncertainBackendMonitor(): void {
    if (this.disposed || !this.uncertainBackendBarrier || this.uncertainBackendMonitorTimer) {
      return;
    }
    const timer = setTimeout(() => {
      this.uncertainBackendMonitorTimer = null;
      void this.probeUncertainBackendTerminalState();
    }, this.cancelPollIntervalMs);
    timer.unref?.();
    this.uncertainBackendMonitorTimer = timer;
  }

  private assertValidQueueSnapshot(raw: unknown): {
    readonly queueRunning: readonly unknown[];
    readonly queuePending: readonly unknown[];
  } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Invalid ComfyUI queue snapshot: expected object');
    }
    const rec = raw as Record<string, unknown>;
    if (!Array.isArray(rec.queueRunning) || !Array.isArray(rec.queuePending)) {
      throw new Error(
        'Invalid ComfyUI queue snapshot: missing queueRunning/queuePending arrays',
      );
    }
    if (
      !rec.queueRunning.every((item) => isValidComfyQueueEntry(item)) ||
      !rec.queuePending.every((item) => isValidComfyQueueEntry(item))
    ) {
      throw new Error('Invalid ComfyUI queue snapshot: malformed queue tuple');
    }
    return {
      queueRunning: rec.queueRunning,
      queuePending: rec.queuePending,
    };
  }

  private assertValidHistorySnapshot(raw: unknown): ComfyPromptHistoryEntry | null {
    if (raw === null) {
      return null;
    }
    if (!isConfirmedTerminalHistoryEntry(raw)) {
      throw new Error('Invalid or non-terminal ComfyUI history entry');
    }
    return raw;
  }

  private async probeUncertainBackendTerminalState(): Promise<void> {
    if (this.disposed || !this.uncertainBackendBarrier || !this.uncertainBackendContext) {
      return;
    }
    const ctx = this.uncertainBackendContext;
    if (
      ctx.promptId &&
      typeof this.comfyClient.getQueue === 'function' &&
      typeof this.comfyClient.getHistory === 'function'
    ) {
      try {
        const wasAcceptedBeforeQueueQuery = ctx.wasAccepted;
        const queueInfo = this.assertValidQueueSnapshot(await this.comfyClient.getQueue());
        if (
          this.disposed ||
          !this.uncertainBackendBarrier ||
          this.uncertainBackendContext !== ctx
        ) {
          return;
        }
        if (this.isPromptInQueue(queueInfo, ctx.promptId)) {
          ctx.wasAccepted = true;
        } else {
          const history = this.assertValidHistorySnapshot(
            await this.comfyClient.getHistory(ctx.promptId),
          );
          if (
            this.disposed ||
            !this.uncertainBackendBarrier ||
            this.uncertainBackendContext !== ctx
          ) {
            return;
          }
          if (history !== null || wasAcceptedBeforeQueueQuery) {
            this.clearUncertainBackendBarrier();
            void this.pump();
            return;
          }
        }
      } catch {
        // Backend still unreachable, wedged, or returned incomplete queue/history payload -> keep uncertainBackendBarrier locked!
      }
    }
    if (!this.disposed && this.uncertainBackendBarrier !== null) {
      this.scheduleUncertainBackendMonitor();
    }
  }

  private resolveFrozenStagingDir(): string {
    return this.getActiveFrozenInputDirFn
      ? this.getActiveFrozenInputDirFn()
      : this.processManager.activeFrozenInputDir;
  }

  resolveEffectiveSharedDirSync(): string {
    if (this.resolveSharedDirFn) {
      const maybeSync = this.resolveSharedDirFn();
      if (typeof maybeSync === 'string') {
        const trimmed = maybeSync.trim();
        this.cachedResolvedSharedDir = trimmed;
        return trimmed;
      }
      void Promise.resolve(maybeSync)
        .then((resolved) => {
          if (typeof resolved === 'string' && resolved.trim()) {
            this.cachedResolvedSharedDir = resolved.trim();
          }
        })
        .catch(() => {});
      if (this.cachedResolvedSharedDir) {
        return this.cachedResolvedSharedDir;
      }
    }

    const configured = this.settings.comfySharedDir?.trim() ?? '';
    if (!configured) return '';
    if (
      this.settings.simulatorMode === 'rx9070xt_twin' &&
      configured.replace(/\//g, '\\').toLowerCase() === 'e:\\comfy-desktop\\comfyui-shared'
    ) {
      try {
        accessSync(configured);
        return configured;
      } catch {
        return path.join(os.tmpdir(), 'dsh-comfy-scratch-shared-twin');
      }
    }
    return configured;
  }

  private async resolveEffectiveSharedDirAsync(): Promise<string> {
    if (this.resolveSharedDirFn) {
      const resolved = (await this.resolveSharedDirFn()).trim();
      if (resolved) {
        this.cachedResolvedSharedDir = resolved;
      }
      return resolved;
    }
    return this.resolveEffectiveSharedDirSync();
  }

  private verifyPinnedLoraShaSync(workspace: ScratchWorkspaceAst): CompileDiagnostic | null {
    const sharedDir = this.resolveEffectiveSharedDirSync();
    const lorasBase = sharedDir ? path.resolve(sharedDir, 'models', 'loras') : null;

    for (const block of Object.values(workspace.blocks)) {
      if (block.kind !== 'lora_stack_item' || block.disabled) continue;
      const expectedSha =
        typeof block.params.expectedLoraSha256 === 'string'
          ? block.params.expectedLoraSha256.trim().toLowerCase()
          : '';
      if (!expectedSha) continue;
      const loraName =
        typeof block.params.loraName === 'string' ? block.params.loraName.trim() : '';
      if (!loraName) continue;

      if (lorasBase) {
        const candidatePath = path.resolve(lorasBase, loraName);
        if (!isPathInsideRoot(lorasBase, candidatePath, { allowEqual: false })) {
          return {
            code: 'E_LORA_ARTIFACT_SUPERSEDED',
            severity: 'BLOCK',
            blockId: block.id,
            messageZh: `验收画布绑定的 LoRA 路径「${loraName}」超出安全目录边界，已拦截提交。`,
            remediationZh: '请从最新炼丹会话重新生成验收画布。',
          };
        }
        const committed = getCommittedWeightRecord(candidatePath);
        if (committed && committed.sha256 !== expectedSha) {
          return {
            code: 'E_LORA_ARTIFACT_SUPERSEDED',
            severity: 'BLOCK',
            blockId: block.id,
            messageZh: `验收画布绑定的 LoRA 权重「${loraName}」已被新权重覆盖替换（期望 sha256=${expectedSha.slice(0, 12)}…，当前=${committed.sha256.slice(0, 12)}…），禁止错挂旧摘要出图。`,
            remediationZh: '请使用最新完成的炼丹会话重新生成验收画布。',
          };
        }
        try {
          const diskBytes = readFileSync(candidatePath);
          const actualSha = createHash('sha256').update(diskBytes).digest('hex');
          if (actualSha !== expectedSha) {
            return {
              code: 'E_LORA_ARTIFACT_SUPERSEDED',
              severity: 'BLOCK',
              blockId: block.id,
              messageZh: `验收画布绑定的磁盘 LoRA 权重「${loraName}」摘要不匹配（期望 sha256=${expectedSha.slice(0, 12)}…，实际=${actualSha.slice(0, 12)}…），已拦截错挂提交。`,
              remediationZh: '请使用最新完成的炼丹会话重新生成验收画布。',
            };
          }
        } catch {
          return {
            code: 'E_LORA_ARTIFACT_SUPERSEDED',
            severity: 'BLOCK',
            blockId: block.id,
            messageZh: `未找到验收画布绑定的 LoRA 权重文件「${loraName}」，已拦截提交。`,
            remediationZh: '请确认权重文件存在或重新安装后再试。',
          };
        }
      }
    }
    return null;
  }

  /**
   * R1-17 P1: Verifies LoRA weights under `runWithWeightCommitLock` AND materializes content-addressed
   * immutable `<arch>/_pinned/<sha256>.safetensors` (`0o444`) files so concurrent `LoraHub`/`TrainerHub`
   * overwrites between verification, mask inspection, WS handshake, `POST /prompt`, and ComfyUI's lazy
   * `LoraLoader` execution can NEVER swap the loaded bytes!
   */
  private async verifyAndPinLoraWeightsAsync(workspace: ScratchWorkspaceAst): Promise<{
    readonly error: string | null;
    readonly pinnedLoraPaths: Readonly<Record<string, string>>;
  }> {
    const sharedDirRaw = await this.resolveEffectiveSharedDirAsync();
    if (!sharedDirRaw) {
      return { error: null, pinnedLoraPaths: {} };
    }
    const lorasBase = path.resolve(sharedDirRaw, 'models', 'loras');
    const pinnedLoraPaths: Record<string, string> = {};

    for (const block of Object.values(workspace.blocks)) {
      if (block.kind !== 'lora_stack_item' || block.disabled) continue;
      const expectedSha =
        typeof block.params.expectedLoraSha256 === 'string'
          ? block.params.expectedLoraSha256.trim().toLowerCase()
          : '';
      const loraName =
        typeof block.params.loraName === 'string' ? block.params.loraName.trim() : '';
      if (!loraName) continue;

      const candidatePath = path.resolve(lorasBase, loraName);
      if (!isPathInsideRoot(lorasBase, candidatePath, { allowEqual: false })) {
        return {
          error: `提交后端前检测到 LoRA 路径「${loraName}」越出安全目录边界，已终止提交。`,
          pinnedLoraPaths: {},
        };
      }

      // R1-17 P1: Acquire `candidatePath` commit lock ONLY across source snapshot read & SHA check,
      // releasing it BEFORE calling `materializeImmutablePinnedFileWithinRealRoot` (which locks the
      // canonical `_pinned` target once), preventing nested-lock deadlocks when `candidatePath` is
      // ALREADY an immutable `_pinned/<sha256>.safetensors` artifact!
      const sourceOutcome = await runWithWeightCommitLock(
        candidatePath,
        async (): Promise<
          | { readonly error: string }
          | { readonly bytes: Buffer; readonly actualSha: string }
          | { readonly skipUnpinnedMissing: true }
        > => {
          if (expectedSha) {
            const committed = getCommittedWeightRecord(candidatePath);
            if (committed && committed.sha256 !== expectedSha) {
              return {
                error: `提交后端前检测到验收画布绑定的 LoRA 权重「${loraName}」已被替换（期望 sha256=${expectedSha.slice(0, 12)}…，当前=${committed.sha256.slice(0, 12)}…），已终止提交。`,
              };
            }
          }

          let read = await readFileWithinRealRoot(lorasBase, candidatePath).catch((err) => {
            if (err instanceof PathBoundaryViolationError) {
              throw err;
            }
            return null;
          });

          if (!read && this.resolveExtraLoraDirsFn) {
            for (const extraDir of this.resolveExtraLoraDirsFn()) {
              const resolvedExtraRoot = path.resolve(extraDir);
              const extraCandidate = path.resolve(resolvedExtraRoot, loraName);
              if (!isPathInsideRoot(resolvedExtraRoot, extraCandidate, { allowEqual: false })) {
                continue;
              }
              read = await readFileWithinRealRoot(resolvedExtraRoot, extraCandidate).catch(
                () => null,
              );
              if (read) {
                break;
              }
            }
          }

          if (!read) {
            if (expectedSha) {
              return {
                error: `提交后端前无法核验验收画布绑定的 LoRA 权重「${loraName}」，已终止提交。`,
              };
            }
            return { skipUnpinnedMissing: true };
          }

          const actualSha = createHash('sha256').update(read.bytes).digest('hex');
          if (expectedSha && actualSha !== expectedSha) {
            return {
              error: `提交后端前检测到磁盘 LoRA 权重「${loraName}」摘要变更（期望 sha256=${expectedSha.slice(0, 12)}…，实际=${actualSha.slice(0, 12)}…），禁止错挂旧摘要运行。`,
            };
          }

          return { bytes: read.bytes, actualSha };
        },
      ).catch((err: unknown) => ({
        error: `核验并固化不可变 LoRA 权重「${loraName}」失败：${err instanceof Error ? err.message : String(err)}`,
      }));

      if ('error' in sourceOutcome) {
        return { error: sourceOutcome.error, pinnedLoraPaths: {} };
      }
      if ('skipUnpinnedMissing' in sourceOutcome) {
        continue;
      }

      const normalizedRel = loraName.replace(/\\/g, '/').replace(/^\/+/, '');
      const rawRelDir = path.posix.dirname(normalizedRel);
      const cleanRelDir =
        rawRelDir === '.' || rawRelDir === '_pinned'
          ? ''
          : rawRelDir.endsWith('/_pinned')
            ? rawRelDir.slice(0, -'/_pinned'.length)
            : rawRelDir;
      const pinnedRelPath = cleanRelDir
        ? `${cleanRelDir}/_pinned/${sourceOutcome.actualSha}.safetensors`
        : `_pinned/${sourceOutcome.actualSha}.safetensors`;

      try {
        await materializeImmutablePinnedFileWithinRealRoot({
          rootDir: lorasBase,
          pinnedRelPath,
          expectedBytes: sourceOutcome.bytes,
          expectedSha256: sourceOutcome.actualSha,
          ...(this.pinFsOps ? { fsOps: this.pinFsOps } : {}),
        });
      } catch (err) {
        return {
          error: `核验并固化不可变 LoRA 权重「${loraName}」失败：${err instanceof Error ? err.message : String(err)}`,
          pinnedLoraPaths: {},
        };
      }

      pinnedLoraPaths[block.id] = pinnedRelPath;
    }

    return { error: null, pinnedLoraPaths };
  }

  private async resolveMaskMetricsForWorkspaceAsync(
    workspace: ScratchWorkspaceAst,
  ): Promise<{
    readonly workspace: ScratchWorkspaceAst;
    readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
    readonly measuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
    readonly requireHostMaskMeasurement: boolean;
  }> {
    const hasInpaint = Object.values(workspace.blocks).some(
      (b) => b.kind === 'image_load_inpaint_mask' && !b.disabled,
    );
    const hasRefInputs = Object.values(workspace.blocks).some(
      (b) =>
        (b.kind === 'image_load_img2img' || b.kind === 'controlnet_guidance') && !b.disabled,
    );
    if (!hasInpaint && !hasRefInputs) {
      return { workspace, requireHostMaskMeasurement: false };
    }
    const inputDir = this.getActiveInputDirFn
      ? this.getActiveInputDirFn()
      : this.processManager.activeInputDir;
    const frozenDir = this.resolveFrozenStagingDir();

    let nextWorkspace = workspace;
    let measuredMasks: Readonly<Record<string, MeasuredInpaintMaskInfo>> | undefined;
    let measuredInputImages: Readonly<Record<string, MeasuredInputImageInfo>> | undefined;

    if (hasInpaint) {
      const m = await measureWorkspaceInpaintMasks(nextWorkspace, inputDir, frozenDir);
      measuredMasks = m.measuredMasks;
      nextWorkspace = m.hydratedWorkspace;
    }
    if (hasRefInputs) {
      const r = await measureWorkspaceInputImages(nextWorkspace, inputDir, frozenDir);
      measuredInputImages = r.measuredInputImages;
      nextWorkspace = r.hydratedWorkspace;
    }
    return {
      workspace: nextWorkspace,
      ...(measuredMasks ? { measuredMasks } : {}),
      ...(measuredInputImages ? { measuredInputImages } : {}),
      requireHostMaskMeasurement: true,
    };
  }

  private resolveMaskMetricsForWorkspace(
    workspace: ScratchWorkspaceAst,
    explicitMeasured?: Readonly<Record<string, MeasuredInpaintMaskInfo>>,
    explicitInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>,
  ): {
    readonly workspace: ScratchWorkspaceAst;
    readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
    readonly measuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
    readonly requireHostMaskMeasurement: boolean;
  } {
    const hasInpaint = Object.values(workspace.blocks).some(
      (b) => b.kind === 'image_load_inpaint_mask' && !b.disabled,
    );
    const hasRefInputs = Object.values(workspace.blocks).some(
      (b) =>
        (b.kind === 'image_load_img2img' || b.kind === 'controlnet_guidance') && !b.disabled,
    );
    if (!hasInpaint && !hasRefInputs) {
      return { workspace, requireHostMaskMeasurement: false };
    }
    if (
      (!hasInpaint || explicitMeasured !== undefined) &&
      (!hasRefInputs || explicitInputImages !== undefined)
    ) {
      return {
        workspace,
        ...(explicitMeasured ? { measuredMasks: explicitMeasured } : {}),
        ...(explicitInputImages ? { measuredInputImages: explicitInputImages } : {}),
        requireHostMaskMeasurement: true,
      };
    }
    const inputDir = this.getActiveInputDirFn
      ? this.getActiveInputDirFn()
      : this.processManager.activeInputDir;
    const frozenDir = this.resolveFrozenStagingDir();
    let nextWorkspace = workspace;
    let measuredMasks = explicitMeasured;
    let measuredInputImages = explicitInputImages;
    if (hasInpaint && !measuredMasks) {
      const m = measureWorkspaceInpaintMasksSync(nextWorkspace, inputDir, frozenDir);
      measuredMasks = m.measuredMasks;
      nextWorkspace = m.hydratedWorkspace;
    }
    if (hasRefInputs && !measuredInputImages) {
      const r = measureWorkspaceInputImagesSync(nextWorkspace, inputDir, frozenDir);
      measuredInputImages = r.measuredInputImages;
      nextWorkspace = r.hydratedWorkspace;
    }
    return {
      workspace: nextWorkspace,
      ...(measuredMasks ? { measuredMasks } : {}),
      ...(measuredInputImages ? { measuredInputImages } : {}),
      requireHostMaskMeasurement: true,
    };
  }

  submitWorkspace(params: SubmitWorkspaceParams): SubmitWorkspaceResult {
    const targetQueue: QueueLane = params.targetQueue ?? 'normal';
    const maskCheck = this.resolveMaskMetricsForWorkspace(
      params.workspace,
      params.measuredMasks,
      params.measuredInputImages,
    );
    const compiled = compileWorkspaceAst(maskCheck.workspace, {
      ...(params.seedOverride !== undefined ? { seedOverride: params.seedOverride } : {}),
      ...(maskCheck.measuredMasks ? { measuredMasks: maskCheck.measuredMasks } : {}),
      ...(maskCheck.measuredInputImages
        ? { measuredInputImages: maskCheck.measuredInputImages }
        : {}),
      ...(params.requireHostMaskMeasurement ?? maskCheck.requireHostMaskMeasurement
        ? { requireHostMaskMeasurement: true }
        : {}),
    });

    if (!compiled.ok || !compiled.comfyPrompt) {
      return {
        accepted: false,
        status: 'blocked_by_guardrails',
        compiled,
      };
    }

    const loraSupersedeDiag = this.verifyPinnedLoraShaSync(maskCheck.workspace);
    if (loraSupersedeDiag) {
      return {
        accepted: false,
        status: 'blocked_by_guardrails',
        compiled: {
          ...compiled,
          ok: false,
          diagnostics: [...compiled.diagnostics, loraSupersedeDiag],
          summaryZh: loraSupersedeDiag.messageZh,
        },
      };
    }

    if (maskCheck.workspace.gateMode === 'review_first' && params.userApproved !== true) {
      return {
        accepted: false,
        status: 'awaiting_user_approval',
        compiled,
        preparedWorkspace: applySeedToWorkspace(maskCheck.workspace, compiled.seed),
      };
    }

    if (this.watchdog.isSeedForbidden(maskCheck.workspace.workspaceId, compiled.seed)) {
      throw new SameSeedForbiddenError(compiled.seed);
    }

    const nowIso = new Date(this.now()).toISOString();
    const totalSteps = computeTotalStepsFromPrompt(
      compiled.comfyPrompt,
      compiled.arch,
      compiled.tier,
    );
    const jobRecord: QueueJobRecord = {
      jobId: `job_${randomUUID()}`,
      workspaceId: maskCheck.workspace.workspaceId,
      arch: compiled.arch,
      tier: compiled.tier,
      seed: compiled.seed,
      status: targetQueue === 'idle' ? 'idle_queued' : 'queued',
      progressStep: 0,
      totalSteps,
      outputImageUrls: [],
      retryForbiddenSameSeed: false,
      createdAt: nowIso,
    };

    const entry: InternalJobEntry = {
      record: jobRecord,
      lane: targetQueue,
      workspaceSnapshot: applySeedToWorkspace(maskCheck.workspace, compiled.seed),
      comfyPrompt: compiled.comfyPrompt,
    };

    this.jobsById.set(jobRecord.jobId, entry);
    if (targetQueue === 'idle') {
      this.idleQueue.push(entry);
      this.ensureIdlePollTimer();
    } else {
      this.normalQueue.push(entry);
      this.clearAutoPurgeTimer();
    }

    this.onJobUpdated?.(entry.record);
    void this.pump();

    return {
      accepted: true,
      status: 'enqueued',
      job: entry.record,
      compiled,
    };
  }

  /**
   * Executes the "换新 Seed 降档重试" flow for a deadlocked job.
   * - Strictly rejects retrying with the forbidden deadlocked seed!
   * - Enforces the CURRENT active canvas `gateMode` (never hardcodes `userApproved: true`; R1-08).
   */
  retryDeadlockedJob(jobId: string, options?: RetryDeadlockedJobOptions): SubmitWorkspaceResult {
    const entry = this.jobsById.get(jobId);
    if (!entry || entry.record.status !== 'deadlocked_terminated') {
      throw new Error(`未找到处于死锁终止态的任务: ${jobId}`);
    }

    const offer = this.recoveryOffers.get(jobId);
    const forbiddenSeed = entry.record.seed;

    if (
      options?.seed !== undefined &&
      (Math.trunc(options.seed) === forbiddenSeed ||
        this.watchdog.isSeedForbidden(entry.record.workspaceId, options.seed))
    ) {
      throw new SameSeedForbiddenError(Math.trunc(options.seed));
    }

    const replacementSeed =
      options?.seed !== undefined
        ? Math.max(1, Math.trunc(Math.abs(options.seed)))
        : (offer?.suggestedSeed ??
          this.watchdog.generateReplacementSeed(forbiddenSeed, entry.record.workspaceId));

    if (replacementSeed === forbiddenSeed) {
      throw new SameSeedForbiddenError(forbiddenSeed);
    }

    const targetTier: HardwareTierId =
      options?.tier ?? offer?.downgradedTier ?? entry.record.tier;

    // R1-08: Always enforce CURRENT canvas gate mode rather than stale pre-deadlock job snapshot!
    const effectiveGateMode: ExecutionGateMode =
      options?.currentGateMode ??
      this.getCurrentGateModeFn?.() ??
      entry.workspaceSnapshot.gateMode;

    const downgradedWorkspace: ScratchWorkspaceAst = {
      ...applySeedToWorkspace(
        applyHardwareTierToWorkspace(entry.workspaceSnapshot, targetTier),
        replacementSeed,
      ),
      gateMode: effectiveGateMode,
    };

    const retryResult = this.submitWorkspace({
      workspace: downgradedWorkspace,
      targetQueue: options?.targetQueue ?? entry.lane,
      seedOverride: replacementSeed,
      userApproved: options?.userApproved === true,
    });
    if (retryResult.accepted) {
      this.recoveryOffers.delete(jobId);
    }
    return retryResult;
  }

  async cancelJob(jobId: string): Promise<QueueJobRecord | null> {
    const normalIdx = this.normalQueue.findIndex((e) => e.record.jobId === jobId);
    if (normalIdx >= 0) {
      const [removed] = this.normalQueue.splice(normalIdx, 1);
      if (removed) {
        this.updateJobRecord(removed, {
          status: 'cancelled',
          finishedAt: new Date(this.now()).toISOString(),
        });
        return removed.record;
      }
    }

    const idleIdx = this.idleQueue.findIndex((e) => e.record.jobId === jobId);
    if (idleIdx >= 0) {
      const [removed] = this.idleQueue.splice(idleIdx, 1);
      if (removed) {
        this.updateJobRecord(removed, {
          status: 'cancelled',
          finishedAt: new Date(this.now()).toISOString(),
        });
        return removed.record;
      }
    }

    // R1-10: Bind local run handle + register cancel fence BEFORE any await so:
    // 1. Job B NEVER starts before A's /interrupt request AND A's terminal state have BOTH settled;
    // 2. `POST /interrupt` carries `{ prompt_id: targetRun.promptId }`;
    // 3. While `submitPhase === 'submitting'`, cancellation waits for submit settlement and NEVER settles
    //    `cancelled` prematurely on a transiently empty `/queue`.
    const targetRun = this.activeRun;
    if (targetRun && targetRun.entry.record.jobId === jobId && !targetRun.deadlockOwned) {
      targetRun.cancelRequested = true;

      let releaseCancelFence!: () => void;
      const myCancelFence = new Promise<void>((resolve) => {
        releaseCancelFence = resolve;
      });
      const prevFence = targetRun.cancelOperationPromise;
      targetRun.cancelOperationPromise = prevFence
        ? Promise.all([prevFence, myCancelFence]).then(() => {})
        : myCancelFence;

      try {
        // Phase 1: If prompt was never submitted yet (still cold-starting / opening WS), safe to cancel locally
        if (targetRun.submitPhase === 'not_submitted') {
          targetRun.finish('cancelled');
          return targetRun.entry.record;
        }

        // Phase 2: If `POST /prompt` is currently in flight (`submitting`), wait for submission outcome FIRST
        if (targetRun.submitPhase === 'submitting' && targetRun.submitPromise) {
          await targetRun.submitPromise.catch(() => {});
          if (targetRun.settled || targetRun.deadlockOwned) {
            return targetRun.entry.record;
          }
          // R1-10 P0: ONLY settle `cancelled` locally when backend DEFINITIVELY rejected/never received prompt!
          // If `submitPhase === 'unknown_submitted'` (response timeout/drop), proceed to interrupt & reconcile!
          if ((targetRun.submitPhase as BackendSubmitPhase) === 'not_submitted') {
            targetRun.finish('cancelled');
            return targetRun.entry.record;
          }
        }

        // Phase 3: Prompt was accepted OR submission outcome is unknown (`unknown_submitted`) ->
        // send prompt-scoped `POST /interrupt { prompt_id }` and verify terminal state via `/queue` + `/history`!
        let interruptErr: Error | null = null;
        try {
          await this.comfyClient.interrupt({ promptId: targetRun.promptId });
        } catch (err) {
          if (targetRun.settled) {
            return targetRun.entry.record;
          }
          interruptErr = err instanceof Error ? err : new Error(String(err));
          if (targetRun.submitPhase === 'accepted') {
            // Interrupt failed while backend is known executing targetRun -> DO NOT settle or free serial slot!
            targetRun.cancelRequested = false;
            throw interruptErr;
          }
        }

        if (targetRun.settled) {
          return targetRun.entry.record;
        }

        if (targetRun.submitPhase === 'unknown_submitted' && interruptErr) {
          targetRun.cancelRequested = false;
          throw interruptErr;
        }

        await this.waitForBackendCancelConfirmation(targetRun);
        return targetRun.entry.record;
      } finally {
        releaseCancelFence();
      }
    }

    return this.jobsById.get(jobId)?.record ?? null;
  }

  private isPromptInQueue(
    queueInfo: { readonly queueRunning: readonly unknown[]; readonly queuePending: readonly unknown[] },
    promptId: string,
  ): boolean {
    const checkList = (items: readonly unknown[]): boolean =>
      items.some((item) => Array.isArray(item) && item[1] === promptId);
    return checkList(queueInfo.queueRunning) || checkList(queueInfo.queuePending);
  }

  private settleFromCompletedHistory(
    targetRun: ActiveRunControl,
    history: ComfyPromptHistoryEntry,
    fallbackErrorMsg: string,
  ): void {
    if (history.status.completed && history.status.status_str === 'success') {
      const urls: string[] = [];
      for (const outVal of Object.values(history.outputs)) {
        for (const img of outVal.images ?? []) {
          urls.push(this.mediaUrlBuilder(img));
        }
      }
      if (urls.length > 0) {
        this.updateJobRecord(targetRun.entry, { outputImageUrls: urls }, false);
      }
      targetRun.finish('succeeded');
      return;
    }
    if (history.status.status_str === 'error') {
      targetRun.finish('failed', fallbackErrorMsg);
      return;
    }
    targetRun.finish(targetRun.cancelRequested ? 'cancelled' : 'failed', fallbackErrorMsg);
  }

  /**
   * R1-10 P0: Reconciles an ambiguous backend run (e.g. `POST /prompt` response timeout/drop OR
   * mid-run WebSocket disconnect) before EVER allowing `executeSingleJob` to release the serial slot!
   * Only releases the slot after `/queue` + `/history/{promptId}` prove `promptId` is no longer active
   * OR after `processManager.forceKillAndRestart()` completes a clean backend recovery.
   */
  private reconcileBackendRunUntilTerminal(
    targetRun: ActiveRunControl,
    fallbackErrorMsg: string,
  ): Promise<void> {
    if (targetRun.reconcilePromise) {
      return targetRun.reconcilePromise;
    }

    const runReconcile = async (): Promise<void> => {
      if (targetRun.submitPromise) {
        await targetRun.submitPromise.catch(() => {});
      }
      if (targetRun.settled || targetRun.deadlockOwned) return;

      if (targetRun.submitPhase === 'not_submitted') {
        targetRun.finish(targetRun.cancelRequested ? 'cancelled' : 'failed', fallbackErrorMsg);
        return;
      }

      const deadline = this.now() + this.cancelConfirmTimeoutMs;
      const promptId = targetRun.promptId;

      while (!targetRun.settled && !targetRun.deadlockOwned && !this.disposed) {
        const remaining = deadline - this.now();
        if (remaining <= 0) {
          break;
        }

        if (targetRun.cancelRequested && typeof this.comfyClient.interrupt === 'function') {
          await this.comfyClient.interrupt({ promptId }).catch(() => {});
        }

        if (typeof this.comfyClient.getQueue === 'function') {
          try {
            // R1-10 P0: Snapshot acceptance BEFORE issuing `getQueue()`!
            // If a WS frame or HTTP response transitions `submitPhase -> 'accepted'` AFTER `getQueue()`
            // captured a pre-enqueue empty snapshot (e.g. while `getHistory()` is awaiting), we MUST NOT
            // reinterpret that stale empty `/queue` snapshot as terminal completion!
            const wasAcceptedBeforeQueueQuery = targetRun.submitPhase === 'accepted';
            const queueInfo = this.assertValidQueueSnapshot(await this.comfyClient.getQueue());
            if (targetRun.settled || targetRun.deadlockOwned) return;

            if (this.isPromptInQueue(queueInfo, promptId)) {
              targetRun.submitPhase = 'accepted';
              this.watchdog.recordHeartbeat({ source: 'ws_executing' });
            } else {
              // Query history AFTER confirming `promptId` is absent from both running & pending queues!
              const history =
                typeof this.comfyClient.getHistory === 'function'
                  ? this.assertValidHistorySnapshot(await this.comfyClient.getHistory(promptId))
                  : null;
              if (targetRun.settled || targetRun.deadlockOwned) return;

              if (history) {
                this.settleFromCompletedHistory(targetRun, history, fallbackErrorMsg);
                return;
              }

              // R1-10 P0: Empty `/queue` + empty `/history` ONLY proves completion/removal when
              // `promptId` was ALREADY positively observed as `accepted` BEFORE `getQueue()` started!
              if (
                wasAcceptedBeforeQueueQuery &&
                typeof this.comfyClient.getHistory === 'function'
              ) {
                targetRun.finish(
                  targetRun.cancelRequested ? 'cancelled' : 'failed',
                  fallbackErrorMsg,
                );
                return;
              }
            }
          } catch {
            // Backend HTTP unreachable, errored, or returned incomplete queue/history contract -> NEVER assume idle; retry until deadline!
          }
        }

        const waitSlice = Math.max(5, Math.min(this.cancelPollIntervalMs, deadline - this.now()));
        if (waitSlice <= 0) break;
        await Promise.race([
          targetRun.donePromise,
          new Promise<void>((resolve) => setTimeout(resolve, waitSlice)),
        ]);
      }

      if (targetRun.settled || targetRun.deadlockOwned) return;
      if (this.disposed) {
        targetRun.finish('cancelled');
        return;
      }

      // Reconciliation timed out while backend is unreachable, `unknown_submitted` never resolved,
      // or `promptId` is still wedged in `/queue`:
      // Complete managed hard-kill & restart BEFORE releasing the serial slot to Job B!
      try {
        await this.processManager.forceKillAndRestart();
        this.modelsPotentiallyLoaded = false;
        this.clearUncertainBackendBarrier();
        targetRun.finish(
          targetRun.cancelRequested ? 'cancelled' : 'failed',
          targetRun.cancelRequested
            ? undefined
            : `${fallbackErrorMsg}（后端终态未知超时，已完成受管重启恢复后再释放串行槽位）`,
        );
      } catch (restartErr) {
        // Managed restart unavailable/failed -> hold `uncertainBackendBarrier` so Job B NEVER starts!
        this.engageUncertainBackendBarrier({
          externalUnmanaged: this.processManager.isExternalUnmanagedInstance,
          promptId,
          wasAccepted: targetRun.submitPhase === 'accepted',
        });
        targetRun.notifyReconcileBarrierEngaged();
        const lockReason = `${fallbackErrorMsg}；后端终态未知且无法自动受管重启（${restartErr instanceof Error ? restartErr.message : String(restartErr)}），已保持串行队列锁定防止并发重叠。`;
        this.updateJobRecord(targetRun.entry, { errorMessage: lockReason });
        if (this.uncertainBackendBarrier) {
          await this.uncertainBackendBarrier;
        }
        if (!targetRun.settled) {
          targetRun.finish(
            this.disposed || targetRun.cancelRequested ? 'cancelled' : 'failed',
            targetRun.cancelRequested ? undefined : lockReason,
          );
        }
      }
    };

    const p = runReconcile();
    targetRun.reconcilePromise = p;
    return p;
  }

  private async waitForBackendCancelConfirmation(targetRun: ActiveRunControl): Promise<void> {
    const deadline = this.now() + this.cancelConfirmTimeoutMs;
    const promptId = targetRun.promptId;

    while (!targetRun.settled && !targetRun.deadlockOwned) {
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        if (targetRun.submitPhase === 'unknown_submitted') {
          void this.reconcileBackendRunUntilTerminal(targetRun, '取消终态未知任务超时');
          await Promise.race([
            targetRun.donePromise,
            targetRun.reconcileBarrierEngagedPromise,
          ]);
          if (targetRun.settled) {
            return;
          }
        }
        throw new Error(
          `后端在 ${this.cancelConfirmTimeoutMs}ms 内未确认取消任务 ${targetRun.entry.record.jobId}，已保持串行槽位锁定防止并发重叠。`,
        );
      }

      const waitSlice = Math.min(this.cancelPollIntervalMs, remaining);
      await Promise.race([
        targetRun.donePromise,
        new Promise<void>((resolve) => setTimeout(resolve, waitSlice)),
      ]);

      if (targetRun.settled || targetRun.deadlockOwned) {
        return;
      }

      if (targetRun.submitPhase === 'submitting') {
        continue;
      }

      try {
        // R1-10 P0: Snapshot acceptance BEFORE `getQueue()` so a late WS enqueue frame during
        // `getQueue()`/`getHistory()` cannot settle cancellation from a pre-enqueue empty snapshot!
        const wasAcceptedBeforeQueueQuery = targetRun.submitPhase === 'accepted';
        const queueInfo = this.assertValidQueueSnapshot(await this.comfyClient.getQueue());
        if (targetRun.settled || targetRun.deadlockOwned) {
          return;
        }
        if (this.isPromptInQueue(queueInfo, promptId)) {
          targetRun.submitPhase = 'accepted';
          await this.comfyClient.interrupt({ promptId }).catch(() => {});
          continue;
        }
        const history = this.assertValidHistorySnapshot(
          await this.comfyClient.getHistory(promptId),
        );
        if (targetRun.settled || targetRun.deadlockOwned) {
          return;
        }
        if (history) {
          this.settleFromCompletedHistory(targetRun, history, '任务在取消过程中执行异常');
          return;
        }
        if (wasAcceptedBeforeQueueQuery) {
          targetRun.finish('cancelled');
          return;
        }
      } catch {
        // Backend `/queue` or `/history` unreachable or contract-invalid -> DO NOT settle cancelled; keep polling until timeout!
      }
    }
  }

  /**
   * Manually or automatically runs `POST /free` (`{"unload_models": true, "free_memory": true}`).
   * Never cold-starts a stopped ComfyUI backend!
   * R1-19: Binds `modelLoadGeneration` before awaiting `/free` so a late purge response NEVER
   * clears `modelsPotentiallyLoaded` for a newer job that started in the meantime.
   */
  async purgeNow(reason: VramPurgeReason = 'manual'): Promise<VramPurgedEventPayload> {
    this.clearAutoPurgeTimer();
    const observedGeneration = this.modelLoadGeneration;
    const state = this.processManager.state;
    const timestamp = new Date(this.now()).toISOString();

    if (state === 'cold_stopped' || state === 'error') {
      if (this.modelLoadGeneration === observedGeneration && !this.activeRun) {
        this.modelsPotentiallyLoaded = false;
      }
      this.lastPurgeError = null;
      const skippedPayload: VramPurgedEventPayload = {
        reason,
        timestamp,
        purgeCount: this.purgeCount,
        manualPurgeCount: this.manualPurgeCount,
        autoPurgeCount: this.autoPurgeCount,
        skippedColdBackend: true,
        vramFreeBeforeBytes: null,
        vramFreeAfterBytes: null,
        vramTotalBytes: null,
        reclaimedVramBytes: 0,
        pagefileFreeBeforeBytes: null,
        pagefileFreeAfterBytes: null,
        reclaimedPagefileBytes: 0,
      };
      return skippedPayload;
    }

    const readStatsSafe = async () => {
      if (typeof this.comfyClient.getSystemStats !== 'function') return null;
      try {
        return await this.comfyClient.getSystemStats();
      } catch {
        return null;
      }
    };

    const beforeStats = await readStatsSafe();
    await this.comfyClient.freeMemory({ unloadModels: true, freeMemory: true });
    let afterStats = await readStatsSafe();
    if (this.settings.simulatorMode === 'disabled' && beforeStats) {
      const beforeFree = beforeStats.devices?.[0]?.vram_free;
      for (let i = 0; i < 5; i += 1) {
        const currentFree = afterStats?.devices?.[0]?.vram_free;
        if (
          typeof beforeFree === 'number' &&
          typeof currentFree === 'number' &&
          currentFree - beforeFree >= 64 * 1024 * 1024
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 180));
        afterStats = await readStatsSafe();
      }
    }

    if (this.modelLoadGeneration === observedGeneration && !this.activeRun) {
      this.modelsPotentiallyLoaded = false;
    }
    this.lastPurgeError = null;
    this.purgeCount += 1;
    if (reason === 'manual') {
      this.manualPurgeCount += 1;
    } else {
      this.autoPurgeCount += 1;
    }
    this.lastPurgeReason = reason;
    this.lastPurgeAt = timestamp;

    const beforeDev = beforeStats?.devices?.[0];
    const afterDev = afterStats?.devices?.[0];
    const vramFreeBeforeBytes =
      typeof beforeDev?.vram_free === 'number' ? beforeDev.vram_free : null;
    const vramFreeAfterBytes =
      typeof afterDev?.vram_free === 'number' ? afterDev.vram_free : null;
    const vramTotalBytes =
      typeof afterDev?.vram_total === 'number'
        ? afterDev.vram_total
        : typeof beforeDev?.vram_total === 'number'
          ? beforeDev.vram_total
          : null;
    const reclaimedVramBytes =
      vramFreeBeforeBytes !== null && vramFreeAfterBytes !== null
        ? Math.max(0, vramFreeAfterBytes - vramFreeBeforeBytes)
        : null;

    const pagefileFreeBeforeBytes =
      typeof beforeStats?.system?.pagefile_free === 'number'
        ? beforeStats.system.pagefile_free
        : null;
    const pagefileFreeAfterBytes =
      typeof afterStats?.system?.pagefile_free === 'number'
        ? afterStats.system.pagefile_free
        : null;
    const reclaimedPagefileBytes =
      pagefileFreeBeforeBytes !== null && pagefileFreeAfterBytes !== null
        ? Math.max(0, pagefileFreeAfterBytes - pagefileFreeBeforeBytes)
        : null;

    this.lastPurgeReclaimedVramBytes = reclaimedVramBytes;

    const payload: VramPurgedEventPayload = {
      reason,
      timestamp,
      purgeCount: this.purgeCount,
      manualPurgeCount: this.manualPurgeCount,
      autoPurgeCount: this.autoPurgeCount,
      skippedColdBackend: false,
      vramFreeBeforeBytes,
      vramFreeAfterBytes,
      vramTotalBytes,
      reclaimedVramBytes,
      pagefileFreeBeforeBytes,
      pagefileFreeAfterBytes,
      reclaimedPagefileBytes,
    };
    this.onVramPurged?.(payload);
    return payload;
  }

  /**
   * R1-19: Background Auto-Purge boundary — catches & records rejections so timers/callbacks
   * NEVER leak `unhandledRejection`, while preserving `modelsPotentiallyLoaded = true`.
   */
  private runBackgroundPurge(reason: VramPurgeReason): void {
    void this.purgeNow(reason).catch((err) => {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      this.lastPurgeError = errorObj.message;
      this.onBackgroundPurgeError?.(reason, errorObj);
    });
  }

  updateIdlePolicy(patch: IdleQueuePolicyPatch): IdleQueuePolicyState {
    if (typeof patch.systemIdleThresholdMs === 'number' && Number.isFinite(patch.systemIdleThresholdMs)) {
      this.systemIdleThresholdMs = Math.max(1_000, Math.trunc(patch.systemIdleThresholdMs));
    }
    if (typeof patch.pauseOnUserReturn === 'boolean') {
      this.pauseOnUserReturn = patch.pauseOnUserReturn;
    }
    if (typeof patch.autoIdleDetectionEnabled === 'boolean') {
      this.autoIdleDetectionEnabled = patch.autoIdleDetectionEnabled;
      if (!this.autoIdleDetectionEnabled) {
        this.autoIdleActive = false;
      }
    }
    if (typeof patch.awayModeEnabled === 'boolean') {
      const prevAway = this.awayModeEnabled;
      this.awayModeEnabled = patch.awayModeEnabled;
      if (this.awayModeEnabled) {
        this.pausedByReturn = false;
        this.pendingImmediatePurgeOnReturn = false;
        void this.processManager.syncPriorityPolicy(true).catch(() => {});
      } else if (prevAway && this.pauseOnUserReturn) {
        this.handleReturnWhileIdleQueueActive();
      }
    }

    this.ensureIdlePollTimer();
    const snapshot = this.getIdlePolicyState();
    this.onIdleStateChanged?.(snapshot);

    if (this.isIdleQueueRunnable()) {
      this.clearAutoPurgeTimer();
      void this.pump();
    }
    return snapshot;
  }

  /**
   * Signals that the user has returned to the computer ("回座暂停后续闲时单"):
   * - Current running idle job completes safely without abrupt kill
   * - Triggers immediate Auto-Purge (`POST /free`) right after it finishes
   * - Pauses pulling subsequent `idleQueue` jobs until user re-enables away mode or clears return pause
   */
  reportUserReturn(): IdleQueuePolicyState {
    this.awayModeEnabled = false;
    this.autoIdleActive = false;
    this.lastObservedSystemIdleMs = 0;

    if (this.pauseOnUserReturn) {
      this.handleReturnWhileIdleQueueActive();
    }

    const snapshot = this.getIdlePolicyState();
    this.onIdleStateChanged?.(snapshot);
    return snapshot;
  }

  async evaluateSystemIdleTick(): Promise<IdleQueuePolicyState> {
    if (this.disposed || !this.autoIdleDetectionEnabled) {
      return this.getIdlePolicyState();
    }
    const idleMs = Math.max(0, await this.getSystemIdleMs());
    this.lastObservedSystemIdleMs = idleMs;

    if (idleMs >= this.systemIdleThresholdMs) {
      if (!this.autoIdleActive && !this.pausedByReturn) {
        this.autoIdleActive = true;
        void this.processManager.syncPriorityPolicy(true).catch(() => {});
        this.onIdleStateChanged?.(this.getIdlePolicyState());
        void this.pump();
      }
    } else if (this.autoIdleActive) {
      // User interacted with mouse/keyboard after having entered system-idle mode
      this.reportUserReturn();
    }

    return this.getIdlePolicyState();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearAutoPurgeTimer();
    this.stopIdlePollTimer();
    this.unsubscribeStepOutput();
    this.unsubscribeUnexpectedExit();
    this.unsubscribeBackendState();
    this.clearUncertainBackendBarrier();
    const releaseDeadlock = this.resolveDeadlockBarrier;
    this.resolveDeadlockBarrier = null;
    this.deadlockRecoveryBarrier = null;
    releaseDeadlock?.();
    if (this.activeRun) {
      this.activeRun.wsSession?.close();
      this.activeRun.finish('cancelled');
    }
  }

  private handleReturnWhileIdleQueueActive(): void {
    this.pausedByReturn = true;
    if (this.activeRun && this.activeRun.entry.lane === 'idle' && !this.activeRun.settled) {
      this.pendingImmediatePurgeOnReturn = true;
    } else if (!this.activeRun && this.modelsPotentiallyLoaded) {
      this.runBackgroundPurge('idle_queue_paused_on_return');
    }
  }

  private isIdleQueueRunnable(): boolean {
    if (this.pausedByReturn) return false;
    return this.awayModeEnabled || this.autoIdleActive;
  }

  private ensureIdlePollTimer(): void {
    const shouldPoll =
      !this.disposed &&
      this.autoIdleDetectionEnabled &&
      (this.idleQueue.length > 0 || this.autoIdleActive);

    if (shouldPoll && !this.idlePollTimer) {
      this.idlePollTimer = setInterval(() => {
        void this.evaluateSystemIdleTick().catch(() => {});
      }, this.idlePollIntervalMs);
    } else if (!shouldPoll && this.idlePollTimer) {
      this.stopIdlePollTimer();
    }
  }

  private stopIdlePollTimer(): void {
    if (this.idlePollTimer) {
      clearInterval(this.idlePollTimer);
      this.idlePollTimer = null;
    }
  }

  private clearAutoPurgeTimer(): void {
    if (this.autoPurgeTimer) {
      clearTimeout(this.autoPurgeTimer);
      this.autoPurgeTimer = null;
    }
  }

  private scheduleAutoPurgeIfIdle(): void {
    this.clearAutoPurgeTimer();
    if (this.disposed || this.activeRun) return;
    if (this.normalQueue.length > 0) return;
    if (this.idleQueue.length > 0 && this.isIdleQueueRunnable()) return;

    if (this.pendingImmediatePurgeOnReturn) {
      this.pendingImmediatePurgeOnReturn = false;
      this.runBackgroundPurge('idle_queue_paused_on_return');
      return;
    }

    if (!this.modelsPotentiallyLoaded || this.processManager.state !== 'ready_idle') {
      return;
    }

    const delayMs = Math.max(0, this.settings.autoPurgeIdleMs);
    if (delayMs === 0) {
      this.runBackgroundPurge('idle_timeout');
      return;
    }

    this.autoPurgeTimer = setTimeout(() => {
      this.autoPurgeTimer = null;
      if (this.disposed || this.activeRun || this.normalQueue.length > 0) return;
      if (this.idleQueue.length > 0 && this.isIdleQueueRunnable()) return;
      if (this.modelsPotentiallyLoaded && this.processManager.state === 'ready_idle') {
        this.runBackgroundPurge('idle_timeout');
      }
    }, delayMs);
  }

  private dequeueNextRunnable(): InternalJobEntry | null {
    if (this.normalQueue.length > 0) {
      return this.normalQueue.shift() ?? null;
    }
    if (this.idleQueue.length > 0 && this.isIdleQueueRunnable()) {
      const nextIdle = this.idleQueue.shift() ?? null;
      this.ensureIdlePollTimer();
      return nextIdle;
    }
    return null;
  }

  private async pump(): Promise<void> {
    if (this.disposed || this.pumpInFlight || this.activeRun) return;
    this.pumpInFlight = true;
    try {
      while (!this.disposed && !this.activeRun) {
        while (this.deadlockRecoveryBarrier || this.uncertainBackendBarrier) {
          if (this.deadlockRecoveryBarrier) {
            await this.deadlockRecoveryBarrier;
          }
          if (this.uncertainBackendBarrier) {
            await this.uncertainBackendBarrier;
          }
          if (this.disposed) return;
        }

        const nextEntry = this.dequeueNextRunnable();
        if (!nextEntry) {
          this.scheduleAutoPurgeIfIdle();
          return;
        }

        // R1-09: Re-verify normalized Seed before submitting to backend so pre-queued duplicates
        // scheduled prior to a deadlock NEVER re-run with a Watchdog-forbidden seed!
        const normalizedSeed = Math.trunc(nextEntry.record.seed);
        if (this.watchdog.isSeedForbidden(nextEntry.record.workspaceId, normalizedSeed)) {
          this.updateJobRecord(nextEntry, {
            status: 'failed',
            retryForbiddenSameSeed: true,
            finishedAt: new Date(this.now()).toISOString(),
            errorMessage: `出队前二次核验拦截（E_WATCHDOG_SAME_SEED_FORBIDDEN）：Seed (${normalizedSeed}) 已被 Watchdog 标记为静默死锁禁用种子，已自动终止以避免重复死锁。`,
          });
          continue;
        }

        this.clearAutoPurgeTimer();
        await this.executeSingleJob(nextEntry);
      }
    } finally {
      this.pumpInFlight = false;
    }
  }

  private async executeSingleJob(entry: InternalJobEntry): Promise<void> {
    const clientId = `dsh_cs_${randomUUID()}`;
    const promptId = randomUUID();
    const collectedImages: ComfyOutputImageRef[] = [];

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    let notifyReconcileBarrierEngaged!: () => void;
    const reconcileBarrierEngagedPromise = new Promise<void>((resolve) => {
      notifyReconcileBarrierEngaged = resolve;
    });

    const runControl: ActiveRunControl = {
      entry,
      clientId,
      promptId,
      donePromise,
      wsSession: null,
      wsClosedBeforeSubmit: false,
      lastStepTimestampMs: this.now(),
      submitPhase: 'not_submitted',
      submitPromise: null,
      reconcilePromise: null,
      reconcileBarrierEngagedPromise,
      notifyReconcileBarrierEngaged,
      cancelOperationPromise: null,
      cancelRequested: false,
      deadlockOwned: false,
      settled: false,
      finish: (outcome, errorMsg) => {
        if (runControl.settled) return;
        runControl.settled = true;
        runControl.wsSession?.close();
        runControl.wsSession = null;

        if (outcome !== 'deadlock') {
          this.watchdog.stopMonitoring(entry.record.jobId);
          this.processManager.markIdle();
        }

        const finishedAt = new Date(this.now()).toISOString();
        if (outcome === 'succeeded') {
          const urls = collectedImages.map((img) => this.mediaUrlBuilder(img));
          this.updateJobRecord(entry, {
            status: 'succeeded',
            progressStep: entry.record.totalSteps,
            outputImageUrls: urls.length > 0 ? urls : entry.record.outputImageUrls,
            finishedAt,
          });
        } else if (outcome === 'failed') {
          this.updateJobRecord(entry, {
            status: 'failed',
            finishedAt,
            errorMessage: errorMsg ?? '任务执行失败',
          });
        } else if (outcome === 'cancelled') {
          this.updateJobRecord(entry, {
            status: 'cancelled',
            finishedAt,
          });
        }

        if (this.activeRun === runControl) {
          this.activeRun = null;
        }
        resolveDone();
      },
    };

    this.activeRun = runControl;
    this.updateJobRecord(entry, {
      promptId,
      status: 'submitting',
    });

    try {
      // On-demand cold start (0 VRAM/RAM used prior to this point)
      await this.processManager.ensureReady();
      if (entry.lane === 'idle' || this.settings.belowNormalPriority) {
        await this.processManager.syncPriorityPolicy(
          entry.lane === 'idle' ? true : this.settings.belowNormalPriority,
        );
      }

      if (runControl.settled || runControl.cancelRequested || this.disposed) {
        if (!runControl.settled) {
          runControl.finish('cancelled');
        }
        return;
      }

      // Second check for forbidden seed & live mask measurement + immutable `_frozen_masks/` snapshot right before submission (R1-07)
      const normalizedSeed = Math.trunc(entry.record.seed);
      if (this.watchdog.isSeedForbidden(entry.record.workspaceId, normalizedSeed)) {
        this.updateJobRecord(entry, { retryForbiddenSameSeed: true }, false);
        runControl.finish(
          'failed',
          `提交后端前二次核验拦截（E_WATCHDOG_SAME_SEED_FORBIDDEN）：Seed (${normalizedSeed}) 已被禁止重试。`,
        );
        return;
      }

      const pinnedLoras = await this.verifyAndPinLoraWeightsAsync(entry.workspaceSnapshot);
      if (pinnedLoras.error) {
        runControl.finish('failed', pinnedLoras.error);
        return;
      }
      const effectivePinnedMap: Record<string, string> = { ...pinnedLoras.pinnedLoraPaths };
      if (
        this.processManager.isExternalUnmanagedInstance &&
        Object.keys(effectivePinnedMap).length > 0 &&
        typeof this.comfyClient.getObjectInfo === 'function'
      ) {
        try {
          const objInfo = await this.comfyClient.getObjectInfo();
          const remoteChoices = extractModelsFromObjectInfo(objInfo, '').loras;
          if (remoteChoices.length > 0) {
            const normSet = new Set(remoteChoices.map((x) => x.replace(/\\/g, '/')));
            for (const [blockId, pinnedRel] of Object.entries(effectivePinnedMap)) {
              if (normSet.has(pinnedRel)) continue;
              const rawLora = String(
                entry.workspaceSnapshot.blocks[blockId]?.params.loraName ?? '',
              )
                .trim()
                .replace(/\\/g, '/');
              if (rawLora && normSet.has(rawLora)) {
                effectivePinnedMap[blockId] = rawLora;
              }
            }
          }
        } catch {
          // keep default pinned map when `/object_info` is unavailable
        }
      }
      const hasPinnedLoras = Object.keys(effectivePinnedMap).length > 0;

      const preSubmitMask = await this.resolveMaskMetricsForWorkspaceAsync(entry.workspaceSnapshot);
      if (preSubmitMask.measuredMasks || preSubmitMask.measuredInputImages) {
        let boundMeasuredMasks = preSubmitMask.measuredMasks;
        let boundMeasuredInputImages = preSubmitMask.measuredInputImages;

        const initialCompiled = compileWorkspaceAst(preSubmitMask.workspace, {
          seedOverride: entry.record.seed,
          ...(boundMeasuredMasks ? { measuredMasks: boundMeasuredMasks } : {}),
          ...(boundMeasuredInputImages ? { measuredInputImages: boundMeasuredInputImages } : {}),
          requireHostMaskMeasurement: true,
          ...(hasPinnedLoras ? { pinnedLoraPaths: pinnedLoras.pinnedLoraPaths } : {}),
        });
        if (!initialCompiled.ok || !initialCompiled.comfyPrompt) {
          runControl.finish('failed', initialCompiled.summaryZh);
          return;
        }

        // R1-07 P0: When targeting an external unmanaged ComfyUI instance, upload the verified immutable
        // snapshots via `POST /upload/image` (`overwrite: false`), strictly validate each returned receipt,
        // and re-compile `LoadImage` / `LoadImageMask` to bind the EXACT server-returned `subfolder/name`!
        if (this.processManager.isExternalUnmanagedInstance) {
          if (typeof this.comfyClient.uploadInputImage !== 'function') {
            runControl.finish(
              'failed',
              '外部非托管 ComfyUI 实例缺少 POST /upload/image 上传接口，拒绝提交未绑定的本地输入路径。',
            );
            return;
          }

          if (preSubmitMask.measuredMasks) {
            const remapped: Record<string, MeasuredInpaintMaskInfo> = {};
            for (const [blockId, info] of Object.entries(preSubmitMask.measuredMasks)) {
              let boundMaskRel = info.frozenRelPath;
              let boundImageRel = info.frozenImageRelPath;

              if (info.frozenRelPath) {
                if (!info.frozenMaskAbsPath) {
                  runControl.finish(
                    'failed',
                    `局部重绘遮罩（${blockId}）缺少本地固化快照句柄，已阻断外部上传。`,
                  );
                  return;
                }
                const maskBytes = await readFile(info.frozenMaskAbsPath);
                const maskDir = path.posix.dirname(info.frozenRelPath);
                const rawMaskReceipt = await this.comfyClient.uploadInputImage({
                  filename: path.posix.basename(info.frozenRelPath),
                  subfolder: maskDir === '.' ? '' : maskDir,
                  bytes: maskBytes,
                  mimeType: 'image/png',
                  overwrite: false,
                });
                const validMaskReceipt = validateUploadedInputImageReceipt(rawMaskReceipt);
                boundMaskRel = validMaskReceipt.relativeInputPath;
              }

              if (info.frozenImageRelPath) {
                if (!info.frozenImageAbsPath) {
                  runControl.finish(
                    'failed',
                    `局部重绘参考底图（${blockId}）缺少本地固化快照句柄，已阻断外部上传。`,
                  );
                  return;
                }
                const imgBytes = await readFile(info.frozenImageAbsPath);
                const imgDir = path.posix.dirname(info.frozenImageRelPath);
                const rawImgReceipt = await this.comfyClient.uploadInputImage({
                  filename: path.posix.basename(info.frozenImageRelPath),
                  subfolder: imgDir === '.' ? '' : imgDir,
                  bytes: imgBytes,
                  overwrite: false,
                });
                const validImgReceipt = validateUploadedInputImageReceipt(rawImgReceipt);
                boundImageRel = validImgReceipt.relativeInputPath;
              }

              remapped[blockId] = {
                ...info,
                ...(boundMaskRel ? { frozenRelPath: boundMaskRel } : {}),
                ...(boundImageRel ? { frozenImageRelPath: boundImageRel } : {}),
              };
            }
            boundMeasuredMasks = remapped;
          }

          if (preSubmitMask.measuredInputImages) {
            const remappedRefs: Record<string, MeasuredInputImageInfo> = {};
            for (const [blockId, refInfo] of Object.entries(preSubmitMask.measuredInputImages)) {
              if (!refInfo.valid || !refInfo.frozenRelPath || !refInfo.frozenAbsPath) {
                runControl.finish(
                  'failed',
                  `参考输入图像（${blockId}）缺少有效本地固化快照句柄，已阻断外部上传。`,
                );
                return;
              }
              const refBytes = await readFile(refInfo.frozenAbsPath);
              const refDir = path.posix.dirname(refInfo.frozenRelPath);
              const rawRefReceipt = await this.comfyClient.uploadInputImage({
                filename: path.posix.basename(refInfo.frozenRelPath),
                subfolder: refDir === '.' ? '' : refDir,
                bytes: refBytes,
                ...(refInfo.mime ? { mimeType: refInfo.mime } : {}),
                overwrite: false,
              });
              const validRefReceipt = validateUploadedInputImageReceipt(rawRefReceipt);
              remappedRefs[blockId] = {
                ...refInfo,
                frozenRelPath: validRefReceipt.relativeInputPath,
              };
            }
            boundMeasuredInputImages = remappedRefs;
          }

          const boundCompiled = compileWorkspaceAst(preSubmitMask.workspace, {
            seedOverride: entry.record.seed,
            ...(boundMeasuredMasks ? { measuredMasks: boundMeasuredMasks } : {}),
            ...(boundMeasuredInputImages
              ? { measuredInputImages: boundMeasuredInputImages }
              : {}),
            requireHostMaskMeasurement: true,
            ...(hasPinnedLoras ? { pinnedLoraPaths: effectivePinnedMap } : {}),
          });
          if (!boundCompiled.ok || !boundCompiled.comfyPrompt) {
            runControl.finish('failed', boundCompiled.summaryZh);
            return;
          }
          entry.comfyPrompt = boundCompiled.comfyPrompt;
        } else {
          entry.comfyPrompt = initialCompiled.comfyPrompt;
        }
      } else if (hasPinnedLoras) {
        const loraPinnedCompiled = compileWorkspaceAst(entry.workspaceSnapshot, {
          seedOverride: entry.record.seed,
          pinnedLoraPaths: effectivePinnedMap,
        });
        if (!loraPinnedCompiled.ok || !loraPinnedCompiled.comfyPrompt) {
          runControl.finish('failed', loraPinnedCompiled.summaryZh);
          return;
        }
        entry.comfyPrompt = loraPinnedCompiled.comfyPrompt;
      }

      const handleWsEvent = (ev: ComfyWsMessageEvent): void => {
        if (runControl.settled || runControl.deadlockOwned) return;

        switch (ev.kind) {
          case 'execution_start': {
            if (ev.promptId === promptId) {
              runControl.submitPhase = 'accepted';
              runControl.lastStepTimestampMs = this.now();
              this.watchdog.recordHeartbeat({ source: 'ws_execution_start' });
            }
            break;
          }
          case 'executing': {
            if (ev.promptId && ev.promptId !== promptId) break;
            if (ev.promptId === promptId) {
              runControl.submitPhase = 'accepted';
            }
            if (ev.nodeId !== null) {
              this.watchdog.recordHeartbeat({ source: 'ws_executing', nodeId: ev.nodeId });
            } else if (ev.promptId === promptId) {
              void this.finalizeSuccessWithHistoryFallback(
                entry,
                promptId,
                collectedImages,
                runControl,
              ).catch(() => {});
            }
            break;
          }
          case 'progress': {
            if (ev.promptId && ev.promptId !== promptId) break;
            if (ev.promptId === promptId) {
              runControl.submitPhase = 'accepted';
            }
            const nowMs = this.now();
            const elapsedSec = Math.max(0.001, (nowMs - runControl.lastStepTimestampMs) / 1_000);
            runControl.lastStepTimestampMs = nowMs;
            const secPerIter = Number(elapsedSec.toFixed(2));
            this.watchdog.recordHeartbeat({
              source: 'ws_progress',
              nodeId: ev.nodeId,
              step: ev.value,
              totalSteps: ev.max,
              secPerIter,
            });
            this.updateJobRecord(entry, {
              progressStep: ev.value,
              totalSteps: ev.max,
              secPerIter,
            });
            break;
          }
          case 'preview_binary': {
            this.watchdog.recordHeartbeat({ source: 'ws_preview_binary' });
            this.updateJobRecord(
              entry,
              {
                previewDataUrl: ev.preview.dataUrl,
              },
              false,
            );
            this.onPreviewFrame?.({
              jobId: entry.record.jobId,
              promptId,
              step: entry.record.progressStep,
              totalSteps: entry.record.totalSteps,
              previewDataUrl: ev.preview.dataUrl,
            });
            break;
          }
          case 'executed': {
            if (ev.promptId && ev.promptId !== promptId) break;
            if (ev.promptId === promptId) {
              runControl.submitPhase = 'accepted';
            }
            this.watchdog.recordHeartbeat({ source: 'ws_executed', nodeId: ev.nodeId });
            for (const img of ev.images) {
              if (!collectedImages.some((existing) => existing.filename === img.filename)) {
                collectedImages.push(img);
              }
            }
            break;
          }
          case 'execution_success': {
            if (ev.promptId === promptId) {
              runControl.submitPhase = 'accepted';
              void this.finalizeSuccessWithHistoryFallback(
                entry,
                promptId,
                collectedImages,
                runControl,
              ).catch(() => {});
            }
            break;
          }
          case 'execution_error': {
            if (ev.promptId && ev.promptId !== promptId) break;
            runControl.finish('failed', ev.exceptionMessage);
            break;
          }
          case 'execution_interrupted': {
            if (ev.promptId && ev.promptId !== promptId) break;
            runControl.finish('cancelled');
            break;
          }
          case 'status':
          case 'unknown_json':
            break;
        }
      };

      // Open WS BEFORE POST /prompt so fast nodes never miss initial executing/progress frames
      const wsSession = await this.comfyClient.connectWs({
        clientId,
        onEvent: handleWsEvent,
        onClose: () => {
          if (runControl.settled || runControl.deadlockOwned) return;
          if (runControl.submitPhase === 'not_submitted') {
            runControl.wsClosedBeforeSubmit = true;
            return;
          }
          // R1-10 P0: NEVER settle `failed` or release the serial slot immediately on WS disconnect!
          // Reconcile `/queue` + `/history/{promptId}` (or force-restart on timeout) before freeing slot!
          void this.reconcileBackendRunUntilTerminal(
            runControl,
            'ComfyUI WebSocket 连接在任务运行期间意外断开',
          );
        },
      });
      runControl.wsSession = wsSession;

      if (runControl.settled || runControl.cancelRequested || this.disposed) {
        if (!runControl.settled) {
          runControl.finish('cancelled');
        }
        return;
      }
      if (runControl.wsClosedBeforeSubmit) {
        runControl.finish('failed', 'ComfyUI WebSocket 连接在提交任务前意外断开');
        return;
      }

      this.processManager.markExecuting();
      this.watchdog.startMonitoring({
        jobId: entry.record.jobId,
        workspaceId: entry.record.workspaceId,
        arch: entry.record.arch,
        tier: entry.record.tier,
        seed: entry.record.seed,
      });

      const activeSharedRoot = await this.resolveEffectiveSharedDirAsync();
      await verifyPromptGgufAssetsOnDisk(entry.comfyPrompt, activeSharedRoot);
      let effectivePrompt = entry.comfyPrompt;
      if (this.settings.simulatorMode === 'disabled') {
        let normalizeWindowsBackslash = false;
        if (process.platform === 'win32' && typeof this.comfyClient.getObjectInfo === 'function') {
          try {
            const loraInfo = await this.comfyClient.getObjectInfo('LoraLoader');
            const choices =
              ((loraInfo?.LoraLoader as Record<string, unknown> | undefined)?.input as
                | Record<string, unknown>
                | undefined)?.required;
            const loraList = (choices as Record<string, unknown> | undefined)?.lora_name;
            if (
              Array.isArray(loraList) &&
              Array.isArray(loraList[0]) &&
              (loraList[0] as unknown[]).some((x) => typeof x === 'string' && x.includes('\\'))
            ) {
              normalizeWindowsBackslash = true;
            }
          } catch {
            normalizeWindowsBackslash = false;
          }
        }
        effectivePrompt = adaptComfyPromptForRealBackend(
          entry.comfyPrompt,
          activeSharedRoot,
          { normalizeWindowsBackslash },
        );
      }
      entry.comfyPrompt = effectivePrompt;

      this.modelsPotentiallyLoaded = true;
      this.modelLoadGeneration += 1;
      runControl.submitPhase = 'submitting';
      const submitReqPromise = this.comfyClient.submitPrompt({
        prompt: effectivePrompt,
        clientId,
        promptId,
      });
      const trackedSubmit = submitReqPromise.then(
        () => {
          runControl.submitPhase = 'accepted';
        },
        (submitErr: unknown) => {
          if (runControl.submitPhase === 'submitting') {
            // R1-10 P0: ONLY reset to `not_submitted` when ComfyUI explicitly rejected prompt validation;
            // transport/timeout/5xx errors transition to `unknown_submitted` so we reconcile before freeing slot!
            runControl.submitPhase =
              submitErr instanceof ComfyPromptRejectedError
                ? 'not_submitted'
                : 'unknown_submitted';
          }
        },
      );
      runControl.submitPromise = trackedSubmit;
      await submitReqPromise;
      runControl.submitPhase = 'accepted';

      if (!runControl.settled && !runControl.deadlockOwned) {
        this.watchdog.recordHeartbeat({ source: 'job_submitted' });
        this.updateJobRecord(entry, {
          status: 'running',
          startedAt: new Date(this.now()).toISOString(),
        });
      }

      await donePromise;
    } catch (err) {
      if (!runControl.deadlockOwned) {
        const errMsg = err instanceof Error ? err.message : '提交或执行 ComfyUI 任务失败';
        if (runControl.settled) {
          await donePromise;
        } else if (runControl.submitPhase === 'not_submitted') {
          if (runControl.cancelRequested) {
            runControl.finish('cancelled');
          } else {
            runControl.finish('failed', errMsg);
          }
        } else {
          // R1-10 P0: `submitPhase` is `unknown_submitted` or `accepted` — reconcile backend terminal state
          // (or complete managed recovery) BEFORE releasing the `concurrency = 1` serial slot!
          await this.reconcileBackendRunUntilTerminal(runControl, errMsg);
        }
      } else {
        await donePromise;
      }
    } finally {
      if (runControl.reconcilePromise) {
        await runControl.reconcilePromise.catch(() => {});
      }
      // R1-10: Cancel fence — NEVER release the serial slot to Job B while A's `/interrupt` or cancel confirmation is still in flight!
      if (runControl.cancelOperationPromise) {
        await runControl.cancelOperationPromise.catch(() => {});
      }
    }
  }

  private async finalizeSuccessWithHistoryFallback(
    entry: InternalJobEntry,
    promptId: string,
    collectedImages: ComfyOutputImageRef[],
    runControl: ActiveRunControl,
  ): Promise<void> {
    if (runControl.settled || runControl.deadlockOwned) return;
    if (collectedImages.length === 0) {
      const history = await this.comfyClient.getHistory(promptId).catch(() => null);
      if (isConfirmedTerminalHistoryEntry(history)) {
        for (const outVal of Object.values(history.outputs)) {
          for (const img of outVal.images ?? []) {
            if (!collectedImages.some((existing) => existing.filename === img.filename)) {
              collectedImages.push(img);
            }
          }
        }
      }
    }
    runControl.finish('succeeded');
  }

  private updateJobRecord(
    entry: InternalJobEntry,
    patch: Partial<QueueJobRecord>,
    emitEvent = true,
  ): void {
    entry.record = {
      ...entry.record,
      ...patch,
    };
    if (emitEvent) {
      this.onJobUpdated?.(entry.record);
    }
  }
}
