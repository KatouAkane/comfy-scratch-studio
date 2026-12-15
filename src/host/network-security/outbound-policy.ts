import dns from 'node:dns/promises';
import net from 'node:net';
import { DownloadTimeoutError, createAbortError, throwIfAborted } from './common.js';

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

// Shared only by sibling security modules.
export {
  isRestrictedLocalHostname,
  isIpLiteralHostname,
  normalizeIpLiteral,
  formatHostForAuthority,
  runWithDeadline,
};
