import type { HostServices } from './host-services.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { compileWorkspaceAst } from '../../compiler/index.js';
import { isBootstrapModelPackId, isGpuArchitectureFamily, type BootstrapModelPackId } from '../../shared/index.js';
import { API_PREFIX, type RuntimeEnvOverrides } from '../host-settings.js';
import { sendJson, readJsonBody } from '../http-helpers.js';

export async function serveEnvironmentRoutes(
  session: HostServices, req: IncomingMessage, res: ServerResponse, method: string, urlObj: URL,
): Promise<void> {
  const { pathname } = urlObj;
  const { state } = session;
  const {
    schedulePersistWorkspace,
    broadcastSse,
    runtime,
  } = state;
  const {
    compileWorkspaceOnHost,
    buildHealthSnapshot,
  } = session;

  if (method === 'GET' && pathname === `${API_PREFIX}/api/env/inspect`) {
    const report = await runtime.inspectEnvironment();
    state.detectedGpuSnapshot = report.detectedGpu;
    state.cachedHasLocalDistro = report.discoveredDistrosCount > 0;
    const [discoveredDistros, { packs }] = await Promise.all([
      runtime.scanLocalDistros(),
      runtime.bootstrapProvisioner.getHydratedCatalog({
        targetAssetRoot: report.primaryAssetRoot,
      }),
    ]);
    sendJson(res, 200, {
      ok: true,
      report,
      discoveredDistros,
      curatedPacks: packs,
      bootstrapJob: runtime.bootstrapProvisioner.getActiveJob(),
      customNodes: report.installedCustomNodes ?? [],
      customNodeJob: runtime.customNodeManager.getActiveJob(),
      twinProfiles: runtime.getTwinProfiles(),
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/scan`) {
    const body = await readJsonBody(req);
    const customRootDir =
      typeof body.customRootDir === 'string' && body.customRootDir.trim()
        ? body.customRootDir.trim()
        : undefined;
    const candidates = await runtime.scanLocalDistros(customRootDir);
    state.cachedHasLocalDistro = candidates.length > 0;
    sendJson(res, 200, { ok: true, candidates });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/reverify-trust`) {
    const body = await readJsonBody(req);
    const releaseArchivePath =
      typeof body.releaseArchivePath === 'string' && body.releaseArchivePath.trim()
        ? body.releaseArchivePath.trim()
        : undefined;
    const fetchOfficialRelease = body.fetchOfficialRelease === true;
    const expectedReleaseSha256 =
      typeof body.expectedReleaseSha256 === 'string' && body.expectedReleaseSha256.trim()
        ? body.expectedReleaseSha256.trim()
        : undefined;
    const report = await runtime.reverifyLegacyTrustCredentials({
      ...(releaseArchivePath ? { releaseArchivePath } : {}),
      ...(fetchOfficialRelease ? { fetchOfficialRelease: true } : {}),
      ...(expectedReleaseSha256 ? { expectedReleaseSha256 } : {}),
    });
    if (report.migratedEntrypoints === 0 && report.skippedUnverifiedLegacyEntrypoints > 0) {
      sendJson(res, 403, {
        ok: false,
        code: 'E_ENV_UNTRUSTED_ENTRYPOINT',
        error:
          '未能通过受信发行材料核验并升级旧版凭据（缺少受信发行归档、归档摘要不受信任或本地代码目录内容已漂移），当前磁盘内容不能自行成为授权依据。',
        report,
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      upgraded: report.migratedEntrypoints > 0,
      report,
    });
    return;
  }

  if (method === 'POST' && state.settings.staticColdStartOnly && pathname.startsWith(API_PREFIX + '/api/env/enroll/')) {
    sendJson(res, 403, { ok: false, code: 'E_ENV_UNTRUSTED_ENTRYPOINT',
      error: '仅允许静态配置文件冷启。请自行启动后连接，或在设置中关闭此限制。' });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/enroll/prepare`) {
    const body = await readJsonBody(req);
    if (!runtime.operatorEnrollmentManager) {
      sendJson(res, 501, { ok: false, error: '当前宿主实例未启用显式冷启授权管理器' });
      return;
    }
    const comfyInstallDir =
      typeof body.comfyInstallDir === 'string' ? body.comfyInstallDir.trim() : '';
    const pythonExecPath =
      typeof body.pythonExecPath === 'string' && body.pythonExecPath.trim()
        ? body.pythonExecPath.trim()
        : undefined;
    const comfySharedDir =
      typeof body.comfySharedDir === 'string' && body.comfySharedDir.trim()
        ? body.comfySharedDir.trim()
        : undefined;
    const hardwareProfile =
      body.hardwareProfile === 'cuda_nvidia' || body.hardwareProfile === 'rocm_rx9070xt'
        ? body.hardwareProfile
        : 'auto';
    const ticket = await runtime.operatorEnrollmentManager.prepareEnrollment({
      comfyInstallDir,
      ...(pythonExecPath ? { pythonExecPath } : {}),
      ...(comfySharedDir ? { comfySharedDir } : {}),
      hardwareProfile,
    });
    sendJson(res, 200, { ok: true, ticket });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/enroll/claim`) {
    const body = await readJsonBody(req);
    if (!runtime.operatorEnrollmentManager) {
      sendJson(res, 501, { ok: false, error: '当前宿主实例未启用显式冷启授权管理器' });
      return;
    }
    const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : '';
    const claimed = runtime.operatorEnrollmentManager.claimConfirmationToken(ticketId);
    sendJson(res, 200, { ok: true, ...claimed });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/enroll/confirm`) {
    const body = await readJsonBody(req);
    if (!runtime.operatorEnrollmentManager) {
      sendJson(res, 501, { ok: false, error: '当前宿主实例未启用显式冷启授权管理器' });
      return;
    }
    const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : '';
    const confirmationToken =
      typeof body.confirmationToken === 'string' ? body.confirmationToken.trim() : '';
    const userConfirmed = body.userConfirmed === true;
    const acknowledgeCustomNodes = body.acknowledgeCustomNodes === true;
    const enrolled = await runtime.operatorEnrollmentManager.confirmAndEnroll({
      ticketId,
      confirmationToken,
      userConfirmed,
      acknowledgeCustomNodes,
    });
    const patch: RuntimeEnvOverrides = {
      simulatorMode: 'disabled',
      comfyInstallDir: enrolled.comfyCodeDir,
      ...(enrolled.pythonExecPath ? { pythonExecPath: enrolled.pythonExecPath } : {}),
      ...(enrolled.comfySharedDir ? { comfySharedDir: enrolled.comfySharedDir } : {}),
      hardwareProfile: enrolled.hardwareProfile,
    };
    const applied = runtime.applyEnvironmentOverridesWithCatalog
      ? await runtime.applyEnvironmentOverridesWithCatalog(patch)
      : { report: await runtime.applyEnvironmentOverrides(patch) };
    const packs =
      applied.curatedPacks ??
      (
        await runtime.bootstrapProvisioner.getHydratedCatalog({
          targetAssetRoot: applied.report.primaryAssetRoot,
        })
      ).packs;
    const discoveredDistros = await runtime.scanLocalDistros();
    sendJson(res, 200, {
      ok: true,
      enrolled,
      report: applied.report,
      discoveredDistros,
      health: buildHealthSnapshot(),
      curatedPacks: packs,
      workspace: state.activeWorkspace,
      workspaceRevision: state.workspaceRevision,
      gateMode: state.activeWorkspace.gateMode,
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/apply`) {
    const body = await readJsonBody(req);
    const inlineReleaseArchivePath =
      typeof body.releaseArchivePath === 'string' && body.releaseArchivePath.trim()
        ? body.releaseArchivePath.trim()
        : undefined;
    const inlineFetchOfficialRelease = body.fetchOfficialRelease === true;
    const inlineExpectedReleaseSha256 =
      typeof body.expectedReleaseSha256 === 'string' && body.expectedReleaseSha256.trim()
        ? body.expectedReleaseSha256.trim()
        : undefined;
    if (inlineReleaseArchivePath || inlineFetchOfficialRelease) {
      await runtime.reverifyLegacyTrustCredentials({
        ...(inlineReleaseArchivePath ? { releaseArchivePath: inlineReleaseArchivePath } : {}),
        ...(inlineFetchOfficialRelease ? { fetchOfficialRelease: true } : {}),
        ...(inlineExpectedReleaseSha256
          ? { expectedReleaseSha256: inlineExpectedReleaseSha256 }
          : {}),
      });
    }
    const patch: RuntimeEnvOverrides = {
      ...(body.simulatorMode === 'disabled' || body.simulatorMode === 'rx9070xt_twin'
        ? { simulatorMode: body.simulatorMode }
        : {}),
      ...(typeof body.comfyInstallDir === 'string'
        ? { comfyInstallDir: body.comfyInstallDir.trim() }
        : {}),
      ...(typeof body.comfySharedDir === 'string'
        ? { comfySharedDir: body.comfySharedDir.trim() }
        : {}),
      ...(typeof body.pythonExecPath === 'string'
        ? { pythonExecPath: body.pythonExecPath.trim() }
        : {}),
      ...(body.hardwareProfile === 'auto' ||
      body.hardwareProfile === 'cuda_nvidia' ||
      body.hardwareProfile === 'rocm_rx9070xt'
        ? { hardwareProfile: body.hardwareProfile }
        : {}),
      ...(typeof body.comfyBaseUrl === 'string' && body.comfyBaseUrl.trim()
        ? { comfyBaseUrl: body.comfyBaseUrl.trim() }
        : {}),
      ...(body.allowRemoteComfyBaseUrl === true
        ? { allowRemoteComfyBaseUrl: true }
        : {}),
    };
    const applied = runtime.applyEnvironmentOverridesWithCatalog
      ? await runtime.applyEnvironmentOverridesWithCatalog(patch)
      : { report: await runtime.applyEnvironmentOverrides(patch) };
    const packs =
      applied.curatedPacks ??
      (
        await runtime.bootstrapProvisioner.getHydratedCatalog({
          targetAssetRoot: applied.report.primaryAssetRoot,
        })
      ).packs;
    sendJson(res, 200, {
      ok: true,
      report: applied.report,
      health: buildHealthSnapshot(),
      curatedPacks: packs,
      workspace: state.activeWorkspace,
      workspaceRevision: state.workspaceRevision,
      gateMode: state.activeWorkspace.gateMode,
    });
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/api/env/bootstrap/catalog`) {
    const selectedRaw = urlObj.searchParams.get('selected') ?? '';
    const selectedIds = selectedRaw
      .split(',')
      .map((s) => s.trim())
      .filter(isBootstrapModelPackId);
    const targetAssetRoot = urlObj.searchParams.get('targetAssetRoot')?.trim() ?? '';
    const catalogData = await runtime.bootstrapProvisioner.getHydratedCatalog({
      ...(selectedIds.length > 0 ? { selectedPackIds: selectedIds } : {}),
      ...(targetAssetRoot ? { targetAssetRoot } : {}),
    });
    sendJson(res, 200, {
      ok: true,
      gpu: catalogData.gpu,
      packs: catalogData.packs,
      job: runtime.bootstrapProvisioner.getActiveJob(),
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/bootstrap/import-local-weight`) {
    const body = await readJsonBody(req);
    const result = await runtime.bootstrapProvisioner.importLocalModelWeight({
      artifactKey: body.artifactKey, packId: body.packId, filename: body.filename, sourceFilePath: body.sourceFilePath,
    });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/bootstrap/prepare`) {
    const body = await readJsonBody(req);
    const mode =
      body.mode === 'models_only' ? 'models_only' : 'full_engine_and_models';
    const targetRootDir =
      typeof body.targetRootDir === 'string' ? body.targetRootDir.trim() : undefined;
    const hardwareProfile =
      body.hardwareProfile === 'cuda_nvidia' || body.hardwareProfile === 'rocm_rx9070xt'
        ? body.hardwareProfile
        : undefined;
    const selectedPacks: BootstrapModelPackId[] = Array.isArray(body.selectedPacks)
      ? body.selectedPacks.filter(isBootstrapModelPackId)
      : [];
    const job = await runtime.bootstrapProvisioner.preparePlan({
      localReleaseZipPath: typeof body.localReleaseZipPath === 'string' ? body.localReleaseZipPath : undefined,
      mode,
      ...(targetRootDir ? { targetRootDir } : {}),
      ...(hardwareProfile ? { hardwareProfile } : {}),
      selectedPacks,
      origin: 'ui',
    });
    sendJson(res, 200, { ok: true, job });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/bootstrap/claim`) {
    const body = await readJsonBody(req);
    const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
    const claimed = runtime.bootstrapProvisioner.claimConfirmationToken(planId);
    sendJson(res, 200, { ok: true, ...claimed });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/bootstrap/start`) {
    const body = await readJsonBody(req);
    const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
    const confirmationToken =
      typeof body.confirmationToken === 'string' ? body.confirmationToken.trim() : '';
    const userConfirmed = body.userConfirmed === true;
    const job = await runtime.bootstrapProvisioner.startApprovedBootstrap({
      planId,
      confirmationToken,
      userConfirmed,
    });
    sendJson(res, 200, { ok: true, job });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/bootstrap/cancel`) {
    const job = await runtime.bootstrapProvisioner.cancelActiveBootstrap();
    sendJson(res, 200, { ok: true, job });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/bootstrap/use-pack`) {
    const body = await readJsonBody(req);
    if (!isBootstrapModelPackId(body.packId)) {
      sendJson(res, 400, { ok: false, error: 'Invalid base model packId' });
      return;
    }
    const revBeforePack = state.workspaceRevision;
    const epochBeforePack = state.gateModeEpoch;
    const packCandidate = runtime.bootstrapProvisioner.applyInstalledPackToWorkspace(
      state.activeWorkspace,
      body.packId,
    );
    const hostCompiled = await compileWorkspaceOnHost(packCandidate, {
      route: 'bootstrap_use_pack',
    });
    if (state.workspaceRevision !== revBeforePack || state.gateModeEpoch !== epochBeforePack) {
      sendJson(res, 409, {
        ok: false,
        code: 'E_WORKSPACE_STALE_REVISION',
        error: '切换底座期间工作区或门禁已更新，已拒绝旧画布覆盖',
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
      actionSummaryZh: `已切换画布底座为「${body.packId}」`,
    });
    sendJson(res, 200, {
      ok: true,
      workspace: committedAst,
      workspaceRevision: nextRev,
      gateMode: committedAst.gateMode,
      compiled: hostCompiled.compiled,
    });
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/api/env/nodes/list`) {
    const nodes = await runtime.customNodeManager.listNodes();
    sendJson(res, 200, {
      ok: true,
      nodes,
      job: runtime.customNodeManager.getActiveJob(),
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/nodes/prepare`) {
    const body = await readJsonBody(req);
    const selectedNodes = Array.isArray(body.selectedNodes) ? body.selectedNodes : [];
    const job = await runtime.customNodeManager.prepareInstall({
      selectedNodes,
      origin: 'ui',
    });
    sendJson(res, 200, { ok: true, job });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/nodes/claim`) {
    const body = await readJsonBody(req);
    const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : '';
    const claimed = runtime.customNodeManager.claimConfirmationToken(ticketId);
    sendJson(res, 200, { ok: true, ...claimed });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/nodes/install`) {
    const body = await readJsonBody(req);
    const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : '';
    const confirmationToken =
      typeof body.confirmationToken === 'string' ? body.confirmationToken.trim() : '';
    const userConfirmed = body.userConfirmed === true;
    const job = await runtime.customNodeManager.startApprovedInstall({
      ticketId,
      confirmationToken,
      userConfirmed,
    });
    const nodes = await runtime.customNodeManager.listNodes();
    const revBeforeNodeCompile = state.workspaceRevision;
    const epochBeforeNodeCompile = state.gateModeEpoch;
    const hostCompiled = await compileWorkspaceOnHost(state.activeWorkspace, {
      route: 'nodes_install',
    });
    if (
      state.workspaceRevision === revBeforeNodeCompile &&
      state.gateModeEpoch === epochBeforeNodeCompile
    ) {
      const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
      const committedAst = state.activeWorkspace;
      broadcastSse('workspace_updated', {
        workspace: committedAst,
        workspaceRevision: nextRev,
        gateMode: committedAst.gateMode,
        compiled: hostCompiled.compiled,
      });
      sendJson(res, 200, {
        ok: true,
        job,
        nodes,
        workspace: committedAst,
        workspaceRevision: nextRev,
        compiled: hostCompiled.compiled,
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      job,
      nodes,
      workspace: state.activeWorkspace,
      workspaceRevision: state.workspaceRevision,
      compiled: compileWorkspaceAst(state.activeWorkspace),
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/nodes/recover`) {
    const body = await readJsonBody(req);
    const result = await runtime.customNodeManager.retryRollbackRecovery({
      jobId: typeof body.jobId === 'string' ? body.jobId : '',
    });
    sendJson(res, 200, { ok: true, ...result, job: runtime.customNodeManager.getActiveJob() });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/nodes/toggle`) {
    const body = await readJsonBody(req);
    const nodes = await runtime.customNodeManager.toggleNode({
      nodeId: body.nodeId,
      enabled: body.enabled === true,
    });
    const revBeforeToggleCompile = state.workspaceRevision;
    const epochBeforeToggleCompile = state.gateModeEpoch;
    const hostCompiled = await compileWorkspaceOnHost(state.activeWorkspace, {
      route: 'nodes_toggle',
    });
    if (
      state.workspaceRevision === revBeforeToggleCompile &&
      state.gateModeEpoch === epochBeforeToggleCompile
    ) {
      const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
      const committedAst = state.activeWorkspace;
      broadcastSse('workspace_updated', {
        workspace: committedAst,
        workspaceRevision: nextRev,
        gateMode: committedAst.gateMode,
        compiled: hostCompiled.compiled,
      });
      sendJson(res, 200, {
        ok: true,
        nodes,
        workspace: committedAst,
        workspaceRevision: nextRev,
        compiled: hostCompiled.compiled,
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      nodes,
      workspace: state.activeWorkspace,
      workspaceRevision: state.workspaceRevision,
      compiled: compileWorkspaceAst(state.activeWorkspace),
    });
    return;
  }

  if (method === 'GET' && pathname === `${API_PREFIX}/api/env/twin-profiles/list`) {
    sendJson(res, 200, {
      ok: true,
      ...runtime.getTwinProfiles(),
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/twin-profiles/select`) {
    const body = await readJsonBody(req);
    const profileId =
      typeof body.profileId === 'string' ? body.profileId.trim() : '';
    const report = await runtime.selectTwinProfile(profileId);
    state.detectedGpuSnapshot = report.detectedGpu;
    const { packs } = await runtime.bootstrapProvisioner.getHydratedCatalog({
      targetAssetRoot: report.primaryAssetRoot,
    });
    sendJson(res, 200, {
      ok: true,
      ...runtime.getTwinProfiles(),
      report,
      curatedPacks: packs,
      health: buildHealthSnapshot(),
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/twin-profiles/save`) {
    const body = await readJsonBody(req);
    const archFamily = isGpuArchitectureFamily(body.archFamily)
      ? body.archFamily
      : undefined;
    const saved = await runtime.saveCustomTwinProfile({
      ...(typeof body.profileId === 'string' ? { profileId: body.profileId } : {}),
      labelZh: typeof body.labelZh === 'string' ? body.labelZh : '',
      ...(typeof body.summaryZh === 'string' ? { summaryZh: body.summaryZh } : {}),
      vendor:
        body.vendor === 'amd' || body.vendor === 'intel_or_igpu'
          ? body.vendor
          : 'nvidia',
      ...(archFamily ? { archFamily } : {}),
      modelName: typeof body.modelName === 'string' ? body.modelName : '',
      vramGb: Number(body.vramGb ?? 8),
      ...(body.ramGb !== undefined ? { ramGb: Number(body.ramGb) } : {}),
      ...(body.pagefileGb !== undefined ? { pagefileGb: Number(body.pagefileGb) } : {}),
      ...(body.isBlackwellSm120 === true ? { isBlackwellSm120: true } : {}),
      ...(body.isRdna3Or4 === true ? { isRdna3Or4: true } : {}),
      ...(typeof body.hipTileCrashStrict === 'boolean'
        ? { hipTileCrashStrict: body.hipTileCrashStrict }
        : {}),
    });
    state.detectedGpuSnapshot = saved.report.detectedGpu;
    const { packs } = await runtime.bootstrapProvisioner.getHydratedCatalog({
      targetAssetRoot: saved.report.primaryAssetRoot,
    });
    sendJson(res, 200, {
      ok: true,
      created: saved.created,
      profiles: saved.profiles,
      activeProfileId: saved.created.profileId,
      report: saved.report,
      curatedPacks: packs,
      health: buildHealthSnapshot(),
    });
    return;
  }

  if (method === 'POST' && pathname === `${API_PREFIX}/api/env/twin-profiles/delete`) {
    const body = await readJsonBody(req);
    const profileId =
      typeof body.profileId === 'string' ? body.profileId.trim() : '';
    const deleted = await runtime.deleteCustomTwinProfile(profileId);
    state.detectedGpuSnapshot = deleted.report.detectedGpu;
    const { packs } = await runtime.bootstrapProvisioner.getHydratedCatalog({
      targetAssetRoot: deleted.report.primaryAssetRoot,
    });
    sendJson(res, 200, {
      ok: true,
      ...deleted,
      curatedPacks: packs,
      health: buildHealthSnapshot(),
    });
    return;
  }

  sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
}
