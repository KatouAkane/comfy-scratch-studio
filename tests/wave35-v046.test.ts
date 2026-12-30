import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { compileWorkspaceAst } from '../src/compiler/compile.js';
import { exportCsrecipeJson, importCsrecipeJson } from '../src/compiler/csrecipe-codec.js';
import { validateComfyPromptGuardrails } from '../src/compiler/guardrails.js';
import { isQuickStylePresetId } from '../src/compiler/presets.js';
import { inspectAndSanitizeWildWorkflow } from '../src/compiler/workflow-inspector.js';
import { COLAB_DUAL_MOUNT_HINTS, exportCloudComfyBundle } from '../src/host/cloud-bundles.js';
import { exportBundle } from '../src/host/colab-bundle-exporter.js';
import { PresetLibrary } from '../src/host/preset-library.js';
import { Rx9070XtSimulator } from '../src/simulator/rx9070xt-simulator.js';
import {
  buildCustomTwinGpuProfile,
  buildPresetWorkspaceAst,
  buildTwinEnvSnapshotManifest,
  findWindowsGpuSkuById,
  QUICK_STYLE_PRESETS,
  validateWorkspaceSlotConnections,
  type QuickStylePresetId,
  type ScratchWorkspaceAst,
} from '../src/shared/index.js';
import { RemoteComputePanel } from '../src/client/drawers/RemoteComputePanel.js';
import { HeaderPresetMenu } from '../src/client/scratch/HeaderPresetMenu.js';
import { SimpleModePanel } from '../src/client/scratch/SimpleModePanel.js';
import { QUICK_PRESET_ORDER, TemplateLibraryPanel } from '../src/client/scratch/TemplateLibraryPanel.js';
import { StudioStore } from '../src/client/store/index.js';
import { COMFY_SCRATCH_BASE_CSS } from '../src/client/styles.js';

const WAVE35_PRESETS: readonly QuickStylePresetId[] = [
  'style_wash_low_denoise',
  'minimax_h3_anime_slider_high',
  'minimax_h3_anime_slider_low',
];

function makeBunkoStyleWashRecipe(overrides?: {
  readonly gateMode?: 'review_first' | 'auto_run';
  readonly denoise?: number;
  readonly samplerDenoise?: number;
  readonly sampling?: 'eps' | 'v_prediction';
  readonly tileSize?: number;
  readonly overlap?: number;
  readonly vaeMode?: string;
  readonly addSecondSampler?: boolean;
  readonly differentialDiffusion?: boolean;
  readonly batchSize?: number;
  readonly title?: string;
}) {
  const isVPred = overrides?.sampling === 'v_prediction';
  const denoise = overrides?.denoise ?? 0.40;
  const samplerDenoise = overrides?.samplerDenoise ?? denoise;
  const gateMode = overrides?.gateMode ?? 'review_first';
  const title = overrides?.title ?? '示例文库 v0.3.5 · 布局图低重绘洗画风 (Cut 06)';
  const blocks: Record<string, unknown> = {
    hat_1: {
      id: 'hat_1',
      kind: 'hat_workflow_entry',
      category: 'preset_hat',
      arch: 'illustrious',
      params: { tier: 'balanced_864p', gateMode, seed: 350040, presetId: 'bunko_style_wash_low_denoise' },
      inputs: {},
      nextId: 'model_1',
    },
    model_1: {
      id: 'model_1',
      kind: 'model_illustrious_loader',
      category: 'model',
      arch: 'illustrious',
      params: isVPred
        ? { ckptName: 'NoobAI-XL-Vpred-1.0.safetensors', sampling: 'v_prediction', zsnr: true, externalVaeName: '' }
        : { ckptName: 'illustrious_xl_v11.safetensors', externalVaeName: '' },
      inputs: {},
      nextId: 'prompt_pos_1',
    },
    prompt_pos_1: {
      id: 'prompt_pos_1',
      kind: 'prompt_positive',
      category: 'conditioning',
      arch: 'illustrious',
      params: { text: '1girl, classroom daylight, soft colored lineart, cel wash', tags: [], autoQualityPrefix: true },
      inputs: {},
      nextId: 'prompt_neg_1',
    },
    prompt_neg_1: {
      id: 'prompt_neg_1',
      kind: 'prompt_negative',
      category: 'conditioning',
      arch: 'illustrious',
      params: { text: 'plastic skin, glossy 3d, text, watermark', tags: [], autoSafetyBaseline: true },
      inputs: {},
      nextId: 'latent_1',
    },
    latent_1: {
      id: 'latent_1',
      kind: 'latent_canvas_size',
      category: 'sampler',
      arch: 'illustrious',
      params: { width: 1280, height: 720, batchSize: overrides?.batchSize ?? 1, followHardwareTier: false },
      inputs: {},
      nextId: 'img2img_1',
    },
    img2img_1: {
      id: 'img2img_1',
      kind: 'image_load_img2img',
      category: 'image_io',
      arch: 'universal',
      params: {
        imagePath: 'cut06_layout_plate.png',
        denoise,
        scaleToTierCanvas: true,
        upscaleMethod: 'lanczos',
        imageFrozenPath: '',
        imageFingerprint: '',
        styleWashLowDenoise: true,
      },
      inputs: { vae_in: 'model_1' },
      nextId: 'sampler_1',
    },
    sampler_1: {
      id: 'sampler_1',
      kind: 'sampler_single_pass',
      category: 'sampler',
      arch: 'illustrious',
      params: {
        steps: 24,
        cfg: isVPred ? 4.5 : 5.5,
        cfgExpertUnlocked: false,
        samplerName: 'euler_ancestral',
        scheduler: isVPred ? 'karras' : 'normal',
        denoise: samplerDenoise,
        seed: 350040,
        ...(overrides?.differentialDiffusion ? { differentialDiffusion: true } : {}),
      },
      inputs: {
        model_in: 'model_1',
        positive_in: 'prompt_pos_1',
        negative_in: 'prompt_neg_1',
        latent_in: 'img2img_1',
      },
      nextId: overrides?.addSecondSampler ? 'sampler_2' : 'vae_1',
    },
    ...(overrides?.addSecondSampler
      ? {
          sampler_2: {
            id: 'sampler_2',
            kind: 'sampler_second_pass_expert',
            category: 'sampler',
            arch: 'illustrious',
            params: { steps: 8, cfg: 5.5, denoise: 0.35, samplerName: 'euler', scheduler: 'simple' },
            inputs: { model_in: 'model_1', latent_in: 'sampler_1' },
            nextId: 'vae_1',
          },
        }
      : {}),
    vae_1: {
      id: 'vae_1',
      kind: 'vae_unified_codec',
      category: 'vae',
      arch: 'illustrious',
      params: {
        mode: overrides?.vaeMode ?? 'decode_tiled',
        tileSize: overrides?.tileSize ?? 512,
        overlap: overrides?.overlap ?? 64,
        temporalSize: 64,
        temporalOverlap: 8,
        locked512x64: true,
      },
      inputs: { vae_in: 'model_1', latent_in: overrides?.addSecondSampler ? 'sampler_2' : 'sampler_1' },
      nextId: 'output_1',
    },
    output_1: {
      id: 'output_1',
      kind: 'image_output_stage',
      category: 'image_io',
      arch: 'universal',
      params: { filenamePrefix: 'Bunko_v035_StyleWash_Cut06', autoPurgeAfterSave: true },
      inputs: { image_in: 'vae_1' },
    },
  };

  return JSON.stringify({
    format: 'comfy-scratch-recipe',
    schemaVersion: 1,
    review_first: true,
    metadata: {
      recipeId: 'bunko_style_wash_low_denoise_cut06',
      titleZh: title,
      summaryZh: 'Bunko v0.3.5 布局图低重绘洗画风（denoise=0.40，单遍采样，VAE 512/64）',
      exportedAt: '2026-12-30T00:00:00.000Z',
      pluginVersion: '0.3.5',
      arch: 'illustrious',
      recommendedTier: 'balanced_864p',
    },
    dependencies: {
      requiredModelPacks: [],
      requiredCustomNodes: [],
      referencedLoras: [],
    },
    workspace: {
      schemaVersion: 1,
      workspaceId: 'bunko_style_wash_low_denoise_cut06',
      title,
      gateMode,
      rootHatId: 'hat_1',
      blocks,
      detachedRootIds: [],
      updatedAt: '2026-12-30T00:00:00.000Z',
    },
    macros: [],
  });
}

describe('Wave 3.5 v0.4.6 — 3 Official Presets, Bunko Style-Wash Codec, Colab Dual-Mount & CSS Ratchet', () => {
  const tempDirs: string[] = [];
  const simulators: Rx9070XtSimulator[] = [];

  afterEach(async () => {
    for (const sim of simulators.splice(0)) {
      await sim.stop();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers all 4 Wave 3.5 presets with zero-block, zero-warn compilation and review_first lock', () => {
    for (const presetId of WAVE35_PRESETS) {
      expect(isQuickStylePresetId(presetId)).toBe(true);
      expect(QUICK_STYLE_PRESETS[presetId]).toBeDefined();
      expect(QUICK_PRESET_ORDER).toContain(presetId);

      const ast = buildPresetWorkspaceAst(presetId);
      expect(ast.gateMode).toBe('review_first');
      expect(validateWorkspaceSlotConnections(ast)).toEqual([]);

      const compiled = compileWorkspaceAst(ast);
      expect(compiled.ok, `${presetId}: ${compiled.summaryZh}`).toBe(true);
      expect(compiled.diagnostics.filter((d) => d.severity === 'BLOCK')).toEqual([]);
      expect(compiled.diagnostics.filter((d) => d.severity === 'WARN')).toEqual([]);
      expect(compiled.comfyPrompt).toBeDefined();

      const nodes = Object.values(compiled.comfyPrompt!);
      expect(nodes.filter((n) => n.class_type === 'KSampler')).toHaveLength(1);
      expect(nodes.some((n) => n.class_type === 'VAEDecode')).toBe(false);
      const tiledVae = nodes.find((n) => n.class_type === 'VAEDecodeTiled');
      expect(tiledVae?.inputs).toMatchObject({
        tile_size: 512,
        overlap: 64,
        temporal_size: 64,
        temporal_overlap: 8,
      });

      // Round-trips cleanly through csrecipe codec with review_first preserved
      const exported = exportCsrecipeJson(ast);
      const imported = importCsrecipeJson(exported);
      expect(imported.workspace.gateMode).toBe('review_first');
      expect(compileWorkspaceAst(imported.workspace).ok).toBe(true);
    }
  });

  it('validates style_wash_low_denoise EPS (cfg=5.5) and V-Pred (cfg=4.5) and enforces 0.30-0.50 denoise bounds', () => {
    const epsAst = buildPresetWorkspaceAst('style_wash_low_denoise');
    const epsCompiled = compileWorkspaceAst(epsAst);
    expect(epsCompiled.ok).toBe(true);
    const epsNodes = Object.values(epsCompiled.comfyPrompt!);
    expect(epsNodes.some((n) => n.class_type === 'LoadImage')).toBe(true);
    expect(epsNodes.some((n) => n.class_type === 'VAEEncode')).toBe(true);
    expect(epsNodes.some((n) => n.class_type === 'DifferentialDiffusion')).toBe(false);
    expect(epsNodes.find((n) => n.class_type === 'KSampler')?.inputs).toMatchObject({
      denoise: 0.4,
      cfg: 5.5,
    });

    const vpredAst = buildPresetWorkspaceAst('style_wash_low_denoise', { samplingMode: 'v_prediction' });
    const vpredCompiled = compileWorkspaceAst(vpredAst);
    expect(vpredCompiled.ok).toBe(true);
    const vpredNodes = Object.values(vpredCompiled.comfyPrompt!);
    expect(vpredNodes.find((n) => n.class_type === 'ModelSamplingDiscrete')?.inputs).toMatchObject({
      sampling: 'v_prediction',
      zsnr: true,
    });
    expect(vpredNodes.find((n) => n.class_type === 'KSampler')?.inputs).toMatchObject({
      denoise: 0.4,
      cfg: 4.5,
    });

    // Reject denoise outside 0.30-0.50
    const tooHigh: ScratchWorkspaceAst = {
      ...epsAst,
      blocks: {
        ...epsAst.blocks,
        img2img_1: { ...epsAst.blocks.img2img_1!, params: { ...epsAst.blocks.img2img_1!.params, denoise: 0.75 } },
        sampler_1: { ...epsAst.blocks.sampler_1!, params: { ...epsAst.blocks.sampler_1!.params, denoise: 0.75 } },
      },
    };
    expect(compileWorkspaceAst(tooHigh).ok).toBe(false);
  });

  it('enforces MiniMax H3 anime slider >=16GB (0.4MP) vs <16GB (0.6MP) VRAM matrix guardrails', () => {
    const highAst = buildPresetWorkspaceAst('minimax_h3_anime_slider_high');
    const lowAst = buildPresetWorkspaceAst('minimax_h3_anime_slider_low');

    expect(highAst.blocks.motion_1?.params).toMatchObject({
      width: 832,
      height: 480,
      startMegapixels: 0.4,
      samplePasses: 1,
      minVramGb: 16,
    });
    expect(lowAst.blocks.motion_1?.params).toMatchObject({
      width: 832,
      height: 720,
      startMegapixels: 0.6,
      samplePasses: 2,
      minVramGb: 8,
    });

    // >=16GB high-VRAM slider passes on 16GB/24GB, blocks on 8GB/12GB
    expect(compileWorkspaceAst(highAst, { vramGb: 16 }).ok).toBe(true);
    expect(compileWorkspaceAst(highAst, { vramGb: 24 }).ok).toBe(true);
    const highOn8G = compileWorkspaceAst(highAst, { vramGb: 8 });
    expect(highOn8G.ok).toBe(false);
    expect(highOn8G.diagnostics.some((d) => d.code === 'E_VIDEO_TIER_FRAME_RES_EXCEEDED')).toBe(true);
    const highOn12G = compileWorkspaceAst(highAst, { vramGb: 12 });
    expect(highOn12G.ok).toBe(false);

    // <16GB low-VRAM slider passes on 8GB, 12GB, 16GB, 24GB with 0 warnings
    for (const vramGb of [8, 12, 16, 24]) {
      const res = compileWorkspaceAst(lowAst, { vramGb });
      expect(res.ok, `low slider at ${vramGb}GB`).toBe(true);
      expect(res.diagnostics.filter((d) => d.severity !== 'INFO')).toEqual([]);
    }
    // Still blocks sub-8GB VRAM
    expect(compileWorkspaceAst(lowAst, { vramGb: 4 }).ok).toBe(false);
  });

  it('compiles generic Anima DiT workflow with flow_shift 3.0 and blocks 2+ character LoRAs in AST and raw ComfyPrompt', () => {
    const base = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
    const ast: ScratchWorkspaceAst = {
      ...base,
      workspaceId: 'ws_generic_anima_test',
      blocks: {
        ...base.blocks,
        model_1: {
          ...base.blocks.model_1!,
          params: { ckptName: 'anima_base_v1.0.safetensors', externalVaeName: '', flowShift: 3.0 },
          nextId: 'lora_style_a',
        },
        lora_style_a: {
          id: 'lora_style_a',
          kind: 'lora_stack_item',
          category: 'lora',
          arch: 'illustrious',
          params: {
            loraName: 'generic_style_a.safetensors',
            loraRole: 'style',
            strengthModel: 0.45,
            strengthClip: 0.45,
            triggerWords: [],
            autoInjectTriggers: true,
          },
          inputs: { model_in: 'model_1' },
          nextId: 'lora_char_1',
        },
        lora_char_1: {
          id: 'lora_char_1',
          kind: 'lora_stack_item',
          category: 'lora',
          arch: 'illustrious',
          params: {
            loraName: 'char_alpha_v1.safetensors',
            loraRole: 'character',
            strengthModel: 0.62,
            strengthClip: 0.62,
            triggerWords: [],
            autoInjectTriggers: true,
          },
          inputs: { model_in: 'model_1', lora_in: 'lora_style_a' },
          nextId: 'prompt_pos_1',
        },
        sampler_1: {
          ...base.blocks.sampler_1!,
          params: { ...base.blocks.sampler_1!.params, steps: 30, cfg: 3.0, samplerName: 'euler', scheduler: 'simple' },
        },
      },
    };
    const compiled = compileWorkspaceAst(ast);
    expect(compiled.ok).toBe(true);
    expect(compiled.diagnostics.filter((d) => d.severity !== 'INFO')).toEqual([]);

    const nodes = Object.values(compiled.comfyPrompt!);
    expect(nodes.find((n) => n.class_type === 'CheckpointLoaderSimple')?.inputs).toMatchObject({
      ckpt_name: 'anima_base_v1.0.safetensors',
    });
    expect(nodes.find((n) => n.class_type === 'ModelSamplingAuraFlow')?.inputs).toMatchObject({
      shift: 3.0,
    });
    const loras = nodes.filter((n) => n.class_type === 'LoraLoader');
    expect(loras).toHaveLength(2);
    expect(loras.map((n) => n.inputs.strength_model)).toEqual([0.45, 0.62]);

    // Stacking a 2nd Anima character LoRA MUST be blocked in AST Stage 1
    const twoCharsAst: ScratchWorkspaceAst = {
      ...ast,
      blocks: {
        ...ast.blocks,
        lora_char_1: { ...ast.blocks.lora_char_1!, nextId: 'lora_char_2' },
        lora_char_2: {
          id: 'lora_char_2',
          kind: 'lora_stack_item',
          category: 'lora',
          arch: 'illustrious',
          params: {
            loraName: 'char_beta_v1.safetensors',
            loraRole: 'character',
            strengthModel: 0.62,
            strengthClip: 0.62,
            triggerWords: [],
            autoInjectTriggers: true,
          },
          inputs: { model_in: 'model_1', lora_in: 'lora_char_1' },
          nextId: 'prompt_pos_1',
        },
      },
    };
    const blockedAst = compileWorkspaceAst(twoCharsAst);
    expect(blockedAst.ok).toBe(false);
    expect(blockedAst.diagnostics.some((d) => d.code === 'E_ARCH_SLOT_MISMATCH' && d.messageZh.includes('角色 LoRA'))).toBe(true);

    // Raw ComfyPrompt Stage 2 Post-Check MUST also block 2 Anima character LoRAs
    const rawGraph = structuredClone(compiled.comfyPrompt!);
    rawGraph['99'] = {
      class_type: 'LoraLoader',
      inputs: {
        model: ['1', 0],
        clip: ['1', 1],
        lora_name: 'char_gamma_v1.safetensors',
        strength_model: 0.62,
        strength_clip: 0.62,
      },
    };
    const postDiags = validateComfyPromptGuardrails(rawGraph, { arch: 'illustrious', tier: 'balanced_864p' });
    expect(postDiags.some((d) => d.severity === 'BLOCK' && d.code === 'E_ARCH_SLOT_MISMATCH')).toBe(true);
  });

  it('executes all 3 Wave 3.5 presets end-to-end on the 32-GPU physical matrix simulator (16GB & 8GB)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cs-wave35-sim-'));
    tempDirs.push(dir);

    const sim16 = new Rx9070XtSimulator({ stepIntervalMs: 1, sandboxSharedDir: path.join(dir, 'sim16') });
    simulators.push(sim16);
    await sim16.start();

    for (const presetId of WAVE35_PRESETS) {
      const compiled = compileWorkspaceAst(buildPresetWorkspaceAst(presetId), { vramGb: 16 });
      expect(compiled.ok).toBe(true);
      const res = await fetch(`${sim16.baseUrl}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: compiled.comfyPrompt }),
      });
      expect(res.status).toBe(200);
      const { prompt_id } = (await res.json()) as { prompt_id: string };
      let done = false;
      for (let i = 0; i < 60 && !done; i += 1) {
        const hist = (await (await fetch(`${sim16.baseUrl}/history/${prompt_id}`)).json()) as Record<string, { status?: { completed?: boolean } }>;
        if (hist[prompt_id]?.status?.completed) done = true;
        else await new Promise((r) => setTimeout(r, 15));
      }
      expect(done, `16GB simulator completed ${presetId}`).toBe(true);
    }
    expect(sim16.getTelemetrySnapshot().deadlocked).toBe(false);
    expect(sim16.getTiledVaeDecodeInvocations().length).toBeGreaterThanOrEqual(3);

    // 8GB Blackwell twin profile runs low-VRAM MiniMax H3 slider cleanly
    const sim8 = new Rx9070XtSimulator({
      stepIntervalMs: 1,
      sandboxSharedDir: path.join(dir, 'sim8'),
    });
    const sku5060 = findWindowsGpuSkuById('rtx_5060_8g_blackwell')!;
    sim8.loadEnvSnapshot(
      buildTwinEnvSnapshotManifest({
        profile: buildCustomTwinGpuProfile({
          labelZh: sku5060.labelZh,
          vendor: sku5060.vendor,
          archFamily: sku5060.archFamily,
          modelName: sku5060.modelName,
          vramGb: sku5060.vramGb,
          ramGb: sku5060.defaultRamGb,
          pagefileGb: sku5060.defaultPagefileGb,
          isBlackwellSm120: sku5060.isBlackwellSm120,
          isRdna3Or4: sku5060.isRdna3Or4,
          hipTileCrashStrict: sku5060.hipTileCrashStrict,
        }),
        baseSnapshot: sim8.getEnvSnapshot(),
      }),
    );
    simulators.push(sim8);
    await sim8.start();
    const lowCompiled = compileWorkspaceAst(buildPresetWorkspaceAst('minimax_h3_anime_slider_low'), { vramGb: 8 });
    expect(lowCompiled.ok).toBe(true);
    const res8 = await fetch(`${sim8.baseUrl}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: lowCompiled.comfyPrompt }),
    });
    expect(res8.status).toBe(200);
    const { prompt_id: pid8 } = (await res8.json()) as { prompt_id: string };
    let done8 = false;
    for (let i = 0; i < 60 && !done8; i += 1) {
      const hist = (await (await fetch(`${sim8.baseUrl}/history/${pid8}`)).json()) as Record<string, { status?: { completed?: boolean } }>;
      if (hist[pid8]?.status?.completed) done8 = true;
      else await new Promise((r) => setTimeout(r, 15));
    }
    expect(done8).toBe(true);
    expect(sim8.getTelemetrySnapshot().deadlocked).toBe(false);
  });

  it('imports Bunko v0.3.5 low-denoise style-wash .csrecipe.json, syncs active Shot title, and rejects unsafe regressions', async () => {
    // 1. Valid EPS & V-Pred Bunko style-wash recipes import cleanly and force review_first
    const epsRecipe = makeBunkoStyleWashRecipe({ gateMode: 'auto_run', sampling: 'eps', denoise: 0.40 });
    const importedEps = importCsrecipeJson(epsRecipe);
    expect(importedEps.workspace.gateMode).toBe('review_first');
    expect(importedEps.workspace.blocks.hat_1?.params.gateMode).toBe('review_first');
    const epsCompiled = compileWorkspaceAst(importedEps.workspace);
    expect(epsCompiled.ok).toBe(true);
    expect(Object.values(epsCompiled.comfyPrompt!).find((n) => n.class_type === 'KSampler')?.inputs).toMatchObject({
      denoise: 0.4,
      cfg: 5.5,
    });

    const vpredRecipe = makeBunkoStyleWashRecipe({ sampling: 'v_prediction', denoise: 0.45 });
    const importedVpred = importCsrecipeJson(vpredRecipe);
    expect(importedVpred.workspace.gateMode).toBe('review_first');
    expect(compileWorkspaceAst(importedVpred.workspace).ok).toBe(true);

    // 2. Reject unsafe denoise, bare VAEDecode / unsafe tile, multi-KSampler, DifferentialDiffusion, batchSize != 1
    expect(() => importCsrecipeJson(makeBunkoStyleWashRecipe({ denoise: 0.85 }))).toThrow(/0\.30 ~ 0\.50/);
    expect(() => importCsrecipeJson(makeBunkoStyleWashRecipe({ denoise: 0.15 }))).toThrow(/0\.30 ~ 0\.50/);
    expect(() => importCsrecipeJson(makeBunkoStyleWashRecipe({ vaeMode: 'decode_untiled' }))).toThrow(/E_RX9070_VAE_TILE_UNSAFE/);
    expect(() => importCsrecipeJson(makeBunkoStyleWashRecipe({ tileSize: 256, overlap: 48 }))).toThrow(/E_RX9070_VAE_TILE_UNSAFE/);
    expect(() => importCsrecipeJson(makeBunkoStyleWashRecipe({ addSecondSampler: true }))).toThrow(/E_RX9070_IMPLICIT_SECOND_SAMPLER/);
    expect(() => importCsrecipeJson(makeBunkoStyleWashRecipe({ differentialDiffusion: true }))).toThrow(/DifferentialDiffusion/);
    expect(() => importCsrecipeJson(makeBunkoStyleWashRecipe({ batchSize: 2 }))).toThrow(/batch_size = 1/);

    // 3. Active Shot title sync on StudioStore import
    const initial = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
    const tab = {
      tabId: 'shot_a',
      shotCode: 'Shot 1',
      titleZh: '旧镜头标题',
      notesZh: '',
      workspace: initial,
      status: 'draft' as const,
      lastJobId: null,
      lastGalleryEntryId: null,
      latestOutputUrl: null,
      updatedAt: initial.updatedAt,
    };
    const metaUpdates: unknown[] = [];
    const store = new StudioStore({
      initialWorkspace: initial,
      transport: {
        studioAction: async (_route, body) => {
          const parsed = importCsrecipeJson(String(body?.csrecipeJson ?? ''));
          return { workspace: parsed.workspace, dependencyReport: parsed.dependencyReport };
        },
        storyboard: async (route, body) => {
          if (route === 'list') return { ok: true, activeTabId: 'shot_a', tabs: [tab, { ...tab, tabId: 'shot_b', titleZh: '另一镜头' }] };
          metaUpdates.push([route, body]);
          return { ok: true };
        },
      },
    });
    try {
      await store.manageStoryboard('list');
      await store.recipe(epsRecipe);
      expect(store.getSnapshot().workspace.gateMode).toBe('review_first');
      expect(store.getSnapshot().storyboard?.tabs.map((t) => t.titleZh)).toEqual([
        '示例文库 v0.3.5 · 布局图低重绘洗画风 (Cut 06)',
        '另一镜头',
      ]);
      expect(metaUpdates).toEqual([
        ['update-meta', { tabId: 'shot_a', titleZh: '示例文库 v0.3.5 · 布局图低重绘洗画风 (Cut 06)' }],
      ]);
    } finally {
      store.dispose();
    }
  });

  it('protects all new built-in presets in PresetLibrary and renders them in Template Library, Header Menu, and Simple Mode', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cs-wave35-lib-'));
    tempDirs.push(dir);
    const lib = new PresetLibrary({ resolveSharedDir: () => dir });

    for (const presetId of WAVE35_PRESETS) {
      await expect(
        lib.savePreset({ workspace: buildPresetWorkspaceAst(presetId), labelZh: '覆盖测试', presetId }),
      ).rejects.toMatchObject({ code: 'E_PRESET_BUILTIN_PROTECTED' });
      await expect(lib.deletePreset(presetId)).rejects.toMatchObject({ code: 'E_PRESET_BUILTIN_PROTECTED' });
    }

    const store = new StudioStore({ transport: {} });
    try {
      const snapshot = store.getSnapshot();
      const tplHtml = renderToStaticMarkup(
        React.createElement(TemplateLibraryPanel, { store, snapshot, onBackToStudio: () => {} }),
      );
      const headerHtml = renderToStaticMarkup(
        React.createElement(HeaderPresetMenu, { store, snapshot, onSelectPrimaryTab: () => {} }),
      );
      const simpleHtml = renderToStaticMarkup(
        React.createElement(SimpleModePanel, {
          store,
          snapshot,
          activeTier: 'balanced_864p',
          onExpandBlocks: () => {},
          onOpenTemplates: () => {},
        }),
      );
      for (const presetId of WAVE35_PRESETS) {
        expect(tplHtml).toContain(`data-preset-card="${presetId}"`);
        expect(headerHtml).toContain(`data-preset-card="${presetId}"`);
      }
      expect(simpleHtml).toContain('全部模板 (5)');
    } finally {
      store.dispose();
    }
  });

  it('exports Colab Drive model path hints with env-driven optional RO mount and interactive keep-alive default', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cs-wave35-colab-'));
    tempDirs.push(dir);

    expect(COLAB_DUAL_MOUNT_HINTS.primaryModelsDirRw).toBe('/content/drive/MyDrive/ComfyUI-Shared/models/');
    expect(COLAB_DUAL_MOUNT_HINTS.sharedModelsDirRoEnvVar).toBe('COMFY_EXTRA_RO_MODELS_DIR');
    expect(COLAB_DUAL_MOUNT_HINTS.interactiveKeepAliveDefault).toBe(true);

    const ws = buildPresetWorkspaceAst('style_wash_low_denoise');
    const colabBundle = await exportCloudComfyBundle(dir, ws, 'colab_drive_pro');
    expect(colabBundle.colabHints).toEqual(COLAB_DUAL_MOUNT_HINTS);

    const nbJson = JSON.parse(readFileSync(colabBundle.paths[0]!, 'utf8')) as {
      cells: Array<{ cell_type: string; source: string[] }>;
    };
    const mdText = nbJson.cells[0]!.source.join('');
    const pyText = nbJson.cells[1]!.source.join('');
    expect(mdText).toContain('/content/drive/MyDrive/ComfyUI-Shared/models/');
    expect(mdText).toContain('COMFY_EXTRA_RO_MODELS_DIR');
    expect(pyText).toContain('COMFY_EXTRA_RO_MODELS_DIR');
    expect(pyText).toContain("COMFY_SCRATCH_AUTO_UNASSIGN', '0') == '1'");

    // Verify in real Python that AUTO_UNASSIGN defaults to False and does NOT call runtime.unassign()
    execFileSync('python', ['-B', '-c', `import os, ast
src = ${JSON.stringify(pyText)}
ast.parse(src)
assert "AUTO_UNASSIGN = os.environ.get('COMFY_SCRATCH_AUTO_UNASSIGN', '0') == '1'" in src
assert (os.environ.get('COMFY_SCRATCH_AUTO_UNASSIGN', '0') == '1') is False
`]);

    // Training Colab bundle also carries persistent mount & interactive keep-alive default
    const trainEntries = new Map<string, Buffer | string>();
    const trainBundle = await exportBundle(dir, 'wave35_test', trainEntries, 'job: extension\n');
    expect(trainBundle.files).toContain('notebooks/ComfyScratch_LoRA_Train_Colab.ipynb');
    const readmeText = String(trainEntries.get('README_CN.md'));
    expect(readmeText).toContain('/content/drive/MyDrive/ComfyUI-Shared/models/');
    expect(readmeText).toContain('COMFY_EXTRA_RO_MODELS_DIR');
    expect(readmeText).toContain('AUTO_UNASSIGN=False');

    // RemoteComputePanel displays hint without altering CSS ratchet
    expect(Buffer.byteLength(COMFY_SCRATCH_BASE_CSS, 'utf8')).toBeLessThanOrEqual(135_000);
    const store = new StudioStore({ transport: {} });
    try {
      const html = renderToStaticMarkup(
        React.createElement(RemoteComputePanel, { store, snapshot: store.getSnapshot() }),
      );
      expect(html).toContain('colab_drive_pro');
    } finally {
      store.dispose();
    }
  });

  it('Top-3 self-audit fixes: Animagine XL exemption, workspaceId style-wash detection, AuraFlow inspector round-trip, and fixGuardrails recovery', () => {
    // Fix #1a: Animagine XL 4.0 (SDXL) must NOT be misclassified as Anima-Base DiT
    const animagineAst = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
    const animagineTwoChars: ScratchWorkspaceAst = {
      ...animagineAst,
      blocks: {
        ...animagineAst.blocks,
        model_1: {
          ...animagineAst.blocks.model_1!,
          params: { ...animagineAst.blocks.model_1!.params, ckptName: 'animagine-xl-4.0-opt.safetensors' },
        },
        lora_1: {
          ...animagineAst.blocks.lora_1!,
          params: { ...animagineAst.blocks.lora_1!.params, loraName: 'char_alice_xl.safetensors', loraRole: 'character' },
          nextId: 'lora_2',
        },
        lora_2: {
          id: 'lora_2',
          kind: 'lora_stack_item',
          category: 'lora',
          arch: 'illustrious',
          params: {
            loraName: 'char_bob_xl.safetensors',
            loraRole: 'character',
            strengthModel: 0.6,
            strengthClip: 0.6,
            triggerWords: [],
            autoInjectTriggers: true,
          },
          inputs: { model_in: 'model_1', lora_in: 'lora_1' },
          nextId: 'prompt_pos_1',
        },
      },
    };
    const animagineCompiled = compileWorkspaceAst(animagineTwoChars);
    expect(animagineCompiled.ok).toBe(true);

    // Fix #1b: Bunko v0.3.5 style-wash identified solely by workspaceId (without presetId or styleWashLowDenoise flag) still enforces 0.30-0.50 denoise
    const rawIdOnly = JSON.parse(makeBunkoStyleWashRecipe({ denoise: 0.85 }));
    rawIdOnly.workspace.blocks.hat_1.params.presetId = 'delicate_brush_anime_wallpaper';
    delete rawIdOnly.workspace.blocks.img2img_1.params.styleWashLowDenoise;
    expect(() => importCsrecipeJson(JSON.stringify(rawIdOnly))).toThrow(/0\.30 ~ 0\.50/);

    // Fix #2: Workflow inspector preserves ModelSamplingAuraFlow flowShift=3.0 on API JSON re-import
    const baseAnima = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
    const genericAnimaAst: ScratchWorkspaceAst = {
      ...baseAnima,
      blocks: {
        ...baseAnima.blocks,
        model_1: {
          ...baseAnima.blocks.model_1!,
          params: { ckptName: 'anima_base_v1.0.safetensors', externalVaeName: '', flowShift: 3.0 },
        },
      },
    };
    const animaCompiled = compileWorkspaceAst(genericAnimaAst);
    expect(animaCompiled.ok).toBe(true);
    const inspected = inspectAndSanitizeWildWorkflow({ kind: 'json_object', data: animaCompiled.comfyPrompt! });
    const importedModel = Object.values(inspected.sanitizedWorkspace.blocks).find(
      (b) => b.kind === 'model_illustrious_loader',
    );
    expect(importedModel?.params.flowShift).toBe(3.0);

    // Fix #3: StudioStore.fixGuardrails() repairs out-of-range style_wash denoise and invalid Anima flowShift in one click
    const brokenStyleWash = buildPresetWorkspaceAst('style_wash_low_denoise');
    const brokenWashAst: ScratchWorkspaceAst = {
      ...brokenStyleWash,
      blocks: {
        ...brokenStyleWash.blocks,
        img2img_1: { ...brokenStyleWash.blocks.img2img_1!, params: { ...brokenStyleWash.blocks.img2img_1!.params, denoise: 0.82 } },
        sampler_1: { ...brokenStyleWash.blocks.sampler_1!, params: { ...brokenStyleWash.blocks.sampler_1!.params, denoise: 0.82 } },
      },
    };
    const storeWash = new StudioStore({ initialWorkspace: brokenWashAst, transport: {} });
    try {
      expect(storeWash.getSnapshot().compiled.ok).toBe(false);
      storeWash.fixGuardrails();
      expect(storeWash.getSnapshot().compiled.ok).toBe(true);
      expect(storeWash.getSnapshot().workspace.blocks.img2img_1?.params.denoise).toBe(0.4);
    } finally {
      storeWash.dispose();
    }

    const brokenAnimaAst: ScratchWorkspaceAst = {
      ...genericAnimaAst,
      blocks: {
        ...genericAnimaAst.blocks,
        model_1: { ...genericAnimaAst.blocks.model_1!, params: { ...genericAnimaAst.blocks.model_1!.params, flowShift: -2 } },
      },
    };
    const storeAnima = new StudioStore({ initialWorkspace: brokenAnimaAst, transport: {} });
    try {
      expect(storeAnima.getSnapshot().compiled.ok).toBe(false);
      storeAnima.fixGuardrails();
      expect(storeAnima.getSnapshot().compiled.ok).toBe(true);
      expect(storeAnima.getSnapshot().workspace.blocks.model_1?.params.flowShift).toBe(3.0);
    } finally {
      storeAnima.dispose();
    }
  });
});
