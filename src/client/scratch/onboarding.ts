import type { StudioStoreSnapshot } from '../store/index.js';
import { COACH_STEP_COUNT, initialCoach, type CoachProgress } from './workbench-layout.js';

export type CoachAction = 'complete' | 'previous' | 'next' | 'skip' | 'restart';

export function advanceCoach(state: CoachProgress, action: CoachAction): CoachProgress {
  if (action === 'restart') return initialCoach;
  if (state.done) return state;
  const checked = state.completed.includes(state.step);
  switch (action) {
    case 'complete':
      return checked ? state : { ...state, completed: [...state.completed, state.step] };
    case 'previous':
      return { ...state, step: Math.max(0, state.step - 1) };
    case 'next':
      if (!checked) return state;
      break;
    case 'skip':
      break;
  }
  return state.step === COACH_STEP_COUNT - 1
    ? { ...state, done: true }
    : { ...state, step: state.step + 1 };
}

type Snapshot = StudioStoreSnapshot;
export type CoachSignal = 'scene' | 'run' | 'expand' | 'unfold' | 'edit' | 'palette' | 'canvas' | 'gallery' | 'result' | 'quests';

function promptChanged(before: Snapshot, after: Snapshot): boolean {
  return Object.values(after.workspace.blocks).some(block => {
    const prev = before.workspace.blocks[block.id];
    if (!prev || prev.kind !== block.kind || prev.params === block.params) return false;
    if (block.kind === 'image_instruction_edit') return prev.params.instructionText !== block.params.instructionText;
    if (block.kind === 'video_motion_i2v') return prev.params.motionPrompt !== block.params.motionPrompt;
    return block.kind === 'prompt_positive' && (prev.params.text !== block.params.text ||
      JSON.stringify(prev.params.tags ?? []) !== JSON.stringify(block.params.tags ?? []));
  });
}

function redlines(snapshot: Snapshot): string {
  return JSON.stringify(snapshot.compiled.diagnostics.filter(d => d.severity === 'BLOCK')
    .map(d => [d.code, d.blockId]).sort());
}

/** A signal names the UI that initiated a change. Hydration and unrelated SSE updates have no signal. */
export function coachSatisfied(
  step: number, before: Snapshot, after: Snapshot, signal: CoachSignal,
): boolean {
  const sameWorkspace = before.workspace.workspaceId === after.workspace.workspaceId;
  switch (step) {
    case 0:
      return signal === 'run' || (signal === 'scene' && sameWorkspace && promptChanged(before, after));
    case 1:
      if (signal === 'unfold') return true; // Canvas verified an actual focus-folded row.
      return signal === 'expand' && sameWorkspace && Object.values(after.workspace.blocks).some(block => {
        const prev = before.workspace.blocks[block.id];
        if (!prev || block.collapsed === true) return false;
        // Focus mode folds rows visually. Selecting one opens it without rewriting the recipe.
        return (block.collapsed === false && prev.collapsed !== false) ||
          (after.selectedBlockId === block.id && before.selectedBlockId !== block.id);
      });
    case 2:
      return signal === 'edit' && sameWorkspace && promptChanged(before, after);
    case 3:
      if (!sameWorkspace || before.workspace === after.workspace) return false;
      if (signal === 'canvas' && (!after.dirtyFromPreset ||
          before.hostWorkspaceRevision !== after.hostWorkspaceRevision)) return false;
      if (signal === 'palette' && Object.keys(after.workspace.blocks).some(id => !before.workspace.blocks[id])) {
        return true;
      }
      return (signal === 'canvas' || signal === 'edit') && redlines(before) !== redlines(after);
    case 4:
      return signal === 'quests' || signal === 'result' ||
        (signal === 'gallery' && !before.gallery.open && after.gallery.open);
    default:
      return false;
  }
}
