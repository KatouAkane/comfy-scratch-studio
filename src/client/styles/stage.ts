import { MODULE_THEME_PALETTE } from '../../shared/index.js';

export const STAGE_CSS = `
.cs-stage-panel{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;min-width:0;background:var(--cs-card);color:var(--cs-ink)}
.cs-stage-panel--dock{overflow-y:auto}
.cs-stage-panel--dock .cs-stage-viewport{flex:1 0 162px;min-height:162px}
.cs-stage-header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-bottom:1px solid var(--cs-line);background:var(--cs-lift);flex-shrink:0}
.cs-stage-header-left{display:inline-flex;align-items:center;gap:7px;min-width:0}
.cs-stage-title{font-size:12.5px;font-weight:700;white-space:nowrap}
.cs-stage-status-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;corner-shape: round;font-size:11px;font-weight:600;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-sub);white-space:nowrap}
.cs-stage-status-dot{width:6px;height:6px;border-radius:50%;corner-shape: round;background:var(--cs-dim)}
.cs-stage-status-pill--running,.cs-stage-status-pill--submitting{color:var(--cs-accent);border-color:rgba(59,91,219,.35)}
.cs-stage-status-pill--running .cs-stage-status-dot,.cs-stage-status-pill--submitting .cs-stage-status-dot{background:var(--cs-accent)}
.cs-stage-status-pill--succeeded{color:var(--cs-ok);border-color:rgba(5,150,105,.35)}
.cs-stage-status-pill--succeeded .cs-stage-status-dot{background:var(--cs-ok)}
.cs-stage-status-pill--deadlocked_terminated{color:var(--cs-state-warn);border-color:rgba(217,119,6,.45)}
.cs-stage-status-pill--deadlocked_terminated .cs-stage-status-dot{background:var(--cs-state-warn)}
.cs-stage-header-actions{display:inline-flex;align-items:center;gap:4px;flex-shrink:0}
.cs-stage-mini-btn{display:inline-flex;align-items:center;justify-content:center;min-width:26px;height:26px;padding:0 7px;border-radius:7px;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-ink);font-size:11.5px;font-weight:600;cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease}
.cs-stage-mini-btn:hover{background:var(--cs-hover);border-color:var(--cs-edge)}
.cs-stage-mini-btn--active{background:var(--cs-accent);color:#fff;border-color:transparent}
.cs-stage-guide-line{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 10px;background:rgba(59,91,219,.09);border-bottom:1px solid rgba(59,91,219,.22);color:var(--cs-ink);font-size:11.5px;flex-shrink:0}
body[data-ds-dark-theme] .cs-stage-guide-line{background:rgba(99,142,255,.14);border-bottom-color:rgba(99,142,255,.28)}
.cs-stage-guide-close{border:0;background:transparent;color:var(--cs-sub);cursor:pointer;font-size:12px}
.cs-stage-recovery-stack{display:flex;flex-direction:column;gap:6px;padding:8px 10px 0;flex-shrink:0}
.cs-deadlock-card{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:10px;border:1.5px solid rgba(217,119,6,.5);background:rgba(245,158,11,.11);color:var(--cs-ink)}
body[data-ds-dark-theme] .cs-deadlock-card{background:rgba(245,158,11,.15);border-color:rgba(251,191,36,.5)}
.cs-deadlock-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}
.cs-deadlock-title-wrap{display:inline-flex;align-items:baseline;gap:6px}
.cs-deadlock-icon{color:var(--cs-state-warn);font-weight:700}
.cs-deadlock-title{font-size:12.5px;font-weight:700;line-height:1.35}
.cs-deadlock-dismiss{border:0;background:transparent;color:var(--cs-sub);cursor:pointer;font-size:13px}
.cs-deadlock-desc{margin:0;font-size:11.5px;color:var(--cs-sub)}
.cs-deadlock-forbidden{color:var(--cs-err);font-weight:700}
.cs-deadlock-meta{display:flex;flex-wrap:wrap;gap:5px}
.cs-deadlock-chip{padding:2px 7px;border-radius:999px;corner-shape: round;font-size:10.5px;font-weight:600;background:var(--cs-lift);border:1px solid var(--cs-line);color:var(--cs-ink)}
.cs-deadlock-chip--vae{color:var(--cs-ok);border-color:rgba(5,150,105,.35)}
.cs-deadlock-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px}
.cs-deadlock-btn{border-radius:8px;padding:6px 11px;font-size:12px;font-weight:700;cursor:pointer;transition:opacity 120ms ease,background-color 120ms ease}
.cs-deadlock-btn:disabled{opacity:.55;cursor:not-allowed}
.cs-deadlock-btn--primary{border:0;background:#d97706;color:#fff}
.cs-deadlock-btn--primary:hover:not(:disabled){background:#b45309}
.cs-deadlock-btn--secondary{border:1px solid var(--cs-edge);background:var(--cs-lift);color:var(--cs-ink)}
.cs-deadlock-btn--secondary:hover:not(:disabled){background:var(--cs-hover)}
.cs-approval-banner{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin:8px 10px 0;padding:9px 11px;border-radius:9px;border:1.5px solid rgba(59,91,219,.42);background:rgba(59,91,219,.08);flex-shrink:0}
body[data-ds-dark-theme] .cs-approval-banner{background:rgba(99,142,255,.14);border-color:rgba(99,142,255,.45)}
.cs-approval-copy{display:flex;flex-direction:column;gap:2px;font-size:11.5px;color:var(--cs-sub)}
.cs-approval-copy strong{color:var(--cs-ink);font-size:12px}
.cs-approval-actions{display:inline-flex;align-items:center;gap:6px}
.cs-approval-btn{border:1px solid var(--cs-edge);background:var(--cs-lift);color:var(--cs-ink);border-radius:7px;padding:5px 10px;font-size:11.5px;font-weight:600;cursor:pointer}
.cs-approval-btn--run{border:0;background:var(--cs-ok);color:#fff}
.cs-stage-viewport{position:relative;flex:1 1 auto;min-height:148px;margin:8px 10px;padding:8px 10px 42px;border-radius:10px;border:1px solid var(--cs-line);background:#edf0f6;display:flex;align-items:center;justify-content:center;overflow:hidden}
body[data-ds-dark-theme] .cs-stage-viewport{background:rgb(14,15,19)}
.cs-stage-viewport--actual{overflow:auto;align-items:flex-start;justify-content:flex-start}
.cs-stage-progress-track{position:absolute;left:0;right:0;top:0;height:3px;background:rgba(128,128,128,.18);z-index:4}
.cs-stage-progress-fill{height:100%;background:linear-gradient(90deg,#3b5bdb,#059669);transition:width 160ms ease}
.cs-stage-img{width:100%;height:100%;max-width:100%;max-height:100%;object-fit:contain;display:block;border-radius:6px}
.cs-stage-viewport--actual .cs-stage-img{width:auto;height:auto;max-width:none;max-height:none}
.cs-stage-img--denoising{transition:opacity 120ms ease}
.cs-stage-empty{display:flex;flex-direction:column;align-items:center;text-align:center;padding:16px;gap:6px;max-width:340px}
.cs-stage-empty-glyph{width:38px;height:38px;border-radius:50%;corner-shape: round;display:inline-flex;align-items:center;justify-content:center;background:rgba(5,150,105,.14);color:var(--cs-ok);font-size:19px}
.cs-stage-empty-title{font-size:12.5px;font-weight:700;color:var(--cs-ink)}
.cs-stage-empty-sub{margin:0;font-size:11.5px;color:var(--cs-sub)}
.cs-stage-cancel-btn{position:absolute;top:10px;right:10px;border:1px solid rgba(220,38,38,.45);background:rgba(220,38,38,.88);color:#fff;border-radius:999px;corner-shape: round;padding:3px 10px;font-size:11px;font-weight:600;cursor:pointer;z-index:5}
.cs-stage-multi-nav{position:absolute;top:10px;left:10px;display:inline-flex;gap:4px;z-index:5}
.cs-stage-multi-dot{width:22px;height:22px;border-radius:50%;corner-shape: round;border:1px solid rgba(255,255,255,.4);background:rgba(15,23,42,.65);color:#fff;font-size:11px;font-weight:700;cursor:pointer}
.cs-stage-multi-dot--active{background:var(--cs-accent);border-color:#fff}
.cs-stage-telemetry{position:absolute;left:50%;bottom:10px;transform:translateX(-50%);max-width:calc(100% - 16px);display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;corner-shape: round;background:rgba(255,255,255,.86);color:#0f1115;border:1px solid rgba(15,23,42,.14);backdrop-filter:blur(12px);font-size:11px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;z-index:5}
.cs-stage-panel--dock .cs-stage-telemetry{max-width:calc(100% - 10px);gap:4px;padding:4px 9px;font-size:10.5px}
body[data-ds-dark-theme] .cs-stage-telemetry{background:rgba(20,22,28,.84);color:#f9fafb;border-color:rgba(255,255,255,.16)}
.cs-stage-arch-tag{padding:1px 6px;border-radius:999px;corner-shape: round;font-size:10px;font-weight:700;color:#fff}
.cs-stage-arch-tag--krea2{background:#0f766e}
.cs-stage-arch-tag--illustrious{background:#be185d}
.cs-stage-sep{opacity:.45}
.cs-stage-vae-lock{color:var(--cs-ok);font-weight:700}
.cs-stage-filmstrip{display:flex;align-items:center;gap:7px;padding:7px 10px 8px;border-top:1px solid var(--cs-line);background:var(--cs-lift);overflow-x:auto;min-height:58px;flex-shrink:0}
.cs-stage-filmstrip-empty{font-size:11px;color:var(--cs-dim)}
.cs-filmstrip-item{display:inline-flex;align-items:center;gap:7px;padding:3px 8px 3px 3px;border-radius:8px;border:1.5px solid var(--cs-line);background:var(--cs-card);color:var(--cs-ink);cursor:pointer;flex-shrink:0;transition:border-color 120ms ease}
.cs-filmstrip-item:hover{border-color:var(--cs-edge)}
.cs-filmstrip-item--active{border-color:var(--cs-accent)}
.cs-filmstrip-item--deadlocked_terminated{border-color:rgba(217,119,6,.65)}
.cs-filmstrip-thumb-box{width:40px;height:32px;border-radius:5px;overflow:hidden;background:var(--cs-bg);display:flex;align-items:center;justify-content:center;flex-shrink:0}
.cs-filmstrip-thumb{width:100%;height:100%;object-fit:cover;display:block}
.cs-filmstrip-placeholder{font-size:13px;color:var(--cs-sub)}
.cs-filmstrip-meta{display:flex;flex-direction:column;align-items:flex-start;line-height:1.25}
.cs-filmstrip-seed{font-size:10.5px;font-weight:700}
.cs-filmstrip-step{font-size:10px;color:var(--cs-sub)}
.cs-pip-stage{position:fixed;z-index:1200;display:flex;flex-direction:column;border-radius:12px;border:1px solid var(--cs-edge);background:var(--cs-lift);box-shadow:0 18px 46px rgba(15,23,42,.28);overflow:hidden}
body[data-ds-dark-theme] .cs-pip-stage{box-shadow:0 22px 54px rgba(0,0,0,.62)}
.cs-pip-dragbar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;background:var(--cs-lift);border-bottom:1px solid var(--cs-line);cursor:move;user-select:none;flex-shrink:0}
.cs-pip-dragbar-title{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--cs-ink)}
.cs-pip-zero-port{padding:1px 7px;border-radius:999px;corner-shape: round;font-size:10px;font-weight:600;color:var(--cs-ok);background:rgba(5,150,105,.12)}
.cs-pip-dragbar-actions{display:inline-flex;align-items:center;gap:4px}
.cs-pip-body{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}
.cs-pip-resize-handle{position:absolute;right:2px;bottom:2px;width:14px;height:14px;cursor:nwse-resize;background:linear-gradient(135deg,transparent 50%,var(--cs-edge) 50%);border-bottom-right-radius:10px;opacity:.7}
.cs-pip-resize-handle:hover{opacity:1}
.cs-toolview-card{--cs-tv-bg:var(--dsw-alias-card-fill,#f8f9fb);--cs-tv-surface:var(--dsw-alias-bg-layer-2,#fff);--cs-tv-border:var(--dsw-alias-border-l2,rgba(15,23,42,.12));--cs-tv-text:var(--dsw-alias-label-primary,#0f1115);--cs-tv-sub:var(--dsw-alias-label-secondary,#596068);--cs-tv-ok:#059669;--cs-tv-warn:#d97706;--cs-tv-err:#dc2626;--cs-tv-accent:#3b5bdb;box-sizing:border-box;display:flex;flex-direction:column;gap:7px;padding:10px 12px;border-radius:10px;border:1px solid var(--cs-tv-border);border-left:3.5px solid var(--cs-tv-accent);background:var(--cs-tv-bg);color:var(--cs-tv-text);font-family:var(--dsw-font-family,"Segoe UI",system-ui,-apple-system,sans-serif);font-size:13px;line-height:1.45}
body[data-ds-dark-theme] .cs-toolview-card{--cs-tv-bg:var(--dsw-alias-card-fill,rgb(32,33,37));--cs-tv-surface:var(--dsw-alias-bg-layer-2,rgb(42,43,48));--cs-tv-border:var(--dsw-alias-border-l2,rgba(255,255,255,.14));--cs-tv-text:var(--dsw-alias-label-primary,rgb(249,250,251));--cs-tv-sub:var(--dsw-alias-label-secondary,rgb(203,208,214));--cs-tv-ok:#34d399;--cs-tv-warn:#fbbf24;--cs-tv-err:#f87171;--cs-tv-accent:#638eff}
.cs-tv--hat{--cs-tv-accent:${MODULE_THEME_PALETTE.preset_hat.lightFill}}
.cs-tv--model{--cs-tv-accent:${MODULE_THEME_PALETTE.model.lightFill}}
.cs-tv--lora{--cs-tv-accent:${MODULE_THEME_PALETTE.lora.lightFill}}
.cs-tv--sampler{--cs-tv-accent:${MODULE_THEME_PALETTE.sampler.lightFill}}
.cs-tv--vae{--cs-tv-accent:${MODULE_THEME_PALETTE.vae.lightFill}}
.cs-tv--image{--cs-tv-accent:${MODULE_THEME_PALETTE.image_io.lightFill}}
.cs-tv-header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px}
.cs-tv-title-group{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px}
.cs-tv-icon{font-size:14px}
.cs-tv-title{font-size:13px;font-weight:700}
.cs-tv-badge{padding:2px 8px;border-radius:999px;corner-shape: round;font-size:11px;font-weight:700}
.cs-tv-badge--ok{background:rgba(5,150,105,.14);color:var(--cs-tv-ok)}
.cs-tv-badge--running{background:rgba(59,91,219,.14);color:var(--cs-tv-accent)}
.cs-tv-badge--approval{background:rgba(217,119,6,.16);color:var(--cs-tv-warn)}
.cs-tv-badge--blocked,.cs-tv-badge--error{background:rgba(220,38,38,.15);color:var(--cs-tv-err)}
.cs-tv-badge--stopped{background:rgba(128,128,128,.16);color:var(--cs-tv-sub)}
.cs-tv-chip{padding:1.5px 7px;border-radius:999px;corner-shape: round;font-size:11px;font-weight:600;border:1px solid var(--cs-tv-border);background:var(--cs-tv-surface);color:var(--cs-tv-sub)}
.cs-tv-chip--krea2{color:#0f766e;border-color:rgba(15,118,110,.35)}
body[data-ds-dark-theme] .cs-tv-chip--krea2{color:#5eead4}
.cs-tv-chip--illustrious{color:#be185d;border-color:rgba(190,24,93,.35)}
body[data-ds-dark-theme] .cs-tv-chip--illustrious{color:#f9a8d4}
.cs-tv-chip--lock{color:var(--cs-tv-warn);border-color:rgba(217,119,6,.35)}
.cs-tv-actions{display:inline-flex;gap:5px}
.cs-tv-btn{border:1px solid var(--cs-tv-border);background:var(--cs-tv-surface);color:var(--cs-tv-text);border-radius:6px;padding:2px 8px;font-size:11px;font-weight:600;cursor:pointer}
.cs-tv-summary{font-size:12.5px;color:var(--cs-tv-text)}
.cs-tv-prompt-excerpt{display:flex;align-items:baseline;gap:6px;padding:5px 8px;border-radius:7px;background:var(--cs-tv-surface);border:1px solid var(--cs-tv-border);font-size:11.5px;color:var(--cs-tv-sub)}
.cs-tv-excerpt-label{font-weight:700;color:var(--cs-tv-text);flex-shrink:0}
.cs-tv-excerpt-text{overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word}
.cs-tv-cta-row{display:flex;align-items:center;gap:8px}
.cs-tv-cta-btn{border:0;border-radius:8px;padding:6px 12px;background:var(--cs-tv-accent);color:#fff;font-size:12px;font-weight:700;cursor:pointer}
.cs-tv-train-grid{display:flex;flex-wrap:wrap;gap:8px 12px;font-size:11.5px;color:var(--cs-tv-sub)}
.cs-tv-risk-tag{color:var(--cs-tv-err);font-weight:700}
.cs-tv-gallery{display:flex;flex-wrap:wrap;gap:8px;margin-top:2px}
.cs-tv-thumb-link{display:inline-flex;flex-direction:column;gap:3px;padding:4px;border-radius:8px;border:1px solid var(--cs-tv-border);background:var(--cs-tv-surface);text-decoration:none;color:var(--cs-tv-sub)}
.cs-tv-thumb{width:148px;height:92px;object-fit:cover;border-radius:5px;display:block}
.cs-tv-thumb-caption{font-size:10.5px;text-align:center}
.cs-tv-raw{margin:0;padding:8px 10px;border-radius:7px;border:1px solid var(--cs-tv-border);background:var(--cs-tv-surface);color:var(--cs-tv-sub);font-size:11px;white-space:pre-wrap;word-break:break-word;max-height:180px;overflow-y:auto}
.cs-pill--lora{border-color:rgba(124,58,237,.38);background:rgba(124,58,237,.1);color:#6d28d9;font-weight:600}
.cs-pill--lora:hover{background:rgba(124,58,237,.18)}
.cs-pill--lora-open{background:var(--cs-mod-lora-fill);border-color:var(--cs-mod-lora-border);color:#fff}
body[data-ds-dark-theme] .cs-pill--lora{border-color:rgba(167,139,250,.42);background:rgba(124,58,237,.22);color:#ddd6fe}
body[data-ds-dark-theme] .cs-pill--lora-open{background:var(--cs-mod-lora-fill);border-color:var(--cs-mod-lora-border);color:#fff}
.cs-lora-unread-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 5px;border-radius:999px;corner-shape: round;background:var(--cs-mod-lora-fill);color:#fff;font-size:10px;font-weight:700}
.cs-pill--lora-open .cs-lora-unread-badge{background:rgba(255,255,255,.24)}
.cs-lora-block-search-btn{display:inline-flex;align-items:center;gap:5px;border:1px solid rgba(255,255,255,.3);background:rgba(255,255,255,.14);color:#fff;border-radius:999px;corner-shape: round;padding:3px 10px;font-size:11px;font-weight:600;cursor:pointer;transition:background-color 120ms ease}
.cs-lora-block-search-btn:hover{background:rgba(255,255,255,.24)}
.cs-pill--train{border-color:rgba(2,132,199,.38);background:rgba(2,132,199,.1);color:#0369a1;font-weight:600}
.cs-pill--train:hover{background:rgba(2,132,199,.18)}
.cs-pill--train-open{background:var(--cs-mod-image-fill);border-color:var(--cs-mod-image-border);color:#fff}
body[data-ds-dark-theme] .cs-pill--train{border-color:rgba(56,189,248,.42);background:rgba(2,132,199,.22);color:#bae6fd}
body[data-ds-dark-theme] .cs-pill--train-open{background:var(--cs-mod-image-fill);border-color:var(--cs-mod-image-border);color:#fff}
.cs-train-unread-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:999px;corner-shape: round;background:#0284c7;color:#fff;font-size:10px;font-weight:700}
.cs-pill--train-open .cs-train-unread-badge{background:rgba(255,255,255,.25)}
.cs-pill--clickable{cursor:pointer}
.cs-pill--clickable:hover{background:var(--cs-hover)}
.cs-pill--env-cta{background:rgba(5,150,105,.14);border-color:rgba(5,150,105,.42);color:#065f46;font-weight:600}
body[data-ds-dark-theme] .cs-pill--env-cta{background:rgba(16,185,129,.24);border-color:rgba(52,211,153,.52);color:#ecfdf5}
.cs-env-guidance-banner{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:6px 12px;border-bottom:1px solid rgba(5,150,105,.28);background:linear-gradient(90deg,rgba(5,150,105,.11),rgba(59,91,219,.08));font-size:12px;flex-shrink:0}
body[data-ds-dark-theme] .cs-env-guidance-banner{background:linear-gradient(90deg,rgba(16,185,129,.16),rgba(99,142,255,.14));border-bottom-color:rgba(52,211,153,.3)}
.cs-env-guidance-actions{display:flex;align-items:center;gap:6px}
.cs-env-banner-close{border:none;background:transparent;color:var(--cs-sub);cursor:pointer;padding:2px 6px;border-radius:6px;font-size:12px}
.cs-env-banner-close:hover{background:var(--cs-hover)}
.cs-upload-trigger{display:inline-flex;align-items:center;cursor:pointer;user-select:none}
.cs-ref-preview-strip{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:8px;background:rgba(0,0,0,.16);border:1px solid rgba(255,255,255,.18)}
body[data-ds-dark-theme] .cs-ref-preview-strip{background:rgba(0,0,0,.28);border-color:rgba(255,255,255,.14)}
.cs-ref-preview-thumb{width:38px;height:38px;object-fit:cover;border-radius:6px;border:1px solid rgba(255,255,255,.32);flex-shrink:0}
.cs-ref-preview-meta{font-size:11px;color:rgba(255,255,255,.92);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-twin-filter-bar{display:flex;align-items:center;flex-wrap:wrap;gap:5px;margin-top:8px}
.cs-twin-profile-grid{display:flex;flex-direction:column;gap:6px;margin-top:8px;max-height:360px;overflow-y:auto;padding-right:2px}
.cs-twin-empty-state{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:10px 12px;border-radius:8px;border:1px dashed var(--cs-line);background:var(--cs-lift);font-size:11.5px;color:var(--cs-sub)}
.cs-twin-profile-item{display:flex;align-items:stretch;gap:6px;border:1px solid var(--cs-line);border-radius:8px;background:var(--cs-lift);transition:border-color 140ms ease,background 140ms ease;min-width:0}
.cs-twin-profile-item--active{border-color:var(--cs-accent);background:rgba(59,91,219,.09)}
body[data-ds-dark-theme] .cs-twin-profile-item--active{background:rgba(116,143,252,.14)}
.cs-twin-profile-btn{flex:1;min-width:0;border:none;background:transparent;color:var(--cs-ink);padding:8px 10px;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:4px}
.cs-twin-profile-top{display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:6px;font-size:12px;min-width:0}
.cs-twin-profile-title{flex:1 1 180px;min-width:0;overflow-wrap: anywhere;line-height:1.35}
.cs-twin-profile-badge{flex-shrink:0}
.cs-twin-profile-specs{display:flex;align-items:center;flex-wrap:wrap;gap:4px}
.cs-twin-spec-pill{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;corner-shape: round;font-size:10.5px;line-height:1.45;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-sub)}
body[data-ds-dark-theme] .cs-twin-spec-pill{background:rgba(255,255,255,.05);border-color:rgba(255,255,255,.12);color:var(--cs-sub)}
.cs-twin-spec-pill--warn{border-color:rgba(217,119,6,.4);background:rgba(217,119,6,.1);color:#b45309}
body[data-ds-dark-theme] .cs-twin-spec-pill--warn{border-color:rgba(251,191,36,.42);background:rgba(251,191,36,.14);color:#fbbf24}
.cs-twin-profile-sub{font-size:11px;color:var(--cs-sub);line-height:1.4;overflow-wrap: anywhere}
.cs-twin-profile-del{border:none;border-left:1px solid var(--cs-line);background:transparent;color:var(--cs-sub);padding:0 10px;cursor:pointer;font-size:13px;flex-shrink:0}
.cs-twin-profile-del:hover{color:var(--cs-err)}
.cs-twin-custom-form{margin-top:10px;padding:10px;border-radius:8px;border:1px dashed var(--cs-edge);background:var(--cs-lift);display:flex;flex-direction:column;gap:10px;min-width:0}
.cs-twin-custom-form .cs-ctrl-label{color:var(--cs-sub)}
.cs-twin-custom-form .cs-well-input,.cs-twin-custom-form .cs-well-select,.cs-twin-custom-form .cs-env-input{border:1px solid var(--cs-edge);background:var(--cs-lift);color:var(--cs-ink);border-radius:7px;padding:6px 8px;font-size:12px}
.cs-twin-custom-form .cs-well-input::placeholder,.cs-twin-custom-form .cs-env-input::placeholder{color:var(--cs-dim)}
.cs-twin-custom-form .cs-well-select option,.cs-twin-custom-form .cs-well-select optgroup{background:var(--cs-lift);color:var(--cs-ink)}
body[data-ds-dark-theme] .cs-twin-custom-form .cs-well-input,body[data-ds-dark-theme] .cs-twin-custom-form .cs-well-select,body[data-ds-dark-theme] .cs-twin-custom-form .cs-env-input{background:rgba(15,23,42,.48);border-color:var(--cs-edge);color:var(--cs-ink)}
body[data-ds-dark-theme] .cs-twin-custom-form .cs-well-select option,body[data-ds-dark-theme] .cs-twin-custom-form .cs-well-select optgroup{background:#1d2029;color:#eef1f7}
.cs-twin-sku-box{display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:7px;border:1px solid var(--cs-line);background:var(--cs-card);min-width:0}
body[data-ds-dark-theme] .cs-twin-sku-box{background:rgba(255,255,255,.03)}
.cs-twin-sku-header{display:flex;align-items:center;justify-content:space-between;gap:6px}
.cs-twin-sku-title{font-size:11.5px;font-weight:600;color:var(--cs-ink)}
.cs-twin-sku-controls{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.35fr);gap:6px;min-width:0}
.cs-twin-sku-search,.cs-twin-sku-select{min-width:0;width:100%;box-sizing:border-box}
.cs-twin-sku-hint{display:flex;align-items:flex-start;gap:5px;font-size:11px;line-height:1.4;color:var(--cs-accent)}
.cs-twin-form-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr);gap:8px;min-width:0}
.cs-twin-field-full{grid-column:1 / -1}
.cs-twin-form-grid .cs-ctrl-label,.cs-twin-metrics-grid .cs-ctrl-label{min-width:0;width:100%}
.cs-twin-form-grid .cs-well-select,.cs-twin-form-grid .cs-env-input,.cs-twin-metrics-grid .cs-well-input{width:100%;min-width:0;box-sizing:border-box}
.cs-twin-metrics-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;min-width:0}
.cs-twin-toggle-row{display:flex;align-items:flex-start;gap:8px;padding:7px 9px;border-radius:7px;border:1px solid var(--cs-line);background:var(--cs-card);cursor:pointer;font-size:11.5px;color:var(--cs-ink)}
.cs-twin-toggle-row input[type='checkbox']{margin-top:2px;flex-shrink:0}
.cs-twin-toggle-row span{display:flex;flex-direction:column;gap:2px;min-width:0}
.cs-twin-toggle-row small{font-size:10.5px;color:var(--cs-sub);line-height:1.35}
@container (max-width: 520px){.cs-twin-sku-controls,.cs-twin-form-grid{grid-template-columns:minmax(0,1fr)}
.cs-twin-metrics-grid{grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}}
`;
