import { importCsrecipeJson } from '../compiler/csrecipe-codec.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  canApplySanitizedWorkflow,
  compileWorkspaceAst,
  inspectAndSanitizeWildWorkflow,
  WorkflowInspectError,
} from '../compiler/index.js';
import type { ModelArch, ScratchWorkspaceAst, SseEventType } from '../shared/index.js';
import { assertSafeGgufFilename, verifyGgufFileWithinRealRoot } from './gguf-security.js';
import { mountLoraIntoWorkspace } from './lora-hub.js';
import {
  analyzePngMaskAreaRatio,
  measureInputImageFileInInputDir,
  measureMaskFileInInputDir,
} from './mask-inspector.js';
import {
  isPathInsideRoot,
  MAX_WORKFLOW_IMPORT_BYTES,
  PathBoundaryViolationError,
  readFileWithinRealRoot,
  SAFE_IMAGE_RESPONSE_HEADERS,
  sniffSafeRasterImage,
  writeFileAtomicallyWithinRealRoot,
} from './network-security.js';
import { evaluateLocalHardwareRiskPrecheck, type LocalDroppedImageInput } from './trainer-hub.js';
import {
  API_PREFIX,
  type ResolvedHostSettings,
  type HostRuntimeDeps,
  type HostRuntimeInstance,
} from './host-settings.js';
import {
  ALLOWED_MEDIA_EXTENSIONS,
  ALLOWED_MEDIA_TYPES,
  sendJson,
  readJsonBody,
  hydrateWorkspaceForInstalledKreaWeights,
} from './http-helpers.js';

import {
  readWorkflowPublicReview,
  readWorkflowReviewAction,
  workflowSourceCanApply,
  WORKFLOW_REVIEW_APPLY_BLOCKED_ZH,
  WORKFLOW_REVIEW_ERROR_ZH,
} from './workflow-review-actions.js';

import { getCurrentSketchState, isLocalSketchRequest } from './mount/live-sketch-host.js';

const isEphemeralSketchName = (filename: string): boolean => /^sketch-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/i.test(filename);

interface AssetRouteContext {
  readonly runtime: HostRuntimeInstance;
  readonly runtimeDeps?: HostRuntimeDeps;
  readonly settings: ResolvedHostSettings;
  readonly activeWorkspace: ScratchWorkspaceAst;
  readonly workspaceRevision: number;
  schedulePersistWorkspace(ws: ScratchWorkspaceAst): number;
  broadcastSse(type: SseEventType, payload: unknown): void;
  forceReview(): void;
}

export async function handleAssetRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  urlObj: URL,
  ctx: AssetRouteContext,
): Promise<void> {
  const { runtime, runtimeDeps, settings, schedulePersistWorkspace, broadcastSse } = ctx;
  const pathname = urlObj.pathname;
  const params=urlObj.searchParams;
  if(method==='GET' && pathname===API_PREFIX+'/api/lora/local-inspect'){
    const a=params.get('arch');
    const arch=a==='krea2'||a==='flux'||a==='illustrious'||a==='universal'?a:inferWorkspaceChainArch(ctx.activeWorkspace);
    sendJson(res,200,{ok:true,localInspectItems:await runtime.loraHub.inspectLocal(arch,params.get('q')??'',params.get('filename')??'')});
    return;
  }
  if(method==='GET' && pathname===API_PREFIX+'/api/media/view' && params.get('type')==='lora_preview'){
    const image=await runtime.loraHub.localPreview(params.get('filename')??'');
    if(!image) return sendJson(res,404,{ok:false});
    res.setHeader('Content-Type',image.mime);
    res.setHeader('X-Content-Type-Options','nosniff');
    res.end(image.bytes);
    return;
  }
  if(method==='POST' && pathname===API_PREFIX+'/api/train/export-colab-bundle'){
    const body=await readJsonBody(req);
    sendJson(res,200,{ok:true,...await runtime.trainerHub.exportColabBundle(String(body.sessionId??''))});
    return;
  }
  if (method === 'GET' && pathname === `${API_PREFIX}/api/lora/probe`) {
    const domesticOnly = urlObj.searchParams.get('domesticOnly') === 'true';
    const proxyProbe = await runtime.loraHub.probeConnectivity({ domesticOnly });
    sendJson(res, 200, { ok: true, proxyProbe });
    return;
  }

  if (method === 'GET' && pathname === API_PREFIX + '/api/lora/trending') {
    const q = urlObj.searchParams;
    const arch = q.get('arch');
    const category = q.get('category');
    const feed = await runtime.loraHub.getTrendingFeed({
      arch: arch === 'flux' || arch === 'krea2' || arch === 'illustrious' ? arch : 'universal',
      category: category === 'character' || category === 'style' ? category : 'all',
      domesticOnly: q.get('domesticOnly') === 'true', forceRefresh: q.get('refresh') === 'true',
    });
    sendJson(res, 200, { ok: true, ...feed });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/lora/search`) {
    const body = await readJsonBody(req);
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const arch: ModelArch =
      body.arch === 'flux' || body.arch === 'krea2' || body.arch === 'illustrious' ? body.arch : 'universal';
    const domesticOnly = body.domesticOnly === true;
    const limitPerSource =
      typeof body.limitPerSource === 'number' && Number.isFinite(body.limitPerSource)
        ? body.limitPerSource
        : undefined;

    const result = await runtime.loraHub.search({
      query,
      arch,
      domesticOnly,
      origin: 'ui',
      ...(limitPerSource !== undefined ? { limitPerSource } : {}),
    });
    broadcastSse('lora_candidates', result);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/lora/download`) {
    const body = await readJsonBody(req);
    const candidateId = typeof body.candidateId === 'string' ? body.candidateId.trim() : '';
    const confirmationToken =
      typeof body.confirmationToken === 'string' ? body.confirmationToken.trim() : '';
    const userConfirmed = body.userConfirmed === true;
    const mountToCanvas = body.mountToCanvas !== false;
    const strengthModel =
      typeof body.strengthModel === 'number' && Number.isFinite(body.strengthModel)
        ? body.strengthModel
        : undefined;
    const strengthClip =
      typeof body.strengthClip === 'number' && Number.isFinite(body.strengthClip)
        ? body.strengthClip
        : undefined;

    if (!candidateId) {
      sendJson(res, 400, { ok: false, error: 'candidateId is required' });
      return;
    }

    const downloaded = await runtime.loraHub.downloadConfirmedCandidate({
      candidateId,
      confirmationToken,
      userConfirmed,
      mountToCanvas,
      ...(strengthModel !== undefined ? { strengthModel } : {}),
      ...(strengthClip !== undefined ? { strengthClip } : {}),
    });

    let mountedToCanvas = false;
    let mountedBlockId: string | undefined;
    let mountRejectedReasonZh: string | undefined;
    let updatedWorkspace: ScratchWorkspaceAst | undefined;
    let updatedCompiled: ReturnType<typeof compileWorkspaceAst> | undefined;

    if (mountToCanvas) {
      const mounted = mountLoraIntoWorkspace(ctx.activeWorkspace, {
        loraName: downloaded.relativeLoraPath,
        arch: downloaded.candidate.arch,
        triggerWords: downloaded.candidate.triggerWords,
        ...(strengthModel !== undefined ? { strengthModel } : {}),
        ...(strengthClip !== undefined ? { strengthClip } : {}),
      });
      if (mounted.mounted) {
        const nextRev = schedulePersistWorkspace(mounted.workspace);
        const committedAst = ctx.activeWorkspace;
        mountedToCanvas = true;
        mountedBlockId = mounted.blockId;
        updatedWorkspace = committedAst;
        updatedCompiled = mounted.compiled;
        broadcastSse('workspace_updated', {
          workspace: committedAst,
          workspaceRevision: nextRev,
          gateMode: committedAst.gateMode,
          compiled: updatedCompiled,
          source: 'http_api',
          changedBlockIds: [mounted.blockId],
          actionSummaryZh: `已下载并回挂 LoRA「${downloaded.candidate.title}」`,
        });
      } else {
        mountRejectedReasonZh = mounted.reasonZh;
      }
    }

    const { candidate: _candidate, ...publicDownload } = downloaded;
    sendJson(res, 200, {
      ...publicDownload,
      mountedToCanvas,
      ...(mountedBlockId ? { mountedBlockId } : {}),
      ...(mountRejectedReasonZh ? { mountRejectedReasonZh } : {}),
      ...(updatedWorkspace ? { workspace: updatedWorkspace, workspaceRevision: ctx.workspaceRevision } : {}),
      ...(updatedCompiled ? { compiled: updatedCompiled } : {}),
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/lora/mount`) {
    const body = await readJsonBody(req);
    const loraName = typeof body.loraName === 'string' ? body.loraName.trim() : '';
    const arch: ModelArch =
      body.arch === 'flux' || body.arch === 'krea2' || body.arch === 'illustrious' ? body.arch : 'universal';
    const triggerWords = Array.isArray(body.triggerWords)
      ? body.triggerWords.filter((item): item is string => typeof item === 'string')
      : [];
    const strengthModel =
      typeof body.strengthModel === 'number' && Number.isFinite(body.strengthModel)
        ? body.strengthModel
        : undefined;

    const mounted = mountLoraIntoWorkspace(ctx.activeWorkspace, {
      loraName,
      arch,
      triggerWords,
      ...(strengthModel !== undefined ? { strengthModel } : {}),
    });
    if (!mounted.mounted) {
      sendJson(res, 422, { ok: false, error: mounted.reasonZh });
      return;
    }
    const nextRev = schedulePersistWorkspace(mounted.workspace);
    const committedAst = ctx.activeWorkspace;
    broadcastSse('workspace_updated', {
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: mounted.compiled,
      source: 'http_api',
      changedBlockIds: [mounted.blockId],
      actionSummaryZh: `已挂载本地 LoRA「${loraName}」`,
    });
    sendJson(res, 200, {
      ok: true,
      blockId: mounted.blockId,
      workspace: committedAst,
      workspaceRevision: nextRev,
      compiled: mounted.compiled,
    });
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/api/lora/cover`) {
    const candidateId = urlObj.searchParams.get('candidateId')?.trim() ?? '';
    if (!candidateId) {
      sendJson(res, 400, { ok: false, error: 'candidateId is required' });
      return;
    }
    const cover = await runtime.loraHub.fetchCandidateCover(candidateId);
    if (!cover) {
      sendJson(res, 404, { ok: false, error: 'LoRA cover image unavailable' });
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', cover.contentType);
    res.setHeader('content-length', String(cover.bytes.length));
    res.setHeader('cache-control', 'private, max-age=300');
    for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) {
      res.setHeader(k, v);
    }
    res.end(cover.bytes);
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/api/training/state`) {
    const requestedSessionId = urlObj.searchParams.get('sessionId')?.trim();
    const session = requestedSessionId
      ? runtime.trainerHub.getSession(requestedSessionId)
      : runtime.trainerHub.getActiveSession();
    sendJson(res, 200, {
      ok: true,
      session,
      localRiskBaseline: {
        krea2: evaluateLocalHardwareRiskPrecheck({ baseArch: 'krea2', loraRank: 16 }),
        illustrious: evaluateLocalHardwareRiskPrecheck({
          baseArch: 'illustrious',
          loraRank: 16,
        }),
      },
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/training/session`) {
    const body = await readJsonBody(req);
    const session = runtime.trainerHub.createOrUpdateSession({
      ...(typeof body.sessionId === 'string' && body.sessionId.trim()
        ? { sessionId: body.sessionId.trim() }
        : {}),
      ...(typeof body.title === 'string' ? { title: body.title } : {}),
      ...(body.baseArch === 'flux' || body.baseArch === 'krea2' || body.baseArch === 'illustrious'
        ? { baseArch: body.baseArch }
        : {}),
      ...(typeof body.triggerWord === 'string' ? { triggerWord: body.triggerWord } : {}),
      ...(typeof body.loraSlug === 'string' ? { loraSlug: body.loraSlug } : {}),
      ...(body.targetMode === 'cloud_ai_toolkit' ||
      body.targetMode === 'local_rocm_reserved'
        ? { targetMode: body.targetMode }
        : {}),
      ...(body.cloudProviderId === 'runpod' ||
      body.cloudProviderId === 'autodl' ||
      body.cloudProviderId === 'modal' ||
      body.cloudProviderId === 'custom_worker'
        ? { cloudProviderId: body.cloudProviderId }
        : {}),
      ...(typeof body.customWorkerUrl === 'string'
        ? { customWorkerUrl: body.customWorkerUrl }
        : {}),
      ...(typeof body.steps === 'number' && Number.isFinite(body.steps)
        ? { steps: body.steps }
        : {}),
      ...(typeof body.loraRank === 'number' && Number.isFinite(body.loraRank)
        ? { loraRank: body.loraRank }
        : {}),
      ...(typeof body.learningRate === 'number' && Number.isFinite(body.learningRate)
        ? { learningRate: body.learningRate }
        : {}),
      origin: 'ui',
    });
    sendJson(res, 200, { ok: true, session });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/training/dataset/import`) {
    const body = await readJsonBody(req, 16 * 1024 * 1024);
    const mode =
      body.mode === 'local_drop' ||
      body.mode === 'local_folder' ||
      body.mode === 'ai_web_ref' ||
      body.mode === 'local_synth_multiview'
        ? body.mode
        : null;
    if (!mode) {
      sendJson(res, 400, { ok: false, error: 'Unsupported dataset import mode' });
      return;
    }
    const files: LocalDroppedImageInput[] | undefined = Array.isArray(body.files)
      ? body.files
          .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
          .map((item) => ({
            filename: typeof item.filename === 'string' ? item.filename : 'image.png',
            ...(typeof item.dataUrl === 'string' ? { dataUrl: item.dataUrl } : {}),
            ...(typeof item.base64 === 'string' ? { base64: item.base64 } : {}),
            ...(typeof item.caption === 'string' ? { caption: item.caption } : {}),
          }))
      : undefined;

    const result = await runtime.trainerHub.importDatasetImages({
      ...(typeof body.sessionId === 'string' && body.sessionId.trim()
        ? { sessionId: body.sessionId.trim() }
        : {}),
      mode,
      ...(files ? { files } : {}),
      ...(typeof body.folderPath === 'string' ? { folderPath: body.folderPath } : {}),
      ...(typeof body.query === 'string' ? { query: body.query } : {}),
      ...(typeof body.count === 'number' && Number.isFinite(body.count)
        ? { count: body.count }
        : {}),
    });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/training/dataset/curate`) {
    const body = await readJsonBody(req);
    const action =
      body.action === 'toggle_include' ||
      body.action === 'update_caption' ||
      body.action === 'remove_image' ||
      body.action === 'include_all' ||
      body.action === 'batch_sync_trigger'
        ? body.action
        : null;
    if (!action) {
      sendJson(res, 400, { ok: false, error: 'Unsupported curation action' });
      return;
    }
    const session = await runtime.trainerHub.curateDataset({
      ...(typeof body.sessionId === 'string' && body.sessionId.trim()
        ? { sessionId: body.sessionId.trim() }
        : {}),
      action,
      ...(typeof body.imageId === 'string' ? { imageId: body.imageId } : {}),
      ...(typeof body.included === 'boolean' ? { included: body.included } : {}),
      ...(typeof body.caption === 'string' ? { caption: body.caption } : {}),
      ...(typeof body.captionVerified === 'boolean'
        ? { captionVerified: body.captionVerified }
        : {}),
    });
    sendJson(res, 200, { ok: true, session });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/training/dataset/confirm`) {
    const body = await readJsonBody(req);
    const session = await runtime.trainerHub.confirmDatasetGrid(
      typeof body.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim()
        : undefined,
    );
    sendJson(res, 200, { ok: true, session });
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/api/training/image`) {
    const sessionId = urlObj.searchParams.get('sessionId')?.trim() ?? '';
    const imageId = urlObj.searchParams.get('imageId')?.trim() ?? '';
    if (!sessionId || !imageId) {
      sendJson(res, 400, { ok: false, error: 'sessionId and imageId are required' });
      return;
    }
    const image = await runtime.trainerHub.readStagedImage(sessionId, imageId);
    if (!image) {
      sendJson(res, 404, { ok: false, error: 'Training dataset image not found' });
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', image.contentType);
    res.setHeader('content-length', String(image.bytes.length));
    res.setHeader('cache-control', 'private, max-age=120');
    for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) {
      res.setHeader(k, v);
    }
    res.end(image.bytes);
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/training/approve`) {
    const body = await readJsonBody(req);
    const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : '';
    const confirmationToken =
      typeof body.confirmationToken === 'string' ? body.confirmationToken.trim() : '';
    const session = await runtime.trainerHub.approveAndStartTraining({
      ...(typeof body.sessionId === 'string' && body.sessionId.trim()
        ? { sessionId: body.sessionId.trim() }
        : {}),
      ticketId,
      confirmationToken,
      userApproved: body.userApproved === true,
      acknowledgedLocalRisk: body.acknowledgedLocalRisk === true,
      workspaceGateMode: ctx.activeWorkspace.gateMode,
    });
    sendJson(res, 200, { ok: true, session });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/training/cancel`) {
    const body = await readJsonBody(req);
    const session = await runtime.trainerHub.cancelTraining(
      typeof body.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim()
        : undefined,
    );
    if (session.status === 'cancelling' && session.errorZh) {
      sendJson(res, 502, {
        ok: false,
        code: 'REMOTE_CANCEL_FAILED',
        error: session.errorZh,
        session,
      });
      return;
    }
    if (session.status === 'cancelling') {
      sendJson(res, 202, { ok: true, session });
      return;
    }
    sendJson(res, 200, { ok: true, session });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/training/verify-canvas`) {
    const body = await readJsonBody(req);
    const strengthModel =
      typeof body.strengthModel === 'number' && Number.isFinite(body.strengthModel)
        ? body.strengthModel
        : undefined;
    const built = runtime.trainerHub.buildVerificationCanvasForSession({
      ...(typeof body.sessionId === 'string' && body.sessionId.trim()
        ? { sessionId: body.sessionId.trim() }
        : {}),
      currentGateMode: ctx.activeWorkspace.gateMode,
      ...(strengthModel !== undefined ? { strengthModel } : {}),
    });
    const nextRev = schedulePersistWorkspace(built.workspace);
    const committedAst = ctx.activeWorkspace;
    broadcastSse('workspace_updated', {
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: built.compiled,
      source: 'http_api',
      changedBlockIds: [built.mountedBlockId, built.promptBlockId].filter(Boolean),
      actionSummaryZh: built.summaryZh,
    });
    sendJson(res, 200, {
      ok: true,
      sessionId: built.session.sessionId,
      session: built.session,
      relativeLoraPath: built.relativeLoraPath,
      triggerWord: built.triggerWord,
      baseArch: built.baseArch,
      mountedBlockId: built.mountedBlockId,
      promptBlockId: built.promptBlockId,
      workspace: committedAst,
      workspaceRevision: nextRev,
      compiled: built.compiled,
      summaryZh: built.summaryZh,
    });
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/api/media/resolve-path`) {
    const filename = urlObj.searchParams.get('filename') ?? '';
    const subfolder = urlObj.searchParams.get('subfolder') ?? '';
    const type = (urlObj.searchParams.get('type') ?? 'output').trim().toLowerCase();
    if (
      !filename ||
      filename.includes('..') ||
      filename.includes('/') ||
      filename.includes('\\') ||
      filename.includes('\0') ||
      subfolder.includes('..') ||
      subfolder.includes('\0') ||
      !ALLOWED_MEDIA_TYPES.has(type)
    ) {
      sendJson(res, 400, { ok: false, error: 'Invalid media parameters' });
      return;
    }
    const ext = path.extname(filename).toLowerCase();
    if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
      sendJson(res, 403, {
        ok: false,
        error: `Unsupported media file format (${ext || 'none'}); only raster images are allowed`,
      });
      return;
    }
    if (type === 'temp' && isEphemeralSketchName(filename)) {
      sendJson(res, 404, { ok: false, error: 'Temporary preview has no exported path' });
      return;
    }
    if (type === 'gallery') {
      if (subfolder.trim().length > 0) {
        sendJson(res, 400, { ok: false, error: 'Gallery media does not accept subfolder paths' });
        return;
      }
      const galleryMedia = await runtime.galleryLibrary.readGalleryAsset(filename);
      if (!galleryMedia) {
        sendJson(res, 404, { ok: false, error: 'Gallery image not found' });
        return;
      }
      sendJson(res, 200, { ok: true, imagePath: galleryMedia.realPath });
      return;
    }
    const baseDir =
      type === 'input'
        ? path.resolve(runtime.processManager.activeInputDir)
        : path.resolve(runtime.processManager.activeOutputDir);
    const candidatePath = path.resolve(baseDir, subfolder, filename);
    let localMedia: { readonly bytes: Buffer; readonly realPath: string } | null = null;
    try {
      localMedia = await readFileWithinRealRoot(baseDir, candidatePath);
    } catch (err) {
      if (err instanceof PathBoundaryViolationError) {
        sendJson(res, 403, { ok: false, error: err.message });
        return;
      }
      throw err;
    }
    if (!localMedia) {
      sendJson(res, 404, { ok: false, error: 'Media file not found' });
      return;
    }
    if (!sniffSafeRasterImage(localMedia.bytes)) {
      sendJson(res, 415, {
        ok: false,
        error: 'Output file failed raster image magic-byte validation',
      });
      return;
    }
    sendJson(res, 200, { ok: true, imagePath: localMedia.realPath });
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/api/media/view`) {
    const filename = urlObj.searchParams.get('filename') ?? '';
    const subfolder = urlObj.searchParams.get('subfolder') ?? '';
    const type = (urlObj.searchParams.get('type') ?? 'output').trim().toLowerCase();
    if (
      !filename ||
      filename.includes('..') ||
      filename.includes('/') ||
      filename.includes('\\') ||
      filename.includes('\0') ||
      subfolder.includes('..') ||
      subfolder.includes('\0') ||
      !ALLOWED_MEDIA_TYPES.has(type)
    ) {
      sendJson(res, 400, { ok: false, error: 'Invalid media parameters' });
      return;
    }

    const ext = path.extname(filename).toLowerCase();
    if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
      sendJson(res, 403, {
        ok: false,
        error: `Unsupported media file format (${ext || 'none'}); only raster images are allowed`,
      });
      return;
    }

    if (type === 'temp' && isEphemeralSketchName(filename)) {
      const ref = isLocalSketchRequest(req) ? getCurrentSketchState(runtime)?.resultRef : undefined;
      const query = new URLSearchParams(ref?.split('?')[1]);
      if (!ref || query.get('type') !== 'temp' || query.get('filename') !== filename ||
          (query.get('subfolder') ?? '') !== subfolder || subfolder !== '') {
        sendJson(res, 404, { ok: false, error: 'Temporary preview not found' });
        return;
      }
      try {
        const fetched = await runtime.comfyClient.fetchOutputImage({ filename, subfolder, type });
        const sniffed = sniffSafeRasterImage(fetched.bytes);
        if (sniffed?.mime !== 'image/png' || getCurrentSketchState(runtime)?.resultRef !== ref) {
          sendJson(res, 404, { ok: false, error: 'Temporary preview not found' });
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'image/png');
        res.setHeader('content-length', fetched.bytes.length);
        res.setHeader('cache-control', 'no-store');
        for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) res.setHeader(k, v);
        res.end(fetched.bytes);
      } catch {
        sendJson(res, 404, { ok: false, error: 'Temporary preview not found' });
      }
      return;
    }
    if (type === 'gallery') {
      if (subfolder.trim().length > 0) {
        sendJson(res, 400, { ok: false, error: 'Gallery media does not accept subfolder paths' });
        return;
      }
      const galleryMedia = await runtime.galleryLibrary.readGalleryAsset(filename);
      if (!galleryMedia) {
        sendJson(res, 404, { ok: false, error: 'Gallery image not found' });
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', galleryMedia.mime);
      res.setHeader('content-length', String(galleryMedia.bytes.length));
      res.setHeader('cache-control', 'no-store');
      for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) {
        res.setHeader(k, v);
      }
      res.end(galleryMedia.bytes);
      return;
    }

    const baseDir =
      type === 'input'
        ? path.resolve(runtime.processManager.activeInputDir)
        : path.resolve(runtime.processManager.activeOutputDir);
    const candidatePath = path.resolve(baseDir, subfolder, filename);

    // R1-05: Canonical `realpath` boundary verification (defeats Windows junctions & symlinks!)
    let localMedia: { readonly bytes: Buffer; readonly realPath: string } | null = null;
    try {
      localMedia = await readFileWithinRealRoot(baseDir, candidatePath);
    } catch (err) {
      if (err instanceof PathBoundaryViolationError) {
        sendJson(res, 403, { ok: false, error: err.message });
        return;
      }
      throw err;
    }

    if (localMedia) {
      const sniffed = sniffSafeRasterImage(localMedia.bytes);
      if (!sniffed) {
        sendJson(res, 415, {
          ok: false,
          error: 'Output file failed raster image magic-byte validation',
        });
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', sniffed.mime);
      res.setHeader('content-length', String(localMedia.bytes.length));
      res.setHeader('cache-control', 'no-store');
      for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) {
        res.setHeader(k, v);
      }
      res.end(localMedia.bytes);
      return;
    }

    if (
      runtime.processManager.state === 'ready_idle' ||
      runtime.processManager.state === 'executing'
    ) {
      try {
        const fetched = await runtime.comfyClient.fetchOutputImage({
          filename,
          subfolder,
          type,
        });
        const sniffed = sniffSafeRasterImage(fetched.bytes);
        if (!sniffed) {
          sendJson(res, 415, {
            ok: false,
            error: 'ComfyUI media response failed raster image magic-byte validation',
          });
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', sniffed.mime);
        res.setHeader('content-length', String(fetched.bytes.length));
        res.setHeader('cache-control', 'no-store');
        for (const [k, v] of Object.entries(SAFE_IMAGE_RESPONSE_HEADERS)) {
          res.setHeader(k, v);
        }
        res.end(fetched.bytes);
        return;
      } catch {
        // fall through to 404
      }
    }

    sendJson(res, 404, { ok: false, error: 'Output image not found' });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/media/upload-input`) {
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    let rawBytes: Buffer;
    let requestedName = urlObj.searchParams.get('filename') ?? 'reference.png';

    if (contentType.includes('application/json')) {
      const body = await readJsonBody(req, 28 * 1024 * 1024);
      if (typeof body.filename === 'string' && body.filename.trim()) {
        requestedName = body.filename.trim();
      }
      const rawB64 =
        typeof body.dataBase64 === 'string'
          ? body.dataBase64.trim()
          : typeof body.dataUrl === 'string'
            ? body.dataUrl.replace(/^data:[^;]+;base64,/i, '').trim()
            : '';
      if (!rawB64) {
        sendJson(res, 400, { ok: false, error: 'dataBase64 or dataUrl is required' });
        return;
      }
      rawBytes = Buffer.from(rawB64, 'base64');
    } else {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > 20 * 1024 * 1024) {
          sendJson(res, 413, { ok: false, error: 'Input image exceeds 20MB limit' });
          return;
        }
        chunks.push(buf);
      }
      rawBytes = Buffer.concat(chunks);
    }

    if (rawBytes.length === 0 || rawBytes.length > 20 * 1024 * 1024) {
      sendJson(res, 413, { ok: false, error: 'Input image size must be between 1B and 20MB' });
      return;
    }

    const sniffed = sniffSafeRasterImage(rawBytes);
    if (!sniffed) {
      sendJson(res, 415, {
        ok: false,
        error:
          '安全拦截：仅允许上传合法完整的 PNG / JPEG / WebP / GIF / AVIF 位图文件（严禁 SVG、HTML 或脚本伪装文件）。',
      });
      return;
    }

    const extMap: Record<string, string> = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/webp': '.webp',
      'image/gif': '.gif',
      'image/avif': '.avif',
    };
    const canonicalExt = extMap[sniffed.mime] ?? '.png';
    const stemRaw = path
      .basename(requestedName, path.extname(requestedName))
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 36);
    const safeStem = stemRaw.length > 0 ? stemRaw : 'ref';
    const { createHash } = await import('node:crypto');
    const sha8 = createHash('sha256').update(rawBytes).digest('hex').slice(0, 10);
    const safeFilename = `${safeStem}_${sha8}${canonicalExt}`;

    const inputDir = path.resolve(runtime.processManager.activeInputDir);
    const trustedSharedRoot = path.dirname(inputDir);
    const destPath = path.join(inputDir, safeFilename);
    await writeFileAtomicallyWithinRealRoot({
      rootDir: trustedSharedRoot,
      targetPath: destPath,
      data: rawBytes,
    });

    const measured = await measureInputImageFileInInputDir(
      inputDir,
      safeFilename,
      runtime.processManager.activeFrozenInputDir,
    );

    // T015 §11.3: Synchronously inspect PNG alpha mask area ratio & bind frozen mask snapshot
    const pngMaskAnalysis =
      sniffed.mime === 'image/png' ? analyzePngMaskAreaRatio(rawBytes) : null;
    let maskFrozenPath: string | null = null;
    let maskFingerprint: string | null = null;
    if (pngMaskAnalysis?.maskAreaKnown && typeof pngMaskAnalysis.maskAreaRatio === 'number') {
      const measuredMask = await measureMaskFileInInputDir(
        inputDir,
        safeFilename,
        safeFilename,
        runtime.processManager.activeFrozenInputDir,
      );
      maskFrozenPath = measuredMask.frozenRelPath ?? null;
      maskFingerprint = measuredMask.fingerprint || null;
    }

    sendJson(res, 200, {
      ok: true,
      filename: safeFilename,
      relativePath: safeFilename,
      mime: sniffed.mime,
      width: sniffed.width,
      height: sniffed.height,
      sizeBytes: rawBytes.length,
      viewUrl: `comfy-scratch/api/media/view?type=input&filename=${encodeURIComponent(safeFilename)}`,
      frozenRelPath: measured.frozenRelPath ?? null,
      maskAreaKnown: pngMaskAnalysis?.maskAreaKnown ?? false,
      maskAreaRatio:
        pngMaskAnalysis?.maskAreaKnown && typeof pngMaskAnalysis.maskAreaRatio === 'number'
          ? pngMaskAnalysis.maskAreaRatio
          : null,
      maskFrozenPath,
      maskFingerprint,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/workflow/inspect`) {
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    let requestedName = urlObj.searchParams.get('filename') ?? 'imported-workflow.json';
    let applyToWorkspace = urlObj.searchParams.get('apply') === 'true';
    let includeDecompileReview = false;
    const requestedActions = urlObj.searchParams.getAll('action');
    let reviewAction = readWorkflowReviewAction(requestedActions[0]);
    if (requestedActions.length > 1 || (requestedActions.length === 1 && !reviewAction)) {
      sendJson(res, 400, { ok: false, error: 'Unsupported workflow review action' });
      return;
    }

    const installedCustomNodeIds = await runtime.customNodeManager
      .getEnabledNodeIds()
      .catch(() => []);

    const inflateZlibBytes = (compressed: Uint8Array, maxOutputBytes: number): Uint8Array =>
      inflateSync(Buffer.from(compressed), { maxOutputLength: maxOutputBytes });

    // R2-17: Shared workflow payload byte ceiling across ALL HTTP formats & Agent Tool,
    // while preserving the independent outer HTTP JSON envelope limit (30MB).
    const workflowByteCap = Math.max(
      1,
      runtimeDeps?.maxWorkflowImportBytes ?? MAX_WORKFLOW_IMPORT_BYTES,
    );
    const inspectWorkflowFn = runtimeDeps?.inspectWorkflow ?? inspectAndSanitizeWildWorkflow;
    const inspectInput = (input: Parameters<typeof inspectAndSanitizeWildWorkflow>[0]) => {
      try {
        return inspectWorkflowFn(input, {
          installedCustomNodeIds,
          inflateZlibBytes,
          decodeRecipe: importCsrecipeJson,
          ...(reviewAction || applyToWorkspace || includeDecompileReview ? { includeDecompileReview: true } : {}),
        });
      } catch (err) {
        if (!reviewAction) throw err;
        if (err instanceof WorkflowInspectError) {
          throw new WorkflowInspectError(err.code, err.httpStatus, WORKFLOW_REVIEW_ERROR_ZH);
        }
        throw new WorkflowInspectError('E_WORKFLOW_UNRECOGNIZED_SCHEMA', 422, WORKFLOW_REVIEW_ERROR_ZH);
      }
    };

    let report;
    if (contentType.includes('application/json')) {
      const body = await readJsonBody(req, 30 * 1024 * 1024).catch((err: unknown) => {
        if (!reviewAction) throw err;
        const status = typeof err === 'object' && err !== null && 'status' in err &&
          typeof err.status === 'number' ? err.status : 400;
        throw new WorkflowInspectError('E_WORKFLOW_INVALID_JSON', status, WORKFLOW_REVIEW_ERROR_ZH);
      });
      if ('action' in body) {
        const bodyAction = readWorkflowReviewAction(body.action);
        if (!bodyAction || (reviewAction && bodyAction !== reviewAction)) {
          sendJson(res, 400, { ok: false, error: 'Unsupported or conflicting workflow review action' });
          return;
        }
        reviewAction = bodyAction;
      }
      if (typeof body.filename === 'string' && body.filename.trim()) {
        requestedName = body.filename.trim();
      }
      if (body.applyToWorkspace === true) {
        applyToWorkspace = true;
      }
      includeDecompileReview = body.includeDecompileReview === true;
      if (reviewAction && applyToWorkspace) {
        sendJson(res, 400, { ok: false, error: 'Workflow review cannot apply to the workspace' });
        return;
      }

      const rawB64 =
        typeof body.dataBase64 === 'string' && body.dataBase64.trim()
          ? body.dataBase64.trim()
          : typeof body.dataUrl === 'string' && body.dataUrl.trim()
            ? body.dataUrl.replace(/^data:[^;]+;base64,/i, '').trim()
            : '';

      if (rawB64) {
        const compactB64 = rawB64.replace(/\s+/g, '');
        const maxB64Chars = Math.ceil((workflowByteCap + 3) / 3) * 4 + 4;
        if (compactB64.length > maxB64Chars) {
          sendJson(res, 413, {
            ok: false,
            error: `Workflow payload exceeds ${workflowByteCap} byte limit`,
          });
          return;
        }
        const rawBytes = Buffer.from(compactB64, 'base64');
        if (rawBytes.length === 0) {
          sendJson(res, 400, { ok: false, error: 'Decoded workflow payload is empty' });
          return;
        }
        if (rawBytes.length > workflowByteCap) {
          sendJson(res, 413, {
            ok: false,
            error: `Workflow payload exceeds ${workflowByteCap} byte limit (${rawBytes.length} bytes)`,
          });
          return;
        }
        report = inspectInput(
          { kind: 'bytes', bytes: rawBytes, filename: requestedName },
        );
      } else if (typeof body.jsonText === 'string' && body.jsonText.trim()) {
        const utf8Bytes = Buffer.byteLength(body.jsonText, 'utf8');
        if (utf8Bytes > workflowByteCap) {
          sendJson(res, 413, {
            ok: false,
            error: `Workflow jsonText exceeds ${workflowByteCap} byte limit (${utf8Bytes} UTF-8 bytes)`,
          });
          return;
        }
        report = inspectInput(
          { kind: 'json_text', jsonText: body.jsonText, filename: requestedName },
        );
      } else if (
        body.workflowJson !== null &&
        typeof body.workflowJson === 'object' &&
        !Array.isArray(body.workflowJson)
      ) {
        const serializedUtf8Bytes = Buffer.byteLength(
          JSON.stringify(body.workflowJson),
          'utf8',
        );
        if (serializedUtf8Bytes > workflowByteCap) {
          sendJson(res, 413, {
            ok: false,
            error: `Workflow workflowJson exceeds ${workflowByteCap} byte limit (${serializedUtf8Bytes} UTF-8 bytes)`,
          });
          return;
        }
        report = inspectInput(
          {
            kind: 'json_object',
            data: body.workflowJson as Record<string, unknown>,
            filename: requestedName,
          },
        );
      } else {
        sendJson(res, 400, {
          ok: false,
          error: 'Provide dataBase64, dataUrl, jsonText, or workflowJson to inspect',
        });
        return;
      }
    } else {
      if (reviewAction && applyToWorkspace) {
        sendJson(res, 400, { ok: false, error: 'Workflow review cannot apply to the workspace' });
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > workflowByteCap) {
          sendJson(res, 413, {
            ok: false,
            error: `Workflow payload exceeds ${workflowByteCap} byte limit`,
          });
          return;
        }
        chunks.push(buf);
      }
      const rawBytes = Buffer.concat(chunks);
      if (rawBytes.length === 0) {
        sendJson(res, 400, { ok: false, error: 'Workflow binary payload is empty' });
        return;
      }
      report = inspectInput({ kind: 'bytes', bytes: rawBytes, filename: requestedName });
    }

    if (reviewAction) {
      const review = readWorkflowPublicReview(report);
      if (!review) {
        sendJson(res, 422, { ok: false, error: WORKFLOW_REVIEW_ERROR_ZH });
        return;
      }
      sendJson(res, 200, { ok: true, action: reviewAction, appliedToWorkspace: false, review });
      return;
    }

    let compiled = null;
    if (applyToWorkspace) {
      if (!workflowSourceCanApply(report)) {
        sendJson(res, 422, {
          ok: false,
          code: 'E_WORKFLOW_SANITIZE_INCOMPLETE',
          error: WORKFLOW_REVIEW_APPLY_BLOCKED_ZH,
          appliedToWorkspace: false,
          report: null,
          review: readWorkflowPublicReview(report),
        });
        return;
      }
      const effShared = runtime.queueScheduler.resolveEffectiveSharedDirSync();
      const candidateWorkspace = hydrateWorkspaceForInstalledKreaWeights(
        { ...report.sanitizedWorkspace, gateMode: 'review_first' },
        effShared,
        settings.simulatorMode,
      );
      const candidateCompiled = compileWorkspaceAst(candidateWorkspace, {
        installedCustomNodeIds,
      });
      const applyDecision = canApplySanitizedWorkflow(report, candidateCompiled);
      if (!applyDecision.allowed) {
        sendJson(res, 422, {
          ok: false,
          code: 'E_WORKFLOW_SANITIZE_INCOMPLETE',
          error: applyDecision.reasonZh,
          appliedToWorkspace: false,
          report,
          compiled: candidateCompiled,
        });
        return;
      }
      ctx.forceReview();
      const nextRev = schedulePersistWorkspace(candidateWorkspace);
      const committedAst = ctx.activeWorkspace;
      compiled = candidateCompiled;
      broadcastSse('workspace_updated', {
        workspace: committedAst,
        workspaceRevision: nextRev,
        gateMode: committedAst.gateMode,
        compiled,
        source: 'http_api',
        actionSummaryZh: report.headlineZh,
      });
    }

    sendJson(res, 200, {
      ok: true,
      appliedToWorkspace: applyToWorkspace,
      report,
      ...(compiled
        ? { workspace: ctx.activeWorkspace, workspaceRevision: ctx.workspaceRevision, compiled }
        : {}),
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/models/verify-gguf`) {
    const body = await readJsonBody(req);
    const rawFilename = typeof body.filename === 'string' ? body.filename : '';
    const safeName = assertSafeGgufFilename(rawFilename, 'GGUF 模型名');
    const allowedSubfolders = new Set(['unet', 'diffusion_models', 'clip', 'text_encoders']);
    const reqSub = typeof body.subfolder === 'string' ? body.subfolder.trim() : '';
    const candidates =
      reqSub && allowedSubfolders.has(reqSub)
        ? [reqSub]
        : ['unet', 'diffusion_models', 'clip', 'text_encoders'];

    const sharedRoot = path.resolve(runtime.queueScheduler.resolveEffectiveSharedDirSync());
    const modelsRoot = path.join(sharedRoot, 'models');
    let verifiedMeta = null;
    let resolvedSubfolder: string | null = null;
    for (const sub of candidates) {
      const candidatePath = path.join(modelsRoot, sub, safeName);
      if (!isPathInsideRoot(sharedRoot, candidatePath)) {
        sendJson(res, 403, { ok: false, error: 'GGUF path boundary violation' });
        return;
      }
      const meta = await verifyGgufFileWithinRealRoot(sharedRoot, candidatePath);
      if (meta) {
        verifiedMeta = meta;
        resolvedSubfolder = sub;
        break;
      }
    }

    if (!verifiedMeta) {
      sendJson(res, 404, {
        ok: false,
        error: `未在 models/{unet,clip} 目录中找到 GGUF 文件：${safeName}`,
      });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      filename: safeName,
      subfolder: resolvedSubfolder,
      metadata: verifiedMeta,
    });
    return;
  }

  sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
}

import { inferWorkspaceChainArch } from '../shared/index.js';
