import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import {
  DEFAULT_MAX_REDIRECTS,
  DownloadTimeoutError,
  createAbortError,
  throwIfAborted,
} from './common.js';
import {
  OutboundAddressBlockedError,
  type OutboundPolicy,
  type ResolvedOutboundTarget,
  assertOutboundUrlAllowed,
  formatHostForAuthority,
  isIpLiteralHostname,
  isPrivateOrRestrictedIp,
  isRestrictedLocalHostname,
  normalizeIpLiteral,
  runWithDeadline,
} from './outbound-policy.js';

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
