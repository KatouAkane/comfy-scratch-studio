import { EP_DESCRIPTOR_MAX_BYTES, parseEpDescriptor, planEpVisualTabs } from '../../shared/ep-visual-plan.js';
import {
  DEFAULT_DSH_CLIENT_BRIDGE, buildRuntimeApiUrl, buildRuntimeFetchHeaders, type ClientRuntimeBridge,
} from '../runtime-bridge.js';
import type { EpDraftPrepareRequest, EpDraftReview, StudioTransport } from './studio-types.js';

const invalid = '专辑清单未通过宿主核对。';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const maxReply = 32 * 1024;
function requireValid(value: unknown): asserts value {
  if (!value) throw new Error(invalid);
}
function closed(value: unknown, keys: string): asserts value is Record<string, unknown> {
  const fields = keys.split(' ');
  requireValid(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)));
}

/** Keep DSH's native relative forwarder. A token is never a cross-origin exception. */
export function epEndpoint(bridge: ClientRuntimeBridge): string | null {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return null;
    const page = window.location;
    const path = buildRuntimeApiUrl(bridge, 'api/storyboard/album-drafts/');
    const url = new URL(path, document.baseURI);
    if (url.username || url.password || url.search || url.hash ||
        url.pathname !== '/comfy-scratch/api/storyboard/album-drafts/') return null;
    if (page.protocol === 'dsh-app:') {
      return bridge === DEFAULT_DSH_CLIENT_BRIDGE && bridge.capabilities.platform === 'dsh' &&
        !bridge.authToken && bridge.apiBaseUrl === 'comfy-scratch' &&
        page.host === 'app' && page.pathname === '/index.html' &&
        url.protocol === 'dsh-app:' && url.host === 'app' ? path : null;
    }
    return (page.protocol === 'http:' || page.protocol === 'https:') &&
      page.origin === window.origin && url.origin === page.origin ? url.href : null;
  } catch { return null; }
}

async function boundedJson(response: Response, status: number): Promise<unknown> {
  const length = response.headers.get('content-length');
  if (response.status !== status || response.redirected ||
      response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
      (length !== null && (!/^\d+$/u.test(length) || Number(length) > maxReply))) {
    void response.body?.cancel().catch(() => {});
    throw new Error(invalid);
  }
  const reader = response.body?.getReader();
  requireValid(reader);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0, text = '', complete = false;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      requireValid(size <= maxReply);
      text += decoder.decode(part.value, { stream: true });
    }
    complete = true;
    return JSON.parse(text + decoder.decode());
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function expected(request: EpDraftPrepareRequest) {
  closed(request, 'workspaceId workspaceRevision activeTabId format descriptorBase64');
  requireValid(id.test(request.workspaceId) && id.test(request.activeTabId) &&
    Number.isSafeInteger(request.workspaceRevision) && request.workspaceRevision > 0 &&
    typeof request.descriptorBase64 === 'string' && request.descriptorBase64.length <= 4 * Math.ceil(EP_DESCRIPTOR_MAX_BYTES / 3));
  const binary = atob(request.descriptorBase64);
  requireValid(btoa(binary) === request.descriptorBase64);
  return parseEpDescriptor(Uint8Array.from(binary, value => value.charCodeAt(0)), request.format);
}

export function epDraftTransport(bridge: ClientRuntimeBridge): Pick<StudioTransport, 'prepareEpDrafts' | 'confirmEpDrafts'> {
  const base = epEndpoint(bridge);
  if (!base) return {};
  const headers = buildRuntimeFetchHeaders(bridge, { isWrite: true, json: true });
  async function post(step: 'prepare' | 'confirm', body: object, signal?: AbortSignal) {
    signal?.throwIfAborted();
    requireValid(base && epEndpoint(bridge) === base);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, 20_000);
    try {
      const response = await fetch(base + step, {
        method: 'POST', headers, mode: 'same-origin', redirect: 'error', cache: 'no-store',
        signal: controller.signal, body: JSON.stringify(body),
      });
      const result = await boundedJson(response, step === 'prepare' ? 200 : 201);
      controller.signal.throwIfAborted();
      return result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
  return {
    async prepareEpDrafts(request, signal) {
      const descriptor = expected(request);
      const value = await post('prepare', request, signal);
      closed(value, 'ok ticket expiresAt scope count remaining rows');
      const { scope, ticket, expiresAt, rows } = value;
      closed(scope, 'workspaceId workspaceRevision activeTabId boardRevision existingTabs');
      requireValid(value.ok === true && typeof ticket === 'string' && uuid.test(ticket) &&
        typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) &&
        scope.workspaceId === request.workspaceId && scope.workspaceRevision === request.workspaceRevision &&
        scope.activeTabId === request.activeTabId && typeof scope.boardRevision === 'string' &&
        /^[a-f0-9]{64}$/u.test(scope.boardRevision) && typeof scope.existingTabs === 'number' && scope.existingTabs >= 1);
      const plan = planEpVisualTabs(descriptor, scope.existingTabs);
      requireValid(plan.status === 'preview' && value.count === plan.count && value.remaining === plan.remaining &&
        Array.isArray(rows) && rows.length === plan.rows.length);
      const verified = plan.rows.map(({ slot, role, title, aspect, offset }, index) => {
        const row: unknown = rows[index];
        closed(row, 'slot role title aspect offset');
        requireValid(row.slot === slot && row.role === role && row.title === title && row.aspect === aspect);
        if (offset) {
          closed(row.offset, 'ticks ticksPerSecond unit');
          requireValid(row.offset.ticks === offset.ticks && row.offset.ticksPerSecond === offset.ticksPerSecond &&
            row.offset.unit === offset.unit);
        } else requireValid(row.offset === null);
        return Object.freeze({ slot, role, title, aspect, offset });
      });
      return Object.freeze({ ticket, expiresAt, count: plan.count, remaining: plan.remaining,
        scope: Object.freeze({ workspaceId: request.workspaceId, workspaceRevision: request.workspaceRevision,
          activeTabId: request.activeTabId, boardRevision: scope.boardRevision, existingTabs: scope.existingTabs }),
        rows: Object.freeze(verified) }) satisfies EpDraftReview;
    },
    async confirmEpDrafts(ticket) {
      requireValid(typeof ticket === 'string' && uuid.test(ticket));
      const value = await post('confirm', { ticket, confirmed: true });
      closed(value, 'ok activeTabId createdTabIds');
      const { activeTabId, createdTabIds } = value;
      requireValid(value.ok === true && typeof activeTabId === 'string' && id.test(activeTabId) &&
        Array.isArray(createdTabIds) && createdTabIds.length >= 3 && createdTabIds.length <= 13 &&
        createdTabIds.every(item => typeof item === 'string' && uuid.test(item) && item !== activeTabId) &&
        new Set(createdTabIds).size === createdTabIds.length);
      return { activeTabId, createdTabIds: [...createdTabIds] };
    },
  };
}
