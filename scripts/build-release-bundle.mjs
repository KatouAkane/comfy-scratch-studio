import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateRawSync } from 'node:zlib';
import { buildMarketIndexObject } from './build-market-index.mjs';

const execFileAsync = promisify(execFile);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* -------------------------------------------------------------------------- */
/* Pure-Node IEEE 802.3 CRC-32 & Standard PKZIP Builder (Zero External Deps)  */
/* -------------------------------------------------------------------------- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Encodes an array of `{ name: string, data: Buffer, store?: boolean }` entries into a standard
 * UTF-8 PKZIP archive (`0x04034b50` + `0x02014b50` + `0x06054b50`) with zero external binaries.
 */
export function createZipArchiveBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const relName = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(relName, 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = crc32(rawData);

    const alreadyCompressed = entry.store === true || /\.(?:tgz|gz|zip|png)$/i.test(relName);
    const deflated = alreadyCompressed ? rawData : deflateRawSync(rawData, { level: 9 });
    const useDeflate = !alreadyCompressed && deflated.length < rawData.length;
    const compMethod = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawData;
    const gpFlag = 0x0800; // Bit 11: UTF-8 filename encoding

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(gpFlag, 6);
    localHeader.writeUInt16LE(compMethod, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5886, 12); // mod date (2026-04-06)
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(gpFlag, 8);
    centralHeader.writeUInt16LE(compMethod, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5886, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    localParts.push(localHeader, payload);
    centralParts.push(centralHeader);
    offset += localHeader.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function toCrlfUtf8NoBom(text) {
  return Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8');
}

export function buildInstallBatContent(tgzFilename) {
  // Pure ASCII header before chcp 65001 so Windows cmd.exe never misreads UTF-8 bytes
  return [
    '@echo off',
    'setlocal EnableDelayedExpansion',
    'chcp 65001 >nul',
    'title Comfy Scratch Studio - 一键安装或更新到 DSH NEXT',
    'echo ================================================================',
    'echo   Comfy 积木工坊 · 免环境一键安装 / 覆盖更新向导',
    'echo ================================================================',
    'echo.',
    'set "SCRIPT_DIR=%~dp0"',
    `set "TGZ_PATH=%SCRIPT_DIR%${tgzFilename}"`,
    'if not exist "%TGZ_PATH%" (',
    '  echo [错误] 未找到同目录下的插件包: ' + tgzFilename,
    '  echo 请先将整个压缩包完整解压到普通文件夹后再双击运行！',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'set "DSH_HOME_DIR=%DSH_HOME%"',
    'if "%DSH_HOME_DIR%"=="" set "DSH_HOME_DIR=%USERPROFILE%\\.dsh"',
    'set "NODE_EXE="',
    '',
    'if exist "%DSH_HOME_DIR%\\profiles\\node_modules\\dsh-desktop-next\\..\\runtime\\x64\\primary-runtime\\dependencies\\node\\bin\\node.exe" (',
    '  set "NODE_EXE=%DSH_HOME_DIR%\\profiles\\node_modules\\dsh-desktop-next\\..\\runtime\\x64\\primary-runtime\\dependencies\\node\\bin\\node.exe"',
    ')',
    'if "%NODE_EXE%"=="" if exist "%DSH_HOME_DIR%\\dsh-runtimes\\dsh-next-primary-runtime\\dependencies\\node\\bin\\node.exe" (',
    '  set "NODE_EXE=%DSH_HOME_DIR%\\dsh-runtimes\\dsh-next-primary-runtime\\dependencies\\node\\bin\\node.exe"',
    ')',
    'if "%NODE_EXE%"=="" if exist "%LOCALAPPDATA%\\Programs\\DSH NEXT\\resources\\runtime\\x64\\primary-runtime\\dependencies\\node\\bin\\node.exe" (',
    '  set "NODE_EXE=%LOCALAPPDATA%\\Programs\\DSH NEXT\\resources\\runtime\\x64\\primary-runtime\\dependencies\\node\\bin\\node.exe"',
    ')',
    'if "%NODE_EXE%"=="" (',
    '  for %%D in (C D E F) do (',
    '    if "!NODE_EXE!"=="" if exist "%%D:\\Program Files\\DSH NEXT\\resources\\runtime\\x64\\primary-runtime\\dependencies\\node\\bin\\node.exe" (',
    '      set "NODE_EXE=%%D:\\Program Files\\DSH NEXT\\resources\\runtime\\x64\\primary-runtime\\dependencies\\node\\bin\\node.exe"',
    '    )',
    '  )',
    ')',
    'if "%NODE_EXE%"=="" (',
    '  where node.exe >nul 2>nul && set "NODE_EXE=node.exe"',
    ')',
    '',
    'if "%NODE_EXE%"=="" (',
    '  echo [错误] 未能定位到 DSH NEXT 内置运行时或 Node.js。',
    '  echo 请确认已安装并至少启动过一次 DSH NEXT 桌面端完成初始化！',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'echo [1/2] 正在检测 DSH NEXT 运行状态、创建 SHA-256 快照备份并挂载/更新插件...',
    'echo       (若提示 DSH NEXT 正在运行，请先彻底退出右下角托盘图标后重试)',
    'echo.',
    '"%NODE_EXE%" "%SCRIPT_DIR%dsh-profile-mount.mjs" mount --tarball "%TGZ_PATH%"',
    'if errorlevel 1 (',
    '  echo.',
    '  echo [未完成] 安装或更新未通过，原 DSH 配置保持完好未受损。请按上方中文提示处理后重试。',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'echo.',
    'echo ================================================================',
    'echo   [安装/更新成功！] 原有画廊作品与自定义模板已完整保留。',
    'echo   现在重新打开 DSH NEXT，即可在右侧栏或左侧导航使用「Comfy 积木工坊」！',
    'echo ================================================================',
    'pause',
    '',
  ].join('\n');
}

export function buildUninstallBatContent() {
  return [
    '@echo off',
    'setlocal EnableDelayedExpansion',
    'chcp 65001 >nul',
    'title Comfy Scratch Studio - 一键无损卸载',
    'echo ================================================================',
    'echo   Comfy 积木工坊 · 一键无损卸载 (保留已生成画廊作品与模板数据)',
    'echo ================================================================',
    'echo.',
    'set "SCRIPT_DIR=%~dp0"',
    'set "DSH_HOME_DIR=%DSH_HOME%"',
    'if "%DSH_HOME_DIR%"=="" set "DSH_HOME_DIR=%USERPROFILE%\\.dsh"',
    'set "NODE_EXE="',
    '',
    'if exist "%DSH_HOME_DIR%\\profiles\\node_modules\\dsh-desktop-next\\..\\runtime\\x64\\primary-runtime\\dependencies\\node\\bin\\node.exe" (',
    '  set "NODE_EXE=%DSH_HOME_DIR%\\profiles\\node_modules\\dsh-desktop-next\\..\\runtime\\x64\\primary-runtime\\dependencies\\node\\bin\\node.exe"',
    ')',
    'if "%NODE_EXE%"=="" if exist "%DSH_HOME_DIR%\\dsh-runtimes\\dsh-next-primary-runtime\\dependencies\\node\\bin\\node.exe" (',
    '  set "NODE_EXE=%DSH_HOME_DIR%\\dsh-runtimes\\dsh-next-primary-runtime\\dependencies\\node\\bin\\node.exe"',
    ')',
    'if "%NODE_EXE%"=="" if exist "%LOCALAPPDATA%\\Programs\\DSH NEXT\\resources\\runtime\\x64\\primary-runtime\\dependencies\\node\\bin\\node.exe" (',
    '  set "NODE_EXE=%LOCALAPPDATA%\\Programs\\DSH NEXT\\resources\\runtime\\x64\\primary-runtime\\dependencies\\node\\bin\\node.exe"',
    ')',
    'if "%NODE_EXE%"=="" (',
    '  where node.exe >nul 2>nul && set "NODE_EXE=node.exe"',
    ')',
    '',
    'if "%NODE_EXE%"=="" (',
    '  echo [错误] 未能定位到 DSH NEXT 内置运行时。',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    '"%NODE_EXE%" "%SCRIPT_DIR%dsh-profile-mount.mjs" unmount',
    'if errorlevel 1 (',
    '  echo.',
    '  echo [未完成] 请先完全退出 DSH NEXT（含右下角托盘图标）后再运行卸载。',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'echo.',
    'echo [卸载完成] 插件已从 DSH NEXT 干净移除，您的作品画廊与模型目录已安全保留。',
    'pause',
    '',
  ].join('\n');
}

function buildQuickStartTxt(version) {
  return [
    `Comfy Scratch Studio · Comfy 积木工坊 (dsh-plugin-comfy-scratch) v${version}`,
    '========================================================================',
    'Required Notice: Copyright (c) 2026 KatouAkane (https://github.com/KatouAkane/comfy-scratch-studio). 本软件采用 PolyForm-Noncommercial-1.0.0 非商业协议免费发布，严禁任何闲鱼/淘宝售卖、付费整合包捆绑或收费代装。如您付费购得请立即退款举报！',
    '',
    '版本定位：当前处于 0.x 公开抢先体验阶段（Early Access），面向全体创作者持续演进迭代，升级版本完整保留既有画廊作品、模板与自制积木。这是 DSH NEXT 插件包；独立桌面版和通用 MCP 版请从同一发行页下载。',
    '',
    '【方式一：在 DSH NEXT 软件内直接安装 / 更新（推荐）】',
    '1. 在「DSH NEXT -> 设置 -> 插件 -> 安装」粘贴官方最新版直链（或直接选择本目录内的 `' +
      `dsh-plugin-comfy-scratch-${version}.tgz` +
      '` 文件）：',
    '   https://github.com/KatouAkane/comfy-scratch-studio/releases/latest/download/dsh-plugin-comfy-scratch.tgz',
    '2. 若已同步发布至 npm，也可直接输入包名 `dsh-plugin-comfy-scratch` 免代理安装，并在「已安装」页一键点击「更新」。',
    '',
    '【方式二：纯离线免环境双击安装 / 覆盖更新（无需 Node.js / Git / Python）】',
    '1. 先完全退出 DSH NEXT 桌面端（包括右下角系统托盘图标）；',
    '2. 将本压缩包完整解压到任意文件夹，双击运行「一键安装或更新到DSH.bat」；',
    '3. 重新启动 DSH NEXT，点击右侧栏或左侧导航的「Comfy 积木工坊」即可开箱体验！',
    '   - 电脑没装 ComfyUI 也能直接用内置「零显存多显卡沙盒」体验全流程；',
    '   - 电脑已有秋叶绘世包 / 便携版 / Desktop，可在工坊顶栏「环境/底座」一键原位对接；',
    '   - 日后收到新版压缩包，退出 DSH 后再次双击「一键安装或更新到DSH.bat」即可无损升级，',
    '     画廊历史成图与自定义模板永久保留不丢失！',
    '',
    '【无损卸载】',
    '- 退出 DSH NEXT 后双击「一键卸载回滚.bat」（或在 DSH 插件设置页直接卸载）。',
    '',
  ].join('\n');
}

async function packNpmTarball(pkgRoot, outDir) {
  const bundledNpmCli = path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  const packArgs = ['pack', '--json', '--pack-destination', outDir];
  const { stdout } = existsSync(bundledNpmCli)
    ? await execFileAsync(process.execPath, [bundledNpmCli, ...packArgs], {
        cwd: pkgRoot,
        windowsHide: true,
        timeout: 60_000,
      })
    : await execFileAsync(
        process.platform === 'win32' ? 'cmd.exe' : 'npm',
        process.platform === 'win32'
          ? ['/d', '/s', '/c', `npm.cmd pack --json --pack-destination "${outDir}"`]
          : packArgs,
        {
          cwd: pkgRoot,
          windowsHide: true,
          timeout: 60_000,
        },
      );
  const trimmed = stdout.trim();
  const jsonStart = trimmed.indexOf('[');
  const parsed = JSON.parse(jsonStart >= 0 ? trimmed.slice(jsonStart) : trimmed);
  const filename = parsed?.[0]?.filename;
  if (!filename || typeof filename !== 'string') {
    throw new Error(`npm pack failed to output filename: ${stdout}`);
  }
  return path.join(outDir, filename);
}

async function sha256Hex(filePath) {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Builds the complete release artifact directory (`release-artifacts/`):
 * 1. `dsh-plugin-comfy-scratch-<version>.tgz` (versioned npm tarball)
 * 2. `dsh-plugin-comfy-scratch.tgz` (stable latest URL asset for DSH in-app install)
 * 3. `dsh-index.json` (DSH official `format: 1` plugin market index)
 * 4. `dsh-plugin-comfy-scratch-v<version>-win-installer.zip` (offline double-click `.bat` installer)
 * 5. `SHA256SUMS.txt`
 */
export async function buildReleaseBundle(options = {}) {
  const pkgRoot = path.resolve(options.pluginRoot ?? rootDir);
  const outDir = path.resolve(options.outDir ?? path.join(pkgRoot, 'release-artifacts'));

  for (const rel of ['dist/host/index.js', 'dist/client.js', 'icon.svg', 'LICENSE', 'cordis.patch.yml']) {
    const p = path.join(pkgRoot, rel);
    try {
      const st = await stat(p);
      if (!st.isFile() || st.size <= 0) throw new Error(`Empty artifact: ${rel}`);
    } catch {
      throw new Error(`Missing required build artifact "${rel}". Run "npm run build" first.`);
    }
  }

  const pkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
  const version = String(pkg.version).trim();

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const versionedTgzPath = await packNpmTarball(pkgRoot, outDir);
  const versionedTgzName = path.basename(versionedTgzPath);
  const stableTgzName = 'dsh-plugin-comfy-scratch.tgz';
  const stableTgzPath = path.join(outDir, stableTgzName);
  await copyFile(versionedTgzPath, stableTgzPath);

  const marketIndex = await buildMarketIndexObject({
    pluginRoot: pkgRoot,
    ...(options.marketSourceType ? { sourceType: options.marketSourceType } : {}),
    ...(options.repoUrl ? { repoUrl: options.repoUrl } : {}),
    ...(options.commit ? { commit: options.commit } : {}),
  });
  const marketIndexName = 'dsh-index.json';
  const marketIndexPath = path.join(outDir, marketIndexName);
  await writeFile(marketIndexPath, `${JSON.stringify(marketIndex, null, 2)}\n`, 'utf8');

  const tgzBytes = await readFile(versionedTgzPath);
  const mountScriptBytes = await readFile(path.join(pkgRoot, 'scripts', 'dsh-profile-mount.mjs'));
  const folderPrefix = `dsh-plugin-comfy-scratch-v${version}-installer`;

  const zipBytes = createZipArchiveBuffer([
    {
      name: `${folderPrefix}/${versionedTgzName}`,
      data: tgzBytes,
      store: true,
    },
    {
      name: `${folderPrefix}/dsh-profile-mount.mjs`,
      data: mountScriptBytes,
    },
    {
      name: `${folderPrefix}/一键安装或更新到DSH.bat`,
      data: toCrlfUtf8NoBom(buildInstallBatContent(versionedTgzName)),
    },
    {
      name: `${folderPrefix}/一键卸载回滚.bat`,
      data: toCrlfUtf8NoBom(buildUninstallBatContent()),
    },
    {
      name: `${folderPrefix}/开始使用说明.txt`,
      data: toCrlfUtf8NoBom(buildQuickStartTxt(version)),
    },
  ]);

  const installerZipName = `dsh-plugin-comfy-scratch-v${version}-win-installer.zip`;
  const installerZipPath = path.join(outDir, installerZipName);
  await writeFile(installerZipPath, zipBytes);

  // Package only the expected outputs, never a user-supplied portable runtime or profile.
  async function entries(dir, names) {
    return Promise.all(names.map(async name => {
      const data = await readFile(path.join(pkgRoot, 'dist', dir, name));
      if (!data.length || data.subarray(0, 3).equals(Buffer.from([239, 187, 191]))) {
        throw new Error(`Empty or BOM-prefixed output: ${dir}/${name}`);
      }
      return { name, data };
    }));
  }
  const agy = await entries('agy-plugin', [
    'plugin.json', 'mcp_config.json', 'assets/logo.svg', 'rules/AGENTS.md', 'server/index.mjs', 'ui/app.html',
  ]);
  if (JSON.parse(agy[0].data.toString()).version !== version) throw new Error('Rebuild AGY for this version');
  const standalone = await entries('standalone', [
    'app/standalone.mjs', 'app/ui/app.html', 'app/icon.svg', 'LICENSE', '开始使用说明.txt',
    'bootstrap.ps1', '启动 Comfy 积木工坊.vbs', '启动 Comfy 积木工坊.bat',
    'associations.ps1', 'Comfy积木工坊-国内免代理一键安装启动器.bat',
  ]);
  if (!standalone[1].data.equals(agy[5].data)) throw new Error('Inconsistent workbench builds');
  const agyZipName = `comfy-scratch-v${version}-agy-plugin.zip`;
  const standaloneZipName = `ComfyScratchStudio-v${version}-standalone-win.zip`;
  const agyZipPath = path.join(outDir, agyZipName);
  const standaloneZipPath = path.join(outDir, standaloneZipName);
  const standaloneZip = createZipArchiveBuffer(standalone);
  const launcherBytes = standalone.at(-1).data.length;
  console.log('[portable] zip_bytes=' + standaloneZip.length + ' launcher_bytes=' + launcherBytes +
    ' app_html_bytes=' + standalone[1].data.length + ' node_bundle_bytes=' + standalone[0].data.length);
  if (standaloneZip.length >= 1_000_000 || launcherBytes >= 8_000) throw new Error('Portable ZIP or launcher exceeds its decimal byte budget');
  await writeFile(standaloneZipPath, standaloneZip);
  await writeFile(agyZipPath, createZipArchiveBuffer([...agy, {
    name: '通用 MCP 配置.txt',
    data: toCrlfUtf8NoBom([
      '完整解压。Antigravity 以含 plugin.json 的目录为插件根。其他客户端需 Node 22，请替换示例绝对路径。',
      '{"mcpServers":{"studio":{"command":"node","args":["C:/ComfyScratch/server/index.mjs","--data-dir=C:/ComfyScratchData"]}}}',
      'VS Code 的 mcp.json 将 mcpServers 改为 servers。重启连接后调用 open_comfy_scratch。',
      '支持 MCP Apps 的客户端可内嵌显示，其他本地客户端自动打开伴随窗。仅后台使用可加 --no-open-window。',
      '',
    ].join('\n')),
  }, { name: 'LICENSE', data: await readFile(path.join(pkgRoot, 'LICENSE')) }]));

  const artifactNames = [versionedTgzName, stableTgzName, marketIndexName, installerZipName, agyZipName, standaloneZipName];
  const sumLines = [];
  for (const fname of artifactNames) {
    const digest = await sha256Hex(path.join(outDir, fname));
    sumLines.push(`${digest}  ${fname}`);
  }
  const sumsPath = path.join(outDir, 'SHA256SUMS.txt');
  await writeFile(sumsPath, `${sumLines.join('\n')}\n`, 'utf8');

  return {
    version,
    outDir,
    versionedTgzPath,
    stableTgzPath,
    marketIndexPath,
    installerZipPath,
    agyZipPath,
    standaloneZipPath,
    sumsPath,
  };
}

const isDirectEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const result = await buildReleaseBundle();
  console.log(JSON.stringify(result, null, 2));
}
