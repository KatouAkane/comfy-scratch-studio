export const WAVE1_DESKTOP_CSS = `
.cs-studio-root{--cs-block-base:#fff;--cs-block-idle-stroke:rgba(15,23,42,.15);--cs-block-top-highlight:rgba(255,255,255,.75);--cs-block-input-bg:#f8fafc;--cs-block-input-border:rgba(15,23,42,.18);--cs-ok-hat:oklch(.56 .13 48);--cs-ok-model:oklch(.54 .13 255);--cs-ok-lora:oklch(.55 .13 300);--cs-ok-cond:oklch(.56 .12 80);--cs-ok-sampler:oklch(.55 .13 345);--cs-ok-vae:oklch(.54 .12 162);--cs-ok-image:oklch(.55 .11 215)}
body[data-ds-dark-theme] .cs-studio-root{--cs-bg-canvas:#131417;--cs-bg-dotgrid:rgba(255,255,255,.04);--cs-block-base:#1c1e24;--cs-block-idle-stroke:rgba(255,255,255,.11);--cs-block-top-highlight:rgba(255,255,255,.07);--cs-block-input-bg:#14161b;--cs-block-input-border:rgba(255,255,255,.15);--cs-ok-hat:oklch(.73 .12 52);--cs-ok-model:oklch(.72 .12 255);--cs-ok-lora:oklch(.72 .12 300);--cs-ok-cond:oklch(.74 .11 85);--cs-ok-sampler:oklch(.72 .12 345);--cs-ok-vae:oklch(.73 .11 162);--cs-ok-image:oklch(.73 .10 215)}
.cs-header-bar--wave1{height:44px;min-height:44px;max-height:44px;flex-wrap:nowrap;padding:0 10px;gap:8px;overflow:visible}
.cs-header-bar--wave1 :is(.cs-header-left,.cs-header-center,.cs-header-right){display:flex;align-items:center;flex-wrap:nowrap;gap:6px;min-width:0}
.cs-header-bar--wave1 .cs-header-center{flex:1 1 auto;justify-content:center;overflow:hidden}
.cs-header-bar--wave1 .cs-header-right,.cs-nav-seg{flex-shrink:0}
.cs-nav-seg{display:inline-flex;align-items:center;padding:2px;border-radius:8px;border:1px solid var(--cs-line);background:var(--cs-card)}
.cs-nav-seg-btn{border:0;background:transparent;color:var(--cs-sub);font-size:12px;font-weight:500;height:24px;padding:0 9px;border-radius:6px;cursor:pointer;display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
.cs-nav-seg-btn:hover{color:var(--cs-ink)}
.cs-nav-seg-btn--active{background:var(--cs-lift);color:var(--cs-ink);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.14)}
.cs-nav-badge{display:inline-flex;align-items:center;justify-content:center;min-width:15px;height:15px;padding:0 4px;border-radius:999px;corner-shape: round;background:var(--cs-accent);color:#fff;font-size:10px;font-weight:700}
.cs-preset-dropdown,.cs-compute-details{position:relative;min-width:0}
:is(.cs-preset-dropdown,.cs-compute-details)>summary{list-style:none}
:is(.cs-preset-dropdown,.cs-compute-details)>summary::-webkit-details-marker{display:none}
.cs-preset-pill-summary{height:28px;max-width:176px;padding:0 9px;font-size:12px}
.cs-preset-pill-name,.cs-sim-hint-text,.cs-preset-pop-item span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-preset-popover{position:absolute;top:calc(100% + 6px);left:0;width:310px;max-width:90vw;padding:8px;border-radius:10px;border:1px solid var(--cs-edge);background:var(--cs-lift);box-shadow:var(--cs-shadow);display:flex;flex-direction:column;gap:6px;z-index:70}
.cs-preset-pop-head,.cs-preset-pop-foot,.cs-coach-head{display:flex;align-items:center;justify-content:space-between;gap:6px}
.cs-preset-pop-head{font-size:11.5px;font-weight:600;color:var(--cs-sub)}
.cs-preset-pop-list{display:flex;flex-direction:column;gap:4px;max-height:230px;overflow-y:auto}
.cs-preset-pop-item{display:flex;flex-direction:column;gap:2px;padding:7px 9px;border-radius:8px;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-ink);text-align:left;cursor:pointer}
.cs-preset-pop-item:hover{background:var(--cs-hover);border-color:var(--cs-edge)}
.cs-preset-pop-item--active{border-color:var(--cs-accent);background:rgba(37,99,235,.09)}
.cs-preset-pop-item strong{font-size:12px;display:flex;align-items:center;gap:5px}
.cs-preset-pop-item span{font-size:11px;color:var(--cs-sub)}
.cs-preset-pop-foot,.cs-compute-pop-foot{padding-top:6px;border-top:1px solid var(--cs-line)}
.cs-compute-pop-foot{display:flex;gap:5px;justify-content:flex-end}
.cs-seg-short{display:none}
.cs-sim-hint-pill{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;border-radius:999px;corner-shape: round;border:1px solid rgba(217,119,6,.36);background:rgba(217,119,6,.1);color:#92400e;font-size:11px;font-weight:600;cursor:pointer;white-space:nowrap;min-width:0}
body[data-ds-dark-theme] .cs-sim-hint-pill{background:rgba(251,191,36,.12);border-color:rgba(251,191,36,.36);color:#fcd34d}
.cs-task-capsule{height:26px;font-size:11px;border-color:var(--cs-accent);color:var(--cs-accent);font-weight:600}
.cs-kbd-btn{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 7px;border-radius:7px;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-sub);font-size:11px;cursor:pointer;white-space:nowrap}
:is(.cs-kbd-btn,.cs-cmd-shortcuts) kbd{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:10.5px;padding:1px 4px;border-radius:4px;background:var(--cs-muted);color:var(--cs-ink);border:1px solid var(--cs-line)}
.cs-layout-toggles,.cs-simple-cta-row,.cs-env-alert-actions,.cs-tpl-actions,.cs-simple-head-actions,.cs-simple-ratio-row,.cs-env-distro-actions{display:inline-flex;flex-wrap:wrap;align-items:center;gap:5px}
.cs-cmd-shortcuts{display:flex;flex-wrap:wrap;gap:8px;padding-top:8px;margin-top:6px;border-top:1px solid var(--cs-line);font-size:11px;color:var(--cs-sub)}
.cs-header-bar--wave1 .cs-segmented,.cs-header-bar--wave1 .cs-seg-btn{flex-shrink:0;white-space:nowrap}
@container (max-width: 1360px){.cs-seg-full{display:none}.cs-seg-short{display:inline}.cs-sim-hint-pill{max-width:136px}}
@container (max-width: 960px){.cs-nav-seg-btn--wide-only,.cs-preset-dropdown,.cs-sim-hint-pill{display:none}}
@container (max-width: 560px){.cs-header-bar--wave1{padding:0 6px;gap:4px}
.cs-header-bar--wave1 :is(.cs-header-left,.cs-header-right){width:auto;gap:4px}
.cs-header-bar--wave1 :is(.cs-segmented,.cs-kbd-btn,.cs-layout-toggles){display:none}
.cs-nav-seg-btn{padding:0 6px;font-size:11px}.cs-header-bar--wave1 .cs-tier-btn{padding:0 5px;font-size:10.5px}.cs-header-bar--wave1 .cs-run-btn{padding:0 7px;font-size:11px}
.cs-block-card--collapsed .cs-block-summary-pill{display:none}}
.cs-aux-flow-bar{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 8px;border-bottom:1px solid var(--cs-line);background:var(--cs-card);flex-shrink:0}
.cs-aux-open-full{border:1px solid var(--cs-accent);background:rgba(37,99,235,.08);color:var(--cs-accent);border-radius:7px;padding:3px 9px;font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
body[data-ds-dark-theme] .cs-aux-open-full{color:#93c5fd;border-color:rgba(147,197,253,.4);background:rgba(59,130,246,.16)}
.cs-stage-host--aux-full{flex:1 1 auto;height:auto;max-height:none;min-height:260px}
@container (min-width: 1020px){.cs-workbench-body--wide-split{grid-template-columns:var(--cs-palette-col,248px) minmax(0,1fr) var(--cs-stage-col,384px) !important;grid-template-areas:"palette canvas stage" !important}
.cs-workbench-body--wide-split.cs-workbench-body--no-palette{grid-template-columns:minmax(0,1fr) var(--cs-stage-col,384px) !important;grid-template-areas:"canvas stage" !important}}
.cs-palette-host{position:relative}
.cs-v-resizer{position:absolute;top:0;bottom:0;width:6px;cursor:col-resize;z-index:24}
.cs-v-resizer--palette{right:-3px}.cs-v-resizer--stage{left:-3px}.cs-v-resizer:hover{background:rgba(37,99,235,.42)}
.cs-stage-collapsed-rail{display:flex;flex-direction:column;align-items:center;padding:10px 4px;height:100%;background:var(--cs-lift)}
.cs-stage-rail-btn{display:flex;flex-direction:column;align-items:center;gap:8px;padding:8px 4px;border:1px solid var(--cs-line);border-radius:7px;background:var(--cs-card);color:var(--cs-ink);cursor:pointer;font-size:11px;font-weight:600}
.cs-stage-rail-label{writing-mode:vertical-rl;letter-spacing:.12em}
.cs-env-fullpage-host{position:absolute;inset:44px 0 0 0;z-index:44;display:flex;background:var(--cs-bg)}
.cs-env-drawer--fullpage{width:100% !important;max-width:none !important;height:100%;border-left:0;box-shadow:none}
.cs-env-fullpage-layout{display:grid;grid-template-columns:188px minmax(0,1fr);flex:1 1 auto;min-height:0;overflow:hidden}
.cs-env-drawer-stack,.cs-env-content-col,.cs-tpl-page{display:flex;flex-direction:column;flex:1 1 auto;min-width:0;min-height:0;overflow:hidden}
.cs-env-sidebar-nav{display:flex;flex-direction:column;gap:4px;padding:10px 8px;border-right:1px solid var(--cs-line);background:var(--cs-card);overflow-y:auto}
.cs-env-sidebar-nav .cs-drawer-tab{justify-content:flex-start;width:100%;padding:8px 10px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--cs-sub);text-align:left;white-space:nowrap}
.cs-env-sidebar-nav .cs-drawer-tab--active{background:var(--action);color:#fff;font-weight:600}
.cs-env-drawer--fullpage .cs-drawer-body{padding:16px 20px;max-width:980px}
.cs-drawer-tabs--scroll{display:flex;flex-wrap:nowrap !important;overflow-x:auto;scrollbar-width:none;gap:5px;padding:6px 8px;max-height:none !important}
.cs-drawer-tabs--scroll::-webkit-scrollbar{display:none}.cs-drawer-tabs--scroll .cs-drawer-tab{flex:0 0 auto;white-space:nowrap}
.cs-env-back-btn{padding:4px 10px !important;height:28px;font-size:12px}
.cs-env-alert-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin:8px 12px 0;padding:7px 10px;border-radius:8px}
.cs-env-alert-text{display:flex;align-items:center;gap:6px;flex:1 1 200px;font-size:12px}
.cs-env-alert-close{width:24px;height:24px;padding:0 !important;display:inline-flex;align-items:center;justify-content:center}
.cs-env-distro-trust-note,.cs-tpl-sub,.cs-simple-hint,.cs-coach-body{font-size:11.5px;color:var(--cs-sub)}
.cs-env-enroll-warnings{margin:4px 0;padding-left:18px;font-size:11.5px;color:var(--cs-sub);display:flex;flex-direction:column;gap:3px}
.cs-tpl-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding:12px 18px;border-bottom:1px solid var(--cs-line);background:var(--cs-lift)}
.cs-tpl-head-left{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px}
.cs-tpl-title,.cs-simple-title{margin:0;font-size:15px;font-weight:700;display:inline-flex;align-items:center;gap:6px}
.cs-tpl-save-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 18px;border-bottom:1px solid var(--cs-line);background:var(--cs-card)}
.cs-tpl-scroll,.cs-simple-panel{flex:1 1 auto;min-height:0;overflow-y:auto;padding:16px 18px;background:var(--cs-bg)}
.cs-tpl-scroll{display:flex;flex-direction:column;gap:12px}.cs-tpl-section-title{font-size:12px;font-weight:700;color:var(--cs-sub)}
.cs-tpl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(268px,1fr));gap:10px}
.cs-tpl-empty{padding:14px;border-radius:10px;border:1px dashed var(--cs-edge);color:var(--cs-sub);font-size:12px}
.cs-simple-panel--compact{padding:10px}.cs-simple-inner{max-width:720px;margin:0 auto;display:flex;flex-direction:column;gap:12px}
.cs-simple-head,.cs-simple-footer{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px}
.cs-simple-sub{margin:3px 0 0;font-size:12px;color:var(--cs-sub)}
.cs-simple-redline-alert{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:9px 12px;border-radius:9px;border:1px solid var(--cs-err);background:rgba(220,38,38,.09);font-size:12px}
.cs-simple-redline-copy,.cs-simple-meta{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px}
.cs-simple-step{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:10px;border:1px solid var(--cs-line);background:var(--cs-card)}
.cs-simple-step-head{display:flex;align-items:center;gap:8px;font-size:12.5px}
.cs-simple-step-num{width:20px;height:20px;border-radius:50%;corner-shape: round;display:inline-flex;align-items:center;justify-content:center;background:var(--cs-accent);color:#fff;font-size:11px;font-weight:700}
.cs-simple-link{margin-left:auto;border:0;background:transparent;color:var(--cs-accent);font-size:11.5px;font-weight:600;cursor:pointer}
.cs-simple-preset-row{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:8px}
.cs-simple-preset-chip,.cs-starter-card{display:flex;flex-direction:column;gap:3px;padding:9px 11px;border-radius:9px;border:1px solid var(--cs-line);background:var(--cs-lift);color:var(--cs-ink);text-align:left;cursor:pointer}
:is(.cs-simple-preset-chip,.cs-starter-card):hover{border-color:var(--cs-accent);background:var(--cs-hover)}
.cs-simple-preset-chip--active{border-color:var(--cs-accent);box-shadow:0 0 0 1px var(--cs-accent)}
:is(.cs-simple-preset-chip,.cs-starter-card) span{font-size:11px;color:var(--cs-sub)}
.cs-simple-textarea{width:100%;border-radius:8px;border:1px solid var(--cs-edge);background:var(--cs-lift);color:var(--cs-ink);padding:9px 11px;font-size:13px;line-height:1.5;font-family:inherit;resize:vertical}
.cs-simple-controls-row{display:flex;flex-wrap:wrap;gap:12px}
.cs-simple-ctrl-group{display:flex;flex-direction:column;gap:5px}.cs-simple-ctrl-label{font-size:11px;font-weight:600;color:var(--cs-sub)}
.cs-simple-footer{padding:10px 14px;border-radius:10px;border:1px solid var(--cs-line);background:var(--cs-lift)}
.cs-coach-card{position:absolute;left:14px;bottom:14px;z-index:35;width:min(330px,calc(100% - 28px));padding:11px 13px;border-radius:10px;border:1px solid var(--cs-accent);background:var(--cs-lift);color:var(--cs-ink);box-shadow:var(--cs-shadow);display:flex;flex-direction:column;gap:6px}
.cs-coach-pill{display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:700;color:var(--cs-accent)}
.cs-coach-skip{border:0;background:transparent;color:var(--cs-sub);font-size:11px;cursor:pointer}
.cs-coach-foot{display:flex;justify-content:flex-end;gap:6px}
.cs-empty-starters{max-width:600px;margin-bottom:14px;padding:12px;border-radius:11px;border:1px solid var(--cs-line);background:var(--cs-card);display:flex;flex-direction:column;gap:9px}
.cs-empty-starters-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.cs-starter-thumb{width:100%;height:52px;border-radius:6px;display:block}
.cs-insert-block-btn{margin-top:10px;width:100%;height:34px;border-radius:8px;border:1px dashed var(--cs-edge);background:transparent;color:var(--cs-sub);font-size:12px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px}
.cs-insert-block-btn:hover{border-color:var(--cs-accent);color:var(--cs-accent);background:var(--cs-hover)}
.cs-lora-block-search-btn{border-color:var(--cs-edge);background:var(--cs-card);color:var(--cs-ink)}
`;
