import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { resolveHardwareTierId } from '../../compiler/index.js';
import { BLOCK_CATALOG, inferWorkspaceChainArch } from '../../shared/index.js';
import {
  createStageBroadcastBridge,
  detectCurrentDarkTheme,
  openPopoutStage,
  type StageBroadcastBridge,
} from '../stage/index.js';
import { getActiveChainIds, getSharedStudioStore } from '../store/index.js';
import { type PaletteTileSpec } from './BlockPalette.js';
import { type DragSessionState } from './ScratchCanvas.js';
import { getCoachContext, useCoachValue } from './LearningCoach.js';
import { type DirectorTab } from '../director/DirectorBoardDrawer.js';
import { getLearningModeContext } from './LearningMode.js';
import { useLiveSketch } from '../sketch/use-live-sketch.js';
import { useOnboarding } from './use-onboarding.js';
import { type WorkbenchPrimaryTab } from './workbench-layout.js';
import { useWorkbenchLayout } from './use-workbench-layout.js';
import { companionPrompt } from './CompanionPrompt.js';
import type { ComfyScratchWorkbenchProps } from './ComfyScratchWorkbench.js';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type DeferredPanelProps = { readonly open: boolean; readonly children: React.ReactNode };
function DeferredPanel({ open, children }: DeferredPanelProps): React.ReactElement | null {
  const mounted = useRef(open);
  if (open) mounted.current = true;
  return mounted.current ? <>{children}</> : null;
}

export function useWorkbench({
  mode,
  store: injectedStore,
  onFloatWindow,
  onPopoutWindow,
  onToggleFullscreen,
}: ComfyScratchWorkbenchProps) {
  const store = injectedStore ?? getSharedStudioStore();
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const { session: sketchSession, view: sketch, gate: sketchGate, canPreview: sketchCanPreview } = useLiveSketch(store, snapshot);

  const {
    root, isWideMode, paletteAsSheet, paletteOpenInCompact, setPaletteOpenInCompact,
    globalLayout, auxLayout, updateGlobalLayout, setAuxTab, paneId, dividerProps, paletteWidth, stageWidth,
  } = useWorkbenchLayout(mode);
  const [primaryTab, setPrimaryTab] = useState<WorkbenchPrimaryTab>('studio');

  const [dragSession, setDragSession] = useState<DragSessionState | null>(null);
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
  const broadcastRef = useRef<StageBroadcastBridge | null>(null);
  const sketchHadFocus = useRef(false);

  const studioVisible = primaryTab === 'studio' && !sketch.open;
  const onboarding = useOnboarding(
    store, snapshot,
    studioVisible && (isWideMode ? globalLayout.viewMode : auxLayout.auxTab) === 'blocks',
    studioVisible && (isWideMode ? !globalLayout.stageCollapsed : auxLayout.auxTab === 'preview'),
    root,
  );
  const { dispatch, observe } = onboarding;

  const enterGuidedBlocks = useCallback(() => {
    setPrimaryTab('studio');
    if (isWideMode) {
      updateGlobalLayout((prev) => ({ ...prev, viewMode: 'blocks' }));
    } else {
      setAuxTab('blocks');
    }
    if (!store.getSnapshot().learningMode) {
      store.toggleLearningMode();
    }
  }, [isWideMode, store, setAuxTab, updateGlobalLayout]);

  const openGuidedTutorial = useCallback(() => {
    if (store.getSnapshot().env.open) store.closeEnvDrawer();
    const lessons = root.current?.querySelector<HTMLDetailsElement>('.cs-lessons');
    if (lessons) lessons.open = false;
    setQuestsOpenOnce(false);
    setPrimaryTab('studio');
    setAuxTab('simple');
    dispatch('restart');
  }, [store, root, setAuxTab, dispatch]);

  const openLearningQuests = useCallback(() => {
    enterGuidedBlocks();
    const lessons = root.current?.querySelector<HTMLDetailsElement>('.cs-lessons');
    if (lessons) lessons.open = true;
    setQuestsOpenOnce(true);
    observe('quests');
  }, [enterGuidedBlocks, root, observe]);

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

  // Keep the studio mounted. A settings refresh can remeasure the blocks behind it.
  useIsomorphicLayoutEffect(() => {
    const el = root.current;
    if (!snapshot.env.open || !el) return;
    const previous = document.activeElement;
    const offsets = [...el.querySelectorAll<HTMLElement>(
      '.cs-simple-panel,.cs-canvas-surface,.cs-stage-panel,.cs-tpl-scroll',
    )].map(node => ({ node, top: node.scrollTop }));
    const restore = () => {
      for (const { node, top } of offsets) if (node.isConnected) node.scrollTop = top;
    };
    el.querySelector<HTMLElement>('[data-env-tab][aria-selected="true"]')?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && el.contains(previous)) previous.focus({ preventScroll: true });
      restore();
    };
  }, [snapshot.env.open]);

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

  useEffect(() => {
    if (!hasModalDrawerOpen) return;
    root.current?.querySelector('.cs-preset-dropdown')?.removeAttribute('open');
    setRunMenuOpen(false);
    computeMenuRef.current?.querySelector('details')?.removeAttribute('open');
    root.current?.querySelector('.cs-canvas-tools')?.removeAttribute('open');
  }, [hasModalDrawerOpen]);

  useEffect(() => {
    if (primaryTab !== 'studio' || sketch.open || globalLayout.viewMode !== 'blocks') {
      setPaletteOpenInCompact(false);
    }
  }, [primaryTab, sketch.open, globalLayout.viewMode, setPaletteOpenInCompact]);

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
      if (target === document.body && [...document.querySelectorAll<HTMLElement>('.cs-studio-root[data-cs-mode]')]
        .find(node => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden') !== el) return;
      if (target && target !== document.body && !el.contains(target)) return;
      // Canvas keystrokes must never submit the main queue, including synthetic pen events.
      if (target?.closest('[data-sketch-panel]') ||
          (e.target instanceof Element && e.target.closest('[data-sketch-panel]'))) return;
      if (dialog && e.key === 'Escape') { setDialog(undefined); return; }
      if (hasModalDrawerOpen || el.querySelector('[role="dialog"]')) return;

      if (e.key === 'Escape') {
        const menu = el.querySelector<HTMLDetailsElement>('.cs-preset-dropdown[open],.cs-compute-details[open],.cs-canvas-tools[open],.cs-story-menu[open]');
        if (menu) {
          e.preventDefault();
          menu.open = false;
          menu.querySelector('summary')?.focus();
          return;
        }
        if (paletteOpenInCompact || computeMenuOpen || runMenuOpen) return;
      }

      // Esc aborts active running job when no modal is open
      if (e.key === 'Escape') {
        const activeJob = store.getSnapshot().jobs.find((j) => j.status === 'running' || j.status === 'submitting');
        if (activeJob) {
          e.preventDefault();
          void store.cancelJob(activeJob.jobId);
          return;
        }
      }

      if (target?.closest('input,textarea,select,[contenteditable]')) {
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

  const { workspace } = snapshot;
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

  const showPaletteInWide =
    !paletteAsSheet &&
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
    const paletteCol = showPaletteInWide ? paletteWidth + 'px' : '0px';
    const stageCol = globalLayout.stageCollapsed ? '36px' : stageWidth + 'px';
    return {
      '--cs-palette-col': paletteCol,
      '--cs-stage-col': stageCol,
    } as React.CSSProperties;
  }, [isWideMode, sketch.open, showPaletteInWide, paletteWidth, globalLayout.stageCollapsed, stageWidth]);

  const effectiveStageCollapsed = isWideMode ? globalLayout.stageCollapsed : false;
  const toggleStageCollapsed = useCallback(() => {
    updateGlobalLayout(prev => ({ ...prev, stageCollapsed: !prev.stageCollapsed, focusCanvas: false }));
  }, [updateGlobalLayout]);

  return {
    store, snapshot, sketchSession, sketch, sketchGate,
    sketchCanPreview, globalLayout, auxLayout, onboarding, primaryTab,
    setPrimaryTab, dragSession, setDragSession, paletteOpenInCompact, setPaletteOpenInCompact,
    computeMenuOpen, setComputeMenuOpen, runMenuOpen, setRunMenuOpen, externalFileDragOver,
    setExternalFileDragOver, director, setDirector, dialog, setDialog,
    peek, questsOpenOnce, fileDragDepthRef, computeMenuRef, runMenuRef,
    paneId, dividerProps, broadcastRef, root, updateGlobalLayout,
    enterGuidedBlocks, openGuidedTutorial, openLearningQuests, toggleFocusCanvas, Drawer,
    Coach, coach, hasModalDrawerOpen, handleFloatStage, handlePopoutStage,
    workspace, activeTier, activeChainArch, prompt, handleQuickInsertTile,
    hasExternalFilePayload, LearningModeContext, isWideMode, paletteAsSheet, showPaletteInWide, wideBodyStyle,
    effectiveStageCollapsed, toggleStageCollapsed, setAuxTab,
  };
}
