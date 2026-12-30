import { reviewNotice } from '../standalone/file-review.js';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { AgyInitialView, AgyLoadedRecipeNotice } from './mcp-server.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  createFileBackedHostStorageAdapter,
  type ComfyAgentToolDefinition,
  type ComfyHostAdapter,
  type ComfyScratchSettings,
  type HostRequestAuthResult,
} from '../../core/index.js';
import {
  API_PREFIX,
  mountComfyScratchHost,
  scanLocalComfyDistributions,
  type HostRuntimeDeps,
} from '../../host/index.js';
import {
  COMFY_SCRATCH_AUTH_TOKEN_HEADER,
  COMFY_SCRATCH_CLIENT_CSRF_HEADER,
  type HostCapabilities,
  type StagePopoutInfoPayload,
} from '../../shared/index.js';

export const AGY_HOST_CAPABILITIES: HostCapabilities = {
  platform: 'agy_mcp',
  showBuiltinSettingsTab: true,
  supportsNativeFloat: false,
  supportsBrowserPopout: true,
  supportsChatBridge: true,
};

const MAX_ORIGIN_LENGTH = 512;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const ALLOWED_CORS_METHODS = ['GET', 'POST', 'PUT', 'OPTIONS'];
const STAGE_PATH = `${API_PREFIX}/stage`;
const STAGE_COOKIE = 'comfy_scratch_stage_auth';
const APP_COOKIE = 'comfy_scratch_app_auth';
const APP_PATH = `${API_PREFIX}/app`;

export interface LaunchOptions {
  initialView?: AgyInitialView;
  platform?: 'generic_mcp' | 'standalone_desktop';
  loadedRecipe?: AgyLoadedRecipeNotice;
}
const STAGE_PATHS = new Set([STAGE_PATH, `${STAGE_PATH}/`]);
const ALLOWED_CORS_HEADERS = `${COMFY_SCRATCH_AUTH_TOKEN_HEADER}, ${COMFY_SCRATCH_CLIENT_CSRF_HEADER}, Content-Type`;

/**
 * Endpoints where browser primitives (`EventSource`, `<img>`, top-level Pop-out tab)
 * cannot attach custom HTTP request headers and therefore carry `?token=` on `GET`.
 * Write methods (`POST`/`PUT`) and JSON API endpoints NEVER accept query-string tokens.
 */
const QUERY_TOKEN_GET_PATHS = new Set<string>([
  `${API_PREFIX}/api/events`,
  `${API_PREFIX}/api/media/view`,
  ...STAGE_PATHS,
]);

export function generateSessionAuthToken(): string {
  return randomBytes(32).toString('hex');
}

export function isTimingSafeTokenEqual(
  provided: string | null | undefined,
  expected: string,
): boolean {
  if (typeof provided !== 'string' || !provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/**
 * Validates an HTTP `Origin` header for isolated MCP App iframes:
 * - Accepts exact `'null'` (opaque sandboxed iframe origin)
 * - Accepts valid bare `http://` or `https://` origin without path/query/control chars
 * - Rejects wildcards, control chars, or malformed values.
 */
export function isValidCorsOriginHeader(rawOrigin: string | string[] | undefined): rawOrigin is string {
  if (typeof rawOrigin !== 'string') return false;
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed.length > MAX_ORIGIN_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    return false;
  }
  if (trimmed === 'null') return true;
  if (trimmed === '*') return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === trimmed;
  } catch {
    return false;
  }
}

/**
 * Strict Host header fence preventing DNS-rebinding against the ephemeral loopback server.
 */
export function isAllowedLoopbackHostHeader(
  rawHost: string | string[] | undefined,
  expectedPort: number,
): boolean {
  if (typeof rawHost !== 'string') return false;
  const trimmed = rawHost.trim().toLowerCase();
  return trimmed === `127.0.0.1:${expectedPort}`;
}

function getSingleHeaderString(value: string | string[] | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function extractValidatedTokenFromRequest(
  req: IncomingMessage,
  expectedToken: string,
): { readonly ok: boolean; readonly source?: 'header' | 'query' | 'cookie' } {
  const headerToken = getSingleHeaderString(req.headers[COMFY_SCRATCH_AUTH_TOKEN_HEADER]);
  if (headerToken !== null) {
    return isTimingSafeTokenEqual(headerToken, expectedToken)
      ? { ok: true, source: 'header' }
      : { ok: false };
  }
  // Reject multi-valued duplicate token headers
  if (Array.isArray(req.headers[COMFY_SCRATCH_AUTH_TOKEN_HEADER])) {
    return { ok: false };
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET') {
    return { ok: false };
  }

  let urlObj: URL;
  try {
    urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
  } catch {
    return { ok: false };
  }

  if (!QUERY_TOKEN_GET_PATHS.has(urlObj.pathname)) {
    return { ok: false };
  }

  const queryTokens = urlObj.searchParams.getAll('token');
  if (queryTokens.length === 0 && STAGE_PATHS.has(urlObj.pathname)) {
    const cookies = (req.headers.cookie ?? '').split(';')
      .map((entry) => entry.trim())
      .filter((entry) => entry.startsWith(`${STAGE_COOKIE}=`));
    return cookies.length === 1 && isTimingSafeTokenEqual(cookies[0]!.slice(STAGE_COOKIE.length + 1), expectedToken)
      ? { ok: true, source: 'cookie' }
      : { ok: false };
  }
  if (queryTokens.length !== 1) {
    return { ok: false };
  }
  return isTimingSafeTokenEqual(queryTokens[0], expectedToken)
    ? { ok: true, source: 'query' }
    : { ok: false };
}

export interface DiscoverSharedDirOptions {
  readonly defaultSharedDir?: string;
  readonly dataDir: string;
  readonly autoDiscover?: boolean;
  readonly dshHome?: string;
  readonly scanDistros?: typeof scanLocalComfyDistributions;
  readonly scanTimeoutMs?: number;
}

/**
 * Resolves the zero-config fallback `ComfyUI-Shared` directory for AGY MCP App (T021 §1.4):
 * - Reuses existing DSH `comfy-scratch-shared` or local ComfyUI distro shared dir when discovered
 *   so heavy model assets, gallery artworks, and custom templates stay shared across hosts;
 * - Keeps AGY's own host state (`host-settings.json`, `last-workspace.json`, `env-overrides.json`)
 *   strictly isolated inside `${PLUGIN_DATA}/state`.
 */
export async function resolveInitialAgySharedDir(
  options: DiscoverSharedDirOptions,
): Promise<string> {
  const defaultLocalShared = options.defaultSharedDir ?? path.join(options.dataDir, 'shared');
  if (options.autoDiscover === false) {
    return defaultLocalShared;
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    const scanFn = options.scanDistros ?? scanLocalComfyDistributions;
    const candidates = await Promise.race([
      new Promise<never[]>((resolve) => {
        timer = setTimeout(() => resolve([]), options.scanTimeoutMs ?? 1_500);
      }),
      scanFn(),
    ]);
    for (const candidate of candidates) {
      if (candidate.primaryAssetRoot && existsSync(candidate.primaryAssetRoot)) {
        return candidate.primaryAssetRoot;
      }
    }
  } catch {
    // Best-effort discovery; fall through to DSH shared or plugin-data shared dir
  } finally {
    clearTimeout(timer);
  }

  const dshHome = options.dshHome ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const dshSharedDir = path.join(dshHome, 'storages', 'comfy-scratch-shared');
  if (existsSync(dshSharedDir)) {
    return dshSharedDir;
  }

  return defaultLocalShared;
}

export interface LocalStudioServerOptions {
  readonly appHtmlPath?: string;
  readonly onWindowsChanged?: (count: number) => void;
  readonly onLaunch?: () => void;
  readonly instanceKey?: string;
  /** Persistent AGY `${PLUGIN_DATA}` directory; host state is stored under `<dataDir>/state`. */
  readonly dataDir: string;
  /** Explicit fallback shared dir override (skips auto-discovery when provided). */
  readonly fallbackSharedDir?: string;
  /** Enable first-boot shared-dir discovery across local ComfyUI / DSH installations (default true). */
  readonly autoDiscoverSharedDir?: boolean;
  readonly scanTimeoutMs?: number;
  /** Override 256-bit per-session auth token (defaults to cryptographic `randomBytes(32)`). */
  readonly authToken?: string;
  /** Optional capability override (defaults to `AGY_HOST_CAPABILITIES`). */
  readonly capabilities?: HostCapabilities;
  /** Optional base settings defaults layered below persisted `host-settings.json`. */
  readonly initialSettings?: Partial<ComfyScratchSettings>;
  /** Optional runtime dependency injection for tests/simulators. */
  readonly runtimeDeps?: HostRuntimeDeps;
  /** Optional DSH home hint for shared-asset discovery. */
  readonly dshHome?: string;
}

export interface LocalStudioServerInstance {
  issueAppLaunchTicket(options?: LaunchOptions): string;
  readonly pendingWrites: number;
  readonly writeRevision: number;
  stopAdmission(): void;
  readonly server: Server;
  readonly port: number;
  readonly origin: string;
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly fallbackSharedDir: string;
  readonly capabilities: HostCapabilities;
  readonly adapter: ComfyHostAdapter;
  readonly mounted: ReturnType<typeof mountComfyScratchHost>;
  readonly tools: readonly ComfyAgentToolDefinition[];
  close(): Promise<void>;
}

function writeJsonResponse(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
): void {
  if (res.headersSent || res.writableEnded) return;
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

/**
 * Starts the ephemeral loopback (`127.0.0.1:0`) authenticated HTTP + SSE bridge and mounts
 * the full host-agnostic `mountComfyScratchHost(...)` engine on top of it (T021-B).
 *
 * Security invariants (T021 §3.3 & R1/R2):
 * 1. Strictly binds `127.0.0.1`, port `0` (NEVER `0.0.0.0`);
 * 2. Rejects any non-matching `Host` header (DNS rebinding defense);
 * 3. Validates 256-bit per-session token with `crypto.timingSafeEqual`;
 * 4. NEVER emits `Access-Control-Allow-Origin: *` — echoes validated `Origin` ONLY on
 *    CORS preflight or AFTER token authentication succeeds;
 * 5. Restricts `?token=` query authentication strictly to `GET` SSE/media/stage routes;
 *    all JSON & write routes require `X-Comfy-Scratch-Token` header.
 */
export async function startLocalStudioServer(
  options: LocalStudioServerOptions,
): Promise<LocalStudioServerInstance> {
  const dataDir = path.resolve(options.dataDir);
  const stateDir = path.join(dataDir, 'state');
  const fallbackSharedDir =
    options.fallbackSharedDir?.trim() ||
    (await resolveInitialAgySharedDir({
      dataDir,
      scanTimeoutMs: options.scanTimeoutMs,
      ...(options.autoDiscoverSharedDir !== undefined
        ? { autoDiscover: options.autoDiscoverSharedDir }
        : {}),
      ...(options.dshHome ? { dshHome: options.dshHome } : {}),
    }));

  const authToken = options.authToken?.trim() || generateSessionAuthToken();
  const capabilities: HostCapabilities = {
    ...(options.capabilities ?? AGY_HOST_CAPABILITIES),
  };

  let registeredPrefix = API_PREFIX;
  let routeHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;
  let registeredTools: readonly ComfyAgentToolDefinition[] = [];
  const disposeHooks: Array<() => void | Promise<void>> = [];
  const activeSockets = new Set<Socket>();

  let boundPort = 0;
  let windows = 0;
  let pendingWrites = 0;
  let writeRevision = 0;
  let stopping = false;
  const tickets = new Map<string, { expires: number; launch: LaunchOptions }>();
  const sessionSecret = generateSessionAuthToken();
  const contexts = new Map<string, { expires: number; launch: LaunchOptions }>();
  const pruneContexts = () => {
    const now = Date.now();
    for (const [id, item] of contexts) if (item.expires <= now) contexts.delete(id);
  };
  function issueAppLaunchTicket(launch: LaunchOptions = {}) {
    if (launch.platform === 'generic_mcp') {
      Object.assign(capabilities, { platform: 'generic_mcp', supportsChatBridge: false });
    }
    const now = Date.now();
    for (const [key, item] of tickets) if (item.expires <= now) tickets.delete(key);
    const ticket = randomBytes(24).toString('hex');
    tickets.set(ticket, { expires: now + 60_000, launch: { ...launch } });
    options.onLaunch?.();
    return `${origin}${APP_PATH}?ticket=${ticket}&view=${encodeURIComponent(launch.initialView ?? 'studio')}`;
  }

  async function serveApp(req: IncomingMessage, res: ServerResponse, url: URL) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    const denied = () => writeJsonResponse(res, 401, { error: 'Unauthorized' });
    const keys = url.searchParams.getAll('ticket');
    if (keys.length) {
      const key = keys[0]!;
      const item = tickets.get(key);
      if (keys.length !== 1 || !item || item.expires <= Date.now()) return denied();
      tickets.delete(key);
      pruneContexts();
      if (contexts.size >= 64) contexts.delete(contexts.keys().next().value!);
      const ctx = randomBytes(12).toString('hex');
      contexts.set(ctx, {expires:Date.now()+300_000, launch:item.launch});
      res.setHeader('set-cookie', `${APP_COOKIE}=${sessionSecret}; HttpOnly; SameSite=Strict; Path=${API_PREFIX}`);
      res.writeHead(303, { location: `${APP_PATH}?view=${encodeURIComponent(item.launch.initialView ?? 'studio')}&ctx=${ctx}` });
      res.end();
      return;
    }
    const cookies = (req.headers.cookie ?? '').split(';').map(c => c.trim()).filter(c => c.startsWith(APP_COOKIE + '='));
    if (cookies.length !== 1 || !isTimingSafeTokenEqual(cookies[0], APP_COOKIE + '=' + sessionSecret)) return denied();
    pruneContexts();
    const currentLaunch = contexts.get(url.searchParams.get('ctx') ?? '')?.launch ?? {};
    const view = url.searchParams.get('view');
    const payload = JSON.stringify({
      apiBaseUrl, authToken,
      initialView: view || currentLaunch.initialView || 'studio',
      loadedRecipe: currentLaunch.loadedRecipe,
      workspaceId: mounted.getHealthSnapshot().activeWorkspaceId,
      capabilities: { ...capabilities, platform: currentLaunch.platform ?? (options.instanceKey ? 'standalone_desktop' : 'generic_mcp'), supportsChatBridge: false },
    }).replaceAll('<', '\\u003c');
    const html = await readFile(options.appHtmlPath ?? path.resolve('dist/agy-plugin/ui/app.html'), 'utf8');
    const script = `<script>window.__COMFY_AGY_BOOTSTRAP__=${payload};</script>`;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(/<head\b/i.test(html)
      ? html.replace(/<head\b[^>]*>/i, head => head + script)
      : html.replace(/<html\b[^>]*>/i, tag => tag + '<head>' + script + '</head>'));
  }

  const storage = createFileBackedHostStorageAdapter({
    stateDir,
    fallbackSharedDir,
    persistState: true,
    ...(options.initialSettings ? { readBaseSettings: () => options.initialSettings! } : {}),
  });

  const adapter: ComfyHostAdapter = {
    capabilities,
    storage,
    registerHttpPrefix(prefix, handler) {
      registeredPrefix = prefix;
      routeHandler = handler;
      return () => {
        if (routeHandler === handler) {
          routeHandler = null;
        }
      };
    },
    registerAgentTools(definitions) {
      registeredTools = [...definitions];
      return () => {
        registeredTools = [];
      };
    },
    authorizeRequest(req): HostRequestAuthResult {
      const result = extractValidatedTokenFromRequest(req, authToken);
      if (!result.ok) {
        return {
          ok: false,
          status: 401,
          reason: 'Unauthorized: invalid or missing Comfy Scratch session token',
        };
      }
      return {
        ok: true,
        tokenAuthenticated: true,
      };
    },
    buildPopoutStageUrl() {
      const origin = `http://127.0.0.1:${boundPort}`;
      const stageUrl = `${origin}${API_PREFIX}/stage?token=${encodeURIComponent(authToken)}`;
      const payload: StagePopoutInfoPayload = {
        ok: true,
        mode: 'same_origin',
        browserAccessEnabled: true,
        relativeStagePath: 'comfy-scratch/stage',
        stageUrl,
        hintZh: '已在独立浏览器窗口打开实时预览舞台（本地鉴权环回桥）。',
      };
      return {
        url: stageUrl,
        reason: payload.hintZh,
        payload,
      };
    },
    onDispose(fn) {
      disposeHooks.push(fn);
    },
  };

  const server = createServer((req, res) => {
    void (async () => {
      res.setHeader('cross-origin-resource-policy', 'same-origin');
      // 1. Strict loopback Host header check (DNS rebinding guard)
      if (req.headersDistinct.host?.length !== 1 || !isAllowedLoopbackHostHeader(req.headers.host, boundPort)) {
        writeJsonResponse(res, 403, { ok: false, error: 'Forbidden Host header' });
        return;
      }

      const method = (req.method ?? 'GET').toUpperCase();
      const rawOrigin = req.headers.origin;
      const localOnly = capabilities.platform !== 'agy_mcp';
      const crossSite = (rawOrigin !== undefined && rawOrigin !== origin) ||
        (req.headers['sec-fetch-site'] !== undefined && !['same-origin', 'none'].includes(String(req.headers['sec-fetch-site'])));
      if (localOnly && crossSite) return writeJsonResponse(res, 403, { error: 'Forbidden origin' });

      if (options.instanceKey && method === 'HEAD' && req.url === APP_PATH + '/launch') {
        const nonce = req.headers['x-studio-challenge'];
        if (!crossSite && typeof nonce === 'string' && /^[a-f0-9]{32}$/.test(nonce)) {
          res.setHeader('x-studio-proof', createHmac('sha256', options.instanceKey)
            .update(nonce + ':' + process.pid).digest('hex'));
          res.writeHead(stopping ? 503 : 204);
          return res.end();
        }
      }
      if (stopping) return writeJsonResponse(res, 503, { error: 'Closing' });
      // 2. Strict CORS preflight (NEVER Access-Control-Allow-Origin: *)
      if (method === 'OPTIONS') {
        const requestedMethod = req.headers['access-control-request-method'];
        if (requestedMethod !== undefined &&
            (typeof requestedMethod !== 'string' || !ALLOWED_CORS_METHODS.includes(requestedMethod))) {
          writeJsonResponse(res, 403, { ok: false, error: 'Forbidden CORS preflight method' });
          return;
        }
        if (!isValidCorsOriginHeader(rawOrigin)) {
          writeJsonResponse(res, 403, { ok: false, error: 'Forbidden CORS preflight origin' });
          return;
        }
        res.statusCode = 204;
        res.setHeader('access-control-allow-origin', rawOrigin.trim());
        res.setHeader('vary', 'Origin');
        res.setHeader('access-control-allow-methods', ALLOWED_CORS_METHODS.join(', '));
        res.setHeader('access-control-allow-headers', ALLOWED_CORS_HEADERS);
        res.setHeader('access-control-max-age', '600');
        res.setHeader('cache-control', 'no-store');
        res.end();
        return;
      }

      let pathname = '/';
      try {
        pathname = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`).pathname;
      } catch {
        writeJsonResponse(res, 400, { ok: false, error: 'Malformed request URL' });
        return;
      }

      const matchesPrefix =
        pathname === registeredPrefix || pathname.startsWith(`${registeredPrefix}/`);
      if (!matchesPrefix || !routeHandler) {
        writeJsonResponse(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
        return;
      }

      if (pathname === APP_PATH && method === 'GET') {
        if (crossSite) return writeJsonResponse(res, 403, { error: 'Forbidden origin' });
        return serveApp(req, res, new URL(req.url!, origin));
      }
      if (options.instanceKey && pathname === APP_PATH + '/launch' && method === 'POST') {
        if (crossSite || !isTimingSafeTokenEqual(req.headers[COMFY_SCRATCH_AUTH_TOKEN_HEADER] as string, options.instanceKey)) {
          return writeJsonResponse(res, 401, { error: 'Unauthorized' });
        }
        let loadedRecipe: AgyLoadedRecipeNotice | undefined;
        try { loadedRecipe = reviewNotice(req.headers['x-studio-review']); }
        catch { return writeJsonResponse(res, 400, {error: 'Invalid review summary'}); }
        return writeJsonResponse(res, 200, { pid: process.pid,
          appUrl: issueAppLaunchTicket({ platform: 'standalone_desktop', loadedRecipe }) });
      }

      // 3. Attach narrow origin-echo CORS headers ONLY AFTER timing-safe token validation passes
      const tokenCheck = extractValidatedTokenFromRequest(req, authToken);
      if (tokenCheck.ok) {
        if (method === 'GET' && pathname === API_PREFIX + '/api/events') {
          options.onWindowsChanged?.(++windows);
          res.once('close', () => options.onWindowsChanged?.(--windows));
        }
        if (rawOrigin !== undefined) {
          if (!isValidCorsOriginHeader(rawOrigin)) {
            writeJsonResponse(res, 403, { ok: false, error: 'Forbidden Origin header' });
            return;
          }
          res.setHeader('access-control-allow-origin', rawOrigin.trim());
          res.setHeader('vary', 'Origin');
        }
        if (tokenCheck.source === 'query' && STAGE_PATHS.has(pathname)) {
          res.setHeader('set-cookie', `${STAGE_COOKIE}=${authToken}; HttpOnly; SameSite=Strict; Path=${STAGE_PATH}`);
        }
        if (pathname === `${API_PREFIX}/api/media/view`) {
          // Allow isolated MCP App iframe to render token-authenticated <img> previews
          res.setHeader('cross-origin-resource-policy', 'cross-origin');
        }
      }

      const write = tokenCheck.ok && (method === 'POST' || method === 'PUT');
      if (write) { pendingWrites++; writeRevision++; }
      try {
        await routeHandler(req, res);
      } catch (err) {
        writeJsonResponse(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : 'Internal local bridge error',
        });
      } finally {
        if (write) pendingWrites--;
      }
    })().catch(() => writeJsonResponse(res, 500, { error: 'Local studio unavailable' }));
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;

  server.on('connection', (socket: Socket) => {
    activeSockets.add(socket);
    socket.on('close', () => {
      activeSockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr.port !== 'number' || addr.port <= 0) {
        reject(new Error('Failed to bind ephemeral loopback port on 127.0.0.1'));
        return;
      }
      boundPort = addr.port;
      resolve();
    });
  });

  const defaultDshCandidate = path.join(os.homedir(), '.dsh');
  const isIsolatedTestSandbox =
    Boolean(process.env.VITEST) && !options.runtimeDeps?.dshHome && !process.env.DSH_HOME;
  const effectiveDshHome =
    options.runtimeDeps?.dshHome ??
    (process.env.DSH_HOME?.trim() ||
      (!isIsolatedTestSandbox && existsSync(defaultDshCandidate) ? defaultDshCandidate : undefined));

  const mounted = mountComfyScratchHost(adapter, {
    ...(options.autoDiscoverSharedDir === false ? { distroScanner: async () => [] } : {}),
    ...options.runtimeDeps,
    ...(effectiveDshHome ? { dshHome: effectiveDshHome } : {}),
    executionTrustContext: {
      ...(effectiveDshHome ? { dshHome: effectiveDshHome } : {}),
      hostStateDir: stateDir,
      ...options.runtimeDeps?.executionTrustContext,
    },
  });

  const origin = `http://127.0.0.1:${boundPort}`;
  const apiBaseUrl = `${origin}${API_PREFIX}`;
  let closed = false;

  return {
    server,
    issueAppLaunchTicket,
    get pendingWrites() { return pendingWrites; },
    get writeRevision() { return writeRevision; },
    stopAdmission() { stopping = true; },
    port: boundPort,
    origin,
    apiBaseUrl,
    authToken,
    dataDir,
    stateDir,
    fallbackSharedDir,
    capabilities,
    adapter,
    mounted,
    get tools() {
      return registeredTools;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const hook of disposeHooks.splice(0).reverse()) {
        await Promise.resolve(hook()).catch(() => {});
      }
      await mounted.dispose().catch(() => {});
      for (const socket of activeSockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
