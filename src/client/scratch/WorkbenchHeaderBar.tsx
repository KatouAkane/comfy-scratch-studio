import React, { useState } from 'react';
import {
  HARDWARE_TIER_PRESETS,
  QUICK_STYLE_PRESETS,
  type HardwareTierId,
} from '../../shared/index.js';
import type { StudioStore } from '../store/index.js';
import { stripEmoji, stripLeadingEmoji } from './display-copy.js';
import { QUICK_PRESET_ORDER, type StudioSnapshot } from './TemplateLibraryPanel.js';
import type { WorkbenchPrimaryTab, WorkbenchViewMode } from './workbench-layout.js';
import { UiIcon } from './UiIcons.js';

const HARDWARE_TIER_ORDER: readonly HardwareTierId[] = [
  'safe_720p',
  'balanced_864p',
  'high_1080p',
];

export interface WorkbenchHeaderBarProps {
  readonly mode: 'right-dock' | 'main-wide' | 'fullscreen';
  readonly store: StudioStore;
  readonly snapshot: StudioSnapshot;
  readonly activeTier: HardwareTierId;
  readonly primaryTab: WorkbenchPrimaryTab;
  readonly viewMode: WorkbenchViewMode;
  readonly focusCanvas: boolean;
  readonly paletteCollapsed: boolean;
  readonly stageCollapsed: boolean;
  readonly computeMenuOpen: boolean;
  readonly runMenuOpen: boolean;
  readonly computeMenuRef: React.RefObject<HTMLDivElement>;
  readonly runMenuRef: React.RefObject<HTMLDivElement>;
  readonly onSelectPrimaryTab: (tab: WorkbenchPrimaryTab) => void;
  readonly onToggleViewMode: () => void;
  readonly onOpenDirector: () => void;
  readonly onOpenLiveSketch: () => void;
  readonly onOpenCommandPalette: () => void;
  readonly onOpenGuidedTutorial?: () => void;
  readonly onOpenLearningQuests?: () => void;
  readonly onTogglePalette: () => void;
  readonly onToggleStage: () => void;
  readonly onToggleFocusCanvas: () => void;
  readonly onSetComputeMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  readonly onSetRunMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  readonly onFloatStage: () => void;
  readonly onPopoutStage: () => void;
  readonly onToggleFullscreen?: () => void;
}

function getActivePresetLabel(snapshot: StudioSnapshot): string {
  const pid = snapshot.activePresetId;
  if (pid && pid in QUICK_STYLE_PRESETS) {
    return stripLeadingEmoji(QUICK_STYLE_PRESETS[pid as keyof typeof QUICK_STYLE_PRESETS].labelZh);
  }
  const custom = snapshot.customPresets.find((c) => c.presetId === pid);
  if (custom) return `★ ${custom.labelZh}`;
  return '自定义工作流';
}

/**
 * Single-row 44px desktop top bar (NO left activity rail).
 * Left: Segmented view switcher (工坊 | 模板库 | 画廊 | 导演板 | 批扫)
 * Center: Preset quick-picker dropdown, Gate toggle, 3-tier hardware pill, Simulator notice & live long-task pill
 * Right: Run state machine split button, Ctrl+K command palette, Compute popover, and Settings button
 */
export function WorkbenchHeaderBar({
  mode,
  store,
  snapshot,
  activeTier,
  primaryTab,
  viewMode,
  focusCanvas,
  paletteCollapsed,
  stageCollapsed,
  runMenuOpen,
  computeMenuRef,
  runMenuRef,
  onSelectPrimaryTab,
  onToggleViewMode,
  onOpenDirector,
  onOpenLiveSketch,
  onOpenCommandPalette,
  onOpenGuidedTutorial,
  onOpenLearningQuests,
  onTogglePalette,
  onToggleStage,
  onToggleFocusCanvas,
  onSetComputeMenuOpen,
  onSetRunMenuOpen,
  onFloatStage,
  onPopoutStage,
  onToggleFullscreen,
}: WorkbenchHeaderBarProps): React.ReactElement {
  const { workspace, compiled, health, jobs } = snapshot;
  const [presetMenuOpen, setPresetMenuOpen] = useState(false);
  const [saveInlineOpen, setSaveInlineOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [saveBusy, setSaveBusy] = useState(false);

  const blockErrorCount = compiled.diagnostics.filter((d) => d.severity === 'BLOCK').length;
  const warnCount = compiled.diagnostics.filter((d) => d.severity === 'WARN').length;
  const isSimulator = health.simulatorMode !== 'disabled';
  const gpuShort = health.gpuLabel ?? (isSimulator ? '多卡仿真沙盒' : '本地 GPU');

  // Run state machine resolution: Running -> Queued -> Ready
  const runningJob = jobs.find((j) => j.status === 'running' || j.status === 'submitting') ?? null;
  const queuedJobs = jobs.filter((j) => j.status === 'queued' || j.status === 'idle_queued');
  const firstQueued = queuedJobs[0] ?? null;

  const etaSec =
    runningJob && runningJob.totalSteps > 0 && runningJob.secPerIter && runningJob.secPerIter > 0
      ? Math.max(1, Math.round((runningJob.totalSteps - runningJob.progressStep) * runningJob.secPerIter))
      : null;
  const runningStepText = runningJob
    ? runningJob.totalSteps > 0
      ? `${runningJob.progressStep}/${runningJob.totalSteps} 步${etaSec ? ` · 剩 ${etaSec}s` : ''}`
      : '启动渲染中…'
    : null;

  // Long-running background task capsule (remains visible even inside full-page Settings)
  const activeBootstrap = snapshot.env.job?.status === 'running' ? snapshot.env.job : null;
  const activeTraining =
    snapshot.training.session &&
    (snapshot.training.session.status === 'training_running' ||
      snapshot.training.session.status === 'uploading_dataset' ||
      snapshot.training.session.status === 'downloading_artifact')
      ? snapshot.training.session
      : null;
  const activeSweep = snapshot.sweep.activeSweep?.status === 'running' ? snapshot.sweep.activeSweep : null;

  const presetLabel = getActivePresetLabel(snapshot);
  const isCspackReview = Boolean(
    snapshot.storyboard?.tabs.some(
      (t) => t.tabId === snapshot.storyboard?.activeTabId && t.importReview === 'cspack',
    ),
  );

  const handleSaveInline = async (e: React.FormEvent) => {
    e.preventDefault();
    const t = draftTitle.trim();
    if (!t) return;
    setSaveBusy(true);
    const res = await store.saveCurrentAsCustomPreset({ labelZh: t });
    setSaveBusy(false);
    if (res.ok) {
      setDraftTitle('');
      setSaveInlineOpen(false);
      setPresetMenuOpen(false);
    }
  };

  return (
    <header className="cs-header-bar cs-header-bar--wave1">
      {/* LEFT: Segmented Workspace Switcher (NO left activity rail) */}
      <div className="cs-header-left">
        <nav className="cs-nav-seg" aria-label="主工作区视图切换">
          <button
            type="button"
            data-nav-tab="studio"
            className={`cs-nav-seg-btn ${primaryTab === 'studio' && !snapshot.env.open ? 'cs-nav-seg-btn--active' : ''}`}
            onClick={() => {
              if (snapshot.env.open) store.closeEnvDrawer();
              onSelectPrimaryTab('studio');
            }}
          >
            工坊
          </button>
          <button
            type="button"
            data-nav-tab="templates"
            className={`cs-nav-seg-btn ${primaryTab === 'templates' && !snapshot.env.open ? 'cs-nav-seg-btn--active' : ''}`}
            onClick={() => {
              if (snapshot.env.open) store.closeEnvDrawer();
              onSelectPrimaryTab('templates');
            }}
          >
            模板库
          </button>
          <button
            type="button"
            data-action="open-gallery-drawer"
            data-nav-tab="gallery"
            className={`cs-nav-seg-btn ${snapshot.gallery.open ? 'cs-nav-seg-btn--active' : ''}`}
            onClick={() => store.openGalleryDrawer()}
          >
            <span>画廊</span>
            {snapshot.gallery.entries.length > 0 && (
              <span className="cs-nav-badge">{snapshot.gallery.entries.length}</span>
            )}
          </button>
          <button
            type="button"
            data-nav-tab="director"
            className="cs-nav-seg-btn cs-nav-seg-btn--wide-only"
            onClick={onOpenDirector}
          >
            导演板
          </button>
          <button
            type="button"
            data-nav-tab="sweep"
            className={`cs-nav-seg-btn cs-nav-seg-btn--wide-only ${snapshot.sweep.open ? 'cs-nav-seg-btn--active' : ''}`}
            onClick={() => store.openSweepDrawer('xy_grid')}
          >
            批扫
          </button>
        </nav>

        {/* Compact Preset Quick-Picker Pill (replaces permanent 13-card strip; 0px height overhead at rest) */}
        <details
          className="cs-preset-dropdown"
          open={presetMenuOpen}
          onToggle={(e) => setPresetMenuOpen((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary className="cs-pill cs-pill--action cs-preset-pill-summary" title="切换预设或保存自定义模板">
            <UiIcon name="sparkle" size={11} />
            <span className="cs-preset-pill-name">{presetLabel}</span>
            <UiIcon name="chevron-down" size={10} />
          </summary>
          <div className="cs-preset-popover" role="menu" aria-label="快捷预设列表">
            <div className="cs-preset-pop-head">
              <span>快速切换预设</span>
              <button
                type="button"
                className="cs-simple-link"
                onClick={() => {
                  setPresetMenuOpen(false);
                  if (snapshot.env.open) store.closeEnvDrawer();
                  onSelectPrimaryTab('templates');
                }}
              >
                打开完整模板库 →
              </button>
            </div>
            <div className="cs-preset-pop-list">
              {QUICK_PRESET_ORDER.map((presetId) => {
                const meta = QUICK_STYLE_PRESETS[presetId];
                const active = snapshot.activePresetId === presetId;
                return (
                  <button
                    key={presetId}
                    type="button"
                    data-preset-card={presetId}
                    className={`cs-preset-pop-item ${active ? 'cs-preset-pop-item--active' : ''}`}
                    onClick={() => {
                      store.applyQuickPreset(presetId);
                      setPresetMenuOpen(false);
                    }}
                  >
                    <strong>{stripLeadingEmoji(meta.labelZh)}</strong>
                    <span>{stripEmoji(meta.summaryZh)}</span>
                  </button>
                );
              })}
              {snapshot.customPresets.map((custom) => {
                const active = snapshot.activePresetId === custom.presetId;
                return (
                  <button
                    key={custom.presetId}
                    type="button"
                    data-preset-card={custom.presetId}
                    className={`cs-preset-pop-item ${active ? 'cs-preset-pop-item--active' : ''}`}
                    onClick={() => {
                      store.applyCustomPreset(custom.presetId);
                      setPresetMenuOpen(false);
                    }}
                  >
                    <strong>
                      {custom.labelZh} <span className="cs-preset-custom-pill">★ 自定义</span>
                    </strong>
                    <span>{stripEmoji(custom.summaryZh)}</span>
                  </button>
                );
              })}
            </div>
            <div className="cs-preset-pop-foot">
              {!saveInlineOpen ? (
                <button
                  type="button"
                  data-action="open-save-preset"
                  className="cs-toolbar-btn"
                  onClick={() => setSaveInlineOpen(true)}
                >
                  <UiIcon name="plus" size={11} />
                  <span>存为自定义模板</span>
                </button>
              ) : (
                <form className="cs-preset-save-row" onSubmit={(e) => void handleSaveInline(e)}>
                  <input
                    type="text"
                    className="cs-preset-save-input"
                    placeholder="模板名称"
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                    disabled={saveBusy}
                  />
                  <button type="submit" className="cs-preset-save-btn cs-preset-save-btn--primary" disabled={saveBusy}>
                    保存
                  </button>
                </form>
              )}
              <button
                type="button"
                className="cs-toolbar-btn"
                onClick={() => {
                  setPresetMenuOpen(false);
                  void store.recipe();
                }}
              >
                <UiIcon name="download" size={11} />
                <span>导出 .csrecipe.json</span>
              </button>
            </div>
          </div>
        </details>
      </div>

      {/* CENTER: Gate Mode + 3-Tier Switcher + Simulator Light Hint + Active Long-Task Capsule */}
      <div className="cs-header-center">
        <div
          className="cs-segmented"
          role="radiogroup"
          aria-label="运行门禁模式"
          title="改完再画：先确认积木再出图；改完即画：一键直出。下载模型与炼丹始终需人工确认"
        >
          <button
            type="button"
            role="radio"
            aria-checked={workspace.gateMode === 'review_first'}
            data-gate-mode="review_first"
            className={`cs-seg-btn ${workspace.gateMode === 'review_first' ? 'cs-seg-btn--active' : ''}`}
            onClick={() => store.setGateMode('review_first')}
          >
            <span className="cs-seg-full">先审积木再跑</span>
            <span className="cs-seg-short">先审</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={workspace.gateMode === 'auto_run'}
            data-gate-mode="auto_run"
            disabled={isCspackReview}
            className={`cs-seg-btn ${workspace.gateMode === 'auto_run' ? 'cs-seg-btn--active' : ''}`}
            onClick={() => store.setGateMode('auto_run')}
          >
            <span className="cs-seg-full">自动直出</span>
            <span className="cs-seg-short">直出</span>
          </button>
        </div>

        <div className="cs-tier-switcher" role="group" aria-label="画幅与显存安全三档">
          {HARDWARE_TIER_ORDER.map((tierId) => {
            const info = HARDWARE_TIER_PRESETS[tierId];
            const selected = activeTier === tierId;
            const friendlyTitle =
              tierId === 'safe_720p'
                ? `快速省显存 720p · ${info.estimatedHintZh}`
                : tierId === 'balanced_864p'
                  ? `均衡推荐 864p · ${info.estimatedHintZh}`
                  : `高清精绘 1080p · ${info.estimatedHintZh}`;
            return (
              <button
                key={tierId}
                type="button"
                data-tier-btn={tierId}
                aria-pressed={selected}
                className={`cs-tier-btn ${selected ? 'cs-tier-btn--active' : ''}`}
                title={friendlyTitle}
                onClick={() => store.setHardwareTier(tierId)}
              >
                {tierId === 'safe_720p' ? '720p' : tierId === 'balanced_864p' ? '864p' : '1080p'}
              </button>
            );
          })}
        </div>

        {isSimulator && (
          <button
            type="button"
            className="cs-sim-hint-pill"
            data-simulator-hint="true"
            title="当前未连接本地真实 ComfyUI 引擎，出图仅演示流程。点击前往设置接入本地整合包"
            onClick={() => store.openEnvDrawer({ tab: 'existing' })}
          >
            <span className="cs-dot cs-dot--executing" />
            <span className="cs-sim-hint-text">仿真模式 · 不会生成真实图片</span>
          </button>
        )}

        {(activeBootstrap || activeTraining || activeSweep) && (
          <button
            type="button"
            className="cs-pill cs-pill--action cs-task-capsule"
            onClick={() => {
              if (activeBootstrap) store.openEnvDrawer({ tab: 'bootstrap' });
              else if (activeTraining) store.openTrainingDrawer();
              else if (activeSweep) store.openSweepDrawer();
            }}
          >
            <UiIcon name="activity" size={11} />
            <span>
              {activeBootstrap
                ? `部署 ${Math.round(activeBootstrap.overallPercent)}%`
                : activeTraining
                  ? `炼丹 ${activeTraining.totalSteps > 0 ? Math.round((activeTraining.progressStep / activeTraining.totalSteps) * 100) : 0}%`
                  : `批扫 ${activeSweep!.completedCount}/${activeSweep!.totalCells}`}
            </span>
          </button>
        )}
      </div>

      {/* RIGHT: Run State Machine Button + Ctrl+K + Compute Popover + Settings */}
      <div className="cs-header-right">
        <div className="cs-run-group" ref={runMenuRef}>
          {!compiled.ok ? (
            <button
              type="button"
              data-action="fix-guardrails"
              className="cs-run-btn cs-run-btn--blocked"
              onClick={() => store.fixGuardrails()}
            >
              <UiIcon name="wrench" size={12} />
              <span>{blockErrorCount} 项红线冲突 · 一键修复</span>
            </button>
          ) : runningJob ? (
            <button
              type="button"
              data-action="cancel-running-job"
              className="cs-run-btn cs-run-btn--running"
              title="点击中止当前渲染任务 (Esc)"
              onClick={() => void store.cancelJob(runningJob.jobId)}
            >
              <UiIcon name="stop" size={11} />
              <span>{runningStepText} · 取消</span>
            </button>
          ) : firstQueued ? (
            <button
              type="button"
              data-action="cancel-queued-job"
              className="cs-run-btn cs-run-btn--warn"
              title="点击取消排队任务"
              onClick={() => void store.cancelJob(firstQueued.jobId)}
            >
              <UiIcon name="clock" size={11} />
              <span>排队 #{queuedJobs.length} · 取消</span>
            </button>
          ) : (
            <div className="cs-run-split">
              <button
                type="button"
                data-action="run-generate"
                disabled={snapshot.isSubmitting}
                title="开始出图 (Ctrl+Enter)"
                className={`cs-run-btn cs-run-btn--split-main ${warnCount > 0 ? 'cs-run-btn--warn' : 'cs-run-btn--ready'}`}
                onClick={() => void store.submitGenerate('normal')}
              >
                <UiIcon name="play" size={12} />
                <span>{snapshot.isSubmitting ? '提交中…' : '开始出图'}</span>
              </button>
              <button
                type="button"
                data-action="open-run-menu"
                aria-expanded={runMenuOpen}
                aria-haspopup="menu"
                aria-label="更多出图方式"
                className={`cs-run-btn cs-run-btn--split-idle ${warnCount > 0 ? 'cs-run-btn--warn' : 'cs-run-btn--ready'}`}
                onClick={() => onSetRunMenuOpen((v) => !v)}
              >
                <UiIcon name="chevron-down" size={11} />
              </button>
            </div>
          )}

          {runMenuOpen && (
            <div className="cs-compute-popover cs-run-popover" role="menu">
              <button
                type="button"
                role="menuitem"
                className="cs-compute-pop-item"
                onClick={() => {
                  onSetRunMenuOpen(false);
                  void store.quickSeedDraw(4);
                }}
              >
                <UiIcon name="dice" size={13} />
                <span className="cs-compute-pop-text">
                  <strong>同词四连抽（Seed ×4）</strong>
                  <span>串行自动换 4 个随机种子并生成对比网格</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="cs-compute-pop-item"
                onClick={() => {
                  onSetRunMenuOpen(false);
                  store.openSweepDrawer('xy_grid');
                }}
              >
                <UiIcon name="grid" size={13} />
                <span className="cs-compute-pop-text">
                  <strong>X/Y 参数矩阵批扫</strong>
                  <span>对比步数、CFG 或 LoRA 权重并导出对比海报</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                data-action="open-live-sketch"
                className="cs-compute-pop-item"
                onClick={() => {
                  onSetRunMenuOpen(false);
                  onOpenLiveSketch();
                }}
              >
                <UiIcon name="brush" size={13} />
                <span className="cs-compute-pop-text">
                  <strong>实时手绘草图控图</strong>
                  <span>边画线稿边刷新草图构图预览</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="cs-compute-pop-item"
                onClick={() => {
                  onSetRunMenuOpen(false);
                  void store.submitGenerate('idle');
                }}
              >
                <UiIcon name="moon" size={13} />
                <span className="cs-compute-pop-text">
                  <strong>加入离开电脑闲时队列</strong>
                  <span>后台低优先级串行跑图，不抢前台响应</span>
                </span>
              </button>
            </div>
          )}
        </div>

        {/* Ctrl+K Command Palette Shortcut */}
        <button
          type="button"
          data-action="open-command-palette"
          className="cs-kbd-btn"
          title="命令面板与积木搜索（Ctrl+K 命令 · Ctrl+Enter 出图 · Esc 中止 · Ctrl+` 专注画布）"
          onClick={onOpenCommandPalette}
        >
          <UiIcon name="search" size={11} />
          <kbd>Ctrl+K</kbd>
        </button>

        {/* Compute & Tools Popover (<details> keeps SSR actions present with 0px bar clutter) */}
        <div className="cs-compute-menu-wrap" ref={computeMenuRef}>
          <details
            className="cs-compute-details"
            onToggle={(e) => onSetComputeMenuOpen((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary
              className="cs-icon-head-btn"
              data-action="toggle-compute-menu"
              aria-label="更多工具、清晰度与新手教学"
              title={`更多工具、清晰度、新手教学与算力（${gpuShort}）`}
            >
              <UiIcon name="sliders" size={13} />
            </summary>
            <div className="cs-compute-popover" role="menu">
              <div className="cs-compute-pop-head">
                <span className="cs-compute-pop-gpu">{gpuShort}</span>
                <span className="cs-vae-badge-inline">防爆显存保护</span>
              </div>

              {/* Cohesive Group 1: Quality Tier & Run Cadence (always reachable on narrow widths) */}
              <div className="cs-compute-pop-group">
                <span className="cs-compute-pop-label">清晰度与出图节奏</span>
                <div className="cs-compute-pop-inline">
                  {HARDWARE_TIER_ORDER.map((tierId) => (
                    <button
                      key={`pop-${tierId}`}
                      type="button"
                      className={`cs-toolbar-btn ${activeTier === tierId ? 'cs-toolbar-btn--active' : ''}`}
                      onClick={() => store.setHardwareTier(tierId)}
                    >
                      {tierId === 'safe_720p' ? '快速 720p' : tierId === 'balanced_864p' ? '均衡 864p' : '高清 1080p'}
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`cs-toolbar-btn ${workspace.gateMode === 'review_first' ? 'cs-toolbar-btn--active' : ''}`}
                    onClick={() => store.setGateMode('review_first')}
                  >
                    改完再画
                  </button>
                  <button
                    type="button"
                    disabled={isCspackReview}
                    className={`cs-toolbar-btn ${workspace.gateMode === 'auto_run' ? 'cs-toolbar-btn--active' : ''}`}
                    onClick={() => store.setGateMode('auto_run')}
                  >
                    改完即画
                  </button>
                </div>
              </div>

              {/* Cohesive Group 2: Beginner Learning & Guided Tutorial */}
              <div className="cs-compute-pop-group">
                <span className="cs-compute-pop-label">新手教学与大白话讲解</span>
                <button
                  type="button"
                  role="menuitem"
                  data-action="toggle-learning-mode"
                  className={`cs-compute-pop-item ${snapshot.learningMode ? 'cs-compute-pop-item--active' : ''}`}
                  onClick={() => store.toggleLearningMode()}
                >
                  <UiIcon name="graduation" size={13} />
                  <span className="cs-compute-pop-text">
                    <strong>{snapshot.learningMode ? '关闭积木大白话讲解' : '开启积木大白话讲解'}</strong>
                    <span>每块积木配人话作用、? 小百科与缺块虚影提示</span>
                  </span>
                </button>
                {onOpenGuidedTutorial && (
                  <button
                    type="button"
                    role="menuitem"
                    data-action="reopen-guided-tutorial"
                    className="cs-compute-pop-item"
                    onClick={onOpenGuidedTutorial}
                  >
                    <UiIcon name="sparkle" size={13} />
                    <span className="cs-compute-pop-text">
                      <strong>5 步互动新手引导</strong>
                      <span>手把手从简易出图过渡到自己拼积木</span>
                    </span>
                  </button>
                )}
                {onOpenLearningQuests && (
                  <button
                    type="button"
                    role="menuitem"
                    data-action="open-learning-quests"
                    className="cs-compute-pop-item"
                    onClick={onOpenLearningQuests}
                  >
                    <UiIcon name="check" size={13} />
                    <span className="cs-compute-pop-text">
                      <strong>5 关实战积木练习</strong>
                      <span>每关载入一道残局小练习，修好自动打勾通关</span>
                    </span>
                  </button>
                )}
              </div>

              {/* Cohesive Group 3: Creative & Power Tools (zero lost buttons on narrow widths) */}
              <div className="cs-compute-pop-group">
                <span className="cs-compute-pop-label">创作工具与视图</span>
                <button
                  type="button"
                  role="menuitem"
                  className="cs-compute-pop-item"
                  onClick={onOpenCommandPalette}
                >
                  <UiIcon name="search" size={13} />
                  <span className="cs-compute-pop-text">
                    <strong>搜索积木与命令（Ctrl+K）</strong>
                    <span>快速查找任意积木、预设或导出配方</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="cs-compute-pop-item"
                  onClick={onOpenDirector}
                >
                  <UiIcon name="sliders" size={13} />
                  <span className="cs-compute-pop-text">
                    <strong>构图导演板</strong>
                    <span>姿势、机位角度与多人物分区构图控制</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="cs-compute-pop-item"
                  onClick={() => store.openSweepDrawer('xy_grid')}
                >
                  <UiIcon name="grid" size={13} />
                  <span className="cs-compute-pop-text">
                    <strong>X/Y 参数对比批扫</strong>
                    <span>批量对比不同参数或权重并生成对照图</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-action="open-lora-drawer"
                  className="cs-compute-pop-item"
                  onClick={() => store.openLoraDrawer()}
                >
                  <UiIcon name="lora" size={13} />
                  <span className="cs-compute-pop-text">
                    <strong>搜索 / 挂载 LoRA 风格</strong>
                    <span>联网搜安全 .safetensors 风格与角色权重</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-action="open-training-drawer"
                  className="cs-compute-pop-item"
                  onClick={() => store.openTrainingDrawer()}
                >
                  <UiIcon name="flask" size={13} />
                  <span className="cs-compute-pop-text">
                    <strong>LoRA 炼丹工坊（云端优先）</strong>
                    <span>图集筛选、预算确认与自动回传验收</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="cs-compute-pop-item"
                  onClick={onToggleViewMode}
                >
                  <UiIcon name="puzzle" size={13} />
                  <span className="cs-compute-pop-text">
                    <strong>{viewMode === 'simple' ? '切换为完整积木模式' : '切换为简易出图模式'}</strong>
                    <span>随时在三步直出与积木精细编排间切换</span>
                  </span>
                </button>
              </div>

              <button
                type="button"
                role="menuitem"
                className="cs-compute-pop-item"
                onClick={() => void store.purgeVramNow()}
              >
                <UiIcon name="broom" size={13} />
                <span className="cs-compute-pop-text">
                  <strong>立即释放显存 / 缓存</strong>
                  <span>卸载驻留模型，电脑瞬间恢复轻快</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={`cs-compute-pop-item ${snapshot.idleState.awayModeEnabled ? 'cs-compute-pop-item--active' : ''}`}
                onClick={() => void store.toggleAwayIdleQueue()}
              >
                <UiIcon name="moon" size={13} />
                <span className="cs-compute-pop-text">
                  <strong>{snapshot.idleState.awayModeEnabled ? '关闭离开电脑模式' : '开启离开电脑闲时队列'}</strong>
                  <span>后台低优先级错峰渲染高清 1080p</span>
                </span>
              </button>
              {mode !== 'right-dock' && (
                <button
                  type="button"
                  role="menuitem"
                  className="cs-compute-pop-item"
                  onClick={onToggleFocusCanvas}
                >
                  <UiIcon name="expand" size={13} />
                  <span className="cs-compute-pop-text">
                    <strong>{focusCanvas ? '退出专注画布 (Ctrl+`)' : '专注画布模式 (Ctrl+`)'}</strong>
                    <span>一键收起左右侧栏，最大化编排视野</span>
                  </span>
                </button>
              )}
              <div className="cs-compute-pop-foot">
                <button type="button" className="cs-toolbar-btn" onClick={onFloatStage}>
                  <UiIcon name="pip" size={11} /> 悬浮窗
                </button>
                <button type="button" className="cs-toolbar-btn" onClick={onPopoutStage}>
                  <UiIcon name="popout" size={11} /> 独立舞台
                </button>
                {onToggleFullscreen && (
                  <button type="button" className="cs-toolbar-btn" onClick={onToggleFullscreen}>
                    <UiIcon name="fullscreen" size={11} /> 全屏
                  </button>
                )}
              </div>
            </div>
          </details>
        </div>

        {/* Wide-mode left/right collapse mini toggles */}
        {mode !== 'right-dock' && primaryTab === 'studio' && !snapshot.env.open && (
          <div className="cs-layout-toggles">
            {viewMode === 'blocks' && (
              <button
                type="button"
                data-action="toggle-palette-pane"
                className={`cs-icon-head-btn ${!paletteCollapsed ? 'cs-icon-head-btn--active' : ''}`}
                title={paletteCollapsed ? '展开左侧积木箱' : '收起左侧积木箱'}
                aria-label={paletteCollapsed ? '展开左侧积木箱' : '收起左侧积木箱'}
                onClick={onTogglePalette}
              >
                <UiIcon name="puzzle" size={12} />
              </button>
            )}
            <button
              type="button"
              data-action="toggle-stage-pane"
              className={`cs-icon-head-btn ${!stageCollapsed ? 'cs-icon-head-btn--active' : ''}`}
              title={stageCollapsed ? '展开右侧预览舞台' : '收起右侧预览舞台'}
              aria-label={stageCollapsed ? '展开右侧预览舞台' : '收起右侧预览舞台'}
              onClick={onToggleStage}
            >
              <UiIcon name="image" size={12} />
            </button>
          </div>
        )}

        {/* Settings Button (opens full-page Settings on wide screen, compact drawer on aux_pane) */}
        <button
          type="button"
          data-action="open-env-drawer"
          className={`cs-icon-head-btn ${snapshot.env.open ? 'cs-icon-head-btn--active' : ''}`}
          title="环境、整合包接入与系统设置"
          aria-label="打开环境与设置"
          onClick={() => {
            if (snapshot.env.open) {
              store.closeEnvDrawer();
            } else {
              store.openEnvDrawer();
            }
          }}
        >
          <UiIcon name="wrench" size={13} />
          {snapshot.env.unreadAgentPlanCount > 0 && (
            <span className="cs-nav-badge">{snapshot.env.unreadAgentPlanCount}</span>
          )}
        </button>
      </div>
    </header>
  );
}
