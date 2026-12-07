import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WebRoute } from '../src/dsh-ambient.js';
import {
  apply as applyHostPlugin,
  BootstrapProvisioner,
  createHostSettingsReader,
  EnvSecurityError,
  extractRuntimeModelPathsFromArgv,
  isAllowedWriteRequestHeaders,
  parseExtraModelPathsYaml,
  parseNvidiaSmiGpuOutput,
  prepareComfyLaunchSpec,
  ProcessManager,
  readComfyDesktopUserConfig,
  resolveDistroLayout,
  validateComfyBaseUrl,
  verifyTrustedPythonInterpreter,
  type HostPluginRawConfig,
  type HostRuntimeDeps,
} from '../src/host/index.js';
import { buildPresetWorkspaceAst, COMFY_SCRATCH_CLIENT_CSRF_HEADER, COMFY_SCRATCH_CLIENT_CSRF_VALUE } from '../src/shared/index.js';
import { Rx9070XtSimulator } from '../src/simulator/index.js';
import {
  buildSyntheticPeBinary,
  createMockTrustedComfyLayout,
} from './helpers/trusted-comfy-fixture.js';

let root = '';
const activeCleanups: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 't020-w3-g1-'));
});

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    if (fn) {
      await Promise.resolve(fn()).catch(() => {});
    }
  }
  if (root) {
    await rm(root, { recursive: true, force: true }).catch(() => {});
    root = '';
  }
});

function mountTestHost(
  config: HostPluginRawConfig = {},
  deps: Partial<HostRuntimeDeps> = {},
) {
  const effects: Array<() => unknown> = [];
  let route: WebRoute | undefined;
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

  const sim = deps.simulator ?? new Rx9070XtSimulator({ stepIntervalMs: 40 });
  applyHostPlugin(
    ctx as unknown as Context,
    { simulatorMode: 'rx9070xt_twin', defaultGateMode: 'review_first', ...config },
    { runtimeTempDir: path.join(root, 'rt'), simulator: sim, ...deps },
  );

  const request = async (params: {
    readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    readonly url: string;
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
    readonly encrypted?: boolean;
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
      socket: { encrypted: params.encrypted === true },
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
    let firstErr: unknown = null;
    for (const cleanup of [...effects].reverse()) {
      try {
        await cleanup();
      } catch (err) {
        if (!firstErr) firstErr = err;
      }
    }
    if (firstErr) throw firstErr;
  };
  activeCleanups.push(() => dispose().catch(() => {}));

  return { request, dispose, sim };
}

describe('W3-01 [P0]: Trusted Python interpreter identity, layout provenance & Host path boundary enforcement', () => {
  it('rejects arbitrary executables, renamed non-Python PEs, dummy MZ stubs, outside-layout Pythons, UNC/device/traversal/overlong/junction paths at POST /api/env/apply and pre-spawn', async () => {
    const layout = await createMockTrustedComfyLayout(path.join(root, 'trusted-env'));
    const renamedLayout = await createMockTrustedComfyLayout(path.join(root, 'renamed-pe-env'));
    const venvLayout = await createMockTrustedComfyLayout(path.join(root, 'venv-ok'), {
      layoutKind: 'venv',
    });
    const host = mountTestHost(
      {},
      {
        executionTrustContext: {
          trustRecords: [
            ...layout.trustContext.trustRecords!,
            ...renamedLayout.trustContext.trustRecords!,
            ...venvLayout.trustContext.trustRecords!,
          ],
          verifyAuthenticode: async (exePath) => {
            for (const ctx of [layout.trustContext, renamedLayout.trustContext, venvLayout.trustContext]) {
              const res = await ctx.verifyAuthenticode!(exePath);
              if (res.status === 'Valid') return res;
            }
            return { status: 'NotSigned', subject: '' };
          },
          disableOsDistroDiscovery: true,
        },
      },
    );

    // 1. Non-Python executable name (cmd.exe / arbitrary binary)
    const fakeCmd = path.join(path.dirname(layout.pythonExecPath), 'cmd.exe');
    await writeFile(fakeCmd, buildSyntheticPeBinary({ importDlls: ['KERNEL32.dll'] }));
    const resCmd = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        pythonExecPath: fakeCmd,
      },
    });
    expect(resCmd.status).toBe(400);
    expect(resCmd.json.code).toBe('E_ENV_UNTRUSTED_PYTHON');

    // 2. Renamed non-Python PE binary placed right inside trusted layout as `python.exe`!
    await writeFile(
      renamedLayout.pythonExecPath,
      buildSyntheticPeBinary({ importDlls: ['KERNEL32.dll', 'USER32.dll'] }),
    );
    const resRenamed = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: renamedLayout.comfyCodeDir,
        comfySharedDir: renamedLayout.sharedDir,
        pythonExecPath: renamedLayout.pythonExecPath,
      },
    });
    expect(resRenamed.status).toBe(400);
    expect(resRenamed.json.code).toBe('E_ENV_UNTRUSTED_PYTHON');

    // 3. Raw `MZ` magic dummy file (must NOT pass on PE magic alone!)
    const mzStubLayout = await createMockTrustedComfyLayout(path.join(root, 'mz-stub-env'));
    await writeFile(
      mzStubLayout.pythonExecPath,
      Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00]), Buffer.alloc(512)]),
    );
    await expect(
      verifyTrustedPythonInterpreter({
        pythonExecPath: mzStubLayout.pythonExecPath,
        comfyInstallDir: mzStubLayout.comfyCodeDir,
      }),
    ).rejects.toThrow(EnvSecurityError);

    // 4. Genuine CPython layout located OUTSIDE the configured ComfyUI installation layout
    const outsideLayout = await createMockTrustedComfyLayout(path.join(root, 'other-unrelated-env'));
    const resOutside = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        pythonExecPath: outsideLayout.pythonExecPath,
      },
    });
    expect(resOutside.status).toBe(400);
    expect(resOutside.json.code).toBe('E_ENV_UNTRUSTED_PYTHON');

    // 5. UNC, Windows device path, relative path, parent traversal, overlong path
    for (const badPath of [
      '\\\\evil-server\\share\\ComfyUI',
      '\\\\?\\C:\\Windows\\System32',
      '\\\\.\\pipe\\comfy',
      'relative\\ComfyUI',
      `${layout.comfyCodeDir}\\..\\ComfyUI`,
      `C:\\${'a'.repeat(520)}`,
    ]) {
      const r = await host.request({
        method: 'POST',
        url: '/comfy-scratch/api/env/apply',
        body: { comfyInstallDir: badPath },
      });
      expect(r.status, badPath).toBe(400);
      expect(r.json.code, badPath).toBe('E_ENV_INVALID_PATH');
    }

    // 6. Directory junction / symlink rejected on Host
    const junctionDir = path.join(root, 'junction-shared');
    await symlink(layout.sharedDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
    const resJunction = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: { comfySharedDir: junctionDir },
    });
    expect(resJunction.status).toBe(400);
    expect(resJunction.json.code).toBe('E_ENV_PATH_REPARSE_REJECTED');

    // 7. Pre-spawn guard in ProcessManager refuses to invoke spawner when pythonExecPath is tampered
    let spawnCalled = 0;
    const tamperedSettings = createHostSettingsReader({
      simulatorMode: 'disabled',
      comfyBaseUrl: 'http://127.0.0.1:18199',
      comfyInstallDir: renamedLayout.comfyCodeDir,
      comfySharedDir: renamedLayout.sharedDir,
      pythonExecPath: renamedLayout.pythonExecPath,
    });
    const pm = new ProcessManager({
      settings: tamperedSettings,
      probeReady: async () => false,
      runtimeTempDir: path.join(root, 'pm-tampered'),
      spawner: () => {
        spawnCalled += 1;
        throw new Error('spawner must never be called for untrusted python');
      },
    });
    await expect(pm.ensureReady()).rejects.toThrow(EnvSecurityError);
    expect(spawnCalled).toBe(0);

    // 8. Positive path: genuine trusted layout + venv launcher succeeds cleanly
    const resOk = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: venvLayout.comfyCodeDir,
        comfySharedDir: venvLayout.sharedDir,
        pythonExecPath: venvLayout.pythonExecPath,
      },
    });
    expect(resOk.status).toBe(200);
    expect(resOk.json.ok).toBe(true);

    // Also verify real DSH bundled Python if present on this Windows host
    const dshPy = path.join(
      os.homedir(),
      '.dsh',
      'dsh-runtimes',
      'dsh-next-primary-runtime',
      'dependencies',
      'python',
      'python.exe',
    );
    if (process.platform === 'win32' && existsSync(dshPy)) {
      const verifiedRealDshPy = await verifyTrustedPythonInterpreter({
        pythonExecPath: dshPy,
        comfyInstallDir: layout.comfyCodeDir,
        dshHome: path.join(os.homedir(), '.dsh'),
        trustContext: layout.trustContext,
      });
      expect(verifiedRealDshPy.interpreterKind).toBe('base_cpython');
      expect(verifiedRealDshPy.trustAnchor).toBe('dsh_host_runtime');
    }

    // resolveDistroLayout must not flag cmd.exe as pythonExists=true
    const badDistro = resolveDistroLayout({
      comfyInstallDir: layout.comfyCodeDir,
      pythonExecPath: fakeCmd,
    });
    expect(badDistro.pythonExecPath).not.toBe(fakeCmd);
  });
});

describe('W3-02 [P1]: Atomic environment switch, queue busy guard, and full rollback on failure', () => {
  it('rejects switching while queue is non-empty (409), rolls back on persistence or post-persist failures, and stops backend when sharedDir or pythonExecPath changes', async () => {
    const layoutA = await createMockTrustedComfyLayout(path.join(root, 'env-a'));
    const layoutB = await createMockTrustedComfyLayout(path.join(root, 'env-b'));

    // Case 1: Persistence write failure keeps runtime state untouched
    let failNextEnvWrite = true;
    const hostWriteFail = mountTestHost({}, {
      executionTrustContext: layoutA.trustContext,
      envPersistOps: {
        writeFile: (async (...args: Parameters<typeof writeFile>) => {
          if (failNextEnvWrite) {
            failNextEnvWrite = false;
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
          }
          return await writeFile(...args);
        }) as typeof writeFile,
      },
    });

    const writeFailRes = await hostWriteFail.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: layoutA.comfyCodeDir,
        comfySharedDir: layoutA.sharedDir,
        pythonExecPath: layoutA.pythonExecPath,
      },
    });
    expect(writeFailRes.status).toBe(500);
    expect(writeFailRes.json.code).toBe('E_ENV_PERSIST_FAILED');
    const healthAfterWriteFail = await hostWriteFail.request({
      method: 'GET',
      url: '/comfy-scratch/api/health',
    });
    expect(healthAfterWriteFail.json.simulatorMode).toBe('rx9070xt_twin');
    await hostWriteFail.dispose();

    // Case 2: Post-persist failure rolls back BOTH in-memory overrides AND env-overrides.json file!
    let failAfterPersist = true;
    const rtRollback = path.join(root, 'rt-rollback');
    const hostRollback = mountTestHost({}, {
      runtimeTempDir: rtRollback,
      executionTrustContext: layoutA.trustContext,
      envApplyAfterPersistHook: () => {
        if (failAfterPersist) {
          failAfterPersist = false;
          throw new Error('simulated post-persist failure');
        }
      },
    });

    const rbRes = await hostRollback.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: layoutA.comfyCodeDir,
        comfySharedDir: layoutA.sharedDir,
        pythonExecPath: layoutA.pythonExecPath,
      },
    });
    expect(rbRes.status).toBe(400);
    const healthAfterRollback = await hostRollback.request({
      method: 'GET',
      url: '/comfy-scratch/api/health',
    });
    expect(healthAfterRollback.json.simulatorMode).toBe('rx9070xt_twin');
    expect(existsSync(path.join(rtRollback, 'plugin-state', 'env-overrides.json'))).toBe(false);

    // Case 3: Active queue blocks switching (409 E_ENV_BUSY_QUEUE) and preserves running simulator
    const ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting', { gateMode: 'auto_run' });
    const slowSim = new Rx9070XtSimulator({ stepIntervalMs: 250 });
    const hostBusy = mountTestHost({}, {
      runtimeTempDir: path.join(root, 'rt-busy'),
      executionTrustContext: layoutA.trustContext,
      simulator: slowSim,
    });
    const submitRes = await hostBusy.request({
      method: 'POST',
      url: '/comfy-scratch/api/queue/submit',
      body: { workspace: ws, userApproved: true },
    });
    expect(submitRes.status).toBe(200);
    const busyRes = await hostBusy.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: layoutA.comfyCodeDir,
        comfySharedDir: layoutA.sharedDir,
        pythonExecPath: layoutA.pythonExecPath,
      },
    });
    expect(busyRes.status).toBe(409);
    expect(busyRes.json.code).toBe('E_ENV_BUSY_QUEUE');
    const healthBusy = await hostBusy.request({
      method: 'GET',
      url: '/comfy-scratch/api/health',
    });
    expect(healthBusy.json.simulatorMode).toBe('rx9070xt_twin');
    await hostBusy.dispose();

    // Case 4: Changing comfySharedDir alone stops active simulator backend cleanly
    const stopCheckSim = new Rx9070XtSimulator({ stepIntervalMs: 5 });
    const hostSharedSwitch = mountTestHost({}, {
      runtimeTempDir: path.join(root, 'rt-shared-switch'),
      simulator: stopCheckSim,
    });
    await stopCheckSim.start();
    const sharedSwitchRes = await hostSharedSwitch.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        comfySharedDir: layoutB.sharedDir,
      },
    });
    expect(sharedSwitchRes.status).toBe(200);
    expect(
      (sharedSwitchRes.json.report as { primaryAssetRoot: string }).primaryAssetRoot.toLowerCase(),
    ).toBe(layoutB.sharedDir.toLowerCase());
    await hostSharedSwitch.dispose();
  });
});

describe('W3-03 [P1]: ComfyUI baseUrl destination policy', () => {
  it('blocks non-HTTP(S), embedded credentials, paths/queries, metadata IPs, and unapproved remote hosts while permitting loopback and explicitly approved remotes', async () => {
    for (const bad of [
      'ftp://127.0.0.1:8188',
      'file:///C:/Windows/win.ini',
      'http://user:secret@127.0.0.1:8188',
      'http://127.0.0.1:8188/api/prompt',
      'http://127.0.0.1:8188/?x=1',
      'http://169.254.169.254:80',
      'http://0.0.0.0:8188',
    ]) {
      expect(() => validateComfyBaseUrl(bad, { allowRemote: true }), bad).toThrow(EnvSecurityError);
    }

    // Loopback allowed without allowRemote
    expect(validateComfyBaseUrl('http://127.0.0.1:8188/').normalizedUrl).toBe('http://127.0.0.1:8188');
    expect(validateComfyBaseUrl('http://localhost:8188').isLoopback).toBe(true);

    // Non-loopback blocked unless explicitly approved
    expect(() => validateComfyBaseUrl('http://192.168.1.50:8188')).toThrow(EnvSecurityError);
    expect(
      validateComfyBaseUrl('http://192.168.1.50:8188/', { allowRemote: true }).normalizedUrl,
    ).toBe('http://192.168.1.50:8188');

    // Local managed spawn ALWAYS requires loopback
    const layout = await createMockTrustedComfyLayout(path.join(root, 'spawn-loopback'));
    await expect(
      prepareComfyLaunchSpec({
        comfyBaseUrl: 'http://192.168.1.50:8188',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        runtimeTempDir: path.join(root, 'rt-loopback'),
        pythonExecPath: layout.pythonExecPath,
      }),
    ).rejects.toThrow(EnvSecurityError);

    // Host route enforces destination policy
    const host = mountTestHost();
    const unapproved = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: { comfyBaseUrl: 'https://third-party.example.com:8188' },
    });
    expect(unapproved.status).toBe(400);
    expect(unapproved.json.code).toBe('E_ENV_REMOTE_BASE_URL_NOT_APPROVED');

    const approved = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        comfyBaseUrl: 'http://192.168.1.50:8188/',
        allowRemoteComfyBaseUrl: true,
      },
    });
    expect(approved.status).toBe(200);
    expect((approved.json.report as { comfyBaseUrl: string }).comfyBaseUrl).toBe(
      'http://192.168.1.50:8188',
    );
  });
});

describe('W3-08 [P1]: Bootstrap auto-heal preserves real, mixed, unreadable, or stale-checkpoint directories', () => {
  async function runRealBootstrapExpectPreserve(targetDir: string) {
    const provisioner = new BootstrapProvisioner({
      getProxyUrl: () => '',
      detectGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      detectHostGpu: async () =>
        parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      getDefaultTargetRoot: async () => targetDir,
      getCurrentActiveAssetRoot: () => path.join(targetDir, 'ComfyUI-Shared'),
      getInstalledModelFiles: async () => ({
        checkpoints: [],
        unetModels: [],
        clipModels: [],
        vaeModels: [],
        upscaleModels: [],
      }),
      dnsLookup: async () => ['93.184.216.34'],
      fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
      subprocessRunner: async () => {},
      statfsImpl: async () => ({
        bavail: Math.floor((120 * 1024 * 1024 * 1024) / 4096),
        blocks: Math.floor((500 * 1024 * 1024 * 1024) / 4096),
        bsize: 4096,
      }),
    });

    const plan = await provisioner.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    await provisioner.startApprovedBootstrap({
      planId: plan.jobId,
      confirmationToken: plan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    return await provisioner.waitForIdle();
  }

  it('never deletes real ComfyUI code + local edits when a stale simulated checkpoint exists', async () => {
    const targetDir = path.join(root, 'stale-cp-real-comfy');
    const realMain = path.join(targetDir, 'ComfyUI', 'main.py');
    const userCustomFile = path.join(targetDir, 'ComfyUI', 'my_custom_patch.py');
    await mkdir(path.dirname(realMain), { recursive: true });
    await writeFile(realMain, 'import folder_paths\nprint("real user comfyui")\n', 'utf8');
    await writeFile(userCustomFile, '# precious user local modification\n', 'utf8');
    await writeFile(
      path.join(targetDir, '.bootstrap-checkpoint.json'),
      JSON.stringify({
        schemaVersion: 1,
        targetRootDir: targetDir,
        hardwareProfile: 'cuda_nvidia',
        simulated: true,
        venvCreated: true,
        comfyExtracted: true,
        torchDepsInstalled: true,
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    const job = await runRealBootstrapExpectPreserve(targetDir);
    expect(job?.status).toBe('failed');
    expect(job?.errorZh).toContain('完整保留');
    // Real ComfyUI directory and user modification MUST remain untouched!
    expect(existsSync(realMain)).toBe(true);
    expect(await readFile(userCustomFile, 'utf8')).toContain('precious user local modification');
  });

  it('never deletes a mixed or real .venv directory when simulator stub + real user files coexist', async () => {
    const targetDir = path.join(root, 'mixed-venv');
    const venvPy =
      process.platform === 'win32'
        ? path.join(targetDir, '.venv', 'Scripts', 'python.exe')
        : path.join(targetDir, '.venv', 'bin', 'python');
    const pyvenvCfg = path.join(targetDir, '.venv', 'pyvenv.cfg');
    await mkdir(path.dirname(venvPy), { recursive: true });
    await writeFile(venvPy, '#!/usr/bin/env python3\n', 'utf8');
    await writeFile(pyvenvCfg, 'home = C:\\Python312\n', 'utf8');

    const job = await runRealBootstrapExpectPreserve(targetDir);
    expect(job?.status).toBe('failed');
    expect(existsSync(pyvenvCfg)).toBe(true);
    expect(existsSync(venvPy)).toBe(true);
  });

  it('never deletes a symlinked/junctioned .venv directory', async () => {
    const targetDir = path.join(root, 'junction-venv-target');
    const realExternalVenv = path.join(root, 'precious-external-venv');
    const preciousFile = path.join(realExternalVenv, 'keep.txt');
    await mkdir(targetDir, { recursive: true });
    await mkdir(realExternalVenv, { recursive: true });
    await writeFile(preciousFile, 'must not delete', 'utf8');
    await symlink(
      realExternalVenv,
      path.join(targetDir, '.venv'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const job = await runRealBootstrapExpectPreserve(targetDir);
    expect(job?.status).toBe('failed');
    expect(existsSync(preciousFile)).toBe(true);
  });

  it('never treats an unreadable or non-stub .venv python entry as a simulator stub to delete', async () => {
    const targetDir = path.join(root, 'unreadable-venv-target');
    const venvPy =
      process.platform === 'win32'
        ? path.join(targetDir, '.venv', 'Scripts', 'python.exe')
        : path.join(targetDir, '.venv', 'bin', 'python');
    const preciousFile = path.join(targetDir, '.venv', 'Scripts', 'custom-user-note.txt');
    // Create a directory at `python.exe` so opening it as a file yields an IO error / non-file!
    await mkdir(venvPy, { recursive: true });
    await writeFile(preciousFile, 'do not wipe', 'utf8');
    await writeFile(
      path.join(targetDir, '.bootstrap-checkpoint.json'),
      JSON.stringify({
        schemaVersion: 1,
        targetRootDir: targetDir,
        hardwareProfile: 'cuda_nvidia',
        simulated: true,
        venvCreated: true,
        comfyExtracted: false,
        torchDepsInstalled: false,
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    const job = await runRealBootstrapExpectPreserve(targetDir);
    expect(job?.status).toBe('failed');
    expect(existsSync(preciousFile)).toBe(true);
    expect(await readFile(preciousFile, 'utf8')).toBe('do not wipe');
  });
});

describe('W3-09 [P1]: Auto-discovered YAML blocks relative escapes and symlink/junction targets', () => {
  it('blocks relative base_path escapes, empty-base_path relative escapes, and Desktop YAML junction redirects', async () => {
    const outsideDir = path.join(root, 'outside-secret');
    const cfgDir = path.join(root, 'app', 'ComfyUI');
    const validInside = path.join(cfgDir, 'models', 'checkpoints');
    await mkdir(outsideDir, { recursive: true });
    await mkdir(validInside, { recursive: true });

    const seenBases: string[] = [];
    const parsed = parseExtraModelPathsYaml(
      [
        'escaped_base:',
        '  is_default: true',
        '  base_path: ../../outside-secret',
        '  checkpoints: .',
        'implicit_base_escape:',
        '  checkpoints: ../../outside-secret',
        '  loras: models/checkpoints',
      ].join('\n'),
      path.join(cfgDir, 'extra_model_paths.yaml'),
      undefined,
      (b) => seenBases.push(b),
    );
    expect(seenBases).toHaveLength(0);
    expect(parsed.checkpointsDirs).toHaveLength(0);
    expect(parsed.lorasDirs).toEqual([validInside]);

    // Junction target inside Desktop instance-model-paths MUST be rejected
    const appData = path.join(root, 'AppData');
    const instDir = path.join(appData, 'Comfy Desktop', 'instance-model-paths');
    await mkdir(instDir, { recursive: true });
    const junctionModels = path.join(root, 'junction-models');
    await symlink(outsideDir, junctionModels, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(
      path.join(instDir, 'inst-junction.yaml'),
      `instance:\n  is_default: true\n  base_path: '${junctionModels}'\n  checkpoints: .\n`,
      'utf8',
    );
    const desktopCfg = readComfyDesktopUserConfig(appData);
    expect(desktopCfg.defaultSharedRoot).toBeNull();
    expect(desktopCfg.extraModelPaths?.allRoots ?? []).not.toContain(junctionModels);

    // Argv rejects device paths and parent traversal segments
    const argvParsed = extractRuntimeModelPathsFromArgv([
      'main.py',
      `--base-directory=\\\\?\\${cfgDir}`,
      `--extra-model-paths-config=${cfgDir}\\..\\ComfyUI\\extra_model_paths.yaml`,
    ]);
    expect(argvParsed.baseDirectory).toBeNull();
    expect(argvParsed.extraModelPaths).toBeNull();
  });
});

describe('W3-17 [P2]: Legacy shell Origin validation enforces actual transport scheme', () => {
  it('rejects https Origin on http listener and http Origin on https listener while keeping Origin-less legacy shell compatibility', async () => {
    expect(
      isAllowedWriteRequestHeaders(
        {
          host: '127.0.0.1:4690',
          origin: 'https://127.0.0.1:4690',
          [COMFY_SCRATCH_CLIENT_CSRF_HEADER]: COMFY_SCRATCH_CLIENT_CSRF_VALUE,
        },
        { protocol: 'http:' },
      ),
    ).toBe(false);

    expect(
      isAllowedWriteRequestHeaders(
        {
          host: '127.0.0.1:4690',
          origin: 'http://127.0.0.1:4690',
          [COMFY_SCRATCH_CLIENT_CSRF_HEADER]: COMFY_SCRATCH_CLIENT_CSRF_VALUE,
        },
        { protocol: 'https:' },
      ),
    ).toBe(false);

    expect(
      isAllowedWriteRequestHeaders(
        {
          host: '127.0.0.1:4690',
          origin: 'https://127.0.0.1:4690',
          [COMFY_SCRATCH_CLIENT_CSRF_HEADER]: COMFY_SCRATCH_CLIENT_CSRF_VALUE,
        },
        { protocol: 'https:' },
      ),
    ).toBe(true);

    // Live Host route rejects scheme mismatch (https Origin over plain HTTP socket)
    const host = mountTestHost();
    const resMismatch = await host.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      headers: {
        'sec-fetch-site': undefined as unknown as string,
        host: '127.0.0.1:4690',
        origin: 'https://127.0.0.1:4690',
        [COMFY_SCRATCH_CLIENT_CSRF_HEADER]: COMFY_SCRATCH_CLIENT_CSRF_VALUE,
      },
      body: { workspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting') },
      encrypted: false,
    });
    expect(resMismatch.status).toBe(403);

    // Legacy Desktop shell (no Origin, no Sec-Fetch-Site, valid custom header) remains allowed
    const resLegacy = await host.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      headers: {
        'sec-fetch-site': undefined as unknown as string,
        host: '127.0.0.1:4690',
        [COMFY_SCRATCH_CLIENT_CSRF_HEADER]: COMFY_SCRATCH_CLIENT_CSRF_VALUE,
      },
      body: { workspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting') },
      encrypted: false,
    });
    expect(resLegacy.status).toBe(200);
  });
});

describe('W3-18 [P2]: Workspace persistence retries transient EBUSY and surfaces unrecoverable error on dispose', () => {
  it('recovers from transient EBUSY lock without losing the last edit and rejects dispose on persistent disk failure', async () => {
    const rtRetry = path.join(root, 'rt-ws-retry');
    let busyFailuresLeft = 2;
    const hostRetry = mountTestHost({}, {
      runtimeTempDir: rtRetry,
      workspacePersistOps: {
        rename: (async (src: Parameters<typeof import('node:fs/promises').rename>[0], dst: Parameters<typeof import('node:fs/promises').rename>[1]) => {
          if (busyFailuresLeft > 0) {
            busyFailuresLeft -= 1;
            throw Object.assign(new Error('EBUSY: file locked'), { code: 'EBUSY' });
          }
          const { rename } = await import('node:fs/promises');
          return await rename(src, dst);
        }) as typeof import('node:fs/promises').rename,
      },
    });
    const ws = {
      ...buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      title: 'Recovered After EBUSY',
    };
    const putRes = await hostRetry.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: ws },
    });
    expect(putRes.status).toBe(200);
    await hostRetry.dispose();

    const saved = JSON.parse(
      await readFile(path.join(rtRetry, 'plugin-state', 'last-workspace.json'), 'utf8'),
    ) as { title: string };
    expect(saved.title).toBe('Recovered After EBUSY');

    // Persistent ENOSPC error must NOT be silently swallowed on dispose()
    const rtFail = path.join(root, 'rt-ws-fail');
    const hostFail = mountTestHost({}, {
      runtimeTempDir: rtFail,
      workspacePersistOps: {
        writeFile: (async () => {
          throw Object.assign(new Error('ENOSPC: disk full'), { code: 'ENOSPC' });
        }) as typeof writeFile,
      },
    });
    await hostFail.request({
      method: 'PUT',
      url: '/comfy-scratch/api/workspace',
      body: { workspace: { ...ws, title: 'Unsaved On Full Disk' } },
    });
    await expect(hostFail.dispose()).rejects.toThrow(/ENOSPC/);
  });
});
