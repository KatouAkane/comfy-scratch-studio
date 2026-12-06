import { deflateSync } from 'node:zlib';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '../src/dsh-ambient.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createRelativeHostTransport } from '../src/client/store/studio-store.js';
import { buildPresetWorkspaceAst } from '../src/compiler/index.js';
import * as hostPlugin from '../src/host/index.js';
import {
  classifyLoraBaseModel,
  GalleryLibrary,
  isAllowedWriteRequestHeaders,
  isSameAuthorityWriteOrigin,
  LoraHub,
  renderStandaloneStageHtml,
  resolveSystemEnvProxyUrl,
} from '../src/host/index.js';
import { Rx9070XtSimulator } from '../src/simulator/index.js';
import {
  COMFY_SCRATCH_CLIENT_CSRF_HEADER,
  COMFY_SCRATCH_CLIENT_CSRF_VALUE,
  type DiscoveredDistroCandidate,
  type ScratchWorkspaceAst,
} from '../src/shared/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeTinyPngBuffer(): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawScanlines = Buffer.alloc(4 * (1 + 4 * 4), 0);
  for (let y = 0; y < 4; y += 1) {
    rawScanlines[y * 17] = 0;
    for (let x = 0; x < 4; x += 1) {
      const off = y * 17 + 1 + x * 4;
      rawScanlines[off] = 60;
      rawScanlines[off + 1] = 120;
      rawScanlines[off + 2] = 200;
      rawScanlines[off + 3] = 255;
    }
  }
  const idat = deflateSync(rawScanlines);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    await fn?.();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

describe('T018 v0.2.2 Desktop/LAN CSRF compatibility & E1-E8 test report closure', () => {
  it('attaches X-Comfy-Scratch-Client: 1 on Client & /stage writes and validates legacy Desktop + plain-HTTP LAN headers', async () => {
    const capturedCalls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headersRecord: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headersRecord[k.toLowerCase()] = String(v);
        }
      }
      capturedCalls.push({
        url: String(input),
        method: String(init?.method ?? 'GET'),
        headers: headersRecord,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    cleanups.push(() => {
      globalThis.fetch = origFetch;
    });

    const transport = createRelativeHostTransport();
    await transport.putWorkspace?.(buildPresetWorkspaceAst('break_dimension_cinema_lighting'));
    await transport.submitQueue?.({
      workspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      targetQueue: 'normal',
      userApproved: true,
    });

    expect(capturedCalls.length).toBe(2);
    for (const call of capturedCalls) {
      expect(call.url.startsWith('comfy-scratch/api/')).toBe(true);
      expect(call.headers[COMFY_SCRATCH_CLIENT_CSRF_HEADER]).toBe(COMFY_SCRATCH_CLIENT_CSRF_VALUE);
    }

    const stageHtml = renderStandaloneStageHtml({ initialTheme: 'dark' });
    expect(stageHtml).toContain("'x-comfy-scratch-client': '1'");

    expect(isSameAuthorityWriteOrigin('http://192.168.1.20:9991', '192.168.1.20:9991')).toBe(true);
    expect(isSameAuthorityWriteOrigin('https://studio.example.com', 'studio.example.com:443')).toBe(true);
    expect(isSameAuthorityWriteOrigin('http://localhost:9991', '127.0.0.1:9991')).toBe(false);
    expect(isSameAuthorityWriteOrigin('null', '127.0.0.1:9991')).toBe(false);

    // Legacy dsh-desktop forwardWebRequest (no sec-fetch-site, no origin, keeps custom header)
    expect(
      isAllowedWriteRequestHeaders({
        host: '127.0.0.1:9991',
        [COMFY_SCRATCH_CLIENT_CSRF_HEADER]: '1',
      }),
    ).toBe(true);
    // Plain-HTTP LAN browser (no sec-fetch-site, matching origin + custom header)
    expect(
      isAllowedWriteRequestHeaders({
        host: '192.168.1.20:9991',
        origin: 'http://192.168.1.20:9991',
        [COMFY_SCRATCH_CLIENT_CSRF_HEADER]: '1',
      }),
    ).toBe(true);
    // Plain-HTTP cross-origin <form> (no sec-fetch-site, no custom header)
    expect(
      isAllowedWriteRequestHeaders({
        host: '192.168.1.20:9991',
        origin: 'http://192.168.1.20:9991',
      }),
    ).toBe(false);
  });

  it('E1 & E2: hydrates ModelScope PUT + repo/files .safetensors, flags Liblib code!=0 as sourceError, inherits HTTPS_PROXY/NO_PROXY, and accounts for all 4 sources', async () => {
    expect(classifyLoraBaseModel('krea/Krea-2-Turbo', [], 'krea2').arch).toBe('krea2');
    expect(classifyLoraBaseModel('KREA_2_TURBO', [], 'universal').arch).toBe('krea2');

    const mockEnv: NodeJS.ProcessEnv = {
      HTTPS_PROXY: 'http://127.0.0.1:10808',
      NO_PROXY: '.modelscope.cn,liblib.art,localhost,127.0.0.1',
    };
    expect(resolveSystemEnvProxyUrl('https://huggingface.co/api/models', mockEnv)).toBe(
      'http://127.0.0.1:10808/',
    );
    expect(resolveSystemEnvProxyUrl('https://www.modelscope.cn/api/v1/dolphin/models', mockEnv)).toBeUndefined();
    expect(resolveSystemEnvProxyUrl('https://www.liblib.art/api/www/model/list', mockEnv)).toBeUndefined();

    let sawModelScopePut = false;
    const domesticServer = http.createServer((req, res) => {
      const reqUrl = req.url ?? '/';
      if (req.method === 'HEAD') {
        res.statusCode = reqUrl.startsWith('/overseas-dead') ? 503 : 200;
        res.end();
        return;
      }
      if (req.method === 'PUT' && reqUrl === '/ms/api/v1/dolphin/models') {
        sawModelScopePut = true;
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            Code: 200,
            Data: {
              Model: {
                Models: [
                  {
                    Path: 'studio_user',
                    Name: 'rainy_krea2_lora',
                    ChineseName: '雨夜电影光_Krea2',
                    BaseModel: ['krea/Krea-2-Turbo'],
                    AigcAttributes: JSON.stringify({
                      SubVisionFoundation: 'KREA_2_TURBO',
                      TriggerWords: ['rainy_neon'],
                    }),
                    Avatar: 'https://img.alicdn.com/avatar.png',
                    CreatedBy: 'studio_user',
                  },
                ],
              },
            },
          }),
        );
        return;
      }
      if (req.method === 'GET' && reqUrl.startsWith('/api/v1/models/studio_user/rainy_krea2_lora/repo/files')) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            Code: 200,
            Data: {
              Files: [
                {
                  Name: 'README.md',
                  Path: 'README.md',
                  Size: 1024,
                  Type: 'blob',
                },
                {
                  Name: 'rainy_krea2_v1.safetensors',
                  Path: 'rainy_krea2_v1.safetensors',
                  Size: 157_286_400,
                  Sha256: '9e7e38fbe1bc90ade8fe16f546661550630cfc1a02b885f0552dc47bfc5ad678',
                  Type: 'blob',
                },
              ],
            },
          }),
        );
        return;
      }
      if (reqUrl.startsWith('/liblib/list')) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ code: 500, msg: 'Service exception', data: null }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => domesticServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => domesticServer.close(() => resolve())));
    const port = (domesticServer.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    const sharedDir = await makeTempDir('t018-lora-');
    const hub = new LoraHub({
      settings: {
        comfySharedDir: sharedDir,
        proxyUrl: '',
        civitaiApiKey: '',
        hfToken: '',
      },
      endpoints: {
        modelscopeProbeUrl: `${base}/ms/probe`,
        modelscopeSearchUrl: `${base}/ms/api/v1/dolphin/models`,
        liblibProbeUrl: `${base}/liblib/probe`,
        liblibSearchUrl: `${base}/liblib/list`,
        civitaiProbeUrl: `${base}/overseas-dead/civitai`,
        civitaiSearchUrl: `${base}/overseas-dead/civitai`,
        huggingfaceProbeUrl: `${base}/overseas-dead/hf`,
        huggingfaceSearchUrl: `${base}/overseas-dead/hf`,
      },
    });

    const res = await hub.search({ query: 'rainy', arch: 'krea2', domesticOnly: false });
    expect(sawModelScopePut).toBe(true);
    expect(res.candidates.length).toBe(1);
    expect(res.candidates[0]?.filename).toBe('rainy_krea2_v1.safetensors');
    expect(res.candidates[0]?.arch).toBe('krea2');
    expect(res.candidates[0]?.triggerWords).toContain('rainy_neon');
    expect(res.candidates[0]?.sha256).toBe(
      '9e7e38fbe1bc90ade8fe16f546661550630cfc1a02b885f0552dc47bfc5ad678',
    );

    expect(res.searchedSources).toEqual(['modelscope']);
    const errorSources = res.sourceErrors.map((e) => e.source).sort();
    expect(errorSources).toEqual(['civitai', 'huggingface', 'liblib']);
    expect(res.sourceErrors.find((e) => e.source === 'liblib')?.message).toContain('500');
  });

  it('E3–E8: reports removedBlockIds/preserveCustomBlocks & pixelUpscale, resets ghost workspaceId, expands env_setup items, exposes injected LoRA triggers, and backfills output/ PNGs once', async () => {
    const sharedDir = await makeTempDir('t018-tools-');
    const outputDir = path.join(sharedDir, 'output');
    await mkdir(outputDir, { recursive: true });
    await writeFile(path.join(outputDir, 'ComfyScratch_Krea2_00001_.png'), makeTinyPngBuffer());
    await writeFile(path.join(outputDir, 'ComfyScratch_Illustrious_00002_.png'), makeTinyPngBuffer());

    const registeredTools = new Map<string, ToolDefinition>();
    const effectCleanups: Array<() => void> = [];
    const mockCtx = {
      webServer: { register: () => () => {} },
      connection: {
        requestRejection: () => undefined,
        getBrowserAuthUrl: (u: string) => u,
      },
      tools: {
        register(def: ToolDefinition) {
          registeredTools.set(def.name, def);
          return () => {
            registeredTools.delete(def.name);
          };
        },
      },
      effect(fn: () => (() => void) | void) {
        const c = fn();
        if (typeof c === 'function') effectCleanups.push(c);
      },
      on: () => () => {},
    } as unknown as Context;

    const fakeDistro: DiscoveredDistroCandidate = {
      candidateId: 'dist_1',
      distroKind: 'comfy_desktop',
      labelZh: 'ComfyUI 官方桌面版',
      rootDir: 'D:\\ComfyUI',
      comfyCodeDir: 'D:\\ComfyUI\\resources',
      pythonExecPath: 'D:\\ComfyUI\\.venv\\Scripts\\python.exe',
      pythonExists: true,
      primaryAssetRoot: sharedDir,
      inPlaceAssetMode: false,
      extraModelConfigPath: null,
      extraModelRootsCount: 1,
      detectedTorchBackend: 'cuda',
      detectedTorchVersion: '2.11.0+cu128',
      recommendedHardwareProfile: 'cuda_nvidia',
      modelSummaryCount: 5,
    };

    const fastSim = new Rx9070XtSimulator({ stepIntervalMs: 5 });
    hostPlugin.apply(
      mockCtx,
      {
        simulatorMode: 'rx9070xt_twin',
        comfySharedDir: sharedDir,
      },
      {
        simulator: fastSim,
        distroScanner: async () => [fakeDistro],
      },
    );
    cleanups.push(() => {
      for (const c of effectCleanups.splice(0)) c();
    });

    const getTool = (name: string) => registeredTools.get(name)!;
    const signal = new AbortController().signal;

    // E3 + pixelUpscale + E6 + E7: Add pixelUpscale (1.5x) & LoRA with triggerWords
    const patch1 = (await getTool('comfy_workspace_patch').execute(
      {
        pixelUpscale: { enabled: true, scaleBy: 1.5 },
        addLora: {
          loraName: 'krea2_rainy.safetensors',
          arch: 'krea2',
          strengthModel: 0.8,
          strengthClip: 0,
          triggerWords: ['rainywindow'],
          autoInjectTriggers: true,
        },
      },
      { signal },
    )) as Record<string, unknown>;
    expect(patch1.ok).toBe(true);
    const patch1Render = (getTool('comfy_workspace_patch').output.render({}, patch1)[0] as { text: string }).text;
    expect(patch1Render).toContain('Resolution: 1536x864 -> 2304x1296');
    expect(patch1Render).toContain('Injected LoRA Triggers (1): rainywindow');
    expect(patch1Render).toContain('rawPromptIncluded=false');
    expect(patch1Render).toContain('Sampler:');
    expect(patch1Render).toContain('Output Filename Prefix:');

    // E4 + E3: Save custom preset -> apply custom preset (sets ws_custom_*) -> switch back to built-in preset
    const saved = (await getTool('comfy_preset_manage').execute(
      { action: 'save', labelZh: '测试模板E4' },
      { signal },
    )) as { savedPreset: { presetId: string } };
    const customId = saved.savedPreset.presetId;
    await getTool('comfy_preset_manage').execute(
      { action: 'apply', presetId: customId },
      { signal },
    );

    const wsAfterCustom = (await getTool('comfy_workspace_get').execute(
      { includeRawAst: true },
      { signal },
    )) as { workspace: ScratchWorkspaceAst };
    expect(wsAfterCustom.workspace.workspaceId).toBe(`ws_${customId}`);

    // Apply built-in preset WITHOUT preserveCustomBlocks -> reports removedBlockIds & resets workspaceId!
    const applyDrop = (await getTool('comfy_preset_manage').execute(
      { action: 'apply', presetId: 'break_dimension_cinema_lighting' },
      { signal },
    )) as { removedBlockIds: string[] };
    expect(applyDrop.removedBlockIds).toContain('upscale_tier_auto');
    const dropRender = (getTool('comfy_preset_manage').output.render({}, applyDrop)[0] as { text: string }).text;
    expect(dropRender).toContain('Removed Blocks');

    const wsAfterBuiltIn = (await getTool('comfy_workspace_get').execute(
      { includeRawAst: true },
      { signal },
    )) as { workspace: ScratchWorkspaceAst };
    expect(wsAfterBuiltIn.workspace.workspaceId).toBe('ws_default');

    // Re-apply custom preset (has upscale_tier_auto), then switch to built-in WITH preserveCustomBlocks=true!
    await getTool('comfy_preset_manage').execute({ action: 'apply', presetId: customId }, { signal });
    const applyKeep = (await getTool('comfy_preset_manage').execute(
      {
        action: 'apply',
        presetId: 'break_dimension_cinema_lighting',
        preserveCustomBlocks: true,
      },
      { signal },
    )) as { preservedBlockIds: string[] };
    expect(applyKeep.preservedBlockIds).toContain('upscale_tier_auto');
    const wsAfterKeep = (await getTool('comfy_workspace_get').execute(
      { includeRawAst: true },
      { signal },
    )) as { workspace: ScratchWorkspaceAst };
    expect(Boolean(wsAfterKeep.workspace.blocks.upscale_tier_auto)).toBe(true);

    // E5: env_setup renders full item details for scan_existing & list_custom_nodes
    const scanRes = await getTool('comfy_env_setup').execute({ action: 'scan_existing' }, { signal });
    const scanText = (getTool('comfy_env_setup').output.render({}, scanRes)[0] as { text: string }).text;
    expect(scanText).toContain('ComfyUI 官方桌面版');
    expect(scanText).toContain('D:\\ComfyUI');

    const nodesRes = await getTool('comfy_env_setup').execute({ action: 'list_custom_nodes' }, { signal });
    const nodesText = (getTool('comfy_env_setup').output.render({}, nodesRes)[0] as { text: string }).text;
    expect(nodesText).toContain('comfyui_controlnet_aux');
    expect(nodesText).toContain('[not_installed]');

    // E8: Gallery list auto-backfills the 2 historical ComfyScratch_*.png files, and deleting one does NOT resurrect it!
    const galList1 = (await getTool('comfy_gallery_manage').execute({ action: 'list' }, { signal })) as {
      totalCount: number;
      entries: Array<{ entryId: string }>;
    };
    expect(galList1.totalCount).toBe(2);

    const firstId = galList1.entries[0]!.entryId;
    await getTool('comfy_gallery_manage').execute(
      { action: 'delete', entryId: firstId },
      { signal },
    );

    const freshGallery = new GalleryLibrary({ resolveSharedDir: () => sharedDir });
    const afterReload = await freshGallery.listEntries();
    expect(afterReload.length).toBe(1);
  });
});
