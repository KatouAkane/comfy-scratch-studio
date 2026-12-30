import { describe, expect, it } from 'vitest';
import {
  applyHardwareTierToWorkspace,
  buildPresetWorkspaceAst,
  compileWorkspaceAst,
  expandWorkspaceMacros,
  getDowngradedHardwareTier,
  validateAstGuardrails,
  validateComfyPromptGuardrails,
} from '../src/compiler/index.js';
import type {
  ComfyNodeSpec,
  ComfyPromptGraph,
  ScratchBlockNode,
  ScratchWorkspaceAst,
} from '../src/shared/index.js';

function findNodesByClass(
  prompt: ComfyPromptGraph,
  classType: string,
): Array<[string, ComfyNodeSpec]> {
  return Object.entries(prompt).filter(([, spec]) => spec.class_type === classType);
}

describe('Dual-architecture deterministic compiler (Krea 2 Turbo & Illustrious SDXL)', () => {
  it('compiles Krea 2 Turbo quick preset deterministically with Qwen3VL + ConditioningZeroOut + locked VAEDecodeTiled 512/64', () => {
    const ast = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      seed: 849201442,
      tier: 'balanced_864p',
    });

    const out1 = compileWorkspaceAst(ast);
    const out2 = compileWorkspaceAst(ast);

    expect(out1.ok).toBe(true);
    expect(out1.arch).toBe('krea2');
    expect(out1.tier).toBe('balanced_864p');
    expect(out1.seed).toBe(849201442);
    expect(out1.diagnostics).toEqual([]);
    expect(JSON.stringify(out1)).toBe(JSON.stringify(out2));

    const prompt = out1.comfyPrompt!;
    expect(prompt).toBeDefined();

    const unetNodes = findNodesByClass(prompt, 'UNETLoader');
    expect(unetNodes).toHaveLength(1);
    expect(unetNodes[0]![1].inputs).toEqual({
      unet_name: 'krea2_turbo_fp8_scaled.safetensors',
      weight_dtype: 'fp8_e4m3fn',
    });

    const clipNodes = findNodesByClass(prompt, 'CLIPLoader');
    expect(clipNodes).toHaveLength(1);
    expect(clipNodes[0]![1].inputs).toEqual({
      clip_name: 'qwen3vl_4b_fp8_scaled.safetensors',
      type: 'qwen_image',
    });

    const vaeLoaderNodes = findNodesByClass(prompt, 'VAELoader');
    expect(vaeLoaderNodes).toHaveLength(1);
    expect(vaeLoaderNodes[0]![1].inputs).toEqual({
      vae_name: 'qwen_image_vae.safetensors',
    });

    // Empty placeholder lora_1 should not emit an empty LoraLoader node
    expect(findNodesByClass(prompt, 'LoraLoader')).toHaveLength(0);

    // Krea 2 at cfg=1.0 uses ConditioningZeroOut instead of wasting a second Qwen3VL encode
    expect(findNodesByClass(prompt, 'ConditioningZeroOut')).toHaveLength(1);
    expect(findNodesByClass(prompt, 'CLIPTextEncode')).toHaveLength(1);

    const latentNodes = findNodesByClass(prompt, 'EmptyLatentImage');
    expect(latentNodes[0]![1].inputs).toEqual({
      width: 1536,
      height: 864,
      batch_size: 1,
    });

    const samplers = findNodesByClass(prompt, 'KSampler');
    expect(samplers).toHaveLength(1);
    expect(samplers[0]![1].inputs).toMatchObject({
      seed: 849201442,
      steps: 12,
      cfg: 1.0,
      sampler_name: 'euler',
      scheduler: 'simple',
      denoise: 1.0,
    });

    const vaeDecodeNodes = findNodesByClass(prompt, 'VAEDecodeTiled');
    expect(vaeDecodeNodes).toHaveLength(1);
    expect(vaeDecodeNodes[0]![1].inputs).toMatchObject({
      tile_size: 512,
      overlap: 64,
      temporal_size: 64,
      temporal_overlap: 8,
    });
    expect(findNodesByClass(prompt, 'VAEDecode')).toHaveLength(0);
  });

  it('compiles Illustrious SDXL quick preset with deduplicated Danbooru tags, pure pixel upscale, and zero 2nd KSampler', () => {
    const ast = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper', {
      seed: 527190331,
      tier: 'balanced_864p',
      subjectPrompt: '1girl, solo, Masterpiece, sunset rooftop,   glowing clouds , solo',
    });

    const out = compileWorkspaceAst(ast);
    expect(out.ok).toBe(true);
    expect(out.arch).toBe('illustrious');
    expect(out.tier).toBe('balanced_864p');
    expect(out.seed).toBe(527190331);
    expect(out.diagnostics).toEqual([]);

    const prompt = out.comfyPrompt!;
    const ckptNodes = findNodesByClass(prompt, 'CheckpointLoaderSimple');
    expect(ckptNodes).toHaveLength(1);
    expect(ckptNodes[0]![1].inputs.ckpt_name).toBe('illustrious_xl_v11.safetensors');

    const textEncodes = findNodesByClass(prompt, 'CLIPTextEncode');
    expect(textEncodes).toHaveLength(2);
    const posText = String(textEncodes[0]![1].inputs.text);
    const negText = String(textEncodes[1]![1].inputs.text);

    // Case-insensitive Danbooru tag deduplication ('masterpiece' and 'solo' appear only once)
    const posTagList = posText.split(', ');
    expect(posTagList.filter((t) => t.toLowerCase() === 'masterpiece')).toHaveLength(1);
    expect(posTagList.filter((t) => t.toLowerCase() === 'solo')).toHaveLength(1);
    expect(posTagList[0]).toBe('masterpiece');
    expect(posTagList[1]).toBe('best quality');
    expect(negText).toContain('lowres');
    expect(negText).toContain('bad anatomy');
    expect(negText).toContain('worst quality');

    const samplers = findNodesByClass(prompt, 'KSampler');
    expect(samplers).toHaveLength(1);
    expect(samplers[0]![1].inputs).toMatchObject({
      seed: 527190331,
      steps: 24,
      cfg: 5.5,
      sampler_name: 'euler_ancestral',
      scheduler: 'karras',
    });

    // Pure pixel upscale (ImageScaleBy 1.5x lanczos), zero LatentUpscale or second KSampler
    const scaleNodes = findNodesByClass(prompt, 'ImageScaleBy');
    expect(scaleNodes).toHaveLength(1);
    expect(scaleNodes[0]![1].inputs).toMatchObject({
      upscale_method: 'lanczos',
      scale_by: 1.5,
    });

    const vaeTiled = findNodesByClass(prompt, 'VAEDecodeTiled');
    expect(vaeTiled).toHaveLength(1);
    expect(vaeTiled[0]![1].inputs.vae).toEqual([ckptNodes[0]![0], 2]);
    expect(vaeTiled[0]![1].inputs.tile_size).toBe(512);
    expect(vaeTiled[0]![1].inputs.overlap).toBe(64);
  });

  it('supports external SDXL VAELoader, UpscaleModelLoader + ImageUpscaleWithModel, and multi-LoRA trigger chaining', () => {
    const base = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
    const customAst: ScratchWorkspaceAst = {
      ...base,
      blocks: {
        ...base.blocks,
        model_1: {
          ...base.blocks.model_1!,
          params: {
            ckptName: 'illustrious_xl_v11.safetensors',
            externalVaeName: 'sdxl_vae_fp16_fix.safetensors',
          },
        },
        lora_1: {
          ...base.blocks.lora_1!,
          params: {
            loraName: 'illustrious/delicate_brush_v2.safetensors',
            strengthModel: 0.8,
            strengthClip: 0.7,
            triggerWords: ['delicate_brush_style'],
            autoInjectTriggers: true,
          },
          nextId: 'lora_2',
        },
        lora_2: {
          id: 'lora_2',
          kind: 'lora_stack_item',
          category: 'lora',
          arch: 'illustrious',
          params: {
            loraName: 'illustrious/pastel_glow_v1.safetensors',
            strengthModel: 0.5,
            strengthClip: 0.5,
            triggerWords: ['pastel_glow'],
            autoInjectTriggers: true,
          },
          inputs: {
            model_in: 'model_1',
            lora_in: 'lora_1',
          },
          nextId: 'prompt_pos_1',
        },
        upscale_1: {
          ...base.blocks.upscale_1!,
          params: {
            mode: 'upscale_model',
            upscaleModelName: '4x-AnimeSharp.safetensors',
          },
        },
      },
    };

    const out = compileWorkspaceAst(customAst);
    expect(out.ok).toBe(true);
    const prompt = out.comfyPrompt!;

    const extVae = findNodesByClass(prompt, 'VAELoader');
    expect(extVae).toHaveLength(1);
    expect(extVae[0]![1].inputs.vae_name).toBe('sdxl_vae_fp16_fix.safetensors');

    const loras = findNodesByClass(prompt, 'LoraLoader');
    expect(loras).toHaveLength(2);
    expect(loras[0]![1].inputs.lora_name).toBe('illustrious/delicate_brush_v2.safetensors');
    expect(loras[1]![1].inputs.lora_name).toBe('illustrious/pastel_glow_v1.safetensors');
    expect(loras[1]![1].inputs.model).toEqual([loras[0]![0], 0]);
    expect(loras[1]![1].inputs.clip).toEqual([loras[0]![0], 1]);

    const sampler = findNodesByClass(prompt, 'KSampler')[0]!;
    expect(sampler[1].inputs.model).toEqual([loras[1]![0], 0]);

    const posEncode = findNodesByClass(prompt, 'CLIPTextEncode')[0]!;
    expect(posEncode[1].inputs.clip).toEqual([loras[1]![0], 1]);
    expect(String(posEncode[1].inputs.text)).toContain('delicate_brush_style');
    expect(String(posEncode[1].inputs.text)).toContain('pastel_glow');

    expect(findNodesByClass(prompt, 'UpscaleModelLoader')).toHaveLength(1);
    expect(findNodesByClass(prompt, 'ImageUpscaleWithModel')).toHaveLength(1);
  });

  it('expands macro_quick_preset blocks and switches RX 9070 XT safety tiers deterministically', () => {
    const macroAst: ScratchWorkspaceAst = {
      schemaVersion: 1,
      workspaceId: 'ws_macro_test',
      title: 'Macro Test',
      gateMode: 'review_first',
      rootHatId: 'hat_root',
      blocks: {
        hat_root: {
          id: 'hat_root',
          kind: 'hat_workflow_entry',
          category: 'preset_hat',
          arch: 'universal',
          params: {
            tier: 'high_1080p',
            gateMode: 'review_first',
            seed: 424242,
          },
          inputs: {},
          nextId: 'macro_1',
        },
        macro_1: {
          id: 'macro_1',
          kind: 'macro_quick_preset',
          category: 'preset_hat',
          arch: 'universal',
          params: {
            presetId: 'break_dimension_cinema_lighting',
            subjectPrompt: 'astronaut walking through neon rain in cyberpunk alley',
          },
          inputs: {},
        },
      },
      detachedRootIds: [],
      updatedAt: '2026-12-03T00:00:00.000Z',
    };

    const expanded = expandWorkspaceMacros(macroAst);
    expect(expanded.updatedAt).toBe('2026-12-03T00:00:00.000Z');
    expect(Object.values(expanded.blocks).some((b) => b.kind === 'macro_quick_preset')).toBe(false);

    const highOut = compileWorkspaceAst(macroAst);
    expect(highOut.ok).toBe(true);
    expect(highOut.arch).toBe('krea2');
    expect(highOut.tier).toBe('high_1080p');
    expect(highOut.seed).toBe(424242);
    expect(findNodesByClass(highOut.comfyPrompt!, 'EmptyLatentImage')[0]![1].inputs).toEqual({
      width: 1920,
      height: 1080,
      batch_size: 1,
    });

    // Stepwise Watchdog tier downgrade: high_1080p -> balanced_864p -> safe_720p
    const midTier = getDowngradedHardwareTier('high_1080p');
    expect(midTier).toBe('balanced_864p');
    const safeTier = getDowngradedHardwareTier(midTier);
    expect(safeTier).toBe('safe_720p');
    expect(getDowngradedHardwareTier('safe_720p')).toBe('safe_720p');

    const safeAst = applyHardwareTierToWorkspace(macroAst, 'safe_720p');
    const safeOut = compileWorkspaceAst(safeAst, { seedOverride: 919191 });
    expect(safeOut.ok).toBe(true);
    expect(safeOut.tier).toBe('safe_720p');
    expect(safeOut.seed).toBe(919191);
    expect(findNodesByClass(safeOut.comfyPrompt!, 'EmptyLatentImage')[0]![1].inputs).toEqual({
      width: 1280,
      height: 720,
      batch_size: 1,
    });
    // Safe tier auto-wires pure pixel upscale without adding a second KSampler
    expect(findNodesByClass(safeOut.comfyPrompt!, 'ImageScaleBy')).toHaveLength(1);
    expect(findNodesByClass(safeOut.comfyPrompt!, 'KSampler')).toHaveLength(1);
  });
});

describe('RX 9070 XT 16G three crash redlines — AST pre-check & comfyPrompt post-check', () => {
  it('Redline 1: blocks unsafe VAEDecodeTiled (256/48) or untiled VAEDecode in both AST pre-check and comfyPrompt post-check', () => {
    const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting');

    // 1a. AST pre-check blocks tileSize=256 / overlap=48
    const unsafeTileAst: ScratchWorkspaceAst = {
      ...base,
      blocks: {
        ...base.blocks,
        vae_1: {
          ...base.blocks.vae_1!,
          params: {
            ...base.blocks.vae_1!.params,
            tileSize: 256,
            overlap: 48,
          },
        },
      },
    };
    const res1 = compileWorkspaceAst(unsafeTileAst);
    expect(res1.ok).toBe(false);
    expect(res1.comfyPrompt).toBeUndefined();
    expect(
      res1.diagnostics.some(
        (d) => d.code === 'E_RX9070_VAE_TILE_UNSAFE' && d.severity === 'BLOCK' && d.blockId === 'vae_1',
      ),
    ).toBe(true);

    // 1b. AST pre-check blocks unlocking 512/64 or untiled mode
    const unlockedVaeAst: ScratchWorkspaceAst = {
      ...base,
      blocks: {
        ...base.blocks,
        vae_1: {
          ...base.blocks.vae_1!,
          params: {
            ...base.blocks.vae_1!.params,
            mode: 'decode_untiled',
            locked512x64: false,
          },
        },
      },
    };
    const res2 = compileWorkspaceAst(unlockedVaeAst);
    expect(res2.ok).toBe(false);
    expect(res2.comfyPrompt).toBeUndefined();
    expect(res2.diagnostics.some((d) => d.code === 'E_RX9070_VAE_TILE_UNSAFE')).toBe(true);

    // 1c. Post-check independently catches tampered ComfyPromptGraph with VAEDecode or 256/48
    const validCompiled = compileWorkspaceAst(base).comfyPrompt!;
    const vaeEntry = findNodesByClass(validCompiled, 'VAEDecodeTiled')[0]!;

    const tamperedTilePrompt: ComfyPromptGraph = {
      ...validCompiled,
      [vaeEntry[0]]: {
        class_type: 'VAEDecodeTiled',
        inputs: {
          ...vaeEntry[1].inputs,
          tile_size: 256,
          overlap: 48,
        },
      },
    };
    const postDiags1 = validateComfyPromptGuardrails(tamperedTilePrompt, { arch: 'krea2' });
    expect(
      postDiags1.some((d) => d.code === 'E_RX9070_VAE_TILE_UNSAFE' && d.severity === 'BLOCK'),
    ).toBe(true);

    const tamperedUntiledPrompt: ComfyPromptGraph = {
      ...validCompiled,
      [vaeEntry[0]]: {
        class_type: 'VAEDecode',
        inputs: {
          samples: vaeEntry[1].inputs.samples,
          vae: vaeEntry[1].inputs.vae,
        },
      },
    };
    const postDiags2 = validateComfyPromptGuardrails(tamperedUntiledPrompt, { arch: 'krea2' });
    expect(
      postDiags2.some((d) => d.code === 'E_RX9070_VAE_TILE_UNSAFE' && d.severity === 'BLOCK'),
    ).toBe(true);
  });

  it('Redline 2: blocks 2nd KSampler on safe/balanced tiers, warns on high_1080p expert 2nd pass, and blocks implicit Latent Hires.fix', () => {
    const balancedBase = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      tier: 'balanced_864p',
    });

    const addExpertSampler = (ast: ScratchWorkspaceAst): ScratchWorkspaceAst => ({
      ...ast,
      blocks: {
        ...ast.blocks,
        sampler_1: {
          ...ast.blocks.sampler_1!,
          nextId: 'sampler_2_expert',
        },
        sampler_2_expert: {
          id: 'sampler_2_expert',
          kind: 'sampler_second_pass_expert',
          category: 'sampler',
          arch: 'krea2',
          params: {
            steps: 8,
            cfg: 1.0,
            denoise: 0.4,
            samplerName: 'euler',
            scheduler: 'simple',
          },
          inputs: {
            model_in: 'model_1',
            latent_in: 'sampler_1',
          },
          nextId: 'vae_1',
        },
        vae_1: {
          ...ast.blocks.vae_1!,
          inputs: {
            ...ast.blocks.vae_1!.inputs,
            latent_in: 'sampler_2_expert',
          },
        },
      },
    });

    // 2a. Blocked on balanced_864p and safe_720p
    const balancedBlocked = compileWorkspaceAst(addExpertSampler(balancedBase));
    expect(balancedBlocked.ok).toBe(false);
    expect(balancedBlocked.comfyPrompt).toBeUndefined();
    expect(
      balancedBlocked.diagnostics.some(
        (d) => d.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    const safeBase = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      tier: 'safe_720p',
    });
    const safeBlocked = compileWorkspaceAst(addExpertSampler(safeBase));
    expect(safeBlocked.ok).toBe(false);
    expect(
      safeBlocked.diagnostics.some(
        (d) => d.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    // 2b. Allowed with explicit yellow WARN on high_1080p
    const highBase = buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      tier: 'high_1080p',
    });
    const highWithExpert = compileWorkspaceAst(addExpertSampler(highBase));
    expect(highWithExpert.ok).toBe(true);
    expect(findNodesByClass(highWithExpert.comfyPrompt!, 'KSampler')).toHaveLength(2);
    expect(
      highWithExpert.diagnostics.some(
        (d) =>
          d.code === 'W_RX9070_SECOND_KSAMPLER_SLOW' &&
          d.severity === 'WARN' &&
          d.blockId === 'sampler_2_expert',
      ),
    ).toBe(true);

    // 2c. Blocked if image_pixel_upscale tries to use a non-pure-pixel latent hires mode
    const animeBase = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
    const sneakyLatentUpscaleAst: ScratchWorkspaceAst = {
      ...animeBase,
      blocks: {
        ...animeBase.blocks,
        upscale_1: {
          ...animeBase.blocks.upscale_1!,
          params: {
            ...animeBase.blocks.upscale_1!.params,
            mode: 'latent_hires_fix',
          },
        },
      },
    };
    const sneakyRes = compileWorkspaceAst(sneakyLatentUpscaleAst);
    expect(sneakyRes.ok).toBe(false);
    expect(
      sneakyRes.diagnostics.some(
        (d) => d.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    // 2d. Post-check blocks unapproved 2nd KSampler or 3rd KSampler in raw ComfyPromptGraph
    const twoSamplerGraph = highWithExpert.comfyPrompt!;
    const postBlockedOnMid = validateComfyPromptGuardrails(twoSamplerGraph, {
      arch: 'krea2',
      tier: 'balanced_864p',
      allowExpertSecondSampler: true,
    });
    expect(
      postBlockedOnMid.some(
        (d) => d.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    const postBlockedImplicitOnHigh = validateComfyPromptGuardrails(twoSamplerGraph, {
      arch: 'krea2',
      tier: 'high_1080p',
      allowExpertSecondSampler: false,
    });
    expect(
      postBlockedImplicitOnHigh.some(
        (d) => d.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER' && d.severity === 'BLOCK',
      ),
    ).toBe(true);
  });

  it('Redline 3: locks Krea 2 cfg=1.0, warns when expert-unlocked on text2img, unconditionally blocks cfg>1.0 + large/unknown mask, and emits INFO for ignored negative prompt', () => {
    const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting');

    // 3a. Locked cfg != 1.0 without cfgExpertUnlocked -> BLOCK E_KREA2_CFG_LOCKED
    const lockedViolationAst: ScratchWorkspaceAst = {
      ...base,
      blocks: {
        ...base.blocks,
        sampler_1: {
          ...base.blocks.sampler_1!,
          params: {
            ...base.blocks.sampler_1!.params,
            cfg: 3.5,
            cfgExpertUnlocked: false,
          },
        },
      },
    };
    const lockedRes = compileWorkspaceAst(lockedViolationAst);
    expect(lockedRes.ok).toBe(false);
    expect(lockedRes.comfyPrompt).toBeUndefined();
    expect(
      lockedRes.diagnostics.some(
        (d) => d.code === 'E_KREA2_CFG_LOCKED' && d.severity === 'BLOCK' && d.blockId === 'sampler_1',
      ),
    ).toBe(true);

    // 3b. Pure text-to-image with cfgExpertUnlocked=true and cfg=2.0 -> WARN W_KREA2_CFG_SPEED_HALVED
    const expertUnlockedAst: ScratchWorkspaceAst = {
      ...base,
      blocks: {
        ...base.blocks,
        sampler_1: {
          ...base.blocks.sampler_1!,
          params: {
            ...base.blocks.sampler_1!.params,
            cfg: 2.0,
            cfgExpertUnlocked: true,
          },
        },
      },
    };
    const unlockedRes = compileWorkspaceAst(expertUnlockedAst);
    expect(unlockedRes.ok).toBe(true);
    expect(
      unlockedRes.diagnostics.some(
        (d) => d.code === 'W_KREA2_CFG_SPEED_HALVED' && d.severity === 'WARN',
      ),
    ).toBe(true);
    expect(findNodesByClass(unlockedRes.comfyPrompt!, 'ConditioningZeroOut')).toHaveLength(0);
    expect(findNodesByClass(unlockedRes.comfyPrompt!, 'CLIPTextEncode')).toHaveLength(2);

    // 3c. Large mask (>= 0.25) or unknown mask area + cfg > 1.0 -> UNCONDITIONAL BLOCK E_KREA2_CFG_LARGE_MASK_DEADLOCK even when cfgExpertUnlocked=true
    const makeInpaintAst = (
      cfg: number,
      maskAreaRatio: number,
      maskAreaKnown = true,
    ): ScratchWorkspaceAst => ({
      ...base,
      blocks: {
        ...base.blocks,
        prompt_pos_1: {
          ...base.blocks.prompt_pos_1!,
          nextId: 'inpaint_1',
        },
        inpaint_1: {
          id: 'inpaint_1',
          kind: 'image_load_inpaint_mask',
          category: 'image_io',
          arch: 'krea2',
          params: {
            imagePath: 'subject_ref.png',
            maskPath: 'subject_mask.png',
            maskAreaRatio,
            maskAreaKnown,
          },
          inputs: {
            vae_in: 'model_1',
          },
          nextId: 'sampler_1',
        },
        sampler_1: {
          ...base.blocks.sampler_1!,
          params: {
            ...base.blocks.sampler_1!.params,
            cfg,
            cfgExpertUnlocked: true,
          },
        },
      },
    });

    const largeMaskBlocked = compileWorkspaceAst(makeInpaintAst(2.2, 0.25, true));
    expect(largeMaskBlocked.ok).toBe(false);
    expect(largeMaskBlocked.comfyPrompt).toBeUndefined();
    expect(
      largeMaskBlocked.diagnostics.some(
        (d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    const unknownMaskBlocked = compileWorkspaceAst(makeInpaintAst(1.5, 0.1, false));
    expect(unknownMaskBlocked.ok).toBe(false);
    expect(
      unknownMaskBlocked.diagnostics.some(
        (d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    // Large mask IS safe when cfg remains locked at 1.0
    const largeMaskSafeAtCfgOne = compileWorkspaceAst(makeInpaintAst(1.0, 0.65, true));
    expect(largeMaskSafeAtCfgOne.ok).toBe(true);
    expect(findNodesByClass(largeMaskSafeAtCfgOne.comfyPrompt!, 'VAEEncodeForInpaint')).toHaveLength(1);

    // Post-check independently catches tampered cfg=2.5 on Krea 2 VAEEncodeForInpaint graph
    const inpaintPrompt = largeMaskSafeAtCfgOne.comfyPrompt!;
    const inpaintSamplerId = findNodesByClass(inpaintPrompt, 'KSampler')[0]![0];
    const tamperedInpaintPrompt: ComfyPromptGraph = {
      ...inpaintPrompt,
      [inpaintSamplerId]: {
        class_type: 'KSampler',
        inputs: {
          ...inpaintPrompt[inpaintSamplerId]!.inputs,
          cfg: 2.5,
        },
      },
    };
    const postInpaintDiags = validateComfyPromptGuardrails(tamperedInpaintPrompt, {
      arch: 'krea2',
      cfgExpertUnlocked: true,
      hasInpaintMask: true,
      maskAreaKnown: true,
      maskAreaRatio: 0.5,
    });
    expect(
      postInpaintDiags.some(
        (d) => d.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK' && d.severity === 'BLOCK',
      ),
    ).toBe(true);

    // 3d. Non-empty negative prompt on Krea 2 cfg=1.0 emits INFO W_KREA2_NEGATIVE_IGNORED without blocking
    const kreaWithNegAst: ScratchWorkspaceAst = {
      ...base,
      blocks: {
        ...base.blocks,
        prompt_pos_1: {
          ...base.blocks.prompt_pos_1!,
          nextId: 'neg_extra',
        },
        neg_extra: {
          id: 'neg_extra',
          kind: 'prompt_negative',
          category: 'conditioning',
          arch: 'krea2',
          params: {
            text: 'blurry, watermark',
            tags: [],
          },
          inputs: {},
          nextId: 'latent_1',
        },
      },
    };
    const infoRes = compileWorkspaceAst(kreaWithNegAst);
    expect(infoRes.ok).toBe(true);
    expect(
      infoRes.diagnostics.some(
        (d) => d.code === 'W_KREA2_NEGATIVE_IGNORED' && d.severity === 'INFO',
      ),
    ).toBe(true);
  });

  it('enforces .safetensors whitelist, cross-arch asset isolation, cycle detection, and ignores loose detached draft blocks', () => {
    const base = buildPresetWorkspaceAst('break_dimension_cinema_lighting');

    // Non-.safetensors pickle/ckpt LoRA blocked
    const unsafeExtAst: ScratchWorkspaceAst = {
      ...base,
      blocks: {
        ...base.blocks,
        lora_1: {
          ...base.blocks.lora_1!,
          params: {
            ...base.blocks.lora_1!.params,
            loraName: 'krea2/malicious_weights.ckpt',
          },
        },
      },
    };
    expect(compileWorkspaceAst(unsafeExtAst).ok).toBe(false);

    // Cross-arch Illustrious LoRA path inside Krea 2 workflow blocked even if block.arch is 'universal'
    const crossPathAst: ScratchWorkspaceAst = {
      ...base,
      blocks: {
        ...base.blocks,
        lora_1: {
          ...base.blocks.lora_1!,
          arch: 'universal',
          params: {
            ...base.blocks.lora_1!.params,
            loraName: 'illustrious/delicate_brush_v2.safetensors',
          },
        },
      },
    };
    const crossRes = compileWorkspaceAst(crossPathAst);
    expect(crossRes.ok).toBe(false);
    expect(crossRes.diagnostics.some((d) => d.code === 'E_ARCH_SLOT_MISMATCH')).toBe(true);

    // Stack cycle detected cleanly without infinite loop
    const cyclicAst: ScratchWorkspaceAst = {
      ...base,
      blocks: {
        ...base.blocks,
        vae_1: {
          ...base.blocks.vae_1!,
          nextId: 'sampler_1',
        },
      },
    };
    const cyclicPre = validateAstGuardrails(cyclicAst);
    expect(cyclicPre.hasBlockError).toBe(true);
    expect(cyclicPre.topology.hasStackCycle).toBe(true);

    // Detached draft block with unsafe parameters does NOT block the clean main rootHatId chain
    const detachedDraftBlock: ScratchBlockNode = {
      id: 'draft_broken_vae',
      kind: 'vae_unified_codec',
      category: 'vae',
      arch: 'illustrious',
      params: {
        mode: 'decode_tiled',
        tileSize: 256,
        overlap: 48,
      },
      inputs: {},
    };
    const withDetachedAst: ScratchWorkspaceAst = {
      ...base,
      blocks: {
        ...base.blocks,
        draft_broken_vae: detachedDraftBlock,
      },
      detachedRootIds: ['draft_broken_vae'],
    };
    const cleanWithDetached = compileWorkspaceAst(withDetachedAst);
    expect(cleanWithDetached.ok).toBe(true);
  });
});
