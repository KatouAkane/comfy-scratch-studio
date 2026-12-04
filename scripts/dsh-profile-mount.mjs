import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const PLUGIN_NAME = 'dsh-plugin-comfy-scratch';
export const PLUGIN_ENTRY_ID = 'comfy-scratch';
export const MANAGED_PATCH_START = '# >>> dsh-plugin-comfy-scratch managed-start >>>';
export const MANAGED_PATCH_END = '# <<< dsh-plugin-comfy-scratch managed-end <<<';
export const DEFAULT_WIN_SHARED_DIR = 'E:\\Comfy-Desktop\\ComfyUI-Shared';
export const DEFAULT_WIN_INSTALL_DIR = 'E:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI';
export const DEFAULT_LAPTOP_SHARED_DIR = 'D:\\ai\\DSH\\comfyUI\\ComfyUI-Shared';
export const DEFAULT_LAPTOP_INSTALL_DIR = 'D:\\ai\\DSH\\comfyUI\\ComfyUI';
export const DEFAULT_COMFY_BASE_URL = 'http://127.0.0.1:8188';

const defaultPluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sha256Text(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

async function sha256File(filePath) {
  const buf = await readFile(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

async function pathExists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function writeTextAtomic(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tempPath, content, 'utf8');
    await rename(tempPath, filePath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Resolves DSH home, target profile directory, and bundled Node + pnpm toolchain
 * shipped with DSH NEXT (falling back to global pnpm when running standalone).
 */
export async function resolveDshToolchain(options = {}) {
  const dshHome = path.resolve(
    options.dshHome ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'),
  );
  const profile = options.profile ?? 'desktop';
  const profileDir = path.resolve(options.profileDir ?? path.join(dshHome, 'profiles', profile));

  const runtimeCandidates = [];

  // 1. Follow `<dshHome>/profiles/node_modules/dsh-desktop-next` junction to `<App>/resources/app`
  const desktopLink = path.join(dshHome, 'profiles', 'node_modules', 'dsh-desktop-next');
  if (existsSync(desktopLink)) {
    try {
      const appDir = await realpath(desktopLink);
      runtimeCandidates.push(
        path.resolve(appDir, '..', 'runtime', 'x64', 'primary-runtime', 'dependencies'),
      );
    } catch {
      // ignore broken link
    }
  }

  // 2. Standard `<dshHome>/dsh-runtimes/dsh-next-primary-runtime/dependencies`
  runtimeCandidates.push(
    path.join(dshHome, 'dsh-runtimes', 'dsh-next-primary-runtime', 'dependencies'),
  );

  // 3. Common Windows DSH NEXT install locations (`%LOCALAPPDATA%` on C: or D:)
  if (process.env.LOCALAPPDATA) {
    runtimeCandidates.push(
      path.join(
        process.env.LOCALAPPDATA,
        'Programs',
        'DSH NEXT',
        'resources',
        'runtime',
        'x64',
        'primary-runtime',
        'dependencies',
      ),
    );
  }

  for (const depsRoot of runtimeCandidates) {
    const nodeBin = path.join(
      depsRoot,
      'node',
      'bin',
      process.platform === 'win32' ? 'node.exe' : 'node',
    );
    const pnpmCjs = path.join(depsRoot, 'pnpm', 'bin', 'pnpm.cjs');
    if (existsSync(nodeBin) && existsSync(pnpmCjs)) {
      return {
        dshHome,
        profile,
        profileDir,
        source: 'dsh-bundled-runtime',
        pnpmCommand: nodeBin,
        pnpmPrefixArgs: [pnpmCjs],
      };
    }
  }

  return {
    dshHome,
    profile,
    profileDir,
    source: 'system-path',
    pnpmCommand: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    pnpmPrefixArgs: [],
  };
}

/**
 * Checks whether the Electron `DSH NEXT.exe` host process is currently running.
 * Modifying `profiles/desktop` while DSH NEXT is open risks lock contention or state overwrite on quit.
 */
export async function defaultIsDshDesktopRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const { stdout } = await execFileAsync(
      'tasklist.exe',
      ['/FI', 'IMAGENAME eq DSH NEXT.exe', '/NH'],
      { windowsHide: true, timeout: 5_000 },
    );
    return stdout.toLowerCase().includes('dsh next.exe');
  } catch {
    return false;
  }
}

/**
 * Removes our managed comment block AND any top-level `- id: comfy-scratch` override item
 * (even if DSH GUI Plugin Manager re-serialized `cordis.patch.yml` and stripped `#` comments),
 * leaving every other entry in `cordis.patch.yml` untouched.
 */
export function removeManagedCordisPatch(existingYaml) {
  if (!existingYaml) return '';
  const normalized = existingYaml.replace(/\r\n/g, '\n');

  // 1. Strip explicit `# >>> ... managed-start >>>` .. `# <<< ... managed-end <<<` blocks
  const blockRe = new RegExp(
    `\\n?${escapeRegExp(MANAGED_PATCH_START)}[\\s\\S]*?${escapeRegExp(MANAGED_PATCH_END)}\\n?`,
    'g',
  );
  const afterMarkerStrip = normalized.replace(blockRe, '\n');

  // 2. Also strip any commentless top-level `- id: comfy-scratch` item targeting our plugin
  const lines = afterMarkerStrip.split('\n');
  const kept = [];
  let skippingItem = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^-\s+id:\s*['"]?comfy-scratch['"]?\s*(?:#.*)?$/.test(line)) {
      skippingItem = true;
      continue;
    }
    if (skippingItem) {
      if (line === '' || /^\s+/.test(line) || /^\s*#/.test(line)) {
        // Keep trailing standalone comments if a new top-level item follows immediately?
        // Only skip indented continuation lines or blank lines inside the item.
        if (line === '' || /^\s+/.test(line)) {
          continue;
        }
      }
      skippingItem = false;
    }
    kept.push(line);
  }

  const joined = kept.join('\n').replace(/\n{3,}/g, '\n\n');
  if (joined.trim() === '') {
    return '';
  }
  return `${joined.trimEnd()}\n`;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Renders and appends/replaces the managed `comfy-scratch` config patch block in `cordis.patch.yml`.
 * Uses `JSON.stringify` for string scalars (100% valid YAML 1.2 double-quoted scalars with safe `\\` escaping on Windows).
 */
export function upsertManagedCordisPatch(existingYaml, patchConfig) {
  const stripped = removeManagedCordisPatch(existingYaml);
  const configLines = [
    MANAGED_PATCH_START,
    `- id: ${PLUGIN_ENTRY_ID}`,
    `  name: ${JSON.stringify(PLUGIN_NAME)}`,
    '  config:',
    `    simulatorMode: ${JSON.stringify(patchConfig.simulatorMode)}`,
    `    comfySharedDir: ${JSON.stringify(patchConfig.comfySharedDir)}`,
  ];
  if (patchConfig.comfyInstallDir) {
    configLines.push(`    comfyInstallDir: ${JSON.stringify(patchConfig.comfyInstallDir)}`);
  }
  if (patchConfig.comfyBaseUrl) {
    configLines.push(`    comfyBaseUrl: ${JSON.stringify(patchConfig.comfyBaseUrl)}`);
  }
  if (patchConfig.hardwareProfile) {
    configLines.push(`    hardwareProfile: ${JSON.stringify(patchConfig.hardwareProfile)}`);
  }
  if (patchConfig.pythonExecPath) {
    configLines.push(`    pythonExecPath: ${JSON.stringify(patchConfig.pythonExecPath)}`);
  }
  configLines.push(MANAGED_PATCH_END);

  const block = `${configLines.join('\n')}\n`;
  if (!stripped) {
    return block;
  }
  return `${stripped.trimEnd()}\n${block}`;
}

export async function ensureSharedStorageLayout(sharedDir) {
  const subdirs = [
    path.join(sharedDir, 'models', 'loras', 'krea2'),
    path.join(sharedDir, 'models', 'loras', 'illustrious'),
    path.join(sharedDir, 'models', 'checkpoints'),
    path.join(sharedDir, 'models', 'diffusion_models'),
    path.join(sharedDir, 'models', 'text_encoders'),
    path.join(sharedDir, 'models', 'vae'),
    path.join(sharedDir, 'input'),
    path.join(sharedDir, 'output'),
    path.join(sharedDir, 'datasets'),
  ];
  for (const dir of subdirs) {
    await mkdir(dir, { recursive: true });
  }
}

async function defaultExtractPluginTarball(tarballPath, targetModuleDir) {
  const parentDir = path.dirname(targetModuleDir);
  await mkdir(parentDir, { recursive: true });
  const stageDir = `${targetModuleDir}.stage-${process.pid}-${randomUUID()}`;
  await mkdir(stageDir, { recursive: true });
  const tarCmd =
    process.platform === 'win32'
      ? path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
  try {
    await execFileAsync(
      tarCmd,
      ['-xzf', tarballPath, '--strip-components=1', '-C', stageDir],
      { windowsHide: true, timeout: 30_000 },
    );
    await rm(targetModuleDir, { recursive: true, force: true });
    await rename(stageDir, targetModuleDir);
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function defaultPackPluginTarball(pluginRoot, destinationDir) {
  await mkdir(destinationDir, { recursive: true });
  const bundledNpmCli = path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  const packArgs = ['pack', '--json', '--pack-destination', destinationDir];
  const { stdout } = existsSync(bundledNpmCli)
    ? await execFileAsync(process.execPath, [bundledNpmCli, ...packArgs], {
        cwd: pluginRoot,
        windowsHide: true,
        timeout: 60_000,
      })
    : await execFileAsync(
        process.platform === 'win32' ? 'cmd.exe' : 'npm',
        process.platform === 'win32'
          ? ['/d', '/s', '/c', `npm.cmd pack --json --pack-destination "${destinationDir}"`]
          : packArgs,
        {
          cwd: pluginRoot,
          windowsHide: true,
          timeout: 60_000,
        },
      );
  const trimmed = stdout.trim();
  const jsonStart = trimmed.indexOf('[');
  const parsed = JSON.parse(jsonStart >= 0 ? trimmed.slice(jsonStart) : trimmed);
  const filename = parsed?.[0]?.filename;
  if (!filename || typeof filename !== 'string') {
    throw new Error(`npm pack did not report a tarball filename: ${stdout}`);
  }
  return path.join(destinationDir, filename);
}

function detectQuickDistroDir(rawDir) {
  const root = path.resolve(rawDir);
  const codeDir = existsSync(path.join(root, 'main.py'))
    ? root
    : existsSync(path.join(root, 'ComfyUI', 'main.py'))
      ? path.join(root, 'ComfyUI')
      : existsSync(path.join(root, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI', 'main.py'))
        ? path.join(root, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI')
        : root;
  const pkgRoot = path.dirname(codeDir);
  const pyCandidates = [
    path.join(pkgRoot, 'python', 'python.exe'),
    path.join(pkgRoot, 'python_embeded', 'python.exe'),
    path.join(pkgRoot, '.venv', 'Scripts', 'python.exe'),
    path.join(codeDir, 'venv', 'Scripts', 'python.exe'),
    path.join(codeDir, '.venv', 'Scripts', 'python.exe'),
  ];
  const pythonExecPath = pyCandidates.find((p) => existsSync(p));
  const siblingShared = path.join(pkgRoot, 'ComfyUI-Shared');
  const comfySharedDir = existsSync(siblingShared) ? siblingShared : codeDir;
  return { comfyInstallDir: codeDir, comfySharedDir, pythonExecPath };
}

function resolveEffectiveBackendConfig(options, dshHome) {
  const requestedMode = options.mode ?? (options.distroDir ? 'real' : 'auto');
  const distroResolved = options.distroDir ? detectQuickDistroDir(options.distroDir) : null;
  const explicitSharedDir = options.comfySharedDir
    ? path.resolve(options.comfySharedDir)
    : distroResolved?.comfySharedDir ?? null;
  const explicitInstallDir = options.comfyInstallDir
    ? path.resolve(options.comfyInstallDir)
    : distroResolved?.comfyInstallDir ?? null;
  const defaultRealExists = existsSync(DEFAULT_WIN_SHARED_DIR);
  const laptopRealExists =
    existsSync(DEFAULT_LAPTOP_SHARED_DIR) &&
    existsSync(path.join(DEFAULT_LAPTOP_INSTALL_DIR, 'main.py'));

  const resolvedHwProfile =
    options.hardwareProfile === 'cuda' || options.hardwareProfile === 'cuda_nvidia'
      ? 'cuda_nvidia'
      : options.hardwareProfile === 'rocm' || options.hardwareProfile === 'rocm_rx9070xt'
        ? 'rocm_rx9070xt'
        : options.hardwareProfile === 'auto'
          ? 'auto'
          : undefined;

  if (requestedMode === 'real' || (requestedMode === 'auto' && defaultRealExists)) {
    const useLaptopFallback =
      requestedMode === 'real' && !explicitSharedDir && !defaultRealExists && laptopRealExists;
    const sharedDir =
      explicitSharedDir ?? (useLaptopFallback ? DEFAULT_LAPTOP_SHARED_DIR : DEFAULT_WIN_SHARED_DIR);
    const installDir =
      explicitInstallDir ??
      (useLaptopFallback ? DEFAULT_LAPTOP_INSTALL_DIR : DEFAULT_WIN_INSTALL_DIR);
    const hw = resolvedHwProfile ?? (useLaptopFallback ? 'cuda_nvidia' : distroResolved ? 'auto' : undefined);
    const pyExec = options.pythonExecPath ?? distroResolved?.pythonExecPath;
    return {
      simulatorMode: 'disabled',
      comfySharedDir: sharedDir,
      comfyInstallDir: installDir,
      ...(options.comfyBaseUrl ? { comfyBaseUrl: options.comfyBaseUrl } : {}),
      ...(hw ? { hardwareProfile: hw } : {}),
      ...(pyExec ? { pythonExecPath: pyExec } : {}),
      reason: distroResolved
        ? `detected distro at ${path.resolve(options.distroDir)}`
        : requestedMode === 'real'
          ? 'explicit --mode real'
          : `detected existing ${DEFAULT_WIN_SHARED_DIR}`,
    };
  }

  if (requestedMode !== 'twin' && requestedMode !== 'auto') {
    throw new Error(`Invalid --mode "${String(requestedMode)}"; expected auto, twin, or real.`);
  }

  const fallbackSharedDir =
    explicitSharedDir ?? path.join(dshHome, 'storages', 'comfy-scratch-shared');
  return {
    simulatorMode: 'rx9070xt_twin',
    comfySharedDir: fallbackSharedDir,
    ...(explicitInstallDir ? { comfyInstallDir: explicitInstallDir } : {}),
    ...(options.comfyBaseUrl ? { comfyBaseUrl: options.comfyBaseUrl } : {}),
    reason:
      requestedMode === 'twin'
        ? 'explicit --mode twin'
        : `${DEFAULT_WIN_SHARED_DIR} not found; defaulting to built-in RX 9070 XT simulator + local storage`,
  };
}

/**
 * Read-only inspection of the target DSH profile, bundled toolchain, backups, and mount status.
 */
export async function inspectDshProfile(options = {}) {
  const pluginRoot = path.resolve(options.pluginRoot ?? defaultPluginRoot);
  const toolchain = await resolveDshToolchain(options);
  const isProcessRunning = options.isDesktopRunning ?? defaultIsDshDesktopRunning;
  const desktopRunning =
    toolchain.profile === 'desktop' ? await isProcessRunning() : false;

  const pkgJsonPath = path.join(toolchain.profileDir, 'package.json');
  const patchPath = path.join(toolchain.profileDir, 'cordis.patch.yml');
  const backupsRoot = path.join(toolchain.profileDir, '.comfy-scratch-backups');
  const baselineBackupDir = path.join(backupsRoot, 'baseline-pre-mount');

  const profileInitialized = await pathExists(pkgJsonPath);
  let dependencySpec = null;
  let inProfileBundles = false;
  let existingBundles = [];

  if (profileInitialized) {
    const pkg = JSON.parse(await readFile(pkgJsonPath, 'utf8'));
    dependencySpec = pkg?.dependencies?.[PLUGIN_NAME] ?? null;
    existingBundles = Array.isArray(pkg?.dsh?.profile?.bundles)
      ? [...pkg.dsh.profile.bundles]
      : [];
    inProfileBundles = existingBundles.includes(PLUGIN_NAME);
  }

  const installedModuleDir = path.join(toolchain.profileDir, 'node_modules', PLUGIN_NAME);
  const installedArtifactsReady =
    (await pathExists(path.join(installedModuleDir, 'dist', 'host', 'index.js'))) &&
    (await pathExists(path.join(installedModuleDir, 'dist', 'client.js'))) &&
    (await pathExists(path.join(installedModuleDir, 'cordis.patch.yml')));

  const patchContent = (await pathExists(patchPath)) ? await readFile(patchPath, 'utf8') : '';
  const hasCordisPatchBlock =
    patchContent.includes(MANAGED_PATCH_START) ||
    /^-\s+id:\s*['"]?comfy-scratch['"]?\s*$/m.test(patchContent);

  let backupSnapshots = [];
  if (await pathExists(backupsRoot)) {
    const entries = await readdir(backupsRoot, { withFileTypes: true });
    backupSnapshots = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  }

  const pluginBuildReady =
    (await pathExists(path.join(pluginRoot, 'dist', 'host', 'index.js'))) &&
    (await pathExists(path.join(pluginRoot, 'dist', 'client.js')));

  const plannedBackend = resolveEffectiveBackendConfig(options, toolchain.dshHome);

  return {
    pluginRoot,
    pluginBuildReady,
    toolchain,
    desktopRunning,
    profileInitialized,
    mounted: Boolean(dependencySpec && inProfileBundles && installedArtifactsReady),
    dependencySpec,
    inProfileBundles,
    installedArtifactsReady,
    hasCordisPatchBlock,
    hasBaselineBackup: await pathExists(path.join(baselineBackupDir, 'backup-manifest.json')),
    backupSnapshots,
    plannedBackend,
  };
}

async function createProfileBackupSnapshot(profileDir, snapshotName) {
  const snapshotDir = path.join(profileDir, '.comfy-scratch-backups', snapshotName);
  await mkdir(snapshotDir, { recursive: true });
  const trackedFiles = ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml'];
  const manifestFiles = {};

  for (const rel of trackedFiles) {
    const src = path.join(profileDir, rel);
    if (await pathExists(src)) {
      const dst = path.join(snapshotDir, rel);
      await copyFile(src, dst);
      manifestFiles[rel] = {
        present: true,
        sha256: await sha256File(dst),
      };
    } else {
      manifestFiles[rel] = {
        present: false,
        sha256: null,
      };
    }
  }

  const manifest = {
    plugin: PLUGIN_NAME,
    createdAt: new Date().toISOString(),
    profileDir,
    files: manifestFiles,
  };
  await writeTextAtomic(
    path.join(snapshotDir, 'backup-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return { snapshotDir, manifest };
}

async function restoreProfileSnapshotFiles(profileDir, snapshotDir) {
  const manifestPath = path.join(snapshotDir, 'backup-manifest.json');
  if (!(await pathExists(manifestPath))) {
    throw new Error(`Backup manifest not found: ${manifestPath}`);
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  for (const [rel, meta] of Object.entries(manifest.files ?? {})) {
    const targetPath = path.join(profileDir, rel);
    if (meta?.present) {
      const backupFile = path.join(snapshotDir, rel);
      const actualHash = await sha256File(backupFile);
      if (meta.sha256 && actualHash !== meta.sha256) {
        throw new Error(
          `Backup integrity check failed for ${backupFile} (expected ${meta.sha256}, got ${actualHash})`,
        );
      }
      const text = await readFile(backupFile, 'utf8');
      await writeTextAtomic(targetPath, text);
    } else {
      await rm(targetPath, { force: true });
    }
  }
  return manifest;
}

/**
 * Safely backs up the target DSH profile, packs the plugin tarball, installs it offline,
 * appends `dsh-plugin-comfy-scratch` to `dsh.profile.bundles`, and writes the `cordis.patch.yml` block.
 */
export async function mountPluginToDshProfile(options = {}) {
  const statusBefore = await inspectDshProfile(options);
  const { pluginRoot, toolchain, plannedBackend } = statusBefore;

  if (!statusBefore.profileInitialized) {
    throw new Error(
      `DSH profile 未初始化（缺少 ${path.join(toolchain.profileDir, 'package.json')}）。请先打开一次 DSH NEXT 完成初始化并彻底退出后再挂载。`,
    );
  }
  if (!statusBefore.pluginBuildReady) {
    throw new Error(
      `插件构建产物缺失（${path.join(pluginRoot, 'dist')}），请先执行 npm run build。`,
    );
  }

  if (options.dryRun) {
    return {
      dryRun: true,
      profileDir: toolchain.profileDir,
      plannedBackend,
      toolchainSource: toolchain.source,
    };
  }

  if (toolchain.profile === 'desktop' && statusBefore.desktopRunning && !options.allowLiveProcess) {
    throw new Error(
      '检测到 DSH NEXT.exe 正在运行。为避免宿主锁冲突或退出时覆盖配置，请先完全退出 DSH NEXT（含托盘图标）后再执行 npm run dsh:mount。',
    );
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // Remove any failed prior mount snapshots before judging clean baseline
  if (
    !statusBefore.hasBaselineBackup &&
    !statusBefore.dependencySpec &&
    !statusBefore.inProfileBundles
  ) {
    await createProfileBackupSnapshot(toolchain.profileDir, 'baseline-pre-mount');
  }
  const { snapshotDir } = await createProfileBackupSnapshot(
    toolchain.profileDir,
    `mount-${stamp}`,
  );

  const packTarball = options.packRunner ?? defaultPackPluginTarball;
  const extractTarball = options.extractRunner ?? defaultExtractPluginTarball;

  try {
    await ensureSharedStorageLayout(plannedBackend.comfySharedDir);

    const localBundlesDir = path.join(toolchain.profileDir, '.local-bundles');
    const tarballPath = await packTarball(pluginRoot, localBundlesDir);
    const relTarball = path.relative(toolchain.profileDir, tarballPath).replace(/\\/g, '/');
    const fileSpec = `file:${relTarball}`;

    // Materialize self-contained zero-dependency bundle atomically into `node_modules/dsh-plugin-comfy-scratch`
    // without touching `pnpm-lock.yaml` or re-fetching unrelated third-party GitHub tarballs!
    const targetModuleDir = path.join(toolchain.profileDir, 'node_modules', PLUGIN_NAME);
    if (options.pnpmRunner) {
      await options.pnpmRunner(toolchain, toolchain.profileDir, ['add', '--save-exact', fileSpec]);
    } else {
      await extractTarball(tarballPath, targetModuleDir);
    }

    const pkgPath = path.join(toolchain.profileDir, 'package.json');
    const prevPkgRaw = await readFile(pkgPath, 'utf8');
    const pkg = JSON.parse(prevPkgRaw);
    pkg.dependencies = {
      ...(pkg.dependencies ?? {}),
      [PLUGIN_NAME]: fileSpec,
    };
    const currentBundles = Array.isArray(pkg?.dsh?.profile?.bundles)
      ? [...pkg.dsh.profile.bundles]
      : [];
    if (!currentBundles.includes(PLUGIN_NAME)) {
      currentBundles.push(PLUGIN_NAME);
    }
    pkg.dsh = {
      ...(pkg.dsh ?? {}),
      profile: {
        ...(pkg.dsh?.profile ?? {}),
        bundles: currentBundles,
      },
    };
    const nextPkgRaw = `${JSON.stringify(pkg, null, 2)}\n`;
    if (nextPkgRaw !== prevPkgRaw) {
      await writeTextAtomic(pkgPath, nextPkgRaw);
    }

    const patchPath = path.join(toolchain.profileDir, 'cordis.patch.yml');
    const existingYaml = (await pathExists(patchPath)) ? await readFile(patchPath, 'utf8') : '';
    const updatedYaml = upsertManagedCordisPatch(existingYaml, plannedBackend);
    if (updatedYaml !== existingYaml) {
      await writeTextAtomic(patchPath, updatedYaml);
    }

    const statusAfter = await inspectDshProfile(options);
    if (!statusAfter.mounted) {
      throw new Error(
        `挂载后校验未通过：dependency=${String(statusAfter.dependencySpec)}, inBundles=${String(statusAfter.inProfileBundles)}, artifacts=${String(statusAfter.installedArtifactsReady)}`,
      );
    }

    return {
      dryRun: false,
      profileDir: toolchain.profileDir,
      tarballPath,
      backupDir: snapshotDir,
      plannedBackend,
      statusAfter,
    };
  } catch (err) {
    await restoreProfileSnapshotFiles(toolchain.profileDir, snapshotDir).catch(() => {});
    throw err;
  }
}

/**
 * Cleanly unmounts `dsh-plugin-comfy-scratch` from the target DSH profile
 * (or restores the exact SHA-256 verified `baseline-pre-mount` snapshot when `restoreBaselineBackup: true`).
 */
export async function unmountPluginFromDshProfile(options = {}) {
  const statusBefore = await inspectDshProfile(options);
  const { toolchain } = statusBefore;

  if (!statusBefore.profileInitialized) {
    throw new Error(`DSH profile 未找到：${toolchain.profileDir}`);
  }

  if (options.dryRun) {
    return {
      dryRun: true,
      profileDir: toolchain.profileDir,
      restoreBaselineBackup: Boolean(options.restoreBaselineBackup),
    };
  }

  if (toolchain.profile === 'desktop' && statusBefore.desktopRunning && !options.allowLiveProcess) {
    throw new Error(
      '检测到 DSH NEXT.exe 正在运行。请先完全退出 DSH NEXT（含托盘图标）后再执行 npm run dsh:unmount。',
    );
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await createProfileBackupSnapshot(toolchain.profileDir, `pre-unmount-${stamp}`);

  const baselineDir = path.join(
    toolchain.profileDir,
    '.comfy-scratch-backups',
    'baseline-pre-mount',
  );
  const targetModuleDir = path.join(toolchain.profileDir, 'node_modules', PLUGIN_NAME);

  if (options.restoreBaselineBackup) {
    if (!(await pathExists(path.join(baselineDir, 'backup-manifest.json')))) {
      throw new Error(`未找到首次挂载前基线备份：${baselineDir}`);
    }
    const manifest = await restoreProfileSnapshotFiles(toolchain.profileDir, baselineDir);
    await rm(targetModuleDir, { recursive: true, force: true });
    if (options.pnpmRunner) {
      const hadLock = Boolean(manifest.files?.['pnpm-lock.yaml']?.present);
      await options.pnpmRunner(
        toolchain,
        toolchain.profileDir,
        hadLock ? ['install', '--frozen-lockfile'] : ['install', '--config.lockfile=false'],
      );
    }
  } else {
    // 1. Remove from `dsh.profile.bundles` and `dependencies` in `package.json`
    const pkgPath = path.join(toolchain.profileDir, 'package.json');
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    const hadDep = Boolean(pkg?.dependencies?.[PLUGIN_NAME]);
    if (pkg?.dependencies && PLUGIN_NAME in pkg.dependencies) {
      delete pkg.dependencies[PLUGIN_NAME];
    }
    if (Array.isArray(pkg?.dsh?.profile?.bundles)) {
      pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== PLUGIN_NAME);
    }
    await writeTextAtomic(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

    // 2. Remove managed `comfy-scratch` override from `cordis.patch.yml`
    const patchPath = path.join(toolchain.profileDir, 'cordis.patch.yml');
    if (await pathExists(patchPath)) {
      const existingYaml = await readFile(patchPath, 'utf8');
      const cleanedYaml = removeManagedCordisPatch(existingYaml);
      await writeTextAtomic(patchPath, cleanedYaml);
    }

    // 3. Remove self-contained module directory (or invoke custom pnpmRunner when injected)
    if (hadDep && options.pnpmRunner) {
      await options.pnpmRunner(toolchain, toolchain.profileDir, ['remove', PLUGIN_NAME]);
    } else {
      await rm(targetModuleDir, { recursive: true, force: true });
    }
  }

  // Clean local packed tarball cache
  const localBundlesDir = path.join(toolchain.profileDir, '.local-bundles');
  if (await pathExists(localBundlesDir)) {
    const files = await readdir(localBundlesDir);
    for (const f of files) {
      if (f.startsWith(`${PLUGIN_NAME}-`) && f.endsWith('.tgz')) {
        await rm(path.join(localBundlesDir, f), { force: true });
      }
    }
    const remaining = await readdir(localBundlesDir);
    if (remaining.length === 0) {
      await rm(localBundlesDir, { recursive: true, force: true });
    }
  }

  if (options.purgeSharedData) {
    const defaultLocalShared = path.join(toolchain.dshHome, 'storages', 'comfy-scratch-shared');
    await rm(defaultLocalShared, { recursive: true, force: true });
  }

  const statusAfter = await inspectDshProfile(options);
  return {
    dryRun: false,
    profileDir: toolchain.profileDir,
    restoredBaseline: Boolean(options.restoreBaselineBackup),
    statusAfter,
  };
}

function parseCliArgs(argv) {
  const [command = 'status', ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--restore-backup') opts.restoreBaselineBackup = true;
    else if (arg === '--purge-data') opts.purgeSharedData = true;
    else if (arg === '--allow-live-process') opts.allowLiveProcess = true;
    else if (arg === '--mode' && rest[i + 1]) {
      opts.mode = rest[i + 1];
      i += 1;
    } else if (arg === '--profile' && rest[i + 1]) {
      opts.profile = rest[i + 1];
      i += 1;
    } else if (arg === '--profile-dir' && rest[i + 1]) {
      opts.profileDir = rest[i + 1];
      i += 1;
    } else if (arg === '--dsh-home' && rest[i + 1]) {
      opts.dshHome = rest[i + 1];
      i += 1;
    } else if (arg === '--shared-dir' && rest[i + 1]) {
      opts.comfySharedDir = rest[i + 1];
      i += 1;
    } else if (arg === '--install-dir' && rest[i + 1]) {
      opts.comfyInstallDir = rest[i + 1];
      i += 1;
    } else if (arg === '--base-url' && rest[i + 1]) {
      opts.comfyBaseUrl = rest[i + 1];
      i += 1;
    } else if (arg === '--gpu' && rest[i + 1]) {
      opts.hardwareProfile = rest[i + 1];
      i += 1;
    } else if (arg === '--python-exec' && rest[i + 1]) {
      opts.pythonExecPath = rest[i + 1];
      i += 1;
    } else if (arg === '--distro-dir' && rest[i + 1]) {
      opts.distroDir = rest[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { command, opts };
}

/**
 * Ultra-fast (<80ms) in-place artifact sync when `dsh-plugin-comfy-scratch` is already mounted.
 * Copies only the single-file runtime bundles + manifest into `node_modules/dsh-plugin-comfy-scratch`
 * without touching `package.json` or `cordis.patch.yml` mtime (preventing slow profile graph rebuilds).
 */
export async function fastSyncPluginToDshProfile(options = {}) {
  const statusBefore = await inspectDshProfile(options);
  const { pluginRoot, toolchain } = statusBefore;

  if (!statusBefore.pluginBuildReady) {
    throw new Error(
      `插件构建产物缺失（${path.join(pluginRoot, 'dist')}），请先执行 npm run build。`,
    );
  }
  if (!statusBefore.mounted) {
    return mountPluginToDshProfile(options);
  }
  if (toolchain.profile === 'desktop' && statusBefore.desktopRunning && !options.allowLiveProcess) {
    throw new Error(
      '检测到 DSH NEXT.exe 正在运行。请先完全退出 DSH NEXT 后再执行 npm run dsh:fast-sync。',
    );
  }
  if (options.dryRun) {
    return {
      dryRun: true,
      fastSync: true,
      profileDir: toolchain.profileDir,
    };
  }

  const targetModuleDir = path.join(toolchain.profileDir, 'node_modules', PLUGIN_NAME);
  await rm(targetModuleDir, { recursive: true, force: true });
  const syncRelFiles = [
    'dist/host/index.js',
    'dist/host/index.d.ts',
    'dist/client.js',
    'dist/client/index.d.ts',
    'locale/zh.json',
    'locale/en.json',
    'cordis.patch.yml',
    'README.md',
    'package.json',
  ];
  let syncedFiles = 0;
  for (const rel of syncRelFiles) {
    const src = path.join(pluginRoot, rel);
    if (await pathExists(src)) {
      const dst = path.join(targetModuleDir, rel);
      await mkdir(path.dirname(dst), { recursive: true });
      await copyFile(src, dst);
      syncedFiles += 1;
    }
  }

  const statusAfter = await inspectDshProfile(options);
  return {
    dryRun: false,
    fastSync: true,
    syncedFiles,
    profileDir: toolchain.profileDir,
    targetModuleDir,
    statusAfter,
  };
}

async function runCliMain() {
  const { command, opts } = parseCliArgs(process.argv.slice(2));
  if (command === 'status') {
    const report = await inspectDshProfile(opts);
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (command === 'mount') {
    const res = await mountPluginToDshProfile(opts);
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (command === 'fast-sync') {
    const res = await fastSyncPluginToDshProfile(opts);
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (command === 'unmount') {
    const res = await unmountPluginFromDshProfile(opts);
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  throw new Error(`Usage: node scripts/dsh-profile-mount.mjs <status|mount|fast-sync|unmount> [options]`);
}

const isDirectEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runCliMain().catch((err) => {
    console.error(`[dsh-profile-mount] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
