import { describe, expect, it } from 'vitest';
import {
  LatestSketchSlot,
  SKETCH_DEBOUNCE_MS,
  SKETCH_IDLE_RELEASE_MS,
  SKETCH_MAX_PNG_BYTES,
  type SketchMode,
  type SketchSnapshot,
  type TakenSketch,
} from '../src/host/queue-scheduler/live-sketch-slot.js';

function harness(mode: SketchMode = 'live') {
  let now = 0;
  const slot = new LatestSketchSlot<string>(() => now);
  expect(slot.open('a', mode)).toBe(true);
  const advance = (delta: number) => { now += delta; };
  const frame = (sequence: number, extra: Partial<SketchSnapshot<string>> = {}): SketchSnapshot<string> => ({
    sessionId: 'a', sequence, bytes: Uint8Array.of(sequence & 255), context: String(sequence),
    trigger: 'edit', requiresReview: false, approvedCurrentFrame: false, ...extra,
  });
  const take = (): TakenSketch<string> => {
    const accepted = slot.take();
    expect(accepted).not.toBeNull();
    if (!accepted) throw new Error('no synthetic frame ready');
    return accepted;
  };
  return { slot, advance, frame, take };
}

describe('D18 single-slot sketch scheduling state', () => {
  it('copies a bounded last frame and debounces 400 ms from the latest valid edit', () => {
    const { slot, advance, frame, take } = harness();
    expect(slot.offer(frame(1))).toMatchObject({ accepted: true, readyAt: 400 });
    advance(399);
    expect(slot.take()).toBeNull();
    const source = Uint8Array.of(2);
    expect(slot.offer(frame(2, { bytes: source }))).toMatchObject({ accepted: true, readyAt: 799 });
    source[0] = 9;
    expect(slot.offer(frame(1))).toEqual({ accepted: false, reason: 'stale' });
    expect(slot.offer(frame(3, { bytes: new Uint8Array(SKETCH_MAX_PNG_BYTES + 1) })))
      .toEqual({ accepted: false, reason: 'invalid' });
    expect(slot.pendingCount).toBe(1);
    advance(SKETCH_DEBOUNCE_MS - 1);
    expect(slot.take()).toBeNull();
    advance(1);
    const picked = take();
    expect(picked.tag).toMatchObject({ sequence: 2, generation: 2 });
    expect(JSON.stringify(picked.png)).toBe('{}');
    expect(picked.png.takeBytesForPreparation()).toEqual(Uint8Array.of(2));
    expect(picked.png.takeBytesForPreparation()).toBeNull();
    expect(slot.pendingCount).toBe(0);
  });

  it('does not abort an already-posted run or queue historical strokes', () => {
    const { slot, advance, frame, take } = harness();
    slot.offer(frame(1));
    advance(SKETCH_DEBOUNCE_MS);
    const active = take();
    expect(slot.claimPost(active.tag)).toBe(true);
    expect(slot.claimPost(active.tag)).toBe(false);
    for (let i = 2; i <= 120; i++) {
      expect(slot.offer(frame(i)).accepted).toBe(true);
      expect(slot.pendingCount).toBe(1);
    }
    advance(SKETCH_DEBOUNCE_MS);
    expect(slot.take()).toBeNull();
    expect(active.signal.aborted).toBe(false);
    expect(slot.isCurrent(active.tag)).toBe(false);
    expect(slot.retire(active.tag, true)).toBe(true);
    expect(take().tag.sequence).toBe(120);
  });

  it('invalidates unsubmitted preparation but holds its slot through retirement', () => {
    const { slot, advance, frame, take } = harness();
    slot.offer(frame(1));
    advance(SKETCH_DEBOUNCE_MS);
    const old = take();
    slot.offer(frame(2, { trigger: 'manual' }));
    expect(old.signal.aborted).toBe(true);
    expect(slot.claimPost(old.tag)).toBe(false);
    expect(slot.take()).toBeNull();
    expect(slot.retire(old.tag, false)).toBe(true);
    const fresh = take();
    expect(fresh.tag.sequence).toBe(2);
    expect(slot.claimPost(fresh.tag)).toBe(true);
  });

  it('requires explicit approval for every review frame, even in Live', () => {
    const { slot, advance, frame, take } = harness();
    expect(slot.offer(frame(1, { requiresReview: true, approvedCurrentFrame: true })))
      .toMatchObject({ accepted: true, readyAt: null });
    advance(SKETCH_IDLE_RELEASE_MS);
    expect(slot.take()).toBeNull();
    expect(slot.offer(frame(2, { requiresReview: true, trigger: 'manual' })))
      .toMatchObject({ accepted: true, readyAt: null });
    expect(slot.offer(frame(3, { requiresReview: true, trigger: 'manual', approvedCurrentFrame: true })))
      .toMatchObject({ accepted: true });
    const approved = take();
    expect(approved.userApproved).toBe(true);
    expect(slot.retire(approved.tag, false)).toBe(true);
    expect(slot.offer(frame(4, { requiresReview: true }))).toMatchObject({ accepted: true, readyAt: null });
    advance(SKETCH_DEBOUNCE_MS);
    expect(slot.take()).toBeNull();
  });

  it('keeps Manual mode edits pending without producing a backend job', () => {
    const { slot, advance, frame, take } = harness('manual');
    slot.offer(frame(1));
    advance(1000);
    expect(slot.take()).toBeNull();
    slot.offer(frame(2, { trigger: 'manual' }));
    expect(take().tag.sequence).toBe(2);
  });

  it('invalidates on close immediately, but only releases warm state after safe retirement', () => {
    const { slot, advance, frame, take } = harness();
    slot.offer(frame(1));
    advance(SKETCH_DEBOUNCE_MS);
    const active = take();
    expect(slot.claimPost(active.tag)).toBe(true);
    slot.offer(frame(2));
    expect(slot.close('a')).toBe(true);
    expect(slot.pendingCount).toBe(0);
    expect(slot.isCurrent(active.tag)).toBe(false);
    expect(active.signal.aborted).toBe(false);
    expect(slot.takeRelease()).toBeNull();
    expect(slot.open('b', 'live')).toBe(false);
    expect(slot.retire(active.tag, true)).toBe(true);
    const ticket = slot.takeRelease();
    if (!ticket) throw new Error('expected owned warm models release');
    expect(slot.takeRelease()).toBeNull();
    expect(slot.settleRelease({ ...ticket }, true)).toBe(false);
    expect(slot.settleRelease(ticket, true)).toBe(true);
    expect(slot.open('b', 'live')).toBe(true);
    expect(slot.offer(frame(3)).accepted).toBe(false);
  });

  it('waits 60 seconds and coalesces release without automatic retries after failure', () => {
    const { slot, advance, frame, take } = harness();
    slot.offer(frame(1, { trigger: 'manual' }));
    const active = take();
    expect(slot.claimPost(active.tag)).toBe(true);
    expect(slot.retire(active.tag, true)).toBe(true);
    advance(SKETCH_IDLE_RELEASE_MS - 1);
    expect(slot.takeRelease()).toBeNull();
    advance(1);
    const ticket = slot.takeRelease();
    if (!ticket) throw new Error('expected expired warm state release');
    slot.offer(frame(2, { trigger: 'manual' }));
    expect(slot.take()).toBeNull();
    expect(slot.settleRelease(ticket, false)).toBe(true);
    expect(slot.isReleaseBlocked).toBe(true);
    expect(slot.takeRelease()).toBeNull();
    expect(slot.takeRelease('normal_transition')).toBeNull();
    const explicitAgain = slot.takeRelease('manual_retry');
    if (!explicitAgain) throw new Error('expected explicitly approved retry');
    expect(slot.settleRelease(explicitAgain, true)).toBe(true);
    expect(take().tag.sequence).toBe(2);
  });
});
