import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebRoute } from '../src/dsh-ambient.js';
import {
  apply as applyHostPlugin,
  ComfyClient,
  createHostSettingsReader,
  CustomNodeManager,
  deriveComfyWsUrl,
  EnvSecurityError,
  formatUrlOriginFromParts,
  isBlockedComfyDestinationIp,
  isLoopbackHostname,
  isLoopbackIp,
  prepareComfyLaunchSpec,
  ProcessManager,
  resolveAndValidateComfyDestination,
  validateComfyBaseUrl,
  type HostPluginRawConfig,
  type HostRuntimeDeps,
  type ManagedChildProcessHandle,
  type ProcessSpawner,
} from '../src/host/index.js';
import { CustomNodeSimulator, Rx9070XtSimulator } from '../src/simulator/index.js';
import {
  createIsolatedDshPythonRuntime,
  createMockTrustedComfyLayout,
} from './helpers/trusted-comfy-fixture.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDeferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeChildHandle(pid = 43210): ManagedChildProcessHandle {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  return Object.assign(emitter, {
    pid,
    stdout,
    stderr,
    kill: () => {
      emitter.emit('exit', 0, null);
      return true;
    },
  }) as unknown as ManagedChildProcessHandle;
}

async function startLocalHttpServer(
  handler: http.RequestListener,
): Promise<{
  readonly baseUrl: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  cleanups.push(close);
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    close,
  };
}

function mountTestHost(
  config: HostPluginRawConfig = {},
  deps: Partial<HostRuntimeDeps> = {},
) {
  const effects: Array<() => unknown> = [];
  let route: WebRoute | undefined;
  const stateDir = path.join(
    os.tmpdir(),
    `w3r-env-host-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  tempDirs.push(stateDir);

  const ctx = {
    webServer: {
      register(r: WebRoute) {
        route = r;
        return () => {};
      },
    },
    connection: { requestRejection: () => undefined },
    tools: { register: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    effect(fn: () => (() => unknown) | void) {
      const cleanup = fn();
      if (cleanup) effects.push(cleanup);
    },
  };

  const sim = deps.simulator ?? new Rx9070XtSimulator({ stepIntervalMs: 30 });
  applyHostPlugin(
    ctx as unknown as Context,
    {
      simulatorMode: 'rx9070xt_twin',
      defaultGateMode: 'auto_run',
      comfyBaseUrl: 'http://127.0.0.1:8188',
      comfySharedDir: path.join(stateDir, 'shared'),
      ...config,
    },
    {
      hostStateDir: stateDir,
      runtimeTempDir: path.join(stateDir, 'rt'),
      simulator: sim,
      ...deps,
    },
  );

  const request = async (params: {
    readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    readonly url: string;
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
  }): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> => {
    const rawBody = params.body !== undefined ? JSON.stringify(params.body) : '';
    const req = Object.assign(Readable.from(rawBody ? [rawBody] : []), {
      method: params.method,
      url: params.url,
      headers: {
        'sec-fetch-site': 'same-origin',
        ...(rawBody ? { 'content-type': 'application/json' } : {}),
        ...(params.headers ?? {}),
      },
      socket: { encrypted: false },
    });
    let text = '';
    const res = {
      statusCode: 0,
      setHeader() {},
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) text = String(chunk);
      },
    };
    await route!.handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    return {
      status: res.statusCode,
      json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    };
  };

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    while (effects.length > 0) {
      const fn = effects.pop();
      if (fn) await Promise.resolve(fn()).catch(() => {});
    }
    await sim.stop().catch(() => {});
  };
  cleanups.push(dispose);

  const stateStorageDir = path.join(stateDir, 'rt', 'plugin-state');
  return { request, stateDir, stateStorageDir, sim, dispose };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await Promise.resolve(fn()).catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('W3R-04 [P1]: Env switch admission gate & complete post-stop rollback', () => {
  it('blocks concurrent queue/submit and sweep/start with 409 E_ENV_BUSY_QUEUE while env persist/switch is mid-flight', async () => {
    const root = await makeTempDir('w3r04-gate-');
    const layout = await createMockTrustedComfyLayout(path.join(root, 'comfy'));
    const enteredPersist = createDeferred<void>();
    const releasePersist = createDeferred<void>();

    const host = mountTestHost(undefined, {
      executionTrustContext: layout.trustContext,
      beforeEnvPersistWriteHook: async () => {
        enteredPersist.resolve();
        await releasePersist.promise;
      },
    });

    // Start env switch and pause deterministically right before atomic persist write
    const envSwitchPromise = host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        pythonExecPath: layout.pythonExecPath,
      },
    });

    await enteredPersist.promise;

    // While env switch is mid-flight, BOTH normal queue submission AND batch sweep MUST be rejected with 409 E_ENV_BUSY_QUEUE!
    const submitRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/queue/submit',
      body: { userApproved: true },
    });
    expect(submitRes.status).toBe(409);
    expect(submitRes.json.code).toBe('E_ENV_BUSY_QUEUE');

    const sweepRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/sweep/start',
      body: {
        mode: 'seed_draw',
        count: 2,
        userApproved: true,
      },
    });
    expect(sweepRes.status).toBe(409);
    expect(sweepRes.json.code).toBe('E_ENV_BUSY_QUEUE');

    // Assert zero queued jobs & no active sweep
    const queueStatus = await host.request({
      method: 'GET',
      url: '/comfy-scratch/api/queue',
    });
    expect(queueStatus.status).toBe(200);
    expect(queueStatus.json.jobs).toEqual([]);

    const sweepStatus = await host.request({
      method: 'GET',
      url: '/comfy-scratch/api/sweep/status',
    });
    expect(sweepStatus.json.sweep).toBeNull();

    releasePersist.resolve();
    const applyRes = await envSwitchPromise;
    expect(applyRes.status).toBe(200);
  });

  it('restores stopped simulator_twin backend AND preserves concurrent user workspace edits when failure occurs AFTER stop()', async () => {
    const root = await makeTempDir('w3r04-rollback-');
    const layout = await createMockTrustedComfyLayout(path.join(root, 'comfy'));

    let sawColdStoppedAfterStop = false;
    let hostRef!: ReturnType<typeof mountTestHost>;

    hostRef = mountTestHost(undefined, {
      executionTrustContext: layout.trustContext,
      afterEnvBackendStopHook: async () => {
        // 1. Confirm backend was actually stopped before this fault!
        const healthDuringTx = await hostRef.request({
          method: 'GET',
          url: '/comfy-scratch/api/health',
        });
        sawColdStoppedAfterStop = healthDuringTx.json.backendState === 'cold_stopped';

        // 2. Simulate user editing workspace while env switch is in progress
        const wsRes = await hostRef.request({
          method: 'GET',
          url: '/comfy-scratch/api/workspace',
        });
        const currentWs = wsRes.json.workspace as {
          blocks: Record<string, { kind: string; params: Record<string, unknown> }>;
        };
        const currentRev = wsRes.json.workspaceRevision as number;
        const editedWs = structuredClone(currentWs);
        for (const blk of Object.values(editedWs.blocks)) {
          if (blk.kind === 'prompt_positive') {
            blk.params.text = 'mid_tx_user_prompt_must_survive_rollback';
          }
        }
        const putRes = await hostRef.request({
          method: 'PUT',
          url: '/comfy-scratch/api/workspace',
          body: { workspace: editedWs, baseRevision: currentRev },
        });
        expect(putRes.status).toBe(200);

        // 3. Inject post-stop failure to trigger full transactional rollback
        throw new Error('simulated_post_stop_diagnostic_crash');
      },
    });

    // Warm up simulator_twin by completing one quick simulator job so backend is genuinely `ready_idle` before env switch
    const warmup = await hostRef.request({
      method: 'POST',
      url: '/comfy-scratch/api/queue/submit',
      body: { userApproved: true },
    });
    expect(warmup.status).toBe(200);
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const h = await hostRef.request({ method: 'GET', url: '/comfy-scratch/api/health' });
      if (h.json.backendState === 'ready_idle' && h.json.queueDepth === 0) {
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    const preHealth = await hostRef.request({ method: 'GET', url: '/comfy-scratch/api/health' });
    expect(preHealth.json.backendState).toBe('ready_idle');

    const failRes = await hostRef.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        pythonExecPath: layout.pythonExecPath,
      },
    });
    expect(failRes.status).toBe(400);
    expect(String(failRes.json.error)).toContain('simulated_post_stop_diagnostic_crash');
    expect(sawColdStoppedAfterStop).toBe(true);

    // Rollback MUST have restored the stopped simulator_twin back to ready_idle!
    const healthAfter = await hostRef.request({
      method: 'GET',
      url: '/comfy-scratch/api/health',
    });
    expect(healthAfter.json.simulatorMode).toBe('rx9070xt_twin');
    expect(healthAfter.json.backendState).toBe('ready_idle');

    // Rollback MUST NOT clobber the user's concurrent workspace edit!
    const wsAfter = await hostRef.request({
      method: 'GET',
      url: '/comfy-scratch/api/workspace',
    });
    const afterBlocks = Object.values(
      (wsAfter.json.workspace as { blocks: Record<string, { kind: string; params: Record<string, unknown> }> })
        .blocks,
    );
    const posAfter = afterBlocks.find((b) => b.kind === 'prompt_positive');
    expect(posAfter?.params.text).toBe('mid_tx_user_prompt_must_survive_rollback');

    // Persisted overrides file must also have rolled back (deleted since there was no prior file)
    expect(existsSync(path.join(hostRef.stateStorageDir, 'env-overrides.json'))).toBe(false);
  });

  it('surfaces explicit 500 E_ENV_ROLLBACK_INCOMPLETE instead of swallowing disk rollback failure after stop()', async () => {
    const root = await makeTempDir('w3r04-diskrb-');
    const layout = await createMockTrustedComfyLayout(path.join(root, 'comfy'));

    let renameCount = 0;
    const host = mountTestHost(undefined, {
      executionTrustContext: layout.trustContext,
      envPersistOps: {
        rename: async (src, dst) => {
          renameCount += 1;
          // 1st rename = initial valid persist; 2nd rename = forward tx persist; 3rd rename = rollback write -> fail!
          if (renameCount === 3) {
            const err = Object.assign(new Error('EACCES: locked env-overrides.json on rollback'), {
              code: 'EACCES',
            });
            throw err;
          }
          await rename(src, dst);
        },
      },
      afterEnvBackendStopHook: async () => {
        if (renameCount >= 2) {
          throw new Error('post_stop_boom');
        }
      },
    });

    // Establish an initial persisted env-overrides.json (rename #1) so rollback must rewrite it (rename #3)
    const initialRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: { hardwareProfile: 'rocm_rx9070xt' },
    });
    expect(initialRes.status).toBe(200);
    expect(existsSync(path.join(host.stateStorageDir, 'env-overrides.json'))).toBe(true);

    // Attempt switch that fails after stop() and ALSO fails disk rollback -> MUST surface E_ENV_ROLLBACK_INCOMPLETE!
    const failedSwitch = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        pythonExecPath: layout.pythonExecPath,
      },
    });
    expect(failedSwitch.status).toBe(500);
    expect(failedSwitch.json.code).toBe('E_ENV_ROLLBACK_INCOMPLETE');
    expect(String(failedSwitch.json.error)).toContain('post_stop_boom');
    expect(String(failedSwitch.json.error)).toContain('磁盘配置回写失败');
  });
});

describe('W3R-05 [P1]: Binary IPv4/IPv6 classification, DNS pinning & strict redirect rejection', () => {
  it('blocks IPv4-mapped IPv6 hex canonical forms, NAT64, link-local, multicast & unspecified addresses even with allowRemote=true', async () => {
    const blockedUrls = [
      'http://[::ffff:a9fe:a9fe]:8188',
      'http://[::ffff:169.254.169.254]:8188',
      'http://[::ffff:0:0]:8188',
      'http://[::ffff:0:a9fe:a9fe]:8188',
      'http://[64:ff9b::a9fe:a9fe]:8188',
      'http://[fe80::1]:8188',
      'http://[ff02::1]:8188',
      'http://0.0.0.0:8188',
      'http://169.254.169.254:8188',
    ];
    for (const url of blockedUrls) {
      expect(() => validateComfyBaseUrl(url, { allowRemote: true })).toThrow(EnvSecurityError);
      await expect(
        resolveAndValidateComfyDestination(url, { allowRemote: true }),
      ).rejects.toThrow(EnvSecurityError);
    }

    expect(isBlockedComfyDestinationIp('::ffff:a9fe:a9fe')).toBe(true);
    expect(isBlockedComfyDestinationIp('::ffff:0:0')).toBe(true);
    expect(isLoopbackIp('::ffff:7f00:1')).toBe(true);
    expect(isLoopbackIp('::1')).toBe(true);
    expect(isLoopbackHostname('[::1]')).toBe(true);

    // Host route also rejects IPv4-mapped metadata even with allowRemoteComfyBaseUrl=true
    const host = mountTestHost();
    const res = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        comfyBaseUrl: 'http://[::ffff:a9fe:a9fe]:8188',
        allowRemoteComfyBaseUrl: true,
      },
    });
    expect(res.status).toBe(400);
    expect(res.json.code).toBe('E_ENV_INVALID_BASE_URL');
  });

  it('rejects DNS resolving to cloud metadata or IPv4-mapped metadata across HTTP and WebSocket ComfyClient entrypoints', async () => {
    let fetchCalls = 0;
    const makeClient = (resolvedIps: readonly string[]) =>
      new ComfyClient({
        getBaseUrl: () => 'http://comfy-dns-evil.example.test:8188',
        getTrustedRemoteOrigins: () => new Set(['http://comfy-dns-evil.example.test:8188']),
        dnsLookup: async () => resolvedIps,
        fetchImpl: (async () => {
          fetchCalls += 1;
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      });

    for (const badIps of [['169.254.169.254'], ['::ffff:a9fe:a9fe'], ['fe80::1']]) {
      const client = makeClient(badIps);
      expect(await client.probeReady(300)).toBe(false);
      await expect(client.getSystemStats()).rejects.toMatchObject({
        code: 'E_ENV_INVALID_BASE_URL',
      });
      await expect(
        client.submitPrompt({ prompt: {}, clientId: 'c1' }),
      ).rejects.toMatchObject({
        code: 'E_ENV_INVALID_BASE_URL',
      });
      await expect(
        client.uploadInputImage({ filename: 'a.png', bytes: Buffer.from([1, 2, 3]) }),
      ).rejects.toMatchObject({
        code: 'E_ENV_INVALID_BASE_URL',
      });
      await expect(
        client.connectWs({ clientId: 'c1', onEvent: () => {} }),
      ).rejects.toMatchObject({
        code: 'E_ENV_INVALID_BASE_URL',
      });
    }
    expect(fetchCalls).toBe(0);
  });

  it('refuses HTTP 3xx redirects without following them on real Node sockets and pins validated DNS IPs', async () => {
    let redirectTargetHits = 0;
    const secretTarget = await startLocalHttpServer((_req, res) => {
      redirectTargetHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ system: {}, devices: [] }));
    });

    const redirectingOrigin = await startLocalHttpServer((_req, res) => {
      res.writeHead(302, { location: `${secretTarget.baseUrl}/system_stats` });
      res.end();
    });

    // Real production ComfyClient (no custom fetchImpl!)
    const redirectClient = new ComfyClient({
      getBaseUrl: () => redirectingOrigin.baseUrl,
    });

    expect(await redirectClient.probeReady(1_000)).toBe(false);
    await expect(redirectClient.getSystemStats()).rejects.toMatchObject({
      code: 'E_ENV_REDIRECT_BLOCKED',
    });
    await expect(
      redirectClient.submitPrompt({ prompt: {}, clientId: 'c_redir' }),
    ).rejects.toMatchObject({
      code: 'E_ENV_REDIRECT_BLOCKED',
    });
    await expect(
      redirectClient.uploadInputImage({ filename: 'mask.png', bytes: Buffer.from([1, 2, 3, 4]) }),
    ).rejects.toMatchObject({
      code: 'E_ENV_REDIRECT_BLOCKED',
    });
    expect(redirectTargetHits).toBe(0);

    // DNS pinning test: non-IP hostname dials real local server on pinned 127.0.0.1 with preserved Host header
    let observedHostHeader = '';
    const okServer = await startLocalHttpServer((req, res) => {
      observedHostHeader = req.headers.host ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ system: { os: 'nt', argv: [] }, devices: [] }));
    });
    const pinnedOrigin = `http://pinned-comfy.lan.test:${okServer.port}`;
    let lookupCalls = 0;
    const pinnedClient = new ComfyClient({
      getBaseUrl: () => pinnedOrigin,
      getTrustedRemoteOrigins: () => new Set([pinnedOrigin]),
      dnsLookup: async () => {
        lookupCalls += 1;
        return ['127.0.0.1'];
      },
    });
    const stats = await pinnedClient.getSystemStats();
    expect(stats.system.os).toBe('nt');
    expect(observedHostHeader).toBe(`pinned-comfy.lan.test:${okServer.port}`);
    expect(lookupCalls).toBe(1);
  });
});

describe('W3R-11 [P1]: Legitimate launch configs (IPv6 loopback, static remote origin, DSH CustomNodeManager layout)', () => {
  it('serializes IPv6 loopback http://[::1]:8188 cleanly in launch spec and ProcessManager activeBaseUrl', async () => {
    const root = await makeTempDir('w3r11-ipv6-');
    const layout = await createMockTrustedComfyLayout(path.join(root, 'comfy'));

    expect(formatUrlOriginFromParts('http:', '::1', 8188)).toBe('http://[::1]:8188');

    const spec = await prepareComfyLaunchSpec({
      comfyBaseUrl: 'http://[::1]:8188',
      comfyInstallDir: layout.comfyCodeDir,
      comfySharedDir: layout.sharedDir,
      runtimeTempDir: path.join(root, 'rt'),
      pythonExecPath: layout.pythonExecPath,
      trustContext: layout.trustContext,
    });
    expect(spec.listenHost).toBe('::1');
    expect(spec.listenPort).toBe(8188);
    expect(spec.args).toContain('--listen');
    expect(spec.args).toContain('::1');

    let probeCount = 0;
    const spawnedSpecs: string[] = [];
    const spawner: ProcessSpawner = (launchSpec) => {
      spawnedSpecs.push(launchSpec.pythonCommand);
      return createFakeChildHandle(55667);
    };

    const pm = new ProcessManager({
      settings: {
        comfyBaseUrl: 'http://[::1]:8188',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        simulatorMode: 'disabled',
        belowNormalPriority: false,
        pythonExecPath: layout.pythonExecPath,
      },
      probeReady: async () => {
        probeCount += 1;
        return probeCount >= 2;
      },
      spawner,
      processTreeKiller: async () => {},
      isPidAlive: () => false,
      trustContext: layout.trustContext,
      runtimeTempDir: path.join(root, 'pm-rt'),
      coldStartTimeoutMs: 2_000,
      pollIntervalMs: 10,
    });
    cleanups.push(() => pm.stop());

    const activeUrl = await pm.ensureReady();
    expect(activeUrl).toBe('http://[::1]:8188');
    expect(pm.activeBaseUrl).toBe('http://[::1]:8188');
    expect(new URL(pm.activeBaseUrl).origin).toBe('http://[::1]:8188');
    expect(deriveComfyWsUrl(pm.activeBaseUrl, 'cid1')).toBe('ws://[::1]:8188/ws?clientId=cid1');
    expect(spawnedSpecs.length).toBe(1);
  });

  it('honors static configured remote comfyBaseUrl consistently across ProcessManager.probeExternalAttach and ComfyClient', async () => {
    const remoteServer = await startLocalHttpServer((req, res) => {
      if (req.url === '/system_stats') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ system: { os: 'linux', argv: [] }, devices: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const staticRemoteUrl = `http://static-remote-comfy.lan.test:${remoteServer.port}`;
    const settings = createHostSettingsReader({
      comfyBaseUrl: staticRemoteUrl,
      simulatorMode: 'disabled',
    });

    // Static non-loopback config origin MUST appear in trustedRemoteComfyOrigins without needing env-overrides.json!
    expect(settings.trustedRemoteComfyOrigins.has(staticRemoteUrl)).toBe(true);

    const client = new ComfyClient({
      getBaseUrl: () => settings.comfyBaseUrl,
      getTrustedRemoteOrigins: () => settings.trustedRemoteComfyOrigins,
      dnsLookup: async () => ['127.0.0.1'],
    });
    const pm = new ProcessManager({
      settings,
      probeReady: (timeoutMs) => client.probeReady(timeoutMs),
      processTreeKiller: async () => {},
    });

    const attached = await pm.probeExternalAttach(1_500);
    expect(attached).toBe(true);
    expect(pm.ownershipMode).toBe('external_attached');
    expect(pm.activeBaseUrl).toBe(staticRemoteUrl);
  });

  it('passes consistent DSH managed layout context into CustomNodeManager so DSH bundled runtime Python is trusted', async () => {
    const root = await makeTempDir('w3r11-cnode-');
    const dshRuntime = await createIsolatedDshPythonRuntime(path.join(root, 'dsh-home'));
    const layout = await createMockTrustedComfyLayout(path.join(root, 'comfy'), {
      dshHome: dshRuntime.dshHome,
    });

    const nodeSim = new CustomNodeSimulator();
    await nodeSim.start();
    cleanups.push(() => nodeSim.stop());

    const spawned: string[] = [];
    const manager = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir: layout.comfyCodeDir,
        customNodesDir: path.join(layout.comfyCodeDir, 'custom_nodes'),
        pythonExecPath: dshRuntime.basePythonExecPath,
        pythonExists: true,
        detectedTorchVersion: '2.9.1+cu128',
        proxyUrl: '',
      }),
      dshHome: dshRuntime.dshHome,
      trustContext: {
        ...layout.trustContext,
        dshHome: dshRuntime.dshHome,
      },
      simulator: nodeSim,
      allowedOutboundOrigins: [nodeSim.baseUrl],
      pypiIndexUrl: `${nodeSim.baseUrl}/simple`,
      gpuStackProbe: async () => ({ torch: '2.9.1+cu128' }),
      subprocessRunner: async (req) => {
        spawned.push(req.command);
        if (req.args.includes('--report')) {
          const reportIdx = req.args.indexOf('--report');
          const reportPath = req.args[reportIdx + 1]!;
          const whl = nodeSim.getMockWheelArtifact('gguf', '1.0.0');
          const { writeFile } = await import('node:fs/promises');
          await writeFile(
            reportPath,
            JSON.stringify({
              install: [
                {
                  metadata: { name: 'gguf', version: '1.0.0' },
                  download_info: {
                    url: whl.url,
                    archive_info: { hashes: { sha256: whl.sha256 } },
                  },
                },
              ],
            }),
            'utf8',
          );
        }
      },
    });

    const prep = await manager.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    expect(prep.ticket).toBeDefined();
    const finalJob = await manager.startApprovedInstall({
      ticketId: prep.ticket!.ticketId,
      confirmationToken: prep.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    expect(finalJob.status).toBe('completed');
    expect(spawned.length).toBeGreaterThan(0);
    expect(spawned[0]!.toLowerCase()).toBe(dshRuntime.basePythonExecPath.toLowerCase());
  });
});
