import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startLocalStudioServer } from '../src/adapters/agy/local-studio-server.js';
import { EnvironmentSetupDrawer, StudioStore } from '../src/client/index.js';
import {
  BootstrapProcessExitError, BootstrapProvisioner, buildGithubArchiveCandidateUrls,
  resolveSmartOutboundProxyUrl, type BootstrapProvisionerOptions,
} from '../src/host/bootstrap-provisioner.js';
import { CustomNodeManager } from '../src/host/custom-node-manager.js';
import { parseNvidiaSmiGpuOutput, scanMergedModelsCatalog } from '../src/host/index.js';
import { normalizeGithubMirrorPrefix, performSafeHttpRequest, readSafeStreamToBuffer } from '../src/host/network-security.js';
import { createEnvironmentTools } from '../src/host/tools/environment.js';
import { CURATED_BASE_MODEL_PACK_MAP as packs, CURATED_CUSTOM_NODE_PACKS } from '../src/shared/index.js';
import { BootstrapSimulator, buildUncompressedZipBuffer, createValidGgufBuffer, createValidSafetensorsBuffer } from '../src/simulator/index.js';
import { createIsolatedDshPythonRuntime } from './helpers/trusted-comfy-fixture.js';

// Substitute only the pinned digest in this isolated module graph. Production has no offline override.
const fixture = vi.hoisted(() => ({ digest: '' }));
vi.mock('../src/host/env-security.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/host/env-security.js')>();
  return { ...real, get OFFICIAL_COMFY_RELEASE_SHA256() { return fixture.digest || real.OFFICIAL_COMFY_RELEASE_SHA256; } };
});

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const zip = buildUncompressedZipBuffer([
  ...['folder_paths', 'server', 'execution', 'nodes', 'comfy/__init__'].map(name => ({
    name: 'ComfyUI-0.3.27/' + name + '.py', content: '# module\n',
  })),
  { name: 'ComfyUI-0.3.27/main.py', content: 'import folder_paths\nimport server\nimport execution\nimport nodes\nprint("ComfyUI")\n'.repeat(20) },
  { name: 'ComfyUI-0.3.27/requirements.txt', content: 'safetensors>=0.4.2\n' },
]);
const data = createValidSafetensorsBuffer({ tensorByteLength: 4096 }).buffer;
const file = packs.illustrious_xl_v20.files[0]!;
const cdn = 'https://cdn-lfs-cn-1.modelscope.cn/obj';
const proxy = 'http://127.0.0.1:7890';
const dnsLookup = async () => ['93.184.216.34'];
let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 't022-cn-'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

function provision(overrides: Partial<BootstrapProvisionerOptions> = {}) {
  return new BootstrapProvisioner({
    getProxyUrl: () => '',
    getCurrentActiveAssetRoot: () => root,
    getDefaultTargetRoot: async () => root,
    getInstalledModelFiles: async dir => scanMergedModelsCatalog(dir),
    detectGpu: async () => parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8151, 12.0')!,
    hostStateDir: path.join(root, 'state'), dshHome: path.join(root, 'isolated'),
    statfsImpl: async () => ({ bavail: 40_000_000, blocks: 80_000_000, bsize: 4096 }),
    dnsLookup, maxResumeRetriesPerFile: 1,
    fetchImpl: async () => new Response(null, { status: 503 }),
    ...overrides,
  });
}

async function start(p: BootstrapProvisioner, plan: Awaited<ReturnType<typeof p.preparePlan>>) {
  await p.startApprovedBootstrap({ planId: plan.jobId, userConfirmed: true, confirmationToken: plan.ticket!.confirmationToken! });
  const job = await p.waitForIdle();
  expect(job?.status, job?.logTail.join('\n')).toBe('completed');
}

it('prefers ModelScope, follows its CDN, then fails over through both HF routes', async () => {
  const requests: string[] = [];
  const p = provision({ fetchImpl: async (input, init) => {
    if (init?.method === 'HEAD') return new Response(null);
    const url = String(input);
    requests.push(url);
    if (url === file.modelscopeUrl) return Response.redirect(cdn);
    if (url === file.fallbackUrl) return new Response(new Uint8Array(data));
    return new Response(null, { status: 503 });
  } });
  const plan = await p.preparePlan({ mode: 'models_only', selectedPacks: ['illustrious_xl_v20'] });
  expect(plan.ticket?.mirrorStatus.noticeZh).toContain('已锁定魔搭');
  await start(p, plan);
  expect(requests).toEqual([file.modelscopeUrl, cdn, file.domesticUrl, file.fallbackUrl]);
  expect(await readFile(path.join(root, 'models', file.artifactKey))).toEqual(data);
});

it('warns for missing cross-border files even when HF-Mirror HEAD responds', async () => {
  vi.stubEnv('NO_PROXY', '*');
  const p = provision({ fetchImpl: async url => new Response(null, { status: String(url).includes('huggingface.co') ? 503 : 200 }) });
  const plan = await p.preparePlan({ mode: 'models_only', selectedPacks: ['noobai_xl_v11'] });
  expect(plan.ticket?.mirrorStatus).toMatchObject({ requiresProxyWarning: true, noticeZh: expect.stringContaining('导入本地已下载权重') });
});

const split = Math.floor(data.length / 2);
const headers = { etag: '"object-1"', 'last-modified': 'Sat, 01 Jan 2022 00:00:00 GMT' };
function partial() {
  return new Response(new Uint8Array(data.subarray(split)), { status: 206, headers: {
    ...headers, 'content-range': 'bytes ' + split + '-' + (data.length - 1) + '/' + data.length,
  } });
}

function download(p: BootstrapProvisioner, urls: string[], digest?: string) {
  return p['downloadSafetensorsWithResume']({
    file: { ...file, sha256: digest }, destPath: path.join(root, file.filename), candidateUrls: urls,
    policy: { dnsLookup }, proxyUrl: '', signal: new AbortController().signal, onBytesProgress: () => {},
  });
}

it.each([cdn, cdn + '-other', 'https://cdn-lfs-cn-2.modelscope.cn/obj'])('binds strong ETags to origin and pathname on %s', async second => {
  const ranges: (string | null)[] = [];
  let attempt = 0;
  const p = provision({ maxResumeRetriesPerFile: 3, fetchImpl: async (url, init) => {
    if (String(url) === file.modelscopeUrl) return Response.redirect(++attempt === 1 ? cdn + '?auth_key=AAA' : second + '?auth_key=BBB');
    ranges.push(new Headers(init?.headers).get('range'));
    if (attempt === 1) return new Response(new Uint8Array(data.subarray(0, split)), {
      headers: { ...headers, 'content-length': String(data.length) },
    });
    return attempt === 2 ? partial() : new Response(new Uint8Array(data));
  } });
  expect(await download(p, [file.modelscopeUrl!])).toBe(data.length);
  expect(ranges).toEqual([null, 'bytes=' + split + '-', ...(second === cdn ? [] : [null])]);
  expect(await readFile(path.join(root, file.filename))).toEqual(data);
});

it('aborts silent headers and stalled chunks, retaining sidecar and range for a digest-bound mirror', async () => {
  const times: number[] = [];
  let aborted = false;
  let range: string | null = null;
  const p = provision({ connectTimeoutMs: 80, idleChunkTimeoutMs: 120, fetchImpl: async (_, init) => {
    times.push(Date.now());
    if (times.length === 1) {
      init!.signal!.addEventListener('abort', () => { aborted = true; });
      return new Promise<Response>(() => {});
    }
    if (times.length === 2) return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(data.subarray(0, split))); },
    }), { headers });
    range = new Headers(init?.headers).get('range');
    const resume = path.join(root, file.filename + '.resume');
    expect(await readFile(resume)).toEqual(data.subarray(0, split));
    expect(JSON.parse(await readFile(resume + '.json', 'utf8')).expectedSha256).toBe(sha(data));
    return partial();
  } });
  await download(p, [file.modelscopeUrl!, file.domesticUrl, file.fallbackUrl], sha(data));
  expect(aborted).toBe(true);
  expect(range).toBe('bytes=' + split + '-');
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(65);
  expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(100);
  expect(times[2]! - times[0]!).toBeLessThan(2000);
});

it('checks the offline ZIP before approval and extracts it without network access', async () => {
  const localReleaseZipPath = path.join(root, 'ComfyUI-0.3.27.zip');
  const simulator = new BootstrapSimulator({ stepDelayMs: 5 });
  fixture.digest = sha(zip);
  const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }));
  try {
    const p = provision({ simulator, fetchImpl });
    await writeFile(localReleaseZipPath, 'tampered');
    await expect(p.preparePlan({ localReleaseZipPath })).rejects.toMatchObject({
      code: 'E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH', httpStatus: 422,
    });
    await writeFile(localReleaseZipPath, zip);
    const plan = await p.preparePlan({ localReleaseZipPath });
    expect(plan.ticket?.localReleaseZipPath).toBe(localReleaseZipPath);
    await start(p, plan);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await readFile(path.join(root, 'ComfyUI', 'main.py'), 'utf8')).toContain('import folder_paths');
  } finally {
    fixture.digest = '';
    await simulator.stop();
  }
});

it.each([1, 2])('retries %i failed CUDA indexes with isolated pip env', async failures => {
  const dsh = await createIsolatedDshPythonRuntime(path.join(root, 'isolated'));
  const calls: Array<{ index: string; proxy?: string; flags: string }> = [];
  const gets: string[] = [];
  const p = provision({
    getProxyUrl: () => proxy,
    expectedComfyReleaseSha256: sha(zip),
    trustContext: { disableOsDistroDiscovery: true },
    fetchImpl: async (url, init) => {
      if (init?.method !== 'HEAD') {
        gets.push(String(url));
        return new Response(new Uint8Array(zip));
      }
      return new Response(null);
    },
    subprocessRunner: async ({ args, command, env }) => {
      if (args[1] === 'venv') {
        const dir = args[2]!;
        const bin = path.join(dir, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
        await mkdir(path.dirname(bin), { recursive: true });
        await writeFile(path.join(dir, 'pyvenv.cfg'), 'home = ' + dsh.basePythonDir + '\nversion = 3.12.10\n');
        await writeFile(bin, await readFile(dsh.venvLauncherTemplatePath));
      } else if (args[1] === 'pip') {
        const index = args[args.indexOf(args.includes('torch') ? '--index-url' : '-i') + 1]!;
        calls.push({ index, proxy: env?.HTTPS_PROXY, flags: args.join(' ') });
        if (args.includes('torch') && calls.length <= failures + 1) throw new BootstrapProcessExitError(1, command, args);
      }
    },
  });
  await start(p, await p.preparePlan({ targetRootDir: path.join(root, 'deploy') }));
  expect(gets).toHaveLength(1);
  expect(calls.map(c => c.index)).toEqual([
    'https://pypi.tuna.tsinghua.edu.cn/simple',
    'https://mirror.nju.edu.cn/pytorch/whl/cu128', 'https://mirror.sjtu.edu.cn/pytorch-wheels/cu128',
    ...(failures === 2 ? ['https://download.pytorch.org/whl/cu128'] : []), 'https://pypi.tuna.tsinghua.edu.cn/simple',
  ]);
  for (const call of calls) {
    expect(call.proxy).toBe(call.index.includes('download.pytorch.org') ? proxy : undefined);
    expect(call.flags).toContain('--timeout 45 --retries 3 --no-input');
  }
}, 20000);

it('rotates hung GitHub nodes and rejects tampered engine and extension payloads', async () => {
  const customMirrorPrefix = 'https://mirror.example.net/cache/';
  const urls = buildGithubArchiveCandidateUrls(CURATED_CUSTOM_NODE_PACKS[0]!.fallbackZipUrl, {
    domesticPreferred: true, customMirrorPrefix,
  });
  expect(urls.map(u => new URL(u).hostname)).toEqual(['mirror.example.net', 'v6.gh-proxy.org', 'gh-proxy.org', 'gh-proxy.com', 'github.com']);
  let tamper = false;
  const attempts: string[] = [];
  const options = {
    getGithubMirrorPrefix: () => customMirrorPrefix, dnsLookup, connectTimeoutMs: 65,
    fetchImpl: async (url: RequestInfo | URL) => {
      attempts.push(String(url));
      if (!tamper && String(url).startsWith(customMirrorPrefix)) return new Promise<Response>(() => {});
      return new Response(tamper ? 'tampered' : new Uint8Array(zip));
    },
  };
  const p = provision({ ...options, expectedComfyReleaseSha256: sha(zip) });
  expect(await p.fetchVerifiedOfficialReleaseArchive()).toEqual(zip);
  const manager = new CustomNodeManager({ ...options, getTargetEnvironment: () => {
    throw new Error('archive tests do not activate nodes');
  } });
  const downloadNode = () => manager['downloadArchiveBuffer']({
    urls, policy: manager['buildOutboundPolicy'](), proxyUrl: '', signal: new AbortController().signal,
    expectedSha256: sha(zip), nodeLabel: 'fixture',
  });
  expect(await downloadNode()).toEqual(zip);
  expect(attempts.map(url => new URL(url).hostname)).toEqual(['mirror.example.net', 'v6.gh-proxy.org', 'mirror.example.net', 'v6.gh-proxy.org']);
  tamper = true;
  await expect(p.fetchVerifiedOfficialReleaseArchive()).rejects.toMatchObject({ code: 'E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH', httpStatus: 422 });
  await expect(downloadNode()).rejects.toMatchObject({ code: 'E_NODE_ARCHIVE_HASH_MISMATCH', httpStatus: 422 });
  for (const prefix of ['http://example.com', 'https://u:p@x.com', 'https://x.com/?a', 'https://x.com/#x',
    'https://127.0.0.1', 'https://[::1]', 'https://169.254.169.254', 'https://10.1.1.1']) {
    expect(() => normalizeGithubMirrorPrefix(prefix)).toThrow();
  }
  await expect(performSafeHttpRequest({ url: urls[0]!, timeoutMs: 500, policy: {
    ...manager['buildOutboundPolicy'](), dnsLookup: async () => ['10.0.0.8'],
  } })).rejects.toThrow();
});

it('resolves direct and proxy routes for every redirect, honoring NO_PROXY and registry mappings', async () => {
  const options = { env: {}, windowsSystemProxyReader: () => '127.0.0.1:7890' };
  const chain = ['https://modelscope.cn/', cdn, 'https://hf-mirror.com/', 'https://cas-bridge.xethub.hf.co/obj',
    'https://huggingface.co/', 'https://github.com/'];
  const routes: string[] = [];
  const response = await performSafeHttpRequest({
    url: chain[0]!, policy: { dnsLookup }, timeoutMs: 1500,
    resolveProxyUrl: url => {
      const route = resolveSmartOutboundProxyUrl(url, options);
      routes.push(route);
      return route;
    },
    fetchImpl: async () => routes.length < chain.length ? Response.redirect(chain[routes.length]!) : new Response('ok'),
  });
  await readSafeStreamToBuffer(response);
  expect(routes).toEqual(['', '', proxy, proxy, proxy, proxy]);
  expect(resolveSmartOutboundProxyUrl(cdn, { proxyUrl: proxy })).toBe('');
  expect(resolveSmartOutboundProxyUrl(chain[5]!, { ...options, env: { NO_PROXY: 'github.com' } })).toBe('');
  expect(resolveSmartOutboundProxyUrl(chain[5]!, { env: {}, windowsSystemProxyReader: () => 'http=localhost:123;https=127.0.0.1:7890' })).toBe(proxy);
});

it('imports real binary fixtures through authenticated HTTP and the existing tool, rejecting forgeries and reparse points', async () => {
  const p = provision();
  const server = await startLocalStudioServer({
    dataDir: path.join(root, 'server'), autoDiscoverSharedDir: false,
    runtimeDeps: { runtimeTempDir: path.join(root, 'runtime'), bootstrapProvisioner: p },
  });
  const request = (body: object, route = 'env/bootstrap/import-local-weight', method = 'POST') =>
    fetch(server.apiBaseUrl + '/api/' + route, {
      method, headers: { 'x-comfy-scratch-token': server.authToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const gguf = packs.krea2_turbo_gguf_q4km.files[0]!;
  const original = gguf.sha256;
  try {
    const settings = await request({ githubMirrorPrefix: 'https://93.184.216.34/cache/' }, 'settings', 'PUT');
    expect(settings.status).toBe(200);
    expect(server.adapter.storage.readSettings().githubMirrorPrefix).toBe('https://93.184.216.34/cache');
    expect((await request({ githubMirrorPrefix: 'https://127.0.0.1' }, 'settings', 'PUT')).status).toBe(400);
    const sourceFilePath = path.join(root, 'source.safetensors');
    const args = { sourceFilePath, packId: 'illustrious_xl_v20', filename: file.filename };
    await writeFile(sourceFilePath, 'forged');
    expect((await request(args)).status).toBe(422);
    await writeFile(sourceFilePath, createValidSafetensorsBuffer({ metadata: { sim_model: 'stub' } }).buffer);
    expect((await request(args)).status).toBe(422);
    await writeFile(sourceFilePath, data);
    const link = path.join(root, 'linked');
    const dir = path.join(root, 'outside');
    await mkdir(dir);
    await writeFile(path.join(dir, 'source.safetensors'), data);
    await symlink(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
    expect((await request({ ...args, sourceFilePath: path.join(link, 'source.safetensors') })).status).toBe(400);
    const response = await request(args);
    expect(response.status).toBe(200);
    expect((await response.json()).curatedPacks).toContainEqual(expect.objectContaining({ packId: args.packId, installed: true }));
    expect(await readFile(path.join(root, 'models', file.artifactKey))).toEqual(data);
    const binary = createValidGgufBuffer({ dims: [256, 32] });
    const ggufPath = path.join(root, 'source.gguf');
    await writeFile(ggufPath, binary);
    const toolArgs = { action: 'import_local_weight', artifactKey: gguf.artifactKey, sourceFilePath: ggufPath };
    const badDigest = await request(toolArgs);
    expect(badDigest.status).toBe(422);
    expect((await badDigest.json()).code).toBe('E_BOOTSTRAP_MODEL_VERIFY');
    // Bind the small GGUF fixture to an independent test digest and provision its two companions.
    Object.assign(gguf, { sha256: sha(binary) });
    for (const item of packs.krea2_turbo_gguf_q4km.files.slice(1)) {
      const target = path.join(root, 'models', item.artifactKey);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, data);
    }
    const { envSetupTool } = createEnvironmentTools({ bootstrapProvisioner: p } as Parameters<typeof createEnvironmentTools>[0]);
    const result = await envSetupTool.execute(toolArgs, { signal: new AbortController().signal });
    expect(result).toMatchObject({ ok: true, curatedPacks: expect.arrayContaining([
      expect.objectContaining({ packId: 'krea2_turbo_gguf_q4km', installed: true }),
    ]) });
    expect(await readFile(path.join(root, 'models', gguf.artifactKey))).toEqual(binary);
    expect((await readdir(path.join(root, 'models', 'unet'))).some(name => name.endsWith('.part'))).toBe(false);
  } finally {
    Object.assign(gguf, { sha256: original });
    await server.close();
  }
}, 15000);

it('renders both route tiers, missing-file import forms, ZIP and prefix settings without pictographs', async () => {
  const store = new StudioStore({ transport: {} });
  try {
    store.openEnvDrawer({ tab: 'bootstrap' });
    store.setEnvCategoryFilter('all');
    const snapshot = store.getSnapshot();
    const html = renderToStaticMarkup(React.createElement(EnvironmentSetupDrawer, { store, snapshot }));
    expect(html).toContain('魔搭国内直连');
    expect(html).toContain('跨境源 · 可本地导入');
    expect(html).toContain('data-import-pack-toggle="noobai_xl_v11"');
    expect(html).toContain('NoobAI-XL-v1.1.safetensors');
    expect(html).toContain('核验并导入');
    expect(html).toContain('bootstrap-local-zip-input');
    const settings = renderToStaticMarkup(React.createElement(EnvironmentSetupDrawer, { store, snapshot: {
      ...snapshot, env: { ...snapshot.env, activeTab: 'settings' },
      hostCapabilities: { ...snapshot.hostCapabilities, showBuiltinSettingsTab: true },
    } }));
    expect(settings).toContain('data-settings-input="githubMirrorPrefix"');
  } finally {
    store.dispose();
  }
  for (const name of [
    'adapters/agy/client-entry.tsx', 'client/drawers/EnvironmentSetupDrawer.tsx', 'client/styles.ts',
    'client/store/environment-store.ts', 'client/store/host-transport.ts', 'client/store/studio-defaults.ts',
    'client/store/studio-types.ts', 'compiler/csrecipe-codec.ts', 'core/host-adapter.ts', 'shared/model-packs.ts',
    'shared/types.ts', 'host/bootstrap-provisioner.ts', 'host/custom-node-manager.ts', 'host/dsh-host-adapter.ts',
    'host/host-runtime.ts', 'host/host-settings.ts', 'host/index.ts', 'host/lora-hub.ts', 'host/network-security.ts',
    'host/tools/environment.ts',
  ]) expect(await readFile(path.join('src', name), 'utf8'), name).not.toMatch(/\p{Extended_Pictographic}/u);
});
