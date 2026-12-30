import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { TLSSocket } from 'node:tls';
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

/**
 * Pure-Node zero-dependency self-signed X.509 v3 certificate generator with DNS SubjectAltName
 * so W3R-05 tests verify real Node TLS SNI & hostname identity checks without requiring an `openssl` binary.
 */
function generateSelfSignedTlsCertForDns(dnsName: string): {
  readonly keyPem: string;
  readonly certPem: string;
} {
  const derLen = (len: number): Buffer => {
    if (len < 0x80) return Buffer.from([len]);
    const bytes: number[] = [];
    let n = len;
    while (n > 0) {
      bytes.unshift(n & 0xff);
      n >>= 8;
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const tlv = (tag: number, ...parts: readonly Buffer[]): Buffer => {
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
  };
  const oid = (nums: readonly number[]): Buffer => {
    const out: number[] = [nums[0]! * 40 + nums[1]!];
    for (let i = 2; i < nums.length; i += 1) {
      let v = nums[i]!;
      const enc: number[] = [v & 0x7f];
      v >>= 7;
      while (v > 0) {
        enc.unshift((v & 0x7f) | 0x80);
        v >>= 7;
      }
      out.push(...enc);
    }
    return tlv(0x06, Buffer.from(out));
  };
  const intBuf = (buf: Buffer): Buffer =>
    tlv(0x02, buf[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
  const bitStr = (buf: Buffer): Buffer => tlv(0x03, Buffer.concat([Buffer.from([0]), buf]));
  const utcTime = (d: Date): Buffer => {
    const pad = (n: number) => String(n).padStart(2, '0');
    const s =
      `${String(d.getUTCFullYear()).slice(-2)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
      `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
    return tlv(0x17, Buffer.from(s, 'ascii'));
  };

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  const sha256WithRsaAlg = tlv(0x30, oid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00]));
  const cnRdn = tlv(
    0x31,
    tlv(0x30, oid([2, 5, 4, 3]), tlv(0x0c, Buffer.from(dnsName, 'utf8'))),
  );
  const name = tlv(0x30, cnRdn);
  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const validity = tlv(0x30, utcTime(notBefore), utcTime(notAfter));

  // X.509 v3 Extensions: BasicConstraints (CA:TRUE) + SubjectAltName (dNSName = dnsName)
  const basicConstraintsExt = tlv(
    0x30,
    oid([2, 5, 29, 19]),
    tlv(0x01, Buffer.from([0xff])),
    tlv(0x04, tlv(0x30, tlv(0x01, Buffer.from([0xff])))),
  );
  const sanExt = tlv(
    0x30,
    oid([2, 5, 29, 17]),
    tlv(0x04, tlv(0x30, tlv(0x82, Buffer.from(dnsName, 'ascii')))),
  );
  const extensions = tlv(0xa3, tlv(0x30, basicConstraintsExt, sanExt));

  const tbsCert = tlv(
    0x30,
    tlv(0xa0, intBuf(Buffer.from([2]))), // version v3
    intBuf(Buffer.from([0x01, 0x23, 0x45, 0x67])),
    sha256WithRsaAlg,
    name,
    validity,
    name,
    spkiDer,
    extensions,
  );

  const signer = createSign('RSA-SHA256');
  signer.update(tbsCert);
  const sig = signer.sign(privateKey);
  const certDer = tlv(0x30, tbsCert, sha256WithRsaAlg, bitStr(sig));
  const b64 = certDer.toString('base64').match(/.{1,64}/g)?.join('\n') ?? '';
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  return { keyPem, certPem };
}

function buildUnmaskedServerWsFrame(opcode: number, payload: Buffer): Buffer {
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x80 | opcode;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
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
      server.closeAllConnections?.();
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

  it('W3R-04: hydration increments revision ONCE, rolls back pre-hydration canvas when post-hydration fails with no concurrent edit, and preserves concurrent edits during/after hydration', async () => {
    const root = await makeTempDir('w3r04-hydration-');
    const layout = await createMockTrustedComfyLayout(path.join(root, 'comfy'));
    // Place an alternative Krea NVFP4 weight in layout.sharedDir so switching to disabled mode
    // triggers `hydrateWorkspaceForInstalledKreaWeights` to genuinely rewrite model_1.params.unetName!
    const unetDir = path.join(layout.sharedDir, 'models', 'unet');
    await mkdir(unetDir, { recursive: true });
    await writeFile(path.join(unetDir, 'krea2_turbo_nvfp4.safetensors'), Buffer.alloc(64, 1));

    // Path A: Failure AFTER hydration with NO concurrent edit -> hydration increments revision ONCE, rollback restores pre-hydration canvas!
    let revBeforeHydrateA = 0;
    let revObservedAtHydrateHookA = 0;
    let hydratedChangedA = false;
    const hostA = mountTestHost(undefined, {
      executionTrustContext: layout.trustContext,
      afterEnvWorkspaceHydrationHook: async ({ workspaceRevision, hydratedChanged }) => {
        revObservedAtHydrateHookA = workspaceRevision;
        hydratedChangedA = hydratedChanged;
        throw new Error('simulated_post_hydration_broadcast_failure');
      },
    });
    const initWsA = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    revBeforeHydrateA = initWsA.json.workspaceRevision as number;
    const initUnetA = (
      initWsA.json.workspace as { blocks: Record<string, { params: Record<string, unknown> }> }
    ).blocks.model_1?.params.unetName;

    const failA = await hostA.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        pythonExecPath: layout.pythonExecPath,
      },
    });
    expect(failA.status).toBe(400);
    expect(hydratedChangedA).toBe(true);
    // Hydration MUST increment workspaceRevision by EXACTLY 1 (never 2)!
    expect(revObservedAtHydrateHookA).toBe(revBeforeHydrateA + 1);

    const afterWsA = await hostA.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    const afterUnetA = (
      afterWsA.json.workspace as { blocks: Record<string, { params: Record<string, unknown> }> }
    ).blocks.model_1?.params.unetName;
    expect(afterUnetA).toBe(initUnetA);
    expect(afterWsA.json.workspaceRevision).toBe(revBeforeHydrateA + 2);

    // Path B: Concurrent edit arrives right after hydration before failure -> rollback MUST NOT overwrite user's edit!
    let hostBRef!: ReturnType<typeof mountTestHost>;
    let revAtConcurrentEdit = 0;
    hostBRef = mountTestHost(undefined, {
      executionTrustContext: layout.trustContext,
      afterEnvWorkspaceHydrationHook: async ({ hydratedWorkspace, workspaceRevision, hydratedChanged }) => {
        expect(hydratedChanged).toBe(true);
        const edited = structuredClone(hydratedWorkspace);
        for (const blk of Object.values(edited.blocks)) {
          if (blk.kind === 'prompt_positive') {
            (blk.params as Record<string, unknown>).text = 'concurrent_edit_during_hydration_window';
          }
        }
        const putRes = await hostBRef.request({
          method: 'PUT',
          url: '/comfy-scratch/api/workspace',
          body: { workspace: edited, baseRevision: workspaceRevision },
        });
        expect(putRes.status).toBe(200);
        revAtConcurrentEdit = putRes.json.workspaceRevision as number;
        throw new Error('post_hydration_failure_after_concurrent_edit');
      },
    });

    const failB = await hostBRef.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        pythonExecPath: layout.pythonExecPath,
      },
    });
    expect(failB.status).toBe(400);
    const afterWsB = await hostBRef.request({ method: 'GET', url: '/comfy-scratch/api/workspace' });
    expect(afterWsB.json.workspaceRevision).toBe(revAtConcurrentEdit);
    expect(
      (afterWsB.json.workspace as { blocks: Record<string, { params: Record<string, unknown> }> })
        .blocks.prompt_pos_1?.params.text,
    ).toBe('concurrent_edit_during_hydration_window');
  });

  it('W3R-04: returns 500 E_ENV_ROLLBACK_INCOMPLETE when managed_child rollback would degrade to external_attached instead of restoring managed_child ownership', async () => {
    const root = await makeTempDir('w3r04-ownership-');
    const layoutA = await createMockTrustedComfyLayout(path.join(root, 'comfyA'));
    const layoutB = await createMockTrustedComfyLayout(path.join(root, 'comfyB'));

    let externalListenerActive = false;
    let managedReady = false;
    const host = mountTestHost(
      {
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18288',
        comfyInstallDir: layoutA.comfyCodeDir,
        comfySharedDir: layoutA.sharedDir,
        pythonExecPath: layoutA.pythonExecPath,
      },
      {
        spawner: () => {
          managedReady = true;
          return createFakeChildHandle(77881);
        },
        processTreeKiller: async () => {
          managedReady = false;
        },
        isPidAlive: () => false,
        coldStartTimeoutMs: 2_000,
        pollIntervalMs: 10,
        fetchImpl: (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/system_stats')) {
            return externalListenerActive || managedReady
              ? new Response(JSON.stringify({ system: { os: 'nt', argv: [] }, devices: [] }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                })
              : new Response(null, { status: 503 });
          }
          return new Response(JSON.stringify({ error: 'warmup_probe_stop' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
        executionTrustContext: {
          ...layoutB.trustContext,
          trustRecords: [...layoutA.trustContext.trustRecords!, ...layoutB.trustContext.trustRecords!],
          verifyAuthenticode: async (exePath) => {
            const r = await layoutA.trustContext.verifyAuthenticode!(exePath);
            return r.status === 'Valid' ? r : await layoutB.trustContext.verifyAuthenticode!(exePath);
          },
        },
        afterEnvBackendStopHook: async () => {
          // Simulate an unrelated external process binding the old port before rollback runs!
          externalListenerActive = true;
          throw new Error('switch_target_inspection_failed');
        },
      },
    );

    // 1. Warm up real Host ProcessManager into genuine `managed_child` (`ready_idle`) ownership
    await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/queue/submit',
      body: { userApproved: true },
    });
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const h = await host.request({ method: 'GET', url: '/comfy-scratch/api/health' });
      if (
        h.json.ownershipMode === 'managed_child' &&
        h.json.backendState === 'ready_idle' &&
        h.json.queueDepth === 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    const preHealth = await host.request({ method: 'GET', url: '/comfy-scratch/api/health' });
    expect(preHealth.json.ownershipMode).toBe('managed_child');
    expect(preHealth.json.backendState).toBe('ready_idle');

    // 2. Switch to layoutB -> stops managed_child -> external listener takes over port -> rollback MUST NOT degrade to external_attached!
    const failRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: layoutB.comfyCodeDir,
        comfySharedDir: layoutB.sharedDir,
        pythonExecPath: layoutB.pythonExecPath,
      },
    });
    expect(failRes.status).toBe(500);
    expect(failRes.json.code).toBe('E_ENV_ROLLBACK_INCOMPLETE');
    expect(String(failRes.json.error)).toContain('managed_child');

    const postHealth = await host.request({ method: 'GET', url: '/comfy-scratch/api/health' });
    expect(postHealth.json.ownershipMode).not.toBe('external_attached');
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

  it('W3R-05: connects WebSocket directly to validated pinned IP (observing real peer & Host), enforces TLS SNI/hostname identity on wss://, rejects WS 3xx, and enforces pinned transport parity on injected HTTP transports', async () => {
    // 1. Bind a real RFC 6455 WebSocket server specifically on `127.0.0.2` (distinct from 127.0.0.1!)
    let observedWsHost = '';
    let observedWsLocalAddr = '';
    const wsServer = http.createServer((req, res) => {
      if (req.url?.startsWith('/ws-redirect')) {
        res.writeHead(302, { location: 'http://127.0.0.1:8188/ws' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ system: { os: 'nt', argv: [] }, devices: [] }));
    });
    const wsUpgradedSockets = new Set<import('node:stream').Duplex>();
    wsServer.on('upgrade', (req, socket) => {
      wsUpgradedSockets.add(socket);
      socket.once('close', () => wsUpgradedSockets.delete(socket));
      observedWsHost = req.headers.host ?? '';
      observedWsLocalAddr = (socket as import('node:net').Socket).localAddress ?? '';
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      // Push 1 JSON status frame + 1 ComfyUI binary PNG preview frame
      const statusFrame = buildUnmaskedServerWsFrame(
        0x1,
        Buffer.from(JSON.stringify({ type: 'status', data: { status: { exec_info: { queue_remaining: 0 } }, sid: 'sid_pin' } }), 'utf8'),
      );
      const previewPayload = Buffer.alloc(12);
      previewPayload.writeUInt32BE(1, 0);
      previewPayload.writeUInt32BE(2, 4);
      previewPayload.write('PNG!', 8, 'ascii');
      const binFrame = buildUnmaskedServerWsFrame(0x2, previewPayload);
      socket.write(Buffer.concat([statusFrame, binFrame]));
    });
    await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.2', () => resolve()));
    const wsPort = (wsServer.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const sock of wsUpgradedSockets) sock.destroy();
          wsServer.closeAllConnections?.();
          wsServer.close(() => resolve());
        }),
    );

    const wsDomainOrigin = `http://ws-pinned.lan.test:${wsPort}`;
    let wsLookupCalls = 0;
    const receivedKinds: string[] = [];
    const pinnedWsClient = new ComfyClient({
      getBaseUrl: () => wsDomainOrigin,
      getTrustedRemoteOrigins: () => new Set([wsDomainOrigin]),
      dnsLookup: async () => {
        wsLookupCalls += 1;
        // 1st call returns validated loopback 127.0.0.2; a second unpinned resolution would poison!
        return wsLookupCalls === 1 ? ['127.0.0.2'] : ['169.254.169.254'];
      },
    });
    const gotBothFrames = createDeferred<void>();
    const session = await pinnedWsClient.connectWs({
      clientId: 'cid_pinned',
      onEvent: (ev) => {
        receivedKinds.push(ev.kind);
        if (receivedKinds.includes('status') && receivedKinds.includes('preview_binary')) {
          gotBothFrames.resolve();
        }
      },
    });
    await gotBothFrames.promise;
    expect(session.connectedPeerAddress).toBe('127.0.0.2');
    expect(observedWsLocalAddr).toBe('127.0.0.2');
    expect(observedWsHost).toBe(`ws-pinned.lan.test:${wsPort}`);
    expect(wsLookupCalls).toBe(1);
    session.close();

    // 2. WebSocket 3xx redirect handshake MUST be rejected with E_ENV_REDIRECT_BLOCKED!
    const wsRedirectServer = await startLocalHttpServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.2:${wsPort}/ws` });
      res.end();
    });
    const wsRedirClient = new ComfyClient({ getBaseUrl: () => wsRedirectServer.baseUrl });
    await expect(
      wsRedirClient.connectWs({ clientId: 'cid_redir', onEvent: () => {} }),
    ).rejects.toMatchObject({ code: 'E_ENV_REDIRECT_BLOCKED' });

    // 3. Real HTTPS + WSS TLS server bound to 127.0.0.2 with SAN `DNS:ws-tls.lan.test`:
    //    Verifies pinned IP dial + preserved Host + TLS SNI + strict hostname certificate verification!
    const { keyPem, certPem } = generateSelfSignedTlsCertForDns('ws-tls.lan.test');
    let observedTlsSni = '';
    let observedTlsLocalAddr = '';
    let observedTlsHost = '';
    const tlsServer = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
      const tlsSock = req.socket as TLSSocket;
      observedTlsSni = typeof tlsSock.servername === 'string' ? tlsSock.servername : '';
      observedTlsLocalAddr = tlsSock.localAddress ?? '';
      observedTlsHost = req.headers.host ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ system: { os: 'tls_ok', argv: [] }, devices: [] }));
    });
    const tlsUpgradedSockets = new Set<import('node:stream').Duplex>();
    tlsServer.on('upgrade', (req, socket) => {
      tlsUpgradedSockets.add(socket);
      socket.once('close', () => tlsUpgradedSockets.delete(socket));
      const tlsSock = socket as TLSSocket;
      observedTlsSni = typeof tlsSock.servername === 'string' ? tlsSock.servername : '';
      observedTlsLocalAddr = tlsSock.localAddress ?? '';
      observedTlsHost = req.headers.host ?? '';
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.2', () => resolve()));
    const tlsPort = (tlsServer.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const sock of tlsUpgradedSockets) sock.destroy();
          tlsServer.closeAllConnections?.();
          tlsServer.close(() => resolve());
        }),
    );

    const tlsGoodOrigin = `https://ws-tls.lan.test:${tlsPort}`;
    const tlsClient = new ComfyClient({
      getBaseUrl: () => tlsGoodOrigin,
      getTrustedRemoteOrigins: () => new Set([tlsGoodOrigin]),
      dnsLookup: async () => ['127.0.0.2'],
      tlsCa: certPem,
    });
    const tlsStats = await tlsClient.getSystemStats();
    expect(tlsStats.system.os).toBe('tls_ok');
    expect(observedTlsSni).toBe('ws-tls.lan.test');
    expect(observedTlsLocalAddr).toBe('127.0.0.2');
    expect(observedTlsHost).toBe(`ws-tls.lan.test:${tlsPort}`);

    const wssSession = await tlsClient.connectWs({ clientId: 'cid_tls', onEvent: () => {} });
    expect(wssSession.connectedPeerAddress).toBe('127.0.0.2');
    expect(observedTlsSni).toBe('ws-tls.lan.test');
    wssSession.close();

    // Wrong hostname against the same pinned 127.0.0.2 TLS cert MUST fail TLS identity check!
    const tlsWrongOrigin = `https://wrong-identity.lan.test:${tlsPort}`;
    const tlsWrongClient = new ComfyClient({
      getBaseUrl: () => tlsWrongOrigin,
      getTrustedRemoteOrigins: () => new Set([tlsWrongOrigin]),
      dnsLookup: async () => ['127.0.0.2'],
      tlsCa: certPem,
    });
    await expect(tlsWrongClient.getSystemStats()).rejects.toThrow(/altname|certificate|TLS|hostname|identity/i);
    await expect(
      tlsWrongClient.connectWs({ clientId: 'cid_wrong_tls', onEvent: () => {} }),
    ).rejects.toThrow(/altname|certificate|TLS|hostname|identity/i);

    // 4. Injected HTTP transport parity:
    //    (a) Plain unpinned `fetchImpl` against a non-IP domain MUST be rejected (E_ENV_UNPINNED_TRANSPORT) with 0 calls!
    let unpinnedFetchCalls = 0;
    const unpinnedFetchClient = new ComfyClient({
      getBaseUrl: () => wsDomainOrigin,
      getTrustedRemoteOrigins: () => new Set([wsDomainOrigin]),
      dnsLookup: async () => ['127.0.0.2'],
      fetchImpl: (async () => {
        unpinnedFetchCalls += 1;
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });
    await expect(unpinnedFetchClient.getSystemStats()).rejects.toMatchObject({
      code: 'E_ENV_UNPINNED_TRANSPORT',
    });
    expect(unpinnedFetchCalls).toBe(0);

    //    (b) `pinnedHttpTransport` receives exact pinned IP, preserved Host, and TLS servername, and 3xx is still rejected!
    let capturedTransportPin = '';
    let capturedTransportHost = '';
    let capturedTransportSni = '';
    const customPinnedClient = new ComfyClient({
      getBaseUrl: () => tlsGoodOrigin,
      getTrustedRemoteOrigins: () => new Set([tlsGoodOrigin]),
      dnsLookup: async () => ['127.0.0.2'],
      pinnedHttpTransport: async (req) => {
        capturedTransportPin = req.dest.pinnedIp;
        capturedTransportHost = req.headers.host ?? '';
        capturedTransportSni = req.tlsServername ?? '';
        return new Response(JSON.stringify({ system: { os: 'pinned_transport', argv: [] }, devices: [] }), {
          status: 200,
        });
      },
    });
    const ptStats = await customPinnedClient.getSystemStats();
    expect(ptStats.system.os).toBe('pinned_transport');
    expect(capturedTransportPin).toBe('127.0.0.2');
    expect(capturedTransportHost).toBe(`ws-tls.lan.test:${tlsPort}`);
    expect(capturedTransportSni).toBe('ws-tls.lan.test');

    const customPinned3xxClient = new ComfyClient({
      getBaseUrl: () => tlsGoodOrigin,
      getTrustedRemoteOrigins: () => new Set([tlsGoodOrigin]),
      dnsLookup: async () => ['127.0.0.2'],
      pinnedHttpTransport: async () =>
        new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } }),
    });
    await expect(customPinned3xxClient.getSystemStats()).rejects.toMatchObject({
      code: 'E_ENV_REDIRECT_BLOCKED',
    });
  });

  it('W3R-05 (HTTP/HTTPS connection reuse bound to approved IP): consecutive requests for same hostname:port resolving to different approved IPs reach the newly approved endpoint instead of reusing keep-alive pool', async () => {
    // 1. Two distinct local HTTP servers listening on the EXACT SAME PORT on 127.0.0.1 vs 127.0.0.2,
    //    both advertising persistent keep-alive connections!
    let ep1Hits = 0;
    let ep2Hits = 0;
    let ep1Host = '';
    let ep2Host = '';
    let ep2LocalAddr = '';

    const ep1 = http.createServer((req, res) => {
      ep1Hits += 1;
      ep1Host = req.headers.host ?? '';
      res.writeHead(200, {
        'content-type': 'application/json',
        connection: 'keep-alive',
        'keep-alive': 'timeout=60, max=100',
      });
      res.end(JSON.stringify({ system: { os: 'endpoint_1', argv: [] }, devices: [] }));
    });
    ep1.keepAliveTimeout = 60_000;
    await new Promise<void>((resolve) => ep1.listen(0, '127.0.0.1', () => resolve()));
    const sharedPort = (ep1.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          ep1.closeAllConnections?.();
          ep1.close(() => resolve());
        }),
    );

    const ep2 = http.createServer((req, res) => {
      ep2Hits += 1;
      ep2Host = req.headers.host ?? '';
      ep2LocalAddr = req.socket.localAddress ?? '';
      res.writeHead(200, {
        'content-type': 'application/json',
        connection: 'keep-alive',
        'keep-alive': 'timeout=60, max=100',
      });
      res.end(JSON.stringify({ system: { os: 'endpoint_2', argv: [] }, devices: [] }));
    });
    ep2.keepAliveTimeout = 60_000;
    await new Promise<void>((resolve) => ep2.listen(sharedPort, '127.0.0.2', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          ep2.closeAllConnections?.();
          ep2.close(() => resolve());
        }),
    );

    const sharedOrigin = `http://pool-rebind.lan.test:${sharedPort}`;
    let currentApprovedIp = '127.0.0.1';
    const httpClient = new ComfyClient({
      getBaseUrl: () => sharedOrigin,
      getTrustedRemoteOrigins: () => new Set([sharedOrigin]),
      dnsLookup: async () => [currentApprovedIp],
    });

    const stats1 = await httpClient.getSystemStats();
    expect(stats1.system.os).toBe('endpoint_1');
    expect(ep1Hits).toBe(1);
    expect(ep2Hits).toBe(0);
    expect(ep1Host).toBe(`pool-rebind.lan.test:${sharedPort}`);

    // Immediately switch approved IP for the EXACT same hostname:port while endpoint 1's keep-alive socket would be idle!
    currentApprovedIp = '127.0.0.2';
    const stats2 = await httpClient.getSystemStats();
    expect(stats2.system.os).toBe('endpoint_2');
    expect(ep1Hits).toBe(1);
    expect(ep2Hits).toBe(1);
    expect(ep2LocalAddr).toBe('127.0.0.2');
    expect(ep2Host).toBe(`pool-rebind.lan.test:${sharedPort}`);

    // 2. Repeat on HTTPS with TLS SNI & certificate verification across 127.0.0.1 vs 127.0.0.2 on the same port!
    const { keyPem, certPem } = generateSelfSignedTlsCertForDns('pool-tls-rebind.lan.test');
    let tlsEp1Hits = 0;
    let tlsEp2Hits = 0;
    let tlsEp2Sni = '';
    let tlsEp2LocalAddr = '';
    let tlsEp2Host = '';

    const tlsEp1 = https.createServer({ key: keyPem, cert: certPem }, (_req, res) => {
      tlsEp1Hits += 1;
      res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
      res.end(JSON.stringify({ system: { os: 'tls_ep_1', argv: [] }, devices: [] }));
    });
    tlsEp1.keepAliveTimeout = 60_000;
    await new Promise<void>((resolve) => tlsEp1.listen(0, '127.0.0.1', () => resolve()));
    const sharedTlsPort = (tlsEp1.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          tlsEp1.closeAllConnections?.();
          tlsEp1.close(() => resolve());
        }),
    );

    const tlsEp2 = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
      tlsEp2Hits += 1;
      const sock = req.socket as TLSSocket;
      tlsEp2Sni = typeof sock.servername === 'string' ? sock.servername : '';
      tlsEp2LocalAddr = sock.localAddress ?? '';
      tlsEp2Host = req.headers.host ?? '';
      res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
      res.end(JSON.stringify({ system: { os: 'tls_ep_2', argv: [] }, devices: [] }));
    });
    tlsEp2.keepAliveTimeout = 60_000;
    await new Promise<void>((resolve) => tlsEp2.listen(sharedTlsPort, '127.0.0.2', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          tlsEp2.closeAllConnections?.();
          tlsEp2.close(() => resolve());
        }),
    );

    const sharedTlsOrigin = `https://pool-tls-rebind.lan.test:${sharedTlsPort}`;
    let currentTlsIp = '127.0.0.1';
    const httpsClient = new ComfyClient({
      getBaseUrl: () => sharedTlsOrigin,
      getTrustedRemoteOrigins: () => new Set([sharedTlsOrigin]),
      dnsLookup: async () => [currentTlsIp],
      tlsCa: certPem,
    });

    const tlsStats1 = await httpsClient.getSystemStats();
    expect(tlsStats1.system.os).toBe('tls_ep_1');
    expect(tlsEp1Hits).toBe(1);
    expect(tlsEp2Hits).toBe(0);

    currentTlsIp = '127.0.0.2';
    const tlsStats2 = await httpsClient.getSystemStats();
    expect(tlsStats2.system.os).toBe('tls_ep_2');
    expect(tlsEp1Hits).toBe(1);
    expect(tlsEp2Hits).toBe(1);
    expect(tlsEp2LocalAddr).toBe('127.0.0.2');
    expect(tlsEp2Sni).toBe('pool-tls-rebind.lan.test');
    expect(tlsEp2Host).toBe(`pool-tls-rebind.lan.test:${sharedTlsPort}`);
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
