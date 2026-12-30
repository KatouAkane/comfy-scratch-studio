import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { inflateRawSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { buildReleaseBundle } from '../../scripts/build-release-bundle.mjs';

function unpack(zip: Buffer) {
  const files = new Map<string, Buffer>();
  let p = 0;
  while (zip.readUInt32LE(p) === 0x04034b50) {
    const n = zip.readUInt16LE(p + 26);
    const name = zip.toString('utf8', p + 30, p + 30 + n);
    expect(name).not.toMatch(/node\.exe|\.\.|^[/\\]|:/i);
    const start = p + 30 + n + zip.readUInt16LE(p + 28);
    const bytes = zip.subarray(start, start + zip.readUInt32LE(p + 18));
    const raw = zip.readUInt16LE(p + 8) === 8 ? inflateRawSync(bytes) : bytes;
    expect(raw.length).toBe(zip.readUInt32LE(p + 22));
    expect(raw.subarray(0, 3).toString('hex')).not.toBe('efbbbf');
    files.set(name, raw);
    p = start + bytes.length;
  }
  expect(zip.readUInt32LE(p)).toBe(0x02014b50);
  return files;
}

it('verifies all six digests, portable contents and a real isolated sidecar from the ZIP', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'cs-w8-release-'));
  try {
    const pack = await buildReleaseBundle({ outDir: path.join(tmp, 'out') });
    expect(pack.version).toBe('0.4.0');
    const sums = (await readFile(pack.sumsPath, 'utf8')).trim().split(/\r?\n/);
    expect(sums).toHaveLength(6);
    const names = (await readdir(pack.outDir)).filter(n => n !== 'SHA256SUMS.txt');
    expect(names).toHaveLength(6);
    for (const name of names) {
      const hash = createHash('sha256').update(await readFile(path.join(pack.outDir, name))).digest('hex');
      expect(sums).toContain(hash + '  ' + name);
    }
    const agy = unpack(await readFile(pack.agyZipPath));
    expect(agy.has('通用 MCP 配置.txt')).toBe(true);
    expect(agy.get('rules/AGENTS.md')?.toString()).toContain('open_comfy_scratch');
    const zip = await readFile(pack.standaloneZipPath);
    expect(zip.length).toBeLessThan(8 * 1024 * 1024);
    const files = unpack(zip);
    expect(zip.length).toBeLessThan(1_000_000);
    const launcher = 'Comfy积木工坊-国内免代理一键安装启动器.bat';
    const originalNames = ['app/standalone.mjs', 'app/ui/app.html', 'app/icon.svg', 'LICENSE', '开始使用说明.txt',
      'bootstrap.ps1', '启动 Comfy 积木工坊.vbs', '启动 Comfy 积木工坊.bat'];
    expect(originalNames.filter(name => files.has(name))).toHaveLength(8);
    expect(files.size).toBe(10);
    expect(files.get(launcher)!.byteLength).toBeLessThan(8_000);
    expect(files.get(launcher)!.toString()).toContain('-Domestic -Diagnostic');
    expect(files.get(launcher)!.toString()).not.toMatch(/npx|curl|Invoke-WebRequest|https?:/i);
    const register = files.get('associations.ps1')!.toString();
    expect(register).toMatch(/^[\x00-\x7f]+$/);
    for (const part of ['Software\\Classes', 'CurrentUser', '.csrecipe.json', '.cspack.zip', 'AppliesTo',
      'DefaultAppliesTo', 'ShouldProcess', 'System.FileName:~>', '"--open-file=%1"', 'Get-FileHash']) expect(register).toContain(part);
    expect(register).not.toMatch(/LocalMachine|UserChoice|HKLM|DeleteSubKeyTree|Invoke-WebRequest|cmd\.exe/i);
    expect(files.get('app/ui/app.html')!.equals(agy.get('ui/app.html')!)).toBe(true);
    console.info('G10 PORTABLE ZIP bytes', zip.length, 'BAT bytes', files.get(launcher)!.length);
    const ps = files.get('bootstrap.ps1')!.toString();
    expect(ps).toContain('7df0bc9375723f4a86b3aa1b7cc73342423d9677a8df4538aca31a049e309c29');
    expect(ps).toMatch(/Get-FileHash .*?-Algorithm SHA256/);
    expect(ps).toContain('[IO.File]::Move($tmp, $installed)');
    expect(ps).not.toMatch(/Move-Item[^\r\n]*\$installed[^\r\n]*-Force/i);
    expect(ps).toContain('f8d162c0641dcee512132f3bcf8a68169c7ecb852efd8e1a46c9fec5a0f469ed');
    expect(ps).not.toMatch(/SetEnvironmentVariable|\$env:Path\s*=|Set-ItemProperty/i);
    expect(files.get('启动 Comfy 积木工坊.bat')!.toString()).toMatch(/^@echo off\r\nchcp 65001 >nul/);
    expect(files.get('启动 Comfy 积木工坊.vbs')!.toString()).toContain('-WindowStyle Hidden');
    for (const [name, bytes] of files) {
      const dest = path.join(tmp, name);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, bytes);
    }
    const dataDir = path.join(tmp, 'data');
    const child = spawn(process.execPath, ['app/standalone.mjs', '--tauri-sidecar',
      '--no-auto-discover', '--data-dir=' + dataDir], {
      cwd: tmp, windowsHide: true, env: { ...process.env, APPDATA: tmp, DSH_HOME: tmp, COMFY_SCRATCH_NO_BROWSER: '1' },
    });
    const exited = once(child, 'exit');
    let error = '';
    child.stderr.on('data', chunk => { error += chunk; });
    try {
      const lines = createInterface({ input: child.stdout });
      const first = await Promise.race([once(lines, 'line'), exited.then(() => { throw new Error(error); })]);
      const ready = JSON.parse(first[0]);
      expect(ready).toMatchObject({ pid: child.pid, version: '0.4.0', event: 'comfy_scratch_sidecar_ready' });
      expect(ready.reused).toBe(false);
    expect(new URL(ready.appUrl).origin).toBe(ready.origin);
      const page = await fetch(ready.appUrl, { redirect: 'manual' });
      expect(page.status).toBe(303);
      const html = await fetch(ready.origin + page.headers.get('location'), {
        headers: { cookie: page.headers.get('set-cookie')!.split(';')[0]! },
      });
      expect(await html.text()).toContain('"platform":"standalone_desktop"');
      child.stdin.end();
      expect((await exited)[0], error).toBe(0);
      expect(await readdir(dataDir)).not.toContain('standalone-instance.json');
    } finally {
      if (child.exitCode === null) { child.kill(); await exited; }
    }
  } finally { await rm(tmp, { recursive: true, force: true, maxRetries: 5 }); }
}, 45_000);
