import React, { useEffect, useMemo, useState } from 'react';
import {
  MAX_BATCH_CELLS,
  SEED_DRAW_ALLOWED_COUNTS,
  inferWorkspaceChainArch,
  type BatchSweepCellRuntime,
  type BatchSweepPlanRequest,
  type SeedDrawCount,
  type SweepAxisKind,
  type SweepAxisSpec,
  type SweepPromptVariantMode,
} from '../../shared/index.js';
import type { StudioStore, StudioStoreSnapshot } from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';

export interface BatchSweepDrawerProps {
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
}

const AXIS_OPTIONS: ReadonlyArray<{
  readonly kind: SweepAxisKind;
  readonly labelZh: string;
  readonly placeholder: string;
  readonly hintZh: string;
}> = [
  { kind: 'steps', labelZh: '采样步数 (Steps)', placeholder: '8, 12, 16', hintZh: '范围 4～60（整数）' },
  { kind: 'cfg', labelZh: '引导系数 (CFG)', placeholder: '1.0, 1.5, 2.0', hintZh: '范围 1.0～15.0（Krea 2 大遮罩重绘 >1.0 静态阻断）' },
  { kind: 'seed', labelZh: '随机种子 (Seed)', placeholder: 'random, random, random', hintZh: '正整数或 random' },
  { kind: 'tier', labelZh: '三档安全画幅', placeholder: 'safe_720p, balanced_864p, high_1080p', hintZh: 'safe_720p / balanced_864p / high_1080p' },
  { kind: 'lora_strength', labelZh: 'LoRA 权重', placeholder: '0.4, 0.7, 1.0', hintZh: '范围 0.0～1.5（需主链含启用 LoRA）' },
  { kind: 'denoise', labelZh: '重绘幅度 (Denoise)', placeholder: '0.35, 0.55, 0.75', hintZh: '范围 0.10～1.00（需图生图或局部重绘积木）' },
  { kind: 'controlnet_strength', labelZh: 'ControlNet 强度', placeholder: '0.4, 0.75, 1.0', hintZh: '范围 0.0～1.5（需主链含 ControlNet 积木）' },
  { kind: 'prompt_variant', labelZh: '提示词变体', placeholder: '柔光棚拍, 赛博霓虹夜景, 胶片复古暖调', hintZh: '海报自动映射为 V1..V4，画廊保留完整中文' },
];

const NUMERIC_AXES = new Set<SweepAxisKind>([
  'steps',
  'cfg',
  'denoise',
  'lora_strength',
  'controlnet_strength',
]);

function parseAxisValuesInput(kind: SweepAxisKind, rawText: string): (number | string)[] {
  const parts = rawText
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (kind === 'prompt_variant' || kind === 'tier') {
    return parts;
  }
  if (kind === 'seed') {
    return parts.map((p) => {
      if (p.toLowerCase() === 'random') return 'random';
      const n = Number(p);
      return Number.isFinite(n) ? Math.trunc(n) : p;
    });
  }
  if (NUMERIC_AXES.has(kind)) {
    return parts.map((p) => {
      const n = Number(p);
      return Number.isFinite(n) ? n : p;
    });
  }
  return parts;
}

function formatCellStatusZh(status: BatchSweepCellRuntime['status']): string {
  switch (status) {
    case 'pending':
      return '待执行';
    case 'queued':
      return '串行排队';
    case 'running':
      return '生成中';
    case 'succeeded':
      return '已完成';
    case 'failed':
      return '执行失败';
    case 'skipped_cancelled':
      return '已跳过';
    case 'deadlocked_stopped':
      return '死锁中断';
  }
}

function formatSweepStatusZh(status: NonNullable<StudioStoreSnapshot['sweep']['activeSweep']>['status']): string {
  switch (status) {
    case 'draft_awaiting_approval':
      return '待人工确认';
    case 'running':
      return '串行执行中';
    case 'completed':
      return '全部完成';
    case 'partial_stopped':
      return '部分完成 · 已安全止损';
    case 'cancelled':
      return '已手动停止';
    case 'failed':
      return '执行失败';
  }
}

/**
 * T016 §12.3: Serial Safe Seed N-Draw & X/Y Parameter Comparison Grid Studio Drawer.
 *
 * - Strictly enforces `batch_size = 1` & `concurrency = 1` serial execution (max 16 cells).
 * - Dual tabs: Seed N-Draw (`2 | 4 | 8`) + X/Y Parameter Comparison Grid (X: 2..4 × optional Y: 1..4).
 * - Runs 0-side-effect all-cell static Redline preflight before queuing a single job.
 * - Interactive N×M results matrix with per-cell stage zoom, Pin-as-Compare-A, Apply-to-Canvas (review_first),
 *   and zero-native-dependency PNG overview poster preview & download.
 */
export function BatchSweepDrawer({
  store,
  snapshot,
}: BatchSweepDrawerProps): React.ReactElement | null {
  const sweepState = snapshot.sweep;
  const activeSweep = sweepState.activeSweep;
  const arch = useMemo(() => inferWorkspaceChainArch(snapshot.workspace), [snapshot.workspace]);

  const [seedDrawCount, setSeedDrawCount] = useState<SeedDrawCount>(4);
  const [targetQueue, setTargetQueue] = useState<'normal' | 'idle'>('normal');
  const [generatePoster, setGeneratePoster] = useState(true);

  const [xKind, setXKind] = useState<SweepAxisKind>('steps');
  const [xInput, setXInput] = useState('8, 12, 16');
  const [xPromptMode, setXPromptMode] = useState<SweepPromptVariantMode>('append_suffix');
  const [xReplaceTarget, setXReplaceTarget] = useState('');

  const [yEnabled, setYEnabled] = useState(false);
  const [yKind, setYKind] = useState<SweepAxisKind>('tier');
  const [yInput, setYInput] = useState('safe_720p, balanced_864p');
  const [yPromptMode, setYPromptMode] = useState<SweepPromptVariantMode>('append_suffix');
  const [yReplaceTarget, setYReplaceTarget] = useState('');

  const [baseSeedInput, setBaseSeedInput] = useState('');

  useEffect(() => {
    if (!sweepState.open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !snapshot.inpaintModal.open) {
        e.preventDefault();
        e.stopPropagation();
        store.closeSweepDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [sweepState.open, snapshot.inpaintModal.open, store]);

  const xValuesParsed = useMemo(() => parseAxisValuesInput(xKind, xInput), [xKind, xInput]);
  const yValuesParsed = useMemo(
    () => (yEnabled ? parseAxisValuesInput(yKind, yInput) : []),
    [yEnabled, yKind, yInput],
  );
  const estimatedCells =
    sweepState.activeTab === 'seed_draw'
      ? seedDrawCount
      : xValuesParsed.length * (yEnabled ? Math.max(1, yValuesParsed.length) : 1);

  if (!sweepState.open) return null;

  const isRunning = activeSweep?.status === 'running';
  const isDraftPending = activeSweep?.status === 'draft_awaiting_approval';

  const buildPlanRequest = (): BatchSweepPlanRequest => {
    const trimmedBaseSeed = baseSeedInput.trim();
    const parsedBaseSeed =
      trimmedBaseSeed && Number.isFinite(Number(trimmedBaseSeed))
        ? Math.max(0, Math.trunc(Number(trimmedBaseSeed)))
        : undefined;

    if (sweepState.activeTab === 'seed_draw') {
      return {
        mode: 'seed_draw',
        seedDrawCount,
        targetQueue,
        generatePoster,
        ...(parsedBaseSeed !== undefined ? { baseSeed: parsedBaseSeed } : {}),
        workspace: snapshot.workspace,
      };
    }

    const xAxis: SweepAxisSpec = {
      kind: xKind,
      values: xValuesParsed,
      ...(xKind === 'prompt_variant'
        ? {
            promptVariantMode: xPromptMode,
            ...(xPromptMode === 'replace_segment' && xReplaceTarget.trim()
              ? { promptReplaceTarget: xReplaceTarget.trim() }
              : {}),
          }
        : {}),
    };

    const yAxis: SweepAxisSpec | undefined =
      yEnabled && yValuesParsed.length > 0
        ? {
            kind: yKind,
            values: yValuesParsed,
            ...(yKind === 'prompt_variant'
              ? {
                  promptVariantMode: yPromptMode,
                  ...(yPromptMode === 'replace_segment' && yReplaceTarget.trim()
                    ? { promptReplaceTarget: yReplaceTarget.trim() }
                    : {}),
                }
              : {}),
          }
        : undefined;

    return {
      mode: 'xy_grid',
      xAxis,
      ...(yAxis ? { yAxis } : {}),
      targetQueue,
      generatePoster,
      ...(parsedBaseSeed !== undefined ? { baseSeed: parsedBaseSeed } : {}),
      workspace: snapshot.workspace,
    };
  };

  const applyQuickTemplate = (tplId: 'steps' | 'cfg' | 'tier' | 'lora' | 'denoise' | 'prompt'): void => {
    store.setSweepDrawerTab('xy_grid');
    setYEnabled(false);
    if (tplId === 'steps') {
      setXKind('steps');
      setXInput(arch === 'illustrious' ? '20, 28, 36' : '8, 12, 16');
    } else if (tplId === 'cfg') {
      setXKind('cfg');
      setXInput(arch === 'illustrious' ? '5.0, 7.0, 9.0' : '1.0, 1.5, 2.0');
    } else if (tplId === 'tier') {
      setXKind('tier');
      setXInput('safe_720p, balanced_864p, high_1080p');
    } else if (tplId === 'lora') {
      setXKind('lora_strength');
      setXInput('0.4, 0.7, 1.0');
    } else if (tplId === 'denoise') {
      setXKind('denoise');
      setXInput('0.35, 0.55, 0.75');
    } else {
      setXKind('prompt_variant');
      setXPromptMode('append_suffix');
      setXInput('柔光棚拍质感, 黄金时刻逆光, 胶片复古暖调');
    }
  };

  const handleDownloadPoster = (): void => {
    if (!activeSweep?.posterImageUrl || typeof document === 'undefined') return;
    const anchor = document.createElement('a');
    anchor.href = store.resolveAssetUrl(activeSweep.posterImageUrl);
    anchor.download = `comfy-scratch-${activeSweep.mode}-${activeSweep.sweepId}.png`;
    anchor.click();
  };

  const xAxisMeta = AXIS_OPTIONS.find((a) => a.kind === xKind) ?? AXIS_OPTIONS[0]!;
  const yAxisMeta = AXIS_OPTIONS.find((a) => a.kind === yKind) ?? AXIS_OPTIONS[3]!;

  return (
    <div
      className="cs-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="串行安全连抽与 X/Y 参数对比网格工坊"
      data-sweep-drawer="true"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          store.closeSweepDrawer();
        }
      }}
    >
      <aside className="cs-drawer-panel cs-sweep-drawer">
        <header className="cs-drawer-header">
          <div className="cs-drawer-title-group">
            <span className="cs-drawer-icon cs-drawer-icon--sweep" aria-hidden="true">
              <UiIcon name="table" size={16} />
            </span>
            <div>
              <h3>连抽与 X/Y 参数对比工坊</h3>
              <p className="cs-drawer-sub">
                严格 batch_size=1 · concurrency=1 逐张串行调度 · 同底座温热续跑 · 尾单自动释放显存
              </p>
            </div>
          </div>
          <button
            type="button"
            className="cs-drawer-close"
            aria-label="关闭连抽与对比工坊"
            onClick={() => store.closeSweepDrawer()}
          >
            <UiIcon name="close" size={14} />
          </button>
        </header>

        {/* Tabs */}
        <div className="cs-sweep-tabs" role="tablist" aria-label="批量工坊模式">
          <button
            type="button"
            role="tab"
            data-sweep-tab="seed_draw"
            aria-selected={sweepState.activeTab === 'seed_draw'}
            className={`cs-sweep-tab ${sweepState.activeTab === 'seed_draw' ? 'cs-sweep-tab--active' : ''}`}
            onClick={() => store.setSweepDrawerTab('seed_draw')}
          >
            <UiIcon name="dice" size={13} />
            <span>Seed N 连抽</span>
          </button>
          <button
            type="button"
            role="tab"
            data-sweep-tab="xy_grid"
            aria-selected={sweepState.activeTab === 'xy_grid'}
            className={`cs-sweep-tab ${sweepState.activeTab === 'xy_grid' ? 'cs-sweep-tab--active' : ''}`}
            onClick={() => store.setSweepDrawerTab('xy_grid')}
          >
            <UiIcon name="table" size={13} />
            <span>X/Y 参数对比网格</span>
          </button>
        </div>

        <div className="cs-sweep-body">
          {/* Agent / Review-First Draft Approval Banner */}
          {isDraftPending && activeSweep && (
            <section className="cs-sweep-approval-card" data-sweep-approval-card="true">
              <div className="cs-sweep-approval-head">
                <UiIcon name="shield" size={15} />
                <div>
                  <strong>
                    {activeSweep.origin === 'agent_tool'
                      ? 'DeepSeek 批次草案已通过全格红线预检，待您人工确认'
                      : '批次草案已就绪，待人工确认启动'}
                  </strong>
                  <p>
                    {activeSweep.titleZh} · 共 {activeSweep.totalCells} 格（{activeSweep.rows}×{activeSweep.cols}）· 目标通道：
                    {activeSweep.targetQueue === 'idle' ? '闲时队列' : '立即串行'} · 当前 0 任务入队
                  </p>
                </div>
              </div>
              <div className="cs-sweep-approval-actions">
                <button
                  type="button"
                  data-sweep-action="approve-draft"
                  className="cs-sweep-primary-btn"
                  disabled={sweepState.isSubmitting}
                  onClick={() =>
                    void store.startBatchSweep({
                      sweepId: activeSweep.sweepId,
                      userApproved: true,
                    })
                  }
                >
                  <UiIcon name="play" size={12} />
                  <span>确认并启动串行队列</span>
                </button>
                <button
                  type="button"
                  data-sweep-action="discard-draft"
                  className="cs-sweep-ghost-btn"
                  onClick={() => void store.cancelBatchSweep(activeSweep.sweepId)}
                >
                  放弃草案
                </button>
              </div>
            </section>
          )}

          {/* Configuration Card */}
          <section className="cs-sweep-config-card">
            {sweepState.activeTab === 'seed_draw' ? (
              <div className="cs-sweep-form-grid">
                <div className="cs-sweep-field">
                  <label className="cs-sweep-label">串行连抽张数</label>
                  <div className="cs-sweep-pill-row" role="group" aria-label="连抽张数">
                    {SEED_DRAW_ALLOWED_COUNTS.map((cnt) => (
                      <button
                        key={cnt}
                        type="button"
                        data-seed-count={cnt}
                        className={`cs-sweep-choice-pill ${
                          seedDrawCount === cnt ? 'cs-sweep-choice-pill--active' : ''
                        }`}
                        onClick={() => setSeedDrawCount(cnt)}
                      >
                        {cnt} 连抽（{cnt === 2 ? '1×2' : cnt === 4 ? '2×2' : '2×4'}）
                      </button>
                    ))}
                  </div>
                </div>
                <div className="cs-sweep-shield-line">
                  <UiIcon name="shield" size={13} />
                  <span>
                    基于当前画布派生 {seedDrawCount} 个不重复随机 Seed，自动避开 Watchdog 禁用种子，逐张单潜空间出图绝不爆显存。
                  </span>
                </div>
              </div>
            ) : (
              <div className="cs-sweep-form-grid">
                {/* Quick Templates */}
                <div className="cs-sweep-field">
                  <label className="cs-sweep-label">常用调参模板（一键填充）</label>
                  <div className="cs-sweep-template-row">
                    <button
                      type="button"
                      className="cs-sweep-tpl-btn"
                      data-sweep-tpl="steps"
                      onClick={() => applyQuickTemplate('steps')}
                    >
                      步数梯度
                    </button>
                    <button
                      type="button"
                      className="cs-sweep-tpl-btn"
                      data-sweep-tpl="cfg"
                      onClick={() => applyQuickTemplate('cfg')}
                    >
                      CFG 扫描
                    </button>
                    <button
                      type="button"
                      className="cs-sweep-tpl-btn"
                      data-sweep-tpl="tier"
                      onClick={() => applyQuickTemplate('tier')}
                    >
                      三档画幅
                    </button>
                    <button
                      type="button"
                      className="cs-sweep-tpl-btn"
                      data-sweep-tpl="lora"
                      onClick={() => applyQuickTemplate('lora')}
                    >
                      LoRA 权重
                    </button>
                    <button
                      type="button"
                      className="cs-sweep-tpl-btn"
                      data-sweep-tpl="denoise"
                      onClick={() => applyQuickTemplate('denoise')}
                    >
                      重绘幅度
                    </button>
                    <button
                      type="button"
                      className="cs-sweep-tpl-btn"
                      data-sweep-tpl="prompt"
                      onClick={() => applyQuickTemplate('prompt')}
                    >
                      提示词变体
                    </button>
                  </div>
                </div>

                {/* X Axis */}
                <div className="cs-sweep-axis-box">
                  <div className="cs-sweep-axis-row">
                    <label className="cs-sweep-label" htmlFor="cs-sweep-x-kind">
                      X 轴维度（2～4 档）
                    </label>
                    <select
                      id="cs-sweep-x-kind"
                      data-sweep-x-kind="true"
                      className="cs-sweep-select"
                      value={xKind}
                      onChange={(e) => {
                        const next = e.target.value as SweepAxisKind;
                        setXKind(next);
                        const meta = AXIS_OPTIONS.find((o) => o.kind === next);
                        if (meta) setXInput(meta.placeholder);
                      }}
                    >
                      {AXIS_OPTIONS.map((opt) => (
                        <option key={opt.kind} value={opt.kind}>
                          {opt.labelZh}
                        </option>
                      ))}
                    </select>
                  </div>
                  <input
                    type="text"
                    className="cs-sweep-input"
                    data-sweep-x-values="true"
                    value={xInput}
                    placeholder={xAxisMeta.placeholder}
                    onChange={(e) => setXInput(e.target.value)}
                  />
                  <span className="cs-sweep-hint">
                    逗号分隔 · 当前 {xValuesParsed.length} 档 · {xAxisMeta.hintZh}
                  </span>
                  {xKind === 'prompt_variant' && (
                    <div className="cs-sweep-sub-row">
                      <select
                        className="cs-sweep-select"
                        value={xPromptMode}
                        onChange={(e) => setXPromptMode(e.target.value as SweepPromptVariantMode)}
                      >
                        <option value="append_suffix">追加后缀至正向提示词</option>
                        <option value="replace_segment">替换正向提示词指定片段</option>
                      </select>
                      {xPromptMode === 'replace_segment' && (
                        <input
                          type="text"
                          className="cs-sweep-input"
                          placeholder="待替换的原词片段…"
                          value={xReplaceTarget}
                          onChange={(e) => setXReplaceTarget(e.target.value)}
                        />
                      )}
                    </div>
                  )}
                </div>

                {/* Optional Y Axis */}
                <div className="cs-sweep-axis-box">
                  <div className="cs-sweep-axis-row">
                    <label className="cs-sweep-checkbox-label">
                      <input
                        type="checkbox"
                        checked={yEnabled}
                        data-sweep-y-toggle="true"
                        onChange={(e) => setYEnabled(e.target.checked)}
                      />
                      <span>启用 Y 轴双维对比（1～4 档）</span>
                    </label>
                    {yEnabled && (
                      <select
                        className="cs-sweep-select"
                        data-sweep-y-kind="true"
                        value={yKind}
                        onChange={(e) => {
                          const next = e.target.value as SweepAxisKind;
                          setYKind(next);
                          const meta = AXIS_OPTIONS.find((o) => o.kind === next);
                          if (meta) setYInput(meta.placeholder);
                        }}
                      >
                        {AXIS_OPTIONS.map((opt) => (
                          <option key={opt.kind} value={opt.kind}>
                            {opt.labelZh}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  {yEnabled && (
                    <>
                      <input
                        type="text"
                        className="cs-sweep-input"
                        data-sweep-y-values="true"
                        value={yInput}
                        placeholder={yAxisMeta.placeholder}
                        onChange={(e) => setYInput(e.target.value)}
                      />
                      <span className="cs-sweep-hint">
                        逗号分隔 · 当前 {yValuesParsed.length} 档 · {yAxisMeta.hintZh}
                      </span>
                      {yKind === 'prompt_variant' && (
                        <div className="cs-sweep-sub-row">
                          <select
                            className="cs-sweep-select"
                            value={yPromptMode}
                            onChange={(e) => setYPromptMode(e.target.value as SweepPromptVariantMode)}
                          >
                            <option value="append_suffix">追加后缀</option>
                            <option value="replace_segment">替换原片段</option>
                          </select>
                          {yPromptMode === 'replace_segment' && (
                            <input
                              type="text"
                              className="cs-sweep-input"
                              placeholder="待替换的原词片段…"
                              value={yReplaceTarget}
                              onChange={(e) => setYReplaceTarget(e.target.value)}
                            />
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>

                {/* Locked Control-Variable Base Seed */}
                <div className="cs-sweep-inline-row">
                  <div className="cs-sweep-field cs-sweep-field--grow">
                    <label className="cs-sweep-label" htmlFor="cs-sweep-base-seed">
                      控制变量基准 Seed（留空锁定当前画布 Seed）
                    </label>
                    <input
                      id="cs-sweep-base-seed"
                      type="text"
                      inputMode="numeric"
                      className="cs-sweep-input cs-mono"
                      placeholder={`当前画布 #${snapshot.compiled.seed}`}
                      value={baseSeedInput}
                      onChange={(e) => setBaseSeedInput(e.target.value)}
                    />
                  </div>
                  <div className="cs-sweep-cell-counter">
                    <span className={estimatedCells > MAX_BATCH_CELLS ? 'cs-sweep-over-limit' : ''}>
                      {estimatedCells} / {MAX_BATCH_CELLS} 格
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Shared Execution Controls */}
            <div className="cs-sweep-exec-options">
              <div className="cs-sweep-pill-row" role="group" aria-label="目标队列通道">
                <button
                  type="button"
                  data-sweep-lane="normal"
                  className={`cs-sweep-choice-pill ${targetQueue === 'normal' ? 'cs-sweep-choice-pill--active' : ''}`}
                  onClick={() => setTargetQueue('normal')}
                >
                  <UiIcon name="play" size={11} />
                  <span>立即串行</span>
                </button>
                <button
                  type="button"
                  data-sweep-lane="idle"
                  className={`cs-sweep-choice-pill ${targetQueue === 'idle' ? 'cs-sweep-choice-pill--active' : ''}`}
                  onClick={() => setTargetQueue('idle')}
                >
                  <UiIcon name="clock" size={11} />
                  <span>闲时队列错峰</span>
                </button>
              </div>
              <label className="cs-sweep-checkbox-label">
                <input
                  type="checkbox"
                  checked={generatePoster}
                  onChange={(e) => setGeneratePoster(e.target.checked)}
                />
                <span>完成后自动拼合 PNG 总览海报并入画廊</span>
              </label>
            </div>

            {/* Action Buttons */}
            <div className="cs-sweep-actions-bar">
              <button
                type="button"
                data-sweep-action="preview"
                className="cs-sweep-ghost-btn"
                disabled={sweepState.isPreviewing || isRunning}
                onClick={() => void store.previewBatchSweep(buildPlanRequest())}
              >
                <UiIcon name="shield" size={13} />
                <span>{sweepState.isPreviewing ? '全格预检中…' : '全格红线预检'}</span>
              </button>

              {isRunning ? (
                <button
                  type="button"
                  data-sweep-action="cancel"
                  className="cs-sweep-danger-btn"
                  onClick={() => void store.cancelBatchSweep()}
                >
                  <UiIcon name="stop" size={12} />
                  <span>停止剩余格</span>
                </button>
              ) : (
                <button
                  type="button"
                  data-sweep-action="start"
                  className="cs-sweep-primary-btn"
                  disabled={sweepState.isSubmitting || estimatedCells > MAX_BATCH_CELLS}
                  onClick={() =>
                    void store.startBatchSweep({
                      request: buildPlanRequest(),
                      userApproved: true,
                    })
                  }
                >
                  <UiIcon name="play" size={12} />
                  <span>
                    {sweepState.isSubmitting
                      ? '正在预检并启动…'
                      : targetQueue === 'idle'
                        ? `投入闲时串行（${estimatedCells} 格）`
                        : `开始串行执行（${estimatedCells} 格）`}
                  </span>
                </button>
              )}
            </div>

            {/* Error or Preflight Result Banner */}
            {sweepState.lastErrorZh && (
              <div className="cs-sweep-alert cs-sweep-alert--block" role="alert" data-sweep-error="true">
                <UiIcon name="ban" size={14} />
                <span>{sweepState.lastErrorZh}</span>
              </div>
            )}

            {sweepState.preview && (
              <div
                className={`cs-sweep-alert ${
                  sweepState.preview.ok ? 'cs-sweep-alert--ok' : 'cs-sweep-alert--block'
                }`}
                data-sweep-preview-banner="true"
              >
                <UiIcon name={sweepState.preview.ok ? 'check' : 'alert'} size={14} />
                <div className="cs-sweep-alert-body">
                  <strong>{sweepState.preview.summaryZh}</strong>
                  {!sweepState.preview.ok && (
                    <ul className="cs-sweep-diag-list">
                      {sweepState.preview.blockedCellIndices.slice(0, 4).map((idx) => {
                        const cell = sweepState.preview?.cells[idx];
                        const blockDiag = cell?.diagnostics.find((d) => d.severity === 'BLOCK');
                        return (
                          <li key={idx}>
                            第 {idx + 1} 格（{cell?.xLabel}
                            {cell?.yLabel ? ` × ${cell.yLabel}` : ''}）：{blockDiag?.messageZh ?? '触发红线阻断'}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </section>

          {/* Active / Latest Batch Results Matrix & Poster */}
          {activeSweep && (
            <section className="cs-sweep-results-section" data-sweep-results="true">
              <div className="cs-sweep-results-head">
                <div>
                  <div className="cs-sweep-results-title-row">
                    <h4>{activeSweep.titleZh}</h4>
                    <span
                      className={`cs-sweep-status-pill cs-sweep-status-pill--${activeSweep.status}`}
                      data-sweep-status={activeSweep.status}
                    >
                      {formatSweepStatusZh(activeSweep.status)}
                    </span>
                  </div>
                  <p className="cs-sweep-results-meta cs-mono">
                    进度 {activeSweep.completedCount}/{activeSweep.totalCells}（成功 {activeSweep.succeededCount}）· 基准 Seed #{activeSweep.baseSeed}
                  </p>
                </div>
                {isRunning && (
                  <button
                    type="button"
                    className="cs-sweep-danger-btn cs-sweep-danger-btn--sm"
                    onClick={() => void store.cancelBatchSweep()}
                  >
                    <UiIcon name="stop" size={11} />
                    <span>停止剩余格</span>
                  </button>
                )}
              </div>

              {activeSweep.stopReasonZh && (
                <div className="cs-sweep-alert cs-sweep-alert--warn" role="status">
                  <UiIcon name="alert" size={14} />
                  <span>{activeSweep.stopReasonZh}</span>
                </div>
              )}

              {/* Prompt Variant Chinese Legend */}
              {activeSweep.promptVariantLegend && activeSweep.promptVariantLegend.length > 0 && (
                <div className="cs-sweep-legend" data-sweep-legend="true">
                  <span className="cs-sweep-legend-title">提示词变体对照表（画廊元数据完整保留）：</span>
                  <div className="cs-sweep-legend-items">
                    {activeSweep.promptVariantLegend.map((item) => (
                      <span key={`${item.axis}-${item.code}`} className="cs-sweep-legend-chip">
                        <strong className="cs-mono">{item.code}</strong>
                        <span aria-hidden="true">·</span>
                        <span>{item.text}</span>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* Synthesized PNG Overview Poster Card */}
              {activeSweep.posterImageUrl && (
                <div className="cs-sweep-poster-card" data-sweep-poster="true">
                  <div className="cs-sweep-poster-bar">
                    <span className="cs-sweep-poster-badge">
                      <UiIcon name="gallery" size={12} />
                      <span>总览对比海报（纯 PNG 已永久入画廊）</span>
                    </span>
                    <div className="cs-sweep-poster-actions">
                      {activeSweep.posterGalleryEntryId && (
                        <button
                          type="button"
                          className="cs-sweep-mini-btn"
                          onClick={() => {
                            store.selectGalleryArtworkOnStage(activeSweep.posterGalleryEntryId!);
                            store.closeSweepDrawer();
                          }}
                        >
                          <UiIcon name="expand" size={11} />
                          <span>舞台查看</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="cs-sweep-mini-btn"
                        data-sweep-action="download-poster"
                        onClick={handleDownloadPoster}
                      >
                        <UiIcon name="download" size={11} />
                        <span>下载 PNG</span>
                      </button>
                    </div>
                  </div>
                  <img
                    className="cs-sweep-poster-img"
                    src={store.resolveAssetUrl(activeSweep.posterImageUrl)}
                    alt={`${activeSweep.titleZh} 总览对比海报`}
                  />
                </div>
              )}

              {/* Interactive N × M Matrix */}
              <div
                className="cs-sweep-matrix"
                style={{
                  gridTemplateColumns: `repeat(${Math.max(1, Math.min(4, activeSweep.cols))}, minmax(0, 1fr))`,
                }}
                data-sweep-matrix="true"
              >
                {activeSweep.cells.map((cell) => {
                  const isPinnedA =
                    Boolean(cell.outputImageUrl) &&
                    snapshot.stageCompare.pinnedAnchorA?.imageUrl === cell.outputImageUrl;
                  return (
                    <article
                      key={cell.cellIndex}
                      className={`cs-sweep-cell cs-sweep-cell--${cell.status}`}
                      data-sweep-cell-index={cell.cellIndex}
                      data-sweep-cell-status={cell.status}
                    >
                      <div className="cs-sweep-cell-head">
                        <span className="cs-sweep-cell-label" title={cell.summaryZh}>
                          {cell.yLabel ? `${cell.xLabel} · ${cell.yLabel}` : cell.xLabel}
                        </span>
                        <span className={`cs-sweep-cell-badge cs-sweep-cell-badge--${cell.status}`}>
                          {cell.status === 'running' && cell.totalSteps
                            ? `${cell.progressStep ?? 0}/${cell.totalSteps}`
                            : formatCellStatusZh(cell.status)}
                        </span>
                      </div>

                      <div className="cs-sweep-cell-media">
                        {cell.outputImageUrl ? (
                          <button
                            type="button"
                            className="cs-sweep-cell-thumb-btn"
                            title="点击在舞台放大查看"
                            onClick={() => store.previewSweepCellOnStage(cell)}
                          >
                            <img
                              className="cs-sweep-cell-img"
                              src={store.resolveAssetUrl(cell.outputImageUrl)}
                              alt={cell.summaryZh}
                            />
                          </button>
                        ) : (
                          <div className="cs-sweep-cell-placeholder">
                            <UiIcon
                              name={
                                cell.status === 'running'
                                  ? 'activity'
                                  : cell.status === 'deadlocked_stopped' || cell.status === 'failed'
                                    ? 'alert'
                                    : 'clock'
                              }
                              size={16}
                            />
                            <span>
                              {cell.status === 'running' && cell.totalSteps
                                ? `步进 ${cell.progressStep ?? 0}/${cell.totalSteps}`
                                : formatCellStatusZh(cell.status)}
                            </span>
                          </div>
                        )}
                      </div>

                      <div className="cs-sweep-cell-foot">
                        <span className="cs-sweep-cell-seed cs-mono">#{cell.seed}</span>
                        <div className="cs-sweep-cell-ops">
                          {cell.outputImageUrl && (
                            <button
                              type="button"
                              className={`cs-sweep-cell-btn ${isPinnedA ? 'cs-sweep-cell-btn--active' : ''}`}
                              title="钉选为舞台 A/B 对比基准 A"
                              data-sweep-cell-pin={cell.cellIndex}
                              onClick={() => store.pinSweepCellAsAnchorA(cell)}
                            >
                              <UiIcon name="pin" size={11} />
                              <span>钉 A</span>
                            </button>
                          )}
                          {cell.outputImageUrl && (
                            <button
                              type="button"
                              className="cs-sweep-cell-btn cs-sweep-cell-btn--refine"
                              title="局部精修：载入这一格的成图与参数，打开涂抹板修手 / 改表情（不自动出图）"
                              data-sweep-cell-refine={cell.cellIndex}
                              onClick={() =>
                                void store.sendImageToInpaintRefine({
                                  origin: 'sweep_cell',
                                  cell,
                                  sweepId: activeSweep.sweepId,
                                })
                              }
                            >
                              <UiIcon name="wand" size={11} />
                              <span>精修</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="cs-sweep-cell-btn cs-sweep-cell-btn--apply"
                            title="采纳该格完整参数与锁定 Seed 回画布（不自动出图）"
                            data-sweep-cell-apply={cell.cellIndex}
                            onClick={() => void store.applySweepCell(cell.cellIndex, activeSweep.sweepId)}
                          >
                            <UiIcon name="restore" size={11} />
                            <span>采纳</span>
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </aside>
    </div>
  );
}
