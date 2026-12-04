import React, { useMemo, useState } from 'react';
import {
  BOOTSTRAP_MODEL_CATEGORIES,
  CURATED_BASE_MODEL_PACKS,
  SANDBOX_DISPLAY_NAME_ZH,
  computeDeduplicatedSelectionPlan,
  type BootstrapModelPackId,
  type DetectedGpuVendor,
  type HydratedModelPackCard,
} from '../../shared/index.js';
import type {
  EnvModelCategoryFilter,
  StudioStore,
  StudioStoreSnapshot,
} from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';

export interface EnvironmentSetupDrawerProps {
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
}

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

function formatBytesHuman(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  if (bytes >= 0.95 * GB) {
    return `${(bytes / GB).toFixed(2)} GB`;
  }
  return `${Math.max(1, Math.round(bytes / MB))} MB`;
}

function formatOwnershipBadge(mode: string | undefined): { label: string; cls: string } {
  switch (mode) {
    case 'external_attached':
      return { label: '已和平附着外部实例 (:8188)', cls: 'cs-env-badge--attached' };
    case 'managed_child':
      return { label: '本地真机受管运行中', cls: 'cs-env-badge--ready' };
    case 'cold_unstarted':
      return { label: '本地真机就绪 (0MB 冷停)', cls: 'cs-env-badge--cold' };
    default:
      return { label: SANDBOX_DISPLAY_NAME_ZH, cls: 'cs-env-badge--sim' };
  }
}

export function EnvironmentSetupDrawer({
  store,
  snapshot,
}: EnvironmentSetupDrawerProps): React.ReactElement | null {
  const { env, health } = snapshot;
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [nodeLogsExpanded, setNodeLogsExpanded] = useState(false);
  const [distroHelpOpen, setDistroHelpOpen] = useState(false);
  const [nodesHelpOpen, setNodesHelpOpen] = useState(false);
  const [customGpuFormOpen, setCustomGpuFormOpen] = useState(false);
  const [customGpuVendor, setCustomGpuVendor] = useState<Exclude<DetectedGpuVendor, 'unknown'>>('nvidia');
  const [customGpuModelName, setCustomGpuModelName] = useState('');
  const [customGpuVramGb, setCustomGpuVramGb] = useState(16);
  const [customGpuRamGb, setCustomGpuRamGb] = useState(32);

  const displayPacks: readonly HydratedModelPackCard[] = useMemo(() => {
    const baseList: readonly HydratedModelPackCard[] =
      env.curatedPacks.length > 0
        ? env.curatedPacks
        : CURATED_BASE_MODEL_PACKS.map((p) => ({
            ...p,
            installed: false,
            partiallyInstalledCount: 0,
            missingBytesToDownload: p.nominalTotalBytes,
            deduplicatedSharedBytesSaved: 0,
            fitBadgeKind: 'smooth_fit' as const,
            fitBadgeZh: '✅ 适配运行',
            defaultRecommended: true,
          }));

    if (env.categoryFilter === 'all') {
      return baseList;
    }
    if (env.categoryFilter === 'recommended_for_gpu') {
      return baseList.filter((p) => p.defaultRecommended || p.installed);
    }
    return baseList.filter((p) => p.category === env.categoryFilter);
  }, [env.curatedPacks, env.categoryFilter]);

  const selectionTotals = useMemo(
    () =>
      computeDeduplicatedSelectionPlan({
        selectedPackIds: env.selectedPackIds,
        installedFiles: env.localModels,
      }),
    [env.selectedPackIds, env.localModels],
  );

  if (!env.open) {
    return null;
  }

  const ownership = formatOwnershipBadge(env.report?.ownershipMode ?? health.ownershipMode);
  const activeJob = env.job;
  const isJobRunning = activeJob?.status === 'running';
  const pendingTicket =
    activeJob?.status === 'awaiting_confirmation' ? activeJob.ticket : null;
  const activeNodeJob = env.customNodeJob;
  const pendingNodeTicket =
    activeNodeJob?.status === 'awaiting_confirmation' ? activeNodeJob.ticket : null;
  const enabledNodesCount = env.customNodes.filter((n) => n.state === 'installed_enabled').length;

  const categoryButtons: ReadonlyArray<{ id: EnvModelCategoryFilter; label: string }> = [
    { id: 'recommended_for_gpu', label: '🌟 显卡智能推荐' },
    { id: 'all', label: `全部 (${CURATED_BASE_MODEL_PACKS.length})` },
    ...BOOTSTRAP_MODEL_CATEGORIES.map((c) => ({ id: c.id, label: c.labelZh })),
  ];

  return (
    <div
      className="cs-drawer-backdrop"
      data-drawer="env-setup"
      onClick={(e) => {
        if (e.target === e.currentTarget) store.closeEnvDrawer();
      }}
    >
      <aside
        className="cs-drawer-panel cs-env-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="环境兼容与精选底座商店"
      >
        {/* Header */}
        <header className="cs-drawer-header">
          <div className="cs-drawer-title-wrap">
            <h2 className="cs-drawer-title">
              <span className="cs-env-title-emblem" aria-hidden="true">
                ✦
              </span>
              <span>环境、底座模型与扩展管理</span>
            </h2>
            <div className="cs-env-subchips">
              <span className={`cs-env-badge ${ownership.cls}`}>{ownership.label}</span>
              <span className="cs-env-chip">
                <UiIcon name="cpu" size={12} />
                <span>{env.report?.gpuLabel ?? health.gpuLabel ?? '探测显卡中…'}</span>
              </span>
              {env.report?.inPlaceAssetMode && (
                <span className="cs-env-chip cs-env-chip--ok">
                  原位互通 ({env.report.distroLabelZh})
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            className="cs-drawer-close"
            aria-label="关闭环境与底座面板"
            onClick={() => store.closeEnvDrawer()}
          >
            ✕
          </button>
        </header>

        {/* Tabs */}
        <nav className="cs-drawer-tabs" role="tablist" aria-label="环境功能分页">
          <button
            type="button"
            role="tab"
            aria-selected={env.activeTab === 'bootstrap'}
            data-env-tab="bootstrap"
            className={`cs-drawer-tab ${env.activeTab === 'bootstrap' ? 'cs-drawer-tab--active' : ''}`}
            onClick={() => store.setEnvTab('bootstrap')}
          >
            <UiIcon name="bolt" size={12} />
            <span>底座/部署 ({CURATED_BASE_MODEL_PACKS.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={env.activeTab === 'existing'}
            data-env-tab="existing"
            className={`cs-drawer-tab ${env.activeTab === 'existing' ? 'cs-drawer-tab--active' : ''}`}
            onClick={() => store.setEnvTab('existing')}
          >
            <UiIcon name="folder" size={12} />
            <span>
              已有整合包
              {env.discoveredDistros.length > 0 ? ` (${env.discoveredDistros.length})` : ''}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={env.activeTab === 'nodes'}
            data-env-tab="nodes"
            className={`cs-drawer-tab ${env.activeTab === 'nodes' ? 'cs-drawer-tab--active' : ''}`}
            onClick={() => store.setEnvTab('nodes')}
          >
            <UiIcon name="puzzle" size={12} />
            <span>
              扩展节点 ({enabledNodesCount}/{env.customNodes.length || 4})
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={env.activeTab === 'inspect'}
            data-env-tab="inspect"
            className={`cs-drawer-tab ${env.activeTab === 'inspect' ? 'cs-drawer-tab--active' : ''}`}
            onClick={() => store.setEnvTab('inspect')}
          >
            <UiIcon name="activity" size={12} />
            <span>体检与沙盒</span>
          </button>
        </nav>

        {env.lastErrorZh && (
          <div className="cs-drawer-alert cs-drawer-alert--error" role="alert">
            ⛔ {env.lastErrorZh}
          </div>
        )}

        <div className="cs-drawer-body">
          {/* ==================== TAB 1: AUTO BOOTSTRAP & RICH BASE MODEL CATALOG ==================== */}
          {env.activeTab === 'bootstrap' && (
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
                    <strong>🚀 零环境一键部署引擎 + 底座</strong>
                    <span>复用 DSH 内置 Python 3.12 自动装 CUDA / AMD ROCm 与 ComfyUI</span>
                  </button>
                  <button
                    type="button"
                    data-bootstrap-mode="models_only"
                    className={`cs-env-mode-btn ${
                      env.bootstrapMode === 'models_only' ? 'cs-env-mode-btn--active' : ''
                    }`}
                    onClick={() => store.setEnvBootstrapMode('models_only')}
                  >
                    <strong>📥 仅为当前环境补装精选底座</strong>
                    <span>引擎已装好（或已接入秋叶包），仅断点续传勾选的模型包</span>
                  </button>
                </div>

                {env.bootstrapMode === 'full_engine_and_models' && (
                  <div className="cs-env-disk-box">
                    <div className="cs-env-disk-label">
                      <span>部署目标目录（免预装 Python / Git / 7-Zip）</span>
                      {env.report?.dshBundledPythonReady && (
                        <span className="cs-env-ok-text">✓ 已命中 DSH 内置 Python 3.12 (cp312)</span>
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
                    {env.report?.detectedGpu.limitationReasonZh && (
                      <div className="cs-env-warn-inline">
                        💡 {env.report.detectedGpu.limitationReasonZh}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Quick Combination Shortcuts */}
              <div className="cs-env-quick-bar">
                <span className="cs-env-quick-label">快捷组合：</span>
                <button
                  type="button"
                  className="cs-pill cs-pill--mini"
                  onClick={() => store.selectQuickPackBundle('gpu_recommended')}
                >
                  🎯 按本机显卡推荐
                </button>
                <button
                  type="button"
                  className="cs-pill cs-pill--mini"
                  onClick={() => store.selectQuickPackBundle('anime_starter')}
                >
                  🎨 二次元双强组合
                </button>
                <button
                  type="button"
                  className="cs-pill cs-pill--mini"
                  onClick={() => store.selectQuickPackBundle('photoreal_oriental')}
                >
                  📷 写实+东方国风组合
                </button>
                {env.bootstrapMode === 'full_engine_and_models' && (
                  <button
                    type="button"
                    className="cs-pill cs-pill--mini"
                    onClick={() => store.selectQuickPackBundle('engine_only')}
                  >
                    🛠 仅装纯净引擎 (0底座)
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

              {/* Rich Curated Base Model Pack Grid */}
              <div className="cs-env-pack-grid">
                {displayPacks.map((pack) => {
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
                      <div className="cs-env-pack-top">
                        <label className="cs-env-pack-check">
                          {!pack.installed ? (
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isJobRunning}
                              onChange={() => store.toggleSelectedModelPack(pack.packId)}
                            />
                          ) : (
                            <span className="cs-env-installed-dot" title="全部权重已在本地就绪">
                              ✅
                            </span>
                          )}
                          <strong className="cs-env-pack-title">{pack.titleZh}</strong>
                        </label>
                        <span className={`cs-env-fit cs-env-fit--${pack.fitBadgeKind}`}>
                          {pack.fitBadgeZh}
                        </span>
                      </div>

                      <p className="cs-env-pack-desc">{pack.subtitleZh}</p>

                      <div className="cs-env-pack-meta">
                        <div className="cs-env-pack-tags">
                          {pack.styleTagsZh.map((tag) => (
                            <span key={tag} className="cs-env-style-tag">
                              {tag}
                            </span>
                          ))}
                        </div>

                        <div className="cs-env-pack-size">
                          {pack.installed ? (
                            <span className="cs-env-ok-text">本地已就绪</span>
                          ) : (
                            <>
                              <span className="cs-mono">
                                需下 {formatBytesHuman(pack.missingBytesToDownload)}
                              </span>
                              {pack.deduplicatedSharedBytesSaved > 0 && (
                                <span className="cs-env-dedupe-tag">
                                  省 {formatBytesHuman(pack.deduplicatedSharedBytesSaved)} 共用组件
                                </span>
                              )}
                            </>
                          )}
                        </div>
                      </div>

                      {pack.installed && pack.canvasBinding && (
                        <div className="cs-env-pack-actions">
                          <button
                            type="button"
                            data-use-pack={pack.packId}
                            className="cs-env-use-btn"
                            onClick={() => void store.applyBasePackToCanvas(pack.packId as BootstrapModelPackId)}
                          >
                            🎯 设为当前画布底座并填入推荐采样参数
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Confirmation Ticket & 6-Stage Live Progress Box */}
              <div className="cs-env-action-box">
                <div className="cs-env-summary-line">
                  <span>
                    已勾选 <strong>{env.selectedPackIds.length}</strong> 款模型包 · 去重后新增模型下载{' '}
                    <strong className="cs-mono">
                      {formatBytesHuman(selectionTotals.modelsDownloadBytes)}
                    </strong>
                    {selectionTotals.deduplicatedSavedBytes > 0 && (
                      <em className="cs-env-dedupe-inline">
                        （已自动免除 {formatBytesHuman(selectionTotals.deduplicatedSavedBytes)} 重复共用权重）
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
                      {env.isApplying
                        ? '核验空间与镜像中…'
                        : env.bootstrapMode === 'models_only'
                          ? '📋 生成底座下载确认单'
                          : '📋 生成一键适配部署确认单'}
                    </button>
                  )}
                </div>

                {pendingTicket && (
                  <div className="cs-env-ticket-card" data-testid="bootstrap-approval-ticket">
                    <div className="cs-env-ticket-head">
                      <strong>🔒 人工审批确认单（严禁后台静默下载 · 仅 .safetensors 白名单）</strong>
                      <span className="cs-mono">目标：{pendingTicket.targetRootDir}</span>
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
                      <span>🌐 {pendingTicket.mirrorStatus.noticeZh}</span>
                    </div>
                    <div className="cs-env-ticket-cta">
                      <button
                        type="button"
                        data-action="confirm-start-bootstrap"
                        disabled={!pendingTicket.diskSpaceSufficient || env.isApplying}
                        className="cs-run-btn cs-run-btn--ready"
                        onClick={() => void store.confirmAndStartBootstrap()}
                      >
                        ✅ 人工确认并立即启动（支持 HTTP Range 断点续传）
                      </button>
                    </div>
                  </div>
                )}

                {activeJob && activeJob.status !== 'awaiting_confirmation' && activeJob.status !== 'idle' && (
                  <div className="cs-env-progress-card" data-bootstrap-status={activeJob.status}>
                    <div className="cs-env-prog-head">
                      <strong>
                        {activeJob.status === 'running'
                          ? `⚡ 正在执行 (${activeJob.overallPercent}%)`
                          : activeJob.status === 'completed'
                            ? '🎉 部署/底座下载全部完成！'
                            : activeJob.status === 'cancelled'
                              ? '⏸ 已暂停（断点已保留）'
                              : '⛔ 执行中断'}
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
                            ⏸ 暂停并保留断点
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
          )}

          {/* ==================== TAB 2: ATTACH EXISTING QIUYE / PORTABLE / DESKTOP ==================== */}
          {env.activeTab === 'existing' && (
            <div className="cs-env-section">
              <div className="cs-shield-strip">
                <div className="cs-shield-strip-bar">
                  <span className="cs-shield-strip-title">
                    <UiIcon name="shield" size={14} />
                    <span>兼容秋叶绘世包 / 便携版 / Desktop · 零模型搬家原位互通</span>
                  </span>
                  <button
                    type="button"
                    className="cs-shield-strip-toggle"
                    onClick={() => setDistroHelpOpen((v) => !v)}
                  >
                    {distroHelpOpen ? '收起说明 ▴' : '兼容说明 ▾'}
                  </button>
                </div>
                {distroHelpOpen && (
                  <div className="cs-shield-strip-detail">
                    自动原位复用原有 <code>models</code> 与 <code>extra_model_paths.yaml</code>；若检测到绘世启动器已运行在{' '}
                    <code>:8188</code>，将和平附着并在空闲时仅释放缓存，绝不关闭你的外部启动器。
                  </div>
                )}
              </div>

              <div className="cs-env-scan-bar">
                <input
                  type="text"
                  className="cs-env-input cs-mono"
                  aria-label="自定义整合包根目录路径"
                  placeholder="输入整合包目录（如 D:\ComfyUI-aki-v3）或留空自动扫描常见盘符…"
                  value={env.customScanDirInput}
                  onChange={(e) => store.setEnvCustomScanDir(e.target.value)}
                />
                <button
                  type="button"
                  data-action="scan-local-distros"
                  disabled={env.isLoading}
                  className="cs-run-btn cs-run-btn--ready"
                  onClick={() => void store.scanForLocalDistros()}
                >
                  {env.isLoading ? '扫描中…' : '🔍 扫描 / 识别整合包'}
                </button>
              </div>

              {env.discoveredDistros.length === 0 ? (
                <div className="cs-env-empty">
                  暂未在默认盘符浅层路径下发现已安装的 ComfyUI 整合包。你可以粘贴整合包路径点击上方识别，或切回「⚡ 自动部署与精选底座」零配置一键安装。
                </div>
              ) : (
                <div className="cs-env-distro-list">
                  {env.discoveredDistros.map((cand) => (
                    <div
                      key={cand.candidateId}
                      data-distro-card={cand.distroKind}
                      className="cs-env-distro-card"
                    >
                      <div className="cs-env-distro-head">
                        <div>
                          <strong className="cs-env-distro-title">{cand.labelZh}</strong>
                          <span className="cs-env-chip cs-mono">
                            {cand.detectedTorchBackend === 'cuda'
                              ? `CUDA (${cand.detectedTorchVersion ?? 'detected'})`
                              : cand.detectedTorchBackend === 'rocm'
                                ? `ROCm (${cand.detectedTorchVersion ?? 'detected'})`
                                : 'Python 环境'}
                          </span>
                          {cand.inPlaceAssetMode && (
                            <span className="cs-env-chip cs-env-chip--ok">原位互通 models/output</span>
                          )}
                          {cand.extraModelRootsCount > 0 && (
                            <span className="cs-env-chip">
                              +{cand.extraModelRootsCount} 个外部 WebUI 共享库
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          data-bind-distro={cand.candidateId}
                          disabled={env.isApplying}
                          className="cs-run-btn cs-run-btn--ready"
                          onClick={() => void store.bindDiscoveredDistro(cand)}
                        >
                          🔗 0 流量一键接入
                        </button>
                      </div>
                      <div className="cs-env-distro-paths cs-mono">
                        <div>源码目录：{cand.comfyCodeDir}</div>
                        <div>
                          解释器：{cand.pythonExecPath} {cand.pythonExists ? '✓' : '⚠ 未找到'}
                        </div>
                        <div>已发现 .safetensors 权重：{cand.modelSummaryCount} 个</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ==================== TAB 3: WHITELISTED CUSTOM NODES MANAGER ==================== */}
          {env.activeTab === 'nodes' && (
            <div className="cs-env-section">
              <div className="cs-shield-strip">
                <div className="cs-shield-strip-bar">
                  <span className="cs-shield-strip-title">
                    <UiIcon name="shield" size={14} />
                    <span>已开启 PyTorch GPU 版本防覆盖锁 · 核心控图免插件即用</span>
                  </span>
                  <button
                    type="button"
                    className="cs-shield-strip-toggle"
                    onClick={() => setNodesHelpOpen((v) => !v)}
                  >
                    {nodesHelpOpen ? '收起说明 ▴' : '保护机制 ▾'}
                  </button>
                </div>
                {nodesHelpOpen && (
                  <div className="cs-shield-strip-detail">
                    「图生图」、「内置 Canny 线稿控图」与「快速高清精修」均免装第三方插件直接运行。下方精选 4 款固定 Release 开源扩展包，安装时自动锁定当前 CUDA / ROCm 版 PyTorch 并剔除裸 <code>torch</code> 依赖，杜绝环境被覆盖为 CPU 版。
                  </div>
                )}
              </div>

              <div className="cs-env-distro-list">
                {env.customNodes.map((node) => {
                  const checked = env.selectedNodeIds.includes(node.nodeId);
                  const isEnabled = node.state === 'installed_enabled';
                  const isDisabled = node.state === 'installed_disabled';
                  return (
                    <div
                      key={node.nodeId}
                      data-custom-node-card={node.nodeId}
                      className={`cs-env-pack-card ${checked ? 'cs-env-pack-card--selected' : ''} ${
                        isEnabled ? 'cs-env-pack-card--installed' : ''
                      }`}
                    >
                      <div className="cs-env-pack-top">
                        <label className="cs-env-pack-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={env.isApplying || activeNodeJob?.status === 'running'}
                            onChange={() => store.toggleSelectedCustomNode(node.nodeId)}
                          />
                          <strong className="cs-env-pack-title">{node.titleZh}</strong>
                        </label>
                        <div className="cs-env-subchips">
                          <span className="cs-env-chip cs-mono">{node.pinnedTag}</span>
                          <span className="cs-env-chip">{node.licenseSpdx}</span>
                          <span
                            className={`cs-env-fit-badge ${
                              isEnabled
                                ? 'cs-env-fit--recommended_best'
                                : isDisabled
                                  ? 'cs-env-fit--swap_warning'
                                  : 'cs-env-fit--smooth_fit'
                            }`}
                          >
                            {isEnabled
                              ? '✅ 已安装并启用'
                              : isDisabled
                                ? '⏸ 已隔离停用 (.disabled)'
                                : `约 ${formatBytesHuman(node.estimatedSizeBytes)}`}
                          </span>
                        </div>
                      </div>

                      <p className="cs-env-pack-sub">{node.subtitleZh}</p>
                      <div className="cs-env-pack-tags">
                        <span className="cs-env-style-tag">✨ {node.unlocksSummaryZh}</span>
                      </div>
                      {node.heavyDepsWarningZh && (
                        <div className="cs-env-tip-inline">💡 {node.heavyDepsWarningZh}</div>
                      )}

                      <div className="cs-env-pack-foot">
                        <span className="cs-mono">目录：custom_nodes/{node.dirName}</span>
                        {(isEnabled || isDisabled) && (
                          <button
                            type="button"
                            data-toggle-node={node.nodeId}
                            disabled={env.isApplying}
                            className="cs-pill cs-pill--action"
                            onClick={() =>
                              void store.toggleInstalledCustomNode(node.nodeId, !isEnabled)
                            }
                          >
                            {isEnabled ? '⏸ 一键隔离停用' : '▶ 重新启用'}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Approval & Install Progress Box */}
              <div className="cs-env-action-box">
                <div className="cs-env-summary-line">
                  <div>
                    <strong>已勾选 {env.selectedNodeIds.length} 个白名单扩展包</strong>
                    <span> · 强制开启 PyTorch 版本约束锁与 Zip-Slip 校验</span>
                  </div>
                  {!pendingNodeTicket && activeNodeJob?.status !== 'running' && (
                    <button
                      type="button"
                      data-action="prepare-custom-nodes"
                      disabled={env.isApplying || env.selectedNodeIds.length === 0}
                      className="cs-run-btn cs-run-btn--ready"
                      onClick={() => void store.prepareCustomNodeInstallTicket()}
                    >
                      {env.isApplying ? '预检中…' : '📝 生成扩展节点安装确认单'}
                    </button>
                  )}
                </div>

                {pendingNodeTicket && (
                  <div className="cs-env-ticket-panel" data-testid="custom-node-ticket-panel">
                    <div className="cs-env-ticket-title">
                      🔒 扩展节点安装确认单（不受自动直出豁免，须人工点击确认）
                    </div>
                    <div className="cs-env-ticket-grid">
                      <div>
                        <span>目标目录：</span>
                        <code className="cs-mono">{pendingNodeTicket.customNodesDir}</code>
                      </div>
                      <div>
                        <span>PyTorch 防护：</span>
                        <strong>{activeNodeJob?.torchPinSummaryZh ?? '已启用版本锁'}</strong>
                      </div>
                    </div>
                    <div className="cs-env-ticket-btns">
                      {pendingNodeTicket.confirmationToken ? (
                        <button
                          type="button"
                          data-action="confirm-install-custom-nodes"
                          disabled={env.isApplying}
                          className="cs-run-btn cs-run-btn--ready"
                          onClick={() => void store.confirmAndStartCustomNodeInstall()}
                        >
                          ✅ 确认并开始安装扩展节点
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={env.isApplying}
                          className="cs-run-btn cs-run-btn--ready"
                          onClick={() => void store.prepareCustomNodeInstallTicket()}
                        >
                          🔄 刷新本地确认令牌后安装
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {activeNodeJob &&
                  (activeNodeJob.status === 'running' ||
                    activeNodeJob.status === 'completed' ||
                    activeNodeJob.status === 'failed') && (
                    <div className="cs-env-progress-panel">
                      <div className="cs-env-progress-head">
                        <strong>
                          {activeNodeJob.status === 'running'
                            ? `⏳ ${activeNodeJob.stepDetailZh ?? '安装中…'}`
                            : activeNodeJob.status === 'completed'
                              ? `🎉 ${activeNodeJob.stepDetailZh ?? '安装完成'}`
                              : `⛔ 安装失败：${activeNodeJob.errorZh ?? ''}`}
                        </strong>
                        <span className="cs-mono">{Math.round(activeNodeJob.overallPercent)}%</span>
                      </div>
                      <div className="cs-env-progress-bar">
                        <div
                          className="cs-env-progress-fill"
                          style={{
                            width: `${Math.min(100, Math.max(0, activeNodeJob.overallPercent))}%`,
                          }}
                        />
                      </div>
                      {activeNodeJob.logTail.length > 0 && (
                        <div className="cs-env-logs-wrap">
                          <button
                            type="button"
                            className="cs-env-log-toggle"
                            onClick={() => setNodeLogsExpanded((v) => !v)}
                          >
                            {nodeLogsExpanded
                              ? '收起安装日志'
                              : `查看安装日志 (${activeNodeJob.logTail.length} 行)`}
                          </button>
                          {nodeLogsExpanded && (
                            <pre className="cs-env-log-pre cs-mono">
                              {activeNodeJob.logTail.join('\n')}
                            </pre>
                          )}
                        </div>
                      )}
                    </div>
                  )}
              </div>
            </div>
          )}

          {/* ==================== TAB 4: FULL ENVIRONMENT DOCTOR & TWIN GPU SANDBOX ==================== */}
          {env.activeTab === 'inspect' && (
            <div className="cs-env-section">
              <div className="cs-env-inspect-actions">
                <button
                  type="button"
                  className="cs-pill cs-pill--action"
                  onClick={() => void store.refreshEnvironmentInspection()}
                >
                  🔄 重新体检环境
                </button>
                {health.simulatorMode === 'disabled' && (
                  <button
                    type="button"
                    data-action="switch-to-simulator"
                    disabled={env.isApplying}
                    className="cs-pill cs-pill--action"
                    onClick={() => void store.switchBackToSimulator()}
                  >
                    🧪 切回{SANDBOX_DISPLAY_NAME_ZH}
                  </button>
                )}
              </div>

              {/* Extensible Zero-VRAM Twin GPU Profile Registry & Custom GPU Creator */}
              {health.simulatorMode === 'rx9070xt_twin' && (
                <div className="cs-env-mode-card" data-testid="twin-gpu-sandbox-card">
                  <div className="cs-env-disk-label">
                    <strong>🧪 {SANDBOX_DISPLAY_NAME_ZH} · 多显卡仿真画像切换器</strong>
                    <button
                      type="button"
                      data-action="toggle-custom-gpu-form"
                      className="cs-pill cs-pill--action"
                      onClick={() => setCustomGpuFormOpen((v) => !v)}
                    >
                      {customGpuFormOpen ? '收起新增表单' : '➕ 新增自定义仿真显卡'}
                    </button>
                  </div>
                  <p className="cs-env-pack-sub">
                    未安装 ComfyUI 时可 0 显存跑通全套积木、控图与红线压测；切换不同显卡画像可实时预览该显卡在「部署/底座」中的智能适配推荐策略，也可随时自由添加任意新显卡型号。
                  </p>
                  <div className="cs-twin-profile-grid">
                    {env.twinProfiles.map((prof) => {
                      const active = env.twinActiveProfileId === prof.profileId;
                      return (
                        <div
                          key={prof.profileId}
                          data-twin-profile={prof.profileId}
                          className={`cs-twin-profile-item ${active ? 'cs-twin-profile-item--active' : ''}`}
                        >
                          <button
                            type="button"
                            className="cs-twin-profile-btn"
                            disabled={env.isApplying}
                            onClick={() => void store.selectTwinGpuProfile(prof.profileId)}
                          >
                            <div className="cs-twin-profile-top">
                              <strong>{prof.labelZh}</strong>
                              <span className="cs-env-chip">{prof.badgeZh}</span>
                            </div>
                            <span className="cs-twin-profile-sub">{prof.summaryZh}</span>
                          </button>
                          {!prof.builtin && (
                            <button
                              type="button"
                              aria-label={`删除自定义仿真显卡 ${prof.labelZh}`}
                              className="cs-twin-profile-del"
                              disabled={env.isApplying}
                              onClick={() => void store.deleteCustomTwinGpuProfile(prof.profileId)}
                            >
                              🗑
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {customGpuFormOpen && (
                    <div className="cs-twin-custom-form" data-testid="custom-twin-gpu-form">
                      <div className="cs-ctrl-row cs-ctrl-row--wrap">
                        <label className="cs-ctrl-label cs-ctrl-label--grow">
                          <span>显卡型号名称</span>
                          <input
                            type="text"
                            className="cs-env-input"
                            placeholder="如 NVIDIA GeForce RTX 5090 / Intel Arc B580 / RX 7900 XTX"
                            value={customGpuModelName}
                            onChange={(e) => setCustomGpuModelName(e.target.value)}
                          />
                        </label>
                        <label className="cs-ctrl-label cs-ctrl-label--compact">
                          <span>架构厂商</span>
                          <select
                            className="cs-well-select"
                            value={customGpuVendor}
                            onChange={(e) =>
                              setCustomGpuVendor(
                                e.target.value as Exclude<DetectedGpuVendor, 'unknown'>,
                              )
                            }
                          >
                            <option value="nvidia">NVIDIA CUDA</option>
                            <option value="amd">AMD ROCm</option>
                            <option value="intel_or_igpu">Intel / 核显</option>
                          </select>
                        </label>
                        <label className="cs-ctrl-label cs-ctrl-label--compact">
                          <span>显存 (GB)</span>
                          <input
                            type="number"
                            min={1}
                            max={192}
                            step={1}
                            className="cs-well-input cs-mono"
                            value={customGpuVramGb}
                            onChange={(e) => setCustomGpuVramGb(Number(e.target.value) || 8)}
                          />
                        </label>
                        <label className="cs-ctrl-label cs-ctrl-label--compact">
                          <span>系统内存 (GB)</span>
                          <input
                            type="number"
                            min={8}
                            max={512}
                            step={8}
                            className="cs-well-input cs-mono"
                            value={customGpuRamGb}
                            onChange={(e) => setCustomGpuRamGb(Number(e.target.value) || 32)}
                          />
                        </label>
                      </div>
                      <div className="cs-env-ticket-btns">
                        <button
                          type="button"
                          data-action="save-custom-twin-gpu"
                          disabled={env.isApplying || customGpuModelName.trim().length < 2}
                          className="cs-run-btn cs-run-btn--ready"
                          onClick={() => {
                            void store
                              .saveCustomTwinGpuProfile({
                                labelZh: `🛠 自定义 · ${customGpuModelName.trim()} (${customGpuVramGb}GB)`,
                                vendor: customGpuVendor,
                                modelName: customGpuModelName.trim(),
                                vramGb: customGpuVramGb,
                                ramGb: customGpuRamGb,
                              })
                              .then((ok) => {
                                if (ok) {
                                  setCustomGpuModelName('');
                                  setCustomGpuFormOpen(false);
                                }
                              });
                          }}
                        >
                          💾 保存并切换至该仿真显卡
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {env.report ? (
                <div className="cs-env-report-grid">
                  <div className="cs-env-kv">
                    <span>当前模式 / 发行版</span>
                    <strong>
                      {env.report.distroLabelZh} ({env.report.ownershipMode})
                    </strong>
                  </div>
                  <div className="cs-env-kv">
                    <span>探测显卡与显存</span>
                    <strong>
                      {env.report.detectedGpu.modelName} (
                      {formatBytesHuman(env.report.detectedGpu.vramTotalBytes)})
                    </strong>
                  </div>
                  <div className="cs-env-kv">
                    <span>有效硬件调度档</span>
                    <strong className="cs-mono">
                      {env.report.effectiveHardwareProfile} (配置:{' '}
                      {env.report.configuredHardwareProfile})
                    </strong>
                  </div>
                  <div className="cs-env-kv">
                    <span>DSH 内置 Python 3.12</span>
                    <strong className="cs-mono">
                      {env.report.dshBundledPythonReady
                        ? `✓ 就绪 (${env.report.dshBundledPythonPath})`
                        : '未检测到内置运行时（回退系统 Python）'}
                    </strong>
                  </div>
                  <div className="cs-env-kv">
                    <span>主资产目录</span>
                    <strong className="cs-mono">{env.report.primaryAssetRoot}</strong>
                  </div>
                  <div className="cs-env-kv">
                    <span>已扫描可用权重统计</span>
                    <strong>
                      Checkpoints {env.report.modelCounts.checkpoints} · UNet{' '}
                      {env.report.modelCounts.unet} · CLIP {env.report.modelCounts.clip} · VAE{' '}
                      {env.report.modelCounts.vae} · ControlNet{' '}
                      {env.report.modelCounts.controlnet ?? 0} · LoRA {env.report.modelCounts.loras}{' '}
                      · 超分 {env.report.modelCounts.upscaleModels}
                    </strong>
                  </div>
                  <div className="cs-env-kv">
                    <span>双架构就绪状态</span>
                    <strong>
                      Krea 2 / Qwen：{env.report.krea2Ready ? '✅ 就绪' : '⚪ 缺底座'} ｜ Illustrious /
                      SDXL：{env.report.illustriousReady ? '✅ 就绪' : '⚪ 缺底座'}
                    </strong>
                  </div>

                  {env.report.warningsZh.map((w, idx) => (
                    <div key={`warn-${idx}`} className="cs-env-warn-inline">
                      ⚠ {w}
                    </div>
                  ))}
                  {env.report.tipsZh.map((tip, idx) => (
                    <div key={`tip-${idx}`} className="cs-env-tip-inline">
                      💡 {tip}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="cs-env-empty">正在读取本机硬件与环境体检数据…</div>
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
