import React from 'react';

import { HARDWARE_TIER_PRESETS, type HardwareTierId, type ModelArch } from '../../shared/index.js';
import { formatFriendlyModelLabel } from '../store/index.js';
import { CreativeBlockControls } from './CreativeBlockControls.js';
import { ParamHint } from './LearningMode.js';
import { UiIcon } from './UiIcons.js';
import type { RenderControlsArgs } from './block-control-types.js';

const SAMPLE_LORA_SUGGESTIONS: Readonly<Record<ModelArch, readonly string[]>> = {
  flux: [],
  krea2: [
    'krea2_cinema_anamorphic_v1.safetensors',
    'krea2_kodak_skin_detail_v2.safetensors',
    'krea2_twilight_volumetric.safetensors',
  ],
  illustrious: [
    'illustrious_delicate_brush_v2.safetensors',
    'illustrious_painterly_sky_v1.safetensors',
    'illustrious_soft_rimlight.safetensors',
  ],
  universal: [
    'krea2_cinema_anamorphic_v1.safetensors',
    'illustrious_delicate_brush_v2.safetensors',
  ],
};

export function renderModelControls({
  block,
  effectiveArch,
  currentTier,
  onUpdateParam,
  onSwitchTier,
  localLoras,
  localModels,
  installedCustomNodes,
  onOpenLoraDrawer,
  onOpenEnvModelsDrawer,
  onOpenCustomNodesDrawer,
}: RenderControlsArgs): React.ReactElement | null {
  switch (block.kind) {
    case 'hat_workflow_entry': {
      const seedVal = Number(block.params.seed ?? 849201442);
      const tierOrder: readonly HardwareTierId[] = ['safe_720p', 'balanced_864p', 'high_1080p'];
      return (
        <div className="cs-ctrl-grid">
          <div className="cs-tier-inline-group">
            {tierOrder.map((tierId) => {
              const info = HARDWARE_TIER_PRESETS[tierId];
              const shortLabel =
                tierId === 'safe_720p'
                  ? '保底 720p'
                  : tierId === 'balanced_864p'
                    ? '中档 864p'
                    : '高档 1080p';
              return (
                <button
                  key={tierId}
                  type="button"
                  title={info.estimatedHintZh}
                  className={`cs-well-btn ${currentTier === tierId ? 'cs-well-btn--active' : ''}`}
                  onClick={() => onSwitchTier(tierId)}
                >
                  {shortLabel}
                </button>
              );
            })}
          </div>
          <div className="cs-ctrl-row">
            <label className="cs-ctrl-label">
              <span className="cs-ctrl-label-row">
                随机种子 Seed
                <ParamHint kind={block.kind} param="seed" />
              </span>
              <input
                id={`cs-${block.id}-seed`}
                name={`cs-${block.id}-seed`}
                type="number"
                className="cs-well-input cs-mono"
                value={seedVal}
                onChange={(e) => onUpdateParam(block.id, 'seed', Number(e.target.value) || 0)}
              />
            </label>
            <button
              type="button"
              className="cs-well-btn"
              onClick={() => {
                const nextSeed = Math.floor(100_000_000 + Math.random() * 899_999_999);
                onUpdateParam(block.id, 'seed', nextSeed);
              }}
            >
              <UiIcon name="dice" size={13} />
              <span>换新 Seed</span>
            </button>
          </div>
        </div>
      );
    }

    case 'model_flux_loader':
    case 'reference_character_lock':
    case 'regional_multi_subject':
    case 'image_instruction_edit':
    case 'video_motion_i2v': {
      return <CreativeBlockControls {...{block,onUpdateParam,localModels,installedCustomNodes}}/>;
    }

    case 'model_krea2_loader': {
      const unetVal = String(block.params.unetName ?? '');
      const clipVal = String(block.params.clipName ?? '');
      const vaeVal = String(block.params.vaeName ?? '');
      const isGgufSelected =
        unetVal.trim().toLowerCase().endsWith('.gguf') ||
        clipVal.trim().toLowerCase().endsWith('.gguf');
      const ggufNodeMissing =
        isGgufSelected &&
        installedCustomNodes !== undefined &&
        installedCustomNodes.length > 0 &&
        !installedCustomNodes.some(
          (n) => n.nodeId === 'comfyui_gguf' && n.state === 'installed_enabled',
        );
      const unetSuggestions = [
        ...new Set([
          ...(localModels?.unetModels ?? []),
          'krea2_turbo_fp8_scaled.safetensors',
          'krea2_turbo_nvfp4.safetensors',
          'krea2_turbo_q4_k_m.gguf',
          'qwen_image_fp8_e4m3fn.safetensors',
          'qwen_image_edit_2509_fp8_e4m3fn.safetensors',
          'Qwen_Image_Edit-Q4_K_M.gguf',
        ]),
      ];
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span className="cs-friendly-model-row">
                <span>多模态主底座</span>
                <span className="cs-friendly-model-chip">
                  {formatFriendlyModelLabel(unetVal)}
                </span>
              </span>
              <input
                id={`cs-${block.id}-unetName`}
                name={`cs-${block.id}-unetName`}
                type="text"
                list={`cs-unet-list-${block.id}`}
                className="cs-well-input cs-mono"
                value={unetVal}
                onChange={(e) => onUpdateParam(block.id, 'unetName', e.target.value)}
              />
              <datalist id={`cs-unet-list-${block.id}`}>
                {unetSuggestions.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            </label>
            {onOpenEnvModelsDrawer && (
              <button
                type="button"
                className="cs-lora-block-search-btn"
                title="打开精选底座库（Krea 2 NVFP4/GGUF/FP8、Qwen-Image 等）"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenEnvModelsDrawer();
                }}
              >
                <UiIcon name="download" size={13} />
                <span>精选底座</span>
              </button>
            )}
          </div>
          {isGgufSelected && (
            <div className="cs-gguf-inline-bar">
              <span className="cs-gguf-inline-tag">
                <UiIcon name="shield" size={11} />
                <span>GGUF 低显存量化推理 · 自动校验魔数头</span>
              </span>
              {ggufNodeMissing && onOpenCustomNodesDrawer && (
                <button
                  type="button"
                  className="cs-well-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenCustomNodesDrawer();
                  }}
                >
                  <UiIcon name="puzzle" size={11} />
                  <span>启用 GGUF 扩展</span>
                </button>
              )}
            </div>
          )}
          <div
            className="cs-paired-subline"
            title={`CLIP: ${clipVal} | VAE: ${vaeVal}`}
          >
            <span>配套组件：Qwen3-VL 编码器</span>
            <span>·</span>
            <span>Qwen 统一 VAE</span>
          </div>
        </div>
      );
    }

    case 'model_illustrious_loader': {
      const ckptVal = String(block.params.ckptName ?? '');
      const ckptSuggestions = [
        ...new Set([
          ...(localModels?.checkpoints ?? []),
          'Illustrious-XL-v2.0.safetensors',
          'NoobAI-XL-v1.1.safetensors',
          'Animagine-XL-4.0-Opt.safetensors',
          'Juggernaut-XL-v11.safetensors',
          'RealVisXL_V5.0_fp16.safetensors',
          'LEOSAM_HelloWorldXL_v7.0.safetensors',
          'DreamShaperXL_Lightning.safetensors',
          'illustrious_xl_v11.safetensors',
        ]),
      ];
      const vaeSuggestions = [
        ...new Set([
          ...(localModels?.vaeModels ?? []),
          'sdxl_vae_fp16fix.safetensors',
        ]),
      ];
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span className="cs-friendly-model-row">
                <span>SDXL 主底座</span>
                <span className="cs-friendly-model-chip">
                  {formatFriendlyModelLabel(ckptVal)}
                </span>
              </span>
              <input
                id={`cs-${block.id}-ckptName`}
                name={`cs-${block.id}-ckptName`}
                type="text"
                list={`cs-ckpt-list-${block.id}`}
                className="cs-well-input cs-mono"
                value={ckptVal}
                onChange={(e) => onUpdateParam(block.id, 'ckptName', e.target.value)}
              />
              <datalist id={`cs-ckpt-list-${block.id}`}>
                {ckptSuggestions.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            </label>
            {onOpenEnvModelsDrawer && (
              <button
                type="button"
                className="cs-lora-block-search-btn"
                title="打开精选底座库（二次元、写实人像、东方国风、闪电原画等）"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenEnvModelsDrawer();
                }}
              >
                <UiIcon name="download" size={13} />
                <span>精选底座</span>
              </button>
            )}
          </div>
          <label className="cs-ctrl-label cs-ctrl-label--full">
            <span>外挂 VAE（可选，留空则使用底座自带）</span>
            <input
              id={`cs-${block.id}-externalVaeName`}
              name={`cs-${block.id}-externalVaeName`}
              type="text"
              list={`cs-vae-list-${block.id}`}
              className="cs-well-input cs-mono"
              placeholder="默认内置 VAE（可填 sdxl_vae_fp16fix.safetensors）"
              value={String(block.params.externalVaeName ?? '')}
              onChange={(e) => onUpdateParam(block.id, 'externalVaeName', e.target.value)}
            />
            <datalist id={`cs-vae-list-${block.id}`}>
              {vaeSuggestions.map((item) => (
                <option key={item} value={item} />
              ))}
            </datalist>
          </label>
        </div>
      );
    }

    case 'lora_stack_item': {
      const loraName = String(block.params.loraName ?? '');
      const strengthModel = Number(block.params.strengthModel ?? 0.75);
      const autoInject = block.params.autoInjectTriggers !== false;
      const triggerWords = Array.isArray(block.params.triggerWords)
        ? block.params.triggerWords.map(String).filter(Boolean)
        : [];
      const suggestions = [
        ...new Set([...localLoras, ...SAMPLE_LORA_SUGGESTIONS[block.arch]]),
      ];
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>LoRA 资产 (.safetensors)</span>
              <input
                id={`cs-${block.id}-loraName`}
                name={`cs-${block.id}-loraName`}
                type="text"
                className="cs-well-input cs-mono"
                list={`lora-list-${block.id}`}
                placeholder="空置待选 · 可输入或点击右侧多源搜 LoRA"
                value={loraName}
                onChange={(e) => onUpdateParam(block.id, 'loraName', e.target.value)}
              />
              <datalist id={`lora-list-${block.id}`}>
                {suggestions.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span className="cs-ctrl-label-row">
                权重 {strengthModel.toFixed(2)}
                <ParamHint kind={block.kind} param="strengthModel" />
              </span>
              <input
                id={`cs-${block.id}-strengthModel`}
                name={`cs-${block.id}-strengthModel`}
                type="range"
                min={0}
                max={1.5}
                step={0.05}
                className="cs-well-range"
                value={strengthModel}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  onUpdateParam(block.id, 'strengthModel', v);
                  onUpdateParam(block.id, 'strengthClip', v);
                }}
              />
            </label>
          </div>
          {triggerWords.length > 0 && (
            <div className="cs-inline-note cs-mono">
              触发词：{triggerWords.join(', ')}
            </div>
          )}
          <div className="cs-ctrl-row">
            <label className="cs-well-check">
              <input
                id={`cs-${block.id}-autoInjectTriggers`}
                name={`cs-${block.id}-autoInjectTriggers`}
                type="checkbox"
                checked={autoInject}
                onChange={(e) => onUpdateParam(block.id, 'autoInjectTriggers', e.target.checked)}
              />
              <span>自动前置注入 LoRA 触发词</span>
            </label>
            {onOpenLoraDrawer && (
              <button
                type="button"
                className="cs-lora-block-search-btn"
                data-action="block-open-lora-drawer"
                onClick={() => onOpenLoraDrawer(effectiveArch)}
              >
                <UiIcon name="search" size={12} />
                多源搜 LoRA
              </button>
            )}
          </div>
        </div>
      );
    }

    default:
      return null;
  }
}
