export const W4_CSS = `
.cs-w4 {
  color: var(--cs-text-primary);
  background: var(--cs-surface-card);
  border-radius: 8px;
  padding: 4px 7px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
  min-width: 0;
  text-align: left;
}
.cs-w4 :is(button,select,input,textarea) {
  background: var(--cs-surface-elevated);
  color: var(--cs-text-primary);
  font: inherit;
  padding: 4px 7px;
  border: 1px solid var(--cs-border-subtle);
  border-radius: 6px;
  min-width: 0;
  max-width: 100%;
}
.cs-w4 button, .cs-w4 summary { cursor:pointer; }
.cs-w4 button:disabled { cursor:default;color:var(--cs-text-secondary); }
.cs-w4 button:hover, .cs-w4 [aria-pressed=true], .cs-w4 [aria-selected=true] {
  border-color: var(--cs-focus-ring);
  background: var(--cs-surface-hover);
}
.cs-w4 label { display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin-block:4px; }
.cs-w4 label :is(input:not([type=checkbox]),select,textarea) { flex:1 1 105px; }
.cs-w4 small { font-size:11px;color:var(--cs-text-secondary); }
.cs-w4 form { border-top:1px solid var(--cs-border-subtle);padding-block:8px; }
.cs-w4.cs-floating, .cs-coach-panel {
  position:absolute;top:12%;left:50%;transform:translateX(-50%);z-index:80;
  width:min(510px,94%);max-height:74%;padding:12px;overflow:auto;
  border:1px solid var(--cs-border-subtle);box-shadow:var(--cs-shadow-panel);
  background:var(--cs-surface-elevated);border-radius:12px;
}
.cs-command { display:block; width:100%;text-align:left;margin-top:4px; }
.cs-quest { display:flex;gap:8px;justify-content:space-between;align-items:center;
  border-top:1px solid var(--cs-border-subtle);padding:8px 0; }
.cs-quest button { flex-shrink:0; }
.cs-quest[data-passed=true] { border-left:3px solid var(--cs-state-ok);padding-left:6px; }
.cs-water { display:flex;height:6px;gap:2px;margin:8px 0; }
.cs-water span { background:var(--cs-mod-model-fill); }
.cs-water span:nth-child(2) { background:var(--cs-mod-cond-fill); }
.cs-water span:nth-child(3) { background:var(--cs-mod-lora-fill); }
.cs-water span:last-child { background:var(--cs-mod-vae-fill); }
.cs-story,.cs-lessons { flex:none; border-bottom:1px solid var(--cs-border-subtle);border-radius:0; }
.cs-story nav { display:flex;gap:5px;white-space:nowrap;overflow-x:auto;scrollbar-width:thin; }
.cs-story nav button,.cs-diff button { border-radius:999px;corner-shape: round; flex:none; }
.cs-story [data-shot-state=succeeded] {color:var(--cs-state-ok)}
.cs-story [data-shot-state=failed] {color:var(--cs-state-error)}
.cs-story [data-shot-state=queued] {color:var(--cs-state-warn)}
.cs-story [data-shot-state=running] {color:var(--cs-focus-ring)}
.cs-local-models,.cs-bundle,.cs-diff {overflow:auto;}
.cs-bundle {max-height:125px;flex:none;}
.cs-diff {max-height:72px;flex:none;}
.cs-peek {position:absolute;top:6px;left:6px;}
.cs-arch-pill.cs-arch-pill--flux {
  height:18px;font-size:11px;border-radius:999px;corner-shape: round;background:#e0e7ff;color:#312e81;
}
body[data-ds-dark-theme] .cs-arch-pill.cs-arch-pill--flux {background:#312e81;color:#e0e7ff;}
.cs-video-lock {background:#047857;color:white;padding:4px 8px;border-radius:8px;}
.cs-block-card[data-executing-pulse=true] {outline:2px solid var(--cs-focus-ring);animation:cs-current 1.4s ease-in-out infinite alternate;}
@keyframes cs-current { to {box-shadow:0 0 12px var(--cs-focus-ring);} }
@media (prefers-reduced-motion: reduce) { .cs-block-card[data-executing-pulse=true] {animation:none;} }
.cs-chain,.cs-stack-column,.cs-block-diagnostics,.cs-diag-item,.cs-inspector-bar,.cs-inspector-row,
.cs-inspector-row span,.cs-inspector-head,.cs-inspector-summary,.cs-stage-telemetry,.cs-stage-telemetry span,.cs-status-toast {
  min-width: 0; overflow-wrap: anywhere; word-break: break-word; white-space:normal;
}
.cs-inspector-summary { display:block; overflow:visible; }
.cs-stage-telemetry {width:max-content;justify-content:center;overflow:visible;border-radius:12px;}
.cs-stage-telemetry,.cs-stage-image-bar,.cs-stage-image-bar-group,.cs-inpaint-tool-seg {flex-wrap:wrap;}
.cs-inpaint-tool-btn[aria-pressed=true]{outline:1px solid var(--cs-focus-ring);}
.cs-stage-panel,.cs-canvas-shell,.cs-header-left,.cs-header-right,.cs-block-card {min-width:0;}
.cs-studio-root {font-variant-numeric:tabular-nums;}
.cs-stage-img {max-width:100%;}
.cs-stage-filmstrip-empty {white-space:normal;overflow-wrap:anywhere;min-width:0;}
.cs-stage-image-bar-group .cs-stage-mini-btn--text {flex:none;white-space:nowrap;}
.cs-block-title-group .cs-block-title {background:rgba(0,0,0,.25);padding:2px 5px;border-radius:5px;}
.cs-block-card .cs-w4 {text-shadow:none;}
.cs-story nav button {max-width:none;}
.cs-story .cs-floating {top:12%;}
.cs-inspector-bar {max-height:140px;overflow-y:auto;}
.cs-inspector-row {flex-wrap:wrap;}
.cs-inspector-code {max-width:100%;}
.cs-compile-ok {color:#047857;}
body[data-ds-dark-theme] .cs-compile-ok {color:#6ee7b7;}
.cs-inspector-msg {flex:1 1 160px;}
@container (min-width: 780px) and (max-width: 1019px) {
  .cs-preset-strip { grid-template-columns:repeat(auto-fit,minmax(175px,1fr)); max-height:92px;overflow-y:auto; }
  .cs-preset-strip .cs-preset-card {padding:6px 8px;}
  .cs-preset-card .cs-arch-pill {display:none;}
}
@container (max-width: 779px) {
  .cs-studio-root .cs-preset-strip {display:flex;gap:6px;overflow-x:auto;white-space:nowrap;}
  .cs-studio-root .cs-preset-strip .cs-preset-card {flex:none;padding:4px 8px;}
  .cs-studio-root .cs-preset-strip .cs-preset-card-desc,.cs-studio-root .cs-preset-strip .cs-arch-pill {display:none;}
  .cs-story nav button {padding:2px 6px;font-size:11px;}
  .cs-lessons summary {white-space:nowrap;font-size:11px;}
  .cs-lessons {padding:3px 8px;}
  .cs-stage-telemetry {gap:3px;padding:3px 7px;}
}
`;
