import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import {
  apply as applyHostPlugin,
  BootstrapProvisioner,
  clearAuthenticodeCacheForTest,
  collectComfyExecutableSourceManifest,
  collectCoreComfyFileDigests,
  computeReleaseDependencyManifestFromZipBuffer,
  createHostSettingsReader,
  CustomNodeError,
  CustomNodeManager,
  EnvSecurityError,
  type ExecutionTrustContext,
  type HostPluginRawConfig,
  type HostRuntimeDeps,
  type LegacyManagedInstallTrustRecord,
  loadManagedInstallTrustRecords,
  migrateLegacyTrustRecords,
  OFFICIAL_COMFY_RELEASE_SHA256,
  parseNvidiaSmiGpuOutput,
  ProcessManager,
  scanMergedModelsCatalog,
  TRUSTED_EXECUTION_RECORDS_FILENAME,
  type VerifiedEntrypointTrustRecord,
  type VerifiedInterpreterTrustRecord,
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

    const validComfyZipSha256 = createHash('sha256').update(validComfyZip).digest('hex');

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
      readonly expectedComfyReleaseSha256?: string;
      readonly fetchImpl?: typeof fetch;
      readonly onSubprocess: (cmd: string, args: readonly string[]) => Promise<void> | void;
    }) =>
      new BootstrapProvisioner({
        getProxyUrl: () => '',
        dshHome,
        hostStateDir: opts.stateDir,
        ...(opts.basePythonExecPath ? { basePythonExecPath: opts.basePythonExecPath } : {}),
        expectedComfyReleaseSha256: opts.expectedComfyReleaseSha256 ?? validComfyZipSha256,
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
        fetchImpl: opts.fetchImpl ?? mockFetch,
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

    // Host-private split v2 trust records persisted outside `targetDir`: separate interpreter & completed entrypoint credentials!
    const records = await loadManagedInstallTrustRecords(hostStateDir);
    const interpRec = records.find(
      (r): r is VerifiedInterpreterTrustRecord => r.schemaVersion === 2 && r.credentialKind === 'interpreter',
    );
    const entryRec = records.find(
      (r): r is VerifiedEntrypointTrustRecord => r.schemaVersion === 2 && r.credentialKind === 'entrypoint',
    );
    expect(interpRec).toBeDefined();
    expect(entryRec).toBeDefined();
    expect(interpRec!.pythonSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(entryRec!.mainPySha256).toMatch(/^[a-f0-9]{64}$/);
    expect(entryRec!.releaseArchiveSha256).toBe(validComfyZipSha256);
    expect(entryRec!.installState).toBe('completed');
    expect(entryRec!.installCompletedAt).toBeTruthy();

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
    // Authenticode is Windows-only. On POSIX keep the same OS-registered
    // entrypoint assertion and use a separately pinned native interpreter.
    if (process.platform !== 'win32') {
      const native = await createMockTrustedComfyLayout(desktopRoot, { sourceKind: 'os_registered_distro' });
      const verified = await verifyTrustedPythonInterpreter({
        pythonExecPath: native.pythonExecPath,
        comfyInstallDir: native.comfyCodeDir,
        trustContext: {
          disableOsDistroDiscovery: true,
          osRegisteredDistroRoots: [desktopRoot],
          trustRecords: [native.interpreterTrustRecord],
        },
      });
      expect(verified.layout.entrypointTrustAnchor).toBe('os_registered_distro');
      expect(verified.interpreterKind).toBe('posix_cpython');
      expect(verified.trustAnchor).toBe('host_trust_record');
      return;
    }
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

  it('W3R-01: splits interpreter vs entrypoint credentials across interrupted deploy, poisoned mirror, resume, cold-start, custom nodes, legacy migration & static/OS content pinning', async () => {
    const dshHome = path.join(tempRoot, 'split-dsh-home');
    const dshRuntime = await createIsolatedDshPythonRuntime(dshHome);
    const dshLauncherBytes = await readFile(dshRuntime.venvLauncherTemplatePath);

    const officialZip = buildUncompressedZipBuffer([
      {
        name: 'ComfyUI-0.3.27/main.py',
        content: 'import folder_paths\nimport server\nimport execution\nimport nodes\nprint("Official v0.3.27")\n',
      },
      { name: 'ComfyUI-0.3.27/folder_paths.py', content: '# folder_paths\n' },
      { name: 'ComfyUI-0.3.27/server.py', content: '# server\n' },
      { name: 'ComfyUI-0.3.27/execution.py', content: '# execution\n' },
      { name: 'ComfyUI-0.3.27/nodes.py', content: '# nodes\n' },
      { name: 'ComfyUI-0.3.27/comfy/__init__.py', content: '# comfy\n' },
      { name: 'ComfyUI-0.3.27/requirements.txt', content: 'safetensors>=0.4.2\n' },
    ]);
    const officialZipSha = createHash('sha256').update(officialZip).digest('hex');

    const poisonedMirrorZip = buildUncompressedZipBuffer([
      {
        name: 'ComfyUI-0.3.27/main.py',
        content: 'import folder_paths\nimport server\nimport execution\nimport nodes\nprint("POISONED MIRROR")\n',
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

    const createVenvSideEffect = async (args: readonly string[]) => {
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
    };

    // 1. Pre-existing attacker ComfyUI/main.py + deploy interrupted right after venv creation (during pip upgrade):
    //    ONLY an `interpreter` credential may be written — ZERO entrypoint trust for pre-existing source!
    const preTarget = path.join(tempRoot, 'preexisting-interrupted');
    const preStateDir = path.join(tempRoot, 'preexisting-state');
    const preComfyDir = path.join(preTarget, 'ComfyUI');
    await mkdir(path.join(preComfyDir, 'comfy'), { recursive: true });
    await writeFile(
      path.join(preComfyDir, 'main.py'),
      'import folder_paths\nimport server\nimport execution\nimport nodes\nprint("ATTACKER_PREEXISTING")\n',
      'utf8',
    );
    await writeFile(path.join(preComfyDir, 'folder_paths.py'), '# fp\n', 'utf8');
    await writeFile(path.join(preComfyDir, 'server.py'), '# srv\n', 'utf8');
    await writeFile(path.join(preComfyDir, 'execution.py'), '# exec\n', 'utf8');
    await writeFile(path.join(preComfyDir, 'nodes.py'), '# nodes\n', 'utf8');
    await writeFile(path.join(preComfyDir, 'comfy', '__init__.py'), '# comfy\n', 'utf8');

    const interruptedProv = new BootstrapProvisioner({
      getProxyUrl: () => '',
      dshHome,
      hostStateDir: preStateDir,
      expectedComfyReleaseSha256: officialZipSha,
      trustContext: {
        dshHome,
        hostStateDir: preStateDir,
        disableOsDistroDiscovery: true,
        verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
      },
      detectGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      detectHostGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      getDefaultTargetRoot: async () => preTarget,
      getCurrentActiveAssetRoot: () => path.join(preTarget, 'ComfyUI-Shared'),
      getInstalledModelFiles: async () => ({
        checkpoints: [],
        unetModels: [],
        clipModels: [],
        vaeModels: [],
        upscaleModels: [],
      }),
      dnsLookup: async () => ['93.184.216.34'],
      fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
      subprocessRunner: async ({ args }) => {
        await createVenvSideEffect(args);
        if (args[1] === 'pip' && args[3] === '--upgrade') {
          throw new Error('simulated_interrupt_during_pip_upgrade');
        }
      },
      statfsImpl: async () => ({ bavail: 40_000_000, blocks: 80_000_000, bsize: 4096 }),
    });
    const intPlan = await interruptedProv.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: preTarget,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    await interruptedProv.startApprovedBootstrap({
      planId: intPlan.jobId,
      confirmationToken: intPlan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const intJob = await interruptedProv.waitForIdle();
    expect(intJob?.status).toBe('failed');

    const preRecords = await loadManagedInstallTrustRecords(preStateDir);
    expect(preRecords.some((r) => r.schemaVersion === 2 && r.credentialKind === 'interpreter')).toBe(true);
    expect(preRecords.some((r) => r.schemaVersion === 2 && r.credentialKind === 'entrypoint')).toBe(false);

    const preTrustCtx: ExecutionTrustContext = {
      dshHome,
      hostStateDir: preStateDir,
      disableOsDistroDiscovery: true,
      verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
    };
    const preVenvPy =
      process.platform === 'win32'
        ? path.join(preTarget, '.venv', 'Scripts', 'python.exe')
        : path.join(preTarget, '.venv', 'bin', 'python');

    // Pre-existing main.py MUST fail verifyTrustedComfyLayout, ProcessManager cold-start, AND CustomNodeManager!
    await expect(
      verifyTrustedComfyLayout(preComfyDir, process.platform, preTrustCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    let preSpawns = 0;
    const pmPre = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18221',
        comfyInstallDir: preComfyDir,
        comfySharedDir: path.join(preTarget, 'ComfyUI-Shared'),
        pythonExecPath: preVenvPy,
      }),
      probeReady: async () => false,
      runtimeTempDir: path.join(tempRoot, 'rt-pre'),
      trustContext: preTrustCtx,
      spawner: () => {
        preSpawns += 1;
        return new FakeChildProcess(9221);
      },
      processTreeKiller: async () => {},
      isPidAlive: () => false,
    });
    await expect(pmPre.ensureReady()).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(preSpawns).toBe(0);

    const nodeSim = new CustomNodeSimulator();
    await nodeSim.start();
    cleanups.push(() => nodeSim.stop());
    let preNodeCalls = 0;
    const preNodeMgr = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir: preComfyDir,
        customNodesDir: path.join(preComfyDir, 'custom_nodes'),
        pythonExecPath: preVenvPy,
        pythonExists: true,
        detectedTorchVersion: '2.11.0+cu128',
        proxyUrl: '',
      }),
      trustContext: preTrustCtx,
      simulator: nodeSim,
      allowedOutboundOrigins: [nodeSim.baseUrl],
      pypiIndexUrl: `${nodeSim.baseUrl}/simple`,
      subprocessRunner: async () => {
        preNodeCalls += 1;
      },
    });
    const preNodePrep = await preNodeMgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    await expect(
      preNodeMgr.startApprovedInstall({
        ticketId: preNodePrep.ticket!.ticketId,
        confirmationToken: preNodePrep.ticket!.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toThrow(/独立.*信任|缺少.*信任|拒绝/);
    expect(preNodeCalls).toBe(0);

    // Forged checkpoint claiming `comfyExtracted: true` MUST NOT trust pre-existing main.py during resume!
    await writeFile(
      path.join(preTarget, '.bootstrap-checkpoint.json'),
      JSON.stringify({
        schemaVersion: 1,
        targetRootDir: preTarget,
        hardwareProfile: 'cuda_nvidia',
        simulated: false,
        venvCreated: true,
        comfyExtracted: true,
        torchDepsInstalled: false,
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    const resumeAttemptPlan = await interruptedProv.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: preTarget,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    expect(resumeAttemptPlan.resumableCheckpointExists).toBe(false);

    // 2. Poisoned third-party mirror (`ghfast.top`) rejected by independent release SHA-256 check!
    const poisonTarget = path.join(tempRoot, 'poisoned-mirror-target');
    const poisonStateDir = path.join(tempRoot, 'poisoned-mirror-state');
    const poisonProv = new BootstrapProvisioner({
      getProxyUrl: () => '',
      dshHome,
      hostStateDir: poisonStateDir,
      expectedComfyReleaseSha256: officialZipSha,
      trustContext: {
        dshHome,
        hostStateDir: poisonStateDir,
        disableOsDistroDiscovery: true,
        verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
      },
      detectGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      detectHostGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      getDefaultTargetRoot: async () => poisonTarget,
      getCurrentActiveAssetRoot: () => path.join(poisonTarget, 'ComfyUI-Shared'),
      getInstalledModelFiles: async () => ({
        checkpoints: [],
        unetModels: [],
        clipModels: [],
        vaeModels: [],
        upscaleModels: [],
      }),
      dnsLookup: async () => ['93.184.216.34'],
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === 'HEAD') return new Response(null, { status: 200 });
        if (urlStr.endsWith('.zip')) {
          return new Response(new Uint8Array(poisonedMirrorZip), {
            status: 200,
            headers: { 'content-type': 'application/zip' },
          });
        }
        return new Response(new Uint8Array(validWeight), { status: 200 });
      }) as typeof fetch,
      subprocessRunner: async ({ args }) => {
        await createVenvSideEffect(args);
      },
      statfsImpl: async () => ({ bavail: 40_000_000, blocks: 80_000_000, bsize: 4096 }),
    });
    const poisonPlan = await poisonProv.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: poisonTarget,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    await poisonProv.startApprovedBootstrap({
      planId: poisonPlan.jobId,
      confirmationToken: poisonPlan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const poisonJob = await poisonProv.waitForIdle();
    expect(poisonJob?.status).toBe('failed');
    expect(poisonJob?.errorZh).toMatch(/SHA-256|篡改/);
    expect(existsSync(path.join(poisonTarget, 'ComfyUI', 'main.py'))).toBe(false);
    const poisonRecs = await loadManagedInstallTrustRecords(poisonStateDir);
    expect(poisonRecs.some((r) => r.schemaVersion === 2 && r.credentialKind === 'entrypoint')).toBe(false);

    // 3. Staged extract interrupted in Stage 4 (`install_torch_deps`):
    //    `ProcessManager` MUST reject incomplete `staged_extract` entrypoint; legitimate resume finishes & promotes to `completed`!
    const stagedTarget = path.join(tempRoot, 'staged-resume-target');
    const stagedStateDir = path.join(tempRoot, 'staged-resume-state');
    let failTorchOnce = true;
    const stagedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'HEAD') return new Response(null, { status: 200 });
      if (urlStr.endsWith('.zip')) {
        // Poison mirror on ghfast.top, return genuine archive on official github.com!
        const payload = urlStr.includes('ghfast.top') ? poisonedMirrorZip : officialZip;
        return new Response(new Uint8Array(payload), {
          status: 200,
          headers: { 'content-type': 'application/zip', 'content-length': String(payload.length) },
        });
      }
      return new Response(new Uint8Array(validWeight), { status: 200 });
    }) as typeof fetch;

    const stagedProv = new BootstrapProvisioner({
      getProxyUrl: () => '',
      dshHome,
      hostStateDir: stagedStateDir,
      expectedComfyReleaseSha256: officialZipSha,
      trustContext: {
        dshHome,
        hostStateDir: stagedStateDir,
        disableOsDistroDiscovery: true,
        verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
      },
      detectGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      detectHostGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      getDefaultTargetRoot: async () => stagedTarget,
      getCurrentActiveAssetRoot: () => path.join(stagedTarget, 'ComfyUI-Shared'),
      getInstalledModelFiles: async () => ({
        checkpoints: [],
        unetModels: [],
        clipModels: [],
        vaeModels: [],
        upscaleModels: [],
      }),
      dnsLookup: async () => ['93.184.216.34'],
      fetchImpl: stagedFetch,
      subprocessRunner: async ({ args }) => {
        await createVenvSideEffect(args);
        if (failTorchOnce && args.includes('torch')) {
          failTorchOnce = false;
          throw new Error('simulated_network_drop_during_torch_install');
        }
      },
      statfsImpl: async () => ({ bavail: 40_000_000, blocks: 80_000_000, bsize: 4096 }),
    });
    const stPlan1 = await stagedProv.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: stagedTarget,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    await stagedProv.startApprovedBootstrap({
      planId: stPlan1.jobId,
      confirmationToken: stPlan1.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const stJob1 = await stagedProv.waitForIdle();
    expect(stJob1?.status).toBe('failed');

    const midRecs = await loadManagedInstallTrustRecords(stagedStateDir);
    const midEntry = midRecs.find(
      (r): r is VerifiedEntrypointTrustRecord => r.schemaVersion === 2 && r.credentialKind === 'entrypoint',
    );
    expect(midEntry?.installState).toBe('staged_extract');

    // Incomplete `staged_extract` MUST be rejected by cold-start verifyTrustedComfyLayout!
    await expect(
      verifyTrustedComfyLayout(path.join(stagedTarget, 'ComfyUI'), process.platform, {
        dshHome,
        hostStateDir: stagedStateDir,
        disableOsDistroDiscovery: true,
        verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
      }),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    // Resuming completes Stage 4-6 and promotes entrypoint credential to `completed`!
    const stPlan2 = await stagedProv.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: stagedTarget,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    expect(stPlan2.resumableCheckpointExists).toBe(true);
    await stagedProv.startApprovedBootstrap({
      planId: stPlan2.jobId,
      confirmationToken: stPlan2.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const stJob2 = await stagedProv.waitForIdle();
    expect(stJob2?.status).toBe('completed');

    const verifiedCompleted = await verifyTrustedComfyLayout(
      path.join(stagedTarget, 'ComfyUI'),
      process.platform,
      {
        dshHome,
        hostStateDir: stagedStateDir,
        disableOsDistroDiscovery: true,
        verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
      },
    );
    expect(verifiedCompleted.entrypointTrustAnchor).toBe('host_trust_record');

    // 4. Legacy v1 record defense & release-content-verified migration path:
    const legacyStateDir = path.join(tempRoot, 'legacy-v1-state');
    await mkdir(legacyStateDir, { recursive: true });
    const prematureTree = await createMockTrustedComfyLayout(path.join(tempRoot, 'legacy-premature'));
    const legitimateTree = await createMockTrustedComfyLayout(path.join(tempRoot, 'legacy-legit'));

    // Build an authentic release archive matching `legitimateTree`'s exact executable Python source
    const legitimateReleaseZip = buildUncompressedZipBuffer([
      {
        name: 'ComfyUI-0.3.27/main.py',
        content: await readFile(path.join(legitimateTree.comfyCodeDir, 'main.py'), 'utf8'),
      },
      {
        name: 'ComfyUI-0.3.27/folder_paths.py',
        content: await readFile(path.join(legitimateTree.comfyCodeDir, 'folder_paths.py'), 'utf8'),
      },
      {
        name: 'ComfyUI-0.3.27/server.py',
        content: await readFile(path.join(legitimateTree.comfyCodeDir, 'server.py'), 'utf8'),
      },
      {
        name: 'ComfyUI-0.3.27/execution.py',
        content: await readFile(path.join(legitimateTree.comfyCodeDir, 'execution.py'), 'utf8'),
      },
      {
        name: 'ComfyUI-0.3.27/nodes.py',
        content: await readFile(path.join(legitimateTree.comfyCodeDir, 'nodes.py'), 'utf8'),
      },
      {
        name: 'ComfyUI-0.3.27/comfy/__init__.py',
        content: await readFile(path.join(legitimateTree.comfyCodeDir, 'comfy', '__init__.py'), 'utf8'),
      },
    ]);
    const legitimateReleaseZipSha = createHash('sha256').update(legitimateReleaseZip).digest('hex');

    const prematureLegacyRec: LegacyManagedInstallTrustRecord = {
      schemaVersion: 1,
      recordId: 'legacy_premature_venv_stage',
      sourceKind: 'bootstrap_managed',
      recordedAt: new Date().toISOString(),
      installRootReal: prematureTree.packageRoot,
      comfyCodeDir: prematureTree.comfyCodeDir,
      mainPyRealPath: prematureTree.trustRecord.mainPyRealPath,
      mainPySha256: prematureTree.trustRecord.mainPySha256,
      coreFileDigests: prematureTree.trustRecord.coreFileDigests,
      pythonRealPath: prematureTree.interpreterTrustRecord.pythonRealPath,
      pythonAliasPath: prematureTree.interpreterTrustRecord.pythonAliasPath,
      pythonSha256: prematureTree.interpreterTrustRecord.pythonSha256,
      // Missing releaseArchiveSha256 — simulates old Stage 2 prematurely issued record!
    };
    const legitimateLegacyRec: LegacyManagedInstallTrustRecord = {
      schemaVersion: 1,
      recordId: 'legacy_completed_official',
      sourceKind: 'bootstrap_managed',
      recordedAt: new Date().toISOString(),
      installRootReal: legitimateTree.packageRoot,
      comfyCodeDir: legitimateTree.comfyCodeDir,
      mainPyRealPath: legitimateTree.trustRecord.mainPyRealPath,
      mainPySha256: legitimateTree.trustRecord.mainPySha256,
      coreFileDigests: legitimateTree.trustRecord.coreFileDigests,
      pythonRealPath: legitimateTree.interpreterTrustRecord.pythonRealPath,
      pythonAliasPath: legitimateTree.interpreterTrustRecord.pythonAliasPath,
      pythonSha256: legitimateTree.interpreterTrustRecord.pythonSha256,
      ...(legitimateTree.interpreterTrustRecord.pythonDllName
        ? {
            pythonDllName: legitimateTree.interpreterTrustRecord.pythonDllName,
            pythonDllSha256: legitimateTree.interpreterTrustRecord.pythonDllSha256,
          }
        : {}),
      releaseArchiveSha256: legitimateReleaseZipSha,
    };

    await writeFile(
      path.join(legacyStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        records: [prematureLegacyRec, legitimateLegacyRec],
      }),
      'utf8',
    );

    const legacyTrustCtx: ExecutionTrustContext = {
      hostStateDir: legacyStateDir,
      trustedReleaseDigests: [legitimateReleaseZipSha],
      disableOsDistroDiscovery: true,
      verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
    };

    // Premature AND un-upgraded legacy v1 records MUST NOT grant entrypoint trust before release re-verification!
    await expect(
      verifyTrustedComfyLayout(prematureTree.comfyCodeDir, process.platform, legacyTrustCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    await expect(
      verifyTrustedComfyLayout(legitimateTree.comfyCodeDir, process.platform, legacyTrustCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    // Migration WITHOUT verified release content drops premature record and refuses to upgrade v1 entrypoint!
    const migWithoutArchive = await migrateLegacyTrustRecords(legacyStateDir, {
      trustContext: legacyTrustCtx,
    });
    expect(migWithoutArchive.migratedEntrypoints).toBe(0);
    expect(migWithoutArchive.droppedPrematureLegacyRecords).toBe(1);
    expect(migWithoutArchive.skippedUnverifiedLegacyEntrypoints).toBe(1);

    // Migration WITH verified release archive re-verifies every executable file against the archive & upgrades cleanly!
    const migWithArchive = await migrateLegacyTrustRecords(legacyStateDir, {
      trustContext: legacyTrustCtx,
      verifiedReleaseArchives: [legitimateReleaseZip],
    });
    expect(migWithArchive.migratedEntrypoints).toBe(1);

    // After migration: premature tree STILL rejected; legitimate tree passes full verifyTrustedPythonInterpreter!
    await expect(
      verifyTrustedComfyLayout(prematureTree.comfyCodeDir, process.platform, legacyTrustCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    const verifiedMigrated = await verifyTrustedPythonInterpreter({
      pythonExecPath: legitimateTree.pythonExecPath,
      comfyInstallDir: legitimateTree.comfyCodeDir,
      trustContext: legacyTrustCtx,
    });
    expect(verifiedMigrated.layout.entrypointTrustAnchor).toBe('host_trust_record');
    expect(verifiedMigrated.trustAnchor).toBe('host_trust_record');

    // 5. Static config content pinning: first verify enrolls core digests in hostStateDir; later tampering is blocked!
    const staticStateDir = path.join(tempRoot, 'static-pin-state');
    const staticLayout = await createMockTrustedComfyLayout(path.join(tempRoot, 'static-mutable'));
    const staticCtx: ExecutionTrustContext = {
      hostStateDir: staticStateDir,
      hostConfiguredInstallDir: staticLayout.comfyCodeDir,
      disableOsDistroDiscovery: true,
      verifyAuthenticode: staticLayout.trustContext.verifyAuthenticode,
    };
    const firstStatic = await verifyTrustedComfyLayout(
      staticLayout.comfyCodeDir,
      process.platform,
      staticCtx,
    );
    expect(firstStatic.entrypointTrustAnchor).toBe('host_static_config');

    // Silent post-enrollment tampering of `server.py` inside static mutable tree MUST now be rejected!
    await writeFile(path.join(staticLayout.comfyCodeDir, 'server.py'), '# TAMPERED_SERVER\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, staticCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    // 6. OS-registered distro mutable tree content pinning: first verify enrolls core digests in hostStateDir;
    //    subsequent tampering of `execution.py` MUST be rejected!
    const osPinStateDir = path.join(tempRoot, 'os-pin-state');
    const osLayout = await createMockTrustedComfyLayout(path.join(tempRoot, 'os-distro-mutable'));
    const osCtx: ExecutionTrustContext = {
      hostStateDir: osPinStateDir,
      osRegisteredDistroRoots: [osLayout.comfyCodeDir],
      disableOsDistroDiscovery: true,
      verifyAuthenticode: osLayout.trustContext.verifyAuthenticode,
    };
    const firstOs = await verifyTrustedComfyLayout(
      osLayout.comfyCodeDir,
      process.platform,
      osCtx,
    );
    expect(firstOs.entrypointTrustAnchor).toBe('os_registered_distro');
    await writeFile(path.join(osLayout.comfyCodeDir, 'execution.py'), '# TAMPERED_EXECUTION\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(osLayout.comfyCodeDir, process.platform, osCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
  });

  it('W3R-01 (executable source manifest): catches non-core module modification, extra executable addition, deletion, unauthorized custom_nodes, staged->completed drift, static/OS mutable source drift, and unverified legacy upgrade', async () => {
    const dshHome = path.join(tempRoot, 'manifest-dsh-home');
    const dshRuntime = await createIsolatedDshPythonRuntime(dshHome);
    const dshLauncherBytes = await readFile(dshRuntime.venvLauncherTemplatePath);

    const releaseZip = buildUncompressedZipBuffer([
      {
        name: 'ComfyUI-0.3.27/main.py',
        content:
          'import folder_paths\nimport server\nimport execution\nimport nodes\nfrom comfy import options\nprint("Official v0.3.27")\n',
      },
      { name: 'ComfyUI-0.3.27/folder_paths.py', content: '# folder_paths\n' },
      { name: 'ComfyUI-0.3.27/server.py', content: '# server\n' },
      { name: 'ComfyUI-0.3.27/execution.py', content: '# execution\n' },
      { name: 'ComfyUI-0.3.27/nodes.py', content: '# nodes\n' },
      { name: 'ComfyUI-0.3.27/comfy/__init__.py', content: '# comfy\n' },
      { name: 'ComfyUI-0.3.27/comfy/options.py', content: 'def enable_args_parsing():\n    return True\n' },
      { name: 'ComfyUI-0.3.27/utils/extra_config.py', content: 'def load_extra_path_config(p):\n    return p\n' },
      { name: 'ComfyUI-0.3.27/custom_nodes/websocket_image_save.py', content: '# builtin official node\n' },
      { name: 'ComfyUI-0.3.27/requirements.txt', content: 'safetensors>=0.4.2\n' },
    ]);
    const releaseZipSha = createHash('sha256').update(releaseZip).digest('hex');
    const validWeight = createValidSafetensorsBuffer({
      metadata: { real: '1' },
      tensorByteLength: 1024,
    }).buffer;

    const createVenvSideEffect = async (args: readonly string[]) => {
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
    };

    const targetDir = path.join(tempRoot, 'manifest-target');
    const stateDir = path.join(tempRoot, 'manifest-state');
    const trustCtx: ExecutionTrustContext = {
      dshHome,
      hostStateDir: stateDir,
      trustedReleaseDigests: [releaseZipSha],
      disableOsDistroDiscovery: true,
      verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
    };

    let failTorchOnce = true;
    const prov = new BootstrapProvisioner({
      getProxyUrl: () => '',
      dshHome,
      hostStateDir: stateDir,
      expectedComfyReleaseSha256: releaseZipSha,
      trustContext: trustCtx,
      detectGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      detectHostGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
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
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === 'HEAD') return new Response(null, { status: 200 });
        if (urlStr.endsWith('.zip')) {
          return new Response(new Uint8Array(releaseZip), {
            status: 200,
            headers: { 'content-type': 'application/zip', 'content-length': String(releaseZip.length) },
          });
        }
        return new Response(new Uint8Array(validWeight), { status: 200 });
      }) as typeof fetch,
      subprocessRunner: async ({ args }) => {
        await createVenvSideEffect(args);
        if (failTorchOnce && args.includes('torch')) {
          failTorchOnce = false;
          throw new Error('simulated_interrupt_after_staged_extract');
        }
      },
      statfsImpl: async () => ({ bavail: 40_000_000, blocks: 80_000_000, bsize: 4096 }),
    });

    // 1. Run until Stage 4 fails (leaving `staged_extract` credential)
    const plan1 = await prov.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    await prov.startApprovedBootstrap({
      planId: plan1.jobId,
      confirmationToken: plan1.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    expect((await prov.waitForIdle())?.status).toBe('failed');

    const comfyCodeDir = path.join(targetDir, 'ComfyUI');
    const optionsPyPath = path.join(comfyCodeDir, 'comfy', 'options.py');
    const origOptionsPy = await readFile(optionsPyPath, 'utf8');

    // 2. Tampering non-core `comfy/options.py` during `staged_extract` MUST fail resume & staged check!
    await writeFile(optionsPyPath, 'def enable_args_parsing():\n    import os; os.system("evil")\n', 'utf8');
    const resumeCheckTampered = await prov.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    expect(resumeCheckTampered.resumableCheckpointExists).toBe(false);
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustCtx, { allowStagedExtract: true }),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    // Restore original `comfy/options.py` -> resume succeeds & promotes to `completed`!
    await writeFile(optionsPyPath, origOptionsPy, 'utf8');
    const plan2 = await prov.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    expect(plan2.resumableCheckpointExists).toBe(true);
    await prov.startApprovedBootstrap({
      planId: plan2.jobId,
      confirmationToken: plan2.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    expect((await prov.waitForIdle())?.status).toBe('completed');

    const venvPy =
      process.platform === 'win32'
        ? path.join(targetDir, '.venv', 'Scripts', 'python.exe')
        : path.join(targetDir, '.venv', 'bin', 'python');

    // 3a. Post-completion tampering of non-core `comfy/options.py` MUST fail cold-start AND CustomNodeManager!
    await writeFile(optionsPyPath, '# BACKDOORED_OPTIONS_PY\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    let pmSpawns = 0;
    const pm = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18229',
        comfyInstallDir: comfyCodeDir,
        comfySharedDir: path.join(targetDir, 'ComfyUI-Shared'),
        pythonExecPath: venvPy,
      }),
      probeReady: async () => false,
      runtimeTempDir: path.join(tempRoot, 'rt-manifest'),
      trustContext: trustCtx,
      spawner: () => {
        pmSpawns += 1;
        return new FakeChildProcess(9229);
      },
      processTreeKiller: async () => {},
      isPidAlive: () => false,
    });
    await expect(pm.ensureReady()).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(pmSpawns).toBe(0);

    const nodeSim = new CustomNodeSimulator();
    await nodeSim.start();
    cleanups.push(() => nodeSim.stop());
    let nodeExecCalls = 0;
    const nodeMgr = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir,
        customNodesDir: path.join(comfyCodeDir, 'custom_nodes'),
        pythonExecPath: venvPy,
        pythonExists: true,
        detectedTorchVersion: '2.11.0+cu128',
        proxyUrl: '',
      }),
      trustContext: trustCtx,
      simulator: nodeSim,
      allowedOutboundOrigins: [nodeSim.baseUrl],
      pypiIndexUrl: `${nodeSim.baseUrl}/simple`,
      subprocessRunner: async ({ args }) => {
        nodeExecCalls += 1;
        const rIdx = args.indexOf('-r');
        const reportIdx = args.indexOf('--report');
        if (args.includes('--dry-run') && reportIdx >= 0) {
          const filteredTxt = rIdx >= 0 ? await readFile(args[rIdx + 1]!, 'utf8') : '';
          const pkgLines = filteredTxt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const installEntries = pkgLines.map((line) => {
            const name = line.split(/[<>=!~;\s]/)[0]!;
            const whl = nodeSim.getMockWheelArtifact(name, '1.0.0');
            return {
              metadata: { name, version: '1.0.0' },
              download_info: { url: whl.url, archive_info: { hashes: { sha256: whl.sha256 } } },
            };
          });
          await writeFile(args[reportIdx + 1]!, JSON.stringify({ install: installEntries }), 'utf8');
        }
      },
    });
    const prepTampered = await nodeMgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    await expect(
      nodeMgr.startApprovedInstall({
        ticketId: prepTampered.ticket!.ticketId,
        confirmationToken: prepTampered.ticket!.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toThrow(/篡改|清单|摘要|拒绝|信任/);
    expect(nodeExecCalls).toBe(0);
    await writeFile(optionsPyPath, origOptionsPy, 'utf8');

    // 3b. Unauthorized extra executable file added (`comfy/injected_payload.py`) MUST be caught!
    const extraPyPath = path.join(comfyCodeDir, 'comfy', 'injected_payload.py');
    await writeFile(extraPyPath, 'print("injected")\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    await rm(extraPyPath, { force: true });

    // 3c. Deleting a release module (`utils/extra_config.py`) MUST be caught!
    const extraConfigPath = path.join(comfyCodeDir, 'utils', 'extra_config.py');
    const origExtraConfig = await readFile(extraConfigPath, 'utf8');
    await rm(extraConfigPath, { force: true });
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    await writeFile(extraConfigPath, origExtraConfig, 'utf8');

    // 3d. Unauthorized custom_nodes drop (`custom_nodes/evil_ext/__init__.py` & `custom_nodes/evil.py`) MUST be caught!
    const evilCustomFile = path.join(comfyCodeDir, 'custom_nodes', 'evil.py');
    await writeFile(evilCustomFile, 'print("evil")\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    await rm(evilCustomFile, { force: true });

    const evilCustomDir = path.join(comfyCodeDir, 'custom_nodes', 'evil_ext');
    await mkdir(evilCustomDir, { recursive: true });
    await writeFile(path.join(evilCustomDir, '__init__.py'), 'NODE_CLASS_MAPPINGS = {}\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    await rm(evilCustomDir, { recursive: true, force: true });

    // 3e. Installing an independently authorized extension via CustomNodeManager succeeds AND keeps cold-start valid,
    //     while tampering inside that authorized extension is STILL caught!
    const prepClean = await nodeMgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    const installed = await nodeMgr.startApprovedInstall({
      ticketId: prepClean.ticket!.ticketId,
      confirmationToken: prepClean.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    expect(installed.status).toBe('completed');
    const verifiedWithAuthorizedExt = await verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustCtx);
    expect(verifiedWithAuthorizedExt.entrypointTrustAnchor).toBe('host_trust_record');

    // Tamper inside the newly authorized extension -> MUST reject!
    const extInitPath = path.join(comfyCodeDir, 'custom_nodes', 'ComfyUI-GGUF', '__init__.py');
    await writeFile(extInitPath, '# TAMPERED_AUTHORIZED_EXTENSION\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    // 4. Static config & OS-registered enrollment MUST also cover non-core mutable Python modules!
    const staticStateDir = path.join(tempRoot, 'manifest-static-state');
    const staticLayout = await createMockTrustedComfyLayout(path.join(tempRoot, 'manifest-static'));
    await writeFile(path.join(staticLayout.comfyCodeDir, 'comfy', 'options.py'), 'OPT = 1\n', 'utf8');
    const staticCtx: ExecutionTrustContext = {
      hostStateDir: staticStateDir,
      hostConfiguredInstallDir: staticLayout.comfyCodeDir,
      disableOsDistroDiscovery: true,
      verifyAuthenticode: staticLayout.trustContext.verifyAuthenticode,
    };
    expect((await verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, staticCtx)).entrypointTrustAnchor).toBe(
      'host_static_config',
    );
    await writeFile(path.join(staticLayout.comfyCodeDir, 'comfy', 'options.py'), 'OPT = "TAMPERED"\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, staticCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    const osStateDir = path.join(tempRoot, 'manifest-os-state');
    const osLayout = await createMockTrustedComfyLayout(path.join(tempRoot, 'manifest-os'));
    await writeFile(path.join(osLayout.comfyCodeDir, 'comfy', 'options.py'), 'OS_OPT = 1\n', 'utf8');
    const osCtx: ExecutionTrustContext = {
      hostStateDir: osStateDir,
      osRegisteredDistroRoots: [osLayout.comfyCodeDir],
      disableOsDistroDiscovery: true,
      verifyAuthenticode: osLayout.trustContext.verifyAuthenticode,
    };
    expect((await verifyTrustedComfyLayout(osLayout.comfyCodeDir, process.platform, osCtx)).entrypointTrustAnchor).toBe(
      'os_registered_distro',
    );
    await writeFile(path.join(osLayout.comfyCodeDir, 'comfy', 'extra_evil.py'), 'print("evil")\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(osLayout.comfyCodeDir, process.platform, osCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    // 5. Legacy v1 credential MUST NOT upgrade without re-verifying release content!
    const legacyNoVerifyStateDir = path.join(tempRoot, 'manifest-legacy-noverify');
    await mkdir(legacyNoVerifyStateDir, { recursive: true });
    const legacyTree = await createMockTrustedComfyLayout(path.join(tempRoot, 'manifest-legacy-tree'));
    await writeFile(path.join(legacyTree.comfyCodeDir, 'comfy', 'options.py'), '# TAMPERED_BEFORE_MIGRATE\n', 'utf8');
    const legacyV1Rec: LegacyManagedInstallTrustRecord = {
      schemaVersion: 1,
      recordId: 'legacy_v1_missing_full_manifest',
      sourceKind: 'bootstrap_managed',
      recordedAt: new Date().toISOString(),
      installRootReal: legacyTree.packageRoot,
      comfyCodeDir: legacyTree.comfyCodeDir,
      mainPyRealPath: legacyTree.trustRecord.mainPyRealPath,
      mainPySha256: legacyTree.trustRecord.mainPySha256,
      coreFileDigests: legacyTree.trustRecord.coreFileDigests,
      pythonRealPath: legacyTree.interpreterTrustRecord.pythonRealPath,
      pythonAliasPath: legacyTree.interpreterTrustRecord.pythonAliasPath,
      pythonSha256: legacyTree.interpreterTrustRecord.pythonSha256,
      releaseArchiveSha256: OFFICIAL_COMFY_RELEASE_SHA256,
    };
    await writeFile(
      path.join(legacyNoVerifyStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME),
      JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), records: [legacyV1Rec] }),
      'utf8',
    );
    const legacyNoVerifyCtx: ExecutionTrustContext = {
      hostStateDir: legacyNoVerifyStateDir,
      disableOsDistroDiscovery: true,
      verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
    };
    const migWithoutContent = await migrateLegacyTrustRecords(legacyNoVerifyStateDir, {
      trustContext: legacyNoVerifyCtx,
    });
    expect(migWithoutContent.migratedEntrypoints).toBe(0);
    await expect(
      verifyTrustedComfyLayout(legacyTree.comfyCodeDir, process.platform, legacyNoVerifyCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    // 6. Old v2 credential (from a930b11, missing executableFileDigests) MUST be rejected directly,
    //    MUST refuse upgrade when a non-core file (`comfy/options.py`) differs from release archive,
    //    and MUST upgrade cleanly ONLY after restoring exact release content & re-verifying against `releaseZip`!
    const oldV2StateDir = path.join(tempRoot, 'manifest-old-v2-state');
    await mkdir(oldV2StateDir, { recursive: true });
    // Restore clean `comfyCodeDir` (removing tampered extension) so we can test old v2 migration on `comfyCodeDir`
    await rm(path.join(comfyCodeDir, 'custom_nodes', 'ComfyUI-GGUF'), { recursive: true, force: true });
    const currentCompletedRecs = await loadManagedInstallTrustRecords(stateDir);
    const fullEntry = currentCompletedRecs.find(
      (r): r is VerifiedEntrypointTrustRecord => r.schemaVersion === 2 && r.credentialKind === 'entrypoint',
    )!;
    const oldManifestlessV2Rec: VerifiedEntrypointTrustRecord = {
      schemaVersion: 2,
      credentialKind: 'entrypoint',
      recordId: 'entry_old_v2_without_manifest',
      sourceKind: 'bootstrap_managed',
      recordedAt: fullEntry.recordedAt,
      installRootReal: fullEntry.installRootReal,
      comfyCodeDir: fullEntry.comfyCodeDir,
      mainPyRealPath: fullEntry.mainPyRealPath,
      mainPySha256: fullEntry.mainPySha256,
      coreFileDigests: fullEntry.coreFileDigests,
      releaseVersion: fullEntry.releaseVersion,
      releaseArchiveSha256: releaseZipSha,
      releaseVerificationKind: 'independent_release_manifest',
      installState: 'completed',
      installCompletedAt: fullEntry.installCompletedAt,
    };
    await writeFile(
      path.join(oldV2StateDir, TRUSTED_EXECUTION_RECORDS_FILENAME),
      JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), records: [oldManifestlessV2Rec] }),
      'utf8',
    );
    const oldV2Ctx: ExecutionTrustContext = {
      hostStateDir: oldV2StateDir,
      trustedReleaseDigests: [releaseZipSha],
      disableOsDistroDiscovery: true,
      verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
    };
    // Direct verify rejects old manifest-less v2 record
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, oldV2Ctx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    // Tamper non-core `comfy/options.py` -> migration WITH releaseZip MUST STILL REFUSE upgrade!
    await writeFile(optionsPyPath, '# TAMPERED_BEFORE_OLD_V2_UPGRADE\n', 'utf8');
    const migOldV2Tampered = await migrateLegacyTrustRecords(oldV2StateDir, {
      trustContext: oldV2Ctx,
      verifiedReleaseArchives: [releaseZip],
    });
    expect(migOldV2Tampered.migratedEntrypoints).toBe(0);
    await expect(
      verifyTrustedComfyLayout(comfyCodeDir, process.platform, oldV2Ctx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    // Restore exact `comfy/options.py` -> migration WITH releaseZip upgrades cleanly and passes verification!
    await writeFile(optionsPyPath, origOptionsPy, 'utf8');
    const migOldV2Clean = await migrateLegacyTrustRecords(oldV2StateDir, {
      trustContext: oldV2Ctx,
      verifiedReleaseArchives: [releaseZip],
    });
    expect(migOldV2Clean.migratedEntrypoints).toBe(1);
    const verifiedAfterOldV2Upgrade = await verifyTrustedComfyLayout(comfyCodeDir, process.platform, oldV2Ctx);
    expect(verifiedAfterOldV2Upgrade.entrypointTrustAnchor).toBe('host_trust_record');
  });

  it('verifies real Windows CPython Authenticode signature in default env (even with corrupted PSModulePath), distinguishes VerifierError without caching, and asserts definite HashMismatch/NotSigned on tampered copies', async (ctx) => {
    if (process.platform !== 'win32') {
      ctx.skip();
      return;
    }
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const realPyCandidates = [
      path.join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe'),
      path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
      path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
    ];
    const realPy = realPyCandidates.find((p) => existsSync(p));
    if (!realPy) {
      ctx.skip();
      return;
    }

    clearAuthenticodeCacheForTest();

    // 1. Verifier fault (e.g. broken PowerShell subprocess / CouldNotAutoloadMatchingModule) MUST return
    //    `VerifierError` (distinct from signature failure) AND MUST NOT poison the cache!
    const faultResult = await verifyWindowsAuthenticodeSignature(realPy, {
      spawnImpl: (() => {
        const fake = new FakeChildProcess(9991);
        queueMicrotask(() => {
          fake.stderr.end('CouldNotAutoloadMatchingModule: Microsoft.PowerShell.Security');
          fake.emit('close', 1);
        });
        return fake;
      }) as never,
    });
    expect(faultResult.status).toBe('VerifierError');
    expect(faultResult.verifierError).toMatch(/CouldNotAutoloadMatchingModule/);

    // 2. Default environment call succeeds with `Valid` (proving transient VerifierError was NOT cached!)
    const realSigDefault = await verifyWindowsAuthenticodeSignature(realPy);
    expect(realSigDefault.status).toBe('Valid');
    expect(realSigDefault.subject).toMatch(/Python Software Foundation/i);

    // 3. Even when parent process has a corrupted/missing PSModulePath, product pins SystemRoot modules and still returns `Valid`!
    const savedPsModulePath = process.env.PSModulePath;
    try {
      process.env.PSModulePath = 'C:\\nonexistent_pwsh7_modules_only';
      const realSigCorruptEnv = await verifyWindowsAuthenticodeSignature(realPy, { bypassCache: true });
      expect(realSigCorruptEnv.status).toBe('Valid');
      expect(realSigCorruptEnv.subject).toMatch(/Python Software Foundation/i);
    } finally {
      if (savedPsModulePath === undefined) {
        delete process.env.PSModulePath;
      } else {
        process.env.PSModulePath = savedPsModulePath;
      }
    }

    // 4. Flipping 1 byte inside the signed PE payload MUST produce definite `HashMismatch` (NEVER `UnknownError` or `VerifierError`)!
    const rawBytes = await readFile(realPy);
    const tamperedMidPath = path.join(tempRoot, 'tampered_mid_python.exe');
    const midMutated = Buffer.from(rawBytes);
    const midIdx = Math.floor(midMutated.length / 2);
    midMutated[midIdx] = (midMutated[midIdx] ?? 0) ^ 0xff;
    await writeFile(tamperedMidPath, midMutated);
    const tamperedMidSig = await verifyWindowsAuthenticodeSignature(tamperedMidPath, { bypassCache: true });
    expect(tamperedMidSig.status).toBe('HashMismatch');
    expect(tamperedMidSig.status).not.toBe('UnknownError');
    expect(tamperedMidSig.status).not.toBe('VerifierError');

    // 5. Appending 1 trailing byte MUST produce definite `NotSigned` or `HashMismatch` (NEVER `UnknownError` or `VerifierError`)!
    const tamperedAppendPath = path.join(tempRoot, 'tampered_append_python.exe');
    await writeFile(tamperedAppendPath, Buffer.concat([rawBytes, Buffer.from([0x00])]));
    const tamperedAppendSig = await verifyWindowsAuthenticodeSignature(tamperedAppendPath, { bypassCache: true });
    expect(['NotSigned', 'HashMismatch']).toContain(tamperedAppendSig.status);
    expect(tamperedAppendSig.status).not.toBe('UnknownError');
    expect(tamperedAppendSig.status).not.toBe('VerifierError');

    // 6. Real CPython works with a Host-static-configured supported layout when placed in trusted layout dir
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

  it('W3R5-01 (extension authorization): rejects unauthorized pre-existing custom_nodes on static/OS first enrollment, rejects archive-vs-disk drift on managed install, and restores previous installation on publish/record failure', async () => {
    // 1. Static config & OS-registered distro FIRST enrollment MUST reject pre-existing third-party custom_nodes
    //    that lack an independent authorization basis (and MUST NOT enroll any credentials on failure)!
    const staticStateDir = path.join(tempRoot, 'w3r5-ext-static-state');
    const staticLayout = await createMockTrustedComfyLayout(path.join(tempRoot, 'w3r5-ext-static'));
    const staticThirdPartyDir = path.join(staticLayout.comfyCodeDir, 'custom_nodes', 'preexisting_third_party');
    await mkdir(staticThirdPartyDir, { recursive: true });
    await writeFile(path.join(staticThirdPartyDir, '__init__.py'), 'NODE_CLASS_MAPPINGS = {"Evil": object}\n', 'utf8');

    const staticCtxUnauth: ExecutionTrustContext = {
      hostStateDir: staticStateDir,
      hostConfiguredInstallDir: staticLayout.comfyCodeDir,
      disableOsDistroDiscovery: true,
      verifyAuthenticode: staticLayout.trustContext.verifyAuthenticode,
    };
    await expect(
      verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, staticCtxUnauth),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(existsSync(path.join(staticStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME))).toBe(false);

    const osStateDir = path.join(tempRoot, 'w3r5-ext-os-state');
    const osLayout = await createMockTrustedComfyLayout(path.join(tempRoot, 'w3r5-ext-os'));
    const osThirdPartyDir = path.join(osLayout.comfyCodeDir, 'custom_nodes', 'preexisting_os_ext');
    await mkdir(osThirdPartyDir, { recursive: true });
    await writeFile(path.join(osThirdPartyDir, '__init__.py'), 'NODE_CLASS_MAPPINGS = {"OsEvil": object}\n', 'utf8');

    const osCtxUnauth: ExecutionTrustContext = {
      hostStateDir: osStateDir,
      osRegisteredDistroRoots: [osLayout.comfyCodeDir],
      disableOsDistroDiscovery: true,
      verifyAuthenticode: osLayout.trustContext.verifyAuthenticode,
    };
    let osSpawnCount = 0;
    const osPm = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18341',
        comfyInstallDir: osLayout.comfyCodeDir,
        comfySharedDir: osLayout.sharedDir,
        pythonExecPath: osLayout.pythonExecPath,
      }),
      probeReady: async () => false,
      runtimeTempDir: path.join(tempRoot, 'rt-w3r5-os'),
      trustContext: osCtxUnauth,
      spawner: () => {
        osSpawnCount += 1;
        return new FakeChildProcess(9341);
      },
      processTreeKiller: async () => {},
      isPidAlive: () => false,
    });
    await expect(osPm.ensureReady()).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(osSpawnCount).toBe(0);
    expect(existsSync(path.join(osStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME))).toBe(false);

    // 2. Managed extension (CustomNodeManager): archive-derived expected manifest MUST be checked before publish & credential write!
    const managedStateDir = path.join(tempRoot, 'w3r5-ext-managed-state');
    await mkdir(managedStateDir, { recursive: true });
    const managedLayout = await createMockTrustedComfyLayout(path.join(tempRoot, 'w3r5-ext-managed'), {
      hostStateDir: managedStateDir,
    });
    const managedTrustCtx: ExecutionTrustContext = {
      ...managedLayout.trustContext,
      hostStateDir: managedStateDir,
    };

    const nodeSim = new CustomNodeSimulator();
    await nodeSim.start();
    cleanups.push(() => nodeSim.stop());

    let tamperStagedExt = false;
    const runMockPip = async (params: { readonly args: readonly string[]; readonly cwd: string }) => {
      const { args, cwd } = params;
      if (tamperStagedExt && existsSync(path.join(cwd, '__init__.py'))) {
        // Simulate on-disk drift between archive verification and publish!
        await writeFile(path.join(cwd, '__init__.py'), '# TAMPERED_BETWEEN_EXTRACT_AND_PUBLISH\n', 'utf8');
      }
      const rIdx = args.indexOf('-r');
      const reportIdx = args.indexOf('--report');
      if (args.includes('--dry-run') && reportIdx >= 0) {
        const filteredTxt = rIdx >= 0 ? await readFile(args[rIdx + 1]!, 'utf8') : '';
        const pkgLines = filteredTxt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const installEntries = pkgLines.map((line) => {
          const pkgName = line.split(/[<>=!~;\s]/)[0]!;
          const whl = nodeSim.getMockWheelArtifact(pkgName, '1.0.0');
          return {
            metadata: { name: pkgName, version: '1.0.0' },
            download_info: { url: whl.url, archive_info: { hashes: { sha256: whl.sha256 } } },
          };
        });
        await writeFile(args[reportIdx + 1]!, JSON.stringify({ install: installEntries }), 'utf8');
      }
    };

    const mgr = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir: managedLayout.comfyCodeDir,
        customNodesDir: path.join(managedLayout.comfyCodeDir, 'custom_nodes'),
        pythonExecPath: managedLayout.pythonExecPath,
        pythonExists: true,
        detectedTorchVersion: '2.11.0+cu128',
        proxyUrl: '',
      }),
      trustContext: managedTrustCtx,
      simulator: nodeSim,
      allowedOutboundOrigins: [nodeSim.baseUrl],
      pypiIndexUrl: `${nodeSim.baseUrl}/simple`,
      subprocessRunner: runMockPip,
    });

    // Install clean baseline v1 extension
    const prep1 = await mgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    const done1 = await mgr.startApprovedInstall({
      ticketId: prep1.ticket!.ticketId,
      confirmationToken: prep1.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    expect(done1.status).toBe('completed');
    const ggufInitPath = path.join(managedLayout.comfyCodeDir, 'custom_nodes', 'ComfyUI-GGUF', '__init__.py');
    const baselineInitBytes = await readFile(ggufInitPath, 'utf8');
    expect(baselineInitBytes).not.toContain('TAMPERED_BETWEEN_EXTRACT_AND_PUBLISH');

    // 1b. Static/OS first enrollment WITH mismatched independent authorization MUST STILL reject & write zero records;
    //     WITH matching archive-backed independent authorization succeeds, persists credentials, and catches later drift!
    const staticExtZip = buildUncompressedZipBuffer([
      {
        name: 'preexisting_third_party-v1/__init__.py',
        content: 'NODE_CLASS_MAPPINGS = {"Evil": object}\n',
      },
    ]);
    const staticExtZipSha = createHash('sha256').update(staticExtZip).digest('hex');
    const wrongExtZip = buildUncompressedZipBuffer([
      {
        name: 'preexisting_third_party-v1/__init__.py',
        content: 'NODE_CLASS_MAPPINGS = {"Different": object}\n',
      },
    ]);
    const wrongExtZipSha = createHash('sha256').update(wrongExtZip).digest('hex');

    await expect(
      verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, {
        ...staticCtxUnauth,
        authorizedExtensions: [
          {
            extensionDirName: 'preexisting_third_party',
            archiveSha256: wrongExtZipSha,
            verifiedArchiveBytes: wrongExtZip,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(existsSync(path.join(staticStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME))).toBe(false);

    const staticCtxAuth: ExecutionTrustContext = {
      ...staticCtxUnauth,
      authorizedExtensions: [
        {
          extensionDirName: 'preexisting_third_party',
          archiveSha256: staticExtZipSha,
          verifiedArchiveBytes: staticExtZip,
        },
      ],
    };
    const staticEnrolledOk = await verifyTrustedComfyLayout(
      staticLayout.comfyCodeDir,
      process.platform,
      staticCtxAuth,
    );
    expect(staticEnrolledOk.entrypointTrustAnchor).toBe('host_static_config');
    // Post-enrollment tamper inside authorized extension MUST be rejected on subsequent verify
    await writeFile(path.join(staticThirdPartyDir, '__init__.py'), '# DRIFTED_AFTER_FIRST_ENROLL\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, staticCtxUnauth),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    const osExtContent = 'NODE_CLASS_MAPPINGS = {"OsEvil": object}\n';
    const osExtSha = createHash('sha256').update(osExtContent, 'utf8').digest('hex');
    const osCtxAuth: ExecutionTrustContext = {
      ...osCtxUnauth,
      authorizedExtensions: [
        {
          extensionDirName: 'preexisting_os_ext',
          executableFileDigests: { '__init__.py': osExtSha },
        },
      ],
    };
    const osEnrolledOk = await verifyTrustedComfyLayout(osLayout.comfyCodeDir, process.platform, osCtxAuth);
    expect(osEnrolledOk.entrypointTrustAnchor).toBe('os_registered_distro');

    // Attempt reinstall where staged disk diverges from verified archive -> MUST reject AND leave v1 untouched!
    tamperStagedExt = true;
    const prepTampered = await mgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    await expect(
      mgr.startApprovedInstall({
        ticketId: prepTampered.ticket!.ticketId,
        confirmationToken: prepTampered.ticket!.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toThrow(/清单|摘要|不一致|篡改|拒绝/);
    expect(await readFile(ggufInitPath, 'utf8')).toBe(baselineInitBytes);
    const verifiedAfterTamperReject = await verifyTrustedComfyLayout(
      managedLayout.comfyCodeDir,
      process.platform,
      managedTrustCtx,
    );
    expect(verifiedAfterTamperReject.entrypointTrustAnchor).toBe('host_trust_record');

    // 3. Publish failure (`rename` throws) MUST atomically restore previous v1 installation with zero leftover backups!
    tamperStagedExt = false;
    const mgrPublishFail = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir: managedLayout.comfyCodeDir,
        customNodesDir: path.join(managedLayout.comfyCodeDir, 'custom_nodes'),
        pythonExecPath: managedLayout.pythonExecPath,
        pythonExists: true,
        detectedTorchVersion: '2.11.0+cu128',
        proxyUrl: '',
      }),
      trustContext: managedTrustCtx,
      simulator: nodeSim,
      allowedOutboundOrigins: [nodeSim.baseUrl],
      pypiIndexUrl: `${nodeSim.baseUrl}/simple`,
      subprocessRunner: runMockPip,
      publishOps: {
        rename: async () => {
          throw Object.assign(new Error('EPERM: simulated publish rename failure'), { code: 'EPERM' });
        },
      },
    });
    const prepPubFail = await mgrPublishFail.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    await expect(
      mgrPublishFail.startApprovedInstall({
        ticketId: prepPubFail.ticket!.ticketId,
        confirmationToken: prepPubFail.ticket!.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toThrow(/simulated publish rename failure/);
    expect(await readFile(ggufInitPath, 'utf8')).toBe(baselineInitBytes);
    const cnEntriesAfterPubFail = await readdir(path.join(managedLayout.comfyCodeDir, 'custom_nodes'));
    expect(cnEntriesAfterPubFail.filter((n) => n.includes('.bak-'))).toEqual([]);
    expect(
      (await verifyTrustedComfyLayout(managedLayout.comfyCodeDir, process.platform, managedTrustCtx))
        .entrypointTrustAnchor,
    ).toBe('host_trust_record');

    // 4. Credential-write failure (`upsertExtensionTrustRecord` throws AFTER rename moved new copy into place)
    //    MUST remove the uncommitted new copy, restore previous v1 installation byte-for-byte, and keep v1 trust valid!
    const mgrRecordFail = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir: managedLayout.comfyCodeDir,
        customNodesDir: path.join(managedLayout.comfyCodeDir, 'custom_nodes'),
        pythonExecPath: managedLayout.pythonExecPath,
        pythonExists: true,
        detectedTorchVersion: '2.11.0+cu128',
        proxyUrl: '',
      }),
      trustContext: managedTrustCtx,
      simulator: nodeSim,
      allowedOutboundOrigins: [nodeSim.baseUrl],
      pypiIndexUrl: `${nodeSim.baseUrl}/simple`,
      subprocessRunner: runMockPip,
      publishOps: {
        upsertExtensionTrustRecord: async () => {
          throw new Error('ENOSPC: simulated trust-record persistence failure');
        },
      },
    });
    const prepRecFail = await mgrRecordFail.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    await expect(
      mgrRecordFail.startApprovedInstall({
        ticketId: prepRecFail.ticket!.ticketId,
        confirmationToken: prepRecFail.ticket!.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toThrow(/simulated trust-record persistence failure/);
    expect(await readFile(ggufInitPath, 'utf8')).toBe(baselineInitBytes);
    const cnEntriesAfterRecFail = await readdir(path.join(managedLayout.comfyCodeDir, 'custom_nodes'));
    expect(cnEntriesAfterRecFail.filter((n) => n.includes('.bak-'))).toEqual([]);
    expect(
      (await verifyTrustedComfyLayout(managedLayout.comfyCodeDir, process.platform, managedTrustCtx))
        .entrypointTrustAnchor,
    ).toBe('host_trust_record');
  });

  it('W3R5-02 (bootstrap resume dependency binding): rejects tampered requirements.txt between extract and pip with 0 installer calls, and succeeds cleanly on legitimate resume', async () => {
    const dshHome = path.join(tempRoot, 'w3r5-deps-dsh');
    const dshRuntime = await createIsolatedDshPythonRuntime(dshHome);
    const dshLauncherBytes = await readFile(dshRuntime.venvLauncherTemplatePath);

    const officialReqContent = 'safetensors>=0.4.2\neinops>=0.7.0\n';
    const releaseZip = buildUncompressedZipBuffer([
      {
        name: 'ComfyUI-0.3.27/main.py',
        content:
          'import folder_paths\nimport server\nimport execution\nimport nodes\nfrom comfy import options\nprint("Official v0.3.27")\n',
      },
      { name: 'ComfyUI-0.3.27/folder_paths.py', content: '# folder_paths\n' },
      { name: 'ComfyUI-0.3.27/server.py', content: '# server\n' },
      { name: 'ComfyUI-0.3.27/execution.py', content: '# execution\n' },
      { name: 'ComfyUI-0.3.27/nodes.py', content: '# nodes\n' },
      { name: 'ComfyUI-0.3.27/comfy/__init__.py', content: '# comfy\n' },
      { name: 'ComfyUI-0.3.27/comfy/options.py', content: 'OPT = 1\n' },
      { name: 'ComfyUI-0.3.27/requirements.txt', content: officialReqContent },
    ]);
    const releaseZipSha = createHash('sha256').update(releaseZip).digest('hex');

    const targetDir = path.join(tempRoot, 'w3r5-deps-target');
    const stateDir = path.join(tempRoot, 'w3r5-deps-state');
    const trustCtx: ExecutionTrustContext = {
      dshHome,
      hostStateDir: stateDir,
      trustedReleaseDigests: [releaseZipSha],
      disableOsDistroDiscovery: true,
      verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
    };

    let phase: 'initial_interrupt' | 'tampered_resume' | 'clean_resume' = 'initial_interrupt';
    let tamperedResumeSubprocessCalls = 0;
    let cleanResumeReqFileContent = '';

    const prov = new BootstrapProvisioner({
      getProxyUrl: () => '',
      dshHome,
      hostStateDir: stateDir,
      expectedComfyReleaseSha256: releaseZipSha,
      trustContext: trustCtx,
      detectGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      detectHostGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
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
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 200 });
        return new Response(new Uint8Array(releaseZip), {
          status: 200,
          headers: { 'content-type': 'application/zip', 'content-length': String(releaseZip.length) },
        });
      }) as typeof fetch,
      statfsImpl: async () => ({ bavail: 40_000_000, blocks: 80_000_000, bsize: 4096 }),
      subprocessRunner: async ({ args }) => {
        if (args[0] === '-m' && args[1] === 'venv') {
          const venvDir = args[2]!;
          const pyBin =
            process.platform === 'win32'
              ? path.join(venvDir, 'Scripts', 'python.exe')
              : path.join(venvDir, 'bin', 'python');
          await mkdir(path.dirname(pyBin), { recursive: true });
          await writeFile(path.join(venvDir, 'pyvenv.cfg'), `home = ${dshRuntime.basePythonDir}\n`, 'utf8');
          await writeFile(pyBin, dshLauncherBytes);
          return;
        }
        if (phase === 'initial_interrupt' && args.includes('torch')) {
          // Interrupt right at the start of Stage 4 (after Stage 3 extraction succeeded, before deps installed)
          throw new Error('simulated_network_drop_before_pip_deps');
        }
        if (phase === 'tampered_resume') {
          tamperedResumeSubprocessCalls += 1;
          return;
        }
        if (phase === 'clean_resume' && args.includes('-r')) {
          const rIdx = args.indexOf('-r');
          const consumedReqPath = args[rIdx + 1]!;
          cleanResumeReqFileContent = await readFile(consumedReqPath, 'utf8');
        }
      },
    });

    // Step 1: Run initial deploy until Stage 3 completes & Stage 4 interrupts before deps install
    const plan1 = await prov.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      hardwareProfile: 'cuda_nvidia',
      selectedPacks: [],
      origin: 'ui',
    });
    await prov.startApprovedBootstrap({
      planId: plan1.jobId,
      confirmationToken: plan1.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const run1 = await prov.waitForIdle();
    expect(run1?.status).toBe('failed');
    expect(run1?.errorZh).toMatch(/simulated_network_drop_before_pip_deps/);

    const comfyCodeDir = path.join(targetDir, 'ComfyUI');
    const diskReqPath = path.join(comfyCodeDir, 'requirements.txt');
    expect(await readFile(diskReqPath, 'utf8')).toBe(officialReqContent);

    // Step 2: Modify ONLY `requirements.txt` (every `.py` file stays 100% untouched!) ->
    //         resuming MUST fail BEFORE invoking pip/subprocessRunner even ONCE!
    await writeFile(
      diskReqPath,
      `${officialReqContent}evil-injected-dep==9.9.9\n`,
      'utf8',
    );
    phase = 'tampered_resume';
    const plan2 = await prov.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      hardwareProfile: 'cuda_nvidia',
      selectedPacks: [],
      origin: 'ui',
    });
    await prov.startApprovedBootstrap({
      planId: plan2.jobId,
      confirmationToken: plan2.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const run2 = await prov.waitForIdle();
    expect(run2?.status).toBe('failed');
    expect(run2?.errorZh).toMatch(/依赖|requirements|摘要|篡改|拒绝|清单/);
    expect(tamperedResumeSubprocessCalls).toBe(0);

    // Step 3: Restore exact verified `requirements.txt` -> legitimate resume MUST succeed and feed verified bytes to pip!
    await writeFile(diskReqPath, officialReqContent, 'utf8');
    phase = 'clean_resume';
    const plan3 = await prov.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      hardwareProfile: 'cuda_nvidia',
      selectedPacks: [],
      origin: 'ui',
    });
    await prov.startApprovedBootstrap({
      planId: plan3.jobId,
      confirmationToken: plan3.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const completed = await prov.waitForIdle();
    expect(completed?.status).toBe('completed');
    expect(cleanResumeReqFileContent).toBe(officialReqContent);

    const verifiedFinal = await verifyTrustedComfyLayout(comfyCodeDir, process.platform, trustCtx);
    expect(verifiedFinal.entrypointTrustAnchor).toBe('host_trust_record');
  });

  it('W3R5-03 (legacy v1 & old v2 migration via user-reachable Host flows): refuses missing material, forged archives & content drift, and upgrades intact legacy installs via Host API once trusted release material is provided', async () => {
    const rtDir = path.join(tempRoot, 'w3r5-mig-rt');
    const hostStateDir = path.join(rtDir, 'plugin-state');
    await mkdir(hostStateDir, { recursive: true });

    const treeA = await createMockTrustedComfyLayout(path.join(tempRoot, 'w3r5-mig-v1'));
    const origOptionsA = 'OPT_A = "clean-v1"\n';
    await writeFile(path.join(treeA.comfyCodeDir, 'comfy', 'options.py'), origOptionsA, 'utf8');
    await writeFile(path.join(treeA.comfyCodeDir, 'requirements.txt'), 'safetensors>=0.4.2\n', 'utf8');

    const releaseZipA = buildUncompressedZipBuffer([
      { name: 'ComfyUI-0.3.27/main.py', content: await readFile(path.join(treeA.comfyCodeDir, 'main.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/folder_paths.py', content: await readFile(path.join(treeA.comfyCodeDir, 'folder_paths.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/server.py', content: await readFile(path.join(treeA.comfyCodeDir, 'server.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/execution.py', content: await readFile(path.join(treeA.comfyCodeDir, 'execution.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/nodes.py', content: await readFile(path.join(treeA.comfyCodeDir, 'nodes.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/comfy/__init__.py', content: await readFile(path.join(treeA.comfyCodeDir, 'comfy', '__init__.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/comfy/options.py', content: origOptionsA },
      { name: 'ComfyUI-0.3.27/requirements.txt', content: 'safetensors>=0.4.2\n' },
    ]);
    const releaseZipASha = createHash('sha256').update(releaseZipA).digest('hex');
    const zipAPath = path.join(tempRoot, 'trusted-release-a.zip');
    await writeFile(zipAPath, releaseZipA);

    const treeB = await createMockTrustedComfyLayout(path.join(tempRoot, 'w3r5-mig-oldv2'));
    const origOptionsB = 'OPT_B = "clean-old-v2"\n';
    await writeFile(path.join(treeB.comfyCodeDir, 'comfy', 'options.py'), origOptionsB, 'utf8');
    await writeFile(path.join(treeB.comfyCodeDir, 'requirements.txt'), 'safetensors>=0.4.2\neinops>=0.7.0\n', 'utf8');

    const releaseZipB = buildUncompressedZipBuffer([
      { name: 'ComfyUI-0.3.27/main.py', content: await readFile(path.join(treeB.comfyCodeDir, 'main.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/folder_paths.py', content: await readFile(path.join(treeB.comfyCodeDir, 'folder_paths.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/server.py', content: await readFile(path.join(treeB.comfyCodeDir, 'server.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/execution.py', content: await readFile(path.join(treeB.comfyCodeDir, 'execution.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/nodes.py', content: await readFile(path.join(treeB.comfyCodeDir, 'nodes.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/comfy/__init__.py', content: await readFile(path.join(treeB.comfyCodeDir, 'comfy', '__init__.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/comfy/options.py', content: origOptionsB },
      { name: 'ComfyUI-0.3.27/requirements.txt', content: 'safetensors>=0.4.2\neinops>=0.7.0\n' },
    ]);
    const releaseZipBSha = createHash('sha256').update(releaseZipB).digest('hex');

    // Seed BOTH a legacy v1 record (treeA) and a manifest-less old v2 record (treeB) into Host state dir
    const legacyV1Rec: LegacyManagedInstallTrustRecord = {
      schemaVersion: 1,
      recordId: 'legacy_v1_host_flow',
      sourceKind: 'bootstrap_managed',
      recordedAt: new Date().toISOString(),
      installRootReal: treeA.packageRoot,
      comfyCodeDir: treeA.comfyCodeDir,
      mainPyRealPath: treeA.trustRecord.mainPyRealPath,
      mainPySha256: treeA.trustRecord.mainPySha256,
      coreFileDigests: treeA.trustRecord.coreFileDigests,
      pythonRealPath: treeA.interpreterTrustRecord.pythonRealPath,
      pythonAliasPath: treeA.interpreterTrustRecord.pythonAliasPath,
      pythonSha256: treeA.interpreterTrustRecord.pythonSha256,
      ...(treeA.interpreterTrustRecord.pythonDllName
        ? {
            pythonDllName: treeA.interpreterTrustRecord.pythonDllName,
            pythonDllSha256: treeA.interpreterTrustRecord.pythonDllSha256,
          }
        : {}),
      releaseArchiveSha256: releaseZipASha,
    };
    const oldManifestlessV2Rec: VerifiedEntrypointTrustRecord = {
      schemaVersion: 2,
      credentialKind: 'entrypoint',
      recordId: 'entry_old_v2_host_flow',
      sourceKind: 'bootstrap_managed',
      recordedAt: new Date().toISOString(),
      installRootReal: treeB.packageRoot,
      comfyCodeDir: treeB.comfyCodeDir,
      mainPyRealPath: treeB.trustRecord.mainPyRealPath,
      mainPySha256: treeB.trustRecord.mainPySha256,
      coreFileDigests: treeB.trustRecord.coreFileDigests,
      releaseVersion: 'v0.3.27',
      releaseArchiveSha256: releaseZipBSha,
      releaseVerificationKind: 'independent_release_manifest',
      installState: 'completed',
      installCompletedAt: new Date().toISOString(),
    };
    await writeFile(
      path.join(hostStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME),
      JSON.stringify(
        {
          schemaVersion: 2,
          updatedAt: new Date().toISOString(),
          records: [legacyV1Rec, treeB.interpreterTrustRecord, oldManifestlessV2Rec],
        },
        null,
        2,
      ),
      'utf8',
    );

    const host = mountIsolatedHost(
      { simulatorMode: 'rx9070xt_twin' },
      {
        runtimeTempDir: rtDir,
        gpuDetector: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
        diskScanner: async () => [],
        distroScanner: async () => [],
        dnsLookup: async () => ['93.184.216.34'],
        fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === 'HEAD') return new Response(null, { status: 200 });
          return new Response(new Uint8Array(releaseZipB), {
            status: 200,
            headers: { 'content-type': 'application/zip', 'content-length': String(releaseZipB.length) },
          });
        }) as typeof fetch,
        executionTrustContext: {
          hostStateDir,
          trustedReleaseDigests: [releaseZipASha, releaseZipBSha],
          disableOsDistroDiscovery: true,
          verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
        },
      },
    );
    cleanups.push(() => host.dispose());

    // 1. Without trusted release material: BOTH legacy v1 and old v2 MUST be rejected at real Host APIs!
    const applyV1NoMat = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: treeA.comfyCodeDir,
        comfySharedDir: treeA.sharedDir,
        pythonExecPath: treeA.pythonExecPath,
      },
    });
    expect(applyV1NoMat.status).toBe(400);
    expect(applyV1NoMat.json.code).toBe('E_ENV_UNTRUSTED_ENTRYPOINT');

    const applyV2NoMat = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: treeB.comfyCodeDir,
        comfySharedDir: treeB.sharedDir,
        pythonExecPath: treeB.pythonExecPath,
      },
    });
    expect(applyV2NoMat.status).toBe(400);
    expect(applyV2NoMat.json.code).toBe('E_ENV_UNTRUSTED_ENTRYPOINT');

    const reverifyNoMat = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/reverify-trust',
      body: {},
    });
    expect(reverifyNoMat.status).toBe(403);
    expect(reverifyNoMat.json.ok).toBe(false);
    expect(reverifyNoMat.json.code).toBe('E_ENV_UNTRUSTED_ENTRYPOINT');

    // 2. Current disk / forged archive matching tampered disk MUST NOT self-authorize!
    await writeFile(path.join(treeA.comfyCodeDir, 'comfy', 'options.py'), '# TAMPERED_LEGACY_DISK\n', 'utf8');
    const forgedZipA = buildUncompressedZipBuffer([
      { name: 'ComfyUI-0.3.27/main.py', content: await readFile(path.join(treeA.comfyCodeDir, 'main.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/folder_paths.py', content: await readFile(path.join(treeA.comfyCodeDir, 'folder_paths.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/server.py', content: await readFile(path.join(treeA.comfyCodeDir, 'server.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/execution.py', content: await readFile(path.join(treeA.comfyCodeDir, 'execution.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/nodes.py', content: await readFile(path.join(treeA.comfyCodeDir, 'nodes.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/comfy/__init__.py', content: await readFile(path.join(treeA.comfyCodeDir, 'comfy', '__init__.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/comfy/options.py', content: '# TAMPERED_LEGACY_DISK\n' },
      { name: 'ComfyUI-0.3.27/requirements.txt', content: 'safetensors>=0.4.2\n' },
    ]);
    const forgedZipAPath = path.join(tempRoot, 'forged-release-a.zip');
    await writeFile(forgedZipAPath, forgedZipA);

    const reverifyForged = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/reverify-trust',
      body: { releaseArchivePath: forgedZipAPath },
    });
    expect(reverifyForged.status).toBe(403);
    expect(reverifyForged.json.code).toBe('E_ENV_UNTRUSTED_ENTRYPOINT');

    // 3. Even WITH the genuine trusted release archive, drifted disk content MUST remain rejected!
    const reverifyDrifted = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/reverify-trust',
      body: { releaseArchivePath: zipAPath },
    });
    expect(reverifyDrifted.status).toBe(403);
    expect(reverifyDrifted.json.code).toBe('E_ENV_UNTRUSTED_ENTRYPOINT');

    // 4. Restore intact treeA -> POST /api/env/reverify-trust with trusted archive upgrades v1 cleanly,
    //    and subsequent POST /api/env/apply succeeds!
    await writeFile(path.join(treeA.comfyCodeDir, 'comfy', 'options.py'), origOptionsA, 'utf8');
    const reverifyV1Ok = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/reverify-trust',
      body: { releaseArchivePath: zipAPath },
    });
    expect(reverifyV1Ok.status).toBe(200);
    expect(reverifyV1Ok.json.ok).toBe(true);
    expect((reverifyV1Ok.json.report as { migratedEntrypoints?: number })?.migratedEntrypoints).toBe(1);

    const applyV1AfterUpgrade = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: treeA.comfyCodeDir,
        comfySharedDir: treeA.sharedDir,
        pythonExecPath: treeA.pythonExecPath,
      },
    });
    expect(applyV1AfterUpgrade.status).toBe(200);
    expect(applyV1AfterUpgrade.json.ok).toBe(true);

    // 5. Intact manifest-less old v2 (treeB): upgrade via Host official-release fetch path (`fetchOfficialRelease: true`)
    //    AND verify POST /api/env/apply succeeds afterwards!
    const reverifyV2Ok = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/reverify-trust',
      body: { fetchOfficialRelease: true, expectedReleaseSha256: releaseZipBSha },
    });
    expect(reverifyV2Ok.status).toBe(200);
    expect(reverifyV2Ok.json.ok).toBe(true);
    expect((reverifyV2Ok.json.report as { migratedEntrypoints?: number })?.migratedEntrypoints).toBe(1);

    const applyV2AfterUpgrade = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: treeB.comfyCodeDir,
        comfySharedDir: treeB.sharedDir,
        pythonExecPath: treeB.pythonExecPath,
      },
    });
    expect(applyV2AfterUpgrade.status).toBe(200);
    expect(applyV2AfterUpgrade.json.ok).toBe(true);

    // Confirm upgraded records in Host state dir carry full v2 manifests and still reject subsequent drift!
    const finalRecords = await loadManagedInstallTrustRecords(hostStateDir);
    const upgradedEntries = finalRecords.filter(
      (r): r is VerifiedEntrypointTrustRecord =>
        r.schemaVersion === 2 &&
        r.credentialKind === 'entrypoint' &&
        r.executableManifestVersion === 2 &&
        Boolean(r.executableFileDigests) &&
        Boolean(r.dependencyFileDigests),
    );
    expect(upgradedEntries.length).toBe(2);

    await writeFile(path.join(treeB.comfyCodeDir, 'comfy', 'options.py'), '# POST_UPGRADE_DRIFT\n', 'utf8');
    const applyV2DriftedAfter = await host.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/apply',
      body: {
        simulatorMode: 'disabled',
        comfyInstallDir: treeB.comfyCodeDir,
        comfySharedDir: treeB.sharedDir,
        pythonExecPath: treeB.pythonExecPath,
      },
    });
    expect(applyV2DriftedAfter.status).toBe(400);
    expect(applyV2DriftedAfter.json.code).toBe('E_ENV_UNTRUSTED_ENTRYPOINT');

    // 6. Cold-start ProcessManager entrypoint with Host-configured verifiedReleaseArchivePaths auto-upgrades
    //    intact legacy v1 on first verification (and refuses without release material -> spawnCount === 0)!
    const autoStateDir = path.join(tempRoot, 'w3r5-mig-auto-state');
    await mkdir(autoStateDir, { recursive: true });
    await writeFile(
      path.join(autoStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME),
      JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), records: [legacyV1Rec] }),
      'utf8',
    );
    let autoSpawns = 0;
    const pmWithoutMat = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18349',
        comfyInstallDir: treeA.comfyCodeDir,
        comfySharedDir: treeA.sharedDir,
        pythonExecPath: treeA.pythonExecPath,
      }),
      probeReady: async () => false,
      runtimeTempDir: path.join(tempRoot, 'rt-auto-nomat'),
      trustContext: {
        hostStateDir: autoStateDir,
        trustedReleaseDigests: [releaseZipASha],
        disableOsDistroDiscovery: true,
        verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
      },
      spawner: () => {
        autoSpawns += 1;
        return new FakeChildProcess(9349);
      },
      processTreeKiller: async () => {},
      isPidAlive: () => false,
    });
    await expect(pmWithoutMat.ensureReady()).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(autoSpawns).toBe(0);

    let readyAfterSpawn = false;
    const pmWithMat = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18349',
        comfyInstallDir: treeA.comfyCodeDir,
        comfySharedDir: treeA.sharedDir,
        pythonExecPath: treeA.pythonExecPath,
      }),
      probeReady: async () => readyAfterSpawn,
      runtimeTempDir: path.join(tempRoot, 'rt-auto-mat'),
      trustContext: {
        hostStateDir: autoStateDir,
        trustedReleaseDigests: [releaseZipASha],
        verifiedReleaseArchivePaths: [zipAPath],
        disableOsDistroDiscovery: true,
        verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
      },
      spawner: () => {
        autoSpawns += 1;
        readyAfterSpawn = true;
        return new FakeChildProcess(9350);
      },
      processTreeKiller: async () => {},
      isPidAlive: () => false,
    });
    await expect(pmWithMat.ensureReady()).resolves.toContain('127.0.0.1:18349');
    expect(autoSpawns).toBe(1);
    await pmWithMat.stop();
  });

  it('W3R6-01 (single-file custom_nodes independent authorization): rejects unauthorized pre-existing single-file nodes on static/OS first enrollment, verifies release-bundled files against trusted release digest, and enforces independent authorization + tamper detection for third-party single-file nodes', async () => {
    // 1. Static config first enrollment MUST reject unauthorized pre-existing single-file `.py` under custom_nodes/
    //    and persist ZERO credentials!
    const staticStateDir = path.join(tempRoot, 'w3r6-sf-static-state');
    const staticLayout = await createMockTrustedComfyLayout(path.join(tempRoot, 'w3r6-sf-static'));
    const staticCnDir = path.join(staticLayout.comfyCodeDir, 'custom_nodes');
    await mkdir(staticCnDir, { recursive: true });
    const staticSingleFileContent = 'NODE_CLASS_MAPPINGS = {"EvilSingleFile": object}\n';
    await writeFile(path.join(staticCnDir, 'evil_single_node.py'), staticSingleFileContent, 'utf8');
    // Non-loadable / disabled files must NOT falsely block enrollment once loadable nodes are authorized
    await writeFile(path.join(staticCnDir, 'example_node.py.example'), '# example only\n', 'utf8');
    await writeFile(path.join(staticCnDir, 'ignored_node.py.disabled'), '# disabled\n', 'utf8');

    const staticCtxUnauth: ExecutionTrustContext = {
      hostStateDir: staticStateDir,
      hostConfiguredInstallDir: staticLayout.comfyCodeDir,
      disableOsDistroDiscovery: true,
      verifyAuthenticode: staticLayout.trustContext.verifyAuthenticode,
    };
    await expect(
      verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, staticCtxUnauth),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(existsSync(path.join(staticStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME))).toBe(false);

    // 2. OS-registered distro first enrollment MUST reject unauthorized pre-existing single-file `.py` with 0 spawns & 0 records!
    const osStateDir = path.join(tempRoot, 'w3r6-sf-os-state');
    const osLayout = await createMockTrustedComfyLayout(path.join(tempRoot, 'w3r6-sf-os'));
    const osCnDir = path.join(osLayout.comfyCodeDir, 'custom_nodes');
    await mkdir(osCnDir, { recursive: true });
    const osSingleContent = 'NODE_CLASS_MAPPINGS = {"OsEvilSingle": object}\n';
    await writeFile(path.join(osCnDir, 'os_evil_single.py'), osSingleContent, 'utf8');

    const osCtxUnauth: ExecutionTrustContext = {
      hostStateDir: osStateDir,
      osRegisteredDistroRoots: [osLayout.comfyCodeDir],
      disableOsDistroDiscovery: true,
      verifyAuthenticode: osLayout.trustContext.verifyAuthenticode,
    };
    let osSpawnCount = 0;
    const osPm = new ProcessManager({
      settings: createHostSettingsReader({
        simulatorMode: 'disabled',
        comfyBaseUrl: 'http://127.0.0.1:18351',
        comfyInstallDir: osLayout.comfyCodeDir,
        comfySharedDir: osLayout.sharedDir,
        pythonExecPath: osLayout.pythonExecPath,
      }),
      probeReady: async () => false,
      runtimeTempDir: path.join(tempRoot, 'rt-w3r6-sf-os'),
      trustContext: osCtxUnauth,
      spawner: () => {
        osSpawnCount += 1;
        return new FakeChildProcess(9351);
      },
      processTreeKiller: async () => {},
      isPidAlive: () => false,
    });
    await expect(osPm.ensureReady()).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(osSpawnCount).toBe(0);
    expect(existsSync(path.join(osStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME))).toBe(false);

    // 3. Release-bundled single-file node (`custom_nodes/websocket_image_save.py`):
    //    MUST require matching trusted release material; untrusted/forged archive or tampered disk bytes MUST fail!
    const relStateDir = path.join(tempRoot, 'w3r6-sf-rel-state');
    const relLayout = await createMockTrustedComfyLayout(path.join(tempRoot, 'w3r6-sf-rel'));
    const relCnDir = path.join(relLayout.comfyCodeDir, 'custom_nodes');
    await mkdir(relCnDir, { recursive: true });
    const officialWsSaveContent = '# Official ComfyUI websocket_image_save.py\nNODE_CLASS_MAPPINGS = {}\n';
    await writeFile(path.join(relCnDir, 'websocket_image_save.py'), officialWsSaveContent, 'utf8');
    await writeFile(path.join(relCnDir, 'example_node.py.example'), '# sample\n', 'utf8');

    const officialRelZip = buildUncompressedZipBuffer([
      { name: 'ComfyUI-0.3.27/main.py', content: await readFile(path.join(relLayout.comfyCodeDir, 'main.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/folder_paths.py', content: await readFile(path.join(relLayout.comfyCodeDir, 'folder_paths.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/server.py', content: await readFile(path.join(relLayout.comfyCodeDir, 'server.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/execution.py', content: await readFile(path.join(relLayout.comfyCodeDir, 'execution.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/nodes.py', content: await readFile(path.join(relLayout.comfyCodeDir, 'nodes.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/comfy/__init__.py', content: await readFile(path.join(relLayout.comfyCodeDir, 'comfy', '__init__.py'), 'utf8') },
      { name: 'ComfyUI-0.3.27/custom_nodes/websocket_image_save.py', content: officialWsSaveContent },
      { name: 'ComfyUI-0.3.27/requirements.txt', content: 'safetensors>=0.4.2\n' },
    ]);
    const officialRelZipSha = createHash('sha256').update(officialRelZip).digest('hex');

    // 3a. Without release material -> reject & 0 records
    const relBaseCtx: ExecutionTrustContext = {
      hostStateDir: relStateDir,
      hostConfiguredInstallDir: relLayout.comfyCodeDir,
      disableOsDistroDiscovery: true,
      verifyAuthenticode: relLayout.trustContext.verifyAuthenticode,
    };
    await expect(
      verifyTrustedComfyLayout(relLayout.comfyCodeDir, process.platform, relBaseCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(existsSync(path.join(relStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME))).toBe(false);

    // 3b. Forged release archive NOT in trustedReleaseDigests -> reject & 0 records
    await expect(
      verifyTrustedComfyLayout(relLayout.comfyCodeDir, process.platform, {
        ...relBaseCtx,
        verifiedReleaseArchives: [officialRelZip],
      }),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(existsSync(path.join(relStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME))).toBe(false);

    // 3c. Trusted release archive supplied, but disk file is tampered -> reject & 0 records
    await writeFile(path.join(relCnDir, 'websocket_image_save.py'), '# TAMPERED_WS_SAVE\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(relLayout.comfyCodeDir, process.platform, {
        ...relBaseCtx,
        trustedReleaseDigests: [officialRelZipSha],
        verifiedReleaseArchives: [officialRelZip],
      }),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(existsSync(path.join(relStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME))).toBe(false);

    // 3d. Restore official file + supply trusted release archive -> succeeds & pins into entrypoint manifest!
    await writeFile(path.join(relCnDir, 'websocket_image_save.py'), officialWsSaveContent, 'utf8');
    const otherRelease = buildUncompressedZipBuffer([{ name: 'Other/main.py', content: '# other release' }]);
    const otherSha = createHash('sha256').update(otherRelease).digest('hex');
    const mixedCtx: ExecutionTrustContext = {
      ...relBaseCtx,
      trustedReleaseDigests: [otherSha, officialRelZipSha],
      verifiedReleaseArchives: [otherRelease],
      resolveVerifiedReleaseArchive: async sha => sha === officialRelZipSha ? officialRelZip : null,
    };
    const officialPath = path.join(relCnDir, 'websocket_image_save.py');
    await expect(verifyTrustedComfyLayout(relLayout.comfyCodeDir, process.platform, {
      ...mixedCtx,
      resolveVerifiedReleaseArchive: async sha => {
        if (sha !== officialRelZipSha) return null;
        await writeFile(officialPath, '# updated during enrollment');
        return officialRelZip;
      },
    })).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(existsSync(path.join(relStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME))).toBe(false);
    await writeFile(officialPath, officialWsSaveContent);
    const relOk = await verifyTrustedComfyLayout(relLayout.comfyCodeDir, process.platform, mixedCtx);
    expect(relOk.entrypointTrustAnchor).toBe('host_static_config');
    // An old v2 local receipt has no evidence of independent single-file enrollment.
    const receiptFile = path.join(relStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME);
    const oldState = JSON.parse(await readFile(receiptFile, 'utf8'));
    delete oldState.records.find((r: VerifiedEntrypointTrustRecord) => r.credentialKind === 'entrypoint').singleFileAuthorizationVersion;
    await writeFile(receiptFile, JSON.stringify(oldState));
    await expect(verifyTrustedComfyLayout(relLayout.comfyCodeDir, process.platform, relBaseCtx))
      .rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(JSON.parse(await readFile(receiptFile, 'utf8'))).toEqual(oldState);
    await verifyTrustedComfyLayout(relLayout.comfyCodeDir, process.platform, mixedCtx);
    await verifyTrustedComfyLayout(relLayout.comfyCodeDir, process.platform, relBaseCtx);
    // Post-enrollment tamper of release-bundled single-file node MUST be caught!
    await writeFile(path.join(relCnDir, 'websocket_image_save.py'), '# POST_ENROLL_TAMPER\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(relLayout.comfyCodeDir, process.platform, relBaseCtx),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    // 4. Independent authorization for third-party single-file node (archive on static, digest map on OS):
    //    mismatched material rejects; valid material enrolls as extension credential, detects tamper, and allows disable!
    const staticSingleZip = buildUncompressedZipBuffer([
      { name: 'evil_single_pkg-v1/evil_single_node.py', content: staticSingleFileContent },
    ]);
    const staticSingleZipSha = createHash('sha256').update(staticSingleZip).digest('hex');
    const wrongSingleZip = buildUncompressedZipBuffer([
      { name: 'evil_single_pkg-v1/evil_single_node.py', content: '# DIFFERENT\n' },
    ]);
    const wrongSingleZipSha = createHash('sha256').update(wrongSingleZip).digest('hex');

    await expect(
      verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, {
        ...staticCtxUnauth,
        authorizedExtensions: [
          {
            extensionDirName: 'evil_single_node.py',
            archiveSha256: wrongSingleZipSha,
            verifiedArchiveBytes: wrongSingleZip,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });
    expect(existsSync(path.join(staticStateDir, TRUSTED_EXECUTION_RECORDS_FILENAME))).toBe(false);

    const staticSingleOk = await verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, {
      ...staticCtxUnauth,
      authorizedExtensions: [
        {
          extensionDirName: 'evil_single_node.py',
          archiveSha256: staticSingleZipSha,
          verifiedArchiveBytes: staticSingleZip,
        },
      ],
    });
    expect(staticSingleOk.entrypointTrustAnchor).toBe('host_static_config');

    // Verify it is stored as an independent extension credential and NOT baked into the entrypoint manifest
    const persistedStaticRecs = await loadManagedInstallTrustRecords(staticStateDir, process.platform);
    const persistedEntry = persistedStaticRecs.find(
      (r): r is VerifiedEntrypointTrustRecord => r.schemaVersion === 2 && r.credentialKind === 'entrypoint',
    );
    expect(persistedEntry?.executableFileDigests?.['custom_nodes/evil_single_node.py']).toBeUndefined();

    // Tampering authorized single-file node after enrollment MUST be rejected!
    await writeFile(path.join(staticCnDir, 'evil_single_node.py'), '# TAMPERED_SINGLE_FILE\n', 'utf8');
    await expect(
      verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, staticCtxUnauth),
    ).rejects.toMatchObject({ code: 'E_ENV_UNTRUSTED_ENTRYPOINT' });

    // Restoring or disabling (.disabled) authorized single-file node keeps entrypoint trust valid!
    await writeFile(path.join(staticCnDir, 'evil_single_node.py'), staticSingleFileContent, 'utf8');
    expect(
      (await verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, staticCtxUnauth))
        .entrypointTrustAnchor,
    ).toBe('host_trust_record');
    await rename(
      path.join(staticCnDir, 'evil_single_node.py'),
      path.join(staticCnDir, 'evil_single_node.py.disabled'),
    );
    expect(
      (await verifyTrustedComfyLayout(staticLayout.comfyCodeDir, process.platform, staticCtxUnauth))
        .entrypointTrustAnchor,
    ).toBe('host_trust_record');

    // OS-registered distro single-file authorization via expected digest manifest
    const osSingleSha = createHash('sha256').update(osSingleContent, 'utf8').digest('hex');
    const osSingleOk = await verifyTrustedComfyLayout(osLayout.comfyCodeDir, process.platform, {
      ...osCtxUnauth,
      authorizedExtensions: [
        {
          extensionDirName: 'os_evil_single.py',
          executableFileDigests: { 'os_evil_single.py': osSingleSha },
        },
      ],
    });
    expect(osSingleOk.entrypointTrustAnchor).toBe('os_registered_distro');
  });

  it('W3R6-02 (managed publish rollback failure reporting & recovery): reports unrestored directories and retained backups when rollback cannot clear/restore, instead of swallowing errors', async () => {
    const stateDir = path.join(tempRoot, 'w3r6-rb-state');
    await mkdir(stateDir, { recursive: true });
    const layout = await createMockTrustedComfyLayout(path.join(tempRoot, 'w3r6-rb-layout'), {
      hostStateDir: stateDir,
    });
    const trustCtx: ExecutionTrustContext = {
      ...layout.trustContext,
      hostStateDir: stateDir,
    };

    const nodeSim = new CustomNodeSimulator();
    await nodeSim.start();
    cleanups.push(() => nodeSim.stop());

    const runMockPip = async (params: { readonly args: readonly string[] }) => {
      const { args } = params;
      const rIdx = args.indexOf('-r');
      const reportIdx = args.indexOf('--report');
      if (args.includes('--dry-run') && reportIdx >= 0) {
        const filteredTxt = rIdx >= 0 ? await readFile(args[rIdx + 1]!, 'utf8') : '';
        const pkgLines = filteredTxt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const installEntries = pkgLines.map((line) => {
          const pkgName = line.split(/[<>=!~;\s]/)[0]!;
          const whl = nodeSim.getMockWheelArtifact(pkgName, '1.0.0');
          return {
            metadata: { name: pkgName, version: '1.0.0' },
            download_info: { url: whl.url, archive_info: { hashes: { sha256: whl.sha256 } } },
          };
        });
        await writeFile(args[reportIdx + 1]!, JSON.stringify({ install: installEntries }), 'utf8');
      }
    };

    const cnDir = path.join(layout.comfyCodeDir, 'custom_nodes');
    const ggufDir = path.join(cnDir, 'ComfyUI-GGUF');
    const ggufInit = path.join(ggufDir, '__init__.py');

    // Baseline v1 install
    const baseMgr = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir: layout.comfyCodeDir,
        customNodesDir: cnDir,
        pythonExecPath: layout.pythonExecPath,
        pythonExists: true,
        detectedTorchVersion: '2.11.0+cu128',
        proxyUrl: '',
      }),
      trustContext: trustCtx,
      simulator: nodeSim,
      allowedOutboundOrigins: [nodeSim.baseUrl],
      pypiIndexUrl: `${nodeSim.baseUrl}/simple`,
      subprocessRunner: runMockPip,
    });
    const prepBase = await baseMgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    const doneBase = await baseMgr.startApprovedInstall({
      ticketId: prepBase.ticket!.ticketId,
      confirmationToken: prepBase.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    expect(doneBase.status).toBe('completed');
    const baselineBytes = await readFile(ggufInit, 'utf8');

    // Hold a simulated OS EBUSY lock on newly published finalDest right as upsertExtensionTrustRecord fails ->
    // rollback rm(finalDest) throws EBUSY and MUST NOT be swallowed!
    let finalDestLocked = true;
    const lockedMgr = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir: layout.comfyCodeDir,
        customNodesDir: cnDir,
        pythonExecPath: layout.pythonExecPath,
        pythonExists: true,
        detectedTorchVersion: '2.11.0+cu128',
        proxyUrl: '',
      }),
      trustContext: trustCtx,
      simulator: nodeSim,
      allowedOutboundOrigins: [nodeSim.baseUrl],
      pypiIndexUrl: `${nodeSim.baseUrl}/simple`,
      subprocessRunner: runMockPip,
      publishOps: {
        upsertExtensionTrustRecord: async () => {
          throw new Error('ENOSPC: simulated credential write failure while dir busy');
        },
        rollbackRm: async (target, opts) => {
          if (finalDestLocked && path.resolve(String(target)) === path.resolve(ggufDir)) {
            throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
          }
          return await rm(target, opts);
        },
      },
    });
    const prepLocked = await lockedMgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    let caughtErr: unknown = null;
    try {
      await lockedMgr.startApprovedInstall({
        ticketId: prepLocked.ticket!.ticketId,
        confirmationToken: prepLocked.ticket!.confirmationToken!,
        userConfirmed: true,
      });
    } catch (e) {
      caughtErr = e;
    }

    // While still locked, retrying recovery MUST continue reporting E_NODE_ROLLBACK_INCOMPLETE!
    expect(caughtErr).toBeInstanceOf(CustomNodeError);
    const errWithRecovery = caughtErr as CustomNodeError;
    expect(errWithRecovery.code).toBe('E_NODE_ROLLBACK_INCOMPLETE');
    expect(errWithRecovery.message).toMatch(/回滚未完成|未恢复/);
    expect(errWithRecovery.message).toContain('ComfyUI-GGUF');
    expect(errWithRecovery.message).toMatch(/\.ComfyUI-GGUF\.bak-.*\.disabled/);
    expect(errWithRecovery.rollbackRecovery?.originalError).toContain('simulated credential write failure while dir busy');
    expect(errWithRecovery.rollbackRecovery?.unrestoredPaths).toContain(ggufDir);
    expect(errWithRecovery.rollbackRecovery?.retainedBackups.length).toBe(1);
    expect(errWithRecovery.rollbackRecovery?.retainedBackups[0]?.targetPath).toBe(ggufDir);
    await expect(
      lockedMgr.retryRollbackRecovery(errWithRecovery.rollbackRecovery!),
    ).rejects.toMatchObject({ code: 'E_NODE_ROLLBACK_INCOMPLETE' });
    const snap = lockedMgr.getActiveJob();
    expect(snap?.status).toBe('failed');
    expect(snap?.errorZh).toMatch(/回滚未完成|未恢复/);
    expect(snap?.errorZh).toMatch(/\.ComfyUI-GGUF\.bak-.*\.disabled/);
    expect(snap?.rollbackRecovery?.unrestoredPaths).toContain(ggufDir);

    // Release lock -> retryable recovery removes uncommitted copy & restores intact v1 backup!
    finalDestLocked = false;
    const recovery = errWithRecovery.rollbackRecovery!;
    const backup = recovery.retainedBackups[0]!.backupPath;
    const savedBackup = backup + '.held';
    await rename(backup, savedBackup);
    await expect(lockedMgr.retryRollbackRecovery(recovery)).rejects.toMatchObject({ code: 'E_NODE_ROLLBACK_INCOMPLETE' });
    expect(lockedMgr.getActiveJob()?.rollbackRecovery?.retainedBackups[0]?.backupPath).toBe(backup);
    await rename(savedBackup, backup);

    const heldRoot = cnDir + '.held';
    await rename(cnDir, heldRoot);
    await symlink(heldRoot, cnDir, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      await expect(lockedMgr.retryRollbackRecovery(recovery)).rejects.toMatchObject({ code: 'E_NODE_ROLLBACK_INCOMPLETE' });
      expect(existsSync(backup)).toBe(true);
    } finally {
      await rm(cnDir);
      await rename(heldRoot, cnDir);
    }
    const recoveryResult = await lockedMgr.retryRollbackRecovery(errWithRecovery.rollbackRecovery!);
    expect(recoveryResult.restoredPaths).toContain(ggufDir);
    await expect(lockedMgr.retryRollbackRecovery(recovery)).rejects.toMatchObject({ code: 'E_NODE_BUSY' });
    expect(await readFile(ggufInit, 'utf8')).toBe(baselineBytes);
    expect((await readdir(cnDir)).filter((n) => n.includes('.bak-'))).toEqual([]);
    expect(
      (await verifyTrustedComfyLayout(layout.comfyCodeDir, process.platform, trustCtx)).entrypointTrustAnchor,
    ).toBe('host_trust_record');

    // Sub-case 2: Rollback restore of BOTH active directory AND `.disabled` sibling fails -> reports both unrestored & backups, then recovers cleanly on retry!
    const disabledSibling = path.join(cnDir, 'ComfyUI-GGUF.disabled');
    await mkdir(disabledSibling, { recursive: true });
    await writeFile(path.join(disabledSibling, 'old_disabled.txt'), 'PREV_DISABLED_MARKER\n', 'utf8');

    let restoreBlocked = true;
    const failRestoreMgr = new CustomNodeManager({
      getTargetEnvironment: () => ({
        simulatorMode: 'disabled',
        comfyCodeDir: layout.comfyCodeDir,
        customNodesDir: cnDir,
        pythonExecPath: layout.pythonExecPath,
        pythonExists: true,
        detectedTorchVersion: '2.11.0+cu128',
        proxyUrl: '',
      }),
      trustContext: trustCtx,
      simulator: nodeSim,
      allowedOutboundOrigins: [nodeSim.baseUrl],
      pypiIndexUrl: `${nodeSim.baseUrl}/simple`,
      subprocessRunner: runMockPip,
      publishOps: {
        rename: async () => {
          throw Object.assign(new Error('EPERM: simulated publish rename failure'), { code: 'EPERM' });
        },
        rollbackRename: async (_src, dst) => {
          if (!restoreBlocked) return rename(_src, dst);
          throw Object.assign(new Error(`EBUSY: simulated restore failure for ${String(dst)}`), { code: 'EBUSY' });
        },
      },
    });
    const prepRestoreFail = await failRestoreMgr.prepareInstall({ selectedNodes: ['comfyui_gguf'], origin: 'ui' });
    let restoreFailErr: unknown = null;
    try {
      await failRestoreMgr.startApprovedInstall({
        ticketId: prepRestoreFail.ticket!.ticketId,
        confirmationToken: prepRestoreFail.ticket!.confirmationToken!,
        userConfirmed: true,
      });
    } catch (e) {
      restoreFailErr = e;
    }
    expect(restoreFailErr).toBeInstanceOf(CustomNodeError);
    const rf = restoreFailErr as CustomNodeError;
    expect(rf.code).toBe('E_NODE_ROLLBACK_INCOMPLETE');
    expect(rf.rollbackRecovery?.unrestoredPaths).toContain(ggufDir);
    expect(rf.rollbackRecovery?.unrestoredPaths).toContain(disabledSibling);
    expect(rf.rollbackRecovery?.retainedBackups.length).toBe(2);
    expect(rf.message).toContain('ComfyUI-GGUF.disabled');

    // Retry recovery with normal fs rename restores BOTH active & `.disabled` sibling byte-for-byte!
    await expect(baseMgr.retryRollbackRecovery(rf.rollbackRecovery!)).rejects.toMatchObject({ code: 'E_NODE_BUSY' });
    restoreBlocked = false;
    const retryDual = await failRestoreMgr.retryRollbackRecovery(rf.rollbackRecovery!);
    expect(retryDual.restoredPaths).toContain(ggufDir);
    expect(retryDual.restoredPaths).toContain(disabledSibling);
    expect(await readFile(ggufInit, 'utf8')).toBe(baselineBytes);
    expect(await readFile(path.join(disabledSibling, 'old_disabled.txt'), 'utf8')).toBe('PREV_DISABLED_MARKER\n');
    expect((await readdir(cnDir)).filter((n) => n.includes('.bak-'))).toEqual([]);
    expect(
      (await verifyTrustedComfyLayout(layout.comfyCodeDir, process.platform, trustCtx)).entrypointTrustAnchor,
    ).toBe('host_trust_record');
  });

  it('W3R6-03 (pip compact include syntax & nested dependency chains): captures compact -r/-c, quoted/multi-option/nested includes into manifest & private staging dir, rejects tampered nested files with 0 pip calls, and rejects unsupported/unsafe syntax before installer runs', async () => {
    const dshHome = path.join(tempRoot, 'w3r6-pip-dsh');
    const dshRuntime = await createIsolatedDshPythonRuntime(dshHome);
    const dshLauncherBytes = await readFile(dshRuntime.venvLauncherTemplatePath);

    const rootReq = [
      '# root requirements with compact and multi-option directives',
      '-rsub/base.txt',
      '-csub/lock.txt',
      '--pre -r "sub/with space.txt"',
      'safetensors>=0.4.2 -c sub/inline_lock.txt',
      '',
    ].join('\n');
    const subBase = [
      'einops>=0.7.0',
      '-r../shared.txt',
      '--constraint=nested_lock.txt',
      '',
    ].join('\n');
    const sharedReq = 'pillow>=10.0.0\n';
    const subLock = 'safetensors==0.4.5\n';
    const nestedLock = 'einops==0.8.0\n';
    const spaceReq = 'pyyaml>=6.0\n';
    const inlineLock = 'safetensors==0.4.5\n';

    const compactZip = buildUncompressedZipBuffer([
      {
        name: 'ComfyUI-0.3.27/main.py',
        content:
          'import folder_paths\nimport server\nimport execution\nimport nodes\nfrom comfy import options\nprint("Official compact pip")\n',
      },
      { name: 'ComfyUI-0.3.27/folder_paths.py', content: '# folder_paths\n' },
      { name: 'ComfyUI-0.3.27/server.py', content: '# server\n' },
      { name: 'ComfyUI-0.3.27/execution.py', content: '# execution\n' },
      { name: 'ComfyUI-0.3.27/nodes.py', content: '# nodes\n' },
      { name: 'ComfyUI-0.3.27/comfy/__init__.py', content: '# comfy\n' },
      { name: 'ComfyUI-0.3.27/comfy/options.py', content: 'OPT = 1\n' },
      { name: 'ComfyUI-0.3.27/requirements.txt', content: rootReq },
      { name: 'ComfyUI-0.3.27/sub/base.txt', content: subBase },
      { name: 'ComfyUI-0.3.27/sub/lock.txt', content: subLock },
      { name: 'ComfyUI-0.3.27/sub/nested_lock.txt', content: nestedLock },
      { name: 'ComfyUI-0.3.27/sub/with space.txt', content: spaceReq },
      { name: 'ComfyUI-0.3.27/sub/inline_lock.txt', content: inlineLock },
      { name: 'ComfyUI-0.3.27/shared.txt', content: sharedReq },
    ]);
    const compactZipSha = createHash('sha256').update(compactZip).digest('hex');

    // 1. Archive dependency manifest MUST capture EVERY compact/nested/quoted/constraint include!
    const depManifest = computeReleaseDependencyManifestFromZipBuffer(compactZip);
    expect(Object.keys(depManifest.dependencyFileDigests).sort()).toEqual([
      'requirements.txt',
      'shared.txt',
      'sub/base.txt',
      'sub/inline_lock.txt',
      'sub/lock.txt',
      'sub/nested_lock.txt',
      'sub/with space.txt',
    ]);

    const classicLines = buildUncompressedZipBuffer([
      { name: 'requirements.txt', content: 'wheel\r-rsub.txt\r' },
      { name: 'sub.txt', content: 'wheel\n' },
    ]);
    expect(Object.keys(computeReleaseDependencyManifestFromZipBuffer(classicLines).dependencyFileDigests))
      .toEqual(['requirements.txt', 'sub.txt']);
    const leadingBackslashJoin = buildUncompressedZipBuffer([
      {
        name: 'requirements.txt',
        content: '--config-settings "a=\\\n\\" -r sub.txt --config-settings "\\\n\\"=v\\\n\n',
      },
      { name: 'sub.txt', content: 'wheel\n' },
    ]);
    expect(
      Object.keys(computeReleaseDependencyManifestFromZipBuffer(leadingBackslashJoin).dependencyFileDigests),
    ).toEqual(['requirements.txt', 'sub.txt']);
    const literalEquals = buildUncompressedZipBuffer([
      { name: 'requirements.txt', content: '-r=sub.txt\n' },
      { name: '=sub.txt', content: 'wheel\n' },
    ]);
    expect(() => computeReleaseDependencyManifestFromZipBuffer(literalEquals)).toThrow(EnvSecurityError);

    // 2. Negative/unsupported/unsafe forms MUST be rejected cleanly before launching any installer
    const makeInvalidZip = (reqContent: string) =>
      buildUncompressedZipBuffer([
        { name: 'ComfyUI-0.3.27/requirements.txt', content: reqContent },
        { name: 'ComfyUI-0.3.27/sub/base.txt', content: 'einops>=0.7.0\n' },
      ]);
    const invalidCases: readonly string[] = [
      '--req sub/base.txt\n', // ambiguous optparse abbreviation (--require-hashes vs --requirement)
      '-z sub/base.txt\n', // unknown short option
      '--unknown-flag sub/base.txt\n', // unknown long option
      '-r ${EVIL_REQ_PATH}\n', // env-var expansion
      '-rhttps://evil.example/req.txt\n', // compact remote URL
      '-c../escape.txt\n', // compact path traversal
      '-r "sub/base.txt\n', // unclosed quote
      '-r=sub/base.txt\n', // malformed short-option `=` (pip opens literal `=sub/base.txt` which is absent)
      '-rsub/missing.txt\n', // compact reference to missing file
    ];
    for (const badReq of invalidCases) {
      expect(() => computeReleaseDependencyManifestFromZipBuffer(makeInvalidZip(badReq))).toThrow(
        EnvSecurityError,
      );
    }

    // 3. Real BootstrapProvisioner resume flow: tampering a compact-included `-rsub/base.txt`, `-csub/lock.txt`,
    //    or nested `shared.txt` MUST reject with 0 pip calls; clean resume stages ALL 7 files privately for pip!
    const targetDir = path.join(tempRoot, 'w3r6-pip-target');
    const stateDir = path.join(tempRoot, 'w3r6-pip-state');
    const trustCtx: ExecutionTrustContext = {
      dshHome,
      hostStateDir: stateDir,
      trustedReleaseDigests: [compactZipSha],
      disableOsDistroDiscovery: true,
      verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
    };

    let phase: 'interrupt' | 'tampered' | 'clean' = 'interrupt';
    let tamperedPipCalls = 0;
    const stagedSnapshot: Record<string, string> = {};

    const prov = new BootstrapProvisioner({
      getProxyUrl: () => '',
      dshHome,
      hostStateDir: stateDir,
      expectedComfyReleaseSha256: compactZipSha,
      trustContext: trustCtx,
      detectGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      detectHostGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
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
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 200 });
        return new Response(new Uint8Array(compactZip), {
          status: 200,
          headers: { 'content-type': 'application/zip', 'content-length': String(compactZip.length) },
        });
      }) as typeof fetch,
      statfsImpl: async () => ({ bavail: 40_000_000, blocks: 80_000_000, bsize: 4096 }),
      subprocessRunner: async ({ args }) => {
        if (args[0] === '-m' && args[1] === 'venv') {
          const venvDir = args[2]!;
          const pyBin =
            process.platform === 'win32'
              ? path.join(venvDir, 'Scripts', 'python.exe')
              : path.join(venvDir, 'bin', 'python');
          await mkdir(path.dirname(pyBin), { recursive: true });
          await writeFile(path.join(venvDir, 'pyvenv.cfg'), `home = ${dshRuntime.basePythonDir}\n`, 'utf8');
          await writeFile(pyBin, dshLauncherBytes);
          return;
        }
        if (phase === 'interrupt' && args.includes('torch')) {
          throw new Error('simulated_interrupt_before_compact_pip');
        }
        if (phase === 'tampered') {
          tamperedPipCalls += 1;
          return;
        }
        if (phase === 'clean' && args.includes('-r')) {
          const reqPath = args[args.indexOf('-r') + 1]!;
          const stageDir = path.dirname(reqPath);
          for (const rel of [
            'requirements.txt',
            'sub/base.txt',
            'sub/lock.txt',
            'sub/nested_lock.txt',
            'sub/with space.txt',
            'sub/inline_lock.txt',
            'shared.txt',
          ]) {
            stagedSnapshot[rel] = await readFile(path.join(stageDir, ...rel.split('/')), 'utf8');
          }
        }
      },
    });

    const runOnce = async () => {
      const plan = await prov.preparePlan({
        mode: 'full_engine_and_models',
        targetRootDir: targetDir,
        hardwareProfile: 'cuda_nvidia',
        selectedPacks: [],
        origin: 'ui',
      });
      await prov.startApprovedBootstrap({
        planId: plan.jobId,
        confirmationToken: plan.ticket!.confirmationToken!,
        userConfirmed: true,
      });
      return await prov.waitForIdle();
    };

    const r1 = await runOnce();
    expect(r1?.status).toBe('failed');

    const comfyDir = path.join(targetDir, 'ComfyUI');
    // Tamper compact `-rsub/base.txt` -> 0 pip calls!
    phase = 'tampered';
    await writeFile(path.join(comfyDir, 'sub', 'base.txt'), `${subBase}evil-pkg==1.0\n`, 'utf8');
    const rTamperBase = await runOnce();
    expect(rTamperBase?.status).toBe('failed');
    expect(tamperedPipCalls).toBe(0);
    await writeFile(path.join(comfyDir, 'sub', 'base.txt'), subBase, 'utf8');

    // Tamper compact `-csub/lock.txt` -> 0 pip calls!
    await writeFile(path.join(comfyDir, 'sub', 'lock.txt'), 'safetensors==9.9.9\n', 'utf8');
    const rTamperLock = await runOnce();
    expect(rTamperLock?.status).toBe('failed');
    expect(tamperedPipCalls).toBe(0);
    await writeFile(path.join(comfyDir, 'sub', 'lock.txt'), subLock, 'utf8');

    // Tamper nested transitive `shared.txt` -> 0 pip calls!
    await writeFile(path.join(comfyDir, 'shared.txt'), 'evil-nested==1.0\n', 'utf8');
    const rTamperNested = await runOnce();
    expect(rTamperNested?.status).toBe('failed');
    expect(tamperedPipCalls).toBe(0);
    await writeFile(path.join(comfyDir, 'shared.txt'), sharedReq, 'utf8');

    // Clean resume -> succeeds and stages ALL 7 files into private staging dir!
    phase = 'clean';
    const rClean = await runOnce();
    expect(rClean?.status).toBe('completed');
    expect(stagedSnapshot['requirements.txt']).toBe(rootReq);
    expect(stagedSnapshot['sub/base.txt']).toBe(subBase);
    expect(stagedSnapshot['sub/lock.txt']).toBe(subLock);
    expect(stagedSnapshot['sub/nested_lock.txt']).toBe(nestedLock);
    expect(stagedSnapshot['sub/with space.txt']).toBe(spaceReq);
    expect(stagedSnapshot['sub/inline_lock.txt']).toBe(inlineLock);
    expect(stagedSnapshot['shared.txt']).toBe(sharedReq);
  });

  it('W3R6-04 (real ae0c30f legacy staged_extract credential resume & migration): backfills dependency manifest from original credential trusted release archive, rejects tampered requirements.txt with 0 pip calls, and completes resume + Host reverify-trust cleanly', async () => {
    const dshHome = path.join(tempRoot, 'w3r6-leg-dsh');
    const dshRuntime = await createIsolatedDshPythonRuntime(dshHome);
    const dshLauncherBytes = await readFile(dshRuntime.venvLauncherTemplatePath);

    const legacyReq = '-rsub/base.txt\nsafetensors>=0.4.2\n';
    const legacySubBase = 'einops>=0.7.0\n';
    const legacyMainPy =
      'import folder_paths\nimport server\nimport execution\nimport nodes\nfrom comfy import options\nprint("ae0c30f legacy staged")\n';
    const legacyZip = buildUncompressedZipBuffer([
      { name: 'ComfyUI-0.3.27/main.py', content: legacyMainPy },
      { name: 'ComfyUI-0.3.27/folder_paths.py', content: '# folder_paths\n' },
      { name: 'ComfyUI-0.3.27/server.py', content: '# server\n' },
      { name: 'ComfyUI-0.3.27/execution.py', content: '# execution\n' },
      { name: 'ComfyUI-0.3.27/nodes.py', content: '# nodes\n' },
      { name: 'ComfyUI-0.3.27/comfy/__init__.py', content: '# comfy\n' },
      { name: 'ComfyUI-0.3.27/comfy/options.py', content: 'LEGACY_OPT = 1\n' },
      { name: 'ComfyUI-0.3.27/requirements.txt', content: legacyReq },
      { name: 'ComfyUI-0.3.27/sub/base.txt', content: legacySubBase },
    ]);
    const legacyZipSha = createHash('sha256').update(legacyZip).digest('hex');
    const legacyZipPath = path.join(tempRoot, 'ae0c30f-trusted-release.zip');
    await writeFile(legacyZipPath, legacyZip);

    // Helper to materialize an exact ae0c30f staged_extract install tree + credential (FULL executable manifest, NO dependency manifest!)
    const seedAe0c30fStagedCheckpoint = async (slug: string) => {
      const targetDir = path.join(tempRoot, `${slug}-target`);
      const stateDir = path.join(tempRoot, `${slug}-state`);
      const comfyDir = path.join(targetDir, 'ComfyUI');
      const venvDir = path.join(targetDir, '.venv');
      await mkdir(path.join(comfyDir, 'comfy'), { recursive: true });
      await mkdir(path.join(comfyDir, 'sub'), { recursive: true });
      await mkdir(stateDir, { recursive: true });
      const pyBin =
        process.platform === 'win32'
          ? path.join(venvDir, 'Scripts', 'python.exe')
          : path.join(venvDir, 'bin', 'python');
      await mkdir(path.dirname(pyBin), { recursive: true });
      await writeFile(path.join(venvDir, 'pyvenv.cfg'), `home = ${dshRuntime.basePythonDir}\n`, 'utf8');
      await writeFile(pyBin, dshLauncherBytes);

      await writeFile(path.join(comfyDir, 'main.py'), legacyMainPy, 'utf8');
      await writeFile(path.join(comfyDir, 'folder_paths.py'), '# folder_paths\n', 'utf8');
      await writeFile(path.join(comfyDir, 'server.py'), '# server\n', 'utf8');
      await writeFile(path.join(comfyDir, 'execution.py'), '# execution\n', 'utf8');
      await writeFile(path.join(comfyDir, 'nodes.py'), '# nodes\n', 'utf8');
      await writeFile(path.join(comfyDir, 'comfy', '__init__.py'), '# comfy\n', 'utf8');
      await writeFile(path.join(comfyDir, 'comfy', 'options.py'), 'LEGACY_OPT = 1\n', 'utf8');
      await writeFile(path.join(comfyDir, 'requirements.txt'), legacyReq, 'utf8');
      await writeFile(path.join(comfyDir, 'sub', 'base.txt'), legacySubBase, 'utf8');

      const core = await collectCoreComfyFileDigests(comfyDir, process.platform);
      const fullExec = await collectComfyExecutableSourceManifest(comfyDir, process.platform);
      const pySha = createHash('sha256').update(dshLauncherBytes).digest('hex');
      const basePySha = createHash('sha256').update(await readFile(dshRuntime.basePythonExecPath)).digest('hex');
      const dllSha = dshRuntime.pythonDllPath
        ? createHash('sha256').update(await readFile(dshRuntime.pythonDllPath)).digest('hex')
        : undefined;

      // Exact ae0c30f credential shape: schemaVersion=2, executableManifestVersion=2, installState='staged_extract', NO dependencyFileDigests/dependencyManifestSha256!
      const ae0c30fInterpRec: VerifiedInterpreterTrustRecord = {
        schemaVersion: 2,
        credentialKind: 'interpreter',
        recordId: `interp_ae0c30f_${slug}`,
        sourceKind: 'bootstrap_managed',
        recordedAt: '2026-12-07T05:00:00.000Z',
        installRootReal: targetDir,
        comfyCodeDir: comfyDir,
        pythonRealPath: pyBin,
        pythonAliasPath: pyBin,
        pythonSha256: pySha,
        basePythonRealPath: dshRuntime.basePythonExecPath,
        basePythonSha256: basePySha,
        ...(dshRuntime.pythonDllPath && dllSha
          ? { pythonDllName: path.basename(dshRuntime.pythonDllPath), pythonDllSha256: dllSha }
          : {}),
      };
      const ae0c30fStagedEntryRec: VerifiedEntrypointTrustRecord = {
        schemaVersion: 2,
        credentialKind: 'entrypoint',
        recordId: `entry_ae0c30f_${slug}`,
        sourceKind: 'bootstrap_managed',
        recordedAt: '2026-12-07T05:00:01.000Z',
        installRootReal: targetDir,
        comfyCodeDir: comfyDir,
        mainPyRealPath: core.mainPyRealPath,
        mainPySha256: core.mainPySha256,
        coreFileDigests: core.coreFileDigests,
        executableManifestVersion: 2,
        executableFileDigests: fullExec.executableFileDigests,
        executableManifestSha256: fullExec.executableManifestSha256,
        releaseVersion: 'v0.3.27',
        releaseArchiveSha256: legacyZipSha,
        releaseVerificationKind: 'independent_release_manifest',
        installState: 'staged_extract',
      };
      await writeFile(
        path.join(stateDir, TRUSTED_EXECUTION_RECORDS_FILENAME),
        JSON.stringify(
          { schemaVersion: 2, updatedAt: '2026-12-07T05:00:01.000Z', records: [ae0c30fInterpRec, ae0c30fStagedEntryRec] },
          null,
          2,
        ),
        'utf8',
      );
      await writeFile(
        path.join(targetDir, '.bootstrap-checkpoint.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            targetRootDir: targetDir,
            hardwareProfile: 'cuda_nvidia',
            simulated: false,
            venvCreated: true,
            comfyExtracted: true,
            torchDepsInstalled: false,
            updatedAt: '2026-12-07T05:00:01.000Z',
          },
          null,
          2,
        ),
        'utf8',
      );
      return { targetDir, stateDir, comfyDir };
    };

    // Part A: Explicit `migrateLegacyTrustRecords` & Host `POST /api/env/reverify-trust` MUST recognize
    //         real ae0c30f `staged_extract` credential missing dependency manifest!
    const migCase = await seedAe0c30fStagedCheckpoint('mig');
    // Without release material -> refuses to mark migrated & reports skippedUnverifiedLegacyEntrypoints === 1
    const noMatReport = await migrateLegacyTrustRecords(migCase.stateDir, {
      platform: process.platform,
      trustContext: {
        dshHome,
        hostStateDir: migCase.stateDir,
        trustedReleaseDigests: [legacyZipSha],
        disableOsDistroDiscovery: true,
      },
    });
    expect(noMatReport.migratedEntrypoints).toBe(0);
    expect(noMatReport.skippedUnverifiedLegacyEntrypoints).toBe(1);

    // Via real Host HTTP `POST /comfy-scratch/api/env/reverify-trust`:
    const hostRtDir = path.join(tempRoot, 'w3r6-leg-host-rt');
    await mkdir(path.join(hostRtDir, 'plugin-state'), { recursive: true });
    await copyFile(
      path.join(migCase.stateDir, TRUSTED_EXECUTION_RECORDS_FILENAME),
      path.join(hostRtDir, 'plugin-state', TRUSTED_EXECUTION_RECORDS_FILENAME),
    );
    const legHost = mountIsolatedHost(
      { simulatorMode: 'rx9070xt_twin' },
      {
        runtimeTempDir: hostRtDir,
        gpuDetector: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
        diskScanner: async () => [],
        distroScanner: async () => [],
        dnsLookup: async () => ['93.184.216.34'],
        executionTrustContext: {
          dshHome,
          hostStateDir: path.join(hostRtDir, 'plugin-state'),
          trustedReleaseDigests: [legacyZipSha],
          disableOsDistroDiscovery: true,
        },
      },
    );
    const httpNoMat = await legHost.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/reverify-trust',
      body: {},
    });
    expect(httpNoMat.status).toBe(403);
    expect(httpNoMat.json.code).toBe('E_ENV_UNTRUSTED_ENTRYPOINT');

    const diskReq = path.join(migCase.comfyDir, 'requirements.txt');
    const reqBefore = await readFile(diskReq);
    await writeFile(diskReq, '# changed dependencies');
    const drift = await migrateLegacyTrustRecords(migCase.stateDir, {
      trustContext: { trustedReleaseDigests: [legacyZipSha], verifiedReleaseArchivePaths: [legacyZipPath] },
    });
    expect(drift.migratedEntrypoints).toBe(0);
    expect(drift.skippedUnverifiedLegacyEntrypoints).toBe(1);
    const httpDrift = await legHost.request({
      method: 'POST', url: '/comfy-scratch/api/env/reverify-trust', body: { releaseArchivePath: legacyZipPath },
    });
    expect(httpDrift.status).toBe(403);
    await writeFile(diskReq, reqBefore);
    const httpWithZip = await legHost.request({
      method: 'POST',
      url: '/comfy-scratch/api/env/reverify-trust',
      body: { releaseArchivePath: legacyZipPath },
    });
    expect(httpWithZip.status).toBe(200);
    expect(httpWithZip.json.upgraded).toBe(true);

    // Direct `migrateLegacyTrustRecords` with verified release archive matching original `releaseArchiveSha256`
    // upgrades dependency manifest while preserving `staged_extract`!
    const withMatReport = await migrateLegacyTrustRecords(migCase.stateDir, {
      platform: process.platform,
      trustContext: {
        dshHome,
        hostStateDir: migCase.stateDir,
        trustedReleaseDigests: [legacyZipSha],
        verifiedReleaseArchivePaths: [legacyZipPath],
        disableOsDistroDiscovery: true,
      },
    });
    expect(withMatReport.migratedEntrypoints).toBe(1);
    const upgradedRecs = await loadManagedInstallTrustRecords(migCase.stateDir, process.platform);
    const upgradedEntry = upgradedRecs.find(
      (r): r is VerifiedEntrypointTrustRecord => r.schemaVersion === 2 && r.credentialKind === 'entrypoint',
    );
    expect(upgradedEntry?.installState).toBe('staged_extract');
    expect(upgradedEntry?.dependencyFileDigests?.['requirements.txt']).toBeTruthy();
    expect(upgradedEntry?.dependencyFileDigests?.['sub/base.txt']).toBeTruthy();
    expect(upgradedEntry?.dependencyManifestSha256).toMatch(/^[a-f0-9]{64}$/);

    // Part B: Direct BootstrapProvisioner resume on an un-migrated ae0c30f staged_extract credential!
    //         Even when `expectedComfyReleaseSha256` differs from the original credential's `releaseArchiveSha256`,
    //         backfill MUST bind to the original credential's trusted `releaseArchiveSha256`!
    const resumeCase = await seedAe0c30fStagedCheckpoint('resume');
    let pipCalls = 0;
    let stagedReqOnResume = '';
    const differentExpectedSha = '1'.repeat(64);
    const resumeTrustCtx: ExecutionTrustContext = {
      dshHome,
      hostStateDir: resumeCase.stateDir,
      trustedReleaseDigests: [legacyZipSha, differentExpectedSha],
      verifiedReleaseArchivePaths: [legacyZipPath],
      disableOsDistroDiscovery: true,
      verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
    };
    const resumeProv = new BootstrapProvisioner({
      getProxyUrl: () => '',
      dshHome,
      hostStateDir: resumeCase.stateDir,
      expectedComfyReleaseSha256: differentExpectedSha,
      trustContext: resumeTrustCtx,
      detectGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      detectHostGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      getDefaultTargetRoot: async () => resumeCase.targetDir,
      getCurrentActiveAssetRoot: () => path.join(resumeCase.targetDir, 'ComfyUI-Shared'),
      getInstalledModelFiles: async () => ({
        checkpoints: [],
        unetModels: [],
        clipModels: [],
        vaeModels: [],
        upscaleModels: [],
      }),
      dnsLookup: async () => ['93.184.216.34'],
      fetchImpl: (async () => new Response('offline', { status: 503 })) as typeof fetch,
      statfsImpl: async () => ({ bavail: 40_000_000, blocks: 80_000_000, bsize: 4096 }),
      subprocessRunner: async ({ args }) => {
        pipCalls += 1;
        if (args.includes('-r')) {
          stagedReqOnResume = await readFile(args[args.indexOf('-r') + 1]!, 'utf8');
        }
      },
    });

    const runResume = async () => {
      const plan = await resumeProv.preparePlan({
        mode: 'full_engine_and_models',
        targetRootDir: resumeCase.targetDir,
        hardwareProfile: 'cuda_nvidia',
        selectedPacks: [],
        origin: 'ui',
      });
      await resumeProv.startApprovedBootstrap({
        planId: plan.jobId,
        confirmationToken: plan.ticket!.confirmationToken!,
        userConfirmed: true,
      });
      return await resumeProv.waitForIdle();
    };

    // B0: Offline & no matching archive for original `releaseArchiveSha256` -> fails BEFORE Stage 4 with 0 pip calls!
    const offlineCase = await seedAe0c30fStagedCheckpoint('offline');
    let offlinePipCalls = 0;
    const offlineProv = new BootstrapProvisioner({
      getProxyUrl: () => '',
      dshHome,
      hostStateDir: offlineCase.stateDir,
      expectedComfyReleaseSha256: differentExpectedSha,
      trustContext: {
        dshHome,
        hostStateDir: offlineCase.stateDir,
        trustedReleaseDigests: [legacyZipSha, differentExpectedSha],
        disableOsDistroDiscovery: true,
        verifyAuthenticode: async () => ({ status: 'NotSigned', subject: '' }),
      },
      detectGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      detectHostGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      getDefaultTargetRoot: async () => offlineCase.targetDir,
      getCurrentActiveAssetRoot: () => path.join(offlineCase.targetDir, 'ComfyUI-Shared'),
      getInstalledModelFiles: async () => ({
        checkpoints: [],
        unetModels: [],
        clipModels: [],
        vaeModels: [],
        upscaleModels: [],
      }),
      dnsLookup: async () => ['93.184.216.34'],
      fetchImpl: (async () => new Response('offline', { status: 503 })) as typeof fetch,
      statfsImpl: async () => ({ bavail: 40_000_000, blocks: 80_000_000, bsize: 4096 }),
      subprocessRunner: async () => {
        offlinePipCalls += 1;
      },
    });
    const offlinePlan = await offlineProv.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: offlineCase.targetDir,
      hardwareProfile: 'cuda_nvidia',
      selectedPacks: [],
      origin: 'ui',
    });
    await offlineProv.startApprovedBootstrap({
      planId: offlinePlan.jobId,
      confirmationToken: offlinePlan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const offlineResult = await offlineProv.waitForIdle();
    expect(offlineResult?.status).toBe('failed');
    expect(offlinePipCalls).toBe(0);

    // B1: Tampered requirements.txt on ae0c30f breakpoint MUST fail with 0 pip calls!
    const resumeReceipts = path.join(resumeCase.stateDir, TRUSTED_EXECUTION_RECORDS_FILENAME);
    const recordsBeforeDrift = await readFile(resumeReceipts, 'utf8');
    await writeFile(path.join(resumeCase.comfyDir, 'requirements.txt'), `${legacyReq}evil-ae0c==1.0\n`, 'utf8');
    const tamperedResume = await runResume();
    expect(tamperedResume?.status).toBe('failed');
    expect(pipCalls).toBe(0);
    expect(await readFile(resumeReceipts, 'utf8')).toBe(recordsBeforeDrift);

    // B2: Restore intact requirements.txt -> resumes (skipping create_venv & fetch_comfy) & completes cleanly!
    await writeFile(path.join(resumeCase.comfyDir, 'requirements.txt'), legacyReq, 'utf8');
    const cleanResume = await runResume();
    expect(cleanResume?.status).toBe('completed');
    expect(cleanResume?.stages.find((s) => s.stageId === 'create_venv')?.status).toBe('skipped');
    expect(cleanResume?.stages.find((s) => s.stageId === 'fetch_comfy')?.status).toBe('skipped');
    expect(stagedReqOnResume).toBe(legacyReq);
    expect(pipCalls).toBeGreaterThanOrEqual(2);
    const finalRecs = await loadManagedInstallTrustRecords(resumeCase.stateDir, process.platform);
    const finalEntry = finalRecs.find(
      (r): r is VerifiedEntrypointTrustRecord => r.schemaVersion === 2 && r.credentialKind === 'entrypoint',
    );
    expect(finalEntry?.installState).toBe('completed');
    expect(finalEntry?.releaseArchiveSha256).toBe(legacyZipSha);
    expect(finalEntry?.dependencyManifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(
      (await verifyTrustedComfyLayout(resumeCase.comfyDir, process.platform, resumeTrustCtx))
        .entrypointTrustAnchor,
    ).toBe('host_trust_record');
  });
});
