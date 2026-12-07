import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { auditImplicitComfyExtraModelPathsYaml } from '../src/host/distro-detector.js';
import {
  BootstrapProvisioner,
  inspectSimulatorComfyDirOwnership,
  inspectSimulatorVenvDirOwnership,
  parseExtraModelPathsYaml,
  parseNvidiaSmiGpuOutput,
  prepareComfyLaunchSpec,
  ProcessManager,
  resolveDistroLayout,
} from '../src/host/index.js';
import { createMockTrustedComfyLayout } from './helpers/trusted-comfy-fixture.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function runRealBootstrap(
  targetDir: string,
  options?: {
    readonly autoHealReadFile?: (filePath: string) => Promise<Buffer>;
  },
) {
  const provisioner = new BootstrapProvisioner({
    getProxyUrl: () => '',
    detectGpu: async () =>
      parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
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
    ...(options?.autoHealReadFile ? { autoHealReadFile: options.autoHealReadFile } : {}),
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

function venvPaths(targetDir: string) {
  const pyPath =
    process.platform === 'win32'
      ? path.join(targetDir, '.venv', 'Scripts', 'python.exe')
      : path.join(targetDir, '.venv', 'bin', 'python');
  const torchVersionPath =
    process.platform === 'win32'
      ? path.join(targetDir, '.venv', 'Lib', 'site-packages', 'torch', 'version.py')
      : path.join(targetDir, '.venv', 'lib', 'python3.12', 'site-packages', 'torch', 'version.py');
  return { pyPath, torchVersionPath };
}

async function writeStaleSimulatedCheckpoint(targetDir: string) {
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
}

describe('W3R-06 [P1]: Auto-heal verifies exact stub bytes for every file in .venv and ComfyUI', () => {
  it('preserves .venv when python stub matches BUT torch/version.py has real or locally modified content', async () => {
    const targetDir = await makeTempDir('w3r06-torch-mod-');
    const { pyPath, torchVersionPath } = venvPaths(targetDir);
    await mkdir(path.dirname(pyPath), { recursive: true });
    await mkdir(path.dirname(torchVersionPath), { recursive: true });
    await writeFile(pyPath, '#!/usr/bin/env python3\n', 'utf8');
    // Small modified torch/version.py (<256 bytes) that previously escaped filename/size-only screening!
    const realTorchVer = "__version__ = '2.6.0+cu124'\ncuda = '12.4'\ndebug = False\n";
    await writeFile(torchVersionPath, realTorchVer, 'utf8');
    await writeStaleSimulatedCheckpoint(targetDir);

    const job = await runRealBootstrap(targetDir);
    expect(job?.status).toBe('failed');
    expect(job?.errorZh).toContain('完整保留');
    expect(existsSync(torchVersionPath)).toBe(true);
    expect(await readFile(torchVersionPath, 'utf8')).toBe(realTorchVer);
    expect(existsSync(pyPath)).toBe(true);
  });

  it('preserves .venv when torch/version.py fails to read (EACCES / locked file)', async () => {
    const targetDir = await makeTempDir('w3r06-torch-eacces-');
    const { pyPath, torchVersionPath } = venvPaths(targetDir);
    await mkdir(path.dirname(pyPath), { recursive: true });
    await mkdir(path.dirname(torchVersionPath), { recursive: true });
    await writeFile(pyPath, '#!/usr/bin/env python3\n', 'utf8');
    const exactStub = "__version__ = '2.11.0+cu128'\ncuda = '12.8'\nhip = None\n";
    await writeFile(torchVersionPath, exactStub, 'utf8');
    await writeStaleSimulatedCheckpoint(targetDir);

    const job = await runRealBootstrap(targetDir, {
      autoHealReadFile: async (filePath) => {
        if (path.resolve(filePath).toLowerCase() === path.resolve(torchVersionPath).toLowerCase()) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return await readFile(filePath);
      },
    });
    expect(job?.status).toBe('failed');
    expect(job?.errorZh).toContain('完整保留');
    expect(existsSync(torchVersionPath)).toBe(true);
    expect(existsSync(pyPath)).toBe(true);
  });

  it('preserves ComfyUI when main.py starts with simulator prefix but has small appended local modifications', async () => {
    const targetDir = await makeTempDir('w3r06-main-mod-');
    const comfyDir = path.join(targetDir, 'ComfyUI');
    const mainPy = path.join(comfyDir, 'main.py');
    const reqTxt = path.join(comfyDir, 'requirements.txt');
    await mkdir(comfyDir, { recursive: true });
    const locallyEditedMain =
      '# Simulated ComfyUI entrypoint\nprint("ComfyUI ready")\n# user local patch\n';
    await writeFile(mainPy, locallyEditedMain, 'utf8');
    await writeFile(reqTxt, 'safetensors>=0.4.2\neinops\n', 'utf8');
    await writeStaleSimulatedCheckpoint(targetDir);

    const job = await runRealBootstrap(targetDir);
    expect(job?.status).toBe('failed');
    expect(job?.errorZh).toContain('完整保留');
    expect(await readFile(mainPy, 'utf8')).toBe(locallyEditedMain);
    expect(existsSync(reqTxt)).toBe(true);
  });

  it('preserves ComfyUI when requirements.txt is small (<512B) but locally edited', async () => {
    const targetDir = await makeTempDir('w3r06-req-mod-');
    const comfyDir = path.join(targetDir, 'ComfyUI');
    const mainPy = path.join(comfyDir, 'main.py');
    const reqTxt = path.join(comfyDir, 'requirements.txt');
    await mkdir(comfyDir, { recursive: true });
    await writeFile(mainPy, '# Simulated ComfyUI entrypoint\nprint("ComfyUI ready")\n', 'utf8');
    const locallyEditedReq = 'safetensors>=0.4.2\neinops\nxformers==0.0.29\n';
    await writeFile(reqTxt, locallyEditedReq, 'utf8');
    await writeStaleSimulatedCheckpoint(targetDir);

    const job = await runRealBootstrap(targetDir);
    expect(job?.status).toBe('failed');
    expect(job?.errorZh).toContain('完整保留');
    expect(await readFile(reqTxt, 'utf8')).toBe(locallyEditedReq);
    expect(existsSync(mainPy)).toBe(true);
  });

  it('preserves .venv when an unexpected subdirectory exists alongside pure simulator stub files', async () => {
    const targetDir = await makeTempDir('w3r06-extra-subdir-');
    const { pyPath, torchVersionPath } = venvPaths(targetDir);
    const extraDir = path.join(targetDir, '.venv', 'user_notes_dir');
    await mkdir(path.dirname(pyPath), { recursive: true });
    await mkdir(path.dirname(torchVersionPath), { recursive: true });
    await mkdir(extraDir, { recursive: true });
    await writeFile(pyPath, '#!/usr/bin/env python3\n', 'utf8');
    await writeFile(
      torchVersionPath,
      "__version__ = '2.11.0+cu128'\ncuda = '12.8'\nhip = None\n",
      'utf8',
    );
    await writeStaleSimulatedCheckpoint(targetDir);

    const job = await runRealBootstrap(targetDir);
    expect(job?.status).toBe('failed');
    expect(job?.errorZh).toContain('完整保留');
    expect(existsSync(extraDir)).toBe(true);
  });

  it('W3R-06: preserves original dirs & exact raw bytes on CRLF-only diff, unknown ComfyUI subdir, unreadable main.py, and exact case sensitivity on POSIX', async () => {
    // 1. CRLF-only difference in ComfyUI/main.py MUST NOT be normalized away -> preserve original bytes!
    const crlfComfyRoot = await makeTempDir('w3r06-crlf-comfy-');
    const crlfComfyDir = path.join(crlfComfyRoot, 'ComfyUI');
    const crlfMainPath = path.join(crlfComfyDir, 'main.py');
    const crlfReqPath = path.join(crlfComfyDir, 'requirements.txt');
    await mkdir(crlfComfyDir, { recursive: true });
    const crlfMainBytes = Buffer.from('# Simulated ComfyUI entrypoint\r\nprint("ComfyUI ready")\r\n', 'utf8');
    await writeFile(crlfMainPath, crlfMainBytes);
    await writeFile(crlfReqPath, Buffer.from('safetensors>=0.4.2\neinops\n', 'utf8'));
    await writeStaleSimulatedCheckpoint(crlfComfyRoot);

    const jobCrlfComfy = await runRealBootstrap(crlfComfyRoot);
    expect(jobCrlfComfy?.status).toBe('failed');
    expect(jobCrlfComfy?.errorZh).toContain('完整保留');
    expect((await readFile(crlfMainPath)).equals(crlfMainBytes)).toBe(true);

    // 2. CRLF-only difference in .venv/torch/version.py MUST preserve original .venv and raw bytes!
    const crlfVenvRoot = await makeTempDir('w3r06-crlf-venv-');
    const { pyPath, torchVersionPath } = venvPaths(crlfVenvRoot);
    await mkdir(path.dirname(pyPath), { recursive: true });
    await mkdir(path.dirname(torchVersionPath), { recursive: true });
    await writeFile(pyPath, Buffer.from('#!/usr/bin/env python3\n', 'utf8'));
    const crlfTorchBytes = Buffer.from("__version__ = '2.11.0+cu128'\r\ncuda = '12.8'\r\nhip = None\r\n", 'utf8');
    await writeFile(torchVersionPath, crlfTorchBytes);
    await writeStaleSimulatedCheckpoint(crlfVenvRoot);

    const jobCrlfVenv = await runRealBootstrap(crlfVenvRoot);
    expect(jobCrlfVenv?.status).toBe('failed');
    expect(jobCrlfVenv?.errorZh).toContain('完整保留');
    expect((await readFile(torchVersionPath)).equals(crlfTorchBytes)).toBe(true);

    // 3. Unknown subdirectory inside ComfyUI/ MUST preserve ComfyUI and its contents!
    const unknownDirRoot = await makeTempDir('w3r06-unknown-comfy-dir-');
    const unknownComfyDir = path.join(unknownDirRoot, 'ComfyUI');
    const userCustomSubdir = path.join(unknownComfyDir, 'my_custom_work');
    await mkdir(userCustomSubdir, { recursive: true });
    await writeFile(path.join(unknownComfyDir, 'main.py'), '# Simulated ComfyUI entrypoint\nprint("ComfyUI ready")\n', 'utf8');
    await writeFile(path.join(unknownComfyDir, 'requirements.txt'), 'safetensors>=0.4.2\neinops\n', 'utf8');
    await writeFile(path.join(userCustomSubdir, 'notes.txt'), 'do not delete', 'utf8');
    await writeStaleSimulatedCheckpoint(unknownDirRoot);

    const jobUnknownSubdir = await runRealBootstrap(unknownDirRoot);
    expect(jobUnknownSubdir?.status).toBe('failed');
    expect(jobUnknownSubdir?.errorZh).toContain('完整保留');
    expect(await readFile(path.join(userCustomSubdir, 'notes.txt'), 'utf8')).toBe('do not delete');

    // 4. Unreadable ComfyUI/main.py (EACCES) MUST preserve ComfyUI!
    const unreadableRoot = await makeTempDir('w3r06-unreadable-main-');
    const unreadableComfy = path.join(unreadableRoot, 'ComfyUI');
    const unreadableMain = path.join(unreadableComfy, 'main.py');
    await mkdir(unreadableComfy, { recursive: true });
    await writeFile(unreadableMain, '# Simulated ComfyUI entrypoint\nprint("ComfyUI ready")\n', 'utf8');
    await writeFile(path.join(unreadableComfy, 'requirements.txt'), 'safetensors>=0.4.2\neinops\n', 'utf8');
    await writeStaleSimulatedCheckpoint(unreadableRoot);

    const jobUnreadable = await runRealBootstrap(unreadableRoot, {
      autoHealReadFile: async (filePath) => {
        if (path.resolve(filePath).toLowerCase() === path.resolve(unreadableMain).toLowerCase()) {
          throw Object.assign(new Error('EACCES: locked main.py'), { code: 'EACCES' });
        }
        return await readFile(filePath);
      },
    });
    expect(jobUnreadable?.status).toBe('failed');
    expect(jobUnreadable?.errorZh).toContain('完整保留');
    expect(existsSync(unreadableMain)).toBe(true);

    // 5. Case-sensitive platform (`linux`) MUST reject differently-cased entry names (MAIN.PY / Bin/python)
    //    while still recognizing exact lowercase simulator stubs!
    const posixWrongComfyRoot = await makeTempDir('w3r06-posix-case-comfy-');
    const posixWrongComfy = path.join(posixWrongComfyRoot, 'ComfyUI');
    await mkdir(posixWrongComfy, { recursive: true });
    await writeFile(path.join(posixWrongComfy, 'MAIN.PY'), '# Simulated ComfyUI entrypoint\nprint("ComfyUI ready")\n', 'utf8');
    await writeFile(path.join(posixWrongComfy, 'requirements.txt'), 'safetensors>=0.4.2\neinops\n', 'utf8');
    const linuxWrongComfyRes = await inspectSimulatorComfyDirOwnership(
      posixWrongComfyRoot,
      posixWrongComfy,
      'linux',
      readFile,
    );
    expect(linuxWrongComfyRes.status).toBe('real_or_mixed');

    const posixExactComfyRoot = await makeTempDir('w3r06-posix-exact-comfy-');
    const posixExactComfy = path.join(posixExactComfyRoot, 'ComfyUI');
    await mkdir(posixExactComfy, { recursive: true });
    await writeFile(path.join(posixExactComfy, 'main.py'), '# Simulated ComfyUI entrypoint\nprint("ComfyUI ready")\n', 'utf8');
    await writeFile(path.join(posixExactComfy, 'requirements.txt'), 'safetensors>=0.4.2\neinops\n', 'utf8');
    const linuxExactComfyRes = await inspectSimulatorComfyDirOwnership(
      posixExactComfyRoot,
      posixExactComfy,
      'linux',
      readFile,
    );
    expect(linuxExactComfyRes.status).toBe('pure_sim_stub');

    const posixWrongVenvRoot = await makeTempDir('w3r06-posix-case-venv-');
    const posixWrongVenv = path.join(posixWrongVenvRoot, '.venv');
    await mkdir(path.join(posixWrongVenv, 'Bin'), { recursive: true });
    await writeFile(path.join(posixWrongVenv, 'Bin', 'python'), '#!/usr/bin/env python3\n', 'utf8');
    const linuxWrongVenvRes = await inspectSimulatorVenvDirOwnership(
      posixWrongVenvRoot,
      path.join(posixWrongVenv, 'bin', 'python'),
      'linux',
      readFile,
    );
    expect(linuxWrongVenvRes.status).toBe('real_or_mixed');

    const posixExactVenvRoot = await makeTempDir('w3r06-posix-exact-venv-');
    const posixExactVenv = path.join(posixExactVenvRoot, '.venv');
    await mkdir(path.join(posixExactVenv, 'bin'), { recursive: true });
    await mkdir(path.join(posixExactVenv, 'lib', 'python3.12', 'site-packages', 'torch'), { recursive: true });
    await writeFile(path.join(posixExactVenv, 'bin', 'python'), '#!/usr/bin/env python3\n', 'utf8');
    await writeFile(
      path.join(posixExactVenv, 'lib', 'python3.12', 'site-packages', 'torch', 'version.py'),
      "__version__ = '2.11.0+cu128'\ncuda = '12.8'\nhip = None\n",
      'utf8',
    );
    const linuxExactVenvRes = await inspectSimulatorVenvDirOwnership(
      posixExactVenvRoot,
      path.join(posixExactVenv, 'bin', 'python'),
      'linux',
      readFile,
    );
    expect(linuxExactVenvRes.status).toBe('pure_sim_stub');
  });
});

/**
 * Faithful mirror of pinned ComfyUI v0.3.27 `main.py` (`apply_custom_paths()`, lines 21-28):
 * 1. Unconditionally loads `<os.path.dirname(os.path.realpath(main.py))>/extra_model_paths.yaml` if `os.path.isfile(...)` (follows symlinks!).
 * 2. Then loads every `--extra-model-paths-config <path>` passed in `argv`.
 */
async function simulateComfyV0327BackendLoadedPaths(spec: {
  readonly cwd: string;
  readonly args: readonly string[];
}): Promise<{ readonly loadedYamlFiles: readonly string[]; readonly checkpointsDirs: readonly string[]; readonly lorasDirs: readonly string[] }> {
  const loadedYamlFiles: string[] = [];
  const checkpointsDirs: string[] = [];
  const lorasDirs: string[] = [];

  const loadOneYamlLikeComfyBackend = async (yamlPath: string) => {
    loadedYamlFiles.push(path.resolve(yamlPath));
    const raw = await readFile(yamlPath, 'utf8');
    // Unlike Host's strict sanitizer, real ComfyUI backend trusts whatever base_path / relative dirs are in YAML!
    const yamlDir = path.dirname(path.resolve(yamlPath));
    let currentBase = yamlDir;
    let activeKey: 'checkpoints' | 'loras' | null = null;
    for (const rawLine of raw.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = rawLine.length - rawLine.trimStart().length;
      if (indent === 0 && trimmed.endsWith(':')) {
        currentBase = yamlDir;
        activeKey = null;
        continue;
      }
      if (activeKey && indent >= 4 && !trimmed.includes(':')) {
        const unquoted = trimmed.replace(/^['"]|['"]$/g, '').trim();
        const resolved = path.isAbsolute(unquoted) ? path.normalize(unquoted) : path.resolve(currentBase, unquoted);
        if (activeKey === 'checkpoints') checkpointsDirs.push(resolved);
        else lorasDirs.push(resolved);
        continue;
      }
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) continue;
      const k = trimmed.slice(0, colonIdx).trim();
      const rawV = trimmed.slice(colonIdx + 1).trim();
      const v = rawV.replace(/^['"]|['"]$/g, '').trim();
      if (k === 'base_path' && v) {
        currentBase = path.isAbsolute(v) ? path.normalize(v) : path.resolve(yamlDir, v);
        activeKey = null;
      } else if (k === 'checkpoints' || k === 'loras') {
        if (rawV === '|' || rawV === '>') {
          activeKey = k;
        } else if (v) {
          activeKey = null;
          const resolved = path.isAbsolute(v) ? path.normalize(v) : path.resolve(currentBase, v);
          if (k === 'checkpoints') checkpointsDirs.push(resolved);
          else lorasDirs.push(resolved);
        }
      } else {
        activeKey = null;
      }
    }
  };

  // Step 1: Implicit `<comfyCodeDir>/extra_model_paths.yaml` autoload by ComfyUI v0.3.27 main.py!
  const implicitPath = path.join(spec.cwd, 'extra_model_paths.yaml');
  try {
    if (statSync(implicitPath).isFile()) {
      await loadOneYamlLikeComfyBackend(implicitPath);
    }
  } catch {
    // not present
  }

  // Step 2: Explicit `--extra-model-paths-config` CLI arguments
  for (let i = 0; i < spec.args.length; i += 1) {
    if (spec.args[i] === '--extra-model-paths-config' && spec.args[i + 1]) {
      await loadOneYamlLikeComfyBackend(spec.args[i + 1]!);
    }
  }

  return { loadedYamlFiles, checkpointsDirs, lorasDirs };
}

describe('W3R-07 [P1]: Prevents ComfyUI v0.3.27 implicit main.py extra_model_paths.yaml bypass while keeping legitimate model dirs compatible', () => {
  it('blocks launch when <comfyCodeDir>/extra_model_paths.yaml contains Host-filtered entries (escaped/junction/UNC) so ComfyUI v0.3.27 can NEVER implicitly load them', async () => {
    const root = await makeTempDir('w3r07-implicit-unsafe-');
    const layout = await createMockTrustedComfyLayout(path.join(root, 'pkg'));

    const validExtraLoras = path.join(root, 'valid-external-models', 'loras');
    const validExtraCkpts = path.join(root, 'valid-external-models', 'checkpoints');
    const secretOutsideDir = path.join(root, 'secret-outside-models');
    const junctionOutsideTarget = path.join(root, 'junction-outside-target');
    const junctionInsideCode = path.join(layout.comfyCodeDir, 'linked_loras');
    await mkdir(validExtraLoras, { recursive: true });
    await mkdir(validExtraCkpts, { recursive: true });
    await mkdir(secretOutsideDir, { recursive: true });
    await mkdir(junctionOutsideTarget, { recursive: true });
    await symlink(
      junctionOutsideTarget,
      junctionInsideCode,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    // Placing unsafe entries inside `<comfyCodeDir>/extra_model_paths.yaml` would be auto-loaded
    // by ComfyUI v0.3.27 main.py BEFORE `--extra-model-paths-config`! Host MUST refuse launch!
    const implicitYamlPath = path.join(layout.comfyCodeDir, 'extra_model_paths.yaml');
    await writeFile(
      implicitYamlPath,
      [
        'mixed_user_config:',
        `  checkpoints: ${validExtraCkpts.replace(/\\/g, '/')}`,
        '  loras: |',
        `    ${validExtraLoras.replace(/\\/g, '/')}`,
        '    ../secret-outside-models',
        '    linked_loras',
        '    \\\\attacker-share\\evil-models',
        '',
      ].join('\n'),
      'utf8',
    );

    const runtimeTempDir = path.join(root, 'rt-unsafe');
    await expect(
      prepareComfyLaunchSpec({
        comfyBaseUrl: 'http://127.0.0.1:8188',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        runtimeTempDir,
        pythonExecPath: layout.pythonExecPath,
        trustContext: layout.trustContext,
        appDataDir: '',
      }),
    ).rejects.toMatchObject({ code: 'E_ENV_UNSAFE_EXTRA_MODEL_PATHS' });

    // Also verify ProcessManager.ensureReady() refuses to spawn ANY process!
    let spawnCount = 0;
    const pm = new ProcessManager({
      settings: {
        comfyBaseUrl: 'http://127.0.0.1:18388',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        simulatorMode: 'disabled',
        belowNormalPriority: false,
        pythonExecPath: layout.pythonExecPath,
      },
      probeReady: async () => false,
      spawner: () => {
        spawnCount += 1;
        throw new Error('must not spawn when implicit extra_model_paths.yaml is unsafe');
      },
      trustContext: layout.trustContext,
      runtimeTempDir,
    });
    await expect(pm.ensureReady()).rejects.toMatchObject({ code: 'E_ENV_UNSAFE_EXTRA_MODEL_PATHS' });
    expect(spawnCount).toBe(0);

    // Replace `<comfyCodeDir>/extra_model_paths.yaml` with a CLEAN config containing ONLY legitimate local dirs:
    // Launch MUST succeed AND simulated ComfyUI v0.3.27 backend actually loads legitimate dirs + sharedDir!
    await writeFile(
      implicitYamlPath,
      [
        'legit_user_config:',
        `  checkpoints: ${validExtraCkpts.replace(/\\/g, '/')}`,
        `  loras: ${validExtraLoras.replace(/\\/g, '/')}`,
        '',
      ].join('\n'),
      'utf8',
    );
    const cleanSpec = await prepareComfyLaunchSpec({
      comfyBaseUrl: 'http://127.0.0.1:8188',
      comfyInstallDir: layout.comfyCodeDir,
      comfySharedDir: layout.sharedDir,
      runtimeTempDir: path.join(root, 'rt-clean'),
      pythonExecPath: layout.pythonExecPath,
      trustContext: layout.trustContext,
      appDataDir: '',
    });
    const cleanBackendLoaded = await simulateComfyV0327BackendLoadedPaths(cleanSpec);
    expect(cleanBackendLoaded.checkpointsDirs.map((d) => path.resolve(d))).toContain(
      path.resolve(validExtraCkpts),
    );
    expect(cleanBackendLoaded.lorasDirs.map((d) => path.resolve(d))).toContain(
      path.resolve(validExtraLoras),
    );
    expect(cleanBackendLoaded.checkpointsDirs.map((d) => path.resolve(d))).toContain(
      path.resolve(path.join(layout.sharedDir, 'models', 'checkpoints')),
    );
  });

  it('sanitizes package-root & Desktop YAMLs so simulated ComfyUI v0.3.27 backend loads ONLY verified dirs (zero filtered paths), and blocks symlinked implicit <comfyCodeDir>/extra_model_paths.yaml', async () => {
    const root = await makeTempDir('w3r07-backend-loaded-paths-');
    const layout = await createMockTrustedComfyLayout(path.join(root, 'pkg'));

    // Package-root (parent of ComfyUI/, NOT auto-loaded by main.py) + Desktop instance-model-paths YAML
    const validPkgLoras = path.join(root, 'pkg-valid-loras');
    const validDesktopLoras = path.join(root, 'desktop-valid-loras');
    const secretPkgOutside = path.join(root, 'pkg-secret-outside');
    const secretDesktopOutside = path.join(root, 'desktop-secret');
    await mkdir(validPkgLoras, { recursive: true });
    await mkdir(validDesktopLoras, { recursive: true });
    await mkdir(secretPkgOutside, { recursive: true });
    await mkdir(secretDesktopOutside, { recursive: true });

    await writeFile(
      path.join(layout.packageRoot, 'extra_model_paths.yaml'),
      [
        'pkg_mixed:',
        '  loras: |',
        `    ${validPkgLoras.replace(/\\/g, '/')}`,
        '    ../pkg-secret-outside',
        '    \\\\attacker-share\\evil-models',
        '',
      ].join('\n'),
      'utf8',
    );

    const fakeAppData = path.join(root, 'appdata');
    const instanceYamlDir = path.join(fakeAppData, 'ComfyUI', 'instance-model-paths');
    await mkdir(instanceYamlDir, { recursive: true });
    await writeFile(
      path.join(instanceYamlDir, 'default.yaml'),
      [
        'comfy_desktop:',
        '  loras: |',
        `    ${validDesktopLoras.replace(/\\/g, '/')}`,
        '    ../../../desktop-secret',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(fakeAppData, 'ComfyUI', 'config.json'),
      JSON.stringify({ basePath: layout.sharedDir }),
      'utf8',
    );

    const runtimeTempDir = path.join(root, 'rt-desktop');
    const spec = await prepareComfyLaunchSpec({
      comfyBaseUrl: 'http://127.0.0.1:8188',
      comfyInstallDir: layout.comfyCodeDir,
      comfySharedDir: layout.sharedDir,
      runtimeTempDir,
      pythonExecPath: layout.pythonExecPath,
      trustContext: layout.trustContext,
      appDataDir: fakeAppData,
    });

    // Verify ACTUAL ComfyUI v0.3.27 backend loaded paths (implicit + explicit `--extra-model-paths-config`)!
    expect(spec.args.some((a) => a.includes('instance-model-paths'))).toBe(false);
    const backendLoaded = await simulateComfyV0327BackendLoadedPaths(spec);
    expect(backendLoaded.loadedYamlFiles).toEqual([path.resolve(spec.extraModelPathsFile)]);
    expect(backendLoaded.lorasDirs.map((d) => path.resolve(d))).toContain(path.resolve(validPkgLoras));
    expect(backendLoaded.lorasDirs.map((d) => path.resolve(d))).toContain(
      path.resolve(path.join(layout.sharedDir, 'models', 'loras')),
    );
    expect(backendLoaded.lorasDirs.some((d) => d.includes('pkg-secret-outside'))).toBe(false);
    expect(backendLoaded.lorasDirs.some((d) => d.includes('desktop-secret'))).toBe(false);
    expect(backendLoaded.lorasDirs.some((d) => d.includes('attacker-share'))).toBe(false);

    // Re-parsing generated YAML also recovers ONLY verified directories
    const generated = await readFile(spec.extraModelPathsFile, 'utf8');
    const reparsed = parseExtraModelPathsYaml(generated, spec.extraModelPathsFile);
    expect(reparsed.lorasDirs.map((d) => path.resolve(d))).toContain(path.resolve(validPkgLoras));
    expect(reparsed.lorasDirs.some((d) => d.includes('desktop-secret'))).toBe(false);

    // If `<comfyCodeDir>/extra_model_paths.yaml` is a file symlink (which ComfyUI v0.3.27 os.path.isfile() WOULD follow!),
    // Host MUST BOTH ignore it in resolveDistroLayout AND refuse launch with E_ENV_UNSAFE_EXTRA_MODEL_PATHS!
    const externalYamlTarget = path.join(root, 'external-yaml-target.yaml');
    const externalOnlyDir = path.join(root, 'external-only-ckpts');
    await mkdir(externalOnlyDir, { recursive: true });
    await writeFile(
      externalYamlTarget,
      `ext:\n  checkpoints: ${externalOnlyDir.replace(/\\/g, '/')}\n`,
      'utf8',
    );
    let fileSymlinkCreated = false;
    try {
      await symlink(externalYamlTarget, path.join(layout.comfyCodeDir, 'extra_model_paths.yaml'), 'file');
      fileSymlinkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlinks
    }
    if (fileSymlinkCreated) {
      const resolved = resolveDistroLayout({
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        appDataDir: '',
      });
      expect(resolved.extraModelPaths?.checkpointsDirs.some((d) => d.includes('external-only-ckpts'))).not.toBe(
        true,
      );
      await expect(
        prepareComfyLaunchSpec({
          comfyBaseUrl: 'http://127.0.0.1:8188',
          comfyInstallDir: layout.comfyCodeDir,
          comfySharedDir: layout.sharedDir,
          runtimeTempDir: path.join(root, 'rt-symlink'),
          pythonExecPath: layout.pythonExecPath,
          trustContext: layout.trustContext,
          appDataDir: '',
        }),
      ).rejects.toMatchObject({ code: 'E_ENV_UNSAFE_EXTRA_MODEL_PATHS' });
    }
  });

  it('W3R-07 (real ComfyUI v0.3.27 PyYAML loader parity): rejects duplicate section names, duplicate keys, folded scalars & env/tilde expansion before launch, and verifies legal registered dirs via real Python+PyYAML ComfyUI v0.3.27 loader', async (ctx) => {
    // Locate a real local Python interpreter with PyYAML installed
    const pyCandidates = [
      process.env.COMFY_SCRATCH_TEST_PYTHON ?? '',
      path.join(os.homedir(), '.dsh', 'comfy-cuda-venv', 'Scripts', 'python.exe'),
      path.join(os.homedir(), '.dsh', 'comfy-cuda-venv', 'bin', 'python'),
      'D:\\ai\\DSH\\comfyUI\\.venv\\Scripts\\python.exe',
      'python',
      'python3',
    ].filter(Boolean);

    let realPyWithYaml: string | null = null;
    for (const cand of pyCandidates) {
      if (path.isAbsolute(cand) && !existsSync(cand)) continue;
      try {
        const out = execFileSync(cand, ['-c', 'import yaml; print(yaml.__version__)'], {
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (out) {
          realPyWithYaml = cand;
          break;
        }
      } catch {
        // try next
      }
    }
    if (!realPyWithYaml) {
      ctx.skip();
      return;
    }

    // Load & cryptographically verify verbatim upstream ComfyUI v0.3.27 files
    // (`https://github.com/comfyanonymous/ComfyUI` tag `v0.3.27`, commit `75c1c757d90ca891eff823893248ef8b51d31d01`).
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const upstreamFixtureDir = path.resolve(testDir, 'fixtures', 'comfyui-v0.3.27');
    const upstreamExtraConfigPath = path.join(upstreamFixtureDir, 'utils', 'extra_config.py');
    const upstreamMainPyPath = path.join(upstreamFixtureDir, 'main.py');
    const upstreamProvenancePath = path.join(upstreamFixtureDir, 'PROVENANCE.json');
    const provenance = JSON.parse(readFileSync(upstreamProvenancePath, 'utf8')) as {
      readonly upstreamRepository: string;
      readonly tag: string;
      readonly commitSha1: string;
      readonly releaseZipSha256: string;
      readonly files: Readonly<
        Record<string, { readonly sizeBytes: number; readonly sha256: string; readonly gitBlobSha1: string }>
      >;
    };
    expect(provenance.tag).toBe('v0.3.27');
    expect(provenance.commitSha1).toBe('75c1c757d90ca891eff823893248ef8b51d31d01');

    const verifyUpstreamBlob = (absPath: string, relKey: string, expectedSha256: string, expectedGitBlobSha1: string) => {
      const raw = readFileSync(absPath);
      const actualSha256 = createHash('sha256').update(raw).digest('hex');
      const actualGitBlobSha1 = createHash('sha1')
        .update(`blob ${raw.length}\0`)
        .update(raw)
        .digest('hex');
      expect(actualSha256).toBe(expectedSha256);
      expect(actualGitBlobSha1).toBe(expectedGitBlobSha1);
      expect(provenance.files[relKey]?.sha256).toBe(expectedSha256);
      expect(provenance.files[relKey]?.gitBlobSha1).toBe(expectedGitBlobSha1);
    };
    verifyUpstreamBlob(
      upstreamExtraConfigPath,
      'utils/extra_config.py',
      'ebb923e58956587acf5196e3a76ae3c576196f2f498e5933ce9416fca1ddaf9e',
      'a0fcda9e8900ee2c67d79a1e588ff973f9ea7ea6',
    );
    verifyUpstreamBlob(
      upstreamMainPyPath,
      'main.py',
      '8cc284332caf9e49660490b374b8afe9c0a94e71b36f6ca42f0de29a40f7afbd',
      '1b100fa8aedfdd4b339149492fc27c2d62b05848',
    );

    // Execute the ACTUAL verified upstream ComfyUI v0.3.27 `utils/extra_config.py` AND
    // `main.py::apply_custom_paths` (extracted verbatim via Python `ast`, zero hand-written reimplementation)
    // using REAL Python + PyYAML!
    const runRealComfyV0327ConfigLoader = (spec: {
      readonly cwd: string;
      readonly args: readonly string[];
    }): {
      readonly ok: boolean;
      readonly errorType?: string;
      readonly errorMessage?: string;
      readonly loadedYamlFiles: readonly string[];
      readonly registered: ReadonlyArray<{ readonly kind: string; readonly path: string; readonly isDefault: boolean }>;
    } => {
      const pythonHarness = [
        'import ast, importlib.util, itertools, json, logging, os, sys, types',
        'upstream_extra_config_py, upstream_main_py, cwd, cli_args_json = sys.argv[1:5]',
        'cli_args = json.loads(cli_args_json)',
        'registered = []',
        'loaded_yaml_files = []',
        '',
        '# Provide lightweight folder_paths receiver for upstream ComfyUI v0.3.27 loader',
        'folder_paths = types.ModuleType("folder_paths")',
        'folder_paths.base_path = cwd',
        'folder_paths.models_dir = os.path.join(cwd, "models")',
        'output_dir_box = [os.path.join(cwd, "output")]',
        'def add_model_folder_path(folder_name, full_folder_path, is_default=False):',
        '    registered.append({"kind": folder_name, "path": full_folder_path, "isDefault": bool(is_default)})',
        'def set_output_directory(d): output_dir_box[0] = d',
        'def get_output_directory(): return output_dir_box[0]',
        'def set_input_directory(d): pass',
        'def set_user_directory(d): pass',
        'folder_paths.add_model_folder_path = add_model_folder_path',
        'folder_paths.set_output_directory = set_output_directory',
        'folder_paths.get_output_directory = get_output_directory',
        'folder_paths.set_input_directory = set_input_directory',
        'folder_paths.set_user_directory = set_user_directory',
        'sys.modules["folder_paths"] = folder_paths',
        '',
        '# Load the ACTUAL verified upstream ComfyUI v0.3.27 utils/extra_config.py module',
        'spec_ec = importlib.util.spec_from_file_location("utils.extra_config", upstream_extra_config_py)',
        'extra_config_mod = importlib.util.module_from_spec(spec_ec)',
        'spec_ec.loader.exec_module(extra_config_mod)',
        'orig_load = extra_config_mod.load_extra_path_config',
        'def tracked_load(yaml_path):',
        '    loaded_yaml_files.append(os.path.abspath(yaml_path))',
        '    return orig_load(yaml_path)',
        'extra_config_mod.load_extra_path_config = tracked_load',
        'utils_pkg = types.ModuleType("utils")',
        'utils_pkg.extra_config = extra_config_mod',
        'sys.modules["utils"] = utils_pkg',
        'sys.modules["utils.extra_config"] = extra_config_mod',
        '',
        '# Extract the ACTUAL apply_custom_paths() function AST directly from verified upstream main.py',
        'with open(upstream_main_py, "r", encoding="utf-8") as mf:',
        '    main_tree = ast.parse(mf.read(), filename=upstream_main_py)',
        'apply_fn_node = next(n for n in main_tree.body if isinstance(n, ast.FunctionDef) and n.name == "apply_custom_paths")',
        'extra_cfgs = []',
        'i = 0',
        'while i < len(cli_args):',
        '    if cli_args[i] == "--extra-model-paths-config" and i + 1 < len(cli_args):',
        '        extra_cfgs.append([cli_args[i + 1]])',
        '        i += 2',
        '    else:',
        '        i += 1',
        'ns = {',
        '    "__file__": os.path.join(cwd, "main.py"),',
        '    "os": os,',
        '    "itertools": itertools,',
        '    "logging": logging,',
        '    "utils": utils_pkg,',
        '    "folder_paths": folder_paths,',
        '    "args": types.SimpleNamespace(extra_model_paths_config=extra_cfgs or None, output_directory=None, input_directory=None, user_directory=None, base_directory=None, models_directory=None),',
        '}',
        'exec(compile(ast.Module(body=[apply_fn_node], type_ignores=[]), upstream_main_py, "exec"), ns)',
        'try:',
        '    ns["apply_custom_paths"]()',
        '    print(json.dumps({"ok": True, "loadedYamlFiles": loaded_yaml_files, "registered": registered}))',
        'except Exception as exc:',
        '    print(json.dumps({"ok": False, "errorType": type(exc).__name__, "errorMessage": str(exc), "loadedYamlFiles": loaded_yaml_files, "registered": registered}))',
      ].join('\n');

      const stdout = execFileSync(
        realPyWithYaml!,
        ['-B', '-c', pythonHarness, upstreamExtraConfigPath, upstreamMainPyPath, spec.cwd, JSON.stringify(spec.args)],
        {
          encoding: 'utf8',
          timeout: 10_000,
        },
      );
      return JSON.parse(stdout) as {
        readonly ok: boolean;
        readonly errorType?: string;
        readonly errorMessage?: string;
        readonly loadedYamlFiles: readonly string[];
        readonly registered: ReadonlyArray<{ readonly kind: string; readonly path: string; readonly isDefault: boolean }>;
      };
    };

    const root = await makeTempDir('w3r07-real-pyyaml-');
    const layout = await createMockTrustedComfyLayout(path.join(root, 'pkg'));
    const safeBase = path.join(root, 'safe-models-root');
    const safeLoras = path.join(safeBase, 'loras');
    const evilBase = path.join(root, 'evil-outside-root');
    const evilLoras = path.join(evilBase, 'loras');
    await mkdir(safeLoras, { recursive: true });
    await mkdir(evilLoras, { recursive: true });
    const implicitYamlPath = path.join(layout.comfyCodeDir, 'extra_model_paths.yaml');

    // 1. Duplicate `base_path` key (1st safe, 2nd evil):
    //    First prove with REAL ComfyUI v0.3.27 + PyYAML that last `base_path` wins and registers `evilBase/loras`!
    await writeFile(
      implicitYamlPath,
      [
        'dup_key_attack:',
        `  base_path: ${safeBase.replace(/\\/g, '/')}`,
        `  base_path: ${evilBase.replace(/\\/g, '/')}`,
        '  loras: loras',
        '',
      ].join('\n'),
      'utf8',
    );
    const pyProof = runRealComfyV0327ConfigLoader({ cwd: layout.comfyCodeDir, args: ['main.py'] });
    expect(pyProof.registered.some((r) => path.resolve(r.path) === path.resolve(evilLoras))).toBe(true);

    // Host audit + prepareComfyLaunchSpec + ProcessManager pre-spawn MUST reject duplicate `base_path`!
    expect(auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe).toBe(false);
    await expect(
      prepareComfyLaunchSpec({
        comfyBaseUrl: 'http://127.0.0.1:8188',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        runtimeTempDir: path.join(root, 'rt-dup-base'),
        pythonExecPath: layout.pythonExecPath,
        trustContext: layout.trustContext,
        appDataDir: '',
      }),
    ).rejects.toMatchObject({ code: 'E_ENV_UNSAFE_EXTRA_MODEL_PATHS' });

    let spawnCount = 0;
    const pm = new ProcessManager({
      settings: {
        comfyBaseUrl: 'http://127.0.0.1:18399',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        simulatorMode: 'disabled',
        belowNormalPriority: false,
        pythonExecPath: layout.pythonExecPath,
      },
      probeReady: async () => false,
      spawner: () => {
        spawnCount += 1;
        throw new Error('must not spawn on ambiguous duplicate YAML');
      },
      trustContext: layout.trustContext,
      runtimeTempDir: path.join(root, 'rt-pm-dup'),
    });
    await expect(pm.ensureReady()).rejects.toMatchObject({ code: 'E_ENV_UNSAFE_EXTRA_MODEL_PATHS' });
    expect(spawnCount).toBe(0);

    // 2. Duplicate section name (2nd section overrides 1st in PyYAML) MUST be rejected!
    await writeFile(
      implicitYamlPath,
      [
        'shared_cfg:',
        `  base_path: ${safeBase.replace(/\\/g, '/')}`,
        '  loras: loras',
        'shared_cfg:',
        `  base_path: ${evilBase.replace(/\\/g, '/')}`,
        '  loras: loras',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe).toBe(false);

    // 3. Duplicate model key (`loras` twice) & quoted/unquoted duplicate (`base_path` + `"base_path"`) MUST be rejected!
    await writeFile(
      implicitYamlPath,
      [
        'dup_loras:',
        `  base_path: ${safeBase.replace(/\\/g, '/')}`,
        '  loras: loras',
        '  loras: loras',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe).toBe(false);

    await writeFile(
      implicitYamlPath,
      [
        'quoted_dup:',
        `  base_path: ${safeBase.replace(/\\/g, '/')}`,
        `  "base_path": ${evilBase.replace(/\\/g, '/')}`,
        '  loras: loras',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe).toBe(false);

    // 4. Ambiguous YAML features (`>` folded scalar, double-quoted `\x2e\x2e` escape, `~` / `%TEMP%` env expansion) MUST be rejected!
    await writeFile(
      implicitYamlPath,
      `folded_cfg:\n  base_path: ${safeBase.replace(/\\/g, '/')}\n  loras: >\n    loras\n`,
      'utf8',
    );
    expect(auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe).toBe(false);

    await writeFile(
      implicitYamlPath,
      `escape_cfg:\n  loras: "\\x2e\\x2e/evil-outside-root/loras"\n`,
      'utf8',
    );
    expect(auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe).toBe(false);

    await writeFile(
      implicitYamlPath,
      `tilde_cfg:\n  base_path: ~\n  loras: loras\n`,
      'utf8',
    );
    expect(auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe).toBe(false);

    // 5. Legitimate unambiguous implicit YAML + Host sanitized launch YAML:
    //    Verify exact registered directories using REAL Python+PyYAML ComfyUI v0.3.27 loader!
    await writeFile(
      implicitYamlPath,
      [
        'legit_section:',
        `  base_path: ${safeBase.replace(/\\/g, '/')}`,
        '  loras: |',
        '    loras',
        '',
      ].join('\n'),
      'utf8',
    );
    expect(auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe).toBe(true);
    const legitSpec = await prepareComfyLaunchSpec({
      comfyBaseUrl: 'http://127.0.0.1:8188',
      comfyInstallDir: layout.comfyCodeDir,
      comfySharedDir: layout.sharedDir,
      runtimeTempDir: path.join(root, 'rt-legit-pyyaml'),
      pythonExecPath: layout.pythonExecPath,
      trustContext: layout.trustContext,
      appDataDir: '',
    });
    const realLoaded = runRealComfyV0327ConfigLoader(legitSpec);
    expect(realLoaded.ok).toBe(true);
    const registeredLoras = realLoaded.registered
      .filter((r) => r.kind === 'loras')
      .map((r) => path.resolve(r.path));
    const registeredCkpts = realLoaded.registered
      .filter((r) => r.kind === 'checkpoints')
      .map((r) => path.resolve(r.path));
    expect(registeredLoras).toContain(path.resolve(safeLoras));
    expect(registeredLoras).toContain(path.resolve(path.join(layout.sharedDir, 'models', 'loras')));
    expect(registeredCkpts).toContain(path.resolve(path.join(layout.sharedDir, 'models', 'checkpoints')));
    expect(registeredLoras.some((p) => p.includes('evil-outside-root'))).toBe(false);

    // 6. W3R5-05 (scalar type parity with real PyYAML + upstream ComfyUI v0.3.27 loader):
    //    Bare numeric / boolean / float / timestamp scalars crash real ComfyUI v0.3.27 (`AttributeError` / `TypeError`)
    //    and MUST be rejected pre-launch with 0 spawns, while quoted same-name directory `"123"` / `'123'` succeeds
    //    and registers `<safeBase>/123` via the verified upstream loader!
    const numericDirName = '123';
    const numericLorasDir = path.join(safeBase, numericDirName);
    await mkdir(numericLorasDir, { recursive: true });

    // 6a. Bare unquoted integer `loras: 123` crashes REAL upstream ComfyUI v0.3.27 loader -> MUST reject with spawnCount = 0!
    await writeFile(
      implicitYamlPath,
      ['bare_num_cfg:', `  base_path: ${safeBase.replace(/\\/g, '/')}`, '  loras: 123', ''].join('\n'),
      'utf8',
    );
    const bareNumPyResult = runRealComfyV0327ConfigLoader({ cwd: layout.comfyCodeDir, args: ['main.py'] });
    expect(bareNumPyResult.ok).toBe(false);
    expect(bareNumPyResult.errorType).toBe('AttributeError');
    expect(bareNumPyResult.errorMessage).toContain("'int' object has no attribute 'split'");

    expect(auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe).toBe(false);
    let bareNumSpawnCount = 0;
    const pmBareNum = new ProcessManager({
      settings: {
        comfyBaseUrl: 'http://127.0.0.1:18398',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        simulatorMode: 'disabled',
        belowNormalPriority: false,
        pythonExecPath: layout.pythonExecPath,
      },
      probeReady: async () => false,
      spawner: () => {
        bareNumSpawnCount += 1;
        throw new Error('must not spawn on bare numeric YAML scalar');
      },
      trustContext: layout.trustContext,
      runtimeTempDir: path.join(root, 'rt-pm-bare-num'),
    });
    await expect(pmBareNum.ensureReady()).rejects.toMatchObject({ code: 'E_ENV_UNSAFE_EXTRA_MODEL_PATHS' });
    expect(bareNumSpawnCount).toBe(0);

    // 6b. Other YAML 1.1 non-string scalars (`true`, `on`, `1.5`, `2026-01-01`, bare `base_path: 123`) MUST also crash upstream and be rejected with 0 spawns!
    for (const [label, expectedErrType, yamlLines] of [
      ['bare_bool_true', 'AttributeError', ['cfg:', `  base_path: ${safeBase.replace(/\\/g, '/')}`, '  loras: true', '']],
      ['bare_bool_on', 'AttributeError', ['cfg:', `  base_path: ${safeBase.replace(/\\/g, '/')}`, '  loras: on', '']],
      ['bare_float', 'AttributeError', ['cfg:', `  base_path: ${safeBase.replace(/\\/g, '/')}`, '  loras: 1.5', '']],
      ['bare_date', 'AttributeError', ['cfg:', `  base_path: ${safeBase.replace(/\\/g, '/')}`, '  loras: 2026-01-01', '']],
      ['bare_base_int', 'TypeError', ['cfg:', '  base_path: 123', '  loras: loras', '']],
    ] as const) {
      await writeFile(implicitYamlPath, yamlLines.join('\n'), 'utf8');
      const upstreamRes = runRealComfyV0327ConfigLoader({ cwd: layout.comfyCodeDir, args: ['main.py'] });
      expect(upstreamRes.ok, `upstream ComfyUI v0.3.27 should reject ${label}`).toBe(false);
      expect(upstreamRes.errorType, `upstream ComfyUI v0.3.27 errorType for ${label}`).toBe(expectedErrType);
      expect(
        auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe,
        `Host pre-launch audit should reject ${label}`,
      ).toBe(false);
      let scalarSpawnCount = 0;
      const pmScalar = new ProcessManager({
        settings: {
          comfyBaseUrl: 'http://127.0.0.1:18397',
          comfyInstallDir: layout.comfyCodeDir,
          comfySharedDir: layout.sharedDir,
          simulatorMode: 'disabled',
          belowNormalPriority: false,
          pythonExecPath: layout.pythonExecPath,
        },
        probeReady: async () => false,
        spawner: () => {
          scalarSpawnCount += 1;
          throw new Error(`must not spawn on ${label}`);
        },
        trustContext: layout.trustContext,
        runtimeTempDir: path.join(root, `rt-pm-${label}`),
      });
      await expect(pmScalar.ensureReady()).rejects.toMatchObject({ code: 'E_ENV_UNSAFE_EXTRA_MODEL_PATHS' });
      expect(scalarSpawnCount).toBe(0);
    }

    // 6c. Quoted same-name directory `loras: "123"`, `loras: '123'` AND literal block `loras: |\n    123` MUST pass Host pre-launch audit
    //     AND register exact `<safeBase>/123` directory when executed by the verified upstream ComfyUI v0.3.27 loader!
    for (const [variant, lorasYamlLine] of [
      ['dq', '  loras: "123"'],
      ['sq', "  loras: '123'"],
      ['block', '  loras: |\n    123'],
    ] as const) {
      await writeFile(
        implicitYamlPath,
        ['quoted_num_cfg:', `  base_path: ${safeBase.replace(/\\/g, '/')}`, lorasYamlLine, ''].join('\n'),
        'utf8',
      );
      expect(auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe).toBe(true);
      const quotedSpec = await prepareComfyLaunchSpec({
        comfyBaseUrl: 'http://127.0.0.1:8188',
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        runtimeTempDir: path.join(root, `rt-quoted-${variant}`),
        pythonExecPath: layout.pythonExecPath,
        trustContext: layout.trustContext,
        appDataDir: '',
      });
      const quotedLoaded = runRealComfyV0327ConfigLoader(quotedSpec);
      expect(quotedLoaded.ok).toBe(true);
      expect(quotedLoaded.loadedYamlFiles.map((p) => path.resolve(p))).toContain(path.resolve(implicitYamlPath));
      const quotedRegisteredLoras = quotedLoaded.registered
        .filter((r) => r.kind === 'loras')
        .map((r) => path.resolve(r.path));
      expect(quotedRegisteredLoras).toContain(path.resolve(numericLorasDir));
      expect(quotedRegisteredLoras).toContain(path.resolve(path.join(layout.sharedDir, 'models', 'loras')));
    }

    // 6d. Quoted relative `base_path: "123"` (same numeric name inside comfyCodeDir) MUST also pass audit
    //     and register `<comfyCodeDir>/123/loras` via the verified upstream ComfyUI v0.3.27 loader!
    const numericBaseDir = path.join(layout.comfyCodeDir, '123');
    const numericBaseLorasDir = path.join(numericBaseDir, 'loras');
    await mkdir(numericBaseLorasDir, { recursive: true });
    await writeFile(
      implicitYamlPath,
      ['quoted_base_cfg:', '  base_path: "123"', '  loras: loras', ''].join('\n'),
      'utf8',
    );
    expect(auditImplicitComfyExtraModelPathsYaml(layout.comfyCodeDir).isSafe).toBe(true);
    const quotedBaseSpec = await prepareComfyLaunchSpec({
      comfyBaseUrl: 'http://127.0.0.1:8188',
      comfyInstallDir: layout.comfyCodeDir,
      comfySharedDir: layout.sharedDir,
      runtimeTempDir: path.join(root, 'rt-quoted-base'),
      pythonExecPath: layout.pythonExecPath,
      trustContext: layout.trustContext,
      appDataDir: '',
    });
    const quotedBaseLoaded = runRealComfyV0327ConfigLoader(quotedBaseSpec);
    expect(quotedBaseLoaded.ok).toBe(true);
    expect(quotedBaseLoaded.loadedYamlFiles.map((p) => path.resolve(p))).toContain(path.resolve(implicitYamlPath));
    expect(
      quotedBaseLoaded.registered
        .filter((r) => r.kind === 'loras')
        .map((r) => path.resolve(r.path)),
    ).toContain(path.resolve(numericBaseLorasDir));
  });
});
