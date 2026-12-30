import React, { useEffect, useState } from 'react';
import {
  HARDWARE_TIER_PRESETS,
  type ComfyScratchSecretKey,
  type ExecutionGateMode,
  type HardwareTierId,
} from '../../shared/index.js';
import { UiIcon } from '../scratch/UiIcons.js';
import type { EnvironmentSetupDrawerProps } from './EnvironmentSetupDrawer.js';

export function HostSettingsPanel({ store, snapshot }: EnvironmentSetupDrawerProps) {
  const { env, hostSettings } = snapshot;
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
  const [staticOnly, setStaticOnly] = useState(hostSettings.data?.staticColdStartOnly ?? false);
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
    setStaticOnly(data.staticColdStartOnly ?? false);
    setSettingsBelowNormal(data.belowNormalPriority);
    setSettingsDefaultGateMode(data.defaultGateMode);
    setSettingsDefaultTier(data.defaultTier);
  }, [hostSettings.data]);

  if (env.activeTab !== 'settings') return null;
  return (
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
          if (!hostSettings.data || hostSettings.isSaving || hostSettings.isLoading) return;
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
              ...(staticOnly !== hostSettings.data?.staticColdStartOnly ? { staticColdStartOnly: staticOnly } : {}),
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

        <section className="cs-simple-step" aria-label="启动安全">
          <strong>启动安全</strong>
          <label className="cs-well-check cs-env-manual-check">
            <input type="checkbox" data-settings-input="staticColdStartOnly" checked={staticOnly}
              disabled={!hostSettings.data || hostSettings.isLoading || hostSettings.isSaving}
              onChange={e => setStaticOnly(e.target.checked)} />
            仅允许静态配置文件冷启
          </label>
          <span>保存后只允许宿主启动配置中指定的安装目录和解释器。已登记的便携包也需手动启动后连接。不会停止正在运行的引擎。</span>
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
            disabled={!hostSettings.data || hostSettings.isSaving || hostSettings.isLoading}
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
  );
}
