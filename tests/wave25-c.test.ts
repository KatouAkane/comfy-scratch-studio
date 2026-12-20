import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { StudioStore, getActiveChainIds, insertBlockAfter } from '../src/client/store/index.js';
import { StudioStore as DirectStore } from '../src/client/store/studio-store.js';
import { WorkspaceStore } from '../src/client/store/workspace-store.js';
import { GalleryStore } from '../src/client/store/gallery-store.js';
import { EnvironmentStore } from '../src/client/store/environment-store.js';
import * as ops from '../src/client/store/workspace-ops.js';
import { COMFY_SCRATCH_BASE_CSS as css } from '../src/client/styles.js';
import { advanceCoach, coachSatisfied } from '../src/client/scratch/onboarding.js';
import {
  COACH_MARK_STORAGE_KEY, initialCoach, readCoachMarkDone, readCoachProgress, writeCoachProgress,
} from '../src/client/scratch/workbench-layout.js';

const stores: StudioStore[] = [];
function studio() {
  const store = new StudioStore({ transport: {} });
  stores.push(store);
  return store;
}
afterEach(() => { for (const store of stores.splice(0)) store.dispose(); });

it('keeps the store barrel and direct imports interoperable through undo and redo', () => {
  const store = studio();
  expect(StudioStore).toBe(DirectStore);
  for (const base of [WorkspaceStore, EnvironmentStore, GalleryStore]) expect(store).toBeInstanceOf(base);
  expect(getActiveChainIds).toBe(ops.getActiveChainIds);
  expect(insertBlockAfter).toBe(ops.insertBlockAfter);
  const before = store.getSnapshot();
  const id = store.addDetachedBlock('prompt_positive', { id: 'example' });
  expect(store.getSnapshot().workspace.blocks[id]).toBeDefined();
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot().workspace).toEqual(before.workspace);
  expect(store.redo()).toBe(true);
  expect(store.getSnapshot().workspace.blocks[id]).toBeDefined();
});

it('keeps the five modules and their extracted responsibilities within 800 lines', () => {
  for (const file of [
    'workspace-store', 'studio-store', 'gallery-store', 'workspace-ops', 'environment-store',
    'workspace-graph', 'workspace-state', 'workspace-sync', 'workspace-recovery', 'stage-queue-store',
    'environment-discovery', 'creative-store', 'workflow-inspection-store', 'studio-events', 'inpaint-refine-store',
  ]) {
    const text = readFileSync(new URL('../src/client/store/' + file + '.ts', import.meta.url), 'utf8');
    expect(text.trimEnd().split('\n').length, file).toBeLessThanOrEqual(800);
  }
});

it('keeps the full CSS with coach feedback under budget and pairs every capsule', () => {
  expect(Buffer.byteLength(css, 'utf8')).toBeLessThanOrEqual(135_000);
  expect(css).toContain('[data-coach-checked=true]');
  expect(css).toContain('.cs-coach-panel{z-index:43}');
  expect(css).toContain('.cs-studio-root:has(.cs-coach-card) .cs-coach-panel{max-height:min(74%,calc(100cqh - 236px))}');
  expect(css).not.toContain('corner-shape:round');
  for (const block of css.split('}')) {
    if (/border-radius:\s*(?:999px|50%)/.test(block)) expect(block).toContain('corner-shape: round');
  }
});

it('credits a changed scene or an explicit run, never a preloaded prompt', () => {
  const store = studio();
  const before = store.getSnapshot();
  expect(coachSatisfied(0, before, before, 'scene')).toBe(false);
  store.updateBlockParam('prompt_pos_1', 'text', 'rainy street');
  const after = store.getSnapshot();
  expect(coachSatisfied(0, before, after, 'edit')).toBe(false);
  expect(coachSatisfied(0, before, after, 'scene')).toBe(true);
  expect(coachSatisfied(0, before, before, 'run')).toBe(true);
});

it('requires an expansion, including a row folded only by focus mode', () => {
  const store = studio();
  const before = store.getSnapshot();
  expect(coachSatisfied(1, before, before, 'expand')).toBe(false);
  expect(coachSatisfied(1, before, before, 'unfold')).toBe(true);
  store.selectBlock('vae_1');
  expect(coachSatisfied(1, before, store.getSnapshot(), 'expand')).toBe(true);
  store.toggleBlockCollapsed('vae_1');
  const folded = store.getSnapshot();
  expect(coachSatisfied(1, before, folded, 'expand')).toBe(false);
  store.toggleBlockCollapsed('vae_1');
  expect(store.getSnapshot().workspace.blocks.vae_1?.collapsed).toBe(false);
  expect(coachSatisfied(1, folded, store.getSnapshot(), 'expand')).toBe(true);
});

it('credits real positive, tag and instruction edits only, independent of negative text and seed', () => {
  const store = studio();
  const edit = (id: string, key: string, value: string | number | string[]) => {
    const before = store.getSnapshot();
    store.updateBlockParam(id, key, value);
    return coachSatisfied(2, before, store.getSnapshot(), 'edit');
  };
  expect(edit('sampler_1', 'seed', 47)).toBe(false);
  const negative = store.addDetachedBlock('prompt_negative');
  expect(edit(negative, 'text', 'blur')).toBe(false);
  expect(edit('prompt_pos_1', 'text', 'morning')).toBe(true);
  expect(edit('prompt_pos_1', 'text', 'morning')).toBe(false);
  expect(edit('prompt_pos_1', 'tags', ['sunlight'])).toBe(true);
  expect(edit('prompt_pos_1', 'tags', ['sunlight'])).toBe(false);
  const instruction = store.addDetachedBlock('image_instruction_edit');
  expect(edit(instruction, 'instructionText', 'keep the pose')).toBe(true);
});

it('requires a successful palette insertion or a real BLOCK transition, including repair', () => {
  const store = studio();
  const before = store.getSnapshot();
  expect(coachSatisfied(3, before, before, 'palette')).toBe(false);
  store.addDetachedBlock('prompt_positive');
  const added = store.getSnapshot();
  expect(coachSatisfied(3, before, added, 'palette')).toBe(true);
  expect(coachSatisfied(3, before, added, 'canvas')).toBe(false);
  store.addBlockAfter('sampler_second_pass_expert', 'prompt_pos_1');
  const blocked = store.getSnapshot();
  expect(coachSatisfied(3, added, blocked, 'canvas')).toBe(true);
  expect(coachSatisfied(3, added, { ...blocked, dirtyFromPreset: false }, 'canvas')).toBe(false);
  expect(coachSatisfied(3, added, { ...blocked, hostWorkspaceRevision: 42 }, 'canvas')).toBe(false);
  store.fixGuardrails();
  expect(coachSatisfied(3, blocked, store.getSnapshot(), 'canvas')).toBe(true);
  expect(store.getSnapshot().statusMessageZh).toContain('当前工作流可安全运行');
  store.addBlockAfter('reference_character_lock', 'prompt_pos_1');
  expect(store.getSnapshot().compiled.ok).toBe(false);
  store.fixGuardrails();
  expect(store.getSnapshot().compiled.ok).toBe(false);
  expect(store.getSnapshot().statusMessageZh).toContain('仍有需手动处理的阻断项');
  expect(store.getSnapshot().statusMessageZh).not.toContain('当前工作流可安全运行');
});

it('accepts opening the gallery, viewing a result or opening quests, never an idle snapshot', () => {
  const store = studio();
  const before = store.getSnapshot();
  store.openGalleryDrawer();
  const open = store.getSnapshot();
  expect(coachSatisfied(4, before, open, 'gallery')).toBe(true);
  expect(coachSatisfied(4, open, open, 'gallery')).toBe(false);
  expect(coachSatisfied(4, before, before, 'result')).toBe(true);
  expect(coachSatisfied(4, before, before, 'quests')).toBe(true);
});

it('latches without advancing, skips without credit, persists progress and resets after legacy completion', () => {
  let raw = '1';
  const storage = {
    getItem: () => raw,
    setItem(key: string, value: string) { expect(key).toBe(COACH_MARK_STORAGE_KEY); raw = value; },
  };
  expect(readCoachMarkDone(storage, true)).toBe(true);
  let state = advanceCoach(readCoachProgress(storage, true), 'restart');
  expect(state).toEqual(initialCoach);
  expect(advanceCoach(state, 'next')).toBe(state);
  state = advanceCoach(state, 'skip');
  state = advanceCoach(state, 'complete');
  expect(advanceCoach(state, 'complete')).toBe(state);
  expect(state).toEqual({ step: 1, completed: [1], done: false });
  writeCoachProgress(state, storage);
  expect(readCoachProgress(storage, true)).toEqual(state);
  expect(advanceCoach(state, 'previous').completed).toEqual([1]);
  while (state.step < 4) state = advanceCoach(state, 'skip');
  expect(advanceCoach(state, 'next')).toBe(state);
  expect(advanceCoach(state, 'skip')).toMatchObject({ done: true, completed: [1] });
  state = advanceCoach(advanceCoach(state, 'complete'), 'next');
  writeCoachProgress(state, storage);
  expect(readCoachMarkDone(storage, true)).toBe(true);
  expect(advanceCoach(state, 'restart')).toEqual(initialCoach);
  raw = '{"step":2,"completed":[-1,1,1,2.5,7,"2"]}';
  expect(readCoachProgress(storage, true).completed).toEqual([1]);
  for (raw of ['0', '{', 'null', '{"step":9,"completed":[]}']) {
    expect(readCoachProgress(storage, true)).toEqual(initialCoach);
  }
});
