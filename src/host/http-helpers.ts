import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { isValidSweepAxisKind, SweepPlanError } from '../compiler/index.js';
import type {
  BatchSweepPlanRequest,
  ScratchWorkspaceAst,
  SeedDrawCount,
  SimulatorMode,
  SseEventType,
  StagePopoutInfoPayload,
  SweepAxisSpec,
} from '../shared/index.js';
import { API_PREFIX } from './host-settings.js';

export const WRITE_METHODS = new Set(['POST', 'PUT', 'DELETE']);
export const ALLOWED_MEDIA_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
export const ALLOWED_MEDIA_TYPES = new Set(['output', 'temp', 'input', 'gallery']);
export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
export const SSE_REPLAY_BUFFER_LIMIT = 64;
export const MAX_SSE_CLIENTS = 32;
export const REPLAYABLE_ALERT_EVENTS = new Set<SseEventType>(['watchdog_deadlock', 'vram_purged']);

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

export function resolveDynamicHostOrigin(ctx: Context, req: IncomingMessage): string | undefined {
  try {
    const webApp = typeof ctx.get === 'function' ? ctx.get('webApp') : undefined;
    const advertised = webApp?.getAdvertisedUrl?.();
    if (typeof advertised === 'string' && advertised.trim()) {
      return new URL(advertised).origin;
    }
  } catch {
    // fallback to webServer.getOrigin
  }
  try {
    const origin = ctx.webServer.getOrigin?.();
    if (typeof origin === 'string' && origin.trim()) {
      return new URL(origin).origin;
    }
  } catch {
    // fallback to request host header
  }
  const hostHeader = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
  if (typeof hostHeader === 'string' && hostHeader.trim()) {
    const proto = ctx.webServer.protocol === 'https:' ? 'https:' : 'http:';
    try {
      return new URL(`${proto}//${hostHeader.trim()}`).origin;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function buildStagePopoutInfo(ctx: Context, req: IncomingMessage): StagePopoutInfoPayload {
  const origin = resolveDynamicHostOrigin(ctx, req);
  const hostAuthority = origin ? new URL(origin).host : undefined;
  const browserAccessEnabled =
    typeof ctx.webServer.permits === 'function'
      ? ctx.webServer.permits({
          headers: hostAuthority ? { host: hostAuthority } : {},
          url: `${API_PREFIX}/stage`,
        })
      : true;

  if (!origin) {
    return {
      ok: true,
      mode: 'same_origin',
      browserAccessEnabled,
      relativeStagePath: 'comfy-scratch/stage',
      hintZh: '同源 Web 模式可直接打开独立预览小窗。',
    };
  }

  const rawStageUrl = `${origin}${API_PREFIX}/stage`;
  if (!browserAccessEnabled) {
    return {
      ok: true,
      mode: 'native_float_only',
      browserAccessEnabled: false,
      relativeStagePath: 'comfy-scratch/stage',
      hintZh:
        '桌面端当前关闭了「允许浏览器访问」，已为你优先启用零端口原生浮窗；如需跨屏 OS 独立窗，可在 DSH 设置开启官方「浏览器访问」。',
    };
  }

  if (typeof ctx.connection?.authenticatedUrl === 'function') {
    const stageUrl = ctx.connection.authenticatedUrl(rawStageUrl);
    const authEntryUrl = ctx.connection.authenticatedUrl(`${origin}/`);
    return {
      ok: true,
      mode: 'browser_auth',
      browserAccessEnabled: true,
      relativeStagePath: 'comfy-scratch/stage',
      stageUrl,
      authEntryUrl,
      hintZh: '已复用宿主官方 BrowserAuth 通道（零额外端口）打开独立预览窗。',
    };
  }

  return {
    ok: true,
    mode: 'same_origin',
    browserAccessEnabled: true,
    relativeStagePath: 'comfy-scratch/stage',
    stageUrl: rawStageUrl,
    hintZh: '已就绪同源独立预览窗。',
  };
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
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

export function parseUrl(req: IncomingMessage): URL {
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1');
  } catch {
    return new URL('http://127.0.0.1/');
  }
}

export function isScratchWorkspaceCandidate(raw: unknown): raw is ScratchWorkspaceAst {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (
    obj.schemaVersion !== 1 ||
    typeof obj.workspaceId !== 'string' ||
    typeof obj.rootHatId !== 'string' ||
    !obj.blocks ||
    typeof obj.blocks !== 'object' ||
    Array.isArray(obj.blocks)
  ) {
    return false;
  }
  // Wave 2A P2-1: reject hand-edited payloads with an illegal gate or a dangling root hat
  const rootHat = (obj.blocks as Record<string, unknown>)[obj.rootHatId];
  return (
    (obj.gateMode === 'review_first' || obj.gateMode === 'auto_run') &&
    Boolean(rootHat && typeof rootHat === 'object' && !Array.isArray(rootHat))
  );
}

export function parseSweepAxisFromBody(raw: unknown, label: string): SweepAxisSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SweepPlanError('E_SWEEP_INVALID_AXIS', `${label} 必须是合法对象。`);
  }
  const rec = raw as Record<string, unknown>;
  if (!isValidSweepAxisKind(rec.kind)) {
    throw new SweepPlanError('E_SWEEP_INVALID_AXIS', `${label}.kind 非法：${String(rec.kind)}`);
  }
  const values = Array.isArray(rec.values)
    ? rec.values.filter((v): v is number | string => typeof v === 'number' || typeof v === 'string')
    : [];
  return {
    kind: rec.kind,
    values,
    ...(typeof rec.labelZh === 'string' && rec.labelZh.trim() ? { labelZh: rec.labelZh.trim() } : {}),
    ...(typeof rec.targetBlockId === 'string' && rec.targetBlockId.trim()
      ? { targetBlockId: rec.targetBlockId.trim() }
      : {}),
    ...(rec.promptVariantMode === 'append_suffix' || rec.promptVariantMode === 'replace_segment'
      ? { promptVariantMode: rec.promptVariantMode }
      : {}),
    ...(typeof rec.promptReplaceTarget === 'string' && rec.promptReplaceTarget.trim()
      ? { promptReplaceTarget: rec.promptReplaceTarget.trim() }
      : {}),
  };
}

export function parseBatchSweepRequestBody(body: Record<string, unknown>): BatchSweepPlanRequest {
  const mode = body.mode === 'seed_draw' || body.mode === 'xy_grid' ? body.mode : null;
  if (!mode) {
    throw new SweepPlanError(
      'E_SWEEP_INVALID_MODE',
      `缺少或非法批次 mode（${String(body.mode)}），仅支持 seed_draw 或 xy_grid。`,
    );
  }
  const targetQueue: 'normal' | 'idle' = body.targetQueue === 'idle' ? 'idle' : 'normal';
  const generatePoster = body.generatePoster !== false;
  const titleZh =
    typeof body.titleZh === 'string' && body.titleZh.trim() ? body.titleZh.trim() : undefined;
  const baseSeed =
    typeof body.baseSeed === 'number' && Number.isFinite(body.baseSeed)
      ? Math.trunc(body.baseSeed)
      : undefined;
  const workspace = isScratchWorkspaceCandidate(body.workspace) ? body.workspace : undefined;

  if (mode === 'seed_draw') {
    const rawCount =
      typeof body.seedDrawCount === 'number' && Number.isFinite(body.seedDrawCount)
        ? Math.trunc(body.seedDrawCount)
        : 4;
    return {
      mode: 'seed_draw',
      seedDrawCount: rawCount as SeedDrawCount,
      targetQueue,
      generatePoster,
      ...(baseSeed !== undefined ? { baseSeed } : {}),
      ...(titleZh ? { titleZh } : {}),
      ...(workspace ? { workspace } : {}),
    };
  }

  const xAxis = parseSweepAxisFromBody(body.xAxis, 'xAxis');
  const yAxis =
    body.yAxis !== undefined && body.yAxis !== null
      ? parseSweepAxisFromBody(body.yAxis, 'yAxis')
      : undefined;

  return {
    mode: 'xy_grid',
    xAxis,
    ...(yAxis ? { yAxis } : {}),
    targetQueue,
    generatePoster,
    ...(baseSeed !== undefined ? { baseSeed } : {}),
    ...(titleZh ? { titleZh } : {}),
    ...(workspace ? { workspace } : {}),
  };
}

export function hydrateWorkspaceForInstalledKreaWeights(
  ast: ScratchWorkspaceAst,
  sharedDir: string,
  simulatorMode: SimulatorMode,
): ScratchWorkspaceAst {
  if (simulatorMode !== 'disabled' || !sharedDir) return ast;
  const hasFp8 =
    existsSync(path.join(sharedDir, 'models', 'unet', 'krea2_turbo_fp8_scaled.safetensors')) ||
    existsSync(
      path.join(sharedDir, 'models', 'diffusion_models', 'krea2_turbo_fp8_scaled.safetensors'),
    );
  if (hasFp8) return ast;
  const hasNvfp4 =
    existsSync(path.join(sharedDir, 'models', 'unet', 'krea2_turbo_nvfp4.safetensors')) ||
    existsSync(path.join(sharedDir, 'models', 'diffusion_models', 'krea2_turbo_nvfp4.safetensors'));
  if (!hasNvfp4) return ast;

  let mutated = false;
  const nextBlocks: Record<string, (typeof ast.blocks)[string]> = { ...ast.blocks };
  for (const [id, block] of Object.entries(ast.blocks)) {
    if (
      block.kind === 'model_krea2_loader' &&
      (block.params.unetName === 'krea2_turbo_fp8_scaled.safetensors' || !block.params.unetName)
    ) {
      nextBlocks[id] = {
        ...block,
        params: {
          ...block.params,
          unetName: 'krea2_turbo_nvfp4.safetensors',
          weightDtype: 'default',
          clipType: 'krea2',
        },
      };
      mutated = true;
    }
  }
  return mutated ? { ...ast, blocks: nextBlocks } : ast;
}

export function formatDetectedNvidiaGpuLabel(rawLine: string): string | null {
  const firstLine = rawLine
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (!firstLine) return null;
  const parts = firstLine.split(',').map((s) => s.trim());
  const rawName = parts[0] ?? '';
  if (!rawName) return null;
  const shortName = rawName
    .replace(/^NVIDIA\s+GeForce\s+/i, '')
    .replace(/^NVIDIA\s+/i, '')
    .replace(/\s+GPU$/i, '')
    .trim();
  const memMib = Number.parseFloat(parts[1] ?? '');
  if (Number.isFinite(memMib) && memMib > 0) {
    const gb = Math.max(1, Math.round(memMib / 1024));
    return `${shortName} (${gb}G CUDA)`;
  }
  return `${shortName} (CUDA)`;
}
