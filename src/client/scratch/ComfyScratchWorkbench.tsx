import React from 'react';
import {
  BatchSweepDrawer,
  EnvironmentSetupDrawer,
  GalleryDrawer,
  LoraSearchDrawer,
  TrainingStudioDrawer,
  WorkflowDoctorDrawer,
} from '../drawers/index.js';
import { InpaintMaskModal } from '../inpaint/index.js';
import { FloatingPipStage, PreviewStagePanel } from '../stage/index.js';
import { type StudioStore } from '../store/index.js';
import { BlockPalette } from './BlockPalette.js';
import { ScratchCanvas, createBlockDragSession, createPaletteDragSession } from './ScratchCanvas.js';
import { UiIcon } from './UiIcons.js';
import { LearningQuestsPanel, SymptomDoctorModal } from './LearningCoach.js';
import { DirectorBoardDrawer } from '../director/DirectorBoardDrawer.js';
import { CommandPaletteModal } from './CommandPaletteModal.js';
import { StoryboardTabsBar } from './StoryboardTabsBar.js';
import { StorySheetWorkshopModal } from '../workshop/StorySheetWorkshopModal.js';
import { LiveSketchPad } from '../sketch/LiveSketchPad.js';
import { LiveSketchPreview } from '../sketch/LiveSketchPreview.js';
import { WorkbenchHeaderBar } from './WorkbenchHeaderBar.js';
import { TemplateLibraryPanel } from './TemplateLibraryPanel.js';
import { SimpleModePanel } from './SimpleModePanel.js';
import { OnboardingCoachMark } from './OnboardingCoachMark.js';
import { CompactPrompt } from './CompanionPrompt.js';
import { useWorkbench } from './use-workbench.js';

export { companionPrompt } from './CompanionPrompt.js';

export interface ComfyScratchWorkbenchProps {
  readonly mode: 'right-dock' | 'main-wide';
  readonly store?: StudioStore;
  readonly onFloatWindow?: () => void;
  readonly onPopoutWindow?: () => void;
  readonly onToggleFullscreen?: () => void;
  readonly theme?: { dark: boolean; toggle: () => void };
}

export function ComfyScratchWorkbench(props: ComfyScratchWorkbenchProps): React.ReactElement {
  const [toolbarHost, setToolbarHost] = React.useState<HTMLDivElement | null>(null);
  const { mode, onToggleFullscreen } = props;
  const {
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
  } = useWorkbench(props);
  const paletteAvailable = !sketch.open && (showPaletteInWide || (paletteAsSheet &&
    (isWideMode ? globalLayout.viewMode : auxLayout.auxTab) === 'blocks'));
  const tutorial = !sketch.open && (
    <OnboardingCoachMark
      visible={onboarding.visible}
      progress={onboarding.progress}
      dispatch={onboarding.dispatch}
      onDismiss={onboarding.dismiss}
      blocks={(isWideMode ? globalLayout.viewMode : auxLayout.auxTab) === 'blocks'}
      onOpenSimple={() => setAuxTab('simple')}
      onOpenBlocks={() => {
        if (isWideMode) updateGlobalLayout((prev) => ({ ...prev, viewMode: 'blocks' }));
        else setAuxTab('blocks');
      }}
      onOpenGuidedBlocks={enterGuidedBlocks}
      onOpenPalette={() => {
        enterGuidedBlocks();
        if (paletteAsSheet) setPaletteOpenInCompact(true);
        else updateGlobalLayout(prev => ({ ...prev, paletteCollapsed: false }));
      }}
      onOpenQuests={openLearningQuests}
    />
  );
  return (
    <LearningModeContext.Provider value={snapshot.learningMode}>
      <Coach.Provider value={coach}>
        <div
          ref={root}
          className={`cs-studio-root cs-studio-root--${mode}`}
          onClickCapture={(event) => {
            const target = event.target as Element;
            if (target.closest('[data-stage-result]')) onboarding.observe('result');
            if (target.closest('[data-action="run-generate"]:enabled') &&
                (isWideMode ? globalLayout.viewMode : auxLayout.auxTab) === 'simple') onboarding.observe('run');
            const tab = (event.target as Element).closest<HTMLElement>('[data-director-tab]')?.dataset.directorTab;
            if (tab === 'pose' || tab === 'camera' || tab === 'regions') setDirector(tab);
          }}
          data-cs-mode={isWideMode ? 'main-wide' : 'right-dock'}
          data-cs-view-mode={isWideMode ? globalLayout.viewMode : auxLayout.auxTab}
          data-cs-arch={activeChainArch}
          data-cs-overlay={hasModalDrawerOpen || undefined}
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
            mode={isWideMode ? 'main-wide' : 'right-dock'}
            theme={props.theme}
            onShowPreview={() => {
              store.closeEnvDrawer();
              setPrimaryTab('studio');
              if (isWideMode) updateGlobalLayout(prev => ({ ...prev, stageCollapsed: false, focusCanvas: false }));
              else setAuxTab('preview');
            }}
            store={store}
            snapshot={snapshot}
            activeTier={activeTier}
            primaryTab={primaryTab}
            viewMode={isWideMode ? globalLayout.viewMode : auxLayout.auxTab === 'blocks' ? 'blocks' : 'simple'}
            focusCanvas={globalLayout.focusCanvas}
            paletteCollapsed={paletteAsSheet ? !paletteOpenInCompact : globalLayout.paletteCollapsed}
            stageCollapsed={effectiveStageCollapsed}
            computeMenuOpen={computeMenuOpen}
            runMenuOpen={runMenuOpen}
            computeMenuRef={computeMenuRef}
            runMenuRef={runMenuRef}
            onSelectPrimaryTab={setPrimaryTab}
            onToggleViewMode={() => {
              if (!isWideMode) setAuxTab(auxLayout.auxTab === 'blocks' ? 'simple' : 'blocks');
              else updateGlobalLayout(prev => ({ ...prev, viewMode: prev.viewMode === 'simple' ? 'blocks' : 'simple' }));
            }}
            onOpenDirector={() => setDirector('pose')}
            onOpenLiveSketch={() => sketchSession.openPanel()}
            onOpenCommandPalette={() => setDialog('search')}
            onOpenGuidedTutorial={openGuidedTutorial}
            onOpenLearningQuests={openLearningQuests}
            onTogglePalette={() => {
              if (paletteAsSheet) {
                setPaletteOpenInCompact((v) => !v);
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

          {primaryTab === 'studio' && !sketch.open && (!isWideMode || globalLayout.viewMode === 'blocks') && (
          <div className="cs-editor-tools">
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
                  className={`cs-nav-seg-btn ${!sketch.open && auxLayout.auxTab === 'preview' ? 'cs-nav-seg-btn--active' : ''}`}
                  onClick={() => setAuxTab('preview')}
                >
                  预览
                </button>
              </div>
              <button
                type="button"
                className="cs-aux-open-full" aria-label="在全屏中打开" title="在全屏中打开"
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

          {isWideMode && primaryTab === 'studio' && globalLayout.viewMode === 'blocks' && (
            <StoryboardTabsBar
              store={store}
              snapshot={snapshot}
              search={() => setDialog('search')}
              workshop={() => setDialog('workshop')}
            />
          )}

            <div ref={setToolbarHost} />
          </div>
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
              onOpened={() => onboarding.observe('quests')}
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
              {paletteAvailable && (
                <div
                  id={paneId('palette')}
                  className={`cs-palette-host ${
                    paletteAsSheet && !paletteOpenInCompact ? 'cs-palette-host--collapsed-narrow' : ''
                  } ${paletteOpenInCompact ? 'cs-palette-host--sheet-open' : ''}`}
                >
                  <BlockPalette
                    macros={snapshot.customMacros}
                    insertMacro={(id) => { store.insertMacro(id); onboarding.observe('palette'); }}
                    deleteMacro={(macroId) =>
                      void store.studioAction('macros/delete', { macroId }).catch((e) => store.notifyStatus(String(e)))
                    }
                    activeCategory={snapshot.paletteCategory}
                    activeChainArch={activeChainArch}
                    compact={paletteAsSheet}
                    onSelectCategory={(cat) => store.setPaletteCategory(cat)}
                    onStartDragTile={(tile, e) => setDragSession(createPaletteDragSession(tile, workspace, e))}
                    onQuickInsertTile={tile => {
                      handleQuickInsertTile(tile);
                      onboarding.observe('palette');
                    }}
                    onAddDraftTile={(tile) => {
                      store.addDetachedBlock(tile.kind, {
                        arch: tile.arch,
                        ...(tile.params ? { params: tile.params } : {}),
                      });
                      onboarding.observe('palette');
                    }}
                  />
                  {showPaletteInWide && (
                    <div
                      className="cs-v-resizer cs-v-resizer--palette"
                      {...dividerProps('palette')}
                    />
                  )}
                </div>
              )}

              {paletteAvailable && paletteAsSheet && paletteOpenInCompact && (
                <div
                  className="cs-palette-scrim"
                  aria-hidden="true"
                  onPointerDown={() => setPaletteOpenInCompact(false)}
                />
              )}

              {/* Center Canvas / Simple Mode */}
              {(isWideMode || sketch.open || auxLayout.auxTab !== 'preview') && (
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
                      onPromptCommit={onboarding.observe}
                      onExpandBlocks={() => {
                        if (isWideMode) {
                          updateGlobalLayout((prev) => ({ ...prev, viewMode: 'blocks' }));
                        } else {
                          setAuxTab('blocks');
                        }
                      }}
                      onLearnBlocksGuided={() => {
                        enterGuidedBlocks();
                        if (!onboarding.visible) onboarding.dispatch('restart');
                      }}
                      onOpenTemplates={() => setPrimaryTab('templates')}
                    />
                  ) : (
                    <ScratchCanvas
                      toolbarHost={toolbarHost}
                      onCanvasAction={onboarding.observe}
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

                  {tutorial}
                </div>
              )}

              {/* Split preview on desktop, dedicated full-height tab on narrow screens */}
              {(isWideMode || auxLayout.auxTab === 'preview' || sketch.open) && (
                <div
                  id={paneId('stage')}
                  className={`cs-stage-host ${!sketch.open && effectiveStageCollapsed ? 'cs-stage-host--collapsed' : ''} ${
                    !isWideMode && !sketch.open && auxLayout.auxTab === 'preview' ? 'cs-stage-host--aux-full' : ''
                  }`}
                  style={
                    !isWideMode
                      ? ({ '--cs-dock-stage-h': sketch.open ? '224px' : `${auxLayout.dockStageHeight}px` } as React.CSSProperties)
                      : undefined
                  }
                >
                  {!isWideMode && !sketch.open && prompt && (
                    <details className="cs-preview-prompt">
                      <summary>编辑画面描述</summary>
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
                        onboarding.observe('edit');
                      }
                    }}
                  />
                    </details>
                  )}
                  {isWideMode && !sketch.open && !effectiveStageCollapsed && (
                    <div
                      className="cs-v-resizer cs-v-resizer--stage"
                      {...dividerProps('stage')}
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
                      onToggleCollapsed={isWideMode ? toggleStageCollapsed : undefined}
                      onFloatWindow={handleFloatStage}
                      onPopoutWindow={handlePopoutStage}
                      {...(onToggleFullscreen ? { onToggleFullscreen } : {})}
                      onSelectJobBroadcast={(jobId) => broadcastRef.current?.selectJob(jobId)}
                    />
                  )}
                  {!isWideMode && onboarding.progress.step === 4 && tutorial}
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
