import { HARDWARE_TIER_PRESETS, RX9070XT_LOCKED_VAE_OVERLAP, RX9070XT_LOCKED_VAE_TILE_SIZE } from '../shared/index.js';

export const STAGE_BROADCAST_CHANNEL = 'dsh-comfy-scratch-stage';

/**
 * Renders the self-contained Option B Pop-out Standalone Stage HTML document
 * served at `GET /comfy-scratch/stage` behind DSH's mandatory `requestRejection` fence.
 *
 * Zero external CDN dependencies, zero hardcoded ports — connects via relative `./api/events`
 * SSE + `BroadcastChannel('dsh-comfy-scratch-stage')` and mirrors DSH `body[data-ds-dark-theme]`.
 */
export function renderStandaloneStageHtml(options?: { readonly initialTheme?: 'light' | 'dark' }): string {
  const initialDarkAttr = options?.initialTheme === 'dark' ? ' data-ds-dark-theme="true"' : '';
  const tierLabelsJson = JSON.stringify({
    safe_720p: HARDWARE_TIER_PRESETS.safe_720p.labelZh,
    balanced_864p: HARDWARE_TIER_PRESETS.balanced_864p.labelZh,
    high_1080p: HARDWARE_TIER_PRESETS.high_1080p.labelZh,
  });

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>Comfy 积木工坊 · 独立预览舞台</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    :root {
      --cs-bg-canvas: #ffffff;
      --cs-surface-card: #f7f8fa;
      --cs-surface-elevated: #ffffff;
      --cs-surface-hover: rgba(38, 49, 72, 0.07);
      --cs-border-subtle: rgba(15, 23, 42, 0.11);
      --cs-border-strong: rgba(15, 23, 42, 0.2);
      --cs-text-primary: #0f1115;
      --cs-text-secondary: #596068;
      --cs-text-tertiary: #7d838c;
      --cs-accent-primary: #3b5bdb;
      --cs-state-ok: #059669;
      --cs-state-warn: #d97706;
      --cs-state-error: #dc2626;
      --cs-stage-well: #eef1f6;
      --cs-glass-bg: rgba(255, 255, 255, 0.84);
      --cs-glass-border: rgba(15, 23, 42, 0.12);
    }
    body[data-ds-dark-theme] {
      --cs-bg-canvas: rgb(21, 21, 23);
      --cs-surface-card: rgb(31, 32, 36);
      --cs-surface-elevated: rgb(42, 43, 48);
      --cs-surface-hover: rgba(255, 255, 255, 0.08);
      --cs-border-subtle: rgba(255, 255, 255, 0.12);
      --cs-border-strong: rgba(255, 255, 255, 0.22);
      --cs-text-primary: rgb(249, 250, 251);
      --cs-text-secondary: rgb(203, 208, 214);
      --cs-text-tertiary: rgb(163, 169, 178);
      --cs-accent-primary: #638eff;
      --cs-state-ok: #34d399;
      --cs-state-warn: #fbbf24;
      --cs-state-error: #f87171;
      --cs-stage-well: rgb(14, 15, 18);
      --cs-glass-bg: rgba(22, 23, 28, 0.82);
      --cs-glass-border: rgba(255, 255, 255, 0.14);
      color-scheme: dark;
    }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      width: 100%;
      background: var(--cs-bg-canvas);
      color: var(--cs-text-primary);
      font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
      font-size: 13px;
      overflow: hidden;
    }
    .pop-root {
      display: flex;
      flex-direction: column;
      height: 100vh;
      width: 100vw;
    }
    .pop-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 14px;
      min-height: 46px;
      border-bottom: 1px solid var(--cs-border-subtle);
      background: var(--cs-surface-elevated);
      flex-shrink: 0;
    }
    .pop-brand {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-weight: 700;
      font-size: 13.5px;
    }
    .pop-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 9px;
      border-radius: 999px;
      corner-shape: round;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--cs-border-subtle);
      background: var(--cs-surface-card);
      color: var(--cs-text-secondary);
    }
    .pop-badge--vae {
      color: var(--cs-state-ok);
      border-color: rgba(5, 150, 105, 0.35);
      background: rgba(5, 150, 105, 0.1);
    }
    .pop-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      corner-shape: round;
      background: var(--cs-text-tertiary);
    }
    .pop-dot--connected { background: var(--cs-state-ok); }
    .pop-dot--executing { background: var(--cs-accent-primary); }
    .pop-dot--deadlocked { background: var(--cs-state-warn); }
    .pop-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .pop-btn {
      appearance: none;
      -webkit-appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      border: 1px solid var(--cs-border-subtle);
      background-color: var(--cs-surface-card);
      color: var(--cs-text-primary);
      border-radius: 8px;
      padding: 5px 10px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 120ms ease, border-color 120ms ease;
    }
    .pop-icon {
      flex-shrink: 0;
      display: inline-block;
    }
    .pop-btn:hover:not(:disabled) { background-color: var(--cs-surface-hover); border-color: var(--cs-border-strong); }
    .pop-btn:disabled { opacity: 0.48; cursor: not-allowed; }
    body[data-ds-dark-theme] .pop-btn {
      background-color: rgb(42, 44, 52);
      color: rgb(249, 250, 251);
      border-color: rgba(255, 255, 255, 0.22);
    }
    body[data-ds-dark-theme] .pop-btn:hover:not(:disabled) {
      background-color: rgb(58, 61, 72);
      border-color: rgba(255, 255, 255, 0.34);
    }
    .pop-btn--primary {
      background-color: var(--cs-state-warn);
      border-color: transparent;
      color: #ffffff;
    }
    body[data-ds-dark-theme] .pop-btn--primary {
      background-color: #d97706;
      border-color: transparent;
      color: #ffffff;
    }
    .pop-recovery {
      display: none;
      margin: 10px 14px 0;
      padding: 12px 14px;
      border-radius: 10px;
      border: 1.5px solid rgba(217, 119, 6, 0.45);
      background: rgba(245, 158, 11, 0.11);
      gap: 8px;
      flex-direction: column;
      flex-shrink: 0;
    }
    .pop-recovery.visible { display: flex; }
    .pop-recovery-title { font-weight: 700; color: var(--cs-text-primary); font-size: 13px; }
    .pop-recovery-desc { color: var(--cs-text-secondary); font-size: 12px; }
    .pop-recovery-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 2px; }
    .pop-viewport {
      position: relative;
      flex: 1 1 auto;
      min-height: 0;
      margin: 10px 14px;
      padding: 10px 12px 46px;
      border-radius: 12px;
      border: 1px solid var(--cs-border-subtle);
      background: var(--cs-stage-well);
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }
    .pop-viewport.zoom-actual { overflow: auto; align-items: flex-start; justify-content: flex-start; }
    .pop-image {
      width: 100%;
      height: 100%;
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
      display: none;
      border-radius: 6px;
    }
    .pop-viewport.zoom-actual .pop-image {
      width: auto;
      height: auto;
      max-width: none;
      max-height: none;
    }
    .pop-empty {
      text-align: center;
      padding: 24px;
      color: var(--cs-text-secondary);
      max-width: 440px;
    }
    .pop-progress-track {
      position: absolute;
      left: 0;
      right: 0;
      top: 0;
      height: 3px;
      background: rgba(128, 128, 128, 0.16);
      overflow: hidden;
      display: none;
    }
    .pop-progress-fill {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #3b5bdb, #059669);
      transition: width 160ms ease;
    }
    .pop-telemetry {
      position: absolute;
      left: 50%;
      bottom: 12px;
      transform: translateX(-50%);
      max-width: calc(100% - 24px);
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 14px;
      border-radius: 999px;
      corner-shape: round;
      background: var(--cs-glass-bg);
      border: 1px solid var(--cs-glass-border);
      backdrop-filter: blur(12px);
      font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
      font-size: 11.5px;
      color: var(--cs-text-primary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .pop-filmstrip {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 14px 10px;
      border-top: 1px solid var(--cs-border-subtle);
      background: var(--cs-surface-elevated);
      overflow-x: auto;
      min-height: 76px;
      flex-shrink: 0;
    }
    .pop-thumb {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 4px 8px 4px 4px;
      border-radius: 8px;
      border: 1.5px solid var(--cs-border-subtle);
      background: var(--cs-surface-card);
      color: var(--cs-text-primary);
      cursor: pointer;
      flex-shrink: 0;
      font-size: 11px;
    }
    .pop-thumb.active { border-color: var(--cs-accent-primary); }
    .pop-thumb img {
      width: 48px;
      height: 36px;
      object-fit: cover;
      border-radius: 5px;
      background: var(--cs-stage-well);
    }
    .pop-status-bar {
      font-size: 11px;
      color: var(--cs-text-tertiary);
    }
  </style>
</head>
<body${initialDarkAttr}>
  <div class="pop-root" data-cs-popout-stage="true">
    <header class="pop-header">
      <div class="pop-brand">
        <span>Comfy 积木工坊 · 独立预览舞台</span>
        <span class="pop-badge pop-badge--vae">
          <svg class="pop-icon" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="7.2" width="9" height="6.5" rx="1.6"/><path d="M5.5 7.2V5.2a2.5 2.5 0 0 1 5 0v2"/></svg>
          <span>⬡ Tile ${RX9070XT_LOCKED_VAE_TILE_SIZE}/${RX9070XT_LOCKED_VAE_OVERLAP}</span>
        </span>
        <span class="pop-badge" id="sseBadge"><span class="pop-dot" id="sseDot"></span><span id="sseLabel">连接中…</span></span>
      </div>
      <div class="pop-actions">
        <button type="button" class="pop-btn" id="btnZoom">缩放：适应</button>
        <button type="button" class="pop-btn" id="btnPurge">
          <svg class="pop-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5L13.5 6.5M5.2 6.8l4 4L5.6 14H2.4v-3.2l2.8-4Z"/><path d="M8.8 5.2l2-2"/></svg>
          <span>释放显存</span>
        </button>
        <button type="button" class="pop-btn" id="btnDownload" disabled>
          <svg class="pop-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v7.6M5.2 8L8 10.8 10.8 8"/><path d="M2.8 11.2v1.6A1.2 1.2 0 0 0 4 14h8a1.2 1.2 0 0 0 1.2-1.2v-1.6"/></svg>
          <span>保存 PNG</span>
        </button>
        <button type="button" class="pop-btn" id="btnTheme">
          <svg class="pop-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.8 10.2A5.2 5.2 0 0 1 5.8 3.2a5.3 5.3 0 1 0 7 7Z"/></svg>
          <span>亮/暗切换</span>
        </button>
      </div>
    </header>

    <section class="pop-recovery" id="recoveryCard" aria-live="polite">
      <div class="pop-recovery-title" id="recoveryTitle"></div>
      <div class="pop-recovery-desc" id="recoveryDesc"></div>
      <div class="pop-recovery-actions">
        <button type="button" class="pop-btn pop-btn--primary" id="btnRetryDowngrade">
          <svg class="pop-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2.2"/><circle cx="5.6" cy="5.6" r="0.9" fill="currentColor" stroke="none"/><circle cx="10.4" cy="10.4" r="0.9" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="0.9" fill="currentColor" stroke="none"/></svg>
          <span>换新 Seed 并降一档安全重试</span>
        </button>
        <button type="button" class="pop-btn" id="btnRetrySameTier">仅换新 Seed 原档重试</button>
      </div>
    </section>

    <main class="pop-viewport" id="viewport">
      <div class="pop-progress-track" id="progressTrack"><div class="pop-progress-fill" id="progressFill"></div></div>
      <img class="pop-image" id="stageImage" alt="ComfyUI 实时去噪预览" />
      <div class="pop-empty" id="emptyHint">
        <strong id="emptyHintTitle">独立预览舞台已连接</strong>
        <p style="margin:6px 0 0;">等待主工作台提交任务，运行期间将实时接收去噪预览帧与成图。</p>
      </div>
      <div class="pop-telemetry" id="telemetryPill">待命中 · ⬡ Tile ${RX9070XT_LOCKED_VAE_TILE_SIZE}/${RX9070XT_LOCKED_VAE_OVERLAP}</div>
    </main>

    <footer class="pop-filmstrip" id="filmstrip">
      <span class="pop-status-bar" id="filmstripEmpty">暂无历史出图记录</span>
    </footer>
  </div>

  <script>
    (function () {
      const TIER_LABELS = ${tierLabelsJson};
      const CHANNEL_NAME = ${JSON.stringify(STAGE_BROADCAST_CHANNEL)};
      const state = {
        jobs: [],
        recoveryOffers: [],
        selectedJobId: null,
        livePreviewByJob: new Map(),
        actualZoom: false,
        gpuLabel: '',
      };

      const params = new URLSearchParams(window.location.search);
      if (params.get('theme') === 'dark') {
        document.body.setAttribute('data-ds-dark-theme', 'true');
      } else if (params.get('theme') === 'light') {
        document.body.removeAttribute('data-ds-dark-theme');
      }

      const $sseDot = document.getElementById('sseDot');
      const $sseLabel = document.getElementById('sseLabel');
      const $viewport = document.getElementById('viewport');
      const $stageImage = document.getElementById('stageImage');
      const $emptyHint = document.getElementById('emptyHint');
      const $emptyHintTitle = document.getElementById('emptyHintTitle');
      const $progressTrack = document.getElementById('progressTrack');
      const $progressFill = document.getElementById('progressFill');
      const $telemetry = document.getElementById('telemetryPill');
      const $filmstrip = document.getElementById('filmstrip');
      const $recoveryCard = document.getElementById('recoveryCard');
      const $recoveryTitle = document.getElementById('recoveryTitle');
      const $recoveryDesc = document.getElementById('recoveryDesc');
      const $btnZoom = document.getElementById('btnZoom');
      const $btnPurge = document.getElementById('btnPurge');
      const $btnDownload = document.getElementById('btnDownload');
      const $btnTheme = document.getElementById('btnTheme');
      const $btnRetryDowngrade = document.getElementById('btnRetryDowngrade');
      const $btnRetrySameTier = document.getElementById('btnRetrySameTier');

      function toStageRelativeUrl(url) {
        if (typeof url !== 'string' || !url) return '';
        if (url.startsWith('data:') || url.startsWith('http://') || url.startsWith('https://') || url.startsWith('/')) {
          return url;
        }
        if (url.startsWith('comfy-scratch/')) {
          return './' + url.slice('comfy-scratch/'.length);
        }
        return url;
      }

      function pickActiveJob() {
        if (state.selectedJobId) {
          const found = state.jobs.find((j) => j.jobId === state.selectedJobId);
          if (found) return found;
        }
        return (
          state.jobs.find((j) => j.status === 'running' || j.status === 'submitting') ||
          state.jobs.find((j) => j.outputImageUrls && j.outputImageUrls.length > 0) ||
          state.jobs[0] ||
          null
        );
      }

      function render() {
        if ($emptyHintTitle) {
          $emptyHintTitle.textContent = state.gpuLabel
            ? '独立预览舞台已连接 · ' + state.gpuLabel
            : '独立预览舞台已连接';
        }
        const offer = state.recoveryOffers[0] || null;
        if (offer) {
          const sec = Math.max(1, Math.round((offer.recoveredInMs || 8000) / 1000));
          const gpuName = state.gpuLabel || 'RX 9070 XT';
          $recoveryTitle.textContent = '检测到 ' + gpuName + ' 底层静默卡死，已自动重启后端（' + sec + 's 恢复就绪）';
          $recoveryDesc.textContent =
            '同一个 Seed 很可能在同一步再次卡住，因此没有自动重跑原 Seed（#' +
            offer.forbiddenSeed +
            '）。新 Seed #' +
            offer.suggestedSeed +
            ' · 降档：' +
            (TIER_LABELS[offer.previousTier] || offer.previousTier) +
            ' → ' +
            (TIER_LABELS[offer.downgradedTier] || offer.downgradedTier);
          $recoveryCard.classList.add('visible');
        } else {
          $recoveryCard.classList.remove('visible');
        }

        const job = pickActiveJob();
        let src = '';
        if (job) {
          if (job.outputImageUrls && job.outputImageUrls.length > 0) {
            src = toStageRelativeUrl(job.outputImageUrls[0]);
          } else {
            src = state.livePreviewByJob.get(job.jobId) || job.previewDataUrl || '';
          }
        }

        if (src) {
          $stageImage.src = src;
          $stageImage.style.display = 'block';
          $emptyHint.style.display = 'none';
          $btnDownload.disabled = false;
        } else {
          $stageImage.style.display = 'none';
          $emptyHint.style.display = 'block';
          $btnDownload.disabled = true;
        }

        if (job && (job.status === 'running' || job.status === 'submitting')) {
          const pct = job.totalSteps > 0 ? Math.min(100, Math.round((job.progressStep / job.totalSteps) * 100)) : 8;
          $progressTrack.style.display = 'block';
          $progressFill.style.width = pct + '%';
        } else {
          $progressTrack.style.display = 'none';
        }

        if (job) {
          const parts = [
            'Step ' + job.progressStep + '/' + (job.totalSteps || 12),
            typeof job.secPerIter === 'number' ? job.secPerIter.toFixed(2) + ' s/it' : job.status,
            'Seed ' + job.seed,
            '⬡ Tile ${RX9070XT_LOCKED_VAE_TILE_SIZE}/${RX9070XT_LOCKED_VAE_OVERLAP}',
          ];
          $telemetry.textContent = parts.join(' · ');
        } else {
          $telemetry.textContent = '待命中 · ⬡ Tile ${RX9070XT_LOCKED_VAE_TILE_SIZE}/${RX9070XT_LOCKED_VAE_OVERLAP}';
        }

        $filmstrip.textContent = '';
        if (state.jobs.length === 0) {
          const span = document.createElement('span');
          span.className = 'pop-status-bar';
          span.textContent = '暂无历史出图记录';
          $filmstrip.appendChild(span);
        } else {
          for (const item of state.jobs.slice(0, 14)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'pop-thumb' + (job && job.jobId === item.jobId ? ' active' : '');
            const thumbSrc =
              (item.outputImageUrls && item.outputImageUrls[0] && toStageRelativeUrl(item.outputImageUrls[0])) ||
              state.livePreviewByJob.get(item.jobId) ||
              item.previewDataUrl ||
              '';
            if (thumbSrc) {
              const img = document.createElement('img');
              img.src = thumbSrc;
              img.alt = 'Seed ' + item.seed;
              btn.appendChild(img);
            }
            const meta = document.createElement('span');
            meta.textContent = '#' + item.seed + ' · ' + item.progressStep + '/' + (item.totalSteps || 12);
            btn.appendChild(meta);
            btn.addEventListener('click', () => {
              state.selectedJobId = item.jobId;
              render();
            });
            $filmstrip.appendChild(btn);
          }
        }
      }

      function upsertJob(job) {
        if (!job || typeof job.jobId !== 'string') return;
        const idx = state.jobs.findIndex((j) => j.jobId === job.jobId);
        if (idx >= 0) {
          state.jobs[idx] = job;
        } else {
          state.jobs.unshift(job);
        }
        if (job.status === 'running' || job.status === 'succeeded') {
          state.selectedJobId = job.jobId;
        }
      }

      function handleEnvelope(envelope) {
        if (!envelope || !envelope.payload) return;
        const p = envelope.payload;
        if (envelope.type === 'snapshot') {
          if (p.health && typeof p.health.gpuLabel === 'string') state.gpuLabel = p.health.gpuLabel;
          if (Array.isArray(p.jobs)) state.jobs = p.jobs;
          if (Array.isArray(p.recoveryOffers)) state.recoveryOffers = p.recoveryOffers;
          render();
          return;
        }
        if (envelope.type === 'job_progress') {
          const job = p.job && typeof p.job.jobId === 'string' ? p.job : typeof p.jobId === 'string' ? p : null;
          if (job) {
            upsertJob(job);
            render();
          }
          return;
        }
        if (envelope.type === 'preview_frame' && typeof p.jobId === 'string' && typeof p.previewDataUrl === 'string') {
          state.livePreviewByJob.set(p.jobId, p.previewDataUrl);
          const existing = state.jobs.find((j) => j.jobId === p.jobId);
          if (existing) {
            existing.previewDataUrl = p.previewDataUrl;
            if (typeof p.step === 'number') existing.progressStep = p.step;
            if (typeof p.totalSteps === 'number') existing.totalSteps = p.totalSteps;
          }
          state.selectedJobId = p.jobId;
          render();
          return;
        }
        if (envelope.type === 'watchdog_deadlock') {
          if (p.job) upsertJob(p.job);
          if (p.recoveryOffer) {
            state.recoveryOffers = [
              p.recoveryOffer,
              ...state.recoveryOffers.filter((o) => o.jobId !== p.recoveryOffer.jobId),
            ];
          }
          render();
        }
      }

      async function retryDeadlock(mode) {
        const offer = state.recoveryOffers[0];
        if (!offer) return;
        const body = {
          jobId: offer.jobId,
          seed: offer.suggestedSeed,
          tier: mode === 'downgrade' ? offer.downgradedTier : offer.previousTier,
        };
        const resp = await fetch('./api/queue/retry-deadlock', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (resp.ok) {
          state.recoveryOffers = state.recoveryOffers.filter((o) => o.jobId !== offer.jobId);
          render();
        }
      }

      $btnRetryDowngrade.addEventListener('click', () => { void retryDeadlock('downgrade'); });
      $btnRetrySameTier.addEventListener('click', () => { void retryDeadlock('same_tier'); });
      $btnPurge.addEventListener('click', () => {
        void fetch('./api/queue/free', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      });
      $btnZoom.addEventListener('click', () => {
        state.actualZoom = !state.actualZoom;
        $viewport.classList.toggle('zoom-actual', state.actualZoom);
        $btnZoom.textContent = state.actualZoom ? '缩放：1:1 原图' : '缩放：适应';
      });
      $btnDownload.addEventListener('click', () => {
        if (!$stageImage.src) return;
        const a = document.createElement('a');
        a.href = $stageImage.src;
        a.download = 'comfy-scratch-stage.png';
        a.click();
      });

      const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
      if (bc) {
        bc.onmessage = (ev) => {
          const msg = ev.data;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'theme') {
            if (msg.dark) document.body.setAttribute('data-ds-dark-theme', 'true');
            else document.body.removeAttribute('data-ds-dark-theme');
          } else if (msg.type === 'select_job' && typeof msg.jobId === 'string') {
            state.selectedJobId = msg.jobId;
            render();
          }
        };
      }

      $btnTheme.addEventListener('click', () => {
        const isDark = document.body.hasAttribute('data-ds-dark-theme');
        if (isDark) document.body.removeAttribute('data-ds-dark-theme');
        else document.body.setAttribute('data-ds-dark-theme', 'true');
        bc?.postMessage({ type: 'theme', dark: !isDark });
      });

      const es = new EventSource('./api/events');
      const types = ['snapshot', 'job_progress', 'preview_frame', 'watchdog_deadlock', 'vram_purged'];
      const onEvt = (raw) => {
        try {
          handleEnvelope(JSON.parse(raw.data));
        } catch {}
      };
      es.onopen = () => {
        $sseDot.className = 'pop-dot pop-dot--connected';
        $sseLabel.textContent = '实时同步中';
      };
      es.onerror = () => {
        $sseDot.className = 'pop-dot pop-dot--deadlocked';
        $sseLabel.textContent = es.readyState === EventSource.CLOSED ? '连接断开' : '重连中…';
      };
      for (const t of types) es.addEventListener(t, onEvt);
      render();
    })();
  </script>
</body>
</html>`;
}
