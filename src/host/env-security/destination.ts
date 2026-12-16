import { bytesToUint32, defaultDnsLookup, parseIpv4ToUint32, parseIpv6ToBytes, type DnsLookupFn } from '../network-security.js';
import {
  MAX_COMFY_BASE_URL_LENGTH,
  CONTROL_CHAR_RE,
  EnvSecurityError,
} from './contracts.js';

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
    throw new EnvSecurityError('E_ENV_INVALID_BASE_URL', 400, 'ComfyUI 地址格式无效');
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
