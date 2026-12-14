import { MODULE_THEME_PALETTE } from '../shared/index.js';
import { W6_CSS } from './styles-w6.js';
import { W7_CSS } from './styles-w7.js';
import { W4_CSS } from './styles-w4.js';
import { COMFY_SCRATCH_WAVE2B_CSS } from './styles-wave2b.js';

/**
 * Full scoped theme & Scratch SVG canvas CSS aligned with `docs/DESIGN_TOKENS.md`:
 * - Sole authoritative dark-mode selector: `body[data-ds-dark-theme]`
 * - All `--cs-*` surface/text/border tokens bridge from DSH `--dsw-alias-*`
 * - Every `border-radius: 999px` and `50%` pairs with `corner-shape: round`
 * - Adaptive `@container (min-width: 780px)` layout across right-dock and wide main slots
 */
export const COMFY_SCRATCH_BASE_CSS = `
.cs-studio-root,
.cs-studio-root *,
.cs-studio-root *::before,
.cs-studio-root *::after {
  box-sizing: border-box;
}

.cs-studio-root {
  --cs-bg-canvas: var(--dsw-alias-bg-base, #ffffff);
  --cs-bg-dotgrid: var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.11));
  --cs-surface-card: var(--dsw-alias-card-fill, #FAFAFA);
  --cs-surface-elevated: var(--dsw-alias-bg-layer-2, #ffffff);
  --cs-surface-muted: var(--dsw-alias-bg-layer-1, #f1f4f9);
  --cs-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06));
  --cs-border-subtle: var(--dsw-alias-border-l2, rgba(0,0,0,0.10));
  --cs-border-strong: var(--dsw-alias-border-l1, rgba(15, 23, 42, 0.18));
  --cs-text-primary: var(--dsw-alias-label-primary, #0f1115);
  --cs-text-secondary: var(--dsw-alias-label-secondary, #61666B);
  --cs-text-tertiary: var(--dsw-alias-label-tertiary, #7d838c);
  --cs-focus-ring: var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6));
  --cs-accent-primary: var(--dsw-alias-state-business-primary, #3b5bdb);
  --cs-state-error: var(--dsw-alias-state-error-primary, #dc2626);
  --cs-state-error-soft: var(--dsw-alias-state-error-secondary, #ef4444);
  --cs-state-warn: var(--dsw-alias-state-warn-primary, #d97706);
  --cs-state-ok: #059669;
  --cs-shadow-panel: var(--dsw-elevation-panel, 0 8px 24px rgba(15, 23, 42, 0.1));

  --cs-mod-hat-fill: ${MODULE_THEME_PALETTE.preset_hat.lightFill};
  --cs-mod-hat-border: ${MODULE_THEME_PALETTE.preset_hat.lightBorder};
  --cs-mod-model-fill: ${MODULE_THEME_PALETTE.model.lightFill};
  --cs-mod-model-border: ${MODULE_THEME_PALETTE.model.lightBorder};
  --cs-mod-lora-fill: ${MODULE_THEME_PALETTE.lora.lightFill};
  --cs-mod-lora-border: ${MODULE_THEME_PALETTE.lora.lightBorder};
  --cs-mod-cond-fill: ${MODULE_THEME_PALETTE.conditioning.lightFill};
  --cs-mod-cond-border: ${MODULE_THEME_PALETTE.conditioning.lightBorder};
  --cs-mod-sampler-fill: ${MODULE_THEME_PALETTE.sampler.lightFill};
  --cs-mod-sampler-border: ${MODULE_THEME_PALETTE.sampler.lightBorder};
  --cs-mod-vae-fill: ${MODULE_THEME_PALETTE.vae.lightFill};
  --cs-mod-vae-border: ${MODULE_THEME_PALETTE.vae.lightBorder};
  --cs-mod-image-fill: ${MODULE_THEME_PALETTE.image_io.lightFill};
  --cs-mod-image-border: ${MODULE_THEME_PALETTE.image_io.lightBorder};

  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  width: 100%;
  overflow: hidden;
  background-color: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  font-family: var(--dsw-font-family, "Segoe UI", system-ui, -apple-system, sans-serif);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: 1.45;
  color-scheme: light;
  container-type: inline-size;
}

body[data-ds-dark-theme] .cs-studio-root {
  --cs-bg-canvas: var(--dsw-alias-bg-base, rgb(21, 21, 23));
  --cs-bg-dotgrid: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  --cs-surface-card: var(--dsw-alias-card-fill, rgb(33, 33, 35));
  --cs-surface-elevated: var(--dsw-alias-bg-layer-2, rgb(44, 44, 46));
  --cs-surface-muted: var(--dsw-alias-bg-layer-1, rgb(36, 38, 46));
  --cs-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08));
  --cs-border-subtle: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  --cs-border-strong: var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.2));
  --cs-text-primary: var(--dsw-alias-label-primary, rgb(249, 250, 251));
  --cs-text-secondary: var(--dsw-alias-label-secondary, rgb(207, 211, 214));
  --cs-text-tertiary: var(--dsw-alias-label-tertiary, rgb(163, 169, 178));
  --cs-focus-ring: var(--dsw-focus-ring-color, #7aaaff);
  --cs-accent-primary: #638eff;
  --cs-state-error: #f87171;
  --cs-state-error-soft: #fb7185;
  --cs-state-warn: #fbbf24;
  --cs-state-ok: #34d399;
  --cs-shadow-panel: var(--dsw-elevation-panel, 0 10px 28px rgba(0, 0, 0, 0.45));

  --cs-mod-hat-fill: ${MODULE_THEME_PALETTE.preset_hat.darkFill};
  --cs-mod-hat-border: ${MODULE_THEME_PALETTE.preset_hat.darkBorder};
  --cs-mod-model-fill: ${MODULE_THEME_PALETTE.model.darkFill};
  --cs-mod-model-border: ${MODULE_THEME_PALETTE.model.darkBorder};
  --cs-mod-lora-fill: ${MODULE_THEME_PALETTE.lora.darkFill};
  --cs-mod-lora-border: ${MODULE_THEME_PALETTE.lora.darkBorder};
  --cs-mod-cond-fill: ${MODULE_THEME_PALETTE.conditioning.darkFill};
  --cs-mod-cond-border: ${MODULE_THEME_PALETTE.conditioning.darkBorder};
  --cs-mod-sampler-fill: ${MODULE_THEME_PALETTE.sampler.darkFill};
  --cs-mod-sampler-border: ${MODULE_THEME_PALETTE.sampler.darkBorder};
  --cs-mod-vae-fill: ${MODULE_THEME_PALETTE.vae.darkFill};
  --cs-mod-vae-border: ${MODULE_THEME_PALETTE.vae.darkBorder};
  --cs-mod-image-fill: ${MODULE_THEME_PALETTE.image_io.darkFill};
  --cs-mod-image-border: ${MODULE_THEME_PALETTE.image_io.darkBorder};
  color-scheme: dark;
}

.cs-mono {
  font-family: var(--ds-font-family-code, ui-monospace, "Cascadia Code", Consolas, monospace);
}

.cs-studio-root button:focus-visible,
.cs-studio-root input:focus-visible,
.cs-studio-root textarea:focus-visible,
.cs-studio-root select:focus-visible {
  outline: 2px solid var(--cs-focus-ring);
  outline-offset: 1px;
}

/* ---------------- 1. Global 44px Control Bar ---------------- */
.cs-header-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 10px;
  min-height: 44px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  flex-shrink: 0;
  z-index: 10;
}

.cs-header-left,
.cs-header-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
}

.cs-segmented {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-seg-btn {
  border: 0;
  background: transparent;
  color: var(--cs-text-secondary);
  font-size: 12px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: 999px;
  corner-shape: round;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition: background-color 120ms ease, color 120ms ease;
}

.cs-seg-btn:hover {
  color: var(--cs-text-primary);
}

.cs-seg-btn--active {
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.14);
}

.cs-lock-mini {
  font-size: 10px;
  opacity: 0.8;
}

.cs-tier-switcher {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px;
  border-radius: 8px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-tier-btn {
  border: 1px solid transparent;
  background: transparent;
  color: var(--cs-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}

.cs-tier-btn:hover {
  background: var(--cs-surface-hover);
  color: var(--cs-text-primary);
}

.cs-tier-btn--active {
  background: var(--cs-mod-hat-fill);
  border-color: var(--cs-mod-hat-border);
  color: #ffffff;
  font-weight: 600;
}

.cs-liberation-group {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-pill {
  border-radius: 999px;
  corner-shape: round;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  font-size: 11.5px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  white-space: nowrap;
}

.cs-pill--action {
  cursor: pointer;
  transition: border-color 120ms ease;
}

.cs-pill--action:hover {
  background: var(--cs-surface-hover);
  border-color: var(--cs-border-strong);
}

.cs-pill--idle-on {
  background: rgba(124, 58, 237, 0.16);
  border-color: var(--cs-mod-lora-border);
}

.cs-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--cs-text-tertiary);
  flex-shrink: 0;
}

.cs-dot--ready_idle {
  background: var(--cs-mod-vae-fill);
}

.cs-dot--executing,
.cs-dot--starting {
  background: var(--cs-mod-hat-fill);
}

.cs-dot--deadlocked,
.cs-dot--error {
  background: var(--cs-state-error);
}

.cs-vae-badge {
  border-radius: 999px;
  corner-shape: round;
  padding: 3px 9px;
  font-size: 11px;
  font-weight: 600;
  color: #ffffff;
  background: var(--cs-mod-vae-fill);
  border: 1px solid var(--cs-mod-vae-border);
  white-space: nowrap;
}

.cs-run-group,
.cs-window-actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.cs-run-btn {
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 5px 12px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: transform 100ms ease, filter 120ms ease;
}

.cs-run-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}

.cs-run-btn--ready {
  background: linear-gradient(135deg, #059669, #0284c7);
  color: #ffffff;
}

.cs-run-btn--warn {
  background: var(--cs-state-warn);
  color: #111827;
}

.cs-run-btn--blocked {
  background: var(--cs-state-error);
  color: #ffffff;
  border-color: rgba(255, 255, 255, 0.28);
}

.cs-icon-head-btn {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 7px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  font-size: 13px;
  cursor: pointer;
}

.cs-icon-head-btn:hover {
  background: var(--cs-surface-hover);
}

/* ---------------- 2. Dual Quick Style Preset Strip ---------------- */
.cs-preset-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(268px, 1fr));
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  flex-shrink: 0;
}

.cs-preset-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 9px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.cs-preset-card::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 4px;
}

.cs-preset-card--krea2::before {
  background: linear-gradient(180deg, #ea580c, #3b5bdb);
}

.cs-preset-card--illustrious::before {
  background: linear-gradient(180deg, #db2777, #7c3aed);
}

.cs-preset-card:hover {
  background: var(--cs-surface-hover);
  border-color: var(--cs-border-strong);
}

.cs-preset-card--active {
  border-color: var(--cs-accent-primary);
  box-shadow: 0 0 0 1px var(--cs-accent-primary), 0 4px 12px rgba(59, 91, 219, 0.12);
}

.cs-preset-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cs-preset-card-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--cs-text-primary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-preset-card-desc {
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-preset-card-wrap {
  position: relative;
  display: flex;
  min-width: 0;
}

.cs-preset-card-wrap > .cs-preset-card {
  width: 100%;
}

.cs-preset-card-top--custom {
  padding-right: 24px;
}

.cs-preset-card-badges {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.cs-preset-custom-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  background: rgba(234, 88, 12, 0.12);
  color: #c2410c;
  border: 1px solid rgba(234, 88, 12, 0.28);
  white-space: nowrap;
}

body[data-ds-dark-theme] .cs-preset-custom-pill {
  background: rgba(251, 146, 60, 0.16);
  color: #fdba74;
  border-color: rgba(251, 146, 60, 0.34);
}

.cs-preset-delete-btn {
  position: absolute;
  top: 7px;
  right: 7px;
  width: 20px;
  height: 20px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid rgba(100, 116, 139, 0.28);
  background: rgba(100, 116, 139, 0.1);
  color: var(--cs-text-secondary);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  opacity: 0.88;
  transition: opacity 120ms ease, background 120ms ease, color 120ms ease, border-color 120ms ease;
}

body[data-ds-dark-theme] .cs-preset-delete-btn {
  border-color: rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.06);
}

.cs-preset-card-wrap:hover .cs-preset-delete-btn,
.cs-preset-delete-btn:focus-visible {
  opacity: 1;
}

.cs-preset-delete-btn:hover {
  background: rgba(239, 68, 68, 0.14);
  border-color: rgba(239, 68, 68, 0.36);
  color: #dc2626;
}

body[data-ds-dark-theme] .cs-preset-delete-btn:hover {
  background: rgba(248, 113, 113, 0.2);
  border-color: rgba(248, 113, 113, 0.42);
  color: #fca5a5;
}

.cs-preset-card--add {
  border-style: dashed;
  border-color: var(--cs-border-strong);
  background: transparent;
}

.cs-preset-card--add::before {
  background: linear-gradient(180deg, #f59e0b, #10b981);
  opacity: 0.72;
}

.cs-preset-card--add:hover {
  border-style: solid;
  border-color: var(--cs-accent-primary);
  background: var(--cs-surface-elevated);
}

.cs-preset-save-form {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 1px solid var(--cs-accent-primary);
  background: var(--cs-surface-elevated);
  box-shadow: 0 0 0 1px rgba(59, 91, 219, 0.16);
  min-width: 0;
}

.cs-preset-save-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.cs-preset-save-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 28px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  font-size: 12px;
  outline: none;
}

.cs-preset-save-input:focus {
  border-color: var(--cs-accent-primary);
}

.cs-preset-save-input--sub {
  height: 25px;
  font-size: 11px;
  color: var(--cs-text-secondary);
}

.cs-preset-save-btn {
  flex-shrink: 0;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.cs-preset-save-btn:hover:not(:disabled) {
  background: var(--cs-surface-hover);
}

.cs-preset-save-btn--primary {
  border-color: transparent;
  background: var(--cs-accent-primary);
  color: #ffffff;
}

.cs-preset-save-btn--primary:hover:not(:disabled) {
  filter: brightness(1.07);
  background: var(--cs-accent-primary);
}

.cs-preset-save-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.cs-preset-save-error {
  font-size: 11px;
  color: #dc2626;
  line-height: 1.35;
}

body[data-ds-dark-theme] .cs-preset-save-error {
  color: #fca5a5;
}

/* ---------------- 3. Adaptive Workbench Layout ---------------- */
.cs-workbench-body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.cs-stage-host {
  position: relative;
  display: flex;
  flex-direction: column;
  height: var(--cs-dock-stage-h, 286px);
  min-height: 220px;
  max-height: 440px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  overflow: hidden;
}

.cs-stage-host--collapsed {
  height: auto;
  min-height: 0;
  max-height: none;
}

.cs-stage-resizer {
  height: 6px;
  flex-shrink: 0;
  cursor: ns-resize;
  background: transparent;
  position: relative;
}

.cs-stage-resizer::after {
  content: "";
  position: absolute;
  left: 50%;
  top: 2px;
  transform: translateX(-50%);
  width: 36px;
  height: 2px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-border-strong);
  opacity: 0.65;
}

.cs-stage-resizer:hover::after {
  background: var(--cs-accent-primary);
  opacity: 1;
}

.cs-palette-host {
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  max-height: 240px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
}

.cs-palette-host--collapsed-narrow {
  display: none;
}

.cs-canvas-host {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
}

@container (min-width: 780px) {
  .cs-workbench-body {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(300px, 41%);
    grid-template-areas: "canvas stage";
    grid-template-rows: minmax(0, 1fr);
    min-height: 0;
  }

  .cs-canvas-host {
    grid-area: canvas;
    height: 100%;
  }

  .cs-stage-host,
  .cs-stage-host--collapsed {
    grid-area: stage;
    height: 100%;
    min-height: 0;
    max-height: none;
    border-bottom: 0;
    border-left: 1px solid var(--cs-border-subtle);
  }

  .cs-stage-resizer {
    display: none;
  }
}

/* ---------------- 4. Seven-Color Module Block Palette ---------------- */
.cs-palette {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: 10px;
  gap: 8px;
}

.cs-palette-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.cs-palette-title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--cs-text-primary);
}

.cs-cat-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.cs-cat-tab {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 7px;
  font-size: 11px;
  font-weight: 500;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  color: var(--cs-text-secondary);
  cursor: pointer;
}

.cs-cat-tab:hover {
  color: var(--cs-text-primary);
  background: var(--cs-surface-hover);
}

.cs-cat-tab--active {
  background: var(--cs-text-primary);
  color: var(--cs-bg-canvas);
  border-color: var(--cs-text-primary);
  font-weight: 600;
}

.cs-cat-tab--vae:not(.cs-cat-tab--active) {
  border-color: var(--cs-mod-vae-fill);
  color: var(--cs-mod-vae-fill);
}

body[data-ds-dark-theme] .cs-cat-tab--vae:not(.cs-cat-tab--active) {
  border-color: var(--cs-mod-vae-border);
  color: var(--cs-mod-vae-border);
}

.cs-cat-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  corner-shape: round;
}

.cs-palette-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow-y: auto;
  flex: 1 1 auto;
  min-height: 0;
  padding-right: 2px;
}

.cs-palette-tile {
  position: relative;
  display: flex;
  align-items: stretch;
  gap: 8px;
  padding: 7px 8px 7px 11px;
  border-radius: 8px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  cursor: grab;
  user-select: none;
  transition: border-color 120ms ease, transform 120ms ease;
}

.cs-palette-tile:hover {
  border-color: var(--cs-tile-accent);
  transform: translateY(-1px);
}

.cs-palette-tile--arch-conflict {
  border-style: dashed;
  opacity: 0.86;
}

.cs-palette-tile-bar {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 4px;
  border-radius: 8px 0 0 8px;
  background: var(--cs-tile-accent);
}

.cs-palette-tile-main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cs-palette-tile-top {
  display: flex;
  align-items: center;
  gap: 5px;
}

.cs-palette-tile-glyph {
  display: inline-flex;
  color: var(--cs-tile-accent);
  flex-shrink: 0;
}

.cs-palette-tile-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--cs-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cs-palette-tile-sub {
  font-size: 11px;
  color: var(--cs-text-secondary);
  line-height: 1.3;
}

.cs-palette-tile-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 2px;
}

.cs-arch-mini {
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--cs-border-subtle);
}

.cs-arch-mini--krea2 {
  background: rgba(15, 118, 110, 0.14);
  color: #0f766e;
  border-color: rgba(15, 118, 110, 0.35);
}

body[data-ds-dark-theme] .cs-arch-mini--krea2 {
  background: rgba(45, 212, 191, 0.16);
  color: #5eead4;
  border-color: rgba(45, 212, 191, 0.35);
}

.cs-arch-mini--illustrious {
  background: rgba(190, 24, 93, 0.13);
  color: #be185d;
  border-color: rgba(190, 24, 93, 0.35);
}

body[data-ds-dark-theme] .cs-arch-mini--illustrious {
  background: rgba(244, 114, 182, 0.16);
  color: #f9a8d4;
  border-color: rgba(244, 114, 182, 0.35);
}

.cs-arch-mini--universal {
  color: var(--cs-text-secondary);
}

.cs-conflict-hint {
  font-size: 10px;
  color: var(--cs-state-error);
  font-weight: 600;
}

.cs-mini-warn-tag {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  background: rgba(217, 119, 6, 0.18);
  color: var(--cs-state-warn);
  white-space: nowrap;
  flex-shrink: 0;
}

.cs-palette-tile-actions {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
  flex-shrink: 0;
}

.cs-tile-action-btn {
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 6px;
  cursor: pointer;
}

.cs-tile-action-btn:hover {
  background: var(--cs-surface-hover);
  border-color: var(--cs-tile-accent);
}

.cs-tile-action-btn--ghost {
  font-size: 10px;
  font-weight: 500;
  color: var(--cs-text-secondary);
}

.cs-slot-legend {
  position: relative;
  z-index: 2;
  background: var(--cs-surface-card);
  border-top: 1px solid var(--cs-border-subtle);
  padding-top: 7px;
  flex-shrink: 0;
}

.cs-slot-legend-title {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--cs-text-tertiary);
  margin-bottom: 5px;
}

.cs-slot-legend-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.cs-legend-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  line-height: 1.3;
  white-space: nowrap;
  padding: 3px 8px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--cs-border-subtle);
  color: var(--cs-text-secondary);
  background: var(--cs-surface-elevated);
}

.cs-legend-chip--vae {
  color: #ffffff;
  background: var(--cs-mod-vae-fill);
  border-color: var(--cs-mod-vae-border);
  font-weight: 600;
}

/* ---------------- 5. Dot-Grid Scratch SVG Canvas ---------------- */
.cs-canvas-shell {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  position: relative;
}

.cs-canvas-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  flex-shrink: 0;
}

.cs-canvas-meta,
.cs-canvas-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.cs-canvas-stat {
  font-size: 12px;
  color: var(--cs-text-secondary);
  font-weight: 500;
}

.cs-canvas-stat--warn {
  color: var(--cs-state-warn);
  font-weight: 600;
}

.cs-canvas-sep {
  color: var(--cs-text-tertiary);
}

.cs-toolbar-btn {
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  font-size: 11.5px;
  font-weight: 500;
  padding: 3px 9px;
  border-radius: 6px;
  cursor: pointer;
}

.cs-toolbar-btn:hover:not(:disabled) {
  background: var(--cs-surface-hover);
}

.cs-toolbar-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.cs-zoom-group {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 6px;
  overflow: hidden;
  background: var(--cs-surface-card);
}

.cs-zoom-btn,
.cs-zoom-val {
  border: 0;
  background: transparent;
  color: var(--cs-text-primary);
  font-size: 11.5px;
  padding: 3px 7px;
  cursor: pointer;
}

.cs-zoom-btn:hover:not(:disabled),
.cs-zoom-val:hover {
  background: var(--cs-surface-hover);
}

.cs-zoom-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.cs-canvas-surface {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 18px 20px 68px;
  background-color: var(--cs-bg-canvas);
  background-image: radial-gradient(var(--cs-bg-dotgrid) 1.15px, transparent 1.15px);
  background-size: 16px 16px;
}

.cs-canvas-surface--dragging {
  user-select: none;
  cursor: grabbing;
}

.cs-stack-column {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  max-width: 590px;
}

.cs-stack-slot {
  position: relative;
  width: 100%;
}

/* Exact mathematical interlocking overlap (-notchDepth = -6px) */
.cs-stack-slot--interlock {
  margin-top: -6px;
}

.cs-stack-dropzone {
  position: relative;
  height: 6px;
  margin-top: -3px;
  margin-bottom: -3px;
  z-index: 30;
  border-radius: 6px;
  transition: height 110ms ease, background-color 110ms ease;
}

.cs-stack-dropzone--armed {
  height: 12px;
  margin-top: -2px;
  margin-bottom: 0;
}

.cs-stack-dropzone--snap-ok {
  height: 30px;
  margin: 4px 0 8px;
  border: 2px solid #34d399;
  background: rgba(16, 185, 129, 0.22);
  opacity: 0.9;
  display: flex;
  align-items: center;
  padding: 0 12px;
}

.cs-stack-dropzone--snap-reject {
  height: 32px;
  margin: 4px 0 8px;
  border: 2px dashed var(--cs-state-error-soft);
  background: rgba(239, 68, 68, 0.16);
  display: flex;
  align-items: center;
  padding: 0 12px;
}

.cs-snap-ghost {
  font-size: 12px;
  font-weight: 700;
  color: var(--cs-state-ok);
}

.cs-snap-reject-bar {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--cs-state-error);
}

/* ---------------- 6. Precision SVG Scratch Block Card ---------------- */
.cs-block-card {
  position: relative;
  width: 100%;
  padding-left: 13px;
  padding-right: 13px;
  color: #ffffff;
  transition: transform 120ms cubic-bezier(0.2, 0.9, 0.3, 1), opacity 120ms ease;
}

.cs-block-card--highlighted {
  animation: cs-snap-pop 160ms cubic-bezier(0.2, 0.9, 0.3, 1);
}

.cs-block-card--dragging {
  opacity: 0.48;
}

.cs-block-card--disabled {
  opacity: 0.52;
  filter: saturate(0.4);
}

.cs-block-svg-frame {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  filter: drop-shadow(0 2px 5px rgba(15, 23, 42, 0.16));
}

body[data-ds-dark-theme] .cs-block-svg-frame {
  filter: drop-shadow(0 4px 10px rgba(0, 0, 0, 0.44));
}

.cs-block-inner {
  position: relative;
  z-index: 2;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-block-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 8px;
  cursor: grab;
  user-select: none;
}

.cs-block-card--hat .cs-block-header {
  cursor: default;
}

.cs-block-title-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.cs-block-grip {
  font-size: 13px;
  opacity: 0.72;
  letter-spacing: -1px;
}

.cs-block-glyph-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.22);
  color: #ffffff;
  flex-shrink: 0;
}

.cs-block-title {
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.01em;
  color: #ffffff;
  text-shadow: 0 1px 1px rgba(0, 0, 0, 0.22);
}

.cs-block-header-right {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.cs-block-badge {
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 999px;
  corner-shape: round;
  white-space: nowrap;
}

.cs-block-badge--vae-lock {
  background: rgba(6, 78, 59, 0.58);
  border: 1px solid #6ee7b7;
  color: #ecfdf5;
}

.cs-block-badge--cfg-lock {
  background: rgba(0, 0, 0, 0.3);
  border: 1px solid rgba(255, 255, 255, 0.35);
  color: #ffffff;
}

.cs-block-badge--safe-tag {
  background: rgba(6, 78, 59, 0.46);
  border: 1px solid #6ee7b7;
  color: #ecfdf5;
}

.cs-block-badge--warn {
  background: #fef3c7;
  color: #92400e;
  border: 1px solid #f59e0b;
}

.cs-block-badge--error {
  background: #fee2e2;
  color: #991b1b;
  border: 1px solid #ef4444;
}

/* Architecture Pills (DESIGN_TOKENS.md §2.1) */
.cs-arch-pill {
  height: 18px;
  padding: 0 7px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
  letter-spacing: 0.02em;
}

.cs-arch-pill--krea2 {
  background: rgba(15, 118, 110, 0.88);
  color: #fef3c7;
  border: 1px solid rgba(251, 191, 36, 0.55);
}

.cs-arch-pill--illustrious {
  background: rgba(79, 70, 229, 0.88);
  color: #fce7f3;
  border: 1px solid rgba(244, 114, 182, 0.65);
}

.cs-arch-pill--universal {
  background: rgba(15, 23, 42, 0.34);
  color: rgba(255, 255, 255, 0.94);
  border: 1px solid rgba(255, 255, 255, 0.25);
}

.cs-block-actions {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.cs-icon-mini {
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(0, 0, 0, 0.2);
  color: #ffffff;
  font-size: 11px;
  cursor: pointer;
}

.cs-icon-mini:hover {
  background: rgba(0, 0, 0, 0.36);
}

.cs-block-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* ---------------- 7. Typed Input Sockets & Emerald VAE Hex ---------------- */
.cs-sockets-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-typed-socket {
  position: relative;
  min-height: 28px;
  padding: 4px 10px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.24);
  border: 1px solid rgba(255, 255, 255, 0.24);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: #ffffff;
  transition: border-color 120ms ease, background-color 120ms ease, box-shadow 120ms ease;
}

.cs-typed-socket--vae {
  background: rgba(4, 120, 87, 0.56);
  border: 1.5px solid #34d399;
  box-shadow: inset 0 1px 4px rgba(0, 0, 0, 0.24);
}

.cs-typed-socket--snap-ok {
  border: 2px solid #6ee7b7;
  background: rgba(16, 185, 129, 0.48);
  box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.34);
}

.cs-typed-socket--snap-reject {
  border: 2px dashed var(--cs-state-error-soft);
  background: rgba(220, 38, 38, 0.38);
  box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.28);
}

.cs-socket-glyph {
  display: inline-flex;
  color: #ffffff;
  flex-shrink: 0;
}

.cs-socket-glyph--vae {
  color: #6ee7b7;
}

.cs-socket-label {
  font-weight: 600;
  opacity: 0.94;
}

.cs-socket-chip {
  padding: 1px 7px;
  border-radius: 999px;
  corner-shape: round;
  background: rgba(255, 255, 255, 0.2);
  font-size: 11px;
  font-weight: 600;
}

.cs-socket-placeholder {
  font-size: 11px;
  opacity: 0.72;
  font-style: italic;
}

.cs-outputs-row {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 5px;
}

.cs-output-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 600;
  background: rgba(0, 0, 0, 0.24);
  border: 1px solid rgba(255, 255, 255, 0.26);
  color: rgba(255, 255, 255, 0.96);
}

.cs-output-pill--vae {
  background: var(--cs-mod-vae-fill);
  border-color: #6ee7b7;
  color: #ffffff;
}

/* ---------------- 8. Block Form Controls & Danbooru Tag Capsules ---------------- */
.cs-ctrl-grid,
.cs-ctrl-stack {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-ctrl-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}

.cs-ctrl-row--wrap {
  flex-wrap: wrap;
}

.cs-tier-inline-group {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.cs-ctrl-label {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.92);
}

.cs-ctrl-label--grow,
.cs-ctrl-label--full {
  flex: 1 1 180px;
}

.cs-ctrl-label--compact {
  flex: 0 1 118px;
}

.cs-well-input,
.cs-well-textarea,
.cs-well-select {
  width: 100%;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.26);
  background: rgba(15, 23, 42, 0.32);
  color: #ffffff;
  font-size: 12px;
  padding: 5px 8px;
  font-family: inherit;
}

.cs-well-select option {
  background: #1f222a;
  color: #f9fafb;
}

.cs-well-input::placeholder,
.cs-well-textarea::placeholder {
  color: rgba(255, 255, 255, 0.62);
}

.cs-well-input:disabled {
  opacity: 0.68;
  cursor: not-allowed;
}

.cs-well-textarea {
  resize: vertical;
  min-height: 58px;
  line-height: 1.45;
}

.cs-well-range {
  width: 100%;
  accent-color: #ffffff;
  cursor: pointer;
}

.cs-well-btn {
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.3);
  background: rgba(0, 0, 0, 0.24);
  color: #ffffff;
  font-size: 11.5px;
  font-weight: 600;
  padding: 4px 9px;
  cursor: pointer;
  white-space: nowrap;
}

.cs-well-btn:hover {
  background: rgba(0, 0, 0, 0.38);
}

.cs-well-btn--active {
  background: #ffffff;
  color: #9a3412;
  border-color: #ffffff;
}

.cs-well-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: rgba(255, 255, 255, 0.94);
  cursor: pointer;
}

.cs-times-x {
  font-weight: 700;
  padding-bottom: 6px;
  opacity: 0.85;
}

.cs-kv-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 3px 8px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.22);
  font-size: 11.5px;
}

.cs-kv-key {
  font-weight: 600;
  opacity: 0.88;
}

.cs-kv-code {
  font-family: var(--ds-font-family-code, ui-monospace, Consolas, monospace);
  font-size: 11px;
  color: #e0e7ff;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cs-kv-code--vae {
  color: #6ee7b7;
  font-weight: 600;
}

.cs-vae-lock-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  border-radius: 6px;
  background: rgba(6, 78, 59, 0.42);
  border: 1px solid rgba(110, 231, 183, 0.45);
  font-size: 11.5px;
}

.cs-vae-metric {
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.22);
}

.cs-vae-note {
  font-size: 11px;
  color: #d1fae5;
}

.cs-inline-note {
  font-size: 11px;
  color: rgba(255, 255, 255, 0.86);
  background: rgba(0, 0, 0, 0.2);
  padding: 4px 8px;
  border-radius: 5px;
}

/* Danbooru Tag Capsule Editor */
.cs-tag-editor {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 8px;
  border-radius: 7px;
  background: rgba(15, 23, 42, 0.32);
  border: 1px solid rgba(255, 255, 255, 0.26);
}

.cs-tag-list {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.cs-tag-chip {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  corner-shape: round;
  background: rgba(255, 255, 255, 0.2);
  border: 1px solid rgba(255, 255, 255, 0.32);
  overflow: hidden;
}

.cs-tag-chip--weighted {
  background: rgba(254, 243, 199, 0.28);
  border-color: #fde68a;
}

.cs-tag-chip-btn {
  border: 0;
  background: transparent;
  color: #ffffff;
  font-size: 11.5px;
  font-weight: 500;
  padding: 2px 7px;
  cursor: pointer;
}

.cs-tag-chip-remove {
  border: 0;
  border-left: 1px solid rgba(255, 255, 255, 0.22);
  background: transparent;
  color: rgba(255, 255, 255, 0.85);
  font-size: 12px;
  padding: 2px 6px;
  cursor: pointer;
}

.cs-tag-chip-remove:hover {
  background: rgba(0, 0, 0, 0.28);
}

.cs-tag-input {
  flex: 1 1 130px;
  min-width: 110px;
  border: 0;
  background: transparent;
  color: #ffffff;
  font-size: 12px;
  padding: 2px 4px;
  outline: none;
}

.cs-tag-input::placeholder {
  color: rgba(255, 255, 255, 0.6);
}

.cs-tag-hint {
  font-size: 10.5px;
  color: rgba(255, 255, 255, 0.72);
}

/* ---------------- 9. Diagnostics, Rejection Bubbles & Animations ---------------- */
.cs-block-diagnostics {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cs-diag-item {
  border-radius: 6px;
  padding: 6px 8px;
  font-size: 11.5px;
  line-height: 1.4;
}

.cs-diag-item--block {
  background: #fee2e2;
  color: #7f1d1d;
  border: 1px solid #ef4444;
}

.cs-diag-item--warn {
  background: #fef3c7;
  color: #78350f;
  border: 1px solid #f59e0b;
}

.cs-diag-item--info {
  background: rgba(15, 23, 42, 0.34);
  color: #f1f5f9;
  border: 1px solid rgba(255, 255, 255, 0.26);
}

.cs-diag-fix {
  margin-top: 2px;
  font-size: 11px;
  opacity: 0.9;
}

.cs-reject-bubble {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border-radius: 8px;
  background: #991b1b;
  color: #ffffff;
  border: 1.5px solid #fca5a5;
  font-size: 12px;
  font-weight: 600;
  box-shadow: 0 8px 20px rgba(153, 27, 27, 0.36);
  z-index: 40;
}

.cs-reject-bubble--socket {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  min-width: 240px;
  max-width: 380px;
}

@keyframes cs-snap-pop {
  0% {
    transform: translateY(-4px) scale(0.99);
  }
  100% {
    transform: translateY(0) scale(1);
  }
}

@keyframes cs-reject-shake {
  0% {
    transform: translateX(0);
  }
  25% {
    transform: translateX(-4px);
  }
  50% {
    transform: translateX(4px);
  }
  75% {
    transform: translateX(-3px);
  }
  100% {
    transform: translateX(0);
  }
}

.cs-anim-shake {
  animation: cs-reject-shake 180ms ease-in-out;
}

/* ---------------- 10. Detached Draft Tray & Bottom Inspector ---------------- */
.cs-detached-tray {
  margin-top: 22px;
  padding: 12px;
  max-width: 590px;
  border-radius: 10px;
  border: 1px dashed var(--cs-border-strong);
  background: var(--cs-surface-card);
}

.cs-detached-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 10px;
  margin-bottom: 8px;
}

.cs-detached-title {
  font-size: 12px;
  font-weight: 700;
  color: var(--cs-text-primary);
}

.cs-detached-hint,
.cs-detached-empty {
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-detached-grid {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cs-undo-toast,
.cs-status-toast {
  position: sticky;
  bottom: 10px;
  margin: 12px auto 0;
  width: fit-content;
  max-width: calc(100% - 20px);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  padding: 8px 12px;
  border-radius: 12px;
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  border: 1px solid var(--cs-border-strong);
  box-shadow: var(--cs-shadow-panel);
  font-size: 12px;
  line-height: 1.4;
  font-weight: 500;
  z-index: 50;
}

.cs-undo-toast > span,
.cs-status-toast > span {
  flex: 1 1 180px;
  min-width: 0;
  overflow-wrap: anywhere;
}

.cs-undo-toast-btn {
  border: 0;
  border-radius: 8px;
  padding: 3px 10px;
  background: var(--cs-accent-primary);
  color: #ffffff;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
}

.cs-undo-toast-close {
  border: 0;
  border-radius: 6px;
  width: 22px;
  height: 22px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: transparent;
  color: var(--cs-text-secondary);
  font-size: 14px;
  cursor: pointer;
}

.cs-inspector-bar {
  border-top: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  padding: 6px 12px;
  flex-shrink: 0;
}

.cs-inspector-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cs-inspector-toggle {
  border: 0;
  background: transparent;
  color: var(--cs-text-primary);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  cursor: pointer;
  min-width: 0;
  text-align: left;
}

.cs-compile-ok {
  color: var(--cs-state-ok);
  font-weight: 700;
  white-space: nowrap;
}

.cs-compile-block {
  color: var(--cs-state-error);
  font-weight: 700;
  white-space: nowrap;
}

.cs-inspector-summary {
  color: var(--cs-text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cs-fix-btn {
  border: 0;
  border-radius: 6px;
  padding: 4px 10px;
  background: var(--cs-state-error);
  color: #ffffff;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.cs-inspector-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 6px;
  max-height: 110px;
  overflow-y: auto;
}

.cs-inspector-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
}

.cs-inspector-row--block {
  border-color: var(--cs-state-error);
}

.cs-inspector-row--warn {
  border-color: var(--cs-state-warn);
}

.cs-inspector-code {
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
}

.cs-inspector-msg {
  color: var(--cs-text-secondary);
}

/* Floating Drag Ghost */
.cs-drag-ghost {
  position: fixed;
  z-index: 9999;
  pointer-events: none;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 12px;
  border-radius: 8px;
  background: var(--cs-ghost-accent, #3b5bdb);
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  box-shadow: 0 10px 26px rgba(15, 23, 42, 0.34);
  border: 1.5px solid rgba(255, 255, 255, 0.45);
  opacity: 0.94;
}

.cs-drag-ghost--ok {
  border-color: #6ee7b7;
}

.cs-drag-ghost--reject {
  border: 2px dashed #fca5a5;
  background: #b91c1c;
}

.cs-drag-ghost-tag {
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  background: rgba(0, 0, 0, 0.3);
  font-size: 10.5px;
}

.cs-icon-head-btn--active {
  background: var(--cs-accent-primary);
  color: #ffffff;
  border-color: transparent;
}

/* ---------------- 7. Live Denoising Preview Stage (T005) ---------------- */
.cs-stage-panel {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
}

.cs-stage-panel--dock {
  overflow-y: auto;
}

.cs-stage-panel--dock .cs-stage-viewport {
  flex: 1 0 162px;
  min-height: 162px;
}

.cs-stage-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  flex-shrink: 0;
}

.cs-stage-header-left {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.cs-stage-title {
  font-size: 12.5px;
  font-weight: 700;
  white-space: nowrap;
}

.cs-stage-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-secondary);
  white-space: nowrap;
}

.cs-stage-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--cs-text-tertiary);
}

.cs-stage-status-pill--running,
.cs-stage-status-pill--submitting {
  color: var(--cs-accent-primary);
  border-color: rgba(59, 91, 219, 0.35);
}

.cs-stage-status-pill--running .cs-stage-status-dot,
.cs-stage-status-pill--submitting .cs-stage-status-dot {
  background: var(--cs-accent-primary);
}

.cs-stage-status-pill--succeeded {
  color: var(--cs-state-ok);
  border-color: rgba(5, 150, 105, 0.35);
}

.cs-stage-status-pill--succeeded .cs-stage-status-dot {
  background: var(--cs-state-ok);
}

.cs-stage-status-pill--deadlocked_terminated {
  color: var(--cs-state-warn);
  border-color: rgba(217, 119, 6, 0.45);
}

.cs-stage-status-pill--deadlocked_terminated .cs-stage-status-dot {
  background: var(--cs-state-warn);
}

.cs-stage-header-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.cs-stage-mini-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 26px;
  height: 26px;
  padding: 0 7px;
  border-radius: 7px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.cs-stage-mini-btn:hover {
  background: var(--cs-surface-hover);
  border-color: var(--cs-border-strong);
}

.cs-stage-mini-btn--active {
  background: var(--cs-accent-primary);
  color: #ffffff;
  border-color: transparent;
}

.cs-stage-guide-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 10px;
  background: rgba(59, 91, 219, 0.09);
  border-bottom: 1px solid rgba(59, 91, 219, 0.22);
  color: var(--cs-text-primary);
  font-size: 11.5px;
  flex-shrink: 0;
}

body[data-ds-dark-theme] .cs-stage-guide-line {
  background: rgba(99, 142, 255, 0.14);
  border-bottom-color: rgba(99, 142, 255, 0.28);
}

.cs-stage-guide-close {
  border: 0;
  background: transparent;
  color: var(--cs-text-secondary);
  cursor: pointer;
  font-size: 12px;
}

.cs-stage-recovery-stack {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px 0;
  flex-shrink: 0;
}

/* Watchdog Silent Deadlock Recovery Banner (DESIGN_TOKENS.md §5.2) */
.cs-deadlock-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1.5px solid rgba(217, 119, 6, 0.5);
  background: rgba(245, 158, 11, 0.11);
  color: var(--cs-text-primary);
}

body[data-ds-dark-theme] .cs-deadlock-card {
  background: rgba(245, 158, 11, 0.15);
  border-color: rgba(251, 191, 36, 0.5);
}

.cs-deadlock-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.cs-deadlock-title-wrap {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
}

.cs-deadlock-icon {
  color: var(--cs-state-warn);
  font-weight: 700;
}

.cs-deadlock-title {
  font-size: 12.5px;
  font-weight: 700;
  line-height: 1.35;
}

.cs-deadlock-dismiss {
  border: 0;
  background: transparent;
  color: var(--cs-text-secondary);
  cursor: pointer;
  font-size: 13px;
}

.cs-deadlock-desc {
  margin: 0;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-deadlock-forbidden {
  color: var(--cs-state-error);
  font-weight: 700;
}

.cs-deadlock-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.cs-deadlock-chip {
  padding: 2px 7px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 600;
  background: var(--cs-surface-elevated);
  border: 1px solid var(--cs-border-subtle);
  color: var(--cs-text-primary);
}

.cs-deadlock-chip--vae {
  color: var(--cs-state-ok);
  border-color: rgba(5, 150, 105, 0.35);
}

.cs-deadlock-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}

.cs-deadlock-btn {
  border-radius: 8px;
  padding: 6px 11px;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  transition: opacity 120ms ease, background-color 120ms ease;
}

.cs-deadlock-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.cs-deadlock-btn--primary {
  border: 0;
  background: #d97706;
  color: #ffffff;
}

.cs-deadlock-btn--primary:hover:not(:disabled) {
  background: #b45309;
}

.cs-deadlock-btn--secondary {
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
}

.cs-deadlock-btn--secondary:hover:not(:disabled) {
  background: var(--cs-surface-hover);
}

/* Review-first Approval Banner */
.cs-approval-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin: 8px 10px 0;
  padding: 9px 11px;
  border-radius: 9px;
  border: 1.5px solid rgba(59, 91, 219, 0.42);
  background: rgba(59, 91, 219, 0.08);
  flex-shrink: 0;
}

body[data-ds-dark-theme] .cs-approval-banner {
  background: rgba(99, 142, 255, 0.14);
  border-color: rgba(99, 142, 255, 0.45);
}

.cs-approval-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-approval-copy strong {
  color: var(--cs-text-primary);
  font-size: 12px;
}

.cs-approval-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.cs-approval-btn {
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  border-radius: 7px;
  padding: 5px 10px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-approval-btn--run {
  border: 0;
  background: var(--cs-state-ok);
  color: #ffffff;
}

/* Stage Viewport & Telemetry Capsule */
.cs-stage-viewport {
  position: relative;
  flex: 1 1 auto;
  min-height: 148px;
  margin: 8px 10px;
  padding: 8px 10px 42px;
  border-radius: 10px;
  border: 1px solid var(--cs-border-subtle);
  background: #edf0f6;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}

body[data-ds-dark-theme] .cs-stage-viewport {
  background: rgb(14, 15, 19);
}

.cs-stage-viewport--actual {
  overflow: auto;
  align-items: flex-start;
  justify-content: flex-start;
}

.cs-stage-progress-track {
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  height: 3px;
  background: rgba(128, 128, 128, 0.18);
  z-index: 4;
}

.cs-stage-progress-fill {
  height: 100%;
  background: linear-gradient(90deg, #3b5bdb, #059669);
  transition: width 160ms ease;
}

.cs-stage-img {
  width: 100%;
  height: 100%;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  display: block;
  border-radius: 6px;
}

.cs-stage-viewport--actual .cs-stage-img {
  width: auto;
  height: auto;
  max-width: none;
  max-height: none;
}

.cs-stage-img--denoising {
  transition: opacity 120ms ease;
}

.cs-stage-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: 16px;
  gap: 6px;
  max-width: 340px;
}

.cs-stage-empty-glyph {
  width: 38px;
  height: 38px;
  border-radius: 50%;
  corner-shape: round;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(5, 150, 105, 0.14);
  color: var(--cs-state-ok);
  font-size: 19px;
}

.cs-stage-empty-title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--cs-text-primary);
}

.cs-stage-empty-sub {
  margin: 0;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-stage-cancel-btn {
  position: absolute;
  top: 10px;
  right: 10px;
  border: 1px solid rgba(220, 38, 38, 0.45);
  background: rgba(220, 38, 38, 0.88);
  color: #ffffff;
  border-radius: 999px;
  corner-shape: round;
  padding: 3px 10px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  z-index: 5;
}

.cs-stage-multi-nav {
  position: absolute;
  top: 10px;
  left: 10px;
  display: inline-flex;
  gap: 4px;
  z-index: 5;
}

.cs-stage-multi-dot {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  corner-shape: round;
  border: 1px solid rgba(255, 255, 255, 0.4);
  background: rgba(15, 23, 42, 0.65);
  color: #ffffff;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
}

.cs-stage-multi-dot--active {
  background: var(--cs-accent-primary);
  border-color: #ffffff;
}

.cs-stage-telemetry {
  position: absolute;
  left: 50%;
  bottom: 10px;
  transform: translateX(-50%);
  max-width: calc(100% - 16px);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: 999px;
  corner-shape: round;
  background: rgba(255, 255, 255, 0.86);
  color: #0f1115;
  border: 1px solid rgba(15, 23, 42, 0.14);
  backdrop-filter: blur(12px);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  z-index: 5;
}

.cs-stage-panel--dock .cs-stage-telemetry {
  max-width: calc(100% - 10px);
  gap: 4px;
  padding: 4px 9px;
  font-size: 10.5px;
}

body[data-ds-dark-theme] .cs-stage-telemetry {
  background: rgba(20, 22, 28, 0.84);
  color: #f9fafb;
  border-color: rgba(255, 255, 255, 0.16);
}

.cs-stage-arch-tag {
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10px;
  font-weight: 700;
  color: #ffffff;
}

.cs-stage-arch-tag--krea2 {
  background: #0f766e;
}

.cs-stage-arch-tag--illustrious {
  background: #be185d;
}

.cs-stage-sep {
  opacity: 0.45;
}

.cs-stage-vae-lock {
  color: var(--cs-state-ok);
  font-weight: 700;
}

/* History Filmstrip */
.cs-stage-filmstrip {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px 10px 8px;
  border-top: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  overflow-x: auto;
  min-height: 58px;
  flex-shrink: 0;
}

.cs-stage-filmstrip-empty {
  font-size: 11px;
  color: var(--cs-text-tertiary);
}

.cs-filmstrip-item {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 3px 8px 3px 3px;
  border-radius: 8px;
  border: 1.5px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  cursor: pointer;
  flex-shrink: 0;
  transition: border-color 120ms ease;
}

.cs-filmstrip-item:hover {
  border-color: var(--cs-border-strong);
}

.cs-filmstrip-item--active {
  border-color: var(--cs-accent-primary);
}

.cs-filmstrip-item--deadlocked_terminated {
  border-color: rgba(217, 119, 6, 0.65);
}

.cs-filmstrip-thumb-box {
  width: 40px;
  height: 32px;
  border-radius: 5px;
  overflow: hidden;
  background: var(--cs-bg-canvas);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.cs-filmstrip-thumb {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.cs-filmstrip-placeholder {
  font-size: 13px;
  color: var(--cs-text-secondary);
}

.cs-filmstrip-meta {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  line-height: 1.25;
}

.cs-filmstrip-seed {
  font-size: 10.5px;
  font-weight: 700;
}

.cs-filmstrip-step {
  font-size: 10px;
  color: var(--cs-text-secondary);
}

/* ---------------- 8. Option B Floating PiP Stage ---------------- */
.cs-pip-stage {
  position: fixed;
  z-index: 1200;
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-elevated);
  box-shadow: 0 18px 46px rgba(15, 23, 42, 0.28);
  overflow: hidden;
}

body[data-ds-dark-theme] .cs-pip-stage {
  box-shadow: 0 22px 54px rgba(0, 0, 0, 0.62);
}

.cs-pip-dragbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  background: var(--cs-surface-elevated);
  border-bottom: 1px solid var(--cs-border-subtle);
  cursor: move;
  user-select: none;
  flex-shrink: 0;
}

.cs-pip-dragbar-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--cs-text-primary);
}

.cs-pip-zero-port {
  padding: 1px 7px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10px;
  font-weight: 600;
  color: var(--cs-state-ok);
  background: rgba(5, 150, 105, 0.12);
}

.cs-pip-dragbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.cs-pip-body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

.cs-pip-resize-handle {
  position: absolute;
  right: 2px;
  bottom: 2px;
  width: 14px;
  height: 14px;
  cursor: nwse-resize;
  background: linear-gradient(135deg, transparent 50%, var(--cs-border-strong) 50%);
  border-bottom-right-radius: 10px;
  opacity: 0.7;
}

.cs-pip-resize-handle:hover {
  opacity: 1;
}

/* ---------------- 9. Chat Stream tool.call.toolview Cards ---------------- */
.cs-toolview-card {
  --cs-tv-bg: var(--dsw-alias-card-fill, #f8f9fb);
  --cs-tv-surface: var(--dsw-alias-bg-layer-2, #ffffff);
  --cs-tv-border: var(--dsw-alias-border-l2, rgba(15, 23, 42, 0.12));
  --cs-tv-text: var(--dsw-alias-label-primary, #0f1115);
  --cs-tv-sub: var(--dsw-alias-label-secondary, #596068);
  --cs-tv-ok: #059669;
  --cs-tv-warn: #d97706;
  --cs-tv-err: #dc2626;
  --cs-tv-accent: #3b5bdb;

  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--cs-tv-border);
  border-left: 3.5px solid var(--cs-tv-accent);
  background: var(--cs-tv-bg);
  color: var(--cs-tv-text);
  font-family: var(--dsw-font-family, "Segoe UI", system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 1.45;
}

body[data-ds-dark-theme] .cs-toolview-card {
  --cs-tv-bg: var(--dsw-alias-card-fill, rgb(32, 33, 37));
  --cs-tv-surface: var(--dsw-alias-bg-layer-2, rgb(42, 43, 48));
  --cs-tv-border: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.14));
  --cs-tv-text: var(--dsw-alias-label-primary, rgb(249, 250, 251));
  --cs-tv-sub: var(--dsw-alias-label-secondary, rgb(203, 208, 214));
  --cs-tv-ok: #34d399;
  --cs-tv-warn: #fbbf24;
  --cs-tv-err: #f87171;
  --cs-tv-accent: #638eff;
}

.cs-tv--hat { --cs-tv-accent: ${MODULE_THEME_PALETTE.preset_hat.lightFill}; }
.cs-tv--model { --cs-tv-accent: ${MODULE_THEME_PALETTE.model.lightFill}; }
.cs-tv--lora { --cs-tv-accent: ${MODULE_THEME_PALETTE.lora.lightFill}; }
.cs-tv--sampler { --cs-tv-accent: ${MODULE_THEME_PALETTE.sampler.lightFill}; }
.cs-tv--vae { --cs-tv-accent: ${MODULE_THEME_PALETTE.vae.lightFill}; }
.cs-tv--image { --cs-tv-accent: ${MODULE_THEME_PALETTE.image_io.lightFill}; }

.cs-tv-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-tv-title-group {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-tv-icon {
  font-size: 14px;
}

.cs-tv-title {
  font-size: 13px;
  font-weight: 700;
}

.cs-tv-badge {
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  font-weight: 700;
}

.cs-tv-badge--ok {
  background: rgba(5, 150, 105, 0.14);
  color: var(--cs-tv-ok);
}

.cs-tv-badge--running {
  background: rgba(59, 91, 219, 0.14);
  color: var(--cs-tv-accent);
}

.cs-tv-badge--approval {
  background: rgba(217, 119, 6, 0.16);
  color: var(--cs-tv-warn);
}

.cs-tv-badge--blocked,
.cs-tv-badge--error {
  background: rgba(220, 38, 38, 0.15);
  color: var(--cs-tv-err);
}

.cs-tv-badge--stopped {
  background: rgba(128, 128, 128, 0.16);
  color: var(--cs-tv-sub);
}

.cs-tv-chip {
  padding: 1.5px 7px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--cs-tv-border);
  background: var(--cs-tv-surface);
  color: var(--cs-tv-sub);
}

.cs-tv-chip--krea2 {
  color: #0f766e;
  border-color: rgba(15, 118, 110, 0.35);
}

body[data-ds-dark-theme] .cs-tv-chip--krea2 {
  color: #5eead4;
}

.cs-tv-chip--illustrious {
  color: #be185d;
  border-color: rgba(190, 24, 93, 0.35);
}

body[data-ds-dark-theme] .cs-tv-chip--illustrious {
  color: #f9a8d4;
}

.cs-tv-chip--lock {
  color: var(--cs-tv-warn);
  border-color: rgba(217, 119, 6, 0.35);
}

.cs-tv-actions {
  display: inline-flex;
  gap: 5px;
}

.cs-tv-btn {
  border: 1px solid var(--cs-tv-border);
  background: var(--cs-tv-surface);
  color: var(--cs-tv-text);
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

.cs-tv-summary {
  font-size: 12.5px;
  color: var(--cs-tv-text);
}

.cs-tv-prompt-excerpt {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 5px 8px;
  border-radius: 7px;
  background: var(--cs-tv-surface);
  border: 1px solid var(--cs-tv-border);
  font-size: 11.5px;
  color: var(--cs-tv-sub);
}

.cs-tv-excerpt-label {
  font-weight: 700;
  color: var(--cs-tv-text);
  flex-shrink: 0;
}

.cs-tv-excerpt-text {
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  word-break: break-word;
}

.cs-tv-cta-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cs-tv-cta-btn {
  border: 0;
  border-radius: 8px;
  padding: 6px 12px;
  background: var(--cs-tv-accent);
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}

.cs-tv-train-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  font-size: 11.5px;
  color: var(--cs-tv-sub);
}

.cs-tv-risk-tag {
  color: var(--cs-tv-err);
  font-weight: 700;
}

.cs-tv-gallery {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 2px;
}

.cs-tv-thumb-link {
  display: inline-flex;
  flex-direction: column;
  gap: 3px;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--cs-tv-border);
  background: var(--cs-tv-surface);
  text-decoration: none;
  color: var(--cs-tv-sub);
}

.cs-tv-thumb {
  width: 148px;
  height: 92px;
  object-fit: cover;
  border-radius: 5px;
  display: block;
}

.cs-tv-thumb-caption {
  font-size: 10.5px;
  text-align: center;
}

.cs-tv-raw {
  margin: 0;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid var(--cs-tv-border);
  background: var(--cs-tv-surface);
  color: var(--cs-tv-sub);
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 180px;
  overflow-y: auto;
}

/* ---------------- T006: Multi-Source LoRA Drawer & Confirmation Ticket ---------------- */
.cs-pill--lora {
  border-color: rgba(124, 58, 237, 0.38);
  background: rgba(124, 58, 237, 0.1);
  color: #6d28d9;
  font-weight: 600;
}

.cs-pill--lora:hover {
  background: rgba(124, 58, 237, 0.18);
}

.cs-pill--lora-open {
  background: var(--cs-mod-lora-fill);
  border-color: var(--cs-mod-lora-border);
  color: #ffffff;
}

body[data-ds-dark-theme] .cs-pill--lora {
  border-color: rgba(167, 139, 250, 0.42);
  background: rgba(124, 58, 237, 0.22);
  color: #ddd6fe;
}

body[data-ds-dark-theme] .cs-pill--lora-open {
  background: var(--cs-mod-lora-fill);
  border-color: var(--cs-mod-lora-border);
  color: #ffffff;
}

.cs-lora-unread-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-mod-lora-fill);
  color: #ffffff;
  font-size: 10px;
  font-weight: 700;
}

.cs-pill--lora-open .cs-lora-unread-badge {
  background: rgba(255, 255, 255, 0.24);
}

.cs-lora-block-search-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid rgba(255, 255, 255, 0.3);
  background: rgba(255, 255, 255, 0.14);
  color: #ffffff;
  border-radius: 999px;
  corner-shape: round;
  padding: 3px 10px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 120ms ease;
}

.cs-lora-block-search-btn:hover {
  background: rgba(255, 255, 255, 0.24);
}

.cs-lora-drawer-backdrop {
  position: absolute;
  inset: 0;
  z-index: 45;
  display: flex;
  justify-content: flex-end;
  background: rgba(15, 23, 42, 0.38);
  backdrop-filter: blur(4px);
}

body[data-ds-dark-theme] .cs-lora-drawer-backdrop {
  background: rgba(0, 0, 0, 0.56);
}

.cs-lora-drawer {
  position: relative;
  width: min(560px, 100%);
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  border-left: 1px solid var(--cs-border-strong);
  box-shadow: var(--cs-shadow-panel);
  overflow: hidden;
}

.cs-lora-drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px 10px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  flex-shrink: 0;
}

.cs-lora-head-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.cs-lora-head-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-lora-emblem {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--cs-mod-lora-fill);
  color: #ffffff;
  font-size: 13px;
  font-weight: 700;
}

.cs-lora-head-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--cs-text-primary);
}

.cs-lora-safe-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 700;
  background: rgba(5, 150, 105, 0.14);
  color: #047857;
  border: 1px solid rgba(5, 150, 105, 0.34);
}

body[data-ds-dark-theme] .cs-lora-safe-pill {
  background: rgba(16, 185, 129, 0.2);
  color: #6ee7b7;
  border-color: rgba(52, 211, 153, 0.38);
}

.cs-lora-lock-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 600;
  background: rgba(217, 119, 6, 0.13);
  color: #b45309;
  border: 1px solid rgba(217, 119, 6, 0.34);
}

body[data-ds-dark-theme] .cs-lora-lock-pill {
  background: rgba(245, 158, 11, 0.2);
  color: #fcd34d;
  border-color: rgba(251, 191, 36, 0.4);
}

.cs-lora-head-sub {
  margin: 0;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-lora-search-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  flex-shrink: 0;
}

.cs-lora-search-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cs-lora-search-input {
  flex: 1;
  min-width: 0;
  height: 34px;
  padding: 0 11px;
  border-radius: 8px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  font-size: 13px;
}

.cs-lora-search-btn {
  height: 34px;
  padding: 0 14px;
  border: 0;
  border-radius: 8px;
  background: var(--cs-mod-lora-fill);
  color: #ffffff;
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}

.cs-lora-search-btn:disabled {
  opacity: 0.65;
  cursor: wait;
}

.cs-lora-filter-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-lora-filter-group,
.cs-lora-scope-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.cs-lora-chip-btn {
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-secondary);
  border-radius: 999px;
  corner-shape: round;
  padding: 3px 9px;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: border-color 120ms ease;
}

.cs-lora-chip-btn:hover {
  background: var(--cs-surface-hover);
  color: var(--cs-text-primary);
}

.cs-lora-chip-btn--active {
  background: var(--cs-mod-lora-fill);
  border-color: var(--cs-mod-lora-border);
  color: #ffffff;
}

.cs-lora-chip-btn--domestic-active {
  background: #059669;
  border-color: #047857;
  color: #ffffff;
}

.cs-lora-body-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.cs-lora-probe-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-lora-probe-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-lora-probe-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-secondary);
}

.cs-lora-probe-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--cs-text-tertiary);
}

.cs-lora-probe-pill--ok {
  border-color: rgba(5, 150, 105, 0.34);
  color: #047857;
}

body[data-ds-dark-theme] .cs-lora-probe-pill--ok {
  color: #6ee7b7;
}

.cs-lora-probe-pill--ok .cs-lora-probe-dot {
  background: #10b981;
}

.cs-lora-probe-pill--fail {
  border-color: rgba(217, 119, 6, 0.38);
  color: #b45309;
}

body[data-ds-dark-theme] .cs-lora-probe-pill--fail {
  color: #fcd34d;
}

.cs-lora-probe-pill--fail .cs-lora-probe-dot {
  background: #f59e0b;
}

.cs-lora-probe-pill--cn {
  border-color: rgba(5, 150, 105, 0.4);
  background: rgba(5, 150, 105, 0.12);
  color: #047857;
  font-weight: 600;
}

body[data-ds-dark-theme] .cs-lora-probe-pill--cn {
  color: #6ee7b7;
  background: rgba(16, 185, 129, 0.18);
}

.cs-lora-proxy-alert {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid rgba(217, 119, 6, 0.42);
  background: rgba(254, 243, 199, 0.72);
  color: #78350f;
}

body[data-ds-dark-theme] .cs-lora-proxy-alert {
  border-color: rgba(251, 191, 36, 0.42);
  background: rgba(120, 53, 15, 0.32);
  color: #fef3c7;
}

.cs-lora-proxy-alert-text {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
}

.cs-lora-proxy-alert-text strong {
  font-size: 12.5px;
}

.cs-lora-proxy-alert-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.cs-lora-domestic-cta {
  border: 0;
  border-radius: 999px;
  corner-shape: round;
  padding: 6px 13px;
  background: #059669;
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}

.cs-lora-domestic-cta:hover {
  background: #047857;
}

.cs-lora-error-banner {
  padding: 9px 11px;
  border-radius: 9px;
  border: 1px solid rgba(220, 38, 38, 0.38);
  background: rgba(254, 226, 226, 0.72);
  color: #991b1b;
  font-size: 12px;
  font-weight: 600;
}

body[data-ds-dark-theme] .cs-lora-error-banner {
  background: rgba(127, 29, 29, 0.36);
  color: #fecaca;
}

.cs-lora-section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 10px;
  font-size: 12.5px;
}

.cs-lora-section-hint {
  font-size: 11px;
  color: var(--cs-text-tertiary);
}

.cs-lora-local-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-radius: 10px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-lora-local-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.cs-lora-local-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 7px;
  background: var(--cs-bg-canvas);
  border: 1px solid var(--cs-border-subtle);
}

.cs-lora-local-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.cs-lora-arch-mini {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10px;
  font-weight: 700;
}

.cs-lora-arch-mini--krea2 {
  background: rgba(15, 118, 110, 0.16);
  color: #0f766e;
}

body[data-ds-dark-theme] .cs-lora-arch-mini--krea2 {
  background: rgba(45, 212, 191, 0.2);
  color: #5eead4;
}

.cs-lora-arch-mini--illustrious {
  background: rgba(190, 24, 93, 0.15);
  color: #be185d;
}

body[data-ds-dark-theme] .cs-lora-arch-mini--illustrious {
  background: rgba(244, 114, 182, 0.2);
  color: #f9a8d4;
}

.cs-lora-arch-mini--universal {
  background: var(--cs-surface-hover);
  color: var(--cs-text-secondary);
}

.cs-lora-local-name {
  font-size: 11.5px;
  color: var(--cs-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-lora-mount-btn {
  flex-shrink: 0;
  border: 1px solid rgba(124, 58, 237, 0.42);
  background: rgba(124, 58, 237, 0.1);
  color: #6d28d9;
  border-radius: 999px;
  corner-shape: round;
  padding: 3px 10px;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
}

body[data-ds-dark-theme] .cs-lora-mount-btn {
  color: #ddd6fe;
  background: rgba(124, 58, 237, 0.24);
}

.cs-lora-mount-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
  border-color: var(--cs-border-subtle);
  background: transparent;
  color: var(--cs-text-tertiary);
}

.cs-lora-results-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-lora-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 8px;
  padding: 24px 16px;
  border-radius: 12px;
  border: 1px dashed var(--cs-border-strong);
  background: var(--cs-surface-card);
  color: var(--cs-text-secondary);
  font-size: 12.5px;
}

.cs-lora-empty p {
  margin: 0;
  max-width: 380px;
}

.cs-lora-empty-icon {
  font-size: 26px;
  color: var(--cs-mod-lora-fill);
}

.cs-lora-card-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cs-lora-card {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 10px;
  border-radius: 12px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.cs-lora-card:hover {
  border-color: var(--cs-border-strong);
}

.cs-lora-card--warn {
  border-color: rgba(217, 119, 6, 0.42);
}

.cs-lora-cover {
  position: relative;
  align-self: flex-start;
  width: 105px;
  height: 140px;
  aspect-ratio: 3 / 4;
  flex-shrink: 0;
  border-radius: 8px;
  overflow: hidden;
  background: linear-gradient(155deg, #2b44b8 0%, #6d28d9 55%, #0f172a 100%);
  border: 1px solid var(--cs-border-subtle);
}

.cs-lora-cover--lg {
  width: 108px;
  height: 144px;
}

.cs-lora-cover--illustrious {
  background: linear-gradient(155deg, #be185d 0%, #7c3aed 58%, #1e1b4b 100%);
}

.cs-lora-cover-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.cs-lora-cover-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  color: rgba(255, 255, 255, 0.92);
}

.cs-lora-cover-glyph {
  font-size: 24px;
}

.cs-lora-cover-arch {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
}

.cs-lora-source-tag {
  position: absolute;
  left: 5px;
  top: 5px;
  max-width: calc(100% - 10px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 2px 6px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 9.5px;
  font-weight: 700;
  color: #ffffff;
  backdrop-filter: blur(6px);
}

.cs-lora-source-tag--cn {
  background: rgba(5, 150, 105, 0.88);
}

.cs-lora-source-tag--intl {
  background: rgba(59, 91, 219, 0.88);
}

.cs-lora-ext-tag {
  position: absolute;
  left: 5px;
  bottom: 5px;
  max-width: calc(100% - 10px);
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 9px;
  font-weight: 700;
  background: rgba(6, 78, 59, 0.92);
  color: #6ee7b7;
}

.cs-lora-card-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-lora-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.cs-lora-card-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 700;
  color: var(--cs-text-primary);
  line-height: 1.3;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.cs-lora-size-chip {
  flex-shrink: 0;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--cs-bg-canvas);
  border: 1px solid var(--cs-border-subtle);
  color: var(--cs-text-secondary);
  font-size: 11px;
  font-weight: 600;
}

.cs-lora-badges-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.cs-lora-arch-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 700;
}

.cs-lora-arch-badge--krea2 {
  background: rgba(15, 118, 110, 0.14);
  color: #0f766e;
  border: 1px solid rgba(15, 118, 110, 0.3);
}

body[data-ds-dark-theme] .cs-lora-arch-badge--krea2 {
  background: rgba(20, 184, 166, 0.2);
  color: #5eead4;
}

.cs-lora-arch-badge--illustrious {
  background: rgba(190, 24, 93, 0.13);
  color: #be185d;
  border: 1px solid rgba(190, 24, 93, 0.3);
}

body[data-ds-dark-theme] .cs-lora-arch-badge--illustrious {
  background: rgba(244, 114, 182, 0.2);
  color: #f9a8d4;
}

.cs-lora-arch-badge--universal {
  background: var(--cs-surface-hover);
  color: var(--cs-text-secondary);
  border: 1px solid var(--cs-border-subtle);
}

.cs-lora-arch-badge--incompat {
  background: rgba(220, 38, 38, 0.14);
  color: #b91c1c;
  border: 1px solid rgba(220, 38, 38, 0.38);
}

body[data-ds-dark-theme] .cs-lora-arch-badge--incompat {
  background: rgba(239, 68, 68, 0.22);
  color: #fca5a5;
}

.cs-lora-arch-badge--mismatch {
  background: rgba(217, 119, 6, 0.15);
  color: #b45309;
  border: 1px solid rgba(217, 119, 6, 0.35);
}

body[data-ds-dark-theme] .cs-lora-arch-badge--mismatch {
  background: rgba(245, 158, 11, 0.22);
  color: #fcd34d;
}

.cs-lora-author {
  font-size: 11px;
  color: var(--cs-text-tertiary);
}

.cs-lora-card-desc {
  margin: 0;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.cs-lora-triggers-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-lora-trigger-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.cs-lora-trigger-chip {
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--cs-bg-canvas);
  border: 1px solid var(--cs-border-subtle);
  color: var(--cs-text-primary);
  font-size: 10.5px;
}

.cs-lora-trigger-more {
  font-size: 10.5px;
  color: var(--cs-text-tertiary);
  align-self: center;
}

.cs-lora-copy-btn {
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-secondary);
  border-radius: 999px;
  corner-shape: round;
  padding: 2px 8px;
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-lora-copy-btn:hover {
  background: var(--cs-surface-hover);
  color: var(--cs-text-primary);
}

.cs-lora-card-footer {
  margin-top: auto;
  padding-top: 2px;
}

.cs-lora-action-row {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
}

.cs-lora-inline-err {
  flex: 1;
  font-size: 11px;
  color: var(--cs-state-error);
}

.cs-lora-confirm-open-btn {
  border: 0;
  border-radius: 8px;
  padding: 6px 12px;
  background: var(--cs-mod-lora-fill);
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
}

.cs-lora-confirm-open-btn:hover {
  filter: brightness(1.06);
}

.cs-lora-confirm-open-btn--secondary {
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  border: 1px solid var(--cs-border-strong);
}

.cs-lora-progress-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cs-lora-progress-head {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--cs-text-secondary);
}

.cs-lora-progress-track {
  height: 6px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-border-subtle);
  overflow: hidden;
}

.cs-lora-progress-fill {
  height: 100%;
  border-radius: 999px;
  corner-shape: round;
  background: linear-gradient(90deg, var(--cs-mod-lora-fill), #059669);
  transition: width 160ms ease;
}

.cs-lora-installed-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-lora-installed-badge {
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  background: rgba(5, 150, 105, 0.16);
  color: #047857;
  font-size: 11px;
  font-weight: 700;
}

body[data-ds-dark-theme] .cs-lora-installed-badge {
  background: rgba(16, 185, 129, 0.22);
  color: #6ee7b7;
}

.cs-lora-installed-path {
  font-size: 11px;
  color: var(--cs-text-secondary);
}

.cs-lora-mounted-tag {
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  background: rgba(124, 58, 237, 0.14);
  color: #6d28d9;
  font-size: 11px;
  font-weight: 700;
}

body[data-ds-dark-theme] .cs-lora-mounted-tag {
  background: rgba(167, 139, 250, 0.2);
  color: #ddd6fe;
}

/* Confirmation Ticket Modal inside Drawer */
.cs-lora-ticket-overlay {
  position: absolute;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 14px;
  background: rgba(15, 23, 42, 0.56);
  backdrop-filter: blur(4px);
}

body[data-ds-dark-theme] .cs-lora-ticket-overlay {
  background: rgba(0, 0, 0, 0.72);
}

.cs-lora-ticket-card {
  width: min(490px, 100%);
  max-height: 92%;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: 14px;
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  border: 1px solid var(--cs-border-strong);
  box-shadow: var(--cs-shadow-panel);
}

.cs-lora-ticket-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.cs-lora-ticket-title {
  margin: 6px 0 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--cs-text-primary);
}

.cs-lora-ticket-preview {
  display: flex;
  gap: 12px;
  align-items: stretch;
}

.cs-lora-ticket-grid {
  flex: 1;
  min-width: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.cs-lora-ticket-cell {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  font-size: 12px;
}

.cs-lora-ticket-label {
  font-size: 10.5px;
  color: var(--cs-text-tertiary);
}

.cs-lora-text-ok {
  color: var(--cs-state-ok);
}

.cs-lora-text-err {
  color: var(--cs-state-error);
}

.cs-lora-ticket-path-box {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  font-size: 11.5px;
  word-break: break-all;
}

.cs-lora-ticket-triggers {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-lora-ticket-triggers-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.cs-lora-ticket-mount-opts {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid rgba(124, 58, 237, 0.34);
  background: rgba(124, 58, 237, 0.08);
  font-size: 12px;
}

body[data-ds-dark-theme] .cs-lora-ticket-mount-opts {
  background: rgba(124, 58, 237, 0.18);
}

.cs-lora-ticket-check {
  display: flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
  font-weight: 600;
}

.cs-lora-ticket-weight {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-lora-ticket-weight input[type="range"] {
  flex: 1;
}

.cs-lora-ticket-incompat-warn {
  padding: 9px 11px;
  border-radius: 9px;
  border: 1px solid rgba(217, 119, 6, 0.42);
  background: rgba(254, 243, 199, 0.72);
  color: #78350f;
  font-size: 12px;
}

body[data-ds-dark-theme] .cs-lora-ticket-incompat-warn {
  background: rgba(120, 53, 15, 0.34);
  color: #fef3c7;
}

.cs-lora-ticket-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 4px;
}

.cs-lora-ticket-cancel {
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  border-radius: 8px;
  padding: 7px 14px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-lora-ticket-submit {
  border: 0;
  border-radius: 8px;
  padding: 7px 16px;
  background: #059669;
  color: #ffffff;
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
}

.cs-lora-ticket-submit:hover {
  background: #047857;
}

.cs-lora-ticket-submit:disabled {
  opacity: 0.65;
  cursor: wait;
}

@container (max-width: 520px) {
  .cs-lora-card {
    flex-direction: column;
  }
  .cs-lora-cover {
    width: 120px;
    height: 160px;
  }
  .cs-lora-ticket-card {
    padding: 12px;
    gap: 9px;
  }
  .cs-lora-ticket-preview {
    flex-direction: row;
    gap: 10px;
    align-items: flex-start;
  }
  .cs-lora-cover--lg {
    width: 92px;
    height: 123px;
  }
  .cs-lora-cover--lg .cs-lora-ext-tag {
    font-size: 8.5px;
    padding: 1px 4px;
    left: 4px;
  }
  .cs-lora-ticket-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }
  .cs-lora-ticket-cell {
    padding: 6px 8px;
    font-size: 11px;
  }
}

/* ---------------- T007: Cloud-First ai-toolkit LoRA Training Drawer ---------------- */
.cs-pill--train {
  border-color: rgba(2, 132, 199, 0.38);
  background: rgba(2, 132, 199, 0.1);
  color: #0369a1;
  font-weight: 600;
}

.cs-pill--train:hover {
  background: rgba(2, 132, 199, 0.18);
}

.cs-pill--train-open {
  background: var(--cs-mod-image-fill);
  border-color: var(--cs-mod-image-border);
  color: #ffffff;
}

body[data-ds-dark-theme] .cs-pill--train {
  border-color: rgba(56, 189, 248, 0.42);
  background: rgba(2, 132, 199, 0.22);
  color: #bae6fd;
}

body[data-ds-dark-theme] .cs-pill--train-open {
  background: var(--cs-mod-image-fill);
  border-color: var(--cs-mod-image-border);
  color: #ffffff;
}

.cs-train-unread-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  corner-shape: round;
  background: #0284c7;
  color: #ffffff;
  font-size: 10px;
  font-weight: 700;
}

.cs-pill--train-open .cs-train-unread-badge {
  background: rgba(255, 255, 255, 0.25);
}

.cs-train-drawer-backdrop {
  position: absolute;
  inset: 0;
  z-index: 46;
  display: flex;
  justify-content: flex-end;
  background: rgba(15, 23, 42, 0.4);
  backdrop-filter: blur(4px);
}

body[data-ds-dark-theme] .cs-train-drawer-backdrop {
  background: rgba(0, 0, 0, 0.6);
}

.cs-train-drawer {
  position: relative;
  width: min(650px, 100%);
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  border-left: 1px solid var(--cs-border-strong);
  box-shadow: var(--cs-shadow-panel);
  overflow: hidden;
  container-type: inline-size;
}

.cs-train-drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 13px 16px 11px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  flex-shrink: 0;
}

.cs-train-head-title-wrap {
  min-width: 0;
  flex: 1;
}

.cs-train-head-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-train-emblem {
  font-size: 16px;
  line-height: 1;
}

.cs-train-head-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--cs-text-primary);
}

.cs-train-cloud-pill {
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 700;
  background: rgba(5, 150, 105, 0.14);
  color: #047857;
  border: 1px solid rgba(5, 150, 105, 0.34);
}

body[data-ds-dark-theme] .cs-train-cloud-pill {
  background: rgba(16, 185, 129, 0.22);
  color: #6ee7b7;
  border-color: rgba(52, 211, 153, 0.38);
}

.cs-train-lock-pill {
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 700;
  background: rgba(217, 119, 6, 0.14);
  color: #b45309;
  border: 1px solid rgba(217, 119, 6, 0.34);
}

body[data-ds-dark-theme] .cs-train-lock-pill {
  background: rgba(245, 158, 11, 0.22);
  color: #fde68a;
  border-color: rgba(251, 191, 36, 0.38);
}

.cs-train-head-sub {
  margin: 4px 0 0;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
  line-height: 1.4;
}

.cs-train-stepper {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  padding: 9px 14px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  flex-shrink: 0;
}

.cs-train-step-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 7px 8px;
  border-radius: 9px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-secondary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  min-width: 0;
  transition: border-color 120ms ease, background 120ms ease, color 120ms ease;
}

.cs-train-step-btn:hover {
  background: var(--cs-surface-hover);
  color: var(--cs-text-primary);
}

.cs-train-step-btn--active {
  border-color: #0284c7;
  background: rgba(2, 132, 199, 0.12);
  color: #0369a1;
}

body[data-ds-dark-theme] .cs-train-step-btn--active {
  border-color: #38bdf8;
  background: rgba(2, 132, 199, 0.24);
  color: #e0f2fe;
}

.cs-train-step-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  border-radius: 50%;
  corner-shape: round;
  background: var(--cs-border-subtle);
  color: var(--cs-text-primary);
  font-size: 11px;
  font-weight: 700;
}

.cs-train-step-btn--active .cs-train-step-num {
  background: #0284c7;
  color: #ffffff;
}

.cs-train-step-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-train-step-badge {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10px;
  font-weight: 700;
  background: var(--cs-surface-hover);
  color: var(--cs-text-secondary);
}

.cs-train-error-bar {
  padding: 9px 14px;
  border-bottom: 1px solid rgba(220, 38, 38, 0.35);
  background: rgba(254, 226, 226, 0.85);
  color: #991b1b;
  font-size: 12px;
  font-weight: 600;
  flex-shrink: 0;
}

body[data-ds-dark-theme] .cs-train-error-bar {
  background: rgba(127, 29, 29, 0.42);
  color: #fecaca;
}

.cs-train-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.cs-train-stage {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.cs-train-empty-box {
  padding: 28px 16px;
  border-radius: 12px;
  border: 1px dashed var(--cs-border-strong);
  background: var(--cs-surface-card);
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  color: var(--cs-text-secondary);
}

.cs-train-config-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border-radius: 11px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-train-config-row {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: flex-end;
}

.cs-train-field-group {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.cs-train-field-group--grow {
  flex: 1;
  min-width: 210px;
}

.cs-train-field-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--cs-text-secondary);
}

.cs-train-arch-seg {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 9px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
}

.cs-train-arch-btn {
  border: 0;
  background: transparent;
  color: var(--cs-text-secondary);
  border-radius: 7px;
  padding: 5px 9px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-train-arch-btn--krea2 {
  background: #3b5bdb;
  color: #ffffff;
}

.cs-train-arch-btn--illustrious {
  background: #be185d;
  color: #ffffff;
}

.cs-train-inline-input-row {
  display: flex;
  gap: 6px;
  align-items: center;
}

.cs-train-text-input {
  flex: 1;
  min-width: 0;
  height: 31px;
  padding: 0 9px;
  border-radius: 8px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  font-size: 12px;
}

.cs-train-text-input:focus {
  outline: 2px solid var(--cs-focus-ring);
  outline-offset: 1px;
}

.cs-train-slug-preview {
  font-size: 11px;
  color: var(--cs-text-tertiary);
  word-break: break-all;
}

.cs-train-dropzone {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 12px;
  border-radius: 12px;
  border: 1.5px dashed var(--cs-border-strong);
  background: var(--cs-surface-card);
  transition: border-color 140ms ease, background 140ms ease;
}

.cs-train-dropzone--over {
  border-color: #0284c7;
  background: rgba(2, 132, 199, 0.08);
}

.cs-train-drop-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12.5px;
}

.cs-train-drop-hint {
  font-size: 11px;
  color: var(--cs-text-secondary);
}

.cs-train-import-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.cs-train-source-btn {
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-train-source-btn:hover:not(:disabled) {
  background: var(--cs-surface-hover);
}

.cs-train-source-btn--ai {
  border-color: rgba(2, 132, 199, 0.42);
  background: rgba(2, 132, 199, 0.1);
  color: #0369a1;
}

body[data-ds-dark-theme] .cs-train-source-btn--ai {
  background: rgba(2, 132, 199, 0.22);
  color: #bae6fd;
}

.cs-train-source-btn--synth {
  border-color: rgba(124, 58, 237, 0.42);
  background: rgba(124, 58, 237, 0.1);
  color: #6d28d9;
}

body[data-ds-dark-theme] .cs-train-source-btn--synth {
  background: rgba(124, 58, 237, 0.22);
  color: #ddd6fe;
}

.cs-train-source-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.cs-train-folder-row {
  display: flex;
  gap: 6px;
  align-items: center;
}

.cs-train-curation-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-train-curation-stats {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.cs-train-count-pill {
  padding: 2px 9px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11.5px;
  font-weight: 700;
}

.cs-train-count--ideal {
  background: rgba(5, 150, 105, 0.16);
  color: #047857;
}

body[data-ds-dark-theme] .cs-train-count--ideal {
  background: rgba(16, 185, 129, 0.24);
  color: #6ee7b7;
}

.cs-train-count--warn {
  background: rgba(217, 119, 6, 0.16);
  color: #b45309;
}

body[data-ds-dark-theme] .cs-train-count--warn {
  background: rgba(245, 158, 11, 0.24);
  color: #fde68a;
}

.cs-train-count--empty {
  background: var(--cs-surface-hover);
  color: var(--cs-text-secondary);
}

.cs-train-target-hint {
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-train-grid-empty {
  padding: 24px 16px;
  border-radius: 11px;
  border: 1px dashed var(--cs-border-subtle);
  background: var(--cs-surface-card);
  text-align: center;
  color: var(--cs-text-secondary);
  font-size: 12.5px;
}

.cs-train-grid-empty p {
  margin: 0;
  line-height: 1.55;
}

.cs-train-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(175px, 1fr));
  gap: 10px;
}

.cs-train-img-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: 10px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  min-width: 0;
  transition: opacity 130ms ease, border-color 130ms ease;
}

.cs-train-img-card--included {
  border-color: rgba(5, 150, 105, 0.36);
}

.cs-train-img-card--excluded {
  opacity: 0.62;
  border-style: dashed;
}

.cs-train-img-thumb-wrap {
  position: relative;
  width: 100%;
  aspect-ratio: 4 / 3;
  border-radius: 7px;
  overflow: hidden;
  background: linear-gradient(145deg, #1e293b 0%, #334155 100%);
}

.cs-train-img-thumb {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.cs-train-img-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  color: #cbd5e1;
  font-size: 12px;
}

.cs-train-src-pill {
  position: absolute;
  top: 5px;
  left: 5px;
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 9.5px;
  font-weight: 700;
  color: #ffffff;
  background: rgba(15, 23, 42, 0.78);
}

.cs-train-src-pill--ai_web_ref {
  background: rgba(2, 132, 199, 0.86);
}

.cs-train-src-pill--local_synth_multiview {
  background: rgba(124, 58, 237, 0.86);
}

.cs-train-res-pill {
  position: absolute;
  bottom: 5px;
  right: 5px;
  padding: 1px 5px;
  border-radius: 5px;
  font-size: 9.5px;
  font-weight: 700;
  color: #f8fafc;
  background: rgba(15, 23, 42, 0.78);
}

.cs-train-img-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.cs-train-include-check {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-train-img-meta-right {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.cs-train-verified-tag {
  font-size: 10px;
  font-weight: 700;
  color: #059669;
}

body[data-ds-dark-theme] .cs-train-verified-tag {
  color: #34d399;
}

.cs-train-del-btn {
  border: 0;
  background: transparent;
  color: var(--cs-text-tertiary);
  cursor: pointer;
  padding: 2px 4px;
  border-radius: 5px;
  font-size: 11px;
}

.cs-train-del-btn:hover {
  background: rgba(220, 38, 38, 0.12);
  color: #dc2626;
}

.cs-train-crop-hint {
  font-size: 10.5px;
  color: var(--cs-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-train-quality-warn {
  padding: 4px 6px;
  border-radius: 6px;
  font-size: 10px;
  background: rgba(254, 243, 199, 0.8);
  color: #92400e;
}

body[data-ds-dark-theme] .cs-train-quality-warn {
  background: rgba(120, 53, 15, 0.4);
  color: #fde68a;
}

.cs-train-caption-box {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cs-train-caption-input {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  min-height: 44px;
  padding: 5px 7px;
  border-radius: 7px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  font-family: inherit;
  font-size: 11px;
  line-height: 1.38;
}

.cs-train-caption-input:focus {
  outline: 2px solid var(--cs-focus-ring);
  outline-offset: 0;
}

.cs-train-caption-save {
  align-self: flex-end;
  border: 0;
  border-radius: 6px;
  padding: 2px 8px;
  background: #0284c7;
  color: #ffffff;
  font-size: 10.5px;
  font-weight: 700;
  cursor: pointer;
}

/* Stage 2: Approval Sheet & Cost / Risk Precheck */
.cs-train-lock-banner {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid rgba(217, 119, 6, 0.42);
  background: rgba(254, 243, 199, 0.65);
  color: #78350f;
  font-size: 12px;
}

body[data-ds-dark-theme] .cs-train-lock-banner {
  background: rgba(120, 53, 15, 0.34);
  color: #fef3c7;
}

.cs-train-lock-banner p {
  margin: 3px 0 0;
  font-size: 11.5px;
  line-height: 1.45;
}

.cs-train-lock-icon {
  font-size: 16px;
  line-height: 1.2;
}

.cs-train-unconfirmed-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 9px 11px;
  border-radius: 9px;
  border: 1px solid rgba(220, 38, 38, 0.36);
  background: rgba(254, 226, 226, 0.72);
  color: #991b1b;
  font-size: 12px;
  font-weight: 600;
}

body[data-ds-dark-theme] .cs-train-unconfirmed-banner {
  background: rgba(127, 29, 29, 0.36);
  color: #fecaca;
}

.cs-train-metrics-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 9px;
}

.cs-train-metric-cell {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  min-width: 0;
}

.cs-train-metric-cell--cost {
  border-color: rgba(5, 150, 105, 0.42);
  background: rgba(5, 150, 105, 0.08);
}

body[data-ds-dark-theme] .cs-train-metric-cell--cost {
  background: rgba(16, 185, 129, 0.14);
}

.cs-train-metric-label {
  font-size: 11px;
  color: var(--cs-text-tertiary);
}

.cs-train-metric-val {
  font-size: 16px;
  font-weight: 700;
  color: var(--cs-text-primary);
  display: flex;
  align-items: baseline;
  gap: 5px;
}

.cs-train-currency-tag {
  font-size: 11px;
  font-weight: 600;
  color: var(--cs-text-secondary);
}

.cs-train-metric-sub {
  font-size: 11px;
  color: var(--cs-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-train-cloud-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: 11px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-train-cloud-panel--selected {
  border-color: rgba(5, 150, 105, 0.45);
}

.cs-train-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 13px;
}

.cs-train-rec-tag {
  margin-left: 7px;
  padding: 2px 7px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 700;
  background: rgba(5, 150, 105, 0.14);
  color: #047857;
}

body[data-ds-dark-theme] .cs-train-rec-tag {
  background: rgba(16, 185, 129, 0.22);
  color: #6ee7b7;
}

.cs-train-provider-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px;
}

.cs-train-provider-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  text-align: left;
  cursor: pointer;
  font-size: 12px;
}

.cs-train-provider-btn span {
  font-size: 10.5px;
  color: var(--cs-text-secondary);
}

.cs-train-provider-btn--active {
  border-color: #059669;
  background: rgba(5, 150, 105, 0.12);
}

body[data-ds-dark-theme] .cs-train-provider-btn--active {
  border-color: #34d399;
  background: rgba(16, 185, 129, 0.2);
}

.cs-train-hyper-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
}

.cs-train-hyper-group {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.cs-train-chip-row {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
}

.cs-train-chip-btn {
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-secondary);
  border-radius: 7px;
  padding: 4px 9px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-train-chip-btn--active {
  border-color: #0284c7;
  background: rgba(2, 132, 199, 0.14);
  color: #0369a1;
}

body[data-ds-dark-theme] .cs-train-chip-btn--active {
  border-color: #38bdf8;
  background: rgba(2, 132, 199, 0.26);
  color: #e0f2fe;
}

.cs-train-cost-breakdown {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 10px 11px;
  border-radius: 9px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  font-size: 12px;
}

.cs-train-cost-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--cs-text-secondary);
}

.cs-train-cost-line > :first-child {
  min-width: 0;
}

.cs-train-cost-line > :last-child {
  white-space: nowrap;
  flex-shrink: 0;
}

.cs-train-cost-line--total {
  padding-top: 6px;
  margin-top: 2px;
  border-top: 1px dashed var(--cs-border-subtle);
  color: var(--cs-text-primary);
  font-size: 13px;
}

.cs-train-cost-note {
  font-size: 11px;
  color: var(--cs-text-tertiary);
  line-height: 1.4;
}

.cs-train-yaml-details {
  border: 1px solid var(--cs-border-subtle);
  border-radius: 9px;
  background: var(--cs-bg-canvas);
  overflow: hidden;
}

.cs-train-yaml-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.cs-train-yaml-hint {
  font-size: 11px;
  font-weight: 500;
  color: var(--cs-text-tertiary);
}

.cs-train-yaml-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-top: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  font-size: 11px;
  color: var(--cs-text-secondary);
}

.cs-train-yaml-pre {
  margin: 0;
  padding: 10px 12px;
  border-top: 1px solid var(--cs-border-subtle);
  background: rgba(15, 23, 42, 0.04);
  font-size: 11px;
  line-height: 1.45;
  overflow-x: auto;
  max-height: 220px;
}

body[data-ds-dark-theme] .cs-train-yaml-pre {
  background: rgba(0, 0, 0, 0.34);
}

/* Local ROCm Reserved Precheck Accordion */
.cs-train-local-details {
  border-radius: 11px;
  border: 1px solid rgba(220, 38, 38, 0.34);
  background: var(--cs-surface-card);
  overflow: hidden;
}

.cs-train-local-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 12px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.cs-train-risk-pill {
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 700;
}

.cs-train-risk-pill--critical {
  background: rgba(220, 38, 38, 0.16);
  color: #b91c1c;
}

body[data-ds-dark-theme] .cs-train-risk-pill--critical {
  background: rgba(239, 68, 68, 0.25);
  color: #fca5a5;
}

.cs-train-risk-pill--elevated {
  background: rgba(217, 119, 6, 0.16);
  color: #b45309;
}

body[data-ds-dark-theme] .cs-train-risk-pill--elevated {
  background: rgba(245, 158, 11, 0.24);
  color: #fde68a;
}

.cs-train-local-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 12px 12px;
  border-top: 1px solid var(--cs-border-subtle);
}

.cs-train-hw-meters {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-train-hw-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-train-hw-row > :last-child {
  white-space: nowrap;
  flex-shrink: 0;
}

.cs-train-meter-track {
  height: 7px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-border-subtle);
  overflow: hidden;
}

.cs-train-meter-fill {
  height: 100%;
  border-radius: 999px;
  corner-shape: round;
}

.cs-train-meter-fill--danger {
  background: linear-gradient(90deg, #f97316 0%, #dc2626 100%);
}

.cs-train-meter-fill--warn {
  background: linear-gradient(90deg, #eab308 0%, #ea580c 100%);
}

.cs-train-risk-alert {
  padding: 9px 11px;
  border-radius: 9px;
  font-size: 11.5px;
  line-height: 1.5;
  font-weight: 600;
}

.cs-train-risk-alert--critical {
  border: 1px solid rgba(220, 38, 38, 0.42);
  background: rgba(254, 226, 226, 0.78);
  color: #991b1b;
}

body[data-ds-dark-theme] .cs-train-risk-alert--critical {
  background: rgba(127, 29, 29, 0.42);
  color: #fecaca;
}

.cs-train-risk-alert--elevated {
  border: 1px solid rgba(217, 119, 6, 0.42);
  background: rgba(254, 243, 199, 0.75);
  color: #78350f;
}

body[data-ds-dark-theme] .cs-train-risk-alert--elevated {
  background: rgba(120, 53, 15, 0.38);
  color: #fef3c7;
}

.cs-train-local-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.cs-train-risk-ack-check {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid rgba(220, 38, 38, 0.36);
  background: rgba(220, 38, 38, 0.08);
  font-size: 11.5px;
  line-height: 1.4;
  cursor: pointer;
}

/* Stage 3: Live Progress + Verified Artifact Card */
.cs-train-progress-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: 11px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-train-progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cs-train-progress-head > div {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
}

.cs-train-progress-title {
  font-size: 13px;
}

.cs-train-status-pill {
  padding: 2px 9px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  font-weight: 700;
  background: rgba(2, 132, 199, 0.14);
  color: #0369a1;
}

body[data-ds-dark-theme] .cs-train-status-pill {
  background: rgba(2, 132, 199, 0.26);
  color: #bae6fd;
}

.cs-train-status-pill--completed {
  background: rgba(5, 150, 105, 0.16);
  color: #047857;
}

body[data-ds-dark-theme] .cs-train-status-pill--completed {
  background: rgba(16, 185, 129, 0.25);
  color: #6ee7b7;
}

.cs-train-status-pill--failed {
  background: rgba(220, 38, 38, 0.16);
  color: #b91c1c;
}

body[data-ds-dark-theme] .cs-train-status-pill--failed {
  background: rgba(239, 68, 68, 0.26);
  color: #fca5a5;
}

.cs-train-status-pill--cancelling {
  background: rgba(217, 119, 6, 0.18);
  color: #b45309;
}

body[data-ds-dark-theme] .cs-train-status-pill--cancelling {
  background: rgba(245, 158, 11, 0.28);
  color: #fde68a;
}

.cs-train-progress-bar-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
}

.cs-train-progress-track {
  flex: 1;
  height: 9px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-border-subtle);
  overflow: hidden;
}

.cs-train-progress-fill {
  height: 100%;
  border-radius: 999px;
  corner-shape: round;
  background: linear-gradient(90deg, #0284c7 0%, #3b5bdb 100%);
  transition: width 200ms ease;
}

.cs-train-progress-fill--done {
  background: linear-gradient(90deg, #059669 0%, #10b981 100%);
}

.cs-train-progress-fill--err {
  background: #dc2626;
}

.cs-train-progress-pct {
  font-size: 12px;
  font-weight: 700;
  min-width: 36px;
  text-align: right;
}

.cs-train-telemetry-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11px;
  color: var(--cs-text-secondary);
}

.cs-train-telemetry-chips span {
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--cs-bg-canvas);
  border: 1px solid var(--cs-border-subtle);
}

.cs-train-artifact-card {
  display: flex;
  flex-direction: column;
  gap: 9px;
  padding: 13px;
  border-radius: 12px;
  border: 1.5px solid rgba(5, 150, 105, 0.5);
  background: rgba(5, 150, 105, 0.08);
}

body[data-ds-dark-theme] .cs-train-artifact-card {
  background: rgba(16, 185, 129, 0.14);
}

.cs-train-artifact-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-train-safe-badge {
  padding: 2px 9px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  font-weight: 700;
  background: #059669;
  color: #ffffff;
}

.cs-train-superseded-badge {
  padding: 2px 9px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  font-weight: 700;
  background: #d97706;
  color: #ffffff;
}

.cs-train-superseded-note {
  padding: 7px 10px;
  border-radius: 8px;
  font-size: 11.5px;
  line-height: 1.45;
  background: rgba(217, 119, 6, 0.14);
  border: 1px solid rgba(217, 119, 6, 0.45);
  color: var(--cs-text-primary);
}

.cs-train-arch-mini {
  padding: 2px 7px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 700;
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  border: 1px solid var(--cs-border-subtle);
}

.cs-train-artifact-path {
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--cs-bg-canvas);
  border: 1px solid var(--cs-border-subtle);
  font-size: 11.5px;
  word-break: break-all;
}

.cs-train-artifact-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11px;
  color: var(--cs-text-secondary);
}

.cs-train-verify-btn {
  border: 0;
  border-radius: 9px;
  padding: 10px 14px;
  background: linear-gradient(135deg, #059669 0%, #0284c7 100%);
  color: #ffffff;
  font-size: 13px;
  font-weight: 700;
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(5, 150, 105, 0.25);
}

.cs-train-verify-btn:hover:not(:disabled) {
  filter: brightness(1.06);
}

.cs-train-verify-btn:disabled {
  opacity: 0.65;
  cursor: wait;
}

.cs-train-log-wrap {
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  overflow: hidden;
}

.cs-train-log-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 11px;
  border-bottom: 1px solid var(--cs-border-subtle);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--cs-text-secondary);
}

.cs-train-log-box {
  margin: 0;
  padding: 10px 12px;
  font-size: 11px;
  line-height: 1.5;
  max-height: 210px;
  overflow-y: auto;
  white-space: pre-wrap;
  word-break: break-word;
  background: rgba(15, 23, 42, 0.04);
  color: var(--cs-text-primary);
}

body[data-ds-dark-theme] .cs-train-log-box {
  background: rgba(0, 0, 0, 0.36);
}

/* Shared Buttons & Sticky Footer */
.cs-train-mini-btn {
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  border-radius: 7px;
  padding: 4px 10px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.cs-train-mini-btn:hover:not(:disabled) {
  background: var(--cs-surface-hover);
}

.cs-train-mini-btn--emerald {
  border-color: rgba(5, 150, 105, 0.45);
  background: rgba(5, 150, 105, 0.12);
  color: #047857;
}

body[data-ds-dark-theme] .cs-train-mini-btn--emerald {
  background: rgba(16, 185, 129, 0.22);
  color: #6ee7b7;
}

.cs-train-mini-btn--danger {
  border-color: rgba(220, 38, 38, 0.45);
  background: rgba(220, 38, 38, 0.12);
  color: #b91c1c;
}

body[data-ds-dark-theme] .cs-train-mini-btn--danger {
  background: rgba(239, 68, 68, 0.22);
  color: #fca5a5;
}

.cs-train-mini-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.cs-train-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 11px 16px;
  border-top: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  flex-shrink: 0;
}

.cs-train-footer-note {
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-train-primary-btn {
  border: 0;
  border-radius: 9px;
  padding: 8px 15px;
  background: #059669;
  color: #ffffff;
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
}

.cs-train-primary-btn:hover:not(:disabled) {
  background: #047857;
}

.cs-train-primary-btn--danger {
  background: #dc2626;
}

.cs-train-primary-btn--danger:hover:not(:disabled) {
  background: #b91c1c;
}

.cs-train-primary-btn:disabled {
  opacity: 0.52;
  cursor: not-allowed;
}

.cs-train-secondary-btn {
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  border-radius: 9px;
  padding: 7px 13px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.cs-train-secondary-btn:hover:not(:disabled) {
  background: var(--cs-surface-hover);
}

/* Narrow 460px Right-Dock Responsive Rules */
@container (max-width: 520px) {
  .cs-train-drawer-head {
    padding: 10px 12px 9px;
  }
  .cs-train-stepper {
    padding: 7px 10px;
    gap: 4px;
  }
  .cs-train-step-btn {
    padding: 6px 5px;
    font-size: 11px;
    gap: 4px;
  }
  .cs-train-step-badge {
    display: none;
  }
  .cs-train-body {
    padding: 10px 12px;
    gap: 10px;
  }
  .cs-train-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .cs-train-metrics-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 7px;
  }
  .cs-train-metric-val {
    font-size: 14px;
  }
  .cs-train-provider-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }
  .cs-train-footer {
    padding: 9px 12px;
  }
  .cs-train-primary-btn {
    width: 100%;
    text-align: center;
  }
}

/* ==================== T011: Environment Setup Drawer & Smart Banner ==================== */
.cs-pill--clickable {
  cursor: pointer;
}

.cs-pill--clickable:hover {
  background: var(--cs-surface-hover);
}

.cs-pill--env-cta {
  background: rgba(5, 150, 105, 0.14);
  border-color: rgba(5, 150, 105, 0.42);
  color: #065f46;
  font-weight: 600;
}

body[data-ds-dark-theme] .cs-pill--env-cta {
  background: rgba(16, 185, 129, 0.24);
  border-color: rgba(52, 211, 153, 0.52);
  color: #ecfdf5;
}

.cs-env-guidance-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 6px 12px;
  border-bottom: 1px solid rgba(5, 150, 105, 0.28);
  background: linear-gradient(90deg, rgba(5, 150, 105, 0.11), rgba(59, 91, 219, 0.08));
  font-size: 12px;
  flex-shrink: 0;
}

body[data-ds-dark-theme] .cs-env-guidance-banner {
  background: linear-gradient(90deg, rgba(16, 185, 129, 0.16), rgba(99, 142, 255, 0.14));
  border-bottom-color: rgba(52, 211, 153, 0.3);
}

.cs-env-guidance-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.cs-env-banner-close {
  border: none;
  background: transparent;
  color: var(--cs-text-secondary);
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 6px;
  font-size: 12px;
}

.cs-env-banner-close:hover {
  background: var(--cs-surface-hover);
}

.cs-drawer-backdrop {
  position: absolute;
  inset: 0;
  z-index: 46;
  display: flex;
  justify-content: flex-end;
  background: rgba(15, 23, 42, 0.38);
  backdrop-filter: blur(4px);
}

body[data-ds-dark-theme] .cs-drawer-backdrop {
  background: rgba(0, 0, 0, 0.58);
}

.cs-drawer-panel.cs-env-drawer {
  position: relative;
  width: min(640px, 100%);
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  border-left: 1px solid var(--cs-border-strong);
  box-shadow: var(--cs-shadow-panel);
  overflow: hidden;
}

.cs-drawer-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px 10px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  flex-shrink: 0;
}

.cs-drawer-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.cs-drawer-title {
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 14px;
  font-weight: 700;
}

.cs-env-title-emblem {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 6px;
  background: var(--cs-mod-vae-fill);
  color: #ffffff;
  font-size: 12px;
  font-weight: 700;
  flex-shrink: 0;
}

.cs-drawer-close {
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-secondary);
  border-radius: 8px;
  width: 28px;
  height: 28px;
  cursor: pointer;
  flex-shrink: 0;
}

.cs-drawer-close:hover {
  background: var(--cs-surface-hover);
}

.cs-env-subchips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-env-badge,
.cs-env-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-env-badge--attached,
.cs-env-chip--ok {
  background: rgba(5, 150, 105, 0.14);
  border-color: rgba(5, 150, 105, 0.36);
  color: var(--cs-state-ok);
}

.cs-env-badge--ready {
  background: rgba(59, 91, 219, 0.14);
  border-color: rgba(59, 91, 219, 0.36);
  color: var(--cs-accent-primary);
}

.cs-drawer-tabs {
  display: flex;
  gap: 4px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  overflow-x: auto;
  flex-shrink: 0;
}

.cs-drawer-tab {
  border: 1px solid transparent;
  background: transparent;
  color: var(--cs-text-secondary);
  padding: 5px 10px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}

.cs-drawer-tab--active {
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  border-color: var(--cs-border-strong);
}

.cs-drawer-alert--error {
  margin: 8px 12px 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(220, 38, 38, 0.12);
  border: 1px solid rgba(220, 38, 38, 0.35);
  color: var(--cs-state-error);
  font-size: 12px;
}

.cs-drawer-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px 18px;
}

.cs-env-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cs-env-mode-card,
.cs-env-action-box,
.cs-env-distro-card,
.cs-env-info-banner {
  border: 1px solid var(--cs-border-subtle);
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--cs-surface-card);
}

.cs-env-mode-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.cs-env-mode-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  text-align: left;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  cursor: pointer;
  font-size: 12px;
}

.cs-env-mode-btn span {
  font-size: 11px;
  color: var(--cs-text-secondary);
}

.cs-env-mode-btn--active {
  border-color: var(--cs-accent-primary);
  box-shadow: 0 0 0 1px var(--cs-accent-primary) inset;
}

.cs-env-disk-box {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-env-disk-label {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-env-ok-text {
  color: var(--cs-state-ok);
  font-weight: 600;
}

.cs-env-vol-pills,
.cs-env-quick-bar,
.cs-env-cat-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-pill--vol-active,
.cs-env-cat-pill--active {
  border-color: var(--cs-accent-primary) !important;
  background: rgba(59, 91, 219, 0.13) !important;
  color: var(--cs-accent-primary) !important;
  font-weight: 700;
}

.cs-env-cat-pill {
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-secondary);
  border-radius: 999px;
  corner-shape: round;
  padding: 4px 10px;
  font-size: 11.5px;
  cursor: pointer;
}

.cs-env-input {
  width: 100%;
  padding: 6px 9px;
  border-radius: 7px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  font-size: 12px;
}

.cs-env-import {
  min-width: 0;
  padding: 6px 9px;
  background: var(--dsw-alias-card-fill, var(--cs-surface-card));
  border: 1px solid var(--dsw-alias-border-l2, var(--cs-border-subtle));
  border-radius: 8px;
  color: var(--dsw-alias-label-primary, var(--cs-text-primary));
  font-size: 12px;
}

.cs-env-import summary { cursor: pointer; }
.cs-env-import form {
  display: flex;
  gap: 6px;
  align-items: flex-end;
  flex-wrap: wrap;
  margin-top: 8px;
}

.cs-env-import label {
  min-width: 0;
  flex: 1 1 190px;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-secondary, var(--cs-text-secondary));
}

.cs-env-import button, .cs-env-pack-card .cs-env-input, .cs-env-input.cs-env-path {
  min-width: 0;
  box-sizing: border-box;
  max-width: 100%;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l2, var(--cs-border-subtle));
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2, var(--cs-surface-elevated));
  color: var(--dsw-alias-label-primary, var(--cs-text-primary));
}

.cs-env-import button { cursor: pointer; font: inherit; }
.cs-env-import button:disabled { cursor: wait; }
.cs-env-import button:hover { border-color: currentColor; }
.cs-env-pack-check, .cs-env-pack-card, .cs-env-pack-tags { min-width: 0; overflow-wrap: anywhere; }
.cs-env-route { display: flex; gap: 4px; flex-wrap: wrap; }
.cs-env-route .cs-env-fit--smooth_fit { color: color-mix(in srgb, var(--cs-accent-primary) 72%, black); }
body[data-ds-dark-theme] .cs-env-route .cs-env-fit--smooth_fit { color: color-mix(in srgb, var(--cs-accent-primary) 65%, white); }
.cs-env-route .cs-env-fit--recommended_best { color: color-mix(in srgb, var(--cs-state-ok) 55%, black); }
.cs-env-route .cs-env-fit--swap_warning, .cs-env-route .cs-env-fit--blackwell_exclusive {
  color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #a95400) 60%, black);
}
body[data-ds-dark-theme] .cs-env-route .cs-env-fit--recommended_best { color: color-mix(in srgb, var(--cs-state-ok) 60%, white); }
body[data-ds-dark-theme] .cs-env-route .cs-env-fit--swap_warning,
body[data-ds-dark-theme] .cs-env-route .cs-env-fit--blackwell_exclusive {
  color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #ffb146) 55%, white);
}

.cs-env-pack-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-env-pack-card {
  border: 1px solid var(--cs-border-subtle);
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--cs-surface-elevated);
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: border-color 120ms ease;
}

.cs-env-pack-card--selected {
  border-color: var(--cs-accent-primary);
  background: rgba(59, 91, 219, 0.05);
}

body[data-ds-dark-theme] .cs-env-pack-card--selected {
  background: rgba(99, 142, 255, 0.1);
}

.cs-env-pack-card--installed {
  border-color: rgba(5, 150, 105, 0.4);
}

.cs-env-pack-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-env-pack-check {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
  font-size: 12.5px;
}

.cs-env-pack-desc {
  margin: 0;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-env-pack-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11px;
}

.cs-env-pack-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.cs-env-style-tag,
.cs-env-fit,
.cs-env-dedupe-tag {
  padding: 1px 7px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 600;
}

.cs-env-style-tag {
  background: var(--cs-surface-card);
  border: 1px solid var(--cs-border-subtle);
  color: var(--cs-text-secondary);
}

.cs-env-fit--recommended_best {
  background: rgba(5, 150, 105, 0.15);
  color: var(--cs-state-ok);
}

.cs-env-fit--smooth_fit {
  background: rgba(59, 91, 219, 0.14);
  color: var(--cs-accent-primary);
}

.cs-env-fit--swap_warning,
.cs-env-fit--blackwell_exclusive {
  background: rgba(217, 119, 6, 0.15);
  color: var(--cs-state-warn);
}

.cs-env-dedupe-tag {
  margin-left: 5px;
  background: rgba(5, 150, 105, 0.15);
  color: var(--cs-state-ok);
}

.cs-env-dedupe-inline {
  font-style: normal;
  color: var(--cs-state-ok);
  margin-left: 4px;
}

.cs-env-use-btn {
  border: 1px solid rgba(5, 150, 105, 0.4);
  background: rgba(5, 150, 105, 0.12);
  color: var(--cs-text-primary);
  border-radius: 7px;
  padding: 4px 10px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-env-use-btn:hover {
  background: rgba(5, 150, 105, 0.22);
}

.cs-env-summary-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12px;
}

.cs-env-ticket-card,
.cs-env-progress-card {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-elevated);
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.cs-env-ticket-head,
.cs-env-prog-head,
.cs-env-distro-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
}

.cs-env-ticket-grid {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-env-prog-bar {
  height: 8px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-border-subtle);
  overflow: hidden;
}

.cs-env-prog-fill {
  height: 100%;
  border-radius: 999px;
  corner-shape: round;
  background: linear-gradient(90deg, #3b5bdb, #059669);
  transition: width 180ms ease;
}

.cs-env-stage-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
}

.cs-env-stage {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  color: var(--cs-text-secondary);
}

.cs-env-stage--completed,
.cs-env-stage--skipped {
  color: var(--cs-state-ok);
}

.cs-env-stage--running {
  color: var(--cs-accent-primary);
  font-weight: 600;
}

.cs-env-stage--failed {
  color: var(--cs-state-error);
}

.cs-env-stage-detail {
  font-style: normal;
  opacity: 0.85;
}

.cs-env-log-pre {
  margin: 6px 0 0;
  padding: 8px;
  max-height: 150px;
  overflow-y: auto;
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.08);
  font-size: 11px;
  white-space: pre-wrap;
  word-break: break-all;
}

body[data-ds-dark-theme] .cs-env-log-pre {
  background: rgba(0, 0, 0, 0.4);
}

.cs-env-scan-bar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.cs-env-scan-bar .cs-env-input {
  flex: 1;
  min-width: 200px;
}

.cs-env-distro-paths {
  margin-top: 6px;
  font-size: 11px;
  color: var(--cs-text-secondary);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cs-env-report-grid {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.cs-env-kv {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  font-size: 12px;
}

.cs-env-kv span {
  font-size: 11px;
  color: var(--cs-text-secondary);
}

.cs-env-warn-inline,
.cs-env-tip-inline,
.cs-env-empty {
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 11.5px;
}

.cs-env-warn-inline {
  background: rgba(217, 119, 6, 0.12);
  border: 1px solid rgba(217, 119, 6, 0.32);
  color: var(--cs-state-warn);
}

.cs-env-tip-inline,
.cs-env-empty {
  background: var(--cs-surface-card);
  border: 1px solid var(--cs-border-subtle);
  color: var(--cs-text-secondary);
}

@container (max-width: 520px) {
  .cs-env-mode-row {
    grid-template-columns: minmax(0, 1fr);
  }
  .cs-drawer-tabs {
    padding: 6px 6px;
    gap: 2px;
    overflow-x: hidden;
  }
  .cs-drawer-tab {
    flex: 1 1 0;
    min-width: 0;
    text-align: center;
    padding: 5px 3px;
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}

/* ==================== T012: Reference Preview Strip & Twin GPU Sandbox ==================== */
.cs-upload-trigger {
  display: inline-flex;
  align-items: center;
  cursor: pointer;
  user-select: none;
}

.cs-ref-preview-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.16);
  border: 1px solid rgba(255, 255, 255, 0.18);
}

body[data-ds-dark-theme] .cs-ref-preview-strip {
  background: rgba(0, 0, 0, 0.28);
  border-color: rgba(255, 255, 255, 0.14);
}

.cs-ref-preview-thumb {
  width: 38px;
  height: 38px;
  object-fit: cover;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.32);
  flex-shrink: 0;
}

.cs-ref-preview-meta {
  font-size: 11px;
  color: rgba(255, 255, 255, 0.92);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-twin-filter-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 8px;
}

.cs-twin-profile-grid {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
  max-height: 360px;
  overflow-y: auto;
  padding-right: 2px;
}

.cs-twin-empty-state {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px dashed var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-twin-profile-item {
  display: flex;
  align-items: stretch;
  gap: 6px;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 8px;
  background: var(--cs-surface-elevated);
  transition: border-color 140ms ease, background 140ms ease;
  min-width: 0;
}

.cs-twin-profile-item--active {
  border-color: var(--cs-accent-primary);
  background: rgba(59, 91, 219, 0.09);
}

body[data-ds-dark-theme] .cs-twin-profile-item--active {
  background: rgba(116, 143, 252, 0.14);
}

.cs-twin-profile-btn {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--cs-text-primary);
  padding: 8px 10px;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cs-twin-profile-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  min-width: 0;
}

.cs-twin-profile-title {
  flex: 1 1 180px;
  min-width: 0;
  overflow-wrap: anywhere;
  line-height: 1.35;
}

.cs-twin-profile-badge {
  flex-shrink: 0;
}

.cs-twin-profile-specs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.cs-twin-spec-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  line-height: 1.45;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-secondary);
}

body[data-ds-dark-theme] .cs-twin-spec-pill {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(255, 255, 255, 0.12);
  color: var(--cs-text-secondary);
}

.cs-twin-spec-pill--warn {
  border-color: rgba(217, 119, 6, 0.4);
  background: rgba(217, 119, 6, 0.1);
  color: #b45309;
}

body[data-ds-dark-theme] .cs-twin-spec-pill--warn {
  border-color: rgba(251, 191, 36, 0.42);
  background: rgba(251, 191, 36, 0.14);
  color: #fbbf24;
}

.cs-twin-profile-sub {
  font-size: 11px;
  color: var(--cs-text-secondary);
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.cs-twin-profile-del {
  border: none;
  border-left: 1px solid var(--cs-border-subtle);
  background: transparent;
  color: var(--cs-text-secondary);
  padding: 0 10px;
  cursor: pointer;
  font-size: 13px;
  flex-shrink: 0;
}

.cs-twin-profile-del:hover {
  color: var(--cs-state-error);
}

.cs-twin-custom-form {
  margin-top: 10px;
  padding: 10px;
  border-radius: 8px;
  border: 1px dashed var(--cs-border-strong);
  background: var(--cs-surface-elevated);
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.cs-twin-custom-form .cs-ctrl-label {
  color: var(--cs-text-secondary);
}

.cs-twin-custom-form .cs-well-input,
.cs-twin-custom-form .cs-well-select,
.cs-twin-custom-form .cs-env-input {
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  border-radius: 7px;
  padding: 6px 8px;
  font-size: 12px;
}

.cs-twin-custom-form .cs-well-input::placeholder,
.cs-twin-custom-form .cs-env-input::placeholder {
  color: var(--cs-text-tertiary);
}

.cs-twin-custom-form .cs-well-select option,
.cs-twin-custom-form .cs-well-select optgroup {
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
}

body[data-ds-dark-theme] .cs-twin-custom-form .cs-well-input,
body[data-ds-dark-theme] .cs-twin-custom-form .cs-well-select,
body[data-ds-dark-theme] .cs-twin-custom-form .cs-env-input {
  background: rgba(15, 23, 42, 0.48);
  border-color: var(--cs-border-strong);
  color: var(--cs-text-primary);
}

body[data-ds-dark-theme] .cs-twin-custom-form .cs-well-select option,
body[data-ds-dark-theme] .cs-twin-custom-form .cs-well-select optgroup {
  background: #1d2029;
  color: #eef1f7;
}

.cs-twin-sku-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: 7px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  min-width: 0;
}

body[data-ds-dark-theme] .cs-twin-sku-box {
  background: rgba(255, 255, 255, 0.03);
}

.cs-twin-sku-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.cs-twin-sku-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--cs-text-primary);
}

.cs-twin-sku-controls {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr);
  gap: 6px;
  min-width: 0;
}

.cs-twin-sku-search,
.cs-twin-sku-select {
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
}

.cs-twin-sku-hint {
  display: flex;
  align-items: flex-start;
  gap: 5px;
  font-size: 11px;
  line-height: 1.4;
  color: var(--cs-accent-primary);
}

.cs-twin-form-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr);
  gap: 8px;
  min-width: 0;
}

.cs-twin-field-full {
  grid-column: 1 / -1;
}

.cs-twin-form-grid .cs-ctrl-label,
.cs-twin-metrics-grid .cs-ctrl-label {
  min-width: 0;
  width: 100%;
}

.cs-twin-form-grid .cs-well-select,
.cs-twin-form-grid .cs-env-input,
.cs-twin-metrics-grid .cs-well-input {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
}

.cs-twin-metrics-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  min-width: 0;
}

.cs-twin-toggle-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  cursor: pointer;
  font-size: 11.5px;
  color: var(--cs-text-primary);
}

.cs-twin-toggle-row input[type='checkbox'] {
  margin-top: 2px;
  flex-shrink: 0;
}

.cs-twin-toggle-row span {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.cs-twin-toggle-row small {
  font-size: 10.5px;
  color: var(--cs-text-secondary);
  line-height: 1.35;
}

@container (max-width: 520px) {
  .cs-twin-sku-controls,
  .cs-twin-form-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .cs-twin-metrics-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }
}

/* ---------------- UI/UX Decluttering & Typography Polish ---------------- */
.cs-ui-icon {
  flex-shrink: 0;
  display: inline-block;
  vertical-align: -2px;
}

.cs-pill--env-unified {
  gap: 6px;
}

.cs-env-pill-state {
  font-weight: 600;
}

.cs-env-pill-sep {
  color: var(--cs-text-tertiary);
}

.cs-env-pill-sub {
  color: var(--cs-text-secondary);
}

.cs-compute-menu-wrap {
  position: relative;
  display: inline-flex;
}

.cs-compute-count {
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--cs-mod-lora-fill);
  color: #ffffff;
}

.cs-compute-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  width: 288px;
  padding: 8px;
  border-radius: 12px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-elevated);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.22);
  display: flex;
  flex-direction: column;
  gap: 6px;
  z-index: 60;
}

.cs-compute-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px 6px;
  border-bottom: 1px solid var(--cs-border-subtle);
}

.cs-compute-pop-gpu {
  font-size: 11px;
  font-weight: 600;
  color: var(--cs-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-vae-badge-inline {
  font-size: 10.5px;
  font-weight: 700;
  padding: 1px 7px;
  border-radius: 999px;
  corner-shape: round;
  color: #ecfdf5;
  background: var(--cs-mod-vae-fill);
  white-space: nowrap;
  flex-shrink: 0;
}

.cs-compute-pop-item {
  width: 100%;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--cs-text-primary);
  padding: 7px 8px;
  text-align: left;
  cursor: pointer;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  transition: background-color 120ms ease, border-color 120ms ease;
}

.cs-compute-pop-item:hover {
  background: var(--cs-surface-hover);
}

.cs-compute-pop-item--active {
  background: rgba(124, 58, 237, 0.12);
  border-color: rgba(124, 58, 237, 0.35);
}

.cs-compute-pop-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.cs-compute-pop-text strong {
  font-size: 12px;
  font-weight: 600;
  color: var(--cs-text-primary);
}

.cs-compute-pop-text span {
  font-size: 11px;
  color: var(--cs-text-secondary);
  line-height: 1.35;
}

/* Split Generate + Enqueue Idle CTA */
.cs-run-split {
  display: inline-flex;
  align-items: stretch;
  border-radius: 8px;
  overflow: hidden;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
}

.cs-run-btn--split-main {
  border-radius: 8px 0 0 8px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 12px;
}

.cs-run-btn--split-idle {
  border-radius: 0 8px 8px 0;
  border-left: 1px solid rgba(255, 255, 255, 0.28);
  padding: 5px 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

/* Compact single-line preset strip in narrow right-dock mode */
.cs-preset-card-desc {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@container (max-width: 779px) {
  .cs-studio-root--right-dock .cs-preset-strip {
    display: flex;
    flex-wrap: nowrap;
    overflow-x: auto;
    gap: 6px;
    padding: 6px 10px;
    scrollbar-width: thin;
  }

  .cs-studio-root--right-dock .cs-preset-card,
  .cs-studio-root--right-dock .cs-preset-card-wrap {
    flex: 0 0 206px;
    min-width: 206px;
  }

  .cs-studio-root--right-dock .cs-preset-card {
    padding: 6px 10px;
    gap: 2px;
  }

  .cs-studio-root--right-dock .cs-preset-card-title {
    font-size: 12px;
  }

  .cs-studio-root--right-dock .cs-preset-card-desc {
    font-size: 10.5px;
  }
}

.cs-toolbar-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.cs-toolbar-btn--active {
  background: rgba(59, 91, 219, 0.14);
  border-color: var(--cs-accent-primary);
  color: var(--cs-accent-primary);
  font-weight: 600;
}

body[data-ds-dark-theme] .cs-toolbar-btn--active {
  background: rgba(116, 143, 252, 0.18);
  color: #93c5fd;
}

/* Collapsed Block Summary Pill & Friendly Model Chip */
.cs-block-summary-pill {
  border: 1px solid rgba(255, 255, 255, 0.28);
  background: rgba(0, 0, 0, 0.24);
  color: rgba(255, 255, 255, 0.95);
  font-size: 11px;
  font-weight: 500;
  padding: 1px 8px;
  border-radius: 999px;
  corner-shape: round;
  max-width: 190px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease;
}

.cs-block-summary-pill:hover {
  background: rgba(0, 0, 0, 0.36);
}

.cs-friendly-model-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.cs-friendly-model-chip {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: 999px;
  corner-shape: round;
  background: rgba(255, 255, 255, 0.18);
  color: #ffffff;
  white-space: nowrap;
}

.cs-paired-subline {
  font-size: 11px;
  color: rgba(255, 255, 255, 0.82);
  padding: 2px 4px 0;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

/* Collapsible Drawer Shield Strip (Progressive Disclosure) */
.cs-shield-strip {
  border-radius: 8px;
  border: 1px solid rgba(5, 150, 105, 0.28);
  background: rgba(5, 150, 105, 0.08);
  padding: 7px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

body[data-ds-dark-theme] .cs-shield-strip {
  background: rgba(16, 185, 129, 0.11);
  border-color: rgba(52, 211, 153, 0.28);
}

.cs-shield-strip-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--cs-text-primary);
}

.cs-shield-strip-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  min-width: 0;
}

.cs-shield-strip-toggle {
  border: none;
  background: transparent;
  color: var(--cs-accent-primary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  padding: 2px 4px;
}

body[data-ds-dark-theme] .cs-shield-strip-toggle {
  color: #93c5fd;
}

.cs-shield-strip-detail {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--cs-text-secondary);
  padding-top: 4px;
  border-top: 1px dashed var(--cs-border-subtle);
}

/* ==================== Commercial Polish Layer (UI-R2) ==================== */
/* Zero-specificity icon+label alignment: any class rule that sets display/gap still wins */
:where(.cs-studio-root button:has(> .cs-ui-icon)) {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

:where(.cs-studio-root button:has(> .cs-ui-icon:only-child)) {
  justify-content: center;
}

:where(.cs-studio-root :is(strong, span):has(> .cs-ui-icon)) {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.cs-studio-root ::placeholder {
  color: var(--cs-text-tertiary);
  opacity: 1;
}

.cs-studio-root button:disabled {
  cursor: not-allowed;
}

/* Wide grid: rows must be bounded, otherwise tall palettes/stages push the inspector off-screen */
@container (min-width: 1020px) {
  .cs-palette-host, .cs-palette-host--collapsed-narrow, .cs-palette-host--sheet-open {
    grid-area: palette;
    display: flex;
    max-height: none;
    height: 100%;
    border-bottom: 0;
    border-right: 1px solid var(--cs-border-subtle);
  }
  .cs-workbench-body {
    grid-template-areas: "palette canvas stage";
    grid-template-columns: 264px minmax(0, 1fr) minmax(320px, 41%);
    grid-template-rows: minmax(0, 1fr);
  }

  .cs-palette-toggle-btn {
    display: none;
  }

  .cs-preset-card-desc {
    white-space: normal;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    line-height: 1.4;
  }
}

/* ---- Header: one 28px rhythm for every control ---- */
.cs-header-bar {
  position: relative;
  gap: 6px 10px;
  padding: 7px 12px;
}

.cs-segmented,
.cs-tier-switcher {
  height: 28px;
}

.cs-seg-btn,
.cs-tier-btn {
  height: 22px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.cs-seg-btn {
  padding: 0 10px;
}

.cs-tier-btn {
  padding: 0 9px;
  font-size: 12px;
}

.cs-tier-btn--active {
  box-shadow: 0 1px 2px rgba(194, 65, 12, 0.28);
}

.cs-pill {
  height: 28px;
  padding: 0 10px;
  font-size: 12px;
  font-weight: 500;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.cs-pill--action .cs-ui-icon {
  color: var(--cs-text-secondary);
}

.cs-pill--action:hover .cs-ui-icon {
  color: var(--cs-text-primary);
}

.cs-env-pill-state {
  max-width: 132px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.cs-run-btn {
  height: 28px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 12px;
}

.cs-run-btn--split-main {
  padding: 0 14px 0 12px;
}

.cs-run-btn--split-idle {
  padding: 0 9px;
}

.cs-run-btn:active:not(:disabled) {
  transform: translateY(0.5px);
}

.cs-run-btn:disabled {
  opacity: 0.62;
  cursor: progress;
}

.cs-icon-head-btn {
  color: var(--cs-text-secondary);
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.cs-icon-head-btn:hover {
  color: var(--cs-text-primary);
  border-color: var(--cs-border-strong);
}

.cs-icon-head-btn--active,
.cs-icon-head-btn--active:hover {
  background: rgba(59, 91, 219, 0.12);
  color: var(--cs-accent-primary);
  border-color: rgba(59, 91, 219, 0.45);
}

body[data-ds-dark-theme] .cs-icon-head-btn--active,
body[data-ds-dark-theme] .cs-icon-head-btn--active:hover {
  background: rgba(99, 142, 255, 0.18);
  color: #a5bdff;
  border-color: rgba(99, 142, 255, 0.5);
}

.cs-compute-popover {
  width: 300px;
  box-shadow: var(--cs-shadow-panel), 0 12px 32px rgba(15, 23, 42, 0.16);
}

body[data-ds-dark-theme] .cs-compute-popover {
  border-color: rgba(255, 255, 255, 0.16);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
}

.cs-compute-pop-gpu {
  white-space: normal;
  line-height: 1.35;
}

.cs-compute-pop-item {
  justify-content: flex-start;
}

.cs-compute-pop-item > .cs-ui-icon {
  margin-top: 1px;
  color: var(--cs-text-secondary);
}

/* ---- Narrow companion column (460px right dock): two tidy header rows ---- */
@container (max-width: 560px) {
  .cs-header-bar {
    padding: 6px 10px;
    row-gap: 6px;
  }

  .cs-header-left,
  .cs-header-right {
    width: 100%;
    justify-content: space-between;
    gap: 6px;
  }

  .cs-header-right {
    flex-wrap: nowrap;
  }

  .cs-liberation-group {
    flex-wrap: nowrap;
    flex: 0 1 auto;
    min-width: 0;
    gap: 3px;
  }

  .cs-pill-label {
    display: none;
  }

  .cs-pill--gallery,
  .cs-pill--lora,
  .cs-pill--train,
  .cs-compute-menu-wrap > .cs-pill {
    padding: 0 6px;
    gap: 2px;
  }

  .cs-pill--gallery .cs-compute-count,
  .cs-compute-menu-wrap > .cs-pill > .cs-ui-icon:last-child {
    display: none;
  }

  .cs-env-pill-state {
    max-width: 64px;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .cs-seg-btn {
    padding: 0 8px;
  }

  .cs-tier-btn {
    padding: 0 7px;
  }

  .cs-tier-name {
    display: none;
  }

  .cs-seg-btn > .cs-ui-icon:first-child {
    display: none;
  }

  .cs-run-btn--split-main {
    padding: 0 9px 0 8px;
  }

  .cs-window-actions {
    gap: 4px;
  }

  /* Popover anchors to the header row so it never spills outside a 460px column */
  .cs-compute-menu-wrap {
    position: static;
  }

  .cs-compute-popover {
    left: 10px;
    right: 10px;
    width: auto;
    top: calc(100% + 4px);
  }

  .cs-canvas-toolbar {
    padding: 5px 10px;
  }

  .cs-canvas-meta .cs-canvas-stat:first-child {
    display: none;
  }

  .cs-canvas-meta .cs-canvas-stat:first-child + .cs-canvas-sep {
    display: none;
  }

  .cs-block-card--collapsed .cs-block-header,
  .cs-block-card--collapsed .cs-block-header-right {
    flex-wrap: nowrap;
  }

  .cs-block-card--collapsed .cs-block-header-right {
    min-width: 0;
  }

  .cs-block-card--collapsed .cs-arch-pill {
    display: none;
  }

  .cs-block-card--collapsed .cs-block-summary-pill {
    min-width: 0;
    flex: 0 1 auto;
  }
}

.cs-block-title-group {
  flex: 0 1 auto;
}

.cs-block-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ---- Dock preset strip: compact single-line chips only while narrow (<780px) ---- */
@container (max-width: 779px) {
  .cs-studio-root--right-dock .cs-preset-strip {
    padding: 6px 10px;
    gap: 6px;
    align-items: center;
    scrollbar-width: none;
  }

  .cs-studio-root--right-dock .cs-preset-strip::-webkit-scrollbar {
    display: none;
  }

  .cs-studio-root--right-dock .cs-preset-card,
  .cs-studio-root--right-dock .cs-preset-card-wrap {
    flex: 0 0 auto;
    min-width: 0;
    max-width: 236px;
  }

  .cs-studio-root--right-dock .cs-preset-card {
    height: 32px;
    padding: 0 10px 0 14px;
    justify-content: center;
    border-radius: 10px;
  }

  .cs-studio-root--right-dock .cs-preset-card::before {
    left: 6px;
    top: 9px;
    bottom: 9px;
    width: 3px;
    border-radius: 999px;
    corner-shape: round;
  }

  .cs-studio-root--right-dock .cs-preset-card .cs-arch-pill,
  .cs-studio-root--right-dock .cs-preset-card .cs-preset-custom-pill,
  .cs-studio-root--right-dock .cs-preset-card-desc {
    display: none;
  }

  .cs-studio-root--right-dock .cs-preset-card-title {
    font-size: 12px;
    font-weight: 600;
  }

  .cs-studio-root--right-dock .cs-preset-card-top--custom {
    padding-right: 18px;
  }

  .cs-studio-root--right-dock .cs-preset-delete-btn {
    top: 50%;
    right: 6px;
    width: 18px;
    height: 18px;
    transform: translateY(-50%);
  }

  .cs-studio-root--right-dock .cs-preset-save-form {
    flex: 0 0 300px;
  }
}

.cs-preset-delete-btn {
  opacity: 0;
}

.cs-preset-card-wrap:hover .cs-preset-delete-btn,
.cs-preset-delete-btn:focus-visible {
  opacity: 1;
}

@media (hover: none) {
  .cs-preset-delete-btn {
    opacity: 0.88;
  }
}

/* ---- Dock palette: slide-over sheet instead of squeezing the canvas ---- */
.cs-palette-scrim {
  display: none;
}

@container (max-width: 1019px) {
  .cs-workbench-body {
    position: relative;
  }

  .cs-palette-host--sheet-open {
    position: absolute;
    top: 0;
    left: 0;
    bottom: 0;
    width: min(340px, 88%);
    max-height: none;
    z-index: 30;
    border-bottom: 0;
    border-right: 1px solid var(--cs-border-strong);
    background: var(--cs-surface-elevated);
    box-shadow: 12px 0 32px rgba(15, 23, 42, 0.16);
    animation: cs-sheet-in 180ms cubic-bezier(0.2, 0.9, 0.3, 1);
  }

  body[data-ds-dark-theme] .cs-palette-host--sheet-open {
    box-shadow: 12px 0 32px rgba(0, 0, 0, 0.5);
  }

  .cs-palette-host--sheet-open .cs-slot-legend {
    background: var(--cs-surface-elevated);
  }

  .cs-palette-scrim {
    display: block;
    position: absolute;
    inset: 0;
    z-index: 29;
    background: rgba(15, 17, 21, 0.18);
    animation: cs-fade-in 160ms ease;
  }

  body[data-ds-dark-theme] .cs-palette-scrim {
    background: rgba(0, 0, 0, 0.45);
  }
}

@keyframes cs-sheet-in {
  from {
    transform: translateX(-14px);
    opacity: 0;
  }
  to {
    transform: none;
    opacity: 1;
  }
}

@keyframes cs-fade-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .cs-palette-host--sheet-open,
  .cs-palette-scrim {
    animation: none;
  }
}

/* ---- Palette tiles ---- */
.cs-palette-tile-name {
  white-space: normal;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  line-height: 1.3;
}

.cs-studio-root:not(.cs-studio-root--right-dock) .cs-preset-card-desc {
  white-space: normal;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  line-height: 1.4;
}

.cs-preset-card--add .cs-preset-card-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

body[data-ds-dark-theme] .cs-env-banner-close {
  color: var(--cs-text-primary);
  opacity: 0.85;
}

body[data-ds-dark-theme] .cs-env-banner-close:hover {
  opacity: 1;
}
.cs-palette-title {
  font-size: 13px;
}

.cs-palette-tile-sub {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.cs-tile-action-btn {
  height: 24px;
  min-width: 34px;
  padding: 0 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--cs-text-secondary);
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.cs-tile-action-btn:hover {
  color: var(--cs-text-primary);
}

body[data-ds-dark-theme] .cs-tile-action-btn,
body[data-ds-dark-theme] .cs-palette-tile {
  border-color: rgba(255, 255, 255, 0.14);
}

.cs-slot-legend-title {
  color: var(--cs-text-secondary);
}

/* ---- Canvas toolbar ---- */
.cs-toolbar-btn {
  height: 26px;
  padding: 0 9px;
  color: var(--cs-text-secondary);
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.cs-toolbar-btn:hover:not(:disabled) {
  color: var(--cs-text-primary);
  border-color: var(--cs-border-strong);
}

.cs-toolbar-btn--icon {
  min-width: 26px;
  padding: 0 6px;
  gap: 3px;
}

.cs-toolbar-count {
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.cs-zoom-group {
  height: 26px;
}

.cs-zoom-btn,
.cs-zoom-val {
  height: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 7px;
}

.cs-zoom-val {
  min-width: 46px;
  font-variant-numeric: tabular-nums;
  border-left: 1px solid var(--cs-border-subtle);
  border-right: 1px solid var(--cs-border-subtle);
}

.cs-snap-ghost,
.cs-snap-reject-bar {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

/* ---- Block header actions ---- */
.cs-icon-mini {
  border-radius: 6px;
  transition: background-color 120ms ease, opacity 120ms ease;
}

.cs-icon-mini--off {
  opacity: 0.7;
}

.cs-icon-mini--danger:hover {
  background: rgba(185, 28, 28, 0.55);
}

.cs-block-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.cs-ctrl-label-row {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

/* ---- Draft tray ---- */
.cs-detached-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.cs-detached-count {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-surface-hover);
  color: var(--cs-text-secondary);
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

body[data-ds-dark-theme] .cs-detached-tray {
  border-color: rgba(255, 255, 255, 0.22);
}

/* ---- Inspector footer ---- */
.cs-inspector-toggle > .cs-ui-icon {
  color: var(--cs-text-tertiary);
}

.cs-inspector-empty {
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-fix-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
}

/* ---- Preview stage ---- */
.cs-stage-mini-btn {
  width: 26px;
  min-width: 26px;
  padding: 0;
  color: var(--cs-text-secondary);
}

.cs-stage-mini-btn:hover {
  color: var(--cs-text-primary);
}

.cs-stage-mini-btn--text {
  width: auto;
  padding: 0 8px;
  gap: 4px;
}

body[data-ds-dark-theme] .cs-stage-mini-btn {
  background: rgba(255, 255, 255, 0.08);
  border-color: rgba(255, 255, 255, 0.16);
  color: rgb(226, 232, 240);
}

body[data-ds-dark-theme] .cs-stage-mini-btn:hover {
  background: rgba(255, 255, 255, 0.14);
  border-color: rgba(255, 255, 255, 0.26);
  color: #ffffff;
}

.cs-stage-mini-btn--active,
.cs-stage-mini-btn--active:hover {
  background: #3b5bdb;
  border-color: #3b5bdb;
  color: #ffffff;
}

body[data-ds-dark-theme] .cs-stage-mini-btn--active,
body[data-ds-dark-theme] .cs-stage-mini-btn--active:hover {
  background: #4c6ef5;
  border-color: #748ffc;
  color: #ffffff;
}

.cs-stage-image-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 10px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  flex-shrink: 0;
}

body[data-ds-dark-theme] .cs-stage-image-bar {
  background: rgb(26, 27, 31);
}

.cs-stage-image-bar-group {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.cs-stage-guide-text {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.cs-stage-guide-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
}

.cs-stage-guide-close:hover {
  background: var(--cs-surface-hover);
  color: var(--cs-text-primary);
}

.cs-stage-empty {
  gap: 8px;
}

.cs-stage-empty-glyph {
  width: 44px;
  height: 44px;
  background: var(--cs-surface-hover);
  color: var(--cs-text-tertiary);
}

.cs-stage-empty-title,
.cs-stage-empty-sub {
  text-wrap: balance;
}

.cs-stage-empty-title {
  font-size: 13px;
  font-weight: 600;
}

.cs-stage-empty-sub {
  line-height: 1.5;
}

.cs-stage-filmstrip-empty {
  color: var(--cs-text-secondary);
}

.cs-approval-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.cs-stage-cancel-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.cs-filmstrip-placeholder {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--cs-text-tertiary);
}

.cs-deadlock-icon {
  display: inline-flex;
}

.cs-deadlock-dismiss {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.cs-pip-dragbar-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.cs-pip-dragbar-title > .cs-ui-icon {
  color: var(--cs-text-secondary);
}

/* Chat-stream tool cards live outside .cs-studio-root */
.cs-tv-icon,
.cs-tv-chip--lock,
.cs-tv-risk-tag,
.cs-tv-cta-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.cs-tv-cta-btn {
  gap: 6px;
}

/* ============================================================================
   T013: GGUF Inline Status & Wild .png / .json Workflow Doctor Styles
   ============================================================================ */

.cs-preset-card--import {
  border-style: dashed;
  border-color: var(--cs-border-strong);
  background: transparent;
}

.cs-preset-card--import::before {
  background: linear-gradient(180deg, #059669, #3b5bdb);
  opacity: 0.78;
}

.cs-preset-card--import:hover {
  border-style: solid;
  border-color: #059669;
  background: var(--cs-surface-elevated);
}

.cs-preset-card--import .cs-preset-card-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.cs-file-drop-overlay {
  position: absolute;
  inset: 8px;
  z-index: 65;
  border-radius: 14px;
  border: 2px dashed #059669;
  background: rgba(236, 253, 245, 0.9);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}

body[data-ds-dark-theme] .cs-file-drop-overlay {
  background: rgba(6, 78, 59, 0.82);
  border-color: #34d399;
}

.cs-file-drop-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 18px 24px;
  border-radius: 12px;
  background: var(--cs-surface-elevated);
  border: 1px solid rgba(5, 150, 105, 0.35);
  box-shadow: var(--cs-shadow-floating);
  color: var(--cs-text-primary);
  text-align: center;
}

.cs-file-drop-card > .cs-ui-icon {
  color: #059669;
}

body[data-ds-dark-theme] .cs-file-drop-card > .cs-ui-icon {
  color: #34d399;
}

.cs-file-drop-card span {
  font-size: 12px;
  color: var(--cs-text-secondary);
}

.cs-gguf-inline-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  padding: 5px 8px;
  border-radius: 8px;
  background: rgba(5, 150, 105, 0.1);
  border: 1px solid rgba(5, 150, 105, 0.28);
}

body[data-ds-dark-theme] .cs-gguf-inline-bar {
  background: rgba(16, 185, 129, 0.14);
  border-color: rgba(52, 211, 153, 0.32);
}

.cs-gguf-inline-tag {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  color: #065f46;
}

body[data-ds-dark-theme] .cs-gguf-inline-tag {
  color: #a7f3d0;
}

.cs-env-style-tag--link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  border: 1px solid rgba(5, 150, 105, 0.38);
  background: rgba(5, 150, 105, 0.08);
  color: #065f46;
}

.cs-env-style-tag--link:hover {
  background: rgba(5, 150, 105, 0.16);
}

body[data-ds-dark-theme] .cs-env-style-tag--link {
  border-color: rgba(52, 211, 153, 0.38);
  background: rgba(16, 185, 129, 0.14);
  color: #a7f3d0;
}

.cs-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.cs-wf-drawer .cs-drawer-body {
  display: flex;
  flex-direction: column;
  gap: 11px;
}

.cs-wf-dropzone {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 13px 14px;
  border-radius: 12px;
  border: 1.5px dashed var(--cs-border-strong);
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  transition: border-color 140ms ease, background 140ms ease;
}

.cs-wf-dropzone .cs-pill--action {
  background: var(--cs-bg-canvas);
  border-color: var(--cs-border-strong);
  color: var(--cs-text-primary);
}

.cs-wf-dropzone .cs-pill--action:hover:not(:disabled) {
  background: var(--cs-surface-hover);
}

.cs-wf-dropzone--over {
  border-color: #059669;
  background: rgba(5, 150, 105, 0.06);
}

.cs-wf-drop-main {
  display: flex;
  align-items: center;
  gap: 11px;
}

.cs-wf-drop-icon {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: rgba(5, 150, 105, 0.12);
  color: #059669;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

body[data-ds-dark-theme] .cs-wf-drop-icon {
  background: rgba(16, 185, 129, 0.18);
  color: #34d399;
}

.cs-wf-drop-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.cs-wf-drop-copy strong {
  font-size: 13px;
  color: var(--cs-text-primary);
}

.cs-wf-drop-copy span {
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-wf-drop-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  align-items: center;
}

.cs-wf-paste-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--cs-border-subtle);
}

.cs-wf-paste-textarea {
  width: 100%;
  min-height: 96px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  font-size: 11.5px;
  line-height: 1.45;
  resize: vertical;
}

.cs-wf-paste-textarea:focus {
  outline: 2px solid var(--cs-focus-ring);
  outline-offset: 1px;
}

.cs-wf-paste-foot {
  display: flex;
  justify-content: flex-end;
}

.cs-wf-report {
  display: flex;
  flex-direction: column;
  gap: 11px;
}

.cs-wf-hero {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 12px 13px;
  border-radius: 11px;
  border: 1px solid var(--cs-border-subtle);
}

.cs-wf-hero--clean {
  background: rgba(16, 185, 129, 0.09);
  border-color: rgba(16, 185, 129, 0.34);
}

.cs-wf-hero--sanitized {
  background: rgba(245, 158, 11, 0.1);
  border-color: rgba(245, 158, 11, 0.38);
}

body[data-ds-dark-theme] .cs-wf-hero--clean {
  background: rgba(6, 95, 70, 0.34);
  border-color: rgba(52, 211, 153, 0.4);
}

body[data-ds-dark-theme] .cs-wf-hero--sanitized {
  background: rgba(120, 53, 15, 0.34);
  border-color: rgba(251, 191, 36, 0.42);
}

.cs-wf-hero-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.cs-wf-hero-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  color: var(--cs-text-primary);
}

.cs-wf-format-pill,
.cs-wf-gguf-pill,
.cs-wf-sev-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
  flex-shrink: 0;
}

.cs-wf-format-pill {
  background: var(--cs-surface-elevated);
  border: 1px solid var(--cs-border-subtle);
  color: var(--cs-text-secondary);
}

.cs-wf-gguf-pill {
  background: rgba(5, 150, 105, 0.16);
  color: #065f46;
}

body[data-ds-dark-theme] .cs-wf-gguf-pill {
  background: rgba(16, 185, 129, 0.24);
  color: #a7f3d0;
}

.cs-wf-meta-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-wf-findings-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cs-wf-finding-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-wf-finding-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cs-wf-finding-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--cs-text-primary);
}

.cs-wf-sev--redline .cs-wf-sev-badge {
  background: rgba(234, 88, 12, 0.14);
  color: #c2410c;
}

body[data-ds-dark-theme] .cs-wf-sev--redline .cs-wf-sev-badge {
  background: rgba(249, 115, 22, 0.22);
  color: #fdba74;
}

.cs-wf-sev--security .cs-wf-sev-badge {
  background: rgba(220, 38, 38, 0.14);
  color: #b91c1c;
}

body[data-ds-dark-theme] .cs-wf-sev--security .cs-wf-sev-badge {
  background: rgba(239, 68, 68, 0.22);
  color: #fca5a5;
}

.cs-wf-sev--compat .cs-wf-sev-badge,
.cs-wf-sev--opt .cs-wf-sev-badge {
  background: rgba(5, 150, 105, 0.14);
  color: #047857;
}

body[data-ds-dark-theme] .cs-wf-sev--compat .cs-wf-sev-badge,
body[data-ds-dark-theme] .cs-wf-sev--opt .cs-wf-sev-badge {
  background: rgba(16, 185, 129, 0.22);
  color: #6ee7b7;
}

.cs-wf-finding-diff {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  line-height: 1.45;
}

.cs-wf-diff-line {
  display: flex;
  align-items: flex-start;
  gap: 6px;
}

.cs-wf-diff-tag {
  flex-shrink: 0;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 700;
}

.cs-wf-diff-line--before {
  color: var(--cs-text-secondary);
}

.cs-wf-diff-line--before .cs-wf-diff-tag {
  background: var(--cs-surface-hover);
  color: var(--cs-text-secondary);
}

.cs-wf-diff-line--after {
  color: var(--cs-text-primary);
}

.cs-wf-diff-line--after .cs-wf-diff-tag {
  background: rgba(5, 150, 105, 0.15);
  color: #065f46;
}

body[data-ds-dark-theme] .cs-wf-diff-line--after .cs-wf-diff-tag {
  background: rgba(16, 185, 129, 0.24);
  color: #a7f3d0;
}

.cs-wf-extract-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  font-size: 11.5px;
}

.cs-wf-extract-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.cs-wf-extract-label {
  font-weight: 700;
  color: var(--cs-text-secondary);
  flex-shrink: 0;
}

.cs-wf-extract-prompt {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 4px;
  border-top: 1px dashed var(--cs-border-subtle);
}

.cs-wf-extract-prompt p {
  margin: 0;
  color: var(--cs-text-primary);
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.cs-wf-cta-bar {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 4px;
}

.cs-wf-apply-btn {
  flex: 1;
  min-width: 220px;
  justify-content: center;
}

/* -------------------------------------------------------------------------- */
/* T015: Persistent Artwork Gallery, A/B Split Curtain & RGBA Inpaint Modal   */
/* -------------------------------------------------------------------------- */

.cs-pill--gallery {
  color: var(--cs-text-primary);
}

.cs-well-btn--paint {
  background: rgba(255, 255, 255, 0.2);
  border-color: rgba(255, 255, 255, 0.42);
  color: #ffffff;
  font-weight: 600;
}

.cs-well-btn--paint:hover {
  background: rgba(255, 255, 255, 0.3);
}

/* A/B Split Curtain Compare (Zero-Distortion Isomorphic Layers) */
.cs-split-stage {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 120px;
  overflow: hidden;
  border-radius: 6px;
  cursor: ew-resize;
  user-select: none;
  touch-action: none;
}

.cs-split-layer-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
  pointer-events: none;
  user-select: none;
}

.cs-split-layer-img--b {
  z-index: 1;
}

.cs-split-layer-img--a {
  z-index: 2;
}

.cs-split-divider {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  transform: translateX(-1px);
  background: rgba(255, 255, 255, 0.94);
  box-shadow: 0 0 0 1px rgba(15, 17, 21, 0.38), 0 0 10px rgba(0, 0, 0, 0.3);
  z-index: 4;
  pointer-events: none;
}

.cs-split-handle {
  position: absolute;
  top: 50%;
  width: 32px;
  height: 32px;
  transform: translate(-50%, -50%);
  border-radius: 50%;
  corner-shape: round;
  border: 1.5px solid rgba(255, 255, 255, 0.94);
  background: rgba(15, 17, 21, 0.8);
  color: #ffffff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: ew-resize;
  z-index: 5;
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.35);
  transition: transform 120ms ease, background 120ms ease;
}

.cs-split-handle:hover,
.cs-split-handle:focus-visible {
  transform: translate(-50%, -50%) scale(1.08);
  background: #3b5bdb;
  outline: 2px solid var(--cs-focus-ring);
  outline-offset: 2px;
}

.cs-split-badge {
  position: absolute;
  top: 8px;
  z-index: 4;
  padding: 3px 9px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  font-weight: 600;
  color: var(--cs-text-primary);
  background: rgba(255, 255, 255, 0.84);
  border: 1px solid rgba(15, 17, 21, 0.14);
  backdrop-filter: blur(8px);
  pointer-events: none;
  max-width: 44%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

body[data-ds-dark-theme] .cs-split-badge {
  background: rgba(24, 24, 28, 0.82);
  border-color: rgba(255, 255, 255, 0.16);
  color: #f9fafb;
}

.cs-split-badge--a {
  left: 8px;
}

.cs-split-badge--b {
  right: 8px;
}

/* Filmstrip Pin-A Unified Non-Overlapping Group */
.cs-filmstrip-item-wrap {
  display: inline-flex;
  align-items: stretch;
  flex-shrink: 0;
  border-radius: 8px;
  border: 1.5px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  overflow: hidden;
  transition: border-color 120ms ease;
}

.cs-filmstrip-item-wrap:hover {
  border-color: var(--cs-border-strong);
}

.cs-filmstrip-item-wrap .cs-filmstrip-item {
  border: none;
  border-radius: 0;
  background: transparent;
}

.cs-filmstrip-item-wrap:has(.cs-filmstrip-item--active) {
  border-color: #3b5bdb;
}

.cs-filmstrip-item-wrap--pinned {
  border-color: #3b5bdb;
}

.cs-filmstrip-pin {
  padding: 0 7px;
  border: none;
  border-left: 1px solid var(--cs-border-subtle);
  background: transparent;
  color: var(--cs-text-secondary);
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  transition: background 120ms ease, color 120ms ease;
}

.cs-filmstrip-pin:hover {
  background: rgba(59, 91, 219, 0.12);
  color: #2b44b8;
}

body[data-ds-dark-theme] .cs-filmstrip-pin:hover {
  background: rgba(116, 143, 252, 0.18);
  color: #a5b4fc;
}

.cs-filmstrip-pin--active,
.cs-filmstrip-pin--active:hover {
  background: #3b5bdb;
  border-left-color: #3b5bdb;
  color: #ffffff;
}

body[data-ds-dark-theme] .cs-filmstrip-pin--active,
body[data-ds-dark-theme] .cs-filmstrip-pin--active:hover {
  background: #4c6ef5;
  border-left-color: #748ffc;
  color: #ffffff;
}

/* Persistent Artwork Gallery Drawer */
.cs-drawer-panel.cs-gallery-drawer {
  width: min(740px, 94vw);
  max-width: 100%;
  display: flex;
  flex-direction: column;
}

.cs-drawer-icon--gallery {
  background: rgba(2, 132, 199, 0.14);
  color: #0284c7;
}

body[data-ds-dark-theme] .cs-drawer-icon--gallery {
  background: rgba(56, 189, 248, 0.18);
  color: #38bdf8;
}

.cs-gallery-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.cs-drawer-mini-btn {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.cs-drawer-mini-btn:hover {
  background: var(--cs-surface-hover);
  color: var(--cs-text-primary);
}

.cs-gallery-controls {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-gallery-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.cs-gallery-search-icon {
  position: absolute;
  left: 10px;
  color: var(--cs-text-tertiary);
  pointer-events: none;
}

.cs-gallery-search-input {
  width: 100%;
  height: 32px;
  padding: 0 10px 0 30px;
  border-radius: 8px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  font-size: 12.5px;
  outline: none;
}

.cs-gallery-search-input:focus {
  border-color: var(--cs-focus-ring);
}

.cs-gallery-filter-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.cs-gallery-arch-pills {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.cs-gallery-chip {
  height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.cs-gallery-chip:hover {
  background: var(--cs-surface-hover);
  color: var(--cs-text-primary);
}

.cs-gallery-chip--active {
  background: #3b5bdb;
  border-color: #3b5bdb;
  color: #ffffff;
}

.cs-gallery-chip--star.cs-gallery-chip--active {
  background: #d97706;
  border-color: #d97706;
  color: #ffffff;
}

.cs-gallery-lock-seed {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
  cursor: pointer;
}

.cs-gallery-error {
  margin: 10px 14px 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(220, 38, 38, 0.12);
  color: #b91c1c;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

body[data-ds-dark-theme] .cs-gallery-error {
  background: rgba(239, 68, 68, 0.2);
  color: #fca5a5;
}

.cs-gallery-body {
  padding: 12px 14px 18px;
  overflow-y: auto;
  flex: 1 1 auto;
}

.cs-gallery-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 6px;
  padding: 40px 18px;
  color: var(--cs-text-secondary);
}

.cs-gallery-empty strong {
  font-size: 13.5px;
  color: var(--cs-text-primary);
}

.cs-gallery-empty p {
  margin: 0;
  font-size: 12px;
  max-width: 360px;
  line-height: 1.5;
}

.cs-gallery-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
  gap: 12px;
}

.cs-gallery-card {
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  overflow: hidden;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.cs-gallery-card:hover {
  border-color: rgba(59, 91, 219, 0.45);
}

.cs-gallery-card--starred {
  border-color: rgba(217, 119, 6, 0.48);
}

.cs-gallery-thumb-wrap {
  position: relative;
  aspect-ratio: 16 / 10;
  background: #edf0f6;
  overflow: hidden;
}

body[data-ds-dark-theme] .cs-gallery-thumb-wrap {
  background: rgb(14, 15, 19);
}

.cs-gallery-thumb-btn {
  width: 100%;
  height: 100%;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  display: block;
}

.cs-gallery-thumb {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.cs-gallery-thumb-empty {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--cs-text-tertiary);
}

.cs-gallery-star-btn {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  corner-shape: round;
  border: 1px solid rgba(255, 255, 255, 0.35);
  background: rgba(15, 17, 21, 0.62);
  color: #f3f4f6;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  backdrop-filter: blur(6px);
}

.cs-gallery-star-btn--on {
  background: #d97706;
  border-color: #fbbf24;
  color: #ffffff;
}

.cs-gallery-thumb-badges {
  position: absolute;
  left: 8px;
  bottom: 8px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.cs-gallery-arch-badge,
.cs-gallery-ref-badge {
  padding: 2px 7px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  backdrop-filter: blur(6px);
}

.cs-gallery-arch-badge--krea2 {
  background: rgba(15, 118, 110, 0.88);
  color: #ffffff;
}

.cs-gallery-arch-badge--illustrious {
  background: rgba(124, 58, 237, 0.88);
  color: #ffffff;
}

.cs-gallery-ref-badge {
  background: rgba(15, 17, 21, 0.72);
  color: #f9fafb;
}

.cs-gallery-card-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 11px;
}

.cs-gallery-card-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.cs-gallery-card-title {
  font-size: 12.5px;
  color: var(--cs-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-gallery-card-time {
  font-size: 10.5px;
  color: var(--cs-text-tertiary);
  flex-shrink: 0;
}

.cs-gallery-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--cs-text-secondary);
}

.cs-gallery-prompt {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--cs-text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.cs-gallery-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  padding-top: 4px;
}

.cs-gallery-act-btn {
  height: 25px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  font-size: 11px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.cs-gallery-act-btn:hover {
  background: var(--cs-surface-hover);
}

.cs-gallery-act-btn--active,
.cs-gallery-act-btn--active:hover {
  background: #3b5bdb;
  border-color: #3b5bdb;
  color: #ffffff;
}

body[data-ds-dark-theme] .cs-gallery-act-btn--active,
body[data-ds-dark-theme] .cs-gallery-act-btn--active:hover {
  background: #4c6ef5;
  border-color: #748ffc;
  color: #ffffff;
}

.cs-gallery-act-btn--accent {
  border-color: rgba(234, 88, 12, 0.42);
  color: #c2410c;
}

body[data-ds-dark-theme] .cs-gallery-act-btn--accent {
  border-color: rgba(251, 146, 60, 0.45);
  color: #fdba74;
}

.cs-gallery-act-btn--danger {
  margin-left: auto;
  color: var(--cs-text-tertiary);
}

.cs-gallery-act-btn--danger:hover {
  border-color: rgba(220, 38, 38, 0.45);
  color: #dc2626;
}

/* Non-Destructive RGBA Inpaint Mask Painter Modal */
.cs-inpaint-backdrop {
  z-index: 95;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 14px;
}

.cs-inpaint-modal {
  width: min(860px, 96vw);
  max-height: min(92vh, 840px);
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.28);
  overflow: hidden;
  user-select: none;
  -webkit-user-select: none;
}

body[data-ds-dark-theme] .cs-inpaint-modal {
  background: rgb(26, 27, 31);
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.56);
}

.cs-drawer-icon--inpaint {
  background: rgba(234, 88, 12, 0.14);
  color: #ea580c;
}

body[data-ds-dark-theme] .cs-drawer-icon--inpaint {
  background: rgba(251, 146, 60, 0.2);
  color: #fb923c;
}

.cs-inpaint-header .cs-drawer-title-group {
  min-width: 0;
  flex: 1 1 auto;
}

.cs-inpaint-head-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.cs-inpaint-ratio-pill {
  padding: 4px 10px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11.5px;
  font-weight: 700;
  white-space: nowrap;
  flex-shrink: 0;
}

.cs-inpaint-ratio-pill--safe {
  background: rgba(5, 150, 105, 0.14);
  color: #047857;
}

body[data-ds-dark-theme] .cs-inpaint-ratio-pill--safe {
  background: rgba(16, 185, 129, 0.2);
  color: #6ee7b7;
}

.cs-inpaint-ratio-pill--warn {
  background: rgba(217, 119, 6, 0.16);
  color: #b45309;
}

body[data-ds-dark-theme] .cs-inpaint-ratio-pill--warn {
  background: rgba(245, 158, 11, 0.24);
  color: #fcd34d;
}

.cs-inpaint-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 9px 14px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-inpaint-tool-seg {
  display: inline-flex;
  padding: 2px;
  border-radius: 8px;
  background: var(--cs-bg-canvas);
  border: 1px solid var(--cs-border-subtle);
}

.cs-inpaint-tool-btn {
  height: 26px;
  padding: 0 10px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--cs-text-secondary);
  font-size: 12px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}

.cs-inpaint-tool-btn--active {
  background: #ea580c;
  color: #ffffff;
}

.cs-inpaint-size-ctrl {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--cs-text-secondary);
}

.cs-inpaint-size-ctrl input[type='range'] {
  width: 108px;
  accent-color: #ea580c;
}

.cs-inpaint-size-val {
  min-width: 38px;
  font-size: 11.5px;
  color: var(--cs-text-primary);
}

.cs-inpaint-ops {
  margin-left: auto;
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.cs-inpaint-op-btn {
  height: 28px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-bg-canvas);
  color: var(--cs-text-primary);
  font-size: 11.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.cs-inpaint-op-btn:hover:not(:disabled) {
  background: var(--cs-surface-hover);
}

.cs-inpaint-op-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.cs-inpaint-redline-notice {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px 14px;
  font-size: 12px;
  font-weight: 500;
  background: rgba(217, 119, 6, 0.12);
  border-bottom: 1px solid rgba(217, 119, 6, 0.24);
  color: #92400e;
}

body[data-ds-dark-theme] .cs-inpaint-redline-notice {
  background: rgba(245, 158, 11, 0.18);
  border-bottom-color: rgba(251, 191, 36, 0.28);
  color: #fde68a;
}

.cs-inpaint-error {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px 14px;
  font-size: 12px;
  background: rgba(220, 38, 38, 0.12);
  color: #b91c1c;
}

body[data-ds-dark-theme] .cs-inpaint-error {
  background: rgba(239, 68, 68, 0.2);
  color: #fca5a5;
}

.cs-inpaint-canvas-stage {
  position: relative;
  flex: 1 1 auto;
  min-height: 280px;
  max-height: 540px;
  padding: 14px;
  background: #e9edf5;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  user-select: none;
  -webkit-user-select: none;
}

body[data-ds-dark-theme] .cs-inpaint-canvas-stage {
  background: rgb(14, 15, 19);
}

.cs-inpaint-canvas-stack {
  position: relative;
  max-width: 100%;
  max-height: 100%;
  width: auto;
  height: 100%;
  border-radius: 8px;
  overflow: hidden;
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.22);
}

.cs-inpaint-layer {
  width: 100%;
  height: 100%;
  display: block;
}

.cs-inpaint-layer--base {
  position: relative;
  z-index: 1;
}

.cs-inpaint-layer--overlay {
  position: absolute;
  inset: 0;
  z-index: 2;
  cursor: crosshair;
  touch-action: none;
}

.cs-inpaint-brush-cursor {
  position: absolute;
  border-radius: 50%;
  corner-shape: round;
  border: 1.5px solid #ea580c;
  background: rgba(234, 88, 12, 0.14);
  transform: translate(-50%, -50%);
  pointer-events: none;
  z-index: 5;
}

.cs-inpaint-brush-cursor--eraser {
  border-color: #ffffff;
  border-style: dashed;
  background: rgba(15, 17, 21, 0.16);
}

.cs-inpaint-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 8px;
  padding: 28px 16px;
  color: var(--cs-text-secondary);
  font-size: 12.5px;
}

.cs-inpaint-empty strong {
  color: var(--cs-text-primary);
  font-size: 14px;
}

.cs-inpaint-pick-cta {
  margin-top: 6px;
  cursor: pointer;
}

.cs-inpaint-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  border-top: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-inpaint-footer-meta {
  font-size: 11px;
  color: var(--cs-text-tertiary);
}

.cs-inpaint-footer-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

@container (max-width: 560px) {
  .cs-gallery-grid {
    grid-template-columns: 1fr;
  }

  .cs-gallery-lock-seed {
    margin-left: 0;
  }

  .cs-inpaint-modal {
    width: 100%;
    max-height: 94vh;
  }

  .cs-inpaint-ops {
    margin-left: 0;
  }
}

/* ========================================================================== */
/* T016: Split Run Menu, Active Batch Progress Pills & BatchSweepDrawer       */
/* ========================================================================== */

.cs-run-group {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.cs-run-menu-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  corner-shape: round;
  background: #f59e0b;
  box-shadow: 0 0 0 1.5px rgba(0, 0, 0, 0.25);
}

.cs-run-btn--split-idle {
  position: relative;
}

.cs-run-menu-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  width: 268px;
  padding: 6px;
  border-radius: 11px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-card);
  box-shadow: var(--dsw-elevation-modal, 0 12px 32px rgba(15, 23, 42, 0.18));
  z-index: 60;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

body[data-ds-dark-theme] .cs-run-menu-popover {
  background: rgb(30, 33, 42);
  border-color: rgba(255, 255, 255, 0.14);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
}

.cs-run-menu-section-label {
  padding: 4px 8px 3px;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--cs-text-tertiary);
  letter-spacing: 0.02em;
}

.cs-run-menu-item {
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 7px 9px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--cs-text-primary);
  text-align: left;
  cursor: pointer;
  transition: background 0.12s ease;
}

.cs-run-menu-item:hover:not(:disabled) {
  background: var(--cs-surface-muted);
}

.cs-run-menu-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.cs-run-menu-item > .cs-ui-icon {
  margin-top: 2px;
  flex-shrink: 0;
  color: var(--cs-accent-primary);
}

.cs-run-menu-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.cs-run-menu-text strong {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--cs-text-primary);
}

.cs-run-menu-text span {
  font-size: 11px;
  color: var(--cs-text-secondary);
  line-height: 1.3;
}

.cs-run-menu-sep {
  height: 1px;
  margin: 4px 6px;
  background: var(--cs-border-subtle);
}

.cs-header-sweep-pill {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid rgba(59, 130, 246, 0.38);
  background: rgba(59, 130, 246, 0.1);
  overflow: hidden;
  flex-shrink: 0;
}

body[data-ds-dark-theme] .cs-header-sweep-pill {
  background: rgba(59, 130, 246, 0.2);
  border-color: rgba(96, 165, 250, 0.4);
}

.cs-header-sweep-main {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border: none;
  background: transparent;
  color: var(--cs-text-primary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-header-sweep-stop {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border: none;
  border-left: 1px solid rgba(59, 130, 246, 0.25);
  background: rgba(220, 38, 38, 0.12);
  color: #b91c1c;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}

body[data-ds-dark-theme] .cs-header-sweep-stop {
  background: rgba(239, 68, 68, 0.24);
  color: #fca5a5;
}

.cs-header-sweep-draft-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid rgba(217, 119, 6, 0.42);
  background: rgba(245, 158, 11, 0.14);
  color: #92400e;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

body[data-ds-dark-theme] .cs-header-sweep-draft-pill {
  background: rgba(245, 158, 11, 0.22);
  border-color: rgba(251, 191, 36, 0.42);
  color: #fde68a;
}

/* Stage Active Batch Bar */
.cs-stage-sweep-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: rgba(59, 130, 246, 0.08);
  font-size: 11.5px;
  color: var(--cs-text-primary);
  flex-wrap: wrap;
}

body[data-ds-dark-theme] .cs-stage-sweep-bar {
  background: rgba(59, 130, 246, 0.16);
}

.cs-stage-sweep-bar--draft_awaiting_approval {
  background: rgba(245, 158, 11, 0.12);
}

body[data-ds-dark-theme] .cs-stage-sweep-bar--draft_awaiting_approval {
  background: rgba(245, 158, 11, 0.2);
}

.cs-stage-sweep-info {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-weight: 600;
}

.cs-stage-sweep-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.cs-stage-mini-btn--danger {
  color: #b91c1c;
  border-color: rgba(220, 38, 38, 0.35);
  background: rgba(220, 38, 38, 0.08);
}

body[data-ds-dark-theme] .cs-stage-mini-btn--danger {
  color: #fca5a5;
  border-color: rgba(248, 113, 113, 0.4);
  background: rgba(239, 68, 68, 0.18);
}

/* BatchSweepDrawer */
.cs-drawer-panel.cs-sweep-drawer {
  width: min(760px, 96vw);
  max-width: 100%;
  display: flex;
  flex-direction: column;
}

.cs-drawer-icon--sweep {
  background: rgba(37, 99, 235, 0.14);
  color: #2563eb;
}

body[data-ds-dark-theme] .cs-drawer-icon--sweep {
  background: rgba(59, 130, 246, 0.24);
  color: #93c5fd;
}

.cs-sweep-tabs {
  display: flex;
  gap: 6px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-sweep-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 13px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--cs-border-subtle);
  background: transparent;
  color: var(--cs-text-secondary);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-sweep-tab--active {
  background: var(--cs-accent-primary);
  border-color: var(--cs-accent-primary);
  color: #ffffff;
}

.cs-sweep-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 14px 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.cs-sweep-approval-card {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid rgba(217, 119, 6, 0.45);
  background: #fffbeb;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

body[data-ds-dark-theme] .cs-sweep-approval-card {
  background: #2b2110;
  border-color: rgba(251, 191, 36, 0.45);
}

.cs-sweep-approval-head {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  color: var(--cs-text-primary);
}

.cs-sweep-approval-head strong {
  font-size: 13px;
  display: block;
}

.cs-sweep-approval-head p {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--cs-text-secondary);
}

.cs-sweep-approval-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.cs-sweep-config-card,
.cs-sweep-results-section {
  padding: 13px 14px;
  border-radius: 10px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.cs-sweep-form-grid {
  display: flex;
  flex-direction: column;
  gap: 11px;
}

.cs-sweep-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cs-sweep-field--grow {
  flex: 1 1 auto;
}

.cs-sweep-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--cs-text-primary);
}

.cs-sweep-pill-row,
.cs-sweep-template-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-sweep-choice-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 11px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-muted);
  color: var(--cs-text-primary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.cs-sweep-choice-pill--active {
  background: var(--cs-accent-primary);
  border-color: var(--cs-accent-primary);
  color: #ffffff;
}

.cs-sweep-tpl-btn {
  padding: 4px 10px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-muted);
  color: var(--cs-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
}

.cs-sweep-tpl-btn:hover {
  border-color: var(--cs-accent-primary);
  color: var(--cs-text-primary);
}

.cs-sweep-shield-line {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(5, 150, 105, 0.08);
  border: 1px solid rgba(5, 150, 105, 0.22);
  color: var(--cs-text-secondary);
  font-size: 11.5px;
  line-height: 1.4;
}

body[data-ds-dark-theme] .cs-sweep-shield-line {
  background: rgba(16, 185, 129, 0.14);
  border-color: rgba(52, 211, 153, 0.25);
  color: #d1fae5;
}

.cs-sweep-axis-box {
  padding: 10px 11px;
  border-radius: 8px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-muted);
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.cs-sweep-axis-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.cs-sweep-sub-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-sweep-select,
.cs-sweep-input {
  padding: 6px 9px;
  border-radius: 7px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  font-size: 12px;
}

.cs-sweep-input {
  width: 100%;
  box-sizing: border-box;
}

.cs-sweep-hint {
  font-size: 11px;
  color: var(--cs-text-tertiary);
}

.cs-sweep-inline-row {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  flex-wrap: wrap;
}

.cs-sweep-cell-counter {
  padding: 6px 11px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--cs-surface-muted);
  border: 1px solid var(--cs-border-subtle);
  font-size: 12px;
  font-weight: 600;
  color: var(--cs-text-primary);
}

.cs-sweep-over-limit {
  color: #dc2626;
}

.cs-sweep-exec-options {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-top: 4px;
  border-top: 1px dashed var(--cs-border-subtle);
}

.cs-sweep-checkbox-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--cs-text-primary);
  cursor: pointer;
}

.cs-sweep-actions-bar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}

.cs-sweep-primary-btn,
.cs-sweep-ghost-btn,
.cs-sweep-danger-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
}

.cs-sweep-primary-btn {
  background: var(--cs-accent-primary);
  color: #ffffff;
}

.cs-sweep-primary-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.cs-sweep-ghost-btn {
  background: var(--cs-surface-muted);
  border-color: var(--cs-border-strong);
  color: var(--cs-text-primary);
}

.cs-sweep-danger-btn {
  background: #dc2626;
  color: #ffffff;
}

.cs-sweep-danger-btn--sm {
  padding: 5px 10px;
  font-size: 11.5px;
}

.cs-sweep-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 11px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.45;
}

.cs-sweep-alert--ok {
  background: rgba(5, 150, 105, 0.1);
  border: 1px solid rgba(5, 150, 105, 0.28);
  color: #065f46;
}

body[data-ds-dark-theme] .cs-sweep-alert--ok {
  background: rgba(16, 185, 129, 0.16);
  color: #a7f3d0;
}

.cs-sweep-alert--block {
  background: rgba(220, 38, 38, 0.1);
  border: 1px solid rgba(220, 38, 38, 0.28);
  color: #991b1b;
}

body[data-ds-dark-theme] .cs-sweep-alert--block {
  background: rgba(239, 68, 68, 0.2);
  color: #fecaca;
}

.cs-sweep-alert--warn {
  background: rgba(245, 158, 11, 0.12);
  border: 1px solid rgba(217, 119, 6, 0.3);
  color: #92400e;
}

body[data-ds-dark-theme] .cs-sweep-alert--warn {
  background: rgba(245, 158, 11, 0.2);
  color: #fde68a;
}

.cs-sweep-alert-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cs-sweep-diag-list {
  margin: 0;
  padding-left: 16px;
  font-size: 11.5px;
}

.cs-sweep-results-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.cs-sweep-results-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.cs-sweep-results-title-row h4 {
  margin: 0;
  font-size: 13.5px;
  color: var(--cs-text-primary);
}

.cs-sweep-results-meta {
  margin: 3px 0 0;
  font-size: 11.5px;
  color: var(--cs-text-secondary);
}

.cs-sweep-status-pill {
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 11px;
  font-weight: 600;
  background: var(--cs-surface-muted);
  color: var(--cs-text-primary);
}

.cs-sweep-status-pill--completed {
  background: rgba(5, 150, 105, 0.14);
  color: #047857;
}

body[data-ds-dark-theme] .cs-sweep-status-pill--completed {
  background: rgba(16, 185, 129, 0.22);
  color: #6ee7b7;
}

.cs-sweep-status-pill--running {
  background: rgba(37, 99, 235, 0.14);
  color: #1d4ed8;
}

body[data-ds-dark-theme] .cs-sweep-status-pill--running {
  background: rgba(59, 130, 246, 0.24);
  color: #93c5fd;
}

.cs-sweep-status-pill--partial_stopped,
.cs-sweep-status-pill--failed {
  background: rgba(220, 38, 38, 0.14);
  color: #b91c1c;
}

body[data-ds-dark-theme] .cs-sweep-status-pill--partial_stopped,
body[data-ds-dark-theme] .cs-sweep-status-pill--failed {
  background: rgba(239, 68, 68, 0.22);
  color: #fca5a5;
}

.cs-sweep-legend {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--cs-surface-muted);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.cs-sweep-legend-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--cs-text-secondary);
}

.cs-sweep-legend-items {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.cs-sweep-legend-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  font-size: 11px;
  color: var(--cs-text-primary);
}

.cs-sweep-poster-card {
  border-radius: 9px;
  border: 1px solid var(--cs-border-strong);
  overflow: hidden;
  background: #10141e;
}

.cs-sweep-poster-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  background: var(--cs-surface-muted, #f1f4f9);
  border-bottom: 1px solid var(--cs-border-subtle);
  flex-wrap: wrap;
}

body[data-ds-dark-theme] .cs-sweep-poster-bar {
  background: var(--cs-surface-muted, rgb(36, 38, 46));
}

.cs-sweep-poster-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--cs-text-primary);
}

.cs-sweep-poster-actions {
  display: inline-flex;
  gap: 6px;
}

.cs-sweep-mini-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid var(--cs-border-strong);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}

.cs-sweep-poster-img {
  width: 100%;
  max-height: 320px;
  object-fit: contain;
  display: block;
}

.cs-sweep-matrix {
  display: grid;
  gap: 10px;
}

.cs-sweep-cell {
  border-radius: 9px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-muted);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.cs-sweep-cell--running {
  border-color: rgba(59, 130, 246, 0.55);
}

.cs-sweep-cell--deadlocked_stopped,
.cs-sweep-cell--failed {
  border-color: rgba(220, 38, 38, 0.45);
}

.cs-sweep-cell-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
}

.cs-sweep-cell-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--cs-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-sweep-cell-badge {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  corner-shape: round;
  font-size: 10px;
  font-weight: 600;
  background: var(--cs-surface-muted);
  color: var(--cs-text-secondary);
}

.cs-sweep-cell-badge--succeeded {
  background: rgba(5, 150, 105, 0.14);
  color: #047857;
}

body[data-ds-dark-theme] .cs-sweep-cell-badge--succeeded {
  background: rgba(16, 185, 129, 0.22);
  color: #6ee7b7;
}

.cs-sweep-cell-media {
  position: relative;
  aspect-ratio: 16 / 10;
  background: #10141e;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}

.cs-sweep-cell-thumb-btn {
  width: 100%;
  height: 100%;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  display: block;
}

.cs-sweep-cell-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.cs-sweep-cell-placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  color: #94a3b8;
  font-size: 11px;
}

.cs-sweep-cell-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  padding: 6px 8px;
  background: var(--cs-surface-card);
  border-top: 1px solid var(--cs-border-subtle);
  flex-wrap: wrap;
}

.cs-sweep-cell-seed {
  font-size: 10.5px;
  color: var(--cs-text-tertiary);
}

.cs-sweep-cell-ops {
  display: inline-flex;
  gap: 4px;
}

.cs-sweep-cell-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--cs-border-strong);
  background: transparent;
  color: var(--cs-text-primary);
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
}

.cs-sweep-cell-btn--active {
  border-color: var(--cs-accent-primary);
  background: rgba(37, 99, 235, 0.14);
  color: var(--cs-accent-primary);
}

.cs-sweep-cell-btn--apply {
  border-color: rgba(5, 150, 105, 0.4);
  color: #047857;
}

body[data-ds-dark-theme] .cs-sweep-cell-btn--apply {
  color: #6ee7b7;
}

/* Narrow 460px Right-Dock Responsive Rules for T016 */
@container (max-width: 560px) {
  .cs-run-group {
    position: static;
  }

  .cs-run-menu-popover {
    left: 10px;
    right: 10px;
    width: auto;
    top: calc(100% + 4px);
  }

  .cs-sweep-matrix {
    grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
  }

  .cs-sweep-actions-bar {
    justify-content: stretch;
  }

  .cs-sweep-actions-bar > button {
    flex: 1 1 auto;
    justify-content: center;
  }
}
${COMFY_SCRATCH_WAVE2B_CSS}
${W4_CSS}
${W6_CSS}
${W7_CSS}
.cs-w5, .cs-pack {
  min-width: 0; max-width: 100%; box-sizing: border-box;
  color: var(--cs-text-primary); font-size: 12px; overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.cs-w5 { display: flex; flex-direction: column; gap: 7px; padding: 8px; }
.cs-w5 > div, .cs-w5 label { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.cs-w5 :is(input,select,button) {
  box-sizing: border-box; min-width: 0; max-width: 100%; border-radius: 6px; padding: 5px 7px;
  font: inherit; font-variant-numeric: tabular-nums; color: var(--cs-text-primary);
  background: var(--cs-surface-elevated); border: 1px solid var(--cs-border-subtle);
}
.cs-w5 input:not([type="checkbox"]) { flex: 1 1 140px; }
.cs-w5 button,.cs-w5 summary,.cs-pack summary { cursor:pointer; }
.cs-w5 button:hover { border-color:var(--cs-focus-ring); }
.cs-w5 small { color:var(--cs-text-secondary); font-size:12px; }
.cs-w5 output { white-space:normal; }
.cs-pack { margin: 0 8px; padding: 4px 6px; background:var(--cs-surface-card); max-height: 40%; overflow:auto; flex:none; }
.cs-remote { gap:10px; }
.cs-remote strong { border-bottom: 1px solid var(--cs-border-subtle); padding: 6px 0; }
.cs-drawer-tabs:has([data-env-tab="remote"]) { display:flex; flex-wrap:wrap; }
.cs-macro-controls { color:#fff; background:#C2410C; border-radius:8px; }
.cs-macro-controls > div { justify-content:space-between; }
.cs-my-block { height:18px; line-height:18px; padding:0 7px; font-size:11px; border-radius:999px; corner-shape: round; background:rgba(0,0,0,.18); }

`;
