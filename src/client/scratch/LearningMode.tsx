import React, { useContext, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  BLOCK_CATALOG,
  type BlockKind,
  type ScratchBlockNode,
  type UnifiedSlotType,
} from '../../shared/index.js';
import { UiIcon } from './UiIcons.js';
import { stripEmoji } from './display-copy.js';
import {
  BLOCK_LEARNING_COPY,
  SLOT_GHOST_COPY,
  type ChainGhostSuggestion,
} from './learning-copy.js';

/**
 * 萌新学习模式开关：由工作台根组件注入，积木卡片与参数提示按需读取。
 * Created lazily so the lazy-CJS client bundle never calls React APIs at module-eval time.
 */
let learningModeContext: React.Context<boolean> | null = null;

export function getLearningModeContext(): React.Context<boolean> {
  learningModeContext ??= React.createContext<boolean>(false);
  return learningModeContext;
}

export function useLearningMode(): boolean {
  return useContext(getLearningModeContext());
}

/** 学习模式下积木头部下方的一句话职责说明 + `?` 百科卡片。 */
export function BlockLearningStrip({
  block,
  open,
  onToggle,
}: {
  readonly block: ScratchBlockNode;
  readonly open: boolean;
  readonly onToggle: () => void;
}): React.ReactElement | null {
  const on = useLearningMode();
  const panelId = `${useId().replace(/:/g, '')}-learn`;
  if (!on) return null;
  const copy = BLOCK_LEARNING_COPY[block.kind];
  const paramEntries = Object.entries(copy.params).filter(([key]) => key in block.params);
  return (
    <div className="cs-learn-strip" data-learn-strip={block.kind} onPointerDown={(e) => e.stopPropagation()}>
      <div className="cs-learn-role-row">
        <span className="cs-learn-role">
          <strong className="cs-learn-nickname" data-learn-nickname={block.kind}>
            {copy.nicknameZh}
          </strong>
          {copy.roleZh}
        </span>
        <button
          type="button"
          className={`cs-learn-help-btn ${open ? 'cs-learn-help-btn--open' : ''}`}
          data-action="toggle-block-encyclopedia"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={`${copy.nicknameZh}：查看小百科`}
          title="这块积木是干嘛的？点我看小百科"
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
        >
          <UiIcon name="help" size={13} />
        </button>
      </div>
      {open && (
        <div className="cs-learn-card" id={panelId} role="note" data-learn-card={block.kind}>
          <div className="cs-learn-card-head">
            <UiIcon name="graduation" size={13} />
            <strong>{copy.nicknameZh}</strong>
            <span className="cs-learn-card-official">{stripEmoji(BLOCK_CATALOG[block.kind].titleZh)}</span>
          </div>
          <p className="cs-learn-card-analogy">{copy.analogyZh}</p>
          {paramEntries.length > 0 && (
            <dl className="cs-learn-param-list">
              {paramEntries.map(([key, param]) => (
                <div key={key} className="cs-learn-param-row">
                  <dt>{param.labelZh}</dt>
                  <dd>{param.explainZh}</dd>
                </div>
              ))}
            </dl>
          )}
          <ul className="cs-learn-tips">
            {copy.tipsZh.map((tip) => (
              <li key={tip}>
                <UiIcon name="sparkle" size={11} />
                <span>{tip}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * 参数标签旁的 `?` 轻量提示（仅学习模式显示）。
 * 气泡经 Portal 挂到 body 并按视口夹紧，避免被画布滚动容器 / 缩放变换裁切。
 */
export function ParamHint({
  kind,
  param,
}: {
  readonly kind: BlockKind;
  readonly param: string;
}): React.ReactElement | null {
  const on = useLearningMode();
  const [anchor, setAnchor] = useState<{ readonly top: number; readonly left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const tipId = `${useId().replace(/:/g, '')}-tip`;
  const open = anchor !== null;

  useEffect(() => {
    if (!open) return undefined;
    const close = () => setAnchor(null);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  if (!on) return null;
  const copy = BLOCK_LEARNING_COPY[kind].params[param];
  if (!copy) return null;
  const bubbleWidth = 240;
  return (
    <span className="cs-param-hint-wrap">
      <button
        ref={btnRef}
        type="button"
        className={`cs-param-hint ${open ? 'cs-param-hint--open' : ''}`}
        data-param-hint={param}
        aria-label={`参数说明：${copy.labelZh}`}
        aria-expanded={open}
        aria-describedby={open ? tipId : undefined}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (open) {
            setAnchor(null);
            return;
          }
          const rect = btnRef.current?.getBoundingClientRect();
          if (!rect) return;
          const maxLeft = Math.max(8, window.innerWidth - bubbleWidth - 8);
          setAnchor({ top: rect.bottom + 6, left: Math.min(Math.max(8, rect.left - 8), maxLeft) });
        }}
        onBlur={() => setAnchor(null)}
      >
        <UiIcon name="help" size={10} />
      </button>
      {anchor &&
        typeof document !== 'undefined' &&
        createPortal(
          <span
            className="cs-param-hint-bubble"
            role="tooltip"
            id={tipId}
            style={{ top: anchor.top, left: anchor.left, maxWidth: bubbleWidth }}
          >
            <strong>{copy.labelZh}</strong>
            {copy.explainZh}
          </span>,
          document.body,
        )}
    </span>
  );
}

/** 空插槽的虚影引导文案（学习模式时替换原占位词）。 */
export function ghostSocketText(slotType: UnifiedSlotType, required: boolean): string {
  const copy = SLOT_GHOST_COPY[slotType];
  return required ? copy.needZh : copy.optionalZh;
}

/** 主链末尾的待接虚影插槽：缺什么、点一下补上。 */
export function ChainGhostSlots({
  suggestions,
  onAdd,
}: {
  readonly suggestions: readonly ChainGhostSuggestion[];
  readonly onAdd: (kind: BlockKind) => void;
}): React.ReactElement | null {
  const on = useLearningMode();
  if (!on || suggestions.length === 0) return null;
  return (
    <div className="cs-ghost-slot-list" role="list" aria-label="待接积木虚影引导" data-ghost-slots="true">
      {suggestions.map((s) => (
        <div
          key={s.kind}
          role="listitem"
          data-ghost-kind={s.kind}
          className={`cs-ghost-slot ${s.required ? 'cs-ghost-slot--required' : 'cs-ghost-slot--optional'}`}
        >
          <span className="cs-ghost-slot-icon" aria-hidden="true">
            <UiIcon name={s.required ? 'puzzle' : 'plus'} size={13} />
          </span>
          <span className="cs-ghost-slot-text">
            <strong>{BLOCK_LEARNING_COPY[s.kind].nicknameZh}</strong>
            <span>{s.hintZh}</span>
          </span>
          <button
            type="button"
            className="cs-ghost-slot-add"
            data-action="ghost-add-block"
            data-ghost-add={s.kind}
            onClick={() => onAdd(s.kind)}
          >
            <UiIcon name="plus" size={11} />
            {s.required ? '一键补上' : '试试看'}
          </button>
        </div>
      ))}
    </div>
  );
}
