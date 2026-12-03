import React from 'react';
import type { Context } from '@deepseek-ai/cordis';
import { ComfyScratchWorkbench } from './scratch/index.js';
import { COMFY_SCRATCH_BASE_CSS } from './styles.js';

export { COMFY_SCRATCH_BASE_CSS } from './styles.js';
export * from './store/index.js';
export * from './scratch/index.js';

export const name = 'dsh-plugin-comfy-scratch';

export const inject = ['slots', 'locale', 'layout', 'sidebarRight', 'sidebarRightTabs'] as const;

const LOCALE_NS = 'comfyScratch';
const STYLE_ELEMENT_ID = 'dsh-comfy-scratch-styles';
const RIGHT_TAB_ID = 'dsh-plugin-comfy-scratch';
const LEFT_PANEL_ID = 'comfy-scratch';

const CLIENT_DICT_ZH: Record<string, string> = {
  tabTitle: 'Comfy 积木工坊',
  guideDesc: '类 Scratch 模块化拼装 Krea 2 / Illustrious，内置 RX 9070 XT 16G 防崩护栏',
  panelLabel: 'Comfy 积木工坊',
  statusColdStopped: 'ComfyUI 未启动 (0MB)',
  statusReadyIdle: '后端就绪 · 空闲',
  statusExecuting: '正在生成中',
  statusDeadlocked: '检测到静默卡死 · 恢复中',
  modeReviewFirst: '先审积木再跑',
  modeAutoRun: '自动直出',
};

const CLIENT_DICT_EN: Record<string, string> = {
  tabTitle: 'Comfy Scratch',
  guideDesc: 'Modular Scratch studio for Krea 2 & Illustrious with RX 9070 XT 16G guardrails',
  panelLabel: 'Comfy Scratch',
  statusColdStopped: 'ComfyUI Stopped (0MB)',
  statusReadyIdle: 'Backend Ready · Idle',
  statusExecuting: 'Generating',
  statusDeadlocked: 'Silent Deadlock · Recovering',
  modeReviewFirst: 'Review Blocks First',
  modeAutoRun: 'Auto Run',
};

function ComfyScratchGuideIcon(): React.ReactElement {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4" width="18" height="7" rx="2.5" fill="#EA580C" />
      <rect x="3" y="13" width="10" height="7" rx="2.5" fill="#3B5BDB" />
      <polygon points="18,13 21.5,15 21.5,19 18,21 14.5,19 14.5,15" fill="#059669" />
    </svg>
  );
}

export function apply(ctx: Context): void {
  // Mount scoped stylesheet inside ctx.effect so activation/HMR/dispose leaves zero DOM residue
  ctx.effect(() => {
    if (typeof document === 'undefined' || !document.head) {
      return undefined;
    }
    const existing = document.getElementById(STYLE_ELEMENT_ID);
    if (existing) {
      existing.textContent = COMFY_SCRATCH_BASE_CSS;
      return () => {
        existing.remove();
      };
    }
    const style = document.createElement('style');
    style.id = STYLE_ELEMENT_ID;
    style.setAttribute('data-plugin', name);
    style.textContent = COMFY_SCRATCH_BASE_CSS;
    document.head.appendChild(style);
    return () => {
      style.remove();
    };
  });

  ctx.effect(() =>
    ctx.locale.register(LOCALE_NS, {
      zh: CLIENT_DICT_ZH,
      en: CLIENT_DICT_EN,
    }),
  );

  const t = ctx.locale.bind(LOCALE_NS);

  const RightDockStudio: React.ComponentType<Record<string, unknown>> = () => (
    <ComfyScratchWorkbench
      mode="right-dock"
      onFloatWindow={() => ctx.sidebarRight?.float?.(RIGHT_TAB_ID)}
      onToggleFullscreen={() => ctx.sidebarRight?.toggleFullscreen?.()}
    />
  );

  const WideMainStudio: React.ComponentType<Record<string, unknown>> = () => (
    <ComfyScratchWorkbench
      mode="main-wide"
      onToggleFullscreen={() => ctx.sidebarRight?.toggleFullscreen?.()}
    />
  );

  // Right sidebar companion tab (Stage 1 + Stage 2 keyed slot with keepMounted: true)
  ctx.effect(() =>
    ctx.sidebarRightTabs.register({
      id: RIGHT_TAB_ID,
      kind: LEFT_PANEL_ID,
      keepMounted: true,
      title: () => t('tabTitle'),
      guide: [
        {
          id: LEFT_PANEL_ID,
          order: 45,
          title: () => t('tabTitle'),
          description: () => t('guideDesc'),
          icon: ComfyScratchGuideIcon,
        },
      ],
    }),
  );

  ctx.effect(() =>
    ctx.slots.inject('sidebar.right.pane.tab', () =>
      ctx.slots.register(
        {
          name: 'sidebar.right.pane.tab',
          key: RIGHT_TAB_ID,
          locale: LOCALE_NS,
        },
        RightDockStudio,
      ),
    ),
  );

  // Left sidebar global wide workbench + main keyed slot
  ctx.effect(() =>
    ctx.slots.inject('sidebar.panellist', () =>
      ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: LEFT_PANEL_ID,
          order: 45,
          label: () => t('panelLabel'),
          locale: LOCALE_NS,
        },
        ComfyScratchGuideIcon,
      ),
    ),
  );

  ctx.effect(() =>
    ctx.slots.inject('main', () =>
      ctx.slots.register(
        {
          name: 'main',
          key: LEFT_PANEL_ID,
          locale: LOCALE_NS,
        },
        WideMainStudio,
      ),
    ),
  );

  // Optional soft compatibility with dsh-better-sidebar (silently skipped if uninstalled)
  ctx.inject(['betterSidebar'], (betterCtx) => {
    const better = betterCtx.betterSidebar;
    if (!better || typeof better.registerTab !== 'function') return;
    betterCtx.effect(() =>
      better.registerTab!({
        id: LEFT_PANEL_ID,
        title: () => t('tabTitle'),
        order: 45,
        component: WideMainStudio,
      }),
    );
  });
}
