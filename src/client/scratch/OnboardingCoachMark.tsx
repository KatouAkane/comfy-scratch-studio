import React, { useEffect, useRef, useState } from 'react';
import { UiIcon } from './UiIcons.js';

export interface OnboardingCoachMarkProps {
  readonly visible: boolean;
  readonly onDismiss: () => void;
  readonly onOpenBlocks: () => void;
  readonly onOpenGuidedBlocks?: () => void;
  readonly onOpenPalette?: () => void;
  readonly onOpenQuests?: () => void;
}

const COACH_STEPS = [
  {
    title: '选一个场景',
    body: '在简易页选择风格和场景，点顶栏「开始出图」。离线演练只展示流程。',
    actionLabel: null,
  },
  {
    title: '看看积木各管什么',
    body: '点「带讲解展开积木」进入画布。展开一块积木，点问号查看用途。',
    actionLabel: '带讲解展开积木',
  },
  {
    title: '展开积木，试着改光线',
    body: '展开提示词积木，把暮色改成清晨。参数旁的问号会说明调整后的效果。',
    actionLabel: null,
  },
  {
    title: '从积木箱添加功能',
    body: '点选积木，或把它拖到匹配的插槽。小窗可从「画布工具」打开积木箱。',
    actionLabel: '打开积木箱看看',
  },
  {
    title: '继续练习',
    body: '五关练习单独记录进度。打开练习后，按提示修复每个工作流。',
    actionLabel: '打开 5 关实战练习',
  },
] as const;

/**
 * Non-blocking 5-step interactive guided tutorial card (skippable, persisted, and reopenable anytime).
 */
export function OnboardingCoachMark({
  visible,
  onDismiss,
  onOpenBlocks,
  onOpenGuidedBlocks,
  onOpenPalette,
  onOpenQuests,
}: OnboardingCoachMarkProps): React.ReactElement | null {
  const [stepIndex, setStepIndex] = useState(0);
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!visible) { setStepIndex(0); return; }
    const root = card.current?.closest('.cs-studio-root');
    if (!root) return;
    const prompt = '[data-block-kind="prompt_positive"] .cs-block-title';
    const targets = [
      ['.cs-simple-starters', prompt],
      ['[data-action="learn-blocks-guided"]', prompt],
      [prompt, '[data-action="switch-to-blocks-mode"]'],
      ['.cs-palette-title', '[data-action="toggle-palette-pane"]', '.cs-canvas-tools summary'],
      ['[data-action="toggle-compute-menu"]'],
    ][stepIndex] ?? [];
    let target: Element | undefined;
    const highlight = () => {
      target?.classList.remove('cs-coach-target');
      target = targets.map(selector => root.querySelector(selector))
        .find((node): node is Element => !!node?.getClientRects().length);
      target?.classList.add('cs-coach-target');
    };
    highlight();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(highlight);
    observer?.observe(root);
    return () => {
      observer?.disconnect();
      target?.classList.remove('cs-coach-target');
    };
  }, [visible, stepIndex]);
  if (!visible) return null;
  const step = COACH_STEPS[stepIndex] ?? COACH_STEPS[0];
  const isLast = stepIndex >= COACH_STEPS.length - 1;

  const handleStepAction = () => {
    if (stepIndex === 1) {
      if (onOpenGuidedBlocks) onOpenGuidedBlocks();
      else onOpenBlocks();
      setStepIndex(2);
    } else if (stepIndex === 3) {
      if (onOpenPalette) onOpenPalette();
      setStepIndex(4);
    } else if (stepIndex === 4) {
      if (onOpenQuests) onOpenQuests();
      onDismiss();
    }
  };

  return (
    <aside ref={card} className="cs-coach-card" data-coach-mark="true" aria-label="五步新手引导">
      <div className="cs-coach-head">
        <span className="cs-coach-pill">
          <UiIcon name="graduation" size={11} />
          <span>新手引导 {stepIndex + 1}/{COACH_STEPS.length}</span>
        </span>
        <button
          type="button"
          className="cs-coach-skip"
          data-action="coach-skip"
          onClick={onDismiss}
        >
          稍后再看
        </button>
      </div>
      <strong className="cs-coach-title">{step.title}</strong>
      <p className="cs-coach-body">{step.body}</p>
      <div className="cs-coach-foot">
        {stepIndex > 0 && (
          <button
            type="button"
            className="cs-toolbar-btn"
            onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
          >
            上一步
          </button>
        )}
        {step.actionLabel && (
          <button
            type="button"
            className="cs-toolbar-btn"
            onClick={handleStepAction}
          >
            {step.actionLabel}
          </button>
        )}
        <button
          type="button"
          className="cs-preset-save-btn cs-preset-save-btn--primary"
          data-action="coach-next"
          onClick={() => {
            if (isLast) {
              onDismiss();
            } else {
              setStepIndex((i) => i + 1);
            }
          }}
        >
          {isLast ? '完成教学' : '下一步 →'}
        </button>
      </div>
    </aside>
  );
}
