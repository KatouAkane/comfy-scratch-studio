import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  copyFile,
  lstat,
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

async function writeBytesAtomic(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tempPath, content);
    await rename(tempPath, filePath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function writeTextAtomic(filePath, content) {
  await writeBytesAtomic(filePath, Buffer.from(content, 'utf8'));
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

  // 3. Common Windows DSH NEXT install locations (`%LOCALAPPDATA%` & C:/D:/E: Program Files)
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
  if (process.platform === 'win32') {
    for (const drive of ['C:', 'D:', 'E:', 'F:']) {
      runtimeCandidates.push(
        path.join(
          `${drive}\\`,
          'Program Files',
          'DSH NEXT',
          'resources',
          'runtime',
          'x64',
          'primary-runtime',
          'dependencies',
        ),
        path.join(
          `${drive}\\`,
          'Users',
          os.userInfo().username,
          'AppData',
          'Local',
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

  const explicitTarballPath =
    typeof options.tarballPath === 'string' && options.tarballPath.trim()
      ? path.resolve(options.tarballPath.trim())
      : null;

  const pluginBuildReady = explicitTarballPath
    ? await pathExists(explicitTarballPath)
    : (await pathExists(path.join(pluginRoot, 'dist', 'host', 'index.js'))) &&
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

export const TRACKED_PROFILE_FILES = Object.freeze([
  'package.json',
  'pnpm-lock.yaml',
  'cordis.patch.yml',
]);
const TRACKED_PROFILE_FILE_SET = new Set(TRACKED_PROFILE_FILES);

function isStrictChildPath(rootDir, candidatePath) {
  const rel = path.relative(rootDir, candidatePath);
  if (!rel || rel === '.' || rel === '..') return false;
  if (rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

async function createProfileBackupSnapshot(profileDir, snapshotName) {
  const snapshotDir = path.join(profileDir, '.comfy-scratch-backups', snapshotName);
  await mkdir(snapshotDir, { recursive: true });
  const manifestFiles = {};

  for (const rel of TRACKED_PROFILE_FILES) {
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

async function prepareProfileSnapshotRestore(profileDir, snapshotDir) {
  const resolvedProfile = path.resolve(profileDir);
  const resolvedSnapshot = path.resolve(snapshotDir);
  const profileLstat = await lstat(resolvedProfile);
  if (profileLstat.isSymbolicLink() || !profileLstat.isDirectory()) {
    throw new Error(`Profile directory is a symlink/junction or not a directory: ${resolvedProfile}`);
  }
  const realProfileDir = await realpath(resolvedProfile);

  // R2-10: If snapshotDir lies under profileDir, verify every intermediate segment (e.g. `.comfy-scratch-backups`)
  // has NO symlinks/junctions before reading the manifest!
  if (isStrictChildPath(resolvedProfile, resolvedSnapshot)) {
    const relSegs = path
      .relative(resolvedProfile, resolvedSnapshot)
      .split(path.sep)
      .filter((s) => s.length > 0);
    let walk = resolvedProfile;
    for (const seg of relSegs) {
      walk = path.join(walk, seg);
      const segStat = await lstat(walk);
      if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
        throw new Error(`Snapshot ancestor is a symlink/junction or not a directory: ${walk}`);
      }
    }
  } else {
    const snapshotLstat = await lstat(resolvedSnapshot);
    if (snapshotLstat.isSymbolicLink() || !snapshotLstat.isDirectory()) {
      throw new Error(`Snapshot directory is a symlink/junction or not a directory: ${resolvedSnapshot}`);
    }
  }
  const realSnapshotDir = await realpath(resolvedSnapshot);
  if (
    isStrictChildPath(resolvedProfile, resolvedSnapshot) &&
    !isStrictChildPath(realProfileDir, realSnapshotDir)
  ) {
    throw new Error(`Snapshot directory escapes profile boundary: ${resolvedSnapshot}`);
  }

  const manifestPath = path.join(realSnapshotDir, 'backup-manifest.json');
  let manifestLstat;
  try {
    manifestLstat = await lstat(manifestPath);
  } catch {
    throw new Error(`Backup manifest not found: ${manifestPath}`);
  }
  if (manifestLstat.isSymbolicLink() || !manifestLstat.isFile()) {
    throw new Error(`Backup manifest must be a regular file (not symlink): ${manifestPath}`);
  }

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Backup manifest is malformed: expected JSON object');
  }
  const rawFiles = manifest.files;
  if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) {
    throw new Error('Backup manifest is malformed: missing files map');
  }

  // R2-10: Strictly validate the exact fixed tracked file set & every target boundary BEFORE ANY mutation!
  const manifestKeys = Object.keys(rawFiles);
  for (const key of manifestKeys) {
    if (
      !TRACKED_PROFILE_FILE_SET.has(key) ||
      key.includes('/') ||
      key.includes('\\') ||
      key.includes('\0') ||
      path.basename(key) !== key
    ) {
      throw new Error(`Backup manifest contains illegal or unknown file entry: ${key}`);
    }
  }
  for (const requiredKey of TRACKED_PROFILE_FILES) {
    if (!Object.prototype.hasOwnProperty.call(rawFiles, requiredKey)) {
      throw new Error(`Backup manifest is missing required tracked file entry: ${requiredKey}`);
    }
  }

  // R2-10 & R2-23: Pre-verify ALL files, mandatory SHA-256 digests, and read verified buffers + live rollback state
  // purely read-only BEFORE creating pre-unmount backup OR mutating profileDir!
  const validatedEntries = [];
  for (const rel of TRACKED_PROFILE_FILES) {
    const meta = rawFiles[rel];
    if (!meta || typeof meta !== 'object' || typeof meta.present !== 'boolean') {
      throw new Error(`Backup manifest entry for ${rel} is invalid`);
    }
    const targetPath = path.resolve(realProfileDir, rel);
    if (!isStrictChildPath(realProfileDir, targetPath)) {
      throw new Error(`Backup restore target escapes profile boundary: ${rel}`);
    }
    let liveExisted = false;
    let liveBytes = null;
    try {
      const targetSt = await lstat(targetPath);
      if (targetSt.isSymbolicLink() || !targetSt.isFile()) {
        throw new Error(`Backup restore target is a symlink/reparse point or non-file: ${targetPath}`);
      }
      liveExisted = true;
      liveBytes = await readFile(targetPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    if (meta.present) {
      const expectedHash =
        typeof meta.sha256 === 'string' ? meta.sha256.trim().toLowerCase() : '';
      if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
        throw new Error(
          `Backup manifest missing required valid sha256 digest for present file ${rel}`,
        );
      }
      const backupFile = path.resolve(realSnapshotDir, rel);
      if (!isStrictChildPath(realSnapshotDir, backupFile)) {
        throw new Error(`Backup source file escapes snapshot boundary: ${rel}`);
      }
      const backupSt = await lstat(backupFile);
      if (backupSt.isSymbolicLink() || !backupSt.isFile()) {
        throw new Error(`Backup source file is a symlink/reparse point or non-file: ${backupFile}`);
      }
      const backupBytes = await readFile(backupFile);
      const actualHash = createHash('sha256').update(backupBytes).digest('hex');
      if (actualHash !== expectedHash) {
        throw new Error(
          `Backup integrity check failed for ${backupFile} (expected ${expectedHash}, got ${actualHash})`,
        );
      }
      validatedEntries.push({
        rel,
        meta,
        targetPath,
        backupFile,
        backupBytes,
        liveExisted,
        liveBytes,
      });
    } else {
      if (meta.sha256 !== null && meta.sha256 !== undefined) {
        throw new Error(`Backup manifest entry for absent file ${rel} must have null sha256`);
      }
      validatedEntries.push({
        rel,
        meta,
        targetPath,
        backupFile: null,
        backupBytes: null,
        liveExisted,
        liveBytes,
      });
    }
  }

  return {
    manifest,
    validatedEntries,
    realProfileDir,
    realSnapshotDir,
  };
}

async function applyPreparedProfileSnapshotRestore(plan) {
  const { manifest, validatedEntries } = plan;
  const appliedEntries = [];
  try {
    for (const item of validatedEntries) {
      try {
        const curSt = await lstat(item.targetPath);
        if (curSt.isSymbolicLink() || !curSt.isFile()) {
          throw new Error(
            `Backup restore target became symlink/reparse point or non-file before apply: ${item.targetPath}`,
          );
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }

      if (item.meta.present) {
        await writeBytesAtomic(item.targetPath, item.backupBytes);
      } else {
        await rm(item.targetPath, { force: true });
      }
      appliedEntries.push(item);
    }
  } catch (applyErr) {
    for (let i = appliedEntries.length - 1; i >= 0; i -= 1) {
      const prev = appliedEntries[i];
      try {
        if (prev.liveExisted && prev.liveBytes !== null) {
          await writeBytesAtomic(prev.targetPath, prev.liveBytes);
        } else {
          await rm(prev.targetPath, { force: true });
        }
      } catch {
        // best-effort rollback
      }
    }
    throw applyErr;
  }
  return manifest;
}

async function restoreProfileSnapshotFiles(profileDir, snapshotDir) {
  const plan = await prepareProfileSnapshotRestore(profileDir, snapshotDir);
  return await applyPreparedProfileSnapshotRestore(plan);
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
    if (options.tarballPath) {
      throw new Error(`未找到指定的预编译安装包（${path.resolve(options.tarballPath)}）。`);
    }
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
    await mkdir(localBundlesDir, { recursive: true });

    let tarballPath;
    if (typeof options.tarballPath === 'string' && options.tarballPath.trim()) {
      const srcTgz = path.resolve(options.tarballPath.trim());
      const srcSt = await lstat(srcTgz);
      if (srcSt.isSymbolicLink() || !srcSt.isFile() || !/\.(?:tgz|tar\.gz)$/i.test(srcTgz)) {
        throw new Error(`预编译安装包无效或不是普通 .tgz 文件：${srcTgz}`);
      }
      const destTgz = path.join(localBundlesDir, path.basename(srcTgz));
      if (path.resolve(srcTgz) !== path.resolve(destTgz)) {
        await copyFile(srcTgz, destTgz);
      }
      tarballPath = destTgz;
    } else {
      tarballPath = await packTarball(pluginRoot, localBundlesDir);
    }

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

    // Remove superseded old version tarballs in `.local-bundles` after successful extraction
    if (await pathExists(localBundlesDir)) {
      const bundleEntries = await readdir(localBundlesDir);
      for (const fname of bundleEntries) {
        if (
          fname.startsWith(`${PLUGIN_NAME}-`) &&
          fname.endsWith('.tgz') &&
          fname !== path.basename(tarballPath)
        ) {
          await rm(path.join(localBundlesDir, fname), { force: true }).catch(() => {});
        }
      }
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

    const hasExplicitBackendOverride = Boolean(
      options.mode ||
        options.distroDir ||
        options.comfySharedDir ||
        options.comfyInstallDir ||
        options.comfyBaseUrl ||
        options.hardwareProfile ||
        options.pythonExecPath,
    );
    const patchPath = path.join(toolchain.profileDir, 'cordis.patch.yml');
    const existingYaml = (await pathExists(patchPath)) ? await readFile(patchPath, 'utf8') : '';
    if (!statusBefore.hasCordisPatchBlock || hasExplicitBackendOverride) {
      const updatedYaml = upsertManagedCordisPatch(existingYaml, plannedBackend);
      if (updatedYaml !== existingYaml) {
        await writeTextAtomic(patchPath, updatedYaml);
      }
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

async function assertProfileCleanupDirectory(profileDir, directory) {
  const relative = path.relative(profileDir, directory);
  if (!isStrictChildPath(profileDir, directory)) throw new Error('Cleanup directory escapes Profile');
  let current = profileDir;
  for (const segment of ['', ...relative.split(path.sep)]) {
    current = path.join(current, segment);
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Profile cleanup requires an ordinary directory: ${current}`);
      }
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      throw err;
    }
  }
}

/** Unmount the plugin, optionally restoring the verified pre-mount Profile snapshot. */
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

  const baselineDir = path.join(
    toolchain.profileDir,
    '.comfy-scratch-backups',
    'baseline-pre-mount',
  );
  const targetModuleDir = path.join(toolchain.profileDir, 'node_modules', PLUGIN_NAME);

  const localBundlesDir = path.join(toolchain.profileDir, '.local-bundles');
  await assertProfileCleanupDirectory(toolchain.profileDir, targetModuleDir);
  await assertProfileCleanupDirectory(toolchain.profileDir, localBundlesDir);

  if (options.restoreBaselineBackup) {
    if (!(await pathExists(path.join(baselineDir, 'backup-manifest.json')))) {
      throw new Error(`未找到首次挂载前基线备份：${baselineDir}`);
    }
    // R2-10: Purely read-only pre-verification of manifest, fixed file set, target boundaries,
    // and ALL SHA-256 digests BEFORE creating `pre-unmount-*` backup or writing anything!
    const restorePlan = await prepareProfileSnapshotRestore(toolchain.profileDir, baselineDir);

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await createProfileBackupSnapshot(toolchain.profileDir, `pre-unmount-${stamp}`);

    const manifest = await applyPreparedProfileSnapshotRestore(restorePlan);
    await assertProfileCleanupDirectory(toolchain.profileDir, targetModuleDir);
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
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await createProfileBackupSnapshot(toolchain.profileDir, `pre-unmount-${stamp}`);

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
    await assertProfileCleanupDirectory(toolchain.profileDir, targetModuleDir);
    if (hadDep && options.pnpmRunner) {
      await options.pnpmRunner(toolchain, toolchain.profileDir, ['remove', PLUGIN_NAME]);
    } else {
      await rm(targetModuleDir, { recursive: true, force: true });
    }
  }

  // Clean local packed tarball cache
  await assertProfileCleanupDirectory(toolchain.profileDir, localBundlesDir);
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
    } else if (arg === '--tarball' && rest[i + 1]) {
      opts.tarballPath = rest[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { command, opts };
}

const FAST_SYNC_REQUIRED_FILES = [
  'dist/host/index.js',
  'dist/client.js',
  'locale/zh.json',
  'locale/en.json',
  'cordis.patch.yml',
  'README.md',
  'package.json',
];

const FAST_SYNC_OPTIONAL_FILES = [
  'dist/host/index.d.ts',
  'dist/client/index.d.ts',
  'icon.svg',
  'LICENSE',
];

/**
 * Ultra-fast in-place artifact sync when `dsh-plugin-comfy-scratch` is already mounted.
 * R2-24: Stages and verifies the complete runtime bundle on the same volume BEFORE swapping
 * `node_modules/dsh-plugin-comfy-scratch`, preserving the old working package on any missing
 * file, copy error, or rename failure.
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

  const copyFileFn = options.copyFileImpl ?? copyFile;
  const renameFn = options.renameImpl ?? rename;

  // 1. Pre-verify every required source artifact exists and is a regular non-empty file
  const sourceManifest = [];
  for (const rel of FAST_SYNC_REQUIRED_FILES) {
    const src = path.join(pluginRoot, rel);
    let st;
    try {
      st = await lstat(src);
    } catch {
      throw new Error(`fast-sync 拦截：源目录缺少必需运行时文件 ${rel}（拒绝破坏当前已安装版本）。`);
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
      throw new Error(`fast-sync 拦截：源运行时文件 ${rel} 非有效普通文件或为空。`);
    }
    sourceManifest.push({ rel, src, expectedSize: st.size, required: true });
  }
  for (const rel of FAST_SYNC_OPTIONAL_FILES) {
    const src = path.join(pluginRoot, rel);
    try {
      const st = await lstat(src);
      if (!st.isSymbolicLink() && st.isFile()) {
        sourceManifest.push({ rel, src, expectedSize: st.size, required: false });
      }
    } catch {
      // optional declaration file omitted
    }
  }

  // Validate source package.json before staging
  const srcPkgRaw = await readFile(path.join(pluginRoot, 'package.json'), 'utf8');
  let srcPkg;
  try {
    srcPkg = JSON.parse(srcPkgRaw);
  } catch (err) {
    throw new Error(`fast-sync 拦截：源 package.json 无法解析（${err instanceof Error ? err.message : String(err)}）。`);
  }
  if (!srcPkg || srcPkg.name !== PLUGIN_NAME) {
    throw new Error(`fast-sync 拦截：源 package.json 名称不匹配（期望 ${PLUGIN_NAME}）。`);
  }

  const nodeModulesDir = path.join(toolchain.profileDir, 'node_modules');
  await mkdir(nodeModulesDir, { recursive: true });
  const targetModuleDir = path.join(nodeModulesDir, PLUGIN_NAME);
  const nonce = `${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const stageDir = path.join(nodeModulesDir, `.${PLUGIN_NAME}.fast-sync-stage-${nonce}`);
  const backupDir = path.join(nodeModulesDir, `.${PLUGIN_NAME}.fast-sync-prev-${nonce}`);

  let syncedFiles = 0;
  try {
    // 2. Stage complete new bundle on the same volume (leaving targetModuleDir completely untouched!)
    await mkdir(stageDir, { recursive: true });
    for (const entry of sourceManifest) {
      const dst = path.join(stageDir, entry.rel);
      await mkdir(path.dirname(dst), { recursive: true });
      await copyFileFn(entry.src, dst);
      syncedFiles += 1;
    }

    // 3. Verify staged bundle completeness & integrity before switching
    for (const entry of sourceManifest) {
      if (!entry.required) continue;
      const stagedFile = path.join(stageDir, entry.rel);
      const st = await lstat(stagedFile);
      if (st.isSymbolicLink() || !st.isFile() || st.size !== entry.expectedSize) {
        throw new Error(
          `fast-sync 校验失败：暂存文件 ${entry.rel} 缺失或大小不一致（期望 ${entry.expectedSize}B，实际 ${st.size}B）。`,
        );
      }
    }
    const stagedPkg = JSON.parse(await readFile(path.join(stageDir, 'package.json'), 'utf8'));
    if (!stagedPkg || stagedPkg.name !== PLUGIN_NAME) {
      throw new Error('fast-sync 校验失败：暂存包 package.json 无效。');
    }

    // 4. Atomic-style directory swap with rollback to previous working bundle on failure
    const hadExistingTarget = await pathExists(targetModuleDir);
    let movedTargetToBackup = false;
    try {
      if (hadExistingTarget) {
        await renameFn(targetModuleDir, backupDir);
        movedTargetToBackup = true;
      }
      await renameFn(stageDir, targetModuleDir);
    } catch (swapErr) {
      if (movedTargetToBackup && !(await pathExists(targetModuleDir))) {
        await renameFn(backupDir, targetModuleDir).catch(() => {});
      }
      throw swapErr;
    }

    if (movedTargetToBackup) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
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
