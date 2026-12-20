import React, { useState } from 'react';
import { UiIcon } from '../scratch/UiIcons.js';
import type { EnvironmentSetupDrawerProps } from './EnvironmentSetupDrawer.js';

export function ExistingInstallation({ store, snapshot }: EnvironmentSetupDrawerProps) {
  const { env } = snapshot;
  const staticOnly = snapshot.hostSettings.data?.staticColdStartOnly === true;
  const [enrollUserChecked, setEnrollUserChecked] = useState(false);
  const [enrollNodesChecked, setEnrollNodesChecked] = useState(false);
  const [distroHelpOpen, setDistroHelpOpen] = useState(false);
  const [manualPathsOpen, setManualPathsOpen] = useState(false);
  const [manualInstallDir, setManualInstallDir] = useState('');
  const [manualSharedDir, setManualSharedDir] = useState('');
  const [manualPythonPath, setManualPythonPath] = useState('');
  const [manualBaseUrl, setManualBaseUrl] = useState('');
  const [manualExitSimulator, setManualExitSimulator] = useState(true);
  const [manualAllowRemoteBaseUrl, setManualAllowRemoteBaseUrl] = useState(false);
  const fillManualPathsFromReport = (): void => {
    const report = env.report;
    // Sandbox reports point at simulator storage: only prefill from a real-machine report
    if (!report || report.simulatorMode !== 'disabled') return;
    setManualInstallDir(report.comfyCodeDir ?? '');
    setManualSharedDir(report.primaryAssetRoot ?? '');
    setManualPythonPath(report.pythonExecPath ?? '');
    setManualBaseUrl(report.comfyBaseUrl ?? '');
  };

  if (env.activeTab !== 'existing') return null;
  return (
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
          <strong>还没找到整合包？按这三步接入</strong>
          <ol className="cs-attach-steps">
            <li>找到整合包目录，确认里面有 ComfyUI 和入口文件 main.py。</li>
            <li>把目录粘贴到上方，点「扫描整合包」，核对模型位置。扫描不会授权启动。</li>
            <li>自行启动后连接，或核对解释器和第三方节点，再单独授权自动冷启。</li>
          </ol>
          <button type="button" className="cs-toolbar-btn" onClick={() => store.setEnvTab('bootstrap')}>没有整合包，查看底座部署</button>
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
                  {staticOnly || cand.coldStartTrusted !== true ? (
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
                        disabled={staticOnly || env.isApplying || env.isEnrollingColdStart}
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
                        <span>{staticOnly ? '仅允许静态配置文件冷启' : '授权由插件自动冷启'}</span>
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

      {!staticOnly && env.enrollmentTicket && (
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
  );
}
