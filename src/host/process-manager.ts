import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { BackendProcessState, SimulatorMode } from '../shared/index.js';
import { Rx9070XtSimulator } from '../simulator/index.js';

export type ProcessPriorityLevel = 'below_normal' | 'normal';

export interface ComfyLaunchSpec {
  readonly pythonCommand: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly extraModelPathsFile: string;
  readonly outputDir: string;
  readonly inputDir: string;
  readonly listenHost: string;
  readonly listenPort: number;
}

export interface ManagedChildProcessHandle {
  readonly pid?: number | undefined;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

export type ProcessSpawner = (spec: ComfyLaunchSpec) => ManagedChildProcessHandle;
export type ProcessTreeKiller = (pid: number) => Promise<void>;
export type ProcessPrioritySetter = (pid: number, level: ProcessPriorityLevel) => Promise<boolean> | boolean;

export interface ProcessManagerSettingsView {
  readonly comfyBaseUrl: string;
  readonly comfyInstallDir: string;
  readonly comfySharedDir: string;
  readonly simulatorMode: SimulatorMode;
  readonly belowNormalPriority: boolean;
}

export interface ProcessStepOutputEvent {
  readonly stream: 'stdout' | 'stderr';
  readonly line: string;
  readonly timestampMs: number;
}

export interface ProcessRestartResult {
  readonly baseUrl: string;
  readonly recoveredInMs: number;
  readonly generation: number;
}

export interface ProcessManagerOptions {
  readonly settings: ProcessManagerSettingsView;
  readonly probeReady: (timeoutMs?: number) => Promise<boolean>;
  readonly simulator?: Rx9070XtSimulator;
  readonly simulatorFactory?: (hooks: { readonly onStdoutLine: (line: string) => void }) => Rx9070XtSimulator;
  readonly spawner?: ProcessSpawner;
  readonly processTreeKiller?: ProcessTreeKiller;
  readonly prioritySetter?: ProcessPrioritySetter;
  readonly resolvePythonExecutable?: (installDir: string) => string;
  readonly runtimeTempDir?: string;
  readonly coldStartTimeoutMs?: number;
  readonly restartReadyTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly onStateChange?: (state: BackendProcessState) => void;
  readonly onStepOutput?: (event: ProcessStepOutputEvent) => void;
  readonly onUnexpectedExit?: (info: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }) => void;
}

/** Mandatory ROCm 7.14 stability flags verified on AMD Radeon RX 9070 XT 16G (PROJECT_RULES.md §1). */
export const RX9070XT_VERIFIED_ROCM_FLAGS = [
  '--disable-dynamic-vram',
  '--disable-smart-memory',
] as const;

export function resolveDefaultPythonExecutable(comfyInstallDir: string): string {
  const candidates = [
    path.resolve(comfyInstallDir, '..', '.venv', 'Scripts', 'python.exe'),
    path.resolve(comfyInstallDir, '..', '..', 'python_embeded', 'python.exe'),
    path.resolve(comfyInstallDir, '.venv', 'Scripts', 'python.exe'),
    path.resolve(comfyInstallDir, '..', '.venv', 'bin', 'python'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return process.platform === 'win32' ? 'python.exe' : 'python3';
}

export function formatExtraModelPathsYaml(comfySharedDir: string): string {
  const normalizedBase = path.resolve(comfySharedDir).replace(/\\/g, '/');
  return [
    'comfy_scratch_shared:',
    `  base_path: "${normalizedBase}"`,
    '  checkpoints: models/checkpoints',
    '  unet: |',
    '    models/unet',
    '    models/diffusion_models',
    '  diffusion_models: |',
    '    models/diffusion_models',
    '    models/unet',
    '  clip: |',
    '    models/clip',
    '    models/text_encoders',
    '  text_encoders: |',
    '    models/text_encoders',
    '    models/clip',
    '  vae: models/vae',
    '  loras: models/loras',
    '  upscale_models: models/upscale_models',
    '',
  ].join('\n');
}

export async function prepareComfyLaunchSpec(params: {
  readonly comfyBaseUrl: string;
  readonly comfyInstallDir: string;
  readonly comfySharedDir: string;
  readonly runtimeTempDir: string;
  readonly resolvePythonExecutable?: (installDir: string) => string;
}): Promise<ComfyLaunchSpec> {
  const parsedUrl = new URL(params.comfyBaseUrl);
  const listenHost = parsedUrl.hostname || '127.0.0.1';
  const listenPort = parsedUrl.port ? Number(parsedUrl.port) : 8188;

  await mkdir(params.runtimeTempDir, { recursive: true });
  const extraModelPathsFile = path.join(params.runtimeTempDir, 'extra_model_paths.yaml');
  await writeFile(extraModelPathsFile, formatExtraModelPathsYaml(params.comfySharedDir), 'utf8');

  const outputDir = path.join(params.comfySharedDir, 'output');
  const inputDir = path.join(params.comfySharedDir, 'input');

  const pythonCommand = (params.resolvePythonExecutable ?? resolveDefaultPythonExecutable)(
    params.comfyInstallDir,
  );

  const args: string[] = [
    'main.py',
    ...RX9070XT_VERIFIED_ROCM_FLAGS,
    '--listen',
    listenHost,
    '--port',
    String(listenPort),
    '--extra-model-paths-config',
    extraModelPathsFile,
    '--output-directory',
    outputDir,
    '--input-directory',
    inputDir,
  ];

  return {
    pythonCommand,
    args,
    cwd: params.comfyInstallDir,
    extraModelPathsFile,
    outputDir,
    inputDir,
    listenHost,
    listenPort,
  };
}

function defaultProcessSpawner(spec: ComfyLaunchSpec): ManagedChildProcessHandle {
  return spawn(spec.pythonCommand, [...spec.args], {
    cwd: spec.cwd,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Kills the entire ComfyUI Python + ROCm worker process tree (`taskkill /PID <pid> /T /F` on Windows).
 */
export async function defaultForceKillProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 4_000 },
        () => resolve(),
      );
    });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Process already exited
  }
}

/**
 * Sets OS process priority using libuv/Win32 `SetPriorityClass` (`BELOW_NORMAL_PRIORITY_CLASS`).
 */
export function defaultSetProcessPriority(pid: number, level: ProcessPriorityLevel): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const priorityConst =
      level === 'below_normal'
        ? os.constants.priority.PRIORITY_BELOW_NORMAL
        : os.constants.priority.PRIORITY_NORMAL;
    os.setPriority(pid, priorityConst);
    return true;
  } catch {
    return false;
  }
}

function attachLineReader(stream: Readable | null, onLine: (line: string) => void): void {
  if (!stream) return;
  let remainder = '';
  stream.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const combined = remainder + text;
    const parts = combined.split(/\r\n|\r|\n/);
    remainder = parts.pop() ?? '';
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        onLine(trimmed);
      }
    }
  });
  stream.on('end', () => {
    const trimmed = remainder.trim();
    remainder = '';
    if (trimmed.length > 0) {
      onLine(trimmed);
    }
  });
}

/**
 * Manages ComfyUI backend lifecycle with on-demand cold start (0 idle VRAM/RAM before first job),
 * shared-asset directory isolation, Windows `BelowNormal` priority, and 8-second hard kill + restart.
 */
export class ProcessManager {
  private readonly settings: ProcessManagerSettingsView;
  private readonly probeReadyFn: (timeoutMs?: number) => Promise<boolean>;
  private readonly injectedSimulator?: Rx9070XtSimulator;
  private readonly simulatorFactory?: (hooks: {
    readonly onStdoutLine: (line: string) => void;
  }) => Rx9070XtSimulator;
  private readonly spawner: ProcessSpawner;
  private readonly processTreeKiller: ProcessTreeKiller;
  private readonly prioritySetter: ProcessPrioritySetter;
  private readonly resolvePythonExecutable?: (installDir: string) => string;
  private readonly runtimeTempDir: string;
  private readonly coldStartTimeoutMs: number;
  private readonly restartReadyTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly stateListeners = new Set<(state: BackendProcessState) => void>();
  private readonly stepOutputListeners = new Set<(event: ProcessStepOutputEvent) => void>();
  private readonly unexpectedExitListeners = new Set<
    (info: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void
  >();

  private currentState: BackendProcessState = 'cold_stopped';
  private ownedSimulator: Rx9070XtSimulator | null = null;
  private childProcess: ManagedChildProcessHandle | null = null;
  private lastLaunchSpec: ComfyLaunchSpec | null = null;
  private resolvedBaseUrl = '';
  private currentGeneration = 0;
  private totalRestarts = 0;
  private isBelowNormalApplied = false;
  private intentionalKillInFlight = false;
  private transitionPromise: Promise<string> | null = null;

  constructor(options: ProcessManagerOptions) {
    this.settings = options.settings;
    this.probeReadyFn = options.probeReady;
    this.injectedSimulator = options.simulator;
    this.simulatorFactory = options.simulatorFactory;
    this.spawner = options.spawner ?? defaultProcessSpawner;
    this.processTreeKiller = options.processTreeKiller ?? defaultForceKillProcessTree;
    this.prioritySetter = options.prioritySetter ?? defaultSetProcessPriority;
    this.resolvePythonExecutable = options.resolvePythonExecutable;
    this.runtimeTempDir =
      options.runtimeTempDir ?? path.join(os.tmpdir(), 'comfy-scratch-runtime');
    this.coldStartTimeoutMs = Math.max(200, options.coldStartTimeoutMs ?? 60_000);
    this.restartReadyTimeoutMs = Math.max(100, options.restartReadyTimeoutMs ?? 8_000);
    this.pollIntervalMs = Math.max(5, options.pollIntervalMs ?? 80);
    this.now = options.now ?? (() => Date.now());

    if (options.onStateChange) this.stateListeners.add(options.onStateChange);
    if (options.onStepOutput) this.stepOutputListeners.add(options.onStepOutput);
    if (options.onUnexpectedExit) this.unexpectedExitListeners.add(options.onUnexpectedExit);
  }

  get state(): BackendProcessState {
    return this.currentState;
  }

  get activeBaseUrl(): string {
    if (this.resolvedBaseUrl) return this.resolvedBaseUrl;
    const sim = this.injectedSimulator ?? this.ownedSimulator;
    if (this.settings.simulatorMode === 'rx9070xt_twin' && sim && sim.getTelemetrySnapshot().running) {
      return sim.baseUrl;
    }
    return this.settings.comfyBaseUrl.trim().replace(/\/+$/, '');
  }

  get activeOutputDir(): string {
    const sim = this.injectedSimulator ?? this.ownedSimulator;
    if (this.settings.simulatorMode === 'rx9070xt_twin' && sim && sim.getTelemetrySnapshot().running) {
      return sim.outputDir;
    }
    return path.join(this.settings.comfySharedDir, 'output');
  }

  get pid(): number | undefined {
    return this.childProcess?.pid;
  }

  get belowNormalApplied(): boolean {
    return this.isBelowNormalApplied;
  }

  get restartCount(): number {
    return this.totalRestarts;
  }

  get generation(): number {
    return this.currentGeneration;
  }

  get lastLaunchCommand(): ComfyLaunchSpec | null {
    return this.lastLaunchSpec;
  }

  onStateChange(listener: (state: BackendProcessState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onStepOutput(listener: (event: ProcessStepOutputEvent) => void): () => void {
    this.stepOutputListeners.add(listener);
    return () => {
      this.stepOutputListeners.delete(listener);
    };
  }

  onUnexpectedExit(
    listener: (info: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void,
  ): () => void {
    this.unexpectedExitListeners.add(listener);
    return () => {
      this.unexpectedExitListeners.delete(listener);
    };
  }

  /** Allows external simulator hooks or log pipes to forward stdout/stderr lines into Watchdog. */
  feedProcessOutputLine(line: string, stream: 'stdout' | 'stderr' = 'stdout'): void {
    const cleaned = line.trim();
    if (!cleaned) return;
    const evt: ProcessStepOutputEvent = {
      stream,
      line: cleaned,
      timestampMs: this.now(),
    };
    for (const listener of this.stepOutputListeners) {
      listener(evt);
    }
  }

  markExecuting(): void {
    if (this.currentState === 'ready_idle' || this.currentState === 'starting') {
      this.setState('executing');
    }
  }

  markIdle(): void {
    if (this.currentState === 'executing') {
      this.setState('ready_idle');
    }
  }

  markDeadlocked(): void {
    this.setState('deadlocked');
  }

  async syncPriorityPolicy(forceBelowNormal?: boolean): Promise<boolean> {
    const wantBelowNormal = forceBelowNormal ?? this.settings.belowNormalPriority;
    if (this.settings.simulatorMode === 'rx9070xt_twin') {
      const sim = this.injectedSimulator ?? this.ownedSimulator;
      if (sim && sim.getTelemetrySnapshot().running) {
        this.isBelowNormalApplied = wantBelowNormal;
        return this.isBelowNormalApplied;
      }
      return false;
    }

    const pid = this.childProcess?.pid;
    if (!pid) return false;
    const applied = await this.prioritySetter(pid, wantBelowNormal ? 'below_normal' : 'normal');
    this.isBelowNormalApplied = wantBelowNormal && applied;
    return applied;
  }

  /**
   * Ensures ComfyUI (or Rx9070XtSimulator twin) is started on demand and responsive on `/system_stats`.
   */
  async ensureReady(): Promise<string> {
    if (this.transitionPromise) {
      return this.transitionPromise;
    }

    if (
      (this.currentState === 'ready_idle' || this.currentState === 'executing') &&
      (await this.probeReadyFn(1_200))
    ) {
      await this.syncPriorityPolicy();
      return this.activeBaseUrl;
    }

    const work = this.performColdStart();
    this.transitionPromise = work;
    try {
      return await work;
    } finally {
      if (this.transitionPromise === work) {
        this.transitionPromise = null;
      }
    }
  }

  /**
   * Watchdog 8-second recovery sequence (ARCHITECTURE.md §5.2):
   * 1. Skips ineffective `POST /interrupt`
   * 2. Hard-kills backend process tree (`taskkill /PID <pid> /T /F`)
   * 3. Cold-starts fresh backend with verified ROCm args and polls `/system_stats` until ready
   */
  async forceKillAndRestart(): Promise<ProcessRestartResult> {
    const startedAt = this.now();
    this.setState('restarting');

    const runRestart = async (): Promise<ProcessRestartResult> => {
      if (this.settings.simulatorMode === 'rx9070xt_twin') {
        const sim = this.getOrCreateSimulator();
        await sim.killAndRestart({ preservePort: true });
        this.resolvedBaseUrl = sim.baseUrl;
        this.currentGeneration += 1;
        this.totalRestarts += 1;
        this.isBelowNormalApplied = this.settings.belowNormalPriority;
        await this.waitForSystemStatsReady(this.restartReadyTimeoutMs);
        this.setState('ready_idle');
        return {
          baseUrl: this.resolvedBaseUrl,
          recoveredInMs: Math.max(0, this.now() - startedAt),
          generation: this.currentGeneration,
        };
      }

      await this.hardKillCurrentChild();
      await this.spawnManagedComfyProcess(this.restartReadyTimeoutMs);
      this.totalRestarts += 1;
      this.setState('ready_idle');
      return {
        baseUrl: this.activeBaseUrl,
        recoveredInMs: Math.max(0, this.now() - startedAt),
        generation: this.currentGeneration,
      };
    };

    const restartPromise = runRestart().catch((err) => {
      this.setState('error');
      throw err;
    });
    const baseUrlGuard = restartPromise.then((res) => res.baseUrl);
    this.transitionPromise = baseUrlGuard;
    try {
      return await restartPromise;
    } finally {
      if (this.transitionPromise === baseUrlGuard) {
        this.transitionPromise = null;
      }
    }
  }

  async stop(): Promise<void> {
    this.intentionalKillInFlight = true;
    try {
      if (this.ownedSimulator) {
        const sim = this.ownedSimulator;
        this.ownedSimulator = null;
        await sim.stop();
      } else if (this.injectedSimulator && this.injectedSimulator.getTelemetrySnapshot().running) {
        await this.injectedSimulator.stop();
      }
      await this.hardKillCurrentChild();
      this.resolvedBaseUrl = '';
      this.isBelowNormalApplied = false;
      this.setState('cold_stopped');
    } finally {
      this.intentionalKillInFlight = false;
    }
  }

  private setState(next: BackendProcessState): void {
    if (this.currentState === next) return;
    this.currentState = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  private getOrCreateSimulator(): Rx9070XtSimulator {
    if (this.injectedSimulator) {
      return this.injectedSimulator;
    }
    if (!this.ownedSimulator) {
      const hooks = {
        onStdoutLine: (line: string) => {
          this.feedProcessOutputLine(line, 'stdout');
        },
      };
      this.ownedSimulator = this.simulatorFactory
        ? this.simulatorFactory(hooks)
        : new Rx9070XtSimulator({
            onStdoutLine: hooks.onStdoutLine,
          });
    }
    return this.ownedSimulator;
  }

  private async performColdStart(): Promise<string> {
    this.setState('starting');
    try {
      if (this.settings.simulatorMode === 'rx9070xt_twin') {
        const sim = this.getOrCreateSimulator();
        const { baseUrl } = await sim.start();
        this.resolvedBaseUrl = baseUrl;
        this.currentGeneration += 1;
        this.isBelowNormalApplied = this.settings.belowNormalPriority;
        await this.waitForSystemStatsReady(this.coldStartTimeoutMs);
        this.setState('ready_idle');
        return this.resolvedBaseUrl;
      }

      this.resolvedBaseUrl = this.settings.comfyBaseUrl.trim().replace(/\/+$/, '');
      if (!this.childProcess && (await this.probeReadyFn(1_000))) {
        this.currentGeneration += 1;
        this.setState('ready_idle');
        return this.resolvedBaseUrl;
      }

      await this.spawnManagedComfyProcess(this.coldStartTimeoutMs);
      this.setState('ready_idle');
      return this.resolvedBaseUrl;
    } catch (err) {
      this.setState('error');
      throw err;
    }
  }

  private async spawnManagedComfyProcess(readyTimeoutMs: number): Promise<void> {
    const spec = await prepareComfyLaunchSpec({
      comfyBaseUrl: this.settings.comfyBaseUrl,
      comfyInstallDir: this.settings.comfyInstallDir,
      comfySharedDir: this.settings.comfySharedDir,
      runtimeTempDir: this.runtimeTempDir,
      ...(this.resolvePythonExecutable
        ? { resolvePythonExecutable: this.resolvePythonExecutable }
        : {}),
    });
    this.lastLaunchSpec = spec;
    this.resolvedBaseUrl = `http://${spec.listenHost}:${spec.listenPort}`;

    const child = this.spawner(spec);
    this.childProcess = child;
    this.currentGeneration += 1;

    attachLineReader(child.stdout, (line) => this.feedProcessOutputLine(line, 'stdout'));
    attachLineReader(child.stderr, (line) => this.feedProcessOutputLine(line, 'stderr'));

    let earlyExitError: Error | null = null;
    child.on('error', (err) => {
      earlyExitError = err;
    });
    child.on('exit', (code, signal) => {
      if (this.childProcess === child) {
        this.childProcess = null;
        this.isBelowNormalApplied = false;
      }
      if (!this.intentionalKillInFlight) {
        earlyExitError = new Error(
          `ComfyUI child process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        );
        if (this.currentState !== 'restarting' && this.currentState !== 'deadlocked') {
          this.setState('cold_stopped');
        }
        for (const listener of this.unexpectedExitListeners) {
          listener({ code, signal });
        }
      }
    });

    if (child.pid && this.settings.belowNormalPriority) {
      const applied = await this.prioritySetter(child.pid, 'below_normal');
      this.isBelowNormalApplied = applied;
    } else {
      this.isBelowNormalApplied = false;
    }

    await this.waitForSystemStatsReady(readyTimeoutMs, () => earlyExitError);
  }

  private async hardKillCurrentChild(): Promise<void> {
    const child = this.childProcess;
    if (!child) return;
    this.childProcess = null;
    this.isBelowNormalApplied = false;
    this.intentionalKillInFlight = true;
    try {
      if (child.pid) {
        await this.processTreeKiller(child.pid);
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    } finally {
      this.intentionalKillInFlight = false;
    }
  }

  private async waitForSystemStatsReady(
    timeoutMs: number,
    getFatalAbortError?: () => Error | null,
  ): Promise<void> {
    const deadline = this.now() + timeoutMs;
    while (this.now() <= deadline) {
      const fatal = getFatalAbortError?.();
      if (fatal) {
        throw fatal;
      }
      if (await this.probeReadyFn(Math.min(1_200, Math.max(150, timeoutMs)))) {
        return;
      }
      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
    throw new Error(
      `ComfyUI backend failed to pass /system_stats readiness probe within ${timeoutMs}ms`,
    );
  }
}
