import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { matchesPinnedImpactImplementation } from './impact-pack-integrity.js';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type {
  BackendOwnershipMode,
  BackendProcessState,
  HardwareBackendProfile,
  SimulatorMode,
} from '../shared/index.js';
import { Rx9070XtSimulator } from '../simulator/index.js';
import {
  auditImplicitComfyExtraModelPathsYaml,
  resolveDistroLayout,
  type ParsedExtraModelPaths,
} from './distro-detector.js';
import { canonicalTmpdir } from './network-security.js';
import {
  EnvSecurityError,
  type ExecutionTrustContext,
  formatUrlOriginFromParts,
  resolveSafeLocalRealDirSync,
  resolveSafeLocalRealFileSync,
  validateComfyBaseUrl,
  validateLocalFilesystemPath,
  verifyTrustedComfyLayout,
  verifyTrustedPythonInterpreter,
} from './env-security.js';

// Only startup configuration may pin executable paths. HTTP overrides and enrollment
// records still undergo the normal digest checks, but cannot authorize new paths here.
export function assertStaticLaunch(spec: Pick<ComfyLaunchSpec, 'cwd' | 'pythonCommand'>, trust?: ExecutionTrustContext) {
  const root = trust?.hostConfiguredInstallDir && resolveSafeLocalRealDirSync(trust.hostConfiguredInstallDir);
  const interpreter = trust?.hostConfiguredPythonPath && resolveSafeLocalRealFileSync(trust.hostConfiguredPythonPath);
  const cwd = resolveSafeLocalRealDirSync(spec.cwd);
  const python = resolveSafeLocalRealFileSync(spec.pythonCommand);
  if (root && interpreter && cwd && python && python === interpreter) {
    for (const suffix of ['', 'ComfyUI', 'ComfyUI-Installs/ComfyUI/ComfyUI']) {
      if (resolveSafeLocalRealDirSync(path.join(root, suffix)) === cwd) return;
    }
  }
  throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 403,
    '仅允许静态配置文件冷启。请在宿主启动配置中指定安装目录和解释器，或自行启动后连接。');
}

export type ProcessPriorityLevel = 'below_normal' | 'normal';

export interface ComfyLaunchSpec {
  readonly pythonCommand: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly extraModelPathsFile: string;
  readonly outputDir: string;
  /** R1-07: Write-isolated host-private `--input-directory` under `runtimeTempDir/frozen_inputs` (outside `ComfyUI-Shared/input`). */
  readonly inputDir: string;
  /** User-facing source input drop directory (`ComfyUI-Shared/input`). */
  readonly userInputDir: string;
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
  readonly staticColdStartOnly?: boolean;
  readonly hardwareProfile?: HardwareBackendProfile;
  readonly pythonExecPath?: string;
  readonly approvedRemoteComfyOrigin?: string;
  readonly trustedRemoteComfyOrigins?: ReadonlySet<string>;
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
  /** T014: Invoked right before cold-start or restart of simulator so switched profiles apply on Job 1. */
  readonly prepareSimulatorBeforeStart?: (sim: Rx9070XtSimulator) => Promise<void> | void;
  readonly spawner?: ProcessSpawner;
  readonly processTreeKiller?: ProcessTreeKiller;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly prioritySetter?: ProcessPrioritySetter;
  readonly resolvePythonExecutable?: (installDir: string) => string;
  readonly dshHome?: string;
  readonly trustContext?: ExecutionTrustContext;
  readonly runtimeTempDir?: string;
  readonly coldStartTimeoutMs?: number;
  readonly restartReadyTimeoutMs?: number;
  readonly killVerifyTimeoutMs?: number;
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

/** Verified NVIDIA CUDA flags (keeps CUDA dynamic VRAM / comfy-aimdo active for 8GB GPUs + streams live WS preview frames). */
export const NVIDIA_CUDA_VERIFIED_FLAGS = ['--preview-method', 'auto'] as const;

export function resolveDefaultPythonExecutable(comfyInstallDir: string): string {
  return resolveDistroLayout({ comfyInstallDir }).pythonExecPath;
}

function sanitizeVerifiedYamlDirs(dirs: readonly string[] | undefined): string[] {
  if (!dirs || dirs.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) continue;
    const verified = resolveSafeLocalRealDirSync(trimmed);
    if (!verified) continue;
    const normalized = verified.replace(/\\/g, '/');
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(normalized);
    }
  }
  return out;
}

function appendYamlDirField(lines: string[], key: string, dirs: readonly string[]): void {
  if (dirs.length === 0) return;
  if (dirs.length === 1) {
    lines.push(`  ${key}: ${JSON.stringify(dirs[0]!)}`);
    return;
  }
  lines.push(`  ${key}: |`);
  for (const dir of dirs) {
    lines.push(`    ${dir}`);
  }
}

export function formatExtraModelPathsYaml(
  comfySharedDir: string,
  sanitizedExtraPaths?: ParsedExtraModelPaths | null,
): string {
  const normalizedBase = path.resolve(comfySharedDir).replace(/\\/g, '/');
  const lines: string[] = [
    'comfy_scratch_shared:',
    `  base_path: ${JSON.stringify(normalizedBase)}`,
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
    '  controlnet: models/controlnet',
    '  upscale_models: models/upscale_models',
  ];

  if (sanitizedExtraPaths) {
    const checkpoints = sanitizeVerifiedYamlDirs(sanitizedExtraPaths.checkpointsDirs);
    const unet = sanitizeVerifiedYamlDirs(sanitizedExtraPaths.unetDirs);
    const clip = sanitizeVerifiedYamlDirs(sanitizedExtraPaths.clipDirs);
    const vae = sanitizeVerifiedYamlDirs(sanitizedExtraPaths.vaeDirs);
    const loras = sanitizeVerifiedYamlDirs(sanitizedExtraPaths.lorasDirs);
    const controlnet = sanitizeVerifiedYamlDirs(sanitizedExtraPaths.controlnetDirs);
    const upscales = sanitizeVerifiedYamlDirs(sanitizedExtraPaths.upscaleModelsDirs);

    if (
      checkpoints.length > 0 ||
      unet.length > 0 ||
      clip.length > 0 ||
      vae.length > 0 ||
      loras.length > 0 ||
      controlnet.length > 0 ||
      upscales.length > 0
    ) {
      lines.push('');
      lines.push('comfy_scratch_verified_extra:');
      appendYamlDirField(lines, 'checkpoints', checkpoints);
      appendYamlDirField(lines, 'unet', unet);
      appendYamlDirField(lines, 'diffusion_models', unet);
      appendYamlDirField(lines, 'clip', clip);
      appendYamlDirField(lines, 'text_encoders', clip);
      appendYamlDirField(lines, 'vae', vae);
      appendYamlDirField(lines, 'loras', loras);
      appendYamlDirField(lines, 'controlnet', controlnet);
      appendYamlDirField(lines, 'upscale_models', upscales);
    }
  }

  lines.push('');
  return lines.join('\n');
}

export async function prepareComfyLaunchSpec(params: {
  readonly comfyBaseUrl: string;
  readonly comfyInstallDir: string;
  readonly comfySharedDir: string;
  readonly runtimeTempDir: string;
  readonly hardwareProfile?: HardwareBackendProfile;
  readonly pythonExecPath?: string;
  readonly dshHome?: string;
  readonly appDataDir?: string;
  readonly trustContext?: ExecutionTrustContext;
  readonly resolvePythonExecutable?: (installDir: string) => string;
}): Promise<ComfyLaunchSpec> {
  // W3-03: Local managed child process may ONLY listen on loopback!
  const validatedUrl = validateComfyBaseUrl(params.comfyBaseUrl, { requireLoopback: true });
  const listenHost = validatedUrl.hostname || '127.0.0.1';
  const listenPort = validatedUrl.port;

  const effectiveTrustContext: ExecutionTrustContext | undefined =
    params.trustContext || params.dshHome
      ? {
          ...params.trustContext,
          ...(params.dshHome && !params.trustContext?.dshHome ? { dshHome: params.dshHome } : {}),
        }
      : undefined;

  // W3-01 / W3R-01: Verify trusted ComfyUI layout & main.py entrypoint with independent trust anchor
  const verifiedLayout = await verifyTrustedComfyLayout(
    params.comfyInstallDir,
    process.platform,
    effectiveTrustContext,
  );
  const layout = resolveDistroLayout({
    comfyInstallDir: verifiedLayout.comfyCodeDir,
    comfySharedDir: params.comfySharedDir,
    ...(params.pythonExecPath ? { pythonExecPath: params.pythonExecPath } : {}),
    ...(params.dshHome ? { dshHome: params.dshHome } : {}),
    ...(params.appDataDir !== undefined ? { appDataDir: params.appDataDir } : {}),
  });
  const effectiveCodeDir = verifiedLayout.comfyCodeDir;
  const rawAssetRoot = layout.primaryAssetRoot || params.comfySharedDir;
  const validatedAssetRoot = await validateLocalFilesystemPath(rawAssetRoot, {
    labelZh: '共享模型目录',
    requireExists: false,
  });
  const effectiveAssetRoot = validatedAssetRoot.realPath;

  const explicitPython = params.pythonExecPath?.trim() ?? '';
  const candidatePython = explicitPython
    ? explicitPython
    : params.resolvePythonExecutable
      ? params.resolvePythonExecutable(effectiveCodeDir)
      : layout.pythonExecPath;

  // W3-01 / W3R-01: Re-verify trusted Python interpreter & independent binary/entrypoint trust before launch!
  const verifiedPython = await verifyTrustedPythonInterpreter({
    pythonExecPath: candidatePython,
    comfyInstallDir: effectiveCodeDir,
    ...(params.dshHome ? { dshHome: params.dshHome } : {}),
    ...(effectiveTrustContext ? { trustContext: effectiveTrustContext } : {}),
  });
  const pythonCommand = verifiedPython.pythonExecPath;

  // W3R-07: ComfyUI v0.3.27 `main.py` lines 21-28 unconditionally auto-loads `<comfyCodeDir>/extra_model_paths.yaml`
  // BEFORE processing `--extra-model-paths-config`! Refuse managed launch if an implicit YAML next to `main.py`
  // contains ANY filtered/unsafe/symlink/UNC/traversal entry or is itself a symlink, so filtered config can NEVER
  // be silently consumed by the backend!
  const implicitYamlAudit = auditImplicitComfyExtraModelPathsYaml(effectiveCodeDir);
  if (implicitYamlAudit.exists && !implicitYamlAudit.isSafe) {
    throw new EnvSecurityError(
      'E_ENV_UNSAFE_EXTRA_MODEL_PATHS',
      400,
      `检测到 ComfyUI 入口同目录存在未通过安全校验的 extra_model_paths.yaml（${implicitYamlAudit.yamlPath}），` +
        `固定版本 ComfyUI v0.3.27 启动时会先隐式加载该文件，已拒绝托管启动以防消费被过滤条目：` +
        `${implicitYamlAudit.reasons.slice(0, 3).join('；')}。请清理该文件中的非法/越界/联接条目后重试。`,
    );
  }

  // W3R-07: Materialize ONE dedicated Host-sanitized launch YAML containing ONLY verified safe
  // directories; NEVER pass raw install-root or Desktop `extra_model_paths.yaml` directly to ComfyUI!
  await mkdir(params.runtimeTempDir, { recursive: true, mode: 0o700 });
  const extraModelPathsFile = path.join(params.runtimeTempDir, 'extra_model_paths.yaml');
  await writeFile(
    extraModelPathsFile,
    formatExtraModelPathsYaml(effectiveAssetRoot, layout.extraModelPaths),
    'utf8',
  );

  const outputDir = path.join(effectiveAssetRoot, 'output');
  const userInputDir = path.join(effectiveAssetRoot, 'input');
  // R1-07 P0: Mount ComfyUI `--input-directory` onto a host-private write-isolated directory
  // (`runtimeTempDir/frozen_inputs`) rather than shared `ComfyUI-Shared/input`!
  const inputDir = path.join(params.runtimeTempDir, 'frozen_inputs');
  await mkdir(inputDir, { recursive: true, mode: 0o700 });

  const backendFlags =
    params.hardwareProfile === 'cuda_nvidia'
      ? NVIDIA_CUDA_VERIFIED_FLAGS
      : RX9070XT_VERIFIED_ROCM_FLAGS;

  const extraConfigArgs: string[] = ['--extra-model-paths-config', extraModelPathsFile];

  const args: string[] = [
    'main.py',
    ...backendFlags,
    '--listen',
    listenHost,
    '--port',
    String(listenPort),
    ...extraConfigArgs,
    '--output-directory',
    outputDir,
    '--input-directory',
    inputDir,
  ];

  return {
    pythonCommand,
    args,
    cwd: effectiveCodeDir,
    extraModelPathsFile,
    outputDir,
    inputDir,
    userInputDir,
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
 * Checks whether an OS PID is currently alive (`process.kill(pid, 0)`).
 * Returns `false` only on `ESRCH`; returns `true` if alive or if `EPERM` (exists but access denied).
 */
export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return false;
    return true;
  }
}

/**
 * Kills the entire ComfyUI Python + ROCm worker process tree (`taskkill /PID <pid> /T /F` on Windows).
 * Rejects on timeout, permission denial, or if the target PID remains alive after kill (R1-11).
 */
export async function defaultForceKillProcessTree(
  pid: number,
  options?: {
    readonly isPidAlive?: (pid: number) => boolean;
    readonly execFileImpl?: typeof execFile;
    readonly timeoutMs?: number;
  },
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const checkAlive = options?.isPidAlive ?? defaultIsPidAlive;
  const execFileFn = options?.execFileImpl ?? execFile;
  const timeoutMs = Math.max(200, options?.timeoutMs ?? 4_000);

  if (process.platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      execFileFn(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: timeoutMs },
        (err, stdout, stderr) => {
          if (!err) {
            resolve();
            return;
          }
          const errObj = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
          const detail = `${String(stderr ?? '')} ${String(stdout ?? '')} ${errObj.message}`.trim();
          const timedOut =
            errObj.killed === true ||
            errObj.code === 'ETIMEDOUT' ||
            /timed?\s*out/i.test(detail);
          if (timedOut) {
            reject(new Error(`Windows taskkill 强杀 PID ${pid} 超时（>${timeoutMs}ms），旧进程树可能仍在运行。`));
            return;
          }
          // Only treat non-zero taskkill as benign when the process is actually confirmed dead!
          if (!checkAlive(pid)) {
            resolve();
            return;
          }
          reject(
            new Error(
              `Windows taskkill 强杀 PID ${pid} 失败且目标进程仍存活（${detail || String(errObj.code ?? 'unknown')}）。`,
            ),
          );
        },
      );
    });
    return;
  }

  try {
    process.kill(pid, 'SIGKILL');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH' || !checkAlive(pid)) {
      return;
    }
    throw new Error(
      `SIGKILL 强杀 PID ${pid} 失败（${err instanceof Error ? err.message : String(err)}）。`,
    );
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
  private readonly prepareSimulatorBeforeStart?: (sim: Rx9070XtSimulator) => Promise<void> | void;
  private readonly usesDefaultSpawner: boolean;
  private readonly processTreeKiller: ProcessTreeKiller;
  private readonly isPidAliveFn?: (pid: number) => boolean;
  private readonly prioritySetter: ProcessPrioritySetter;
  private readonly resolvePythonExecutable?: (installDir: string) => string;
  private readonly dshHome?: string;
  private readonly trustContext?: ExecutionTrustContext;
  private readonly runtimeTempDir: string;
  private readonly coldStartTimeoutMs: number;
  private readonly restartReadyTimeoutMs: number;
  private readonly killVerifyTimeoutMs: number;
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
  private lastManagedPid: number | null = null;
  private childExited = false;
  private childExitPromise: Promise<void> | null = null;
  private managedExternalInstance = false;
  private pinnedImpactChild: ManagedChildProcessHandle | null = null;

  private lastLaunchSpec: ComfyLaunchSpec | null = null;
  private resolvedBaseUrl = '';
  private currentGeneration = 0;
  private totalRestarts = 0;
  private isBelowNormalApplied = false;
  private intentionalKillInFlight = false;
  private spawnInProgress = false;
  private transitionPromise: Promise<string> | null = null;

  constructor(options: ProcessManagerOptions) {
    this.settings = options.settings;
    this.probeReadyFn = options.probeReady;
    this.injectedSimulator = options.simulator;
    this.simulatorFactory = options.simulatorFactory;
    this.prepareSimulatorBeforeStart = options.prepareSimulatorBeforeStart;
    this.usesDefaultSpawner = !options.spawner;
    this.spawner = options.spawner ?? defaultProcessSpawner;
    this.processTreeKiller = options.processTreeKiller ?? defaultForceKillProcessTree;
    if (options.isPidAlive) {
      this.isPidAliveFn = options.isPidAlive;
    } else if (this.usesDefaultSpawner) {
      this.isPidAliveFn = defaultIsPidAlive;
    }
    this.prioritySetter = options.prioritySetter ?? defaultSetProcessPriority;
    this.resolvePythonExecutable = options.resolvePythonExecutable;
    this.dshHome = options.dshHome;
    this.trustContext = options.trustContext;
    this.runtimeTempDir =
      options.runtimeTempDir ?? path.join(canonicalTmpdir(), 'comfy-scratch-runtime');
    this.coldStartTimeoutMs = Math.max(200, options.coldStartTimeoutMs ?? 60_000);
    const defaultRestartTimeout =
      options.settings.hardwareProfile === 'cuda_nvidia' ? 30_000 : 8_000;
    this.restartReadyTimeoutMs = Math.max(
      100,
      options.restartReadyTimeoutMs ?? defaultRestartTimeout,
    );
    this.killVerifyTimeoutMs = Math.max(50, options.killVerifyTimeoutMs ?? 3_000);
    this.pollIntervalMs = Math.max(5, options.pollIntervalMs ?? 80);
    this.now = options.now ?? (() => Date.now());

    if (options.onStateChange) this.stateListeners.add(options.onStateChange);
    if (options.onStepOutput) this.stepOutputListeners.add(options.onStepOutput);
    if (options.onUnexpectedExit) this.unexpectedExitListeners.add(options.onUnexpectedExit);
  }

  private remote?: { origin:string; shared:string; state:BackendProcessState };
  setRemote(origin?:string, shared='') {
    this.remote = origin ? {origin, shared, state:'ready_idle'} : undefined;
  }
  get remoteAttached() { return !!this.remote; }

  get state(): BackendProcessState {
    if (this.remote) return this.remote.state;
    return this.currentState;
  }

  get activeBaseUrl(): string {
    if (this.remote) return this.remote.origin;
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
    const layout = resolveDistroLayout({
      comfyInstallDir: this.settings.comfyInstallDir,
      comfySharedDir: this.settings.comfySharedDir,
      ...(this.settings.pythonExecPath ? { pythonExecPath: this.settings.pythonExecPath } : {}),
      ...(this.dshHome ? { dshHome: this.dshHome } : {}),
    });
    return path.join(layout.primaryAssetRoot || this.settings.comfySharedDir, 'output');
  }

  get activeInputDir(): string {
    if (this.remote) return path.join(this.remote.shared,'input');
    if (this.settings.simulatorMode === 'rx9070xt_twin') {
      const configured = this.settings.comfySharedDir.trim();
      const isDefaultUnmounted =
        configured.replace(/\//g, '\\').toLowerCase() === 'e:\\comfy-desktop\\comfyui-shared';
      if (isDefaultUnmounted) {
        try {
          if (existsSync(configured)) {
            return path.join(configured, 'input');
          }
        } catch {
          // ignore
        }
        return path.join(this.runtimeTempDir, 'ComfyUI-Shared-Twin', 'input');
      }
      return path.join(configured, 'input');
    }
    const layout = resolveDistroLayout({
      comfyInstallDir: this.settings.comfyInstallDir,
      comfySharedDir: this.settings.comfySharedDir,
      ...(this.settings.pythonExecPath ? { pythonExecPath: this.settings.pythonExecPath } : {}),
      ...(this.dshHome ? { dshHome: this.dshHome } : {}),
    });
    return path.join(layout.primaryAssetRoot || this.settings.comfySharedDir, 'input');
  }

  get activeSimulator(): Rx9070XtSimulator | null {
    return this.injectedSimulator ?? this.ownedSimulator;
  }

  /** R1-07: Host-private write-isolated directory where immutable `_frozen_masks/` snapshots reside. */
  get activeFrozenInputDir(): string {
    return path.join(this.runtimeTempDir, 'frozen_inputs');
  }

  get pinnedImpactAtStart(): boolean {
    return !this.managedExternalInstance && !this.childExited && this.pinnedImpactChild !== null &&
      this.pinnedImpactChild === this.childProcess;
  }

  get isExternalUnmanagedInstance(): boolean {
    return !!this.remote || this.managedExternalInstance;
  }

  get ownershipMode(): BackendOwnershipMode {
    if (this.remote) return 'external_attached';
    if (this.settings.simulatorMode === 'rx9070xt_twin') {
      return 'simulator_twin';
    }
    if (this.managedExternalInstance && this.currentState !== 'cold_stopped') {
      return 'external_attached';
    }
    if (this.childProcess || this.lastManagedPid !== null || this.currentState === 'starting') {
      return 'managed_child';
    }
    return 'cold_unstarted';
  }

  /**
   * Non-intrusive peaceful probe for an already running external ComfyUI instance (e.g. 绘世启动器 on :8188).
   * - Never spawns a child process.
   * - If an attached external instance was closed by the user while idle, cleanly detaches back to `cold_stopped`.
   */
  async probeExternalAttach(timeoutMs = 800): Promise<boolean> {
    if (this.remote) return true;
    if (this.settings.simulatorMode === 'rx9070xt_twin' || this.transitionPromise) {
      return false;
    }
    if (this.childProcess || this.lastManagedPid !== null) {
      return false;
    }

    const trustedRemote = new Set<string>(this.settings.trustedRemoteComfyOrigins ?? []);
    if (this.settings.approvedRemoteComfyOrigin) {
      trustedRemote.add(this.settings.approvedRemoteComfyOrigin);
    }
    let validatedBaseUrl: string;
    try {
      validatedBaseUrl = validateComfyBaseUrl(this.settings.comfyBaseUrl, {
        ...(trustedRemote.size > 0 ? { trustedRemoteOrigins: trustedRemote } : {}),
      }).normalizedUrl;
    } catch {
      return false;
    }
    const baseUrl = validatedBaseUrl;
    const reachable = await this.probeReadyFn(timeoutMs);

    if (reachable) {
      if (this.currentState === 'cold_stopped' || this.currentState === 'error') {
        this.resolvedBaseUrl = baseUrl;
        this.managedExternalInstance = true;
        this.currentGeneration += 1;
        this.setState('ready_idle');
      }
      return true;
    }

    if (this.managedExternalInstance && this.currentState === 'ready_idle') {
      this.managedExternalInstance = false;
      this.resolvedBaseUrl = '';
      this.setState('cold_stopped');
    }
    return false;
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
    if (this.remote) {this.remote.state='executing';return;}
    if (this.currentState === 'ready_idle' || this.currentState === 'starting') {
      this.setState('executing');
    }
  }

  markIdle(): void {
    if (this.remote) {this.remote.state='ready_idle';return;}
    if (this.currentState === 'executing') {
      this.setState('ready_idle');
    }
  }

  markDeadlocked(): void {
    if (this.remote) {this.remote.state='deadlocked';return;}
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
   * R1-11 P0: Serializes BOTH health probing AND cold-start inside a single `transitionPromise`
   * critical section so concurrent `ensureReady()` calls when an external backend drops can NEVER
   * race past `probeReadyFn` to spawn duplicate processes!
   */
  async ensureReady(options?: { readonly requireManagedChild?: boolean }): Promise<string> {
    if (this.remote) {
      if (options?.requireManagedChild) throw Error('远程实例不允许本机进程托管');
      return this.remote.origin;
    }
    if (this.transitionPromise) {
      const baseUrl = await this.transitionPromise;
      if (options?.requireManagedChild && this.ownershipMode !== 'managed_child') {
        throw new Error(
          `当前后端归属为 ${this.ownershipMode}，未满足 managed_child 独占子进程恢复要求。`,
        );
      }
      return baseUrl;
    }

    const runEnsureFlow = async (): Promise<string> => {
      if (
        (this.currentState === 'ready_idle' || this.currentState === 'executing') &&
        (await this.probeReadyFn(1_200))
      ) {
        if (options?.requireManagedChild && this.ownershipMode !== 'managed_child') {
          throw new Error(
            `当前已运行实例归属为 ${this.ownershipMode}，无法作为 managed_child 恢复。`,
          );
        }
        await this.syncPriorityPolicy();
        return this.activeBaseUrl;
      }
      return await this.performColdStart(options);
    };

    const work = runEnsureFlow();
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
    if (this.remote) throw Error('远程算力需人工重启');
    while (this.transitionPromise) {
      await this.transitionPromise.catch(() => {});
    }

    const startedAt = this.now();
    this.setState('restarting');

    const runRestart = async (): Promise<ProcessRestartResult> => {
      if (this.settings.simulatorMode === 'rx9070xt_twin') {
        const sim = this.getOrCreateSimulator();
        if (this.prepareSimulatorBeforeStart) {
          await this.prepareSimulatorBeforeStart(sim);
        }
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

      if (this.managedExternalInstance) {
        throw new Error(
          `[E_EXTERNAL_INSTANCE_MANUAL_RESTART_REQUIRED] 当前和平附着的是外部非托管 ComfyUI 启动器实例（${this.activeBaseUrl}，如绘世启动器/手动开启的 ComfyUI）：为保护你的外部环境，插件不会强杀外部进程；请在外部启动器中点击「重启」后，再回到此处点击换新 Seed 降档重试。`,
        );
      }

      if (!this.childProcess && !this.lastLaunchSpec) {
        throw new Error(
          `当前不存在受托管的 ComfyUI 进程句柄，拒绝在未确认旧进程退出的情况下伪造重启（${this.activeBaseUrl}）。`,
        );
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
    baseUrlGuard.catch(() => {
      // Prevent Node unhandledRejection when no concurrent ensureReady() awaits transitionPromise
    });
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
      if (this.childProcess || this.lastManagedPid !== null) {
        await this.hardKillCurrentChild().catch(() => {});
      }
      this.managedExternalInstance = false;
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

  /**
   * R1-11: Shared single-instance guard enforced by EVERY start entry point (`performColdStart`
   * AND `spawnManagedComfyProcess`, including after `error` state). Refuses to spawn a second
   * process while a previously managed child handle or residual OS PID has not confirmed exit!
   */
  private assertNoLiveManagedProcess(): void {
    const child = this.childProcess;
    const pid = child?.pid ?? this.lastManagedPid;
    const eventStillRunning = Boolean(child && !this.childExited);
    const pidStillAlive = Boolean(pid && this.isPidAliveFn && this.isPidAliveFn(pid));

    if (!eventStillRunning && !pidStillAlive) {
      if (child && this.childExited) {
        this.childProcess = null;
      }
      this.lastManagedPid = null;
      return;
    }

    throw new Error(
      `检测到旧受管 ComfyUI 进程（PID=${String(pid ?? 'unknown')}）尚未确认退出，严禁启动重叠的第二个实例；请先确认旧进程终止后再试。`,
    );
  }

  private async performColdStart(options?: {
    readonly requireManagedChild?: boolean;
  }): Promise<string> {
    this.setState('starting');
    try {
      if (this.settings.simulatorMode === 'rx9070xt_twin') {
        if (options?.requireManagedChild) {
          throw new Error('当前处于仿真模式，无法以 managed_child 归属启动真实子进程。');
        }
        const sim = this.getOrCreateSimulator();
        if (this.prepareSimulatorBeforeStart) {
          await this.prepareSimulatorBeforeStart(sim);
        }
        const { baseUrl } = await sim.start();
        this.resolvedBaseUrl = baseUrl;
        this.currentGeneration += 1;
        this.isBelowNormalApplied = this.settings.belowNormalPriority;
        await this.waitForSystemStatsReady(this.coldStartTimeoutMs);
        this.setState('ready_idle');
        return this.resolvedBaseUrl;
      }

      // R1-11: Always check for lingering managed child / residual PID BEFORE probing or spawning!
      this.assertNoLiveManagedProcess();

      const trustedRemote = new Set<string>(this.settings.trustedRemoteComfyOrigins ?? []);
      if (this.settings.approvedRemoteComfyOrigin) {
        trustedRemote.add(this.settings.approvedRemoteComfyOrigin);
      }
      const validatedTarget = validateComfyBaseUrl(this.settings.comfyBaseUrl, {
        ...(trustedRemote.size > 0 ? { trustedRemoteOrigins: trustedRemote } : {}),
      });
      this.resolvedBaseUrl = validatedTarget.normalizedUrl;
      if (await this.probeReadyFn(1_000)) {
        // W3R-04: When caller explicitly requires restoring a `managed_child` ownership,
        // NEVER silently degrade into `external_attached`!
        if (options?.requireManagedChild) {
          this.managedExternalInstance = false;
          throw new Error(
            `目标地址（${this.resolvedBaseUrl}）已被外部实例占用，无法恢复原 managed_child 受管子进程归属。`,
          );
        }
        this.managedExternalInstance = true;
        this.currentGeneration += 1;
        this.setState('ready_idle');
        return this.resolvedBaseUrl;
      }

      this.managedExternalInstance = false;
      await this.spawnManagedComfyProcess(this.coldStartTimeoutMs);
      this.setState('ready_idle');
      return this.resolvedBaseUrl;
    } catch (err) {
      this.setState('error');
      throw err;
    }
  }

  private async spawnManagedComfyProcess(readyTimeoutMs: number): Promise<void> {
    // R1-11 P0: Synchronous re-entrancy latch + live-process check BOTH before async spec preparation
    // AND synchronously on the exact line prior to `spawner(spec)`!
    if (this.spawnInProgress) {
      throw new Error('ComfyUI 受管子进程正在启动准备中，拒绝并发重复拉起第二个实例。');
    }
    this.assertNoLiveManagedProcess();
    this.spawnInProgress = true;

    let child: ManagedChildProcessHandle;
    try {
      const effectiveTrustContext: ExecutionTrustContext | undefined =
        this.trustContext || this.dshHome
          ? {
              ...this.trustContext,
              ...(this.dshHome && !this.trustContext?.dshHome ? { dshHome: this.dshHome } : {}),
            }
          : undefined;
      const spec = await prepareComfyLaunchSpec({
        comfyBaseUrl: this.settings.comfyBaseUrl,
        comfyInstallDir: this.settings.comfyInstallDir,
        comfySharedDir: this.settings.comfySharedDir,
        runtimeTempDir: this.runtimeTempDir,
        ...(this.settings.hardwareProfile ? { hardwareProfile: this.settings.hardwareProfile } : {}),
        ...(this.settings.pythonExecPath ? { pythonExecPath: this.settings.pythonExecPath } : {}),
        ...(this.dshHome ? { dshHome: this.dshHome } : {}),
        ...(effectiveTrustContext ? { trustContext: effectiveTrustContext } : {}),
        ...(this.resolvePythonExecutable
          ? { resolvePythonExecutable: this.resolvePythonExecutable }
          : {}),
      });
      this.assertNoLiveManagedProcess();
      this.resolvedBaseUrl = formatUrlOriginFromParts('http:', spec.listenHost, spec.listenPort);
      this.managedExternalInstance = false;

      const pinnedImpact = await matchesPinnedImpactImplementation(path.join(spec.cwd, 'custom_nodes'));
      this.assertNoLiveManagedProcess();
      // W3-01 / W3R-01: Final pre-spawn independent identity & entrypoint digest check right before spawner()
      await verifyTrustedPythonInterpreter({
        pythonExecPath: spec.pythonCommand,
        comfyInstallDir: spec.cwd,
        ...(this.dshHome ? { dshHome: this.dshHome } : {}),
        ...(effectiveTrustContext ? { trustContext: effectiveTrustContext } : {}),
      });
      // W3R-07: Final pre-spawn TOCTOU guard against implicit `<comfyCodeDir>/extra_model_paths.yaml`
      const finalImplicitYamlAudit = auditImplicitComfyExtraModelPathsYaml(spec.cwd);
      if (finalImplicitYamlAudit.exists && !finalImplicitYamlAudit.isSafe) {
        throw new EnvSecurityError(
          'E_ENV_UNSAFE_EXTRA_MODEL_PATHS',
          400,
          `启动前复核发现 ComfyUI 入口同目录存在不安全的 extra_model_paths.yaml，已阻断启动：${finalImplicitYamlAudit.reasons.slice(0, 3).join('；')}`,
        );
      }
      // W3R-01: Always disable writing/loading in-tree `__pycache__/*.pyc` on managed spawns so
      // bytecode caches inside `comfyCodeDir` cannot bypass the verified `.py` source manifest!
      const launchSpec = {
        ...spec,
        args: ['-B', '-X', 'pycache_prefix=' + path.join(this.runtimeTempDir, 'pycache-' + randomUUID()), ...spec.args],
      };
      if (this.settings.staticColdStartOnly) assertStaticLaunch(launchSpec, effectiveTrustContext);
      this.lastLaunchSpec = launchSpec;
      child = this.spawner(launchSpec);
      this.pinnedImpactChild = pinnedImpact ? child : null;
      this.childProcess = child;
      this.lastManagedPid = typeof child.pid === 'number' ? child.pid : null;
      this.childExited = false;
    } finally {
      this.spawnInProgress = false;
    }
    let resolveChildExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveChildExit = resolve;
    });
    this.childExitPromise = exitPromise;
    this.currentGeneration += 1;

    attachLineReader(child.stdout, (line) => this.feedProcessOutputLine(line, 'stdout'));
    attachLineReader(child.stderr, (line) => this.feedProcessOutputLine(line, 'stderr'));

    let earlyExitError: Error | null = null;
    child.on('error', (err) => {
      earlyExitError = err;
    });
    child.on('exit', (code, signal) => {
      if (this.childProcess === child) {
        this.childExited = true;
        this.childProcess = null;
        this.isBelowNormalApplied = false;
        const exitedPid = child.pid ?? this.lastManagedPid;
        if (!exitedPid || !this.isPidAliveFn || !this.isPidAliveFn(exitedPid)) {
          this.lastManagedPid = null;
        }
      }
      resolveChildExit();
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
    const pid = child?.pid ?? this.lastManagedPid ?? undefined;
    if (!child && !pid) return;
    const exitPromise = this.childExitPromise;

    this.intentionalKillInFlight = true;
    try {
      if (pid) {
        await this.processTreeKiller(pid);
      } else if (child) {
        child.kill('SIGKILL');
      }

      // Verify old managed child ACTUALLY exited (both child 'exit' event & OS PID liveness check) before spawning replacement!
      const deadline = this.now() + this.killVerifyTimeoutMs;
      while (true) {
        const eventExited = !child || this.childExited || this.childProcess !== child;
        const pidDead = !pid || !this.isPidAliveFn || !this.isPidAliveFn(pid);
        if (eventExited && pidDead) {
          break;
        }
        if (this.now() >= deadline) {
          throw new Error(
            `强杀旧 ComfyUI 进程树（PID=${String(pid ?? 'unknown')}）在 ${this.killVerifyTimeoutMs}ms 内未确认退出，拒绝启动重叠实例。`,
          );
        }
        const waitSlice = Math.min(this.pollIntervalMs, Math.max(5, deadline - this.now()));
        if (!eventExited && exitPromise) {
          await Promise.race([
            exitPromise,
            new Promise<void>((r) => setTimeout(r, waitSlice)),
          ]);
        } else {
          await new Promise<void>((r) => setTimeout(r, waitSlice));
        }
      }

      if (this.childProcess === child) {
        this.childProcess = null;
      }
      this.lastManagedPid = null;
      this.childExitPromise = null;
      this.isBelowNormalApplied = false;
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
