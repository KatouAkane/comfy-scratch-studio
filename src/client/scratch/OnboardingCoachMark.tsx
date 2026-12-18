import React, { useState } from 'react';
import { UiIcon } from './UiIcons.js';

export interface OnboardingCoachMarkProps {
  readonly visible: boolean;
  readonly onDismiss: () => void;
  readonly onOpenBlocks: () => void;
}

const COACH_STEPS = [
  {
    title: '① 选预设、写描述，三步直接出图',
    body: '默认「简易模式」帮你隐藏复杂节点参数，挑一个内置预设、改写提示词就能稳妥出图。',
  },
  {
    title: '② 随时展开无蜘蛛网 Scratch 积木链',
    body: '点击「展开积木」可精细调整采样器、LoRA 与参考图；违规参数会就地标红并提供一键修复。',
  },
  {
    title: '③ Ctrl+K 万能命令 · 右上角设置管环境',
    body: '按 Ctrl+K 搜任意积木或导出配方，Ctrl+Enter 出图，Ctrl+` 专注画布；右上角设置按钮可接入本地整合包。',
  },
] as const;

/**
 * Non-blocking 3-step skippable onboarding coach card (persisted in localStorage once finished/skipped).
 * Docked inside the canvas bottom-left so it never obstructs top bar controls or the preview stage.
 */
export function OnboardingCoachMark({
  visible,
  onDismiss,
  onOpenBlocks,
}: OnboardingCoachMarkProps): React.ReactElement | null {
  const [stepIndex, setStepIndex] = useState(0);
  if (!visible) return null;
  const step = COACH_STEPS[stepIndex] ?? COACH_STEPS[0];
  const isLast = stepIndex >= COACH_STEPS.length - 1;

  return (
    <aside className="cs-coach-card" data-coach-mark="true" aria-label="新手快速引导">
      <div className="cs-coach-head">
        <span className="cs-coach-pill">
          <UiIcon name="sparkle" size={11} />
          <span>新手引导 {stepIndex + 1}/{COACH_STEPS.length}</span>
        </span>
        <button
          type="button"
          className="cs-coach-skip"
          data-action="coach-skip"
          onClick={onDismiss}
        >
          跳过引导
        </button>
      </div>
      <strong className="cs-coach-title">{step.title}</strong>
      <p className="cs-coach-body">{step.body}</p>
      <div className="cs-coach-foot">
        {stepIndex === 1 && (
          <button
            type="button"
            className="cs-toolbar-btn"
            onClick={() => {
              onOpenBlocks();
              setStepIndex(2);
            }}
          >
            试试展开积木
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
          {isLast ? '知道了，开始创作' : '下一步 →'}
        </button>
      </div>
    </aside>
  );
}
