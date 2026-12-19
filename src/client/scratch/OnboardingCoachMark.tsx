import React, { useState } from 'react';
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
    title: '① 先用「简易模式」10 秒出第一张图',
    body: '不用懂任何节点参数：选一个风格预设、点一下「一键试试」场景词，按 Ctrl+Enter 或点右上「开始出图」就能看效果。',
    actionLabel: null,
  },
  {
    title: '② 开启「积木讲解」，用大白话看懂整条链路',
    body: '点击下方按钮切到积木画布并自动开启讲解：每块积木都会出现通俗别名、一句话职责和「?」小百科，告诉你它到底管什么。',
    actionLabel: '带讲解展开积木',
  },
  {
    title: '③ 点开积木改参数，不懂就点「?」气泡',
    body: '默认只展开提示词与关键块；点任意积木头部即可展开细调，参数旁的小「?」会用人话解释调大/调小后的画面变化。',
    actionLabel: null,
  },
  {
    title: '④ 从「积木箱」或链尾虚影学着加新功能',
    body: '积木按「模型 / LoRA / 提示词 / 采样 / 解码」分色；只有同颜色同形状的插槽才能拼上，拼错了会自动弹开提醒，放心试不怕炸。',
    actionLabel: '打开积木箱看看',
  },
  {
    title: '⑤ 挑战 5 关实战小练习（从入门到毕业）',
    body: '想真正上手拼工作流？点下方打开内置 5 关互动练习：每关载入一道真实小残局，按提示修好就会自动打勾「已通过」！',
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
    <aside className="cs-coach-card" data-coach-mark="true" aria-label="新手互动教学">
      <div className="cs-coach-head">
        <span className="cs-coach-pill">
          <UiIcon name="graduation" size={11} />
          <span>互动教学 {stepIndex + 1}/{COACH_STEPS.length}</span>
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
