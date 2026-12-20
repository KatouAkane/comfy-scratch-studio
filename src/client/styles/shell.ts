import { MODULE_THEME_PALETTE } from '../../shared/index.js';
export const SHELL_CSS = `
.cs-studio-root,.cs-studio-root *,.cs-studio-root *::before,.cs-studio-root *::after{box-sizing:border-box}
.cs-studio-root{--cs-block-base:#fff;--cs-block-idle-stroke:rgba(15,23,42,.15);--cs-block-top-highlight:rgba(255,255,255,.75);--cs-block-input-bg:#f8fafc;--cs-block-input-border:rgba(15,23,42,.18);--cs-ok-hat:oklch(.56 .13 48);--cs-ok-model:oklch(.54 .13 255);--cs-ok-lora:oklch(.55 .13 300);--cs-ok-cond:oklch(.56 .12 80);--cs-ok-sampler:oklch(.55 .13 345);--cs-ok-vae:oklch(.54 .12 162);--cs-ok-image:oklch(.55 .11 215);--cs-on:#fff;--cs-ctl:#67787e;--cs-bg-canvas:var(--dsw-alias-bg-base,#fff);--cs-bg-dotgrid:var(--dsw-alias-border-l2,rgba(15,23,42,.11));--cs-surface-card:var(--dsw-alias-card-fill,#FAFAFA);--cs-surface-elevated:var(--dsw-alias-bg-layer-2,#fff);--cs-surface-muted:var(--dsw-alias-bg-layer-1,#f1f4f9);--cs-surface-hover:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));--cs-border-subtle:var(--dsw-alias-border-l2,rgba(0,0,0,.10));--cs-border-strong:var(--dsw-alias-border-l1,rgba(15,23,42,.18));--cs-text-primary:var(--dsw-alias-label-primary,#0f1115);--cs-text-secondary:var(--dsw-alias-label-secondary,#61666B);--cs-text-tertiary:var(--dsw-alias-label-tertiary,#596069);--cs-focus-ring:var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4176e6));--cs-accent-primary:var(--dsw-alias-state-business-primary,#19588e);--cs-state-error:var(--dsw-alias-state-error-primary,#a43029);--cs-state-error-soft:var(--dsw-alias-state-error-secondary,#ef4444);--cs-state-warn:var(--dsw-alias-state-warn-primary,#854900);--cs-state-ok:#006952;--cs-shadow-panel:var(--dsw-elevation-panel,0 8px 24px rgba(15,23,42,.1));--cs-mod-hat-fill:${MODULE_THEME_PALETTE.preset_hat.lightFill};--cs-mod-hat-border:${MODULE_THEME_PALETTE.preset_hat.lightBorder};--cs-mod-model-fill:${MODULE_THEME_PALETTE.model.lightFill};--cs-mod-model-border:${MODULE_THEME_PALETTE.model.lightBorder};--cs-mod-lora-fill:${MODULE_THEME_PALETTE.lora.lightFill};--cs-mod-lora-border:${MODULE_THEME_PALETTE.lora.lightBorder};--cs-mod-cond-fill:${MODULE_THEME_PALETTE.conditioning.lightFill};--cs-mod-cond-border:${MODULE_THEME_PALETTE.conditioning.lightBorder};--cs-mod-sampler-fill:${MODULE_THEME_PALETTE.sampler.lightFill};--cs-mod-sampler-border:${MODULE_THEME_PALETTE.sampler.lightBorder};--cs-mod-vae-fill:${MODULE_THEME_PALETTE.vae.lightFill};--cs-mod-vae-border:${MODULE_THEME_PALETTE.vae.lightBorder};--cs-mod-image-fill:${MODULE_THEME_PALETTE.image_io.lightFill};--cs-mod-image-border:${MODULE_THEME_PALETTE.image_io.lightBorder};position:relative;display:flex;flex-direction:column;height:100%;min-height:0;width:100%;overflow:hidden;background-color:var(--cs-bg-canvas);color:var(--cs-text-primary);font-family:var(--dsw-font-family,"Segoe UI",system-ui,-apple-system,sans-serif);font-size:var(--dsh-content-font-size,14px);line-height:1.45;color-scheme:light;container-type:size}
body[data-ds-dark-theme] .cs-studio-root{--cs-block-base:#1c1e24;--cs-block-idle-stroke:rgba(255,255,255,.11);--cs-block-top-highlight:rgba(255,255,255,.07);--cs-block-input-bg:#14161b;--cs-block-input-border:rgba(255,255,255,.15);--cs-ok-hat:oklch(.73 .12 52);--cs-ok-model:oklch(.72 .12 255);--cs-ok-lora:oklch(.72 .12 300);--cs-ok-cond:oklch(.74 .11 85);--cs-ok-sampler:oklch(.72 .12 345);--cs-ok-vae:oklch(.73 .11 162);--cs-ok-image:oklch(.73 .10 215);--cs-nav-bg:#32465d;--cs-nav-fg:#edf5ff;--cs-on:#101315;--cs-ctl:#819097;--cs-bg-canvas:var(--dsw-alias-bg-base,#131417);--cs-bg-dotgrid:var(--dsw-alias-border-l2,rgba(255,255,255,.04));--cs-surface-card:var(--dsw-alias-card-fill,rgb(33,33,35));--cs-surface-elevated:var(--dsw-alias-bg-layer-2,rgb(44,44,46));--cs-surface-muted:var(--dsw-alias-bg-layer-1,rgb(36,38,46));--cs-surface-hover:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));--cs-border-subtle:var(--dsw-alias-border-l2,rgba(255,255,255,.12));--cs-border-strong:var(--dsw-alias-border-l1,rgba(255,255,255,.2));--cs-text-primary:var(--dsw-alias-label-primary,rgb(249,250,251));--cs-text-secondary:var(--dsw-alias-label-secondary,rgb(207,211,214));--cs-text-tertiary:var(--dsw-alias-label-tertiary,rgb(163,169,178));--cs-focus-ring:var(--dsw-focus-ring-color,#7aaaff);--cs-accent-primary:#94c9ff;--cs-state-error:#ffa39a;--cs-state-error-soft:#fb7185;--cs-state-warn:#fbbf24;--cs-state-ok:#34d399;--cs-shadow-panel:var(--dsw-elevation-panel,0 10px 28px rgba(0,0,0,.45));--cs-mod-hat-fill:${MODULE_THEME_PALETTE.preset_hat.darkFill};--cs-mod-hat-border:${MODULE_THEME_PALETTE.preset_hat.darkBorder};--cs-mod-model-fill:${MODULE_THEME_PALETTE.model.darkFill};--cs-mod-model-border:${MODULE_THEME_PALETTE.model.darkBorder};--cs-mod-lora-fill:${MODULE_THEME_PALETTE.lora.darkFill};--cs-mod-lora-border:${MODULE_THEME_PALETTE.lora.darkBorder};--cs-mod-cond-fill:${MODULE_THEME_PALETTE.conditioning.darkFill};--cs-mod-cond-border:${MODULE_THEME_PALETTE.conditioning.darkBorder};--cs-mod-sampler-fill:${MODULE_THEME_PALETTE.sampler.darkFill};--cs-mod-sampler-border:${MODULE_THEME_PALETTE.sampler.darkBorder};--cs-mod-vae-fill:${MODULE_THEME_PALETTE.vae.darkFill};--cs-mod-vae-border:${MODULE_THEME_PALETTE.vae.darkBorder};--cs-mod-image-fill:${MODULE_THEME_PALETTE.image_io.darkFill};--cs-mod-image-border:${MODULE_THEME_PALETTE.image_io.darkBorder};color-scheme:dark}
.cs-mono{font-family:var(--ds-font-family-code,ui-monospace,"Cascadia Code",Consolas,monospace)}
.cs-studio-root button:focus-visible,.cs-studio-root input:focus-visible,.cs-studio-root textarea:focus-visible,.cs-studio-root select:focus-visible{outline:2px solid var(--cs-focus-ring);outline-offset:1px}
.cs-studio-root{--cs-warn:var(--cs-state-warn);--cs-line:var(--cs-border-subtle);--cs-sub:var(--cs-text-secondary);--cs-ink:var(--cs-text-primary);--cs-card:var(--cs-surface-card);--cs-lift:var(--cs-surface-elevated);--cs-edge:var(--cs-border-strong);--cs-accent:var(--cs-accent-primary);--cs-hover:var(--cs-surface-hover);--cs-dim:var(--cs-text-tertiary);--cs-bg:var(--cs-bg-canvas);--cs-ok:var(--cs-state-ok);--cs-err:var(--cs-state-error);--cs-ring:var(--cs-focus-ring);--cs-muted:var(--cs-surface-muted);--cs-shadow:var(--cs-shadow-panel)}
.cs-header-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 10px;min-height:44px;padding:6px 12px;border-bottom:1px solid var(--cs-line);background:var(--cs-lift);flex-shrink:0;z-index:10}
.cs-header-left,.cs-header-right{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px}
.cs-segmented{display:inline-flex;align-items:center;padding:2px;border-radius:999px;corner-shape: round;border:1px solid var(--cs-line);background:var(--cs-card)}
.cs-seg-btn{border:0;background:transparent;color:var(--cs-sub);font-size:12px;font-weight:500;padding:4px 10px;border-radius:999px;corner-shape: round;cursor:pointer;display:inline-flex;align-items:center;gap:4px}
.cs-seg-btn:hover{color:var(--cs-ink)}
.cs-seg-btn--active{background:var(--cs-lift);color:var(--cs-ink);font-weight:600}
.cs-lock-mini{font-size:10px;opacity:.8}
.cs-tier-switcher{display:inline-flex;align-items:center;gap:3px;padding:2px;border-radius:8px;border:1px solid var(--cs-line);background:var(--cs-card)}
.cs-tier-btn{border:1px solid transparent;background:transparent;color:var(--cs-sub);font-size:11.5px;font-weight:500;padding:3px 8px;border-radius:6px;cursor:pointer;white-space:nowrap}
.cs-tier-btn:hover{background:var(--cs-hover);color:var(--cs-ink)}
.cs-tier-btn--active{background:#1d4ed8;border-color:#1d4ed8;color:#fff;font-weight:600}
.cs-pill{border-radius:999px;corner-shape: round;display:inline-flex;align-items:center;gap:5px;padding:3px 9px;font-size:11.5px;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-ink);white-space:nowrap}
.cs-pill--action{cursor:pointer}.cs-pill--action:hover{background:var(--cs-hover);border-color:var(--cs-edge)}
.cs-dot{width:8px;height:8px;border-radius:50%;corner-shape: round;background:var(--cs-dim);flex-shrink:0}
.cs-dot--ready_idle{background:var(--cs-mod-vae-fill)}.cs-dot--executing,.cs-dot--starting{background:var(--cs-mod-hat-fill)}.cs-dot--deadlocked,.cs-dot--error{background:var(--cs-err)}
.cs-run-group{display:inline-flex;align-items:center;gap:5px}
.cs-run-btn{border:1px solid transparent;border-radius:8px;padding:5px 12px;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap}
.cs-run-btn:hover:not(:disabled){filter:brightness(1.06)}
.cs-run-btn--ready{background:#006952;color:#fff}.cs-run-btn--running{background:#1d4ed8;color:#fff}
.cs-run-btn--warn{background:var(--cs-state-warn);color:var(--cs-on)}
.cs-run-btn--blocked{background:var(--cs-err);color:#fff}
.cs-icon-head-btn{width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-ink);font-size:13px;cursor:pointer}
.cs-icon-head-btn:hover{background:var(--cs-hover)}
.cs-preset-card{position:relative;display:flex;flex-direction:column;gap:4px;padding:9px 12px;border-radius:var(--dsw-radius-md,12px);border:1px solid var(--cs-line);background:var(--cs-lift);color:var(--cs-ink);text-align:left;cursor:pointer;overflow:hidden;transition:border-color 140ms ease}
.cs-preset-card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px}
.cs-preset-card--krea2::before{background:#ea580c}
.cs-preset-card--illustrious::before{background:#db2777}
.cs-preset-card:hover{background:var(--cs-hover);border-color:var(--cs-edge)}
.cs-preset-card--active{border-color:var(--cs-accent)}
.cs-preset-card-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.cs-preset-card-title{font-size:13px;font-weight:700;color:var(--cs-ink);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-preset-card-desc{font-size:11.5px;color:var(--cs-sub)}
.cs-preset-card-wrap{position:relative;display:flex;min-width:0}
.cs-preset-card-wrap>.cs-preset-card{width:100%}
.cs-preset-card-top--custom{padding-right:24px}
.cs-preset-card-badges{display:inline-flex;align-items:center;gap:5px;flex-shrink:0}
.cs-preset-custom-pill{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;corner-shape: round;font-size:10.5px;font-weight:700;background:rgba(234,88,12,.12);color:var(--cs-state-warn);border:1px solid rgba(234,88,12,.28);white-space:nowrap}
.cs-preset-delete-btn{position:absolute;top:7px;right:7px;width:20px;height:20px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:999px;corner-shape: round;border:1px solid rgba(100,116,139,.28);background:rgba(100,116,139,.1);color:var(--cs-sub);font-size:11px;cursor:pointer;opacity:.88}
.cs-preset-delete-btn:hover{background:rgba(239,68,68,.14);border-color:rgba(239,68,68,.36);color:#a43029}
.cs-preset-save-row{display:flex;align-items:center;gap:6px;min-width:0}
.cs-preset-save-input{flex:1 1 auto;min-width:0;height:28px;padding:0 9px;border-radius:7px;border:1px solid var(--cs-edge);background:var(--cs-card);color:var(--cs-ink);font-size:12px;outline:none}
.cs-preset-save-btn{flex-shrink:0;height:28px;padding:0 10px;border-radius:7px;border:1px solid var(--cs-edge);background:var(--cs-card);color:var(--cs-ink);font-size:12px;font-weight:600;cursor:pointer}
.cs-preset-save-btn--primary{border-color:transparent;background:var(--cs-accent);color:var(--cs-on)}
.cs-preset-save-error{font-size:11px;color:#a43029}
.cs-workbench-body{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;overflow:hidden}
.cs-stage-host{position:relative;display:flex;flex-direction:column;height:var(--cs-dock-stage-h,286px);min-height:220px;max-height:440px;flex-shrink:0;border-bottom:1px solid var(--cs-line);background:var(--cs-card);overflow:hidden}
.cs-stage-host--collapsed{height:auto;min-height:0;max-height:none}
.cs-stage-resizer{height:6px;flex-shrink:0;cursor:ns-resize;background:transparent;position:relative}
.cs-stage-resizer::after{content:"";position:absolute;left:50%;top:2px;transform:translateX(-50%);width:36px;height:2px;border-radius:999px;corner-shape: round;background:var(--cs-edge);opacity:.65}
.cs-stage-resizer:hover::after{background:var(--cs-accent);opacity:1}
.cs-palette-host{border-bottom:1px solid var(--cs-line);background:var(--cs-card);max-height:240px;overflow:hidden;display:flex;flex-direction:column;flex-shrink:0}
.cs-palette-host--collapsed-narrow{display:none}
.cs-canvas-host{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;min-width:0;overflow:hidden}
@container (min-width: 780px){.cs-workbench-body{display:grid;grid-template-columns:minmax(0,1fr) var(--cs-stage-col,340px);grid-template-areas:"canvas stage";grid-template-rows:minmax(0,1fr);min-height:0}
.cs-workbench-body--no-palette{grid-template-columns:minmax(0,1fr) var(--cs-stage-col,340px);grid-template-areas:"canvas stage"}
.cs-canvas-host{grid-area:canvas;height:100%;min-width:0}
.cs-stage-host{grid-area:stage;position:relative;height:100%;min-height:0;max-height:none;border-bottom:0;border-left:1px solid var(--cs-line)}
.cs-stage-host--collapsed{width:36px;min-width:36px;padding:0;overflow:hidden}
.cs-stage-resizer{display:none}}
`;
