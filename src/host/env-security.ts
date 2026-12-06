import { existsSync, lstatSync, openSync, readFileSync, readSync, closeSync, realpathSync, statSync } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { isPathInsideRoot } from './network-security.js';

export const MAX_ENV_PATH_LENGTH = 512;
export const MAX_COMFY_BASE_URL_LENGTH = 256;
const MAX_PE_INSPECT_BYTES = 2 * 1024 * 1024;
const MAX_MAIN_PY_BYTES = 10 * 1024 * 1024;
const MAX_PYVENV_CFG_BYTES = 64 * 1024;
const SIMULATOR_COMFY_MAIN_PREFIX = '# Simulated ComfyUI entrypoint';
const SIMULATOR_VENV_STUB_CONTENT = '#!/usr/bin/env python3\n';

const WINDOWS_PYTHON_BASENAME_RE = /^python(?:3(?:\.\d{1,2})?)?\.exe$/i;
const POSIX_PYTHON_BASENAME_RE = /^python(?:3(?:\.\d{1,2})?)?$/;
const PYTHON_DLL_IMPORT_RE = /^python3(?:\d{1,2})?\.dll$/i;
const WINDOWS_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const PARENT_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const WINDOWS_ILLEGAL_CHARS_RE = /["<>|?*]/;
const COMFY_MAIN_MARKERS = [
  'folder_paths',
  'PromptServer',
  'comfy.options',
  'comfy.model_management',
  'import server',
  'import execution',
  'import nodes',
  'from comfy',
  'Real ComfyUI',
] as const;
const COMFY_CORE_SIBLINGS = ['comfy', 'nodes.py', 'execution.py', 'server.py', 'folder_paths.py'] as const;

export type EnvSecurityErrorCode =
  | 'E_ENV_INVALID_PATH'
  | 'E_ENV_PATH_REPARSE_REJECTED'
  | 'E_ENV_UNTRUSTED_LAYOUT'
  | 'E_ENV_UNTRUSTED_PYTHON'
  | 'E_ENV_INVALID_BASE_URL'
  | 'E_ENV_REMOTE_BASE_URL_NOT_APPROVED'
  | 'E_ENV_BUSY_QUEUE'
  | 'E_ENV_PERSIST_FAILED';

export class EnvSecurityError extends Error {
  readonly code: EnvSecurityErrorCode;
  readonly httpStatus: number;

  constructor(code: EnvSecurityErrorCode, httpStatus: number, message: string) {
    super(message);
    this.name = 'EnvSecurityError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export function isUncOrDevicePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (
    trimmed.startsWith('\\\\') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('\\??\\') ||
    trimmed.startsWith('/??/') ||
    /^\\\\[?.]\\/.test(trimmed) ||
    /^\/\/[?.]\//.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
  ) {
    return true;
  }
  return false;
}

export function isWindowsStorePythonAlias(filePath: string): boolean {
  return filePath.replace(/\//g, '\\').toLowerCase().includes('\\microsoft\\windowsapps\\');
}

function assertLexicalLocalAbsolutePath(
  rawPath: string,
  labelZh: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof rawPath !== 'string') {
    throw new EnvSecurityError('E_ENV_INVALID_PATH', 400, `「${labelZh}」必须为字符串路径。`);
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new EnvSecurityError('E_ENV_INVALID_PATH', 400, `「${labelZh}」不能为空。`);
  }
  if (trimmed.length > MAX_ENV_PATH_LENGTH) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${labelZh}」路径长度超过安全上限（${MAX_ENV_PATH_LENGTH} 字符）。`,
    );
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new EnvSecurityError('E_ENV_INVALID_PATH', 400, `「${labelZh}」包含非法控制字符。`);
  }
  if (isUncOrDevicePath(trimmed)) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${labelZh}」拒绝 UNC 网络共享、设备路径或 URI 路径：${trimmed}`,
    );
  }
  if (PARENT_SEGMENT_RE.test(trimmed)) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${labelZh}」不允许包含 .. 父目录跳转段：${trimmed}`,
    );
  }
  if (platform === 'win32') {
    if (!WINDOWS_DRIVE_ABS_RE.test(trimmed)) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${labelZh}」必须为本机盘符绝对路径（如 E:\\...）：${trimmed}`,
      );
    }
    const afterDrive = trimmed.slice(2);
    if (afterDrive.includes(':') || WINDOWS_ILLEGAL_CHARS_RE.test(afterDrive)) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${labelZh}」包含非法路径字符或 NTFS 备用数据流标识：${trimmed}`,
      );
    }
  } else {
    if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${labelZh}」必须为本机绝对路径：${trimmed}`,
      );
    }
  }

  const resolved = path.resolve(trimmed);
  if (isUncOrDevicePath(resolved)) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${labelZh}」规范化后落入受限网络/设备命名空间：${resolved}`,
    );
  }
  return resolved;
}

function buildPathPrefixes(resolvedPath: string): string[] {
  const parsed = path.parse(resolvedPath);
  const root = parsed.root;
  const rel = resolvedPath.slice(root.length);
  if (!rel) return [root];
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  const prefixes: string[] = [];
  let cursor = root;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    prefixes.push(cursor);
  }
  return prefixes;
}

function hasShort83Segment(resolvedPath: string): boolean {
  return resolvedPath
    .split(/[\\/]+/)
    .some((seg) => /~\d+(?:\.|$)/.test(seg));
}

function assertRealMatchesLocalVolume(
  resolvedPath: string,
  realPath: string,
  labelZh: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (isUncOrDevicePath(realPath)) {
    throw new EnvSecurityError(
      'E_ENV_PATH_REPARSE_REJECTED',
      400,
      `「${labelZh}」真实落点指向 UNC/设备路径，已拒绝：${realPath}`,
    );
  }
  if (platform === 'win32') {
    if (!WINDOWS_DRIVE_ABS_RE.test(realPath)) {
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        `「${labelZh}」真实落点不在本机卷上，已拒绝：${realPath}`,
      );
    }
    if (resolvedPath[0]!.toLowerCase() !== realPath[0]!.toLowerCase()) {
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        `「${labelZh}」检测到跨卷重解析点/挂载点跳转，已拒绝。`,
      );
    }
    if (!hasShort83Segment(resolvedPath) && resolvedPath.toLowerCase() !== realPath.toLowerCase()) {
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        `「${labelZh}」检测到符号链接、目录联接（Junction）或重解析点重定向，已拒绝。`,
      );
    }
  } else if (resolvedPath !== realPath) {
    throw new EnvSecurityError(
      'E_ENV_PATH_REPARSE_REJECTED',
      400,
      `「${labelZh}」包含符号链接重定向，已拒绝。`,
    );
  }
}

export interface ValidateLocalPathOptions {
  readonly labelZh: string;
  readonly requireExists?: boolean;
  readonly expectKind?: 'dir' | 'file';
  readonly allowLeafSymlinkOnPosix?: boolean;
  readonly platform?: NodeJS.Platform;
}

export async function validateLocalFilesystemPath(
  rawPath: string,
  options: ValidateLocalPathOptions,
): Promise<{ readonly resolvedPath: string; readonly realPath: string; readonly exists: boolean }> {
  const platform = options.platform ?? process.platform;
  const resolvedPath = assertLexicalLocalAbsolutePath(rawPath, options.labelZh, platform);
  const prefixes = buildPathPrefixes(resolvedPath);
  const allowLeafSymlink = platform !== 'win32' && options.allowLeafSymlinkOnPosix === true;

  let deepestExisting: string | null = null;
  for (let i = 0; i < prefixes.length; i += 1) {
    const prefix = prefixes[i]!;
    const isLeaf = i === prefixes.length - 1;
    try {
      const lst = await lstat(prefix);
      if (lst.isSymbolicLink() && !(isLeaf && allowLeafSymlink)) {
        throw new EnvSecurityError(
          'E_ENV_PATH_REPARSE_REJECTED',
          400,
          `「${options.labelZh}」路径组件存在符号链接或目录联接（Junction），已拒绝：${prefix}`,
        );
      }
      deepestExisting = prefix;
    } catch (err) {
      if (err instanceof EnvSecurityError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (options.requireExists !== false) {
          throw new EnvSecurityError(
            'E_ENV_INVALID_PATH',
            400,
            `「${options.labelZh}」不存在或无法访问：${resolvedPath}`,
          );
        }
        break;
      }
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」路径无法核验（${code ?? 'IO_ERROR'}）：${resolvedPath}`,
      );
    }
  }

  const targetExists = deepestExisting !== null && deepestExisting === resolvedPath;
  if (options.requireExists !== false && !targetExists) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${options.labelZh}」不存在：${resolvedPath}`,
    );
  }

  let canonicalPath = resolvedPath;
  if (deepestExisting) {
    try {
      const realExisting = await realpath(deepestExisting);
      if (!(allowLeafSymlink && deepestExisting === resolvedPath)) {
        assertRealMatchesLocalVolume(deepestExisting, realExisting, options.labelZh, platform);
      } else if (isUncOrDevicePath(realExisting)) {
        throw new EnvSecurityError(
          'E_ENV_PATH_REPARSE_REJECTED',
          400,
          `「${options.labelZh}」符号链接目标指向非法路径，已拒绝。`,
        );
      }
      if (deepestExisting === resolvedPath) {
        canonicalPath = realExisting;
      } else {
        const tailRel = path.relative(deepestExisting, resolvedPath);
        canonicalPath = path.join(realExisting, tailRel);
      }
    } catch (err) {
      if (err instanceof EnvSecurityError) throw err;
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        `「${options.labelZh}」解析真实路径失败：${resolvedPath}`,
      );
    }
  }

  if (targetExists && options.expectKind) {
    const st = await stat(canonicalPath);
    if (options.expectKind === 'dir' && !st.isDirectory()) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」不是有效目录：${canonicalPath}`,
      );
    }
    if (options.expectKind === 'file' && !st.isFile()) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」不是有效文件：${canonicalPath}`,
      );
    }
  }

  return { resolvedPath, realPath: canonicalPath, exists: targetExists };
}

export function validateLocalFilesystemPathSync(
  rawPath: string,
  options: ValidateLocalPathOptions,
): { readonly resolvedPath: string; readonly realPath: string; readonly exists: boolean } {
  const platform = options.platform ?? process.platform;
  const resolvedPath = assertLexicalLocalAbsolutePath(rawPath, options.labelZh, platform);
  const prefixes = buildPathPrefixes(resolvedPath);
  const allowLeafSymlink = platform !== 'win32' && options.allowLeafSymlinkOnPosix === true;

  let deepestExisting: string | null = null;
  for (let i = 0; i < prefixes.length; i += 1) {
    const prefix = prefixes[i]!;
    const isLeaf = i === prefixes.length - 1;
    try {
      const lst = lstatSync(prefix);
      if (lst.isSymbolicLink() && !(isLeaf && allowLeafSymlink)) {
        throw new EnvSecurityError(
          'E_ENV_PATH_REPARSE_REJECTED',
          400,
          `「${options.labelZh}」路径组件存在符号链接或目录联接（Junction），已拒绝：${prefix}`,
        );
      }
      deepestExisting = prefix;
    } catch (err) {
      if (err instanceof EnvSecurityError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (options.requireExists !== false) {
          throw new EnvSecurityError(
            'E_ENV_INVALID_PATH',
            400,
            `「${options.labelZh}」不存在或无法访问：${resolvedPath}`,
          );
        }
        break;
      }
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」路径无法核验（${code ?? 'IO_ERROR'}）：${resolvedPath}`,
      );
    }
  }

  const targetExists = deepestExisting !== null && deepestExisting === resolvedPath;
  if (options.requireExists !== false && !targetExists) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${options.labelZh}」不存在：${resolvedPath}`,
    );
  }

  let canonicalPath = resolvedPath;
  if (deepestExisting) {
    try {
      const realExisting = realpathSync(deepestExisting);
      if (!(allowLeafSymlink && deepestExisting === resolvedPath)) {
        assertRealMatchesLocalVolume(deepestExisting, realExisting, options.labelZh, platform);
      } else if (isUncOrDevicePath(realExisting)) {
        throw new EnvSecurityError(
          'E_ENV_PATH_REPARSE_REJECTED',
          400,
          `「${options.labelZh}」符号链接目标指向非法路径，已拒绝。`,
        );
      }
      if (deepestExisting === resolvedPath) {
        canonicalPath = realExisting;
      } else {
        const tailRel = path.relative(deepestExisting, resolvedPath);
        canonicalPath = path.join(realExisting, tailRel);
      }
    } catch (err) {
      if (err instanceof EnvSecurityError) throw err;
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        `「${options.labelZh}」解析真实路径失败：${resolvedPath}`,
      );
    }
  }

  if (targetExists && options.expectKind) {
    const st = statSync(canonicalPath);
    if (options.expectKind === 'dir' && !st.isDirectory()) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」不是有效目录：${canonicalPath}`,
      );
    }
    if (options.expectKind === 'file' && !st.isFile()) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」不是有效文件：${canonicalPath}`,
      );
    }
  }

  return { resolvedPath, realPath: canonicalPath, exists: targetExists };
}

/**
 * Safely resolves an existing local non-symlink/non-junction directory, or returns `null`.
 * Used by auto-discovery (Desktop YAML, extra_model_paths.yaml, argv) so symlinks/junctions
 * and UNC/device paths can never redirect model discovery or shared-root selection.
 */
export function resolveSafeLocalRealDirSync(rawPath: string): string | null {
  try {
    const res = validateLocalFilesystemPathSync(rawPath, {
      labelZh: '目录',
      requireExists: true,
      expectKind: 'dir',
    });
    return res.realPath;
  } catch {
    return null;
  }
}

export function resolveSafeLocalRealFileSync(rawPath: string): string | null {
  try {
    const res = validateLocalFilesystemPathSync(rawPath, {
      labelZh: '文件',
      requireExists: true,
      expectKind: 'file',
    });
    return res.realPath;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* W3-03: ComfyUI Base URL Destination Policy                                 */
/* -------------------------------------------------------------------------- */

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export function isLoopbackHostname(rawHostname: string): boolean {
  const host = stripIpv6Brackets(rawHostname.trim().toLowerCase());
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (host === '127.0.0.1') return true;
  if (/^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host) && net.isIPv4(host)) {
    return true;
  }
  return false;
}

function isBlockedDestinationHost(rawHostname: string): boolean {
  const host = stripIpv6Brackets(rawHostname.trim().toLowerCase());
  if (!host) return true;
  if (
    host === '0.0.0.0' ||
    host === '::' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host.endsWith('.metadata.google.internal')
  ) {
    return true;
  }
  if (net.isIPv4(host)) {
    const parts = host.split('.').map((p) => Number(p));
    // Unspecified 0.0.0.0/8 or Link-local / Cloud Metadata 169.254.0.0/16
    if (parts[0] === 0 || (parts[0] === 169 && parts[1] === 254)) {
      return true;
    }
  }
  if (net.isIPv6(host)) {
    const lower = host.toLowerCase();
    // Link-local fe80::/10 or IPv4-mapped metadata / unspecified
    if (/^fe[89ab][0-9a-f]:/.test(lower) || lower === '::' || lower.includes('169.254.')) {
      return true;
    }
  }
  return false;
}

export interface ValidatedComfyBaseUrl {
  readonly normalizedUrl: string;
  readonly origin: string;
  readonly hostname: string;
  readonly port: number;
  readonly isLoopback: boolean;
}

export function validateComfyBaseUrl(
  rawUrl: string,
  options?: {
    readonly allowRemote?: boolean;
    readonly trustedRemoteOrigins?: ReadonlySet<string>;
    readonly requireLoopback?: boolean;
  },
): ValidatedComfyBaseUrl {
  if (typeof rawUrl !== 'string') {
    throw new EnvSecurityError('E_ENV_INVALID_BASE_URL', 400, 'ComfyUI 地址必须为字符串。');
  }
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.length > MAX_COMFY_BASE_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw new EnvSecurityError('E_ENV_INVALID_BASE_URL', 400, 'ComfyUI 地址为空、过长或包含非法字符。');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EnvSecurityError('E_ENV_INVALID_BASE_URL', 400, `ComfyUI 地址格式无效：${trimmed}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new EnvSecurityError(
      'E_ENV_INVALID_BASE_URL',
      400,
      `ComfyUI 地址仅允许 http:// 或 https:// 协议，已拒绝：${parsed.protocol}`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new EnvSecurityError(
      'E_ENV_INVALID_BASE_URL',
      400,
      'ComfyUI 地址严禁内嵌用户名或密码凭证。',
    );
  }
  if ((parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search !== '' || parsed.hash !== '') {
    throw new EnvSecurityError(
      'E_ENV_INVALID_BASE_URL',
      400,
      'ComfyUI 地址仅允许主机根地址（如 http://127.0.0.1:8188），不允许附加子路径、查询串或锚点。',
    );
  }
  if (!parsed.hostname || isBlockedDestinationHost(parsed.hostname)) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_BASE_URL',
      400,
      `ComfyUI 地址指向受限或不可路由主机（${parsed.hostname || '空'}），已拒绝。`,
    );
  }

  const port = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new EnvSecurityError('E_ENV_INVALID_BASE_URL', 400, `ComfyUI 地址端口无效：${parsed.port}`);
  }

  const loopback = isLoopbackHostname(parsed.hostname);
  if (options?.requireLoopback === true && !loopback) {
    throw new EnvSecurityError(
      'E_ENV_REMOTE_BASE_URL_NOT_APPROVED',
      400,
      `本地受管 ComfyUI 仅允许监听本机回环地址（127.0.0.1 / localhost / [::1]），拒绝绑定：${parsed.origin}`,
    );
  }

  const explicitlyTrusted =
    options?.allowRemote === true ||
    Boolean(options?.trustedRemoteOrigins?.has(parsed.origin));
  if (!loopback && !explicitlyTrusted) {
    throw new EnvSecurityError(
      'E_ENV_REMOTE_BASE_URL_NOT_APPROVED',
      400,
      `非本机 ComfyUI 地址（${parsed.origin}）会将提示词与工作流发往外部主机；如确认连接局域网/远端实例，请显式批准非本机地址后再应用。`,
    );
  }

  return {
    normalizedUrl: parsed.origin,
    origin: parsed.origin,
    hostname: stripIpv6Brackets(parsed.hostname),
    port,
    isLoopback: loopback,
  };
}

/* -------------------------------------------------------------------------- */
/* W3-01: PE / ELF Binary & CPython Runtime Identity Verification             */
/* -------------------------------------------------------------------------- */

export interface PeBinaryInspection {
  readonly isValidPe: boolean;
  readonly isExecutable: boolean;
  readonly isDll: boolean;
  readonly importedDlls: readonly string[];
  readonly importedPythonDlls: readonly string[];
  readonly hasCpythonVenvLauncherMarkers: boolean;
}

export function inspectPeBinaryBuffer(buf: Buffer): PeBinaryInspection {
  const empty: PeBinaryInspection = {
    isValidPe: false,
    isExecutable: false,
    isDll: false,
    importedDlls: [],
    importedPythonDlls: [],
    hasCpythonVenvLauncherMarkers: false,
  };
  if (buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
    return empty;
  }
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff < 0x40 || peOff + 24 > buf.length) {
    return empty;
  }
  if (
    buf[peOff] !== 0x50 ||
    buf[peOff + 1] !== 0x45 ||
    buf[peOff + 2] !== 0x00 ||
    buf[peOff + 3] !== 0x00
  ) {
    return empty;
  }

  const machine = buf.readUInt16LE(peOff + 4);
  if (machine !== 0x8664 && machine !== 0x014c && machine !== 0xaa64) {
    return empty;
  }
  const numberOfSections = buf.readUInt16LE(peOff + 6);
  const sizeOfOptionalHeader = buf.readUInt16LE(peOff + 20);
  const characteristics = buf.readUInt16LE(peOff + 22);
  const isExecutable = (characteristics & 0x0002) !== 0;
  const isDll = (characteristics & 0x2000) !== 0;

  const optOff = peOff + 24;
  if (sizeOfOptionalHeader < 24 || optOff + sizeOfOptionalHeader > buf.length) {
    return empty;
  }
  const optMagic = buf.readUInt16LE(optOff);
  if (optMagic !== 0x20b && optMagic !== 0x10b) {
    return empty;
  }

  const dataDirOffset = optMagic === 0x20b ? 112 : 96;
  const numRvaAndSizesOffset = optMagic === 0x20b ? 108 : 92;
  const numRvaAndSizes =
    optOff + numRvaAndSizesOffset + 4 <= buf.length
      ? buf.readUInt32LE(optOff + numRvaAndSizesOffset)
      : 0;
  const importDirRva =
    numRvaAndSizes > 1 && optOff + dataDirOffset + 16 <= buf.length
      ? buf.readUInt32LE(optOff + dataDirOffset + 8)
      : 0;

  const secTableOff = optOff + sizeOfOptionalHeader;
  const sections: Array<{ readonly va: number; readonly vsz: number; readonly raw: number; readonly rsz: number }> = [];
  for (let i = 0; i < numberOfSections && i < 96; i += 1) {
    const o = secTableOff + i * 40;
    if (o + 40 > buf.length) break;
    sections.push({
      vsz: buf.readUInt32LE(o + 8),
      va: buf.readUInt32LE(o + 12),
      rsz: buf.readUInt32LE(o + 16),
      raw: buf.readUInt32LE(o + 20),
    });
  }

  const rvaToOffset = (rva: number): number => {
    for (const sec of sections) {
      const span = Math.max(sec.vsz, sec.rsz);
      if (rva >= sec.va && rva < sec.va + span) {
        const off = sec.raw + (rva - sec.va);
        return off >= 0 && off < buf.length ? off : -1;
      }
    }
    return -1;
  };

  const importedDlls: string[] = [];
  if (importDirRva > 0) {
    let descOff = rvaToOffset(importDirRva);
    let guard = 0;
    while (descOff >= 0 && descOff + 20 <= buf.length && guard < 128) {
      guard += 1;
      const originalFirstThunk = buf.readUInt32LE(descOff);
      const nameRva = buf.readUInt32LE(descOff + 12);
      const firstThunk = buf.readUInt32LE(descOff + 16);
      if (originalFirstThunk === 0 && nameRva === 0 && firstThunk === 0) break;
      if (nameRva > 0) {
        const nameOff = rvaToOffset(nameRva);
        if (nameOff >= 0) {
          const nul = buf.indexOf(0, nameOff);
          const end = nul >= 0 ? Math.min(nul, nameOff + 128) : Math.min(buf.length, nameOff + 128);
          const dllName = buf.subarray(nameOff, end).toString('ascii').trim();
          if (dllName) importedDlls.push(dllName);
        }
      }
      descOff += 20;
    }
  }

  const importedPythonDlls = importedDlls.filter((dll) => PYTHON_DLL_IMPORT_RE.test(dll));
  const hasUtf16Marker = (needle: string): boolean => buf.includes(Buffer.from(needle, 'utf16le'));
  const hasAsciiMarker = (needle: string): boolean => buf.includes(Buffer.from(needle, 'ascii'));
  const hasCpythonVenvLauncherMarkers =
    (hasUtf16Marker('pyvenv.cfg') &&
      (hasUtf16Marker('Python Software Foundation') || hasUtf16Marker('venvlauncher'))) ||
    (hasAsciiMarker('pyvenv.cfg') && hasAsciiMarker('uv-trampoline'));

  return {
    isValidPe: true,
    isExecutable,
    isDll,
    importedDlls,
    importedPythonDlls,
    hasCpythonVenvLauncherMarkers,
  };
}

function readBoundedFilePrefixSync(filePath: string, maxBytes = MAX_PE_INSPECT_BYTES): Buffer {
  const st = statSync(filePath);
  const readLen = Math.min(st.size, maxBytes);
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(readLen);
    const bytesRead = readSync(fd, buf, 0, readLen, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

async function readBoundedFilePrefix(filePath: string, maxBytes = MAX_PE_INSPECT_BYTES): Promise<Buffer> {
  const st = await stat(filePath);
  const readLen = Math.min(st.size, maxBytes);
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

function isSimulatorStubBuffer(buf: Buffer, fileSize: number): boolean {
  const head = buf.subarray(0, Math.min(buf.length, 128)).toString('utf8');
  return (
    (head.startsWith(SIMULATOR_VENV_STUB_CONTENT) && fileSize <= 64) ||
    head.includes('COMFY_SCRATCH_SIMULATOR_STUB')
  );
}

function hasWindowsPythonStdlibAtSync(pythonDir: string, pythonDlls: readonly string[]): boolean {
  if (resolveSafeLocalRealFileSync(path.join(pythonDir, 'Lib', 'os.py'))) {
    return true;
  }
  for (const dll of pythonDlls) {
    const stem = dll.replace(/\.dll$/i, '');
    if (
      resolveSafeLocalRealFileSync(path.join(pythonDir, `${stem}.zip`)) ||
      resolveSafeLocalRealFileSync(path.join(pythonDir, `${stem}._pth`))
    ) {
      return true;
    }
  }
  return false;
}

function verifyWindowsBasePythonHomeSync(pythonExePath: string): {
  readonly ok: boolean;
  readonly reasonZh?: string;
} {
  let validFile: { readonly realPath: string };
  try {
    validFile = validateLocalFilesystemPathSync(pythonExePath, {
      labelZh: '基础 Python 解释器',
      requireExists: true,
      expectKind: 'file',
      platform: 'win32',
    });
  } catch (err) {
    return { ok: false, reasonZh: err instanceof Error ? err.message : '基础 Python 路径非法' };
  }

  const st = statSync(validFile.realPath);
  if (st.size < 256 || st.size > 64 * 1024 * 1024) {
    return { ok: false, reasonZh: 'Python 可执行文件体积异常。' };
  }
  const buf = readBoundedFilePrefixSync(validFile.realPath);
  if (isSimulatorStubBuffer(buf, st.size)) {
    return { ok: false, reasonZh: '检测到沙盒演练占位脚本，并非真实 Python 解释器。' };
  }
  const pe = inspectPeBinaryBuffer(buf);
  if (!pe.isValidPe || !pe.isExecutable || pe.isDll) {
    return { ok: false, reasonZh: '目标文件不是合法的 Windows PE 可执行程序。' };
  }
  if (pe.importedPythonDlls.length === 0) {
    return {
      ok: false,
      reasonZh: 'PE 导入表未绑定 python3*.dll，疑似非 CPython 可执行程序。',
    };
  }

  const pyDir = path.dirname(validFile.realPath);
  let foundValidDll = false;
  for (const dllName of pe.importedPythonDlls) {
    const dllPath = resolveSafeLocalRealFileSync(path.join(pyDir, dllName));
    if (!dllPath) continue;
    try {
      const dllBuf = readBoundedFilePrefixSync(dllPath, 64 * 1024);
      const dllPe = inspectPeBinaryBuffer(dllBuf);
      if (dllPe.isValidPe && dllPe.isDll) {
        foundValidDll = true;
        break;
      }
    } catch {
      // keep checking
    }
  }
  if (!foundValidDll) {
    return {
      ok: false,
      reasonZh: `同目录缺少与解释器匹配的受信任 Python 运行库（${pe.importedPythonDlls.join(', ')}）。`,
    };
  }
  if (!hasWindowsPythonStdlibAtSync(pyDir, pe.importedPythonDlls)) {
    return {
      ok: false,
      reasonZh: '同目录缺少 Python 标准库结构（Lib/os.py、python3*.zip 或 ._pth）。',
    };
  }
  return { ok: true };
}

function parsePyvenvHomeSync(pyvenvCfgPath: string): string | null {
  const realCfg = resolveSafeLocalRealFileSync(pyvenvCfgPath);
  if (!realCfg) return null;
  const st = statSync(realCfg);
  if (!st.isFile() || st.size <= 0 || st.size > MAX_PYVENV_CFG_BYTES) return null;
  const content = readFileSync(realCfg, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const match = /^\s*home\s*=\s*(.+?)\s*$/i.exec(rawLine);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return null;
}

function verifyPosixPythonBinarySync(realPyPath: string): {
  readonly ok: boolean;
  readonly reasonZh?: string;
} {
  const st = statSync(realPyPath);
  if (st.size < 64) return { ok: false, reasonZh: 'Python 二进制体积过小。' };
  const buf = readBoundedFilePrefixSync(realPyPath, 4096);
  if (isSimulatorStubBuffer(buf, st.size)) {
    return { ok: false, reasonZh: '检测到沙盒占位脚本，并非真实 Python 解释器。' };
  }
  const isElf = buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;
  const magicBE = buf.length >= 4 ? buf.readUInt32BE(0) : 0;
  const isMachO =
    magicBE === 0xfeedface ||
    magicBE === 0xcefaedfe ||
    magicBE === 0xfeedfacf ||
    magicBE === 0xcffaedfe ||
    magicBE === 0xcafebabe;
  if (!isElf && !isMachO) {
    return { ok: false, reasonZh: '目标解释器不是合法的 ELF/Mach-O 原生可执行文件。' };
  }
  const pyDir = path.dirname(realPyPath);
  const envRoot = path.dirname(pyDir);
  if (resolveSafeLocalRealFileSync(path.join(envRoot, 'pyvenv.cfg'))) {
    return { ok: true };
  }
  const libDir = path.join(envRoot, 'lib');
  if (existsSync(libDir)) {
    return { ok: true };
  }
  return { ok: false, reasonZh: '未检测到对应的 Python 虚拟环境或标准库布局。' };
}

/* -------------------------------------------------------------------------- */
/* W3-01: Trusted ComfyUI Layout & Interpreter Provenance                     */
/* -------------------------------------------------------------------------- */

export interface VerifiedComfyLayout {
  readonly installRootReal: string;
  readonly comfyCodeDir: string;
  readonly packageRoot: string;
  readonly mainPyPath: string;
}

export async function verifyTrustedComfyLayout(
  comfyInstallDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<VerifiedComfyLayout> {
  const validatedInstall = await validateLocalFilesystemPath(comfyInstallDir, {
    labelZh: 'ComfyUI 安装目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });

  const candidateSubPaths: readonly { readonly codeRel: readonly string[]; readonly isPackageRoot: boolean }[] = [
    { codeRel: [], isPackageRoot: false },
    { codeRel: ['ComfyUI'], isPackageRoot: true },
    { codeRel: ['ComfyUI-Installs', 'ComfyUI', 'ComfyUI'], isPackageRoot: true },
  ];

  for (const cand of candidateSubPaths) {
    const codeDirCandidate =
      cand.codeRel.length === 0
        ? validatedInstall.realPath
        : path.join(validatedInstall.realPath, ...cand.codeRel);
    const mainCandidate = path.join(codeDirCandidate, 'main.py');
    if (!existsSync(mainCandidate)) continue;

    const validatedCodeDir = await validateLocalFilesystemPath(codeDirCandidate, {
      labelZh: 'ComfyUI 代码目录',
      requireExists: true,
      expectKind: 'dir',
      platform,
    });
    const validatedMainPy = await validateLocalFilesystemPath(mainCandidate, {
      labelZh: 'ComfyUI main.py',
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validatedInstall.realPath, validatedMainPy.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        'ComfyUI main.py 越出了安装目录边界，已拒绝。',
      );
    }

    const st = await stat(validatedMainPy.realPath);
    if (st.size <= 0 || st.size > MAX_MAIN_PY_BYTES) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_LAYOUT',
        400,
        `ComfyUI main.py 体积异常（${st.size} bytes），拒绝信任该安装目录。`,
      );
    }
    const rawHead = await readBoundedFilePrefix(validatedMainPy.realPath, 65_536);
    if (rawHead.includes(0)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_LAYOUT',
        400,
        'ComfyUI main.py 包含二进制空字节，不是合法 Python 源码。',
      );
    }
    const text = rawHead.toString('utf8');
    if (text.startsWith(SIMULATOR_COMFY_MAIN_PREFIX)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_LAYOUT',
        400,
        '检测到沙盒占位 main.py，不能作为真实 ComfyUI 安装目录启用。',
      );
    }
    const hasMarker = COMFY_MAIN_MARKERS.some((marker) => text.includes(marker));
    const hasCoreSibling = COMFY_CORE_SIBLINGS.some((sib) => {
      const sibPath = path.join(validatedCodeDir.realPath, sib);
      try {
        const lst = lstatSync(sibPath);
        return !lst.isSymbolicLink() && (lst.isDirectory() || lst.isFile());
      } catch {
        return false;
      }
    });
    if (!hasMarker && !hasCoreSibling) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_LAYOUT',
        400,
        `目录「${validatedCodeDir.realPath}」中的 main.py 缺少 ComfyUI 入口结构特征，拒绝作为可信 ComfyUI 安装布局。`,
      );
    }

    const packageRoot = cand.isPackageRoot
      ? validatedInstall.realPath
      : path.dirname(validatedCodeDir.realPath);
    return {
      installRootReal: validatedInstall.realPath,
      comfyCodeDir: validatedCodeDir.realPath,
      packageRoot,
      mainPyPath: validatedMainPy.realPath,
    };
  }

  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_LAYOUT',
    400,
    `在「${validatedInstall.realPath}」下未找到可信的 ComfyUI main.py 布局。`,
  );
}

/**
 * Computes the canonical allowlist of trusted Python interpreter directories belonging
 * to a verified ComfyUI installation layout or DSH-managed runtime.
 */
export function collectTrustedPythonDirectories(params: {
  readonly comfyCodeDir: string;
  readonly packageRoot: string;
  readonly dshHome?: string;
}): readonly string[] {
  const dirs = new Set<string>();
  const add = (dirPath: string) => {
    const resolved = resolveSafeLocalRealDirSync(dirPath);
    if (resolved) dirs.add(resolved);
  };

  const { comfyCodeDir, packageRoot } = params;
  add(path.join(packageRoot, 'python'));
  add(path.join(packageRoot, 'python', 'bin'));
  add(path.join(packageRoot, 'python_embeded'));
  add(path.resolve(comfyCodeDir, '..', '..', 'python_embeded'));
  add(path.resolve(comfyCodeDir, '..', '.venv', 'Scripts'));
  add(path.resolve(comfyCodeDir, '..', '.venv', 'bin'));
  add(path.resolve(comfyCodeDir, '..', 'venv', 'Scripts'));
  add(path.resolve(comfyCodeDir, '..', 'venv', 'bin'));
  add(path.join(comfyCodeDir, '.venv', 'Scripts'));
  add(path.join(comfyCodeDir, '.venv', 'bin'));
  add(path.join(comfyCodeDir, 'venv', 'Scripts'));
  add(path.join(comfyCodeDir, 'venv', 'bin'));
  add(path.join(packageRoot, '.venv', 'Scripts'));
  add(path.join(packageRoot, '.venv', 'bin'));
  add(path.join(packageRoot, 'venv', 'Scripts'));
  add(path.join(packageRoot, 'venv', 'bin'));

  if (params.dshHome?.trim()) {
    const dshReal = resolveSafeLocalRealDirSync(params.dshHome);
    if (dshReal) {
      add(path.join(dshReal, 'comfy-cuda-venv', 'Scripts'));
      add(path.join(dshReal, 'comfy-cuda-venv', 'bin'));
      for (const rt of ['dsh-next-primary-runtime', 'dsh-primary-runtime']) {
        add(path.join(dshReal, 'dsh-runtimes', rt, 'dependencies', 'python'));
        add(path.join(dshReal, 'dsh-runtimes', rt, 'dependencies', 'python', 'bin'));
      }
    }
  }

  return [...dirs];
}

export async function verifyTrustedPythonInterpreter(params: {
  readonly pythonExecPath: string;
  readonly comfyInstallDir: string;
  readonly dshHome?: string;
  readonly platform?: NodeJS.Platform;
}): Promise<{
  readonly pythonRealPath: string;
  readonly layout: VerifiedComfyLayout;
  readonly interpreterKind: 'base_cpython' | 'venv_cpython' | 'posix_cpython';
}> {
  const platform = params.platform ?? process.platform;
  const layout = await verifyTrustedComfyLayout(params.comfyInstallDir, platform);

  const rawPy = params.pythonExecPath.trim();
  if (isWindowsStorePythonAlias(rawPy)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '拒绝使用 Microsoft Store WindowsApps 假别名作为 Python 解释器。',
    );
  }

  const validatedPy = await validateLocalFilesystemPath(rawPy, {
    labelZh: 'Python 解释器',
    requireExists: true,
    expectKind: 'file',
    allowLeafSymlinkOnPosix: true,
    platform,
  });

  const baseName = path.basename(validatedPy.resolvedPath);
  const nameValid =
    platform === 'win32'
      ? WINDOWS_PYTHON_BASENAME_RE.test(baseName)
      : POSIX_PYTHON_BASENAME_RE.test(baseName);
  if (!nameValid) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `解释器文件名「${baseName}」不是受信任的 Python 可执行文件名（仅允许 python.exe / python3.x.exe）。`,
    );
  }

  // Provenance check: must reside directly in a trusted ComfyUI / DSH installation layout directory
  const pyDir = path.dirname(validatedPy.resolvedPath);
  const pyDirReal = resolveSafeLocalRealDirSync(pyDir);
  const trustedDirs = collectTrustedPythonDirectories({
    comfyCodeDir: layout.comfyCodeDir,
    packageRoot: layout.packageRoot,
    ...(params.dshHome ? { dshHome: params.dshHome } : {}),
  });
  const cmp = (p: string) => (platform === 'win32' ? p.toLowerCase() : p);
  const inTrustedLayout =
    pyDirReal !== null && trustedDirs.some((dir) => cmp(dir) === cmp(pyDirReal));
  if (!inTrustedLayout) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `Python 解释器「${validatedPy.resolvedPath}」不在当前 ComfyUI 可信安装布局或 DSH 受管虚拟环境目录内，已拒绝。`,
    );
  }

  if (platform !== 'win32') {
    const posixCheck = verifyPosixPythonBinarySync(validatedPy.realPath);
    if (!posixCheck.ok) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `Python 解释器身份核验未通过：${posixCheck.reasonZh ?? '无效二进制'}`,
      );
    }
    return { pythonRealPath: validatedPy.realPath, layout, interpreterKind: 'posix_cpython' };
  }

  // Windows: deep PE + CPython runtime identity verification (never trust filename or MZ magic alone!)
  const st = await stat(validatedPy.realPath);
  if (st.size < 256 || st.size > 64 * 1024 * 1024) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `Python 解释器文件体积异常（${st.size} bytes），已拒绝。`,
    );
  }
  const buf = await readBoundedFilePrefix(validatedPy.realPath);
  if (isSimulatorStubBuffer(buf, st.size)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '检测到沙盒占位 python 桩文件，不能在真实模式下执行。',
    );
  }

  const pe = inspectPeBinaryBuffer(buf);
  if (!pe.isValidPe || !pe.isExecutable || pe.isDll) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '目标 Python 解释器不是合法的 Windows PE 可执行镜像，已拒绝。',
    );
  }

  // Form A: Standalone / Embedded CPython importing python3*.dll with sibling DLL + stdlib
  if (pe.importedPythonDlls.length > 0) {
    const baseCheck = verifyWindowsBasePythonHomeSync(validatedPy.realPath);
    if (baseCheck.ok) {
      return {
        pythonRealPath: validatedPy.realPath,
        layout,
        interpreterKind: 'base_cpython',
      };
    }
    // Some venvs copy python.exe without DLL while still having ../pyvenv.cfg -> fall through to Form B
  }

  // Form B: CPython venv launcher (`Scripts/python.exe` + `../pyvenv.cfg` -> verified base Python home)
  const venvRoot = path.dirname(path.dirname(validatedPy.realPath));
  const pyvenvCfgPath = path.join(venvRoot, 'pyvenv.cfg');
  const homeDirRaw = parsePyvenvHomeSync(pyvenvCfgPath);
  if (homeDirRaw && (pe.hasCpythonVenvLauncherMarkers || pe.importedPythonDlls.length > 0)) {
    let homeDirReal: string;
    try {
      const homeValidated = validateLocalFilesystemPathSync(homeDirRaw, {
        labelZh: 'pyvenv.cfg home 目录',
        requireExists: true,
        expectKind: 'dir',
        platform: 'win32',
      });
      homeDirReal = homeValidated.realPath;
    } catch (err) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `虚拟环境 pyvenv.cfg 的基础 Python 目录非法：${err instanceof Error ? err.message : homeDirRaw}`,
      );
    }
    const basePyCandidates = [
      path.join(homeDirReal, 'python.exe'),
      path.join(homeDirReal, 'python3.exe'),
    ];
    for (const baseCand of basePyCandidates) {
      if (existsSync(baseCand)) {
        const baseCheck = verifyWindowsBasePythonHomeSync(baseCand);
        if (baseCheck.ok) {
          return {
            pythonRealPath: validatedPy.realPath,
            layout,
            interpreterKind: 'venv_cpython',
          };
        }
      }
    }
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `虚拟环境 pyvenv.cfg 指向的基础目录（${homeDirReal}）未通过 CPython 运行库身份核验。`,
    );
  }

  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_PYTHON',
    400,
    '目标文件未通过 CPython 身份核验（既未绑定受信任 python3*.dll 运行库，也非有效 pyvenv.cfg 虚拟环境启动器），严禁作为受管解释器执行。',
  );
}

/**
 * Lightweight sync check used during layout discovery (`resolveDistroLayout`) to avoid
 * flagging blatantly non-local / non-Python / WindowsApps / symlinked paths as `pythonExists=true`.
 */
export function isPlausibleLocalPythonPathSync(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || isWindowsStorePythonAlias(trimmed)) return false;
  const base = path.basename(trimmed);
  const nameValid =
    platform === 'win32'
      ? WINDOWS_PYTHON_BASENAME_RE.test(base)
      : POSIX_PYTHON_BASENAME_RE.test(base);
  if (!nameValid) return false;
  return resolveSafeLocalRealFileSync(trimmed) !== null;
}
