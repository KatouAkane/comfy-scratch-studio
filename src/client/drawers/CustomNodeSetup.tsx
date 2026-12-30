import React, { useState } from 'react';
import { UiIcon } from '../scratch/UiIcons.js';
import type { EnvironmentSetupDrawerProps } from './EnvironmentSetupDrawer.js';
import { formatBytesHuman } from './env-format.js';

export function CustomNodeSetup({ store, snapshot }: EnvironmentSetupDrawerProps) {
  const { env } = snapshot;
  const [nodeLogsExpanded, setNodeLogsExpanded] = useState(false);
  const [nodesHelpOpen, setNodesHelpOpen] = useState(false);
  const activeNodeJob = env.customNodeJob;
  const pendingNodeTicket =
    activeNodeJob?.status === 'awaiting_confirmation' ? activeNodeJob.ticket : null;
  const enabledNodesCount = env.customNodes.filter((n) => n.state === 'installed_enabled').length;
  if (env.activeTab !== 'nodes') return null;
  return (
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
  );
}
