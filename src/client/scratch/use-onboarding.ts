import { useCallback, useEffect, useRef, useState } from 'react';
import type { StudioStore, StudioStoreSnapshot } from '../store/index.js';
import { advanceCoach, coachSatisfied, type CoachAction, type CoachSignal } from './onboarding.js';
import { readCoachProgress, writeCoachProgress } from './workbench-layout.js';

export function useOnboarding(
  store: StudioStore, snapshot: StudioStoreSnapshot, blocks: boolean,
  stageVisible: boolean, root: React.RefObject<HTMLDivElement>,
) {
  const [progress, setProgress] = useState(() => readCoachProgress());
  const [later, setLater] = useState(false);
  const visible = !later && !progress.done;
  const pending = visible && !progress.completed.includes(progress.step);
  const dispatch = useCallback((action: CoachAction) => {
    if (action === 'restart') setLater(false);
    setProgress(current => advanceCoach(current, action));
  }, []);

  // Only the workbench that changed progress should write it. DSH can mount two surfaces.
  const saved = useRef(progress);
  useEffect(() => {
    if (saved.current !== progress) {
      writeCoachProgress(progress);
      saved.current = progress;
    }
  }, [progress]);

  // Called directly after a synchronous control action, before the next React render.
  const observe = useCallback((signal: CoachSignal, before: StudioStoreSnapshot = snapshot) => {
    if (pending && coachSatisfied(progress.step, before, store.getSnapshot(), signal)) {
      dispatch('complete');
    }
  }, [pending, progress.step, store, snapshot, dispatch]);

  const previous = useRef({ snapshot, stageVisible });
  useEffect(() => {
    const { snapshot: before, stageVisible: wasVisible } = previous.current;
    previous.current = { snapshot, stageVisible };
    if (!pending) return;
    if (progress.step === 3 && blocks) observe('canvas', before);
    if (progress.step === 4) {
      observe('gallery', before);
      // Loading a historic image on refresh is not a visit. Require a newly exposed
      // stage or a changed selection (also bumped by a completed generation).
      if (stageVisible && (!wasVisible || before.stageSelectionVersion !== snapshot.stageSelectionVersion)
          && root.current?.querySelector('[data-stage-result]')) observe('result');
    }
  }, [snapshot, pending, progress.step, blocks, stageVisible, root, observe]);

  return { progress, visible, dispatch, observe, dismiss: () => setLater(true) };
}
