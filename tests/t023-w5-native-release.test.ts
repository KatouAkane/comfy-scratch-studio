import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

const get = (name: string) => readFile(name, 'utf8');

it('keeps native compilation off the Node gate and the release job read-only', async () => {
  const gate = await get('.github/workflows/dot-gate.yml');
  const workflow = await get('.github/workflows/release-tauri.yml');
  const pkg = JSON.parse(await get('package.json'));
  expect(pkg.version).toBe('0.4.0');
  expect(gate).toContain('npm run check');
  expect(gate + pkg.scripts.check).not.toMatch(/cargo|rustup|tauri build|\.exe\b/i);
  expect(workflow).toContain('on: workflow_dispatch');
  expect(workflow).toContain('contents: read');
  expect(workflow).toContain('persist-credentials: false');
  expect(workflow).not.toMatch(/contents: write|gh release|upload-release|git push|npm publish|secrets\./i);
  for (const marker of ['windows-2022', 'npm run build:standalone', 'cargo test --release --locked',
    'cargo tauri build --target x86_64-pc-windows-msvc --bundles nsis', '-ge 15000000',
    'Get-FileHash', 'actions/upload-artifact@v4']) expect(workflow).toContain(marker);
});

it('ships only the exact desktop entry and pins the existing loopback handshake', async () => {
  const config = JSON.parse(await get('standalone-tauri/tauri.conf.json'));
  const manifest = await get('standalone-tauri/Cargo.toml');
  const src = await get('standalone-tauri/src/main.rs');
  const dispatch = await get('.github/workflows/release-tauri.yml');
  const standalone = await get('src/adapters/standalone/index.ts');
  const shim = await get('src/adapters/standalone/bootstrap.ps1');
  expect(config.version).toBe('0.4.0');
  expect(manifest).toContain('version = "' + config.version + '"');
  expect(manifest).toContain('tauri = "=2.13.1"');
  expect(config.app).toEqual({ windows: [], withGlobalTauri: false, security: { capabilities: [] } });
  expect(config.bundle.windows.nsis.installMode).toBe('currentUser');
  expect(config.bundle.targets).toEqual(['nsis']);
  expect(config.bundle.resources).toEqual(['sidecar/app/standalone.mjs', 'sidecar/app/ui/app.html',
    'sidecar/app/icon.svg', 'sidecar/bootstrap.ps1', 'sidecar/LICENSE']);
  for (const name of config.bundle.resources) expect(dispatch).toContain("'" + name.slice(8) + "'");
  for (const marker of ['--tauri-sidecar','comfy_scratch_sidecar_ready', 'reused', 'pid']) {
    expect(src).toContain(marker);
    expect(standalone).toContain(marker);
  }
  for (const marker of ['http://127.0.0.1:{port}', 'ticket.len() != 48', 'recv_timeout', 'take(4097)',
    'stdin.take()', 'run_return', 'NewWindowResponse::Deny', 'u.origin() == trusted']) expect(src).toContain(marker);
  const hash = 'f8d162c0641dcee512132f3bcf8a68169c7ecb852efd8e1a46c9fec5a0f469ed';
  expect(src).toContain(hash);
  expect(shim).toContain(hash);
  expect(shim).toContain('[switch]$PrepareRuntime');
  expect(standalone).toContain("process.stdin.once('end', shutdown)");
  expect(standalone).toContain('await drained(localServer)');
});
