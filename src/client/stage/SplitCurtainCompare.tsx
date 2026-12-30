import React, { useCallback, useRef } from 'react';
import { UiIcon } from '../scratch/UiIcons.js';

export interface SplitCurtainCompareProps {
  readonly imageAUrl: string;
  readonly imageBUrl: string;
  readonly labelA: string;
  readonly labelB: string;
  readonly splitPct: number;
  readonly onChangeSplitPct: (nextPct: number) => void;
}

/**
 * T015 §11.2: Zero-distortion isomorphic Before/After & A/B Split Curtain Compare.
 *
 * - Both layers share identical `position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain`.
 * - Top layer (A) is clipped exclusively via `clip-path: inset(0 ${100 - splitPct}% 0 0)` —
 *   NEVER changing element `width`, guaranteeing zero aspect-ratio distortion across any container size.
 * - Accessible slider handle (`role="slider"`, `aria-valuemin=0`, `aria-valuemax=100`, PointerEvent capture + Arrow keys).
 */
export function SplitCurtainCompare({
  imageAUrl,
  imageBUrl,
  labelA,
  labelB,
  splitPct,
  onChangeSplitPct,
}: SplitCurtainCompareProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const clampedPct = Math.max(0, Math.min(100, Number.isFinite(splitPct) ? splitPct : 50));

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const box = containerRef.current;
      if (!box) return;
      const rect = box.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((clientX - rect.left) / rect.width) * 100;
      onChangeSplitPct(Math.max(0, Math.min(100, Math.round(pct * 10) / 10)));
    },
    [onChangeSplitPct],
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    e.preventDefault();
    draggingRef.current = true;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic events
    }
    updateFromClientX(e.clientX);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return;
    updateFromClientX(e.clientX);
  };

  const handlePointerUp = (): void => {
    draggingRef.current = false;
  };

  const handleSliderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    const step = e.shiftKey ? 10 : 2;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      onChangeSplitPct(Math.max(0, clampedPct - step));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      onChangeSplitPct(Math.min(100, clampedPct + step));
    } else if (e.key === 'Home') {
      e.preventDefault();
      onChangeSplitPct(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      onChangeSplitPct(100);
    }
  };

  return (
    <div
      ref={containerRef}
      className="cs-split-stage"
      data-split-compare="true"
      data-split-pct={String(Math.round(clampedPct))}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
    >
      {/* Layer B (Right / Current) */}
      <img
        src={imageBUrl}
        alt={labelB}
        className="cs-split-layer-img cs-split-layer-img--b"
        draggable={false}
      />

      {/* Layer A (Left / Before or Anchor A) — clipped ONLY by clip-path */}
      <img
        src={imageAUrl}
        alt={labelA}
        className="cs-split-layer-img cs-split-layer-img--a"
        style={{ clipPath: `inset(0 ${100 - clampedPct}% 0 0)` }}
        draggable={false}
      />

      {/* Corner Frosted Badges */}
      <span className="cs-split-badge cs-split-badge--a" data-split-badge="a">
        {labelA}
      </span>
      <span className="cs-split-badge cs-split-badge--b" data-split-badge="b">
        {labelB}
      </span>

      {/* Divider Hairline */}
      <div
        className="cs-split-divider"
        style={{ left: `${clampedPct}%` }}
        aria-hidden="true"
      />

      {/* Accessible Interactive Slider Handle */}
      <div
        className="cs-split-handle"
        role="slider"
        tabIndex={0}
        aria-label="左右拖动或按方向键调整 A/B 对比卷帘位置"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clampedPct)}
        data-split-slider="true"
        style={{ left: `${clampedPct}%` }}
        onKeyDown={handleSliderKeyDown}
      >
        <UiIcon name="split" size={14} />
      </div>
    </div>
  );
}
