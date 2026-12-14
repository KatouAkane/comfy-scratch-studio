import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { buildAppHtml } from './build-agy.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = path.join(root, 'dist/standalone');
const source = path.join(root, 'src/adapters/standalone');
await rm(out, { recursive: true, force: true });
await mkdir(path.join(out, 'app/ui'), { recursive: true });
await esbuild.build({
  entryPoints: [path.join(source, 'index.ts')],
  outfile: path.join(out, 'app/standalone.mjs'),
  platform: 'node', format: 'esm', target: 'node20', bundle: true, legalComments: 'none',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});

function emit(name, content) {
  return writeFile(path.join(out, name), content.replace(/\r?\n/g, '\r\n'), 'utf8');
}
// Windows PowerShell 5.1 decodes BOM-less scripts in the system code page.
// Keep the script ASCII and decode only its Chinese string literals at runtime.
const ps = (await readFile(path.join(source, 'bootstrap.ps1'), 'utf8'))
  .replace(/'([^'\r\n]*[\u4e00-\u9fff][^'\r\n]*)'/g, (_, message) =>
    `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(message).toString('base64')}')))`);
await Promise.all([
  copyFile(path.join(root, 'icon.svg'), path.join(out, 'app/icon.svg')),
  copyFile(path.join(root, 'LICENSE'), path.join(out, 'LICENSE')),
  writeFile(path.join(out, 'app/ui/app.html'), await buildAppHtml()),
  emit('bootstrap.ps1', ps),
  emit('启动 Comfy 积木工坊.vbs', String.raw`Set sh = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")
ps = fs.BuildPath(fs.GetParentFolderName(WScript.ScriptFullName), "bootstrap.ps1")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps & """", 0, False
`),
  emit('启动 Comfy 积木工坊.bat', String.raw`@echo off
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0bootstrap.ps1" -Diagnostic
if errorlevel 1 pause
`),
  emit('开始使用说明.txt', `Comfy 积木工坊 v0.3.1（0.x 公开抢先体验版 / Early Access）· Windows x64
完整解压后双击「启动 Comfy 积木工坊.vbs」。若无法启动，双击同名 .bat 查看诊断。
优先复用本机 Node 20+。首次缺少运行时会下载并校验便携版，离线可预放 runtime/node.exe。
在环境设置中选择仿真练习或接入已有 ComfyUI。关闭全部窗口 15 秒后，工坊等待任务完成再退出。
状态位于 %APPDATA%\\ComfyScratchStudio\\state，画廊随共享目录保存。非商业使用条款见 LICENSE。
`),
]);
console.log('[build:standalone] dist/standalone ready');
