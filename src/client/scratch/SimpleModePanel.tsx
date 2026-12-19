import React, { useEffect, useRef, useState } from 'react';
import { normalizeDanbooruTags } from '../../compiler/presets.js';
import {
  HARDWARE_TIER_PRESETS,
  QUICK_STYLE_PRESETS,
  type HardwareTierId,
} from '../../shared/index.js';
import { getActiveChainIds, type StudioStore } from '../store/index.js';
import { formatDiagnosticForUi, stripLeadingEmoji } from './display-copy.js';
import { QUICK_PRESET_ORDER, type StudioSnapshot } from './TemplateLibraryPanel.js';
import { UiIcon } from './UiIcons.js';

const HARDWARE_TIER_ORDER: readonly HardwareTierId[] = [
  'safe_720p',
  'balanced_864p',
  'high_1080p',
];

export interface SimplePromptBinding {
  readonly id: string;
  readonly key: string;
  readonly label: string;
  readonly tags: boolean;
  readonly value: string;
  readonly editable: boolean;
}

export interface SimpleModePanelProps {
  readonly store: StudioStore;
  readonly snapshot: StudioSnapshot;
  readonly activeTier: HardwareTierId;
  readonly promptBinding?: SimplePromptBinding;
  readonly compact?: boolean;
  readonly onExpandBlocks: () => void;
  readonly onLearnBlocksGuided?: () => void;
  readonly onOpenTemplates: () => void;
}

const ASPECT_PRESETS: readonly { readonly id: string; readonly label: string; readonly w: number; readonly h: number }[] = [
  { id: '16:9', label: '16:9 横屏', w: 1536, h: 864 },
  { id: '1:1', label: '1:1 方形', w: 1024, h: 1024 },
  { id: '9:16', label: '9:16 竖屏', w: 864, h: 1536 },
  { id: '4:3', label: '4:3 画报', w: 1280, h: 960 },
];

const NOVICE_PROMPT_STARTERS: readonly { readonly label: string; readonly tagsPrompt: string; readonly naturalPrompt: string }[] = [
  {
    label: '日系海边少女',
    tagsPrompt: 'masterpiece, best quality, 1girl, seaside boardwalk, golden hour sunset, summer wind, white dress, soft watercolor lighting',
    naturalPrompt: '海边夕阳下的少女，微风吹动白色连衣裙与发丝，柔和的金色逆光与清澈海面，电影级浅景深',
  },
  {
    label: '电影质感夜景',
    tagsPrompt: 'masterpiece, best quality, cinematic rain night street, warm lantern glow, wet pavement reflection, atmospheric depth',
    naturalPrompt: '雨后夜晚的温暖街角，橱窗与路灯在湿润路面上映出柔和倒影，自然胶片质感与空气纵深',
  },
  {
    label: '柔光水彩插画',
    tagsPrompt: 'masterpiece, best quality, delicate watercolor illustration, quiet sunlit library, floating dust motes, warm pastel palette',
    naturalPrompt: '午后阳光斜照进安静的木质书房，柔和水彩笔触与空气中的微尘光斑，轻小说插画氛围',
  },
];

/**
 * Novice-friendly 3-step Simple Mode canvas (Step 1 Style Preset -> Step 2 Prompt & Aspect -> Step 3 Generate).
 * Hides the full Scratch block stack until the user clicks "展开积木".
 */
export function SimpleModePanel({
  store,
  snapshot,
  activeTier,
  promptBinding,
  compact = false,
  onExpandBlocks,
  onLearnBlocksGuided,
  onOpenTemplates,
}: SimpleModePanelProps): React.ReactElement {
  const { compiled, workspace } = snapshot;
  const blockErrors = compiled.diagnostics.filter((d) => d.severity === 'BLOCK');
  const firstRedlineUi = blockErrors[0]
    ? formatDiagnosticForUi(blockErrors[0], snapshot.health.gpuLabel)
    : null;
  const rawVal = promptBinding?.value ?? '';
  const [draft, setDraft] = useState(rawVal);
  const echoRef = useRef(rawVal);
  const composingRef = useRef(false);

  useEffect(() => {
    if (rawVal !== echoRef.current) {
      echoRef.current = rawVal;
      setDraft(rawVal);
    }
  }, [rawVal]);

  const commitPrompt = (nextRaw: string) => {
    if (!promptBinding || !promptBinding.editable) return;
    const normalized = promptBinding.tags
      ? normalizeDanbooruTags([], nextRaw.replace(/、/g, ',')).join(', ')
      : nextRaw;
    if (normalized === echoRef.current) return;
    echoRef.current = normalized;
    store.updateBlockParam(
      promptBinding.id,
      promptBinding.key,
      promptBinding.tags ? normalizeDanbooruTags([], normalized) : normalized,
    );
  };

  const latentBlock = Object.values(workspace.blocks).find(
    (b) => b.kind === 'latent_canvas_size' && !b.disabled,
  );
  const tierSpec = HARDWARE_TIER_PRESETS[activeTier];
  const archDefaults = compiled.arch === 'illustrious' ? tierSpec.illustrious : tierSpec.krea2;
  const curW = Number(latentBlock?.params.width ?? archDefaults.width);
  const curH = Number(latentBlock?.params.height ?? archDefaults.height);
  const chainCount = getActiveChainIds(workspace).length;

  return (
    <div className={`cs-simple-panel ${compact ? 'cs-simple-panel--compact' : ''}`} data-view-mode="simple">
      <div className="cs-simple-inner">
        <div className="cs-simple-head">
          <div>
            <h2 className="cs-simple-title">简易出图模式</h2>
            <p className="cs-simple-sub">选风格 → 写画面（或点一键示例）→ 出图；想学原理可随时带讲解展开积木。</p>
          </div>
          <div className="cs-simple-head-actions">
            {onLearnBlocksGuided && (
              <button
                type="button"
                className="cs-toolbar-btn cs-toolbar-btn--active"
                data-action="learn-blocks-guided"
                title="切换到积木画布并自动开启大白话讲解与 5 步互动教学"
                onClick={onLearnBlocksGuided}
              >
                <UiIcon name="graduation" size={12} />
                <span>带讲解学拼积木</span>
              </button>
            )}
            <button
              type="button"
              className="cs-toolbar-btn"
              data-action="switch-to-blocks-mode"
              onClick={onExpandBlocks}
            >
              <UiIcon name="puzzle" size={12} />
              <span>展开积木 ({chainCount})</span>
            </button>
            <button
              type="button"
              className="cs-toolbar-btn"
              data-action="open-workflow-doctor"
              onClick={() => store.openWorkflowDoctorDrawer()}
            >
              <UiIcon name="upload" size={12} />
              <span>导入工作流</span>
            </button>
          </div>
        </div>

        {blockErrors.length > 0 && (
          <div className="cs-simple-redline-alert" role="alert">
            <div className="cs-simple-redline-copy">
              <UiIcon name="alert" size={14} />
              <span>
                检测到 {blockErrors.length} 项安全防爆冲突：{firstRedlineUi?.messageZh ?? blockErrors[0]?.messageZh}
              </span>
            </div>
            <button
              type="button"
              className="cs-fix-btn"
              data-action="inline-fix-redline"
              onClick={() => store.fixGuardrails()}
            >
              <UiIcon name="wrench" size={12} />
              <span>一键修复红线</span>
            </button>
          </div>
        )}

        {/* Step 1: Style Preset */}
        <section className="cs-simple-step" aria-label="步骤一：选择风格预设">
          <div className="cs-simple-step-head">
            <span className="cs-simple-step-num">1</span>
            <strong>选择风格预设</strong>
            <button
              type="button"
              className="cs-simple-link"
              onClick={onOpenTemplates}
            >
              全部模板 ({QUICK_PRESET_ORDER.length + snapshot.customPresets.length}) →
            </button>
          </div>
          <div className="cs-simple-preset-row">
            {QUICK_PRESET_ORDER.map((presetId) => {
              const meta = QUICK_STYLE_PRESETS[presetId];
              const active = snapshot.activePresetId === presetId;
              return (
                <button
                  key={presetId}
                  type="button"
                  className={`cs-simple-preset-chip ${active ? 'cs-simple-preset-chip--active' : ''}`}
                  onClick={() => store.applyQuickPreset(presetId)}
                >
                  <strong>{stripLeadingEmoji(meta.labelZh)}</strong>
                  <span>{meta.arch === 'krea2' ? 'Krea 2 写实自然语言' : 'Illustrious 二次元标签'}</span>
                </button>
              );
            })}
            {snapshot.customPresets.slice(0, 2).map((custom) => {
              const active = snapshot.activePresetId === custom.presetId;
              return (
                <button
                  key={custom.presetId}
                  type="button"
                  className={`cs-simple-preset-chip ${active ? 'cs-simple-preset-chip--active' : ''}`}
                  onClick={() => store.applyCustomPreset(custom.presetId)}
                >
                  <strong>★ {custom.labelZh}</strong>
                  <span>自定义模板 · {custom.arch}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Step 2: Prompt & Core Size */}
        <section className="cs-simple-step" aria-label="步骤二：填写画面描述与画幅">
          <div className="cs-simple-step-head">
            <span className="cs-simple-step-num">2</span>
            <strong>你想画什么？</strong>
            <span className="cs-simple-hint">
              {promptBinding?.tags ? '点下方场景示例一键填入，或用逗号写英文画面词' : '直接用中文或英文写主体、光影与氛围'}
            </span>
          </div>
          {promptBinding?.editable && (
            <div className="cs-simple-starters" aria-label="新手一键场景示例">
              <span className="cs-simple-ctrl-label">一键试试：</span>
              {NOVICE_PROMPT_STARTERS.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  className="cs-toolbar-btn"
                  data-starter-prompt={s.label}
                  onClick={() => {
                    const text = promptBinding.tags ? s.tagsPrompt : s.naturalPrompt;
                    setDraft(text);
                    commitPrompt(text);
                  }}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}
          <textarea
            className="cs-simple-textarea"
            rows={compact ? 3 : 5}
            aria-label="简易模式画面提示词"
            placeholder="描述你想生成的画面主体、光影、材质与氛围…"
            readOnly={!promptBinding?.editable}
            value={draft}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              commitPrompt(e.currentTarget.value);
            }}
            onBlur={() => {
              if (!composingRef.current) setDraft(echoRef.current);
            }}
            onChange={(e) => {
              const next = e.currentTarget.value;
              setDraft(next);
              if (!composingRef.current) commitPrompt(next);
            }}
          />
          <div className="cs-simple-controls-row">
            <div className="cs-simple-ctrl-group">
              <span className="cs-simple-ctrl-label">画幅比例</span>
              <div className="cs-simple-ratio-row">
                {ASPECT_PRESETS.map((r) => {
                  const selected = curW === r.w && curH === r.h;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      className={`cs-toolbar-btn ${selected ? 'cs-toolbar-btn--active' : ''}`}
                      onClick={() => {
                        if (latentBlock) {
                          store.updateBlockParam(latentBlock.id, 'width', r.w);
                          store.updateBlockParam(latentBlock.id, 'height', r.h);
                        }
                      }}
                    >
                      {r.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="cs-simple-ctrl-group">
              <span className="cs-simple-ctrl-label">画质与速度</span>
              <div className="cs-simple-ratio-row">
                {HARDWARE_TIER_ORDER.map((tierId) => (
                  <button
                    key={tierId}
                    type="button"
                    className={`cs-toolbar-btn ${activeTier === tierId ? 'cs-toolbar-btn--active' : ''}`}
                    title={HARDWARE_TIER_PRESETS[tierId].estimatedHintZh}
                    onClick={() => store.setHardwareTier(tierId)}
                  >
                    {tierId === 'safe_720p' ? '快速 720p' : tierId === 'balanced_864p' ? '均衡 864p' : '高清 1080p'}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Step 3: Action Footer */}
        <section className="cs-simple-footer">
          <div className="cs-simple-meta">
            <span className="cs-env-chip cs-env-chip--ok" title="VAE Tiled 512/64 分块解码已自动锁定，防止 8GB 显存溢出">防爆显存已锁定</span>
            <span className="cs-simple-hint">当前画幅 {curW}×{curH} · 按 Ctrl+Enter 直接出图</span>
          </div>
          {!compact && (
            <div className="cs-simple-cta-row">
              <button
                type="button"
                className="cs-run-btn cs-run-btn--ready"
                disabled={snapshot.isSubmitting || !compiled.ok}
                onClick={() => void store.submitGenerate('normal')}
              >
                <UiIcon name="play" size={12} />
                <span>{snapshot.isSubmitting ? '提交中…' : '立即开始出图'}</span>
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
