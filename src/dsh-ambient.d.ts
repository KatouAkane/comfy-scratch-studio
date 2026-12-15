import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { ComponentType } from 'react';

export interface VolatileRef<T> {
  get(): T;
}

export type LiveConfigValue<T> = T | VolatileRef<T>;

export type WebRouteKind = 'exact' | 'prefix';

export interface DshWebRequestPeer {
  readonly signal?: AbortSignal;
  readonly [key: string]: unknown;
}

export interface WebRoute {
  kind: WebRouteKind;
  path: string;
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    peer?: DshWebRequestPeer,
  ) => void | Promise<void>;
}

export interface DshWebServer {
  readonly protocol?: 'http:' | 'https:';
  getOrigin?(): string;
  permits?(request: { readonly headers: IncomingHttpHeaders; readonly url?: string }): boolean;
  register(route: WebRoute): () => void;
}

export interface DshWebApp {
  getAdvertisedUrl?(): string;
}

export interface ConnectionTrustRequest {
  readonly headers: IncomingHttpHeaders;
}

export type ConnectionRequestRejection = 401 | 403 | undefined;

export interface HostConnectionHandle {
  requestRejection?(request: ConnectionTrustRequest): ConnectionRequestRejection;
  authenticatedUrl?(pathOrUrl: string): string;
}

export type ContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: string; readonly [key: string]: unknown };

export interface ToolRunContext {
  readonly signal: AbortSignal;
  readonly callId?: string;
}

export interface ToolOutputDefinition {
  readonly schema: Record<string, unknown>;
  render(args: unknown, value: unknown): ContentBlock[];
  presentationMeta?(args: unknown, value: unknown): unknown;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: ToolOutputDefinition;
  readonly timeoutMs?: number;
  readonly deferLoading?: true;
  isConcurrencySafe?(args: unknown): boolean;
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>;
}

export interface DshToolsService {
  register(definition: ToolDefinition): () => void;
}

export interface ClientLocaleService {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void;
  bind(namespace: string): (key: string, params?: Record<string, unknown>) => string;
  subscribe?(listener: () => void): () => void;
}

export interface SidebarRightGuideEntry {
  readonly id: string;
  readonly order?: number;
  readonly title: () => string;
  readonly description?: () => string;
  readonly icon?: ComponentType<Record<string, unknown>>;
}

export interface SidebarRightTabDefinition {
  readonly id: string;
  readonly kind: string;
  readonly keepMounted?: boolean;
  readonly title: () => string;
  readonly guide?: readonly SidebarRightGuideEntry[];
}

export interface SidebarRightTabRegistry {
  register(definition: SidebarRightTabDefinition): () => void;
}

export interface SidebarRightTabInfo {
  readonly sidebar: {
    readonly expanded: boolean;
    readonly fullscreen: boolean;
  };
  readonly panel: {
    readonly id: string;
    readonly isFloating: boolean;
  };
  readonly tab: {
    readonly id: string;
    readonly kind?: string;
    readonly title?: string;
    readonly visible: boolean;
  };
}

export type UseSidebarRightTabInfo = () => SidebarRightTabInfo;

export interface SidebarRightController {
  float?(tabId: string, rect?: { x: number; y: number; width: number; height: number }): void;
  dock?(panelId: string): void;
  split?(paneId?: string): string | undefined;
  toggleFullscreen?(target?: unknown): void;
  openTab?(kind: string, options?: Record<string, unknown>): void;
  focus?(tabId: string): void;
}

export interface ToolCallPreparingBlock {
  readonly phase: 'preparing';
  readonly callId: string;
  readonly name: string;
  readonly args?: unknown;
}

export interface ToolCallStartedBlock {
  readonly phase: 'start';
  readonly callId: string;
  readonly name: string;
  readonly argsRaw?: string;
  readonly args?: unknown;
}

export interface ToolCallResultBlock {
  readonly kind: 'tool-result';
  readonly callId: string;
  readonly name: string;
  readonly call?: { readonly name: string; readonly argsRaw: string } | null;
  readonly content: readonly ContentBlock[];
  readonly isError: boolean;
  readonly error?: { readonly name: string; readonly code: string; readonly reason?: string };
  readonly meta?: unknown;
}

export type ToolCallViewProps =
  | {
      readonly phase: 'preparing';
      readonly callId: string;
      readonly toolName: string;
      readonly block: ToolCallPreparingBlock;
      readonly inspect?: () => void;
      readonly t?: (key: string, params?: Record<string, unknown>) => string;
    }
  | {
      readonly phase: 'start';
      readonly callId: string;
      readonly toolName: string;
      readonly block: ToolCallStartedBlock;
      readonly inspect?: () => void;
      readonly t?: (key: string, params?: Record<string, unknown>) => string;
    }
  | {
      readonly phase: 'result';
      readonly callId: string;
      readonly toolName: string;
      readonly block: ToolCallResultBlock;
      readonly inspect?: () => void;
      readonly t?: (key: string, params?: Record<string, unknown>) => string;
    };

export interface DshClientLayout {
  selectPanel?(panelId: string): void;
  toggleSidebar?(): void;
}

export interface ClientSlotRegistrationOptions {
  readonly name: string;
  readonly key?: string;
  readonly id?: string;
  readonly order?: number;
  readonly label?: string | (() => string);
  readonly locale?: string;
  readonly inject?: () => Record<string, unknown>;
}

export interface ClientSlotRegistry {
  inject(slotName: string, factory: () => (() => void) | Iterable<() => void>): () => void;
  register(options: ClientSlotRegistrationOptions, component: ComponentType<Record<string, unknown>>): () => void;
}

export interface BetterSidebarService {
  registerTab?(tab: {
    readonly id: string;
    readonly title: string | (() => string);
    readonly order?: number;
    readonly component: ComponentType<Record<string, unknown>>;
  }): () => void;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    effect(callback: () => void | (() => void | Promise<void>), label?: string): () => void;
    on(event: string, listener: (...args: any[]) => any): () => void;
    emit(event: string, ...args: any[]): void;
    inject(deps: readonly string[], callback: (ctx: Context) => void): () => void;
    get<K extends keyof Context>(name: K): Context[K] | undefined;
    webServer: DshWebServer;
    webApp?: DshWebApp;
    connection?: HostConnectionHandle;
    tools: DshToolsService;
    slots: ClientSlotRegistry;
    locale: ClientLocaleService;
    layout: DshClientLayout;
    sidebarRight: SidebarRightController;
    sidebarRightTabs: SidebarRightTabRegistry;
    betterSidebar?: BetterSidebarService;
  }

  interface Events {
    'loader/volatile-update'(key?: string): void;
  }
}
