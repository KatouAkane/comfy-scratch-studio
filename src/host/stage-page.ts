import { HARDWARE_TIER_PRESETS, RX9070XT_LOCKED_VAE_OVERLAP, RX9070XT_LOCKED_VAE_TILE_SIZE } from '../shared/index.js';

import { computeRecipeDiffItems } from '../client/stage/recipe-diff.js';

export const STAGE_BROADCAST_CHANNEL = 'dsh-comfy-scratch-stage';

/**
 * Renders the self-contained Option B Pop-out Standalone Stage HTML document
 * served at `GET /comfy-scratch/stage` behind DSH's mandatory `requestRejection` fence.
 *
 * Zero external CDN dependencies, zero hardcoded ports — connects via relative `./api/events`
 * SSE + `BroadcastChannel('dsh-comfy-scratch-stage')` and mirrors DSH `body[data-ds-dark-theme]`.
 */
export function renderStandaloneStageHtml(options?: {
  readonly initialTheme?: 'light' | 'dark';
  readonly scriptNonce?: string;
  readonly bridgeAuth?: boolean;
}): string {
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
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%230f172a'/%3E%3Cpath fill='%23ea580c' d='M5 6h22v7H5z'/%3E%3Cpath fill='%233b5bdb' d='M5 17h10v9H5z'/%3E%3Ccircle cx='23' cy='21.5' r='4.5' fill='%23059669'/%3E%3C/svg%3E" />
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
    .pop-split-stage {
      position: relative;
      width: 100%;
      height: 100%;
      display: none;
      user-select: none;
      touch-action: none;
    }
    .pop-split-stage.active { display: block; }
    .pop-split-img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: contain;
      pointer-events: none;
      border-radius: 6px;
    }
    .pop-split-img--a { z-index: 2; }
    .pop-split-img--b { z-index: 1; }
    .pop-split-divider {
      position: absolute;
      top: 0;
      bottom: 0;
      width: 2px;
      background: #ffffff;
      box-shadow: 0 0 0 1px rgba(15, 17, 21, 0.35);
      transform: translateX(-1px);
      z-index: 4;
      pointer-events: none;
    }
    .pop-split-handle {
      position: absolute;
      top: 50%;
      width: 30px;
      height: 30px;
      transform: translate(-50%, -50%);
      border-radius: 50%;
      corner-shape: round;
      border: 1.5px solid rgba(255, 255, 255, 0.9);
      background: rgba(15, 17, 21, 0.78);
      color: #ffffff;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 11px;
      cursor: ew-resize;
      z-index: 5;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.32);
    }
    .pop-split-badge {
      position: absolute;
      top: 10px;
      z-index: 4;
      padding: 3px 10px;
      border-radius: 999px;
      corner-shape: round;
      background: var(--cs-glass-bg);
      border: 1px solid var(--cs-glass-border);
      backdrop-filter: blur(10px);
      font-size: 11px;
      font-weight: 600;
      color: var(--cs-text-primary);
      pointer-events: none;
    }
    .pop-split-badge--a { left: 10px; }
    .pop-split-badge--b { right: 10px; }
    .pop-thumb-pin {
      margin-left: 4px;
      padding: 2px 6px;
      border-radius: 999px;
      corner-shape: round;
      border: 1px solid var(--cs-border-subtle);
      background: transparent;
      color: var(--cs-text-secondary);
      font-size: 10px;
      cursor: pointer;
    }
    .pop-thumb-pin.pinned {
      background: var(--cs-accent-primary);
      border-color: var(--cs-accent-primary);
      color: #ffffff;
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
        <button class="pop-btn" id="loop" style="display:none">LOOP WEBP · 暂停定格</button>
        <button type="button" class="pop-btn" id="btnCompare" style="display:none;">对比原图</button>
        <button type="button" class="pop-btn" id="btnZoom">缩放：适应</button>
        <button type="button" class="pop-btn" id="btnPurge">
          <svg class="pop-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5L13.5 6.5M5.2 6.8l4 4L5.6 14H2.4v-3.2l2.8-4Z"/><path d="M8.8 5.2l2-2"/></svg>
          <span>释放显存</span>
        </button>
        <button type="button" class="pop-btn" id="btnDownload" disabled>
          <svg class="pop-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v7.6M5.2 8L8 10.8 10.8 8"/><path d="M2.8 11.2v1.6A1.2 1.2 0 0 0 4 14h8a1.2 1.2 0 0 0 1.2-1.2v-1.6"/></svg>
          <span id="downloadLabel">保存 PNG</span>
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
      <div class="pop-split-stage" id="splitStage" data-split-compare="true">
        <img class="pop-split-img pop-split-img--b" id="splitImgB" alt="对比图 B" />
        <img class="pop-split-img pop-split-img--a" id="splitImgA" alt="对比图 A" />
        <span class="pop-split-badge pop-split-badge--a" id="splitLabelA">A · 基准</span>
        <span class="pop-split-badge pop-split-badge--b" id="splitLabelB">B · 当前</span>
        <div class="pop-split-divider" id="splitDivider" style="left:50%;"></div>
        <div class="pop-split-handle" id="splitHandle" role="slider" tabindex="0" aria-label="调整 A/B 对比卷帘位置" aria-valuemin="0" aria-valuemax="100" aria-valuenow="50" style="left:50%;"><svg class="pop-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2v12"/><path d="M5 5.5L2.5 8 5 10.5"/><path d="M11 5.5L13.5 8 11 10.5"/></svg></div>
      </div>
      <div id="diff" data-recipe-diff-bar="true" style="position:absolute;top:6px;max-width:95%;max-height:28%;overflow:auto;z-index:6;font-variant-numeric:tabular-nums"></div>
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

  <script${options?.scriptNonce ? ` nonce="${options.scriptNonce}"` : ''}>
    (function () {
      const TIER_LABELS = ${tierLabelsJson};
      const CHANNEL_NAME = ${JSON.stringify(STAGE_BROADCAST_CHANNEL)};
      const state = {
        jobs: [],
        galleryEntries: [],
        recoveryOffers: [],
        selectedJobId: null,
        selectedGalleryEntryId: null,
        livePreviewByJob: new Map(),
        actualZoom: false,
        gpuLabel: '',
        compareBeforeAfter: false,
        pinnedAnchorA: null,
        splitPct: 50,
      };

      const params = new URLSearchParams(window.location.search);
      let sessionToken = (params.get('token') || '').trim();
      if (${options?.bridgeAuth === true}) {
        const storageKey = 'comfy_scratch_stage_token';
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('token');
        // Keep ./api/... relative to /comfy-scratch even for the /stage/ alias.
        if (cleanUrl.pathname.endsWith('/')) cleanUrl.pathname = cleanUrl.pathname.slice(0, -1);
        if (cleanUrl.href !== window.location.href) window.history.replaceState(null, '', cleanUrl);
        try {
          if (sessionToken) window.sessionStorage.setItem(storageKey, sessionToken);
          else sessionToken = window.sessionStorage.getItem(storageKey) || '';
        } catch (err) {
          // Storage can be disabled by browser policy. The initial link still works in memory.
          if (err.name !== 'SecurityError' && err.name !== 'QuotaExceededError') throw err;
        }
      }
      if (params.get('theme') === 'dark') {
        document.body.setAttribute('data-ds-dark-theme', 'true');
      } else if (params.get('theme') === 'light') {
        document.body.removeAttribute('data-ds-dark-theme');
      }

      function withSessionToken(url) {
        if (!sessionToken || typeof url !== 'string' || !url) return url;
        if (url.startsWith('data:') || url.startsWith('blob:')) return url;
        if (/[?&]token=/.test(url)) return url;
        return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(sessionToken);
      }

      function buildStageWriteHeaders() {
        const headers = { 'content-type': 'application/json', 'x-comfy-scratch-client': '1' };
        if (sessionToken) {
          headers['x-comfy-scratch-token'] = sessionToken;
        }
        return headers;
      }

      const $sseDot = document.getElementById('sseDot');
      const $sseLabel = document.getElementById('sseLabel');
      const $viewport = document.getElementById('viewport');
      const $stageImage = document.getElementById('stageImage');
      const $splitStage = document.getElementById('splitStage');
      const $splitImgA = document.getElementById('splitImgA');
      const $splitImgB = document.getElementById('splitImgB');
      const $splitLabelA = document.getElementById('splitLabelA');
      const $splitLabelB = document.getElementById('splitLabelB');
      const $splitDivider = document.getElementById('splitDivider');
      const $splitHandle = document.getElementById('splitHandle');
      const $btnCompare = document.getElementById('btnCompare');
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

      function applySplitPct(next) {
        state.splitPct = Math.max(0, Math.min(100, Math.round(next * 10) / 10));
        $splitImgA.style.clipPath = 'inset(0 ' + (100 - state.splitPct) + '% 0 0)';
        $splitDivider.style.left = state.splitPct + '%';
        $splitHandle.style.left = state.splitPct + '%';
        $splitHandle.setAttribute('aria-valuenow', String(Math.round(state.splitPct)));
      }

      function toStageRelativeUrl(url) {
        if (typeof url !== 'string' || !url) return '';
        if (url.startsWith('data:') || url.startsWith('blob:')) {
          return url;
        }
        if (url.startsWith('http://') || url.startsWith('https://')) {
          return url;
        }
        if (url.startsWith('/comfy-scratch/')) {
          return withSessionToken('./' + url.slice('/comfy-scratch/'.length));
        }
        if (url.startsWith('/')) {
          return url;
        }
        if (url.startsWith('comfy-scratch/')) {
          return withSessionToken('./' + url.slice('comfy-scratch/'.length));
        }
        return withSessionToken(url);
      }

      function pickActiveJob() {
        if (state.selectedGalleryEntryId) return null;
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

      const loop = document.getElementById('loop');
      const diff = document.getElementById('diff');
      const compareRecipes = ${computeRecipeDiffItems.toString()};
      const recipes = new Map();
      let generation = 0, media = '', frozen = '';
      function fullRecipe(entry) {
        if (!entry || entry.workspaceSnapshot || !entry.entryId) return entry;
        const id = entry.entryId;
        if (!recipes.has(id)) {
          if (recipes.size >= 48) recipes.delete(recipes.keys().next().value);
          recipes.set(id, fetch('./api/gallery/recipe?entryId=' + encodeURIComponent(id),
            sessionToken ? { headers: { 'x-comfy-scratch-token': sessionToken } } : undefined)
            .then(r=>r.ok?r.json():{}).then(data=>data.entry || entry).catch(()=>{ recipes.delete(id);return entry; }));
        }
        return recipes.get(id);
      }
      function showDiff(a,b) {
        diff.textContent = '';
        if (!a || !b) return;
        const changes = compareRecipes(a,b);
        if (!changes.length) diff.textContent = a===b || (a.workspaceSnapshot && b.workspaceSnapshot)
          ? '配方参数一致（仅原图/成图像素对比）' : '配方摘要一致';
        for (const item of changes) {
          const chip = document.createElement('button');
          chip.className = 'pop-btn';
          chip.title = item.before+' → '+item.after;
          chip.textContent = item.label+' '+chip.title.slice(0,38);
          chip.onclick = ()=>{chip.textContent = item.label+' '+chip.title;chip.style.whiteSpace='normal';};
          diff.appendChild(chip);
        }
      }
      loop.onclick = ()=>{
        if (frozen) frozen = '';
        else {
          const img = $splitStage.classList.contains('active') ? $splitImgB : $stageImage;
          if (!img.naturalWidth) return;
          const frame = document.createElement('canvas');
          frame.width=img.naturalWidth;frame.height=img.naturalHeight;
          frame.getContext('2d').drawImage(img,0,0);
          frozen=frame.toDataURL();
        }
        render();
      };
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
        const linkedGallery = state.selectedGalleryEntryId
          ? state.galleryEntries.find((g) => g.entryId === state.selectedGalleryEntryId) || null
          : job
            ? state.galleryEntries.find((g) => g.jobId === job.jobId) || null
            : state.galleryEntries[0] || null;
        let src = '';
        if (job) {
          if (linkedGallery && linkedGallery.imageUrls && linkedGallery.imageUrls.length > 0) {
            src = toStageRelativeUrl(linkedGallery.imageUrls[0]);
          } else if (job.outputImageUrls && job.outputImageUrls.length > 0) {
            src = toStageRelativeUrl(job.outputImageUrls[0]);
          } else {
            src = state.livePreviewByJob.get(job.jobId) || job.previewDataUrl || '';
          }
        } else if (linkedGallery && linkedGallery.imageUrls && linkedGallery.imageUrls.length > 0) {
          src = toStageRelativeUrl(linkedGallery.imageUrls[0]);
        }
        const beforeUrl = toStageRelativeUrl(
          (linkedGallery && linkedGallery.beforeReferenceImageUrl) ||
            (job && job.beforeReferenceImageUrl) ||
            '',
        );
        const activeSeed = job ? job.seed : linkedGallery ? linkedGallery.seed : null;

        let compareAUrl = '';
        let compareALabel = 'A · 基准';
        let compareBLabel = activeSeed !== null ? 'B · #' + activeSeed : 'B · 当前';
        if (state.pinnedAnchorA && src && state.pinnedAnchorA.url !== src) {
          compareAUrl = state.pinnedAnchorA.url;
          compareALabel = 'A · ' + state.pinnedAnchorA.label;
        } else if (state.compareBeforeAfter && beforeUrl && src) {
          compareAUrl = beforeUrl;
          compareALabel = 'A · 原图';
          compareBLabel = 'B · 成图';
        }

        if (state.pinnedAnchorA) {
          $btnCompare.style.display = 'inline-flex';
          $btnCompare.textContent = '退出 A/B 对比';
        } else if (beforeUrl && src) {
          $btnCompare.style.display = 'inline-flex';
          $btnCompare.textContent = state.compareBeforeAfter ? '退出原图对比' : '对比原图';
        } else {
          $btnCompare.style.display = 'none';
        }

        if (media!==src) { media=src;frozen=''; }
        loop.style.display = /[.]webp(?:[?&#]|$)/i.test(src) ? 'inline-flex' : 'none';
        document.getElementById('downloadLabel').textContent = loop.style.display==='none' ? '保存 PNG' : '保存 WebP';
        loop.textContent = frozen ? 'LOOP WEBP · 继续循环' : 'LOOP WEBP · 暂停定格';
        const ticket=++generation;
        diff.textContent='';
        if (src && compareAUrl && !state.actualZoom) {
          const b = linkedGallery || job;
          const a = state.galleryEntries.find(g=>g.imageUrls.some(url=>toStageRelativeUrl(url)===compareAUrl))
            || state.jobs.find(j=>j.outputImageUrls.some(url=>toStageRelativeUrl(url)===compareAUrl))
            || (compareAUrl===beforeUrl ? b : null);
          showDiff(a,b);
          Promise.all([fullRecipe(a),fullRecipe(b)]).then(([x,y])=>{if(ticket===generation)showDiff(x,y)});
          $stageImage.style.display = 'none';
          $splitImgA.src = compareAUrl;
          $splitImgB.src = frozen || src;
          $splitLabelA.textContent = compareALabel;
          $splitLabelB.textContent = compareBLabel;
          applySplitPct(state.splitPct);
          $splitStage.classList.add('active');
          $emptyHint.style.display = 'none';
          $btnDownload.disabled = false;
        } else if (src) {
          $splitStage.classList.remove('active');
          $stageImage.src = frozen || src;
          $stageImage.style.display = 'block';
          $emptyHint.style.display = 'none';
          $btnDownload.disabled = false;
        } else {
          $splitStage.classList.remove('active');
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
        } else if (linkedGallery) {
          const gSteps = linkedGallery.totalSteps || 12;
          const parts = [
            'Step ' + gSteps + '/' + gSteps,
            typeof linkedGallery.secPerIter === 'number' ? linkedGallery.secPerIter.toFixed(2) + ' s/it' : '画廊成图',
            'Seed ' + linkedGallery.seed,
            '⬡ Tile ${RX9070XT_LOCKED_VAE_TILE_SIZE}/${RX9070XT_LOCKED_VAE_OVERLAP}',
          ];
          $telemetry.textContent = parts.join(' · ');
        } else {
          $telemetry.textContent = '待命中 · ⬡ Tile ${RX9070XT_LOCKED_VAE_TILE_SIZE}/${RX9070XT_LOCKED_VAE_OVERLAP}';
        }

        $filmstrip.textContent = '';
        const stripItems = [];
        const seenJobIds = new Set();
        for (const item of state.jobs.slice(0, 14)) {
          seenJobIds.add(item.jobId);
          const gMatch = state.galleryEntries.find((g) => g.jobId === item.jobId);
          const thumbSrc =
            (gMatch && gMatch.imageUrls && gMatch.imageUrls[0] && toStageRelativeUrl(gMatch.imageUrls[0])) ||
            (item.outputImageUrls && item.outputImageUrls[0] && toStageRelativeUrl(item.outputImageUrls[0])) ||
            state.livePreviewByJob.get(item.jobId) ||
            item.previewDataUrl ||
            '';
          stripItems.push({
            pinKey: 'job_' + item.jobId,
            kind: 'job',
            id: item.jobId,
            seed: item.seed,
            metaText: '#' + item.seed + ' · ' + item.progressStep + '/' + (item.totalSteps || 12),
            thumbSrc,
            isActive: !state.selectedGalleryEntryId && Boolean(job && job.jobId === item.jobId),
          });
        }
        for (const entry of state.galleryEntries) {
          if (stripItems.length >= 14) break;
          if (seenJobIds.has(entry.jobId)) continue;
          const thumbSrc =
            (entry.imageUrls && entry.imageUrls[0] && toStageRelativeUrl(entry.imageUrls[0])) || '';
          stripItems.push({
            pinKey: 'gal_' + entry.entryId,
            kind: 'gallery',
            id: entry.entryId,
            seed: entry.seed,
            metaText: '#' + entry.seed + ' · 画廊',
            thumbSrc,
            isActive:
              state.selectedGalleryEntryId === entry.entryId ||
              (!job && !state.selectedGalleryEntryId && Boolean(linkedGallery && linkedGallery.entryId === entry.entryId)),
          });
        }

        if (stripItems.length === 0) {
          const span = document.createElement('span');
          span.className = 'pop-status-bar';
          span.textContent = '暂无历史出图记录';
          $filmstrip.appendChild(span);
        } else {
          for (const item of stripItems) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'pop-thumb' + (item.isActive ? ' active' : '');
            if (item.thumbSrc) {
              const img = document.createElement('img');
              img.src = item.thumbSrc;
              img.alt = 'Seed ' + item.seed;
              btn.appendChild(img);
            }
            const meta = document.createElement('span');
            meta.textContent = item.metaText;
            btn.appendChild(meta);
            if (item.thumbSrc) {
              const pin = document.createElement('span');
              const isPinned = state.pinnedAnchorA && state.pinnedAnchorA.pinKey === item.pinKey;
              pin.className = 'pop-thumb-pin' + (isPinned ? ' pinned' : '');
              pin.textContent = isPinned ? '基准A' : '钉A';
              pin.addEventListener('click', (ev) => {
                ev.stopPropagation();
                state.pinnedAnchorA = isPinned
                  ? null
                  : { pinKey: item.pinKey, url: item.thumbSrc, label: '#' + item.seed };
                render();
              });
              btn.appendChild(pin);
            }
            btn.addEventListener('click', () => {
              if (item.kind === 'job') {
                state.selectedGalleryEntryId = null;
                state.selectedJobId = item.id;
              } else {
                state.selectedJobId = null;
                state.selectedGalleryEntryId = item.id;
              }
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
          state.selectedGalleryEntryId = null;
          state.selectedJobId = job.jobId;
        }
      }

      function handleEnvelope(envelope) {
        if (!envelope || !envelope.payload) return;
        const p = envelope.payload;
        if (envelope.type === 'snapshot') {
          if (p.health && typeof p.health.gpuLabel === 'string') state.gpuLabel = p.health.gpuLabel;
          if (Array.isArray(p.jobs)) state.jobs = p.jobs;
          if (Array.isArray(p.galleryEntries)) state.galleryEntries = p.galleryEntries;
          if (Array.isArray(p.recoveryOffers)) state.recoveryOffers = p.recoveryOffers;
          render();
          return;
        }
        if (envelope.type === 'gallery_updated') {
          if (Array.isArray(p.entries)) state.galleryEntries = p.entries;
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
          state.selectedGalleryEntryId = null;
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
          headers: buildStageWriteHeaders(),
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
        void fetch('./api/queue/free', {
          method: 'POST',
          headers: buildStageWriteHeaders(),
          body: '{}',
        });
      });
      $btnCompare.addEventListener('click', () => {
        if (state.pinnedAnchorA) {
          state.pinnedAnchorA = null;
        } else {
          state.compareBeforeAfter = !state.compareBeforeAfter;
        }
        render();
      });
      let draggingSplit = false;
      function updateSplitFromClientX(clientX) {
        const rect = $splitStage.getBoundingClientRect();
        if (rect.width <= 0) return;
        applySplitPct(((clientX - rect.left) / rect.width) * 100);
      }
      $splitStage.addEventListener('pointerdown', (e) => {
        draggingSplit = true;
        try { $splitStage.setPointerCapture(e.pointerId); } catch {}
        updateSplitFromClientX(e.clientX);
      });
      $splitStage.addEventListener('pointermove', (e) => {
        if (!draggingSplit) return;
        updateSplitFromClientX(e.clientX);
      });
      $splitStage.addEventListener('pointerup', () => { draggingSplit = false; });
      $splitStage.addEventListener('pointercancel', () => { draggingSplit = false; });
      $splitHandle.addEventListener('keydown', (e) => {
        const delta = e.shiftKey ? 10 : 2;
        if (e.key === 'ArrowLeft') { e.preventDefault(); applySplitPct(state.splitPct - delta); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); applySplitPct(state.splitPct + delta); }
        else if (e.key === 'Home') { e.preventDefault(); applySplitPct(0); }
        else if (e.key === 'End') { e.preventDefault(); applySplitPct(100); }
      });

      $btnZoom.addEventListener('click', () => {
        state.actualZoom = !state.actualZoom;
        $viewport.classList.toggle('zoom-actual', state.actualZoom);
        $btnZoom.textContent = state.actualZoom ? '缩放：1:1 原图' : '缩放：适应';
        render();
      });
      $btnDownload.addEventListener('click', () => {
        const dlSrc = media;
        if (!dlSrc) return;
        const a = document.createElement('a');
        a.href = dlSrc;
        a.download = /[.]webp(?:[?&#]|$)/i.test(dlSrc) ? 'comfy-scratch-stage.webp' : 'comfy-scratch-stage.png';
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

      const es = sessionToken
        ? new EventSource(withSessionToken('./api/events'))
        : new EventSource('./api/events');
      const types = ['snapshot', 'job_progress', 'preview_frame', 'watchdog_deadlock', 'vram_purged', 'gallery_updated'];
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
