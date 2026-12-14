export interface ZipEntryInput {
  readonly name: string;
  readonly data: Buffer | Uint8Array;
  readonly store?: boolean;
}

export interface BuildReleaseBundleOptions {
  readonly pluginRoot?: string;
  readonly outDir?: string;
  readonly marketSourceType?: 'npm' | 'git';
  readonly repoUrl?: string;
  readonly commit?: string;
}

export interface BuildReleaseBundleResult {
  readonly version: string;
  readonly outDir: string;
  readonly versionedTgzPath: string;
  readonly stableTgzPath: string;
  readonly marketIndexPath: string;
  readonly installerZipPath: string;
  readonly agyZipPath: string;
  readonly standaloneZipPath: string;
  readonly sumsPath: string;
}

export function createZipArchiveBuffer(entries: readonly ZipEntryInput[]): Buffer;
export function buildInstallBatContent(tgzFilename: string): string;
export function buildUninstallBatContent(): string;
export function buildReleaseBundle(
  options?: BuildReleaseBundleOptions,
): Promise<BuildReleaseBundleResult>;
