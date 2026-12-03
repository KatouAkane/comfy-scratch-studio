import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { LiveConfigValue } from '../dsh-ambient.js';
import {
  buildPresetWorkspaceAst,
  QUICK_STYLE_PRESETS,
  type BackendProcessState,
  type ExecutionGateMode,
  type HardwareTierId,
  type HealthSnapshotPayload,
  type QuickStylePresetId,
  type ScratchWorkspaceAst,
  type SimulatorMode,
  type SseEventEnvelope,
  type SseEventType,
} from '../shared/index.js';

export const PLUGIN_VERSION = '0.1.0';
export const API_PREFIX = '/comfy-scratch';

/** Cordis root plugin name — must match bare package name for dsh-client-modules. */
export const name = 'dsh-plugin-comfy-scratch';

/** Required Host services (agents/settings resolved optionally via ctx.get). */
export const inject = ['webServer', 'connection', 'tools'] as const;

export const Config = z.object({
  comfyBaseUrl: z.string().default('http://127.0.0.1:8188').volatile(),
  comfyInstallDir: z.string().default('E:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI').volatile(),
  comfySharedDir: z.string().default('E:\\Comfy-Desktop\\ComfyUI-Shared').volatile(),
  simulatorMode: z
    .union([z.const('disabled'), z.const('rx9070xt_twin')])
    .default('rx9070xt_twin')
    .volatile(),
  defaultGateMode: z
    .union([z.const('review_first'), z.const('auto_run')])
    .default('review_first')
    .volatile(),
  defaultTier: z
    .union([z.const('safe_720p'), z.const('balanced_864p'), z.const('high_1080p')])
    .default('balanced_864p')
    .volatile(),
  watchdogSilentMs: z.number().min(1_000).default(600_000).volatile(),
  autoPurgeIdleMs: z.number().min(0).default(15_000).volatile(),
  belowNormalPriority: z.boolean().default(true).volatile(),
  proxyUrl: z.string().default('').volatile(),
  civitaiApiKey: z.string().default('').role('secret').volatile(),
  hfToken: z.string().default('').role('secret').volatile(),
  cloudTrainerApiKey: z.string().default('').role('secret').volatile(),
});

export interface HostPluginRawConfig {
  readonly comfyBaseUrl?: LiveConfigValue<string>;
  readonly comfyInstallDir?: LiveConfigValue<string>;
  readonly comfySharedDir?: LiveConfigValue<string>;
  readonly simulatorMode?: LiveConfigValue<SimulatorMode>;
  readonly defaultGateMode?: LiveConfigValue<ExecutionGateMode>;
  readonly defaultTier?: LiveConfigValue<HardwareTierId>;
  readonly watchdogSilentMs?: LiveConfigValue<number>;
  readonly autoPurgeIdleMs?: LiveConfigValue<number>;
  readonly belowNormalPriority?: LiveConfigValue<boolean>;
  readonly proxyUrl?: LiveConfigValue<string>;
  readonly civitaiApiKey?: LiveConfigValue<string>;
  readonly hfToken?: LiveConfigValue<string>;
  readonly cloudTrainerApiKey?: LiveConfigValue<string>;
}

export interface ResolvedHostSettings {
  readonly comfyBaseUrl: string;
  readonly comfyInstallDir: string;
  readonly comfySharedDir: string;
  readonly simulatorMode: SimulatorMode;
  readonly defaultGateMode: ExecutionGateMode;
  readonly defaultTier: HardwareTierId;
  readonly watchdogSilentMs: number;
  readonly autoPurgeIdleMs: number;
  readonly belowNormalPriority: boolean;
  readonly proxyUrl: string;
  readonly civitaiApiKey: string;
  readonly hfToken: string;
  readonly cloudTrainerApiKey: string;
}

/** Reads either a plain value or a schemastery `.volatile()` live reference. */
export function liveValue<T>(value: LiveConfigValue<T> | undefined): T | undefined {
  if (
    value !== null &&
    value !== undefined &&
    typeof value === 'object' &&
    'get' in value &&
    typeof (value as { get?: unknown }).get === 'function'
  ) {
    return (value as { get(): T }).get();
  }
  return value as T | undefined;
}

export function createHostSettingsReader(config?: HostPluginRawConfig): ResolvedHostSettings {
  const raw = config ?? {};
  const str = (v: LiveConfigValue<string> | undefined, fallback: string): string => {
    const resolved = liveValue(v);
    return typeof resolved === 'string' ? resolved : fallback;
  };
  const num = (v: LiveConfigValue<number> | undefined, fallback: number): number => {
    const resolved = liveValue(v);
    return typeof resolved === 'number' && Number.isFinite(resolved) ? resolved : fallback;
  };
  const bool = (v: LiveConfigValue<boolean> | undefined, fallback: boolean): boolean => {
    const resolved = liveValue(v);
    return typeof resolved === 'boolean' ? resolved : fallback;
  };

  return {
    get comfyBaseUrl() {
      return str(raw.comfyBaseUrl, 'http://127.0.0.1:8188');
    },
    get comfyInstallDir() {
      return str(raw.comfyInstallDir, 'E:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI');
    },
    get comfySharedDir() {
      return str(raw.comfySharedDir, 'E:\\Comfy-Desktop\\ComfyUI-Shared');
    },
    get simulatorMode(): SimulatorMode {
      const resolved = liveValue(raw.simulatorMode);
      return resolved === 'disabled' || resolved === 'rx9070xt_twin' ? resolved : 'rx9070xt_twin';
    },
    get defaultGateMode(): ExecutionGateMode {
      const resolved = liveValue(raw.defaultGateMode);
      return resolved === 'auto_run' || resolved === 'review_first' ? resolved : 'review_first';
    },
    get defaultTier(): HardwareTierId {
      const resolved = liveValue(raw.defaultTier);
      return resolved === 'safe_720p' || resolved === 'balanced_864p' || resolved === 'high_1080p'
        ? resolved
        : 'balanced_864p';
    },
    get watchdogSilentMs() {
      return Math.max(1_000, num(raw.watchdogSilentMs, 600_000));
    },
    get autoPurgeIdleMs() {
      return Math.max(0, num(raw.autoPurgeIdleMs, 15_000));
    },
    get belowNormalPriority() {
      return bool(raw.belowNormalPriority, true);
    },
    get proxyUrl() {
      return str(raw.proxyUrl, '');
    },
    get civitaiApiKey() {
      return str(raw.civitaiApiKey, '');
    },
    get hfToken() {
      return str(raw.hfToken, '');
    },
    get cloudTrainerApiKey() {
      return str(raw.cloudTrainerApiKey, '');
    },
  };
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'DELETE']);
const ALLOWED_SEC_FETCH_SITES = new Set(['same-origin', 'none']);
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { status: 413 });
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('Expected JSON object body'), { status: 400 });
  }
  return parsed as Record<string, unknown>;
}

function pathnameOf(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  } catch {
    return '/';
  }
}

export function apply(ctx: Context, config?: HostPluginRawConfig): void {
  const settings = createHostSettingsReader(config);
  const backendState: BackendProcessState = 'cold_stopped';
  let activeWorkspace: ScratchWorkspaceAst = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
    gateMode: settings.defaultGateMode,
    tier: settings.defaultTier,
  });

  let eventSeq = 0;
  const sseClients = new Set<ServerResponse>();

  const buildHealthSnapshot = (): HealthSnapshotPayload => ({
    ok: true,
    plugin: name,
    version: PLUGIN_VERSION,
    simulatorMode: settings.simulatorMode,
    backendState,
    defaultGateMode: settings.defaultGateMode,
    defaultTier: settings.defaultTier,
    activeWorkspaceId: activeWorkspace.workspaceId,
    queueDepth: 0,
    idleQueueDepth: 0,
  });

  const formatSseFrame = <T,>(type: SseEventType, payload: T): string => {
    eventSeq += 1;
    const envelope: SseEventEnvelope<T> = {
      seq: eventSeq,
      type,
      timestamp: new Date().toISOString(),
      payload,
    };
    return `id: ${eventSeq}\nevent: ${type}\ndata: ${JSON.stringify(envelope)}\n\n`;
  };

  const broadcastSse = <T,>(type: SseEventType, payload: T): void => {
    if (sseClients.size === 0) return;
    const frame = formatSseFrame(type, payload);
    for (const clientRes of sseClients) {
      if (!clientRes.writableEnded) {
        clientRes.write(frame);
      }
    }
  };

  ctx.on('loader/volatile-update', () => {
    broadcastSse('snapshot', {
      health: buildHealthSnapshot(),
      workspace: activeWorkspace,
    });
  });

  ctx.effect(() => {
    const unregisterRoute = ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: async (req, res) => {
        // Mandatory DSH security fence (PROJECT_RULES.md §6.3)
        const rejection = ctx.connection.requestRejection({ headers: req.headers });
        if (rejection !== undefined) {
          sendJson(res, rejection, { ok: false, error: 'Unauthorized' });
          return;
        }

        const method = (req.method ?? 'GET').toUpperCase();
        if (WRITE_METHODS.has(method)) {
          const secFetchSite = req.headers['sec-fetch-site'];
          const siteValue = Array.isArray(secFetchSite) ? secFetchSite[0] : secFetchSite;
          if (typeof siteValue === 'string' && !ALLOWED_SEC_FETCH_SITES.has(siteValue.toLowerCase())) {
            sendJson(res, 403, { ok: false, error: 'Forbidden cross-site write request' });
            return;
          }
        }

        const pathname = pathnameOf(req);

        if (method === 'GET' && pathname === `${API_PREFIX}/api/health`) {
          sendJson(res, 200, buildHealthSnapshot());
          return;
        }

        if (method === 'GET' && pathname === `${API_PREFIX}/api/workspace`) {
          sendJson(res, 200, { ok: true, workspace: activeWorkspace });
          return;
        }

        if (method === 'POST' && pathname === `${API_PREFIX}/api/workspace/preset`) {
          try {
            const body = await readJsonBody(req);
            const presetId = body.presetId as QuickStylePresetId | undefined;
            if (!presetId || !Object.prototype.hasOwnProperty.call(QUICK_STYLE_PRESETS, presetId)) {
              sendJson(res, 400, { ok: false, error: 'Unknown quick style presetId' });
              return;
            }
            const tier =
              body.tier === 'safe_720p' || body.tier === 'balanced_864p' || body.tier === 'high_1080p'
                ? body.tier
                : settings.defaultTier;
            activeWorkspace = buildPresetWorkspaceAst(presetId, {
              gateMode: activeWorkspace.gateMode,
              tier,
            });
            broadcastSse('workspace_updated', { workspace: activeWorkspace });
            sendJson(res, 200, { ok: true, workspace: activeWorkspace });
          } catch (err) {
            const status =
              typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number'
                ? err.status
                : 400;
            sendJson(res, status, {
              ok: false,
              error: err instanceof Error ? err.message : 'Invalid request payload',
            });
          }
          return;
        }

        if (method === 'GET' && pathname === `${API_PREFIX}/api/events`) {
          res.statusCode = 200;
          res.setHeader('content-type', 'text/event-stream; charset=utf-8');
          res.setHeader('cache-control', 'no-store, no-transform');
          res.setHeader('connection', 'keep-alive');
          res.setHeader('x-accel-buffering', 'no');
          res.flushHeaders?.();

          sseClients.add(res);
          res.write(
            formatSseFrame('snapshot', {
              health: buildHealthSnapshot(),
              workspace: activeWorkspace,
            }),
          );

          req.on('close', () => {
            sseClients.delete(res);
          });
          return;
        }

        sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
      },
    });

    return () => {
      unregisterRoute();
      for (const clientRes of sseClients) {
        if (!clientRes.writableEnded) {
          clientRes.end();
        }
      }
      sseClients.clear();
    };
  });
}
