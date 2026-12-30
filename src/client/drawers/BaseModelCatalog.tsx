import React, { useMemo, useState } from 'react';
import {
  BOOTSTRAP_MODEL_CATEGORIES,
  CURATED_BASE_MODEL_PACKS,
  computeDeduplicatedSelectionPlan,
  type BootstrapModelPackId,
  type HydratedModelPackCard,
} from '../../shared/index.js';
import type { EnvModelCategoryFilter } from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';
import { stripEmoji, stripLeadingEmoji } from '../scratch/display-copy.js';
import type { EnvironmentSetupDrawerProps } from './EnvironmentSetupDrawer.js';
import { formatBytesHuman } from './env-format.js';

const fitLabels = {
  recommended_best: '优先推荐',
  smooth_fit: '适配',
  blackwell_exclusive: '需 Blackwell',
  swap_warning: '注意限制',
};

export function BaseModelCatalog({ store, snapshot }: EnvironmentSetupDrawerProps) {
  const { env } = snapshot;
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [showFullCatalog, setShowFullCatalog] = useState(false);
  const expanded = showFullCatalog || env.categoryFilter !== 'recommended_for_gpu';
  const displayPacks: readonly HydratedModelPackCard[] = useMemo(() => {
    const baseList: readonly HydratedModelPackCard[] =
      env.curatedPacks.length > 0
        ? env.curatedPacks
        : CURATED_BASE_MODEL_PACKS.map((p) => ({
            ...p,
            missingFiles: p.files,
            downloadRouteTier: p.files.every(file => file.modelscopeUrl) ? 'domestic_direct' as const : 'cross_border_fallback' as const,
            installed: false,
            partiallyInstalledCount: 0,
            missingBytesToDownload: p.nominalTotalBytes,
            deduplicatedSharedBytesSaved: 0,
            fitBadgeKind: 'smooth_fit' as const,
            fitBadgeZh: '待检测',
            defaultRecommended: true,
          }));

    if (!expanded) {
      const featured = ['illustrious_xl_v20', 'realvis_xl_v50', 'dreamshaper_xl_lightning'];
      const picks = featured.flatMap(id => baseList.filter(pack => pack.packId === id));
      return [...picks, ...baseList.filter(p => !picks.includes(p) && p.minVramGbRecommended <= 8)].slice(0, 3);
    }
    if (env.categoryFilter === 'all') return baseList;
    if (env.categoryFilter === 'recommended_for_gpu') return baseList.filter(p => p.defaultRecommended || p.installed);
    return baseList.filter(p => p.category === env.categoryFilter);
  }, [env.curatedPacks, env.categoryFilter, expanded]);

  const selectionTotals = useMemo(
    () =>
      computeDeduplicatedSelectionPlan({
        selectedPackIds: env.selectedPackIds,
        installedFiles: env.localModels,
      }),
    [env.selectedPackIds, env.localModels],
  );

  const activeJob = env.job;
  const isJobRunning = activeJob?.status === 'running';
  const pendingTicket =
    activeJob?.status === 'awaiting_confirmation' ? activeJob.ticket : null;
  const categoryButtons: ReadonlyArray<{ id: EnvModelCategoryFilter; label: string }> = [
    { id: 'recommended_for_gpu', label: '按显卡推荐' },
    { id: 'all', label: `全部 (${CURATED_BASE_MODEL_PACKS.length})` },
    ...BOOTSTRAP_MODEL_CATEGORIES.map((c) => ({ id: c.id, label: stripLeadingEmoji(c.labelZh) })),
  ];
  if (env.activeTab !== 'bootstrap') return null;
  return (
    <div className="cs-env-section">
      {/* Mode Switcher: Full Engine vs Models-Only */}
      <div className="cs-env-mode-card">
        <div className="cs-env-mode-row">
          <button
            type="button"
            data-bootstrap-mode="full_engine_and_models"
            className={`cs-env-mode-btn ${
              env.bootstrapMode === 'full_engine_and_models' ? 'cs-env-mode-btn--active' : ''
            }`}
            onClick={() => store.setEnvBootstrapMode('full_engine_and_models')}
          >
            <strong>
              <UiIcon name="bolt" size={12} />
              全新安装：引擎 + 底座
            </strong>
            <span>自动安装引擎和适配显卡的加速组件，无需预装 Python</span>
          </button>
          <button
            type="button"
            data-bootstrap-mode="models_only"
            className={`cs-env-mode-btn ${
              env.bootstrapMode === 'models_only' ? 'cs-env-mode-btn--active' : ''
            }`}
            onClick={() => store.setEnvBootstrapMode('models_only')}
          >
            <strong>
              <UiIcon name="download" size={12} />
              仅补装底座模型
            </strong>
            <span>已有 ComfyUI（含秋叶包）时只下载勾选的模型，支持断点续传</span>
          </button>
        </div>

        {env.bootstrapMode === 'full_engine_and_models' && (
          <div className="cs-env-disk-box">
            <div className="cs-env-disk-label">
              <span>安装位置（无需预装 Python / Git / 7-Zip）</span>
              {env.report?.dshBundledPythonReady && (
                <span className="cs-env-ok-text">✓ 已找到内置 Python 3.12</span>
              )}
            </div>
            {env.report && env.report.diskVolumes.length > 0 && (
              <div className="cs-env-vol-pills">
                {env.report.diskVolumes.map((vol) => (
                  <button
                    key={vol.mountPath}
                    type="button"
                    className={`cs-pill cs-pill--vol ${
                      env.targetRootDirInput.toUpperCase().startsWith(vol.mountPath.slice(0, 2).toUpperCase())
                        ? 'cs-pill--vol-active'
                        : ''
                    }`}
                    onClick={() => store.setEnvTargetRootDir(vol.defaultInstallRoot)}
                  >
                    {vol.mountPath} 剩余 {formatBytesHuman(vol.freeBytes)}
                    {vol.recommended ? ' · 推荐' : ''}
                  </button>
                ))}
              </div>
            )}
            <input
              type="text"
              className="cs-env-input cs-mono"
              aria-label="部署目标根目录"
              placeholder="例如 D:\DSH-ComfyUI"
              value={env.targetRootDirInput}
              onChange={(e) => store.setEnvTargetRootDir(e.target.value)}
            />
            <label className="cs-env-manual-field">
              <span className="cs-env-manual-label">本地离线 ComfyUI-0.3.27.zip 路径（可选）</span>
              <input className="cs-env-input cs-env-path cs-mono" data-testid="bootstrap-local-zip-input"
                value={env.localReleaseZipPath ?? ''} placeholder="留空自动下载官方归档"
                onChange={e => store.setLocalReleaseZipPath(e.target.value)} />
            </label>
            {env.report?.detectedGpu.limitationReasonZh && (
              <div className="cs-env-warn-inline">
                <UiIcon name="info" size={12} /> {env.report.detectedGpu.limitationReasonZh}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="cs-env-quick-bar">
        <strong>{expanded ? '全部底座与工具' : '本机 8GB 精选 3 款'}</strong>
        <button type="button" className="cs-toolbar-btn" data-action="toggle-model-catalog" aria-expanded={expanded}
          onClick={() => {
            setShowFullCatalog(!expanded);
            store.setEnvCategoryFilter(expanded ? 'recommended_for_gpu' : 'all');
          }}>
          {expanded ? '收起到精选' : '展开全部 ' + CURATED_BASE_MODEL_PACKS.length + ' 款'}
        </button>
      </div>
      {expanded && <>
      <div className="cs-env-quick-bar">
        <span className="cs-env-quick-label">快捷组合：</span>
        <button
          type="button"
          className="cs-pill cs-pill--mini"
          onClick={() => store.selectQuickPackBundle('gpu_recommended')}
        >
          按本机显卡推荐
        </button>
        <button
          type="button"
          className="cs-pill cs-pill--mini"
          onClick={() => store.selectQuickPackBundle('anime_starter')}
        >
          二次元双强组合
        </button>
        <button
          type="button"
          className="cs-pill cs-pill--mini"
          onClick={() => store.selectQuickPackBundle('photoreal_oriental')}
        >
          写实 + 国风组合
        </button>
        {env.bootstrapMode === 'full_engine_and_models' && (
          <button
            type="button"
            className="cs-pill cs-pill--mini"
            onClick={() => store.selectQuickPackBundle('engine_only')}
          >
            仅装引擎（不含底座）
          </button>
        )}
      </div>

      {/* 5-Category Filter Bar */}
      <div className="cs-env-cat-bar" role="group" aria-label="底座模型分类筛选">
        {categoryButtons.map((btn) => (
          <button
            key={btn.id}
            type="button"
            data-pack-cat={btn.id}
            className={`cs-env-cat-pill ${
              env.categoryFilter === btn.id ? 'cs-env-cat-pill--active' : ''
            }`}
            onClick={() => store.setEnvCategoryFilter(btn.id)}
          >
            {btn.label}
          </button>
        ))}
      </div>

      </>}
      <div className="cs-env-pack-grid">
        {displayPacks.map((pack) => {
          const fit = stripEmoji(pack.fitBadgeZh);
          const domestic = pack.downloadRouteTier === 'domestic_direct';
          const checked = env.selectedPackIds.includes(pack.packId);
          return (
            <div
              key={pack.packId}
              data-pack-card={pack.packId}
              className={`cs-env-pack-card ${
                pack.installed
                  ? 'cs-env-pack-card--installed'
                  : checked
                    ? 'cs-env-pack-card--selected'
                    : ''
              }`}
            >
              <label className="cs-env-pack-check">
                {!pack.installed ? (
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={isJobRunning}
                    onChange={() => store.toggleSelectedModelPack(pack.packId)}
                  />
                ) : (
                  <span className="cs-env-installed-dot" title="全部模型文件已在本地就绪">
                    <UiIcon name="check" size={12} />
                  </span>
                )}
                <strong className="cs-env-pack-title">{pack.titleZh}</strong>
              </label>
              <div className="cs-env-route">
                <span className={`cs-env-fit cs-env-fit--${pack.fitBadgeKind}`} title={fit} aria-label={fit}>
                  {fit.length <= 9 ? fit : fitLabels[pack.fitBadgeKind]}
                </span>
                <span className="cs-env-fit" title={domestic ? '魔搭国内直连' : '跨境源 · 可本地导入'}>
                  {domestic ? '魔搭直连' : '跨境源'}
                </span>
              </div>

              <p className="cs-env-pack-desc">{pack.subtitleZh}</p>

              <div className="cs-env-pack-meta">
                <div className="cs-env-pack-tags">
                  {pack.styleTagsZh.join(' · ')}
                  {pack.requiresCustomNodeId === 'comfyui_gguf' && (
                    <button
                      type="button"
                      className="cs-shield-strip-toggle"
                      title="点击前往扩展节点页一键安装/启用 ComfyUI-GGUF"
                      onClick={() => store.setEnvTab('nodes')}
                    >
                      <UiIcon name="puzzle" size={10} />
                      <span>需启用 ComfyUI-GGUF</span>
                    </button>
                  )}
                </div>

                <div className="cs-env-pack-size">
                  {pack.installed ? (
                    <span className="cs-env-ok-text">本地已就绪</span>
                  ) : (
                    <>
                      <span className="cs-mono">
                        需下载 {formatBytesHuman(pack.missingBytesToDownload)}
                      </span>
                      {pack.deduplicatedSharedBytesSaved > 0 && (
                        <span className="cs-mono">
                          共用文件省 {formatBytesHuman(pack.deduplicatedSharedBytesSaved)}
                        </span>
                      )}
                    </>
                  )}
                </div>
              </div>

              {!pack.installed && (
                <details className="cs-env-import">
                  <summary data-import-pack-toggle={pack.packId}>导入本地已下载权重</summary>
                  {pack.missingFiles.map((file) => (
                    <form key={file.artifactKey} onSubmit={(event) => {
                      event.preventDefault();
                      const source = new FormData(event.currentTarget).get('sourceFilePath');
                      if (typeof source === 'string' && source.trim()) {
                        void store.importLocalModelWeight(file.artifactKey, source.trim());
                      }
                    }}>
                      <label>
                        <span className="cs-mono">{file.filename}</span>
                        <input className="cs-env-input cs-mono" name="sourceFilePath" required
                          placeholder="本地文件绝对路径" spellCheck={false} disabled={env.isApplying || isJobRunning} />
                      </label>
                      <button type="submit" disabled={env.isApplying || isJobRunning}>核验并导入</button>
                    </form>
                  ))}
                </details>
              )}

              {pack.installed && pack.canvasBinding && (
                <div className="cs-env-pack-actions">
                  <button
                    type="button"
                    data-use-pack={pack.packId}
                    className="cs-env-use-btn"
                    onClick={() => void store.applyBasePackToCanvas(pack.packId as BootstrapModelPackId)}
                  >
                    <UiIcon name="sparkle" size={12} />
                    用作画布底座（含推荐参数）
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Confirmation Ticket & 6-Stage Live Progress Box */}
      <div className="cs-env-action-box">
        {env.selectedPackIds.filter(id => !displayPacks.some(p => p.packId === id)).map(id => (
          <div key={id} className="cs-env-quick-bar" data-hidden-selection={id}>
            <span>列表外已选 · {CURATED_BASE_MODEL_PACKS.find(p => p.packId === id)?.titleZh ?? id}</span>
            <button type="button" className="cs-toolbar-btn" disabled={isJobRunning}
              onClick={() => store.toggleSelectedModelPack(id)}>取消选择</button>
          </div>
        ))}
        <div className="cs-env-summary-line">
          <span>
            已选 <strong>{env.selectedPackIds.length}</strong> 款模型包 · 需下载{' '}
            <strong className="cs-mono">
              {formatBytesHuman(selectionTotals.modelsDownloadBytes)}
            </strong>
            {selectionTotals.deduplicatedSavedBytes > 0 && (
              <em className="cs-env-dedupe-inline">
                （共用文件已省 {formatBytesHuman(selectionTotals.deduplicatedSavedBytes)}）
              </em>
            )}
          </span>
          {!isJobRunning && (
            <button
              type="button"
              data-action="prepare-bootstrap-plan"
              disabled={env.isApplying}
              className="cs-run-btn cs-run-btn--ready"
              onClick={() => void store.prepareBootstrapTicket()}
            >
              {env.isApplying ? (
                '正在检查磁盘空间与下载源…'
              ) : (
                <>
                  <UiIcon name="download" size={12} />
                  {env.bootstrapMode === 'models_only' ? '生成下载确认单' : '生成部署确认单'}
                </>
              )}
            </button>
          )}
        </div>

        {pendingTicket && (
          <div className="cs-env-ticket-card" data-testid="bootstrap-approval-ticket">
            <div className="cs-env-ticket-head">
              <strong>
                <UiIcon name="lock" size={12} />
                下载确认单 · 需你手动确认（不会后台静默下载，严格校验 .safetensors / .gguf 魔数）
              </strong>
              <span className="cs-mono">安装到：{pendingTicket.targetRootDir}</span>
              {pendingTicket.localReleaseZipPath && <span className="cs-mono">离线归档：{pendingTicket.localReleaseZipPath}</span>}
            </div>
            <div className="cs-env-ticket-grid">
              <span>显卡与档位：{pendingTicket.gpuModelName} ({pendingTicket.effectiveHardwareProfile})</span>
              <span>
                预计总占用：
                {formatBytesHuman(pendingTicket.totalRequiredBytes)}（引擎{' '}
                {formatBytesHuman(pendingTicket.engineEstimatedBytes)} + 模型{' '}
                {formatBytesHuman(pendingTicket.modelsDownloadBytes)}）
              </span>
              <span>{pendingTicket.diskCheckSummaryZh}</span>
              <span>
                <UiIcon name="globe" size={12} />
                {pendingTicket.mirrorStatus.noticeZh}
              </span>
            </div>
            <div className="cs-env-ticket-cta">
              <button
                type="button"
                data-action="confirm-start-bootstrap"
                disabled={!pendingTicket.diskSpaceSufficient || env.isApplying}
                className="cs-run-btn cs-run-btn--ready"
                onClick={() => void store.confirmAndStartBootstrap()}
              >
                <UiIcon name="check" size={12} />
                确认并开始（支持断点续传）
              </button>
            </div>
          </div>
        )}

        {activeJob && activeJob.status !== 'awaiting_confirmation' && activeJob.status !== 'idle' && (
          <div className="cs-env-progress-card" data-bootstrap-status={activeJob.status}>
            <div className="cs-env-prog-head">
              <strong>
                <UiIcon
                  name={
                    activeJob.status === 'running'
                      ? 'refresh'
                      : activeJob.status === 'completed'
                        ? 'check'
                        : activeJob.status === 'cancelled'
                          ? 'clock'
                          : 'alert'
                  }
                  size={12}
                />
                {activeJob.status === 'running'
                  ? `正在安装 (${activeJob.overallPercent}%)`
                  : activeJob.status === 'completed'
                    ? '安装与下载已全部完成'
                    : activeJob.status === 'cancelled'
                      ? '已暂停（进度已保留）'
                      : '安装已中断'}
              </strong>
              <div className="cs-env-prog-right">
                {activeJob.speedBytesPerSec > 0 && (
                  <span className="cs-mono">
                    {formatBytesHuman(activeJob.speedBytesPerSec)}/s
                  </span>
                )}
                {activeJob.status === 'running' && (
                  <button
                    type="button"
                    className="cs-pill cs-pill--action"
                    onClick={() => void store.cancelActiveBootstrapJob()}
                  >
                    暂停（保留进度）
                  </button>
                )}
              </div>
            </div>

            <div className="cs-env-prog-bar">
              <div
                className="cs-env-prog-fill"
                style={{ width: `${activeJob.overallPercent}%` }}
              />
            </div>

            <div className="cs-env-stage-list">
              {activeJob.stages.map((st) => (
                <div key={st.stageId} className={`cs-env-stage cs-env-stage--${st.status}`}>
                  <span>
                    {st.status === 'completed' || st.status === 'skipped'
                      ? '✓'
                      : st.status === 'running'
                        ? '⟳'
                        : st.status === 'failed'
                          ? '✗'
                          : '○'}{' '}
                    {st.labelZh}
                  </span>
                  {st.detailZh && <em className="cs-env-stage-detail">{st.detailZh}</em>}
                </div>
              ))}
            </div>

            {activeJob.logTail.length > 0 && (
              <div className="cs-env-logs-wrap">
                <button
                  type="button"
                  className="cs-tv-btn"
                  onClick={() => setLogsExpanded((v) => !v)}
                >
                  {logsExpanded ? '收起实时日志' : `查看实时日志 (${activeJob.logTail.length} 行)`}
                </button>
                {logsExpanded && (
                  <pre className="cs-env-log-pre cs-mono">
                    {activeJob.logTail.join('\n')}
                  </pre>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
