import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import type {
  LiveSketchFrameTag, LiveSketchMode, LiveSketchPhase, LiveSketchResult, LiveSketchState,
  OfferLiveSketchFrameRequest, OfferLiveSketchFrameResult,
} from '../../shared/live-sketch-types.js';
import type { StudioStore, StudioStoreSnapshot } from '../store/studio-store.js';
import type { CapturedSketch } from './LiveSketchPad.js';
import type { SketchStageImage, SketchStagePhase } from './LiveSketchPreview.js';
import { encodeSketchPng, LatestSketchFrames, sameSketchAim, SketchPresentationGate,
  type SketchAim } from './sketch-client.js';

interface SketchScope {
  readonly key: string;
  readonly canPreview: boolean;
  readonly gate: 'review_first' | 'auto_run';
}

interface SketchPorts {
  readonly scope: () => SketchScope;
  readonly open: (mode: LiveSketchMode, consent: boolean) => Promise<LiveSketchResult>;
  readonly close: (sessionId: string) => Promise<LiveSketchResult>;
  readonly read: () => Promise<LiveSketchResult>;
  readonly offer: (frame: OfferLiveSketchFrameRequest) => Promise<OfferLiveSketchFrameResult>;
  readonly resolve: (guarded: string) => string;
}

interface EncodedFrame {
  readonly pngBase64: string;
  readonly guidePct: number;
}

interface BrowserSession {
  readonly id: string;
  readonly mode: LiveSketchMode;
  readonly scope: SketchScope;
  readonly gate: SketchPresentationGate<LiveSketchState>;
  wanted: SketchAim | null;
  sequence: number;
  rank: number;
}

export interface SketchView {
  readonly open: boolean;
  readonly starting: boolean;
  readonly mode: LiveSketchMode | null;
  readonly phase: SketchStagePhase;
  readonly image?: SketchStageImage;
  readonly previous?: boolean;
  readonly detail?: string;
}
const CLOSED_VIEW: SketchView = Object.freeze({ open: false, starting: false, mode: null, phase: 'local' });
const PHASE_ORDER: Record<LiveSketchPhase, number> = {
  idle: 0, manual: 1, review: 1, pending: 2, preparing: 3, running: 4,
  succeeded: 5, cancelled: 5, blocked: 5, failed: 5, closed: 6,
};
const EXPLANATION: Record<NonNullable<LiveSketchResult['code']>, string> = {
  LOCAL_ONLY: '草图预览仅支持当前本机后端。画板仍可使用。',
  REVIEW_REQUIRED: '先审模式只允许你逐帧点击刷新；请检查当前门禁。',
  STALE_REVISION: '当前积木画布已变化，或尚未同步。同步后请重试。',
  BUSY: '已有一处草图预览或正在运行的任务。结束后再试。',
  INVALID: '当前草图未通过预览检查。请改动后重试。',
  NOT_AVAILABLE: '本机暂没有通过校验的草图预览配置。可以继续本地画图；不会下载模型。',
};

function validTag(tag: LiveSketchFrameTag | null | undefined): tag is LiveSketchFrameTag {
  return !!tag && typeof tag.sessionId === 'string' && !!tag.sessionId &&
    Number.isSafeInteger(tag.sequence) && tag.sequence > 0 &&
    Number.isSafeInteger(tag.generation) && tag.generation > 0;
}

/** Tighten the existing bridge resolver's input to only the Host guarded temporary media shape. */
export function guardedSketchMediaRef(value: unknown): string | null {
  const prefix = 'comfy-scratch/api/media/view?';
  if (typeof value !== 'string' || value.length > 1024 || !value.startsWith(prefix) || value.includes('#')) return null;
  const params = new URLSearchParams(value.slice(prefix.length));
  const file = params.get('filename') ?? '';
  const dir = params.get('subfolder') ?? '';
  if ([...params.keys()].some(key => !['filename', 'type', 'subfolder'].includes(key)) ||
      params.getAll('filename').length !== 1 || params.getAll('type').length !== 1 ||
      params.getAll('subfolder').length > 1 || params.get('type') !== 'temp' ||
      !/^[^/\\\u0000-\u001f\u007f]+\.(?:png|jpe?g|webp)$/i.test(file) || file.includes('..') ||
      (dir && !dir.split('/').every(part => /^[A-Za-z0-9_-]+$/.test(part)))) return null;
  const canonical = new URLSearchParams({ filename: file, type: 'temp' });
  if (dir) canonical.set('subfolder', dir);
  return prefix + canonical.toString();
}

function message(code?: LiveSketchResult['code']): string {
  return code && Object.prototype.hasOwnProperty.call(EXPLANATION, code)
    ? EXPLANATION[code]
    : '没有收到有效的预览确认，可以继续画图后重试。';
}

/** One local view, one Host session. Origin, execution, debounce and cleanup remain with the Host. */
export class SketchSessionController {
  private view = CLOSED_VIEW;
  private listeners = new Set<() => void>();
  private session: BrowserSession | null = null;
  private openingScope: SketchScope | null = null;
  private epoch = 0;
  private drawingRevision = 0;
  private closing: Promise<void> | null = null;
  private readonly frames: LatestSketchFrames<EncodedFrame, OfferLiveSketchFrameResult>;

  constructor(private readonly ports: SketchPorts) {
    this.frames = new LatestSketchFrames(
      (aim, encoded, trigger) => {
        const session = this.session;
        if (!session || session.id !== aim.sessionId || this.ports.scope().key !== session.scope.key) {
          throw new Error('stale sketch scope');
        }
        return this.ports.offer({ action: 'submit_sketch_frame', ...aim, ...encoded, trigger,
          ...(trigger === 'manual' ? { userApproved: true as const } : {}) });
      },
      (reply, aim) => {
        const session = this.session;
        if (session?.id === aim.sessionId) this.acknowledge(session, reply, aim);
      },
      () => this.update({ phase: 'failed', previous: !!this.view.image, detail: message() }),
    );
  }

  subscribe = (notify: () => void): (() => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };
  getSnapshot = (): SketchView => this.view;

  private update(patch: Partial<SketchView>): void {
    this.view = { ...this.view, ...patch };
    for (const notify of this.listeners) notify();
  }

  openPanel = (): void => {
    if (!this.view.open) this.update({ ...CLOSED_VIEW, open: true });
  };

  private detach(): BrowserSession | null {
    this.epoch++;
    this.openingScope = null;
    const old = this.session;
    this.session = null;
    this.frames.reset();
    old?.gate.seek(null);
    return old;
  }

  private closeQuietly(id: string): Promise<void> {
    const close = this.ports.close(id).then(() => {}, () => { /* Only Host-owned idle residency may expire. */ });
    const chained = this.closing ? Promise.all([this.closing, close]).then(() => {}) : close;
    this.closing = chained;
    void chained.then(() => { if (this.closing === chained) this.closing = null; });
    return chained;
  }

  closePanel = (): void => {
    const old = this.detach();
    if (old) this.closeQuietly(old.id);
    if (this.view.open) this.update({ ...CLOSED_VIEW, detail: undefined, image: undefined, previous: false });
  };

  stopLive = (): void => {
    if (this.session?.mode !== 'live' && !this.view.starting) return;
    const old = this.detach();
    if (old) this.closeQuietly(old.id);
    this.update({ mode: null, starting: false, phase: 'local', image: undefined, previous: false,
      detail: '实时预览已停止。画稿仍留在本地画板里。' });
  };

  syncScope = (): void => {
    const armed = this.session?.scope ?? this.openingScope;
    if (!armed || armed.key === this.ports.scope().key) return;
    const old = this.detach();
    if (old) this.closeQuietly(old.id);
    this.update({ mode: null, starting: false, phase: 'local', image: undefined, previous: false,
      detail: '工作区或门禁已变化，请重新确认预览。' });
  };

  startLive = (): void => {
    this.syncScope();
    if (this.ports.scope().gate === 'auto_run') void this.begin('live');
  };

  change = (frame?: CapturedSketch): void => {
    this.drawingRevision++;
    this.syncScope();
    const session = this.session;
    if (!session) return;
    const aim = this.invalidate(session);
    if (frame && session.mode === 'live' && session.scope.gate === 'auto_run') {
      this.submit(session, aim, frame, 'edit');
    } else {
      this.update({ phase: 'local', previous: !!this.view.image, detail: undefined });
    }
  };

  manualPreview = (frame: CapturedSketch): void => {
    this.syncScope();
    if (!this.view.open || this.view.starting || !this.ports.scope().canPreview) return;
    if (this.session) this.submit(this.session, this.invalidate(this.session), frame, 'manual');
    else void this.begin('manual', frame);
  };

  private async begin(mode: LiveSketchMode, frame?: CapturedSketch): Promise<void> {
    const scope = this.ports.scope();
    if (!this.view.open || this.view.starting || !scope.canPreview ||
        (mode === 'live' && scope.gate !== 'auto_run')) return;
    const revision = this.drawingRevision;
    const old = this.detach();
    const token = this.epoch;
    this.openingScope = scope;
    this.update({ starting: true, mode: null, phase: 'waiting', image: undefined, previous: false, detail: undefined });
    const current = (): boolean => token === this.epoch && this.view.open && this.ports.scope().key === scope.key;
    try {
      if (old) await this.closeQuietly(old.id);
      else if (this.closing) await this.closing;
      if (!current()) return;
      const result = await this.ports.open(mode, mode === 'live');
      const id = result.ok && result.state?.mode === mode &&
        typeof result.state.sessionId === 'string' && result.state.sessionId ? result.state.sessionId : '';
      if (!current()) {
        if (id) this.closeQuietly(id);
        return;
      }
      if (!id) {
        this.update({ starting: false, phase: 'blocked', detail: message(result.code) });
        return;
      }
      const session: BrowserSession = {
        id, mode, scope, wanted: null, sequence: 0, rank: 0, gate: new SketchPresentationGate(),
      };
      this.session = session;
      this.update({ starting: false, mode, phase: 'local',
        detail: mode === 'live' ? '只预览接下来的修改，不保存草稿。' : undefined });
      // Only the unchanged drawing that the user explicitly clicked may be approved.
      if (frame && revision === this.drawingRevision) {
        this.submit(session, this.invalidate(session), frame, 'manual');
      }
    } catch {
      if (current()) this.update({ starting: false, phase: 'blocked', detail: message() });
    } finally {
      if (token === this.epoch) {
        this.openingScope = null;
        if (this.view.starting) this.update({ starting: false, phase: 'local' });
      }
    }
  }

  private invalidate(session: BrowserSession): SketchAim {
    const aim = { sessionId: session.id, sequence: ++session.sequence };
    session.wanted = aim;
    session.rank = 0;
    session.gate.seek(aim);
    this.frames.invalidate(aim);
    return aim;
  }

  private submit(session: BrowserSession, aim: SketchAim, frame: CapturedSketch, trigger: 'manual' | 'edit'): void {
    this.update({ phase: 'waiting', previous: !!this.view.image, detail: undefined });
    if (this.session !== session) return;
    this.frames.submit({ ...aim, trigger, encode: async () => ({
      guidePct: frame.guidePct, pngBase64: await encodeSketchPng(frame.png),
    }) });
  }

  private acknowledge(session: BrowserSession, reply: OfferLiveSketchFrameResult, aim: SketchAim): void {
    this.syncScope();
    if (this.session !== session) return;
    if (!reply.ok || !validTag(reply.tag) || !sameSketchAim(aim, reply.tag)) {
      this.update({ phase: 'blocked', previous: !!this.view.image, detail: message(reply.code) });
      if (reply.code === 'STALE_REVISION' || reply.code === 'LOCAL_ONLY' || reply.code === 'NOT_AVAILABLE')
        void this.refreshActive();
      return;
    }
    const early = session.gate.acknowledge(reply.tag);
    if (early) this.present(session, early.value, early.tag);
    this.receive(reply.state);
  }

  receive = (state: LiveSketchState | null): void => {
    this.syncScope();
    const session = this.session;
    if (!session || !state || state.sessionId !== session.id || state.mode !== session.mode ||
        !Object.prototype.hasOwnProperty.call(PHASE_ORDER, state.phase)) return;
    if (state.phase === 'closed') {
      this.detach();
      this.update({ mode: null, starting: false, phase: 'local', image: undefined, previous: false,
        detail: '当前预览会话已结束。可继续本地画图。' });
      return;
    }
    if (!validTag(state.tag) || !sameSketchAim(session.wanted, state.tag)) return;
    const accepted = session.gate.acceptPreview({ tag: state.tag, value: state });
    if (accepted) this.present(session, accepted.value, accepted.tag);
  };

  async refreshActive(): Promise<void> {
    const current = this.session;
    if (!current) return;
    try {
      const result = await this.ports.read();
      if (this.session !== current) return;
      if ((result.ok && (!result.state || result.state.sessionId !== current.id)) ||
          result.code === 'LOCAL_ONLY' || result.available === false) {
        this.receive({ sessionId: current.id, mode: current.mode, phase: 'closed',
          tag: null, pending: null, active: null, pendingCount: 0 });
      } else if (result.ok) this.receive(result.state);
    } catch { /* Wait for the normal Host SSE reconnect. */ }
  }

  private present(session: BrowserSession, state: LiveSketchState, tag: LiveSketchFrameTag): void {
    const rank = PHASE_ORDER[state.phase];
    if (rank < session.rank || (session.rank === 5 && rank === 5)) return;
    session.rank = rank;
    switch (state.phase) {
      case 'succeeded': {
        const guarded = guardedSketchMediaRef(state.resultRef);
        if (guarded) {
          const src = this.ports.resolve(guarded);
          if (src) {
            this.update({ phase: 'ready', image: { tag, src }, previous: false, detail: undefined });
            break;
          }
        }
        this.update({ phase: 'failed', previous: !!this.view.image, detail: '宿主未提供有效的本地预览结果。' });
        break;
      }
      case 'preparing': case 'running': this.update({ phase: 'rendering' }); break;
      case 'pending': this.update({ phase: 'waiting' }); break;
      case 'manual': case 'review': this.update({ phase: 'review' }); break;
      case 'failed': case 'cancelled': this.update({ phase: 'failed' }); break;
      case 'blocked': this.update({ phase: 'blocked', detail: '宿主拦截了本帧。可以继续本地画图。' }); break;
      default: break;
    }
  }
}

function readScope(store: StudioStore): SketchScope {
  const value = store.getSnapshot();
  const { workspace, hostWorkspaceRevision, localWorkspaceVersion, health } = value;
  const local = !health.remoteCompute?.connected;
  const canPreview = local && store.hasLiveSketchTransport && value.compiled.ok &&
    hostWorkspaceRevision > 0 && !value.conflictDraft;
  return {
    key: JSON.stringify([workspace.workspaceId, workspace.gateMode, hostWorkspaceRevision,
      localWorkspaceVersion, local, canPreview]), canPreview, gate: workspace.gateMode,
  };
}

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export function useLiveSketch(store: StudioStore, snapshot: StudioStoreSnapshot) {
  const session = useMemo(() => new SketchSessionController({
    scope: () => readScope(store),
    open: (mode, consent) => store.openLiveSketch(mode, consent),
    close: id => store.closeLiveSketch(id),
    read: () => store.readLiveSketchState(),
    offer: frame => store.offerLiveSketchFrame(frame),
    resolve: guarded => store.resolveAssetUrl(guarded),
  }), [store]);
  const view = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const scope = readScope(store);
  useIsomorphicLayoutEffect(() => {
    const unlisten = store.subscribeLiveSketch(session.receive);
    return () => { unlisten(); session.closePanel(); };
  }, [store, session]);
  useIsomorphicLayoutEffect(() => { session.syncScope(); }, [session, scope.key]);
  useIsomorphicLayoutEffect(() => {
    if (snapshot.sseStatus === 'connected') void session.refreshActive();
  }, [session, snapshot.sseStatus]);
  return { session, view, gate: scope.gate, canPreview: scope.canPreview };
}
