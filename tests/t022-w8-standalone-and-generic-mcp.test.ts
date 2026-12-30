import { createHash } from 'node:crypto';
import { exportCsrecipeJson } from '../src/compiler/csrecipe-codec.js';
import { encodeCspackRecipes, sealCspackEditorRecipe } from '../src/host/cspack-encoder.js';
import { reviewAssociatedFile, reviewNotice } from '../src/adapters/standalone/file-review.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { createAgyMcpAppServer, startLocalStudioServer } from '../src/adapters/agy/index.js';
import { startStandalone } from '../src/adapters/standalone/index.js';
import { buildPresetWorkspaceAst } from '../src/shared/index.js';
import { Rx9070XtSimulator } from '../src/simulator/index.js';

async function isolated(fn: (options: {
  dataDir: string; appHtmlPath: string; autoDiscoverSharedDir: false;
  runtimeDeps: { runtimeTempDir: string; simulator: Rx9070XtSimulator; pollIntervalMs: number };
}) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cs-w8-'));
  try {
    const appHtmlPath = path.join(dir, 'app.html');
    await writeFile(appHtmlPath, '<html><head></head><body>workbench</body></html>');
    await fn({
      dataDir: dir, appHtmlPath, autoDiscoverSharedDir: false,
      runtimeDeps: { runtimeTempDir: path.join(dir, 'runtime'), simulator: new Rx9070XtSimulator({ stepIntervalMs: 45 }), pollIntervalMs: 10 },
    });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

it('exchanges a single expiring ticket for a refreshable page only, escaping script data', () =>
  isolated(async opts => {
    const server = await startLocalStudioServer(opts);
    try {
      const app = server.apiBaseUrl + '/app';
      expect((await fetch(app)).status).toBe(401);
      const ticket = server.issueAppLaunchTicket({
        initialView: 'gallery', platform: 'generic_mcp',
        loadedRecipe: { filename: '</script><script>alert(1)</script>', ok: false, recipePath: '', appliedToCanvas: false, summaryZh: '$&' },
      });
      const redirect = 'manual';
      expect((await fetch(ticket, { redirect, headers: { origin: 'https://invalid.example' } })).status).toBe(403);
      const res = await fetch(ticket, { redirect });
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toMatch(/^\/comfy-scratch\/app\?view=gallery&ctx=[a-f0-9]{24}$/);
      const cookie = res.headers.get('set-cookie')!;
      expect(cookie).toMatch(/^comfy_scratch_app_auth=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=\/comfy-scratch$/);
      expect(cookie).not.toContain(server.authToken);
      const headers = { cookie: cookie.split(';')[0]! };
      expect((await fetch(ticket, { redirect, headers })).status).toBe(401);
      const now = Date.now();
      const expired = server.issueAppLaunchTicket();
      const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
      try { expect((await fetch(expired, { redirect })).status).toBe(401); }
      finally { spy.mockRestore(); }
      for (let i = 0; i < 2; i++) {
        const page = await fetch(server.origin + res.headers.get('location'), { headers });
        expect(page.status).toBe(200);
        expect(page.headers.get('cache-control')).toBe('no-store');
        expect(page.headers.get('cross-origin-resource-policy')).toBe('same-origin');
        const html = await page.text();
        expect(html).toContain(server.authToken);
        expect(html).toContain('"supportsChatBridge":false');
        expect(html).toContain('"platform":"generic_mcp"');
        expect(html).not.toContain('</script><script>');
        expect(html).not.toContain(new URL(ticket).searchParams.get('ticket'));
      }
      for (const method of ['GET', 'POST', 'PUT']) {
        const url = server.apiBaseUrl + '/api/settings?token=' + server.authToken;
        expect((await fetch(url, { method, headers })).status).toBe(401);
        expect((await fetch(url, { method, headers: { ...headers, origin: 'https://invalid.example', 'x-comfy-scratch-token': server.authToken } })).status).toBe(403);
      }
    } finally { await server.close(); }
  }));

const ui = { 'io.modelcontextprotocol/ui': {} };
it.each([
  ['antigravity-client', {}, false], ['cursor', { experimental: ui }, false],
  ['editor', { extensions: ui }, false], ['claude-desktop', {}, true], ['cursor', {}, true],
] as const)('routes MCP host %s %j with no secrets in text', (name, capabilities, companion) =>
  isolated(async opts => {
    const launch = vi.fn(async (_url: string) => ({ launched: true, mode: 'test' }));
    const app = await createAgyMcpAppServer({ ...opts, launchCompanionWindow: launch });
    const client = new Client({ name, version: '1' }, { capabilities: { experimental: undefined, ...capabilities } });
    try {
      const [a, b] = InMemoryTransport.createLinkedPair();
      await app.mcpServer.connect(b);
      await client.connect(a);
      expect((await client.listTools()).tools).toHaveLength(13);
      const result = await client.callTool({ name: 'open_comfy_scratch', arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(launch).toHaveBeenCalledTimes(companion ? 1 : 0);
      expect(JSON.stringify(result.content)).not.toContain(app.localServer.authToken);
      if (companion) {
        const url = new URL(launch.mock.calls[0]![0]);
        expect(url.origin).toBe(app.localServer.origin);
        expect(url.searchParams.get('ticket')).toMatch(/^[a-f0-9]{48}$/);
        expect(JSON.stringify(result)).not.toContain(url.searchParams.get('ticket'));
        expect(JSON.stringify(result)).not.toContain(app.localServer.authToken);
        expect((await fetch(url, { redirect: 'manual' })).status).toBe(303);
      }
    } finally { await client.close(); await app.close(); }
  }));

it.each([false, true])('reuses the instance, cancels idle on SSE reconnect and drains before purge (job=%s)', job =>
  isolated(async opts => {
    const first = await startStandalone({ ...opts, idleExitMs: 150 });
    if (first.reused) throw new Error('Unexpected running instance');
    const s = first.localServer;
    const headers = { 'x-comfy-scratch-token': s.authToken };
    const connect = () => fetch(s.apiBaseUrl + '/api/events', { headers });
    const purge = vi.spyOn(s.mounted.runtime.queueScheduler, 'purgeNow');
    try {
      expect(s.stateDir).toBe(path.join(opts.dataDir, 'state'));
      expect(s.fallbackSharedDir).toBe(path.join(opts.dataDir, 'ComfyUI-Shared'));
      const stream = await connect();
      expect(stream.status).toBe(200);
      const second = await startStandalone(opts);
      expect(second.reused).toBe(true);
      expect(second.origin).toBe(first.origin);
      expect(second.appUrl).not.toBe(first.appUrl);
      await stream.body!.cancel();
      await delay(40);
      const reconnected = await connect();
      await delay(200);
      expect(purge).not.toHaveBeenCalled();
      const workspace = buildPresetWorkspaceAst('break_dimension_cinema_lighting', { tier: 'safe_720p', seed: 513 });
      if (job) {
        const submitted = await fetch(s.apiBaseUrl + '/api/queue/submit', {
          method: 'POST', headers, body: JSON.stringify({ workspace, userApproved: true }),
        });
        expect(await submitted.json()).toMatchObject({ ok: true });
        await vi.waitFor(() => expect(s.mounted.runtime.queueScheduler.getJobsSnapshot()[0]?.status).toBe('running'));
      }
      await reconnected.body!.cancel();
      if (job) {
        await delay(210);
        expect(purge).not.toHaveBeenCalled();
      }
      await first.closed;
      expect(purge).toHaveBeenCalled();
      if (job) {
        expect(opts.runtimeDeps.simulator.getTelemetrySnapshot().freeCallCount).toBeGreaterThan(0);
        const index = await readFile(path.join(s.fallbackSharedDir, 'gallery/gallery-index.json'), 'utf8');
        const jobId = s.mounted.runtime.queueScheduler.getJobsSnapshot()[0]!.jobId;
        expect(JSON.parse(index)).toMatchObject({ schemaVersion: 2, entries: [{ jobId }] });
        expect(s.mounted.runtime.galleryLibrary.getCachedList()[0]?.seed).toBe(513);
        expect(s.mounted.runtime.queueScheduler.getJobsSnapshot()[0]?.status).toBe('succeeded');
      }
    } finally { await first.close(); }
  }), 20_000);

it('keeps an accepted LoRA write alive after the client disconnects', () =>
  isolated(async opts => {
    const first = await startStandalone({ ...opts, idleExitMs: 100 });
    if (first.reused) throw new Error('Unexpected running instance');
    const s = first.localServer;
    const headers = { 'x-comfy-scratch-token': s.authToken };
    const purge = vi.spyOn(s.mounted.runtime.queueScheduler, 'purgeNow');
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const download = vi.spyOn(s.mounted.runtime.loraHub, 'downloadConfirmedCandidate')
      .mockImplementationOnce(async () => {
        await hold;
        throw new Error('Isolated download failure');
      });
    const controller = new AbortController();
    try {
      const sse = await fetch(s.apiBaseUrl + '/api/events', { headers });
      const write = fetch(s.apiBaseUrl + '/api/lora/download', {
        headers, method: 'POST', signal: controller.signal,
        body: JSON.stringify({ candidateId: 'isolated', userConfirmed: true }),
      }).catch((err: Error) => err.name);
      await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
      controller.abort();
      expect(await write).toBe('AbortError');
      await sse.body!.cancel();
      await delay(200);
      expect(s.pendingWrites).toBe(1);
      expect(purge).not.toHaveBeenCalled();
      release();
      await first.closed;
      expect(purge).toHaveBeenCalledOnce();
    } finally {
      release();
      await first.close();
    }
  }));

it('checks double-click files locally, never forwarding a path or applying content on first/reused launch', () =>
  isolated(async opts => {
    const workspace = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      workspaceId: 'public_test', gateMode: 'auto_run', seed: 10, subjectPrompt: 'synthetic_paper_boat',
    });
    const recipe = path.join(opts.dataDir, '蓝色 纸船.csrecipe.json');
    const pack = path.join(opts.dataDir, '纸船 测试.cspack.zip');
    const raw = exportCsrecipeJson(workspace);
    const zip = encodeCspackRecipes([sealCspackEditorRecipe(workspace)]);
    const sha = createHash('sha256').update(raw).digest('hex');
    await writeFile(recipe, raw);
    await writeFile(pack, zip.bytes);
    expect(await reviewAssociatedFile(recipe)).toBe('r1:' + sha);
    expect(await reviewAssociatedFile(pack)).toBe('p1:' + zip.sha256);
    const first = await startStandalone({ ...opts, openFile: recipe, sidecar: true });
    if (first.reused) throw Error('unexpected process');
    try {
      const before = first.localServer.mounted.getHealthSnapshot().activeWorkspaceId;
      const second = await startStandalone({ ...opts, openFile: pack, sidecar: true });
      expect(second.reused).toBe(true);
      expect(second.pid).toBe(first.pid);
      for (const [url, digest] of [[first.appUrl, sha], [second.appUrl, zip.sha256]] as const) {
        expect(url).not.toContain(digest);
        const res = await fetch(url, {redirect:'manual'});
        expect(res.status).toBe(303);
        const page = await fetch(first.origin + res.headers.get('location'), {
          headers: { cookie: res.headers.get('set-cookie')!.split(';')[0]! },
        });
        const html = await page.text();
        expect(html).toContain(digest.slice(0, 12));
        expect(html).toContain('"appliedToCanvas":false');
        expect(html).not.toContain('纸船');
        expect(html).not.toContain('synthetic_paper_boat');
      }
      expect(first.localServer.mounted.getHealthSnapshot().activeWorkspaceId).toEqual(before);
      expect(first.localServer.mounted.runtime.queueScheduler.getQueueDepth()).toBe(0);
    } finally { await first.close(); }
    expect(() => reviewNotice('p9:' + sha)).toThrow();
    await writeFile(pack, zip.bytes.subarray(1));
    await expect(reviewAssociatedFile(pack)).rejects.toThrow();
    await writeFile(recipe, Buffer.alloc(512 * 1024 + 1));
    await expect(reviewAssociatedFile(recipe)).rejects.toThrow();
    const plain = path.join(opts.dataDir, 'plain.json');
    await writeFile(plain, raw);
    await expect(reviewAssociatedFile(plain)).rejects.toThrow();
  }));
