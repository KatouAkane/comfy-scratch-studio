import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import z from '@deepseek-ai/schemastery';
import { inspectAndSanitizeWildWorkflow } from '../compiler/index.js';
import type { LiveConfigValue } from '../dsh-ambient.js';
import type {
  ComfyScratchPublicSettings,
  CustomTwinGpuProfileInput,
  DetectedGpuHardwareInfo,
  DiscoveredDistroCandidate,
  DiskVolumeSpaceInfo,
  EnvironmentDiagnosticReport,
  ExecutionGateMode,
  HardwareBackendProfile,
  HardwareProfileSetting,
  HardwareTierId,
  HealthSnapshotPayload,
  HostCapabilities,
  HydratedModelPackCard,
  ScratchWorkspaceAst,
  SimulatorMode,
  TwinGpuProfileId,
  TwinGpuProfileSpec,
} from '../shared/index.js';
import type { ComfyAgentToolDefinition, ComfyScratchSettings } from '../core/index.js';
import {
  BootstrapSimulator,
  CustomNodeSimulator,
  LoraHubSimulator,
  TrainerCloudSimulator,
  type Rx9070XtSimulator,
} from '../simulator/index.js';
import { BootstrapProvisioner, type BootstrapSubprocessRunner } from './bootstrap-provisioner.js';
import { CustomNodeManager } from './custom-node-manager.js';
import { ComfyClient } from './comfy-client.js';
import { resolveDistroLayout, resolveEffectiveHardwareProfile } from './distro-detector.js';
import {
  type ExecutionTrustContext,
  type LegacyTrustMigrationReport,
  validateComfyBaseUrl,
} from './env-security.js';
import { GalleryLibrary } from './gallery-library.js';
import { LoraHub, type LoraSourceEndpoints } from './lora-hub.js';
import type { AtomicReplaceFsOps, DnsLookupFn } from './network-security.js';
import { PresetLibrary } from './preset-library.js';
import {
  ProcessManager,
  type ProcessPrioritySetter,
  type ProcessSpawner,
  type ProcessTreeKiller,
} from './process-manager.js';
import { QueueScheduler } from './queue-scheduler.js';
import { TrainerHub } from './trainer-hub.js';
import { SilentDeadlockWatchdog } from './watchdog.js';

export const PLUGIN_VERSION = '0.4.0';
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
  staticColdStartOnly: z.boolean().default(false).volatile(),
  githubMirrorPrefix: z.string().default('').volatile(),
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
  readonly staticColdStartOnly?: LiveConfigValue<boolean>;
  readonly githubMirrorPrefix?: LiveConfigValue<string>;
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
  readonly staticColdStartOnly?: boolean;
  readonly githubMirrorPrefix?: string;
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
  readonly cloud: import('./cloud-compute-hub.js').CloudComputeHub;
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
  readonly operatorEnrollmentManager?: import('./env-security.js').OperatorColdStartEnrollmentManager;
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
    get staticColdStartOnly() {
      return bool(raw.staticColdStartOnly, false) || readStorage?.().staticColdStartOnly === true;
    },
    get belowNormalPriority() {
      if (readStorage) return readStorage().belowNormalPriority;
      return bool(raw.belowNormalPriority, true);
    },
    get githubMirrorPrefix() {
      return readStorage ? readStorage().githubMirrorPrefix ?? '' : str(raw.githubMirrorPrefix, '');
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
