export const DRAWERS_CSS = `
.cs-drawer-backdrop,.cs-train-drawer-backdrop,.cs-lora-drawer-backdrop,.cs-lora-ticket-overlay{position:absolute;inset:0;z-index:46;display:flex;justify-content:flex-end;background:#10182b80;backdrop-filter:blur(3px)}
.cs-drawer-panel,.cs-train-drawer,.cs-lora-drawer,.cs-lora-ticket-card{--edge:1px solid var(--cs-line);--tile:var(--cs-card);--raised:var(--cs-lift);--ink:var(--cs-ink);--sub:var(--cs-sub);--action:#284eb4;--good:#086249;--risk:#843a0c;--bad:#a31c2a;position:relative;display:flex;flex-direction:column;width:min(650px,100%);height:100%;overflow:hidden;color:var(--ink);background:var(--cs-bg);box-shadow:var(--cs-shadow);border-left:var(--edge);font-size:12px;line-height:1.5;overflow-wrap: anywhere;container-type:inline-size}
body[data-ds-dark-theme] :is(.cs-drawer-panel,.cs-train-drawer,.cs-lora-drawer,.cs-lora-ticket-card){--action:#2446a0;--good:#8eeaca;--risk:#ffda91;--bad:#ffaeb6}
:where(.cs-drawer-panel,.cs-train-drawer,.cs-lora-drawer,.cs-lora-ticket-card) *{min-width:0}
:where(.cs-drawer-panel,.cs-train-drawer,.cs-lora-drawer,.cs-lora-ticket-card) :where(h2,h3,h4,p){margin:0}
:where(.cs-drawer-panel,.cs-train-drawer,.cs-lora-drawer,.cs-lora-ticket-card) :where(button,textarea,select,input:not([type=checkbox],[type=radio],[type=range],[type=file])){max-width:100%;border:var(--edge);padding:5px 8px;border-radius:7px;background:var(--raised);color:var(--ink);font:inherit}
:where(.cs-drawer-panel,.cs-train-drawer,.cs-lora-drawer,.cs-lora-ticket-card) :where(button,summary){cursor:pointer;font-weight:600}
:where(.cs-drawer-panel,.cs-train-drawer,.cs-lora-drawer,.cs-lora-ticket-card) :where(button:hover:not(:disabled)){box-shadow:inset 0 0 0 1px var(--cs-ring)}
:is(.cs-drawer-panel,.cs-train-drawer,.cs-lora-drawer) button:disabled{opacity:.62;cursor:not-allowed}
.cs-train-yaml-summary,.cs-drawer-header,.cs-train-drawer-head,.cs-lora-drawer-head,.cs-train-footer,.cs-lora-ticket-head,.cs-sweep-results-head,.cs-env-pack-top,.cs-train-curation-bar,.cs-train-progress-head,.cs-train-cost-line,.cs-lora-card-top,.cs-lora-progress-head,.cs-env-ticket-head,.cs-env-distro-head,.cs-env-prog-head,.cs-env-disk-label,.cs-train-img-meta-row,.cs-lora-section-head,.cs-sweep-cell-head,.cs-train-log-head,.cs-wf-finding-head,.cs-wf-paste-foot,.cs-wf-hero-top{display:flex;align-items:center;justify-content:space-between;gap:6px}
.cs-drawer-header,.cs-train-drawer-head,.cs-lora-drawer-head,.cs-train-footer,.cs-drawer-tabs,.cs-sweep-tabs,.cs-train-stepper,.cs-lora-search-section{flex:none;padding:10px 12px;background:var(--tile);border-bottom:var(--edge)}
.cs-drawer-title,.cs-train-head-title,.cs-lora-head-title,.cs-wf-hero-title,.cs-sweep-results-title-row,.cs-train-progress-title,.cs-lora-ticket-title{display:flex;align-items:center;gap:6px;font-size:14px;font-weight:700}
.cs-drawer-body,.cs-train-body,.cs-lora-body-scroll{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding:12px}
.cs-drawer-body>*,.cs-train-body>*,.cs-lora-body-scroll>*{flex-shrink:0}
.cs-env-route,.cs-drawer-tabs,.cs-sweep-tabs,.cs-lora-filter-row,.cs-train-import-actions,.cs-env-subchips,.cs-env-quick-bar,.cs-env-vol-pills,.cs-env-cat-bar,.cs-lora-probe-pills,.cs-train-arch-seg,.cs-sweep-inline-row,.cs-sweep-actions-bar,.cs-lora-ticket-actions,.cs-sweep-pill-row,.cs-sweep-template-row,.cs-env-pack-tags,.cs-sweep-cell-ops,.cs-wf-drop-actions,.cs-train-local-actions,.cs-train-chip-row,.cs-lora-badges-row,.cs-lora-trigger-chips,.cs-lora-action-row,.cs-lora-installed-row,.cs-wf-meta-strip,.cs-sweep-approval-actions,.cs-train-telemetry-chips,.cs-sweep-exec-options,.cs-lora-proxy-alert-actions,.cs-train-hyper-row,.cs-train-config-row,.cs-env-pack-meta,.cs-env-scan-bar,.cs-train-head-title-row,.cs-lora-head-title-row,.cs-env-mode-row,.cs-sweep-legend-items,.cs-sweep-poster-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.cs-drawer-tabs,.cs-sweep-tabs{padding-block:6px;max-height:28%;overflow:auto}
.cs-lora-search-row,.cs-lora-ticket-preview,.cs-lora-filter-group,.cs-lora-scope-group,.cs-lora-local-row,.cs-train-inline-input-row,.cs-train-folder-row,.cs-env-pack-check,.cs-lora-ticket-weight,.cs-train-yaml-toolbar,.cs-sweep-axis-row,.cs-sweep-sub-row,.cs-train-hw-row,.cs-lora-proxy-alert,.cs-wf-drop-main{display:flex;align-items:center;gap:6px}
.cs-train-stage,.cs-wf-report,.cs-wf-findings-list,.cs-lora-card-list,.cs-lora-probe-section,.cs-env-section,.cs-env-pack-grid,.cs-env-ticket-grid,.cs-env-stage-list,.cs-sweep-form-grid,.cs-sweep-body,.cs-sweep-results-section,.cs-lora-body-scroll,.cs-train-local-body,.cs-lora-local-list,.cs-train-hyper-group,.cs-train-field-group,.cs-sweep-field,.cs-env-import form,.cs-lora-search-section,.cs-wf-drawer .cs-drawer-body{display:flex;flex-direction:column;gap:8px}
.cs-train-config-card,.cs-train-img-card,.cs-env-mode-card,.cs-env-action-box,.cs-env-distro-card,.cs-env-info-banner,.cs-env-pack-card,.cs-env-ticket-card,.cs-env-progress-card,.cs-lora-card,.cs-wf-hero,.cs-wf-finding-card,.cs-wf-extract-card,.cs-train-metric-cell,.cs-train-cloud-panel,.cs-train-progress-card,.cs-train-artifact-card,.cs-train-yaml-details,.cs-train-local-details,.cs-sweep-axis-box,.cs-sweep-config-card,.cs-sweep-cell,.cs-sweep-approval-card,.cs-sweep-poster-card,.cs-lora-ticket-cell,.cs-lora-ticket-path-box,.cs-lora-ticket-mount-opts,.cs-wf-paste-box{padding:9px;background:var(--tile);border:var(--edge);border-radius:9px;display:flex;flex-direction:column;gap:6px}
.cs-train-text-input,.cs-lora-search-input,.cs-lora-local-meta,.cs-train-field-group--grow,.cs-lora-ticket-weight input,.cs-train-cost-line>:first-child,.cs-sweep-input,.cs-sweep-field--grow,.cs-lora-card-info,.cs-lora-ticket-grid,.cs-env-scan-bar .cs-env-input{flex:1}
.cs-lora-chip-btn,.cs-train-count-pill,.cs-env-chip,.cs-env-badge,.cs-env-style-tag,.cs-env-fit,.cs-env-dedupe-tag,.cs-lora-probe-pill,.cs-lora-trigger-chip,.cs-lora-size-chip,.cs-lora-arch-badge,.cs-lora-arch-mini,.cs-lora-installed-badge,.cs-lora-mounted-tag,.cs-train-risk-pill,.cs-train-status-pill,.cs-train-cloud-pill,.cs-train-lock-pill,.cs-lora-safe-pill,.cs-lora-lock-pill,.cs-wf-format-pill,.cs-wf-gguf-pill,.cs-wf-sev-badge,.cs-sweep-legend-chip,.cs-sweep-status-pill,.cs-sweep-choice-pill,.cs-train-telemetry-chips span{display:inline-flex;align-items:center;gap:4px;border:var(--edge);background:var(--raised);padding:2px 7px;border-radius:999px;corner-shape: round;font-size:11px;font-weight:600}
.cs-sweep-primary-btn,.cs-sweep-tab--active,.cs-sweep-cell-btn--active,.cs-sweep-choice-pill--active,.cs-train-step-btn--active,.cs-train-chip-btn--active,.cs-drawer-tab--active,.cs-env-cat-pill--active,.cs-env-mode-btn--active,.cs-pill--vol-active,.cs-train-arch-btn--krea2,.cs-lora-search-btn,.cs-lora-chip-btn--active,.cs-lora-confirm-open-btn,.cs-train-primary-btn,.cs-wf-apply-btn,.cs-env-use-btn{background:var(--action);color:white;border-color:transparent}
.cs-train-arch-btn--illustrious{background:#a31c56;color:white}
.cs-train-verify-btn,.cs-lora-ticket-submit,.cs-lora-mount-btn,.cs-lora-chip-btn--domestic-active,.cs-sweep-cell-btn--apply{background:#09634e;color:white}
.cs-train-primary-btn--danger,.cs-sweep-danger-btn{background:#a31c2a;color:white}
.cs-train-lock-banner,.cs-train-unconfirmed-banner,.cs-drawer-alert--error,.cs-train-error-bar,.cs-lora-error-banner,.cs-wf-diff-line,.cs-lora-proxy-alert,.cs-train-risk-alert,.cs-train-risk-ack-check,.cs-lora-ticket-incompat-warn,.cs-sweep-alert,.cs-sweep-shield-line,.cs-env-warn-inline,.cs-env-tip-inline{padding:8px;border-inline-start:3px solid currentColor;background:var(--tile);font-weight:600;margin-block:4px}
.cs-wf-sev--opt .cs-wf-sev-badge,.cs-lora-installed-badge,.cs-lora-probe-pill--ok,.cs-lora-probe-pill--cn,.cs-env-stage--completed,.cs-env-chip--ok,.cs-env-ok-text,.cs-env-badge--attached,.cs-env-fit--smooth_fit,.cs-train-safe-badge,.cs-train-count--ideal,.cs-train-cloud-pill,.cs-train-status-pill--completed,.cs-train-verified-tag,.cs-lora-text-ok,.cs-lora-safe-pill,.cs-train-rec-tag,.cs-train-metric-cell--cost,.cs-sweep-alert--ok,.cs-sweep-cell-badge--succeeded,.cs-sweep-status-pill--completed,.cs-wf-diff-line--after{color:var(--good)}
.cs-env-warn-inline,.cs-env-fit--swap_warning,.cs-env-fit--blackwell_exclusive,.cs-lora-probe-pill--fail,.cs-lora-proxy-alert,.cs-lora-arch-badge--mismatch,.cs-lora-ticket-incompat-warn,.cs-train-quality-warn,.cs-train-status-pill--cancelling,.cs-train-lock-banner,.cs-train-count--warn,.cs-train-risk-pill--elevated,.cs-train-risk-alert--elevated,.cs-sweep-alert--warn,.cs-sweep-shield-line,.cs-train-superseded-note,.cs-lora-lock-pill,.cs-train-lock-pill,.cs-wf-sev--compat .cs-wf-sev-badge{color:var(--risk)}
.cs-lora-error-banner,.cs-lora-inline-err,.cs-lora-text-err,.cs-lora-arch-badge--incompat,.cs-train-error-bar,.cs-train-status-pill--failed,.cs-train-unconfirmed-banner,.cs-train-risk-alert--critical,.cs-train-risk-ack-check,.cs-train-risk-pill--critical,.cs-train-mini-btn--danger,.cs-sweep-alert--block,.cs-sweep-over-limit,.cs-sweep-status-pill--failed,.cs-sweep-status-pill--partial_stopped,.cs-drawer-alert--error,.cs-env-stage--failed,.cs-wf-diff-line--before,.cs-wf-sev--redline .cs-wf-sev-badge,.cs-wf-sev--security .cs-wf-sev-badge{color:var(--bad)}
.cs-train-caption-input,.cs-env-input,.cs-wf-paste-textarea{width:100%}
.cs-train-yaml-pre,.cs-train-log-box,.cs-env-log-pre,.cs-wf-extract-prompt{max-height:180px;overflow:auto;white-space:pre-wrap;background:var(--cs-muted);padding:8px}
.cs-env-empty,.cs-train-artifact-path,.cs-lora-installed-path,.cs-env-mode-btn span,.cs-train-provider-btn span,.cs-train-metric-label,.cs-lora-ticket-label,.cs-train-crop-hint,.cs-lora-head-sub,.cs-train-head-sub,.cs-sweep-hint,.cs-sweep-label,.cs-env-pack-desc,.cs-wf-drop-copy span,.cs-train-field-label{display:block;font-size:11px;color:var(--sub)}
.cs-env-mode-btn--active span{color:inherit}
.cs-lora-progress-track,.cs-train-meter-track,.cs-train-progress-track,.cs-env-prog-bar{height:7px;background:var(--cs-line);border-radius:4px;overflow:hidden}
.cs-lora-progress-fill,.cs-train-meter-fill,.cs-train-progress-fill,.cs-env-prog-fill{height:100%;background:#3462ca}
.cs-train-meter-fill--danger,.cs-train-progress-fill--err{background:#b91c1c}
.cs-train-meter-fill--warn{background:#b45309}
.cs-train-progress-fill--done{background:#047857}
.cs-lora-drawer{width:min(560px,100%)}
.cs-env-drawer{width:min(640px,100%)}
.cs-train-source-btn--ai{border-color:#087ca5}
.cs-train-source-btn--synth{border-color:#8952c0}
.cs-train-step-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-lora-card{flex-direction:row;align-items:start;gap:10px}
.cs-lora-card-info,.cs-lora-local-meta,.cs-lora-ticket-triggers,.cs-lora-results-section,.cs-lora-local-section,.cs-lora-triggers-row,.cs-train-caption-box,.cs-env-disk-box{display:flex;flex-direction:column;gap:5px}
.cs-lora-card-title,.cs-lora-card-desc{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.cs-lora-card-title{font-size:14px}
.cs-lora-size-chip,.cs-lora-ticket-submit,.cs-drawer-close{flex:none}
.cs-lora-cover,.cs-train-img-thumb-wrap,.cs-sweep-cell-media{position:relative;display:grid;place-items:center;overflow:hidden;background:#1e293b;color:white;border-radius:7px}
.cs-lora-cover{width:104px;aspect-ratio:3/4;flex:none;background:linear-gradient(145deg,#17428a,#602594)}
.cs-lora-cover--illustrious{background:linear-gradient(145deg,#94215d,#39255f)}
.cs-lora-cover-img,.cs-train-img-thumb,.cs-sweep-cell-img,.cs-sweep-cell-thumb-btn{width:100%;height:100%;object-fit:cover;display:block;border:0;padding:0}
.cs-lora-source-tag,.cs-lora-ext-tag,.cs-train-src-pill,.cs-train-res-pill{position:absolute;inset:auto auto 5px 5px;max-width:calc(100% - 10px);padding:1px 5px;border-radius:4px;font-size:10px;background:#0f172aeb;color:white;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
.cs-lora-source-tag,.cs-train-src-pill{top:5px;bottom:auto}
.cs-lora-source-tag--cn,.cs-lora-ext-tag{background:#075543}
.cs-lora-cover-fallback,.cs-train-img-fallback,.cs-lora-empty,.cs-train-empty-box,.cs-train-grid-empty,.cs-sweep-cell-placeholder{display:grid;place-items:center;padding:10px;text-align:center;gap:4px}
.cs-lora-cover-glyph{font-size:22px}
.cs-lora-probe-dot{width:7px;height:7px;background:currentColor;border-radius:50%;corner-shape: round}
.cs-lora-ticket-overlay{z-index:60;align-items:center;justify-content:center;background:#0f172aae;padding:10px}
.cs-lora-ticket-card{width:min(490px,100%);height:auto;max-height:100%;overflow:auto;gap:10px;padding:14px;border-radius:12px}
.cs-lora-ticket-card>*{flex-shrink:0}
.cs-lora-ticket-actions,.cs-sweep-actions-bar{justify-content:flex-end}
.cs-train-metrics-grid,.cs-train-provider-grid,.cs-lora-ticket-grid,.cs-env-report-grid,.cs-train-stepper,.cs-train-grid,.cs-sweep-matrix{display:grid;gap:8px;grid-template-columns:repeat(2,minmax(0,1fr))}
.cs-train-stepper{grid-template-columns:repeat(3,minmax(0,1fr))}
.cs-train-step-btn,.cs-train-include-check,.cs-train-img-meta-right,.cs-train-artifact-head,.cs-train-local-summary,.cs-env-stage,.cs-sweep-checkbox-label,.cs-lora-ticket-check,.cs-train-risk-ack-check{display:flex;align-items:center;gap:5px}
.cs-train-step-btn{justify-content:center}
.cs-train-step-num,.cs-train-metric-val,.cs-train-cost-line--total,.cs-train-arch-mini,.cs-wf-extract-label,.cs-wf-diff-tag,.cs-env-stage--running{font-weight:700}
.cs-train-grid{grid-template-columns:repeat(auto-fill,minmax(min(100%,176px),1fr))}
.cs-train-img-thumb-wrap{width:100%;aspect-ratio:4/3}
.cs-train-img-card--excluded{border-style:dashed}
.cs-train-img-card--excluded img{opacity:.5}
.cs-train-dropzone,.cs-wf-dropzone{border:1px dashed var(--cs-edge);border-radius:8px;padding:10px}
.cs-train-img-card--included,.cs-train-cloud-panel--selected,.cs-env-pack-card--installed,.cs-wf-hero--clean{border-color:var(--good)}
.cs-train-dropzone--over,.cs-wf-dropzone--over,.cs-train-provider-btn--active,.cs-env-pack-card--selected,.cs-sweep-cell--running,.cs-wf-finding-card:focus-within{outline:2px solid var(--cs-ring);outline-offset:-2px}
.cs-train-hw-row,.cs-train-local-summary,.cs-sweep-poster-bar,.cs-wf-drop-main,.cs-train-cost-line,.cs-sweep-field{justify-content:space-between}
.cs-train-meter-track,.cs-env-mode-btn,.cs-sweep-axis-row>*{flex:1}
.cs-train-footer,.cs-train-local-summary,.cs-train-config-row,.cs-sweep-axis-row,.cs-sweep-sub-row,.cs-env-stage,.cs-wf-hero-top,.cs-env-scan-bar,.cs-lora-scope-group,.cs-lora-filter-group{flex-wrap:wrap}
.cs-train-provider-btn--active,.cs-train-provider-btn--active span,.cs-env-fit--recommended_best{color:var(--good)}
.cs-train-footer{border-top:var(--edge)}
.cs-train-footer-note{flex:1}
.cs-env-kv,.cs-env-mode-btn,.cs-env-import label{display:grid;gap:4px;text-align:start}
.cs-env-stage-detail,.cs-env-kv span,.cs-wf-drop-copy span{color:var(--sub);font-size:11px}
.cs-env-mode-btn{flex-basis:150px}
.cs-env-prog-bar,.cs-env-import form,.cs-wf-drop-actions,.cs-wf-cta-bar,.cs-train-local-body{margin-top:8px}
.cs-wf-paste-textarea{min-height:110px;resize:vertical}
.cs-wf-apply-btn{width:100%}
.cs-wf-extract-row,.cs-sweep-poster-bar,.cs-sweep-cell-ops{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.cs-lora-card--warn,.cs-wf-hero--sanitized,.cs-sweep-approval-card{border-color:var(--risk)}
.cs-sweep-cell--failed,.cs-sweep-cell--deadlocked_stopped,.cs-train-risk-ack-check{border-color:var(--bad)}
.cs-sweep-drawer{width:min(760px,100%)}
.cs-sweep-pill-row,.cs-sweep-results-title-row{flex-wrap:wrap}
.cs-sweep-cell-media{aspect-ratio:16/10}
.cs-sweep-poster-img{max-height:320px;width:100%;object-fit:contain}
.cs-sweep-alert-body,.cs-sweep-cell-label,.cs-lora-card-info,.cs-env-report-grid,.cs-sweep-legend{overflow-wrap: anywhere}
.cs-sweep-cell-ops button,.cs-env-chip,.cs-sweep-cell-seed{font-size:11px}
.cs-sweep-axis-row>*{flex-basis:100px}
.cs-sweep-template-row{align-items:stretch}
.cs-sweep-cell-ops>*{padding:3px 6px}
@container (max-width: 560px){.cs-lora-cover{width:84px}
.cs-lora-card,.cs-lora-ticket-preview{align-items:start;gap:7px}
.cs-lora-ticket-grid{gap:4px}
.cs-lora-card-top,.cs-lora-local-row,.cs-train-curation-bar,.cs-env-pack-top{flex-wrap:wrap}
.cs-drawer-header,.cs-lora-drawer-head,.cs-train-drawer-head,.cs-drawer-tabs,.cs-drawer-body,.cs-train-body,.cs-train-footer,.cs-lora-body-scroll,.cs-lora-search-section,.cs-train-stepper,.cs-sweep-tabs{padding:6px 8px}
.cs-drawer-body :is(.cs-env-pack-card,.cs-env-action-box,.cs-sweep-config-card,.cs-sweep-cell,.cs-wf-finding-card),.cs-train-img-card,.cs-train-config-card,.cs-lora-ticket-cell,.cs-lora-card{padding:6px;gap:5px}
.cs-sweep-matrix{grid-template-columns:repeat(2,minmax(0,1fr)) !important}
.cs-sweep-actions-bar>button{flex:1 1 auto}
.cs-train-step-btn{padding:4px}
.cs-train-stepper{gap:4px}
.cs-env-action-box .cs-env-quick-bar,.cs-env-pack-tags,.cs-env-cat-bar,.cs-lora-filter-row{gap:4px}}
@container (max-width: 360px){.cs-lora-card,.cs-lora-ticket-preview{flex-direction:column}
.cs-lora-ticket-grid,.cs-train-grid,.cs-env-report-grid{grid-template-columns:minmax(0,1fr)}
.cs-train-step-num{display:none}}
.cs-lora-head-title-wrap,.cs-train-head-title-wrap,.cs-drawer-title-wrap,.cs-train-hw-meters,.cs-train-log-wrap,.cs-train-progress-bar-wrap,.cs-train-cost-breakdown,.cs-env-distro-paths,.cs-wf-finding-diff,.cs-sweep-cell-foot{display:grid;gap:5px}
.cs-train-panel-head,.cs-lora-ticket-triggers-head,.cs-env-summary-line,.cs-train-curation-stats,.cs-sweep-cell-counter,.cs-sweep-approval-head{display:flex;gap:5px;flex-wrap:wrap;justify-content:space-between}
.cs-lora-section-hint,.cs-lora-author,.cs-lora-trigger-more,.cs-train-drop-hint,.cs-train-target-hint,.cs-train-cost-note,.cs-train-yaml-hint,.cs-train-metric-sub,.cs-train-artifact-meta,.cs-env-stage--skipped,.cs-sweep-results-meta{color:var(--sub);font-size:11px}
.cs-lora-arch-mini--krea2,.cs-lora-arch-badge--krea2,.cs-lora-domestic-cta,.cs-train-mini-btn--emerald,.cs-env-dedupe-inline{color:var(--good)}
.cs-lora-arch-mini--illustrious,.cs-lora-arch-badge--illustrious{border-inline-start:3px solid #d4568f}
.cs-train-src-pill--ai_web_ref,.cs-lora-source-tag--intl{background:#214e8f}
.cs-train-src-pill--local_synth_multiview{background:#6133a9}
.cs-lora-confirm-open-btn--secondary{background:var(--raised);border:var(--edge);color:var(--ink)}
.cs-train-superseded-badge,.cs-train-del-btn{color:var(--bad)}
.cs-train-currency-tag,.cs-sweep-status-pill--running,.cs-train-progress-pct,.cs-env-badge--ready,.cs-wf-finding-title,.cs-sweep-legend-title,.cs-sweep-poster-badge{font-weight:700}
.cs-sweep-diag-list{padding-left:17px}
.cs-lora-card-footer{margin-top:auto}
@container (max-width: 520px){.cs-train-step-badge{display:none}
.cs-train-primary-btn{width:100%}
.cs-drawer-tab{flex:auto;padding:4px;font-size:11px}
.cs-lora-cover--lg{width:92px}}
`;
