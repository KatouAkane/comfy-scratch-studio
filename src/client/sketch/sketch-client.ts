/** Browser-only latest frame hand-off. The Host still owns debounce, eligibility and execution. */
export interface SketchAim {
  readonly sessionId: string;
  readonly sequence: number;
}

/** Host-assigned on each accepted frame. Never sent as a client-issued permission. */
export interface SketchFrameTag extends SketchAim {
  readonly generation: number;
}

export interface SketchFrame<T> extends SketchAim {
  readonly encode: () => Promise<T>;
  readonly trigger: 'edit' | 'manual';
}

export const SKETCH_FRAME_MAX_BYTES = 5 * 256 * 1024;

export function sameSketchAim(a: SketchAim | null, b: SketchAim | null): boolean {
  return a !== null && b !== null && a.sessionId === b.sessionId && a.sequence === b.sequence;
}

export function sameSketchFrame(a: SketchFrameTag | null, b: SketchFrameTag | null): boolean {
  return a !== null && b !== null && sameSketchAim(a, b) && a.generation === b.generation;
}

export async function encodeSketchPng(capture: () => Promise<Blob>): Promise<string> {
  const blob = await capture();
  if (blob.type !== 'image/png' || !blob.size || blob.size > SKETCH_FRAME_MAX_BYTES) {
    throw new Error('草图 PNG 超出提交边界');
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取草图 PNG'));
    reader.onload = () => {
      const value = reader.result;
      const prefix = 'data:image/png;base64,';
      if (typeof value !== 'string' || !value.startsWith(prefix)
          || value.length - prefix.length !== 4 * Math.ceil(blob.size / 3)) {
        reject(new Error('无效的草图 PNG 编码'));
        return;
      }
      resolve(value.slice(prefix.length));
    };
    reader.readAsDataURL(blob);
  });
}

/** Capture and network transfer each keep at most the single newest unposted revision. */
export class LatestSketchFrames<T, Reply> {
  private wanted: SketchAim | null = null;
  private scheduled: SketchAim | null = null;
  private pending: SketchFrame<T> | null = null;
  private disposed = false;
  private pumping = false;

  constructor(
    private readonly send: (aim: SketchAim, image: T, trigger: SketchFrame<T>['trigger']) => Promise<Reply>,
    private readonly onReply: (reply: Reply, aim: SketchAim) => void,
    private readonly onError: (error: unknown, aim: SketchAim) => void,
  ) {}

  /** New dirty content makes an older completion obsolete even before its replacement is posted. */
  invalidate(aim: SketchAim): void {
    if (this.disposed || !aim.sessionId || !Number.isSafeInteger(aim.sequence) || aim.sequence < 1) return;
    if (this.wanted?.sessionId === aim.sessionId && aim.sequence <= this.wanted.sequence) return;
    this.wanted = aim;
    if (!sameSketchAim(this.pending, aim)) this.pending = null;
  }

  submit(frame: SketchFrame<T>): boolean {
    if (this.disposed || !sameSketchAim(this.wanted, frame) || sameSketchAim(this.scheduled, frame)) return false;
    this.scheduled = { sessionId: frame.sessionId, sequence: frame.sequence };
    this.pending = frame;
    void this.drain();
    return true;
  }

  private async drain(): Promise<void> {
    if (this.pumping || this.disposed) return;
    this.pumping = true;
    try {
      while (!this.disposed && this.pending) {
        const frame = this.pending;
        this.pending = null;
        try {
          const image = await frame.encode();
          if (this.disposed || !sameSketchAim(this.wanted, frame)) continue;
          const reply = await this.send({ sessionId: frame.sessionId, sequence: frame.sequence }, image, frame.trigger);
          if (!this.disposed && sameSketchAim(this.wanted, frame)) this.onReply(reply, frame);
        } catch (error) {
          if (!this.disposed && sameSketchAim(this.wanted, frame)) this.onError(error, frame);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  /** Forget this session without forking a second pump while its former request drains. */
  reset(): void {
    this.wanted = null;
    this.scheduled = null;
    this.pending = null;
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }
}

export interface TaggedSketchPreview<T> {
  readonly tag: SketchFrameTag;
  readonly value: T;
}

/** A preview is visible only after its authoritative Host generation is acknowledged. */
export class SketchPresentationGate<T> {
  private desired: SketchAim | null = null;
  private accepted: SketchFrameTag | null = null;
  private early: TaggedSketchPreview<T> | null = null;

  seek(aim: SketchAim | null): void {
    if (sameSketchAim(this.desired, aim)
        || (aim && this.desired?.sessionId === aim.sessionId && aim.sequence < this.desired.sequence)) return;
    this.desired = aim;
    this.accepted = null;
    this.early = null;
  }

  acknowledge(tag: SketchFrameTag): TaggedSketchPreview<T> | null {
    if (!sameSketchAim(this.desired, tag) || !Number.isSafeInteger(tag.generation) || tag.generation < 1
        || (this.accepted !== null && !sameSketchFrame(this.accepted, tag))) return null;
    this.accepted = tag;
    const earlier = this.early;
    this.early = null;
    return earlier && sameSketchFrame(earlier.tag, tag) ? earlier : null;
  }

  acceptPreview(frame: TaggedSketchPreview<T>): TaggedSketchPreview<T> | null {
    if (!sameSketchAim(this.desired, frame.tag)) return null;
    if (!this.accepted) {
      this.early = frame;
      return null;
    }
    return sameSketchFrame(this.accepted, frame.tag) ? frame : null;
  }
}
