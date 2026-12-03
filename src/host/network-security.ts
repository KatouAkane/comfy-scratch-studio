import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { createWriteStream, type WriteStream } from 'node:fs';
import { access, open, realpath, rename, rm, stat, unlink } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import tls from 'node:tls';

export const DEFAULT_MAX_MODEL_DOWNLOAD_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
export const DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_REDIRECTS = 5;

export const SAFE_IMAGE_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
};

export type DnsLookupFn = (hostname: string) => Promise<readonly string[]>;

export interface OutboundPolicy {
  /** Exact URL origins explicitly exempted from private/loopback restrictions (e.g. injected simulator/test servers). */
  readonly allowedOrigins?: ReadonlySet<string>;
  /** Custom DNS resolver hook for deterministic unit testing; defaults to `dns.lookup(..., { all: true })`. */
  readonly dnsLookup?: DnsLookupFn;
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

/**
 * Enforces PROJECT_RULES.md §6.3 strict CSRF write fence:
 * - Header MUST be present
 * - Header MUST NOT be multi-valued (neither repeated array headers nor comma-separated values)
 * - Single trimmed lowercase value MUST be `'same-origin'` or `'none'`
 */
export function isAllowedWriteSecFetchSite(
  header: string | readonly string[] | undefined,
): boolean {
  if (header === undefined) return false;
  const rawList = Array.isArray(header) ? header : [header];
  if (rawList.length !== 1) return false;
  const single = rawList[0];
  if (typeof single !== 'string') return false;
  const parts = single.split(',').map((part) => part.trim().toLowerCase());
  if (parts.length !== 1) return false;
  const val = parts[0];
  return val === 'same-origin' || val === 'none';
}

/* -------------------------------------------------------------------------- */
/* R1-03: Outbound IP / DNS SSRF Isolation                                    */
/* -------------------------------------------------------------------------- */

function parseIpv4ToUint32(ip: string): number | null {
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

function parseIpv6ToBytes(rawIp: string): Uint8Array | null {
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

function bytesToUint32(bytes: Uint8Array, offset: number): number {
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

  const isExemptOrigin = Boolean(policy?.allowedOrigins?.has(parsed.origin));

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

async function nodeProxySingleRequest(params: {
  readonly target: ResolvedOutboundTarget;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string | Buffer;
  readonly proxyUrl: string;
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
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
    throw new Error(`Invalid proxyUrl: ${params.proxyUrl}`);
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw new Error(`Unsupported proxy protocol: ${proxy.protocol}`);
  }

  const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80;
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
    let activeBodyStream: Readable | null = null;

    const lifetime = createLifetimeTimeoutController(remainingMs, params.signal, () => {
      const timeoutErr = new DownloadTimeoutError('代理请求超过总时限（超时中止）');
      activeTunnelReq?.destroy(timeoutErr);
      activeReq?.destroy(timeoutErr);
      activeBodyStream?.destroy(timeoutErr);
    });

    const onLifetimeAbort = () => {
      const err =
        lifetime.signal.reason instanceof Error
          ? lifetime.signal.reason
          : createAbortError(lifetime.signal);
      activeTunnelReq?.destroy(err);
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
        resolvedAddress: params.target.address,
        deadlineMs: params.deadlineMs,
        dispose: disposeResponse,
      });
    };

    if (targetUrl.protocol === 'http:') {
      // R1-03: Bind proxy request-URI to the validated IP literal while preserving original Host header!
      const pinnedPortSuffix = targetUrl.port ? `:${targetUrl.port}` : '';
      const pinnedAbsoluteTarget = `http://${pinnedHost}${pinnedPortSuffix}${targetUrl.pathname}${targetUrl.search}`;
      const reqHeaders: Record<string, string> = {
        ...params.headers,
        host: targetUrl.host,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      };
      activeReq = http.request(
        {
          host: proxy.hostname,
          port: proxyPort,
          method: params.method,
          path: pinnedAbsoluteTarget,
          headers: reqHeaders,
          agent: false,
        },
        (res) => finishOk(res),
      );
      activeReq.on('error', finishErr);
      if (params.body !== undefined) activeReq.write(params.body);
      activeReq.end();
      return;
    }

    // R1-03: HTTPS over HTTP CONNECT tunnel — CONNECT authority binds to validated IP literal,
    // while inner TLS preserves original hostname SNI and inner HTTP preserves original Host header!
    const targetPort = targetUrl.port ? Number(targetUrl.port) : 443;
    const pinnedAuthority = `${pinnedHost}:${targetPort}`;
    activeTunnelReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: pinnedAuthority,
      headers: {
        host: pinnedAuthority,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      },
      agent: false,
    });
    activeTunnelReq.on('error', finishErr);
    activeTunnelReq.on('connect', (connectRes, socket) => {
      if ((connectRes.statusCode ?? 0) !== 200) {
        socket.destroy();
        finishErr(new Error(`Proxy CONNECT failed with HTTP ${connectRes.statusCode ?? 0}`));
        return;
      }
      const sniServername = isIpLiteralHostname(targetUrl.hostname)
        ? undefined
        : targetUrl.hostname;
      const tlsSocket = tls.connect({
        socket,
        ...(sniServername ? { servername: sniServername } : {}),
      });
      tlsSocket.on('error', finishErr);

      const innerHeaders: Record<string, string> = { ...params.headers };
      if (!hasHeaderCaseInsensitive(innerHeaders, 'host')) {
        innerHeaders.host = targetUrl.host;
      }

      activeReq = https.request(
        {
          hostname: targetUrl.hostname,
          port: targetPort,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: params.method,
          headers: innerHeaders,
          createConnection: () => tlsSocket,
          agent: false,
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

export interface PerformSafeHttpRequestParams {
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
  const maxRedirects = params.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let currentMethod = (params.method ?? 'GET').toUpperCase();
  let currentUrlStr = params.url;
  let currentBody: string | Buffer | undefined = params.body;
  const useNodeProxy = Boolean(params.proxyUrl && params.proxyUrl.trim() && !params.fetchImpl);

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
    if (useNodeProxy) {
      response = await nodeProxySingleRequest({
        target: hopTarget,
        method: currentMethod,
        headers: hopHeaders,
        ...(currentBody !== undefined ? { body: currentBody } : {}),
        proxyUrl: params.proxyUrl!.trim(),
        deadlineMs,
        ...(params.signal ? { signal: params.signal } : {}),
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
        const res = await params.fetchImpl(hopUrl.href, {
          method: currentMethod,
          headers: hopHeaders,
          ...(fetchBody !== undefined ? { body: fetchBody } : {}),
          redirect: 'manual',
          signal: lifetime.signal,
        });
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

      // R1-14: Never allow requests carrying a payload body (e.g. training dataset uploads / job submissions)
      // to be redirected cross-origin to an unapproved recipient!
      if (
        currentBody !== undefined &&
        nextUrlObj.origin !== hopUrl.origin &&
        params.allowCrossOriginBodyRedirect !== true
      ) {
        throw new OutboundAddressBlockedError(
          nextUrlObj.href,
          `安全拦截：禁止将携带请求体的 ${currentMethod} 请求跨源重定向至未批准目标（${hopUrl.origin} -> ${nextUrlObj.origin}）。`,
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
          `响应体读取停滞超过 ${timeoutMs}ms，已中止下载并清理部分文件。`,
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

  try {
    throwIfAborted(params.signal);
    if (totalDeadlineMs <= Date.now()) {
      throw new DownloadTimeoutError('下载总时限已超时，已中止传输并清理临时文件。');
    }

    outStream = params.createWriteStreamFn
      ? params.createWriteStreamFn(params.partPath)
      : createWriteStream(params.partPath, { flags: 'wx' });

    await waitForWriteStreamStep(
      outStream,
      'open',
      totalDeadlineMs,
      idleReadTimeoutMs,
      params.signal,
      '打开临时下载文件超时，已中止传输并清理部分文件。',
    );

    const iterator = params.response.bodyStream[Symbol.asyncIterator]();
    while (true) {
      throwIfAborted(params.signal);
      const waitBudget = computeChunkTimeoutMs(idleReadTimeoutMs, totalDeadlineMs);
      const next = await readNextChunkWithTimeout(iterator, waitBudget, params.signal);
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

      if (!outStream.write(buf)) {
        await waitForWriteStreamStep(
          outStream,
          'drain',
          totalDeadlineMs,
          idleReadTimeoutMs,
          params.signal,
          '写入磁盘背压 drain 等待超时，已销毁双端流并清理部分文件。',
        );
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

    await waitForWriteStreamStep(
      outStream,
      'close',
      totalDeadlineMs,
      idleReadTimeoutMs,
      params.signal,
      '刷新关闭临时下载文件超时，已销毁流并清理部分文件。',
      () => {
        outStream!.end();
      },
    );
    outStream = null;

    return {
      receivedBytes,
      sha256: hash.digest('hex').toLowerCase(),
    };
  } catch (err) {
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
    await rm(params.partPath, { force: true }).catch(() => {});
    throw err;
  } finally {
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

/**
 * Strictly validates raster image binary magic bytes, structural headers, AND complete
 * container/tail integrity (PNG `IHDR+IDAT+IEND`, JPEG `SOF+SOS+EOI`, WebP `RIFF` size
 * & image chunk, GIF image descriptor & `0x3B` trailer, AVIF complete boxes with `ftyp+meta+mdat`).
 * Rejects SVG, XML, HTML, scripts, disguised active docs, and truncated images (R1-04).
 */
export function sniffSafeRasterImage(bytes: Buffer): SniffedRasterImage | null {
  if (bytes.length < 12) return null;

  // Reject explicit text/markup prefixes upfront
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

  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A + complete chunks (IHDR -> >=1 non-empty IDAT -> IEND)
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
    let seenIhdr = false;
    let idatBytes = 0;
    let seenIend = false;
    let chunksVisited = 0;

    while (offset + 12 <= bytes.length && chunksVisited < 8192) {
      chunksVisited += 1;
      const chunkLen = bytes.readUInt32BE(offset);
      const chunkType = bytes.subarray(offset + 4, offset + 8).toString('ascii');
      const chunkEnd = offset + 12 + chunkLen;
      if (chunkEnd > bytes.length) {
        return null; // Truncated chunk
      }
      if (!seenIhdr) {
        if (chunkType !== 'IHDR' || chunkLen !== 13) return null;
        width = bytes.readUInt32BE(offset + 8);
        height = bytes.readUInt32BE(offset + 12);
        if (width <= 0 || height <= 0 || width > 32768 || height > 32768) return null;
        seenIhdr = true;
      } else if (chunkType === 'IDAT') {
        idatBytes += chunkLen;
      } else if (chunkType === 'IEND') {
        if (chunkLen !== 0) return null;
        seenIend = true;
        break;
      }
      offset = chunkEnd;
    }

    if (seenIhdr && idatBytes > 0 && seenIend) {
      return { mime: 'image/png', width, height };
    }
    return null;
  }

  // 2. JPEG: FF D8 FF ... valid SOF segment + SOS + terminating EOI (FF D9)
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let offset = 2;
    let width = 0;
    let height = 0;
    let foundSof = false;
    let foundSos = false;
    let foundEoi = false;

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

      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (segLen < 7) return null;
        height = bytes.readUInt16BE(offset + 3);
        width = bytes.readUInt16BE(offset + 5);
        if (width <= 0 || height <= 0 || width > 32768 || height > 32768) return null;
        foundSof = true;
      }

      offset += segLen;

      if (marker === 0xda) {
        // Start of Scan: scan entropy-coded data until non-stuffed marker (skipping FF 00 & RST0..7)
        foundSos = true;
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
          if (nextByte === 0xd9) {
            foundEoi = true;
            scanDone = true;
            offset = nextIdx + 1;
            break;
          }
          // Another marker (e.g. progressive JPEG next scan) -> rewind to 0xFF
          offset = nextIdx - 1;
          scanDone = true;
          break;
        }
        if (foundEoi) break;
        if (!scanDone) return null;
      }
    }

    if (foundSof && foundSos && foundEoi) {
      return { mime: 'image/jpeg', width, height };
    }
    return null;
  }

  // 3. WebP: RIFF<size>WEBP with complete container (`bytes.length >= 8 + riffSize`) & complete payload chunks
  if (
    bytes.length >= 21 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const riffSize = bytes.readUInt32LE(4);
    const totalExpected = 8 + riffSize;
    if (riffSize < 12 || bytes.length < totalExpected) {
      return null; // Truncated RIFF container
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
        return null; // Truncated sub-chunk
      }

      if (fourcc === 'VP8X' && chunkLen >= 10 && width === 0) {
        width = 1 + (bytes[dataStart + 4]! | (bytes[dataStart + 5]! << 8) | (bytes[dataStart + 6]! << 16));
        height = 1 + (bytes[dataStart + 7]! | (bytes[dataStart + 8]! << 8) | (bytes[dataStart + 9]! << 16));
      } else if (fourcc === 'VP8 ' && chunkLen >= 10) {
        if (width === 0) {
          width = bytes.readUInt16LE(dataStart + 6) & 0x3fff;
          height = bytes.readUInt16LE(dataStart + 8) & 0x3fff;
        }
        hasImagePayload = true;
      } else if (fourcc === 'VP8L' && chunkLen >= 5 && bytes[dataStart] === 0x2f) {
        if (width === 0) {
          const bits = bytes.readUInt32LE(dataStart + 1);
          width = (bits & 0x3fff) + 1;
          height = ((bits >>> 14) & 0x3fff) + 1;
        }
        hasImagePayload = true;
      } else if (fourcc === 'ANMF' && chunkLen >= 16) {
        hasImagePayload = true;
      }

      offset = paddedEnd;
    }

    if (offset >= totalExpected && hasImagePayload && width > 0 && height > 0 && width <= 32768 && height <= 32768) {
      return { mime: 'image/webp', width, height };
    }
    return null;
  }

  // 4. GIF: GIF87a / GIF89a + complete block stream (>=1 image descriptor + 0x3B trailer)
  if (bytes.length >= 14) {
    const sig = bytes.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      const width = bytes.readUInt16LE(6);
      const height = bytes.readUInt16LE(8);
      if (width <= 0 || height <= 0 || width > 32768 || height > 32768) return null;

      const packed = bytes[10]!;
      let offset = 13;
      if ((packed & 0x80) !== 0) {
        const gctSize = 3 * (1 << ((packed & 0x07) + 1));
        offset += gctSize;
      }
      if (offset > bytes.length) return null;

      let seenImage = false;
      let seenTrailer = false;
      let blocksVisited = 0;

      const skipSubBlocks = (): boolean => {
        while (offset < bytes.length) {
          const subLen = bytes[offset]!;
          offset += 1;
          if (subLen === 0) return true;
          if (offset + subLen > bytes.length) return false;
          offset += subLen;
        }
        return false;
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
          // Extension block: label + sub-blocks
          if (offset >= bytes.length) return null;
          offset += 1;
          if (!skipSubBlocks()) return null;
        } else if (intro === 0x2c) {
          // Image Descriptor (9 bytes) + optional LCT + LZW min code size + sub-blocks
          if (offset + 9 > bytes.length) return null;
          const imgW = bytes.readUInt16LE(offset + 4);
          const imgH = bytes.readUInt16LE(offset + 6);
          const imgPacked = bytes[offset + 8]!;
          if (imgW <= 0 || imgH <= 0) return null;
          offset += 9;
          if ((imgPacked & 0x80) !== 0) {
            const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));
            offset += lctSize;
          }
          if (offset >= bytes.length) return null;
          offset += 1; // LZW minimum code size
          if (!skipSubBlocks()) return null;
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

  // 5. AVIF: ISO BMFF box stream — every top-level box complete, ftyp(avif/avis) + meta + non-empty mdat
  if (bytes.length >= 24 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    let offset = 0;
    let hasAvifFtyp = false;
    let hasMeta = false;
    let hasNonEmptyMdat = false;
    let boxesVisited = 0;

    while (offset + 8 <= bytes.length && boxesVisited < 1024) {
      boxesVisited += 1;
      const size32 = bytes.readUInt32BE(offset);
      const boxType = bytes.subarray(offset + 4, offset + 8).toString('ascii');
      let headerSize = 8;
      let boxSize = size32;

      if (size32 === 1) {
        if (offset + 16 > bytes.length) return null;
        const size64 = bytes.readBigUInt64BE(offset + 8);
        if (size64 < 16n || size64 > BigInt(bytes.length - offset)) return null;
        boxSize = Number(size64);
        headerSize = 16;
      } else if (size32 === 0) {
        boxSize = bytes.length - offset;
      }

      if (boxSize < headerSize || offset + boxSize > bytes.length) {
        return null; // Truncated ISO BMFF box
      }

      if (offset === 0 && boxType === 'ftyp') {
        if (boxSize < 16 || boxSize > 4096) return null;
        const majorBrand = bytes.subarray(8, 12).toString('ascii');
        if (majorBrand === 'avif' || majorBrand === 'avis') {
          hasAvifFtyp = true;
        } else {
          for (let pos = 16; pos + 4 <= boxSize; pos += 4) {
            const brand = bytes.subarray(pos, pos + 4).toString('ascii');
            if (brand === 'avif' || brand === 'avis') {
              hasAvifFtyp = true;
              break;
            }
          }
        }
        if (!hasAvifFtyp) return null;
      } else if (boxType === 'meta' && boxSize >= headerSize + 4) {
        hasMeta = true;
      } else if (boxType === 'mdat' && boxSize > headerSize) {
        hasNonEmptyMdat = true;
      }

      offset += boxSize;
    }

    if (offset === bytes.length && hasAvifFtyp && hasMeta && hasNonEmptyMdat) {
      return { mime: 'image/avif' };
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

/**
 * R1-05: Opens the target via a single `FileHandle`, validates canonical `realpath` boundary
 * AND verifies `(dev, ino)` identity on that exact open handle against the canonical path
 * inside `realRoot`, then reads bytes directly from the SAME `FileHandle` (eliminating
 * path-check-to-open TOCTOU races).
 */
export async function readFileWithinRealRoot(
  rootDir: string,
  candidatePath: string,
  options?: {
    /** Optional deterministic test hook invoked immediately after `open()` before `(dev, ino)` verification. */
    readonly onAfterOpen?: () => Promise<void>;
  },
): Promise<{ readonly bytes: Buffer; readonly realPath: string } | null> {
  if (candidatePath.includes('\0') || rootDir.includes('\0')) {
    throw new PathBoundaryViolationError('路径包含非法空字节，已拒绝访问。');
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

  let initialRealTarget: string;
  try {
    initialRealTarget = await realpath(resolvedCandidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }

  if (!isPathInsideRoot(realRoot, initialRealTarget, { allowEqual: false })) {
    throw new PathBoundaryViolationError(
      '检测到符号链接或目录联接（Junction）逃逸出受控目录边界，已拒绝读取。',
    );
  }

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(initialRealTarget, 'r');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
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

    // Re-verify canonical path & root AFTER handle is pinned, and confirm (dev, ino) match!
    const currentRealRoot = await realpath(resolvedRoot);
    let currentRealTarget: string;
    try {
      currentRealTarget = await realpath(resolvedCandidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new PathBoundaryViolationError('文件读取期间目标路径被移除或替换，已拒绝读取。');
      }
      throw err;
    }

    if (
      !isPathInsideRoot(realRoot, currentRealTarget, { allowEqual: false }) ||
      !isPathInsideRoot(currentRealRoot, currentRealTarget, { allowEqual: false })
    ) {
      throw new PathBoundaryViolationError(
        '检测到文件打开期间并发链接替换逃逸出受控根目录边界，已拒绝读取。',
      );
    }

    const pathStat = await stat(currentRealTarget, { bigint: true });
    if (handleStat.dev !== pathStat.dev || handleStat.ino !== pathStat.ino) {
      throw new PathBoundaryViolationError(
        '检测到文件打开期间目标对象发生并发替换（dev/ino 不一致），已拒绝读取。',
      );
    }

    const bytes = await handle.readFile();
    return { bytes, realPath: currentRealTarget };
  } finally {
    await handle.close().catch(() => {});
  }
}

/* -------------------------------------------------------------------------- */
/* R1-17 & R1-18: Per-Path Commit Lock + Transactional `.bak` Atomic Replace  */
/* -------------------------------------------------------------------------- */

const activeFileCommitLocks = new Map<string, Promise<void>>();

function normalizeLockKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function withFileCommitLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = normalizeLockKey(targetPath);
  const prev = activeFileCommitLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  activeFileCommitLocks.set(key, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (activeFileCommitLocks.get(key) === chained) {
      activeFileCommitLocks.delete(key);
    }
  }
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
