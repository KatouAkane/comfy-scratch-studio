export const BLOCKS_CSS = `
.cs-palette{display:flex;flex-direction:column;height:100%;min-height:0;padding:10px;gap:8px}
.cs-palette-head{display:flex;align-items:center;justify-content:space-between;gap:6px}
.cs-palette-title{font-size:12.5px;font-weight:700;color:var(--cs-ink)}
.cs-cat-tabs{display:flex;flex-wrap:wrap;gap:4px}
.cs-cat-tab{display:inline-flex;align-items:center;gap:4px;padding:3px 7px;font-size:11px;font-weight:500;border-radius:999px;corner-shape: round;border:1px solid var(--cs-line);background:var(--cs-lift);color:var(--cs-sub);cursor:pointer}
.cs-cat-tab:hover{color:var(--cs-ink);background:var(--cs-hover)}
.cs-cat-tab--active{background:var(--cs-ink);color:var(--cs-bg);border-color:var(--cs-ink);font-weight:600}
.cs-cat-tab--vae:not(.cs-cat-tab--active){border-color:var(--cs-mod-vae-border);color:var(--cs-mod-vae-border)}
.cs-cat-dot{width:7px;height:7px;border-radius:50%;corner-shape: round}
.cs-palette-list{display:flex;flex-direction:column;gap:6px;overflow-y:auto;flex:1 1 auto;min-height:0;padding-right:2px}
.cs-palette-tile{position:relative;display:flex;align-items:stretch;gap:8px;padding:7px 8px 7px 11px;border-radius:8px;border:1px solid var(--cs-line);background:var(--cs-lift);cursor:grab;user-select:none;transition:border-color 120ms ease,transform 120ms ease}
.cs-palette-tile:hover{border-color:var(--cs-tile-accent);transform:translateY(-1px)}
.cs-palette-tile--arch-conflict{border-style:dashed;opacity:.86}
.cs-palette-tile-bar{position:absolute;left:0;top:0;bottom:0;width:4px;border-radius:8px 0 0 8px;background:var(--cs-tile-accent)}
.cs-palette-tile-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}
.cs-palette-tile-top{display:flex;align-items:center;gap:5px}
.cs-palette-tile-glyph{display:inline-flex;color:var(--cs-tile-accent);flex-shrink:0}
.cs-palette-tile-name{font-size:12px;font-weight:600;color:var(--cs-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cs-palette-tile-sub{font-size:11px;color:var(--cs-sub);line-height:1.3}
.cs-palette-tile-meta{display:flex;align-items:center;gap:5px;margin-top:2px}
.cs-arch-mini{font-size:10px;font-weight:600;padding:1px 6px;border-radius:999px;corner-shape: round;border:1px solid var(--cs-line)}
.cs-arch-mini--krea2{background:rgba(15,118,110,.14);color:#0f766e;border-color:rgba(15,118,110,.35)}
body[data-ds-dark-theme] .cs-arch-mini--krea2{background:rgba(45,212,191,.16);color:#5eead4;border-color:rgba(45,212,191,.35)}
.cs-arch-mini--illustrious{background:rgba(190,24,93,.13);color:#be185d;border-color:rgba(190,24,93,.35)}
body[data-ds-dark-theme] .cs-arch-mini--illustrious{background:rgba(244,114,182,.16);color:#f9a8d4;border-color:rgba(244,114,182,.35)}
.cs-arch-mini--universal{color:var(--cs-sub)}
.cs-conflict-hint{font-size:10px;color:var(--cs-err);font-weight:600}
.cs-mini-warn-tag{font-size:10px;font-weight:700;padding:1px 6px;border-radius:999px;corner-shape: round;background:rgba(217,119,6,.18);color:var(--cs-state-warn);white-space:nowrap;flex-shrink:0}
.cs-palette-tile-actions{display:flex;flex-direction:column;justify-content:center;gap:4px;flex-shrink:0}
.cs-tile-action-btn{border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-ink);font-size:11px;font-weight:600;padding:2px 7px;border-radius:6px;cursor:pointer}
.cs-tile-action-btn:hover{background:var(--cs-hover);border-color:var(--cs-tile-accent)}
.cs-tile-action-btn--ghost{font-size:10px;font-weight:500;color:var(--cs-sub)}
.cs-slot-legend{position:relative;z-index:2;background:var(--cs-card);border-top:1px solid var(--cs-line);padding-top:7px;flex-shrink:0}
.cs-slot-legend-title{font-size:10.5px;font-weight:600;color:var(--cs-dim);margin-bottom:5px}
.cs-slot-legend-grid{display:flex;flex-wrap:wrap;gap:5px}
.cs-legend-chip{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;line-height:1.3;white-space:nowrap;padding:3px 8px;border-radius:999px;corner-shape: round;border:1px solid var(--cs-line);color:var(--cs-sub);background:var(--cs-lift)}
.cs-legend-chip--vae{color:#fff;background:var(--cs-mod-vae-border);border-color:var(--cs-mod-vae-border);font-weight:600}
body[data-ds-dark-theme] .cs-legend-chip--vae{background:var(--cs-mod-vae-fill)}
.cs-canvas-shell{display:flex;flex-direction:column;flex:1 1 auto;min-width:0;min-height:0;position:relative}
.cs-canvas-toolbar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;padding:6px 12px;border-bottom:1px solid var(--cs-line);background:var(--cs-lift);flex-shrink:0}
.cs-canvas-meta,.cs-canvas-controls{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.cs-canvas-stat{font-size:12px;color:var(--cs-sub);font-weight:500}
.cs-canvas-stat--warn{color:var(--cs-state-warn);font-weight:600}
.cs-canvas-sep{color:var(--cs-dim)}
.cs-toolbar-btn{border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-ink);font-size:11.5px;font-weight:500;padding:3px 9px;border-radius:6px;cursor:pointer}
.cs-toolbar-btn:hover:not(:disabled){background:var(--cs-hover)}
.cs-toolbar-btn:disabled{opacity:.45;cursor:not-allowed}
.cs-zoom-group{display:inline-flex;align-items:center;border:1px solid var(--cs-line);border-radius:6px;overflow:hidden;background:var(--cs-card)}
.cs-zoom-btn,.cs-zoom-val{border:0;background:transparent;color:var(--cs-ink);font-size:11.5px;padding:3px 7px;cursor:pointer}
.cs-zoom-btn:hover:not(:disabled),.cs-zoom-val:hover{background:var(--cs-hover)}
.cs-zoom-btn:disabled{opacity:.4;cursor:not-allowed}
.cs-canvas-surface{position:relative;flex:1 1 auto;min-height:0;overflow:auto;padding:18px 20px 68px;background-color:var(--cs-bg);background-image:radial-gradient(var(--cs-bg-dotgrid) 1.15px,transparent 1.15px);background-size:16px 16px}
.cs-canvas-surface--dragging{user-select:none;cursor:grabbing}
.cs-stack-column{display:flex;flex-direction:column;align-items:flex-start;max-width:590px}
.cs-stack-slot{position:relative;width:100%}
.cs-stack-slot--interlock{margin-top:-6px}
.cs-stack-dropzone{position:relative;height:6px;margin-top:-3px;margin-bottom:-3px;z-index:30;border-radius:6px;transition:height 110ms ease,background-color 110ms ease}
.cs-stack-dropzone--armed{height:12px;margin-top:-2px;margin-bottom:0}
.cs-stack-dropzone--snap-ok{height:30px;margin:4px 0 8px;border:2px solid #34d399;background:rgba(16,185,129,.22);opacity:.9;display:flex;align-items:center;padding:0 12px}
.cs-stack-dropzone--snap-reject{height:32px;margin:4px 0 8px;border:2px dashed var(--cs-state-error-soft);background:rgba(239,68,68,.16);display:flex;align-items:center;padding:0 12px}
.cs-snap-ghost{font-size:12px;font-weight:700;color:var(--cs-ok)}
.cs-snap-reject-bar{font-size:11.5px;font-weight:600;color:var(--cs-err)}
.cs-block-card{--cs-block-accent:var(--cs-ok-model);--cs-block-surface-tint:color-mix(in oklch,var(--cs-block-base) 88%,var(--cs-block-accent) 12%);position:relative;width:100%;padding-left:16px;padding-right:12px;color:var(--cs-ink);transition:transform 120ms cubic-bezier(.2,.9,.3,1),opacity 120ms ease}
.cs-block-card--cat-preset_hat{--cs-block-accent:var(--cs-ok-hat)}.cs-block-card--cat-model{--cs-block-accent:var(--cs-ok-model)}.cs-block-card--cat-lora{--cs-block-accent:var(--cs-ok-lora)}.cs-block-card--cat-conditioning{--cs-block-accent:var(--cs-ok-cond)}.cs-block-card--cat-sampler{--cs-block-accent:var(--cs-ok-sampler)}.cs-block-card--cat-vae{--cs-block-accent:var(--cs-ok-vae)}.cs-block-card--cat-image_io{--cs-block-accent:var(--cs-ok-image)}
body:not([data-ds-dark-theme]) .cs-block-svg-frame>path:first-child{fill:var(--cs-block-surface-tint)}
.cs-block-card--highlighted{animation:cs-snap-pop 160ms cubic-bezier(.2,.9,.3,1)}
.cs-block-card--dragging{opacity:.48}
.cs-block-card--disabled{opacity:.52;filter:saturate(.4)}
.cs-block-svg-frame{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;filter:drop-shadow(0 1px 2px rgba(15,23,42,.08))}
body[data-ds-dark-theme] .cs-block-svg-frame{filter:drop-shadow(0 2px 6px rgba(0,0,0,.28))}
:is(.cs-block-card--selected,.cs-block-card--running) .cs-block-svg-frame{filter:drop-shadow(0 0 7px color-mix(in oklch,var(--cs-block-accent) 40%,transparent))}
.cs-block-accent-rail{position:absolute;left:2px;top:9px;bottom:9px;width:3px;border-radius:999px;corner-shape: round;background:var(--cs-block-accent);z-index:3;pointer-events:none}
.cs-block-inner{position:relative;z-index:2;display:flex;flex-direction:column;gap:7px}
.cs-block-header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:5px 8px;cursor:grab;user-select:none}
.cs-block-card--collapsed .cs-block-header{min-height:26px;gap:4px 8px}
.cs-block-card--collapsed .cs-arch-pill{display:none}
.cs-block-card--hat .cs-block-header{cursor:default}
.cs-block-title-group{display:inline-flex;align-items:center;gap:6px;min-width:0}
.cs-block-grip{font-size:13px;color:var(--cs-dim);letter-spacing:-1px}
.cs-block-glyph-badge{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:5px;background:color-mix(in oklch,var(--cs-block-accent) 18%,transparent);color:var(--cs-block-accent);border:1px solid color-mix(in oklch,var(--cs-block-accent) 34%,transparent);flex-shrink:0}
.cs-block-title{font-size:12.5px;font-weight:600;color:var(--cs-ink)}
.cs-block-plain-hint{font-weight:400;font-size:11px;color:var(--cs-sub);margin-left:3px}
.cs-block-header-right{display:inline-flex;align-items:center;flex-wrap:wrap;gap:4px}
.cs-block-actions{display:inline-flex;align-items:center;flex-wrap:nowrap;flex-shrink:0;gap:3px}
.cs-block-badge{font-size:10.5px;font-weight:700;padding:2px 7px;border-radius:999px;corner-shape: round;white-space:nowrap}
.cs-block-badge--vae-lock,.cs-block-badge--safe-tag{background:rgba(4,120,87,.14);border:1px solid rgba(4,120,87,.42);color:#065f46}
body[data-ds-dark-theme] :is(.cs-block-badge--vae-lock,.cs-block-badge--safe-tag){background:rgba(16,185,129,.18);border-color:rgba(52,211,153,.45);color:#a7f3d0}
.cs-block-badge--cfg-lock{background:var(--cs-card);border:1px solid var(--cs-line);color:var(--cs-sub)}
.cs-block-badge--warn{background:#fef3c7;color:#92400e;border:1px solid #f59e0b}
.cs-block-badge--error{background:#fee2e2;color:#991b1b;border:1px solid #ef4444}
.cs-arch-pill{height:18px;padding:0 7px;border-radius:999px;corner-shape: round;font-size:10.5px;font-weight:700;display:inline-flex;align-items:center;white-space:nowrap}
.cs-arch-pill--krea2{background:rgba(15,118,110,.88);color:#fef3c7;border:1px solid rgba(251,191,36,.55)}
.cs-arch-pill--illustrious{background:rgba(79,70,229,.88);color:#fce7f3;border:1px solid rgba(244,114,182,.65)}
.cs-arch-pill--universal{background:var(--cs-card);color:var(--cs-sub);border:1px solid var(--cs-line)}
.cs-icon-mini{width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;border-radius:5px;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-sub);font-size:11px;cursor:pointer}
.cs-icon-mini:hover{background:var(--cs-hover);color:var(--cs-ink)}
.cs-block-body{display:flex;flex-direction:column;gap:7px}
.cs-sockets-row{display:flex;flex-wrap:wrap;gap:6px}
.cs-typed-socket{position:relative;min-height:26px;padding:3px 9px;border-radius:6px;background:var(--cs-block-input-bg);border:1px solid var(--cs-block-input-border);display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--cs-ink)}
.cs-typed-socket--vae{background:rgba(4,120,87,.14);border:1.5px solid var(--cs-ok-vae);color:#065f46}
body[data-ds-dark-theme] .cs-typed-socket--vae{background:rgba(16,185,129,.18);color:#a7f3d0}
.cs-typed-socket--snap-ok{border:2px solid #34d399;background:rgba(16,185,129,.22)}
.cs-typed-socket--snap-reject{border:2px dashed var(--cs-state-error-soft);background:rgba(220,38,38,.18)}
.cs-socket-glyph{display:inline-flex;color:var(--cs-block-accent);flex-shrink:0}
.cs-socket-glyph--vae{color:var(--cs-ok-vae)}
.cs-socket-label{font-weight:600}
.cs-socket-chip{padding:1px 7px;border-radius:999px;corner-shape: round;background:var(--cs-card);border:1px solid var(--cs-line);color:var(--cs-ink);font-size:11px;font-weight:600}
.cs-socket-placeholder{font-size:11px;opacity:.72;font-style:italic}
.cs-outputs-row{display:flex;justify-content:flex-end;flex-wrap:wrap;gap:5px}
.cs-output-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;corner-shape: round;font-size:10.5px;font-weight:600;background:var(--cs-card);border:1px solid var(--cs-line);color:var(--cs-sub)}
.cs-output-pill--vae{background:rgba(4,120,87,.16);border-color:var(--cs-ok-vae);color:#065f46}
body[data-ds-dark-theme] .cs-output-pill--vae{color:#a7f3d0}
.cs-ctrl-grid,.cs-ctrl-stack{display:flex;flex-direction:column;gap:6px}
.cs-ctrl-row{display:flex;align-items:flex-end;gap:8px}.cs-ctrl-row--wrap{flex-wrap:wrap}
.cs-tier-inline-group{display:flex;flex-wrap:wrap;gap:5px}
.cs-ctrl-label{display:flex;flex-direction:column;gap:3px;font-size:11px;font-weight:600;color:var(--cs-sub)}
.cs-ctrl-label--grow,.cs-ctrl-label--full{flex:1 1 180px}.cs-ctrl-label--compact{flex:0 1 118px}
.cs-well-input,.cs-well-textarea,.cs-well-select{width:100%;border-radius:6px;border:1px solid var(--cs-block-input-border);background:var(--cs-block-input-bg);color:var(--cs-ink);font-size:12px;padding:5px 8px;font-family:inherit}
.cs-well-input--warn{border-color:var(--cs-state-warn) !important;box-shadow:0 0 0 1px var(--cs-state-warn)}
.cs-range-hint{font-size:10px;color:var(--cs-dim);padding:0 4px;border-radius:4px;background:var(--cs-card)}
.cs-range-hint--warn{color:#92400e;background:#fef3c7;font-weight:700}
body[data-ds-dark-theme] .cs-range-hint--warn{color:#fde68a;background:rgba(217,119,6,.28)}
.cs-well-input:disabled{opacity:.68;cursor:not-allowed}.cs-well-textarea{resize:vertical;min-height:56px;line-height:1.45}
.cs-well-range{width:100%;accent-color:var(--cs-accent);cursor:pointer}
.cs-well-btn{border-radius:6px;border:1px solid var(--cs-edge);background:var(--cs-card);color:var(--cs-ink);font-size:11.5px;font-weight:600;padding:4px 9px;cursor:pointer;white-space:nowrap}
.cs-well-btn:hover{background:var(--cs-hover)}
.cs-well-btn--active{background:var(--cs-accent);color:#fff;border-color:var(--cs-accent)}
.cs-well-check{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--cs-sub);cursor:pointer}
.cs-times-x{font-weight:700;padding-bottom:6px;opacity:.85}
.cs-kv-line{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 8px;border-radius:6px;background:var(--cs-block-input-bg);border:1px solid var(--cs-line);font-size:11.5px}
.cs-kv-key{font-weight:600;color:var(--cs-sub)}
.cs-kv-code{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11px;color:var(--cs-ink);overflow:hidden;text-overflow:ellipsis}
.cs-kv-code--vae{color:var(--cs-ok);font-weight:600}
.cs-vae-lock-strip{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 9px;border-radius:6px;background:rgba(4,120,87,.1);border:1px solid rgba(4,120,87,.32);font-size:11.5px;color:var(--cs-ink)}
.cs-vae-metric{padding:1px 6px;border-radius:4px;background:var(--cs-card);border:1px solid var(--cs-line)}
.cs-vae-note{font-size:11px;color:var(--cs-ok)}
.cs-inline-note{font-size:11px;color:var(--cs-sub);background:var(--cs-block-input-bg);border:1px solid var(--cs-line);padding:4px 8px;border-radius:5px}
.cs-tag-editor{display:flex;flex-direction:column;gap:5px;padding:7px 8px;border-radius:7px;background:var(--cs-block-input-bg);border:1px solid var(--cs-block-input-border)}
.cs-tag-list{display:flex;flex-wrap:wrap;align-items:center;gap:5px}
.cs-tag-chip{display:inline-flex;align-items:center;border-radius:999px;corner-shape: round;background:var(--cs-card);border:1px solid var(--cs-edge);overflow:hidden}
.cs-tag-chip--weighted{background:rgba(217,119,6,.16);border-color:var(--cs-state-warn)}
.cs-tag-chip-btn{border:0;background:transparent;color:var(--cs-ink);font-size:11.5px;font-weight:500;padding:2px 7px;cursor:pointer}
.cs-tag-chip-remove{border:0;border-left:1px solid var(--cs-line);background:transparent;color:var(--cs-sub);font-size:12px;padding:2px 6px;cursor:pointer}
.cs-tag-input{flex:1 1 130px;min-width:110px;border:0;background:transparent;color:var(--cs-ink);font-size:12px;padding:2px 4px;outline:none}
.cs-tag-hint{font-size:10.5px;color:var(--cs-sub)}
.cs-block-diagnostics{display:flex;flex-direction:column;gap:4px}
.cs-diag-item{border-radius:6px;padding:6px 8px;font-size:11.5px;line-height:1.4}
.cs-diag-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.cs-diag-inline-fix-btn{border:0;border-radius:6px;padding:3px 9px;background:#b91c1c;color:#fff;font-size:11px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
.cs-diag-item--block{background:#fee2e2;color:#7f1d1d;border:1px solid #ef4444}
.cs-diag-item--warn{background:#fef3c7;color:#78350f;border:1px solid #f59e0b}
.cs-diag-item--info{background:var(--cs-card);color:var(--cs-ink);border:1px solid var(--cs-line)}
.cs-diag-fix{margin-top:2px;font-size:11px;opacity:.9}
.cs-reject-bubble{position:relative;display:flex;align-items:center;gap:6px;padding:7px 10px;border-radius:8px;background:#991b1b;color:#fff;border:1.5px solid #fca5a5;font-size:12px;font-weight:600;box-shadow:0 8px 20px rgba(153,27,27,.36);z-index:40}
.cs-reject-bubble--socket{position:absolute;top:calc(100% + 6px);left:0;min-width:240px;max-width:380px}
@keyframes cs-snap-pop{0%{transform:translateY(-4px) scale(.99)}
100%{transform:translateY(0) scale(1)}}
@keyframes cs-reject-shake{0%{transform:translateX(0)}
25%{transform:translateX(-4px)}
50%{transform:translateX(4px)}
75%{transform:translateX(-3px)}
100%{transform:translateX(0)}}
.cs-anim-shake{animation:cs-reject-shake 180ms ease-in-out}
.cs-detached-tray{margin-top:22px;padding:12px;max-width:590px;border-radius:10px;border:1px dashed var(--cs-edge);background:var(--cs-card)}
.cs-detached-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px 10px;margin-bottom:8px}
.cs-detached-title{font-size:12px;font-weight:700;color:var(--cs-ink)}
.cs-detached-hint,.cs-detached-empty{font-size:11.5px;color:var(--cs-sub)}
.cs-detached-grid{display:flex;flex-direction:column;gap:10px}
.cs-undo-toast,.cs-status-toast{position:sticky;bottom:10px;margin:12px auto 0;width:fit-content;max-width:calc(100% - 20px);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 10px;padding:8px 12px;border-radius:12px;background:var(--cs-lift);color:var(--cs-ink);border:1px solid var(--cs-edge);box-shadow:var(--cs-shadow);font-size:12px;line-height:1.4;font-weight:500;z-index:50}
.cs-undo-toast>span,.cs-status-toast>span{flex:1 1 180px;min-width:0;overflow-wrap: anywhere}
.cs-undo-toast-btn{border:0;border-radius:8px;padding:3px 10px;background:var(--cs-accent);color:#fff;font-size:11.5px;font-weight:600;white-space:nowrap;flex-shrink:0;cursor:pointer}
.cs-undo-toast-close{border:0;border-radius:6px;width:22px;height:22px;padding:0;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;background:transparent;color:var(--cs-sub);font-size:14px;cursor:pointer}
.cs-inspector-bar{border-top:1px solid var(--cs-line);background:var(--cs-lift);padding:6px 12px;flex-shrink:0}
.cs-inspector-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.cs-inspector-toggle{border:0;background:transparent;color:var(--cs-ink);display:inline-flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;min-width:0;text-align:left}
.cs-compile-ok{color:var(--cs-ok);font-weight:700;white-space:nowrap}
.cs-compile-block{color:var(--cs-err);font-weight:700;white-space:nowrap}
.cs-inspector-summary{color:var(--cs-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cs-fix-btn{border:0;border-radius:6px;padding:4px 10px;background:var(--cs-err);color:#fff;font-size:11.5px;font-weight:600;cursor:pointer;white-space:nowrap}
.cs-inspector-list{display:flex;flex-direction:column;gap:4px;margin-top:6px;max-height:110px;overflow-y:auto}
.cs-inspector-row{display:flex;align-items:baseline;gap:8px;padding:4px 8px;border-radius:6px;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-ink);font-size:11.5px;text-align:left;cursor:pointer}
.cs-inspector-row--block{border-color:var(--cs-err)}
.cs-inspector-row--warn{border-color:var(--cs-state-warn)}
.cs-inspector-code{font-size:10.5px;font-weight:700;white-space:nowrap}
.cs-inspector-msg{color:var(--cs-sub)}
.cs-drag-ghost{position:fixed;z-index:9999;pointer-events:none;display:inline-flex;align-items:center;gap:7px;padding:7px 12px;border-radius:8px;background:var(--cs-ghost-accent,#3b5bdb);color:#fff;font-size:12px;font-weight:700;box-shadow:0 10px 26px rgba(15,23,42,.34);border:1.5px solid rgba(255,255,255,.45);opacity:.94}
.cs-drag-ghost--ok{border-color:#6ee7b7}
.cs-drag-ghost--reject{border:2px dashed #fca5a5;background:#b91c1c}
.cs-drag-ghost-tag{padding:1px 6px;border-radius:999px;corner-shape: round;background:rgba(0,0,0,.3);font-size:10.5px}
.cs-icon-head-btn--active{background:var(--cs-accent);color:#fff;border-color:transparent}
`;
