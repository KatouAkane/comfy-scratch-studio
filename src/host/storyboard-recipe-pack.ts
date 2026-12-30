import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ScratchWorkspaceAst, StoryboardState, ExecutionGateMode } from '../shared/index.js';
import { encodeCspackRecipes, sealCspackEditorRecipe, type CspackRecipeSeal } from './cspack-encoder.js';
import { readJsonBody, sendJson } from './http-helpers.js';
import { isAllowedWriteRequestHeaders } from './network-security.js';

const bodyLimit = 1024, lifetime = 60_000, capacity = 4;
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const ticketId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
type Step = 'prepare' | 'confirm';
type Scope = {
  readonly workspaceId: string; readonly workspaceRevision: number; readonly activeTabId: string;
};
interface Authority {
  readonly workspace: ScratchWorkspaceAst;
  readonly workspaceRevision: number;
  readonly gateEpoch: number;
  readonly gateMode: ExecutionGateMode;
  readonly transitioning: boolean;
  readonly board: StoryboardState | undefined;
  readonly owner: object | undefined;
}
interface Bound extends Authority {
  readonly board: StoryboardState;
  readonly owner: object;
}
interface Receipt {
  readonly scope: Scope;
  readonly expiresAt: number;
  readonly seal: CspackRecipeSeal;
  readonly workspace: WeakRef<ScratchWorkspaceAst>;
  readonly board: WeakRef<StoryboardState>;
  readonly owner: WeakRef<object>;
  readonly gateEpoch: number;
  readonly gateMode: ExecutionGateMode;
  readonly timer: ReturnType<typeof setTimeout>;
}
const knownId = (v: unknown): v is string => typeof v === 'string' && id.test(v);
const closed = (b: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(b).length === fields.length && fields.every(k => Object.hasOwn(b, k));
const ready = (r: ServerResponse) => !r.destroyed && !r.writableEnded;
function fail(r: ServerResponse, status: number, code: string, error: string) {
  if (ready(r)) sendJson(r, status, { ok: false, code: 'E_CSPACK_' + code, error });
}
function onScope(view: Authority, scope: Scope): view is Bound {
  if (!view.board || !view.owner || view.transitioning || view.workspace.gateMode !== view.gateMode ||
      view.workspace.workspaceId !== scope.workspaceId || view.workspaceRevision !== scope.workspaceRevision ||
      view.board.activeTabId !== scope.activeTabId) return false;
  const tab = view.board.tabs.filter(t => t.tabId === scope.activeTabId);
  const owned = view.board.tabs.filter(t => t.workspace.workspaceId === scope.workspaceId);
  return tab.length === 1 && owned.length === 1 && tab[0] === owned[0];
}

/** Mounted only on the authorized local workbench POST surface, not a generic storyboard action. */
export function createStoryboardRecipePackRoutes(snapshot: () => Authority) {
  const pending = new Map<string, Receipt>();
  let disposed = false;
  const discard = (key: string) => {
    const receipt = pending.get(key);
    if (receipt) clearTimeout(receipt.timer);
    pending.delete(key);
    return receipt;
  };
  const stale = (res: ServerResponse) =>
    fail(res, 409, 'STALE', '当前画布、分镜或门禁已变化，请重新核对。');
  const invalid = (res: ServerResponse) =>
    fail(res, 400, 'INPUT', '当前配方包请求或确认参数无效。');
  const ineligible = (res: ServerResponse) =>
    fail(res, 409, 'INELIGIBLE', '当前画布不是支持的内置可移植配方，未导出。');
  const serve = async (
    step: Step, req: IncomingMessage, res: ServerResponse, method: string, query: URLSearchParams,
  ) => {
    if (method !== 'POST') {
      res.setHeader('allow', 'POST');
      return fail(res, 405, 'METHOD', '请从同源工作台发起配方包导出。');
    }
    const protocol = (req.socket as { readonly encrypted?: boolean }).encrypted === true ? 'https:' : 'http:';
    if (!isAllowedWriteRequestHeaders(req.headers, { protocol })) {
      return fail(res, 403, 'ORIGIN', '请在同源工作台中核对并确认导出。');
    }
    if (query.toString()) return invalid(res);
    const media = req.headers['content-type'];
    if (typeof media !== 'string' || media.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
      return fail(res, 415, 'CONTENT_TYPE', '确认请求须使用 JSON。');
    }
    if (Number(req.headers['content-length']) > bodyLimit) {
      return fail(res, 413, 'BUDGET', '配方包请求超过容量限制。');
    }
    let body: Record<string, unknown>;
    try { body = await readJsonBody(req, bodyLimit); } catch (e) {
      if (e && typeof e === 'object' && 'status' in e && e.status === 413) {
        return fail(res, 413, 'BUDGET', '配方包请求超过容量限制。');
      }
      return invalid(res);
    }
    if (!ready(res)) return;
    if (disposed) return stale(res);
    const now = Date.now();
    for (const [key, { expiresAt }] of pending) if (now >= expiresAt) discard(key);
    if (step === 'prepare') {
      const { workspaceId, workspaceRevision, activeTabId } = body;
      if (!closed(body, ['workspaceId', 'workspaceRevision', 'activeTabId']) ||
          !knownId(workspaceId) || !knownId(activeTabId) || typeof workspaceRevision !== 'number' ||
          !Number.isSafeInteger(workspaceRevision) || workspaceRevision < 1) return invalid(res);
      const scope: Scope = { workspaceId, workspaceRevision, activeTabId };
      const view = snapshot();
      if (!onScope(view, scope)) return stale(res);
      if (pending.size >= capacity) return fail(res, 429, 'LIMIT', '待确认的导出过多，请稍后重新核对。');
      let seal: CspackRecipeSeal;
      try { seal = sealCspackEditorRecipe(view.workspace); } catch { return ineligible(res); }
      const ticket = randomUUID(), expiresAt = Date.now() + lifetime;
      const timer = setTimeout(() => discard(ticket), lifetime);
      timer.unref();
      pending.set(ticket, { scope, expiresAt, seal, workspace: new WeakRef(view.workspace),
        board: new WeakRef(view.board), owner: new WeakRef(view.owner),
        gateEpoch: view.gateEpoch, gateMode: view.gateMode, timer });
      sendJson(res, 200, { ok: true, ticket, expiresAt, scope, count: 1 });
      return;
    }

    const { ticket, confirmed } = body;
    if (!closed(body, ['ticket', 'confirmed']) || confirmed !== true ||
        typeof ticket !== 'string' || !ticketId.test(ticket)) return invalid(res);
    const receipt = discard(ticket);
    if (!receipt || now >= receipt.expiresAt) {
      return fail(res, 409, 'TICKET', '这次确认已失效，请重新核对。');
    }
    const view = snapshot();
    if (!onScope(view, receipt.scope) || view.workspace !== receipt.workspace.deref() ||
        view.board !== receipt.board.deref() || view.owner !== receipt.owner.deref() ||
        view.gateEpoch !== receipt.gateEpoch || view.gateMode !== receipt.gateMode) return stale(res);

    let result: ReturnType<typeof encodeCspackRecipes>;
    try { result = encodeCspackRecipes([receipt.seal]); } catch { return ineligible(res); }
    if (!ready(res)) return;
    if (Date.now() >= receipt.expiresAt) return stale(res);
    res.statusCode = 200;
    res.setHeader('content-type', 'application/zip');
    res.setHeader('content-length', result.bytes.length);
    res.setHeader('content-disposition', 'attachment; filename="workspace.cspack.zip"');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    res.setHeader('x-cspack-sha256', result.sha256);
    res.end(result.bytes);
  };

  return {
    serve,
    dispose() { disposed = true; for (const key of pending.keys()) discard(key); },
  };
}
