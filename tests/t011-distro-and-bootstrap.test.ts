import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '../src/dsh-ambient.js';
import {
  ComfyScratchWorkbench,
  ComfyToolViewCard,
  EnvironmentSetupDrawer,
  StudioStore,
} from '../src/client/index.js';
import { compileWorkspaceAst } from '../src/compiler/index.js';
import {
  BootstrapError,
  BootstrapProvisioner,
  createHostRuntime,
  createHostSettingsReader,
  extractZipBufferSafe,
  parseExtraModelPathsYaml,
  parseNvidiaSmiGpuOutput,
  parseWindowsVideoControllerJson,
  registerComfyAgentTools,
  resolveDistroLayout,
  resolveEffectiveHardwareProfile,
  scanLocalComfyDistributions,
  scanMergedModelsCatalog,
} from '../src/host/index.js';
import {
  CURATED_BASE_MODEL_PACKS,
  buildPresetWorkspaceAst,
  computeDeduplicatedSelectionPlan,
  evaluatePackGpuFit,
  getRecommendedInitialPacksForGpu,
} from '../src/shared/index.js';
import {
  BootstrapSimulator,
  buildUncompressedZipBuffer,
  createValidSafetensorsBuffer,
} from '../src/simulator/index.js';

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    await fn?.();
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupCallbacks.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('T011: Distro Out-of-the-Box Compatibility, Peaceful Attach & Auto-Adaptive Bootstrap', () => {
  it('detects Akibanzu (秋叶绘世包), Official Portable, Comfy Desktop, and Stability Matrix layouts from outer or inner paths', async () => {
    const sandbox = await makeTempDir('t011-distros-');

    // 1. Akibanzu / 秋叶绘世整合包 (`<root>/绘世启动器.exe` + `<root>/python/python.exe` + `<root>/ComfyUI/main.py`)
    const qiuyeRoot = path.join(sandbox, 'ComfyUI-aki-v3');
    await mkdir(path.join(qiuyeRoot, 'ComfyUI', 'models', 'checkpoints'), { recursive: true });
    await mkdir(path.join(qiuyeRoot, 'python', 'Lib', 'site-packages', 'torch'), {
      recursive: true,
    });
    await writeFile(path.join(qiuyeRoot, '绘世启动器.exe'), 'MZ-launcher');
    await writeFile(path.join(qiuyeRoot, 'python', 'python.exe'), 'MZ-py');
    await writeFile(
      path.join(qiuyeRoot, 'python', 'Lib', 'site-packages', 'torch', 'version.py'),
      "__version__ = '2.11.0+cu128'\ncuda = '12.8'\nhip = None\n",
      'utf8',
    );
    await writeFile(path.join(qiuyeRoot, 'ComfyUI', 'main.py'), 'print("qiuye")\n', 'utf8');
    await writeFile(
      path.join(qiuyeRoot, 'ComfyUI', 'models', 'checkpoints', 'qiuye_anime.safetensors'),
      createValidSafetensorsBuffer({ tensorByteLength: 64 }).buffer,
    );

    const fromOuter = resolveDistroLayout({ comfyInstallDir: qiuyeRoot });
    const fromInner = resolveDistroLayout({ comfyInstallDir: path.join(qiuyeRoot, 'ComfyUI') });
    expect(fromOuter.distroKind).toBe('akibanzu_launcher');
    expect(fromInner.distroKind).toBe('akibanzu_launcher');
    expect(fromOuter.comfyCodeDir).toBe(path.join(qiuyeRoot, 'ComfyUI'));
    expect(fromOuter.pythonExecPath).toBe(path.join(qiuyeRoot, 'python', 'python.exe'));
    expect(fromOuter.pythonExists).toBe(true);
    expect(fromOuter.inPlaceAssetMode).toBe(true);
    expect(fromOuter.primaryAssetRoot).toBe(path.join(qiuyeRoot, 'ComfyUI'));
    expect(fromOuter.detectedTorchBackend).toBe('cuda');
    expect(fromOuter.detectedTorchVersion).toBe('2.11.0+cu128');

    // 2. Official Portable / 黑鹤 / 机制罗 A卡包 (`<root>/python_embeded/python.exe` + ROCm torch)
    const portableRoot = path.join(sandbox, 'ComfyUI_windows_portable_amd');
    await mkdir(path.join(portableRoot, 'ComfyUI'), { recursive: true });
    await mkdir(path.join(portableRoot, 'python_embeded', 'Lib', 'site-packages', 'torch'), {
      recursive: true,
    });
    await writeFile(path.join(portableRoot, 'python_embeded', 'python.exe'), 'MZ-embed');
    await writeFile(
      path.join(portableRoot, 'python_embeded', 'Lib', 'site-packages', 'torch', 'version.py'),
      "__version__ = '2.9.1+rocm7.2.1'\ncuda = None\nhip = '7.2.1'\n",
      'utf8',
    );
    await writeFile(path.join(portableRoot, 'ComfyUI', 'main.py'), 'print("portable")\n', 'utf8');

    const portableLayout = resolveDistroLayout({ comfyInstallDir: portableRoot });
    expect(portableLayout.distroKind).toBe('portable_embeded');
    expect(portableLayout.pythonExecPath).toBe(
      path.join(portableRoot, 'python_embeded', 'python.exe'),
    );
    expect(portableLayout.inPlaceAssetMode).toBe(true);
    expect(portableLayout.detectedTorchBackend).toBe('rocm');
    expect(
      resolveEffectiveHardwareProfile({
        configured: 'auto',
        detectedTorchBackend: portableLayout.detectedTorchBackend,
      }),
    ).toBe('rocm_rx9070xt');

    // 3. Stability Matrix (`<Data>/Packages/ComfyUI/venv/Scripts/python.exe` + `<Data>/Models/...`)
    const smData = path.join(sandbox, 'StabilityMatrixData');
    const smComfy = path.join(smData, 'Packages', 'ComfyUI');
    await mkdir(path.join(smComfy, 'venv', 'Scripts'), { recursive: true });
    await mkdir(path.join(smData, 'Models', 'StableDiffusion'), { recursive: true });
    await writeFile(path.join(smComfy, 'venv', 'Scripts', 'python.exe'), 'MZ-sm');
    await writeFile(path.join(smComfy, 'main.py'), 'print("sm")\n', 'utf8');
    await writeFile(
      path.join(smData, 'Models', 'StableDiffusion', 'sm_shared_xl.safetensors'),
      createValidSafetensorsBuffer({ tensorByteLength: 64 }).buffer,
    );

    const smLayout = resolveDistroLayout({ comfyInstallDir: smComfy });
    expect(smLayout.distroKind).toBe('stability_matrix');
    expect(smLayout.extraModelPaths?.checkpointsDirs).toContain(
      path.join(smData, 'Models', 'StableDiffusion'),
    );

    const discovered = await scanLocalComfyDistributions({
      extraCandidateDirs: [qiuyeRoot, portableRoot, smComfy],
    });
    expect(discovered.map((d) => d.distroKind).sort()).toEqual([
      'akibanzu_launcher',
      'portable_embeded',
      'stability_matrix',
    ]);
  });

  it('parses extra_model_paths.yaml safely, blocks UNC & path traversal escapes, and merges models', async () => {
    const sandbox = await makeTempDir('t011-yaml-');
    const qiuyeComfy = path.join(sandbox, 'ComfyUI');
    const externalWebui = path.join(sandbox, 'sd-webui-aki-v4');
    await mkdir(path.join(qiuyeComfy, 'models', 'checkpoints'), { recursive: true });
    await mkdir(path.join(externalWebui, 'models', 'Stable-diffusion'), { recursive: true });
    await mkdir(path.join(externalWebui, 'models', 'Lora'), { recursive: true });
    await mkdir(path.join(sandbox, 'outside_secret'), { recursive: true });

    await writeFile(
      path.join(qiuyeComfy, 'models', 'checkpoints', 'local_illustrious.safetensors'),
      createValidSafetensorsBuffer({ tensorByteLength: 64 }).buffer,
    );
    await writeFile(
      path.join(externalWebui, 'models', 'Stable-diffusion', 'webui_helloworld_xl.safetensors'),
      createValidSafetensorsBuffer({ tensorByteLength: 64 }).buffer,
    );
    await writeFile(
      path.join(externalWebui, 'models', 'Lora', 'webui_hanfu_style.safetensors'),
      createValidSafetensorsBuffer({ tensorByteLength: 64 }).buffer,
    );
    await writeFile(
      path.join(sandbox, 'outside_secret', 'escaped.safetensors'),
      createValidSafetensorsBuffer({ tensorByteLength: 64 }).buffer,
    );

    const yamlPath = path.join(qiuyeComfy, 'extra_model_paths.yaml');
    const yamlContent = [
      'a111:',
      `  base_path: "${externalWebui.replace(/\\/g, '/')}"`,
      '  checkpoints: models/Stable-diffusion',
      '  loras: |',
      '    models/Lora',
      '    ../outside_secret',
      'evil_unc:',
      '  base_path: "\\\\192.168.1.99\\smb_trap"',
      '  checkpoints: models',
      '',
    ].join('\n');
    await writeFile(yamlPath, yamlContent, 'utf8');

    const parsed = parseExtraModelPathsYaml(yamlContent, yamlPath);
    expect(parsed.checkpointsDirs).toEqual([
      path.join(externalWebui, 'models', 'Stable-diffusion'),
    ]);
    expect(parsed.lorasDirs).toEqual([path.join(externalWebui, 'models', 'Lora')]);
    // Both `../outside_secret` escape and `\\192.168.1.99\smb_trap` UNC share MUST be blocked!
    expect(parsed.lorasDirs).not.toContain(path.join(sandbox, 'outside_secret'));
    expect(parsed.allRoots.some((r) => r.includes('192.168.1.99'))).toBe(false);

    const merged = await scanMergedModelsCatalog(qiuyeComfy, {
      comfyCodeDir: qiuyeComfy,
      extraModelPaths: parsed,
    });
    expect(merged.checkpoints).toEqual([
      'local_illustrious.safetensors',
      'webui_helloworld_xl.safetensors',
    ]);
    expect(merged.loras).toEqual(['webui_hanfu_style.safetensors']);
  });

  it('routes 10+1 curated model packs across Blackwell NVFP4, RX 9070 XT 16G WMI cap, and deduplicates shared Qwen3VL/VAE bytes', () => {
    expect(CURATED_BASE_MODEL_PACKS.length).toBe(20);
    const flf = CURATED_BASE_MODEL_PACKS.find(p => p.packId === 'wan21_flf2v_720p_14b_fp8')!;
    const ti2v = CURATED_BASE_MODEL_PACKS.find(p => p.packId === 'wan22_ti2v_5b_fp16')!;
    expect(flf.nominalTotalBytes).toBe(24_651_894_147);
    expect(ti2v.nominalTotalBytes).toBe(18_144_966_705);
    for (const pack of [flf, ti2v]) {
      expect(pack.canvasBinding).toBeUndefined();
      for (const member of pack.files) {
        expect(member.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(new URL(member.modelscopeUrl!).hostname).toBe('www.modelscope.cn');
      }
    }

    const rtx5070 = parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070 Laptop GPU, 8188, 12.0')!;
    expect(rtx5070.vendor).toBe('nvidia');
    expect(rtx5070.isBlackwellSm120).toBe(true);
    expect(rtx5070.recommendedKreaVariant).toBe('nvfp4');
    expect(getRecommendedInitialPacksForGpu(rtx5070)).toContain('krea2_turbo_nvfp4');

    // WMI uint32 `AdapterRAM` 4GB cap (`4293918720`) on AMD Radeon RX 9070 XT MUST infer 16GB!
    const rx9070xt = parseWindowsVideoControllerJson(
      JSON.stringify([
        { Name: 'AMD Radeon(TM) Graphics', AdapterRAM: 536870912 },
        { Name: 'AMD Radeon RX 9070 XT', AdapterRAM: 4293918720 },
      ]),
    )!;
    expect(rx9070xt.vendor).toBe('amd');
    expect(rx9070xt.isRdna3Or4).toBe(true);
    expect(rx9070xt.vramTotalBytes).toBe(16 * 1024 * 1024 * 1024);
    expect(rx9070xt.canBootstrapLocal).toBe(true);
    expect(getRecommendedInitialPacksForGpu(rx9070xt)).toContain('krea2_turbo_fp8');

    // Selecting both `krea2_turbo_fp8` and `qwen_image_fp8` MUST deduplicate the 5.14GB shared Qwen3VL + VAE!
    const dedup = computeDeduplicatedSelectionPlan({
      selectedPackIds: ['krea2_turbo_fp8', 'qwen_image_fp8'],
      installedFiles: {
        checkpoints: [],
        unetModels: [],
        clipModels: [],
        vaeModels: [],
        upscaleModels: [],
      },
    });
    expect(dedup.orderedUniqueFiles.map((f) => f.filename)).toEqual([
      'krea2_turbo_fp8_scaled.safetensors',
      'qwen3vl_4b_fp8_scaled.safetensors',
      'qwen_image_vae.safetensors',
      'qwen_image_fp8_e4m3fn.safetensors',
    ]);
    expect(dedup.deduplicatedSavedBytes).toBeGreaterThan(5 * 1024 * 1024 * 1024);

    // 8GB non-Blackwell GPU warns swap on FP8 Krea2 and highlights 6GB photoreal/anime packs
    const rtx4060 = parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 4060, 8188, 8.9')!;
    const kreaFp8Spec = CURATED_BASE_MODEL_PACKS.find((p) => p.packId === 'krea2_turbo_fp8')!;
    const juggernautSpec = CURATED_BASE_MODEL_PACKS.find((p) => p.packId === 'juggernaut_xl_v11')!;
    expect(evaluatePackGpuFit(kreaFp8Spec, rtx4060).fitBadgeKind).toBe('swap_warning');
    expect(evaluatePackGpuFit(juggernautSpec, rtx4060).fitBadgeKind).toBe('recommended_best');
  });

  it('peacefully attaches to an external 绘世启动器 (:8188) instance, purges only via /free, never kills external PID, and detaches when closed', async () => {
    let externalFreeCalls = 0;
    let externalAlive = true;
    const extServer: Server = createServer((req, res) => {
      if (!externalAlive) {
        req.socket.destroy();
        return;
      }
      if (req.method === 'GET' && req.url === '/system_stats') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            system: {
              os: 'nt',
              ram_total: 32e9,
              ram_free: 16e9,
              comfyui_version: '0.3.27',
              python_version: '3.12.14',
              pytorch_version: '2.11.0+cu128',
              embedded_python: true,
              argv: ['main.py'],
            },
            devices: [
              {
                name: 'NVIDIA GeForce RTX 5070',
                type: 'cuda',
                index: 0,
                vram_total: 8e9,
                vram_free: 6e9,
                torch_vram_total: 8e9,
                torch_vram_free: 6e9,
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/free') {
        externalFreeCalls += 1;
        res.statusCode = 200;
        res.end('{}');
        return;
      }
      if (req.method === 'GET' && req.url === '/object_info') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end('{}');
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => extServer.listen(0, '127.0.0.1', () => resolve()));
    cleanupCallbacks.push(
      () => new Promise<void>((resolve) => extServer.close(() => resolve())),
    );
    const extPort = (extServer.address() as AddressInfo).port;
    const extUrl = `http://127.0.0.1:${extPort}`;

    let killerCalls = 0;
    const tempDir = await makeTempDir('t011-attach-');
    const settings = createHostSettingsReader({
      simulatorMode: 'disabled',
      comfyBaseUrl: extUrl,
      comfyInstallDir: tempDir,
      comfySharedDir: tempDir,
    });

    const runtime = createHostRuntime(settings, {
      runtimeTempDir: path.join(tempDir, 'rt'),
      processTreeKiller: async () => {
        killerCalls += 1;
      },
      gpuDetector: async () =>
        parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070, 8188, 12.0')!,
      diskScanner: async () => [],
      distroScanner: async () => [],
    });
    cleanupCallbacks.push(() => runtime.dispose());

    const attached = await runtime.processManager.probeExternalAttach(800);
    expect(attached).toBe(true);
    expect(runtime.processManager.state).toBe('ready_idle');
    expect(runtime.processManager.isExternalUnmanagedInstance).toBe(true);
    expect(runtime.processManager.ownershipMode).toBe('external_attached');

    await runtime.queueScheduler.purgeNow('manual');
    expect(externalFreeCalls).toBe(1);

    // Stopping ProcessManager MUST NOT invoke processTreeKiller on external instance!
    await runtime.processManager.stop();
    expect(killerCalls).toBe(0);

    // Re-attach, then simulate user closing 绘世启动器 externally -> auto-detach back to `cold_stopped`
    expect(await runtime.processManager.probeExternalAttach(800)).toBe(true);
    externalAlive = false;
    expect(await runtime.processManager.probeExternalAttach(300)).toBe(false);
    expect(runtime.processManager.state).toBe('cold_stopped');
    expect(runtime.processManager.ownershipMode).toBe('cold_unstarted');
  });

  it('enforces confirmationToken, blocks insufficient disk, Zip-Slip & corrupt .safetensors, resumes via HTTP 206 Range, and binds pack to canvas', async () => {
    const sandbox = await makeTempDir('t011-bootstrap-');
    const targetDir = path.join(sandbox, 'DSH-Comfy-Target');

    // 1. Direct Zip-Slip adversarial buffer test
    const maliciousZip = buildUncompressedZipBuffer([
      { name: 'ComfyUI-rel/main.py', content: 'ok' },
      { name: 'ComfyUI-rel/../../pwned.txt', content: 'evil' },
    ]);
    await expect(
      extractZipBufferSafe(maliciousZip, path.join(sandbox, 'extract-dest')),
    ).rejects.toMatchObject({ code: 'E_BOOTSTRAP_ZIP_SLIP' });
    await expect(
      rm(path.join(sandbox, 'pwned.txt')),
    ).rejects.toThrow();

    // 2. BootstrapSimulator with mid-stream disconnect on first attempt -> proves HTTP 206 Range resume!
    const bootSim = new BootstrapSimulator({
      stepDelayMs: 5,
      interruptFirstModelDownloadAfterBytes: 48,
    });
    await bootSim.start();
    cleanupCallbacks.push(() => bootSim.stop());

    let activatedInfo = null as { comfyCodeDir: string; primaryAssetRoot: string } | null;
    let simulatedFreeGb = 2; // Start with insufficient 2GB free disk!

    const provisioner = new BootstrapProvisioner({
      getProxyUrl: () => '',
      detectGpu: async () =>
        parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070, 8188, 12.0')!,
      getDefaultTargetRoot: async () => targetDir,
      getCurrentActiveAssetRoot: () => path.join(targetDir, 'ComfyUI-Shared'),
      getInstalledModelFiles: async (assetRoot) => {
        const cat = await scanMergedModelsCatalog(assetRoot);
        return {
          checkpoints: cat.checkpoints,
          unetModels: cat.unetModels,
          clipModels: cat.clipModels,
          vaeModels: cat.vaeModels,
          upscaleModels: cat.upscaleModels,
        };
      },
      onActivateProvisionedEnv: async (info) => {
        activatedInfo = {
          comfyCodeDir: info.comfyCodeDir,
          primaryAssetRoot: info.primaryAssetRoot,
        };
      },
      simulator: bootSim,
      statfsImpl: async () => ({
        bavail: Math.floor((simulatedFreeGb * 1024 * 1024 * 1024) / 4096),
        blocks: Math.floor((200 * 1024 * 1024 * 1024) / 4096),
        bsize: 4096,
      }),
    });

    // Insufficient disk space -> ticket flags `diskSpaceSufficient = false` and start blocks with 409!
    const lowDiskPlan = await provisioner.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      selectedPacks: ['helloworld_xl_70'],
    });
    expect(lowDiskPlan.ticket?.diskSpaceSufficient).toBe(false);
    await expect(
      provisioner.startApprovedBootstrap({
        planId: lowDiskPlan.jobId,
        confirmationToken: lowDiskPlan.ticket!.confirmationToken!,
        userConfirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'E_BOOTSTRAP_INSUFFICIENT_DISK', httpStatus: 409 });

    // Increase free disk to 80GB and verify missing/forged token is strictly blocked with 403!
    simulatedFreeGb = 80;
    const validPlan = await provisioner.preparePlan({
      mode: 'full_engine_and_models',
      targetRootDir: targetDir,
      selectedPacks: ['helloworld_xl_70', 'essential_upscale_vae_kit'],
    });
    expect(validPlan.ticket?.diskSpaceSufficient).toBe(true);

    // Agent-sanitized snapshot MUST strip `confirmationToken`!
    const agentView = provisioner.sanitizeJobForAgent(validPlan);
    expect(agentView?.ticket?.confirmationToken).toBeUndefined();

    await expect(
      provisioner.startApprovedBootstrap({
        planId: validPlan.jobId,
        confirmationToken: 'forged_token_value',
        userConfirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'E_BOOTSTRAP_CONFIRMATION_REQUIRED', httpStatus: 403 });

    // Confirm with authentic token -> runs full 6 stages + HTTP 206 Range resume + .safetensors header verify!
    await provisioner.startApprovedBootstrap({
      planId: validPlan.jobId,
      confirmationToken: validPlan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const completed = await provisioner.waitForIdle();
    expect(completed?.status).toBe('completed');
    expect(completed?.overallPercent).toBe(100);
    expect(bootSim.rangeResumeHits).toBeGreaterThanOrEqual(1);
    expect(activatedInfo?.comfyCodeDir).toBe(path.join(targetDir, 'ComfyUI'));

    // Corrupt `.safetensors` header (`PK\x03\x04` disguised ZIP) MUST fail verification and never commit!
    bootSim.setFaults({ injectCorruptModelHeader: true });
    const corruptPlan = await provisioner.preparePlan({
      mode: 'models_only',
      targetRootDir: path.join(targetDir, 'ComfyUI-Shared'),
      selectedPacks: ['noobai_xl_v11'],
    });
    await provisioner.startApprovedBootstrap({
      planId: corruptPlan.jobId,
      confirmationToken: corruptPlan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const failedJob = await provisioner.waitForIdle();
    expect(failedJob?.status).toBe('failed');
    expect(failedJob?.errorZh).toContain('魔数校验拦截');

    // Applying installed `helloworld_xl_70` or `qwen_image_fp8` onto canvas produces valid compiled prompt!
    const initialWs = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const switchedOriental = provisioner.applyInstalledPackToWorkspace(
      initialWs,
      'helloworld_xl_70',
    );
    const compiledOriental = compileWorkspaceAst(switchedOriental);
    expect(compiledOriental.ok).toBe(true);
    expect(compiledOriental.arch).toBe('illustrious');
    expect(JSON.stringify(compiledOriental.comfyPrompt)).toContain(
      'LEOSAM_HelloWorldXL_v7.0.safetensors',
    );

    const switchedQwen = provisioner.applyInstalledPackToWorkspace(
      switchedOriental,
      'qwen_image_fp8',
    );
    const compiledQwen = compileWorkspaceAst(switchedQwen);
    expect(compiledQwen.ok).toBe(true);
    expect(compiledQwen.arch).toBe('krea2');
    expect(JSON.stringify(compiledQwen.comfyPrompt)).toContain(
      'qwen_image_fp8_e4m3fn.safetensors',
    );
  });

  it('registers comfy_env_setup (stripping confirmationToken) and renders smart banner, EnvironmentSetupDrawer & ScratchBlockCard model dropdowns', async () => {
    const tempDir = await makeTempDir('t011-ui-');
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: path.join(tempDir, 'shared'),
    });
    const runtime = createHostRuntime(settings, {
      runtimeTempDir: path.join(tempDir, 'rt'),
      gpuDetector: async () =>
        parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 5070, 8188, 12.0')!,
      diskScanner: async () => [
        {
          mountPath: 'D:\\',
          defaultInstallRoot: 'D:\\DSH-ComfyUI',
          freeBytes: 120 * 1024 * 1024 * 1024,
          totalBytes: 500 * 1024 * 1024 * 1024,
          isSystemDrive: false,
          recommended: true,
        },
      ],
      distroScanner: async () => [],
    });
    cleanupCallbacks.push(() => runtime.dispose());

    const tools = new Map<string, ToolDefinition>();
    const fakeCtx = {
      tools: {
        register(def: ToolDefinition) {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
      effect(fn: () => void | (() => void)) {
        const c = fn();
        return () => c?.();
      },
    } as unknown as Context;

    let ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    registerComfyAgentTools(fakeCtx, {
      settings,
      comfyClient: runtime.comfyClient,
      processManager: runtime.processManager,
      queueScheduler: runtime.queueScheduler,
      bootstrapProvisioner: runtime.bootstrapProvisioner,
      inspectEnvironment: () => runtime.inspectEnvironment(),
      scanLocalDistros: (d) => runtime.scanLocalDistros(d),
      getWorkspace: () => ws,
      setWorkspace: (next) => {
        ws = next;
        return compileWorkspaceAst(ws);
      },
      broadcastSse: () => {},
    });

    const envTool = tools.get('comfy_env_setup')!;
    expect(envTool).toBeDefined();
    const prepOut = (await envTool.execute(
      { action: 'prepare_bootstrap', stylePreference: 'oriental' },
      { signal: new AbortController().signal },
    )) as {
      ok: boolean;
      started: boolean;
      autoRunExemptBlocked: boolean;
      pendingBootstrapJob: { ticket?: { confirmationToken?: string } } | null;
    };
    expect(prepOut.ok).toBe(true);
    expect(prepOut.started).toBe(false);
    expect(prepOut.autoRunExemptBlocked).toBe(true);
    expect(prepOut.pendingBootstrapJob?.ticket?.confirmationToken).toBeUndefined();

    // Render Client Workbench + Smart Banner + EnvironmentSetupDrawer + ToolViewCard
    const report = await runtime.inspectEnvironment();
    const { packs } = await runtime.bootstrapProvisioner.getHydratedCatalog();
    const store = new StudioStore({
      transport: {
        inspectEnvironment: async () => ({
          ok: true,
          report,
          discoveredDistros: [],
          curatedPacks: packs,
          bootstrapJob: runtime.bootstrapProvisioner.getActiveJob(),
        }),
      },
    });
    cleanupCallbacks.push(() => store.dispose());

    // Simulate health snapshot advertising local GPU bootstrap capability -> renders smart banner
    (
      store as unknown as {
        applyServerEnvelope: (e: unknown) => void;
      }
    ).applyServerEnvelope({
      seq: 1,
      type: 'snapshot',
      timestamp: new Date().toISOString(),
      payload: {
        health: {
          ...store.getSnapshot().health,
          canBootstrapLocalGpu: true,
          gpuLabel: 'RTX 5070 (8G CUDA)',
        },
      },
    });

    const bannerHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store }),
    );
    expect(bannerHtml).toContain('env-guidance-banner');
    expect(bannerHtml).toContain('RTX 5070 (8G CUDA)');
    expect(bannerHtml).toContain('cs-unet-list-');

    store.openEnvDrawer({ tab: 'bootstrap' });
    await store.refreshEnvironmentInspection();
    store.setEnvCategoryFilter('all');

    const drawerHtml = renderToStaticMarkup(
      React.createElement(EnvironmentSetupDrawer, {
        store,
        snapshot: store.getSnapshot(),
      }),
    );
    expect(drawerHtml).toContain('Illustrious XL v2.0');
    expect(drawerHtml).toContain('LEOSAM HelloWorld XL 7.0');
    expect(drawerHtml).toContain('Juggernaut XL v11');
    expect(drawerHtml).toContain('Qwen-Image (FP8)');
    expect(drawerHtml).toContain('Krea 2 Turbo (NVFP4)');

    const toolCardHtml = renderToStaticMarkup(
      React.createElement(ComfyToolViewCard, {
        toolName: 'comfy_env_setup',
        callId: 'call_env_1',
        phase: 'result',
        block: {
          kind: 'tool-result',
          callId: 'call_env_1',
          name: 'comfy_env_setup',
          content: [{ type: 'text', text: '已生成东方国风底座待确认单' }],
          meta: { autoRunExemptBlocked: true },
          isError: false,
        },
        onOpenEnvDrawer: () => {},
      }),
    );
    expect(toolCardHtml).toContain('本地环境与精选底座向导');
    expect(toolCardHtml).toContain('需人工确认');
  });
});
