import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { ComponentType } from 'react';

export interface VolatileRef<T> {
  get(): T;
}

export type LiveConfigValue<T> = T | VolatileRef<T>;

export type WebRouteKind = 'exact' | 'prefix';

export interface WebRoute {
  kind: WebRouteKind;
  path: string;
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
}

export interface DshWebServer {
  readonly protocol?: 'http:' | 'https:';
  register(route: WebRoute): () => void;
}

export interface ConnectionTrustRequest {
  readonly headers: IncomingHttpHeaders;
}

export type ConnectionRequestRejection = 401 | 403 | undefined;

export interface HostConnectionHandle {
  requestRejection(request: ConnectionTrustRequest): ConnectionRequestRejection;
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

export interface SidebarRightController {
  float?(tabId: string): void;
  dock?(panelId: string): void;
  split?(): void;
  toggleFullscreen?(): void;
  openTab?(tabId: string, params?: Record<string, unknown>): void;
}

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
    connection: HostConnectionHandle;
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
