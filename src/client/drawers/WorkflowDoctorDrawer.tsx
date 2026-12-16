import React, { useEffect, useRef, useState } from 'react';
import {
  HARDWARE_TIER_PRESETS,
  type WildWorkflowSourceFormat,
  type WorkflowFindingSeverity,
} from '../../shared/index.js';
import type { StudioStore, StudioStoreSnapshot } from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';

export interface WorkflowDoctorDrawerProps {
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
}

const SAMPLE_WILD_4090_WORKFLOW = JSON.stringify(
  {
    '1': {
      class_type: 'UNETLoader',
      inputs: { unet_name: 'krea2_turbo_fp8_scaled.safetensors', weight_dtype: 'fp8_e4m3fn' },
    },
    '2': {
      class_type: 'CLIPLoader',
      inputs: { clip_name: 'qwen3vl_4b_fp8_scaled.safetensors', type: 'qwen_image' },
    },
    '3': {
      class_type: 'VAELoader',
      inputs: { vae_name: 'qwen_image_vae.safetensors' },
    },
    '4': {
      class_type: 'LoraLoader',
      inputs: {
        model: ['1', 0],
        clip: ['2', 0],
        lora_name: 'unsafe_community_style.ckpt',
        strength_model: 0.8,
        strength_clip: 0.8,
      },
    },
    '5': {
      class_type: 'CLIPTextEncode',
      inputs: {
        text: '黄昏雨后的东京老街书店橱窗，暖调钨丝灯映在湿润石板路上，电影感景深与胶片颗粒',
        clip: ['2', 0],
      },
    },
    '6': {
      class_type: 'CLIPTextEncode',
      inputs: { text: '模糊，过曝，杂乱文字', clip: ['2', 0] },
    },
    '7': {
      class_type: 'EmptyLatentImage',
      inputs: { width: 1536, height: 864, batch_size: 1 },
    },
    '8': {
      class_type: 'KSampler',
      inputs: {
        seed: 20261205,
        steps: 12,
        cfg: 3.5,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1.0,
        model: ['4', 0],
        positive: ['5', 0],
        negative: ['6', 0],
        latent_image: ['7', 0],
      },
    },
    '9': {
      class_type: 'LatentUpscaleBy',
      inputs: { samples: ['8', 0], upscale_method: 'nearest-exact', scale_by: 1.5 },
    },
    '10': {
      class_type: 'KSampler',
      inputs: {
        seed: 20261206,
        steps: 10,
        cfg: 3.5,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 0.55,
        model: ['4', 0],
        positive: ['5', 0],
        negative: ['6', 0],
        latent_image: ['9', 0],
      },
    },
    '11': {
      class_type: 'VAEDecode',
      inputs: { samples: ['10', 0], vae: ['3', 0] },
    },
    '12': {
      class_type: 'SaveImage',
      inputs: { images: ['11', 0], filename_prefix: 'Wild4090Import' },
    },
  },
  null,
  2,
);

function formatSourceKindZh(kind: WildWorkflowSourceFormat): string {
  switch (kind) {
    case 'png_embedded':
      return 'PNG 成图提取';
    case 'ui_litegraph_json':
      return 'UI 节点图 JSON';
    case 'scratch_workspace_json':
      return '积木画布 JSON';
    default:
      return 'API 节点图 JSON';
  }
}

function formatSeverityMeta(sev: WorkflowFindingSeverity): {
  readonly labelZh: string;
  readonly cls: string;
  readonly icon: 'alert' | 'shield' | 'info' | 'check';
} {
  switch (sev) {
    case 'CRITICAL_REDLINE':
      return { labelZh: '死锁红线已修复', cls: 'cs-wf-sev--redline', icon: 'shield' };
    case 'SECURITY_BLOCK':
      return { labelZh: '高危权重已隔离', cls: 'cs-wf-sev--security', icon: 'alert' };
    case 'COMPAT_WARN':
      return { labelZh: '节点兼容提示', cls: 'cs-wf-sev--compat', icon: 'info' };
    default:
      return { labelZh: '自动补齐保护', cls: 'cs-wf-sev--opt', icon: 'check' };
  }
}

export function WorkflowDoctorDrawer({
  store,
  snapshot,
}: WorkflowDoctorDrawerProps): React.ReactElement | null {
  const { workflowDoctor } = snapshot;
  const [rulesOpen, setRulesOpen] = useState(false);
  const [pasteBoxOpen, setPasteBoxOpen] = useState(false);
  const [dropOver, setDropOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!workflowDoctor.open) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (pasteBoxOpen) {
        setPasteBoxOpen(false);
      } else {
        store.closeWorkflowDoctorDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [workflowDoctor.open, pasteBoxOpen, store]);

  if (!workflowDoctor.open) {
    return null;
  }

  const handleFilesSelected = async (files: FileList | null): Promise<void> => {
    const file = files?.[0];
    if (!file || store.isApplyingInspectedWorkflow) return;
    if (/\.csrecipe\.json$/i.test(file.name)) {
      store.setWorkflowDoctorJsonDraft('');
      if (file.size>524288) {store.notifyStatus('配方超过 512 KB');return;}
      return store.recipe(await file.text());
    }
    await store.inspectWildWorkflowInput({ filename: file.name, file });
  };

  const handleInspectPastedJson = async (): Promise<void> => {
    const raw = workflowDoctor.jsonDraftText.trim();
    if (!raw) return;
    if (raw.includes('comfy-scratch-recipe')) return store.recipe(raw);
    await store.inspectWildWorkflowInput({
      filename: 'pasted-workflow.json',
      jsonText: raw,
    });
  };

  const handleLoadSampleWild4090 = async (): Promise<void> => {
    await store.inspectWildWorkflowInput({
      filename: 'community_4090_hires_workflow.json',
      jsonText: SAMPLE_WILD_4090_WORKFLOW,
    });
  };

  const report = workflowDoctor.report;
  const applicationBlock = store.workflowDoctorApplyBlockReason;
  const busy = workflowDoctor.isInspecting || store.isApplyingInspectedWorkflow;

  return (
    <div
      className="cs-drawer-backdrop"
      data-drawer="workflow-doctor"
      onClick={(e) => {
        if (e.target === e.currentTarget) store.closeWorkflowDoctorDrawer();
      }}
    >
      <aside
        className="cs-drawer-panel cs-env-drawer cs-wf-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="野生工作流体检与红线自动清洗"
      >
        <header className="cs-drawer-header">
          <div className="cs-drawer-title-wrap">
            <h2 className="cs-drawer-title">
              <span className="cs-env-title-emblem" aria-hidden="true">
                <UiIcon name="shield" size={14} />
              </span>
              <span>工作流体检与安全导入</span>
            </h2>
            <div className="cs-env-subchips">
              <span className="cs-env-chip">
                <UiIcon name="image" size={12} />
                <span>支持 ComfyUI 原图 .png / 节点图 .json</span>
              </span>
              <span className="cs-env-chip cs-env-chip--ok">导入仅载入画布 · 不自动出图</span>
            </div>
          </div>
          <button
            type="button"
            className="cs-drawer-close"
            aria-label="关闭工作流体检面板"
            onClick={() => store.closeWorkflowDoctorDrawer()}
          >
            <UiIcon name="close" size={12} />
          </button>
        </header>

        {workflowDoctor.lastErrorZh && (
          <div className="cs-drawer-alert cs-drawer-alert--error" role="alert">
            <UiIcon name="alert" size={12} /> {workflowDoctor.lastErrorZh}
          </div>
        )}

        <div className="cs-drawer-body">
          <div className="cs-w5">
            <button onClick={()=>void store.recipe()}>导出 .csrecipe.json</button>
            <small>拖入或粘贴 .csrecipe.json，载入后先审积木再跑</small>
            {snapshot.dependencyHint && <output>依赖检查 · {snapshot.dependencyHint==='已齐备'?'已齐备':'待处理 '+snapshot.dependencyHint}</output>}
          </div>
          {/* Collapsible 1-line guard strip */}
          <div className="cs-shield-strip">
            <div className="cs-shield-strip-bar">
              <span className="cs-shield-strip-title">
                <UiIcon name="shield" size={14} />
                <span>自动拦截大显存野生图中的裸解码死锁、二遍慢采样与危险 .ckpt 权重</span>
              </span>
              <button
                type="button"
                className="cs-shield-strip-toggle"
                onClick={() => setRulesOpen((v) => !v)}
              >
                {rulesOpen ? '收起' : '体检项'}
                <UiIcon name={rulesOpen ? 'chevron-up' : 'chevron-down'} size={11} />
              </button>
            </div>
            {rulesOpen && (
              <div className="cs-shield-strip-detail">
                1. 裸 <code>VAEDecode</code> 或 <code>256/48</code> 分块自动替换为翡翠绿安全分块{' '}
                <code>512/64</code>；2. 潜空间二遍 Hires.fix 自动无损改写为单遍采样 + 纯像素超分；3. Krea
                2 偏离 <code>CFG 1.0</code> 自动锁回；4. 自动剥离含可执行风险的 <code>.ckpt/.pt</code> 权重。
              </div>
            )}
          </div>

          {/* Dropzone + Quick Actions */}
          <div
            className={`cs-wf-dropzone ${dropOver ? 'cs-wf-dropzone--over' : ''}`}
            data-testid="workflow-dropzone"
            onDragOver={(e) => {
              e.preventDefault();
              setDropOver(true);
            }}
            onDragLeave={() => setDropOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDropOver(false);
              void handleFilesSelected(e.dataTransfer.files);
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".png,.json,image/png,application/json"
              className="cs-sr-only"
              onChange={(e) => {
                void handleFilesSelected(e.target.files);
                e.currentTarget.value = '';
              }}
            />
            <div className="cs-wf-drop-main">
              <div className="cs-wf-drop-icon" aria-hidden="true">
                <UiIcon name="upload" size={18} />
              </div>
              <div className="cs-wf-drop-copy">
                <strong>拖入社区 .png 原图或 .json 工作流立即体检</strong>
                <span>支持提取 PNG 内嵌元数据与 API / LiteGraph 双格式节点图</span>
              </div>
            </div>
            <div className="cs-wf-drop-actions">
              <button
                type="button"
                data-action="pick-workflow-file"
                disabled={busy}
                className="cs-run-btn cs-run-btn--ready"
                onClick={() => fileInputRef.current?.click()}
              >
                <UiIcon name="folder" size={12} />
                <span>{workflowDoctor.isInspecting ? '正在体检…' : '选择文件 (.png / .json)'}</span>
              </button>
              <button
                type="button"
                data-action="toggle-paste-workflow-json"
                className="cs-pill cs-pill--action"
                onClick={() => setPasteBoxOpen((v) => !v)}
              >
                <UiIcon name="copy" size={12} />
                <span>{pasteBoxOpen ? '收起粘贴框' : '粘贴 JSON'}</span>
              </button>
              <button
                type="button"
                data-action="load-sample-wild-workflow"
                disabled={busy}
                className="cs-pill cs-pill--action"
                title="加载一份含裸解码、潜空间二遍采样、CFG 3.5 与 .ckpt 权重的典型 4090 野生工作流体验自动清洗"
                onClick={() => void handleLoadSampleWild4090()}
              >
                <UiIcon name="sparkle" size={12} />
                <span>体验野生图清洗样本</span>
              </button>
            </div>

            {pasteBoxOpen && (
              <div className="cs-wf-paste-box">
                <textarea
                  className="cs-wf-paste-textarea cs-mono"
                  rows={5}
                  placeholder='粘贴 ComfyUI 导出的 API JSON 或标准工作流 JSON（如 {"nodes": [...]}）…'
                  value={workflowDoctor.jsonDraftText}
                  onChange={(e) => store.setWorkflowDoctorJsonDraft(e.target.value)}
                />
                <div className="cs-wf-paste-foot">
                  <button
                    type="button"
                    data-action="submit-pasted-workflow"
                    disabled={!workflowDoctor.jsonDraftText.trim() || busy}
                    className="cs-run-btn cs-run-btn--ready"
                    onClick={() => void handleInspectPastedJson()}
                  >
                    <UiIcon name="eye-check" size={12} />
                    <span>立即体检并生成安全积木预览</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Inspection Report */}
          {report && (
            <div className="cs-wf-report" data-testid="workflow-inspection-report">
              <div
                className={`cs-wf-hero ${
                  report.safeWithoutChanges ? 'cs-wf-hero--clean' : 'cs-wf-hero--sanitized'
                }`}
              >
                <div className="cs-wf-hero-top">
                  <div className="cs-wf-hero-title">
                    <UiIcon
                      name={report.safeWithoutChanges ? 'check' : 'shield'}
                      size={15}
                    />
                    <strong>{report.headlineZh}</strong>
                  </div>
                  <span className="cs-wf-format-pill">{formatSourceKindZh(report.sourceFormat)}</span>
                </div>

                <div className="cs-wf-meta-strip">
                  <span className="cs-mono">{report.sourceFilename}</span>
                  <span>·</span>
                  <span>
                    底座架构：
                    <strong>
                      {report.extracted.inferredArch === 'krea2'
                        ? 'Krea 2 · 自然语言'
                        : 'Illustrious · 标签'}
                    </strong>
                  </span>
                  <span>·</span>
                  <span>
                    画幅映射：
                    <strong>
                      {report.extracted.originalWidth}×{report.extracted.originalHeight} →{' '}
                      {HARDWARE_TIER_PRESETS[report.extracted.mappedTier].labelZh}
                    </strong>
                  </span>
                  <span>·</span>
                  <span>
                    采样：{report.extracted.steps} 步 / CFG {report.extracted.sanitizedCfg}
                  </span>
                  {report.extracted.usesGgufQuantization && (
                    <span className="cs-wf-gguf-pill">GGUF 低显存量化</span>
                  )}
                </div>
              </div>

              {report.findings.length > 0 && (
                <div className="cs-wf-findings-list" aria-label="体检发现与自动清洗明细">
                  {report.findings.map((item) => {
                    const meta = formatSeverityMeta(item.severity);
                    return (
                      <div key={item.id} className={`cs-wf-finding-card ${meta.cls}`}>
                        <div className="cs-wf-finding-head">
                          <span className="cs-wf-finding-title">
                            <UiIcon name={meta.icon} size={13} />
                            <strong>{item.titleZh}</strong>
                          </span>
                          <span className="cs-wf-sev-badge">{meta.labelZh}</span>
                        </div>
                        <div className="cs-wf-finding-diff">
                          <div className="cs-wf-diff-line cs-wf-diff-line--before">
                            <span className="cs-wf-diff-tag">原图</span>
                            <span>{item.beforeSummaryZh}</span>
                          </div>
                          <div className="cs-wf-diff-line cs-wf-diff-line--after">
                            <span className="cs-wf-diff-tag">清洗</span>
                            <span>{item.afterActionZh}</span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Extracted Prompt & Safe Assets Summary */}
              <div className="cs-wf-extract-card">
                <div className="cs-wf-extract-row">
                  <span className="cs-wf-extract-label">识别底座</span>
                  <span className="cs-mono">
                    {report.extracted.detectedBaseModel ?? '自动绑定默认安全 .safetensors 底座'}
                  </span>
                </div>
                {report.extracted.keptSafeLoras.length > 0 && (
                  <div className="cs-wf-extract-row">
                    <span className="cs-wf-extract-label">保留安全 LoRA</span>
                    <span className="cs-mono">
                      {report.extracted.keptSafeLoras
                        .map((l) => `${l.loraName} (${l.strengthModel})`)
                        .join('、')}
                    </span>
                  </div>
                )}
                {report.extracted.positivePrompt && (
                  <div className="cs-wf-extract-prompt">
                    <span className="cs-wf-extract-label">提取正向画面描述</span>
                    <p>{report.extracted.positivePrompt}</p>
                  </div>
                )}
              </div>

              {report.decompileReview && (
                <p className="cs-wf-meta-strip" aria-label="只读节点摘要">
                  已识别积木 {report.decompileReview.counts.recognizedBlocks} · 未验证节点 {report.decompileReview.counts.unverifiedNodes}。
                  这是只读、规范化的节点摘要，不是原始工作流。
                </p>
              )}
              {applicationBlock && <p role="status">{applicationBlock}</p>}
              <div className="cs-wf-cta-bar">
                {report.extracted.missingCustomNodeIds.includes('comfyui_gguf') && (
                  <button
                    type="button"
                    data-action="wf-open-gguf-nodes"
                    className="cs-pill cs-pill--action"
                    onClick={() => {
                      store.closeWorkflowDoctorDrawer();
                      store.openEnvDrawer({ tab: 'nodes' });
                    }}
                  >
                    <UiIcon name="puzzle" size={12} />
                    <span>前往启用 ComfyUI-GGUF 扩展</span>
                  </button>
                )}
                <button
                  type="button"
                  data-action="apply-sanitized-workflow"
                  className="cs-run-btn cs-run-btn--ready cs-wf-apply-btn"
                  disabled={applicationBlock !== null}
                  onClick={() => void store.applyInspectedWorkflowToCanvas()}
                >
                  <UiIcon name="check" size={13} />
                  <span>清洗并导入积木画布（先审再跑 · 支持 Ctrl+Z 撤回）</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
