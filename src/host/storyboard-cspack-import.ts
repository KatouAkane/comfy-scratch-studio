import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ExecutionGateMode, ScratchWorkspaceAst } from '../shared/index.js';
import { decodeCspackRecipes } from './cspack-decoder.js';
import { readJsonBody, sendJson } from './http-helpers.js';
import { isAllowedWriteRequestHeaders, isSameAuthorityWriteOrigin } from './network-security.js';
import { MAX_STORYBOARD_TABS, StoryboardEpDraftError, type EpDraftScope, type StoryboardManager } from './storyboard-manager.js';

const maxZip = 2 * 1024 * 1024;
const maxBase64 = 4 * Math.ceil(maxZip / 3);
const ttl = 60_000;
const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const ticketId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const exact = (b: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(b).length === keys.length && keys.every(key => Object.hasOwn(b, key));
const title = (value: string) => Array.from(value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()).slice(0, 96).join('') || '未命名配方';

interface Authority {
  readonly workspace: ScratchWorkspaceAst;
  readonly workspaceRevision: number;
  readonly gateEpoch: number;
  readonly gateMode: ExecutionGateMode;
  readonly transitioning: boolean;
  readonly owner?: StoryboardManager | undefined;
}
interface Receipt {
  readonly scope: EpDraftScope;
  readonly rows: readonly ScratchWorkspaceAst[];
  readonly owner: StoryboardManager;
  readonly sha256: string;
  readonly expiresAt: number;
  readonly fresh: () => boolean;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function createStoryboardCspackImportRoutes(view: () => Authority) {
  const pending = new Map<string, Receipt>();
  let preparing = 0, disposed = false;
  function discard(key: string) {
    const record = pending.get(key);
    if (record) clearTimeout(record.timer);
    pending.delete(key);
    return record;
  }
  const dispose = () => {
    disposed = true;
    for (const key of pending.keys()) discard(key);
  };
  async function serve(step: 'prepare' | 'confirm', req: IncomingMessage, res: ServerResponse,
    method: string, search: URLSearchParams) {
    const ready = () => !res.destroyed && !res.writableEnded;
    const fail = (status: number, code: string) => {
      if (ready()) sendJson(res, status, { ok: false, code: 'E_CSPACK_IMPORT_' + code });
    };
    if (method !== 'POST') { res.setHeader('allow', 'POST'); return fail(405, 'METHOD'); }
    const protocol = (req.socket as { encrypted?: boolean }).encrypted === true ? 'https:' : 'http:';
    if (!isAllowedWriteRequestHeaders(req.headers, { protocol }) ||
        !isSameAuthorityWriteOrigin(req.headers.origin, req.headers.host, protocol)) return fail(403, 'ORIGIN');
    if (search.toString()) return fail(400, 'INPUT');
    if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'TYPE');
    if (disposed) return fail(409, 'STALE');
    const prepare = step === 'prepare', budget = prepare ? maxBase64 + 1024 : 1024;
    if (Number(req.headers['content-length']) > budget) return fail(413, 'BUDGET');
    for (const [key, r] of pending) if (Date.now() >= r.expiresAt) discard(key);
    if (prepare && pending.size + preparing >= 4) return fail(429, 'BUSY');
    if (prepare) preparing++;
    const controller = new AbortController(), signal = controller.signal;
    const cancel = () => controller.abort();
    req.once('aborted', cancel);
    res.once('close', cancel);
    try {
      let body: Record<string, unknown>;
      try { body = await readJsonBody(req, budget); }
      catch (e) { return e && typeof e === 'object' && 'status' in e && e.status === 413 ? fail(413, 'BUDGET') : fail(400, 'INPUT'); }
      if (signal.aborted || !ready()) return;
      if (disposed) return fail(409, 'STALE');
      if (!prepare) {
        const { ticket, confirmed } = body;
        if (!exact(body, ['ticket', 'confirmed']) || typeof ticket !== 'string' || !ticketId.test(ticket) || confirmed !== true) {
          return fail(400, 'INPUT');
        }
        const r = discard(ticket); // Consume before any operation that can yield.
        if (!r || !r.fresh()) return fail(409, 'STALE');
        const added = await r.owner.appendCspackDrafts(r.scope, r.rows, r.expiresAt, signal, r.fresh);
        if (!signal.aborted && ready()) sendJson(res, 200, { ok: true, sha256: r.sha256, ...added });
        return;
      }
      const { workspaceId, workspaceRevision, activeTabId, cspackBase64 } = body;
      if (!exact(body, ['workspaceId', 'workspaceRevision', 'activeTabId', 'cspackBase64']) ||
          typeof workspaceId !== 'string' || !id.test(workspaceId) || typeof activeTabId !== 'string' || !id.test(activeTabId) ||
          typeof workspaceRevision !== 'number' || !Number.isSafeInteger(workspaceRevision) || workspaceRevision < 1 ||
          typeof cspackBase64 !== 'string' || !cspackBase64 || cspackBase64.length > maxBase64) return fail(400, 'INPUT');
      const a = view(), owner = a.owner;
      if (!owner || a.transitioning || a.workspace.workspaceId !== workspaceId || a.workspaceRevision !== workspaceRevision ||
          a.workspace.gateMode !== a.gateMode) return fail(409, 'STALE');
      let decoded: ReturnType<typeof decodeCspackRecipes>;
      try {
        const bytes = Buffer.from(cspackBase64, 'base64');
        if (bytes.length > maxZip || bytes.toString('base64') !== cspackBase64) return fail(400, 'INPUT');
        decoded = decodeCspackRecipes(bytes);
      } catch { return fail(400, 'ARCHIVE'); }
      const scope = await owner.prepareEpDraftScope({ workspaceId, workspaceRevision, activeTabId });
      const issued = Date.now(), expiresAt = issued + ttl;
      const fresh = () => {
        const current = view(), now = Date.now();
        return !disposed && !current.transitioning && current.owner === owner && current.workspace === a.workspace &&
          current.workspaceRevision === a.workspaceRevision && current.gateMode === a.gateMode &&
          current.gateEpoch === a.gateEpoch && now >= issued && now < expiresAt;
      };
      if (signal.aborted || !ready()) return;
      if (!fresh()) return fail(409, 'STALE');
      const rows = decoded.recipes.map(({ workspace }) => ({ ...workspace, title: title(workspace.title) }));
      if (scope.existingTabs + rows.length > MAX_STORYBOARD_TABS) return fail(409, 'CAPACITY');
      const ticket = randomUUID();
      const timer = setTimeout(() => discard(ticket), ttl);
      timer.unref();
      pending.set(ticket, { scope, rows, owner, sha256: decoded.sha256, fresh, expiresAt, timer });
      sendJson(res, 200, { ok: true, ticket, expiresAt, scope, sha256: decoded.sha256,
        titles: rows.map(row => row.title), gateMode: 'review_first' });
    } catch (e) {
      if (!signal.aborted) {
        if (e instanceof StoryboardEpDraftError) return fail(409, e.code === 'E_EP_CAPACITY' ? 'CAPACITY' : 'STALE');
        return fail(500, 'BOARD');
      }
    } finally {
      if (prepare) preparing--;
      req.removeListener('aborted', cancel);
      res.removeListener('close', cancel);
    }
  }
  return { serve, dispose };
}
