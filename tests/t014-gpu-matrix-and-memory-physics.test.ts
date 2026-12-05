import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_TWIN_GPU_PROFILES,
  CURATED_BASE_MODEL_PACK_MAP,
  WINDOWS_GPU_SKU_CATALOG,
  buildCustomTwinGpuProfile,
  buildTwinEnvSnapshotManifest,
  evaluatePackGpuFit,
  findTwinGpuProfileById,
  findWindowsGpuSkuById,
  mergeTwinGpuProfiles,
  resolveTwinProfileDetectedGpu,
  type ComfyPromptGraph,
  type ComfySystemStatsPayload,
  type GpuArchitectureFamily,
  type ScratchBlockNode,
  type TwinGpuProfileSpec,
} from '../src/shared/index.js';
import {
  buildPresetWorkspaceAst,
  compileWorkspaceAst,
} from '../src/compiler/index.js';
import {
  createHostRuntime,
  createHostSettingsReader,
  formatShortGpuBadgeLabel,
  parseNvidiaSmiGpuOutput,
  parseWindowsVideoControllerJson,
} from '../src/host/index.js';
import {
  DEFAULT_RX9070XT_ENV_SNAPSHOT,
  Rx9070XtSimulator,
  computeEffectiveStepIntervalMs,
  estimatePromptMemoryFootprint,
} from '../src/simulator/index.js';
import { StudioStore } from '../src/client/store/index.js';
import { EnvironmentSetupDrawer } from '../src/client/drawers/EnvironmentSetupDrawer.js';

const GB = 1024 * 1024 * 1024;

const cleanupTasks: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupTasks.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

function buildKrea2Fp8Prompt(width = 1536, height = 864): ComfyPromptGraph {
  return {
    '1': {
      class_type: 'UNETLoader',
      inputs: { unet_name: 'krea2_turbo_fp8_scaled.safetensors', weight_dtype: 'default' },
    },
    '2': {
      class_type: 'CLIPLoader',
      inputs: { clip_name: 'qwen3vl_4b_fp8_scaled.safetensors', type: 'qwen_image' },
    },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: 'cinema lighting portrait' } },
    '5': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: '' } },
    '6': { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['6', 0],
        seed: 10241024,
        steps: 4,
        cfg: 1.0,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1.0,
      },
    },
    '8': {
      class_type: 'VAEDecodeTiled',
      inputs: { samples: ['7', 0], vae: ['3', 0], tile_size: 512, overlap: 64 },
    },
    '9': { class_type: 'SaveImage', inputs: { images: ['8', 0], filename_prefix: 'T014_KreaFP8' } },
  };
}

function buildSdxlPrompt(options?: {
  readonly withControlNet?: boolean;
  readonly width?: number;
  readonly height?: number;
}): ComfyPromptGraph {
  const graph: Record<string, ComfyPromptGraph[string]> = {
    '1': {
      class_type: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: 'illustrious_xl_v11.safetensors' },
    },
    '2': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'masterpiece, 1girl' } },
    '3': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'lowres' } },
    '4': {
      class_type: 'EmptyLatentImage',
      inputs: { width: options?.width ?? 1024, height: options?.height ?? 1024, batch_size: 1 },
    },
    '5': {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['2', 0],
        negative: ['3', 0],
        latent_image: ['4', 0],
        seed: 20482048,
        steps: 4,
        cfg: 6.5,
        sampler_name: 'euler_ancestral',
        scheduler: 'normal',
        denoise: 1.0,
      },
    },
    '6': {
      class_type: 'VAEDecodeTiled',
      inputs: { samples: ['5', 0], vae: ['1', 2], tile_size: 512, overlap: 64 },
    },
    '7': { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'T014_SDXL' } },
  };
  if (options?.withControlNet) {
    graph['10'] = {
      class_type: 'ControlNetLoader',
      inputs: { control_net_name: 'controlnet-union-sdxl-promax.safetensors' },
    };
  }
  return graph;
}

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    const fn = cleanupTasks.pop();
    if (fn) {
      await Promise.resolve(fn()).catch(() => {});
    }
  }
});

describe('T014: Full-Spectrum Windows GPU Matrix, 24+ SKU Catalog & Physics Memory/Speed Linkage', () => {
  it('provides 10 built-in tiers (preserving 5 legacy IDs), 24+ real Windows GPU SKUs across all 9 arch families, and lossless legacy state hydration', () => {
    expect(BUILTIN_TWIN_GPU_PROFILES.length).toBe(10);
    const builtinIds = BUILTIN_TWIN_GPU_PROFILES.map((p) => p.profileId);
    expect(builtinIds).toEqual([
      'mirror_host_gpu',
      'nvidia_entry_6g_ampere',
      'rtx4060_8g_cuda',
      'rtx5070_8g_blackwell',
      'nvidia_mid_12g_cuda',
      'nvidia_high_16g_cuda',
      'rx9070xt_16g_rocm',
      'flagship_24g_plus',
      'intel_arc_12g_xpu',
      'igpu_ultrabook',
    ]);

    // 24+ real Windows GPU SKUs covering all 9 GpuArchitectureFamily values
    expect(WINDOWS_GPU_SKU_CATALOG.length).toBeGreaterThanOrEqual(24);
    const skuIds = new Set(WINDOWS_GPU_SKU_CATALOG.map((s) => s.skuId));
    expect(skuIds.size).toBe(WINDOWS_GPU_SKU_CATALOG.length);

    const coveredArchs = new Set<GpuArchitectureFamily>(
      WINDOWS_GPU_SKU_CATALOG.map((s) => s.archFamily),
    );
    const expectedAll9: GpuArchitectureFamily[] = [
      'nvidia_blackwell',
      'nvidia_ada',
      'nvidia_ampere',
      'nvidia_turing',
      'amd_rdna4',
      'amd_rdna3',
      'amd_rdna2',
      'intel_arc_xpu',
      'igpu_shared',
    ];
    for (const family of expectedAll9) {
      expect(coveredArchs.has(family), `Missing archFamily ${family} in SKU catalog`).toBe(true);
    }

    // Spot-check key SKUs
    const rtx3060 = findWindowsGpuSkuById('rtx_3060_12g')!;
    expect(rtx3060.archFamily).toBe('nvidia_ampere');
    expect(rtx3060.supportsNativeFp8).toBe(false);
    expect(rtx3060.vramGb).toBe(12);

    const arcB580 = findWindowsGpuSkuById('arc_b580_12g')!;
    expect(arcB580.archFamily).toBe('intel_arc_xpu');
    expect(arcB580.vramGb).toBe(12);

    // Custom profile builder honors archFamily, pagefileGb, hipTileCrashStrict and validates bounds
    const custom7900 = buildCustomTwinGpuProfile({
      labelZh: '自定义 RX 7900 XTX 24G',
      vendor: 'amd',
      archFamily: 'amd_rdna3',
      modelName: 'AMD Radeon RX 7900 XTX',
      vramGb: 24,
      ramGb: 64,
      pagefileGb: 24,
      hipTileCrashStrict: true,
    });
    expect(custom7900.archFamily).toBe('amd_rdna3');
    expect(custom7900.supportsNativeFp8).toBe(false);
    expect(custom7900.pagefileTotalBytes).toBe(24 * GB);
    expect(custom7900.hipTileCrashStrict).toBe(true);
    expect(custom7900.pytorchVersion).toBe('2.12.0+rocm7.14.0');

    expect(() =>
      buildCustomTwinGpuProfile({
        labelZh: 'Invalid Pagefile',
        vendor: 'nvidia',
        modelName: 'RTX 4070',
        vramGb: 12,
        pagefileGb: 1,
      }),
    ).toThrow(/页文件/);

    // Lossless hydration of legacy T012 custom profile lacking T014 fields
    const legacyT012Custom = {
      profileId: 'custom_legacy_3060',
      builtin: false,
      labelZh: 'Legacy RTX 3060 12G',
      badgeZh: '自定义 12G',
      summaryZh: 'legacy record',
      vendor: 'nvidia' as const,
      modelName: 'NVIDIA GeForce RTX 3060 12GB',
      vramTotalBytes: 12 * GB,
      ramTotalBytes: 32 * GB,
      pagefileTotalBytes: 16 * GB,
      isBlackwellSm120: false,
      isRdna3Or4: false,
      pytorchVersion: '2.6.0+cu126',
      recommendedProfile: 'cuda_nvidia' as const,
      hipTileCrashStrict: false,
    } as unknown as TwinGpuProfileSpec;

    const merged = mergeTwinGpuProfiles([legacyT012Custom]);
    const hydrated = merged.find((p) => p.profileId === 'custom_legacy_3060')!;
    expect(hydrated.archFamily).toBe('nvidia_ampere');
    expect(hydrated.supportsNativeFp8).toBe(false);
    expect(hydrated.computeThroughputIndex).toBeGreaterThanOrEqual(0.25);
    expect(hydrated.computeThroughputIndex).toBeLessThanOrEqual(3.2);

    const detectedLegacy = resolveTwinProfileDetectedGpu(hydrated);
    expect(detectedLegacy.archFamily).toBe('nvidia_ampere');
    expect(detectedLegacy.supportsNativeFp8).toBe(false);

    // Windows CIM detector recognizes Intel Arc discrete XPU vs iGPU
    const detectedArc = parseWindowsVideoControllerJson(
      JSON.stringify([{ Name: 'Intel(R) Arc(TM) B580 Graphics', AdapterRAM: 4293918720 }]),
    )!;
    expect(detectedArc.archFamily).toBe('intel_arc_xpu');
    expect(formatShortGpuBadgeLabel(detectedArc)).toContain('XPU');
  });

  it('delivers generation-aware evaluatePackGpuFit recommendations and dynamic TrainerHub risk prechecks per active twin profile', async () => {
    // 1. RTX 3060 12G (Ampere, no native FP8) prefers GGUF Q4 guidance
    const rtx3060Gpu = parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 3060, 12288, 8.6')!;
    expect(rtx3060Gpu.archFamily).toBe('nvidia_ampere');
    expect(rtx3060Gpu.supportsNativeFp8).toBe(false);
    const ggufOn3060 = evaluatePackGpuFit(
      CURATED_BASE_MODEL_PACK_MAP.krea2_turbo_gguf_q4km,
      rtx3060Gpu,
    );
    expect(ggufOn3060.fitBadgeKind).toBe('recommended_best');
    expect(ggufOn3060.fitBadgeZh).toContain('30系无原生 FP8');
    expect(ggufOn3060.fitBadgeZh).toContain('GGUF Q4');

    // 2. 24GB flagship gets zero-swap full-resident badge on Krea 2 FP8 & Qwen FP8
    const flagshipProfile = findTwinGpuProfileById('flagship_24g_plus');
    const flagshipGpu = resolveTwinProfileDetectedGpu(flagshipProfile);
    const kreaOn24g = evaluatePackGpuFit(CURATED_BASE_MODEL_PACK_MAP.krea2_turbo_fp8, flagshipGpu);
    expect(kreaOn24g.fitBadgeKind).toBe('recommended_best');
    expect(kreaOn24g.fitBadgeZh).toContain('24G+ 全驻留零换页满血直出');
    const qwenOn24g = evaluatePackGpuFit(CURATED_BASE_MODEL_PACK_MAP.qwen_image_fp8, flagshipGpu);
    expect(qwenOn24g.fitBadgeKind).toBe('recommended_best');
    expect(qwenOn24g.fitBadgeZh).toContain('24G+ 全驻留零换页满血直出');

    // 3. Tight pagefile (< 12GB) warning on 16GB RX 9070 XT vs ample pagefile (16GB) on RTX 4070 Ti Super
    const rx9070Gpu = resolveTwinProfileDetectedGpu(findTwinGpuProfileById('rx9070xt_16g_rocm'));
    const kreaOnRx9070 = evaluatePackGpuFit(CURATED_BASE_MODEL_PACK_MAP.krea2_turbo_fp8, rx9070Gpu);
    expect(kreaOnRx9070.fitBadgeZh).toContain('页文件 <12G');

    const nv16Gpu = resolveTwinProfileDetectedGpu(findTwinGpuProfileById('nvidia_high_16g_cuda'));
    const kreaOnNv16 = evaluatePackGpuFit(CURATED_BASE_MODEL_PACK_MAP.krea2_turbo_fp8, nv16Gpu);
    expect(kreaOnNv16.fitBadgeZh).not.toContain('页文件 <12G');

    // 4. Dynamic TrainerHub local risk precheck responds live to active twin GPU profile
    const tempDir = await makeTempDir('t014-trainer-');
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: path.join(tempDir, 'shared'),
    });
    const runtime = createHostRuntime(settings, {
      runtimeTempDir: path.join(tempDir, 'rt'),
      diskScanner: async () => [],
      distroScanner: async () => [],
    });
    cleanupTasks.push(() => runtime.dispose());

    await runtime.selectTwinProfile('flagship_24g_plus');
    const flagshipSession = runtime.trainerHub.createOrUpdateSession({
      baseArch: 'krea2',
      triggerWord: 't014_flagship',
      loraRank: 16,
    });
    expect(flagshipSession.ticket.localRiskPrecheck.vramTotalBytes).toBe(24 * GB);
    expect(flagshipSession.ticket.localRiskPrecheck.pagefileTotalBytes).toBe(32 * GB);
    expect(flagshipSession.ticket.localRiskPrecheck.highOomRisk).toBe(false);
    expect(flagshipSession.ticket.localRiskPrecheck.gpuName).toContain('4090');

    // Switch to RX 9070 XT 16G + 8.7G tight pagefile -> immediately turns critical!
    await runtime.selectTwinProfile('rx9070xt_16g_rocm');
    const rx9070View = runtime.trainerHub.getSession(flagshipSession.sessionId)!;
    expect(rx9070View.ticket.localRiskPrecheck.vramTotalBytes).toBe(17_093_969_920);
    expect(rx9070View.ticket.localRiskPrecheck.pagefileTotalBytes).toBe(9_341_553_664);
    expect(rx9070View.ticket.localRiskPrecheck.highOomRisk).toBe(true);
    expect(rx9070View.ticket.localRiskPrecheck.riskLevel).toBe('critical');

    // Switch to custom 8GB GPU + 6GB tight pagefile -> even Illustrious SDXL becomes critical!
    await runtime.saveCustomTwinProfile({
      labelZh: '8G 紧页文件测试卡',
      vendor: 'nvidia',
      archFamily: 'nvidia_ada',
      modelName: 'NVIDIA GeForce RTX 4060 Tight PF',
      vramGb: 8,
      ramGb: 16,
      pagefileGb: 6,
    });
    const tightSdxl = runtime.trainerHub.createOrUpdateSession({
      baseArch: 'illustrious',
      triggerWord: 't014_sdxl_tight',
      loraRank: 16,
    });
    expect(tightSdxl.ticket.localRiskPrecheck.vramTotalBytes).toBe(8 * GB);
    expect(tightSdxl.ticket.localRiskPrecheck.pagefileTotalBytes).toBe(6 * GB);
    expect(tightSdxl.ticket.localRiskPrecheck.highOomRisk).toBe(true);
  });

  it('computes physics-based VRAM/pagefile watermarks, ControlNet/resolution overhead, and throughput-linked pacing without slowing explicit tests', async () => {
    // Pure footprint estimator checks
    const ggufFootprint = estimatePromptMemoryFootprint({
      '1': { class_type: 'UnetLoaderGGUF', inputs: { unet_name: 'krea2_turbo_q4_k_m.gguf' } },
      '2': { class_type: 'EmptyLatentImage', inputs: { width: 1280, height: 720, batch_size: 1 } },
    });
    expect(ggufFootprint.loaderKind).toBe('gguf_q4');
    expect(ggufFootprint.modelBytes).toBe(Math.round(7.2 * GB));

    const nvfp4Footprint = estimatePromptMemoryFootprint({
      '1': {
        class_type: 'UNETLoader',
        inputs: { unet_name: 'krea2_turbo_nvfp4_mixed.safetensors' },
      },
      '2': { class_type: 'EmptyLatentImage', inputs: { width: 1280, height: 720, batch_size: 1 } },
    });
    expect(nvfp4Footprint.loaderKind).toBe('nvfp4');
    expect(nvfp4Footprint.modelBytes).toBe(Math.round(8.4 * GB));

    const fp8LowRes = estimatePromptMemoryFootprint(buildKrea2Fp8Prompt(1280, 720));
    const fp8HighRes = estimatePromptMemoryFootprint(buildKrea2Fp8Prompt(1920, 1080));
    expect(fp8HighRes.activationBytes).toBeGreaterThan(fp8LowRes.activationBytes);

    const sdxlBase = estimatePromptMemoryFootprint(buildSdxlPrompt({ withControlNet: false }));
    const sdxlCn = estimatePromptMemoryFootprint(buildSdxlPrompt({ withControlNet: true }));
    expect(sdxlCn.addonBytes - sdxlBase.addonBytes).toBe(Math.round(2.4 * GB));

    // Pacing helper: explicit stepIntervalMs ALWAYS wins; interactive scales with throughput + 1.8x swap penalty
    expect(
      computeEffectiveStepIntervalMs({
        explicitStepIntervalMs: 4,
        computeThroughputIndex: 0.25,
        swappedToPagefile: true,
      }),
    ).toBe(4);

    const fastNoSwap = computeEffectiveStepIntervalMs({
      explicitStepIntervalMs: null,
      computeThroughputIndex: 2.95,
      swappedToPagefile: false,
    });
    const midNoSwap = computeEffectiveStepIntervalMs({
      explicitStepIntervalMs: null,
      computeThroughputIndex: 1.0,
      swappedToPagefile: false,
    });
    const midSwapped = computeEffectiveStepIntervalMs({
      explicitStepIntervalMs: null,
      computeThroughputIndex: 1.0,
      swappedToPagefile: true,
    });
    expect(fastNoSwap).toBeLessThan(midNoSwap);
    expect(midSwapped).toBeCloseTo(midNoSwap * 1.8, -1);

    // Live simulator physics comparison: 24GB flagship (zero pagefile spill) vs 16GB RX 9070 XT (spills!)
    const flagshipManifest = buildTwinEnvSnapshotManifest({
      profile: findTwinGpuProfileById('flagship_24g_plus'),
      baseSnapshot: DEFAULT_RX9070XT_ENV_SNAPSHOT,
    });
    const sim24g = new Rx9070XtSimulator({ stepIntervalMs: 2, envSnapshot: flagshipManifest });
    const started24g = await sim24g.start();
    cleanupTasks.push(() => sim24g.stop());

    const cold24 = (await (
      await fetch(`${started24g.baseUrl}/system_stats`)
    ).json()) as ComfySystemStatsPayload;
    const prompt24Resp = await fetch(`${started24g.baseUrl}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: buildKrea2Fp8Prompt(1536, 864), client_id: 't014-24g' }),
    });
    const { prompt_id: pid24 } = (await prompt24Resp.json()) as { prompt_id: string };
    await waitForCondition(async () => {
      const h = (await (
        await fetch(`${started24g.baseUrl}/history/${pid24}`)
      ).json()) as Record<string, { status?: { completed?: boolean } }>;
      return h[pid24]?.status?.completed === true;
    });

    const loaded24 = (await (
      await fetch(`${started24g.baseUrl}/system_stats`)
    ).json()) as ComfySystemStatsPayload;
    // 24GB * 0.92 = 22.08GB > ~18GB Krea 2 FP8 => 100% resident, ZERO pagefile drop!
    expect(loaded24.system.pagefile_free).toBe(cold24.system.pagefile_free);
    expect(loaded24.system.ram_free).toBe(cold24.system.ram_free);
    expect(loaded24.devices[0]!.vram_free).toBeLessThan(cold24.devices[0]!.vram_free);
    expect(sim24g.getTelemetrySnapshot().swappedToPagefile).toBe(false);

    await fetch(`${started24g.baseUrl}/free`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
    });
    const purged24 = (await (
      await fetch(`${started24g.baseUrl}/system_stats`)
    ).json()) as ComfySystemStatsPayload;
    expect(purged24.devices[0]!.vram_free).toBe(cold24.devices[0]!.vram_free);

    // 8GB RTX 4060 + SDXL + ControlNet (~9.65GB > 7.36GB) spills to RAM & pagefile!
    const rtx4060Manifest = buildTwinEnvSnapshotManifest({
      profile: findTwinGpuProfileById('rtx4060_8g_cuda'),
      baseSnapshot: DEFAULT_RX9070XT_ENV_SNAPSHOT,
    });
    const sim8g = new Rx9070XtSimulator({ stepIntervalMs: 2, envSnapshot: rtx4060Manifest });
    const started8g = await sim8g.start();
    cleanupTasks.push(() => sim8g.stop());

    const cold8 = (await (
      await fetch(`${started8g.baseUrl}/system_stats`)
    ).json()) as ComfySystemStatsPayload;
    const prompt8Resp = await fetch(`${started8g.baseUrl}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: buildSdxlPrompt({ withControlNet: true }),
        client_id: 't014-8g',
      }),
    });
    const { prompt_id: pid8 } = (await prompt8Resp.json()) as { prompt_id: string };
    await waitForCondition(async () => {
      const h = (await (
        await fetch(`${started8g.baseUrl}/history/${pid8}`)
      ).json()) as Record<string, { status?: { completed?: boolean } }>;
      return h[pid8]?.status?.completed === true;
    });

    const loaded8 = (await (
      await fetch(`${started8g.baseUrl}/system_stats`)
    ).json()) as ComfySystemStatsPayload;
    expect(sim8g.getTelemetrySnapshot().swappedToPagefile).toBe(true);
    expect(loaded8.devices[0]!.vram_free).toBeLessThanOrEqual(Math.round(8 * GB * 0.07));
    expect(loaded8.system.pagefile_free!).toBeLessThan(cold8.system.pagefile_free!);
    expect(loaded8.system.ram_free).toBeLessThan(cold8.system.ram_free);
  });

  it('syncs twin profile selected while backend is cold_stopped onto Job 1 cold-start immediately', async () => {
    const tempDir = await makeTempDir('t014-cold-sync-');
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: path.join(tempDir, 'shared'),
    });
    const runtime = createHostRuntime(settings, {
      runtimeTempDir: path.join(tempDir, 'rt'),
      simulatorFactory: (hooks) =>
        new Rx9070XtSimulator({ stepIntervalMs: 2, onStdoutLine: hooks.onStdoutLine }),
      diskScanner: async () => [],
      distroScanner: async () => [],
    });
    cleanupTasks.push(() => runtime.dispose());

    // Confirm backend is truly cold_stopped before switching profile
    expect(runtime.processManager.state).toBe('cold_stopped');
    expect(runtime.processManager.activeSimulator).toBeNull();

    // Save & activate a custom RTX 5090 32GB + 48GB pagefile profile while STILL cold_stopped
    await runtime.saveCustomTwinProfile({
      labelZh: '冷态切换 RTX 5090 32G',
      vendor: 'nvidia',
      archFamily: 'nvidia_blackwell',
      modelName: 'NVIDIA GeForce RTX 5090 ColdSync',
      vramGb: 32,
      ramGb: 96,
      pagefileGb: 48,
      hipTileCrashStrict: false,
    });
    expect(runtime.processManager.state).toBe('cold_stopped');

    // Trigger Job 1 cold start via ensureReady() -> simulator MUST already reflect RTX 5090 32GB!
    const baseUrl = await runtime.processManager.ensureReady();
    const stats = (await (
      await fetch(`${baseUrl}/system_stats`)
    ).json()) as ComfySystemStatsPayload;
    expect(stats.devices[0]!.name).toBe('NVIDIA GeForce RTX 5090 ColdSync');
    expect(stats.devices[0]!.vram_total).toBe(32 * GB);
    expect(stats.system.pagefile_total).toBe(48 * GB);
    expect(stats.system.pytorch_version).toBe('2.7.0+cu128');

    // Stop back to cold, switch to rx9070xt_16g_rocm while cold, verify Job 1 starts with RX 9070 XT 16G + 8.7G PF!
    await runtime.processManager.stop();
    expect(runtime.processManager.state).toBe('cold_stopped');
    await runtime.selectTwinProfile('rx9070xt_16g_rocm');
    const rocmBaseUrl = await runtime.processManager.ensureReady();
    const rocmStats = (await (
      await fetch(`${rocmBaseUrl}/system_stats`)
    ).json()) as ComfySystemStatsPayload;
    expect(rocmStats.devices[0]!.name).toContain('RX 9070 XT');
    expect(rocmStats.devices[0]!.vram_total).toBe(17_093_969_920);
    expect(rocmStats.system.pagefile_total).toBe(9_341_553_664);
  });

  it('preserves all 3 PROJECT_RULES §2 static compiler redlines and renders T014 EnvironmentSetupDrawer cleanly', () => {
    // Redline 1: VAEDecodeTiled tile_size < 512 blocked
    const r1Ast = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const vaeBlock = Object.values(r1Ast.blocks).find((b) => b.kind === 'vae_unified_codec')!;
    const badTileAst = {
      ...r1Ast,
      blocks: {
        ...r1Ast.blocks,
        [vaeBlock.id]: { ...vaeBlock, params: { ...vaeBlock.params, tileSize: 256, overlap: 48 } },
      },
    };
    const r1Out = compileWorkspaceAst(badTileAst);
    expect(r1Out.ok).toBe(false);
    expect(r1Out.diagnostics.some((d) => d.code === 'E_RX9070_VAE_TILE_UNSAFE')).toBe(true);

    // Redline 2: Second KSampler on balanced tier blocked
    const r2Ast = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const samplerBlock = Object.values(r2Ast.blocks).find((b) => b.kind === 'sampler_single_pass')!;
    const r2Blocks: Record<string, ScratchBlockNode> = {
      ...r2Ast.blocks,
      [samplerBlock.id]: { ...samplerBlock, nextId: 'blk_second_ks' },
      blk_second_ks: {
        id: 'blk_second_ks',
        kind: 'sampler_second_pass_expert',
        category: 'sampler',
        arch: 'krea2',
        params: { steps: 6, cfg: 1.0, denoise: 0.45, samplerName: 'euler', scheduler: 'simple' },
        inputs: {},
        ...(samplerBlock.nextId ? { nextId: samplerBlock.nextId } : {}),
      },
    };
    const r2Out = compileWorkspaceAst({ ...r2Ast, blocks: r2Blocks });
    expect(r2Out.ok).toBe(false);
    expect(
      r2Out.diagnostics.some(
        (d) =>
          d.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER' ||
          d.code === 'W_RX9070_SECOND_KSAMPLER_SLOW',
      ),
    ).toBe(true);

    // Redline 3: Krea 2 cfg > 1 + large inpaint mask blocked
    const r3Ast = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const kreaSampler = Object.values(r3Ast.blocks).find((b) => b.kind === 'sampler_single_pass')!;
    const r3Blocks: Record<string, ScratchBlockNode> = {
      ...r3Ast.blocks,
      [kreaSampler.id]: {
        ...kreaSampler,
        params: { ...kreaSampler.params, cfg: 3.5, allowCfgOverride: true },
        nextId: 'blk_inpaint_big',
      },
      blk_inpaint_big: {
        id: 'blk_inpaint_big',
        kind: 'image_load_inpaint_mask',
        category: 'image_io',
        arch: 'universal',
        params: { imagePath: 'demo.png', maskAreaRatio: 0.55 },
        inputs: {},
        ...(kreaSampler.nextId ? { nextId: kreaSampler.nextId } : {}),
      },
    };
    const r3Out = compileWorkspaceAst({ ...r3Ast, blocks: r3Blocks });
    expect(r3Out.ok).toBe(false);
    expect(r3Out.diagnostics.some((d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK')).toBe(true);

    // SSR render of upgraded EnvironmentSetupDrawer (vendor filters + 10 profiles)
    const store = new StudioStore({ initialWorkspace: r1Ast });
    store.openEnvDrawer({ tab: 'inspect' });
    const html = renderToStaticMarkup(
      React.createElement(EnvironmentSetupDrawer, {
        store,
        snapshot: store.getSnapshot(),
      }),
    );
    expect(html).toContain('data-testid="twin-gpu-vendor-filters"');
    expect(html).toContain('data-twin-profile="flagship_24g_plus"');
    expect(html).toContain('data-twin-profile="intel_arc_12g_xpu"');
    expect(html).toContain('data-twin-profile="nvidia_entry_6g_ampere"');
    expect(html).toContain('data-twin-profile="rx9070xt_16g_rocm"');
    expect(html).toContain('自动同步本机真实显卡型号与显存规格');
  });

  it('surfaces real hostPhysicalGpu on mirror_host_gpu card even while previewing another twin profile', async () => {
    const tempDir = await makeTempDir('t014-mirror-card-');
    const settings = createHostSettingsReader({
      simulatorMode: 'rx9070xt_twin',
      comfySharedDir: path.join(tempDir, 'shared'),
    });
    const fakeHost5070 = parseNvidiaSmiGpuOutput(
      'NVIDIA GeForce RTX 5070 Laptop GPU, 8192, 12.0',
    )!;
    const runtime = createHostRuntime(settings, {
      runtimeTempDir: path.join(tempDir, 'rt'),
      gpuDetector: async () => fakeHost5070,
      diskScanner: async () => [],
      distroScanner: async () => [],
    });
    cleanupTasks.push(() => runtime.dispose());

    const switchedReport = await runtime.selectTwinProfile('flagship_24g_plus');
    expect(switchedReport.detectedGpu.modelName).toContain('RTX 4090');
    expect(switchedReport.hostPhysicalGpu?.modelName).toBe('NVIDIA GeForce RTX 5070 Laptop GPU');
    expect(switchedReport.hostPhysicalGpu?.archFamily).toBe('nvidia_blackwell');

    const store = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      transport: {
        inspectEnvironment: async () => ({
          ok: true,
          report: switchedReport,
          discoveredDistros: [],
          curatedPacks: [],
        }),
      },
    });
    await store.openEnvDrawer({ tab: 'inspect' });
    const html = renderToStaticMarkup(
      React.createElement(EnvironmentSetupDrawer, {
        store,
        snapshot: store.getSnapshot(),
      }),
    );
    expect(html).toContain('本机 · RTX 5070 Laptop GPU');
    expect(html).toContain('Blackwell · NVFP4');
  });
});
