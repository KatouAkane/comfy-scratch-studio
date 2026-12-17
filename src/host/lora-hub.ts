import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { compileWorkspaceAst } from '../compiler/index.js';
import {
  areArchitecturesCompatible,
  BLOCK_CATALOG,
  inferWorkspaceChainArch,
  type CompileOutput,
  type LoraCandidateCard,
  type LoraTrendingCategory,
  type LoraTrendingFeedResult,
  type LoraDownloadProgressPayload,
  type LoraDownloadResultPayload,
  type LoraLocalScanStats,
  type LoraRemoteSearchStatus,
  type LoraSearchResultPayload,
  type LoraSearchSourceError,
  type LoraSourceId,
  type LoraSourceProbeDetail,
  type LoraSourceRegion,
  type ModelArch,
  type ProxyProbeStatus,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
  type SimulatorMode,
} from '../shared/index.js';
import { scanSharedModelsDir, type ComfyClient } from './comfy-client.js';
import {
  atomicReplaceFileWithBackup,
  DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS,
  DEFAULT_MAX_MODEL_DOWNLOAD_BYTES,
  DownloadSizeLimitError,
  DownloadTimeoutError,
  OutboundAddressBlockedError,
  PathBoundaryViolationError,
  performSafeHttpRequest,
  readSafeStreamToBuffer,
  recordCommittedWeightFile,
  resolveRealPathWithinRoot,
  sniffSafeRasterImage,
  streamDownloadToPartFile,
  type AtomicReplaceFsOps,
  type DnsLookupFn,
  type OutboundPolicy,
} from './network-security.js';

export const DEFAULT_PROXY_PROBE_TIMEOUT_MS = 2_500;
export const DEFAULT_LORA_SEARCH_TIMEOUT_MS = 8_000;
export const DEFAULT_LORA_DOWNLOAD_TIMEOUT_MS = 180_000;
export const DEFAULT_CONFIRMATION_TICKET_TTL_MS = 30 * 60_000;
export const ALLOWED_LORA_EXTENSION = '.safetensors' as const;

export const DOMESTIC_LORA_SOURCES: readonly LoraSourceId[] = ['modelscope', 'liblib'];
export const OVERSEAS_LORA_SOURCES: readonly LoraSourceId[] = ['civitai', 'huggingface'];

const MAX_SAFETENSORS_HEADER_BYTES = 100 * 1024 * 1024;
const MAX_TICKETS = 256;

const DEFAULT_TRUSTED_LORA_CREDENTIAL_ORIGINS: Readonly<Record<'civitai' | 'huggingface', readonly string[]>> = {
  civitai: ['https://civitai.com', 'https://www.civitai.com'],
  huggingface: ['https://huggingface.co', 'https://www.huggingface.co'],
};

const ALLOWED_COVER_MIME_PREFIXES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

export type LoraHubErrorCode =
  | 'E_LORA_CONFIRMATION_REQUIRED'
  | 'E_LORA_INVALID_TICKET'
  | 'E_LORA_TICKET_EXPIRED'
  | 'E_LORA_EXTENSION_FORBIDDEN'
  | 'E_LORA_PATH_TRAVERSAL'
  | 'E_LORA_INVALID_HEADER'
  | 'E_LORA_SHA256_MISMATCH'
  | 'E_LORA_OUTBOUND_BLOCKED'
  | 'E_LORA_UNSUPPORTED_MEDIA'
  | 'E_LORA_SIZE_LIMIT'
  | 'E_LORA_DOWNLOAD_FAILED'
  | 'E_LORA_TRENDING_COOLDOWN';

export class LoraHubError extends Error {
  readonly code: LoraHubErrorCode;
  readonly status: number;

  constructor(code: LoraHubErrorCode, status: number, message: string) {
    super(message);
    this.name = 'LoraHubError';
    this.code = code;
    this.status = status;
  }
}

export interface LoraHubSettingsView {
  readonly comfySharedDir: string;
  readonly proxyUrl: string;
  readonly civitaiApiKey: string;
  readonly hfToken: string;
  readonly simulatorMode?: SimulatorMode;
}

export interface LoraSourceEndpoints {
  readonly modelscopeProbeUrl: string;
  readonly modelscopeSearchUrl: string;
  readonly liblibProbeUrl: string;
  readonly liblibSearchUrl: string;
  readonly civitaiProbeUrl: string;
  readonly civitaiSearchUrl: string;
  readonly huggingfaceProbeUrl: string;
  readonly huggingfaceSearchUrl: string;
}

export const DEFAULT_LORA_SOURCE_ENDPOINTS: LoraSourceEndpoints = {
  modelscopeProbeUrl: 'https://www.modelscope.cn',
  modelscopeSearchUrl: 'https://www.modelscope.cn/api/v1/dolphin/models',
  liblibProbeUrl: 'https://www.liblib.art',
  liblibSearchUrl: 'https://www.liblib.art/api/www/model/list',
  civitaiProbeUrl: 'https://civitai.com/api/v1/models?types=LORA&limit=1',
  civitaiSearchUrl: 'https://civitai.com/api/v1/models',
  huggingfaceProbeUrl: 'https://huggingface.co/api/models?limit=1',
  huggingfaceSearchUrl: 'https://huggingface.co/api/models',
};

const characterAliases: Readonly<Record<string, readonly string[]>> = {
  千夏: ['chinatsu', 'remiel'], 流萤: ['firefly'], 胡桃: ['hu tao'], 芙宁娜: ['furina'],
  雷电将军: ['raiden shogun'], 纳西妲: ['nahida'], 星见雅: ['hoshimi miyabi'],
  朱鸢: ['zhu yuan'], 简杜: ['jane doe'], 艾莲: ['ellen joe'], 椿: ['camellya'],
  今汐: ['jinhsi'], 守岸人: ['shorekeeper'], 遐蝶: ['castorice'], 大黑塔: ['the herta'],
  黄泉: ['acheron'], 砂金: ['aventurine'], 初音未来: ['hatsune miku'], 芙莉莲: ['frieren'],
};

export function expandCharacterSearchAliases(query: string): readonly string[] {
  const term = query.trim();
  return [term, ...(Object.hasOwn(characterAliases, term) ? characterAliases[term]! : [])];
}

/** Chinese recall keywords appended for trending tabs on domestic sources (ModelScope / LiblibAI). */
const TRENDING_CATEGORY_ZH_ALIASES: Readonly<Record<string, string>> = {
  character: '角色',
  style: '画风',
};

export interface LoraHubOptions {
  readonly trendingCacheFilePath?: string;
  readonly trendingCacheTtlMs?: number;
  readonly trendingForceRefreshMinIntervalMs?: number;
  readonly settings: LoraHubSettingsView;
  readonly extraRoots?: () => readonly string[];
  readonly resolveSharedDir?: () => Promise<string> | string;
  readonly comfyClient?: Pick<ComfyClient, 'discoverModels'>;
  readonly isBackendWarm?: () => boolean;
  readonly probeTimeoutMs?: number;
  readonly searchTimeoutMs?: number;
  readonly downloadTimeoutMs?: number;
  readonly readTimeoutMs?: number;
  readonly maxDownloadBytes?: number;
  readonly ticketTtlMs?: number;
  readonly endpoints?: Partial<LoraSourceEndpoints>;
  readonly resolveEndpoints?: () => Promise<Partial<LoraSourceEndpoints>> | Partial<LoraSourceEndpoints>;
  readonly fetchImpl?: typeof fetch;
  /** Optional custom DNS resolver for outbound SSRF isolation testing (R1-03). */
  readonly dnsLookup?: DnsLookupFn;
  /** Optional explicitly allowed outbound origins (e.g. injected controlled test endpoints; R1-03). */
  readonly allowedOutboundOrigins?: readonly string[];
  /** Optional explicit per-source trusted credential origin overrides (R1-02). */
  readonly trustedCredentialOrigins?: Partial<Record<'civitai' | 'huggingface', readonly string[]>>;
  /** Optional atomic replace FS hooks for deterministic failure/rollback testing (R1-18). */
  readonly fileOps?: AtomicReplaceFsOps;
  /** Optional environment proxy fallback resolver (e.g. HTTPS_PROXY / HTTP_PROXY on real_comfyui host; E2). */
  readonly resolveEnvProxy?: (targetUrl?: string) => string | undefined;
  readonly onDownloadProgress?: (event: LoraDownloadProgressPayload) => void;
  readonly now?: () => number;
}

/**
 * Resolves outbound HTTP(S) proxy from process environment (`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`),
 * honoring `NO_PROXY` / `no_proxy` host & suffix exclusions (E2).
 */
export function resolveSystemEnvProxyUrl(
  targetUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  let targetHost = '';
  let isHttpsTarget = true;
  if (targetUrl) {
    try {
      const parsedTarget = new URL(targetUrl);
      targetHost = parsedTarget.hostname.toLowerCase();
      isHttpsTarget = parsedTarget.protocol === 'https:';
      if (targetHost === '127.0.0.1' || targetHost === 'localhost' || targetHost === '::1') {
        return undefined;
      }
    } catch {
      // ignore URL parse error
    }
  }

  const noProxyRaw = (env.NO_PROXY ?? env.no_proxy ?? '').trim();
  if (noProxyRaw && targetHost) {
    const rules = noProxyRaw
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    for (const rule of rules) {
      if (rule === '*') return undefined;
      const cleanRule = rule.replace(/:\d+$/, '');
      if (!cleanRule) continue;
      if (cleanRule.startsWith('.')) {
        if (targetHost === cleanRule.slice(1) || targetHost.endsWith(cleanRule)) {
          return undefined;
        }
      } else if (targetHost === cleanRule || targetHost.endsWith(`.${cleanRule}`)) {
        return undefined;
      }
    }
  }

  const candidates = isHttpsTarget
    ? [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy]
    : [env.HTTP_PROXY, env.http_proxy, env.HTTPS_PROXY, env.https_proxy, env.ALL_PROXY, env.all_proxy];

  for (const raw of candidates) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch {
      // skip non-HTTP(S) schemes such as socks5:// unsupported by CONNECT client
    }
  }
  return undefined;
}

export interface LoraSearchOptions {
  readonly query: string;
  readonly arch?: ModelArch;
  readonly domesticOnly?: boolean;
  readonly limitPerSource?: number;
  readonly origin?: 'ui' | 'agent_tool';
  readonly signal?: AbortSignal;
}

export interface LoraDownloadConfirmRequest {
  readonly candidateId: string;
  readonly confirmationToken: string;
  readonly userConfirmed: boolean;
  readonly mountToCanvas?: boolean;
  readonly strengthModel?: number;
  readonly strengthClip?: number;
  readonly signal?: AbortSignal;
}

export interface LoraMountOptions {
  readonly loraName: string;
  readonly arch: ModelArch;
  readonly triggerWords?: readonly string[];
  readonly strengthModel?: number;
  readonly strengthClip?: number;
  readonly autoInjectTriggers?: boolean;
  /** R1-17: Optional expected `.safetensors` SHA-256 pinned onto verification canvas blocks. */
  readonly expectedLoraSha256?: string;
  readonly sourceTrainingSessionId?: string;
}

export type LoraMountResult =
  | {
      readonly mounted: true;
      readonly blockId: string;
      readonly workspace: ScratchWorkspaceAst;
      readonly compiled: CompileOutput;
    }
  | {
      readonly mounted: false;
      readonly reasonZh: string;
    };

interface StoredConfirmationTicket {
  readonly confirmationToken: string;
  readonly candidate: LoraCandidateCard;
  readonly filename: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  inFlight: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted'));
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

export function getLoraSourceRegion(source: LoraSourceId): LoraSourceRegion {
  return DOMESTIC_LORA_SOURCES.includes(source) ? 'domestic' : 'overseas';
}

export function extractFilenameFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] ?? '';
    return decodeURIComponent(last);
  } catch {
    const clean = rawUrl.split('?')[0]?.split('#')[0] ?? '';
    const segments = clean.split('/').filter(Boolean);
    return segments[segments.length - 1] ?? '';
  }
}

export function extractFilenameFromContentDisposition(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(headerValue);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ''));
    } catch {
      return utf8Match[1].trim().replace(/^"|"$/g, '');
    }
  }
  const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(headerValue);
  if (plainMatch?.[1]) {
    return plainMatch[1].trim();
  }
  return null;
}

/**
 * Strictly enforces `.safetensors`-only whitelist and rejects path traversal or dangerous formats
 * (`.ckpt`, `.pt`, `.pth`, `.bin`, `.pickle`, etc.) per PROJECT_RULES.md §4.1 & ARCHITECTURE.md §6.
 */
export function assertSafetensorsFilename(rawName: string, label = '文件名'): string {
  const trimmed = rawName.trim();
  if (!trimmed) {
    throw new LoraHubError(
      'E_LORA_EXTENSION_FORBIDDEN',
      422,
      `${label}为空，仅允许下载 .safetensors 格式的 LoRA 权重。`,
    );
  }
  if (
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0')
  ) {
    throw new LoraHubError(
      'E_LORA_PATH_TRAVERSAL',
      403,
      `检测到非法路径字符（${trimmed}），已拦截越界落盘尝试。`,
    );
  }

  const lower = trimmed.toLowerCase();
  if (!lower.endsWith(ALLOWED_LORA_EXTENSION)) {
    const ext = path.extname(lower) || '(无扩展名)';
    throw new LoraHubError(
      'E_LORA_EXTENSION_FORBIDDEN',
      422,
      `安全白名单拦截：禁止下载 ${ext} 格式（${trimmed}），仅允许 .safetensors 文件。`,
    );
  }

  const baseWithoutExt = trimmed.slice(0, -ALLOWED_LORA_EXTENSION.length);
  const sanitizedStem = baseWithoutExt
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 96);

  if (!sanitizedStem) {
    throw new LoraHubError(
      'E_LORA_EXTENSION_FORBIDDEN',
      422,
      `无效的 .safetensors 文件名：${trimmed}`,
    );
  }

  return `${sanitizedStem}${ALLOWED_LORA_EXTENSION}`;
}

export function isSafetensorsUrlOrName(downloadUrl: string, explicitFilename?: string): boolean {
  const candidates: string[] = [];
  if (explicitFilename && explicitFilename.trim()) {
    candidates.push(explicitFilename.trim());
  }
  const fromUrl = extractFilenameFromUrl(downloadUrl);
  if (fromUrl) {
    candidates.push(fromUrl);
  }
  if (candidates.length === 0) return false;
  // Every provided filename hint with an explicit extension must be `.safetensors`
  for (const name of candidates) {
    const ext = path.extname(name.toLowerCase());
    if (ext && ext !== ALLOWED_LORA_EXTENSION) {
      return false;
    }
  }
  return candidates.some((name) => name.toLowerCase().endsWith(ALLOWED_LORA_EXTENSION));
}

const SAFETENSORS_DTYPE_BYTES: Readonly<Record<string, number>> = {
  BOOL: 1,
  U8: 1,
  I8: 1,
  F8_E5M2: 1,
  F8_E4M3: 1,
  I16: 2,
  U16: 2,
  F16: 2,
  BF16: 2,
  I32: 4,
  U32: 4,
  F32: 4,
  I64: 8,
  U64: 8,
  F64: 8,
};

/**
 * Verifies the HuggingFace safetensors binary specification on a downloaded file (R1-20):
 * - First 8 bytes: uint64 LE header JSON length `N` (2 <= N <= 100 MiB, 8 + N <= size)
 * - Rejects pickle (`0x80 0x02..0x05`), ZIP/PyTorch (`PK\x03\x04`), and HTML login/error pages
 * - Validates `__metadata__` (string-to-string map if present)
 * - Validates supported `dtype`, non-negative integer `shape`, exact `product(shape) * dtypeBytes === end - start`
 * - Validates non-overlapping & contiguous tensor byte-interval coverage `[0, dataSectionBytes]`
 */
export async function verifySafetensorsFile(filePath: string): Promise<{
  readonly sizeBytes: number;
  readonly headerBytes: number;
  readonly tensorCount: number;
}> {
  const fileStat = await stat(filePath);
  const sizeBytes = fileStat.size;
  if (sizeBytes < 10) {
    throw new LoraHubError(
      'E_LORA_INVALID_HEADER',
      422,
      `文件体积过小（${sizeBytes} bytes），不是合法的 .safetensors 文件。`,
    );
  }

  const handle = await open(filePath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    const { bytesRead } = await handle.read(prefix, 0, Math.min(16, sizeBytes), 0);
    if (bytesRead < 8) {
      throw new LoraHubError('E_LORA_INVALID_HEADER', 422, '无法读取 .safetensors 8 字节文件头。');
    }

    // Reject ZIP (PyTorch .pt/.ckpt), Pickle protocol, and HTML error pages
    if (prefix[0] === 0x50 && prefix[1] === 0x4b && prefix[2] === 0x03 && prefix[3] === 0x04) {
      throw new LoraHubError(
        'E_LORA_INVALID_HEADER',
        422,
        '魔数校验拦截：检测到 ZIP/PyTorch 归档魔数（PK），严禁伪装为 .safetensors 落盘。',
      );
    }
    if (prefix[0] === 0x80 && (prefix[1] ?? 0) >= 0x02 && (prefix[1] ?? 0) <= 0x05) {
      throw new LoraHubError(
        'E_LORA_INVALID_HEADER',
        422,
        '魔数校验拦截：检测到 Python Pickle 序列化魔数，已拒收高危权重文件。',
      );
    }
    const asciiPrefix = prefix.toString('utf8', 0, Math.min(bytesRead, 16)).trimStart().toLowerCase();
    if (asciiPrefix.startsWith('<!doctype') || asciiPrefix.startsWith('<html') || asciiPrefix.startsWith('<?xml')) {
      throw new LoraHubError(
        'E_LORA_INVALID_HEADER',
        422,
        '响应校验拦截：远端返回了 HTML/XML 页面（可能需要登录或 API Key），而非 .safetensors 权重。',
      );
    }

    const headerLenBig = prefix.readBigUInt64LE(0);
    if (
      headerLenBig < 2n ||
      headerLenBig > BigInt(MAX_SAFETENSORS_HEADER_BYTES) ||
      8n + headerLenBig > BigInt(sizeBytes)
    ) {
      throw new LoraHubError(
        'E_LORA_INVALID_HEADER',
        422,
        `非法 .safetensors 头部长度（${headerLenBig.toString()} bytes，总大小 ${sizeBytes} bytes）。`,
      );
    }

    const headerLen = Number(headerLenBig);
    const headerBuf = Buffer.alloc(headerLen);
    const headerRead = await handle.read(headerBuf, 0, headerLen, 8);
    if (headerRead.bytesRead !== headerLen) {
      throw new LoraHubError('E_LORA_INVALID_HEADER', 422, '.safetensors JSON 头部截断。');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(headerBuf.toString('utf8'));
    } catch {
      throw new LoraHubError(
        'E_LORA_INVALID_HEADER',
        422,
        '.safetensors JSON 元数据头解析失败，文件已损坏或被伪造。',
      );
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LoraHubError(
        'E_LORA_INVALID_HEADER',
        422,
        '.safetensors 头部必须是 JSON 对象。',
      );
    }

    const dataSectionBytes = sizeBytes - 8 - headerLen;
    const dataSectionBig = BigInt(dataSectionBytes);
    const intervals: Array<{ readonly key: string; readonly start: number; readonly end: number }> = [];

    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (key === '__metadata__') {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new LoraHubError(
            'E_LORA_INVALID_HEADER',
            422,
            '.safetensors __metadata__ 必须是字符串键值对象。',
          );
        }
        for (const [metaKey, metaVal] of Object.entries(entry as Record<string, unknown>)) {
          if (typeof metaVal !== 'string') {
            throw new LoraHubError(
              'E_LORA_INVALID_HEADER',
              422,
              `.safetensors __metadata__.${metaKey} 必须为字符串。`,
            );
          }
        }
        continue;
      }

      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new LoraHubError(
          'E_LORA_INVALID_HEADER',
          422,
          `.safetensors 张量元数据格式无效（${key}）。`,
        );
      }

      const tensor = entry as Record<string, unknown>;
      const dtype = tensor.dtype;
      if (typeof dtype !== 'string' || !Object.prototype.hasOwnProperty.call(SAFETENSORS_DTYPE_BYTES, dtype)) {
        throw new LoraHubError(
          'E_LORA_INVALID_HEADER',
          422,
          `.safetensors 张量包含不支持的 dtype（${key}: ${String(dtype)}）。`,
        );
      }
      const dtypeBytes = BigInt(SAFETENSORS_DTYPE_BYTES[dtype]!);

      if (!Array.isArray(tensor.shape)) {
        throw new LoraHubError(
          'E_LORA_INVALID_HEADER',
          422,
          `.safetensors 张量 shape 字段缺失或非数组（${key}）。`,
        );
      }

      // R1-20: Validate ALL dimensions first (non-negative safe integers), and handle zero-length
      // dimensions (`[2, 0]` or `[0, 2]`) cleanly without prematurely rejecting on partial products!
      let hasZeroDim = false;
      for (const dim of tensor.shape) {
        if (typeof dim !== 'number' || !Number.isSafeInteger(dim) || dim < 0) {
          throw new LoraHubError(
            'E_LORA_INVALID_HEADER',
            422,
            `.safetensors 张量维度必须为非负整数（${key}: ${String(dim)}）。`,
          );
        }
        if (dim === 0) {
          hasZeroDim = true;
        }
      }

      let elementCount = hasZeroDim ? 0n : 1n;
      if (!hasZeroDim) {
        for (const dim of tensor.shape) {
          elementCount *= BigInt(dim);
          if (elementCount * dtypeBytes > dataSectionBig) {
            throw new LoraHubError(
              'E_LORA_INVALID_HEADER',
              422,
              `.safetensors 张量 shape×dtype 字节跨度超出数据区长度（${key}）。`,
            );
          }
        }
      }

      const offsets = tensor.data_offsets;
      if (
        !Array.isArray(offsets) ||
        offsets.length !== 2 ||
        typeof offsets[0] !== 'number' ||
        typeof offsets[1] !== 'number' ||
        !Number.isSafeInteger(offsets[0]) ||
        !Number.isSafeInteger(offsets[1]) ||
        offsets[0] < 0 ||
        offsets[1] < offsets[0] ||
        offsets[1] > dataSectionBytes
      ) {
        throw new LoraHubError(
          'E_LORA_INVALID_HEADER',
          422,
          `.safetensors 张量偏移越界或字段缺失（${key}）。`,
        );
      }

      const spanBytes = BigInt(offsets[1] - offsets[0]);
      const expectedBytes = elementCount * dtypeBytes;
      if (spanBytes !== expectedBytes) {
        throw new LoraHubError(
          'E_LORA_INVALID_HEADER',
          422,
          `.safetensors 张量字节跨度与 shape×dtype 不符（${key}: 声明 ${spanBytes.toString()} bytes，期望 ${expectedBytes.toString()} bytes）。`,
        );
      }

      intervals.push({ key, start: offsets[0], end: offsets[1] });
    }

    if (intervals.length === 0) {
      throw new LoraHubError(
        'E_LORA_INVALID_HEADER',
        422,
        '.safetensors 文件未包含任何有效张量定义。',
      );
    }

    intervals.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
    let cursor = 0;
    for (const seg of intervals) {
      if (seg.start < cursor) {
        throw new LoraHubError(
          'E_LORA_INVALID_HEADER',
          422,
          `.safetensors 张量数据区间重叠（${seg.key}: [${seg.start}, ${seg.end}) 与前驱终点 ${cursor} 冲突）。`,
        );
      }
      if (seg.start > cursor) {
        throw new LoraHubError(
          'E_LORA_INVALID_HEADER',
          422,
          `.safetensors 张量数据区间存在未声明空洞（${seg.key}: 期望起点 ${cursor}，实际 ${seg.start}）。`,
        );
      }
      cursor = seg.end;
    }

    if (cursor !== dataSectionBytes) {
      throw new LoraHubError(
        'E_LORA_INVALID_HEADER',
        422,
        `.safetensors 数据区末尾存在未声明字节（已覆盖 ${cursor} / ${dataSectionBytes} bytes）。`,
      );
    }

    return { sizeBytes, headerBytes: headerLen, tensorCount: intervals.length };
  } finally {
    await handle.close();
  }
}

export function classifyLoraBaseModel(
  rawBaseModel: string | undefined,
  hints: readonly string[],
  requestedArch: ModelArch,
): {
  readonly arch: ModelArch;
  readonly baseModelLabel: string;
  readonly incompatibleBase: boolean;
  readonly incompatibleReasonZh?: string;
} {
  const combined = [rawBaseModel ?? '', ...hints].join(' ').toLowerCase();

  let detectedArch: ModelArch | 'unsupported' = 'universal';
  let label = rawBaseModel?.trim() || '';

  if (/(?:^|[^a-z0-9])krea[\s_-]*2(?:[^a-z0-9]|$)|\bkrea2\b|\bqwen[\s_-]*image\b/.test(combined)) {
    detectedArch = 'krea2';
    label = label || 'Krea 2 Turbo';
  } else if (/(?:^|[^a-z])flux(?:[._ -]?1)?(?:[^a-z0-9]|$)/.test(combined)) {
    detectedArch = 'flux';
    label = label || 'FLUX.1';
  } else if (/\billustrious\b|\bnoobai\b|\bpony\b|\bsdxl\b/.test(combined)) {
    detectedArch = 'illustrious';
    label = label || 'Illustrious (SDXL)';
  } else if (
    /\bsd\s*1\.?5\b|\bsd15\b|\bsd\s*2\.?1\b|\bsd\s*3\b|\bkolors\b|\bhunyuan\b|\bwan\s*2\b/.test(
      combined,
    )
  ) {
    detectedArch = 'unsupported';
    label = label || '非 Krea2/Illustrious 底座';
  } else if (requestedArch !== 'universal') {
    detectedArch = requestedArch;
    label = label || (requestedArch === 'flux' ? 'FLUX.1' : requestedArch === 'krea2' ? 'Krea 2 Turbo' : 'Illustrious (SDXL)');
  } else {
    label = label || '通用 / 未标明底座';
  }

  if (detectedArch === 'unsupported') {
    return {
      arch: 'universal',
      baseModelLabel: label,
      incompatibleBase: true,
      incompatibleReasonZh: `底座不兼容（${label}），不可混入 Krea 2 Turbo 或 Illustrious 积木链`,
    };
  }

  if (
    requestedArch !== 'universal' &&
    detectedArch !== 'universal' &&
    detectedArch !== requestedArch
  ) {
    const candName = detectedArch === 'krea2' ? 'Krea 2 Turbo' : 'Illustrious (SDXL)';
    const reqName = requestedArch === 'krea2' ? 'Krea 2 Turbo' : 'Illustrious (SDXL)';
    return {
      arch: detectedArch,
      baseModelLabel: label,
      incompatibleBase: true,
      incompatibleReasonZh: `架构隔离警告：该 LoRA 属于 ${candName}，不可直接挂载到当前 ${reqName} 画布链`,
    };
  }

  return {
    arch: detectedArch,
    baseModelLabel: label,
    incompatibleBase: false,
  };
}

function extractOriginSafe(rawUrl: string | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

function buildSearchUrl(base: string, params: Record<string, string>): string {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) {
    if (v !== '') u.searchParams.set(k, v);
  }
  return u.href;
}

function parseTriggerWords(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean)
      .slice(0, 12);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(/[,，\n]+/)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 12);
  }
  return [];
}

function makeCandidateId(source: LoraSourceId, rawId: string, filename: string): string {
  const digest = createHash('sha256')
    .update(`${source}:${rawId}:${filename}`)
    .digest('hex')
    .slice(0, 12);
  return `${source}_${digest}`;
}

function assertUpstreamApiPayloadOk(json: unknown): void {
  if (Array.isArray(json) || typeof json !== 'object' || json === null) return;
  const root = json as Record<string, unknown>;
  const code =
    typeof root.code === 'number'
      ? root.code
      : typeof root.Code === 'number'
        ? root.Code
        : undefined;
  if (
    (code !== undefined && code !== 0 && code !== 200) ||
    root.Success === false ||
    root.success === false
  ) {
    const msg = String(
      root.msg ?? root.message ?? root.Message ?? 'upstream service exception',
    ).trim();
    throw new Error(`API code ${code ?? 'ERR'}: ${msg}`);
  }
}

function extractRawDomesticModelEntries(json: unknown): unknown[] {
  const root = asRecord(json);
  const dataObj = asRecord(root.Data ?? root.data);
  const modelObj = asRecord(dataObj.Model ?? dataObj.model);
  return Array.isArray(root.items)
    ? root.items
    : Array.isArray(dataObj.data)
      ? dataObj.data
      : Array.isArray(dataObj.list)
        ? dataObj.list
        : Array.isArray(dataObj.Models)
          ? dataObj.Models
          : Array.isArray(modelObj.Models)
            ? modelObj.Models
            : Array.isArray(json)
              ? json
              : [];
}

function parseGenericOrDomesticItems(
  source: 'modelscope' | 'liblib',
  json: unknown,
  requestedArch: ModelArch,
  limit: number,
): LoraCandidateCard[] {
  const rawList = extractRawDomesticModelEntries(json);

  const cards: LoraCandidateCard[] = [];
  for (const entry of rawList) {
    if (cards.length >= limit) break;
    const item = asRecord(entry);
    const title = String(item.title ?? item.ChineseName ?? item.Name ?? item.name ?? item.chineseName ?? '').trim();
    const rawDownloadUrl = String(
      item.downloadUrl ?? item.DownloadUrl ?? item.safetensorsUrl ?? item.fileUrl ?? '',
    ).trim();
    const rawFilename = String(
      item.filename ?? item.fileName ?? extractFilenameFromUrl(rawDownloadUrl),
    ).trim();

    if (!title || !rawDownloadUrl || !isSafetensorsUrlOrName(rawDownloadUrl, rawFilename)) {
      continue;
    }

    let safeFilename: string;
    try {
      safeFilename = assertSafetensorsFilename(rawFilename || extractFilenameFromUrl(rawDownloadUrl));
    } catch {
      continue;
    }

    const baseModelStr = typeof item.baseModel === 'string'
      ? item.baseModel
      : typeof item.BaseModel === 'string'
        ? item.BaseModel
        : Array.isArray(item.BaseModel) && item.BaseModel.length > 0
          ? item.BaseModel.map(String).join(' ')
          : typeof item.arch === 'string'
            ? item.arch
            : undefined;
    const tags = Array.isArray(item.tags)
      ? item.tags.map(String)
      : Array.isArray(item.Tags)
        ? item.Tags.map(String)
        : [];
    const classified = classifyLoraBaseModel(baseModelStr, [title, safeFilename, ...tags], requestedArch);
    const triggerWords = parseTriggerWords(
      item.triggerWords ?? item.trainedWords ?? item.triggers,
    );
    const sizeBytes =
      typeof item.sizeBytes === 'number' && Number.isFinite(item.sizeBytes) && item.sizeBytes > 0
        ? Math.round(item.sizeBytes)
        : typeof item.sizeKB === 'number' && Number.isFinite(item.sizeKB) && item.sizeKB > 0
          ? Math.round(item.sizeKB * 1024)
          : 0;
    const coverUrl = String(
      item.coverUrl ?? item.cover ?? item.imageUrl ?? item.thumbnail ?? '',
    ).trim();
    const sha256 =
      typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(item.sha256.trim())
        ? item.sha256.trim().toLowerCase()
        : undefined;
    const rawId = String(item.id ?? item.candidateId ?? item.Path ?? title);

    cards.push({
      candidateId: makeCandidateId(source, rawId, safeFilename),
      title,
      source,
      arch: classified.arch,
      coverUrl,
      triggerWords,
      sizeBytes,
      fileExtension: '.safetensors',
      downloadUrl: rawDownloadUrl,
      ...(sha256 ? { sha256 } : {}),
      confirmationRequired: true,
      filename: safeFilename,
      baseModelLabel: classified.baseModelLabel,
      incompatibleBase: classified.incompatibleBase,
      ...(classified.incompatibleReasonZh ? { incompatibleReasonZh: classified.incompatibleReasonZh } : {}),
      ...(typeof item.author === 'string' && item.author.trim() ? { author: item.author.trim() } : {}),
      ...(typeof item.homepageUrl === 'string' && item.homepageUrl.trim()
        ? { homepageUrl: item.homepageUrl.trim() }
        : {}),
      ...(typeof item.descriptionZh === 'string' && item.descriptionZh.trim()
        ? { descriptionZh: item.descriptionZh.trim() }
        : {}),
      downloadState: 'pending_confirmation',
    });
  }
  return cards;
}

function parseCivitaiItems(
  json: unknown,
  requestedArch: ModelArch,
  limit: number,
): LoraCandidateCard[] {
  const root = asRecord(json);
  const rawItems = Array.isArray(root.items) ? root.items : [];
  const cards: LoraCandidateCard[] = [];

  for (const entry of rawItems) {
    if (cards.length >= limit) break;
    const item = asRecord(entry);
    const title = String(item.name ?? item.title ?? '').trim();
    const versions = Array.isArray(item.modelVersions) ? item.modelVersions : [];
    const primaryVersion = asRecord(versions[0]);
    const files = Array.isArray(primaryVersion.files) ? primaryVersion.files : [];

    // Strict `.safetensors`-only filter (ignore `.ckpt`, `.pt`, `.pickle` completely)
    const safeFile = files
      .map((f) => asRecord(f))
      .find((f) => {
        const fname = String(f.name ?? '');
        const durl = String(f.downloadUrl ?? '');
        return Boolean(durl) && isSafetensorsUrlOrName(durl, fname);
      });

    if (!title || !safeFile) continue;

    const rawFilename = String(safeFile.name ?? extractFilenameFromUrl(String(safeFile.downloadUrl ?? '')));
    let safeFilename: string;
    try {
      safeFilename = assertSafetensorsFilename(rawFilename);
    } catch {
      continue;
    }

    const downloadUrl = String(safeFile.downloadUrl ?? '').trim();
    const hashes = asRecord(safeFile.hashes);
    const sha256Raw = typeof hashes.SHA256 === 'string' ? hashes.SHA256.trim().toLowerCase() : '';
    const sha256 = /^[a-f0-9]{64}$/.test(sha256Raw) ? sha256Raw : undefined;
    const sizeKB = typeof safeFile.sizeKB === 'number' ? safeFile.sizeKB : 0;
    const sizeBytes =
      typeof safeFile.sizeBytes === 'number' && safeFile.sizeBytes > 0
        ? Math.round(safeFile.sizeBytes)
        : Math.max(0, Math.round(sizeKB * 1024));

    const images = Array.isArray(primaryVersion.images) ? primaryVersion.images : [];
    const firstImage = asRecord(images[0]);
    const coverUrl = String(firstImage.url ?? '').trim();
    const triggerWords = parseTriggerWords(primaryVersion.trainedWords);
    const baseModel =
      typeof primaryVersion.baseModel === 'string' ? primaryVersion.baseModel : undefined;
    const tags = Array.isArray(item.tags) ? item.tags.map(String) : [];
    const classified = classifyLoraBaseModel(baseModel, [title, safeFilename, ...tags], requestedArch);
    const creator = asRecord(item.creator);

    cards.push({
      candidateId: makeCandidateId('civitai', String(item.id ?? title), safeFilename),
      title,
      source: 'civitai',
      arch: classified.arch,
      coverUrl,
      triggerWords,
      sizeBytes,
      fileExtension: '.safetensors',
      downloadUrl,
      ...(sha256 ? { sha256 } : {}),
      confirmationRequired: true,
      filename: safeFilename,
      baseModelLabel: classified.baseModelLabel,
      incompatibleBase: classified.incompatibleBase,
      ...(classified.incompatibleReasonZh ? { incompatibleReasonZh: classified.incompatibleReasonZh } : {}),
      ...(typeof creator.username === 'string' && creator.username.trim()
        ? { author: creator.username.trim() }
        : {}),
      ...(item.id !== undefined ? { homepageUrl: `https://civitai.com/models/${String(item.id)}` } : {}),
      downloadState: 'pending_confirmation',
    });
  }

  return cards;
}

function parseHuggingFaceItems(
  json: unknown,
  requestedArch: ModelArch,
  limit: number,
  searchEndpointBase: string,
): LoraCandidateCard[] {
  const rawList = Array.isArray(json)
    ? json
    : Array.isArray(asRecord(json).items)
      ? (asRecord(json).items as unknown[])
      : [];
  const cards: LoraCandidateCard[] = [];
  const hfOrigin = (() => {
    try {
      return new URL(searchEndpointBase).origin;
    } catch {
      return 'https://huggingface.co';
    }
  })();

  for (const entry of rawList) {
    if (cards.length >= limit) break;
    const item = asRecord(entry);
    const repoId = String(item.id ?? item.modelId ?? '').trim();
    if (!repoId) continue;

    const siblings = Array.isArray(item.siblings) ? item.siblings : [];
    const safeSibling = siblings
      .map((s) => asRecord(s))
      .find((s) => {
        const rfilename = String(s.rfilename ?? '');
        return rfilename.toLowerCase().endsWith(ALLOWED_LORA_EXTENSION);
      });

    if (!safeSibling) continue;
    const rfilename = String(safeSibling.rfilename ?? '');
    const basename = path.posix.basename(rfilename);
    let safeFilename: string;
    try {
      safeFilename = assertSafetensorsFilename(basename);
    } catch {
      continue;
    }

    const explicitDownloadUrl =
      typeof safeSibling.downloadUrl === 'string' && safeSibling.downloadUrl.trim()
        ? safeSibling.downloadUrl.trim()
        : `${hfOrigin}/${repoId}/resolve/main/${rfilename}`;
    const lfs = asRecord(safeSibling.lfs);
    const sizeBytes =
      typeof safeSibling.size === 'number' && safeSibling.size > 0
        ? Math.round(safeSibling.size)
        : typeof lfs.size === 'number' && lfs.size > 0
          ? Math.round(lfs.size)
          : 0;
    const sha256Raw =
      typeof lfs.sha256 === 'string'
        ? lfs.sha256.trim().toLowerCase()
        : typeof safeSibling.sha256 === 'string'
          ? safeSibling.sha256.trim().toLowerCase()
          : '';
    const sha256 = /^[a-f0-9]{64}$/.test(sha256Raw) ? sha256Raw : undefined;

    const cardData = asRecord(item.cardData);
    const tags = Array.isArray(item.tags) ? item.tags.map(String) : [];
    const baseModel =
      typeof cardData.base_model === 'string'
        ? cardData.base_model
        : typeof item.baseModel === 'string'
          ? item.baseModel
          : undefined;
    const title = String(item.title ?? repoId.split('/').pop() ?? repoId).trim();
    const classified = classifyLoraBaseModel(baseModel, [repoId, title, safeFilename, ...tags], requestedArch);
    const triggerWords = parseTriggerWords(
      cardData.instance_prompt ?? cardData.trigger_words ?? item.triggerWords,
    );
    const coverUrl = String(item.coverUrl ?? cardData.thumbnail ?? '').trim();

    cards.push({
      candidateId: makeCandidateId('huggingface', repoId, safeFilename),
      title,
      source: 'huggingface',
      arch: classified.arch,
      coverUrl,
      triggerWords,
      sizeBytes,
      fileExtension: '.safetensors',
      downloadUrl: explicitDownloadUrl,
      ...(sha256 ? { sha256 } : {}),
      confirmationRequired: true,
      filename: safeFilename,
      baseModelLabel: classified.baseModelLabel,
      incompatibleBase: classified.incompatibleBase,
      ...(classified.incompatibleReasonZh ? { incompatibleReasonZh: classified.incompatibleReasonZh } : {}),
      ...(typeof item.author === 'string' && item.author.trim() ? { author: item.author.trim() } : {}),
      homepageUrl: `https://huggingface.co/${repoId}`,
      downloadState: 'pending_confirmation',
    });
  }

  return cards;
}

function getOrderedActiveChain(ast: ScratchWorkspaceAst): ScratchBlockNode[] {
  const ordered: ScratchBlockNode[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = ast.rootHatId;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node: ScratchBlockNode | undefined = ast.blocks[cursor];
    if (!node) break;
    ordered.push(node);
    cursor = node.nextId;
  }
  return ordered;
}

function generateUniqueLoraBlockId(ast: ScratchWorkspaceAst): string {
  let n = 1;
  while (ast.blocks[`lora_${n}`]) n += 1;
  return `lora_${n}`;
}

/**
 * Pure workspace helper: mounts a local/downloaded `.safetensors` LoRA back onto the active
 * Scratch canvas while strictly enforcing Krea 2 / Illustrious architecture isolation.
 */
export function mountLoraIntoWorkspace(
  workspace: ScratchWorkspaceAst,
  options: LoraMountOptions,
): LoraMountResult {
  const trimmedName = options.loraName.trim().replace(/\\/g, '/');
  if (!trimmedName || !trimmedName.toLowerCase().endsWith(ALLOWED_LORA_EXTENSION)) {
    return {
      mounted: false,
      reasonZh: `仅允许挂载 .safetensors 格式的 LoRA（当前：${trimmedName || '空'}）。`,
    };
  }

  const chainArch = inferWorkspaceChainArch(workspace);
  const inferredArch: ModelArch =
    options.arch !== 'universal'
      ? options.arch
      : trimmedName.toLowerCase().includes('krea2')
        ? 'krea2'
        : trimmedName.toLowerCase().includes('illustrious')
          ? 'illustrious'
          : chainArch;

  if (!areArchitecturesCompatible(inferredArch, ['krea2', 'illustrious', 'flux', 'universal'], chainArch)) {
    const loraArchLabel = inferredArch === 'krea2' ? 'Krea 2 Turbo' : 'Illustrious (SDXL)';
    const chainArchLabel = chainArch === 'krea2' ? 'Krea 2 Turbo' : 'Illustrious (SDXL)';
    return {
      mounted: false,
      reasonZh: `架构隔离：${loraArchLabel} LoRA 不可混入当前 ${chainArchLabel} 积木链；文件已安全保存在 ComfyUI-Shared，切换对应底座预设后即可一键挂载。`,
    };
  }

  const chain = getOrderedActiveChain(workspace);
  const blocks: Record<string, ScratchBlockNode> = { ...workspace.blocks };
  const triggers = (options.triggerWords ?? []).map((t) => t.trim()).filter(Boolean);
  const strengthModel =
    typeof options.strengthModel === 'number' && Number.isFinite(options.strengthModel)
      ? Math.max(0, Math.min(2, options.strengthModel))
      : 0.75;
  const strengthClip =
    typeof options.strengthClip === 'number' && Number.isFinite(options.strengthClip)
      ? Math.max(0, Math.min(2, options.strengthClip))
      : strengthModel;
  const autoInjectTriggers = options.autoInjectTriggers ?? true;

  // Prefer filling an existing empty LoRA slot on the canvas (like `lora_1` in built-in presets)
  const emptySlot = chain.find(
    (b) => b.kind === 'lora_stack_item' && String(b.params.loraName ?? '').trim() === '',
  );
  // Or update an existing slot already referencing the same LoRA path
  const sameSlot = chain.find(
    (b) =>
      b.kind === 'lora_stack_item' &&
      String(b.params.loraName ?? '').trim().replace(/\\/g, '/') === trimmedName,
  );

  let targetBlockId: string;
  if (sameSlot || emptySlot) {
    const slot = sameSlot ?? emptySlot!;
    targetBlockId = slot.id;
    const cleanedPrevParams: Record<string, unknown> = { ...slot.params };
    delete cleanedPrevParams.expectedLoraSha256;
    delete cleanedPrevParams.sourceTrainingSessionId;
    blocks[slot.id] = {
      ...slot,
      arch: inferredArch,
      disabled: false,
      params: {
        ...cleanedPrevParams,
        loraName: trimmedName,
        strengthModel,
        strengthClip,
        triggerWords: triggers,
        autoInjectTriggers,
        ...(options.expectedLoraSha256 ? { expectedLoraSha256: options.expectedLoraSha256 } : {}),
        ...(options.sourceTrainingSessionId
          ? { sourceTrainingSessionId: options.sourceTrainingSessionId }
          : {}),
      },
    };
  } else {
    const lastLora = [...chain].reverse().find((b) => b.kind === 'lora_stack_item');
    const modelBlock = chain.find(
      (b) => b.kind === 'model_flux_loader' || b.kind === 'model_krea2_loader' || b.kind === 'model_illustrious_loader',
    );
    const anchor = lastLora ?? modelBlock ?? blocks[workspace.rootHatId];
    if (!anchor) {
      return { mounted: false, reasonZh: '当前画布缺少有效主链路起点，无法回挂 LoRA 积木。' };
    }
    targetBlockId = generateUniqueLoraBlockId(workspace);
    const newNode: ScratchBlockNode = {
      id: targetBlockId,
      kind: 'lora_stack_item',
      category: BLOCK_CATALOG.lora_stack_item.category,
      arch: inferredArch,
      params: {
        loraName: trimmedName,
        strengthModel,
        strengthClip,
        triggerWords: triggers,
        autoInjectTriggers,
        ...(options.expectedLoraSha256 ? { expectedLoraSha256: options.expectedLoraSha256 } : {}),
        ...(options.sourceTrainingSessionId
          ? { sourceTrainingSessionId: options.sourceTrainingSessionId }
          : {}),
      },
      inputs: {
        ...(modelBlock ? { model_in: modelBlock.id } : {}),
        ...(lastLora ? { lora_in: lastLora.id } : {}),
      },
      ...(anchor.nextId ? { nextId: anchor.nextId } : {}),
    };
    blocks[anchor.id] = {
      ...anchor,
      nextId: targetBlockId,
    };
    blocks[targetBlockId] = newNode;
  }

  const nextWorkspace: ScratchWorkspaceAst = {
    ...workspace,
    blocks,
    updatedAt: new Date().toISOString(),
  };
  const compiled = compileWorkspaceAst(nextWorkspace);
  return {
    mounted: true,
    blockId: targetBlockId,
    workspace: nextWorkspace,
    compiled,
  };
}

/**
 * Multi-source LoRA hub (PROJECT_RULES.md §4.1 & ARCHITECTURE.md §6):
 * - 1500ms concurrent preflight connectivity probe with proxy alert & domestic-only fallback
 * - Multi-source adapters: ModelScope, LiblibAI, Civitai, HuggingFace (zero hardcoded fake catalogs)
 * - Per-candidate cryptographic confirmation tickets (UI manual confirmation mandatory)
 * - Strict `.safetensors`-only whitelist + binary header + SHA-256 + atomic `.part -> rename` into ComfyUI-Shared
 */
export class LoraHub {
  private readonly trendingCacheFilePath: string | undefined;
  private readonly trendingCacheTtlMs: number;
  private readonly trendingForceRefreshMinIntervalMs: number;
  private readonly trending = new Map<string, LoraTrendingFeedResult>();
  private readonly inFlightTrending = new Map<
    string,
    Promise<{ readonly metadata: LoraTrendingFeedResult; readonly fromCache: boolean }>
  >();
  private readonly lastTrendingForceRefreshAt = new Map<string, number>();
  private cacheWrites = Promise.resolve();
  private readonly settings: LoraHubSettingsView;
  private readonly extraRoots?:()=>readonly string[];
  private async roots(){
    const dirs=[path.resolve(await this.getActiveSharedDir(),'models','loras'),...this.extraRoots?.()??[]];
    const verified:string[]=[];
    for(const dir of new Set(dirs)){
      if(await resolveRealPathWithinRoot(path.parse(dir).root,dir,{requireFile:false}).catch(()=>null)){
        const real=await import('node:fs/promises').then(fs=>fs.realpath(dir));
        if(path.relative(dir,real)==='') verified.push(dir);
      }
    }
    return verified;
  }
  async inspectLocal(arch:ModelArch,q?:string,filename?:string,signal?:AbortSignal){
    return inspectLocal(await this.roots(),arch,q,filename,signal);
  }
  async localPreview(filename:string){
    for(const root of await this.roots()){
      const image=await preview(root,filename);
      if(image)return image;
    }
    return null;
  }
  private readonly resolveSharedDirFn?: () => Promise<string> | string;
  private readonly comfyClient?: Pick<ComfyClient, 'discoverModels'>;
  private readonly isBackendWarm: () => boolean;
  private readonly probeTimeoutMs: number;
  private readonly searchTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly readTimeoutMs: number;
  private readonly maxDownloadBytes: number;
  private readonly ticketTtlMs: number;
  private readonly staticEndpoints: LoraSourceEndpoints;
  private readonly injectedStaticEndpoints: Partial<LoraSourceEndpoints>;
  private readonly resolveEndpointsFn?: () => Promise<Partial<LoraSourceEndpoints>> | Partial<LoraSourceEndpoints>;
  private readonly fetchImpl?: typeof fetch;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly explicitAllowedOrigins: ReadonlySet<string>;
  private readonly explicitTrustedCredentials?: Partial<Record<'civitai' | 'huggingface', readonly string[]>>;
  private readonly fileOps?: AtomicReplaceFsOps;
  private readonly resolveEnvProxyFn?: (targetUrl?: string) => string | undefined;
  private readonly onDownloadProgress?: (event: LoraDownloadProgressPayload) => void;
  private readonly now: () => number;

  private readonly ticketsByToken = new Map<string, StoredConfirmationTicket>();
  private readonly candidatesById = new Map<string, LoraCandidateCard>();
  private lastProbe: ProxyProbeStatus | null = null;
  private lastSearch: LoraSearchResultPayload | null = null;

  constructor(options: LoraHubOptions) {
    this.trendingCacheFilePath = options.trendingCacheFilePath;
    this.trendingCacheTtlMs = options.trendingCacheTtlMs ?? 6 * 60 * 60_000;
    this.trendingForceRefreshMinIntervalMs = Math.max(
      0,
      options.trendingForceRefreshMinIntervalMs ?? 30_000,
    );
    this.settings = options.settings;
    this.extraRoots=options.extraRoots;
    if (options.resolveSharedDir) this.resolveSharedDirFn = options.resolveSharedDir;
    if (options.comfyClient) this.comfyClient = options.comfyClient;
    this.isBackendWarm = options.isBackendWarm ?? (() => false);
    this.probeTimeoutMs = Math.max(100, options.probeTimeoutMs ?? DEFAULT_PROXY_PROBE_TIMEOUT_MS);
    this.searchTimeoutMs = Math.max(500, options.searchTimeoutMs ?? DEFAULT_LORA_SEARCH_TIMEOUT_MS);
    this.downloadTimeoutMs = Math.max(
      100,
      options.downloadTimeoutMs ?? DEFAULT_LORA_DOWNLOAD_TIMEOUT_MS,
    );
    this.readTimeoutMs = Math.max(
      50,
      options.readTimeoutMs ?? Math.min(DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS, this.downloadTimeoutMs),
    );
    this.maxDownloadBytes = Math.max(
      1,
      options.maxDownloadBytes ?? DEFAULT_MAX_MODEL_DOWNLOAD_BYTES,
    );
    this.ticketTtlMs = Math.max(10_000, options.ticketTtlMs ?? DEFAULT_CONFIRMATION_TICKET_TTL_MS);
    this.injectedStaticEndpoints = { ...(options.endpoints ?? {}) };
    this.staticEndpoints = {
      ...DEFAULT_LORA_SOURCE_ENDPOINTS,
      ...this.injectedStaticEndpoints,
    };
    if (options.resolveEndpoints) this.resolveEndpointsFn = options.resolveEndpoints;
    if (options.fetchImpl) this.fetchImpl = options.fetchImpl;
    if (options.dnsLookup) this.dnsLookup = options.dnsLookup;
    const allowedSet = new Set<string>();
    for (const rawOrigin of options.allowedOutboundOrigins ?? []) {
      const normalized = extractOriginSafe(rawOrigin);
      if (normalized) allowedSet.add(normalized);
    }
    this.explicitAllowedOrigins = allowedSet;
    if (options.trustedCredentialOrigins) {
      this.explicitTrustedCredentials = options.trustedCredentialOrigins;
    }
    if (options.fileOps) this.fileOps = options.fileOps;
    if (options.resolveEnvProxy) this.resolveEnvProxyFn = options.resolveEnvProxy;
    if (options.onDownloadProgress) this.onDownloadProgress = options.onDownloadProgress;
    this.now = options.now ?? (() => Date.now());
  }

  private async getActiveEndpointsAndPolicy(): Promise<{
    readonly endpoints: LoraSourceEndpoints;
    readonly policy: OutboundPolicy;
    readonly trustedOrigins: Readonly<Record<'civitai' | 'huggingface', ReadonlySet<string>>>;
  }> {
    const dynamicInjected = this.resolveEndpointsFn ? await this.resolveEndpointsFn() : {};
    const endpoints: LoraSourceEndpoints = {
      ...this.staticEndpoints,
      ...dynamicInjected,
    };

    const allowedOrigins = new Set<string>(this.explicitAllowedOrigins);
    const collectInjectedOrigins = (partial: Partial<LoraSourceEndpoints>) => {
      for (const value of Object.values(partial)) {
        const origin = extractOriginSafe(value);
        if (origin) allowedOrigins.add(origin);
      }
    };
    collectInjectedOrigins(this.injectedStaticEndpoints);
    collectInjectedOrigins(dynamicInjected);

    const buildTrustedSet = (
      source: 'civitai' | 'huggingface',
      probeKey: keyof LoraSourceEndpoints,
      searchKey: keyof LoraSourceEndpoints,
    ): ReadonlySet<string> => {
      const explicit = this.explicitTrustedCredentials?.[source];
      if (explicit) {
        const set = new Set<string>();
        for (const item of explicit) {
          const orig = extractOriginSafe(item);
          if (orig) set.add(orig);
        }
        return set;
      }
      const set = new Set<string>(DEFAULT_TRUSTED_LORA_CREDENTIAL_ORIGINS[source]);
      for (const injected of [
        this.injectedStaticEndpoints[probeKey],
        this.injectedStaticEndpoints[searchKey],
        dynamicInjected[probeKey],
        dynamicInjected[searchKey],
      ]) {
        const orig = extractOriginSafe(injected);
        if (orig) set.add(orig);
      }
      return set;
    };

    return {
      endpoints,
      policy: {
        allowedOrigins,
        ...(this.dnsLookup ? { dnsLookup: this.dnsLookup } : {}),
      },
      trustedOrigins: {
        civitai: buildTrustedSet('civitai', 'civitaiProbeUrl', 'civitaiSearchUrl'),
        huggingface: buildTrustedSet('huggingface', 'huggingfaceProbeUrl', 'huggingfaceSearchUrl'),
      },
    };
  }

  private async getActiveSharedDir(): Promise<string> {
    if (this.resolveSharedDirFn) {
      return await this.resolveSharedDirFn();
    }
    return this.settings.comfySharedDir;
  }

  getLastProbe(): ProxyProbeStatus | null {
    return this.lastProbe;
  }

  getLastSearch(): LoraSearchResultPayload | null {
    return this.lastSearch;
  }

  getCandidate(candidateId: string): LoraCandidateCard | undefined {
    return this.candidatesById.get(candidateId);
  }

  private getProxyForSource(source: LoraSourceId, targetUrl?: string): string | undefined {
    if (getLoraSourceRegion(source) === 'domestic') {
      return undefined;
    }
    if (targetUrl) {
      try {
        const host = new URL(targetUrl).hostname;
        if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
          return undefined;
        }
      } catch {
        // ignore URL parse error
      }
    }
    const raw = this.settings.proxyUrl.trim();
    if (raw.length > 0) return raw;
    return this.resolveEnvProxyFn?.(targetUrl);
  }

  /**
   * R1-02: Per-hop origin-scoped credential selection.
   * Never attaches Civitai/HF credentials based solely on candidate source tag;
   * strictly checks the actual destination `hopUrl.origin` against the trusted origin whitelist!
   */
  private buildHeadersForHop(
    source: LoraSourceId,
    hopUrl: URL,
    accept: string,
    trustedOrigins: Readonly<Record<'civitai' | 'huggingface', ReadonlySet<string>>>,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) dsh-plugin-comfy-scratch/0.4.0',
      accept,
    };
    if (
      source === 'civitai' &&
      this.settings.civitaiApiKey.trim() &&
      trustedOrigins.civitai.has(hopUrl.origin)
    ) {
      headers.authorization = `Bearer ${this.settings.civitaiApiKey.trim()}`;
    } else if (
      source === 'huggingface' &&
      this.settings.hfToken.trim() &&
      trustedOrigins.huggingface.has(hopUrl.origin)
    ) {
      headers.authorization = `Bearer ${this.settings.hfToken.trim()}`;
    }
    return headers;
  }

  private async probeSingleSource(
    source: LoraSourceId,
    url: string,
    policy: OutboundPolicy,
    trustedOrigins: Readonly<Record<'civitai' | 'huggingface', ReadonlySet<string>>>,
    signal?: AbortSignal,
  ): Promise<LoraSourceProbeDetail> {
    const region = getLoraSourceRegion(source);
    const proxyUrl = this.getProxyForSource(source, url);
    const started = this.now();

    try {
      const resp = await performSafeHttpRequest({
        url,
        method: 'HEAD',
        resolveHeaders: (hopUrl) =>
          this.buildHeadersForHop(source, hopUrl, 'application/json', trustedOrigins),
        ...(proxyUrl ? { proxyUrl } : {}),
        timeoutMs: this.probeTimeoutMs,
        ...(signal ? { signal } : {}),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy,
      });
      resp.bodyStream.destroy();
      resp.dispose();
      const latencyMs = Math.max(0, this.now() - started);
      // Any non-5xx HTTP status proves TLS + network path is open (even 401/403/405).
      const reachable = resp.status > 0 && resp.status < 500;
      return {
        source,
        region,
        reachable,
        latencyMs,
        viaProxy: Boolean(proxyUrl),
        statusCode: resp.status,
        ...(!reachable ? { error: `HTTP ${resp.status}` } : {}),
      };
    } catch (err) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const latencyMs = Math.max(0, this.now() - started);
      return {
        source,
        region,
        reachable: false,
        latencyMs,
        viaProxy: Boolean(proxyUrl),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * 1500ms concurrent preflight connectivity probe across ModelScope, LiblibAI, Civitai, HuggingFace.
   * Never stalls 30s when overseas endpoints are blocked; emits clear proxy alert + domestic fallback flag.
   */
  async probeConnectivity(options?: {
    readonly domesticOnly?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ProxyProbeStatus> {
    throwIfAborted(options?.signal);
    const domesticOnly = options?.domesticOnly === true;
    const explicitProxy = this.settings.proxyUrl.trim();
    const { endpoints, policy, trustedOrigins } = await this.getActiveEndpointsAndPolicy();
    const envProxy = explicitProxy
      ? undefined
      : this.resolveEnvProxyFn?.(endpoints.huggingfaceProbeUrl) ??
        this.resolveEnvProxyFn?.(endpoints.civitaiProbeUrl);
    const proxyConfigured = explicitProxy.length > 0 || Boolean(envProxy);

    const probeTargets: Array<{ source: LoraSourceId; url: string }> = [
      { source: 'modelscope', url: endpoints.modelscopeProbeUrl },
      { source: 'liblib', url: endpoints.liblibProbeUrl },
    ];
    if (!domesticOnly) {
      probeTargets.push(
        { source: 'civitai', url: endpoints.civitaiProbeUrl },
        { source: 'huggingface', url: endpoints.huggingfaceProbeUrl },
      );
    }

    const sources = await Promise.all(
      probeTargets.map((target) =>
        this.probeSingleSource(target.source, target.url, policy, trustedOrigins, options?.signal),
      ),
    );

    const domesticReachable = sources.some((s) => s.region === 'domestic' && s.reachable);
    const overseasReachable = domesticOnly
      ? false
      : sources.some((s) => s.region === 'overseas' && s.reachable);
    const requiresProxyNotice = !domesticOnly && !overseasReachable;

    const noticeZh = requiresProxyNotice
      ? proxyConfigured
        ? `已检测到代理配置但 ${this.probeTimeoutMs}ms 内未能连通 Civitai / HuggingFace，请检查代理服务状态，或一键切换「仅搜国内源（ModelScope / LiblibAI）」。`
        : `连接 Civitai / HuggingFace 需要开启代理（${this.probeTimeoutMs}ms 探测未连通，可开启系统代理或填入 proxyUrl），或一键切换「仅搜国内源（ModelScope / LiblibAI）」。`
      : undefined;

    const status: ProxyProbeStatus = {
      probedAt: new Date(this.now()).toISOString(),
      domesticReachable,
      overseasReachable,
      requiresProxyNotice,
      domesticOnlyFallbackAvailable: true,
      timeoutMs: this.probeTimeoutMs,
      proxyConfigured,
      sources,
      ...(noticeZh ? { noticeZh } : {}),
    };

    this.lastProbe = status;
    return status;
  }

  private async scanLocalLorasWithStats(
    query: string,
    arch: ModelArch,
  ): Promise<{ readonly matches: string[]; readonly localScan: LoraLocalScanStats }> {
    const sharedDir = await this.getActiveSharedDir();
    const lorasDir = path.join(sharedDir, 'models', 'loras');
    let lorasDirExists = false;
    try {
      const st = await stat(lorasDir);
      lorasDirExists = st.isDirectory();
    } catch {
      lorasDirExists = false;
    }

    const catalog = this.comfyClient
      ? await this.comfyClient.discoverModels(sharedDir, {
          queryObjectInfo: this.isBackendWarm(),
        })
      : await scanSharedModelsDir(sharedDir);

    const safetensorsOnly = catalog.loras.filter((name) =>
      name.toLowerCase().endsWith(ALLOWED_LORA_EXTENSION),
    );

    const needle = query.trim().toLowerCase();
    const STOP_TOKENS = new Set(['lora', 'loras', 'model', 'models', 'safetensors']);
    const tokens = needle
      .split(/[\s,，、·/|]+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0 && !STOP_TOKENS.has(t));

    const matches = safetensorsOnly.filter((name) => {
      const lower = name.toLowerCase();
      if (
        arch !== 'universal' &&
        !lower.includes(arch) &&
        (lower.includes('flux') || lower.includes('krea2') || lower.includes('illustrious'))
      ) {
        return false;
      }
      if (!needle || tokens.length === 0) return true;
      if (lower.includes(needle)) return true;
      return tokens.some((tok) => lower.includes(tok));
    });

    return {
      matches,
      localScan: {
        sharedDir: catalog.sharedRoot,
        lorasDir,
        directoryExists: catalog.directoryExists,
        lorasDirExists,
        totalSafetensorsFiles: safetensorsOnly.length,
        matchedCount: matches.length,
      },
    };
  }

  private async hydrateModelScopeLiveItems(
    json: unknown,
    modelscopeSearchUrl: string,
    policy: OutboundPolicy,
    trustedOrigins: Readonly<Record<'civitai' | 'huggingface', ReadonlySet<string>>>,
    requestedArch: ModelArch,
    limit: number,
    signal?: AbortSignal,
  ): Promise<LoraCandidateCard[]> {
    const rawEntries = extractRawDomesticModelEntries(json);
    const msOrigin = extractOriginSafe(modelscopeSearchUrl) ?? 'https://www.modelscope.cn';
    const pendingModels: Array<{ owner: string; repoName: string; item: Record<string, unknown> }> = [];

    for (const rawEntry of rawEntries) {
      if (pendingModels.length >= Math.min(limit, 6)) break;
      const item = asRecord(rawEntry);
      const owner = typeof item.Path === 'string' ? item.Path.trim() : '';
      const repoName = typeof item.Name === 'string' ? item.Name.trim() : '';
      const hasDirectUrl = Boolean(
        item.downloadUrl ?? item.DownloadUrl ?? item.safetensorsUrl ?? item.fileUrl,
      );
      if (owner && repoName && !hasDirectUrl) {
        pendingModels.push({ owner, repoName, item });
      }
    }
    if (pendingModels.length === 0) return [];

    const hydratedItems: Array<Record<string, unknown>> = [];
    await Promise.all(
      pendingModels.map(async ({ owner, repoName, item }) => {
        try {
          const filesUrl = `${msOrigin}/api/v1/models/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/repo/files?Root=&Revision=master`;
          const filesResp = await performSafeHttpRequest({
            url: filesUrl,
            method: 'GET',
            resolveHeaders: (hopUrl) =>
              this.buildHeadersForHop('modelscope', hopUrl, 'application/json', trustedOrigins),
            timeoutMs: Math.min(this.searchTimeoutMs, 4_500),
            ...(signal ? { signal } : {}),
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
            policy,
          });
          if (filesResp.status < 200 || filesResp.status >= 300) {
            filesResp.bodyStream.destroy();
            filesResp.dispose();
            return;
          }
          const filesBuf = await readSafeStreamToBuffer(filesResp, 2 * 1024 * 1024, {
            totalTimeoutMs: Math.min(this.searchTimeoutMs, 4_500),
            ...(signal ? { signal } : {}),
          });
          const filesJson = asRecord(JSON.parse(filesBuf.toString('utf8')) as unknown);
          const filesData = asRecord(filesJson.Data ?? filesJson.data);
          const filesArr = Array.isArray(filesData.Files) ? filesData.Files : [];
          const sfEntry = filesArr
            .map((f) => asRecord(f))
            .find((f) => {
              const name = typeof f.Name === 'string' ? f.Name.trim() : '';
              const fType = typeof f.Type === 'string' ? f.Type.toLowerCase() : 'blob';
              return fType === 'blob' && name.toLowerCase().endsWith('.safetensors');
            });
          if (!sfEntry) return;

          const fileRelPath = String(sfEntry.Path ?? sfEntry.Name ?? '').trim();
          const fileName = String(sfEntry.Name ?? extractFilenameFromUrl(fileRelPath)).trim();
          if (!fileRelPath || !fileName) return;

          const encodedFilePath = fileRelPath
            .split('/')
            .filter(Boolean)
            .map((seg) => encodeURIComponent(seg))
            .join('/');
          const downloadUrl = `${msOrigin}/models/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/resolve/master/${encodedFilePath}`;

          let aigcSubFoundation = '';
          let aigcTriggers: unknown;
          if (typeof item.AigcAttributes === 'string' && item.AigcAttributes.trim().startsWith('{')) {
            try {
              const parsedAttr = asRecord(JSON.parse(item.AigcAttributes) as unknown);
              if (typeof parsedAttr.SubVisionFoundation === 'string') {
                aigcSubFoundation = parsedAttr.SubVisionFoundation;
              }
              aigcTriggers = parsedAttr.TriggerWords ?? parsedAttr.triggerWords ?? parsedAttr.trigger_words;
            } catch {
              // ignore malformed AigcAttributes JSON
            }
          }

          const baseModelParts: string[] = [];
          if (Array.isArray(item.BaseModel)) {
            baseModelParts.push(...item.BaseModel.map(String));
          } else if (typeof item.BaseModel === 'string') {
            baseModelParts.push(item.BaseModel);
          }
          if (aigcSubFoundation) baseModelParts.push(aigcSubFoundation);

          const coverImages = Array.isArray(item.CoverImages) ? item.CoverImages : [];
          const firstCover =
            typeof coverImages[0] === 'string'
              ? coverImages[0]
              : typeof asRecord(coverImages[0]).url === 'string'
                ? String(asRecord(coverImages[0]).url)
                : '';

          hydratedItems.push({
            id: `${owner}/${repoName}`,
            title: String(item.ChineseName || item.Name || repoName).trim(),
            downloadUrl,
            filename: fileName,
            sizeBytes: typeof sfEntry.Size === 'number' ? sfEntry.Size : 0,
            ...(typeof sfEntry.Sha256 === 'string' ? { sha256: sfEntry.Sha256 } : {}),
            baseModel: baseModelParts.join(' ').trim() || undefined,
            triggerWords: item.TriggerWords ?? aigcTriggers,
            coverUrl: (firstCover || String(item.Avatar ?? '')).trim(),
            author: String(item.CreatedBy ?? owner).trim(),
            homepageUrl: `${msOrigin}/models/${owner}/${repoName}`,
          });
        } catch (err) {
          if (isAbortError(err) && signal?.aborted) throw err;
        }
      }),
    );

    return parseGenericOrDomesticItems('modelscope', { items: hydratedItems }, requestedArch, limit);
  }

  private async querySource(
    source: LoraSourceId,
    endpoints: LoraSourceEndpoints,
    policy: OutboundPolicy,
    trustedOrigins: Readonly<Record<'civitai' | 'huggingface', ReadonlySet<string>>>,
    query: string,
    arch: ModelArch,
    limit: number,
    signal?: AbortSignal,
    trending = false,
  ): Promise<LoraCandidateCard[]> {
    const effectiveQuery =
      trending ? query : query.trim() || (arch === 'flux' ? 'flux' : arch === 'krea2' ? 'krea2' : arch === 'illustrious' ? 'illustrious' : 'lora');

    let url: string;
    let useModelScopePut = false;
    switch (source) {
      case 'modelscope':
        useModelScopePut = /\/api\/v1\/dolphin\/models\/?$/i.test(endpoints.modelscopeSearchUrl);
        url = useModelScopePut
          ? endpoints.modelscopeSearchUrl
          : buildSearchUrl(endpoints.modelscopeSearchUrl, {
              Name: effectiveQuery,
              PageSize: String(limit),
              PageNumber: '1',
              ...(arch !== 'universal' ? { Arch: arch } : {}),
            });
        break;
      case 'liblib':
        url = buildSearchUrl(endpoints.liblibSearchUrl, {
          keyword: effectiveQuery,
          pageSize: String(limit),
          modelType: 'LORA',
          ...(arch !== 'universal' ? { arch } : {}),
        });
        break;
      case 'civitai':
        url = buildSearchUrl(endpoints.civitaiSearchUrl, {
          types: 'LORA',
          ...(trending ? { sort: 'Most Downloaded', period: 'Week' } : {}),
          query: effectiveQuery,
          limit: String(limit),
        });
        break;
      case 'huggingface':
        url = buildSearchUrl(endpoints.huggingfaceSearchUrl, {
          search: effectiveQuery,
          filter: 'lora',
          ...(trending ? { sort: 'trendingScore', direction: '-1' } : {}),
          full: 'true',
          limit: String(limit),
        });
        break;
    }

    const proxyUrl = this.getProxyForSource(source, url);
    let resp = await performSafeHttpRequest({
      url,
      method: useModelScopePut ? 'PUT' : 'GET',
      resolveHeaders: (hopUrl) => {
        const base = this.buildHeadersForHop(source, hopUrl, 'application/json', trustedOrigins);
        return useModelScopePut ? { ...base, 'content-type': 'application/json' } : base;
      },
      ...(useModelScopePut
        ? {
            body: JSON.stringify({
              PageSize: limit,
              PageNumber: 1,
              SortBy: 'Default',
              Name: effectiveQuery,
              SingleCriterion: [
                { category: 'aigc_type', predicate: 'contains', values: ['Lora'] },
              ],
            }),
          }
        : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      timeoutMs: this.searchTimeoutMs,
      ...(signal ? { signal } : {}),
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      policy,
    });

    // Backward-compatible fallback if an injected test mock mounted /api/v1/dolphin/models as GET-only
    if (useModelScopePut && (resp.status === 404 || resp.status === 405)) {
      resp.bodyStream.destroy();
      resp.dispose();
      const fallbackGetUrl = buildSearchUrl(endpoints.modelscopeSearchUrl, {
        Name: effectiveQuery,
        PageSize: String(limit),
        PageNumber: '1',
        ...(arch !== 'universal' ? { Arch: arch } : {}),
      });
      resp = await performSafeHttpRequest({
        url: fallbackGetUrl,
        method: 'GET',
        resolveHeaders: (hopUrl) =>
          this.buildHeadersForHop(source, hopUrl, 'application/json', trustedOrigins),
        ...(proxyUrl ? { proxyUrl } : {}),
        timeoutMs: this.searchTimeoutMs,
        ...(signal ? { signal } : {}),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy,
      });
    }

    if (resp.status < 200 || resp.status >= 300) {
      resp.bodyStream.destroy();
      resp.dispose();
      throw new Error(`HTTP ${resp.status}`);
    }

    const buf = await readSafeStreamToBuffer(resp, 4 * 1024 * 1024, {
      totalTimeoutMs: this.searchTimeoutMs,
      ...(signal ? { signal } : {}),
    });
    const json = JSON.parse(buf.toString('utf8')) as unknown;
    assertUpstreamApiPayloadOk(json);

    switch (source) {
      case 'modelscope': {
        const direct = parseGenericOrDomesticItems('modelscope', json, arch, limit);
        if (direct.length > 0) return direct;
        return await this.hydrateModelScopeLiveItems(
          json,
          endpoints.modelscopeSearchUrl,
          policy,
          trustedOrigins,
          arch,
          limit,
          signal,
        );
      }
      case 'liblib':
        return parseGenericOrDomesticItems('liblib', json, arch, limit);
      case 'civitai':
        return parseCivitaiItems(json, arch, limit);
      case 'huggingface':
        return parseHuggingFaceItems(json, arch, limit, endpoints.huggingfaceSearchUrl);
    }
  }

  private async readValidCachedTrendingFeed(
    key: string,
    arch: ModelArch,
    category: LoraTrendingCategory,
    signal?: AbortSignal,
  ): Promise<LoraTrendingFeedResult | null> {
    const file = this.trendingCacheFilePath;
    let cached = this.trending.get(key);
    try {
      if (!cached && file) cached = JSON.parse(await readFile(file, 'utf8'))[key];
      if (
        cached &&
        Date.parse(cached.expiresAt) > this.now() &&
        cached.arch === arch &&
        cached.category === category &&
        Array.isArray(cached.candidates) &&
        cached.candidates.every((card) => isSafetensorsUrlOrName(card.downloadUrl, card.filename))
      ) {
        this.trending.set(key, cached);
        throwIfAborted(signal);
        return cached;
      }
    } catch {
      throwIfAborted(signal);
    }
    return null;
  }

  private async awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    throwIfAborted(signal);
    if (!signal) return await promise;
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(createAbortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  async getTrendingFeed(options: {
    readonly arch?: ModelArch; readonly category?: LoraTrendingCategory;
    readonly domesticOnly?: boolean; readonly forceRefresh?: boolean; readonly signal?: AbortSignal;
  } = {}): Promise<LoraTrendingFeedResult> {
    throwIfAborted(options.signal);
    const arch = options.arch ?? 'universal';
    const category = options.category ?? 'all';
    const domesticOnly = options.domesticOnly === true;
    const file = this.trendingCacheFilePath;
    const { endpoints } = await this.getActiveEndpointsAndPolicy();
    const scope = createHash('sha256').update(JSON.stringify(endpoints)).digest('hex');
    const key = [scope, this.settings.simulatorMode, arch, category, domesticOnly].join(':');

    const signCached = (metadata: LoraTrendingFeedResult, fromCache: boolean): LoraTrendingFeedResult => ({
      ...metadata,
      fromCache,
      candidates: metadata.candidates.map((card) => this.issueConfirmationTicket(card)),
    });

    // W3-10 / W3R-12: Coalesce ALL concurrent requests sharing the same trending scope
    // (including cold-cache normal reads and mid-flight caller-1 aborts!).
    const existingInFlight = this.inFlightTrending.get(key);
    if (existingInFlight) {
      const shared = await this.awaitWithSignal(existingInFlight, options.signal);
      throwIfAborted(options.signal);
      return signCached(shared.metadata, shared.fromCache);
    }

    const bypassCache = options.forceRefresh === true;
    const lastForcedAt = this.lastTrendingForceRefreshAt.get(key);
    const inForceCooldown =
      bypassCache &&
      lastForcedAt !== undefined &&
      this.trendingForceRefreshMinIntervalMs > 0 &&
      this.now() - lastForcedAt < this.trendingForceRefreshMinIntervalMs;

    if (bypassCache && !inForceCooldown) {
      // Record cooldown timestamp BEFORE upstream fetch so failed/empty refreshes also enforce cooldown (W3R-12)
      this.lastTrendingForceRefreshAt.set(key, this.now());
    }

    // Register shared task SYNCHRONOUSLY before any async cache read or upstream call,
    // and decouple its lifetime from individual caller AbortSignals!
    const sharedTask = (async (): Promise<{
      readonly metadata: LoraTrendingFeedResult;
      readonly fromCache: boolean;
    }> => {
      if (!bypassCache || inForceCooldown) {
        const cached = await this.readValidCachedTrendingFeed(key, arch, category);
        if (cached) {
          return { metadata: cached, fromCache: true };
        }
        if (inForceCooldown) {
          throw new LoraHubError(
            'E_LORA_TRENDING_COOLDOWN',
            429,
            '热门榜单刷新过于频繁，当前处于冷却保护窗口，请稍后再试。',
          );
        }
      }

      const result = await this.searchSources(
        {
          arch,
          domesticOnly,
          query: category === 'all' ? '' : category,
        },
        true,
      );
      const now = this.now();
      const filteredCards = result.candidates.filter(
        (card) =>
          !card.incompatibleBase &&
          (arch === 'universal' || card.arch === 'universal' || card.arch === arch),
      );
      const strippedCards = filteredCards.map(
        ({ confirmationToken: _tok, ticketExpiresAt: _exp, ...card }) => card,
      );
      const metadata: LoraTrendingFeedResult = {
        candidates: strippedCards,
        arch,
        category,
        fromCache: false,
        cachedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + this.trendingCacheTtlMs).toISOString(),
        searchedSources: result.searchedSources,
        proxyRequiredNotice: result.proxyProbe.requiresProxyNotice,
        sourceErrors: Object.fromEntries(result.sourceErrors.map((e) => [e.source, e.message])),
      };
      if (result.searchedSources.length) {
        this.trending.set(key, metadata);
        if (file) {
          this.cacheWrites = this.cacheWrites.then(async () => {
            const temp = file + '.tmp-' + randomBytes(12).toString('hex');
            try {
              let entries: Record<string, LoraTrendingFeedResult> = {};
              try { entries = JSON.parse(await readFile(file, 'utf8')) ?? {}; } catch { /* first write */ }
              for (const [id, entry] of Object.entries(entries)) {
                if (!(Date.parse(entry.expiresAt) > now)) delete entries[id];
              }
              entries[key] = metadata;
              await mkdir(path.dirname(file), { recursive: true });
              await writeFile(temp, JSON.stringify(entries));
              await rename(temp, file);
            } catch { await rm(temp, { force: true }).catch(() => {}); }
          });
          await this.cacheWrites;
        }
      }
      return { metadata, fromCache: false };
    })();

    this.inFlightTrending.set(key, sharedTask);
    // Remove from inFlightTrending ONLY when the underlying sharedTask itself settles (NEVER on caller abort!)
    void sharedTask.then(
      () => {
        if (this.inFlightTrending.get(key) === sharedTask) {
          this.inFlightTrending.delete(key);
        }
      },
      () => {
        if (this.inFlightTrending.get(key) === sharedTask) {
          this.inFlightTrending.delete(key);
        }
      },
    );

    const shared = await this.awaitWithSignal(sharedTask, options.signal);
    throwIfAborted(options.signal);
    return signCached(shared.metadata, shared.fromCache);
  }

  private issueConfirmationTicket(candidate: LoraCandidateCard): LoraCandidateCard {
    const nowMs = this.now();
    const expiresAtMs = nowMs + this.ticketTtlMs;
    const token = `lora_cfm_${randomBytes(18).toString('base64url')}`;
    const filename = assertSafetensorsFilename(
      candidate.filename || extractFilenameFromUrl(candidate.downloadUrl),
    );

    const enriched: LoraCandidateCard = {
      ...candidate,
      filename,
      fileExtension: '.safetensors',
      confirmationRequired: true,
      confirmationToken: token,
      ticketExpiresAt: new Date(expiresAtMs).toISOString(),
      downloadState: 'pending_confirmation',
    };

    // Prune expired / overflow tickets
    if (this.ticketsByToken.size >= MAX_TICKETS) {
      for (const [k, ticket] of this.ticketsByToken.entries()) {
        if (!ticket.inFlight && (ticket.expiresAtMs <= nowMs || this.ticketsByToken.size >= MAX_TICKETS)) {
          this.ticketsByToken.delete(k);
        }
      }
    }

    this.ticketsByToken.set(token, {
      confirmationToken: token,
      candidate: enriched,
      filename,
      issuedAtMs: nowMs,
      expiresAtMs,
      inFlight: false,
    });
    this.candidatesById.set(enriched.candidateId, enriched);
    return enriched;
  }

  /**
   * Runs 1500ms preflight connectivity probe + concurrent multi-source search + local scan.
   * All returned remote candidates are strictly `.safetensors` in `pending_confirmation` state
   * with fresh UI confirmation tickets. Never initiates any download.
   */
  async search(options: LoraSearchOptions): Promise<LoraSearchResultPayload> {
    return this.searchSources(options, false);
  }

  private async searchSources(options: LoraSearchOptions, trending: boolean): Promise<LoraSearchResultPayload> {
    throwIfAborted(options.signal);
    const query = options.query.trim();
    const arch: ModelArch = options.arch ?? 'universal';
    const domesticOnly = options.domesticOnly === true;
    const limitPerSource = Math.max(1, Math.min(20, options.limitPerSource ?? 8));

    const [{ matches: localMatches, localScan }, proxyProbe] = await Promise.all([
      this.scanLocalLorasWithStats(query, arch),
      this.probeConnectivity({
        domesticOnly,
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    ]);
    throwIfAborted(options.signal);

    // Only query reachable sources so blocked overseas endpoints never cause a 30s stall
    const probeMap = new Map((proxyProbe.sources ?? []).map((s) => [s.source, s]));
    const activeSources: LoraSourceId[] = [];
    const sourceErrors: LoraSearchSourceError[] = [];

    for (const src of DOMESTIC_LORA_SOURCES) {
      const detail = probeMap.get(src);
      if (!detail || detail.reachable) {
        activeSources.push(src);
      } else {
        sourceErrors.push({
          source: src,
          message: `preflight probe unreachable: ${detail.error ?? 'connection failed'}`,
        });
      }
    }
    if (!domesticOnly) {
      for (const src of OVERSEAS_LORA_SOURCES) {
        const detail = probeMap.get(src);
        if (detail?.reachable) {
          activeSources.push(src);
        } else if (detail) {
          sourceErrors.push({
            source: src,
            message: `preflight probe unreachable: ${detail.error ?? 'connection failed'}${!proxyProbe.proxyConfigured ? ' (no proxyUrl or HTTPS_PROXY configured)' : ''}`,
          });
        }
      }
    }

    const collected: LoraCandidateCard[] = [];
    const succeededSet = new Set<LoraSourceId>();

    const { endpoints, policy, trustedOrigins } = await this.getActiveEndpointsAndPolicy();
    await Promise.all(
      activeSources.map(async (source) => {
        try {
          const seen = new Set<string>();
          // Wave 2A P2-3: domestic sources index Chinese titles, so trending tabs also query 角色 / 画风
          const aliases = expandCharacterSearchAliases(query);
          const zhTrendingAlias = trending && getLoraSourceRegion(source) === 'domestic' &&
            Object.hasOwn(TRENDING_CATEGORY_ZH_ALIASES, query) ? TRENDING_CATEGORY_ZH_ALIASES[query] : undefined;
          for (const alias of zhTrendingAlias && !aliases.includes(zhTrendingAlias)
            ? [...aliases, zhTrendingAlias] : aliases) {
            const items = await this.querySource(source, endpoints, policy, trustedOrigins, alias,
              arch, limitPerSource, options.signal, trending);
            succeededSet.add(source);
            for (const item of items) {
              if (seen.has(item.candidateId) || seen.size >= limitPerSource) continue;
              seen.add(item.candidateId);
              collected.push(this.issueConfirmationTicket(item));
            }
          }
        } catch (err) {
          if (isAbortError(err) && options.signal?.aborted) {
            throw err;
          }
          sourceErrors.push({
            source,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );

    const succeededSources = activeSources.filter((src) => succeededSet.has(src));

    // Sort compatible candidates first, then domestic sources for faster download UX
    const sortedCandidates = [...collected].sort((a, b) => {
      const incompatDiff = Number(Boolean(a.incompatibleBase)) - Number(Boolean(b.incompatibleBase));
      if (incompatDiff !== 0) return incompatDiff;
      const domesticDiff =
        Number(getLoraSourceRegion(a.source) === 'overseas') -
        Number(getLoraSourceRegion(b.source) === 'overseas');
      if (domesticDiff !== 0) return domesticDiff;
      return trending ? 0 : a.title.localeCompare(b.title);
    });

    let remoteStatus: LoraRemoteSearchStatus;
    if (succeededSources.length <= 0) {
      remoteStatus = 'UNREACHABLE';
    } else if (sortedCandidates.length > 0) {
      remoteStatus = sourceErrors.length > 0 ? 'PARTIAL_ERROR' : 'OK';
    } else {
      remoteStatus = sourceErrors.length > 0 ? 'PARTIAL_ERROR' : 'NO_MATCH';
    }

    const backendMode: 'rx9070xt_twin' | 'real_comfyui' =
      this.settings.simulatorMode === 'rx9070xt_twin' ? 'rx9070xt_twin' : 'real_comfyui';

    const result: LoraSearchResultPayload = {
      query,
      arch,
      domesticOnly,
      searchedSources: succeededSources,
      localMatches,
      candidates: sortedCandidates,
      proxyProbe,
      sourceErrors,
      searchedAt: new Date(this.now()).toISOString(),
      remoteStatus,
      backendMode,
      localScan,
      ...(options.origin ? { origin: options.origin } : {}),
    };

    this.lastSearch = result;
    return result;
  }

  /**
   * Strips cryptographic `confirmationToken` fields before returning candidate summaries to LLM
   * Agent Tools so only the authenticated human UI can authorize a download.
   */
  sanitizeCandidatesForAgent(candidates: readonly LoraCandidateCard[]): Array<Record<string, unknown>> {
    return candidates.map((c) => ({
      candidateId: c.candidateId,
      title: c.title,
      source: c.source,
      arch: c.arch,
      baseModelLabel: c.baseModelLabel ?? c.arch,
      incompatibleBase: c.incompatibleBase === true,
      triggerWords: [...c.triggerWords],
      sizeBytes: c.sizeBytes,
      fileExtension: c.fileExtension,
      confirmationRequired: true,
    }));
  }

  /**
   * Fetches cover image bytes strictly for an already-registered candidateId with:
   * - Outbound IP/DNS SSRF isolation (R1-03)
   * - Strict raster-only magic-byte validation rejecting SVG/XML/HTML active content (R1-04)
   */
  async fetchCandidateCover(
    candidateId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly bytes: Buffer; readonly contentType: string } | null> {
    const candidate = this.candidatesById.get(candidateId);
    if (!candidate || !candidate.coverUrl) return null;
    const coverUrl = candidate.coverUrl.trim();
    if (!/^https?:\/\//i.test(coverUrl)) return null;

    const { policy } = await this.getActiveEndpointsAndPolicy();
    const proxyUrl = this.getProxyForSource(candidate.source, coverUrl);
    const coverTimeoutMs = Math.max(this.probeTimeoutMs, 4_000);

    let resp;
    try {
      resp = await performSafeHttpRequest({
        url: coverUrl,
        method: 'GET',
        headers: {
          'user-agent': 'dsh-plugin-comfy-scratch/0.4.0',
          accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.8',
        },
        ...(proxyUrl ? { proxyUrl } : {}),
        timeoutMs: coverTimeoutMs,
        ...(signal ? { signal } : {}),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy,
      });
    } catch (err) {
      if (err instanceof OutboundAddressBlockedError) {
        throw new LoraHubError('E_LORA_OUTBOUND_BLOCKED', 403, err.message);
      }
      throw err;
    }

    if (resp.status < 200 || resp.status >= 300) {
      resp.bodyStream.destroy();
      resp.dispose();
      return null;
    }

    const rawMime = (resp.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (rawMime && (!ALLOWED_COVER_MIME_PREFIXES.has(rawMime) || rawMime.includes('svg'))) {
      resp.bodyStream.destroy();
      resp.dispose();
      throw new LoraHubError(
        'E_LORA_UNSUPPORTED_MEDIA',
        415,
        `封面图响应类型不受支持（${rawMime}），仅允许静态栅格图像并禁止 SVG/主动文档。`,
      );
    }

    const bytes = await readSafeStreamToBuffer(resp, 5 * 1024 * 1024, {
      totalTimeoutMs: coverTimeoutMs,
      idleReadTimeoutMs: coverTimeoutMs,
      ...(signal ? { signal } : {}),
    });

    const sniffed = sniffSafeRasterImage(bytes);
    if (!sniffed) {
      throw new LoraHubError(
        'E_LORA_UNSUPPORTED_MEDIA',
        415,
        '封面图未通过 PNG/JPEG/WebP/GIF/AVIF 栅格魔数校验，已拦截 SVG 或伪装主动文档。',
      );
    }

    return { bytes, contentType: sniffed.mime };
  }

  /**
   * Executes user-confirmed `.safetensors` download with:
   * - Synchronous `inFlight` lock BEFORE first `await` (R1-13)
   * - Per-hop origin-scoped credential whitelist & SSRF isolation (R1-02, R1-03)
   * - Streaming write to exclusive `.part` with byte cap + total & idle read timeout (R1-16)
   * - Strict safetensors dtype/shape/interval verification (R1-20) & `.bak` rollback commit (R1-18)
   */
  async downloadConfirmedCandidate(
    request: LoraDownloadConfirmRequest,
  ): Promise<
    Omit<LoraDownloadResultPayload, 'mountedToCanvas' | 'mountedBlockId' | 'mountRejectedReasonZh' | 'workspace' | 'compiled'> & {
      readonly candidate: LoraCandidateCard;
    }
  > {
    throwIfAborted(request.signal);

    if (request.userConfirmed !== true) {
      throw new LoraHubError(
        'E_LORA_CONFIRMATION_REQUIRED',
        403,
        '严禁静默下载：必须经用户在封面确认抽屉中显式点击确认后才可下载 LoRA。',
      );
    }

    const token = typeof request.confirmationToken === 'string' ? request.confirmationToken.trim() : '';
    const ticket = token ? this.ticketsByToken.get(token) : undefined;
    if (!ticket || ticket.candidate.candidateId !== request.candidateId) {
      throw new LoraHubError(
        'E_LORA_INVALID_TICKET',
        403,
        '人工确认票据无效或与候选 LoRA 不匹配，请重新检索并在 UI 中点击封面确认。',
      );
    }

    if (ticket.expiresAtMs <= this.now()) {
      this.ticketsByToken.delete(token);
      throw new LoraHubError(
        'E_LORA_TICKET_EXPIRED',
        403,
        '人工确认票据已过期，请刷新候选列表并重新确认。',
      );
    }

    if (ticket.inFlight) {
      throw new LoraHubError(
        'E_LORA_DOWNLOAD_FAILED',
        409,
        '该 LoRA 正在下载中，请勿重复提交。',
      );
    }

    const { candidate } = ticket;
    // Double-check `.safetensors` extension whitelist synchronously BEFORE locking / awaiting
    const safeFilename = assertSafetensorsFilename(ticket.filename, '候选文件名');
    const urlFilename = extractFilenameFromUrl(candidate.downloadUrl);
    if (urlFilename && path.extname(urlFilename)) {
      assertSafetensorsFilename(urlFilename, '下载链接文件名');
    }

    const archDir: ModelArch =
      candidate.arch === 'flux' || candidate.arch === 'krea2' || candidate.arch === 'illustrious' ? candidate.arch : 'universal';
    const relativeLoraPath = `${archDir}/${safeFilename}`;
    const downloadId = `lora_dl_${randomBytes(6).toString('hex')}`;

    // R1-13: Occupy confirmation ticket SYNCHRONOUSLY before the very first `await`!
    ticket.inFlight = true;
    let partPath: string | null = null;
    let progressStarted = false;

    const emitProgress = (progress: LoraDownloadProgressPayload) => {
      this.onDownloadProgress?.(progress);
    };

    try {
      const activeSharedDir = await this.getActiveSharedDir();
      const lorasBaseDir = path.resolve(activeSharedDir, 'models', 'loras');
      const targetDir = path.resolve(lorasBaseDir, archDir);
      const finalPath = path.resolve(targetDir, safeFilename);
      const relCheck = path.relative(lorasBaseDir, finalPath);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw new LoraHubError(
          'E_LORA_PATH_TRAVERSAL',
          403,
          '目标落盘路径超出 ComfyUI-Shared/models/loras 安全边界。',
        );
      }

      await mkdir(targetDir, { recursive: true });
      await resolveRealPathWithinRoot(lorasBaseDir, targetDir, {
        requireFile: false,
        allowRootDir: true,
      });

      partPath = `${finalPath}.part.${randomBytes(6).toString('hex')}`;
      progressStarted = true;
      emitProgress({
        downloadId,
        candidateId: candidate.candidateId,
        title: candidate.title,
        source: candidate.source,
        arch: archDir,
        status: 'downloading',
        receivedBytes: 0,
        totalBytes: candidate.sizeBytes,
      });

      const { policy, trustedOrigins } = await this.getActiveEndpointsAndPolicy();
      const proxyUrl = this.getProxyForSource(candidate.source, candidate.downloadUrl);
      // R1-16: Single shared absolute deadline spanning DNS, connect, redirects, stream read/write & close!
      const downloadDeadlineMs = Date.now() + this.downloadTimeoutMs;
      const resp = await performSafeHttpRequest({
        url: candidate.downloadUrl,
        method: 'GET',
        resolveHeaders: (hopUrl) =>
          this.buildHeadersForHop(
            candidate.source,
            hopUrl,
            'application/octet-stream,*/*',
            trustedOrigins,
          ),
        ...(proxyUrl ? { proxyUrl } : {}),
        timeoutMs: this.downloadTimeoutMs,
        deadlineMs: downloadDeadlineMs,
        ...(request.signal ? { signal: request.signal } : {}),
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy,
      });

      if (resp.status < 200 || resp.status >= 300) {
        resp.bodyStream.destroy();
        resp.dispose();
        throw new LoraHubError(
          'E_LORA_DOWNLOAD_FAILED',
          502,
          `远端下载失败（HTTP ${resp.status}）`,
        );
      }

      // Guard against HTML login walls or renamed dangerous attachments on redirect
      const respContentType = (resp.headers['content-type'] ?? '').toLowerCase();
      if (respContentType.includes('text/html')) {
        resp.bodyStream.destroy();
        resp.dispose();
        throw new LoraHubError(
          'E_LORA_INVALID_HEADER',
          422,
          '远端返回了 HTML 页面而非 .safetensors 权重，请检查来源站点登录态或 API Key。',
        );
      }

      const dispositionName = extractFilenameFromContentDisposition(resp.headers['content-disposition']);
      if (dispositionName) {
        try {
          assertSafetensorsFilename(dispositionName, '响应头 Content-Disposition');
        } catch (err) {
          resp.bodyStream.destroy();
          resp.dispose();
          throw err;
        }
      }
      const finalUrlName = extractFilenameFromUrl(resp.finalUrl);
      if (finalUrlName && path.extname(finalUrlName)) {
        try {
          assertSafetensorsFilename(finalUrlName, '重定向后目标文件');
        } catch (err) {
          resp.bodyStream.destroy();
          resp.dispose();
          throw err;
        }
      }

      const streamed = await streamDownloadToPartFile({
        response: resp,
        partPath,
        maxBytes: this.maxDownloadBytes,
        expectedTotalBytes: candidate.sizeBytes,
        totalTimeoutMs: this.downloadTimeoutMs,
        deadlineMs: downloadDeadlineMs,
        idleReadTimeoutMs: this.readTimeoutMs,
        ...(request.signal ? { signal: request.signal } : {}),
        onProgress: (receivedBytes, totalBytes) => {
          emitProgress({
            downloadId,
            candidateId: candidate.candidateId,
            title: candidate.title,
            source: candidate.source,
            arch: archDir,
            status: 'downloading',
            receivedBytes,
            totalBytes,
          });
        },
      });

      emitProgress({
        downloadId,
        candidateId: candidate.candidateId,
        title: candidate.title,
        source: candidate.source,
        arch: archDir,
        status: 'verifying',
        receivedBytes: streamed.receivedBytes,
        totalBytes: Math.max(candidate.sizeBytes, streamed.receivedBytes),
      });

      const computedSha256 = streamed.sha256;
      if (candidate.sha256 && computedSha256 !== candidate.sha256.toLowerCase()) {
        throw new LoraHubError(
          'E_LORA_SHA256_MISMATCH',
          422,
          `SHA-256 校验失败：期望 ${candidate.sha256.slice(0, 12)}…，实际 ${computedSha256.slice(0, 12)}…，已销毁临时文件。`,
        );
      }

      const verified = await verifySafetensorsFile(partPath);

      // R1-17 & R1-18: Transactional `.bak` replacement + shared weight SHA-256 registry update inside commit lock!
      const committedAt = new Date(this.now()).toISOString();
      await atomicReplaceFileWithBackup(partPath, finalPath, {
        ...(this.fileOps ?? {}),
        onCommitted: async () => {
          if (this.fileOps?.onCommitted) {
            await this.fileOps.onCommitted();
          }
          recordCommittedWeightFile({
            absolutePath: finalPath,
            sha256: computedSha256,
            ownerId: `lora_hub:${downloadId}`,
            source: 'lora_hub',
            committedAt,
          });
        },
      });
      partPath = null;

      // Consume one-time ticket after successful atomic commit
      this.ticketsByToken.delete(token);

      const updatedCandidate: LoraCandidateCard = {
        ...candidate,
        downloadState: 'installed',
        installedRelPath: relativeLoraPath,
      };
      this.candidatesById.set(candidate.candidateId, updatedCandidate);

      const catalog = this.comfyClient
        ? await this.comfyClient.discoverModels(activeSharedDir, {
            queryObjectInfo: this.isBackendWarm(),
          })
        : await scanSharedModelsDir(activeSharedDir);

      emitProgress({
        downloadId,
        candidateId: candidate.candidateId,
        title: candidate.title,
        source: candidate.source,
        arch: archDir,
        status: 'completed',
        receivedBytes: verified.sizeBytes,
        totalBytes: verified.sizeBytes,
        relativeLoraPath,
      });

      return {
        ok: true,
        downloadId,
        candidateId: candidate.candidateId,
        relativeLoraPath,
        absolutePath: finalPath,
        sizeBytes: verified.sizeBytes,
        sha256: computedSha256,
        localLoras: catalog.loras,
        candidate: updatedCandidate,
      };
    } catch (err) {
      if (partPath) {
        await rm(partPath, { force: true }).catch(() => {});
      }
      ticket.inFlight = false;
      const errorZh = err instanceof Error ? err.message : String(err);
      if (progressStarted) {
        emitProgress({
          downloadId,
          candidateId: candidate.candidateId,
          title: candidate.title,
          source: candidate.source,
          arch: archDir,
          status: 'failed',
          receivedBytes: 0,
          totalBytes: candidate.sizeBytes,
          errorZh,
        });
      }
      if (err instanceof LoraHubError) throw err;
      if (err instanceof OutboundAddressBlockedError) {
        throw new LoraHubError('E_LORA_OUTBOUND_BLOCKED', 403, err.message);
      }
      if (err instanceof PathBoundaryViolationError) {
        throw new LoraHubError('E_LORA_PATH_TRAVERSAL', 403, err.message);
      }
      if (err instanceof DownloadSizeLimitError) {
        throw new LoraHubError('E_LORA_SIZE_LIMIT', 413, err.message);
      }
      if (err instanceof DownloadTimeoutError) {
        throw new LoraHubError('E_LORA_DOWNLOAD_FAILED', 504, err.message);
      }
      throw new LoraHubError('E_LORA_DOWNLOAD_FAILED', 502, errorZh);
    }
  }
}

import { inspectLocal, preview } from './lora-inspector.js';
