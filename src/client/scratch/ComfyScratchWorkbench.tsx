import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { resolveHardwareTierId } from '../../compiler/index.js';
import { collectActiveWorkflowTopology } from '../../compiler/guardrails.js';
import { expandCustomMacroGroups } from '../../compiler/macro-expander.js';
import { expandWorkspaceMacros, normalizeDanbooruTags } from '../../compiler/presets.js';
import type { ScratchWorkspaceAst } from '../../shared/index.js';
import {
  BLOCK_CATALOG,
  HARDWARE_TIER_PRESETS,
  QUICK_STYLE_PRESETS,
  inferWorkspaceChainArch,
  type BackendProcessState,
  type HealthSnapshotPayload,
  type HardwareTierId,
  type QuickStylePresetId,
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
import { stripEmoji, stripLeadingEmoji } from './display-copy.js';
import { LiveSketchPad } from '../sketch/LiveSketchPad.js';
import { LiveSketchPreview } from '../sketch/LiveSketchPreview.js';
import { useLiveSketch } from '../sketch/use-live-sketch.js';

export interface ComfyScratchWorkbenchProps {
  readonly mode: 'right-dock' | 'main-wide';
  readonly store?: StudioStore;
  readonly onFloatWindow?: () => void;
  readonly onPopoutWindow?: () => void;
  readonly onToggleFullscreen?: () => void;
}

const HARDWARE_TIER_ORDER: readonly HardwareTierId[] = [
  'safe_720p',
  'balanced_864p',
  'high_1080p',
];

const QUICK_PRESET_ORDER: readonly QuickStylePresetId[] = [
  'break_dimension_cinema_lighting',
  'delicate_brush_anime_wallpaper',
];

function formatBackendStateZh(
  state: BackendProcessState,
  health?: HealthSnapshotPayload,
): string {
  if (health?.ownershipMode === 'external_attached') {
    return '已附着 :8188';
  }
  switch (state) {
    case 'cold_stopped':
      if (health?.simulatorMode === 'rx9070xt_twin') {
        return '零显存沙盒';
      }
      return health?.distroKind === 'akibanzu_launcher'
        ? '待机 · 秋叶包'
        : '待机 (0MB)';
    case 'starting':
      return '冷启中…';
    case 'ready_idle':
      return '就绪空闲';
    case 'executing':
      return '生成中…';
    case 'deadlocked':
      return '静默卡死';
    case 'restarting':
      return '重启恢复中…';
    case 'error':
      return '后端异常';
  }
}

// Keep drawer forms alive after first use, but let the close render disarm listeners.
// Closed drawers do not pay for telemetry or unrelated workspace updates.
type DeferredPanelProps = { open: boolean; children: React.ReactElement };
function DeferredPanel({ open, children }: DeferredPanelProps): React.ReactElement | null {
  const [visited, setVisited] = useState(open);
  useEffect(() => { if (open) setVisited(true); }, [open]);
  return open || visited ? children : null;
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
  // Keep trailing commas / IME preedit locally until a different value arrives from the canvas.
  const [draft, setDraft] = useState(value);
  const echo = useRef(value);
  const composing = useRef(false);
  const publish = (raw:string) => {
    const normalized = tags ? normalizeDanbooruTags([], raw.replace(/、/g, ',')).join(', ') : raw;
    if (normalized === echo.current) return;
    echo.current = normalized;
    onEdit(normalized);
  };
  useEffect(() => {
    if (value !== echo.current) { echo.current = value; setDraft(value); }
  }, [value]);
  return <label className="cs-compact-prompt" style={{display:'flex', gap:6, alignItems:'center', padding:'4px 8px', flexShrink:0}}>
    <span style={{whiteSpace:'nowrap', fontSize:12}}>{label}{editable ? '' : ' · 只读'}</span>
    <textarea rows={2} aria-label={'侧栏' + label} readOnly={!editable} className="cs-well-textarea"
      style={{minWidth:0, minHeight:38, height:44, flex:1, resize:'none',
        color:'var(--cs-text-primary)',background:'var(--cs-surface-elevated)'}} value={draft}
      onCompositionStart={()=>{composing.current=true;}}
      onCompositionEnd={e=>{composing.current=false; publish(e.currentTarget.value);}}
      onBlur={()=>{if (!composing.current) setDraft(echo.current);}}
      onChange={event => {
        const raw = event.currentTarget.value;
        setDraft(raw);
        if (!composing.current) publish(raw);
      }} />
  </label>;
}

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
  const [dragSession, setDragSession] = useState<DragSessionState | null>(null);
  const [paletteOpenInCompact, setPaletteOpenInCompact] = useState(false);
  const [stageCollapsedInDock, setStageCollapsedInDock] = useState(false);
  const [dockStageHeight, setDockStageHeight] = useState(296);
  const [saveFormOpen, setSaveFormOpen] = useState(false);
  const [draftPresetTitle, setDraftPresetTitle] = useState('');
  const [draftPresetSummary, setDraftPresetSummary] = useState('');
  const [savePresetBusy, setSavePresetBusy] = useState(false);
  const [savePresetError, setSavePresetError] = useState<string | null>(null);
  const [computeMenuOpen, setComputeMenuOpen] = useState(false);
  const [runMenuOpen, setRunMenuOpen] = useState(false);
  const [externalFileDragOver, setExternalFileDragOver] = useState(false);
  const fileDragDepthRef = useRef(0);
  const computeMenuRef = useRef<HTMLDivElement | null>(null);
  const runMenuRef = useRef<HTMLDivElement | null>(null);
  const resizeStateRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const broadcastRef = useRef<StageBroadcastBridge | null>(null);

  const root = useRef<HTMLDivElement>(null);
  const sketchHadFocus = useRef(false);
  useLayoutEffect(() => {
    if (sketch.open) {
      sketchHadFocus.current = true;
      root.current?.querySelector<HTMLElement>('[data-sketch-canvas]')?.focus();
    } else if (sketchHadFocus.current) {
      sketchHadFocus.current = false;
      root.current?.querySelector<HTMLElement>('[data-action="open-run-menu"],[data-action="fix-guardrails"]')?.focus();
    }
  }, [sketch.open]);
  const [director,setDirector]=useState<DirectorTab>();
  const [dialog,setDialog] = useState<'search'|'doctor'|'workshop'>();
  const [peek,setPeek] = useState(false);
  const Drawer = useMemo(() => React.memo(DeferredPanel, (before, after) => !before.open && !after.open), []);
  const Coach = getCoachContext();
  const coach = useCoachValue({store,snapshot});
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
    if (!computeMenuOpen) return undefined;
    const onPointerDown = (e: PointerEvent) => {
      const wrap = computeMenuRef.current;
      if (wrap && !wrap.contains(e.target as Node)) {
        setComputeMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !hasModalDrawerOpen) {
        setComputeMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [computeMenuOpen, hasModalDrawerOpen]);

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

  // Dock palette sheet overlays the canvas: slide it away once a tile drag actually starts
  const dragFromPaletteActive =
    dragSession?.active === true && dragSession.payload.source === 'palette';
  useEffect(() => {
    if (dragFromPaletteActive) setPaletteOpenInCompact(false);
  }, [mode, dragFromPaletteActive]);

  // Connect reference-counted Host SSE stream while mounted
  useEffect(() => {
    return store.connect();
  }, [store]);

  // Cross-window BroadcastChannel sync (theme + selected stage job) with same-origin Pop-out Stage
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

  // Resizable top preview stage height in narrow right-dock mode (220px ~ 360px, DESIGN_TOKENS.md §5.1)
  useEffect(() => {
    const handleMove = (e: PointerEvent) => {
      const resize = resizeStateRef.current;
      if (!resize) return;
      const next = Math.max(220, Math.min(440, resize.startHeight + (e.clientY - resize.startY)));
      setDockStageHeight(next);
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
  }, []);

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

  // Global keyboard shortcuts for Undo (Ctrl+Z) & Redo (Ctrl+Y / Ctrl+Shift+Z)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const el = root.current;
      if (!el || !el.getClientRects().length || e.defaultPrevented || e.isComposing) return;
      const target = document.activeElement as HTMLElement | null;
      if (target===document.body && [...document.querySelectorAll<HTMLElement>('.cs-studio-root')]
        .find(node=>node.getClientRects().length && getComputedStyle(node).visibility!=='hidden')!==el) return;
      if (target && target !== document.body && !el.contains(target)) return;
      if (dialog && e.key==='Escape') { setDialog(undefined); return; }
      if (hasModalDrawerOpen || saveFormOpen || el.querySelector('[role="dialog"]')) return;
      if (target?.closest('input,textarea,select,[contenteditable],[data-sketch-panel]')) return;
      if (e.code==='Space' && !target?.closest('button,summary') && !paletteOpenInCompact && !computeMenuOpen && !runMenuOpen) {
        e.preventDefault();setPeek(true);return;
      }
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.key.toLowerCase()==='k') { e.preventDefault();setDialog('search');return; }
      if (e.key.toLowerCase()==='d') {
        e.preventDefault();
        if (!e.repeat) store.cloneSelected(target?.closest<HTMLElement>('[data-block-id]')?.dataset.blockId);
        return;
      }
      if (e.key==='Enter') {
        e.preventDefault();
        const current=store.getSnapshot();
        if (!e.repeat && current.compiled.ok && !current.isSubmitting && !current.training.open && !current.lora.open) {
          if (sketch.open) sketchSession.closePanel();
          void store.submitGenerate();
        }
        else if (!current.compiled.ok) store.notifyStatus('请先解决主链阻断项');
        return;
      }

      const lower = e.key.toLowerCase();
      if (lower === 'z' && !e.shiftKey) {
        if (store.undo()) {
          e.preventDefault();
        }
      } else if (lower === 'y' || (lower === 'z' && e.shiftKey)) {
        if (store.redo()) {
          e.preventDefault();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    const reset = () => setPeek(false);
    const up = (e:KeyboardEvent) => { if(e.code==='Space') reset(); };
    window.addEventListener('keyup',up);
    window.addEventListener('blur',reset);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup',up);
      window.removeEventListener('blur',reset);
    };
  }, [store,dialog,hasModalDrawerOpen,saveFormOpen,paletteOpenInCompact,computeMenuOpen,runMenuOpen,sketch.open,sketchSession]);

  const { workspace, compiled, health, idleState } = snapshot;
  const activeTier = useMemo(
    () => resolveHardwareTierId(workspace.blocks[workspace.rootHatId]?.params.tier),
    [workspace],
  );
  const activeChainArch = useMemo(() => inferWorkspaceChainArch(workspace), [workspace]);
  const prompt = useMemo(() => mode === 'right-dock' ? companionPrompt(workspace) : undefined, [mode, workspace]);
  const blockErrorCount = useMemo(
    () => compiled.diagnostics.filter((d) => d.severity === 'BLOCK').length,
    [compiled.diagnostics],
  );
  const warnCount = useMemo(
    () => compiled.diagnostics.filter((d) => d.severity === 'WARN').length,
    [compiled.diagnostics],
  );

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

  const openSavePresetForm = (): void => {
    const builtInTitles = new Set(Object.values(QUICK_STYLE_PRESETS).map((p) => p.labelZh));
    if (!draftPresetTitle.trim() && workspace.title && !builtInTitles.has(workspace.title)) {
      setDraftPresetTitle(workspace.title);
    }
    setSavePresetError(null);
    setSaveFormOpen(true);
  };

  const handleSubmitSavePreset = async (): Promise<void> => {
    if (savePresetBusy) return;
    setSavePresetBusy(true);
    setSavePresetError(null);
    try {
      const res = await store.saveCurrentAsCustomPreset({
        labelZh: draftPresetTitle,
        ...(draftPresetSummary.trim() ? { summaryZh: draftPresetSummary } : {}),
      });
      if (res.ok) {
        setSaveFormOpen(false);
        setDraftPresetTitle('');
        setDraftPresetSummary('');
      } else {
        setSavePresetError(res.error ?? '保存模板失败');
      }
    } finally {
      setSavePresetBusy(false);
    }
  };

  const hasExternalFilePayload = (e: React.DragEvent): boolean =>
    Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const LearningModeContext = getLearningModeContext();

  return (
    <LearningModeContext.Provider value={snapshot.learningMode}>
    <Coach.Provider value={coach}>
    <div ref={root}
      className={`cs-studio-root cs-studio-root--${mode}`}
      onClickCapture={event=>{
        const tab=(event.target as Element).closest<HTMLElement>('[data-director-tab]')?.dataset.directorTab;
        if (tab==='pose'||tab==='camera'||tab==='regions') setDirector(tab);
      }}
      data-cs-mode={mode}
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
        if (
          lower.endsWith('.json') ||
          lower.endsWith('.png') ||
          lower.endsWith('.jpg') ||
          lower.endsWith('.jpeg') ||
          lower.endsWith('.webp')
        ) {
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
      {/* 1. Streamlined Global Control Bar (6 high-frequency controls + Compute Popover) */}
      <header className="cs-header-bar">
        <div className="cs-header-left">
          {/* Execution Gate Segmented Control */}
          <div
            className="cs-segmented"
            role="radiogroup"
            aria-label="运行门禁模式"
            title="下载线上 LoRA、扩展节点与启动炼丹始终需人工确认，不受自动模式豁免"
          >
            <button
              type="button"
              role="radio"
              aria-checked={workspace.gateMode === 'review_first'}
              data-gate-mode="review_first"
              className={`cs-seg-btn ${workspace.gateMode === 'review_first' ? 'cs-seg-btn--active' : ''}`}
              onClick={() => store.setGateMode('review_first')}
            >
              <UiIcon name="eye-check" size={13} />
              <span>先审积木再跑</span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={workspace.gateMode === 'auto_run'}
              data-gate-mode="auto_run"
              disabled={snapshot.storyboard?.tabs.some(t => t.tabId === snapshot.storyboard?.activeTabId && t.importReview === 'cspack')}
              className={`cs-seg-btn ${workspace.gateMode === 'auto_run' ? 'cs-seg-btn--active' : ''}`}
              onClick={() => store.setGateMode('auto_run')}
            >
              <UiIcon name="bolt" size={13} />
              <span>自动直出</span>
              <UiIcon name="lock" size={11} className="cs-lock-mini" />
            </button>
          </div>

          {/* 3-Tier Resolution & Stability Switcher */}
          <div className="cs-tier-switcher" role="group" aria-label="画幅与显存安全三档">
            {HARDWARE_TIER_ORDER.map((tierId) => {
              const info = HARDWARE_TIER_PRESETS[tierId];
              const selected = activeTier === tierId;
              return (
                <button
                  key={tierId}
                  type="button"
                  data-tier-btn={tierId}
                  aria-pressed={selected}
                  className={`cs-tier-btn ${selected ? 'cs-tier-btn--active' : ''}`}
                  title={info.estimatedHintZh}
                  onClick={() => store.setHardwareTier(tierId)}
                >
                  <span className="cs-tier-name">
                    {tierId === 'safe_720p' ? '保底' : tierId === 'balanced_864p' ? '中档' : '高档'}
                  </span>
                  {tierId === 'safe_720p' ? '720p' : tierId === 'balanced_864p' ? '864p' : '1080p'}
                </button>
              );
            })}
          </div>

          {/* v0.2.3 Wave 2B: one-click Beginner Learning Mode */}
          <button
            type="button"
            data-action="toggle-learning-mode"
            aria-pressed={snapshot.learningMode}
            className={`cs-learn-toggle ${snapshot.learningMode ? 'cs-learn-toggle--on' : ''}`}
            title={
              snapshot.learningMode
                ? '关闭学习模式（收起说明与引导虚影）'
                : '开启萌新学习模式：每块积木用大白话介绍自己，空槽口会告诉你该接什么'
            }
            aria-label="萌新学习模式"
            onClick={() => store.toggleLearningMode()}
          >
            <UiIcon name="graduation" size={13} />
            <span className="cs-learn-toggle-label">{snapshot.learningTier==='advanced_bilingual'?'进阶双语':'萌新学习'}</span>
            <span className="cs-learn-toggle-switch" aria-hidden="true">
              <span className="cs-learn-toggle-knob" />
            </span>
          </button>
        </div>

        <div className="cs-header-right">
          {/* Unified Engine Status + Creative Extensions + Compute Popover */}
          <div className="cs-liberation-group">
            <button
              type="button"
              className={`cs-pill cs-pill--action cs-pill--env-unified ${snapshot.env.open ? 'cs-pill--lora-open' : ''}`}
              data-action="open-env-drawer"
              title={
                health.ownershipMode === 'external_attached'
                  ? '已和平连接外部 ComfyUI（空闲仅释放缓存，不关闭外部启动器）· 点击管理环境与底座'
                  : '点击管理本地整合包、精选底座模型、扩展节点与显卡沙盒'
              }
              onClick={() => store.openEnvDrawer()}
            >
              <span className={`cs-dot cs-dot--${health.backendState}`} aria-hidden="true" />
              <span className="cs-env-pill-state">
                {formatBackendStateZh(health.backendState, health)}
              </span>
              <span className="cs-env-pill-sep cs-pill-label" aria-hidden="true">·</span>
              <span className="cs-env-pill-sub cs-pill-label">环境/底座</span>
              {snapshot.env.unreadAgentPlanCount > 0 && (
                <span className="cs-lora-unread-badge">{snapshot.env.unreadAgentPlanCount}</span>
              )}
            </button>

            <button
              type="button"
              className={`cs-pill cs-pill--action cs-pill--gallery ${snapshot.gallery.open ? 'cs-pill--lora-open' : ''}`}
              data-action="open-gallery-drawer"
              title={`持久化作品画廊（共 ${snapshot.gallery.entries.length} 件，重启不丢失，支持 A/B 卷帘对比与一键再创作）`}
              aria-label="作品画廊"
              onClick={() => store.openGalleryDrawer()}
            >
              <UiIcon name="gallery" size={13} />
              <span className="cs-pill-label">画廊</span>
              {snapshot.gallery.entries.length > 0 && (
                <span className="cs-compute-count">{snapshot.gallery.entries.length}</span>
              )}
            </button>

            <button
              type="button"
              className={`cs-pill cs-pill--action cs-pill--lora ${snapshot.lora.open ? 'cs-pill--lora-open' : ''}`}
              data-action="open-lora-drawer"
              title="多源搜索风格 LoRA（支持仅搜国内源，核对封面后再下载）"
              aria-label="搜 LoRA"
              onClick={() => store.openLoraDrawer()}
            >
              <UiIcon name="lora" size={13} />
              <span className="cs-pill-label">搜 LoRA</span>
              {snapshot.lora.unreadAgentPushCount > 0 && (
                <span className="cs-lora-unread-badge">{snapshot.lora.unreadAgentPushCount}</span>
              )}
            </button>

            <button
              type="button"
              className={`cs-pill cs-pill--action cs-pill--train ${snapshot.training.open ? 'cs-pill--train-open' : ''}`}
              data-action="open-training-drawer"
              title="训练专属风格 / 角色 LoRA（默认云端，开始前需你审批）"
              aria-label="炼丹"
              onClick={() => store.openTrainingDrawer()}
            >
              <UiIcon name="flask" size={13} />
              <span className="cs-pill-label">炼丹</span>
              {snapshot.training.unreadAgentDraftCount > 0 && (
                <span className="cs-train-unread-badge">
                  {snapshot.training.unreadAgentDraftCount}
                </span>
              )}
            </button>

            {/* Consolidated Compute, VRAM & Idle Queue Popover */}
            <div className="cs-compute-menu-wrap" ref={computeMenuRef}>
              <button
                type="button"
                data-action="toggle-compute-menu"
                aria-expanded={computeMenuOpen}
                className={`cs-pill cs-pill--action ${
                  idleState.awayModeEnabled || computeMenuOpen ? 'cs-pill--idle-on' : ''
                }`}
                title="显存释放与闲时队列"
                aria-label="算力与闲时队列"
                onClick={() => setComputeMenuOpen((v) => !v)}
              >
                <UiIcon name="sliders" size={13} />
                <span className="cs-pill-label">算力</span>
                {health.idleQueueDepth > 0 && (
                  <span className="cs-compute-count">{health.idleQueueDepth}</span>
                )}
                <UiIcon name="chevron-down" size={11} />
              </button>

              {computeMenuOpen && (
                <div className="cs-compute-popover" role="menu" aria-label="算力与闲时队列菜单">
                  <div className="cs-compute-pop-head">
                    <span className="cs-compute-pop-gpu">
                      {health.gpuLabel ?? '自动识别显卡'}
                    </span>
                    <span className="cs-vae-badge-inline">VAE 512/64 已锁定</span>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className="cs-compute-pop-item"
                    onClick={() => {
                      setComputeMenuOpen(false);
                      void store.purgeVramNow();
                    }}
                  >
                    <UiIcon name="broom" size={14} />
                    <div className="cs-compute-pop-text">
                      <strong>立即释放显存</strong>
                      <span>卸载已加载的模型，把显存和内存还给其他程序</span>
                    </div>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className={`cs-compute-pop-item ${
                      idleState.awayModeEnabled ? 'cs-compute-pop-item--active' : ''
                    }`}
                    onClick={() => void store.toggleAwayIdleQueue()}
                  >
                    <UiIcon name="moon" size={14} />
                    <div className="cs-compute-pop-text">
                      <strong>
                        闲时队列：{idleState.awayModeEnabled ? '已开启' : '未开启'}
                      </strong>
                      <span>
                        {health.idleQueueDepth > 0 ? `待跑 ${health.idleQueueDepth} 项 · ` : ''}离开电脑时以低优先级自动出图
                      </span>
                    </div>
                  </button>
                  {snapshot.hostCapabilities.showBuiltinSettingsTab && (
                    <button
                      type="button"
                      role="menuitem"
                      data-action="open-builtin-settings"
                      className="cs-compute-pop-item"
                      onClick={() => {
                        setComputeMenuOpen(false);
                        store.openEnvDrawer({ tab: 'settings' });
                      }}
                    >
                      <UiIcon name="wrench" size={14} />
                      <div className="cs-compute-pop-text">
                        <strong>连接、代理与密钥设置</strong>
                        <span>配置 ComfyUI 地址、代理、看门狗与脱敏 API 密钥</span>
                      </div>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Active Serial Batch Progress / Draft Approval Pill */}
          {snapshot.sweep.activeSweep?.status === 'running' && (
            <div className="cs-header-sweep-pill" data-header-sweep="running">
              <button
                type="button"
                className="cs-header-sweep-main"
                title="打开连抽与对比网格工坊查看进度"
                onClick={() => store.openSweepDrawer()}
              >
                <UiIcon name="activity" size={12} />
                <span className="cs-mono">
                  批次 {Math.min(
                    snapshot.sweep.activeSweep.totalCells,
                    (snapshot.sweep.activeSweep.currentCellIndex ?? snapshot.sweep.activeSweep.completedCount) + 1,
                  )} / {snapshot.sweep.activeSweep.totalCells}
                </span>
              </button>
              <button
                type="button"
                data-action="cancel-active-sweep"
                className="cs-header-sweep-stop"
                title="停止剩余格并释放显存"
                aria-label="停止剩余格"
                onClick={() => void store.cancelBatchSweep()}
              >
                <UiIcon name="stop" size={10} />
                <span>停止</span>
              </button>
            </div>
          )}
          {snapshot.sweep.activeSweep?.status === 'draft_awaiting_approval' && (
            <button
              type="button"
              className="cs-header-sweep-draft-pill"
              data-header-sweep="draft"
              title="查看并人工确认批次草案"
              onClick={() => store.openSweepDrawer()}
            >
              <UiIcon name="shield" size={12} />
              <span>批次待确认（{snapshot.sweep.activeSweep.totalCells} 格）</span>
            </button>
          )}

          {/* Primary Split Generate / Batch Sweep Menu / Guardrail Fix Action */}
          <div className="cs-run-group" ref={runMenuRef}>
            {!compiled.ok ? (
              <button
                type="button"
                data-action="fix-guardrails"
                className="cs-run-btn cs-run-btn--blocked"
                title={`${blockErrorCount} 项参数冲突，点击一键修复`}
                onClick={() => store.fixGuardrails()}
              >
                <UiIcon name="wrench" size={12} />
                <span className="cs-run-blocked-count">{blockErrorCount} 项参数冲突 · </span>
                <span>一键修复</span>
              </button>
            ) : (
              <div className="cs-run-split">
                <button
                  type="button"
                  data-action="run-generate"
                  disabled={snapshot.isSubmitting}
                  className={`cs-run-btn cs-run-btn--split-main ${
                    warnCount > 0 ? 'cs-run-btn--warn' : 'cs-run-btn--ready'
                  }`}
                  onClick={() => {
                    if (sketch.open) sketchSession.closePanel();
                    void store.submitGenerate('normal');
                  }}
                >
                  <UiIcon name="play" size={11} />
                  <span>
                    {snapshot.isSubmitting
                      ? '提交中…'
                      : warnCount > 0
                        ? `生成（${warnCount} 项提示）`
                        : '生成'}
                  </span>
                </button>
                <button
                  type="button"
                  data-action="open-run-menu"
                  disabled={snapshot.isSubmitting}
                  className={`cs-run-btn cs-run-btn--split-idle ${
                    warnCount > 0 ? 'cs-run-btn--warn' : 'cs-run-btn--ready'
                  }`}
                  title="展开连抽、X/Y 参数对比网格、草图与闲时队列"
                  aria-label="展开生成与批量连抽菜单"
                  aria-expanded={runMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => {
                    setComputeMenuOpen(false);
                    setRunMenuOpen((v) => !v);
                  }}
                >
                  <UiIcon name="chevron-down" size={13} />
                  {snapshot.sweep.unreadAgentDraftCount > 0 && (
                    <span className="cs-run-menu-dot" aria-hidden="true" />
                  )}
                </button>
              </div>
            )}

            {runMenuOpen && compiled.ok && (
              <div
                className="cs-run-menu-popover"
                role="menu"
                aria-label="批量连抽与参数对比菜单"
                data-run-menu="true"
              >
                <div className="cs-run-menu-section-label">串行安全抽卡（严格 batch_size=1）</div>
                {([2, 4, 8] as const).map((cnt) => (
                  <button
                    key={cnt}
                    type="button"
                    role="menuitem"
                    data-action={`quick-seed-${cnt}`}
                    className="cs-run-menu-item"
                    disabled={snapshot.sweep.activeSweep?.status === 'running'}
                    onClick={() => {
                      setRunMenuOpen(false);
                      if (sketch.open) sketchSession.closePanel();
                      void store.quickSeedDraw(cnt, 'normal');
                    }}
                  >
                    <UiIcon name="dice" size={13} />
                    <div className="cs-run-menu-text">
                      <strong>{cnt} 连抽（串行安全）</strong>
                      <span>逐张单潜空间出图 · 自动避开死锁 Seed</span>
                    </div>
                  </button>
                ))}

                <div className="cs-run-menu-sep" />

                <button
                  type="button"
                  role="menuitem"
                  data-action="open-sweep-xy"
                  className="cs-run-menu-item"
                  onClick={() => {
                    setRunMenuOpen(false);
                    store.openSweepDrawer('xy_grid');
                  }}
                >
                  <UiIcon name="table" size={13} />
                  <div className="cs-run-menu-text">
                    <strong>X/Y 参数对比网格工坊…</strong>
                    <span>步数/CFG/LoRA/重绘/画幅对照 + PNG 总览海报</span>
                  </div>
                </button>

                <div className="cs-run-menu-sep" />

                <button
                  type="button"
                  role="menuitem"
                  data-action="open-live-sketch"
                  className="cs-run-menu-item"
                  onClick={() => {
                    setRunMenuOpen(false);
                    setPaletteOpenInCompact(false);
                    setPeek(false);
                    sketchSession.openPanel();
                  }}
                >
                  <UiIcon name="brush" size={13} />
                  <div className="cs-run-menu-text">
                    <strong>草图画板…</strong>
                    <span>先在本地绘制，再选择单帧预览或开启实时预览</span>
                  </div>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  data-action="enqueue-idle"
                  className="cs-run-menu-item"
                  onClick={() => {
                    setRunMenuOpen(false);
                    if (sketch.open) sketchSession.closePanel();
                    void store.submitGenerate('idle');
                  }}
                >
                  <UiIcon name="clock" size={13} />
                  <div className="cs-run-menu-text">
                    <strong>加入闲时队列（单张）</strong>
                    <span>离开电脑时以低优先级错峰出图</span>
                  </div>
                </button>
              </div>
            )}
          </div>

          {/* Window / Stage Controls */}
          <div className="cs-window-actions">
              <button
                type="button"
                data-header-action="toggle-palette"
                className={`cs-icon-head-btn cs-palette-toggle-btn ${paletteOpenInCompact ? 'cs-icon-head-btn--active' : ''}`}
                title={paletteOpenInCompact ? '收起积木箱' : '打开积木箱'}
                aria-label={paletteOpenInCompact ? '收起积木箱' : '打开积木箱'}
                aria-pressed={paletteOpenInCompact}
                onClick={() => setPaletteOpenInCompact((v) => !v)}
              >
                <UiIcon name="grid" size={14} />
              </button>
            <button
              type="button"
              className={`cs-icon-head-btn ${snapshot.pipStageOpen ? 'cs-icon-head-btn--active' : ''}`}
              data-header-action="float"
              title="画中画浮窗"
              aria-label="画中画浮窗"
              onClick={handleFloatStage}
            >
              <UiIcon name="pip" size={14} />
            </button>
            <button
              type="button"
              className="cs-icon-head-btn"
              data-header-action="popout"
              title="在独立窗口中预览"
              aria-label="在独立窗口中预览"
              onClick={handlePopoutStage}
            >
              <UiIcon name="popout" size={14} />
            </button>
            {onToggleFullscreen && (
              <button
                type="button"
                className="cs-icon-head-btn"
                data-header-action="fullscreen"
                title="全屏"
                aria-label="全屏"
                onClick={onToggleFullscreen}
              >
                <UiIcon name="fullscreen" size={14} />
              </button>
            )}
          </div>
        </div>
      </header>
      {prompt && <CompactPrompt key={workspace.workspaceId + ':' + prompt.id + ':' + prompt.key}
        value={prompt.value} label={prompt.label} tags={prompt.tags} editable={prompt.editable}
        onEdit={raw => { if (prompt.editable) store.updateBlockParam(prompt.id, prompt.key,
          prompt.tags ? raw.split(/,\s*/).filter(Boolean) : raw); }} />}
      <StoryboardTabsBar store={store} snapshot={snapshot} search={()=>setDialog('search')} workshop={()=>setDialog('workshop')}/>
      {dialog==='workshop' && <StorySheetWorkshopModal store={store} snapshot={snapshot} close={()=>setDialog(undefined)}/>}
      {snapshot.learningMode && <LearningQuestsPanel store={store} snapshot={snapshot} onDoctor={()=>setDialog('doctor')}/>}
      {dialog==='doctor' && <SymptomDoctorModal store={store} snapshot={snapshot} close={()=>setDialog(undefined)}/>}
      {director && <DirectorBoardDrawer workspace={workspace} initialTab={director} close={()=>setDirector(undefined)}
        apply={edit=>store.applyDirector(edit)}/>}
      {dialog==='search' && <CommandPaletteModal store={store} snapshot={snapshot} director={setDirector} doctor={()=>setDialog('doctor')}
        workshop={()=>setDialog('workshop')}
        close={()=>setDialog(old=>old==='search'?undefined:old)}/>}

      {/* T011: Smart Non-Intrusive First-Time Local Onboarding Guidance Banner */}
      {health.simulatorMode === 'rx9070xt_twin' &&
        !snapshot.env.bannerDismissed &&
        (health.hasExistingLocalDistro || health.canBootstrapLocalGpu) && (
          <div className="cs-env-guidance-banner" data-testid="env-guidance-banner">
            <div className="cs-env-guidance-text">
              <UiIcon name={health.hasExistingLocalDistro ? 'folder' : 'cpu'} size={14} />
              {health.hasExistingLocalDistro ? (
                <span>检测到本机已安装 ComfyUI 整合包，支持 0 流量原位接入共享模型</span>
              ) : (
                <span>
                  检测到本机显卡 <strong>{health.gpuLabel ?? '可用独显'}</strong>，可一键部署本地生图引擎与精选底座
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

      {/* 2. Quick Style & Persistent Custom Template Strip (DESIGN_TOKENS.md §4.2 + T010) */}
      <section className="cs-preset-strip" aria-label="风格预设与自定义模板库">
        <button className="cs-preset-card" onClick={()=>void store.recipe()}>导出 .csrecipe.json</button>
        {QUICK_PRESET_ORDER.map((presetId) => {
          const preset = QUICK_STYLE_PRESETS[presetId];
          const selected = snapshot.activePresetId === presetId;
          const isKrea = preset.arch === 'krea2';
          return (
            <button
              key={presetId}
              type="button"
              data-preset-card={presetId}
              aria-pressed={selected}
              className={[
                'cs-preset-card',
                isKrea ? 'cs-preset-card--krea2' : 'cs-preset-card--illustrious',
                selected ? 'cs-preset-card--active' : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onClick={() => store.applyQuickPreset(presetId)}
            >
              <div className="cs-preset-card-top">
                <strong className="cs-preset-card-title">{stripLeadingEmoji(preset.labelZh)}</strong>
                <span className={`cs-arch-pill cs-arch-pill--${preset.arch}`}>
                  {isKrea ? 'KREA 2 · 自然语言' : 'ILLUSTRIOUS · TAGS'}
                </span>
              </div>
              <div className="cs-preset-card-desc" title={stripEmoji(preset.summaryZh)}>
                {stripEmoji(preset.summaryZh)}
              </div>
            </button>
          );
        })}

        {snapshot.customPresets.map((preset) => {
          const selected = snapshot.activePresetId === preset.presetId;
          const isKrea = preset.arch === 'krea2';
          return (
            <div key={preset.presetId} className="cs-preset-card-wrap">
              <button
                type="button"
                data-preset-card={preset.presetId}
                data-preset-custom="true"
                aria-pressed={selected}
                className={[
                  'cs-preset-card',
                  'cs-preset-card--custom',
                  isKrea ? 'cs-preset-card--krea2' : 'cs-preset-card--illustrious',
                  selected ? 'cs-preset-card--active' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => store.applyCustomPreset(preset.presetId)}
              >
                <div className="cs-preset-card-top cs-preset-card-top--custom">
                  <strong className="cs-preset-card-title">{preset.labelZh}</strong>
                  <span className="cs-preset-card-badges">
                    <span className="cs-preset-custom-pill">★ 自定义</span>
                    <span className={`cs-arch-pill cs-arch-pill--${preset.arch}`}>
                      {isKrea ? 'KREA 2' : 'ILLUSTRIOUS'}
                    </span>
                  </span>
                </div>
                <div className="cs-preset-card-desc" title={stripEmoji(preset.summaryZh)}>
                {stripEmoji(preset.summaryZh)}
              </div>
              </button>
              <button
                type="button"
                className="cs-preset-delete-btn"
                data-delete-preset={preset.presetId}
                aria-label={`删除自定义模板 ${preset.labelZh}`}
                title={`删除自定义模板「${preset.labelZh}」`}
                onClick={(e) => {
                  e.stopPropagation();
                  void store.deleteCustomPreset(preset.presetId);
                }}
              >
                <UiIcon name="close" size={11} />
              </button>
            </div>
          );
        })}

        {!saveFormOpen ? (
          <button
            type="button"
            data-action="open-save-preset"
            className="cs-preset-card cs-preset-card--add"
            title="将当前积木画布（含底座、提示词、采样参数与 LoRA 链）存为持久自定义模板"
            onClick={openSavePresetForm}
          >
            <div className="cs-preset-card-top">
              <strong className="cs-preset-card-title">
                <UiIcon name="plus" size={12} />
                存为自定义模板
              </strong>
            </div>
            <div className="cs-preset-card-desc">
              把当前底座、提示词与参数存成一张快捷卡片
            </div>
          </button>
        ) : (
          <form
            className="cs-preset-save-form"
            data-testid="save-preset-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSubmitSavePreset();
            }}
          >
            <div className="cs-preset-save-row">
              <input
                type="text"
                className="cs-preset-save-input"
                data-input="preset-title"
                placeholder="模板名称，如：雨夜电影光"
                maxLength={48}
                autoFocus
                value={draftPresetTitle}
                onChange={(e) => {
                  setDraftPresetTitle(e.target.value);
                  if (savePresetError) setSavePresetError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setSaveFormOpen(false);
                    setSavePresetError(null);
                  }
                }}
              />
              <button
                type="submit"
                data-action="confirm-save-preset"
                disabled={savePresetBusy}
                className="cs-preset-save-btn cs-preset-save-btn--primary"
              >
                {savePresetBusy ? '保存中…' : '保存'}
              </button>
              <button
                type="button"
                data-action="cancel-save-preset"
                className="cs-preset-save-btn"
                onClick={() => {
                  setSaveFormOpen(false);
                  setSavePresetError(null);
                }}
              >
                取消
              </button>
            </div>
            <input
              type="text"
              className="cs-preset-save-input cs-preset-save-input--sub"
              data-input="preset-summary"
              placeholder="备注（选填，留空将自动生成）"
              maxLength={96}
              value={draftPresetSummary}
              onChange={(e) => setDraftPresetSummary(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setSaveFormOpen(false);
                  setSavePresetError(null);
                }
              }}
            />
            {savePresetError && (
              <div className="cs-preset-save-error" role="alert">
                {savePresetError}
              </div>
            )}
          </form>
        )}

        <button
          type="button"
          data-action="open-workflow-doctor"
          className="cs-preset-card cs-preset-card--import"
          title="体检外部 ComfyUI .png 成图或 .json 工作流，自动清洗死锁红线与高危权重后安全导入画布"
          onClick={() => store.openWorkflowDoctorDrawer()}
        >
          <div className="cs-preset-card-top">
            <strong className="cs-preset-card-title">
              <UiIcon name="upload" size={12} />
              导入工作流
              {snapshot.workflowDoctor.unreadAgentReportCount > 0 && (
                <span className="cs-lora-unread-badge">
                  {snapshot.workflowDoctor.unreadAgentReportCount}
                </span>
              )}
            </strong>
          </div>
          <div className="cs-preset-card-desc">
            解析 .png 原图或 .json 并自动清洗防崩红线
          </div>
        </button>
      </section>

      {/* 3. Adaptive Workbench Body:
          - Narrow (<780px / right-dock): Top Resizable Preview Stage + Bottom Scratch Canvas
          - Wide (>=780px / main-wide or fullscreen): Left Palette + Center Scratch Canvas + Right Preview Stage */}
      <div className="cs-workbench-body" style={sketch.open ? {
        gridTemplateAreas: '"canvas stage"',
        gridTemplateColumns: 'minmax(0,1fr) minmax(300px,41%)',
      } : undefined}>
        <div
          className={`cs-stage-host ${!sketch.open && stageCollapsedInDock ? 'cs-stage-host--collapsed' : ''}`}
          style={{ '--cs-dock-stage-h': sketch.open ? '224px' : `${dockStageHeight}px` } as React.CSSProperties}
        >
          {sketch.open ? <LiveSketchPreview variant={mode === 'right-dock' ? 'dock' : 'wide'}
            phase={sketch.phase} image={sketch.image} previous={sketch.previous} detail={sketch.detail} />
          : <PreviewStagePanel peek={peek} onDoctor={()=>setDialog('doctor')}
            variant={mode === 'right-dock' ? 'dock' : 'wide'}
            store={store}
            snapshot={snapshot}
            collapsed={stageCollapsedInDock}
            onToggleCollapsed={() => setStageCollapsedInDock((v) => !v)}
            onFloatWindow={handleFloatStage}
            onPopoutWindow={handlePopoutStage}
            {...(onToggleFullscreen ? { onToggleFullscreen } : {})}
            onSelectJobBroadcast={(jobId) => broadcastRef.current?.selectJob(jobId)}
          />}
          {!sketch.open && !stageCollapsedInDock && (
            <div
              className="cs-stage-resizer"
              role="separator"
              aria-orientation="horizontal"
              aria-label="拖拽调整预览舞台高度"
              onPointerDown={(e) => {
                e.preventDefault();
                resizeStateRef.current = { startY: e.clientY, startHeight: dockStageHeight };
              }}
            />
          )}
        </div>

        {!sketch.open && <div
          className={`cs-palette-host ${
            !paletteOpenInCompact ? 'cs-palette-host--collapsed-narrow' : ''
          } ${paletteOpenInCompact ? 'cs-palette-host--sheet-open' : ''}`}
        >
          <BlockPalette macros={snapshot.customMacros} insertMacro={id=>store.insertMacro(id)}
            deleteMacro={macroId=>void store.studioAction('macros/delete',{macroId}).catch(e=>store.notifyStatus(String(e)))}
            activeCategory={snapshot.paletteCategory}
            activeChainArch={activeChainArch}
            compact={mode === 'right-dock'}
            onSelectCategory={(cat) => store.setPaletteCategory(cat)}
            onStartDragTile={(tile, e) =>
              setDragSession(createPaletteDragSession(tile, workspace, e))
            }
            onQuickInsertTile={handleQuickInsertTile}
            onAddDraftTile={(tile) =>
              store.addDetachedBlock(tile.kind, {
                arch: tile.arch,
                ...(tile.params ? { params: tile.params } : {}),
              })
            }
          />
        </div>}

        {!sketch.open && paletteOpenInCompact && (
          <div
            className="cs-palette-scrim"
            aria-hidden="true"
            onPointerDown={() => setPaletteOpenInCompact(false)}
          />
        )}

        <div className="cs-canvas-host">
          {sketch.open ? <LiveSketchPad
            variant={mode === 'right-dock' ? 'dock' : 'wide'}
            canRequestPreview={sketchCanPreview && !sketch.starting}
            liveEnabled={sketch.mode === 'live'}
            onChange={sketchSession.change}
            onManualPreview={sketchSession.manualPreview}
            onClose={sketchSession.closePanel}
            sessionControls={<div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', fontSize: 12 }}>
              {sketchGate === 'auto_run' ? <button
                type="button"
                data-sketch-live=""
                aria-pressed={sketch.mode === 'live'}
                disabled={!sketchCanPreview || sketch.starting}
                style={{ background: 'var(--cs-surface-elevated)', color: 'var(--cs-text-primary)', borderRadius: 6,
                  border: '1px solid var(--cs-border-strong)', padding: '4px 8px', minHeight: 30 }}
                onClick={sketch.mode === 'live' ? sketchSession.stopLive : sketchSession.startLive}
              >{sketch.mode === 'live' ? '停止实时预览' : '允许本机实时预览'}</button> : null}
              <span>{!sketchCanPreview ? '当前只能本地绘制；预览需已同步的安全本机工作区。'
                : sketchGate === 'review_first' ? '先审模式：每次只有你点击刷新才预览本帧。'
                : '开启后仅预览接下来的修改；不会安装模型。'}</span>
            </div>}
          /> : <ScratchCanvas
            store={store}
            snapshot={snapshot}
            externalDrag={dragSession}
            onUpdateExternalDrag={setDragSession}
            onStartBlockDrag={(block, e) => setDragSession(createBlockDragSession(block, e))}
          />}
        </div>
      </div>

      {/* Option B In-Window Draggable/Resizable Floating PiP Stage */}
      <FloatingPipStage
        store={store}
        snapshot={snapshot}
        onPopoutWindow={handlePopoutStage}
        onSelectJobBroadcast={(jobId) => broadcastRef.current?.selectJob(jobId)}
      />

      {/* T006: Multi-Source LoRA Discovery & Manual Confirmation Drawer */}
      <Drawer open={snapshot.lora.open}><LoraSearchDrawer store={store} snapshot={snapshot} /></Drawer>

      {/* T007: Cloud-First ai-toolkit LoRA Training Curation & Approval Drawer */}
      <Drawer open={snapshot.training.open}><TrainingStudioDrawer store={store} snapshot={snapshot} /></Drawer>

      {/* T011: Distro Compatibility, Peaceful Attach & Auto-Adaptive Bootstrap Drawer */}
      <Drawer open={snapshot.env.open}><EnvironmentSetupDrawer store={store} snapshot={snapshot} /></Drawer>

      {/* T013: Wild .png / .json Workflow Doctor & Redline Sanitizer Drawer */}
      <Drawer open={snapshot.workflowDoctor.open}><WorkflowDoctorDrawer store={store} snapshot={snapshot} /></Drawer>

      {/* T015: Persistent Artwork Gallery Drawer */}
      <Drawer open={snapshot.gallery.open}><GalleryDrawer store={store} snapshot={snapshot} /></Drawer>

      {/* T016: Serial Safe Seed N-Draw & X/Y Parameter Grid Studio Drawer */}
      <Drawer open={snapshot.sweep.open}><BatchSweepDrawer store={store} snapshot={snapshot} /></Drawer>

      {/* T015: Non-Destructive RGBA Canvas Inpaint Mask Painter Modal */}
      <Drawer open={snapshot.inpaintModal.open}><InpaintMaskModal store={store} snapshot={snapshot} /></Drawer>
    </div>
    </Coach.Provider>
    </LearningModeContext.Provider>
  );
}
