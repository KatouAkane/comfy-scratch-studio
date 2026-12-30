import { describe, expect, it } from 'vitest';
import {
  BLOCK_CATALOG,
  buildPresetWorkspaceAst,
  canStackBlocks,
  checkPortCompatibility,
  HARDWARE_TIER_PRESETS,
  KREA2_LOCKED_CFG,
  MODULE_THEME_PALETTE,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  SLOT_GLYPH_MAP,
  validateWorkspaceSlotConnections,
  type BlockKind,
  type BlockModuleCategory,
  type BlockPortSpec,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../src/shared/index.js';

describe('src/shared frozen contracts & unified slot rules', () => {
  it('defines all 23 frozen BlockKinds and all 7 module categories with emerald VAE_UNIFIED', () => {
    const expectedKinds: BlockKind[] = [
      'model_flux_loader',
      'reference_character_lock',
      'regional_multi_subject',
      'image_instruction_edit',
      'video_motion_i2v',
      'hat_workflow_entry',
      'macro_custom_group',
      'macro_quick_preset',
      'model_krea2_loader',
      'model_illustrious_loader',
      'lora_stack_item',
      'prompt_positive',
      'prompt_negative',
      'controlnet_guidance',
      'latent_canvas_size',
      'sampler_single_pass',
      'sampler_second_pass_expert',
      'vae_unified_codec',
      'image_load_inpaint_mask',
      'image_load_img2img',
      'detailer_face_refine',
      'image_pixel_upscale',
      'image_output_stage',
    ];
    expect(Object.keys(BLOCK_CATALOG).sort()).toEqual(expectedKinds.sort());

    const expectedCategories: BlockModuleCategory[] = [
      'preset_hat',
      'model',
      'lora',
      'conditioning',
      'sampler',
      'vae',
      'image_io',
    ];
    expect(Object.keys(MODULE_THEME_PALETTE).sort()).toEqual(expectedCategories.sort());

    // Unified Emerald VAE invariant across palette, glyph, and every VAE port in BLOCK_CATALOG
    expect(MODULE_THEME_PALETTE.vae.lightFill).toBe('#059669');
    expect(MODULE_THEME_PALETTE.vae.darkBorder).toBe('#34D399');
    expect(MODULE_THEME_PALETTE.vae.primarySlotType).toBe('VAE_UNIFIED');
    expect(SLOT_GLYPH_MAP.VAE_UNIFIED).toBe('⬡');

    const vaePorts = Object.values(BLOCK_CATALOG)
      .flatMap((entry) => entry.ports)
      .filter((port) => port.portId.includes('vae'));
    expect(vaePorts.length).toBeGreaterThanOrEqual(4);
    for (const port of vaePorts) {
      expect(port.slotType).toBe('VAE_UNIFIED');
    }
  });

  it('locks RX 9070 XT 16G hardware tier presets to tile 512/64, single-pass safe/balanced, and Krea2 cfg=1.0', () => {
    for (const tier of Object.values(HARDWARE_TIER_PRESETS)) {
      expect(tier.krea2.vaeTileSize).toBe(RX9070XT_LOCKED_VAE_TILE_SIZE);
      expect(tier.krea2.vaeTileOverlap).toBe(RX9070XT_LOCKED_VAE_OVERLAP);
      expect(tier.krea2.cfg).toBe(KREA2_LOCKED_CFG);
      expect(tier.krea2.steps).toBe(12);
      expect(tier.illustrious.vaeTileSize).toBe(512);
      expect(tier.illustrious.vaeTileOverlap).toBe(64);
    }

    expect(HARDWARE_TIER_PRESETS.safe_720p.singlePassEnforced).toBe(true);
    expect(HARDWARE_TIER_PRESETS.safe_720p.krea2.defaultPixelUpscale).toBe(true);
    expect(HARDWARE_TIER_PRESETS.balanced_864p.singlePassEnforced).toBe(true);
    expect(HARDWARE_TIER_PRESETS.high_1080p.allowExpertSecondSamplerWithWarn).toBe(true);
  });

  it('builds valid, zero-diagnostic workspaces for both built-in quick presets without second KSampler', () => {
    const cinemaAst = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    expect(cinemaAst.gateMode).toBe('review_first');
    expect(validateWorkspaceSlotConnections(cinemaAst)).toEqual([]);

    const cinemaBlocks = Object.values(cinemaAst.blocks);
    expect(cinemaBlocks.some((b) => b.kind === 'sampler_second_pass_expert')).toBe(false);
    const cinemaVae = cinemaBlocks.find((b) => b.kind === 'vae_unified_codec');
    expect(cinemaVae?.params.tileSize).toBe(512);
    expect(cinemaVae?.params.overlap).toBe(64);

    const animeAst = buildPresetWorkspaceAst('delicate_brush_anime_wallpaper');
    expect(animeAst.gateMode).toBe('review_first');
    expect(validateWorkspaceSlotConnections(animeAst)).toEqual([]);

    const animeBlocks = Object.values(animeAst.blocks);
    expect(animeBlocks.some((b) => b.kind === 'sampler_second_pass_expert')).toBe(false);
    expect(animeBlocks.some((b) => b.kind === 'image_pixel_upscale')).toBe(true);
  });

  it('rejects slot type mismatches (IMAGE_PIXELS -> VAE_UNIFIED) and Krea2/Illustrious cross-architecture mixing', () => {
    const imageOut: BlockPortSpec = {
      portId: 'image_out',
      labelZh: '像素图像',
      direction: 'output',
      slotType: 'IMAGE_PIXELS',
      acceptedArch: ['universal'],
      required: true,
    };
    const vaeIn = BLOCK_CATALOG.vae_unified_codec.ports.find((p) => p.portId === 'vae_in')!;

    const badSlot = checkPortCompatibility(imageOut, 'universal', vaeIn, 'krea2');
    expect(badSlot.compatible).toBe(false);
    expect(badSlot.ruleCode).toBe('E_SLOT_TYPE_MISMATCH');

    const illustriousModelOut = BLOCK_CATALOG.model_illustrious_loader.ports.find((p) => p.portId === 'model_out')!;
    const loraModelIn = BLOCK_CATALOG.lora_stack_item.ports.find((p) => p.portId === 'model_in')!;

    const crossArch = checkPortCompatibility(illustriousModelOut, 'illustrious', loraModelIn, 'krea2');
    expect(crossArch.compatible).toBe(false);
    expect(crossArch.ruleCode).toBe('E_ARCH_SLOT_MISMATCH');

    const kreaBlock: ScratchBlockNode = {
      id: 'm1',
      kind: 'model_krea2_loader',
      category: 'model',
      arch: 'krea2',
      params: {},
      inputs: {},
    };
    const illuLoraBlock: ScratchBlockNode = {
      id: 'l1',
      kind: 'lora_stack_item',
      category: 'lora',
      arch: 'illustrious',
      params: {},
      inputs: {},
    };
    const badStack = canStackBlocks(kreaBlock, illuLoraBlock, 'krea2');
    expect(badStack.compatible).toBe(false);
    expect(badStack.ruleCode).toBe('E_ARCH_SLOT_MISMATCH');

    // Workspace-level diagnostic catches cross-arch LoRA embedded in Krea 2 chain
    const baseAst = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
    const taintedAst: ScratchWorkspaceAst = {
      ...baseAst,
      blocks: {
        ...baseAst.blocks,
        lora_1: {
          ...baseAst.blocks.lora_1!,
          arch: 'illustrious',
        },
      },
    };
    const diagnostics = validateWorkspaceSlotConnections(taintedAst);
    expect(diagnostics.some((d) => d.code === 'E_ARCH_SLOT_MISMATCH' && d.severity === 'BLOCK')).toBe(true);
  });
});
