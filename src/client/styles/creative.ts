export const W4_CSS = `
.cs-w4{color:var(--cs-ink);background:var(--cs-card);border-radius:8px;padding:4px 7px;font-size:12px;font-variant-numeric:tabular-nums;overflow-wrap: anywhere;min-width:0;text-align:left}
.cs-w4 :is(button,select,input,textarea){background:var(--cs-lift);color:var(--cs-ink);font:inherit;padding:4px 7px;border:1px solid var(--cs-line);border-radius:6px;min-width:0;max-width:100%}
.cs-w4 button,.cs-w4 summary{cursor:pointer}
.cs-w4 button:disabled{cursor:default;color:var(--cs-sub)}
.cs-w4 button:hover,.cs-w4 [aria-pressed=true],.cs-w4 [aria-selected=true]{border-color:var(--cs-ring);background:var(--cs-hover)}
.cs-w4 label{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-block:4px}
.cs-w4 label :is(input:not([type=checkbox]),select,textarea){flex:1 1 105px}
.cs-w4 small{font-size:11px;color:var(--cs-sub)}
.cs-w4 form{border-top:1px solid var(--cs-line);padding-block:8px}
.cs-w4.cs-floating,.cs-coach-panel{position:absolute;top:12%;left:50%;transform:translateX(-50%);z-index:80;width:min(510px,94%);max-height:74%;padding:12px;overflow:auto;border:1px solid var(--cs-line);box-shadow:var(--cs-shadow);background:var(--cs-lift);border-radius:12px}
.cs-command{display:block;width:100%;text-align:left;margin-top:4px}
.cs-quest{display:flex;gap:8px;justify-content:space-between;align-items:center;border-top:1px solid var(--cs-line);padding:8px 0}
.cs-quest button{flex-shrink:0}
.cs-quest[data-passed=true]{border-left:3px solid var(--cs-ok);padding-left:6px}
.cs-water{display:flex;height:6px;gap:2px;margin:8px 0}
.cs-water span{background:var(--cs-mod-model-fill)}
.cs-water span:nth-child(2){background:var(--cs-mod-cond-fill)}
.cs-water span:nth-child(3){background:var(--cs-mod-lora-fill)}
.cs-water span:last-child{background:var(--cs-mod-vae-fill)}
.cs-story,.cs-lessons{flex:none;border-bottom:1px solid var(--cs-line);border-radius:0}
.cs-story nav{display:flex;gap:5px;white-space:nowrap;overflow-x:auto;scrollbar-width:thin}
.cs-story nav button,.cs-diff button{border-radius:999px;corner-shape: round;flex:none}
.cs-story [data-shot-state=succeeded]{color:var(--cs-ok)}
.cs-story [data-shot-state=failed]{color:var(--cs-err)}
.cs-story [data-shot-state=queued]{color:var(--cs-state-warn)}
.cs-story [data-shot-state=running]{color:var(--cs-ring)}
.cs-local-models,.cs-bundle,.cs-diff{overflow:auto}
.cs-bundle{max-height:125px;flex:none}
.cs-diff{max-height:72px;flex:none}
.cs-peek{position:absolute;top:6px;left:6px}
.cs-arch-pill.cs-arch-pill--flux{height:18px;font-size:11px;border-radius:999px;corner-shape: round;background:#e0e7ff;color:#312e81}
body[data-ds-dark-theme] .cs-arch-pill.cs-arch-pill--flux{background:#312e81;color:#e0e7ff}
.cs-video-lock{background:#047857;color:white;padding:4px 8px;border-radius:8px}
.cs-block-card[data-executing-pulse=true]{outline:2px solid var(--cs-ring);animation:cs-current 1.4s ease-in-out infinite alternate}
@keyframes cs-current{to{box-shadow:0 0 12px var(--cs-ring)}}
@media (prefers-reduced-motion:reduce){.cs-block-card[data-executing-pulse=true]{animation:none}}
.cs-chain,.cs-stack-column,.cs-block-diagnostics,.cs-diag-item,.cs-inspector-bar,.cs-inspector-row,.cs-inspector-row span,.cs-inspector-head,.cs-inspector-summary,.cs-stage-telemetry,.cs-stage-telemetry span,.cs-status-toast{min-width:0;overflow-wrap: anywhere;word-break:break-word;white-space:normal}
.cs-inspector-summary{display:block;overflow:visible}
.cs-stage-telemetry{width:max-content;justify-content:center;overflow:visible;border-radius:12px}
.cs-stage-telemetry,.cs-stage-image-bar,.cs-stage-image-bar-group,.cs-inpaint-tool-seg{flex-wrap:wrap}
.cs-inpaint-tool-btn[aria-pressed=true]{outline:1px solid var(--cs-ring)}
.cs-stage-panel,.cs-canvas-shell,.cs-header-left,.cs-header-right,.cs-block-card{min-width:0}
.cs-studio-root{font-variant-numeric:tabular-nums}
.cs-stage-img{max-width:100%}
.cs-stage-filmstrip-empty{white-space:normal;overflow-wrap: anywhere;min-width:0}
.cs-stage-image-bar-group .cs-stage-mini-btn--text{flex:none;white-space:nowrap}
.cs-block-title-group .cs-block-title{background:rgba(0,0,0,.25);padding:2px 5px;border-radius:5px}
.cs-block-card .cs-w4{text-shadow:none}
.cs-story nav button{max-width:none}
.cs-story .cs-floating{top:12%}
.cs-inspector-bar{max-height:140px;overflow-y:auto}
.cs-inspector-row{flex-wrap:wrap}
.cs-inspector-code{max-width:100%}
.cs-compile-ok{color:#047857}
body[data-ds-dark-theme] .cs-compile-ok{color:#6ee7b7}
.cs-inspector-msg{flex:1 1 160px}
@container (min-width: 780px) and (max-width:1019px){.cs-preset-strip{grid-template-columns:repeat(auto-fit,minmax(175px,1fr));max-height:92px;overflow-y:auto}
.cs-preset-strip .cs-preset-card{padding:6px 8px}
.cs-preset-card .cs-arch-pill{display:none}}
@container (max-width: 779px){.cs-studio-root .cs-preset-strip{display:flex;gap:6px;overflow-x:auto;white-space:nowrap}
.cs-studio-root .cs-preset-strip .cs-preset-card{flex:none;padding:4px 8px}
.cs-studio-root .cs-preset-strip .cs-preset-card-desc,.cs-studio-root .cs-preset-strip .cs-arch-pill{display:none}
.cs-story nav button{padding:2px 6px;font-size:11px}
.cs-lessons summary{white-space:nowrap;font-size:11px}
.cs-lessons{padding:3px 8px}
.cs-stage-telemetry{gap:3px;padding:3px 7px}}
`;
export const W6_CSS = `
.cs-studio-root .cs-director{width:min(1140px,96vw);max-width:96vw;max-height:95dvh;padding:0;margin:auto;background:var(--cs-lift);color:var(--cs-ink);border:1px solid var(--cs-line);border-radius:18px;box-shadow:var(--cs-shadow);font:14px/1.5 var(--dsw-font-family,system-ui);font-variant-numeric:tabular-nums;overflow:auto;overscroll-behavior:contain;overflow-wrap: anywhere}
.cs-director::backdrop{background:rgba(8,12,20,.58)}
.cs-director *{min-width:0;max-width:100%;font-variant-numeric:tabular-nums}
.cs-director :is(input,button){font:inherit;color:inherit;font-variant-numeric:tabular-nums}
.cs-director :is(button,input[type=text]){border:1px solid var(--cs-line);background:var(--cs-card);border-radius:8px;padding:6px 10px;white-space:normal;height:auto}
.cs-director button{cursor:pointer}
.cs-director button:disabled{cursor:default;text-decoration:line-through}
.cs-director button:not(:disabled):hover{border-color:var(--cs-ring)}
.cs-director :focus-visible{outline:2px solid var(--cs-ring);outline-offset:1px}
.cs-director button[aria-pressed]{border-radius:999px;corner-shape: round}
.cs-director button[aria-pressed=true],.cs-director button.cs-dir-apply{background:#23499b;color:white}
.cs-director .cs-dir-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.cs-director :is(header,nav,footer){padding:10px 16px}
.cs-director header strong{font-size:18px}
.cs-director header button,.cs-director footer span{margin-right:0;margin-left:auto}
.cs-director footer span{margin:0 auto 0 0}
.cs-director nav,.cs-director footer{border-top:1px solid var(--cs-line)}
.cs-dir-layout{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(350px,1fr)}
.cs-dir-stage{display:flex;flex-direction:column;align-items:center;justify-content:center;background:var(--cs-bg);gap:12px;padding:14px}
.cs-director svg{background:#000;touch-action:none;user-select:none;display:block;height:auto}
.cs-dir-dial{width:min(100%,42dvh);border-radius:50%;corner-shape: round;cursor:crosshair}
.cs-dir-tools{display:flex;flex-direction:column;gap:12px;background:var(--cs-card);padding:16px;max-height:64dvh;overflow:auto;overscroll-behavior:contain}
.cs-dir-tools>*{flex-shrink:0}
.cs-dir-tools strong{display:block;margin-bottom:5px}
.cs-dir-templates{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
.cs-dir-tools input:is([type=file],[type=text]){display:block;width:100%;margin:6px 0}
.cs-dir-row input[type=range]{flex:1}
.cs-dir-region,.cs-dir-preview{background:var(--cs-lift);border-radius:8px;padding:10px}
.cs-dir-region{border-left:4px solid}
@media (max-width:850px){.cs-dir-layout{grid-template-columns:minmax(0,1fr)}
.cs-dir-tools{max-height:none;padding:12px}
.cs-dir-stage{padding:10px}
.cs-dir-dial{width:min(100%,32dvh)}
.cs-director :is(header,nav,footer){padding:8px}}
`;
export const W7_CSS = `
.cs-studio-root .cs-workshop{--cs-panel-bg:#FFF;--cs-canvas-bg:#F4F5F7;margin:auto;padding:18px;width:min(1060px,95vw);max-width:95vw;max-height:94dvh;overflow:auto;overscroll-behavior:contain;color:var(--cs-ink);background:var(--cs-panel-bg);border:1px solid var(--cs-line);border-radius:16px;box-shadow:var(--cs-shadow);font:14px/1.5 var(--dsw-font-family,system-ui)}
body[data-ds-dark-theme] .cs-workshop{--cs-panel-bg:#1A1D24;--cs-canvas-bg:#111318}
.cs-workshop::backdrop{background:rgba(8,12,20,.58)}
.cs-workshop,.cs-workshop *,.cs-proof-controls *{box-sizing:border-box;min-width:0;font-variant-numeric:tabular-nums}
.cs-workshop header{justify-content:space-between;font-size:17px}
.cs-workshop fieldset{margin:0;border:0;padding:0}
.cs-workshop button{height:auto;white-space:normal;padding:6px 10px}
.cs-workshop button:is(.cs-primary,[aria-pressed=true]){background:#23499b;color:white}
.cs-workshop :focus-visible{outline:2px solid var(--cs-ring);outline-offset:1px}
.cs-workshop :is(nav,details,output){padding-block:10px;border-bottom:1px solid var(--cs-line)}
.cs-workshop output{display:block;overflow-wrap: anywhere}
.cs-sheet-row,.cs-proof-controls{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-block:8px}
.cs-sheet-grid:not([hidden]){display:grid;grid-template-columns:minmax(0,2fr) minmax(0,3fr);gap:14px;margin-top:14px;align-items:start}
.cs-sheet-grid>:is(section,form){background:var(--cs-canvas-bg);padding:14px;border:0;border-radius:10px}
.cs-sheet-grid h3{margin:0 0 10px}
.cs-sheet-grid label{margin:6px 0}
.cs-sheet-grid i{display:inline-block;width:38px;height:14px;margin-right:8px}
.cs-sheet-grid img{max-width:100%;height:auto}
.cs-sheet-drop{padding:12px;border:1px dashed var(--cs-sub);border-radius:8px}
.cs-comic-preview{border:1px solid var(--cs-line)}
.cs-comic-preview svg{display:block;width:100%;height:auto}
.cs-comic-preview [data-bubble]{cursor:grab;touch-action:none;user-select:none}
.cs-proof-controls{grid-column:1/-1}
.cs-proof-controls label{flex:1 1 132px}
.cs-gallery-thumb-wrap[data-proof] .cs-gallery-thumb{object-fit:contain}
.cs-gallery-thumb-wrap[data-proof=grid]{--a:#E2E8F0;--b:#F8FAFC;background:conic-gradient(var(--a) 25%,var(--b) 0 50%,var(--a) 0 75%,var(--b) 0) 0 0/22px 22px}
body[data-ds-dark-theme] .cs-gallery-thumb-wrap[data-proof=grid]{--a:#1E222B;--b:#2A303C}
.cs-gallery-thumb-wrap[data-proof=dark]{background:#0B0D12}
@media (max-width:740px){.cs-studio-root .cs-workshop{padding:10px}
.cs-sheet-grid:not([hidden]){grid-template-columns:minmax(0,1fr)}}
`;
export const W5_CSS = `
.cs-w5,.cs-pack{min-width:0;max-width:100%;box-sizing:border-box;color:var(--cs-ink);font-size:12px;overflow-wrap: anywhere;font-variant-numeric:tabular-nums}
.cs-w5{display:flex;flex-direction:column;gap:7px;padding:8px}
.cs-w5>div,.cs-w5 label{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.cs-w5 :is(input,select,button){box-sizing:border-box;min-width:0;max-width:100%;border-radius:6px;padding:5px 7px;font:inherit;font-variant-numeric:tabular-nums;color:var(--cs-ink);background:var(--cs-lift);border:1px solid var(--cs-line)}
.cs-w5 input:not([type="checkbox"]){flex:1 1 140px}
.cs-w5 button,.cs-w5 summary,.cs-pack summary{cursor:pointer}
.cs-w5 button:hover{border-color:var(--cs-ring)}
.cs-w5 small{color:var(--cs-sub);font-size:12px}
.cs-w5 output{white-space:normal}
.cs-pack{margin:0 8px;padding:4px 6px;background:var(--cs-card);max-height:40%;overflow:auto;flex:none}
.cs-remote{gap:10px}
.cs-remote strong{border-bottom:1px solid var(--cs-line);padding:6px 0}
.cs-drawer-tabs:has([data-env-tab="remote"]){display:flex;flex-wrap:wrap}
.cs-macro-controls{color:#fff;background:#C2410C;border-radius:8px}
.cs-macro-controls>div{justify-content:space-between}
.cs-my-block{height:18px;line-height:18px;padding:0 7px;font-size:11px;border-radius:999px;corner-shape: round;background:rgba(0,0,0,.18)}
`;
export const COMPACT_CSS = `
.cs-compact-prompt .cs-well-textarea{color:var(--cs-ink);background:var(--cs-lift);border-color:var(--cs-edge);font-size:13px;line-height:18px;padding:3px 7px}
.cs-compact-prompt .cs-well-textarea:focus{outline:2px solid var(--cs-ring);outline-offset:1px}
.cs-tier-btn--active,.cs-tier-btn--active:hover{background:#a13e12;color:white}
.cs-run-btn--ready{background:#076047;color:white}
.cs-run-btn--blocked{background:#ad1d2b;color:white}
.cs-run-btn--warn{background:#ffd07e;color:#391e08}
@container (max-width: 560px){.cs-header-bar{padding:5px 7px;row-gap:4px;position:relative}
.cs-header-left,.cs-header-right,.cs-window-actions,.cs-liberation-group{gap:3px}
.cs-header-left,.cs-header-right{flex-wrap:wrap;align-items:center}
.cs-header-left .cs-tier-btn,.cs-header-left .cs-seg-btn,.cs-header-right .cs-pill--env-unified{padding-inline:5px}
.cs-header-right .cs-icon-head-btn{width:26px}
.cs-liberation-group{flex-wrap:wrap}
.cs-stage-host:not(.cs-stage-host--collapsed){min-height:180px;max-height:min(440px,66%)}
.cs-run-group{position:static}
.cs-run-menu-popover{left:8px;right:8px;width:auto;top:calc(100% + 4px)}
.cs-story{padding:3px 8px}
.cs-story nav{max-width:100%}
.cs-header-sweep-pill,.cs-header-sweep-draft-pill{max-width:100%;white-space:normal}
.cs-compact-prompt,.cs-header-left,.cs-header-right,.cs-workbench-body,.cs-canvas-host,.cs-drawer-body{min-width:0}
.cs-gallery-grid{grid-template-columns:minmax(0,1fr)}
.cs-block-title-group .cs-block-title{overflow-wrap: anywhere}}
`;
