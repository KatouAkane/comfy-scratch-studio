import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type HTMLAttributes } from 'react';
import {
  clampPaletteWidth, clampStageWidth, createDefaultAuxLayout, createDefaultGlobalLayout,
  DEFAULT_PALETTE_WIDTH, DEFAULT_STAGE_WIDTH, MAX_PALETTE_WIDTH, MAX_STAGE_WIDTH,
  MIN_PALETTE_WIDTH, MIN_STAGE_WIDTH, readAuxLayoutState, readGlobalLayoutState,
  writeAuxLayoutState, writeGlobalLayoutState,
  type AuxSingleFlowTab, type GlobalLayoutState,
} from './workbench-layout.js';
import type { ComfyScratchWorkbenchProps } from './ComfyScratchWorkbench.js';

type Entry = ComfyScratchWorkbenchProps['mode'];
type Pane = 'palette' | 'stage';
type Drag = { pane: Pane; pointer: number; start: number; initial: number; size: number };
const useBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function readEntry(mode: Entry) {
  // An auxiliary pane can grow into a split view. Its temporary pane widths never
  // come from, or overwrite, the full-page editor's preferences.
  if (mode === 'right-dock') {
    const aux = readAuxLayoutState();
    const wide = createDefaultGlobalLayout();
    return {
      aux, wide: {
        ...wide, stageCollapsed: aux.stageCollapsed && aux.auxTab !== 'preview',
        viewMode: aux.auxTab === 'preview' ? wide.viewMode : aux.auxTab,
      },
    };
  }
  const wide = readGlobalLayoutState();
  return { wide, aux: { ...createDefaultAuxLayout(), auxTab: wide.viewMode as AuxSingleFlowTab } };
}

export function useWorkbenchLayout(mode: Entry) {
  const root = useRef<HTMLDivElement>(null);
  const prefix = useId();
  const [layout, setLayout] = useState(() => readEntry(mode));
  const current = useRef(layout);
  const entry = useRef(mode);
  const [width, setWidth] = useState(mode === 'main-wide' ? 1280 : 460);
  const [drag, setDrag] = useState<Drag>();
  const [paletteOpenInCompact, setPaletteOpenInCompact] = useState(false);

  useBeforePaint(() => {
    if (entry.current === mode) return;
    entry.current = mode;
    current.current = readEntry(mode);
    setLayout(current.current);
    setDrag(undefined);
    setPaletteOpenInCompact(false);
  }, [mode]);

  useBeforePaint(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      if (!el.clientWidth) return;
      setWidth(el.clientWidth);
      if (el.clientWidth >= 1020) setPaletteOpenInCompact(false);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const save = useCallback((next: typeof layout) => {
    current.current = next;
    setLayout(next);
    if (entry.current === 'main-wide') writeGlobalLayoutState(next.wide);
    else writeAuxLayoutState(next.aux);
  }, []);

  const updateGlobalLayout = useCallback((change: (value: GlobalLayoutState) => GlobalLayoutState) => {
    const { wide, aux } = current.current;
    const next = change(wide);
    const auxTab = next.viewMode !== wide.viewMode || (aux.auxTab === 'preview' && next.stageCollapsed)
      ? next.viewMode : aux.auxTab;
    save({ wide: next, aux: { ...aux, auxTab, stageCollapsed: next.stageCollapsed } });
  }, [save]);

  const setAuxTab = useCallback((tab: AuxSingleFlowTab) => {
    const { wide, aux } = current.current;
    const next = tab === 'preview'
      ? { ...wide, stageCollapsed: false, focusCanvas: false }
      : { ...wide, viewMode: tab };
    save({ wide: next, aux: { ...aux, auxTab: tab, stageCollapsed: next.stageCollapsed } });
    setPaletteOpenInCompact(false);
  }, [save]);

  const paneId = (pane: Pane) => prefix + '-' + pane;
  const maximum = (pane: Pane) => pane === 'palette'
    ? clampPaletteWidth(Math.min(MAX_PALETTE_WIDTH, Math.floor(width * 0.28)))
    : clampStageWidth(Math.min(MAX_STAGE_WIDTH, Math.floor(width * 0.39)));
  const sizeOf = (pane: Pane) => Math.min(maximum(pane), drag?.pane === pane ? drag.size :
    pane === 'palette' ? layout.wide.paletteWidth : layout.wide.stageWidth);

  function dividerProps(pane: Pane): HTMLAttributes<HTMLDivElement> {
    const palette = pane === 'palette';
    const min = palette ? MIN_PALETTE_WIDTH : MIN_STAGE_WIDTH;
    const max = maximum(pane);
    const reset = palette ? DEFAULT_PALETTE_WIDTH : DEFAULT_STAGE_WIDTH;
    const direction = palette ? 1 : -1;
    const clamp = (n: number) => Math.max(min, Math.min(max, Math.round(n)));
    const change = (size: number) => updateGlobalLayout(prev => ({
      ...prev, [palette ? 'paletteWidth' : 'stageWidth']: size, focusCanvas: false,
    }));
    return {
      role: 'separator', tabIndex: 0, 'aria-orientation': 'vertical', 'aria-controls': paneId(pane),
      'aria-label': palette ? '调整积木箱宽度' : '调整预览宽度',
      'aria-valuemin': min, 'aria-valuemax': max, 'aria-valuenow': sizeOf(pane),
      title: '左右方向键或拖动调整宽度，按回车或双击复位',
      onDoubleClick: () => change(reset),
      onKeyDown(event) {
        if (event.key === 'Enter') change(reset);
        else if (event.key === 'Home') change(min);
        else if (event.key === 'End') change(max);
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          change(clamp(sizeOf(pane) + direction * (event.key === 'ArrowLeft' ? -8 : 8)));
        } else return;
        event.preventDefault();
      },
      onPointerDown(event) {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const size = sizeOf(pane);
        setDrag({ pane, start: event.clientX, initial: size, size, pointer: event.pointerId });
      },
      onPointerMove(event) {
        if (drag?.pane !== pane || event.pointerId !== drag.pointer) return;
        setDrag({ ...drag, size: clamp(drag.initial + direction * (event.clientX - drag.start)) });
      },
      onPointerUp(event) {
        if (drag?.pane !== pane || event.pointerId !== drag.pointer) return;
        const end = clamp(drag.initial + direction * (event.clientX - drag.start));
        if (end !== drag.initial) change(end);
        setDrag(undefined);
      },
      onLostPointerCapture: () => setDrag(undefined),
      onPointerCancel: () => setDrag(undefined),
    };
  }

  return {
    root, isWideMode: width >= 780, paletteAsSheet: width < 1020, paletteOpenInCompact, setPaletteOpenInCompact,
    globalLayout: layout.wide, auxLayout: layout.aux, updateGlobalLayout, setAuxTab,
    paneId, dividerProps, paletteWidth: sizeOf('palette'), stageWidth: sizeOf('stage'),
  };
}
