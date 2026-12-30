/** JSON shapes for the existing local workspace/queue endpoint actions, not agent authority. */
export type LiveSketchMode = 'manual' | 'live';
export type LiveSketchTrigger = 'edit' | 'manual';

export interface LiveSketchFrameTag {
  readonly sessionId: string;
  readonly sequence: number;
  readonly generation: number;
}
export type LiveSketchPhase =
  | 'idle' | 'manual' | 'review' | 'pending' | 'preparing' | 'running'
  | 'succeeded' | 'cancelled' | 'blocked' | 'failed' | 'closed';

export interface LiveSketchState {
  readonly sessionId: string;
  readonly mode: LiveSketchMode;
  readonly tag: LiveSketchFrameTag | null;
  readonly pending: LiveSketchFrameTag | null;
  readonly active: LiveSketchFrameTag | null;
  readonly pendingCount: 0 | 1;
  readonly phase: LiveSketchPhase;
  /** Existing Host guarded temp media link, never bytes, an outside URL or a filesystem path. */
  readonly resultRef?: string;
}

export type ConfigureLiveSketchRequest =
  | { readonly action: 'configure_live_sketch'; readonly op: 'open'; readonly mode: LiveSketchMode;
      readonly baseRevision: number; readonly consent?: true }
  | { readonly action: 'configure_live_sketch'; readonly op: 'close'; readonly sessionId: string }
  | { readonly action: 'configure_live_sketch'; readonly op: 'status' };

export interface OfferLiveSketchFrameRequest {
  readonly action: 'submit_sketch_frame';
  readonly sessionId: string;
  readonly sequence: number;
  readonly trigger: LiveSketchTrigger;
  readonly guidePct: number;
  readonly pngBase64: string;
  /** Only accepted by an authenticated local browser after an affirmative manual action. */
  readonly userApproved?: true;
}

export interface LiveSketchResult {
  readonly ok: boolean;
  readonly state: LiveSketchState | null;
  readonly available?: boolean;
  readonly code?: 'LOCAL_ONLY' | 'REVIEW_REQUIRED' | 'STALE_REVISION' | 'BUSY' | 'INVALID' | 'NOT_AVAILABLE';
  readonly error?: string;
}

export interface OfferLiveSketchFrameResult extends LiveSketchResult {
  readonly tag?: LiveSketchFrameTag;
  readonly readyAt?: number | null;
}
