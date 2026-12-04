import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { resolveHardwareTierId } from '../../compiler/index.js';
import {
  BLOCK_CATALOG,
  HARDWARE_TIER_PRESETS,
  QUICK_STYLE_PRESETS,
  inferWorkspaceChainArch,
  type BackendProcessState,
  type HealthSnapshotPayload,
  type HardwareTierId,
  type QuickStylePresetId,
} from '../../shared/index.js';
import {
  EnvironmentSetupDrawer,
  LoraSearchDrawer,
  TrainingStudioDrawer,
} from '../drawers/index.js';
import {
  createStageBroadcastBridge,
  detectCurrentDarkTheme,
  FloatingPipStage,
  openPopoutStage,
  PreviewStagePanel,
  type StageBroadcastBridge,
} from '../stage/index.js';
import {
  getActiveChainIds,
  getSharedStudioStore,
  type StudioStore,
} from '../store/index.js';
import { BlockPalette, type PaletteTileSpec } from './BlockPalette.js';
import {
  ScratchCanvas,
  createBlockDragSession,
  createPaletteDragSession,
  type DragSessionState,
} from './ScratchCanvas.js';

export interface ComfyScratchWorkbenchProps {
  readonly mode: 'right-dock' | 'main-wide';
  readonly store?: StudioStore;
  readonly onFloatWindow?: () => void;
  readonly onPopoutWindow?: () => void;
  readonly onToggleFullscreen?: () => void;
}

const HARDWARE_TIER_ORDER: readonly HardwareTierId[] = [
  'safe_720p',
  'balanced_864p',
  'high_1080p',
];

const QUICK_PRESET_ORDER: readonly QuickStylePresetId[] = [
  'break_dimension_cinema_lighting',
  'delicate_brush_anime_wallpaper',
];

function formatBackendStateZh(
  state: BackendProcessState,
  health?: HealthSnapshotPayload,
): string {
  if (health?.ownershipMode === 'external_attached') {
    return '🔗 已附着外部实例 (:8188)';
  }
  switch (state) {
    case 'cold_stopped':
      if (health?.simulatorMode === 'rx9070xt_twin') {
        return '仿真器待命 (0MB)';
      }
      return health?.distroKind === 'akibanzu_launcher'
        ? '未启动 (0MB · 秋叶包)'
        : 'ComfyUI 未启动 (0MB)';
    case 'starting':
      return '按需冷启中…';
    case 'ready_idle':
      return '后端就绪 · 空闲';
    case 'executing':
      return '正在生成中';
    case 'deadlocked':
      return '检测到静默卡死';
    case 'restarting':
      return '8s 重启恢复中…';
    case 'error':
      return '后端异常';
  }
}

export function ComfyScratchWorkbench({
  mode,
  store: injectedStore,
  onFloatWindow,
  onPopoutWindow,
  onToggleFullscreen,
}: ComfyScratchWorkbenchProps): React.ReactElement {
  const store = injectedStore ?? getSharedStudioStore();
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [dragSession, setDragSession] = useState<DragSessionState | null>(null);
  const [paletteOpenInCompact, setPaletteOpenInCompact] = useState(false);
  const [stageCollapsedInDock, setStageCollapsedInDock] = useState(false);
  const [dockStageHeight, setDockStageHeight] = useState(296);
  const [saveFormOpen, setSaveFormOpen] = useState(false);
  const [draftPresetTitle, setDraftPresetTitle] = useState('');
  const [draftPresetSummary, setDraftPresetSummary] = useState('');
  const [savePresetBusy, setSavePresetBusy] = useState(false);
  const [savePresetError, setSavePresetError] = useState<string | null>(null);
  const resizeStateRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const broadcastRef = useRef<StageBroadcastBridge | null>(null);

  // Connect reference-counted Host SSE stream while mounted
  useEffect(() => {
    return store.connect();
  }, [store]);

  // Cross-window BroadcastChannel sync (theme + selected stage job) with same-origin Pop-out Stage
  useEffect(() => {
    const bridge = createStageBroadcastBridge({
      onSelectJob: (jobId) => store.selectStageJob(jobId, 0),
    });
    broadcastRef.current = bridge;

    if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.body) {
      const observer = new MutationObserver(() => {
        bridge.syncTheme(detectCurrentDarkTheme());
      });
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-ds-dark-theme'],
      });
      return () => {
        observer.disconnect();
        bridge.close();
        broadcastRef.current = null;
      };
    }
    return () => {
      bridge.close();
      broadcastRef.current = null;
    };
  }, [store]);

  // Resizable top preview stage height in narrow right-dock mode (220px ~ 360px, DESIGN_TOKENS.md §5.1)
  useEffect(() => {
    const handleMove = (e: PointerEvent) => {
      const resize = resizeStateRef.current;
      if (!resize) return;
      const next = Math.max(220, Math.min(440, resize.startHeight + (e.clientY - resize.startY)));
      setDockStageHeight(next);
    };
    const handleUp = () => {
      resizeStateRef.current = null;
    };
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, []);

  const handleFloatStage = useCallback((): void => {
    if (onFloatWindow) {
      onFloatWindow();
      return;
    }
    store.togglePipStage();
  }, [onFloatWindow, store]);

  const handlePopoutStage = useCallback((): void => {
    if (onPopoutWindow) {
      onPopoutWindow();
      return;
    }
    void openPopoutStage({
      store,
      ...(onFloatWindow ? { onNativeFloat: onFloatWindow } : {}),
    });
  }, [onFloatWindow, onPopoutWindow, store]);

  // Global keyboard shortcuts for Undo (Ctrl+Z) & Redo (Ctrl+Y / Ctrl+Shift+Z)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const activeEl = document.activeElement as HTMLElement | null;
      const isTextInput =
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.isContentEditable);
      if (isTextInput) return;

      const lower = e.key.toLowerCase();
      if (lower === 'z' && !e.shiftKey) {
        if (store.undo()) {
          e.preventDefault();
        }
      } else if (lower === 'y' || (lower === 'z' && e.shiftKey)) {
        if (store.redo()) {
          e.preventDefault();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [store]);

  const { workspace, compiled, health, idleState } = snapshot;
  const activeTier = useMemo(
    () => resolveHardwareTierId(workspace.blocks[workspace.rootHatId]?.params.tier),
    [workspace],
  );
  const activeChainArch = useMemo(() => inferWorkspaceChainArch(workspace), [workspace]);
  const blockErrorCount = useMemo(
    () => compiled.diagnostics.filter((d) => d.severity === 'BLOCK').length,
    [compiled.diagnostics],
  );
  const warnCount = useMemo(
    () => compiled.diagnostics.filter((d) => d.severity === 'WARN').length,
    [compiled.diagnostics],
  );

  const handleQuickInsertTile = (tile: PaletteTileSpec): void => {
    const chainIds = getActiveChainIds(workspace);
    const selectedId = snapshot.selectedBlockId;
    let insertAfterId: string = workspace.rootHatId;

    if (selectedId && chainIds.includes(selectedId)) {
      const selNode = workspace.blocks[selectedId];
      if (selNode && BLOCK_CATALOG[selNode.kind].hasBottomTab) {
        insertAfterId = selectedId;
      } else {
        const idx = chainIds.indexOf(selectedId);
        insertAfterId = idx > 0 ? (chainIds[idx - 1] ?? workspace.rootHatId) : workspace.rootHatId;
      }
    } else {
      const lastNonTerminal = [...chainIds]
        .reverse()
        .find((id) => {
          const n = workspace.blocks[id];
          return n && BLOCK_CATALOG[n.kind].hasBottomTab;
        });
      insertAfterId = lastNonTerminal ?? workspace.rootHatId;
    }

    store.addBlockAfter(tile.kind, insertAfterId, {
      arch: tile.arch,
      ...(tile.params ? { params: tile.params } : {}),
    });
  };

  const openSavePresetForm = (): void => {
    const builtInTitles = new Set(Object.values(QUICK_STYLE_PRESETS).map((p) => p.labelZh));
    if (!draftPresetTitle.trim() && workspace.title && !builtInTitles.has(workspace.title)) {
      setDraftPresetTitle(workspace.title);
    }
    setSavePresetError(null);
    setSaveFormOpen(true);
  };

  const handleSubmitSavePreset = async (): Promise<void> => {
    if (savePresetBusy) return;
    setSavePresetBusy(true);
    setSavePresetError(null);
    try {
      const res = await store.saveCurrentAsCustomPreset({
        labelZh: draftPresetTitle,
        ...(draftPresetSummary.trim() ? { summaryZh: draftPresetSummary } : {}),
      });
      if (res.ok) {
        setSaveFormOpen(false);
        setDraftPresetTitle('');
        setDraftPresetSummary('');
      } else {
        setSavePresetError(res.error ?? '保存模板失败');
      }
    } finally {
      setSavePresetBusy(false);
    }
  };

  return (
    <div
      className={`cs-studio-root cs-studio-root--${mode}`}
      data-cs-mode={mode}
      data-cs-arch={activeChainArch}
      data-cs-tier={activeTier}
    >
      {/* 1. Global 44px Control Bar (DESIGN_TOKENS.md §4.1) */}
      <header className="cs-header-bar">
        <div className="cs-header-left">
          {/* Execution Gate Segmented Control */}
          <div
            className="cs-segmented"
            role="radiogroup"
            aria-label="运行门禁模式"
            title="下载线上 LoRA 与启动炼丹始终强制人工确认，不受自动模式豁免"
          >
            <button
              type="button"
              role="radio"
              aria-checked={workspace.gateMode === 'review_first'}
              data-gate-mode="review_first"
              className={`cs-seg-btn ${workspace.gateMode === 'review_first' ? 'cs-seg-btn--active' : ''}`}
              onClick={() => store.setGateMode('review_first')}
            >
              🔍 先审积木再跑
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={workspace.gateMode === 'auto_run'}
              data-gate-mode="auto_run"
              className={`cs-seg-btn ${workspace.gateMode === 'auto_run' ? 'cs-seg-btn--active' : ''}`}
              onClick={() => store.setGateMode('auto_run')}
            >
              ⚡ 自动直出 <span className="cs-lock-mini" title="下载 LoRA 与炼丹始终强制人工确认">🔒</span>
            </button>
          </div>

          {/* RX 9070 XT 16G 3-Tier Safety Preset Switcher */}
          <div className="cs-tier-switcher" role="group" aria-label="RX 9070 XT 硬件安全三档">
            {HARDWARE_TIER_ORDER.map((tierId) => {
              const info = HARDWARE_TIER_PRESETS[tierId];
              const selected = activeTier === tierId;
              return (
                <button
                  key={tierId}
                  type="button"
                  data-tier-btn={tierId}
                  aria-pressed={selected}
                  className={`cs-tier-btn ${selected ? 'cs-tier-btn--active' : ''}`}
                  title={info.estimatedHintZh}
                  onClick={() => store.setHardwareTier(tierId)}
                >
                  {tierId === 'safe_720p'
                    ? '🛡 保底 720p'
                    : tierId === 'balanced_864p'
                      ? '⚖ 中档 864p'
                      : '🎬 高档 1080p'}
                </button>
              );
            })}
          </div>
        </div>

        <div className="cs-header-right">
          {/* PC-Liberation Status Pill + Quick Purge / Idle Queue */}
          <div className="cs-liberation-group">
            <button
              type="button"
              className="cs-pill cs-pill--status cs-pill--clickable"
              data-action="open-env-status-pill"
              title={
                health.ownershipMode === 'external_attached'
                  ? '已和平连接绘世启动器/外部 ComfyUI（空闲仅调 /free，绝不误关启动器）· 点击打开环境体检'
                  : '按需冷启：拼积木零显存占用 · 点击打开环境兼容与精选底座库'
              }
              onClick={() => store.openEnvDrawer()}
            >
              <span
                className={`cs-dot cs-dot--${health.backendState}`}
                aria-hidden="true"
              />
              <span>{formatBackendStateZh(health.backendState, health)}</span>
            </button>
            <button
              type="button"
              className={`cs-pill cs-pill--action cs-pill--env ${snapshot.env.open ? 'cs-pill--lora-open' : ''}`}
              data-action="open-env-drawer"
              title="一键接入秋叶整合包 / 零环境自动适配部署 / 五大分类精选底座库"
              onClick={() => store.openEnvDrawer()}
            >
              🩺 环境/底座
              {snapshot.env.unreadAgentPlanCount > 0 && (
                <span className="cs-lora-unread-badge">{snapshot.env.unreadAgentPlanCount}</span>
              )}
            </button>
            <span className="cs-vae-badge" title="RX 9070 XT 红线 1：全局锁死 VAEDecodeTiled 512/64">
              ⬡ VAE 512/64 🔒
            </span>
            <button
              type="button"
              className={`cs-pill cs-pill--action cs-pill--lora ${snapshot.lora.open ? 'cs-pill--lora-open' : ''}`}
              data-action="open-lora-drawer"
              title="多源搜 LoRA（1500ms 代理探测 + 国内源切换 + 封面人工确认 .safetensors）"
              onClick={() => store.openLoraDrawer()}
            >
              ◈ 搜 LoRA
              {snapshot.lora.unreadAgentPushCount > 0 && (
                <span className="cs-lora-unread-badge">{snapshot.lora.unreadAgentPushCount}</span>
              )}
            </button>
            <button
              type="button"
              className={`cs-pill cs-pill--action cs-pill--train ${snapshot.training.open ? 'cs-pill--train-open' : ''}`}
              data-action="open-training-drawer"
              title="云端 ai-toolkit 优先炼丹（图集筛选 + 费用/8.7GB 页文件预检 + 强制人工审批）"
              onClick={() => store.openTrainingDrawer()}
            >
              🧪 炼丹
              {snapshot.training.unreadAgentDraftCount > 0 && (
                <span className="cs-train-unread-badge">
                  {snapshot.training.unreadAgentDraftCount}
                </span>
              )}
            </button>
            <button
              type="button"
              className="cs-pill cs-pill--action"
              title="发送 POST /free 卸载模型并释放显存/页文件"
              onClick={() => void store.purgeVramNow()}
            >
              🧹 释放显存
            </button>
            <button
              type="button"
              className={`cs-pill cs-pill--action ${idleState.awayModeEnabled ? 'cs-pill--idle-on' : ''}`}
              title="离开电脑 · 闲时队列开关（适合错峰跑高档 1080p）"
              onClick={() => void store.toggleAwayIdleQueue()}
            >
              🌙 闲时队列 ({health.idleQueueDepth})
            </button>
          </div>

          {/* Primary Generate / Guardrail Fix Action */}
          <div className="cs-run-group">
            {!compiled.ok ? (
              <button
                type="button"
                data-action="fix-guardrails"
                className="cs-run-btn cs-run-btn--blocked"
                onClick={() => store.fixGuardrails()}
              >
                ⛔ 存在 {blockErrorCount} 项硬件红线阻断 · 点击一键修复
              </button>
            ) : (
              <>
                <button
                  type="button"
                  data-action="run-generate"
                  disabled={snapshot.isSubmitting}
                  className={`cs-run-btn ${warnCount > 0 ? 'cs-run-btn--warn' : 'cs-run-btn--ready'}`}
                  onClick={() => void store.submitGenerate('normal')}
                >
                  {snapshot.isSubmitting
                    ? '提交中…'
                    : warnCount > 0
                      ? `⚠ 生成 (含 ${warnCount} 告警)`
                      : '▶ 生成'}
                </button>
                <button
                  type="button"
                  className="cs-icon-head-btn"
                  title="加入离开电脑 · 闲时队列"
                  onClick={() => void store.submitGenerate('idle')}
                >
                  🌙
                </button>
              </>
            )}
          </div>

          {/* Window / Stage Controls */}
          <div className="cs-window-actions">
            {mode === 'right-dock' && (
              <button
                type="button"
                className="cs-icon-head-btn"
                title={paletteOpenInCompact ? '收起积木箱' : '展开七色积木箱'}
                onClick={() => setPaletteOpenInCompact((v) => !v)}
              >
                🧱
              </button>
            )}
            <button
              type="button"
              className={`cs-icon-head-btn ${snapshot.pipStageOpen ? 'cs-icon-head-btn--active' : ''}`}
              data-header-action="float"
              title="浮窗 (Float)"
              onClick={handleFloatStage}
            >
              ⧉
            </button>
            <button
              type="button"
              className="cs-icon-head-btn"
              data-header-action="popout"
              title="独立窗口 (Pop-out)"
              onClick={handlePopoutStage}
            >
              ↗
            </button>
            {onToggleFullscreen && (
              <button
                type="button"
                className="cs-icon-head-btn"
                data-header-action="fullscreen"
                title="全屏切换"
                onClick={onToggleFullscreen}
              >
                ⛶
              </button>
            )}
          </div>
        </div>
      </header>

      {/* T011: Smart Non-Intrusive First-Time Local Onboarding Guidance Banner (0 Silent Downloads!) */}
      {health.simulatorMode === 'rx9070xt_twin' &&
        !snapshot.env.bannerDismissed &&
        (health.hasExistingLocalDistro || health.canBootstrapLocalGpu) && (
          <div className="cs-env-guidance-banner" data-testid="env-guidance-banner">
            <div className="cs-env-guidance-text">
              {health.hasExistingLocalDistro ? (
                <span>
                  ✨ 检测到本机已安装 ComfyUI 环境（如秋叶绘世包 / 真机目录），支持 0 流量无损原位接入
                </span>
              ) : (
                <span>
                  🚀 检测到本机显卡 <strong>{health.gpuLabel ?? '可用独显'}</strong>，免预装 Python/Git 即可一键自动适配部署本地真机与 10+ 款精选底座
                </span>
              )}
            </div>
            <div className="cs-env-guidance-actions">
              <button
                type="button"
                data-action="banner-open-env"
                className="cs-pill cs-pill--action cs-pill--env-cta"
                onClick={() =>
                  store.openEnvDrawer({
                    tab: health.hasExistingLocalDistro ? 'existing' : 'bootstrap',
                  })
                }
              >
                {health.hasExistingLocalDistro ? '📂 立即一键接入' : '⚡ 查看部署与底座方案'}
              </button>
              <button
                type="button"
                aria-label="关闭环境提示条"
                className="cs-env-banner-close"
                onClick={() => store.dismissEnvBanner()}
              >
                ✕
              </button>
            </div>
          </div>
        )}

      {/* 2. Quick Style & Persistent Custom Template Strip (DESIGN_TOKENS.md §4.2 + T010) */}
      <section className="cs-preset-strip" aria-label="风格预设与自定义模板库">
        {QUICK_PRESET_ORDER.map((presetId) => {
          const preset = QUICK_STYLE_PRESETS[presetId];
          const selected = snapshot.activePresetId === presetId;
          const isKrea = preset.arch === 'krea2';
          return (
            <button
              key={presetId}
              type="button"
              data-preset-card={presetId}
              aria-pressed={selected}
              className={[
                'cs-preset-card',
                isKrea ? 'cs-preset-card--krea2' : 'cs-preset-card--illustrious',
                selected ? 'cs-preset-card--active' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onClick={() => store.applyQuickPreset(presetId)}
            >
              <div className="cs-preset-card-top">
                <strong className="cs-preset-card-title">{preset.labelZh}</strong>
                <span className={`cs-arch-pill cs-arch-pill--${preset.arch}`}>
                  {isKrea ? 'KREA 2 · 自然语言' : 'ILLUSTRIOUS · TAGS'}
                </span>
              </div>
              <div className="cs-preset-card-desc">{preset.summaryZh}</div>
            </button>
          );
        })}

        {snapshot.customPresets.map((preset) => {
          const selected = snapshot.activePresetId === preset.presetId;
          const isKrea = preset.arch === 'krea2';
          return (
            <div key={preset.presetId} className="cs-preset-card-wrap">
              <button
                type="button"
                data-preset-card={preset.presetId}
                data-preset-custom="true"
                aria-pressed={selected}
                className={[
                  'cs-preset-card',
                  'cs-preset-card--custom',
                  isKrea ? 'cs-preset-card--krea2' : 'cs-preset-card--illustrious',
                  selected ? 'cs-preset-card--active' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => store.applyCustomPreset(preset.presetId)}
              >
                <div className="cs-preset-card-top cs-preset-card-top--custom">
                  <strong className="cs-preset-card-title">{preset.labelZh}</strong>
                  <span className="cs-preset-card-badges">
                    <span className="cs-preset-custom-pill">★ 自定义</span>
                    <span className={`cs-arch-pill cs-arch-pill--${preset.arch}`}>
                      {isKrea ? 'KREA 2' : 'ILLUSTRIOUS'}
                    </span>
                  </span>
                </div>
                <div className="cs-preset-card-desc">{preset.summaryZh}</div>
              </button>
              <button
                type="button"
                className="cs-preset-delete-btn"
                data-delete-preset={preset.presetId}
                aria-label={`删除自定义模板 ${preset.labelZh}`}
                title={`删除自定义模板「${preset.labelZh}」`}
                onClick={(e) => {
                  e.stopPropagation();
                  void store.deleteCustomPreset(preset.presetId);
                }}
              >
                ✕
              </button>
            </div>
          );
        })}

        {!saveFormOpen ? (
          <button
            type="button"
            data-action="open-save-preset"
            className="cs-preset-card cs-preset-card--add"
            title="将当前积木画布（含底座、提示词、采样参数与 LoRA 链）存为持久自定义模板"
            onClick={openSavePresetForm}
          >
            <div className="cs-preset-card-top">
              <strong className="cs-preset-card-title">＋ 存为自定义模板</strong>
              <span className="cs-preset-custom-pill">持久保存</span>
            </div>
            <div className="cs-preset-card-desc">
              固定当前底座、提示词与 LoRA 组合，也可在对话中直接让 DSH 存模板
            </div>
          </button>
        ) : (
          <form
            className="cs-preset-save-form"
            data-testid="save-preset-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSubmitSavePreset();
            }}
          >
            <div className="cs-preset-save-row">
              <input
                type="text"
                className="cs-preset-save-input"
                data-input="preset-title"
                placeholder="模板名称（如：雨夜电影光 · Krea2）"
                maxLength={48}
                autoFocus
                value={draftPresetTitle}
                onChange={(e) => {
                  setDraftPresetTitle(e.target.value);
                  if (savePresetError) setSavePresetError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setSaveFormOpen(false);
                    setSavePresetError(null);
                  }
                }}
              />
              <button
                type="submit"
                data-action="confirm-save-preset"
                disabled={savePresetBusy}
                className="cs-preset-save-btn cs-preset-save-btn--primary"
              >
                {savePresetBusy ? '保存中…' : '保存'}
              </button>
              <button
                type="button"
                data-action="cancel-save-preset"
                className="cs-preset-save-btn"
                onClick={() => {
                  setSaveFormOpen(false);
                  setSavePresetError(null);
                }}
              >
                取消
              </button>
            </div>
            <input
              type="text"
              className="cs-preset-save-input cs-preset-save-input--sub"
              data-input="preset-summary"
              placeholder="副标题备注（选填，留空自动提取底座/分辨率/步数/LoRA）"
              maxLength={96}
              value={draftPresetSummary}
              onChange={(e) => setDraftPresetSummary(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setSaveFormOpen(false);
                  setSavePresetError(null);
                }
              }}
            />
            {savePresetError && (
              <div className="cs-preset-save-error" role="alert">
                {savePresetError}
              </div>
            )}
          </form>
        )}
      </section>

      {/* 3. Adaptive Workbench Body:
          - Narrow (<780px / right-dock): Top Resizable Preview Stage + Bottom Scratch Canvas
          - Wide (>=780px / main-wide or fullscreen): Left Palette + Center Scratch Canvas + Right Preview Stage */}
      <div className="cs-workbench-body">
        <div
          className={`cs-stage-host ${stageCollapsedInDock ? 'cs-stage-host--collapsed' : ''}`}
          style={{ '--cs-dock-stage-h': `${dockStageHeight}px` } as React.CSSProperties}
        >
          <PreviewStagePanel
            variant={mode === 'right-dock' ? 'dock' : 'wide'}
            store={store}
            snapshot={snapshot}
            collapsed={stageCollapsedInDock}
            onToggleCollapsed={() => setStageCollapsedInDock((v) => !v)}
            onFloatWindow={handleFloatStage}
            onPopoutWindow={handlePopoutStage}
            {...(onToggleFullscreen ? { onToggleFullscreen } : {})}
            onSelectJobBroadcast={(jobId) => broadcastRef.current?.selectJob(jobId)}
          />
          {!stageCollapsedInDock && (
            <div
              className="cs-stage-resizer"
              role="separator"
              aria-orientation="horizontal"
              aria-label="拖拽调整预览舞台高度"
              onPointerDown={(e) => {
                e.preventDefault();
                resizeStateRef.current = { startY: e.clientY, startHeight: dockStageHeight };
              }}
            />
          )}
        </div>

        <div
          className={`cs-palette-host ${
            mode === 'right-dock' && !paletteOpenInCompact ? 'cs-palette-host--collapsed-narrow' : ''
          }`}
        >
          <BlockPalette
            activeCategory={snapshot.paletteCategory}
            activeChainArch={activeChainArch}
            compact={mode === 'right-dock'}
            onSelectCategory={(cat) => store.setPaletteCategory(cat)}
            onStartDragTile={(tile, e) =>
              setDragSession(createPaletteDragSession(tile, workspace, e))
            }
            onQuickInsertTile={handleQuickInsertTile}
            onAddDraftTile={(tile) =>
              store.addDetachedBlock(tile.kind, {
                arch: tile.arch,
                ...(tile.params ? { params: tile.params } : {}),
              })
            }
          />
        </div>

        <div className="cs-canvas-host">
          <ScratchCanvas
            store={store}
            snapshot={snapshot}
            externalDrag={dragSession}
            onUpdateExternalDrag={setDragSession}
            onStartBlockDrag={(block, e) => setDragSession(createBlockDragSession(block, e))}
          />
        </div>
      </div>

      {/* Option B In-Window Draggable/Resizable Floating PiP Stage */}
      <FloatingPipStage
        store={store}
        snapshot={snapshot}
        onPopoutWindow={handlePopoutStage}
        onSelectJobBroadcast={(jobId) => broadcastRef.current?.selectJob(jobId)}
      />

      {/* T006: Multi-Source LoRA Discovery & Manual Confirmation Drawer */}
      <LoraSearchDrawer store={store} snapshot={snapshot} />

      {/* T007: Cloud-First ai-toolkit LoRA Training Curation & Approval Drawer */}
      <TrainingStudioDrawer store={store} snapshot={snapshot} />

      {/* T011: Distro Compatibility, Peaceful Attach & Auto-Adaptive Bootstrap Drawer */}
      <EnvironmentSetupDrawer store={store} snapshot={snapshot} />
    </div>
  );
}
