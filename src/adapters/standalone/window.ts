import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export type WindowLauncher = (url: string) => Promise<{ launched: boolean; mode: string }>;

function launch(command: string, args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(command, args, { windowsHide: true, detached: true, stdio: 'ignore' });
    child.once('error', () => resolve(false));
    child.once('spawn', () => { child.unref(); resolve(true); });
  });
}

export function createWindowLauncher(dataDir: string): WindowLauncher {
  return async url => {
    const env = process.env;
    if (env.VITEST || env.CI || env.COMFY_SCRATCH_NO_BROWSER === '1' ||
        process.argv.includes('--no-open-window') || process.argv.includes('--tauri-sidecar')) {
      return { launched: false, mode: 'disabled' };
    }
    if (process.platform !== 'win32') {
      return { launched: await launch(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]), mode: 'default' };
    }
    for (const relative of ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']) {
      for (const root of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]) {
        if (!root) continue;
        const exe = path.join(root, relative);
        if (existsSync(exe) && await launch(exe, [
          '--user-data-dir=' + path.resolve(dataDir, 'window-profile'), '--app=' + url,
          '--window-size=1440,900', '--no-first-run', '--no-default-browser-check',
        ])) return { launched: true, mode: path.basename(exe) };
      }
    }
    const shell = path.join(env.SystemRoot!, 'System32', 'rundll32.exe');
    return { launched: await launch(shell, ['url.dll,FileProtocolHandler', url]), mode: 'default' };
  };
}
