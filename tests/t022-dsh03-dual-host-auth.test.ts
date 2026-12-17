import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMarketIndexObject } from '../scripts/build-market-index.mjs';
import { createHostTransport } from '../src/client/store/host-transport.js';
import type { DshWebRequestPeer, WebRoute } from '../src/dsh-ambient.js';
import * as hostPlugin from '../src/host/index.js';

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
  return {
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

function createDualVersionMockContext(connection?: Record<string, unknown>) {
  let registeredRoute: WebRoute | null = null;
  const cleanups: Array<() => void> = [];

  const ctx = {
    webServer: {
      register(route: WebRoute) {
        registeredRoute = route;
        return () => {
          registeredRoute = null;
        };
      },
      getOrigin() {
        return 'http://127.0.0.1:4690';
      },
      permits() {
        return true;
      },
    },
    ...(connection !== undefined ? { connection } : {}),
    tools: {
      register() {
        return () => {};
      },
    },
    effect(fn: () => void | (() => void)) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return () => {};
    },
    on() {
      return () => {};
    },
  } as unknown as Context;

  return {
    ctx,
    getRoute: () => registeredRoute,
    dispose: () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
  };
}

const activeDisposers: Array<() => void> = [];

afterEach(() => {
  vi.unstubAllGlobals();
  while (activeDisposers.length > 0) {
    activeDisposers.pop()?.();
  }
});

describe('v0.4.0 DSH 0.2.x / 0.3.0-rc.1 dual-host auth & safe transport parsing', () => {
  it('supports DSH 0.2.x legacy ctx.connection.requestRejection with bound `this` and rejects unauthorized requests', async () => {
    const legacyConnection = {
      expectedToken: 'legacy-ok',
      calls: 0,
      requestRejection(this: { expectedToken: string; calls: number }, { headers }: { headers: IncomingHttpHeaders }) {
        this.calls += 1;
        if (headers['x-dsh-desktop-renderer'] === this.expectedToken) return undefined;
        return headers['x-forbidden'] === '1' ? 403 : 401;
      },
    };
    const harness = createDualVersionMockContext(legacyConnection);
    hostPlugin.apply(harness.ctx, {});
    activeDisposers.push(harness.dispose);
    const route = harness.getRoute();
    expect(route).not.toBeNull();

    // 401 when missing header
    const res401 = createMockResponse();
    await route!.handler(
      createMockRequest('GET', '/comfy-scratch/api/health', {}),
      res401 as unknown as ServerResponse,
    );
    expect(res401.statusCode).toBe(401);

    // 403 when legacy host returns 403
    const res403 = createMockResponse();
    await route!.handler(
      createMockRequest('GET', '/comfy-scratch/api/health', { 'x-forbidden': '1' }),
      res403 as unknown as ServerResponse,
    );
    expect(res403.statusCode).toBe(403);

    // 200 when legacy requestRejection permits (2-argument call without peer)
    const res200 = createMockResponse();
    await route!.handler(
      createMockRequest('GET', '/comfy-scratch/api/health', { 'x-dsh-desktop-renderer': 'legacy-ok' }),
      res200 as unknown as ServerResponse,
    );
    expect(res200.statusCode).toBe(200);
    const payload = JSON.parse(res200.chunks.join('')) as { ok: boolean; version: string };
    expect(payload.ok).toBe(true);
    expect(payload.version).toBe('0.4.0');
    expect(legacyConnection.calls).toBe(3);
  });

  it('supports DSH 0.3.0-rc.1 WebServer 3rd-arg peer contract without requestRejection (no TypeError / empty 400)', async () => {
    // Case A: ctx.connection exists as an object without requestRejection (DSH 0.3.0-rc.1)
    const harness = createDualVersionMockContext({});
    hostPlugin.apply(harness.ctx, {});
    activeDisposers.push(harness.dispose);
    const route = harness.getRoute();
    expect(route).not.toBeNull();

    const activeController = new AbortController();
    const activePeer: DshWebRequestPeer = { signal: activeController.signal };

    // 1. Active peer succeeds on GET /api/health
    const okGetRes = createMockResponse();
    await route!.handler(
      createMockRequest('GET', '/comfy-scratch/api/health', {}),
      okGetRes as unknown as ServerResponse,
      activePeer,
    );
    expect(okGetRes.statusCode).toBe(200);
    expect(JSON.parse(okGetRes.chunks.join(''))).toMatchObject({ ok: true, version: '0.4.0' });

    // 2. Active peer succeeds on same-origin POST and still enforces CSRF guard
    const okPostRes = createMockResponse();
    await route!.handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/workspace/preset',
        { 'sec-fetch-site': 'same-origin' },
        { presetId: 'delicate_brush_anime_wallpaper' },
      ),
      okPostRes as unknown as ServerResponse,
      activePeer,
    );
    expect(okPostRes.statusCode).toBe(200);

    const crossSiteRes = createMockResponse();
    await route!.handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/workspace/preset',
        { 'sec-fetch-site': 'cross-site' },
        { presetId: 'delicate_brush_anime_wallpaper' },
      ),
      crossSiteRes as unknown as ServerResponse,
      activePeer,
    );
    expect(crossSiteRes.statusCode).toBe(403);

    // 3. Aborted peer is rejected with 401 JSON
    const abortedController = new AbortController();
    abortedController.abort();
    const abortedRes = createMockResponse();
    await route!.handler(
      createMockRequest('GET', '/comfy-scratch/api/health', {}),
      abortedRes as unknown as ServerResponse,
      { signal: abortedController.signal },
    );
    expect(abortedRes.statusCode).toBe(401);
    expect(JSON.parse(abortedRes.chunks.join(''))).toMatchObject({ ok: false, error: 'Unauthorized' });

    // 4. Missing peer (undefined) is fail-closed with 401 JSON
    const missingPeerRes = createMockResponse();
    await route!.handler(
      createMockRequest('GET', '/comfy-scratch/api/health', {}),
      missingPeerRes as unknown as ServerResponse,
    );
    expect(missingPeerRes.statusCode).toBe(401);
    expect(JSON.parse(missingPeerRes.chunks.join(''))).toMatchObject({ ok: false, error: 'Unauthorized' });

    // Case B: ctx.connection completely absent also works cleanly (including /api/stage/popout-info)
    const noConnHarness = createDualVersionMockContext(undefined);
    hostPlugin.apply(noConnHarness.ctx, {});
    activeDisposers.push(noConnHarness.dispose);
    const noConnRoute = noConnHarness.getRoute();
    const popoutRes = createMockResponse();
    await noConnRoute!.handler(
      createMockRequest('GET', '/comfy-scratch/api/stage/popout-info', {}),
      popoutRes as unknown as ServerResponse,
      { signal: new AbortController().signal },
    );
    expect(popoutRes.statusCode).toBe(200);
    expect(JSON.parse(popoutRes.chunks.join(''))).toMatchObject({ ok: true, mode: 'same_origin' });
  });

  it('cleans up per-request peer WeakMap entry after route handler completes', async () => {
    const harness = createDualVersionMockContext({});
    const adapter = hostPlugin.createDshHostAdapter(harness.ctx, {});
    const req = createMockRequest('GET', '/comfy-scratch/api/health', {});
    const res = createMockResponse();
    let authInsideHandler: boolean | null = null;

    const unregister = adapter.registerHttpPrefix('/comfy-scratch', async (innerReq) => {
      authInsideHandler = adapter.authorizeRequest(innerReq).ok;
    });
    activeDisposers.push(unregister);

    const route = harness.getRoute();
    await route!.handler(req, res as unknown as ServerResponse, { signal: new AbortController().signal });
    expect(authInsideHandler).toBe(true);
    // After completion, direct authorizeRequest without an active WebServer invocation must fail-closed
    expect(adapter.authorizeRequest(req)).toEqual({ ok: false, status: 401, reason: 'Unauthorized' });
  });

  it('handles empty and non-JSON responses safely inside host-transport checked()', async () => {
    const mockFetch = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', mockFetch);
    const transport = createHostTransport();

    // 1. Empty 400 response -> structured HTTP 400 error (not SyntaxError)
    mockFetch.mockResolvedValueOnce(new Response('', { status: 400 }));
    await expect(transport.fetchGalleryRecipe!('g1')).rejects.toThrow(/HTTP 400/);

    // 2. HTML 502 error page -> structured HTTP 502 error (no raw HTML dump or SyntaxError)
    mockFetch.mockResolvedValueOnce(
      new Response('<html><body>502 Bad Gateway</body></html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      }),
    );
    await expect(transport.fetchGalleryRecipe!('g1')).rejects.toThrow(/HTTP 502/);

    // 3. Plain-text 403 response -> preserves plain-text reason
    mockFetch.mockResolvedValueOnce(new Response('Host rejected request', { status: 403 }));
    await expect(transport.fetchGalleryRecipe!('g1')).rejects.toThrow('Host rejected request');

    // 4. Empty 200 response -> clear empty/non-JSON error (not SyntaxError)
    mockFetch.mockResolvedValueOnce(new Response('', { status: 200 }));
    await expect(transport.fetchGalleryRecipe!('g1')).rejects.toThrow(/空响应或非 JSON/);

    // 5. Valid JSON error payload -> preserves data.error
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: '作品不存在' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(transport.fetchGalleryRecipe!('g1')).rejects.toThrow('作品不存在');

    // 6. Valid JSON success payload -> returns entry
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, entry: { id: 'g1', title: 'ok' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(transport.fetchGalleryRecipe!('g1')).resolves.toEqual({ id: 'g1', title: 'ok' });
  });

  it('declares dsh compatibility range ">=0.2.1-rc.1 <0.4.0" across package.json and market index', async () => {
    const pkg = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8')) as {
      version: string;
      engines: { dsh: string };
      dsh: { compatibility: { dsh: string } };
    };
    expect(pkg.version).toBe('0.4.0');
    expect(pkg.engines.dsh).toBe('>=0.2.1-rc.1 <0.4.0');
    expect(pkg.dsh.compatibility.dsh).toBe('>=0.2.1-rc.1 <0.4.0');

    const marketIndex = await buildMarketIndexObject({
      sourceType: 'npm',
      repoUrl: 'https://github.com/KatouAkane/comfy-scratch-studio',
      publishTimestamp: 1796600000,
    });
    expect(marketIndex.plugins[0]!.versions[0]!.version).toBe('0.4.0');
    expect(marketIndex.plugins[0]!.versions[0]!.engines.dsh).toBe('>=0.2.1-rc.1 <0.4.0');
  });
});
