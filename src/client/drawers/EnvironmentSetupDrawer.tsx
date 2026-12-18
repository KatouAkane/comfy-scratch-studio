import { StorageLedger } from './StorageLedger.js';
import { RemoteComputePanel } from './RemoteComputePanel.js';
import React, { useEffect, useMemo, useState } from 'react';
import {
  BOOTSTRAP_MODEL_CATEGORIES,
  CURATED_BASE_MODEL_PACKS,
  GPU_ARCH_FAMILY_LABELS_ZH,
  HARDWARE_TIER_PRESETS,
  SANDBOX_DISPLAY_NAME_ZH,
  WINDOWS_GPU_SKU_CATALOG,
  computeDeduplicatedSelectionPlan,
  findWindowsGpuSkuById,
  type BootstrapModelPackId,
  type ComfyScratchSecretKey,
  type DetectedGpuVendor,
  type ExecutionGateMode,
  type GpuArchitectureFamily,
  type HardwareTierId,
  type HydratedModelPackCard,
  type TwinGpuProfileSpec,
  type WindowsGpuSkuPreset,
} from '../../shared/index.js';
import type {
  EnvModelCategoryFilter,
  StudioStore,
  StudioStoreSnapshot,
} from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';
import { stripEmoji, stripLeadingEmoji } from '../scratch/display-copy.js';

export interface EnvironmentSetupDrawerProps {
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
  /** Wave 1: Render as full-page Settings view on wide desktop (left 188px nav rail + wide content) */
  readonly fullPage?: boolean;
}

type TwinGpuVendorFilter = 'all' | 'nvidia' | 'amd' | 'intel_or_igpu' | 'custom';

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

function formatGbCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0G';
  const gb = bytes / GB;
  return Number.isInteger(Math.round(gb * 10) / 10)
    ? `${Math.round(gb)}G`
    : `${gb.toFixed(1)}G`;
}

function getArchShortTagZh(archFamily: GpuArchitectureFamily | undefined): string {
  switch (archFamily) {
    case 'nvidia_blackwell':
      return 'Blackwell · NVFP4+FP8';
    case 'nvidia_ada':
      return 'Ada · 原生FP8';
    case 'nvidia_ampere':
      return 'Ampere · 无原生FP8';
    case 'nvidia_turing':
      return 'Turing · FP16';
    case 'amd_rdna4':
      return 'RDNA4 · ROCm+FP8';
    case 'amd_rdna3':
      return 'RDNA3 · ROCm';
    case 'amd_rdna2':
      return 'RDNA2 · ROCm';
    case 'intel_arc_xpu':
      return 'Intel Arc · XPU';
    case 'igpu_shared':
      return '共享核显';
    default:
      return '标准 CUDA/ROCm';
  }
}

function defaultArchForVendor(
  vendor: Exclude<DetectedGpuVendor, 'unknown'>,
): GpuArchitectureFamily {
  if (vendor === 'amd') return 'amd_rdna4';
  if (vendor === 'intel_or_igpu') return 'intel_arc_xpu';
  return 'nvidia_ada';
}

function vendorForArchFamily(
  arch: GpuArchitectureFamily,
): Exclude<DetectedGpuVendor, 'unknown'> {
  if (arch.startsWith('nvidia_')) return 'nvidia';
  if (arch.startsWith('amd_')) return 'amd';
  return 'intel_or_igpu';
}

const SKU_GROUP_ORDER: ReadonlyArray<{
  readonly key: string;
  readonly labelZh: string;
  readonly match: (sku: WindowsGpuSkuPreset) => boolean;
}> = [
  {
    key: 'nv50',
    labelZh: 'NVIDIA RTX 50 系 (Blackwell · sm_120)',
    match: (s) => s.archFamily === 'nvidia_blackwell',
  },
  {
    key: 'nv40',
    labelZh: 'NVIDIA RTX 40 系 (Ada · sm_89)',
    match: (s) => s.archFamily === 'nvidia_ada',
  },
  {
    key: 'nv30',
    labelZh: 'NVIDIA RTX 30 系 (Ampere · sm_86)',
    match: (s) => s.archFamily === 'nvidia_ampere',
  },
  {
    key: 'nv20',
    labelZh: 'NVIDIA RTX 20 / GTX 16 系 (Turing)',
    match: (s) => s.archFamily === 'nvidia_turing',
  },
  {
    key: 'amd',
    labelZh: 'AMD Radeon RX 9000 / 7000 / 6000 (ROCm)',
    match: (s) => s.vendor === 'amd',
  },
  {
    key: 'intel_arc',
    labelZh: 'Intel Arc 独显 (XPU)',
    match: (s) => s.archFamily === 'intel_arc_xpu',
  },
  {
    key: 'igpu',
    labelZh: '轻薄本核显 (共享显存)',
    match: (s) => s.archFamily === 'igpu_shared',
  },
];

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
      return { label: '已连接外部 ComfyUI (:8188)', cls: 'cs-env-badge--attached' };
    case 'managed_child':
      return { label: '本地 ComfyUI 运行中', cls: 'cs-env-badge--ready' };
    case 'cold_unstarted':
      return { label: '本地 ComfyUI 已就绪（未启动）', cls: 'cs-env-badge--cold' };
    default:
      return { label: SANDBOX_DISPLAY_NAME_ZH, cls: 'cs-env-badge--sim' };
  }
}

export function EnvironmentSetupDrawer({
  store,
  snapshot,
  fullPage = false,
}: EnvironmentSetupDrawerProps): React.ReactElement | null {
  const { env, health, hostCapabilities, hostSettings } = snapshot;
  const showSettingsTab = hostCapabilities.showBuiltinSettingsTab;
  const [enrollUserChecked, setEnrollUserChecked] = useState(false);
  const [enrollNodesChecked, setEnrollNodesChecked] = useState(false);
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [nodeLogsExpanded, setNodeLogsExpanded] = useState(false);
  const [distroHelpOpen, setDistroHelpOpen] = useState(false);
  const [nodesHelpOpen, setNodesHelpOpen] = useState(false);
  const [customGpuFormOpen, setCustomGpuFormOpen] = useState(false);
  const [twinVendorFilter, setTwinVendorFilter] = useState<TwinGpuVendorFilter>('all');
  const [skuSearchQuery, setSkuSearchQuery] = useState('');
  const [selectedSkuId, setSelectedSkuId] = useState('');
  const [customGpuVendor, setCustomGpuVendor] =
    useState<Exclude<DetectedGpuVendor, 'unknown'>>('nvidia');
  const [customGpuArchFamily, setCustomGpuArchFamily] =
    useState<GpuArchitectureFamily>('nvidia_ada');
  const [customGpuModelName, setCustomGpuModelName] = useState('');
  const [customGpuVramGb, setCustomGpuVramGb] = useState(16);
  const [customGpuRamGb, setCustomGpuRamGb] = useState(32);
  const [customGpuPagefileGb, setCustomGpuPagefileGb] = useState(16);
  const [customGpuHipStrict, setCustomGpuHipStrict] = useState(false);
  const [manualPathsOpen, setManualPathsOpen] = useState(false);
  const [manualInstallDir, setManualInstallDir] = useState('');
  const [manualSharedDir, setManualSharedDir] = useState('');
  const [manualPythonPath, setManualPythonPath] = useState('');
  const [manualBaseUrl, setManualBaseUrl] = useState('');
  const [manualExitSimulator, setManualExitSimulator] = useState(true);
  const [manualAllowRemoteBaseUrl, setManualAllowRemoteBaseUrl] = useState(false);

  // T021-A: Builtin redacted settings form state (non-DSH hosts or showBuiltinSettingsTab=true)
  const [settingsComfyBaseUrl, setSettingsComfyBaseUrl] = useState(
    hostSettings.data?.comfyBaseUrl ?? '',
  );
  const [settingsAllowRemote, setSettingsAllowRemote] = useState(false);
  const [githubMirrorPrefix, setGithubMirrorPrefix] = useState(hostSettings.data?.githubMirrorPrefix ?? '');
  const [settingsProxyUrl, setSettingsProxyUrl] = useState(hostSettings.data?.proxyUrl ?? '');
  const [settingsCloudTrainerUrl, setSettingsCloudTrainerUrl] = useState(
    hostSettings.data?.cloudTrainerBaseUrl ?? '',
  );
  const [settingsWatchdogSec, setSettingsWatchdogSec] = useState(
    hostSettings.data ? String(Math.round(hostSettings.data.watchdogSilentMs / 1000)) : '600',
  );
  const [settingsAutoPurgeSec, setSettingsAutoPurgeSec] = useState(
    hostSettings.data ? String(Math.round(hostSettings.data.autoPurgeIdleMs / 1000)) : '15',
  );
  const [settingsBelowNormal, setSettingsBelowNormal] = useState(
    hostSettings.data?.belowNormalPriority ?? true,
  );
  const [settingsDefaultGateMode, setSettingsDefaultGateMode] = useState<ExecutionGateMode>(
    hostSettings.data?.defaultGateMode ?? 'review_first',
  );
  const [settingsDefaultTier, setSettingsDefaultTier] = useState<HardwareTierId>(
    hostSettings.data?.defaultTier ?? 'balanced_864p',
  );
  // Write-only secret inputs: NEVER populated from host responses
  const [secretDrafts, setSecretDrafts] = useState<Record<ComfyScratchSecretKey, string>>({
    civitaiApiKey: '',
    hfToken: '',
    cloudTrainerApiKey: '',
  });
  const [clearSecretFlags, setClearSecretFlags] = useState<Record<ComfyScratchSecretKey, boolean>>({
    civitaiApiKey: false,
    hfToken: false,
    cloudTrainerApiKey: false,
  });
  const [settingsFormErrorZh, setSettingsFormErrorZh] = useState<string | null>(null);

  useEffect(() => {
    const data = hostSettings.data;
    if (!data) return;
    setSettingsComfyBaseUrl(data.comfyBaseUrl);
    setSettingsProxyUrl(data.proxyUrl);
    setGithubMirrorPrefix(data.githubMirrorPrefix ?? '');
    setSettingsCloudTrainerUrl(data.cloudTrainerBaseUrl);
    setSettingsWatchdogSec(String(Math.max(1, Math.round(data.watchdogSilentMs / 1000))));
    setSettingsAutoPurgeSec(String(Math.max(0, Math.round(data.autoPurgeIdleMs / 1000))));
    setSettingsBelowNormal(data.belowNormalPriority);
    setSettingsDefaultGateMode(data.defaultGateMode);
    setSettingsDefaultTier(data.defaultTier);
  }, [hostSettings.data]);

  const fillManualPathsFromReport = (): void => {
    const report = env.report;
    // Sandbox reports point at simulator storage: only prefill from a real-machine report
    if (!report || report.simulatorMode !== 'disabled') return;
    setManualInstallDir(report.comfyCodeDir ?? '');
    setManualSharedDir(report.primaryAssetRoot ?? '');
    setManualPythonPath(report.pythonExecPath ?? '');
    setManualBaseUrl(report.comfyBaseUrl ?? '');
  };

  const filteredTwinProfiles: readonly TwinGpuProfileSpec[] = useMemo(() => {
    if (twinVendorFilter === 'all') return env.twinProfiles;
    if (twinVendorFilter === 'custom') {
      return env.twinProfiles.filter((p) => !p.builtin);
    }
    return env.twinProfiles.filter((p) => {
      if (p.profileId === 'mirror_host_gpu') return false;
      return p.vendor === twinVendorFilter;
    });
  }, [env.twinProfiles, twinVendorFilter]);

  const twinFilterCounts = useMemo(() => {
    let nvidia = 0;
    let amd = 0;
    let intelOrIgpu = 0;
    let custom = 0;
    for (const p of env.twinProfiles) {
      if (!p.builtin) custom += 1;
      if (p.profileId === 'mirror_host_gpu') continue;
      if (p.vendor === 'nvidia') nvidia += 1;
      else if (p.vendor === 'amd') amd += 1;
      else if (p.vendor === 'intel_or_igpu') intelOrIgpu += 1;
    }
    return {
      all: env.twinProfiles.length,
      nvidia,
      amd,
      intel_or_igpu: intelOrIgpu,
      custom,
    };
  }, [env.twinProfiles]);

  const filteredSkuCatalog = useMemo(() => {
    const q = skuSearchQuery.trim().toLowerCase();
    if (!q) return WINDOWS_GPU_SKU_CATALOG;
    return WINDOWS_GPU_SKU_CATALOG.filter((sku) => {
      const hay =
        `${sku.labelZh} ${sku.modelName} ${sku.skuId} ${sku.tierHintZh} ${sku.archFamily}`.toLowerCase();
      return hay.includes(q);
    });
  }, [skuSearchQuery]);

  const activeSkuPreset = useMemo(
    () => (selectedSkuId ? findWindowsGpuSkuById(selectedSkuId) : undefined),
    [selectedSkuId],
  );

  const applySkuPresetToForm = (sku: WindowsGpuSkuPreset) => {
    setSelectedSkuId(sku.skuId);
    setCustomGpuModelName(sku.modelName);
    setCustomGpuVendor(sku.vendor);
    setCustomGpuArchFamily(sku.archFamily);
    setCustomGpuVramGb(sku.vramGb);
    setCustomGpuRamGb(sku.defaultRamGb);
    setCustomGpuPagefileGb(sku.defaultPagefileGb);
    setCustomGpuHipStrict(sku.hipTileCrashStrict);
  };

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
            fitBadgeZh: '适配运行',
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

  // Escape collapses the inline custom-GPU form first, then closes the drawer
  useEffect(() => {
    if (!env.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (customGpuFormOpen) {
        setCustomGpuFormOpen(false);
      } else {
        store.closeEnvDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [env.open, customGpuFormOpen, store]);

  if (!env.open) {
    return null;
  }

  const ownership = formatOwnershipBadge(env.report?.ownershipMode ?? health.ownershipMode);
  const rawGpuLabel = env.report?.gpuLabel ?? health.gpuLabel ?? '探测显卡中…';
  // The sandbox badge already names the simulator; avoid repeating it inside the GPU chip.
  const gpuChipLabel =
    ownership.label === SANDBOX_DISPLAY_NAME_ZH
      ? rawGpuLabel
          .split(' · ')
          .filter((part) => part.trim() !== SANDBOX_DISPLAY_NAME_ZH)
          .join(' · ') || rawGpuLabel
      : rawGpuLabel;
  const activeJob = env.job;
  const isJobRunning = activeJob?.status === 'running';
  const pendingTicket =
    activeJob?.status === 'awaiting_confirmation' ? activeJob.ticket : null;
  const activeNodeJob = env.customNodeJob;
  const pendingNodeTicket =
    activeNodeJob?.status === 'awaiting_confirmation' ? activeNodeJob.ticket : null;
  const enabledNodesCount = env.customNodes.filter((n) => n.state === 'installed_enabled').length;

  const categoryButtons: ReadonlyArray<{ id: EnvModelCategoryFilter; label: string }> = [
    { id: 'recommended_for_gpu', label: '按显卡推荐' },
    { id: 'all', label: `全部 (${CURATED_BASE_MODEL_PACKS.length})` },
    ...BOOTSTRAP_MODEL_CATEGORIES.map((c) => ({ id: c.id, label: stripLeadingEmoji(c.labelZh) })),
  ];

  const envErrorLooksUntrusted = Boolean(
    env.lastErrorZh &&
      (/UNTRUSTED|外部附着|执行信任依据|冷启/.test(env.lastErrorZh)),
  );
  const firstUntrustedDistro = env.discoveredDistros.find((d) => d.coldStartTrusted === false) ?? env.discoveredDistros[0] ?? null;

  return (
    <div
      className={fullPage ? 'cs-env-fullpage-host' : 'cs-drawer-backdrop'}
      data-drawer="env-setup"
      data-env-fullpage={fullPage ? 'true' : 'false'}
      onClick={(e) => {
        if (!fullPage && e.target === e.currentTarget) store.closeEnvDrawer();
      }}
    >
      <aside
        className={`cs-drawer-panel cs-env-drawer ${fullPage ? 'cs-env-drawer--fullpage' : ''}`}
        role={fullPage ? 'region' : 'dialog'}
        aria-modal={fullPage ? undefined : true}
        aria-label="环境兼容与精选底座商店"
      >
        {/* Header */}
        <header className="cs-drawer-header">
          <div className="cs-drawer-title-wrap">
            <h2 className="cs-drawer-title">
              <span className="cs-env-title-emblem" aria-hidden="true">
                <UiIcon name="layers" size={14} />
              </span>
              <span>环境、底座模型与扩展管理</span>
            </h2>
            <div className="cs-env-subchips">
              <span className={`cs-env-badge ${ownership.cls}`}>{ownership.label}</span>
              <span className="cs-env-chip">
                <UiIcon name="cpu" size={12} />
                <span>{gpuChipLabel}</span>
              </span>
              {env.report?.inPlaceAssetMode && (
                <span className="cs-env-chip cs-env-chip--ok">
                  共用模型目录 ({env.report.distroLabelZh})
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            className={fullPage ? 'cs-toolbar-btn cs-env-back-btn' : 'cs-drawer-close'}
            data-action="close-env-drawer"
            aria-label="返回工坊"
            onClick={() => store.closeEnvDrawer()}
          >
            {fullPage ? <span>← 返回工坊</span> : <UiIcon name="close" size={12} />}
          </button>
        </header>

        <div className={fullPage ? 'cs-env-fullpage-layout' : 'cs-env-drawer-stack'}>
        {/* Tabs: vertical 188px rail on wide full-page Settings, single-row scroll bar on narrow */}
        <nav
          className={fullPage ? 'cs-env-sidebar-nav' : 'cs-drawer-tabs cs-drawer-tabs--scroll'}
          role="tablist"
          aria-orientation={fullPage ? 'vertical' : 'horizontal'}
          aria-label="环境功能分页"
        >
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
          <button type="button" role="tab" aria-selected={env.activeTab==='remote'} data-env-tab="remote"
            className={'cs-drawer-tab '+(env.activeTab==='remote'?'cs-drawer-tab--active':'')}
            onClick={()=>store.setEnvTab('remote')}>
            <UiIcon name="globe" size={12} />
            <span>远程 / 云算力</span>
          </button>
          {showSettingsTab && (
            <button
              type="button"
              role="tab"
              aria-selected={env.activeTab === 'settings'}
              data-env-tab="settings"
              className={`cs-drawer-tab ${env.activeTab === 'settings' ? 'cs-drawer-tab--active' : ''}`}
              onClick={() => store.setEnvTab('settings')}
            >
              <UiIcon name="sliders" size={12} />
              <span>设置</span>
            </button>
          )}
        </nav>

        <div className="cs-env-content-col">
        {env.lastErrorZh && (
          <div className="cs-drawer-alert cs-drawer-alert--error cs-env-alert-bar" role="alert" data-env-error-bar="true">
            <div className="cs-env-alert-text">
              <UiIcon name="alert" size={13} />
              <span>{env.lastErrorZh}</span>
            </div>
            <div className="cs-env-alert-actions">
              {envErrorLooksUntrusted && firstUntrustedDistro ? (
                <button
                  type="button"
                  className="cs-toolbar-btn cs-toolbar-btn--active"
                  data-action="env-error-attach-external"
                  onClick={() => void store.attachDiscoveredDistroExternal(firstUntrustedDistro)}
                >
                  改用外部附着 (:8188)
                </button>
              ) : (
                <button
                  type="button"
                  className="cs-toolbar-btn"
                  data-action="env-error-retry"
                  onClick={() => {
                    store.clearEnvError();
                    void store.refreshEnvironmentInspection();
                  }}
                >
                  重试体检
                </button>
              )}
              <button
                type="button"
                className="cs-env-alert-close"
                data-action="dismiss-env-error"
                aria-label="关闭错误提示"
                onClick={() => store.clearEnvError()}
              >
                <UiIcon name="close" size={11} />
              </button>
            </div>
          </div>
        )}

        <div className="cs-drawer-body">
          {/* ==================== TAB 1: AUTO BOOTSTRAP & RICH BASE MODEL CATALOG ==================== */}
          {env.activeTab==='remote' && <RemoteComputePanel store={store} snapshot={snapshot}/>}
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
                    <strong>
                      <UiIcon name="bolt" size={12} />
                      全新安装：引擎 + 底座
                    </strong>
                    <span>无需预装 Python，自动安装 ComfyUI 与显卡加速组件（CUDA / ROCm）</span>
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

              {/* Quick Combination Shortcuts */}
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
                            <span className="cs-env-installed-dot" title="全部模型文件已在本地就绪">
                              <UiIcon name="check" size={12} />
                            </span>
                          )}
                          <strong className="cs-env-pack-title">{pack.titleZh}</strong>
                        </label>
                        <div className="cs-env-route">
                          <span className={`cs-env-fit cs-env-fit--${pack.fitBadgeKind}`}>
                            {stripEmoji(pack.fitBadgeZh)}
                          </span>
                          {pack.downloadRouteTier === 'domestic_direct'
                            ? <span className="cs-env-fit cs-env-fit--recommended_best">魔搭国内直连</span>
                            : <span className="cs-env-fit cs-env-fit--swap_warning">跨境源 · 可本地导入</span>}
                        </div>
                      </div>

                      <p className="cs-env-pack-desc">{pack.subtitleZh}</p>

                      <div className="cs-env-pack-meta">
                        <div className="cs-env-pack-tags">
                          {pack.styleTagsZh.map((tag) => (
                            <span key={tag} className="cs-env-style-tag">
                              {tag}
                            </span>
                          ))}
                          {pack.requiresCustomNodeId === 'comfyui_gguf' && (
                            <button
                              type="button"
                              className="cs-env-style-tag cs-env-style-tag--link"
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
                                需下 {formatBytesHuman(pack.missingBytesToDownload)}
                              </span>
                              {pack.deduplicatedSharedBytesSaved > 0 && (
                                <span className="cs-env-dedupe-tag">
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
          )}

          {/* ==================== TAB 2: ATTACH EXISTING QIUYE / PORTABLE / DESKTOP ==================== */}
          {env.activeTab === 'existing' && (
            <div className="cs-env-section">
              <div className="cs-shield-strip">
                <div className="cs-shield-strip-bar">
                  <span className="cs-shield-strip-title">
                    <UiIcon name="shield" size={14} />
                    <span>兼容秋叶绘世包 / 便携版 / Desktop · 模型无需搬家</span>
                  </span>
                  <button
                    type="button"
                    className="cs-shield-strip-toggle"
                    onClick={() => setDistroHelpOpen((v) => !v)}
                  >
                    {distroHelpOpen ? '收起说明' : '兼容说明'}
                    <UiIcon name={distroHelpOpen ? 'chevron-up' : 'chevron-down'} size={11} />
                  </button>
                </div>
                {distroHelpOpen && (
                  <div className="cs-shield-strip-detail">
                    直接复用原有 <code>models</code> 与 <code>extra_model_paths.yaml</code>；若绘世启动器已在{' '}
                    <code>:8188</code> 运行，会直接连接并只在空闲时释放缓存，不会关闭你的启动器。
                  </div>
                )}
              </div>

              <div className="cs-env-scan-bar">
                <input
                  type="text"
                  className="cs-env-input cs-mono"
                  aria-label="自定义整合包根目录路径"
                  placeholder="整合包目录，如 D:\ComfyUI-aki-v3"
                  title="留空则自动扫描常见盘符"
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
                  {env.isLoading ? (
                    '扫描中…'
                  ) : (
                    <>
                      <UiIcon name="search" size={12} />
                      扫描整合包
                    </>
                  )}
                </button>
              </div>

              {env.discoveredDistros.length === 0 ? (
                <div className="cs-env-empty">
                  未在常见位置找到 ComfyUI 整合包。可粘贴目录后点击「扫描整合包」，或到「底座/部署」页一键全新安装。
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
                            <span className="cs-env-chip cs-env-chip--ok">共用 models / output</span>
                          )}
                          {cand.extraModelRootsCount > 0 && (
                            <span className="cs-env-chip">
                              +{cand.extraModelRootsCount} 个外部 WebUI 共享库
                            </span>
                          )}
                        </div>
                        <div className="cs-env-distro-actions">
                          {cand.coldStartTrusted === false ? (
                            <>
                              <button
                                type="button"
                                data-bind-distro={cand.candidateId}
                                data-action="attach-distro-external"
                                disabled={env.isApplying}
                                className="cs-run-btn cs-run-btn--ready"
                                onClick={() => void store.attachDiscoveredDistroExternal(cand)}
                              >
                                <UiIcon name="magnet" size={12} />
                                <span>一键外部附着接入（共用模型 · 连 :8188）</span>
                              </button>
                              <button
                                type="button"
                                data-enroll-distro={cand.candidateId}
                                data-action="prepare-coldstart-enroll"
                                disabled={env.isApplying || env.isEnrollingColdStart}
                                className="cs-toolbar-btn"
                                title="需核对 main.py、python.exe 与 custom_nodes 清单并人工确认后，才授权插件自动冷启"
                                onClick={() => {
                                  setEnrollUserChecked(false);
                                  setEnrollNodesChecked(false);
                                  void store.prepareColdStartEnrollment({
                                    comfyInstallDir: cand.comfyCodeDir,
                                    ...(cand.pythonExists ? { pythonExecPath: cand.pythonExecPath } : {}),
                                    comfySharedDir: cand.primaryAssetRoot,
                                  });
                                }}
                              >
                                <UiIcon name="shield" size={12} />
                                <span>授权由插件自动冷启</span>
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              data-bind-distro={cand.candidateId}
                              disabled={env.isApplying}
                              className="cs-run-btn cs-run-btn--ready"
                              onClick={() => void store.bindDiscoveredDistro(cand)}
                            >
                              <UiIcon name="magnet" size={12} />
                              <span>一键接入（支持自动冷启）</span>
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="cs-env-distro-paths cs-mono">
                        <div>源码目录：{cand.comfyCodeDir}</div>
                        <div>
                          解释器：{cand.pythonExecPath} {cand.pythonExists ? '✓' : '（未找到）'}
                        </div>
                        <div>已发现 .safetensors 权重：{cand.modelSummaryCount} 个</div>
                        {cand.coldStartNoticeZh && (
                          <div className="cs-env-distro-trust-note">{cand.coldStartNoticeZh}</div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {env.enrollmentTicket && (
                <div className="cs-env-ticket-card" data-enroll-ticket-card="true" role="region" aria-label="人工授权冷启确认单">
                  <div className="cs-env-ticket-head">
                    <strong>
                      <UiIcon name="shield" size={13} /> 显式授权由插件自动冷启 ComfyUI
                    </strong>
                    <button
                      type="button"
                      className="cs-toolbar-btn"
                      onClick={() => store.dismissEnrollmentTicket()}
                    >
                      取消
                    </button>
                  </div>
                  <div className="cs-env-distro-paths cs-mono">
                    <div>入口脚本：{env.enrollmentTicket.mainPyPath}</div>
                    <div>解释器：{env.enrollmentTicket.pythonExecPath ?? '（沿用默认解释器）'}</div>
                    <div>
                      既有第三方 custom_nodes：
                      {env.enrollmentTicket.customNodeDirs.length + env.enrollmentTicket.customNodeFiles.length} 个
                      {env.enrollmentTicket.customNodeDirs.length + env.enrollmentTicket.customNodeFiles.length > 0 &&
                        `（${[...env.enrollmentTicket.customNodeDirs, ...env.enrollmentTicket.customNodeFiles].slice(0, 8).join(', ')}）`}
                    </div>
                  </div>
                  <ul className="cs-env-enroll-warnings">
                    {env.enrollmentTicket.riskWarningsZh.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                  <label className="cs-twin-toggle-row">
                    <input
                      type="checkbox"
                      data-enroll-confirm-check="true"
                      checked={enrollUserChecked}
                      onChange={(e) => setEnrollUserChecked(e.target.checked)}
                    />
                    <span>我已核对上述真实 main.py 与解释器路径，授权本插件登记 SHA-256 信任锚并按需自动冷启</span>
                  </label>
                  {env.enrollmentTicket.customNodeDirs.length + env.enrollmentTicket.customNodeFiles.length > 0 && (
                    <label className="cs-twin-toggle-row">
                      <input
                        type="checkbox"
                        data-enroll-nodes-check="true"
                        checked={enrollNodesChecked}
                        onChange={(e) => setEnrollNodesChecked(e.target.checked)}
                      />
                      <span>我已知晓并信任该目录内既有第三方 custom_nodes 的代码执行风险</span>
                    </label>
                  )}
                  <div className="cs-env-quick-bar">
                    <button
                      type="button"
                      data-action="confirm-coldstart-enroll"
                      className="cs-run-btn cs-run-btn--ready"
                      disabled={
                        env.isEnrollingColdStart ||
                        !enrollUserChecked ||
                        (env.enrollmentTicket.customNodeDirs.length + env.enrollmentTicket.customNodeFiles.length > 0 &&
                          !enrollNodesChecked)
                      }
                      onClick={() =>
                        void store.confirmColdStartEnrollment({
                          acknowledgeCustomNodes: enrollNodesChecked,
                        })
                      }
                    >
                      <UiIcon name="check" size={12} />
                      <span>{env.isEnrollingColdStart ? '正在计算 SHA-256 信任清单…' : '确认授权并启用自动冷启'}</span>
                    </button>
                    <button
                      type="button"
                      className="cs-toolbar-btn"
                      onClick={() => store.dismissEnrollmentTicket()}
                    >
                      放弃（仅用外部附着）
                    </button>
                  </div>
                </div>
              )}

              {/* v0.2.3 Wave 2B: manual path editing (POST /comfy-scratch/api/env/apply) */}
              <section className="cs-env-manual-card" data-env-manual-paths="true" aria-label="手动填写路径">
                <button
                  type="button"
                  className="cs-env-manual-toggle"
                  data-action="toggle-manual-env-paths"
                  aria-expanded={manualPathsOpen}
                  onClick={() => {
                    if (!manualPathsOpen) fillManualPathsFromReport();
                    setManualPathsOpen((v) => !v);
                  }}
                >
                  <UiIcon name="edit" size={13} />
                  <span className="cs-env-manual-title">手动填写 / 粘贴路径</span>
                  <span className="cs-env-manual-sub">自动扫描找不到，或想指定别的目录时用</span>
                  <UiIcon name={manualPathsOpen ? 'chevron-up' : 'chevron-down'} size={11} />
                </button>
                {manualPathsOpen && (
                  <form
                    className="cs-env-manual-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void store.applyManualEnvironmentPaths({
                        comfyInstallDir: manualInstallDir,
                        comfySharedDir: manualSharedDir,
                        pythonExecPath: manualPythonPath,
                        comfyBaseUrl: manualBaseUrl,
                        exitSimulator: manualExitSimulator,
                        allowRemoteBaseUrl: manualAllowRemoteBaseUrl,
                      });
                    }}
                  >
                    <label className="cs-env-manual-field">
                      <span className="cs-env-manual-label">ComfyUI 安装目录</span>
                      <input
                        type="text"
                        className="cs-env-input cs-mono"
                        data-input="manual-comfy-install-dir"
                        spellCheck={false}
                        placeholder="如 E:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI"
                        value={manualInstallDir}
                        onChange={(e) => setManualInstallDir(e.target.value)}
                      />
                      <span className="cs-env-manual-hint">放着 main.py 的那个文件夹</span>
                    </label>
                    <label className="cs-env-manual-field">
                      <span className="cs-env-manual-label">共享模型目录</span>
                      <input
                        type="text"
                        className="cs-env-input cs-mono"
                        data-input="manual-comfy-shared-dir"
                        spellCheck={false}
                        placeholder="如 E:\Comfy-Desktop\ComfyUI-Shared"
                        value={manualSharedDir}
                        onChange={(e) => setManualSharedDir(e.target.value)}
                      />
                      <span className="cs-env-manual-hint">里面有 models / input / output 的那一层</span>
                    </label>
                    <label className="cs-env-manual-field">
                      <span className="cs-env-manual-label">Python 解释器</span>
                      <input
                        type="text"
                        className="cs-env-input cs-mono"
                        data-input="manual-python-exec-path"
                        spellCheck={false}
                        placeholder="如 E:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\.venv\Scripts\python.exe"
                        value={manualPythonPath}
                        onChange={(e) => setManualPythonPath(e.target.value)}
                      />
                      <span className="cs-env-manual-hint">启动 ComfyUI 用的 python.exe</span>
                    </label>
                    <label className="cs-env-manual-field">
                      <span className="cs-env-manual-label">ComfyUI 地址</span>
                      <input
                        type="text"
                        className="cs-env-input cs-mono"
                        data-input="manual-comfy-base-url"
                        spellCheck={false}
                        inputMode="url"
                        placeholder="http:// 或 https:// 开头，留空不改"
                        value={manualBaseUrl}
                        onChange={(e) => setManualBaseUrl(e.target.value)}
                      />
                      <span className="cs-env-manual-hint">已经在运行的 ComfyUI 网页地址，留空则保持不变</span>
                    </label>
                    <label className="cs-well-check cs-env-manual-check">
                      <input
                        type="checkbox"
                        checked={manualExitSimulator}
                        onChange={(e) => setManualExitSimulator(e.target.checked)}
                      />
                      <span>应用后连接真实 ComfyUI（退出零显存沙盒）</span>
                    </label>
                    <label className="cs-well-check cs-env-manual-check">
                      <input
                        type="checkbox"
                        data-input="manual-allow-remote-base-url"
                        checked={manualAllowRemoteBaseUrl}
                        onChange={(e) => setManualAllowRemoteBaseUrl(e.target.checked)}
                      />
                      <span>允许连接非本机 ComfyUI 地址（局域网/远端，提示词将发往该主机）</span>
                    </label>
                    <div className="cs-env-manual-actions">
                      <button
                        type="submit"
                        data-action="apply-manual-env-paths"
                        disabled={env.isApplying}
                        className="cs-run-btn cs-run-btn--ready"
                      >
                        <UiIcon name="check" size={12} />
                        {env.isApplying ? '应用中…' : '应用并重新体检'}
                      </button>
                      {env.report?.simulatorMode === 'disabled' && (
                        <button
                          type="button"
                          className="cs-env-manual-secondary"
                          onClick={fillManualPathsFromReport}
                        >
                          <UiIcon name="restore" size={12} />
                          回填当前配置
                        </button>
                      )}
                    </div>
                  </form>
                )}
              </section>
            </div>
          )}

          {/* ==================== TAB 3: WHITELISTED CUSTOM NODES MANAGER ==================== */}
          {env.activeTab === 'nodes' && (
            <div className="cs-env-section">
              <div className="cs-shield-strip">
                <div className="cs-shield-strip-bar">
                  <span className="cs-shield-strip-title">
                    <UiIcon name="shield" size={14} />
                    <span>已防止 PyTorch GPU 版被覆盖 · 核心控图无需插件</span>
                  </span>
                  <button
                    type="button"
                    className="cs-shield-strip-toggle"
                    onClick={() => setNodesHelpOpen((v) => !v)}
                  >
                    {nodesHelpOpen ? '收起说明' : '保护机制'}
                    <UiIcon name={nodesHelpOpen ? 'chevron-up' : 'chevron-down'} size={11} />
                  </button>
                </div>
                {nodesHelpOpen && (
                  <div className="cs-shield-strip-detail">
                    「图生图」「内置 Canny 线稿控图」「快速高清精修」无需第三方插件即可使用。下方 4 款精选开源扩展使用固定版本，安装时会锁定当前 CUDA / ROCm 版 <code>torch</code>，避免被替换成 CPU 版。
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
                              ? '已安装并启用'
                              : isDisabled
                                ? '已停用（可随时恢复）'
                                : `约 ${formatBytesHuman(node.estimatedSizeBytes)}`}
                          </span>
                        </div>
                      </div>

                      <p className="cs-env-pack-sub">{node.subtitleZh}</p>
                      <div className="cs-env-pack-tags">
                        <span className="cs-env-style-tag">
                          <UiIcon name="sparkle" size={12} />
                          {node.unlocksSummaryZh}
                        </span>
                      </div>
                      {node.heavyDepsWarningZh && (
                        <div className="cs-env-tip-inline">
                          <UiIcon name="info" size={12} /> {node.heavyDepsWarningZh}
                        </div>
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
                            {isEnabled ? (
                              <>
                                <UiIcon name="ban" size={12} />
                                停用
                              </>
                            ) : (
                              <>
                                <UiIcon name="play" size={12} />
                                重新启用
                              </>
                            )}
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
                    <strong>已选 {env.selectedNodeIds.length} 个扩展</strong>
                    <span> · 安装时锁定 PyTorch 版本并校验压缩包安全</span>
                  </div>
                  {!pendingNodeTicket && activeNodeJob?.status !== 'running' && (
                    <button
                      type="button"
                      data-action="prepare-custom-nodes"
                      disabled={env.isApplying || env.selectedNodeIds.length === 0}
                      className="cs-run-btn cs-run-btn--ready"
                      onClick={() => void store.prepareCustomNodeInstallTicket()}
                    >
                      {env.isApplying ? (
                        '检查中…'
                      ) : (
                        <>
                          <UiIcon name="wrench" size={12} />
                          生成安装确认单
                        </>
                      )}
                    </button>
                  )}
                </div>

                {pendingNodeTicket && (
                  <div className="cs-env-ticket-panel" data-testid="custom-node-ticket-panel">
                    <div className="cs-env-ticket-title">
                      <UiIcon name="lock" size={12} /> 扩展安装确认单 · 自动直出模式下也需你手动确认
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
                          <UiIcon name="check" size={12} />
                          确认安装扩展
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={env.isApplying}
                          className="cs-run-btn cs-run-btn--ready"
                          onClick={() => void store.prepareCustomNodeInstallTicket()}
                        >
                          <UiIcon name="refresh" size={12} />
                          确认已过期，刷新后安装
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
                            ? activeNodeJob.stepDetailZh ?? '安装中…'
                            : activeNodeJob.status === 'completed'
                              ? activeNodeJob.stepDetailZh ?? '安装完成'
                              : `安装失败：${activeNodeJob.errorZh ?? ''}`}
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
                      {activeNodeJob.rollbackRecovery && (
                        <button
                          type="button"
                          className="cs-run-btn cs-run-btn--ready"
                          disabled={env.isApplying}
                          onClick={() => void store.recoverCustomNodeInstall()}
                        >
                          重试恢复原安装
                        </button>
                      )}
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
              <StorageLedger store={store}/>
              <div className="cs-env-inspect-actions">
                <button
                  type="button"
                  className="cs-pill cs-pill--action"
                  onClick={() => void store.refreshEnvironmentInspection()}
                >
                  <UiIcon name="refresh" size={12} />
                  重新检测环境
                </button>
                {health.simulatorMode === 'disabled' && (
                  <button
                    type="button"
                    data-action="switch-to-simulator"
                    disabled={env.isApplying}
                    className="cs-pill cs-pill--action"
                    onClick={() => void store.switchBackToSimulator()}
                  >
                    <UiIcon name="flask" size={12} />
                    切回{SANDBOX_DISPLAY_NAME_ZH}
                  </button>
                )}
              </div>

              {/* Extensible Zero-VRAM Twin GPU Profile Registry & Custom GPU Creator */}
              {health.simulatorMode === 'rx9070xt_twin' && (
                <div className="cs-env-mode-card" data-testid="twin-gpu-sandbox-card">
                  <div className="cs-env-disk-label">
                    <strong>
                      <UiIcon name="flask" size={12} />
                      {SANDBOX_DISPLAY_NAME_ZH} · 模拟不同显卡
                    </strong>
                    <button
                      type="button"
                      data-action="toggle-custom-gpu-form"
                      className="cs-pill cs-pill--action"
                      onClick={() => setCustomGpuFormOpen((v) => !v)}
                    >
                      {customGpuFormOpen ? (
                        '收起新增表单'
                      ) : (
                        <>
                          <UiIcon name="plus" size={12} />
                          新增自定义仿真显卡
                        </>
                      )}
                    </button>
                  </div>
                  <p className="cs-env-pack-sub">
                    未安装 ComfyUI 也能零显存试用全谱系显卡（6G～32G / N卡·A卡·Intel Arc·核显）。切换画像实时联动底座推荐、物理显存/页文件水位与炼丹风险预检。
                  </p>

                  {/* T014: Vendor / Camp Filter Pills */}
                  <div
                    className="cs-twin-filter-bar"
                    role="group"
                    aria-label="仿真显卡阵营筛选"
                    data-testid="twin-gpu-vendor-filters"
                  >
                    {(
                      [
                        { id: 'all', label: `全部 (${twinFilterCounts.all})` },
                        { id: 'nvidia', label: `NVIDIA (${twinFilterCounts.nvidia})` },
                        { id: 'amd', label: `AMD (${twinFilterCounts.amd})` },
                        {
                          id: 'intel_or_igpu',
                          label: `Intel·核显 (${twinFilterCounts.intel_or_igpu})`,
                        },
                        { id: 'custom', label: `自定义 (${twinFilterCounts.custom})` },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        data-twin-filter={item.id}
                        className={`cs-env-cat-pill ${
                          twinVendorFilter === item.id ? 'cs-env-cat-pill--active' : ''
                        }`}
                        onClick={() => setTwinVendorFilter(item.id)}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>

                  <div className="cs-twin-profile-grid">
                    {filteredTwinProfiles.length === 0 ? (
                      <div className="cs-twin-empty-state">
                        <span>暂无自定义仿真显卡画像。</span>
                        <button
                          type="button"
                          className="cs-pill cs-pill--mini cs-pill--action"
                          onClick={() => setCustomGpuFormOpen(true)}
                        >
                          <UiIcon name="plus" size={12} />
                          从 {WINDOWS_GPU_SKU_CATALOG.length} 款常见显卡快选添加
                        </button>
                      </div>
                    ) : (
                      filteredTwinProfiles.map((prof) => {
                        const active = env.twinActiveProfileId === prof.profileId;
                        const isMirrorCard = prof.profileId === 'mirror_host_gpu';
                        const mirroredHost =
                          isMirrorCard &&
                          env.report?.hostPhysicalGpu &&
                          env.report.hostPhysicalGpu.vendor !== 'unknown'
                            ? env.report.hostPhysicalGpu
                            : null;
                        const mirrorShortName = mirroredHost
                          ? mirroredHost.modelName
                              .replace(/^NVIDIA\s+GeForce\s+/i, '')
                              .replace(/^AMD\s+Radeon\s+/i, '')
                              .replace(/^Intel\(R\)\s+/i, 'Intel ')
                              .trim()
                          : '';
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
                                <strong className="cs-twin-profile-title">
                                  {stripEmoji(prof.labelZh)}
                                </strong>
                                <span className="cs-env-chip cs-twin-profile-badge">
                                  {stripEmoji(prof.badgeZh)}
                                </span>
                              </div>
                              <div className="cs-twin-profile-specs">
                                {isMirrorCard ? (
                                  mirroredHost ? (
                                    <>
                                      <span className="cs-twin-spec-pill">
                                        本机 · {mirrorShortName}
                                      </span>
                                      {mirroredHost.vramTotalBytes > 0 && (
                                        <span className="cs-twin-spec-pill cs-mono">
                                          {formatGbCompact(mirroredHost.vramTotalBytes)} VRAM
                                        </span>
                                      )}
                                      {typeof mirroredHost.pagefileTotalBytes === 'number' &&
                                        mirroredHost.pagefileTotalBytes > 0 && (
                                          <span className="cs-twin-spec-pill cs-mono">
                                            {formatGbCompact(mirroredHost.pagefileTotalBytes)} 页文件
                                          </span>
                                        )}
                                      {mirroredHost.archFamily && (
                                        <span className="cs-twin-spec-pill">
                                          {getArchShortTagZh(mirroredHost.archFamily)}
                                        </span>
                                      )}
                                      {typeof mirroredHost.computeThroughputIndex === 'number' && (
                                        <span className="cs-twin-spec-pill cs-mono">
                                          {mirroredHost.computeThroughputIndex.toFixed(2)}x
                                        </span>
                                      )}
                                      {mirroredHost.vendor === 'amd' && (
                                        <span className="cs-twin-spec-pill cs-twin-spec-pill--warn">
                                          ROCm 严苛分块
                                        </span>
                                      )}
                                    </>
                                  ) : (
                                    <span className="cs-twin-spec-pill">
                                      自动同步本机真实显卡型号与显存规格
                                    </span>
                                  )
                                ) : (
                                  <>
                                    <span className="cs-twin-spec-pill cs-mono">
                                      {formatGbCompact(prof.vramTotalBytes)} VRAM
                                    </span>
                                    <span className="cs-twin-spec-pill cs-mono">
                                      {formatGbCompact(prof.pagefileTotalBytes)} 页文件
                                    </span>
                                    <span className="cs-twin-spec-pill">
                                      {getArchShortTagZh(prof.archFamily)}
                                    </span>
                                    <span className="cs-twin-spec-pill cs-mono">
                                      {(prof.computeThroughputIndex ?? 1).toFixed(2)}x
                                    </span>
                                    {prof.hipTileCrashStrict && (
                                      <span className="cs-twin-spec-pill cs-twin-spec-pill--warn">
                                        ROCm 严苛分块
                                      </span>
                                    )}
                                  </>
                                )}
                              </div>
                              <span className="cs-twin-profile-sub">{prof.summaryZh}</span>
                            </button>
                            {!prof.builtin && (
                              <button
                                type="button"
                                aria-label={`删除自定义仿真显卡 ${stripEmoji(prof.labelZh)}`}
                                className="cs-twin-profile-del"
                                disabled={env.isApplying}
                                onClick={() => void store.deleteCustomTwinGpuProfile(prof.profileId)}
                              >
                                <UiIcon name="close" size={12} />
                              </button>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>

                  {customGpuFormOpen && (
                    <div className="cs-twin-custom-form" data-testid="custom-twin-gpu-form">
                      {/* T014: 24+ Real Windows GPU SKU Quick-Pick */}
                      <div className="cs-twin-sku-box" data-testid="twin-sku-quickpick">
                        <div className="cs-twin-sku-header">
                          <span className="cs-twin-sku-title">
                            常见显卡快选库（{WINDOWS_GPU_SKU_CATALOG.length} 款一键填入，可二次微调）
                          </span>
                        </div>
                        <div className="cs-twin-sku-controls">
                          <input
                            type="text"
                            data-testid="twin-sku-search"
                            className="cs-env-input cs-twin-sku-search"
                            placeholder="搜型号，如 5090 / 4070 / 3060 / 9070 / B580 / 780M"
                            value={skuSearchQuery}
                            onChange={(e) => setSkuSearchQuery(e.target.value)}
                          />
                          <select
                            aria-label="选择常见 Windows 显卡型号"
                            data-testid="twin-sku-select"
                            className="cs-well-select cs-twin-sku-select"
                            value={selectedSkuId}
                            onChange={(e) => {
                              const picked = findWindowsGpuSkuById(e.target.value);
                              if (picked) {
                                applySkuPresetToForm(picked);
                              } else {
                                setSelectedSkuId('');
                              }
                            }}
                          >
                            <option value="">
                              {filteredSkuCatalog.length > 0
                                ? `— 下拉选择显卡型号 (${filteredSkuCatalog.length} 款匹配) —`
                                : '— 无匹配型号，可直接手动填写下方参数 —'}
                            </option>
                            {SKU_GROUP_ORDER.map((group) => {
                              const items = filteredSkuCatalog.filter(group.match);
                              if (items.length === 0) return null;
                              return (
                                <optgroup key={group.key} label={group.labelZh}>
                                  {items.map((sku) => (
                                    <option key={sku.skuId} value={sku.skuId}>
                                      {sku.labelZh} · {sku.vramGb}G VRAM / {sku.defaultPagefileGb}G PF
                                    </option>
                                  ))}
                                </optgroup>
                              );
                            })}
                          </select>
                        </div>
                        {activeSkuPreset && (
                          <div className="cs-twin-sku-hint">
                            <UiIcon name="info" size={12} />
                            <span>
                              已填入 {activeSkuPreset.modelName}：{activeSkuPreset.tierHintZh}（相对算力{' '}
                              {activeSkuPreset.computeThroughputIndex.toFixed(2)}x）
                            </span>
                          </div>
                        )}
                      </div>

                      <div className="cs-twin-form-grid">
                        <label className="cs-ctrl-label cs-twin-field-full">
                          <span>显卡型号名称</span>
                          <input
                            type="text"
                            data-testid="custom-twin-model-name"
                            className="cs-env-input"
                            placeholder="如 NVIDIA GeForce RTX 5090 / Arc B580 / RX 7900 XTX"
                            value={customGpuModelName}
                            onChange={(e) => setCustomGpuModelName(e.target.value)}
                          />
                        </label>
                        <label className="cs-ctrl-label">
                          <span>架构厂商</span>
                          <select
                            data-testid="custom-twin-vendor"
                            className="cs-well-select"
                            value={customGpuVendor}
                            onChange={(e) => {
                              const nextVendor = e.target.value as Exclude<
                                DetectedGpuVendor,
                                'unknown'
                              >;
                              setCustomGpuVendor(nextVendor);
                              if (vendorForArchFamily(customGpuArchFamily) !== nextVendor) {
                                const nextArch = defaultArchForVendor(nextVendor);
                                setCustomGpuArchFamily(nextArch);
                                setCustomGpuHipStrict(nextVendor === 'amd');
                              }
                            }}
                          >
                            <option value="nvidia">NVIDIA CUDA</option>
                            <option value="amd">AMD ROCm</option>
                            <option value="intel_or_igpu">Intel / 核显</option>
                          </select>
                        </label>
                        <label className="cs-ctrl-label">
                          <span>架构代际</span>
                          <select
                            data-testid="custom-twin-arch-family"
                            className="cs-well-select"
                            value={customGpuArchFamily}
                            onChange={(e) => {
                              const nextArch = e.target.value as GpuArchitectureFamily;
                              setCustomGpuArchFamily(nextArch);
                              const nextVendor = vendorForArchFamily(nextArch);
                              setCustomGpuVendor(nextVendor);
                              setCustomGpuHipStrict(nextArch.startsWith('amd_'));
                            }}
                          >
                            {(
                              Object.keys(GPU_ARCH_FAMILY_LABELS_ZH) as GpuArchitectureFamily[]
                            ).map((archKey) => (
                              <option key={archKey} value={archKey}>
                                {GPU_ARCH_FAMILY_LABELS_ZH[archKey]}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>

                      <div className="cs-twin-metrics-grid">
                        <label className="cs-ctrl-label">
                          <span>显存 (GB)</span>
                          <input
                            type="number"
                            data-testid="custom-twin-vram-gb"
                            min={0.5}
                            max={192}
                            step={0.5}
                            className="cs-well-input cs-mono"
                            value={customGpuVramGb}
                            onChange={(e) => {
                              const n = Number(e.target.value);
                              setCustomGpuVramGb(Number.isFinite(n) && n > 0 ? n : 8);
                            }}
                          />
                        </label>
                        <label className="cs-ctrl-label">
                          <span>系统内存 (GB)</span>
                          <input
                            type="number"
                            data-testid="custom-twin-ram-gb"
                            min={4}
                            max={512}
                            step={4}
                            className="cs-well-input cs-mono"
                            value={customGpuRamGb}
                            onChange={(e) => {
                              const n = Number(e.target.value);
                              setCustomGpuRamGb(Number.isFinite(n) && n > 0 ? n : 32);
                            }}
                          />
                        </label>
                        <label className="cs-ctrl-label">
                          <span>页文件 (GB)</span>
                          <input
                            type="number"
                            data-testid="custom-twin-pagefile-gb"
                            min={2}
                            max={256}
                            step={0.5}
                            className="cs-well-input cs-mono"
                            value={customGpuPagefileGb}
                            onChange={(e) => {
                              const n = Number(e.target.value);
                              setCustomGpuPagefileGb(Number.isFinite(n) && n > 0 ? n : 12);
                            }}
                          />
                        </label>
                      </div>

                      <label className="cs-twin-toggle-row">
                        <input
                          type="checkbox"
                          data-testid="custom-twin-hip-strict"
                          checked={customGpuHipStrict}
                          onChange={(e) => setCustomGpuHipStrict(e.target.checked)}
                        />
                        <span>
                          <strong>开启 ROCm 严格分块死锁模拟</strong>
                          <small>
                            对裸 VAEDecode 或 tile &lt; 512 触发 HIP 静默死锁仿真（A 卡默认开启）
                          </small>
                        </span>
                      </label>

                      <div className="cs-env-ticket-btns">
                        <button
                          type="button"
                          data-action="save-custom-twin-gpu"
                          disabled={env.isApplying || customGpuModelName.trim().length < 2}
                          className="cs-run-btn cs-run-btn--ready"
                          onClick={() => {
                            void store
                              .saveCustomTwinGpuProfile({
                                labelZh: `自定义 · ${customGpuModelName.trim()} (${customGpuVramGb}GB)`,
                                vendor: customGpuVendor,
                                archFamily: customGpuArchFamily,
                                modelName: customGpuModelName.trim(),
                                vramGb: customGpuVramGb,
                                ramGb: customGpuRamGb,
                                pagefileGb: customGpuPagefileGb,
                                hipTileCrashStrict: customGpuHipStrict,
                              })
                              .then((ok) => {
                                if (ok) {
                                  setCustomGpuModelName('');
                                  setSelectedSkuId('');
                                  setSkuSearchQuery('');
                                  setCustomGpuFormOpen(false);
                                }
                              });
                          }}
                        >
                          <UiIcon name="check" size={12} />
                          保存并切换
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
                      {formatBytesHuman(env.report.detectedGpu.vramTotalBytes)}
                      {env.report.detectedGpu.archFamily
                        ? ` · ${getArchShortTagZh(env.report.detectedGpu.archFamily)}`
                        : ''}
                      {env.report.detectedGpu.pagefileTotalBytes
                        ? ` · 页文件 ${formatGbCompact(env.report.detectedGpu.pagefileTotalBytes)}`
                        : ''}
                      )
                    </strong>
                  </div>
                  <div className="cs-env-kv">
                    <span>当前性能档位</span>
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
                    <span>已识别的模型文件</span>
                    <strong>
                      Checkpoints {env.report.modelCounts.checkpoints} · UNet{' '}
                      {env.report.modelCounts.unet} · CLIP {env.report.modelCounts.clip} · VAE{' '}
                      {env.report.modelCounts.vae} · ControlNet{' '}
                      {env.report.modelCounts.controlnet ?? 0} · LoRA {env.report.modelCounts.loras}{' '}
                      · 超分 {env.report.modelCounts.upscaleModels}
                    </strong>
                  </div>
                  <div className="cs-env-kv">
                    <span>底座就绪情况</span>
                    <strong>
                      Krea 2 / Qwen：{env.report.krea2Ready ? '✓ 就绪' : '○ 缺底座'} ｜ Illustrious /
                      SDXL：{env.report.illustriousReady ? '✓ 就绪' : '○ 缺底座'}
                    </strong>
                  </div>

                  {env.report.warningsZh.map((w, idx) => (
                    <div key={`warn-${idx}`} className="cs-env-warn-inline">
                      <UiIcon name="alert" size={12} /> {w}
                    </div>
                  ))}
                  {env.report.tipsZh.map((tip, idx) => (
                    <div key={`tip-${idx}`} className="cs-env-tip-inline">
                      <UiIcon name="info" size={12} /> {tip}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="cs-env-empty">正在读取本机硬件与环境体检数据…</div>
              )}
            </div>
          )}

          {/* ==================== TAB 5: BUILTIN REDACTED SETTINGS (NON-DSH HOSTS) ==================== */}
          {showSettingsTab && env.activeTab === 'settings' && (
            <div className="cs-env-section cs-settings-section" data-env-settings-panel="true">
              <div className="cs-env-info-banner">
                <UiIcon name="shield" size={13} />
                <div>
                  <strong>独立宿主运行设置与脱敏密钥管理</strong>
                  <p>
                    修改后立即热生效（无需重启），敏感 API Key 仅单向写入本机隔离配置，绝不回传前端或写入日志。
                  </p>
                </div>
              </div>

              {(settingsFormErrorZh || hostSettings.lastErrorZh) && (
                <div className="cs-drawer-alert cs-drawer-alert--error" role="alert" data-settings-error="true">
                  <UiIcon name="alert" size={12} /> {settingsFormErrorZh ?? hostSettings.lastErrorZh}
                </div>
              )}

              <form
                className="cs-settings-form"
                data-settings-form="true"
                onSubmit={(e) => {
                  e.preventDefault();
                  setSettingsFormErrorZh(null);
                  const watchdogSecNum = Number(settingsWatchdogSec);
                  if (!Number.isFinite(watchdogSecNum) || watchdogSecNum < 1 || watchdogSecNum > 86400) {
                    setSettingsFormErrorZh('静默死锁看门狗超时必须为 1 ~ 86400 秒之间的数字。');
                    return;
                  }
                  const autoPurgeSecNum = Number(settingsAutoPurgeSec);
                  if (!Number.isFinite(autoPurgeSecNum) || autoPurgeSecNum < 0 || autoPurgeSecNum > 86400) {
                    setSettingsFormErrorZh('自动释放显存延迟必须为 0 ~ 86400 秒之间的数字。');
                    return;
                  }

                  const secretsPayload: Partial<Record<ComfyScratchSecretKey, string>> = {};
                  const clearSecretsList: ComfyScratchSecretKey[] = [];
                  for (const key of ['civitaiApiKey', 'hfToken', 'cloudTrainerApiKey'] as const) {
                    if (clearSecretFlags[key]) {
                      clearSecretsList.push(key);
                    } else if (secretDrafts[key].trim().length > 0) {
                      secretsPayload[key] = secretDrafts[key].trim();
                    }
                  }

                  const trimmedComfyUrl = settingsComfyBaseUrl.trim();
                  void store
                    .saveHostSettings({
                      ...(trimmedComfyUrl ? { comfyBaseUrl: trimmedComfyUrl } : {}),
                      ...(settingsAllowRemote ? { allowRemoteComfyBaseUrl: true } : {}),
                      proxyUrl: settingsProxyUrl.trim(),
                      githubMirrorPrefix: githubMirrorPrefix.trim(),
                      cloudTrainerBaseUrl: settingsCloudTrainerUrl.trim(),
                      watchdogSilentMs: Math.round(watchdogSecNum * 1000),
                      autoPurgeIdleMs: Math.round(autoPurgeSecNum * 1000),
                      belowNormalPriority: settingsBelowNormal,
                      defaultGateMode: settingsDefaultGateMode,
                      defaultTier: settingsDefaultTier,
                      ...(Object.keys(secretsPayload).length > 0 ? { secrets: secretsPayload } : {}),
                      ...(clearSecretsList.length > 0 ? { clearSecrets: clearSecretsList } : {}),
                    })
                    .then((ok) => {
                      if (ok) {
                        setSecretDrafts({
                          civitaiApiKey: '',
                          hfToken: '',
                          cloudTrainerApiKey: '',
                        });
                        setClearSecretFlags({
                          civitaiApiKey: false,
                          hfToken: false,
                          cloudTrainerApiKey: false,
                        });
                        setSettingsAllowRemote(false);
                      }
                    });
                }}
              >
                {/* Section 1: Connection & Proxy */}
                <section className="cs-settings-card" aria-label="连接与网络代理">
                  <div className="cs-settings-card-head">
                    <UiIcon name="globe" size={13} />
                    <strong>连接与网络代理</strong>
                  </div>
                  <label className="cs-env-manual-field">
                    <span className="cs-env-manual-label">ComfyUI 服务地址</span>
                    <input
                      type="text"
                      className="cs-env-input cs-mono"
                      data-settings-input="comfyBaseUrl"
                      spellCheck={false}
                      inputMode="url"
                      placeholder="http:// 或 https:// 开头（默认本机端口）"
                      value={settingsComfyBaseUrl}
                      onChange={(e) => setSettingsComfyBaseUrl(e.target.value)}
                    />
                    <span className="cs-env-manual-hint">
                      非本机环回地址需勾选下方显式放行，队列忙碌时禁止切换后端地址。
                    </span>
                  </label>
                  <label className="cs-well-check cs-env-manual-check">
                    <input
                      type="checkbox"
                      data-settings-input="allowRemoteComfyBaseUrl"
                      checked={settingsAllowRemote}
                      onChange={(e) => setSettingsAllowRemote(e.target.checked)}
                    />
                    <span>显式批准连接非本机（局域网 / 远程）ComfyUI 地址</span>
                  </label>
                  <label className="cs-env-manual-field">
                    <span className="cs-env-manual-label">海外模型源 HTTP/HTTPS 代理</span>
                    <input
                      type="text"
                      className="cs-env-input cs-mono"
                      data-settings-input="proxyUrl"
                      spellCheck={false}
                      inputMode="url"
                      placeholder="http:// 或 https:// 开头；留空时自动读取系统代理"
                      value={settingsProxyUrl}
                      onChange={(e) => setSettingsProxyUrl(e.target.value)}
                    />
                    <span className="cs-env-manual-hint">
                      {hostSettings.data?.systemProxyDetected ? '已检出系统代理' : '未检出系统代理'}，魔搭和高校镜像始终直连。
                    </span>
                  </label>
                  <label className="cs-env-manual-field">
                    <span className="cs-env-manual-label">自定义 GitHub 加速前缀（可选）</span>
                    <input className="cs-env-input cs-env-path cs-mono" data-settings-input="githubMirrorPrefix"
                      type="url" spellCheck={false} value={githubMirrorPrefix}
                      onChange={e => setGithubMirrorPrefix(e.target.value)}
                      placeholder="留空默认多节点自动切换，如 https://gh-proxy.org" />
                    <span className="cs-env-manual-hint">
                      仅适用于 ComfyUI 源码和白名单扩展归档，下载后核验 SHA-256。
                    </span>
                  </label>
                </section>

                {/* Section 2: Guardrails, Auto-Purge & Performance */}
                <section className="cs-settings-card" aria-label="防死锁看门狗与电脑解放策略">
                  <div className="cs-settings-card-head">
                    <UiIcon name="activity" size={13} />
                    <strong>看门狗、显存自动释放与默认偏好</strong>
                  </div>
                  <div className="cs-settings-grid-2">
                    <label className="cs-env-manual-field">
                      <span className="cs-env-manual-label">静默死锁超时（秒）</span>
                      <input
                        type="number"
                        min={1}
                        max={86400}
                        step={1}
                        className="cs-env-input cs-mono"
                        data-settings-input="watchdogSilentSec"
                        value={settingsWatchdogSec}
                        onChange={(e) => setSettingsWatchdogSec(e.target.value)}
                      />
                      <span className="cs-env-manual-hint">默认 600 秒（10 分钟），超时自动硬重启</span>
                    </label>
                    <label className="cs-env-manual-field">
                      <span className="cs-env-manual-label">出图后自动释放显存（秒）</span>
                      <input
                        type="number"
                        min={0}
                        max={86400}
                        step={1}
                        className="cs-env-input cs-mono"
                        data-settings-input="autoPurgeIdleSec"
                        value={settingsAutoPurgeSec}
                        onChange={(e) => setSettingsAutoPurgeSec(e.target.value)}
                      />
                      <span className="cs-env-manual-hint">默认 15 秒；填 0 表示出图完立即卸载</span>
                    </label>
                  </div>
                  <div className="cs-settings-grid-2">
                    <label className="cs-env-manual-field">
                      <span className="cs-env-manual-label">默认执行门禁</span>
                      <select
                        className="cs-env-input"
                        data-settings-input="defaultGateMode"
                        value={settingsDefaultGateMode}
                        onChange={(e) =>
                          setSettingsDefaultGateMode(
                            e.target.value === 'auto_run' ? 'auto_run' : 'review_first',
                          )
                        }
                      >
                        <option value="review_first">先审积木再跑（推荐）</option>
                        <option value="auto_run">自动直出（下载与炼丹仍需人工确认）</option>
                      </select>
                    </label>
                    <label className="cs-env-manual-field">
                      <span className="cs-env-manual-label">默认安全画质档位</span>
                      <select
                        className="cs-env-input"
                        data-settings-input="defaultTier"
                        value={settingsDefaultTier}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v === 'safe_720p' || v === 'balanced_864p' || v === 'high_1080p') {
                            setSettingsDefaultTier(v);
                          }
                        }}
                      >
                        <option value="safe_720p">{HARDWARE_TIER_PRESETS.safe_720p.labelZh}</option>
                        <option value="balanced_864p">{HARDWARE_TIER_PRESETS.balanced_864p.labelZh}</option>
                        <option value="high_1080p">{HARDWARE_TIER_PRESETS.high_1080p.labelZh}</option>
                      </select>
                    </label>
                  </div>
                  <label className="cs-well-check cs-env-manual-check">
                    <input
                      type="checkbox"
                      data-settings-input="belowNormalPriority"
                      checked={settingsBelowNormal}
                      onChange={(e) => setSettingsBelowNormal(e.target.checked)}
                    />
                    <span>后台运行 ComfyUI 时自动设为低优先级（BelowNormal，不卡前台办公/游戏）</span>
                  </label>
                  <label className="cs-env-manual-field">
                    <span className="cs-env-manual-label">云端炼丹 Worker 地址（可选）</span>
                    <input
                      type="text"
                      className="cs-env-input cs-mono"
                      data-settings-input="cloudTrainerBaseUrl"
                      spellCheck={false}
                      inputMode="url"
                      placeholder="https:// 开头（仅 HTTPS 端点可自动携带 API Key）"
                      value={settingsCloudTrainerUrl}
                      onChange={(e) => setSettingsCloudTrainerUrl(e.target.value)}
                    />
                  </label>
                </section>

                {/* Section 3: Write-Only Redacted Secrets */}
                <section className="cs-settings-card" aria-label="脱敏 API 密钥管理">
                  <div className="cs-settings-card-head">
                    <UiIcon name="lock" size={13} />
                    <strong>敏感 API 密钥（只写不回传明文）</strong>
                  </div>
                  {(
                    [
                      {
                        key: 'civitaiApiKey',
                        labelZh: 'Civitai API Key',
                        hintZh: '仅发往 civitai.com 官方域，用于解锁受限模型与高速下载',
                      },
                      {
                        key: 'hfToken',
                        labelZh: 'HuggingFace Token',
                        hintZh: '仅发往 huggingface.co 官方域，用于访问受门控开源权重',
                      },
                      {
                        key: 'cloudTrainerApiKey',
                        labelZh: '云端炼丹 Worker API Key',
                        hintZh: '仅发往上方配置的受信任 HTTPS 云端炼丹 Worker 源',
                      },
                    ] as const
                  ).map((item) => {
                    const isConfigured =
                      hostSettings.data?.secretsConfigured[item.key] === true;
                    const markedClear = clearSecretFlags[item.key];
                    const hasDraft = secretDrafts[item.key].trim().length > 0;
                    return (
                      <div
                        key={item.key}
                        className="cs-settings-secret-row"
                        data-secret-row={item.key}
                        data-secret-configured={isConfigured ? 'true' : 'false'}
                      >
                        <div className="cs-settings-secret-top">
                          <label
                            htmlFor={`cs-settings-secret-${item.key}`}
                            className="cs-env-manual-label"
                          >
                            {item.labelZh}
                          </label>
                          <span
                            className={`cs-settings-secret-pill ${
                              markedClear
                                ? 'cs-settings-secret-pill--clear'
                                : hasDraft
                                  ? 'cs-settings-secret-pill--pending'
                                  : isConfigured
                                    ? 'cs-settings-secret-pill--ok'
                                    : 'cs-settings-secret-pill--empty'
                            }`}
                            data-secret-status={item.key}
                          >
                            {markedClear
                              ? '保存后清空'
                              : hasDraft
                                ? '保存后覆盖'
                                : isConfigured
                                  ? '已配置（已脱敏）'
                                  : '未配置'}
                          </span>
                        </div>
                        <div className="cs-settings-secret-controls">
                          <input
                            id={`cs-settings-secret-${item.key}`}
                            type="password"
                            autoComplete="new-password"
                            className="cs-env-input cs-mono"
                            data-settings-secret={item.key}
                            disabled={markedClear || hostSettings.isSaving}
                            placeholder={
                              isConfigured
                                ? '已保存 · 输入新密钥可覆盖，留空保持不变'
                                : '粘贴密钥（留空则不设置）'
                            }
                            value={secretDrafts[item.key]}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              setSecretDrafts((prev) => ({ ...prev, [item.key]: nextVal }));
                            }}
                          />
                          <button
                            type="button"
                            data-settings-clear-secret={item.key}
                            disabled={(!isConfigured && !markedClear) || hostSettings.isSaving}
                            className={`cs-settings-clear-btn ${
                              markedClear ? 'cs-settings-clear-btn--armed' : ''
                            }`}
                            onClick={() => {
                              setClearSecretFlags((prev) => {
                                const next = !prev[item.key];
                                if (next) {
                                  setSecretDrafts((d) => ({ ...d, [item.key]: '' }));
                                }
                                return { ...prev, [item.key]: next };
                              });
                            }}
                          >
                            {markedClear ? '撤销清空' : '清空'}
                          </button>
                        </div>
                        <span className="cs-env-manual-hint">{item.hintZh}</span>
                      </div>
                    );
                  })}
                </section>

                {/* Actions */}
                <div className="cs-settings-footer">
                  <button
                    type="submit"
                    data-action="save-host-settings"
                    disabled={hostSettings.isSaving || hostSettings.isLoading}
                    className="cs-run-btn cs-run-btn--ready"
                  >
                    <UiIcon name="check" size={12} />
                    <span>{hostSettings.isSaving ? '正在保存并热生效…' : '保存并立即生效'}</span>
                  </button>
                  <button
                    type="button"
                    data-action="reload-host-settings"
                    disabled={hostSettings.isLoading || hostSettings.isSaving}
                    className="cs-env-manual-secondary"
                    onClick={() => {
                      setSettingsFormErrorZh(null);
                      setSecretDrafts({
                        civitaiApiKey: '',
                        hfToken: '',
                        cloudTrainerApiKey: '',
                      });
                      setClearSecretFlags({
                        civitaiApiKey: false,
                        hfToken: false,
                        cloudTrainerApiKey: false,
                      });
                      void store.refreshHostSettings();
                    }}
                  >
                    <UiIcon name="refresh" size={12} />
                    <span>重新读取</span>
                  </button>
                  {hostSettings.lastSavedAt && (
                    <span className="cs-settings-saved-hint" data-settings-saved="true">
                      <UiIcon name="check" size={11} /> 已保存生效
                    </span>
                  )}
                </div>
              </form>
            </div>
          )}
        </div>
        </div>
        </div>
      </aside>
    </div>
  );
}
