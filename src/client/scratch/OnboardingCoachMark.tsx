import React, { useEffect, useRef } from 'react';
import { UiIcon } from './UiIcons.js';
import type { CoachProgress } from './workbench-layout.js';
import type { CoachAction } from './onboarding.js';

export interface OnboardingCoachMarkProps {
  readonly visible: boolean;
  readonly progress: CoachProgress;
  readonly dispatch: (action: CoachAction) => void;
  readonly onDismiss: () => void;
  readonly onOpenBlocks: () => void;
  readonly onOpenGuidedBlocks?: () => void;
  readonly onOpenPalette?: () => void;
  readonly onOpenQuests?: () => void;
  readonly onOpenSimple: () => void;
  readonly blocks: boolean;
}

const prompt = ':is([data-block-kind="prompt_positive"],[data-block-kind="image_instruction_edit"],[data-block-kind="video_motion_i2v"])';
const steps = [
  {
    title: '选一个场景',
    body: '在简易页换一个「一键试试」示例，或点顶栏「开始出图」。离线演练只展示流程。',
    targets: ['[data-starter-prompt]', '[data-action="run-generate"]'],
  },
  {
    title: '展开一块积木',
    body: '进入积木画布，点一块折叠积木右侧的展开箭头。',
    targets: ['[data-action="learn-blocks-guided"]', '[data-block-collapsed="true"] [aria-expanded="false"]', prompt + ' .cs-block-title'],
  },
  {
    title: '给画面换个光线',
    body: '修改正向提示词、标签或编辑指令。试试把「暮色」改成「清晨」。',
    targets: [prompt + ' textarea', prompt + ' input', prompt + ' .cs-block-title', '.cs-simple-textarea'],
  },
  {
    title: '从积木箱添一块',
    body: '点积木箱里的添加按钮，或拖到匹配的插槽。触发或修复画布红线也算完成。',
    targets: ['[data-action="fix-guardrails"]', '.cs-palette-title', '[data-action="toggle-palette-pane"]', '.cs-canvas-tools summary'],
  },
  {
    title: '看看作品',
    body: '查看舞台成图、打开画廊，或试试 5 关实战练习。',
    targets: ['[data-stage-result]', '[data-action="open-gallery-drawer"]', '[data-stage-action="open-gallery"]', '.cs-lessons summary'],
  },
] as const;

export function OnboardingCoachMark({
  visible, progress, dispatch, onDismiss, onOpenSimple, blocks,
  onOpenBlocks, onOpenGuidedBlocks, onOpenPalette, onOpenQuests,
}: OnboardingCoachMarkProps): React.ReactElement | null {
  const index = progress.step;
  const step = steps[index] ?? steps[0];
  const checked = progress.completed.includes(index);
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = card.current?.closest('.cs-studio-root');
    if (!root || !visible || checked) return;
    let target: Element | undefined;
    const highlight = () => {
      const next = [...step.targets, '[data-action="coach-action"]', '[data-action="toggle-compute-menu"]']
        .map(selector => root.querySelector(selector))
        .find((node): node is Element => !!node?.getClientRects().length);
      if (target !== next) target?.classList.remove('cs-coach-target');
      target = next;
      target?.classList.add('cs-coach-target');
    };
    highlight();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(highlight);
    observer?.observe(root);
    const changes = new MutationObserver(highlight);
    changes.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'data-block-collapsed', 'data-stage-result'] });
    return () => {
      changes.disconnect();
      observer?.disconnect();
      target?.classList.remove('cs-coach-target');
    };
  }, [visible, step, checked, blocks]);

  if (!visible) return null;
  const last = index === steps.length - 1;
  const action = [
    blocks && { label: '回到简易页', run: onOpenSimple },
    !blocks && { label: '带讲解展开积木', run: onOpenGuidedBlocks ?? onOpenBlocks },
    null,
    { label: '打开积木箱', run: onOpenPalette },
    { label: '打开 5 关实战练习', run: onOpenQuests },
  ][index];

  return (
    <aside ref={card} className="cs-coach-card" data-coach-mark="true" aria-label="五步新手引导">
      <div className="cs-coach-head">
        <span className="cs-coach-pill">
          <UiIcon name="graduation" size={11} />
          新手引导 {index + 1}/{steps.length}
        </span>
        <span role="status" data-coach-checked={checked}>{checked ? '✓ 已完成' : '待完成'}</span>
        <button type="button" className="cs-coach-skip" data-action="coach-skip" onClick={onDismiss}>稍后再看</button>
      </div>
      <strong className="cs-coach-title">{step.title}</strong>
      <p className="cs-coach-body">{checked ? (last ? '五步已走完，点「完成教学」收起引导。' : '做到了！点「下一步」继续。') : step.body}</p>
      <div className="cs-coach-foot">
        {index > 0 && <button type="button" className="cs-toolbar-btn" onClick={() => dispatch('previous')}>上一步</button>}
        <button type="button" className="cs-toolbar-btn" data-action="coach-skip-step" onClick={() => dispatch('skip')}>跳过此步</button>
        {!checked && action && (
          <button type="button" className="cs-toolbar-btn" data-action="coach-action" onClick={action.run}>{action.label}</button>
        )}
        <button type="button" className="cs-preset-save-btn cs-preset-save-btn--primary"
          data-action="coach-next" disabled={!checked} onClick={() => dispatch('next')}>
          {last ? '完成教学' : '下一步 →'}
        </button>
      </div>
    </aside>
  );
}
