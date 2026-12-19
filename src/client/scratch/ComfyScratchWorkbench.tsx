import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { resolveHardwareTierId } from '../../compiler/index.js';
import { collectActiveWorkflowTopology } from '../../compiler/guardrails.js';
import { expandCustomMacroGroups } from '../../compiler/macro-expander.js';
import { expandWorkspaceMacros, normalizeDanbooruTags } from '../../compiler/presets.js';
import type { ScratchWorkspaceAst } from '../../shared/index.js';
import {
  BLOCK_CATALOG,
  inferWorkspaceChainArch,
} from '../../shared/index.js';
import {
  BatchSweepDrawer,
  EnvironmentSetupDrawer,
  GalleryDrawer,
  LoraSearchDrawer,
  TrainingStudioDrawer,
  WorkflowDoctorDrawer,
} from '../drawers/index.js';
import { InpaintMaskModal } from '../inpaint/index.js';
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
import { UiIcon } from './UiIcons.js';
import { getCoachContext, useCoachValue, LearningQuestsPanel, SymptomDoctorModal } from './LearningCoach.js';
import { DirectorBoardDrawer, type DirectorTab } from '../director/DirectorBoardDrawer.js';
import { CommandPaletteModal } from './CommandPaletteModal.js';
import { StoryboardTabsBar } from './StoryboardTabsBar.js';
import { StorySheetWorkshopModal } from '../workshop/StorySheetWorkshopModal.js';
import { getLearningModeContext } from './LearningMode.js';
import { LiveSketchPad } from '../sketch/LiveSketchPad.js';
import { LiveSketchPreview } from '../sketch/LiveSketchPreview.js';
import { useLiveSketch } from '../sketch/use-live-sketch.js';
import { WorkbenchHeaderBar } from './WorkbenchHeaderBar.js';
import { TemplateLibraryPanel } from './TemplateLibraryPanel.js';
import { SimpleModePanel } from './SimpleModePanel.js';
import { OnboardingCoachMark } from './OnboardingCoachMark.js';
import {
  clampDockStageHeight,
  clampPaletteWidth,
  clampStageWidth,
  DEFAULT_PALETTE_WIDTH,
  DEFAULT_STAGE_WIDTH,
  readAuxLayoutState,
  readCoachMarkDone,
  readGlobalLayoutState,
  writeAuxLayoutState,
  writeCoachMarkDone,
  writeGlobalLayoutState,
  type AuxLayoutState,
  type AuxSingleFlowTab,
  type GlobalLayoutState,
  type WorkbenchPrimaryTab,
} from './workbench-layout.js';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface ComfyScratchWorkbenchProps {
  readonly mode: 'right-dock' | 'main-wide';
  readonly store?: StudioStore;
  readonly onFloatWindow?: () => void;
  readonly onPopoutWindow?: () => void;
  readonly onToggleFullscreen?: () => void;
}

type DeferredPanelProps = { readonly open: boolean; readonly children: React.ReactNode };
function DeferredPanel({ open, children }: DeferredPanelProps): React.ReactElement | null {
  const mounted = useRef(open);
  if (open) mounted.current = true;
  return mounted.current ? <>{children}</> : null;
}

/** Follow compileWorkspace's expanded topology, not the first block in the stack.
 * A generated macro child is inspectable but must never write through a synthetic id. */
export function companionPrompt(workspace: ScratchWorkspaceAst) {
  const expanded = expandWorkspaceMacros(expandCustomMacroGroups(workspace).workspace);
  const topology = collectActiveWorkflowTopology(expanded);
  const motion = topology.activeBlocks.find(b => b.kind === 'video_motion_i2v' && b.params.engineMode === 'wan_i2v');
  const edit = topology.activeBlocks.find(b => b.kind === 'image_instruction_edit');
  const source = topology.singleSamplers[0]?.inputs.positive_in;
  const upstream = source ? expanded.blocks[source] : undefined;
  const routed = upstream?.kind === 'controlnet_guidance' && upstream.inputs.positive_in
    ? expanded.blocks[upstream.inputs.positive_in] : upstream;
  const positive = routed?.kind === 'prompt_positive' ? routed : topology.positivePrompts[0];
  const block = motion ?? edit ?? positive;
  if (!block) return undefined;
  const own = workspace.blocks[block.id];
  const editable = !!own && !own.disabled && own.kind === block.kind;
  const tags = !motion && !edit && topology.arch === 'illustrious';
  const key = motion ? 'motionPrompt' : edit ? 'instructionText' : tags ? 'tags' : 'text';
  const label = motion ? '动态提示词' : edit ? '编辑指令' : tags ? '正向标签' : '正向提示词';
  const text = String(block.params.text ?? '');
  const rawTags = Array.isArray(block.params.tags) ? block.params.tags.map(String) : [];
  const value = motion ? String((motion.params.motionPrompt ?? BLOCK_CATALOG.video_motion_i2v.defaultParams.motionPrompt)
      || topology.positivePrompts[0]?.params.text || '')
    : edit ? String(edit.params.instructionText ?? '')
    : tags ? normalizeDanbooruTags(rawTags, text).join(', ') : text || rawTags.join(', ');
  return { id: block.id, key, label, tags, value, editable };
}

function CompactPrompt({ value, label, tags, editable, onEdit }: {
  label: string; editable: boolean;
  value: string; tags: boolean; onEdit: (text: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const echo = useRef(value);
  const composing = useRef(false);
  const publish = (raw: string) => {
    const normalized = tags ? normalizeDanbooruTags([], raw.replace(/、/g, ',')).join(', ') : raw;
    if (normalized === echo.current) return;
    echo.current = normalized;
    onEdit(normalized);
  };
  useEffect(() => {
    if (value !== echo.current) { echo.current = value; setDraft(value); }
  }, [value]);
  return (
    <label className="cs-compact-prompt" style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '5px 8px', flexShrink: 0 }}>
      <span style={{ whiteSpace: 'nowrap', fontSize: 12 }}>{label}{editable ? '' : ' · 只读'}</span>
      <textarea
        rows={2}
        aria-label={'侧栏' + label}
        readOnly={!editable}
        className="cs-well-textarea"
        style={{
          minWidth: 0,
          minHeight: 38,
          height: 44,
          flex: 1,
          resize: 'none',
          color: 'var(--cs-text-primary)',
          background: 'var(--cs-surface-elevated)',
        }}
        value={draft}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={(e) => { composing.current = false; publish(e.currentTarget.value); }}
        onBlur={() => { if (!composing.current) setDraft(echo.current); }}
        onChange={(event) => {
          const raw = event.currentTarget.value;
          setDraft(raw);
          if (!composing.current) publish(raw);
        }}
      />
    </label>
  );
}

type ResizeSession =
  | { readonly axis: 'dock-y'; readonly startY: number; readonly startSize: number }
  | { readonly axis: 'palette-x'; readonly startX: number; readonly startSize: number }
  | { readonly axis: 'stage-x'; readonly startX: number; readonly startSize: number };

export function ComfyScratchWorkbench({
  mode,
  store: injectedStore,
  onFloatWindow,
  onPopoutWindow,
  onToggleFullscreen,
}: ComfyScratchWorkbenchProps): React.ReactElement {
  const store = injectedStore ?? getSharedStudioStore();
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const { session: sketchSession, view: sketch, gate: sketchGate, canPreview: sketchCanPreview } = useLiveSketch(store, snapshot);

  const [globalLayout, setGlobalLayout] = useState<GlobalLayoutState>(() => readGlobalLayoutState());
  const [auxLayout, setAuxLayout] = useState<AuxLayoutState>(() => readAuxLayoutState());
  const [coachDone, setCoachDone] = useState<boolean>(() => readCoachMarkDone());
  const [primaryTab, setPrimaryTab] = useState<WorkbenchPrimaryTab>('studio');

  const [dragSession, setDragSession] = useState<DragSessionState | null>(null);
  const [paletteOpenInCompact, setPaletteOpenInCompact] = useState(false);
  const [computeMenuOpen, setComputeMenuOpen] = useState(false);
  const [runMenuOpen, setRunMenuOpen] = useState(false);
  const [externalFileDragOver, setExternalFileDragOver] = useState(false);
  const [director, setDirector] = useState<DirectorTab>();
  const [dialog, setDialog] = useState<'search' | 'doctor' | 'workshop'>();
  const [peek, setPeek] = useState(false);
  const [questsOpenOnce, setQuestsOpenOnce] = useState(false);

  const fileDragDepthRef = useRef(0);
  const computeMenuRef = useRef<HTMLDivElement>(null);
  const runMenuRef = useRef<HTMLDivElement>(null);
  const resizeStateRef = useRef<ResizeSession | null>(null);
  const broadcastRef = useRef<StageBroadcastBridge | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const sketchHadFocus = useRef(false);

  const updateGlobalLayout = useCallback((updater: (prev: GlobalLayoutState) => GlobalLayoutState) => {
    setGlobalLayout((prev) => {
      const next = updater(prev);
      writeGlobalLayoutState(next);
      return next;
    });
  }, []);

  const updateAuxLayout = useCallback((updater: (prev: AuxLayoutState) => AuxLayoutState) => {
    setAuxLayout((prev) => {
      const next = updater(prev);
      writeAuxLayoutState(next);
      return next;
    });
  }, []);

  const dismissCoach = useCallback(() => {
    setCoachDone(true);
    writeCoachMarkDone(true);
  }, []);

  const enterGuidedBlocks = useCallback(() => {
    setPrimaryTab('studio');
    if (mode === 'main-wide') {
      updateGlobalLayout((prev) => ({ ...prev, viewMode: 'blocks' }));
    } else {
      updateAuxLayout((prev) => ({ ...prev, auxTab: 'blocks' }));
    }
    if (!store.getSnapshot().learningMode) {
      store.toggleLearningMode();
    }
  }, [mode, store, updateAuxLayout, updateGlobalLayout]);

  const openGuidedTutorial = useCallback(() => {
    setPrimaryTab('studio');
    setCoachDone(false);
  }, []);

  const openLearningQuests = useCallback(() => {
    enterGuidedBlocks();
    setQuestsOpenOnce(true);
  }, [enterGuidedBlocks]);

  const toggleFocusCanvas = useCallback(() => {
    updateGlobalLayout((prev) => {
      const nextFocus = !prev.focusCanvas;
      return {
        ...prev,
        focusCanvas: nextFocus,
        paletteCollapsed: nextFocus ? true : false,
        stageCollapsed: nextFocus ? true : false,
      };
    });
  }, [updateGlobalLayout]);

  useIsomorphicLayoutEffect(() => {
    if (sketch.open) {
      sketchHadFocus.current = true;
      root.current?.querySelector<HTMLElement>('[data-sketch-canvas]')?.focus();
    } else if (sketchHadFocus.current) {
      sketchHadFocus.current = false;
      root.current?.querySelector<HTMLElement>('[data-action="open-run-menu"],[data-action="fix-guardrails"]')?.focus();
    }
  }, [sketch.open]);

  const Drawer = useMemo(() => React.memo(DeferredPanel, (before, after) => !before.open && !after.open), []);
  const Coach = getCoachContext();
  const coach = useCoachValue({ store, snapshot });
  const hasModalDrawerOpen =
    !!director ||
    !!dialog ||
    snapshot.lora.open ||
    snapshot.training.open ||
    snapshot.env.open ||
    snapshot.workflowDoctor.open ||
    snapshot.gallery.open ||
    snapshot.sweep.open ||
    snapshot.inpaintModal.open;

  useEffect(() => {
    if (!runMenuOpen) return undefined;
    const onPointerDown = (e: PointerEvent) => {
      const wrap = runMenuRef.current;
      if (wrap && !wrap.contains(e.target as Node)) {
        setRunMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !hasModalDrawerOpen) {
        setRunMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [runMenuOpen, hasModalDrawerOpen]);

  useEffect(() => {
    if (!paletteOpenInCompact) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasModalDrawerOpen || computeMenuOpen || runMenuOpen) return;
      setPaletteOpenInCompact(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, paletteOpenInCompact, hasModalDrawerOpen, computeMenuOpen, runMenuOpen]);

  const dragFromPaletteActive =
    dragSession?.active === true && dragSession.payload.source === 'palette';
  useEffect(() => {
    if (dragFromPaletteActive) setPaletteOpenInCompact(false);
  }, [mode, dragFromPaletteActive]);

  useEffect(() => store.connect(), [store]);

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

  // Pointer drag resizing for dock stage height, wide left palette width, and wide right stage width
  useEffect(() => {
    const handleMove = (e: PointerEvent) => {
      const resize = resizeStateRef.current;
      if (!resize) return;
      if (resize.axis === 'dock-y') {
        const nextH = clampDockStageHeight(resize.startSize + (e.clientY - resize.startY));
        updateAuxLayout((prev) => ({ ...prev, dockStageHeight: nextH }));
      } else if (resize.axis === 'palette-x') {
        const nextW = clampPaletteWidth(resize.startSize + (e.clientX - resize.startX));
        updateGlobalLayout((prev) => ({ ...prev, paletteWidth: nextW, paletteCollapsed: false, focusCanvas: false }));
      } else if (resize.axis === 'stage-x') {
        const nextW = clampStageWidth(resize.startSize - (e.clientX - resize.startX));
        updateGlobalLayout((prev) => ({ ...prev, stageWidth: nextW, stageCollapsed: false, focusCanvas: false }));
      }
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
  }, [updateAuxLayout, updateGlobalLayout]);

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

  // Global keyboard shortcuts: Ctrl+K, Ctrl+Enter, Ctrl+`, Ctrl+Z/Y, Ctrl+D, Esc abort
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const el = root.current;
      if (!el || !el.getClientRects().length || e.defaultPrevented || e.isComposing) return;
      const target = document.activeElement as HTMLElement | null;
      if (target === document.body && [...document.querySelectorAll<HTMLElement>('.cs-studio-root')]
        .find(node => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden') !== el) return;
      if (target && target !== document.body && !el.contains(target)) return;
      if (dialog && e.key === 'Escape') { setDialog(undefined); return; }
      if (hasModalDrawerOpen || el.querySelector('[role="dialog"]')) return;

      // Esc aborts active running job when no modal is open
      if (e.key === 'Escape') {
        const activeJob = store.getSnapshot().jobs.find((j) => j.status === 'running' || j.status === 'submitting');
        if (activeJob) {
          e.preventDefault();
          void store.cancelJob(activeJob.jobId);
          return;
        }
      }

      if (target?.closest('input,textarea,select,[contenteditable],[data-sketch-panel]')) {
        // Still allow Ctrl+Enter inside prompt textarea to trigger generate!
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          const current = store.getSnapshot();
          if (!e.repeat && current.compiled.ok && !current.isSubmitting) {
            void store.submitGenerate('normal');
          }
        }
        return;
      }

      if (e.code === 'Space' && !target?.closest('button,summary') && !paletteOpenInCompact && !computeMenuOpen && !runMenuOpen) {
        e.preventDefault(); setPeek(true); return;
      }
      if (!(e.ctrlKey || e.metaKey)) return;

      if (e.key.toLowerCase() === 'k') { e.preventDefault(); setDialog('search'); return; }
      if (e.key === '`' || e.code === 'Backquote') {
        e.preventDefault();
        toggleFocusCanvas();
        return;
      }
      if (e.key.toLowerCase() === 'd') {
        e.preventDefault();
        if (!e.repeat) store.cloneSelected(target?.closest<HTMLElement>('[data-block-id]')?.dataset.blockId);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const current = store.getSnapshot();
        if (!e.repeat && current.compiled.ok && !current.isSubmitting && !current.training.open && !current.lora.open) {
          if (sketch.open) sketchSession.closePanel();
          void store.submitGenerate();
        } else if (!current.compiled.ok) {
          store.notifyStatus('请先解决主链阻断项');
        }
        return;
      }

      const lower = e.key.toLowerCase();
      if (lower === 'z' && !e.shiftKey) {
        if (store.undo()) e.preventDefault();
      } else if (lower === 'y' || (lower === 'z' && e.shiftKey)) {
        if (store.redo()) e.preventDefault();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    const reset = () => setPeek(false);
    const up = (e: KeyboardEvent) => { if (e.code === 'Space') reset(); };
    window.addEventListener('keyup', up);
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', reset);
    };
  }, [store, dialog, hasModalDrawerOpen, paletteOpenInCompact, computeMenuOpen, runMenuOpen, sketch.open, sketchSession, toggleFocusCanvas]);

  const { workspace, health } = snapshot;
  const activeTier = useMemo(
    () => resolveHardwareTierId(workspace.blocks[workspace.rootHatId]?.params.tier),
    [workspace],
  );
  const activeChainArch = useMemo(() => inferWorkspaceChainArch(workspace), [workspace]);
  const prompt = useMemo(() => companionPrompt(workspace), [workspace]);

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

  const hasExternalFilePayload = (e: React.DragEvent): boolean =>
    Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const LearningModeContext = getLearningModeContext();

  const isWideMode = mode === 'main-wide';
  const showPaletteInWide =
    isWideMode &&
    !sketch.open &&
    primaryTab === 'studio' &&
    globalLayout.viewMode === 'blocks' &&
    !globalLayout.paletteCollapsed;

  const wideBodyStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (!isWideMode) return undefined;
    if (sketch.open) {
      return {
        gridTemplateAreas: '"canvas stage"',
        gridTemplateColumns: 'minmax(0,1fr) minmax(300px,41%)',
      };
    }
    const paletteCol = showPaletteInWide ? `${globalLayout.paletteWidth}px` : '0px';
    const stageCol = globalLayout.stageCollapsed ? '36px' : `${globalLayout.stageWidth}px`;
    return {
      '--cs-palette-col': paletteCol,
      '--cs-stage-col': stageCol,
    } as React.CSSProperties;
  }, [isWideMode, sketch.open, showPaletteInWide, globalLayout.paletteWidth, globalLayout.stageCollapsed, globalLayout.stageWidth]);

  const effectiveStageCollapsed = isWideMode ? globalLayout.stageCollapsed : auxLayout.stageCollapsed;
  const toggleStageCollapsed = useCallback(() => {
    if (isWideMode) {
      updateGlobalLayout((prev) => ({
        ...prev,
        stageCollapsed: !prev.stageCollapsed,
        focusCanvas: false,
      }));
    } else {
      updateAuxLayout((prev) => ({ ...prev, stageCollapsed: !prev.stageCollapsed }));
    }
  }, [isWideMode, updateGlobalLayout, updateAuxLayout]);

  const setAuxTab = (tab: AuxSingleFlowTab) => {
    updateAuxLayout((prev) => ({ ...prev, auxTab: tab }));
  };

  return (
    <LearningModeContext.Provider value={snapshot.learningMode}>
      <Coach.Provider value={coach}>
        <div
          ref={root}
          className={`cs-studio-root cs-studio-root--${mode}`}
          onClickCapture={(event) => {
            const tab = (event.target as Element).closest<HTMLElement>('[data-director-tab]')?.dataset.directorTab;
            if (tab === 'pose' || tab === 'camera' || tab === 'regions') setDirector(tab);
          }}
          data-cs-mode={mode}
          data-cs-view-mode={isWideMode ? globalLayout.viewMode : auxLayout.auxTab}
          data-cs-arch={activeChainArch}
          data-cs-tier={activeTier}
          data-cs-learning={snapshot.learningMode ? 'on' : 'off'}
          data-live-sketch-open={sketch.open ? 'true' : undefined}
          onDragEnter={(e) => {
            if (sketch.open || !hasExternalFilePayload(e) || hasModalDrawerOpen) return;
            e.preventDefault();
            fileDragDepthRef.current += 1;
            setExternalFileDragOver(true);
          }}
          onDragOver={(e) => {
            if (sketch.open || !hasExternalFilePayload(e) || hasModalDrawerOpen) return;
            e.preventDefault();
          }}
          onDragLeave={(e) => {
            if (!hasExternalFilePayload(e)) return;
            fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
            if (fileDragDepthRef.current === 0) {
              setExternalFileDragOver(false);
            }
          }}
          onDrop={(e) => {
            if (sketch.open || !hasExternalFilePayload(e) || hasModalDrawerOpen) return;
            fileDragDepthRef.current = 0;
            setExternalFileDragOver(false);
            const droppedFile = e.dataTransfer?.files?.[0];
            if (!droppedFile) return;
            const lower = droppedFile.name.toLowerCase();
            if (lower.endsWith('.json') || lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp')) {
              e.preventDefault();
              void droppedFile.arrayBuffer().then((ab) =>
                store.inspectWildWorkflowInput({
                  filename: droppedFile.name,
                  bytes: new Uint8Array(ab),
                }),
              );
            }
          }}
        >
          {externalFileDragOver && (
            <div className="cs-file-drop-overlay" aria-hidden="true">
              <div className="cs-file-drop-card">
                <UiIcon name="shield" size={20} />
                <strong>松手体检外部 .png 成图或 .json 工作流</strong>
                <span>自动识别底座、拦截死锁红线并转换为安全积木流</span>
              </div>
            </div>
          )}

          {/* 1. Single-Line 44px Desktop Top Bar (NO left activity rail) */}
          <WorkbenchHeaderBar
            mode={mode}
            store={store}
            snapshot={snapshot}
            activeTier={activeTier}
            primaryTab={primaryTab}
            viewMode={globalLayout.viewMode}
            focusCanvas={globalLayout.focusCanvas}
            paletteCollapsed={globalLayout.paletteCollapsed}
            stageCollapsed={effectiveStageCollapsed}
            computeMenuOpen={computeMenuOpen}
            runMenuOpen={runMenuOpen}
            computeMenuRef={computeMenuRef}
            runMenuRef={runMenuRef}
            onSelectPrimaryTab={setPrimaryTab}
            onToggleViewMode={() =>
              updateGlobalLayout((prev) => ({
                ...prev,
                viewMode: prev.viewMode === 'simple' ? 'blocks' : 'simple',
              }))
            }
            onOpenDirector={() => setDirector('pose')}
            onOpenLiveSketch={() => sketchSession.openPanel()}
            onOpenCommandPalette={() => setDialog('search')}
            onOpenGuidedTutorial={openGuidedTutorial}
            onOpenLearningQuests={openLearningQuests}
            onTogglePalette={() => {
              const containerW = root.current?.clientWidth ?? 1280;
              if (containerW < 1020) {
                setPaletteOpenInCompact((v) => !v);
                updateGlobalLayout((prev) => ({ ...prev, paletteCollapsed: false }));
              } else {
                updateGlobalLayout((prev) => ({
                  ...prev,
                  paletteCollapsed: !prev.paletteCollapsed,
                  focusCanvas: false,
                }));
              }
            }}
            onToggleStage={toggleStageCollapsed}
            onToggleFocusCanvas={toggleFocusCanvas}
            onSetComputeMenuOpen={setComputeMenuOpen}
            onSetRunMenuOpen={setRunMenuOpen}
            onFloatStage={handleFloatStage}
            onPopoutStage={handlePopoutStage}
            {...(onToggleFullscreen ? { onToggleFullscreen } : {})}
          />

          {/* aux_pane single-line flow switcher (<=520px narrow dock) */}
          {!isWideMode && primaryTab === 'studio' && (
            <div className="cs-aux-flow-bar" data-aux-flow="true">
              <div className="cs-nav-seg" role="tablist" aria-label="侧栏单线流程">
                <button
                  type="button"
                  role="tab"
                  aria-selected={auxLayout.auxTab === 'simple'}
                  data-aux-tab="simple"
                  className={`cs-nav-seg-btn ${auxLayout.auxTab === 'simple' ? 'cs-nav-seg-btn--active' : ''}`}
                  onClick={() => setAuxTab('simple')}
                >
                  简易出图
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={auxLayout.auxTab === 'blocks'}
                  data-aux-tab="blocks"
                  className={`cs-nav-seg-btn ${auxLayout.auxTab === 'blocks' ? 'cs-nav-seg-btn--active' : ''}`}
                  onClick={() => setAuxTab('blocks')}
                >
                  积木
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={auxLayout.auxTab === 'preview'}
                  data-aux-tab="preview"
                  className={`cs-nav-seg-btn ${auxLayout.auxTab === 'preview' ? 'cs-nav-seg-btn--active' : ''}`}
                  onClick={() => setAuxTab('preview')}
                >
                  预览
                </button>
              </div>
              <button
                type="button"
                className="cs-aux-open-full"
                data-action="open-fullscreen-from-aux"
                onClick={() => {
                  if (onToggleFullscreen) onToggleFullscreen();
                  else handlePopoutStage();
                }}
              >
                <span>在全屏中打开</span>
                <UiIcon name="fullscreen" size={11} />
              </button>
            </div>
          )}

          {/* CompactPrompt only on aux preview (SimpleModePanel already has its own primary prompt box) */}
          {!isWideMode && primaryTab === 'studio' && auxLayout.auxTab === 'preview' && prompt && (
            <CompactPrompt
              key={workspace.workspaceId + ':' + prompt.id + ':' + prompt.key}
              value={prompt.value}
              label={prompt.label}
              tags={prompt.tags}
              editable={prompt.editable}
              onEdit={(raw) => {
                if (prompt.editable) {
                  store.updateBlockParam(
                    prompt.id,
                    prompt.key,
                    prompt.tags ? raw.split(/,\s*/).filter(Boolean) : raw,
                  );
                }
              }}
            />
          )}

          {isWideMode && primaryTab === 'studio' && globalLayout.viewMode === 'blocks' && (
            <StoryboardTabsBar
              store={store}
              snapshot={snapshot}
              search={() => setDialog('search')}
              workshop={() => setDialog('workshop')}
            />
          )}

          {dialog === 'workshop' && (
            <StorySheetWorkshopModal store={store} snapshot={snapshot} close={() => setDialog(undefined)} />
          )}
          {snapshot.learningMode && (
            <LearningQuestsPanel
              store={store}
              snapshot={snapshot}
              onDoctor={() => setDialog('doctor')}
              defaultOpen={questsOpenOnce}
            />
          )}
          {dialog === 'doctor' && (
            <SymptomDoctorModal store={store} snapshot={snapshot} close={() => setDialog(undefined)} />
          )}
          {director && (
            <DirectorBoardDrawer
              workspace={workspace}
              initialTab={director}
              close={() => setDirector(undefined)}
              apply={(edit) => store.applyDirector(edit)}
            />
          )}
          {dialog === 'search' && (
            <CommandPaletteModal
              store={store}
              snapshot={snapshot}
              director={setDirector}
              doctor={() => setDialog('doctor')}
              workshop={() => setDialog('workshop')}
              onOpenTemplates={() => setPrimaryTab('templates')}
              onToggleViewMode={() =>
                updateGlobalLayout((prev) => ({
                  ...prev,
                  viewMode: prev.viewMode === 'simple' ? 'blocks' : 'simple',
                }))
              }
              onToggleFocusCanvas={toggleFocusCanvas}
              close={() => setDialog((old) => (old === 'search' ? undefined : old))}
            />
          )}

          {/* Smart Non-Intrusive First-Time Local Onboarding Guidance Banner */}
          {health.simulatorMode === 'rx9070xt_twin' &&
            !snapshot.env.bannerDismissed &&
            (health.hasExistingLocalDistro || health.canBootstrapLocalGpu) && (
              <div className="cs-env-guidance-banner" data-testid="env-guidance-banner">
                <div className="cs-env-guidance-text">
                  <UiIcon name={health.hasExistingLocalDistro ? 'folder' : 'cpu'} size={14} />
                  {health.hasExistingLocalDistro ? (
                    <span>检测到本机已安装 ComfyUI，点「立即接入」可直接复用现有模型出图，无需重新下载</span>
                  ) : (
                    <span>
                      检测到本机显卡 <strong>{health.gpuLabel ?? '可用独显'}</strong>，可一键部署本地生图引擎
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
                    {health.hasExistingLocalDistro ? '立即接入' : '查看部署方案'}
                  </button>
                  <button
                    type="button"
                    aria-label="关闭环境提示条"
                    className="cs-env-banner-close"
                    onClick={() => store.dismissEnvBanner()}
                  >
                    <UiIcon name="close" size={12} />
                  </button>
                </div>
              </div>
            )}

          {/* 2. Primary Workspace Body: Template Library OR Adaptive Studio */}
          {primaryTab === 'templates' ? (
            <TemplateLibraryPanel
              store={store}
              snapshot={snapshot}
              onBackToStudio={() => setPrimaryTab('studio')}
            />
          ) : (
            <div
              className={`cs-workbench-body ${isWideMode ? 'cs-workbench-body--wide-split' : 'cs-workbench-body--aux-flow'} ${
                !showPaletteInWide ? 'cs-workbench-body--no-palette' : ''
              } ${effectiveStageCollapsed ? 'cs-workbench-body--stage-collapsed' : ''}`}
              style={wideBodyStyle}
            >
              {/* Left Block Palette (unique left pane inside plugin; collapsible + draggable) */}
              {!sketch.open && (isWideMode ? showPaletteInWide : auxLayout.auxTab === 'blocks') && (
                <div
                  className={`cs-palette-host ${
                    !isWideMode && !paletteOpenInCompact ? 'cs-palette-host--collapsed-narrow' : ''
                  } ${paletteOpenInCompact ? 'cs-palette-host--sheet-open' : ''}`}
                >
                  <BlockPalette
                    macros={snapshot.customMacros}
                    insertMacro={(id) => store.insertMacro(id)}
                    deleteMacro={(macroId) =>
                      void store.studioAction('macros/delete', { macroId }).catch((e) => store.notifyStatus(String(e)))
                    }
                    activeCategory={snapshot.paletteCategory}
                    activeChainArch={activeChainArch}
                    compact={!isWideMode}
                    onSelectCategory={(cat) => store.setPaletteCategory(cat)}
                    onStartDragTile={(tile, e) => setDragSession(createPaletteDragSession(tile, workspace, e))}
                    onQuickInsertTile={handleQuickInsertTile}
                    onAddDraftTile={(tile) =>
                      store.addDetachedBlock(tile.kind, {
                        arch: tile.arch,
                        ...(tile.params ? { params: tile.params } : {}),
                      })
                    }
                  />
                  {isWideMode && (
                    <div
                      className="cs-v-resizer cs-v-resizer--palette"
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="拖拽调整积木箱宽度（双击复位）"
                      title="拖拽调整宽度 · 双击复位"
                      onDoubleClick={() =>
                        updateGlobalLayout((prev) => ({ ...prev, paletteWidth: DEFAULT_PALETTE_WIDTH }))
                      }
                      onPointerDown={(e) => {
                        e.preventDefault();
                        resizeStateRef.current = {
                          axis: 'palette-x',
                          startX: e.clientX,
                          startSize: globalLayout.paletteWidth,
                        };
                      }}
                    />
                  )}
                </div>
              )}

              {!sketch.open && paletteOpenInCompact && (
                <div
                  className="cs-palette-scrim"
                  aria-hidden="true"
                  onPointerDown={() => setPaletteOpenInCompact(false)}
                />
              )}

              {/* Center Canvas / Simple Mode */}
              {(isWideMode || auxLayout.auxTab !== 'preview') && (
                <div className="cs-canvas-host">
                  {sketch.open ? (
                    <LiveSketchPad
                      variant={isWideMode ? 'wide' : 'dock'}
                      canRequestPreview={sketchCanPreview && !sketch.starting}
                      liveEnabled={sketch.mode === 'live'}
                      onChange={sketchSession.change}
                      onManualPreview={sketchSession.manualPreview}
                      onClose={sketchSession.closePanel}
                      sessionControls={
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', fontSize: 12 }}>
                          {sketchGate === 'auto_run' ? (
                            <button
                              type="button"
                              data-sketch-live=""
                              aria-pressed={sketch.mode === 'live'}
                              disabled={!sketchCanPreview || sketch.starting}
                              style={{
                                background: 'var(--cs-surface-elevated)',
                                color: 'var(--cs-text-primary)',
                                borderRadius: 6,
                                border: '1px solid var(--cs-border-strong)',
                                padding: '4px 8px',
                                minHeight: 30,
                              }}
                              onClick={sketch.mode === 'live' ? sketchSession.stopLive : sketchSession.startLive}
                            >
                              {sketch.mode === 'live' ? '停止实时预览' : '允许本机实时预览'}
                            </button>
                          ) : null}
                          <span>
                            {!sketchCanPreview
                              ? '当前只能本地绘制；预览需已同步的安全本机工作区。'
                              : sketchGate === 'review_first'
                                ? '先审模式：每次只有你点击刷新才预览本帧。'
                                : '开启后仅预览接下来的修改；不会安装模型。'}
                          </span>
                        </div>
                      }
                    />
                  ) : (isWideMode ? globalLayout.viewMode === 'simple' : auxLayout.auxTab === 'simple') ? (
                    <SimpleModePanel
                      store={store}
                      snapshot={snapshot}
                      activeTier={activeTier}
                      {...(prompt ? { promptBinding: prompt } : {})}
                      compact={!isWideMode}
                      onExpandBlocks={() => {
                        if (isWideMode) {
                          updateGlobalLayout((prev) => ({ ...prev, viewMode: 'blocks' }));
                        } else {
                          setAuxTab('blocks');
                        }
                      }}
                      onLearnBlocksGuided={() => {
                        enterGuidedBlocks();
                        setCoachDone(false);
                      }}
                      onOpenTemplates={() => setPrimaryTab('templates')}
                    />
                  ) : (
                    <ScratchCanvas
                      store={store}
                      snapshot={snapshot}
                      externalDrag={dragSession}
                      onUpdateExternalDrag={setDragSession}
                      onStartBlockDrag={(block, e) => setDragSession(createBlockDragSession(block, e))}
                      onOpenCommandPalette={() => setDialog('search')}
                      onSwitchToSimpleMode={() => {
                        if (isWideMode) {
                          updateGlobalLayout((prev) => ({ ...prev, viewMode: 'simple' }));
                        } else {
                          setAuxTab('simple');
                        }
                      }}
                      onOpenPaletteCompact={() => setPaletteOpenInCompact((v) => !v)}
                      onOpenGuidedTutorial={openGuidedTutorial}
                    />
                  )}

                  {/* Non-blocking 5-step Interactive Guided Tutorial */}
                  {!sketch.open && !hasModalDrawerOpen && (
                    <OnboardingCoachMark
                      visible={!coachDone}
                      onDismiss={dismissCoach}
                      onOpenBlocks={() => {
                        if (isWideMode) updateGlobalLayout((prev) => ({ ...prev, viewMode: 'blocks' }));
                        else setAuxTab('blocks');
                      }}
                      onOpenGuidedBlocks={enterGuidedBlocks}
                      onOpenPalette={() => {
                        enterGuidedBlocks();
                        setPaletteOpenInCompact(true);
                      }}
                      onOpenQuests={openLearningQuests}
                    />
                  )}
                </div>
              )}

              {/* Right Preview Stage (Collapsible + Draggable in BOTH wide and aux_pane modes; fixes BUG-3) */}
              {(isWideMode || auxLayout.auxTab !== 'blocks' || sketch.open) && (
                <div
                  className={`cs-stage-host ${!sketch.open && effectiveStageCollapsed ? 'cs-stage-host--collapsed' : ''} ${
                    !isWideMode && auxLayout.auxTab === 'preview' ? 'cs-stage-host--aux-full' : ''
                  }`}
                  style={
                    !isWideMode
                      ? ({ '--cs-dock-stage-h': sketch.open ? '224px' : `${auxLayout.dockStageHeight}px` } as React.CSSProperties)
                      : undefined
                  }
                >
                  {isWideMode && !sketch.open && !effectiveStageCollapsed && (
                    <div
                      className="cs-v-resizer cs-v-resizer--stage"
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="拖拽调整预览舞台宽度（双击复位）"
                      title="拖拽调整宽度 · 双击复位"
                      onDoubleClick={() =>
                        updateGlobalLayout((prev) => ({ ...prev, stageWidth: DEFAULT_STAGE_WIDTH }))
                      }
                      onPointerDown={(e) => {
                        e.preventDefault();
                        resizeStateRef.current = {
                          axis: 'stage-x',
                          startX: e.clientX,
                          startSize: globalLayout.stageWidth,
                        };
                      }}
                    />
                  )}

                  {isWideMode && !sketch.open && effectiveStageCollapsed ? (
                    <div className="cs-stage-collapsed-rail" data-stage-collapsed-rail="true">
                      <button
                        type="button"
                        className="cs-stage-rail-btn"
                        data-stage-action="expand-stage"
                        title="展开右侧预览舞台"
                        aria-label="展开右侧预览舞台"
                        onClick={toggleStageCollapsed}
                      >
                        <UiIcon name="image" size={14} />
                        <span className="cs-stage-rail-label">预览</span>
                      </button>
                    </div>
                  ) : sketch.open ? (
                    <LiveSketchPreview
                      variant={isWideMode ? 'wide' : 'dock'}
                      phase={sketch.phase}
                      image={sketch.image}
                      previous={sketch.previous}
                      detail={sketch.detail}
                    />
                  ) : (
                    <PreviewStagePanel
                      peek={peek}
                      onDoctor={() => setDialog('doctor')}
                      variant={isWideMode ? 'wide' : 'dock'}
                      store={store}
                      snapshot={snapshot}
                      collapsed={effectiveStageCollapsed}
                      onToggleCollapsed={toggleStageCollapsed}
                      onFloatWindow={handleFloatStage}
                      onPopoutWindow={handlePopoutStage}
                      {...(onToggleFullscreen ? { onToggleFullscreen } : {})}
                      onSelectJobBroadcast={(jobId) => broadcastRef.current?.selectJob(jobId)}
                    />
                  )}

                  {!isWideMode && !sketch.open && !effectiveStageCollapsed && auxLayout.auxTab === 'simple' && (
                    <div
                      className="cs-stage-resizer"
                      role="separator"
                      aria-orientation="horizontal"
                      aria-label="拖拽调整预览舞台高度"
                      onPointerDown={(e) => {
                        e.preventDefault();
                        resizeStateRef.current = {
                          axis: 'dock-y',
                          startY: e.clientY,
                          startSize: auxLayout.dockStageHeight,
                        };
                      }}
                    />
                  )}
                </div>
              )}
            </div>
          )}

          {/* Floating PiP Stage */}
          <FloatingPipStage
            store={store}
            snapshot={snapshot}
            onPopoutWindow={handlePopoutStage}
            onSelectJobBroadcast={(jobId) => broadcastRef.current?.selectJob(jobId)}
          />

          {/* Drawers & Full-Page Settings */}
          <Drawer open={snapshot.lora.open}><LoraSearchDrawer store={store} snapshot={snapshot} /></Drawer>
          <Drawer open={snapshot.training.open}><TrainingStudioDrawer store={store} snapshot={snapshot} /></Drawer>
          <Drawer open={snapshot.env.open}>
            <EnvironmentSetupDrawer store={store} snapshot={snapshot} fullPage={isWideMode} />
          </Drawer>
          <Drawer open={snapshot.workflowDoctor.open}><WorkflowDoctorDrawer store={store} snapshot={snapshot} /></Drawer>
          <Drawer open={snapshot.gallery.open}><GalleryDrawer store={store} snapshot={snapshot} /></Drawer>
          <Drawer open={snapshot.sweep.open}><BatchSweepDrawer store={store} snapshot={snapshot} /></Drawer>
          <Drawer open={snapshot.inpaintModal.open}><InpaintMaskModal store={store} snapshot={snapshot} /></Drawer>
        </div>
      </Coach.Provider>
    </LearningModeContext.Provider>
  );
}
