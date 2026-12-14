export const W6_CSS = `
.cs-studio-root .cs-director {
  width:min(1140px,96vw); max-width:96vw; max-height:95dvh; padding:0; margin:auto;
  background:var(--cs-surface-elevated); color:var(--cs-text-primary);
  border:1px solid var(--cs-border-subtle); border-radius:18px; box-shadow:var(--cs-shadow-panel);
  font:14px/1.5 var(--dsw-font-family,system-ui); font-variant-numeric:tabular-nums;
  overflow:auto; overscroll-behavior:contain; overflow-wrap:anywhere;
}
.cs-director::backdrop { background:rgba(8,12,20,.58); }
.cs-director * { min-width:0; max-width:100%; font-variant-numeric:tabular-nums; }
.cs-director :is(input,button) { font:inherit; color:inherit; font-variant-numeric:tabular-nums; }
.cs-director :is(button,input[type=text]) {
  border:1px solid var(--cs-border-subtle); background:var(--cs-surface-card);
  border-radius:8px; padding:6px 10px; white-space:normal; height:auto;
}
.cs-director button { cursor:pointer; }
.cs-director button:disabled { cursor:default; text-decoration:line-through; }
.cs-director button:not(:disabled):hover { border-color:var(--cs-focus-ring); }
.cs-director :focus-visible { outline:2px solid var(--cs-focus-ring); outline-offset:1px; }
.cs-director button[aria-pressed] { border-radius:999px; corner-shape: round; }
.cs-director button[aria-pressed=true], .cs-director button.cs-dir-apply { background:#23499b; color:white; }
.cs-director .cs-dir-row { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
.cs-director :is(header,nav,footer) { padding:10px 16px; }
.cs-director header strong { font-size:18px; }
.cs-director header button,.cs-director footer span { margin-right:0; margin-left:auto; }
.cs-director footer span { margin:0 auto 0 0; }
.cs-director nav,.cs-director footer { border-top:1px solid var(--cs-border-subtle); }
.cs-dir-layout { display:grid; grid-template-columns:minmax(0,1.55fr) minmax(350px,1fr); }
.cs-dir-stage { display:flex; flex-direction:column; align-items:center; justify-content:center;
  background:var(--cs-bg-canvas); gap:12px; padding:14px; }
.cs-director svg { background:#000000; touch-action:none; user-select:none; display:block; height:auto; }
.cs-dir-dial { width:min(100%,42dvh); border-radius:50%; corner-shape: round; cursor:crosshair; }
.cs-dir-tools { display:flex; flex-direction:column; gap:12px; background:var(--cs-surface-card);
  padding:16px; max-height:64dvh; overflow:auto; overscroll-behavior:contain; }
.cs-dir-tools > * { flex-shrink:0; }
.cs-dir-tools strong { display:block; margin-bottom:5px; }
.cs-dir-templates { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; }
.cs-dir-tools input:is([type=file],[type=text]) { display:block; width:100%; margin:6px 0; }
.cs-dir-row input[type=range] { flex:1; }
.cs-dir-region,.cs-dir-preview { background:var(--cs-surface-elevated); border-radius:8px; padding:10px; }
.cs-dir-region { border-left:4px solid; }
@media (max-width:850px) {
  .cs-dir-layout { grid-template-columns:minmax(0,1fr); }
  .cs-dir-tools { max-height:none; padding:12px; }
  .cs-dir-stage { padding:10px; }
  .cs-dir-dial { width:min(100%,32dvh); }
  .cs-director :is(header,nav,footer) { padding:8px; }
}
`;
