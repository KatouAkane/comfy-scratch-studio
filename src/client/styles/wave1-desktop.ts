export const WAVE1_DESKTOP_CSS = `
.cs-header-bar--wave1{height:44px;min-height:44px;max-height:44px;flex-wrap:nowrap;padding:0 10px;gap:8px;overflow:visible}
.cs-header-bar--wave1 :is(.cs-header-left,.cs-header-center,.cs-header-right){display:flex;align-items:center;flex-wrap:nowrap;gap:6px;min-width:0}
.cs-header-bar--wave1 :is(.cs-header-left,.cs-header-right,.cs-segmented,.cs-seg-btn),.cs-nav-seg{flex-shrink:0;white-space:nowrap}
.cs-header-bar--wave1 .cs-header-center{flex:1 1 auto;justify-content:center;overflow:visible}
.cs-nav-seg,.cs-nav-seg-btn,.cs-nav-badge,.cs-sim-hint-pill,.cs-kbd-btn,.cs-aux-open-full,.cs-env-alert-close,.cs-tpl-title,.cs-simple-title,.cs-simple-step-num,.cs-coach-pill,.cs-insert-block-btn{display:inline-flex;align-items:center}
.cs-nav-seg,.cs-preset-pop-item,.cs-kbd-btn,.cs-stage-rail-btn,.cs-simple-step,.cs-empty-starters{border:1px solid var(--cs-line);background:var(--cs-card)}
.cs-simple-preset-chip,.cs-starter-card,.cs-simple-footer{border:1px solid var(--cs-line);background:var(--cs-lift)}
.cs-nav-seg{padding:2px;border-radius:8px}
.cs-nav-seg-btn{border:0;background:transparent;color:var(--cs-sub);font-size:12px;font-weight:500;height:24px;padding:0 9px;border-radius:6px;cursor:pointer;gap:4px;white-space:nowrap}
.cs-nav-seg-btn:hover{color:var(--cs-ink)}
.cs-nav-seg-btn--active{background:var(--cs-lift);color:var(--cs-ink);font-weight:600}
.cs-nav-badge{justify-content:center;min-width:15px;height:15px;padding:0 4px;border-radius:999px;corner-shape: round;background:var(--cs-accent);color:var(--cs-on);font-size:10px;font-weight:700}
.cs-preset-dropdown,.cs-compute-details,.cs-palette-host{position:relative;min-width:0}
:is(.cs-preset-dropdown,.cs-compute-details)>summary{list-style:none}
:is(.cs-preset-dropdown,.cs-compute-details)>summary::-webkit-details-marker{display:none}
.cs-preset-pill-summary{height:28px;max-width:168px;padding:0 9px;font-size:12px}
.cs-preset-pill-name,.cs-sim-hint-text,.cs-preset-pop-item span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-preset-popover,.cs-story-menu-pop{position:absolute;top:calc(100% + 6px);padding:8px;border-radius:10px;border:1px solid var(--cs-edge);background:var(--cs-lift);box-shadow:var(--cs-shadow);display:flex;flex-direction:column;gap:5px;z-index:70}
.cs-preset-popover{left:0;width:310px;max-width:90vw}
.cs-preset-pop-head,.cs-preset-pop-foot,.cs-coach-head,.cs-aux-flow-bar,.cs-env-alert-bar,.cs-tpl-head,.cs-simple-head,.cs-simple-footer,.cs-simple-redline-alert{display:flex;align-items:center;justify-content:space-between;gap:8px}
.cs-preset-pop-head{font-size:11.5px;font-weight:600;color:var(--cs-sub)}
.cs-preset-pop-list,.cs-preset-pop-item,.cs-compute-pop-group,.cs-env-drawer-stack,.cs-env-content-col,.cs-tpl-page,.cs-env-sidebar-nav,.cs-env-enroll-warnings,.cs-tpl-scroll,.cs-simple-inner,.cs-simple-step,.cs-simple-preset-chip,.cs-starter-card,.cs-simple-ctrl-group,.cs-coach-card,.cs-empty-starters{display:flex;flex-direction:column}
.cs-preset-pop-list{gap:4px;max-height:230px;overflow-y:auto}
.cs-preset-pop-item{gap:2px;padding:7px 9px;border-radius:8px;color:var(--cs-ink);text-align:left;cursor:pointer}
.cs-preset-pop-item:hover{background:var(--cs-hover);border-color:var(--cs-edge)}
.cs-preset-pop-item--active{border-color:var(--cs-accent);background:rgba(37,99,235,.09)}
.cs-preset-pop-item strong{font-size:12px;display:flex;align-items:center;gap:5px}
.cs-preset-pop-item span,:is(.cs-simple-preset-chip,.cs-starter-card) span{font-size:11px;color:var(--cs-sub)}
.cs-preset-pop-foot,.cs-compute-pop-foot{padding-top:6px;border-top:1px solid var(--cs-line)}
.cs-compute-pop-foot,.cs-coach-foot{display:flex;gap:5px;justify-content:flex-end}
.cs-compute-pop-group{gap:5px;padding:5px 0;border-bottom:1px solid var(--cs-line)}
.cs-compute-pop-label,.cs-simple-ctrl-label{font-size:11px;font-weight:600;color:var(--cs-sub)}
.cs-compute-pop-inline,.cs-layout-toggles,.cs-simple-cta-row,.cs-env-alert-actions,.cs-tpl-actions,.cs-simple-head-actions,.cs-simple-ratio-row,.cs-env-distro-actions,.cs-simple-starters,.cs-simple-redline-copy,.cs-simple-meta{display:inline-flex;flex-wrap:wrap;align-items:center;gap:5px}
.cs-seg-short{display:none}
.cs-sim-hint-pill{gap:5px;height:26px;padding:0 9px;border-radius:999px;corner-shape: round;border:1px solid var(--cs-line);background:var(--cs-muted);color:var(--cs-sub);font-size:11px;font-weight:600;cursor:pointer;white-space:nowrap;min-width:0}
.cs-task-capsule{height:26px;font-size:11px;border-color:var(--cs-accent);color:var(--cs-accent);font-weight:600}
.cs-kbd-btn{gap:4px;height:28px;padding:0 7px;border-radius:7px;color:var(--cs-sub);font-size:11px;cursor:pointer;white-space:nowrap}
:is(.cs-kbd-btn,.cs-cmd-shortcuts) kbd{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:10.5px;padding:1px 4px;border-radius:4px;background:var(--cs-muted);color:var(--cs-ink);border:1px solid var(--cs-line)}
.cs-cmd-shortcuts{display:flex;flex-wrap:wrap;gap:8px;padding-top:8px;margin-top:6px;border-top:1px solid var(--cs-line);font-size:11px;color:var(--cs-sub)}
@container (max-width:1359px){.cs-nav-seg-btn--wide-only,.cs-seg-full{display:none}.cs-seg-short{display:inline}.cs-sim-hint-pill{max-width:136px}}
@container (max-width:1159px){.cs-preset-dropdown{display:none}}
@container (max-width:1039px){.cs-header-bar--wave1 .cs-segmented{display:none}}
@container (max-width:859px){.cs-kbd-btn{display:none}}
@container (max-width:779px){.cs-layout-toggles{display:none}}
@container (max-width:739px){.cs-header-bar--wave1 .cs-tier-switcher{display:none}}
@container (max-width:560px){.cs-header-bar--wave1{padding:0 6px;gap:4px}.cs-header-bar--wave1 :is(.cs-header-left,.cs-header-right){width:auto;gap:4px}.cs-nav-seg-btn{padding:0 6px;font-size:11px}.cs-header-bar--wave1 .cs-run-btn{padding:0 7px;font-size:11px}}
@container (max-width:399px){.cs-nav-seg-btn{padding:0 5px;font-size:10.5px}.cs-header-bar--wave1 .cs-run-btn{padding:0 6px;font-size:10.5px}.cs-header-bar--wave1 .cs-icon-head-btn{width:26px;height:26px}}
.cs-aux-flow-bar{padding:4px 8px;border-bottom:1px solid var(--cs-line);background:var(--cs-card);flex-shrink:0}
.cs-aux-open-full{border:1px solid var(--cs-accent);background:rgba(37,99,235,.08);color:var(--cs-accent);border-radius:7px;padding:3px 9px;font-size:11px;font-weight:600;cursor:pointer;gap:4px;white-space:nowrap}
.cs-workbench-body--aux-flow .cs-stage-host--aux-full{flex:1;height:auto;max-height:none;min-height:0}
.cs-preview-prompt{padding:6px 10px;font-size:12px}
.cs-stage-panel{overflow-y:auto}
.cs-scene{width:100%;max-height:32cqh;border-radius:10px}
.cs-stage-viewport:has(.cs-scene){min-height:clamp(250px,52cqh,420px)}
.cs-stage-empty:has(.cs-scene){padding:6px;width:100%}
.cs-editor-tools{display:flex;align-items:center;gap:6px;background:var(--cs-card);padding-right:8px;border-bottom:1px solid var(--cs-line)}
.cs-editor-tools :is(.cs-story,.cs-aux-flow-bar){flex:1;min-width:0;border:0}
.cs-canvas-tools>summary{list-style:none;white-space:nowrap}
.cs-canvas-toolbar{position:absolute;right:8px;z-index:38;max-height:calc(100cqh - 100px);overflow:auto;width:min(360px,95cqw);border:1px solid var(--cs-edge);border-radius:10px}
.cs-canvas-surface .cs-inspector-bar{margin-top:12px;border-radius:8px}
.cs-canvas-surface :is(.cs-inspector-bar,.cs-inspector-list){max-height:none;overflow:visible}
.cs-block-card--collapsed .cs-block-header{flex-wrap:nowrap}
.cs-block-card--collapsed .cs-block-header-right{flex-wrap:nowrap;min-width:0;max-width:54%}
.cs-block-summary-pill{background:transparent;border:0;padding:0 3px}
.cs-block-card--collapsed .cs-block-actions{flex:none}
.cs-ctrl-stack textarea.cs-well-textarea,.cs-compact-prompt textarea.cs-well-textarea{field-sizing:content;min-height:calc(4lh + 14px)}
.cs-stage-header,.cs-stage-header-left,.cs-env-summary-line{flex-wrap:wrap}
.cs-stage-telemetry summary{cursor:pointer}
.cs-stage-telemetry:has(details[open]){background:var(--cs-lift)}
.cs-shield-strip-bar{flex-wrap:wrap}
.cs-shield-strip-toggle{flex:none}
.cs-header-bar--wave1 .cs-sim-hint-pill{max-width:155px}
.cs-status-short{display:none}
@container (max-width:859px){.cs-sim-hint-pill[data-connected=true] .cs-sim-hint-text,.cs-run-detail{display:none}.cs-status-short{display:inline}}
.cs-header-bar--wave1 .cs-header-center>*{flex:none}
.cs-preset-popover{white-space:normal}
@container (max-width:1239px){.cs-header-bar--wave1 .cs-sim-hint-pill{max-width:128px}}
@container (max-width:1159px){.cs-header-bar--wave1 .cs-preset-dropdown{display:block}.cs-preset-pill-summary{max-width:120px}}
@container (max-width:1039px){.cs-header-bar--wave1 .cs-tier-switcher{display:none}}
@container (max-width:859px){.cs-header-bar--wave1 .cs-sim-hint-pill{max-width:100px}.cs-preset-pill-summary{max-width:105px}}
@container (max-width:739px){.cs-header-bar--wave1 .cs-preset-dropdown{display:none}}
@container (max-width:599px){.cs-header-bar--wave1 .cs-header-center{display:flex!important}.cs-header-bar--wave1 .cs-sim-hint-pill{max-width:16cqw;padding:0 5px}}
@container (max-width:439px){.cs-header-bar--wave1 .cs-header-center{display:none!important}}
@container (max-width:1599px){.cs-header-bar[data-task] :is(.cs-segmented,.cs-tier-switcher,.cs-kbd-btn){display:none}}
@container (max-width:1039px){.cs-header-bar[data-task] .cs-preset-dropdown{display:none}}
@container (max-width:779px){.cs-header-bar[data-task] .cs-header-center{display:none!important}}
@container (max-width:599px){.cs-header-bar[data-task] .cs-run-btn{max-width:24cqw}.cs-header-bar[data-task] .cs-task-capsule{max-width:14cqw}.cs-header-right .cs-task-capsule :is(svg,.cs-task-detail){display:none}}

.cs-env-mode-btn.cs-env-mode-btn--active,.cs-tier-btn--active,.cs-tier-btn--active:hover{background:var(--cs-lift);color:var(--cs-ink);border-color:var(--cs-accent);font-weight:700}
.cs-tier-switcher{background:var(--cs-muted)}
.cs-tier-btn--active,.cs-tier-btn--active:hover{outline:1px solid var(--cs-accent)}
.cs-studio-root .cs-arch-pill,.cs-studio-root .cs-env-fit{color:var(--cs-sub);background:var(--cs-muted);border-color:var(--cs-line)}
.cs-env-fit{padding:2px 5px}
.cs-env-route{gap:4px}
.cs-editor-tools:has(.cs-canvas-tools[open]){z-index:39}
.cs-canvas-tools>summary{cursor:pointer}
.cs-aux-flow-bar .cs-nav-seg{white-space:nowrap}
.cs-well-textarea,.cs-env-input{border-color:var(--cs-ctl)}
[data-cs-overlay] .cs-coach-card{visibility:hidden}
.cs-coach-target{outline:2px solid var(--cs-ring);outline-offset:2px}
.cs-coach-card{max-height:calc(100% - 28px);overflow:auto}
.cs-coach-foot{flex-wrap:wrap}
.cs-canvas-host{position:relative}
.cs-canvas-host:has(.cs-coach-card) :is(.cs-simple-panel,.cs-canvas-surface){padding-bottom:200px}
.cs-attach-steps{list-style-position:inside;padding:0;display:grid;gap:8px}
.cs-attach-steps li{padding:14px;background:var(--cs-muted);border-radius:10px;line-height:1.6;color:var(--cs-ink)}
.cs-env-pack-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(255px,100%),1fr))}
.cs-env-pack-card,.cs-env-pack-check,.cs-env-route{min-width:0;overflow-wrap:anywhere}
.cs-env-pack-desc{margin:0;flex:1}
.cs-env-pack-meta{margin-top:auto}
.cs-env-pack-card :is(.cs-env-import,.cs-env-pack-actions){margin-top:auto}
.cs-env-pack-tags{color:var(--cs-sub)}
.cs-simple-textarea{min-height:calc(4lh + 22px);field-sizing:content}
.cs-simple-step-head{flex-wrap:wrap}
.cs-simple-panel,.cs-canvas-surface{padding-inline:clamp(10px,1.3cqw,20px)}
.cs-nav-seg,.cs-segmented{background:var(--cs-muted);border:0}
.cs-nav-seg-btn--active,.cs-seg-btn--active{background:var(--cs-lift)}
.cs-run-btn--ready,.cs-run-btn--warn{background:var(--cs-ink);color:var(--cs-bg)}
.cs-studio-root.cs-toolview-card{height:auto;overflow:visible;container-type:normal}
.cs-compute-popover,.cs-preset-popover,.cs-story-menu-pop{max-height:calc(100cqh - 100px);overflow:auto;overscroll-behavior:contain}
.cs-compute-popover>*{flex:none;white-space:normal}
.cs-compute-popover .cs-app-theme{display:none}
.cs-header-bar--wave1{z-index:45}
.cs-header-right .cs-app-theme{flex:none}
@container (max-width:1159px){.cs-header-right>.cs-app-theme{display:none}.cs-compute-popover .cs-app-theme{display:inline-flex}}
@container (max-width:779px){.cs-header-bar--wave1 :is(.cs-compute-details,.cs-run-group,.cs-compute-menu-wrap){position:static}.cs-header-bar--wave1 .cs-compute-popover{left:auto;right:6px;width:min(320px,96cqw)}.cs-editor-tools .cs-aux-open-full span{display:none}}
@container (max-width:599px){.cs-header-right .cs-run-btn span,.cs-task-capsule span{max-width:19cqw;overflow:hidden;text-overflow:ellipsis}.cs-header-right .cs-task-capsule{padding:0 4px}.cs-aux-flow-bar{gap:3px}.cs-nav-badge{display:none}.cs-canvas-controls{min-width:0}.cs-stage-header{flex-wrap:wrap}}
@container (max-height:500px){.cs-coach-card{max-height:45%}.cs-stage-panel .cs-stage-viewport{flex-shrink:0}.cs-simple-inner{gap:8px}}

@container (min-width:1020px){.cs-workbench-body--wide-split{grid-template-columns:var(--cs-palette-col,248px) minmax(0,1fr) var(--cs-stage-col,384px) !important;grid-template-areas:"palette canvas stage" !important}.cs-workbench-body--wide-split.cs-workbench-body--no-palette{grid-template-columns:minmax(0,1fr) var(--cs-stage-col,384px) !important;grid-template-areas:"canvas stage" !important}}
.cs-v-resizer{position:absolute;top:0;bottom:0;width:6px;cursor:col-resize;touch-action:none;z-index:24}
.cs-v-resizer--palette{right:0}.cs-v-resizer--stage{left:0}.cs-v-resizer:is(:hover,:focus-visible){background:var(--cs-ring)}
.cs-stage-collapsed-rail,.cs-stage-rail-btn{display:flex;flex-direction:column;align-items:center}
.cs-stage-collapsed-rail{padding:10px 4px;height:100%;background:var(--cs-lift)}
.cs-stage-rail-btn{gap:8px;padding:8px 4px;border-radius:7px;color:var(--cs-ink);cursor:pointer;font-size:11px;font-weight:600}
.cs-stage-rail-label{writing-mode:vertical-rl;letter-spacing:.12em}
.cs-env-fullpage-host{position:absolute;inset:44px 0 0 0;z-index:44;display:flex;background:var(--cs-bg)}
.cs-env-drawer--fullpage{width:100% !important;max-width:none !important;height:100%;border-left:0;box-shadow:none}
.cs-env-fullpage-layout{display:grid;grid-template-columns:188px minmax(0,1fr);flex:1 1 auto;min-height:0;overflow:hidden}
.cs-env-drawer-stack,.cs-env-content-col,.cs-tpl-page{flex:1 1 auto;min-width:0;min-height:0;overflow:hidden}
.cs-env-sidebar-nav{--cs-accent:var(--cs-nav-bg,var(--cs-accent-primary));--cs-on:var(--cs-nav-fg,#fff);gap:4px;padding:10px 8px;border-right:1px solid var(--cs-line);background:var(--cs-card);overflow-y:auto}
.cs-env-sidebar-nav .cs-drawer-tab{justify-content:flex-start;width:100%;padding:8px 10px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--cs-sub);text-align:left;white-space:nowrap}
.cs-env-sidebar-nav .cs-drawer-tab--active{background:var(--cs-accent);color:var(--cs-on);font-weight:600}
.cs-env-drawer--fullpage .cs-drawer-body{padding:16px 20px;max-width:980px}
.cs-env-tabs{max-height:none;gap:4px;padding:6px 8px}
.cs-env-tabs .cs-drawer-tab{white-space:nowrap}
@container (max-width:640px){.cs-env-tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}.cs-env-tabs .cs-drawer-tab{justify-content:center}}
@container (max-width:400px){.cs-env-tabs svg{display:none}}
.cs-env-back-btn{padding:4px 10px !important;height:28px;font-size:12px}
.cs-env-alert-bar{flex-wrap:wrap;margin:8px 12px 0;padding:7px 10px;border-radius:8px}
.cs-env-alert-text{display:flex;align-items:center;gap:6px;flex:1 1 200px;font-size:12px}
.cs-env-alert-close{width:24px;height:24px;padding:0 !important;justify-content:center}
.cs-env-distro-trust-note,.cs-tpl-sub,.cs-simple-hint,.cs-coach-body{font-size:11.5px;color:var(--cs-sub)}
.cs-env-enroll-warnings{margin:4px 0;padding-left:18px;font-size:11.5px;color:var(--cs-sub);gap:3px}
.cs-tpl-head{flex-wrap:wrap;padding:12px 18px;border-bottom:1px solid var(--cs-line);background:var(--cs-lift)}
.cs-tpl-head-left{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px}
.cs-tpl-title,.cs-simple-title{margin:0;font-size:15px;font-weight:700;gap:6px}
.cs-tpl-save-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 18px;border-bottom:1px solid var(--cs-line);background:var(--cs-card)}
.cs-tpl-scroll,.cs-simple-panel{flex:1 1 auto;min-height:0;overflow-y:auto;padding:16px 18px;background:var(--cs-bg)}
.cs-tpl-scroll{gap:12px}.cs-tpl-section-title{font-size:12px;font-weight:700;color:var(--cs-sub)}
.cs-tpl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(268px,1fr));gap:10px}
.cs-tpl-empty{padding:14px;border-radius:10px;border:1px dashed var(--cs-edge);color:var(--cs-sub);font-size:12px}
.cs-simple-panel--compact{padding:10px}.cs-simple-inner{max-width:720px;margin:0 auto;gap:12px}
.cs-simple-head,.cs-simple-footer,.cs-simple-redline-alert{flex-wrap:wrap}
.cs-simple-sub{margin:3px 0 0;font-size:12px;color:var(--cs-sub)}
.cs-simple-redline-alert{padding:9px 12px;border-radius:9px;border:1px solid var(--cs-err);background:rgba(220,38,38,.09);font-size:12px}
.cs-simple-step{gap:8px;padding:12px 14px;border-radius:10px}
.cs-simple-step-head{display:flex;align-items:center;gap:8px;font-size:12.5px}
.cs-simple-step-num{width:20px;height:20px;border-radius:50%;corner-shape: round;justify-content:center;background:var(--cs-accent);color:var(--cs-on);font-size:11px;font-weight:700}
.cs-simple-link{margin-left:auto;border:0;background:transparent;color:var(--cs-accent);font-size:11.5px;font-weight:600;cursor:pointer}
.cs-simple-preset-row{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:8px}
.cs-simple-preset-chip,.cs-starter-card{gap:3px;padding:9px 11px;border-radius:9px;color:var(--cs-ink);text-align:left;cursor:pointer}
:is(.cs-simple-preset-chip,.cs-starter-card):hover{border-color:var(--cs-accent);background:var(--cs-hover)}
.cs-simple-preset-chip--active{border-color:var(--cs-accent)}
.cs-simple-textarea{width:100%;border-radius:8px;border:1px solid var(--cs-ctl);background:var(--cs-lift);color:var(--cs-ink);padding:9px 11px;font-size:13px;line-height:1.5;font-family:inherit;resize:vertical}
.cs-simple-controls-row{display:flex;flex-wrap:wrap;gap:12px}
.cs-simple-ctrl-group{gap:5px}
.cs-simple-footer{padding:10px 14px;border-radius:10px}
.cs-coach-card{position:absolute;left:14px;bottom:14px;z-index:35;width:min(330px,calc(100% - 28px));padding:11px 13px;border-radius:10px;border:1px solid var(--cs-accent);background:var(--cs-lift);color:var(--cs-ink);box-shadow:var(--cs-shadow);gap:6px}
.cs-coach-pill{gap:4px;font-size:11px;font-weight:700;color:var(--cs-accent)}
.cs-coach-skip{border:0;background:transparent;color:var(--cs-sub);font-size:11px;cursor:pointer}
.cs-empty-starters{max-width:600px;margin-bottom:14px;padding:12px;border-radius:11px;gap:9px}
.cs-empty-starters-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.cs-starter-thumb{width:100%;height:52px;border-radius:6px;display:block}
.cs-insert-block-btn{margin-top:10px;width:100%;height:34px;border-radius:8px;border:1px dashed var(--cs-edge);background:transparent;color:var(--cs-sub);font-size:12px;font-weight:600;cursor:pointer;justify-content:center;gap:6px}
.cs-insert-block-btn:hover{border-color:var(--cs-accent);color:var(--cs-accent);background:var(--cs-hover)}
.cs-lora-block-search-btn{border-color:var(--cs-edge);background:var(--cs-card);color:var(--cs-ink)}
`;
