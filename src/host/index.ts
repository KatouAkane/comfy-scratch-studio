import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { accessSync, existsSync, mkdirSync, statSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import {
  buildPresetWorkspaceAst,
  canApplySanitizedWorkflow,
  collectActiveWorkflowTopology,
  compileWorkspaceAst,
  inspectAndSanitizeWildWorkflow,
  isHardwareTierId,
  isValidSweepAxisKind,
  QUICK_STYLE_PRESETS,
  SweepPlanError,
  WorkflowInspectError,
} from '../compiler/index.js';
import type { LiveConfigValue } from '../dsh-ambient.js';
import {
  buildCustomTwinGpuProfile,
  buildTwinEnvSnapshotManifest,
  DEFAULT_DSH_HOST_CAPABILITIES,
  findTwinGpuProfileById,
  isBootstrapModelPackId,
  isGpuArchitectureFamily,
  mergeTwinGpuProfiles,
  normalizeTwinGpuProfile,
  resolveTwinProfileDetectedGpu,
  SANDBOX_DISPLAY_NAME_ZH,
  type BatchSweepPlanRequest,
  type BootstrapJobSnapshot,
  type BootstrapModelPackId,
  type ComfyScratchPublicSettings,
  type CustomStylePresetRecord,
  type CustomTwinGpuProfileInput,
  type CustomNodeJobSnapshot,
  type DetectedGpuHardwareInfo,
  type DiscoveredDistroCandidate,
  type DiskVolumeSpaceInfo,
  type EnvironmentDiagnosticReport,
  type ExecutionGateMode,
  type HardwareBackendProfile,
  type HardwareProfileSetting,
  type HardwareTierId,
  type HealthSnapshotPayload,
  type HostCapabilities,
  type HydratedModelPackCard,
  type ModelArch,
  type QuickStylePresetId,
  type ScratchWorkspaceAst,
  type SeedDrawCount,
  type SimulatorMode,
  type SseEventEnvelope,
  type SseEventType,
  type StagePopoutInfoPayload,
  type SweepAxisSpec,
  type TwinGpuProfileId,
  type TwinGpuProfileSpec,
} from '../shared/index.js';
import {
  createFileBackedHostStorageAdapter,
  redactHostSettingsForPublic,
  redactHostUrlForPublic,
  SettingsValidationError,
  validateAndNormalizeSettingsPatch,
  type ComfyAgentToolDefinition,
  type ComfyHostAdapter,
  type ComfyScratchSettings,
} from '../core/index.js';
import {
  BootstrapSimulator,
  CustomNodeSimulator,
  DEFAULT_RX9070XT_ENV_SNAPSHOT,
  LoraHubSimulator,
  TrainerCloudSimulator,
  type Rx9070XtSimulator,
} from '../simulator/index.js';
import {
  BatchSweepError,
  BatchSweepManager,
} from './batch-sweep-manager.js';
import {
  BootstrapError,
  BootstrapProvisioner,
  type BootstrapSubprocessRunner,
} from './bootstrap-provisioner.js';
import {
  CustomNodeError,
  CustomNodeManager,
} from './custom-node-manager.js';
import { ComfyClient, scanMergedModelsCatalog } from './comfy-client.js';
import {
  detectLocalGpuHardware,
  formatShortGpuBadgeLabel,
  getDistroKindLabelZh,
  resolveDistroLayout,
  mergeParsedExtraModelPaths,
  resolveDshBundledPython312,
  resolveEffectiveHardwareProfile,
  scanDiskVolumes,
  scanLocalComfyDistributions,
} from './distro-detector.js';
import {
  assertSafeGgufFilename,
  GgufSecurityError,
  verifyGgufFileWithinRealRoot,
} from './gguf-security.js';
import {
  EnvSecurityError,
  type ExecutionTrustContext,
  type LegacyTrustMigrationReport,
  migrateLegacyTrustRecords,
  resolveAndValidateComfyDestination,
  validateComfyBaseUrl,
  validateLocalFilesystemPath,
  validateLocalFilesystemPathSync,
  verifyTrustedComfyLayout,
  verifyTrustedPythonInterpreter,
} from './env-security.js';
import {
  extractWorkspaceReferenceInputPath,
  GalleryLibrary,
  GalleryLibraryError,
} from './gallery-library.js';
import {
  LoraHub,
  LoraHubError,
  mountLoraIntoWorkspace,
  resolveSystemEnvProxyUrl,
  type LoraSourceEndpoints,
} from './lora-hub.js';
import {
  analyzePngMaskAreaRatio,
  measureInputImageFileInInputDir,
  measureMaskFileInInputDir,
  measureWorkspaceInpaintMasks,
  measureWorkspaceInputImages,
} from './mask-inspector.js';
import {
  isAllowedWriteRequestHeaders,
  isAllowedWriteSecFetchSite,
  isPathInsideRoot,
  MAX_WORKFLOW_IMPORT_BYTES,
  PathBoundaryViolationError,
  readFileWithinRealRoot,
  SAFE_IMAGE_RESPONSE_HEADERS,
  sniffSafeRasterImage,
  withFileCommitLock,
  writeFileAtomicallyWithinRealRoot,
  type AtomicReplaceFsOps,
  type DnsLookupFn,
} from './network-security.js';
import { PresetLibrary, PresetLibraryError } from './preset-library.js';
import {
  ProcessManager,
  type ProcessPrioritySetter,
  type ProcessSpawner,
  type ProcessTreeKiller,
} from './process-manager.js';
import {
  QueueScheduler,
  SameSeedForbiddenError,
  type QueueLane,
} from './queue-scheduler.js';
import { renderStandaloneStageHtml } from './stage-page.js';
import { createComfyAgentTools } from './tools.js';
import {
  evaluateLocalHardwareRiskPrecheck,
  TrainerHub,
  TrainerHubError,
  WINDOWS_PAGEFILE_BYTES,
  type LocalDroppedImageInput,
  type TrainerHardwareBaseline,
} from './trainer-hub.js';
import { SilentDeadlockWatchdog } from './watchdog.js';

export * from '../core/index.js';
export * from './comfy-client.js';
export * from './distro-detector.js';
export * from './env-security.js';
export * from './gguf-security.js';
export * from './gallery-library.js';
export * from './bootstrap-provisioner.js';
export * from './custom-node-manager.js';
export * from './lora-hub.js';
export * from './mask-inspector.js';
export * from './network-security.js';
export * from './preset-library.js';
export * from './process-manager.js';
export * from './watchdog.js';
export * from './queue-scheduler.js';
export * from './stage-page.js';
export * from './tools.js';
export * from './trainer-hub.js';
export * from './xy-grid-compositor.js';
export * from './batch-sweep-manager.js';

export const PLUGIN_VERSION = '0.2.3';
export const API_PREFIX = '/comfy-scratch';

/** Cordis root plugin name — must match bare package name for dsh-client-modules. */
export const name = 'dsh-plugin-comfy-scratch';

/** Required Host services (agents/settings resolved optionally via ctx.get). */
export const inject = ['webServer', 'connection', 'tools'] as const;

export const Config = z.object({
  comfyBaseUrl: z.string().default('http://127.0.0.1:8188').volatile(),
  comfyInstallDir: z
    .string()
    .default('E:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI')
    .volatile(),
  comfySharedDir: z.string().default('E:\\Comfy-Desktop\\ComfyUI-Shared').volatile(),
  simulatorMode: z
    .union([z.const('disabled'), z.const('rx9070xt_twin')])
    .default('rx9070xt_twin')
    .volatile(),
  hardwareProfile: z
    .union([z.const('auto'), z.const('rocm_rx9070xt'), z.const('cuda_nvidia')])
    .default('auto')
    .volatile(),
  pythonExecPath: z.string().default('').volatile(),
  defaultGateMode: z
    .union([z.const('review_first'), z.const('auto_run')])
    .default('review_first')
    .volatile(),
  defaultTier: z
    .union([z.const('safe_720p'), z.const('balanced_864p'), z.const('high_1080p')])
    .default('balanced_864p')
    .volatile(),
  watchdogSilentMs: z.number().min(1_000).default(600_000).volatile(),
  autoPurgeIdleMs: z.number().min(0).default(15_000).volatile(),
  belowNormalPriority: z.boolean().default(true).volatile(),
  proxyUrl: z.string().default('').volatile(),
  civitaiApiKey: z.string().default('').role('secret').volatile(),
  hfToken: z.string().default('').role('secret').volatile(),
  cloudTrainerBaseUrl: z.string().default('').volatile(),
  cloudTrainerApiKey: z.string().default('').role('secret').volatile(),
});

export interface RuntimeEnvOverrides {
  simulatorMode?: SimulatorMode;
  comfyInstallDir?: string;
  comfySharedDir?: string;
  pythonExecPath?: string;
  hardwareProfile?: HardwareProfileSetting;
  comfyBaseUrl?: string;
  /** Transient request flag (not persisted directly): explicitly approves non-loopback `comfyBaseUrl`. */
  allowRemoteComfyBaseUrl?: boolean;
  /** Persisted explicitly approved non-loopback ComfyUI origin (e.g. `http://192.168.1.20:8188`). */
  approvedRemoteComfyOrigin?: string;
}

export interface AppliedEnvOverrideOutcome {
  readonly report: EnvironmentDiagnosticReport;
  readonly curatedPacks?: readonly HydratedModelPackCard[];
}

export interface HostPluginRawConfig {
  readonly comfyBaseUrl?: LiveConfigValue<string>;
  readonly comfyInstallDir?: LiveConfigValue<string>;
  readonly comfySharedDir?: LiveConfigValue<string>;
  readonly simulatorMode?: LiveConfigValue<SimulatorMode>;
  readonly hardwareProfile?: LiveConfigValue<HardwareProfileSetting>;
  readonly pythonExecPath?: LiveConfigValue<string>;
  readonly defaultGateMode?: LiveConfigValue<ExecutionGateMode>;
  readonly defaultTier?: LiveConfigValue<HardwareTierId>;
  readonly watchdogSilentMs?: LiveConfigValue<number>;
  readonly autoPurgeIdleMs?: LiveConfigValue<number>;
  readonly belowNormalPriority?: LiveConfigValue<boolean>;
  readonly proxyUrl?: LiveConfigValue<string>;
  readonly civitaiApiKey?: LiveConfigValue<string>;
  readonly hfToken?: LiveConfigValue<string>;
  readonly cloudTrainerBaseUrl?: LiveConfigValue<string>;
  readonly cloudTrainerApiKey?: LiveConfigValue<string>;
}

export interface ResolvedHostSettings {
  readonly comfyBaseUrl: string;
  readonly comfyInstallDir: string;
  readonly comfySharedDir: string;
  readonly simulatorMode: SimulatorMode;
  readonly configuredHardwareProfile: HardwareProfileSetting;
  readonly hardwareProfile: HardwareBackendProfile;
  readonly pythonExecPath: string;
  readonly approvedRemoteComfyOrigin?: string;
  readonly trustedRemoteComfyOrigins: ReadonlySet<string>;
  readonly defaultGateMode: ExecutionGateMode;
  readonly defaultTier: HardwareTierId;
  readonly watchdogSilentMs: number;
  readonly autoPurgeIdleMs: number;
  readonly belowNormalPriority: boolean;
  readonly proxyUrl: string;
  readonly civitaiApiKey: string;
  readonly hfToken: string;
  readonly cloudTrainerBaseUrl: string;
  readonly cloudTrainerApiKey: string;
}

export interface HostRuntimeDeps {
  readonly simulator?: Rx9070XtSimulator;
  readonly simulatorFactory?: (hooks: {
    readonly onStdoutLine: (line: string) => void;
  }) => Rx9070XtSimulator;
  readonly spawner?: ProcessSpawner;
  readonly processTreeKiller?: ProcessTreeKiller;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly killVerifyTimeoutMs?: number;
  readonly prioritySetter?: ProcessPrioritySetter;
  readonly resolvePythonExecutable?: (installDir: string) => string;
  readonly runtimeTempDir?: string;
  readonly getSystemIdleMs?: () => Promise<number> | number;
  readonly getCurrentGateMode?: () => ExecutionGateMode;
  readonly isEnvSwitchInProgress?: () => boolean;
  readonly cancelConfirmTimeoutMs?: number;
  readonly watchdogCheckIntervalMs?: number;
  readonly idlePollIntervalMs?: number;
  readonly coldStartTimeoutMs?: number;
  readonly restartReadyTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly randomSeedGenerator?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly dnsLookup?: DnsLookupFn;
  readonly allowedOutboundOrigins?: readonly string[];
  readonly trendingCacheFilePath?: string;
  readonly flushWorkspacePersistence?: (options?: { readonly throwOnError?: boolean }) => Promise<void>;
  readonly workspacePersistOps?: {
    readonly writeFile?: typeof writeFile;
    readonly rename?: typeof rename;
    readonly rm?: typeof rm;
    readonly mkdir?: typeof mkdir;
  };
  readonly envPersistOps?: {
    readonly writeFile?: typeof writeFile;
    readonly rename?: typeof rename;
    readonly rm?: typeof rm;
    readonly mkdir?: typeof mkdir;
  };
  readonly beforeEnvPersistWriteHook?: (
    nextOverrides: Readonly<RuntimeEnvOverrides>,
  ) => Promise<void> | void;
  readonly envApplyAfterPersistHook?: (
    nextOverrides: Readonly<RuntimeEnvOverrides>,
  ) => Promise<void> | void;
  readonly afterEnvBackendStopHook?: (
    nextOverrides: Readonly<RuntimeEnvOverrides>,
  ) => Promise<void> | void;
  readonly afterEnvWorkspaceHydrationHook?: (info: {
    readonly hydratedWorkspace: ScratchWorkspaceAst;
    readonly workspaceRevision: number;
    readonly hydratedChanged: boolean;
  }) => Promise<void> | void;
  /** Deterministic test hook invoked inside `compileWorkspaceOnHost` to pin concurrent commit interleavings. */
  readonly beforeWorkspaceCompileHook?: (info: {
    readonly route: string;
    readonly workspace: ScratchWorkspaceAst;
    readonly presetId?: string;
  }) => Promise<void> | void;
  readonly loraHub?: LoraHub;
  readonly loraSimulator?: LoraHubSimulator;
  readonly loraEndpoints?: Partial<LoraSourceEndpoints>;
  readonly loraFetchImpl?: typeof fetch;
  readonly loraProbeTimeoutMs?: number;
  readonly loraSearchTimeoutMs?: number;
  readonly loraMaxDownloadBytes?: number;
  readonly loraReadTimeoutMs?: number;
  readonly loraFileOps?: AtomicReplaceFsOps;
  readonly trainerHub?: TrainerHub;
  readonly trainerSimulator?: TrainerCloudSimulator;
  readonly trainerCloudWorkerBaseUrl?: string;
  readonly trainerTrustedCredentialOrigins?: readonly string[];
  readonly trainerFetchImpl?: typeof fetch;
  readonly trainerPollIntervalMs?: number;
  readonly trainerCancelTimeoutMs?: number;
  readonly trainerMaxArtifactBytes?: number;
  readonly trainerReadTimeoutMs?: number;
  readonly trainerFileOps?: AtomicReplaceFsOps;
  readonly bootstrapProvisioner?: BootstrapProvisioner;
  readonly bootstrapSimulator?: BootstrapSimulator;
  readonly bootstrapSubprocessRunner?: BootstrapSubprocessRunner;
  readonly customNodeManager?: CustomNodeManager;
  readonly customNodeSimulator?: CustomNodeSimulator;
  readonly customNodeSubprocessRunner?: BootstrapSubprocessRunner;
  readonly gpuDetector?: () => Promise<DetectedGpuHardwareInfo>;
  readonly diskScanner?: () => Promise<readonly DiskVolumeSpaceInfo[]>;
  readonly distroScanner?: (customRootDir?: string) => Promise<readonly DiscoveredDistroCandidate[]>;
  readonly dshHome?: string;
  readonly hostStateDir?: string;
  readonly executionTrustContext?: ExecutionTrustContext;
  /** Persistent fallback shared dir (`<DSH_HOME>/storages/comfy-scratch-shared`) for zero-config DSH in-app installs. */
  readonly autoPersistentSharedDir?: string;
  readonly maxWorkflowImportBytes?: number;
  readonly inspectWorkflow?: typeof inspectAndSanitizeWildWorkflow;
  readonly galleryLibrary?: GalleryLibrary;
  /** Optional host capability override (primarily for tests or preview harnesses). */
  readonly hostCapabilities?: HostCapabilities;
  /** Static host-configured ComfyUI base URL trusted for remote origin checks (never sourced from mutable settings overrides). */
  readonly trustedStaticComfyBaseUrl?: string;
}

export interface MountedComfyScratchHost {
  readonly capabilities: HostCapabilities;
  readonly settings: ResolvedHostSettings;
  readonly runtime: HostRuntimeInstance;
  readonly tools: readonly ComfyAgentToolDefinition[];
  readonly getPublicSettings: () => ComfyScratchPublicSettings;
  readonly getHealthSnapshot: () => HealthSnapshotPayload;
  readonly dispose: () => Promise<void>;
}

export interface HostRuntimeInstance {
  readonly settings: ResolvedHostSettings;
  readonly comfyClient: ComfyClient;
  readonly processManager: ProcessManager;
  readonly watchdog: SilentDeadlockWatchdog;
  readonly queueScheduler: QueueScheduler;
  readonly loraHub: LoraHub;
  readonly trainerHub: TrainerHub;
  readonly presetLibrary: PresetLibrary;
  readonly galleryLibrary: GalleryLibrary;
  readonly bootstrapProvisioner: BootstrapProvisioner;
  readonly customNodeManager: CustomNodeManager;
  waitForGalleryArchiveIdle(): Promise<void>;
  getTwinProfiles(): {
    readonly activeProfileId: TwinGpuProfileId;
    readonly profiles: readonly TwinGpuProfileSpec[];
  };
  selectTwinProfile(profileId: TwinGpuProfileId): Promise<EnvironmentDiagnosticReport>;
  saveCustomTwinProfile(input: CustomTwinGpuProfileInput): Promise<{
    readonly created: TwinGpuProfileSpec;
    readonly profiles: readonly TwinGpuProfileSpec[];
    readonly report: EnvironmentDiagnosticReport;
  }>;
  deleteCustomTwinProfile(profileId: TwinGpuProfileId): Promise<{
    readonly profiles: readonly TwinGpuProfileSpec[];
    readonly activeProfileId: TwinGpuProfileId;
    readonly report: EnvironmentDiagnosticReport;
  }>;
  inspectEnvironment(): Promise<EnvironmentDiagnosticReport>;
  scanLocalDistros(customRootDir?: string): Promise<readonly DiscoveredDistroCandidate[]>;
  applyEnvironmentOverrides(patch: RuntimeEnvOverrides): Promise<EnvironmentDiagnosticReport>;
  applyEnvironmentOverridesWithCatalog?(patch: RuntimeEnvOverrides): Promise<AppliedEnvOverrideOutcome>;
  reverifyLegacyTrustCredentials(options?: {
    readonly releaseArchivePath?: string;
    readonly fetchOfficialRelease?: boolean;
    readonly expectedReleaseSha256?: string;
  }): Promise<LegacyTrustMigrationReport>;
  dispose(): Promise<void>;
}

/** Reads either a plain value or a schemastery `.volatile()` live reference. */
export function liveValue<T>(value: LiveConfigValue<T> | undefined): T | undefined {
  if (
    value !== null &&
    value !== undefined &&
    typeof value === 'object' &&
    'get' in value &&
    typeof (value as { get?: unknown }).get === 'function'
  ) {
    return (value as { get(): T }).get();
  }
  return value as T | undefined;
}

export function createHostSettingsReader(
  config?: HostPluginRawConfig,
  options?: {
    readonly getOverrides?: () => RuntimeEnvOverrides;
    readonly getDetectedGpu?: () => DetectedGpuHardwareInfo | null;
    readonly dshHome?: string;
    readonly readStorageSettings?: () => ComfyScratchSettings;
    readonly trustedStaticComfyBaseUrl?: string;
  },
): ResolvedHostSettings {
  const raw = config ?? {};
  const str = (v: LiveConfigValue<string> | undefined, fallback: string): string => {
    const resolved = liveValue(v);
    return typeof resolved === 'string' ? resolved : fallback;
  };
  const num = (v: LiveConfigValue<number> | undefined, fallback: number): number => {
    const resolved = liveValue(v);
    return typeof resolved === 'number' && Number.isFinite(resolved) ? resolved : fallback;
  };
  const bool = (v: LiveConfigValue<boolean> | undefined, fallback: boolean): boolean => {
    const resolved = liveValue(v);
    return typeof resolved === 'boolean' ? resolved : fallback;
  };
  const readStorage = options?.readStorageSettings;

  return {
    get comfyBaseUrl() {
      const ov = options?.getOverrides?.().comfyBaseUrl;
      if (typeof ov === 'string' && ov.trim()) return ov.trim();
      if (readStorage) return readStorage().comfyBaseUrl;
      return str(raw.comfyBaseUrl, 'http://127.0.0.1:8188');
    },
    get comfyInstallDir() {
      const ov = options?.getOverrides?.().comfyInstallDir;
      if (typeof ov === 'string' && ov.trim()) return ov.trim();
      if (readStorage) return readStorage().comfyInstallDir;
      return str(raw.comfyInstallDir, 'E:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI');
    },
    get comfySharedDir() {
      const ov = options?.getOverrides?.().comfySharedDir;
      if (typeof ov === 'string' && ov.trim()) return ov.trim();
      if (readStorage) return readStorage().comfySharedDir;
      return str(raw.comfySharedDir, 'E:\\Comfy-Desktop\\ComfyUI-Shared');
    },
    get simulatorMode(): SimulatorMode {
      const ov = options?.getOverrides?.().simulatorMode;
      if (ov === 'disabled' || ov === 'rx9070xt_twin') return ov;
      if (readStorage) return readStorage().simulatorMode;
      const resolved = liveValue(raw.simulatorMode);
      return resolved === 'disabled' || resolved === 'rx9070xt_twin' ? resolved : 'rx9070xt_twin';
    },
    get configuredHardwareProfile(): HardwareProfileSetting {
      const ov = options?.getOverrides?.().hardwareProfile;
      if (ov === 'auto' || ov === 'cuda_nvidia' || ov === 'rocm_rx9070xt') return ov;
      if (readStorage) return readStorage().hardwareProfile;
      const resolved = liveValue(raw.hardwareProfile);
      return resolved === 'auto' || resolved === 'cuda_nvidia' || resolved === 'rocm_rx9070xt'
        ? resolved
        : 'rocm_rx9070xt';
    },
    get hardwareProfile(): HardwareBackendProfile {
      const configured = this.configuredHardwareProfile;
      if (configured === 'cuda_nvidia' || configured === 'rocm_rx9070xt') {
        return configured;
      }
      const layout = resolveDistroLayout({
        comfyInstallDir: this.comfyInstallDir,
        comfySharedDir: this.comfySharedDir,
        pythonExecPath: this.pythonExecPath,
        ...(options?.dshHome ? { dshHome: options.dshHome } : {}),
      });
      return resolveEffectiveHardwareProfile({
        configured,
        detectedTorchBackend: layout.detectedTorchBackend,
        detectedGpu: options?.getDetectedGpu?.() ?? null,
      });
    },
    get pythonExecPath() {
      const ov = options?.getOverrides?.().pythonExecPath;
      if (typeof ov === 'string') return ov.trim();
      if (readStorage) return readStorage().pythonExecPath;
      return str(raw.pythonExecPath, '');
    },
    get approvedRemoteComfyOrigin() {
      const ov = options?.getOverrides?.().approvedRemoteComfyOrigin;
      if (typeof ov === 'string' && ov.trim()) return ov.trim();
      return undefined;
    },
    get trustedRemoteComfyOrigins(): ReadonlySet<string> {
      const origins = new Set<string>();
      const rawStatic = options?.trustedStaticComfyBaseUrl ?? str(raw.comfyBaseUrl, '');
      if (rawStatic) {
        try {
          const parsedStatic = validateComfyBaseUrl(rawStatic, { allowRemote: true });
          if (!parsedStatic.isLoopback) {
            origins.add(parsedStatic.origin);
          }
        } catch {
          // ignore invalid static base URL
        }
      }
      const ov = options?.getOverrides?.().approvedRemoteComfyOrigin;
      if (typeof ov === 'string' && ov.trim()) {
        try {
          const parsedOv = validateComfyBaseUrl(ov, { allowRemote: true });
          if (!parsedOv.isLoopback) {
            origins.add(parsedOv.origin);
          }
        } catch {
          // ignore invalid persisted approved origin
        }
      }
      return origins;
    },
    get defaultGateMode(): ExecutionGateMode {
      if (readStorage) return readStorage().defaultGateMode;
      const resolved = liveValue(raw.defaultGateMode);
      return resolved === 'auto_run' || resolved === 'review_first' ? resolved : 'review_first';
    },
    get defaultTier(): HardwareTierId {
      if (readStorage) return readStorage().defaultTier;
      const resolved = liveValue(raw.defaultTier);
      return resolved === 'safe_720p' || resolved === 'balanced_864p' || resolved === 'high_1080p'
        ? resolved
        : 'balanced_864p';
    },
    get watchdogSilentMs() {
      if (readStorage) return Math.max(50, readStorage().watchdogSilentMs);
      return Math.max(50, num(raw.watchdogSilentMs, 600_000));
    },
    get autoPurgeIdleMs() {
      if (readStorage) return Math.max(0, readStorage().autoPurgeIdleMs);
      return Math.max(0, num(raw.autoPurgeIdleMs, 15_000));
    },
    get belowNormalPriority() {
      if (readStorage) return readStorage().belowNormalPriority;
      return bool(raw.belowNormalPriority, true);
    },
    get proxyUrl() {
      if (readStorage) return readStorage().proxyUrl;
      return str(raw.proxyUrl, '');
    },
    get civitaiApiKey() {
      if (readStorage) return readStorage().civitaiApiKey;
      return str(raw.civitaiApiKey, '');
    },
    get hfToken() {
      if (readStorage) return readStorage().hfToken;
      return str(raw.hfToken, '');
    },
    get cloudTrainerBaseUrl() {
      if (readStorage) return readStorage().cloudTrainerBaseUrl;
      return str(raw.cloudTrainerBaseUrl, '');
    },
    get cloudTrainerApiKey() {
      if (readStorage) return readStorage().cloudTrainerApiKey;
      return str(raw.cloudTrainerApiKey, '');
    },
  };
}

export function createHostRuntime(
  settings: ResolvedHostSettings,
  deps: HostRuntimeDeps = {},
  callbacks?: {
    readonly onSseBroadcast?: <T>(type: SseEventType, payload: T) => void;
    readonly onStateSnapshotChange?: () => void;
  },
): HostRuntimeInstance {
  let processManagerRef: ProcessManager | null = null;

  const comfyClient = new ComfyClient({
    getBaseUrl: () => (processManagerRef ? processManagerRef.activeBaseUrl : settings.comfyBaseUrl),
    getTrustedRemoteOrigins: () => settings.trustedRemoteComfyOrigins,
    ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });

  let prepareSimulatorHook: ((sim: Rx9070XtSimulator) => Promise<void>) | null = null;
  let hardwareBaselineResolver: (() => TrainerHardwareBaseline | null) | null = null;

  const processManager = new ProcessManager({
    settings,
    probeReady: (timeoutMs) => comfyClient.probeReady(timeoutMs),
    ...(deps.simulator ? { simulator: deps.simulator } : {}),
    ...(deps.simulatorFactory ? { simulatorFactory: deps.simulatorFactory } : {}),
    prepareSimulatorBeforeStart: async (sim) => {
      await prepareSimulatorHook?.(sim);
    },
    ...(deps.spawner ? { spawner: deps.spawner } : {}),
    ...(deps.processTreeKiller ? { processTreeKiller: deps.processTreeKiller } : {}),
    ...(deps.isPidAlive ? { isPidAlive: deps.isPidAlive } : {}),
    ...(deps.killVerifyTimeoutMs !== undefined
      ? { killVerifyTimeoutMs: deps.killVerifyTimeoutMs }
      : {}),
    ...(deps.prioritySetter ? { prioritySetter: deps.prioritySetter } : {}),
    ...(deps.resolvePythonExecutable
      ? { resolvePythonExecutable: deps.resolvePythonExecutable }
      : {}),
    ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
    ...(deps.executionTrustContext ? { trustContext: deps.executionTrustContext } : {}),
    ...(deps.runtimeTempDir ? { runtimeTempDir: deps.runtimeTempDir } : {}),
    ...(deps.coldStartTimeoutMs !== undefined
      ? { coldStartTimeoutMs: deps.coldStartTimeoutMs }
      : {}),
    ...(deps.restartReadyTimeoutMs !== undefined
      ? { restartReadyTimeoutMs: deps.restartReadyTimeoutMs }
      : {}),
    ...(deps.pollIntervalMs !== undefined ? { pollIntervalMs: deps.pollIntervalMs } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    onStateChange: () => {
      callbacks?.onStateSnapshotChange?.();
    },
  });
  processManagerRef = processManager;

  let queueSchedulerRef: QueueScheduler | null = null;

  const watchdog = new SilentDeadlockWatchdog({
    getSilentThresholdMs: () => settings.watchdogSilentMs,
    forceKillAndRestart: () => processManager.forceKillAndRestart(),
    ...(deps.watchdogCheckIntervalMs !== undefined
      ? { checkIntervalMs: deps.watchdogCheckIntervalMs }
      : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.randomSeedGenerator ? { randomSeedGenerator: deps.randomSeedGenerator } : {}),
    onDeadlockDetected: (info) => {
      queueSchedulerRef?.notifyWatchdogDeadlockDetected(info.jobId);
    },
    onDeadlockRecovered: (info) => {
      queueSchedulerRef?.handleWatchdogDeadlockRecovered({
        jobId: info.jobId,
        offer: info.offer,
        ...(info.deadlockNodeId ? { deadlockNodeId: info.deadlockNodeId } : {}),
      });
    },
    onRecoveryError: (jobId, error) => {
      queueSchedulerRef?.handleWatchdogRecoveryFailed(jobId, error);
    },
  });

  const resolveCurrentDistroLayout = () =>
    resolveDistroLayout({
      comfyInstallDir: settings.comfyInstallDir,
      comfySharedDir: settings.comfySharedDir,
      pythonExecPath: settings.pythonExecPath,
      ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
    });

  const resolveScanPaths = async (layout: ReturnType<typeof resolveDistroLayout>) => {
    const warm = processManager.state === 'ready_idle' || processManager.state === 'executing'
      || processManager.ownershipMode === 'external_attached';
    const runtimePaths = settings.simulatorMode === 'disabled' && warm
      ? await comfyClient.getRuntimeModelPaths().catch(() => null) : null;
    return mergeParsedExtraModelPaths([layout.extraModelPaths, runtimePaths]);
  };

  const resolveEffectiveSharedDir = (): string => {
    const configured = settings.comfySharedDir.trim();
    if (settings.simulatorMode !== 'rx9070xt_twin') {
      const layout = resolveCurrentDistroLayout();
      return layout.primaryAssetRoot || configured;
    }
    const isDefaultWindowsPath =
      configured.replace(/\//g, '\\').toLowerCase() === 'e:\\comfy-desktop\\comfyui-shared';
    if (!isDefaultWindowsPath) {
      return configured;
    }
    try {
      accessSync(configured);
      return configured;
    } catch {
      if (deps.autoPersistentSharedDir) {
        return deps.autoPersistentSharedDir;
      }
      return deps.runtimeTempDir
        ? path.join(deps.runtimeTempDir, 'ComfyUI-Shared-Twin')
        : path.join(
            os.tmpdir(),
            process.env.VITEST
              ? `dsh-comfy-scratch-shared-twin-${process.pid}`
              : 'dsh-comfy-scratch-shared-twin',
          );
    }
  };

  const galleryLibrary =
    deps.galleryLibrary ??
    new GalleryLibrary({
      resolveSharedDir: resolveEffectiveSharedDir,
      ...(deps.now ? { now: deps.now } : {}),
    });
  const pendingGalleryArchiveTasks = new Set<Promise<void>>();
  const waitForGalleryArchiveIdle = async (): Promise<void> => {
    while (pendingGalleryArchiveTasks.size > 0) {
      await Promise.allSettled([...pendingGalleryArchiveTasks]);
    }
  };

  const archiveSucceededJobToGallery = async (info: {
    readonly job: import('../shared/index.js').QueueJobRecord;
    readonly workspaceSnapshot: ScratchWorkspaceAst;
    readonly outputImages: readonly import('./comfy-client.js').ComfyOutputImageRef[];
  }): Promise<void> => {
    const effectiveShared = path.resolve(resolveEffectiveSharedDir());
    const twinFallbackRoot = deps.runtimeTempDir
      ? path.resolve(deps.runtimeTempDir, 'ComfyUI-Shared-Twin')
      : path.resolve(
          os.tmpdir(),
          process.env.VITEST
            ? `dsh-comfy-scratch-shared-twin-${process.pid}`
            : 'dsh-comfy-scratch-shared-twin',
        );
    const autoPersistentRoot = deps.autoPersistentSharedDir
      ? path.resolve(deps.autoPersistentSharedDir)
      : null;
    // Never silently mkdir an explicitly configured non-existent ComfyUI-Shared path on disk;
    // only auto-create the managed temp twin fallback root or DSH zero-config persistent storage root.
    if (
      effectiveShared !== twinFallbackRoot &&
      effectiveShared !== autoPersistentRoot &&
      !existsSync(effectiveShared)
    ) {
      return;
    }
    if (effectiveShared === autoPersistentRoot && !existsSync(effectiveShared)) {
      await mkdir(effectiveShared, { recursive: true });
    }

    const outBuffers: { readonly bytes: Buffer }[] = [];
    const outputDir = path.resolve(processManager.activeOutputDir);
    for (const img of info.outputImages) {
      if (!img.filename || img.filename.includes('..') || img.filename.includes('\0')) continue;
      let loadedBytes: Buffer | null = null;
      try {
        const localRead = await readFileWithinRealRoot(
          outputDir,
          path.resolve(outputDir, img.subfolder ?? '', img.filename),
        );
        if (localRead) loadedBytes = localRead.bytes;
      } catch {
        // Fallback to ComfyUI HTTP view endpoint below
      }
      if (!loadedBytes) {
        try {
          const fetched = await comfyClient.fetchOutputImage({
            filename: img.filename,
            ...(img.subfolder ? { subfolder: img.subfolder } : {}),
            type: img.type ?? 'output',
          });
          loadedBytes = fetched.bytes;
        } catch {
          // ignore unreadable image
        }
      }
      if (loadedBytes && loadedBytes.length > 0) {
        outBuffers.push({ bytes: loadedBytes });
      }
    }
    if (outBuffers.length === 0) return;

    // Persist before-reference input image alongside output when Img2Img / Inpaint / ControlNet / FaceDetailer used
    let beforeReferenceImage: { readonly bytes: Buffer } | null = null;
    const refInputPath = extractWorkspaceReferenceInputPath(info.workspaceSnapshot);
    if (refInputPath) {
      const inputDir = path.resolve(processManager.activeInputDir);
      try {
        const refRead = await readFileWithinRealRoot(
          inputDir,
          path.resolve(inputDir, refInputPath),
        );
        if (refRead) {
          beforeReferenceImage = { bytes: refRead.bytes };
        }
      } catch {
        // Fallback to URL reference if unreadable from inputDir
      }
    }

    const archived = await galleryLibrary.recordCompletedJob({
      job: info.job,
      workspaceSnapshot: info.workspaceSnapshot,
      outputImages: outBuffers,
      beforeReferenceImage,
      ...(info.job.beforeReferenceImageUrl
        ? { fallbackBeforeReferenceImageUrl: info.job.beforeReferenceImageUrl }
        : {}),
    });

    callbacks?.onSseBroadcast?.('gallery_updated', {
      entries: archived.allEntries,
      latestEntry: archived.entry,
    });
  };

  const queueScheduler = new QueueScheduler({
    settings,
    comfyClient,
    processManager,
    watchdog,
    resolveSharedDir: resolveEffectiveSharedDir,
    resolveExtraLoraDirs: () => resolveCurrentDistroLayout().extraModelPaths?.lorasDirs ?? [],
    resolveCustomNodesDir: () => {
      if (settings.simulatorMode === 'rx9070xt_twin') {
        return path.join(resolveEffectiveSharedDir(), 'custom_nodes');
      }
      const layout = resolveCurrentDistroLayout();
      const codeDir = layout.comfyCodeDir || settings.comfyInstallDir;
      return codeDir ? path.join(codeDir, 'custom_nodes') : null;
    },
    ...(deps.getCurrentGateMode ? { getCurrentGateMode: deps.getCurrentGateMode } : {}),
    ...(deps.isEnvSwitchInProgress ? { isEnvSwitchInProgress: deps.isEnvSwitchInProgress } : {}),
    ...(deps.cancelConfirmTimeoutMs !== undefined
      ? { cancelConfirmTimeoutMs: deps.cancelConfirmTimeoutMs }
      : {}),
    ...(deps.getSystemIdleMs ? { getSystemIdleMs: deps.getSystemIdleMs } : {}),
    ...(deps.idlePollIntervalMs !== undefined
      ? { idlePollIntervalMs: deps.idlePollIntervalMs }
      : {}),
    ...(deps.now ? { now: deps.now } : {}),
    onJobUpdated: (job) => {
      callbacks?.onSseBroadcast?.('job_progress', {
        job,
        backendState: processManager.state,
        queueDepth: queueScheduler.getQueueDepth(),
        idleQueueDepth: queueScheduler.getIdleQueueDepth(),
      });
    },
    onJobSucceeded: (info) => {
      const task = archiveSucceededJobToGallery(info)
        .catch(() => {})
        .finally(() => {
          pendingGalleryArchiveTasks.delete(task);
        });
      pendingGalleryArchiveTasks.add(task);
      return task;
    },
    onPreviewFrame: (frame) => {
      callbacks?.onSseBroadcast?.('preview_frame', frame);
    },
    onDeadlockTerminated: (event) => {
      callbacks?.onSseBroadcast?.('watchdog_deadlock', event);
    },
    onVramPurged: (event) => {
      callbacks?.onSseBroadcast?.('vram_purged', event);
    },
    onIdleStateChanged: () => {
      callbacks?.onStateSnapshotChange?.();
    },
  });
  queueSchedulerRef = queueScheduler;

  let ownedLoraSimulator: LoraHubSimulator | null = null;
  let loraSimulatorStartPromise: Promise<LoraSourceEndpoints> | null = null;
  const injectedLoraSim = deps.loraSimulator;

  const resolveLoraEndpoints =
    deps.loraEndpoints || deps.loraFetchImpl
      ? undefined
      : async (): Promise<Partial<LoraSourceEndpoints>> => {
          if (injectedLoraSim) {
            await injectedLoraSim.start();
            return injectedLoraSim.getEndpoints();
          }
          if (settings.simulatorMode !== 'rx9070xt_twin') {
            return {};
          }
          if (!loraSimulatorStartPromise) {
            ownedLoraSimulator = new LoraHubSimulator({
              isOverseasBlocked: () => settings.proxyUrl.trim().length === 0,
              overseasTimeoutDelayMs: Math.max(200, (deps.loraProbeTimeoutMs ?? 1_500) + 250),
            });
            loraSimulatorStartPromise = ownedLoraSimulator
              .start()
              .then(() => ownedLoraSimulator!.getEndpoints());
          }
          return await loraSimulatorStartPromise;
        };

  const loraHub =
    deps.loraHub ??
    new LoraHub({
      ...(deps.trendingCacheFilePath ? { trendingCacheFilePath: deps.trendingCacheFilePath } : {}),
      settings,
      resolveSharedDir: resolveEffectiveSharedDir,
      comfyClient,
      isBackendWarm: () =>
        processManager.state === 'ready_idle' || processManager.state === 'executing',
      ...(deps.loraProbeTimeoutMs !== undefined
        ? { probeTimeoutMs: deps.loraProbeTimeoutMs }
        : {}),
      ...(deps.loraSearchTimeoutMs !== undefined
        ? { searchTimeoutMs: deps.loraSearchTimeoutMs }
        : {}),
      ...(deps.loraMaxDownloadBytes !== undefined
        ? { maxDownloadBytes: deps.loraMaxDownloadBytes }
        : {}),
      ...(deps.loraReadTimeoutMs !== undefined
        ? { readTimeoutMs: deps.loraReadTimeoutMs }
        : {}),
      ...(deps.loraEndpoints ? { endpoints: deps.loraEndpoints } : {}),
      ...(resolveLoraEndpoints ? { resolveEndpoints: resolveLoraEndpoints } : {}),
      ...(deps.loraFetchImpl ? { fetchImpl: deps.loraFetchImpl } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
      ...(deps.allowedOutboundOrigins ? { allowedOutboundOrigins: deps.allowedOutboundOrigins } : {}),
      ...(deps.loraFileOps ? { fileOps: deps.loraFileOps } : {}),
      ...(!deps.loraEndpoints && !deps.loraFetchImpl && !deps.dnsLookup && !injectedLoraSim
        ? {
            resolveEnvProxy: (targetUrl?: string) =>
              settings.simulatorMode === 'rx9070xt_twin'
                ? undefined
                : resolveSystemEnvProxyUrl(targetUrl),
          }
        : {}),
      ...(deps.now ? { now: deps.now } : {}),
      onDownloadProgress: (event) => {
        callbacks?.onSseBroadcast?.('lora_download_progress', event);
      },
    });

  let ownedTrainerSimulator: TrainerCloudSimulator | null = null;
  let trainerSimulatorStartPromise: Promise<string> | null = null;
  const injectedTrainerSim = deps.trainerSimulator;

  const resolveTrainerCloudEndpoint =
    deps.trainerCloudWorkerBaseUrl || deps.trainerFetchImpl
      ? undefined
      : async (): Promise<string | null> => {
          if (injectedTrainerSim) {
            const started = await injectedTrainerSim.start();
            return started.baseUrl;
          }
          if (settings.simulatorMode !== 'rx9070xt_twin') {
            return null;
          }
          if (!trainerSimulatorStartPromise) {
            ownedTrainerSimulator = new TrainerCloudSimulator({
              stepDelayMs: 180,
              totalSimTicks: 6,
            });
            trainerSimulatorStartPromise = ownedTrainerSimulator
              .start()
              .then((info) => info.baseUrl);
          }
          return await trainerSimulatorStartPromise;
        };

  const trainerHub =
    deps.trainerHub ??
    new TrainerHub({
      settings,
      resolveSharedDir: resolveEffectiveSharedDir,
      comfyClient,
      isBackendWarm: () =>
        processManager.state === 'ready_idle' || processManager.state === 'executing',
      getHardwareBaseline: () => hardwareBaselineResolver?.() ?? null,
      ...(deps.trainerCloudWorkerBaseUrl
        ? { cloudWorkerBaseUrl: deps.trainerCloudWorkerBaseUrl }
        : {}),
      ...(deps.trainerTrustedCredentialOrigins
        ? { trustedCredentialOrigins: deps.trainerTrustedCredentialOrigins }
        : {}),
      ...(resolveTrainerCloudEndpoint
        ? { resolveCloudWorkerBaseUrl: resolveTrainerCloudEndpoint }
        : {}),
      ...(deps.trainerFetchImpl ? { fetchImpl: deps.trainerFetchImpl } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
      ...(deps.allowedOutboundOrigins ? { allowedOutboundOrigins: deps.allowedOutboundOrigins } : {}),
      ...(deps.trainerFileOps ? { fileOps: deps.trainerFileOps } : {}),
      ...(deps.trainerPollIntervalMs !== undefined
        ? { pollIntervalMs: deps.trainerPollIntervalMs }
        : {}),
      ...(deps.trainerCancelTimeoutMs !== undefined
        ? { cancelTimeoutMs: deps.trainerCancelTimeoutMs }
        : {}),
      ...(deps.trainerMaxArtifactBytes !== undefined
        ? { maxArtifactBytes: deps.trainerMaxArtifactBytes }
        : {}),
      ...(deps.trainerReadTimeoutMs !== undefined
        ? { readTimeoutMs: deps.trainerReadTimeoutMs }
        : {}),
      ...(deps.now ? { now: deps.now } : {}),
      onSessionUpdated: (session) => {
        callbacks?.onSseBroadcast?.('training_status', {
          status: session.status,
          session,
          ticket: session.ticket,
          aiToolkitYaml: session.aiToolkitYaml,
        });
      },
    });

  const presetLibrary = new PresetLibrary({
    resolveSharedDir: resolveEffectiveSharedDir,
    ...(deps.now ? { now: deps.now } : {}),
  });

  let cachedGpuPromise: Promise<DetectedGpuHardwareInfo> | null = null;
  let cachedHostGpuSync: DetectedGpuHardwareInfo | null = null;
  const detectGpuCached = (): Promise<DetectedGpuHardwareInfo> => {
    if (deps.gpuDetector) {
      return deps.gpuDetector().then((gpu) => {
        cachedHostGpuSync = gpu;
        return gpu;
      });
    }
    if (!cachedGpuPromise) {
      const pending = detectLocalGpuHardware()
        .then((gpu) => {
          cachedHostGpuSync = gpu;
          // Never permanently latch `unknown` if a cold-boot CPU spike caused a probe timeout.
          if (gpu.vendor === 'unknown') {
            cachedGpuPromise = null;
          }
          return gpu;
        })
        .catch((err) => {
          cachedGpuPromise = null;
          throw err;
        });
      cachedGpuPromise = pending;
    }
    return cachedGpuPromise;
  };

  const scanDisksFn = (): Promise<readonly DiskVolumeSpaceInfo[]> =>
    deps.diskScanner
      ? deps.diskScanner()
      : scanDiskVolumes(deps.dshHome ? { dshHome: deps.dshHome } : undefined);

  const scanLocalDistros = (
    customRootDir?: string,
  ): Promise<readonly DiscoveredDistroCandidate[]> =>
    deps.distroScanner
      ? deps.distroScanner(customRootDir)
      : scanLocalComfyDistributions({
          configuredInstallDir: settings.comfyInstallDir,
          configuredSharedDir: settings.comfySharedDir,
          ...(customRootDir ? { customRootDir } : {}),
          ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
        });

  let runtimeOverridesCallback:
    | ((patch: RuntimeEnvOverrides) => Promise<AppliedEnvOverrideOutcome | void>)
    | null = null;
  let ownedBootstrapSimulator: BootstrapSimulator | null = null;
  let bootstrapSimulatorStartPromise: Promise<BootstrapSimulator> | null = null;
  // Only auto-bind `BootstrapSimulator` in synthetic test harnesses (`deps.gpuDetector` / `diskScanner` / `distroScanner` / `simulator`);
  // in real DSH production, clicking "全新安装" from initial sandbox mode MUST deploy real ComfyUI rather than stub files!
  const hasSyntheticEnvDeps = Boolean(
    deps.gpuDetector || deps.diskScanner || deps.distroScanner || deps.simulator,
  );

  const resolveBootstrapSimulator =
    deps.bootstrapSimulator || deps.bootstrapSubprocessRunner || !hasSyntheticEnvDeps
      ? undefined
      : async (): Promise<BootstrapSimulator | null> => {
          if (settings.simulatorMode !== 'rx9070xt_twin') {
            return null;
          }
          if (!bootstrapSimulatorStartPromise) {
            ownedBootstrapSimulator = new BootstrapSimulator();
            bootstrapSimulatorStartPromise = ownedBootstrapSimulator
              .start()
              .then(() => ownedBootstrapSimulator!);
          }
          return await bootstrapSimulatorStartPromise;
        };

  let activeTwinProfileId: TwinGpuProfileId = 'mirror_host_gpu';
  let customTwinProfiles: TwinGpuProfileSpec[] = [];
  let twinProfilesPersistCallback:
    | ((state: {
        readonly activeProfileId: TwinGpuProfileId;
        readonly customProfiles: readonly TwinGpuProfileSpec[];
      }) => Promise<void>)
    | null = null;

  let ownedCustomNodeSimulator: CustomNodeSimulator | null = null;
  let customNodeSimulatorStartPromise: Promise<CustomNodeSimulator> | null = null;
  const resolveCustomNodeSimulator =
    deps.customNodeSimulator || deps.customNodeSubprocessRunner
      ? undefined
      : async (): Promise<CustomNodeSimulator | null> => {
          if (settings.simulatorMode !== 'rx9070xt_twin') {
            return null;
          }
          if (!customNodeSimulatorStartPromise) {
            ownedCustomNodeSimulator = new CustomNodeSimulator();
            customNodeSimulatorStartPromise = ownedCustomNodeSimulator
              .start()
              .then(() => ownedCustomNodeSimulator!);
          }
          return await customNodeSimulatorStartPromise;
        };

  const syncTwinSimulatorSnapshot = async (targetSim?: Rx9070XtSimulator): Promise<void> => {
    if (settings.simulatorMode !== 'rx9070xt_twin') return;
    const sim = targetSim ?? processManager.activeSimulator;
    if (!sim) return;
    const activeProfile = findTwinGpuProfileById(activeTwinProfileId, customTwinProfiles);
    const enabledNodes = await customNodeManager.getEnabledNodeIds().catch(() => []);
    if (
      deps.simulator &&
      activeTwinProfileId === 'mirror_host_gpu' &&
      enabledNodes.length === 0
    ) {
      return;
    }
    const hostGpu =
      activeProfile.profileId === 'mirror_host_gpu'
        ? await detectGpuCached().catch(() => undefined)
        : undefined;
    const nextManifest = buildTwinEnvSnapshotManifest({
      profile: activeProfile,
      baseSnapshot: deps.simulator ? sim.getEnvSnapshot() : DEFAULT_RX9070XT_ENV_SNAPSHOT,
      ...(hostGpu ? { hostDetectedGpu: hostGpu } : {}),
      enabledCustomNodeIds: enabledNodes,
    });
    await sim.loadEnvSnapshot(nextManifest);
    sim.injectHipTileCrash(activeProfile.hipTileCrashStrict);
  };

  prepareSimulatorHook = async (sim) => {
    await syncTwinSimulatorSnapshot(sim);
  };

  hardwareBaselineResolver = (): TrainerHardwareBaseline | null => {
    if (settings.simulatorMode !== 'rx9070xt_twin') {
      if (cachedHostGpuSync && cachedHostGpuSync.vramTotalBytes > 0) {
        return {
          gpuName: cachedHostGpuSync.modelName,
          vramTotalBytes: cachedHostGpuSync.vramTotalBytes,
          pagefileTotalBytes:
            cachedHostGpuSync.pagefileTotalBytes ?? WINDOWS_PAGEFILE_BYTES,
        };
      }
      return null;
    }
    const activeProfile = findTwinGpuProfileById(activeTwinProfileId, customTwinProfiles);
    if (deps.simulator && activeTwinProfileId === 'mirror_host_gpu') {
      const snap = deps.simulator.getEnvSnapshot();
      return {
        gpuName: snap.gpuDeviceName,
        vramTotalBytes: snap.vramTotalBytes,
        pagefileTotalBytes: snap.pagefileTotalBytes,
      };
    }
    const effGpu = resolveTwinProfileDetectedGpu(
      activeProfile,
      cachedHostGpuSync ?? undefined,
    );
    return {
      gpuName: effGpu.modelName,
      vramTotalBytes: effGpu.vramTotalBytes,
      pagefileTotalBytes: effGpu.pagefileTotalBytes ?? activeProfile.pagefileTotalBytes,
    };
  };

  const customNodeManager =
    deps.customNodeManager ??
    new CustomNodeManager({
      getTargetEnvironment: () => {
        const isSim = settings.simulatorMode === 'rx9070xt_twin';
        if (isSim) {
          const twinRoot = resolveEffectiveSharedDir();
          return {
            simulatorMode: 'rx9070xt_twin',
            comfyCodeDir: twinRoot,
            customNodesDir: path.join(twinRoot, 'custom_nodes'),
            pythonExecPath: '',
            pythonExists: true,
            detectedTorchVersion: findTwinGpuProfileById(
              activeTwinProfileId,
              customTwinProfiles,
            ).pytorchVersion,
            proxyUrl: settings.proxyUrl,
          };
        }
        const layout = resolveCurrentDistroLayout();
        const codeDir = layout.comfyCodeDir || settings.comfyInstallDir;
        return {
          simulatorMode: 'disabled',
          comfyCodeDir: codeDir,
          pinnedImpactAtStart: processManager.pinnedImpactAtStart,
          customNodesDir: path.join(codeDir, 'custom_nodes'),
          pythonExecPath: layout.pythonExecPath,
          pythonExists: layout.pythonExists,
          detectedTorchVersion: layout.detectedTorchVersion,
          proxyUrl: settings.proxyUrl,
        };
      },
      queryRuntimeObjectInfo: async () => {
        const warm =
          processManager.state === 'ready_idle' || processManager.state === 'executing';
        if (!warm) return null;
        return await comfyClient.getObjectInfo().catch(() => null);
      },
      onInstalledNodesChanged: async () => {
        await syncTwinSimulatorSnapshot();
        callbacks?.onStateSnapshotChange?.();
      },
      onProgress: (snap: CustomNodeJobSnapshot) => {
        callbacks?.onSseBroadcast?.(
          'custom_nodes_progress',
          customNodeManager.sanitizeJobForPublic(snap),
        );
      },
      ...(deps.customNodeSimulator ? { simulator: deps.customNodeSimulator } : {}),
      ...(resolveCustomNodeSimulator ? { resolveSimulator: resolveCustomNodeSimulator } : {}),
      ...(deps.customNodeSubprocessRunner
        ? { subprocessRunner: deps.customNodeSubprocessRunner }
        : {}),
      ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
      ...(deps.executionTrustContext ? { trustContext: deps.executionTrustContext } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
      ...(deps.allowedOutboundOrigins ? { allowedOutboundOrigins: deps.allowedOutboundOrigins } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });

  const resolveEffectiveGpuForCatalog = async (): Promise<DetectedGpuHardwareInfo> => {
    const hostGpu = await detectGpuCached();
    if (settings.simulatorMode !== 'rx9070xt_twin') {
      return hostGpu;
    }
    const profile = findTwinGpuProfileById(activeTwinProfileId, customTwinProfiles);
    return resolveTwinProfileDetectedGpu(profile, hostGpu);
  };

  const bootstrapProvisioner =
    deps.bootstrapProvisioner ??
    new BootstrapProvisioner({
      getProxyUrl: () => settings.proxyUrl,
      detectGpu: resolveEffectiveGpuForCatalog,
      detectHostGpu: detectGpuCached,
      getDefaultTargetRoot: async () => {
        const vols = await scanDisksFn();
        const rec = vols.find((v) => v.recommended) ?? vols[0];
        if (rec) return rec.defaultInstallRoot;
        return deps.runtimeTempDir
          ? path.join(deps.runtimeTempDir, 'dsh-comfy-local')
          : path.join(os.homedir(), '.dsh', 'storages', 'comfy-local');
      },
      getCurrentActiveAssetRoot: resolveEffectiveSharedDir,
      getInstalledModelFiles: async (assetRootDir) => {
        const layout = resolveCurrentDistroLayout();
        const isSameAssetRoot =
          path.resolve(assetRootDir).toLowerCase() ===
          path.resolve(resolveEffectiveSharedDir()).toLowerCase();
        const cat = await scanMergedModelsCatalog(assetRootDir, {
          ...(isSameAssetRoot && settings.simulatorMode !== 'rx9070xt_twin'
            ? {
                comfyCodeDir: layout.comfyCodeDir,
                extraModelPaths: await resolveScanPaths(layout),
              }
            : {}),
        });
        return {
          checkpoints: cat.checkpoints,
          unetModels: cat.unetModels,
          clipModels: cat.clipModels,
          vaeModels: cat.vaeModels,
          upscaleModels: cat.upscaleModels,
          controlnetModels: cat.controlnetModels,
        };
      },
      onActivateProvisionedEnv: async (provisioned) => {
        if (
          provisioned.pythonExecPath &&
          !provisioned.simulated &&
          runtimeOverridesCallback
        ) {
          await runtimeOverridesCallback({
            simulatorMode: 'disabled',
            comfyInstallDir: provisioned.comfyCodeDir,
            comfySharedDir: provisioned.primaryAssetRoot,
            pythonExecPath: provisioned.pythonExecPath,
            hardwareProfile: provisioned.hardwareProfile,
          });
        } else {
          callbacks?.onStateSnapshotChange?.();
        }
      },
      onProgress: (snap: BootstrapJobSnapshot) => {
        callbacks?.onSseBroadcast?.(
          'bootstrap_progress',
          bootstrapProvisioner.sanitizeJobForPublic(snap),
        );
      },
      ...(deps.bootstrapSimulator ? { simulator: deps.bootstrapSimulator } : {}),
      ...(resolveBootstrapSimulator ? { resolveSimulator: resolveBootstrapSimulator } : {}),
      ...(deps.bootstrapSubprocessRunner
        ? { subprocessRunner: deps.bootstrapSubprocessRunner }
        : {}),
      ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
      ...(deps.hostStateDir ? { hostStateDir: deps.hostStateDir } : {}),
      ...(deps.executionTrustContext ? { trustContext: deps.executionTrustContext } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
      ...(deps.allowedOutboundOrigins ? { allowedOutboundOrigins: deps.allowedOutboundOrigins } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });

  const inspectEnvironment = async (): Promise<EnvironmentDiagnosticReport> => {
    if (settings.simulatorMode === 'disabled') {
      await processManager.probeExternalAttach(700).catch(() => false);
    }

    const [hostGpu, diskVolumes, distros, installedCustomNodes] = await Promise.all([
      detectGpuCached(),
      scanDisksFn(),
      scanLocalDistros().catch(() => [] as readonly DiscoveredDistroCandidate[]),
      customNodeManager.listNodes().catch(() => []),
    ]);

    const layout = resolveCurrentDistroLayout();
    const isSim = settings.simulatorMode === 'rx9070xt_twin';
    const activeTwinProfile = findTwinGpuProfileById(activeTwinProfileId, customTwinProfiles);
    const gpu = isSim ? resolveTwinProfileDetectedGpu(activeTwinProfile, hostGpu) : hostGpu;
    if (isSim) {
      await syncTwinSimulatorSnapshot().catch(() => {});
    }
    const effectiveAssetRoot = resolveEffectiveSharedDir();
    const backendWarm =
      processManager.state === 'ready_idle' || processManager.state === 'executing';

    const extraModelPaths = isSim ? null : await resolveScanPaths(layout);
    const catalog = await comfyClient.discoverModels(effectiveAssetRoot, {
      queryObjectInfo: backendWarm,
      ...(!isSim
        ? {
            comfyCodeDir: layout.comfyCodeDir,
            extraModelPaths,
          }
        : {}),
    });

    const bundledPy = resolveDshBundledPython312(deps.dshHome);
    const effectiveHw = isSim ? gpu.recommendedProfile : settings.hardwareProfile;
    const ownershipMode = processManager.ownershipMode;
    const distroKind = isSim ? 'simulator_twin' : layout.distroKind;
    const distroLabelZh = getDistroKindLabelZh(distroKind);
    const gpuLabel = isSim
      ? `${formatShortGpuBadgeLabel(gpu)} · ${SANDBOX_DISPLAY_NAME_ZH}`
      : gpu.vendor !== 'unknown'
        ? formatShortGpuBadgeLabel(gpu)
        : effectiveHw === 'cuda_nvidia'
          ? 'NVIDIA CUDA'
          : 'AMD ROCm';

    const krea2Ready =
      isSim ||
      (catalog.unetModels.length > 0 &&
        catalog.clipModels.length > 0 &&
        catalog.vaeModels.length > 0);
    const illustriousReady = isSim || catalog.checkpoints.length > 0;

    const warningsZh: string[] = [];
    const tipsZh: string[] = [];

    if (!isSim && ownershipMode !== 'external_attached') {
      if (!layout.mainPyExists) {
        warningsZh.push(
          `当前配置的 ComfyUI 目录未找到 main.py（${settings.comfyInstallDir}），可在「接入已有整合包」或「一键自动部署」中修复。`,
        );
      } else if (!layout.pythonExists) {
        warningsZh.push(
          `未找到匹配的 Python 解释器（${layout.pythonExecPath}），请检查整合包完整性或使用一键自动部署。`,
        );
      }
    }

    if (ownershipMode === 'external_attached') {
      tipsZh.push(
        `已和平附着外部运行实例（${processManager.activeBaseUrl}）：空闲仅发送 POST /free 释放显存，退出 DSH 绝不关闭你的启动器。`,
      );
    } else if (isSim && distros.length > 0) {
      tipsZh.push(
        `检测到本机已有 ${distros.length} 个 ComfyUI 环境（含 ${distros[0]!.labelZh}），支持 0 流量一键无损接入。`,
      );
    } else if (isSim && gpu.canBootstrapLocal) {
      tipsZh.push(
        `检测到 ${gpu.modelName}，支持复用 DSH 内置 Python 3.12 一键部署本地真机环境并按需下载精选底座。`,
      );
    }

    if (extraModelPaths && extraModelPaths.allRoots.length > 0) {
      tipsZh.push(
        `已合并读取 extra_model_paths.yaml 中的 ${extraModelPaths.allRoots.length} 个外部共享模型目录。`,
      );
    }

    return {
      checkedAt: new Date(deps.now ? deps.now() : Date.now()).toISOString(),
      simulatorMode: settings.simulatorMode,
      configuredHardwareProfile: settings.configuredHardwareProfile,
      effectiveHardwareProfile: effectiveHw,
      ownershipMode,
      backendState: processManager.state,
      distroKind,
      distroLabelZh,
      gpuLabel,
      detectedGpu: gpu,
      hostPhysicalGpu: hostGpu,
      diskVolumes,
      dshBundledPythonPath: bundledPy,
      dshBundledPythonReady: Boolean(bundledPy),
      comfyBaseUrl: redactHostUrlForPublic(settings.comfyBaseUrl),
      externalEndpointReachable: ownershipMode === 'external_attached',
      comfyCodeDir: layout.comfyCodeDir,
      mainPyExists: layout.mainPyExists,
      pythonExecPath: layout.pythonExecPath,
      pythonExists: layout.pythonExists,
      primaryAssetRoot: effectiveAssetRoot,
      inPlaceAssetMode: !isSim && layout.inPlaceAssetMode,
      extraModelPathsFile: extraModelPaths?.configPath ?? null,
      mergedExtraRoots: extraModelPaths?.allRoots ?? [],
      detectedTorchBackend: layout.detectedTorchBackend,
      detectedTorchVersion: layout.detectedTorchVersion,
      modelCounts: {
        checkpoints: catalog.checkpoints.length,
        unet: catalog.unetModels.length,
        clip: catalog.clipModels.length,
        vae: catalog.vaeModels.length,
        loras: catalog.loras.length,
        upscaleModels: catalog.upscaleModels.length,
        controlnet: catalog.controlnetModels.length,
      },
      installedModelFiles: {
        checkpoints: catalog.checkpoints,
        unetModels: catalog.unetModels,
        clipModels: catalog.clipModels,
        vaeModels: catalog.vaeModels,
        loras: catalog.loras,
        upscaleModels: catalog.upscaleModels,
        controlnetModels: catalog.controlnetModels,
      },
      krea2Ready,
      illustriousReady,
      discoveredDistrosCount: distros.length,
      activeTwinProfileId: activeTwinProfile.profileId,
      activeTwinProfileLabelZh: activeTwinProfile.labelZh,
      installedCustomNodes,
      warningsZh,
      tipsZh,
    };
  };

  const applyEnvironmentOverridesWithCatalog = async (
    patch: RuntimeEnvOverrides,
  ): Promise<AppliedEnvOverrideOutcome> => {
    if (runtimeOverridesCallback) {
      const outcome = await runtimeOverridesCallback(patch);
      if (outcome && outcome.report) {
        return outcome;
      }
    }
    const report = await inspectEnvironment();
    const { packs } = await bootstrapProvisioner.getHydratedCatalog({
      targetAssetRoot: report.primaryAssetRoot,
    });
    return { report, curatedPacks: packs };
  };

  const applyEnvironmentOverrides = async (
    patch: RuntimeEnvOverrides,
  ): Promise<EnvironmentDiagnosticReport> => {
    const outcome = await applyEnvironmentOverridesWithCatalog(patch);
    return outcome.report;
  };

  const getTwinProfilesLive = () => {
    const current = findTwinGpuProfileById(activeTwinProfileId, customTwinProfiles);
    return {
      activeProfileId: current.profileId,
      profiles: mergeTwinGpuProfiles(customTwinProfiles),
    };
  };

  const selectTwinProfile = async (
    profileId: TwinGpuProfileId,
  ): Promise<EnvironmentDiagnosticReport> => {
    const matched = mergeTwinGpuProfiles(customTwinProfiles).find(
      (p) => p.profileId === profileId,
    );
    if (!matched) {
      throw Object.assign(new Error(`未知的仿真显卡画像 ID：${profileId}`), { status: 400 });
    }
    activeTwinProfileId = matched.profileId;
    await syncTwinSimulatorSnapshot();
    await twinProfilesPersistCallback?.({
      activeProfileId: activeTwinProfileId,
      customProfiles: customTwinProfiles,
    });
    const report = await inspectEnvironment();
    callbacks?.onSseBroadcast?.('env_updated', { report });
    callbacks?.onStateSnapshotChange?.();
    return report;
  };

  const saveCustomTwinProfile = async (input: CustomTwinGpuProfileInput) => {
    const created = buildCustomTwinGpuProfile(input);
    customTwinProfiles = [
      ...customTwinProfiles.filter((p) => p.profileId !== created.profileId),
      created,
    ];
    activeTwinProfileId = created.profileId;
    await syncTwinSimulatorSnapshot();
    await twinProfilesPersistCallback?.({
      activeProfileId: activeTwinProfileId,
      customProfiles: customTwinProfiles,
    });
    const report = await inspectEnvironment();
    callbacks?.onSseBroadcast?.('env_updated', { report });
    callbacks?.onStateSnapshotChange?.();
    return {
      created,
      profiles: mergeTwinGpuProfiles(customTwinProfiles),
      report,
    };
  };

  const deleteCustomTwinProfile = async (profileId: TwinGpuProfileId) => {
    const target = customTwinProfiles.find((p) => p.profileId === profileId);
    if (!target) {
      throw Object.assign(new Error('仅可删除用户自定义的仿真显卡画像（内置预设不可删除）。'), {
        status: 400,
      });
    }
    customTwinProfiles = customTwinProfiles.filter((p) => p.profileId !== profileId);
    if (activeTwinProfileId === profileId) {
      activeTwinProfileId = 'mirror_host_gpu';
    }
    await syncTwinSimulatorSnapshot();
    await twinProfilesPersistCallback?.({
      activeProfileId: activeTwinProfileId,
      customProfiles: customTwinProfiles,
    });
    const report = await inspectEnvironment();
    callbacks?.onSseBroadcast?.('env_updated', { report });
    callbacks?.onStateSnapshotChange?.();
    return {
      profiles: mergeTwinGpuProfiles(customTwinProfiles),
      activeProfileId: activeTwinProfileId,
      report,
    };
  };

  // Expose internal registration hook so `apply()` can bind persistent `env-overrides.json` & `twin-profiles-state.json`
  (
    bootstrapProvisioner as unknown as {
      __bindRuntimeOverrides?: (
        cb: (patch: RuntimeEnvOverrides) => Promise<AppliedEnvOverrideOutcome | void>,
      ) => void;
    }
  ).__bindRuntimeOverrides = (cb) => {
    runtimeOverridesCallback = cb;
  };

  const reverifyLegacyTrustCredentials = async (options?: {
    readonly releaseArchivePath?: string;
    readonly fetchOfficialRelease?: boolean;
    readonly expectedReleaseSha256?: string;
  }): Promise<LegacyTrustMigrationReport> => {
    const stateDir = deps.executionTrustContext?.hostStateDir ?? deps.hostStateDir;
    if (!stateDir?.trim()) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '宿主未配置可信凭据存储目录，无法执行旧版凭据升级核验。',
      );
    }
    const extraArchivePaths: string[] = [];
    const extraArchiveBuffers: Buffer[] = [];
    if (options?.releaseArchivePath?.trim()) {
      const validZip = await validateLocalFilesystemPath(options.releaseArchivePath.trim(), {
        labelZh: 'ComfyUI 发行归档文件',
        requireExists: true,
        expectKind: 'file',
      });
      extraArchivePaths.push(validZip.realPath);
    }
    if (options?.fetchOfficialRelease === true) {
      const verifiedZip = await bootstrapProvisioner.fetchVerifiedOfficialReleaseArchive({
        ...(options.expectedReleaseSha256?.trim()
          ? { expectedSha256: options.expectedReleaseSha256.trim() }
          : {}),
      });
      extraArchiveBuffers.push(verifiedZip);
    }
    return await migrateLegacyTrustRecords(stateDir, {
      ...(deps.executionTrustContext ? { trustContext: deps.executionTrustContext } : {}),
      ...(extraArchivePaths.length > 0 ? { verifiedReleaseArchivePaths: extraArchivePaths } : {}),
      ...(extraArchiveBuffers.length > 0 ? { verifiedReleaseArchives: extraArchiveBuffers } : {}),
    });
  };

  const instance: HostRuntimeInstance & {
    __hydrateTwinState?: (state: {
      readonly activeProfileId?: TwinGpuProfileId;
      readonly customProfiles?: readonly TwinGpuProfileSpec[];
      readonly onPersist?: (next: {
        readonly activeProfileId: TwinGpuProfileId;
        readonly customProfiles: readonly TwinGpuProfileSpec[];
      }) => Promise<void>;
    }) => void;
  } = {
    settings,
    comfyClient,
    processManager,
    watchdog,
    queueScheduler,
    loraHub,
    trainerHub,
    presetLibrary,
    galleryLibrary,
    bootstrapProvisioner,
    customNodeManager,
    waitForGalleryArchiveIdle,
    getTwinProfiles: getTwinProfilesLive,
    selectTwinProfile,
    saveCustomTwinProfile,
    deleteCustomTwinProfile,
    inspectEnvironment,
    scanLocalDistros,
    applyEnvironmentOverrides,
    applyEnvironmentOverridesWithCatalog,
    reverifyLegacyTrustCredentials,
    __hydrateTwinState(state) {
      if (Array.isArray(state.customProfiles)) {
        customTwinProfiles = state.customProfiles
          .filter((item) => Boolean(item && item.profileId && item.modelName))
          .map((item) => normalizeTwinGpuProfile({ ...item, builtin: false }));
      }
      if (state.activeProfileId) {
        activeTwinProfileId = findTwinGpuProfileById(
          state.activeProfileId,
          customTwinProfiles,
        ).profileId;
      }
      if (state.onPersist) {
        twinProfilesPersistCallback = state.onPersist;
      }
      if (processManager.activeSimulator) {
        void syncTwinSimulatorSnapshot().catch(() => {});
      }
    },
    async dispose(): Promise<void> {
      let workspacePersistError: unknown = null;
      try {
        await deps.flushWorkspacePersistence?.({ throwOnError: true });
      } catch (err) {
        workspacePersistError = err;
      }
      await waitForGalleryArchiveIdle().catch(() => {});
      await bootstrapProvisioner.cancelActiveBootstrap().catch(() => null);
      await customNodeManager.waitForIdle().catch(() => null);
      trainerHub.dispose();
      watchdog.dispose();
      await queueScheduler.dispose();
      await processManager.stop();
      if (ownedLoraSimulator) {
        await ownedLoraSimulator.stop();
        ownedLoraSimulator = null;
      }
      if (ownedTrainerSimulator) {
        await ownedTrainerSimulator.stop();
        ownedTrainerSimulator = null;
      }
      if (ownedBootstrapSimulator) {
        await ownedBootstrapSimulator.stop();
        ownedBootstrapSimulator = null;
      }
      if (ownedCustomNodeSimulator) {
        await ownedCustomNodeSimulator.stop();
        ownedCustomNodeSimulator = null;
      }
      if (workspacePersistError !== null) {
        throw workspacePersistError;
      }
    },
  };
  return instance;
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'DELETE']);
const ALLOWED_MEDIA_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const ALLOWED_MEDIA_TYPES = new Set(['output', 'temp', 'input', 'gallery']);
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const SSE_REPLAY_BUFFER_LIMIT = 64;
const MAX_SSE_CLIENTS = 32;
const REPLAYABLE_ALERT_EVENTS = new Set<SseEventType>(['watchdog_deadlock', 'vram_purged']);

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

function resolveDynamicHostOrigin(ctx: Context, req: IncomingMessage): string | undefined {
  try {
    const webApp = typeof ctx.get === 'function' ? ctx.get('webApp') : undefined;
    const advertised = webApp?.getAdvertisedUrl?.();
    if (typeof advertised === 'string' && advertised.trim()) {
      return new URL(advertised).origin;
    }
  } catch {
    // fallback to webServer.getOrigin
  }
  try {
    const origin = ctx.webServer.getOrigin?.();
    if (typeof origin === 'string' && origin.trim()) {
      return new URL(origin).origin;
    }
  } catch {
    // fallback to request host header
  }
  const hostHeader = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
  if (typeof hostHeader === 'string' && hostHeader.trim()) {
    const proto = ctx.webServer.protocol === 'https:' ? 'https:' : 'http:';
    try {
      return new URL(`${proto}//${hostHeader.trim()}`).origin;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function buildStagePopoutInfo(ctx: Context, req: IncomingMessage): StagePopoutInfoPayload {
  const origin = resolveDynamicHostOrigin(ctx, req);
  const hostAuthority = origin ? new URL(origin).host : undefined;
  const browserAccessEnabled =
    typeof ctx.webServer.permits === 'function'
      ? ctx.webServer.permits({
          headers: hostAuthority ? { host: hostAuthority } : {},
          url: `${API_PREFIX}/stage`,
        })
      : true;

  if (!origin) {
    return {
      ok: true,
      mode: 'same_origin',
      browserAccessEnabled,
      relativeStagePath: 'comfy-scratch/stage',
      hintZh: '同源 Web 模式可直接打开独立预览小窗。',
    };
  }

  const rawStageUrl = `${origin}${API_PREFIX}/stage`;
  if (!browserAccessEnabled) {
    return {
      ok: true,
      mode: 'native_float_only',
      browserAccessEnabled: false,
      relativeStagePath: 'comfy-scratch/stage',
      hintZh:
        '桌面端当前关闭了「允许浏览器访问」，已为你优先启用零端口原生浮窗；如需跨屏 OS 独立窗，可在 DSH 设置开启官方「浏览器访问」。',
    };
  }

  if (typeof ctx.connection.authenticatedUrl === 'function') {
    const stageUrl = ctx.connection.authenticatedUrl(rawStageUrl);
    const authEntryUrl = ctx.connection.authenticatedUrl(`${origin}/`);
    return {
      ok: true,
      mode: 'browser_auth',
      browserAccessEnabled: true,
      relativeStagePath: 'comfy-scratch/stage',
      stageUrl,
      authEntryUrl,
      hintZh: '已复用宿主官方 BrowserAuth 通道（零额外端口）打开独立预览窗。',
    };
  }

  return {
    ok: true,
    mode: 'same_origin',
    browserAccessEnabled: true,
    relativeStagePath: 'comfy-scratch/stage',
    stageUrl: rawStageUrl,
    hintZh: '已就绪同源独立预览窗。',
  };
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Request body too large'), { status: 413 });
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('Expected JSON object body'), { status: 400 });
  }
  return parsed as Record<string, unknown>;
}

function parseUrl(req: IncomingMessage): URL {
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1');
  } catch {
    return new URL('http://127.0.0.1/');
  }
}

function isScratchWorkspaceCandidate(raw: unknown): raw is ScratchWorkspaceAst {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (
    obj.schemaVersion !== 1 ||
    typeof obj.workspaceId !== 'string' ||
    typeof obj.rootHatId !== 'string' ||
    !obj.blocks ||
    typeof obj.blocks !== 'object' ||
    Array.isArray(obj.blocks)
  ) {
    return false;
  }
  // Wave 2A P2-1: reject hand-edited payloads with an illegal gate or a dangling root hat
  const rootHat = (obj.blocks as Record<string, unknown>)[obj.rootHatId];
  return (
    (obj.gateMode === 'review_first' || obj.gateMode === 'auto_run') &&
    Boolean(rootHat && typeof rootHat === 'object' && !Array.isArray(rootHat))
  );
}

function parseSweepAxisFromBody(raw: unknown, label: string): SweepAxisSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SweepPlanError('E_SWEEP_INVALID_AXIS', `${label} 必须是合法对象。`);
  }
  const rec = raw as Record<string, unknown>;
  if (!isValidSweepAxisKind(rec.kind)) {
    throw new SweepPlanError('E_SWEEP_INVALID_AXIS', `${label}.kind 非法：${String(rec.kind)}`);
  }
  const values = Array.isArray(rec.values)
    ? rec.values.filter((v): v is number | string => typeof v === 'number' || typeof v === 'string')
    : [];
  return {
    kind: rec.kind,
    values,
    ...(typeof rec.labelZh === 'string' && rec.labelZh.trim() ? { labelZh: rec.labelZh.trim() } : {}),
    ...(typeof rec.targetBlockId === 'string' && rec.targetBlockId.trim()
      ? { targetBlockId: rec.targetBlockId.trim() }
      : {}),
    ...(rec.promptVariantMode === 'append_suffix' || rec.promptVariantMode === 'replace_segment'
      ? { promptVariantMode: rec.promptVariantMode }
      : {}),
    ...(typeof rec.promptReplaceTarget === 'string' && rec.promptReplaceTarget.trim()
      ? { promptReplaceTarget: rec.promptReplaceTarget.trim() }
      : {}),
  };
}

function parseBatchSweepRequestBody(body: Record<string, unknown>): BatchSweepPlanRequest {
  const mode = body.mode === 'seed_draw' || body.mode === 'xy_grid' ? body.mode : null;
  if (!mode) {
    throw new SweepPlanError(
      'E_SWEEP_INVALID_MODE',
      `缺少或非法批次 mode（${String(body.mode)}），仅支持 seed_draw 或 xy_grid。`,
    );
  }
  const targetQueue: 'normal' | 'idle' = body.targetQueue === 'idle' ? 'idle' : 'normal';
  const generatePoster = body.generatePoster !== false;
  const titleZh =
    typeof body.titleZh === 'string' && body.titleZh.trim() ? body.titleZh.trim() : undefined;
  const baseSeed =
    typeof body.baseSeed === 'number' && Number.isFinite(body.baseSeed)
      ? Math.trunc(body.baseSeed)
      : undefined;
  const workspace = isScratchWorkspaceCandidate(body.workspace) ? body.workspace : undefined;

  if (mode === 'seed_draw') {
    const rawCount =
      typeof body.seedDrawCount === 'number' && Number.isFinite(body.seedDrawCount)
        ? Math.trunc(body.seedDrawCount)
        : 4;
    return {
      mode: 'seed_draw',
      seedDrawCount: rawCount as SeedDrawCount,
      targetQueue,
      generatePoster,
      ...(baseSeed !== undefined ? { baseSeed } : {}),
      ...(titleZh ? { titleZh } : {}),
      ...(workspace ? { workspace } : {}),
    };
  }

  const xAxis = parseSweepAxisFromBody(body.xAxis, 'xAxis');
  const yAxis =
    body.yAxis !== undefined && body.yAxis !== null
      ? parseSweepAxisFromBody(body.yAxis, 'yAxis')
      : undefined;

  return {
    mode: 'xy_grid',
    xAxis,
    ...(yAxis ? { yAxis } : {}),
    targetQueue,
    generatePoster,
    ...(baseSeed !== undefined ? { baseSeed } : {}),
    ...(titleZh ? { titleZh } : {}),
    ...(workspace ? { workspace } : {}),
  };
}

function hydrateWorkspaceForInstalledKreaWeights(
  ast: ScratchWorkspaceAst,
  sharedDir: string,
  simulatorMode: SimulatorMode,
): ScratchWorkspaceAst {
  if (simulatorMode !== 'disabled' || !sharedDir) return ast;
  const hasFp8 =
    existsSync(path.join(sharedDir, 'models', 'unet', 'krea2_turbo_fp8_scaled.safetensors')) ||
    existsSync(
      path.join(sharedDir, 'models', 'diffusion_models', 'krea2_turbo_fp8_scaled.safetensors'),
    );
  if (hasFp8) return ast;
  const hasNvfp4 =
    existsSync(path.join(sharedDir, 'models', 'unet', 'krea2_turbo_nvfp4.safetensors')) ||
    existsSync(path.join(sharedDir, 'models', 'diffusion_models', 'krea2_turbo_nvfp4.safetensors'));
  if (!hasNvfp4) return ast;

  let mutated = false;
  const nextBlocks: Record<string, (typeof ast.blocks)[string]> = { ...ast.blocks };
  for (const [id, block] of Object.entries(ast.blocks)) {
    if (
      block.kind === 'model_krea2_loader' &&
      (block.params.unetName === 'krea2_turbo_fp8_scaled.safetensors' || !block.params.unetName)
    ) {
      nextBlocks[id] = {
        ...block,
        params: {
          ...block.params,
          unetName: 'krea2_turbo_nvfp4.safetensors',
          weightDtype: 'default',
          clipType: 'krea2',
        },
      };
      mutated = true;
    }
  }
  return mutated ? { ...ast, blocks: nextBlocks } : ast;
}

function formatDetectedNvidiaGpuLabel(rawLine: string): string | null {
  const firstLine = rawLine
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (!firstLine) return null;
  const parts = firstLine.split(',').map((s) => s.trim());
  const rawName = parts[0] ?? '';
  if (!rawName) return null;
  const shortName = rawName
    .replace(/^NVIDIA\s+GeForce\s+/i, '')
    .replace(/^NVIDIA\s+/i, '')
    .replace(/\s+GPU$/i, '')
    .trim();
  const memMib = Number.parseFloat(parts[1] ?? '');
  if (Number.isFinite(memMib) && memMib > 0) {
    const gb = Math.max(1, Math.round(memMib / 1024));
    return `${shortName} (${gb}G CUDA)`;
  }
  return `${shortName} (CUDA)`;
}

/**
 * Host-agnostic Comfy Scratch Studio runtime & HTTP/SSE/Tools mountpoint (T021-A).
 * Zero dependency on `@deepseek-ai/cordis` or `@deepseek-ai/schemastery`: works identically
 * across DSH, Antigravity MCP App, generic MCP hosts, and standalone desktop hosts.
 */
export function mountComfyScratchHost(
  adapter: ComfyHostAdapter,
  runtimeDeps?: HostRuntimeDeps,
): MountedComfyScratchHost {
  const stateStorageDir = adapter.storage.stateDir;
  const autoPersistentSharedDir = adapter.storage.fallbackSharedDir.trim()
    ? adapter.storage.fallbackSharedDir.trim()
    : undefined;
  const persistState = adapter.storage.persistState !== false;
  const overridesFilePath = path.join(stateStorageDir, 'env-overrides.json');

  let envOverrides: RuntimeEnvOverrides = {};
  if (existsSync(overridesFilePath)) {
    try {
      const parsed = JSON.parse(readFileSync(overridesFilePath, 'utf8')) as Partial<RuntimeEnvOverrides>;
      if (parsed && typeof parsed === 'object') {
        const sanitized: RuntimeEnvOverrides = {};
        if (parsed.simulatorMode === 'disabled' || parsed.simulatorMode === 'rx9070xt_twin') {
          sanitized.simulatorMode = parsed.simulatorMode;
        }
        if (
          parsed.hardwareProfile === 'auto' ||
          parsed.hardwareProfile === 'cuda_nvidia' ||
          parsed.hardwareProfile === 'rocm_rx9070xt'
        ) {
          sanitized.hardwareProfile = parsed.hardwareProfile;
        }
        if (typeof parsed.comfyInstallDir === 'string' && parsed.comfyInstallDir.trim()) {
          try {
            sanitized.comfyInstallDir = validateLocalFilesystemPathSync(parsed.comfyInstallDir, {
              labelZh: 'ComfyUI 安装目录',
              requireExists: false,
            }).realPath;
          } catch {
            // ignore corrupted persisted path
          }
        }
        if (typeof parsed.comfySharedDir === 'string' && parsed.comfySharedDir.trim()) {
          try {
            sanitized.comfySharedDir = validateLocalFilesystemPathSync(parsed.comfySharedDir, {
              labelZh: '共享模型目录',
              requireExists: false,
            }).realPath;
          } catch {
            // ignore corrupted persisted path
          }
        }
        if (typeof parsed.pythonExecPath === 'string' && parsed.pythonExecPath.trim()) {
          try {
            const validatedPy = validateLocalFilesystemPathSync(parsed.pythonExecPath, {
              labelZh: 'Python 解释器',
              requireExists: false,
              allowLeafSymlinkOnPosix: true,
            });
            sanitized.pythonExecPath =
              process.platform === 'win32' ? validatedPy.realPath : validatedPy.resolvedPath;
          } catch {
            // ignore corrupted persisted python path
          }
        }
        let persistedApprovedRemote: string | undefined;
        if (typeof parsed.approvedRemoteComfyOrigin === 'string' && parsed.approvedRemoteComfyOrigin.trim()) {
          try {
            persistedApprovedRemote = validateComfyBaseUrl(parsed.approvedRemoteComfyOrigin, {
              allowRemote: true,
            }).origin;
            sanitized.approvedRemoteComfyOrigin = persistedApprovedRemote;
          } catch {
            // ignore malformed remote origin
          }
        }
        if (typeof parsed.comfyBaseUrl === 'string' && parsed.comfyBaseUrl.trim()) {
          try {
            sanitized.comfyBaseUrl = validateComfyBaseUrl(parsed.comfyBaseUrl, {
              ...(persistedApprovedRemote
                ? { trustedRemoteOrigins: new Set([persistedApprovedRemote]) }
                : {}),
            }).normalizedUrl;
          } catch {
            // ignore corrupted or unapproved remote URL
          }
        }
        envOverrides = sanitized;
      }
    } catch {
      envOverrides = {};
    }
  }

  let detectedGpuSnapshot: DetectedGpuHardwareInfo | null = null;
  let detectedCudaGpuLabel: string | null = null;
  let cachedHasLocalDistro = false;

  const settings = createHostSettingsReader(undefined, {
    getOverrides: () => envOverrides,
    getDetectedGpu: () => detectedGpuSnapshot,
    readStorageSettings: () => adapter.storage.readSettings(),
    ...(runtimeDeps?.dshHome ? { dshHome: runtimeDeps.dshHome } : {}),
    ...(runtimeDeps?.trustedStaticComfyBaseUrl
      ? { trustedStaticComfyBaseUrl: runtimeDeps.trustedStaticComfyBaseUrl }
      : {}),
  });

  // T017: When installed without `E:\Comfy-Desktop`, eagerly initialize fallback persistent shared dir
  // so Gallery & Templates work out-of-the-box across DSH, AGY, and Standalone hosts.
  if (autoPersistentSharedDir && settings.simulatorMode === 'rx9070xt_twin') {
    const rawConfigured = settings.comfySharedDir.trim().replace(/\//g, '\\').toLowerCase();
    if (rawConfigured === 'e:\\comfy-desktop\\comfyui-shared' && !existsSync(settings.comfySharedDir)) {
      try {
        mkdirSync(autoPersistentSharedDir, { recursive: true });
      } catch {
        // best-effort; individual stores handle read/write errors gracefully
      }
    }
  }

  const workspaceFile = path.join(stateStorageDir, 'last-workspace.json');
  let restoredWorkspace: ScratchWorkspaceAst | undefined;
  try {
    if (persistState && statSync(workspaceFile).size <= 2 * 1024 * 1024) {
      const parsed: unknown = JSON.parse(readFileSync(workspaceFile, 'utf8'));
      if (isScratchWorkspaceCandidate(parsed)) restoredWorkspace = parsed;
    }
  } catch { /* missing or malformed previous session */ }
  let activeWorkspace: ScratchWorkspaceAst = hydrateWorkspaceForInstalledKreaWeights(
    restoredWorkspace ?? buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: settings.defaultGateMode,
      tier: settings.defaultTier,
    }),
    settings.comfySharedDir,
    settings.simulatorMode,
  );
  let workspaceRevision = 1;
  let authoritativeGateMode: ExecutionGateMode = activeWorkspace.gateMode;
  let gateModeEpoch = 0;

  const setGateModeOnAst = (
    ws: ScratchWorkspaceAst,
    mode: ExecutionGateMode,
  ): ScratchWorkspaceAst => {
    const rootBlock = ws.blocks[ws.rootHatId];
    const nextBlocks = rootBlock
      ? {
          ...ws.blocks,
          [ws.rootHatId]: {
            ...rootBlock,
            params: { ...rootBlock.params, gateMode: mode },
          },
        }
      : ws.blocks;
    return {
      ...ws,
      gateMode: mode,
      blocks: nextBlocks,
      updatedAt: new Date(runtimeDeps?.now ? runtimeDeps.now() : Date.now()).toISOString(),
    };
  };

  let pendingWorkspace: ScratchWorkspaceAst | undefined;
  let pendingWorkspaceSeq = 0;
  let lastWorkspacePersistError: Error | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let persistChain = Promise.resolve();
  const wsWriteFile = runtimeDeps?.workspacePersistOps?.writeFile ?? writeFile;
  const wsRename = runtimeDeps?.workspacePersistOps?.rename ?? rename;
  const wsRm = runtimeDeps?.workspacePersistOps?.rm ?? rm;
  const wsMkdir = runtimeDeps?.workspacePersistOps?.mkdir ?? mkdir;

  const isRetryableFsLockError = (err: unknown): boolean => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
  };

  async function writeWorkspaceAtomicallyWithRetry(ws: ScratchWorkspaceAst): Promise<void> {
    const payload = JSON.stringify(ws);
    const maxAttempts = 3;
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const temp = workspaceFile + '.tmp-' + process.pid + '-' + randomUUID();
      try {
        await wsMkdir(stateStorageDir, { recursive: true });
        await wsWriteFile(temp, payload, 'utf8');
        await wsRename(temp, workspaceFile);
        return;
      } catch (err) {
        lastErr = err;
        await wsRm(temp, { force: true }).catch(() => {});
        if (attempt < maxAttempts && isRetryableFsLockError(err)) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 25));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async function flushWorkspacePersistence(
    options?: { readonly throwOnError?: boolean },
  ): Promise<void> {
    clearTimeout(persistTimer);
    persistTimer = undefined;
    const runFlush = persistChain.then(async () => {
      while (pendingWorkspace) {
        const ws = pendingWorkspace;
        const seq = pendingWorkspaceSeq;
        try {
          await writeWorkspaceAtomicallyWithRetry(ws);
          lastWorkspacePersistError = null;
          if (pendingWorkspaceSeq === seq) {
            pendingWorkspace = undefined;
          }
        } catch (err) {
          // W3-18: Keep the unsaved latest workspace in `pendingWorkspace` and record the error!
          lastWorkspacePersistError = err instanceof Error ? err : new Error(String(err));
          return;
        }
      }
    });
    persistChain = runFlush;
    await runFlush;
    if (options?.throwOnError === true && lastWorkspacePersistError) {
      throw lastWorkspacePersistError;
    }
  }
  function schedulePersistWorkspace(ws: ScratchWorkspaceAst): number {
    const alignedWs =
      ws.gateMode === authoritativeGateMode ? ws : setGateModeOnAst(ws, authoritativeGateMode);
    activeWorkspace = alignedWs;
    workspaceRevision += 1;
    if (!persistState) return workspaceRevision;
    pendingWorkspace = alignedWs;
    pendingWorkspaceSeq += 1;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => void flushWorkspacePersistence(), 150);
    return workspaceRevision;
  }

  function refreshActiveWorkspaceAtCurrentRevision(ws: ScratchWorkspaceAst): ScratchWorkspaceAst {
    const alignedWs =
      ws.gateMode === authoritativeGateMode ? ws : setGateModeOnAst(ws, authoritativeGateMode);
    activeWorkspace = alignedWs;
    if (persistState) {
      pendingWorkspace = alignedWs;
      pendingWorkspaceSeq += 1;
      clearTimeout(persistTimer);
      persistTimer = setTimeout(() => void flushWorkspacePersistence(), 150);
    }
    return alignedWs;
  }

  let eventSeq = 0;
  const sseClients = new Set<ServerResponse>();
  const recentAlertFrames: Array<{ readonly seq: number; readonly frame: string }> = [];

  const formatSseFrame = <T,>(type: SseEventType, payload: T): { seq: number; frame: string } => {
    eventSeq += 1;
    const envelope: SseEventEnvelope<T> = {
      seq: eventSeq,
      type,
      timestamp: new Date().toISOString(),
      payload,
    };
    const frame = `id: ${eventSeq}\nevent: ${type}\ndata: ${JSON.stringify(envelope)}\n\n`;
    if (REPLAYABLE_ALERT_EVENTS.has(type)) {
      recentAlertFrames.push({ seq: eventSeq, frame });
      if (recentAlertFrames.length > SSE_REPLAY_BUFFER_LIMIT) {
        recentAlertFrames.shift();
      }
    }
    return { seq: eventSeq, frame };
  };

  const broadcastSse = <T,>(type: SseEventType, payload: T): void => {
    if (sseClients.size === 0 && !REPLAYABLE_ALERT_EVENTS.has(type)) return;
    const { frame } = formatSseFrame(type, payload);
    for (const clientRes of sseClients) {
      if (!clientRes.writableEnded) {
        clientRes.write(frame);
      }
    }
  };

  const effectiveHostDshHome = runtimeDeps?.dshHome;
  const effectiveExecutionTrustContext: ExecutionTrustContext = {
    ...(effectiveHostDshHome ? { dshHome: effectiveHostDshHome } : {}),
    hostStateDir: stateStorageDir,
    ...runtimeDeps?.executionTrustContext,
  };

  let buildSnapshotPayloadRef = null as (() => Record<string, unknown>) | null;
  let envSwitchInProgress = false;

  const runtime = createHostRuntime(
    settings,
    {
      ...runtimeDeps,
      ...(effectiveHostDshHome ? { dshHome: effectiveHostDshHome } : {}),
      hostStateDir: stateStorageDir,
      executionTrustContext: effectiveExecutionTrustContext,
      flushWorkspacePersistence,
      ...(persistState ? { trendingCacheFilePath: path.join(stateStorageDir, 'lora-trending-cache.json') } : {}),
      ...(autoPersistentSharedDir ? { autoPersistentSharedDir } : {}),
      getCurrentGateMode: runtimeDeps?.getCurrentGateMode ?? (() => authoritativeGateMode),
      isEnvSwitchInProgress: () => envSwitchInProgress,
    },
    {
      onSseBroadcast: broadcastSse,
      onStateSnapshotChange: () => {
        if (buildSnapshotPayloadRef && sseClients.size > 0) {
          broadcastSse('snapshot', buildSnapshotPayloadRef());
        }
      },
    },
  );

  let envApplySerialChain: Promise<void> = Promise.resolve();
  const envWriteFile = runtimeDeps?.envPersistOps?.writeFile ?? writeFile;
  const envRename = runtimeDeps?.envPersistOps?.rename ?? rename;
  const envRm = runtimeDeps?.envPersistOps?.rm ?? rm;
  const envMkdir = runtimeDeps?.envPersistOps?.mkdir ?? mkdir;

  const writeEnvOverridesAtomically = async (content: string | Buffer | null): Promise<void> => {
    if (content === null) {
      await envRm(overridesFilePath, { force: true });
      return;
    }
    const tempPath = `${overridesFilePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await envMkdir(stateStorageDir, { recursive: true });
      await envWriteFile(tempPath, content);
      await envRename(tempPath, overridesFilePath);
    } catch (err) {
      await envRm(tempPath, { force: true }).catch(() => {});
      throw new EnvSecurityError(
        'E_ENV_PERSIST_FAILED',
        500,
        `原子写入环境配置失败，原配置未变更：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  let batchSweepManagerRef: BatchSweepManager | null = null;

  const withEnvApplyLock = async <T,>(action: () => Promise<T>): Promise<T> => {
    let releaseLock!: () => void;
    const prevLock = envApplySerialChain;
    envApplySerialChain = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await prevLock;
    try {
      return await action();
    } finally {
      releaseLock();
    }
  };

  const applyEnvOverridesUnlocked = async (
    patch: RuntimeEnvOverrides,
    commitSettings?: () => Promise<void>,
  ): Promise<AppliedEnvOverrideOutcome> => {
    try {
      const prevOverrides: RuntimeEnvOverrides = { ...envOverrides };
      const prevSim = settings.simulatorMode;
      const prevInstall = settings.comfyInstallDir;
      const prevShared = settings.comfySharedDir;
      const prevPython = settings.pythonExecPath;
      const prevBaseUrl = settings.comfyBaseUrl;
      const prevHw = settings.configuredHardwareProfile;
      const prevHasLocalDistro = cachedHasLocalDistro;

      const candidateOverrides: RuntimeEnvOverrides = {
        ...prevOverrides,
        ...(patch.simulatorMode !== undefined ? { simulatorMode: patch.simulatorMode } : {}),
        ...(patch.hardwareProfile !== undefined ? { hardwareProfile: patch.hardwareProfile } : {}),
      };

      const nextSim = patch.simulatorMode ?? prevSim;
      const nextHw = patch.hardwareProfile ?? prevHw;

      // 1. Validate `comfyBaseUrl` destination policy + DNS target IPs BEFORE mutating runtime state (W3-03 / W3R-05)
      const trustedRemoteOrigins = new Set<string>(settings.trustedRemoteComfyOrigins);
      if (prevOverrides.approvedRemoteComfyOrigin) {
        trustedRemoteOrigins.add(prevOverrides.approvedRemoteComfyOrigin);
      }

      if (patch.comfyBaseUrl !== undefined) {
        const validatedUrl = await resolveAndValidateComfyDestination(patch.comfyBaseUrl, {
          allowRemote: patch.allowRemoteComfyBaseUrl === true,
          trustedRemoteOrigins,
          ...(runtimeDeps?.dnsLookup ? { dnsLookup: runtimeDeps.dnsLookup } : {}),
        });
        candidateOverrides.comfyBaseUrl = validatedUrl.normalizedUrl;
        if (!validatedUrl.isLoopback && patch.allowRemoteComfyBaseUrl === true) {
          candidateOverrides.approvedRemoteComfyOrigin = validatedUrl.origin;
        }
      } else if (nextSim === 'disabled') {
        await resolveAndValidateComfyDestination(prevBaseUrl, {
          trustedRemoteOrigins,
          ...(runtimeDeps?.dnsLookup ? { dnsLookup: runtimeDeps.dnsLookup } : {}),
        });
      }

      // 2. Validate & canonicalize `comfyInstallDir`, `comfySharedDir`, `pythonExecPath` (W3-01 / W3R-01)
      let effectiveNextInstall = prevInstall;
      if (patch.comfyInstallDir !== undefined) {
        const trimmedInstall = patch.comfyInstallDir.trim();
        if (trimmedInstall) {
          const verifiedLayout = await verifyTrustedComfyLayout(
            trimmedInstall,
            process.platform,
            effectiveExecutionTrustContext,
          );
          candidateOverrides.comfyInstallDir = verifiedLayout.comfyCodeDir;
          effectiveNextInstall = verifiedLayout.comfyCodeDir;
        } else {
          delete candidateOverrides.comfyInstallDir;
          effectiveNextInstall = adapter.storage.readSettings().comfyInstallDir || prevInstall;
        }
      }

      let effectiveNextShared = prevShared;
      if (patch.comfySharedDir !== undefined) {
        const trimmedShared = patch.comfySharedDir.trim();
        if (trimmedShared) {
          const validatedShared = await validateLocalFilesystemPath(trimmedShared, {
            labelZh: '共享模型目录',
            requireExists: true,
            expectKind: 'dir',
          });
          candidateOverrides.comfySharedDir = validatedShared.realPath;
          effectiveNextShared = validatedShared.realPath;
        } else {
          delete candidateOverrides.comfySharedDir;
          effectiveNextShared = adapter.storage.readSettings().comfySharedDir || prevShared;
        }
      }

      let effectiveNextPython = prevPython;
      if (patch.pythonExecPath !== undefined) {
        const trimmedPy = patch.pythonExecPath.trim();
        if (trimmedPy) {
          const verifiedPy = await verifyTrustedPythonInterpreter({
            pythonExecPath: trimmedPy,
            comfyInstallDir: effectiveNextInstall,
            ...(effectiveHostDshHome ? { dshHome: effectiveHostDshHome } : {}),
            trustContext: effectiveExecutionTrustContext,
          });
          candidateOverrides.pythonExecPath = verifiedPy.pythonExecPath;
          effectiveNextPython = verifiedPy.pythonExecPath;
        } else {
          candidateOverrides.pythonExecPath = '';
          effectiveNextPython = '';
        }
      }

      const effectiveNextBaseUrl = candidateOverrides.comfyBaseUrl ?? prevBaseUrl;

      // 3. Detect backend changes across ALL backend-affecting fields (W3-02)
      const backendChanged =
        prevSim !== nextSim ||
        prevInstall !== effectiveNextInstall ||
        prevShared !== effectiveNextShared ||
        prevPython !== effectiveNextPython ||
        prevBaseUrl !== effectiveNextBaseUrl ||
        prevHw !== nextHw;

      // 4. Reject backend switches while any queue / idle queue / active sweep / execution is in flight (W3-02 / W3R-04)
      const activeSweep = batchSweepManagerRef?.getActiveSweep() ?? null;
      const sweepActive = Boolean(activeSweep && activeSweep.status === 'running');
      const queueBusy =
        runtime.queueScheduler.getQueueDepth() > 0 ||
        runtime.queueScheduler.getIdleQueueDepth() > 0 ||
        runtime.processManager.state === 'executing' ||
        sweepActive;
      if (backendChanged && queueBusy) {
        throw new EnvSecurityError(
          'E_ENV_BUSY_QUEUE',
          409,
          '当前仍有运行中或排队中的出图/批次任务，拒绝切换 ComfyUI 环境或路径；请先等待完成或取消队列。',
        );
      }

      // W3R-04: Synchronously engage shared admission gate BEFORE any async persist/stop/inspect work
      // so concurrent queue/sweep submissions cannot slip in during the transaction window!
      if (backendChanged) {
        envSwitchInProgress = true;
      }

      const prevOwnershipMode = runtime.processManager.ownershipMode;
      const prevProcessState = runtime.processManager.state;
      const prevWasRunning =
        prevProcessState === 'ready_idle' ||
        prevProcessState === 'executing' ||
        prevProcessState === 'starting';
      let backendStopped = false;
      let txWorkspaceHydrationRevision: number | null = null;
      let preHydrationWorkspace: ScratchWorkspaceAst | null = null;
      let prevOverridesFileRaw: Buffer | null = null;
      let overridesPersisted = false;

      try {
        await runtimeDeps?.beforeEnvPersistWriteHook?.(candidateOverrides);

        // 5. Snapshot existing file for rollback & atomically write new overrides (W3-02)
        prevOverridesFileRaw = existsSync(overridesFilePath)
          ? readFileSync(overridesFilePath)
          : null;
        const serializedOverrides = JSON.stringify(candidateOverrides, null, 2);
        await writeEnvOverridesAtomically(Buffer.from(serializedOverrides, 'utf8'));
        overridesPersisted = true;

        // 6. Apply unified backend switch + diagnostics + catalog refresh with full transactional rollback
        await runtimeDeps?.envApplyAfterPersistHook?.(candidateOverrides);

        if (backendChanged) {
          await runtime.processManager.stop();
          backendStopped = true;
        }
        envOverrides = candidateOverrides;

        await runtimeDeps?.afterEnvBackendStopHook?.(candidateOverrides);

        if (backendChanged && settings.simulatorMode === 'disabled') {
          await runtime.processManager.probeExternalAttach(700).catch(() => false);
        }

        const report = await runtime.inspectEnvironment();
        const { packs } = await runtime.bootstrapProvisioner.getHydratedCatalog({
          targetAssetRoot: report.primaryAssetRoot,
        });
        await Promise.all([
          runtime.presetLibrary.listPresets().catch(() => []),
          runtime.galleryLibrary.listEntries().catch(() => []),
        ]);

        const effShared = runtime.queueScheduler.resolveEffectiveSharedDirSync();
        const workspaceBeforeHydration = activeWorkspace;
        const hydratedWorkspace = hydrateWorkspaceForInstalledKreaWeights(
          workspaceBeforeHydration,
          effShared,
          settings.simulatorMode,
        );
        const hydratedChanged = hydratedWorkspace !== workspaceBeforeHydration;
        if (hydratedChanged) {
          // W3R-04: Capture the exact pre-hydration canvas and increment revision ONCE via schedulePersistWorkspace!
          preHydrationWorkspace = workspaceBeforeHydration;
          txWorkspaceHydrationRevision = schedulePersistWorkspace(hydratedWorkspace);
        }
        await runtimeDeps?.afterEnvWorkspaceHydrationHook?.({
          hydratedWorkspace: activeWorkspace,
          workspaceRevision,
          hydratedChanged,
        });
        cachedHasLocalDistro = report.discoveredDistrosCount > 0;
        // Last fallible commit. A failed settings write uses the same disk, runtime and
        // workspace rollback as a failed environment switch, before any success event.
        await commitSettings?.();
        return { report, curatedPacks: packs };
      } catch (applyErr) {
        envOverrides = prevOverrides;
        cachedHasLocalDistro = prevHasLocalDistro;

        // W3R-04: Version-aware single-increment workspace rollback — rollback ONLY when no newer
        // concurrent edit advanced workspaceRevision past the exact revision returned by schedulePersistWorkspace!
        if (
          txWorkspaceHydrationRevision !== null &&
          preHydrationWorkspace !== null &&
          workspaceRevision === txWorkspaceHydrationRevision
        ) {
          const rolledBackRev = schedulePersistWorkspace(preHydrationWorkspace);
          const restoredWs = activeWorkspace;
          broadcastSse('workspace_updated', {
            workspace: restoredWs,
            workspaceRevision: rolledBackRev,
            gateMode: restoredWs.gateMode,
            source: 'http_api',
          });
        }

        const rollbackFailures: string[] = [];
        if (overridesPersisted) {
          try {
            await writeEnvOverridesAtomically(prevOverridesFileRaw);
          } catch (rbErr) {
            rollbackFailures.push(
              `磁盘配置回写失败：${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
            );
          }
        }

        if (backendStopped && prevWasRunning) {
          try {
            if (prevOwnershipMode === 'simulator_twin') {
              await runtime.processManager.ensureReady();
              if (
                runtime.processManager.ownershipMode !== 'simulator_twin' ||
                runtime.processManager.state !== 'ready_idle'
              ) {
                throw new Error(
                  `期望恢复 simulator_twin (ready_idle)，实际归属为 ${runtime.processManager.ownershipMode} (${runtime.processManager.state})`,
                );
              }
            } else if (prevOwnershipMode === 'managed_child') {
              await runtime.processManager.ensureReady({ requireManagedChild: true });
              if (
                runtime.processManager.ownershipMode !== 'managed_child' ||
                runtime.processManager.state !== 'ready_idle'
              ) {
                throw new Error(
                  `期望恢复 managed_child (ready_idle)，实际归属为 ${runtime.processManager.ownershipMode} (${runtime.processManager.state})`,
                );
              }
            } else if (prevOwnershipMode === 'external_attached') {
              const attached = await runtime.processManager.probeExternalAttach(700);
              if (!attached || runtime.processManager.ownershipMode !== 'external_attached') {
                throw new Error(
                  `外部 ComfyUI 实例（${prevBaseUrl}）未能重新附着（当前归属：${runtime.processManager.ownershipMode}）`,
                );
              }
            }
          } catch (restoreErr) {
            rollbackFailures.push(
              `后端进程（${prevOwnershipMode}）恢复失败：${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
            );
          }
        } else if (prevSim === 'disabled' && prevOwnershipMode === 'external_attached') {
          await runtime.processManager.probeExternalAttach(400).catch(() => false);
        }

        broadcastSse('snapshot', buildSnapshotPayload());
        if (rollbackFailures.length > 0) {
          const origMsg = applyErr instanceof Error ? applyErr.message : String(applyErr);
          throw new EnvSecurityError(
            'E_ENV_ROLLBACK_INCOMPLETE',
            500,
            `环境切换失败（${origMsg}），且回滚未完全成功（${rollbackFailures.join('；')}）。`,
          );
        }
        throw applyErr;
      }
    } finally {
      envSwitchInProgress = false;
    }
  };

  const persistAndApplyEnvOverrides = (patch: RuntimeEnvOverrides) =>
    withEnvApplyLock(async () => {
      const applied = await applyEnvOverridesUnlocked(patch);
      broadcastSse('env_updated', applied.report);
      broadcastSse('snapshot', buildSnapshotPayload());
      return applied;
    });

  (
    runtime.bootstrapProvisioner as unknown as {
      __bindRuntimeOverrides?: (
        cb: (patch: RuntimeEnvOverrides) => Promise<AppliedEnvOverrideOutcome | void>,
      ) => void;
    }
  ).__bindRuntimeOverrides?.(persistAndApplyEnvOverrides);

  // R2-19: Parse existing Twin GPU Profiles tolerantly, ALWAYS register serialized atomic `onPersist`!
  const twinStateFilePath = path.join(stateStorageDir, 'twin-profiles-state.json');
  let restoredTwinProfileId: TwinGpuProfileId | undefined;
  let restoredCustomTwinProfiles: TwinGpuProfileSpec[] | undefined;
  if (existsSync(twinStateFilePath)) {
    try {
      const parsedTwin = JSON.parse(readFileSync(twinStateFilePath, 'utf8')) as {
        activeProfileId?: TwinGpuProfileId;
        customProfiles?: TwinGpuProfileSpec[];
      };
      if (parsedTwin && typeof parsedTwin === 'object') {
        if (typeof parsedTwin.activeProfileId === 'string' && parsedTwin.activeProfileId.trim()) {
          restoredTwinProfileId = parsedTwin.activeProfileId;
        }
        if (Array.isArray(parsedTwin.customProfiles)) {
          restoredCustomTwinProfiles = parsedTwin.customProfiles;
        }
      }
    } catch {
      // Corrupt state file: fall back to defaults while keeping onPersist active so subsequent saves recover disk state!
    }
  }
  const persistTwinStateAtomic = async (nextState: {
    activeProfileId: TwinGpuProfileId;
    customProfiles: readonly TwinGpuProfileSpec[];
  }): Promise<void> => {
    await withFileCommitLock(twinStateFilePath, async () => {
      await writeFileAtomicallyWithinRealRoot({
        rootDir: stateStorageDir,
        targetPath: twinStateFilePath,
        data: `${JSON.stringify(nextState, null, 2)}\n`,
        encoding: 'utf8',
      });
    });
  };
  (
    runtime as HostRuntimeInstance & {
      __hydrateTwinState?: (s: {
        activeProfileId?: TwinGpuProfileId;
        customProfiles?: readonly TwinGpuProfileSpec[];
        onPersist?: (next: {
          activeProfileId: TwinGpuProfileId;
          customProfiles: readonly TwinGpuProfileSpec[];
        }) => Promise<void>;
      }) => void;
    }
  ).__hydrateTwinState?.({
    ...(restoredTwinProfileId ? { activeProfileId: restoredTwinProfileId } : {}),
    ...(restoredCustomTwinProfiles ? { customProfiles: restoredCustomTwinProfiles } : {}),
    onPersist: persistTwinStateAtomic,
  });

  const compileWorkspaceOnHost = async (
    workspace: ScratchWorkspaceAst,
    options?: {
      readonly seedOverride?: number;
      readonly route?: string;
      readonly presetId?: string;
    },
  ) => {
    if (runtimeDeps?.beforeWorkspaceCompileHook) {
      await runtimeDeps.beforeWorkspaceCompileHook({
        route: options?.route ?? 'unknown',
        workspace,
        ...(options?.presetId ? { presetId: options.presetId } : {}),
      });
    }
    const activeTopology = collectActiveWorkflowTopology(workspace);
    const hasInpaint = activeTopology.inpaintBlocks.length > 0;
    const hasRefInputs =
      activeTopology.img2imgBlocks.length > 0 || activeTopology.controlNetBlocks.length > 0;
    const installedCustomNodeIds = await runtime.customNodeManager
      .getEnabledNodeIds()
      .catch(() => undefined);

    if (!hasInpaint && !hasRefInputs) {
      return {
        workspace,
        compiled: compileWorkspaceAst(workspace, {
          ...options,
          ...(installedCustomNodeIds ? { installedCustomNodeIds } : {}),
        }),
      };
    }
    const inputDir = runtime.processManager.activeInputDir;
    const frozenStagingDir = runtime.processManager.activeFrozenInputDir;
    let nextWorkspace = workspace;
    let measuredMasks: Readonly<Record<string, import('../shared/index.js').MeasuredInpaintMaskInfo>> | undefined;
    let measuredInputImages: Readonly<Record<string, import('../shared/index.js').MeasuredInputImageInfo>> | undefined;

    if (hasInpaint) {
      const m = await measureWorkspaceInpaintMasks(nextWorkspace, inputDir, frozenStagingDir);
      measuredMasks = m.measuredMasks;
      nextWorkspace = m.hydratedWorkspace;
    }
    if (hasRefInputs) {
      const r = await measureWorkspaceInputImages(nextWorkspace, inputDir, frozenStagingDir);
      measuredInputImages = r.measuredInputImages;
      nextWorkspace = r.hydratedWorkspace;
    }

    const compiled = compileWorkspaceAst(nextWorkspace, {
      ...options,
      ...(measuredMasks ? { measuredMasks } : {}),
      ...(measuredInputImages ? { measuredInputImages } : {}),
      ...(installedCustomNodeIds ? { installedCustomNodeIds } : {}),
      requireHostMaskMeasurement: true,
    });
    return {
      workspace: nextWorkspace,
      ...(measuredMasks ? { measuredMasks } : {}),
      ...(measuredInputImages ? { measuredInputImages } : {}),
      compiled,
    };
  };

  const resolveActiveGpuLabel = (): string => {
    if (settings.simulatorMode === 'rx9070xt_twin') {
      const twinState = runtime.getTwinProfiles();
      const activeProfile = findTwinGpuProfileById(
        twinState.activeProfileId,
        twinState.profiles.filter((p) => !p.builtin),
      );
      const effGpu = resolveTwinProfileDetectedGpu(
        activeProfile,
        detectedGpuSnapshot ?? undefined,
      );
      return `${formatShortGpuBadgeLabel(effGpu)} · 零显存沙盒`;
    }
    if (detectedGpuSnapshot && detectedGpuSnapshot.vendor !== 'unknown') {
      return formatShortGpuBadgeLabel(detectedGpuSnapshot);
    }
    if (settings.hardwareProfile === 'cuda_nvidia') {
      return detectedCudaGpuLabel ?? 'NVIDIA CUDA';
    }
    return 'RX 9070 XT 16G';
  };

  // Non-blocking startup hardware & local distro / external `:8188` attach discovery (0 downloads, 0 spawns)
  if (!runtimeDeps?.simulator && (process.platform === 'win32' || runtimeDeps?.gpuDetector)) {
    void (async () => {
      try {
        const report = await runtime.inspectEnvironment();
        detectedGpuSnapshot = report.detectedGpu;
        cachedHasLocalDistro = report.discoveredDistrosCount > 0;
        if (
          report.detectedGpu.vendor === 'nvidia' &&
          !detectedCudaGpuLabel
        ) {
          detectedCudaGpuLabel = formatShortGpuBadgeLabel(report.detectedGpu);
        }
        if (buildSnapshotPayloadRef && sseClients.size > 0) {
          broadcastSse('snapshot', buildSnapshotPayloadRef());
        }
      } catch {
        // ignore background probe errors
      }
    })();
  } else if (
    process.platform === 'win32' &&
    settings.simulatorMode === 'disabled' &&
    settings.hardwareProfile === 'cuda_nvidia'
  ) {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 2_500 },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') return;
        const parsedLabel = formatDetectedNvidiaGpuLabel(stdout);
        if (parsedLabel && parsedLabel !== detectedCudaGpuLabel) {
          detectedCudaGpuLabel = parsedLabel;
          if (buildSnapshotPayloadRef && sseClients.size > 0) {
            broadcastSse('snapshot', buildSnapshotPayloadRef());
          }
        }
      },
    );
  }

  const buildHealthSnapshot = (): HealthSnapshotPayload => {
    const isSim = settings.simulatorMode === 'rx9070xt_twin';
    const layout = isSim
      ? null
      : resolveDistroLayout({
          comfyInstallDir: settings.comfyInstallDir,
          comfySharedDir: settings.comfySharedDir,
          pythonExecPath: settings.pythonExecPath,
          ...(runtimeDeps?.dshHome ? { dshHome: runtimeDeps.dshHome } : {}),
        });
    const distroKind = isSim ? 'simulator_twin' : (layout?.distroKind ?? 'unconfigured');

    return {
      ok: true,
      plugin: name,
      version: PLUGIN_VERSION,
      simulatorMode: settings.simulatorMode,
      configuredHardwareProfile: settings.configuredHardwareProfile,
      hardwareProfile: settings.hardwareProfile,
      ownershipMode: runtime.processManager.ownershipMode,
      distroKind,
      distroLabelZh: getDistroKindLabelZh(distroKind),
      hasExistingLocalDistro: cachedHasLocalDistro,
      canBootstrapLocalGpu: Boolean(detectedGpuSnapshot?.canBootstrapLocal),
      gpuLabel: resolveActiveGpuLabel(),
      backendState: runtime.processManager.state,
      defaultGateMode: settings.defaultGateMode,
      defaultTier: settings.defaultTier,
      activeWorkspaceId: activeWorkspace.workspaceId,
      queueDepth: runtime.queueScheduler.getQueueDepth(),
      idleQueueDepth: runtime.queueScheduler.getIdleQueueDepth(),
      hostCapabilities: { ...adapter.capabilities },
      ...(lastWorkspacePersistError
        ? { lastWorkspacePersistError: lastWorkspacePersistError.message }
        : {}),
    };
  };

  // Pre-warm custom presets & persistent gallery asynchronously on startup so SSE snapshot has them ready immediately
  void runtime.presetLibrary
    .listPresets()
    .then((loaded) => {
      if (loaded.length > 0 && sseClients.size > 0) {
        broadcastSse('presets_updated', { customPresets: loaded });
      }
    })
    .catch(() => {});

  void runtime.galleryLibrary
    .listEntries()
    .then((loaded) => {
      if (loaded.length > 0 && sseClients.size > 0) {
        broadcastSse('gallery_updated', { entries: loaded, latestEntry: loaded[0] ?? null });
      }
    })
    .catch(() => {});

  const batchSweepManager = new BatchSweepManager({
    queueScheduler: runtime.queueScheduler,
    comfyClient: runtime.comfyClient,
    processManager: runtime.processManager,
    galleryLibrary: runtime.galleryLibrary,
    compileWorkspaceOnHost,
    resolveSharedDir: () => runtime.queueScheduler.resolveEffectiveSharedDirSync(),
    getCurrentGateMode: () => authoritativeGateMode,
    isEnvSwitchInProgress: () => envSwitchInProgress,
    onSweepUpdated: (sweep, origin) => {
      broadcastSse('sweep_updated', { sweep, origin });
    },
    onGalleryUpdated: (payload) => {
      broadcastSse('gallery_updated', payload);
    },
  });
  batchSweepManagerRef = batchSweepManager;

  let pendingPublicSnapshot: ComfyScratchPublicSettings | undefined;
  const getPublicSettings = (): ComfyScratchPublicSettings =>
    pendingPublicSnapshot ?? redactHostSettingsForPublic(settings, adapter.capabilities);

  const buildSnapshotPayload = (): Record<string, unknown> => ({
    health: buildHealthSnapshot(),
    publicSettings: getPublicSettings(),
    workspace: activeWorkspace,
    workspaceRevision,
    customPresets: runtime.presetLibrary.getCachedList(),
    galleryEntries: runtime.galleryLibrary.getCachedList(),
    activeSweep: batchSweepManager.getActiveSweep(),
    jobs: runtime.queueScheduler.getJobsSnapshot(),
    idleState: runtime.queueScheduler.getIdlePolicyState(),
    recoveryOffers: runtime.queueScheduler.getRecoveryOffersSnapshot(),
    loraProbe: runtime.loraHub.getLastProbe(),
    loraSearch: runtime.loraHub.getLastSearch(),
    trainingSession: runtime.trainerHub.getActiveSession(),
    bootstrapJob: runtime.bootstrapProvisioner.sanitizeJobForPublic(
      runtime.bootstrapProvisioner.getActiveJob(),
    ),
    customNodeJob: runtime.customNodeManager.sanitizeJobForPublic(
      runtime.customNodeManager.getActiveJob(),
    ),
    twinProfiles: runtime.getTwinProfiles(),
  });
  buildSnapshotPayloadRef = buildSnapshotPayload;

  const toolDefinitions: readonly ComfyAgentToolDefinition[] = createComfyAgentTools({
    settings,
    comfyClient: runtime.comfyClient,
    processManager: runtime.processManager,
    queueScheduler: runtime.queueScheduler,
    loraHub: runtime.loraHub,
    trainerHub: runtime.trainerHub,
    presetLibrary: runtime.presetLibrary,
    galleryLibrary: runtime.galleryLibrary,
    batchSweepManager,
    bootstrapProvisioner: runtime.bootstrapProvisioner,
    customNodeManager: runtime.customNodeManager,
    inspectEnvironment: () => runtime.inspectEnvironment(),
    scanLocalDistros: (customRootDir) => runtime.scanLocalDistros(customRootDir),
    resolveSharedDir: () => runtime.queueScheduler.resolveEffectiveSharedDirSync(),
    ...(runtimeDeps?.maxWorkflowImportBytes !== undefined
      ? { maxWorkflowImportBytes: runtimeDeps.maxWorkflowImportBytes }
      : {}),
    ...(runtimeDeps?.inspectWorkflow ? { inspectWorkflow: runtimeDeps.inspectWorkflow } : {}),
    getWorkspace: () =>
      activeWorkspace.gateMode === authoritativeGateMode
        ? activeWorkspace
        : setGateModeOnAst(activeWorkspace, authoritativeGateMode),
    setWorkspace: (nextWorkspace, meta) => {
      if (meta?.source === 'agent_approval_request') {
        const snapshotAst =
          activeWorkspace.gateMode === authoritativeGateMode
            ? activeWorkspace
            : setGateModeOnAst(activeWorkspace, authoritativeGateMode);
        const snapshotRev = workspaceRevision;
        const compiled = compileWorkspaceAst(snapshotAst);
        broadcastSse('workspace_updated', {
          workspace: snapshotAst,
          workspaceRevision: snapshotRev,
          compiled,
          ...(meta?.source ? { source: meta.source } : {}),
          ...(meta?.changedBlockIds ? { changedBlockIds: meta.changedBlockIds } : {}),
          ...(meta?.actionSummaryZh ? { actionSummaryZh: meta.actionSummaryZh } : {}),
          awaitingUserApproval: true,
        });
        return compiled;
      }
      const effShared = runtime.queueScheduler.resolveEffectiveSharedDirSync();
      // Agent tools may NEVER relax an authoritative review_first gate back to auto_run!
      if (meta?.forceReviewFirst) {
        authoritativeGateMode = 'review_first';
        gateModeEpoch += 1;
      }
      const gatedNext = setGateModeOnAst(nextWorkspace, authoritativeGateMode);
      const nextRev = schedulePersistWorkspace(
        hydrateWorkspaceForInstalledKreaWeights(gatedNext, effShared, settings.simulatorMode),
      );
      const committedAst = activeWorkspace;
      const compiled = compileWorkspaceAst(committedAst);
      broadcastSse('workspace_updated', {
        workspace: committedAst,
        workspaceRevision: nextRev,
        gateMode: committedAst.gateMode,
        compiled,
        ...(meta?.source ? { source: meta.source } : {}),
        ...(meta?.changedBlockIds ? { changedBlockIds: meta.changedBlockIds } : {}),
        ...(meta?.actionSummaryZh ? { actionSummaryZh: meta.actionSummaryZh } : {}),
        ...(meta?.awaitingUserApproval !== undefined
          ? { awaitingUserApproval: meta.awaitingUserApproval }
          : {}),
      });
      return compiled;
    },
    broadcastSse,
  });
  const unregisterTools = adapter.registerAgentTools(toolDefinitions);

  const unsubscribeExternalSettings = adapter.onExternalSettingsChange?.(() => {
    void runtime.processManager.syncPriorityPolicy().catch(() => {});
    runtime.queueScheduler.rescheduleAutoPurge();
    broadcastSse('settings_updated', { settings: getPublicSettings() });
    broadcastSse('snapshot', buildSnapshotPayload());
  });

  const commitStoragePatch = async (
    patch: Partial<ComfyScratchSettings>,
    previous: ComfyScratchSettings,
  ): Promise<void> => {
    const keys = Object.keys(patch) as (keyof ComfyScratchSettings)[];
    if (!keys.length) return;
    try {
      await adapter.storage.writeSettingsPatch(patch);
    } catch (err) {
      // File-backed writes fail atomically. Compensate adapters that mutated before rejecting.
      const current = adapter.storage.readSettings();
      const changed = keys.filter((key) => current[key] !== previous[key]);
      if (changed.length) {
        try {
          await adapter.storage.writeSettingsPatch(Object.fromEntries(changed.map((key) => [key, previous[key]])));
        } catch {
          throw new SettingsValidationError('E_SETTINGS_ROLLBACK_FAILED', '宿主设置写入失败，恢复原设置失败。', 500);
        }
      }
      if (err instanceof PathBoundaryViolationError) throw err;
      throw new SettingsValidationError('E_SETTINGS_PERSIST_FAILED', '宿主设置写入失败，已保留原设置。', 500);
    }
  };

  const routeHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Mandatory host-adapter authorization fence (DSH requestRejection / AGY timing-safe bearer token)
    const auth = adapter.authorizeRequest(req);
    if (!auth.ok) {
      sendJson(res, auth.status ?? 401, { ok: false, error: auth.reason ?? 'Unauthorized' });
      return;
    }

    // R1-06 + v0.2.2 Desktop/LAN compatibility: enforce Sec-Fetch-Site when present,
    // or X-Comfy-Scratch-Client + Origin/Host fence when stripped by legacy DSH Desktop / plain-HTTP LAN.
    // Non-cookie per-session token auth (AGY/Standalone loopback bridge) validates auth via token + CORS.
    const method = (req.method ?? 'GET').toUpperCase();
    if (WRITE_METHODS.has(method) && !auth.tokenAuthenticated) {
      const requestProtocol: 'http:' | 'https:' =
        (req.socket as { readonly encrypted?: boolean } | undefined)?.encrypted === true
          ? 'https:'
          : 'http:';
      if (!isAllowedWriteRequestHeaders(req.headers, { protocol: requestProtocol })) {
        sendJson(res, 403, {
          ok: false,
          error: 'Forbidden cross-site or missing Sec-Fetch-Site write request',
        });
        return;
      }
    }

    const urlObj = parseUrl(req);
    const pathname = urlObj.pathname;

    try {
      if (method === 'GET' && pathname === `${API_PREFIX}/api/health`) {
        sendJson(res, 200, buildHealthSnapshot());
        return;
      }

      if (method === 'GET' && pathname === `${API_PREFIX}/api/settings`) {
        sendJson(res, 200, {
          ok: true,
          settings: getPublicSettings(),
        });
        return;
      }

      if (method === 'POST' && pathname === `${API_PREFIX}/api/settings`) {
        const body = await readJsonBody(req);
        const normalized = validateAndNormalizeSettingsPatch(body);

        await withEnvApplyLock(async () => {
          const previous = { ...adapter.storage.readSettings() };
          const commit = () => commitStoragePatch(normalized.storagePatch, previous);
          const change = normalized.comfyBaseUrlChange;
          if (change && change.comfyBaseUrl !== settings.comfyBaseUrl.trim().replace(/\/+$/, '')) {
            // Hide the provisional URL from GET and incidental snapshots during backend probes.
            pendingPublicSnapshot = getPublicSettings();
            let applied: AppliedEnvOverrideOutcome;
            try {
              applied = await applyEnvOverridesUnlocked(change, commit);
            } finally {
              pendingPublicSnapshot = undefined;
            }
            broadcastSse('env_updated', applied.report);
          } else {
            await commit();
          }
          await runtime.processManager.syncPriorityPolicy().catch(() => {});
          runtime.queueScheduler.rescheduleAutoPurge();
          const publicSettings = getPublicSettings();
          broadcastSse('settings_updated', { settings: publicSettings });
          broadcastSse('snapshot', buildSnapshotPayload());
          sendJson(res, 200, {
            ok: true,
            settings: publicSettings,
            health: buildHealthSnapshot(),
            updatedSecretKeys: normalized.updatedSecretKeys,
            clearedSecretKeys: normalized.clearedSecretKeys,
          });
        });
        return;
      }

      if (method === 'GET' && pathname === `${API_PREFIX}/api/stage/popout-info`) {
        const resolved = adapter.buildPopoutStageUrl(req);
        if (resolved.payload) {
          sendJson(res, 200, resolved.payload);
          return;
        }
        sendJson(res, 200, {
          ok: true,
          mode: resolved.url ? 'same_origin' : 'native_float_only',
          browserAccessEnabled: Boolean(resolved.url),
          relativeStagePath: 'comfy-scratch/stage',
          ...(resolved.url ? { stageUrl: resolved.url } : {}),
          hintZh:
            resolved.reason ??
            (resolved.url ? '已就绪独立预览窗。' : '当前宿主环境仅支持窗口内画中画悬浮舞台。'),
        } satisfies StagePopoutInfoPayload);
        return;
      }

          if (method === 'GET' && (pathname === `${API_PREFIX}/stage` || pathname === `${API_PREFIX}/stage/`)) {
            const themeParam = urlObj.searchParams.get('theme');
            const initialTheme = themeParam === 'dark' ? 'dark' : 'light';
            const scriptNonce = randomUUID().replaceAll('-', '');
            const html = renderStandaloneStageHtml({ initialTheme, scriptNonce, bridgeAuth: auth.tokenAuthenticated });
            res.statusCode = 200;
            res.setHeader('content-type', 'text/html; charset=utf-8');
            res.setHeader('cache-control', 'no-store');
            res.setHeader('referrer-policy', 'no-referrer');
            res.setHeader('x-content-type-options', 'nosniff');
            res.setHeader('x-frame-options', 'DENY');
            res.setHeader('content-security-policy', [
              "default-src 'none'", `script-src 'nonce-${scriptNonce}'`, "style-src 'unsafe-inline'",
              "connect-src 'self'", "img-src 'self' data: blob:", "base-uri 'none'", "frame-ancestors 'none'",
            ].join('; '));
            res.end(html);
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/workspace`) {
            const snapshotAst =
              activeWorkspace.gateMode === authoritativeGateMode
                ? activeWorkspace
                : setGateModeOnAst(activeWorkspace, authoritativeGateMode);
            const snapshotRev = workspaceRevision;
            const hostCompiled = await compileWorkspaceOnHost(snapshotAst, { route: 'get_workspace' });
            sendJson(res, 200, {
              ok: true,
              workspace: hostCompiled.workspace,
              workspaceRevision: snapshotRev,
              gateMode: hostCompiled.workspace.gateMode,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/workspace/gate-mode`) {
            const body = await readJsonBody(req);
            const rawMode = body.gateMode;
            if (rawMode !== 'review_first' && rawMode !== 'auto_run') {
              sendJson(res, 400, {
                ok: false,
                error: 'gateMode must be review_first or auto_run',
              });
              return;
            }
            const baseRevision =
              typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
                ? body.baseRevision
                : undefined;
            const candidateWs = isScratchWorkspaceCandidate(body.workspace)
              ? body.workspace
              : undefined;

            // W3R-02 [P0]: Conditional commit for protection-downgrading `auto_run` requests!
            // MUST validate baseline revision BEFORE mutating `authoritativeGateMode`, `gateModeEpoch`,
            // or `activeWorkspace`, AND re-validate after async compilation so stale `auto_run` can NEVER
            // revoke a confirmed `review_first` gate or emit any revoking SSE!
            if (rawMode === 'auto_run') {
              const staleBaseline =
                (baseRevision !== undefined && baseRevision !== workspaceRevision) ||
                (baseRevision === undefined && authoritativeGateMode === 'review_first');
              if (staleBaseline) {
                sendJson(res, 409, {
                  ok: false,
                  code: 'E_WORKSPACE_STALE_REVISION',
                  error:
                    baseRevision === undefined
                      ? '降级为自动直出模式必须提供当前画布基线版本，已保留「先审积木再跑」安全门禁'
                      : '安全门禁基线版本已过期，已拒绝降级为自动直出并保留当前门禁与画布',
                  workspaceRevision,
                  gateMode: authoritativeGateMode,
                  workspace: activeWorkspace,
                });
                return;
              }
              const startRev = workspaceRevision;
              const startEpoch = gateModeEpoch;
              const preparedAutoAst = setGateModeOnAst(candidateWs ?? activeWorkspace, 'auto_run');
              const hostCompiled = await compileWorkspaceOnHost(preparedAutoAst, {
                route: 'gate_mode',
              });
              if (workspaceRevision !== startRev || gateModeEpoch !== startEpoch) {
                sendJson(res, 409, {
                  ok: false,
                  code: 'E_WORKSPACE_STALE_REVISION',
                  error: '自动直出请求编译期间工作区或安全门禁已变更，已拒绝降级覆盖',
                  workspaceRevision,
                  gateMode: authoritativeGateMode,
                  workspace: activeWorkspace,
                });
                return;
              }
              const gateChanged = authoritativeGateMode !== 'auto_run';
              authoritativeGateMode = 'auto_run';
              if (gateChanged) {
                gateModeEpoch += 1;
              }
              const committedRevision = schedulePersistWorkspace(
                setGateModeOnAst(hostCompiled.workspace, 'auto_run'),
              );
              const consistentAst = activeWorkspace;
              broadcastSse('workspace_updated', {
                workspace: consistentAst,
                workspaceRevision: committedRevision,
                gateMode: consistentAst.gateMode,
                compiled: hostCompiled.compiled,
                source: 'http_api',
              });
              sendJson(res, 200, {
                ok: true,
                workspace: consistentAst,
                workspaceRevision: committedRevision,
                gateMode: consistentAst.gateMode,
                workspaceConflict: false,
                compiled: hostCompiled.compiled,
              });
              return;
            }

            // W3-04 / W3R-02: Protection-upgrading `review_first` synchronously locks authoritative Host
            // gate & commits BEFORE any await so concurrent Agent generate requests immediately observe
            // review_first and any in-flight preset/auto_run compile detects the revision/gateEpoch bump!
            authoritativeGateMode = 'review_first';
            gateModeEpoch += 1;

            let workspaceConflict = false;
            let baseAstForGate = activeWorkspace;
            if (candidateWs) {
              if (baseRevision === undefined || baseRevision === workspaceRevision) {
                baseAstForGate = candidateWs;
              } else {
                workspaceConflict = true;
              }
            }
            const updatedAst = setGateModeOnAst(baseAstForGate, 'review_first');
            const committedRevision = schedulePersistWorkspace(updatedAst);
            const committedSnapshot = activeWorkspace;

            const hostCompiled = await compileWorkspaceOnHost(committedSnapshot, {
              route: 'gate_mode',
            });
            const compiledAst = setGateModeOnAst(hostCompiled.workspace, 'review_first');

            // Never pair `committedRevision` with a newer post-await `activeWorkspace`!
            if (workspaceRevision === committedRevision) {
              const consistentAst = refreshActiveWorkspaceAtCurrentRevision(compiledAst);
              broadcastSse('workspace_updated', {
                workspace: consistentAst,
                workspaceRevision: committedRevision,
                gateMode: consistentAst.gateMode,
                compiled: hostCompiled.compiled,
                source: 'http_api',
              });
              sendJson(res, 200, {
                ok: true,
                workspace: consistentAst,
                workspaceRevision: committedRevision,
                gateMode: consistentAst.gateMode,
                workspaceConflict,
                compiled: hostCompiled.compiled,
              });
              return;
            }

            // A newer commit superseded `committedRevision` during async compile:
            // return this transition's exact consistent snapshot without emitting an out-of-order SSE.
            sendJson(res, 200, {
              ok: true,
              workspace: compiledAst,
              workspaceRevision: committedRevision,
              gateMode: compiledAst.gateMode,
              workspaceConflict,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'PUT' && pathname === `${API_PREFIX}/api/workspace`) {
            const body = await readJsonBody(req);
            const candidate = body.workspace;
            if (!isScratchWorkspaceCandidate(candidate)) {
              sendJson(res, 400, { ok: false, error: 'Invalid ScratchWorkspaceAst payload' });
              return;
            }
            const baseRevision =
              typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
                ? body.baseRevision
                : undefined;
            if (baseRevision !== undefined && baseRevision !== workspaceRevision) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '工作区版本已过期，已拒绝旧写入覆盖当前画布',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            const revBeforeCompile = workspaceRevision;
            const gateEpochBeforeCompile = gateModeEpoch;
            // W3R-03: Unversioned legacy PUTs may NEVER change authoritative Host gateMode!
            const preparedCandidate =
              baseRevision === undefined
                ? setGateModeOnAst(candidate, authoritativeGateMode)
                : candidate;
            const hostCompiled = await compileWorkspaceOnHost(preparedCandidate, {
              route: 'put_workspace',
            });
            if (
              workspaceRevision !== revBeforeCompile ||
              gateModeEpoch !== gateEpochBeforeCompile
            ) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '写入期间工作区或门禁已被更新，已拒绝过期写入',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            if (
              baseRevision !== undefined &&
              hostCompiled.workspace.gateMode !== authoritativeGateMode
            ) {
              authoritativeGateMode = hostCompiled.workspace.gateMode;
              gateModeEpoch += 1;
            }
            const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
            const committedAst = activeWorkspace;
            broadcastSse('workspace_updated', {
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
            });
            sendJson(res, 200, {
              ok: true,
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/workspace/preset`) {
            const body = await readJsonBody(req);
            const rawPresetId = typeof body.presetId === 'string' ? body.presetId.trim() : '';
            const explicitTier = isHardwareTierId(body.tier) ? body.tier : undefined;
            const baseRevision =
              typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
                ? body.baseRevision
                : undefined;

            if (baseRevision !== undefined && baseRevision !== workspaceRevision) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '预设切换基线版本已过期，已保留当前工作区与门禁',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }

            const startRev = workspaceRevision;
            const startGateEpoch = gateModeEpoch;

            if (rawPresetId && Object.prototype.hasOwnProperty.call(QUICK_STYLE_PRESETS, rawPresetId)) {
              const builtInId = rawPresetId as QuickStylePresetId;
              const tier = explicitTier ?? QUICK_STYLE_PRESETS[builtInId].defaultTier ?? settings.defaultTier;
              const expanded = hydrateWorkspaceForInstalledKreaWeights(
                buildPresetWorkspaceAst(builtInId, {
                  gateMode: authoritativeGateMode,
                  tier,
                }),
                runtime.queueScheduler.resolveEffectiveSharedDirSync(),
                settings.simulatorMode,
              );
              const hostCompiled = await compileWorkspaceOnHost(expanded, {
                route: 'preset_builtin',
                presetId: builtInId,
              });
              if (workspaceRevision !== startRev || gateModeEpoch !== startGateEpoch) {
                sendJson(res, 409, {
                  ok: false,
                  code: 'E_WORKSPACE_STALE_REVISION',
                  error: '预设展开期间工作区或安全门禁已变更，已拒绝过期预设覆盖',
                  workspaceRevision,
                  gateMode: authoritativeGateMode,
                  workspace: activeWorkspace,
                });
                return;
              }
              const nextRev = schedulePersistWorkspace(
                setGateModeOnAst(hostCompiled.workspace, authoritativeGateMode),
              );
              const committedAst = activeWorkspace;
              broadcastSse('workspace_updated', {
                workspace: committedAst,
                workspaceRevision: nextRev,
                gateMode: committedAst.gateMode,
                compiled: hostCompiled.compiled,
              });
              sendJson(res, 200, {
                ok: true,
                workspace: committedAst,
                workspaceRevision: nextRev,
                gateMode: committedAst.gateMode,
                compiled: hostCompiled.compiled,
              });
              return;
            }

            if (rawPresetId) {
              const customRecord = await runtime.presetLibrary.findPreset(rawPresetId);
              if (customRecord) {
                if (workspaceRevision !== startRev || gateModeEpoch !== startGateEpoch) {
                  sendJson(res, 409, {
                    ok: false,
                    code: 'E_WORKSPACE_STALE_REVISION',
                    error: '自定义预设加载期间工作区或安全门禁已变更，已拒绝过期预设覆盖',
                    workspaceRevision,
                    gateMode: authoritativeGateMode,
                    workspace: activeWorkspace,
                  });
                  return;
                }
                const instantiated = hydrateWorkspaceForInstalledKreaWeights(
                  runtime.presetLibrary.instantiateWorkspace(customRecord, {
                    currentGateMode: authoritativeGateMode,
                    ...(explicitTier ? { tierOverride: explicitTier } : {}),
                  }),
                  runtime.queueScheduler.resolveEffectiveSharedDirSync(),
                  settings.simulatorMode,
                );
                const hostCompiled = await compileWorkspaceOnHost(instantiated, {
                  route: 'preset_custom',
                  presetId: rawPresetId,
                });
                if (workspaceRevision !== startRev || gateModeEpoch !== startGateEpoch) {
                  sendJson(res, 409, {
                    ok: false,
                    code: 'E_WORKSPACE_STALE_REVISION',
                    error: '自定义预设展开期间工作区或安全门禁已变更，已拒绝过期预设覆盖',
                    workspaceRevision,
                    gateMode: authoritativeGateMode,
                    workspace: activeWorkspace,
                  });
                  return;
                }
                const nextRev = schedulePersistWorkspace(
                  setGateModeOnAst(hostCompiled.workspace, authoritativeGateMode),
                );
                const committedAst = activeWorkspace;
                broadcastSse('workspace_updated', {
                  workspace: committedAst,
                  workspaceRevision: nextRev,
                  gateMode: committedAst.gateMode,
                  compiled: hostCompiled.compiled,
                });
                sendJson(res, 200, {
                  ok: true,
                  workspace: committedAst,
                  workspaceRevision: nextRev,
                  gateMode: committedAst.gateMode,
                  compiled: hostCompiled.compiled,
                });
                return;
              }
            }

            sendJson(res, 400, { ok: false, error: 'Unknown quick or custom style presetId' });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/presets`) {
            const customPresets = await runtime.presetLibrary.listPresets();
            sendJson(res, 200, {
              ok: true,
              customPresets,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/presets/save`) {
            const body = await readJsonBody(req);
            const labelZh = typeof body.labelZh === 'string' ? body.labelZh : '';
            const summaryZh = typeof body.summaryZh === 'string' ? body.summaryZh : undefined;
            const presetId = typeof body.presetId === 'string' ? body.presetId : undefined;
            const baseRevision =
              typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
                ? body.baseRevision
                : undefined;
            const revAtStart = workspaceRevision;
            const epochAtStart = gateModeEpoch;
            const candidateWs = isScratchWorkspaceCandidate(body.workspace)
              ? body.workspace
              : activeWorkspace;

            const saved = await runtime.presetLibrary.savePreset({
              workspace: candidateWs,
              labelZh,
              ...(summaryZh !== undefined ? { summaryZh } : {}),
              ...(presetId !== undefined ? { presetId } : {}),
            });

            broadcastSse('presets_updated', {
              customPresets: saved.allPresets,
            });

            // W3R-03: Check workspace revision & gateEpoch BEFORE stamping AND again right BEFORE final commit!
            // If another edit/gate change arrived while saving or compiling, keep the saved preset library entry
            // WITHOUT clobbering the newer activeWorkspace!
            const baselineMatchedBeforeStamp =
              (baseRevision === undefined || baseRevision === workspaceRevision) &&
              workspaceRevision === revAtStart &&
              gateModeEpoch === epochAtStart;

            if (!baselineMatchedBeforeStamp) {
              sendJson(res, 200, {
                ok: true,
                created: saved.created,
                preset: saved.preset,
                customPresets: saved.allPresets,
                workspace: activeWorkspace,
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspaceStampSkipped: true,
              });
              return;
            }

            const revBeforeCompile = workspaceRevision;
            const epochBeforeCompile = gateModeEpoch;
            const rootHat = activeWorkspace.blocks[activeWorkspace.rootHatId];
            const stampedWorkspace: ScratchWorkspaceAst = rootHat
              ? {
                  ...activeWorkspace,
                  title: saved.preset.labelZh,
                  blocks: {
                    ...activeWorkspace.blocks,
                    [activeWorkspace.rootHatId]: {
                      ...rootHat,
                      params: {
                        ...rootHat.params,
                        presetId: saved.preset.presetId,
                      },
                    },
                  },
                  updatedAt: new Date().toISOString(),
                }
              : activeWorkspace;
            const hostCompiled = await compileWorkspaceOnHost(stampedWorkspace, {
              route: 'presets_save',
            });
            if (workspaceRevision !== revBeforeCompile || gateModeEpoch !== epochBeforeCompile) {
              sendJson(res, 200, {
                ok: true,
                created: saved.created,
                preset: saved.preset,
                customPresets: saved.allPresets,
                workspace: activeWorkspace,
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspaceStampSkipped: true,
              });
              return;
            }

            const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
            const committedAst = activeWorkspace;
            broadcastSse('workspace_updated', {
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
            });
            sendJson(res, 200, {
              ok: true,
              created: saved.created,
              preset: saved.preset,
              customPresets: saved.allPresets,
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/presets/delete`) {
            const body = await readJsonBody(req);
            const presetId = typeof body.presetId === 'string' ? body.presetId : '';
            const removed = await runtime.presetLibrary.deletePreset(presetId);
            const revBeforeCompile = workspaceRevision;
            const epochBeforeCompile = gateModeEpoch;
            const rootHat = activeWorkspace.blocks[activeWorkspace.rootHatId];
            let updatedWorkspaceOnDelete: ScratchWorkspaceAst | undefined;
            let updatedRevisionOnDelete: number | undefined;
            if (rootHat && rootHat.params.presetId === removed.deleted.presetId) {
              const clearedWs: ScratchWorkspaceAst = {
                ...activeWorkspace,
                blocks: {
                  ...activeWorkspace.blocks,
                  [activeWorkspace.rootHatId]: {
                    ...rootHat,
                    params: {
                      ...rootHat.params,
                      presetId: '',
                    },
                  },
                },
                updatedAt: new Date().toISOString(),
              };
              const hostCompiled = await compileWorkspaceOnHost(clearedWs, {
                route: 'presets_delete',
              });
              if (workspaceRevision === revBeforeCompile && gateModeEpoch === epochBeforeCompile) {
                updatedRevisionOnDelete = schedulePersistWorkspace(hostCompiled.workspace);
                updatedWorkspaceOnDelete = activeWorkspace;
                broadcastSse('workspace_updated', {
                  workspace: updatedWorkspaceOnDelete,
                  workspaceRevision: updatedRevisionOnDelete,
                  gateMode: updatedWorkspaceOnDelete.gateMode,
                  compiled: hostCompiled.compiled,
                });
              }
            }
            broadcastSse('presets_updated', {
              customPresets: removed.allPresets,
            });
            sendJson(res, 200, {
              ok: true,
              deletedPresetId: removed.deleted.presetId,
              customPresets: removed.allPresets,
              ...(updatedWorkspaceOnDelete ? { workspace: updatedWorkspaceOnDelete } : {}),
              ...(updatedRevisionOnDelete !== undefined
                ? { workspaceRevision: updatedRevisionOnDelete }
                : {}),
            });
            return;
          }

          /* ---------------- T015: Persistent Artwork Gallery APIs ---------------- */

          if (method === 'GET' && pathname === `${API_PREFIX}/api/gallery/list`) {
            const q = urlObj.searchParams.get('q') ?? undefined;
            const archRaw = (urlObj.searchParams.get('arch') ?? 'all').trim();
            const arch =
              archRaw === 'krea2' || archRaw === 'illustrious' ? archRaw : 'all';
            const starredParam = (urlObj.searchParams.get('starredOnly') ?? '').trim().toLowerCase();
            const starredOnly = starredParam === 'true' || starredParam === '1';
            const entries = await runtime.galleryLibrary.listEntries({
              ...(q ? { q } : {}),
              arch,
              starredOnly,
            });
            sendJson(res, 200, {
              ok: true,
              entries,
              total: entries.length,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/gallery/star`) {
            const body = await readJsonBody(req);
            const entryId = typeof body.entryId === 'string' ? body.entryId : '';
            const starred = body.starred !== false;
            const updated = await runtime.galleryLibrary.setStarred(entryId, starred);
            broadcastSse('gallery_updated', {
              entries: updated.allEntries,
              latestEntry: updated.entry,
            });
            sendJson(res, 200, {
              ok: true,
              entry: updated.entry,
              entries: updated.allEntries,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/gallery/delete`) {
            const body = await readJsonBody(req);
            const entryId = typeof body.entryId === 'string' ? body.entryId : '';
            const removed = await runtime.galleryLibrary.deleteEntry(entryId);
            broadcastSse('gallery_updated', {
              entries: removed.allEntries,
              latestEntry: removed.allEntries[0] ?? null,
            });
            sendJson(res, 200, {
              ok: true,
              deletedEntryId: removed.deleted.entryId,
              removedAssetFiles: removed.removedAssetFiles,
              entries: removed.allEntries,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/gallery/restore`) {
            const body = await readJsonBody(req);
            const entryId = typeof body.entryId === 'string' ? body.entryId : '';
            const lockSeed = body.lockSeed === true;
            const entry = await runtime.galleryLibrary.findEntry(entryId);
            if (!entry) {
              sendJson(res, 404, {
                ok: false,
                code: 'E_GALLERY_NOT_FOUND',
                error: `未找到画廊作品「${entryId}」。`,
              });
              return;
            }
            // NEVER trigger generation on restore; atomically lock Host authoritativeGateMode to review_first
            const restoredAst = runtime.galleryLibrary.instantiateRestoredWorkspace(entry, {
              lockSeed,
              forceReviewFirst: true,
            });
            authoritativeGateMode = 'review_first';
            gateModeEpoch += 1;
            const revBeforeCompile = workspaceRevision;
            const epochBeforeCompile = gateModeEpoch;
            const hostCompiled = await compileWorkspaceOnHost(restoredAst, {
              route: 'gallery_restore',
            });
            if (workspaceRevision !== revBeforeCompile || gateModeEpoch !== epochBeforeCompile) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '恢复画廊配方期间工作区已被更新，已保留最新画布',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            const nextRev = schedulePersistWorkspace(
              setGateModeOnAst(hostCompiled.workspace, 'review_first'),
            );
            const committedAst = activeWorkspace;
            broadcastSse('workspace_updated', {
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
              source: 'http_api',
              actionSummaryZh: lockSeed
                ? `已从画廊恢复「${entry.titleZh}」并锁定 Seed #${entry.seed}（未自动出图）`
                : `已从画廊恢复「${entry.titleZh}」积木配方（未自动出图）`,
            });
            sendJson(res, 200, {
              ok: true,
              entry,
              lockSeed,
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/gallery/send-to-input`) {
            const body = await readJsonBody(req);
            const entryId = typeof body.entryId === 'string' ? body.entryId : '';
            const rawTarget = typeof body.target === 'string' ? body.target.trim() : '';
            if (rawTarget !== 'img2img' && rawTarget !== 'controlnet' && rawTarget !== 'inpaint') {
              sendJson(res, 400, {
                ok: false,
                code: 'E_GALLERY_INVALID_INPUT',
                error: 'target 必须为 img2img、controlnet 或 inpaint。',
              });
              return;
            }
            const imageIndex =
              typeof body.imageIndex === 'number' && Number.isFinite(body.imageIndex)
                ? body.imageIndex
                : 0;
            const revBeforeSend = workspaceRevision;
            const epochBeforeSend = gateModeEpoch;
            const baseWorkspace = isScratchWorkspaceCandidate(body.workspace)
              ? body.workspace
              : activeWorkspace;
            const sent = await runtime.galleryLibrary.sendEntryToWorkspaceInput({
              entryId,
              imageIndex,
              target: rawTarget,
              currentWorkspace: baseWorkspace,
              inputDir: runtime.processManager.activeInputDir,
              frozenInputDir: runtime.processManager.activeFrozenInputDir,
            });
            const hostCompiled = await compileWorkspaceOnHost(sent.workspace, {
              route: 'gallery_send_to_input',
            });
            if (workspaceRevision !== revBeforeSend || gateModeEpoch !== epochBeforeSend) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '送入输入积木期间工作区或门禁已更新，已拒绝旧画布覆盖',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
            const committedAst = activeWorkspace;
            broadcastSse('workspace_updated', {
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
              source: 'http_api',
              changedBlockIds: [sent.mountedBlockId],
              actionSummaryZh: `已将画廊作品「${sent.entry.titleZh}」送入 ${rawTarget} 积木（未自动出图）`,
            });
            sendJson(res, 200, {
              ok: true,
              entryId: sent.entry.entryId,
              target: rawTarget,
              relativePath: sent.relativePath,
              viewUrl: sent.viewUrl,
              frozenRelPath: sent.frozenRelPath,
              maskAreaKnown: sent.maskAreaKnown,
              maskAreaRatio: sent.maskAreaRatio,
              mountedBlockId: sent.mountedBlockId,
              removedBlockIds: sent.removedBlockIds,
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/workspace/compile`) {
            const body = await readJsonBody(req);
            const targetWorkspace = isScratchWorkspaceCandidate(body.workspace)
              ? body.workspace
              : activeWorkspace;
            const seedOverride =
              typeof body.seedOverride === 'number' && Number.isFinite(body.seedOverride)
                ? body.seedOverride
                : undefined;
            const hostCompiled = await compileWorkspaceOnHost(targetWorkspace, {
              ...(seedOverride !== undefined ? { seedOverride } : {}),
            });
            sendJson(res, 200, {
              ok: true,
              workspace: hostCompiled.workspace,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/models`) {
            const backendWarm =
              runtime.processManager.state === 'ready_idle' ||
              runtime.processManager.state === 'executing';
            const isSim = settings.simulatorMode === 'rx9070xt_twin';
            const layout = isSim
              ? null
              : resolveDistroLayout({
                  comfyInstallDir: settings.comfyInstallDir,
                  comfySharedDir: settings.comfySharedDir,
                  pythonExecPath: settings.pythonExecPath,
                  ...(runtimeDeps?.dshHome ? { dshHome: runtimeDeps.dshHome } : {}),
                });
            const resolvedShared = runtime.queueScheduler.resolveEffectiveSharedDirSync();
            const catalog = await runtime.comfyClient.discoverModels(resolvedShared, {
              queryObjectInfo: backendWarm,
              ...(layout
                ? {
                    comfyCodeDir: layout.comfyCodeDir,
                    extraModelPaths: layout.extraModelPaths,
                  }
                : {}),
            });
            sendJson(res, 200, { ok: true, catalog });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/env/inspect`) {
            const report = await runtime.inspectEnvironment();
            detectedGpuSnapshot = report.detectedGpu;
            cachedHasLocalDistro = report.discoveredDistrosCount > 0;
            const [discoveredDistros, { packs }] = await Promise.all([
              runtime.scanLocalDistros(),
              runtime.bootstrapProvisioner.getHydratedCatalog({
                targetAssetRoot: report.primaryAssetRoot,
              }),
            ]);
            sendJson(res, 200, {
              ok: true,
              report,
              discoveredDistros,
              curatedPacks: packs,
              bootstrapJob: runtime.bootstrapProvisioner.getActiveJob(),
              customNodes: report.installedCustomNodes ?? [],
              customNodeJob: runtime.customNodeManager.getActiveJob(),
              twinProfiles: runtime.getTwinProfiles(),
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/scan`) {
            const body = await readJsonBody(req);
            const customRootDir =
              typeof body.customRootDir === 'string' && body.customRootDir.trim()
                ? body.customRootDir.trim()
                : undefined;
            const candidates = await runtime.scanLocalDistros(customRootDir);
            cachedHasLocalDistro = candidates.length > 0;
            sendJson(res, 200, { ok: true, candidates });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/reverify-trust`) {
            const body = await readJsonBody(req);
            const releaseArchivePath =
              typeof body.releaseArchivePath === 'string' && body.releaseArchivePath.trim()
                ? body.releaseArchivePath.trim()
                : undefined;
            const fetchOfficialRelease = body.fetchOfficialRelease === true;
            const expectedReleaseSha256 =
              typeof body.expectedReleaseSha256 === 'string' && body.expectedReleaseSha256.trim()
                ? body.expectedReleaseSha256.trim()
                : undefined;
            const report = await runtime.reverifyLegacyTrustCredentials({
              ...(releaseArchivePath ? { releaseArchivePath } : {}),
              ...(fetchOfficialRelease ? { fetchOfficialRelease: true } : {}),
              ...(expectedReleaseSha256 ? { expectedReleaseSha256 } : {}),
            });
            if (report.migratedEntrypoints === 0 && report.skippedUnverifiedLegacyEntrypoints > 0) {
              sendJson(res, 403, {
                ok: false,
                code: 'E_ENV_UNTRUSTED_ENTRYPOINT',
                error:
                  '未能通过受信发行材料核验并升级旧版凭据（缺少受信发行归档、归档摘要不受信任或本地代码目录内容已漂移），当前磁盘内容不能自行成为授权依据。',
                report,
              });
              return;
            }
            sendJson(res, 200, {
              ok: true,
              upgraded: report.migratedEntrypoints > 0,
              report,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/apply`) {
            const body = await readJsonBody(req);
            const inlineReleaseArchivePath =
              typeof body.releaseArchivePath === 'string' && body.releaseArchivePath.trim()
                ? body.releaseArchivePath.trim()
                : undefined;
            const inlineFetchOfficialRelease = body.fetchOfficialRelease === true;
            const inlineExpectedReleaseSha256 =
              typeof body.expectedReleaseSha256 === 'string' && body.expectedReleaseSha256.trim()
                ? body.expectedReleaseSha256.trim()
                : undefined;
            if (inlineReleaseArchivePath || inlineFetchOfficialRelease) {
              await runtime.reverifyLegacyTrustCredentials({
                ...(inlineReleaseArchivePath ? { releaseArchivePath: inlineReleaseArchivePath } : {}),
                ...(inlineFetchOfficialRelease ? { fetchOfficialRelease: true } : {}),
                ...(inlineExpectedReleaseSha256
                  ? { expectedReleaseSha256: inlineExpectedReleaseSha256 }
                  : {}),
              });
            }
            const patch: RuntimeEnvOverrides = {
              ...(body.simulatorMode === 'disabled' || body.simulatorMode === 'rx9070xt_twin'
                ? { simulatorMode: body.simulatorMode }
                : {}),
              ...(typeof body.comfyInstallDir === 'string'
                ? { comfyInstallDir: body.comfyInstallDir.trim() }
                : {}),
              ...(typeof body.comfySharedDir === 'string'
                ? { comfySharedDir: body.comfySharedDir.trim() }
                : {}),
              ...(typeof body.pythonExecPath === 'string'
                ? { pythonExecPath: body.pythonExecPath.trim() }
                : {}),
              ...(body.hardwareProfile === 'auto' ||
              body.hardwareProfile === 'cuda_nvidia' ||
              body.hardwareProfile === 'rocm_rx9070xt'
                ? { hardwareProfile: body.hardwareProfile }
                : {}),
              ...(typeof body.comfyBaseUrl === 'string' && body.comfyBaseUrl.trim()
                ? { comfyBaseUrl: body.comfyBaseUrl.trim() }
                : {}),
              ...(body.allowRemoteComfyBaseUrl === true
                ? { allowRemoteComfyBaseUrl: true }
                : {}),
            };
            const applied = runtime.applyEnvironmentOverridesWithCatalog
              ? await runtime.applyEnvironmentOverridesWithCatalog(patch)
              : { report: await runtime.applyEnvironmentOverrides(patch) };
            const packs =
              applied.curatedPacks ??
              (
                await runtime.bootstrapProvisioner.getHydratedCatalog({
                  targetAssetRoot: applied.report.primaryAssetRoot,
                })
              ).packs;
            sendJson(res, 200, {
              ok: true,
              report: applied.report,
              health: buildHealthSnapshot(),
              curatedPacks: packs,
              workspace: activeWorkspace,
              workspaceRevision,
              gateMode: activeWorkspace.gateMode,
            });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/env/bootstrap/catalog`) {
            const selectedRaw = urlObj.searchParams.get('selected') ?? '';
            const selectedIds = selectedRaw
              .split(',')
              .map((s) => s.trim())
              .filter(isBootstrapModelPackId);
            const targetAssetRoot = urlObj.searchParams.get('targetAssetRoot')?.trim() ?? '';
            const catalogData = await runtime.bootstrapProvisioner.getHydratedCatalog({
              ...(selectedIds.length > 0 ? { selectedPackIds: selectedIds } : {}),
              ...(targetAssetRoot ? { targetAssetRoot } : {}),
            });
            sendJson(res, 200, {
              ok: true,
              gpu: catalogData.gpu,
              packs: catalogData.packs,
              job: runtime.bootstrapProvisioner.getActiveJob(),
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/bootstrap/prepare`) {
            const body = await readJsonBody(req);
            const mode =
              body.mode === 'models_only' ? 'models_only' : 'full_engine_and_models';
            const targetRootDir =
              typeof body.targetRootDir === 'string' ? body.targetRootDir.trim() : undefined;
            const hardwareProfile =
              body.hardwareProfile === 'cuda_nvidia' || body.hardwareProfile === 'rocm_rx9070xt'
                ? body.hardwareProfile
                : undefined;
            const selectedPacks: BootstrapModelPackId[] = Array.isArray(body.selectedPacks)
              ? body.selectedPacks.filter(isBootstrapModelPackId)
              : [];
            const job = await runtime.bootstrapProvisioner.preparePlan({
              mode,
              ...(targetRootDir ? { targetRootDir } : {}),
              ...(hardwareProfile ? { hardwareProfile } : {}),
              selectedPacks,
              origin: 'ui',
            });
            sendJson(res, 200, { ok: true, job });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/bootstrap/claim`) {
            const body = await readJsonBody(req);
            const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
            const claimed = runtime.bootstrapProvisioner.claimConfirmationToken(planId);
            sendJson(res, 200, { ok: true, ...claimed });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/bootstrap/start`) {
            const body = await readJsonBody(req);
            const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
            const confirmationToken =
              typeof body.confirmationToken === 'string' ? body.confirmationToken.trim() : '';
            const userConfirmed = body.userConfirmed === true;
            const job = await runtime.bootstrapProvisioner.startApprovedBootstrap({
              planId,
              confirmationToken,
              userConfirmed,
            });
            sendJson(res, 200, { ok: true, job });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/bootstrap/cancel`) {
            const job = await runtime.bootstrapProvisioner.cancelActiveBootstrap();
            sendJson(res, 200, { ok: true, job });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/bootstrap/use-pack`) {
            const body = await readJsonBody(req);
            if (!isBootstrapModelPackId(body.packId)) {
              sendJson(res, 400, { ok: false, error: 'Invalid base model packId' });
              return;
            }
            const revBeforePack = workspaceRevision;
            const epochBeforePack = gateModeEpoch;
            const packCandidate = runtime.bootstrapProvisioner.applyInstalledPackToWorkspace(
              activeWorkspace,
              body.packId,
            );
            const hostCompiled = await compileWorkspaceOnHost(packCandidate, {
              route: 'bootstrap_use_pack',
            });
            if (workspaceRevision !== revBeforePack || gateModeEpoch !== epochBeforePack) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '切换底座期间工作区或门禁已更新，已拒绝旧画布覆盖',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
            const committedAst = activeWorkspace;
            broadcastSse('workspace_updated', {
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
              source: 'http_api',
              actionSummaryZh: `已切换画布底座为「${body.packId}」`,
            });
            sendJson(res, 200, {
              ok: true,
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/env/nodes/list`) {
            const nodes = await runtime.customNodeManager.listNodes();
            sendJson(res, 200, {
              ok: true,
              nodes,
              job: runtime.customNodeManager.getActiveJob(),
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/nodes/prepare`) {
            const body = await readJsonBody(req);
            const selectedNodes = Array.isArray(body.selectedNodes) ? body.selectedNodes : [];
            const job = await runtime.customNodeManager.prepareInstall({
              selectedNodes,
              origin: 'ui',
            });
            sendJson(res, 200, { ok: true, job });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/nodes/claim`) {
            const body = await readJsonBody(req);
            const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : '';
            const claimed = runtime.customNodeManager.claimConfirmationToken(ticketId);
            sendJson(res, 200, { ok: true, ...claimed });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/nodes/install`) {
            const body = await readJsonBody(req);
            const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : '';
            const confirmationToken =
              typeof body.confirmationToken === 'string' ? body.confirmationToken.trim() : '';
            const userConfirmed = body.userConfirmed === true;
            const job = await runtime.customNodeManager.startApprovedInstall({
              ticketId,
              confirmationToken,
              userConfirmed,
            });
            const nodes = await runtime.customNodeManager.listNodes();
            const revBeforeNodeCompile = workspaceRevision;
            const epochBeforeNodeCompile = gateModeEpoch;
            const hostCompiled = await compileWorkspaceOnHost(activeWorkspace, {
              route: 'nodes_install',
            });
            if (
              workspaceRevision === revBeforeNodeCompile &&
              gateModeEpoch === epochBeforeNodeCompile
            ) {
              const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
              const committedAst = activeWorkspace;
              broadcastSse('workspace_updated', {
                workspace: committedAst,
                workspaceRevision: nextRev,
                gateMode: committedAst.gateMode,
                compiled: hostCompiled.compiled,
              });
              sendJson(res, 200, {
                ok: true,
                job,
                nodes,
                workspace: committedAst,
                workspaceRevision: nextRev,
                compiled: hostCompiled.compiled,
              });
              return;
            }
            sendJson(res, 200, {
              ok: true,
              job,
              nodes,
              workspace: activeWorkspace,
              workspaceRevision,
              compiled: compileWorkspaceAst(activeWorkspace),
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/nodes/recover`) {
            const body = await readJsonBody(req);
            const result = await runtime.customNodeManager.retryRollbackRecovery({
              jobId: typeof body.jobId === 'string' ? body.jobId : '',
            });
            sendJson(res, 200, { ok: true, ...result, job: runtime.customNodeManager.getActiveJob() });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/nodes/toggle`) {
            const body = await readJsonBody(req);
            const nodes = await runtime.customNodeManager.toggleNode({
              nodeId: body.nodeId,
              enabled: body.enabled === true,
            });
            const revBeforeToggleCompile = workspaceRevision;
            const epochBeforeToggleCompile = gateModeEpoch;
            const hostCompiled = await compileWorkspaceOnHost(activeWorkspace, {
              route: 'nodes_toggle',
            });
            if (
              workspaceRevision === revBeforeToggleCompile &&
              gateModeEpoch === epochBeforeToggleCompile
            ) {
              const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
              const committedAst = activeWorkspace;
              broadcastSse('workspace_updated', {
                workspace: committedAst,
                workspaceRevision: nextRev,
                gateMode: committedAst.gateMode,
                compiled: hostCompiled.compiled,
              });
              sendJson(res, 200, {
                ok: true,
                nodes,
                workspace: committedAst,
                workspaceRevision: nextRev,
                compiled: hostCompiled.compiled,
              });
              return;
            }
            sendJson(res, 200, {
              ok: true,
              nodes,
              workspace: activeWorkspace,
              workspaceRevision,
              compiled: compileWorkspaceAst(activeWorkspace),
            });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/env/twin-profiles/list`) {
            sendJson(res, 200, {
              ok: true,
              ...runtime.getTwinProfiles(),
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/twin-profiles/select`) {
            const body = await readJsonBody(req);
            const profileId =
              typeof body.profileId === 'string' ? body.profileId.trim() : '';
            const report = await runtime.selectTwinProfile(profileId);
            detectedGpuSnapshot = report.detectedGpu;
            const { packs } = await runtime.bootstrapProvisioner.getHydratedCatalog({
              targetAssetRoot: report.primaryAssetRoot,
            });
            sendJson(res, 200, {
              ok: true,
              ...runtime.getTwinProfiles(),
              report,
              curatedPacks: packs,
              health: buildHealthSnapshot(),
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/twin-profiles/save`) {
            const body = await readJsonBody(req);
            const archFamily = isGpuArchitectureFamily(body.archFamily)
              ? body.archFamily
              : undefined;
            const saved = await runtime.saveCustomTwinProfile({
              ...(typeof body.profileId === 'string' ? { profileId: body.profileId } : {}),
              labelZh: typeof body.labelZh === 'string' ? body.labelZh : '',
              ...(typeof body.summaryZh === 'string' ? { summaryZh: body.summaryZh } : {}),
              vendor:
                body.vendor === 'amd' || body.vendor === 'intel_or_igpu'
                  ? body.vendor
                  : 'nvidia',
              ...(archFamily ? { archFamily } : {}),
              modelName: typeof body.modelName === 'string' ? body.modelName : '',
              vramGb: Number(body.vramGb ?? 8),
              ...(body.ramGb !== undefined ? { ramGb: Number(body.ramGb) } : {}),
              ...(body.pagefileGb !== undefined ? { pagefileGb: Number(body.pagefileGb) } : {}),
              ...(body.isBlackwellSm120 === true ? { isBlackwellSm120: true } : {}),
              ...(body.isRdna3Or4 === true ? { isRdna3Or4: true } : {}),
              ...(typeof body.hipTileCrashStrict === 'boolean'
                ? { hipTileCrashStrict: body.hipTileCrashStrict }
                : {}),
            });
            detectedGpuSnapshot = saved.report.detectedGpu;
            const { packs } = await runtime.bootstrapProvisioner.getHydratedCatalog({
              targetAssetRoot: saved.report.primaryAssetRoot,
            });
            sendJson(res, 200, {
              ok: true,
              created: saved.created,
              profiles: saved.profiles,
              activeProfileId: saved.created.profileId,
              report: saved.report,
              curatedPacks: packs,
              health: buildHealthSnapshot(),
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/env/twin-profiles/delete`) {
            const body = await readJsonBody(req);
            const profileId =
              typeof body.profileId === 'string' ? body.profileId.trim() : '';
            const deleted = await runtime.deleteCustomTwinProfile(profileId);
            detectedGpuSnapshot = deleted.report.detectedGpu;
            const { packs } = await runtime.bootstrapProvisioner.getHydratedCatalog({
              targetAssetRoot: deleted.report.primaryAssetRoot,
            });
            sendJson(res, 200, {
              ok: true,
              ...deleted,
              curatedPacks: packs,
              health: buildHealthSnapshot(),
            });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/lora/probe`) {
            const domesticOnly = urlObj.searchParams.get('domesticOnly') === 'true';
            const proxyProbe = await runtime.loraHub.probeConnectivity({ domesticOnly });
            sendJson(res, 200, { ok: true, proxyProbe });
            return;
          }

          if (method === 'GET' && pathname === API_PREFIX + '/api/lora/trending') {
            const q = urlObj.searchParams;
            const arch = q.get('arch');
            const category = q.get('category');
            const feed = await runtime.loraHub.getTrendingFeed({
              arch: arch === 'krea2' || arch === 'illustrious' ? arch : 'universal',
              category: category === 'character' || category === 'style' ? category : 'all',
              domesticOnly: q.get('domesticOnly') === 'true', forceRefresh: q.get('refresh') === 'true',
            });
            sendJson(res, 200, { ok: true, ...feed });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/lora/search`) {
            const body = await readJsonBody(req);
            const query = typeof body.query === 'string' ? body.query.trim() : '';
            const arch: ModelArch =
              body.arch === 'krea2' || body.arch === 'illustrious' ? body.arch : 'universal';
            const domesticOnly = body.domesticOnly === true;
            const limitPerSource =
              typeof body.limitPerSource === 'number' && Number.isFinite(body.limitPerSource)
                ? body.limitPerSource
                : undefined;

            const result = await runtime.loraHub.search({
              query,
              arch,
              domesticOnly,
              origin: 'ui',
              ...(limitPerSource !== undefined ? { limitPerSource } : {}),
            });
            broadcastSse('lora_candidates', result);
            sendJson(res, 200, { ok: true, ...result });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/lora/download`) {
            const body = await readJsonBody(req);
            const candidateId = typeof body.candidateId === 'string' ? body.candidateId.trim() : '';
            const confirmationToken =
              typeof body.confirmationToken === 'string' ? body.confirmationToken.trim() : '';
            const userConfirmed = body.userConfirmed === true;
            const mountToCanvas = body.mountToCanvas !== false;
            const strengthModel =
              typeof body.strengthModel === 'number' && Number.isFinite(body.strengthModel)
                ? body.strengthModel
                : undefined;
            const strengthClip =
              typeof body.strengthClip === 'number' && Number.isFinite(body.strengthClip)
                ? body.strengthClip
                : undefined;

            if (!candidateId) {
              sendJson(res, 400, { ok: false, error: 'candidateId is required' });
              return;
            }

            const downloaded = await runtime.loraHub.downloadConfirmedCandidate({
              candidateId,
              confirmationToken,
              userConfirmed,
              mountToCanvas,
              ...(strengthModel !== undefined ? { strengthModel } : {}),
              ...(strengthClip !== undefined ? { strengthClip } : {}),
            });

            let mountedToCanvas = false;
            let mountedBlockId: string | undefined;
            let mountRejectedReasonZh: string | undefined;
            let updatedWorkspace: ScratchWorkspaceAst | undefined;
            let updatedCompiled: ReturnType<typeof compileWorkspaceAst> | undefined;

            if (mountToCanvas) {
              const mounted = mountLoraIntoWorkspace(activeWorkspace, {
                loraName: downloaded.relativeLoraPath,
                arch: downloaded.candidate.arch,
                triggerWords: downloaded.candidate.triggerWords,
                ...(strengthModel !== undefined ? { strengthModel } : {}),
                ...(strengthClip !== undefined ? { strengthClip } : {}),
              });
              if (mounted.mounted) {
                const nextRev = schedulePersistWorkspace(mounted.workspace);
                const committedAst = activeWorkspace;
                mountedToCanvas = true;
                mountedBlockId = mounted.blockId;
                updatedWorkspace = committedAst;
                updatedCompiled = mounted.compiled;
                broadcastSse('workspace_updated', {
                  workspace: committedAst,
                  workspaceRevision: nextRev,
                  gateMode: committedAst.gateMode,
                  compiled: updatedCompiled,
                  source: 'http_api',
                  changedBlockIds: [mounted.blockId],
                  actionSummaryZh: `已下载并回挂 LoRA「${downloaded.candidate.title}」`,
                });
              } else {
                mountRejectedReasonZh = mounted.reasonZh;
              }
            }

            const { candidate: _candidate, ...publicDownload } = downloaded;
            sendJson(res, 200, {
              ...publicDownload,
              mountedToCanvas,
              ...(mountedBlockId ? { mountedBlockId } : {}),
              ...(mountRejectedReasonZh ? { mountRejectedReasonZh } : {}),
              ...(updatedWorkspace ? { workspace: updatedWorkspace, workspaceRevision } : {}),
              ...(updatedCompiled ? { compiled: updatedCompiled } : {}),
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/lora/mount`) {
            const body = await readJsonBody(req);
            const loraName = typeof body.loraName === 'string' ? body.loraName.trim() : '';
            const arch: ModelArch =
              body.arch === 'krea2' || body.arch === 'illustrious' ? body.arch : 'universal';
            const triggerWords = Array.isArray(body.triggerWords)
              ? body.triggerWords.filter((item): item is string => typeof item === 'string')
              : [];
            const strengthModel =
              typeof body.strengthModel === 'number' && Number.isFinite(body.strengthModel)
                ? body.strengthModel
                : undefined;

            const mounted = mountLoraIntoWorkspace(activeWorkspace, {
              loraName,
              arch,
              triggerWords,
              ...(strengthModel !== undefined ? { strengthModel } : {}),
            });
            if (!mounted.mounted) {
              sendJson(res, 422, { ok: false, error: mounted.reasonZh });
              return;
            }
            const nextRev = schedulePersistWorkspace(mounted.workspace);
            const committedAst = activeWorkspace;
            broadcastSse('workspace_updated', {
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: mounted.compiled,
              source: 'http_api',
              changedBlockIds: [mounted.blockId],
              actionSummaryZh: `已挂载本地 LoRA「${loraName}」`,
            });
            sendJson(res, 200, {
              ok: true,
              blockId: mounted.blockId,
              workspace: committedAst,
              workspaceRevision: nextRev,
              compiled: mounted.compiled,
            });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/lora/cover`) {
            const candidateId = urlObj.searchParams.get('candidateId')?.trim() ?? '';
            if (!candidateId) {
              sendJson(res, 400, { ok: false, error: 'candidateId is required' });
              return;
            }
            const cover = await runtime.loraHub.fetchCandidateCover(candidateId);
            if (!cover) {
              sendJson(res, 404, { ok: false, error: 'LoRA cover image unavailable' });
              return;
            }
            res.statusCode = 200;
            res.setHeader('content-type', cover.contentType);
            res.setHeader('content-length', String(cover.bytes.length));
            res.setHeader('cache-control', 'private, max-age=300');
            for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) {
              res.setHeader(k, v);
            }
            res.end(cover.bytes);
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/training/state`) {
            const requestedSessionId = urlObj.searchParams.get('sessionId')?.trim();
            const session = requestedSessionId
              ? runtime.trainerHub.getSession(requestedSessionId)
              : runtime.trainerHub.getActiveSession();
            sendJson(res, 200, {
              ok: true,
              session,
              localRiskBaseline: {
                krea2: evaluateLocalHardwareRiskPrecheck({ baseArch: 'krea2', loraRank: 16 }),
                illustrious: evaluateLocalHardwareRiskPrecheck({
                  baseArch: 'illustrious',
                  loraRank: 16,
                }),
              },
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/training/session`) {
            const body = await readJsonBody(req);
            const session = runtime.trainerHub.createOrUpdateSession({
              ...(typeof body.sessionId === 'string' && body.sessionId.trim()
                ? { sessionId: body.sessionId.trim() }
                : {}),
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(body.baseArch === 'krea2' || body.baseArch === 'illustrious'
                ? { baseArch: body.baseArch }
                : {}),
              ...(typeof body.triggerWord === 'string' ? { triggerWord: body.triggerWord } : {}),
              ...(typeof body.loraSlug === 'string' ? { loraSlug: body.loraSlug } : {}),
              ...(body.targetMode === 'cloud_ai_toolkit' ||
              body.targetMode === 'local_rocm_reserved'
                ? { targetMode: body.targetMode }
                : {}),
              ...(body.cloudProviderId === 'runpod' ||
              body.cloudProviderId === 'autodl' ||
              body.cloudProviderId === 'modal' ||
              body.cloudProviderId === 'custom_worker'
                ? { cloudProviderId: body.cloudProviderId }
                : {}),
              ...(typeof body.customWorkerUrl === 'string'
                ? { customWorkerUrl: body.customWorkerUrl }
                : {}),
              ...(typeof body.steps === 'number' && Number.isFinite(body.steps)
                ? { steps: body.steps }
                : {}),
              ...(typeof body.loraRank === 'number' && Number.isFinite(body.loraRank)
                ? { loraRank: body.loraRank }
                : {}),
              ...(typeof body.learningRate === 'number' && Number.isFinite(body.learningRate)
                ? { learningRate: body.learningRate }
                : {}),
              origin: 'ui',
            });
            sendJson(res, 200, { ok: true, session });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/training/dataset/import`) {
            const body = await readJsonBody(req, 16 * 1024 * 1024);
            const mode =
              body.mode === 'local_drop' ||
              body.mode === 'local_folder' ||
              body.mode === 'ai_web_ref' ||
              body.mode === 'local_synth_multiview'
                ? body.mode
                : null;
            if (!mode) {
              sendJson(res, 400, { ok: false, error: 'Unsupported dataset import mode' });
              return;
            }
            const files: LocalDroppedImageInput[] | undefined = Array.isArray(body.files)
              ? body.files
                  .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
                  .map((item) => ({
                    filename: typeof item.filename === 'string' ? item.filename : 'image.png',
                    ...(typeof item.dataUrl === 'string' ? { dataUrl: item.dataUrl } : {}),
                    ...(typeof item.base64 === 'string' ? { base64: item.base64 } : {}),
                    ...(typeof item.caption === 'string' ? { caption: item.caption } : {}),
                  }))
              : undefined;

            const result = await runtime.trainerHub.importDatasetImages({
              ...(typeof body.sessionId === 'string' && body.sessionId.trim()
                ? { sessionId: body.sessionId.trim() }
                : {}),
              mode,
              ...(files ? { files } : {}),
              ...(typeof body.folderPath === 'string' ? { folderPath: body.folderPath } : {}),
              ...(typeof body.query === 'string' ? { query: body.query } : {}),
              ...(typeof body.count === 'number' && Number.isFinite(body.count)
                ? { count: body.count }
                : {}),
            });
            sendJson(res, 200, { ok: true, ...result });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/training/dataset/curate`) {
            const body = await readJsonBody(req);
            const action =
              body.action === 'toggle_include' ||
              body.action === 'update_caption' ||
              body.action === 'remove_image' ||
              body.action === 'include_all' ||
              body.action === 'batch_sync_trigger'
                ? body.action
                : null;
            if (!action) {
              sendJson(res, 400, { ok: false, error: 'Unsupported curation action' });
              return;
            }
            const session = await runtime.trainerHub.curateDataset({
              ...(typeof body.sessionId === 'string' && body.sessionId.trim()
                ? { sessionId: body.sessionId.trim() }
                : {}),
              action,
              ...(typeof body.imageId === 'string' ? { imageId: body.imageId } : {}),
              ...(typeof body.included === 'boolean' ? { included: body.included } : {}),
              ...(typeof body.caption === 'string' ? { caption: body.caption } : {}),
              ...(typeof body.captionVerified === 'boolean'
                ? { captionVerified: body.captionVerified }
                : {}),
            });
            sendJson(res, 200, { ok: true, session });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/training/dataset/confirm`) {
            const body = await readJsonBody(req);
            const session = await runtime.trainerHub.confirmDatasetGrid(
              typeof body.sessionId === 'string' && body.sessionId.trim()
                ? body.sessionId.trim()
                : undefined,
            );
            sendJson(res, 200, { ok: true, session });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/training/image`) {
            const sessionId = urlObj.searchParams.get('sessionId')?.trim() ?? '';
            const imageId = urlObj.searchParams.get('imageId')?.trim() ?? '';
            if (!sessionId || !imageId) {
              sendJson(res, 400, { ok: false, error: 'sessionId and imageId are required' });
              return;
            }
            const image = await runtime.trainerHub.readStagedImage(sessionId, imageId);
            if (!image) {
              sendJson(res, 404, { ok: false, error: 'Training dataset image not found' });
              return;
            }
            res.statusCode = 200;
            res.setHeader('content-type', image.contentType);
            res.setHeader('content-length', String(image.bytes.length));
            res.setHeader('cache-control', 'private, max-age=120');
            for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) {
              res.setHeader(k, v);
            }
            res.end(image.bytes);
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/training/approve`) {
            const body = await readJsonBody(req);
            const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : '';
            const confirmationToken =
              typeof body.confirmationToken === 'string' ? body.confirmationToken.trim() : '';
            const session = await runtime.trainerHub.approveAndStartTraining({
              ...(typeof body.sessionId === 'string' && body.sessionId.trim()
                ? { sessionId: body.sessionId.trim() }
                : {}),
              ticketId,
              confirmationToken,
              userApproved: body.userApproved === true,
              acknowledgedLocalRisk: body.acknowledgedLocalRisk === true,
              workspaceGateMode: activeWorkspace.gateMode,
            });
            sendJson(res, 200, { ok: true, session });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/training/cancel`) {
            const body = await readJsonBody(req);
            const session = await runtime.trainerHub.cancelTraining(
              typeof body.sessionId === 'string' && body.sessionId.trim()
                ? body.sessionId.trim()
                : undefined,
            );
            if (session.status === 'cancelling' && session.errorZh) {
              sendJson(res, 502, {
                ok: false,
                code: 'REMOTE_CANCEL_FAILED',
                error: session.errorZh,
                session,
              });
              return;
            }
            if (session.status === 'cancelling') {
              sendJson(res, 202, { ok: true, session });
              return;
            }
            sendJson(res, 200, { ok: true, session });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/training/verify-canvas`) {
            const body = await readJsonBody(req);
            const strengthModel =
              typeof body.strengthModel === 'number' && Number.isFinite(body.strengthModel)
                ? body.strengthModel
                : undefined;
            const built = runtime.trainerHub.buildVerificationCanvasForSession({
              ...(typeof body.sessionId === 'string' && body.sessionId.trim()
                ? { sessionId: body.sessionId.trim() }
                : {}),
              currentGateMode: activeWorkspace.gateMode,
              ...(strengthModel !== undefined ? { strengthModel } : {}),
            });
            const nextRev = schedulePersistWorkspace(built.workspace);
            const committedAst = activeWorkspace;
            broadcastSse('workspace_updated', {
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: built.compiled,
              source: 'http_api',
              changedBlockIds: [built.mountedBlockId, built.promptBlockId].filter(Boolean),
              actionSummaryZh: built.summaryZh,
            });
            sendJson(res, 200, {
              ok: true,
              sessionId: built.session.sessionId,
              session: built.session,
              relativeLoraPath: built.relativeLoraPath,
              triggerWord: built.triggerWord,
              baseArch: built.baseArch,
              mountedBlockId: built.mountedBlockId,
              promptBlockId: built.promptBlockId,
              workspace: committedAst,
              workspaceRevision: nextRev,
              compiled: built.compiled,
              summaryZh: built.summaryZh,
            });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/queue`) {
            sendJson(res, 200, {
              ok: true,
              backendState: runtime.processManager.state,
              belowNormalApplied: runtime.processManager.belowNormalApplied,
              queueDepth: runtime.queueScheduler.getQueueDepth(),
              idleQueueDepth: runtime.queueScheduler.getIdleQueueDepth(),
              jobs: runtime.queueScheduler.getJobsSnapshot(),
              recoveryOffers: runtime.queueScheduler.getRecoveryOffersSnapshot(),
              idleState: runtime.queueScheduler.getIdlePolicyState(),
              purgeCount: runtime.queueScheduler.getPurgeCount(),
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/queue/submit`) {
            if (envSwitchInProgress) {
              throw new EnvSecurityError(
                'E_ENV_BUSY_QUEUE',
                409,
                'ComfyUI 环境配置正在切换中，暂时拒绝新出图入队；请等待环境切换完成后再试。',
              );
            }
            const body = await readJsonBody(req);
            const workspace = isScratchWorkspaceCandidate(body.workspace)
              ? body.workspace
              : activeWorkspace;
            const targetQueue: QueueLane = body.targetQueue === 'idle' ? 'idle' : 'normal';
            const seedOverride =
              typeof body.seedOverride === 'number' && Number.isFinite(body.seedOverride)
                ? body.seedOverride
                : undefined;
            const userApproved = body.userApproved === true;

            const hostPrepared = await compileWorkspaceOnHost(workspace, {
              ...(seedOverride !== undefined ? { seedOverride } : {}),
            });
            const result = runtime.queueScheduler.submitWorkspace({
              workspace: hostPrepared.workspace,
              targetQueue,
              userApproved,
              ...(seedOverride !== undefined ? { seedOverride } : {}),
              ...(hostPrepared.measuredMasks
                ? {
                    measuredMasks: hostPrepared.measuredMasks,
                    requireHostMaskMeasurement: true,
                  }
                : {}),
              ...(hostPrepared.measuredInputImages
                ? {
                    measuredInputImages: hostPrepared.measuredInputImages,
                    requireHostMaskMeasurement: true,
                  }
                : {}),
            });

            if (!result.accepted) {
              if (result.status === 'awaiting_user_approval') {
                sendJson(res, 202, { ok: true, ...result });
                return;
              }
              sendJson(res, 422, {
                ok: false,
                ...result,
                error: result.compiled.summaryZh,
              });
              return;
            }

            sendJson(res, 200, { ok: true, ...result });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/queue/retry-deadlock`) {
            const body = await readJsonBody(req);
            if (typeof body.jobId !== 'string' || !body.jobId.trim()) {
              sendJson(res, 400, { ok: false, error: 'jobId is required' });
              return;
            }
            const seed =
              typeof body.seed === 'number' && Number.isFinite(body.seed) ? body.seed : undefined;
            const tier = isHardwareTierId(body.tier) ? body.tier : undefined;
            const targetQueue: QueueLane | undefined =
              body.targetQueue === 'idle' || body.targetQueue === 'normal'
                ? body.targetQueue
                : undefined;
            const userApproved = body.userApproved === true;

            // R1-08: Obey current canvas gateMode; require explicit userApproved=true in review_first
            const result = runtime.queueScheduler.retryDeadlockedJob(body.jobId, {
              ...(seed !== undefined ? { seed } : {}),
              ...(tier !== undefined ? { tier } : {}),
              ...(targetQueue !== undefined ? { targetQueue } : {}),
              currentGateMode: activeWorkspace.gateMode,
              userApproved,
            });

            if (!result.accepted) {
              if (result.status === 'awaiting_user_approval') {
                sendJson(res, 202, { ok: true, ...result });
                return;
              }
              sendJson(res, 422, { ok: false, ...result });
              return;
            }
            broadcastSse('snapshot', buildSnapshotPayload());
            sendJson(res, 200, { ok: true, ...result });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/queue/cancel`) {
            const body = await readJsonBody(req);
            if (typeof body.jobId !== 'string' || !body.jobId.trim()) {
              sendJson(res, 400, { ok: false, error: 'jobId is required' });
              return;
            }
            const job = await runtime.queueScheduler.cancelJob(body.jobId);
            if (!job) {
              sendJson(res, 404, { ok: false, error: `Job not found: ${body.jobId}` });
              return;
            }
            sendJson(res, 200, { ok: true, job });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/queue/free`) {
            const purge = await runtime.queueScheduler.purgeNow('manual');
            sendJson(res, 200, { ok: true, purge });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/queue/idle-config`) {
            const body = await readJsonBody(req);
            if (body.userReturned === true) {
              const idleState = runtime.queueScheduler.reportUserReturn();
              sendJson(res, 200, { ok: true, idleState });
              return;
            }
            const idleState = runtime.queueScheduler.updateIdlePolicy({
              ...(typeof body.awayModeEnabled === 'boolean'
                ? { awayModeEnabled: body.awayModeEnabled }
                : {}),
              ...(typeof body.autoIdleDetectionEnabled === 'boolean'
                ? { autoIdleDetectionEnabled: body.autoIdleDetectionEnabled }
                : {}),
              ...(typeof body.systemIdleThresholdMs === 'number' &&
              Number.isFinite(body.systemIdleThresholdMs)
                ? { systemIdleThresholdMs: body.systemIdleThresholdMs }
                : {}),
              ...(typeof body.pauseOnUserReturn === 'boolean'
                ? { pauseOnUserReturn: body.pauseOnUserReturn }
                : {}),
            });
            sendJson(res, 200, { ok: true, idleState });
            return;
          }

          /* ------------------------------------------------------------------ */
          /* T016: Serial Safe Seed N-Draw & X/Y Parameter Grid Studio Routes   */
          /* ------------------------------------------------------------------ */
          if (method === 'GET' && pathname === `${API_PREFIX}/api/sweep/status`) {
            sendJson(res, 200, {
              ok: true,
              sweep: batchSweepManager.getActiveSweep(),
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/sweep/preview`) {
            const body = await readJsonBody(req);
            const planReq = parseBatchSweepRequestBody(body);
            const targetWorkspace = planReq.workspace ?? activeWorkspace;
            const preview = await batchSweepManager.previewSweep(planReq, targetWorkspace);
            sendJson(res, 200, {
              ok: true,
              preview,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/sweep/start`) {
            const body = await readJsonBody(req);
            const sweepId =
              typeof body.sweepId === 'string' && body.sweepId.trim()
                ? body.sweepId.trim()
                : undefined;
            const userApproved = body.userApproved === true;
            const hasExplicitPlan = body.mode !== undefined;
            const planReq = hasExplicitPlan ? parseBatchSweepRequestBody(body) : undefined;

            const result = await batchSweepManager.startSweep({
              ...(planReq ? { request: planReq } : {}),
              ...(sweepId ? { sweepId } : {}),
              baseWorkspace: planReq?.workspace ?? activeWorkspace,
              userApproved,
              origin: 'ui',
            });

            if (!result.accepted) {
              if (result.status === 'draft_awaiting_approval') {
                sendJson(res, 202, {
                  ok: true,
                  status: result.status,
                  sweep: result.sweep,
                  preview: result.preview,
                });
                return;
              }
              sendJson(res, 422, {
                ok: false,
                status: result.status,
                preview: result.preview,
                error: result.errorZh,
              });
              return;
            }

            sendJson(res, 200, {
              ok: true,
              status: result.status,
              sweep: result.sweep,
              preview: result.preview,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/sweep/cancel`) {
            const body = await readJsonBody(req);
            const sweepId =
              typeof body.sweepId === 'string' && body.sweepId.trim()
                ? body.sweepId.trim()
                : undefined;
            const sweep = await batchSweepManager.cancelSweep(sweepId);
            sendJson(res, 200, {
              ok: true,
              sweep,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/sweep/apply-cell`) {
            const body = await readJsonBody(req);
            const rawCellIdx = body.cellIndex;
            if (typeof rawCellIdx !== 'number' || !Number.isFinite(rawCellIdx) || rawCellIdx < 0) {
              sendJson(res, 400, {
                ok: false,
                error: 'cellIndex must be a non-negative integer',
              });
              return;
            }
            const sweepId =
              typeof body.sweepId === 'string' && body.sweepId.trim()
                ? body.sweepId.trim()
                : undefined;
            const applied = batchSweepManager.getCellWorkspaceForApply({
              cellIndex: Math.trunc(rawCellIdx),
              ...(sweepId ? { sweepId } : {}),
            });
            const effShared = runtime.queueScheduler.resolveEffectiveSharedDirSync();
            authoritativeGateMode = 'review_first';
            gateModeEpoch += 1;
            const revBeforeCell = workspaceRevision;
            const epochBeforeCell = gateModeEpoch;
            const candidateApplied = setGateModeOnAst(
              hydrateWorkspaceForInstalledKreaWeights(
                applied.workspace,
                effShared,
                settings.simulatorMode,
              ),
              'review_first',
            );
            const hostCompiled = await compileWorkspaceOnHost(candidateApplied, {
              route: 'batch_apply_cell',
            });
            if (workspaceRevision !== revBeforeCell || gateModeEpoch !== epochBeforeCell) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '采纳批次单格期间工作区已被更新，已保留最新画布',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            const nextRev = schedulePersistWorkspace(
              setGateModeOnAst(hostCompiled.workspace, 'review_first'),
            );
            const committedAst = activeWorkspace;
            broadcastSse('workspace_updated', {
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
              source: 'http_api',
              awaitingUserApproval: true,
              actionSummaryZh: `已采纳批次第 ${applied.cell.cellIndex + 1} 格参数（Seed #${applied.cell.seed}）并保持「先审积木再跑」`,
            });
            sendJson(res, 200, {
              ok: true,
              sweepId: applied.sweepId,
              cellIndex: applied.cell.cellIndex,
              seed: applied.cell.seed,
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/media/resolve-path`) {
            const filename = urlObj.searchParams.get('filename') ?? '';
            const subfolder = urlObj.searchParams.get('subfolder') ?? '';
            const type = (urlObj.searchParams.get('type') ?? 'output').trim().toLowerCase();
            if (
              !filename ||
              filename.includes('..') ||
              filename.includes('/') ||
              filename.includes('\\') ||
              filename.includes('\0') ||
              subfolder.includes('..') ||
              subfolder.includes('\0') ||
              !ALLOWED_MEDIA_TYPES.has(type)
            ) {
              sendJson(res, 400, { ok: false, error: 'Invalid media parameters' });
              return;
            }
            const ext = path.extname(filename).toLowerCase();
            if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
              sendJson(res, 403, {
                ok: false,
                error: `Unsupported media file format (${ext || 'none'}); only raster images are allowed`,
              });
              return;
            }
            if (type === 'gallery') {
              if (subfolder.trim().length > 0) {
                sendJson(res, 400, { ok: false, error: 'Gallery media does not accept subfolder paths' });
                return;
              }
              const galleryMedia = await runtime.galleryLibrary.readGalleryAsset(filename);
              if (!galleryMedia) {
                sendJson(res, 404, { ok: false, error: 'Gallery image not found' });
                return;
              }
              sendJson(res, 200, { ok: true, imagePath: galleryMedia.realPath });
              return;
            }
            const baseDir =
              type === 'input'
                ? path.resolve(runtime.processManager.activeInputDir)
                : path.resolve(runtime.processManager.activeOutputDir);
            const candidatePath = path.resolve(baseDir, subfolder, filename);
            let localMedia: { readonly bytes: Buffer; readonly realPath: string } | null = null;
            try {
              localMedia = await readFileWithinRealRoot(baseDir, candidatePath);
            } catch (err) {
              if (err instanceof PathBoundaryViolationError) {
                sendJson(res, 403, { ok: false, error: err.message });
                return;
              }
              throw err;
            }
            if (!localMedia) {
              sendJson(res, 404, { ok: false, error: 'Media file not found' });
              return;
            }
            if (!sniffSafeRasterImage(localMedia.bytes)) {
              sendJson(res, 415, {
                ok: false,
                error: 'Output file failed raster image magic-byte validation',
              });
              return;
            }
            sendJson(res, 200, { ok: true, imagePath: localMedia.realPath });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/media/view`) {
            const filename = urlObj.searchParams.get('filename') ?? '';
            const subfolder = urlObj.searchParams.get('subfolder') ?? '';
            const type = (urlObj.searchParams.get('type') ?? 'output').trim().toLowerCase();
            if (
              !filename ||
              filename.includes('..') ||
              filename.includes('/') ||
              filename.includes('\\') ||
              filename.includes('\0') ||
              subfolder.includes('..') ||
              subfolder.includes('\0') ||
              !ALLOWED_MEDIA_TYPES.has(type)
            ) {
              sendJson(res, 400, { ok: false, error: 'Invalid media parameters' });
              return;
            }

            const ext = path.extname(filename).toLowerCase();
            if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
              sendJson(res, 403, {
                ok: false,
                error: `Unsupported media file format (${ext || 'none'}); only raster images are allowed`,
              });
              return;
            }

            if (type === 'gallery') {
              if (subfolder.trim().length > 0) {
                sendJson(res, 400, { ok: false, error: 'Gallery media does not accept subfolder paths' });
                return;
              }
              const galleryMedia = await runtime.galleryLibrary.readGalleryAsset(filename);
              if (!galleryMedia) {
                sendJson(res, 404, { ok: false, error: 'Gallery image not found' });
                return;
              }
              res.statusCode = 200;
              res.setHeader('content-type', galleryMedia.mime);
              res.setHeader('content-length', String(galleryMedia.bytes.length));
              res.setHeader('cache-control', 'no-store');
              for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) {
                res.setHeader(k, v);
              }
              res.end(galleryMedia.bytes);
              return;
            }

            const baseDir =
              type === 'input'
                ? path.resolve(runtime.processManager.activeInputDir)
                : path.resolve(runtime.processManager.activeOutputDir);
            const candidatePath = path.resolve(baseDir, subfolder, filename);

            // R1-05: Canonical `realpath` boundary verification (defeats Windows junctions & symlinks!)
            let localMedia: { readonly bytes: Buffer; readonly realPath: string } | null = null;
            try {
              localMedia = await readFileWithinRealRoot(baseDir, candidatePath);
            } catch (err) {
              if (err instanceof PathBoundaryViolationError) {
                sendJson(res, 403, { ok: false, error: err.message });
                return;
              }
              throw err;
            }

            if (localMedia) {
              const sniffed = sniffSafeRasterImage(localMedia.bytes);
              if (!sniffed) {
                sendJson(res, 415, {
                  ok: false,
                  error: 'Output file failed raster image magic-byte validation',
                });
                return;
              }
              res.statusCode = 200;
              res.setHeader('content-type', sniffed.mime);
              res.setHeader('content-length', String(localMedia.bytes.length));
              res.setHeader('cache-control', 'no-store');
              for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) {
                res.setHeader(k, v);
              }
              res.end(localMedia.bytes);
              return;
            }

            if (
              runtime.processManager.state === 'ready_idle' ||
              runtime.processManager.state === 'executing'
            ) {
              try {
                const fetched = await runtime.comfyClient.fetchOutputImage({
                  filename,
                  subfolder,
                  type,
                });
                const sniffed = sniffSafeRasterImage(fetched.bytes);
                if (!sniffed) {
                  sendJson(res, 415, {
                    ok: false,
                    error: 'ComfyUI media response failed raster image magic-byte validation',
                  });
                  return;
                }
                res.statusCode = 200;
                res.setHeader('content-type', sniffed.mime);
                res.setHeader('content-length', String(fetched.bytes.length));
                res.setHeader('cache-control', 'no-store');
                for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) {
                  res.setHeader(k, v);
                }
                res.end(fetched.bytes);
                return;
              } catch {
                // fall through to 404
              }
            }

            sendJson(res, 404, { ok: false, error: 'Output image not found' });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/media/upload-input`) {
            const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
            let rawBytes: Buffer;
            let requestedName = urlObj.searchParams.get('filename') ?? 'reference.png';

            if (contentType.includes('application/json')) {
              const body = await readJsonBody(req, 28 * 1024 * 1024);
              if (typeof body.filename === 'string' && body.filename.trim()) {
                requestedName = body.filename.trim();
              }
              const rawB64 =
                typeof body.dataBase64 === 'string'
                  ? body.dataBase64.trim()
                  : typeof body.dataUrl === 'string'
                    ? body.dataUrl.replace(/^data:[^;]+;base64,/i, '').trim()
                    : '';
              if (!rawB64) {
                sendJson(res, 400, { ok: false, error: 'dataBase64 or dataUrl is required' });
                return;
              }
              rawBytes = Buffer.from(rawB64, 'base64');
            } else {
              const chunks: Buffer[] = [];
              let total = 0;
              for await (const chunk of req) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                total += buf.length;
                if (total > 20 * 1024 * 1024) {
                  sendJson(res, 413, { ok: false, error: 'Input image exceeds 20MB limit' });
                  return;
                }
                chunks.push(buf);
              }
              rawBytes = Buffer.concat(chunks);
            }

            if (rawBytes.length === 0 || rawBytes.length > 20 * 1024 * 1024) {
              sendJson(res, 413, { ok: false, error: 'Input image size must be between 1B and 20MB' });
              return;
            }

            const sniffed = sniffSafeRasterImage(rawBytes);
            if (!sniffed) {
              sendJson(res, 415, {
                ok: false,
                error:
                  '安全拦截：仅允许上传合法完整的 PNG / JPEG / WebP / GIF / AVIF 位图文件（严禁 SVG、HTML 或脚本伪装文件）。',
              });
              return;
            }

            const extMap: Record<string, string> = {
              'image/png': '.png',
              'image/jpeg': '.jpg',
              'image/webp': '.webp',
              'image/gif': '.gif',
              'image/avif': '.avif',
            };
            const canonicalExt = extMap[sniffed.mime] ?? '.png';
            const stemRaw = path
              .basename(requestedName, path.extname(requestedName))
              .replace(/[^a-zA-Z0-9_-]+/g, '_')
              .replace(/^_+|_+$/g, '')
              .slice(0, 36);
            const safeStem = stemRaw.length > 0 ? stemRaw : 'ref';
            const { createHash } = await import('node:crypto');
            const sha8 = createHash('sha256').update(rawBytes).digest('hex').slice(0, 10);
            const safeFilename = `${safeStem}_${sha8}${canonicalExt}`;

            const inputDir = path.resolve(runtime.processManager.activeInputDir);
            const trustedSharedRoot = path.dirname(inputDir);
            const destPath = path.join(inputDir, safeFilename);
            await writeFileAtomicallyWithinRealRoot({
              rootDir: trustedSharedRoot,
              targetPath: destPath,
              data: rawBytes,
            });

            const measured = await measureInputImageFileInInputDir(
              inputDir,
              safeFilename,
              runtime.processManager.activeFrozenInputDir,
            );

            // T015 §11.3: Synchronously inspect PNG alpha mask area ratio & bind frozen mask snapshot
            const pngMaskAnalysis =
              sniffed.mime === 'image/png' ? analyzePngMaskAreaRatio(rawBytes) : null;
            let maskFrozenPath: string | null = null;
            let maskFingerprint: string | null = null;
            if (pngMaskAnalysis?.maskAreaKnown && typeof pngMaskAnalysis.maskAreaRatio === 'number') {
              const measuredMask = await measureMaskFileInInputDir(
                inputDir,
                safeFilename,
                safeFilename,
                runtime.processManager.activeFrozenInputDir,
              );
              maskFrozenPath = measuredMask.frozenRelPath ?? null;
              maskFingerprint = measuredMask.fingerprint || null;
            }

            sendJson(res, 200, {
              ok: true,
              filename: safeFilename,
              relativePath: safeFilename,
              mime: sniffed.mime,
              width: sniffed.width,
              height: sniffed.height,
              sizeBytes: rawBytes.length,
              viewUrl: `comfy-scratch/api/media/view?type=input&filename=${encodeURIComponent(safeFilename)}`,
              frozenRelPath: measured.frozenRelPath ?? null,
              maskAreaKnown: pngMaskAnalysis?.maskAreaKnown ?? false,
              maskAreaRatio:
                pngMaskAnalysis?.maskAreaKnown && typeof pngMaskAnalysis.maskAreaRatio === 'number'
                  ? pngMaskAnalysis.maskAreaRatio
                  : null,
              maskFrozenPath,
              maskFingerprint,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/workflow/inspect`) {
            const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
            let requestedName = urlObj.searchParams.get('filename') ?? 'imported-workflow.json';
            let applyToWorkspace = urlObj.searchParams.get('apply') === 'true';

            const installedCustomNodeIds = await runtime.customNodeManager
              .getEnabledNodeIds()
              .catch(() => []);

            const inflateZlibBytes = (compressed: Uint8Array, maxOutputBytes: number): Uint8Array =>
              inflateSync(Buffer.from(compressed), { maxOutputLength: maxOutputBytes });

            // R2-17: Shared workflow payload byte ceiling across ALL HTTP formats & Agent Tool,
            // while preserving the independent outer HTTP JSON envelope limit (30MB).
            const workflowByteCap = Math.max(
              1,
              runtimeDeps?.maxWorkflowImportBytes ?? MAX_WORKFLOW_IMPORT_BYTES,
            );
            const inspectWorkflowFn = runtimeDeps?.inspectWorkflow ?? inspectAndSanitizeWildWorkflow;

            let report;
            if (contentType.includes('application/json')) {
              const body = await readJsonBody(req, 30 * 1024 * 1024);
              if (typeof body.filename === 'string' && body.filename.trim()) {
                requestedName = body.filename.trim();
              }
              if (body.applyToWorkspace === true) {
                applyToWorkspace = true;
              }

              const rawB64 =
                typeof body.dataBase64 === 'string' && body.dataBase64.trim()
                  ? body.dataBase64.trim()
                  : typeof body.dataUrl === 'string' && body.dataUrl.trim()
                    ? body.dataUrl.replace(/^data:[^;]+;base64,/i, '').trim()
                    : '';

              if (rawB64) {
                const compactB64 = rawB64.replace(/\s+/g, '');
                const maxB64Chars = Math.ceil((workflowByteCap + 3) / 3) * 4 + 4;
                if (compactB64.length > maxB64Chars) {
                  sendJson(res, 413, {
                    ok: false,
                    error: `Workflow payload exceeds ${workflowByteCap} byte limit`,
                  });
                  return;
                }
                const rawBytes = Buffer.from(compactB64, 'base64');
                if (rawBytes.length === 0) {
                  sendJson(res, 400, { ok: false, error: 'Decoded workflow payload is empty' });
                  return;
                }
                if (rawBytes.length > workflowByteCap) {
                  sendJson(res, 413, {
                    ok: false,
                    error: `Workflow payload exceeds ${workflowByteCap} byte limit (${rawBytes.length} bytes)`,
                  });
                  return;
                }
                report = inspectWorkflowFn(
                  { kind: 'bytes', bytes: rawBytes, filename: requestedName },
                  { installedCustomNodeIds, inflateZlibBytes },
                );
              } else if (typeof body.jsonText === 'string' && body.jsonText.trim()) {
                const utf8Bytes = Buffer.byteLength(body.jsonText, 'utf8');
                if (utf8Bytes > workflowByteCap) {
                  sendJson(res, 413, {
                    ok: false,
                    error: `Workflow jsonText exceeds ${workflowByteCap} byte limit (${utf8Bytes} UTF-8 bytes)`,
                  });
                  return;
                }
                report = inspectWorkflowFn(
                  { kind: 'json_text', jsonText: body.jsonText, filename: requestedName },
                  { installedCustomNodeIds, inflateZlibBytes },
                );
              } else if (
                body.workflowJson !== null &&
                typeof body.workflowJson === 'object' &&
                !Array.isArray(body.workflowJson)
              ) {
                const serializedUtf8Bytes = Buffer.byteLength(
                  JSON.stringify(body.workflowJson),
                  'utf8',
                );
                if (serializedUtf8Bytes > workflowByteCap) {
                  sendJson(res, 413, {
                    ok: false,
                    error: `Workflow workflowJson exceeds ${workflowByteCap} byte limit (${serializedUtf8Bytes} UTF-8 bytes)`,
                  });
                  return;
                }
                report = inspectWorkflowFn(
                  {
                    kind: 'json_object',
                    data: body.workflowJson as Record<string, unknown>,
                    filename: requestedName,
                  },
                  { installedCustomNodeIds, inflateZlibBytes },
                );
              } else {
                sendJson(res, 400, {
                  ok: false,
                  error: 'Provide dataBase64, dataUrl, jsonText, or workflowJson to inspect',
                });
                return;
              }
            } else {
              const chunks: Buffer[] = [];
              let total = 0;
              for await (const chunk of req) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                total += buf.length;
                if (total > workflowByteCap) {
                  sendJson(res, 413, {
                    ok: false,
                    error: `Workflow payload exceeds ${workflowByteCap} byte limit`,
                  });
                  return;
                }
                chunks.push(buf);
              }
              const rawBytes = Buffer.concat(chunks);
              if (rawBytes.length === 0) {
                sendJson(res, 400, { ok: false, error: 'Workflow binary payload is empty' });
                return;
              }
              report = inspectWorkflowFn(
                { kind: 'bytes', bytes: rawBytes, filename: requestedName },
                { installedCustomNodeIds, inflateZlibBytes },
              );
            }

            let compiled = null;
            if (applyToWorkspace) {
              const effShared = runtime.queueScheduler.resolveEffectiveSharedDirSync();
              const candidateWorkspace = hydrateWorkspaceForInstalledKreaWeights(
                { ...report.sanitizedWorkspace, gateMode: 'review_first' },
                effShared,
                settings.simulatorMode,
              );
              const candidateCompiled = compileWorkspaceAst(candidateWorkspace, {
                installedCustomNodeIds,
              });
              const applyDecision = canApplySanitizedWorkflow(report, candidateCompiled);
              if (!applyDecision.allowed) {
                sendJson(res, 422, {
                  ok: false,
                  code: 'E_WORKFLOW_SANITIZE_INCOMPLETE',
                  error: applyDecision.reasonZh,
                  appliedToWorkspace: false,
                  report,
                  compiled: candidateCompiled,
                });
                return;
              }
              authoritativeGateMode = 'review_first';
              gateModeEpoch += 1;
              const nextRev = schedulePersistWorkspace(candidateWorkspace);
              const committedAst = activeWorkspace;
              compiled = candidateCompiled;
              broadcastSse('workspace_updated', {
                workspace: committedAst,
                workspaceRevision: nextRev,
                gateMode: committedAst.gateMode,
                compiled,
                source: 'http_api',
                actionSummaryZh: report.headlineZh,
              });
            }

            sendJson(res, 200, {
              ok: true,
              appliedToWorkspace: applyToWorkspace,
              report,
              ...(compiled
                ? { workspace: activeWorkspace, workspaceRevision, compiled }
                : {}),
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/models/verify-gguf`) {
            const body = await readJsonBody(req);
            const rawFilename = typeof body.filename === 'string' ? body.filename : '';
            const safeName = assertSafeGgufFilename(rawFilename, 'GGUF 模型名');
            const allowedSubfolders = new Set(['unet', 'diffusion_models', 'clip', 'text_encoders']);
            const reqSub = typeof body.subfolder === 'string' ? body.subfolder.trim() : '';
            const candidates =
              reqSub && allowedSubfolders.has(reqSub)
                ? [reqSub]
                : ['unet', 'diffusion_models', 'clip', 'text_encoders'];

            const sharedRoot = path.resolve(runtime.queueScheduler.resolveEffectiveSharedDirSync());
            const modelsRoot = path.join(sharedRoot, 'models');
            let verifiedMeta = null;
            let resolvedSubfolder: string | null = null;
            for (const sub of candidates) {
              const candidatePath = path.join(modelsRoot, sub, safeName);
              if (!isPathInsideRoot(sharedRoot, candidatePath)) {
                sendJson(res, 403, { ok: false, error: 'GGUF path boundary violation' });
                return;
              }
              const meta = await verifyGgufFileWithinRealRoot(sharedRoot, candidatePath);
              if (meta) {
                verifiedMeta = meta;
                resolvedSubfolder = sub;
                break;
              }
            }

            if (!verifiedMeta) {
              sendJson(res, 404, {
                ok: false,
                error: `未在 models/{unet,clip} 目录中找到 GGUF 文件：${safeName}`,
              });
              return;
            }

            sendJson(res, 200, {
              ok: true,
              filename: safeName,
              subfolder: resolvedSubfolder,
              metadata: verifiedMeta,
            });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/events`) {
            if (sseClients.size >= MAX_SSE_CLIENTS) {
              sendJson(res, 429, { ok: false, error: 'SSE 连接数已达上限。' });
              return;
            }
            req.setTimeout?.(0);
            res.setTimeout?.(0);
            res.statusCode = 200;
            res.setHeader('content-type', 'text/event-stream; charset=utf-8');
            res.setHeader('cache-control', 'no-store, no-transform');
            res.setHeader('connection', 'keep-alive');
            res.setHeader('x-accel-buffering', 'no');
            res.flushHeaders?.();

            sseClients.add(res);
            const removeClient = () => sseClients.delete(res);
            if (res.once) res.once('close', removeClient);
            else req.on('close', removeClient);
            const lastEventIdHeader = req.headers['last-event-id'];
            const lastSeq = Number.parseInt(
              Array.isArray(lastEventIdHeader) ? (lastEventIdHeader[0] ?? '') : (lastEventIdHeader ?? ''),
              10,
            );

            const { frame: snapshotFrame } = formatSseFrame('snapshot', buildSnapshotPayload());
            res.write(snapshotFrame);

            if (Number.isFinite(lastSeq) && lastSeq >= 0) {
              for (const entry of recentAlertFrames) {
                if (entry.seq > lastSeq) {
                  res.write(entry.frame);
                }
              }
            }

            return;
          }

          sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
        } catch (err) {
          if (err instanceof PathBoundaryViolationError) {
            sendJson(res, 403, {
              ok: false,
              code: err.code,
              error: err.message,
            });
            return;
          }
          if (err instanceof SameSeedForbiddenError) {
            sendJson(res, 409, {
              ok: false,
              code: err.code,
              forbiddenSeed: err.forbiddenSeed,
              error: err.message,
            });
            return;
          }
          if (err instanceof LoraHubError) {
            sendJson(res, err.status, {
              ok: false,
              code: err.code,
              error: err.message,
            });
            return;
          }
          if (err instanceof PresetLibraryError) {
            sendJson(res, err.status, {
              ok: false,
              code: err.code,
              error: err.message,
            });
            return;
          }
          if (err instanceof GalleryLibraryError) {
            sendJson(res, err.status, {
              ok: false,
              code: err.code,
              error: err.message,
            });
            return;
          }
          if (err instanceof TrainerHubError) {
            sendJson(res, err.status, {
              ok: false,
              code: err.code,
              error: err.message,
            });
            return;
          }
          if (err instanceof EnvSecurityError) {
            sendJson(res, err.httpStatus, {
              ok: false,
              code: err.code,
              error: err.message,
            });
            return;
          }
          if (err instanceof BootstrapError) {
            sendJson(res, err.httpStatus, {
              ok: false,
              code: err.code,
              error: err.message,
            });
            return;
          }
          if (err instanceof CustomNodeError) {
            sendJson(res, err.httpStatus, {
              ok: false,
              code: err.code,
              error: err.message,
              ...(err.rollbackRecovery ? { rollbackRecovery: err.rollbackRecovery } : {}),
            });
            return;
          }
          if (err instanceof WorkflowInspectError) {
            sendJson(res, err.httpStatus, {
              ok: false,
              code: err.code,
              error: err.message,
            });
            return;
          }
          if (err instanceof GgufSecurityError) {
            sendJson(res, err.httpStatus, {
              ok: false,
              code: err.code,
              error: err.message,
            });
            return;
          }
          if (err instanceof SweepPlanError) {
            sendJson(res, err.httpStatus, {
              ok: false,
              code: err.code,
              error: err.message,
            });
            return;
          }
          if (err instanceof BatchSweepError) {
            sendJson(res, err.httpStatus, {
              ok: false,
              code: err.code,
              ...(err.preview ? { preview: err.preview } : {}),
              error: err.message,
            });
            return;
          }
          if (err instanceof SettingsValidationError) {
            sendJson(res, err.httpStatus, {
              ok: false,
              code: err.code,
              error: err.message,
            });
            return;
          }
          const status =
            typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number'
              ? err.status
              : 400;
          sendJson(res, status, {
            ok: false,
            error: err instanceof Error ? err.message : 'Invalid request payload',
          });
        }
  };

  const unregisterRoute = adapter.registerHttpPrefix(API_PREFIX, routeHandler);

  let disposed = false;
  const dispose = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    disposed = true;
    unregisterRoute();
    unregisterTools();
    unsubscribeExternalSettings?.();
    for (const clientRes of sseClients) {
      if (!clientRes.writableEnded) {
        clientRes.end();
      }
    }
    sseClients.clear();
    return batchSweepManager.dispose().finally(() => runtime.dispose());
  };

  adapter.onDispose(dispose);

  return {
    capabilities: adapter.capabilities,
    settings,
    runtime,
    tools: toolDefinitions,
    getPublicSettings,
    getHealthSnapshot: buildHealthSnapshot,
    dispose,
  };
}

/**
 * Thin DeepSeek Harness (Cordis + Schemastery) adapter implementing `ComfyHostAdapter`.
 * Keeps DSH native `.volatile()` settings, `requestRejection`, BrowserAuth popout, and `ctx.tools`
 * 100% backwards-compatible while sharing the single host-agnostic engine.
 */
export function createDshHostAdapter(
  ctx: Context,
  config?: HostPluginRawConfig,
  runtimeDeps?: HostRuntimeDeps,
): ComfyHostAdapter {
  const resolvedDshHome =
    runtimeDeps?.dshHome ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const isIsolatedTestSandbox =
    Boolean(process.env.VITEST) && !runtimeDeps?.dshHome && !process.env.DSH_HOME;
  const stateStorageDir = runtimeDeps?.runtimeTempDir
    ? path.join(runtimeDeps.runtimeTempDir, 'plugin-state')
    : path.join(resolvedDshHome, 'storages', 'comfy-scratch-state');
  const autoPersistentSharedDir =
    runtimeDeps?.runtimeTempDir || isIsolatedTestSandbox
      ? ''
      : path.join(resolvedDshHome, 'storages', 'comfy-scratch-shared');
  const persistState = !isIsolatedTestSandbox || Boolean(runtimeDeps?.runtimeTempDir);

  const readBaseSettings = (): Partial<ComfyScratchSettings> => {
    const raw = config ?? {};
    const out: Record<string, unknown> = {};
    const setStr = (key: keyof ComfyScratchSettings, v: LiveConfigValue<string> | undefined) => {
      const resolved = liveValue(v);
      if (typeof resolved === 'string') out[key] = resolved;
    };
    const setNum = (key: keyof ComfyScratchSettings, v: LiveConfigValue<number> | undefined) => {
      const resolved = liveValue(v);
      if (typeof resolved === 'number' && Number.isFinite(resolved)) out[key] = resolved;
    };
    const setBool = (key: keyof ComfyScratchSettings, v: LiveConfigValue<boolean> | undefined) => {
      const resolved = liveValue(v);
      if (typeof resolved === 'boolean') out[key] = resolved;
    };

    setStr('comfyBaseUrl', raw.comfyBaseUrl);
    setStr('comfyInstallDir', raw.comfyInstallDir);
    setStr('comfySharedDir', raw.comfySharedDir);
    const sim = liveValue(raw.simulatorMode);
    if (sim === 'disabled' || sim === 'rx9070xt_twin') out.simulatorMode = sim;
    const hw = liveValue(raw.hardwareProfile);
    if (hw === 'auto' || hw === 'cuda_nvidia' || hw === 'rocm_rx9070xt') out.hardwareProfile = hw;
    setStr('pythonExecPath', raw.pythonExecPath);
    const gate = liveValue(raw.defaultGateMode);
    if (gate === 'review_first' || gate === 'auto_run') out.defaultGateMode = gate;
    const tier = liveValue(raw.defaultTier);
    if (tier === 'safe_720p' || tier === 'balanced_864p' || tier === 'high_1080p') {
      out.defaultTier = tier;
    }
    setNum('watchdogSilentMs', raw.watchdogSilentMs);
    setNum('autoPurgeIdleMs', raw.autoPurgeIdleMs);
    setBool('belowNormalPriority', raw.belowNormalPriority);
    setStr('proxyUrl', raw.proxyUrl);
    setStr('civitaiApiKey', raw.civitaiApiKey);
    setStr('hfToken', raw.hfToken);
    setStr('cloudTrainerBaseUrl', raw.cloudTrainerBaseUrl);
    setStr('cloudTrainerApiKey', raw.cloudTrainerApiKey);
    return out as Partial<ComfyScratchSettings>;
  };

  const storage = createFileBackedHostStorageAdapter({
    stateDir: stateStorageDir,
    fallbackSharedDir: autoPersistentSharedDir,
    persistState,
    readBaseSettings,
  });

  const capabilities: HostCapabilities = runtimeDeps?.hostCapabilities ?? DEFAULT_DSH_HOST_CAPABILITIES;

  return {
    capabilities,
    storage,
    registerHttpPrefix(prefix, handler) {
      return ctx.webServer.register({
        kind: 'prefix',
        path: prefix,
        handler,
      });
    },
    registerAgentTools(definitions) {
      const disposers = definitions.map((def) => ctx.tools.register(def));
      return () => {
        for (const dispose of disposers) {
          dispose();
        }
      };
    },
    authorizeRequest(req) {
      const rejection = ctx.connection.requestRejection({ headers: req.headers });
      if (rejection !== undefined) {
        return { ok: false, status: rejection, reason: 'Unauthorized' };
      }
      return { ok: true };
    },
    buildPopoutStageUrl(req) {
      const payload = buildStagePopoutInfo(ctx, req);
      return {
        url: payload.stageUrl ?? null,
        reason: payload.hintZh,
        payload,
      };
    },
    onExternalSettingsChange(listener) {
      return ctx.on('loader/volatile-update', listener);
    },
    onDispose(fn) {
      ctx.effect(() => () => fn());
    },
  };
}

export function apply(
  ctx: Context,
  config?: HostPluginRawConfig,
  runtimeDeps?: HostRuntimeDeps,
): void {
  const resolvedDshHome =
    runtimeDeps?.dshHome ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const isIsolatedTestSandbox =
    Boolean(process.env.VITEST) && !runtimeDeps?.dshHome && !process.env.DSH_HOME;
  const effectiveHostDshHome =
    runtimeDeps?.dshHome ?? (!isIsolatedTestSandbox ? resolvedDshHome : undefined);
  const rawStaticInstallDir = liveValue(config?.comfyInstallDir);
  const rawStaticPythonPath = liveValue(config?.pythonExecPath);
  const rawStaticBaseUrl = liveValue(config?.comfyBaseUrl);

  const adapter = createDshHostAdapter(ctx, config, runtimeDeps);

  const dshExecutionTrustContext: ExecutionTrustContext = {
    ...(effectiveHostDshHome ? { dshHome: effectiveHostDshHome } : {}),
    hostStateDir: adapter.storage.stateDir,
    ...(typeof rawStaticInstallDir === 'string' && rawStaticInstallDir.trim()
      ? { hostConfiguredInstallDir: rawStaticInstallDir.trim() }
      : {}),
    ...(typeof rawStaticPythonPath === 'string' && rawStaticPythonPath.trim()
      ? { hostConfiguredPythonPath: rawStaticPythonPath.trim() }
      : {}),
    ...runtimeDeps?.executionTrustContext,
  };

  mountComfyScratchHost(adapter, {
    ...runtimeDeps,
    ...(effectiveHostDshHome ? { dshHome: effectiveHostDshHome } : {}),
    executionTrustContext: dshExecutionTrustContext,
    ...(typeof rawStaticBaseUrl === 'string' && rawStaticBaseUrl.trim()
      ? { trustedStaticComfyBaseUrl: rawStaticBaseUrl.trim() }
      : {}),
  });
}
