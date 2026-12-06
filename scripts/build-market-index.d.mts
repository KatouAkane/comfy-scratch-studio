export interface MarketVersionSourceNpm {
  readonly type: 'npm';
  readonly registry?: string;
}

export interface MarketVersionSourceGit {
  readonly type: 'git';
  readonly url: string;
  readonly commit: string;
  readonly path?: string;
}

export interface MarketIndexVersionEntry {
  readonly version: string;
  readonly publishTimestamp: number;
  readonly source: MarketVersionSourceNpm | MarketVersionSourceGit;
  readonly engines: { readonly dsh: string };
}

export interface BuildMarketIndexOptions {
  readonly pluginRoot?: string;
  readonly version?: string;
  readonly publishTimestamp?: number;
  readonly sourceType?: 'npm' | 'git';
  readonly repoUrl?: string;
  readonly commit?: string;
  readonly registry?: string;
  readonly homepage?: string;
  readonly author?: string;
  readonly priorVersions?: readonly MarketIndexVersionEntry[];
}

export interface DshMarketIndexFormat1 {
  readonly format: 1;
  readonly title: { readonly en: string; readonly zh: string };
  readonly description: { readonly en: string; readonly zh: string };
  readonly metadata: Record<string, unknown>;
  readonly plugins: ReadonlyArray<{
    readonly name: string;
    readonly title: { readonly en: string; readonly zh: string };
    readonly description: { readonly en: string; readonly zh: string };
    readonly icon: string;
    readonly author: string;
    readonly homepage?: string;
    readonly repository?: { readonly url: string };
    readonly metadata: Record<string, unknown>;
    readonly versions: readonly MarketIndexVersionEntry[];
  }>;
}

export function buildMarketIndexObject(
  options?: BuildMarketIndexOptions,
): Promise<DshMarketIndexFormat1>;
