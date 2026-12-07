import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import {
  bytesToUint32,
  defaultDnsLookup,
  isPathInsideRoot,
  parseIpv4ToUint32,
  parseIpv6ToBytes,
  type DnsLookupFn,
} from './network-security.js';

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
  'apply_custom_paths',
  'init_extra_nodes',
  'Real ComfyUI',
] as const;
const COMFY_REQUIRED_CORE_FILES = [
  'folder_paths.py',
  'server.py',
  'execution.py',
  'nodes.py',
] as const;
const COMFY_REQUIRED_CORE_DIRS = ['comfy'] as const;
const PYTHON_HIJACK_SHADOW_FILES = ['sitecustomize.py', 'usercustomize.py'] as const;
const EXECUTABLE_PYTHON_FILE_RE = /\.(?:py|pyw|pyc|pyo|pyd|so|dll|pth)$/i;
const PYCACHE_BYTECODE_FILE_RE = /\.(?:pyc|pyo)$/i;
const MAX_EXECUTABLE_MANIFEST_ENTRIES = 100_000;
export const EXECUTABLE_MANIFEST_VERSION = 2;
export const TRUSTED_EXECUTION_RECORDS_FILENAME = 'trusted-execution-records.json';
export const OFFICIAL_COMFY_RELEASE_VERSION = 'v0.3.27';
export const OFFICIAL_COMFY_RELEASE_SHA256 =
  'a855b6a96f00fd3a9504f886acfd29cba7d2dd46326c473c94b700d2d7e438e7';
const MAX_TRUST_RECORDS_BYTES = 16 * 1024 * 1024;
const AUTHENTICODE_CACHE_MAX = 256;

export const DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS = [
  'Python Software Foundation',
  'Hangzhou DeepSeek Artificial Intelligence Co., Ltd.',
  'Astral Software Inc.',
  'Anaconda, Inc.',
  'Continuum Analytics, Inc.',
  'Comfy Org',
  'Comfy-Org',
  'Drizzle',
] as const;

export const COMFY_DESKTOP_PUBLISHERS = [
  'Comfy Org',
  'Comfy-Org',
  'Drizzle',
] as const;

export type EnvSecurityErrorCode =
  | 'E_ENV_INVALID_PATH'
  | 'E_ENV_PATH_REPARSE_REJECTED'
  | 'E_ENV_UNTRUSTED_LAYOUT'
  | 'E_ENV_UNTRUSTED_ENTRYPOINT'
  | 'E_ENV_UNTRUSTED_PYTHON'
  | 'E_ENV_UNSAFE_EXTRA_MODEL_PATHS'
  | 'E_ENV_INVALID_BASE_URL'
  | 'E_ENV_REMOTE_BASE_URL_NOT_APPROVED'
  | 'E_ENV_REDIRECT_BLOCKED'
  | 'E_ENV_UNPINNED_TRANSPORT'
  | 'E_ENV_BUSY_QUEUE'
  | 'E_ENV_PERSIST_FAILED'
  | 'E_ENV_ROLLBACK_INCOMPLETE';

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
export function resolveSafeLocalRealDirSync(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  try {
    const res = validateLocalFilesystemPathSync(rawPath, {
      labelZh: '目录',
      requireExists: true,
      expectKind: 'dir',
      platform,
    });
    return res.realPath;
  } catch {
    return null;
  }
}

export function resolveSafeLocalRealFileSync(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  try {
    const res = validateLocalFilesystemPathSync(rawPath, {
      labelZh: '文件',
      requireExists: true,
      expectKind: 'file',
      platform,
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

function stripIpv6Zone(ip: string): string {
  const bare = stripIpv6Brackets(ip.trim());
  const zoneIdx = bare.indexOf('%');
  return zoneIdx >= 0 ? bare.slice(0, zoneIdx) : bare;
}

/**
 * Formats an HTTP(S) origin with RFC 3986 IPv6 bracket serialization (e.g. `http://[::1]:8188`).
 */
export function formatUrlOriginFromParts(
  protocol: 'http:' | 'https:',
  rawHostname: string,
  port: number,
): string {
  const bareHost = stripIpv6Brackets(rawHostname.trim());
  const hostLiteral = bareHost.includes(':') ? `[${bareHost}]` : bareHost;
  return new URL(`${protocol}//${hostLiteral}:${port}`).origin;
}

function isBlockedComfyIpv4Uint32(addr: number): boolean {
  const a = (addr >>> 24) & 0xff;
  const b = (addr >>> 16) & 0xff;
  // 0.0.0.0/8 ("this" network / unspecified), 169.254.0.0/16 (link-local & cloud metadata),
  // 224.0.0.0/4 (multicast), 240.0.0.0/4 (reserved + broadcast 255.255.255.255)
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a >= 224) return true;
  return false;
}

function extractEmbeddedIpv4FromIpv6Bytes(v6: Uint8Array): number | null {
  // IPv4-mapped ::ffff:0:0/96 (e.g. ::ffff:a9fe:a9fe, ::ffff:7f00:1, ::ffff:0:0)
  const isIpv4Mapped =
    v6[0] === 0 &&
    v6[1] === 0 &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0 &&
    v6[6] === 0 &&
    v6[7] === 0 &&
    v6[8] === 0 &&
    v6[9] === 0 &&
    v6[10] === 0xff &&
    v6[11] === 0xff;
  if (isIpv4Mapped) {
    return bytesToUint32(v6, 12);
  }

  // IPv4-translated ::ffff:0:0:0/96
  const isIpv4Translated =
    v6[0] === 0 &&
    v6[1] === 0 &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0 &&
    v6[6] === 0 &&
    v6[7] === 0 &&
    v6[8] === 0xff &&
    v6[9] === 0xff &&
    v6[10] === 0 &&
    v6[11] === 0;
  if (isIpv4Translated) {
    return bytesToUint32(v6, 12);
  }

  // Deprecated IPv4-compatible ::/96 (excluding :: and ::1)
  let first12Zero = true;
  for (let i = 0; i < 12; i += 1) {
    if (v6[i] !== 0) {
      first12Zero = false;
      break;
    }
  }
  if (first12Zero) {
    const tail = bytesToUint32(v6, 12);
    if (tail !== 0 && tail !== 1) {
      return tail;
    }
  }

  // NAT64 well-known prefix 64:ff9b::/96
  if (
    v6[0] === 0x00 &&
    v6[1] === 0x64 &&
    v6[2] === 0xff &&
    v6[3] === 0x9b &&
    v6[4] === 0 &&
    v6[5] === 0 &&
    v6[6] === 0 &&
    v6[7] === 0 &&
    v6[8] === 0 &&
    v6[9] === 0 &&
    v6[10] === 0 &&
    v6[11] === 0
  ) {
    return bytesToUint32(v6, 12);
  }

  // 6to4 2002::/16 embeds IPv4 in bytes 2..5
  if (v6[0] === 0x20 && v6[1] === 0x02) {
    return bytesToUint32(v6, 2);
  }

  // Teredo 2001:0000::/32 embeds inverted IPv4 in bytes 12..15
  if (v6[0] === 0x20 && v6[1] === 0x01 && v6[2] === 0x00 && v6[3] === 0x00) {
    return (~bytesToUint32(v6, 12)) >>> 0;
  }

  return null;
}

/**
 * Binary IPv4/IPv6 classifier for ComfyUI destination safety (W3R-05).
 * Unlike public-internet SSRF filtering, LAN RFC1918 and loopback remain permitted when authorized,
 * while unspecified (`0.0.0.0/8`, `::`), cloud metadata/link-local (`169.254.0.0/16`, `fe80::/10`),
 * multicast/reserved, and IPv6 embeddings thereof (`::ffff:a9fe:a9fe`, `::ffff:0:0`, NAT64, 6to4, Teredo)
 * are unconditionally rejected.
 */
export function isBlockedComfyDestinationIp(rawIp: string): boolean {
  const cleaned = stripIpv6Zone(rawIp);
  if (!cleaned) return true;

  const v4 = parseIpv4ToUint32(cleaned);
  if (v4 !== null) {
    return isBlockedComfyIpv4Uint32(v4);
  }

  const v6 = parseIpv6ToBytes(cleaned);
  if (!v6) return true;

  // Unspecified ::/128
  let allZero = true;
  for (let i = 0; i < 16; i += 1) {
    if (v6[i] !== 0) {
      allZero = false;
      break;
    }
  }
  if (allZero) return true;

  // Link-Local fe80::/10
  if (v6[0] === 0xfe && (v6[1]! & 0xc0) === 0x80) return true;
  // Deprecated Site-Local fec0::/10
  if (v6[0] === 0xfe && (v6[1]! & 0xc0) === 0xc0) return true;
  // Multicast ff00::/8
  if (v6[0] === 0xff) return true;
  // Local-use NAT64 64:ff9b:1::/48
  if (
    v6[0] === 0x00 &&
    v6[1] === 0x64 &&
    v6[2] === 0xff &&
    v6[3] === 0x9b &&
    v6[4] === 0 &&
    v6[5] === 1
  ) {
    return true;
  }

  const embeddedV4 = extractEmbeddedIpv4FromIpv6Bytes(v6);
  if (embeddedV4 !== null) {
    return isBlockedComfyIpv4Uint32(embeddedV4);
  }

  return false;
}

export function isLoopbackIp(rawIp: string): boolean {
  const cleaned = stripIpv6Zone(rawIp);
  if (!cleaned) return false;

  const v4 = parseIpv4ToUint32(cleaned);
  if (v4 !== null) {
    return ((v4 >>> 24) & 0xff) === 127;
  }

  const v6 = parseIpv6ToBytes(cleaned);
  if (!v6) return false;

  // ::1/128
  let first15Zero = true;
  for (let i = 0; i < 15; i += 1) {
    if (v6[i] !== 0) {
      first15Zero = false;
      break;
    }
  }
  if (first15Zero && v6[15] === 1) return true;

  // IPv4-mapped loopback ::ffff:127.0.0.0/104 (e.g. ::ffff:7f00:1)
  const isIpv4Mapped =
    v6[0] === 0 &&
    v6[1] === 0 &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0 &&
    v6[6] === 0 &&
    v6[7] === 0 &&
    v6[8] === 0 &&
    v6[9] === 0 &&
    v6[10] === 0xff &&
    v6[11] === 0xff;
  if (isIpv4Mapped) {
    return ((bytesToUint32(v6, 12) >>> 24) & 0xff) === 127;
  }

  return false;
}

export function isLoopbackHostname(rawHostname: string): boolean {
  const host = stripIpv6Brackets(rawHostname.trim().toLowerCase()).replace(/\.+$/, '');
  if (!host) return false;
  if (host === 'localhost') return true;
  return isLoopbackIp(host);
}

function isBlockedDestinationHost(rawHostname: string): boolean {
  const host = stripIpv6Brackets(rawHostname.trim().toLowerCase()).replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === '0.0.0.0' ||
    host === '::' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'metadata' ||
    host.endsWith('.metadata.google.internal')
  ) {
    return true;
  }
  const bare = stripIpv6Zone(host);
  if (parseIpv4ToUint32(bare) !== null || parseIpv6ToBytes(bare) !== null) {
    return isBlockedComfyDestinationIp(bare);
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

export interface ResolvedComfyDestination extends ValidatedComfyBaseUrl {
  readonly resolvedIps: readonly string[];
  readonly pinnedIp: string;
  readonly pinnedFamily: 4 | 6;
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

/**
 * W3R-05: Full outbound ComfyUI destination validation including DNS resolution and
 * binary IPv4/IPv6 classification of EVERY resolved address, returning a pinned IP
 * for socket-level DNS-rebinding defense.
 */
export async function resolveAndValidateComfyDestination(
  rawUrl: string,
  options?: {
    readonly allowRemote?: boolean;
    readonly trustedRemoteOrigins?: ReadonlySet<string>;
    readonly requireLoopback?: boolean;
    readonly dnsLookup?: DnsLookupFn;
  },
): Promise<ResolvedComfyDestination> {
  const validated = validateComfyBaseUrl(rawUrl, options);
  const bareHost = stripIpv6Zone(validated.hostname);

  const v4Literal = parseIpv4ToUint32(bareHost);
  const v6Literal = v4Literal === null ? parseIpv6ToBytes(bareHost) : null;
  if (v4Literal !== null || v6Literal !== null) {
    if (isBlockedComfyDestinationIp(bareHost)) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_BASE_URL',
        403,
        `ComfyUI 目标地址指向受限或不可路由 IP（${bareHost}），已拒绝连接。`,
      );
    }
    const pinnedFamily: 4 | 6 = v4Literal !== null ? 4 : 6;
    return {
      ...validated,
      resolvedIps: [bareHost],
      pinnedIp: bareHost,
      pinnedFamily,
    };
  }

  const lookupFn = options?.dnsLookup ?? defaultDnsLookup;
  let resolvedRaw: readonly string[];
  try {
    resolvedRaw = await lookupFn(validated.hostname);
  } catch (err) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_BASE_URL',
      400,
      `无法解析 ComfyUI 目标域名（${validated.hostname}）：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const resolvedIps = resolvedRaw.map((ip) => stripIpv6Zone(ip)).filter((ip) => ip.length > 0);
  if (resolvedIps.length === 0) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_BASE_URL',
      400,
      `ComfyUI 目标域名（${validated.hostname}）未返回任何有效 IP 地址，已拒绝连接。`,
    );
  }

  const explicitlyTrusted =
    options?.allowRemote === true ||
    Boolean(options?.trustedRemoteOrigins?.has(validated.origin));

  for (const ip of resolvedIps) {
    if (isBlockedComfyDestinationIp(ip)) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_BASE_URL',
        403,
        `ComfyUI 目标域名「${validated.hostname}」解析到受限地址（${ip}），已拦截防 SSRF。`,
      );
    }
    if (options?.requireLoopback === true && !isLoopbackIp(ip)) {
      throw new EnvSecurityError(
        'E_ENV_REMOTE_BASE_URL_NOT_APPROVED',
        403,
        `本地受管 ComfyUI 域名「${validated.hostname}」解析到非回环地址（${ip}），已拒绝。`,
      );
    }
    if (validated.isLoopback && !isLoopbackIp(ip) && !explicitlyTrusted) {
      throw new EnvSecurityError(
        'E_ENV_REMOTE_BASE_URL_NOT_APPROVED',
        403,
        `本地域名「${validated.hostname}」解析到非回环地址（${ip}），且远端目标未获授权，已拒绝。`,
      );
    }
  }

  const firstIp = resolvedIps[0]!;
  const pinnedFamily: 4 | 6 = parseIpv4ToUint32(firstIp) !== null ? 4 : 6;
  return {
    ...validated,
    resolvedIps,
    pinnedIp: firstIp,
    pinnedFamily,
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
  readonly realPath?: string;
  readonly pythonDllPath?: string;
  readonly pythonDllName?: string;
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
  let matchedDllPath: string | undefined;
  let matchedDllName: string | undefined;
  for (const dllName of pe.importedPythonDlls) {
    const dllPath = resolveSafeLocalRealFileSync(path.join(pyDir, dllName));
    if (!dllPath) continue;
    try {
      const dllBuf = readBoundedFilePrefixSync(dllPath, 64 * 1024);
      const dllPe = inspectPeBinaryBuffer(dllBuf);
      if (dllPe.isValidPe && dllPe.isDll) {
        matchedDllPath = dllPath;
        matchedDllName = dllName;
        break;
      }
    } catch {
      // keep checking
    }
  }
  if (!matchedDllPath || !matchedDllName) {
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
  return {
    ok: true,
    realPath: validFile.realPath,
    pythonDllPath: matchedDllPath,
    pythonDllName: matchedDllName,
  };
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
/* W3R-01: Independent Execution Trust Anchors & Host-Private Trust Store     */
/* -------------------------------------------------------------------------- */

export type AuthenticodeSignatureStatus =
  | 'Valid'
  | 'NotSigned'
  | 'HashMismatch'
  | 'NotTrusted'
  | 'NotSupportedFileFormat'
  | 'Incompatible'
  | 'VerifierError'
  | 'UnknownError';

export interface AuthenticodeSignatureInfo {
  readonly status: AuthenticodeSignatureStatus;
  readonly subject: string;
  readonly thumbprint?: string;
  readonly statusMessage?: string;
  readonly verifierError?: string;
}

export interface VerifyWindowsAuthenticodeOptions {
  readonly systemRoot?: string;
  readonly spawnImpl?: typeof spawn;
  readonly timeoutMs?: number;
  readonly bypassCache?: boolean;
}

export type AuthenticodeVerifier = (filePath: string) => Promise<AuthenticodeSignatureInfo>;

export type EntrypointTrustAnchorKind =
  | 'host_trust_record'
  | 'host_static_config'
  | 'os_registered_distro';

export type PythonTrustAnchorKind =
  | 'host_trust_record'
  | 'dsh_host_runtime'
  | 'dsh_host_runtime_venv'
  | 'os_authenticode'
  | 'os_authenticode_venv'
  | 'posix_system_runtime';

export type TrustRecordSourceKind =
  | 'bootstrap_managed'
  | 'host_static_config'
  | 'os_registered_distro'
  | 'operator_enrolled';

export type EntrypointReleaseVerificationKind =
  | 'pinned_official_release'
  | 'independent_release_manifest'
  | 'host_static_enrolled'
  | 'os_distro_enrolled'
  | 'operator_enrolled';

/**
 * W3R-01 Split Credential #1: Verified Python interpreter provenance only.
 * NEVER grants execution trust to `main.py` or any ComfyUI source tree.
 */
export interface VerifiedInterpreterTrustRecord {
  readonly schemaVersion: 2;
  readonly credentialKind: 'interpreter';
  readonly recordId: string;
  readonly sourceKind: TrustRecordSourceKind;
  readonly recordedAt: string;
  readonly installRootReal: string;
  readonly comfyCodeDir?: string;
  readonly pythonRealPath: string;
  readonly pythonAliasPath: string;
  readonly pythonSha256: string;
  readonly basePythonRealPath?: string;
  readonly basePythonSha256?: string;
  readonly pythonDllName?: string;
  readonly pythonDllSha256?: string;
}

/**
 * W3R-01 Split Credential #2: Verified ComfyUI entrypoint & full executable source manifest digests.
 * For `bootstrap_managed`, issued ONLY after verifying an independent release digest/signature.
 * Runnable cold-start / custom-node execution requires `installState === 'completed'` and a complete
 * `executableManifestVersion: 2` manifest covering all executable Python source in the release.
 */
export interface VerifiedEntrypointTrustRecord {
  readonly schemaVersion: 2;
  readonly credentialKind: 'entrypoint';
  readonly recordId: string;
  readonly sourceKind: TrustRecordSourceKind;
  readonly recordedAt: string;
  readonly installRootReal: string;
  readonly comfyCodeDir: string;
  readonly mainPyRealPath: string;
  readonly mainPySha256: string;
  readonly coreFileDigests: Readonly<Record<string, string>>;
  readonly singleFileAuthorizationVersion?: 1;
  readonly executableManifestVersion?: 2;
  readonly executableFileDigests?: Readonly<Record<string, string>>;
  readonly executableManifestSha256?: string;
  /** W3R5-02: Pip dependency manifest (`requirements.txt` + local `-r`/`-c` includes) derived from verified release archive. */
  readonly dependencyFileDigests?: Readonly<Record<string, string>>;
  readonly dependencyManifestSha256?: string;
  readonly releaseVersion?: string;
  readonly releaseArchiveSha256?: string;
  readonly releaseVerificationKind: EntrypointReleaseVerificationKind;
  readonly installState: 'staged_extract' | 'completed';
  readonly installCompletedAt?: string;
}

export type ExtensionTrustSourceKind =
  | 'custom_node_managed'
  | 'host_static_config'
  | 'os_registered_distro'
  | 'operator_enrolled';

/**
 * W3R-01 Split Credential #3: Independently authorized extension inside `<comfyCodeDir>/custom_nodes/<dirName>`.
 * Kept completely separate from the official ComfyUI release entrypoint manifest so authorized extensions
 * can be installed/toggled independently while unauthorized drops or tampering inside extensions are rejected.
 */
export interface VerifiedExtensionTrustRecord {
  readonly schemaVersion: 2;
  readonly credentialKind: 'extension';
  readonly recordId: string;
  readonly sourceKind: ExtensionTrustSourceKind;
  readonly recordedAt: string;
  readonly installRootReal: string;
  readonly comfyCodeDir: string;
  readonly extensionDirName: string;
  /** Whether the authorized extension under `custom_nodes/` is a directory package or a single loadable file. */
  readonly extensionEntryKind?: 'dir' | 'file';
  readonly nodeId?: string;
  readonly pinnedTag?: string;
  readonly archiveSha256?: string;
  readonly executableManifestVersion: 2;
  readonly executableFileDigests: Readonly<Record<string, string>>;
  readonly executableManifestSha256: string;
}

/**
 * Legacy v1 combined record format (from prior revisions that could prematurely issue
 * records during `.venv` creation). Never grants bootstrap entrypoint trust unless upgraded
 * after re-verifying the full release content against an independently trusted release archive/manifest.
 */
export interface LegacyManagedInstallTrustRecord {
  readonly schemaVersion: 1;
  readonly recordId: string;
  readonly sourceKind: TrustRecordSourceKind;
  readonly recordedAt: string;
  readonly installRootReal: string;
  readonly comfyCodeDir: string;
  readonly mainPyRealPath?: string;
  readonly mainPySha256?: string;
  readonly coreFileDigests?: Readonly<Record<string, string>>;
  readonly pythonRealPath?: string;
  readonly pythonAliasPath?: string;
  readonly pythonSha256?: string;
  readonly basePythonRealPath?: string;
  readonly basePythonSha256?: string;
  readonly pythonDllName?: string;
  readonly pythonDllSha256?: string;
  readonly releaseArchiveSha256?: string;
}

export type ManagedInstallTrustRecord =
  | VerifiedInterpreterTrustRecord
  | VerifiedEntrypointTrustRecord
  | VerifiedExtensionTrustRecord
  | LegacyManagedInstallTrustRecord;

export interface ApprovedExtensionAuthorization {
  readonly extensionDirName: string;
  readonly sourceKind?: Exclude<ExtensionTrustSourceKind, 'custom_node_managed'>;
  readonly nodeId?: string;
  readonly pinnedTag?: string;
  readonly archiveSha256?: string;
  /** Independently obtained expected executable source digest map (relPosix -> sha256). */
  readonly executableFileDigests?: Readonly<Record<string, string>>;
  /** Expected manifest digest corresponding to `executableFileDigests`. */
  readonly executableManifestSha256?: string;
  /** Independently verified extension archive bytes (must match `archiveSha256`). */
  readonly verifiedArchiveBytes?: Buffer;
  /** Independently verified extension archive file path (must match `archiveSha256`). */
  readonly verifiedArchivePath?: string;
}

export interface ExecutionTrustContext {
  /** Host-owned DSH home directory (never from HTTP env/apply). */
  readonly dshHome?: string;
  /** Host-private state directory holding `trusted-execution-records.json` (outside user install tree). */
  readonly hostStateDir?: string;
  /** Explicit Host-private trust records (in-memory or test fixture). */
  readonly trustRecords?: readonly ManagedInstallTrustRecord[];
  /** Independently obtained trusted ComfyUI release archive SHA-256 digests (always includes official pinned v0.3.27). */
  readonly trustedReleaseDigests?: readonly string[];
  /** Independently verified ComfyUI release ZIP buffers available for upgrading legacy v1 / manifest-less v2 credentials. */
  readonly verifiedReleaseArchives?: readonly Buffer[];
  /** Independently verified ComfyUI release ZIP file paths on disk available for upgrading legacy credentials. */
  readonly verifiedReleaseArchivePaths?: readonly string[];
  /** Independently verified expected executable file digest maps keyed by release archive SHA-256. */
  readonly verifiedReleaseManifests?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Optional Host resolver fetching an independently verified release archive buffer for a trusted SHA-256. */
  readonly resolveVerifiedReleaseArchive?: (releaseArchiveSha256: string) => Promise<Buffer | null>;
  /** Independently authorized third-party extensions allowed during first enrollment of static/OS installations. */
  readonly authorizedExtensions?: readonly ApprovedExtensionAuthorization[];
  /** Operator-configured static ComfyUI install path from Host config (`cordis.patch.yml`), never HTTP. */
  readonly hostConfiguredInstallDir?: string;
  /** Operator-configured static Python path from Host config (`cordis.patch.yml`), never HTTP. */
  readonly hostConfiguredPythonPath?: string;
  /** OS Authenticode signature verifier (defaults to real Windows Get-AuthenticodeSignature). */
  readonly verifyAuthenticode?: AuthenticodeVerifier;
  /** Explicit allowlist of trusted Authenticode publisher CN/O values. */
  readonly trustedPublishers?: readonly string[];
  /** OS-registered supported distro roots (ComfyUI Desktop / Stability Matrix) for isolated testing. */
  readonly osRegisteredDistroRoots?: readonly string[];
  /** Disable reading real OS %APPDATA%/%LOCALAPPDATA% distro registries (used in isolated unit tests). */
  readonly disableOsDistroDiscovery?: boolean;
}

const authenticodeCache = new Map<string, AuthenticodeSignatureInfo>();

export function clearAuthenticodeCacheForTest(): void {
  authenticodeCache.clear();
}

const CACHEABLE_AUTHENTICODE_STATUSES = new Set<AuthenticodeSignatureStatus>([
  'Valid',
  'NotSigned',
  'HashMismatch',
  'NotTrusted',
  'NotSupportedFileFormat',
  'Incompatible',
]);

export async function computeFileSha256Hex(filePath: string): Promise<string> {
  const fh = await open(filePath, 'r');
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let pos = 0;
    while (true) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
      if (bytesRead <= 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

function sha256Equal(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b || a.length !== 64 || b.length !== 64) return false;
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function normalizePathCmp(p: string, platform: NodeJS.Platform): string {
  const norm = path.normalize(p);
  return platform === 'win32' ? norm.toLowerCase() : norm;
}

function parseX500SubjectValues(subject: string): readonly string[] {
  const values: string[] = [];
  const re = /(?:^|,\s*)(CN|O)\s*=\s*(?:"([^"]+)"|([^,]+))/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(subject)) !== null) {
    const val = (match[2] ?? match[3] ?? '').trim();
    if (val) values.push(val);
  }
  return values;
}

export function isTrustedAuthenticodeSubject(
  subject: string,
  trustedPublishers: readonly string[] = DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS,
): boolean {
  if (!subject.trim()) return false;
  const rdnValues = parseX500SubjectValues(subject);
  if (rdnValues.length === 0) return false;
  const allowed = new Set(trustedPublishers.map((p) => p.trim().toLowerCase()).filter(Boolean));
  return rdnValues.some((v) => allowed.has(v.toLowerCase()));
}

function buildPinnedWindowsPowerShellEnv(
  systemModulesDir: string,
  extra: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    // Strip any inherited PSModulePath (e.g., PowerShell 7 / VS Code / custom overrides)
    // so Windows PowerShell 5.1 resolves Microsoft.PowerShell.Security strictly from SystemRoot!
    if (k.toLowerCase() === 'psmodulepath') continue;
    if (v !== undefined) env[k] = v;
  }
  env.PSModulePath = systemModulesDir;
  for (const [k, v] of Object.entries(extra)) {
    env[k] = v;
  }
  return env;
}

export async function verifyWindowsAuthenticodeSignature(
  filePath: string,
  options?: VerifyWindowsAuthenticodeOptions,
): Promise<AuthenticodeSignatureInfo> {
  if (process.platform !== 'win32') {
    return {
      status: 'VerifierError',
      subject: '',
      verifierError: 'Authenticode signature verification is only available on Windows.',
    };
  }
  let realFile: string;
  let st: { size: number; mtimeMs: number };
  let digest: string;
  try {
    realFile = await realpath(filePath);
    const s = await stat(realFile);
    if (!s.isFile()) {
      return {
        status: 'VerifierError',
        subject: '',
        verifierError: `Target path is not a regular file: ${realFile}`,
      };
    }
    st = { size: s.size, mtimeMs: s.mtimeMs };
    digest = await computeFileSha256Hex(realFile);
  } catch (err) {
    return {
      status: 'VerifierError',
      subject: '',
      verifierError: `Unable to stat/hash target file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const cacheKey = `${realFile.toLowerCase()}|${st.size}|${st.mtimeMs}|${digest}`;
  if (!options?.bypassCache && !options?.spawnImpl && !options?.systemRoot) {
    const cached = authenticodeCache.get(cacheKey);
    if (cached) return cached;
  }

  const systemRoot =
    options?.systemRoot?.trim() ||
    process.env.SystemRoot?.trim() ||
    process.env.windir?.trim() ||
    'C:\\Windows';
  const psDir = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const psExe = path.win32.join(psDir, 'powershell.exe');
  const systemModulesDir = path.win32.join(psDir, 'Modules');
  const secModuleManifest = path.win32.join(
    systemModulesDir,
    'Microsoft.PowerShell.Security',
    'Microsoft.PowerShell.Security.psd1',
  );
  const utilModuleManifest = path.win32.join(
    systemModulesDir,
    'Microsoft.PowerShell.Utility',
    'Microsoft.PowerShell.Utility.psd1',
  );

  // Verify the system PowerShell executable & module manifests exist when using default spawner
  if (!options?.spawnImpl) {
    if (!existsSync(psExe) || !existsSync(secModuleManifest)) {
      return {
        status: 'VerifierError',
        subject: '',
        verifierError: `Missing Windows system Authenticode verifier components under ${psDir}`,
      };
    }
  }

  const psScript =
    "$ErrorActionPreference='Stop';" +
    'Import-Module -Name $env:COMFY_VERIFY_SEC_MODULE -ErrorAction Stop;' +
    'Import-Module -Name $env:COMFY_VERIFY_UTIL_MODULE -ErrorAction Stop;' +
    '$s=Get-AuthenticodeSignature -LiteralPath $env:COMFY_VERIFY_TARGET -ErrorAction Stop;' +
    '[pscustomobject]@{status=[string]$s.Status;statusMessage=[string]$s.StatusMessage;subject=[string]$s.SignerCertificate.Subject;thumbprint=[string]$s.SignerCertificate.Thumbprint}|ConvertTo-Json -Compress';

  const spawnFn = options?.spawnImpl ?? spawn;
  const timeoutMs = Math.max(500, options?.timeoutMs ?? 10_000);

  const result = await new Promise<AuthenticodeSignatureInfo>((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let settled = false;
    const finish = (info: AuthenticodeSignatureInfo) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(info);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnFn(
        psExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: buildPinnedWindowsPowerShellEnv(systemModulesDir, {
            COMFY_VERIFY_TARGET: realFile,
            COMFY_VERIFY_SEC_MODULE: secModuleManifest,
            COMFY_VERIFY_UTIL_MODULE: utilModuleManifest,
          }),
        },
      );
    } catch (err) {
      resolve({
        status: 'VerifierError',
        subject: '',
        verifierError: `Failed to spawn Windows Authenticode verifier: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish({
        status: 'VerifierError',
        subject: '',
        verifierError: `Windows Authenticode verifier timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => {
      stdoutChunks.push(d);
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderrBytes < 8192) {
        const take = d.subarray(0, 8192 - stderrBytes);
        stderrChunks.push(take);
        stderrBytes += take.length;
      }
    });
    child.on('error', (err) =>
      finish({
        status: 'VerifierError',
        subject: '',
        verifierError: `Windows Authenticode verifier process error: ${err.message}`,
      }),
    );
    child.on('close', (code) => {
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        finish({
          status: 'VerifierError',
          subject: '',
          verifierError: `Windows Authenticode verifier exited with code ${String(code)}${stderrText ? `: ${stderrText.slice(0, 500)}` : ''}`,
        });
        return;
      }
      try {
        const raw = Buffer.concat(stdoutChunks).toString('utf8').trim();
        const parsed = JSON.parse(raw) as {
          status?: string;
          statusMessage?: string;
          subject?: string;
          thumbprint?: string;
        };
        const statusMessage =
          typeof parsed.statusMessage === 'string' && parsed.statusMessage.trim()
            ? parsed.statusMessage.trim()
            : undefined;
        const subject = typeof parsed.subject === 'string' ? parsed.subject : '';
        const thumbprint =
          typeof parsed.thumbprint === 'string' && parsed.thumbprint ? parsed.thumbprint : undefined;
        if (
          parsed.status === 'Valid' ||
          parsed.status === 'NotSigned' ||
          parsed.status === 'HashMismatch' ||
          parsed.status === 'NotTrusted' ||
          parsed.status === 'NotSupportedFileFormat' ||
          parsed.status === 'Incompatible' ||
          parsed.status === 'UnknownError'
        ) {
          finish({
            status: parsed.status,
            subject,
            ...(thumbprint ? { thumbprint } : {}),
            ...(statusMessage ? { statusMessage } : {}),
          });
          return;
        }
        finish({
          status: 'VerifierError',
          subject: '',
          verifierError: `Unexpected Authenticode status from verifier: ${String(parsed.status ?? '')}`,
        });
      } catch (err) {
        finish({
          status: 'VerifierError',
          subject: '',
          verifierError: `Failed to parse Authenticode verifier JSON output: ${err instanceof Error ? err.message : String(err)}${stderrText ? ` (stderr: ${stderrText.slice(0, 300)})` : ''}`,
        });
      }
    });
  });

  // Never cache transient verifier faults or UnknownError so a momentary OS/module glitch
  // never poisons subsequent verifications!
  if (
    !options?.bypassCache &&
    !options?.spawnImpl &&
    !options?.systemRoot &&
    CACHEABLE_AUTHENTICODE_STATUSES.has(result.status)
  ) {
    if (authenticodeCache.size >= AUTHENTICODE_CACHE_MAX) {
      const firstKey = authenticodeCache.keys().next().value;
      if (firstKey !== undefined) authenticodeCache.delete(firstKey);
    }
    authenticodeCache.set(cacheKey, result);
  }
  return result;
}

function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value.trim());
}

function isValidTrustRecordObject(r: unknown): r is ManagedInstallTrustRecord {
  if (!r || typeof r !== 'object') return false;
  const rec = r as Record<string, unknown>;
  if (typeof rec.recordId !== 'string' || !rec.recordId.trim()) return false;
  if (typeof rec.installRootReal !== 'string' || !rec.installRootReal.trim()) return false;
  if (rec.schemaVersion === 2) {
    if (rec.credentialKind === 'interpreter') {
      return (
        typeof rec.pythonRealPath === 'string' &&
        typeof rec.pythonAliasPath === 'string' &&
        isValidSha256Hex(rec.pythonSha256)
      );
    }
    if (rec.credentialKind === 'entrypoint') {
      return (
        typeof rec.comfyCodeDir === 'string' &&
        typeof rec.mainPyRealPath === 'string' &&
        isValidSha256Hex(rec.mainPySha256) &&
        Boolean(rec.coreFileDigests && typeof rec.coreFileDigests === 'object') &&
        (rec.installState === 'completed' || rec.installState === 'staged_extract')
      );
    }
    if (rec.credentialKind === 'extension') {
      return (
        typeof rec.comfyCodeDir === 'string' &&
        typeof rec.extensionDirName === 'string' &&
        rec.extensionDirName.trim().length > 0 &&
        rec.executableManifestVersion === EXECUTABLE_MANIFEST_VERSION &&
        Boolean(rec.executableFileDigests && typeof rec.executableFileDigests === 'object') &&
        isValidSha256Hex(rec.executableManifestSha256)
      );
    }
    return false;
  }
  if (rec.schemaVersion === 1) {
    return typeof rec.comfyCodeDir === 'string';
  }
  return false;
}

export async function loadManagedInstallTrustRecords(
  hostStateDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<readonly ManagedInstallTrustRecord[]> {
  if (!hostStateDir?.trim()) return [];
  let stateDirReal: string;
  try {
    const validated = await validateLocalFilesystemPath(hostStateDir, {
      labelZh: '宿主可信记录目录',
      requireExists: true,
      expectKind: 'dir',
      platform,
    });
    stateDirReal = validated.realPath;
  } catch {
    return [];
  }
  const filePath = path.join(stateDirReal, TRUSTED_EXECUTION_RECORDS_FILENAME);
  if (!existsSync(filePath)) return [];
  try {
    const validatedFile = await validateLocalFilesystemPath(filePath, {
      labelZh: '宿主执行信任记录',
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    const st = await stat(validatedFile.realPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_TRUST_RECORDS_BYTES) return [];
    const parsed = JSON.parse(await readFile(validatedFile.realPath, 'utf8')) as {
      schemaVersion?: number;
      records?: unknown[];
    };
    if (
      !parsed ||
      (parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2) ||
      !Array.isArray(parsed.records)
    ) {
      return [];
    }
    return parsed.records.filter(isValidTrustRecordObject);
  } catch {
    return [];
  }
}

async function writeTrustRecordsFileAtomically(
  stateDirReal: string,
  records: readonly ManagedInstallTrustRecord[],
): Promise<void> {
  const destPath = path.join(stateDirReal, TRUSTED_EXECUTION_RECORDS_FILENAME);
  const tmpPath = `${destPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(
      tmpPath,
      JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), records }, null, 2),
      'utf8',
    );
    await rename(tmpPath, destPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function upsertManagedInstallTrustRecord(
  hostStateDir: string,
  record: ManagedInstallTrustRecord,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  return upsertTrustRecords(hostStateDir, [record], platform);
}

async function upsertTrustRecords(
  hostStateDir: string,
  records: readonly ManagedInstallTrustRecord[],
  platform: NodeJS.Platform,
): Promise<void> {
  const validatedDir = await validateLocalFilesystemPath(hostStateDir, {
    labelZh: '宿主可信记录目录',
    requireExists: false,
    platform,
  });
  await mkdir(validatedDir.realPath, { recursive: true, mode: 0o700 });
  let merged = await loadManagedInstallTrustRecords(validatedDir.realPath, platform);
  for (const record of records) {
    merged = [...merged.filter((r) => keepOtherTrustRecord(r, record, platform)), record];
  }
  await writeTrustRecordsFileAtomically(validatedDir.realPath, merged);
}

function keepOtherTrustRecord(r: ManagedInstallTrustRecord, record: ManagedInstallTrustRecord, platform: NodeJS.Platform): boolean {
  if (r.recordId === record.recordId) return false;
  if (record.schemaVersion === 2 && record.credentialKind === 'interpreter') {
    // Only replace matching interpreter credentials; NEVER touch entrypoint credentials!
    if (r.schemaVersion === 2 && r.credentialKind === 'interpreter') {
      const samePy =
        normalizePathCmp(r.pythonRealPath, platform) ===
        normalizePathCmp(record.pythonRealPath, platform);
      const sameRoot =
        normalizePathCmp(r.installRootReal, platform) ===
        normalizePathCmp(record.installRootReal, platform);
      return !(samePy && sameRoot);
    }
    return true;
  }
  if (record.schemaVersion === 2 && record.credentialKind === 'entrypoint') {
    // Replace matching entrypoint credentials (and obsolete v1 records) for the same comfyCodeDir; preserve interpreter & extension credentials!
    if (
      (r.schemaVersion === 2 && r.credentialKind === 'entrypoint') ||
      r.schemaVersion === 1
    ) {
      return (
        normalizePathCmp(r.comfyCodeDir, platform) !==
        normalizePathCmp(record.comfyCodeDir, platform)
      );
    }
    return true;
  }
  if (record.schemaVersion === 2 && record.credentialKind === 'extension') {
    // Replace matching extension credentials for the same (comfyCodeDir, extensionDirName); preserve all others!
    if (r.schemaVersion === 2 && r.credentialKind === 'extension') {
      const sameCode =
        normalizePathCmp(r.comfyCodeDir, platform) ===
        normalizePathCmp(record.comfyCodeDir, platform);
      const sameExt =
        normalizePathCmp(r.extensionDirName, platform) ===
        normalizePathCmp(record.extensionDirName, platform);
      return !(sameCode && sameExt);
    }
    return true;
  }
  // Legacy v1 fallback
  if (r.schemaVersion === 1 && record.schemaVersion === 1) {
    return (
      normalizePathCmp(r.comfyCodeDir, platform) !==
      normalizePathCmp(record.comfyCodeDir, platform)
    );
  }
  return true;
}

export const upsertVerifiedInterpreterTrustRecord = upsertManagedInstallTrustRecord;
export const upsertVerifiedEntrypointTrustRecord = upsertManagedInstallTrustRecord;
export const upsertVerifiedExtensionTrustRecord = upsertManagedInstallTrustRecord;

export interface ExecutableSourceManifest {
  readonly executableFileDigests: Readonly<Record<string, string>>;
  readonly executableManifestSha256: string;
}

export function computeExecutableManifestSha256(
  digests: Readonly<Record<string, string>>,
): string {
  const hash = createHash('sha256');
  const keys = Object.keys(digests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const rel of keys) {
    const sha = digests[rel]?.trim().toLowerCase() ?? '';
    hash.update(`${rel}\0${sha}\n`, 'utf8');
  }
  return hash.digest('hex');
}

function normalizeManifestRelKey(relPosix: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? relPosix.toLowerCase() : relPosix;
}

function isValidManifestRelPath(relPosix: string): boolean {
  if (!relPosix || relPosix.startsWith('/') || relPosix.includes('\\') || relPosix.includes('\0')) {
    return false;
  }
  const segs = relPosix.split('/');
  return segs.every((s) => s.length > 0 && s !== '.' && s !== '..');
}

/**
 * Collects a complete deterministic relative-path -> SHA-256 manifest for all executable Python/native
 * files under `rootDir`. Rejects any symlink/reparse point encountered during traversal.
 * When `excludeCustomNodeSubdirs` is true (official ComfyUI release tree), files directly under
 * `custom_nodes/` (e.g. `custom_nodes/websocket_image_save.py`) are INCLUDED in the official manifest,
 * while subdirectories `custom_nodes/<ext>/` are excluded so independently authorized extensions are
 * verified via separate `VerifiedExtensionTrustRecord` credentials.
 */
export async function collectExecutableSourceManifestForDirectory(
  rootDir: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly excludeCustomNodeSubdirs?: boolean;
    readonly excludeCustomNodeSingleFiles?: ReadonlySet<string>;
    readonly labelZh?: string;
  } = {},
): Promise<ExecutableSourceManifest> {
  const platform = options.platform ?? process.platform;
  const excludeCustomNodeSubdirs = options.excludeCustomNodeSubdirs === true;
  const excludedSingleFiles = options.excludeCustomNodeSingleFiles;
  const labelZh = options.labelZh ?? 'ComfyUI 源码目录';

  const validatedRoot = await validateLocalFilesystemPath(rootDir, {
    labelZh,
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const rootReal = validatedRoot.realPath;
  const digests: Record<string, string> = Object.create(null);
  const seenNormalizedKeys = new Set<string>();
  let visitedEntries = 0;

  const walk = async (dirPath: string, relPrefix: string, insidePycache: boolean): Promise<void> => {
    const entries = await readdir(dirPath, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > MAX_EXECUTABLE_MANIFEST_ENTRIES) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}文件条目数超出安全扫描上限（${MAX_EXECUTABLE_MANIFEST_ENTRIES}），已拒绝核验。`,
        );
      }

      const fullPath = path.join(dirPath, entry.name);
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink()) {
        // Always reject any symlinked executable file or any symlink inside custom_nodes / nested code packages!
        if (
          EXECUTABLE_PYTHON_FILE_RE.test(entry.name) ||
          relPrefix !== '' ||
          COMFY_REQUIRED_CORE_DIRS.includes(entry.name as (typeof COMFY_REQUIRED_CORE_DIRS)[number]) ||
          entry.name === 'custom_nodes' ||
          entry.name === '__pycache__'
        ) {
          throw new EnvSecurityError(
            'E_ENV_UNTRUSTED_ENTRYPOINT',
            400,
            `${labelZh}包含符号链接/目录联接「${relPosix}」，拒绝作为可信可执行源码。`,
          );
        }
        // Top-level directory junction (e.g. Stability Matrix `models/` or `output/`):
        // Allow ONLY if it resolves to a directory containing ZERO executable Python/loadable files!
        let symStat: Awaited<ReturnType<typeof stat>>;
        try {
          symStat = await stat(fullPath);
        } catch {
          throw new EnvSecurityError(
            'E_ENV_UNTRUSTED_ENTRYPOINT',
            400,
            `${labelZh}包含无法核验的符号链接「${relPosix}」，已拒绝。`,
          );
        }
        if (symStat.isDirectory()) {
          const checkQueue: string[] = [fullPath];
          let symVisited = 0;
          while (checkQueue.length > 0) {
            const cur = checkQueue.pop()!;
            const subEntries = await readdir(cur, { withFileTypes: true });
            for (const sub of subEntries) {
              symVisited += 1;
              if (symVisited > 4096 || sub.isSymbolicLink() || EXECUTABLE_PYTHON_FILE_RE.test(sub.name)) {
                throw new EnvSecurityError(
                  'E_ENV_UNTRUSTED_ENTRYPOINT',
                  400,
                  `${labelZh}的目录联接「${relPosix}」包含可执行源码或嵌套链接，拒绝信任。`,
                );
              }
              if (sub.isDirectory()) {
                checkQueue.push(path.join(cur, sub.name));
              }
            }
          }
          continue;
        }
        // Non-executable non-directory symlink (e.g. `extra_model_paths.yaml`) is handled by its dedicated auditor
        continue;
      }

      if (entry.isDirectory()) {
        // When scanning the official ComfyUI release tree, subdirectories inside `custom_nodes/`
        // belong to independently authorized extensions and are verified separately.
        const isCustomNodeSubdir =
          excludeCustomNodeSubdirs &&
          relPrefix === 'custom_nodes' &&
          entry.name !== '__pycache__';
        if (isCustomNodeSubdir) {
          continue;
        }
        await walk(fullPath, relPosix, insidePycache || entry.name === '__pycache__');
        continue;
      }

      if (!entry.isFile()) continue;
      if (!EXECUTABLE_PYTHON_FILE_RE.test(entry.name)) continue;
      if (
        excludeCustomNodeSubdirs &&
        relPrefix === 'custom_nodes' &&
        excludedSingleFiles &&
        excludedSingleFiles.has(normalizeManifestRelKey(entry.name, platform))
      ) {
        continue;
      }
      if (insidePycache && PYCACHE_BYTECODE_FILE_RE.test(entry.name)) {
        // Managed child launches pass `-B -X pycache_prefix=...` so Python never loads/writes
        // `__pycache__/*.pyc|*.pyo` inside the code tree; still flag any `.py`/`.pyd`/`.dll` dropped there.
        continue;
      }

      // Ancestor directories from `rootReal` down to `dirPath` were already verified non-symlink via
      // `validateLocalFilesystemPath(rootDir)` and per-directory `entry.isSymbolicLink()` checks.
      // Verify the leaf directly with `lstat` + `realpath` + boundary check without re-lstat-ing every
      // volume-root ancestor prefix per file.
      const leafLstat = await lstat(fullPath);
      if (leafLstat.isSymbolicLink() || !leafLstat.isFile()) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}文件「${relPosix}」为符号链接或非常规文件，已拒绝。`,
        );
      }
      const leafRealPath = await realpath(fullPath);
      assertRealMatchesLocalVolume(fullPath, leafRealPath, `${labelZh} ${relPosix}`, platform);
      if (!isPathInsideRoot(rootReal, leafRealPath)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}文件「${relPosix}」越出根目录边界，已拒绝。`,
        );
      }
      const normKey = normalizeManifestRelKey(relPosix, platform);
      if (seenNormalizedKeys.has(normKey)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}存在大小写冲突的可执行文件路径「${relPosix}」，已拒绝。`,
        );
      }
      seenNormalizedKeys.add(normKey);
      digests[relPosix] = await computeFileSha256Hex(leafRealPath);
    }
  };

  await walk(rootReal, '', false);

  const sortedDigests: Record<string, string> = {};
  for (const key of Object.keys(digests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    sortedDigests[key] = digests[key]!;
  }
  return {
    executableFileDigests: sortedDigests,
    executableManifestSha256: computeExecutableManifestSha256(sortedDigests),
  };
}

export async function collectComfyExecutableSourceManifest(
  comfyCodeDir: string,
  platform: NodeJS.Platform = process.platform,
  options?: { readonly excludeCustomNodeSingleFiles?: readonly string[] | ReadonlySet<string> },
): Promise<ExecutableSourceManifest> {
  let excludedSet: ReadonlySet<string> | undefined;
  if (options?.excludeCustomNodeSingleFiles) {
    const normSet = new Set<string>();
    for (const name of options.excludeCustomNodeSingleFiles) {
      if (name) normSet.add(normalizeManifestRelKey(name, platform));
    }
    if (normSet.size > 0) excludedSet = normSet;
  }
  return await collectExecutableSourceManifestForDirectory(comfyCodeDir, {
    platform,
    excludeCustomNodeSubdirs: true,
    ...(excludedSet ? { excludeCustomNodeSingleFiles: excludedSet } : {}),
    labelZh: 'ComfyUI 发行源码目录',
  });
}

/**
 * Computes the expected official executable Python source manifest directly from a verified
 * ComfyUI release ZIP buffer in memory (stripping a single common top-level archive folder,
 * matching `extractZipBufferSafe` semantics).
 */
export function computeExecutableSourceManifestFromZipBuffer(
  zipBytes: Buffer,
  options?: { readonly stripSingleTopFolder?: boolean; readonly excludeCustomNodeSubdirs?: boolean },
): ExecutableSourceManifest {
  const stripSingleTopFolder = options?.stripSingleTopFolder !== false;
  const excludeCustomNodeSubdirs = options?.excludeCustomNodeSubdirs !== false;

  if (zipBytes.length < 22) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档体积异常，无法提取可执行源码清单。');
  }
  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBytes.length - 65_557);
  for (let pos = zipBytes.length - 22; pos >= minSearch; pos -= 1) {
    if (zipBytes.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档缺少有效 ZIP EOCD，无法提取可执行源码清单。');
  }
  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (
    totalEntries === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff ||
    totalEntries > MAX_EXECUTABLE_MANIFEST_ENTRIES ||
    centralDirOffset + centralDirSize > eocdOffset
  ) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档中央目录越界或超限，无法核验清单。');
  }

  interface ParsedZipEntry {
    readonly segments: readonly string[];
    readonly isDirectory: boolean;
    readonly method: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly localHeaderOffset: number;
  }

  const parsedEntries: ParsedZipEntry[] = [];
  let cursor = centralDirOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > centralDirOffset + centralDirSize || zipBytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档中央目录损坏，无法提取源码清单。');
    }
    const method = zipBytes.readUInt16LE(cursor + 10);
    const compressedSize = zipBytes.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const externalAttr = zipBytes.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > centralDirOffset + centralDirSize) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档文件名越界。');
    }
    const rawName = zipBytes.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    // Reject Unix symlink mode (0o120000) inside release archive
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含符号链接条目「${rawName}」，已拒绝。`);
    }
    if (rawName.includes('\0') || rawName.startsWith('/') || rawName.startsWith('\\') || /^[a-zA-Z]:/.test(rawName)) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含非法路径条目「${rawName}」。`);
    }
    const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\');
    const segments = rawName.replace(/\\/g, '/').split('/').filter(Boolean);
    if (segments.some((s) => s === '.' || s === '..')) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含路径穿越条目「${rawName}」。`);
    }
    if (segments.length === 0) continue;
    parsedEntries.push({
      segments,
      isDirectory,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  let stripTopPrefix: string | null = null;
  if (stripSingleTopFolder && parsedEntries.length > 0) {
    const firstRoot = parsedEntries[0]!.segments[0]!;
    const allShareRoot = parsedEntries.every(
      (e) => e.segments[0] === firstRoot && (e.isDirectory || e.segments.length >= 2),
    );
    if (allShareRoot) {
      stripTopPrefix = firstRoot;
    }
  }

  const digests: Record<string, string> = Object.create(null);
  for (const item of parsedEntries) {
    if (item.isDirectory) continue;
    const effectiveSegs = stripTopPrefix ? item.segments.slice(1) : item.segments;
    if (effectiveSegs.length === 0) continue;

    // Exclude custom_nodes/<subdir>/** from the official release manifest
    if (
      excludeCustomNodeSubdirs &&
      effectiveSegs.length >= 3 &&
      effectiveSegs[0] === 'custom_nodes' &&
      effectiveSegs[1] !== '__pycache__'
    ) {
      continue;
    }
    const fileName = effectiveSegs[effectiveSegs.length - 1]!;
    if (!EXECUTABLE_PYTHON_FILE_RE.test(fileName)) continue;
    const insidePycache = effectiveSegs.slice(0, -1).includes('__pycache__');
    if (insidePycache && PYCACHE_BYTECODE_FILE_RE.test(fileName)) continue;

    const relPosix = effectiveSegs.join('/');
    if (item.localHeaderOffset + 30 > zipBytes.length || zipBytes.readUInt32LE(item.localHeaderOffset) !== 0x04034b50) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档局部头损坏：${relPosix}`);
    }
    const localNameLen = zipBytes.readUInt16LE(item.localHeaderOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(item.localHeaderOffset + 28);
    const dataStart = item.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + item.compressedSize;
    if (dataEnd > zipBytes.length) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档压缩数据越界：${relPosix}`);
    }
    const compressedSlice = zipBytes.subarray(dataStart, dataEnd);
    let rawContent: Buffer;
    if (item.method === 0) {
      rawContent = compressedSlice;
    } else if (item.method === 8) {
      rawContent = inflateRawSync(compressedSlice, { maxOutputLength: Math.max(item.uncompressedSize + 1024, 64 * 1024 * 1024) });
    } else {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含不支持的压缩方式（${item.method}）：${relPosix}`);
    }
    digests[relPosix] = createHash('sha256').update(rawContent).digest('hex');
  }

  const sortedDigests: Record<string, string> = {};
  for (const key of Object.keys(digests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    sortedDigests[key] = digests[key]!;
  }
  return {
    executableFileDigests: sortedDigests,
    executableManifestSha256: computeExecutableManifestSha256(sortedDigests),
  };
}

export interface ReleaseDependencyManifest {
  readonly dependencyFileDigests: Readonly<Record<string, string>>;
  readonly dependencyManifestSha256: string;
}

const PIP_COMMENT_RE = /(?:^|\s+)#.*$/;
const PIP_ENV_VAR_RE = /\$\{[A-Z0-9_]+\}/;

const PIP_SHORT_VALUE_OPTIONS = new Set(['r', 'c', 'i', 'e', 'f', 'C']);
const PIP_LONG_VALUE_OPTIONS = [
  '--requirement',
  '--constraint',
  '--index-url',
  '--pypi-url',
  '--extra-index-url',
  '--editable',
  '--find-links',
  '--no-binary',
  '--only-binary',
  '--all-releases',
  '--only-final',
  '--trusted-host',
  '--use-feature',
  '--hash',
  '--config-settings',
] as const;
const PIP_LONG_FLAG_OPTIONS = [
  '--no-index',
  '--prefer-binary',
  '--require-hashes',
  '--no-require-hashes',
  '--pre',
] as const;
const PIP_ALL_LONG_OPTIONS: readonly string[] = [
  ...PIP_LONG_VALUE_OPTIONS,
  ...PIP_LONG_FLAG_OPTIONS,
];
const PIP_LONG_FLAG_SET = new Set<string>(PIP_LONG_FLAG_OPTIONS);

function shlexSplitPipOptions(input: string, labelZh: string): readonly string[] {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    hasToken = true;
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '\\') {
      if (i + 1 >= input.length) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}包含未闭合转义符的 pip 选项行，已拒绝执行。`,
        );
      }
      current += input[i + 1]!;
      i += 1;
    } else {
      current += ch;
    }
  }

  if (quote !== null) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `${labelZh}包含未闭合引号的 pip 选项行，已拒绝执行。`,
    );
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function matchPipLongOption(optName: string, labelZh: string): string {
  if (PIP_ALL_LONG_OPTIONS.includes(optName)) return optName;
  const matches = PIP_ALL_LONG_OPTIONS.filter((candidate) => candidate.startsWith(optName));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `${labelZh}包含存在歧义的 pip 长选项「${optName}」（可能匹配 ${matches.join(', ')}），已拒绝执行。`,
    );
  }
  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_ENTRYPOINT',
    400,
    `${labelZh}包含不受支持的 pip 选项「${optName}」，已拒绝执行。`,
  );
}

/**
 * Parses transitive local `-r`/`--requirement` and `-c`/`--constraint` file references using the same
 * preprocessing (`join_lines` + `ignore_comments`), `break_args_options`, POSIX `shlex`, and `optparse`
 * option table (`SUPPORTED_OPTIONS` + `SUPPORTED_OPTIONS_REQ`) as pip's `req_file.py` (W3R6-03).
 *
 * Explicitly rejects environment variable expansion (`${VAR}`), unclosed quotes, unknown/ambiguous
 * options, remote URLs, absolute paths, and boundary-escaping relative paths before launching pip!
 */
function parsePipLocalReferencedFiles(
  bytes: Buffer,
  currentRelPosix: string,
  labelZh: string,
): readonly string[] {
  const refs: string[] = [];
  const currentDir = path.posix.dirname(currentRelPosix);
  // pip decodes the file before Python splitlines(). Never silently replace undecodable bytes.
  let encoding = 'utf-8';
  const bom = bytes.subarray(0, 4).toString('hex');
  if (bom.startsWith('fffe0000') || bom.startsWith('0000feff')) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '不支持 UTF-32 依赖清单。');
  }
  if (bom.startsWith('fffe') || bom.startsWith('feff')) {
    encoding = bom.startsWith('fffe') ? 'utf-16le' : 'utf-16be';
  } else if (!bom.startsWith('efbbbf')) {
    const header = bytes.toString('latin1').split('\n', 2).find(line => /^#.*coding[:=]\s*[-\w.]+/.test(line));
    const declared = header?.match(/coding[:=]\s*([-\w.]+)/)?.[1]?.toLowerCase().replace(/_/g, '-');
    if (declared) encoding = declared;
  }
  let content: string;
  try {
    if (['latin-1', 'latin1', 'iso-8859-1'].includes(encoding)) {
      content = bytes.toString('latin1');
    } else {
      if (!['utf-8', 'utf8', 'utf-16le', 'utf-16be', 'ascii', 'us-ascii'].includes(encoding) ||
          ((encoding === 'ascii' || encoding === 'us-ascii') && bytes.some(byte => byte > 127))) {
        throw new Error('unsupported encoding');
      }
      content = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    }
  } catch {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '依赖清单编码无法安全解析：' + encoding);
  }
  const rawLines = content.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u);
  const joinedLines: string[] = [];
  let acc: string[] = [];

  for (const rawLine of rawLines) {
    const isCommentOnly = /^\s*#/.test(rawLine);
    if (!rawLine.endsWith('\\') || isCommentOnly) {
      const normalizedLine = isCommentOnly ? ` ${rawLine}` : rawLine;
      if (acc.length > 0) {
        acc.push(normalizedLine);
        joinedLines.push(acc.join(''));
        acc = [];
      } else {
        joinedLines.push(normalizedLine);
      }
    } else {
      acc.push(rawLine.replace(/^\\+|\\+$/g, ''));
    }
  }
  if (acc.length > 0) {
    joinedLines.push(acc.join(''));
  }

  for (const line of joinedLines) {
    const stripped = line.replace(PIP_COMMENT_RE, '').trim();
    if (!stripped) continue;

    if (PIP_ENV_VAR_RE.test(stripped)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}包含环境变量展开语法（\${...}），无法静态核验依赖清单边界，已拒绝执行。`,
      );
    }

    // Exact pip `break_args_options(line)` semantics: split on ASCII space until first `-` option token
    const spaceTokens = stripped.split(' ');
    const firstOptIdx = spaceTokens.findIndex((tok) => tok.startsWith('-'));
    if (firstOptIdx < 0) continue;
    const optionsStr = spaceTokens.slice(firstOptIdx).join(' ');
    const optionTokens = shlexSplitPipOptions(optionsStr, labelZh);

    const rawTargets: string[] = [];
    for (let idx = 0; idx < optionTokens.length; idx += 1) {
      const tok = optionTokens[idx]!;
      if (!tok.startsWith('-') || tok === '-' || tok === '--') {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}包含不支持的 pip 选项位置参数「${tok}」，已拒绝执行。`,
        );
      }
      if (tok.startsWith('--')) {
        const eqIdx = tok.indexOf('=');
        const optName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
        const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined;
        const resolvedLong = matchPipLongOption(optName, labelZh);
        if (PIP_LONG_FLAG_SET.has(resolvedLong)) {
          if (inlineVal !== undefined) {
            throw new EnvSecurityError(
              'E_ENV_UNTRUSTED_ENTRYPOINT',
              400,
              `${labelZh}为布尔 pip 选项「${resolvedLong}」提供了非法参数，已拒绝执行。`,
            );
          }
          continue;
        }
        let val: string | undefined;
        if (inlineVal !== undefined) {
          val = inlineVal;
        } else {
          idx += 1;
          val = optionTokens[idx];
        }
        if (val === undefined) {
          throw new EnvSecurityError(
            'E_ENV_UNTRUSTED_ENTRYPOINT',
            400,
            `${labelZh}的 pip 选项「${resolvedLong}」缺少参数，已拒绝执行。`,
          );
        }
        if (resolvedLong === '--requirement' || resolvedLong === '--constraint') {
          rawTargets.push(val);
        }
        continue;
      }

      // Short option (`-r`, `-c`, `-rsub/base.txt`, `-csub/lock.txt`, etc.)
      const shortFlag = tok[1]!;
      if (!PIP_SHORT_VALUE_OPTIONS.has(shortFlag)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}包含不受支持的 pip 短选项「-${shortFlag}」，已拒绝执行。`,
        );
      }
      let val: string | undefined;
      if ((shortFlag === 'r' || shortFlag === 'c') && tok[2] === '=') {
        throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '依赖清单短选项不接受等号。');
      }
      if (tok.length > 2) {
        val = tok.slice(2);
      } else {
        idx += 1;
        val = optionTokens[idx];
      }
      if (val === undefined) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}的 pip 短选项「-${shortFlag}」缺少参数，已拒绝执行。`,
        );
      }
      if (shortFlag === 'r' || shortFlag === 'c') {
        rawTargets.push(val);
      }
    }

    for (const rawTarget of rawTargets) {
      if (
        !rawTarget ||
        /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawTarget) ||
        /^file:/i.test(rawTarget) ||
        rawTarget.startsWith('/') ||
        rawTarget.startsWith('\\') ||
        /^[a-zA-Z]:/.test(rawTarget) ||
        rawTarget.includes('\0')
      ) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}包含非本目录相对路径的依赖引用（${rawTarget}），已拒绝执行。`,
        );
      }
      const normRel = path.posix.normalize(
        currentDir === '.'
          ? rawTarget.replace(/\\/g, '/')
          : path.posix.join(currentDir, rawTarget.replace(/\\/g, '/')),
      );
      if (!normRel || normRel === '.' || normRel === '..' || normRel.startsWith('../') || normRel.startsWith('/')) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}的依赖引用越出发行目录边界（${rawTarget}），已拒绝执行。`,
        );
      }
      refs.push(normRel);
    }
  }
  return refs;
}

/**
 * Extracts and hashes `requirements.txt` (and any transitive local `-r`/`-c` includes) directly
 * from a verified ComfyUI release ZIP buffer in memory so pip dependency inputs are cryptographically
 * bound to the trusted release archive (W3R5-02).
 */
export function computeReleaseDependencyManifestFromZipBuffer(
  zipBytes: Buffer,
  options?: { readonly stripSingleTopFolder?: boolean },
): ReleaseDependencyManifest {
  const stripSingleTopFolder = options?.stripSingleTopFolder !== false;
  if (zipBytes.length < 22) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档体积异常，无法提取依赖清单。');
  }
  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBytes.length - 65_557);
  for (let pos = zipBytes.length - 22; pos >= minSearch; pos -= 1) {
    if (zipBytes.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档缺少有效 ZIP EOCD，无法提取依赖清单。');
  }
  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (
    totalEntries === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff ||
    totalEntries > MAX_EXECUTABLE_MANIFEST_ENTRIES ||
    centralDirOffset + centralDirSize > eocdOffset
  ) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档中央目录越界或超限，无法核验依赖清单。');
  }

  interface ZipFileMeta {
    readonly segments: readonly string[];
    readonly isDirectory: boolean;
    readonly method: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly localHeaderOffset: number;
  }

  const parsedEntries: ZipFileMeta[] = [];
  let cursor = centralDirOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > centralDirOffset + centralDirSize || zipBytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档中央目录损坏，无法提取依赖清单。');
    }
    const method = zipBytes.readUInt16LE(cursor + 10);
    const compressedSize = zipBytes.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const externalAttr = zipBytes.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > centralDirOffset + centralDirSize) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档文件名越界。');
    }
    const rawName = zipBytes.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含符号链接条目「${rawName}」，已拒绝。`);
    }
    if (rawName.includes('\0') || rawName.startsWith('/') || rawName.startsWith('\\') || /^[a-zA-Z]:/.test(rawName)) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含非法路径条目「${rawName}」。`);
    }
    const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\');
    const segments = rawName.replace(/\\/g, '/').split('/').filter(Boolean);
    if (segments.some((s) => s === '.' || s === '..')) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含路径穿越条目「${rawName}」。`);
    }
    if (segments.length === 0) continue;
    parsedEntries.push({
      segments,
      isDirectory,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  let stripTopPrefix: string | null = null;
  if (stripSingleTopFolder && parsedEntries.length > 0) {
    const firstRoot = parsedEntries[0]!.segments[0]!;
    const allShareRoot = parsedEntries.every(
      (e) => e.segments[0] === firstRoot && (e.isDirectory || e.segments.length >= 2),
    );
    if (allShareRoot) {
      stripTopPrefix = firstRoot;
    }
  }

  const entryMap = new Map<string, ZipFileMeta>();
  for (const item of parsedEntries) {
    if (item.isDirectory) continue;
    const effectiveSegs = stripTopPrefix ? item.segments.slice(1) : item.segments;
    if (effectiveSegs.length === 0) continue;
    entryMap.set(effectiveSegs.join('/'), item);
  }

  const readEntryBytes = (relPosix: string): Buffer => {
    const item = entryMap.get(relPosix);
    if (!item) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `已核验发行归档中缺少依赖文件「${relPosix}」，拒绝执行依赖安装。`,
      );
    }
    if (item.localHeaderOffset + 30 > zipBytes.length || zipBytes.readUInt32LE(item.localHeaderOffset) !== 0x04034b50) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档局部头损坏：${relPosix}`);
    }
    const localNameLen = zipBytes.readUInt16LE(item.localHeaderOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(item.localHeaderOffset + 28);
    const dataStart = item.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + item.compressedSize;
    if (dataEnd > zipBytes.length) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档压缩数据越界：${relPosix}`);
    }
    const compressedSlice = zipBytes.subarray(dataStart, dataEnd);
    if (item.method === 0) return compressedSlice;
    if (item.method === 8) {
      return inflateRawSync(compressedSlice, {
        maxOutputLength: Math.max(item.uncompressedSize + 1024, 4 * 1024 * 1024),
      });
    }
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含不支持的压缩方式（${item.method}）：${relPosix}`);
  };

  const digests: Record<string, string> = Object.create(null);
  const queue: string[] = ['requirements.txt'];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const rel = queue.shift()!;
    if (visited.has(rel)) continue;
    visited.add(rel);
    if (visited.size > 64) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行依赖清单引用文件数超限，已拒绝。');
    }
    const rawBytes = readEntryBytes(rel);
    digests[rel] = createHash('sha256').update(rawBytes).digest('hex');
    const nestedRefs = parsePipLocalReferencedFiles(rawBytes, rel, `发行归档依赖文件「${rel}」`);
    for (const ref of nestedRefs) {
      if (!visited.has(ref)) queue.push(ref);
    }
  }

  const sortedDigests: Record<string, string> = {};
  for (const key of Object.keys(digests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    sortedDigests[key] = digests[key]!;
  }
  return {
    dependencyFileDigests: sortedDigests,
    dependencyManifestSha256: computeExecutableManifestSha256(sortedDigests),
  };
}

/**
 * Verifies every pip dependency file (`requirements.txt` + transitive `-r`/`-c` includes) on disk
 * against the Host-persisted release dependency manifest, and materializes a private Host-controlled
 * copy under `stagingDir` so `pip install -r` consumes ONLY verified release bytes (W3R5-02).
 */
interface DependencyVerificationInput {
  readonly comfyCodeDir: string;
  readonly expectedDependencyFileDigests: Readonly<Record<string, string>>;
  readonly expectedDependencyManifestSha256: string;
  readonly platform?: NodeJS.Platform;
}

export async function readVerifiedDependencyFiles(params: DependencyVerificationInput): Promise<Map<string, Buffer>> {
  const platform = params.platform ?? process.platform;
  if (!isValidSha256Hex(params.expectedDependencyManifestSha256)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      '受管入口凭据缺少合法的依赖清单总摘要，拒绝执行 pip 依赖安装。',
    );
  }
  const recomputedExpected = computeExecutableManifestSha256(params.expectedDependencyFileDigests);
  if (!sha256Equal(recomputedExpected, params.expectedDependencyManifestSha256)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      '受管入口凭据的依赖清单摘要自检不一致，拒绝执行 pip 依赖安装。',
    );
  }
  if (!isValidSha256Hex(params.expectedDependencyFileDigests['requirements.txt'])) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      '受管入口凭据的依赖清单缺少 requirements.txt 绑定摘要，拒绝执行 pip 依赖安装。',
    );
  }

  const validCode = await validateLocalFilesystemPath(params.comfyCodeDir, {
    labelZh: 'ComfyUI 代码目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });

  const expectedMap = new Map<string, string>();
  for (const [k, v] of Object.entries(params.expectedDependencyFileDigests)) {
    if (!isValidSha256Hex(v)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `依赖清单包含非法摘要项「${k}」，拒绝执行 pip 依赖安装。`,
      );
    }
    expectedMap.set(k, v.trim().toLowerCase());
  }

  const queue: string[] = ['requirements.txt'];
  const visited = new Set<string>();
  const verifiedFiles = new Map<string, Buffer>();

  while (queue.length > 0) {
    const rel = queue.shift()!;
    if (visited.has(rel)) continue;
    visited.add(rel);
    const expectedSha = expectedMap.get(rel);
    if (!expectedSha) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `检测到未绑定到受信发行内容的依赖清单引用「${rel}」，已拒绝执行 pip。`,
      );
    }
    const diskPath = path.join(validCode.realPath, ...rel.split('/'));
    const validFile = await validateLocalFilesystemPath(diskPath, {
      labelZh: `ComfyUI 依赖清单 ${rel}`,
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validCode.realPath, validFile.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `依赖清单「${rel}」越出 ComfyUI 代码目录边界，已拒绝执行 pip。`,
      );
    }
    const rawBytes = await readFile(validFile.realPath);
    const actualSha = createHash('sha256').update(rawBytes).digest('hex');
    if (!sha256Equal(actualSha, expectedSha)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `检测到依赖清单「${rel}」内容与受信发行摘要不一致（疑似解压后被篡改），已拒绝执行 pip 安装器。`,
      );
    }
    verifiedFiles.set(rel, rawBytes);
    const nestedRefs = parsePipLocalReferencedFiles(rawBytes, rel, `依赖清单「${rel}」`);
    for (const ref of nestedRefs) {
      if (!expectedMap.has(ref)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `依赖清单「${rel}」引用了未登记文件「${ref}」，已拒绝执行 pip 安装器。`,
        );
      }
      if (!visited.has(ref)) queue.push(ref);
    }
  }

  // Ensure every bound dependency file in the manifest was verified and copy verified bytes to private stagingDir
  for (const [rel, expectedSha] of expectedMap) {
    if (!verifiedFiles.has(rel)) {
      const diskPath = path.join(validCode.realPath, ...rel.split('/'));
      const validFile = await validateLocalFilesystemPath(diskPath, {
        labelZh: `ComfyUI 依赖清单 ${rel}`,
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      if (!isPathInsideRoot(validCode.realPath, validFile.realPath)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `依赖清单「${rel}」越出 ComfyUI 代码目录边界，已拒绝执行 pip。`,
        );
      }
      const rawBytes = await readFile(validFile.realPath);
      const actualSha = createHash('sha256').update(rawBytes).digest('hex');
      if (!sha256Equal(actualSha, expectedSha)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `检测到依赖清单「${rel}」内容与受信发行摘要不一致（疑似解压后被篡改），已拒绝执行 pip 安装器。`,
        );
      }
      verifiedFiles.set(rel, rawBytes);
    }
  }

  return verifiedFiles;
}

export async function verifyAndStageTrustedReleaseDependencyFiles(
  params: DependencyVerificationInput & { readonly stagingDir: string },
): Promise<{ readonly controlledRequirementsPath: string }> {
  const verifiedFiles = await readVerifiedDependencyFiles(params);
  for (const [rel, rawBytes] of verifiedFiles) {
    const stagedTarget = path.join(params.stagingDir, ...rel.split('/'));
    await mkdir(path.dirname(stagedTarget), { recursive: true, mode: 0o700 });
    await writeFile(stagedTarget, rawBytes, { mode: 0o600 });
  }

  return {
    controlledRequirementsPath: path.join(params.stagingDir, 'requirements.txt'),
  };
}

export function assertExecutableManifestExactMatch(
  actual: ExecutableSourceManifest,
  expectedDigests: Readonly<Record<string, string>>,
  expectedManifestSha: string,
  platform: NodeJS.Platform,
  labelZh: string,
): void {
  if (!isValidSha256Hex(expectedManifestSha)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `${labelZh}缺少合法的可执行源码清单根摘要，已拒绝执行。`,
    );
  }
  const recomputedExpectedRoot = computeExecutableManifestSha256(expectedDigests);
  if (!sha256Equal(recomputedExpectedRoot, expectedManifestSha)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `${labelZh}的可执行源码清单摘要自校验失败（疑似记录损坏），已拒绝执行。`,
    );
  }

  const expectedByNorm = new Map<string, { readonly rel: string; readonly sha: string }>();
  for (const [rel, sha] of Object.entries(expectedDigests)) {
    if (!isValidManifestRelPath(rel) || !isValidSha256Hex(sha)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}的可执行源码清单包含非法条目「${rel}」，已拒绝执行。`,
      );
    }
    const norm = normalizeManifestRelKey(rel, platform);
    if (expectedByNorm.has(norm)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}的可执行源码清单存在重复/大小写冲突路径「${rel}」，已拒绝执行。`,
      );
    }
    expectedByNorm.set(norm, { rel, sha: sha.toLowerCase() });
  }

  const actualByNorm = new Map<string, { readonly rel: string; readonly sha: string }>();
  for (const [rel, sha] of Object.entries(actual.executableFileDigests)) {
    actualByNorm.set(normalizeManifestRelKey(rel, platform), { rel, sha: sha.toLowerCase() });
  }

  // Detect unauthorized additions
  for (const [norm, item] of actualByNorm) {
    if (!expectedByNorm.has(norm)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}检测到未登记的新增可执行源码文件「${item.rel}」，已拒绝执行。`,
      );
    }
  }

  // Detect deletions and content modifications
  for (const [norm, exp] of expectedByNorm) {
    const act = actualByNorm.get(norm);
    if (!act) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}缺失已登记的可执行源码文件「${exp.rel}」（疑似被删除），已拒绝执行。`,
      );
    }
    if (!sha256Equal(act.sha, exp.sha)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}的可执行源码文件「${exp.rel}」摘要与清单不一致（疑似被篡改），已拒绝执行。`,
      );
    }
  }
}

export async function buildVerifiedExtensionTrustRecord(params: {
  readonly recordId?: string;
  readonly sourceKind: ExtensionTrustSourceKind;
  readonly installRootDir: string;
  readonly comfyCodeDir: string;
  readonly extensionDirName: string;
  readonly extensionEntryKind?: 'dir' | 'file';
  readonly nodeId?: string;
  readonly pinnedTag?: string;
  readonly archiveSha256?: string;
  readonly expectedManifest?: ExecutableSourceManifest;
  readonly platform?: NodeJS.Platform;
}): Promise<VerifiedExtensionTrustRecord> {
  const platform = params.platform ?? process.platform;
  const entryKind = params.extensionEntryKind ?? 'dir';
  const trimmedName = params.extensionDirName.trim();
  if (!trimmedName || trimmedName.includes('/') || trimmedName.includes('\\') || trimmedName === '.' || trimmedName === '..') {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `扩展名称非法：${params.extensionDirName}`);
  }
  if (params.sourceKind === 'custom_node_managed' && !isValidSha256Hex(params.archiveSha256)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `受管扩展「${trimmedName}」缺少独立核验的归档 SHA-256 摘要，拒绝签发扩展信任凭据。`,
    );
  }
  const validInstall = await validateLocalFilesystemPath(params.installRootDir, {
    labelZh: 'ComfyUI 安装根目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const validCode = await validateLocalFilesystemPath(params.comfyCodeDir, {
    labelZh: 'ComfyUI 代码目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const extTargetPath = path.join(validCode.realPath, 'custom_nodes', trimmedName);
  const validExt = await validateLocalFilesystemPath(extTargetPath, {
    labelZh: entryKind === 'file' ? `ComfyUI 单文件扩展 ${trimmedName}` : `ComfyUI 扩展目录 ${trimmedName}`,
    requireExists: true,
    expectKind: entryKind === 'file' ? 'file' : 'dir',
    platform,
  });
  if (!isPathInsideRoot(validCode.realPath, validExt.realPath)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `扩展「${trimmedName}」越出 ComfyUI 代码目录边界，已拒绝。`,
    );
  }
  let manifest: ExecutableSourceManifest;
  if (entryKind === 'file') {
    const fileSha = await computeFileSha256Hex(validExt.realPath);
    const digests: Record<string, string> = { [trimmedName]: fileSha };
    manifest = {
      executableFileDigests: digests,
      executableManifestSha256: computeExecutableManifestSha256(digests),
    };
  } else {
    manifest = await collectExecutableSourceManifestForDirectory(validExt.realPath, {
      platform,
      excludeCustomNodeSubdirs: false,
      labelZh: `ComfyUI 扩展「${trimmedName}」`,
    });
  }
  if (params.expectedManifest) {
    assertExecutableManifestExactMatch(
      manifest,
      params.expectedManifest.executableFileDigests,
      params.expectedManifest.executableManifestSha256,
      platform,
      `ComfyUI 扩展「${trimmedName}」`,
    );
  }
  return {
    schemaVersion: 2,
    credentialKind: 'extension',
    recordId: params.recordId ?? `ext_${randomUUID()}`,
    sourceKind: params.sourceKind,
    recordedAt: new Date().toISOString(),
    installRootReal: validInstall.realPath,
    comfyCodeDir: validCode.realPath,
    extensionDirName: trimmedName,
    ...(entryKind === 'file' ? { extensionEntryKind: 'file' as const } : {}),
    ...(params.nodeId ? { nodeId: params.nodeId } : {}),
    ...(params.pinnedTag ? { pinnedTag: params.pinnedTag } : {}),
    ...(params.archiveSha256 ? { archiveSha256: params.archiveSha256.trim().toLowerCase() } : {}),
    executableManifestVersion: EXECUTABLE_MANIFEST_VERSION,
    executableFileDigests: manifest.executableFileDigests,
    executableManifestSha256: manifest.executableManifestSha256,
  };
}

async function resolveApprovedExtensionExpectedManifest(
  auth: ApprovedExtensionAuthorization,
  platform: NodeJS.Platform,
): Promise<{ readonly manifest: ExecutableSourceManifest; readonly verifiedArchiveSha256?: string }> {
  const label = `扩展「${auth.extensionDirName}」独立授权依据`;
  if (auth.verifiedArchiveBytes || auth.verifiedArchivePath) {
    if (!isValidSha256Hex(auth.archiveSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${label}提供了归档但缺少合法的预期 archiveSha256，已拒绝。`,
      );
    }
    let zipBuf: Buffer;
    if (auth.verifiedArchiveBytes) {
      zipBuf = auth.verifiedArchiveBytes;
    } else {
      const validZip = await validateLocalFilesystemPath(auth.verifiedArchivePath!, {
        labelZh: `${label}归档文件`,
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      zipBuf = await readFile(validZip.realPath);
    }
    const actualZipSha = createHash('sha256').update(zipBuf).digest('hex');
    if (!sha256Equal(actualZipSha, auth.archiveSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${label}归档 SHA-256 摘要不匹配，已拒绝。`,
      );
    }
    const manifest = computeExecutableSourceManifestFromZipBuffer(zipBuf, {
      stripSingleTopFolder: true,
      excludeCustomNodeSubdirs: false,
    });
    return { manifest, verifiedArchiveSha256: actualZipSha };
  }

  if (auth.executableFileDigests && typeof auth.executableFileDigests === 'object') {
    const sortedDigests: Record<string, string> = {};
    for (const k of Object.keys(auth.executableFileDigests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const v = auth.executableFileDigests[k];
      if (!isValidSha256Hex(v)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${label}包含非法文件摘要项「${k}」，已拒绝。`,
        );
      }
      sortedDigests[k] = v.trim().toLowerCase();
    }
    const computedSha = computeExecutableManifestSha256(sortedDigests);
    if (auth.executableManifestSha256 && !sha256Equal(computedSha, auth.executableManifestSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${label}的清单总摘要与文件摘要表不一致，已拒绝。`,
      );
    }
    return {
      manifest: {
        executableFileDigests: sortedDigests,
        executableManifestSha256: computedSha,
      },
      ...(isValidSha256Hex(auth.archiveSha256) ? { verifiedArchiveSha256: auth.archiveSha256.trim().toLowerCase() } : {}),
    };
  }

  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_ENTRYPOINT',
    400,
    `${label}缺少可核验的归档或预期可执行源码摘要清单，不能凭当前磁盘内容自行授权。`,
  );
}

async function loadReleaseFileVerifier(
  trustContext: ExecutionTrustContext | undefined,
  platform: NodeJS.Platform,
): Promise<(name: string, digest: string) => Promise<boolean>> {
  const allowedByRelKey = new Map<string, Set<string>>();
  if (!trustContext) return async () => false;
  const trustedReleases = collectAllowedReleaseDigests(trustContext);

  const ingestDigests = (digests: Readonly<Record<string, string>>): void => {
    for (const [rel, sha] of Object.entries(digests)) {
      if (!rel.startsWith('custom_nodes/') || !isValidSha256Hex(sha)) continue;
      const tail = rel.slice('custom_nodes/'.length);
      if (!tail || tail.includes('/')) continue;
      const key = normalizeManifestRelKey(tail, platform);
      let set = allowedByRelKey.get(key);
      if (!set) {
        set = new Set<string>();
        allowedByRelKey.set(key, set);
      }
      set.add(sha.trim().toLowerCase());
    }
  };

  const registerZipIfTrusted = (zipBuf: Buffer): boolean => {
    const archiveSha = createHash('sha256').update(zipBuf).digest('hex').toLowerCase();
    if (!trustedReleases.has(archiveSha)) return false;
    try {
      const manifest = computeExecutableSourceManifestFromZipBuffer(zipBuf);
      ingestDigests(manifest.executableFileDigests);
      loadedDigests.add(archiveSha);
      return true;
    } catch {
      return false;
    }
  };

  const loadedDigests = new Set<string>();
  for (const zipBuf of trustContext.verifiedReleaseArchives ?? []) {
    registerZipIfTrusted(zipBuf);
  }
  for (const zipPath of trustContext.verifiedReleaseArchivePaths ?? []) {
    try {
      const validZip = await validateLocalFilesystemPath(zipPath, {
        labelZh: 'ComfyUI 发行归档文件',
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      const zipBuf = await readFile(validZip.realPath);
      registerZipIfTrusted(zipBuf);
    } catch {
      // Ignore unreadable or untrusted archive path
    }
  }
  for (const [rawSha, digests] of Object.entries(trustContext.verifiedReleaseManifests ?? {})) {
    const normSha = rawSha.trim().toLowerCase();
    if (!isValidSha256Hex(normSha) || !trustedReleases.has(normSha)) continue;
    ingestDigests(digests);
    loadedDigests.add(normSha);
  }
  const resolver = trustContext.resolveVerifiedReleaseArchive;
  const remaining = new Set([...trustedReleases].filter(sha => !loadedDigests.has(sha)));
  return async (name, digest) => {
    const key = normalizeManifestRelKey(name, platform);
    if (allowedByRelKey.get(key)?.has(digest)) return true;
    if (!resolver) return false;
    for (const sha of remaining) {
      remaining.delete(sha);
      try {
        const archive = await resolver(sha);
        if (archive && sha256Equal(createHash('sha256').update(archive).digest('hex'), sha)) {
          registerZipIfTrusted(archive);
          if (allowedByRelKey.get(key)?.has(digest)) return true;
        }
      } catch {
        // Other trusted releases may still provide the file.
      }
    }
    return false;
  };
}

/**
 * Verifies every loadable entry under `<comfyCodeDir>/custom_nodes/` — BOTH subdirectories AND
 * top-level loadable single-file nodes (e.g. `*.py` / `EXECUTABLE_PYTHON_FILE_RE`) — against an
 * INDEPENDENT authorization basis before any entrypoint or extension credential is minted/persisted!
 *
 * - Directory extensions MUST match an existing `VerifiedExtensionTrustRecord` or an explicit
 *   `ApprovedExtensionAuthorization` (verified archive or expected digest manifest).
 * - Single-file loadable nodes MUST match either:
 *   1) an existing single-file `VerifiedExtensionTrustRecord`,
 *   2) an explicit `ApprovedExtensionAuthorization` (verified archive or expected digest manifest), OR
 *   3) an independently verified official ComfyUI release file digest (whose archive SHA-256 is in
 *      `trustedReleaseDigests`).
 *
 * Pre-existing third-party directories or single-file nodes without independent material are strictly
 * rejected BEFORE any credential is minted or persisted!
 */
interface ExtensionEnrollmentInput {
  readonly sourceKind: Exclude<ExtensionTrustSourceKind, 'custom_node_managed'>;
  readonly installRootDir: string;
  readonly comfyCodeDir: string;
  readonly hostStateDir?: string;
  readonly existingTrustRecords?: readonly ManagedInstallTrustRecord[];
  readonly authorizedExtensions?: readonly ApprovedExtensionAuthorization[];
  readonly trustContext?: ExecutionTrustContext;
  readonly platform?: NodeJS.Platform;
}

export async function enrollExistingExtensionsForComfyCodeDir(params: ExtensionEnrollmentInput): Promise<readonly VerifiedExtensionTrustRecord[]> {
  return (await inspectExtensionEnrollment(params)).records;
}

async function inspectExtensionEnrollment(params: ExtensionEnrollmentInput) {
  const approvedBundled: Record<string, string> = Object.create(null);
  const platform = params.platform ?? process.platform;
  const customNodesDir = path.join(params.comfyCodeDir, 'custom_nodes');
  if (!existsSync(customNodesDir)) return { records: [], approvedBundled };
  const validCode = await validateLocalFilesystemPath(params.comfyCodeDir, {
    labelZh: 'ComfyUI 代码目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const validCn = await validateLocalFilesystemPath(customNodesDir, {
    labelZh: 'ComfyUI custom_nodes 目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  if (!isPathInsideRoot(validCode.realPath, validCn.realPath)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      'custom_nodes 目录越出 ComfyUI 代码目录边界，已拒绝登记。',
    );
  }
  const existingAuthorized = (params.existingTrustRecords ?? []).filter(
    (r): r is VerifiedExtensionTrustRecord =>
      r.schemaVersion === 2 &&
      r.credentialKind === 'extension' &&
      normalizePathCmp(r.comfyCodeDir, platform) === normalizePathCmp(validCode.realPath, platform),
  );
  const approvedList = params.authorizedExtensions ?? [];

  const entries = await readdir(validCn.realPath, { withFileTypes: true });
  const recordsToPersist: VerifiedExtensionTrustRecord[] = [];
  const allVerifiedRecords: VerifiedExtensionTrustRecord[] = [];
  let verifyReleaseFile: Awaited<ReturnType<typeof loadReleaseFileVerifier>> | undefined;

  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `custom_nodes 目录包含符号链接/联接「${entry.name}」，已拒绝登记。`,
      );
    }
    if (entry.isDirectory()) {
      if (entry.name === '__pycache__' || entry.name.endsWith('.disabled')) continue;

      // 1. Already independently authorized in host trust records -> verify exact live match
      const existingRec = existingAuthorized.find(
        (r) =>
          (r.extensionEntryKind ?? 'dir') === 'dir' &&
          normalizePathCmp(r.extensionDirName, platform) === normalizePathCmp(entry.name, platform),
      );
      if (existingRec) {
        if (existingRec.sourceKind === 'custom_node_managed' && !isValidSha256Hex(existingRec.archiveSha256)) {
          throw new EnvSecurityError(
            'E_ENV_UNTRUSTED_ENTRYPOINT',
            400,
            `受管扩展「custom_nodes/${entry.name}」的独立授权凭据缺少归档摘要，已拒绝登记。`,
          );
        }
        const liveExtManifest = await collectExecutableSourceManifestForDirectory(
          path.join(validCn.realPath, entry.name),
          {
            platform,
            excludeCustomNodeSubdirs: false,
            labelZh: `ComfyUI 扩展「custom_nodes/${entry.name}」`,
          },
        );
        assertExecutableManifestExactMatch(
          liveExtManifest,
          existingRec.executableFileDigests,
          existingRec.executableManifestSha256,
          platform,
          `ComfyUI 扩展「custom_nodes/${entry.name}」`,
        );
        allVerifiedRecords.push(existingRec);
        continue;
      }

      // 2. Must match an explicit independent authorization specification (NEVER auto-trust arbitrary disk contents!)
      const matchedApproval = approvedList.find(
        (a) => normalizePathCmp(a.extensionDirName.trim(), platform) === normalizePathCmp(entry.name, platform),
      );
      if (!matchedApproval) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `首次登记检测到缺少独立授权依据的已有第三方扩展「custom_nodes/${entry.name}」，禁止将磁盘现存扩展直接纳入可信集合；请通过独立授权清单核验或先将其停用（.disabled）后再登记。`,
        );
      }

      const { manifest: expectedManifest, verifiedArchiveSha256 } =
        await resolveApprovedExtensionExpectedManifest(matchedApproval, platform);
      const extRec = await buildVerifiedExtensionTrustRecord({
        sourceKind: matchedApproval.sourceKind ?? params.sourceKind,
        installRootDir: params.installRootDir,
        comfyCodeDir: validCode.realPath,
        extensionDirName: entry.name,
        extensionEntryKind: 'dir',
        ...(matchedApproval.nodeId ? { nodeId: matchedApproval.nodeId } : {}),
        ...(matchedApproval.pinnedTag ? { pinnedTag: matchedApproval.pinnedTag } : {}),
        ...(verifiedArchiveSha256 ? { archiveSha256: verifiedArchiveSha256 } : {}),
        expectedManifest,
        platform,
      });
      recordsToPersist.push(extRec);
      allVerifiedRecords.push(extRec);
      continue;
    }

    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.disabled')) continue;
    if (!EXECUTABLE_PYTHON_FILE_RE.test(entry.name)) continue;

    // W3R6-01: Top-level loadable single-file node under `custom_nodes/` (e.g., `foo.py`, `websocket_image_save.py`).
    // ComfyUI `nodes.py` loads top-level `.py` files directly; NEVER auto-trust them into the entrypoint manifest!
    const singleFilePath = path.join(validCn.realPath, entry.name);
    const validSingleFile = await validateLocalFilesystemPath(singleFilePath, {
      labelZh: `ComfyUI 单文件扩展 custom_nodes/${entry.name}`,
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validCn.realPath, validSingleFile.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `单文件扩展「custom_nodes/${entry.name}」越出 custom_nodes 目录边界，已拒绝登记。`,
      );
    }
    const actualFileSha = await computeFileSha256Hex(validSingleFile.realPath);
    const liveSingleManifest: ExecutableSourceManifest = {
      executableFileDigests: { [entry.name]: actualFileSha },
      executableManifestSha256: computeExecutableManifestSha256({ [entry.name]: actualFileSha }),
    };

    // 1. Existing persisted single-file extension credential
    const existingFileRec = existingAuthorized.find(
      (r) =>
        r.extensionEntryKind === 'file' &&
        normalizePathCmp(r.extensionDirName, platform) === normalizePathCmp(entry.name, platform),
    );
    if (existingFileRec) {
      assertExecutableManifestExactMatch(
        liveSingleManifest,
        existingFileRec.executableFileDigests,
        existingFileRec.executableManifestSha256,
        platform,
        `ComfyUI 单文件扩展「custom_nodes/${entry.name}」`,
      );
      allVerifiedRecords.push(existingFileRec);
      continue;
    }

    // 2. Explicit independent authorization for third-party single-file extension
    const matchedSingleApproval = approvedList.find(
      (a) => normalizePathCmp(a.extensionDirName.trim(), platform) === normalizePathCmp(entry.name, platform),
    );
    if (matchedSingleApproval) {
      const { manifest: expectedManifest, verifiedArchiveSha256 } =
        await resolveApprovedExtensionExpectedManifest(matchedSingleApproval, platform);
      const extFileRec = await buildVerifiedExtensionTrustRecord({
        sourceKind: matchedSingleApproval.sourceKind ?? params.sourceKind,
        installRootDir: params.installRootDir,
        comfyCodeDir: validCode.realPath,
        extensionDirName: entry.name,
        extensionEntryKind: 'file',
        ...(matchedSingleApproval.nodeId ? { nodeId: matchedSingleApproval.nodeId } : {}),
        ...(matchedSingleApproval.pinnedTag ? { pinnedTag: matchedSingleApproval.pinnedTag } : {}),
        ...(verifiedArchiveSha256 ? { archiveSha256: verifiedArchiveSha256 } : {}),
        expectedManifest,
        platform,
      });
      recordsToPersist.push(extFileRec);
      allVerifiedRecords.push(extFileRec);
      continue;
    }

    // 3. Official release-bundled single-file node matched against trusted release material (e.g. `websocket_image_save.py`)
    verifyReleaseFile ??= await loadReleaseFileVerifier(params.trustContext, platform);
    if (await verifyReleaseFile(entry.name, actualFileSha)) {
      approvedBundled['custom_nodes/' + entry.name] = actualFileSha;
      continue;
    }

    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `首次登记检测到缺少独立授权依据的单文件扩展「custom_nodes/${entry.name}」（既无独立扩展授权清单/归档，也未匹配受信发行版摘要），禁止将其直接纳入入口可信清单；请提供受信发行材料、独立扩展授权清单或先停用（.disabled）后再登记。`,
    );
  }

  // Persist ONLY after EVERY loadable directory and single-file node in `custom_nodes/` has passed independent verification!
  if (params.hostStateDir) {
    for (const extRec of recordsToPersist) {
      await upsertVerifiedExtensionTrustRecord(params.hostStateDir, extRec, platform);
    }
  }
  return { records: allVerifiedRecords, approvedBundled };
}

async function verifyAuthorizedCustomNodes(
  comfyCodeDirReal: string,
  allTrustRecords: readonly ManagedInstallTrustRecord[],
  platform: NodeJS.Platform,
  options?: { readonly officialCustomNodeFiles?: ReadonlySet<string> },
): Promise<void> {
  const customNodesDir = path.join(comfyCodeDirReal, 'custom_nodes');
  if (!existsSync(customNodesDir)) return;
  const validCn = await validateLocalFilesystemPath(customNodesDir, {
    labelZh: 'ComfyUI custom_nodes 目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  if (!isPathInsideRoot(comfyCodeDirReal, validCn.realPath)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      'custom_nodes 目录越出 ComfyUI 代码目录边界，已拒绝执行。',
    );
  }

  const authorizedExts = allTrustRecords.filter(
    (r): r is VerifiedExtensionTrustRecord =>
      r.schemaVersion === 2 &&
      r.credentialKind === 'extension' &&
      normalizePathCmp(r.comfyCodeDir, platform) === normalizePathCmp(comfyCodeDirReal, platform),
  );
  const officialFiles = options?.officialCustomNodeFiles;

  const entries = await readdir(validCn.realPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `custom_nodes 包含符号链接/目录联接「${entry.name}」，已拒绝执行。`,
      );
    }
    if (entry.isDirectory()) {
      if (entry.name === '__pycache__' || entry.name.endsWith('.disabled')) {
        continue;
      }

      const matchedExt = authorizedExts.find(
        (r) =>
          (r.extensionEntryKind ?? 'dir') === 'dir' &&
          normalizePathCmp(r.extensionDirName, platform) === normalizePathCmp(entry.name, platform),
      );
      if (!matchedExt) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `检测到未经独立授权的扩展目录「custom_nodes/${entry.name}」，已拒绝执行。`,
        );
      }
      if (matchedExt.sourceKind === 'custom_node_managed' && !isValidSha256Hex(matchedExt.archiveSha256)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `受管扩展「custom_nodes/${entry.name}」的独立授权凭据缺少归档摘要，已拒绝执行。`,
        );
      }
      const extDirPath = path.join(validCn.realPath, entry.name);
      const liveExtManifest = await collectExecutableSourceManifestForDirectory(extDirPath, {
        platform,
        excludeCustomNodeSubdirs: false,
        labelZh: `ComfyUI 扩展「custom_nodes/${entry.name}」`,
      });
      assertExecutableManifestExactMatch(
        liveExtManifest,
        matchedExt.executableFileDigests,
        matchedExt.executableManifestSha256,
        platform,
        `ComfyUI 扩展「custom_nodes/${entry.name}」`,
      );
      continue;
    }

    if (!entry.isFile() || entry.name.endsWith('.disabled') || !EXECUTABLE_PYTHON_FILE_RE.test(entry.name)) {
      continue;
    }

    // Release-bundled top-level files already pinned in the entrypoint manifest were strictly verified there.
    if (officialFiles?.has(normalizeManifestRelKey(entry.name, platform))) {
      continue;
    }

    const matchedFileExt = authorizedExts.find(
      (r) =>
        r.extensionEntryKind === 'file' &&
        normalizePathCmp(r.extensionDirName, platform) === normalizePathCmp(entry.name, platform),
    );
    if (!matchedFileExt) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `检测到未经独立授权的单文件扩展「custom_nodes/${entry.name}」，已拒绝执行。`,
      );
    }
    const singleFilePath = path.join(validCn.realPath, entry.name);
    const validSingle = await validateLocalFilesystemPath(singleFilePath, {
      labelZh: `ComfyUI 单文件扩展 custom_nodes/${entry.name}`,
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validCn.realPath, validSingle.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `单文件扩展「custom_nodes/${entry.name}」越出 custom_nodes 目录边界，已拒绝执行。`,
      );
    }
    const actualSha = await computeFileSha256Hex(validSingle.realPath);
    const liveSingleManifest: ExecutableSourceManifest = {
      executableFileDigests: { [entry.name]: actualSha },
      executableManifestSha256: computeExecutableManifestSha256({ [entry.name]: actualSha }),
    };
    assertExecutableManifestExactMatch(
      liveSingleManifest,
      matchedFileExt.executableFileDigests,
      matchedFileExt.executableManifestSha256,
      platform,
      `ComfyUI 单文件扩展「custom_nodes/${entry.name}」`,
    );
  }
}

export async function collectCoreComfyFileDigests(
  comfyCodeDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{
  readonly mainPyRealPath: string;
  readonly mainPySha256: string;
  readonly coreFileDigests: Readonly<Record<string, string>>;
}> {
  const validatedCode = await validateLocalFilesystemPath(comfyCodeDir, {
    labelZh: 'ComfyUI 代码目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const validatedMain = await validateLocalFilesystemPath(
    path.join(validatedCode.realPath, 'main.py'),
    {
      labelZh: 'ComfyUI main.py',
      requireExists: true,
      expectKind: 'file',
      platform,
    },
  );
  if (!isPathInsideRoot(validatedCode.realPath, validatedMain.realPath)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      'ComfyUI main.py 越出代码目录边界，已拒绝采集摘要。',
    );
  }
  const mainPySha256 = await computeFileSha256Hex(validatedMain.realPath);
  const digests: Record<string, string> = {};
  for (const rel of COMFY_REQUIRED_CORE_FILES) {
    const candidate = path.join(validatedCode.realPath, rel);
    const validCore = await validateLocalFilesystemPath(candidate, {
      labelZh: `ComfyUI 核心模块 ${rel}`,
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validatedCode.realPath, validCore.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `ComfyUI 核心模块 ${rel} 越出代码目录边界，已拒绝采集摘要。`,
      );
    }
    digests[rel] = await computeFileSha256Hex(validCore.realPath);
  }
  const comfyInit = path.join(validatedCode.realPath, 'comfy', '__init__.py');
  if (existsSync(comfyInit)) {
    const validInit = await validateLocalFilesystemPath(comfyInit, {
      labelZh: 'ComfyUI comfy/__init__.py',
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validatedCode.realPath, validInit.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        'ComfyUI comfy/__init__.py 越出代码目录边界，已拒绝采集摘要。',
      );
    }
    digests['comfy/__init__.py'] = await computeFileSha256Hex(validInit.realPath);
  }
  return {
    mainPyRealPath: validatedMain.realPath,
    mainPySha256,
    coreFileDigests: digests,
  };
}

/**
 * Builds Split Credential #1 (`credentialKind: 'interpreter'`).
 * Strictly inspects ONLY the Python interpreter, its base Python home, and Python DLL.
 * NEVER reads, hashes, or trusts `main.py` or any ComfyUI code directory!
 */
export async function buildVerifiedInterpreterTrustRecord(params: {
  readonly recordId?: string;
  readonly sourceKind: TrustRecordSourceKind;
  readonly installRootDir: string;
  readonly comfyCodeDir?: string;
  readonly pythonExecPath: string;
  readonly basePythonExecPath?: string;
  readonly platform?: NodeJS.Platform;
}): Promise<VerifiedInterpreterTrustRecord> {
  const platform = params.platform ?? process.platform;
  const validInstall = await validateLocalFilesystemPath(params.installRootDir, {
    labelZh: 'ComfyUI 安装根目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });

  let comfyCodeDirResolved: string | undefined;
  if (params.comfyCodeDir?.trim()) {
    const validCodePath = await validateLocalFilesystemPath(params.comfyCodeDir.trim(), {
      labelZh: 'ComfyUI 代码目录',
      requireExists: false,
      platform,
    });
    comfyCodeDirResolved = validCodePath.realPath;
  }

  const validPy = await validateLocalFilesystemPath(params.pythonExecPath.trim(), {
    labelZh: 'Python 解释器',
    requireExists: true,
    expectKind: 'file',
    allowLeafSymlinkOnPosix: true,
    platform,
  });
  const pythonRealPath = validPy.realPath;
  const pythonAliasPath = validPy.resolvedPath;
  const pythonSha256 = await computeFileSha256Hex(validPy.realPath);

  let basePythonRealPath: string | undefined;
  let basePythonSha256: string | undefined;
  let pythonDllName: string | undefined;
  let pythonDllSha256: string | undefined;

  if (platform === 'win32') {
    const baseDirect = verifyWindowsBasePythonHomeSync(validPy.realPath);
    if (baseDirect.ok && baseDirect.pythonDllPath && baseDirect.pythonDllName) {
      pythonDllName = baseDirect.pythonDllName;
      pythonDllSha256 = await computeFileSha256Hex(baseDirect.pythonDllPath);
    } else {
      const venvRoot = path.dirname(path.dirname(validPy.realPath));
      const homeDirRaw = parsePyvenvHomeSync(path.join(venvRoot, 'pyvenv.cfg'));
      const basePathCand =
        params.basePythonExecPath?.trim() ||
        (homeDirRaw ? path.join(homeDirRaw, 'python.exe') : '');
      if (basePathCand && existsSync(basePathCand)) {
        const baseInfo = verifyWindowsBasePythonHomeSync(basePathCand);
        if (baseInfo.ok && baseInfo.realPath) {
          basePythonRealPath = baseInfo.realPath;
          basePythonSha256 = await computeFileSha256Hex(baseInfo.realPath);
          if (baseInfo.pythonDllPath && baseInfo.pythonDllName) {
            pythonDllName = baseInfo.pythonDllName;
            pythonDllSha256 = await computeFileSha256Hex(baseInfo.pythonDllPath);
          }
        }
      }
    }
  } else if (params.basePythonExecPath?.trim() && existsSync(params.basePythonExecPath.trim())) {
    const validBase = await validateLocalFilesystemPath(params.basePythonExecPath.trim(), {
      labelZh: '基础 Python 解释器',
      requireExists: true,
      expectKind: 'file',
      allowLeafSymlinkOnPosix: true,
      platform,
    });
    basePythonRealPath = validBase.realPath;
    basePythonSha256 = await computeFileSha256Hex(validBase.realPath);
  }

  return {
    schemaVersion: 2,
    credentialKind: 'interpreter',
    recordId: params.recordId ?? `interp_${randomUUID()}`,
    sourceKind: params.sourceKind,
    recordedAt: new Date().toISOString(),
    installRootReal: validInstall.realPath,
    ...(comfyCodeDirResolved ? { comfyCodeDir: comfyCodeDirResolved } : {}),
    pythonRealPath,
    pythonAliasPath,
    pythonSha256,
    ...(basePythonRealPath ? { basePythonRealPath } : {}),
    ...(basePythonSha256 ? { basePythonSha256 } : {}),
    ...(pythonDllName ? { pythonDllName } : {}),
    ...(pythonDllSha256 ? { pythonDllSha256 } : {}),
  };
}

/**
 * Builds Split Credential #2 (`credentialKind: 'entrypoint'`).
 * For `bootstrap_managed`, REQUIRES an independently verified release archive SHA-256
 * (`pinned_official_release` or `independent_release_manifest`).
 */
export async function buildVerifiedEntrypointTrustRecord(params: {
  readonly recordId?: string;
  readonly sourceKind: TrustRecordSourceKind;
  readonly installRootDir: string;
  readonly comfyCodeDir: string;
  readonly releaseVersion?: string;
  readonly releaseArchiveSha256?: string;
  readonly releaseVerificationKind: EntrypointReleaseVerificationKind;
  readonly dependencyManifest?: ReleaseDependencyManifest;
  readonly excludeCustomNodeSingleFiles?: readonly string[];
  readonly installState?: 'staged_extract' | 'completed';
  readonly installCompletedAt?: string;
  readonly platform?: NodeJS.Platform;
}): Promise<VerifiedEntrypointTrustRecord> {
  const platform = params.platform ?? process.platform;
  const installState = params.installState ?? 'completed';
  if (params.sourceKind === 'bootstrap_managed') {
    if (!isValidSha256Hex(params.releaseArchiveSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '受管 ComfyUI 入口凭据必须绑定经独立核验的发行归档 SHA-256 摘要，拒绝提前签发。',
      );
    }
    if (
      params.releaseVerificationKind !== 'pinned_official_release' &&
      params.releaseVerificationKind !== 'independent_release_manifest'
    ) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '受管 ComfyUI 入口凭据必须来自独立发行摘要或官方固定清单校验。',
      );
    }
  }

  const validInstall = await validateLocalFilesystemPath(params.installRootDir, {
    labelZh: 'ComfyUI 安装根目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const validCode = await validateLocalFilesystemPath(params.comfyCodeDir, {
    labelZh: 'ComfyUI 代码目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });

  assertNoPythonHijackShadowFiles(validCode.realPath, 'ComfyUI 代码目录');
  const core = await collectCoreComfyFileDigests(validCode.realPath, platform);
  const fullManifest = await collectComfyExecutableSourceManifest(validCode.realPath, platform, {
    ...(params.excludeCustomNodeSingleFiles?.length
      ? { excludeCustomNodeSingleFiles: params.excludeCustomNodeSingleFiles }
      : {}),
  });
  const nowIso = new Date().toISOString();

  return {
    schemaVersion: 2,
    credentialKind: 'entrypoint',
    recordId: params.recordId ?? `entry_${randomUUID()}`,
    sourceKind: params.sourceKind,
    recordedAt: nowIso,
    installRootReal: validInstall.realPath,
    comfyCodeDir: validCode.realPath,
    mainPyRealPath: core.mainPyRealPath,
    mainPySha256: core.mainPySha256,
    coreFileDigests: core.coreFileDigests,
    executableManifestVersion: EXECUTABLE_MANIFEST_VERSION,
    executableFileDigests: fullManifest.executableFileDigests,
    executableManifestSha256: fullManifest.executableManifestSha256,
    ...(params.dependencyManifest
      ? {
          dependencyFileDigests: params.dependencyManifest.dependencyFileDigests,
          dependencyManifestSha256: params.dependencyManifest.dependencyManifestSha256,
        }
      : {}),
    ...(params.releaseVersion ? { releaseVersion: params.releaseVersion } : {}),
    ...(params.releaseArchiveSha256
      ? { releaseArchiveSha256: params.releaseArchiveSha256.trim().toLowerCase() }
      : {}),
    releaseVerificationKind: params.releaseVerificationKind,
    installState,
    ...(installState === 'completed'
      ? { installCompletedAt: params.installCompletedAt ?? nowIso }
      : {}),
  };
}

function collectAllowedReleaseDigests(trustContext: ExecutionTrustContext | undefined): ReadonlySet<string> {
  const digests = new Set<string>([OFFICIAL_COMFY_RELEASE_SHA256.toLowerCase()]);
  for (const extra of trustContext?.trustedReleaseDigests ?? []) {
    if (isValidSha256Hex(extra)) {
      digests.add(extra.trim().toLowerCase());
    }
  }
  return digests;
}

export interface LegacyTrustMigrationReport {
  readonly migratedEntrypoints: number;
  readonly migratedInterpreters: number;
  readonly droppedPrematureLegacyRecords: number;
  readonly skippedUnverifiedLegacyEntrypoints: number;
  readonly totalRecordsAfter: number;
}

export interface MigrateLegacyTrustRecordsOptions {
  readonly platform?: NodeJS.Platform;
  readonly trustContext?: ExecutionTrustContext;
  /** Independently verified ComfyUI release ZIP buffers for re-verifying full release content prior to upgrade. */
  readonly verifiedReleaseArchives?: readonly Buffer[];
  /** Independently verified ComfyUI release ZIP file paths on disk. */
  readonly verifiedReleaseArchivePaths?: readonly string[];
  /** Independently verified expected executable file digest maps keyed by release archive SHA-256. */
  readonly verifiedReleaseManifests?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Optional async resolver returning a release ZIP buffer whose SHA-256 is verified against `trustedReleaseDigests`. */
  readonly resolveVerifiedReleaseArchive?: (releaseArchiveSha256: string) => Promise<Buffer | null>;
}

/**
 * Upgrades legacy `schemaVersion: 1` records and older manifest-less `schemaVersion: 2` entrypoint
 * records in `trusted-execution-records.json` ONLY AFTER re-verifying the complete live executable
 * source tree against independently verified release content (archive buffer/path or manifest whose
 * release archive SHA-256 is in `trustedReleaseDigests`).
 *
 * - Premature v1 records (missing/untrusted `releaseArchiveSha256`) are dropped and NEVER upgraded.
 * - Old v1 or manifest-less v2 entrypoint records without verified release content (or whose live files
 *   diverge from the verified release content by even 1 file/byte) are NOT upgraded!
 */
export async function migrateLegacyTrustRecords(
  hostStateDir: string,
  options?: MigrateLegacyTrustRecordsOptions,
): Promise<LegacyTrustMigrationReport> {
  const platform = options?.platform ?? process.platform;
  const validatedDir = await validateLocalFilesystemPath(hostStateDir, {
    labelZh: '宿主可信记录目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const existing = await loadManagedInstallTrustRecords(validatedDir.realPath, platform);
  const trustedReleases = collectAllowedReleaseDigests(options?.trustContext);

  // Build map of archiveSha256 -> expected executable source manifest (+ optional dependency manifest)
  // strictly from caller/Host-supplied verified release content whose archive SHA-256 is in `trustedReleases`!
  const verifiedManifestByArchiveSha = new Map<
    string,
    { readonly executable: ExecutableSourceManifest; readonly dependency?: ReleaseDependencyManifest }
  >();

  const registerZipBufferIfTrusted = (zipBuf: Buffer): void => {
    const archiveSha = createHash('sha256').update(zipBuf).digest('hex').toLowerCase();
    if (!trustedReleases.has(archiveSha)) return;
    try {
      const executable = computeExecutableSourceManifestFromZipBuffer(zipBuf);
      let dependency: ReleaseDependencyManifest | undefined;
      try {
        dependency = computeReleaseDependencyManifestFromZipBuffer(zipBuf);
      } catch {
        dependency = undefined;
      }
      verifiedManifestByArchiveSha.set(archiveSha, {
        executable,
        ...(dependency ? { dependency } : {}),
      });
    } catch {
      // Ignore corrupt archive
    }
  };

  for (const zipBuf of [
    ...(options?.trustContext?.verifiedReleaseArchives ?? []),
    ...(options?.verifiedReleaseArchives ?? []),
  ]) {
    registerZipBufferIfTrusted(zipBuf);
  }
  for (const zipPath of [
    ...(options?.trustContext?.verifiedReleaseArchivePaths ?? []),
    ...(options?.verifiedReleaseArchivePaths ?? []),
  ]) {
    try {
      const validZip = await validateLocalFilesystemPath(zipPath, {
        labelZh: 'ComfyUI 发行归档文件',
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      const zipBuf = await readFile(validZip.realPath);
      registerZipBufferIfTrusted(zipBuf);
    } catch {
      // Ignore unreadable or untrusted archive path
    }
  }
  for (const manifestMap of [
    options?.trustContext?.verifiedReleaseManifests ?? {},
    options?.verifiedReleaseManifests ?? {},
  ]) {
    for (const [rawSha, digests] of Object.entries(manifestMap)) {
      const normSha = rawSha.trim().toLowerCase();
      if (!isValidSha256Hex(normSha) || !trustedReleases.has(normSha)) continue;
      verifiedManifestByArchiveSha.set(normSha, {
        executable: {
          executableFileDigests: { ...digests },
          executableManifestSha256: computeExecutableManifestSha256(digests),
        },
      });
    }
  }

  const archiveResolver =
    options?.resolveVerifiedReleaseArchive ?? options?.trustContext?.resolveVerifiedReleaseArchive;

  const nextRecords: ManagedInstallTrustRecord[] = [];
  const seenInterpRecordIds = new Set<string>(
    existing
      .filter((r): r is VerifiedInterpreterTrustRecord => r.schemaVersion === 2 && r.credentialKind === 'interpreter')
      .map((r) => r.recordId),
  );
  let migratedEntrypoints = 0;
  let migratedInterpreters = 0;
  let droppedPrematureLegacyRecords = 0;
  let skippedUnverifiedLegacyEntrypoints = 0;
  let mutated = false;

  const tryReverifyAndUpgradeEntrypoint = async (params: {
    readonly recordId: string;
    readonly sourceKind: TrustRecordSourceKind;
    readonly recordedAt: string;
    readonly installRootReal: string;
    readonly comfyCodeDir: string;
    readonly mainPyRealPath?: string;
    readonly mainPySha256?: string;
    readonly coreFileDigests?: Readonly<Record<string, string>>;
    readonly releaseVersion?: string;
    readonly releaseArchiveSha256?: string;
    readonly installState: 'staged_extract' | 'completed';
    readonly installCompletedAt?: string;
    readonly requireDependencyManifest?: boolean;
  }): Promise<VerifiedEntrypointTrustRecord | null> => {
    if (
      !params.mainPyRealPath ||
      !isValidSha256Hex(params.mainPySha256) ||
      !params.coreFileDigests ||
      !existsSync(params.mainPyRealPath)
    ) {
      return null;
    }
    const archiveSha = params.releaseArchiveSha256?.trim().toLowerCase();
    if (!isValidSha256Hex(archiveSha) || !trustedReleases.has(archiveSha)) {
      return null;
    }
    let expectedBundle = verifiedManifestByArchiveSha.get(archiveSha);
    if ((!expectedBundle || (params.requireDependencyManifest && !expectedBundle.dependency)) && archiveResolver) {
      try {
        const fetchedBuf = await archiveResolver(archiveSha);
        if (fetchedBuf) {
          const fetchedSha = createHash('sha256').update(fetchedBuf).digest('hex').toLowerCase();
          if (sha256Equal(fetchedSha, archiveSha)) {
            registerZipBufferIfTrusted(fetchedBuf);
            expectedBundle = verifiedManifestByArchiveSha.get(archiveSha);
          }
        }
      } catch {
        expectedBundle = undefined;
      }
    }
    if (!expectedBundle) {
      return null;
    }
    if (params.requireDependencyManifest && !expectedBundle.dependency) {
      return null;
    }
    const expectedReleaseManifest = expectedBundle.executable;
    try {
      const validCode = await validateLocalFilesystemPath(params.comfyCodeDir, {
        labelZh: 'ComfyUI 代码目录',
        requireExists: true,
        expectKind: 'dir',
        platform,
      });
      const validMain = await validateLocalFilesystemPath(params.mainPyRealPath, {
        labelZh: 'ComfyUI main.py',
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      assertNoPythonHijackShadowFiles(validCode.realPath, 'ComfyUI 代码目录');
      const hasAllCore = COMFY_REQUIRED_CORE_FILES.every((f) =>
        isValidSha256Hex(params.coreFileDigests?.[f]),
      );
      if (
        !hasAllCore ||
        !isPathInsideRoot(validCode.realPath, validMain.realPath) ||
        !sha256Equal(await computeFileSha256Hex(validMain.realPath), params.mainPySha256)
      ) {
        return null;
      }
      for (const [rel, expectedSha] of Object.entries(params.coreFileDigests)) {
        const target = path.join(validCode.realPath, rel);
        const validCore = await validateLocalFilesystemPath(target, {
          labelZh: `ComfyUI 核心模块 ${rel}`,
          requireExists: true,
          expectKind: 'file',
          platform,
        });
        if (
          !isPathInsideRoot(validCode.realPath, validCore.realPath) ||
          !sha256Equal(await computeFileSha256Hex(validCore.realPath), expectedSha)
        ) {
          return null;
        }
      }
      // Re-verify COMPLETE live executable source tree against the independently verified release content!
      const officialCustomNodeFiles = new Set<string>();
      for (const rel of Object.keys(expectedReleaseManifest.executableFileDigests)) {
        if (rel.startsWith('custom_nodes/')) {
          const tail = rel.slice('custom_nodes/'.length);
          if (tail && !tail.includes('/')) {
            officialCustomNodeFiles.add(normalizeManifestRelKey(tail, platform));
          }
        }
      }
      const authorizedSingleFilesForMigration = existing
        .filter(
          (r): r is VerifiedExtensionTrustRecord =>
            r.schemaVersion === 2 &&
            r.credentialKind === 'extension' &&
            r.extensionEntryKind === 'file' &&
            normalizePathCmp(r.comfyCodeDir, platform) === normalizePathCmp(validCode.realPath, platform) &&
            !officialCustomNodeFiles.has(normalizeManifestRelKey(r.extensionDirName, platform)),
        )
        .map((r) => r.extensionDirName);
      const liveManifest = await collectComfyExecutableSourceManifest(validCode.realPath, platform, {
        ...(authorizedSingleFilesForMigration.length > 0
          ? { excludeCustomNodeSingleFiles: authorizedSingleFilesForMigration }
          : {}),
      });
      assertExecutableManifestExactMatch(
        liveManifest,
        expectedReleaseManifest.executableFileDigests,
        expectedReleaseManifest.executableManifestSha256,
        platform,
        '旧版 ComfyUI 发行内容复核',
      );
      await verifyAuthorizedCustomNodes(validCode.realPath, existing, platform, {
        officialCustomNodeFiles,
      });

      if (params.requireDependencyManifest && expectedBundle.dependency) {
        await readVerifiedDependencyFiles({
          comfyCodeDir: validCode.realPath,
          expectedDependencyFileDigests: expectedBundle.dependency.dependencyFileDigests,
          expectedDependencyManifestSha256: expectedBundle.dependency.dependencyManifestSha256,
          platform,
        });
      }
      return {
        schemaVersion: 2,
        credentialKind: 'entrypoint',
        recordId: params.recordId.startsWith('entry_') ? params.recordId : `entry_mig_${params.recordId}`,
        sourceKind: params.sourceKind,
        recordedAt: params.recordedAt,
        installRootReal: params.installRootReal,
        comfyCodeDir: validCode.realPath,
        mainPyRealPath: validMain.realPath,
        mainPySha256: params.mainPySha256.toLowerCase(),
        coreFileDigests: { ...params.coreFileDigests },
        executableManifestVersion: EXECUTABLE_MANIFEST_VERSION,
        executableFileDigests: liveManifest.executableFileDigests,
        executableManifestSha256: liveManifest.executableManifestSha256,
        ...(expectedBundle.dependency
          ? {
              dependencyFileDigests: expectedBundle.dependency.dependencyFileDigests,
              dependencyManifestSha256: expectedBundle.dependency.dependencyManifestSha256,
            }
          : {}),
        ...(params.releaseVersion ? { releaseVersion: params.releaseVersion } : {}),
        releaseArchiveSha256: archiveSha,
        releaseVerificationKind:
          params.sourceKind === 'bootstrap_managed'
            ? sha256Equal(archiveSha, OFFICIAL_COMFY_RELEASE_SHA256)
              ? 'pinned_official_release'
              : 'independent_release_manifest'
            : params.sourceKind === 'host_static_config'
              ? 'host_static_enrolled'
              : params.sourceKind === 'os_registered_distro'
                ? 'os_distro_enrolled'
                : 'operator_enrolled',
        installState: params.installState,
        ...(params.installState === 'completed'
          ? { installCompletedAt: params.installCompletedAt ?? params.recordedAt }
          : {}),
      };
    } catch {
      return null;
    }
  };

  for (const rec of existing) {
    if (rec.schemaVersion === 2) {
      const missingExecutableManifest =
        rec.credentialKind === 'entrypoint' &&
        (rec.executableManifestVersion !== EXECUTABLE_MANIFEST_VERSION ||
          !rec.executableFileDigests ||
          !isValidSha256Hex(rec.executableManifestSha256));
      const missingStagedDependencyManifest =
        rec.credentialKind === 'entrypoint' &&
        rec.sourceKind === 'bootstrap_managed' &&
        rec.installState === 'staged_extract' &&
        (!rec.dependencyFileDigests || !isValidSha256Hex(rec.dependencyManifestSha256));
      if (rec.credentialKind === 'entrypoint' && (missingExecutableManifest || missingStagedDependencyManifest)) {
        const upgraded = await tryReverifyAndUpgradeEntrypoint({
          recordId: rec.recordId,
          sourceKind: rec.sourceKind,
          recordedAt: rec.recordedAt,
          installRootReal: rec.installRootReal,
          comfyCodeDir: rec.comfyCodeDir,
          mainPyRealPath: rec.mainPyRealPath,
          mainPySha256: rec.mainPySha256,
          coreFileDigests: rec.coreFileDigests,
          ...(rec.releaseVersion ? { releaseVersion: rec.releaseVersion } : {}),
          ...(rec.releaseArchiveSha256 ? { releaseArchiveSha256: rec.releaseArchiveSha256 } : {}),
          installState: rec.installState,
          ...(rec.installCompletedAt ? { installCompletedAt: rec.installCompletedAt } : {}),
          ...(missingStagedDependencyManifest ? { requireDependencyManifest: true } : {}),
        });
        if (upgraded) {
          nextRecords.push(upgraded);
          migratedEntrypoints += 1;
          mutated = true;
        } else {
          // Retain un-upgraded old record (which verifyEntrypointAgainstTrustRecord refuses) so re-verification can retry once archive is provided
          nextRecords.push(rec);
          skippedUnverifiedLegacyEntrypoints += 1;
        }
        continue;
      }
      nextRecords.push(rec);
      continue;
    }

    const isPrematureLegacy =
      rec.sourceKind === 'bootstrap_managed' &&
      (!isValidSha256Hex(rec.releaseArchiveSha256) ||
        !trustedReleases.has(rec.releaseArchiveSha256.trim().toLowerCase()));

    let entryVerified = false;
    if (!isPrematureLegacy) {
      const upgraded = await tryReverifyAndUpgradeEntrypoint({
        recordId: rec.recordId,
        sourceKind: rec.sourceKind,
        recordedAt: rec.recordedAt,
        installRootReal: rec.installRootReal,
        comfyCodeDir: rec.comfyCodeDir,
        ...(rec.mainPyRealPath ? { mainPyRealPath: rec.mainPyRealPath } : {}),
        ...(rec.mainPySha256 ? { mainPySha256: rec.mainPySha256 } : {}),
        ...(rec.coreFileDigests ? { coreFileDigests: rec.coreFileDigests } : {}),
        ...(rec.releaseArchiveSha256 ? { releaseArchiveSha256: rec.releaseArchiveSha256 } : {}),
        installState: 'completed',
        installCompletedAt: rec.recordedAt,
      });
      if (upgraded) {
        nextRecords.push(upgraded);
        migratedEntrypoints += 1;
        entryVerified = true;
        mutated = true;
      } else {
        // Keep legacy v1 record only if it had a trusted releaseArchiveSha256 awaiting release content verification;
        // verifyEntrypointAgainstTrustRecord strictly rejects v1 records until upgraded!
        skippedUnverifiedLegacyEntrypoints += 1;
        nextRecords.push(rec);
      }
    } else {
      mutated = true;
    }

    let interpMigrated = false;
    const candidateInterpId = `interp_mig_${rec.recordId}`;
    if (
      !seenInterpRecordIds.has(candidateInterpId) &&
      rec.pythonRealPath &&
      isValidSha256Hex(rec.pythonSha256) &&
      existsSync(rec.pythonRealPath)
    ) {
      try {
        const validPy = await validateLocalFilesystemPath(rec.pythonAliasPath || rec.pythonRealPath, {
          labelZh: 'Python 解释器',
          requireExists: true,
          expectKind: 'file',
          allowLeafSymlinkOnPosix: true,
          platform,
        });
        const pyMatch = await verifyLegacyV1PythonPortion(rec, validPy, platform);
        if (pyMatch) {
          const v2Interp: VerifiedInterpreterTrustRecord = {
            schemaVersion: 2,
            credentialKind: 'interpreter',
            recordId: candidateInterpId,
            sourceKind: rec.sourceKind,
            recordedAt: rec.recordedAt,
            installRootReal: rec.installRootReal,
            ...(rec.comfyCodeDir ? { comfyCodeDir: rec.comfyCodeDir } : {}),
            pythonRealPath: validPy.realPath,
            pythonAliasPath: validPy.resolvedPath,
            pythonSha256: rec.pythonSha256.toLowerCase(),
            ...(rec.basePythonRealPath ? { basePythonRealPath: rec.basePythonRealPath } : {}),
            ...(rec.basePythonSha256 ? { basePythonSha256: rec.basePythonSha256.toLowerCase() } : {}),
            ...(rec.pythonDllName ? { pythonDllName: rec.pythonDllName } : {}),
            ...(rec.pythonDllSha256 ? { pythonDllSha256: rec.pythonDllSha256.toLowerCase() } : {}),
          };
          nextRecords.push(v2Interp);
          seenInterpRecordIds.add(candidateInterpId);
          migratedInterpreters += 1;
          interpMigrated = true;
          mutated = true;
        }
      } catch {
        interpMigrated = false;
      }
    }

    if (isPrematureLegacy) {
      droppedPrematureLegacyRecords += 1;
      void interpMigrated;
    } else if (!entryVerified) {
      void interpMigrated;
    }
  }

  if (mutated) {
    await writeTrustRecordsFileAtomically(validatedDir.realPath, nextRecords);
  }
  return {
    migratedEntrypoints,
    migratedInterpreters,
    droppedPrematureLegacyRecords,
    skippedUnverifiedLegacyEntrypoints,
    totalRecordsAfter: nextRecords.length,
  };
}

async function resolveAllTrustRecords(
  trustContext: ExecutionTrustContext | undefined,
  platform: NodeJS.Platform,
): Promise<readonly ManagedInstallTrustRecord[]> {
  const list: ManagedInstallTrustRecord[] = [];
  if (trustContext?.trustRecords) {
    list.push(...trustContext.trustRecords);
  }
  if (trustContext?.hostStateDir) {
    const persisted = await loadManagedInstallTrustRecords(trustContext.hostStateDir, platform);
    list.push(...persisted);
  }
  return list;
}

function collectTrustedDshPythonHomesSync(
  dshHome: string | undefined,
  platform: NodeJS.Platform,
): readonly string[] {
  if (!dshHome?.trim()) return [];
  const dshReal = resolveSafeLocalRealDirSync(dshHome, platform);
  if (!dshReal) return [];
  const homes: string[] = [];
  for (const rt of ['dsh-next-primary-runtime', 'dsh-primary-runtime']) {
    for (const rel of [
      path.join('dsh-runtimes', rt, 'dependencies', 'python'),
      path.join('dsh-runtimes', rt, 'dependencies', 'python', 'bin'),
    ]) {
      const candidate = resolveSafeLocalRealDirSync(path.join(dshReal, rel), platform);
      if (candidate) homes.push(candidate);
    }
  }
  return homes;
}

function isPosixSystemPythonRoot(dirPath: string): boolean {
  const normalized = path.posix.normalize(dirPath);
  if (
    normalized === '/usr/bin' ||
    normalized === '/usr/local/bin' ||
    normalized === '/opt/homebrew/bin'
  ) {
    return true;
  }
  if (
    /^\/Library\/Frameworks\/Python\.framework\/Versions\/[^/]+\/bin$/.test(normalized) ||
    /^\/usr\/lib\/python3(?:\.\d+)?$/.test(normalized)
  ) {
    return true;
  }
  return false;
}

async function collectOsRegisteredDistroCodeDirs(
  trustContext: ExecutionTrustContext | undefined,
  platform: NodeJS.Platform,
): Promise<readonly string[]> {
  const roots: string[] = [];
  const addCandidateRoot = (rawRoot: string) => {
    const resolved = resolveSafeLocalRealDirSync(rawRoot, platform);
    if (!resolved) return;
    roots.push(resolved);
    for (const sub of [
      path.join(resolved, 'ComfyUI'),
      path.join(resolved, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI'),
      path.join(resolved, 'resources', 'ComfyUI'),
    ]) {
      const subReal = resolveSafeLocalRealDirSync(sub, platform);
      if (subReal) roots.push(subReal);
    }
  };

  if (trustContext?.osRegisteredDistroRoots) {
    for (const raw of trustContext.osRegisteredDistroRoots) {
      addCandidateRoot(raw);
    }
  }

  if (trustContext?.disableOsDistroDiscovery) {
    return roots;
  }

  const verifySig = trustContext?.verifyAuthenticode ?? verifyWindowsAuthenticodeSignature;

  // 1. ComfyUI Desktop OS config (`%APPDATA%\ComfyUI\config.json` / `%LOCALAPPDATA%\Programs\@comfyorgcomfyui-electron`)
  const appData =
    process.env.APPDATA ||
    (platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Roaming')
      : path.join(os.homedir(), '.config'));
  const localAppData =
    process.env.LOCALAPPDATA ||
    (platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Local')
      : path.join(os.homedir(), '.local', 'share'));

  let verifiedComfyDesktopExecutable = platform !== 'win32';
  if (platform === 'win32') {
    const electronAppDir = resolveSafeLocalRealDirSync(
      path.join(localAppData, 'Programs', '@comfyorgcomfyui-electron'),
      'win32',
    );
    if (electronAppDir) {
      const desktopExe = resolveSafeLocalRealFileSync(
        path.join(electronAppDir, 'ComfyUI.exe'),
        'win32',
      );
      if (desktopExe) {
        const sig = await verifySig(desktopExe);
        if (sig.status === 'Valid' && isTrustedAuthenticodeSubject(sig.subject, COMFY_DESKTOP_PUBLISHERS)) {
          verifiedComfyDesktopExecutable = true;
          addCandidateRoot(electronAppDir);
        }
      }
    }
  }

  // Only consume user-writable `%APPDATA%\ComfyUI\config.json` on Windows when a signed ComfyUI Desktop
  // executable is actually installed and verified via OS Authenticode!
  if (verifiedComfyDesktopExecutable) {
    const comfyDesktopCfg = resolveSafeLocalRealFileSync(
      path.join(appData, 'ComfyUI', 'config.json'),
      platform,
    );
    if (comfyDesktopCfg) {
      try {
        const parsed = JSON.parse(await readFile(comfyDesktopCfg, 'utf8')) as {
          basePath?: string;
          comfyPath?: string;
        };
        if (typeof parsed.basePath === 'string' && parsed.basePath.trim()) {
          addCandidateRoot(parsed.basePath.trim());
        }
        if (typeof parsed.comfyPath === 'string' && parsed.comfyPath.trim()) {
          addCandidateRoot(parsed.comfyPath.trim());
        }
      } catch {
        // ignore malformed desktop config
      }
    }
  }

  // 2. Stability Matrix OS config (`%APPDATA%\StabilityMatrix\settings.json`)
  const smCfg = resolveSafeLocalRealFileSync(
    path.join(appData, 'StabilityMatrix', 'settings.json'),
    platform,
  );
  if (smCfg) {
    try {
      const parsed = JSON.parse(await readFile(smCfg, 'utf8')) as { LibraryDir?: string };
      if (typeof parsed.LibraryDir === 'string' && parsed.LibraryDir.trim()) {
        const libReal = resolveSafeLocalRealDirSync(parsed.LibraryDir.trim(), platform);
        if (libReal) {
          addCandidateRoot(path.join(libReal, 'Packages', 'ComfyUI'));
          addCandidateRoot(path.join(libReal, 'Data', 'Packages', 'ComfyUI'));
        }
      }
    } catch {
      // ignore malformed Stability Matrix settings
    }
  }

  return roots;
}

function assertNoPythonHijackShadowFiles(dirPath: string, labelZh: string): void {
  for (const shadow of PYTHON_HIJACK_SHADOW_FILES) {
    const p = path.join(dirPath, shadow);
    if (existsSync(p)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}中存在可劫持 Python 启动链的危险文件「${shadow}」，已拒绝执行。`,
      );
    }
  }
}

async function verifyEntrypointAgainstTrustRecord(
  record: ManagedInstallTrustRecord,
  comfyCodeDirReal: string,
  mainPyRealPath: string,
  platform: NodeJS.Platform,
  allTrustRecords: readonly ManagedInstallTrustRecord[],
  options?: {
    readonly allowStagedExtract?: boolean;
    readonly trustedReleaseDigests?: ReadonlySet<string>;
  },
): Promise<boolean> {
  // Split Credential Law: `interpreter` and `extension` credentials NEVER grant entrypoint trust!
  if (record.schemaVersion !== 2) {
    // Legacy v1 record lacks a full executable source manifest; MUST be upgraded only after re-verifying release content!
    if (
      normalizePathCmp(record.comfyCodeDir, platform) === normalizePathCmp(comfyCodeDirReal, platform)
    ) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '检测到旧版 v1 入口凭据缺少完整可执行源码清单，必须重新核验发行内容并完成升级后才允许执行。',
      );
    }
    return false;
  }
  if (record.credentialKind !== 'entrypoint') {
    return false;
  }
  if (
    normalizePathCmp(record.comfyCodeDir, platform) !== normalizePathCmp(comfyCodeDirReal, platform) ||
    normalizePathCmp(record.mainPyRealPath, platform) !== normalizePathCmp(mainPyRealPath, platform)
  ) {
    return false;
  }
  if (record.installState !== 'completed' && options?.allowStagedExtract !== true) {
    return false;
  }
  if (record.sourceKind === 'bootstrap_managed') {
    if (
      !isValidSha256Hex(record.releaseArchiveSha256) ||
      (record.releaseVerificationKind !== 'pinned_official_release' &&
        record.releaseVerificationKind !== 'independent_release_manifest')
    ) {
      return false;
    }
    if (
      record.releaseVerificationKind === 'pinned_official_release' &&
      !sha256Equal(record.releaseArchiveSha256, OFFICIAL_COMFY_RELEASE_SHA256)
    ) {
      return false;
    }
  }
  // W3R-01: Require complete executable source manifest (old v2 records missing full manifest MUST re-verify release content!)
  if (
    record.executableManifestVersion !== EXECUTABLE_MANIFEST_VERSION ||
    !record.executableFileDigests ||
    !isValidSha256Hex(record.executableManifestSha256)
  ) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      '检测到旧版入口凭据缺少完整可执行源码清单，必须重新核验发行内容并升级凭据后才允许执行。',
    );
  }

  const actualMainSha = await computeFileSha256Hex(mainPyRealPath);
  if (!sha256Equal(actualMainSha, record.mainPySha256)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `ComfyUI 入口 main.py 摘要与宿主受管记录不一致（疑似安装后被篡改），已拒绝执行。`,
    );
  }
  if (record.coreFileDigests) {
    for (const [rel, expectedSha] of Object.entries(record.coreFileDigests)) {
      const target = path.join(comfyCodeDirReal, rel);
      const validCore = await validateLocalFilesystemPath(target, {
        labelZh: `ComfyUI 核心模块 ${rel}`,
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      if (!isPathInsideRoot(comfyCodeDirReal, validCore.realPath)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `ComfyUI 核心模块 ${rel} 越出安装目录边界，已拒绝执行。`,
        );
      }
      const actualSha = await computeFileSha256Hex(validCore.realPath);
      if (!sha256Equal(actualSha, expectedSha)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `ComfyUI 核心模块「${rel}」摘要与宿主受管记录不一致（疑似被篡改），已拒绝执行。`,
        );
      }
    }
  }

  // W3R-01 / W3R6-01: Verify COMPLETE official executable Python source manifest (detects additions,
  // deletions, and content edits), while routing independently authorized single-file extensions
  // (never shadowing release-pinned files) to `verifyAuthorizedCustomNodes`!
  const officialCustomNodeFiles = new Set<string>();
  for (const rel of Object.keys(record.executableFileDigests)) {
    if (rel.startsWith('custom_nodes/')) {
      const tail = rel.slice('custom_nodes/'.length);
      if (tail && !tail.includes('/')) {
        officialCustomNodeFiles.add(normalizeManifestRelKey(tail, platform));
      }
    }
  }
  const authorizedSingleFiles = allTrustRecords
    .filter(
      (r): r is VerifiedExtensionTrustRecord =>
        r.schemaVersion === 2 &&
        r.credentialKind === 'extension' &&
        r.extensionEntryKind === 'file' &&
        normalizePathCmp(r.comfyCodeDir, platform) === normalizePathCmp(comfyCodeDirReal, platform) &&
        !officialCustomNodeFiles.has(normalizeManifestRelKey(r.extensionDirName, platform)),
    )
    .map((r) => r.extensionDirName);

  const liveOfficialManifest = await collectComfyExecutableSourceManifest(comfyCodeDirReal, platform, {
    ...(authorizedSingleFiles.length > 0
      ? { excludeCustomNodeSingleFiles: authorizedSingleFiles }
      : {}),
  });
  assertExecutableManifestExactMatch(
    liveOfficialManifest,
    record.executableFileDigests,
    record.executableManifestSha256,
    platform,
    'ComfyUI 发行源码目录',
  );

  // W3R-01 / W3R6-01: Separately verify independently authorized directory & single-file extensions under `custom_nodes/`
  await verifyAuthorizedCustomNodes(comfyCodeDirReal, allTrustRecords, platform, {
    officialCustomNodeFiles,
  });

  return true;
}

async function verifyWindowsBasePythonTrustAnchor(
  basePyPath: string,
  trustContext: ExecutionTrustContext | undefined,
): Promise<{
  readonly trusted: boolean;
  readonly anchor?: 'dsh_host_runtime' | 'os_authenticode';
  readonly baseRealPath?: string;
  readonly pythonDllPath?: string;
  readonly reasonZh?: string;
}> {
  const baseCheck = verifyWindowsBasePythonHomeSync(basePyPath);
  if (!baseCheck.ok || !baseCheck.realPath || !baseCheck.pythonDllPath) {
    return { trusted: false, reasonZh: baseCheck.reasonZh ?? '基础 Python 未通过结构校验。' };
  }

  const baseDir = path.dirname(baseCheck.realPath);
  assertNoPythonHijackShadowFiles(baseDir, 'Python 运行时目录');

  // Anchor P2: Host-owned DSH bundled runtime directory (independent of inspected install tree)
  const dshHomes = collectTrustedDshPythonHomesSync(trustContext?.dshHome, 'win32');
  if (dshHomes.some((h) => normalizePathCmp(h, 'win32') === normalizePathCmp(baseDir, 'win32'))) {
    return {
      trusted: true,
      anchor: 'dsh_host_runtime',
      baseRealPath: baseCheck.realPath,
      pythonDllPath: baseCheck.pythonDllPath,
    };
  }

  // Anchor P3: OS Authenticode valid signature from trusted publisher on BOTH python.exe AND python3*.dll
  const verifySig = trustContext?.verifyAuthenticode ?? verifyWindowsAuthenticodeSignature;
  const publishers = trustContext?.trustedPublishers ?? DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS;
  const [pySig, dllSig] = await Promise.all([
    verifySig(baseCheck.realPath),
    verifySig(baseCheck.pythonDllPath),
  ]);
  if (
    pySig.status === 'Valid' &&
    isTrustedAuthenticodeSubject(pySig.subject, publishers) &&
    dllSig.status === 'Valid' &&
    isTrustedAuthenticodeSubject(dllSig.subject, publishers)
  ) {
    return {
      trusted: true,
      anchor: 'os_authenticode',
      baseRealPath: baseCheck.realPath,
      pythonDllPath: baseCheck.pythonDllPath,
    };
  }

  if (pySig.status === 'VerifierError' || dllSig.status === 'VerifierError') {
    const detail = pySig.verifierError ?? dllSig.verifierError ?? '系统验签子进程异常';
    return {
      trusted: false,
      reasonZh: `Windows Authenticode 验签器故障（${detail}），未能完成基础 Python 数字签名校验。`,
    };
  }

  return {
    trusted: false,
    reasonZh:
      `基础 Python（${baseCheck.realPath}）或其运行库（${baseCheck.pythonDllName}）缺少受信任数字签名` +
      `（python=${pySig.status}, dll=${dllSig.status}），且不在 DSH 宿主内置运行时目录内。`,
  };
}

async function verifyLegacyV1PythonPortion(
  record: LegacyManagedInstallTrustRecord,
  validatedPy: { readonly resolvedPath: string; readonly realPath: string },
  platform: NodeJS.Platform,
  expectedComfyCodeDir?: string,
): Promise<boolean> {
  if (
    expectedComfyCodeDir &&
    normalizePathCmp(record.comfyCodeDir, platform) !==
      normalizePathCmp(expectedComfyCodeDir, platform)
  ) {
    return false;
  }
  if (!record.pythonRealPath || !record.pythonSha256) return false;
  if (
    normalizePathCmp(record.pythonRealPath, platform) !==
    normalizePathCmp(validatedPy.realPath, platform)
  ) {
    return false;
  }
  return await verifyCommonInterpreterDigests(record, validatedPy, platform);
}

async function verifyCommonInterpreterDigests(
  record: {
    readonly pythonSha256?: string;
    readonly basePythonRealPath?: string;
    readonly basePythonSha256?: string;
    readonly pythonDllName?: string;
    readonly pythonDllSha256?: string;
  },
  validatedPy: { readonly resolvedPath: string; readonly realPath: string },
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (!record.pythonSha256) return false;
  const actualPySha = await computeFileSha256Hex(validatedPy.realPath);
  if (!sha256Equal(actualPySha, record.pythonSha256)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      'Python 解释器 SHA-256 摘要与宿主受管记录不一致（疑似部署后被替换），已拒绝执行。',
    );
  }
  if (record.basePythonRealPath && record.basePythonSha256) {
    const validBase = await validateLocalFilesystemPath(record.basePythonRealPath, {
      labelZh: '受管基础 Python 解释器',
      requireExists: true,
      expectKind: 'file',
      allowLeafSymlinkOnPosix: true,
      platform,
    });
    const actualBaseSha = await computeFileSha256Hex(validBase.realPath);
    if (!sha256Equal(actualBaseSha, record.basePythonSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        '虚拟环境关联的基础 Python 摘要与宿主受管记录不一致，已拒绝执行。',
      );
    }
    const venvRoot = path.dirname(path.dirname(validatedPy.resolvedPath));
    const homeRaw = parsePyvenvHomeSync(path.join(venvRoot, 'pyvenv.cfg'));
    if (!homeRaw) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        '受管虚拟环境缺少有效 pyvenv.cfg，已拒绝执行。',
      );
    }
    const validHome = validateLocalFilesystemPathSync(homeRaw, {
      labelZh: 'pyvenv.cfg home 目录',
      requireExists: true,
      expectKind: 'dir',
      platform,
    });
    if (
      normalizePathCmp(validHome.realPath, platform) !==
      normalizePathCmp(path.dirname(validBase.realPath), platform)
    ) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        '虚拟环境 pyvenv.cfg home 与宿主受管基础 Python 记录不一致，已拒绝执行。',
      );
    }
  }
  if (record.pythonDllName && record.pythonDllSha256 && platform === 'win32') {
    const dllDir = record.basePythonRealPath
      ? path.dirname(record.basePythonRealPath)
      : path.dirname(validatedPy.realPath);
    const validDll = await validateLocalFilesystemPath(path.join(dllDir, record.pythonDllName), {
      labelZh: `Python 运行库 ${record.pythonDllName}`,
      requireExists: true,
      expectKind: 'file',
      platform: 'win32',
    });
    const actualDllSha = await computeFileSha256Hex(validDll.realPath);
    if (!sha256Equal(actualDllSha, record.pythonDllSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `Python 运行库「${record.pythonDllName}」摘要与宿主受管记录不一致，已拒绝执行。`,
      );
    }
  }
  return true;
}

async function verifyPythonAgainstTrustRecord(
  record: ManagedInstallTrustRecord,
  validatedPy: { readonly resolvedPath: string; readonly realPath: string },
  platform: NodeJS.Platform,
  expectedComfyCodeDir?: string,
): Promise<boolean> {
  if (record.schemaVersion === 1) {
    return await verifyLegacyV1PythonPortion(record, validatedPy, platform, expectedComfyCodeDir);
  }
  // Split Credential Law: an `entrypoint` credential NEVER grants interpreter trust!
  if (record.credentialKind !== 'interpreter') return false;
  if (
    expectedComfyCodeDir &&
    record.comfyCodeDir &&
    normalizePathCmp(record.comfyCodeDir, platform) !==
      normalizePathCmp(expectedComfyCodeDir, platform)
  ) {
    return false;
  }
  if (
    expectedComfyCodeDir &&
    !record.comfyCodeDir &&
    !isPathInsideRoot(record.installRootReal, expectedComfyCodeDir, { allowEqual: true })
  ) {
    return false;
  }
  const realMatches =
    normalizePathCmp(record.pythonRealPath, platform) ===
    normalizePathCmp(validatedPy.realPath, platform);
  if (!realMatches) return false;
  return await verifyCommonInterpreterDigests(record, validatedPy, platform);
}

/**
 * Verifies a base Python executable before invoking `python -m venv` in BootstrapProvisioner.
 * Requires independent trust (Host-owned DSH runtime, OS Authenticode signature on exe + DLL,
 * Host trust record, or POSIX OS system root).
 */
export async function verifyTrustedBasePythonForBootstrap(params: {
  readonly pythonExecPath: string;
  readonly trustContext?: ExecutionTrustContext;
  readonly platform?: NodeJS.Platform;
}): Promise<{
  readonly pythonExecPath: string;
  readonly pythonRealPath: string;
  readonly trustAnchor: PythonTrustAnchorKind;
}> {
  const platform = params.platform ?? process.platform;
  const raw = params.pythonExecPath.trim();
  if (!raw || isWindowsStorePythonAlias(raw)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '基础 Python 解释器为空或指向 WindowsApps 假别名，拒绝用于创建虚拟环境。',
    );
  }
  const validated = await validateLocalFilesystemPath(raw, {
    labelZh: '基础 Python 解释器',
    requireExists: true,
    expectKind: 'file',
    allowLeafSymlinkOnPosix: true,
    platform,
  });
  const baseName = path.basename(validated.resolvedPath);
  const nameValid =
    platform === 'win32'
      ? WINDOWS_PYTHON_BASENAME_RE.test(baseName)
      : POSIX_PYTHON_BASENAME_RE.test(baseName);
  if (!nameValid) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `基础解释器文件名「${baseName}」不是合法 Python 可执行文件名。`,
    );
  }

  if (platform === 'win32') {
    const baseTrust = await verifyWindowsBasePythonTrustAnchor(
      validated.realPath,
      params.trustContext,
    );
    if (baseTrust.trusted && baseTrust.anchor) {
      return {
        pythonExecPath: validated.realPath,
        pythonRealPath: validated.realPath,
        trustAnchor: baseTrust.anchor,
      };
    }
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `拒绝调用未通过独立信任校验的基础 Python 解释器：${baseTrust.reasonZh ?? validated.realPath}`,
    );
  }

  const posixCheck = verifyPosixPythonBinarySync(validated.realPath);
  if (!posixCheck.ok) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `POSIX 基础 Python 校验未通过：${posixCheck.reasonZh ?? '无效二进制'}`,
    );
  }
  const pyDir = path.dirname(validated.realPath);
  const dshHomes = collectTrustedDshPythonHomesSync(params.trustContext?.dshHome, platform);
  if (dshHomes.some((h) => normalizePathCmp(h, platform) === normalizePathCmp(pyDir, platform))) {
    return {
      pythonExecPath: validated.resolvedPath,
      pythonRealPath: validated.realPath,
      trustAnchor: 'dsh_host_runtime',
    };
  }
  if (isPosixSystemPythonRoot(pyDir)) {
    return {
      pythonExecPath: validated.resolvedPath,
      pythonRealPath: validated.realPath,
      trustAnchor: 'posix_system_runtime',
    };
  }
  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_PYTHON',
    400,
    `POSIX 基础 Python「${validated.realPath}」不在系统目录或 DSH 宿主运行时目录内，已拒绝。`,
  );
}

/**
 * Verifies a bootstrap-managed `.venv` Python interpreter BEFORE reusing a checkpoint or running pip/smoke commands.
 * Never relies solely on MZ magic or files inside `targetRootDir`; requires independent trust via
 * Host-private trust record, DSH host runtime template SHA-256, OS Authenticode, or POSIX system base.
 */
export async function verifyTrustedBootstrapVenvInterpreter(params: {
  readonly venvPythonPath: string;
  readonly targetRootDir: string;
  readonly trustContext?: ExecutionTrustContext;
  readonly platform?: NodeJS.Platform;
}): Promise<{
  readonly pythonExecPath: string;
  readonly pythonRealPath: string;
  readonly trustAnchor: PythonTrustAnchorKind;
  readonly basePythonRealPath?: string;
}> {
  const platform = params.platform ?? process.platform;
  const raw = params.venvPythonPath.trim();
  if (!raw || isWindowsStorePythonAlias(raw)) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_PYTHON', 400, '部署虚拟环境解释器路径非法。');
  }
  const validatedRoot = await validateLocalFilesystemPath(params.targetRootDir, {
    labelZh: '部署根目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const validatedPy = await validateLocalFilesystemPath(raw, {
    labelZh: '部署虚拟环境 Python',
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
      `部署虚拟环境解释器文件名非法：${baseName}`,
    );
  }
  const expectedVenvDir =
    platform === 'win32'
      ? path.join(validatedRoot.realPath, '.venv', 'Scripts')
      : path.join(validatedRoot.realPath, '.venv', 'bin');
  const actualPyDir = resolveSafeLocalRealDirSync(path.dirname(validatedPy.resolvedPath), platform);
  const expectedVenvDirReal = resolveSafeLocalRealDirSync(expectedVenvDir, platform);
  if (
    !actualPyDir ||
    !expectedVenvDirReal ||
    normalizePathCmp(actualPyDir, platform) !== normalizePathCmp(expectedVenvDirReal, platform)
  ) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '部署虚拟环境解释器不在目标 .venv 目录内，已拒绝执行。',
    );
  }
  assertNoPythonHijackShadowFiles(actualPyDir, '虚拟环境目录');

  const records = await resolveAllTrustRecords(params.trustContext, platform);
  for (const rec of records) {
    if (await verifyPythonAgainstTrustRecord(rec, validatedPy, platform)) {
      const basePy =
        rec.schemaVersion === 2
          ? rec.credentialKind === 'interpreter'
            ? rec.basePythonRealPath
            : undefined
          : rec.basePythonRealPath;
      return {
        pythonExecPath: validatedPy.resolvedPath,
        pythonRealPath: validatedPy.realPath,
        trustAnchor: 'host_trust_record',
        ...(basePy ? { basePythonRealPath: basePy } : {}),
      };
    }
  }

  const venvRoot = path.join(validatedRoot.realPath, '.venv');
  const pyvenvCfgPath = path.join(venvRoot, 'pyvenv.cfg');
  const homeDirRaw = parsePyvenvHomeSync(pyvenvCfgPath);

  if (platform !== 'win32') {
    const posixCheck = verifyPosixPythonBinarySync(validatedPy.realPath);
    if (!posixCheck.ok) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `POSIX 虚拟环境 Python 校验失败：${posixCheck.reasonZh ?? '无效二进制'}`,
      );
    }
    const targetDir = path.dirname(validatedPy.realPath);
    const dshHomes = collectTrustedDshPythonHomesSync(params.trustContext?.dshHome, platform);
    if (dshHomes.some((h) => normalizePathCmp(h, platform) === normalizePathCmp(targetDir, platform))) {
      return {
        pythonExecPath: validatedPy.resolvedPath,
        pythonRealPath: validatedPy.realPath,
        trustAnchor: 'dsh_host_runtime_venv',
        basePythonRealPath: validatedPy.realPath,
      };
    }
    if (isPosixSystemPythonRoot(targetDir)) {
      return {
        pythonExecPath: validatedPy.resolvedPath,
        pythonRealPath: validatedPy.realPath,
        trustAnchor: 'posix_system_runtime',
        basePythonRealPath: validatedPy.realPath,
      };
    }
    if (homeDirRaw) {
      const homeValid = validateLocalFilesystemPathSync(homeDirRaw, {
        labelZh: 'pyvenv.cfg home 目录',
        requireExists: true,
        expectKind: 'dir',
        platform,
      });
      const homeTrusted =
        isPosixSystemPythonRoot(homeValid.realPath) ||
        dshHomes.some(
          (h) => normalizePathCmp(h, platform) === normalizePathCmp(homeValid.realPath, platform),
        );
      if (homeTrusted) {
        const pySha = await computeFileSha256Hex(validatedPy.realPath);
        for (const candName of ['python3', 'python']) {
          const baseCand = resolveSafeLocalRealFileSync(path.join(homeValid.realPath, candName), platform);
          if (baseCand && sha256Equal(pySha, await computeFileSha256Hex(baseCand))) {
            return {
              pythonExecPath: validatedPy.resolvedPath,
              pythonRealPath: validatedPy.realPath,
              trustAnchor: isPosixSystemPythonRoot(homeValid.realPath)
                ? 'posix_system_runtime'
                : 'dsh_host_runtime_venv',
              basePythonRealPath: baseCand,
            };
          }
        }
      }
    }
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      'POSIX 虚拟环境解释器缺少独立信任依据（非宿主受管记录、非 DSH 宿主运行时且非系统 Python 链接/副本）。',
    );
  }

  // Windows: structural PE check + independent trust anchor on BOTH launcher AND base Python home!
  const st = await stat(validatedPy.realPath);
  if (st.size < 256 || st.size > 64 * 1024 * 1024) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_PYTHON', 400, `虚拟环境解释器体积异常（${st.size} bytes）。`);
  }
  const buf = await readBoundedFilePrefix(validatedPy.realPath);
  if (isSimulatorStubBuffer(buf, st.size)) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_PYTHON', 400, '检测到沙盒占位 python 桩文件，拒绝执行。');
  }
  const pe = inspectPeBinaryBuffer(buf);
  if (!pe.isValidPe || !pe.isExecutable || pe.isDll) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_PYTHON', 400, '虚拟环境解释器不是合法 PE 可执行镜像。');
  }

  if (!homeDirRaw || (!pe.hasCpythonVenvLauncherMarkers && pe.importedPythonDlls.length === 0)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '虚拟环境缺少合法 pyvenv.cfg 或 CPython 启动器结构，拒绝作为受管虚拟环境复用或执行。',
    );
  }

  const homeValidated = validateLocalFilesystemPathSync(homeDirRaw, {
    labelZh: 'pyvenv.cfg home 目录',
    requireExists: true,
    expectKind: 'dir',
    platform: 'win32',
  });
  let verifiedBase: {
    readonly anchor: 'dsh_host_runtime' | 'os_authenticode';
    readonly baseRealPath: string;
  } | null = null;
  let lastBaseReason = '';
  for (const baseNameCand of ['python.exe', 'python3.exe']) {
    const baseCand = path.join(homeValidated.realPath, baseNameCand);
    if (!existsSync(baseCand)) continue;
    const baseTrust = await verifyWindowsBasePythonTrustAnchor(baseCand, params.trustContext);
    if (baseTrust.trusted && baseTrust.anchor && baseTrust.baseRealPath) {
      verifiedBase = { anchor: baseTrust.anchor, baseRealPath: baseTrust.baseRealPath };
      break;
    }
    if (baseTrust.reasonZh) lastBaseReason = baseTrust.reasonZh;
  }
  if (!verifiedBase) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `虚拟环境 pyvenv.cfg 指向的基础 Python 未通过独立信任校验：${lastBaseReason || homeValidated.realPath}`,
    );
  }

  // Launcher binary ITSELF must be independently trusted:
  // Either valid OS Authenticode signature from a trusted publisher OR exact byte-for-byte SHA-256 match
  // against the trusted base Python home's `Lib/venv/scripts/nt/python.exe` or `python.exe`!
  const verifySig = params.trustContext?.verifyAuthenticode ?? verifyWindowsAuthenticodeSignature;
  const publishers = params.trustContext?.trustedPublishers ?? DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS;
  const launcherSig = await verifySig(validatedPy.realPath);
  if (launcherSig.status === 'Valid' && isTrustedAuthenticodeSubject(launcherSig.subject, publishers)) {
    return {
      pythonExecPath: validatedPy.realPath,
      pythonRealPath: validatedPy.realPath,
      trustAnchor:
        verifiedBase.anchor === 'dsh_host_runtime'
          ? 'dsh_host_runtime_venv'
          : 'os_authenticode_venv',
      basePythonRealPath: verifiedBase.baseRealPath,
    };
  }

  const launcherSha = await computeFileSha256Hex(validatedPy.realPath);
  const templateCandidates = [
    path.join(homeValidated.realPath, 'Lib', 'venv', 'scripts', 'nt', 'python.exe'),
    verifiedBase.baseRealPath,
  ];
  for (const tpl of templateCandidates) {
    const realTpl = resolveSafeLocalRealFileSync(tpl, 'win32');
    if (!realTpl) continue;
    const tplSha = await computeFileSha256Hex(realTpl);
    if (sha256Equal(launcherSha, tplSha)) {
      return {
        pythonExecPath: validatedPy.realPath,
        pythonRealPath: validatedPy.realPath,
        trustAnchor:
          verifiedBase.anchor === 'dsh_host_runtime'
            ? 'dsh_host_runtime_venv'
            : 'os_authenticode_venv',
        basePythonRealPath: verifiedBase.baseRealPath,
      };
    }
  }

  if (launcherSig.status === 'VerifierError') {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `Windows Authenticode 验签器故障（${launcherSig.verifierError ?? '子进程异常'}），无法验证虚拟环境启动器「${validatedPy.realPath}」且与基础模板摘要不匹配。`,
    );
  }

  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_PYTHON',
    400,
    `虚拟环境启动器「${validatedPy.realPath}」既缺少受信任数字签名（${launcherSig.status}），也与受信任基础 Python 启动模板摘要不匹配，严禁执行。`,
  );
}

/* -------------------------------------------------------------------------- */
/* W3-01 / W3R-01: Trusted ComfyUI Layout & Interpreter Provenance            */
/* -------------------------------------------------------------------------- */

export interface VerifiedComfyLayout {
  readonly installRootReal: string;
  readonly comfyCodeDir: string;
  readonly packageRoot: string;
  readonly mainPyPath: string;
  readonly entrypointTrustAnchor: EntrypointTrustAnchorKind;
}

export async function verifyTrustedComfyLayout(
  comfyInstallDir: string,
  platform: NodeJS.Platform = process.platform,
  trustContext?: ExecutionTrustContext,
  options?: { readonly allowStagedExtract?: boolean },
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

    // W3R-01: Require BOTH genuine ComfyUI entrypoint markers AND complete non-symlink core module tree!
    const matchedMarkers = COMFY_MAIN_MARKERS.filter((marker) => text.includes(marker));
    if (matchedMarkers.length < 2) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_LAYOUT',
        400,
        `目录「${validatedCodeDir.realPath}」中的 main.py 缺少完整 ComfyUI 入口结构特征，拒绝作为可信 ComfyUI 安装布局。`,
      );
    }
    for (const coreFile of COMFY_REQUIRED_CORE_FILES) {
      const cfPath = path.join(validatedCodeDir.realPath, coreFile);
      let ok = false;
      try {
        const lst = lstatSync(cfPath);
        ok = !lst.isSymbolicLink() && lst.isFile() && lst.size > 0 && lst.size <= MAX_MAIN_PY_BYTES;
        if (ok) {
          const coreHead = await readBoundedFilePrefix(cfPath, 4096);
          if (coreHead.includes(0)) ok = false;
        }
      } catch {
        ok = false;
      }
      if (!ok) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_LAYOUT',
          400,
          `目录「${validatedCodeDir.realPath}」缺少受信任的 ComfyUI 核心模块「${coreFile}」（或为符号链接/空文件/二进制污染），已拒绝。`,
        );
      }
    }
    for (const coreDir of COMFY_REQUIRED_CORE_DIRS) {
      const cdPath = path.join(validatedCodeDir.realPath, coreDir);
      let ok = false;
      try {
        const lst = lstatSync(cdPath);
        ok = !lst.isSymbolicLink() && lst.isDirectory();
      } catch {
        ok = false;
      }
      if (!ok) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_LAYOUT',
          400,
          `目录「${validatedCodeDir.realPath}」缺少受信任的 ComfyUI 核心目录「${coreDir}/」（或为符号链接），已拒绝。`,
        );
      }
    }
    assertNoPythonHijackShadowFiles(validatedCodeDir.realPath, 'ComfyUI 代码目录');

    // W3R-01: Independent Entrypoint Trust Anchor OUTSIDE the inspected directory tree!
    // Selecting an arbitrary directory via HTTP API cannot confer execution publisher identity on main.py.
    let entrypointTrustAnchor: EntrypointTrustAnchorKind | null = null;
    const trustedReleaseDigests = collectAllowedReleaseDigests(trustContext);

    // Anchor E1: Host-private entrypoint credential with live SHA-256 verification of COMPLETE executable source manifest & authorized extensions
    // W3R5-03: If a legacy v1 or manifest-less v2 record blocks verification AND Host `trustContext` supplies
    // independently verified release material, run `migrateLegacyTrustRecords` once and retry verification!
    const hasConfiguredReleaseMaterial = Boolean(
      trustContext?.hostStateDir &&
        ((trustContext.verifiedReleaseArchives?.length ?? 0) > 0 ||
          (trustContext.verifiedReleaseArchivePaths?.length ?? 0) > 0 ||
          (trustContext.verifiedReleaseManifests &&
            Object.keys(trustContext.verifiedReleaseManifests).length > 0) ||
          typeof trustContext.resolveVerifiedReleaseArchive === 'function'),
    );
    let trustRecords = await resolveAllTrustRecords(trustContext, platform);
    const enrollLocalEntrypoint = async (
      sourceKind: 'host_static_config' | 'os_registered_distro',
      existingTrustRecords: readonly ManagedInstallTrustRecord[],
      previous?: VerifiedEntrypointTrustRecord,
    ) => {
      const installRootDir = previous?.installRootReal ?? validatedInstall.realPath;
      const comfyCodeDir = validatedCodeDir.realPath;
      const { records, approvedBundled } = await inspectExtensionEnrollment({
        sourceKind, installRootDir, comfyCodeDir, existingTrustRecords, platform,
        ...(trustContext ? { trustContext } : {}),
        ...(trustContext?.authorizedExtensions ? { authorizedExtensions: trustContext.authorizedExtensions } : {}),
      });
      const independent = records.filter(r => r.extensionEntryKind === 'file').map(r => r.extensionDirName);
      const candidate = await buildVerifiedEntrypointTrustRecord({
        sourceKind, installRootDir, comfyCodeDir, platform,
        releaseVerificationKind: sourceKind === 'host_static_config' ? 'host_static_enrolled' : 'os_distro_enrolled',
        excludeCustomNodeSingleFiles: independent,
      });
      const files = candidate.executableFileDigests!;
      const bundled = Object.fromEntries(Object.entries(files).filter(([name]) => /^custom_nodes\/[^/]+$/i.test(name)));
      assertExecutableManifestExactMatch(
        { executableFileDigests: bundled, executableManifestSha256: computeExecutableManifestSha256(bundled) },
        approvedBundled, computeExecutableManifestSha256(approvedBundled), platform, '单文件发行材料',
      );
      const officialCustomNodeFiles = new Set(Object.keys(approvedBundled).map(
        rel => normalizeManifestRelKey(rel.slice('custom_nodes/'.length), platform),
      ));
      await verifyAuthorizedCustomNodes(comfyCodeDir, records, platform, { officialCustomNodeFiles });
      if (previous) {
        const old = { ...previous.executableFileDigests };
        const independentKeys = new Set(independent.map(name => normalizeManifestRelKey('custom_nodes/' + name, platform)));
        for (const rel of Object.keys(old)) {
          if (independentKeys.has(normalizeManifestRelKey(rel, platform))) delete old[rel];
        }
        assertExecutableManifestExactMatch({
          executableFileDigests: files, executableManifestSha256: candidate.executableManifestSha256!,
        }, old, computeExecutableManifestSha256(old), platform, '原入口凭据');
      }
      if (trustContext?.hostStateDir) {
        await upsertTrustRecords(trustContext.hostStateDir, [
          ...records, { ...candidate, singleFileAuthorizationVersion: 1 },
        ], platform);
      }
    };
    const tryMatchPersistedEntrypoint = async (
      recordsToCheck: readonly ManagedInstallTrustRecord[],
    ): Promise<boolean> => {
      for (const rec of recordsToCheck) {
        if (
          await verifyEntrypointAgainstTrustRecord(
            rec,
            validatedCodeDir.realPath,
            validatedMainPy.realPath,
            platform,
            recordsToCheck,
            {
              ...(options?.allowStagedExtract ? { allowStagedExtract: true } : {}),
              trustedReleaseDigests,
            },
          )
        ) {
          if (rec.schemaVersion === 2 && rec.credentialKind === 'entrypoint' &&
              (rec.sourceKind === 'host_static_config' || rec.sourceKind === 'os_registered_distro') &&
              rec.singleFileAuthorizationVersion !== 1) {
            await enrollLocalEntrypoint(rec.sourceKind, recordsToCheck, rec);
          }
          return true;
        }
      }
      return false;
    };

    try {
      if (await tryMatchPersistedEntrypoint(trustRecords)) {
        entrypointTrustAnchor = 'host_trust_record';
      }
    } catch (entryErr) {
      const isLegacyUpgradeError =
        entryErr instanceof EnvSecurityError &&
        entryErr.code === 'E_ENV_UNTRUSTED_ENTRYPOINT' &&
        /旧版.*缺少完整可执行源码清单/.test(entryErr.message);
      if (isLegacyUpgradeError && hasConfiguredReleaseMaterial && trustContext?.hostStateDir) {
        const migReport = await migrateLegacyTrustRecords(trustContext.hostStateDir, {
          platform,
          trustContext,
        });
        if (migReport.migratedEntrypoints > 0) {
          trustRecords = await resolveAllTrustRecords(trustContext, platform);
          if (await tryMatchPersistedEntrypoint(trustRecords)) {
            entrypointTrustAnchor = 'host_trust_record';
          }
        }
      }
      if (!entrypointTrustAnchor) {
        throw entryErr;
      }
    }

    // Anchor E2: Host-configured static install directory (cordis.patch.yml / Host startup config)
    // Independently verifies pre-existing custom_nodes BEFORE enrolling entrypoint & extension credentials!
    if (!entrypointTrustAnchor && trustContext?.hostConfiguredInstallDir?.trim()) {
      const staticRoot = resolveSafeLocalRealDirSync(
        trustContext.hostConfiguredInstallDir.trim(),
        platform,
      );
      if (staticRoot) {
        const staticCandidates = [
          staticRoot,
          resolveSafeLocalRealDirSync(path.join(staticRoot, 'ComfyUI'), platform),
          resolveSafeLocalRealDirSync(
            path.join(staticRoot, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI'),
            platform,
          ),
        ].filter((p): p is string => Boolean(p));
        if (
          staticCandidates.some(
            (c) =>
              normalizePathCmp(c, platform) === normalizePathCmp(validatedCodeDir.realPath, platform),
          )
        ) {
          // Verify all enabled third-party custom_nodes (directories & single-file nodes) have independent authorization BEFORE enrolling!
          await enrollLocalEntrypoint('host_static_config', trustRecords);
          entrypointTrustAnchor = 'host_static_config';
        }
      }
    }

    // Anchor E3: OS-registered supported distro (ComfyUI Desktop / Stability Matrix)
    // Independently verifies pre-existing custom_nodes (directories & single-file nodes) BEFORE enrolling entrypoint & extension credentials!
    if (!entrypointTrustAnchor) {
      const osCodeDirs = await collectOsRegisteredDistroCodeDirs(trustContext, platform);
      if (
        osCodeDirs.some(
          (c) =>
            normalizePathCmp(c, platform) === normalizePathCmp(validatedCodeDir.realPath, platform),
        )
      ) {
        // Verify all enabled third-party custom_nodes (directories & single-file nodes) have independent authorization BEFORE enrolling!
        await enrollLocalEntrypoint('os_registered_distro', trustRecords);
        entrypointTrustAnchor = 'os_registered_distro';
      }
    }

    if (!entrypointTrustAnchor) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `ComfyUI 安装目录「${validatedCodeDir.realPath}」缺少独立于待验证目录树的执行信任依据` +
          `（既无宿主受管安装记录摘要，也非宿主静态配置目录或系统登记的 ComfyUI Desktop/Stability Matrix），` +
          `手工选择目录不能授予本地脚本执行权限；如需连接外部整合包请使用外部附着模式，或通过一键受管部署/宿主配置建立信任记录。`,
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
      entrypointTrustAnchor,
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
  readonly platform?: NodeJS.Platform;
}): readonly string[] {
  const platform = params.platform ?? process.platform;
  const dirs = new Set<string>();
  const add = (dirPath: string) => {
    const resolved = resolveSafeLocalRealDirSync(dirPath, platform);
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
    const dshReal = resolveSafeLocalRealDirSync(params.dshHome, platform);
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
  readonly trustContext?: ExecutionTrustContext;
}): Promise<{
  readonly pythonExecPath: string;
  readonly pythonRealPath: string;
  readonly layout: VerifiedComfyLayout;
  readonly interpreterKind: 'base_cpython' | 'venv_cpython' | 'posix_cpython';
  readonly trustAnchor: PythonTrustAnchorKind;
}> {
  const platform = params.platform ?? process.platform;
  const mergedTrustContext: ExecutionTrustContext | undefined =
    params.trustContext || params.dshHome
      ? {
          ...params.trustContext,
          ...(params.dshHome && !params.trustContext?.dshHome ? { dshHome: params.dshHome } : {}),
        }
      : undefined;

  const layout = await verifyTrustedComfyLayout(
    params.comfyInstallDir,
    platform,
    mergedTrustContext,
  );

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
  const pyDirReal = resolveSafeLocalRealDirSync(pyDir, platform);
  const effectiveDshHome = mergedTrustContext?.dshHome ?? params.dshHome;
  const trustedDirs = collectTrustedPythonDirectories({
    comfyCodeDir: layout.comfyCodeDir,
    packageRoot: layout.packageRoot,
    ...(effectiveDshHome ? { dshHome: effectiveDshHome } : {}),
    platform,
  });
  const inTrustedLayout =
    pyDirReal !== null &&
    trustedDirs.some(
      (dir) => normalizePathCmp(dir, platform) === normalizePathCmp(pyDirReal, platform),
    );
  if (!inTrustedLayout) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `Python 解释器「${validatedPy.resolvedPath}」不在当前 ComfyUI 可信安装布局或 DSH 受管虚拟环境目录内，已拒绝。`,
    );
  }
  assertNoPythonHijackShadowFiles(pyDirReal, 'Python 解释器目录');

  // Trust Anchor P1: Host-private interpreter credential (with live SHA-256 verification)
  const trustRecords = await resolveAllTrustRecords(mergedTrustContext, platform);
  for (const rec of trustRecords) {
    if (await verifyPythonAgainstTrustRecord(rec, validatedPy, platform, layout.comfyCodeDir)) {
      const hasBasePy =
        rec.schemaVersion === 2
          ? rec.credentialKind === 'interpreter' && Boolean(rec.basePythonRealPath)
          : Boolean(rec.basePythonRealPath);
      const kind: 'base_cpython' | 'venv_cpython' | 'posix_cpython' =
        platform !== 'win32'
          ? 'posix_cpython'
          : hasBasePy
            ? 'venv_cpython'
            : 'base_cpython';
      return {
        pythonExecPath: platform !== 'win32' ? validatedPy.resolvedPath : validatedPy.realPath,
        pythonRealPath: validatedPy.realPath,
        layout,
        interpreterKind: kind,
        trustAnchor: 'host_trust_record',
      };
    }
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
    const targetDir = path.dirname(validatedPy.realPath);
    const dshHomes = collectTrustedDshPythonHomesSync(effectiveDshHome, platform);
    if (dshHomes.some((h) => normalizePathCmp(h, platform) === normalizePathCmp(targetDir, platform))) {
      return {
        pythonExecPath: validatedPy.resolvedPath,
        pythonRealPath: validatedPy.realPath,
        layout,
        interpreterKind: 'posix_cpython',
        trustAnchor: 'dsh_host_runtime',
      };
    }
    if (isPosixSystemPythonRoot(targetDir)) {
      return {
        pythonExecPath: validatedPy.resolvedPath,
        pythonRealPath: validatedPy.realPath,
        layout,
        interpreterKind: 'posix_cpython',
        trustAnchor: 'posix_system_runtime',
      };
    }
    // Check copied POSIX venv binary whose pyvenv.cfg home is an OS system or DSH runtime root
    const venvRoot = path.dirname(pyDirReal);
    const homeRaw = parsePyvenvHomeSync(path.join(venvRoot, 'pyvenv.cfg'));
    if (homeRaw) {
      const homeValid = validateLocalFilesystemPathSync(homeRaw, {
        labelZh: 'pyvenv.cfg home 目录',
        requireExists: true,
        expectKind: 'dir',
        platform,
      });
      const homeIsSystem = isPosixSystemPythonRoot(homeValid.realPath);
      const homeIsDsh = dshHomes.some(
        (h) => normalizePathCmp(h, platform) === normalizePathCmp(homeValid.realPath, platform),
      );
      if (homeIsSystem || homeIsDsh) {
        const pySha = await computeFileSha256Hex(validatedPy.realPath);
        for (const candName of ['python3', 'python']) {
          const baseCand = resolveSafeLocalRealFileSync(
            path.join(homeValid.realPath, candName),
            platform,
          );
          if (baseCand && sha256Equal(pySha, await computeFileSha256Hex(baseCand))) {
            return {
              pythonExecPath: validatedPy.resolvedPath,
              pythonRealPath: validatedPy.realPath,
              layout,
              interpreterKind: 'posix_cpython',
              trustAnchor: homeIsDsh ? 'dsh_host_runtime_venv' : 'posix_system_runtime',
            };
          }
        }
      }
    }
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `POSIX Python 解释器「${validatedPy.resolvedPath}」缺少独立信任依据（非宿主受管记录、非 DSH 宿主运行时且非系统 Python 链接/副本），已拒绝。`,
    );
  }

  // Windows: deep PE + INDEPENDENT publisher/runtime identity verification
  // (NEVER trusts self-attested PE structure, sibling DLL name, or pyvenv.cfg alone!)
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

  // Form A: Standalone / Embedded CPython importing python3*.dll with INDEPENDENT trust anchor
  // (DSH Host Runtime OR valid OS Authenticode signature on BOTH python.exe AND python3*.dll)
  let baseFailureReason = '';
  if (pe.importedPythonDlls.length > 0) {
    const baseTrust = await verifyWindowsBasePythonTrustAnchor(
      validatedPy.realPath,
      mergedTrustContext,
    );
    if (baseTrust.trusted && baseTrust.anchor) {
      return {
        pythonExecPath: validatedPy.realPath,
        pythonRealPath: validatedPy.realPath,
        layout,
        interpreterKind: 'base_cpython',
        trustAnchor: baseTrust.anchor,
      };
    }
    baseFailureReason = baseTrust.reasonZh ?? '';
    // Fall through to Form B in case venv copied python.exe next to ../pyvenv.cfg
  }

  // Form B: CPython venv launcher (`Scripts/python.exe` + `../pyvenv.cfg` -> independently trusted base home)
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

    let verifiedBase: {
      readonly anchor: 'dsh_host_runtime' | 'os_authenticode';
      readonly baseRealPath: string;
    } | null = null;
    let venvBaseReason = '';
    for (const baseCand of [path.join(homeDirReal, 'python.exe'), path.join(homeDirReal, 'python3.exe')]) {
      if (!existsSync(baseCand)) continue;
      const baseTrust = await verifyWindowsBasePythonTrustAnchor(baseCand, mergedTrustContext);
      if (baseTrust.trusted && baseTrust.anchor && baseTrust.baseRealPath) {
        verifiedBase = { anchor: baseTrust.anchor, baseRealPath: baseTrust.baseRealPath };
        break;
      }
      if (baseTrust.reasonZh) venvBaseReason = baseTrust.reasonZh;
    }
    if (!verifiedBase) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `虚拟环境 pyvenv.cfg 指向的基础 Python 未通过独立信任核验：${venvBaseReason || homeDirReal}`,
      );
    }

    // Launcher binary ITSELF must pass OS Authenticode OR exact SHA-256 match against trusted base home template
    const verifySig = mergedTrustContext?.verifyAuthenticode ?? verifyWindowsAuthenticodeSignature;
    const publishers = mergedTrustContext?.trustedPublishers ?? DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS;
    const launcherSig = await verifySig(validatedPy.realPath);
    if (launcherSig.status === 'Valid' && isTrustedAuthenticodeSubject(launcherSig.subject, publishers)) {
      return {
        pythonExecPath: validatedPy.realPath,
        pythonRealPath: validatedPy.realPath,
        layout,
        interpreterKind: 'venv_cpython',
        trustAnchor:
          verifiedBase.anchor === 'dsh_host_runtime'
            ? 'dsh_host_runtime_venv'
            : 'os_authenticode_venv',
      };
    }

    const launcherSha = await computeFileSha256Hex(validatedPy.realPath);
    for (const tpl of [
      path.join(homeDirReal, 'Lib', 'venv', 'scripts', 'nt', 'python.exe'),
      verifiedBase.baseRealPath,
    ]) {
      const realTpl = resolveSafeLocalRealFileSync(tpl, 'win32');
      if (!realTpl) continue;
      if (sha256Equal(launcherSha, await computeFileSha256Hex(realTpl))) {
        return {
          pythonExecPath: validatedPy.realPath,
          pythonRealPath: validatedPy.realPath,
          layout,
          interpreterKind: 'venv_cpython',
          trustAnchor:
            verifiedBase.anchor === 'dsh_host_runtime'
              ? 'dsh_host_runtime_venv'
              : 'os_authenticode_venv',
        };
      }
    }

    if (launcherSig.status === 'VerifierError') {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `Windows Authenticode 验签器故障（${launcherSig.verifierError ?? '子进程异常'}），无法验证虚拟环境启动器「${validatedPy.realPath}」且与基础模板摘要不匹配。`,
      );
    }

    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `虚拟环境启动器「${validatedPy.realPath}」缺少受信任数字签名（${launcherSig.status}）且与基础 Python 启动模板摘要不匹配，严禁执行。`,
    );
  }

  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_PYTHON',
    400,
    baseFailureReason ||
      '目标文件未通过独立的 CPython 信任核验（既无受管信任记录、非 DSH 宿主运行时，也无受信任数字签名），严禁作为受管解释器执行。',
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
