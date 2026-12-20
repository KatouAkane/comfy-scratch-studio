import React, { useMemo, useState } from 'react';
import type { ToolCallViewProps } from '../../dsh-ambient.js';
import { HARDWARE_TIER_PRESETS, type HardwareTierId } from '../../shared/index.js';
import {
  getDefaultClientRuntimeBridge,
  resolveRuntimeAssetUrl,
} from '../runtime-bridge.js';
import { UiIcon, type UiIconName } from '../scratch/UiIcons.js';

export type ComfyToolViewCardProps = ToolCallViewProps & {
  readonly onOpenWorkbench?: () => void;
  readonly onOpenLoraDrawer?: () => void;
  readonly onOpenTrainingDrawer?: () => void;
  readonly onOpenEnvDrawer?: () => void;
  readonly onOpenWorkflowDoctorDrawer?: () => void;
  readonly onOpenGalleryDrawer?: () => void;
  readonly onOpenSweepDrawer?: () => void;
};

interface ParsedToolCardState {
  readonly state: 'running' | 'ok' | 'approval' | 'blocked' | 'error' | 'stopped';
  readonly titleZh: string;
  readonly icon: UiIconName;
  readonly accentClass: string;
  readonly statusLabelZh: string;
  readonly summaryText: string;
  readonly meta: Record<string, unknown>;
  readonly outputText: string | null;
  readonly outputImageUrls: readonly string[];
  readonly arch: string | null;
  readonly tierLabelZh: string | null;
  readonly seed: number | null;
  readonly changedCount: number;
  readonly requiresManualLock: boolean;
}

const TOOL_TITLES: Record<string, { titleZh: string; icon: UiIconName; accentClass: string }> = {
  comfy_workspace_get: {
    titleZh: '读取积木画布',
    icon: 'grid',
    accentClass: 'cs-tv--model',
  },
  comfy_workspace_patch: {
    titleZh: '编辑 Scratch 积木',
    icon: 'sparkle',
    accentClass: 'cs-tv--hat',
  },
  comfy_preset_manage: {
    titleZh: '管理自定义模板',
    icon: 'layers',
    accentClass: 'cs-tv--hat',
  },
  comfy_generate_submit: {
    titleZh: '提交生图任务',
    icon: 'image',
    accentClass: 'cs-tv--sampler',
  },
  comfy_queue_control: {
    titleZh: '队列与显存控制',
    icon: 'sliders',
    accentClass: 'cs-tv--vae',
  },
  comfy_lora_search: {
    titleZh: '检索候选 LoRA',
    icon: 'lora',
    accentClass: 'cs-tv--lora',
  },
  comfy_train_prepare: {
    titleZh: '准备炼丹审批单',
    icon: 'flask',
    accentClass: 'cs-tv--image',
  },
  comfy_env_setup: {
    titleZh: '本地环境与精选底座向导',
    icon: 'cpu',
    accentClass: 'cs-tv--vae',
  },
  comfy_workflow_import: {
    titleZh: '工作流体检与红线清洗',
    icon: 'shield',
    accentClass: 'cs-tv--vae',
  },
  comfy_gallery_manage: {
    titleZh: '作品画廊管理',
    icon: 'gallery',
    accentClass: 'cs-tv--image',
  },
  comfy_storyboard_manage: {
    titleZh: '多画布分镜与角色资产直通', icon: 'gallery', accentClass: 'cs-tv--image',
  },
  comfy_batch_sweep: {
    titleZh: '连抽与 X/Y 参数对比',
    icon: 'table',
    accentClass: 'cs-tv--sampler',
  },
};

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function tryParseJson(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return {};
  }
}

function formatTierZh(tier: unknown): string | null {
  if (tier === 'safe_720p' || tier === 'balanced_864p' || tier === 'high_1080p') {
    return HARDWARE_TIER_PRESETS[tier as HardwareTierId].labelZh;
  }
  return null;
}

function extractResultText(props: ToolCallViewProps): string | null {
  if (props.phase !== 'result') return null;
  const parts = props.block.content
    .map((item) => (item.type === 'text' && typeof item.text === 'string' ? item.text : JSON.stringify(item)))
    .filter(Boolean);
  if (parts.length > 0) return parts.join('\n');
  if (props.block.error) {
    return `${props.block.error.name}: ${props.block.error.code}`;
  }
  return null;
}

function deriveToolCardState(props: ToolCallViewProps): ParsedToolCardState {
  const catalog = TOOL_TITLES[props.toolName] ?? {
    titleZh: props.toolName,
    icon: 'grid' as UiIconName,
    accentClass: 'cs-tv--model',
  };

  if (props.phase === 'preparing' || props.phase === 'start') {
    const argsRaw = props.phase === 'start' ? props.block.argsRaw : undefined;
    const args = tryParseJson(argsRaw);
    const hint =
      typeof args.noteZh === 'string'
        ? args.noteZh
        : typeof args.positivePrompt === 'string'
          ? args.positivePrompt.slice(0, 72)
          : typeof args.action === 'string'
            ? `执行动作：${args.action}`
            : typeof args.query === 'string'
              ? `搜索关键词：${args.query}`
              : '正在与 Comfy 积木工坊同步…';
    return {
      state: 'running',
      ...catalog,
      statusLabelZh: props.phase === 'preparing' ? '准备参数…' : '执行中…',
      summaryText: hint,
      meta: {},
      outputText: null,
      outputImageUrls: [],
      arch: typeof args.baseArch === 'string' ? args.baseArch : null,
      tierLabelZh: formatTierZh(args.tier),
      seed: typeof args.seed === 'number' ? args.seed : null,
      changedCount: 0,
      requiresManualLock:
        props.toolName === 'comfy_lora_search' || props.toolName === 'comfy_train_prepare',
    };
  }

  const { block } = props;
  const meta = props.toolName === 'comfy_storyboard_manage'
    ? {...tryParseJson(extractResultText(props) ?? ''), ...asRecord(block.meta)} : asRecord(block.meta);
  const outputText = extractResultText(props);
  const statusStr = typeof meta.status === 'string' ? meta.status : '';
  const outputImageUrls = Array.isArray(meta.outputImageUrls)
    ? meta.outputImageUrls.filter((u): u is string => typeof u === 'string' && u.length > 0)
    : [];

  let state: ParsedToolCardState['state'] = 'ok';
  let statusLabelZh = '已完成';

  if (block.error?.code === 'interrupted' || block.error?.code === 'ABORTED') {
    state = 'stopped';
    statusLabelZh = '已中止';
  } else if (block.isError) {
    state = 'error';
    statusLabelZh = '执行失败';
  } else if (statusStr === 'awaiting_user_approval') {
    state = 'approval';
    statusLabelZh = '待人工审阅';
  } else if (
    statusStr === 'blocked_by_guardrails' ||
    meta.compileOk === false ||
    meta.applied === false
  ) {
    state = 'blocked';
    statusLabelZh = '已拦截';
  } else if (
    props.toolName === 'comfy_lora_search' ||
    props.toolName === 'comfy_train_prepare' ||
    (props.toolName === 'comfy_env_setup' && meta.autoRunExemptBlocked === true)
  ) {
    state = 'approval';
    statusLabelZh = '需人工确认';
  } else if (statusStr === 'succeeded') {
    state = 'ok';
    statusLabelZh = '出图完成';
  } else if (statusStr === 'queued' || statusStr === 'running' || statusStr === 'idle_queued') {
    state = 'running';
    statusLabelZh = statusStr === 'idle_queued' ? '已入闲时队列' : '已入串行队列';
  }

  const summaryText =
    typeof meta.actionSummaryZh === 'string' && meta.actionSummaryZh
      ? meta.actionSummaryZh
      : typeof meta.messageZh === 'string' && meta.messageZh
        ? meta.messageZh
        : typeof meta.rejectedReasonZh === 'string' && meta.rejectedReasonZh
          ? meta.rejectedReasonZh
          : outputText?.split('\n')[0] ?? catalog.titleZh;

  const arch =
    typeof meta.arch === 'string'
      ? meta.arch
      : typeof meta.baseArch === 'string'
        ? meta.baseArch
        : null;
  const tierLabelZh = formatTierZh(meta.tier);
  const seed = typeof meta.seed === 'number' ? meta.seed : typeof meta.retriedSeed === 'number' ? meta.retriedSeed : null;
  const changedCount = Array.isArray(meta.changedBlockIds) ? meta.changedBlockIds.length : 0;
  const requiresManualLock =
    meta.confirmationRequired === true ||
    meta.requiresManualApproval === true ||
    statusStr === 'awaiting_user_approval';

  return {
    state,
    ...catalog,
    statusLabelZh,
    summaryText,
    meta,
    outputText,
    outputImageUrls,
    arch,
    tierLabelZh,
    seed,
    changedCount,
    requiresManualLock,
  };
}

/**
 * Chat stream `tool.call.toolview` card for all 6 Comfy Scratch Agent Tools
 * (ARCHITECTURE.md §1.3 & §8).
 *
 * Displays block patch summary, review-first approval CTA, hardware guardrail badges,
 * and rendered output thumbnails inside the host conversation stream.
 */
export function ComfyToolViewCard(props: ComfyToolViewCardProps): React.ReactElement {
  const [expanded, setExpanded] = useState(false);
  const card = useMemo(() => deriveToolCardState(props), [props]);

  const promptPreview =
    typeof card.meta.promptPreview === 'string' && card.meta.promptPreview.trim()
      ? card.meta.promptPreview.trim()
      : null;

  return (
    <div
      className={`cs-toolview-card cs-studio-root ${card.accentClass} cs-tv-state--${card.state}`}
      data-tool={props.toolName}
      data-tool-state={card.state}
      data-call-id={props.callId}
    >
      <div className="cs-tv-header">
        <div className="cs-tv-title-group">
          <span className="cs-tv-icon" aria-hidden="true">
            <UiIcon name={card.icon} size={14} />
          </span>
          <strong className="cs-tv-title">{card.titleZh}</strong>
          <span className={`cs-tv-badge cs-tv-badge--${card.state}`}>
            {card.statusLabelZh}
          </span>
          {card.arch && (
            <span className={`cs-tv-chip cs-tv-chip--${card.arch}`}>
              {card.arch === 'krea2' ? 'KREA 2' : card.arch === 'illustrious' ? 'ILLUSTRIOUS' : '通用'}
            </span>
          )}
          {card.tierLabelZh && <span className="cs-tv-chip">{card.tierLabelZh}</span>}
          {card.seed !== null && <span className="cs-tv-chip cs-mono">#{card.seed}</span>}
          {card.changedCount > 0 && (
            <span className="cs-tv-chip">{card.changedCount} 块变更</span>
          )}
          {card.requiresManualLock && (
            <span className="cs-tv-chip cs-tv-chip--lock">
              <UiIcon name="lock" size={10} />
              需你确认
            </span>
          )}
        </div>

        <div className="cs-tv-actions">
          {card.outputText && (
            <button
              type="button"
              className="cs-tv-btn"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? '收起' : '详情'}
            </button>
          )}
          {props.inspect && (
            <button
              type="button"
              className="cs-tv-btn"
              title="查看工具调用轨迹"
              onClick={props.inspect}
            >
              轨迹
            </button>
          )}
        </div>
      </div>

      <div className="cs-tv-summary">{card.summaryText}</div>

      {promptPreview && (
        <div className="cs-tv-prompt-excerpt">
          <span className="cs-tv-excerpt-label">提示词</span>
          <span className="cs-tv-excerpt-text">{promptPreview}</span>
        </div>
      )}

      {/* Review-first manual approval CTA */}
      {card.state === 'approval' &&
        props.toolName === 'comfy_generate_submit' &&
        props.onOpenWorkbench && (
          <div className="cs-tv-cta-row">
            <button
              type="button"
              className="cs-tv-cta-btn"
              onClick={props.onOpenWorkbench}
            >
              <UiIcon name="eye-check" size={13} />
              打开右侧 Comfy 积木工坊审阅并生成
            </button>
          </div>
        )}

      {/* LoRA Search manual confirmation CTA (NEVER silent download) */}
      {props.toolName === 'comfy_lora_search' && props.phase === 'result' && (
        <div className="cs-tv-train-grid">
          <span>本地匹配：{String(card.meta.localMatchCount ?? 0)} 个</span>
          <span>在线候选：{String(card.meta.candidateCount ?? 0)} 个 (.safetensors)</span>
          {card.meta.requiresProxyNotice === true && (
            <span className="cs-tv-risk-tag">
              <UiIcon name="alert" size={11} />
              海外源需代理 · 可一键切国内源
            </span>
          )}
          {(props.onOpenLoraDrawer || props.onOpenWorkbench) && (
            <button
              type="button"
              className="cs-tv-cta-btn"
              onClick={props.onOpenLoraDrawer ?? props.onOpenWorkbench}
            >
              <UiIcon name="lora" size={13} />
              打开多源 LoRA 抽屉核对封面并确认下载
            </button>
          )}
        </div>
      )}

      {/* Training risk / cost highlight + manual approval drawer CTA */}
      {props.toolName === 'comfy_train_prepare' && props.phase === 'result' && (
        <div className="cs-tv-train-grid">
          <span>图集：{String(card.meta.approvedImageCount ?? 24)} 张</span>
          <span>预计：{String(card.meta.estimatedMinutes ?? 25)} 分钟</span>
          <span>
            云端预估：{String(card.meta.currency ?? 'USD')} {String(card.meta.estimatedAmount ?? 0)}
          </span>
          {card.meta.highOomRisk === true && (
            <span className="cs-tv-risk-tag">
              <UiIcon name="alert" size={11} />
              本地 8.7GB 页文件高危 · 推荐云端
            </span>
          )}
          {(props.onOpenTrainingDrawer || props.onOpenWorkbench) && (
            <button
              type="button"
              className="cs-tv-cta-btn"
              onClick={props.onOpenTrainingDrawer ?? props.onOpenWorkbench}
            >
              <UiIcon name="flask" size={13} />
              打开炼丹抽屉筛选图集并人工审批
            </button>
          )}
        </div>
      )}

      {/* T011: Environment & Base Model Bootstrap CTA (NEVER silent install) */}
      {props.toolName === 'comfy_env_setup' && props.phase === 'result' && (
        <div className="cs-tv-train-grid">
          {(props.onOpenEnvDrawer || props.onOpenWorkbench) && (
            <button
              type="button"
              className="cs-tv-cta-btn"
              onClick={props.onOpenEnvDrawer ?? props.onOpenWorkbench}
            >
              <UiIcon name="cpu" size={13} />
              打开环境与精选底座抽屉查看详情并确认
            </button>
          )}
        </div>
      )}

      {/* T013: Wild Workflow Doctor & Redline Sanitizer CTA (NEVER silent generate) */}
      {props.toolName === 'comfy_workflow_import' && props.phase === 'result' && (
        <div className="cs-tv-train-grid">
          {(props.onOpenWorkflowDoctorDrawer || props.onOpenWorkbench) && (
            <button
              type="button"
              className="cs-tv-cta-btn"
              onClick={props.onOpenWorkflowDoctorDrawer ?? props.onOpenWorkbench}
            >
              <UiIcon name="shield" size={13} />
              打开工作流体检面板查看清洗明细
            </button>
          )}
        </div>
      )}

      {/* T015: Persistent Artwork Gallery CTA (NEVER silent generate) */}
      {props.toolName === 'comfy_gallery_manage' && props.phase === 'result' && (
        <div className="cs-tv-train-grid">
          {(props.onOpenGalleryDrawer || props.onOpenWorkbench) && (
            <button
              type="button"
              className="cs-tv-cta-btn"
              onClick={props.onOpenGalleryDrawer ?? props.onOpenWorkbench}
            >
              <UiIcon name="gallery" size={13} />
              打开作品画廊查看历史成图与对比
            </button>
          )}
        </div>
      )}

      {/* T016: Serial Safe Seed N-Draw & X/Y Parameter Grid CTA (NEVER silent generate) */}
      {props.toolName === 'comfy_storyboard_manage' && props.phase === 'result' && (
        <div className="cs-mono">
          分镜 {Array.isArray(card.meta.tabs) ? card.meta.tabs.length : String(card.meta.tabCount ?? '—')} ·
          {String((Array.isArray(card.meta.tabs) && card.meta.tabs.find(t=>t.tabId===card.meta.activeTabId)?.shotCode)
            || card.meta.shotCode || card.meta.action || '当前分镜')} · {String(card.meta.status ?? card.statusLabelZh)}
        </div>
      )}
      {props.toolName === 'comfy_batch_sweep' && props.phase === 'result' && (
        <div className="cs-tv-train-grid">
          {(props.onOpenSweepDrawer || props.onOpenWorkbench) && (
            <button
              type="button"
              className="cs-tv-cta-btn"
              onClick={props.onOpenSweepDrawer ?? props.onOpenWorkbench}
            >
              <UiIcon name="table" size={13} />
              打开连抽与 X/Y 参数对比工坊查看或确认
            </button>
          )}
        </div>
      )}

      {/* Rendered output thumbnails for settled image generation calls */}
      {card.outputImageUrls.length > 0 && (
        <div className="cs-tv-gallery" data-toolview-gallery="true">
          {card.outputImageUrls.map((url, idx) => {
            const resolvedUrl = resolveRuntimeAssetUrl(getDefaultClientRuntimeBridge(), url);
            return (
              <a
                key={`${url}-${idx}`}
                href={resolvedUrl}
                target="_blank"
                rel="noreferrer"
                className="cs-tv-thumb-link"
                title={`查看成图 #${idx + 1}`}
              >
                <img
                  className="cs-tv-thumb"
                  src={resolvedUrl}
                  alt={`ComfyUI 生成结果 #${idx + 1}`}
                />
                <span className="cs-tv-thumb-caption cs-mono">
                  VAE 512/64 {card.seed !== null ? `· #${card.seed}` : ''}
                </span>
              </a>
            );
          })}
        </div>
      )}

      {expanded && card.outputText && (
        <pre className="cs-tv-raw cs-mono">{card.outputText}</pre>
      )}
    </div>
  );
}
