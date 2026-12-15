import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BootstrapProvisioner,
  createHostRuntime,
  createHostSettingsReader,
  detectLocalGpuHardware,
  isValidRealVenvPythonExecutable,
  parseNvidiaSmiGpuOutput,
  parseWindowsVideoControllerJson,
  resolveDshBundledPython312,
  scanMergedModelsCatalog,
} from '../src/host/index.js';
import {
  BootstrapSimulator,
  buildUncompressedZipBuffer,
  createValidSafetensorsBuffer,
} from '../src/simulator/index.js';
import {
  buildSyntheticPeBinary,
  createIsolatedDshPythonRuntime,
} from './helpers/trusted-comfy-fixture.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe('T019: Simulator-to-Real Bootstrap Auto-Heal, DSH Python 3.12 Discovery & Hybrid Laptop GPU Wake', () => {
  it('rejects simulator stubs & WindowsApps aliases in isValidRealVenvPythonExecutable and auto-heals simulator-polluted directories during real bootstrap', async () => {
    const root = await makeTempDir('t019-autoheal-');
    const targetDir = path.join(root, 'DSH-ComfyUI');

    // 1. Direct binary header & WindowsApps alias guard checks
    const simPyPath = path.join(root, 'sim_python.exe');
    await writeFile(simPyPath, '#!/usr/bin/env python3\n', 'utf8');
    expect(await isValidRealVenvPythonExecutable(simPyPath, 'win32')).toBe(false);
    expect(await isValidRealVenvPythonExecutable(simPyPath, 'linux')).toBe(false);

    const winStoreAlias =
      'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe';
    expect(await isValidRealVenvPythonExecutable(winStoreAlias, 'win32')).toBe(false);

    const validPePy = path.join(root, 'real_python.exe');
    const peBuf = buildSyntheticPeBinary({
      importDlls: ['VERSION.dll', 'KERNEL32.dll'],
      utf16Markers: ['Python Software Foundation', 'pyvenv.cfg'],
    });
    await writeFile(validPePy, peBuf);
    expect(await isValidRealVenvPythonExecutable(validPePy, 'win32')).toBe(true);
    // Raw 2-byte MZ dummy stub must NOT pass!
    const rawMzDummy = path.join(root, 'raw_mz_dummy.exe');
    await writeFile(rawMzDummy, Buffer.concat([Buffer.from([0x4d, 0x5a, 0x90, 0x00]), Buffer.alloc(64)]));
    expect(await isValidRealVenvPythonExecutable(rawMzDummy, 'win32')).toBe(false);

    // 2. First run: simulated bootstrap writes stub .venv, stub ComfyUI/main.py, stub .safetensors & checkpoint
    const bootSim = new BootstrapSimulator({ stepDelayMs: 5 });
    await bootSim.start();
    cleanups.push(() => bootSim.stop());

    let simActivatedFlag: boolean | undefined;
    const simProvisioner = new BootstrapProvisioner({
      simulator: bootSim,
      getProxyUrl: () => '',
      detectGpu: async () =>
        parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      getDefaultTargetRoot: async () => targetDir,
      getCurrentActiveAssetRoot: () => path.join(targetDir, 'ComfyUI-Shared'),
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
      onActivateProvisionedEnv: async (info) => {
        simActivatedFlag = info.simulated;
      },
      statfsImpl: async () => ({
        bavail: Math.floor((120 * 1024 * 1024 * 1024) / 4096),
        blocks: Math.floor((500 * 1024 * 1024 * 1024) / 4096),
        bsize: 4096,
      }),
    });

    const simPlan = await simProvisioner.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    await simProvisioner.startApprovedBootstrap({
      planId: simPlan.jobId,
      confirmationToken: simPlan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const simDone = await simProvisioner.waitForIdle();
    expect(simDone?.status).toBe('completed');
    expect(simActivatedFlag).toBe(true);

    // Verify simulator stubs are on disk before real deployment runs
    const stubUltraSharp = path.join(
      targetDir,
      'ComfyUI-Shared',
      'models',
      'upscale_models',
      '4x-UltraSharp.safetensors',
    );
    expect((await readFile(stubUltraSharp)).length).toBeLessThan(2048);

    // 3. Second run: REAL bootstrap (`simulator: undefined`) onto the EXACT SAME `targetDir`!
    const isolatedDshHome = path.join(root, 'isolated-dsh-home');
    const isolatedHostStateDir = path.join(root, 'isolated-host-state');
    const dshRuntime = await createIsolatedDshPythonRuntime(isolatedDshHome);
    const dshLauncherBytes = await readFile(dshRuntime.venvLauncherTemplatePath);

    const realComfyZip = buildUncompressedZipBuffer([
      {
        name: 'ComfyUI-0.3.27/main.py',
        content:
          '# Real ComfyUI production entrypoint\nimport folder_paths\nimport server\nimport execution\nimport nodes\nprint("Real ComfyUI")\n'.repeat(
            12,
          ),
      },
      { name: 'ComfyUI-0.3.27/folder_paths.py', content: '# folder_paths\n' },
      { name: 'ComfyUI-0.3.27/server.py', content: '# server\n' },
      { name: 'ComfyUI-0.3.27/execution.py', content: '# execution\n' },
      { name: 'ComfyUI-0.3.27/nodes.py', content: '# nodes\n' },
      { name: 'ComfyUI-0.3.27/comfy/__init__.py', content: '# comfy\n' },
      {
        name: 'ComfyUI-0.3.27/requirements.txt',
        content: 'safetensors>=0.4.2\n',
      },
    ]);
    const realWeightPayload = createValidSafetensorsBuffer({
      metadata: { real_artifact: 'verified_weight', format: 'pt' },
      tensorByteLength: 2048,
    }).buffer;

    const spawnedCommands: Array<{ command: string; args: readonly string[] }> = [];
    let realActivatedInfo = null as {
      comfyCodeDir: string;
      pythonExecPath: string;
      hardwareProfile: string;
      simulated?: boolean;
    } | null;

    const realComfyZipSha256 = createHash('sha256').update(realComfyZip).digest('hex');
    const realProvisioner = new BootstrapProvisioner({
      getProxyUrl: () => '',
      dshHome: isolatedDshHome,
      hostStateDir: isolatedHostStateDir,
      expectedComfyReleaseSha256: realComfyZipSha256,
      trustContext: {
        dshHome: isolatedDshHome,
        hostStateDir: isolatedHostStateDir,
        disableOsDistroDiscovery: true,
      },
      // Simulate sandbox catalog having AMD RX 9070 XT selected while real physical host GPU is NVIDIA RTX 5070!
      detectGpu: async () =>
        parseWindowsVideoControllerJson(
          JSON.stringify([{ Name: 'AMD Radeon RX 9070 XT', AdapterRAM: 4293918720 }]),
        )!,
      detectHostGpu: async () =>
        parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
      getDefaultTargetRoot: async () => targetDir,
      getCurrentActiveAssetRoot: () => path.join(targetDir, 'ComfyUI-Shared'),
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
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === 'HEAD') {
          return new Response(null, { status: 200 });
        }
        if (urlStr.endsWith('.zip')) {
          return new Response(new Uint8Array(realComfyZip), {
            status: 200,
            headers: {
              'content-type': 'application/zip',
              'content-length': String(realComfyZip.length),
            },
          });
        }
        return new Response(new Uint8Array(realWeightPayload), {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(realWeightPayload.length),
            etag: '"real-weight-etag"',
          },
        });
      }) as typeof fetch,
      subprocessRunner: async ({ command, args, onLine }) => {
        spawnedCommands.push({ command, args });
        if (args[0] === '-m' && args[1] === 'venv') {
          const venvDir = args[2]!;
          const pyBin =
            process.platform === 'win32'
              ? path.join(venvDir, 'Scripts', 'python.exe')
              : path.join(venvDir, 'bin', 'python');
          await mkdir(path.dirname(pyBin), { recursive: true });
          await writeFile(
            path.join(venvDir, 'pyvenv.cfg'),
            `home = ${dshRuntime.basePythonDir}\nversion = 3.12.10\n`,
            'utf8',
          );
          await writeFile(pyBin, dshLauncherBytes);
          onLine('Created real isolated .venv');
          return;
        }
        if (args.includes('torch')) {
          const siteTorch =
            process.platform === 'win32'
              ? path.join(targetDir, '.venv', 'Lib', 'site-packages', 'torch')
              : path.join(targetDir, '.venv', 'lib', 'python3.12', 'site-packages', 'torch');
          await mkdir(siteTorch, { recursive: true });
          await writeFile(path.join(siteTorch, '__init__.py'), '# real torch package\n', 'utf8');
          await writeFile(
            path.join(siteTorch, 'version.py'),
            "__version__ = '2.11.0+cu128'\ncuda = '12.8'\nhip = None\n",
            'utf8',
          );
          onLine('Installed real torch+cu128');
          return;
        }
        if (args[0] === '-c') {
          // The isolated fixture emits PE on Windows and ELF on POSIX. Neither may be a simulator stub.
          expect(await isValidRealVenvPythonExecutable(command, process.platform)).toBe(true);
          expect(await readFile(command)).toEqual(dshLauncherBytes);
          onLine('PyTorch: 2.11.0+cu128 GPU_Available: True');
        }
      },
      onActivateProvisionedEnv: async (info) => {
        realActivatedInfo = info;
      },
      statfsImpl: async () => ({
        bavail: Math.floor((120 * 1024 * 1024 * 1024) / 4096),
        blocks: Math.floor((500 * 1024 * 1024 * 1024) / 4096),
        bsize: 4096,
      }),
    });

    const realPlan = await realProvisioner.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      selectedPacks: ['essential_upscale_vae_kit'],
    });
    // Must pick physical host NVIDIA GPU (`cuda_nvidia`), invalidate simulator checkpoint, and schedule all 3 real pack files!
    expect(realPlan.ticket?.effectiveHardwareProfile).toBe('cuda_nvidia');
    expect(realPlan.ticket?.gpuModelName).toContain('RTX 5070');
    expect(realPlan.ticket?.engineEstimatedBytes).toBeGreaterThan(0);
    expect(realPlan.ticket?.deduplicatedFilesCount).toBe(3);
    expect(realPlan.resumableCheckpointExists).toBe(false);

    await realProvisioner.startApprovedBootstrap({
      planId: realPlan.jobId,
      confirmationToken: realPlan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const realDone = await realProvisioner.waitForIdle();
    expect(realDone?.status).toBe('completed');
    expect(realDone?.overallPercent).toBe(100);
    expect(realDone?.logTail.some((l) => l.includes('自动清理'))).toBe(true);
    expect(spawnedCommands.some((c) => c.args[0] === '-m' && c.args[1] === 'venv')).toBe(true);
    expect(spawnedCommands.some((c) => c.args.includes('torch'))).toBe(true);
    expect(spawnedCommands.some((c) => c.args[0] === '-c')).toBe(true);
    expect(realActivatedInfo?.simulated).toBe(false);
    expect(realActivatedInfo?.hardwareProfile).toBe('cuda_nvidia');

    const healedMainPy = await readFile(path.join(targetDir, 'ComfyUI', 'main.py'), 'utf8');
    expect(healedMainPy).toContain('Real ComfyUI production entrypoint');
    const healedWeight = await readFile(stubUltraSharp);
    expect(healedWeight.equals(realWeightPayload)).toBe(true);
  });

  it('discovers bundled Python 3.12 in both DSH NEXT and official dsh-desktop runtime folders and wakes hybrid laptop GPUs cleanly', async () => {
    const root = await makeTempDir('t019-dsh-py-gpu-');

    // 1. Official `dsh-desktop` uses `dsh-primary-runtime` (whereas DSH NEXT uses `dsh-next-primary-runtime`)
    const officialDshHome = path.join(root, '.dsh-official');
    const officialPy = path.join(
      officialDshHome,
      'dsh-runtimes',
      'dsh-primary-runtime',
      'dependencies',
      'python',
      'python.exe',
    );
    await mkdir(path.dirname(officialPy), { recursive: true });
    await writeFile(officialPy, Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
    expect(resolveDshBundledPython312(officialDshHome)).toBe(officialPy);

    // 2. Hybrid Optimus laptop D3cold wake (`> 2000ms` budget required)
    const observedTimeouts: Array<{ cmd: string; timeoutMs: number }> = [];
    const wokenGpu = await detectLocalGpuHardware({
      platform: 'win32',
      execRunner: async (cmd, _args, timeoutMs) => {
        observedTimeouts.push({ cmd, timeoutMs });
        // Enforce that caller grants >= 6000ms so a 2500ms laptop dGPU wake is never prematurely killed!
        if (timeoutMs < 5_000) {
          return null;
        }
        if (cmd === 'nvidia-smi') {
          return 'NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0\r\n';
        }
        return null;
      },
    });
    expect(observedTimeouts[0]?.timeoutMs).toBeGreaterThanOrEqual(6_000);
    expect(wokenGpu.vendor).toBe('nvidia');
    expect(wokenGpu.modelName).toBe('NVIDIA GeForce RTX 5070 Laptop GPU');
    expect(wokenGpu.isBlackwellSm120).toBe(true);
    expect(wokenGpu.canBootstrapLocal).toBe(true);
    expect(wokenGpu.limitationReasonZh).toBeUndefined();

    // 3. WMI uint32 ceiling fallback accurately distinguishes desktop & laptop NVIDIA VRAM tiers
    const rtx4090Fallback = parseWindowsVideoControllerJson(
      JSON.stringify([
        { Name: 'Intel(R) UHD Graphics', AdapterRAM: 2147479552 },
        { Name: 'NVIDIA GeForce RTX 4090', AdapterRAM: 4293918720 },
      ]),
    )!;
    expect(rtx4090Fallback.vramTotalBytes).toBe(24 * 1024 * 1024 * 1024);

    const rtx5070LaptopFallback = parseWindowsVideoControllerJson(
      JSON.stringify([
        { Name: 'Todesk Virtual Display Adapter', AdapterRAM: null },
        { Name: 'Intel(R) UHD Graphics', AdapterRAM: 2147479552 },
        { Name: 'NVIDIA GeForce RTX 5070 Laptop GPU', AdapterRAM: 4293918720 },
      ]),
    )!;
    expect(rtx5070LaptopFallback.vendor).toBe('nvidia');
    expect(rtx5070LaptopFallback.isBlackwellSm120).toBe(true);
    expect(rtx5070LaptopFallback.vramTotalBytes).toBe(8 * 1024 * 1024 * 1024);
    expect(rtx5070LaptopFallback.canBootstrapLocal).toBe(true);

    // 4. Simulated bootstrap inside createHostRuntime MUST NEVER flip simulatorMode to 'disabled'!
    const bootSim = new BootstrapSimulator({ stepDelayMs: 5 });
    await bootSim.start();
    cleanups.push(() => bootSim.stop());

    const overrides: Array<Record<string, unknown>> = [];
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: path.join(root, 'shared'),
    });
    const runtime = createHostRuntime(settings, {
      runtimeTempDir: path.join(root, 'rt'),
      bootstrapSimulator: bootSim,
      gpuDetector: async () => wokenGpu,
    });
    cleanups.push(() => runtime.dispose());
    (
      runtime.bootstrapProvisioner as unknown as {
        __bindRuntimeOverrides: (cb: (patch: Record<string, unknown>) => Promise<void>) => void;
      }
    ).__bindRuntimeOverrides(async (patch) => {
      overrides.push({ ...patch });
    });

    const simTarget = path.join(root, 'sim-only-target');
    const plan = await runtime.bootstrapProvisioner.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: simTarget,
      selectedPacks: [],
    });
    await runtime.bootstrapProvisioner.startApprovedBootstrap({
      planId: plan.jobId,
      confirmationToken: plan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const finished = await runtime.bootstrapProvisioner.waitForIdle();
    expect(finished?.status).toBe('completed');
    expect(overrides.length).toBe(0);
  });
});
