import React, { useEffect, useRef, useState } from 'react';
import type { StudioStore, StudioStoreSnapshot } from '../store/index.js';
import { UiIcon } from '../scratch/UiIcons.js';
import { PreviewStagePanel } from './PreviewStagePanel.js';

export interface FloatingPipStageProps {
  readonly store: StudioStore;
  readonly snapshot: StudioStoreSnapshot;
  readonly onPopoutWindow?: () => void;
  readonly onSelectJobBroadcast?: (jobId: string) => void;
}

interface PipRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const MIN_WIDTH = 340;
const MAX_WIDTH = 760;
const MIN_HEIGHT = 280;
const MAX_HEIGHT = 600;

function computeInitialRect(): PipRect {
  if (typeof window === 'undefined') {
    return { x: 40, y: 56, width: 460, height: 380 };
  }
  const width = Math.min(480, Math.max(MIN_WIDTH, window.innerWidth - 48));
  const height = Math.min(400, Math.max(MIN_HEIGHT, window.innerHeight - 96));
  return {
    x: Math.max(16, window.innerWidth - width - 24),
    y: Math.max(52, window.innerHeight - height - 24),
    width,
    height,
  };
}

/**
 * Option B Native In-Window Picture-in-Picture Floating Preview Stage (PROJECT_RULES.md §6.4):
 * - Zero extra ports, 0ms open latency, 100% DSH light/dark theme sync.
 * - Supports pointer drag-to-move via header bar and corner drag-to-resize.
 */
export function FloatingPipStage({
  store,
  snapshot,
  onPopoutWindow,
  onSelectJobBroadcast,
}: FloatingPipStageProps): React.ReactElement | null {
  const [rect, setRect] = useState<PipRect>(computeInitialRect);
  const dragModeRef = useRef<
    | null
    | {
        readonly mode: 'move' | 'resize';
        readonly startX: number;
        readonly startY: number;
        readonly origin: PipRect;
      }
  >(null);

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      const drag = dragModeRef.current;
      if (!drag) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800;

      if (drag.mode === 'move') {
        const nextX = Math.max(8, Math.min(vw - Math.min(drag.origin.width, vw - 16), drag.origin.x + dx));
        const nextY = Math.max(8, Math.min(vh - 64, drag.origin.y + dy));
        setRect((prev) => ({ ...prev, x: nextX, y: nextY }));
      } else {
        const nextW = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, vw - drag.origin.x - 12, drag.origin.width + dx));
        const nextH = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, vh - drag.origin.y - 12, drag.origin.height + dy));
        setRect((prev) => ({ ...prev, width: nextW, height: nextH }));
      }
    };
    const handlePointerUp = () => {
      dragModeRef.current = null;
    };
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, []);

  if (!snapshot.pipStageOpen) {
    return null;
  }

  return (
    <aside
      className="cs-pip-stage"
      aria-label="悬浮预览舞台"
      data-pip-stage="true"
      style={{
        left: `${rect.x}px`,
        top: `${rect.y}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      }}
    >
      <div
        className="cs-pip-dragbar"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          dragModeRef.current = {
            mode: 'move',
            startX: e.clientX,
            startY: e.clientY,
            origin: rect,
          };
        }}
      >
        <div className="cs-pip-dragbar-title" title="零端口原生模式：在当前窗口内悬浮，不额外占用端口">
          <UiIcon name="pip" size={13} />
          <strong>画中画悬浮舞台</strong>
        </div>
        <div className="cs-pip-dragbar-actions">
          <button
            type="button"
            className="cs-stage-mini-btn cs-stage-mini-btn--text"
            title="停回工作台"
            onClick={() => store.setPipStageOpen(false)}
          >
            停回
          </button>
          {onPopoutWindow && (
            <button
              type="button"
              className="cs-stage-mini-btn"
              title="在独立窗口中预览"
              aria-label="在独立窗口中预览"
              onClick={onPopoutWindow}
            >
              <UiIcon name="popout" size={13} />
            </button>
          )}
          <button
            type="button"
            className="cs-stage-mini-btn"
            aria-label="关闭悬浮舞台"
            title="关闭"
            onClick={() => store.setPipStageOpen(false)}
          >
            <UiIcon name="close" size={12} />
          </button>
        </div>
      </div>

      <div className="cs-pip-body">
        <PreviewStagePanel
          variant="pip"
          store={store}
          snapshot={snapshot}
          {...(onPopoutWindow ? { onPopoutWindow } : {})}
          {...(onSelectJobBroadcast ? { onSelectJobBroadcast } : {})}
        />
      </div>

      <div
        className="cs-pip-resize-handle"
        title="拖拽缩放悬浮窗尺寸"
        onPointerDown={(e) => {
          e.preventDefault();
          dragModeRef.current = {
            mode: 'resize',
            startX: e.clientX,
            startY: e.clientY,
            origin: rect,
          };
        }}
      />
    </aside>
  );
}
