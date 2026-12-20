import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type AgyHostCapabilities = NonNullable<ReturnType<App['getHostCapabilities']>>;
type AgyHostContext = NonNullable<ReturnType<App['getHostContext']>>;
import {
  configureDefaultClientRuntimeBridge,
  type ChatPathBridgePayload,
  type ClientRuntimeBridge,
} from '../../client/runtime-bridge.js';
import { ComfyScratchWorkbench } from '../../client/scratch/index.js';
import { StudioStore } from '../../client/store/index.js';
import { COMFY_SCRATCH_BASE_CSS } from '../../client/styles.js';
import type { HostCapabilities } from '../../shared/index.js';
import type { AgyInitialView, AgyLoadedRecipeNotice } from './mcp-server.js';

interface BootstrapPayload {
  readonly apiBaseUrl: string;
  readonly authToken: string;
  readonly capabilities: HostCapabilities;
  readonly initialView: AgyInitialView;
  readonly surfaceHint?: 'global' | 'aux_pane';
  readonly workspaceId?: string;
  readonly loadedRecipe?: AgyLoadedRecipeNotice;
  readonly deliverySeq?: number;
}

declare global {
  interface Window {
    __COMFY_AGY_BOOTSTRAP__?: Partial<BootstrapPayload> & {
      readonly theme?: 'light' | 'dark';
      readonly supportsChatBridge?: boolean;
      readonly onSendMessagePreview?: (text: string) => void;
      readonly onOpenLinkPreview?: (url: string) => void;
    };
  }
}

const AGY_STYLE_ELEMENT_ID = 'comfy-scratch-agy-styles';

/**
 * Antigravity MCP App host stylesheet bridge:
 * - Maps SEP-1865 `--color-background-*`, `--color-text-*`, `--color-border-*`, `--color-ring-*`,
 *   and `--font-sans` tokens from `applyHostStyleVariables()` directly onto `--dsw-alias-*` so the
 *   entire Comfy Scratch Studio surface & dark-theme polarity blends natively into Antigravity.
 */
const AGY_HOST_THEME_CSS = `
html, body, #comfy-agy-root {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--color-background-primary, #ffffff);
  color: var(--color-text-primary, #0f1115);
  font-family: var(--font-sans, "Segoe UI", system-ui, -apple-system, sans-serif);
}

body[data-ds-dark-theme],
body[data-ds-dark-theme] #comfy-agy-root {
  background: var(--color-background-primary, rgb(21, 21, 23));
  color: var(--color-text-primary, rgb(249, 250, 251));
  color-scheme: dark;
}

.cs-agy-shell {
  --dsw-alias-bg-base: var(--color-background-primary, #ffffff);
  --dsw-alias-card-fill: var(--color-background-secondary, #f8f9fb);
  --dsw-alias-bg-layer-1: var(--color-background-tertiary, #f1f4f9);
  --dsw-alias-bg-layer-2: var(--color-background-primary, #ffffff);
  --dsw-alias-label-primary: var(--color-text-primary, #0f1115);
  --dsw-alias-label-secondary: var(--color-text-secondary, #596068);
  --dsw-alias-label-tertiary: var(--color-text-tertiary, #596069);
  --dsw-alias-border-l1: var(--color-border-primary, rgba(15, 23, 42, 0.18));
  --dsw-alias-border-l2: var(--color-border-secondary, rgba(15, 23, 42, 0.1));
  --dsw-focus-ring-color: var(--color-ring-primary, #3b5bdb);
  --dsw-font-family: var(--font-sans, "Segoe UI", system-ui, -apple-system, sans-serif);
  width: 100%;
  height: 100%;
  box-sizing: border-box;
  padding-bottom: var(--cs-safe-bottom, 0px);
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

body[data-ds-dark-theme] .cs-agy-shell {
  --dsw-alias-bg-base: var(--color-background-primary, rgb(21, 21, 23));
  --dsw-alias-card-fill: var(--color-background-secondary, rgb(31, 32, 36));
  --dsw-alias-bg-layer-1: var(--color-background-tertiary, rgb(36, 38, 46));
  --dsw-alias-bg-layer-2: var(--color-background-secondary, rgb(41, 42, 47));
  --dsw-alias-label-primary: var(--color-text-primary, rgb(249, 250, 251));
  --dsw-alias-label-secondary: var(--color-text-secondary, rgb(203, 208, 214));
  --dsw-alias-label-tertiary: var(--color-text-tertiary, rgb(163, 169, 178));
  --dsw-alias-border-l1: var(--color-border-primary, rgba(255, 255, 255, 0.2));
  --dsw-alias-border-l2: var(--color-border-secondary, rgba(255, 255, 255, 0.12));
  --dsw-focus-ring-color: var(--color-ring-primary, #7aaaff);
}

.cs-agy-boot-state {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
  text-align: center;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
}

.cs-agy-boot-badge {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-card-fill);
  font-size: 12px;
  font-weight: 600;
}

.cs-agy-boot-sub {
  margin: 0;
  max-width: 360px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}

.cs-agy-boot-error {
  color: #dc2626;
}

body[data-ds-dark-theme] .cs-agy-boot-error {
  color: #f87171;
}
`;

function ensureStylesMounted(): void {
  if (typeof document === 'undefined' || !document.head) return;
  let style = document.getElementById(AGY_STYLE_ELEMENT_ID) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement('style');
    style.id = AGY_STYLE_ELEMENT_ID;
    document.head.appendChild(style);
  }
  style.textContent = `${COMFY_SCRATCH_BASE_CSS}\n${AGY_HOST_THEME_CSS}`;
}

export function applyAgyHostTheme(ctx: AgyHostContext | undefined | null): void {
  if (!ctx || typeof document === 'undefined') return;
  if (ctx.theme === 'dark' || ctx.theme === 'light') {
    applyDocumentTheme(ctx.theme);
    if (document.body) {
      if (ctx.theme === 'dark') {
        document.body.setAttribute('data-ds-dark-theme', 'true');
      } else {
        document.body.removeAttribute('data-ds-dark-theme');
      }
    }
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  const safeBottom = ctx.safeAreaInsets?.bottom;
  if (typeof safeBottom === 'number' && Number.isFinite(safeBottom) && safeBottom >= 0) {
    document.documentElement.style.setProperty('--cs-safe-bottom', `${safeBottom}px`);
  }
}

/**
 * Hard defense-in-depth text sanitizer for conversation forwarding (T021 §1.6):
 * guarantees ONLY plain-text file paths, Seed, and recipe metadata ever enter the chat thread,
 * stripping any accidental `data:image/` or base64 blobs to preserve main-session prompt cache.
 */
export function formatPlainTextChatBridgeMessage(payload: ChatPathBridgePayload): string {
  const raw = payload.summaryText.trim();
  const scrubbed = raw
    .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+/gi, '[image-data-omitted]')
    .trim();
  if (scrubbed) return scrubbed;
  const fallback: string[] = [`【Comfy 积木工坊】${payload.title}`];
  if (typeof payload.seed === 'number') fallback.push(`Seed: ${payload.seed}`);
  if (payload.imagePath) fallback.push(`图像路径: ${payload.imagePath}`);
  if (payload.recipePath) fallback.push(`配方路径: ${payload.recipePath}`);
  return fallback.join('\n');
}

function parseBootstrapPayload(raw: unknown): BootstrapPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.apiBaseUrl !== 'string' || !obj.apiBaseUrl.trim()) return null;
  if (typeof obj.authToken !== 'string' || !obj.authToken.trim()) return null;
  const rawCaps =
    obj.capabilities && typeof obj.capabilities === 'object'
      ? (obj.capabilities as Partial<HostCapabilities>)
      : {};
  const capabilities: HostCapabilities = {
    platform: rawCaps.platform ?? 'agy_mcp',
    showBuiltinSettingsTab: rawCaps.showBuiltinSettingsTab !== false,
    supportsNativeFloat: rawCaps.supportsNativeFloat === true,
    supportsBrowserPopout: rawCaps.supportsBrowserPopout !== false,
    supportsChatBridge: rawCaps.supportsChatBridge !== false,
  };
  const validViews = new Set<AgyInitialView>([
    'studio',
    'gallery',
    'lora',
    'train',
    'env',
    'settings',
    'workflow',
    'sweep',
  ]);
  const initialView: AgyInitialView =
    typeof obj.initialView === 'string' && validViews.has(obj.initialView as AgyInitialView)
      ? (obj.initialView as AgyInitialView)
      : 'studio';
  const rawRecipe =
    obj.loadedRecipe && typeof obj.loadedRecipe === 'object'
      ? (obj.loadedRecipe as AgyLoadedRecipeNotice)
      : undefined;
  const rawSummary =
    obj.workspaceSummary && typeof obj.workspaceSummary === 'object'
      ? (obj.workspaceSummary as { readonly workspaceId?: unknown })
      : undefined;
  const workspaceId =
    typeof rawSummary?.workspaceId === 'string' && rawSummary.workspaceId.trim()
      ? rawSummary.workspaceId.trim()
      : typeof obj.workspaceId === 'string' && obj.workspaceId.trim()
        ? obj.workspaceId.trim()
        : undefined;

  return {
    apiBaseUrl: obj.apiBaseUrl.trim().replace(/\/+$/, ''),
    authToken: obj.authToken.trim(),
    capabilities,
    initialView,
    ...(obj.surfaceHint === 'global' || obj.surfaceHint === 'aux_pane' ? { surfaceHint: obj.surfaceHint } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(rawRecipe ? { loadedRecipe: rawRecipe } : {}),
  };
}

function readStandalonePreviewBootstrap(): {
  readonly payload: BootstrapPayload;
  readonly theme: 'light' | 'dark';
  readonly supportsChatBridge: boolean;
} | null {
  if (typeof window === 'undefined' || window.parent !== window) return null;

  const injected = window.__COMFY_AGY_BOOTSTRAP__;
  if (injected?.apiBaseUrl && injected?.authToken) {
    const parsed = parseBootstrapPayload(injected);
    if (parsed) {
      return {
        payload: parsed,
        theme: injected.theme === 'dark' ? 'dark' : 'light',
        supportsChatBridge:
          injected.supportsChatBridge !== undefined
            ? injected.supportsChatBridge
            : parsed.capabilities.supportsChatBridge,
      };
    }
  }

  return null;
}

function applyInitialViewAction(
  store: StudioStore,
  view: AgyInitialView,
  loadedRecipe?: AgyLoadedRecipeNotice,
  workspaceId?: string,
  forceWorkspaceSync = false,
): void {
  if (view === 'gallery') store.openGalleryDrawer();
  else if (view === 'lora') store.openLoraDrawer();
  else if (view === 'train') store.openTrainingDrawer();
  else if (view === 'env') store.openEnvDrawer();
  else if (view === 'settings') store.openEnvDrawer({ tab: 'settings' });
  else if (view === 'workflow') store.openWorkflowDoctorDrawer();
  else if (view === 'sweep') store.openSweepDrawer();

  if (loadedRecipe) {
    if (loadedRecipe.appliedToCanvas && loadedRecipe.recipePath) {
      store.setLoadedRecipeContext({
        recipePath: loadedRecipe.recipePath,
        ...(workspaceId ? { workspaceId } : {}),
      });
    }
    store.notifyStatus(
      loadedRecipe.appliedToCanvas
        ? `已安全载入配方「${loadedRecipe.filename}」（保持先审积木再跑）`
        : loadedRecipe.ok ? loadedRecipe.summaryZh : `配方未载入：${loadedRecipe.summaryZh}`,
    );
  }
  if (forceWorkspaceSync || loadedRecipe?.appliedToCanvas) {
    void store.syncWorkspaceFromHost();
  }
}

function ComfyScratchAgyApp(): React.ReactElement {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const appRef = useRef<App | null>(null);
  const hostCapsRef = useRef<AgyHostCapabilities | undefined>(undefined);
  const storeRef = useRef<StudioStore | null>(null);
  const toolResultSeqRef = useRef<number>(0);
  const lastViewKeyRef = useRef<string>('');

  const [bootstrap, setBootstrap] = useState<BootstrapPayload | null>(null);
  const [dark, setDark] = useState(false);
  const topLevel = bootstrap?.capabilities.platform === 'standalone_desktop' ||
    bootstrap?.capabilities.platform === 'generic_mcp';
  function setTheme(enabled: boolean, persist = false) {
    document.body.toggleAttribute('data-ds-dark-theme', enabled);
    setDark(enabled);
    if (persist) {
      try { localStorage.setItem('comfy-scratch-theme', enabled ? 'dark' : 'light'); }
      catch { /* Storage can be disabled in private windows. */ }
    }
  }
  const [hostCaps, setHostCaps] = useState<AgyHostCapabilities | undefined>(undefined);
  const [connectError, setConnectError] = useState<string | null>(null);
  // Some hosts leave surfaceHint on auto. Infer that entry once, independently of later resizing.
  const initialWide = useRef<boolean | null>(null);
  const [isWide, setIsWide] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 780 : false,
  );
  const [standalonePreviewChatEnabled, setStandalonePreviewChatEnabled] = useState<boolean | null>(
    null,
  );

  // Observe container width to adapt seamlessly between `aux_pane` (narrow) and `global` (full-page)
  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof ResizeObserver !== 'function') return undefined;
    const updateWidth = (width: number) => {
      if (width <= 0) return;
      initialWide.current ??= width >= 780;
      setIsWide(width >= 780);
    };
    updateWidth(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) updateWidth(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Connect via @modelcontextprotocol/ext-apps SDK (or standalone top-level preview harness)
  useEffect(() => {
    ensureStylesMounted();

    const preview = readStandalonePreviewBootstrap();
    if (preview) {
      if (['standalone_desktop', 'generic_mcp'].includes(preview.payload.capabilities.platform)) {
        let saved: string | null = null;
        try { saved = localStorage.getItem('comfy-scratch-theme'); }
        catch { /* Fall back to the system preference. */ }
        setTheme(saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches);
      } else applyAgyHostTheme({ theme: preview.theme });
      setStandalonePreviewChatEnabled(preview.supportsChatBridge);
      setBootstrap(preview.payload);
      return undefined;
    }

    let cancelled = false;
    const app = new App({ name: 'Comfy 积木工坊', version: '0.4.0' }, {}, { autoResize: true });
    appRef.current = app;

    // Register ALL handlers BEFORE app.connect() so no initial tool result or theme event is missed
    app.ontoolinput = () => {
      if (!cancelled) setConnectError(null);
    };
    app.ontoolresult = (result) => {
      if (cancelled) return;
      const parsed = parseBootstrapPayload(result.structuredContent);
      if (parsed) {
        toolResultSeqRef.current += 1;
        setConnectError(null);
        setBootstrap({ ...parsed, deliverySeq: toolResultSeqRef.current });
      } else {
        setConnectError('未收到 Comfy 积木工坊本地环回桥连接参数，请重新打开面板。');
      }
    };
    app.ontoolcancelled = () => {
      if (!cancelled) setConnectError('启动已被取消，可从侧栏或「+」菜单重新打开。');
    };
    app.onhostcontextchanged = (ctx) => {
      if (!cancelled) applyAgyHostTheme(ctx);
    };

    void app
      .connect()
      .then(() => {
        if (cancelled) return;
        const ctx = app.getHostContext();
        applyAgyHostTheme(ctx);
        const caps = app.getHostCapabilities();
        hostCapsRef.current = caps;
        setHostCaps(caps);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setConnectError(
          err instanceof Error ? `无法连接 Antigravity 宿主：${err.message}` : '无法连接 Antigravity 宿主。',
        );
      });

    return () => {
      cancelled = true;
      appRef.current = null;
    };
  }, []);

  // Build StudioStore once loopback bridge coordinates arrive
  const store = useMemo<StudioStore | null>(() => {
    if (!bootstrap) return null;

    const isPreviewMode = standalonePreviewChatEnabled !== null;
    const canOpenLinks = isPreviewMode ? true : Boolean(hostCapsRef.current?.openLinks);
    const canSendChat = isPreviewMode
      ? standalonePreviewChatEnabled
      : Boolean(hostCapsRef.current?.message || hostCapsRef.current?.updateModelContext);

    const resolvedCapabilities: HostCapabilities = {
      platform: bootstrap.capabilities.platform,
      showBuiltinSettingsTab: true,
      supportsNativeFloat: false,
      supportsBrowserPopout: canOpenLinks,
      supportsChatBridge: canSendChat,
    };

    const bridge: ClientRuntimeBridge = {
      apiBaseUrl: bootstrap.apiBaseUrl,
      authToken: bootstrap.authToken,
      capabilities: resolvedCapabilities,
      async openExternalUrl(url: string) {
        if (appRef.current && hostCapsRef.current?.openLinks) {
          const res = await appRef.current.openLink({ url });
          if (res?.isError) {
            throw new Error('宿主拒绝打开外部链接');
          }
          return;
        }
        if (typeof window !== 'undefined') {
          if (typeof window.__COMFY_AGY_BOOTSTRAP__?.onOpenLinkPreview === 'function') {
            window.__COMFY_AGY_BOOTSTRAP__.onOpenLinkPreview(url);
            return;
          }
          window.open(url, '_blank', 'noopener');
        }
      },
      async sendPathToConversation(payload: ChatPathBridgePayload) {
        const plainText = formatPlainTextChatBridgeMessage(payload);
        const currentApp = appRef.current;
        const currentCaps = hostCapsRef.current;

        if (currentApp && currentCaps?.message) {
          const res = await currentApp.sendMessage({
            role: 'user',
            content: [{ type: 'text', text: plainText }],
          });
          if (res?.isError) {
            throw new Error('宿主拒绝将作品路径发送至当前对话');
          }
          return;
        }

        if (currentApp && currentCaps?.updateModelContext) {
          await currentApp.updateModelContext({
            content: [{ type: 'text', text: plainText }],
          });
          return;
        }

        if (
          typeof window !== 'undefined' &&
          typeof window.__COMFY_AGY_BOOTSTRAP__?.onSendMessagePreview === 'function'
        ) {
          window.__COMFY_AGY_BOOTSTRAP__.onSendMessagePreview(plainText);
          return;
        }

        throw new Error('当前视图不支持向对话发送消息（例如全局全屏视图无关联会话）');
      },
    };

    configureDefaultClientRuntimeBridge(bridge);
    const nextStore = new StudioStore({ runtimeBridge: bridge });
    storeRef.current = nextStore;
    return nextStore;
  }, [bootstrap?.apiBaseUrl, bootstrap?.authToken, standalonePreviewChatEnabled]);

  // Dispose superseded/unmounted StudioStore cleanly to release SSE & timers
  useEffect(() => {
    return () => {
      store?.dispose();
    };
  }, [store]);

  // Keep store capabilities synchronized if hostCapabilities arrive slightly after initial tool result
  useEffect(() => {
    const activeStore = storeRef.current;
    if (!activeStore || standalonePreviewChatEnabled !== null || !hostCaps) return;
    activeStore.updateRuntimeBridgeCapabilities({
      supportsBrowserPopout: Boolean(hostCaps.openLinks),
      supportsChatBridge: Boolean(hostCaps.message || hostCaps.updateModelContext),
    });
  }, [hostCaps, store, standalonePreviewChatEnabled]);

  // Apply initial view or newly loaded recipe notice whenever `open_comfy_scratch` re-targets the pane
  useEffect(() => {
    if (!store || !bootstrap) return;
    const seq = bootstrap.deliverySeq ?? 0;
    const viewKey = `${seq}|${bootstrap.initialView}|${bootstrap.loadedRecipe?.recipePath ?? ''}|${bootstrap.loadedRecipe?.appliedToCanvas ?? ''}`;
    if (lastViewKeyRef.current === viewKey) return;
    lastViewKeyRef.current = viewKey;
    applyInitialViewAction(
      store,
      bootstrap.initialView,
      bootstrap.loadedRecipe,
      bootstrap.workspaceId,
      seq > 1,
    );
  }, [store, bootstrap]);

  const globalEntry = topLevel || bootstrap?.surfaceHint === 'global' ||
    (!bootstrap?.surfaceHint && (initialWide.current ?? isWide));
  return (
    <div ref={shellRef} className="cs-agy-shell" data-agy-surface={isWide ? 'wide' : 'narrow'}>
      {store ? (
        <ComfyScratchWorkbench mode={globalEntry ? 'main-wide' : 'right-dock'} store={store}
          theme={topLevel ? { dark, toggle: () => setTheme(!dark, true) } : undefined} />
      ) : (
        <div className="cs-agy-boot-state" role="status" data-agy-boot="true">
          <div className="cs-agy-boot-badge">Comfy 积木工坊 · Antigravity MCP App</div>
          {connectError ? (
            <p className="cs-agy-boot-sub cs-agy-boot-error">{connectError}</p>
          ) : (
            <p className="cs-agy-boot-sub">
              正在连接本地鉴权环回桥与多卡防崩工作台…
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export function mountComfyScratchAgyClient(): void {
  if (typeof document === 'undefined') return;
  ensureStylesMounted();
  const rootEl = document.getElementById('comfy-agy-root');
  if (!rootEl) return;
  createRoot(rootEl).render(<ComfyScratchAgyApp />);
}

if (typeof document !== 'undefined' && document.getElementById('comfy-agy-root')) {
  mountComfyScratchAgyClient();
}
