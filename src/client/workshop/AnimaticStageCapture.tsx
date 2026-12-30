import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PanelProps } from '../scratch/LearningCoach.js';
import type { StoryboardTab } from '../../shared/types.js';
import { resolveHardwareTierId } from '../../compiler/presets.js';
import { download } from './ComicEditor.js';
import { recordAnimaticCanvasWebM, type AnimaticCanvasWebM } from './animatic-canvas-recording.js';
import {
  animaticStageSize, paintAnimaticStage, planAnimaticStage, type AnimaticStageTiming,
} from './animatic-stage-preview.js';

interface Props extends PanelProps {
  readonly shots: readonly StoryboardTab[];
  readonly timing: AnimaticStageTiming;
}

type Motion = { abort: AbortController; raf: number };

export function AnimaticStageCapture({ store, snapshot, shots, timing }: Props) {
  const { storyboard, hostWorkspaceRevision, localWorkspaceVersion, conflictDraft } = snapshot;
  const { workspaceId } = snapshot.workspace;
  const { bpm, signature, fps, counts, grid } = timing;
  const scope = useMemo(() => ({
    workspaceId, storyboard, hostWorkspaceRevision, localWorkspaceVersion, conflictDraft, shots,
    timing: { bpm, signature, fps, counts, grid },
  }), [workspaceId, storyboard, hostWorkspaceRevision, localWorkspaceVersion, conflictDraft, shots, bpm, signature, fps, counts, grid]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const motion = useRef<Motion | null>(null);
  const currentScope = useRef<typeof scope | null>(null);
  const lastDownload = useRef<symbol | null>(null);
  const [mode, setMode] = useState<'idle' | 'playing' | 'recording'>('idle');
  const [notice, setNotice] = useState('');
  const [ready, setReady] = useState<{ scope: typeof scope; clip: AnimaticCanvasWebM; ticket: symbol } | null>(null);

  function release() {
    const prior = motion.current;
    motion.current = null;
    if (!prior) return;
    prior.abort.abort();
    cancelAnimationFrame(prior.raf);
  }
  function stop(message: string) {
    release();
    setMode('idle');
    setReady(null);
    setNotice(message);
  }

  useLayoutEffect(() => {
    currentScope.current = scope;
    stop('');
    canvas.current?.getContext('2d')?.clearRect(0, 0, animaticStageSize.width, animaticStageSize.height);
    const hide = () => { if (document.visibilityState === 'hidden') stop('页面已隐藏，线框操作已取消。'); };
    const leaving = () => stop('线框操作已取消。');
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', leaving);
    return () => {
      currentScope.current = null;
      release();
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', leaving);
    };
  }, [scope]);

  const available = !!storyboard && !conflictDraft && shots.length > 0 &&
    storyboard.tabs.some(tab => tab.tabId === storyboard.activeTabId && tab.workspace.workspaceId === workspaceId);
  const nativeAvailable = typeof HTMLCanvasElement !== 'undefined' &&
    typeof HTMLCanvasElement.prototype.captureStream === 'function' && typeof MediaRecorder !== 'undefined' &&
    typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported('video/webm;codecs=vp8');

  function sourceCurrent() {
    const latest = store.getSnapshot();
    return document.visibilityState !== 'hidden' && currentScope.current === scope &&
      latest.workspace.workspaceId === workspaceId && latest.storyboard === storyboard &&
      latest.localWorkspaceVersion === localWorkspaceVersion && latest.hostWorkspaceRevision === hostWorkspaceRevision &&
      !latest.conflictDraft;
  }

  function start(kind: 'playing' | 'recording') {
    const surface = canvas.current;
    if (!surface || !available || !sourceCurrent() || motion.current || (kind === 'recording' && !nativeAvailable)) return;
    setReady(null);
    let draw: (index: number) => void;
    let plan: ReturnType<typeof planAnimaticStage>;
    try {
      const ctx = surface.getContext('2d');
      if (!ctx) throw new Error('No canvas context');
      plan = planAnimaticStage(workspaceId, shots.map(({ tabId, shotCode, titleZh, workspace }) => ({
        tabId, shotCode, titleZh,
        tier: resolveHardwareTierId(workspace.blocks[workspace.rootHatId]?.params.tier, 'balanced_864p'),
      })), scope.timing);
      draw = index => {
        if (!sourceCurrent()) throw new Error('Stage scope changed');
        paintAnimaticStage(ctx, plan, index);
      };
      draw(0);
    } catch {
      setNotice('线框预览无法启动。请选择当前项目镜头，并检查 BPM、拍数或网格。');
      return;
    }

    const active: Motion = { abort: new AbortController(), raf: 0 };
    motion.current = active;
    setMode(kind);
    setNotice(kind === 'recording' ? '正在录制无声线框…' : '正在播放线框预览…');
    if (kind === 'recording') {
      void recordAnimaticCanvasWebM(surface, draw, {
        confirmed: true, fps: plan.fps, frameCount: plan.frameCount, signal: active.abort.signal,
      }).then(clip => {
        if (motion.current !== active) return;
        if (!sourceCurrent()) {
          stop('当前项目已变化，录制已舍弃。');
          return;
        }
        motion.current = null;
        setMode('idle');
        setReady({ scope, clip, ticket: Symbol('preview') });
        setNotice('无声 WebM 已就绪，尚未下载。');
      }, () => {
        if (motion.current === active) stop('未生成短片；录制已取消或浏览器不支持。');
      });
      return;
    }
    const startAt = performance.now();
    let last = 0;
    const tick = (now: number) => {
      if (motion.current !== active) return;
      if (!sourceCurrent()) { stop('当前项目已变化，预览已取消。'); return; }
      const elapsed = now - startAt;
      const next = Math.min(plan.frameCount - 1, Math.floor(elapsed * plan.fps / 1000));
      try { if (next > last) { draw(next); last = next; } }
      catch { stop('无法显示线框画面。'); return; }
      if (elapsed >= plan.durationMs) {
        motion.current = null;
        setMode('idle');
        setNotice('线框预览结束。');
      } else active.raf = requestAnimationFrame(tick);
    };
    active.raf = requestAnimationFrame(tick);
  }

  function downloadReady() {
    if (!ready || ready.scope !== scope || !sourceCurrent() || motion.current || lastDownload.current === ready.ticket) return;
    lastDownload.current = ready.ticket;
    setReady(null);
    download('animatic-preview.webm', ready.clip.blob);
    setNotice('已请求下载无声线框 WebM。');
  }

  return <section aria-label="Animatic 线框舞台">
    <h3>Animatic 线框舞台</h3>
    <p>只播放当前分镜时间轴的前 2 秒或更短，显示拍点、字幕和线框。不含成图、音频或屏幕录制。</p>
    <canvas ref={canvas} width={animaticStageSize.width} height={animaticStageSize.height}
      style={{ display: 'block', width: '100%', maxWidth: animaticStageSize.width, height: 'auto', background: '#131b2b' }}
      role="img" aria-label="线框舞台画面"/>
    <div className="cs-sheet-row">
      <button type="button" disabled={!available || mode !== 'idle'} onClick={() => start('playing')}>播放线框预览</button>
      <button type="button" disabled={!available || !nativeAvailable || mode !== 'idle'}
        onClick={() => start('recording')}>录制无声线框 WebM</button>
      <button type="button" disabled={mode === 'idle'} onClick={() => stop('线框操作已停止，未完成短片已舍弃。')}>停止并舍弃</button>
      <button type="button" disabled={!ready || ready.scope !== scope || mode !== 'idle'}
        onClick={downloadReady}>下载无声线框 WebM</button>
    </div>
    <p aria-live="polite" role="status">{notice || (!nativeAvailable ? '当前浏览器不支持 VP8 线框录制。' : '')}</p>
  </section>;
}
