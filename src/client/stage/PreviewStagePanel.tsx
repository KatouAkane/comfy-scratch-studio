import { PresetIllustration } from './PresetIllustration.js';
import { RecipeDiffBar } from './RecipeDiffBar.js';
import { isLoopWebp } from './recipe-diff.js';
import React, { useMemo, useState, useRef } from 'react';
import {
  HARDWARE_TIER_PRESETS,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  type GalleryArtworkRecord,
  type QueueJobRecord,
} from '../../shared/index.js';
import type { StudioStore, StudioStoreSnapshot } from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';
import { DeadlockRecoveryBanner } from './DeadlockRecoveryBanner.js';
import { SplitCurtainCompare } from './SplitCurtainCompare.js';

export interface PreviewStagePanelProps {
  readonly peek?:boolean;
  readonly onDoctor?:()=>void;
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
      return '排队中';
    case 'idle_queued':
      return '闲时待跑';
    case 'submitting':
      return '正在启动';
    case 'running':
      return '生成中';
    case 'succeeded':
      return '已完成';
    case 'failed':
      return '生成失败';
    case 'cancelled':
      return '已取消';
    case 'deadlocked_terminated':
      return '卡死已终止';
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
  peek,onDoctor,
  collapsed = false,
  onToggleCollapsed,
  onFloatWindow,
  onPopoutWindow,
  onToggleFullscreen,
  onSelectJobBroadcast,
}: PreviewStagePanelProps): React.ReactElement {
  const [actualZoom, setActualZoom] = useState(false);

  const activeJob = useMemo(() => pickDisplayedStageJob(snapshot), [snapshot]);

  const activeGalleryEntry = useMemo<GalleryArtworkRecord | null>(() => {
    if (snapshot.selectedGalleryEntryId) {
      const explicit = snapshot.gallery.entries.find(
        (e) => e.entryId === snapshot.selectedGalleryEntryId,
      );
      if (explicit) return explicit;
    }
    if (activeJob) {
      const byJob = snapshot.gallery.entries.find((e) => e.jobId === activeJob.jobId);
      if (byJob) return byJob;
    }
    if (!activeJob && snapshot.gallery.entries.length > 0) {
      return snapshot.gallery.entries[0] ?? null;
    }
    return null;
  }, [snapshot.selectedGalleryEntryId, snapshot.gallery.entries, activeJob]);

  const displayedImageUrl = useMemo(() => {
    if (snapshot.selectedGalleryEntryId && activeGalleryEntry && activeGalleryEntry.imageUrls.length > 0) {
      const idx = Math.min(snapshot.selectedImageIndex, activeGalleryEntry.imageUrls.length - 1);
      return activeGalleryEntry.imageUrls[Math.max(0, idx)] ?? activeGalleryEntry.imageUrls[0] ?? null;
    }
    if (activeJob) {
      if (activeJob.outputImageUrls.length > 0) {
        const idx = Math.min(snapshot.selectedImageIndex, activeJob.outputImageUrls.length - 1);
        return (
          activeGalleryEntry?.imageUrls[Math.max(0, idx)] ??
          activeJob.outputImageUrls[Math.max(0, idx)] ??
          activeJob.outputImageUrls[0] ??
          null
        );
      }
      if (snapshot.livePreview?.jobId === activeJob.jobId) {
        return snapshot.livePreview.previewDataUrl;
      }
      return activeJob.previewDataUrl ?? null;
    }
    if (activeGalleryEntry && activeGalleryEntry.imageUrls.length > 0) {
      const idx = Math.min(snapshot.selectedImageIndex, activeGalleryEntry.imageUrls.length - 1);
      return activeGalleryEntry.imageUrls[Math.max(0, idx)] ?? activeGalleryEntry.imageUrls[0] ?? null;
    }
    return snapshot.livePreview?.previewDataUrl ?? null;
  }, [
    snapshot.selectedGalleryEntryId,
    activeGalleryEntry,
    activeJob,
    snapshot.livePreview,
    snapshot.selectedImageIndex,
  ]);

  const beforeReferenceImageUrl =
    activeGalleryEntry?.beforeReferenceImageUrl ?? activeJob?.beforeReferenceImageUrl ?? null;

  const isLiveRunning =
    !snapshot.selectedGalleryEntryId &&
    (activeJob?.status === 'running' || activeJob?.status === 'submitting');
  const currentStep =
    activeJob && snapshot.livePreview?.jobId === activeJob.jobId && snapshot.livePreview.step > 0
      ? Math.max(activeJob.progressStep, snapshot.livePreview.step)
      : activeJob?.progressStep ?? activeGalleryEntry?.totalSteps ?? 0;
  const totalSteps =
    activeJob?.totalSteps ||
    activeGalleryEntry?.totalSteps ||
    (snapshot.livePreview && snapshot.livePreview.jobId === activeJob?.jobId
      ? snapshot.livePreview.totalSteps
      : 0) ||
    (snapshot.compiled.arch === 'illustrious' ? 24 : 12);
  const progressPercent = isLiveRunning
    ? Math.min(100, Math.max(6, Math.round((currentStep / Math.max(1, totalSteps)) * 100)))
    : activeJob?.status === 'succeeded' || activeGalleryEntry
      ? 100
      : 0;

  const activeSeed = activeGalleryEntry?.seed ?? activeJob?.seed ?? snapshot.compiled.seed;
  const activeArch = activeGalleryEntry?.arch ?? activeJob?.arch ?? snapshot.compiled.arch;

  const activeComparePair = useMemo<{
    readonly imageAUrl: string;
    readonly imageBUrl: string;
    readonly labelA: string;
    readonly labelB: string;
  } | null>(() => {
    if (!displayedImageUrl || isLiveRunning || actualZoom) return null;
    const pinned = snapshot.stageCompare.pinnedAnchorA;
    if (pinned && pinned.imageUrl && pinned.imageUrl !== displayedImageUrl) {
      return {
        imageAUrl: pinned.imageUrl,
        imageBUrl: displayedImageUrl,
        labelA: pinned.labelZh,
        labelB: `B · #${activeSeed}`,
      };
    }
    if (snapshot.stageCompare.compareBeforeAfter && beforeReferenceImageUrl) {
      return {
        imageAUrl: beforeReferenceImageUrl,
        imageBUrl: displayedImageUrl,
        labelA: 'A · 原图',
        labelB: 'B · 成图',
      };
    }
    return null;
  }, [
    displayedImageUrl,
    isLiveRunning,
    actualZoom,
    snapshot.stageCompare.pinnedAnchorA,
    snapshot.stageCompare.compareBeforeAfter,
    beforeReferenceImageUrl,
    activeSeed,
  ]);

  const filmstripItems = useMemo(() => {
    const items: Array<{
      readonly key: string;
      readonly kind: 'job' | 'gallery';
      readonly sourceId: string;
      readonly seed: number;
      readonly status: QueueJobRecord['status'];
      readonly stepLabel: string;
      readonly thumbUrl: string | null;
      readonly isSelected: boolean;
      readonly starred?: boolean;
    }> = [];
    const seenJobIds = new Set<string>();

    for (const job of snapshot.jobs.slice(0, 12)) {
      seenJobIds.add(job.jobId);
      const linked = snapshot.gallery.entries.find((e) => e.jobId === job.jobId);
      const thumbUrl = linked?.imageUrls[0] ?? job.outputImageUrls[0] ?? job.previewDataUrl ?? null;
      const isSelected =
        snapshot.selectedGalleryEntryId !== null
          ? linked?.entryId === snapshot.selectedGalleryEntryId
          : activeJob?.jobId === job.jobId;
      items.push({
        key: `job_${job.jobId}`,
        kind: 'job',
        sourceId: job.jobId,
        seed: job.seed,
        status: job.status,
        stepLabel:
          job.status === 'succeeded'
            ? '成图'
            : job.status === 'deadlocked_terminated'
              ? '已重启'
              : `${job.progressStep}/${job.totalSteps}`,
        thumbUrl,
        isSelected,
        ...(linked?.starred ? { starred: true } : {}),
      });
    }

    for (const entry of snapshot.gallery.entries.slice(0, 12)) {
      if (seenJobIds.has(entry.jobId)) continue;
      items.push({
        key: `gal_${entry.entryId}`,
        kind: 'gallery',
        sourceId: entry.entryId,
        seed: entry.seed,
        status: 'succeeded',
        stepLabel: entry.starred ? '星标' : '画廊',
        thumbUrl: entry.imageUrls[0] ?? null,
        isSelected: activeGalleryEntry?.entryId === entry.entryId && !activeJob,
        starred: entry.starred,
      });
      if (items.length >= 16) break;
    }

    return items;
  }, [
    snapshot.jobs,
    snapshot.gallery.entries,
    snapshot.selectedGalleryEntryId,
    activeJob,
    activeGalleryEntry,
  ]);

  const handleSelectJob = (jobId: string): void => {
    store.selectStageJob(jobId, 0);
    onSelectJobBroadcast?.(jobId);
  };

  const flash = peek && (beforeReferenceImageUrl || snapshot.stageCompare.pinnedAnchorA?.imageUrl);
  const loop = !!displayedImageUrl && isLoopWebp(displayedImageUrl);
  const [still,setStill]=useState<{url:string;data:string}>();
  React.useEffect(()=>{setStill(undefined)},[displayedImageUrl]);
  const paused=loop && still?.url===displayedImageUrl ? still?.data : undefined;
  const stageRef=useRef<HTMLDivElement>(null);
  function freeze() {
    if (paused) return setStill(undefined);
    const img=stageRef.current?.querySelector<HTMLImageElement>('.cs-split-layer-img--b,.cs-stage-img');
    if (!img?.naturalWidth || !displayedImageUrl) return;
    const canvas=document.createElement('canvas');
    canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;
    const ctx=canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(img,0,0);
    setStill({url:displayedImageUrl,data:canvas.toDataURL()});
  }
  const sideB=activeGalleryEntry ?? activeJob ?? undefined;
  const sideA=snapshot.gallery.entries.find(g=>g.imageUrls.includes(activeComparePair?.imageAUrl ?? ''))
    ?? snapshot.jobs.find(j=>j.outputImageUrls.includes(activeComparePair?.imageAUrl ?? ''))
    ?? (activeComparePair?.imageAUrl===beforeReferenceImageUrl ? sideB : undefined);

  const handleDownload = (): void => {
    if (!displayedImageUrl || typeof document === 'undefined') return;
    const anchor = document.createElement('a');
    anchor.href = store.resolveAssetUrl(displayedImageUrl);
    anchor.download = `comfy-scratch-${activeArch}-seed-${activeSeed}.${loop?'webp':'png'}`;
    anchor.click();
  };

  const handleOpenStageInpaint = (): void => {
    if (!displayedImageUrl) return;
    // Wave 2B: refine flow restores the artwork recipe when known and keeps 「先审积木再跑」
    void store.sendImageToInpaintRefine({
      origin: 'stage',
      imageUrl: displayedImageUrl,
      filename: `${activeArch}_seed_${activeSeed}.png`,
      galleryEntryId: activeGalleryEntry?.entryId ?? null,
      seed: typeof activeSeed === 'number' ? activeSeed : null,
    });
  };

  const canSendToConversation =
    snapshot.hostCapabilities.supportsChatBridge &&
    typeof store.getRuntimeBridge().sendPathToConversation === 'function';

  const handleSendStageToConversation = (): void => {
    if (!displayedImageUrl || !canSendToConversation) return;
    const promptBlock = Object.values(snapshot.workspace.blocks).find(
      (b) => b.kind === 'prompt_positive' && !b.disabled,
    );
    const positivePreview =
      activeGalleryEntry?.positivePromptPreview ??
      (typeof promptBlock?.params.text === 'string' ? promptBlock.params.text : '');
    const tierId = activeGalleryEntry?.tier ?? activeJob?.tier ?? snapshot.compiled.tier;
    void store.sendArtworkToConversation({
      title: activeGalleryEntry?.titleZh ?? snapshot.workspace.title ?? `舞台作品 #${activeSeed}`,
      imageUrl: displayedImageUrl,
      workspaceId: activeGalleryEntry?.workspaceId ?? activeGalleryEntry?.workspaceSnapshot?.workspaceId ?? snapshot.workspace.workspaceId,
      ...(typeof activeSeed === 'number' ? { seed: activeSeed } : {}),
      arch: activeArch,
      tier: HARDWARE_TIER_PRESETS[tierId]?.labelZh ?? tierId,
      totalSteps,
      ...(activeGalleryEntry?.baseModelName
        ? { baseModelName: activeGalleryEntry.baseModelName }
        : {}),
      ...(activeGalleryEntry?.loraNames && activeGalleryEntry.loraNames.length > 0
        ? { loraNames: activeGalleryEntry.loraNames }
        : {}),
      ...(positivePreview ? { positivePromptPreview: positivePreview } : {}),
    });
  };

  return (
    <section
      className={`cs-stage-panel cs-stage-panel--${variant} ${collapsed ? 'cs-stage-panel--collapsed' : ''}`}
      aria-label="实时去噪预览舞台"
      ref={stageRef}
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
              {snapshot.health.backendState === 'cold_stopped' ? '待命 · 不占显存' : '就绪'}
            </span>
          )}
        </div>

        <div className="cs-stage-header-actions">
          {variant !== 'pip' && (
            <button
              type="button"
              className="cs-stage-mini-btn"
              data-stage-action="open-gallery"
              title={`打开持久化作品画廊（${snapshot.gallery.entries.length} 件）`}
              aria-label="打开作品画廊"
              onClick={() => store.openGalleryDrawer()}
            >
              <UiIcon name="gallery" size={13} />
            </button>
          )}
          {variant !== 'pip' && onFloatWindow && (
            <button
              type="button"
              className="cs-stage-mini-btn"
              data-stage-action="float"
              title="画中画浮窗"
              aria-label="画中画浮窗"
              onClick={onFloatWindow}
            >
              <UiIcon name="pip" size={13} />
            </button>
          )}
          {onPopoutWindow && (
            <button
              type="button"
              className="cs-stage-mini-btn"
              data-stage-action="popout"
              title="在独立窗口中预览"
              aria-label="在独立窗口中预览"
              onClick={onPopoutWindow}
            >
              <UiIcon name="popout" size={13} />
            </button>
          )}
          {variant !== 'pip' && onToggleFullscreen && (
            <button
              type="button"
              className="cs-stage-mini-btn"
              data-stage-action="fullscreen"
              title="全屏"
              aria-label="全屏"
              onClick={onToggleFullscreen}
            >
              <UiIcon name="fullscreen" size={13} />
            </button>
          )}
          {onToggleCollapsed && (
            <button
              type="button"
              className="cs-stage-mini-btn"
              data-stage-action="collapse-stage"
              title={collapsed ? '展开预览' : '收起预览'}
              aria-label={collapsed ? '展开预览' : '收起预览'}
              aria-expanded={!collapsed}
              onClick={onToggleCollapsed}
            >
              <UiIcon name={variant === 'wide' ? (collapsed ? 'chevron-right' : 'minus') : (collapsed ? 'chevron-down' : 'chevron-up')} size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Dedicated Image Action Sub-Bar (Zero overlap with Stage Header Status Pill) */}
      {displayedImageUrl && !collapsed && (
        <div className="cs-stage-image-bar" data-stage-image-bar="true">
          <div className="cs-stage-image-bar-group">
            {onDoctor && <button className="cs-stage-mini-btn cs-stage-mini-btn--text" data-action="open-symptom-doctor" title="图画崩了或出图异常？点此查看常见症状一键修复" onClick={onDoctor}>画面修复</button>}
            {loop && <button className="cs-stage-mini-btn cs-stage-mini-btn--text" disabled={!!flash} onClick={freeze}>LOOP WEBP · {paused?'继续循环':'暂停定格'}</button>}
            {snapshot.stageCompare.pinnedAnchorA && (
              <button
                type="button"
                className="cs-stage-mini-btn cs-stage-mini-btn--text cs-stage-mini-btn--active"
                data-stage-action="clear-compare-a"
                title="退出 A/B 对比并清除已钉选基准 A"
                onClick={() => store.clearCompareAnchorA()}
              >
                <UiIcon name="split" size={12} />
                <span>退出对比</span>
              </button>
            )}
            {!snapshot.stageCompare.pinnedAnchorA && beforeReferenceImageUrl && !isLiveRunning && (
              <button
                type="button"
                className={`cs-stage-mini-btn cs-stage-mini-btn--text ${
                  snapshot.stageCompare.compareBeforeAfter ? 'cs-stage-mini-btn--active' : ''
                }`}
                data-stage-action="toggle-before-after"
                aria-pressed={snapshot.stageCompare.compareBeforeAfter}
                title="一键拉杆对比原参考图与当前成图"
                onClick={() => store.toggleBeforeAfterCompare()}
              >
                <UiIcon name="split" size={12} />
                <span>对比原图</span>
              </button>
            )}
            {!isLiveRunning && (
              <button
                type="button"
                className="cs-stage-mini-btn cs-stage-mini-btn--text"
                data-stage-action="open-inpaint-painter"
                title="局部精修：载入这张图与原配方，涂抹要修的地方（修手 / 改表情）"
                onClick={handleOpenStageInpaint}
              >
                <UiIcon name="brush" size={12} />
                <span>涂抹重绘</span>
              </button>
            )}
            {!isLiveRunning && canSendToConversation && (
              <button
                type="button"
                className="cs-stage-mini-btn cs-stage-mini-btn--text"
                data-stage-action="send-to-chat"
                title="仅发送纯文本作品路径、Seed 与配方摘要至当前对话（严禁塞入大图字节）"
                onClick={handleSendStageToConversation}
              >
                <UiIcon name="send" size={12} />
                <span>发给当前对话</span>
              </button>
            )}
          </div>
          <div className="cs-stage-image-bar-group">
            <button
              type="button"
              className={`cs-stage-mini-btn cs-stage-mini-btn--text ${actualZoom ? 'cs-stage-mini-btn--active' : ''}`}
              title={actualZoom ? '切换为适应窗口' : '切换为 1:1 原始尺寸'}
              aria-pressed={actualZoom}
              onClick={() => setActualZoom((v) => !v)}
            >
              {actualZoom ? '1:1' : '适应'}
            </button>
            <button
              type="button"
              className="cs-stage-mini-btn"
              title={loop?'下载 WebP':'下载 PNG'}
              aria-label="下载当前成图"
              onClick={handleDownload}
            >
              <UiIcon name="download" size={13} />
            </button>
          </div>
        </div>
      )}

      {/* T016: Active Serial Batch Sweep Progress / Approval Bar */}
      {snapshot.sweep.activeSweep &&
        !collapsed &&
        (snapshot.sweep.activeSweep.status === 'running' ||
          snapshot.sweep.activeSweep.status === 'draft_awaiting_approval' ||
          Boolean(snapshot.sweep.activeSweep.posterImageUrl)) && (
          <div
            className={`cs-stage-sweep-bar cs-stage-sweep-bar--${snapshot.sweep.activeSweep.status}`}
            data-stage-sweep-bar={snapshot.sweep.activeSweep.status}
          >
            <div className="cs-stage-sweep-info">
              <UiIcon
                name={
                  snapshot.sweep.activeSweep.status === 'running'
                    ? 'activity'
                    : snapshot.sweep.activeSweep.status === 'draft_awaiting_approval'
                      ? 'shield'
                      : 'table'
                }
                size={12}
              />
              {snapshot.sweep.activeSweep.status === 'running' ? (
                <span className="cs-mono">
                  批次{' '}
                  {Math.min(
                    snapshot.sweep.activeSweep.totalCells,
                    (snapshot.sweep.activeSweep.currentCellIndex ??
                      snapshot.sweep.activeSweep.completedCount) + 1,
                  )}{' '}
                  / {snapshot.sweep.activeSweep.totalCells} · 串行安全
                </span>
              ) : snapshot.sweep.activeSweep.status === 'draft_awaiting_approval' ? (
                <span>
                  批次草案待确认（{snapshot.sweep.activeSweep.totalCells} 格 · 0 任务入队）
                </span>
              ) : (
                <span>
                  {snapshot.sweep.activeSweep.titleZh}（{snapshot.sweep.activeSweep.succeededCount}/
                  {snapshot.sweep.activeSweep.totalCells} 格）
                </span>
              )}
            </div>
            <div className="cs-stage-sweep-actions">
              <button
                type="button"
                className="cs-stage-mini-btn cs-stage-mini-btn--text"
                data-stage-action="open-sweep-drawer"
                onClick={() => store.openSweepDrawer()}
              >
                {snapshot.sweep.activeSweep.status === 'draft_awaiting_approval'
                  ? '审阅确认'
                  : '查看网格'}
              </button>
              {snapshot.sweep.activeSweep.status === 'running' && (
                <button
                  type="button"
                  className="cs-stage-mini-btn cs-stage-mini-btn--text cs-stage-mini-btn--danger"
                  data-stage-action="cancel-sweep"
                  onClick={() => void store.cancelBatchSweep()}
                >
                  <UiIcon name="stop" size={10} />
                  <span>停止剩余格</span>
                </button>
              )}
            </div>
          </div>
        )}

      {/* Non-intrusive Option B Desktop Pop-out Guide Line */}
      {snapshot.popoutGuideNoticeZh && !collapsed && (
        <div className="cs-stage-guide-line" role="status" data-popout-guide="true">
          <span className="cs-stage-guide-text">
            <UiIcon name="info" size={12} />
            {snapshot.popoutGuideNoticeZh}
          </span>
          <button
            type="button"
            className="cs-stage-guide-close"
            aria-label="关闭提示"
            onClick={() => store.setPopoutGuideNotice(null)}
          >
            <UiIcon name="close" size={11} />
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
            <strong>
              <UiIcon name="eye-check" size={13} />
              积木已就绪，等你确认后生成
            </strong>
            <span>{snapshot.awaitingApprovalNotice.summaryZh}</span>
          </div>
          <div className="cs-approval-actions">
            <button
              type="button"
              className="cs-approval-btn cs-approval-btn--run"
              disabled={!snapshot.compiled.ok || snapshot.isSubmitting}
              onClick={() => void store.submitGenerate('normal')}
            >
              <UiIcon name="play" size={10} />
              确认并生成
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
          data-stage-result={(!flash && displayedImageUrl && !isLiveRunning &&
            (activeJob?.outputImageUrls.includes(displayedImageUrl) || activeGalleryEntry?.imageUrls.includes(displayedImageUrl))) || undefined}
          data-stage-has-image={displayedImageUrl ? 'true' : 'false'}
        >
          {isLiveRunning && (
            <div className="cs-stage-progress-track" role="progressbar" aria-valuenow={progressPercent} aria-valuemin={0} aria-valuemax={100}>
              <div className="cs-stage-progress-fill" style={{ width: `${progressPercent}%` }} />
            </div>
          )}

          {flash ? <><img className="cs-stage-img" src={store.resolveAssetUrl(flash)} alt="原图"/>
            <span className="cs-w4 cs-peek">按住空格 · 预览原图</span></> : activeComparePair ? (
            <SplitCurtainCompare
              imageAUrl={store.resolveAssetUrl(activeComparePair.imageAUrl)}
              imageBUrl={paused ?? store.resolveAssetUrl(activeComparePair.imageBUrl)}
              labelA={activeComparePair.labelA}
              labelB={activeComparePair.labelB}
              splitPct={snapshot.stageCompare.splitPct}
              onChangeSplitPct={(pct) => store.setCompareSplitPct(pct)}
            />
          ) : displayedImageUrl ? (
            <img
              className={`cs-stage-img ${isLiveRunning ? 'cs-stage-img--denoising' : ''}`}
              src={paused ?? store.resolveAssetUrl(displayedImageUrl)}
              alt={
                activeJob || activeGalleryEntry
                  ? `${activeArch} Seed ${activeSeed} 去噪预览`
                  : 'ComfyUI 实时去噪预览'
              }
            />
          ) : (
            <div className="cs-stage-empty">
              {!isLiveRunning ? <PresetIllustration anime={snapshot.compiled.arch === 'illustrious'} /> : <div className="cs-stage-empty-glyph" aria-hidden="true">
                <UiIcon name="image" size={22} />
              </div>}
              {(() => {
                const gpuDisplay = snapshot.health.simulatorMode !== 'disabled'
                  ? '离线演练' : snapshot.health.gpuLabel || '本机显卡';
                const isColdBooting =
                  snapshot.health.backendState === 'cold_stopped' ||
                  snapshot.health.backendState === 'starting' ||
                  snapshot.health.backendState === 'restarting';
                const emptyTitle = !isLiveRunning
                  ? '风格示意 · 尚未出图'
                  : isColdBooting
                    ? '正在启动生图引擎…'
                    : '正在准备第一帧…';
                const emptySub = !isLiveRunning
                  ? snapshot.health.simulatorMode !== 'disabled'
                    ? '离线演练只展示流程。接入引擎后可生成真实图片。'
                    : '在顶栏点「开始出图」，这里会显示生成进度。'
                  : isColdBooting
                    ? `首次启动需把模型载入显存（${gpuDisplay}），就绪后将实时显示去噪画面`
                    : `${gpuDisplay} · 单任务串行 · 成图显影分块 ${RX9070XT_LOCKED_VAE_TILE_SIZE}/${RX9070XT_LOCKED_VAE_OVERLAP} 已锁定`;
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
                <UiIcon name="close" size={11} />
                取消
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
                <details className="cs-stage-vae-lock"><summary>显影</summary>
                  ⬡ Tile {RX9070XT_LOCKED_VAE_TILE_SIZE}/{RX9070XT_LOCKED_VAE_OVERLAP}
                </details>
              </>
            ) : (
              <>
                <span>
                  {snapshot.compiled.arch === 'krea2' ? 'KREA 2' : 'ILLUSTRIOUS'}
                </span>
                <span className="cs-stage-sep">·</span>
                <span>Seed {snapshot.compiled.seed}</span>
                <span className="cs-stage-sep">·</span>
                <details className="cs-stage-vae-lock"><summary>显影</summary>
                  ⬡ Tile {RX9070XT_LOCKED_VAE_TILE_SIZE}/{RX9070XT_LOCKED_VAE_OVERLAP}
                </details>
              </>
            )}
          </div>
        </div>
      )}

      {activeComparePair && !collapsed && !flash && <RecipeDiffBar store={store} a={sideA} b={sideB}/>}
      {/* History Filmstrip Rail (Session Jobs + Persisted Gallery Artworks + Pin-A Compare) */}
      {!collapsed && (
        <div className="cs-stage-filmstrip" aria-label="历史出图胶片条" data-stage-filmstrip="true">
          {filmstripItems.length === 0 ? (
            <span className="cs-stage-filmstrip-empty">
              生成的图片和配方会存入画廊，方便对比或局部重绘。
            </span>
          ) : (
            filmstripItems.map((item) => {
              const isPinnedA = snapshot.stageCompare.pinnedAnchorA?.sourceId === item.sourceId;
              return (
                <div
                  key={item.key}
                  className={`cs-filmstrip-item-wrap ${isPinnedA ? 'cs-filmstrip-item-wrap--pinned' : ''}`}
                >
                  <button
                    type="button"
                    data-filmstrip-job={item.sourceId}
                    className={`cs-filmstrip-item ${item.isSelected ? 'cs-filmstrip-item--active' : ''} cs-filmstrip-item--${item.status}`}
                    onClick={() => {
                      if (item.kind === 'job') handleSelectJob(item.sourceId);
                      else store.selectGalleryArtworkOnStage(item.sourceId, 0);
                    }}
                  >
                    <div className="cs-filmstrip-thumb-box">
                      {item.thumbUrl ? (
                        <img
                          src={store.resolveAssetUrl(item.thumbUrl)}
                          alt={`Seed ${item.seed}`}
                          className="cs-filmstrip-thumb"
                        />
                      ) : (
                        <span className="cs-filmstrip-placeholder">
                          {item.status === 'deadlocked_terminated' ? (
                            <UiIcon name="alert" size={14} />
                          ) : item.status === 'running' ? (
                            '⋯'
                          ) : (
                            <UiIcon name="image" size={14} />
                          )}
                        </span>
                      )}
                    </div>
                    <div className="cs-filmstrip-meta">
                      <span className="cs-mono cs-filmstrip-seed">#{item.seed}</span>
                      <span className="cs-filmstrip-step">{item.stepLabel}</span>
                    </div>
                  </button>

                  {item.thumbUrl && (
                    <button
                      type="button"
                      className={`cs-filmstrip-pin ${isPinnedA ? 'cs-filmstrip-pin--active' : ''}`}
                      data-filmstrip-pin-a={item.sourceId}
                      title={isPinnedA ? '取消基准 A' : '钉为对比基准 A'}
                      aria-label={isPinnedA ? '取消对比基准 A' : `将 #${item.seed} 钉为对比基准 A`}
                      aria-pressed={isPinnedA}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (isPinnedA) {
                          store.clearCompareAnchorA();
                        } else {
                          store.pinCompareAnchorA({
                            sourceId: item.sourceId,
                            labelZh: `A · #${item.seed}`,
                            imageUrl: item.thumbUrl!,
                          });
                        }
                      }}
                    >
                      {isPinnedA ? '对比A' : '设为A'}
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </section>
  );
}
