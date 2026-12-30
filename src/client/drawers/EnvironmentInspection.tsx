import { StorageLedger } from './StorageLedger.js';
import React, { useEffect, useMemo, useState } from 'react';
import {
  GPU_ARCH_FAMILY_LABELS_ZH,
  SANDBOX_DISPLAY_NAME_ZH,
  WINDOWS_GPU_SKU_CATALOG,
  findWindowsGpuSkuById,
  type DetectedGpuVendor,
  type GpuArchitectureFamily,
  type TwinGpuProfileSpec,
  type WindowsGpuSkuPreset,
} from '../../shared/index.js';
import { UiIcon } from '../scratch/UiIcons.js';
import { stripEmoji } from '../scratch/display-copy.js';
import type { EnvironmentSetupDrawerProps } from './EnvironmentSetupDrawer.js';
import { formatBytesHuman } from './env-format.js';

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

export function EnvironmentInspection({ store, snapshot }: EnvironmentSetupDrawerProps) {
  const { env, health } = snapshot;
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

  // Escape collapses the inline custom-GPU form first, then closes the drawer
  useEffect(() => {
    if (!env.open || env.activeTab !== 'inspect') return;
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
  }, [env.open, env.activeTab, customGpuFormOpen, store]);
  if (env.activeTab !== 'inspect') return null;
  return (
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
  );
}
