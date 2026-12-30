export type ModelStorageRoot = 'shared' | 'installation';
export type ModelStorageStatus = 'curated' | 'external' | 'duplicate' | 'orphan' | 'partial';
export type ModelStorageOperation = 'cleanup' | 'archive';

export interface ModelStorageEntry {
  readonly id: string;
  readonly root: ModelStorageRoot;
  readonly relativePath: string;
  readonly category: string;
  readonly bytes: number;
  readonly status: ModelStorageStatus;
  readonly action: ModelStorageOperation | null;
}

export interface ModelStorageScan {
  readonly entries: readonly ModelStorageEntry[];
  readonly totalBytes: number;
  readonly byCategory: Readonly<Record<string, number>>;
  readonly truncated: boolean;
}

export interface ModelStoragePlan {
  readonly operation: ModelStorageOperation;
  readonly ticket: string;
  readonly expiresAt: number;
  readonly entries: readonly ModelStorageEntry[];
  readonly totalBytes: number;
}

export interface ModelStorageResult {
  readonly affected: readonly string[];
  readonly bytes: number;
}
