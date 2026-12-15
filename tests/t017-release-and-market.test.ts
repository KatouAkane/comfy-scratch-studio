import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it } from 'vitest';
import * as hostPlugin from '../src/host/index.js';
import { Rx9070XtSimulator } from '../src/simulator/index.js';
import { buildMarketIndexObject } from '../scripts/build-market-index.mjs';
import {
  buildInstallBatContent,
  buildUninstallBatContent,
  createZipArchiveBuffer,
} from '../scripts/build-release-bundle.mjs';
import {
  inspectDshProfile,
  mountPluginToDshProfile,
  PLUGIN_NAME,
  unmountPluginFromDshProfile,
} from '../scripts/dsh-profile-mount.mjs';

const tempDirs: string[] = [];
const activeDisposers: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (activeDisposers.length > 0) {
    const fn = activeDisposers.pop();
    await fn?.();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

function readZipEntryNamesAndContents(zipBuf: Buffer): Map<string, Buffer> {
  // Verify EOCD signature at end of standard PKZIP buffer
  expect(zipBuf.readUInt32LE(zipBuf.length - 22)).toBe(0x06054b50);
  const totalEntries = zipBuf.readUInt16LE(zipBuf.length - 12);
  const out = new Map<string, Buffer>();
  let offset = 0;
  for (let i = 0; i < totalEntries; i += 1) {
    expect(zipBuf.readUInt32LE(offset)).toBe(0x04034b50);
    const compMethod = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const uncompSize = zipBuf.readUInt32LE(offset + 22);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const rawSlice = zipBuf.subarray(dataStart, dataStart + compSize);
    const content = compMethod === 8 ? inflateRawSync(rawSlice) : Buffer.from(rawSlice);
    expect(content.length).toBe(uncompSize);
    out.set(name, content);
    offset = dataStart + compSize;
  }
  return out;
}

interface MockRoute {
  readonly path: string;
  readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
}

async function invokeRoute(
  route: MockRoute,
  opts: {
    readonly method: string;
    readonly url: string;
    readonly body?: unknown;
  },
): Promise<{ readonly statusCode: number; readonly json: <T>() => T }> {
  const chunks: Buffer[] = [];
  let statusCode = 200;
  const bodyBuf =
    opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), 'utf8') : Buffer.alloc(0);

  const req = {
    method: opts.method,
    url: opts.url,
    headers: {
      host: '127.0.0.1:4699',
      'sec-fetch-site': 'same-origin',
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    async *[Symbol.asyncIterator]() {
      if (bodyBuf.length > 0) yield bodyBuf;
    },
  } as unknown as IncomingMessage;

  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });

  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    writableEnded: false,
    setHeader() {},
    writeHead(code: number) {
      statusCode = code;
      return this;
    },
    write(chunk: Buffer | string) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      (this as { writableEnded: boolean }).writableEnded = true;
      resolveDone();
      return this;
    },
  } as unknown as ServerResponse;

  await route.handler(req, res);
  await done;
  const text = Buffer.concat(chunks).toString('utf8');
  return {
    statusCode,
    json: <T>() => JSON.parse(text) as T,
  };
}

describe('T017: v0.2.0 Preview Zero-Config DSH In-App Storage, Format-1 Market Index & Standalone .tgz Installer', () => {
  it('initializes <DSH_HOME>/storages/comfy-scratch-shared automatically on zero-config DSH in-app install and persists presets + gallery', async () => {
    const fakeDshHome = await makeTempDir('cs-t017-dsh-home-');
    let capturedRoute: MockRoute | null = null;
    const cleanups: Array<() => void> = [];

    const mockCtx = {
      webServer: {
        register(r: MockRoute) {
          capturedRoute = r;
          return () => {
            capturedRoute = null;
          };
        },
      },
      connection: {
        requestRejection: () => undefined,
        getBrowserAuthUrl: (u: string) => u,
      },
      tools: {
        register: () => () => {},
      },
      effect(fn: () => (() => void) | void) {
        const c = fn();
        if (typeof c === 'function') cleanups.push(c);
      },
      on: () => () => {},
    } as unknown as Context;

    // Simulate installing directly from DSH Plugin Manager UI (`config = {}`, non-existent E:\Comfy-Desktop)
    hostPlugin.apply(
      mockCtx,
      {
        comfySharedDir: { get: () => 'Z:\\NonExistentComfyDesktopStub\\ComfyUI-Shared' } as never,
      },
      { dshHome: fakeDshHome },
    );
    activeDisposers.push(() => {
      for (const c of cleanups.splice(0)) c();
    });

    // Now test with true default empty config (`E:\Comfy-Desktop\ComfyUI-Shared` fallback -> `<fakeDshHome>/storages/comfy-scratch-shared`)
    for (const c of cleanups.splice(0)) c();
    const fastSim = new Rx9070XtSimulator({ stepIntervalMs: 8 });
    hostPlugin.apply(mockCtx, {}, { dshHome: fakeDshHome, simulator: fastSim });
    activeDisposers.push(() => {
      for (const c of cleanups.splice(0)) c();
    });

    const expectedAutoShared = path.join(fakeDshHome, 'storages', 'comfy-scratch-shared');
    if (!existsSync('E:\\Comfy-Desktop\\ComfyUI-Shared')) {
      expect(existsSync(expectedAutoShared)).toBe(true);

      const healthRes = await invokeRoute(capturedRoute!, {
        method: 'GET',
        url: '/comfy-scratch/api/health',
      });
      expect(healthRes.statusCode).toBe(200);
      expect(hostPlugin.PLUGIN_VERSION).toBe('0.3.2');
      expect(healthRes.json<{ version: string }>().version).toBe(hostPlugin.PLUGIN_VERSION);

      const saveRes = await invokeRoute(capturedRoute!, {
        method: 'POST',
        url: '/comfy-scratch/api/presets/save',
        body: {
          labelZh: '直装首存模板',
          summaryZh: '验证 DSH 内一键安装零配置落盘',
        },
      });
      expect(saveRes.statusCode).toBe(200);
      expect(
        existsSync(path.join(expectedAutoShared, 'templates', 'custom-presets.json')),
      ).toBe(true);

      // Also verify gallery auto-archives completed job outputs into `<DSH_HOME>/storages/comfy-scratch-shared/gallery`
      const submitRes = await invokeRoute(capturedRoute!, {
        method: 'POST',
        url: '/comfy-scratch/api/queue/submit',
        body: { userApproved: true },
      });
      expect([200, 202]).toContain(submitRes.statusCode);
      const deadline = Date.now() + 8_000;
      let galleryReady = false;
      while (Date.now() < deadline) {
        const galRes = await invokeRoute(capturedRoute!, {
          method: 'GET',
          url: '/comfy-scratch/api/gallery/list',
        });
        const entries = galRes.json<{ entries: unknown[] }>().entries;
        if (Array.isArray(entries) && entries.length > 0) {
          galleryReady = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(galleryReady).toBe(true);
      expect(
        existsSync(path.join(expectedAutoShared, 'gallery', 'gallery-index.json')),
      ).toBe(true);
    }
  });

  it('generates official format-1 dsh-index.json (npm & git modes) and passes real @deepseek-ai/dsh-plugin-market-index validator', async () => {
    const npmIndex = await buildMarketIndexObject({
      sourceType: 'npm',
      repoUrl: 'https://github.com/example/dsh-plugin-comfy-scratch',
      publishTimestamp: 1796500000,
    });
    expect(npmIndex.format).toBe(1);
    expect(npmIndex.plugins).toHaveLength(1);
    expect(npmIndex.plugins[0]!.name).toBe('dsh-plugin-comfy-scratch');
    expect(npmIndex.plugins[0]!.versions[0]!.version).toBe(hostPlugin.PLUGIN_VERSION);
    expect(npmIndex.plugins[0]!.versions[0]!.engines).toEqual({ dsh: '>=0.2.1-rc.1 <0.4.0' });
    expect(npmIndex.plugins[0]!.versions[0]!.source).toEqual({ type: 'npm' });
    expect(npmIndex.plugins[0]!.icon.startsWith('data:image/svg+xml;base64,')).toBe(true);

    const fakeCommit = 'a'.repeat(40);
    const gitIndex = await buildMarketIndexObject({
      sourceType: 'git',
      repoUrl: 'https://github.com/example/dsh-plugin-comfy-scratch.git',
      commit: fakeCommit,
      publishTimestamp: 1796500000,
    });
    expect(gitIndex.plugins[0]!.versions[0]!.source).toEqual({
      type: 'git',
      url: 'https://github.com/example/dsh-plugin-comfy-scratch',
      commit: fakeCommit,
    });

    // If local DSH NEXT runtime is installed on this developer machine, run DSH's own official validator!
    const officialValidatorPath =
      'D:/Users/lenovo/AppData/Local/Programs/DSH NEXT/resources/app/node_modules/@deepseek-ai/dsh-plugin-market-index/lib/index.js';
    if (existsSync(officialValidatorPath)) {
      const mod = (await import(pathToFileURL(officialValidatorPath).href)) as {
        parseMarketIndex: (val: unknown, indexUrl: string) => {
          plugins: Array<{ name: string; versions: Array<{ version: string }> }>;
        };
        marketInstallTarget: (name: string, ver: unknown) => { spec: string };
      };
      const parsedNpm = mod.parseMarketIndex(
        npmIndex,
        'https://example.github.io/dsh-plugin-comfy-scratch/dsh-index.json',
      );
      expect(
        mod.marketInstallTarget(parsedNpm.plugins[0]!.name, parsedNpm.plugins[0]!.versions[0]!),
      ).toEqual({ spec: `dsh-plugin-comfy-scratch@${hostPlugin.PLUGIN_VERSION}` });

      const parsedGit = mod.parseMarketIndex(
        gitIndex,
        'https://example.github.io/dsh-plugin-comfy-scratch/dsh-index.json',
      );
      expect(
        mod.marketInstallTarget(parsedGit.plugins[0]!.name, parsedGit.plugins[0]!.versions[0]!).spec,
      ).toBe(`git+https://github.com/example/dsh-plugin-comfy-scratch.git#${fakeCommit}`);
    }
  });

  it('packs valid UTF-8 PKZIP installer scripts (no BOM, chcp 65001) and supports standalone --tarball mount + lossless upgrade', async () => {
    const installBat = buildInstallBatContent('dsh-plugin-comfy-scratch-0.2.0.tgz');
    const uninstallBat = buildUninstallBatContent();
    expect(installBat.startsWith('@echo off\n')).toBe(true);
    expect(installBat).toContain('chcp 65001 >nul');
    expect(installBat).toContain('mount --tarball "%TGZ_PATH%"');

    const zipBuf = createZipArchiveBuffer([
      { name: 'installer/一键安装或更新到DSH.bat', data: Buffer.from(installBat, 'utf8') },
      { name: 'installer/一键卸载回滚.bat', data: Buffer.from(uninstallBat, 'utf8') },
    ]);
    const extractedZip = readZipEntryNamesAndContents(zipBuf);
    const batBytes = extractedZip.get('installer/一键安装或更新到DSH.bat')!;
    expect(batBytes).toBeDefined();
    // Strictly no UTF-8 BOM (0xEF 0xBB 0xBF) so cmd.exe parses @echo off cleanly
    expect(batBytes[0]).toBe(0x40); // '@'

    // Verify standalone `--tarball` mount & upgrade in a clean friend directory (without src/ or dist/)
    const root = await makeTempDir('cs-t017-standalone-');
    const friendUnzippedDir = path.join(root, 'unzipped-installer');
    const dshHome = path.join(root, 'dsh-home');
    const profileDir = path.join(dshHome, 'profiles', 'desktop');
    await mkdir(friendUnzippedDir, { recursive: true });
    await mkdir(profileDir, { recursive: true });

    await writeFile(
      path.join(profileDir, 'package.json'),
      JSON.stringify(
        {
          name: 'dsh-profile-desktop',
          private: true,
          dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
          dependencies: {},
        },
        null,
        2,
      ),
      'utf8',
    );

    const tgzV1 = path.join(friendUnzippedDir, `${PLUGIN_NAME}-0.1.9.tgz`);
    const tgzV2 = path.join(friendUnzippedDir, `${PLUGIN_NAME}-0.2.0.tgz`);
    await writeFile(tgzV1, 'mock-tgz-0.1.9', 'utf8');
    await writeFile(tgzV2, 'mock-tgz-0.2.0', 'utf8');

    const mockExtract = async (tarPath: string, targetDir: string) => {
      const ver = tarPath.includes('0.2.0') ? '0.2.0' : '0.1.9';
      await mkdir(path.join(targetDir, 'dist', 'host'), { recursive: true });
      await writeFile(path.join(targetDir, 'dist', 'host', 'index.js'), `export const v="${ver}";`);
      await writeFile(path.join(targetDir, 'dist', 'client.js'), `window.__v="${ver}";`);
      await writeFile(
        path.join(targetDir, 'cordis.patch.yml'),
        "- insert:\n    - id: comfy-scratch\n      name: 'dsh-plugin-comfy-scratch'\n",
      );
      await writeFile(
        path.join(targetDir, 'package.json'),
        JSON.stringify({ name: PLUGIN_NAME, version: ver }),
      );
    };

    // 1. Standalone status & initial install from v0.1.9 tarball (pluginRoot has NO dist/)
    const statusPre = await inspectDshProfile({
      pluginRoot: friendUnzippedDir,
      dshHome,
      tarballPath: tgzV1,
      isDesktopRunning: async () => false,
    });
    expect(statusPre.pluginBuildReady).toBe(true);

    const mount1 = await mountPluginToDshProfile({
      pluginRoot: friendUnzippedDir,
      dshHome,
      mode: 'twin',
      tarballPath: tgzV1,
      extractRunner: mockExtract,
      isDesktopRunning: async () => false,
    });
    expect(mount1.statusAfter?.mounted).toBe(true);

    // Simulate friend customizing cordis.patch.yml (e.g. connecting D:\Friend-ComfyUI) and creating gallery artwork
    const patchFile = path.join(profileDir, 'cordis.patch.yml');
    const customPatch = await readFile(patchFile, 'utf8');
    const customizedPatch = customPatch.replace('"rx9070xt_twin"', '"disabled"');
    await writeFile(patchFile, customizedPatch, 'utf8');

    const markerGalleryFile = path.join(
      dshHome,
      'storages',
      'comfy-scratch-shared',
      'gallery',
      'keep-me.txt',
    );
    await mkdir(path.dirname(markerGalleryFile), { recursive: true });
    await writeFile(markerGalleryFile, 'precious-artwork', 'utf8');

    // 2. Seamless upgrade to v0.2.0 via `--tarball` (no explicit --mode) -> preserves custom cordis.patch.yml & gallery!
    const mount2 = await mountPluginToDshProfile({
      pluginRoot: friendUnzippedDir,
      dshHome,
      tarballPath: tgzV2,
      extractRunner: mockExtract,
      isDesktopRunning: async () => false,
    });
    expect(mount2.statusAfter?.mounted).toBe(true);
    expect(mount2.statusAfter?.dependencySpec).toBe(`file:.local-bundles/${PLUGIN_NAME}-0.2.0.tgz`);
    expect(existsSync(path.join(profileDir, '.local-bundles', `${PLUGIN_NAME}-0.1.9.tgz`))).toBe(
      false,
    );
    expect(await readFile(patchFile, 'utf8')).toContain('simulatorMode: "disabled"');
    expect(await readFile(markerGalleryFile, 'utf8')).toBe('precious-artwork');

    // 3. Clean lossless unmount preserves shared gallery data by default
    const unmounted = await unmountPluginFromDshProfile({
      pluginRoot: friendUnzippedDir,
      dshHome,
      isDesktopRunning: async () => false,
    });
    expect(unmounted.statusAfter?.mounted).toBe(false);
    expect(await readFile(markerGalleryFile, 'utf8')).toBe('precious-artwork');
  });
});
