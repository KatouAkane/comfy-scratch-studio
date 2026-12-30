import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  EP_DESCRIPTOR_MAX_BYTES, parseEpDescriptor, planEpVisualTabs,
} from '../shared/ep-visual-plan.js';
import { readJsonBody, sendJson } from './http-helpers.js';
import { isAllowedWriteRequestHeaders } from './network-security.js';
import {
  StoryboardEpDraftError, type EpDraftBaseline, type EpDraftRow, type EpDraftScope, type StoryboardManager,
} from './storyboard-manager.js';

const prepareBytes = 384 * 1024;
const confirmBytes = 1024;
const maxBase64 = 4 * Math.ceil(EP_DESCRIPTOR_MAX_BYTES / 3);
const lifetimeMs = 120_000;
const maxTickets = 16;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const ticketPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const prepareKeys = ['workspaceId', 'workspaceRevision', 'activeTabId', 'format', 'descriptorBase64'];
const confirmKeys = ['ticket', 'confirmed'];
interface Receipt {
  readonly expiresAt: number;
  readonly scope: EpDraftScope;
  readonly rows: readonly EpDraftRow[];
}
type Route = 'album-drafts/prepare' | 'album-drafts/confirm';

function closed(body: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(body).length === keys.length && keys.every(key => Object.hasOwn(body, key));
}
function isId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}
function fail(res: ServerResponse, status: number, code: string, error: string): void {
  if (!res.destroyed && !res.writableEnded) sendJson(res, status, { ok: false, code, error });
}
function denied(res: ServerResponse): void {
  fail(res, 400, 'E_EP_INPUT', '专辑描述或确认参数无效。');
}
function badTicket(res: ServerResponse): void {
  fail(res, 409, 'E_EP_TICKET', '确认已失效，请重新核对。');
}

/** Only mounted on its explicit authenticated HTTP routes, never on agent or generic storyboard actions. */
export function createStoryboardEpDraftRoutes(manager: StoryboardManager) {
  const tickets = new Map<string, Receipt>();
  return async function serve(
    route: Route, req: IncomingMessage, res: ServerResponse, method: string, query: URLSearchParams,
  ): Promise<void> {
    if (method !== 'POST') {
      res.setHeader('allow', 'POST');
      fail(res, 405, 'E_EP_METHOD', '请发起明确的分镜请求。');
      return;
    }
    // Exact local workbench only, even for a token bridge that normally permits cross-origin clients.
    const protocol = (req.socket as { readonly encrypted?: boolean }).encrypted === true ? 'https:' : 'http:';
    if (!isAllowedWriteRequestHeaders(req.headers, { protocol })) {
      fail(res, 403, 'E_EP_ORIGIN', '请在同源工作台中核对和确认专辑分镜。');
      return;
    }
    if (query.toString()) { denied(res); return; }
    const type = req.headers['content-type'];
    if (typeof type !== 'string' || type.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      fail(res, 415, 'E_EP_CONTENT_TYPE', '请发送 JSON 专辑分镜请求。');
      return;
    }
    const prepare = route === 'album-drafts/prepare';
    const budget = prepare ? prepareBytes : confirmBytes;
    const length = req.headers['content-length'];
    if (typeof length === 'string' && Number(length) > budget) {
      fail(res, 413, 'E_EP_BUDGET', '专辑分镜请求超过容量限制。');
      return;
    }

    const abort = new AbortController();
    const cancel = () => abort.abort();
    req.once('aborted', cancel);
    res.once('close', cancel);
    try {
      let body: Record<string, unknown>;
      try { body = await readJsonBody(req, budget); } catch (error) {
        if (error && typeof error === 'object' && 'status' in error && error.status === 413) {
          fail(res, 413, 'E_EP_BUDGET', '专辑分镜请求超过容量限制。');
        } else denied(res);
        return;
      }
      if (abort.signal.aborted) return;
      const now = Date.now();
      for (const [ticket, receipt] of tickets) if (now >= receipt.expiresAt) tickets.delete(ticket);
      if (!prepare) {
        const { ticket, confirmed } = body;
        if (!closed(body, confirmKeys) || confirmed !== true ||
            typeof ticket !== 'string' || !ticketPattern.test(ticket)) { denied(res); return; }
        const receipt = tickets.get(ticket);
        if (!receipt) { badTicket(res); return; }
        tickets.delete(ticket); // Consume before any await, including a stale/durable failure.
        const added = await manager.appendEpDrafts(receipt.scope, receipt.rows, receipt.expiresAt, abort.signal);
        if (!abort.signal.aborted) sendJson(res, 201, { ok: true, ...added });
        return;
      }

      const { workspaceId, workspaceRevision, activeTabId, format, descriptorBase64 } = body;
      if (!closed(body, prepareKeys) || !isId(workspaceId) || !isId(activeTabId) ||
          typeof workspaceRevision !== 'number' || !Number.isSafeInteger(workspaceRevision) || workspaceRevision < 1 ||
          (format !== 'cue' && format !== 'album') || typeof descriptorBase64 !== 'string' || !descriptorBase64) {
        denied(res); return;
      }
      if (descriptorBase64.length > maxBase64) {
        fail(res, 413, 'E_EP_BUDGET', '专辑描述超过 256 KiB。');
        return;
      }
      const bytes = Buffer.from(descriptorBase64, 'base64');
      if (bytes.byteLength > EP_DESCRIPTOR_MAX_BYTES) {
        fail(res, 413, 'E_EP_BUDGET', '专辑描述超过 256 KiB。');
        return;
      }
      if (bytes.toString('base64') !== descriptorBase64) { denied(res); return; }
      let descriptor: ReturnType<typeof parseEpDescriptor>;
      try { descriptor = parseEpDescriptor(bytes, format); } catch { denied(res); return; }

      const baseline: EpDraftBaseline = { workspaceId, workspaceRevision, activeTabId };
      const scope = await manager.prepareEpDraftScope(baseline);
      if (abort.signal.aborted) return;
      const plan = planEpVisualTabs(descriptor, scope.existingTabs);
      if (plan.status !== 'preview') {
        fail(res, 409, 'E_EP_CAPACITY', '分镜容量不足，未创建任何分镜。');
        return;
      }
      const issued = Date.now();
      for (const [ticket, receipt] of tickets) if (issued >= receipt.expiresAt) tickets.delete(ticket);
      if (tickets.size >= maxTickets) {
        fail(res, 429, 'E_EP_TICKET_LIMIT', '待确认清单过多，请稍后重新核对。');
        return;
      }
      const ticket = randomUUID(), expiresAt = issued + lifetimeMs;
      // Persist neither the source bytes nor its claims; only display name/role required for blank rows.
      const rows = plan.rows.map(({ slot, role, title }) => ({ slot, role, title }));
      tickets.set(ticket, { expiresAt, scope, rows });
      sendJson(res, 200, { ok: true, ticket, expiresAt, scope, count: plan.count, remaining: plan.remaining,
        rows: plan.rows.map(({ slot, role, title, aspect, offset }) => ({ slot, role, title, aspect, offset })) });
    } catch (error) {
      if (abort.signal.aborted) return;
      if (error instanceof StoryboardEpDraftError) fail(res, 409, error.code, error.message);
      else fail(res, 500, 'E_EP_BOARD', '分镜操作没有完成，请同步工作台后再核对。');
    } finally {
      req.removeListener('aborted', cancel);
      res.removeListener('close', cancel);
    }
  };
}
