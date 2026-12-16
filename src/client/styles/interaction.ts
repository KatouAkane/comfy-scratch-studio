export const INTERACTION_CSS = `
.cs-ui-icon{flex-shrink:0;display:inline-block;vertical-align:-2px}
.cs-pill--env-unified{gap:6px}
.cs-env-pill-state{font-weight:600}
.cs-env-pill-sep{color:var(--cs-dim)}
.cs-env-pill-sub{color:var(--cs-sub)}
.cs-compute-menu-wrap{position:relative;display:inline-flex}
.cs-compute-count{min-width:16px;height:16px;padding:0 4px;border-radius:999px;corner-shape: round;font-size:10px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;background:var(--cs-mod-lora-fill);color:#fff}
.cs-compute-popover{position:absolute;top:calc(100% + 6px);right:0;width:288px;padding:8px;border-radius:12px;border:1px solid var(--cs-edge);background:var(--cs-lift);box-shadow:0 10px 28px rgba(0,0,0,.22);display:flex;flex-direction:column;gap:6px;z-index:60}
.cs-compute-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 6px 6px;border-bottom:1px solid var(--cs-line)}
.cs-compute-pop-gpu{font-size:11px;font-weight:600;color:var(--cs-sub);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-vae-badge-inline{font-size:10.5px;font-weight:700;padding:1px 7px;border-radius:999px;corner-shape: round;color:#ecfdf5;background:var(--cs-mod-vae-fill);white-space:nowrap;flex-shrink:0}
.cs-compute-pop-item{width:100%;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--cs-ink);padding:7px 8px;text-align:left;cursor:pointer;display:flex;align-items:flex-start;gap:8px;transition:background-color 120ms ease,border-color 120ms ease}
.cs-compute-pop-item:hover{background:var(--cs-hover)}
.cs-compute-pop-item--active{background:rgba(124,58,237,.12);border-color:rgba(124,58,237,.35)}
.cs-compute-pop-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.cs-compute-pop-text strong{font-size:12px;font-weight:600;color:var(--cs-ink)}
.cs-compute-pop-text span{font-size:11px;color:var(--cs-sub);line-height:1.35}
.cs-run-split{display:inline-flex;align-items:stretch;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.12)}
.cs-run-btn--split-main{border-radius:8px 0 0 8px;display:inline-flex;align-items:center;gap:5px;padding:5px 12px}
.cs-run-btn--split-idle{border-radius:0 8px 8px 0;border-left:1px solid rgba(255,255,255,.28);padding:5px 8px;display:inline-flex;align-items:center;justify-content:center}
.cs-preset-card-desc{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@container (max-width: 779px){.cs-studio-root--right-dock .cs-preset-strip{display:flex;flex-wrap:nowrap;overflow-x:auto;gap:6px;padding:6px 10px;scrollbar-width:thin}
.cs-studio-root--right-dock .cs-preset-card,.cs-studio-root--right-dock .cs-preset-card-wrap{flex:0 0 206px;min-width:206px}
.cs-studio-root--right-dock .cs-preset-card{padding:6px 10px;gap:2px}
.cs-studio-root--right-dock .cs-preset-card-title{font-size:12px}
.cs-studio-root--right-dock .cs-preset-card-desc{font-size:10.5px}}
.cs-toolbar-btn{display:inline-flex;align-items:center;gap:4px}
.cs-toolbar-btn--active{background:rgba(59,91,219,.14);border-color:var(--cs-accent);color:var(--cs-accent);font-weight:600}
body[data-ds-dark-theme] .cs-toolbar-btn--active{background:rgba(116,143,252,.18);color:#93c5fd}
.cs-block-summary-pill{border:1px solid rgba(255,255,255,.28);background:rgba(0,0,0,.24);color:rgba(255,255,255,.95);font-size:11px;font-weight:500;padding:1px 8px;border-radius:999px;corner-shape: round;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;transition:background-color 120ms ease}
.cs-block-summary-pill:hover{background:rgba(0,0,0,.36)}
.cs-friendly-model-row{display:flex;align-items:center;justify-content:space-between;gap:6px}
.cs-friendly-model-chip{font-size:10.5px;font-weight:600;padding:1px 7px;border-radius:999px;corner-shape: round;background:rgba(255,255,255,.18);color:#fff;white-space:nowrap}
.cs-paired-subline{font-size:11px;color:rgba(255,255,255,.82);padding:2px 4px 0;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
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
.cs-segmented,.cs-tier-switcher{height:28px}
.cs-seg-btn,.cs-tier-btn{height:22px;display:inline-flex;align-items:center;gap:5px}
.cs-seg-btn{padding:0 10px}
.cs-tier-btn{padding:0 9px;font-size:12px}
.cs-tier-btn--active{box-shadow:0 1px 2px rgba(194,65,12,.28)}
.cs-pill{height:28px;padding:0 10px;font-size:12px;font-weight:500;transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease}
.cs-pill--action .cs-ui-icon{color:var(--cs-sub)}
.cs-pill--action:hover .cs-ui-icon{color:var(--cs-ink)}
.cs-env-pill-state{max-width:132px;overflow:hidden;text-overflow:ellipsis}
.cs-run-btn{height:28px;display:inline-flex;align-items:center;gap:6px;padding:0 12px}
.cs-run-btn--split-main{padding:0 14px 0 12px}
.cs-run-btn--split-idle{padding:0 9px}
.cs-run-btn:active:not(:disabled){transform:translateY(.5px)}
.cs-run-btn:disabled{opacity:.62;cursor:progress}
.cs-icon-head-btn{color:var(--cs-sub);transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease}
.cs-icon-head-btn:hover{color:var(--cs-ink);border-color:var(--cs-edge)}
.cs-icon-head-btn--active,.cs-icon-head-btn--active:hover{background:rgba(59,91,219,.12);color:var(--cs-accent);border-color:rgba(59,91,219,.45)}
body[data-ds-dark-theme] .cs-icon-head-btn--active,body[data-ds-dark-theme] .cs-icon-head-btn--active:hover{background:rgba(99,142,255,.18);color:#a5bdff;border-color:rgba(99,142,255,.5)}
.cs-compute-popover{width:300px;box-shadow:var(--cs-shadow),0 12px 32px rgba(15,23,42,.16)}
body[data-ds-dark-theme] .cs-compute-popover{border-color:rgba(255,255,255,.16);box-shadow:0 12px 32px rgba(0,0,0,.55)}
.cs-compute-pop-gpu{white-space:normal;line-height:1.35}
.cs-compute-pop-item{justify-content:flex-start}
.cs-compute-pop-item>.cs-ui-icon{margin-top:1px;color:var(--cs-sub)}
@container (max-width: 560px){.cs-header-bar{padding:6px 10px;row-gap:6px}
.cs-header-left,.cs-header-right{width:100%;justify-content:space-between;gap:6px}
.cs-header-right{flex-wrap:nowrap}
.cs-liberation-group{flex-wrap:nowrap;flex:0 1 auto;min-width:0;gap:3px}
.cs-pill-label{display:none}
.cs-pill--gallery,.cs-pill--lora,.cs-pill--train,.cs-compute-menu-wrap>.cs-pill{padding:0 6px;gap:2px}
.cs-pill--gallery .cs-compute-count,.cs-compute-menu-wrap>.cs-pill>.cs-ui-icon:last-child{display:none}
.cs-env-pill-state{max-width:64px;overflow:hidden;text-overflow:ellipsis}
.cs-seg-btn{padding:0 8px}
.cs-tier-btn{padding:0 7px}
.cs-tier-name{display:none}
.cs-seg-btn>.cs-ui-icon:first-child{display:none}
.cs-run-btn--split-main{padding:0 9px 0 8px}
.cs-window-actions{gap:4px}
.cs-compute-menu-wrap{position:static}
.cs-compute-popover{left:10px;right:10px;width:auto;top:calc(100% + 4px)}
.cs-canvas-toolbar{padding:5px 10px}
.cs-canvas-meta .cs-canvas-stat:first-child{display:none}
.cs-canvas-meta .cs-canvas-stat:first-child + .cs-canvas-sep{display:none}
.cs-block-card--collapsed .cs-block-header,.cs-block-card--collapsed .cs-block-header-right{flex-wrap:nowrap}
.cs-block-card--collapsed .cs-block-header-right{min-width:0}
.cs-block-card--collapsed .cs-arch-pill{display:none}
.cs-block-card--collapsed .cs-block-summary-pill{min-width:0;flex:0 1 auto}}
.cs-block-title-group{flex:0 1 auto}
.cs-block-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@container (max-width: 779px){.cs-studio-root--right-dock .cs-preset-strip{padding:6px 10px;gap:6px;align-items:center;scrollbar-width:none}
.cs-studio-root--right-dock .cs-preset-strip::-webkit-scrollbar{display:none}
.cs-studio-root--right-dock .cs-preset-card,.cs-studio-root--right-dock .cs-preset-card-wrap{flex:0 0 auto;min-width:0;max-width:236px}
.cs-studio-root--right-dock .cs-preset-card{height:32px;padding:0 10px 0 14px;justify-content:center;border-radius:10px}
.cs-studio-root--right-dock .cs-preset-card::before{left:6px;top:9px;bottom:9px;width:3px;border-radius:999px;corner-shape: round}
.cs-studio-root--right-dock .cs-preset-card .cs-arch-pill,.cs-studio-root--right-dock .cs-preset-card .cs-preset-custom-pill,.cs-studio-root--right-dock .cs-preset-card-desc{display:none}
.cs-studio-root--right-dock .cs-preset-card-title{font-size:12px;font-weight:600}
.cs-studio-root--right-dock .cs-preset-card-top--custom{padding-right:18px}
.cs-studio-root--right-dock .cs-preset-delete-btn{top:50%;right:6px;width:18px;height:18px;transform:translateY(-50%)}
.cs-studio-root--right-dock .cs-preset-save-form{flex:0 0 300px}}
.cs-preset-delete-btn{opacity:0}
@media (hover:none){.cs-preset-delete-btn{opacity:.88}}
.cs-palette-scrim{display:none}
@container (max-width: 1019px){.cs-workbench-body{position:relative}
.cs-palette-host--sheet-open{position:absolute;top:0;left:0;bottom:0;width:min(340px,88%);max-height:none;z-index:30;border-bottom:0;border-right:1px solid var(--cs-edge);background:var(--cs-lift);box-shadow:12px 0 32px rgba(15,23,42,.16);animation:cs-sheet-in 180ms cubic-bezier(.2,.9,.3,1)}
body[data-ds-dark-theme] .cs-palette-host--sheet-open{box-shadow:12px 0 32px rgba(0,0,0,.5)}
.cs-palette-host--sheet-open .cs-slot-legend{background:var(--cs-lift)}
.cs-palette-scrim{display:block;position:absolute;inset:0;z-index:29;background:rgba(15,17,21,.18);animation:cs-fade-in 160ms ease}
body[data-ds-dark-theme] .cs-palette-scrim{background:rgba(0,0,0,.45)}}
@keyframes cs-sheet-in{from{transform:translateX(-14px);opacity:0}
to{transform:none;opacity:1}}
@keyframes cs-fade-in{from{opacity:0}
to{opacity:1}}
@media (prefers-reduced-motion:reduce){.cs-palette-host--sheet-open,.cs-palette-scrim{animation:none}}
.cs-palette-tile-name{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;line-height:1.3}
.cs-studio-root:not(.cs-studio-root--right-dock) .cs-preset-card-desc{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;line-height:1.4}
.cs-preset-card--add .cs-preset-card-title{display:inline-flex;align-items:center;gap:5px}
body[data-ds-dark-theme] .cs-env-banner-close{color:var(--cs-ink);opacity:.85}
body[data-ds-dark-theme] .cs-env-banner-close:hover{opacity:1}
.cs-palette-title{font-size:13px}
.cs-palette-tile-sub{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.cs-tile-action-btn{height:24px;min-width:34px;padding:0 7px;display:inline-flex;align-items:center;justify-content:center;color:var(--cs-sub);transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease}
.cs-tile-action-btn:hover{color:var(--cs-ink)}
body[data-ds-dark-theme] .cs-tile-action-btn,body[data-ds-dark-theme] .cs-palette-tile{border-color:rgba(255,255,255,.14)}
.cs-slot-legend-title{color:var(--cs-sub)}
.cs-toolbar-btn{height:26px;padding:0 9px;color:var(--cs-sub);transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease}
.cs-toolbar-btn:hover:not(:disabled){color:var(--cs-ink);border-color:var(--cs-edge)}
.cs-toolbar-btn--icon{min-width:26px;padding:0 6px;gap:3px}
.cs-toolbar-count{font-size:10.5px;font-weight:600;font-variant-numeric:tabular-nums}
.cs-zoom-group{height:26px}
.cs-zoom-btn,.cs-zoom-val{height:100%;display:inline-flex;align-items:center;justify-content:center;padding:0 7px}
.cs-zoom-val{min-width:46px;font-variant-numeric:tabular-nums;border-left:1px solid var(--cs-line);border-right:1px solid var(--cs-line)}
.cs-snap-ghost,.cs-snap-reject-bar{display:inline-flex;align-items:center;gap:5px}
.cs-icon-mini{border-radius:6px;transition:background-color 120ms ease,opacity 120ms ease}
.cs-icon-mini--off{opacity:.7}
.cs-icon-mini--danger:hover{background:rgba(185,28,28,.55)}
.cs-block-badge{display:inline-flex;align-items:center;gap:3px}
.cs-ctrl-label-row{display:inline-flex;align-items:center;gap:4px}
.cs-detached-title{display:inline-flex;align-items:center;gap:6px}
.cs-detached-count{min-width:18px;height:18px;padding:0 5px;display:inline-flex;align-items:center;justify-content:center;border-radius:999px;corner-shape: round;background:var(--cs-hover);color:var(--cs-sub);font-size:10.5px;font-weight:600;font-variant-numeric:tabular-nums}
body[data-ds-dark-theme] .cs-detached-tray{border-color:rgba(255,255,255,.22)}
.cs-inspector-toggle>.cs-ui-icon{color:var(--cs-dim)}
.cs-inspector-empty{margin-top:6px;font-size:11.5px;color:var(--cs-sub)}
.cs-fix-btn{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px}
.cs-stage-mini-btn{width:26px;min-width:26px;padding:0;color:var(--cs-sub)}
.cs-stage-mini-btn:hover{color:var(--cs-ink)}
.cs-stage-mini-btn--text{width:auto;padding:0 8px;gap:4px}
body[data-ds-dark-theme] .cs-stage-mini-btn{background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.16);color:rgb(226,232,240)}
body[data-ds-dark-theme] .cs-stage-mini-btn:hover{background:rgba(255,255,255,.14);border-color:rgba(255,255,255,.26);color:#fff}
.cs-stage-mini-btn--active,.cs-stage-mini-btn--active:hover{background:#3b5bdb;border-color:#3b5bdb;color:#fff}
body[data-ds-dark-theme] .cs-stage-mini-btn--active,body[data-ds-dark-theme] .cs-stage-mini-btn--active:hover{background:#4c6ef5;border-color:#748ffc;color:#fff}
.cs-stage-image-bar{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:5px 10px;border-bottom:1px solid var(--cs-line);background:var(--cs-card);flex-shrink:0}
body[data-ds-dark-theme] .cs-stage-image-bar{background:rgb(26,27,31)}
.cs-stage-image-bar-group{display:inline-flex;align-items:center;gap:5px;min-width:0}
.cs-stage-guide-text{display:inline-flex;align-items:center;gap:6px;min-width:0}
.cs-stage-guide-close{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:6px}
.cs-stage-guide-close:hover{background:var(--cs-hover);color:var(--cs-ink)}
.cs-stage-empty{gap:8px}
.cs-stage-empty-glyph{width:44px;height:44px;background:var(--cs-hover);color:var(--cs-dim)}
.cs-stage-empty-title,.cs-stage-empty-sub{text-wrap:balance}
.cs-stage-empty-title{font-size:13px;font-weight:600}
.cs-stage-empty-sub{line-height:1.5}
.cs-stage-filmstrip-empty{color:var(--cs-sub)}
.cs-approval-btn{display:inline-flex;align-items:center;gap:6px}
.cs-stage-cancel-btn{display:inline-flex;align-items:center;gap:4px}
.cs-filmstrip-placeholder{display:inline-flex;align-items:center;justify-content:center;color:var(--cs-dim)}
.cs-deadlock-icon{display:inline-flex}
.cs-deadlock-dismiss{display:inline-flex;align-items:center;justify-content:center}
.cs-pip-dragbar-title{display:inline-flex;align-items:center;gap:6px}
.cs-pip-dragbar-title>.cs-ui-icon{color:var(--cs-sub)}
.cs-tv-icon,.cs-tv-chip--lock,.cs-tv-risk-tag,.cs-tv-cta-btn{display:inline-flex;align-items:center;gap:5px}
.cs-tv-cta-btn{gap:6px}
.cs-preset-card--import{border-style:dashed;border-color:var(--cs-edge);background:transparent}
.cs-preset-card--import::before{background:linear-gradient(180deg,#059669,#3b5bdb);opacity:.78}
.cs-preset-card--import:hover{border-style:solid;border-color:#059669;background:var(--cs-lift)}
.cs-preset-card--import .cs-preset-card-title{display:inline-flex;align-items:center;gap:5px}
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
