import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import dns from 'node:dns/promises';
import { constants as fsConstants, createWriteStream, realpathSync, type Stats, type BigIntStats, type WriteStream } from 'node:fs';
import { access, lstat, mkdir, open, realpath, rename, rm, stat, unlink, type FileHandle } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import tls from 'node:tls';
import { inflateSync } from 'node:zlib';
import {
  COMFY_SCRATCH_CLIENT_CSRF_HEADER,
  COMFY_SCRATCH_CLIENT_CSRF_VALUE,
} from '../shared/types.js';

export const DEFAULT_MAX_MODEL_DOWNLOAD_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
export const MAX_WORKFLOW_IMPORT_BYTES = 25 * 1024 * 1024; // 25 MiB shared HTTP & Tool ceiling (R2-17)
export const ALLOWED_WORKFLOW_FILE_EXTENSIONS = ['.png', '.json'] as const;
export const DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_REDIRECTS = 5;
export const MAX_RASTER_DIMENSION = 16_384;
export const MAX_RASTER_PIXELS = 67_108_864; // 64 MP decode resource ceiling (R1-04)
export const MAX_PNG_INFLATED_BYTES = 128 * 1024 * 1024;

export function canonicalTmpdir(): string {
  const raw = os.tmpdir();
  try {
    return realpathSync.native(raw);
  } catch {
    return raw;
  }
}

export const SAFE_IMAGE_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
};

export type DnsLookupFn = (hostname: string) => Promise<readonly string[]>;

export interface OutboundPolicy {
  /** Exact URL origins explicitly exempted from private/loopback restrictions (e.g. injected simulator/test servers). */
  readonly allowedOrigins?: ReadonlySet<string>;
  /** User mirrors are candidates, never private-address exemptions. */
  readonly publicOnlyOrigin?: string;
  /** Custom DNS resolver hook for deterministic unit testing; defaults to `dns.lookup(..., { all: true })`. */
  readonly dnsLookup?: DnsLookupFn;
  /** Optional custom CA bundle (PEM) for testing real TLS verification (`rejectUnauthorized: true`) against local test servers. */
  readonly tlsCaCert?: string | Buffer;
}

export class OutboundAddressBlockedError extends Error {
  readonly code = 'E_OUTBOUND_ADDRESS_BLOCKED' as const;
  readonly status = 403;
  readonly targetUrl: string;

  constructor(targetUrl: string, message: string) {
    super(message);
    this.name = 'OutboundAddressBlockedError';
    this.targetUrl = targetUrl;
  }
}

export class PathBoundaryViolationError extends Error {
  readonly code = 'E_PATH_BOUNDARY_VIOLATION' as const;
  readonly status = 403;

  constructor(message: string) {
    super(message);
    this.name = 'PathBoundaryViolationError';
  }
}

export class DownloadSizeLimitError extends Error {
  readonly code = 'E_DOWNLOAD_SIZE_LIMIT' as const;
  readonly status = 413;
  readonly maxBytes: number;
  readonly receivedBytes: number;

  constructor(maxBytes: number, receivedBytes: number, message?: string) {
    super(
      message ??
        `下载体积超过安全上限（已接收 ${receivedBytes} bytes，上限 ${maxBytes} bytes），已中止并清理临时文件。`,
    );
    this.name = 'DownloadSizeLimitError';
    this.maxBytes = maxBytes;
    this.receivedBytes = receivedBytes;
  }
}

export class DownloadTimeoutError extends Error {
  readonly code = 'E_DOWNLOAD_TIMEOUT' as const;
  readonly status = 504;

  constructor(message: string) {
    super(message);
    this.name = 'DownloadTimeoutError';
  }
}

function extractSingleHeaderToken(
  header: string | readonly string[] | undefined,
): string | null {
  if (header === undefined) return null;
  const rawList = Array.isArray(header) ? header : [header];
  if (rawList.length !== 1) return null;
  const single = rawList[0];
  if (typeof single !== 'string') return null;
  const parts = single.split(',').map((part) => part.trim());
  if (parts.length !== 1 || parts[0] === '') return null;
  return parts[0]!;
}

/**
 * Enforces strict single-value `Sec-Fetch-Site` validation when the header is present:
 * - Header MUST NOT be multi-valued (neither repeated array headers nor comma-separated values)
 * - Single trimmed lowercase value MUST be `'same-origin'` or `'none'`
 */
export function isAllowedWriteSecFetchSite(
  header: string | readonly string[] | undefined,
): boolean {
  const token = extractSingleHeaderToken(header);
  if (token === null) return false;
  const val = token.toLowerCase();
  return val === 'same-origin' || val === 'none';
}

/**
 * Verifies that a single-valued `Origin` header matches the request's `Host` authority
 * (and, when `expectedProtocol` is provided, strictly matches the server's actual transport
 * scheme `http:` or `https:` per PROJECT_RULES.md §6.3).
 */
export function isSameAuthorityWriteOrigin(
  originHeader: string | readonly string[] | undefined,
  hostHeader: string | readonly string[] | undefined,
  expectedProtocol?: 'http:' | 'https:',
): boolean {
  const origin = extractSingleHeaderToken(originHeader);
  const host = extractSingleHeaderToken(hostHeader);
  if (origin === null || host === null) return false;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const originScheme =
    originUrl.protocol === 'https:'
      ? 'https:'
      : originUrl.protocol === 'http:'
        ? 'http:'
        : null;
  if (originScheme === null) return false;
  const authoritativeScheme = expectedProtocol ?? originScheme;
  if (originScheme !== authoritativeScheme) return false;
  let hostUrl: URL;
  try {
    hostUrl = new URL(`${authoritativeScheme}//${host}`);
  } catch {
    return false;
  }
  return hostUrl.hostname !== '' && originUrl.origin === hostUrl.origin;
}

/**
 * Enforces CSRF write fence across modern browsers (`Sec-Fetch-Site`), official/older DSH Desktop
 * Electron shells (`forwardWebRequest` stripping `Sec-Fetch-Site` & `Origin`), and plain-HTTP LAN
 * `dsh web` sessions (`window.isSecureContext === false` omitting `Sec-Fetch-Site`):
 * 1. If `Origin` is present, it MUST be single-valued and strictly same-origin with the trusted
 *    listener protocol (`http:` / `https:`) + `Host` authority.
 * 2. If `Sec-Fetch-Site` is present, it MUST pass `isAllowedWriteSecFetchSite` (`'same-origin'` or `'none'`).
 * 3. If `Sec-Fetch-Site` is absent (`undefined`), the request MUST carry single-valued
 *    `X-Comfy-Scratch-Client: 1` (non-CORS-safelisted custom header).
 */
export function isAllowedWriteRequestHeaders(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  options?: { readonly protocol?: 'http:' | 'https:' },
): boolean {
  if (headers['origin'] !== undefined) {
    const expectedProtocol = options?.protocol ?? 'http:';
    if (!isSameAuthorityWriteOrigin(headers['origin'], headers['host'], expectedProtocol)) {
      return false;
    }
  }
  const secFetchSite = headers['sec-fetch-site'];
  if (secFetchSite !== undefined) {
    return isAllowedWriteSecFetchSite(secFetchSite);
  }
  const csrfToken = extractSingleHeaderToken(headers[COMFY_SCRATCH_CLIENT_CSRF_HEADER]);
  return csrfToken === COMFY_SCRATCH_CLIENT_CSRF_VALUE;
}

/* -------------------------------------------------------------------------- */
/* R1-03: Outbound IP / DNS SSRF Isolation                                    */
/* -------------------------------------------------------------------------- */

export function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value >>> 0;
}

function isRestrictedIpv4Uint32(addr: number): boolean {
  const a = (addr >>> 24) & 0xff;
  const b = (addr >>> 16) & 0xff;
  const c = (addr >>> 8) & 0xff;

  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
  return false;
}

export function parseIpv6ToBytes(rawIp: string): Uint8Array | null {
  let normalized = rawIp.trim().toLowerCase();
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }
  const zoneIdx = normalized.indexOf('%');
  if (zoneIdx >= 0) {
    normalized = normalized.slice(0, zoneIdx);
  }
  if (!normalized.includes(':')) return null;

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1 or ::127.0.0.1)
  const lastColon = normalized.lastIndexOf(':');
  const tailPart = normalized.slice(lastColon + 1);
  if (tailPart.includes('.')) {
    const v4 = parseIpv4ToUint32(tailPart);
    if (v4 === null) return null;
    const hexHi = ((v4 >>> 16) & 0xffff).toString(16);
    const hexLo = (v4 & 0xffff).toString(16);
    const prefix = normalized.slice(0, lastColon);
    normalized = `${prefix}:${hexHi}:${hexLo}`;
  }

  const doubleColonParts = normalized.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (segment === '') return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  let words: number[];
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0]!);
    const right = parseGroups(doubleColonParts[1]!);
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    words = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseGroups(normalized);
    if (!parsed || parsed.length !== 8) return null;
    words = parsed;
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (words[i]! >>> 8) & 0xff;
    bytes[i * 2 + 1] = words[i]! & 0xff;
  }
  return bytes;
}

export function bytesToUint32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

/**
 * Returns `true` if `ip` is loopback, RFC1918 private, CGNAT, link-local / cloud metadata,
 * IPv6 ULA (`fc00::/7`), IPv6 link-local (`fe80::/10`), multicast, unspecified, or an IPv6
 * IPv4-mapped/compatible/NAT64/6to4/Teredo address embedding a restricted IPv4 address.
 */
export function isPrivateOrRestrictedIp(rawIp: string): boolean {
  let trimmed = rawIp.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    trimmed = trimmed.slice(1, -1);
  }
  const zoneIdx = trimmed.indexOf('%');
  const withoutZone = zoneIdx >= 0 ? trimmed.slice(0, zoneIdx) : trimmed;

  const v4 = parseIpv4ToUint32(withoutZone);
  if (v4 !== null) {
    return isRestrictedIpv4Uint32(v4);
  }

  const v6 = parseIpv6ToBytes(withoutZone);
  if (!v6) {
    // Unparseable IP literal -> fail closed
    return true;
  }

  // Unspecified ::/128 or Loopback ::1/128
  let first15Zero = true;
  for (let i = 0; i < 15; i += 1) {
    if (v6[i] !== 0) {
      first15Zero = false;
      break;
    }
  }
  if (first15Zero && (v6[15] === 0 || v6[15] === 1)) {
    return true;
  }

  // IPv4-mapped ::ffff:0:0/96 (e.g. ::ffff:127.0.0.1, ::ffff:7f00:1, ::ffff:169.254.169.254)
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
    return isRestrictedIpv4Uint32(bytesToUint32(v6, 12));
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
    return isRestrictedIpv4Uint32(bytesToUint32(v6, 12));
  }

  // Deprecated IPv4-compatible ::/96
  let first12Zero = true;
  for (let i = 0; i < 12; i += 1) {
    if (v6[i] !== 0) {
      first12Zero = false;
      break;
    }
  }
  if (first12Zero) {
    return isRestrictedIpv4Uint32(bytesToUint32(v6, 12));
  }

  // NAT64 well-known prefix 64:ff9b::/96 or local-use 64:ff9b:1::/48
  if (v6[0] === 0x00 && v6[1] === 0x64 && v6[2] === 0xff && v6[3] === 0x9b) {
    if (v6[4] === 0 && v6[5] === 1) return true; // RFC8215 local-use NAT64
    if (v6.slice(4, 12).every((b) => b === 0)) {
      return isRestrictedIpv4Uint32(bytesToUint32(v6, 12));
    }
  }

  // Unique Local Addresses fc00::/7 (fc00:: - fdff::)
  if ((v6[0]! & 0xfe) === 0xfc) return true;

  // Link-Local fe80::/10
  if (v6[0] === 0xfe && (v6[1]! & 0xc0) === 0x80) return true;

  // Deprecated Site-Local fec0::/10
  if (v6[0] === 0xfe && (v6[1]! & 0xc0) === 0xc0) return true;

  // Multicast ff00::/8
  if (v6[0] === 0xff) return true;

  // Documentation 2001:db8::/32
  if (v6[0] === 0x20 && v6[1] === 0x01 && v6[2] === 0x0d && v6[3] === 0xb8) return true;

  // 6to4 2002::/16 embeds IPv4 in bytes 2..5
  if (v6[0] === 0x20 && v6[1] === 0x02) {
    return isRestrictedIpv4Uint32(bytesToUint32(v6, 2));
  }

  // Teredo 2001:0000::/32 (client IPv4 is inverted in bytes 12..15)
  if (v6[0] === 0x20 && v6[1] === 0x01 && v6[2] === 0x00 && v6[3] === 0x00) {
    const invertedV4 = (~bytesToUint32(v6, 12)) >>> 0;
    return isRestrictedIpv4Uint32(invertedV4);
  }

  return false;
}

export async function defaultDnsLookup(hostname: string): Promise<readonly string[]> {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

function isRestrictedLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === 'localhost.localdomain' ||
    lower === 'ip6-localhost' ||
    lower === 'ip6-loopback' ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }
  return false;
}

function isIpLiteralHostname(hostname: string): boolean {
  const stripped =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  const zoneIdx = stripped.indexOf('%');
  const clean = zoneIdx >= 0 ? stripped.slice(0, zoneIdx) : stripped;
  return net.isIP(clean) !== 0 || clean.includes(':');
}

export interface ResolvedOutboundTarget {
  readonly url: URL;
  /** Validated IP literal (no brackets/zone) pinned to the subsequent socket dial / proxy target. */
  readonly address: string;
  readonly family: 4 | 6;
  readonly addresses: readonly string[];
  readonly hostname: string;
}

function normalizeIpLiteral(rawIp: string): { readonly address: string; readonly family: 4 | 6 } | null {
  let clean = rawIp.trim();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx >= 0) {
    clean = clean.slice(0, zoneIdx);
  }
  const ipType = net.isIP(clean);
  if (ipType === 4 || ipType === 6) {
    return { address: clean, family: ipType };
  }
  return null;
}

function formatHostForAuthority(address: string, family: 4 | 6): string {
  return family === 6 ? `[${address}]` : address;
}

async function runWithDeadline<T>(
  work: Promise<T>,
  deadlineMs: number | undefined,
  signal: AbortSignal | undefined,
  timeoutMessage: string,
): Promise<T> {
  throwIfAborted(signal);
  if (deadlineMs === undefined && !signal) {
    return await work;
  }
  const remainingMs = deadlineMs !== undefined ? deadlineMs - Date.now() : null;
  if (remainingMs !== null && remainingMs <= 0) {
    throw new DownloadTimeoutError(timeoutMessage);
  }

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(signal));
    };

    if (remainingMs !== null) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DownloadTimeoutError(timeoutMessage));
      }, remainingMs);
      timer.unref?.();
    }

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * Validates that an outbound HTTP/HTTPS URL does not target loopback, RFC1918 private,
 * link-local, cloud metadata, or IPv6-mapped restricted addresses, unless its exact origin
 * is explicitly exempted in `policy.allowedOrigins` (e.g. injected simulator/test server).
 *
 * Returns the validated `ResolvedOutboundTarget` carrying the exact approved IP address
 * (`address` + `family`) so subsequent direct/proxy/CONNECT dials bind directly to that IP
 * without performing a second DNS lookup (defeating DNS Rebinding / R1-03).
 */
export async function assertOutboundUrlAllowed(
  rawUrl: string,
  policy?: OutboundPolicy,
  options?: {
    readonly deadlineMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<ResolvedOutboundTarget> {
  throwIfAborted(options?.signal);
  if (options?.deadlineMs !== undefined && options.deadlineMs <= Date.now()) {
    throw new DownloadTimeoutError('出站地址解析前总时限已超时，已中止请求。');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new OutboundAddressBlockedError(rawUrl, `非法的出站 URL 地址：${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OutboundAddressBlockedError(
      rawUrl,
      `禁止的出站协议（${parsed.protocol}），仅允许 http:// 或 https://。`,
    );
  }

  const host = parsed.hostname;
  if (!host) {
    throw new OutboundAddressBlockedError(rawUrl, '出站 URL 缺少有效主机名。');
  }

  const isExemptOrigin = Boolean(policy?.allowedOrigins?.has(parsed.origin) && policy.publicOnlyOrigin !== parsed.origin);

  if (isIpLiteralHostname(host)) {
    const normalized = normalizeIpLiteral(host);
    if (!normalized) {
      throw new OutboundAddressBlockedError(rawUrl, `无法解析的出站 IP 字面量（${host}）。`);
    }
    if (!isExemptOrigin && isPrivateOrRestrictedIp(normalized.address)) {
      throw new OutboundAddressBlockedError(
        rawUrl,
        `出站地址安全隔离拦截：禁止连接环回/私网/链路本地或元数据 IP（${host}）。`,
      );
    }
    return {
      url: parsed,
      address: normalized.address,
      family: normalized.family,
      addresses: [normalized.address],
      hostname: parsed.hostname,
    };
  }

  if (!isExemptOrigin && isRestrictedLocalHostname(host)) {
    throw new OutboundAddressBlockedError(
      rawUrl,
      `出站地址安全隔离拦截：禁止访问本地/内网保留主机名（${host}）。`,
    );
  }

  const lookup = policy?.dnsLookup ?? defaultDnsLookup;
  let resolvedAddresses: readonly string[];
  try {
    resolvedAddresses = await runWithDeadline(
      Promise.resolve().then(() => lookup(host)),
      options?.deadlineMs,
      options?.signal,
      `出站域名 DNS 解析超时（${host}），已中止请求。`,
    );
  } catch (err) {
    if (err instanceof DownloadTimeoutError || (err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
    throw new OutboundAddressBlockedError(
      rawUrl,
      `出站域名解析失败，按默认拒绝策略拦截（${host}: ${err instanceof Error ? err.message : String(err)}）。`,
    );
  }

  if (!Array.isArray(resolvedAddresses) || resolvedAddresses.length === 0) {
    throw new OutboundAddressBlockedError(
      rawUrl,
      `出站域名未解析到任何 IP 地址，已拒绝连接（${host}）。`,
    );
  }

  const normalizedList: Array<{ readonly address: string; readonly family: 4 | 6 }> = [];
  for (const ip of resolvedAddresses) {
    const normalized = normalizeIpLiteral(ip);
    if (!normalized) {
      throw new OutboundAddressBlockedError(
        rawUrl,
        `出站地址安全隔离拦截：域名 ${host} 返回了非法 IP 记录（${ip}），已阻断连接。`,
      );
    }
    if (!isExemptOrigin && isPrivateOrRestrictedIp(normalized.address)) {
      throw new OutboundAddressBlockedError(
        rawUrl,
        `出站地址安全隔离拦截：域名 ${host} 解析到受限地址（${ip}），已阻断连接。`,
      );
    }
    normalizedList.push(normalized);
  }

  const primary = normalizedList[0]!;
  return {
    url: parsed,
    address: primary.address,
    family: primary.family,
    addresses: normalizedList.map((n) => n.address),
    hostname: parsed.hostname,
  };
}

/* -------------------------------------------------------------------------- */
/* R1-01 / R1-02 / R1-03 / R1-16: Safe Outbound HTTP + Proxy + Streaming      */
/* -------------------------------------------------------------------------- */

export interface SafeHttpResponse {
  readonly status: number;
  readonly finalUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyStream: Readable;
  /** Exact validated IP literal dialed on the final hop (R1-03 observability). */
  readonly resolvedAddress?: string;
  /** Absolute end-to-end deadline timestamp shared across DNS, connect, read, write & close (R1-16). */
  readonly deadlineMs?: number;
  /** Releases active total-request timeout / abort listeners once body reading completes or aborts. */
  readonly dispose: () => void;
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

function normalizeHeadersMap(
  headers: Headers | http.IncomingHttpHeaders,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof (headers as Headers).forEach === 'function') {
    (headers as Headers).forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  for (const [k, v] of Object.entries(headers as http.IncomingHttpHeaders)) {
    if (typeof v === 'string') out[k.toLowerCase()] = v;
    else if (Array.isArray(v)) out[k.toLowerCase()] = v.join(', ');
  }
  return out;
}

function createLifetimeTimeoutController(
  timeoutMs: number,
  externalSignal?: AbortSignal,
  onTimeout?: () => void,
): { readonly signal: AbortSignal; readonly dispose: () => void; readonly abort: (reason?: unknown) => void } {
  const controller = new AbortController();
  let disposed = false;

  const timer = setTimeout(() => {
    if (disposed) return;
    onTimeout?.();
    controller.abort(new DownloadTimeoutError(`请求在 ${timeoutMs}ms 内未完成（超时中止）`));
  }, timeoutMs);
  timer.unref?.();

  const onExternalAbort = () => {
    if (disposed) return;
    controller.abort(createAbortError(externalSignal));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(createAbortError(externalSignal));
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    abort: (reason?: unknown) => {
      controller.abort(reason);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function hasHeaderCaseInsensitive(headers: Readonly<Record<string, string>>, key: string): boolean {
  const lower = key.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

/**
 * R1-03: Direct HTTP/HTTPS request pinned strictly to `target.address` via custom `lookup`,
 * preventing any secondary DNS resolution (DNS Rebinding) while preserving the original
 * `Host` header and TLS `servername` (SNI).
 */
async function nodeDirectSingleRequest(params: {
  readonly target: ResolvedOutboundTarget;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string | Buffer;
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
  readonly tlsCaCert?: string | Buffer;
}): Promise<SafeHttpResponse> {
  throwIfAborted(params.signal);
  const remainingMs = params.deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new DownloadTimeoutError('直连请求总时限已超时，已中止连接。');
  }

  const targetUrl = params.target.url;
  const isHttps = targetUrl.protocol === 'https:';
  const targetPort = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
  const pinnedAddress = params.target.address;
  const pinnedFamily = params.target.family;

  const pinnedLookup = ((
    _hostname: string,
    optionsOrCb: unknown,
    maybeCb?: (...args: unknown[]) => void,
  ) => {
    const cb = typeof optionsOrCb === 'function' ? (optionsOrCb as (...args: unknown[]) => void) : maybeCb;
    const opts = typeof optionsOrCb === 'object' && optionsOrCb !== null ? (optionsOrCb as { all?: boolean }) : {};
    if (!cb) return;
    if (opts.all) {
      cb(null, [{ address: pinnedAddress, family: pinnedFamily }]);
    } else {
      cb(null, pinnedAddress, pinnedFamily);
    }
  }) as unknown as NonNullable<http.RequestOptions['lookup']>;

  const reqHeaders: Record<string, string> = { ...params.headers };
  if (!hasHeaderCaseInsensitive(reqHeaders, 'host')) {
    reqHeaders.host = targetUrl.host;
  }

  return await new Promise<SafeHttpResponse>((resolve, reject) => {
    let settled = false;
    let activeReq: http.ClientRequest | null = null;
    let activeBodyStream: Readable | null = null;

    const lifetime = createLifetimeTimeoutController(remainingMs, params.signal, () => {
      const timeoutErr = new DownloadTimeoutError('直连请求超过总时限（超时中止）');
      activeReq?.destroy(timeoutErr);
      activeBodyStream?.destroy(timeoutErr);
    });

    const onLifetimeAbort = () => {
      const err =
        lifetime.signal.reason instanceof Error
          ? lifetime.signal.reason
          : createAbortError(lifetime.signal);
      activeReq?.destroy(err);
      activeBodyStream?.destroy(err);
      if (!settled) {
        settled = true;
        lifetime.dispose();
        reject(err);
      }
    };
    lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });

    const finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      lifetime.signal.removeEventListener('abort', onLifetimeAbort);
      lifetime.dispose();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const finishOk = (res: http.IncomingMessage) => {
      if (settled) return;
      settled = true;
      activeBodyStream = res;
      const disposeResponse = () => {
        lifetime.signal.removeEventListener('abort', onLifetimeAbort);
        lifetime.dispose();
      };
      res.once('end', disposeResponse);
      res.once('close', disposeResponse);
      resolve({
        status: res.statusCode ?? 0,
        finalUrl: targetUrl.href,
        headers: normalizeHeadersMap(res.headers),
        bodyStream: res,
        resolvedAddress: pinnedAddress,
        deadlineMs: params.deadlineMs,
        dispose: disposeResponse,
      });
    };

    if (isHttps) {
      const sniServername = isIpLiteralHostname(targetUrl.hostname)
        ? undefined
        : targetUrl.hostname;
      activeReq = https.request(
        {
          hostname: targetUrl.hostname,
          port: targetPort,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: params.method,
          headers: reqHeaders,
          lookup: pinnedLookup,
          ...(sniServername ? { servername: sniServername } : {}),
          ...(params.tlsCaCert ? { ca: params.tlsCaCert } : {}),
          rejectUnauthorized: true,
          agent: false,
        },
        (res) => finishOk(res),
      );
    } else {
      activeReq = http.request(
        {
          hostname: targetUrl.hostname,
          port: targetPort,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: params.method,
          headers: reqHeaders,
          lookup: pinnedLookup,
          agent: false,
        },
        (res) => finishOk(res),
      );
    }

    activeReq.on('error', finishErr);
    if (params.body !== undefined) {
      activeReq.write(params.body);
    }
    activeReq.end();
  });
}

/**
 * One-shot `https.Agent` that forces Node's `_http_client` to consume the exact pre-verified
 * `CONNECT` `tls.TLSSocket` rather than creating a fresh `https.Agent` (`agent: false`) that
 * dials a separate direct TCP/DNS connection (R1-03 P0).
 */
class PinnedTunnelHttpsAgent extends https.Agent {
  private consumed = false;

  constructor(private readonly tunnelSocket: tls.TLSSocket) {
    super({ keepAlive: false, maxSockets: 1 });
  }

  override createConnection(): tls.TLSSocket {
    if (this.consumed) {
      throw new Error('Pinned CONNECT TLS tunnel socket already consumed; refusing extra dial.');
    }
    this.consumed = true;
    return this.tunnelSocket;
  }
}

async function nodeProxySingleRequest(params: {
  readonly target: ResolvedOutboundTarget;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string | Buffer;
  readonly proxyUrl: string;
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
  readonly tlsCaCert?: string | Buffer;
}): Promise<SafeHttpResponse> {
  throwIfAborted(params.signal);
  const remainingMs = params.deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new DownloadTimeoutError('代理请求总时限已超时，已中止连接。');
  }

  const targetUrl = params.target.url;
  const pinnedHost = formatHostForAuthority(params.target.address, params.target.family);
  let proxy: URL;
  try {
    proxy = new URL(params.proxyUrl);
  } catch {
    throw new Error('Invalid proxyUrl');
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw new Error(`Unsupported proxy protocol: ${proxy.protocol}`);
  }

  const isHttpsProxy = proxy.protocol === 'https:';
  const proxyTransport = isHttpsProxy ? https : http;
  const proxyPort = proxy.port ? Number(proxy.port) : isHttpsProxy ? 443 : 80;
  const proxySni = !isHttpsProxy || isIpLiteralHostname(proxy.hostname) ? undefined : proxy.hostname;
  const proxyAuth =
    proxy.username || proxy.password
      ? `Basic ${Buffer.from(
          `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
        ).toString('base64')}`
      : undefined;

  return await new Promise<SafeHttpResponse>((resolve, reject) => {
    let settled = false;
    let activeReq: http.ClientRequest | null = null;
    let activeTunnelReq: http.ClientRequest | null = null;
    let activeTlsSocket: tls.TLSSocket | null = null;
    let activeBodyStream: Readable | null = null;

    const lifetime = createLifetimeTimeoutController(remainingMs, params.signal, () => {
      const timeoutErr = new DownloadTimeoutError('代理请求超过总时限（超时中止）');
      activeTunnelReq?.destroy(timeoutErr);
      activeTlsSocket?.destroy(timeoutErr);
      activeReq?.destroy(timeoutErr);
      activeBodyStream?.destroy(timeoutErr);
    });

    const onLifetimeAbort = () => {
      const err =
        lifetime.signal.reason instanceof Error
          ? lifetime.signal.reason
          : createAbortError(lifetime.signal);
      activeTunnelReq?.destroy(err);
      activeTlsSocket?.destroy(err);
      activeReq?.destroy(err);
      activeBodyStream?.destroy(err);
      if (!settled) {
        settled = true;
        lifetime.dispose();
        reject(err);
      }
    };
    lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });

    const finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      lifetime.signal.removeEventListener('abort', onLifetimeAbort);
      lifetime.dispose();
      activeTlsSocket?.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const finishOk = (res: http.IncomingMessage) => {
      if (settled) return;
      settled = true;
      activeBodyStream = res;
      const disposeResponse = () => {
        lifetime.signal.removeEventListener('abort', onLifetimeAbort);
        lifetime.dispose();
      };
      res.once('end', disposeResponse);
      res.once('close', disposeResponse);
      resolve({
        status: res.statusCode ?? 0,
        finalUrl: targetUrl.href,
        headers: normalizeHeadersMap(res.headers),
        bodyStream: res,
        resolvedAddress: params.target.address,
        deadlineMs: params.deadlineMs,
        dispose: disposeResponse,
      });
    };

    if (targetUrl.protocol === 'http:') {
      // R1-03: Bind proxy request-URI to the validated IP literal while preserving original Host header,
      // and use TLS transport (`https.request`) whenever the proxy itself is `https://`!
      const pinnedPortSuffix = targetUrl.port ? `:${targetUrl.port}` : '';
      const pinnedAbsoluteTarget = `http://${pinnedHost}${pinnedPortSuffix}${targetUrl.pathname}${targetUrl.search}`;
      const reqHeaders: Record<string, string> = {
        ...params.headers,
        host: targetUrl.host,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      };
      activeReq = proxyTransport.request(
        {
          hostname: proxy.hostname,
          port: proxyPort,
          method: params.method,
          path: pinnedAbsoluteTarget,
          headers: reqHeaders,
          ...(isHttpsProxy
            ? {
                ...(proxySni ? { servername: proxySni } : {}),
                ...(params.tlsCaCert ? { ca: params.tlsCaCert } : {}),
                rejectUnauthorized: true,
              }
            : {}),
          agent: false,
        },
        (res) => finishOk(res),
      );
      activeReq.on('error', finishErr);
      if (params.body !== undefined) activeReq.write(params.body);
      activeReq.end();
      return;
    }

    // R1-03: HTTPS over HTTP/HTTPS CONNECT tunnel —
    // 1. Outer proxy connection uses `https.request` for `https:` proxies (never leaking Proxy-Authorization in plaintext);
    // 2. `CONNECT` authority binds strictly to `<validated-ip>:<port>`;
    // 3. Inner `https.request` uses `PinnedTunnelHttpsAgent(tlsSocket)` + forbidden-lookup guard so Node's `_http_client`
    //    is 100% bound to the established `tlsSocket` and can NEVER dial a fresh socket or re-resolve DNS!
    const targetPort = targetUrl.port ? Number(targetUrl.port) : 443;
    const pinnedAuthority = `${pinnedHost}:${targetPort}`;
    activeTunnelReq = proxyTransport.request({
      hostname: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: pinnedAuthority,
      headers: {
        host: pinnedAuthority,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      },
      ...(isHttpsProxy
        ? {
            ...(proxySni ? { servername: proxySni } : {}),
            ...(params.tlsCaCert ? { ca: params.tlsCaCert } : {}),
            rejectUnauthorized: true,
          }
        : {}),
      agent: false,
    });
    activeTunnelReq.on('error', finishErr);
    activeTunnelReq.on('connect', (connectRes, socket, head) => {
      if ((connectRes.statusCode ?? 0) !== 200) {
        socket.destroy();
        finishErr(new Error(`Proxy CONNECT failed with HTTP ${connectRes.statusCode ?? 0}`));
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      const sniServername = isIpLiteralHostname(targetUrl.hostname)
        ? undefined
        : targetUrl.hostname;
      const tlsSocket = tls.connect({
        socket,
        ...(sniServername ? { servername: sniServername } : {}),
        ...(params.tlsCaCert ? { ca: params.tlsCaCert } : {}),
        rejectUnauthorized: true,
      });
      activeTlsSocket = tlsSocket;
      tlsSocket.on('error', finishErr);

      const innerHeaders: Record<string, string> = { ...params.headers };
      if (!hasHeaderCaseInsensitive(innerHeaders, 'host')) {
        innerHeaders.host = targetUrl.host;
      }

      const pinnedAgent = new PinnedTunnelHttpsAgent(tlsSocket);
      activeReq = https.request(
        {
          hostname: targetUrl.hostname,
          port: targetPort,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: params.method,
          headers: innerHeaders,
          agent: pinnedAgent,
          lookup: (() => {
            throw new Error('R1-03 invariant violation: unexpected DNS lookup inside pinned CONNECT tunnel');
          }) as unknown as NonNullable<http.RequestOptions['lookup']>,
        },
        (res) => finishOk(res),
      );
      activeReq.on('error', finishErr);
      if (params.body !== undefined) activeReq.write(params.body);
      activeReq.end();
    });
    activeTunnelReq.end();
  });
}

export function normalizeGithubMirrorPrefix(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  const invalid = new Error('GitHub 加速前缀须为公网 HTTPS 地址，不能包含账密、查询参数或片段。');
  if (!/^https:\/\/[^/]+/i.test(value) || /[?#\\\s]/.test(value) || value.length > 2048) throw invalid;
  let url: URL;
  try { url = new URL(value); } catch { throw invalid; }
  const ip = normalizeIpLiteral(url.hostname);
  if (url.username || url.password || value.split('/')[2]?.includes('@') ||
      isRestrictedLocalHostname(url.hostname) || (ip && isPrivateOrRestrictedIp(ip.address))) throw invalid;
  return url.href.replace(/\/+$/, '');
}

export interface PerformSafeHttpRequestParams {
  readonly resolveProxyUrl?: (targetUrl: string) => string;
  readonly connectTimeoutMs?: number;
  readonly url: string;
  readonly method?: string;
  /** Base non-auth headers applied on each hop. */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Optional per-hop header builder (e.g. attaches Authorization ONLY when `hopUrl.origin`
   * matches a trusted credential origin whitelist). Never leaks Authorization across origins.
   */
  readonly resolveHeaders?: (hopUrl: URL, hopIndex: number) => Record<string, string>;
  readonly body?: string | Buffer;
  readonly proxyUrl?: string;
  readonly timeoutMs: number;
  /** Optional shared absolute wall-clock deadline across DNS, connect, redirects, and streaming (R1-16). */
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly policy?: OutboundPolicy;
  readonly maxRedirects?: number;
  /**
   * R1-14: When false (default), requests carrying a body (`body !== undefined`) reject
   * cross-origin 3xx redirects so sensitive payloads/datasets cannot be silently diverted.
   */
  readonly allowCrossOriginBodyRedirect?: boolean;
  /**
   * R1-14: When explicitly set to false, ANY cross-origin 3xx redirect (even GET or after 301/302/303
   * method conversion) is rejected, pinning the entire request chain strictly to the initial origin.
   */
  readonly allowCrossOriginRedirect?: boolean;
  /** Optional observability hook for verifying the exact resolved IP bound on each hop. */
  readonly onHopResolved?: (target: ResolvedOutboundTarget, hopIndex: number) => void;
}

/**
 * Executes an outbound HTTP/HTTPS request with:
 * - Pre-connection & per-redirect SSRF/IP isolation + validated-IP dial binding (`assertOutboundUrlAllowed`)
 *   across direct `node:http`/`node:https` custom lookup, HTTP proxy, and HTTPS `CONNECT`
 * - Per-hop origin-scoped credential headers (no blind Authorization propagation across third-party origins or redirects)
 * - Cross-origin redirect rejection for requests carrying a body (R1-14)
 * - Single shared absolute `deadlineMs` covering DNS, connect, redirects, and body streaming (R1-16)
 */
export async function performSafeHttpRequest(
  params: PerformSafeHttpRequestParams,
): Promise<SafeHttpResponse> {
  if (params.connectTimeoutMs === undefined) return requestThroughRedirects(params);
  const controller = new AbortController();
  const signal = params.signal ? AbortSignal.any([params.signal, controller.signal]) : controller.signal;
  const timeout = new DownloadTimeoutError('等待响应头超时，正在切换下载源。');
  const timer = setTimeout(() => controller.abort(timeout), Math.min(params.timeoutMs, params.connectTimeoutMs));
  try {
    return await requestThroughRedirects({ ...params, signal });
  } catch (err) {
    if (controller.signal.aborted) throw timeout;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function requestThroughRedirects(params: PerformSafeHttpRequestParams): Promise<SafeHttpResponse> {
  const maxRedirects = params.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let currentMethod = (params.method ?? 'GET').toUpperCase();
  let currentUrlStr = params.url;
  let currentBody: string | Buffer | undefined = params.body;

  const deadlineMs =
    params.deadlineMs ?? Date.now() + Math.max(1, params.timeoutMs);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    throwIfAborted(params.signal);
    if (deadlineMs <= Date.now()) {
      throw new DownloadTimeoutError(`请求在 ${params.timeoutMs}ms 总时限内未完成（超时中止）`);
    }

    // 1. Validate EVERY hop and resolve its pinned IP BEFORE opening any socket, proxy request, or CONNECT tunnel!
    const hopTarget = await assertOutboundUrlAllowed(currentUrlStr, params.policy, {
      deadlineMs,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const hopUrl = hopTarget.url;
    params.onHopResolved?.(hopTarget, hop);

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new DownloadTimeoutError(`请求在 ${params.timeoutMs}ms 总时限内未完成（超时中止）`);
    }

    const hopHeaders: Record<string, string> = params.resolveHeaders
      ? params.resolveHeaders(hopUrl, hop)
      : { ...(params.headers ?? {}) };

    // Defense in depth: if caller passed static headers instead of resolveHeaders, still strip auth on redirects
    if (!params.resolveHeaders && hop > 0) {
      for (const k of Object.keys(hopHeaders)) {
        if (k.toLowerCase() === 'authorization') {
          delete hopHeaders[k];
        }
      }
    }

    let response: SafeHttpResponse;
    const proxyUrl = params.resolveProxyUrl?.(hopUrl.href) ?? params.proxyUrl?.trim();
    if (proxyUrl && !params.fetchImpl) {
      response = await nodeProxySingleRequest({
        target: hopTarget,
        method: currentMethod,
        headers: hopHeaders,
        ...(currentBody !== undefined ? { body: currentBody } : {}),
        proxyUrl,
        deadlineMs,
        ...(params.signal ? { signal: params.signal } : {}),
        ...(params.policy?.tlsCaCert ? { tlsCaCert: params.policy.tlsCaCert } : {}),
      });
    } else if (params.fetchImpl) {
      // Explicit unit-test fetch injection path
      const lifetime = createLifetimeTimeoutController(remainingMs, params.signal);
      let transferredToBody = false;
      try {
        const fetchBody =
          currentBody === undefined
            ? undefined
            : Buffer.isBuffer(currentBody)
              ? new Uint8Array(currentBody)
              : currentBody;
        const res = await runWithDeadline(params.fetchImpl(hopUrl.href, {
          method: currentMethod,
          headers: hopHeaders,
          ...(fetchBody !== undefined ? { body: fetchBody } : {}),
          redirect: 'manual',
          signal: lifetime.signal,
        }), deadlineMs, lifetime.signal, '请求头超时');
        const bodyStream = res.body
          ? Readable.fromWeb(res.body as unknown as Parameters<typeof Readable.fromWeb>[0])
          : Readable.from([]);
        const disposeResponse = () => {
          lifetime.dispose();
        };
        bodyStream.once('end', disposeResponse);
        bodyStream.once('close', disposeResponse);
        transferredToBody = true;
        response = {
          status: res.status,
          finalUrl: res.url || hopUrl.href,
          headers: normalizeHeadersMap(res.headers),
          bodyStream,
          resolvedAddress: hopTarget.address,
          deadlineMs,
          dispose: disposeResponse,
        };
      } finally {
        if (!transferredToBody) {
          lifetime.dispose();
        }
      }
    } else {
      // R1-03: Production direct transport pinned strictly to `hopTarget.address` via custom lookup!
      response = await nodeDirectSingleRequest({
        target: hopTarget,
        method: currentMethod,
        headers: hopHeaders,
        ...(currentBody !== undefined ? { body: currentBody } : {}),
        deadlineMs,
        ...(params.signal ? { signal: params.signal } : {}),
        ...(params.policy?.tlsCaCert ? { tlsCaCert: params.policy.tlsCaCert } : {}),
      });
    }

    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      const location = response.headers.location;
      response.bodyStream.destroy();
      response.dispose();
      if (!location || hop === maxRedirects) {
        return response;
      }
      const nextUrlObj = new URL(location, hopUrl);

      // R1-14: Strict origin pinning across the entire redirect chain when `allowCrossOriginRedirect === false`
      // (blocks even 301/302/303->GET->302 multi-hop cross-origin diversion) OR when carrying a body!
      if (
        nextUrlObj.origin !== hopUrl.origin &&
        (params.allowCrossOriginRedirect === false ||
          (currentBody !== undefined && params.allowCrossOriginBodyRedirect !== true))
      ) {
        throw new OutboundAddressBlockedError(
          nextUrlObj.href,
          `安全拦截：禁止将 ${currentMethod} 请求跨源重定向至未批准目标（${hopUrl.origin} -> ${nextUrlObj.origin}）。`,
        );
      }

      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      currentUrlStr = nextUrlObj.href;
      continue;
    }

    return response;
  }

  throw new Error('Too many redirects');
}

export async function* readActiveChunks(response: SafeHttpResponse, idleMs: number, signal?: AbortSignal) {
  const iterator = response.bodyStream[Symbol.asyncIterator]();
  let idleDeadline = Date.now() + idleMs;
  try {
    while (true) {
      const budget = computeChunkTimeoutMs(idleMs, Math.min(idleDeadline, response.deadlineMs ?? Infinity));
      const next = await readNextChunkWithTimeout(iterator, budget, signal);
      if (next.done) return;
      const bytes = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as Uint8Array);
      if (!bytes.length) continue;
      idleDeadline = Date.now() + idleMs;
      yield bytes;
    }
  } finally {
    response.bodyStream.destroy();
    response.dispose();
  }
}

export async function readSafeStreamToBuffer(
  response: SafeHttpResponse,
  maxBytes = 8 * 1024 * 1024,
  options?: {
    readonly idleReadTimeoutMs?: number;
    readonly totalTimeoutMs?: number;
    readonly deadlineMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<Buffer> {
  const idleReadTimeoutMs = options?.idleReadTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS;
  const computedFromTimeout =
    options?.totalTimeoutMs !== undefined ? Date.now() + Math.max(1, options.totalTimeoutMs) : null;
  const totalDeadlineMs =
    options?.deadlineMs ??
    (response.deadlineMs !== undefined && computedFromTimeout !== null
      ? Math.min(response.deadlineMs, computedFromTimeout)
      : (response.deadlineMs ?? computedFromTimeout));

  const contentLen = Number.parseInt(response.headers['content-length'] ?? '', 10);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    response.bodyStream.destroy();
    response.dispose();
    throw new DownloadSizeLimitError(maxBytes, contentLen);
  }

  const chunks: Buffer[] = [];
  let total = 0;

  try {
    const iterator = response.bodyStream[Symbol.asyncIterator]();
    while (true) {
      throwIfAborted(options?.signal);
      const waitBudget = computeChunkTimeoutMs(idleReadTimeoutMs, totalDeadlineMs);
      const next = await readNextChunkWithTimeout(iterator, waitBudget, options?.signal);
      if (next.done) break;
      const buf = Buffer.isBuffer(next.value)
        ? next.value
        : Buffer.from(next.value as Uint8Array | string);
      total += buf.length;
      if (total > maxBytes) {
        throw new DownloadSizeLimitError(maxBytes, total);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  } catch (err) {
    response.bodyStream.destroy();
    throw err;
  } finally {
    response.dispose();
  }
}

function computeChunkTimeoutMs(idleReadTimeoutMs: number, totalDeadlineMs: number | null): number {
  if (totalDeadlineMs === null) {
    return Math.max(1, idleReadTimeoutMs);
  }
  const remaining = totalDeadlineMs - Date.now();
  if (remaining <= 0) {
    throw new DownloadTimeoutError('下载总时限已超时，已中止传输并清理临时文件。');
  }
  return Math.max(1, Math.min(idleReadTimeoutMs, remaining));
}

async function readNextChunkWithTimeout(
  iterator: AsyncIterator<unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<IteratorResult<unknown>> {
  throwIfAborted(signal);
  return await new Promise<IteratorResult<unknown>>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new DownloadTimeoutError(
          `响应体读取停滞超过 ${timeoutMs}ms，已中止本次传输。`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(signal));
    };

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    iterator.next().then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

async function waitForWriteStreamStep(
  stream: Pick<WriteStream, 'once' | 'removeListener'>,
  resolveEvent: 'open' | 'drain' | 'finish' | 'close',
  totalDeadlineMs: number,
  idleTimeoutMs: number,
  signal: AbortSignal | undefined,
  timeoutMessage: string,
  trigger?: () => void,
): Promise<void> {
  throwIfAborted(signal);
  const waitMs = computeChunkTimeoutMs(idleTimeoutMs, totalDeadlineMs);
  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      stream.removeListener(resolveEvent, onResolve);
      stream.removeListener('error', onError);
      stream.removeListener('close', onPrematureClose);
      signal?.removeEventListener('abort', onAbort);
    };

    const onResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onPrematureClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (resolveEvent === 'close') {
        resolve();
      } else {
        reject(new Error(`写入流在等待 ${resolveEvent} 时提前关闭。`));
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(signal));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DownloadTimeoutError(timeoutMessage));
    }, waitMs);
    timer.unref?.();

    stream.once(resolveEvent, onResolve);
    stream.once('error', onError);
    if (resolveEvent !== 'close') {
      stream.once('close', onPrematureClose);
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      trigger?.();
    } catch (err) {
      onError(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * Streams an HTTP response directly to an exclusive `.part` file (`flags: 'wx'`) while:
 * - Computing SHA-256 over the exact bytes written to disk
 * - Enforcing `maxBytes` on both `Content-Length` and actual streamed bytes (chunked / lying header)
 * - Enforcing a SINGLE absolute `deadlineMs` across open, read, disk `drain` backpressure, `end`, and `close` (R1-16)
 * - Guaranteeing both read & write streams are destroyed and `.part` is deleted on every failure path
 */
export async function streamDownloadToPartFile(params: {
  readonly response: SafeHttpResponse;
  readonly partPath: string;
  readonly maxBytes?: number;
  readonly expectedTotalBytes?: number;
  readonly totalTimeoutMs: number;
  readonly deadlineMs?: number;
  readonly idleReadTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (receivedBytes: number, totalBytes: number) => void;
  readonly createWriteStreamFn?: (partPath: string) => WriteStream;
}): Promise<{ readonly receivedBytes: number; readonly sha256: string }> {
  const maxBytes = Math.max(1, params.maxBytes ?? DEFAULT_MAX_MODEL_DOWNLOAD_BYTES);
  const idleReadTimeoutMs = Math.max(
    1,
    params.idleReadTimeoutMs ?? Math.min(DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS, params.totalTimeoutMs),
  );
  const fallbackDeadlineMs = Date.now() + Math.max(1, params.totalTimeoutMs);
  const totalDeadlineMs =
    params.deadlineMs ??
    (params.response.deadlineMs !== undefined
      ? Math.min(params.response.deadlineMs, fallbackDeadlineMs)
      : fallbackDeadlineMs);

  const contentLengthHeader = Number.parseInt(params.response.headers['content-length'] ?? '', 10);
  if (Number.isFinite(contentLengthHeader) && contentLengthHeader > maxBytes) {
    params.response.bodyStream.destroy();
    params.response.dispose();
    throw new DownloadSizeLimitError(maxBytes, contentLengthHeader);
  }

  const announcedTotal =
    Number.isFinite(contentLengthHeader) && contentLengthHeader > 0
      ? contentLengthHeader
      : Math.max(0, params.expectedTotalBytes ?? 0);

  const hash = createHash('sha256');
  let receivedBytes = 0;
  let lastEmitBytes = 0;
  let outStream: WriteStream | null = null;
  let stickyWriteError: Error | null = null;
  let detachWriteErrorListener: (() => void) | null = null;
  const combinedAbort = new AbortController();
  const forwardExternalAbort = () => {
    combinedAbort.abort(createAbortError(params.signal));
  };
  if (params.signal) {
    if (params.signal.aborted) {
      combinedAbort.abort(createAbortError(params.signal));
    } else {
      params.signal.addEventListener('abort', forwardExternalAbort, { once: true });
    }
  }

  try {
    throwIfAborted(params.signal);
    if (totalDeadlineMs <= Date.now()) {
      throw new DownloadTimeoutError('下载总时限已超时，已中止传输并清理临时文件。');
    }

    outStream = params.createWriteStreamFn
      ? params.createWriteStreamFn(params.partPath)
      : createWriteStream(params.partPath, { flags: 'wx' });

    // R1-16 P1: Attach a persistent stream-lifetime `'error'` listener BEFORE any `await` so
    // background libuv disk errors occurring while awaiting the next network chunk NEVER escape
    // as uncaught `'error'` events, and immediately abort the pending network read!
    const attachedStream = outStream;
    const onStreamLifetimeError = (err: unknown) => {
      const normalized = err instanceof Error ? err : new Error(String(err));
      if (!stickyWriteError) {
        stickyWriteError = normalized;
      }
      combinedAbort.abort(normalized);
    };
    attachedStream.on('error', onStreamLifetimeError);
    detachWriteErrorListener = () => {
      attachedStream.removeListener('error', onStreamLifetimeError);
    };

    const rethrowStickyWriteErrorIfAny = () => {
      if (stickyWriteError) {
        throw stickyWriteError;
      }
    };

    await waitForWriteStreamStep(
      outStream,
      'open',
      totalDeadlineMs,
      idleReadTimeoutMs,
      combinedAbort.signal,
      '打开临时下载文件超时，已中止传输并清理部分文件。',
    );
    rethrowStickyWriteErrorIfAny();

    const iterator = params.response.bodyStream[Symbol.asyncIterator]();
    while (true) {
      rethrowStickyWriteErrorIfAny();
      throwIfAborted(params.signal);
      const waitBudget = computeChunkTimeoutMs(idleReadTimeoutMs, totalDeadlineMs);
      let next: IteratorResult<unknown>;
      try {
        next = await readNextChunkWithTimeout(iterator, waitBudget, combinedAbort.signal);
      } catch (readErr) {
        rethrowStickyWriteErrorIfAny();
        throw readErr;
      }
      rethrowStickyWriteErrorIfAny();
      if (next.done) break;
      const buf = Buffer.isBuffer(next.value)
        ? next.value
        : Buffer.from(next.value as Uint8Array | string);
      if (buf.length === 0) continue;

      if (receivedBytes + buf.length > maxBytes) {
        throw new DownloadSizeLimitError(maxBytes, receivedBytes + buf.length);
      }

      hash.update(buf);
      receivedBytes += buf.length;

      const wroteImmediately = outStream.write(buf);
      rethrowStickyWriteErrorIfAny();
      if (!wroteImmediately) {
        await waitForWriteStreamStep(
          outStream,
          'drain',
          totalDeadlineMs,
          idleReadTimeoutMs,
          combinedAbort.signal,
          '写入磁盘背压 drain 等待超时，已销毁双端流并清理部分文件。',
        );
        rethrowStickyWriteErrorIfAny();
      }

      if (
        params.onProgress &&
        (receivedBytes - lastEmitBytes >= 64 * 1024 ||
          (announcedTotal > 0 && receivedBytes >= announcedTotal))
      ) {
        lastEmitBytes = receivedBytes;
        params.onProgress(receivedBytes, Math.max(announcedTotal, receivedBytes));
      }
    }

    rethrowStickyWriteErrorIfAny();
    await waitForWriteStreamStep(
      outStream,
      'close',
      totalDeadlineMs,
      idleReadTimeoutMs,
      combinedAbort.signal,
      '刷新关闭临时下载文件超时，已销毁流并清理部分文件。',
      () => {
        outStream!.end();
      },
    );
    rethrowStickyWriteErrorIfAny();
    detachWriteErrorListener?.();
    detachWriteErrorListener = null;
    outStream = null;

    return {
      receivedBytes,
      sha256: hash.digest('hex').toLowerCase(),
    };
  } catch (err) {
    const effectiveErr = stickyWriteError ?? err;
    params.response.bodyStream.destroy();
    if (outStream) {
      const closing = outStream;
      outStream = null;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(guardTimer);
          resolve();
        };
        const guardTimer = setTimeout(finish, 200);
        guardTimer.unref?.();
        closing.once('close', finish);
        closing.once('error', finish);
        closing.destroy();
      });
    }
    detachWriteErrorListener?.();
    detachWriteErrorListener = null;
    await rm(params.partPath, { force: true }).catch(() => {});
    throw effectiveErr;
  } finally {
    params.signal?.removeEventListener('abort', forwardExternalAbort);
    params.response.dispose();
  }
}

/* -------------------------------------------------------------------------- */
/* R1-04: Safe Raster Image Magic-Byte Sniffing (Zero SVG / Active Docs)      */
/* -------------------------------------------------------------------------- */

export type SafeRasterImageMime =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'
  | 'image/avif';

export interface SniffedRasterImage {
  readonly mime: SafeRasterImageMime;
  readonly width?: number;
  readonly height?: number;
}

function isValidBoundedDimensions(width: number, height: number): boolean {
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= MAX_RASTER_DIMENSION &&
    height <= MAX_RASTER_DIMENSION &&
    width * height <= MAX_RASTER_PIXELS
  );
}

function readLeb128Unsigned(
  buf: Buffer,
  startOffset: number,
): { readonly value: number; readonly bytesRead: number } | null {
  let value = 0;
  for (let i = 0; i < 8; i += 1) {
    if (startOffset + i >= buf.length) return null;
    const byte = buf[startOffset + i]!;
    const low = byte & 0x7f;
    if (i === 4 && low > 0x0f) return null;
    if (i > 4 && low !== 0) return null;
    value = (value + low * 2 ** (7 * i)) >>> 0;
    if ((byte & 0x80) === 0) {
      return { value, bytesRead: i + 1 };
    }
  }
  return null;
}

function validateAv1ObuStream(mdatPayload: Buffer): boolean {
  if (mdatPayload.length < 4) return false;
  let pos = 0;
  let sawSequenceHeader = false;
  let sawCodedFramePayload = false;
  let obusVisited = 0;

  while (pos < mdatPayload.length && obusVisited < 64) {
    obusVisited += 1;
    const header = mdatPayload[pos]!;
    // AV1 spec §5.3.2: obu_forbidden_bit MUST be 0
    if ((header & 0x80) !== 0) return false;
    const obuType = (header >>> 3) & 0x0f;
    const extensionFlag = (header >>> 2) & 0x01;
    const hasSizeField = (header >>> 1) & 0x01;
    const reserved1Bit = header & 0x01;
    if (reserved1Bit !== 0) return false;
    if (obuType === 0 || (obuType > 8 && obuType !== 15)) return false;
    pos += 1;

    if (extensionFlag === 1) {
      if (pos >= mdatPayload.length) return false;
      pos += 1;
    }

    let payloadSize = mdatPayload.length - pos;
    if (hasSizeField === 1) {
      const leb = readLeb128Unsigned(mdatPayload, pos);
      if (!leb) return false;
      pos += leb.bytesRead;
      payloadSize = leb.value;
      if (pos + payloadSize > mdatPayload.length) return false;
    }

    if (obuType === 1 && payloadSize >= 3) {
      sawSequenceHeader = true;
    } else if (
      (obuType === 3 || obuType === 4 || obuType === 6 || obuType === 7) &&
      payloadSize >= 1
    ) {
      sawCodedFramePayload = true;
    }

    pos += payloadSize;
    if (sawSequenceHeader && sawCodedFramePayload) {
      return true;
    }
  }

  return sawSequenceHeader && sawCodedFramePayload;
}

function parseIsoBmffBoxHeader(
  bytes: Buffer,
  offset: number,
  endOffset: number,
): { readonly boxType: string; readonly headerSize: number; readonly boxSize: number } | null {
  if (offset + 8 > endOffset) return null;
  const size32 = bytes.readUInt32BE(offset);
  const boxType = bytes.subarray(offset + 4, offset + 8).toString('ascii');
  let headerSize = 8;
  let boxSize = size32;

  if (size32 === 1) {
    if (offset + 16 > endOffset) return null;
    const size64 = bytes.readBigUInt64BE(offset + 8);
    if (size64 < 16n || size64 > BigInt(endOffset - offset)) return null;
    boxSize = Number(size64);
    headerSize = 16;
  } else if (size32 === 0) {
    boxSize = endOffset - offset;
  }

  if (boxSize < headerSize || offset + boxSize > endOffset) {
    return null;
  }
  return { boxType, headerSize, boxSize };
}

function parseAvifMetaBox(
  bytes: Buffer,
  metaPayloadStart: number,
  metaEnd: number,
): { readonly width: number; readonly height: number } | null {
  if (metaPayloadStart + 4 > metaEnd) return null;
  if (bytes[metaPayloadStart] !== 0) return null;

  let offset = metaPayloadStart + 4;
  let hasPictHandler = false;
  let hasPitm = false;
  let hasIloc = false;
  let hasAv01Infe = false;
  let hasAv1C = false;
  let width = 0;
  let height = 0;
  let childrenVisited = 0;

  while (offset < metaEnd && childrenVisited < 256) {
    childrenVisited += 1;
    const hdr = parseIsoBmffBoxHeader(bytes, offset, metaEnd);
    if (!hdr) return null;
    const childPayload = offset + hdr.headerSize;
    const childEnd = offset + hdr.boxSize;

    if (hdr.boxType === 'hdlr') {
      if (childPayload + 12 > childEnd) return null;
      const handlerType = bytes.subarray(childPayload + 8, childPayload + 12).toString('ascii');
      if (handlerType === 'pict') {
        hasPictHandler = true;
      }
    } else if (hdr.boxType === 'pitm') {
      const ver = childPayload < childEnd ? bytes[childPayload]! : 255;
      const minBytes = ver === 0 ? 6 : 8;
      if (childPayload + minBytes > childEnd) return null;
      hasPitm = true;
    } else if (hdr.boxType === 'iloc') {
      if (childPayload + 8 > childEnd) return null;
      hasIloc = true;
    } else if (hdr.boxType === 'iinf') {
      if (childPayload + 6 > childEnd) return null;
      const iinfVer = bytes[childPayload]!;
      const countSize = iinfVer === 0 ? 2 : 4;
      if (childPayload + 4 + countSize > childEnd) return null;
      let infePos = childPayload + 4 + countSize;
      let infeVisited = 0;
      while (infePos < childEnd && infeVisited < 128) {
        infeVisited += 1;
        const infeHdr = parseIsoBmffBoxHeader(bytes, infePos, childEnd);
        if (!infeHdr) return null;
        const infePayload = infePos + infeHdr.headerSize;
        const infeEnd = infePos + infeHdr.boxSize;
        if (infeHdr.boxType === 'infe' && infePayload + 12 <= infeEnd) {
          const infeVer = bytes[infePayload]!;
          if (infeVer >= 2) {
            const idBytes = infeVer === 2 ? 2 : 4;
            const typeOffset = infePayload + 4 + idBytes + 2;
            if (typeOffset + 4 <= infeEnd) {
              const itemType = bytes.subarray(typeOffset, typeOffset + 4).toString('ascii');
              if (itemType === 'av01') {
                hasAv01Infe = true;
              }
            }
          }
        }
        infePos = infeEnd;
      }
    } else if (hdr.boxType === 'iprp') {
      let iprpPos = childPayload;
      let iprpVisited = 0;
      while (iprpPos < childEnd && iprpVisited < 64) {
        iprpVisited += 1;
        const subHdr = parseIsoBmffBoxHeader(bytes, iprpPos, childEnd);
        if (!subHdr) return null;
        const subPayload = iprpPos + subHdr.headerSize;
        const subEnd = iprpPos + subHdr.boxSize;
        if (subHdr.boxType === 'ipco') {
          let propPos = subPayload;
          let propVisited = 0;
          while (propPos < subEnd && propVisited < 128) {
            propVisited += 1;
            const propHdr = parseIsoBmffBoxHeader(bytes, propPos, subEnd);
            if (!propHdr) return null;
            const propPayload = propPos + propHdr.headerSize;
            const propEnd = propPos + propHdr.boxSize;
            if (propHdr.boxType === 'ispe') {
              if (propPayload + 12 > propEnd) return null;
              const candW = bytes.readUInt32BE(propPayload + 4);
              const candH = bytes.readUInt32BE(propPayload + 8);
              if (!isValidBoundedDimensions(candW, candH)) return null;
              if (width === 0) {
                width = candW;
                height = candH;
              }
            } else if (propHdr.boxType === 'av1C') {
              if (propPayload + 4 > propEnd) return null;
              if (bytes[propPayload] === 0x81) {
                hasAv1C = true;
              }
            }
            propPos = propEnd;
          }
        }
        iprpPos = subEnd;
      }
    }

    offset = childEnd;
  }

  if (
    offset === metaEnd &&
    hasPictHandler &&
    hasPitm &&
    hasIloc &&
    hasAv01Infe &&
    hasAv1C &&
    isValidBoundedDimensions(width, height)
  ) {
    return { width, height };
  }
  return null;
}

/**
 * Strictly validates raster image binary magic bytes, structural headers, resource ceilings
 * (`<= 16384x16384` & `<= 64 MP`), AND decodable payload/container integrity:
 * - PNG: `IHDR + IDAT + IEND` + bounded zlib inflate & scanline filter verification
 * - JPEG: `SOI + DQT + SOF + SOS + entropy scan + EOI`
 * - WebP: `RIFF` size + `VP8 ` (`9D 01 2A` keyframe) / `VP8L` (`0x2F`) / `VP8X`
 * - GIF: color table + image descriptor + LZW code size (`2..8`) & non-empty sub-blocks + `0x3B`
 * - AVIF: complete ISO BMFF boxes with valid `meta` (`hdlr=pict`, `pitm`, `iloc`, `infe=av01`, `ispe`, `av1C`) + `mdat` AV1 OBU sequence & frame headers (R1-04)
 */
export function sniffSafeRasterImage(bytes: Buffer): SniffedRasterImage | null {
  if (bytes.length < 12) return null;

  const headAscii = bytes
    .subarray(0, Math.min(bytes.length, 64))
    .toString('utf8')
    .trimStart()
    .toLowerCase();
  if (
    headAscii.startsWith('<svg') ||
    headAscii.startsWith('<?xml') ||
    headAscii.startsWith('<!doctype') ||
    headAscii.startsWith('<html') ||
    headAscii.startsWith('<script')
  ) {
    return null;
  }

  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A + complete chunks (IHDR -> >=1 IDAT -> IEND) + bounded inflate verify
  if (
    bytes.length >= 33 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    let seenIhdr = false;
    let seenIend = false;
    let chunksVisited = 0;
    const idatSlices: Buffer[] = [];
    let idatBytes = 0;

    while (offset + 12 <= bytes.length && chunksVisited < 8192) {
      chunksVisited += 1;
      const chunkLen = bytes.readUInt32BE(offset);
      const chunkType = bytes.subarray(offset + 4, offset + 8).toString('ascii');
      const chunkEnd = offset + 12 + chunkLen;
      if (chunkEnd > bytes.length) {
        return null;
      }
      if (!seenIhdr) {
        if (chunkType !== 'IHDR' || chunkLen !== 13) return null;
        width = bytes.readUInt32BE(offset + 8);
        height = bytes.readUInt32BE(offset + 12);
        bitDepth = bytes[offset + 16]!;
        colorType = bytes[offset + 17]!;
        const compression = bytes[offset + 18]!;
        const filterMethod = bytes[offset + 19]!;
        interlace = bytes[offset + 20]!;
        if (
          !isValidBoundedDimensions(width, height) ||
          compression !== 0 ||
          filterMethod !== 0 ||
          (interlace !== 0 && interlace !== 1)
        ) {
          return null;
        }
        seenIhdr = true;
      } else if (chunkType === 'IDAT' && chunkLen > 0) {
        idatSlices.push(bytes.subarray(offset + 8, offset + 8 + chunkLen));
        idatBytes += chunkLen;
      } else if (chunkType === 'IEND') {
        if (chunkLen !== 0) return null;
        seenIend = true;
        break;
      }
      offset = chunkEnd;
    }

    if (!seenIhdr || idatBytes <= 0 || !seenIend) {
      return null;
    }

    const validDepthsByColorType: Readonly<Record<number, readonly number[]>> = {
      0: [1, 2, 4, 8, 16],
      2: [8, 16],
      3: [1, 2, 4, 8],
      4: [8, 16],
      6: [8, 16],
    };
    const channels =
      colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
    const allowedDepths = validDepthsByColorType[colorType];
    if (channels === 0 || !allowedDepths || !allowedDepths.includes(bitDepth)) {
      return null;
    }

    // R1-04 P2: Exact expected scanline byte length for both non-interlaced (interlace=0)
    // and Adam7 interlaced (interlace=1, 7 sub-images with per-pass filter bytes) PNGs.
    const passLayouts: Array<{ readonly rowBytes: number; readonly rows: number }> = [];
    let expectedExactBytes = 0;
    if (interlace === 0) {
      const rowBytes = 1 + Math.ceil((width * channels * bitDepth) / 8);
      passLayouts.push({ rowBytes, rows: height });
      expectedExactBytes = rowBytes * height;
    } else {
      const adam7Passes = [
        [0, 8, 0, 8],
        [4, 8, 0, 8],
        [0, 4, 4, 8],
        [2, 4, 0, 4],
        [0, 2, 2, 4],
        [1, 2, 0, 2],
        [0, 1, 1, 2],
      ] as const;
      for (const [x0, dx, y0, dy] of adam7Passes) {
        if (width <= x0 || height <= y0) continue;
        const passWidth = Math.ceil((width - x0) / dx);
        const passHeight = Math.ceil((height - y0) / dy);
        if (passWidth <= 0 || passHeight <= 0) continue;
        const passRowBytes = 1 + Math.ceil((passWidth * channels * bitDepth) / 8);
        passLayouts.push({ rowBytes: passRowBytes, rows: passHeight });
        expectedExactBytes += passRowBytes * passHeight;
      }
    }

    if (expectedExactBytes <= 0 || expectedExactBytes > MAX_PNG_INFLATED_BYTES) {
      return null;
    }
    try {
      const inflated = inflateSync(Buffer.concat(idatSlices), {
        maxOutputLength: Math.min(MAX_PNG_INFLATED_BYTES, expectedExactBytes * 2 + 4096),
      });
      if (inflated.length !== expectedExactBytes) return null;
      let cursor = 0;
      for (const pass of passLayouts) {
        for (let r = 0; r < pass.rows; r += 1) {
          const filterByte = inflated[cursor + r * pass.rowBytes]!;
          if (filterByte > 4) return null;
        }
        cursor += pass.rowBytes * pass.rows;
      }
    } catch {
      return null;
    }
    return { mime: 'image/png', width, height };
  }

  // 2. JPEG: FF D8 FF ... valid DQT + SOF + SOS + non-empty entropy scan + terminating EOI (FF D9)
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let offset = 2;
    let width = 0;
    let height = 0;
    let foundDqt = false;
    let foundSof = false;
    let foundSos = false;
    let foundEoi = false;
    let entropyBytes = 0;

    while (offset + 2 <= bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      while (offset < bytes.length && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= bytes.length) return null;
      const marker = bytes[offset]!;
      offset += 1;

      if (marker === 0xd9) {
        foundEoi = true;
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        continue;
      }
      if (offset + 2 > bytes.length) return null;
      const segLen = bytes.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > bytes.length) return null;

      if (marker === 0xdb && segLen >= 67) {
        foundDqt = true;
      } else if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (segLen < 7) return null;
        height = bytes.readUInt16BE(offset + 3);
        width = bytes.readUInt16BE(offset + 5);
        if (!isValidBoundedDimensions(width, height)) return null;
        foundSof = true;
      }

      offset += segLen;

      if (marker === 0xda) {
        foundSos = true;
        const scanStart = offset;
        let scanDone = false;
        while (offset + 1 < bytes.length) {
          if (bytes[offset] !== 0xff) {
            offset += 1;
            continue;
          }
          let nextIdx = offset + 1;
          while (nextIdx < bytes.length && bytes[nextIdx] === 0xff) {
            nextIdx += 1;
          }
          if (nextIdx >= bytes.length) return null;
          const nextByte = bytes[nextIdx]!;
          if (nextByte === 0x00 || (nextByte >= 0xd0 && nextByte <= 0xd7)) {
            offset = nextIdx + 1;
            continue;
          }
          entropyBytes += offset - scanStart;
          if (nextByte === 0xd9) {
            foundEoi = true;
            scanDone = true;
            offset = nextIdx + 1;
            break;
          }
          offset = nextIdx - 1;
          scanDone = true;
          break;
        }
        if (foundEoi) break;
        if (!scanDone) return null;
      }
    }

    if (foundDqt && foundSof && foundSos && entropyBytes > 0 && foundEoi) {
      return { mime: 'image/jpeg', width, height };
    }
    return null;
  }

  // 3. WebP: RIFF<size>WEBP with complete container & verified VP8 / VP8L / ANMF image bitstream header
  if (
    bytes.length >= 21 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const riffSize = bytes.readUInt32LE(4);
    const totalExpected = 8 + riffSize;
    if (riffSize < 12 || bytes.length < totalExpected) {
      return null;
    }

    let width = 0;
    let height = 0;
    let hasImagePayload = false;
    let offset = 12;
    let chunksVisited = 0;

    while (offset + 8 <= totalExpected && chunksVisited < 4096) {
      chunksVisited += 1;
      const fourcc = bytes.subarray(offset, offset + 4).toString('ascii');
      const chunkLen = bytes.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      const paddedEnd = dataStart + chunkLen + (chunkLen % 2);
      if (dataStart + chunkLen > totalExpected) {
        return null;
      }

      if (fourcc === 'VP8X' && chunkLen >= 10 && width === 0) {
        width = 1 + (bytes[dataStart + 4]! | (bytes[dataStart + 5]! << 8) | (bytes[dataStart + 6]! << 16));
        height = 1 + (bytes[dataStart + 7]! | (bytes[dataStart + 8]! << 8) | (bytes[dataStart + 9]! << 16));
      } else if (
        fourcc === 'VP8 ' &&
        chunkLen >= 10 &&
        (bytes[dataStart]! & 0x01) === 0 &&
        bytes[dataStart + 3] === 0x9d &&
        bytes[dataStart + 4] === 0x01 &&
        bytes[dataStart + 5] === 0x2a
      ) {
        if (width === 0) {
          width = bytes.readUInt16LE(dataStart + 6) & 0x3fff;
          height = bytes.readUInt16LE(dataStart + 8) & 0x3fff;
        }
        hasImagePayload = true;
      } else if (fourcc === 'VP8L' && chunkLen >= 6 && bytes[dataStart] === 0x2f) {
        const bits = bytes.readUInt32LE(dataStart + 1);
        const version = (bits >>> 29) & 0x07;
        if (version !== 0) return null;
        if (width === 0) {
          width = (bits & 0x3fff) + 1;
          height = ((bits >>> 14) & 0x3fff) + 1;
        }
        hasImagePayload = true;
      } else if (fourcc === 'ANMF' && chunkLen >= 24) {
        hasImagePayload = true;
      }

      offset = paddedEnd;
    }

    if (offset >= totalExpected && hasImagePayload && isValidBoundedDimensions(width, height)) {
      return { mime: 'image/webp', width, height };
    }
    return null;
  }

  // 4. GIF: GIF87a / GIF89a + color table + image descriptor + valid LZW sub-blocks + 0x3B trailer
  if (bytes.length >= 14) {
    const sig = bytes.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      const width = bytes.readUInt16LE(6);
      const height = bytes.readUInt16LE(8);
      if (!isValidBoundedDimensions(width, height)) return null;

      const packed = bytes[10]!;
      const hasGct = (packed & 0x80) !== 0;
      let offset = 13;
      if (hasGct) {
        const gctSize = 3 * (1 << ((packed & 0x07) + 1));
        offset += gctSize;
      }
      if (offset > bytes.length) return null;

      let seenImage = false;
      let seenTrailer = false;
      let blocksVisited = 0;

      const consumeSubBlocks = (): { readonly ok: boolean; readonly totalBytes: number } => {
        let totalBytes = 0;
        while (offset < bytes.length) {
          const subLen = bytes[offset]!;
          offset += 1;
          if (subLen === 0) return { ok: true, totalBytes };
          if (offset + subLen > bytes.length) return { ok: false, totalBytes: 0 };
          totalBytes += subLen;
          offset += subLen;
        }
        return { ok: false, totalBytes: 0 };
      };

      while (offset < bytes.length && blocksVisited < 8192) {
        blocksVisited += 1;
        const intro = bytes[offset]!;
        offset += 1;
        if (intro === 0x3b) {
          seenTrailer = true;
          break;
        }
        if (intro === 0x21) {
          if (offset >= bytes.length) return null;
          offset += 1;
          if (!consumeSubBlocks().ok) return null;
        } else if (intro === 0x2c) {
          if (offset + 9 > bytes.length) return null;
          const imgW = bytes.readUInt16LE(offset + 4);
          const imgH = bytes.readUInt16LE(offset + 6);
          const imgPacked = bytes[offset + 8]!;
          const hasLct = (imgPacked & 0x80) !== 0;
          if (!isValidBoundedDimensions(imgW, imgH) || (!hasGct && !hasLct)) return null;
          offset += 9;
          if (hasLct) {
            const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));
            offset += lctSize;
          }
          if (offset >= bytes.length) return null;
          const lzwMinCodeSize = bytes[offset]!;
          if (lzwMinCodeSize < 2 || lzwMinCodeSize > 11) return null;
          offset += 1;
          const lzwData = consumeSubBlocks();
          if (!lzwData.ok || lzwData.totalBytes <= 0) return null;
          seenImage = true;
        } else {
          return null;
        }
      }

      if (seenImage && seenTrailer) {
        return { mime: 'image/gif', width, height };
      }
      return null;
    }
  }

  // 5. AVIF: complete ISO BMFF boxes + valid `meta` (`hdlr=pict`, `pitm`, `iloc`, `infe=av01`, `ispe`, `av1C`) + AV1 OBU `mdat`
  if (bytes.length >= 24 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    let offset = 0;
    let hasAvifFtyp = false;
    let parsedMeta: { readonly width: number; readonly height: number } | null = null;
    let hasValidAv1Mdat = false;
    let boxesVisited = 0;

    while (offset < bytes.length && boxesVisited < 1024) {
      boxesVisited += 1;
      const hdr = parseIsoBmffBoxHeader(bytes, offset, bytes.length);
      if (!hdr) return null;

      if (offset === 0) {
        if (hdr.boxType !== 'ftyp' || hdr.boxSize < 16 || hdr.boxSize > 4096) return null;
        const majorBrand = bytes.subarray(8, 12).toString('ascii');
        if (majorBrand === 'avif' || majorBrand === 'avis') {
          hasAvifFtyp = true;
        } else {
          for (let pos = 16; pos + 4 <= hdr.boxSize; pos += 4) {
            const brand = bytes.subarray(pos, pos + 4).toString('ascii');
            if (brand === 'avif' || brand === 'avis') {
              hasAvifFtyp = true;
              break;
            }
          }
        }
        if (!hasAvifFtyp) return null;
      } else if (hdr.boxType === 'meta') {
        parsedMeta = parseAvifMetaBox(bytes, offset + hdr.headerSize, offset + hdr.boxSize);
        if (!parsedMeta) return null;
      } else if (hdr.boxType === 'mdat' && hdr.boxSize > hdr.headerSize) {
        const mdatPayload = bytes.subarray(offset + hdr.headerSize, offset + hdr.boxSize);
        if (validateAv1ObuStream(mdatPayload)) {
          hasValidAv1Mdat = true;
        }
      }

      offset += hdr.boxSize;
    }

    if (offset === bytes.length && hasAvifFtyp && parsedMeta && hasValidAv1Mdat) {
      return { mime: 'image/avif', width: parsedMeta.width, height: parsedMeta.height };
    }
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* R1-05: Canonical `realpath` Boundary Enforcement                           */
/* -------------------------------------------------------------------------- */

export function isPathInsideRoot(
  rootPath: string,
  targetPath: string,
  options?: { readonly allowEqual?: boolean },
): boolean {
  const normRoot = path.resolve(rootPath);
  const normTarget = path.resolve(targetPath);
  const cmpRoot = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const cmpTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  const rel = path.relative(cmpRoot, cmpTarget);
  if (rel === '') {
    return options?.allowEqual === true;
  }
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Resolves both `rootDir` and `candidatePath` via `fs.realpath` and guarantees the canonical
 * target resides strictly within `realRoot` (defeating symlinks and Windows directory junctions).
 *
 * Returns `null` when either `rootDir` or `candidatePath` does not exist;
 * throws `PathBoundaryViolationError` (403) when lexical or canonical path escapes `rootDir`.
 */
export async function resolveRealPathWithinRoot(
  rootDir: string,
  candidatePath: string,
  options?: { readonly requireFile?: boolean; readonly allowRootDir?: boolean },
): Promise<string | null> {
  if (candidatePath.includes('\0') || rootDir.includes('\0')) {
    throw new PathBoundaryViolationError('路径包含非法空字节，已拒绝访问。');
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isPathInsideRoot(resolvedRoot, resolvedCandidate, { allowEqual: options?.allowRootDir === true })) {
    throw new PathBoundaryViolationError('目标路径超出允许根目录边界，已拒绝访问。');
  }

  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }

  let realTarget: string;
  try {
    realTarget = await realpath(resolvedCandidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }

  if (!isPathInsideRoot(realRoot, realTarget, { allowEqual: options?.allowRootDir === true })) {
    throw new PathBoundaryViolationError(
      '检测到符号链接或目录联接（Junction）逃逸出受控目录边界，已拒绝读取。',
    );
  }

  if (options?.requireFile !== false) {
    const st = await stat(realTarget);
    if (!st.isFile()) {
      throw new PathBoundaryViolationError('目标不是普通文件，已拒绝读取。');
    }
  }

  return realTarget;
}

interface NonFollowingNodeStamp {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly ctimeNs: bigint;
  readonly mtimeNs: bigint;
}

async function captureNonFollowingChainStamps(
  realRoot: string,
  relSegments: readonly string[],
): Promise<{ readonly dirStamps: readonly NonFollowingNodeStamp[]; readonly leafStat: BigIntStats }> {
  const dirStamps: NonFollowingNodeStamp[] = [];

  const checkDir = async (dirPath: string): Promise<void> => {
    let st: BigIntStats;
    try {
      st = await lstat(dirPath, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new PathBoundaryViolationError('文件读取期间目录结构发生并发移除或替换，已拒绝读取。');
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new PathBoundaryViolationError(
        '检测到路径组件包含符号链接或目录联接（Junction），已拒绝读取。',
      );
    }
    dirStamps.push({
      path: dirPath,
      dev: st.dev,
      ino: st.ino,
      ctimeNs: st.ctimeNs,
      mtimeNs: st.mtimeNs,
    });
  };

  await checkDir(realRoot);
  let curPath = realRoot;
  for (let i = 0; i < relSegments.length - 1; i += 1) {
    curPath = path.join(curPath, relSegments[i]!);
    await checkDir(curPath);
  }

  const leafPath = path.join(curPath, relSegments[relSegments.length - 1]!);
  let leafStat: BigIntStats;
  try {
    leafStat = await lstat(leafPath, { bigint: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new PathBoundaryViolationError('文件读取期间目标路径被移除或替换，已拒绝读取。');
    }
    throw err;
  }
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    throw new PathBoundaryViolationError(
      '目标文件为符号链接、重解析点或非常规文件，已拒绝读取。',
    );
  }

  return { dirStamps, leafStat };
}

/**
 * R1-05: Opens the target via a single `FileHandle` (with `O_NOFOLLOW` where supported),
 * verifies canonical membership directly from the open descriptor (`/proc/self/fd/<fd>` on Linux)
 * AND enforces a two-pass non-following `lstat` directory-chain `(dev, ino, ctimeNs, mtimeNs)`
 * stability sandwich pinned to `(handleStat.dev, handleStat.ino)` while the handle remains open
 * (defeating both leaf swaps AND parent-directory junction flip-flop races on Windows/POSIX).
 */
export class FileSizeLimitExceededError extends Error {
  readonly code = 'E_FILE_SIZE_LIMIT_EXCEEDED' as const;
  readonly status = 413;
  readonly maxBytes: number;
  readonly actualBytes: number;

  constructor(maxBytes: number, actualBytes: number, message?: string) {
    super(
      message ??
        `文件大小（${actualBytes} bytes）超出允许读取上限（${maxBytes} bytes），已拒绝读入内存。`,
    );
    this.name = 'FileSizeLimitExceededError';
    this.maxBytes = maxBytes;
    this.actualBytes = actualBytes;
  }
}

export class FileExtensionNotAllowedError extends Error {
  readonly code = 'E_FILE_EXTENSION_NOT_ALLOWED' as const;
  readonly status = 415;

  constructor(message: string) {
    super(message);
    this.name = 'FileExtensionNotAllowedError';
  }
}

export async function readFileWithinRealRoot(
  rootDir: string,
  candidatePath: string,
  options?: {
    /** Optional deterministic test hook invoked immediately after `open()` before verification. */
    readonly onAfterOpen?: () => Promise<void>;
    /** Optional deterministic test hook invoked between Pass A and Pass B of non-following chain verification. */
    readonly onBetweenVerifyPasses?: () => Promise<void>;
    readVerified?: (handle: import("node:fs/promises").FileHandle, size: bigint) => Promise<Buffer>;
    /** R2-17: Optional hard byte ceiling enforced on open handle stat AND bounded chunked read before full buffering. */
    readonly maxBytes?: number;
    /** R2-17: Optional allowlist of lowercase file extensions (e.g. `['.png', '.json']`) checked BEFORE opening handle. */
    readonly allowedExtensions?: readonly string[];
  },
): Promise<{ readonly bytes: Buffer; readonly realPath: string } | null> {
  if (candidatePath.includes('\0') || rootDir.includes('\0')) {
    throw new PathBoundaryViolationError('路径包含非法空字节，已拒绝访问。');
  }

  if (options?.allowedExtensions && options.allowedExtensions.length > 0) {
    const ext = path.extname(candidatePath).toLowerCase();
    const allowedSet = new Set(options.allowedExtensions.map((e) => e.toLowerCase()));
    if (!allowedSet.has(ext)) {
      throw new FileExtensionNotAllowedError(
        `不支持的文件格式「${ext || '(无后缀)'}」，仅允许 ${options.allowedExtensions.join(' / ')} 文件。`,
      );
    }
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isPathInsideRoot(resolvedRoot, resolvedCandidate, { allowEqual: false })) {
    throw new PathBoundaryViolationError('目标路径超出允许根目录边界，已拒绝访问。');
  }

  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }

  // Enforce non-reparse relative traversal from `realRoot` (rejecting any symlink/junction along `candidatePath`!)
  const relFromCandidateRoot = path.relative(resolvedRoot, resolvedCandidate);
  const relSegments = relFromCandidateRoot.split(path.sep).filter((seg) => seg.length > 0);
  if (
    relSegments.length === 0 ||
    relSegments.some((seg) => seg === '.' || seg === '..')
  ) {
    throw new PathBoundaryViolationError('目标相对路径非法，已拒绝访问。');
  }

  // Pre-open non-following check: reject symlinks/junctions on any segment of `resolvedCandidate`
  let walkCheck = resolvedRoot;
  for (let i = 0; i < relSegments.length; i += 1) {
    walkCheck = path.join(walkCheck, relSegments[i]!);
    let st: Stats;
    try {
      st = await lstat(walkCheck);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new PathBoundaryViolationError(
        '检测到符号链接或目录联接（Junction）逃逸出受控目录边界，已拒绝读取。',
      );
    }
    if (i < relSegments.length - 1 && !st.isDirectory()) {
      return null;
    }
    if (i === relSegments.length - 1 && !st.isFile()) {
      throw new PathBoundaryViolationError('目标不是普通文件，已拒绝读取。');
    }
  }

  const expectedCanonicalTarget = path.join(realRoot, ...relSegments);
  if (!isPathInsideRoot(realRoot, expectedCanonicalTarget, { allowEqual: false })) {
    throw new PathBoundaryViolationError('目标路径超出允许根目录边界，已拒绝访问。');
  }

  const openFlags =
    fsConstants.O_RDONLY |
    (typeof (fsConstants as Record<string, number>).O_NOFOLLOW === 'number'
      ? (fsConstants as Record<string, number>).O_NOFOLLOW!
      : 0);

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(expectedCanonicalTarget, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new PathBoundaryViolationError('检测到符号链接打开拦截（O_NOFOLLOW），已拒绝读取。');
    }
    throw err;
  }

  try {
    if (options?.onAfterOpen) {
      await options.onAfterOpen();
    }

    const handleStat = await handle.stat({ bigint: true });
    if (!handleStat.isFile()) {
      throw new PathBoundaryViolationError('目标不是普通文件，已拒绝读取。');
    }
    if (options?.maxBytes !== undefined && handleStat.size > BigInt(options.maxBytes)) {
      throw new FileSizeLimitExceededError(options.maxBytes, Number(handleStat.size));
    }

    // 1. Direct kernel fd-to-realpath check where `/proc/self/fd/<fd>` exists (Linux)
    if (process.platform === 'linux') {
      const fdCanonicalPath = await realpath(`/proc/self/fd/${handle.fd}`);
      if (!isPathInsideRoot(realRoot, fdCanonicalPath, { allowEqual: false })) {
        throw new PathBoundaryViolationError(
          '句柄内核最终路径超出受控根目录边界，已拒绝读取。',
        );
      }
    }

    // 2. Pass A: Non-following `lstat` walk from `realRoot` down to leaf + `(dev, ino)` match with open `handle`
    const passA = await captureNonFollowingChainStamps(realRoot, relSegments);
    if (passA.leafStat.dev !== handleStat.dev || passA.leafStat.ino !== handleStat.ino) {
      throw new PathBoundaryViolationError(
        '检测到文件打开期间目标对象发生并发替换（dev/ino 不一致），已拒绝读取。',
      );
    }

    if (options?.onBetweenVerifyPasses) {
      await options.onBetweenVerifyPasses();
    }

    // 3. Pass B: Re-verify `resolvedRoot` realpath AND every directory's unforgeable `(dev, ino, ctimeNs, mtimeNs)`
    // + leaf `(dev, ino)` while `handle` remains pinned open (defeating parent-directory flip-flop races)!
    const currentRealRoot = await realpath(resolvedRoot);
    if (
      (process.platform === 'win32'
        ? currentRealRoot.toLowerCase() !== realRoot.toLowerCase()
        : currentRealRoot !== realRoot) ||
      !isPathInsideRoot(currentRealRoot, expectedCanonicalTarget, { allowEqual: false })
    ) {
      throw new PathBoundaryViolationError(
        '检测到文件打开期间受控根目录发生并发重绑定，已拒绝读取。',
      );
    }

    const passB = await captureNonFollowingChainStamps(realRoot, relSegments);
    if (
      passB.leafStat.dev !== handleStat.dev ||
      passB.leafStat.ino !== handleStat.ino ||
      passB.dirStamps.length !== passA.dirStamps.length
    ) {
      throw new PathBoundaryViolationError(
        '检测到文件核验期间目标对象发生并发替换（dev/ino 不一致），已拒绝读取。',
      );
    }
    for (let i = 0; i < passA.dirStamps.length; i += 1) {
      const a = passA.dirStamps[i]!;
      const b = passB.dirStamps[i]!;
      if (
        a.dev !== b.dev ||
        a.ino !== b.ino ||
        a.ctimeNs !== b.ctimeNs ||
        a.mtimeNs !== b.mtimeNs
      ) {
        throw new PathBoundaryViolationError(
          '检测到文件核验期间父级目录发生并发重命名或联接切换，已拒绝读取。',
        );
      }
    }

    let bytes: Buffer;
    if (options?.readVerified) bytes = await options.readVerified(handle, handleStat.size);
    else if (options?.maxBytes !== undefined) {
      const cap = Math.max(0, Math.trunc(options.maxBytes));
      const chunks: Buffer[] = [];
      let totalRead = 0;
      const chunkBuf = Buffer.alloc(Math.min(64 * 1024, Math.max(1, cap + 1)));
      while (true) {
        const remainingPlusOne = cap - totalRead + 1;
        const toRead = Math.min(chunkBuf.length, remainingPlusOne);
        const { bytesRead } = await handle.read(chunkBuf, 0, toRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
        if (totalRead > cap) {
          throw new FileSizeLimitExceededError(cap, totalRead);
        }
        chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      }
      bytes = Buffer.concat(chunks);
    } else {
      bytes = await handle.readFile();
    }
    return { bytes, realPath: expectedCanonicalTarget };
  } finally {
    await handle.close().catch(() => {});
  }
}

export interface WriteFileWithinRealRootParams {
  readonly rootDir: string;
  readonly targetPath: string;
  readonly data: Buffer | string;
  readonly encoding?: BufferEncoding;
  readonly createMissingDirs?: boolean;
}

/**
 * R2-02 & R2-09: Verifies `rootDir`, every intermediate parent directory segment, and the leaf
 * target against symlinks / Windows directory junctions BEFORE any write, stages bytes into an
 * exclusive (`O_CREAT | O_EXCL`) same-directory temporary file, re-verifies the non-following
 * parent chain and leaf target, and atomically replaces the destination.
 */
export async function writeFileAtomicallyWithinRealRoot(
  params: WriteFileWithinRealRootParams,
): Promise<{ readonly canonicalPath: string; readonly realRoot: string }> {
  const { rootDir, targetPath, data, encoding, createMissingDirs = true } = params;
  if (rootDir.includes('\0') || targetPath.includes('\0')) {
    throw new PathBoundaryViolationError('路径包含非法空字节，已拒绝写入。');
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isPathInsideRoot(resolvedRoot, resolvedTarget, { allowEqual: false })) {
    throw new PathBoundaryViolationError('目标写入路径超出可信根目录边界，已拒绝写入。');
  }

  const relFromRoot = path.relative(resolvedRoot, resolvedTarget);
  const relSegments = relFromRoot.split(path.sep).filter((seg) => seg.length > 0);
  if (relSegments.length === 0 || relSegments.some((seg) => seg === '.' || seg === '..')) {
    throw new PathBoundaryViolationError('目标相对路径非法，已拒绝写入。');
  }

  // Ensure rootDir exists and is NOT itself a symlink/junction
  let rootLstat: Stats | null = null;
  try {
    rootLstat = await lstat(resolvedRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') throw err;
  }
  if (!rootLstat) {
    if (!createMissingDirs) {
      throw new PathBoundaryViolationError('可信根目录不存在，已拒绝写入。');
    }
    await mkdir(resolvedRoot, { recursive: true });
    rootLstat = await lstat(resolvedRoot);
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new PathBoundaryViolationError(
      '检测到受控根目录自身为符号链接或目录联接（Junction），已拒绝写入。',
    );
  }
  const realRoot = await realpath(resolvedRoot);

  const verifyOrCreateDirChain = async (allowCreate: boolean): Promise<string> => {
    let cur = realRoot;
    for (let i = 0; i < relSegments.length - 1; i += 1) {
      cur = path.join(cur, relSegments[i]!);
      let st: Stats | null = null;
      try {
        st = await lstat(cur);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') throw err;
      }
      if (!st) {
        if (!allowCreate) {
          throw new PathBoundaryViolationError('写入核验期间父级目录被移除，已拒绝写入。');
        }
        await mkdir(cur);
        st = await lstat(cur);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new PathBoundaryViolationError(
          '检测到写入父路径包含符号链接或目录联接（Junction），已拒绝写入。',
        );
      }
      const realCur = await realpath(cur);
      if (!isPathInsideRoot(realRoot, realCur, { allowEqual: true })) {
        throw new PathBoundaryViolationError('父级目录规范路径超出受控根目录边界，已拒绝写入。');
      }
    }
    return cur;
  };

  const assertLeafNotSymlink = async (destPath: string): Promise<void> => {
    try {
      const destStat = await lstat(destPath);
      if (destStat.isSymbolicLink() || !destStat.isFile()) {
        throw new PathBoundaryViolationError(
          '目标文件为符号链接、重解析点或非常规文件，已拒绝写入。',
        );
      }
    } catch (err) {
      if (err instanceof PathBoundaryViolationError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') throw err;
    }
  };

  const canonicalParentDir = await verifyOrCreateDirChain(createMissingDirs);
  const leafName = relSegments[relSegments.length - 1]!;
  const canonicalDest = path.join(canonicalParentDir, leafName);
  if (!isPathInsideRoot(realRoot, canonicalDest, { allowEqual: false })) {
    throw new PathBoundaryViolationError('目标文件规范路径超出受控根目录边界，已拒绝写入。');
  }
  await assertLeafNotSymlink(canonicalDest);

  const payloadBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, encoding ?? 'utf8');
  const tempPath = path.join(
    canonicalParentDir,
    `.${leafName}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
  );
  const exclFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof (fsConstants as Record<string, number>).O_NOFOLLOW === 'number'
      ? (fsConstants as Record<string, number>).O_NOFOLLOW!
      : 0);

  let tempCreated = false;
  try {
    const fh = await open(tempPath, exclFlags, 0o600);
    tempCreated = true;
    try {
      await fh.writeFile(payloadBuf);
      await fh.sync().catch(() => {});
    } finally {
      await fh.close();
    }

    // Re-verify parent chain and destination leaf right before atomic replacement
    const recheckedParent = await verifyOrCreateDirChain(false);
    const recheckedDest = path.join(recheckedParent, leafName);
    await assertLeafNotSymlink(recheckedDest);
    await rename(tempPath, recheckedDest);
    tempCreated = false;
    return { canonicalPath: recheckedDest, realRoot };
  } catch (err) {
    if (tempCreated) {
      await rm(tempPath, { force: true }).catch(() => {});
    }
    throw err;
  }
}

/* -------------------------------------------------------------------------- */
/* R1-17 & R1-18: Per-Path Commit Lock + Transactional `.bak` Atomic Replace  */
/* -------------------------------------------------------------------------- */

/** Coordinate DSH and MCP processes. Never follow a junction or unlink a successor's lock. */
export async function withCrossProcessFileLock<T>(
  realRootDir: string,
  lockFilePath: string,
  fn: () => Promise<T>,
  { timeoutMs = 3_000, staleMs = 30_000 }: { timeoutMs?: number; staleMs?: number } = {},
): Promise<T> {
  const root = path.resolve(realRootDir);
  const target = path.resolve(lockFilePath);
  if (!isPathInsideRoot(root, target)) {
    throw new PathBoundaryViolationError('锁文件超出共享根目录边界。');
  }

  await mkdir(root, { recursive: true });
  const canonicalRoot = await realpath(root);
  const segments = path.relative(root, target).split(path.sep);
  const leaf = segments.pop()!;
  const parents = new Map<string, DirectoryIdentity>();
  const verifyParent = async (create = false) => {
    let dir = root;
    let canonical = canonicalRoot;
    for (const segment of ['', ...segments]) {
      dir = path.join(dir, segment);
      canonical = path.join(canonical, segment);
      if (create && segment) {
        await mkdir(dir).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'EEXIST') throw err;
        });
      }
      const st = await lstat(dir, { bigint: true });
      const pinned = parents.get(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || (pinned && !sameIdentity(pinned, st)) ||
          path.relative(canonical, await realpath(dir)) !== '') {
        throw new PathBoundaryViolationError('锁目录身份已变化或包含符号链接、目录联接。');
      }
      parents.set(dir, st);
    }
    return path.join(canonical, leaf);
  };
  const lock = await verifyParent(true);
  const inspectLock = async () => {
    await verifyParent();
    const st = await lstat(lock, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (st && (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n)) {
      throw new PathBoundaryViolationError('锁文件是链接或非常规文件。');
    }
    return st;
  };
  const removeOwned = async (owner: DirectoryIdentity) => {
    for (let attempt = 0; ; attempt++) {
      const entry = await inspectLock();
      if (!entry || !sameIdentity(owner, entry)) return;
      try {
        await unlink(lock);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return;
        if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY')) throw err;
        await delay(10 * (attempt + 1));
      }
    }
  };

  const deadline = Date.now() + timeoutMs;
  const expired = (entry: BigIntStats) => Date.now() - Number(entry.mtimeMs) > staleMs;
  const reapStale = async (observed: BigIntStats) => {
    // Serialize competing reapers so a late unlink cannot remove a newly acquired lock.
    return withCrossProcessFileLock(root, target + '.reap', async () => {
      const entry = await inspectLock();
      if (!entry || !sameIdentity(observed, entry) || !expired(entry)) return;
      const data = await readFileWithinRealRoot(root, target, { maxBytes: 1024 });
      if (!data) return;
      let pid: number | undefined;
      try {
        pid = JSON.parse(data.bytes.toString('utf8'))?.pid;
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err; // Crash before metadata was fully written.
      }
      if (pid && Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
        try {
          process.kill(pid, 0); // Long imports can exceed the stale TTL.
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return;
        }
      }
      await removeOwned(entry);
    }, { timeoutMs: Math.max(0, deadline - Date.now()), staleMs });
  };

  let handle: FileHandle;
  let wait = 10;
  for (;;) {
    try {
      handle = await open(lock, 'wx', 0o600);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY') throw err;
      const entry = await inspectLock();
      if (entry && expired(entry)) await reapStale(entry);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('共享资产写锁等待超时，请稍后重试。');
      await delay(Math.min(wait, remaining));
      wait = Math.min(100, wait * 2);
      await verifyParent();
    }
  }

  let owner: BigIntStats | undefined;
  try {
    owner = await handle.stat({ bigint: true });
    const entry = await inspectLock();
    if (!entry || !sameIdentity(owner, entry)) {
      throw new PathBoundaryViolationError('锁文件身份已变化，已拒绝写入。');
    }
    await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    return await fn();
  } finally {
    await handle.close();
    if (owner) await removeOwned(owner);
  }
}

const activeFileCommitLocks = new Map<string, Promise<void>>();
const heldCommitLockKeys = new AsyncLocalStorage<ReadonlySet<string>>();

function normalizeLockKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function withFileCommitLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = normalizeLockKey(targetPath);
  const currentHeld = heldCommitLockKeys.getStore();
  if (currentHeld?.has(key)) {
    // Re-entrant call within the same async execution context already owning `key`:
    // execute directly under the outer lock instead of waiting on `prev` (which would self-deadlock!).
    return await fn();
  }

  const prev = activeFileCommitLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  activeFileCommitLocks.set(key, chained);

  await prev;
  const nextHeld = new Set(currentHeld);
  nextHeld.add(key);
  try {
    return await heldCommitLockKeys.run(nextHeld, fn);
  } finally {
    release();
    if (activeFileCommitLocks.get(key) === chained) {
      activeFileCommitLocks.delete(key);
    }
  }
}

/**
 * R1-17 P1: Serializes read-and-pin verification against concurrent `atomicReplaceFileWithBackup`
 * commits on the same target weight path so pinning never observes a transient rename window.
 */
export function runWithWeightCommitLock<T>(targetPath: string, fn: () => Promise<T>): Promise<T> {
  return withFileCommitLock(targetPath, fn);
}

export interface AtomicReplaceFsOps {
  readonly access?: (p: string) => Promise<void>;
  readonly rename?: (oldPath: string, newPath: string) => Promise<void>;
  readonly unlink?: (p: string) => Promise<void>;
  /** Invoked inside the same per-path commit lock immediately after `partPath -> finalPath` succeeds. */
  readonly onCommitted?: () => void | Promise<void>;
}

/**
 * Replaces `finalPath` with verified `partPath` transactionally using a `.bak` backup:
 * - Never calls `unlink(finalPath)` prior to successful commit
 * - If `finalPath` already exists: renames `finalPath -> backupPath`, then `partPath -> finalPath`
 * - If replacing fails, restores `backupPath -> finalPath` so the pre-existing working model is preserved intact
 */
export async function atomicReplaceFileWithBackup(
  partPath: string,
  finalPath: string,
  ops?: AtomicReplaceFsOps,
): Promise<void> {
  const accessFn = ops?.access ?? ((p: string) => access(p));
  const renameFn = ops?.rename ?? ((a: string, b: string) => rename(a, b));
  const unlinkFn = ops?.unlink ?? ((p: string) => unlink(p));

  await withFileCommitLock(finalPath, async () => {
    let targetExists = false;
    try {
      await accessFn(finalPath);
      targetExists = true;
    } catch {
      targetExists = false;
    }

    if (!targetExists) {
      await renameFn(partPath, finalPath);
      if (ops?.onCommitted) await ops.onCommitted();
      return;
    }

    const backupPath = `${finalPath}.bak.${randomBytes(6).toString('hex')}`;
    // Step 1: move existing weight safely aside to .bak (if this fails, original finalPath is untouched!)
    await renameFn(finalPath, backupPath);

    // Step 2: move verified .part into finalPath; rollback from .bak if anything fails
    try {
      await renameFn(partPath, finalPath);
    } catch (replaceErr) {
      try {
        await renameFn(backupPath, finalPath);
      } catch (rollbackErr) {
        throw new Error(
          `模型替换失败且恢复备份失败（备份仍保留于 ${backupPath}）：${replaceErr instanceof Error ? replaceErr.message : String(replaceErr)} / ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
        );
      }
      throw replaceErr;
    }

    if (ops?.onCommitted) {
      await ops.onCommitted();
    }

    // Step 3: replacement succeeded; clean up .bak backup
    await unlinkFn(backupPath).catch(() => {});
  });
}

/* -------------------------------------------------------------------------- */
/* R1-17 P1: Shared Installed Weight Registry Across All Install Entrypoints  */
/* -------------------------------------------------------------------------- */

export interface CommittedWeightRecord {
  readonly normalizedPath: string;
  readonly absolutePath: string;
  readonly sha256: string;
  readonly ownerId: string;
  readonly source: 'trainer_hub' | 'lora_hub' | 'bootstrap_provisioner';
  readonly committedAt: string;
}

export type WeightCommittedListener = (record: CommittedWeightRecord) => void;

const sharedCommittedWeights = new Map<string, CommittedWeightRecord>();
const weightCommittedListeners = new Set<WeightCommittedListener>();

export function normalizeWeightPathKey(filePath: string): string {
  return normalizeLockKey(filePath);
}

export function recordCommittedWeightFile(params: {
  readonly absolutePath: string;
  readonly sha256: string;
  readonly ownerId: string;
  readonly source: 'trainer_hub' | 'lora_hub' | 'bootstrap_provisioner';
  readonly committedAt?: string;
}): CommittedWeightRecord {
  const normalizedPath = normalizeWeightPathKey(params.absolutePath);
  const record: CommittedWeightRecord = {
    normalizedPath,
    absolutePath: path.resolve(params.absolutePath),
    sha256: params.sha256.trim().toLowerCase(),
    ownerId: params.ownerId,
    source: params.source,
    committedAt: params.committedAt ?? new Date().toISOString(),
  };
  sharedCommittedWeights.set(normalizedPath, record);
  for (const listener of weightCommittedListeners) {
    try {
      listener(record);
    } catch {
      // ignore listener errors
    }
  }
  return record;
}

export function getCommittedWeightRecord(filePath: string): CommittedWeightRecord | undefined {
  return sharedCommittedWeights.get(normalizeWeightPathKey(filePath));
}

export function subscribeCommittedWeights(listener: WeightCommittedListener): () => void {
  weightCommittedListeners.add(listener);
  return () => {
    weightCommittedListeners.delete(listener);
  };
}

export interface PinImmutableFileFsOps {
  readonly chmod?: (handle: FileHandle, mode: number) => Promise<void>;
  readonly lstat?: (targetPath: string, opts: { bigint: true }) => Promise<BigIntStats>;
  readonly stat?: (targetPath: string, opts: { bigint: true }) => Promise<BigIntStats>;
  /** Optional deterministic hook invoked right before opening temp files inside `pinnedDir`. */
  readonly onBeforeTempCreate?: (pinnedDir: string) => Promise<void>;
  /** Optional deterministic hook invoked right before atomic `rename(tempPart -> target)`. */
  readonly onBeforePublishRename?: (pinnedDir: string, tempPartPath: string) => Promise<void>;
}

function isReadOnlyStatMode(mode: bigint | number): boolean {
  return (Number(mode) & 0o222) === 0;
}

type DirectoryIdentity = Pick<BigIntStats, 'dev' | 'ino'>;

function sameIdentity(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

// Hold native directory handles without write/delete sharing from the volume down.
// Pin each component before inspecting its attributes or creating its child.
// Compiles `DirectoryPin` once per pooled worker process and explicitly disposes every
// SafeFileHandle on `release` before acknowledging so temp-dir cleanup never hits ENOTEMPTY.
const windowsPinWorkerScript = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class DirectoryPin {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern SafeFileHandle CreateFileW(string path, uint access, uint sharing,
    System.IntPtr security, uint disposition, uint flags, System.IntPtr template);
}
"@
$held = [Collections.Generic.List[Microsoft.Win32.SafeHandles.SafeFileHandle]]::new()
function Release-Held {
  for ($i = $held.Count - 1; $i -ge 0; $i--) {
    try { $held[$i].Dispose() } catch {}
  }
  $held.Clear()
}
function Hold-Directory([string]$name) {
  # FILE_READ_ATTRIBUTES, FILE_SHARE_READ, OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT
  $h = [DirectoryPin]::CreateFileW($name, 128, 1, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
  if ($h.IsInvalid) { throw 'Directory pin failed' }
  $held.Add($h)
  $attributes = [IO.File]::GetAttributes($name)
  if (!$attributes.HasFlag([IO.FileAttributes]::Directory) -or
      $attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { throw 'Invalid directory' }
}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
[Console]::WriteLine('ready')
[Console]::Out.Flush()
$currentParent = $null
while ($true) {
  $cmd = [Console]::ReadLine()
  if ($null -eq $cmd -or $cmd -eq 'quit') {
    Release-Held
    break
  }
  if ($cmd.StartsWith('hold ')) {
    Release-Held
    $currentParent = $null
    try {
      $b64 = $cmd.Substring(5)
      $parentPath = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b64))
      $chain = [Collections.Generic.Stack[string]]::new()
      $cur = [IO.DirectoryInfo]::new($parentPath)
      while ($cur.Parent) {
        $chain.Push($cur.FullName)
        $cur = $cur.Parent
      }
      foreach ($name in $chain) { Hold-Directory $name }
      $currentParent = $parentPath
      [Console]::WriteLine('parent')
    } catch {
      Release-Held
      [Console]::WriteLine('err')
    }
    [Console]::Out.Flush()
    continue
  }
  if ($cmd -eq 'bind') {
    try {
      if ([string]::IsNullOrEmpty($currentParent)) { throw 'No held parent' }
      $dir = [IO.Path]::Combine($currentParent, '_pinned')
      if (![IO.Directory]::Exists($dir)) {
        $acl = New-Object Security.AccessControl.DirectorySecurity
        $acl.SetOwner($sid)
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
          $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        [IO.Directory]::CreateDirectory($dir, $acl) | Out-Null
      }
      Hold-Directory $dir
      $acl = [IO.Directory]::GetAccessControl($dir)
      $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
      if ($null -eq $descriptor.DiscretionaryAcl) { throw 'Null DACL' }
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'Untrusted owner' }
      foreach ($ace in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($ace.AccessControlType -eq 'Allow' -and $ace.IdentityReference.Value -notin $trusted -and
            (([int]$ace.FileSystemRights -band 0x500D0156) -ne 0)) { throw 'Untrusted write ACE' }
      }
      [Console]::WriteLine('bound')
    } catch {
      Release-Held
      $currentParent = $null
      [Console]::WriteLine('err')
    }
    [Console]::Out.Flush()
    continue
  }
  if ($cmd -eq 'release') {
    Release-Held
    $currentParent = $null
    [Console]::WriteLine('released')
    [Console]::Out.Flush()
    continue
  }
}
`;

interface WindowsPinWorker {
  readonly child: ReturnType<typeof spawn>;
  readonly lines: ReturnType<typeof createInterface>;
  readonly reader: AsyncIterator<string>;
  readonly closed: Promise<void>;
  dead: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const MAX_IDLE_WIN_PIN_WORKERS = 2;
const WIN_PIN_WORKER_IDLE_MS = 4_000;
const idleWindowsPinWorkers: WindowsPinWorker[] = [];
const allWindowsPinWorkers = new Set<WindowsPinWorker>();
let winPinExitHookRegistered = false;

function setStreamUnref(stream: unknown, unref: boolean): void {
  const s = stream as { unref?: () => void; ref?: () => void } | null | undefined;
  if (!s) return;
  if (unref) s.unref?.();
  else s.ref?.();
}

function setWindowsPinWorkerIdle(worker: WindowsPinWorker, idle: boolean): void {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  if (idle) {
    worker.child.unref?.();
    setStreamUnref(worker.child.stdin, true);
    setStreamUnref(worker.child.stdout, true);
    setStreamUnref(worker.child.stderr, true);
    worker.idleTimer = setTimeout(() => {
      const idx = idleWindowsPinWorkers.indexOf(worker);
      if (idx >= 0) idleWindowsPinWorkers.splice(idx, 1);
      void destroyWindowsPinWorker(worker);
    }, WIN_PIN_WORKER_IDLE_MS);
    worker.idleTimer.unref?.();
  } else {
    worker.child.ref?.();
    setStreamUnref(worker.child.stdin, false);
    setStreamUnref(worker.child.stdout, false);
    setStreamUnref(worker.child.stderr, false);
  }
}

async function destroyWindowsPinWorker(worker: WindowsPinWorker): Promise<void> {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  const idx = idleWindowsPinWorkers.indexOf(worker);
  if (idx >= 0) idleWindowsPinWorkers.splice(idx, 1);
  allWindowsPinWorkers.delete(worker);
  if (!worker.dead) {
    worker.dead = true;
    try {
      worker.child.stdin?.end('quit\n');
    } catch {
      // ignore broken pipe
    }
    try {
      worker.child.kill();
    } catch {
      // ignore already exited
    }
  }
  await worker.closed;
  worker.lines.close();
}

function registerWinPinExitHooks(): void {
  if (winPinExitHookRegistered) return;
  winPinExitHookRegistered = true;
  const killAllSync = (): void => {
    for (const w of [...allWindowsPinWorkers]) {
      if (w.idleTimer) {
        clearTimeout(w.idleTimer);
        w.idleTimer = null;
      }
      w.dead = true;
      try {
        w.child.kill();
      } catch {
        // ignore
      }
    }
    idleWindowsPinWorkers.length = 0;
    allWindowsPinWorkers.clear();
  };
  process.once('beforeExit', killAllSync);
  process.once('exit', killAllSync);
}

async function acquireWindowsPinWorker(): Promise<WindowsPinWorker> {
  registerWinPinExitHooks();
  while (idleWindowsPinWorkers.length > 0) {
    const candidate = idleWindowsPinWorkers.pop()!;
    if (!candidate.dead && candidate.child.exitCode === null && !candidate.child.killed) {
      setWindowsPinWorkerIdle(candidate, false);
      return candidate;
    }
    await destroyWindowsPinWorker(candidate);
  }

  const child = spawn(
    path.win32.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsPinWorkerScript, 'utf16le').toString('base64')],
    {
      env: { ...process.env },
      cwd: process.env.SystemRoot!,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const worker: WindowsPinWorker = {
    child,
    lines,
    reader: lines[Symbol.asyncIterator](),
    closed,
    dead: false,
    idleTimer: null,
  };
  allWindowsPinWorkers.add(worker);
  child.once('close', () => {
    worker.dead = true;
    allWindowsPinWorkers.delete(worker);
    const idx = idleWindowsPinWorkers.indexOf(worker);
    if (idx >= 0) idleWindowsPinWorkers.splice(idx, 1);
  });
  child.once('error', () => {
    worker.dead = true;
    lines.close();
  });

  const readyLine = await worker.reader.next();
  if (readyLine.done || readyLine.value !== 'ready') {
    await destroyWindowsPinWorker(worker);
    throw new Error('无法初始化 Windows 目录固化助手。');
  }
  return worker;
}

async function withControlledPinDirectory<T>(
  parent: string,
  parentIdentity: DirectoryIdentity,
  verifyParent: () => Promise<void>,
  run: (dir: string) => Promise<T>,
): Promise<T> {
  if (process.platform === 'win32') {
    const worker = await acquireWindowsPinWorker();
    let workerHealthy = false;
    try {
      const sendReleaseAndCheckHealthy = async (): Promise<boolean> => {
        try {
          worker.child.stdin!.write('release\n');
          const relResp = await worker.reader.next();
          return !relResp.done && relResp.value === 'released';
        } catch {
          return false;
        }
      };

      const encodedParent = Buffer.from(parent, 'utf16le').toString('base64');
      worker.child.stdin!.write(`hold ${encodedParent}\n`);
      const parentResp = await worker.reader.next();
      if (parentResp.done || parentResp.value !== 'parent') {
        if (!parentResp.done && parentResp.value === 'err') {
          workerHealthy = true;
        }
        throw new Error('无法固定权重父目录。');
      }
      try {
        await verifyParent();
      } catch (verifyErr) {
        workerHealthy = await sendReleaseAndCheckHealthy();
        throw verifyErr;
      }
      worker.child.stdin!.write('bind\n');
      const boundResp = await worker.reader.next();
      if (boundResp.done || boundResp.value !== 'bound') {
        if (!boundResp.done && boundResp.value === 'err') {
          workerHealthy = true;
        }
        throw new Error('固化目录必须由宿主独占写入。');
      }
      try {
        const result = await run(path.join(parent, '_pinned'));
        workerHealthy = await sendReleaseAndCheckHealthy();
        return result;
      } catch (runErr) {
        workerHealthy = await sendReleaseAndCheckHealthy();
        throw runErr;
      }
    } finally {
      if (
        workerHealthy &&
        !worker.dead &&
        worker.child.exitCode === null &&
        idleWindowsPinWorkers.length < MAX_IDLE_WIN_PIN_WORKERS
      ) {
        setWindowsPinWorkerIdle(worker, true);
        idleWindowsPinWorkers.push(worker);
      } else {
        await destroyWindowsPinWorker(worker);
      }
    }
  }

  if (process.platform !== 'linux') throw new Error('当前平台无法安全固定权重目录。');
  const flags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
  const parentFd = await open(parent, flags);
  try {
    if (!sameIdentity(await parentFd.stat({ bigint: true }), parentIdentity)) {
      throw new PathBoundaryViolationError('固化父目录身份已变化。');
    }
    await verifyParent();
    const scoped = `/proc/self/fd/${parentFd.fd}/_pinned`;
    await mkdir(scoped, { mode: 0o700 }).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    });
    const dirFd = await open(scoped, flags);
    try {
      const st = await dirFd.stat({ bigint: true });
      if (st.uid !== BigInt(process.geteuid!()) || (st.mode & 0o022n) !== 0n) {
        throw new Error('固化目录必须由宿主独占写入。');
      }
      return await run(`/proc/self/fd/${dirFd.fd}`);
    } finally {
      await dirFd.close();
    }
  } finally {
    await parentFd.close();
  }
}

export async function materializeImmutablePinnedFileWithinRealRoot(params: {
  readonly rootDir: string;
  readonly pinnedRelPath: string;
  readonly expectedBytes: Buffer;
  readonly expectedSha256: string;
  readonly fsOps?: PinImmutableFileFsOps;
}): Promise<{ readonly pinnedAbsPath: string; readonly realPath: string }> {
  const { pinnedRelPath, expectedBytes, expectedSha256, fsOps } = params;
  const segments = pinnedRelPath.split('/');
  const leaf = segments.pop();
  if (!/^[a-f0-9]{64}$/.test(expectedSha256) || leaf !== `${expectedSha256}.safetensors` ||
      segments.pop() !== '_pinned' ||
      segments.some((s) => !s || s === '.' || s === '..' || s !== s.trim() || /[\\:\0]/.test(s))) {
    throw new PathBoundaryViolationError('非法的摘要固化路径。');
  }
  const root = path.resolve(params.rootDir);
  const parent = path.join(root, ...segments);
  const pinnedDir = path.join(parent, '_pinned');
  const target = path.join(pinnedDir, leaf);
  const inspect = fsOps?.lstat ?? lstat;
  const follow = fsOps?.stat ?? stat;
  const opts = { bigint: true } as const;
  const readOptional = async (name: string) => inspect(name, opts).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  });

  return withFileCommitLock(target, async () => {
    const stamps = new Map<string, DirectoryIdentity>();
    const checkDirectory = async (name: string) => {
      const st = await inspect(name, opts);
      const previous = stamps.get(name);
      if (!st.isDirectory() || st.isSymbolicLink() || (previous && !sameIdentity(previous, st)) ||
          path.relative(name, await realpath(name)) !== '') {
        throw new PathBoundaryViolationError('权重目录链已变化或包含目录联接。');
      }
      stamps.set(name, st);
      return st;
    };
    const verifyParent = async () => {
      let dir = root;
      await checkDirectory(dir);
      for (const segment of segments) {
        dir = path.join(dir, segment);
        await checkDirectory(dir);
      }
    };
    await verifyParent();
    const priorDir = await readOptional(pinnedDir);
    if (priorDir) await checkDirectory(pinnedDir);
    await fsOps?.onBeforeTempCreate?.(pinnedDir);

    return withControlledPinDirectory(parent, stamps.get(parent)!, verifyParent, async (scope) => {
      const verifyDirectory = async () => {
        await verifyParent();
        if (!sameIdentity(await checkDirectory(pinnedDir), await stat(scope, opts))) {
          throw new PathBoundaryViolationError('固化目录与固定句柄不匹配。');
        }
      };
      await verifyDirectory();
      const destination = path.join(scope, leaf);
      const existing = await readOptional(destination);
      const verifyBytes = async (identity: DirectoryIdentity) => {
        const bytes = await readFileWithinRealRoot(root, target);
        const st = await inspect(destination, opts);
        await verifyDirectory();
        if (!bytes || !sameIdentity(st, identity) || !st.isFile() || st.nlink !== 1n ||
            !isReadOnlyStatMode(st.mode)) {
          throw new Error('固化权重身份、权限或字节摘要校验失败。');
        }
        if (createHash('sha256').update(bytes.bytes).digest('hex') !== expectedSha256) return null;
        return { pinnedAbsPath: target, realPath: bytes.realPath };
      };
      if (existing && !existing.isFile()) throw new PathBoundaryViolationError('摘要目标不是普通文件。');
      if (existing?.nlink === 1n && isReadOnlyStatMode(existing.mode)) {
        const reusable = await verifyBytes(existing);
        if (reusable) return reusable;
      }

      const part = path.join(scope, `.${leaf}.part.${randomUUID()}`);
      const handle = await open(part, fsConstants.O_CREAT | fsConstants.O_EXCL |
        fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      let published = false;
      try {
        const identity = await handle.stat(opts);
        const checkPart = async () => {
          const st = await handle.stat(opts);
          const entry = await inspect(part, opts);
          if (!st.isFile() || st.nlink !== 1n || !entry.isFile() || entry.nlink !== 1n ||
              !sameIdentity(identity, st) || !sameIdentity(st, entry)) {
            throw new PathBoundaryViolationError('临时权重文件身份已变化。');
          }
        };
        try {
          await checkPart();
          await handle.writeFile(expectedBytes);
          await handle.sync();
          await checkPart();
          if (fsOps?.chmod) await fsOps.chmod(handle, 0o444);
          else await handle.chmod(0o444);
          await fsOps?.onBeforePublishRename?.(pinnedDir, path.join(pinnedDir, path.basename(part)));
          await verifyDirectory();
          await checkPart();
          if (!isReadOnlyStatMode((await follow(part, opts)).mode)) throw new Error('固化权重未设为只读。');
          const current = await readOptional(destination);
          if (existing ? !current || !sameIdentity(existing, current) : current) {
            throw new PathBoundaryViolationError('发布目标身份已变化。');
          }
          // Windows cannot replace a read-only destination via rename. Only discard a
          // verified single-link stale copy, after the replacement is ready to publish.
          if (process.platform === 'win32' && current && isReadOnlyStatMode(current.mode)) {
            if (!current.isFile() || current.nlink !== 1n) throw new Error('只读旧目标具有额外硬链接。');
            await unlink(destination);
          }
          await rename(part, destination);
          published = true;
          const publishedFile = await verifyBytes(identity);
          if (!publishedFile) throw new Error('固化权重发布后字节摘要不匹配。');
          return publishedFile;
        } finally {
          if (!published) {
            const st = await readOptional(part);
            const held = await handle.stat(opts);
            if (st?.isFile() && st.nlink === 1n && held.isFile() && held.nlink === 1n &&
                sameIdentity(identity, st) && sameIdentity(identity, held)) {
              await handle.chmod(0o600);
              await unlink(part);
            }
          }
        }
      } finally {
        await handle.close();
      }
    });
  });
}
