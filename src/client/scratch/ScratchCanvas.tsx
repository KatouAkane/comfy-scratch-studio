import { createPortal } from 'react-dom';
import { PromptLibrary } from './PromptSnippetShelf.js';
import { MacroPackForm } from './MacroBlockControls.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BLOCK_CATALOG,
  SCRATCH_SVG_GEOMETRY,
  inferWorkspaceChainArch,
  type BlockKind,
  type BlockModuleCategory,
  type CompileDiagnostic,
  type HardwareTierId,
  type ScratchBlockNode,
} from '../../shared/index.js';
import {
  createBlockFromCatalog,
  getActiveChainIds,
  isWorkspaceSmartCompact,
  validatePortBind,
  validateStackInsert,
  type StudioStore,
  type StudioStoreSnapshot,
} from '../store/index.js';
import type { PaletteTileSpec } from './BlockPalette.js';
import { ScratchBlockCard, type SocketHoverFeedback } from './ScratchBlockCard.js';
import { ChainGhostSlots, useLearningMode } from './LearningMode.js';
import { computeChainGhostSuggestions } from './learning-copy.js';
import { SlotGlyphIcon, categoryToGlyphType } from './SlotGlyphIcon.js';
import { UiIcon } from './UiIcons.js';
import { formatDiagnosticForUi, stripEmoji } from './display-copy.js';

export type ActiveDragPayload =
  | {
      readonly source: 'palette';
      readonly tile: PaletteTileSpec;
      readonly virtualBlock: ScratchBlockNode;
    }
  | {
      readonly source: 'block';
      readonly block: ScratchBlockNode;
    };

export interface DragSessionState {
  readonly payload: ActiveDragPayload;
  readonly startX: number;
  readonly startY: number;
  readonly pointerX: number;
  readonly pointerY: number;
  readonly active: boolean;
}

export type HoverDropTarget =
  | {
      readonly kind: 'stack';
      readonly afterBlockId: string;
      readonly compatible: boolean;
      readonly ruleCode?: 'E_SLOT_TYPE_MISMATCH' | 'E_ARCH_SLOT_MISMATCH';
      readonly reasonZh?: string;
    }
  | {
      readonly kind: 'socket';
      readonly targetBlockId: string;
      readonly targetPortId: string;
      readonly compatible: boolean;
      readonly ruleCode?: 'E_SLOT_TYPE_MISMATCH' | 'E_ARCH_SLOT_MISMATCH';
      readonly reasonZh?: string;
    };

export interface ScratchCanvasProps {
  readonly toolbarHost?: HTMLElement | null;
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
  readonly externalDrag: DragSessionState | null;
  readonly onUpdateExternalDrag: (next: DragSessionState | null) => void;
  readonly onStartBlockDrag: (block: ScratchBlockNode, event: React.PointerEvent) => void;
  readonly onOpenCommandPalette?: () => void;
  readonly onSwitchToSimpleMode?: () => void;
  readonly onOpenPaletteCompact?: () => void;
  readonly onCanvasAction?: (action: 'expand' | 'unfold' | 'edit' | 'palette') => void;
  readonly onOpenGuidedTutorial?: () => void;
}

/** Canonical top-to-bottom pipeline order used to place ghost-slot one-click inserts. */
const CANONICAL_CHAIN_RANK: Readonly<Record<BlockKind, number>> = {
  hat_workflow_entry: 0,
  macro_custom_group: 2,
  macro_quick_preset: 1,
  model_flux_loader: 2,
  reference_character_lock: 3,
  regional_multi_subject: 6,
  image_instruction_edit: 7,
  video_motion_i2v: 11,
  model_krea2_loader: 2,
  model_illustrious_loader: 2,
  lora_stack_item: 3,
  prompt_positive: 4,
  prompt_negative: 5,
  controlnet_guidance: 6,
  latent_canvas_size: 7,
  image_load_img2img: 7,
  image_load_inpaint_mask: 8,
  sampler_single_pass: 9,
  sampler_second_pass_expert: 10,
  vae_unified_codec: 11,
  detailer_face_refine: 12,
  image_pixel_upscale: 13,
  image_output_stage: 14,
};

function rectDistance(rect: DOMRect, x: number, y: number): number {
  const dx = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
  const dy = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
  return Math.hypot(dx, dy);
}

function getCategorySwatch(category: BlockModuleCategory): string {
  switch (category) {
    case 'preset_hat':
      return 'var(--cs-mod-hat-fill)';
    case 'model':
      return 'var(--cs-mod-model-fill)';
    case 'lora':
      return 'var(--cs-mod-lora-fill)';
    case 'conditioning':
      return 'var(--cs-mod-cond-fill)';
    case 'sampler':
      return 'var(--cs-mod-sampler-fill)';
    case 'vae':
      return 'var(--cs-mod-vae-fill)';
    case 'image_io':
      return 'var(--cs-mod-image-fill)';
  }
}

export function ScratchCanvas({
  store,
  snapshot,
  externalDrag,
  onUpdateExternalDrag,
  onStartBlockDrag,
  onOpenCommandPalette,
  onSwitchToSimpleMode,
  onOpenPaletteCompact,
  onCanvasAction,
  onOpenGuidedTutorial,
  toolbarHost,
}: ScratchCanvasProps): React.ReactElement {
  const canvasSurfaceRef = useRef<HTMLDivElement | null>(null);
  const [hoverTarget, setHoverTarget] = useState<HoverDropTarget | null>(null);
  // Default collapsed for WARN/INFO so canvas stays tall; BLOCK errors always auto-expand
  const [inspectorOpen, setInspectorOpen] = useState(false);
  // Default 'focus' in browser folds plumbing blocks into ~30px rows (6-8 blocks/screen); SSR keeps expanded
  const [foldMode, setFoldMode] = useState<'focus' | 'expanded' | 'collapsed'>(() =>
    typeof window === 'undefined' ? 'expanded' : 'focus',
  );
  // The "all clear" row only appears after an explicit click, so the footer stays one line by default
  const [inspectorTouched, setInspectorTouched] = useState(false);

  const { workspace, compiled, rejectedFeedback, zoom } = snapshot;
  const chainIds = useMemo(() => getActiveChainIds(workspace), [workspace]);
  const chainArch = useMemo(() => inferWorkspaceChainArch(workspace), [workspace]);
  const isSmartCompact = useMemo(() => isWorkspaceSmartCompact(workspace), [workspace]);
  const learningMode = useLearningMode();
  const ghostSuggestions = useMemo(
    () =>
      learningMode
        ? computeChainGhostSuggestions(
            chainIds
              .map((id) => workspace.blocks[id]?.kind)
              .filter((kind): kind is BlockKind => Boolean(kind)),
            chainArch,
          )
        : [],
    [learningMode, chainIds, workspace, chainArch],
  );

  const diagnosticsByBlock = useMemo(() => {
    const map = new Map<string, CompileDiagnostic[]>();
    for (const diag of compiled.diagnostics) {
      const targetKey = diag.blockId ?? workspace.rootHatId;
      const list = map.get(targetKey) ?? [];
      list.push(diag);
      map.set(targetKey, list);
    }
    return map;
  }, [compiled.diagnostics, workspace.rootHatId]);

  // Global pointer tracking for magnetic snap proximity (<= 24px) & drop resolution
  useEffect(() => {
    if (!externalDrag) {
      setHoverTarget(null);
      return undefined;
    }

    const movingBlock =
      externalDrag.payload.source === 'block'
        ? externalDrag.payload.block
        : externalDrag.payload.virtualBlock;

    const findNearestTarget = (x: number, y: number): HoverDropTarget | null => {
      const container = canvasSurfaceRef.current;
      if (!container) return null;

      // 1. Prioritize typed input sockets within snapDistancePx (24px)
      const socketEls = container.querySelectorAll<HTMLElement>('[data-drop-zone="socket"]');
      let bestSocket: { el: HTMLElement; dist: number } | null = null;
      for (const el of socketEls) {
        const dist = rectDistance(el.getBoundingClientRect(), x, y);
        if (dist <= SCRATCH_SVG_GEOMETRY.snapDistancePx && (!bestSocket || dist < bestSocket.dist)) {
          bestSocket = { el, dist };
        }
      }
      if (bestSocket) {
        const targetBlockId = bestSocket.el.dataset.targetBlockId ?? '';
        const targetPortId = bestSocket.el.dataset.targetPortId ?? '';
        if (targetBlockId && targetPortId) {
          const check = validatePortBind(workspace, movingBlock, targetBlockId, targetPortId);
          return {
            kind: 'socket',
            targetBlockId,
            targetPortId,
            compatible: check.compatible,
            ...(check.ruleCode ? { ruleCode: check.ruleCode } : {}),
            ...(check.reasonZh ? { reasonZh: check.reasonZh } : {}),
          };
        }
      }

      // 2. Otherwise inspect vertical stack notch drop zones within snapDistancePx (24px)
      const stackEls = container.querySelectorAll<HTMLElement>('[data-drop-zone="stack"]');
      let bestStack: { el: HTMLElement; dist: number } | null = null;
      for (const el of stackEls) {
        const dist = rectDistance(el.getBoundingClientRect(), x, y);
        if (dist <= SCRATCH_SVG_GEOMETRY.snapDistancePx && (!bestStack || dist < bestStack.dist)) {
          bestStack = { el, dist };
        }
      }
      if (bestStack) {
        const afterBlockId = bestStack.el.dataset.afterBlockId ?? '';
        if (afterBlockId) {
          const check = validateStackInsert(workspace, movingBlock, afterBlockId);
          return {
            kind: 'stack',
            afterBlockId,
            compatible: check.compatible,
            ...(check.ruleCode ? { ruleCode: check.ruleCode } : {}),
            ...(check.reasonZh ? { reasonZh: check.reasonZh } : {}),
          };
        }
      }

      return null;
    };

    const handleMove = (e: PointerEvent) => {
      const movedEnough =
        externalDrag.active || Math.hypot(e.clientX - externalDrag.startX, e.clientY - externalDrag.startY) >= 5;
      if (movedEnough) {
        onUpdateExternalDrag({
          ...externalDrag,
          pointerX: e.clientX,
          pointerY: e.clientY,
          active: true,
        });
        setHoverTarget(findNearestTarget(e.clientX, e.clientY));
      }
    };

    const handleUp = (e: PointerEvent) => {
      if (externalDrag.active) {
        const target = findNearestTarget(e.clientX, e.clientY);
        if (target) {
          if (target.kind === 'socket') {
            if (!target.compatible) {
              store.triggerRejectFeedback({
                targetBlockId: target.targetBlockId,
                targetPortId: target.targetPortId,
                ...(externalDrag.payload.source === 'block'
                  ? { shakingBlockId: externalDrag.payload.block.id }
                  : {}),
                check: {
                  compatible: false,
                  ...(target.ruleCode ? { ruleCode: target.ruleCode } : {}),
                  ...(target.reasonZh ? { reasonZh: target.reasonZh } : {}),
                },
              });
            } else if (externalDrag.payload.source === 'block') {
              store.bindPort(
                externalDrag.payload.block.id,
                target.targetBlockId,
                target.targetPortId,
              );
            } else {
              // Materialize palette block into detached bench and wire into socket
              const { tile } = externalDrag.payload;
              const newId = store.addDetachedBlock(tile.kind, {
                arch: tile.arch,
                ...(tile.params ? { params: tile.params } : {}),
              });
              store.bindPort(newId, target.targetBlockId, target.targetPortId);
              onCanvasAction?.('palette');
            }
          } else {
            // Stack drop
            if (!target.compatible) {
              store.triggerRejectFeedback({
                targetBlockId: target.afterBlockId,
                ...(externalDrag.payload.source === 'block'
                  ? { shakingBlockId: externalDrag.payload.block.id }
                  : {}),
                check: {
                  compatible: false,
                  ...(target.ruleCode ? { ruleCode: target.ruleCode } : {}),
                  ...(target.reasonZh ? { reasonZh: target.reasonZh } : {}),
                },
              });
            } else if (externalDrag.payload.source === 'block') {
              store.moveBlockAfter(externalDrag.payload.block.id, target.afterBlockId);
            } else {
              const { tile } = externalDrag.payload;
              store.addBlockAfter(tile.kind, target.afterBlockId, {
                arch: tile.arch,
                ...(tile.params ? { params: tile.params } : {}),
              });
              onCanvasAction?.('palette');
            }
          }
        }
      }
      setHoverTarget(null);
      onUpdateExternalDrag(null);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
    };
  }, [externalDrag, onUpdateExternalDrag, store, workspace, onCanvasAction]);

  const socketHover: SocketHoverFeedback | null =
    hoverTarget?.kind === 'socket'
      ? {
          targetBlockId: hoverTarget.targetBlockId,
          targetPortId: hoverTarget.targetPortId,
          compatible: hoverTarget.compatible,
          ...(hoverTarget.reasonZh ? { reasonZh: hoverTarget.reasonZh } : {}),
        }
      : null;

  const blockDiagnosticsCount = compiled.diagnostics.filter((d) => d.severity === 'BLOCK').length;
  const warnDiagnosticsCount = compiled.diagnostics.filter((d) => d.severity === 'WARN').length;
  const compiledNodeCount = compiled.comfyPrompt ? Object.keys(compiled.comfyPrompt).length : 0;

  const handleQuickSnapDetached = (blockId: string) => {
    // Snap before terminal output_stage if possible, else at end of stack
    const lastNonTerminalId =
      [...chainIds]
        .reverse()
        .find((id) => {
          const n = workspace.blocks[id];
          return n && BLOCK_CATALOG[n.kind].hasBottomTab;
        }) ?? workspace.rootHatId;
    store.moveBlockAfter(blockId, lastNonTerminalId);
  };

  const handleGhostAdd = (kind: BlockKind) => {
    // Insert at the canonical pipeline position (after the last block that should precede it)
    const targetRank = CANONICAL_CHAIN_RANK[kind];
    const afterId =
      [...chainIds].reverse().find((id) => {
        const n = workspace.blocks[id];
        return n && BLOCK_CATALOG[n.kind].hasBottomTab && CANONICAL_CHAIN_RANK[n.kind] < targetRank;
      }) ?? workspace.rootHatId;
    const defaultArch = BLOCK_CATALOG[kind].defaultArch;
    store.addBlockAfter(kind, afterId, {
      arch: defaultArch !== 'universal' ? defaultArch : chainArch,
    });
  };

  const tools = (
    <details className="cs-canvas-tools" onKeyDown={e => {
      if (e.key === 'Escape') {
        e.currentTarget.open = false;
        e.currentTarget.querySelector('summary')?.focus();
        e.stopPropagation();
      }
    }}>
      <summary className="cs-toolbar-btn">画布工具</summary>
      <div className="cs-canvas-toolbar">
        <div className="cs-canvas-meta">
          <span className="cs-canvas-stat">主链 {chainIds.length} 块积木</span>
          <span className="cs-canvas-sep">·</span>
          <span className="cs-canvas-stat">
            {compiled.ok ? `已编译 ${compiledNodeCount} 节点` : `${blockDiagnosticsCount} 项红线阻断`}
          </span>
          {warnDiagnosticsCount > 0 && (
            <>
              <span className="cs-canvas-sep">·</span>
              <span className="cs-canvas-stat cs-canvas-stat--warn">
                <UiIcon name="alert" size={11} />
                {warnDiagnosticsCount} 项提示
              </span>
            </>
          )}
        </div>

        <div className="cs-canvas-controls">
          {onSwitchToSimpleMode && (
            <button
              type="button"
              className="cs-toolbar-btn"
              data-action="switch-to-simple-mode"
              title="切换回三步简易出图模式"
              onClick={onSwitchToSimpleMode}
            >
              <span>← 简易模式</span>
            </button>
          )}
          {onOpenPaletteCompact && (
            <button
              type="button"
              className="cs-toolbar-btn cs-palette-toggle-btn"
              data-action="toggle-palette-compact"
              title="打开左侧积木箱滑出抽屉"
              onClick={event => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                onOpenPaletteCompact();
              }}
            >
              <UiIcon name="puzzle" size={12} />
              <span>积木箱</span>
            </button>
          )}
          <button
            type="button"
            className={`cs-toolbar-btn ${learningMode ? 'cs-toolbar-btn--active' : ''}`}
            data-action="toggle-learning-mode-toolbar"
            aria-pressed={learningMode}
            title="开启/关闭积木大白话讲解、? 小百科与缺块虚影提示"
            onClick={() => store.toggleLearningMode()}
          >
            <UiIcon name="graduation" size={12} />
            <span>{learningMode ? '讲解已开' : '积木讲解'}</span>
          </button>
          {onOpenGuidedTutorial && (
            <button
              type="button"
              className="cs-toolbar-btn"
              data-action="open-guided-tutorial"
              title="打开 5 步互动教学与 5 关实战积木练习"
              onClick={onOpenGuidedTutorial}
            >
              <UiIcon name="sparkle" size={12} />
              <span>教学</span>
            </button>
          )}
          <button
            type="button"
            className="cs-toolbar-btn"
            data-action="open-workflow-doctor"
            title="导入外部 ComfyUI .png 成图或 .json 工作流并体检防崩红线"
            onClick={() => store.openWorkflowDoctorDrawer()}
          >
            <UiIcon name="upload" size={12} />
            <span>导入工作流</span>
          </button>
          <button
            type="button"
            className={`cs-toolbar-btn ${foldMode === 'expanded' ? 'cs-toolbar-btn--active' : ''}`}
            data-action="canvas-fold-toggle"
            title={foldMode === 'expanded' ? '全部折叠为单行摘要' : '全部展开所有积木'}
            onClick={() => {
              const expanding = foldMode !== 'expanded';
              const folded = canvasSurfaceRef.current?.querySelectorAll<HTMLElement>('[data-block-collapsed="true"]');
              setFoldMode(expanding ? 'expanded' : 'collapsed');
              if (expanding && Array.from(folded ?? []).some(row => {
                const block = workspace.blocks[row.dataset.blockId ?? ''];
                return block && !block.collapsed;
              })) onCanvasAction?.('unfold');
            }}
          >
            <UiIcon name={foldMode === 'expanded' ? 'compress' : 'expand'} size={12} />
            <span>{foldMode === 'expanded' ? '全部折叠' : '全部展开'}</span>
          </button>
          <button
            type="button"
            data-action="toggle-smart-compact"
            aria-pressed={isSmartCompact}
            className={`cs-toolbar-btn ${isSmartCompact ? 'cs-toolbar-btn--active' : ''}`}
            title={
              isSmartCompact
                ? '展开主链全部积木详情面板'
                : '隐藏低频积木，聚焦提示词与风格调整'
            }
            onClick={() => { store.toggleSmartCompactView(); onCanvasAction?.('expand'); }}
          >
            <UiIcon name={isSmartCompact ? 'expand' : 'compress'} size={12} />
            <span>{isSmartCompact ? '展开全部' : '隐藏细节'}</span>
          </button>
          <button
            type="button"
            className="cs-toolbar-btn cs-toolbar-btn--icon"
            disabled={snapshot.pastCount === 0}
            title={snapshot.lastUndoLabelZh ? `撤销：${snapshot.lastUndoLabelZh}（Ctrl+Z）` : '暂无可撤销的操作'}
            aria-label="撤销"
            onClick={() => store.undo()}
          >
            <UiIcon name="undo" size={13} />
            {snapshot.pastCount > 0 && <span className="cs-toolbar-count">{snapshot.pastCount}</span>}
          </button>
          <button
            type="button"
            className="cs-toolbar-btn cs-toolbar-btn--icon"
            disabled={snapshot.futureCount === 0}
            title={snapshot.lastRedoLabelZh ? `重做：${snapshot.lastRedoLabelZh}（Ctrl+Y）` : '暂无可重做的操作'}
            aria-label="重做"
            onClick={() => store.redo()}
          >
            <UiIcon name="redo" size={13} />
          </button>
          <div className="cs-zoom-group" aria-label="画布缩放">
            <button
              type="button"
              className="cs-zoom-btn"
              title="缩小"
              aria-label="缩小画布"
              disabled={zoom <= SCRATCH_SVG_GEOMETRY.minScale}
              onClick={() => store.setZoom(zoom - 0.1)}
            >
              <UiIcon name="minus" size={12} />
            </button>
            <button
              type="button"
              className="cs-zoom-val cs-mono"
              title="重置为 100%"
              onClick={() => store.setZoom(1)}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              className="cs-zoom-btn"
              title="放大"
              aria-label="放大画布"
              disabled={zoom >= SCRATCH_SVG_GEOMETRY.maxScale}
              onClick={() => store.setZoom(zoom + 0.1)}
            >
              <UiIcon name="plus" size={12} />
            </button>
          </div>
        </div>
      <MacroPackForm store={store} blocks={chainIds.map(id=>workspace.blocks[id]!)}/>
      </div>
    </details>
  );

  return (
    <PromptLibrary store={store}>
    <div className="cs-canvas-shell">
      {toolbarHost ? createPortal(tools, toolbarHost) : tools}
      {/* Dot-Grid Interactive Workspace Surface */}
      <div
        ref={canvasSurfaceRef}
        className={`cs-canvas-surface ${externalDrag?.active ? 'cs-canvas-surface--dragging' : ''}`}
      >
        <div
          className="cs-canvas-zoom-stage"
          style={{
            transform: `scale(${zoom})`,
            transformOrigin: 'top left',
            width: `${(100 / zoom).toFixed(2)}%`,
          }}
        >
          {/* Empty-state 3 local-thumbnail starter cards (only when chain has no body blocks) */}
          {chainIds.length <= 1 && (
            <section className="cs-empty-starters" data-empty-starters="true" aria-label="快速起步引导">
              <div className="cs-empty-starters-head">
                <strong>从这 3 张起步卡开始</strong>
                <span>选一张即刻拼好防崩积木链，也可以从左侧积木箱自由拖拽</span>
              </div>
              <div className="cs-empty-starters-grid">
                <button
                  type="button"
                  className="cs-starter-card"
                  onClick={() => store.applyQuickPreset('break_dimension_cinema_lighting')}
                >
                  <svg className="cs-starter-thumb" viewBox="0 0 120 64" aria-hidden="true">
                    <rect width="120" height="64" rx="6" fill="oklch(0.28 0.05 245)" />
                    <circle cx="88" cy="22" r="14" fill="oklch(0.75 0.12 65)" opacity="0.85" />
                    <path d="M0 50 L36 30 L68 44 L96 26 L120 42 L120 64 L0 64 Z" fill="oklch(0.42 0.07 240)" />
                  </svg>
                  <strong>打破次元壁 · 电影实拍</strong>
                  <span>Krea 2 自然语言写实光影，默认锁定 CFG 1.0</span>
                </button>
                <button
                  type="button"
                  className="cs-starter-card"
                  onClick={() => store.applyQuickPreset('delicate_brush_anime_wallpaper')}
                >
                  <svg className="cs-starter-thumb" viewBox="0 0 120 64" aria-hidden="true">
                    <rect width="120" height="64" rx="6" fill="oklch(0.29 0.06 315)" />
                    <circle cx="34" cy="24" r="13" fill="oklch(0.76 0.11 350)" opacity="0.88" />
                    <path d="M0 54 Q40 24 80 44 T120 34 L120 64 L0 64 Z" fill="oklch(0.45 0.09 305)" />
                  </svg>
                  <strong>细腻笔触 · 二次元壁纸</strong>
                  <span>Illustrious SDXL 标签体系，自带高清放大防崩</span>
                </button>
                <button
                  type="button"
                  className="cs-starter-card"
                  onClick={() => store.openWorkflowDoctorDrawer()}
                >
                  <svg className="cs-starter-thumb" viewBox="0 0 120 64" aria-hidden="true">
                    <rect width="120" height="64" rx="6" fill="oklch(0.26 0.04 165)" />
                    <rect x="24" y="16" width="72" height="10" rx="3" fill="oklch(0.72 0.11 162)" opacity="0.85" />
                    <rect x="34" y="32" width="52" height="10" rx="3" fill="oklch(0.68 0.09 220)" opacity="0.8" />
                    <rect x="44" y="48" width="32" height="8" rx="3" fill="oklch(0.74 0.10 55)" opacity="0.75" />
                  </svg>
                  <strong>导入现有工作流</strong>
                  <span>拖入任意 .png 原图或 .json，自动清洗死锁红线</span>
                </button>
              </div>
            </section>
          )}

          {/* Active Interlocking Scratch Stack */}
          <div className="cs-stack-column" role="region" aria-label="主积木执行链">
            {chainIds.map((blockId, index) => {
              const block = workspace.blocks[blockId];
              if (!block) return null;
              const isRootHat = blockId === workspace.rootHatId;
              const blockDiags = diagnosticsByBlock.get(blockId) ?? [];
              const hasBlockDiagError = blockDiags.some((d) => d.severity === 'BLOCK');
              const isSelectedBlock = snapshot.selectedBlockId === blockId;
              const visualCollapsed =
                foldMode === 'collapsed'
                  ? !isSelectedBlock && !hasBlockDiagError
                  : foldMode === 'focus'
                    ? !isSelectedBlock && !hasBlockDiagError && block.kind !== 'prompt_positive'
                    : false;
              const isBeingDragged =
                externalDrag?.active &&
                externalDrag.payload.source === 'block' &&
                externalDrag.payload.block.id === blockId;

              const stackHover =
                hoverTarget?.kind === 'stack' && hoverTarget.afterBlockId === blockId
                  ? hoverTarget
                  : null;

              const isRejectedAfterThis =
                rejectedFeedback?.targetBlockId === blockId && !rejectedFeedback.targetPortId;

              return (
                <div
                  key={blockId}
                  className={`cs-stack-slot ${index > 0 ? 'cs-stack-slot--interlock' : ''}`}
                  style={{ zIndex: chainIds.length - index + 2 }}
                >
                  <ScratchBlockCard onUnpackMacro={id=>store.unpackMacro(id)}
                    block={block}
                    workspace={workspace}
                    chainArch={chainArch}
                    isRootHat={isRootHat}
                    isSelected={isSelectedBlock}
                    isHighlighted={snapshot.highlightedBlockIds.includes(blockId)}
                    isDragging={Boolean(isBeingDragged)}
                    visualCollapsed={visualCollapsed}
                    diagnostics={blockDiags}
                    onFixGuardrails={() => store.fixGuardrails()}
                    socketHover={socketHover}
                    rejectedFeedback={rejectedFeedback}
                    shouldFocusPrompt={snapshot.focusPromptBlockId === blockId}
                    onPromptFocused={() => store.clearFocusPrompt()}
                    onSelect={id => {
                      store.selectBlock(id);
                      if (visualCollapsed && !block.collapsed) onCanvasAction?.('expand');
                    }}
                    onStartDrag={onStartBlockDrag}
                    onUpdateParam={(id, key, val) => { store.updateBlockParam(id, key, val); onCanvasAction?.('edit'); }}
                    onSwitchTier={(tier: HardwareTierId) => store.setHardwareTier(tier)}
                    onToggleCollapsed={id => { store.toggleBlockCollapsed(id); onCanvasAction?.('expand'); }}
                    onToggleDisabled={(id) => store.toggleBlockDisabled(id)}
                    onDetach={(id) => store.detachBlock(id)}
                    onRemove={(id) => store.removeBlock(id)}
                    localLoras={[...new Set([...snapshot.lora.allLocalLoras, ...snapshot.lora.localMatches])]}
                    localModels={snapshot.env.localModels}
                    installedCustomNodes={snapshot.env.customNodes}
                    onOpenLoraDrawer={(arch) =>
                      store.openLoraDrawer({
                        archFilter: arch === 'flux' || arch === 'krea2' || arch === 'illustrious' ? arch : 'auto',
                      })
                    }
                    onOpenEnvModelsDrawer={(category) =>
                      store.openEnvDrawer({
                        tab: 'bootstrap',
                        ...(category ? { categoryFilter: category } : {}),
                      })
                    }
                    onOpenCustomNodesDrawer={() => store.openEnvDrawer({ tab: 'nodes' })}
                    onUploadReferenceImage={(id, file) =>
                      store.uploadReferenceImageForBlock(id, file)
                    }
                    onOpenInpaintMaskModal={(id, sourceImageUrl, sourceFilename) =>
                      store.openInpaintMaskModal({
                        targetBlockId: id,
                        sourceImageUrl: sourceImageUrl ?? null,
                        ...(sourceFilename ? { sourceFilename } : {}),
                      })
                    }
                    resolveAssetUrl={(rawUrl) => store.resolveAssetUrl(rawUrl)}
                  />

                  {/* Magnetic Stack Drop Zone below each block */}
                  <div
                    data-drop-zone="stack"
                    data-after-block-id={blockId}
                    className={[
                      'cs-stack-dropzone',
                      externalDrag?.active ? 'cs-stack-dropzone--armed' : '',
                      stackHover?.compatible ? 'cs-stack-dropzone--snap-ok' : '',
                      (stackHover && !stackHover.compatible) || isRejectedAfterThis
                        ? 'cs-stack-dropzone--snap-reject'
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    {stackHover?.compatible && (
                      <div className="cs-snap-ghost">
                        <UiIcon name="magnet" size={12} />
                        松手即可拼接到这里
                      </div>
                    )}
                    {stackHover && !stackHover.compatible && (
                      <div className="cs-snap-reject-bar">
                        <UiIcon name="ban" size={12} />
                        {stackHover.reasonZh ?? '类型或底座不匹配，无法拼接'}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
            <ChainGhostSlots suggestions={ghostSuggestions} onAdd={handleGhostAdd} />
            {onOpenCommandPalette && (
              <button
                type="button"
                className="cs-insert-block-btn"
                data-action="canvas-insert-block"
                onClick={onOpenCommandPalette}
              >
                <UiIcon name="plus" size={12} />
                <span>插入积木（按功能名 / 节点名搜索 · Ctrl+K）</span>
              </button>
            )}
          </div>

          {/* Detached Draft Tray (游离草稿积木区，不参与编译) */}
          <section className="cs-detached-tray" aria-label="游离草稿积木区">
            <div className="cs-detached-head">
              <span className="cs-detached-title">
                草稿区
                <span className="cs-detached-count">{workspace.detachedRootIds.length}</span>
              </span>
              <span className="cs-detached-hint">
                不参与生成 · 拖入上方主链即可接入
              </span>
            </div>
            {workspace.detachedRootIds.length > 0 ? (
              <div className="cs-detached-grid">
                {workspace.detachedRootIds.map((detachedId) => {
                  const block = workspace.blocks[detachedId];
                  if (!block) return null;
                  const isBeingDragged =
                    externalDrag?.active &&
                    externalDrag.payload.source === 'block' &&
                    externalDrag.payload.block.id === detachedId;
                  return (
                    <ScratchBlockCard onUnpackMacro={id=>store.unpackMacro(id)}
                      key={detachedId}
                      block={block}
                      workspace={workspace}
                      chainArch={chainArch}
                      isRootHat={false}
                      isDetached
                      isSelected={snapshot.selectedBlockId === detachedId}
                      isHighlighted={snapshot.highlightedBlockIds.includes(detachedId)}
                      isDragging={Boolean(isBeingDragged)}
                      diagnostics={[]}
                      socketHover={socketHover}
                      rejectedFeedback={rejectedFeedback}
                      shouldFocusPrompt={false}
                      onPromptFocused={() => {}}
                      onSelect={(id) => store.selectBlock(id)}
                      onStartDrag={onStartBlockDrag}
                      onUpdateParam={(id, key, val) => { store.updateBlockParam(id, key, val); onCanvasAction?.('edit'); }}
                      onSwitchTier={(tier: HardwareTierId) => store.setHardwareTier(tier)}
                      onToggleCollapsed={id => { store.toggleBlockCollapsed(id); onCanvasAction?.('expand'); }}
                      onToggleDisabled={(id) => store.toggleBlockDisabled(id)}
                      onDetach={(id) => store.detachBlock(id)}
                      onRemove={(id) => store.removeBlock(id)}
                      onQuickSnapDetached={handleQuickSnapDetached}
                      localLoras={[...new Set([...snapshot.lora.allLocalLoras, ...snapshot.lora.localMatches])]}
                      localModels={snapshot.env.localModels}
                      installedCustomNodes={snapshot.env.customNodes}
                      onOpenLoraDrawer={(arch) =>
                        store.openLoraDrawer({
                          archFilter: arch === 'flux' || arch === 'krea2' || arch === 'illustrious' ? arch : 'auto',
                        })
                      }
                      onOpenEnvModelsDrawer={(category) =>
                        store.openEnvDrawer({
                          tab: 'bootstrap',
                          ...(category ? { categoryFilter: category } : {}),
                        })
                      }
                      resolveAssetUrl={(rawUrl) => store.resolveAssetUrl(rawUrl)}
                      onOpenCustomNodesDrawer={() => store.openEnvDrawer({ tab: 'nodes' })}
                      onUploadReferenceImage={(id, file) =>
                        store.uploadReferenceImageForBlock(id, file)
                      }
                      onOpenInpaintMaskModal={(id, sourceImageUrl, sourceFilename) =>
                        store.openInpaintMaskModal({
                          targetBlockId: id,
                          sourceImageUrl: sourceImageUrl ?? null,
                          ...(sourceFilename ? { sourceFilename } : {}),
                        })
                      }
                    />
                  );
                })}
              </div>
            ) : (
              <div className="cs-detached-empty">
                在积木箱点「草稿」可先暂存积木，想好位置后再拖入主链
              </div>
            )}
          </section>
        </div>

        {/* Recoverable Conflict / Sync-Failure Draft Banner (W3R-03 / W3R-09) */}
        {snapshot.conflictDraft && (
          <div className="cs-undo-toast" role="alert" data-testid="conflict-draft-banner">
            <span>{snapshot.conflictDraft.reasonZh}</span>
            <button
              type="button"
              className="cs-undo-toast-btn"
              data-testid="restore-conflict-draft-btn"
              onClick={() => store.restoreConflictDraft()}
            >
              恢复本地草稿
            </button>
            <button
              type="button"
              className="cs-undo-toast-close"
              aria-label="忽略草稿"
              onClick={() => store.dismissConflictDraft()}
            >
              <UiIcon name="close" size={11} />
            </button>
          </div>
        )}

        {/* Non-Intrusive 5s Preset Undo Toast (DESIGN_TOKENS.md §4.2) */}
        {!snapshot.conflictDraft && snapshot.undoToast && (
          <div className="cs-undo-toast" role="status">
            <span>{snapshot.undoToast.messageZh}</span>
            {snapshot.undoToast.canUndo && (
              <button
                type="button"
                className="cs-undo-toast-btn"
                onClick={() => store.undo()}
              >
                撤销 (Ctrl+Z)
              </button>
            )}
            <button
              type="button"
              className="cs-undo-toast-close"
              aria-label="关闭提示"
              onClick={() => store.dismissUndoToast()}
            >
              <UiIcon name="close" size={11} />
            </button>
          </div>
        )}

        {/* Transient Status Banner */}
        {!snapshot.conflictDraft && !snapshot.undoToast && snapshot.statusMessageZh && (
          <div className="cs-status-toast" role="status">
            {snapshot.statusMessageZh}
          </div>
        )}

      {/* Bottom Compiler & Multi-GPU Guardrail Diagnostics Bar */}
      <footer className="cs-inspector-bar">
        {(() => {
          const hasHardBlock = !compiled.ok;
          const isExpanded = hasHardBlock ? (inspectorTouched ? inspectorOpen : true) : inspectorOpen;
          return (
            <>
              <div className="cs-inspector-head">
                <button
                  type="button"
                  className="cs-inspector-toggle"
                  aria-expanded={isExpanded && (inspectorTouched || compiled.diagnostics.length > 0)}
                  onClick={() => {
                    setInspectorTouched(true);
                    setInspectorOpen(!isExpanded);
                  }}
                >
                  <UiIcon
                    name={
                      isExpanded && (inspectorTouched || compiled.diagnostics.length > 0)
                        ? 'chevron-down'
                        : 'chevron-right'
                    }
                    size={12}
                  />
                  <span className={compiled.ok ? 'cs-compile-ok' : 'cs-compile-block'}>
                    <UiIcon name={compiled.ok ? 'check' : 'ban'} size={12} />
                    {compiled.ok ? '可以生成' : `${blockDiagnosticsCount} 项参数冲突`}
                  </span>
                  <span className="cs-inspector-summary">
                    {isExpanded ? stripEmoji(compiled.summaryZh) : '查看技术详情'}
                    {compiled.ok && warnDiagnosticsCount > 0 && !isExpanded ? ` · 点击查看 ${warnDiagnosticsCount} 项提示` : ''}
                  </span>
                </button>

                {!compiled.ok && (
                  <button
                    type="button"
                    className="cs-fix-btn"
                    onClick={() => store.fixGuardrails()}
                  >
                    <UiIcon name="wrench" size={12} />
                    一键修复
                  </button>
                )}
              </div>

              {isExpanded && inspectorTouched && compiled.diagnostics.length === 0 && (
                <div className="cs-inspector-empty" role="status">
                  没有需要处理的问题，所有安全护栏均已通过。
                </div>
              )}

              {isExpanded && compiled.diagnostics.length > 0 && (
                <div className="cs-inspector-list">
                  {compiled.diagnostics.map((diag, idx) => {
                    const uiDiag = formatDiagnosticForUi(diag, snapshot.health.gpuLabel);
                    return (
                      <button
                        key={`${diag.code}-${idx}`}
                        type="button"
                        title={`规则码：${uiDiag.rawCode}`}
                        className={`cs-inspector-row cs-inspector-row--${diag.severity.toLowerCase()}`}
                        onClick={() => {
                          if (diag.blockId) store.selectBlock(diag.blockId);
                        }}
                      >
                        <span className="cs-inspector-code">{uiDiag.badgeZh}</span>
                        <span className="cs-inspector-msg">{uiDiag.messageZh}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          );
        })()}
      </footer>
      </div>

      {/* Floating Pointer Drag Ghost */}
      {externalDrag?.active && (
        <div
          className={`cs-drag-ghost ${
            hoverTarget
              ? hoverTarget.compatible
                ? 'cs-drag-ghost--ok'
                : 'cs-drag-ghost--reject'
              : ''
          }`}
          style={{
            left: externalDrag.pointerX + 14,
            top: externalDrag.pointerY + 12,
            ['--cs-ghost-accent' as string]: getCategorySwatch(
              externalDrag.payload.source === 'block'
                ? externalDrag.payload.block.category
                : externalDrag.payload.tile.category,
            ),
          }}
        >
          <SlotGlyphIcon
            slotType={categoryToGlyphType(
              externalDrag.payload.source === 'block'
                ? externalDrag.payload.block.category
                : externalDrag.payload.tile.category,
            )}
            size={14}
          />
          <span>
            {externalDrag.payload.source === 'block'
              ? stripEmoji(BLOCK_CATALOG[externalDrag.payload.block.kind].titleZh)
              : stripEmoji(externalDrag.payload.tile.titleZh)}
          </span>
          {hoverTarget && (
            <span className="cs-drag-ghost-tag">
              {hoverTarget.compatible ? '可拼接' : '不匹配'}
            </span>
          )}
        </div>
      )}
    </div>
    </PromptLibrary>
  );
}

export function createPaletteDragSession(
  tile: PaletteTileSpec,
  workspace: StudioStoreSnapshot['workspace'],
  event: React.PointerEvent,
): DragSessionState {
  const virtualBlock = createBlockFromCatalog(workspace, tile.kind, {
    id: `__drag_${tile.tileId}`,
    arch: tile.arch,
    ...(tile.params ? { params: tile.params } : {}),
  });
  return {
    payload: { source: 'palette', tile, virtualBlock },
    startX: event.clientX,
    startY: event.clientY,
    pointerX: event.clientX,
    pointerY: event.clientY,
    active: false,
  };
}

export function createBlockDragSession(
  block: ScratchBlockNode,
  event: React.PointerEvent,
): DragSessionState {
  return {
    payload: { source: 'block', block },
    startX: event.clientX,
    startY: event.clientY,
    pointerX: event.clientX,
    pointerY: event.clientY,
    active: false,
  };
}
