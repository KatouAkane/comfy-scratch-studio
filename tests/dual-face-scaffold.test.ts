import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { describe, expect, it } from 'vitest';
import type { WebRoute } from '../src/dsh-ambient.js';
import * as hostPlugin from '../src/host/index.js';
import * as clientPlugin from '../src/client/index.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

interface MockResCapture {
  statusCode: number;
  headers: Record<string, string>;
  chunks: string[];
  writableEnded: boolean;
  setHeader(key: string, value: string): void;
  flushHeaders(): void;
  write(chunk: string): boolean;
  end(chunk?: string): void;
}

function createMockResponse(): MockResCapture {
  const res: MockResCapture = {
    statusCode: 200,
    headers: {},
    chunks: [],
    writableEnded: false,
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = String(value);
    },
    flushHeaders() {},
    write(chunk) {
      this.chunks.push(chunk);
      return true;
    },
    end(chunk?: string) {
      if (chunk) this.chunks.push(chunk);
      this.writableEnded = true;
    },
  };
  return res;
}

function createMockRequest(
  method: string,
  url: string,
  headers: IncomingHttpHeaders = {},
  body?: unknown,
): IncomingMessage {
  const emitter = new EventEmitter() as IncomingMessage;
  emitter.method = method;
  emitter.url = url;
  emitter.headers = headers;
  const serialized = body === undefined ? '' : JSON.stringify(body);
  (emitter as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
    if (serialized.length > 0) {
      yield Buffer.from(serialized, 'utf8');
    }
  };
  return emitter;
}

function createMockHostContext(rejectionFn: (headers: IncomingHttpHeaders) => 401 | 403 | undefined) {
  let registeredRoute: WebRoute | null = null;
  const effects: Array<() => void> = [];
  const listeners = new Map<string, Array<() => void>>();

  const ctx = {
    webServer: {
      register(route: WebRoute) {
        registeredRoute = route;
        return () => {
          registeredRoute = null;
        };
      },
    },
    connection: {
      requestRejection({ headers }: { headers: IncomingHttpHeaders }) {
        return rejectionFn(headers);
      },
    },
    tools: {
      register() {
        return () => {};
      },
    },
    effect(fn: () => void | (() => void)) {
      const cleanup = fn();
      if (typeof cleanup === 'function') effects.push(cleanup);
    },
    on(event: string, listener: () => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {};
    },
  } as unknown as Context;

  return {
    ctx,
    getRoute: () => registeredRoute,
    dispose: () => {
      for (const cleanup of effects) cleanup();
    },
  };
}

describe('Dual-face DSH plugin manifest, Host security fence & Client lifecycle', () => {
  it('enforces bare package name root row invariant in cordis.patch.yml and package.json', async () => {
    const pkg = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8')) as {
      name: string;
      exports: Record<string, unknown>;
      dsh: { bundle: { patch: string }; client: { platform: string; inject: string[] } };
    };
    const patchYml = await readFile(path.join(projectRoot, 'cordis.patch.yml'), 'utf8');

    expect(pkg.name).toBe('dsh-plugin-comfy-scratch');
    expect(pkg.exports['.']).toBeDefined();
    expect(pkg.exports['./client']).toBeDefined();
    expect(pkg.dsh.bundle.patch).toBe('./cordis.patch.yml');
    expect(pkg.dsh.client.platform).toBe('web');
    expect(pkg.dsh.client.inject).toContain('@deepseek-ai/dsh-client-ui-sidebar-right');
    expect(patchYml).toContain("name: 'dsh-plugin-comfy-scratch'");
    expect(hostPlugin.name).toBe('dsh-plugin-comfy-scratch');
    expect(clientPlugin.name).toBe('dsh-plugin-comfy-scratch');
  });

  it('supports schemastery .volatile() live references and .role("secret") on secret keys', () => {
    let currentTier: 'safe_720p' | 'balanced_864p' | 'high_1080p' = 'balanced_864p';
    const settings = hostPlugin.createHostSettingsReader({
      defaultTier: { get: () => currentTier },
      civitaiApiKey: { get: () => 'secret-token-123' },
    });

    expect(settings.defaultTier).toBe('balanced_864p');
    currentTier = 'safe_720p';
    expect(settings.defaultTier).toBe('safe_720p');
    expect(settings.civitaiApiKey).toBe('secret-token-123');
    expect(hostPlugin.liveValue({ get: () => 42 })).toBe(42);
    expect(hostPlugin.liveValue(99)).toBe(99);

    const parsedDefaults = hostPlugin.Config({});
    expect(hostPlugin.liveValue(parsedDefaults.watchdogSilentMs)).toBe(600_000);
    expect(hostPlugin.liveValue(parsedDefaults.autoPurgeIdleMs)).toBe(15_000);
    expect(hostPlugin.Config.dict?.civitaiApiKey?.meta.role).toBe('secret');
    expect(hostPlugin.Config.dict?.hfToken?.meta.role).toBe('secret');
    expect(hostPlugin.Config.dict?.cloudTrainerApiKey?.meta.role).toBe('secret');
  });

  it('enforces requestRejection auth fence, sec-fetch-site CSRF guard, and SSE snapshot stream with cleanup', async () => {
    const harness = createMockHostContext((headers) =>
      headers['x-dsh-desktop-renderer'] === 'valid' ? undefined : 401,
    );
    hostPlugin.apply(harness.ctx, {});
    const route = harness.getRoute();
    expect(route?.kind).toBe('prefix');
    expect(route?.path).toBe('/comfy-scratch');

    // 1. Unauthenticated GET rejected with 401
    const unauthRes = createMockResponse();
    await route!.handler(
      createMockRequest('GET', '/comfy-scratch/api/health', {}),
      unauthRes as unknown as ServerResponse,
    );
    expect(unauthRes.statusCode).toBe(401);

    // 2. Authenticated GET /health succeeds
    const healthRes = createMockResponse();
    await route!.handler(
      createMockRequest('GET', '/comfy-scratch/api/health', { 'x-dsh-desktop-renderer': 'valid' }),
      healthRes as unknown as ServerResponse,
    );
    expect(healthRes.statusCode).toBe(200);
    const healthPayload = JSON.parse(healthRes.chunks.join('')) as { ok: boolean; plugin: string };
    expect(healthPayload.ok).toBe(true);
    expect(healthPayload.plugin).toBe('dsh-plugin-comfy-scratch');

    // 3. Cross-site POST rejected with 403 even with valid session token
    const csrfRes = createMockResponse();
    await route!.handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/workspace/preset',
        { 'x-dsh-desktop-renderer': 'valid', 'sec-fetch-site': 'cross-site' },
        { presetId: 'delicate_brush_anime_wallpaper' },
      ),
      csrfRes as unknown as ServerResponse,
    );
    expect(csrfRes.statusCode).toBe(403);

    // 4. Same-origin POST succeeds and updates active workspace
    const okPostRes = createMockResponse();
    await route!.handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/workspace/preset',
        { 'x-dsh-desktop-renderer': 'valid', 'sec-fetch-site': 'same-origin' },
        { presetId: 'delicate_brush_anime_wallpaper' },
      ),
      okPostRes as unknown as ServerResponse,
    );
    expect(okPostRes.statusCode).toBe(200);
    expect(okPostRes.chunks.join('')).toContain('delicate_brush_anime_wallpaper');

    // 5. SSE stream sets no-store, no-transform and emits initial snapshot frame with id: 1+, then closes on dispose
    const sseReq = createMockRequest('GET', '/comfy-scratch/api/events', {
      'x-dsh-desktop-renderer': 'valid',
    });
    const sseRes = createMockResponse();
    await route!.handler(sseReq, sseRes as unknown as ServerResponse);
    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.headers['content-type']).toContain('text/event-stream');
    expect(sseRes.headers['cache-control']).toBe('no-store, no-transform');
    const sseText = sseRes.chunks.join('');
    expect(sseText).toContain('event: snapshot');
    expect(sseText).toContain('"type":"snapshot"');
    expect(sseRes.writableEnded).toBe(false);

    harness.dispose();
    expect(sseRes.writableEnded).toBe(true);
  });

  it('registers client right tab (keepMounted), left panel, and cleans up scoped styles on dispose', () => {
    const cleanups: Array<() => void> = [];
    const registeredRightTabs: Array<Record<string, unknown>> = [];
    const registeredSlots: Array<Record<string, unknown>> = [];
    let betterSidebarRequested = false;

    const mockClientCtx = {
      effect(fn: () => void | (() => void)) {
        const dispose = fn();
        if (typeof dispose === 'function') cleanups.push(dispose);
      },
      locale: {
        register() {
          return () => {};
        },
        bind() {
          return (key: string) => key;
        },
      },
      sidebarRightTabs: {
        register(def: Record<string, unknown>) {
          registeredRightTabs.push(def);
          return () => {};
        },
      },
      slots: {
        inject(_slotName: string, factory: () => () => void) {
          return factory();
        },
        register(opts: Record<string, unknown>) {
          registeredSlots.push(opts);
          return () => {};
        },
      },
      inject(deps: string[]) {
        if (deps.includes('betterSidebar')) {
          betterSidebarRequested = true;
        }
      },
    } as unknown as Context;

    clientPlugin.apply(mockClientCtx);
    expect(registeredRightTabs.length).toBe(1);
    expect(registeredRightTabs[0]?.id).toBe('dsh-plugin-comfy-scratch');
    expect(registeredRightTabs[0]?.keepMounted).toBe(true);
    expect(registeredSlots.some((s) => s.name === 'sidebar.right.pane.tab')).toBe(true);
    expect(registeredSlots.some((s) => s.name === 'sidebar.panellist')).toBe(true);
    expect(registeredSlots.some((s) => s.name === 'main' && s.key === 'comfy-scratch')).toBe(true);
    expect(betterSidebarRequested).toBe(true);
    expect(clientPlugin.COMFY_SCRATCH_BASE_CSS).toContain('body[data-ds-dark-theme]');
    expect(clientPlugin.COMFY_SCRATCH_BASE_CSS).toContain('corner-shape: round');

    for (const fn of cleanups) fn();
  });
});
