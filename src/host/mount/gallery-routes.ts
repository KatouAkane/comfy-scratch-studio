import type { HostServices } from './host-services.js';
import { StaleDirectorEdit } from '../director-route.js';
import { renderMotionRequest } from '../motion-route.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { exportAnnotatedLiteGraphJson } from '../../compiler/index.js';
import { resolveDistroLayout } from '../distro-detector.js';
import { API_PREFIX } from '../host-settings.js';
import { sendJson, readJsonBody, isScratchWorkspaceCandidate } from '../http-helpers.js';

export async function serveGalleryRoutes(
  session: HostServices, req: IncomingMessage, res: ServerResponse, method: string, urlObj: URL,
): Promise<void> {
  const { pathname } = urlObj;
  const { state } = session;
  const {
    runtimeDeps,
    settings,
    setGateModeOnAst,
    schedulePersistWorkspace,
    broadcastSse,
    runtime,
  } = state;
  const {
    compileWorkspaceOnHost,
    applyDirector,
  } = session;

  if (method === 'POST' && pathname === API_PREFIX + '/api/workspace/export-native') {
    const body = await readJsonBody(req);
    const workspace = body.workspace === undefined ? state.activeWorkspace : body.workspace;
    if (!isScratchWorkspaceCandidate(workspace)) {
      sendJson(res, 400, { ok: false, error: '无效的积木画布。' });
      return;
    }
    const litegraphJson = exportAnnotatedLiteGraphJson(workspace);
    const noteCount = litegraphJson.nodes.filter(node => node.type === 'Note').length;
    sendJson(res, 200, {
      ok: true,
      filename: 'ComfyScratch-' + workspace.workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) + '.json',
      litegraphJson,
      nodeCount: litegraphJson.nodes.length - noteCount,
      noteCount,
    });
    return;
  }

  if (method === 'GET' && pathname === API_PREFIX + '/api/gallery/recipe') {
    const entry = await runtime.galleryLibrary.getEntryRecipe(urlObj.searchParams.get('entryId') ?? '');
    if (!entry) {
      sendJson(res, 404, { ok: false, code: 'E_GALLERY_NOT_FOUND', error: '未找到画廊作品。' });
      return;
    }
    sendJson(res, 200, { ok: true, entry });
    return;
  }


  if (method === 'GET' && pathname === `${API_PREFIX}/api/gallery/list`) {
    const q = urlObj.searchParams.get('q') ?? undefined;
    const archRaw = (urlObj.searchParams.get('arch') ?? 'all').trim();
    const arch =
      archRaw === 'flux' || archRaw === 'krea2' || archRaw === 'illustrious' ? archRaw : 'all';
    const starredParam = (urlObj.searchParams.get('starredOnly') ?? '').trim().toLowerCase();
    const starredOnly = starredParam === 'true' || starredParam === '1';
    const entries = await runtime.galleryLibrary.listEntries({
      includeSnapshots: urlObj.searchParams.get('includeSnapshots') === '1',
      ...(q ? { q } : {}),
      arch,
      starredOnly,
    });
    sendJson(res, 200, {
      ok: true,
      entries,
      total: entries.length,
    });
    return;
  }

  if (method === 'POST' && pathname === API_PREFIX + '/api/motion/render-parallax') {
    const result = await renderMotionRequest(await readJsonBody(req),
      runtime.processManager.activeInputDir, runtime.galleryLibrary, state.activeWorkspace);
    if (result.archived) {
      broadcastSse('gallery_updated', {
        entries: result.archived.allEntries,
        latestEntry: result.archived.allEntries[0] ?? null,
      });
      res.setHeader('X-Gallery-Entry-Id', result.archived.entry.entryId);
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', result.bytes.length);
    res.end(result.bytes);
    return;
  }

  if (method === 'POST' && pathname === API_PREFIX + '/api/gallery/postprocess') {
    const {entry,allEntries}=await runtime.galleryLibrary.postprocess(await readJsonBody(req));
    broadcastSse('gallery_updated',{entries:allEntries,latestEntry:allEntries[0]});
    sendJson(res,200,{ok:true,entryId:entry.entryId,entry:allEntries[0]});
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/gallery/star`) {
    const body = await readJsonBody(req);
    const entryId = typeof body.entryId === 'string' ? body.entryId : '';
    const starred = body.starred !== false;
    const updated = await runtime.galleryLibrary.setStarred(entryId, starred);
    broadcastSse('gallery_updated', {
      entries: updated.allEntries,
      latestEntry: updated.entry,
    });
    sendJson(res, 200, {
      ok: true,
      entry: updated.entry,
      entries: updated.allEntries,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/gallery/delete`) {
    const body = await readJsonBody(req);
    const entryId = typeof body.entryId === 'string' ? body.entryId : '';
    const removed = await runtime.galleryLibrary.deleteEntry(entryId);
    broadcastSse('gallery_updated', {
      entries: removed.allEntries,
      latestEntry: removed.allEntries[0] ?? null,
    });
    sendJson(res, 200, {
      ok: true,
      deletedEntryId: removed.deleted.entryId,
      removedAssetFiles: removed.removedAssetFiles,
      entries: removed.allEntries,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/gallery/restore`) {
    const body = await readJsonBody(req);
    const entryId = typeof body.entryId === 'string' ? body.entryId : '';
    const lockSeed = body.lockSeed === true;
    const entry = await runtime.galleryLibrary.restoreEntry(entryId);
    if (!entry) {
      sendJson(res, 404, {
        ok: false,
        code: 'E_GALLERY_NOT_FOUND',
        error: `未找到画廊作品「${entryId}」。`,
      });
      return;
    }
    // NEVER trigger generation on restore; atomically lock Host authoritativeGateMode to review_first
    const restoredAst = runtime.galleryLibrary.instantiateRestoredWorkspace(entry, {
      lockSeed,
      forceReviewFirst: true,
    });
    state.authoritativeGateMode = 'review_first';
    state.gateModeEpoch += 1;
    const revBeforeCompile = state.workspaceRevision;
    const epochBeforeCompile = state.gateModeEpoch;
    const hostCompiled = await compileWorkspaceOnHost(restoredAst, {
      route: 'gallery_restore',
    });
    if (state.workspaceRevision !== revBeforeCompile || state.gateModeEpoch !== epochBeforeCompile) {
      sendJson(res, 409, {
        ok: false,
        code: 'E_WORKSPACE_STALE_REVISION',
        error: '恢复画廊配方期间工作区已被更新，已保留最新画布',
        workspaceRevision: state.workspaceRevision,
        gateMode: state.authoritativeGateMode,
        workspace: state.activeWorkspace,
      });
      return;
    }
    const nextRev = schedulePersistWorkspace(
      setGateModeOnAst(hostCompiled.workspace, 'review_first'),
    );
    const committedAst = state.activeWorkspace;
    broadcastSse('workspace_updated', {
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: hostCompiled.compiled,
      source: 'http_api',
      actionSummaryZh: lockSeed
        ? `已从画廊恢复「${entry.titleZh}」并锁定 Seed #${entry.seed}（未自动出图）`
        : `已从画廊恢复「${entry.titleZh}」积木配方（未自动出图）`,
    });
    sendJson(res, 200, {
      ok: true,
      entry,
      lockSeed,
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: hostCompiled.compiled,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/gallery/send-to-input`) {
    const body = await readJsonBody(req);
    const entryId = typeof body.entryId === 'string' ? body.entryId : '';
    const rawTarget = typeof body.target === 'string' ? body.target.trim() : '';
    if (rawTarget !== 'img2img' && rawTarget !== 'controlnet' && rawTarget !== 'inpaint') {
      sendJson(res, 400, {
        ok: false,
        code: 'E_GALLERY_INVALID_INPUT',
        error: 'target 必须为 img2img、controlnet 或 inpaint。',
      });
      return;
    }
    const imageIndex =
      typeof body.imageIndex === 'number' && Number.isFinite(body.imageIndex)
        ? body.imageIndex
        : 0;
    const revBeforeSend = state.workspaceRevision;
    const epochBeforeSend = state.gateModeEpoch;
    const baseWorkspace = isScratchWorkspaceCandidate(body.workspace)
      ? body.workspace
      : state.activeWorkspace;
    const sent = await runtime.galleryLibrary.sendEntryToWorkspaceInput({
      entryId,
      imageIndex,
      target: rawTarget,
      currentWorkspace: baseWorkspace,
      inputDir: runtime.processManager.activeInputDir,
      frozenInputDir: runtime.processManager.activeFrozenInputDir,
    });
    const hostCompiled = await compileWorkspaceOnHost(sent.workspace, {
      route: 'gallery_send_to_input',
    });
    if (state.workspaceRevision !== revBeforeSend || state.gateModeEpoch !== epochBeforeSend) {
      sendJson(res, 409, {
        ok: false,
        code: 'E_WORKSPACE_STALE_REVISION',
        error: '送入输入积木期间工作区或门禁已更新，已拒绝旧画布覆盖',
        workspaceRevision: state.workspaceRevision,
        gateMode: state.authoritativeGateMode,
        workspace: state.activeWorkspace,
      });
      return;
    }
    const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
    const committedAst = state.activeWorkspace;
    broadcastSse('workspace_updated', {
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: hostCompiled.compiled,
      source: 'http_api',
      changedBlockIds: [sent.mountedBlockId],
      actionSummaryZh: `已将画廊作品「${sent.entry.titleZh}」送入 ${rawTarget} 积木（未自动出图）`,
    });
    sendJson(res, 200, {
      ok: true,
      entryId: sent.entry.entryId,
      target: rawTarget,
      relativePath: sent.relativePath,
      viewUrl: sent.viewUrl,
      frozenRelPath: sent.frozenRelPath,
      maskAreaKnown: sent.maskAreaKnown,
      maskAreaRatio: sent.maskAreaRatio,
      mountedBlockId: sent.mountedBlockId,
      removedBlockIds: sent.removedBlockIds,
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: hostCompiled.compiled,
    });
    return;
  }

  if (method === 'POST' && pathname === API_PREFIX + '/api/workspace/director') {
    const body=await readJsonBody(req);
    try {
      sendJson(res,200,await applyDirector(body,undefined,true));
    } catch (error) {
      sendJson(res,error instanceof StaleDirectorEdit?409:400,{ok:false,error:String(error)});
    }
    return;
  }
  if (method === 'POST' && pathname === `${API_PREFIX}/api/workspace/compile`) {
    const body = await readJsonBody(req);
    const targetWorkspace = isScratchWorkspaceCandidate(body.workspace)
      ? body.workspace
      : state.activeWorkspace;
    const seedOverride =
      typeof body.seedOverride === 'number' && Number.isFinite(body.seedOverride)
        ? body.seedOverride
        : undefined;
    const hostCompiled = await compileWorkspaceOnHost(targetWorkspace, {
      ...(seedOverride !== undefined ? { seedOverride } : {}),
    });
    sendJson(res, 200, {
      ok: true,
      workspace: hostCompiled.workspace,
      compiled: hostCompiled.compiled,
    });
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/api/models`) {
    const backendWarm =
      runtime.processManager.state === 'ready_idle' ||
      runtime.processManager.state === 'executing';
    const isSim = settings.simulatorMode === 'rx9070xt_twin';
    const layout = isSim
      ? null
      : resolveDistroLayout({
          comfyInstallDir: settings.comfyInstallDir,
          comfySharedDir: settings.comfySharedDir,
          pythonExecPath: settings.pythonExecPath,
          ...(runtimeDeps?.dshHome ? { dshHome: runtimeDeps.dshHome } : {}),
        });
    const resolvedShared = runtime.queueScheduler.resolveEffectiveSharedDirSync();
    const catalog = await runtime.comfyClient.discoverModels(resolvedShared, {
      queryObjectInfo: backendWarm,
      ...(layout
        ? {
            comfyCodeDir: layout.comfyCodeDir,
            extraModelPaths: layout.extraModelPaths,
          }
        : {}),
    });
    sendJson(res, 200, { ok: true, catalog });
    return;
  }

  sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
}
