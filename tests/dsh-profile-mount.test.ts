import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inspectDshProfile,
  MANAGED_PATCH_END,
  MANAGED_PATCH_START,
  mountPluginToDshProfile,
  PLUGIN_NAME,
  removeManagedCordisPatch,
  unmountPluginFromDshProfile,
  upsertManagedCordisPatch,
} from '../scripts/dsh-profile-mount.mjs';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('T008-A: DSH NEXT Profile Safe Mount, Backup & Lossless Rollback', () => {
  it('upserts and removes managed cordis.patch.yml entries cleanly (including comment-stripped GUI rewrites)', () => {
    const originalPatch = [
      '# User profile patch layer',
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    model: deepseek-flash',
      '- id: dsh-context',
      '  name: dsh-context',
      '  config:',
      '    defaultOverviewRange: today',
      '',
    ].join('\n');

    const withTwin = upsertManagedCordisPatch(originalPatch, {
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: 'C:\\Users\\lenovo\\.dsh\\storages\\comfy-scratch-shared',
    });

    expect(withTwin).toContain(MANAGED_PATCH_START);
    expect(withTwin).toContain(MANAGED_PATCH_END);
    expect(withTwin).toContain('"C:\\\\Users\\\\lenovo\\\\.dsh\\\\storages\\\\comfy-scratch-shared"');
    expect(withTwin).toContain('defaultOverviewRange: today');

    // Re-upserting with real mode replaces prior block without duplicating
    const withReal = upsertManagedCordisPatch(withTwin, {
      simulatorMode: 'disabled',
      comfySharedDir: 'E:\\Comfy-Desktop\\ComfyUI-Shared',
      comfyInstallDir: 'E:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI',
    });
    expect(withReal.match(/id: comfy-scratch/g)).toHaveLength(1);
    expect(withReal).toContain('simulatorMode: "disabled"');

    // Removing restores exact original content
    expect(removeManagedCordisPatch(withReal)).toBe(originalPatch);

    // Simulate DSH GUI Plugin Manager re-dumping YAML without `# >>>` marker comments
    const guiRewritten = [
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      '    model: deepseek-flash',
      '- id: comfy-scratch',
      '  name: dsh-plugin-comfy-scratch',
      '  disabled: true',
      '  config:',
      '    simulatorMode: rx9070xt_twin',
      '- id: dsh-context',
      '  name: dsh-context',
      '  config:',
      '    defaultOverviewRange: today',
      '',
    ].join('\n');

    const cleanedAfterGui = removeManagedCordisPatch(guiRewritten);
    expect(cleanedAfterGui).not.toContain('comfy-scratch');
    expect(cleanedAfterGui).toContain('id: agent-default-model');
    expect(cleanedAfterGui).toContain('id: dsh-context');
  });

  it('guards against live DSH NEXT.exe, backs up profile with SHA-256, mounts twin/real modes, and unmounts/restores byte-for-byte', async () => {
    const sandboxRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-mount-test-'));
    cleanups.push(() => rm(sandboxRoot, { recursive: true, force: true }));

    const fakePluginRoot = path.join(sandboxRoot, 'plugin-repo');
    await mkdir(path.join(fakePluginRoot, 'dist', 'host'), { recursive: true });
    await mkdir(path.join(fakePluginRoot, 'dist', 'client'), { recursive: true });
    await writeFile(path.join(fakePluginRoot, 'dist', 'host', 'index.js'), 'export default {};\n');
    await writeFile(path.join(fakePluginRoot, 'dist', 'client.js'), 'window.__ModuleLoader__.load({});\n');
    await writeFile(
      path.join(fakePluginRoot, 'cordis.patch.yml'),
      "- insert:\n    - id: comfy-scratch\n      name: 'dsh-plugin-comfy-scratch'\n",
    );

    const dshHome = path.join(sandboxRoot, '.dsh');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    await mkdir(profileDir, { recursive: true });

    const initialPkgObj = {
      name: 'dsh-profile-desktop',
      private: true,
      dsh: {
        profile: {
          bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-media-desk'],
        },
      },
      dependencies: {
        'dsh-media-desk': '2.7.2',
      },
    };
    const initialPkgJson = `${JSON.stringify(initialPkgObj, null, 2)}\n`;
    const initialPatchYml = [
      '# Desktop user patch',
      '- id: dsh-context',
      '  name: dsh-context',
      '  config:',
      '    defaultOverviewRange: today',
      '',
    ].join('\n');
    const initialLockYml = 'lockfileVersion: "9.0"\nimporters:\n  .:\n    dependencies:\n      dsh-media-desk:\n        specifier: 2.7.2\n        version: 2.7.2\n';

    await writeFile(path.join(profileDir, 'package.json'), initialPkgJson, 'utf8');
    await writeFile(path.join(profileDir, 'cordis.patch.yml'), initialPatchYml, 'utf8');
    await writeFile(path.join(profileDir, 'pnpm-lock.yaml'), initialLockYml, 'utf8');

    let simulatedDesktopRunning = true;
    const pnpmCalls: Array<readonly string[]> = [];

    const mockPackRunner = async (_root: string, destDir: string) => {
      await mkdir(destDir, { recursive: true });
      const tgz = path.join(destDir, `${PLUGIN_NAME}-0.1.0.tgz`);
      await writeFile(tgz, 'mock-tarball-bytes', 'utf8');
      return tgz;
    };

    const mockPnpmRunner = async (
      _tc: unknown,
      targetProfileDir: string,
      args: readonly string[],
    ) => {
      pnpmCalls.push(args);
      const pkgFile = path.join(targetProfileDir, 'package.json');
      const pkg = JSON.parse(await readFile(pkgFile, 'utf8')) as {
        dependencies?: Record<string, string>;
      };
      if (args[0] === 'add') {
        const spec = args[args.length - 1]!;
        pkg.dependencies = { ...(pkg.dependencies ?? {}), [PLUGIN_NAME]: spec };
        await writeFile(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
        const modDir = path.join(targetProfileDir, 'node_modules', PLUGIN_NAME);
        await mkdir(path.join(modDir, 'dist', 'host'), { recursive: true });
        await writeFile(path.join(modDir, 'dist', 'host', 'index.js'), 'export default {};\n');
        await writeFile(path.join(modDir, 'dist', 'client.js'), 'window.__ModuleLoader__.load({});\n');
        await writeFile(path.join(modDir, 'cordis.patch.yml'), "- insert:\n    - id: comfy-scratch\n      name: 'dsh-plugin-comfy-scratch'\n");
        await writeFile(path.join(modDir, 'README.md'), '# dsh-plugin-comfy-scratch\n');
      } else if (args[0] === 'remove') {
        if (pkg.dependencies) {
          delete pkg.dependencies[PLUGIN_NAME];
        }
        await writeFile(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
        await rm(path.join(targetProfileDir, 'node_modules', PLUGIN_NAME), {
          recursive: true,
          force: true,
        });
      } else if (args[0] === 'install' && args.includes('--frozen-lockfile')) {
        await rm(path.join(targetProfileDir, 'node_modules', PLUGIN_NAME), {
          recursive: true,
          force: true,
        });
      }
      return { stdout: 'ok', stderr: '' };
    };

    const baseOpts = {
      pluginRoot: fakePluginRoot,
      dshHome,
      profile: 'desktop',
      isDesktopRunning: async () => simulatedDesktopRunning,
      packRunner: mockPackRunner,
      pnpmRunner: mockPnpmRunner,
    };

    // 1. Read-only inspect & dry-run succeed even while DSH NEXT.exe is running, mutating ZERO bytes
    const preStatus = await inspectDshProfile({ ...baseOpts, mode: 'twin' });
    expect(preStatus.mounted).toBe(false);
    expect(preStatus.desktopRunning).toBe(true);
    expect(preStatus.plannedBackend.simulatorMode).toBe('rx9070xt_twin');

    const dry = await mountPluginToDshProfile({ ...baseOpts, mode: 'twin', dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(await readFile(path.join(profileDir, 'package.json'), 'utf8')).toBe(initialPkgJson);

    // 2. Live `DSH NEXT.exe` blocks real mount
    await expect(mountPluginToDshProfile({ ...baseOpts, mode: 'twin' })).rejects.toThrow(
      /DSH NEXT\.exe/,
    );
    expect(pnpmCalls).toHaveLength(0);

    // 3. Quit DSH NEXT -> mount succeeds, creates shared storage dirs & baseline backup
    simulatedDesktopRunning = false;
    const mountedTwin = await mountPluginToDshProfile({ ...baseOpts, mode: 'twin' });
    expect(mountedTwin.statusAfter?.mounted).toBe(true);
    expect(mountedTwin.statusAfter?.hasBaselineBackup).toBe(true);
    expect(mountedTwin.statusAfter?.hasCordisPatchBlock).toBe(true);

    const expectedShared = path.join(dshHome, 'storages', 'comfy-scratch-shared');
    expect((await stat(path.join(expectedShared, 'models', 'loras', 'krea2'))).isDirectory()).toBe(
      true,
    );
    expect(
      (await stat(path.join(expectedShared, 'models', 'loras', 'illustrious'))).isDirectory(),
    ).toBe(true);

    // Drop a user asset into shared storage to ensure unmount preserves user data by default
    const userLoraFile = path.join(expectedShared, 'models', 'loras', 'krea2', 'keep_me.safetensors');
    await writeFile(userLoraFile, 'user-lora', 'utf8');

    // 4. Re-mounting in `real` mode updates patch cleanly while keeping original `baseline-pre-mount` intact
    const customShared = path.join(sandboxRoot, 'real-shared');
    const customInstall = path.join(sandboxRoot, 'real-install');
    const mountedReal = await mountPluginToDshProfile({
      ...baseOpts,
      mode: 'real',
      comfySharedDir: customShared,
      comfyInstallDir: customInstall,
    });
    expect(mountedReal.plannedBackend.simulatorMode).toBe('disabled');

    const baselinePkg = await readFile(
      path.join(profileDir, '.comfy-scratch-backups', 'baseline-pre-mount', 'package.json'),
      'utf8',
    );
    expect(sha256(baselinePkg)).toBe(sha256(initialPkgJson));

    // 5. Clean unmount removes bundle, dependency, tarball & YAML block while keeping `dsh-media-desk` and user LoRA
    const unmounted = await unmountPluginFromDshProfile(baseOpts);
    expect(unmounted.statusAfter?.mounted).toBe(false);
    expect(unmounted.statusAfter?.inProfileBundles).toBe(false);
    expect(unmounted.statusAfter?.hasCordisPatchBlock).toBe(false);
    expect(await readFile(path.join(profileDir, 'cordis.patch.yml'), 'utf8')).toBe(initialPatchYml);
    expect(await readFile(path.join(profileDir, 'package.json'), 'utf8')).toBe(initialPkgJson);
    expect(await readFile(userLoraFile, 'utf8')).toBe('user-lora');

    // 6. Mount again, then run `--restore-backup` (`restoreBaselineBackup: true`) -> byte-for-byte baseline restore
    await mountPluginToDshProfile({ ...baseOpts, mode: 'twin' });
    await writeFile(path.join(profileDir, 'pnpm-lock.yaml'), 'mutated-lockfile\n', 'utf8');
    const restored = await unmountPluginFromDshProfile({
      ...baseOpts,
      restoreBaselineBackup: true,
    });
    expect(restored.restoredBaseline).toBe(true);
    expect(restored.statusAfter?.mounted).toBe(false);
    expect(await readFile(path.join(profileDir, 'package.json'), 'utf8')).toBe(initialPkgJson);
    expect(await readFile(path.join(profileDir, 'cordis.patch.yml'), 'utf8')).toBe(initialPatchYml);
    expect(await readFile(path.join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(initialLockYml);
  });
});
