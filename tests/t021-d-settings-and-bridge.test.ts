import { link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileBackedHostStorageAdapter, validateAndNormalizeSettingsPatch } from '../src/core/index.js';
import {
  resolveInitialAgySharedDir,
  startLocalStudioServer,
  type LocalStudioServerInstance,
  type LocalStudioServerOptions,
} from '../src/adapters/agy/local-studio-server.js';

let root: string;
let bridge: LocalStudioServerInstance | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021-d-bridge-'));
});

afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function start(opts: Partial<LocalStudioServerOptions> = {}) {
  bridge = await startLocalStudioServer({
    dataDir: root,
    autoDiscoverSharedDir: false,
    ...opts,
    runtimeDeps: { runtimeTempDir: path.join(root, 'runtime'), ...opts.runtimeDeps },
  });
  const { apiBaseUrl, authToken } = bridge;
  const request = (route: string, body?: object) => fetch(`${apiBaseUrl}/api/${route}`, {
    headers: { 'x-comfy-scratch-token': authToken, 'content-type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  return { server: bridge, request };
}

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe('T021-D host settings', () => {
  it('refuses to load or replace linked settings files and junction roots', async () => {
    const outside = path.join(root, 'outside');
    const state = path.join(root, 'state');
    const linked = path.join(root, 'linked');
    await mkdir(outside);
    await mkdir(state);
    const original = JSON.stringify({ hfToken: 'outside-secret', defaultGateMode: 'auto_run' });
    const file = path.join(outside, 'host-settings.json');
    await writeFile(file, original);
    const leaf = path.join(state, 'host-settings.json');
    try {
      await symlink(file, leaf, 'file');
    } catch (err) {
      if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
      // Windows without SeCreateSymbolicLinkPrivilege still supports real NTFS reparse points.
      await symlink(outside, leaf, 'junction');
    }
    expect((await lstat(leaf)).isSymbolicLink()).toBe(true);
    await symlink(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
    for (const stateDir of [state, linked]) {
      const storage = createFileBackedHostStorageAdapter({ stateDir, fallbackSharedDir: root });
      expect(storage.readSettings()).toMatchObject({ hfToken: '', defaultGateMode: 'review_first' });
      await expect(storage.writeSettingsPatch({ hfToken: 'new-secret' }))
        .rejects.toMatchObject({ code: 'E_PATH_BOUNDARY_VIOLATION' });
      expect(storage.readSettings().hfToken).toBe('');
      expect(await readFile(file, 'utf8')).toBe(original);
    }
    // An ordinary file with another name outside stateDir must not supply credentials either.
    const hardDir = path.join(root, 'hardlink');
    await mkdir(hardDir);
    await link(file, path.join(hardDir, 'host-settings.json'));
    const hardLinked = createFileBackedHostStorageAdapter({ stateDir: hardDir, fallbackSharedDir: root });
    expect(hardLinked.readSettings()).toMatchObject({ hfToken: '', defaultGateMode: 'review_first' });
    await hardLinked.writeSettingsPatch({ hfToken: 'inside' });
    expect(await readFile(file, 'utf8')).toBe(original);
    expect(JSON.parse(await readFile(path.join(hardDir, 'host-settings.json'), 'utf8')).hfToken).toBe('inside');
  });

  it('blocks trainer loopback, private and reserved literals while allowing local proxies', () => {
    for (const host of ['localhost.', 'x.localhost', '127.1', '0x7f000001', '10.0.0.8', '192.168.0.1',
      '169.254.169.254', 'metadata.google.internal', '[::1]', '[::ffff:7f00:1]', '[fc00::2]', '[fe80::1]']) {
      expect(() => validateAndNormalizeSettingsPatch({ cloudTrainerBaseUrl: 'http://' + host }))
        .toThrow(/回环、私网或保留地址/);
    }
    expect(validateAndNormalizeSettingsPatch({
      proxyUrl: 'http://localhost:7890', cloudTrainerBaseUrl: 'https://trainer.example.com/',
    }).storagePatch).toEqual({
      proxyUrl: 'http://localhost:7890', cloudTrainerBaseUrl: 'https://trainer.example.com',
    });
  });

  it('rejects credentials on POST and omits legacy credentials from GET, POST and both SSE frames', async () => {
    const url = 'https://alice:legacy-pass@trainer.example.com';
    const { server, request } = await start({
      initialSettings: { comfyBaseUrl: url, proxyUrl: url, cloudTrainerBaseUrl: url, civitaiApiKey: 'old-secret' },
    });
    for (const field of ['proxyUrl', 'cloudTrainerBaseUrl', 'comfyBaseUrl']) {
      const denied = await request('settings', { [field]: url });
      expect(denied.status).toBe(400);
      const msg = await denied.text();
      expect(msg).toContain('用户名或密码');
      expect(msg).not.toContain('legacy-pass');
    }
    const report = await server.mounted.runtime.inspectEnvironment();
    expect(report.comfyBaseUrl).toBe('');
    const events = await fetch(server.apiBaseUrl + '/api/events?token=' + server.authToken, {
      signal: AbortSignal.timeout(5000),
    });
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    const get = await request('settings');
    const post = await request('settings', { secrets: { hfToken: 'hf-secret', cloudTrainerApiKey: 'cloud-secret' } });
    expect([get.status, post.status]).toEqual([200, 200]);
    let frames = '';
    while (!frames.includes('event: settings_updated') || !frames.endsWith('\n\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      frames += value;
    }
    await reader.cancel();
    expect(frames).toContain('event: snapshot');
    expect(frames).toContain('event: settings_updated');
    for (const text of [await get.text(), await post.text(), frames]) {
      expect(text).not.toMatch(/legacy-pass|old-secret|hf-secret|cloud-secret/);
      expect(text).not.toContain(server.authToken);
      expect(text).toContain('"comfyBaseUrl":""');
      expect(text).toContain('"proxyUrl":""');
      expect(text).toContain('"cloudTrainerBaseUrl":""');
    }
  });

  it('restores disk and live state if either persistence step fails, even after mutation', async () => {
    let failEnv = false;
    const { server, request } = await start({
      runtimeDeps: { afterEnvBackendStopHook() { if (failEnv) throw new Error('backend switch failed'); } },
    });
    const original = { comfyBaseUrl: 'http://127.0.0.1:8211', autoPurgeIdleMs: 9000, secrets: { hfToken: 'old' } };
    const next = { comfyBaseUrl: 'http://127.0.0.1:8212', autoPurgeIdleMs: 1000, secrets: { hfToken: 'new' } };
    expect((await request('settings', original)).status).toBe(200);
    const snapshot = () => Promise.all(['host-settings.json', 'env-overrides.json']
      .map((name) => readFile(path.join(server.stateDir, name), 'utf8')));
    const before = await snapshot();
    const storage = server.adapter.storage;
    const write = storage.writeSettingsPatch.bind(storage);
    const spy = vi.spyOn(storage, 'writeSettingsPatch').mockImplementationOnce(async (patch) => {
      await write(patch);
      throw new Error('do not expose old or new secrets');
    });
    const failed = await request('settings', next);
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain('do not expose');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await snapshot()).toEqual(before);
    expect(server.mounted.settings.comfyBaseUrl).toBe(original.comfyBaseUrl);
    expect(storage.readSettings()).toMatchObject({ autoPurgeIdleMs: 9000, hfToken: 'old' });
    failEnv = true;
    const failedEnv = await request('settings', next);
    expect(failedEnv.ok).toBe(false);
    expect(await failedEnv.text()).toContain('backend switch failed');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await snapshot()).toEqual(before);
    expect(server.mounted.settings.comfyBaseUrl).toBe(original.comfyBaseUrl);
    failEnv = false;
    expect((await request('settings', next)).status).toBe(200);
    expect(server.mounted.settings.comfyBaseUrl).toBe(next.comfyBaseUrl);
  });

  it('serializes /env/apply behind a mixed settings commit and exposes only the committed pair', async () => {
    const order: string[] = [];
    const entered = latch();
    const resume = latch();
    const first = 'http://127.0.0.1:8213';
    const second = 'http://127.0.0.1:8214';
    const { server, request } = await start({
      runtimeDeps: { beforeEnvPersistWriteHook(patch) { order.push(patch.comfyBaseUrl!); } },
    });
    const storage = server.adapter.storage;
    const write = storage.writeSettingsPatch.bind(storage);
    vi.spyOn(storage, 'writeSettingsPatch').mockImplementationOnce(async (patch) => {
      entered.release();
      await resume.promise;
      order.push('settings');
      return write(patch);
    });
    const pending = request('settings', { comfyBaseUrl: first, autoPurgeIdleMs: 1000 });
    await entered.promise;
    const env = request('env/apply', { comfyBaseUrl: second });
    const publicState = await (await request('settings')).json();
    resume.release();
    expect(publicState.settings).toMatchObject({ comfyBaseUrl: 'http://127.0.0.1:8188', autoPurgeIdleMs: 15000 });
    expect((await (await pending).json()).settings).toMatchObject({ comfyBaseUrl: first, autoPurgeIdleMs: 1000 });
    expect((await env).status).toBe(200);
    expect(order).toEqual([first, 'settings', second]);
    expect(server.mounted.settings.comfyBaseUrl).toBe(second);
  });
});

// Execute the actual inline script on initial load and F5, sharing only tab storage.
function bootStage(html: string, href: string, values: Map<string, string>) {
  let currentUrl = new URL(href);
  let eventsUrl = '';
  const element = {
    classList: { remove() {}, add() {} }, style: {}, addEventListener() {}, appendChild() {},
    setAttribute() {}, removeAttribute() {},
  };
  const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)![1]!;
  runInNewContext(script, {
    URL, URLSearchParams,
    window: {
      location: currentUrl,
      sessionStorage: { setItem: values.set.bind(values), getItem: values.get.bind(values) },
      history: { replaceState(_state: null, _title: string, url: URL) { currentUrl = url; } },
    },
    document: { body: element, getElementById: () => element, createElement: () => element },
    EventSource: class {
      constructor(url: string) { eventsUrl = new URL(url, currentUrl).href; }
      addEventListener() {}
    },
  });
  return { currentUrl, eventsUrl };
}

describe('T021-D local bridge', () => {
  it('erases the URL token, preserves the theme and restores SSE on cookie-only stage refresh', async () => {
    const { server } = await start();
    const stage = server.apiBaseUrl + '/stage';
    const initial = await fetch(stage + '/?theme=dark&token=' + server.authToken);
    expect(initial.status).toBe(200);
    expect(initial.headers.get('referrer-policy')).toBe('no-referrer');
    expect(initial.headers.get('x-content-type-options')).toBe('nosniff');
    expect(initial.headers.get('x-frame-options')).toBe('DENY');
    expect(initial.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    const html = await initial.text();
    expect(html).not.toContain(server.authToken);
    const nonce = html.match(/<script nonce="([a-f0-9]+)">/)![1];
    const csp = initial.headers.get('content-security-policy');
    for (const policy of [`script-src 'nonce-${nonce}'`, "connect-src 'self'", "style-src 'unsafe-inline'",
      "img-src 'self' data: blob:", "frame-ancestors 'none'"]) expect(csp).toContain(policy);
    const cookie = 'comfy_scratch_stage_auth=' + server.authToken;
    expect(initial.headers.get('set-cookie')).toBe(cookie + '; HttpOnly; SameSite=Strict; Path=/comfy-scratch/stage');
    const tab = new Map<string, string>();
    const first = bootStage(html, initial.url, tab);
    expect(first.currentUrl.href).toBe(stage + '?theme=dark');
    expect(first.eventsUrl).toBe(server.apiBaseUrl + '/api/events?token=' + server.authToken);
    const refreshed = await fetch(first.currentUrl, { headers: { cookie } });
    expect(refreshed.status).toBe(200);
    expect(bootStage(await refreshed.text(), refreshed.url, tab).eventsUrl).toBe(first.eventsUrl);
    expect((await fetch(stage + '/', { headers: { cookie } })).status).toBe(200);
    for (const [route, method] of [
      ['/stage?token=wrong', 'GET'], ['/stage', 'POST'], ['/api/settings', 'GET'],
      ['/api/settings', 'POST'], ['/api/events', 'GET'], ['/api/media/view', 'GET'],
    ] as const) {
      const response = await fetch(server.apiBaseUrl + route, { method, headers: { cookie } });
      expect(response.status).toBe(401);
    }
  });

  it('rejects invalid preflight methods and limits cross-origin resources to authenticated media', async () => {
    const { server, request } = await start();
    const preflight = (method: string) => fetch(server.apiBaseUrl + '/api/settings', {
      method: 'OPTIONS', headers: { Origin: 'null', 'Access-Control-Request-Method': method },
    });
    expect((await preflight('DELETE')).status).toBe(403);
    expect((await preflight('GET, POST')).status).toBe(403);
    expect((await preflight('PUT')).status).toBe(204);
    expect((await request('health')).headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect((await request('media/view')).headers.get('cross-origin-resource-policy')).toBe('cross-origin');
  });

  it('keeps idle SSE alive past the request and socket budgets and frees slots on disconnect', async () => {
    const { server, request } = await start();
    expect(server.server.headersTimeout).toBe(15_000);
    expect(server.server.requestTimeout).toBe(60_000);
    server.server.requestTimeout = 50;
    server.server.setTimeout(50);
    const open = () => fetch(server.apiBaseUrl + '/api/events?token=' + server.authToken, {
      signal: AbortSignal.timeout(8000),
    });
    const stream = await open();
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toContain('event: snapshot');
    await delay(150);
    server.server.setTimeout(0);
    server.server.requestTimeout = 60_000;
    expect((await request('settings', { belowNormalPriority: false })).ok).toBe(true);
    let updates = '';
    while (!updates.includes('event: settings_updated')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      updates += chunk.value;
    }
    expect(updates).toContain('event: settings_updated');
    const slots = await Promise.all(Array.from({ length: 31 }, open));
    expect(slots.every((response) => response.status === 200)).toBe(true);
    expect((await open()).status).toBe(429);
    await reader.cancel();
    await vi.waitFor(async () => {
      const replacement = await open();
      expect(replacement.status).toBe(200);
      await replacement.body!.cancel();
    });
    await Promise.all(slots.map((response) => response.body!.cancel()));
  });

  it('falls back promptly to DSH then plugin shared when discovery stalls', async () => {
    const dshHome = path.join(root, 'dsh');
    const shared = path.join(dshHome, 'storages', 'comfy-scratch-shared');
    const options = {
      dshHome, dataDir: root, scanTimeoutMs: 20,
      scanDistros: () => new Promise<never>(() => {}),
    };
    expect(await resolveInitialAgySharedDir(options)).toBe(path.join(root, 'shared'));
    await mkdir(shared, { recursive: true });
    expect(await resolveInitialAgySharedDir(options)).toBe(shared);
  }, 1000);
});
