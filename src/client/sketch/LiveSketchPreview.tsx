import React, { useId } from 'react';
import type { SketchFrameTag } from './sketch-client.js';

export type SketchStagePhase = 'local' | 'waiting' | 'review' | 'rendering' | 'ready' | 'blocked' | 'failed';

export interface SketchStageImage {
  readonly tag: SketchFrameTag;
  /** Normalized by the host adapter through the existing trusted asset resolver. */
  readonly src: string;
}

export interface LiveSketchPreviewProps {
  readonly variant: 'dock' | 'wide';
  readonly phase: SketchStagePhase;
  readonly image?: SketchStageImage;
  readonly previous?: boolean;
  readonly detail?: string;
}

const LABELS: Record<SketchStagePhase, string> = {
  local: '本地绘制',
  waiting: '等待最新草图',
  review: '等待本帧确认',
  rendering: '正在预览',
  ready: '最新帧',
  blocked: '暂不可预览',
  failed: '本帧未完成',
};

/** Displays an accepted frame; does not load arbitrary URLs or operate the Host. */
export function LiveSketchPreview({ variant, phase, image, previous, detail }: LiveSketchPreviewProps): React.ReactElement {
  const id = useId();
  return <section
    className={'cs-stage-panel cs-stage-panel--' + variant}
    aria-labelledby={id}
    data-stage-variant={variant}
    data-live-sketch-stage=""
    data-sketch-phase={phase}
  >
    <header className="cs-stage-header">
      <div className="cs-stage-header-left">
        <strong className="cs-stage-title" id={id}>草图预览舞台</strong>
        <span role="status" style={{ background: 'var(--cs-surface-elevated)', color: 'var(--cs-text-primary)',
          padding: '2px 6px', borderRadius: 5, fontSize: 12 }}>
          {previous && image ? '上一张预览 · ' : ''}{LABELS[phase]}
        </span>
      </div>
    </header>
    <div className="cs-stage-viewport" style={{ minWidth: 0, minHeight: 0, flex: '1 1 auto', overflow: 'hidden',
      display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--cs-surface-muted)',
      color: 'var(--cs-text-primary)' }}>
      {image ? <img alt={previous ? '上一张草图预览' : '当前草图预览'} data-sketch-preview-image="" data-sketch-sequence={image.tag.sequence}
        data-sketch-generation={image.tag.generation} draggable={false} src={image.src}
        style={{ maxWidth: '100%', maxHeight: '100%', width: '100%', height: '100%', objectFit: 'contain' }} />
        : <p style={{ textAlign: 'center', margin: 12 }}>还没有生成预览。你可以先在本地涂画。</p>}
    </div>
    {detail && <p style={{ margin: 0, padding: 6, overflowWrap: 'anywhere',
      background: 'var(--cs-surface-elevated)', color: 'var(--cs-text-primary)' }}>{detail}</p>}
  </section>;
}
