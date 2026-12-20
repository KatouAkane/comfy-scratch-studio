import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COMFY_SCRATCH_AUTH_TOKEN_HEADER,
  COMFY_SCRATCH_CLIENT_CSRF_HEADER,
  DEFAULT_DSH_HOST_CAPABILITIES,
  type ComfyScratchPublicSettings,
  type HostCapabilities,
} from '../src/shared/index.js';
import {
  createFileBackedHostStorageAdapter,
  mountComfyScratchHost,
  type ComfyAgentToolDefinition,
  type ComfyHostAdapter,
} from '../src/host/index.js';
import {
  appendBridgeAuthToken,
  buildRuntimeApiUrl,
  buildRuntimeEventStreamUrl,
  buildRuntimeFetchHeaders,
  buildRuntimeStageUrl,
  createHostTransport,
  DEFAULT_DSH_CLIENT_BRIDGE,
  EnvironmentSetupDrawer,
  openPopoutStage,
  resolveRuntimeAssetUrl,
  StudioStore,
  type ClientRuntimeBridge,
} from '../src/client/index.js';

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

const AGY_CAPABILITIES: HostCapabilities = {
  platform: 'agy_mcp',
  showBuiltinSettingsTab: true,
  supportsNativeFloat: false,
  supportsBrowserPopout: true,
  supportsChatBridge: true,
};

function createStandaloneMockAdapter(options: {
  readonly stateDir: string;
  readonly fallbackSharedDir: string;
  readonly expectedToken: string;
  readonly capabilities?: HostCapabilities;
  readonly popoutUrl?: string | null;
}) {
  let routeHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;
  let registeredPrefix: string | null = null;
  let registeredTools: readonly ComfyAgentToolDefinition[] = [];
  const disposeHooks: Array<() => void | Promise<void>> = [];

  const storage = createFileBackedHostStorageAdapter({
    stateDir: options.stateDir,
    fallbackSharedDir: options.fallbackSharedDir,
    persistState: true,
  });

  const adapter: ComfyHostAdapter = {
    capabilities: options.capabilities ?? AGY_CAPABILITIES,
    storage,
    registerHttpPrefix(prefix, handler) {
      registeredPrefix = prefix;
      routeHandler = handler;
      return () => {
        routeHandler = null;
      };
    },
    registerAgentTools(definitions) {
      registeredTools = [...definitions];
      return () => {
        registeredTools = [];
      };
    },
    authorizeRequest(req) {
      const headerToken = req.headers[COMFY_SCRATCH_AUTH_TOKEN_HEADER];
      const tokenStr = Array.isArray(headerToken) ? headerToken[0] : headerToken;
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      const queryToken = urlObj.searchParams.get('token');
      if (tokenStr === options.expectedToken || queryToken === options.expectedToken) {
        return { ok: true, tokenAuthenticated: true };
      }
      return { ok: false, status: 401, reason: 'Invalid session token' };
    },
    buildPopoutStageUrl() {
      return {
        url: options.popoutUrl ?? `http://127.0.0.1:54321/comfy-scratch/stage?token=${options.expectedToken}`,
        reason: '已就绪 AGY 本地环回桥独立预览窗。',
      };
    },
    onDispose(fn) {
      disposeHooks.push(fn);
    },
  };

  return {
    adapter,
    getPrefix: () => registeredPrefix,
    getHandler: () => routeHandler,
    getTools: () => registeredTools,
    runDisposeHooks: async () => {
      for (const fn of disposeHooks) {
        await fn();
      }
    },
  };
}

describe('T021-A: Multi-host ComfyHostAdapter, Redacted Settings API & ClientRuntimeBridge', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('mounts full Comfy Scratch core on a zero-DSH ComfyHostAdapter with 12 tools, token auth, popout delegation & clean dispose', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021a-adapter-'));
    tempDirs.push(tmpRoot);

    const token = 'test-session-token-256bit';
    const harness = createStandaloneMockAdapter({
      stateDir: path.join(tmpRoot, 'state'),
      fallbackSharedDir: path.join(tmpRoot, 'shared'),
      expectedToken: token,
    });

    const mounted = mountComfyScratchHost(harness.adapter, {
      runtimeTempDir: path.join(tmpRoot, 'runtime'),
    });

    expect(harness.getPrefix()).toBe('/comfy-scratch');
    expect(harness.getTools().length).toBe(12);
    expect(mounted.tools.map((t) => t.name)).toContain('comfy_workspace_get');
    expect(mounted.tools.map((t) => t.name)).toContain('comfy_batch_sweep');

    const handler = harness.getHandler()!;
    expect(typeof handler).toBe('function');

    // 1. Unauthenticated request rejected with 401
    const unauthRes = createMockResponse();
    await handler(
      createMockRequest('GET', '/comfy-scratch/api/health', {}),
      unauthRes as unknown as ServerResponse,
    );
    expect(unauthRes.statusCode).toBe(401);

    // 2. Token-authenticated GET /api/health returns AGY hostCapabilities
    const healthRes = createMockResponse();
    await handler(
      createMockRequest('GET', '/comfy-scratch/api/health', {
        [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token,
      }),
      healthRes as unknown as ServerResponse,
    );
    expect(healthRes.statusCode).toBe(200);
    const health = JSON.parse(healthRes.chunks.join('')) as {
      ok: boolean;
      hostCapabilities: HostCapabilities;
    };
    expect(health.ok).toBe(true);
    expect(health.hostCapabilities).toEqual(AGY_CAPABILITIES);

    // 3. Popout info delegates cleanly to adapter.buildPopoutStageUrl
    const popoutRes = createMockResponse();
    await handler(
      createMockRequest('GET', '/comfy-scratch/api/stage/popout-info', {
        [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token,
      }),
      popoutRes as unknown as ServerResponse,
    );
    expect(popoutRes.statusCode).toBe(200);
    const popout = JSON.parse(popoutRes.chunks.join('')) as {
      ok: boolean;
      browserAccessEnabled: boolean;
      stageUrl?: string;
    };
    expect(popout.ok).toBe(true);
    expect(popout.browserAccessEnabled).toBe(true);
    expect(popout.stageUrl).toContain(`token=${token}`);

    // 4. Execute a registered Agent Tool directly without any Cordis/DSH context
    const getWsTool = harness.getTools().find((t) => t.name === 'comfy_workspace_get')!;
    const ac = new AbortController();
    const wsResult = (await getWsTool.execute({}, { signal: ac.signal })) as { ok: boolean };
    expect(wsResult.ok).toBe(true);

    // 5. Open SSE with query token & verify dispose closes everything cleanly
    const sseReq = createMockRequest('GET', `/comfy-scratch/api/events?token=${token}`, {});
    const sseRes = createMockResponse();
    await handler(sseReq, sseRes as unknown as ServerResponse);
    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.writableEnded).toBe(false);

    await mounted.dispose();
    expect(sseRes.writableEnded).toBe(true);
    expect(harness.getHandler()).toBeNull();
    expect(harness.getTools().length).toBe(0);
  });

  it('persists static-only cold start and gates every enrollment step before issuing credentials', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'comfy-static-'));
    tempDirs.push(root);
    const stateDir = path.join(root, 'state');
    const fallbackSharedDir = path.join(root, 'shared');
    const token = 'isolated-test-token';
    const harness = createStandaloneMockAdapter({ stateDir, fallbackSharedDir, expectedToken: token });
    const mounted = mountComfyScratchHost(harness.adapter, { runtimeTempDir: path.join(root, 'runtime') });
    const post = async (route: string, data: Record<string, unknown>) => {
      const res = createMockResponse();
      await harness.getHandler()!(createMockRequest('POST', '/comfy-scratch/api/' + route,
        { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token }, data), res as unknown as ServerResponse);
      return { status: res.statusCode, body: JSON.parse(res.chunks.join('')) };
    };
    try {
      expect(harness.adapter.storage.readSettings().staticColdStartOnly).toBe(false);
      const portable = path.join(root, 'portable');
      const code = path.join(portable, 'ComfyUI');
      await mkdir(path.join(code, 'comfy'), { recursive: true });
      await mkdir(path.join(code, 'models'));
      await writeFile(path.join(code, 'main.py'), 'import folder_paths\nimport server\nimport execution\nimport nodes\n');
      for (const file of ['comfy/__init__.py', 'execution.py', 'nodes.py', 'server.py', 'folder_paths.py']) {
        await writeFile(path.join(code, file), '# synthetic fixture\n');
      }
      const prepare = await post('env/enroll/prepare', { comfyInstallDir: portable });
      expect(prepare).toMatchObject({ status: 200, body: { ok: true, ticket: { ticketId: expect.any(String) } } });
      const { ticketId } = prepare.body.ticket;
      const claim = await post('env/enroll/claim', { ticketId });
      expect(claim).toMatchObject({ status: 200, body: { confirmationToken: expect.any(String) } });
      const credentials = { ticketId, confirmationToken: claim.body.confirmationToken };
      expect(await post('env/enroll/confirm', { ...credentials, userConfirmed: false })).toMatchObject({
        status: 400, body: { code: 'E_ENV_UNTRUSTED_ENTRYPOINT' },
      });
      expect((await post('settings', { staticColdStartOnly: 'false' })).status).toBe(400);
      expect(await post('settings', { staticColdStartOnly: true })).toMatchObject({
        status: 200, body: { settings: { staticColdStartOnly: true } },
      });
      expect(createFileBackedHostStorageAdapter({ stateDir, fallbackSharedDir })
        .readSettings().staticColdStartOnly).toBe(true);
      for (const action of ['prepare', 'claim', 'confirm']) {
        expect(await post('env/enroll/' + action, { ...credentials, comfyInstallDir: portable, userConfirmed: true })).toMatchObject({
          status: 403, body: { code: 'E_ENV_UNTRUSTED_ENTRYPOINT' },
        });
      }
      expect(await post('settings', { staticColdStartOnly: false })).toMatchObject({
        status: 200, body: { settings: { staticColdStartOnly: false } },
      });
      expect((await post('env/enroll/prepare', { comfyInstallDir: portable })).status).toBe(200);
    } finally {
      await mounted.dispose();
    }
  });

  it('enforces zero plaintext secret leakage across GET/POST /api/settings, /api/health, and SSE frames while hot-reloading runtime policies', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021a-settings-'));
    tempDirs.push(tmpRoot);

    const token = 'agy-secret-bridge-token';
    const stateDir = path.join(tmpRoot, 'state');
    const harness = createStandaloneMockAdapter({
      stateDir,
      fallbackSharedDir: path.join(tmpRoot, 'shared'),
      expectedToken: token,
    });

    const mounted = mountComfyScratchHost(harness.adapter, {
      runtimeTempDir: path.join(tmpRoot, 'runtime'),
      dnsLookup: async (host) => (host === '192.168.1.99' ? ['192.168.1.99'] : ['127.0.0.1']),
    });
    const handler = harness.getHandler()!;

    // Subscribe SSE client before mutating secrets
    const sseReq = createMockRequest('GET', `/comfy-scratch/api/events?token=${token}`, {});
    const sseRes = createMockResponse();
    await handler(sseReq, sseRes as unknown as ServerResponse);

    const secretCivitai = 'civitai_plaintext_DO_NOT_LEAK_9911';
    const secretHf = 'hf_plaintext_DO_NOT_LEAK_7733';
    const secretTrainer = 'trainer_plaintext_DO_NOT_LEAK_5522';

    // 1. Write non-sensitive settings + 3 write-only secrets via token-authenticated POST
    const postRes = createMockResponse();
    await handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/settings',
        { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token },
        {
          proxyUrl: 'http://127.0.0.1:7890',
          cloudTrainerBaseUrl: 'https://trainer.example.com/api/',
          watchdogSilentMs: 180_000,
          autoPurgeIdleMs: 5_000,
          belowNormalPriority: false,
          defaultGateMode: 'auto_run',
          defaultTier: 'safe_720p',
          secrets: {
            civitaiApiKey: secretCivitai,
            hfToken: secretHf,
            cloudTrainerApiKey: secretTrainer,
          },
        },
      ),
      postRes as unknown as ServerResponse,
    );
    expect(postRes.statusCode).toBe(200);
    const postRaw = postRes.chunks.join('');
    expect(postRaw).not.toContain(secretCivitai);
    expect(postRaw).not.toContain(secretHf);
    expect(postRaw).not.toContain(secretTrainer);

    const postBody = JSON.parse(postRaw) as {
      ok: boolean;
      settings: ComfyScratchPublicSettings;
      updatedSecretKeys: string[];
    };
    expect(postBody.ok).toBe(true);
    expect(postBody.settings.proxyUrl).toBe('http://127.0.0.1:7890');
    expect(postBody.settings.cloudTrainerBaseUrl).toBe('https://trainer.example.com/api');
    expect(postBody.settings.watchdogSilentMs).toBe(180_000);
    expect(postBody.settings.autoPurgeIdleMs).toBe(5_000);
    expect(postBody.settings.belowNormalPriority).toBe(false);
    expect(postBody.settings.defaultGateMode).toBe('auto_run');
    expect(postBody.settings.defaultTier).toBe('safe_720p');
    expect(postBody.settings.secretsConfigured).toEqual({
      civitaiApiKey: true,
      hfToken: true,
      cloudTrainerApiKey: true,
    });
    expect(postBody.updatedSecretKeys).toEqual([
      'civitaiApiKey',
      'hfToken',
      'cloudTrainerApiKey',
    ]);

    // Live runtime getters reflect updated values immediately
    expect(mounted.settings.proxyUrl).toBe('http://127.0.0.1:7890');
    expect(mounted.settings.watchdogSilentMs).toBe(180_000);
    expect(mounted.settings.autoPurgeIdleMs).toBe(5_000);
    expect(mounted.settings.belowNormalPriority).toBe(false);
    expect(mounted.settings.civitaiApiKey).toBe(secretCivitai);
    expect(mounted.settings.hfToken).toBe(secretHf);
    expect(mounted.settings.cloudTrainerApiKey).toBe(secretTrainer);

    // 2. GET /api/settings and SSE frames NEVER contain any plaintext secret
    const getRes = createMockResponse();
    await handler(
      createMockRequest('GET', '/comfy-scratch/api/settings', {
        [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token,
      }),
      getRes as unknown as ServerResponse,
    );
    const getRaw = getRes.chunks.join('');
    expect(getRes.statusCode).toBe(200);
    expect(getRaw).not.toContain(secretCivitai);
    expect(getRaw).not.toContain(secretHf);
    expect(getRaw).not.toContain(secretTrainer);

    const sseRaw = sseRes.chunks.join('');
    expect(sseRaw).toContain('event: settings_updated');
    expect(sseRaw).not.toContain(secretCivitai);
    expect(sseRaw).not.toContain(secretHf);
    expect(sseRaw).not.toContain(secretTrainer);

    // 3. Blank secret input preserves existing secret; clearSecrets removes only specified key
    const partialRes = createMockResponse();
    await handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/settings',
        { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token },
        {
          proxyUrl: '',
          secrets: { civitaiApiKey: '   ' },
          clearSecrets: ['hfToken'],
        },
      ),
      partialRes as unknown as ServerResponse,
    );
    expect(partialRes.statusCode).toBe(200);
    const partialBody = JSON.parse(partialRes.chunks.join('')) as {
      settings: ComfyScratchPublicSettings;
      clearedSecretKeys: string[];
    };
    expect(partialBody.settings.proxyUrl).toBe('');
    expect(partialBody.settings.secretsConfigured).toEqual({
      civitaiApiKey: true,
      hfToken: false,
      cloudTrainerApiKey: true,
    });
    expect(partialBody.clearedSecretKeys).toEqual(['hfToken']);
    expect(mounted.settings.civitaiApiKey).toBe(secretCivitai);
    expect(mounted.settings.hfToken).toBe('');

    // 4. Persisted host-settings.json survives reload in a fresh storage adapter
    const persistedRaw = await readFile(path.join(stateDir, 'host-settings.json'), 'utf8');
    expect(persistedRaw).toContain('"watchdogSilentMs": 180000');
    const reloadedStorage = createFileBackedHostStorageAdapter({
      stateDir,
      fallbackSharedDir: path.join(tmpRoot, 'shared'),
    });
    expect(reloadedStorage.readSettings().watchdogSilentMs).toBe(180_000);
    expect(reloadedStorage.readSettings().civitaiApiKey).toBe(secretCivitai);
    expect(reloadedStorage.readSettings().hfToken).toBe('');

    // 5. Validation guards: CR/LF injection, conflicting clear+set, invalid URL/timeout, unapproved remote comfyBaseUrl
    const crlfRes = createMockResponse();
    await handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/settings',
        { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token },
        { secrets: { civitaiApiKey: 'bad\r\nX-Injected: 1' } },
      ),
      crlfRes as unknown as ServerResponse,
    );
    expect(crlfRes.statusCode).toBe(400);

    const conflictRes = createMockResponse();
    await handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/settings',
        { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token },
        { secrets: { civitaiApiKey: 'new-key' }, clearSecrets: ['civitaiApiKey'] },
      ),
      conflictRes as unknown as ServerResponse,
    );
    expect(conflictRes.statusCode).toBe(400);

    const badProxyRes = createMockResponse();
    await handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/settings',
        { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token },
        { proxyUrl: 'ftp://invalid-proxy.local:21' },
      ),
      badProxyRes as unknown as ServerResponse,
    );
    expect(badProxyRes.statusCode).toBe(400);

    const badWatchdogRes = createMockResponse();
    await handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/settings',
        { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token },
        { watchdogSilentMs: 250 },
      ),
      badWatchdogRes as unknown as ServerResponse,
    );
    expect(badWatchdogRes.statusCode).toBe(400);

    const unapprovedRemoteRes = createMockResponse();
    await handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/settings',
        { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token },
        { comfyBaseUrl: 'http://192.168.1.99:8188' },
      ),
      unapprovedRemoteRes as unknown as ServerResponse,
    );
    expect(unapprovedRemoteRes.statusCode).toBe(400);
    expect(JSON.parse(unapprovedRemoteRes.chunks.join('')).code).toBe(
      'E_ENV_REMOTE_BASE_URL_NOT_APPROVED',
    );
    expect(mounted.settings.comfyBaseUrl).toBe('http://127.0.0.1:8188');

    // Approved remote ComfyUI URL passes W3-03 check & updates env-overrides
    const approvedRemoteRes = createMockResponse();
    await handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/settings',
        { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token },
        { comfyBaseUrl: 'http://192.168.1.99:8188', allowRemoteComfyBaseUrl: true },
      ),
      approvedRemoteRes as unknown as ServerResponse,
    );
    expect(approvedRemoteRes.statusCode).toBe(200);
    expect(mounted.settings.comfyBaseUrl).toBe('http://192.168.1.99:8188');

    // Verify live hot-reload hooks fire on POST /api/settings (priority policy + auto-purge reschedule)
    let syncPriorityCalls = 0;
    let reschedulePurgeCalls = 0;
    const origSync = mounted.runtime.processManager.syncPriorityPolicy.bind(
      mounted.runtime.processManager,
    );
    mounted.runtime.processManager.syncPriorityPolicy = async (...args) => {
      syncPriorityCalls += 1;
      return await origSync(...args);
    };
    const origReschedule = mounted.runtime.queueScheduler.rescheduleAutoPurge.bind(
      mounted.runtime.queueScheduler,
    );
    mounted.runtime.queueScheduler.rescheduleAutoPurge = () => {
      reschedulePurgeCalls += 1;
      origReschedule();
    };

    const hotReloadRes = createMockResponse();
    await handler(
      createMockRequest(
        'POST',
        '/comfy-scratch/api/settings',
        { [COMFY_SCRATCH_AUTH_TOKEN_HEADER]: token },
        {
          comfyBaseUrl: 'http://192.168.1.99:8188',
          autoPurgeIdleMs: 3_000,
          belowNormalPriority: true,
        },
      ),
      hotReloadRes as unknown as ServerResponse,
    );
    expect(hotReloadRes.statusCode).toBe(200);
    expect(syncPriorityCalls).toBe(1);
    expect(reschedulePurgeCalls).toBe(1);
    expect(mounted.settings.autoPurgeIdleMs).toBe(3_000);
    expect(mounted.settings.belowNormalPriority).toBe(true);

    await mounted.dispose();
  });

  it('recovers cleanly from corrupted host-settings.json and preserves sparse live base-config layering', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021a-storage-'));
    tempDirs.push(tmpRoot);

    const stateDir = path.join(tmpRoot, 'state');
    await createFileBackedHostStorageAdapter({
      stateDir,
      fallbackSharedDir: path.join(tmpRoot, 'shared'),
    }).writeSettingsPatch({ proxyUrl: 'http://127.0.0.1:7890' });

    // Corrupt persisted file on disk
    await writeFile(path.join(stateDir, 'host-settings.json'), '{not-valid-json', 'utf8');

    let liveWatchdog = 420_000;
    const storage = createFileBackedHostStorageAdapter({
      stateDir,
      fallbackSharedDir: path.join(tmpRoot, 'shared'),
      readBaseSettings: () => ({
        watchdogSilentMs: liveWatchdog,
        civitaiApiKey: 'base-host-key',
      }),
    });

    // Live base config shines through when key is not overridden
    expect(storage.readSettings().watchdogSilentMs).toBe(420_000);
    liveWatchdog = 300_000;
    expect(storage.readSettings().watchdogSilentMs).toBe(300_000);
    expect(storage.readSettings().civitaiApiKey).toBe('base-host-key');

    // Explicit clear overrides base host secret
    await storage.writeSettingsPatch({ civitaiApiKey: '' });
    expect(storage.readSettings().civitaiApiKey).toBe('');
    expect(storage.readSettings().watchdogSilentMs).toBe(300_000);
  });

  it('resolves ClientRuntimeBridge URLs, auth headers, EventSource tokens & non-DSH popout links cleanly', async () => {
    // 1. Default DSH bridge preserves exact relative paths & zero token leakage
    expect(buildRuntimeApiUrl(DEFAULT_DSH_CLIENT_BRIDGE, 'api/workspace')).toBe(
      'comfy-scratch/api/workspace',
    );
    expect(buildRuntimeEventStreamUrl(DEFAULT_DSH_CLIENT_BRIDGE)).toBe('comfy-scratch/api/events');
    expect(buildRuntimeStageUrl(DEFAULT_DSH_CLIENT_BRIDGE, { dark: true })).toBe(
      'comfy-scratch/stage?theme=dark',
    );
    expect(
      resolveRuntimeAssetUrl(
        DEFAULT_DSH_CLIENT_BRIDGE,
        'comfy-scratch/api/media/view?type=gallery&filename=demo.png',
      ),
    ).toBe('comfy-scratch/api/media/view?type=gallery&filename=demo.png');
    expect(buildRuntimeFetchHeaders(DEFAULT_DSH_CLIENT_BRIDGE)).toEqual({});
    expect(buildRuntimeFetchHeaders(DEFAULT_DSH_CLIENT_BRIDGE, { isWrite: true, json: true })).toEqual({
      'content-type': 'application/json',
      [COMFY_SCRATCH_CLIENT_CSRF_HEADER]: '1',
    });

    // 2. AGY loopback bridge rewrites base URLs and injects auth token
    const openedUrls: string[] = [];
    const agyBridge: ClientRuntimeBridge = {
      apiBaseUrl: 'http://127.0.0.1:54321/comfy-scratch/',
      authToken: 'tok_agy_123',
      capabilities: AGY_CAPABILITIES,
      openExternalUrl: async (url) => {
        openedUrls.push(url);
      },
    };

    expect(buildRuntimeApiUrl(agyBridge, '/api/settings')).toBe(
      'http://127.0.0.1:54321/comfy-scratch/api/settings',
    );
    expect(buildRuntimeEventStreamUrl(agyBridge)).toBe(
      'http://127.0.0.1:54321/comfy-scratch/api/events?token=tok_agy_123',
    );
    expect(
      resolveRuntimeAssetUrl(
        agyBridge,
        'comfy-scratch/api/media/view?type=output&filename=hero.png',
      ),
    ).toBe('http://127.0.0.1:54321/comfy-scratch/api/media/view?type=output&filename=hero.png&token=tok_agy_123');
    expect(resolveRuntimeAssetUrl(agyBridge, 'data:image/png;base64,AAAA')).toBe(
      'data:image/png;base64,AAAA',
    );
    expect(
      appendBridgeAuthToken('http://127.0.0.1:54321/comfy-scratch/stage?token=already', 'tok_agy_123'),
    ).toBe('http://127.0.0.1:54321/comfy-scratch/stage?token=already');

    // Verify createHostTransport attaches X-Comfy-Scratch-Token on GET and POST
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init ? { init } : {}) });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const transport = createHostTransport(agyBridge);
      await transport.fetchHostSettings?.();
      await transport.updateHostSettings?.({ proxyUrl: 'http://127.0.0.1:7890' });
    } finally {
      globalThis.fetch = prevFetch;
    }

    expect(calls[0]?.url).toBe('http://127.0.0.1:54321/comfy-scratch/api/settings');
    expect((calls[0]?.init?.headers as Record<string, string>)[COMFY_SCRATCH_AUTH_TOKEN_HEADER]).toBe(
      'tok_agy_123',
    );
    expect(calls[1]?.url).toBe('http://127.0.0.1:54321/comfy-scratch/api/settings');
    expect((calls[1]?.init?.headers as Record<string, string>)[COMFY_SCRATCH_AUTH_TOKEN_HEADER]).toBe(
      'tok_agy_123',
    );
    expect((calls[1]?.init?.headers as Record<string, string>)[COMFY_SCRATCH_CLIENT_CSRF_HEADER]).toBe(
      '1',
    );

    // 3. openPopoutStage delegates to bridge.openExternalUrl on non-DSH hosts
    const store = new StudioStore({
      runtimeBridge: agyBridge,
      transport: {
        fetchPopoutInfo: async () => null,
      },
    });
    const outcome = await openPopoutStage({
      store,
      isDarkTheme: () => true,
    });
    expect(outcome.opened).toBe('browser_auth');
    expect(openedUrls).toEqual([
      'http://127.0.0.1:54321/comfy-scratch/stage?theme=dark&token=tok_agy_123',
    ]);
    store.dispose();
  });

  it('conditionally hides Settings tab under DSH and renders redacted write-only Settings UI under AGY', async () => {
    const publicSettings: ComfyScratchPublicSettings = {
      comfyBaseUrl: 'http://127.0.0.1:8188',
      comfyInstallDir: 'E:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI',
      comfySharedDir: 'E:\\Comfy-Desktop\\ComfyUI-Shared',
      simulatorMode: 'rx9070xt_twin',
      hardwareProfile: 'rocm_rx9070xt',
      pythonExecPath: '',
      defaultGateMode: 'review_first',
      defaultTier: 'balanced_864p',
      watchdogSilentMs: 600_000,
      autoPurgeIdleMs: 15_000,
      belowNormalPriority: true,
      proxyUrl: 'http://127.0.0.1:7890',
      cloudTrainerBaseUrl: 'https://trainer.example.com',
      secretsConfigured: {
        civitaiApiKey: true,
        hfToken: false,
        cloudTrainerApiKey: true,
      },
      hostCapabilities: AGY_CAPABILITIES,
    };

    // 1. DSH default (`showBuiltinSettingsTab: false`): Settings tab MUST NOT render
    const dshStore = new StudioStore({
      runtimeBridge: {
        apiBaseUrl: 'comfy-scratch',
        capabilities: DEFAULT_DSH_HOST_CAPABILITIES,
      },
      transport: {},
    });
    dshStore.openEnvDrawer({ tab: 'bootstrap' });
    const dshHtml = renderToStaticMarkup(
      React.createElement(EnvironmentSetupDrawer, {
        store: dshStore,
        snapshot: dshStore.getSnapshot(),
      }),
    );
    expect(dshHtml).toContain('data-env-tab="bootstrap"');
    expect(dshHtml).toContain('data-env-tab="inspect"');
    expect(dshHtml).not.toContain('data-env-tab="settings"');
    expect(dshHtml).not.toContain('data-env-settings-panel="true"');
    dshStore.dispose();

    // 2. AGY host (`showBuiltinSettingsTab: true`): Settings tab & redacted secret badges render
    const agyStore = new StudioStore({
      runtimeBridge: {
        apiBaseUrl: 'http://127.0.0.1:54321/comfy-scratch',
        authToken: 'tok_test',
        capabilities: AGY_CAPABILITIES,
      },
      transport: {
        fetchHostSettings: async () => ({ ok: true, settings: publicSettings }),
      },
    });
    agyStore.openEnvDrawer({ tab: 'settings' });
    await agyStore.refreshHostSettings();

    const agyHtml = renderToStaticMarkup(
      React.createElement(EnvironmentSetupDrawer, {
        store: agyStore,
        snapshot: agyStore.getSnapshot(),
      }),
    );
    expect(agyHtml).toContain('data-env-tab="settings"');
    expect(agyHtml).toContain('data-env-settings-panel="true"');
    expect(agyHtml).toContain('data-secret-row="civitaiApiKey" data-secret-configured="true"');
    expect(agyHtml).toContain('data-secret-row="hfToken" data-secret-configured="false"');
    expect(agyHtml).toContain('已配置（已脱敏）');
    expect(agyHtml).toContain('未配置');
    expect(agyHtml).toContain('type="password"');
    expect(agyHtml).toContain('data-action="save-host-settings"');
    agyStore.dispose();
  });
});
