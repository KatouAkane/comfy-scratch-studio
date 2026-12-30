import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KREA2_LARGE_MASK_RATIO_THRESHOLD } from '../../compiler/index.js';
import { buildRuntimeFetchHeaders } from '../runtime-bridge.js';
import type { InpaintRefineIntent, StudioStore, StudioStoreSnapshot } from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';
import {
  computeMaskAreaRatio,
  invertMaskBitmap,
  stampBrushStroke,
  tryDecodeRawRgbaPng,
} from './rgba-mask-synth.js';

function rememberMask(mask:Uint8Array,history:Uint8Array[]) {
  history.push(mask.slice());
  if (history.length>MAX_UNDO_SNAPSHOTS) history.shift();
}

export function invertWithHistory(mask:Uint8Array,history:Uint8Array[]) {
  rememberMask(mask,history);
  return invertMaskBitmap(mask);
}

export interface InpaintMaskModalProps {
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
}

import { buildFeatheredOverlayAlpha, featheredAreaRatio, fillPolygonOnMask, fillRectOnMask, type Point } from './mask-geometry.js';
type PaintTool = 'brush' | 'eraser' | 'lasso_free' | 'lasso_poly' | 'rect';

const REFINE_INTENT_OPTIONS: ReadonlyArray<{
  readonly id: InpaintRefineIntent;
  readonly labelZh: string;
  readonly hintZh: string;
}> = [
  { id: 'hands', labelZh: '修手', hintZh: '涂满整只手再大一圈，会自动补「五根手指」等提示词' },
  { id: 'face', labelZh: '改表情', hintZh: '涂住眼睛和嘴巴，会自动补「精细面部」提示词，表情词可在描述里改' },
  { id: 'free', labelZh: '自由涂抹', hintZh: '只重画涂抹区域，不改动任何提示词' },
];

const MAX_UNDO_SNAPSHOTS = 24;
const MAX_CANVAS_EDGE = 2048;

function loadImageElementFromBlobUrl(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('底图解码失败，请重新选择有效的 PNG/JPEG/WebP 图片'));
    img.src = url;
  });
}

/**
 * T015 §11.3: Zero-dependency Non-Destructive RGBA Canvas Inpaint Mask Painter.
 *
 * - Keeps original RGB pixel buffer (`sourceRgbaRef`) completely separate from the painted
 *   binary mask (`maskBitmapRef`), preventing Canvas premultiplied-alpha RGB zeroing.
 * - Exports a standard non-interlaced 8-bit RGBA PNG (`A = 0` on painted region, `A = 255`
 *   on preserved region, original RGB bytes 100% intact) directly to `/api/media/upload-input`.
 * - Computes live `maskAreaRatio = paintedPixels / totalPixels` on every stroke with real-time
 *   Krea 2 Redline 3 (>= 25% CFG=1.0 lock) guidance.
 */
export function InpaintMaskModal({
  store,
  snapshot,
}: InpaintMaskModalProps): React.ReactElement | null {
  const modal = snapshot.inpaintModal;
  const isOpen = modal.open;
  const isKrea2 = snapshot.compiled.arch === 'krea2';

  const [tool, setTool] = useState<PaintTool>('brush');
  const toolRef = useRef(tool);
  toolRef.current=tool;
  const [refineIntent, setRefineIntent] = useState<InpaintRefineIntent>('free');
  const refineContext = modal.refineContext;
  const [feather,setFeather] = useState(0);
  const radius = useRef(0);
  const coverage = useRef(0);
  const path = useRef<Point[]>([]);
  const subtract = useRef(false);
  const [brushSize, setBrushSize] = useState(44);
  const [maskAreaRatio, setMaskAreaRatio] = useState(0);
  const [paintedPixels, setPaintedPixels] = useState(0);
  const [totalPixels, setTotalPixels] = useState(0);
  const [undoDepth, setUndoDepth] = useState(0);
  const [imgDims, setImgDims] = useState<{ width: number; height: number } | null>(null);
  const [loadingImage, setLoadingImage] = useState(false);
  const [savingMask, setSavingMask] = useState(false);
  const [errorZh, setErrorZh] = useState<string | null>(null);
  const [activeFilename, setActiveFilename] = useState<string>('inpaint_mask.png');
  const [cursorPos, setCursorPos] = useState<{ x: number; y: number; visible: boolean }>({
    x: 0,
    y: 0,
    visible: false,
  });

  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageBoxRef = useRef<HTMLDivElement | null>(null);

  const sourceRgbaRef = useRef<Uint8ClampedArray | null>(null);
  const maskBitmapRef = useRef<Uint8Array | null>(null);
  const undoStackRef = useRef<Uint8Array[]>([]);
  const drawingRef = useRef<{ active: boolean; lastX: number; lastY: number }>({
    active: false,
    lastX: 0,
    lastY: 0,
  });

  const syncMaskMetrics = useCallback(() => {
    const mask = maskBitmapRef.current;
    if (!mask) {
      setMaskAreaRatio(0);
      setPaintedPixels(0);
      setTotalPixels(0);
      return;
    }
    const metrics = computeMaskAreaRatio(mask);
    setMaskAreaRatio(radius.current ? coverage.current : metrics.maskAreaRatio);
    setPaintedPixels(metrics.paintedPixels);
    setTotalPixels(metrics.totalPixels);
  }, []);

  const repaintOverlayCanvas = useCallback(() => {
    const overlay = overlayCanvasRef.current;
    const mask = maskBitmapRef.current;
    if (!overlay || !mask) return;
    const w = overlay.width;
    const h = overlay.height;
    if (w <= 0 || h <= 0) return;
    const ctx = overlay.getContext('2d');
    if (!ctx) return;
    const imgData = ctx.createImageData(w, h);
    const dst = imgData.data;
    const alpha = radius.current ? buildFeatheredOverlayAlpha(mask,w,h,radius.current) : null;
    if (alpha) coverage.current = featheredAreaRatio(alpha);
    for (let i = 0; i < mask.length; i += 1) {
      if (alpha ? alpha[i] : mask[i]) {
        const p = i * 4;
        // High-visibility coral-orange translucent wash (never alters sourceRgbaRef)
        dst[p] = 234;
        dst[p + 1] = 88;
        dst[p + 2] = 12;
        dst[p + 3] = alpha ? alpha[i]! * 132 / 255 : 132;
      }
    }
    ctx.putImageData(imgData, 0, 0);
    const first=path.current[0];
    const last=path.current.at(-1);
    if(first && last) {
      ctx.strokeStyle='#EA580C';
      ctx.lineWidth=2;
      ctx.beginPath();
      ctx.moveTo(first.x,first.y);
      if (toolRef.current==='rect') ctx.rect(first.x,first.y,last.x-first.x,last.y-first.y);
      else for(const point of path.current) ctx.lineTo(point.x,point.y);
      ctx.stroke();
      ctx.fillStyle='#EA580C';
      ctx.fillRect(first.x-3,first.y-3,6,6);
    }
  }, []);

  const hydrateBuffersIntoCanvases = useCallback(
    (width: number, height: number, sourceRgba: Uint8ClampedArray, initialMask: Uint8Array) => {
      sourceRgbaRef.current = sourceRgba;
      maskBitmapRef.current = initialMask;
      undoStackRef.current = [];
      setUndoDepth(0);
      setImgDims({ width, height });

      const paintWhenReady = () => {
        const base = baseCanvasRef.current;
        const overlay = overlayCanvasRef.current;
        if (!base || !overlay) return;
        base.width = width;
        base.height = height;
        overlay.width = width;
        overlay.height = height;
        const baseCtx = base.getContext('2d');
        if (baseCtx) {
          // Display opaque RGB copy on the base visual layer so painted areas stay crystal clear
          const previewPixels = new Uint8ClampedArray(width * height * 4);
          for (let i = 0; i < width * height; i += 1) {
            const p = i * 4;
            previewPixels[p] = sourceRgba[p]!;
            previewPixels[p + 1] = sourceRgba[p + 1]!;
            previewPixels[p + 2] = sourceRgba[p + 2]!;
            previewPixels[p + 3] = 255;
          }
          baseCtx.putImageData(new ImageData(previewPixels, width, height), 0, 0);
        }
        repaintOverlayCanvas();
        syncMaskMetrics();
      };

      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(paintWhenReady);
      } else {
        paintWhenReady();
      }
    },
    [repaintOverlayCanvas, syncMaskMetrics],
  );

  const loadFromRawBytesOrUrl = useCallback(
    async (params: { readonly bytes?: Uint8Array; readonly url?: string; readonly filename?: string }) => {
      setLoadingImage(true);
      setErrorZh(null);
      let objectUrlToRevoke: string | null = null;
      try {
        let rawBytes: Uint8Array | null = params.bytes ?? null;
        const resolvedUrl = params.url ? store.resolveAssetUrl(params.url) : '';
        if (!rawBytes && resolvedUrl) {
          const bridgeHeaders = buildRuntimeFetchHeaders(store.getRuntimeBridge());
          const hasHeaders = Object.keys(bridgeHeaders).length > 0;
          const resp = await fetch(resolvedUrl, hasHeaders ? { headers: bridgeHeaders } : undefined);
          if (!resp.ok) {
            throw new Error(`无法加载参考底图（HTTP ${resp.status}）`);
          }
          rawBytes = new Uint8Array(await resp.arrayBuffer());
        }

        // First try lossless raw 8-bit RGBA PNG decode so re-opening an already-painted mask
        // preserves untouched RGB under A=0 AND restores prior painted strokes!
        if (rawBytes) {
          const decodedPng = await tryDecodeRawRgbaPng(rawBytes);
          if (decodedPng && decodedPng.width <= MAX_CANVAS_EDGE && decodedPng.height <= MAX_CANVAS_EDGE) {
            const { width, height, rgba } = decodedPng;
            const initialMask = new Uint8Array(width * height);
            for (let i = 0; i < width * height; i += 1) {
              initialMask[i] = rgba[i * 4 + 3]! < 128 ? 1 : 0;
            }
            if (params.filename) setActiveFilename(params.filename);
            hydrateBuffersIntoCanvases(width, height, rgba, initialMask);
            setLoadingImage(false);
            return;
          }
        }

        let imgSrc = resolvedUrl;
        if (rawBytes) {
          const copy = new Uint8Array(rawBytes.byteLength);
          copy.set(rawBytes);
          objectUrlToRevoke = URL.createObjectURL(new Blob([copy]));
          imgSrc = objectUrlToRevoke;
        }
        if (!imgSrc) {
          setLoadingImage(false);
          return;
        }

        const img = await loadImageElementFromBlobUrl(imgSrc);
        const scale = Math.min(1, MAX_CANVAS_EDGE / Math.max(1, img.naturalWidth, img.naturalHeight));
        const width = Math.max(1, Math.round(img.naturalWidth * scale));
        const height = Math.max(1, Math.round(img.naturalHeight * scale));

        const offscreen = document.createElement('canvas');
        offscreen.width = width;
        offscreen.height = height;
        const offCtx = offscreen.getContext('2d', { willReadFrequently: true });
        if (!offCtx) {
          throw new Error('浏览器不支持 2D Canvas 绘图上下文');
        }
        offCtx.drawImage(img, 0, 0, width, height);
        const extracted = offCtx.getImageData(0, 0, width, height).data;
        const sourceRgba = new Uint8ClampedArray(extracted.length);
        sourceRgba.set(extracted);
        const initialMask = new Uint8Array(width * height);
        if (params.filename) setActiveFilename(params.filename);
        hydrateBuffersIntoCanvases(width, height, sourceRgba, initialMask);
      } catch (err) {
        setErrorZh(err instanceof Error ? err.message : '加载涂抹底图失败');
      } finally {
        if (objectUrlToRevoke) URL.revokeObjectURL(objectUrlToRevoke);
        setLoadingImage(false);
      }
    },
    [hydrateBuffersIntoCanvases],
  );

  const activeSessionIdRef = useRef<number>(modal.sessionId);
  const isOpenRef = useRef<boolean>(isOpen);
  const activeWorkspaceVersionRef = useRef<number>(snapshot.localWorkspaceVersion);
  const activeStageSelectionVersionRef = useRef<number>(snapshot.stageSelectionVersion);
  activeSessionIdRef.current = modal.sessionId;
  isOpenRef.current = isOpen;
  activeWorkspaceVersionRef.current = snapshot.localWorkspaceVersion;
  activeStageSelectionVersionRef.current = snapshot.stageSelectionVersion;

  // Load modal initial image whenever opened or session changes
  useEffect(() => {
    setSavingMask(false);
    if (!isOpen) return;
    path.current=[];
    radius.current=Number(snapshot.workspace.blocks[modal.targetBlockId ?? '']?.params.featherPx ?? 0);
    setFeather(radius.current);
    setTool('brush');
    setRefineIntent('free');
    setErrorZh(null);
    setActiveFilename(modal.sourceFilename || 'inpaint_mask.png');
    if (modal.sourceImageUrl) {
      void loadFromRawBytesOrUrl({
        url: modal.sourceImageUrl,
        filename: modal.sourceFilename || 'inpaint_mask.png',
      });
    } else {
      sourceRgbaRef.current = null;
      maskBitmapRef.current = null;
      undoStackRef.current = [];
      setImgDims(null);
      setUndoDepth(0);
      setMaskAreaRatio(0);
      setPaintedPixels(0);
      setTotalPixels(0);
    }
  }, [isOpen, modal.sessionId, modal.sourceImageUrl, modal.sourceFilename, loadFromRawBytesOrUrl]);

  const handleUndoStroke = useCallback(() => {
    if (path.current.length) {
      path.current.pop();
      repaintOverlayCanvas();
      return;
    }
    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    const prev = stack.pop()!;
    maskBitmapRef.current = prev;
    setUndoDepth(stack.length);
    repaintOverlayCanvas();
    syncMaskMetrics();
  }, [repaintOverlayCanvas, syncMaskMetrics]);

  // Esc layered close + Ctrl+Z stroke undo
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key==='Enter' && path.current.length && tool==='lasso_poly') {
        e.preventDefault(); e.stopPropagation(); finishSelection(); return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if(path.current.length) { cancelSelection(); return; }
        store.closeInpaintMaskModal();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        e.stopPropagation();
        handleUndoStroke();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, store, handleUndoStroke,tool,imgDims]);

  const pushUndoSnapshot = useCallback(() => {
    const mask = maskBitmapRef.current;
    if (!mask) return;
    rememberMask(mask,undoStackRef.current);
    setUndoDepth(undoStackRef.current.length);
  }, []);

  function cancelSelection() {
    path.current=[];
    drawingRef.current.active=false;
    repaintOverlayCanvas();
  }

  function finishSelection() {
    const points=path.current;
    const mask=maskBitmapRef.current;
    if (!mask || !imgDims || points.length<(tool==='rect'?2:3)) return cancelSelection();
    pushUndoSnapshot();
    const {width,height}=imgDims;
    const first=points[0]!, last=points.at(-1)!;
    const value=subtract.current ? 0 : 1;
    if (tool==='rect') fillRectOnMask(mask,width,height,first.x,first.y,last.x,last.y,value);
    else fillPolygonOnMask(mask,width,height,points,value);
    cancelSelection();
    syncMaskMetrics();
  }

  const handleClearMask = (): void => {
    const mask = maskBitmapRef.current;
    if (!mask) return;
    path.current=[];
    pushUndoSnapshot();
    mask.fill(0);
    repaintOverlayCanvas();
    syncMaskMetrics();
  };

  const handleInvertMask = (): void => {
    const mask = maskBitmapRef.current;
    if (!mask) return;
    path.current=[];
    maskBitmapRef.current = invertWithHistory(mask,undoStackRef.current);
    setUndoDepth(undoStackRef.current.length);
    repaintOverlayCanvas();
    syncMaskMetrics();
  };

  const mapPointerToCanvasCoords = (
    e: React.PointerEvent<HTMLCanvasElement>,
  ): { x: number; y: number; scale: number } | null => {
    const canvas = overlayCanvasRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
      scale: (scaleX + scaleY) / 2,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!maskBitmapRef.current || !imgDims) return;
    e.preventDefault();
    if (typeof window !== 'undefined') {
      window.getSelection?.()?.removeAllRanges?.();
    }
    const pt = mapPointerToCanvasCoords(e);
    if (!pt) return;
    if (tool==='lasso_poly') {
      const first=path.current[0];
      if (!first) subtract.current=e.altKey;
      if (first && path.current.length>=3 && Math.hypot(first.x-pt.x,first.y-pt.y)<6*pt.scale) finishSelection();
      else { path.current.push(pt); repaintOverlayCanvas(); }
      return;
    }
    if (tool==='rect'||tool==='lasso_free') {
      e.currentTarget.setPointerCapture(e.pointerId);
      path.current=[pt];
      subtract.current=e.altKey;
      drawingRef.current.active=true;
      return;
    }
    pushUndoSnapshot();
    drawingRef.current = { active: true, lastX: pt.x, lastY: pt.y };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events
    }
    stampBrushStroke(
      maskBitmapRef.current,
      imgDims.width,
      imgDims.height,
      pt.x,
      pt.y,
      pt.x,
      pt.y,
      brushSize * pt.scale,
      tool === 'brush' ? 1 : 0,
    );
    repaintOverlayCanvas();
    syncMaskMetrics();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const boxRect = stageBoxRef.current?.getBoundingClientRect();
    if (boxRect) {
      setCursorPos({
        x: e.clientX - boxRect.left,
        y: e.clientY - boxRect.top,
        visible: true,
      });
    }
    if (!drawingRef.current.active || !maskBitmapRef.current || !imgDims) return;
    const pt = mapPointerToCanvasCoords(e);
    if (!pt) return;
    if (tool==='rect'||tool==='lasso_free') {
      path.current.push(pt);repaintOverlayCanvas();return;
    }
    stampBrushStroke(
      maskBitmapRef.current,
      imgDims.width,
      imgDims.height,
      drawingRef.current.lastX,
      drawingRef.current.lastY,
      pt.x,
      pt.y,
      brushSize * pt.scale,
      tool === 'brush' ? 1 : 0,
    );
    drawingRef.current.lastX = pt.x;
    drawingRef.current.lastY = pt.y;
    repaintOverlayCanvas();
    syncMaskMetrics();
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    if (drawingRef.current.active && (tool==='rect'||tool==='lasso_free')) {
      const pt=mapPointerToCanvasCoords(event);
      if (pt) path.current.push(pt);
      finishSelection();
    }
    drawingRef.current.active = false;
  };

  const handleLocalFilePick = (file: File | undefined): void => {
    if (!file) return;
    void file.arrayBuffer().then((buf) => {
      void loadFromRawBytesOrUrl({
        bytes: new Uint8Array(buf),
        filename: file.name,
      });
    });
  };

  const handleCommitMask = async (): Promise<void> => {
    const sourceRgba = sourceRgbaRef.current;
    const mask = maskBitmapRef.current;
    if (!sourceRgba || !mask || !imgDims) {
      setErrorZh('请先选择或载入参考底图后再应用局部重绘遮罩。');
      return;
    }
    if (paintedPixels === 0) {
      setErrorZh('请先使用画笔涂抹需要重绘的区域（当前涂抹面积为 0%）。');
      return;
    }
    const commitSessionId = modal.sessionId;
    const commitWorkspaceId = modal.boundWorkspaceId ?? snapshot.workspace.workspaceId;
    const commitWorkspaceVersion = modal.boundWorkspaceVersion;
    const commitStageSelectionVersion = modal.boundStageSelectionVersion;
    setSavingMask(true);
    setErrorZh(null);
    try {
      const cleanStem = activeFilename
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .slice(0, 28) || 'inpaint';
      const ok = await store.encodeAndCommitInpaintMask({
        filename: `${cleanStem}_mask.png`,
        sourceRgba,
        maskBitmap: mask,
        width: imgDims.width,
        height: imgDims.height,
        clientMaskAreaRatio: maskAreaRatio,
        featherPx: feather,
        refineIntent,
        sessionId: commitSessionId,
      });
      if (
        !store.isInpaintCommitContextCurrent({
          wasModalOpen: true,
          sessionId: commitSessionId,
          workspaceId: commitWorkspaceId,
          workspaceVersion: commitWorkspaceVersion,
          stageSelectionVersion: commitStageSelectionVersion,
        })
      ) {
        return;
      }
      if (!ok) {
        setErrorZh('上传遮罩 PNG 未成功，请检查工作台提示并重试。');
      }
    } catch (err) {
      if (!isOpenRef.current || activeSessionIdRef.current !== commitSessionId) {
        return;
      }
      setErrorZh(err instanceof Error ? err.message : '合成非破坏性 RGBA 遮罩 PNG 失败');
    } finally {
      if (activeSessionIdRef.current === commitSessionId) {
        setSavingMask(false);
      }
    }
  };

  const ratioPctText = useMemo(() => `${(maskAreaRatio * 100).toFixed(1)}%`, [maskAreaRatio]);
  const isLargeMask = maskAreaRatio >= KREA2_LARGE_MASK_RATIO_THRESHOLD;

  if (!isOpen) return null;

  return (
    <div
      className="cs-drawer-backdrop cs-inpaint-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="手绘局部重绘遮罩板"
      data-inpaint-modal="true"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !savingMask) {
          store.closeInpaintMaskModal();
        }
      }}
    >
      <div className="cs-inpaint-modal">
        <header className="cs-drawer-header cs-inpaint-header">
          <div className="cs-drawer-title-group">
            <span className="cs-drawer-icon cs-drawer-icon--inpaint" aria-hidden="true">
              <UiIcon name="brush" size={16} />
            </span>
            <div>
              <h3>手绘局部重绘涂抹板</h3>
              <p className="cs-drawer-sub">
                非破坏性 RGBA 合成 · 100% 保留原图 RGB 像素，仅涂抹处 Alpha 置 0
              </p>
            </div>
          </div>

          <div className="cs-inpaint-head-right">
            <span
              className={`cs-inpaint-ratio-pill cs-mono ${
                isLargeMask ? 'cs-inpaint-ratio-pill--warn' : 'cs-inpaint-ratio-pill--safe'
              }`}
              data-inpaint-ratio={maskAreaRatio.toFixed(4)}
            >
              涂抹面积 {ratioPctText}
            </span>
            <button
              type="button"
              className="cs-drawer-close"
              aria-label="关闭涂抹板"
              onClick={() => store.closeInpaintMaskModal()}
            >
              <UiIcon name="close" size={14} />
            </button>
          </div>
        </header>

        {/* Toolbar */}
        <div className="cs-inpaint-toolbar">
          <div className="cs-inpaint-tool-seg" role="group" aria-label="涂抹工具">
            <button
              type="button"
              data-inpaint-tool="brush"
              aria-pressed={tool === 'brush'}
              className={`cs-inpaint-tool-btn ${tool === 'brush' ? 'cs-inpaint-tool-btn--active' : ''}`}
              onClick={()=>{cancelSelection();setTool('brush')}}
            >
              <UiIcon name="brush" size={13} />
              <span>画笔</span>
            </button>
            <button
              type="button"
              data-inpaint-tool="eraser"
              aria-pressed={tool === 'eraser'}
              className={`cs-inpaint-tool-btn ${tool === 'eraser' ? 'cs-inpaint-tool-btn--active' : ''}`}
              onClick={()=>{cancelSelection();setTool('eraser')}}
            >
              <UiIcon name="eraser" size={13} />
              <span>橡皮擦</span>
            </button>
            {(['lasso_free','lasso_poly','rect'] as const).map((value,i)=><button key={value}
              type="button" className="cs-inpaint-tool-btn" aria-pressed={tool===value} data-inpaint-tool={value}
              onClick={()=>{cancelSelection();setTool(value)}}>{['自由套索','多边形套索','矩形框选'][i]}</button>)}
            <small>Alt 减选 · 双击或回车闭合 · Esc 取消</small>
          </div>

          <label className="cs-mono">羽化 {feather}px
            <input type="range" min={0} max={48} value={feather} onChange={e=>{
              radius.current=Number(e.target.value);
              setFeather(radius.current);repaintOverlayCanvas();syncMaskMetrics();
            }}/>
          </label>
          <label className="cs-inpaint-size-ctrl">
            <span>笔刷</span>
            <input
              type="range"
              min={8}
              max={120}
              step={2}
              value={brushSize}
              aria-label="笔刷粗细"
              data-inpaint-brush-size="true"
              onChange={(e) => setBrushSize(Number(e.target.value))}
            />
            <span className="cs-mono cs-inpaint-size-val">{brushSize}px</span>
          </label>

          <div className="cs-inpaint-ops">
            <button
              type="button"
              className="cs-inpaint-op-btn"
              data-inpaint-action="undo"
              disabled={undoDepth === 0}
              title="撤销上一笔 (Ctrl+Z)"
              onClick={handleUndoStroke}
            >
              <UiIcon name="undo" size={13} />
              <span>撤销</span>
            </button>
            <button
              type="button"
              className="cs-inpaint-op-btn"
              data-inpaint-action="invert-mask"
              disabled={!imgDims}
              title="反选重绘与保留区域"
              onClick={handleInvertMask}
            >
              <UiIcon name="invert" size={13} />
              <span data-inpaint-action="invert">反选</span>
            </button>
            <button
              type="button"
              className="cs-inpaint-op-btn"
              data-inpaint-action="clear"
              disabled={!imgDims || paintedPixels === 0}
              title="清空全部涂抹"
              onClick={handleClearMask}
            >
              <UiIcon name="trash" size={13} />
              <span>清空</span>
            </button>
            <label className="cs-inpaint-op-btn cs-inpaint-upload-btn" title="选择本地底图">
              <UiIcon name="upload" size={13} />
              <span>换底图</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                hidden
                onChange={(e) => {
                  handleLocalFilePick(e.target.files?.[0]);
                  e.currentTarget.value = '';
                }}
              />
            </label>
          </div>
        </div>

        {/* v0.2.3 Wave 2B: batch / gallery single-image refine context + intent presets */}
        {refineContext && (
          <div className="cs-inpaint-refine-banner" role="status" data-inpaint-refine-origin={refineContext.origin}>
            <UiIcon name="wand" size={14} />
            <div className="cs-inpaint-refine-text">
              <strong>局部精修 · {refineContext.labelZh}</strong>
              <span>
                {refineContext.recipeRestored
                  ? '已载入这张图的原配方与锁定种子'
                  : '已载入这张图（沿用当前积木配方与种子）'}
                {' · '}
                {refineContext.gateForcedReview ? '已为你切回「先审积木再跑」' : '保持「先审积木再跑」'}
                ，应用后不会自动出图
              </span>
            </div>
          </div>
        )}
        <div className="cs-inpaint-intent-row" role="radiogroup" aria-label="精修意图">
          <span className="cs-inpaint-intent-label">想修哪里？</span>
          {REFINE_INTENT_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={refineIntent === opt.id}
              data-inpaint-intent={opt.id}
              title={opt.hintZh}
              className={`cs-inpaint-intent-chip ${refineIntent === opt.id ? 'cs-inpaint-intent-chip--active' : ''}`}
              onClick={() => setRefineIntent(opt.id)}
            >
              {opt.labelZh}
            </button>
          ))}
          <span className="cs-inpaint-intent-hint">
            {REFINE_INTENT_OPTIONS.find((o) => o.id === refineIntent)?.hintZh}
          </span>
        </div>

        {/* Live Redline 3 Area Guardrail Banner */}
        {isKrea2 && isLargeMask && (
          <div className="cs-inpaint-redline-notice" role="status" data-inpaint-redline-notice="true">
            <UiIcon name="shield" size={14} />
            <span>
              涂抹面积已达 25%+（当前 {ratioPctText}），Krea 2 将锁定 CFG = 1.0 保障不爆显存。
            </span>
          </div>
        )}

        {errorZh && (
          <div className="cs-inpaint-error" role="alert">
            <UiIcon name="alert" size={14} />
            <span>{errorZh}</span>
          </div>
        )}

        {/* Two-layer Canvas Workspace */}
        <div
          className="cs-inpaint-canvas-stage"
          ref={stageBoxRef}
          onPointerLeave={() => setCursorPos((prev) => ({ ...prev, visible: false }))}
        >
          {loadingImage ? (
            <div className="cs-inpaint-empty">正在无损载入参考底图…</div>
          ) : imgDims ? (
            <div className="cs-inpaint-canvas-stack" style={{ aspectRatio: `${imgDims.width} / ${imgDims.height}` }}>
              <canvas
                ref={baseCanvasRef}
                className="cs-inpaint-layer cs-inpaint-layer--base"
                aria-hidden="true"
              />
              <canvas
                ref={overlayCanvasRef}
                className="cs-inpaint-layer cs-inpaint-layer--overlay"
                data-inpaint-canvas="true"
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={cancelSelection}
                onDoubleClick={()=>{if(tool==='lasso_poly')finishSelection()}}
              />
            </div>
          ) : (
            <div className="cs-inpaint-empty">
              <UiIcon name="image" size={26} />
              <strong>尚未载入底图</strong>
              <span>点击上方「换底图」选择本地参考图，或直接从舞台/画廊点击「局部涂抹重绘」</span>
              <label className="cs-btn-primary cs-inpaint-pick-cta">
                <UiIcon name="upload" size={13} />
                <span>选择本地参考底图</span>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                  hidden
                  onChange={(e) => {
                    handleLocalFilePick(e.target.files?.[0]);
                    e.currentTarget.value = '';
                  }}
                />
              </label>
            </div>
          )}

          {cursorPos.visible && (tool==='brush'||tool==='eraser') && imgDims && (
            <div
              className={`cs-inpaint-brush-cursor ${
                tool === 'eraser' ? 'cs-inpaint-brush-cursor--eraser' : ''
              }`}
              aria-hidden="true"
              style={{
                left: `${cursorPos.x}px`,
                top: `${cursorPos.y}px`,
                width: `${brushSize}px`,
                height: `${brushSize}px`,
              }}
            />
          )}
        </div>

        {/* Footer */}
        <footer className="cs-inpaint-footer">
          <div className="cs-inpaint-footer-meta cs-mono">
            {imgDims
              ? `${imgDims.width}×${imgDims.height} · 已涂 ${paintedPixels.toLocaleString()} / ${totalPixels.toLocaleString()} px · 按 Esc 关闭`
              : '支持 PNG / JPEG / WebP · 导出非隔行 8-bit RGBA PNG'}
          </div>
          <div className="cs-inpaint-footer-actions">
            <button
              type="button"
              className="cs-btn-ghost"
              onClick={() => store.closeInpaintMaskModal()}
            >
              取消
            </button>
            <button
              type="button"
              className="cs-btn-primary"
              data-inpaint-action="commit"
              disabled={!imgDims || paintedPixels === 0 || savingMask}
              onClick={() => void handleCommitMask()}
            >
              <UiIcon name="check" size={13} />
              <span>{savingMask ? '正在无损导出并校验…' : '应用遮罩到积木'}</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
