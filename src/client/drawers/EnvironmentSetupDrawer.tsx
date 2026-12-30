import { RemoteComputePanel } from './RemoteComputePanel.js';
import React, { useEffect } from 'react';
import { CURATED_BASE_MODEL_PACKS, SANDBOX_DISPLAY_NAME_ZH } from '../../shared/index.js';
import type { StudioStore, StudioStoreSnapshot } from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';
import { BaseModelCatalog } from './BaseModelCatalog.js';
import { ExistingInstallation } from './ExistingInstallation.js';
import { CustomNodeSetup } from './CustomNodeSetup.js';
import { EnvironmentInspection } from './EnvironmentInspection.js';
import { HostSettingsPanel } from './HostSettingsPanel.js';

export interface EnvironmentSetupDrawerProps {
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
  /** Wave 1: Render as full-page Settings view on wide desktop (left 188px nav rail + wide content) */
  readonly fullPage?: boolean;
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
  const { env, health, hostCapabilities } = snapshot;
  const showSettingsTab = hostCapabilities.showBuiltinSettingsTab;
  const content = React.useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (content.current) content.current.scrollTop = 0;
  }, [env.activeTab, env.open]);
  useEffect(() => {
    if (!env.open || env.activeTab === 'inspect') return;
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) store.closeEnvDrawer();
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [env.open, env.activeTab, store]);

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
  const enabledNodesCount = env.customNodes.filter((n) => n.state === 'installed_enabled').length;

  const staticOnly = snapshot.hostSettings.data?.staticColdStartOnly === true;
  const envErrorLooksUntrusted = Boolean(
    env.lastErrorZh &&
      (/UNTRUSTED|外部附着|执行信任依据|缺少独立授权依据|单文件扩展|custom_nodes|摘要与宿主受管记录不一致|已漂移|信任凭据|冷启/.test(env.lastErrorZh)),
  );
  const firstUntrustedDistro = env.discoveredDistros.find((d) => d.coldStartTrusted === false) ?? env.discoveredDistros[0] ?? null;
  const enrollFallbackDir = firstUntrustedDistro?.comfyCodeDir ?? env.report?.comfyCodeDir ?? '';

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
        {/* Tabs: vertical 188px rail on wide full-page Settings, wrapping tabs on narrow */}
        <nav
          className={fullPage ? 'cs-env-sidebar-nav' : 'cs-drawer-tabs cs-env-tabs'}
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
              {envErrorLooksUntrusted && !staticOnly && enrollFallbackDir && (
                <button
                  type="button"
                  className="cs-toolbar-btn cs-toolbar-btn--active"
                  data-action="env-error-prepare-enroll"
                  onClick={() => {
                    store.clearEnvError();
                    void store.prepareColdStartEnrollment({
                      comfyInstallDir: enrollFallbackDir,
                      ...(firstUntrustedDistro?.pythonExists
                        ? { pythonExecPath: firstUntrustedDistro.pythonExecPath }
                        : env.report?.pythonExists && env.report.pythonExecPath
                          ? { pythonExecPath: env.report.pythonExecPath }
                          : {}),
                      ...(firstUntrustedDistro?.primaryAssetRoot
                        ? { comfySharedDir: firstUntrustedDistro.primaryAssetRoot }
                        : env.report?.primaryAssetRoot
                          ? { comfySharedDir: env.report.primaryAssetRoot }
                          : {}),
                    });
                  }}
                >
                  人工确认授权冷启
                </button>
              )}
              {envErrorLooksUntrusted && firstUntrustedDistro ? (
                <button
                  type="button"
                  className="cs-toolbar-btn"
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

        <div className="cs-drawer-body" ref={content}>
          {env.activeTab==='remote' && <RemoteComputePanel store={store} snapshot={snapshot}/>}
          <BaseModelCatalog store={store} snapshot={snapshot} />
          <ExistingInstallation store={store} snapshot={snapshot} />
          <CustomNodeSetup store={store} snapshot={snapshot} />
          <EnvironmentInspection store={store} snapshot={snapshot} />
          {showSettingsTab && <HostSettingsPanel store={store} snapshot={snapshot} />}
        </div>
        </div>
        </div>
      </aside>
    </div>
  );
}
