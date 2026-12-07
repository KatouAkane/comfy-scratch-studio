/**
 * v0.2.3 Wave 2B styles: beginner learning mode, ghost slots, bilingual Danbooru capsules,
 * batch/gallery single-image refine, trending LoRA feed and manual environment paths.
 * - Dark mode uses the sole authoritative selector `body[data-ds-dark-theme]`
 * - Every `999px` / `50%` radius pairs with `corner-shape: round`
 */
export const COMFY_SCRATCH_WAVE2B_CSS = `
/* ---------------- Wave 2B · 萌新学习模式开关 ---------------- */
.cs-learn-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px 0 10px;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-surface-card);
  color: var(--cs-text-secondary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.cs-learn-toggle:hover {
  background: var(--cs-surface-hover);
  color: var(--cs-text-primary);
}

.cs-learn-toggle--on {
  border-color: rgba(234, 179, 8, 0.6);
  background: rgba(254, 243, 199, 0.75);
  color: #854d0e;
}

body[data-ds-dark-theme] .cs-learn-toggle--on {
  border-color: rgba(250, 204, 21, 0.5);
  background: rgba(113, 63, 18, 0.45);
  color: #fde68a;
}

.cs-learn-toggle-switch {
  position: relative;
  display: inline-block;
  width: 24px;
  height: 14px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-border-strong);
  transition: background-color 0.15s ease;
}

.cs-learn-toggle--on .cs-learn-toggle-switch {
  background: #eab308;
}

.cs-learn-toggle-knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  corner-shape: round;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.3);
  transition: transform 0.15s ease;
}

.cs-learn-toggle--on .cs-learn-toggle-knob {
  transform: translateX(10px);
}

/* ---------------- Wave 2B · 积木口语化外号与百科卡 ---------------- */
.cs-learn-nickname {
  display: inline-block;
  margin-right: 6px;
  padding: 0 7px;
  border-radius: 999px;
  corner-shape: round;
  background: rgba(255, 255, 255, 0.92);
  color: #1f2937;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1.6;
  vertical-align: 1px;
  white-space: nowrap;
}

body[data-ds-dark-theme] .cs-learn-nickname {
  background: rgba(15, 23, 42, 0.72);
  color: #fef3c7;
}

.cs-learn-strip {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-learn-role-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 5px 6px 5px 9px;
  border-radius: 7px;
  background: rgba(0, 0, 0, 0.2);
  border: 1px dashed rgba(255, 255, 255, 0.36);
}

.cs-learn-role {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: rgba(255, 255, 255, 0.96);
}

.cs-learn-help-btn {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 1px solid rgba(255, 255, 255, 0.5);
  border-radius: 50%;
  corner-shape: round;
  background: rgba(255, 255, 255, 0.16);
  color: #ffffff;
  cursor: pointer;
}

.cs-learn-help-btn:hover,
.cs-learn-help-btn--open {
  background: rgba(255, 255, 255, 0.92);
  color: #1f2937;
}

.cs-learn-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.95);
  color: #1f2937;
  box-shadow: 0 6px 16px rgba(15, 23, 42, 0.18);
  font-size: 11.5px;
  line-height: 1.55;
}

body[data-ds-dark-theme] .cs-learn-card {
  background: rgba(17, 20, 28, 0.94);
  color: #e5e7eb;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5);
}

.cs-learn-card-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  color: #92400e;
}

body[data-ds-dark-theme] .cs-learn-card-head {
  color: #fcd34d;
}

.cs-learn-card-head strong {
  font-size: 12.5px;
}

.cs-learn-card-official {
  font-size: 10.5px;
  font-weight: 500;
  color: #6b7280;
}

body[data-ds-dark-theme] .cs-learn-card-official {
  color: #9ca3af;
}

.cs-learn-card-analogy {
  margin: 0;
  padding-left: 8px;
  border-left: 3px solid #fbbf24;
  font-style: italic;
}

.cs-learn-param-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
}

.cs-learn-param-row {
  display: grid;
  grid-template-columns: minmax(64px, 26%) minmax(0, 1fr);
  gap: 8px;
}

.cs-learn-param-row dt {
  font-weight: 700;
  color: #374151;
}

body[data-ds-dark-theme] .cs-learn-param-row dt {
  color: #f3f4f6;
}

.cs-learn-param-row dd {
  margin: 0;
}

.cs-learn-tips {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.cs-learn-tips li {
  display: flex;
  align-items: flex-start;
  gap: 5px;
}

.cs-learn-tips li .cs-ui-icon {
  flex: 0 0 auto;
  margin-top: 3px;
  color: #d97706;
}

/* ---------------- Wave 2B · 参数 ? 轻量提示 ---------------- */
.cs-param-hint-wrap {
  position: relative;
  display: inline-flex;
}

.cs-param-hint {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.55);
  border-radius: 50%;
  corner-shape: round;
  background: rgba(255, 255, 255, 0.14);
  color: #ffffff;
  cursor: help;
}

.cs-param-hint--open,
.cs-param-hint:hover {
  background: #ffffff;
  color: #1f2937;
}

.cs-param-hint-bubble {
  position: fixed;
  z-index: 2147483000;
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: max-content;
  max-width: 240px;
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(17, 24, 39, 0.96);
  color: #f9fafb;
  box-shadow: 0 6px 16px rgba(15, 23, 42, 0.3);
  font-size: 11px;
  font-weight: 400;
  line-height: 1.5;
  white-space: normal;
  text-align: left;
}

.cs-param-hint-bubble strong {
  color: #fde68a;
  font-size: 11.5px;
}

/* ---------------- Wave 2B · 待接插槽虚影（Ghost Slots） ---------------- */
.cs-typed-socket--ghost {
  border: 1.5px dashed rgba(255, 255, 255, 0.7);
  background: rgba(255, 255, 255, 0.1);
  animation: cs-ghost-breathe 2.4s ease-in-out infinite;
}

.cs-typed-socket--ghost .cs-socket-placeholder {
  opacity: 0.95;
  font-style: normal;
  font-weight: 600;
}

@keyframes cs-ghost-breathe {
  0%, 100% { box-shadow: 0 0 0 0 rgba(255, 255, 255, 0); }
  50% { box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.22); }
}

.cs-ghost-slot-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 6px;
  max-width: 560px;
}

.cs-ghost-slot {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px 9px 12px;
  border: 1.5px dashed var(--cs-border-strong);
  border-radius: 10px;
  background: repeating-linear-gradient(
    -45deg,
    transparent 0 8px,
    var(--cs-surface-hover) 8px 16px
  );
  color: var(--cs-text-secondary);
}

.cs-ghost-slot--required {
  border-color: rgba(217, 119, 6, 0.65);
  animation: cs-ghost-breathe-amber 2.4s ease-in-out infinite;
}

body[data-ds-dark-theme] .cs-ghost-slot--required {
  border-color: rgba(251, 191, 36, 0.6);
}

@keyframes cs-ghost-breathe-amber {
  0%, 100% { box-shadow: 0 0 0 0 rgba(217, 119, 6, 0); }
  50% { box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.16); }
}

.cs-ghost-slot-icon {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--cs-surface-card);
  border: 1px solid var(--cs-border-subtle);
  color: var(--cs-text-secondary);
}

.cs-ghost-slot--required .cs-ghost-slot-icon {
  color: #b45309;
}

body[data-ds-dark-theme] .cs-ghost-slot--required .cs-ghost-slot-icon {
  color: #fbbf24;
}

.cs-ghost-slot-text {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  font-size: 11.5px;
  line-height: 1.45;
}

.cs-ghost-slot-text strong {
  color: var(--cs-text-primary);
  font-size: 12.5px;
}

.cs-ghost-slot-add {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--cs-border-strong);
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-ghost-slot-add:hover {
  border-color: var(--cs-accent-primary);
  color: var(--cs-accent-primary);
}

@media (prefers-reduced-motion: reduce) {
  .cs-typed-socket--ghost,
  .cs-ghost-slot--required {
    animation: none;
  }
}

/* ---------------- Wave 2B · Danbooru 中英双语胶囊与联想 ---------------- */
.cs-tag-editor {
  position: relative;
}

.cs-tag-chip {
  flex: 0 1 auto;
  max-width: 100%;
  min-width: 0;
}

.cs-tag-chip-btn {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cs-tag-chip-en,
.cs-tag-chip-zh {
  white-space: nowrap;
}

.cs-tag-chip-en {
  font-weight: 600;
}

.cs-tag-chip-zh {
  font-size: 10.5px;
  font-weight: 500;
  opacity: 0.82;
}

.cs-tag-chip-weight {
  font-size: 10px;
  font-weight: 700;
  color: #fde68a;
}

.cs-tag-chip--raw-zh {
  border-style: dashed;
  border-color: rgba(254, 202, 202, 0.9);
}

.cs-tag-chip-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  align-self: stretch;
}

.cs-tag-suggest {
  position: absolute;
  z-index: 45;
  left: 0;
  right: 0;
  top: calc(100% - 18px);
  max-height: 248px;
  margin: 0;
  padding: 4px;
  overflow-y: auto;
  list-style: none;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 9px;
  background: var(--cs-surface-elevated);
  box-shadow: var(--cs-shadow-panel);
  color: var(--cs-text-primary);
}

.cs-tag-suggest-item {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 12px;
  cursor: pointer;
}

.cs-tag-suggest-item--active {
  background: var(--cs-surface-hover);
  outline: 1px solid var(--cs-border-subtle);
}

.cs-tag-suggest-zh {
  flex: 0 0 auto;
  font-weight: 700;
}

.cs-tag-suggest-en {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--cs-text-secondary);
  font-size: 11.5px;
}

.cs-tag-suggest-cat {
  flex: 0 0 auto;
  margin-left: auto;
  padding: 0 6px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-surface-muted);
  color: var(--cs-text-tertiary);
  font-size: 10px;
  line-height: 1.7;
}

/* ---------------- Wave 2B · 批量 / 画廊单图局部精修 ---------------- */
.cs-sweep-cell-ops {
  flex-wrap: wrap;
  justify-content: flex-end;
}

.cs-sweep-cell-btn--refine {
  border-color: rgba(147, 51, 234, 0.45);
  color: #7e22ce;
}

body[data-ds-dark-theme] .cs-sweep-cell-btn--refine {
  color: #d8b4fe;
}

.cs-inpaint-refine-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0 14px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid rgba(147, 51, 234, 0.32);
  background: rgba(243, 232, 255, 0.7);
  color: #581c87;
  font-size: 12px;
  line-height: 1.5;
}

body[data-ds-dark-theme] .cs-inpaint-refine-banner {
  border-color: rgba(192, 132, 252, 0.4);
  background: rgba(59, 7, 100, 0.4);
  color: #e9d5ff;
}

.cs-inpaint-refine-banner .cs-ui-icon {
  flex: 0 0 auto;
  margin-top: 2px;
}

.cs-inpaint-refine-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.cs-inpaint-intent-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin: 0 14px;
}

.cs-inpaint-intent-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--cs-text-secondary);
}

.cs-inpaint-intent-chip {
  height: 26px;
  padding: 0 11px;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.cs-inpaint-intent-chip--active {
  border-color: var(--cs-accent-primary);
  background: rgba(59, 91, 219, 0.12);
  color: var(--cs-accent-primary);
}

.cs-inpaint-intent-hint {
  flex: 1 1 200px;
  min-width: 0;
  font-size: 11px;
  color: var(--cs-text-tertiary);
}

/* ---------------- Wave 2B · 热门角色 / 画风速递 ---------------- */
.cs-lora-trending-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-lora-trending-head {
  flex-wrap: wrap;
  gap: 8px;
}

.cs-lora-trending-tabs {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-surface-muted);
}

.cs-lora-trending-tab {
  height: 24px;
  padding: 0 11px;
  border: 0;
  border-radius: 999px;
  corner-shape: round;
  background: transparent;
  color: var(--cs-text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-lora-trending-tab--active {
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.14);
}

.cs-lora-trending-refresh {
  margin-left: auto;
}

.cs-lora-trending-meta,
.cs-lora-trending-empty {
  font-size: 11px;
  color: var(--cs-text-tertiary);
}

.cs-lora-trending-empty {
  padding: 14px 10px;
  border: 1px dashed var(--cs-border-subtle);
  border-radius: 8px;
  text-align: center;
}

.cs-lora-trending-proxy,
.cs-lora-trending-error {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  border-radius: 7px;
  font-size: 11.5px;
}

.cs-lora-trending-proxy {
  background: rgba(254, 243, 199, 0.7);
  color: #92400e;
}

body[data-ds-dark-theme] .cs-lora-trending-proxy {
  background: rgba(120, 53, 15, 0.4);
  color: #fde68a;
}

.cs-lora-trending-error {
  background: rgba(254, 226, 226, 0.75);
  color: #991b1b;
}

body[data-ds-dark-theme] .cs-lora-trending-error {
  background: rgba(127, 29, 29, 0.4);
  color: #fecaca;
}

.cs-lora-trending-strip {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(168px, 186px);
  gap: 10px;
  padding-bottom: 6px;
  overflow-x: auto;
  scroll-snap-type: x proximity;
}

.cs-lora-trend-card {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 10px;
  background: var(--cs-surface-card);
  overflow: hidden;
  scroll-snap-align: start;
}

.cs-lora-trend-card--warn {
  border-color: rgba(217, 119, 6, 0.5);
}

.cs-lora-trend-card .cs-lora-cover {
  width: 100%;
  height: 112px;
  aspect-ratio: auto;
  border-radius: 0;
}

.cs-lora-trend-card .cs-lora-ext-tag {
  display: none;
}

.cs-lora-trend-rank {
  position: absolute;
  z-index: 3;
  top: 6px;
  right: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border-radius: 999px;
  corner-shape: round;
  background: rgba(15, 23, 42, 0.78);
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
}

.cs-lora-trend-info {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px;
}

.cs-lora-trend-title {
  margin: 0;
  font-size: 12px;
  font-weight: 700;
  color: var(--cs-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cs-lora-trend-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.cs-lora-trend-triggers {
  font-size: 10.5px;
  color: var(--cs-text-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cs-lora-trend-confirm {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 26px;
  border: 1px solid var(--cs-accent-primary);
  border-radius: 7px;
  background: transparent;
  color: var(--cs-accent-primary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-lora-trend-confirm:hover:not(:disabled) {
  background: rgba(59, 91, 219, 0.1);
}

.cs-lora-trend-confirm:disabled {
  border-color: var(--cs-border-subtle);
  color: var(--cs-text-tertiary);
  cursor: default;
}

/* ---------------- Wave 2B · 环境抽屉手动路径直改 ---------------- */
.cs-env-manual-card {
  margin-top: 12px;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 10px;
  background: var(--cs-surface-card);
  overflow: hidden;
}

.cs-env-manual-toggle {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  width: 100%;
  padding: 10px 12px;
  border: 0;
  background: transparent;
  color: var(--cs-text-primary);
  text-align: left;
  cursor: pointer;
}

.cs-env-manual-toggle:hover {
  background: var(--cs-surface-hover);
}

.cs-env-manual-title {
  font-size: 12.5px;
  font-weight: 700;
}

.cs-env-manual-sub {
  flex: 1 1 160px;
  min-width: 0;
  font-size: 11px;
  color: var(--cs-text-tertiary);
}

.cs-env-manual-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 4px 12px 12px;
  border-top: 1px solid var(--cs-border-subtle);
}

.cs-env-manual-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 6px;
}

.cs-env-manual-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--cs-text-primary);
}

.cs-env-manual-field .cs-env-input {
  width: 100%;
  min-width: 0;
}

.cs-env-manual-hint {
  font-size: 10.5px;
  color: var(--cs-text-tertiary);
}

.cs-env-manual-check {
  color: var(--cs-text-secondary);
  font-size: 12px;
}

.cs-env-manual-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.cs-env-manual-secondary {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 7px;
  background: var(--cs-surface-elevated);
  color: var(--cs-text-secondary);
  font-size: 12px;
  cursor: pointer;
}

/* ---------------- Wave 2B · 460px 窄右栏适配 ---------------- */
@container (max-width: 560px) {
  .cs-learn-toggle {
    padding: 0 7px;
  }

  .cs-learn-toggle-label {
    display: none;
  }

  .cs-run-group {
    min-width: 0;
    flex: 0 1 auto;
  }

  .cs-run-btn--blocked {
    min-width: 0;
    white-space: nowrap;
  }

  .cs-run-blocked-count {
    display: none;
  }

  .cs-learn-param-row {
    grid-template-columns: minmax(0, 1fr);
    gap: 0;
  }

  .cs-ghost-slot {
    flex-wrap: wrap;
  }

  .cs-ghost-slot-text {
    flex-basis: calc(100% - 40px);
  }

  .cs-ghost-slot-add {
    margin-left: 36px;
  }

  .cs-lora-trending-strip {
    grid-auto-columns: minmax(150px, 160px);
  }

  .cs-lora-trend-card .cs-lora-cover {
    height: 96px;
  }

  .cs-inpaint-refine-banner,
  .cs-inpaint-intent-row {
    margin: 0 10px;
  }
}

/* ---------------- T021-A · 内置脱敏设置标签页 ---------------- */
.cs-settings-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.cs-settings-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 10px;
  background: var(--cs-surface-card);
}

.cs-settings-card-head {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--cs-text-primary);
  padding-bottom: 6px;
  border-bottom: 1px solid var(--cs-border-subtle);
}

.cs-settings-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.cs-settings-secret-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding-top: 6px;
}

.cs-settings-secret-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.cs-settings-secret-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--cs-border-subtle);
}

.cs-settings-secret-pill--ok {
  color: var(--cs-state-ok);
  border-color: rgba(5, 150, 105, 0.32);
  background: rgba(5, 150, 105, 0.1);
}

.cs-settings-secret-pill--pending {
  color: var(--cs-accent-primary);
  border-color: rgba(59, 91, 219, 0.32);
  background: rgba(59, 91, 219, 0.1);
}

.cs-settings-secret-pill--clear {
  color: var(--cs-state-error);
  border-color: rgba(220, 38, 38, 0.32);
  background: rgba(220, 38, 38, 0.1);
}

.cs-settings-secret-pill--empty {
  color: var(--cs-text-tertiary);
  background: var(--cs-surface-elevated);
}

.cs-settings-secret-controls {
  display: flex;
  align-items: center;
  gap: 6px;
}

.cs-settings-secret-controls .cs-env-input {
  flex: 1 1 auto;
  min-width: 0;
}

.cs-settings-clear-btn {
  flex: 0 0 auto;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 7px;
  background: var(--cs-surface-elevated);
  color: var(--cs-text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-settings-clear-btn:hover:not(:disabled) {
  border-color: rgba(220, 38, 38, 0.4);
  color: var(--cs-state-error);
}

.cs-settings-clear-btn--armed {
  border-color: rgba(220, 38, 38, 0.45);
  background: rgba(220, 38, 38, 0.1);
  color: var(--cs-state-error);
}

.cs-settings-clear-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.cs-settings-footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 2px;
}

.cs-settings-saved-hint {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--cs-state-ok);
}

@container (max-width: 560px) {
  .cs-settings-grid-2 {
    grid-template-columns: minmax(0, 1fr);
  }
}

@container (max-width: 520px) {
  .cs-drawer-tabs--five {
    flex-wrap: wrap;
    gap: 4px;
    padding: 6px 8px;
  }

  .cs-drawer-tabs--five .cs-drawer-tab {
    flex: 0 1 auto;
    padding: 5px 8px;
    font-size: 11px;
    overflow: visible;
    text-overflow: clip;
  }
}
`;
