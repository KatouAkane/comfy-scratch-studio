import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  readSketchReference,
  SketchCanvas,
  sketchPoint,
  SKETCH_HEIGHT,
  SKETCH_WIDTH,
  type SketchPoint,
  type SketchTool,
} from './sketch-canvas.js';

export interface CapturedSketch {
  /** A private frozen image, encoded lazily at the browser transport boundary. */
  readonly png: () => Promise<Blob>;
  readonly guidePct: number;
}

export interface LiveSketchPadProps {
  readonly variant: 'dock' | 'wide';
  readonly canRequestPreview: boolean;
  /** Already derived from host policy and fresh explicit user opt-in, not inferred here. */
  readonly liveEnabled: boolean;
  readonly sessionControls?: React.ReactNode;
  readonly onChange: (current?: CapturedSketch) => void;
  readonly onManualPreview: (current: CapturedSketch) => void;
  readonly onClose: () => void;
}

const TOOLS: readonly { id: SketchTool; label: string }[] = [
  { id: 'pen', label: '画笔' },
  { id: 'fill', label: '色块' },
  { id: 'eraser', label: '橡皮' },
  { id: 'picker', label: '吸管' },
];

const controls: React.CSSProperties = {
  background: 'var(--cs-surface-elevated)',
  color: 'var(--cs-text-primary)',
  border: '1px solid var(--cs-border-strong)',
  borderRadius: 6,
  padding: '4px 8px',
  font: 'inherit',
  minHeight: 30,
};
const bar: React.CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 5,
  minWidth: 0,
};
const field: React.CSSProperties = { display: 'inline-flex', gap: 5, alignItems: 'center', fontSize: 12 };
const layer: React.CSSProperties = {
  position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block',
};

/** Local drawing only. Host/session control is injected; no global listener, fetch or token. */
export function LiveSketchPad(props: LiveSketchPadProps): React.ReactElement {
  const { variant, canRequestPreview, liveEnabled, sessionControls, onChange, onManualPreview, onClose } = props;
  const label = useId();
  const base = useRef<HTMLCanvasElement>(null), ink = useRef<HTMLCanvasElement>(null);
  const model = useRef<SketchCanvas | null>(null);
  const pointer = useRef<number | null>(null);
  const refVersion = useRef(0);
  const guideValue = useRef(55);
  const previewPolicy = useRef({ canRequestPreview, liveEnabled, onChange });
  useLayoutEffect(() => {
    previewPolicy.current = { canRequestPreview, liveEnabled, onChange };
  }, [canRequestPreview, liveEnabled, onChange]);
  const [ready, setReady] = useState(false);
  const [tool, setTool] = useState<SketchTool>('pen');
  const [strokeColor, setStrokeColor] = useState('#111827');
  const [background, setBackground] = useState('#ffffff');
  const [opacity, setOpacity] = useState(65);
  const [width, setWidth] = useState(8);
  const [guide, setGuide] = useState(55);
  const [canUndo, setCanUndo] = useState(false);
  const [hasReference, setHasReference] = useState(false);
  const [loadingRef, setLoadingRef] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [error, setError] = useState('');
  const [focus, setFocus] = useState(false);
  const [cursor, setCursor] = useState<SketchPoint>(sketchPoint(SKETCH_WIDTH / 2, SKETCH_HEIGHT / 2));

  useEffect(() => {
    if (!base.current || !ink.current) return;
    try {
      model.current = new SketchCanvas(base.current, ink.current);
      setReady(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法打开草图画板');
    }
    return () => {
      refVersion.current++;
      model.current?.dispose();
      model.current = null;
      pointer.current = null;
    };
  }, []);

  function capture(guidePct = guideValue.current): CapturedSketch | undefined {
    const current = model.current;
    if (!current || pointer.current !== null || current.hasActiveStroke()) return undefined;
    return { png: current.capture(), guidePct };
  }

  function changed(guidePct = guideValue.current): void {
    setCanUndo(model.current?.canUndo() ?? false);
    const { liveEnabled: live, canRequestPreview: allowed, onChange: notify } = previewPolicy.current;
    notify(live && allowed ? capture(guidePct) : undefined);
  }

  function undo(): void {
    if (pointer.current === null && model.current?.undo()) changed();
  }

  function setBase(color: string, percent: number): void {
    model.current?.setBackground(color, percent / 100);
    changed();
  }

  async function chooseReference(file: File | undefined): Promise<void> {
    if (!file) return;
    const version = ++refVersion.current;
    setLoadingRef(true);
    setError('');
    try {
      const bitmap = await readSketchReference(file);
      const current = model.current;
      if (version !== refVersion.current || !current) {
        bitmap.close();
        return;
      }
      current.setReference(bitmap);
      setHasReference(true);
      changed();
    } catch (cause) {
      if (version === refVersion.current && model.current) {
        setError(cause instanceof Error ? cause.message : '无法读取参考图');
      }
    } finally {
      if (version === refVersion.current && model.current) setLoadingRef(false);
    }
  }

  function removeReference(): void {
    refVersion.current++;
    model.current?.setReference(null);
    setLoadingRef(false);
    setHasReference(false);
    changed();
  }

  function point(event: React.PointerEvent<HTMLCanvasElement>): SketchPoint {
    const box = event.currentTarget.getBoundingClientRect();
    return sketchPoint((event.clientX - box.left) * SKETCH_WIDTH / box.width,
      (event.clientY - box.top) * SKETCH_HEIGHT / box.height);
  }

  function pick(at: SketchPoint): void {
    const color = model.current?.pick(at);
    if (color) setStrokeColor(color);
    setTool('pen');
  }

  function cancelStroke(): void {
    if (pointer.current === null) return;
    const id = pointer.current;
    pointer.current = null;
    model.current?.cancel();
    if (ink.current?.hasPointerCapture(id)) ink.current.releasePointerCapture(id);
    setDrawing(false);
  }

  function key(event: React.KeyboardEvent<HTMLCanvasElement>): void {
    if (event.nativeEvent.isComposing || event.altKey) return;
    const undoKey = (event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'z';
    const move = !event.ctrlKey && !event.metaKey && (
      event.key === 'ArrowLeft' ? [-1, 0] as const : event.key === 'ArrowRight' ? [1, 0] as const
        : event.key === 'ArrowUp' ? [0, -1] as const : event.key === 'ArrowDown' ? [0, 1] as const : null
    );
    if (undoKey || (event.key === 'Escape' && pointer.current !== null) || move || event.code === 'Space') {
      event.preventDefault();
      event.stopPropagation();
    } else {
      return;
    }
    if (undoKey) { undo(); return; }
    if (event.key === 'Escape') { cancelStroke(); return; }
    if (event.ctrlKey || event.metaKey || pointer.current !== null) return;
    if (move) {
      const step = event.shiftKey ? 24 : 6;
      setCursor(old => sketchPoint(old.x + step * move[0], old.y + step * move[1]));
      return;
    }
    const current = model.current;
    if (!current || event.repeat) return;
    if (tool === 'picker') { pick(cursor); return; }
    current.begin(tool, cursor, strokeColor, width);
    if (current.finish(cursor)) changed();
  }

  return (
    <section data-sketch-panel="" aria-labelledby={label} style={{
      minWidth: 0, minHeight: 0, flex: '1 1 auto', overflowY: 'auto', overflowX: 'hidden',
      display: 'flex', flexDirection: 'column', gap: 7, padding: 8,
      background: 'var(--cs-surface-card)', color: 'var(--cs-text-primary)',
    }}>
      <div style={bar}>
        <strong id={label}>实时草图画板</strong>
        <button type="button" style={{ ...controls, marginInlineStart: 'auto' }} data-sketch-close="" onClick={onClose}>退出画板</button>
      </div>
      {sessionControls}
      <div style={bar} role="group" aria-label="草图工具">
        {TOOLS.map(item => (
          <button key={item.id} type="button" data-sketch-tool={item.id} aria-pressed={tool === item.id}
            style={{ ...controls, fontWeight: tool === item.id ? 'bold' : 'normal',
              borderColor: tool === item.id ? 'var(--cs-focus-ring)' : 'var(--cs-border-strong)' }}
            disabled={!ready} onClick={() => setTool(item.id)}>{item.label}</button>
        ))}
        <button type="button" data-sketch-undo="" style={controls} disabled={!canUndo || drawing} onClick={undo}>撤销</button>
        <label style={field}>画笔色
          <input type="color" aria-label="画笔颜色" value={strokeColor} onChange={e => setStrokeColor(e.currentTarget.value)} />
        </label>
        <label style={field}>粗细
          <input type="range" aria-label="画笔粗细" min={1} max={48} value={width} style={{ width: 84 }}
            onChange={e => setWidth(Number(e.currentTarget.value))} />
        </label>
      </div>
      <div style={{ ...bar, justifyContent: 'space-between' }}>
        <label style={field}>引导强度
          <input data-sketch-guide="" type="range" aria-label="构图引导强度" min={0} max={100} value={guide}
            style={{ width: 92 }}
            onChange={e => { const v = Number(e.currentTarget.value); guideValue.current = v; setGuide(v); changed(v); }} />
          <output>{guide}%</output>
        </label>
        <button type="button" style={controls} data-sketch-submit=""
          disabled={!ready || !canRequestPreview || drawing || loadingRef}
          onClick={() => { const frame = capture(); if (frame) onManualPreview(frame); }}>
          刷新本帧
        </button>
      </div>
      <div style={{ position: 'relative', width: '100%', maxWidth: variant === 'dock' ? 326 : SKETCH_WIDTH,
        aspectRatio: '4 / 3', flex: '0 0 auto', alignSelf: 'center', border: '1px solid var(--cs-border-strong)',
        background: 'var(--cs-surface-muted)', borderRadius: 6, overflow: 'hidden' }}>
        <canvas ref={base} aria-hidden="true" style={{ ...layer, pointerEvents: 'none' }} />
        <canvas ref={ink} data-sketch-canvas="" tabIndex={0}
          aria-label="草图画布，方向键移动，空格落笔，Ctrl+Z 撤销"
          style={{ ...layer, touchAction: 'none', cursor: tool === 'picker' ? 'crosshair' : 'default',
            outline: focus ? '2px solid var(--cs-focus-ring)' : undefined, outlineOffset: -2 }}
          onFocus={() => setFocus(true)}
          onBlur={() => setFocus(false)}
          onKeyDown={key}
          onPointerDown={event => {
            if (!event.isPrimary || event.button !== 0 || pointer.current !== null || !model.current) return;
            const at = point(event);
            setCursor(at);
            if (tool === 'picker') { pick(at); return; }
            // A newly started stroke makes an older not-yet-shown result stale immediately.
            previewPolicy.current.onChange(undefined);
            model.current.begin(tool, at, strokeColor, width);
            pointer.current = event.pointerId;
            setDrawing(true);
            try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* A synthetic pointer may not be capturable. */ }
          }}
          onPointerMove={event => {
            if (pointer.current === event.pointerId) model.current?.move(point(event));
          }}
          onPointerUp={event => {
            if (pointer.current !== event.pointerId) return;
            pointer.current = null;
            setDrawing(false);
            if (model.current?.finish(point(event))) changed();
          }}
          onPointerCancel={event => { if (pointer.current === event.pointerId) cancelStroke(); }}
          onLostPointerCapture={event => { if (pointer.current === event.pointerId) cancelStroke(); }}
        />
        {focus && <i aria-hidden="true" style={{
          position: 'absolute', width: 12, height: 12, pointerEvents: 'none',
          border: '2px solid var(--cs-focus-ring)', background: 'transparent',
          left: (cursor.x / SKETCH_WIDTH * 100) + '%', top: (cursor.y / SKETCH_HEIGHT * 100) + '%',
          transform: 'translate(-50%, -50%)',
        }} />}
      </div>
      <details>
        <summary>背景和参考底图</summary>
        <div style={bar}>
          <label style={field}>背景色
            <input type="color" aria-label="背景色" value={background} onChange={e => {
              const v = e.currentTarget.value;
              setBackground(v);
              setBase(v, opacity);
            }} />
          </label>
          <label style={field}>本地参考
            <input type="file" data-sketch-reference="" aria-label="选择本地参考图" accept="image/png,image/jpeg"
              style={{ maxWidth: 186 }} onChange={e => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = '';
                void chooseReference(file);
              }} />
          </label>
          {(hasReference || loadingRef) && <button type="button" style={controls} onClick={removeReference}>移除参考</button>}
          {hasReference && <label style={field}>叠影
            <input type="range" aria-label="参考层透明度" min={0} max={100} value={opacity} style={{ width: 90 }}
              onChange={e => { const v = Number(e.currentTarget.value); setOpacity(v); setBase(background, v); }} />
          </label>}
        </div>
        <p style={{ margin: '4px 0', fontSize: 12 }}>本地静态 PNG / JPEG，最大 2 MiB。参考层随已许可的预览草图一起提交，不单独上传。</p>
      </details>
      {error && <p role="alert" style={{ margin: 0 }}>{error}</p>}
    </section>
  );
}
