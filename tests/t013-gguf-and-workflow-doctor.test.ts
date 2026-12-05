import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '../src/dsh-ambient.js';
import {
  COMFY_TOOLVIEW_KEYS,
  ComfyScratchWorkbench,
  StudioStore,
  WorkflowDoctorDrawer,
  autoFixGuardrailDiagnostics,
  formatFriendlyModelLabel,
  updateBlockParam,
} from '../src/client/index.js';
import {
  compileWorkspaceAst,
  extractComfyMetadataFromPng,
  inspectAndSanitizeWildWorkflow,
  validateComfyPromptGuardrails,
} from '../src/compiler/index.js';
import {
  BootstrapProvisioner,
  ComfyClient,
  GgufSecurityError,
  apply as applyHostPlugin,
  assertSafeGgufFilename,
  inspectGgufHeaderBuffer,
  parseNvidiaSmiGpuOutput,
  scanSharedModelsDir,
  verifyGgufFile,
  verifyPromptGgufAssetsOnDisk,
} from '../src/host/index.js';
import {
  CURATED_BASE_MODEL_PACK_MAP,
  buildPresetWorkspaceAst,
  evaluatePackGpuFit,
} from '../src/shared/index.js';
import {
  BootstrapSimulator,
  DEFAULT_RX9070XT_ENV_SNAPSHOT,
  Rx9070XtSimulator,
  createValidGgufBuffer,
  createValidSafetensorsBuffer,
  encodeDeterministicPng,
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

describe('T013: GGUF Binary Magic Security, Low-VRAM Quantized Loading & Wild .png/.json Workflow Doctor', () => {
  it('validates GGUF v2/v3 binary headers & tensor bounds and rejects disguised ZIP/Pickle/HTML/PE/truncated payloads', async () => {
    const v3Buf = createValidGgufBuffer({
      version: 3,
      architecture: 'flux',
      modelName: 'krea2-turbo-q4_k_m',
      fileTypeCode: 15,
    });
    const parsedV3 = inspectGgufHeaderBuffer(v3Buf, v3Buf.length, 'krea2_turbo_q4_k_m.gguf');
    expect(parsedV3.version).toBe(3);
    expect(parsedV3.architecture).toBe('flux');
    expect(parsedV3.modelName).toBe('krea2-turbo-q4_k_m');
    expect(parsedV3.quantizationLabel).toBe('Q4_K_M');
    expect(parsedV3.tensorCount).toBe(1);
    expect(parsedV3.dataSectionOffset % 32).toBe(0);

    const v2Buf = createValidGgufBuffer({ version: 2, fileTypeCode: 7 });
    expect(inspectGgufHeaderBuffer(v2Buf).quantizationLabel).toBe('Q8_0');

    // Disguised PyTorch ZIP (.pt/.ckpt)
    expect(() =>
      inspectGgufHeaderBuffer(Buffer.from('PK\x03\x04fake_pytorch_archive_padding_bytes_12345678')),
    ).toThrowError(GgufSecurityError);
    try {
      inspectGgufHeaderBuffer(Buffer.from('PK\x03\x04fake_pytorch_archive_padding_bytes_12345678'));
    } catch (err) {
      expect((err as GgufSecurityError).code).toBe('E_GGUF_DISGUISED_FORMAT');
    }

    // Disguised Python Pickle protocol 4
    const pickleFake = Buffer.alloc(40, 0x41);
    pickleFake[0] = 0x80;
    pickleFake[1] = 0x04;
    expect(() => inspectGgufHeaderBuffer(pickleFake)).toThrow(/Pickle/);

    // Disguised HTML login/404 page
    expect(() =>
      inspectGgufHeaderBuffer(Buffer.from('<!DOCTYPE html><html><body>401 Unauthorized</body></html>')),
    ).toThrow(/HTML/);

    // Wrong 4-byte magic ('GGML' legacy unversioned format)
    const ggmlLegacy = Buffer.from(v3Buf);
    ggmlLegacy.write('GGML', 0, 4, 'ascii');
    expect(() => inspectGgufHeaderBuffer(ggmlLegacy)).toThrow(/0x47474D4C/);

    // Unsupported GGUF version (v1 and v99)
    const badVer = Buffer.from(v3Buf);
    badVer.writeUInt32LE(1, 4);
    expect(() => inspectGgufHeaderBuffer(badVer)).toThrow(/v1/);

    // Truncated tensor payload (header intact, tensor data sliced short)
    const truncated = v3Buf.subarray(0, parsedV3.dataSectionOffset + 64);
    expect(() => inspectGgufHeaderBuffer(truncated, truncated.length)).toThrow(/越界|截断/);

    // Filename & traversal guard
    expect(assertSafeGgufFilename('krea2_turbo_q4_k_m.gguf')).toBe('krea2_turbo_q4_k_m.gguf');
    expect(() => assertSafeGgufFilename('../evil.gguf')).toThrowError(GgufSecurityError);
    expect(() => assertSafeGgufFilename('unsafe.ckpt')).toThrowError(GgufSecurityError);

    // Disk-level verifyGgufFile
    const tempDir = await makeTempDir('t013-gguf-disk-');
    const validFile = path.join(tempDir, 'krea2_turbo_q4_k_m.gguf');
    await writeFile(validFile, v3Buf);
    const diskMeta = await verifyGgufFile(validFile);
    expect(diskMeta.quantizationLabel).toBe('Q4_K_M');
  });

  it('compiles UnetLoaderGGUF/CLIPLoaderGGUF, enforces comfyui_gguf guardrail + autoFix, scans only valid GGUF in unet/clip, and runs E2E on Rx9070XtSimulator', async () => {
    let ws = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      tier: 'balanced_864p',
    });
    ws = updateBlockParam(ws, 'model_1', 'unetName', 'krea2_turbo_q4_k_m.gguf');
    ws = updateBlockParam(ws, 'model_1', 'clipName', 'qwen3vl_4b_q4_k_m.gguf');

    expect(formatFriendlyModelLabel('krea2_turbo_q4_k_m.gguf')).toBe('Krea 2 Turbo (GGUF Q4)');

    // 1. Blocked when comfyui_gguf is known uninstalled -> autoFix reverts cleanly to .safetensors
    const blockedNoNode = compileWorkspaceAst(ws, { installedCustomNodeIds: [] });
    expect(blockedNoNode.ok).toBe(false);
    expect(
      blockedNoNode.diagnostics.some(
        (d) => d.code === 'E_SLOT_TYPE_MISMATCH' && d.messageZh.includes('ComfyUI-GGUF'),
      ),
    ).toBe(true);

    const fixedWs = autoFixGuardrailDiagnostics(ws, blockedNoNode.diagnostics);
    expect(fixedWs.blocks.model_1!.params.unetName).toBe('krea2_turbo_fp8_scaled.safetensors');
    expect(compileWorkspaceAst(fixedWs, { installedCustomNodeIds: [] }).ok).toBe(true);

    // 2. Compiles to UnetLoaderGGUF + CLIPLoaderGGUF when comfyui_gguf is enabled
    const compiledGguf = compileWorkspaceAst(ws, {
      installedCustomNodeIds: ['comfyui_gguf'],
    });
    expect(compiledGguf.ok).toBe(true);
    const nodes = Object.values(compiledGguf.comfyPrompt!);
    const unetGguf = nodes.find((n) => n.class_type === 'UnetLoaderGGUF');
    const clipGguf = nodes.find((n) => n.class_type === 'CLIPLoaderGGUF');
    expect(unetGguf?.inputs.unet_name).toBe('krea2_turbo_q4_k_m.gguf');
    expect(unetGguf?.inputs.weight_dtype).toBeUndefined();
    expect(clipGguf?.inputs.clip_name).toBe('qwen3vl_4b_q4_k_m.gguf');

    // Post-check still enforces Redline 3 (Krea 2 CFG=1.0 lock) on UnetLoaderGGUF graphs!
    const tamperedCfgGraph = structuredClone(compiledGguf.comfyPrompt!);
    for (const n of Object.values(tamperedCfgGraph)) {
      if (n.class_type === 'KSampler') n.inputs.cfg = 4.0;
    }
    const postCfgDiags = validateComfyPromptGuardrails(tamperedCfgGraph);
    expect(postCfgDiags.some((d) => d.code === 'E_KREA2_CFG_LOCKED')).toBe(true);

    // 3. Shared directory scanner discovers valid .gguf in unet/clip, skips disguised PK .gguf, and ignores .gguf in loras/checkpoints
    const sharedDir = await makeTempDir('t013-shared-scan-');
    await mkdir(path.join(sharedDir, 'models', 'unet'), { recursive: true });
    await mkdir(path.join(sharedDir, 'models', 'clip'), { recursive: true });
    await mkdir(path.join(sharedDir, 'models', 'loras'), { recursive: true });
    await mkdir(path.join(sharedDir, 'models', 'checkpoints'), { recursive: true });

    await writeFile(
      path.join(sharedDir, 'models', 'unet', 'krea2_turbo_q4_k_m.gguf'),
      createValidGgufBuffer(),
    );
    await writeFile(
      path.join(sharedDir, 'models', 'unet', 'disguised_zip.gguf'),
      Buffer.from('PK\x03\x04not_a_real_gguf_file_12345678'),
    );
    await writeFile(
      path.join(sharedDir, 'models', 'loras', 'forbidden_lora.gguf'),
      createValidGgufBuffer(),
    );
    await writeFile(
      path.join(sharedDir, 'models', 'checkpoints', 'Illustrious-XL-v2.0.safetensors'),
      createValidSafetensorsBuffer({ tensorByteLength: 64 }).buffer,
    );

    const scanned = await scanSharedModelsDir(sharedDir);
    expect(scanned.unetModels).toEqual(['krea2_turbo_q4_k_m.gguf']);
    expect(scanned.loras).toEqual([]);
    expect(scanned.checkpoints).toEqual(['Illustrious-XL-v2.0.safetensors']);

    // Pre-submit disk verifier passes valid .gguf and rejects disguised .gguf
    await expect(
      verifyPromptGgufAssetsOnDisk(
        { '1': { class_type: 'UnetLoaderGGUF', inputs: { unet_name: 'krea2_turbo_q4_k_m.gguf' } } },
        sharedDir,
      ),
    ).resolves.toBeUndefined();
    await expect(
      verifyPromptGgufAssetsOnDisk(
        { '1': { class_type: 'UnetLoaderGGUF', inputs: { unet_name: 'disguised_zip.gguf' } } },
        sharedDir,
      ),
    ).rejects.toThrow(/PK/);

    // 4. GPU fit badge recommends GGUF Q4 pack for 8GB non-Blackwell GPUs (e.g. RTX 4060 8G)
    const rtx4060 = parseNvidiaSmiGpuOutput('NVIDIA GeForce RTX 4060 Laptop GPU, 8188, 8.9')!;
    const ggufPackFit = evaluatePackGpuFit(
      CURATED_BASE_MODEL_PACK_MAP.krea2_turbo_gguf_q4km,
      rtx4060,
    );
    expect(ggufPackFit.fitBadgeKind).toBe('recommended_best');

    // 5. BootstrapProvisioner downloads & verifies .gguf pack (and blocks corrupt header)
    const bootSim = new BootstrapSimulator({ stepDelayMs: 5 });
    await bootSim.start();
    cleanupCallbacks.push(() => bootSim.stop());

    const bootRoot = await makeTempDir('t013-boot-gguf-');
    const provisioner = new BootstrapProvisioner({
      simulator: bootSim,
      getProxyUrl: () => '',
      getInstalledModelFiles: async () => ({
        checkpoints: [],
        unetModels: [],
        clipModels: ['qwen3vl_4b_fp8_scaled.safetensors'],
        vaeModels: ['qwen_image_vae.safetensors'],
        upscaleModels: [],
      }),
      detectGpu: async () => rtx4060,
      getDefaultTargetRoot: async () => bootRoot,
      getCurrentActiveAssetRoot: () => bootRoot,
      onActivateProvisionedEnv: async () => {},
      statfsImpl: async () => ({
        bavail: Math.floor((80 * 1024 * 1024 * 1024) / 4096),
        blocks: Math.floor((200 * 1024 * 1024 * 1024) / 4096),
        bsize: 4096,
      }),
    });

    const plan = await provisioner.preparePlan({
      mode: 'models_only',
      targetRootDir: bootRoot,
      selectedPacks: ['krea2_turbo_gguf_q4km'],
      origin: 'ui',
    });
    await provisioner.startApprovedBootstrap({
      planId: plan.jobId,
      confirmationToken: plan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const completedBoot = await provisioner.waitForIdle();
    expect(completedBoot?.status).toBe('completed');
    const downloadedGgufMeta = await verifyGgufFile(
      path.join(bootRoot, 'models', 'unet', 'krea2_turbo_q4_k_m.gguf'),
    );
    expect(downloadedGgufMeta.version).toBe(3);

    // Corrupt disguised PK ZIP served for .gguf MUST fail verification & delete .resume!
    bootSim.setFaults({ injectCorruptModelHeader: true });
    const badBootRoot = await makeTempDir('t013-boot-bad-gguf-');
    const badPlan = await provisioner.preparePlan({
      mode: 'models_only',
      targetRootDir: badBootRoot,
      selectedPacks: ['krea2_turbo_gguf_q4km'],
      origin: 'ui',
    });
    await provisioner.startApprovedBootstrap({
      planId: badPlan.jobId,
      confirmationToken: badPlan.ticket!.confirmationToken!,
      userConfirmed: true,
    });
    const failedBoot = await provisioner.waitForIdle();
    expect(failedBoot?.status).toBe('failed');
    expect(failedBoot?.errorZh).toMatch(/PK|魔数/);

    // 6. Execute UnetLoaderGGUF prompt on Rx9070XtSimulator and extract embedded tEXt.prompt from generated PNG!
    const sim = new Rx9070XtSimulator({
      stepIntervalMs: 2,
      envSnapshot: {
        ...DEFAULT_RX9070XT_ENV_SNAPSHOT,
        customNodes: ['comfyui_gguf'],
      },
    });
    await sim.start();
    cleanupCallbacks.push(() => sim.stop());

    const client = new ComfyClient({ getBaseUrl: () => sim.baseUrl });
    const cat = await client.discoverModels(sharedDir, { queryObjectInfo: true });
    expect(cat.unetModels).toContain('krea2_turbo_q4_k_m.gguf');

    const submitted = await client.submitPrompt({
      prompt: compiledGguf.comfyPrompt!,
      clientId: 't013-sim-client',
    });
    let completedImg: string | null = null;
    for (let i = 0; i < 80; i += 1) {
      const hist = await client.getHistory(submitted.promptId);
      const outImgs = Object.values(hist?.outputs ?? {}).flatMap((o) => o.images ?? []);
      if (outImgs[0]?.filename) {
        completedImg = outImgs[0].filename;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(completedImg).toBeTruthy();
    const outPng = await client.fetchOutputImage({
      filename: completedImg!,
      subfolder: '',
      type: 'output',
    });
    const extractedFromSimPng = extractComfyMetadataFromPng(outPng.bytes);
    expect(extractedFromSimPng.promptRaw).toContain('UnetLoaderGGUF');
  });

  it('inspects & auto-sanitizes wild API JSON, UI LiteGraph JSON, and tEXt/zTXt/iTXt PNG workflows', () => {
    const inflateZlibBytes = (comp: Uint8Array, maxBytes: number): Uint8Array =>
      inflateSync(Buffer.from(comp), { maxOutputLength: maxBytes });

    // 1. Wild 4090 API JSON triggering all 3 crash redlines + .ckpt LoRA + unknown custom node
    const wildApiGraph = {
      '1': {
        class_type: 'UNETLoader',
        inputs: { unet_name: 'krea2_turbo_fp8_scaled.safetensors', weight_dtype: 'fp8_e4m3fn' },
      },
      '2': {
        class_type: 'CLIPLoader',
        inputs: { clip_name: 'qwen3vl_4b_fp8_scaled.safetensors', type: 'qwen_image' },
      },
      '3': {
        class_type: 'VAELoader',
        inputs: { vae_name: 'qwen_image_vae.safetensors' },
      },
      '4': {
        class_type: 'LoraLoader',
        inputs: {
          model: ['1', 0],
          clip: ['2', 0],
          lora_name: 'malicious_pickle_style.ckpt',
          strength_model: 0.9,
          strength_clip: 0.9,
        },
      },
      '5': {
        class_type: 'LoraLoader',
        inputs: {
          model: ['4', 0],
          clip: ['4', 1],
          lora_name: 'krea2/cinema_kodak_500t.safetensors',
          strength_model: 0.65,
          strength_clip: 0.65,
        },
      },
      '6': {
        class_type: 'CLIPTextEncode',
        inputs: { text: 'Golden hour cyberpunk tram in Chongqing fog, 35mm film', clip: ['5', 1] },
      },
      '7': {
        class_type: 'CLIPTextEncode',
        inputs: { text: 'blurry, lowres', clip: ['5', 1] },
      },
      '8': {
        class_type: 'EmptyLatentImage',
        inputs: { width: 1536, height: 864, batch_size: 1 },
      },
      '9': {
        class_type: 'KSampler',
        inputs: {
          seed: 777888999,
          steps: 14,
          cfg: 4.2,
          sampler_name: 'euler',
          scheduler: 'simple',
          denoise: 1.0,
          model: ['5', 0],
          positive: ['6', 0],
          negative: ['7', 0],
          latent_image: ['8', 0],
        },
      },
      '10': {
        class_type: 'LatentUpscaleBy',
        inputs: { samples: ['9', 0], upscale_method: 'nearest-exact', scale_by: 1.5 },
      },
      '11': {
        class_type: 'KSampler',
        inputs: {
          seed: 777889000,
          steps: 12,
          cfg: 4.2,
          sampler_name: 'euler',
          scheduler: 'simple',
          denoise: 0.5,
          model: ['5', 0],
          positive: ['6', 0],
          negative: ['7', 0],
          latent_image: ['10', 0],
        },
      },
      '12': {
        class_type: 'VAEDecode',
        inputs: { samples: ['11', 0], vae: ['3', 0] },
      },
      '13': {
        class_type: 'WildThirdPartyMagicSharpenNode',
        inputs: { image: ['12', 0] },
      },
      '14': {
        class_type: 'SaveImage',
        inputs: { images: ['13', 0], filename_prefix: 'WildOut' },
      },
    };

    const apiReport = inspectAndSanitizeWildWorkflow({
      kind: 'json_object',
      data: wildApiGraph,
      filename: 'wild_4090_krea2.json',
    });
    expect(apiReport.sourceFormat).toBe('api_json');
    expect(apiReport.safeWithoutChanges).toBe(false);
    expect(apiReport.redlineInterceptCount).toBe(3);
    expect(apiReport.securityInterceptCount).toBe(1);
    expect(apiReport.extracted.strippedUnsafeWeights).toEqual(['malicious_pickle_style.ckpt']);
    expect(apiReport.extracted.keptSafeLoras).toHaveLength(1);
    expect(apiReport.extracted.keptSafeLoras[0]?.loraName).toBe('krea2/cinema_kodak_500t.safetensors');
    expect(apiReport.extracted.sanitizedCfg).toBe(1.0);
    expect(apiReport.extracted.unsupportedCustomNodesSkipped).toContain(
      'WildThirdPartyMagicSharpenNode',
    );
    expect(apiReport.compileVerifiedOk).toBe(true);

    const recompiled = compileWorkspaceAst(apiReport.sanitizedWorkspace);
    expect(recompiled.ok).toBe(true);
    const sanitizedNodes = Object.values(recompiled.comfyPrompt!);
    expect(sanitizedNodes.filter((n) => n.class_type === 'KSampler')).toHaveLength(1);
    expect(sanitizedNodes.filter((n) => n.class_type === 'VAEDecode')).toHaveLength(0);
    expect(sanitizedNodes.find((n) => n.class_type === 'VAEDecodeTiled')?.inputs.tile_size).toBe(512);
    expect(sanitizedNodes.some((n) => n.class_type === 'ImageScaleBy')).toBe(true);

    // 2. ComfyUI UI LiteGraph JSON ({ nodes, links } with 7-widget KSampler + bypassed node + 256/48 VAE tile)
    const uiLiteGraph = {
      version: 0.4,
      nodes: [
        {
          id: 1,
          type: 'CheckpointLoaderSimple',
          mode: 0,
          widgets_values: ['legacy_anime_unsafe.ckpt'],
          outputs: [{ name: 'MODEL' }, { name: 'CLIP' }, { name: 'VAE' }],
        },
        {
          id: 2,
          type: 'CLIPTextEncode',
          mode: 0,
          inputs: [{ name: 'clip', link: 1 }],
          widgets_values: ['masterpiece, best quality, 1girl, starry sky, cel shading'],
        },
        {
          id: 3,
          type: 'CLIPTextEncode',
          mode: 0,
          inputs: [{ name: 'clip', link: 2 }],
          widgets_values: ['worst quality, bad hands'],
        },
        {
          id: 4,
          type: 'EmptyLatentImage',
          mode: 0,
          widgets_values: [1280, 720, 1],
        },
        {
          id: 5,
          type: 'KSampler',
          mode: 0,
          inputs: [
            { name: 'model', link: 3 },
            { name: 'positive', link: 4 },
            { name: 'negative', link: 5 },
            { name: 'latent_image', link: 6 },
          ],
          widgets_values: [123456789, 'randomize', 26, 5.5, 'euler_ancestral', 'karras', 1.0],
        },
        {
          id: 6,
          type: 'VAEDecodeTiled',
          mode: 0,
          inputs: [
            { name: 'samples', link: 7 },
            { name: 'vae', link: 8 },
          ],
          widgets_values: [256, 48],
        },
        {
          id: 99,
          type: 'KSampler',
          mode: 2, // Muted in UI -> MUST be ignored!
          widgets_values: [999, 'fixed', 20, 7, 'euler', 'normal', 0.5],
        },
      ],
      links: [
        [1, 1, 1, 2, 0, 'CLIP'],
        [2, 1, 1, 3, 0, 'CLIP'],
        [3, 1, 0, 5, 0, 'MODEL'],
        [4, 2, 0, 5, 1, 'CONDITIONING'],
        [5, 3, 0, 5, 2, 'CONDITIONING'],
        [6, 4, 0, 5, 3, 'LATENT'],
        [7, 5, 0, 6, 0, 'LATENT'],
        [8, 1, 2, 6, 1, 'VAE'],
      ],
    };

    const uiReport = inspectAndSanitizeWildWorkflow({
      kind: 'json_object',
      data: uiLiteGraph,
      filename: 'civitai_ui_workflow.json',
    });
    expect(uiReport.sourceFormat).toBe('ui_litegraph_json');
    expect(uiReport.extracted.inferredArch).toBe('illustrious');
    expect(uiReport.extracted.mappedTier).toBe('safe_720p');
    expect(uiReport.extracted.steps).toBe(26);
    expect(uiReport.extracted.sanitizedCfg).toBe(5.5);
    expect(uiReport.extracted.positivePrompt).toContain('starry sky');
    expect(uiReport.redlineInterceptCount).toBe(1); // 256/48 VAE tile fixed -> muted node #99 ignored!
    expect(uiReport.securityInterceptCount).toBe(1); // .ckpt replaced!
    expect(uiReport.compileVerifiedOk).toBe(true);

    // 3. Embedded PNG metadata across zTXt and compressed iTXt chunks
    const ztxtPng = encodeDeterministicPng({
      width: 32,
      height: 32,
      step: 4,
      totalSteps: 4,
      seed: 42,
      arch: 'krea2',
      ztxtChunks: {
        prompt: JSON.stringify(wildApiGraph),
      },
    });
    const ztxtReport = inspectAndSanitizeWildWorkflow(
      { kind: 'bytes', bytes: ztxtPng, filename: 'discord_saved.png' },
      { inflateZlibBytes },
    );
    expect(ztxtReport.sourceFormat).toBe('png_embedded');
    expect(ztxtReport.pngChunkSource).toBe('prompt_only');
    expect(ztxtReport.redlineInterceptCount).toBe(3);

    const itxtPng = encodeDeterministicPng({
      width: 32,
      height: 32,
      step: 4,
      totalSteps: 4,
      seed: 42,
      arch: 'illustrious',
      itxtChunks: {
        workflow: { text: JSON.stringify(uiLiteGraph), compressed: true },
      },
    });
    const itxtReport = inspectAndSanitizeWildWorkflow(
      { kind: 'bytes', bytes: itxtPng, filename: 'intl_utf8.png' },
      { inflateZlibBytes },
    );
    expect(itxtReport.sourceFormat).toBe('png_embedded');
    expect(itxtReport.pngChunkSource).toBe('workflow_only');
    expect(itxtReport.compileVerifiedOk).toBe(true);

    // JPEG magic -> clear stripped-metadata error
    expect(() =>
      extractComfyMetadataFromPng(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(32).fill(0)])),
    ).toThrow(/JPEG/);
  });

  it('serves Host workflow inspect & GGUF verify endpoints, executes comfy_workflow_import with path containment, supports StudioStore Undo, and SSR renders zero emojis', async () => {
    const tempDir = await makeTempDir('t013-host-api-');
    const sharedDir = path.join(tempDir, 'shared');
    await mkdir(path.join(sharedDir, 'models', 'unet'), { recursive: true });
    await mkdir(path.join(sharedDir, 'input'), { recursive: true });

    await writeFile(
      path.join(sharedDir, 'models', 'unet', 'krea2_turbo_q4_k_m.gguf'),
      createValidGgufBuffer(),
    );
    await writeFile(
      path.join(sharedDir, 'models', 'unet', 'evil_zip.gguf'),
      Buffer.from('PK\x03\x04disguised_archive_bytes_padding_123456'),
    );

    const outsideSecretPath = path.join(tempDir, 'outside_secret.json');
    await writeFile(outsideSecretPath, '{"secret": true}');

    let registeredHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null =
      null;
    const toolsByName = new Map<string, ToolDefinition>();

    const fakeConfig = {
      simulatorMode: 'rx9070xt_twin' as const,
      comfySharedDir: sharedDir,
    };
    const fakeCtx = {
      config: fakeConfig,
      webServer: {
        register(spec: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }) {
          registeredHandler = spec.handler;
          return () => {
            registeredHandler = null;
          };
        },
      },
      connection: {
        requestRejection: () => undefined,
      },
      tools: {
        register(def: ToolDefinition) {
          toolsByName.set(def.name, def);
          return () => {
            toolsByName.delete(def.name);
          };
        },
      },
      on: () => () => {},
      effect(fn: () => void | (() => void)) {
        const dispose = fn();
        if (dispose) cleanupCallbacks.push(dispose);
        return () => dispose?.();
      },
      get: () => undefined,
    } as unknown as Context;

    applyHostPlugin(fakeCtx, fakeConfig as never);
    expect(toolsByName.has('comfy_workflow_import')).toBe(true);
    expect(COMFY_TOOLVIEW_KEYS).toContain('comfy_workflow_import');

    const srv: Server = createServer((req, res) => {
      void registeredHandler!(req, res);
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    cleanupCallbacks.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}/comfy-scratch`;

    // 1. POST /api/models/verify-gguf -> 200 for real GGUF, 422 for disguised PK ZIP, 403 for path traversal
    const okGgufResp = await fetch(`${base}/api/models/verify-gguf`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ filename: 'krea2_turbo_q4_k_m.gguf' }),
    });
    expect(okGgufResp.status).toBe(200);
    const okGgufJson = (await okGgufResp.json()) as {
      ok: boolean;
      metadata: { quantizationLabel: string };
    };
    expect(okGgufJson.ok).toBe(true);
    expect(okGgufJson.metadata.quantizationLabel).toBe('Q4_K_M');

    const badGgufResp = await fetch(`${base}/api/models/verify-gguf`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ filename: 'evil_zip.gguf' }),
    });
    expect(badGgufResp.status).toBe(422);

    const traversalGgufResp = await fetch(`${base}/api/models/verify-gguf`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ filename: '../evil.gguf' }),
    });
    expect(traversalGgufResp.status).toBe(403);

    // 2. POST /api/workflow/inspect with PNG containing zTXt workflow
    const sampleGraph = {
      '1': {
        class_type: 'CheckpointLoaderSimple',
        inputs: { ckpt_name: 'Illustrious-XL-v2.0.safetensors' },
      },
      '2': { class_type: 'CLIPTextEncode', inputs: { text: '1girl, autumn maple', clip: ['1', 1] } },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: 'lowres', clip: ['1', 1] } },
      '4': { class_type: 'EmptyLatentImage', inputs: { width: 1344, height: 768, batch_size: 1 } },
      '5': {
        class_type: 'KSampler',
        inputs: {
          seed: 1024,
          steps: 24,
          cfg: 5.5,
          sampler_name: 'euler_ancestral',
          scheduler: 'karras',
          denoise: 1,
          model: ['1', 0],
          positive: ['2', 0],
          negative: ['3', 0],
          latent_image: ['4', 0],
        },
      },
      '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
      '7': { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'Test' } },
    };
    const embeddedPng = encodeDeterministicPng({
      width: 24,
      height: 24,
      step: 4,
      totalSteps: 4,
      seed: 1024,
      arch: 'illustrious',
      ztxtChunks: { prompt: JSON.stringify(sampleGraph) },
    });
    const pngPathInShared = path.join(sharedDir, 'input', 'wild_card.png');
    await writeFile(pngPathInShared, embeddedPng);

    const inspectResp = await fetch(`${base}/api/workflow/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({
        filename: 'wild_card.png',
        dataBase64: embeddedPng.toString('base64'),
      }),
    });
    expect(inspectResp.status).toBe(200);
    const inspectBody = (await inspectResp.json()) as {
      ok: boolean;
      report: { redlineInterceptCount: number; compileVerifiedOk: boolean };
    };
    expect(inspectBody.ok).toBe(true);
    expect(inspectBody.report.redlineInterceptCount).toBe(1);
    expect(inspectBody.report.compileVerifiedOk).toBe(true);

    // 3. Agent tool `comfy_workflow_import`: blocks outside-shared traversal & applies sanitized workspace with gateMode='review_first'
    const wfTool = toolsByName.get('comfy_workflow_import')!;
    const blockedOutside = (await wfTool.execute(
      { action: 'inspect', filePath: outsideSecretPath },
      { signal: new AbortController().signal },
    )) as { ok: boolean };
    expect(blockedOutside.ok).toBe(false);

    const appliedViaTool = (await wfTool.execute(
      { action: 'apply_sanitized', filePath: 'wild_card.png' },
      { signal: new AbortController().signal },
    )) as {
      ok: boolean;
      appliedToCanvas: boolean;
      report: { sanitizedWorkspace: { gateMode: string } };
    };
    expect(appliedViaTool.ok).toBe(true);
    expect(appliedViaTool.appliedToCanvas).toBe(true);
    expect(appliedViaTool.report.sanitizedWorkspace.gateMode).toBe('review_first');

    // 4. StudioStore workflow inspection + apply + 1-step Undo + clean SSR render
    const store = new StudioStore({ transport: {} });
    cleanupCallbacks.push(() => store.dispose());
    const originalTitle = store.getSnapshot().workspace.title;

    await store.inspectWildWorkflowInput({
      filename: 'wild_card.json',
      jsonText: JSON.stringify(sampleGraph),
    });
    expect(store.getSnapshot().workflowDoctor.open).toBe(true);
    expect(store.getSnapshot().workflowDoctor.report?.compileVerifiedOk).toBe(true);

    const drawerHtml = renderToStaticMarkup(
      React.createElement(WorkflowDoctorDrawer, {
        store,
        snapshot: store.getSnapshot(),
      }),
    );
    expect(drawerHtml).toContain('工作流体检与安全导入');
    expect(drawerHtml).toContain('红线 1 拦截');
    expect(/[\u{1F300}-\u{1FAFF}]/u.test(drawerHtml)).toBe(false);

    expect(store.applyInspectedWorkflowToCanvas()).toBe(true);
    expect(store.getSnapshot().workflowDoctor.open).toBe(false);
    expect(store.getSnapshot().workspace.title).toContain('wild card');
    expect(store.getSnapshot().workspace.gateMode).toBe('review_first');

    expect(store.undo()).toBe(true);
    expect(store.getSnapshot().workspace.title).toBe(originalTitle);

    const wbHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'right-dock', store }),
    );
    expect(wbHtml).toContain('导入工作流');
  });
});
