import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  COMFY_SCRATCH_BASE_CSS,
  ComfyScratchWorkbench,
  StudioStore,
  buildScratchBlockPath,
  buildTopSpecularPath,
  formatCollapsedBlockSummary,
  formatFriendlyModelLabel,
  getActiveChainIds,
  getBlockInteriorInsets,
  getBlockShapeVariant,
  isWeightedTag,
  isWorkspaceSmartCompact,
  toggleTagWeight,
} from '../src/client/index.js';
import { MODULE_THEME_PALETTE, buildPresetWorkspaceAst } from '../src/shared/index.js';

describe('T004: React modern Scratch SVG canvas, store, magnetic snap & dual presets', () => {
  it('generates interlocking SVG paths for hat, stack, and terminal blocks', () => {
    expect(getBlockShapeVariant('hat_workflow_entry')).toBe('hat');
    expect(getBlockShapeVariant('vae_unified_codec')).toBe('stack');
    expect(getBlockShapeVariant('image_output_stage')).toBe('terminal');

    const hatPath = buildScratchBlockPath({ width: 420, height: 112, variant: 'hat' });
    const stackPath = buildScratchBlockPath({ width: 420, height: 112, variant: 'stack' });
    const termPath = buildScratchBlockPath({ width: 420, height: 96, variant: 'terminal' });

    // Hat has crown bezier C and bottom tab at x=20..48
    expect(hatPath).toContain('C ');
    expect(hatPath).toContain('L 48 ');
    expect(hatPath).toContain('L 20 ');

    // Standard stack has both top concave notch (20->25->43->48) and bottom protruding tab
    expect(stackPath).toContain('L 20 1 L 25 7 L 43 7 L 48 1');
    expect(stackPath).toContain('L 43 111 L 25 111');

    // Terminal has top notch and flat bottom (no bottom tab at y=95)
    expect(termPath).toContain('L 20 1 L 25 7 L 43 7 L 48 1');
    expect(termPath).not.toContain('L 43 95');

    expect(buildTopSpecularPath(420, 'hat')).toContain('C ');
    expect(buildTopSpecularPath(420, 'stack')).toContain('L 25 8');
    expect(getBlockInteriorInsets('hat').paddingTop).toBeGreaterThan(
      getBlockInteriorInsets('stack').paddingTop,
    );
  });

  it('enforces DSH theme dark selector, 7 module colors, and corner-shape: round on every pill/circle', () => {
    expect(COMFY_SCRATCH_BASE_CSS).toContain('body[data-ds-dark-theme] .cs-studio-root');
    expect(COMFY_SCRATCH_BASE_CSS).toContain('@container (min-width: 780px)');
    expect(COMFY_SCRATCH_BASE_CSS).toContain('@keyframes cs-reject-shake');

    for (const spec of Object.values(MODULE_THEME_PALETTE)) {
      expect(COMFY_SCRATCH_BASE_CSS).toContain(spec.lightFill);
      expect(COMFY_SCRATCH_BASE_CSS).toContain(spec.darkFill);
    }

    // Verify every CSS rule block containing border-radius: 999px or 50% pairs with corner-shape: round
    const ruleBlocks = COMFY_SCRATCH_BASE_CSS.split('}');
    for (const block of ruleBlocks) {
      if (/border-radius:\s*(999px|50%)/.test(block)) {
        expect(block).toContain('corner-shape: round');
      }
    }
  });

  it('rejects cross-architecture stacking and incompatible emerald VAE socket bindings with shake feedback', () => {
    const store = new StudioStore({ transport: {} });
    expect(store.getSnapshot().compiled.arch).toBe('krea2');
    const beforeIds = getActiveChainIds(store.getSnapshot().workspace);

    // 1. Attempting to snap an Illustrious LoRA into a Krea 2 chain must fail & trigger reject feedback
    const crossArchRes = store.addBlockAfter('lora_stack_item', 'model_1', {
      arch: 'illustrious',
      params: { loraName: 'illustrious_delicate_brush_v2.safetensors' },
    });
    expect(crossArchRes.ok).toBe(false);
    if (!crossArchRes.ok) {
      expect(crossArchRes.check.ruleCode).toBe('E_ARCH_SLOT_MISMATCH');
    }
    expect(getActiveChainIds(store.getSnapshot().workspace)).toEqual(beforeIds);
    expect(store.getSnapshot().rejectedFeedback?.ruleCode).toBe('E_ARCH_SLOT_MISMATCH');

    // 2. Attempting to bind a non-VAE block (prompt_pos_1 -> CONDITIONING_TEXT) to emerald VAE socket must fail
    const badVaeBind = store.bindPort('prompt_pos_1', 'vae_1', 'vae_in');
    expect(badVaeBind.ok).toBe(false);
    if (!badVaeBind.ok) {
      expect(badVaeBind.check.ruleCode).toBe('E_SLOT_TYPE_MISMATCH');
    }
    expect(store.getSnapshot().rejectedFeedback?.targetBlockId).toBe('vae_1');
    expect(store.getSnapshot().rejectedFeedback?.targetPortId).toBe('vae_in');
    expect(store.getSnapshot().rejectedFeedback?.shakingBlockId).toBe('prompt_pos_1');

    // 3. Attempting to stack beneath terminal output_1 must fail
    const beneathTerminal = store.addBlockAfter('image_pixel_upscale', 'output_1');
    expect(beneathTerminal.ok).toBe(false);

    // 4. Compatible Krea 2 LoRA insertion & VAE port rebind succeed cleanly
    const okLora = store.addBlockAfter('lora_stack_item', 'model_1', {
      arch: 'krea2',
      params: { loraName: 'krea2_cinema_anamorphic_v1.safetensors' },
    });
    expect(okLora.ok).toBe(true);
    expect(store.getSnapshot().compiled.ok).toBe(true);

    const okVaeBind = store.bindPort('model_1', 'vae_1', 'vae_in');
    expect(okVaeBind.ok).toBe(true);

    store.dispose();
  });

  it('supports dual quick presets with non-intrusive Undo toast, 3-tier safety presets, and undo/redo stack', () => {
    const store = new StudioStore({ transport: {} });

    // Edit prompt so workspace becomes dirty before switching preset
    store.updateBlockParam('prompt_pos_1', 'text', 'Custom twilight neon alleyway');
    expect(store.getSnapshot().pastCount).toBe(1);
    expect(store.getSnapshot().dirtyFromPreset).toBe(true);

    // Switch to Illustrious anime wallpaper preset
    store.applyQuickPreset('delicate_brush_anime_wallpaper');
    const afterAnime = store.getSnapshot();
    expect(afterAnime.compiled.ok).toBe(true);
    expect(afterAnime.compiled.arch).toBe('illustrious');
    expect(afterAnime.activePresetId).toBe('delicate_brush_anime_wallpaper');
    expect(afterAnime.focusPromptBlockId).toBe('prompt_pos_1');
    expect(afterAnime.undoToast?.canUndo).toBe(true);
    expect(afterAnime.workspace.blocks.upscale_1?.kind).toBe('image_pixel_upscale');

    // Undo restores user's custom Krea 2 prompt verbatim
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot().compiled.arch).toBe('krea2');
    expect(store.getSnapshot().workspace.blocks.prompt_pos_1?.params.text).toBe(
      'Custom twilight neon alleyway',
    );
    expect(store.getSnapshot().futureCount).toBe(1);

    // Redo switches back to Illustrious preset
    expect(store.redo()).toBe(true);
    expect(store.getSnapshot().compiled.arch).toBe('illustrious');

    // Switch back to Krea 2 and cycle all 3 hardware safety tiers
    store.applyQuickPreset('break_dimension_cinema_lighting');
    store.setHardwareTier('safe_720p');
    const safeSnap = store.getSnapshot();
    expect(safeSnap.compiled.ok).toBe(true);
    expect(safeSnap.compiled.tier).toBe('safe_720p');
    expect(safeSnap.workspace.blocks.latent_1?.params.width).toBe(1280);
    expect(safeSnap.workspace.blocks.latent_1?.params.height).toBe(720);
    // Safe tier auto-inserts pure pixel upscale with zero second KSampler
    expect(
      Object.values(safeSnap.workspace.blocks).some((b) => b.kind === 'image_pixel_upscale'),
    ).toBe(true);

    store.setHardwareTier('high_1080p');
    const highSnap = store.getSnapshot();
    expect(highSnap.compiled.ok).toBe(true);
    expect(highSnap.compiled.tier).toBe('high_1080p');
    expect(highSnap.workspace.blocks.latent_1?.params.width).toBe(1920);
    expect(highSnap.workspace.blocks.latent_1?.params.height).toBe(1080);

    // VAE tileSize/overlap remain strictly locked at 512/64 even if updateBlockParam is attempted
    store.updateBlockParam('vae_1', 'tileSize', 256);
    store.updateBlockParam('vae_1', 'overlap', 48);
    expect(store.getSnapshot().workspace.blocks.vae_1?.params.tileSize).toBe(512);
    expect(store.getSnapshot().workspace.blocks.vae_1?.params.overlap).toBe(64);

    store.dispose();
  });

  it('surfaces inline RX 9070 XT guardrail BLOCK/WARN and repairs BLOCK diagnostics in one click', () => {
    const store = new StudioStore({ transport: {} });

    // Under default balanced_864p, adding second-pass expert sampler (even mid-chain) triggers BLOCK red line 2a
    const res = store.addBlockAfter('sampler_second_pass_expert', 'prompt_pos_1');
    expect(res.ok).toBe(true);
    expect(store.getSnapshot().compiled.ok).toBe(false);
    expect(
      store
        .getSnapshot()
        .compiled.diagnostics.some((d) => d.code === 'E_RX9070_IMPLICIT_SECOND_SAMPLER'),
    ).toBe(true);

    // One-click fix detaches the offending expert sampler, restores clean compilation, AND rebinds vae_1.latent_in -> sampler_1
    store.fixGuardrails();
    expect(store.getSnapshot().compiled.ok).toBe(true);
    expect(store.getSnapshot().workspace.detachedRootIds.length).toBeGreaterThanOrEqual(1);
    expect(store.getSnapshot().workspace.blocks.vae_1?.inputs.latent_in).toBe('sampler_1');

    // Under high_1080p, second-pass expert sampler is permitted with explicit WARN (25~32 s/it)
    store.setHardwareTier('high_1080p');
    const detachedId = store.getSnapshot().workspace.detachedRootIds[0]!;
    const moveRes = store.moveBlockAfter(detachedId, 'sampler_1');
    expect(moveRes.ok).toBe(true);
    expect(store.getSnapshot().compiled.ok).toBe(true);
    expect(
      store
        .getSnapshot()
        .compiled.diagnostics.some(
          (d) => d.code === 'W_RX9070_SECOND_KSAMPLER_SLOW' && d.severity === 'WARN',
        ),
    ).toBe(true);

    store.dispose();
  });

  it('toggles Danbooru tag weights and renders both right-dock and main-wide workbench HTML cleanly', () => {
    expect(isWeightedTag('1girl')).toBe(false);
    expect(toggleTagWeight('1girl')).toBe('(1girl:1.15)');
    expect(isWeightedTag('(1girl:1.15)')).toBe(true);
    expect(toggleTagWeight('(1girl:1.15)')).toBe('1girl');

    const kreaStore = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('break_dimension_cinema_lighting'),
      transport: {},
    });
    const wideHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store: kreaStore }),
    );
    expect(wideHtml).toContain('cs-block-svg-frame');
    expect(wideHtml).toContain('data-action="toggle-compute-menu"');
    expect(wideHtml).toContain('data-action="toggle-smart-compact"');
    expect(wideHtml).toContain('打破次元壁·电影实拍光影');
    expect(wideHtml).toContain('细腻笔触·二次元壁纸');
    expect(wideHtml).toContain('先审积木再跑');
    expect(wideHtml).toContain('自动直出');
    expect(wideHtml).toContain('Krea 2 Turbo 三件套底座');
    expect(wideHtml).toContain('Krea 2 Turbo (FP8)');
    expect(wideHtml).toContain('cs-typed-socket--vae');

    // Smart Compact View folds plumbing blocks while keeping Positive Prompt open & showing summary pills
    expect(isWorkspaceSmartCompact(kreaStore.getSnapshot().workspace)).toBe(false);
    kreaStore.toggleSmartCompactView();
    expect(isWorkspaceSmartCompact(kreaStore.getSnapshot().workspace)).toBe(true);
    expect(kreaStore.getSnapshot().workspace.blocks.prompt_pos_1?.collapsed).toBeFalsy();
    expect(kreaStore.getSnapshot().workspace.blocks.model_1?.collapsed).toBe(true);
    expect(formatFriendlyModelLabel('Illustrious-XL-v2.0.safetensors')).toBe('Illustrious XL v2.0');
    expect(
      formatCollapsedBlockSummary(
        kreaStore.getSnapshot().workspace.blocks.vae_1!,
        'krea2',
        'balanced_864p',
      ),
    ).toBe('Tiled 512/64');
    const compactHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'main-wide', store: kreaStore }),
    );
    expect(compactHtml).toContain('cs-block-summary-pill');
    expect(compactHtml).toContain('展开全部');

    const animeStore = new StudioStore({
      initialWorkspace: buildPresetWorkspaceAst('delicate_brush_anime_wallpaper'),
      transport: {},
    });
    const dockHtml = renderToStaticMarkup(
      React.createElement(ComfyScratchWorkbench, { mode: 'right-dock', store: animeStore }),
    );
    expect(dockHtml).toContain('data-cs-mode="right-dock"');
    expect(dockHtml).toContain('cs-tag-editor');
    expect(dockHtml).toContain('masterpiece');
    expect(dockHtml).toContain('零第二 KSampler');

    kreaStore.dispose();
    animeStore.dispose();
  });
});
