export const PLUGIN_NAME: 'dsh-plugin-comfy-scratch';
export const PLUGIN_ENTRY_ID: 'comfy-scratch';
export const MANAGED_PATCH_START: string;
export const MANAGED_PATCH_END: string;
export const DEFAULT_WIN_SHARED_DIR: string;
export const DEFAULT_WIN_INSTALL_DIR: string;
export const DEFAULT_LAPTOP_SHARED_DIR: string;
export const DEFAULT_LAPTOP_INSTALL_DIR: string;
export const DEFAULT_COMFY_BASE_URL: string;

export interface DshToolchainInfo {
  readonly dshHome: string;
  readonly profile: string;
  readonly profileDir: string;
  readonly source: 'dsh-bundled-runtime' | 'system-path';
  readonly pnpmCommand: string;
  readonly pnpmPrefixArgs: readonly string[];
}

export interface PlannedBackendConfig {
  readonly simulatorMode: 'rx9070xt_twin' | 'disabled';
  readonly comfySharedDir: string;
  readonly comfyInstallDir?: string;
  readonly comfyBaseUrl?: string;
  readonly hardwareProfile?: 'auto' | 'rocm_rx9070xt' | 'cuda_nvidia';
  readonly pythonExecPath?: string;
  readonly reason: string;
}

export interface DshProfileMountOptions {
  readonly pluginRoot?: string;
  readonly dshHome?: string;
  readonly profile?: string;
  readonly profileDir?: string;
  readonly mode?: 'auto' | 'twin' | 'real';
  readonly comfySharedDir?: string;
  readonly comfyInstallDir?: string;
  readonly comfyBaseUrl?: string;
  readonly distroDir?: string;
  readonly tarballPath?: string;
  readonly hardwareProfile?: 'auto' | 'rocm' | 'cuda' | 'rocm_rx9070xt' | 'cuda_nvidia';
  readonly pythonExecPath?: string;
  readonly dryRun?: boolean;
  readonly allowLiveProcess?: boolean;
  readonly restoreBaselineBackup?: boolean;
  readonly purgeSharedData?: boolean;
  readonly isDesktopRunning?: () => Promise<boolean>;
  readonly pnpmRunner?: (
    toolchain: DshToolchainInfo,
    profileDir: string,
    args: readonly string[],
  ) => Promise<{ readonly stdout: string; readonly stderr: string }>;
  readonly packRunner?: (pluginRoot: string, destinationDir: string) => Promise<string>;
  readonly extractRunner?: (tarballPath: string, targetModuleDir: string) => Promise<void>;
  readonly copyFileImpl?: (src: string, dest: string) => Promise<void>;
  readonly renameImpl?: (oldPath: string, newPath: string) => Promise<void>;
}

export interface DshProfileStatusReport {
  readonly pluginRoot: string;
  readonly pluginBuildReady: boolean;
  readonly toolchain: DshToolchainInfo;
  readonly desktopRunning: boolean;
  readonly profileInitialized: boolean;
  readonly mounted: boolean;
  readonly dependencySpec: string | null;
  readonly inProfileBundles: boolean;
  readonly installedArtifactsReady: boolean;
  readonly hasCordisPatchBlock: boolean;
  readonly hasBaselineBackup: boolean;
  readonly backupSnapshots: readonly string[];
  readonly plannedBackend: PlannedBackendConfig;
}

export function resolveDshToolchain(options?: DshProfileMountOptions): Promise<DshToolchainInfo>;
export function defaultIsDshDesktopRunning(): Promise<boolean>;
export function removeManagedCordisPatch(existingYaml: string): string;
export function upsertManagedCordisPatch(
  existingYaml: string,
  patchConfig: Omit<PlannedBackendConfig, 'reason'>,
): string;
export function ensureSharedStorageLayout(sharedDir: string): Promise<void>;
export function inspectDshProfile(options?: DshProfileMountOptions): Promise<DshProfileStatusReport>;
export function mountPluginToDshProfile(options?: DshProfileMountOptions): Promise<{
  readonly dryRun: boolean;
  readonly profileDir: string;
  readonly tarballPath?: string;
  readonly backupDir?: string;
  readonly plannedBackend: PlannedBackendConfig;
  readonly toolchainSource?: string;
  readonly statusAfter?: DshProfileStatusReport;
}>;
export function unmountPluginFromDshProfile(options?: DshProfileMountOptions): Promise<{
  readonly dryRun: boolean;
  readonly profileDir: string;
  readonly restoreBaselineBackup?: boolean;
  readonly restoredBaseline?: boolean;
  readonly statusAfter?: DshProfileStatusReport;
}>;
export function fastSyncPluginToDshProfile(options?: DshProfileMountOptions): Promise<{
  readonly dryRun: boolean;
  readonly fastSync?: boolean;
  readonly syncedFiles?: number;
  readonly profileDir: string;
  readonly targetModuleDir?: string;
  readonly statusAfter?: DshProfileStatusReport;
}>;
