import { buildRuntimeFetchHeaders, type ClientRuntimeBridge } from '../runtime-bridge.js';
import { epEndpoint } from './ep-draft-transport.js';
import { CSPACK_EXPORT_FILENAME, type CspackExportReview, type StudioTransport } from './studio-types.js';

const maxZip = 2 * 1024 * 1024, maxReply = 4096;
const bad = '配方包响应未通过核验，未下载文件。';
const suffix = 'album-drafts/';
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error(bad);
}
function closed(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
  requireValid(typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

/** Limit binary support to the verified same-origin secure web/loopback transport.
 * A cross-origin bridge token is not an exception; native custom-scheme forwarding is not enabled. */
export function cspackEndpoint(bridge: ClientRuntimeBridge): string | null {
  const base = epEndpoint(bridge);
  if (!base?.endsWith('/' + suffix) || !/^https?:\/\//u.test(base) ||
      !window.isSecureContext || typeof window.crypto?.subtle?.digest !== 'function') return null;
  return base.slice(0, -suffix.length) + 'recipe-pack/';
}

async function readBytes(response: Response, max: number, signal: AbortSignal, exact = false) {
  const reader = response.body?.getReader();
  requireValid(reader);
  let complete = false;
  try {
    const header = response.headers.get('content-length');
    const size = header === null ? max : Number(header);
    requireValid((header !== null || !exact) && (header === null || /^[1-9]\d*$/u.test(header)) &&
      Number.isSafeInteger(size) && size > 0 && size <= max);
    const data = new Uint8Array(size);
    let used = 0;
    for (;;) {
      signal.throwIfAborted();
      const item = await reader.read();
      signal.throwIfAborted();
      if (item.done) break;
      requireValid(used + item.value.byteLength <= size);
      data.set(item.value, used);
      used += item.value.byteLength;
    }
    requireValid(used > 0 && (header === null || used === size));
    complete = true;
    return data.subarray(0, used);
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function cspackTransport(bridge: ClientRuntimeBridge):
  Pick<StudioTransport, 'prepareCspackExport' | 'confirmCspackExport'> {
  const base = cspackEndpoint(bridge);
  if (!base) return {};
  const headers = buildRuntimeFetchHeaders(bridge, { isWrite: true, json: true });
  async function post<T>(step: 'prepare' | 'confirm', body: object, signal: AbortSignal,
    read: (r: Response, scoped: AbortSignal) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    requireValid(cspackEndpoint(bridge) === base);
    const controller = new AbortController(), abort = () => controller.abort();
    const timeout = setTimeout(abort, 15_000);
    signal.addEventListener('abort', abort, { once: true });
    try {
      const url = base + step;
      const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body),
        mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal });
      if (controller.signal.aborted || response.status !== 200 || response.redirected || response.url !== url ||
          response.headers.get('cache-control') !== 'no-store') {
        void response.body?.cancel().catch(() => {});
        throw new Error(bad);
      }
      const value = await read(response, controller.signal);
      controller.signal.throwIfAborted();
      return value;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
    }
  }
  return {
    async prepareCspackExport(scope, signal) {
      closed(scope, ['workspaceId', 'workspaceRevision', 'activeTabId']);
      requireValid(id.test(scope.workspaceId) && id.test(scope.activeTabId) &&
        Number.isSafeInteger(scope.workspaceRevision) && scope.workspaceRevision > 0);
      return post('prepare', scope, signal, async (response, controller) => {
        if (response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json' ||
            response.headers.has('content-disposition')) {
          void response.body?.cancel().catch(() => {});
          throw new Error(bad);
        }
        const v: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true })
          .decode(await readBytes(response, maxReply, controller)));
        closed(v, ['ok', 'scope', 'count', 'ticket', 'expiresAt']);
        closed(v.scope, ['workspaceId', 'workspaceRevision', 'activeTabId']);
        requireValid(v.ok === true && v.count === 1 && typeof v.ticket === 'string' && uuid.test(v.ticket) &&
          typeof v.expiresAt === 'number' && Number.isSafeInteger(v.expiresAt) &&
          v.scope.workspaceId === scope.workspaceId && v.scope.activeTabId === scope.activeTabId &&
          v.scope.workspaceRevision === scope.workspaceRevision);
        return Object.freeze({ count: 1, scope: Object.freeze({ ...scope }), ticket: v.ticket,
          expiresAt: v.expiresAt }) satisfies CspackExportReview;
      });
    },
    async confirmCspackExport(ticket, signal) {
      requireValid(typeof ticket === 'string' && uuid.test(ticket));
      return post('confirm', { ticket, confirmed: true }, signal, async (response, controller) => {
        const expectedHash = response.headers.get('x-cspack-sha256');
        if (response.headers.get('content-type') !== 'application/zip' ||
            response.headers.get('content-disposition') !== 'attachment; filename="' + CSPACK_EXPORT_FILENAME + '"' ||
            expectedHash === null || !/^[a-f0-9]{64}$/u.test(expectedHash)) {
          void response.body?.cancel().catch(() => {});
          throw new Error(bad);
        }
        const bytes = await readBytes(response, maxZip, controller, true);
        requireValid(bytes.byteLength >= 22);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        requireValid(view.getUint32(0, true) === 0x04034b50 &&
          view.getUint32(bytes.byteLength - 22, true) === 0x06054b50);
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        controller.throwIfAborted();
        requireValid(Array.from(digest, n => n.toString(16).padStart(2, '0')).join('') === expectedHash);
        return bytes;
      });
    },
  };
}
