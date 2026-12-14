import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { buildPresetWorkspaceAst, resolveHardwareTierId } from '../compiler/index.js';
import {
  computeDeduplicatedSelectionPlan,
  CURATED_BASE_MODEL_PACKS,
  CURATED_BASE_MODEL_PACK_MAP,
  hydrateCuratedModelPacks,
  isBootstrapModelPackId,
  type BootstrapApprovalTicket,
  type BootstrapJobMode,
  type BootstrapJobSnapshot,
  type BootstrapMirrorStatus,
  type BootstrapModelPackId,
  type BootstrapStageId,
  type BootstrapStageProgress,
  type CuratedModelArtifactFile,
  type DetectedGpuHardwareInfo,
  type HardwareBackendProfile,
  type HydratedModelPackCard,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../shared/index.js';
import type { BootstrapSimulator } from '../simulator/index.js';
import { resolveDshBundledPython312 } from './distro-detector.js';
import {
  assertExecutableManifestExactMatch,
  buildVerifiedEntrypointTrustRecord,
  buildVerifiedInterpreterTrustRecord,
  collectComfyExecutableSourceManifest,
  computeExecutableSourceManifestFromZipBuffer,
  computeReleaseDependencyManifestFromZipBuffer,
  type ExecutionTrustContext,
  inspectPeBinaryBuffer,
  loadManagedInstallTrustRecords,
  OFFICIAL_COMFY_RELEASE_SHA256,
  OFFICIAL_COMFY_RELEASE_VERSION,
  type ReleaseDependencyManifest,
  type VerifiedEntrypointTrustRecord,
  upsertVerifiedEntrypointTrustRecord,
  upsertVerifiedInterpreterTrustRecord,
  validateLocalFilesystemPath,
  readVerifiedDependencyFiles,
  verifyAndStageTrustedReleaseDependencyFiles,
  verifyTrustedBasePythonForBootstrap,
  verifyTrustedBootstrapVenvInterpreter,
  verifyTrustedComfyLayout,
} from './env-security.js';
import { verifyGgufFile } from './gguf-security.js';
import { resolveSystemEnvProxyUrl, verifySafetensorsFile } from './lora-hub.js';
import {
  normalizeGithubMirrorPrefix,
  readActiveChunks,
  readSafeStreamToBuffer,
  atomicReplaceFileWithBackup,
  canonicalTmpdir,
  isPathInsideRoot,
  performSafeHttpRequest,
  recordCommittedWeightFile,
  type DnsLookupFn,
  type OutboundPolicy,
} from './network-security.js';

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

export const ENGINE_ESTIMATED_BYTES_CUDA = Math.round(3.6 * GB);
export const ENGINE_ESTIMATED_BYTES_ROCM = Math.round(4.2 * GB);
export const FULL_ENGINE_SAFETY_MARGIN_BYTES = Math.round(4.0 * GB);
export const MODELS_ONLY_SAFETY_MARGIN_BYTES = Math.round(1.0 * GB);
const TICKET_TTL_MS = 30 * 60 * 1_000;
const MAX_LOG_TAIL_LINES = 80;

const githubMirrors = ['https://v6.gh-proxy.org', 'https://gh-proxy.org', 'https://gh-proxy.com'];
const officialGithub = 'https://github.com/comfyanonymous/ComfyUI/archive/refs/tags/v0.3.27.zip';

export function buildGithubArchiveCandidateUrls(
  officialGithubUrl: string,
  options: { domesticPreferred: boolean; customMirrorPrefix?: string },
): string[] {
  const prefix = normalizeGithubMirrorPrefix(options.customMirrorPrefix ?? '');
  const mirrors = [...new Set([prefix, ...githubMirrors].filter(Boolean))].map((url) => url + '/' + officialGithubUrl);
  return options.domesticPreferred ? [...mirrors, officialGithubUrl] : [officialGithubUrl, ...mirrors];
}

export const OFFICIAL_COMFY_RELEASE_ZIP_URLS = buildGithubArchiveCandidateUrls(officialGithub, { domesticPreferred: false });

export function canonicalizeFinalObjectEndpoint(rawUrl: string | null): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    return ['https:', 'http:'].includes(u.protocol) ? u.origin + u.pathname : null;
  } catch {
    return null;
  }
}

export interface ProxyOptions {
  readonly proxyUrl?: string;
  readonly windowsSystemProxyReader?: () => string | undefined;
  readonly env?: NodeJS.ProcessEnv;
}

let registryCache: { until: number; value: string } | undefined;
function readWindowsProxy(): string {
  if (process.platform !== 'win32' || process.env.VITEST) return '';
  if (registryCache && registryCache.until > Date.now()) return registryCache.value;
  let value = '';
  try {
    const result = execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'),
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 1200 });
    if (/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(result)) {
      value = result.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1]?.trim() ?? '';
    }
  } catch {
    // A missing registry key or disabled reg.exe means no discoverable proxy.
  }
  registryCache = { until: Date.now() + 10_000, value };
  return value;
}

export function resolveSmartOutboundProxyUrl(targetUrl: string, options: ProxyOptions = {}): string {
  const target = new URL(targetUrl);
  const host = target.hostname.replace(/\.+$/, '');
  if (/(^|\.)(modelscope\.cn|aliyuncs\.com|aliyun\.com|tsinghua\.edu\.cn|nju\.edu\.cn|sjtu\.edu\.cn|npmmirror\.com|localhost)$/.test(host)
      || host === '127.0.0.1' || host === '[::1]') return '';
  if (options.proxyUrl?.trim()) return options.proxyUrl.trim();
  const env = options.env ?? process.env;
  const fromEnv = resolveSystemEnvProxyUrl(targetUrl, env);
  if (fromEnv) return fromEnv;
  const raw = (options.windowsSystemProxyReader ?? readWindowsProxy)()?.trim();
  if (!raw) return '';
  const scheme = target.protocol.slice(0, -1);
  const server = raw.includes('=')
    ? raw.split(';').map(s => s.trim()).find(s => s.toLowerCase().startsWith(scheme + '='))?.split('=')[1]
    : raw;
  if (!server) return '';
  try {
    const proxy = new URL(server.includes('://') ? server : 'http://' + server);
    if (proxy.username || proxy.password) return '';
    // Apply the same environment exclusions to the WinINET fallback.
    const allowed = resolveSystemEnvProxyUrl(targetUrl, { NO_PROXY: env.NO_PROXY ?? env.no_proxy, ALL_PROXY: proxy.origin });
    return allowed ? proxy.origin : '';
  } catch {
    return '';
  }
}

export const PIP_FLAGS = ['--timeout', '45', '--retries', '3', '--no-input'];
export function pipEnvironment(index: string, options: ProxyOptions): NodeJS.ProcessEnv {
  const env = { ...(options.env ?? process.env) };
  for (const key of Object.keys(env)) {
    if (/^((https?|all|no|pip)_proxy|pip_(extra_)?index_url)$/i.test(key)) delete env[key];
  }
  const proxy = index && ['download.pytorch.org', 'pypi.org'].includes(new URL(index).hostname)
    ? resolveSmartOutboundProxyUrl(index, options) : '';
  if (proxy) env.HTTPS_PROXY = env.HTTP_PROXY = proxy;
  else env.NO_PROXY = '*';
  return env;
}

export function buildArchivePolicy(options: {
  allowedOutboundOrigins?: readonly string[]; dnsLookup?: DnsLookupFn; getGithubMirrorPrefix?: () => string;
}, simOrigin?: string): OutboundPolicy {
  const origins = new Set<string>(options.allowedOutboundOrigins ?? DEFAULT_BOOTSTRAP_ALLOWED_ORIGINS);
  if (simOrigin) origins.add(new URL(simOrigin).origin);
  const prefix = normalizeGithubMirrorPrefix(options.getGithubMirrorPrefix?.() ?? '');
  const publicOnlyOrigin = prefix ? new URL(prefix).origin : undefined;
  if (publicOnlyOrigin) origins.add(publicOnlyOrigin);
  return { allowedOrigins: origins, publicOnlyOrigin, dnsLookup: options.dnsLookup };
}

export const DEFAULT_BOOTSTRAP_ALLOWED_ORIGINS = [
  'https://hf-mirror.com',
  'https://huggingface.co',
  'https://cdn-lfs.hf.co',
  'https://cdn-lfs-us-1.hf.co',
  'https://cas-bridge.xethub.hf.co',
  'https://www.modelscope.cn',
  'https://modelscope.cn',
  'https://github.com',
  'https://codeload.github.com',
  'https://objects.githubusercontent.com',
  ...githubMirrors,
  'https://hk.gh-proxy.com',
  'https://hk.gh-proxy.org',
  'https://cdn-lfs-cn-1.modelscope.cn',
  'https://cdn-lfs-cn-2.modelscope.cn',
  'https://cdn-lfs-cn-3.modelscope.cn',
  'https://cdn-lfs.modelscope.cn',
  'https://modelscope-open.oss-cn-hangzhou.aliyuncs.com',
  'https://modelscope-open.oss-cn-beijing.aliyuncs.com',
  'https://mirror.nju.edu.cn',
  'https://mirror.sjtu.edu.cn',
  'https://pypi.tuna.tsinghua.edu.cn',
  'https://mirrors.aliyun.com',
  'https://pypi.org',
  'https://download.pytorch.org',
  'https://repo.radeon.com',
] as const;

/** AMD official Windows ROCm 7.2.1 Python 3.12 (`cp312`) wheels (verified for RX 9070 XT / RDNA 4 & 3). */
export const AMD_WINDOWS_ROCM_CP312_WHEELS = [
  'https://repo.radeon.com/rocm/windows/rocm-rel-7.2.1/rocm_sdk_core-7.2.1-py3-none-win_amd64.whl',
  'https://repo.radeon.com/rocm/windows/rocm-rel-7.2.1/rocm_sdk_devel-7.2.1-py3-none-win_amd64.whl',
  'https://repo.radeon.com/rocm/windows/rocm-rel-7.2.1/rocm_sdk_libraries_custom-7.2.1-py3-none-win_amd64.whl',
  'https://repo.radeon.com/rocm/windows/rocm-rel-7.2.1/torch-2.9.1%2Brocm7.2.1-cp312-cp312-win_amd64.whl',
  'https://repo.radeon.com/rocm/windows/rocm-rel-7.2.1/torchaudio-2.9.1%2Brocm7.2.1-cp312-cp312-win_amd64.whl',
  'https://repo.radeon.com/rocm/windows/rocm-rel-7.2.1/torchvision-0.24.1%2Brocm7.2.1-cp312-cp312-win_amd64.whl',
] as const;

export type BootstrapErrorCode =
  | 'E_BOOTSTRAP_CONFIRMATION_REQUIRED'
  | 'E_BOOTSTRAP_INSUFFICIENT_DISK'
  | 'E_BOOTSTRAP_ZIP_SLIP'
  | 'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED'
  | 'E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH'
  | 'E_BOOTSTRAP_BUSY'
  | 'E_BOOTSTRAP_INVALID_PACK'
  | 'E_BOOTSTRAP_INVALID_TARGET'
  | 'E_BOOTSTRAP_MODEL_VERIFY'
  | 'E_BOOTSTRAP_EXEC_FAILED';

export class BootstrapError extends Error {
  readonly code: BootstrapErrorCode;
  readonly httpStatus: number;

  constructor(code: BootstrapErrorCode, httpStatus: number, message: string) {
    super(message);
    this.name = 'BootstrapError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

interface StoredBootstrapTicket {
  readonly ticket: BootstrapApprovalTicket;
  readonly tokenSecret: string;
  readonly expiresAtMs: number;
}

interface PersistedBootstrapCheckpoint {
  readonly schemaVersion: 1;
  readonly targetRootDir: string;
  readonly hardwareProfile: HardwareBackendProfile;
  readonly simulated?: boolean;
  readonly venvCreated: boolean;
  readonly comfyExtracted: boolean;
  readonly torchDepsInstalled: boolean;
  readonly updatedAt: string;
}

const SIMULATOR_VENV_STUB_CONTENT = '#!/usr/bin/env python3\n';
const SIMULATOR_COMFY_MAIN_CONTENT = '# Simulated ComfyUI entrypoint\nprint("ComfyUI ready")\n';
const SIMULATOR_COMFY_REQUIREMENTS_CONTENT = 'safetensors>=0.4.2\neinops\n';
const SIMULATOR_VENV_STUB_BUFFERS: readonly Buffer[] = [Buffer.from(SIMULATOR_VENV_STUB_CONTENT, 'utf8')];
const SIMULATOR_COMFY_MAIN_BUFFERS: readonly Buffer[] = [Buffer.from(SIMULATOR_COMFY_MAIN_CONTENT, 'utf8')];
const SIMULATOR_COMFY_REQUIREMENTS_BUFFERS: readonly Buffer[] = [
  Buffer.from(SIMULATOR_COMFY_REQUIREMENTS_CONTENT, 'utf8'),
];
const SIMULATOR_TORCH_VERSION_STUB_BUFFERS: readonly Buffer[] = [
  Buffer.from("__version__ = '2.11.0+cu128'\ncuda = '12.8'\nhip = None\n", 'utf8'),
  Buffer.from("__version__ = '2.9.1+rocm7.2.1'\ncuda = None\nhip = '7.2.1'\n", 'utf8'),
];
const SIMULATOR_MAX_STUB_FILE_BYTES = 256;

function normalizeAutoHealEntryKey(relPath: string, platform: NodeJS.Platform): string {
  // W3R-06: Preserve exact case on case-sensitive platforms (Linux / POSIX); only fold case on Windows!
  return platform === 'win32' ? relPath.toLowerCase() : relPath;
}

function isWindowsStorePythonAliasPath(filePath: string): boolean {
  return filePath.replace(/\//g, '\\').toLowerCase().includes('\\microsoft\\windowsapps\\');
}

/**
 * Verifies that `pythonPath` is a genuine executable binary (not a 23-byte simulator stub
 * or a 0-byte Windows Store `WindowsApps\\python.exe` alias) so real-mode `spawn` never
 * fails with `ERROR_BAD_EXE_FORMAT` (`spawn UNKNOWN`).
 */
export async function isValidRealVenvPythonExecutable(
  pythonPath: string,
  platform: NodeJS.Platform = process.platform,
  options?: {
    readonly targetRootDir?: string;
    readonly trustContext?: ExecutionTrustContext;
  },
): Promise<boolean> {
  if (!pythonPath || isWindowsStorePythonAliasPath(pythonPath)) {
    return false;
  }
  if (options?.targetRootDir) {
    try {
      await verifyTrustedBootstrapVenvInterpreter({
        venvPythonPath: pythonPath,
        targetRootDir: options.targetRootDir,
        ...(options.trustContext ? { trustContext: options.trustContext } : {}),
        platform,
      });
      return true;
    } catch {
      return false;
    }
  }
  try {
    const st = await stat(pythonPath);
    if (!st.isFile() || st.size < 64 || st.size > 64 * 1024 * 1024) {
      return false;
    }
    const probeLen = Math.min(st.size, 2 * 1024 * 1024);
    const fh = await open(pythonPath, 'r');
    const head = Buffer.alloc(probeLen);
    try {
      const { bytesRead } = await fh.read(head, 0, probeLen, 0);
      if (bytesRead <= 0) return false;
      const slice = head.subarray(0, bytesRead);
      const ascii = slice.subarray(0, Math.min(bytesRead, 128)).toString('utf8');
      if (
        (ascii.startsWith(SIMULATOR_VENV_STUB_CONTENT) && st.size <= 64) ||
        ascii.includes('COMFY_SCRATCH_SIMULATOR_STUB')
      ) {
        return false;
      }
      if (platform === 'win32') {
        const pe = inspectPeBinaryBuffer(slice);
        return (
          pe.isValidPe &&
          pe.isExecutable &&
          !pe.isDll &&
          (pe.importedPythonDlls.length > 0 || pe.hasCpythonVenvLauncherMarkers)
        );
      }
      const isElf =
        bytesRead >= 4 && slice[0] === 0x7f && slice[1] === 0x45 && slice[2] === 0x4c && slice[3] === 0x46;
      const magicBE = bytesRead >= 4 ? slice.readUInt32BE(0) : 0;
      const isMachO =
        magicBE === 0xfeedface ||
        magicBE === 0xcefaedfe ||
        magicBE === 0xfeedfacf ||
        magicBE === 0xcffaedfe ||
        magicBE === 0xcafebabe;
      return isElf || isMachO;
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

type SimulatorArtifactDirStatus =
  | 'missing'
  | 'pure_sim_stub'
  | 'real_or_mixed'
  | 'read_error'
  | 'reparse_point';

type AutoHealReadFileFn = (filePath: string) => Promise<Buffer | Uint8Array | string>;

const defaultAutoHealReadFile: AutoHealReadFileFn = (filePath) => readFile(filePath);

async function verifyExactSimulatorStubFile(
  filePath: string,
  expectedBuffers: readonly Buffer[],
  readRawFile: AutoHealReadFileFn = defaultAutoHealReadFile,
): Promise<'exact_stub' | 'not_stub' | 'missing' | 'read_error' | 'reparse_point'> {
  try {
    const lst = await lstat(filePath);
    if (lst.isSymbolicLink()) return 'reparse_point';
    if (!lst.isFile()) return 'not_stub';
    if (lst.size === 0 || lst.size > SIMULATOR_MAX_STUB_FILE_BYTES) return 'not_stub';
    const raw = await readRawFile(filePath);
    // W3R-06: Compare exact raw bytes (NO line-ending normalization!) so CRLF vs LF differences preserve files!
    const actualBuf = Buffer.isBuffer(raw)
      ? raw
      : raw instanceof Uint8Array
        ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
        : Buffer.from(raw, 'utf8');
    if (actualBuf.length === 0 || actualBuf.length > SIMULATOR_MAX_STUB_FILE_BYTES) {
      return 'not_stub';
    }
    const matchesExact = expectedBuffers.some(
      (exp) => exp.length === actualBuf.length && timingSafeEqual(exp, actualBuf),
    );
    return matchesExact ? 'exact_stub' : 'not_stub';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    return 'read_error';
  }
}

export async function inspectSimulatorVenvDirOwnership(
  targetRootDir: string,
  _venvPythonPath: string,
  platform: NodeJS.Platform = process.platform,
  readRawFile: AutoHealReadFileFn = defaultAutoHealReadFile,
): Promise<{ readonly status: SimulatorArtifactDirStatus; readonly detailZh: string }> {
  const venvDir = path.join(targetRootDir, '.venv');
  let rootReal: string;
  try {
    rootReal = await realpath(targetRootDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'missing', detailZh: '目标根目录不存在' };
    return { status: 'read_error', detailZh: `无法解析目标根目录（${code ?? 'IO_ERROR'}）` };
  }

  try {
    const lst = await lstat(venvDir);
    if (lst.isSymbolicLink()) {
      return { status: 'reparse_point', detailZh: '.venv 为符号链接或目录联接，禁止自动删除' };
    }
    if (!lst.isDirectory()) {
      return { status: 'real_or_mixed', detailZh: '.venv 不是普通目录，禁止自动删除' };
    }
    const venvReal = await realpath(venvDir);
    if (!isPathInsideRoot(rootReal, venvReal)) {
      return { status: 'reparse_point', detailZh: '.venv 真实落点越出目标目录，禁止自动删除' };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'missing', detailZh: '.venv 不存在' };
    return { status: 'read_error', detailZh: `读取 .venv 目录失败（${code ?? 'IO_ERROR'}）` };
  }

  const pyRel = platform === 'win32' ? 'scripts/python.exe' : 'bin/python';
  const torchVerRel =
    platform === 'win32'
      ? 'lib/site-packages/torch/version.py'
      : 'lib/python3.12/site-packages/torch/version.py';

  const allowedRelDirs = new Set<string>(
    platform === 'win32'
      ? ['scripts', 'lib', 'lib/site-packages', 'lib/site-packages/torch']
      : ['bin', 'lib', 'lib/python3.12', 'lib/python3.12/site-packages', 'lib/python3.12/site-packages/torch'],
  );

  const expectedByRelFile = new Map<string, readonly Buffer[]>([
    [pyRel, SIMULATOR_VENV_STUB_BUFFERS],
    [torchVerRel, SIMULATOR_TORCH_VERSION_STUB_BUFFERS],
  ]);

  let verifiedStubFileCount = 0;
  const walk = async (
    dir: string,
    relPrefix: string,
    depth: number,
  ): Promise<{ readonly status: SimulatorArtifactDirStatus; readonly detailZh: string } | null> => {
    if (depth > 8) {
      return { status: 'real_or_mixed', detailZh: '.venv 目录层级异常（非纯沙盒桩），已保留目录' };
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return { status: 'read_error', detailZh: `读取 .venv/${relPrefix || ''} 失败，已保留目录` };
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const entryKey = normalizeAutoHealEntryKey(rel, platform);
      let st;
      try {
        st = await lstat(full);
      } catch {
        return { status: 'read_error', detailZh: `读取 .venv/${rel} 状态失败，已保留目录` };
      }
      if (st.isSymbolicLink()) {
        return { status: 'reparse_point', detailZh: `.venv/${rel} 为符号链接/联接，禁止自动删除` };
      }
      if (st.isDirectory()) {
        if (!allowedRelDirs.has(entryKey)) {
          return {
            status: 'real_or_mixed',
            detailZh: `.venv 包含非沙盒目录「${rel}」（可能为真实虚拟环境或用户文件），已保留目录`,
          };
        }
        const sub = await walk(full, rel, depth + 1);
        if (sub) return sub;
      } else if (st.isFile()) {
        const expectedBufs = expectedByRelFile.get(entryKey);
        if (!expectedBufs) {
          return {
            status: 'real_or_mixed',
            detailZh: `.venv 包含非沙盒文件「${rel}」，禁止自动删除`,
          };
        }
        // W3R-06: Verify EXACT raw simulator stub bytes for EVERY single file inside `.venv`!
        const fileStatus = await verifyExactSimulatorStubFile(full, expectedBufs, readRawFile);
        if (fileStatus === 'read_error') {
          return {
            status: 'read_error',
            detailZh: `读取 .venv/${rel} 失败（权限不足或被占用），已保留目录`,
          };
        }
        if (fileStatus === 'reparse_point') {
          return { status: 'reparse_point', detailZh: `.venv/${rel} 为符号链接，已保留目录` };
        }
        if (fileStatus !== 'exact_stub') {
          return {
            status: 'real_or_mixed',
            detailZh: `.venv/${rel} 原始字节与沙盒占位桩不完全匹配（含真实或本地修改内容），已保留目录`,
          };
        }
        verifiedStubFileCount += 1;
      } else {
        return { status: 'real_or_mixed', detailZh: `.venv/${rel} 不是普通文件，已保留目录` };
      }
    }
    return null;
  };

  const walkProblem = await walk(venvDir, '', 0);
  if (walkProblem) {
    return walkProblem;
  }

  if (verifiedStubFileCount === 0) {
    return { status: 'real_or_mixed', detailZh: '.venv 未包含可正向核验的沙盒占位文件，已保留目录' };
  }
  return { status: 'pure_sim_stub', detailZh: '已逐文件原始字节精确核验 .venv 仅含沙盒演练占位文件' };
}

export async function inspectSimulatorComfyDirOwnership(
  targetRootDir: string,
  comfyCodeDir: string,
  platform: NodeJS.Platform = process.platform,
  readRawFile: AutoHealReadFileFn = defaultAutoHealReadFile,
): Promise<{ readonly status: SimulatorArtifactDirStatus; readonly detailZh: string }> {
  let rootReal: string;
  try {
    rootReal = await realpath(targetRootDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'missing', detailZh: '目标根目录不存在' };
    return { status: 'read_error', detailZh: `无法解析目标根目录（${code ?? 'IO_ERROR'}）` };
  }

  try {
    const lst = await lstat(comfyCodeDir);
    if (lst.isSymbolicLink()) {
      return { status: 'reparse_point', detailZh: 'ComfyUI 目录为符号链接或目录联接，禁止自动删除' };
    }
    if (!lst.isDirectory()) {
      return { status: 'real_or_mixed', detailZh: 'ComfyUI 目标不是普通目录，禁止自动删除' };
    }
    const codeReal = await realpath(comfyCodeDir);
    if (!isPathInsideRoot(rootReal, codeReal)) {
      return { status: 'reparse_point', detailZh: 'ComfyUI 目录真实落点越出目标目录，禁止自动删除' };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'missing', detailZh: 'ComfyUI 目录不存在' };
    return { status: 'read_error', detailZh: `读取 ComfyUI 目录失败（${code ?? 'IO_ERROR'}）` };
  }

  let entries;
  try {
    entries = await readdir(comfyCodeDir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { status: 'read_error', detailZh: `读取 ComfyUI 目录项失败（${code ?? 'IO_ERROR'}）` };
  }

  const expectedComfyFiles = new Map<string, readonly Buffer[]>([
    ['main.py', SIMULATOR_COMFY_MAIN_BUFFERS],
    ['requirements.txt', SIMULATOR_COMFY_REQUIREMENTS_BUFFERS],
  ]);

  let sawExactMainStub = false;
  for (const ent of entries) {
    const full = path.join(comfyCodeDir, ent.name);
    let st;
    try {
      st = await lstat(full);
    } catch {
      return { status: 'read_error', detailZh: `读取 ComfyUI/${ent.name} 失败，已保留目录` };
    }
    if (st.isSymbolicLink()) {
      return { status: 'reparse_point', detailZh: `ComfyUI/${ent.name} 为符号链接，已保留目录` };
    }
    if (!st.isFile()) {
      return {
        status: 'real_or_mixed',
        detailZh: `ComfyUI 目录含子目录「${ent.name}」（可能为真实源码/插件/模型），已保留目录`,
      };
    }
    const entryKey = normalizeAutoHealEntryKey(ent.name, platform);
    const expectedBufs = expectedComfyFiles.get(entryKey);
    if (!expectedBufs) {
      return {
        status: 'real_or_mixed',
        detailZh: `ComfyUI 目录含额外本地文件「${ent.name}」，禁止自动删除`,
      };
    }
    // W3R-06: Verify EXACT raw simulator stub bytes for BOTH `main.py` AND `requirements.txt`!
    const fileStatus = await verifyExactSimulatorStubFile(full, expectedBufs, readRawFile);
    if (fileStatus === 'read_error') {
      return { status: 'read_error', detailZh: `读取 ComfyUI/${ent.name} 失败，已保留目录` };
    }
    if (fileStatus === 'reparse_point') {
      return { status: 'reparse_point', detailZh: `ComfyUI/${ent.name} 为符号链接，已保留目录` };
    }
    if (fileStatus !== 'exact_stub') {
      return {
        status: 'real_or_mixed',
        detailZh: `ComfyUI/${ent.name} 原始字节与沙盒占位桩不完全一致（含真实代码或本地修改），已保留目录`,
      };
    }
    if (entryKey === 'main.py') {
      sawExactMainStub = true;
    }
  }

  if (!sawExactMainStub) {
    return { status: 'real_or_mixed', detailZh: 'ComfyUI 目录未包含沙盒占位 main.py，已保留目录' };
  }
  return { status: 'pure_sim_stub', detailZh: '已逐文件原始字节精确核验 ComfyUI 仅含沙盒演练占位文件' };
}

async function isSimulatorTorchStub(
  targetRootDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const siteTorchDir =
    platform === 'win32'
      ? path.join(targetRootDir, '.venv', 'Lib', 'site-packages', 'torch')
      : path.join(targetRootDir, '.venv', 'lib', 'python3.12', 'site-packages', 'torch');
  const verPath = path.join(siteTorchDir, 'version.py');
  const initPath = path.join(siteTorchDir, '__init__.py');
  if (existsSync(initPath)) return false;
  return (await verifyExactSimulatorStubFile(verPath, SIMULATOR_TORCH_VERSION_STUB_BUFFERS)) === 'exact_stub';
}

async function isSimulatorModelWeightStub(filePath: string, extension = path.extname(filePath)): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile() || st.size > 16 * 1024) {
      return false;
    }
    const lower = extension.toLowerCase();
    if (lower.endsWith('.safetensors')) {
      if (st.size < 8) return true;
      const readLen = Math.min(st.size, 4096);
      const fh = await open(filePath, 'r');
      const buf = Buffer.alloc(readLen);
      try {
        const { bytesRead } = await fh.read(buf, 0, readLen, 0);
        if (bytesRead < 8) return true;
        const headerLen = Number(buf.readBigUInt64LE(0));
        if (!Number.isFinite(headerLen) || headerLen <= 0 || headerLen > 16 * 1024) {
          return false;
        }
        const jsonEnd = Math.min(bytesRead, 8 + headerLen);
        const headerJson = buf.subarray(8, jsonEnd).toString('utf8');
        return headerJson.includes('"sim_model"');
      } finally {
        await fh.close();
      }
    }
    if (lower.endsWith('.gguf')) {
      return st.size < 4096;
    }
    return false;
  } catch {
    return false;
  }
}

export interface BootstrapSubprocessRunnerParams {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly onLine: (line: string) => void;
}

export class BootstrapProcessExitError extends BootstrapError {
  constructor(readonly exitCode: number | null, command: string, args: readonly string[]) {
    super('E_BOOTSTRAP_EXEC_FAILED', 500,
      '命令执行失败（exit=' + exitCode + '）：' + path.basename(command) + ' ' + args.slice(0, 3).join(' '));
  }
}

export type BootstrapSubprocessRunner = (
  params: BootstrapSubprocessRunnerParams,
) => Promise<void>;

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Validates and extracts a standard PKZIP buffer (`STORE` or `DEFLATE`) into `destRootDir`
 * while strictly blocking Zip-Slip (`..`, absolute paths, drive letters, null bytes, symlinks)
 * BEFORE writing a single byte to disk.
 */
export const DEFAULT_ZIP_MAX_ENTRIES = 20_000;
export const DEFAULT_ZIP_MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

export interface ExtractZipBufferSafeOptions {
  readonly stripSingleTopFolder?: boolean;
  readonly maxEntries?: number;
  readonly maxSingleFileBytes?: number;
  readonly maxTotalUncompressedBytes?: number;
  readonly trustedRootDir?: string;
}

async function assertNoReparsePointsInExistingTree(rootPath: string): Promise<void> {
  const queue: string[] = [rootPath];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const st = await lstat(cur);
    if (st.isSymbolicLink()) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截（重解析点）：目标目录树包含已有符号链接或目录联接（${cur}），已拒绝写入。`,
      );
    }
    if (st.isDirectory()) {
      const children = await readdir(cur);
      for (const name of children) {
        queue.push(path.join(cur, name));
      }
    }
  }
}

async function ensureParentDirsWithoutSymlinks(
  targetParentDir: string,
  trustedRootDir?: string,
): Promise<void> {
  const resolvedParent = path.resolve(targetParentDir);
  if (trustedRootDir) {
    const resolvedTrusted = path.resolve(trustedRootDir);
    if (!isPathInsideRoot(resolvedTrusted, resolvedParent, { allowEqual: true })) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截：解压目标父目录超出受控根目录边界（${resolvedParent}）。`,
      );
    }
    let rootSt;
    try {
      rootSt = await lstat(resolvedTrusted);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      await mkdir(resolvedTrusted, { recursive: true });
      rootSt = await lstat(resolvedTrusted);
    }
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        '安全拦截：受控根目录为符号链接或目录联接，已拒绝解压。',
      );
    }
    const rel = path.relative(resolvedTrusted, resolvedParent);
    const segs = rel ? rel.split(path.sep).filter((s) => s.length > 0) : [];
    let cur = resolvedTrusted;
    for (const seg of segs) {
      cur = path.join(cur, seg);
      try {
        const st = await lstat(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new BootstrapError(
            'E_BOOTSTRAP_ZIP_SLIP',
            422,
            `安全拦截：解压父路径存在符号链接或目录联接（${cur}），已拒绝解压。`,
          );
        }
      } catch (err) {
        if (err instanceof BootstrapError) throw err;
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          await mkdir(cur);
        } else {
          throw err;
        }
      }
    }
    return;
  }

  // Without explicit trustedRootDir, walk existing ancestors from resolvedParent upward only to reject symlink at resolvedParent,
  // then create missing tail segments without following links.
  const missingTail: string[] = [];
  let cursor = resolvedParent;
  while (true) {
    try {
      const st = await lstat(cursor);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_SLIP',
          422,
          `安全拦截：解压目标父路径包含符号链接或目录联接（${cursor}），已拒绝解压。`,
        );
      }
      break;
    } catch (err) {
      if (err instanceof BootstrapError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      missingTail.push(path.basename(cursor));
      cursor = parent;
    }
  }
  let buildPath = cursor;
  for (let i = missingTail.length - 1; i >= 0; i -= 1) {
    buildPath = path.join(buildPath, missingTail[i]!);
    await mkdir(buildPath);
  }
}

export async function extractZipBufferSafe(
  zipBytes: Buffer,
  destRootDir: string,
  options?: ExtractZipBufferSafeOptions,
): Promise<{ readonly extractedFilesCount: number }> {
  const resolvedDest = path.resolve(destRootDir);
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_ZIP_MAX_ENTRIES);
  const maxSingleFileBytes = Math.max(
    1,
    options?.maxSingleFileBytes ?? DEFAULT_ZIP_MAX_SINGLE_FILE_BYTES,
  );
  const maxTotalUncompressedBytes = Math.max(
    1,
    options?.maxTotalUncompressedBytes ?? DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES,
  );

  if (zipBytes.length < 22) {
    throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, '压缩包体积异常，无法解析 ZIP 中央目录。');
  }

  // Locate End of Central Directory (EOCD: 0x06054b50) scanning backwards
  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBytes.length - 65_557);
  for (let pos = zipBytes.length - 22; pos >= minSearch; pos -= 1) {
    if (zipBytes.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, '未找到合法的 ZIP EOCD 签名，拒绝解压。');
  }

  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0xffff || centralDirSize === 0xffffffff || centralDirOffset === 0xffffffff) {
    throw new BootstrapError(
      'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
      422,
      '安全拦截：不支持超大 ZIP64 归档或溢出条目数，已拒绝解压。',
    );
  }
  if (totalEntries > maxEntries) {
    throw new BootstrapError(
      'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
      422,
      `安全拦截（ZIP 预算超限）：归档条目数（${totalEntries}）超过允许上限（${maxEntries}），零落盘拒绝解压。`,
    );
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 中央目录偏移越界，拒绝解压。');
  }

  interface ValidatedZipItem {
    readonly rawEntryName: string;
    readonly strippedRelPosix: string;
    readonly isDirectory: boolean;
    readonly method: number;
    readonly expectedCrc32: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly localHeaderOffset: number;
  }

  const rawItems: Array<{
    readonly rawEntryName: string;
    readonly normalizedSegments: readonly string[];
    readonly isDirectory: boolean;
    readonly method: number;
    readonly expectedCrc32: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly localHeaderOffset: number;
  }> = [];

  let cursor = centralDirOffset;
  let declaredTotalUncompressed = 0;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > centralDirOffset + centralDirSize) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 中央目录条目截断，拒绝解压。');
    }
    if (zipBytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 中央目录条目签名损坏，拒绝解压。');
    }

    const method = zipBytes.readUInt16LE(cursor + 10);
    const expectedCrc32 = zipBytes.readUInt32LE(cursor + 16);
    const compressedSize = zipBytes.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const externalAttr = zipBytes.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > centralDirOffset + centralDirSize) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 文件名字段越界，拒绝解压。');
    }
    const rawEntryName = zipBytes.subarray(cursor + 46, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    // 1. Block symlinks (`S_IFLNK = 0o120000`)
    const unixModeType = (externalAttr >>> 16) & 0o170000;
    if (unixModeType === 0o120000) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截（Zip-Slip）：检测到 ZIP 符号链接条目「${rawEntryName}」，已拒绝解压。`,
      );
    }

    // 2. Block null bytes, absolute slashes, drive letters, and `..` segments BEFORE any normalization collapse!
    if (
      !rawEntryName ||
      rawEntryName.includes('\0') ||
      rawEntryName.startsWith('/') ||
      rawEntryName.startsWith('\\') ||
      /^[a-zA-Z]:/.test(rawEntryName)
    ) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截（Zip-Slip）：非法绝对路径或驱动器条目「${rawEntryName}」，已拒绝解压。`,
      );
    }

    const unified = rawEntryName.replace(/\\/g, '/');
    const isDirectory = unified.endsWith('/');
    const segments = unified.split('/').filter((s) => s.length > 0);
    for (const seg of segments) {
      if (seg === '..' || seg === '.') {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_SLIP',
          422,
          `安全拦截（Zip-Slip）：检测到路径穿越片段「${rawEntryName}」，已拒绝解压。`,
        );
      }
    }
    if (segments.length === 0) continue;

    // 3. Enforce single-file & cumulative uncompressed budget BEFORE touching disk! (R2-04)
    if (!isDirectory) {
      if (uncompressedSize > maxSingleFileBytes) {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
          422,
          `安全拦截（ZIP 预算超限）：单文件「${rawEntryName}」声明大小（${uncompressedSize}B）超过单文件上限（${maxSingleFileBytes}B），零落盘拒绝解压。`,
        );
      }
      declaredTotalUncompressed += uncompressedSize;
      if (declaredTotalUncompressed > maxTotalUncompressedBytes) {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
          422,
          `安全拦截（ZIP 预算超限）：归档累计展开总量（${declaredTotalUncompressed}B）超过总预算上限（${maxTotalUncompressedBytes}B），零落盘拒绝解压。`,
        );
      }
    }

    rawItems.push({
      rawEntryName,
      normalizedSegments: segments,
      isDirectory,
      method,
      expectedCrc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  // Detect optional single shared top-level directory (e.g. `ComfyUI-0.3.27/...`)
  let sharedTopSegment: string | null = null;
  if (options?.stripSingleTopFolder !== false && rawItems.length > 0) {
    const firstTop = rawItems[0]!.normalizedSegments[0]!;
    const allUnderSameTop = rawItems.every(
      (item) =>
        item.normalizedSegments[0] === firstTop &&
        (item.normalizedSegments.length > 1 || item.isDirectory),
    );
    if (allUnderSameTop) {
      sharedTopSegment = firstTop;
    }
  }

  const validated: ValidatedZipItem[] = [];
  for (const item of rawItems) {
    const effectiveSegs =
      sharedTopSegment && item.normalizedSegments[0] === sharedTopSegment
        ? item.normalizedSegments.slice(1)
        : item.normalizedSegments;
    if (effectiveSegs.length === 0) continue;

    const strippedRelPosix = effectiveSegs.join('/');
    const targetPath = path.resolve(resolvedDest, ...effectiveSegs);
    if (!isPathInsideRoot(resolvedDest, targetPath, { allowEqual: false })) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截（Zip-Slip）：解压目标路径越界「${item.rawEntryName}」。`,
      );
    }

    validated.push({
      rawEntryName: item.rawEntryName,
      strippedRelPosix,
      isDirectory: item.isDirectory,
      method: item.method,
      expectedCrc32: item.expectedCrc32,
      compressedSize: item.compressedSize,
      uncompressedSize: item.uncompressedSize,
      localHeaderOffset: item.localHeaderOffset,
    });
  }

  // R2-05: Pre-flight check destination & existing tree for reparse points (symlinks / junctions) BEFORE staging
  if (options?.trustedRootDir) {
    const resolvedTrusted = path.resolve(options.trustedRootDir);
    if (!isPathInsideRoot(resolvedTrusted, resolvedDest, { allowEqual: false })) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截：解压目标目录超出可信根目录边界（${resolvedDest}）。`,
      );
    }
  }
  let destExisted = false;
  try {
    const destStat = await lstat(resolvedDest);
    if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `安全拦截（重解析点）：解压目标目录为符号链接、目录联接或非目录（${resolvedDest}），已拒绝写入。`,
      );
    }
    await assertNoReparsePointsInExistingTree(resolvedDest);
    destExisted = true;
  } catch (err) {
    if (err instanceof BootstrapError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }

  // Pass 2: Decompress and verify ALL entries into memory/actual byte accounting BEFORE touching filesystem
  // so that any forged-header deflate bomb fails with ZERO disk writes (R2-04).
  const decodedEntries: Array<{ readonly relPosix: string; readonly isDirectory: boolean; readonly bytes?: Buffer }> = [];
  let actualTotalBytes = 0;

  for (const item of validated) {
    if (item.isDirectory) {
      decodedEntries.push({ relPosix: item.strippedRelPosix, isDirectory: true });
      continue;
    }

    if (item.localHeaderOffset + 30 > zipBytes.length) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 本地文件头越界。');
    }
    if (zipBytes.readUInt32LE(item.localHeaderOffset) !== 0x04034b50) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 本地文件头签名损坏。');
    }

    const localNameLen = zipBytes.readUInt16LE(item.localHeaderOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(item.localHeaderOffset + 28);
    const dataStart = item.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + item.compressedSize;
    if (dataEnd > zipBytes.length) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, 'ZIP 压缩数据体越界。');
    }

    const remainingTotalBudget = maxTotalUncompressedBytes - actualTotalBytes;
    const entryBudgetCap = Math.min(maxSingleFileBytes, remainingTotalBudget);
    if (entryBudgetCap < 0 || item.uncompressedSize > entryBudgetCap) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
        422,
        `安全拦截（ZIP 预算超限）：条目「${item.rawEntryName}」超出剩余解压字节预算。`,
      );
    }

    const rawSlice = zipBytes.subarray(dataStart, dataEnd);
    let plainBytes: Buffer;
    if (item.method === 0) {
      if (rawSlice.length > entryBudgetCap) {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
          422,
          `安全拦截（ZIP 预算超限）：条目「${item.rawEntryName}」实际字节数超过预算上限。`,
        );
      }
      plainBytes = rawSlice;
    } else if (item.method === 8) {
      try {
        // Bound inflate directly by product budget (never trusting archive-declared size alone)
        plainBytes = inflateRawSync(rawSlice, {
          maxOutputLength: Math.max(1, entryBudgetCap),
        });
      } catch (inflateErr) {
        const code = (inflateErr as NodeJS.ErrnoException)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE' || inflateErr instanceof RangeError) {
          throw new BootstrapError(
            'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
            422,
            `安全拦截（ZIP 预算超限）：条目「${item.rawEntryName}」实际解压字节数超出安全预算上限（${entryBudgetCap}B），零落盘终止。`,
          );
        }
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_SLIP',
          422,
          `ZIP 条目解压失败（${item.rawEntryName}）：${inflateErr instanceof Error ? inflateErr.message : String(inflateErr)}`,
        );
      }
    } else {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_SLIP',
        422,
        `不支持的 ZIP 压缩算法（method=${item.method}）。`,
      );
    }

    if (plainBytes.length > entryBudgetCap) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
        422,
        `安全拦截（ZIP 预算超限）：条目「${item.rawEntryName}」实际展开字节数（${plainBytes.length}B）超出剩余预算（${entryBudgetCap}B）。`,
      );
    }
    if (plainBytes.length !== item.uncompressedSize) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, `ZIP 条目长度校验不匹配（${item.rawEntryName}）。`);
    }
    if (computeCrc32(plainBytes) !== item.expectedCrc32) {
      throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, `ZIP 条目 CRC32 校验失败（${item.rawEntryName}）。`);
    }

    actualTotalBytes += plainBytes.length;
    if (actualTotalBytes > maxTotalUncompressedBytes) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED',
        422,
        `安全拦截（ZIP 预算超限）：实际累计展开字节数（${actualTotalBytes}B）超出总预算（${maxTotalUncompressedBytes}B）。`,
      );
    }

    decodedEntries.push({
      relPosix: item.strippedRelPosix,
      isDirectory: false,
      bytes: plainBytes,
    });
  }

  // Pass 3 (R2-05): Extract strictly into a brand-new exclusive sibling staging dir, then publish atomically
  const parentDir = path.dirname(resolvedDest);
  await ensureParentDirsWithoutSymlinks(parentDir, options?.trustedRootDir);
  const realParentDir = await realpath(parentDir);
  const stageDir = await mkdtemp(path.join(realParentDir, '.dsh-zip-stage-'));
  let extractedFilesCount = 0;

  try {
    for (const entry of decodedEntries) {
      const outPath = path.resolve(stageDir, ...entry.relPosix.split('/'));
      if (!isPathInsideRoot(stageDir, outPath, { allowEqual: false })) {
        throw new BootstrapError('E_BOOTSTRAP_ZIP_SLIP', 422, `暂存解压路径越界（${entry.relPosix}）。`);
      }
      if (entry.isDirectory) {
        await mkdir(outPath, { recursive: true });
      } else {
        await mkdir(path.dirname(outPath), { recursive: true });
        await writeFile(outPath, entry.bytes!);
        extractedFilesCount += 1;
      }
    }

    // Final reparse check on destination immediately prior to atomic directory publish
    let liveDestExists = false;
    try {
      const st = await lstat(resolvedDest);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new BootstrapError(
          'E_BOOTSTRAP_ZIP_SLIP',
          422,
          `安全拦截（重解析点）：发布前检测到目标目录变为符号链接或目录联接（${resolvedDest}）。`,
        );
      }
      await assertNoReparsePointsInExistingTree(resolvedDest);
      liveDestExists = true;
    } catch (err) {
      if (err instanceof BootstrapError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }

    if (!liveDestExists && !destExisted) {
      await rename(stageDir, resolvedDest);
    } else if (!liveDestExists) {
      await rename(stageDir, resolvedDest);
    } else {
      const backupDir = path.join(
        realParentDir,
        `.dsh-zip-old-${process.pid}-${randomBytes(6).toString('hex')}`,
      );
      await rename(resolvedDest, backupDir);
      try {
        await rename(stageDir, resolvedDest);
      } catch (swapErr) {
        await rename(backupDir, resolvedDest).catch(() => {});
        throw swapErr;
      }
      await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  return { extractedFilesCount };
}

async function resolveExistingAncestorForStatfs(targetPath: string): Promise<string> {
  let cur = path.resolve(targetPath);
  while (true) {
    if (existsSync(cur)) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return cur;
    }
    cur = parent;
  }
}

async function computeFileSha256(filePath: string): Promise<string> {
  const fh = await open(filePath, 'r');
  try {
    const hash = createHash('sha256');
    const buf = Buffer.alloc(256 * 1024);
    let pos = 0;
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

function defaultRunSubprocess(params: BootstrapSubprocessRunnerParams): Promise<void> {
  return new Promise((resolve, reject) => {
    if (params.signal.aborted) {
      reject(new Error('Bootstrap cancelled before subprocess spawn'));
      return;
    }

    const child: ChildProcess = spawn(params.command, [...params.args], {
      cwd: params.cwd,
      env: params.env ?? process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killTree = () => {
      if (!child.pid) {
        child.kill('SIGKILL');
        return;
      }
      if (process.platform === 'win32') {
        const tk = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        tk.unref();
      } else {
        child.kill('SIGKILL');
      }
    };

    const onAbort = () => {
      killTree();
    };
    params.signal.addEventListener('abort', onAbort, { once: true });

    const pipeLines = (stream: NodeJS.ReadableStream | null) => {
      if (!stream) return;
      let remainder = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        remainder += chunk;
        const lines = remainder.split(/\r?\n/);
        remainder = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) params.onLine(trimmed);
        }
      });
      stream.on('end', () => {
        if (remainder.trim()) params.onLine(remainder.trim());
      });
    };

    pipeLines(child.stdout);
    pipeLines(child.stderr);

    child.on('error', (err) => {
      params.signal.removeEventListener('abort', onAbort);
      const code = (err as NodeJS.ErrnoException)?.code ?? '';
      const hintZh =
        code === 'UNKNOWN' || code === 'EACCES' || code === 'EPERM'
          ? '（可执行文件格式异常或被系统安全软件/SmartScreen 拦截，请检查杀毒软件隔离区或重新部署 .venv）'
          : code === 'ENOENT'
            ? '（未找到目标 Python 可执行文件）'
            : '';
      reject(
        new BootstrapError(
          'E_BOOTSTRAP_EXEC_FAILED',
          500,
          `启动子进程失败（${code || err.message}）：${params.command}${hintZh}`,
        ),
      );
    });
    child.on('exit', (code) => {
      params.signal.removeEventListener('abort', onAbort);
      if (params.signal.aborted) {
        reject(new Error('部署任务已被用户取消'));
        return;
      }
      if (code === 0) {
        resolve();
      } else {
        reject(new BootstrapProcessExitError(code, params.command, params.args));
      }
    });
  });
}

function buildInitialStages(mode: BootstrapJobMode): BootstrapStageProgress[] {
  if (mode === 'models_only') {
    return [
      { stageId: 'preflight', labelZh: '1. 磁盘与镜像源预检', status: 'pending' },
      { stageId: 'download_models', labelZh: '2. 精选底座断点续传与校验', status: 'pending' },
      { stageId: 'smoke_verify', labelZh: '3. 刷新模型目录与画布就绪', status: 'pending' },
    ];
  }
  return [
    { stageId: 'preflight', labelZh: '1. 硬件、盘符与镜像源预检', status: 'pending' },
    { stageId: 'create_venv', labelZh: '2. 复用 DSH Python 3.12 创建隔离环境', status: 'pending' },
    { stageId: 'fetch_comfy', labelZh: '3. 获取并安全校验 ComfyUI 稳定版源码', status: 'pending' },
    { stageId: 'install_torch_deps', labelZh: '4. 按显卡架构安装 CUDA/ROCm PyTorch 与依赖', status: 'pending' },
    { stageId: 'download_models', labelZh: '5. 流式断点续传精选 .safetensors 底座', status: 'pending' },
    { stageId: 'smoke_verify', labelZh: '6. 冒烟自检并热切换本地真机模式', status: 'pending' },
  ];
}

export interface BootstrapProvisionerOptions {
  readonly getGithubMirrorPrefix?: () => string;
  readonly windowsSystemProxyReader?: ProxyOptions['windowsSystemProxyReader'];
  readonly connectTimeoutMs?: number;
  readonly idleChunkTimeoutMs?: number;
  readonly archiveConnectTimeoutMs?: number;
  readonly archiveIdleTimeoutMs?: number;
  readonly getProxyUrl: () => string;
  readonly getInstalledModelFiles: (assetRootDir: string) => Promise<{
    readonly checkpoints: readonly string[];
    readonly unetModels: readonly string[];
    readonly clipModels: readonly string[];
    readonly vaeModels: readonly string[];
    readonly upscaleModels: readonly string[];
    readonly clipVisionModels?: readonly string[];
    readonly ipadapterModels?: readonly string[];
    readonly controlnetModels?: readonly string[];
  }>;
  readonly detectGpu: () => Promise<DetectedGpuHardwareInfo>;
  readonly detectHostGpu?: () => Promise<DetectedGpuHardwareInfo>;
  readonly getDefaultTargetRoot: () => Promise<string>;
  readonly getCurrentActiveAssetRoot: () => string;
  readonly onActivateProvisionedEnv?: (params: {
    readonly comfyCodeDir: string;
    readonly primaryAssetRoot: string;
    readonly pythonExecPath: string;
    readonly hardwareProfile: HardwareBackendProfile;
    readonly selectedPacks: readonly BootstrapModelPackId[];
    readonly simulated?: boolean;
  }) => Promise<void>;
  readonly onProgress?: (snapshot: BootstrapJobSnapshot) => void;
  readonly simulator?: BootstrapSimulator;
  readonly resolveSimulator?: () => Promise<BootstrapSimulator | null>;
  readonly subprocessRunner?: BootstrapSubprocessRunner;
  readonly statfsImpl?: (targetPath: string) => Promise<{ bavail: number; blocks: number; bsize: number }>;
  readonly dshHome?: string;
  readonly hostStateDir?: string;
  readonly basePythonExecPath?: string;
  readonly trustContext?: ExecutionTrustContext;
  /** Independently obtained expected SHA-256 digest of the ComfyUI release archive (defaults to pinned OFFICIAL_COMFY_RELEASE_SHA256). */
  readonly expectedComfyReleaseSha256?: string;
  readonly dnsLookup?: DnsLookupFn;
  readonly allowedOutboundOrigins?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  /** Optional read hook for deterministic W3R-06 auto-heal IO error testing. */
  readonly autoHealReadFile?: (filePath: string) => Promise<Buffer | Uint8Array | string>;
  readonly maxResumeRetriesPerFile?: number;
  readonly now?: () => number;
}

export class BootstrapProvisioner {
  private readonly opts: BootstrapProvisionerOptions;
  private readonly now: () => number;
  private readonly subprocessRunner: BootstrapSubprocessRunner;
  private readonly statfsFn: (targetPath: string) => Promise<{ bavail: number; blocks: number; bsize: number }>;
  private readonly tickets = new Map<string, StoredBootstrapTicket>();
  private currentJob: BootstrapJobSnapshot | null = null;
  private activeAbortController: AbortController | null = null;
  private activeRunPromise: Promise<BootstrapJobSnapshot> | null = null;

  constructor(options: BootstrapProvisionerOptions) {
    this.opts = options;
    this.now = options.now ?? (() => Date.now());
    this.subprocessRunner = options.subprocessRunner ?? defaultRunSubprocess;
    this.statfsFn = options.statfsImpl ?? ((p: string) => statfs(p));
  }

  private resolveExecutionTrustContext(): ExecutionTrustContext {
    const extraReleaseSha = this.opts.expectedComfyReleaseSha256?.trim().toLowerCase();
    const existingDigests = this.opts.trustContext?.trustedReleaseDigests ?? [];
    const mergedDigests =
      extraReleaseSha && /^[a-f0-9]{64}$/.test(extraReleaseSha) && !existingDigests.includes(extraReleaseSha)
        ? [...existingDigests, extraReleaseSha]
        : existingDigests;
    return {
      ...this.opts.trustContext,
      ...(this.opts.dshHome && !this.opts.trustContext?.dshHome
        ? { dshHome: this.opts.dshHome }
        : {}),
      ...(this.opts.hostStateDir && !this.opts.trustContext?.hostStateDir
        ? { hostStateDir: this.opts.hostStateDir }
        : {}),
      ...(mergedDigests.length > 0 ? { trustedReleaseDigests: mergedDigests } : {}),
    };
  }

  private resolveBootstrapBasePythonCandidate(): string | null {
    if (this.opts.basePythonExecPath?.trim()) {
      return this.opts.basePythonExecPath.trim();
    }
    const bundled = resolveDshBundledPython312(this.opts.dshHome);
    if (bundled) return bundled;
    if (process.platform === 'win32') {
      const localAppData =
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      for (const ver of ['Python313', 'Python312', 'Python311']) {
        const cand = path.join(localAppData, 'Programs', 'Python', ver, 'python.exe');
        if (existsSync(cand)) return cand;
      }
      return null;
    }
    for (const cand of ['/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3']) {
      if (existsSync(cand)) return cand;
    }
    return null;
  }

  private async isTrustedBootstrapVenvReusable(
    venvPythonPath: string,
    targetRootDir: string,
  ): Promise<boolean> {
    try {
      await verifyTrustedBootstrapVenvInterpreter({
        venvPythonPath,
        targetRootDir,
        trustContext: this.resolveExecutionTrustContext(),
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * W3R5-03: Downloads and SHA-256-verifies the pinned ComfyUI release archive using the Host's
   * outbound security policy so user-reachable legacy credential re-verification can obtain
   * independently trusted release material without trusting current disk contents.
   */
  async fetchVerifiedOfficialReleaseArchive(options?: {
    readonly domesticPreferred?: boolean;
    readonly expectedSha256?: string;
    readonly signal?: AbortSignal;
  }): Promise<Buffer> {
    const trustCtx = this.resolveExecutionTrustContext();
    const allowedDigests = new Set<string>([OFFICIAL_COMFY_RELEASE_SHA256.toLowerCase()]);
    for (const d of trustCtx.trustedReleaseDigests ?? []) {
      const norm = d.trim().toLowerCase();
      if (/^[a-f0-9]{64}$/.test(norm)) allowedDigests.add(norm);
    }
    const targetSha = (
      options?.expectedSha256?.trim() ||
      this.opts.expectedComfyReleaseSha256?.trim() ||
      OFFICIAL_COMFY_RELEASE_SHA256
    ).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(targetSha) || !allowedDigests.has(targetSha)) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH',
        403,
        '请求的 ComfyUI 发行归档摘要不在宿主受信发行白名单中，拒绝下载或作为旧凭据升级依据。',
      );
    }
    const policy = this.buildOutboundPolicy();
    const proxyUrl = this.opts.getProxyUrl().trim();
    const preferred = options?.domesticPreferred ?? true;
    const abortCtrl = new AbortController();
    const signal = options?.signal ?? abortCtrl.signal;
    return await this.downloadSmallBufferWithFallback(
      this.archiveUrls(preferred),
      policy,
      proxyUrl,
      signal,
      targetSha,
    );
  }

  private async isTrustedBootstrapComfyReusable(comfyCodeDir: string): Promise<boolean> {
    try {
      const layout = await verifyTrustedComfyLayout(
        comfyCodeDir,
        process.platform,
        this.resolveExecutionTrustContext(),
        { allowStagedExtract: true },
      );
      return layout.entrypointTrustAnchor === 'host_trust_record';
    } catch {
      return false;
    }
  }

  getActiveJob(): BootstrapJobSnapshot | null {
    return this.sanitizeJobForPublic(this.currentJob);
  }

  /** R2-01: Strips `confirmationToken` from any snapshot serialized for SSE progress, initial snapshots, or Agent Tools. */
  sanitizeJobForPublic(snapshot: BootstrapJobSnapshot | null): BootstrapJobSnapshot | null {
    if (!snapshot) return null;
    if (!snapshot.ticket) return snapshot;
    const { confirmationToken: _stripped, ...safeTicket } = snapshot.ticket;
    void _stripped;
    return {
      ...snapshot,
      ticket: safeTicket,
    };
  }

  /** Strips `confirmationToken` so LLM Agent Tools can NEVER auto-confirm bootstrap downloads. */
  sanitizeJobForAgent(snapshot: BootstrapJobSnapshot | null): BootstrapJobSnapshot | null {
    return this.sanitizeJobForPublic(snapshot);
  }

  /** R2-01: Dedicated human-UI credential claim for an active awaiting_confirmation bootstrap plan. */
  claimConfirmationToken(planId: string): {
    readonly planId: string;
    readonly confirmationToken: string;
    readonly expiresAt: string;
  } {
    const stored = this.tickets.get(planId.trim());
    if (!stored || this.now() > stored.expiresAtMs) {
      this.tickets.delete(planId.trim());
      throw new BootstrapError(
        'E_BOOTSTRAP_CONFIRMATION_REQUIRED',
        404,
        '未找到有效的待确认部署单或确认单已过期，请重新生成确认单。',
      );
    }
    return {
      planId: stored.ticket.planId,
      confirmationToken: stored.tokenSecret,
      expiresAt: stored.ticket.expiresAt,
    };
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const reason = signal.reason;
    if (reason instanceof Error) {
      if (reason.name !== 'AbortError') {
        const wrapped = new Error(reason.message || 'Bootstrap operation aborted');
        wrapped.name = 'AbortError';
        throw wrapped;
      }
      throw reason;
    }
    const err = new Error(typeof reason === 'string' && reason ? reason : 'Bootstrap operation aborted');
    err.name = 'AbortError';
    throw err;
  }

  async getHydratedCatalog(params?: {
    readonly selectedPackIds?: readonly BootstrapModelPackId[];
    readonly targetAssetRoot?: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly gpu: DetectedGpuHardwareInfo;
    readonly packs: readonly HydratedModelPackCard[];
  }> {
    this.throwIfAborted(params?.signal);
    const gpu = await this.opts.detectGpu();
    this.throwIfAborted(params?.signal);
    const assetRoot = params?.targetAssetRoot?.trim() || this.opts.getCurrentActiveAssetRoot();
    const installedFiles = assetRoot
      ? await this.opts.getInstalledModelFiles(assetRoot)
      : { checkpoints: [], unetModels: [], clipModels: [], vaeModels: [], upscaleModels: [] };
    this.throwIfAborted(params?.signal);

    const packs = hydrateCuratedModelPacks({
      gpu,
      installedFiles,
      ...(params?.selectedPackIds ? { selectedPackIds: params.selectedPackIds } : {}),
    });
    return { gpu, packs };
  }

  private async resolveActiveSimulator(): Promise<BootstrapSimulator | null> {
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

  private archiveUrls(domesticPreferred: boolean) {
    return buildGithubArchiveCandidateUrls(officialGithub, {
      domesticPreferred, customMirrorPrefix: this.opts.getGithubMirrorPrefix?.(),
    });
  }

  private proxyFor(url: string, proxyUrl: string) {
    return resolveSmartOutboundProxyUrl(url, { proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader });
  }

  async probeMirrors(signal?: AbortSignal, pending: readonly CuratedModelArtifactFile[] = []): Promise<BootstrapMirrorStatus> {
    this.throwIfAborted(signal);
    const sim = await this.resolveActiveSimulator();
    this.throwIfAborted(signal);
    if (sim) {
      return {
        pypiSourceLabelZh: '清华 TUNA 镜像源（仿真器高速通道）',
        pypiIndexUrl: 'https://pypi.tuna.tsinghua.edu.cn/simple',
        modelMirrorLabelZh: '国内高速镜像源（HF-Mirror / 魔搭）',
        domesticPreferred: true,
        requiresProxyWarning: false,
        noticeZh: '镜像探测正常：优先走国内高速源并支持 HTTP Range 断点续传',
      };
    }

    const proxyUrl = this.opts.getProxyUrl().trim();
    const policy = this.buildOutboundPolicy();

    const quickCheck = async (url: string): Promise<boolean> => {
      if (signal?.aborted) return false;
      try {
        const resp = await performSafeHttpRequest({
          url,
          method: 'HEAD',
          policy,
          timeoutMs: 1_500,
          signal,
          resolveProxyUrl: (target) => this.proxyFor(target, proxyUrl),
          ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
        });
        resp.bodyStream.destroy();
        resp.dispose();
        return resp.status >= 200 && resp.status < 500;
      } catch {
        return false;
      }
    };

    const [modelscopeOk, tunaOk, hfMirrorOk, officialHfOk] = await Promise.all([
      quickCheck('https://www.modelscope.cn/'),
      quickCheck('https://pypi.tuna.tsinghua.edu.cn/simple/'),
      quickCheck('https://hf-mirror.com/'),
      quickCheck('https://huggingface.co/'),
    ]);
    this.throwIfAborted(signal);

    const domesticPreferred = modelscopeOk || tunaOk || hfMirrorOk || !officialHfOk;
    const crossBorder = pending.some((file) => !file.modelscopeUrl);
    const direct = pending.length > 0 && !crossBorder && modelscopeOk;
    const requiresProxyWarning = !direct && (crossBorder || !hfMirrorOk) && !officialHfOk &&
      !this.proxyFor('https://huggingface.co/', proxyUrl);

    return {
      pypiSourceLabelZh: tunaOk ? '清华大学 TUNA PyPI 镜像' : '官方 PyPI 源',
      pypiIndexUrl: tunaOk
        ? 'https://pypi.tuna.tsinghua.edu.cn/simple'
        : 'https://pypi.org/simple',
      modelMirrorLabelZh: direct ? '魔搭 ModelScope 国内直连' : domesticPreferred ? '多源自动切换' : 'HuggingFace 官方源',
      domesticPreferred,
      requiresProxyWarning,
      noticeZh: direct
        ? '已锁定魔搭 ModelScope 国内直连源，支持断点续传'
        : requiresProxyWarning
          ? (crossBorder ? '所选列表含跨境源权重，' : '模型源连接受阻，') +
            '无代理可能较慢或超时，建议配置代理或使用卡片上的「导入本地已下载权重」'
          : '已启用多源自动切换，支持断点续传',
    };
  }

  private async readLocalRelease(file: string, signal?: AbortSignal): Promise<Buffer> {
    const { realPath } = await validateLocalFilesystemPath(file, {
      labelZh: '离线 ComfyUI 归档', requireExists: true, expectKind: 'file',
    });
    const handle = await open(realPath, 'r');
    try {
      const { size } = await handle.stat();
      if (size > 250 * MB) throw new BootstrapError('E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED', 422, '离线归档超过 250 MB。');
      const data = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        this.throwIfAborted(signal);
        const { bytesRead } = await handle.read(data, offset, size - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== size || (await handle.stat()).size !== size ||
          !timingSafeEqual(createHash('sha256').update(data).digest(), Buffer.from(OFFICIAL_COMFY_RELEASE_SHA256, 'hex'))) {
        throw new BootstrapError('E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH', 422, '离线归档与 ComfyUI 0.3.27 官方 SHA-256 不匹配。');
      }
      return data;
    } finally {
      await handle.close();
    }
  }

  async importLocalModelWeight(params: {
    readonly artifactKey?: unknown;
    readonly packId?: unknown;
    readonly filename?: unknown;
    readonly sourceFilePath?: unknown;
    readonly signal?: AbortSignal;
  }) {
    const { artifactKey, packId, filename, sourceFilePath, signal } = params;
    this.throwIfAborted(signal);
    const file = artifactKey !== undefined
      ? CURATED_BASE_MODEL_PACKS.flatMap((pack) => pack.files).find((entry) => entry.artifactKey === artifactKey)
      : isBootstrapModelPackId(packId)
        ? CURATED_BASE_MODEL_PACK_MAP[packId].files.find((entry) => entry.filename === filename)
        : undefined;
    if (!file) throw new BootstrapError('E_BOOTSTRAP_INVALID_PACK', 400, '请选择精选模型包中已登记的权重。');
    const invalid = (message: string) => new BootstrapError('E_BOOTSTRAP_MODEL_VERIFY', 422, message);
    const extension = path.extname(file.filename).toLowerCase();
    if (typeof sourceFilePath !== 'string' || path.extname(sourceFilePath).toLowerCase() !== extension ||
        !['.safetensors', '.gguf'].includes(extension)) throw invalid('本地权重格式与目标文件不一致。');
    const { realPath: source } = await validateLocalFilesystemPath(sourceFilePath, {
      labelZh: '本地权重', requireExists: true, expectKind: 'file',
    });
    const root = this.opts.getCurrentActiveAssetRoot().trim();
    if (!root || !path.isAbsolute(root)) throw new BootstrapError('E_BOOTSTRAP_INVALID_TARGET', 400, '请先设置本地共享资产目录。');
    const verify = async (filePath: string) => {
      try {
        if (await isSimulatorModelWeightStub(filePath, extension)) throw invalid('禁止导入沙盒占位权重。');
        return extension === '.gguf' ? await verifyGgufFile(filePath) : await verifySafetensorsFile(filePath);
      } catch (err) {
        throw invalid(err instanceof Error ? err.message : '本地权重校验失败。');
      }
    };
    const meta = await verify(source);
    if (meta.sizeBytes > 25 * GB) throw invalid('权重文件超出 25 GB 上限。');
    const parent = path.join(root, 'models', file.subfolder);
    const target = path.join(parent, file.filename);
    const validateTarget = () => validateLocalFilesystemPath(target, {
      labelZh: '模型入库位置', requireExists: false, expectKind: 'file',
    });
    await validateTarget();
    await mkdir(parent, { recursive: true });
    await validateTarget();
    const temp = target + '.import-' + randomBytes(12).toString('hex') + '.part';
    this.throwIfAborted(signal);
    const handle = await open(temp, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      try {
        for await (const chunk of createReadStream(source, { signal, end: meta.sizeBytes - 1, highWaterMark: MB })) {
          hash.update(chunk);
          await handle.writeFile(chunk);
        }
      } finally {
        await handle.close();
      }
      const sha256 = hash.digest('hex');
      if (file.sha256 && sha256 !== file.sha256.toLowerCase()) throw invalid('权重 SHA-256 校验不一致。');
      if ((await verify(temp)).sizeBytes !== meta.sizeBytes) throw invalid('复制时权重长度发生变化。');
      await validateTarget();
      this.throwIfAborted(signal);
      await atomicReplaceFileWithBackup(temp, target, {
        onCommitted: () => {
          recordCommittedWeightFile({ absolutePath: target, sha256, ownerId: file.artifactKey, source: 'bootstrap_provisioner' });
        },
      });
    } finally {
      await rm(temp, { force: true });
    }
    const { packs } = await this.getHydratedCatalog({ targetAssetRoot: root, signal });
    return { curatedPacks: packs };
  }

  async preparePlan(params: {
    readonly localReleaseZipPath?: string;
    readonly mode?: BootstrapJobMode;
    readonly targetRootDir?: string;
    readonly hardwareProfile?: HardwareBackendProfile;
    readonly selectedPacks?: readonly BootstrapModelPackId[];
    readonly origin?: 'ui' | 'agent_tool';
    readonly signal?: AbortSignal;
  }): Promise<BootstrapJobSnapshot> {
    this.throwIfAborted(params.signal);
    if (this.currentJob?.status === 'running') {
      throw new BootstrapError(
        'E_BOOTSTRAP_BUSY',
        409,
        '当前已有正在运行的本地部署/底座下载任务，请等待完成或先取消当前任务。',
      );
    }

    const mode: BootstrapJobMode = params.mode ?? 'full_engine_and_models';
    const localReleaseZipPath = params.localReleaseZipPath?.trim();
    if (localReleaseZipPath) await this.readLocalRelease(localReleaseZipPath, params.signal);
    const rawSelected = params.selectedPacks ?? [];
    const selectedPacks: BootstrapModelPackId[] = [];
    for (const id of rawSelected) {
      if (!isBootstrapModelPackId(id)) {
        throw new BootstrapError('E_BOOTSTRAP_INVALID_PACK', 400, `未知的底座模型包 ID：${String(id)}`);
      }
      if (!selectedPacks.includes(id)) {
        selectedPacks.push(id);
      }
    }

    if (mode === 'models_only' && selectedPacks.length === 0) {
      throw new BootstrapError(
        'E_BOOTSTRAP_INVALID_PACK',
        400,
        '仅下载底座模式下请至少勾选 1 款精选模型包。',
      );
    }

    const sim = await this.resolveActiveSimulator();
    this.throwIfAborted(params.signal);
    const gpu = await this.opts.detectGpu();
    this.throwIfAborted(params.signal);
    let effectiveGpu = gpu;
    if (
      !sim &&
      mode === 'full_engine_and_models' &&
      !params.hardwareProfile &&
      this.opts.detectHostGpu
    ) {
      const hostGpu = await this.opts.detectHostGpu();
      this.throwIfAborted(params.signal);
      if (hostGpu.vendor === 'nvidia' || hostGpu.vendor === 'amd') {
        effectiveGpu = hostGpu;
      }
    }
    const effectiveHardwareProfile: HardwareBackendProfile =
      params.hardwareProfile ?? effectiveGpu.recommendedProfile;

    let targetRootDir: string;
    let comfyCodeDir: string;
    let primaryAssetRoot: string;

    if (mode === 'models_only') {
      const currentAsset = this.opts.getCurrentActiveAssetRoot().trim();
      const rawCustom = params.targetRootDir?.trim();
      primaryAssetRoot = path.resolve(rawCustom || currentAsset || (await this.opts.getDefaultTargetRoot()));
      targetRootDir = primaryAssetRoot;
      comfyCodeDir = primaryAssetRoot;
    } else {
      const defaultRoot = await this.opts.getDefaultTargetRoot();
      const chosen = (params.targetRootDir ?? '').trim() || defaultRoot;
      if (chosen.startsWith('\\\\') || chosen.startsWith('//')) {
        throw new BootstrapError(
          'E_BOOTSTRAP_INVALID_TARGET',
          400,
          '禁止在远程 UNC 网络共享目录上部署本地 Python 虚拟环境，请选择本地磁盘路径。',
        );
      }
      targetRootDir = path.resolve(chosen);
      comfyCodeDir = path.join(targetRootDir, 'ComfyUI');
      primaryAssetRoot = path.join(targetRootDir, 'ComfyUI-Shared');
    }

    const rawInstalledFiles = await this.opts.getInstalledModelFiles(primaryAssetRoot);
    this.throwIfAborted(params.signal);
    const installedFiles = await this.filterOutSimulatorStubInstalledFiles(
      primaryAssetRoot,
      rawInstalledFiles,
      Boolean(sim),
    );
    this.throwIfAborted(params.signal);
    const dedupPlan = computeDeduplicatedSelectionPlan({
      selectedPackIds: selectedPacks,
      installedFiles,
    });

    const rawCheckpoint = await this.readCheckpoint(targetRootDir);
    this.throwIfAborted(params.signal);
    const venvPythonPath =
      process.platform === 'win32'
        ? path.join(targetRootDir, '.venv', 'Scripts', 'python.exe')
        : path.join(targetRootDir, '.venv', 'bin', 'python');
    const checkpointReusable =
      rawCheckpoint !== null &&
      (sim
        ? rawCheckpoint.simulated !== false
        : rawCheckpoint.simulated !== true &&
          rawCheckpoint.hardwareProfile === effectiveHardwareProfile &&
          (!rawCheckpoint.venvCreated ||
            (await this.isTrustedBootstrapVenvReusable(venvPythonPath, targetRootDir))) &&
          (!rawCheckpoint.comfyExtracted ||
            (await this.isTrustedBootstrapComfyReusable(comfyCodeDir))) &&
          (!rawCheckpoint.torchDepsInstalled || !(await isSimulatorTorchStub(targetRootDir))));
    const checkpoint = checkpointReusable ? rawCheckpoint : null;
    this.throwIfAborted(params.signal);
    const engineAlreadyReady =
      mode === 'models_only' ||
      Boolean(checkpoint?.venvCreated && checkpoint?.comfyExtracted && checkpoint?.torchDepsInstalled);

    const engineEstimatedBytes =
      mode === 'models_only' || engineAlreadyReady
        ? 0
        : effectiveHardwareProfile === 'cuda_nvidia'
          ? ENGINE_ESTIMATED_BYTES_CUDA
          : ENGINE_ESTIMATED_BYTES_ROCM;

    const safetyMarginBytes =
      mode === 'models_only' ? MODELS_ONLY_SAFETY_MARGIN_BYTES : FULL_ENGINE_SAFETY_MARGIN_BYTES;
    const totalRequiredBytes = engineEstimatedBytes + dedupPlan.modelsDownloadBytes;

    const statAnchor = await resolveExistingAncestorForStatfs(targetRootDir);
    let targetFreeBytes = 100 * GB;
    try {
      const fsInfo = await this.statfsFn(statAnchor);
      targetFreeBytes = Math.max(0, Number(fsInfo.bavail) * (Number(fsInfo.bsize) || 4096));
    } catch {
      // fallback if synthetic path in virtual environment
    }
    this.throwIfAborted(params.signal);

    const diskSpaceSufficient = targetFreeBytes >= totalRequiredBytes + safetyMarginBytes;
    const reqGb = ((totalRequiredBytes + safetyMarginBytes) / GB).toFixed(1);
    const freeGb = (targetFreeBytes / GB).toFixed(1);
    const diskCheckSummaryZh = diskSpaceSufficient
      ? `磁盘空间充足：可用 ${freeGb} GB ≥ 预计占用含安全余量 ${reqGb} GB`
      : `磁盘剩余空间不足：当前可用 ${freeGb} GB，至少需要 ${reqGb} GB（含安全余量），请切换其他盘符或减少勾选模型包`;

    const mirrorStatus = await this.probeMirrors(params.signal, dedupPlan.orderedUniqueFiles);
    // R2-22: Final abort guard IMMEDIATELY before issuing ticket or publishing SSE state!
    this.throwIfAborted(params.signal);
    const nowMs = this.now();
    const planId = 'bplan_' + randomBytes(8).toString('hex');
    const tokenSecret = randomBytes(24).toString('hex');
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + TICKET_TTL_MS).toISOString();

    const ticket: BootstrapApprovalTicket = {
      ...(localReleaseZipPath ? { localReleaseZipPath } : {}),
      planId,
      mode,
      targetRootDir,
      comfyCodeDir,
      primaryAssetRoot,
      effectiveHardwareProfile,
      gpuModelName: effectiveGpu.modelName,
      selectedPacks,
      deduplicatedFilesCount: dedupPlan.orderedUniqueFiles.length,
      engineEstimatedBytes,
      modelsDownloadBytes: dedupPlan.modelsDownloadBytes,
      deduplicatedSavedBytes: dedupPlan.deduplicatedSavedBytes,
      totalRequiredBytes,
      safetyMarginBytes,
      targetFreeBytes,
      diskSpaceSufficient,
      diskCheckSummaryZh,
      mirrorStatus,
      confirmationRequired: true,
      confirmationToken: tokenSecret,
      issuedAt,
      expiresAt,
    };

    this.tickets.set(planId, {
      ticket,
      tokenSecret,
      expiresAtMs: nowMs + TICKET_TTL_MS,
    });

    const snapshot: BootstrapJobSnapshot = {
      jobId: planId,
      mode,
      status: 'awaiting_confirmation',
      targetRootDir,
      effectiveHardwareProfile,
      selectedPacks,
      currentStage: null,
      overallPercent: 0,
      downloadedBytes: 0,
      totalDownloadBytes: dedupPlan.modelsDownloadBytes,
      speedBytesPerSec: 0,
      activeFileLabel: null,
      stages: buildInitialStages(mode),
      logTail: [
        `[${issuedAt}] 已生成${mode === 'models_only' ? '精选底座补装' : '本地全自动适配部署'}方案，等待人工确认后启动…`,
      ],
      ticket,
      resumableCheckpointExists: Boolean(checkpoint),
      errorZh: diskSpaceSufficient ? null : diskCheckSummaryZh,
      origin: params.origin ?? 'ui',
      updatedAt: issuedAt,
    };

    const publicSnapshot = this.sanitizeJobForPublic(snapshot)!;
    this.currentJob = publicSnapshot;
    this.opts.onProgress?.(publicSnapshot);
    return snapshot;
  }

  async startApprovedBootstrap(params: {
    readonly planId: string;
    readonly confirmationToken: string;
    readonly userConfirmed: boolean;
  }): Promise<BootstrapJobSnapshot> {
    if (params.userConfirmed !== true || !params.confirmationToken?.trim()) {
      throw new BootstrapError(
        'E_BOOTSTRAP_CONFIRMATION_REQUIRED',
        403,
        '安全拦截：启动本地环境部署或下载大型底座模型必须经过人工点击确认（缺少 confirmationToken）。',
      );
    }

    if (this.currentJob?.status === 'running') {
      throw new BootstrapError('E_BOOTSTRAP_BUSY', 409, '已有部署任务正在运行中。');
    }

    const stored = this.tickets.get(params.planId);
    if (!stored || this.now() > stored.expiresAtMs) {
      this.tickets.delete(params.planId);
      throw new BootstrapError(
        'E_BOOTSTRAP_CONFIRMATION_REQUIRED',
        403,
        '安全拦截：部署确认票据不存在或已过期，请重新生成确认单后再点击启动。',
      );
    }

    const expectedBuf = Buffer.from(stored.tokenSecret, 'utf8');
    const providedBuf = Buffer.from(params.confirmationToken.trim(), 'utf8');
    if (
      expectedBuf.length !== providedBuf.length ||
      !timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new BootstrapError(
        'E_BOOTSTRAP_CONFIRMATION_REQUIRED',
        403,
        '安全拦截：部署确认票据签名不匹配，拒绝未授权自动下载。',
      );
    }

    if (!stored.ticket.diskSpaceSufficient) {
      throw new BootstrapError(
        'E_BOOTSTRAP_INSUFFICIENT_DISK',
        409,
        stored.ticket.diskCheckSummaryZh,
      );
    }

    // Consume single-use ticket immediately
    this.tickets.delete(params.planId);

    const ac = new AbortController();
    this.activeAbortController = ac;
    const { confirmationToken: _used, ...consumedTicket } = stored.ticket;
    void _used;

    const runningSnapshot: BootstrapJobSnapshot = {
      jobId: stored.ticket.planId,
      mode: stored.ticket.mode,
      status: 'running',
      targetRootDir: stored.ticket.targetRootDir,
      effectiveHardwareProfile: stored.ticket.effectiveHardwareProfile,
      selectedPacks: stored.ticket.selectedPacks,
      currentStage: 'preflight',
      overallPercent: 2,
      downloadedBytes: 0,
      totalDownloadBytes: stored.ticket.modelsDownloadBytes,
      speedBytesPerSec: 0,
      activeFileLabel: null,
      stages: buildInitialStages(stored.ticket.mode),
      logTail: [`[${new Date(this.now()).toISOString()}] 人工确认通过，开始执行本地自适应部署流水线…`],
      ticket: consumedTicket,
      resumableCheckpointExists: Boolean(await this.readCheckpoint(stored.ticket.targetRootDir)),
      errorZh: null,
      origin: 'ui',
      updatedAt: new Date(this.now()).toISOString(),
    };

    this.currentJob = runningSnapshot;
    this.opts.onProgress?.(runningSnapshot);

    const runPromise = this.executePipeline(consumedTicket, ac.signal).finally(() => {
      if (this.activeAbortController === ac) {
        this.activeAbortController = null;
      }
      if (this.activeRunPromise === runPromise) {
        this.activeRunPromise = null;
      }
    });
    this.activeRunPromise = runPromise;

    return runningSnapshot;
  }

  async waitForIdle(): Promise<BootstrapJobSnapshot | null> {
    if (this.activeRunPromise) {
      await this.activeRunPromise.catch(() => {});
    }
    return this.currentJob;
  }

  async cancelActiveBootstrap(): Promise<BootstrapJobSnapshot | null> {
    if (this.activeAbortController) {
      this.activeAbortController.abort(new Error('Cancelled by user'));
    }
    if (this.activeRunPromise) {
      await this.activeRunPromise.catch(() => {});
    }
    return this.currentJob;
  }

  /**
   * Binds an installed curated base model pack directly onto a `ScratchWorkspaceAst`,
   * preserving `gateMode` & `tier` while switching to the pack's architecture and optimal defaults.
   */
  applyInstalledPackToWorkspace(
    currentWorkspace: ScratchWorkspaceAst,
    packId: BootstrapModelPackId,
  ): ScratchWorkspaceAst {
    const spec = CURATED_BASE_MODEL_PACK_MAP[packId];
    if (
      spec &&
      (packId === 'controlnet_union_sdxl_promax' || packId === 'controlnet_union_krea_flux_fp8')
    ) {
      const cnFile = spec.files[0]!.filename;
      const nextBlocks: Record<string, ScratchBlockNode> = { ...currentWorkspace.blocks };
      const existingCn = Object.values(nextBlocks).find(
        (b) => b.kind === 'controlnet_guidance' && !b.disabled,
      );
      if (existingCn) {
        nextBlocks[existingCn.id] = {
          ...existingCn,
          params: {
            ...existingCn.params,
            controlNetName: cnFile,
          },
        };
        return {
          ...currentWorkspace,
          blocks: nextBlocks,
          updatedAt: new Date(this.now()).toISOString(),
        };
      }
      // Mount a new ControlNet block directly after positive prompt
      const posBlock = Object.values(nextBlocks).find(
        (b) => b.kind === 'prompt_positive' && !b.disabled,
      );
      const samplerBlock = Object.values(nextBlocks).find(
        (b) => b.kind === 'sampler_single_pass' && !b.disabled,
      );
      if (posBlock && samplerBlock) {
        let idx = 1;
        while (nextBlocks[`controlnet_${idx}`]) idx += 1;
        const cnId = `controlnet_${idx}`;
        nextBlocks[cnId] = {
          id: cnId,
          kind: 'controlnet_guidance',
          category: 'conditioning',
          arch: 'universal',
          params: {
            imagePath: '',
            controlNetName: cnFile,
            preprocessor: 'canny_native',
            strength: 0.85,
            startPercent: 0.0,
            endPercent: 0.85,
            cannyLowThreshold: 0.35,
            cannyHighThreshold: 0.75,
            auxResolution: 1024,
            imageFrozenPath: '',
            imageFingerprint: '',
          },
          inputs: {
            positive_in: posBlock.id,
          },
          ...(posBlock.nextId ? { nextId: posBlock.nextId } : {}),
        };
        nextBlocks[posBlock.id] = {
          ...posBlock,
          nextId: cnId,
        };
        nextBlocks[samplerBlock.id] = {
          ...samplerBlock,
          inputs: {
            ...samplerBlock.inputs,
            positive_in: cnId,
          },
        };
        return {
          ...currentWorkspace,
          blocks: nextBlocks,
          updatedAt: new Date(this.now()).toISOString(),
        };
      }
    }

    if (!spec || !spec.canvasBinding) {
      throw new BootstrapError(
        'E_BOOTSTRAP_INVALID_PACK',
        400,
        `组件包「${packId}」属于通用超分/VAE配套工具包，已自动供所有画布超分节点调用，无需单独设为画布主底座。`,
      );
    }

    const binding = spec.canvasBinding;
    const basePresetId =
      binding.arch === 'krea2'
        ? 'break_dimension_cinema_lighting'
        : 'delicate_brush_anime_wallpaper';

    const activeTier = resolveHardwareTierId(
      currentWorkspace.blocks[currentWorkspace.rootHatId]?.params.tier,
    );
    const freshAst = buildPresetWorkspaceAst(basePresetId, {
      gateMode: currentWorkspace.gateMode,
      tier: activeTier,
    });

    const nextBlocks: Record<string, ScratchBlockNode> = { ...freshAst.blocks };
    for (const [id, block] of Object.entries(nextBlocks)) {
      if (binding.arch === 'krea2' && block.kind === 'model_krea2_loader') {
        nextBlocks[id] = {
          ...block,
          params: {
            ...block.params,
            ...(binding.unetName ? { unetName: binding.unetName } : {}),
            ...(binding.weightDtype ? { weightDtype: binding.weightDtype } : {}),
            ...(binding.clipName ? { clipName: binding.clipName } : {}),
            ...(binding.vaeName ? { vaeName: binding.vaeName } : {}),
          },
        };
      } else if (binding.arch === 'illustrious' && block.kind === 'model_illustrious_loader') {
        nextBlocks[id] = {
          ...block,
          params: {
            ...block.params,
            ...(binding.ckptName ? { ckptName: binding.ckptName } : {}),
            ...(binding.externalVaeName !== undefined
              ? { externalVaeName: binding.externalVaeName }
              : {}),
          },
        };
      } else if (block.kind === 'sampler_single_pass') {
        nextBlocks[id] = {
          ...block,
          params: {
            ...block.params,
            ...(binding.recommendedSteps !== undefined ? { steps: binding.recommendedSteps } : {}),
            ...(binding.recommendedCfg !== undefined ? { cfg: binding.recommendedCfg } : {}),
          },
        };
      } else if (block.kind === 'prompt_positive') {
        nextBlocks[id] = {
          ...block,
          params: {
            ...block.params,
            text: binding.samplePromptZhOrTags,
            tags: binding.sampleTags ? [...binding.sampleTags] : [],
          },
        };
      }
    }

    return {
      ...freshAst,
      title: `${spec.titleZh.split('·')[0]!.trim()}`,
      blocks: nextBlocks,
    };
  }

  private pushLog(line: string): void {
    if (!this.currentJob) return;
    const nextLogs = [...this.currentJob.logTail, line].slice(-MAX_LOG_TAIL_LINES);
    this.currentJob = {
      ...this.currentJob,
      logTail: nextLogs,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.opts.onProgress?.(this.currentJob);
  }

  private updateStage(
    stageId: BootstrapStageId,
    status: BootstrapStageProgress['status'],
    overallPercent: number,
    extra?: Partial<
      Pick<
        BootstrapJobSnapshot,
        'downloadedBytes' | 'totalDownloadBytes' | 'speedBytesPerSec' | 'activeFileLabel' | 'resumableCheckpointExists'
      >
    > & { readonly detailZh?: string },
  ): void {
    if (!this.currentJob) return;
    const stages = this.currentJob.stages.map((s) =>
      s.stageId === stageId
        ? {
            ...s,
            status,
            ...(extra?.detailZh !== undefined ? { detailZh: extra.detailZh } : {}),
          }
        : s,
    );
    this.currentJob = {
      ...this.currentJob,
      currentStage: stageId,
      overallPercent: Math.max(0, Math.min(100, Math.round(overallPercent))),
      stages,
      ...(extra?.downloadedBytes !== undefined ? { downloadedBytes: extra.downloadedBytes } : {}),
      ...(extra?.totalDownloadBytes !== undefined
        ? { totalDownloadBytes: extra.totalDownloadBytes }
        : {}),
      ...(extra?.speedBytesPerSec !== undefined
        ? { speedBytesPerSec: extra.speedBytesPerSec }
        : {}),
      ...(extra?.activeFileLabel !== undefined ? { activeFileLabel: extra.activeFileLabel } : {}),
      ...(extra?.resumableCheckpointExists !== undefined
        ? { resumableCheckpointExists: extra.resumableCheckpointExists }
        : {}),
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.opts.onProgress?.(this.currentJob);
  }

  private async filterOutSimulatorStubInstalledFiles(
    assetRootDir: string,
    installed: Awaited<ReturnType<BootstrapProvisionerOptions['getInstalledModelFiles']>>,
    simActive: boolean,
  ): Promise<Awaited<ReturnType<BootstrapProvisionerOptions['getInstalledModelFiles']>>> {
    if (simActive) {
      return installed;
    }
    const filterList = async (
      subfolders: readonly string[],
      names: readonly string[],
    ): Promise<readonly string[]> => {
      const kept: string[] = [];
      for (const name of names) {
        let isStub = false;
        for (const sub of subfolders) {
          if (await isSimulatorModelWeightStub(path.join(assetRootDir, 'models', sub, name))) {
            isStub = true;
            break;
          }
        }
        if (!isStub) {
          kept.push(name);
        }
      }
      return kept;
    };

    const [checkpoints, unetModels, clipModels, vaeModels, upscaleModels, controlnetModels] =
      await Promise.all([
        filterList(['checkpoints'], installed.checkpoints),
        filterList(['unet', 'diffusion_models'], installed.unetModels),
        filterList(['clip', 'text_encoders'], installed.clipModels),
        filterList(['vae'], installed.vaeModels),
        filterList(['upscale_models'], installed.upscaleModels),
        installed.controlnetModels
          ? filterList(['controlnet'], installed.controlnetModels)
          : Promise.resolve(undefined),
      ]);

    return {
      checkpoints,
      unetModels,
      clipModels,
      vaeModels,
      upscaleModels,
      clipVisionModels: await filterList(['clip_vision'], installed.clipVisionModels ?? []),
      ipadapterModels: await filterList(['ipadapter'], installed.ipadapterModels ?? []),
      ...(controlnetModels ? { controlnetModels } : {}),
    };
  }

  private async purgeSimulatorStubWeightsForPacks(
    assetRootDir: string,
    packIds: readonly BootstrapModelPackId[],
  ): Promise<number> {
    let removedCount = 0;
    const seen = new Set<string>();
    for (const packId of packIds) {
      const pack = CURATED_BASE_MODEL_PACK_MAP[packId];
      if (!pack) continue;
      for (const file of pack.files) {
        const destPath = path.join(assetRootDir, 'models', file.subfolder, file.filename);
        if (seen.has(destPath)) continue;
        seen.add(destPath);
        if (await isSimulatorModelWeightStub(destPath)) {
          await rm(destPath, { force: true });
          await rm(`${destPath}.part`, { force: true });
          await rm(`${destPath}.part.meta.json`, { force: true });
          await rm(`${destPath}.resume`, { force: true });
          await rm(`${destPath}.resume.meta.json`, { force: true });
          await rm(`${destPath}.resume.json`, { force: true });
          removedCount += 1;
        }
      }
    }
    return removedCount;
  }

  private async readCheckpoint(
    targetRootDir: string,
  ): Promise<PersistedBootstrapCheckpoint | null> {
    const cpPath = path.join(targetRootDir, '.bootstrap-checkpoint.json');
    if (!existsSync(cpPath)) return null;
    try {
      const raw = JSON.parse(await readFile(cpPath, 'utf8')) as Partial<PersistedBootstrapCheckpoint>;
      if (raw && raw.schemaVersion === 1) {
        return {
          schemaVersion: 1,
          targetRootDir,
          hardwareProfile: raw.hardwareProfile ?? 'cuda_nvidia',
          ...(typeof raw.simulated === 'boolean' ? { simulated: raw.simulated } : {}),
          venvCreated: Boolean(raw.venvCreated),
          comfyExtracted: Boolean(raw.comfyExtracted),
          torchDepsInstalled: Boolean(raw.torchDepsInstalled),
          updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
        };
      }
    } catch {
      // ignore
    }
    return null;
  }

  private async saveCheckpoint(
    targetRootDir: string,
    patch: Partial<Omit<PersistedBootstrapCheckpoint, 'schemaVersion' | 'targetRootDir' | 'updatedAt'>> & {
      readonly hardwareProfile: HardwareBackendProfile;
    },
  ): Promise<PersistedBootstrapCheckpoint> {
    const prev = await this.readCheckpoint(targetRootDir);
    const nextSimulated = patch.simulated ?? prev?.simulated ?? false;
    const sameModeAndArch =
      prev !== null &&
      (prev.simulated ?? false) === nextSimulated &&
      prev.hardwareProfile === patch.hardwareProfile;
    const next: PersistedBootstrapCheckpoint = {
      schemaVersion: 1,
      targetRootDir,
      hardwareProfile: patch.hardwareProfile,
      simulated: nextSimulated,
      venvCreated: patch.venvCreated ?? (sameModeAndArch ? prev.venvCreated : false),
      comfyExtracted: patch.comfyExtracted ?? (sameModeAndArch ? prev.comfyExtracted : false),
      torchDepsInstalled: patch.torchDepsInstalled ?? (sameModeAndArch ? prev.torchDepsInstalled : false),
      updatedAt: new Date(this.now()).toISOString(),
    };
    await mkdir(targetRootDir, { recursive: true });
    await writeFile(
      path.join(targetRootDir, '.bootstrap-checkpoint.json'),
      JSON.stringify(next, null, 2),
      'utf8',
    );
    return next;
  }

  private async executePipeline(
    ticket: Omit<BootstrapApprovalTicket, 'confirmationToken'>,
    signal: AbortSignal,
  ): Promise<BootstrapJobSnapshot> {
    const sim = await this.resolveActiveSimulator();
    const simOrigin = sim?.baseUrl || undefined;
    const policy = this.buildOutboundPolicy(simOrigin);
    const proxyUrl = simOrigin ? '' : this.opts.getProxyUrl().trim();

    try {
      // Stage 1: Preflight
      this.updateStage('preflight', 'running', 5, { detailZh: '核验目录写入权限与磁盘余量' });
      await mkdir(ticket.primaryAssetRoot, { recursive: true });
      for (const sub of ['checkpoints', 'unet', 'diffusion_models', 'clip', 'text_encoders', 'vae', 'loras', 'controlnet', 'upscale_models']) {
        await mkdir(path.join(ticket.primaryAssetRoot, 'models', sub), { recursive: true });
      }
      await mkdir(path.join(ticket.primaryAssetRoot, 'output'), { recursive: true });
      await mkdir(path.join(ticket.primaryAssetRoot, 'input'), { recursive: true });
      this.updateStage('preflight', 'completed', 10, { detailZh: '目录初始化就绪' });

      const venvPythonPath =
        process.platform === 'win32'
          ? path.join(ticket.targetRootDir, '.venv', 'Scripts', 'python.exe')
          : path.join(ticket.targetRootDir, '.venv', 'bin', 'python');

      let stagedReleaseArchiveSha256: string | null = null;
      let stagedReleaseVerificationKind:
        | 'pinned_official_release'
        | 'independent_release_manifest' = 'pinned_official_release';

      if (ticket.mode === 'full_engine_and_models') {
        let cp = await this.readCheckpoint(ticket.targetRootDir);
        const mainPyTarget = path.join(ticket.comfyCodeDir, 'main.py');

        if (!sim) {
          const readStubFile = this.opts.autoHealReadFile ?? defaultAutoHealReadFile;
          const [venvInspect, comfyInspect] = await Promise.all([
            inspectSimulatorVenvDirOwnership(
              ticket.targetRootDir,
              venvPythonPath,
              process.platform,
              readStubFile,
            ),
            inspectSimulatorComfyDirOwnership(
              ticket.targetRootDir,
              ticket.comfyCodeDir,
              process.platform,
              readStubFile,
            ),
          ]);
          const hasAnySimArtifact =
            cp?.simulated === true ||
            venvInspect.status === 'pure_sim_stub' ||
            comfyInspect.status === 'pure_sim_stub';

          // W3-08: Never infer simulator stub from IO errors or stale simulated checkpoints!
          if (
            venvInspect.status === 'read_error' ||
            venvInspect.status === 'reparse_point' ||
            comfyInspect.status === 'read_error' ||
            comfyInspect.status === 'reparse_point'
          ) {
            const reasons = [
              venvInspect.status === 'read_error' || venvInspect.status === 'reparse_point'
                ? venvInspect.detailZh
                : null,
              comfyInspect.status === 'read_error' || comfyInspect.status === 'reparse_point'
                ? comfyInspect.detailZh
                : null,
            ].filter(Boolean);
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              409,
              `目标部署目录存在不可读或重解析点目录，已拒绝自动清理并完整保留现有文件：${reasons.join('；')}。请修复权限或改选新目录。`,
            );
          }

          if (hasAnySimArtifact) {
            const unsafeRealDirs = [
              venvInspect.status === 'real_or_mixed' ? venvInspect.detailZh : null,
              comfyInspect.status === 'real_or_mixed' ? comfyInspect.detailZh : null,
            ].filter(Boolean);
            if (unsafeRealDirs.length > 0) {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                409,
                `检测到历史沙盒标记，但目标目录已存在真实或混合环境文件，已中止自动清理并完整保留目录：${unsafeRealDirs.join('；')}。请改选全新部署目录，或手动确认后再处理。`,
              );
            }

            this.pushLog('已正向核验目录仅含旧版沙盒演练占位文件，正在自动清理并重建真实本地环境…');
            if (venvInspect.status === 'pure_sim_stub') {
              await rm(path.join(ticket.targetRootDir, '.venv'), { recursive: true, force: true });
            }
            if (comfyInspect.status === 'pure_sim_stub') {
              await rm(ticket.comfyCodeDir, { recursive: true, force: true });
            }
            await rm(path.join(ticket.targetRootDir, '.bootstrap-checkpoint.json'), {
              force: true,
            });
            cp = null;
          }
        }

        // Stage 2: Create isolated `.venv` using independently verified DSH/CPython base interpreter
        const trustCtx = this.resolveExecutionTrustContext();
        let venvReusable = false;
        if (Boolean(cp?.venvCreated)) {
          if (sim) {
            venvReusable = cp?.simulated !== false && existsSync(venvPythonPath);
          } else if (existsSync(venvPythonPath)) {
            await verifyTrustedBootstrapVenvInterpreter({
              venvPythonPath,
              targetRootDir: ticket.targetRootDir,
              trustContext: trustCtx,
            });
            venvReusable = true;
          }
        } else if (!sim && existsSync(venvPythonPath)) {
          // Existing non-checkpointed .venv in real mode: refuse executing unverified binary!
          await verifyTrustedBootstrapVenvInterpreter({
            venvPythonPath,
            targetRootDir: ticket.targetRootDir,
            trustContext: trustCtx,
          });
        }
        if (venvReusable) {
          this.updateStage('create_venv', 'skipped', 22, {
            detailZh: '检测到已完成断点：复用已有受管隔离 .venv',
          });
          this.pushLog('✓ 跳过 .venv 创建（已通过独立信任校验的断点检查点）');
        } else {
          this.updateStage('create_venv', 'running', 15, {
            detailZh: '基于 DSH Python 3.12 创建隔离虚拟环境',
          });
          if (sim) {
            await new Promise((r) => setTimeout(r, sim.stepTickMs));
            await mkdir(path.dirname(venvPythonPath), { recursive: true });
            await writeFile(venvPythonPath, SIMULATOR_VENV_STUB_CONTENT, 'utf8');
            const siteTorchDir =
              process.platform === 'win32'
                ? path.join(ticket.targetRootDir, '.venv', 'Lib', 'site-packages', 'torch')
                : path.join(ticket.targetRootDir, '.venv', 'lib', 'python3.12', 'site-packages', 'torch');
            await mkdir(siteTorchDir, { recursive: true });
            const verContent =
              ticket.effectiveHardwareProfile === 'cuda_nvidia'
                ? "__version__ = '2.11.0+cu128'\ncuda = '12.8'\nhip = None\n"
                : "__version__ = '2.9.1+rocm7.2.1'\ncuda = None\nhip = '7.2.1'\n";
            await writeFile(path.join(siteTorchDir, 'version.py'), verContent, 'utf8');
            this.pushLog('✓ [仿真器] 已初始化隔离 .venv 与 PyTorch 运行时标记');
          } else {
            const basePythonCandidate = this.resolveBootstrapBasePythonCandidate();
            if (!basePythonCandidate) {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                400,
                '未找到受信任的基础 Python 解释器（DSH 内置 Python 3.12 或系统签名 CPython），拒绝创建虚拟环境。',
              );
            }
            const verifiedBase = await verifyTrustedBasePythonForBootstrap({
              pythonExecPath: basePythonCandidate,
              trustContext: trustCtx,
            });
            this.pushLog(`正在调用已验签/受管基础解释器创建隔离虚拟环境：${verifiedBase.pythonExecPath}`);
            await this.subprocessRunner({
              command: verifiedBase.pythonExecPath,
              args: ['-m', 'venv', path.join(ticket.targetRootDir, '.venv')],
              cwd: ticket.targetRootDir,
              signal,
              onLine: (l) => this.pushLog(l),
            });
            const verifiedCreatedVenv = await verifyTrustedBootstrapVenvInterpreter({
              venvPythonPath,
              targetRootDir: ticket.targetRootDir,
              trustContext: trustCtx,
            });
            // W3R-01: At `.venv` creation stage, issue ONLY an `interpreter` credential!
            // NEVER create `comfyCodeDir` or collect/trust any `main.py` bytes before verified release install!
            if (trustCtx.hostStateDir) {
              const venvInterpreterRecord = await buildVerifiedInterpreterTrustRecord({
                sourceKind: 'bootstrap_managed',
                installRootDir: ticket.targetRootDir,
                comfyCodeDir: ticket.comfyCodeDir,
                pythonExecPath: verifiedCreatedVenv.pythonExecPath,
                basePythonExecPath: verifiedBase.pythonRealPath,
              });
              await upsertVerifiedInterpreterTrustRecord(trustCtx.hostStateDir, venvInterpreterRecord);
            }
            await this.subprocessRunner({
              command: verifiedCreatedVenv.pythonExecPath,
              args: ['-m', 'pip', 'install', '--upgrade', 'pip', '-i', ticket.mirrorStatus.pypiIndexUrl, ...PIP_FLAGS],
              env: pipEnvironment(ticket.mirrorStatus.pypiIndexUrl, { proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader }),
              cwd: ticket.targetRootDir,
              signal,
              onLine: (l) => this.pushLog(l),
            });
          }
          cp = await this.saveCheckpoint(ticket.targetRootDir, {
            hardwareProfile: ticket.effectiveHardwareProfile,
            simulated: Boolean(sim),
            venvCreated: true,
            torchDepsInstalled: false,
          });
          this.updateStage('create_venv', 'completed', 22, {
            resumableCheckpointExists: true,
            detailZh: '隔离 .venv 创建完成',
          });
        }

        // Stage 3: Fetch & Independently Verify Official ComfyUI Release ZIP (Zip-Slip Guarded + Split Entrypoint Credential)
        let stagedDependencyManifest: ReleaseDependencyManifest | null = null;
        let comfyReusable = false;
        if (Boolean(cp?.comfyExtracted) && existsSync(mainPyTarget)) {
          if (sim) {
            comfyReusable = cp?.simulated !== false;
          } else {
            const verifiedComfy = await verifyTrustedComfyLayout(
              ticket.comfyCodeDir,
              process.platform,
              trustCtx,
              { allowStagedExtract: true },
            );
            if (verifiedComfy.entrypointTrustAnchor !== 'host_trust_record') {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                403,
                '检测到 ComfyUI 断点文件，但宿主受管入口凭据中缺少对应独立核验摘要，拒绝复用未验证代码树。',
              );
            }
            const persistedNow = [
              ...(trustCtx.trustRecords ?? []),
              ...(trustCtx.hostStateDir
                ? await loadManagedInstallTrustRecords(trustCtx.hostStateDir, process.platform)
                : []),
            ];
            const normCodeDir =
              process.platform === 'win32'
                ? path.normalize(verifiedComfy.comfyCodeDir).toLowerCase()
                : path.normalize(verifiedComfy.comfyCodeDir);
            const matchedEntryRec = persistedNow.find(
              (r): r is VerifiedEntrypointTrustRecord =>
                r.schemaVersion === 2 &&
                r.credentialKind === 'entrypoint' &&
                r.sourceKind === 'bootstrap_managed' &&
                (process.platform === 'win32'
                  ? path.normalize(r.comfyCodeDir).toLowerCase() === normCodeDir
                  : path.normalize(r.comfyCodeDir) === normCodeDir),
            );
            const allowedDigests = new Set<string>([OFFICIAL_COMFY_RELEASE_SHA256.toLowerCase()]);
            for (const d of trustCtx.trustedReleaseDigests ?? []) {
              const norm = d.trim().toLowerCase();
              if (/^[a-f0-9]{64}$/.test(norm)) allowedDigests.add(norm);
            }
            const originalArchiveSha = matchedEntryRec?.releaseArchiveSha256?.trim().toLowerCase();
            if (!originalArchiveSha || !/^[a-f0-9]{64}$/.test(originalArchiveSha) || !allowedDigests.has(originalArchiveSha)) {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                403,
                '受管断点入口凭据缺少在宿主受信白名单内的发行归档摘要，拒绝复用或续跑。',
              );
            }
            stagedReleaseArchiveSha256 = originalArchiveSha;
            stagedReleaseVerificationKind =
              matchedEntryRec?.releaseVerificationKind === 'pinned_official_release' ||
              matchedEntryRec?.releaseVerificationKind === 'independent_release_manifest'
                ? matchedEntryRec.releaseVerificationKind
                : originalArchiveSha === OFFICIAL_COMFY_RELEASE_SHA256.toLowerCase()
                  ? 'pinned_official_release'
                  : 'independent_release_manifest';

            if (
              matchedEntryRec?.dependencyFileDigests &&
              matchedEntryRec.dependencyManifestSha256
            ) {
              stagedDependencyManifest = {
                dependencyFileDigests: matchedEntryRec.dependencyFileDigests,
                dependencyManifestSha256: matchedEntryRec.dependencyManifestSha256,
              };
            } else {
              // W3R6-04: Legacy baseline (`ae0c30f`) `staged_extract` credential already pins the full
              // executable source manifest & trusted `releaseArchiveSha256` without `dependencyFileDigests`.
              // Backfill the dependency manifest strictly from the verified release archive matching
              // the ORIGINAL credential's `releaseArchiveSha256` before Stage 4 disk verification!
              let backfillArchiveBuf: Buffer | null = null;
              for (const buf of trustCtx.verifiedReleaseArchives ?? []) {
                const sha = createHash('sha256').update(buf).digest('hex').toLowerCase();
                if (sha === originalArchiveSha) {
                  backfillArchiveBuf = buf;
                  break;
                }
              }
              if (!backfillArchiveBuf) {
                for (const zipPath of trustCtx.verifiedReleaseArchivePaths ?? []) {
                  try {
                    const validZip = await validateLocalFilesystemPath(zipPath, {
                      labelZh: 'ComfyUI 发行归档文件',
                      requireExists: true,
                      expectKind: 'file',
                      platform: process.platform,
                    });
                    const buf = await readFile(validZip.realPath);
                    const sha = createHash('sha256').update(buf).digest('hex').toLowerCase();
                    if (sha === originalArchiveSha) {
                      backfillArchiveBuf = buf;
                      break;
                    }
                  } catch {
                    // Try next candidate path
                  }
                }
              }
              if (ticket.localReleaseZipPath) {
                backfillArchiveBuf = await this.readLocalRelease(ticket.localReleaseZipPath, signal);
                if (originalArchiveSha !== OFFICIAL_COMFY_RELEASE_SHA256) {
                  throw new BootstrapError('E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH', 422, '原断点发行归档与离线包不一致。');
                }
              }
              if (!backfillArchiveBuf && typeof trustCtx.resolveVerifiedReleaseArchive === 'function') {
                try {
                  const resolvedBuf = await trustCtx.resolveVerifiedReleaseArchive(originalArchiveSha);
                  if (resolvedBuf) {
                    const sha = createHash('sha256').update(resolvedBuf).digest('hex').toLowerCase();
                    if (sha === originalArchiveSha) {
                      backfillArchiveBuf = resolvedBuf;
                    }
                  }
                } catch {
                  backfillArchiveBuf = null;
                }
              }
              if (!backfillArchiveBuf) {
                const backfillUrls = this.archiveUrls(ticket.mirrorStatus.domesticPreferred);
                try {
                  backfillArchiveBuf = await this.downloadSmallBufferWithFallback(
                    backfillUrls,
                    policy,
                    proxyUrl,
                    signal,
                    originalArchiveSha,
                  );
                } catch {
                  backfillArchiveBuf = null;
                }
              }
              if (!backfillArchiveBuf) {
                throw new BootstrapError(
                  'E_BOOTSTRAP_INVALID_TARGET',
                  403,
                  `检测到旧版解压断点缺少依赖清单摘要，且未能取得与原凭据发行摘要（${originalArchiveSha.slice(0, 12)}…）匹配的受信发行归档，已拒绝执行 pip 安装器。`,
                );
              }
              const archiveExecManifest = computeExecutableSourceManifestFromZipBuffer(backfillArchiveBuf);
              if (
                !matchedEntryRec?.executableManifestSha256 ||
                archiveExecManifest.executableManifestSha256 !== matchedEntryRec.executableManifestSha256
              ) {
                throw new BootstrapError(
                  'E_BOOTSTRAP_INVALID_TARGET',
                  403,
                  '补齐依赖清单时发行归档可执行源码清单与原断点凭据不一致，已拒绝续跑。',
                );
              }
              stagedDependencyManifest = computeReleaseDependencyManifestFromZipBuffer(backfillArchiveBuf);
              await readVerifiedDependencyFiles({
                comfyCodeDir: ticket.comfyCodeDir,
                expectedDependencyFileDigests: stagedDependencyManifest.dependencyFileDigests,
                expectedDependencyManifestSha256: stagedDependencyManifest.dependencyManifestSha256,
              });
              if (trustCtx.hostStateDir && matchedEntryRec) {
                const upgradedStagedRecord: VerifiedEntrypointTrustRecord = {
                  ...matchedEntryRec,
                  dependencyFileDigests: stagedDependencyManifest.dependencyFileDigests,
                  dependencyManifestSha256: stagedDependencyManifest.dependencyManifestSha256,
                };
                await upsertVerifiedEntrypointTrustRecord(trustCtx.hostStateDir, upgradedStagedRecord);
              }
              this.pushLog('✓ 已按原断点凭据的受信发行归档摘要补齐 pip 依赖清单绑定');
            }
            comfyReusable = true;
          }
        }
        if (comfyReusable) {
          this.updateStage('fetch_comfy', 'skipped', 36, {
            detailZh: '检测到已完成断点：复用已校验摘要的 ComfyUI 源码',
          });
          this.pushLog('✓ 跳过源码下载（ComfyUI 入口摘要已通过宿主受管记录复核）');
        } else {
          this.updateStage('fetch_comfy', 'running', 28, {
            detailZh: '正在下载并核验官方稳定版 ComfyUI 源码归档摘要',
          });
          const releaseUrls = simOrigin
            ? [`${simOrigin}/releases/comfyui-stable.zip`]
            : this.archiveUrls(ticket.mirrorStatus.domesticPreferred);
          const expectedReleaseSha = simOrigin
            ? null
            : (this.opts.expectedComfyReleaseSha256?.trim() || OFFICIAL_COMFY_RELEASE_SHA256).toLowerCase();
          if (expectedReleaseSha && !/^[a-f0-9]{64}$/.test(expectedReleaseSha)) {
            throw new BootstrapError(
              'E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH',
              422,
              '独立 ComfyUI 发行摘要配置无效，拒绝继续下载或安装。',
            );
          }
          const zipBytes = ticket.localReleaseZipPath
            ? await this.readLocalRelease(ticket.localReleaseZipPath, signal)
            : await this.downloadSmallBufferWithFallback(
                releaseUrls,
                policy,
                proxyUrl,
                signal,
                expectedReleaseSha ?? undefined,
              );
          const releaseArchiveSha256 = createHash('sha256').update(zipBytes).digest('hex');

          // Refuse extracting into a pre-existing non-empty untrusted ComfyUI directory in real mode!
          if (!sim && existsSync(ticket.comfyCodeDir)) {
            const existingEntries = await readdir(ticket.comfyCodeDir).catch(() => ['__unreadable__']);
            if (existingEntries.length > 0) {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                409,
                `目标目录已存在非空且未经独立核验的 ComfyUI 代码目录（${ticket.comfyCodeDir}），拒绝覆盖或复用既有源码，请清空或改选全新目录。`,
              );
            }
            await rm(ticket.comfyCodeDir, { recursive: true, force: true });
          }

          let extractedCount = 0;
          let expectedArchiveManifest:
            | ReturnType<typeof computeExecutableSourceManifestFromZipBuffer>
            | null = null;
          if (!sim) {
            expectedArchiveManifest = computeExecutableSourceManifestFromZipBuffer(zipBytes);
            stagedDependencyManifest = computeReleaseDependencyManifestFromZipBuffer(zipBytes);
            const stageCodeDir = path.join(
              ticket.targetRootDir,
              `.comfy-stage-${process.pid}-${randomBytes(4).toString('hex')}`,
            );
            try {
              const extracted = await extractZipBufferSafe(zipBytes, stageCodeDir, {
                stripSingleTopFolder: true,
                trustedRootDir: ticket.targetRootDir,
              });
              extractedCount = extracted.extractedFilesCount;
              // Cross-check extracted executable Python files against the verified release archive manifest before publish!
              const stagedDiskManifest = await collectComfyExecutableSourceManifest(
                stageCodeDir,
                process.platform,
              );
              assertExecutableManifestExactMatch(
                stagedDiskManifest,
                expectedArchiveManifest.executableFileDigests,
                expectedArchiveManifest.executableManifestSha256,
                process.platform,
                'ComfyUI 发行解压暂存目录',
              );
              await rename(stageCodeDir, ticket.comfyCodeDir);
            } catch (extractErr) {
              await rm(stageCodeDir, { recursive: true, force: true }).catch(() => {});
              throw extractErr;
            }
          } else {
            const extracted = await extractZipBufferSafe(zipBytes, ticket.comfyCodeDir, {
              stripSingleTopFolder: true,
              trustedRootDir: ticket.targetRootDir,
            });
            extractedCount = extracted.extractedFilesCount;
          }

          stagedReleaseArchiveSha256 = releaseArchiveSha256;
          stagedReleaseVerificationKind =
            expectedReleaseSha === OFFICIAL_COMFY_RELEASE_SHA256.toLowerCase()
              ? 'pinned_official_release'
              : 'independent_release_manifest';

          // W3R-01: Record ONLY `installState: 'staged_extract'` right after verified release extraction
          // with the full executable source manifest (supports secure resume if Stage 4/5 interrupts,
          // while NOT granting runnable cold-start/custom-node trust until Stage 6 promotion finishes!).
          if (!sim && trustCtx.hostStateDir) {
            const stagedEntryRecord = await buildVerifiedEntrypointTrustRecord({
              sourceKind: 'bootstrap_managed',
              installRootDir: ticket.targetRootDir,
              comfyCodeDir: ticket.comfyCodeDir,
              releaseVersion: OFFICIAL_COMFY_RELEASE_VERSION,
              releaseArchiveSha256,
              releaseVerificationKind: stagedReleaseVerificationKind,
              ...(stagedDependencyManifest ? { dependencyManifest: stagedDependencyManifest } : {}),
              installState: 'staged_extract',
            });
            if (
              expectedArchiveManifest &&
              stagedEntryRecord.executableManifestSha256 !==
                expectedArchiveManifest.executableManifestSha256
            ) {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                403,
                '解压后的 ComfyUI 可执行源码清单与已核验发行归档不一致，已拒绝签发暂存入口凭据。',
              );
            }
            await upsertVerifiedEntrypointTrustRecord(trustCtx.hostStateDir, stagedEntryRecord);
          }
          this.pushLog(`✓ 已独立核验发行摘要并安全解压 ComfyUI 源码（${extractedCount} 个文件，零路径穿越）`);
          cp = await this.saveCheckpoint(ticket.targetRootDir, {
            hardwareProfile: ticket.effectiveHardwareProfile,
            simulated: Boolean(sim),
            comfyExtracted: true,
          });
          this.updateStage('fetch_comfy', 'completed', 38, {
            resumableCheckpointExists: true,
            detailZh: `已校验并解压 ${extractedCount} 个源码文件`,
          });
        }

        // Stage 4: Install GPU-matched PyTorch (CUDA cu128 vs AMD Windows ROCm cp312) + requirements.txt
        const torchReusable =
          Boolean(cp?.torchDepsInstalled) &&
          cp?.hardwareProfile === ticket.effectiveHardwareProfile &&
          (sim ? cp?.simulated !== false : !(await isSimulatorTorchStub(ticket.targetRootDir)));
        if (torchReusable) {
          this.updateStage('install_torch_deps', 'skipped', 58, {
            detailZh: '检测到已完成断点：复用已安装的 GPU PyTorch 与依赖',
          });
          this.pushLog('✓ 跳过依赖安装（GPU PyTorch 与 requirements 已完成）');
        } else {
          this.updateStage('install_torch_deps', 'running', 45, {
            detailZh:
              ticket.effectiveHardwareProfile === 'cuda_nvidia'
                ? '正在安装 PyTorch CUDA 12.8 (兼容 RTX 30/40/50 系) 与依赖'
                : '正在安装 AMD 官方 Windows ROCm cp312 轮子与依赖',
          });
          if (sim) {
            await new Promise((r) => setTimeout(r, sim.stepTickMs));
            this.pushLog(
              ticket.effectiveHardwareProfile === 'cuda_nvidia'
                ? '✓ [仿真器] 已安装 torch+cu128 与 ComfyUI 核心依赖'
                : '✓ [仿真器] 已安装 AMD Windows ROCm 7.2.1 cp312 轮子与核心依赖',
            );
          } else {
            // W3R5-02: Bind pip's actual dependency inputs (`requirements.txt` + local `-r`/`-c` includes)
            // to the verified release archive manifest BEFORE invoking ANY pip installer command, and stage
            // a private Host-controlled copy so mutable disk edits cannot alter what pip installs!
            if (!stagedDependencyManifest) {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                403,
                '受管部署入口凭据缺少绑定到受信发行归档的依赖清单摘要（requirements.txt），已拒绝执行 pip 安装器。',
              );
            }
            const reqStageDir = await mkdtemp(path.join(canonicalTmpdir(), 'dsh-comfy-reqs-'));
            try {
              const { controlledRequirementsPath } = await verifyAndStageTrustedReleaseDependencyFiles({
                comfyCodeDir: ticket.comfyCodeDir,
                expectedDependencyFileDigests: stagedDependencyManifest.dependencyFileDigests,
                expectedDependencyManifestSha256: stagedDependencyManifest.dependencyManifestSha256,
                stagingDir: reqStageDir,
                platform: process.platform,
              });
              const verifiedPipPy = await verifyTrustedBootstrapVenvInterpreter({
                venvPythonPath,
                targetRootDir: ticket.targetRootDir,
                trustContext: trustCtx,
              });
              const install = (python: string, index: string, args: string[]) => this.subprocessRunner({
                command: python,
                args: ['-m', 'pip', 'install', ...args, ...PIP_FLAGS],
                env: pipEnvironment(index, { proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader }),
                cwd: ticket.comfyCodeDir,
                signal,
                onLine: (line) => this.pushLog(line),
              });
              if (ticket.effectiveHardwareProfile === 'cuda_nvidia') {
                const domestic = ['https://mirror.nju.edu.cn/pytorch/whl/cu128', 'https://mirror.sjtu.edu.cn/pytorch-wheels/cu128'];
                const official = 'https://download.pytorch.org/whl/cu128';
                const indexes = ticket.mirrorStatus.domesticPreferred ? [...domestic, official] : [official, ...domestic];
                for (const index of indexes) {
                  this.throwIfAborted(signal);
                  try {
                    await install(verifiedPipPy.pythonExecPath, index, ['torch', 'torchvision', 'torchaudio', '--index-url', index]);
                    break;
                  } catch (err) {
                    // Retry an exited pip process only. Interruptions and launch errors must preserve staged trust.
                    const code = (err as { exitCode?: number } | null)?.exitCode;
                    if (!code || !Number.isInteger(code) || signal.aborted || index === indexes.at(-1)) throw err;
                    this.pushLog('PyTorch 安装失败，正在从 ' + index + ' 切换至下一下载源。');
                  }
                }
              } else {
                await install(verifiedPipPy.pythonExecPath, '', ['--no-cache-dir', ...AMD_WINDOWS_ROCM_CP312_WHEELS]);
              }
              const verifiedReqPy = await verifyTrustedBootstrapVenvInterpreter({
                venvPythonPath,
                targetRootDir: ticket.targetRootDir,
                trustContext: trustCtx,
              });
              const index = ticket.mirrorStatus.pypiIndexUrl;
              await install(verifiedReqPy.pythonExecPath, index, ['-r', controlledRequirementsPath, '-i', index]);
            } finally {
              await rm(reqStageDir, { recursive: true, force: true }).catch(() => {});
            }
          }
          await this.saveCheckpoint(ticket.targetRootDir, {
            hardwareProfile: ticket.effectiveHardwareProfile,
            simulated: Boolean(sim),
            torchDepsInstalled: true,
          });
          this.updateStage('install_torch_deps', 'completed', 58, {
            resumableCheckpointExists: true,
            detailZh: 'GPU PyTorch 与核心依赖安装完成',
          });
        }
      }

      // Stage 5: Resumable `.safetensors` Base Model Downloads (HTTP Range 206 + Header & SHA-256 Verify)
      if (!sim && ticket.selectedPacks.length > 0) {
        const purgedStubs = await this.purgeSimulatorStubWeightsForPacks(
          ticket.primaryAssetRoot,
          ticket.selectedPacks,
        );
        if (purgedStubs > 0) {
          this.pushLog(`检测到 ${purgedStubs} 个沙盒演练虚拟模型占位文件，已清理并准备拉取真实权重…`);
        }
      }
      const rawInstalledNow = await this.opts.getInstalledModelFiles(ticket.primaryAssetRoot);
      const installedNow = await this.filterOutSimulatorStubInstalledFiles(
        ticket.primaryAssetRoot,
        rawInstalledNow,
        Boolean(sim),
      );
      const dedupPlan = computeDeduplicatedSelectionPlan({
        selectedPackIds: ticket.selectedPacks,
        installedFiles: installedNow,
      });

      if (dedupPlan.orderedUniqueFiles.length === 0) {
        this.updateStage('download_models', 'skipped', 92, {
          detailZh:
            ticket.selectedPacks.length === 0
              ? '未勾选额外底座模型（仅部署引擎）'
              : '所选底座与共享组件均已在本地就绪，无需重复下载',
        });
      } else {
        this.updateStage('download_models', 'running', 60, {
          totalDownloadBytes: dedupPlan.modelsDownloadBytes,
          downloadedBytes: 0,
          detailZh: `准备下载 ${dedupPlan.orderedUniqueFiles.length} 个去重后的 .safetensors 权重文件`,
        });

        let completedFilesBytes = 0;
        for (const file of dedupPlan.orderedUniqueFiles) {
          if (signal.aborted) {
            throw new Error('部署任务已被用户取消');
          }
          const destPath = path.join(ticket.primaryAssetRoot, 'models', file.subfolder, file.filename);
          await mkdir(path.dirname(destPath), { recursive: true });

          const candidateUrls = simOrigin
            ? [`${simOrigin}/models/${file.subfolder}/${file.filename}`]
            : [...new Set((ticket.mirrorStatus.domesticPreferred
                ? [file.modelscopeUrl, file.domesticUrl, file.fallbackUrl]
                : [file.fallbackUrl, file.modelscopeUrl, file.domesticUrl]).filter((url): url is string => Boolean(url)))];

          this.pushLog(`开始下载权重：${file.subfolder}/${file.filename}（支持 HTTP Range 断点续传）`);
          const actualBytes = await this.downloadSafetensorsWithResume({
            file,
            destPath,
            candidateUrls,
            policy,
            proxyUrl,
            signal,
            skipCatalogSha256: Boolean(simOrigin),
            onBytesProgress: (currentFileBytes, speedBps) => {
              const aggregate = completedFilesBytes + currentFileBytes;
              const ratio =
                dedupPlan.modelsDownloadBytes > 0
                  ? Math.min(1, aggregate / dedupPlan.modelsDownloadBytes)
                  : 1;
              this.updateStage('download_models', 'running', 60 + ratio * 32, {
                downloadedBytes: aggregate,
                totalDownloadBytes: dedupPlan.modelsDownloadBytes,
                speedBytesPerSec: speedBps,
                activeFileLabel: file.filename,
                detailZh: `正在下载 ${file.filename}`,
              });
            },
          });

          completedFilesBytes += simOrigin ? file.sizeBytes : actualBytes;
          this.pushLog(`✓ 权重校验落盘完成：${file.filename}（.safetensors 头部与张量区间核验通过）`);
        }

        this.updateStage('download_models', 'completed', 92, {
          downloadedBytes: dedupPlan.modelsDownloadBytes,
          totalDownloadBytes: dedupPlan.modelsDownloadBytes,
          speedBytesPerSec: 0,
          activeFileLabel: null,
          detailZh: `已完成 ${dedupPlan.orderedUniqueFiles.length} 个权重文件校验落盘`,
        });
      }

      // Stage 6: Smoke Verify & Persist/Activate Environment
      this.updateStage('smoke_verify', 'running', 96, {
        detailZh: '写入部署清单并同步工作台可用模型',
      });

      if (ticket.mode === 'full_engine_and_models') {
        await writeFile(
          path.join(ticket.targetRootDir, '.dsh-bootstrap-manifest.json'),
          JSON.stringify(
            {
              schemaVersion: 1,
              deployedAt: new Date(this.now()).toISOString(),
              hardwareProfile: ticket.effectiveHardwareProfile,
              comfyCodeDir: ticket.comfyCodeDir,
              primaryAssetRoot: ticket.primaryAssetRoot,
              pythonExecPath: venvPythonPath,
              installedPacks: ticket.selectedPacks,
            },
            null,
            2,
          ),
          'utf8',
        );

        if (!sim) {
          const finalTrustCtx = this.resolveExecutionTrustContext();
          // W3R-01: Verify staged ComfyUI full executable source manifest BEFORE running ANY Python smoke command in `comfyCodeDir`!
          if (finalTrustCtx.hostStateDir) {
            const preSmokeVerified = await verifyTrustedComfyLayout(
              ticket.comfyCodeDir,
              process.platform,
              finalTrustCtx,
              { allowStagedExtract: true },
            );
            if (preSmokeVerified.entrypointTrustAnchor !== 'host_trust_record') {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                403,
                '自检前复核 ComfyUI 源码清单失败，拒绝执行验证命令。',
              );
            }
          }
          const verifiedSmokePy = await verifyTrustedBootstrapVenvInterpreter({
            venvPythonPath,
            targetRootDir: ticket.targetRootDir,
            trustContext: finalTrustCtx,
          });
          await this.subprocessRunner({
            command: verifiedSmokePy.pythonExecPath,
            args: [
              '-c',
              'import torch; print("PyTorch:", torch.__version__, "GPU_Available:", torch.cuda.is_available())',
            ],
            cwd: ticket.comfyCodeDir,
            signal,
            onLine: (l) => this.pushLog(l),
          });
          // W3R-01: Re-verify staged ComfyUI FULL executable source manifest right before final completion,
          // and confirm the promoted `completed` manifest matches the `staged_extract` manifest identically!
          if (finalTrustCtx.hostStateDir) {
            const stagedVerified = await verifyTrustedComfyLayout(
              ticket.comfyCodeDir,
              process.platform,
              finalTrustCtx,
              { allowStagedExtract: true },
            );
            if (stagedVerified.entrypointTrustAnchor !== 'host_trust_record') {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                403,
                '完成阶段复核 ComfyUI 源码摘要失败，拒绝签发正式入口凭据。',
              );
            }
            const persistedRecords = await loadManagedInstallTrustRecords(
              finalTrustCtx.hostStateDir,
              process.platform,
            );
            const normCodeDir =
              process.platform === 'win32'
                ? path.normalize(stagedVerified.comfyCodeDir).toLowerCase()
                : path.normalize(stagedVerified.comfyCodeDir);
            const matchedStagedRec = persistedRecords.find(
              (r): r is VerifiedEntrypointTrustRecord =>
                r.schemaVersion === 2 &&
                r.credentialKind === 'entrypoint' &&
                r.sourceKind === 'bootstrap_managed' &&
                Boolean(r.executableFileDigests) &&
                Boolean(r.executableManifestSha256) &&
                (process.platform === 'win32'
                  ? path.normalize(r.comfyCodeDir).toLowerCase() === normCodeDir
                  : path.normalize(r.comfyCodeDir) === normCodeDir),
            );
            if (!matchedStagedRec?.executableFileDigests || !matchedStagedRec.executableManifestSha256) {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                403,
                '完成阶段未找到带完整可执行源码清单的暂存入口凭据，拒绝晋升为 completed。',
              );
            }
            const completedReleaseSha =
              stagedReleaseArchiveSha256 ??
              matchedStagedRec.releaseArchiveSha256 ??
              (
                this.opts.expectedComfyReleaseSha256?.trim() || OFFICIAL_COMFY_RELEASE_SHA256
              ).toLowerCase();
            const completedVerificationKind =
              stagedReleaseArchiveSha256 !== null
                ? stagedReleaseVerificationKind
                : matchedStagedRec.releaseVerificationKind;
            const completedDependencyManifest: ReleaseDependencyManifest | undefined =
              matchedStagedRec.dependencyFileDigests && matchedStagedRec.dependencyManifestSha256
                ? {
                    dependencyFileDigests: matchedStagedRec.dependencyFileDigests,
                    dependencyManifestSha256: matchedStagedRec.dependencyManifestSha256,
                  }
                : undefined;
            const completedEntryRecord = await buildVerifiedEntrypointTrustRecord({
              sourceKind: 'bootstrap_managed',
              installRootDir: ticket.targetRootDir,
              comfyCodeDir: ticket.comfyCodeDir,
              releaseVersion: OFFICIAL_COMFY_RELEASE_VERSION,
              releaseArchiveSha256: completedReleaseSha,
              releaseVerificationKind: completedVerificationKind,
              ...(completedDependencyManifest ? { dependencyManifest: completedDependencyManifest } : {}),
              installState: 'completed',
              installCompletedAt: new Date(this.now()).toISOString(),
            });
            if (
              completedEntryRecord.executableManifestSha256 !==
                matchedStagedRec.executableManifestSha256 ||
              (matchedStagedRec.releaseArchiveSha256 &&
                completedEntryRecord.releaseArchiveSha256 !== matchedStagedRec.releaseArchiveSha256)
            ) {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                403,
                '完成阶段复核的 ComfyUI 可执行源码清单与暂存阶段不一致（疑似并发篡改），拒绝晋升。',
              );
            }
            await upsertVerifiedEntrypointTrustRecord(finalTrustCtx.hostStateDir, completedEntryRecord);
          }
        }

        if (this.opts.onActivateProvisionedEnv) {
          await this.opts.onActivateProvisionedEnv({
            comfyCodeDir: ticket.comfyCodeDir,
            primaryAssetRoot: ticket.primaryAssetRoot,
            pythonExecPath: venvPythonPath,
            hardwareProfile: ticket.effectiveHardwareProfile,
            selectedPacks: ticket.selectedPacks,
            simulated: Boolean(sim),
          });
        }
      } else if (this.opts.onActivateProvisionedEnv && ticket.selectedPacks.length > 0) {
        // Refresh workspace defaults when installing new packs in `models_only` mode
        await this.opts.onActivateProvisionedEnv({
          comfyCodeDir: ticket.comfyCodeDir,
          primaryAssetRoot: ticket.primaryAssetRoot,
          pythonExecPath: '',
          hardwareProfile: ticket.effectiveHardwareProfile,
          selectedPacks: ticket.selectedPacks,
          simulated: Boolean(sim),
        });
      }

      this.updateStage('smoke_verify', 'completed', 100, {
        detailZh: '自检通过 · 已就绪（0MB 待命）',
      });
      this.pushLog('全部阶段完成！已就绪并保持空闲 0MB 显存待命。');

      const doneSnapshot: BootstrapJobSnapshot = {
        ...this.currentJob!,
        status: 'completed',
        currentStage: 'smoke_verify',
        overallPercent: 100,
        speedBytesPerSec: 0,
        activeFileLabel: null,
        errorZh: null,
        updatedAt: new Date(this.now()).toISOString(),
      };
      this.currentJob = doneSnapshot;
      this.opts.onProgress?.(doneSnapshot);
      return doneSnapshot;
    } catch (err) {
      const isCancelled = signal.aborted;
      const errMsg = err instanceof Error ? err.message : String(err);
      if (this.currentJob) {
        const failedStage = this.currentJob.currentStage;
        const stages = this.currentJob.stages.map((s) =>
          s.stageId === failedStage && s.status === 'running'
            ? { ...s, status: isCancelled ? ('pending' as const) : ('failed' as const) }
            : s,
        );
        const cpNow = await this.readCheckpoint(ticket.targetRootDir);
        const finalSnap: BootstrapJobSnapshot = {
          ...this.currentJob,
          status: isCancelled ? 'cancelled' : 'failed',
          stages,
          speedBytesPerSec: 0,
          activeFileLabel: null,
          resumableCheckpointExists: Boolean(cpNow),
          errorZh: isCancelled ? '已暂停/取消（已完成的阶段与断点文件已安全保留，可随时继续）' : errMsg,
          logTail: [...this.currentJob.logTail, `✗ ${errMsg}`].slice(-MAX_LOG_TAIL_LINES),
          updatedAt: new Date(this.now()).toISOString(),
        };
        this.currentJob = finalSnap;
        this.opts.onProgress?.(finalSnap);
        return finalSnap;
      }
      throw err;
    }
  }

  private async downloadSmallBufferWithFallback(
    urls: readonly string[],
    policy: OutboundPolicy,
    proxyUrl: string,
    signal: AbortSignal,
    expectedSha256?: string,
  ): Promise<Buffer> {
    let lastError: unknown = null;
    const normExpected = expectedSha256?.trim().toLowerCase() || null;
    for (const url of urls) {
      try {
        const resp = await performSafeHttpRequest({
          url,
          method: 'GET',
          policy,
          timeoutMs: 120_000,
          connectTimeoutMs: this.opts.archiveConnectTimeoutMs ?? this.opts.connectTimeoutMs ?? 10_000,
          signal,
          resolveProxyUrl: (target) => this.proxyFor(target, proxyUrl),
          ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
        });
        if (resp.status < 200 || resp.status >= 300) {
          resp.bodyStream.destroy();
          resp.dispose();
          throw new Error(`HTTP ${resp.status} from ${url}`);
        }
        const payload = await readSafeStreamToBuffer(resp, 250 * MB, {
          signal, idleReadTimeoutMs: this.opts.archiveIdleTimeoutMs ?? this.opts.idleChunkTimeoutMs ?? 15_000,
        });
        if (normExpected) {
          const actualSha = createHash('sha256').update(payload).digest('hex');
          const expBuf = Buffer.from(normExpected, 'utf8');
          const actBuf = Buffer.from(actualSha, 'utf8');
          if (expBuf.length !== actBuf.length || !timingSafeEqual(expBuf, actBuf)) {
            throw new BootstrapError(
              'E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH',
              422,
              `源码归档（${url}）SHA-256 校验失败（期望 ${normExpected.slice(0, 16)}…，实测 ${actualSha.slice(0, 16)}…），已拒绝镜像篡改包。`,
            );
          }
        }
        return payload;
      } catch (err) {
        if (signal.aborted || err instanceof BootstrapError) throw err;
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('下载源码压缩包失败');
  }

  private async downloadSafetensorsWithResume(params: {
    readonly file: CuratedModelArtifactFile;
    readonly destPath: string;
    readonly candidateUrls: readonly string[];
    readonly policy: OutboundPolicy;
    readonly proxyUrl: string;
    readonly signal: AbortSignal;
    readonly skipCatalogSha256?: boolean;
    readonly onBytesProgress: (receivedBytes: number, speedBps: number) => void;
  }): Promise<number> {
    const lowerFilename = params.file.filename.toLowerCase();
    const isAllowedGguf =
      lowerFilename.endsWith('.gguf') &&
      (params.file.subfolder === 'unet' || params.file.subfolder === 'clip');
    if (!lowerFilename.endsWith('.safetensors') && !isAllowedGguf) {
      throw new BootstrapError(
        'E_BOOTSTRAP_MODEL_VERIFY',
        422,
        `严禁下载非 .safetensors / .gguf (仅限 UNet/CLIP) 权重格式：${params.file.filename}`,
      );
    }

    const resumePath = `${params.destPath}.resume`;
    const metaPath = resumePath + '.json';
    const legacyMetaPath = resumePath + '.meta.json';
    const expectedSha256 =
      !params.skipCatalogSha256 && params.file.sha256?.trim()
        ? params.file.sha256.trim().toLowerCase()
        : null;
    const maxRetries = Math.max(1, this.opts.maxResumeRetriesPerFile ?? 3);
    let lastErr: unknown = null;

    interface ResumeMetaSidecar {
      readonly url: string;
      readonly finalUrl: string | null;
      readonly etag: string | null;
      readonly lastModified: string | null;
      readonly totalLength: number | null;
      readonly expectedSha256: string | null;
    }

    const readResumeMeta = async (): Promise<ResumeMetaSidecar | null> => {
      try {
        const raw = await readFile(existsSync(metaPath) ? metaPath : legacyMetaPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<ResumeMetaSidecar>;
        if (!parsed || typeof parsed !== 'object' || typeof parsed.url !== 'string') {
          return null;
        }
        return {
          url: parsed.url,
          finalUrl: typeof parsed.finalUrl === 'string' ? parsed.finalUrl : null,
          etag: typeof parsed.etag === 'string' && parsed.etag.trim() ? parsed.etag.trim() : null,
          lastModified:
            typeof parsed.lastModified === 'string' && parsed.lastModified.trim()
              ? parsed.lastModified.trim()
              : null,
          totalLength:
            typeof parsed.totalLength === 'number' && Number.isFinite(parsed.totalLength) && parsed.totalLength > 0
              ? parsed.totalLength
              : null,
          expectedSha256:
            typeof parsed.expectedSha256 === 'string' && parsed.expectedSha256.trim()
              ? parsed.expectedSha256.trim().toLowerCase()
              : null,
        };
      } catch {
        return null;
      }
    };

    const writeResumeMeta = async (meta: ResumeMetaSidecar): Promise<void> => {
      await writeFile(metaPath, JSON.stringify(meta), 'utf8');
    };

    const clearResumeState = async (): Promise<void> => {
      await rm(resumePath, { force: true }).catch(() => {});
      await rm(metaPath, { force: true }).catch(() => {});
      await rm(legacyMetaPath, { force: true }).catch(() => {});
    };

    // RFC 9110 entity-tag: one quoted opaque tag with no embedded quotes or spaces.
    const isStrongEtag = (value: string | null): boolean =>
      value !== null && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value);

    const hasTrustedFullDigest = Boolean(
      expectedSha256 && /^[a-f0-9]{64}$/.test(expectedSha256),
    );

    const parseContentRangeHeader = (
      headerVal: string | undefined,
    ): { readonly start: number; readonly end: number; readonly total: number } | null => {
      if (!headerVal) return null;
      const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(headerVal.trim());
      if (!m) return null;
      const start = Number.parseInt(m[1]!, 10);
      const end = Number.parseInt(m[2]!, 10);
      const total = Number.parseInt(m[3]!, 10);
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        !Number.isSafeInteger(total) ||
        start < 0 ||
        end < start ||
        end >= total
      ) {
        return null;
      }
      return { start, end, total };
    };

    for (const url of params.candidateUrls) {
      for (let attempt = 0; attempt < maxRetries; attempt += 1) {
        if (params.signal.aborted) {
          throw new Error('下载已取消');
        }

        let existingOffset = 0;
        let savedMeta: ResumeMetaSidecar | null = null;
        try {
          const st = await stat(resumePath);
          if (st.isFile() && st.size > 0) {
            existingOffset = st.size;
            savedMeta = await readResumeMeta();
            // R2-11: Discard resume state unless bound by EITHER a trusted full SHA-256 digest
            // OR a same-origin strong ETag validator! Without either, restart cleanly from byte 0.
            const validDigestResume =
              hasTrustedFullDigest &&
              savedMeta !== null &&
              savedMeta.expectedSha256 === expectedSha256;
            const validSameOriginStrongEtagResume =
              !hasTrustedFullDigest &&
              savedMeta !== null &&
              savedMeta.url === url &&
              savedMeta.finalUrl !== null &&
              isStrongEtag(savedMeta.etag);

            if (!savedMeta || (!validDigestResume && !validSameOriginStrongEtagResume)) {
              await clearResumeState();
              existingOffset = 0;
              savedMeta = null;
            } else if (
              savedMeta.totalLength !== null &&
              existingOffset >= savedMeta.totalLength
            ) {
              // Stale or oversized partial file -> let 416 or reset clear it cleanly
              await clearResumeState();
              existingOffset = 0;
              savedMeta = null;
            }
          }
        } catch {
          existingOffset = 0;
          savedMeta = null;
        }

        const startedAtMs = this.now();

        try {
          const headers: Record<string, string> = {};
          if (existingOffset > 0) {
            headers.Range = `bytes=${existingOffset}-`;
            if (savedMeta?.etag && isStrongEtag(savedMeta.etag)) {
              headers['If-Range'] = savedMeta.etag;
            }
          }

          const resp = await performSafeHttpRequest({
            url,
            method: 'GET',
            headers,
            policy: params.policy,
            timeoutMs: 3_600_000,
            signal: params.signal,
            connectTimeoutMs: this.opts.connectTimeoutMs ?? 15_000,
            resolveProxyUrl: (target) => this.proxyFor(target, params.proxyUrl),
            ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
          });

          // R2-11: On 416 Range Not Satisfiable, immediately wipe stale .resume & sidecar and retry from offset 0
          if (resp.status === 416) {
            resp.bodyStream.destroy();
            resp.dispose();
            await clearResumeState();
            throw new Error('HTTP 416 Range Not Satisfiable（已重置断点准备从 0 重新下载）');
          }

          if (resp.status !== 200 && resp.status !== 206) {
            resp.bodyStream.destroy();
            resp.dispose();
            throw new Error(`HTTP ${resp.status} 下载失败`);
          }

          const respEtag =
            typeof resp.headers.etag === 'string' && resp.headers.etag.trim()
              ? resp.headers.etag.trim()
              : null;
          const respLastMod =
            typeof resp.headers['last-modified'] === 'string' &&
            resp.headers['last-modified'].trim()
              ? resp.headers['last-modified'].trim()
              : null;
          const contentLen = Number.parseInt(resp.headers['content-length'] ?? '', 10);
          const expectedBodyLen =
            Number.isFinite(contentLen) && contentLen >= 0 ? contentLen : null;

          let isPartial206 = false;
          let expectedFullTotalLength: number | null = expectedBodyLen;
          let expectedSliceBytes: number | null = expectedBodyLen;

          if (resp.status === 206) {
            if (existingOffset <= 0 || !savedMeta) {
              resp.bodyStream.destroy();
              resp.dispose();
              await clearResumeState();
              throw new Error('收到非预期的 HTTP 206 响应（缺少本地断点上下文），准备从 0 重新下载');
            }
            const parsedRange = parseContentRangeHeader(resp.headers['content-range']);
            if (!parsedRange || parsedRange.start !== existingOffset) {
              resp.bodyStream.destroy();
              resp.dispose();
              await clearResumeState();
              throw new Error(
                `HTTP 206 Content-Range 校验失败（期望起点 ${existingOffset}，实际 ${resp.headers['content-range'] ?? '缺失'}），已重置断点`,
              );
            }
            if (
              savedMeta.totalLength !== null &&
              parsedRange.total !== savedMeta.totalLength
            ) {
              resp.bodyStream.destroy();
              resp.dispose();
              await clearResumeState();
              throw new Error(
                `远端文件总长度发生变更（旧=${savedMeta.totalLength}，新=${parsedRange.total}），已重置断点`,
              );
            }
            const rangeSliceLen = parsedRange.end - parsedRange.start + 1;
            if (expectedBodyLen !== null && expectedBodyLen !== rangeSliceLen) {
              resp.bodyStream.destroy();
              resp.dispose();
              await clearResumeState();
              throw new Error(
                `HTTP 206 Content-Length(${expectedBodyLen}) 与 Content-Range 区间长度(${rangeSliceLen}) 不一致，已重置断点`,
              );
            }

            // R2-11: Strict remote entity validator binding across retries and mirrors!
            // Without a trusted full SHA-256 digest, 206 resume REQUIRES matching same-origin strong ETag!
            const etagChanged =
              (savedMeta.etag !== null && respEtag !== savedMeta.etag) ||
              (savedMeta.etag === null && respEtag !== null);
            const lastModChanged =
              (savedMeta.lastModified !== null && respLastMod !== savedMeta.lastModified) ||
              (savedMeta.lastModified === null && respLastMod !== null);
            const missingRequiredStrongEtag =
              !hasTrustedFullDigest &&
              (savedMeta.url !== url ||
                canonicalizeFinalObjectEndpoint(savedMeta.finalUrl) === null ||
                canonicalizeFinalObjectEndpoint(savedMeta.finalUrl) !== canonicalizeFinalObjectEndpoint(resp.finalUrl) ||
                !isStrongEtag(savedMeta.etag) ||
                !isStrongEtag(respEtag) ||
                respEtag !== savedMeta.etag);

            if (etagChanged || lastModChanged || missingRequiredStrongEtag) {
              resp.bodyStream.destroy();
              resp.dispose();
              await clearResumeState();
              throw new Error('检测到远端实体标识缺失或发生变化，已丢弃旧断点并从 0 重下');
            }

            isPartial206 = true;
            expectedFullTotalLength = parsedRange.total;
            expectedSliceBytes = rangeSliceLen;
          } else {
            // HTTP 200 OK: full replacement from byte 0
            if (existingOffset > 0) {
              await clearResumeState();
            }
            expectedFullTotalLength = expectedBodyLen;
            expectedSliceBytes = expectedBodyLen;
            await writeResumeMeta({
              url,
              finalUrl: resp.finalUrl,
              etag: respEtag,
              lastModified: respLastMod,
              totalLength: expectedFullTotalLength,
              expectedSha256,
            });
          }

          const baseOffset = isPartial206 ? existingOffset : 0;
          let receivedInAttempt = 0;
          const maxModelBytes = 25 * GB;
          const fh = await open(resumePath, isPartial206 ? 'a' : 'w');
          try {
            for await (const chunk of readActiveChunks(resp, this.opts.idleChunkTimeoutMs ?? 25_000, params.signal)) {
              this.throwIfAborted(params.signal);
              receivedInAttempt += chunk.length;
              if (baseOffset + receivedInAttempt > maxModelBytes) {
                throw new Error('权重文件超出 25GB 安全上限');
              }
              await fh.writeFile(chunk);
              const elapsedSec = Math.max(0.05, (this.now() - startedAtMs) / 1_000);
              const speedBps = Math.round(receivedInAttempt / elapsedSec);
              params.onBytesProgress(baseOffset + receivedInAttempt, speedBps);
            }
          } finally {
            await fh.close().catch(() => {});
            resp.dispose();
          }

          if (expectedSliceBytes !== null && receivedInAttempt !== expectedSliceBytes) {
            if (receivedInAttempt > expectedSliceBytes) {
              await clearResumeState();
              throw new Error(
                `接收字节数（${receivedInAttempt}）超过声明区间长度（${expectedSliceBytes}），已丢弃损坏断点`,
              );
            }
            throw new Error(
              `连接中途断开（已保存断点 ${baseOffset + receivedInAttempt} bytes，准备断点续传）`,
            );
          }

          const finalStat = await stat(resumePath);
          if (
            expectedFullTotalLength !== null &&
            finalStat.size !== expectedFullTotalLength
          ) {
            await clearResumeState();
            throw new Error(
              `落盘总字节数（${finalStat.size}）与远端完整长度（${expectedFullTotalLength}）不匹配，已重置断点`,
            );
          }

          // Strict binary `.safetensors` OR `.gguf` magic/header/bounds verification BEFORE atomic replace!
          let verifiedSizeBytes = 0;
          try {
            if (isAllowedGguf) {
              const ggufMeta = await verifyGgufFile(resumePath);
              verifiedSizeBytes = ggufMeta.sizeBytes;
            } else {
              const stMeta = await verifySafetensorsFile(resumePath);
              verifiedSizeBytes = stMeta.sizeBytes;
            }
          } catch (verifyErr) {
            await clearResumeState();
            throw new BootstrapError(
              'E_BOOTSTRAP_MODEL_VERIFY',
              422,
              verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
            );
          }

          const sha256 = await computeFileSha256(resumePath);
          if (expectedSha256 && sha256.toLowerCase() !== expectedSha256) {
            await clearResumeState();
            throw new BootstrapError(
              'E_BOOTSTRAP_MODEL_VERIFY',
              422,
              `权重 SHA-256 校验不一致：${params.file.filename}`,
            );
          }

          await atomicReplaceFileWithBackup(resumePath, params.destPath);
          await rm(metaPath, { force: true }).catch(() => {});
          await rm(legacyMetaPath, { force: true }).catch(() => {});
          recordCommittedWeightFile({
            absolutePath: params.destPath,
            sha256,
            ownerId: params.file.artifactKey,
            source: 'bootstrap_provisioner',
          });
          return verifiedSizeBytes;
        } catch (err) {
          if (err instanceof BootstrapError && err.code === 'E_BOOTSTRAP_MODEL_VERIFY') {
            throw err;
          }
          lastErr = err;
          if (params.signal.aborted) {
            throw err;
          }
        }
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(`下载模型 ${params.file.filename} 失败`);
  }
}
