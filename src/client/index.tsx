import React, { useEffect, useState } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import {
  HARDWARE_TIER_PRESETS,
  MODULE_THEME_PALETTE,
  QUICK_STYLE_PRESETS,
  type HealthSnapshotPayload,
  type QuickStylePresetId,
} from '../shared/index.js';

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

/**
 * Theme CSS aligned with DSH native `--dsw-*` tokens, `body[data-ds-dark-theme]`,
 * and `corner-shape: round` guards (docs/DESIGN_TOKENS.md §1–§2).
 */
export const COMFY_SCRATCH_BASE_CSS = `
.cs-studio-root {
  --cs-bg-canvas: var(--dsw-alias-bg-base, #ffffff);
  --cs-bg-dotgrid: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  --cs-surface-card: var(--dsw-alias-card-fill, #fafafa);
  --cs-surface-elevated: var(--dsw-alias-bg-layer-2, #ffffff);
  --cs-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06));
  --cs-border-subtle: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.1));
  --cs-text-primary: var(--dsw-alias-label-primary, #0f1115);
  --cs-text-secondary: var(--dsw-alias-label-secondary, #61666b);
  --cs-text-tertiary: var(--dsw-alias-label-tertiary, #81858c);
  --cs-focus-ring: var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6));
  --cs-mod-hat-fill: ${MODULE_THEME_PALETTE.preset_hat.lightFill};
  --cs-mod-hat-border: ${MODULE_THEME_PALETTE.preset_hat.lightBorder};
  --cs-mod-model-fill: ${MODULE_THEME_PALETTE.model.lightFill};
  --cs-mod-model-border: ${MODULE_THEME_PALETTE.model.lightBorder};
  --cs-mod-lora-fill: ${MODULE_THEME_PALETTE.lora.lightFill};
  --cs-mod-lora-border: ${MODULE_THEME_PALETTE.lora.lightBorder};
  --cs-mod-cond-fill: ${MODULE_THEME_PALETTE.conditioning.lightFill};
  --cs-mod-cond-border: ${MODULE_THEME_PALETTE.conditioning.lightBorder};
  --cs-mod-sampler-fill: ${MODULE_THEME_PALETTE.sampler.lightFill};
  --cs-mod-sampler-border: ${MODULE_THEME_PALETTE.sampler.lightBorder};
  --cs-mod-vae-fill: ${MODULE_THEME_PALETTE.vae.lightFill};
  --cs-mod-vae-border: ${MODULE_THEME_PALETTE.vae.lightBorder};
  --cs-mod-image-fill: ${MODULE_THEME_PALETTE.image_io.lightFill};
  --cs-mod-image-border: ${MODULE_THEME_PALETTE.image_io.lightBorder};
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background-color: var(--cs-bg-canvas);
  background-image: radial-gradient(var(--cs-bg-dotgrid) 1px, transparent 1px);
  background-size: 16px 16px;
  color: var(--cs-text-primary);
  font-family: var(--dsw-font-family, system-ui, -apple-system, sans-serif);
  font-size: var(--dsh-content-font-size, 14px);
  container-type: inline-size;
}
body[data-ds-dark-theme] .cs-studio-root {
  --cs-bg-canvas: var(--dsw-alias-bg-base, rgb(21, 21, 23));
  --cs-bg-dotgrid: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  --cs-surface-card: var(--dsw-alias-card-fill, rgb(33, 33, 35));
  --cs-surface-elevated: var(--dsw-alias-bg-layer-2, rgb(44, 44, 46));
  --cs-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08));
  --cs-border-subtle: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  --cs-text-primary: var(--dsw-alias-label-primary, rgb(249, 250, 251));
  --cs-text-secondary: var(--dsw-alias-label-secondary, rgb(207, 211, 214));
  --cs-text-tertiary: var(--dsw-alias-label-tertiary, rgb(173, 178, 184));
  --cs-mod-hat-fill: ${MODULE_THEME_PALETTE.preset_hat.darkFill};
  --cs-mod-hat-border: ${MODULE_THEME_PALETTE.preset_hat.darkBorder};
  --cs-mod-model-fill: ${MODULE_THEME_PALETTE.model.darkFill};
  --cs-mod-model-border: ${MODULE_THEME_PALETTE.model.darkBorder};
  --cs-mod-lora-fill: ${MODULE_THEME_PALETTE.lora.darkFill};
  --cs-mod-lora-border: ${MODULE_THEME_PALETTE.lora.darkBorder};
  --cs-mod-cond-fill: ${MODULE_THEME_PALETTE.conditioning.darkFill};
  --cs-mod-cond-border: ${MODULE_THEME_PALETTE.conditioning.darkBorder};
  --cs-mod-sampler-fill: ${MODULE_THEME_PALETTE.sampler.darkFill};
  --cs-mod-sampler-border: ${MODULE_THEME_PALETTE.sampler.darkBorder};
  --cs-mod-vae-fill: ${MODULE_THEME_PALETTE.vae.darkFill};
  --cs-mod-vae-border: ${MODULE_THEME_PALETTE.vae.darkBorder};
  --cs-mod-image-fill: ${MODULE_THEME_PALETTE.image_io.darkFill};
  --cs-mod-image-border: ${MODULE_THEME_PALETTE.image_io.darkBorder};
}
.cs-pill {
  border-radius: 999px;
  corner-shape: round;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  font-size: 12px;
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
}
.cs-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--cs-mod-vae-fill);
}
.cs-header-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 44px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-elevated);
}
.cs-preset-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
  padding: 12px;
}
.cs-preset-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  border: 1px solid var(--cs-border-subtle);
  background: var(--cs-surface-card);
  color: var(--cs-text-primary);
  text-align: left;
  cursor: pointer;
}
.cs-preset-card:hover {
  background: var(--cs-surface-hover);
}
.cs-vae-badge {
  border-radius: 999px;
  corner-shape: round;
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 600;
  color: #ffffff;
  background: var(--cs-mod-vae-fill);
  border: 1px solid var(--cs-mod-vae-border);
}
`;

function ComfyScratchGuideIcon(): React.ReactElement {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4" width="18" height="7" rx="2.5" fill="#EA580C" />
      <rect x="3" y="13" width="10" height="7" rx="2.5" fill="#3B5BDB" />
      <polygon points="18,13 21.5,15 21.5,19 18,21 14.5,19 14.5,15" fill="#059669" />
    </svg>
  );
}

interface StudioShellProps {
  readonly mode: 'right-dock' | 'main-wide';
}

function ComfyScratchStudioShell({ mode }: StudioShellProps): React.ReactElement {
  const [health, setHealth] = useState<HealthSnapshotPayload | null>(null);
  const [activePreset, setActivePreset] = useState<QuickStylePresetId>('break_dimension_cinema_lighting');

  useEffect(() => {
    let cancelled = false;
    // Relative path preserves dsh-app://app forwardWebRequest auth with zero port hardcoding
    void fetch('comfy-scratch/api/health', { cache: 'no-store' })
      .then((resp) => (resp.ok ? (resp.json() as Promise<HealthSnapshotPayload>) : null))
      .then((data) => {
        if (!cancelled && data?.ok) {
          setHealth(data);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const tierInfo = HARDWARE_TIER_PRESETS[health?.defaultTier ?? 'balanced_864p'];

  return (
    <div className="cs-studio-root" data-cs-mode={mode}>
      <header className="cs-header-bar">
        <span className="cs-pill">
          <span className="cs-dot" />
          <span>{health?.backendState === 'ready_idle' ? '后端就绪 · 空闲' : 'ComfyUI 未启动 (0MB)'}</span>
        </span>
        <span className="cs-pill">{tierInfo.badgeZh}</span>
        <span className="cs-vae-badge">⬡ VAE 512/64 🔒</span>
      </header>
      <section className="cs-preset-strip">
        {(Object.keys(QUICK_STYLE_PRESETS) as QuickStylePresetId[]).map((presetId) => {
          const preset = QUICK_STYLE_PRESETS[presetId];
          const selected = activePreset === presetId;
          return (
            <button
              key={presetId}
              type="button"
              className="cs-preset-card"
              aria-pressed={selected}
              onClick={() => {
                setActivePreset(presetId);
                void fetch('comfy-scratch/api/workspace/preset', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ presetId }),
                }).catch(() => {});
              }}
            >
              <strong>{preset.labelZh}</strong>
              <span style={{ color: 'var(--cs-text-secondary)', fontSize: 12 }}>{preset.summaryZh}</span>
            </button>
          );
        })}
      </section>
    </div>
  );
}

function RightDockStudio(): React.ReactElement {
  return <ComfyScratchStudioShell mode="right-dock" />;
}

function WideMainStudio(): React.ReactElement {
  return <ComfyScratchStudioShell mode="main-wide" />;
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
