import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { createWriteStream } from 'node:fs';
import { access, readFile, realpath, rename, rm, stat, unlink } from 'node:fs/promises';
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

/**
 * Validates that an outbound HTTP/HTTPS URL does not target loopback, RFC1918 private,
 * link-local, cloud metadata, or IPv6-mapped restricted addresses, unless its exact origin
 * is explicitly exempted in `policy.allowedOrigins` (e.g. injected simulator/test server).
 */
export async function assertOutboundUrlAllowed(
  rawUrl: string,
  policy?: OutboundPolicy,
): Promise<URL> {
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

  if (policy?.allowedOrigins?.has(parsed.origin)) {
    return parsed;
  }

  const host = parsed.hostname;
  if (!host) {
    throw new OutboundAddressBlockedError(rawUrl, '出站 URL 缺少有效主机名。');
  }

  if (isRestrictedLocalHostname(host)) {
    throw new OutboundAddressBlockedError(
      rawUrl,
      `出站地址安全隔离拦截：禁止访问本地/内网保留主机名（${host}）。`,
    );
  }

  if (isIpLiteralHostname(host)) {
    if (isPrivateOrRestrictedIp(host)) {
      throw new OutboundAddressBlockedError(
        rawUrl,
        `出站地址安全隔离拦截：禁止连接环回/私网/链路本地或元数据 IP（${host}）。`,
      );
    }
    return parsed;
  }

  const lookup = policy?.dnsLookup ?? defaultDnsLookup;
  let resolvedAddresses: readonly string[];
  try {
    resolvedAddresses = await lookup(host);
  } catch (err) {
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

  for (const ip of resolvedAddresses) {
    if (isPrivateOrRestrictedIp(ip)) {
      throw new OutboundAddressBlockedError(
        rawUrl,
        `出站地址安全隔离拦截：域名 ${host} 解析到受限地址（${ip}），已阻断连接。`,
      );
    }
  }

  return parsed;
}

/* -------------------------------------------------------------------------- */
/* R1-01 / R1-02 / R1-03 / R1-16: Safe Outbound HTTP + Proxy + Streaming      */
/* -------------------------------------------------------------------------- */

export interface SafeHttpResponse {
  readonly status: number;
  readonly finalUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyStream: Readable;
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

async function nodeProxySingleRequest(params: {
  readonly targetUrl: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string | Buffer;
  readonly proxyUrl: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<SafeHttpResponse> {
  throwIfAborted(params.signal);
  const target = params.targetUrl;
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

    const lifetime = createLifetimeTimeoutController(params.timeoutMs, params.signal, () => {
      activeTunnelReq?.destroy();
      activeReq?.destroy();
      activeBodyStream?.destroy(
        new DownloadTimeoutError(`代理请求在 ${params.timeoutMs}ms 内未完成（超时中止）`),
      );
    });

    const onLifetimeAbort = () => {
      const err = lifetime.signal.reason instanceof Error
        ? lifetime.signal.reason
        : createAbortError(lifetime.signal);
      activeTunnelReq?.destroy();
      activeReq?.destroy();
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
        finalUrl: target.href,
        headers: normalizeHeadersMap(res.headers),
        bodyStream: res,
        dispose: disposeResponse,
      });
    };

    if (target.protocol === 'http:') {
      const reqHeaders: Record<string, string> = {
        ...params.headers,
        host: target.host,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      };
      activeReq = http.request(
        {
          host: proxy.hostname,
          port: proxyPort,
          method: params.method,
          path: target.href,
          headers: reqHeaders,
        },
        (res) => finishOk(res),
      );
      activeReq.on('error', finishErr);
      if (params.body !== undefined) activeReq.write(params.body);
      activeReq.end();
      return;
    }

    // HTTPS over HTTP CONNECT tunnel (target already passed assertOutboundUrlAllowed!)
    const targetPort = target.port ? Number(target.port) : 443;
    const authority = `${target.hostname}:${targetPort}`;
    activeTunnelReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: {
        host: authority,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      },
    });
    activeTunnelReq.on('error', finishErr);
    activeTunnelReq.on('connect', (connectRes, socket) => {
      if ((connectRes.statusCode ?? 0) !== 200) {
        socket.destroy();
        finishErr(new Error(`Proxy CONNECT failed with HTTP ${connectRes.statusCode ?? 0}`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
      });
      tlsSocket.on('error', finishErr);

      activeReq = https.request(
        {
          hostname: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: params.method,
          headers: params.headers,
          createConnection: () => tlsSocket,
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
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly policy?: OutboundPolicy;
  readonly maxRedirects?: number;
}

/**
 * Executes an outbound HTTP/HTTPS request with:
 * - Pre-connection & per-redirect SSRF/IP isolation (`assertOutboundUrlAllowed`) across direct, proxy HTTP, and HTTPS CONNECT
 * - Per-hop origin-scoped credential headers (no blind Authorization propagation across third-party origins or redirects)
 * - End-to-end deadline preserved across BOTH response headers AND body streaming via `response.dispose()`
 */
export async function performSafeHttpRequest(
  params: PerformSafeHttpRequestParams,
): Promise<SafeHttpResponse> {
  const maxRedirects = params.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let currentMethod = (params.method ?? 'GET').toUpperCase();
  let currentUrlStr = params.url;
  let currentBody: string | Buffer | undefined = params.body;
  const useNodeProxy = Boolean(params.proxyUrl && params.proxyUrl.trim() && !params.fetchImpl);

  const startedAt = Date.now();

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    throwIfAborted(params.signal);

    // 1. Validate EVERY hop BEFORE opening any direct socket, proxy request, or CONNECT tunnel!
    const hopUrl = await assertOutboundUrlAllowed(currentUrlStr, params.policy);

    const remainingMs = Math.max(50, params.timeoutMs - (Date.now() - startedAt));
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
        targetUrl: hopUrl,
        method: currentMethod,
        headers: hopHeaders,
        ...(currentBody !== undefined ? { body: currentBody } : {}),
        proxyUrl: params.proxyUrl!.trim(),
        timeoutMs: remainingMs,
        ...(params.signal ? { signal: params.signal } : {}),
      });
    } else {
      const fetchFn = params.fetchImpl ?? globalThis.fetch;
      if (typeof fetchFn !== 'function') {
        throw new Error('Fetch API is unavailable in this runtime');
      }
      const lifetime = createLifetimeTimeoutController(remainingMs, params.signal);
      let transferredToBody = false;
      try {
        const fetchBody =
          currentBody === undefined
            ? undefined
            : Buffer.isBuffer(currentBody)
              ? new Uint8Array(currentBody)
              : currentBody;
        const res = await fetchFn(hopUrl.href, {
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
          dispose: disposeResponse,
        };
      } finally {
        if (!transferredToBody) {
          lifetime.dispose();
        }
      }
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
      const nextUrl = new URL(location, hopUrl).href;
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      currentUrlStr = nextUrl;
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
    readonly signal?: AbortSignal;
  },
): Promise<Buffer> {
  const idleReadTimeoutMs = options?.idleReadTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS;
  const totalDeadlineMs = options?.totalTimeoutMs ? Date.now() + options.totalTimeoutMs : null;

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
    return Math.max(20, idleReadTimeoutMs);
  }
  const remaining = totalDeadlineMs - Date.now();
  if (remaining <= 0) {
    throw new DownloadTimeoutError('下载总时限已超时，已中止传输并清理临时文件。');
  }
  return Math.max(10, Math.min(idleReadTimeoutMs, remaining));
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

/**
 * Streams an HTTP response directly to an exclusive `.part` file (`flags: 'wx'`) while:
 * - Computing SHA-256 over the exact bytes written to disk
 * - Enforcing `maxBytes` on both `Content-Length` and actual streamed bytes (chunked / lying header)
 * - Enforcing both total wall-clock timeout and per-chunk idle read timeout (stalled body)
 * - Guaranteeing file handle close + `.part` deletion on every failure path
 */
export async function streamDownloadToPartFile(params: {
  readonly response: SafeHttpResponse;
  readonly partPath: string;
  readonly maxBytes?: number;
  readonly expectedTotalBytes?: number;
  readonly totalTimeoutMs: number;
  readonly idleReadTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (receivedBytes: number, totalBytes: number) => void;
}): Promise<{ readonly receivedBytes: number; readonly sha256: string }> {
  const maxBytes = Math.max(1, params.maxBytes ?? DEFAULT_MAX_MODEL_DOWNLOAD_BYTES);
  const idleReadTimeoutMs = Math.max(
    20,
    params.idleReadTimeoutMs ?? Math.min(DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS, params.totalTimeoutMs),
  );
  const totalDeadlineMs = Date.now() + Math.max(20, params.totalTimeoutMs);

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
  let outStream: ReturnType<typeof createWriteStream> | null = null;

  try {
    outStream = createWriteStream(params.partPath, { flags: 'wx' });
    await new Promise<void>((resolve, reject) => {
      outStream!.once('open', () => resolve());
      outStream!.once('error', reject);
    });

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
        await new Promise<void>((resolve, reject) => {
          outStream!.once('drain', resolve);
          outStream!.once('error', reject);
        });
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

    await new Promise<void>((resolve, reject) => {
      outStream!.end(() => resolve());
      outStream!.once('error', reject);
    });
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
        closing.once('close', () => resolve());
        closing.once('error', () => resolve());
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
 * Strictly validates raster image binary magic bytes & structural headers (PNG/JPEG/WebP/GIF/AVIF).
 * Rejects SVG, XML, HTML, scripts, and disguised non-raster payloads regardless of HTTP Content-Type.
 */
export function sniffSafeRasterImage(bytes: Buffer): SniffedRasterImage | null {
  if (bytes.length < 12) return null;

  // Reject explicit text/markup prefixes upfront
  const headAscii = bytes.subarray(0, Math.min(bytes.length, 64)).toString('utf8').trimStart().toLowerCase();
  if (
    headAscii.startsWith('<svg') ||
    headAscii.startsWith('<?xml') ||
    headAscii.startsWith('<!doctype') ||
    headAscii.startsWith('<html') ||
    headAscii.startsWith('<script')
  ) {
    return null;
  }

  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    bytes.subarray(12, 16).toString('ascii') === 'IHDR'
  ) {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width > 0 && height > 0 && width <= 32768 && height <= 32768) {
      return { mime: 'image/png', width, height };
    }
    return null;
  }

  // 2. JPEG: FF D8 FF ... valid SOF segment with positive dimensions
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      while (offset < bytes.length && bytes[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue; // standalone marker
      if (offset + 2 > bytes.length) break;
      const segLen = bytes.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > bytes.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 <= bytes.length) {
          const height = bytes.readUInt16BE(offset + 3);
          const width = bytes.readUInt16BE(offset + 5);
          if (width > 0 && height > 0 && width <= 32768 && height <= 32768) {
            return { mime: 'image/jpeg', width, height };
          }
        }
        return null;
      }
      offset += segLen;
    }
    return null;
  }

  // 3. WebP: RIFF....WEBP + VP8 / VP8L / VP8X
  if (
    bytes.length >= 21 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunk = bytes.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      if (width > 0 && height > 0) return { mime: 'image/webp', width, height };
    } else if (chunk === 'VP8 ' && bytes.length >= 30) {
      const width = bytes.readUInt16LE(26) & 0x3fff;
      const height = bytes.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { mime: 'image/webp', width, height };
    } else if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { mime: 'image/webp', width, height };
    }
    return null;
  }

  // 4. GIF: GIF87a / GIF89a + positive logical screen dimensions
  if (bytes.length >= 14) {
    const sig = bytes.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      const width = bytes.readUInt16LE(6);
      const height = bytes.readUInt16LE(8);
      if (width > 0 && height > 0) {
        return { mime: 'image/gif', width, height };
      }
      return null;
    }
  }

  // 5. AVIF: ISO BMFF ftyp box carrying avif/avis brand
  if (bytes.length >= 16 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const boxSize = bytes.readUInt32BE(0);
    if (boxSize >= 16 && boxSize <= Math.min(bytes.length, 4096)) {
      const majorBrand = bytes.subarray(8, 12).toString('ascii');
      if (majorBrand === 'avif' || majorBrand === 'avis') {
        return { mime: 'image/avif' };
      }
      for (let pos = 16; pos + 4 <= boxSize; pos += 4) {
        const brand = bytes.subarray(pos, pos + 4).toString('ascii');
        if (brand === 'avif' || brand === 'avis') {
          return { mime: 'image/avif' };
        }
      }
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

export async function readFileWithinRealRoot(
  rootDir: string,
  candidatePath: string,
): Promise<{ readonly bytes: Buffer; readonly realPath: string } | null> {
  const realTarget = await resolveRealPathWithinRoot(rootDir, candidatePath, {
    requireFile: true,
  });
  if (!realTarget) return null;
  const bytes = await readFile(realTarget);
  return { bytes, realPath: realTarget };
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

    // Step 3: replacement succeeded; clean up .bak backup
    await unlinkFn(backupPath).catch(() => {});
  });
}
