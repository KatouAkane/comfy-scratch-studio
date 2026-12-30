import React, { useState } from 'react';
import {
  QUICK_STYLE_PRESETS,
  type QuickStylePresetId,
} from '../../shared/index.js';
import type { StudioStore } from '../store/index.js';
import { stripEmoji, stripLeadingEmoji } from './display-copy.js';
import { UiIcon } from './UiIcons.js';

export type StudioSnapshot = ReturnType<StudioStore['getSnapshot']>;

export const QUICK_PRESET_ORDER: readonly QuickStylePresetId[] = [
  'break_dimension_cinema_lighting',
  'delicate_brush_anime_wallpaper',
  'style_wash_low_denoise',
  'minimax_h3_anime_slider_high',
  'minimax_h3_anime_slider_low',
];

function presetArchBadgeLabel(presetId: QuickStylePresetId, arch: 'krea2' | 'illustrious' | 'flux'): string {
  if (presetId === 'style_wash_low_denoise') return 'Illustrious 洗画风';
  if (presetId === 'minimax_h3_anime_slider_high') return 'MiniMax H3 >=16GB';
  if (presetId === 'minimax_h3_anime_slider_low') return 'MiniMax H3 <16GB';
  return arch === 'krea2' ? 'Krea 2 写实' : arch === 'flux' ? 'FLUX.1' : 'Illustrious 二次元';
}

export interface TemplateLibraryPanelProps {
  readonly store: StudioStore;
  readonly snapshot: StudioSnapshot;
  readonly onBackToStudio: () => void;
}

/**
 * Dedicated full-area Template Library view (replaces the always-open 13-card `.cs-preset-strip`,
 * eliminating BUG-1 canvas compression and relocating "导出 .csrecipe.json" out of the card grid for BUG-2).
 */
export function TemplateLibraryPanel({
  store,
  snapshot,
  onBackToStudio,
}: TemplateLibraryPanelProps): React.ReactElement {
  const [saveFormOpen, setSaveFormOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftSummary, setDraftSummary] = useState('');
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const handleSave = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const title = draftTitle.trim();
    if (!title) {
      setSaveError('请输入自定义模板名称');
      return;
    }
    setBusy(true);
    setSaveError(null);
    const res = await store.saveCurrentAsCustomPreset({
      labelZh: title,
      ...(draftSummary.trim() ? { summaryZh: draftSummary.trim() } : {}),
    });
    setBusy(false);
    if (!res.ok) {
      setSaveError(res.error ?? '保存失败，请重试');
      return;
    }
    setSaveFormOpen(false);
    setDraftTitle('');
    setDraftSummary('');
  };

  return (
    <section className="cs-tpl-page" data-view="template-library" aria-label="模板库">
      <header className="cs-tpl-head">
        <div className="cs-tpl-head-left">
          <h2 className="cs-tpl-title">
            <UiIcon name="layers" size={15} />
            <span>模板库</span>
          </h2>
          <span className="cs-tpl-sub">
            内置防崩预设与个人自定义风格模板（应用后自动回到工坊）
          </span>
        </div>
        <div className="cs-tpl-actions">
          <button
            type="button"
            className="cs-toolbar-btn"
            data-action="export-csrecipe"
            title="导出当前画布为通用 .csrecipe.json 配方文件"
            onClick={() => void store.recipe()}
          >
            <UiIcon name="download" size={12} />
            <span>导出 .csrecipe.json</span>
          </button>
          <button
            type="button"
            className="cs-toolbar-btn"
            data-action="open-workflow-doctor"
            onClick={() => store.openWorkflowDoctorDrawer()}
          >
            <UiIcon name="upload" size={12} />
            <span>导入工作流 (.png / .json)</span>
          </button>
          <button
            type="button"
            className="cs-toolbar-btn cs-toolbar-btn--active"
            data-action="open-save-preset-page"
            onClick={() => {
              setSaveError(null);
              setSaveFormOpen((v) => !v);
            }}
          >
            <UiIcon name="plus" size={12} />
            <span>存为自定义模板</span>
          </button>
          <button
            type="button"
            className="cs-toolbar-btn"
            data-action="back-to-studio"
            onClick={onBackToStudio}
          >
            <span>← 返回工坊</span>
          </button>
        </div>
      </header>

      {saveFormOpen && (
        <form className="cs-tpl-save-bar" onSubmit={(e) => void handleSave(e)}>
          <input
            type="text"
            className="cs-preset-save-input"
            placeholder="自定义模板名称（如：复古胶片人像）"
            maxLength={48}
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            disabled={busy}
          />
          <input
            type="text"
            className="cs-preset-save-input"
            placeholder="一句话简介（可选）"
            maxLength={120}
            value={draftSummary}
            onChange={(e) => setDraftSummary(e.target.value)}
            disabled={busy}
          />
          <button type="submit" className="cs-preset-save-btn cs-preset-save-btn--primary" disabled={busy}>
            {busy ? '保存中…' : '保存模板'}
          </button>
          <button type="button" className="cs-preset-save-btn" onClick={() => setSaveFormOpen(false)} disabled={busy}>
            取消
          </button>
          {saveError && <div className="cs-preset-save-error">{saveError}</div>}
        </form>
      )}

      <div className="cs-tpl-scroll">
        <div className="cs-tpl-section-title">精选内置预设</div>
        <div className="cs-tpl-grid">
          {QUICK_PRESET_ORDER.map((presetId) => {
            const meta = QUICK_STYLE_PRESETS[presetId];
            const active = snapshot.activePresetId === presetId;
            return (
              <button
                key={presetId}
                type="button"
                data-preset-card={presetId}
                className={`cs-preset-card cs-preset-card--${meta.arch} ${active ? 'cs-preset-card--active' : ''}`}
                onClick={() => {
                  store.applyQuickPreset(presetId);
                  onBackToStudio();
                }}
              >
                <div className="cs-preset-card-top">
                  <strong className="cs-preset-card-title">{stripLeadingEmoji(meta.labelZh)}</strong>
                  <span className={`cs-arch-pill cs-arch-pill--${meta.arch}`}>
                    {presetArchBadgeLabel(presetId, meta.arch)}
                  </span>
                </div>
                <div className="cs-preset-card-desc">{stripEmoji(meta.summaryZh)}</div>
              </button>
            );
          })}
        </div>

        <div className="cs-tpl-section-title">
          我的自定义模板（{snapshot.customPresets.length}）
        </div>
        {snapshot.customPresets.length === 0 ? (
          <div className="cs-tpl-empty">
            暂无自定义模板。点右上角「存为自定义模板」，可把当前整条积木链与参数保存为一键预设。
          </div>
        ) : (
          <div className="cs-tpl-grid">
            {snapshot.customPresets.map((custom) => {
              const active = snapshot.activePresetId === custom.presetId;
              return (
                <div key={custom.presetId} className="cs-preset-card-wrap">
                  <button
                    type="button"
                    data-preset-card={custom.presetId}
                    className={`cs-preset-card cs-preset-card--${custom.arch} ${active ? 'cs-preset-card--active' : ''}`}
                    onClick={() => {
                      store.applyCustomPreset(custom.presetId);
                      onBackToStudio();
                    }}
                  >
                    <div className="cs-preset-card-top cs-preset-card-top--custom">
                      <strong className="cs-preset-card-title">{custom.labelZh}</strong>
                      <span className="cs-preset-card-badges">
                        <span className="cs-preset-custom-pill">★ 自定义</span>
                        <span className={`cs-arch-pill cs-arch-pill--${custom.arch}`}>
                          {custom.arch === 'krea2' ? 'Krea 2' : 'Illustrious'}
                        </span>
                      </span>
                    </div>
                    <div className="cs-preset-card-desc">{stripEmoji(custom.summaryZh)}</div>
                  </button>
                  <button
                    type="button"
                    data-delete-preset={custom.presetId}
                    className="cs-preset-delete-btn"
                    aria-label={`删除自定义模板 ${custom.labelZh}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void store.deleteCustomPreset(custom.presetId);
                    }}
                  >
                    <UiIcon name="close" size={10} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
