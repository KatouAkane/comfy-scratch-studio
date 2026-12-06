import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BootstrapProvisioner,
  parseExtraModelPathsYaml,
  parseNvidiaSmiGpuOutput,
  prepareComfyLaunchSpec,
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
    readonly autoHealReadFile?: (filePath: string) => Promise<string>;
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
        return await readFile(filePath, 'utf8');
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
});

describe('W3R-07 [P1]: Managed launch consumes ONLY Host-sanitized extra_model_paths.yaml and enforces non-reparse on all YAML sources', () => {
  it('never passes raw install-root extra_model_paths.yaml to ComfyUI and excludes escaped/junction/UNC entries from generated launch YAML', async () => {
    const root = await makeTempDir('w3r07-launch-yaml-');
    const layout = await createMockTrustedComfyLayout(path.join(root, 'pkg'));

    // Create 1 valid external local dir, 1 escaped parent dir, and 1 junctioned dir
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

    const rawInstallYamlPath = path.join(layout.comfyCodeDir, 'extra_model_paths.yaml');
    await writeFile(
      rawInstallYamlPath,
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

    const runtimeTempDir = path.join(root, 'rt');
    const spec = await prepareComfyLaunchSpec({
      comfyBaseUrl: 'http://127.0.0.1:8188',
      comfyInstallDir: layout.comfyCodeDir,
      comfySharedDir: layout.sharedDir,
      runtimeTempDir,
      pythonExecPath: layout.pythonExecPath,
      trustContext: layout.trustContext,
      appDataDir: '',
    });

    // Must pass ONLY ONE `--extra-model-paths-config`, pointing strictly to the sanitized runtimeTempDir YAML!
    const configFlagIndices: number[] = [];
    spec.args.forEach((arg, idx) => {
      if (arg === '--extra-model-paths-config') configFlagIndices.push(idx);
    });
    expect(configFlagIndices).toHaveLength(1);
    const passedYamlPath = spec.args[configFlagIndices[0]! + 1]!;
    expect(path.resolve(passedYamlPath)).toBe(
      path.resolve(path.join(runtimeTempDir, 'extra_model_paths.yaml')),
    );
    expect(path.resolve(passedYamlPath)).not.toBe(path.resolve(rawInstallYamlPath));

    // Generated sanitized YAML must contain the verified safe dirs AND zero escaped/junction/UNC entries!
    const sanitizedYaml = await readFile(passedYamlPath, 'utf8');
    expect(sanitizedYaml).toContain(validExtraCkpts.replace(/\\/g, '/'));
    expect(sanitizedYaml).toContain(validExtraLoras.replace(/\\/g, '/'));
    expect(sanitizedYaml).not.toContain('secret-outside-models');
    expect(sanitizedYaml).not.toContain('linked_loras');
    expect(sanitizedYaml).not.toContain('junction-outside-target');
    expect(sanitizedYaml).not.toContain('attacker-share');

    // Re-parsing the generated launch YAML recovers ONLY verified safe directories
    const reparsed = parseExtraModelPathsYaml(sanitizedYaml, passedYamlPath);
    expect(reparsed.checkpointsDirs.map((d) => path.resolve(d))).toContain(
      path.resolve(validExtraCkpts),
    );
    expect(reparsed.lorasDirs.map((d) => path.resolve(d))).toContain(
      path.resolve(validExtraLoras),
    );
    expect(reparsed.lorasDirs.some((d) => d.includes('junction-outside-target'))).toBe(false);
    expect(reparsed.lorasDirs.some((d) => d.includes('secret-outside-models'))).toBe(false);
  });

  it('sanitizes Desktop instance-model-paths YAML without forwarding raw Desktop YAML path to ComfyUI, and ignores symlinked install-root YAML', async () => {
    const root = await makeTempDir('w3r07-desktop-and-symlink-');
    const layout = await createMockTrustedComfyLayout(path.join(root, 'pkg'));

    // Build fake AppData Desktop instance-model-paths YAML with valid + escaping entries
    const fakeAppData = path.join(root, 'appdata');
    const instanceYamlDir = path.join(fakeAppData, 'ComfyUI', 'instance-model-paths');
    const validDesktopLoras = path.join(root, 'desktop-valid-loras');
    const secretDesktopOutside = path.join(root, 'desktop-secret');
    await mkdir(instanceYamlDir, { recursive: true });
    await mkdir(validDesktopLoras, { recursive: true });
    await mkdir(secretDesktopOutside, { recursive: true });

    const desktopYamlPath = path.join(instanceYamlDir, 'default.yaml');
    await writeFile(
      desktopYamlPath,
      [
        'comfy_desktop:',
        `  loras: |`,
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

    // Also test non-reparse guard on install-root extra_model_paths.yaml when file symlink is supported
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
      // Unprivileged Windows without Developer Mode may disallow file symlinks; skip only the symlink sub-assertion
    }

    if (fileSymlinkCreated) {
      const resolved = resolveDistroLayout({
        comfyInstallDir: layout.comfyCodeDir,
        comfySharedDir: layout.sharedDir,
        appDataDir: '',
      });
      // Symlinked install-root extra_model_paths.yaml MUST be ignored!
      expect(resolved.extraModelPaths).toBeNull();
    }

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

    // Raw Desktop YAML path MUST NOT appear in launch args!
    expect(spec.args.some((a) => a.includes('instance-model-paths'))).toBe(false);
    const generated = await readFile(spec.extraModelPathsFile, 'utf8');
    expect(generated).not.toContain('desktop-secret');
    if (fileSymlinkCreated) {
      expect(generated).not.toContain('external-only-ckpts');
    }
  });
});
