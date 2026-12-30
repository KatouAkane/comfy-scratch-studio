import type { StagePopoutInfoPayload } from '../../shared/index.js';
import {
  buildRuntimeStageUrl,
  type ClientRuntimeBridge,
} from '../runtime-bridge.js';
import type { StudioStore } from '../store/index.js';

export const STAGE_BROADCAST_CHANNEL = 'dsh-comfy-scratch-stage';

export type StagePopoutOutcome =
  | { readonly opened: 'popup'; readonly url: string }
  | { readonly opened: 'browser_auth'; readonly url: string }
  | { readonly opened: 'native_pip'; readonly reasonZh: string };

export interface OpenPopoutStageOptions {
  readonly store: StudioStore;
  readonly runtimeBridge?: ClientRuntimeBridge;
  readonly onNativeFloat?: () => void;
  readonly windowObj?: Pick<Window, 'location' | 'open'>;
  readonly isDarkTheme?: () => boolean;
}

export function isDshDesktopProtocol(win?: Pick<Window, 'location'>): boolean {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  return target?.location?.protocol === 'dsh-app:';
}

export function detectCurrentDarkTheme(): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  return document.body.hasAttribute('data-ds-dark-theme');
}

/**
 * Option B (Zero-Extra-Port) Pop-out Stage Orchestrator (PROJECT_RULES.md §6.4 & T021-A):
 * - In non-DSH hosts (AGY MCP App / Standalone Desktop): builds authenticated stage URL via
 *   `ClientRuntimeBridge` and opens via `bridge.openExternalUrl` or `window.open`.
 * - In `dsh web` (`http:` / `https:`): opens same-origin `comfy-scratch/stage` popup
 *   synchronized via SSE + BroadcastChannel.
 * - In `DSH NEXT` desktop (`dsh-app:`): NEVER opens sidecar ports; queries official
 *   Host `/comfy-scratch/api/stage/popout-info` (`ctx.connection.authenticatedUrl`).
 *   If desktop Browser Access is enabled, opens the BrowserAuth URL; otherwise
 *   smoothly opens the in-window draggable/resizable PiP Floating Stage with a
 *   non-intrusive single-line guidance hint.
 */
export async function openPopoutStage(
  options: OpenPopoutStageOptions,
): Promise<StagePopoutOutcome> {
  const { store, onNativeFloat } = options;
  const bridge = options.runtimeBridge ?? store.getRuntimeBridge();
  const win = options.windowObj ?? (typeof window !== 'undefined' ? window : undefined);
  const dark = options.isDarkTheme ? options.isDarkTheme() : detectCurrentDarkTheme();
  const themeQuery = dark ? 'theme=dark' : 'theme=light';

  // Non-DSH host (e.g. Antigravity MCP App / Standalone Desktop): prefer host external browser link
  if (bridge.capabilities.platform !== 'dsh') {
    const popoutInfo = bridge.capabilities.supportsBrowserPopout
      ? await store.fetchStagePopoutInfo().catch(() => null)
      : null;
    const rawExternalUrl = popoutInfo?.stageUrl
      ? `${popoutInfo.stageUrl}${popoutInfo.stageUrl.includes('?') ? '&' : '?'}${themeQuery}`
      : buildRuntimeStageUrl(bridge, { dark });

    if (bridge.capabilities.supportsBrowserPopout && typeof bridge.openExternalUrl === 'function') {
      await bridge.openExternalUrl(rawExternalUrl);
      store.setPopoutGuideNotice(null);
      return { opened: 'browser_auth', url: rawExternalUrl };
    }
    if (bridge.capabilities.supportsBrowserPopout && win?.open) {
      const opened = win.open(
        rawExternalUrl,
        'dsh-comfy-stage',
        'popup=yes,width=980,height=680,resizable=yes',
      );
      if (opened) {
        store.setPopoutGuideNotice(null);
        return { opened: 'popup', url: rawExternalUrl };
      }
    }
    const hint = '已展开窗口内画中画悬浮舞台（可随时拖动缩放）。';
    store.setPipStageOpen(true);
    store.setPopoutGuideNotice(hint);
    return { opened: 'native_pip', reasonZh: hint };
  }

  if (!win) {
    store.setPipStageOpen(true);
    return {
      opened: 'native_pip',
      reasonZh: '当前环境无浏览器窗口对象，已展开画中画悬浮舞台。',
    };
  }

  // 1. Standard `dsh web` browser mode -> same-origin popup window
  if (!isDshDesktopProtocol(win)) {
    const popupUrl = buildRuntimeStageUrl(bridge, { dark });
    const opened = win.open?.(
      popupUrl,
      'dsh-comfy-stage',
      'popup=yes,width=980,height=680,resizable=yes',
    );
    if (opened) {
      store.setPopoutGuideNotice(null);
      return { opened: 'popup', url: popupUrl };
    }
    const hint = '浏览器拦截了独立弹窗，已自动展开窗口内画中画悬浮舞台（可随时拖动缩放）。';
    store.setPipStageOpen(true);
    store.setPopoutGuideNotice(hint);
    return { opened: 'native_pip', reasonZh: hint };
  }

  // 2. Electron `dsh-app://` desktop mode -> Option B official BrowserAuth or native float/PiP
  const popoutInfo: StagePopoutInfoPayload | null = await store.fetchStagePopoutInfo();
  if (popoutInfo?.browserAccessEnabled && popoutInfo.stageUrl) {
    const separator = popoutInfo.stageUrl.includes('?') ? '&' : '?';
    const targetUrl = `${popoutInfo.stageUrl}${separator}${themeQuery}`;
    win.open?.(targetUrl, '_blank', 'noopener');
    store.setPopoutGuideNotice(null);
    return { opened: 'browser_auth', url: targetUrl };
  }

  const guide =
    popoutInfo?.hintZh ??
    '桌面端默认关闭外部浏览器访问，已为你展开窗口内悬浮舞台（零额外端口）；如需跨屏独立窗，请在 DSH 设置开启「允许浏览器访问」。';
  onNativeFloat?.();
  store.setPipStageOpen(true);
  store.setPopoutGuideNotice(guide);
  return { opened: 'native_pip', reasonZh: guide };
}

export interface StageBroadcastBridge {
  syncTheme(dark: boolean): void;
  selectJob(jobId: string): void;
  close(): void;
}

export function createStageBroadcastBridge(handlers?: {
  readonly onSelectJob?: (jobId: string) => void;
}): StageBroadcastBridge {
  if (typeof BroadcastChannel !== 'function') {
    return {
      syncTheme() {},
      selectJob() {},
      close() {},
    };
  }
  const channel = new BroadcastChannel(STAGE_BROADCAST_CHANNEL);
  channel.onmessage = (event: MessageEvent<unknown>) => {
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'select_job' && typeof data.jobId === 'string') {
      handlers?.onSelectJob?.(data.jobId);
    }
  };
  return {
    syncTheme(dark: boolean) {
      try {
        channel.postMessage({ type: 'theme', dark });
      } catch {
        // channel may be closed
      }
    },
    selectJob(jobId: string) {
      try {
        channel.postMessage({ type: 'select_job', jobId });
      } catch {
        // channel may be closed
      }
    },
    close() {
      channel.close();
    },
  };
}
