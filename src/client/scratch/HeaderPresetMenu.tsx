import React, { useState } from 'react';
import { QUICK_STYLE_PRESETS } from '../../shared/index.js';
import { stripEmoji, stripLeadingEmoji } from './display-copy.js';
import { QUICK_PRESET_ORDER, type StudioSnapshot } from './TemplateLibraryPanel.js';
import { UiIcon } from './UiIcons.js';
import type { WorkbenchHeaderBarProps } from './WorkbenchHeaderBar.js';

function getActivePresetLabel(snapshot: StudioSnapshot): string {
  const pid = snapshot.activePresetId;
  if (pid && pid in QUICK_STYLE_PRESETS) {
    return stripLeadingEmoji(QUICK_STYLE_PRESETS[pid as keyof typeof QUICK_STYLE_PRESETS].labelZh);
  }
  const custom = snapshot.customPresets.find((c) => c.presetId === pid);
  if (custom) return `★ ${custom.labelZh}`;
  return '自定义工作流';
}

export function HeaderPresetMenu({ store, snapshot, onSelectPrimaryTab }:
  Pick<WorkbenchHeaderBarProps, 'store' | 'snapshot' | 'onSelectPrimaryTab'>) {
  const [presetMenuOpen, setPresetMenuOpen] = useState(false);
  const [saveInlineOpen, setSaveInlineOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [saveBusy, setSaveBusy] = useState(false);

  const presetLabel = getActivePresetLabel(snapshot);
  const handleSaveInline = async (e: React.FormEvent) => {
    e.preventDefault();
    const t = draftTitle.trim();
    if (!t) return;
    setSaveBusy(true);
    const res = await store.saveCurrentAsCustomPreset({ labelZh: t });
    setSaveBusy(false);
    if (res.ok) {
      setDraftTitle('');
      setSaveInlineOpen(false);
      setPresetMenuOpen(false);
    }
  };

  return (
    <details
      className="cs-preset-dropdown"
      open={presetMenuOpen}
      onToggle={(e) => setPresetMenuOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="cs-pill cs-pill--action cs-preset-pill-summary" title={presetLabel + ' · 切换预设或保存自定义模板'}>
        <UiIcon name="sparkle" size={11} />
        <span className="cs-preset-pill-name">{presetLabel}</span>
        <UiIcon name="chevron-down" size={10} />
      </summary>
      <div className="cs-preset-popover" role="menu" aria-label="快捷预设列表">
        <div className="cs-preset-pop-head">
          <span>快速切换预设</span>
          <button
            type="button"
            className="cs-simple-link"
            onClick={() => {
              setPresetMenuOpen(false);
              if (snapshot.env.open) store.closeEnvDrawer();
              onSelectPrimaryTab('templates');
            }}
          >
            打开完整模板库 →
          </button>
        </div>
        <div className="cs-preset-pop-list">
          {QUICK_PRESET_ORDER.map((presetId) => {
            const meta = QUICK_STYLE_PRESETS[presetId];
            const active = snapshot.activePresetId === presetId;
            return (
              <button
                key={presetId}
                type="button"
                data-preset-card={presetId}
                className={`cs-preset-pop-item ${active ? 'cs-preset-pop-item--active' : ''}`}
                onClick={() => {
                  store.applyQuickPreset(presetId);
                  setPresetMenuOpen(false);
                }}
              >
                <strong>{stripLeadingEmoji(meta.labelZh)}</strong>
                <span>{stripEmoji(meta.summaryZh)}</span>
              </button>
            );
          })}
          {snapshot.customPresets.map((custom) => {
            const active = snapshot.activePresetId === custom.presetId;
            return (
              <button
                key={custom.presetId}
                type="button"
                data-preset-card={custom.presetId}
                className={`cs-preset-pop-item ${active ? 'cs-preset-pop-item--active' : ''}`}
                onClick={() => {
                  store.applyCustomPreset(custom.presetId);
                  setPresetMenuOpen(false);
                }}
              >
                <strong>
                  {custom.labelZh} <span className="cs-preset-custom-pill">★ 自定义</span>
                </strong>
                <span>{stripEmoji(custom.summaryZh)}</span>
              </button>
            );
          })}
        </div>
        <div className="cs-preset-pop-foot">
          {!saveInlineOpen ? (
            <button
              type="button"
              data-action="open-save-preset"
              className="cs-toolbar-btn"
              onClick={() => setSaveInlineOpen(true)}
            >
              <UiIcon name="plus" size={11} />
              <span>存为自定义模板</span>
            </button>
          ) : (
            <form className="cs-preset-save-row" onSubmit={(e) => void handleSaveInline(e)}>
              <input
                type="text"
                className="cs-preset-save-input"
                placeholder="模板名称"
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                disabled={saveBusy}
              />
              <button type="submit" className="cs-preset-save-btn cs-preset-save-btn--primary" disabled={saveBusy}>
                保存
              </button>
            </form>
          )}
          <button
            type="button"
            className="cs-toolbar-btn"
            onClick={() => {
              setPresetMenuOpen(false);
              void store.recipe();
            }}
          >
            <UiIcon name="download" size={11} />
            <span>导出 .csrecipe.json</span>
          </button>
        </div>
      </div>
    </details>
  );
}
