import type { IncomingMessage, ServerResponse } from 'node:http';
import { exportAnimaticText, type AnimaticShotSource } from '../shared/animatic-manifest.js';
import type { StoryboardState } from '../shared/types.js';
import { buildGalleryAssetViewUrl, extractGalleryAssetFilenameFromUrl,
  type AnimaticGalleryIdentity, type AnimaticGalleryFrame } from './gallery-library.js';
import { readJsonBody, sendJson } from './http-helpers.js';

const maxBodyBytes = 512 * 1024;
const maxReplyBytes = 2 * 1024 * 1024;
const projectKey = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const timingKeys = ['beatGridJson', 'bpm', 'timeSignature', 'fps', 'beatsPerShot', 'shotBeats'] as const;
const allowedKeys = new Set<string>(['workspaceId', 'workspaceRevision', 'tabIds', ...timingKeys]);

interface AnimaticWorkspaceView {
  readonly workspaceId: string;
  readonly workspaceRevision: number;
  readonly board?: StoryboardState;
}
interface AnimaticExportContext {
  readonly workspace: () => AnimaticWorkspaceView;
  readonly gallery: (scope: readonly AnimaticGalleryIdentity[]) => Promise<ReadonlyMap<string, AnimaticGalleryFrame> | null>;
}

function fail(res: ServerResponse, status: number, code: string, error: string): void {
  sendJson(res, status, { ok: false, code, error });
}
function validId(raw: unknown): raw is string {
  return typeof raw === 'string' && projectKey.test(raw);
}
function validSelection(body: Record<string, unknown>): body is Record<string, unknown> & {
  readonly workspaceId: string;
  readonly workspaceRevision: number;
  readonly tabIds: string[];
} {
  return Object.keys(body).every(key => allowedKeys.has(key)) &&
    validId(body.workspaceId) && typeof body.workspaceRevision === 'number' &&
    Number.isSafeInteger(body.workspaceRevision) && body.workspaceRevision >= 1 &&
    Array.isArray(body.tabIds) && body.tabIds.length > 0 && body.tabIds.length <= 24 &&
    body.tabIds.every(validId) && new Set(body.tabIds).size === body.tabIds.length;
}
function matches(view: AnimaticWorkspaceView, id: string, rev: number): view is AnimaticWorkspaceView & { board: StoryboardState } {
  return view.workspaceId === id && view.workspaceRevision === rev &&
    !!view.board && view.board.tabs.length <= 24 &&
    view.board.tabs.some(tab => tab.tabId === view.board?.activeTabId && tab.workspace.workspaceId === id);
}

/** Called only behind the existing Host authorization and same-origin POST fences.
 * This builds text in memory; it never runs a storyboard transaction, resolves a client path,
 * reads an asset's image/audio bytes, starts Comfy or saves an export on the host. */
export async function serveStoryboardAnimatic(
  req: IncomingMessage, res: ServerResponse, method: string, query: URLSearchParams, context: AnimaticExportContext,
): Promise<void> {
  if (method !== 'POST') {
    res.setHeader('allow', 'POST');
    fail(res, 405, 'E_ANIMATIC_METHOD', '请发起明确的分镜导出请求。');
    return;
  }
  // AGY/standalone already support the session token in the URL; this route does not consume or echo it.
  if ([...query.keys()].some(key => key !== 'token') || query.getAll('token').length > 1) {
    fail(res, 400, 'E_ANIMATIC_INPUT', '分镜导出参数无效。');
    return;
  }
  const type = req.headers['content-type'];
  if (typeof type !== 'string' || type.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    fail(res, 415, 'E_ANIMATIC_CONTENT_TYPE', '请发送 JSON 分镜导出参数。');
    return;
  }
  const length = req.headers['content-length'];
  if (typeof length === 'string' && Number(length) > maxBodyBytes) {
    fail(res, 413, 'E_ANIMATIC_BUDGET', '分镜导出请求超过容量上限。');
    return;
  }
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req, maxBodyBytes);
  } catch (error) {
    const oversize = typeof error === 'object' && error !== null && 'status' in error && error.status === 413;
    fail(res, oversize ? 413 : 400, oversize ? 'E_ANIMATIC_BUDGET' : 'E_ANIMATIC_INPUT',
      oversize ? '分镜导出请求超过容量上限。' : '分镜导出参数无效。');
    return;
  }
  if (!validSelection(body)) {
    fail(res, 400, 'E_ANIMATIC_INPUT', '分镜导出参数无效。');
    return;
  }
  const { workspaceId, workspaceRevision, tabIds } = body;
  const before = context.workspace();
  if (!matches(before, workspaceId, workspaceRevision)) {
    fail(res, 409, 'E_ANIMATIC_STALE', '当前分镜项目已变化，请同步后重试。');
    return;
  }
  const chosen: { tab: StoryboardState['tabs'][number]; need: AnimaticGalleryIdentity }[] = [];
  for (const id of tabIds) {
    const found = before.board.tabs.filter(tab => tab.tabId === id);
    const tab = found.length === 1 ? found[0] : undefined;
    if (!tab || tab.status !== 'succeeded' || !validId(tab.lastGalleryEntryId) || !validId(tab.lastJobId)) {
      fail(res, 409, 'E_ANIMATIC_FRAME_UNAVAILABLE', '所选分镜没有可确认的成图。');
      return;
    }
    chosen.push({ tab, need: {
      entryId: tab.lastGalleryEntryId, jobId: tab.lastJobId, workspaceId: tab.workspace.workspaceId,
    } });
  }
  let gallery: ReadonlyMap<string, AnimaticGalleryFrame> | null;
  try { gallery = await context.gallery(chosen.map(({ need }) => need)); } catch { gallery = null; }
  if (res.destroyed || res.writableEnded) return;
  const after = context.workspace();
  if (!matches(after, workspaceId, workspaceRevision) || after.board !== before.board) {
    fail(res, 409, 'E_ANIMATIC_STALE', '当前分镜项目已变化，请同步后重试。');
    return;
  }
  if (!gallery) {
    fail(res, 409, 'E_ANIMATIC_FRAME_UNAVAILABLE', '所选分镜没有可确认的成图。');
    return;
  }
  const shots: AnimaticShotSource[] = [];
  for (const { tab, need } of chosen) {
    const entry = gallery.get(need.entryId);
    const uri = entry?.previewUrl;
    const filename = extractGalleryAssetFilenameFromUrl(uri);
    if (!entry || entry.entryId !== need.entryId || entry.jobId !== need.jobId || entry.workspaceId !== need.workspaceId ||
        !filename || uri !== buildGalleryAssetViewUrl(filename)) {
      fail(res, 409, 'E_ANIMATIC_FRAME_UNAVAILABLE', '所选分镜没有可确认的成图。');
      return;
    }
    // Only an opaque ID and existing user-visible shot labels; do not export prompts, notes, URLs or paths.
    shots.push({ tabId: tab.tabId, frameId: entry.entryId, tier: entry.tier, titleZh: tab.titleZh, shotCode: tab.shotCode });
  }
  try {
    const timing = Object.fromEntries(timingKeys.filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]]));
    const files = exportAnimaticText({ projectId: workspaceId, shots }, { projectId: workspaceId, tabIds, ...timing });
    const reply = { ok: true, files };
    if (Buffer.byteLength(JSON.stringify(reply), 'utf8') > maxReplyBytes) {
      fail(res, 413, 'E_ANIMATIC_BUDGET', '分镜导出结果超过容量上限。');
      return;
    }
    res.setHeader('x-content-type-options', 'nosniff');
    sendJson(res, 200, reply);
  } catch {
    fail(res, 400, 'E_ANIMATIC_INPUT', '分镜导出时间轴无效或超过容量上限。');
  }
}
