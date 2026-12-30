/** D18 scheduler-local state. It never compiles, submits, cancels, frees VRAM or touches disk. */
export const SKETCH_DEBOUNCE_MS = 400;
export const SKETCH_IDLE_RELEASE_MS = 60_000;
export const SKETCH_MAX_PNG_BYTES = 5 * 256 * 1024;

export type SketchMode = 'live' | 'manual';
export type SketchTrigger = 'edit' | 'manual';
export type SketchReleaseCause = 'idle' | 'normal_transition' | 'manual_retry';

export interface SketchFrameTag {
  readonly sessionId: string;
  readonly sequence: number;
  readonly generation: number;
}

export interface SketchSnapshot<T> {
  readonly sessionId: string;
  readonly sequence: number;
  readonly bytes: Uint8Array;
  readonly context: T;
  readonly trigger: SketchTrigger;
  /** Policy already derived by the trusted host, never forwarded directly from an agent. */
  readonly requiresReview: boolean;
  readonly approvedCurrentFrame: boolean;
}

export type SketchOffer =
  | { readonly accepted: true; readonly tag: SketchFrameTag; readonly readyAt: number | null }
  | { readonly accepted: false; readonly reason: 'no_session' | 'stale' | 'invalid' };

/**
 * Internal, one-use holder for a host-validated PNG. Private bytes never appear in enumeration,
 * JSON/status results, or logs. The scheduler transfers them only to its trusted preparation.
 */
export class SketchPngHandle {
  #bytes: Uint8Array | null;

  private constructor(source: Uint8Array) {
    this.#bytes = Uint8Array.from(source);
  }

  static captureValidated(source: Uint8Array): SketchPngHandle {
    if (!(source instanceof Uint8Array) || source.byteLength < 1 || source.byteLength > SKETCH_MAX_PNG_BYTES) {
      throw new RangeError('Sketch PNG size out of bounds');
    }
    return new SketchPngHandle(source);
  }

  takeBytesForPreparation(): Uint8Array | null {
    const bytes = this.#bytes;
    this.#bytes = null;
    return bytes;
  }

  discard(): void {
    this.#bytes = null;
  }
}

export interface TakenSketch<T> {
  readonly tag: SketchFrameTag;
  readonly png: SketchPngHandle;
  readonly context: T;
  readonly userApproved: boolean;
  readonly signal: AbortSignal;
}

type Pending<T> = Omit<TakenSketch<T>, 'signal'> & { readonly readyAt: number | null };
interface VisibleSession {
  readonly id: string;
  readonly mode: SketchMode;
  sequence: number;
  latestTag: SketchFrameTag | null;
  activityAt: number;
}
interface Running {
  readonly tag: SketchFrameTag;
  readonly prepare: AbortController;
  posted: boolean;
}
interface WarmState {
  readonly token: number;
  readonly sessionId: string;
  dueAt: number;
  releaseFailed: boolean;
}
export interface SketchReleaseTicket {
  readonly token: number;
  readonly sessionId: string;
}

const sameTag = (a: SketchFrameTag | null, b: SketchFrameTag | null): boolean =>
  a !== null && b !== null && a.sessionId === b.sessionId &&
  a.sequence === b.sequence && a.generation === b.generation;

export class LatestSketchSlot<T> {
  private session: VisibleSession | null = null;
  private pending: Pending<T> | null = null;
  private running: Running | null = null;
  private warm: WarmState | null = null;
  private releasing: SketchReleaseTicket | null = null;
  private generation = 0;

  constructor(private readonly now: () => number = Date.now) {}

  open(sessionId: string, mode: SketchMode): boolean {
    if (!sessionId || sessionId.length > 128 || (mode !== 'live' && mode !== 'manual') ||
        this.session || this.running || this.warm || this.releasing) return false;
    this.session = { id: sessionId, mode, sequence: 0, latestTag: null, activityAt: this.now() };
    return true;
  }

  get pendingCount(): 0 | 1 { return this.pending ? 1 : 0; }
  get activeTag(): SketchFrameTag | null { return this.running?.tag ?? null; }
  get latestTag(): SketchFrameTag | null { return this.session?.latestTag ?? null; }
  get nextFrameAt(): number | null {
    return !this.running && !this.releasing && !this.warm?.releaseFailed ? this.pending?.readyAt ?? null : null;
  }
  get nextPurgeAt(): number | null {
    return !this.running && !this.releasing && this.warm && !this.warm.releaseFailed ? this.warm.dueAt : null;
  }
  get isReleasing(): boolean { return this.releasing !== null; }
  get hasDeferredModels(): boolean { return this.warm !== null; }
  get isReleaseBlocked(): boolean { return this.warm?.releaseFailed === true; }

  isCurrent(tag: SketchFrameTag): boolean {
    return this.session?.id === tag.sessionId && sameTag(this.session.latestTag, tag);
  }

  offer(frame: SketchSnapshot<T>): SketchOffer {
    const session = this.session;
    if (!session || frame.sessionId !== session.id) return { accepted: false, reason: 'no_session' };
    if (!Number.isSafeInteger(frame.sequence) || frame.sequence < 1 ||
        !(frame.bytes instanceof Uint8Array) || frame.bytes.byteLength === 0 ||
        frame.bytes.byteLength > SKETCH_MAX_PNG_BYTES ||
        (frame.trigger !== 'edit' && frame.trigger !== 'manual') ||
        this.generation >= Number.MAX_SAFE_INTEGER) return { accepted: false, reason: 'invalid' };
    if (frame.sequence <= session.sequence) return { accepted: false, reason: 'stale' };

    const now = this.now();
    const tag = Object.freeze({ sessionId: session.id, sequence: frame.sequence, generation: ++this.generation });
    const explicitApproval = frame.trigger === 'manual' && frame.approvedCurrentFrame === true;
    const readyAt = frame.requiresReview && !explicitApproval ? null
      : frame.trigger === 'manual' ? now
      : session.mode === 'live' ? now + SKETCH_DEBOUNCE_MS : null;
    const png = SketchPngHandle.captureValidated(frame.bytes);
    this.pending?.png.discard();
    session.sequence = frame.sequence;
    session.latestTag = tag;
    session.activityAt = now;
    this.pending = { tag, png, context: frame.context, userApproved: explicitApproval, readyAt };
    if (this.warm?.sessionId === session.id && !this.releasing && !this.warm.releaseFailed) {
      this.warm.dueAt = now + SKETCH_IDLE_RELEASE_MS;
    }
    // Abort only host-side preparation, not an existing ComfyUI submission or session teardown.
    if (this.running && !this.running.posted) this.running.prepare.abort();
    return { accepted: true, tag, readyAt };
  }

  take(): TakenSketch<T> | null {
    const frame = this.pending;
    if (!frame || frame.readyAt === null || frame.readyAt > this.now() ||
        this.running || this.releasing || this.warm?.releaseFailed ||
        (this.warm && this.warm.dueAt <= this.now()) || !this.isCurrent(frame.tag)) return null;
    const prepare = new AbortController();
    this.pending = null;
    this.running = { tag: frame.tag, prepare, posted: false };
    return { tag: frame.tag, png: frame.png, context: frame.context,
      userApproved: frame.userApproved, signal: prepare.signal };
  }

  /** Exactly at the existing scheduler's backend submit boundary, after the final live gate check. */
  claimPost(tag: SketchFrameTag): boolean {
    const running = this.running;
    if (!running || running.posted || running.prepare.signal.aborted ||
        !sameTag(running.tag, tag) || !this.isCurrent(tag) || this.releasing) return false;
    running.posted = true;
    return true;
  }

  /** Called by the serial pump only AFTER cancellation/reconciliation/retirement really completed. */
  retire(tag: SketchFrameTag, retainSafeLocalModels: boolean): boolean {
    const running = this.running;
    if (!running || !sameTag(running.tag, tag)) return false;
    this.running = null;
    const live = this.session?.id === tag.sessionId;
    if (retainSafeLocalModels && running.posted) {
      this.warm = { token: tag.generation, sessionId: tag.sessionId,
        dueAt: this.now() + (live ? SKETCH_IDLE_RELEASE_MS : 0), releaseFailed: false };
    } else if (this.warm) {
      this.warm.dueAt = this.now();
    }
    return true;
  }

  close(sessionId: string): boolean {
    if (!this.session || sessionId !== this.session.id) return false;
    this.session = null;
    this.pending?.png.discard();
    this.pending = null;
    if (this.running && !this.running.posted) this.running.prepare.abort();
    if (this.warm?.sessionId === sessionId) this.warm.dueAt = this.now();
    return true;
  }

  /** Only the scheduler's shared purge owner consumes this ticket and invokes the actual /free. */
  takeRelease(cause: SketchReleaseCause = 'idle'): SketchReleaseTicket | null {
    const warm = this.warm;
    if (!warm || this.running || this.releasing || (warm.releaseFailed && cause !== 'manual_retry') ||
        (cause === 'idle' && this.now() < warm.dueAt)) return null;
    const ticket = Object.freeze({ token: warm.token, sessionId: warm.sessionId });
    this.releasing = ticket;
    return ticket;
  }

  settleRelease(ticket: SketchReleaseTicket, success: boolean): boolean {
    const current = this.releasing;
    if (!current || ticket !== current || !this.warm || this.warm.token !== ticket.token) return false;
    this.releasing = null;
    if (success) this.warm = null;
    else this.warm.releaseFailed = true; // No timer retry loop; explicit retry/normal takeover owns it.
    return true;
  }
}
