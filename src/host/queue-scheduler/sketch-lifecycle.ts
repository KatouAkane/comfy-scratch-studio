import type { QueueJobRecord } from '../../shared/index.js';
import { SKETCH_PREVIEW_COMPILATION, type InternalJobEntry, type SubmitWorkspaceParams } from './contracts.js';
import {
  LatestSketchSlot,
  type SketchFrameTag,
  type SketchMode,
  type SketchOffer,
  type SketchReleaseCause,
  type SketchReleaseTicket,
  type SketchTrigger,
} from './live-sketch-slot.js';
import { QueueSchedulerPreflight } from './preflight.js';

export type SketchPhase = 'idle' | 'manual' | 'review' | 'pending' | 'preparing' |
  'running' | 'succeeded' | 'cancelled' | 'blocked' | 'failed' | 'closed';

export interface SketchState {
  readonly sessionId: string;
  readonly mode: SketchMode;
  readonly tag: SketchFrameTag | null;
  readonly pending: SketchFrameTag | null;
  readonly active: SketchFrameTag | null;
  readonly phase: SketchPhase;
  readonly pendingCount: 0 | 1;
  readonly jobId?: string;
  readonly resultRef?: string;
}

export interface SketchOpen {
  readonly sessionId: string;
  readonly mode: SketchMode;
  /** Trusted closure over session scope, authoritative workspace/gate epoch and local backend. */
  readonly isCurrent: () => boolean;
  readonly onChange?: (state: SketchState) => void;
}

export interface SketchPreparedByHost {
  readonly params: SubmitWorkspaceParams;
  readonly isCurrent?: () => boolean;
  readonly cleanup?: () => void | Promise<void>;
}

export interface SketchOfferInput {
  readonly sessionId: string;
  readonly sequence: number;
  readonly bytes: Uint8Array;
  readonly trigger: SketchTrigger;
  readonly requiresReview: boolean;
  readonly approvedCurrentFrame: boolean;
}

export type PrepareSketchOnHost = (
  ownedPng: Uint8Array, tag: SketchFrameTag, signal: AbortSignal,
) => Promise<SketchPreparedByHost | null>;

function guardedSketchResultRef(raw: string): boolean {
  const prefix = 'comfy-scratch/api/media/view?';
  if (raw.length > 1024 || !raw.startsWith(prefix) || raw.includes('#')) return false;
  const q = new URLSearchParams(raw.slice(prefix.length));
  if ([...q.keys()].some((key) => !['filename', 'type', 'subfolder'].includes(key)) ||
      q.getAll('filename').length !== 1 || q.getAll('type').length !== 1 ||
      q.getAll('subfolder').length > 1 || q.get('type') !== 'temp') return false;
  const filename = q.get('filename') ?? '';
  const subfolder = q.get('subfolder') ?? '';
  if ([...filename].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return false;
  return /^[^/\\\0]+\.(?:png|jpe?g|webp)$/i.test(filename) && !filename.includes('..') &&
    (!subfolder || subfolder.split('/').every((part) => /^[A-Za-z0-9_-]+$/.test(part)));
}

interface SketchBinding {
  readonly entry: InternalJobEntry;
  readonly tag: SketchFrameTag;
  readonly userApproved: boolean;
  readonly verifyPrepared?: () => boolean;
}

/** Extra ownership in front of, not beside, the one existing backend pump. */
export abstract class QueueSchedulerSketch extends QueueSchedulerPreflight {
  protected readonly sketchSlot = new LatestSketchSlot<PrepareSketchOnHost>(() => this.now());
  protected retireQueueEntry: InternalJobEntry | null = null;
  private sketchSession: SketchOpen | null = null;
  private sketchState: SketchState | null = null;
  private sketchBinding: SketchBinding | null = null;
  private sketchWake: ReturnType<typeof setTimeout> | null = null;
  private sketchWork: Promise<void> | null = null;
  private releaseSketchNow = false;

  openSketchSession(open: SketchOpen): boolean {
    if (!this.sketchLocallyEligible() || !this.accepts(open.isCurrent) ||
        !this.sketchSlot.open(open.sessionId, open.mode)) return false;
    this.sketchSession = open;
    this.reportSketch(null, 'idle');
    return true;
  }

  offerSketchFrame(frame: SketchOfferInput, prepare: PrepareSketchOnHost): SketchOffer {
    const session = this.sketchSession;
    if (!session || session.sessionId !== frame.sessionId || !this.sketchLocallyEligible() ||
        !this.accepts(session.isCurrent)) return { accepted: false, reason: 'no_session' };
    const requiresReview = frame.requiresReview || this.getCurrentGateModeFn?.() === 'review_first';
    const offer = this.sketchSlot.offer({ ...frame, requiresReview, context: prepare });
    if (offer.accepted) {
      this.reportSketch(offer.tag, offer.readyAt !== null ? 'pending' :
        requiresReview ? 'review' : 'manual');
      this.clearSketchWake();
      void this.pump();
    }
    return offer;
  }

  getSketchState(): SketchState | null {
    const state = this.sketchState;
    if (!state) return null;
    const active = this.sketchSlot.activeTag;
    return Object.freeze({ ...state, active: active?.sessionId === state.sessionId ? active : null,
      pending: this.sketchSlot.pendingCount && this.sketchSession ? this.sketchSlot.latestTag : null,
      pendingCount: this.sketchSlot.pendingCount });
  }

  hasSketchBackendWork(): boolean {
    return this.sketchSlot.activeTag !== null || this.sketchSlot.isReleasing || this.sketchWork !== null;
  }

  /** Host profile/teardown must not outlive any live session or retained local residency. */
  hasSketchEnvironmentHold(): boolean {
    return this.sketchSession !== null || this.hasSketchBackendWork() || this.sketchSlot.hasDeferredModels;
  }

  closeSketchSession(sessionId: string, options?: { readonly cancelActive?: boolean }): boolean {
    const session = this.sketchSession;
    if (!session || sessionId !== session.sessionId || !this.sketchSlot.close(sessionId)) return false;
    this.reportSketch(null, 'closed');
    this.sketchSession = null;
    this.clearSketchWake();
    const binding = this.sketchBinding;
    if (options?.cancelActive === true && binding?.tag.sessionId === sessionId &&
        this.activeRun?.entry === binding.entry) {
      // This explicit cancel is targeted only to the exact owner. Reuse existing reconciliation.
      void this.cancelJob(binding.entry.record.jobId).catch(() => {});
    }
    void this.pump();
    return true;
  }

  protected shouldRouteSketchJob(record: QueueJobRecord): boolean {
    const binding = this.sketchBinding;
    if (!binding || record.jobId !== binding.entry.record.jobId) return false;
    if (!this.sketchAuthority(binding.tag, binding.userApproved) ||
        (binding.verifyPrepared && !this.accepts(binding.verifyPrepared))) return true;
    const status = record.status;
    if (status === 'cancelled') {
      this.reportSketch(binding.tag, 'cancelled', record.jobId);
    } else if (status === 'failed' || status === 'deadlocked_terminated') {
      this.reportSketch(binding.tag, 'failed', record.jobId);
    } else if (status === 'running') {
      this.reportSketch(binding.tag, 'running', record.jobId);
    }
    return true;
  }

  protected async sketchBackendIsQuiescent(): Promise<boolean> {
    if (!this.sketchLocallyEligible()) return false;
    try {
      const queue = this.assertValidQueueSnapshot(await this.comfyClient.getQueue());
      return this.sketchLocallyEligible() && queue.queueRunning.length === 0 && queue.queuePending.length === 0;
    } catch {
      return false;
    }
  }

  protected canDispatchSketchEntry(entry: InternalJobEntry): boolean {
    const binding = this.sketchBinding;
    if (!entry.ephemeralSketch) return true;
    if (!binding || binding.entry !== entry) return false;
    return this.normalQueue.length === 0 && this.sketchAuthority(binding.tag, binding.userApproved) &&
      (!binding.verifyPrepared || this.accepts(binding.verifyPrepared));
  }

  protected claimSketchPost(entry: InternalJobEntry): boolean {
    const binding = this.sketchBinding;
    if (!entry.ephemeralSketch) return true;
    if (!binding || binding.entry !== entry) return false;
    return this.canDispatchSketchEntry(entry) && this.sketchSlot.claimPost(binding.tag);
  }

  protected runSketchIfReady(): Promise<void> | null {
    const taken = this.sketchSlot.take();
    if (!taken) return null;
    const operation = Promise.resolve().then(async () => {
      let host: SketchPreparedByHost | null = null;
      let entry: InternalJobEntry | null = null;
      try {
        if (!this.sketchAuthority(taken.tag, taken.userApproved)) return;
        const bytes = taken.png.takeBytesForPreparation();
        if (!bytes) return;
        this.reportSketch(taken.tag, 'preparing');
        host = await taken.context(bytes, taken.tag, taken.signal);
        if (!host || taken.signal.aborted || !this.sketchAuthority(taken.tag, taken.userApproved) ||
            (host.isCurrent && !this.accepts(host.isCurrent))) {
          if (this.sketchSlot.isCurrent(taken.tag)) this.reportSketch(taken.tag, 'blocked');
          return;
        }
        const prepared = this.prepareSubmission({
          ...host.params, targetQueue: 'normal', userApproved: taken.userApproved, deferAutoPurge: true,
        }, SKETCH_PREVIEW_COMPILATION);
        if (!('entry' in prepared)) {
          this.reportSketch(taken.tag, prepared.status === 'awaiting_user_approval' ? 'review' : 'blocked');
          return;
        }
        entry = { ...prepared.entry, ephemeralSketch: true };
        this.sketchBinding = { entry, tag: taken.tag, userApproved: taken.userApproved,
          ...(host.isCurrent ? { verifyPrepared: host.isCurrent } : {}) };
        this.jobsById.set(entry.record.jobId, entry);
        this.modelLoadGeneration += 1;
        this.retireQueueEntry = entry;
        this.clearAutoPurgeTimer();
        await this.executeSingleJob(entry);
      } catch {
        if (this.sketchSlot.isCurrent(taken.tag)) this.reportSketch(taken.tag, 'failed');
      } finally {
        // A logical terminal record is not backend proof. Keep staged assets and the serial
        // owner until the same recovery fences used for ordinary jobs have actually opened.
        if (entry) {
          while (this.deadlockRecoveryBarrier || this.uncertainBackendBarrier) {
            if (this.deadlockRecoveryBarrier) await this.deadlockRecoveryBarrier;
            if (this.uncertainBackendBarrier) await this.uncertainBackendBarrier;
          }
        }
        taken.png.discard();
        let cleaned = true;
        if (host?.cleanup) {
          try { await host.cleanup(); } catch { cleaned = false; }
        }
        if (entry) {
          this.jobsById.delete(entry.record.jobId);
          this.recoveryOffers.delete(entry.record.jobId);
          if (this.retireQueueEntry === entry) this.retireQueueEntry = null;
        }
        this.sketchBinding = null;
        // A failed/cancelled accepted sketch may still have loaded models. Force its shared
        // release ticket before the next work instead of treating failure as an empty backend.
        if (entry && (entry.record.status !== 'succeeded' || !cleaned ||
            this.pausedByReturn || this.pendingImmediatePurgeOnReturn)) this.releaseSketchNow = true;
        const locallyLoaded = Boolean(entry && this.modelsPotentiallyLoaded && !this.processManager.remoteAttached);
        this.sketchSlot.retire(taken.tag, locallyLoaded);
        if (!this.sketchSlot.hasDeferredModels) this.releaseSketchNow = false;
        if (entry?.record.status === 'succeeded' &&
            this.sketchAuthority(taken.tag, taken.userApproved) &&
            (!host?.isCurrent || this.accepts(host.isCurrent))) {
          // Rendering retrieves the result through the existing authenticated media route,
          // which still applies its real-root and raster-content guardrails.
          const ref = cleaned ? entry.record.outputImageUrls.find(guardedSketchResultRef) : undefined;
          this.reportSketch(taken.tag, ref ? 'succeeded' : 'failed', entry.record.jobId, ref);
        }
      }
    });
    const settled = operation.finally(() => {
      if (this.sketchWork === settled) this.sketchWork = null;
    });
    this.sketchWork = settled;
    return settled;
  }

  protected clearSketchWake(): void {
    if (this.sketchWake) clearTimeout(this.sketchWake);
    this.sketchWake = null;
  }

  protected armSketchWake(): void {
    this.clearSketchWake();
    if (this.disposed || this.pumpInFlight || this.activeRun) return;
    const times = [this.sketchSlot.nextFrameAt, this.sketchSlot.nextPurgeAt]
      .filter((ms): ms is number => ms !== null);
    if (!times.length) return;
    this.sketchWake = setTimeout(() => {
      this.sketchWake = null;
      void this.pump();
    }, Math.max(0, Math.min(...times) - this.now()));
    this.sketchWake.unref?.();
  }

  protected stopSketchLifecycle(): Promise<void> {
    this.clearSketchWake();
    if (this.sketchSession) this.closeSketchSession(this.sketchSession.sessionId);
    return this.sketchWork ?? Promise.resolve();
  }

  protected takeSketchPurge(cause: SketchReleaseCause): SketchReleaseTicket | null {
    return this.sketchSlot.takeRelease(cause === 'idle' && this.releaseSketchNow ? 'normal_transition' : cause);
  }

  protected settleSketchPurge(ticket: SketchReleaseTicket, success: boolean): void {
    if (this.sketchSlot.settleRelease(ticket, success) && success) this.releaseSketchNow = false;
  }

  private sketchLocallyEligible(): boolean {
    return !this.disposed && !this.isEnvSwitchInProgressFn?.() &&
      !this.processManager.remoteAttached && !this.processManager.isExternalUnmanagedInstance &&
      this.getRemoteBackend?.() === undefined;
  }

  private sketchAuthority(tag: SketchFrameTag, approved: boolean): boolean {
    const session = this.sketchSession;
    return !!session && session.sessionId === tag.sessionId && this.sketchSlot.isCurrent(tag) &&
      this.sketchLocallyEligible() && this.accepts(session.isCurrent) &&
      (approved || this.getCurrentGateModeFn?.() !== 'review_first');
  }

  private accepts(check: () => boolean): boolean {
    try { return check() === true; } catch { return false; }
  }

  private reportSketch(tag: SketchFrameTag | null, phase: SketchPhase,
    jobId?: string, resultRef?: string): void {
    const session = this.sketchSession;
    if (!session || (tag && !this.sketchSlot.isCurrent(tag))) return;
    const state = Object.freeze({
      sessionId: session.sessionId, mode: session.mode, tag, phase,
      pending: this.sketchSlot.pendingCount ? this.sketchSlot.latestTag : null,
      active: this.sketchSlot.activeTag, pendingCount: this.sketchSlot.pendingCount,
      ...(jobId ? { jobId } : {}), ...(resultRef ? { resultRef } : {}),
    });
    this.sketchState = state;
    try { session.onChange?.(state); } catch { /* isolate host subscriber */ }
  }
}
