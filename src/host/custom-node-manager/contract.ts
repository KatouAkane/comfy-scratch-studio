import { lstat, rename, rm } from 'node:fs/promises';
import type { CuratedCustomNodeId, CustomNodeJobSnapshot, CustomNodeRollbackRecoveryInfo } from '../../shared/index.js';
import type { CustomNodeSimulator } from '../../simulator/index.js';
import type { ProxyOptions, BootstrapSubprocessRunner } from '../bootstrap-provisioner.js';
import type { DnsLookupFn } from '../network-security.js';
import { type ExecutionTrustContext, upsertVerifiedExtensionTrustRecord } from '../env-security.js';

const MB = 1024 * 1024;
export const TICKET_TTL_MS = 30 * 60 * 1_000;
export const MAX_ZIP_BYTES = 160 * MB;
export const MAX_PIP_ARTIFACT_BYTES = 200 * MB;
export const MAX_LOG_LINES = 80;
export const VERIFIED_PACK_RECEIPT_FILENAME = '.dsh-verified-pack.json';

export type CustomNodeErrorCode =
  | 'E_NODE_NOT_WHITELISTED'
  | 'E_NODE_CONFIRMATION_REQUIRED'
  | 'E_NODE_BUSY'
  | 'E_NODE_ZIP_SLIP'
  | 'E_NODE_ARCHIVE_HASH_MISMATCH'
  | 'E_NODE_UNVERIFIED_DIGEST'
  | 'E_NODE_UNSAFE_REQUIREMENT_SOURCE'
  | 'E_NODE_TORCH_LOCK_REQUIRED'
  | 'E_NODE_TORCH_PLAN_CONFLICT'
  | 'E_NODE_INSTALL_FAILED'
  | 'E_NODE_ROLLBACK_INCOMPLETE'
  | 'E_NODE_NOT_INSTALLED';

export class CustomNodeError extends Error {
  readonly code: CustomNodeErrorCode;
  readonly httpStatus: number;
  readonly rollbackRecovery?: CustomNodeRollbackRecoveryInfo;

  constructor(
    code: CustomNodeErrorCode,
    httpStatus: number,
    message: string,
    rollbackRecovery?: CustomNodeRollbackRecoveryInfo,
  ) {
    super(message);
    this.name = 'CustomNodeError';
    this.code = code;
    this.httpStatus = httpStatus;
    if (rollbackRecovery) {
      this.rollbackRecovery = rollbackRecovery;
    }
  }
}

export interface CustomNodeManagerOptions {
  readonly getGithubMirrorPrefix?: () => string;
  readonly windowsSystemProxyReader?: ProxyOptions['windowsSystemProxyReader'];
  readonly connectTimeoutMs?: number;
  readonly idleChunkTimeoutMs?: number;
  readonly archiveConnectTimeoutMs?: number;
  readonly archiveIdleTimeoutMs?: number;
  readonly getTargetEnvironment: () => {
    readonly simulatorMode: 'disabled' | 'rx9070xt_twin';
    readonly comfyCodeDir: string;
    readonly pinnedImpactAtStart?: boolean;
    readonly customNodesDir: string;
    readonly pythonExecPath: string;
    readonly pythonExists: boolean;
    readonly detectedTorchVersion: string | null;
    readonly proxyUrl: string;
  };
  readonly queryRuntimeObjectInfo?: () => Promise<Readonly<Record<string, unknown>> | null>;
  readonly onInstalledNodesChanged?: (enabledIds: readonly CuratedCustomNodeId[]) => Promise<void> | void;
  readonly onProgress?: (snapshot: CustomNodeJobSnapshot) => void;
  readonly simulator?: CustomNodeSimulator;
  readonly resolveSimulator?: () => Promise<CustomNodeSimulator | null>;
  readonly subprocessRunner?: BootstrapSubprocessRunner;
  readonly dshHome?: string;
  readonly trustContext?: ExecutionTrustContext;
  readonly dnsLookup?: DnsLookupFn;
  readonly allowedOutboundOrigins?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly pypiIndexUrl?: string;
  /** Optional trusted SHA-256 digest overrides per node (e.g., private mirror or deterministic tests). */
  readonly trustedArchiveSha256Overrides?: Readonly<Partial<Record<CuratedCustomNodeId, string>>>;
  /** R2-20: Optional hook probing installed GPU Python stack versions (`torch`, `torchvision`, `torchaudio`, `rocm_sdk_*`). */
  readonly gpuStackProbe?: (pythonExecPath: string) => Promise<Readonly<Record<string, string>>>;
  /** R2-20: Optional hook running `pip install --dry-run --report <reportPath>` before real installation. */
  readonly pipDryRunPlanRunner?: (params: {
    readonly env?: NodeJS.ProcessEnv;
    readonly command: string;
    readonly args: readonly string[];
    readonly reportPath: string;
    readonly cwd: string;
    readonly signal: AbortSignal;
  }) => Promise<void>;
  /** Optional atomic publish / rollback / trust-record hooks for deterministic rollback testing (W3R5-01 / W3R6-02). */
  readonly publishOps?: {
    readonly rename?: typeof rename;
    readonly rollbackRm?: typeof rm;
    readonly rollbackRename?: typeof rename;
    readonly upsertExtensionTrustRecord?: typeof upsertVerifiedExtensionTrustRecord;
  };
  readonly now?: () => number;
}

export interface PendingNodeRollback {
  info: CustomNodeRollbackRecoveryInfo;
  readonly root: string;
  readonly rootId: string;
  readonly newDirectoryId: string;
  readonly verifyRestored?: () => Promise<void>;
  readonly backupIds: Map<string, string>;
}

export async function directoryId(dir: string): Promise<string | null> {
  try {
    const st = await lstat(dir, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new CustomNodeError('E_NODE_ZIP_SLIP', 422, '恢复路径不是实体目录：' + dir);
    }
    return [st.dev, st.ino, st.birthtimeNs].join('/');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}
