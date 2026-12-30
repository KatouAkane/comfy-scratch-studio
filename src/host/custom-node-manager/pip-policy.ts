import path from 'node:path';
import { spawn } from 'node:child_process';
import { CustomNodeError } from './contract.js';

export interface ApprovedPipArtifact {
  readonly name: string;
  readonly normalizedName: string;
  readonly version: string;
  readonly url: string;
  readonly filename: string;
  readonly sha256: string;
}

const PROTECTED_TORCH_PACKAGES = new Set([
  'torch',
  'torchvision',
  'torchaudio',
  'rocm_sdk_core',
  'rocm_sdk_devel',
  'rocm_sdk_libraries_custom',
]);

export function isGpuStackPackage(normalizedName: string): boolean {
  return PROTECTED_TORCH_PACKAGES.has(normalizedName);
}

export function normalizePipPackageName(name: string): string {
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

export async function defaultSubprocessRunner(params: {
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
