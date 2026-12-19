export const INTERACTION_CSS = `
.cs-ui-icon{flex-shrink:0;display:inline-block;vertical-align:-2px}
.cs-compute-menu-wrap{position:relative;display:inline-flex}
.cs-compute-popover{position:absolute;top:calc(100% + 6px);right:0;width:296px;padding:8px;border-radius:12px;border:1px solid var(--cs-edge);background:var(--cs-lift);box-shadow:var(--cs-shadow);display:flex;flex-direction:column;gap:6px;z-index:60}
.cs-compute-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 6px 6px;border-bottom:1px solid var(--cs-line)}
.cs-compute-pop-gpu{font-size:11px;font-weight:600;color:var(--cs-sub);line-height:1.35}
.cs-vae-badge-inline{font-size:10.5px;font-weight:700;padding:1px 7px;border-radius:999px;corner-shape: round;color:#ecfdf5;background:var(--cs-mod-vae-fill);white-space:nowrap;flex-shrink:0}
.cs-compute-pop-item{width:100%;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--cs-ink);padding:7px 8px;text-align:left;cursor:pointer;display:flex;align-items:flex-start;justify-content:flex-start;gap:8px}
.cs-compute-pop-item:hover{background:var(--cs-hover)}
.cs-compute-pop-item--active{background:rgba(124,58,237,.12);border-color:rgba(124,58,237,.35)}
.cs-compute-pop-item>.cs-ui-icon{margin-top:1px;color:var(--cs-sub)}
.cs-compute-pop-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.cs-compute-pop-text strong{font-size:12px;font-weight:600;color:var(--cs-ink)}
.cs-compute-pop-text span{font-size:11px;color:var(--cs-sub);line-height:1.35}
.cs-run-split{display:inline-flex;align-items:stretch;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.12)}
.cs-run-btn--split-main{border-radius:8px 0 0 8px;display:inline-flex;align-items:center;gap:5px;padding:5px 12px}
.cs-run-btn--split-idle{border-radius:0 8px 8px 0;border-left:1px solid rgba(255,255,255,.28);padding:5px 8px;display:inline-flex;align-items:center;justify-content:center}
.cs-preset-card-desc{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-toolbar-btn{display:inline-flex;align-items:center;gap:4px}
.cs-toolbar-btn--active{background:rgba(59,91,219,.14);border-color:var(--cs-accent);color:var(--cs-accent);font-weight:600}
body[data-ds-dark-theme] .cs-toolbar-btn--active{background:rgba(116,143,252,.18);color:#93c5fd}
.cs-block-summary-pill{border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-sub);font-size:11px;font-weight:500;padding:1px 8px;border-radius:999px;corner-shape: round;max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer}
.cs-block-summary-pill:hover{background:var(--cs-hover);color:var(--cs-ink)}
.cs-friendly-model-row{display:flex;align-items:center;justify-content:space-between;gap:6px}
.cs-friendly-model-chip{font-size:10.5px;font-weight:600;padding:1px 7px;border-radius:999px;corner-shape: round;background:var(--cs-card);color:var(--cs-ink);border:1px solid var(--cs-line);white-space:nowrap}
.cs-paired-subline{font-size:11px;color:var(--cs-sub);padding:2px 4px 0;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.cs-shield-strip{border-radius:8px;border:1px solid rgba(5,150,105,.28);background:rgba(5,150,105,.08);padding:7px 10px;display:flex;flex-direction:column;gap:6px}
body[data-ds-dark-theme] .cs-shield-strip{background:rgba(16,185,129,.11);border-color:rgba(52,211,153,.28)}
.cs-shield-strip-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--cs-ink)}
.cs-shield-strip-title{display:inline-flex;align-items:center;gap:6px;font-weight:600;min-width:0}
.cs-shield-strip-toggle{border:none;background:transparent;color:var(--cs-accent);font-size:11.5px;font-weight:500;cursor:pointer;white-space:nowrap;padding:2px 4px}
body[data-ds-dark-theme] .cs-shield-strip-toggle{color:#93c5fd}
.cs-shield-strip-detail{font-size:11.5px;line-height:1.5;color:var(--cs-sub);padding-top:4px;border-top:1px dashed var(--cs-line)}
:where(.cs-studio-root button:has(>.cs-ui-icon)){display:inline-flex;align-items:center;gap:6px}
:where(.cs-studio-root button:has(>.cs-ui-icon:only-child)){justify-content:center}
:where(.cs-studio-root :is(strong,span):has(>.cs-ui-icon)){display:inline-flex;align-items:center;gap:5px}
.cs-studio-root ::placeholder,.cs-studio-root .cs-twin-custom-form ::placeholder{color:inherit;opacity:1}
.cs-studio-root button:disabled{cursor:not-allowed}
@container (min-width: 1020px){.cs-palette-host,.cs-palette-host--collapsed-narrow,.cs-palette-host--sheet-open{grid-area:palette;display:flex;max-height:none;height:100%;border-bottom:0;border-right:1px solid var(--cs-line)}
.cs-workbench-body{grid-template-areas:"palette canvas stage";grid-template-columns:264px minmax(0,1fr) minmax(320px,41%);grid-template-rows:minmax(0,1fr)}
.cs-palette-toggle-btn{display:none;}
.cs-preset-card-desc{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;line-height:1.4}}
.cs-header-bar{position:relative;gap:6px 10px;padding:7px 12px}
.cs-segmented,.cs-tier-switcher,.cs-pill,.cs-run-btn{height:28px}
.cs-seg-btn,.cs-tier-btn{height:22px;display:inline-flex;align-items:center;gap:5px;padding:0 9px}
.cs-pill{padding:0 10px;font-size:12px;font-weight:500}
.cs-run-btn{display:inline-flex;align-items:center;gap:6px;padding:0 12px}
.cs-run-btn--split-main{padding:0 12px}.cs-run-btn--split-idle{padding:0 8px}
.cs-run-btn:disabled{opacity:.62;cursor:progress}
.cs-icon-head-btn{color:var(--cs-sub)}.cs-icon-head-btn:hover{color:var(--cs-ink);border-color:var(--cs-edge)}
.cs-icon-head-btn--active,.cs-icon-head-btn--active:hover{background:rgba(59,91,219,.12);color:var(--cs-accent);border-color:rgba(59,91,219,.45)}
body[data-ds-dark-theme] .cs-icon-head-btn--active,body[data-ds-dark-theme] .cs-icon-head-btn--active:hover{background:rgba(99,142,255,.18);color:#a5bdff;border-color:rgba(99,142,255,.5)}
@container (max-width: 560px){.cs-compute-menu-wrap{position:static}.cs-compute-popover{left:10px;right:10px;width:auto;top:calc(100% + 4px)}.cs-canvas-toolbar{padding:5px 10px}.cs-canvas-meta .cs-canvas-stat:first-child,.cs-canvas-meta .cs-canvas-stat:first-child+.cs-canvas-sep{display:none}.cs-block-card--collapsed .cs-block-header,.cs-block-card--collapsed .cs-block-header-right{flex-wrap:nowrap;min-width:0}.cs-block-card--collapsed .cs-block-summary-pill{min-width:0;flex:0 1 auto}}
.cs-block-title-group{flex:0 1 auto}
.cs-block-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-preset-delete-btn{opacity:0}
@media (hover:none){.cs-preset-delete-btn{opacity:.88}}
.cs-palette-scrim{display:none}
@container (max-width: 1019px){.cs-workbench-body{position:relative}
.cs-palette-host:not(.cs-palette-host--sheet-open){display:none}
.cs-palette-host--sheet-open{position:absolute;top:0;left:0;bottom:0;width:min(340px,88%);display:flex !important;max-height:none;height:100%;z-index:30;border-bottom:0;border-right:1px solid var(--cs-edge);background:var(--cs-lift);box-shadow:12px 0 32px rgba(15,23,42,.16);animation:cs-sheet-in 180ms cubic-bezier(.2,.9,.3,1)}
body[data-ds-dark-theme] .cs-palette-host--sheet-open{box-shadow:12px 0 32px rgba(0,0,0,.5)}
.cs-palette-host--sheet-open .cs-slot-legend{background:var(--cs-lift)}
.cs-palette-scrim{display:block;position:absolute;inset:0;z-index:29;background:rgba(15,17,21,.18);animation:cs-fade-in 160ms ease}
body[data-ds-dark-theme] .cs-palette-scrim{background:rgba(0,0,0,.45)}}
@keyframes cs-sheet-in{from{transform:translateX(-14px);opacity:0}
to{transform:none;opacity:1}}
@keyframes cs-fade-in{from{opacity:0}
to{opacity:1}}
@media (prefers-reduced-motion:reduce){.cs-palette-host--sheet-open,.cs-palette-scrim{animation:none}}
.cs-palette-tile-name,.cs-palette-tile-sub{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.cs-palette-title{font-size:13px}
.cs-tile-action-btn{height:24px;min-width:34px;padding:0 7px;display:inline-flex;align-items:center;justify-content:center;color:var(--cs-sub)}
.cs-tile-action-btn:hover,.cs-toolbar-btn:hover:not(:disabled){color:var(--cs-ink);border-color:var(--cs-edge)}
body[data-ds-dark-theme] :is(.cs-tile-action-btn,.cs-palette-tile){border-color:rgba(255,255,255,.14)}
.cs-slot-legend-title{color:var(--cs-sub)}
.cs-toolbar-btn{height:26px;padding:0 9px;color:var(--cs-sub)}
.cs-toolbar-btn--icon{min-width:26px;padding:0 6px;gap:3px}
.cs-toolbar-count{font-size:10.5px;font-weight:600;font-variant-numeric:tabular-nums}
.cs-zoom-group{height:26px}
.cs-zoom-btn,.cs-zoom-val{height:100%;display:inline-flex;align-items:center;justify-content:center;padding:0 7px}
.cs-zoom-val{min-width:46px;font-variant-numeric:tabular-nums;border-left:1px solid var(--cs-line);border-right:1px solid var(--cs-line)}
.cs-snap-ghost,.cs-snap-reject-bar,.cs-block-badge,.cs-ctrl-label-row,.cs-detached-title,.cs-stage-guide-text,.cs-approval-btn,.cs-stage-cancel-btn,.cs-pip-dragbar-title{display:inline-flex;align-items:center;gap:5px}
.cs-icon-mini--off{opacity:.7}.cs-icon-mini--danger:hover{background:rgba(185,28,28,.55)}
.cs-detached-count{min-width:18px;height:18px;padding:0 5px;display:inline-flex;align-items:center;justify-content:center;border-radius:999px;corner-shape: round;background:var(--cs-hover);color:var(--cs-sub);font-size:10.5px;font-weight:600}
body[data-ds-dark-theme] .cs-detached-tray{border-color:rgba(255,255,255,.22)}
.cs-inspector-toggle>.cs-ui-icon,.cs-pip-dragbar-title>.cs-ui-icon{color:var(--cs-sub)}
.cs-inspector-empty{margin-top:6px;font-size:11.5px;color:var(--cs-sub)}
.cs-fix-btn{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px}
.cs-stage-mini-btn{width:26px;min-width:26px;padding:0;color:var(--cs-sub)}
.cs-stage-mini-btn:hover{color:var(--cs-ink)}
.cs-stage-mini-btn--text{width:auto;padding:0 8px;gap:4px}
body[data-ds-dark-theme] .cs-stage-mini-btn{background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.16);color:#e2e8f0}
.cs-stage-mini-btn--active,.cs-stage-mini-btn--active:hover{background:#3b5bdb;border-color:#3b5bdb;color:#fff}
.cs-stage-image-bar{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:5px 10px;border-bottom:1px solid var(--cs-line);background:var(--cs-card);flex-shrink:0}
body[data-ds-dark-theme] .cs-stage-image-bar{background:#1a1b1f}
.cs-stage-image-bar-group{display:inline-flex;align-items:center;gap:5px;min-width:0}
.cs-stage-guide-close,.cs-filmstrip-placeholder,.cs-deadlock-dismiss{display:inline-flex;align-items:center;justify-content:center}
.cs-stage-guide-close{width:22px;height:22px;border-radius:6px}.cs-stage-guide-close:hover{background:var(--cs-hover);color:var(--cs-ink)}
.cs-stage-empty{gap:8px}.cs-stage-empty-glyph{width:44px;height:44px;background:var(--cs-hover);color:var(--cs-dim)}
.cs-stage-empty-title{font-size:13px;font-weight:600}.cs-stage-empty-sub{line-height:1.5}
.cs-stage-filmstrip-empty{color:var(--cs-sub)}.cs-deadlock-icon{display:inline-flex}
.cs-tv-icon,.cs-tv-chip--lock,.cs-tv-risk-tag,.cs-tv-cta-btn{display:inline-flex;align-items:center;gap:5px}
.cs-file-drop-overlay{position:absolute;inset:8px;z-index:65;border-radius:14px;border:2px dashed #059669;background:rgba(236,253,245,.9);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;pointer-events:none}
body[data-ds-dark-theme] .cs-file-drop-overlay{background:rgba(6,78,59,.82);border-color:#34d399}
.cs-file-drop-card{display:flex;flex-direction:column;align-items:center;gap:6px;padding:18px 24px;border-radius:12px;background:var(--cs-lift);border:1px solid rgba(5,150,105,.35);box-shadow:var(--cs-shadow-floating);color:var(--cs-ink);text-align:center}
.cs-file-drop-card>.cs-ui-icon{color:#059669}
body[data-ds-dark-theme] .cs-file-drop-card>.cs-ui-icon{color:#34d399}
.cs-file-drop-card span{font-size:12px;color:var(--cs-sub)}
.cs-gguf-inline-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;padding:5px 8px;border-radius:8px;background:rgba(5,150,105,.1);border:1px solid rgba(5,150,105,.28)}
body[data-ds-dark-theme] .cs-gguf-inline-bar{background:rgba(16,185,129,.14);border-color:rgba(52,211,153,.32)}
.cs-gguf-inline-tag{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;color:#065f46}
body[data-ds-dark-theme] .cs-gguf-inline-tag{color:#a7f3d0}
.cs-env-style-tag--link{display:inline-flex;align-items:center;gap:4px;cursor:pointer;border:1px solid rgba(5,150,105,.38);background:rgba(5,150,105,.08);color:#065f46}
.cs-env-style-tag--link:hover{background:rgba(5,150,105,.16)}
body[data-ds-dark-theme] .cs-env-style-tag--link{border-color:rgba(52,211,153,.38);background:rgba(16,185,129,.14);color:#a7f3d0}
.cs-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
`;
