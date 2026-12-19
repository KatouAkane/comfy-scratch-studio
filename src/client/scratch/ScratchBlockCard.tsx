import { normalizeDanbooruTags } from '../../compiler/presets.js';
import { PromptSnippetShelf } from './PromptSnippetShelf.js';
import { MacroBlockControls } from './MacroBlockControls.js';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
import {
  BLOCK_CATALOG,
  HARDWARE_TIER_PRESETS,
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
import {
  formatCollapsedBlockSummary,
  formatFriendlyModelLabel,
  getArchBadgeText,
  type RejectedSnapFeedback,
} from '../store/index.js';
import {
  getDefaultClientRuntimeBridge,
  resolveRuntimeAssetUrl,
} from '../runtime-bridge.js';
import { BlockCoach, useCoach } from './LearningCoach.js';
import { CreativeBlockControls } from './CreativeBlockControls.js';
import { PromptSlotBuilder } from './PromptSlotBuilder.js';
import { DanbooruTagEditor } from './DanbooruTagEditor.js';
import {
  BlockLearningStrip,
  ParamHint,
  ghostSocketText,
  useLearningMode,
} from './LearningMode.js';
import { SlotGlyphIcon, categoryToGlyphType } from './SlotGlyphIcon.js';
import { UiIcon } from './UiIcons.js';
import { formatDiagnosticForUi, stripEmoji } from './display-copy.js';
import {
  buildScratchBlockPath,
  buildTopSpecularPath,
  getBlockInteriorInsets,
  getBlockShapeVariant,
} from './svg-geometry.js';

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

const SAMPLE_LORA_SUGGESTIONS: Readonly<Record<ModelArch, readonly string[]>> = {
  flux: [],
  krea2: [
    'krea2_cinema_anamorphic_v1.safetensors',
    'krea2_kodak_skin_detail_v2.safetensors',
    'krea2_twilight_volumetric.safetensors',
  ],
  illustrious: [
    'illustrious_delicate_brush_v2.safetensors',
    'illustrious_painterly_sky_v1.safetensors',
    'illustrious_soft_rimlight.safetensors',
  ],
  universal: [
    'krea2_cinema_anamorphic_v1.safetensors',
    'illustrious_delicate_brush_v2.safetensors',
  ],
};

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
  const plainHintZh =
    block.kind === 'sampler_single_pass'
      ? '（画面采样步数与引导）'
      : block.kind === 'vae_unified_codec'
        ? '（防崩锁定 512/64）'
        : block.kind === 'latent_canvas_size'
          ? '（画幅与分辨率）'
          : '';
  const hasVaePort =
    block.kind === 'vae_unified_codec' ||
    inputPorts.some((p) => p.slotType === 'VAE_UNIFIED') ||
    outputPorts.some((p) => p.slotType === 'VAE_UNIFIED');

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
      {/* Precision Scratch 3.0 Interlocking SVG Shell (Desaturated OKLCH Studio Surface) */}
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
          fill="var(--cs-block-surface-tint)"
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
            {!isRootHat && (
              <span
                className="cs-block-grip"
                title="按住拖拽调整积木顺序或拖入兼容槽口"
                aria-hidden="true"
              >
                ⠿
              </span>
            )}
            <span className="cs-block-glyph-badge" title={MODULE_THEME_PALETTE[block.category].labelZh}>
              <SlotGlyphIcon slotType={categoryToGlyphType(block.category)} size={14} />
            </span>
            <span className="cs-block-title">
              {stripEmoji(block.kind === 'macro_custom_group' ? String(block.params.labelZh) : spec.titleZh)}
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
                title="点击展开编辑此积木参数"
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect(block.id);
                  if (block.collapsed) onToggleCollapsed(block.id);
                }}
              >
                {formatCollapsedBlockSummary(block, effectiveArch, currentTier)}
              </button>
            )}
            {effectiveCollapsed && hasVaePort && (
              <span
                className="cs-typed-socket--vae cs-block-badge cs-block-badge--vae-lock"
                title="翡翠绿 VAE 512/64 槽口已锁定"
              >
                ⬡ {RX9070XT_LOCKED_VAE_TILE_SIZE}/{RX9070XT_LOCKED_VAE_OVERLAP}
              </span>
            )}
            {block.kind === 'vae_unified_codec' && !effectiveCollapsed && (
              <span className="cs-block-badge cs-block-badge--vae-lock" title="VAE 分块已锁定 512/64，下调会导致显卡卡死">
                <UiIcon name="lock" size={10} />
                {RX9070XT_LOCKED_VAE_TILE_SIZE}/{RX9070XT_LOCKED_VAE_OVERLAP}
              </span>
            )}
            {block.kind === 'sampler_single_pass' && effectiveArch === 'krea2' && !effectiveCollapsed && (
              <span className="cs-block-badge cs-block-badge--cfg-lock" title="Krea 2 Turbo 默认锁定 CFG 1.0（调高会让速度减半）">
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

            <div className="cs-block-actions" onPointerDown={(e) => e.stopPropagation()}>
              {isDetached && onQuickSnapDetached && (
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
              {!isRootHat && (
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
        {!block.collapsed && (
          <BlockLearningStrip
            block={block}
            open={learnCardOpen}
            onToggle={() => setLearnCardOpen((v) => !v)}
          />
        )}

        <BlockCoach block={block}/>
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

interface RenderControlsArgs {
  readonly block: ScratchBlockNode;
  readonly chainArch: ModelArch;
  readonly effectiveArch: ModelArch;
  readonly currentTier: HardwareTierId;
  readonly promptAreaRef: React.RefObject<HTMLTextAreaElement>;
  readonly shouldFocusPrompt: boolean;
  readonly onPromptFocused: () => void;
  readonly onUpdateParam: (blockId: string, key: string, value: BlockParamValue) => void;
  readonly onSwitchTier: (tier: HardwareTierId) => void;
  readonly localLoras: readonly string[];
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
  readonly resolveUrl: (rawUrl: string) => string;
}

function readLocalFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const stripped = result.replace(/^data:[^;]+;base64,/i, '').trim();
      resolve(stripped);
    };
    reader.onerror = () => reject(new Error('读取本地图片失败'));
    reader.readAsDataURL(file);
  });
}

function renderBlockControls({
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
  localModels,
  installedCustomNodes,
  onOpenLoraDrawer,
  onOpenEnvModelsDrawer,
  onOpenCustomNodesDrawer,
  onUploadReferenceImage,
  onOpenInpaintMaskModal,
  resolveUrl,
}: RenderControlsArgs): React.ReactElement | null {
  switch (block.kind) {
    case 'hat_workflow_entry': {
      const seedVal = Number(block.params.seed ?? 849201442);
      const tierOrder: readonly HardwareTierId[] = ['safe_720p', 'balanced_864p', 'high_1080p'];
      return (
        <div className="cs-ctrl-grid">
          <div className="cs-tier-inline-group">
            {tierOrder.map((tierId) => {
              const info = HARDWARE_TIER_PRESETS[tierId];
              const shortLabel =
                tierId === 'safe_720p'
                  ? '保底 720p'
                  : tierId === 'balanced_864p'
                    ? '中档 864p'
                    : '高档 1080p';
              return (
                <button
                  key={tierId}
                  type="button"
                  title={info.estimatedHintZh}
                  className={`cs-well-btn ${currentTier === tierId ? 'cs-well-btn--active' : ''}`}
                  onClick={() => onSwitchTier(tierId)}
                >
                  {shortLabel}
                </button>
              );
            })}
          </div>
          <div className="cs-ctrl-row">
            <label className="cs-ctrl-label">
              <span className="cs-ctrl-label-row">
                随机种子 Seed
                <ParamHint kind={block.kind} param="seed" />
              </span>
              <input
                id={`cs-${block.id}-seed`}
                name={`cs-${block.id}-seed`}
                type="number"
                className="cs-well-input cs-mono"
                value={seedVal}
                onChange={(e) => onUpdateParam(block.id, 'seed', Number(e.target.value) || 0)}
              />
            </label>
            <button
              type="button"
              className="cs-well-btn"
              onClick={() => {
                const nextSeed = Math.floor(100_000_000 + Math.random() * 899_999_999);
                onUpdateParam(block.id, 'seed', nextSeed);
              }}
            >
              <UiIcon name="dice" size={13} />
              <span>换新 Seed</span>
            </button>
          </div>
        </div>
      );
    }

    case 'model_flux_loader':
    case 'reference_character_lock':
    case 'regional_multi_subject':
    case 'image_instruction_edit':
    case 'video_motion_i2v': {
      return <CreativeBlockControls {...{block,onUpdateParam,localModels,installedCustomNodes}}/>;
    }

    case 'model_krea2_loader': {
      const unetVal = String(block.params.unetName ?? '');
      const clipVal = String(block.params.clipName ?? '');
      const vaeVal = String(block.params.vaeName ?? '');
      const isGgufSelected =
        unetVal.trim().toLowerCase().endsWith('.gguf') ||
        clipVal.trim().toLowerCase().endsWith('.gguf');
      const ggufNodeMissing =
        isGgufSelected &&
        installedCustomNodes !== undefined &&
        installedCustomNodes.length > 0 &&
        !installedCustomNodes.some(
          (n) => n.nodeId === 'comfyui_gguf' && n.state === 'installed_enabled',
        );
      const unetSuggestions = [
        ...new Set([
          ...(localModels?.unetModels ?? []),
          'krea2_turbo_fp8_scaled.safetensors',
          'krea2_turbo_nvfp4.safetensors',
          'krea2_turbo_q4_k_m.gguf',
          'qwen_image_fp8_e4m3fn.safetensors',
          'qwen_image_edit_2509_fp8_e4m3fn.safetensors',
          'Qwen_Image_Edit-Q4_K_M.gguf',
        ]),
      ];
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span className="cs-friendly-model-row">
                <span>多模态主底座</span>
                <span className="cs-friendly-model-chip">
                  {formatFriendlyModelLabel(unetVal)}
                </span>
              </span>
              <input
                id={`cs-${block.id}-unetName`}
                name={`cs-${block.id}-unetName`}
                type="text"
                list={`cs-unet-list-${block.id}`}
                className="cs-well-input cs-mono"
                value={unetVal}
                onChange={(e) => onUpdateParam(block.id, 'unetName', e.target.value)}
              />
              <datalist id={`cs-unet-list-${block.id}`}>
                {unetSuggestions.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            </label>
            {onOpenEnvModelsDrawer && (
              <button
                type="button"
                className="cs-lora-block-search-btn"
                title="打开精选底座库（Krea 2 NVFP4/GGUF/FP8、Qwen-Image 等）"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenEnvModelsDrawer();
                }}
              >
                <UiIcon name="download" size={13} />
                <span>精选底座</span>
              </button>
            )}
          </div>
          {isGgufSelected && (
            <div className="cs-gguf-inline-bar">
              <span className="cs-gguf-inline-tag">
                <UiIcon name="shield" size={11} />
                <span>GGUF 低显存量化推理 · 自动校验魔数头</span>
              </span>
              {ggufNodeMissing && onOpenCustomNodesDrawer && (
                <button
                  type="button"
                  className="cs-well-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenCustomNodesDrawer();
                  }}
                >
                  <UiIcon name="puzzle" size={11} />
                  <span>启用 GGUF 扩展</span>
                </button>
              )}
            </div>
          )}
          <div
            className="cs-paired-subline"
            title={`CLIP: ${clipVal} | VAE: ${vaeVal}`}
          >
            <span>配套组件：Qwen3-VL 编码器</span>
            <span>·</span>
            <span>Qwen 统一 VAE</span>
          </div>
        </div>
      );
    }

    case 'model_illustrious_loader': {
      const ckptVal = String(block.params.ckptName ?? '');
      const ckptSuggestions = [
        ...new Set([
          ...(localModels?.checkpoints ?? []),
          'Illustrious-XL-v2.0.safetensors',
          'NoobAI-XL-v1.1.safetensors',
          'Animagine-XL-4.0-Opt.safetensors',
          'Juggernaut-XL-v11.safetensors',
          'RealVisXL_V5.0_fp16.safetensors',
          'LEOSAM_HelloWorldXL_v7.0.safetensors',
          'DreamShaperXL_Lightning.safetensors',
          'illustrious_xl_v11.safetensors',
        ]),
      ];
      const vaeSuggestions = [
        ...new Set([
          ...(localModels?.vaeModels ?? []),
          'sdxl_vae_fp16fix.safetensors',
        ]),
      ];
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span className="cs-friendly-model-row">
                <span>SDXL 主底座</span>
                <span className="cs-friendly-model-chip">
                  {formatFriendlyModelLabel(ckptVal)}
                </span>
              </span>
              <input
                id={`cs-${block.id}-ckptName`}
                name={`cs-${block.id}-ckptName`}
                type="text"
                list={`cs-ckpt-list-${block.id}`}
                className="cs-well-input cs-mono"
                value={ckptVal}
                onChange={(e) => onUpdateParam(block.id, 'ckptName', e.target.value)}
              />
              <datalist id={`cs-ckpt-list-${block.id}`}>
                {ckptSuggestions.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            </label>
            {onOpenEnvModelsDrawer && (
              <button
                type="button"
                className="cs-lora-block-search-btn"
                title="打开精选底座库（二次元、写实人像、东方国风、闪电原画等）"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenEnvModelsDrawer();
                }}
              >
                <UiIcon name="download" size={13} />
                <span>精选底座</span>
              </button>
            )}
          </div>
          <label className="cs-ctrl-label cs-ctrl-label--full">
            <span>外挂 VAE（可选，留空则使用底座自带）</span>
            <input
              id={`cs-${block.id}-externalVaeName`}
              name={`cs-${block.id}-externalVaeName`}
              type="text"
              list={`cs-vae-list-${block.id}`}
              className="cs-well-input cs-mono"
              placeholder="默认内置 VAE（可填 sdxl_vae_fp16fix.safetensors）"
              value={String(block.params.externalVaeName ?? '')}
              onChange={(e) => onUpdateParam(block.id, 'externalVaeName', e.target.value)}
            />
            <datalist id={`cs-vae-list-${block.id}`}>
              {vaeSuggestions.map((item) => (
                <option key={item} value={item} />
              ))}
            </datalist>
          </label>
        </div>
      );
    }

    case 'lora_stack_item': {
      const loraName = String(block.params.loraName ?? '');
      const strengthModel = Number(block.params.strengthModel ?? 0.75);
      const autoInject = block.params.autoInjectTriggers !== false;
      const triggerWords = Array.isArray(block.params.triggerWords)
        ? block.params.triggerWords.map(String).filter(Boolean)
        : [];
      const suggestions = [
        ...new Set([...localLoras, ...SAMPLE_LORA_SUGGESTIONS[block.arch]]),
      ];
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>LoRA 资产 (.safetensors)</span>
              <input
                id={`cs-${block.id}-loraName`}
                name={`cs-${block.id}-loraName`}
                type="text"
                className="cs-well-input cs-mono"
                list={`lora-list-${block.id}`}
                placeholder="空置待选 · 可输入或点击右侧多源搜 LoRA"
                value={loraName}
                onChange={(e) => onUpdateParam(block.id, 'loraName', e.target.value)}
              />
              <datalist id={`lora-list-${block.id}`}>
                {suggestions.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span className="cs-ctrl-label-row">
                权重 {strengthModel.toFixed(2)}
                <ParamHint kind={block.kind} param="strengthModel" />
              </span>
              <input
                id={`cs-${block.id}-strengthModel`}
                name={`cs-${block.id}-strengthModel`}
                type="range"
                min={0}
                max={1.5}
                step={0.05}
                className="cs-well-range"
                value={strengthModel}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  onUpdateParam(block.id, 'strengthModel', v);
                  onUpdateParam(block.id, 'strengthClip', v);
                }}
              />
            </label>
          </div>
          {triggerWords.length > 0 && (
            <div className="cs-inline-note cs-mono">
              触发词：{triggerWords.join(', ')}
            </div>
          )}
          <div className="cs-ctrl-row">
            <label className="cs-well-check">
              <input
                id={`cs-${block.id}-autoInjectTriggers`}
                name={`cs-${block.id}-autoInjectTriggers`}
                type="checkbox"
                checked={autoInject}
                onChange={(e) => onUpdateParam(block.id, 'autoInjectTriggers', e.target.checked)}
              />
              <span>自动前置注入 LoRA 触发词</span>
            </label>
            {onOpenLoraDrawer && (
              <button
                type="button"
                className="cs-lora-block-search-btn"
                data-action="block-open-lora-drawer"
                onClick={() => onOpenLoraDrawer(effectiveArch)}
              >
                <UiIcon name="search" size={12} />
                多源搜 LoRA
              </button>
            )}
          </div>
        </div>
      );
    }

    case 'prompt_positive':
    case 'prompt_negative': {
      const isIllustriousMode = chainArch === 'illustrious' || block.arch === 'illustrious';
      const textVal = String(block.params.text ?? '');
      // Loaded recipes can store the subject and negative text outside the tag array.
      // Matching the compiler avoids losing that text when the first tag edit rewrites both fields.
      const storedTags = Array.isArray(block.params.tags) ? block.params.tags.map(String) : [];
      const rawTags = isIllustriousMode ? normalizeDanbooruTags(storedTags,textVal) : storedTags;

      const wizard = block.kind==='prompt_positive' && <>
        <button type="button" data-director-tab="camera" className="cs-toolbar-btn">构图导演板 · 机位罗盘</button>
        <PromptSlotBuilder arch={isIllustriousMode ? 'illustrious' : effectiveArch}
        text={isIllustriousMode ? rawTags.join(', ') : (textVal || rawTags.join(', '))}
        onApply={next=>isIllustriousMode
          ? onUpdateParam(block.id,'tags',next.split(/,\s*/).map(t=>t.trim()).filter(Boolean))
          : onUpdateParam(block.id,'text',next)}/></>;
      if (isIllustriousMode) {
        return (
          <>{wizard}<DanbooruTagEditor negative={block.kind==='prompt_negative'}
            inputId={`cs-${block.id}-tags`}
            tags={rawTags}
            autoFocus={shouldFocusPrompt}
            onAutoFocused={onPromptFocused}
            placeholder={
              block.kind === 'prompt_positive'
                ? '输入角色/场景 Danbooru 标签，逗号自动成签…'
                : '输入负向防崩标签…'
            }
            onChange={(nextTags) => onUpdateParam(block.id, 'tags', nextTags)}
          /></>
        );
      }

      return (
        <div className="cs-ctrl-stack">
          {wizard}
          <textarea
            ref={promptAreaRef}
            id={`cs-${block.id}-text`}
            name={`cs-${block.id}-text`}
            aria-label={block.kind === 'prompt_positive' ? '正向提示词' : '负向提示词'}
            rows={block.kind === 'prompt_positive' ? 3 : 2}
            className="cs-well-textarea"
            placeholder={
              block.kind === 'prompt_positive'
                ? '使用电影级自然语言描述光影、镜头焦段、主体材质与氛围…'
                : 'Krea 2 Turbo (cfg=1.0) 下负向词将通过 ConditioningZeroOut 零化'
            }
            value={textVal}
            onChange={(e) => onUpdateParam(block.id, 'text', e.target.value)}
          />
          {block.kind === 'prompt_negative' && <PromptSnippetShelf kind="negative" text={textVal}
            onReplace={next=>onUpdateParam(block.id,'text',next)}
            onInsert={(value,prefix)=>onUpdateParam(block.id,'text',(prefix?[value,textVal]:[textVal,value]).filter(Boolean).join(', '))}/>}
          {block.kind === 'prompt_negative' && effectiveArch === 'krea2' && (
            <div className="cs-inline-note">
              <UiIcon name="info" size={11} /> Krea 2 Turbo 锁定 cfg=1.0 时自动跳过负向引导以节省显存与算力
            </div>
          )}
        </div>
      );
    }

    case 'latent_canvas_size': {
      const width = Number(block.params.width ?? 1536);
      const height = Number(block.params.height ?? 864);
      const followTier = block.params.followHardwareTier !== false;
      return (
        <div className="cs-ctrl-row cs-ctrl-row--wrap">
          <label className="cs-ctrl-label cs-ctrl-label--compact">
            <span className="cs-ctrl-label-row">
              宽度 W
              <ParamHint kind={block.kind} param="width" />
            </span>
            <input
              id={`cs-${block.id}-width`}
              name={`cs-${block.id}-width`}
              type="number"
              step={64}
              min={512}
              max={2048}
              disabled={followTier}
              className="cs-well-input cs-mono"
              value={width}
              onChange={(e) => onUpdateParam(block.id, 'width', Number(e.target.value) || 1280)}
            />
          </label>
          <span className="cs-times-x">×</span>
          <label className="cs-ctrl-label cs-ctrl-label--compact">
            <span>高度 H</span>
            <input
              id={`cs-${block.id}-height`}
              name={`cs-${block.id}-height`}
              type="number"
              step={64}
              min={512}
              max={2048}
              disabled={followTier}
              className="cs-well-input cs-mono"
              value={height}
              onChange={(e) => onUpdateParam(block.id, 'height', Number(e.target.value) || 720)}
            />
          </label>
          <label className="cs-well-check">
            <input
              id={`cs-${block.id}-followHardwareTier`}
              name={`cs-${block.id}-followHardwareTier`}
              type="checkbox"
              checked={followTier}
              onChange={(e) => onUpdateParam(block.id, 'followHardwareTier', e.target.checked)}
            />
            <span>锁定跟随橙色安全档位</span>
          </label>
        </div>
      );
    }

    case 'sampler_single_pass': {
      const steps = Number(block.params.steps ?? (effectiveArch === 'illustrious' ? 24 : 12));
      const cfg = Number(block.params.cfg ?? (effectiveArch === 'illustrious' ? 5.5 : 1.0));
      const cfgUnlocked = block.params.cfgExpertUnlocked === true;
      const samplerName = String(block.params.samplerName ?? 'euler');
      const scheduler = String(block.params.scheduler ?? 'simple');
      const isKrea2 = effectiveArch === 'krea2';
      const stepsRecMin = isKrea2 ? 8 : 18;
      const stepsRecMax = isKrea2 ? 16 : 32;
      const stepsOutOfRange = steps < stepsRecMin || steps > stepsRecMax;
      const cfgRecMin = isKrea2 ? 1.0 : 4.5;
      const cfgRecMax = isKrea2 ? 1.0 : 7.5;
      const cfgOutOfRange = cfg < cfgRecMin || cfg > cfgRecMax;
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span className="cs-ctrl-label-row">
                步数 Steps
                <span className={`cs-range-hint ${stepsOutOfRange ? 'cs-range-hint--warn' : ''}`}>
                  推荐 {stepsRecMin}–{stepsRecMax}
                </span>
                <ParamHint kind={block.kind} param="steps" />
              </span>
              <input
                id={`cs-${block.id}-steps`}
                name={`cs-${block.id}-steps`}
                type="number"
                min={4}
                max={60}
                className={`cs-well-input cs-mono ${stepsOutOfRange ? 'cs-well-input--warn' : ''}`}
                value={steps}
                onChange={(e) => onUpdateParam(block.id, 'steps', Number(e.target.value) || 12)}
              />
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span className="cs-ctrl-label-row">
                CFG
                {isKrea2 && !cfgUnlocked && <UiIcon name="lock" size={10} />}
                <span className={`cs-range-hint ${cfgOutOfRange ? 'cs-range-hint--warn' : ''}`}>
                  {isKrea2 ? '推荐 1.0' : `推荐 ${cfgRecMin}–${cfgRecMax}`}
                </span>
                <ParamHint kind={block.kind} param="cfg" />
              </span>
              <input
                id={`cs-${block.id}-cfg`}
                name={`cs-${block.id}-cfg`}
                type="number"
                step={0.5}
                min={1}
                max={12}
                disabled={isKrea2 && !cfgUnlocked}
                className={`cs-well-input cs-mono ${cfgOutOfRange ? 'cs-well-input--warn' : ''}`}
                value={cfg}
                onChange={(e) => onUpdateParam(block.id, 'cfg', Number(e.target.value) || 1.0)}
              />
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span className="cs-ctrl-label-row">
                采样器
                <ParamHint kind={block.kind} param="samplerName" />
              </span>
              <select
                id={`cs-${block.id}-samplerName`}
                name={`cs-${block.id}-samplerName`}
                className="cs-well-select cs-mono"
                value={samplerName}
                onChange={(e) => onUpdateParam(block.id, 'samplerName', e.target.value)}
              >
                <option value="euler">euler</option>
                <option value="euler_ancestral">euler_ancestral</option>
                <option value="dpmpp_2m">dpmpp_2m</option>
                <option value="dpmpp_sde">dpmpp_sde</option>
              </select>
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span className="cs-ctrl-label-row">
                调度器
                <ParamHint kind={block.kind} param="scheduler" />
              </span>
              <select
                id={`cs-${block.id}-scheduler`}
                name={`cs-${block.id}-scheduler`}
                className="cs-well-select cs-mono"
                value={scheduler}
                onChange={(e) => onUpdateParam(block.id, 'scheduler', e.target.value)}
              >
                <option value="simple">simple</option>
                <option value="karras">karras</option>
                <option value="normal">normal</option>
                <option value="beta">beta</option>
              </select>
            </label>
          </div>
          {isKrea2 && (
            <label className="cs-well-check">
              <input
                id={`cs-${block.id}-cfgExpertUnlocked`}
                name={`cs-${block.id}-cfgExpertUnlocked`}
                type="checkbox"
                checked={cfgUnlocked}
                onChange={(e) => {
                  const checked = e.target.checked;
                  onUpdateParam(block.id, 'cfgExpertUnlocked', checked);
                  if (!checked) {
                    onUpdateParam(block.id, 'cfg', 1.0);
                  }
                }}
              />
              <span>手动解锁 CFG（生成速度约减半；大面积局部重绘时仍会拦截）</span>
            </label>
          )}
        </div>
      );
    }

    case 'sampler_second_pass_expert': {
      const steps = Number(block.params.steps ?? 8);
      const denoise = Number(block.params.denoise ?? 0.42);
      return (
        <div className="cs-ctrl-row cs-ctrl-row--wrap">
          <label className="cs-ctrl-label cs-ctrl-label--compact">
            <span>二遍步数</span>
            <input
              id={`cs-${block.id}-steps`}
              name={`cs-${block.id}-steps`}
              type="number"
              min={2}
              max={30}
              className="cs-well-input cs-mono"
              value={steps}
              onChange={(e) => onUpdateParam(block.id, 'steps', Number(e.target.value) || 8)}
            />
          </label>
          <label className="cs-ctrl-label cs-ctrl-label--compact">
            <span className="cs-ctrl-label-row">
              重绘幅度 {denoise.toFixed(2)}
              <ParamHint kind={block.kind} param="denoise" />
            </span>
            <input
              id={`cs-${block.id}-denoise`}
              name={`cs-${block.id}-denoise`}
              type="range"
              min={0.1}
              max={0.85}
              step={0.02}
              className="cs-well-range"
              value={denoise}
              onChange={(e) => onUpdateParam(block.id, 'denoise', Number(e.target.value))}
            />
          </label>
        </div>
      );
    }

    case 'vae_unified_codec':
      return (
        <div className="cs-vae-lock-strip">
          <span className="cs-vae-metric">
            <strong>VAEDecodeTiled</strong>
          </span>
          <span className="cs-vae-metric cs-mono">tile_size = {RX9070XT_LOCKED_VAE_TILE_SIZE}</span>
          <span className="cs-vae-metric cs-mono">overlap = {RX9070XT_LOCKED_VAE_OVERLAP}</span>
          <span className="cs-vae-note">已锁定安全分块，防止解码时显卡卡死</span>
        </div>
      );

    case 'image_load_inpaint_mask': {
      const maskKnown = block.params.maskAreaKnown === true;
      const ratio = Number(block.params.maskAreaRatio ?? 0);
      const pct = Math.round(ratio * 100);
      const maskPath = String(block.params.maskPath ?? '');
      const imagePath = String(block.params.imagePath ?? '');
      const fingerprint = String(block.params.maskFingerprint ?? '');
      const sourceForPaint = (imagePath || maskPath).trim();
      const hasSafeExt = /\.(png|jpe?g|webp|gif|avif)$/i.test(sourceForPaint);
      const sourceViewUrl = hasSafeExt
        ? resolveUrl(`comfy-scratch/api/media/view?type=input&filename=${encodeURIComponent(sourceForPaint)}`)
        : null;
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>参考图 (ComfyUI-Shared/input)</span>
              <input
                id={`cs-${block.id}-imagePath`}
                name={`cs-${block.id}-imagePath`}
                type="text"
                className="cs-well-input"
                placeholder="subject_ref.png"
                value={imagePath}
                onChange={(e) => {
                  onUpdateParam(block.id, 'imagePath', e.target.value);
                  onUpdateParam(block.id, 'maskAreaKnown', false);
                  onUpdateParam(block.id, 'maskFingerprint', '');
                }}
              />
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>遮罩 PNG (Alpha)</span>
              <input
                id={`cs-${block.id}-maskPath`}
                name={`cs-${block.id}-maskPath`}
                type="text"
                className="cs-well-input"
                placeholder="subject_mask.png"
                value={maskPath}
                onChange={(e) => {
                  onUpdateParam(block.id, 'maskPath', e.target.value);
                  onUpdateParam(block.id, 'maskAreaKnown', false);
                  onUpdateParam(block.id, 'maskFingerprint', '');
                }}
              />
            </label>
          </div>
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            {onOpenInpaintMaskModal && (
              <button
                type="button"
                className="cs-well-btn cs-well-btn--paint"
                data-action="open-inpaint-modal"
                onClick={() =>
                  onOpenInpaintMaskModal(
                    block.id,
                    sourceViewUrl,
                    sourceForPaint || 'inpaint_mask.png',
                  )
                }
              >
                <UiIcon name="brush" size={13} />
                <span>手绘涂抹重绘区域</span>
              </button>
            )}
            <label className="cs-well-btn cs-upload-trigger">
              <UiIcon name="upload" size={13} />
              <span>上传参考图 / 遮罩</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.currentTarget.value = '';
                  if (!f || !onUploadReferenceImage) return;
                  void readLocalFileAsBase64(f).then((dataBase64) => {
                    void onUploadReferenceImage(block.id, { name: f.name, dataBase64 });
                  });
                }}
              />
            </label>
          </div>
          <div
            className="cs-inline-note"
            title={fingerprint ? `遮罩校验指纹：${fingerprint}` : undefined}
          >
            {maskKnown
              ? ratio >= 0.25
                ? `大范围遮罩 (${pct}%) · Krea 2 下将锁定 CFG = 1.0 保障不爆显存`
                : `小范围遮罩 (${pct}%) · 可安全局部重绘`
              : '点击「手绘涂抹重绘区域」或提交生成时自动校验遮罩面积与安全参数'}
          </div>
        </div>
      );
    }

    case 'image_load_img2img': {
      const imagePath = String(block.params.imagePath ?? '');
      const imageFrozenPath = String(block.params.imageFrozenPath ?? '').trim();
      const denoise = Number(block.params.denoise ?? 0.62);
      const scaleToTierCanvas = block.params.scaleToTierCanvas !== false;
      const hasSafeImageExt = /\.(png|jpe?g|webp|gif|avif)$/i.test(imagePath.trim());
      const previewUrl =
        imageFrozenPath && hasSafeImageExt
          ? resolveUrl(`comfy-scratch/api/media/view?type=input&filename=${encodeURIComponent(imagePath.trim())}`)
          : null;
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>参考底图</span>
              <input
                id={`cs-${block.id}-img2img-path`}
                name={`cs-${block.id}-img2img-path`}
                type="text"
                className="cs-well-input cs-mono"
                placeholder="上传或填入参考图，如 sketch_ref.png"
                value={imagePath}
                onChange={(e) => {
                  onUpdateParam(block.id, 'imagePath', e.target.value);
                  onUpdateParam(block.id, 'imageFrozenPath', '');
                }}
              />
            </label>
            <label className="cs-well-btn cs-upload-trigger">
              <UiIcon name="upload" size={13} />
              <span>上传参考图</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.currentTarget.value = '';
                  if (!f || !onUploadReferenceImage) return;
                  void readLocalFileAsBase64(f).then((dataBase64) => {
                    void onUploadReferenceImage(block.id, { name: f.name, dataBase64 });
                  });
                }}
              />
            </label>
          </div>

          {imagePath.trim() && (
            <div className="cs-ref-preview-strip">
              {previewUrl && (
                <img
                  src={previewUrl}
                  alt="Img2Img 参考底图缩略图"
                  className="cs-ref-preview-thumb"
                  onError={(e) => {
                    (e.currentTarget as HTMLImageElement).style.display = 'none';
                  }}
                />
              )}
              <span className="cs-ref-preview-meta cs-mono">
                {imageFrozenPath
                  ? `✓ 底图已就绪：${imagePath}`
                  : `待导入：${imagePath}（请点右侧「上传参考图」）`}
              </span>
            </div>
          )}

          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>重绘幅度 ({denoise.toFixed(2)})</span>
              <input
                id={`cs-${block.id}-img2img-denoise`}
                type="range"
                min={0.1}
                max={1.0}
                step={0.02}
                value={denoise}
                onChange={(e) => onUpdateParam(block.id, 'denoise', Number(e.target.value))}
              />
            </label>
            <div className="cs-tier-inline-group">
              {[
                { val: 0.32, label: '0.32 微调' },
                { val: 0.62, label: '0.62 改画风' },
                { val: 0.82, label: '0.82 重塑' },
              ].map((preset) => (
                <button
                  key={preset.val}
                  type="button"
                  className={`cs-well-btn ${Math.abs(denoise - preset.val) < 0.03 ? 'cs-well-btn--active' : ''}`}
                  onClick={() => onUpdateParam(block.id, 'denoise', preset.val)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <label className="cs-well-check">
            <input
              type="checkbox"
              checked={scaleToTierCanvas}
              onChange={(e) => onUpdateParam(block.id, 'scaleToTierCanvas', e.target.checked)}
            />
            <span>自动对齐当前档位安全画幅（防超分溢出显存）</span>
          </label>
        </div>
      );
    }

    case 'controlnet_guidance': {
      const imagePath = String(block.params.imagePath ?? '');
      const imageFrozenPath = String(block.params.imageFrozenPath ?? '').trim();
      const preprocessor = String(block.params.preprocessor ?? 'canny_native');
      const controlNetName = String(
        block.params.controlNetName ??
          (chainArch === 'flux' ? 'flux1-controlnet-union-pro-2.0.safetensors' : chainArch === 'krea2'
            ? 'flux-krea-union-controlnet-fp8.safetensors'
            : 'controlnet-union-sdxl-promax.safetensors'),
      );
      const strength = Number(block.params.strength ?? 0.85);
      const endPercent = Number(block.params.endPercent ?? 0.85);
      const cnSuggestions = [
        ...new Set([
          ...(localModels?.controlnetModels ?? []),
          'controlnet-union-sdxl-promax.safetensors',
          'flux-krea-union-controlnet-fp8.safetensors',
          'flux1-controlnet-union-pro-2.0.safetensors',
        ]),
      ];
      const auxEnabled = installedCustomNodes?.some(
        (n) => n.nodeId === 'comfyui_controlnet_aux' && n.state === 'installed_enabled',
      );
      const needsAux =
        preprocessor === 'openpose_dw' ||
        preprocessor === 'depth_anything_v2' ||
        preprocessor === 'lineart_anime';
      const hasSafeImageExt = /\.(png|jpe?g|webp|gif|avif)$/i.test(imagePath.trim());
      const previewUrl =
        imageFrozenPath && hasSafeImageExt
          ? resolveUrl(`comfy-scratch/api/media/view?type=input&filename=${encodeURIComponent(imagePath.trim())}`)
          : null;

      return (
        <div className="cs-ctrl-stack">
          <button type="button" data-director-tab="pose" className="cs-toolbar-btn">构图导演板 · OpenPose 摆姿</button>
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>控图参考图（线稿 / 姿态 / 构图）</span>
              <input
                id={`cs-${block.id}-cn-img`}
                type="text"
                className="cs-well-input cs-mono"
                placeholder="pose_or_sketch.png"
                value={imagePath}
                onChange={(e) => {
                  onUpdateParam(block.id, 'imagePath', e.target.value);
                  onUpdateParam(block.id, 'imageFrozenPath', '');
                }}
              />
            </label>
            <label className="cs-well-btn cs-upload-trigger">
              <UiIcon name="upload" size={13} />
              <span>上传控图</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.currentTarget.value = '';
                  if (!f || !onUploadReferenceImage) return;
                  void readLocalFileAsBase64(f).then((dataBase64) => {
                    void onUploadReferenceImage(block.id, { name: f.name, dataBase64 });
                  });
                }}
              />
            </label>
          </div>

          {imagePath.trim() && (
            <div className="cs-ref-preview-strip">
              {previewUrl && (
                <img
                  src={previewUrl}
                  alt="ControlNet 控图缩略图"
                  className="cs-ref-preview-thumb"
                  onError={(e) => {
                    (e.currentTarget as HTMLImageElement).style.display = 'none';
                  }}
                />
              )}
              <span className="cs-ref-preview-meta cs-mono">
                {imageFrozenPath
                  ? `✓ 控制源已就绪：${imagePath}`
                  : `待导入：${imagePath}（请点右侧「上传控图」）`}
              </span>
            </div>
          )}

          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>特征提取方式</span>
              <select
                id={`cs-${block.id}-cn-prep`}
                className="cs-well-select"
                value={preprocessor}
                onChange={(e) => onUpdateParam(block.id, 'preprocessor', e.target.value)}
              >
                <option value="canny_native">Canny 边缘线稿（内置免装插件）</option>
                <option value="none">原图直传（已有现成骨骼图/线稿）</option>
                <option value="openpose_dw">
                  DW 全身+手部姿态 {auxEnabled ? '(已就绪)' : '(需装扩展)'}
                </option>
                <option value="depth_anything_v2">
                  Depth V2 空间景深 {auxEnabled ? '(已就绪)' : '(需装扩展)'}
                </option>
                <option value="lineart_anime">
                  动漫精细线稿 {auxEnabled ? '(已就绪)' : '(需装扩展)'}
                </option>
              </select>
            </label>
            {needsAux && !auxEnabled && onOpenCustomNodesDrawer && (
              <button
                type="button"
                className="cs-well-btn cs-well-btn--active"
                onClick={() => onOpenCustomNodesDrawer()}
              >
                <UiIcon name="puzzle" size={13} />
                <span>安装 controlnet_aux</span>
              </button>
            )}
          </div>

          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span className="cs-friendly-model-row">
                <span>控图权重模型</span>
                <span className="cs-friendly-model-chip">
                  {formatFriendlyModelLabel(controlNetName)}
                </span>
              </span>
              <input
                id={`cs-${block.id}-cn-model`}
                type="text"
                list={`cs-cn-models-${block.id}`}
                className="cs-well-input cs-mono"
                value={controlNetName}
                onChange={(e) => onUpdateParam(block.id, 'controlNetName', e.target.value)}
              />
              <datalist id={`cs-cn-models-${block.id}`}>
                {cnSuggestions.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </label>
            {onOpenEnvModelsDrawer && (
              <button
                type="button"
                className="cs-well-btn"
                onClick={() => onOpenEnvModelsDrawer('controlnet_models')}
              >
                <UiIcon name="download" size={13} />
                <span>下载权重</span>
              </button>
            )}
          </div>

          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span>控图强度 ({strength.toFixed(2)})</span>
              <input
                type="range"
                min={0.1}
                max={1.5}
                step={0.05}
                value={strength}
                onChange={(e) => onUpdateParam(block.id, 'strength', Number(e.target.value))}
              />
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span>介入步长 ({Math.round(endPercent * 100)}%)</span>
              <input
                type="range"
                min={0.25}
                max={1.0}
                step={0.05}
                value={endPercent}
                onChange={(e) => onUpdateParam(block.id, 'endPercent', Number(e.target.value))}
              />
            </label>
          </div>
        </div>
      );
    }

    case 'detailer_face_refine': {
      const engineMode = String(block.params.engineMode ?? 'zero_sampler_enhance');
      const focusPreset = String(block.params.focusPreset ?? 'portrait_upper_center');
      const featherPx = Number(block.params.featherPx ?? 24);
      const denoise = Number(block.params.denoise ?? 0.35);
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>精修方式</span>
              <select
                id={`cs-${block.id}-detailer-mode`}
                className="cs-well-select"
                value={engineMode}
                onChange={(e) => onUpdateParam(block.id, 'engineMode', e.target.value)}
              >
                <option value="zero_sampler_enhance">快速高清锐化（推荐 · 稳速不卡顿）</option>
                <option value="native_crop_512">局部重绘精修（仅 1080p 高档）</option>
                <option value="impact_pack_yolo">多人脸检测重绘（高档 · 需扩展）</option>
              </select>
            </label>
          </div>

          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>焦点区域</span>
              <select
                id={`cs-${block.id}-detailer-focus`}
                className="cs-well-select"
                value={focusPreset}
                onChange={(e) => onUpdateParam(block.id, 'focusPreset', e.target.value)}
              >
                <option value="portrait_upper_center">人像面部 / 上半身居中</option>
                <option value="center_square">画面正中央主体</option>
                <option value="custom_box">自定义比例区域</option>
              </select>
            </label>
            <label className="cs-ctrl-label cs-ctrl-label--compact">
              <span>边缘羽化 ({featherPx}px)</span>
              <input
                type="number"
                min={4}
                max={96}
                className="cs-well-input cs-mono"
                value={featherPx}
                onChange={(e) => onUpdateParam(block.id, 'featherPx', Number(e.target.value) || 24)}
              />
            </label>
            {engineMode !== 'zero_sampler_enhance' && (
              <label className="cs-ctrl-label cs-ctrl-label--compact">
                <span>重绘幅度 ({denoise.toFixed(2)})</span>
                <input
                  type="number"
                  min={0.15}
                  max={0.65}
                  step={0.05}
                  className="cs-well-input cs-mono"
                  value={denoise}
                  onChange={(e) => onUpdateParam(block.id, 'denoise', Number(e.target.value) || 0.35)}
                />
              </label>
            )}
          </div>

          <div className="cs-inline-note">
            {engineMode === 'zero_sampler_enhance'
              ? '✓ 焦点区域 4x 超分后自然羽化融合，保底档与中档均可流畅直出'
              : currentTier === 'high_1080p'
                ? '已启用分块安全解码，局部重绘耗时较长，建议空闲时运行'
                : '当前档位不支持二遍重绘，请切换为「快速高清锐化」或切至高档 1080p'}
          </div>
        </div>
      );
    }

    case 'image_pixel_upscale': {
      const rawMode = String(block.params.mode ?? 'scale_by');
      const mode = rawMode === 'esrgan_model' ? 'upscale_model' : rawMode;
      const scaleBy = Number(block.params.scaleBy ?? 1.5);
      const upscaleModelName = String(
        block.params.upscaleModelName ??
          (effectiveArch === 'illustrious' ? '4x-AnimeSharp.safetensors' : '4x-UltraSharp.safetensors'),
      );
      const upscaleSuggestions = [
        ...new Set([
          ...(localModels?.upscaleModels ?? []),
          '4x-UltraSharp.safetensors',
          '4x-AnimeSharp.safetensors',
        ]),
      ];
      return (
        <div className="cs-ctrl-stack">
          <div className="cs-ctrl-row cs-ctrl-row--wrap">
            <label className="cs-ctrl-label cs-ctrl-label--grow">
              <span>放大方式</span>
              <select
                id={`cs-${block.id}-mode`}
                name={`cs-${block.id}-mode`}
                className="cs-well-select"
                value={mode}
                onChange={(e) => onUpdateParam(block.id, 'mode', e.target.value)}
              >
                <option value="scale_by">纯像素插值 (ImageScaleBy)</option>
                <option value="upscale_model">纯超分模型 (ESRGAN / UltraSharp)</option>
              </select>
            </label>
            {mode === 'scale_by' && (
              <label className="cs-ctrl-label cs-ctrl-label--compact">
                <span>倍率</span>
                <select
                  id={`cs-${block.id}-scaleBy`}
                  name={`cs-${block.id}-scaleBy`}
                  className="cs-well-select cs-mono"
                  value={String(scaleBy)}
                  onChange={(e) => onUpdateParam(block.id, 'scaleBy', Number(e.target.value))}
                >
                  <option value="1.25">1.25x</option>
                  <option value="1.5">1.5x</option>
                  <option value="2">2.0x</option>
                </select>
              </label>
            )}
          </div>
          {mode === 'upscale_model' && (
            <label className="cs-ctrl-label cs-ctrl-label--full">
              <span>超分模型 (.safetensors)</span>
              <input
                id={`cs-${block.id}-upscaleModelName`}
                name={`cs-${block.id}-upscaleModelName`}
                type="text"
                list={`cs-upscale-list-${block.id}`}
                className="cs-well-input cs-mono"
                value={upscaleModelName}
                onChange={(e) => onUpdateParam(block.id, 'upscaleModelName', e.target.value)}
              />
              <datalist id={`cs-upscale-list-${block.id}`}>
                {upscaleSuggestions.map((item) => (
                  <option key={item} value={item} />
                ))}
              </datalist>
            </label>
          )}
        </div>
      );
    }

    case 'image_output_stage': {
      const prefix = String(block.params.filenamePrefix ?? 'ComfyScratch');
      const autoPurge = block.params.autoPurgeAfterSave !== false;
      return (
        <div className="cs-ctrl-row cs-ctrl-row--wrap">
          <label className="cs-ctrl-label cs-ctrl-label--grow">
            <span>输出文件前缀 (ComfyUI-Shared/output)</span>
            <input
              id={`cs-${block.id}-filenamePrefix`}
              name={`cs-${block.id}-filenamePrefix`}
              type="text"
              className="cs-well-input cs-mono"
              value={prefix}
              onChange={(e) => onUpdateParam(block.id, 'filenamePrefix', e.target.value)}
            />
          </label>
          <label className="cs-well-check">
            <input
              id={`cs-${block.id}-autoPurgeAfterSave`}
              name={`cs-${block.id}-autoPurgeAfterSave`}
              type="checkbox"
              checked={autoPurge}
              onChange={(e) => onUpdateParam(block.id, 'autoPurgeAfterSave', e.target.checked)}
            />
            <span>完成后自动释放显存</span>
          </label>
          {([['guidedCleanBackdrop','引导净底'], ['exportCleanCutout','同步透明抠图'],
            ['exportMangaScreentone','同步黑白网点']] as const).map(([key,label]) =>
            <label className="cs-well-check" key={key}>
              <input type="checkbox" checked={block.params[key] === true}
                onChange={e => onUpdateParam(block.id,key,e.target.checked)}/>{label}
            </label>)}
          {block.params.exportMangaScreentone === true && <label className="cs-well-check cs-mono">
            网线 {Number(block.params.screentoneLpi ?? 45)} LPI
            <input type="range" min={25} max={90} value={Number(block.params.screentoneLpi ?? 45)}
              onChange={e=>onUpdateParam(block.id,'screentoneLpi',e.target.valueAsNumber)}/>
          </label>}
        </div>
      );
    }

    default:
      return null;
  }
}
