import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { matchesPinnedImpactImplementation } from './impact-pack-integrity.js';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  CURATED_CUSTOM_NODE_PACK_MAP,
  CURATED_CUSTOM_NODE_PACKS,
  isCuratedCustomNodeId,
  type CuratedCustomNodeId,
  type CuratedCustomNodePackSpec,
  type CustomNodeInstallTicket,
  type CustomNodeJobSnapshot,
  type CustomNodePinnedArchiveBinding,
  type CustomNodeRollbackBackupEntry,
  type CustomNodeRollbackRecoveryInfo,
  type InstalledCustomNodeStatus,
} from '../shared/index.js';

export {
  CURATED_CUSTOM_NODE_PACK_MAP,
  CURATED_CUSTOM_NODE_PACKS,
  isCuratedCustomNodeId,
};
import type { CustomNodeSimulator } from '../simulator/index.js';
import {
  BootstrapError,
  buildArchivePolicy,
  buildGithubArchiveCandidateUrls,
  pipEnvironment,
  PIP_FLAGS,
  resolveSmartOutboundProxyUrl,
  type ProxyOptions,
  extractZipBufferSafe,
  type BootstrapSubprocessRunner,
} from './bootstrap-provisioner.js';
import {
  canonicalTmpdir,
  isPathInsideRoot,
  performSafeHttpRequest,
  readSafeStreamToBuffer,
  readFileWithinRealRoot,
  type DnsLookupFn,
  type OutboundPolicy,
} from './network-security.js';
import {
  assertExecutableManifestExactMatch,
  buildVerifiedExtensionTrustRecord,
  collectExecutableSourceManifestForDirectory,
  computeExecutableSourceManifestFromZipBuffer,
  type ExecutionTrustContext,
  type VerifiedExtensionTrustRecord,
  upsertVerifiedExtensionTrustRecord,
  validateLocalFilesystemPath,
  verifyTrustedComfyLayout,
  verifyTrustedPythonInterpreter,
} from './env-security.js';

const MB = 1024 * 1024;
const TICKET_TTL_MS = 30 * 60 * 1_000;
const MAX_ZIP_BYTES = 160 * MB;
const MAX_PIP_ARTIFACT_BYTES = 200 * MB;
const MAX_LOG_LINES = 80;
export const VERIFIED_PACK_RECEIPT_FILENAME = '.dsh-verified-pack.json';

export interface ApprovedPipArtifact {
  readonly name: string;
  readonly normalizedName: string;
  readonly version: string;
  readonly url: string;
  readonly filename: string;
  readonly sha256: string;
}

export interface ImpactPackCapabilityResult {
  readonly verified: boolean;
  readonly reasonCode:
    | 'OK_PINNED_AND_SCHEMA_VERIFIED'
    | 'E_IMPACT_PROBE_UNAVAILABLE'
    | 'E_IMPACT_VERSION_UNVERIFIED'
    | 'E_IMPACT_SCHEMA_CAPABILITY_UNCONFIRMED';
  readonly reasonZh: string;
}

function getMergedNodeInputs(
  objectInfo: Readonly<Record<string, unknown>>,
  nodeClass: string,
): Record<string, unknown> | null {
  const def = objectInfo[nodeClass];
  if (!def || typeof def !== 'object' || Array.isArray(def)) return null;
  const inputDef = (def as Record<string, unknown>).input;
  if (!inputDef || typeof inputDef !== 'object' || Array.isArray(inputDef)) return null;
  const req = (inputDef as Record<string, unknown>).required;
  const opt = (inputDef as Record<string, unknown>).optional;
  return {
    ...(req && typeof req === 'object' && !Array.isArray(req) ? (req as Record<string, unknown>) : {}),
    ...(opt && typeof opt === 'object' && !Array.isArray(opt) ? (opt as Record<string, unknown>) : {}),
  };
}

function hasInputOfType(
  inputs: Record<string, unknown>,
  field: string,
  expectedType: string,
  requiredIntValue?: number,
): boolean {
  const spec = inputs[field];
  if (!Array.isArray(spec) || spec.length === 0) return false;
  if (spec[0] !== expectedType) return false;
  if (requiredIntValue !== undefined && spec.length > 1 && spec[1] && typeof spec[1] === 'object') {
    const meta = spec[1] as { min?: unknown; max?: unknown };
    if (typeof meta.min === 'number' && Number.isFinite(meta.min) && requiredIntValue < meta.min) {
      return false;
    }
    if (typeof meta.max === 'number' && Number.isFinite(meta.max) && requiredIntValue > meta.max) {
      return false;
    }
  }
  return true;
}

function hasComboOption(
  inputs: Record<string, unknown>,
  field: string,
  optionValue: string,
): boolean {
  const spec = inputs[field];
  if (!Array.isArray(spec) || !Array.isArray(spec[0])) return false;
  return (spec[0] as unknown[]).includes(optionValue);
}

/**
 * R2-25: Verifies live `/object_info` schema confirms Impact-Pack's explicit 512/64 tiled internal
 * VAE decode contract (`FaceDetailer` tiled_decode/tiled_encode/detailer_hook + `DetailerAdvancedOptionsHook`
 * vae_decode_mode='tiled', vae_encode_mode='tiled', vae_tile_size allowing 512, vae_tile_overlap allowing 64).
 */
export function verifyImpactPackObjectInfoSchema(
  objectInfo: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!objectInfo || typeof objectInfo !== 'object') return false;
  if (!Object.prototype.hasOwnProperty.call(objectInfo, 'UltralyticsDetectorProvider')) {
    return false;
  }
  const faceInputs = getMergedNodeInputs(objectInfo, 'FaceDetailer');
  if (!faceInputs) return false;
  if (
    !hasInputOfType(faceInputs, 'tiled_decode', 'BOOLEAN') ||
    !hasInputOfType(faceInputs, 'tiled_encode', 'BOOLEAN') ||
    !hasInputOfType(faceInputs, 'detailer_hook', 'DETAILER_HOOK')
  ) {
    return false;
  }
  const hookInputs = getMergedNodeInputs(objectInfo, 'DetailerAdvancedOptionsHook');
  if (!hookInputs) return false;
  if (
    !hasComboOption(hookInputs, 'vae_decode_mode', 'tiled') ||
    !hasComboOption(hookInputs, 'vae_encode_mode', 'tiled') ||
    !hasInputOfType(hookInputs, 'vae_tile_size', 'INT', 512) ||
    !hasInputOfType(hookInputs, 'vae_tile_overlap', 'INT', 64)
  ) {
    return false;
  }
  return true;
}

/**
 * R2-25: Verifies `<customNodesDir>/ComfyUI-Impact-Pack/.dsh-verified-pack.json` proves the
 * installed directory matches the pinned, SHA-256-verified Impact-Pack commit (distinguishing mere
 * directory existence from a proven implementation).
 */
export async function verifyImpactPackPinnedReceipt(
  customNodesDir: string | null | undefined,
  trustedShaOverride?: string,
): Promise<boolean> {
  if (!customNodesDir || !customNodesDir.trim()) return false;
  const resolvedRoot = path.resolve(customNodesDir);
  const spec = CURATED_CUSTOM_NODE_PACK_MAP.comfyui_impact_pack;
  const receiptPath = path.join(resolvedRoot, spec.dirName, VERIFIED_PACK_RECEIPT_FILENAME);
  try {
    const read = await readFileWithinRealRoot(resolvedRoot, receiptPath, { maxBytes: 32 * 1024 });
    if (!read) return false;
    const parsed = JSON.parse(read.bytes.toString('utf8')) as {
      schemaVersion?: unknown;
      nodeId?: unknown;
      pinnedCommit?: unknown;
      trustedArchiveSha256?: unknown;
    };
    const expectedSha = (trustedShaOverride ?? spec.trustedArchiveSha256 ?? '')
      .trim()
      .toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedSha)) return false;
    return (
      Boolean(parsed && typeof parsed === 'object') &&
      parsed.schemaVersion === 1 &&
      parsed.nodeId === 'comfyui_impact_pack' &&
      parsed.pinnedCommit === spec.pinnedCommit &&
      typeof parsed.trustedArchiveSha256 === 'string' &&
      parsed.trustedArchiveSha256.trim().toLowerCase() === expectedSha &&
      await matchesPinnedImpactImplementation(resolvedRoot)
    );
  } catch {
    return false;
  }
}

function hasPinnedImpactModuleOrigin(info: Readonly<Record<string, unknown>>): boolean {
  return ['FaceDetailer', 'DetailerAdvancedOptionsHook'].every((name) => {
    const definition = info[name] as { python_module?: unknown } | undefined;
    return definition?.python_module === 'custom_nodes.ComfyUI-Impact-Pack';
  });
}

export async function verifyImpactPackDecodeCapability(params: {
  readonly objectInfo: Readonly<Record<string, unknown>> | null | undefined;
  readonly probeAvailable: boolean;
  readonly simulatorMode: 'disabled' | 'rx9070xt_twin';
  readonly customNodesDir?: string | null;
  readonly isExternalUnmanaged?: boolean;
  readonly pinnedAtManagedStart?: boolean;
  readonly trustedShaOverride?: string;
}): Promise<ImpactPackCapabilityResult> {
  if (!params.probeAvailable || !params.objectInfo) {
    return {
      verified: false,
      reasonCode: 'E_IMPACT_PROBE_UNAVAILABLE',
      reasonZh:
        '安全阻断（E_IMPACT_PROBE_UNAVAILABLE）：无法探测 ComfyUI /object_info 以核验 Impact-Pack 的 512/64 分块解码能力，已阻断提交 FaceDetailer（请切换为受控原生 512 精修或零采样超分）。',
    };
  }
  if (!verifyImpactPackObjectInfoSchema(params.objectInfo)) {
    return {
      verified: false,
      reasonCode: 'E_IMPACT_SCHEMA_CAPABILITY_UNCONFIRMED',
      reasonZh:
        '安全阻断（E_IMPACT_SCHEMA_CAPABILITY_UNCONFIRMED）：后端同名 FaceDetailer / DetailerAdvancedOptionsHook 节点未证实支持 tiled_decode + 512/64 分块参数，已阻断提交 FaceDetailer（请改走受控原生节点组合）。',
    };
  }
  if (params.simulatorMode !== 'rx9070xt_twin') {
    if (params.isExternalUnmanaged) {
      return {
        verified: false,
        reasonCode: 'E_IMPACT_VERSION_UNVERIFIED',
        reasonZh:
          '安全阻断（E_IMPACT_VERSION_UNVERIFIED）：外部非托管 ComfyUI 实例无法证实 ComfyUI-Impact-Pack 为已核验的固定安全版本，已阻断提交 FaceDetailer（请改走受控原生节点组合）。',
      };
    }
    const samePack = hasPinnedImpactModuleOrigin(params.objectInfo);
    const receiptOk = samePack && params.pinnedAtManagedStart === true && await verifyImpactPackPinnedReceipt(
      params.customNodesDir,
      params.trustedShaOverride,
    );
    if (!receiptOk) {
      return {
        verified: false,
        reasonCode: 'E_IMPACT_VERSION_UNVERIFIED',
        reasonZh:
          '安全阻断（E_IMPACT_VERSION_UNVERIFIED）：检测到 ComfyUI-Impact-Pack 目录存在但缺少有效的固定版本核验凭证（版本未知或未经 SHA-256 校验安装），已阻断提交 FaceDetailer（请通过扩展管家重新安装固定版本或改走受控原生节点）。',
      };
    }
  }
  return {
    verified: true,
    reasonCode: 'OK_PINNED_AND_SCHEMA_VERIFIED',
    reasonZh: '已证实固定版本 Impact-Pack 支持显式 512/64 分块内部 VAE 解码契约。',
  };
}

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

const PROTECTED_TORCH_PACKAGES = new Set([
  'torch',
  'torchvision',
  'torchaudio',
  'rocm_sdk_core',
  'rocm_sdk_devel',
  'rocm_sdk_libraries_custom',
]);

function normalizePipPackageName(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, '_');
}

// Strict PEP 508 index-only requirement specifier (no `@ url`, no VCS `git+`, no local paths/wheels).
const PEP508_INDEX_REQUIREMENT_RE =
  /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?:\s*\[\s*[A-Za-z0-9._-]+(?:\s*,\s*[A-Za-z0-9._-]+)*\s*\])?(?:\s*(?:\(\s*)?(?:===|==|~=|!=|<=|>=|<|>)\s*[A-Za-z0-9._*+!-]+(?:\s*,\s*(?:===|==|~=|!=|<=|>=|<|>)\s*[A-Za-z0-9._*+!-]+)*(?:\s*\))?)?(?:\s*;\s*[^#\r\n]+)?$/;

function isDirectOrLocalRequirementSource(line: string): boolean {
  const lower = line.toLowerCase();
  if (/\s@\s/.test(line) || /@\s*(?:https?|ftp|file|git|hg|svn|bzr|ssh|sftp):/i.test(line)) {
    return true;
  }
  if (/^(?:https?|ftp|file|git|hg|svn|bzr)\+/i.test(lower) || /^(?:https?|ftp|file):\/\//i.test(lower)) {
    return true;
  }
  if (/^(?:\.\.?[/\\]|[/\\]|[a-z]:[/\\])/i.test(line)) {
    return true;
  }
  if (/\.(?:whl|tar\.gz|tgz|zip|egg)(?:\s|$|#)/i.test(line)) {
    return true;
  }
  return false;
}

/**
 * Strips bare `torch` / `torchvision` / `torchaudio` lines from third-party `requirements.txt`,
 * rejects unapproved PEP 508 direct URL / VCS / local-path sources (R2-20),
 * and synthesizes a pip `--constraint` file locking the user's existing CUDA/ROCm PyTorch stack.
 */
export function buildTorchPinConstraintAndFilteredReqs(
  rawRequirementsTxt: string,
  detectedTorchVersion: string | null,
  additionalLockedGpuPackages?: Readonly<Record<string, string>>,
): {
  readonly filteredRequirementsTxt: string;
  readonly hasRemainingRequirements: boolean;
  readonly strippedPackages: readonly string[];
  readonly rejectedDirectSources: readonly string[];
  readonly constraintContent: string | null;
} {
  const keptLines: string[] = [];
  const strippedPackages: string[] = [];
  const rejectedDirectSources: string[] = [];

  // Join backslash line continuations before parsing PEP 508 entries
  const unfolded = rawRequirementsTxt.replace(/\\\r?\n/g, ' ');

  for (const rawLine of unfolded.split(/\r?\n/)) {
    const withoutComment = rawLine.replace(/(^|\s)#.*$/, '').trim();
    if (!withoutComment) continue;

    // Strip pip index/option flags inside third-party requirements files (`--index-url`, `--extra-index-url`, `-f`)
    if (withoutComment.startsWith('-')) {
      // Reject `-e` / `--editable` / `-r` / `-c` referencing URLs or paths explicitly as unsafe direct sources if they point to URLs/paths
      if (/^(?:-e|--editable)(?:\s+|=)/i.test(withoutComment)) {
        rejectedDirectSources.push(withoutComment);
        continue;
      }
      strippedPackages.push(withoutComment);
      continue;
    }

    if (isDirectOrLocalRequirementSource(withoutComment)) {
      rejectedDirectSources.push(withoutComment);
      continue;
    }

    // Separate marker part to ensure marker does not smuggle `@` or `://`
    const semiIdx = withoutComment.indexOf(';');
    const specPart = (semiIdx >= 0 ? withoutComment.slice(0, semiIdx) : withoutComment).trim();
    const markerPart = semiIdx >= 0 ? withoutComment.slice(semiIdx + 1).trim() : '';
    if (markerPart.includes('://') || /(?:^|\s)@(?:\s|$)/.test(markerPart)) {
      rejectedDirectSources.push(withoutComment);
      continue;
    }

    const parsed = PEP508_INDEX_REQUIREMENT_RE.exec(withoutComment);
    if (!parsed || !parsed[1] || specPart.includes('@') || specPart.includes('://')) {
      rejectedDirectSources.push(withoutComment);
      continue;
    }

    const pkgName = normalizePipPackageName(parsed[1]);
    if (PROTECTED_TORCH_PACKAGES.has(pkgName)) {
      strippedPackages.push(pkgName);
      continue;
    }
    keptLines.push(withoutComment);
  }

  const constraintLines: string[] = [];
  const cleanVer = detectedTorchVersion?.trim() ?? '';
  const lockedMap = new Map<string, string>();
  if (cleanVer.length > 0) {
    lockedMap.set('torch', cleanVer);
  }
  if (additionalLockedGpuPackages) {
    for (const [rawPkg, rawVer] of Object.entries(additionalLockedGpuPackages)) {
      const norm = normalizePipPackageName(rawPkg);
      const ver = rawVer.trim();
      if (PROTECTED_TORCH_PACKAGES.has(norm) && ver.length > 0) {
        lockedMap.set(norm, ver);
      }
    }
  }
  if (lockedMap.has('torch')) {
    constraintLines.push(`torch==${lockedMap.get('torch')}`);
  }
  for (const [pkg, ver] of lockedMap.entries()) {
    if (pkg !== 'torch') {
      constraintLines.push(`${pkg}==${ver}`);
    }
  }
  const constraintContent = constraintLines.length > 0 ? `${constraintLines.join('\n')}\n` : null;

  return {
    filteredRequirementsTxt: keptLines.length > 0 ? `${keptLines.join('\n')}\n` : '',
    hasRemainingRequirements: keptLines.length > 0,
    strippedPackages,
    rejectedDirectSources,
    constraintContent,
  };
}

/**
 * R2-20: Validates a `pip install --dry-run --report <json>` plan to guarantee:
 * 1. No protected GPU stack package (`torch`, `torchvision`, `torchaudio`, `rocm_sdk_*`) is altered or replaced;
 * 2. No planned distribution comes from a VCS (`vcs_info`), local dir (`dir_info`), or unapproved direct host.
 */
export function validatePipInstallPlanJson(params: {
  readonly reportJsonText: string;
  readonly lockedGpuStack: Readonly<Record<string, string>>;
  readonly allowedIndexUrl: string;
  readonly allowedOrigins?: readonly string[];
}): readonly ApprovedPipArtifact[] {
  const lockedTorch = params.lockedGpuStack.torch?.trim() ?? '';
  if (!lockedTorch) {
    throw new CustomNodeError(
      'E_NODE_TORCH_LOCK_REQUIRED',
      422,
      '安全阻断（E_NODE_TORCH_LOCK_REQUIRED）：缺少已锁定的本机 GPU 版 PyTorch 版本，无法验证安装计划安全性。',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(params.reportJsonText);
  } catch {
    throw new CustomNodeError(
      'E_NODE_TORCH_PLAN_CONFLICT',
      422,
      '安全阻断（E_NODE_TORCH_PLAN_CONFLICT）：pip dry-run 安装计划 JSON 解析失败，终止安装。',
    );
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray((parsed as { install?: unknown }).install)
  ) {
    throw new CustomNodeError(
      'E_NODE_TORCH_PLAN_CONFLICT',
      422,
      '安全阻断（E_NODE_TORCH_PLAN_CONFLICT）：pip dry-run 安装计划缺少 install 清单，终止安装。',
    );
  }

  const allowedHosts = new Set<string>(['pypi.org', 'files.pythonhosted.org']);
  try {
    allowedHosts.add(new URL(params.allowedIndexUrl).hostname.toLowerCase());
  } catch {
    // ignore malformed index URL
  }
  if (params.allowedOrigins) {
    for (const orig of params.allowedOrigins) {
      try {
        allowedHosts.add(new URL(orig).hostname.toLowerCase());
      } catch {
        // ignore malformed origin
      }
    }
  }

  const approvedArtifacts: ApprovedPipArtifact[] = [];
  const seenFilenames = new Set<string>();
  const seenPackages = new Map<string, { version: string; sha256: string }>();

  const entries = (parsed as { install: unknown[] }).install;
  for (const rawItem of entries) {
    if (!rawItem || typeof rawItem !== 'object') {
      throw new CustomNodeError(
        'E_NODE_TORCH_PLAN_CONFLICT',
        422,
        '安全阻断（E_NODE_TORCH_PLAN_CONFLICT）：pip dry-run 安装计划包含无效条目，终止安装。',
      );
    }
    const item = rawItem as {
      metadata?: { name?: unknown; version?: unknown };
      download_info?: {
        url?: unknown;
        vcs_info?: unknown;
        dir_info?: unknown;
        archive_info?: {
          hash?: unknown;
          hashes?: Record<string, unknown>;
        };
      };
    };
    const rawName = typeof item.metadata?.name === 'string' ? item.metadata.name.trim() : '';
    const normName = normalizePipPackageName(rawName);
    const plannedVer = typeof item.metadata?.version === 'string' ? item.metadata.version.trim() : '';

    if (!rawName || !plannedVer) {
      throw new CustomNodeError(
        'E_NODE_TORCH_PLAN_CONFLICT',
        422,
        '安全阻断（E_NODE_TORCH_PLAN_CONFLICT）：pip dry-run 安装计划条目缺少包名或精确版本号，终止安装。',
      );
    }

    if (PROTECTED_TORCH_PACKAGES.has(normName)) {
      const lockedVer = params.lockedGpuStack[normName]?.trim() ?? '';
      if (!lockedVer || plannedVer !== lockedVer) {
        throw new CustomNodeError(
          'E_NODE_TORCH_PLAN_CONFLICT',
          422,
          `安全阻断（E_NODE_TORCH_PLAN_CONFLICT）：传递依赖安装计划试图变更受保护 GPU 栈包「${rawName}」（锁定=${lockedVer || '未变更'}，计划=${plannedVer || '未知'}），已终止安装以保护本机 GPU PyTorch。`,
        );
      }
    }

    const dl = item.download_info;
    if (!dl || typeof dl !== 'object') {
      throw new CustomNodeError(
        'E_NODE_UNSAFE_REQUIREMENT_SOURCE',
        422,
        `安全阻断（E_NODE_UNSAFE_REQUIREMENT_SOURCE）：安装计划中的包「${rawName}==${plannedVer}」缺少 download_info 来源绑定，已终止安装。`,
      );
    }
    if (dl.vcs_info || dl.dir_info) {
      throw new CustomNodeError(
        'E_NODE_UNSAFE_REQUIREMENT_SOURCE',
        422,
        `安全阻断（E_NODE_UNSAFE_REQUIREMENT_SOURCE）：安装计划包含未批准的 VCS/本地目录来源（${rawName}）。`,
      );
    }
    if (typeof dl.url !== 'string' || !dl.url.trim()) {
      throw new CustomNodeError(
        'E_NODE_UNSAFE_REQUIREMENT_SOURCE',
        422,
        `安全阻断（E_NODE_UNSAFE_REQUIREMENT_SOURCE）：安装计划中的包「${rawName}==${plannedVer}」缺少下载 URL，已终止安装。`,
      );
    }

    let parsedUrl: URL;
    let host = '';
    try {
      parsedUrl = new URL(dl.url.trim());
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        throw new Error('bad protocol');
      }
      host = parsedUrl.hostname.toLowerCase();
    } catch {
      throw new CustomNodeError(
        'E_NODE_UNSAFE_REQUIREMENT_SOURCE',
        422,
        `安全阻断（E_NODE_UNSAFE_REQUIREMENT_SOURCE）：安装计划包含非法下载来源 URL（${dl.url}）。`,
      );
    }
    if (!allowedHosts.has(host)) {
      throw new CustomNodeError(
        'E_NODE_UNSAFE_REQUIREMENT_SOURCE',
        422,
        `安全阻断（E_NODE_UNSAFE_REQUIREMENT_SOURCE）：安装计划试图从未批准来源「${host}」下载包「${rawName}」，已终止安装。`,
      );
    }

    // R2-20: Bind every planned artifact to exact filename + SHA-256 digest!
    const rawFilename = decodeURIComponent(path.posix.basename(parsedUrl.pathname));
    if (
      !rawFilename ||
      rawFilename.startsWith('.') ||
      rawFilename.includes('/') ||
      rawFilename.includes('\\') ||
      rawFilename.includes('..') ||
      rawFilename.includes('\0') ||
      !rawFilename.toLowerCase().endsWith('.whl')
    ) {
      throw new CustomNodeError(
        'E_NODE_UNSAFE_REQUIREMENT_SOURCE',
        422,
        `安全阻断（E_NODE_UNSAFE_REQUIREMENT_SOURCE）：安装计划制品文件名非法（${rawFilename || 'empty'}）。`,
      );
    }

    let sha256 = '';
    const hashesObj = dl.archive_info?.hashes;
    if (hashesObj && typeof hashesObj === 'object' && typeof hashesObj.sha256 === 'string') {
      sha256 = hashesObj.sha256.trim().toLowerCase();
    } else if (typeof dl.archive_info?.hash === 'string') {
      const m = /^sha256=([a-f0-9]{64})$/i.exec(dl.archive_info.hash.trim());
      if (m?.[1]) sha256 = m[1].toLowerCase();
    }
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      throw new CustomNodeError(
        'E_NODE_UNVERIFIED_DIGEST',
        422,
        `安全阻断（E_NODE_UNVERIFIED_DIGEST）：安装计划中的制品「${rawName}==${plannedVer}」缺少有效的 SHA-256 摘要绑定，禁止执行无摘要约束安装。`,
      );
    }

    const prevPkg = seenPackages.get(normName);
    if (prevPkg && (prevPkg.version !== plannedVer || prevPkg.sha256 !== sha256)) {
      throw new CustomNodeError(
        'E_NODE_TORCH_PLAN_CONFLICT',
        422,
        `安全阻断（E_NODE_TORCH_PLAN_CONFLICT）：安装计划中包「${rawName}」出现冲突的版本或摘要定义。`,
      );
    }
    if (seenFilenames.has(rawFilename)) {
      throw new CustomNodeError(
        'E_NODE_TORCH_PLAN_CONFLICT',
        422,
        `安全阻断（E_NODE_TORCH_PLAN_CONFLICT）：安装计划包含重复制品文件名「${rawFilename}」。`,
      );
    }
    seenPackages.set(normName, { version: plannedVer, sha256 });
    seenFilenames.add(rawFilename);

    approvedArtifacts.push({
      name: rawName,
      normalizedName: normName,
      version: plannedVer,
      url: parsedUrl.toString(),
      filename: rawFilename,
      sha256,
    });
  }

  return approvedArtifacts;
}

async function defaultSubprocessRunner(params: {
  readonly env?: NodeJS.ProcessEnv;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly onLine?: (line: string) => void;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(params.command, [...params.args], {
      cwd: params.cwd,
      env: params.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const forward = (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) params.onLine?.(trimmed);
      }
    };
    child.stdout?.on('data', forward);
    child.stderr?.on('data', forward);
    const onAbort = () => {
      child.kill();
    };
    params.signal.addEventListener('abort', onAbort, { once: true });
    child.once('error', (err) => {
      params.signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('close', (code) => {
      params.signal.removeEventListener('abort', onAbort);
      if (code === 0) {
        resolve();
      } else {
        reject(
          new CustomNodeError(
            'E_NODE_INSTALL_FAILED',
            500,
            `扩展节点依赖安装失败（exit=${String(code)}）`,
          ),
        );
      }
    });
  });
}

interface StoredCustomNodeTicket {
  readonly ticket: CustomNodeInstallTicket;
  readonly tokenBytes: Buffer;
  readonly expiresAtMs: number;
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

interface PendingNodeRollback {
  info: CustomNodeRollbackRecoveryInfo;
  readonly root: string;
  readonly rootId: string;
  readonly newDirectoryId: string;
  readonly verifyRestored?: () => Promise<void>;
  readonly backupIds: Map<string, string>;
}

async function directoryId(dir: string): Promise<string | null> {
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

export class CustomNodeManager {
  private pendingRollback: PendingNodeRollback | null = null;
  private recovering = false;
  private readonly opts: CustomNodeManagerOptions;
  private readonly now: () => number;
  private readonly subprocessRunner: BootstrapSubprocessRunner;
  private readonly tickets = new Map<string, StoredCustomNodeTicket>();
  private currentJob: CustomNodeJobSnapshot | null = null;
  private activeRunPromise: Promise<CustomNodeJobSnapshot> | null = null;

  constructor(options: CustomNodeManagerOptions) {
    this.opts = options;
    this.now = options.now ?? (() => Date.now());
    this.subprocessRunner = options.subprocessRunner ?? defaultSubprocessRunner;
  }

  getActiveJob(): CustomNodeJobSnapshot | null {
    return this.sanitizeJobForPublic(this.currentJob);
  }

  /** R2-01: Strips `confirmationToken` from any snapshot broadcast over SSE, initial snapshots, or Agent Tools. */
  sanitizeJobForPublic(job: CustomNodeJobSnapshot | null): CustomNodeJobSnapshot | null {
    if (!job) return null;
    if (!job.ticket) return job;
    const { confirmationToken: _stripped, ...safeTicket } = job.ticket;
    void _stripped;
    return {
      ...job,
      ticket: safeTicket,
    };
  }

  sanitizeJobForAgent(job: CustomNodeJobSnapshot | null): CustomNodeJobSnapshot | null {
    return this.sanitizeJobForPublic(job);
  }

  /** R2-01: Dedicated human-UI credential claim for an active awaiting_confirmation custom-node install ticket. */
  claimConfirmationToken(ticketId: string): {
    readonly ticketId: string;
    readonly confirmationToken: string;
    readonly expiresAt: string;
  } {
    const stored = this.tickets.get(ticketId.trim());
    if (!stored || this.now() > stored.expiresAtMs) {
      this.tickets.delete(ticketId.trim());
      throw new CustomNodeError(
        'E_NODE_CONFIRMATION_REQUIRED',
        404,
        '未找到有效的扩展安装确认单或已过期，请重新生成确认单。',
      );
    }
    return {
      ticketId: stored.ticket.ticketId,
      confirmationToken: stored.tokenBytes.toString('utf8'),
      expiresAt: stored.ticket.expiresAt,
    };
  }

  async waitForIdle(): Promise<CustomNodeJobSnapshot | null> {
    if (this.activeRunPromise) {
      await this.activeRunPromise.catch(() => {});
    }
    return this.currentJob;
  }

  async listNodes(): Promise<readonly InstalledCustomNodeStatus[]> {
    const env = this.opts.getTargetEnvironment();
    const objectInfo = this.opts.queryRuntimeObjectInfo
      ? await this.opts.queryRuntimeObjectInfo().catch(() => null)
      : null;

    return CURATED_CUSTOM_NODE_PACKS.map((spec) => {
      const enabledDir = path.join(env.customNodesDir, spec.dirName);
      const disabledDir = path.join(env.customNodesDir, `${spec.dirName}.disabled`);
      let state: InstalledCustomNodeStatus['state'] = 'not_installed';
      let installedPath: string | null = null;

      if (existsSync(enabledDir)) {
        state = 'installed_enabled';
        installedPath = enabledDir;
      } else if (existsSync(disabledDir)) {
        state = 'installed_disabled';
        installedPath = disabledDir;
      }

      const runtimeLoaded =
        objectInfo !== null
          ? spec.nodeId === 'comfyui_impact_pack'
            ? verifyImpactPackObjectInfoSchema(objectInfo) && (env.simulatorMode === 'rx9070xt_twin' ||
              (env.pinnedImpactAtStart === true && hasPinnedImpactModuleOrigin(objectInfo)))
            : spec.verifyNodeClasses.every((cls) =>
                Object.prototype.hasOwnProperty.call(objectInfo, cls),
              )
          : null;

      return {
        ...spec,
        state,
        installedPath,
        runtimeLoaded,
      };
    });
  }

  async getEnabledNodeIds(): Promise<readonly CuratedCustomNodeId[]> {
    const env = this.opts.getTargetEnvironment();
    const all = await this.listNodes();
    const enabled: CuratedCustomNodeId[] = [];
    for (const node of all) {
      if (node.state !== 'installed_enabled') continue;
      if (node.nodeId === 'comfyui_impact_pack') {
        // R2-25: Distinguish directory existence from verified Impact-Pack 512/64 decode capability!
        // Unknown version (missing/mismatched receipt), unconfirmed node schema, OR unavailable probe
        // (`runtimeLoaded !== true`) MUST NOT be reported as verified enabled!
        if (node.runtimeLoaded !== true) {
          continue;
        }
        if (env.simulatorMode !== 'rx9070xt_twin') {
          const receiptOk = await verifyImpactPackPinnedReceipt(
            env.customNodesDir,
            this.opts.trustedArchiveSha256Overrides?.comfyui_impact_pack,
          );
          if (!receiptOk) {
            continue;
          }
        }
        enabled.push(node.nodeId);
        continue;
      }
      if (node.runtimeLoaded !== false) {
        enabled.push(node.nodeId);
      }
    }
    return enabled;
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const reason = signal.reason;
    if (reason instanceof Error) {
      if (reason.name !== 'AbortError') {
        const wrapped = new Error(reason.message || 'Custom node operation aborted');
        wrapped.name = 'AbortError';
        throw wrapped;
      }
      throw reason;
    }
    const err = new Error(typeof reason === 'string' && reason ? reason : 'Custom node operation aborted');
    err.name = 'AbortError';
    throw err;
  }

  async prepareInstall(params: {
    readonly selectedNodes: readonly unknown[];
    readonly origin?: 'ui' | 'agent_tool';
    readonly signal?: AbortSignal;
  }): Promise<CustomNodeJobSnapshot> {
    this.throwIfAborted(params.signal);
    if (this.pendingRollback || this.currentJob?.status === 'running') {
      throw new CustomNodeError(
        'E_NODE_BUSY',
        409,
        '当前已有扩展节点安装任务正在执行，请等待完成后再试。',
      );
    }

    const selectedNodes: CuratedCustomNodeId[] = [];
    for (const raw of params.selectedNodes ?? []) {
      if (!isCuratedCustomNodeId(raw)) {
        throw new CustomNodeError(
          'E_NODE_NOT_WHITELISTED',
          400,
          `安全白名单拦截：禁止安装非受控扩展节点「${String(raw)}」（仅允许四大锁定版本开源扩展包）。`,
        );
      }
      if (!selectedNodes.includes(raw)) {
        selectedNodes.push(raw);
      }
    }

    if (selectedNodes.length === 0) {
      throw new CustomNodeError('E_NODE_NOT_WHITELISTED', 400, '请至少勾选 1 个要安装的扩展节点包。');
    }

    const env = this.opts.getTargetEnvironment();
    const sim = await this.resolveActiveSimulator();
    this.throwIfAborted(params.signal);
    const nowMs = this.now();
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + TICKET_TTL_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const ticketId = `cnode_${randomBytes(8).toString('hex')}`;
    const confirmationToken = randomBytes(24).toString('hex');

    // R2-08: Bind each selected node's pinned version/commit & verified SHA-256 digest into the approval ticket!
    const pinnedArchives: Partial<Record<CuratedCustomNodeId, CustomNodePinnedArchiveBinding>> = {};
    for (const id of selectedNodes) {
      const spec = CURATED_CUSTOM_NODE_PACK_MAP[id];
      const overrideSha = this.opts.trustedArchiveSha256Overrides?.[id];
      const simSha =
        sim && typeof (sim as { getExpectedArchiveSha256?: (nid: CuratedCustomNodeId) => string }).getExpectedArchiveSha256 === 'function'
          ? (sim as { getExpectedArchiveSha256: (nid: CuratedCustomNodeId) => string }).getExpectedArchiveSha256(id)
          : null;
      const rawSha = (overrideSha ?? simSha ?? spec.trustedArchiveSha256 ?? '').trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(rawSha)) {
        throw new CustomNodeError(
          'E_NODE_UNVERIFIED_DIGEST',
          422,
          `安全拦截（E_NODE_UNVERIFIED_DIGEST）：扩展节点「${spec.titleZh}」(${spec.pinnedTag}) 缺少已核验的可信 SHA-256 摘要，禁止签发可执行代码安装单。`,
        );
      }
      pinnedArchives[id] = {
        nodeId: id,
        pinnedTag: spec.pinnedTag,
        pinnedCommit: spec.pinnedCommit,
        archiveSha256: rawSha,
      };
    }

    const estimatedTotalBytes = selectedNodes.reduce(
      (sum, id) => sum + CURATED_CUSTOM_NODE_PACK_MAP[id].estimatedSizeBytes,
      0,
    );

    const ticket: CustomNodeInstallTicket = {
      ticketId,
      comfyCodeDir: env.comfyCodeDir,
      customNodesDir: env.customNodesDir,
      pythonExecPath: env.pythonExecPath,
      detectedTorchVersion: env.detectedTorchVersion,
      torchPinProtected: true,
      selectedNodes,
      pinnedArchives,
      estimatedTotalBytes,
      confirmationRequired: true,
      confirmationToken,
      issuedAt,
      expiresAt,
    };

    this.throwIfAborted(params.signal);
    this.tickets.set(ticketId, {
      ticket,
      tokenBytes: Buffer.from(confirmationToken, 'utf8'),
      expiresAtMs,
    });

    const origin = params.origin ?? 'ui';
    const snapshot: CustomNodeJobSnapshot = {
      jobId: ticketId,
      status: 'awaiting_confirmation',
      selectedNodes,
      activeNodeId: null,
      overallPercent: 0,
      stepDetailZh: '等待人工核对扩展包清单与 Torch 版本保护锁后点击确认安装',
      torchPinSummaryZh: env.detectedTorchVersion
        ? `已开启 PyTorch 版本防覆盖锁（锁定 torch==${env.detectedTorchVersion}，自动剔除第三方裸 torch 依赖）`
        : '已开启 PyTorch 防覆盖过滤（自动剥离第三方 requirements.txt 中的裸 torch/torchvision/torchaudio）',
      logTail: [],
      ticket,
      errorZh: null,
      origin,
      updatedAt: issuedAt,
    };

    const publicSnapshot = this.sanitizeJobForPublic(snapshot)!;
    this.currentJob = publicSnapshot;
    this.emitProgress(publicSnapshot);
    return snapshot;
  }

  async startApprovedInstall(params: {
    readonly ticketId: string;
    readonly confirmationToken: string;
    readonly userConfirmed: boolean;
  }): Promise<CustomNodeJobSnapshot> {
    if (this.pendingRollback || this.currentJob?.status === 'running') {
      throw new CustomNodeError('E_NODE_BUSY', 409, '已有扩展节点安装任务正在运行中。');
    }

    if (params.userConfirmed !== true || !params.ticketId || !params.confirmationToken) {
      throw new CustomNodeError(
        'E_NODE_CONFIRMATION_REQUIRED',
        403,
        '扩展节点安装必须经用户在界面点击确认并携带有效单会话 confirmationToken。',
      );
    }

    const stored = this.tickets.get(params.ticketId);
    if (!stored) {
      throw new CustomNodeError(
        'E_NODE_CONFIRMATION_REQUIRED',
        403,
        '安装确认单不存在或已使用失效，请重新生成确认单。',
      );
    }

    if (this.now() > stored.expiresAtMs) {
      this.tickets.delete(params.ticketId);
      throw new CustomNodeError(
        'E_NODE_CONFIRMATION_REQUIRED',
        403,
        '安装确认单已过期（30 分钟有效），请重新发起。',
      );
    }

    const candidateBytes = Buffer.from(params.confirmationToken, 'utf8');
    if (
      candidateBytes.length !== stored.tokenBytes.length ||
      !timingSafeEqual(candidateBytes, stored.tokenBytes)
    ) {
      throw new CustomNodeError(
        'E_NODE_CONFIRMATION_REQUIRED',
        403,
        'confirmationToken 校验失败，拒绝安装扩展节点。',
      );
    }

    // Consume single-use ticket immediately
    this.tickets.delete(params.ticketId);
    const { confirmationToken: _used, ...safeTicket } = stored.ticket;

    const runningSnap: CustomNodeJobSnapshot = {
      jobId: safeTicket.ticketId,
      status: 'running',
      selectedNodes: safeTicket.selectedNodes,
      activeNodeId: safeTicket.selectedNodes[0] ?? null,
      overallPercent: 5,
      stepDetailZh: '正在初始化受控扩展节点安装管线…',
      torchPinSummaryZh: this.currentJob?.torchPinSummaryZh ?? null,
      logTail: ['✓ 人工确认单校验通过，启动免 Git 安全归档安装与 Torch 版本保护锁'],
      ticket: safeTicket,
      errorZh: null,
      origin: this.currentJob?.origin ?? 'ui',
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.currentJob = runningSnap;
    this.emitProgress(runningSnap);

    const runPromise = this.executeInstallPipeline(safeTicket).finally(() => {
      if (this.activeRunPromise === runPromise) {
        this.activeRunPromise = null;
      }
    });
    this.activeRunPromise = runPromise;
    return await runPromise;
  }

  /** Simulated uninstall keeps a recoverable, disabled copy outside the catalog names. */
  async uninstallSimulatedNode(nodeId: CuratedCustomNodeId): Promise<readonly InstalledCustomNodeStatus[]> {
    const env = this.opts.getTargetEnvironment();
    if (env.simulatorMode !== 'rx9070xt_twin' || !isCuratedCustomNodeId(nodeId))
      throw new CustomNodeError('E_NODE_NOT_WHITELISTED', 400, '仅允许卸载仿真沙盒内的白名单节点。');
    if (this.pendingRollback || this.currentJob?.status === 'running')
      throw new CustomNodeError('E_NODE_BUSY', 409, '请先完成扩展安装或回滚恢复。');
    const dir = path.resolve(env.customNodesDir, CURATED_CUSTOM_NODE_PACK_MAP[nodeId].dirName);
    for (const target of [dir, dir + '.disabled']) {
      if (existsSync(target)) await rename(target, dir + '.removed-' + randomBytes(6).toString('hex') + '.disabled');
    }
    await this.opts.onInstalledNodesChanged?.(await this.getEnabledNodeIds());
    return this.listNodes();
  }

  async toggleNode(params: {
    readonly nodeId: unknown;
    readonly enabled: boolean;
  }): Promise<readonly InstalledCustomNodeStatus[]> {
    if (this.pendingRollback || this.currentJob?.status === 'running') {
      throw new CustomNodeError('E_NODE_BUSY', 409, '请先完成扩展安装或回滚恢复。');
    }
    if (!isCuratedCustomNodeId(params.nodeId)) {
      throw new CustomNodeError(
        'E_NODE_NOT_WHITELISTED',
        400,
        `非白名单扩展节点 ID：${String(params.nodeId)}`,
      );
    }
    const spec = CURATED_CUSTOM_NODE_PACK_MAP[params.nodeId];
    const env = this.opts.getTargetEnvironment();
    const baseRoot = path.resolve(env.customNodesDir);
    const enabledPath = path.join(baseRoot, spec.dirName);
    const disabledPath = path.join(baseRoot, `${spec.dirName}.disabled`);

    if (!isPathInsideRoot(baseRoot, enabledPath) || !isPathInsideRoot(baseRoot, disabledPath)) {
      throw new CustomNodeError('E_NODE_ZIP_SLIP', 422, '扩展节点目录路径越界。');
    }

    if (params.enabled) {
      if (existsSync(enabledPath)) {
        // Already enabled
      } else if (existsSync(disabledPath)) {
        await rename(disabledPath, enabledPath);
      } else {
        throw new CustomNodeError(
          'E_NODE_NOT_INSTALLED',
          404,
          `扩展节点「${spec.titleZh}」尚未安装，无法启用。`,
        );
      }
    } else {
      if (existsSync(disabledPath)) {
        // Already disabled
      } else if (existsSync(enabledPath)) {
        await rename(enabledPath, disabledPath);
      } else {
        throw new CustomNodeError(
          'E_NODE_NOT_INSTALLED',
          404,
          `扩展节点「${spec.titleZh}」尚未安装，无法停用。`,
        );
      }
    }

    const enabledIds = await this.getEnabledNodeIds();
    await this.opts.onInstalledNodesChanged?.(enabledIds);
    return await this.listNodes();
  }

  /**
   * W3R6-02: Retryable recovery for an incomplete publish rollback (`E_NODE_ROLLBACK_INCOMPLETE`).
   * Once transient file locks / permissions are cleared, removes any uncommitted failed destination
   * and restores every retained backup back to its original path inside `custom_nodes`.
   */
  async retryRollbackRecovery(
    recovery: Pick<CustomNodeRollbackRecoveryInfo, 'jobId'>,
  ): Promise<{ readonly restoredPaths: readonly string[]; readonly cleanedPaths: readonly string[] }> {
    const pending = this.pendingRollback;
    if (!pending || pending.info.jobId !== recovery.jobId || this.recovering ||
        this.currentJob?.jobId !== recovery.jobId) {
      throw new CustomNodeError('E_NODE_BUSY', 409, '恢复记录已失效或正在处理。');
    }
    this.recovering = true;
    try {
      return await this.restorePendingRollback(pending);
    } finally {
      this.recovering = false;
    }
  }

  private async restorePendingRollback(pending: PendingNodeRollback) {
    const { root, info } = pending;
    const rollbackRm = this.opts.publishOps?.rollbackRm ?? rm;
    const rollbackRename = this.opts.publishOps?.rollbackRename ?? rename;
    const checkRoot = async () => {
      const envRoot = path.resolve(this.opts.getTargetEnvironment().customNodesDir);
      const valid = await validateLocalFilesystemPath(envRoot, {
        labelZh: '扩展恢复根目录', requireExists: true, expectKind: 'dir',
      });
      if (path.relative(root, valid.realPath) !== '' || await directoryId(root) !== pending.rootId) {
        throw new Error('恢复根目录身份已改变');
      }
    };

    const restoredPaths: string[] = [];
    const cleanedPaths: string[] = [];
    const unrestoredPaths: string[] = [];
    const retainedBackups: CustomNodeRollbackBackupEntry[] = [];
    const failures: string[] = [];
    for (const target of info.unrestoredPaths) {
      const backup = info.retainedBackups.find(b => b.targetPath === target);
      try {
        await checkRoot();
        if (path.dirname(target) !== root || (backup && path.dirname(backup.backupPath) !== root)) {
          throw new Error('恢复目标超出当前作业目录');
        }
        const targetId = await directoryId(target);
        const originalId = backup && pending.backupIds.get(backup.backupPath);
        if (backup) {
          const backupId = await directoryId(backup.backupPath);
          if (!backupId && originalId && targetId === originalId) {
            restoredPaths.push(target);
            continue;
          }
          if (!originalId || backupId !== originalId) throw new Error('原安装备份缺失或身份已改变');
        }
        if (targetId) {
          if (targetId !== pending.newDirectoryId) throw new Error('目标目录不属于本次失败的发布');
          await checkRoot();
          if (await directoryId(target) !== targetId) throw new Error('恢复目标已改变');
          await rollbackRm(target, { recursive: true, force: true });
          if (await directoryId(target) !== null) throw new Error('未提交目录仍存在');
          cleanedPaths.push(target);
        }
        if (backup) {
          await checkRoot();
          if (await directoryId(backup.backupPath) !== originalId || await directoryId(target) !== null) {
            throw new Error('备份或目标目录已改变');
          }
          await rollbackRename(backup.backupPath, target);
          if (await directoryId(target) !== originalId || await directoryId(backup.backupPath) !== null) {
            throw new Error('原安装目录未恢复');
          }
          restoredPaths.push(target);
        }
      } catch (err) {
        failures.push(target + '：' + (err instanceof Error ? err.message : String(err)));
        unrestoredPaths.push(target);
        if (backup) retainedBackups.push(backup);
      }
    }
    if (!failures.length && pending.verifyRestored) {
      try {
        await checkRoot();
        await pending.verifyRestored();
      } catch (err) {
        failures.push('原安装信任核验失败：' + (err instanceof Error ? err.message : String(err)));
        unrestoredPaths.push(...info.unrestoredPaths);
        retainedBackups.push(...info.retainedBackups);
      }
    }
    if (failures.length) {
      pending.info = { ...info, unrestoredPaths, retainedBackups, failures };
      const recovery = structuredClone(pending.info);
      const detail = '扩展回滚未完成（原始错误：' + info.originalError + '）：' + failures.join('；') +
        '；保留备份：' + retainedBackups.map(b => b.backupPath).join(', ');
      this.currentJob = { ...this.currentJob!, rollbackRecovery: recovery, errorZh: detail };
      this.emitProgress(this.currentJob);
      throw new CustomNodeError('E_NODE_ROLLBACK_INCOMPLETE', 500, detail, recovery);
    }
    this.pendingRollback = null;
    this.currentJob = {
      ...this.currentJob!, rollbackRecovery: null, stepDetailZh: '扩展安装失败，已恢复原安装',
      errorZh: info.originalError, updatedAt: new Date(this.now()).toISOString(),
    };
    this.emitProgress(this.currentJob);
    await this.opts.onInstalledNodesChanged?.(await this.getEnabledNodeIds());
    return { restoredPaths, cleanedPaths };
  }

  private emitProgress(snap: CustomNodeJobSnapshot): void {
    const safeSnap = this.sanitizeJobForPublic(snap);
    if (safeSnap) {
      this.opts.onProgress?.(safeSnap);
    }
  }

  private pushLog(line: string, patch?: Partial<CustomNodeJobSnapshot>): void {
    if (!this.currentJob) return;
    const nextLogs = [...this.currentJob.logTail, line].slice(-MAX_LOG_LINES);
    const next: CustomNodeJobSnapshot = {
      ...this.currentJob,
      ...patch,
      logTail: nextLogs,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.currentJob = next;
    this.emitProgress(next);
  }

  private async resolveActiveSimulator(): Promise<CustomNodeSimulator | null> {
    if (this.opts.simulator) {
      await this.opts.simulator.start();
      return this.opts.simulator;
    }
    if (this.opts.resolveSimulator) {
      return await this.opts.resolveSimulator();
    }
    return null;
  }

  private buildOutboundPolicy(simOrigin?: string): OutboundPolicy {
    return buildArchivePolicy(this.opts, simOrigin);
  }

  private verifyArchiveSha256OrThrow(
    zipBytes: Buffer,
    expectedSha256: string,
    nodeLabel: string,
    sourceUrl: string,
  ): void {
    const normalizedExpected = expectedSha256.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(normalizedExpected)) {
      throw new CustomNodeError(
        'E_NODE_UNVERIFIED_DIGEST',
        422,
        `安全拦截（E_NODE_UNVERIFIED_DIGEST）：审批单缺少有效的 SHA-256 绑定摘要（${nodeLabel}）。`,
      );
    }
    const actualSha256 = createHash('sha256').update(zipBytes).digest('hex');
    const expBuf = Buffer.from(normalizedExpected, 'utf8');
    const actBuf = Buffer.from(actualSha256, 'utf8');
    if (expBuf.length !== actBuf.length || !timingSafeEqual(expBuf, actBuf)) {
      throw new CustomNodeError(
        'E_NODE_ARCHIVE_HASH_MISMATCH',
        422,
        `安全阻断（E_NODE_ARCHIVE_HASH_MISMATCH）：扩展归档「${nodeLabel}」来源（${sourceUrl}）的 SHA-256 摘要校验失败（期望 ${normalizedExpected.slice(0, 16)}…，实际 ${actualSha256.slice(0, 16)}…），已在解压前拒绝安装。`,
      );
    }
  }

  private async downloadArchiveBuffer(params: {
    readonly urls: readonly string[];
    readonly policy: OutboundPolicy;
    readonly proxyUrl: string;
    readonly signal: AbortSignal;
    readonly expectedSha256: string;
    readonly nodeLabel: string;
  }): Promise<Buffer> {
    let lastErr: unknown = null;
    for (const url of params.urls) {
      try {
        const resp = await performSafeHttpRequest({
          url,
          method: 'GET',
          policy: params.policy,
          timeoutMs: 120_000,
          connectTimeoutMs: this.opts.archiveConnectTimeoutMs ?? this.opts.connectTimeoutMs ?? 10_000,
          signal: params.signal,
          resolveProxyUrl: (target) => resolveSmartOutboundProxyUrl(target, {
            proxyUrl: params.proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader,
          }),
          ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
        });
        if (resp.status < 200 || resp.status >= 300) {
          resp.bodyStream.destroy();
          resp.dispose();
          throw new Error(`HTTP ${resp.status} when fetching ${url}`);
        }
        const archiveBytes = await readSafeStreamToBuffer(resp, MAX_ZIP_BYTES, {
          signal: params.signal, idleReadTimeoutMs: this.opts.archiveIdleTimeoutMs ?? this.opts.idleChunkTimeoutMs ?? 15_000,
        });
        // R2-08: Verify SHA-256 against the ticket-bound digest for EVERY mirror & upstream response BEFORE extraction!
        this.verifyArchiveSha256OrThrow(
          archiveBytes,
          params.expectedSha256,
          params.nodeLabel,
          url,
        );
        return archiveBytes;
      } catch (err) {
        if (params.signal.aborted || err instanceof CustomNodeError) {
          throw err;
        }
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('下载扩展节点归档包失败');
  }

  private async executeInstallPipeline(
    ticket: Omit<CustomNodeInstallTicket, 'confirmationToken'>,
  ): Promise<CustomNodeJobSnapshot> {
    const abortCtrl = new AbortController();
    const env = this.opts.getTargetEnvironment();
    const sim = await this.resolveActiveSimulator();
    const simOrigin = sim?.baseUrl || undefined;
    const simUrlMap = sim?.buildUrlMap();
    const policy = this.buildOutboundPolicy(simOrigin);
    const proxyUrl = simOrigin ? '' : env.proxyUrl.trim();
    const pypiIndex = this.opts.pypiIndexUrl ?? 'https://pypi.tuna.tsinghua.edu.cn/simple';

    const baseCustomNodesDir = path.resolve(ticket.customNodesDir);
    const stagingParent = path.join(canonicalTmpdir(), `dsh-cnode-stage-${ticket.ticketId}`);

    try {
      await mkdir(baseCustomNodesDir, { recursive: true });
      await mkdir(stagingParent, { recursive: true });

      const sessionAuthorizedExtensions: VerifiedExtensionTrustRecord[] = [];
      const buildMergedNodeTrustContext = (): ExecutionTrustContext | undefined => {
        if (!this.opts.trustContext && !this.opts.dshHome && sessionAuthorizedExtensions.length === 0) {
          return undefined;
        }
        return {
          ...this.opts.trustContext,
          ...(this.opts.dshHome && !this.opts.trustContext?.dshHome
            ? { dshHome: this.opts.dshHome }
            : {}),
          ...(sessionAuthorizedExtensions.length > 0
            ? {
                trustRecords: [
                  ...(this.opts.trustContext?.trustRecords ?? []),
                  ...sessionAuthorizedExtensions,
                ],
              }
            : {}),
        };
      };

      const totalCount = ticket.selectedNodes.length;
      for (let i = 0; i < totalCount; i += 1) {
        const nodeId = ticket.selectedNodes[i]!;
        const spec = CURATED_CUSTOM_NODE_PACK_MAP[nodeId];
        const basePct = Math.round((i / totalCount) * 85) + 8;

        this.pushLog(`正在下载锁定版本归档：${spec.titleZh} (${spec.pinnedTag})`, {
          activeNodeId: nodeId,
          overallPercent: basePct,
          stepDetailZh: `正在下载 ${spec.dirName} (${spec.pinnedTag})…`,
        });

        const expectedBinding = ticket.pinnedArchives?.[nodeId];
        if (!expectedBinding || !/^[a-f0-9]{64}$/i.test(expectedBinding.archiveSha256)) {
          throw new CustomNodeError(
            'E_NODE_UNVERIFIED_DIGEST',
            422,
            `安全拦截（E_NODE_UNVERIFIED_DIGEST）：审批单缺少扩展「${spec.titleZh}」的可信 SHA-256 摘要绑定，拒绝下载与解压。`,
          );
        }

        const candidateUrls = simUrlMap
          ? [simUrlMap[nodeId]]
          : buildGithubArchiveCandidateUrls(spec.fallbackZipUrl, {
              domesticPreferred: true, customMirrorPrefix: this.opts.getGithubMirrorPrefix?.(),
            });
        const zipBytes = await this.downloadArchiveBuffer({
          urls: candidateUrls,
          policy,
          proxyUrl,
          signal: abortCtrl.signal,
          expectedSha256: expectedBinding.archiveSha256,
          nodeLabel: `${spec.dirName}@${expectedBinding.pinnedTag}`,
        });

        // Defense-in-depth re-check right before safe extraction
        this.verifyArchiveSha256OrThrow(
          zipBytes,
          expectedBinding.archiveSha256,
          `${spec.dirName}@${expectedBinding.pinnedTag}`,
          candidateUrls[0] ?? spec.fallbackZipUrl,
        );

        // W3R5-01: Derive the expected executable source manifest directly from the verified archive in memory!
        const expectedArchiveExtManifest =
          env.simulatorMode !== 'rx9070xt_twin'
            ? computeExecutableSourceManifestFromZipBuffer(zipBytes, {
                stripSingleTopFolder: true,
                excludeCustomNodeSubdirs: false,
              })
            : null;

        const nodeStageDir = path.join(stagingParent, spec.dirName);

        try {
          await extractZipBufferSafe(zipBytes, nodeStageDir, {
            stripSingleTopFolder: true,
            trustedRootDir: stagingParent,
          });
        } catch (zipErr) {
          if (zipErr instanceof BootstrapError && zipErr.code === 'E_BOOTSTRAP_ZIP_SLIP') {
            throw new CustomNodeError(
              'E_NODE_ZIP_SLIP',
              422,
              `Zip-Slip 路径穿越安全阻断（${spec.dirName}）：${zipErr.message}`,
            );
          }
          throw zipErr;
        }

        // Inspect requirements.txt & enforce PEP 508 source safety + mandatory GPU Torch Lock + dry-run plan verification (R2-20)!
        const reqFilePath = path.join(nodeStageDir, 'requirements.txt');
        if (existsSync(reqFilePath)) {
          const rawReqTxt = await readFile(reqFilePath, 'utf8');
          const pyCmd =
            ticket.pythonExecPath || (process.platform === 'win32' ? 'python.exe' : 'python3');
          const mergedNodeTrustCtx = buildMergedNodeTrustContext();
          let verifiedPyCmd = pyCmd;
          if (env.simulatorMode !== 'rx9070xt_twin') {
            const verifiedPy = await verifyTrustedPythonInterpreter({
              pythonExecPath: pyCmd,
              comfyInstallDir: ticket.comfyCodeDir,
              ...(this.opts.dshHome ? { dshHome: this.opts.dshHome } : {}),
              ...(mergedNodeTrustCtx ? { trustContext: mergedNodeTrustCtx } : {}),
            });
            verifiedPyCmd = verifiedPy.pythonExecPath;
          }

          // Resolve existing GPU stack versions before validating requirements & install plan
          const lockedGpuStack: Record<string, string> = {};
          if (ticket.detectedTorchVersion?.trim()) {
            lockedGpuStack.torch = ticket.detectedTorchVersion.trim();
          }
          if (this.opts.gpuStackProbe) {
            const probed = await this.opts.gpuStackProbe(verifiedPyCmd).catch(() => ({}));
            for (const [k, v] of Object.entries(probed)) {
              const norm = normalizePipPackageName(k);
              if (PROTECTED_TORCH_PACKAGES.has(norm) && typeof v === 'string' && v.trim()) {
                lockedGpuStack[norm] = v.trim();
              }
            }
          } else if (
            !lockedGpuStack.torch &&
            env.simulatorMode !== 'rx9070xt_twin' &&
            !this.opts.subprocessRunner
          ) {
            // Probe live Python environment for installed GPU stack versions
            const probeLines: string[] = [];
            await defaultSubprocessRunner({
              command: verifiedPyCmd,
              args: [
                '-c',
                'import importlib.metadata as m, json; pkgs=["torch","torchvision","torchaudio","rocm-sdk-core","rocm-sdk-devel","rocm-sdk-libraries-custom"]; out={}; [out.__setitem__(p, m.version(p)) for p in pkgs if any(d.metadata.get("Name","").lower().replace("_","-")==p for d in m.distributions())]; print(json.dumps(out))',
              ],
              cwd: nodeStageDir,
              signal: abortCtrl.signal,
              onLine: (l) => probeLines.push(l),
            }).catch(() => {});
            try {
              const lastJson = probeLines[probeLines.length - 1] ?? '{}';
              const parsedStack = JSON.parse(lastJson) as Record<string, unknown>;
              for (const [k, v] of Object.entries(parsedStack)) {
                const norm = normalizePipPackageName(k);
                if (PROTECTED_TORCH_PACKAGES.has(norm) && typeof v === 'string' && v.trim()) {
                  lockedGpuStack[norm] = v.trim();
                }
              }
            } catch {
              // treat unparseable probe output as unconfirmed
            }
          }

          const torchGuarded = buildTorchPinConstraintAndFilteredReqs(
            rawReqTxt,
            lockedGpuStack.torch ?? null,
            lockedGpuStack,
          );
          if (torchGuarded.rejectedDirectSources.length > 0) {
            throw new CustomNodeError(
              'E_NODE_UNSAFE_REQUIREMENT_SOURCE',
              422,
              `安全阻断（E_NODE_UNSAFE_REQUIREMENT_SOURCE）：扩展「${spec.dirName}」的 requirements.txt 包含未批准的直接 URL/VCS/本地来源依赖 [${torchGuarded.rejectedDirectSources.join(', ')}]，已终止安装。`,
            );
          }
          if (torchGuarded.strippedPackages.length > 0) {
            this.pushLog(
              `Torch 防覆盖锁已剥离危险重装项 [${torchGuarded.strippedPackages.join(', ')}]（保护本机 GPU 版 PyTorch）`,
            );
          }

          if (torchGuarded.hasRemainingRequirements) {
            const shouldExecutePip =
              env.simulatorMode !== 'rx9070xt_twin' || Boolean(this.opts.subprocessRunner);
            if (shouldExecutePip && (!lockedGpuStack.torch || !torchGuarded.constraintContent)) {
              throw new CustomNodeError(
                'E_NODE_TORCH_LOCK_REQUIRED',
                422,
                `安全阻断（E_NODE_TORCH_LOCK_REQUIRED）：无法确认本机 GPU 版 PyTorch 版本（detectedTorchVersion 为空且探测失败），禁止在无 Torch 锁保护下执行 pip 依赖安装。`,
              );
            }

            const filteredReqPath = path.join(stagingParent, `${spec.dirName}.filtered-reqs.txt`);
            await writeFile(filteredReqPath, torchGuarded.filteredRequirementsTxt, 'utf8');

            const pipArgs: string[] = [
              '-m',
              'pip',
              'install',
              '-r',
              filteredReqPath,
              '--upgrade-strategy',
              'only-if-needed',
              '-i',
              pypiIndex,
              ...PIP_FLAGS,
            ];

            if (torchGuarded.constraintContent) {
              const constraintPath = path.join(stagingParent, `${spec.dirName}.torch-lock.txt`);
              await writeFile(constraintPath, torchGuarded.constraintContent, 'utf8');
              pipArgs.push('-c', constraintPath);
            }

            if (shouldExecutePip) {
              // R2-20: ALWAYS execute dry-run plan review (for BOTH default AND injected subprocessRunner!),
              // bind the complete approved artifact set to exact versions & SHA-256 digests, download & hash-verify
              // every artifact locally, and execute real install strictly offline (`--no-index --no-deps --require-hashes`)!
              const planReportPath = path.join(stagingParent, `${spec.dirName}.pip-plan.json`);
              const dryRunArgs = [
                '-m',
                'pip',
                'install',
                '--dry-run',
                '--only-binary=:all:',
                '--report',
                planReportPath,
                ...pipArgs.slice(3),
              ];
              if (this.opts.pipDryRunPlanRunner) {
                await this.opts.pipDryRunPlanRunner({
                  command: verifiedPyCmd,
                  env: pipEnvironment(pypiIndex, { proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader }),
                  args: dryRunArgs,
                  reportPath: planReportPath,
                  cwd: nodeStageDir,
                  signal: abortCtrl.signal,
                });
              } else {
                await this.subprocessRunner({
                  command: verifiedPyCmd,
                  env: pipEnvironment(pypiIndex, { proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader }),
                  args: dryRunArgs,
                  cwd: nodeStageDir,
                  signal: abortCtrl.signal,
                  onLine: (l) => this.pushLog(l),
                });
              }
              if (!existsSync(planReportPath)) {
                throw new CustomNodeError(
                  'E_NODE_TORCH_PLAN_CONFLICT',
                  422,
                  `安全阻断（E_NODE_TORCH_PLAN_CONFLICT）：pip dry-run 未生成安装计划报告，无法证实 GPU 版 Torch 保持原版本与制品摘要，已终止安装。`,
                );
              }
              const planJsonText = await readFile(planReportPath, 'utf8');
              const approvedArtifacts = validatePipInstallPlanJson({
                reportJsonText: planJsonText,
                lockedGpuStack,
                allowedIndexUrl: pypiIndex,
                ...(this.opts.allowedOutboundOrigins
                  ? { allowedOrigins: this.opts.allowedOutboundOrigins }
                  : {}),
              });

              if (approvedArtifacts.length > 0) {
                const localArtifactsDir = path.join(
                  stagingParent,
                  `${spec.dirName}.verified-artifacts`,
                );
                await mkdir(localArtifactsDir, { recursive: true });

                const pipAllowedOrigins = new Set<string>([
                  'https://pypi.org',
                  'https://files.pythonhosted.org',
                  ...(this.opts.allowedOutboundOrigins ?? []),
                ]);
                try {
                  pipAllowedOrigins.add(new URL(pypiIndex).origin);
                } catch {
                  // ignore malformed index URL
                }
                const pipDownloadPolicy: OutboundPolicy = {
                  allowedOrigins: pipAllowedOrigins,
                  ...(this.opts.dnsLookup ? { dnsLookup: this.opts.dnsLookup } : {}),
                };

                const lockLines: string[] = [];
                for (const artifact of approvedArtifacts) {
                  this.throwIfAborted(abortCtrl.signal);
                  const resp = await performSafeHttpRequest({
                    url: artifact.url,
                    method: 'GET',
                    policy: pipDownloadPolicy,
                    timeoutMs: 300_000,
                    signal: abortCtrl.signal,
                    resolveProxyUrl: (target) => resolveSmartOutboundProxyUrl(target, {
                      proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader,
                    }),
                    ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
                  });
                  let artifactBytes: Buffer;
                  try {
                    if (resp.status !== 200) {
                      throw new CustomNodeError(
                        'E_NODE_INSTALL_FAILED',
                        502,
                        `下载已批准依赖制品「${artifact.filename}」失败（HTTP ${resp.status}），已终止真实安装。`,
                      );
                    }
                    const chunks: Buffer[] = [];
                    let totalBytes = 0;
                    for await (const rawChunk of resp.bodyStream) {
                      this.throwIfAborted(abortCtrl.signal);
                      const buf = Buffer.isBuffer(rawChunk)
                        ? rawChunk
                        : Buffer.from(rawChunk as Uint8Array);
                      totalBytes += buf.length;
                      if (totalBytes > MAX_PIP_ARTIFACT_BYTES) {
                        throw new CustomNodeError(
                          'E_NODE_INSTALL_FAILED',
                          413,
                          `依赖制品「${artifact.filename}」超过 ${Math.round(MAX_PIP_ARTIFACT_BYTES / MB)}MB 安全上限，已终止安装。`,
                        );
                      }
                      chunks.push(buf);
                    }
                    artifactBytes = Buffer.concat(chunks);
                  } finally {
                    resp.bodyStream.destroy();
                    resp.dispose();
                  }

                  const actualSha = createHash('sha256').update(artifactBytes).digest('hex');
                  const expBuf = Buffer.from(artifact.sha256, 'utf8');
                  const actBuf = Buffer.from(actualSha, 'utf8');
                  if (expBuf.length !== actBuf.length || !timingSafeEqual(expBuf, actBuf)) {
                    throw new CustomNodeError(
                      'E_NODE_ARCHIVE_HASH_MISMATCH',
                      422,
                      `安全阻断（E_NODE_ARCHIVE_HASH_MISMATCH）：依赖制品「${artifact.name}==${artifact.version}」（${artifact.filename}）在计划审查后来源内容发生变化，SHA-256 摘要不一致（期望 ${artifact.sha256.slice(0, 16)}…，实际 ${actualSha.slice(0, 16)}…），已中止安装（零真实安装）。`,
                    );
                  }

                  const stagedArtifactPath = path.join(localArtifactsDir, artifact.filename);
                  if (!isPathInsideRoot(localArtifactsDir, stagedArtifactPath, { allowEqual: false })) {
                    throw new CustomNodeError(
                      'E_NODE_ZIP_SLIP',
                      422,
                      `依赖制品路径越界（${artifact.filename}），已终止安装。`,
                    );
                  }
                  await writeFile(stagedArtifactPath, artifactBytes);
                  lockLines.push(`${artifact.name}==${artifact.version} --hash=sha256:${artifact.sha256}`);
                }

                const verifiedLockPath = path.join(
                  stagingParent,
                  `${spec.dirName}.verified-lock.txt`,
                );
                await writeFile(verifiedLockPath, `${lockLines.join('\n')}\n`, 'utf8');

                const offlineInstallArgs: string[] = [
                  '-m',
                  'pip',
                  'install',
                  '--only-binary=:all:',
                  '--no-index',
                  '--no-deps',
                  '--find-links',
                  localArtifactsDir,
                  '--require-hashes',
                  '-r',
                  verifiedLockPath,
                  ...PIP_FLAGS,
                ];

                this.pushLog(`正在从本地已核验摘要制品离线安装 ${spec.dirName} 依赖（禁止联网重解析）…`, {
                  overallPercent: basePct + Math.round(40 / totalCount),
                  stepDetailZh: `正在为 ${spec.dirName} 离线安装已核验依赖…`,
                });
                if (env.simulatorMode !== 'rx9070xt_twin') {
                  const reVerifiedPy = await verifyTrustedPythonInterpreter({
                    pythonExecPath: verifiedPyCmd,
                    comfyInstallDir: ticket.comfyCodeDir,
                    ...(this.opts.dshHome ? { dshHome: this.opts.dshHome } : {}),
                    ...(mergedNodeTrustCtx ? { trustContext: mergedNodeTrustCtx } : {}),
                  });
                  verifiedPyCmd = reVerifiedPy.pythonExecPath;
                }
                await this.subprocessRunner({
                  command: verifiedPyCmd,
                  env: pipEnvironment('', {}),
                  args: offlineInstallArgs,
                  cwd: nodeStageDir,
                  signal: abortCtrl.signal,
                  onLine: (l) => this.pushLog(l),
                });
              }
            } else {
              this.pushLog(`✓ [零显存沙盒] 已核验 ${spec.dirName} 依赖与 Torch 约束锁`);
            }
          }
        }

        // Atomically replace into `<customNodesDir>/<dirName>` after rejecting any symlink/junction at destination
        const baseSt = await lstat(baseCustomNodesDir);
        if (baseSt.isSymbolicLink() || !baseSt.isDirectory()) {
          throw new CustomNodeError(
            'E_NODE_ZIP_SLIP',
            422,
            '目标 custom_nodes 目录为符号链接或目录联接，已拒绝写入。',
          );
        }
        const finalDest = path.join(baseCustomNodesDir, spec.dirName);
        const disabledSibling = path.join(baseCustomNodesDir, `${spec.dirName}.disabled`);
        if (!isPathInsideRoot(baseCustomNodesDir, finalDest)) {
          throw new CustomNodeError('E_NODE_ZIP_SLIP', 422, '目标扩展目录越界，已拒绝写入。');
        }
        for (const checkTarget of [finalDest, disabledSibling]) {
          try {
            const st = await lstat(checkTarget);
            if (st.isSymbolicLink()) {
              throw new CustomNodeError(
                'E_NODE_ZIP_SLIP',
                422,
                `目标扩展目录路径为符号链接或目录联接（${checkTarget}），已拒绝写入。`,
              );
            }
          } catch (err) {
            if (err instanceof CustomNodeError) throw err;
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
          }
        }
        // R2-25: Persist verified pinned installation receipt inside staged dir before atomic publish
        await writeFile(
          path.join(nodeStageDir, VERIFIED_PACK_RECEIPT_FILENAME),
          `${JSON.stringify(
            {
              schemaVersion: 1,
              nodeId: spec.nodeId,
              pinnedTag: expectedBinding.pinnedTag,
              pinnedCommit: spec.pinnedCommit,
              trustedArchiveSha256: expectedBinding.archiveSha256.trim().toLowerCase(),
              installedAt: new Date(this.now()).toISOString(),
            },
            null,
            2,
          )}\n`,
          'utf8',
        );

        // W3R-01 / W3R5-01:
        // 1) Cross-check staged executable source tree against the expected manifest derived from the verified archive BEFORE publish!
        // 2) Re-verify official executable source manifest & existing authorized extensions right BEFORE touching `finalDest`!
        // 3) Back up any existing `finalDest` / `disabledSibling` so publish or credential-write failures atomically restore the previous installation!
        const publishRename = this.opts.publishOps?.rename ?? rename;
        const rollbackRm = this.opts.publishOps?.rollbackRm ?? rm;
        const rollbackRename = this.opts.publishOps?.rollbackRename ?? rename;
        const persistExtRecord =
          this.opts.publishOps?.upsertExtensionTrustRecord ?? upsertVerifiedExtensionTrustRecord;

        const publishWithBackupRollback = async (
          afterPublish?: () => Promise<void>,
          verifyRestored?: () => Promise<void>,
        ): Promise<void> => {
          const bakSuffix = `bak-${randomBytes(4).toString('hex')}.disabled`;
          const backupFinalDest = path.join(baseCustomNodesDir, `.${spec.dirName}.${bakSuffix}`);
          const backupDisabledSibling = path.join(baseCustomNodesDir, `.${spec.dirName}.dis.${bakSuffix}`);
          await validateLocalFilesystemPath(baseCustomNodesDir, {
            labelZh: '扩展安装目录', requireExists: true, expectKind: 'dir',
          });
          const rootId = await directoryId(baseCustomNodesDir);
          const newDirectoryId = await directoryId(nodeStageDir);
          if (!rootId || !newDirectoryId) throw new Error('扩展发布目录已改变');
          const backupIds = new Map<string, string>();
          let backedUpFinal = false;
          let backedUpDisabled = false;
          let publishedNewIntoPlace = false;

          try {
            const disabledSiblingId = await directoryId(disabledSibling);
            if (disabledSiblingId) {
              backupIds.set(backupDisabledSibling, disabledSiblingId);
              await rename(disabledSibling, backupDisabledSibling);
              backedUpDisabled = true;
            }
            const finalDestId = await directoryId(finalDest);
            if (finalDestId) {
              backupIds.set(backupFinalDest, finalDestId);
              await rename(finalDest, backupFinalDest);
              backedUpFinal = true;
            }
            await publishRename(nodeStageDir, finalDest);
            publishedNewIntoPlace = true;

            if (afterPublish) {
              await afterPublish();
            }

            // Commit succeeded -> clean up backup snapshots (log warning if cleanup is delayed)
            if (backedUpFinal) {
              await rm(backupFinalDest, { recursive: true, force: true }).catch((cleanErr) => {
                this.pushLog(
                  `! 新版已提交，清理旧备份目录「${backupFinalDest}」失败：${cleanErr instanceof Error ? cleanErr.message : String(cleanErr)}`,
                );
              });
            }
            if (backedUpDisabled) {
              await rm(backupDisabledSibling, { recursive: true, force: true }).catch((cleanErr) => {
                this.pushLog(
                  `! 新版已提交，清理停用备份目录「${backupDisabledSibling}」失败：${cleanErr instanceof Error ? cleanErr.message : String(cleanErr)}`,
                );
              });
            }
          } catch (pubErr) {
            // W3R6-02: Never swallow rollback errors — verify every cleanup & restore step and
            // explicitly report unrestored directories and retained backups so failures are retryable!
            const originalError = pubErr instanceof Error ? pubErr.message : String(pubErr);
            const unrestoredPaths: string[] = [];
            const retainedBackups: CustomNodeRollbackBackupEntry[] = [];
            const rollbackFailures: string[] = [];

            let finalDestStillOccupied = false;
            if (publishedNewIntoPlace && existsSync(finalDest)) {
              try {
                await rollbackRm(finalDest, { recursive: true, force: true });
                if (existsSync(finalDest)) {
                  throw new Error('目录清理后仍存在于磁盘');
                }
              } catch (rmErr) {
                finalDestStillOccupied = true;
                const msg = rmErr instanceof Error ? rmErr.message : String(rmErr);
                rollbackFailures.push(`清理未提交新目录「${finalDest}」失败（${msg}）`);
                if (!backedUpFinal) {
                  unrestoredPaths.push(finalDest);
                }
              }
            }

            if (backedUpFinal) {
              if (finalDestStillOccupied || existsSync(finalDest)) {
                unrestoredPaths.push(finalDest);
                retainedBackups.push({ backupPath: backupFinalDest, targetPath: finalDest });
                rollbackFailures.push(
                  `目标目录「${finalDest}」仍被占用，未能恢复旧安装，旧安装已保留于备份目录「${backupFinalDest}」`,
                );
              } else {
                try {
                  await rollbackRename(backupFinalDest, finalDest);
                  if (!existsSync(finalDest) || existsSync(backupFinalDest)) {
                    throw new Error('恢复重命名后目录状态异常');
                  }
                } catch (renErr) {
                  const msg = renErr instanceof Error ? renErr.message : String(renErr);
                  unrestoredPaths.push(finalDest);
                  retainedBackups.push({ backupPath: backupFinalDest, targetPath: finalDest });
                  rollbackFailures.push(
                    `恢复旧安装目录「${finalDest}」失败（${msg}），备份保留于「${backupFinalDest}」`,
                  );
                }
              }
            }

            if (backedUpDisabled) {
              if (existsSync(disabledSibling)) {
                unrestoredPaths.push(disabledSibling);
                retainedBackups.push({ backupPath: backupDisabledSibling, targetPath: disabledSibling });
                rollbackFailures.push(
                  `停用兄弟目录「${disabledSibling}」已被占用，备份保留于「${backupDisabledSibling}」`,
                );
              } else {
                try {
                  await rollbackRename(backupDisabledSibling, disabledSibling);
                  if (!existsSync(disabledSibling) || existsSync(backupDisabledSibling)) {
                    throw new Error('停用目录恢复后状态异常');
                  }
                } catch (renErr) {
                  const msg = renErr instanceof Error ? renErr.message : String(renErr);
                  unrestoredPaths.push(disabledSibling);
                  retainedBackups.push({ backupPath: backupDisabledSibling, targetPath: disabledSibling });
                  rollbackFailures.push(
                    `恢复停用兄弟目录「${disabledSibling}」失败（${msg}），备份保留于「${backupDisabledSibling}」`,
                  );
                }
              }
            }

            if (rollbackFailures.length > 0 || unrestoredPaths.length > 0 || retainedBackups.length > 0) {
              const recoveryInfo: CustomNodeRollbackRecoveryInfo = {
                jobId: ticket.ticketId,
                nodeId: spec.nodeId,
                dirName: spec.dirName,
                originalError,
                unrestoredPaths,
                retainedBackups,
                failures: rollbackFailures,
              };
              const detailMsg =
                `扩展「${spec.dirName}」发布失败且回滚未完成（原始错误：${originalError}）；` +
                `未恢复目录=[${unrestoredPaths.join(', ') || '无'}]，` +
                `保留备份=[${retainedBackups.map((b) => `${b.backupPath} -> ${b.targetPath}`).join('; ') || '无'}]。` +
                `回滚异常：${rollbackFailures.join('；')}。请解除目录占用后调用恢复重试或将保留备份移回原路径。`;
              this.pendingRollback = {
                info: structuredClone(recoveryInfo), root: baseCustomNodesDir, rootId, newDirectoryId,
                backupIds, ...(verifyRestored ? { verifyRestored } : {}),
              };
              this.pushLog(`✗ ${detailMsg}`);
              throw new CustomNodeError('E_NODE_ROLLBACK_INCOMPLETE', 500, detailMsg, recoveryInfo);
            }

            throw pubErr;
          }
        };

        if (env.simulatorMode !== 'rx9070xt_twin') {
          if (expectedArchiveExtManifest) {
            const stagedExtManifest = await collectExecutableSourceManifestForDirectory(nodeStageDir, {
              platform: process.platform,
              excludeCustomNodeSubdirs: false,
              labelZh: `受管扩展暂存目录「${spec.dirName}」`,
            });
            assertExecutableManifestExactMatch(
              stagedExtManifest,
              expectedArchiveExtManifest.executableFileDigests,
              expectedArchiveExtManifest.executableManifestSha256,
              process.platform,
              `受管扩展暂存目录「${spec.dirName}」`,
            );
          }
          const extTrustCtx = buildMergedNodeTrustContext();
          await verifyTrustedComfyLayout(ticket.comfyCodeDir, process.platform, extTrustCtx);

          await publishWithBackupRollback(async () => {
            const extRecord = await buildVerifiedExtensionTrustRecord({
              sourceKind: 'custom_node_managed',
              installRootDir: path.dirname(ticket.comfyCodeDir),
              comfyCodeDir: ticket.comfyCodeDir,
              extensionDirName: spec.dirName,
              nodeId: spec.nodeId,
              pinnedTag: expectedBinding.pinnedTag,
              archiveSha256: expectedBinding.archiveSha256,
              ...(expectedArchiveExtManifest ? { expectedManifest: expectedArchiveExtManifest } : {}),
            });
            if (extTrustCtx?.hostStateDir) {
              await persistExtRecord(extTrustCtx.hostStateDir, extRecord);
            } else {
              sessionAuthorizedExtensions.push(extRecord);
            }
          }, async () => {
            await verifyTrustedComfyLayout(ticket.comfyCodeDir, process.platform, extTrustCtx);
          });
        } else {
          await publishWithBackupRollback();
        }

        this.pushLog(`✓ 扩展节点包安装就绪：${spec.titleZh}`);
      }

      const enabledIds = await this.getEnabledNodeIds();
      await this.opts.onInstalledNodesChanged?.(enabledIds);

      const doneSnap: CustomNodeJobSnapshot = {
        ...this.currentJob!,
        status: 'completed',
        activeNodeId: null,
        overallPercent: 100,
        stepDetailZh: `已完成 ${ticket.selectedNodes.length} 个扩展节点包安全安装`,
        errorZh: null,
        updatedAt: new Date(this.now()).toISOString(),
      };
      this.currentJob = doneSnap;
      this.emitProgress(doneSnap);
      return doneSnap;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const rollbackRecovery = err instanceof CustomNodeError ? (err.rollbackRecovery ?? null) : null;
      const failedSnap: CustomNodeJobSnapshot = {
        ...this.currentJob!,
        status: 'failed',
        activeNodeId: null,
        stepDetailZh: rollbackRecovery ? '扩展节点安装中止（回滚未完成，可重试恢复）' : '扩展节点安装中止',
        errorZh: errMsg,
        rollbackRecovery,
        logTail: [...(this.currentJob?.logTail ?? []), `✗ ${errMsg}`].slice(-MAX_LOG_LINES),
        updatedAt: new Date(this.now()).toISOString(),
      };
      this.currentJob = failedSnap;
      this.emitProgress(failedSnap);
      if (err instanceof CustomNodeError) {
        throw err;
      }
      throw new CustomNodeError('E_NODE_INSTALL_FAILED', 500, errMsg);
    } finally {
      await rm(stagingParent, { recursive: true, force: true }).catch(() => {});
    }
  }
}
