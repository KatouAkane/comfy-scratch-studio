import React, { useMemo, useState } from 'react';
import {
  HARDWARE_TIER_PRESETS,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  type QueueJobRecord,
} from '../../shared/index.js';
import type { StudioStore, StudioStoreSnapshot } from '../store/index.js';
import { DeadlockRecoveryBanner } from './DeadlockRecoveryBanner.js';

export interface PreviewStagePanelProps {
  readonly variant: 'dock' | 'wide' | 'pip';
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
  readonly collapsed?: boolean;
  readonly onToggleCollapsed?: () => void;
  readonly onFloatWindow?: () => void;
  readonly onPopoutWindow?: () => void;
  readonly onToggleFullscreen?: () => void;
  readonly onSelectJobBroadcast?: (jobId: string) => void;
}

function formatJobStatusZh(status: QueueJobRecord['status']): string {
  switch (status) {
    case 'queued':
      return '排队等待中';
    case 'idle_queued':
      return '闲时队列待跑';
    case 'submitting':
      return '按需冷启 · 提交中';
    case 'running':
      return '实时去噪中';
    case 'succeeded':
      return '出图完成';
    case 'failed':
      return '执行失败';
    case 'cancelled':
      return '已取消';
    case 'deadlocked_terminated':
      return '静默卡死已终止';
  }
}

export function pickDisplayedStageJob(snapshot: StudioStoreSnapshot): QueueJobRecord | null {
  const { jobs, selectedStageJobId } = snapshot;
  if (selectedStageJobId) {
    const matched = jobs.find((j) => j.jobId === selectedStageJobId);
    if (matched) return matched;
  }
  return (
    jobs.find((j) => j.status === 'running' || j.status === 'submitting') ??
    jobs.find((j) => j.outputImageUrls.length > 0) ??
    jobs[0] ??
    null
  );
}

/**
 * Live Denoising Preview Stage (DESIGN_TOKENS.md §5.1–5.2):
 * - Renders progressive WS/SSE preview frames (`previewDataUrl`) and final full-res outputs.
 * - Pins frosted-glass bottom telemetry capsule (`Step X/Y · s/it · Seed · ⬡ Tile 512/64`).
 * - Surfaces amber Watchdog Silent Deadlock recovery banner & review-first approval banner.
 * - Includes scrollable history filmstrip & Fit/1:1 inspect toggle.
 */
export function PreviewStagePanel({
  variant,
  store,
  snapshot,
  collapsed = false,
  onToggleCollapsed,
  onFloatWindow,
  onPopoutWindow,
  onToggleFullscreen,
  onSelectJobBroadcast,
}: PreviewStagePanelProps): React.ReactElement {
  const [actualZoom, setActualZoom] = useState(false);

  const activeJob = useMemo(() => pickDisplayedStageJob(snapshot), [snapshot]);

  const displayedImageUrl = useMemo(() => {
    if (!activeJob) {
      return snapshot.livePreview?.previewDataUrl ?? null;
    }
    if (activeJob.outputImageUrls.length > 0) {
      const idx = Math.min(snapshot.selectedImageIndex, activeJob.outputImageUrls.length - 1);
      return activeJob.outputImageUrls[Math.max(0, idx)] ?? activeJob.outputImageUrls[0] ?? null;
    }
    if (snapshot.livePreview?.jobId === activeJob.jobId) {
      return snapshot.livePreview.previewDataUrl;
    }
    return activeJob.previewDataUrl ?? null;
  }, [activeJob, snapshot.livePreview, snapshot.selectedImageIndex]);

  const isLiveRunning =
    activeJob?.status === 'running' || activeJob?.status === 'submitting';
  const currentStep =
    activeJob && snapshot.livePreview?.jobId === activeJob.jobId && snapshot.livePreview.step > 0
      ? Math.max(activeJob.progressStep, snapshot.livePreview.step)
      : activeJob?.progressStep ?? 0;
  const totalSteps =
    activeJob?.totalSteps ||
    (snapshot.livePreview && snapshot.livePreview.jobId === activeJob?.jobId
      ? snapshot.livePreview.totalSteps
      : 0) ||
    (snapshot.compiled.arch === 'illustrious' ? 24 : 12);
  const progressPercent = isLiveRunning
    ? Math.min(100, Math.max(6, Math.round((currentStep / Math.max(1, totalSteps)) * 100)))
    : activeJob?.status === 'succeeded'
      ? 100
      : 0;

  const handleSelectJob = (jobId: string): void => {
    store.selectStageJob(jobId, 0);
    onSelectJobBroadcast?.(jobId);
  };

  const handleDownload = (): void => {
    if (!displayedImageUrl || typeof document === 'undefined') return;
    const anchor = document.createElement('a');
    anchor.href = displayedImageUrl;
    anchor.download = activeJob
      ? `comfy-scratch-${activeJob.arch}-seed-${activeJob.seed}.png`
      : 'comfy-scratch-output.png';
    anchor.click();
  };

  return (
    <section
      className={`cs-stage-panel cs-stage-panel--${variant} ${collapsed ? 'cs-stage-panel--collapsed' : ''}`}
      aria-label="实时去噪预览舞台"
      data-stage-variant={variant}
    >
      {/* Stage Header */}
      <div className="cs-stage-header">
        <div className="cs-stage-header-left">
          <span className="cs-stage-title">实时去噪舞台</span>
          {activeJob ? (
            <span
              className={`cs-stage-status-pill cs-stage-status-pill--${activeJob.status}`}
              data-stage-job-status={activeJob.status}
            >
              <span className="cs-stage-status-dot" aria-hidden="true" />
              {isLiveRunning
                ? `${formatJobStatusZh(activeJob.status)} ${currentStep}/${totalSteps}`
                : formatJobStatusZh(activeJob.status)}
            </span>
          ) : (
            <span className="cs-stage-status-pill cs-stage-status-pill--idle">
              <span className="cs-stage-status-dot" aria-hidden="true" />
              {snapshot.health.backendState === 'cold_stopped' ? '0MB 冷态待命' : '舞台就绪'}
            </span>
          )}
        </div>

        <div className="cs-stage-header-actions">
          {displayedImageUrl && !collapsed && (
            <>
              <button
                type="button"
                className={`cs-stage-mini-btn ${actualZoom ? 'cs-stage-mini-btn--active' : ''}`}
                title="切换适应窗口 / 1:1 原图查看"
                onClick={() => setActualZoom((v) => !v)}
              >
                {actualZoom ? '1:1' : '适应'}
              </button>
              <button
                type="button"
                className="cs-stage-mini-btn"
                title="下载当前成图 PNG"
                onClick={handleDownload}
              >
                ⬇
              </button>
            </>
          )}
          {variant !== 'pip' && onFloatWindow && (
            <button
              type="button"
              className="cs-stage-mini-btn"
              data-stage-action="float"
              title="浮窗 (Float)"
              onClick={onFloatWindow}
            >
              ⧉
            </button>
          )}
          {onPopoutWindow && (
            <button
              type="button"
              className="cs-stage-mini-btn"
              data-stage-action="popout"
              title="独立窗口 (Pop-out)"
              onClick={onPopoutWindow}
            >
              ↗
            </button>
          )}
          {variant !== 'pip' && onToggleFullscreen && (
            <button
              type="button"
              className="cs-stage-mini-btn"
              data-stage-action="fullscreen"
              title="全屏切换"
              onClick={onToggleFullscreen}
            >
              ⛶
            </button>
          )}
          {variant === 'dock' && onToggleCollapsed && (
            <button
              type="button"
              className="cs-stage-mini-btn"
              data-stage-action="collapse-stage"
              title={collapsed ? '展开预览舞台' : '折叠预览舞台'}
              onClick={onToggleCollapsed}
            >
              {collapsed ? '▾' : '▴'}
            </button>
          )}
        </div>
      </div>

      {/* Non-intrusive Option B Desktop Pop-out Guide Line */}
      {snapshot.popoutGuideNoticeZh && !collapsed && (
        <div className="cs-stage-guide-line" role="status" data-popout-guide="true">
          <span className="cs-stage-guide-text">💡 {snapshot.popoutGuideNoticeZh}</span>
          <button
            type="button"
            className="cs-stage-guide-close"
            aria-label="关闭提示"
            onClick={() => store.setPopoutGuideNotice(null)}
          >
            ✕
          </button>
        </div>
      )}

      {/* Watchdog Silent Deadlock Recovery Bar(s) (DESIGN_TOKENS.md §5.2) */}
      {snapshot.recoveryOffers.length > 0 && !collapsed && (
        <div className="cs-stage-recovery-stack">
          {snapshot.recoveryOffers.map((offer) => (
            <DeadlockRecoveryBanner
              key={offer.jobId}
              offer={offer}
              busy={snapshot.isSubmitting}
              {...(snapshot.health.hardwareProfile === 'cuda_nvidia' && snapshot.health.gpuLabel
                ? { gpuLabel: snapshot.health.gpuLabel }
                : {})}
              onRetryDowngrade={(jobId) => void store.retryDeadlockedJob(jobId, 'downgrade')}
              onRetrySameTier={(jobId) => void store.retryDeadlockedJob(jobId, 'same_tier')}
              onDismiss={(jobId) => store.dismissRecoveryOffer(jobId)}
            />
          ))}
        </div>
      )}

      {/* Awaiting User Approval Banner (Agent called comfy_generate_submit under review_first) */}
      {snapshot.awaitingApprovalNotice && !collapsed && (
        <div className="cs-approval-banner" role="status" data-awaiting-approval="true">
          <div className="cs-approval-copy">
            <strong>🔍 待人工审阅积木（已拦截静默出图）</strong>
            <span>{snapshot.awaitingApprovalNotice.summaryZh}</span>
          </div>
          <div className="cs-approval-actions">
            <button
              type="button"
              className="cs-approval-btn cs-approval-btn--run"
              disabled={!snapshot.compiled.ok || snapshot.isSubmitting}
              onClick={() => void store.submitGenerate('normal')}
            >
              ▶ 确认无误 · 立即生成
            </button>
            <button
              type="button"
              className="cs-approval-btn"
              onClick={() => store.dismissAwaitingApproval()}
            >
              稍后
            </button>
          </div>
        </div>
      )}

      {/* Live Denoising / Output Viewport */}
      {!collapsed && (
        <div
          className={`cs-stage-viewport ${actualZoom ? 'cs-stage-viewport--actual' : ''}`}
          data-stage-has-image={displayedImageUrl ? 'true' : 'false'}
        >
          {isLiveRunning && (
            <div className="cs-stage-progress-track" role="progressbar" aria-valuenow={progressPercent} aria-valuemin={0} aria-valuemax={100}>
              <div className="cs-stage-progress-fill" style={{ width: `${progressPercent}%` }} />
            </div>
          )}

          {displayedImageUrl ? (
            <img
              className={`cs-stage-img ${isLiveRunning ? 'cs-stage-img--denoising' : ''}`}
              src={displayedImageUrl}
              alt={
                activeJob
                  ? `${activeJob.arch} Seed ${activeJob.seed} 去噪预览`
                  : 'ComfyUI 实时去噪预览'
              }
            />
          ) : (
            <div className="cs-stage-empty">
              <div className="cs-stage-empty-glyph" aria-hidden="true">
                <span className="cs-stage-empty-hex">⬡</span>
              </div>
              {(() => {
                const gpuDisplay =
                  snapshot.health.gpuLabel ||
                  (snapshot.health.hardwareProfile === 'cuda_nvidia'
                    ? 'NVIDIA CUDA'
                    : 'RX 9070 XT 16G');
                const isColdBooting =
                  snapshot.health.backendState === 'cold_stopped' ||
                  snapshot.health.backendState === 'starting' ||
                  snapshot.health.backendState === 'restarting';
                const emptyTitle = !isLiveRunning
                  ? `实时去噪舞台已就绪 · ${gpuDisplay}`
                  : isColdBooting
                    ? `正在按需冷启 ComfyUI 后端（${gpuDisplay}），请稍候…`
                    : `正在编码提示词并准备首帧去噪（${gpuDisplay}）…`;
                const emptySub = !isLiveRunning
                  ? `当前档位：${HARDWARE_TIER_PRESETS[snapshot.compiled.tier].labelZh} · 点击顶栏「▶ 生成」或由 DeepSeek 拼装积木`
                  : isColdBooting
                    ? `首次启动需加载模型权重至显存，就绪后将实时推送去噪画面 · 串行队列 (concurrency=1)`
                    : `串行队列 (concurrency=1) · VAE Tiled 硬锁 ${RX9070XT_LOCKED_VAE_TILE_SIZE}/${RX9070XT_LOCKED_VAE_OVERLAP}`;
                return (
                  <>
                    <strong className="cs-stage-empty-title">{emptyTitle}</strong>
                    <p className="cs-stage-empty-sub">{emptySub}</p>
                  </>
                );
              })()}
            </div>
          )}

          {/* Cancel Button while job is running/queued */}
          {activeJob &&
            (activeJob.status === 'running' ||
              activeJob.status === 'submitting' ||
              activeJob.status === 'queued') && (
              <button
                type="button"
                className="cs-stage-cancel-btn"
                title="取消当前任务"
                onClick={() => void store.cancelJob(activeJob.jobId)}
              >
                ✕ 取消
              </button>
            )}

          {/* Multi-output image selector pills */}
          {activeJob && activeJob.outputImageUrls.length > 1 && (
            <div className="cs-stage-multi-nav">
              {activeJob.outputImageUrls.map((_url, index) => (
                <button
                  key={index}
                  type="button"
                  className={`cs-stage-multi-dot ${snapshot.selectedImageIndex === index ? 'cs-stage-multi-dot--active' : ''}`}
                  onClick={() => store.setSelectedImageIndex(index)}
                >
                  {index + 1}
                </button>
              ))}
            </div>
          )}

          {/* Frosted-glass bottom telemetry capsule (DESIGN_TOKENS.md §5.2) */}
          <div className="cs-stage-telemetry cs-mono" data-stage-telemetry="true">
            {activeJob ? (
              <>
                <span className={`cs-stage-arch-tag cs-stage-arch-tag--${activeJob.arch}`}>
                  {activeJob.arch === 'krea2' ? 'KREA 2' : 'ILLUSTRIOUS'}
                </span>
                <span>
                  Step {currentStep}/{totalSteps}
                </span>
                <span className="cs-stage-sep">·</span>
                <span>
                  {typeof activeJob.secPerIter === 'number'
                    ? `${activeJob.secPerIter.toFixed(2)} s/it`
                    : formatJobStatusZh(activeJob.status)}
                </span>
                <span className="cs-stage-sep">·</span>
                <span>Seed {activeJob.seed}</span>
                <span className="cs-stage-sep">·</span>
                <span className="cs-stage-vae-lock">
                  ⬡ Tile {RX9070XT_LOCKED_VAE_TILE_SIZE}/{RX9070XT_LOCKED_VAE_OVERLAP}
                </span>
              </>
            ) : (
              <>
                <span>
                  {snapshot.compiled.arch === 'krea2' ? 'KREA 2' : 'ILLUSTRIOUS'}
                </span>
                <span className="cs-stage-sep">·</span>
                <span>Seed {snapshot.compiled.seed}</span>
                <span className="cs-stage-sep">·</span>
                <span className="cs-stage-vae-lock">
                  ⬡ Tile {RX9070XT_LOCKED_VAE_TILE_SIZE}/{RX9070XT_LOCKED_VAE_OVERLAP}
                </span>
              </>
            )}
          </div>
        </div>
      )}

      {/* History Filmstrip Rail */}
      {!collapsed && (
        <div className="cs-stage-filmstrip" aria-label="历史出图胶片条" data-stage-filmstrip="true">
          {snapshot.jobs.length === 0 ? (
            <span className="cs-stage-filmstrip-empty">
              历史出图胶片条 · 每次生成自动记录 Seed / 档位 / 成图，结束后自动 Auto-Purge 释放显存
            </span>
          ) : (
            snapshot.jobs.slice(0, 12).map((job) => {
              const thumbUrl = job.outputImageUrls[0] ?? job.previewDataUrl ?? null;
              const isSelected = activeJob?.jobId === job.jobId;
              return (
                <button
                  key={job.jobId}
                  type="button"
                  data-filmstrip-job={job.jobId}
                  className={`cs-filmstrip-item ${isSelected ? 'cs-filmstrip-item--active' : ''} cs-filmstrip-item--${job.status}`}
                  onClick={() => handleSelectJob(job.jobId)}
                >
                  <div className="cs-filmstrip-thumb-box">
                    {thumbUrl ? (
                      <img src={thumbUrl} alt={`Seed ${job.seed}`} className="cs-filmstrip-thumb" />
                    ) : (
                      <span className="cs-filmstrip-placeholder">
                        {job.status === 'deadlocked_terminated'
                          ? '⚠'
                          : job.status === 'running'
                            ? '⋯'
                            : '⬡'}
                      </span>
                    )}
                  </div>
                  <div className="cs-filmstrip-meta">
                    <span className="cs-mono cs-filmstrip-seed">#{job.seed}</span>
                    <span className="cs-filmstrip-step">
                      {job.status === 'succeeded'
                        ? '成图'
                        : job.status === 'deadlocked_terminated'
                          ? '已重启'
                          : `${job.progressStep}/${job.totalSteps}`}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      )}
    </section>
  );
}
