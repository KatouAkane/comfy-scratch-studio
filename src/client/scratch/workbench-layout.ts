/**
 * Dual-surface layout persistence for `dsh-plugin-comfy-scratch` Wave 1 desktop UI.
 * Keeps `global` (wide desktop) and `aux_pane` (narrow sidebar dock) preferences strictly isolated.
 */

export const GLOBAL_LAYOUT_STORAGE_KEY = 'comfy-scratch.layout.global.v1';
export const AUX_LAYOUT_STORAGE_KEY = 'comfy-scratch.layout.aux.v1';
export const COACH_MARK_STORAGE_KEY = 'comfy-scratch.coach-done.v1';

export type WorkbenchViewMode = 'simple' | 'blocks';
export type WorkbenchPrimaryTab = 'studio' | 'templates';
export type AuxSingleFlowTab = 'simple' | 'blocks' | 'preview';

export interface GlobalLayoutState {
  readonly paletteCollapsed: boolean;
  readonly paletteWidth: number;
  readonly stageCollapsed: boolean;
  readonly stageWidth: number;
  readonly viewMode: WorkbenchViewMode;
  readonly focusCanvas: boolean;
}

export interface AuxLayoutState {
  readonly dockStageHeight: number;
  readonly stageCollapsed: boolean;
  readonly auxTab: AuxSingleFlowTab;
}

export const DEFAULT_PALETTE_WIDTH = 248;
export const MIN_PALETTE_WIDTH = 204;
export const MAX_PALETTE_WIDTH = 380;

export const DEFAULT_STAGE_WIDTH = 384;
export const MIN_STAGE_WIDTH = 280;
export const MAX_STAGE_WIDTH = 620;

export const DEFAULT_DOCK_STAGE_HEIGHT = 276;
export const MIN_DOCK_STAGE_HEIGHT = 180;
export const MAX_DOCK_STAGE_HEIGHT = 440;

export function clampPaletteWidth(px: number): number {
  if (!Number.isFinite(px)) return DEFAULT_PALETTE_WIDTH;
  return Math.round(Math.max(MIN_PALETTE_WIDTH, Math.min(MAX_PALETTE_WIDTH, px)));
}

export function clampStageWidth(px: number): number {
  if (!Number.isFinite(px)) return DEFAULT_STAGE_WIDTH;
  return Math.round(Math.max(MIN_STAGE_WIDTH, Math.min(MAX_STAGE_WIDTH, px)));
}

export function clampDockStageHeight(px: number): number {
  if (!Number.isFinite(px)) return DEFAULT_DOCK_STAGE_HEIGHT;
  return Math.round(Math.max(MIN_DOCK_STAGE_HEIGHT, Math.min(MAX_DOCK_STAGE_HEIGHT, px)));
}

function getSafeStorage(override?: Pick<Storage, 'getItem' | 'setItem'>): Pick<Storage, 'getItem' | 'setItem'> | null {
  if (override) return override;
  try {
    const s = (globalThis as { localStorage?: Storage }).localStorage;
    return s && typeof s.getItem === 'function' && typeof s.setItem === 'function' ? s : null;
  } catch {
    return null;
  }
}

export function createDefaultGlobalLayout(isBrowser = typeof window !== 'undefined'): GlobalLayoutState {
  return {
    paletteCollapsed: false,
    paletteWidth: DEFAULT_PALETTE_WIDTH,
    stageCollapsed: false,
    stageWidth: DEFAULT_STAGE_WIDTH,
    // Browser novices start in Simple Mode; Node SSR defaults to Blocks so full Scratch AST renders
    viewMode: isBrowser ? 'simple' : 'blocks',
    focusCanvas: false,
  };
}

export function createDefaultAuxLayout(isBrowser = typeof window !== 'undefined'): AuxLayoutState {
  return {
    dockStageHeight: DEFAULT_DOCK_STAGE_HEIGHT,
    stageCollapsed: false,
    auxTab: isBrowser ? 'simple' : 'blocks',
  };
}

export function readGlobalLayoutState(
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
  isBrowser = typeof window !== 'undefined',
): GlobalLayoutState {
  const fallback = createDefaultGlobalLayout(isBrowser);
  const store = getSafeStorage(storage);
  if (!store) return fallback;
  try {
    const raw = store.getItem(GLOBAL_LAYOUT_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<GlobalLayoutState>;
    return {
      paletteCollapsed: typeof parsed.paletteCollapsed === 'boolean' ? parsed.paletteCollapsed : fallback.paletteCollapsed,
      paletteWidth: typeof parsed.paletteWidth === 'number' ? clampPaletteWidth(parsed.paletteWidth) : fallback.paletteWidth,
      stageCollapsed: typeof parsed.stageCollapsed === 'boolean' ? parsed.stageCollapsed : fallback.stageCollapsed,
      stageWidth: typeof parsed.stageWidth === 'number' ? clampStageWidth(parsed.stageWidth) : fallback.stageWidth,
      viewMode: parsed.viewMode === 'simple' || parsed.viewMode === 'blocks' ? parsed.viewMode : fallback.viewMode,
      focusCanvas: typeof parsed.focusCanvas === 'boolean' ? parsed.focusCanvas : false,
    };
  } catch {
    return fallback;
  }
}

export function writeGlobalLayoutState(
  next: GlobalLayoutState,
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): void {
  const store = getSafeStorage(storage);
  if (!store) return;
  try {
    store.setItem(GLOBAL_LAYOUT_STORAGE_KEY, JSON.stringify({
      paletteCollapsed: Boolean(next.paletteCollapsed),
      paletteWidth: clampPaletteWidth(next.paletteWidth),
      stageCollapsed: Boolean(next.stageCollapsed),
      stageWidth: clampStageWidth(next.stageWidth),
      viewMode: next.viewMode === 'blocks' ? 'blocks' : 'simple',
      focusCanvas: Boolean(next.focusCanvas),
    }));
  } catch {
    // ignore private browsing / quota errors
  }
}

export function readAuxLayoutState(
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
  isBrowser = typeof window !== 'undefined',
): AuxLayoutState {
  const fallback = createDefaultAuxLayout(isBrowser);
  const store = getSafeStorage(storage);
  if (!store) return fallback;
  try {
    const raw = store.getItem(AUX_LAYOUT_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<AuxLayoutState>;
    const auxTab: AuxSingleFlowTab =
      parsed.auxTab === 'simple' || parsed.auxTab === 'blocks' || parsed.auxTab === 'preview'
        ? parsed.auxTab
        : fallback.auxTab;
    return {
      dockStageHeight: typeof parsed.dockStageHeight === 'number'
        ? clampDockStageHeight(parsed.dockStageHeight)
        : fallback.dockStageHeight,
      stageCollapsed: typeof parsed.stageCollapsed === 'boolean' ? parsed.stageCollapsed : fallback.stageCollapsed,
      auxTab,
    };
  } catch {
    return fallback;
  }
}

export function writeAuxLayoutState(
  next: AuxLayoutState,
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): void {
  const store = getSafeStorage(storage);
  if (!store) return;
  try {
    store.setItem(AUX_LAYOUT_STORAGE_KEY, JSON.stringify({
      dockStageHeight: clampDockStageHeight(next.dockStageHeight),
      stageCollapsed: Boolean(next.stageCollapsed),
      auxTab: next.auxTab,
    }));
  } catch {
    // ignore storage errors
  }
}

export interface CoachProgress {
  readonly step: number;
  readonly completed: readonly number[];
  readonly done: boolean;
}

export const COACH_STEP_COUNT = 5;
export const initialCoach: CoachProgress = { step: 0, completed: [], done: false };
type CoachStorage = Pick<Storage, 'getItem' | 'setItem'>;

function validStep(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < COACH_STEP_COUNT;
}

export function readCoachProgress(
  storage?: CoachStorage,
  isBrowser = typeof window !== 'undefined',
): CoachProgress {
  const hidden = { ...initialCoach, done: true };
  const store = getSafeStorage(storage);
  if (!isBrowser || !store) return hidden;
  try {
    const raw = store.getItem(COACH_MARK_STORAGE_KEY);
    if (raw === '1') return hidden;
    if (!raw || raw === '0') return initialCoach;
    const state = JSON.parse(raw);
    if (!validStep(state?.step) || !Array.isArray(state.completed)) return initialCoach;
    return {
      step: state.step,
      completed: [...new Set<number>(state.completed.filter(validStep))],
      done: state.done === true,
    };
  } catch {
    return initialCoach;
  }
}

export function writeCoachProgress(progress: CoachProgress, storage?: CoachStorage): void {
  try {
    getSafeStorage(storage)?.setItem(COACH_MARK_STORAGE_KEY, JSON.stringify(progress));
  } catch {
    // Keep the in-memory tutorial usable in restricted webviews.
  }
}

export function readCoachMarkDone(storage?: CoachStorage, isBrowser = typeof window !== 'undefined'): boolean {
  return readCoachProgress(storage, isBrowser).done;
}

export function writeCoachMarkDone(done: boolean, storage?: CoachStorage): void {
  writeCoachProgress({ ...initialCoach, done }, storage);
}
