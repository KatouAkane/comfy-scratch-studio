import React from 'react';
import {
  BLOCK_CATALOG,
  type BlockKind,
  type BlockModuleCategory,
  type BlockParamValue,
  type ModelArch,
} from '../../shared/index.js';
import { getArchBadgeText } from '../store/index.js';
import { SlotGlyphIcon, categoryToGlyphType } from './SlotGlyphIcon.js';

export interface PaletteTileSpec {
  readonly tileId: string;
  readonly kind: BlockKind;
  readonly category: BlockModuleCategory;
  readonly arch: ModelArch;
  readonly titleZh: string;
  readonly subtitleZh: string;
  readonly params?: Readonly<Record<string, BlockParamValue>>;
  readonly expertTag?: string;
}

export const MODULE_CATEGORY_ORDER: readonly BlockModuleCategory[] = [
  'preset_hat',
  'model',
  'lora',
  'conditioning',
  'sampler',
  'vae',
  'image_io',
];

export const PALETTE_TILES: readonly PaletteTileSpec[] = [
  {
    tileId: 'model_krea2',
    kind: 'model_krea2_loader',
    category: 'model',
    arch: 'krea2',
    titleZh: BLOCK_CATALOG.model_krea2_loader.titleZh,
    subtitleZh: 'UNet FP8 + Qwen3VL + ⬡ Qwen VAE',
  },
  {
    tileId: 'model_illustrious',
    kind: 'model_illustrious_loader',
    category: 'model',
    arch: 'illustrious',
    titleZh: BLOCK_CATALOG.model_illustrious_loader.titleZh,
    subtitleZh: 'SDXL 动漫主底座 + ⬡ 统一 VAE',
  },
  {
    tileId: 'lora_krea2',
    kind: 'lora_stack_item',
    category: 'lora',
    arch: 'krea2',
    titleZh: 'Krea 2 电影光影 LoRA',
    subtitleZh: '仅匹配 Krea 2 链路 · 自动注入触发词',
    params: {
      loraName: 'krea2_cinema_anamorphic_v1.safetensors',
      strengthModel: 0.7,
      strengthClip: 0.7,
      triggerWords: ['kodak 500t', 'cinematic rimlight'],
      autoInjectTriggers: true,
    },
  },
  {
    tileId: 'lora_illustrious',
    kind: 'lora_stack_item',
    category: 'lora',
    arch: 'illustrious',
    titleZh: 'Illustrious 细腻笔触 LoRA',
    subtitleZh: '仅匹配 Illustrious SDXL（跨架构拦截）',
    params: {
      loraName: 'illustrious_delicate_brush_v2.safetensors',
      strengthModel: 0.75,
      strengthClip: 0.75,
      triggerWords: ['painterly brushstrokes', 'soft rimlight'],
      autoInjectTriggers: true,
    },
  },
  {
    tileId: 'prompt_pos',
    kind: 'prompt_positive',
    category: 'conditioning',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.prompt_positive.titleZh,
    subtitleZh: '自动切换自然语言 / Danbooru 胶囊',
  },
  {
    tileId: 'prompt_neg',
    kind: 'prompt_negative',
    category: 'conditioning',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.prompt_negative.titleZh,
    subtitleZh: 'SDXL 负向防崩 · Krea 2 自动零化',
  },
  {
    tileId: 'controlnet_guidance',
    kind: 'controlnet_guidance',
    category: 'conditioning',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.controlnet_guidance.titleZh,
    subtitleZh: '免插件 Canny 线稿 + 可选骨骼姿态/景深锁定',
  },
  {
    tileId: 'latent_size',
    kind: 'latent_canvas_size',
    category: 'sampler',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.latent_canvas_size.titleZh,
    subtitleZh: '跟随三档安全分辨率',
  },
  {
    tileId: 'sampler_primary',
    kind: 'sampler_single_pass',
    category: 'sampler',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.sampler_single_pass.titleZh,
    subtitleZh: '单遍 KSampler（保底/中档推荐）',
  },
  {
    tileId: 'sampler_second_expert',
    kind: 'sampler_second_pass_expert',
    category: 'sampler',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.sampler_second_pass_expert.titleZh,
    subtitleZh: '仅高档允许（标黄 25~32 s/it 风险）',
    expertTag: '专家',
  },
  {
    tileId: 'vae_unified',
    kind: 'vae_unified_codec',
    category: 'vae',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.vae_unified_codec.titleZh,
    subtitleZh: '翡翠绿 ⬡ 统一槽口 · 锁死 512/64',
  },
  {
    tileId: 'inpaint_mask',
    kind: 'image_load_inpaint_mask',
    category: 'image_io',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.image_load_inpaint_mask.titleZh,
    subtitleZh: '带 ⬡ VAE 槽 · 大遮罩防 cfg>1 死锁',
  },
  {
    tileId: 'img2img_ref',
    kind: 'image_load_img2img',
    category: 'image_io',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.image_load_img2img.titleZh,
    subtitleZh: '垫图改画风/线稿上色 · 带 ⬡ VAE 编码槽',
  },
  {
    tileId: 'face_detailer',
    kind: 'detailer_face_refine',
    category: 'image_io',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.detailer_face_refine.titleZh,
    subtitleZh: '零采样超分锐化 (0死锁) / 高档原生 512 重绘',
  },
  {
    tileId: 'pixel_upscale',
    kind: 'image_pixel_upscale',
    category: 'image_io',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.image_pixel_upscale.titleZh,
    subtitleZh: '零第二 KSampler 纯像素高清放大',
  },
  {
    tileId: 'output_stage',
    kind: 'image_output_stage',
    category: 'image_io',
    arch: 'universal',
    titleZh: BLOCK_CATALOG.image_output_stage.titleZh,
    subtitleZh: '落盘 ComfyUI-Shared/output',
  },
];

export interface BlockPaletteProps {
  readonly activeCategory: BlockModuleCategory | 'all';
  readonly activeChainArch: ModelArch;
  readonly compact?: boolean;
  readonly onSelectCategory: (category: BlockModuleCategory | 'all') => void;
  readonly onStartDragTile: (tile: PaletteTileSpec, event: React.PointerEvent) => void;
  readonly onQuickInsertTile: (tile: PaletteTileSpec) => void;
  readonly onAddDraftTile: (tile: PaletteTileSpec) => void;
}

const PALETTE_CATEGORY_SHORT_LABEL: Readonly<Record<BlockModuleCategory, string>> = {
  preset_hat: '总控',
  model: '底座',
  lora: 'LoRA',
  conditioning: '提示词',
  sampler: '采样画幅',
  vae: '⬡ VAE',
  image_io: '图像输出',
};

function getCategorySwatch(category: BlockModuleCategory): string {
  switch (category) {
    case 'preset_hat':
      return 'var(--cs-mod-hat-fill)';
    case 'model':
      return 'var(--cs-mod-model-fill)';
    case 'lora':
      return 'var(--cs-mod-lora-fill)';
    case 'conditioning':
      return 'var(--cs-mod-cond-fill)';
    case 'sampler':
      return 'var(--cs-mod-sampler-fill)';
    case 'vae':
      return 'var(--cs-mod-vae-fill)';
    case 'image_io':
      return 'var(--cs-mod-image-fill)';
  }
}

export function BlockPalette({
  activeCategory,
  activeChainArch,
  compact = false,
  onSelectCategory,
  onStartDragTile,
  onQuickInsertTile,
  onAddDraftTile,
}: BlockPaletteProps): React.ReactElement {
  const visibleTiles =
    activeCategory === 'all'
      ? PALETTE_TILES
      : PALETTE_TILES.filter((tile) => tile.category === activeCategory);

  return (
    <aside
      className={`cs-palette ${compact ? 'cs-palette--compact' : ''}`}
      aria-label="七色模块积木箱"
    >
      <div className="cs-palette-head">
        <span className="cs-palette-title">积木模块箱</span>
        <span className={`cs-arch-pill cs-arch-pill--${activeChainArch}`}>
          {getArchBadgeText(activeChainArch)}
        </span>
      </div>

      {/* Seven-Color Unified Module Filter Chips */}
      <div className="cs-cat-tabs" role="tablist" aria-label="按 ComfyUI 模块筛选积木">
        <button
          type="button"
          role="tab"
          aria-selected={activeCategory === 'all'}
          className={`cs-cat-tab ${activeCategory === 'all' ? 'cs-cat-tab--active' : ''}`}
          onClick={() => onSelectCategory('all')}
        >
          全部
        </button>
        {MODULE_CATEGORY_ORDER.filter((cat) => cat !== 'preset_hat').map((cat) => {
          const active = activeCategory === cat;
          return (
            <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={active}
              data-palette-category={cat}
              className={`cs-cat-tab ${active ? 'cs-cat-tab--active' : ''} ${cat === 'vae' ? 'cs-cat-tab--vae' : ''}`}
              onClick={() => onSelectCategory(cat)}
            >
              <span
                className="cs-cat-dot"
                style={{ backgroundColor: getCategorySwatch(cat) }}
                aria-hidden="true"
              />
              <span>{PALETTE_CATEGORY_SHORT_LABEL[cat]}</span>
            </button>
          );
        })}
      </div>

      {/* Draggable Module Tiles */}
      <div className="cs-palette-list">
        {visibleTiles.map((tile) => {
          const archConflict =
            activeChainArch !== 'universal' &&
            tile.arch !== 'universal' &&
            tile.arch !== activeChainArch;

          return (
            <div
              key={tile.tileId}
              data-palette-tile={tile.tileId}
              data-tile-arch={tile.arch}
              data-tile-category={tile.category}
              className={`cs-palette-tile ${archConflict ? 'cs-palette-tile--arch-conflict' : ''}`}
              style={{ ['--cs-tile-accent' as string]: getCategorySwatch(tile.category) }}
              onPointerDown={(e) => {
                const target = e.target as HTMLElement | null;
                if (target?.closest('button')) return;
                onStartDragTile(tile, e);
              }}
            >
              <div className="cs-palette-tile-bar" aria-hidden="true" />
              <div className="cs-palette-tile-main">
                <div className="cs-palette-tile-top">
                  <span className="cs-palette-tile-glyph">
                    <SlotGlyphIcon slotType={categoryToGlyphType(tile.category)} size={13} />
                  </span>
                  <span className="cs-palette-tile-name">{tile.titleZh}</span>
                  {tile.expertTag && <span className="cs-mini-warn-tag">{tile.expertTag}</span>}
                </div>
                <div className="cs-palette-tile-sub">{tile.subtitleZh}</div>
                <div className="cs-palette-tile-meta">
                  <span className={`cs-arch-mini cs-arch-mini--${tile.arch}`}>
                    {tile.arch === 'krea2'
                      ? 'Krea 2'
                      : tile.arch === 'illustrious'
                        ? 'Illustrious'
                        : '通用'}
                  </span>
                  {archConflict && <span className="cs-conflict-hint">跨架构隔离</span>}
                </div>
              </div>
              <div className="cs-palette-tile-actions">
                <button
                  type="button"
                  className="cs-tile-action-btn"
                  title={archConflict ? '尝试跨架构拼接（将触发防呆拒绝）' : '快速拼接至主工作流'}
                  onClick={() => onQuickInsertTile(tile)}
                >
                  +
                </button>
                <button
                  type="button"
                  className="cs-tile-action-btn cs-tile-action-btn--ghost"
                  title="放入游离草稿区以便拖拽至指定槽口"
                  onClick={() => onAddDraftTile(tile)}
                >
                  草稿
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Unified Slot Legend */}
      <div className="cs-slot-legend">
        <div className="cs-slot-legend-title">统一槽口防呆图例</div>
        <div className="cs-slot-legend-grid">
          <span className="cs-legend-chip cs-legend-chip--vae">
            <SlotGlyphIcon slotType="VAE_UNIFIED" size={12} />
            <span>⬡ 翡翠绿统一 VAE</span>
          </span>
          <span className="cs-legend-chip">
            <SlotGlyphIcon slotType="MODEL_PIPE" size={12} />
            <span>◆ 模型流</span>
          </span>
          <span className="cs-legend-chip">
            <SlotGlyphIcon slotType="LORA_CHAIN" size={12} />
            <span>◈ LoRA 链</span>
          </span>
          <span className="cs-legend-chip">
            <SlotGlyphIcon slotType="LATENT_TENSOR" size={12} />
            <span>▣ 潜空间</span>
          </span>
          <span className="cs-legend-chip">
            <SlotGlyphIcon slotType="IMAGE_PIXELS" size={12} />
            <span>▲ 像素图</span>
          </span>
        </div>
      </div>
    </aside>
  );
}
