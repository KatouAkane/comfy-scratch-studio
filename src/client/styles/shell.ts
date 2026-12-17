import { MODULE_THEME_PALETTE } from '../../shared/index.js';

export const SHELL_CSS = `
.cs-studio-root,.cs-studio-root *,.cs-studio-root *::before,.cs-studio-root *::after{box-sizing:border-box}
.cs-studio-root{--cs-bg-canvas:var(--dsw-alias-bg-base,#fff);--cs-bg-dotgrid:var(--dsw-alias-border-l2,rgba(15,23,42,.11));--cs-surface-card:var(--dsw-alias-card-fill,#FAFAFA);--cs-surface-elevated:var(--dsw-alias-bg-layer-2,#fff);--cs-surface-muted:var(--dsw-alias-bg-layer-1,#f1f4f9);--cs-surface-hover:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));--cs-border-subtle:var(--dsw-alias-border-l2,rgba(0,0,0,.10));--cs-border-strong:var(--dsw-alias-border-l1,rgba(15,23,42,.18));--cs-text-primary:var(--dsw-alias-label-primary,#0f1115);--cs-text-secondary:var(--dsw-alias-label-secondary,#61666B);--cs-text-tertiary:var(--dsw-alias-label-tertiary,#596069);--cs-focus-ring:var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4176e6));--cs-accent-primary:var(--dsw-alias-state-business-primary,#3b5bdb);--cs-state-error:var(--dsw-alias-state-error-primary,#dc2626);--cs-state-error-soft:var(--dsw-alias-state-error-secondary,#ef4444);--cs-state-warn:var(--dsw-alias-state-warn-primary,#a14807);--cs-state-ok:#047857;--cs-shadow-panel:var(--dsw-elevation-panel,0 8px 24px rgba(15,23,42,.1));--cs-mod-hat-fill:${MODULE_THEME_PALETTE.preset_hat.lightFill};--cs-mod-hat-border:${MODULE_THEME_PALETTE.preset_hat.lightBorder};--cs-mod-model-fill:${MODULE_THEME_PALETTE.model.lightFill};--cs-mod-model-border:${MODULE_THEME_PALETTE.model.lightBorder};--cs-mod-lora-fill:${MODULE_THEME_PALETTE.lora.lightFill};--cs-mod-lora-border:${MODULE_THEME_PALETTE.lora.lightBorder};--cs-mod-cond-fill:${MODULE_THEME_PALETTE.conditioning.lightFill};--cs-mod-cond-border:${MODULE_THEME_PALETTE.conditioning.lightBorder};--cs-mod-sampler-fill:${MODULE_THEME_PALETTE.sampler.lightFill};--cs-mod-sampler-border:${MODULE_THEME_PALETTE.sampler.lightBorder};--cs-mod-vae-fill:${MODULE_THEME_PALETTE.vae.lightFill};--cs-mod-vae-border:${MODULE_THEME_PALETTE.vae.lightBorder};--cs-mod-image-fill:${MODULE_THEME_PALETTE.image_io.lightFill};--cs-mod-image-border:${MODULE_THEME_PALETTE.image_io.lightBorder};position:relative;display:flex;flex-direction:column;height:100%;min-height:0;width:100%;overflow:hidden;background-color:var(--cs-bg-canvas);color:var(--cs-text-primary);font-family:var(--dsw-font-family,"Segoe UI",system-ui,-apple-system,sans-serif);font-size:var(--dsh-content-font-size,14px);line-height:1.45;color-scheme:light;container-type:inline-size}
body[data-ds-dark-theme] .cs-studio-root{--cs-bg-canvas:var(--dsw-alias-bg-base,rgb(21,21,23));--cs-bg-dotgrid:var(--dsw-alias-border-l2,rgba(255,255,255,.12));--cs-surface-card:var(--dsw-alias-card-fill,rgb(33,33,35));--cs-surface-elevated:var(--dsw-alias-bg-layer-2,rgb(44,44,46));--cs-surface-muted:var(--dsw-alias-bg-layer-1,rgb(36,38,46));--cs-surface-hover:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));--cs-border-subtle:var(--dsw-alias-border-l2,rgba(255,255,255,.12));--cs-border-strong:var(--dsw-alias-border-l1,rgba(255,255,255,.2));--cs-text-primary:var(--dsw-alias-label-primary,rgb(249,250,251));--cs-text-secondary:var(--dsw-alias-label-secondary,rgb(207,211,214));--cs-text-tertiary:var(--dsw-alias-label-tertiary,rgb(163,169,178));--cs-focus-ring:var(--dsw-focus-ring-color,#7aaaff);--cs-accent-primary:#638eff;--cs-state-error:#f87171;--cs-state-error-soft:#fb7185;--cs-state-warn:#fbbf24;--cs-state-ok:#34d399;--cs-shadow-panel:var(--dsw-elevation-panel,0 10px 28px rgba(0,0,0,.45));--cs-mod-hat-fill:${MODULE_THEME_PALETTE.preset_hat.darkFill};--cs-mod-hat-border:${MODULE_THEME_PALETTE.preset_hat.darkBorder};--cs-mod-model-fill:${MODULE_THEME_PALETTE.model.darkFill};--cs-mod-model-border:${MODULE_THEME_PALETTE.model.darkBorder};--cs-mod-lora-fill:${MODULE_THEME_PALETTE.lora.darkFill};--cs-mod-lora-border:${MODULE_THEME_PALETTE.lora.darkBorder};--cs-mod-cond-fill:${MODULE_THEME_PALETTE.conditioning.darkFill};--cs-mod-cond-border:${MODULE_THEME_PALETTE.conditioning.darkBorder};--cs-mod-sampler-fill:${MODULE_THEME_PALETTE.sampler.darkFill};--cs-mod-sampler-border:${MODULE_THEME_PALETTE.sampler.darkBorder};--cs-mod-vae-fill:${MODULE_THEME_PALETTE.vae.darkFill};--cs-mod-vae-border:${MODULE_THEME_PALETTE.vae.darkBorder};--cs-mod-image-fill:${MODULE_THEME_PALETTE.image_io.darkFill};--cs-mod-image-border:${MODULE_THEME_PALETTE.image_io.darkBorder};color-scheme:dark}
.cs-mono{font-family:var(--ds-font-family-code,ui-monospace,"Cascadia Code",Consolas,monospace)}
.cs-studio-root button:focus-visible,.cs-studio-root input:focus-visible,.cs-studio-root textarea:focus-visible,.cs-studio-root select:focus-visible{outline:2px solid var(--cs-focus-ring);outline-offset:1px}
.cs-studio-root{--cs-line:var(--cs-border-subtle);--cs-sub:var(--cs-text-secondary);--cs-ink:var(--cs-text-primary);--cs-card:var(--cs-surface-card);--cs-lift:var(--cs-surface-elevated);--cs-edge:var(--cs-border-strong);--cs-accent:var(--cs-accent-primary);--cs-hover:var(--cs-surface-hover);--cs-dim:var(--cs-text-tertiary);--cs-bg:var(--cs-bg-canvas);--cs-ok:var(--cs-state-ok);--cs-err:var(--cs-state-error);--cs-ring:var(--cs-focus-ring);--cs-muted:var(--cs-surface-muted);--cs-shadow:var(--cs-shadow-panel)}
.cs-header-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 10px;min-height:44px;padding:6px 12px;border-bottom:1px solid var(--cs-line);background:var(--cs-lift);flex-shrink:0;z-index:10}
.cs-header-left,.cs-header-right{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px}
.cs-segmented{display:inline-flex;align-items:center;padding:2px;border-radius:999px;corner-shape: round;border:1px solid var(--cs-line);background:var(--cs-card)}
.cs-seg-btn{border:0;background:transparent;color:var(--cs-sub);font-size:12px;font-weight:500;padding:4px 10px;border-radius:999px;corner-shape: round;cursor:pointer;display:inline-flex;align-items:center;gap:4px;transition:background-color 120ms ease,color 120ms ease}
.cs-seg-btn:hover{color:var(--cs-ink)}
.cs-seg-btn--active{background:var(--cs-lift);color:var(--cs-ink);font-weight:600;box-shadow:0 1px 3px rgba(0,0,0,.14)}
.cs-lock-mini{font-size:10px;opacity:.8}
.cs-tier-switcher{display:inline-flex;align-items:center;gap:3px;padding:2px;border-radius:8px;border:1px solid var(--cs-line);background:var(--cs-card)}
.cs-tier-btn{border:1px solid transparent;background:transparent;color:var(--cs-sub);font-size:11.5px;font-weight:500;padding:3px 8px;border-radius:6px;cursor:pointer;white-space:nowrap;transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease}
.cs-tier-btn:hover{background:var(--cs-hover);color:var(--cs-ink)}
.cs-tier-btn--active{background:var(--cs-mod-hat-border);border-color:var(--cs-mod-hat-border);color:#fff;font-weight:600}
body[data-ds-dark-theme] .cs-tier-btn--active{background:var(--cs-mod-hat-fill)}
.cs-liberation-group{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px}
.cs-pill{border-radius:999px;corner-shape: round;display:inline-flex;align-items:center;gap:5px;padding:3px 9px;font-size:11.5px;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-ink);white-space:nowrap}
.cs-pill--action{cursor:pointer;transition:border-color 120ms ease}
.cs-pill--action:hover{background:var(--cs-hover);border-color:var(--cs-edge)}
.cs-pill--idle-on{background:rgba(124,58,237,.16);border-color:var(--cs-mod-lora-border)}
.cs-dot{width:8px;height:8px;border-radius:50%;corner-shape: round;background:var(--cs-dim);flex-shrink:0}
.cs-dot--ready_idle{background:var(--cs-mod-vae-fill)}
.cs-dot--executing,.cs-dot--starting{background:var(--cs-mod-hat-fill)}
.cs-dot--deadlocked,.cs-dot--error{background:var(--cs-err)}
.cs-vae-badge{border-radius:999px;corner-shape: round;padding:3px 9px;font-size:11px;font-weight:600;color:#fff;background:var(--cs-mod-vae-border);border:1px solid var(--cs-mod-vae-border);white-space:nowrap}
body[data-ds-dark-theme] .cs-vae-badge{background:var(--cs-mod-vae-fill)}
.cs-run-group,.cs-window-actions{display:inline-flex;align-items:center;gap:5px}
.cs-run-btn{border:1px solid transparent;border-radius:8px;padding:5px 12px;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;transition:transform 100ms ease,filter 120ms ease}
.cs-run-btn:hover:not(:disabled){filter:brightness(1.06)}
.cs-run-btn--ready{background:linear-gradient(135deg,#047857,#0369a1);color:#fff}
.cs-run-btn--warn{background:var(--cs-state-warn);color:#fff}
body[data-ds-dark-theme] .cs-run-btn--warn{color:#111827}
.cs-run-btn--blocked{background:var(--cs-err);color:#fff;border-color:rgba(255,255,255,.28)}
.cs-icon-head-btn{width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border-radius:7px;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-ink);font-size:13px;cursor:pointer}
.cs-icon-head-btn:hover{background:var(--cs-hover)}
.cs-preset-strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(268px,1fr));gap:8px;padding:8px 12px;border-bottom:1px solid var(--cs-line);background:var(--cs-card);flex-shrink:0}
.cs-preset-card{position:relative;display:flex;flex-direction:column;gap:4px;padding:9px 12px;border-radius:var(--dsw-radius-md,12px);border:1px solid var(--cs-line);background:var(--cs-lift);color:var(--cs-ink);text-align:left;cursor:pointer;overflow:hidden;transition:border-color 140ms ease,box-shadow 140ms ease}
.cs-preset-card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px}
.cs-preset-card--krea2::before{background:linear-gradient(180deg,#ea580c,#3b5bdb)}
.cs-preset-card--illustrious::before{background:linear-gradient(180deg,#db2777,#7c3aed)}
.cs-preset-card:hover{background:var(--cs-hover);border-color:var(--cs-edge)}
.cs-preset-card--active{border-color:var(--cs-accent);box-shadow:0 0 0 1px var(--cs-accent),0 4px 12px rgba(59,91,219,.12)}
.cs-preset-card-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.cs-preset-card-title{font-size:13px;font-weight:700;color:var(--cs-ink);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-preset-card-desc{font-size:11.5px;color:var(--cs-sub)}
.cs-preset-card-wrap{position:relative;display:flex;min-width:0}
.cs-preset-card-wrap>.cs-preset-card{width:100%}
.cs-preset-card-top--custom{padding-right:24px}
.cs-preset-card-badges{display:inline-flex;align-items:center;gap:5px;flex-shrink:0}
.cs-preset-custom-pill{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;corner-shape: round;font-size:10.5px;font-weight:700;letter-spacing:.02em;background:rgba(234,88,12,.12);color:#c2410c;border:1px solid rgba(234,88,12,.28);white-space:nowrap}
body[data-ds-dark-theme] .cs-preset-custom-pill{background:rgba(251,146,60,.16);color:#fdba74;border-color:rgba(251,146,60,.34)}
.cs-preset-delete-btn{position:absolute;top:7px;right:7px;width:20px;height:20px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:999px;corner-shape: round;border:1px solid rgba(100,116,139,.28);background:rgba(100,116,139,.1);color:var(--cs-sub);font-size:11px;line-height:1;cursor:pointer;opacity:.88;transition:opacity 120ms ease,background 120ms ease,color 120ms ease,border-color 120ms ease}
body[data-ds-dark-theme] .cs-preset-delete-btn{border-color:rgba(255,255,255,.16);background:rgba(255,255,255,.06)}
.cs-preset-card-wrap:hover .cs-preset-delete-btn,.cs-preset-delete-btn:focus-visible{opacity:1}
.cs-preset-delete-btn:hover{background:rgba(239,68,68,.14);border-color:rgba(239,68,68,.36);color:#dc2626}
body[data-ds-dark-theme] .cs-preset-delete-btn:hover{background:rgba(248,113,113,.2);border-color:rgba(248,113,113,.42);color:#fca5a5}
.cs-preset-card--add{border-style:dashed;border-color:var(--cs-edge);background:transparent}
.cs-preset-card--add::before{background:linear-gradient(180deg,#f59e0b,#10b981);opacity:.72}
.cs-preset-card--add:hover{border-style:solid;border-color:var(--cs-accent);background:var(--cs-lift)}
.cs-preset-save-form{display:flex;flex-direction:column;justify-content:center;gap:6px;padding:8px 10px;border-radius:var(--dsw-radius-md,12px);border:1px solid var(--cs-accent);background:var(--cs-lift);box-shadow:0 0 0 1px rgba(59,91,219,.16);min-width:0}
.cs-preset-save-row{display:flex;align-items:center;gap:6px;min-width:0}
.cs-preset-save-input{flex:1 1 auto;min-width:0;height:28px;padding:0 9px;border-radius:7px;border:1px solid var(--cs-edge);background:var(--cs-card);color:var(--cs-ink);font-size:12px;outline:none}
.cs-preset-save-input:focus{border-color:var(--cs-accent)}
.cs-preset-save-input--sub{height:25px;font-size:11px;color:var(--cs-sub)}
.cs-preset-save-btn{flex-shrink:0;height:28px;padding:0 10px;border-radius:7px;border:1px solid var(--cs-edge);background:var(--cs-card);color:var(--cs-ink);font-size:12px;font-weight:600;cursor:pointer}
.cs-preset-save-btn:hover:not(:disabled){background:var(--cs-hover)}
.cs-preset-save-btn--primary{border-color:transparent;background:var(--cs-accent);color:#fff}
.cs-preset-save-btn--primary:hover:not(:disabled){filter:brightness(1.07);background:var(--cs-accent)}
.cs-preset-save-btn:disabled{opacity:.55;cursor:not-allowed}
.cs-preset-save-error{font-size:11px;color:#dc2626;line-height:1.35}
body[data-ds-dark-theme] .cs-preset-save-error{color:#fca5a5}
.cs-workbench-body{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;overflow:hidden}
.cs-stage-host{position:relative;display:flex;flex-direction:column;height:var(--cs-dock-stage-h,286px);min-height:220px;max-height:440px;flex-shrink:0;border-bottom:1px solid var(--cs-line);background:var(--cs-card);overflow:hidden}
.cs-stage-host--collapsed{height:auto;min-height:0;max-height:none}
.cs-stage-resizer{height:6px;flex-shrink:0;cursor:ns-resize;background:transparent;position:relative}
.cs-stage-resizer::after{content:"";position:absolute;left:50%;top:2px;transform:translateX(-50%);width:36px;height:2px;border-radius:999px;corner-shape: round;background:var(--cs-edge);opacity:.65}
.cs-stage-resizer:hover::after{background:var(--cs-accent);opacity:1}
.cs-palette-host{border-bottom:1px solid var(--cs-line);background:var(--cs-card);max-height:240px;overflow:hidden;display:flex;flex-direction:column;flex-shrink:0}
.cs-palette-host--collapsed-narrow{display:none}
.cs-canvas-host{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;min-width:0;overflow:hidden}
@container (min-width: 780px){.cs-workbench-body{display:grid;grid-template-columns:minmax(0,1fr) minmax(300px,41%);grid-template-areas:"canvas stage";grid-template-rows:minmax(0,1fr);min-height:0}
.cs-canvas-host{grid-area:canvas;height:100%}
.cs-stage-host,.cs-stage-host--collapsed{grid-area:stage;height:100%;min-height:0;max-height:none;border-bottom:0;border-left:1px solid var(--cs-line)}
.cs-stage-resizer{display:none}}
`;
