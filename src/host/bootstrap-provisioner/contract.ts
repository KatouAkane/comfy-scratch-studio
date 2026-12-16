import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import {
  type BootstrapApprovalTicket,
  type BootstrapJobMode,
  type BootstrapJobSnapshot,
  type BootstrapModelPackId,
  type BootstrapStageProgress,
  type DetectedGpuHardwareInfo,
  type HardwareBackendProfile,
} from '../../shared/index.js';
import { type BootstrapSimulator } from '../../simulator/index.js';
import { type ExecutionTrustContext, OFFICIAL_COMFY_RELEASE_SHA256 } from '../env-security.js';
import { resolveSystemEnvProxyUrl } from '../lora-hub.js';
import { normalizeGithubMirrorPrefix, type DnsLookupFn, type OutboundPolicy } from '../network-security.js';

export const GB = 1024 * 1024 * 1024;
export const MB = 1024 * 1024;

export const ENGINE_ESTIMATED_BYTES_CUDA = Math.round(3.6 * GB);
export const ENGINE_ESTIMATED_BYTES_ROCM = Math.round(4.2 * GB);
export const FULL_ENGINE_SAFETY_MARGIN_BYTES = Math.round(4.0 * GB);
export const MODELS_ONLY_SAFETY_MARGIN_BYTES = Math.round(1.0 * GB);
export const TICKET_TTL_MS = 30 * 60 * 1_000;
export const MAX_LOG_TAIL_LINES = 80;

const githubMirrors = ['https://v6.gh-proxy.org', 'https://gh-proxy.org', 'https://gh-proxy.com'];
export const officialGithub = 'https://github.com/comfyanonymous/ComfyUI/archive/refs/tags/v0.3.27.zip';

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

export interface StoredBootstrapTicket {
  readonly ticket: BootstrapApprovalTicket;
  readonly tokenSecret: string;
  readonly expiresAtMs: number;
}

export interface PersistedBootstrapCheckpoint {
  readonly schemaVersion: 1;
  readonly targetRootDir: string;
  readonly hardwareProfile: HardwareBackendProfile;
  readonly simulated?: boolean;
  readonly venvCreated: boolean;
  readonly comfyExtracted: boolean;
  readonly torchDepsInstalled: boolean;
  readonly updatedAt: string;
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

export async function resolveExistingAncestorForStatfs(targetPath: string): Promise<string> {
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

export function defaultRunSubprocess(params: BootstrapSubprocessRunnerParams): Promise<void> {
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

export function buildInitialStages(mode: BootstrapJobMode): BootstrapStageProgress[] {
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
