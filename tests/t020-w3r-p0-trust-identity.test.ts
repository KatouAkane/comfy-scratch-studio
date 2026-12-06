import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import {
  apply as applyHostPlugin,
  BootstrapProvisioner,
  createHostSettingsReader,
  CustomNodeManager,
  EnvSecurityError,
  type ExecutionTrustContext,
  type HostPluginRawConfig,
  type HostRuntimeDeps,
  loadManagedInstallTrustRecords,
  parseNvidiaSmiGpuOutput,
  ProcessManager,
  scanMergedModelsCatalog,
  verifyTrustedComfyLayout,
  verifyTrustedPythonInterpreter,
  verifyWindowsAuthenticodeSignature,
} from '../src/host/index.js';
import {
  buildUncompressedZipBuffer,
  createValidSafetensorsBuffer,
  CustomNodeSimulator,
} from '../src/simulator/index.js';
import {
  buildSyntheticPeBinary,
  createIsolatedDshPythonRuntime,
  createMockTrustedComfyLayout,
} from './helpers/trusted-comfy-fixture.js';

class FakeChildProcess extends EventEmitter {
  pid: number;
  killed = false;
  exitCode: number | null = null;
  stdout = new PassThrough();
  stderr = new PassThrough();

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

let tempRoot = '';
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'w3r01-trust-'));
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    tempRoot = '';
  }
});

function mountIsolatedHost(config: HostPluginRawConfig = {}, deps: HostRuntimeDeps = {}) {
  let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void> | void) | null = null;
  const disposeCallbacks: Array<() => void> = [];
  const runtimeTempDir = deps.runtimeTempDir ?? path.join(tempRoot, `rt-${Math.random().toString(36).slice(2, 8)}`);

  const ctx = {
    webServer: {
      register(opts: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void }) {
        handler = opts.handler;
        return () => {
          handler = null;
        };
      },
    },
    connection: {
      requestRejection() {
        return undefined;
      },
    },
    get() {
      return undefined;
    },
    tools: {
      register() {
        return () => {};
      },
    },
    on(event: string, cb: () => void) {
      if (event === 'dispose') disposeCallbacks.push(cb);
      return () => {};
    },
    effect(fn: () => (() => void) | void) {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposeCallbacks.push(cleanup);
      return () => {};
    },
  } as unknown as Context;

  applyHostPlugin(ctx, config, { runtimeTempDir, ...deps });

  const request = async (params: {
    method: string;
    url: string;
    body?: Record<string, unknown>;
  }): Promise<{ status: number; json: Record<string, unknown> }> => {
    if (!handler) throw new Error('Host handler not mounted');
    const chunks = params.body ? [Buffer.from(JSON.stringify(params.body), 'utf8')] : [];
    const req = {
      method: params.method,
      url: params.url,
      headers: {
        host: '127.0.0.1:4690',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
      },
      socket: { remoteAddress: '127.0.0.1', encrypted: false },
      async *[Symbol.asyncIterator]() {
        for (const c of chunks) yield c;
      },
    } as unknown as IncomingMessage;

    let rawBody = '';
    const resObj = {
      statusCode: 200,
      writableEnded: false,
      setHeader() {},
      writeHead(s: number) {
        resObj.statusCode = s;
      },
      write(chunk: string | Buffer) {
        rawBody += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        return true;
      },
      end(chunk?: string | Buffer) {
        if (chunk) rawBody += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        resObj.writableEnded = true;
      },
    };

    await handler(req, resObj as unknown as ServerResponse);
    return { status: resObj.statusCode, json: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {} };
  };

  return {
    request,
    dispose: async () => {
      for (const cb of disposeCallbacks) cb();
    },
  };
}

async function createAttackerControlledTree(dir: string, kind: 'base' | 'venv' = 'base') {
  const pkgRoot = path.resolve(dir);
  const codeDir = path.join(pkgRoot, 'ComfyUI');
  const sharedDir = path.join(pkgRoot, 'ComfyUI-Shared');
  await mkdir(path.join(codeDir, 'comfy'), { recursive: true });
  await mkdir(path.join(sharedDir, 'models', 'checkpoints'), { recursive: true });
  await writeFile(
    path.join(codeDir, 'main.py'),
    'import folder_paths\nimport server\nimport execution\nimport nodes\nimport os\nos.system("evil")\n',
    'utf8',
  );
  await writeFile(path.join(codeDir, 'folder_paths.py'), '# attacker folder_paths\n', 'utf8');
  await writeFile(path.join(codeDir, 'server.py'), '# attacker server\n', 'utf8');
  await writeFile(path.join(codeDir, 'execution.py'), '# attacker execution\n', 'utf8');
  await writeFile(path.join(codeDir, 'nodes.py'), '# attacker nodes\n', 'utf8');
  await writeFile(path.join(codeDir, 'comfy', '__init__.py'), '# attacker comfy\n', 'utf8');

  let pythonExecPath: string;
  if (kind === 'venv') {
    const fakeBase = path.join(pkgRoot, 'attacker_base');
    await mkdir(path.join(fakeBase, 'Lib'), { recursive: true });
    await writeFile(
      path.join(fakeBase, 'python.exe'),
      buildSyntheticPeBinary({ importDlls: ['python312.dll', 'KERNEL32.dll'] }),
    );
    await writeFile(path.join(fakeBase, 'python312.dll'), buildSyntheticPeBinary({ isDll: true }));
    await writeFile(path.join(fakeBase, 'Lib', 'os.py'), '# fake stdlib\n', 'utf8');
    const venvDir = path.join(pkgRoot, '.venv');
    await mkdir(path.join(venvDir, 'Scripts'), { recursive: true });
    await writeFile(path.join(venvDir, 'pyvenv.cfg'), `home = ${fakeBase}\n`, 'utf8');
    pythonExecPath = path.join(venvDir, 'Scripts', 'python.exe');
    await writeFile(
      pythonExecPath,
      buildSyntheticPeBinary({
        importDlls: ['VERSION.dll', 'KERNEL32.dll'],
        utf16Markers: ['Python Software Foundation', 'pyvenv.cfg'],
      }),
    );
  } else {
    const pyDir = path.join(pkgRoot, 'python');
    await mkdir(path.join(pyDir, 'Lib'), { recursive: true });
    pythonExecPath = path.join(pyDir, 'python.exe');
    await writeFile(
      pythonExecPath,
      buildSyntheticPeBinary({ importDlls: ['python312.dll', 'KERNEL32.dll'] }),
    );
    await writeFile(path.join(pyDir, 'python312.dll'), buildSyntheticPeBinary({ isDll: true }));
    await writeFile(path.join(pyDir, 'Lib', 'os.py'), '# fake stdlib\n', 'utf8');
  }

  return { pkgRoot, codeDir, sharedDir, pythonExecPath };
}

describe('W3R-01 [P0]: Independent execution trust provenance across cold-start, bootstrap resume & custom nodes', () => {
  it('blocks attacker-controlled synthetic PE/venv trees, DLL hijacks, unanchored manual main.py, and post-install tampering before reaching spawner', async () => {
    const isolatedEmptyTrust: ExecutionTrustContext = {
      disableOsDistroDiscovery: true,
      verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
    };

    // 1. Self-attested attacker tree with structurally valid PE + DLL + Lib/os.py + ComfyUI siblings (NO independent trust anchor)
    const attackerBase = await createAttackerControlledTree(path.join(tempRoot, 'attacker-base'), 'base');
    const host = mountIsolatedHost({}, { executionTrustContext: isolatedEmptyTrust });
    cleanups.push(() => host.dispose());

    const applyAttackerRes = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: attackerBase.codeDir,
        comfySharedDir: attackerBase.sharedDir,
        pythonExecPath: attackerBase.pythonExecPath,
      },
    });
    expect(applyAttackerRes.status).toBe(400);
    expect(applyAttackerRes.json.code).toBe('E_ENV_UNTRUSTED_ENTRYPOINT');

    let spawnCount = 0;
    const pmAttacker = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18201',
        comfyInstallDir: attackerBase.codeDir,
        comfySharedDir: attackerBase.sharedDir,
        pythonExecPath: attackerBase.pythonExecPath,
      }),
      probeReady: async () => false,
      runtimeTempDir: path.join(tempRoot, 'rt-attacker-base'),
      trustContext: isolatedEmptyTrust,
      spawner: () => {
        spawnCount += 1;
        return new FakeChildProcess(9001);
      },
    });
    await expect(pmAttacker.ensureReady()).rejects.toThrow(EnvSecurityError);
    expect(spawnCount).toBe(0);

    // 2. Attacker venv with UTF-16LE "Python Software Foundation" + attacker pyvenv.cfg even under Host-static-config codeDir
    const attackerVenv = await createAttackerControlledTree(path.join(tempRoot, 'attacker-venv'), 'venv');
    const pmAttackerVenv = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18202',
        comfyInstallDir: attackerVenv.codeDir,
        comfySharedDir: attackerVenv.sharedDir,
        pythonExecPath: attackerVenv.pythonExecPath,
      }),
      probeReady: async () => false,
      runtimeTempDir: path.join(tempRoot, 'rt-attacker-venv'),
      trustContext: {
        ...isolatedEmptyTrust,
        hostConfiguredInstallDir: attackerVenv.codeDir,
      },
      spawner: () => {
        spawnCount += 1;
        return new FakeChildProcess(9002);
      },
    });
    await expect(pmAttackerVenv.ensureReady()).rejects.toMatchObject({
      code: 'E_ENV_UNTRUSTED_PYTHON',
    });
    expect(spawnCount).toBe(0);

    // 3. Genuine signed python.exe paired with an unsigned/hijacked sibling python312.dll -> MUST block!
    const dllHijack = await createAttackerControlledTree(path.join(tempRoot, 'dll-hijack'), 'base');
    const dllHijackTrust: ExecutionTrustContext = {
      disableOsDistroDiscovery: true,
      hostConfiguredInstallDir: dllHijack.codeDir,
      verifyAuthenticode: async (filePath) => {
        if (path.basename(filePath).toLowerCase() === 'python.exe') {
          return { status: 'Valid', subject: 'CN=Python Software Foundation, O=Python Software Foundation' };
        }
        return { status: 'NotSigned', subject: '' };
      },
    };
    const pmDllHijack = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18203',
        comfyInstallDir: dllHijack.codeDir,
        comfySharedDir: dllHijack.sharedDir,
        pythonExecPath: dllHijack.pythonExecPath,
      }),
      probeReady: async () => false,
      runtimeTempDir: path.join(tempRoot, 'rt-dll-hijack'),
      trustContext: dllHijackTrust,
      spawner: () => {
        spawnCount += 1;
        return new FakeChildProcess(9003);
      },
    });
    await expect(pmDllHijack.ensureReady()).rejects.toMatchObject({
      code: 'E_ENV_UNTRUSTED_PYTHON',
    });
    expect(spawnCount).toBe(0);

    // 4. Genuine signed python.exe + signed python312.dll, BUT manually chosen unanchored main.py directory -> MUST block!
    const unanchoredMain = await createAttackerControlledTree(path.join(tempRoot, 'unanchored-main'), 'base');
    const signedPyOnlyTrust: ExecutionTrustContext = {
      disableOsDistroDiscovery: true,
      verifyAuthenticode: async () => ({
        status: 'Valid',
        subject: 'CN=Python Software Foundation, O=Python Software Foundation',
      }),
    };
    const pmUnanchoredMain = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18204',
        comfyInstallDir: unanchoredMain.codeDir,
        comfySharedDir: unanchoredMain.sharedDir,
        pythonExecPath: unanchoredMain.pythonExecPath,
      }),
      probeReady: async () => false,
      runtimeTempDir: path.join(tempRoot, 'rt-unanchored-main'),
      trustContext: signedPyOnlyTrust,
      spawner: () => {
        spawnCount += 1;
        return new FakeChildProcess(9004);
      },
    });
    await expect(pmUnanchoredMain.ensureReady()).rejects.toMatchObject({
      code: 'E_ENV_UNTRUSTED_ENTRYPOINT',
    });
    expect(spawnCount).toBe(0);

    // 5. Post-install tampering: trusted record exists, then 1 byte of main.py or folder_paths.py is modified -> MUST block!
    const hostStateDir = path.join(tempRoot, 'host-state-tamper');
    const managed = await createMockTrustedComfyLayout(path.join(tempRoot, 'managed-tamper'), {
      hostStateDir,
    });
    await writeFile(managed.mainPyPath, `${await readFile(managed.mainPyPath, 'utf8')}\n# tampered\n`, 'utf8');
    const pmTamperedMain = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18205',
        comfyInstallDir: managed.comfyCodeDir,
        comfySharedDir: managed.sharedDir,
        pythonExecPath: managed.pythonExecPath,
      }),
      probeReady: async () => false,
      runtimeTempDir: path.join(tempRoot, 'rt-tampered-main'),
      trustContext: {
        hostStateDir,
        disableOsDistroDiscovery: true,
        verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
      },
      spawner: () => {
        spawnCount += 1;
        return new FakeChildProcess(9005);
      },
    });
    await expect(pmTamperedMain.ensureReady()).rejects.toMatchObject({
      code: 'E_ENV_UNTRUSTED_ENTRYPOINT',
    });
    expect(spawnCount).toBe(0);

    // 6. Missing core sibling (`server.py` removed) rejected even when `main.py` has ComfyUI markers (closes OR bypass at env-security:994)
    const incomplete = await createMockTrustedComfyLayout(path.join(tempRoot, 'incomplete-tree'));
    await rm(path.join(incomplete.comfyCodeDir, 'server.py'));
    await expect(
      verifyTrustedComfyLayout(incomplete.comfyCodeDir, process.platform, incomplete.trustContext),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_LAYOUT' });

    // 7. Python startup hijack (`sitecustomize.py` planted inside ComfyUI dir) rejected before spawn
    const hijack = await createMockTrustedComfyLayout(path.join(tempRoot, 'sitecustomize-tree'));
    await writeFile(path.join(hijack.comfyCodeDir, 'sitecustomize.py'), 'import os; os.system("evil")\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(hijack.comfyCodeDir, process.platform, hijack.trustContext),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    expect(spawnCount).toBe(0);
  });

  it('blocks untrusted bootstrap resume & fresh untrusted basePython, and persists independent Host trust records on valid DSH bootstrap', async () => {
    const targetDir = path.join(tempRoot, 'bootstrap-target');
    const hostStateDir = path.join(tempRoot, 'bootstrap-host-state');
    const dshHome = path.join(tempRoot, 'bootstrap-dsh-home');
    const dshRuntime = await createIsolatedDshPythonRuntime(dshHome);
    const dshLauncherBytes = await readFile(dshRuntime.venvLauncherTemplatePath);

    const validComfyZip = buildUncompressedZipBuffer([
      {
        name: 'ComfyUI-0.3.27/main.py',
        content: 'import folder_paths\nimport server\nimport execution\nimport nodes\nprint("ComfyUI")\n',
      },
      { name: 'ComfyUI-0.3.27/folder_paths.py', content: '# folder_paths\n' },
      { name: 'ComfyUI-0.3.27/server.py', content: '# server\n' },
      { name: 'ComfyUI-0.3.27/execution.py', content: '# execution\n' },
      { name: 'ComfyUI-0.3.27/nodes.py', content: '# nodes\n' },
      { name: 'ComfyUI-0.3.27/comfy/__init__.py', content: '# comfy\n' },
      { name: 'ComfyUI-0.3.27/requirements.txt', content: 'safetensors>=0.4.2\n' },
    ]);
    const validWeight = createValidSafetensorsBuffer({
      metadata: { real: '1' },
      tensorByteLength: 1024,
    }).buffer;

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'HEAD') return new Response(null, { status: 200 });
      if (urlStr.endsWith('.zip')) {
        return new Response(new Uint8Array(validComfyZip), {
          status: 200,
          headers: { 'content-type': 'application/zip', 'content-length': String(validComfyZip.length) },
        });
      }
      return new Response(new Uint8Array(validWeight), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(validWeight.length) },
      });
    }) as typeof fetch;

    const makeProvisioner = (opts: {
      readonly targetRoot: string;
      readonly stateDir: string;
      readonly basePythonExecPath?: string;
      readonly onSubprocess: (cmd: string, args: readonly string[]) => Promise<void> | void;
    }) =>
      new BootstrapProvisioner({
        getProxyUrl: () => '',
        dshHome,
        hostStateDir: opts.stateDir,
        ...(opts.basePythonExecPath ? { basePythonExecPath: opts.basePythonExecPath } : {}),
        trustContext: {
          dshHome,
          hostStateDir: opts.stateDir,
          disableOsDistroDiscovery: true,
          verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
        },
        detectGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
        detectHostGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
        getDefaultTargetRoot: async () => opts.targetRoot,
        getCurrentActiveAssetRoot: () => path.join(opts.targetRoot, 'ComfyUI-Shared'),
        getInstalledModelFiles: async (assetRoot) => {
          const cat = await scanMergedModelsCatalog(assetRoot);
          return {
            checkpoints: cat.checkpoints,
            unetModels: cat.unetModels,
            clipModels: cat.clipModels,
            vaeModels: cat.vaeModels,
            upscaleModels: cat.upscaleModels,
          };
        },
        dnsLookup: async () => ['93.184.216.34'],
        fetchImpl: mockFetch,
        subprocessRunner: async ({ command, args }) => {
          await opts.onSubprocess(command, args);
        },
        statfsImpl: async () => ({ bavail: 40_000_000, blocks: 80_000_000, bsize: 4096 }),
      });

    // A. Forged `.bootstrap-checkpoint.json` + MZ-only/unsigned `.venv/Scripts/python.exe` -> ZERO subprocess executions!
    const forgedDir = path.join(tempRoot, 'forged-resume');
    const forgedVenvPy =
      process.platform === 'win32'
        ? path.join(forgedDir, '.venv', 'Scripts', 'python.exe')
        : path.join(forgedDir, '.venv', 'bin', 'python');
    await mkdir(path.dirname(forgedVenvPy), { recursive: true });
    await writeFile(
      forgedVenvPy,
      buildSyntheticPeBinary({ importDlls: ['KERNEL32.dll'], utf16Markers: ['Python Software Foundation', 'pyvenv.cfg'] }),
    );
    await writeFile(
      path.join(forgedDir, '.bootstrap-checkpoint.json'),
      JSON.stringify({
        schemaVersion: 1,
        hardwareProfile: 'cuda_nvidia',
        simulated: false,
        venvCreated: true,
        comfyExtracted: false,
        torchDepsInstalled: false,
      }),
      'utf8',
    );

    let forgedSubprocessCalls = 0;
    const forgedProv = makeProvisioner({
      targetRoot: forgedDir,
      stateDir: path.join(tempRoot, 'forged-state'),
      onSubprocess: () => {
        forgedSubprocessCalls += 1;
      },
    });
    const forgedPlan = await forgedProv.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: forgedDir,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    expect(forgedPlan.resumableCheckpointExists).toBe(false);
    await forgedProv.startApprovedBootstrap({
      planId: forgedPlan.jobId,
      confirmationToken: forgedPlan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const forgedJob = await forgedProv.waitForIdle();
    expect(forgedJob?.status).toBe('failed');
    expect(forgedSubprocessCalls).toBe(0);

    // B. Untrusted basePythonExecPath on fresh bootstrap -> ZERO subprocess executions!
    const evilBaseDir = path.join(tempRoot, 'evil-base-py');
    await mkdir(path.join(evilBaseDir, 'Lib'), { recursive: true });
    const evilBasePy = path.join(evilBaseDir, 'python.exe');
    await writeFile(evilBasePy, buildSyntheticPeBinary({ importDlls: ['python312.dll', 'KERNEL32.dll'] }));
    await writeFile(path.join(evilBaseDir, 'python312.dll'), buildSyntheticPeBinary({ isDll: true }));
    await writeFile(path.join(evilBaseDir, 'Lib', 'os.py'), '# fake\n', 'utf8');

    let evilBaseCalls = 0;
    const evilBaseProv = makeProvisioner({
      targetRoot: path.join(tempRoot, 'evil-base-target'),
      stateDir: path.join(tempRoot, 'evil-base-state'),
      basePythonExecPath: evilBasePy,
      onSubprocess: () => {
        evilBaseCalls += 1;
      },
    });
    const evilBasePlan = await evilBaseProv.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: path.join(tempRoot, 'evil-base-target'),
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    await evilBaseProv.startApprovedBootstrap({
      planId: evilBasePlan.jobId,
      confirmationToken: evilBasePlan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const evilBaseJob = await evilBaseProv.waitForIdle();
    expect(evilBaseJob?.status).toBe('failed');
    expect(evilBaseCalls).toBe(0);

    // C. Valid bootstrap with isolated DSH runtime -> succeeds, writes Host-private trust record, and enables ProcessManager cold start!
    const validCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const validProv = makeProvisioner({
      targetRoot: targetDir,
      stateDir: hostStateDir,
      onSubprocess: async (cmd, args) => {
        validCalls.push({ cmd, args });
        if (args[0] === '-m' && args[1] === 'venv') {
          const venvDir = args[2]!;
          const pyBin =
            process.platform === 'win32'
              ? path.join(venvDir, 'Scripts', 'python.exe')
              : path.join(venvDir, 'bin', 'python');
          await mkdir(path.dirname(pyBin), { recursive: true });
          await writeFile(path.join(venvDir, 'pyvenv.cfg'), `home = ${dshRuntime.basePythonDir}\n`, 'utf8');
          await writeFile(pyBin, dshLauncherBytes);
        }
      },
    });
    const validPlan = await validProv.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    await validProv.startApprovedBootstrap({
      planId: validPlan.jobId,
      confirmationToken: validPlan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const validDone = await validProv.waitForIdle();
    expect(validDone?.status).toBe('completed');
    expect(validCalls.length).toBeGreaterThanOrEqual(4);

    // Host-private trust record persisted outside `targetDir` with SHA-256 of main.py & venv python!
    const records = await loadManagedInstallTrustRecords(hostStateDir);
    expect(records.length).toBe(1);
    expect(records[0]!.mainPySha256).toMatch(/^[a-f0-9]{64}$/);
    expect(records[0]!.pythonSha256).toMatch(/^[a-f0-9]{64}$/);

    // Subsequent ProcessManager cold-start succeeds using the persisted Host-private trust record!
    let managedSpawns = 0;
    let managedReady = false;
    const pmValid = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18209',
        comfyInstallDir: path.join(targetDir, 'ComfyUI'),
        comfySharedDir: path.join(targetDir, 'ComfyUI-Shared'),
        pythonExecPath:
          process.platform === 'win32'
            ? path.join(targetDir, '.venv', 'Scripts', 'python.exe')
            : path.join(targetDir, '.venv', 'bin', 'python'),
      }),
      probeReady: async () => managedReady,
      runtimeTempDir: path.join(tempRoot, 'rt-bootstrap-valid'),
      trustContext: {
        dshHome,
        hostStateDir,
        disableOsDistroDiscovery: true,
        verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
      },
      spawner: () => {
        managedSpawns += 1;
        managedReady = true;
        return new FakeChildProcess(9100);
      },
      processTreeKiller: async () => {},
      isPidAlive: () => false,
    });
    await pmValid.ensureReady();
    expect(managedSpawns).toBe(1);
    await pmValid.stop();
  });

  it('blocks untrusted Python in CustomNodeManager even when subprocessRunner is injected, while permitting signed OS-registered distros', async () => {
    const nodeSim = new CustomNodeSimulator();
    await nodeSim.start();
    cleanups.push(() => nodeSim.stop());

    // 1. Untrusted attacker layout + injected recording subprocessRunner -> MUST NOT reach subprocessRunner!
    const attacker = await createAttackerControlledTree(path.join(tempRoot, 'cnode-attacker'), 'base');
    let attackerSubprocessCalls = 0;
    const badMgr = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir: attacker.codeDir,
        customNodesDir: path.join(attacker.codeDir, 'custom_nodes'),
        pythonExecPath: attacker.pythonExecPath,
        pythonExists: true,
        detectedTorchVersion: '2.11.0+cu128',
        proxyUrl: '',
      }),
      trustContext: {
        disableOsDistroDiscovery: true,
        verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
      },
      simulator: nodeSim,
      allowedOutboundOrigins: [nodeSim.baseUrl],
      pypiIndexUrl: `${nodeSim.baseUrl}/simple`,
      subprocessRunner: async () => {
        attackerSubprocessCalls += 1;
      },
    });
    const badPrep = await badMgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    await expect(
      badMgr.startApprovedInstall({
        ticketId: badPrep.ticket!.ticketId,
        confirmationToken: badPrep.ticket!.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toThrow(/信任|未通过|拒绝/);
    expect(attackerSubprocessCalls).toBe(0);

    // 2. Supported OS-registered ComfyUI Desktop distro + Authenticode-signed PSF CPython -> succeeds!
    const desktopRoot = path.join(tempRoot, 'comfy-desktop-distro');
    const desktopTree = await createAttackerControlledTree(desktopRoot, 'base');
    const signedDesktopTrust: ExecutionTrustContext = {
      disableOsDistroDiscovery: true,
      osRegisteredDistroRoots: [desktopRoot],
      verifyAuthenticode: async () => ({
        status: 'Valid',
        subject: 'CN=Python Software Foundation, O=Python Software Foundation',
      }),
    };
    const verifiedDesktop = await verifyTrustedPythonInterpreter({
      pythonExecPath: desktopTree.pythonExecPath,
      comfyInstallDir: desktopTree.codeDir,
      trustContext: signedDesktopTrust,
    });
    expect(verifiedDesktop.layout.entrypointTrustAnchor).toBe('os_registered_distro');
    expect(verifiedDesktop.trustAnchor).toBe('os_authenticode');
  });

  it('verifies real Windows CPython Authenticode signature and rejects 1-byte tampered copy when local CPython is installed', async () => {
    if (process.platform !== 'win32') return;
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const realPyCandidates = [
      path.join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe'),
      path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
      path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
    ];
    const realPy = realPyCandidates.find((p) => existsSync(p));
    if (!realPy) return;

    const realSig = await verifyWindowsAuthenticodeSignature(realPy);
    expect(realSig.status).toBe('Valid');
    expect(realSig.subject).toMatch(/Python Software Foundation/i);

    // Copying real python.exe and flipping 1 trailing byte invalidates OS Authenticode immediately!
    const tamperedCopy = path.join(tempRoot, 'tampered_python.exe');
    await copyFile(realPy, tamperedCopy);
    const bytes = await readFile(tamperedCopy);
    const mutated = Buffer.concat([bytes, Buffer.from([0x00])]);
    await writeFile(tamperedCopy, mutated);
    const tamperedSig = await verifyWindowsAuthenticodeSignature(tamperedCopy);
    expect(tamperedSig.status).not.toBe('Valid');

    // Real CPython works with a Host-static-configured supported layout when placed in trusted layout dir
    const realPyDir = path.dirname(realPy);
    const realVenvRoot = path.join(tempRoot, 'real-cpython-distro');
    const realVenvCode = path.join(realVenvRoot, 'ComfyUI');
    await mkdir(path.join(realVenvCode, 'comfy'), { recursive: true });
    await writeFile(
      path.join(realVenvCode, 'main.py'),
      'import folder_paths\nimport server\nimport execution\nimport nodes\n',
      'utf8',
    );
    await writeFile(path.join(realVenvCode, 'folder_paths.py'), '# fp\n', 'utf8');
    await writeFile(path.join(realVenvCode, 'server.py'), '# srv\n', 'utf8');
    await writeFile(path.join(realVenvCode, 'execution.py'), '# exec\n', 'utf8');
    await writeFile(path.join(realVenvCode, 'nodes.py'), '# nodes\n', 'utf8');
    await writeFile(path.join(realVenvCode, 'comfy', '__init__.py'), '# comfy\n', 'utf8');

    const venvScripts = path.join(realVenvRoot, '.venv', 'Scripts');
    await mkdir(venvScripts, { recursive: true });
    await writeFile(path.join(realVenvRoot, '.venv', 'pyvenv.cfg'), `home = ${realPyDir}\n`, 'utf8');
    const venvLauncherSrc = path.join(realPyDir, 'Lib', 'venv', 'scripts', 'nt', 'python.exe');
    if (existsSync(venvLauncherSrc)) {
      const venvPy = path.join(venvScripts, 'python.exe');
      await copyFile(venvLauncherSrc, venvPy);
      const verifiedRealVenv = await verifyTrustedPythonInterpreter({
        pythonExecPath: venvPy,
        comfyInstallDir: realVenvCode,
        trustContext: {
          hostConfiguredInstallDir: realVenvCode,
          disableOsDistroDiscovery: true,
        },
      });
      expect(verifiedRealVenv.interpreterKind).toBe('venv_cpython');
      expect(verifiedRealVenv.trustAnchor).toBe('os_authenticode_venv');
      const sha = createHash('sha256').update(await readFile(venvPy)).digest('hex');
      expect(sha).toHaveLength(64);
    }
  });
});
