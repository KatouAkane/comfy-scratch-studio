export const W7_CSS = `
.cs-studio-root .cs-workshop {
  --cs-panel-bg:#FFFFFF; --cs-canvas-bg:#F4F5F7;
  margin:auto; padding:18px; width:min(1060px,95vw); max-width:95vw;
  max-height:94dvh; overflow:auto; overscroll-behavior:contain;
  color:var(--cs-text-primary); background:var(--cs-panel-bg);
  border:1px solid var(--cs-border-subtle); border-radius:16px;
  box-shadow:var(--cs-shadow-panel); font:14px/1.5 var(--dsw-font-family,system-ui);
}
body[data-ds-dark-theme] .cs-workshop { --cs-panel-bg:#1A1D24; --cs-canvas-bg:#111318; }
.cs-workshop::backdrop { background:rgba(8,12,20,.58); }
.cs-workshop,.cs-workshop *,.cs-proof-controls * { box-sizing:border-box; min-width:0; font-variant-numeric:tabular-nums; }
.cs-workshop header { justify-content:space-between; font-size:17px; }
.cs-workshop fieldset { margin:0; border:0; padding:0; }
.cs-workshop button { height:auto; white-space:normal; padding:6px 10px; }
.cs-workshop button:is(.cs-primary,[aria-pressed=true]) { background:#23499b; color:white; }
.cs-workshop :focus-visible { outline:2px solid var(--cs-focus-ring); outline-offset:1px; }
.cs-workshop :is(nav,details,output) { padding-block:10px; border-bottom:1px solid var(--cs-border-subtle); }
.cs-workshop output { display:block; overflow-wrap:anywhere; }
.cs-sheet-row,.cs-proof-controls { display:flex; align-items:center; gap:7px; flex-wrap:wrap; margin-block:8px; }
.cs-sheet-grid:not([hidden]) { display:grid; grid-template-columns:minmax(0, 2fr) minmax(0, 3fr); gap:14px; margin-top:14px; align-items:start; }
.cs-sheet-grid > :is(section,form) { background:var(--cs-canvas-bg); padding:14px; border:0; border-radius:10px; }
.cs-sheet-grid h3 { margin:0 0 10px; }
.cs-sheet-grid label { margin:6px 0; }
.cs-sheet-grid i { display:inline-block; width:38px; height:14px; margin-right:8px; }
.cs-sheet-grid img { max-width:100%; height:auto; }
.cs-sheet-drop { padding:12px; border:1px dashed var(--cs-text-secondary); border-radius:8px; }
.cs-comic-preview { border:1px solid var(--cs-border-subtle); }
.cs-comic-preview svg { display:block; width:100%; height:auto; }
.cs-comic-preview [data-bubble] { cursor:grab; touch-action:none; user-select:none; }
.cs-proof-controls { grid-column:1/-1; }
.cs-proof-controls label { flex:1 1 132px; }
.cs-gallery-thumb-wrap[data-proof] .cs-gallery-thumb { object-fit:contain; }
.cs-gallery-thumb-wrap[data-proof=grid] {
  --a:#E2E8F0; --b:#F8FAFC;
  background:conic-gradient(var(--a) 25%,var(--b) 0 50%,var(--a) 0 75%,var(--b) 0) 0 0/22px 22px;
}
body[data-ds-dark-theme] .cs-gallery-thumb-wrap[data-proof=grid] { --a:#1E222B; --b:#2A303C; }
.cs-gallery-thumb-wrap[data-proof=dark] { background:#0B0D12; }
@media (max-width:740px) {
  .cs-studio-root .cs-workshop { padding:10px; }
  .cs-sheet-grid:not([hidden]) { grid-template-columns:minmax(0,1fr); }
}
`;
