export const ASSETS_CSS = `
.cs-pill--gallery{color:var(--cs-ink)}
.cs-well-btn--paint{background:rgba(255,255,255,.2);border-color:rgba(255,255,255,.42);color:#fff;font-weight:600}
.cs-well-btn--paint:hover{background:rgba(255,255,255,.3)}
.cs-split-stage{position:relative;width:100%;height:100%;min-height:120px;overflow:hidden;border-radius:6px;cursor:ew-resize;user-select:none;touch-action:none}
.cs-split-layer-img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;display:block;pointer-events:none;user-select:none}
.cs-split-layer-img--b{z-index:1}
.cs-split-layer-img--a{z-index:2}
.cs-split-divider{position:absolute;top:0;bottom:0;width:2px;transform:translateX(-1px);background:rgba(255,255,255,.94);box-shadow:0 0 0 1px rgba(15,17,21,.38),0 0 10px rgba(0,0,0,.3);z-index:4;pointer-events:none}
.cs-split-handle{position:absolute;top:50%;width:32px;height:32px;transform:translate(-50%,-50%);border-radius:50%;corner-shape: round;border:1.5px solid rgba(255,255,255,.94);background:rgba(15,17,21,.8);color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:ew-resize;z-index:5;box-shadow:0 2px 12px rgba(0,0,0,.35);transition:transform 120ms ease,background 120ms ease}
.cs-split-handle:hover,.cs-split-handle:focus-visible{transform:translate(-50%,-50%) scale(1.08);background:#3b5bdb;outline:2px solid var(--cs-ring);outline-offset:2px}
.cs-split-badge{position:absolute;top:8px;z-index:4;padding:3px 9px;border-radius:999px;corner-shape: round;font-size:11px;font-weight:600;color:var(--cs-ink);background:rgba(255,255,255,.84);border:1px solid rgba(15,17,21,.14);backdrop-filter:blur(8px);pointer-events:none;max-width:44%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
body[data-ds-dark-theme] .cs-split-badge{background:rgba(24,24,28,.82);border-color:rgba(255,255,255,.16);color:#f9fafb}
.cs-split-badge--a{left:8px}
.cs-split-badge--b{right:8px}
.cs-filmstrip-item-wrap{display:inline-flex;align-items:stretch;flex-shrink:0;border-radius:8px;border:1.5px solid var(--cs-line);background:var(--cs-card);overflow:hidden;transition:border-color 120ms ease}
.cs-filmstrip-item-wrap:hover{border-color:var(--cs-edge)}
.cs-filmstrip-item-wrap .cs-filmstrip-item{border:none;border-radius:0;background:transparent}
.cs-filmstrip-item-wrap:has(.cs-filmstrip-item--active){border-color:#3b5bdb}
.cs-filmstrip-item-wrap--pinned{border-color:#3b5bdb}
.cs-filmstrip-pin{padding:0 7px;border:none;border-left:1px solid var(--cs-line);background:transparent;color:var(--cs-sub);font-size:10px;font-weight:700;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;transition:background 120ms ease,color 120ms ease}
.cs-filmstrip-pin:hover{background:rgba(59,91,219,.12);color:#2b44b8}
body[data-ds-dark-theme] .cs-filmstrip-pin:hover{background:rgba(116,143,252,.18);color:#a5b4fc}
.cs-filmstrip-pin--active,.cs-filmstrip-pin--active:hover{background:#3b5bdb;border-left-color:#3b5bdb;color:#fff}
body[data-ds-dark-theme] .cs-filmstrip-pin--active,body[data-ds-dark-theme] .cs-filmstrip-pin--active:hover{background:#4c6ef5;border-left-color:#748ffc;color:#fff}
.cs-drawer-panel.cs-gallery-drawer{width:min(740px,94vw);max-width:100%;display:flex;flex-direction:column}
.cs-drawer-icon--gallery{background:rgba(2,132,199,.14);color:#0284c7}
body[data-ds-dark-theme] .cs-drawer-icon--gallery{background:rgba(56,189,248,.18);color:#38bdf8}
.cs-gallery-head-actions{display:inline-flex;align-items:center;gap:6px}
.cs-drawer-mini-btn{width:28px;height:28px;border-radius:7px;border:1px solid var(--cs-line);background:var(--cs-card);color:var(--cs-sub);display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
.cs-drawer-mini-btn:hover{background:var(--cs-hover);color:var(--cs-ink)}
.cs-gallery-controls{display:flex;flex-direction:column;gap:8px;padding:10px 14px;border-bottom:1px solid var(--cs-line);background:var(--cs-card)}
.cs-gallery-search-wrap{position:relative;display:flex;align-items:center}
.cs-gallery-search-icon{position:absolute;left:10px;color:var(--cs-dim);pointer-events:none}
.cs-gallery-search-input{width:100%;height:32px;padding:0 10px 0 30px;border-radius:8px;border:1px solid var(--cs-line);background:var(--cs-bg);color:var(--cs-ink);font-size:12.5px;outline:none}
.cs-gallery-search-input:focus{border-color:var(--cs-ring)}
.cs-gallery-filter-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.cs-gallery-arch-pills{display:inline-flex;align-items:center;gap:4px}
.cs-gallery-chip{height:26px;padding:0 10px;border-radius:999px;corner-shape: round;border:1px solid var(--cs-line);background:var(--cs-bg);color:var(--cs-sub);font-size:11.5px;font-weight:500;display:inline-flex;align-items:center;gap:4px;cursor:pointer}
.cs-gallery-chip:hover{background:var(--cs-hover);color:var(--cs-ink)}
.cs-gallery-chip--active{background:#3b5bdb;border-color:#3b5bdb;color:#fff}
.cs-gallery-chip--star.cs-gallery-chip--active{background:#d97706;border-color:#d97706;color:#fff}
.cs-gallery-lock-seed{margin-left:auto;display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--cs-sub);cursor:pointer}
.cs-gallery-error{margin:10px 14px 0;padding:8px 10px;border-radius:8px;background:rgba(220,38,38,.12);color:#b91c1c;display:flex;align-items:center;gap:6px;font-size:12px}
body[data-ds-dark-theme] .cs-gallery-error{background:rgba(239,68,68,.2);color:#fca5a5}
.cs-gallery-body{padding:12px 14px 18px;overflow-y:auto;flex:1 1 auto}
.cs-gallery-empty{display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px;padding:40px 18px;color:var(--cs-sub)}
.cs-gallery-empty strong{font-size:13.5px;color:var(--cs-ink)}
.cs-gallery-empty p{margin:0;font-size:12px;max-width:360px;line-height:1.5}
.cs-gallery-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:12px}
.cs-gallery-card{display:flex;flex-direction:column;border-radius:10px;border:1px solid var(--cs-line);background:var(--cs-card);overflow:hidden;transition:border-color 140ms ease,box-shadow 140ms ease}
.cs-gallery-card:hover{border-color:rgba(59,91,219,.45)}
.cs-gallery-card--starred{border-color:rgba(217,119,6,.48)}
.cs-gallery-thumb-wrap{position:relative;aspect-ratio:16 / 10;background:#edf0f6;overflow:hidden}
body[data-ds-dark-theme] .cs-gallery-thumb-wrap{background:rgb(14,15,19)}
.cs-gallery-thumb-btn{width:100%;height:100%;padding:0;border:none;background:transparent;cursor:pointer;display:block}
.cs-gallery-thumb{width:100%;height:100%;object-fit:cover;display:block}
.cs-gallery-thumb-empty{width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:var(--cs-dim)}
.cs-gallery-star-btn{position:absolute;top:8px;right:8px;width:28px;height:28px;border-radius:50%;corner-shape: round;border:1px solid rgba(255,255,255,.35);background:rgba(15,17,21,.62);color:#f3f4f6;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;backdrop-filter:blur(6px)}
.cs-gallery-star-btn--on{background:#d97706;border-color:#fbbf24;color:#fff}
.cs-gallery-thumb-badges{position:absolute;left:8px;bottom:8px;display:inline-flex;align-items:center;gap:5px}
.cs-gallery-arch-badge,.cs-gallery-ref-badge{padding:2px 7px;border-radius:999px;corner-shape: round;font-size:10px;font-weight:700;display:inline-flex;align-items:center;gap:3px;backdrop-filter:blur(6px)}
.cs-gallery-arch-badge--krea2{background:rgba(15,118,110,.88);color:#fff}
.cs-gallery-arch-badge--illustrious{background:rgba(124,58,237,.88);color:#fff}
.cs-gallery-ref-badge{background:rgba(15,17,21,.72);color:#f9fafb}
.cs-gallery-card-body{display:flex;flex-direction:column;gap:6px;padding:10px 11px}
.cs-gallery-card-title-row{display:flex;align-items:center;justify-content:space-between;gap:6px}
.cs-gallery-card-title{font-size:12.5px;color:var(--cs-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-gallery-card-time{font-size:10.5px;color:var(--cs-dim);flex-shrink:0}
.cs-gallery-meta-row{display:flex;flex-wrap:wrap;align-items:center;gap:5px;font-size:11px;color:var(--cs-sub)}
.cs-gallery-prompt{margin:0;font-size:11.5px;line-height:1.45;color:var(--cs-sub);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.cs-gallery-actions{display:flex;flex-wrap:wrap;align-items:center;gap:5px;padding-top:4px}
.cs-gallery-act-btn{height:25px;padding:0 8px;border-radius:6px;border:1px solid var(--cs-line);background:var(--cs-bg);color:var(--cs-ink);font-size:11px;font-weight:500;display:inline-flex;align-items:center;gap:4px;cursor:pointer}
.cs-gallery-act-btn:hover{background:var(--cs-hover)}
.cs-gallery-act-btn--active,.cs-gallery-act-btn--active:hover{background:#3b5bdb;border-color:#3b5bdb;color:#fff}
body[data-ds-dark-theme] .cs-gallery-act-btn--active,body[data-ds-dark-theme] .cs-gallery-act-btn--active:hover{background:#4c6ef5;border-color:#748ffc;color:#fff}
.cs-gallery-act-btn--accent{border-color:rgba(234,88,12,.42);color:#c2410c}
body[data-ds-dark-theme] .cs-gallery-act-btn--accent{border-color:rgba(251,146,60,.45);color:#fdba74}
.cs-gallery-act-btn--danger{margin-left:auto;color:var(--cs-dim)}
.cs-gallery-act-btn--danger:hover{border-color:rgba(220,38,38,.45);color:#dc2626}
.cs-inpaint-backdrop{z-index:95;display:flex;align-items:center;justify-content:center;padding:14px}
.cs-inpaint-modal{width:min(860px,96vw);max-height:min(92vh,840px);display:flex;flex-direction:column;border-radius:14px;border:1px solid var(--cs-line);background:var(--cs-bg);box-shadow:0 20px 60px rgba(0,0,0,.28);overflow:hidden;user-select:none;-webkit-user-select:none}
body[data-ds-dark-theme] .cs-inpaint-modal{background:rgb(26,27,31);box-shadow:0 24px 70px rgba(0,0,0,.56)}
.cs-drawer-icon--inpaint{background:rgba(234,88,12,.14);color:#ea580c}
body[data-ds-dark-theme] .cs-drawer-icon--inpaint{background:rgba(251,146,60,.2);color:#fb923c}
.cs-inpaint-header .cs-drawer-title-group{min-width:0;flex:1 1 auto}
.cs-inpaint-head-right{display:inline-flex;align-items:center;gap:8px;flex-shrink:0}
.cs-inpaint-ratio-pill{padding:4px 10px;border-radius:999px;corner-shape: round;font-size:11.5px;font-weight:700;white-space:nowrap;flex-shrink:0}
.cs-inpaint-ratio-pill--safe{background:rgba(5,150,105,.14);color:#047857}
body[data-ds-dark-theme] .cs-inpaint-ratio-pill--safe{background:rgba(16,185,129,.2);color:#6ee7b7}
.cs-inpaint-ratio-pill--warn{background:rgba(217,119,6,.16);color:#b45309}
body[data-ds-dark-theme] .cs-inpaint-ratio-pill--warn{background:rgba(245,158,11,.24);color:#fcd34d}
.cs-inpaint-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:9px 14px;border-bottom:1px solid var(--cs-line);background:var(--cs-card)}
.cs-inpaint-tool-seg{display:inline-flex;padding:2px;border-radius:8px;background:var(--cs-bg);border:1px solid var(--cs-line)}
.cs-inpaint-tool-btn{height:26px;padding:0 10px;border-radius:6px;border:none;background:transparent;color:var(--cs-sub);font-size:12px;font-weight:600;display:inline-flex;align-items:center;gap:5px;cursor:pointer}
.cs-inpaint-tool-btn--active{background:#ea580c;color:#fff}
.cs-inpaint-size-ctrl{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--cs-sub)}
.cs-inpaint-size-ctrl input[type='range']{width:108px;accent-color:#ea580c}
.cs-inpaint-size-val{min-width:38px;font-size:11.5px;color:var(--cs-ink)}
.cs-inpaint-ops{margin-left:auto;display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px}
.cs-inpaint-op-btn{height:28px;padding:0 9px;border-radius:7px;border:1px solid var(--cs-line);background:var(--cs-bg);color:var(--cs-ink);font-size:11.5px;font-weight:500;display:inline-flex;align-items:center;gap:4px;cursor:pointer}
.cs-inpaint-op-btn:hover:not(:disabled){background:var(--cs-hover)}
.cs-inpaint-op-btn:disabled{opacity:.45;cursor:not-allowed}
.cs-inpaint-redline-notice{display:flex;align-items:center;gap:7px;padding:7px 14px;font-size:12px;font-weight:500;background:rgba(217,119,6,.12);border-bottom:1px solid rgba(217,119,6,.24);color:#92400e}
body[data-ds-dark-theme] .cs-inpaint-redline-notice{background:rgba(245,158,11,.18);border-bottom-color:rgba(251,191,36,.28);color:#fde68a}
.cs-inpaint-error{display:flex;align-items:center;gap:7px;padding:7px 14px;font-size:12px;background:rgba(220,38,38,.12);color:#b91c1c}
body[data-ds-dark-theme] .cs-inpaint-error{background:rgba(239,68,68,.2);color:#fca5a5}
.cs-inpaint-canvas-stage{position:relative;flex:1 1 auto;min-height:280px;max-height:540px;padding:14px;background:#e9edf5;display:flex;align-items:center;justify-content:center;overflow:hidden;user-select:none;-webkit-user-select:none}
body[data-ds-dark-theme] .cs-inpaint-canvas-stage{background:rgb(14,15,19)}
.cs-inpaint-canvas-stack{position:relative;max-width:100%;max-height:100%;width:auto;height:100%;border-radius:8px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,.22)}
.cs-inpaint-layer{width:100%;height:100%;display:block}
.cs-inpaint-layer--base{position:relative;z-index:1}
.cs-inpaint-layer--overlay{position:absolute;inset:0;z-index:2;cursor:crosshair;touch-action:none}
.cs-inpaint-brush-cursor{position:absolute;border-radius:50%;corner-shape: round;border:1.5px solid #ea580c;background:rgba(234,88,12,.14);transform:translate(-50%,-50%);pointer-events:none;z-index:5}
.cs-inpaint-brush-cursor--eraser{border-color:#fff;border-style:dashed;background:rgba(15,17,21,.16)}
.cs-inpaint-empty{display:flex;flex-direction:column;align-items:center;text-align:center;gap:8px;padding:28px 16px;color:var(--cs-sub);font-size:12.5px}
.cs-inpaint-empty strong{color:var(--cs-ink);font-size:14px}
.cs-inpaint-pick-cta{margin-top:6px;cursor:pointer}
.cs-inpaint-footer{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:10px 14px;border-top:1px solid var(--cs-line);background:var(--cs-card)}
.cs-inpaint-footer-meta{font-size:11px;color:var(--cs-dim)}
.cs-inpaint-footer-actions{display:inline-flex;align-items:center;gap:8px}
@container (max-width: 560px){.cs-gallery-grid{grid-template-columns:1fr}
.cs-gallery-lock-seed{margin-left:0}
.cs-inpaint-modal{width:100%;max-height:94vh}
.cs-inpaint-ops{margin-left:0}}
.cs-run-group{position:relative;display:inline-flex;align-items:center}
.cs-run-menu-dot{position:absolute;top:4px;right:4px;width:6px;height:6px;border-radius:50%;corner-shape: round;background:#f59e0b;box-shadow:0 0 0 1.5px rgba(0,0,0,.25)}
.cs-run-btn--split-idle{position:relative}
.cs-run-menu-popover{position:absolute;top:calc(100% + 6px);right:0;width:268px;padding:6px;border-radius:11px;border:1px solid var(--cs-edge);background:var(--cs-card);box-shadow:var(--dsw-elevation-modal,0 12px 32px rgba(15,23,42,.18));z-index:60;display:flex;flex-direction:column;gap:2px}
body[data-ds-dark-theme] .cs-run-menu-popover{background:rgb(30,33,42);border-color:rgba(255,255,255,.14);box-shadow:0 14px 36px rgba(0,0,0,.55)}
.cs-run-menu-section-label{padding:4px 8px 3px;font-size:10.5px;font-weight:600;color:var(--cs-dim);letter-spacing:.02em}
.cs-run-menu-item{width:100%;display:flex;align-items:flex-start;gap:9px;padding:7px 9px;border:none;border-radius:7px;background:transparent;color:var(--cs-ink);text-align:left;cursor:pointer;transition:background .12s ease}
.cs-run-menu-item:hover:not(:disabled){background:var(--cs-muted)}
.cs-run-menu-item:disabled{opacity:.45;cursor:not-allowed}
.cs-run-menu-item>.cs-ui-icon{margin-top:2px;flex-shrink:0;color:var(--cs-accent)}
.cs-run-menu-text{display:flex;flex-direction:column;gap:1px;min-width:0}
.cs-run-menu-text strong{font-size:12.5px;font-weight:600;color:var(--cs-ink)}
.cs-run-menu-text span{font-size:11px;color:var(--cs-sub);line-height:1.3}
.cs-run-menu-sep{height:1px;margin:4px 6px;background:var(--cs-line)}
.cs-header-sweep-pill{display:inline-flex;align-items:center;border-radius:999px;corner-shape: round;border:1px solid rgba(59,130,246,.38);background:rgba(59,130,246,.1);overflow:hidden;flex-shrink:0}
body[data-ds-dark-theme] .cs-header-sweep-pill{background:rgba(59,130,246,.2);border-color:rgba(96,165,250,.4)}
.cs-header-sweep-main{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border:none;background:transparent;color:var(--cs-ink);font-size:11.5px;font-weight:600;cursor:pointer}
.cs-header-sweep-stop{display:inline-flex;align-items:center;gap:4px;padding:4px 8px;border:none;border-left:1px solid rgba(59,130,246,.25);background:rgba(220,38,38,.12);color:#b91c1c;font-size:11px;font-weight:600;cursor:pointer}
body[data-ds-dark-theme] .cs-header-sweep-stop{background:rgba(239,68,68,.24);color:#fca5a5}
.cs-header-sweep-draft-pill{display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:999px;corner-shape: round;border:1px solid rgba(217,119,6,.42);background:rgba(245,158,11,.14);color:#92400e;font-size:11.5px;font-weight:600;cursor:pointer}
body[data-ds-dark-theme] .cs-header-sweep-draft-pill{background:rgba(245,158,11,.22);border-color:rgba(251,191,36,.42);color:#fde68a}
.cs-stage-sweep-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-bottom:1px solid var(--cs-line);background:rgba(59,130,246,.08);font-size:11.5px;color:var(--cs-ink);flex-wrap:wrap}
body[data-ds-dark-theme] .cs-stage-sweep-bar{background:rgba(59,130,246,.16)}
.cs-stage-sweep-bar--draft_awaiting_approval{background:rgba(245,158,11,.12)}
body[data-ds-dark-theme] .cs-stage-sweep-bar--draft_awaiting_approval{background:rgba(245,158,11,.2)}
.cs-stage-sweep-info{display:inline-flex;align-items:center;gap:6px;min-width:0;font-weight:600}
.cs-stage-sweep-actions{display:inline-flex;align-items:center;gap:6px}
.cs-stage-mini-btn--danger{color:#b91c1c;border-color:rgba(220,38,38,.35);background:rgba(220,38,38,.08)}
body[data-ds-dark-theme] .cs-stage-mini-btn--danger{color:#fca5a5;border-color:rgba(248,113,113,.4);background:rgba(239,68,68,.18)}
`;
