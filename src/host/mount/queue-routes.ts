import type { HostServices } from './host-services.js';
import { getLiveSketchHost, isLocalSketchRequest } from './live-sketch-host.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHardwareTierId } from '../../compiler/index.js';
import { EnvSecurityError } from '../env-security.js';
import { type QueueLane } from '../queue-scheduler.js';
import { API_PREFIX } from '../host-settings.js';
import {
  MAX_SSE_CLIENTS,
  sendJson,
  readJsonBody,
  isScratchWorkspaceCandidate,
  parseBatchSweepRequestBody,
  hydrateWorkspaceForInstalledKreaWeights,
} from '../http-helpers.js';

export async function serveQueueRoutes(
  session: HostServices, req: IncomingMessage, res: ServerResponse, method: string, urlObj: URL,
): Promise<void> {
  const { pathname } = urlObj;
  const { state } = session;
  const {
    settings,
    setGateModeOnAst,
    schedulePersistWorkspace,
    sseClients,
    sketchSseClients,
    recentAlertFrames,
    formatSseFrame,
    broadcastSse,
    runtime,
  } = state;
  const {
    compileWorkspaceOnHost,
    batchSweepManager,
    buildSnapshotPayload,
  } = session;

  if (method === 'GET' && pathname === `${API_PREFIX}/api/queue`) {
    sendJson(res, 200, {
      ok: true,
      backendState: runtime.processManager.state,
      belowNormalApplied: runtime.processManager.belowNormalApplied,
      queueDepth: runtime.queueScheduler.getQueueDepth(),
      idleQueueDepth: runtime.queueScheduler.getIdleQueueDepth(),
      jobs: runtime.queueScheduler.getJobsSnapshot(),
      recoveryOffers: runtime.queueScheduler.getRecoveryOffersSnapshot(),
      idleState: runtime.queueScheduler.getIdlePolicyState(),
      purgeCount: runtime.queueScheduler.getPurgeCount(),
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/queue/submit`) {
    if (state.envSwitchInProgress) {
      throw new EnvSecurityError(
        'E_ENV_BUSY_QUEUE',
        409,
        'ComfyUI 环境配置正在切换中，暂时拒绝新出图入队；请等待环境切换完成后再试。',
      );
    }
    const body = await readJsonBody(req);
    if (body.action === 'submit_sketch_frame') {
      getLiveSketchHost(state).offer(req, res, body);
      return;
    }
    const workspace = isScratchWorkspaceCandidate(body.workspace)
      ? body.workspace
      : state.activeWorkspace;
    const targetQueue: QueueLane = body.targetQueue === 'idle' ? 'idle' : 'normal';
    const seedOverride =
      typeof body.seedOverride === 'number' && Number.isFinite(body.seedOverride)
        ? body.seedOverride
        : undefined;
    const userApproved = body.userApproved === true;

    const keepCspackReview = () => state.storyboard?.requiresCspackReview(workspace.workspaceId) === true;
    const hostPrepared = await compileWorkspaceOnHost(keepCspackReview() ? setGateModeOnAst(workspace, 'review_first') : workspace, {
      ...(seedOverride !== undefined ? { seedOverride } : {}),
    });
    const result = runtime.queueScheduler.submitWorkspace({
      workspace: keepCspackReview() ? setGateModeOnAst(hostPrepared.workspace, 'review_first') : hostPrepared.workspace,
      targetQueue,
      userApproved,
      ...(seedOverride !== undefined ? { seedOverride } : {}),
      ...(hostPrepared.measuredMasks
        ? {
            measuredMasks: hostPrepared.measuredMasks,
            requireHostMaskMeasurement: true,
          }
        : {}),
      ...(hostPrepared.measuredInputImages
        ? {
            measuredInputImages: hostPrepared.measuredInputImages,
            requireHostMaskMeasurement: true,
          }
        : {}),
    });

    if (!result.accepted) {
      if (result.status === 'awaiting_user_approval') {
        sendJson(res, 202, { ok: true, ...result });
        return;
      }
      sendJson(res, 422, {
        ok: false,
        ...result,
        error: result.compiled.summaryZh,
      });
      return;
    }

    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/queue/retry-deadlock`) {
    const body = await readJsonBody(req);
    if (typeof body.jobId !== 'string' || !body.jobId.trim()) {
      sendJson(res, 400, { ok: false, error: 'jobId is required' });
      return;
    }
    const seed =
      typeof body.seed === 'number' && Number.isFinite(body.seed) ? body.seed : undefined;
    const tier = isHardwareTierId(body.tier) ? body.tier : undefined;
    const targetQueue: QueueLane | undefined =
      body.targetQueue === 'idle' || body.targetQueue === 'normal'
        ? body.targetQueue
        : undefined;
    const userApproved = body.userApproved === true;

    // R1-08: Obey current canvas gateMode; require explicit userApproved=true in review_first
    const result = runtime.queueScheduler.retryDeadlockedJob(body.jobId, {
      ...(seed !== undefined ? { seed } : {}),
      ...(tier !== undefined ? { tier } : {}),
      ...(targetQueue !== undefined ? { targetQueue } : {}),
      currentGateMode: state.activeWorkspace.gateMode,
      userApproved,
    });

    if (!result.accepted) {
      if (result.status === 'awaiting_user_approval') {
        sendJson(res, 202, { ok: true, ...result });
        return;
      }
      sendJson(res, 422, { ok: false, ...result });
      return;
    }
    broadcastSse('snapshot', buildSnapshotPayload());
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/queue/cancel`) {
    const body = await readJsonBody(req);
    if (typeof body.jobId !== 'string' || !body.jobId.trim()) {
      sendJson(res, 400, { ok: false, error: 'jobId is required' });
      return;
    }
    const job = await runtime.queueScheduler.cancelJob(body.jobId);
    if (!job) {
      sendJson(res, 404, { ok: false, error: `Job not found: ${body.jobId}` });
      return;
    }
    sendJson(res, 200, { ok: true, job });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/queue/free`) {
    if (runtime.queueScheduler.hasSketchBackendWork()) {
      sendJson(res, 409, { ok: false, error: '草图预览正在占用本机队列，暂不能手动释放。' });
      return;
    }
    const purge = await runtime.queueScheduler.purgeNow('manual');
    sendJson(res, 200, { ok: true, purge });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/queue/idle-config`) {
    const body = await readJsonBody(req);
    if (body.userReturned === true) {
      const idleState = runtime.queueScheduler.reportUserReturn();
      sendJson(res, 200, { ok: true, idleState });
      return;
    }
    const idleState = runtime.queueScheduler.updateIdlePolicy({
      ...(typeof body.awayModeEnabled === 'boolean'
        ? { awayModeEnabled: body.awayModeEnabled }
        : {}),
      ...(typeof body.autoIdleDetectionEnabled === 'boolean'
        ? { autoIdleDetectionEnabled: body.autoIdleDetectionEnabled }
        : {}),
      ...(typeof body.systemIdleThresholdMs === 'number' &&
      Number.isFinite(body.systemIdleThresholdMs)
        ? { systemIdleThresholdMs: body.systemIdleThresholdMs }
        : {}),
      ...(typeof body.pauseOnUserReturn === 'boolean'
        ? { pauseOnUserReturn: body.pauseOnUserReturn }
        : {}),
    });
    sendJson(res, 200, { ok: true, idleState });
    return;
  }

  /* ------------------------------------------------------------------ */
  /* T016: Serial Safe Seed N-Draw & X/Y Parameter Grid Studio Routes   */
  /* ------------------------------------------------------------------ */
  if (method === 'GET' && pathname === `${API_PREFIX}/api/sweep/status`) {
    sendJson(res, 200, {
      ok: true,
      sweep: batchSweepManager.getActiveSweep(),
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/sweep/preview`) {
    const body = await readJsonBody(req);
    const planReq = parseBatchSweepRequestBody(body);
    const targetWorkspace = planReq.workspace ?? state.activeWorkspace;
    const preview = await batchSweepManager.previewSweep(planReq, targetWorkspace);
    sendJson(res, 200, {
      ok: true,
      preview,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/sweep/start`) {
    const body = await readJsonBody(req);
    const sweepId =
      typeof body.sweepId === 'string' && body.sweepId.trim()
        ? body.sweepId.trim()
        : undefined;
    const userApproved = body.userApproved === true;
    const hasExplicitPlan = body.mode !== undefined;
    const planReq = hasExplicitPlan ? parseBatchSweepRequestBody(body) : undefined;

    const result = await batchSweepManager.startSweep({
      ...(planReq ? { request: planReq } : {}),
      ...(sweepId ? { sweepId } : {}),
      baseWorkspace: planReq?.workspace ?? state.activeWorkspace,
      userApproved,
      origin: 'ui',
    });

    if (!result.accepted) {
      if (result.status === 'draft_awaiting_approval') {
        sendJson(res, 202, {
          ok: true,
          status: result.status,
          sweep: result.sweep,
          preview: result.preview,
        });
        return;
      }
      sendJson(res, 422, {
        ok: false,
        status: result.status,
        preview: result.preview,
        error: result.errorZh,
      });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      status: result.status,
      sweep: result.sweep,
      preview: result.preview,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/sweep/cancel`) {
    const body = await readJsonBody(req);
    const sweepId =
      typeof body.sweepId === 'string' && body.sweepId.trim()
        ? body.sweepId.trim()
        : undefined;
    const sweep = await batchSweepManager.cancelSweep(sweepId);
    sendJson(res, 200, {
      ok: true,
      sweep,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/sweep/apply-cell`) {
    const body = await readJsonBody(req);
    const rawCellIdx = body.cellIndex;
    if (typeof rawCellIdx !== 'number' || !Number.isFinite(rawCellIdx) || rawCellIdx < 0) {
      sendJson(res, 400, {
        ok: false,
        error: 'cellIndex must be a non-negative integer',
      });
      return;
    }
    const sweepId =
      typeof body.sweepId === 'string' && body.sweepId.trim()
        ? body.sweepId.trim()
        : undefined;
    const applied = batchSweepManager.getCellWorkspaceForApply({
      cellIndex: Math.trunc(rawCellIdx),
      ...(sweepId ? { sweepId } : {}),
    });
    const effShared = runtime.queueScheduler.resolveEffectiveSharedDirSync();
    state.authoritativeGateMode = 'review_first';
    state.gateModeEpoch += 1;
    const revBeforeCell = state.workspaceRevision;
    const epochBeforeCell = state.gateModeEpoch;
    const candidateApplied = setGateModeOnAst(
      hydrateWorkspaceForInstalledKreaWeights(
        applied.workspace,
        effShared,
        settings.simulatorMode,
      ),
      'review_first',
    );
    const hostCompiled = await compileWorkspaceOnHost(candidateApplied, {
      route: 'batch_apply_cell',
    });
    if (state.workspaceRevision !== revBeforeCell || state.gateModeEpoch !== epochBeforeCell) {
      sendJson(res, 409, {
        ok: false,
        code: 'E_WORKSPACE_STALE_REVISION',
        error: '采纳批次单格期间工作区已被更新，已保留最新画布',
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
      awaitingUserApproval: true,
      actionSummaryZh: `已采纳批次第 ${applied.cell.cellIndex + 1} 格参数（Seed #${applied.cell.seed}）并保持「先审积木再跑」`,
    });
    sendJson(res, 200, {
      ok: true,
      sweepId: applied.sweepId,
      cellIndex: applied.cell.cellIndex,
      seed: applied.cell.seed,
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: hostCompiled.compiled,
    });
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/api/events`) {
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      sendJson(res, 429, { ok: false, error: 'SSE 连接数已达上限。' });
      return;
    }
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    res.statusCode = 200;
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-store, no-transform');
    res.setHeader('connection', 'keep-alive');
    res.setHeader('x-accel-buffering', 'no');
    res.flushHeaders?.();

    sseClients.add(res);
    const localSketchClient = isLocalSketchRequest(req);
    if (localSketchClient) sketchSseClients.add(res);
    const removeClient = () => { sseClients.delete(res); sketchSseClients.delete(res); };
    if (res.once) res.once('close', removeClient);
    else req.on('close', removeClient);
    const lastEventIdHeader = req.headers['last-event-id'];
    const lastSeq = Number.parseInt(
      Array.isArray(lastEventIdHeader) ? (lastEventIdHeader[0] ?? '') : (lastEventIdHeader ?? ''),
      10,
    );

    const { frame: snapshotFrame } = formatSseFrame('snapshot', buildSnapshotPayload());
    res.write(snapshotFrame);
    if (localSketchClient) {
      const sketch = getLiveSketchHost(state).snapshot();
      if (sketch) res.write(formatSseFrame('sketch_state', { state: sketch }).frame);
    }

    if (Number.isFinite(lastSeq) && lastSeq >= 0) {
      for (const entry of recentAlertFrames) {
        if (entry.seq > lastSeq) {
          res.write(entry.frame);
        }
      }
    }

    return;
  }

  sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
}
