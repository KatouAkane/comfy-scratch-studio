import { MacroBlockControls } from './MacroBlockControls.js';
import React, {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import {
  BLOCK_CATALOG,
  MODULE_THEME_PALETTE,
  RX9070XT_LOCKED_VAE_OVERLAP,
  RX9070XT_LOCKED_VAE_TILE_SIZE,
  SLOT_CATEGORY_MAP,
  type BlockParamValue,
  type BlockPortSpec,
  type CompileDiagnostic,
  type HardwareTierId,
  type ModelArch,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../../shared/index.js';
import { formatCollapsedBlockSummary, getArchBadgeText, type RejectedSnapFeedback } from '../store/index.js';
import { getDefaultClientRuntimeBridge, resolveRuntimeAssetUrl } from '../runtime-bridge.js';
import { BlockCoach, useCoach } from './LearningCoach.js';
import { BlockLearningStrip, ghostSocketText, useLearningMode } from './LearningMode.js';
import { SlotGlyphIcon, categoryToGlyphType } from './SlotGlyphIcon.js';
import { UiIcon } from './UiIcons.js';
import { formatDiagnosticForUi, stripEmoji } from './display-copy.js';
import {
  buildScratchBlockPath,
  buildTopSpecularPath,
  getBlockInteriorInsets,
  getBlockShapeVariant,
} from './svg-geometry.js';
import { renderBlockControls } from './block-controls.js';
import { sceneText } from './novice-scenes.js';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface SocketHoverFeedback {
  readonly targetBlockId: string;
  readonly targetPortId: string;
  readonly compatible: boolean;
  readonly reasonZh?: string;
}

export interface ScratchBlockCardProps {
  readonly block: ScratchBlockNode;
  readonly workspace: ScratchWorkspaceAst;
  readonly chainArch: ModelArch;
  readonly isRootHat: boolean;
  readonly isDetached?: boolean;
  readonly isSelected: boolean;
  readonly isHighlighted: boolean;
  readonly isDragging?: boolean;
  readonly visualCollapsed?: boolean;
  readonly diagnostics: readonly CompileDiagnostic[];
  readonly onFixGuardrails?: () => void;
  readonly socketHover: SocketHoverFeedback | null;
  readonly rejectedFeedback: RejectedSnapFeedback | null;
  readonly shouldFocusPrompt: boolean;
  readonly onPromptFocused: () => void;
  readonly onSelect: (blockId: string) => void;
  readonly onStartDrag: (block: ScratchBlockNode, event: React.PointerEvent) => void;
  readonly onUnpackMacro?:(id:string)=>void;
  readonly onUpdateParam: (blockId: string, key: string, value: BlockParamValue) => void;
  readonly onSwitchTier: (tier: HardwareTierId) => void;
  readonly onToggleCollapsed: (blockId: string) => void;
  readonly onToggleDisabled: (blockId: string) => void;
  readonly onDetach: (blockId: string) => void;
  readonly onRemove: (blockId: string) => void;
  readonly onQuickSnapDetached?: (blockId: string) => void;
  readonly localLoras?: readonly string[];
  readonly localModels?: {
    readonly checkpoints: readonly string[];
    readonly unetModels: readonly string[];
    readonly clipModels: readonly string[];
    readonly vaeModels: readonly string[];
    readonly upscaleModels: readonly string[];
    readonly controlnetModels?: readonly string[];
  };
  readonly installedCustomNodes?: readonly import('../../shared/index.js').InstalledCustomNodeStatus[];
  readonly onOpenLoraDrawer?: (arch: ModelArch) => void;
  readonly onOpenEnvModelsDrawer?: (category?: import('../../shared/index.js').BootstrapModelCategory) => void;
  readonly onOpenCustomNodesDrawer?: () => void;
  readonly onUploadReferenceImage?: (
    blockId: string,
    file: { readonly name: string; readonly dataBase64: string },
  ) => Promise<boolean> | void;
  readonly onOpenInpaintMaskModal?: (
    blockId: string,
    sourceImageUrl?: string | null,
    sourceFilename?: string,
  ) => void;
  readonly resolveAssetUrl?: (rawUrl: string) => string;
}

function getCategoryCssVars(category: ScratchBlockNode['category']): {
  readonly fillVar: string;
  readonly borderVar: string;
} {
  switch (category) {
    case 'preset_hat':
      return { fillVar: 'var(--cs-mod-hat-fill)', borderVar: 'var(--cs-mod-hat-border)' };
    case 'model':
      return { fillVar: 'var(--cs-mod-model-fill)', borderVar: 'var(--cs-mod-model-border)' };
    case 'lora':
      return { fillVar: 'var(--cs-mod-lora-fill)', borderVar: 'var(--cs-mod-lora-border)' };
    case 'conditioning':
      return { fillVar: 'var(--cs-mod-cond-fill)', borderVar: 'var(--cs-mod-cond-border)' };
    case 'sampler':
      return { fillVar: 'var(--cs-mod-sampler-fill)', borderVar: 'var(--cs-mod-sampler-border)' };
    case 'vae':
      return { fillVar: 'var(--cs-mod-vae-fill)', borderVar: 'var(--cs-mod-vae-border)' };
    case 'image_io':
      return { fillVar: 'var(--cs-mod-image-fill)', borderVar: 'var(--cs-mod-image-border)' };
  }
}

function getSlotAccentVar(slotType: BlockPortSpec['slotType']): string {
  const cat = SLOT_CATEGORY_MAP[slotType];
  return getCategoryCssVars(cat).fillVar;
}

export function ScratchBlockCard({
  block,
  workspace,
  chainArch,
  isRootHat,
  isDetached = false,
  isSelected,
  isHighlighted,
  isDragging = false,
  visualCollapsed = false,
  diagnostics,
  onFixGuardrails,
  socketHover,
  rejectedFeedback,
  shouldFocusPrompt,
  onPromptFocused,
  onSelect,
  onStartDrag,
  onUnpackMacro,
  onUpdateParam,
  onSwitchTier,
  onToggleCollapsed,
  onToggleDisabled,
  onDetach,
  onRemove,
  onQuickSnapDetached,
  localLoras = [],
  localModels,
  installedCustomNodes,
  onOpenLoraDrawer,
  onOpenEnvModelsDrawer,
  onOpenCustomNodesDrawer,
  onUploadReferenceImage,
  onOpenInpaintMaskModal,
  resolveAssetUrl,
}: ScratchBlockCardProps): React.ReactElement {
  const resolveUrl = (raw: string): string =>
    resolveAssetUrl
      ? resolveAssetUrl(raw)
      : resolveRuntimeAssetUrl(getDefaultClientRuntimeBridge(), raw);
  const spec = BLOCK_CATALOG[block.kind];
  const variant = getBlockShapeVariant(block.kind);
  const insets = getBlockInteriorInsets(variant);
  const { fillVar, borderVar } = getCategoryCssVars(block.category);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const promptAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const learningMode = useLearningMode();
  const coach = useCoach();
  const [learnCardOpen, setLearnCardOpen] = useState(false);
  const effectiveCollapsed = Boolean(block.collapsed || visualCollapsed);
  const [boxSize, setBoxSize] = useState<{ width: number; height: number }>({
    width: 440,
    height: effectiveCollapsed ? 46 : 114,
  });

  useIsomorphicLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const nextW = Math.max(180, Math.round(rect.width || el.offsetWidth || 440));
      const nextH = Math.max(40, Math.round(rect.height || el.offsetHeight || 106));
      setBoxSize((prev) => (prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }));
    };
    measure();
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [effectiveCollapsed, block.params, diagnostics.length]);

  useEffect(() => {
    if (shouldFocusPrompt && promptAreaRef.current) {
      promptAreaRef.current.focus();
      const len = promptAreaRef.current.value.length;
      promptAreaRef.current.setSelectionRange(len, len);
      onPromptFocused();
    }
  }, [shouldFocusPrompt, onPromptFocused]);

  const hasBlockError = diagnostics.some((d) => d.severity === 'BLOCK');
  const hasWarn = !hasBlockError && diagnostics.some((d) => d.severity === 'WARN');
  const isShaking = rejectedFeedback?.shakingBlockId === block.id;
  const isBlockRejectedTarget =
    rejectedFeedback?.targetBlockId === block.id && !rejectedFeedback.targetPortId;

  const outlinePath = buildScratchBlockPath({
    width: boxSize.width,
    height: boxSize.height,
    variant,
  });
  const specularPath = buildTopSpecularPath(boxSize.width, variant);

  const inputPorts = spec.ports.filter((p) => p.direction === 'input');
  const outputPorts = spec.ports.filter((p) => p.direction === 'output');

  const effectiveArch: ModelArch =
    block.arch !== 'universal' ? block.arch : chainArch !== 'universal' ? chainArch : 'universal';

  const currentTier = (block.params.tier as HardwareTierId | undefined) ?? 'balanced_864p';

  const isExecuting = coach?.active === block.id;
  const blockTitle = stripEmoji(block.kind === 'macro_custom_group' ? String(block.params.labelZh)
    : block.kind === 'vae_unified_codec' ? '成图显影' : spec.titleZh);
  const detail = effectiveCollapsed ? formatCollapsedBlockSummary(block, effectiveArch, currentTier) : '';
  const summary = block.disabled ? '已停用'
    : block.kind === 'vae_unified_codec' ? '分块显影'
    : block.kind === 'prompt_positive' ? sceneText.get(String(block.params.text ?? '')) ?? detail
    : block.category === 'model' ? detail.replace(/\s*\(?FP8\)?/gi, '').trim()
    : detail;
  const plainHintZh =
    block.kind === 'sampler_single_pass'
      ? '（画面采样步数与引导）'
      : block.kind === 'vae_unified_codec'
        ? '（分块参数已锁定）'
        : block.kind === 'latent_canvas_size'
          ? '（画幅与分辨率）'
          : '';

  return (
    <div
      ref={cardRef}
      data-executing-pulse={isExecuting ? 'true' : undefined}
      tabIndex={0}
      data-block-id={block.id}
      data-block-kind={block.kind}
      data-block-category={block.category}
      data-block-arch={block.arch}
      data-block-variant={variant}
      data-block-collapsed={effectiveCollapsed ? 'true' : 'false'}
      className={[
        'cs-block-card',
        `cs-block-card--${variant}`,
        `cs-block-card--cat-${block.category}`,
        isDetached ? 'cs-block-card--detached' : '',
        isSelected ? 'cs-block-card--selected' : '',
        isExecuting ? 'cs-block-card--running' : '',
        isHighlighted ? 'cs-block-card--highlighted' : '',
        isDragging ? 'cs-block-card--dragging' : '',
        block.disabled ? 'cs-block-card--disabled' : '',
        hasBlockError ? 'cs-block-card--error' : '',
        hasWarn ? 'cs-block-card--warn' : '',
        effectiveCollapsed ? 'cs-block-card--collapsed' : '',
        isShaking ? 'cs-anim-shake' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{
        paddingTop: effectiveCollapsed ? Math.max(8, insets.paddingTop - 4) : insets.paddingTop,
        paddingBottom: effectiveCollapsed ? Math.max(6, insets.paddingBottom - 4) : insets.paddingBottom,
        ['--cs-card-fill' as string]: borderVar,
        ['--cs-block-accent-raw' as string]: fillVar,
      }}
      onClick={() => onSelect(block.id)}
    >
      {/* The measured SVG follows the card geometry. Color identifies the type and selection. */}
      <svg
        className="cs-block-svg-frame"
        width={boxSize.width}
        height={boxSize.height}
        viewBox={`0 0 ${boxSize.width} ${boxSize.height}`}
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <path
          className="cs-block-svg-body"
          d={outlinePath}
          fill="var(--cs-block-base)"
          stroke={
            hasBlockError
              ? 'var(--cs-state-error)'
              : isExecuting || isSelected
                ? 'var(--cs-block-accent)'
                : hasWarn
                  ? 'var(--cs-state-warn)'
                  : 'var(--cs-block-idle-stroke)'
          }
          strokeWidth={hasBlockError || isExecuting || isSelected ? 1.85 : 1.15}
          strokeLinejoin="round"
        />
        <path
          className="cs-block-svg-specular"
          d={specularPath}
          fill="none"
          stroke="var(--cs-block-top-highlight)"
          strokeWidth="1"
          strokeLinecap="round"
        />
      </svg>
      <span className="cs-block-accent-rail" aria-hidden="true" />

      {/* Block Interior Controls */}
      <div className="cs-block-inner">
        {/* Header Bar */}
        <div
          className="cs-block-header"
          onPointerDown={(e) => {
            if (isRootHat) return;
            const target = e.target as HTMLElement | null;
            if (target?.closest('button, input, textarea, select')) return;
            onStartDrag(block, e);
          }}
        >
          <div className="cs-block-title-group">
            {!effectiveCollapsed && !isRootHat && (
              <span
                className="cs-block-grip"
                title="按住拖拽调整积木顺序或拖入兼容槽口"
                aria-hidden="true"
              >
                ⠿
              </span>
            )}
            {!effectiveCollapsed && <span className="cs-block-glyph-badge" title={MODULE_THEME_PALETTE[block.category].labelZh}>
              <SlotGlyphIcon slotType={categoryToGlyphType(block.category)} size={14} />
            </span>}
            <span className="cs-block-title" title={blockTitle}>
              {effectiveCollapsed && block.kind === 'sampler_single_pass' ? '单遍主采样器' : blockTitle}
              {!effectiveCollapsed && plainHintZh && (
                <span className="cs-block-plain-hint">{plainHintZh}</span>
              )}
            </span>
          </div>

          <div className="cs-block-header-right">
            {effectiveCollapsed && (
              <button
                type="button"
                className="cs-block-summary-pill"
                title={block.kind === 'prompt_positive' ? summary : detail}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect(block.id);
                  if (block.collapsed) onToggleCollapsed(block.id);
                }}
              >
                {summary}
              </button>
            )}
            {!effectiveCollapsed && <>
              {block.kind === 'vae_unified_codec' && (
                <span className="cs-block-badge cs-block-badge--vae-lock" title="成图显影使用固定分块参数 512/64，避免显存不足">
                  <UiIcon name="lock" size={10} />
                  {RX9070XT_LOCKED_VAE_TILE_SIZE}/{RX9070XT_LOCKED_VAE_OVERLAP}
                </span>
              )}
              {block.kind === 'sampler_single_pass' && effectiveArch === 'krea2' && (
                <span className="cs-block-badge cs-block-badge--cfg-lock" title="Krea 2 Turbo 默认锁定 CFG 1.0，调高可能增加耗时">
                  <UiIcon name={block.params.cfgExpertUnlocked ? 'alert' : 'lock'} size={10} />
                  CFG {String(block.params.cfg ?? 1.0)}
                </span>
              )}
              {block.kind === 'image_pixel_upscale' && (
                <span className="cs-block-badge cs-block-badge--safe-tag" title="纯像素放大，零第二 KSampler，不增加显存压力">零第二 KSampler</span>
              )}
              {hasWarn && (
                <span className="cs-block-badge cs-block-badge--warn">
                  <UiIcon name="alert" size={10} />
                  可能较慢
                </span>
              )}
              {hasBlockError && (
                <span className="cs-block-badge cs-block-badge--error">参数冲突</span>
              )}

              <span className={`cs-arch-pill cs-arch-pill--${block.arch}`}>
                {block.arch==='flux' ? 'FLUX · 多模态/KONTEXT' : getArchBadgeText(block.arch)}
              </span>

            </>}
            <div className="cs-block-actions" onPointerDown={(e) => e.stopPropagation()}>
              {!effectiveCollapsed && isDetached && onQuickSnapDetached && (
                <button
                  type="button"
                  className="cs-icon-mini"
                  title="拼入主链"
                  aria-label="拼入主链"
                  onClick={(e) => {
                    e.stopPropagation();
                    onQuickSnapDetached(block.id);
                  }}
                >
                  <UiIcon name="magnet" size={12} />
                </button>
              )}
              <button
                type="button"
                className="cs-icon-mini"
                title={effectiveCollapsed ? '展开' : '收起'}
                aria-label={effectiveCollapsed ? '展开积木' : '收起积木'}
                aria-expanded={!effectiveCollapsed}
                onClick={(e) => {
                  e.stopPropagation();
                  if (visualCollapsed && !block.collapsed) {
                    onSelect(block.id);
                  } else {
                    onToggleCollapsed(block.id);
                  }
                }}
              >
                <UiIcon name={effectiveCollapsed ? 'chevron-right' : 'chevron-down'} size={12} />
              </button>
              {!effectiveCollapsed && !isRootHat && (
                <>
                  <button
                    type="button"
                    className={`cs-icon-mini ${block.disabled ? 'cs-icon-mini--off' : ''}`}
                    title={block.disabled ? '重新启用' : '暂时停用（不参与生成）'}
                    aria-label={block.disabled ? '重新启用积木' : '暂时停用积木'}
                    aria-pressed={block.disabled}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleDisabled(block.id);
                    }}
                  >
                    <UiIcon name={block.disabled ? 'ban' : 'eye-check'} size={12} />
                  </button>
                  {!isDetached && (
                    <button
                      type="button"
                      className="cs-icon-mini"
                      title="移到草稿区"
                      aria-label="移到草稿区"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDetach(block.id);
                      }}
                    >
                      <UiIcon name="layers" size={12} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="cs-icon-mini cs-icon-mini--danger"
                    title="移除"
                    aria-label="移除积木"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemove(block.id);
                    }}
                  >
                    <UiIcon name="close" size={12} />
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        {/* v0.2.3 Wave 2B: Beginner learning strip + `?` encyclopedia card */}
        {!effectiveCollapsed && (
          <BlockLearningStrip
            block={block}
            open={learnCardOpen}
            onToggle={() => setLearnCardOpen((v) => !v)}
          />
        )}

        {!effectiveCollapsed && <BlockCoach block={block}/>}
        {/* Rejection Floating Bubble (for stack-level rejection targeting this block) */}
        {isBlockRejectedTarget && rejectedFeedback && (
          <div className="cs-reject-bubble" role="alert">
            <span className="cs-reject-bubble-icon">
              <UiIcon name="ban" size={13} />
            </span>
            <span>{rejectedFeedback.reasonZh}</span>
          </div>
        )}

        {/* Collapsible Interior Body */}
        {!effectiveCollapsed && (
          <div className="cs-block-body" onPointerDown={(e) => e.stopPropagation()}>
            {/* Typed Input Sockets */}
            {inputPorts.length > 0 && (
              <div className="cs-sockets-row">
                {inputPorts.map((port) => {
                  const boundId = block.inputs[port.portId];
                  const boundNode = boundId ? workspace.blocks[boundId] : undefined;
                  const isVaePort = port.slotType === 'VAE_UNIFIED';
                  const isHovered =
                    socketHover?.targetBlockId === block.id &&
                    socketHover?.targetPortId === port.portId;
                  const isRejectedPort =
                    rejectedFeedback?.targetBlockId === block.id &&
                    rejectedFeedback?.targetPortId === port.portId;

                  return (
                    <div
                      key={port.portId}
                      data-drop-zone="socket"
                      data-target-block-id={block.id}
                      data-target-port-id={port.portId}
                      data-slot-type={port.slotType}
                      className={[
                        'cs-typed-socket',
                        isVaePort ? 'cs-typed-socket--vae' : '',
                        boundNode ? 'cs-typed-socket--bound' : 'cs-typed-socket--empty',
                        !boundNode && learningMode ? 'cs-typed-socket--ghost' : '',
                        isHovered && socketHover?.compatible ? 'cs-typed-socket--snap-ok' : '',
                        (isHovered && !socketHover?.compatible) || isRejectedPort
                          ? 'cs-typed-socket--snap-reject'
                          : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      style={{
                        ['--cs-socket-accent' as string]: getSlotAccentVar(port.slotType),
                      }}
                    >
                      <span
                        className={`cs-socket-glyph ${isVaePort ? 'cs-socket-glyph--vae' : ''}`}
                      >
                        <SlotGlyphIcon slotType={port.slotType} size={14} />
                      </span>
                      <span className="cs-socket-label">{port.labelZh}</span>
                      {boundNode ? (
                        <span className="cs-socket-chip">
                          ← {stripEmoji(BLOCK_CATALOG[boundNode.kind].titleZh)}
                        </span>
                      ) : (
                        <span className="cs-socket-placeholder">
                          {learningMode
                            ? ghostSocketText(port.slotType, port.required)
                            : port.required
                              ? '拖入兼容积木'
                              : '可选槽口'}
                        </span>
                      )}
                      {isRejectedPort && rejectedFeedback && (
                        <div className="cs-reject-bubble cs-reject-bubble--socket" role="alert">
                          <UiIcon name="ban" size={12} />
                          <span>{rejectedFeedback.reasonZh}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Block-Specific Parameters Editor */}
            {block.kind==='macro_custom_group' ? <MacroBlockControls block={block} update={onUpdateParam} unpack={onUnpackMacro}/> : renderBlockControls({
              block,
              chainArch,
              effectiveArch,
              currentTier,
              promptAreaRef,
              shouldFocusPrompt,
              onPromptFocused,
              onUpdateParam,
              onSwitchTier,
              localLoras,
              ...(localModels ? { localModels } : {}),
              ...(installedCustomNodes ? { installedCustomNodes } : {}),
              ...(onOpenLoraDrawer ? { onOpenLoraDrawer } : {}),
              ...(onOpenEnvModelsDrawer ? { onOpenEnvModelsDrawer } : {}),
              ...(onOpenCustomNodesDrawer ? { onOpenCustomNodesDrawer } : {}),
              ...(onUploadReferenceImage ? { onUploadReferenceImage } : {}),
              ...(onOpenInpaintMaskModal ? { onOpenInpaintMaskModal } : {}),
              resolveUrl,
            })}

            {/* Typed Output Port Pills */}
            {outputPorts.length > 0 && (
              <div className="cs-outputs-row">
                {outputPorts.map((port) => {
                  const isVaePort = port.slotType === 'VAE_UNIFIED';
                  return (
                    <span
                      key={port.portId}
                      className={`cs-output-pill ${isVaePort ? 'cs-output-pill--vae' : ''}`}
                      style={{
                        ['--cs-socket-accent' as string]: getSlotAccentVar(port.slotType),
                      }}
                    >
                      <SlotGlyphIcon slotType={port.slotType} size={12} />
                      <span>{port.labelZh}</span>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Inline Guardrail / Compiler Diagnostics with One-Click In-Place Repair */}
        {diagnostics.length > 0 && (
          <div className="cs-block-diagnostics" onPointerDown={(e) => e.stopPropagation()}>
            {diagnostics.map((diag, i) => {
              const inlineFixLabel =
                diag.code === 'E_RX9070_VAE_TILE_UNSAFE'
                  ? '一键修正为 512/64'
                  : diag.code === 'E_KREA2_CFG_LOCKED' || diag.code === 'E_KREA2_CFG_LARGE_MASK_DEADLOCK'
                    ? '锁定 Krea CFG 1.0'
                    : '一键修复红线';
              const uiDiag = formatDiagnosticForUi(diag);
              return (
                <div
                  key={`${diag.code}-${i}`}
                  className={`cs-diag-item cs-diag-item--${diag.severity.toLowerCase()}`}
                  title={`规则码：${uiDiag.rawCode}`}
                >
                  <div className="cs-diag-head">
                    <div className="cs-diag-msg">
                      <strong>
                        <UiIcon
                          name={diag.severity === 'BLOCK' ? 'ban' : diag.severity === 'WARN' ? 'alert' : 'info'}
                          size={12}
                        />
                        {uiDiag.badgeZh}
                      </strong>{' '}
                      {uiDiag.messageZh}
                    </div>
                    {diag.severity === 'BLOCK' && onFixGuardrails && (
                      <button
                        type="button"
                        className="cs-diag-inline-fix-btn"
                        data-action="block-inline-fix"
                        data-diag-code={diag.code}
                        onClick={(e) => {
                          e.stopPropagation();
                          onFixGuardrails();
                        }}
                      >
                        <UiIcon name="wrench" size={11} />
                        <span>{inlineFixLabel}</span>
                      </button>
                    )}
                  </div>
                  <div className="cs-diag-fix">建议：{stripEmoji(diag.remediationZh)}</div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
