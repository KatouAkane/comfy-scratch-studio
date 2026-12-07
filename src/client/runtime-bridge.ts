import {
  COMFY_SCRATCH_AUTH_TOKEN_HEADER,
  COMFY_SCRATCH_CLIENT_CSRF_HEADER,
  COMFY_SCRATCH_CLIENT_CSRF_VALUE,
  DEFAULT_DSH_HOST_CAPABILITIES,
  type HostCapabilities,
} from '../shared/index.js';

export interface ChatPathBridgePayload {
  readonly title: string;
  readonly imagePath?: string;
  readonly recipePath?: string;
  readonly seed?: number;
  readonly summaryText: string;
}

/**
 * Host-agnostic frontend transport & capability bridge (T021-A).
 * - Under DSH: `apiBaseUrl = 'comfy-scratch'`, no auth token (uses same-origin / forwardWebRequest).
 * - Under AGY MCP App / Standalone Desktop: injects ephemeral loopback base URL + per-session token.
 */
export interface ClientRuntimeBridge {
  /** Base path prefix without trailing slash (DSH: `'comfy-scratch'`; external bridge: full origin + prefix). */
  readonly apiBaseUrl: string;
  /** Non-same-origin loopback bridge token: `fetch` attaches `X-Comfy-Scratch-Token`, EventSource & `<img>` append `?token=`. */
  readonly authToken?: string;
  readonly capabilities: HostCapabilities;
  openExternalUrl?(url: string): Promise<void>;
  sendPathToConversation?(payload: ChatPathBridgePayload): Promise<void>;
}

export const DEFAULT_DSH_CLIENT_BRIDGE: ClientRuntimeBridge = {
  apiBaseUrl: 'comfy-scratch',
  capabilities: DEFAULT_DSH_HOST_CAPABILITIES,
};

let activeDefaultBridge: ClientRuntimeBridge = DEFAULT_DSH_CLIENT_BRIDGE;

export function getDefaultClientRuntimeBridge(): ClientRuntimeBridge {
  return activeDefaultBridge;
}

export function configureDefaultClientRuntimeBridge(bridge: ClientRuntimeBridge): void {
  activeDefaultBridge = bridge;
}

export function resetDefaultClientRuntimeBridgeForTest(): void {
  activeDefaultBridge = DEFAULT_DSH_CLIENT_BRIDGE;
}

export function normalizeApiBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed || 'comfy-scratch';
}

export function appendBridgeAuthToken(url: string, authToken: string | undefined): string {
  const token = authToken?.trim();
  if (!token) return url;
  const hashIdx = url.indexOf('#');
  const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hashSuffix = hashIdx >= 0 ? url.slice(hashIdx) : '';
  const queryIdx = beforeHash.indexOf('?');
  if (queryIdx >= 0) {
    const queryPart = beforeHash.slice(queryIdx + 1);
    const params = new URLSearchParams(queryPart);
    if (params.has('token')) {
      return url;
    }
    return `${beforeHash}&token=${encodeURIComponent(token)}${hashSuffix}`;
  }
  return `${beforeHash}?token=${encodeURIComponent(token)}${hashSuffix}`;
}

export function buildRuntimeApiUrl(bridge: ClientRuntimeBridge, subPath: string): string {
  const base = normalizeApiBaseUrl(bridge.apiBaseUrl);
  const cleanSub = subPath.replace(/^\/+/, '');
  return `${base}/${cleanSub}`;
}

export function buildRuntimeEventStreamUrl(bridge: ClientRuntimeBridge): string {
  return appendBridgeAuthToken(buildRuntimeApiUrl(bridge, 'api/events'), bridge.authToken);
}

export function buildRuntimeStageUrl(
  bridge: ClientRuntimeBridge,
  options?: { readonly dark?: boolean },
): string {
  const themeQuery = options?.dark ? 'theme=dark' : 'theme=light';
  const base = `${normalizeApiBaseUrl(bridge.apiBaseUrl)}/stage?${themeQuery}`;
  return appendBridgeAuthToken(base, bridge.authToken);
}

/**
 * Resolves a backend-returned relative media/asset URL (`comfy-scratch/api/...` or `/comfy-scratch/api/...`)
 * against the active `ClientRuntimeBridge`, appending `?token=` ONLY when `authToken` is configured.
 * Under the default DSH bridge (`apiBaseUrl = 'comfy-scratch'`, no token), returns the exact input string unchanged.
 */
export function resolveRuntimeAssetUrl(
  bridge: ClientRuntimeBridge,
  rawUrl: string | null | undefined,
): string {
  if (!rawUrl) return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return trimmed;
  }

  const base = normalizeApiBaseUrl(bridge.apiBaseUrl);

  if (trimmed.startsWith('comfy-scratch/')) {
    const subPath = trimmed.slice('comfy-scratch/'.length);
    return appendBridgeAuthToken(`${base}/${subPath}`, bridge.authToken);
  }
  if (trimmed.startsWith('/comfy-scratch/')) {
    const subPath = trimmed.slice('/comfy-scratch/'.length);
    return appendBridgeAuthToken(`${base}/${subPath}`, bridge.authToken);
  }
  if (/^https?:\/\//i.test(base) && trimmed.startsWith(`${base}/`)) {
    return appendBridgeAuthToken(trimmed, bridge.authToken);
  }

  return trimmed;
}

export function buildRuntimeFetchHeaders(
  bridge: ClientRuntimeBridge,
  options?: {
    readonly isWrite?: boolean;
    readonly json?: boolean;
    readonly extra?: Readonly<Record<string, string>>;
  },
): Record<string, string> {
  const headers: Record<string, string> = {
    ...(options?.extra ?? {}),
  };
  if (options?.json) {
    headers['content-type'] = 'application/json';
  }
  if (options?.isWrite) {
    headers[COMFY_SCRATCH_CLIENT_CSRF_HEADER] = COMFY_SCRATCH_CLIENT_CSRF_VALUE;
  }
  const token = bridge.authToken?.trim();
  if (token) {
    headers[COMFY_SCRATCH_AUTH_TOKEN_HEADER] = token;
  }
  return headers;
}
