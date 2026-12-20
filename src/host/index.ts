import { createHostFoundation } from './mount/host-foundation.js';
import { createHostServices } from './mount/host-services.js';
import { serveWorkspaceRoutes } from './mount/workspace-routes.js';
import { serveGalleryRoutes } from './mount/gallery-routes.js';
import { serveEnvironmentRoutes } from './mount/environment-routes.js';
import { serveQueueRoutes } from './mount/queue-routes.js';
import { macroRoutes } from './macro-library.js';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { SweepPlanError, WorkflowInspectError } from '../compiler/index.js';
import { type StagePopoutInfoPayload } from '../shared/index.js';
import { SettingsValidationError, validateAndNormalizeSettingsPatch, type ComfyHostAdapter } from '../core/index.js';
import { BatchSweepError, BatchSweepManager } from './batch-sweep-manager.js';
import { assertOutboundUrlAllowed } from './network-security.js';
import { BootstrapError } from './bootstrap-provisioner.js';
import { CustomNodeError } from './custom-node-manager.js';
import { GgufSecurityError } from './gguf-security.js';
import { EnvSecurityError, type ExecutionTrustContext } from './env-security.js';
import { GalleryLibraryError } from './gallery-library.js';
import { LoraHubError } from './lora-hub.js';
import { isAllowedWriteRequestHeaders, PathBoundaryViolationError } from './network-security.js';
import { PresetLibraryError } from './preset-library.js';
import { SameSeedForbiddenError } from './queue-scheduler.js';
import { renderStandaloneStageHtml } from './stage-page.js';
import { TrainerHubError } from './trainer-hub.js';
import {
  PLUGIN_VERSION,
  API_PREFIX,
  type AppliedEnvOverrideOutcome,
  type HostPluginRawConfig,
  type HostRuntimeDeps,
  type MountedComfyScratchHost,
  liveValue,
} from './host-settings.js';
import { WRITE_METHODS, sendJson, readJsonBody, parseUrl } from './http-helpers.js';
import { createDshHostAdapter } from './dsh-host-adapter.js';
import { handleAssetRoute } from './asset-routes.js';
import { actions } from './tools/storyboard.js';
import { serveStoryboardAnimatic } from './storyboard-animatic.js';
import { createStoryboardEpDraftRoutes } from './storyboard-ep-drafts.js';
import { createStoryboardRecipePackRoutes } from './storyboard-recipe-pack.js';
import { createStoryboardCspackImportRoutes } from './storyboard-cspack-import.js';

export * from './cloud-compute-hub.js';
export * from './macro-library.js';
export * from '../compiler/csrecipe-codec.js';
export { injectSanitizedScratchAstIntoPng } from '../compiler/png-ast-codec.js';
export * from '../core/index.js';
export * from './comfy-client.js';
export * from './distro-detector.js';
export * from './env-security.js';
export * from './gguf-security.js';
export * from './gallery-library.js';
export * from './bootstrap-provisioner.js';
export * from './custom-node-manager.js';
export * from './lora-hub.js';
export * from './mask-inspector.js';
export * from './network-security.js';
export * from './preset-library.js';
export * from './process-manager.js';
export * from './watchdog.js';
export * from './queue-scheduler.js';
export * from './stage-page.js';
export * from './tools.js';
export * from './trainer-hub.js';
export * from './xy-grid-compositor.js';
export * from './batch-sweep-manager.js';
export * from './host-settings.js';
export * from './host-runtime.js';
export * from './dsh-host-adapter.js';
export * from './storyboard-manager.js';
export * from './ecosystem-bridge.js';
export * from './psd-v1.js';
export * from './bunko-keyframe-cspack.js';
export * from './lora-inspector.js';

const workspacePaths = new Set([
  API_PREFIX + '/api/workspace',
  API_PREFIX + '/api/workspace/gate-mode',
  API_PREFIX + '/api/workspace/preset',
  API_PREFIX + '/api/presets',
  API_PREFIX + '/api/presets/save',
  API_PREFIX + '/api/presets/delete',
]);
const galleryPaths = new Set([
  API_PREFIX + '/api/workspace/export-native',
  API_PREFIX + '/api/gallery/recipe',
  API_PREFIX + '/api/gallery/list',
  API_PREFIX + '/api/motion/render-parallax',
  API_PREFIX + '/api/gallery/postprocess',
  API_PREFIX + '/api/gallery/star',
  API_PREFIX + '/api/gallery/delete',
  API_PREFIX + '/api/gallery/restore',
  API_PREFIX + '/api/gallery/send-to-input',
  API_PREFIX + '/api/workspace/director',
  API_PREFIX + '/api/workspace/compile',
  API_PREFIX + '/api/models',
]);
const environmentPaths = new Set([
  API_PREFIX + '/api/env/inspect',
  API_PREFIX + '/api/env/scan',
  API_PREFIX + '/api/env/reverify-trust',
  API_PREFIX + '/api/env/enroll/prepare',
  API_PREFIX + '/api/env/enroll/claim',
  API_PREFIX + '/api/env/enroll/confirm',
  API_PREFIX + '/api/env/apply',
  API_PREFIX + '/api/env/bootstrap/catalog',
  API_PREFIX + '/api/env/bootstrap/import-local-weight',
  API_PREFIX + '/api/env/bootstrap/prepare',
  API_PREFIX + '/api/env/bootstrap/claim',
  API_PREFIX + '/api/env/bootstrap/start',
  API_PREFIX + '/api/env/bootstrap/cancel',
  API_PREFIX + '/api/env/bootstrap/use-pack',
  API_PREFIX + '/api/env/nodes/list',
  API_PREFIX + '/api/env/nodes/prepare',
  API_PREFIX + '/api/env/nodes/claim',
  API_PREFIX + '/api/env/nodes/install',
  API_PREFIX + '/api/env/nodes/recover',
  API_PREFIX + '/api/env/nodes/toggle',
  API_PREFIX + '/api/env/twin-profiles/list',
  API_PREFIX + '/api/env/twin-profiles/select',
  API_PREFIX + '/api/env/twin-profiles/save',
  API_PREFIX + '/api/env/twin-profiles/delete',
]);
const queuePaths = new Set([
  API_PREFIX + '/api/queue',
  API_PREFIX + '/api/queue/submit',
  API_PREFIX + '/api/queue/retry-deadlock',
  API_PREFIX + '/api/queue/cancel',
  API_PREFIX + '/api/queue/free',
  API_PREFIX + '/api/queue/idle-config',
  API_PREFIX + '/api/sweep/status',
  API_PREFIX + '/api/sweep/preview',
  API_PREFIX + '/api/sweep/start',
  API_PREFIX + '/api/sweep/cancel',
  API_PREFIX + '/api/sweep/apply-cell',
  API_PREFIX + '/api/events',
]);

/**
 * Host-agnostic Comfy Scratch Studio runtime & HTTP/SSE/Tools mountpoint (T021-A).
 * Zero dependency on `@deepseek-ai/cordis` or `@deepseek-ai/schemastery`: works identically
 * across DSH, Antigravity MCP App, generic MCP hosts, and standalone desktop hosts.
 */
export function mountComfyScratchHost(
  adapter: ComfyHostAdapter,
  runtimeDeps?: HostRuntimeDeps,
): MountedComfyScratchHost & { getActiveSweep: BatchSweepManager['getActiveSweep'] } {
  const state = createHostFoundation(adapter, runtimeDeps);
  const session = createHostServices(state);
  const serveEpDraft = createStoryboardEpDraftRoutes(state.storyboard!);
  const recipeAuthority = () => {
    const owner = state.storyboard;
    return { workspace: state.activeWorkspace, workspaceRevision: state.workspaceRevision,
      gateEpoch: state.gateModeEpoch, gateMode: state.authoritativeGateMode,
      transitioning: state.envSwitchInProgress, owner, board: owner?.snapshot() };
  };
  const recipePack = createStoryboardRecipePackRoutes(recipeAuthority);
  const cspackImport = createStoryboardCspackImportRoutes(recipeAuthority);
  const {
    settings,
    schedulePersistWorkspace,
    sseClients,
    broadcastSse,
    runtime,
    withEnvApplyLock,
    applyEnvOverridesUnlocked,
  } = state;
  const {
    buildHealthSnapshot,
    batchSweepManager,
    getPublicSettings,
    buildSnapshotPayload,
    storyboardReady,
    remoteAction,
    runMacro,
    toolDefinitions,
    unregisterTools,
    unsubscribeExternalSettings,
    commitStoragePatch,
  } = session;

  const routeHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Mandatory host-adapter authorization fence (DSH requestRejection / AGY timing-safe bearer token)
    const auth = adapter.authorizeRequest(req);
    if (!auth.ok) {
      sendJson(res, auth.status ?? 401, { ok: false, error: auth.reason ?? 'Unauthorized' });
      return;
    }

    // R1-06 + v0.2.2 Desktop/LAN compatibility: enforce Sec-Fetch-Site when present,
    // or X-Comfy-Scratch-Client + Origin/Host fence when stripped by legacy DSH Desktop / plain-HTTP LAN.
    // Non-cookie per-session token auth (AGY/Standalone loopback bridge) validates auth via token + CORS.
    const method = (req.method ?? 'GET').toUpperCase();
    if (WRITE_METHODS.has(method) && !auth.tokenAuthenticated) {
      const requestProtocol: 'http:' | 'https:' =
        (req.socket as { readonly encrypted?: boolean } | undefined)?.encrypted === true
          ? 'https:'
          : 'http:';
      if (!isAllowedWriteRequestHeaders(req.headers, { protocol: requestProtocol })) {
        sendJson(res, 403, {
          ok: false,
          error: 'Forbidden cross-site or missing Sec-Fetch-Site write request',
        });
        return;
      }
    }

    if (storyboardReady) await storyboardReady;
    const urlObj = parseUrl(req);
    const pathname = urlObj.pathname;

    try {
      const routeKey=pathname.slice((API_PREFIX+'/api/').length);
      if (pathname.startsWith(API_PREFIX + '/api/') && session.library.matches(routeKey)) {
        return await session.library.serve(routeKey, method, req, res);
      }
      if(pathname.startsWith(API_PREFIX+'/api/env/remote/')){
        const route=routeKey.slice('env/remote/'.length);
        if(route==='status' && method==='GET'){sendJson(res,200,{ok:true,...runtime.cloud.status});return;}
        const routes={'export-bundle':'export_cloud_comfy_bundle',connect:'connect_remote_comfy',teardown:'teardown_remote_comfy'};
        if(method!=='POST'||!Object.hasOwn(routes,route)){sendJson(res,404,{ok:false});return;}
        try {
          const body=await readJsonBody(req);
          const result=await remoteAction({...body,action:routes[route as keyof typeof routes]},true);
          sendJson(res,200,{ok:true,...result,health:buildHealthSnapshot()});
        } catch(e) {
          const message=e instanceof Error?e.message:'';
          const code=message.includes('HTTP 401')?401:400;
          sendJson(res,code,{ok:false,error:code===401?'门卫鉴权失败':e instanceof EnvSecurityError?e.code:
            route==='connect'?'连接失败，请检查地址、显卡和队列':route==='teardown'?'释放失败，请检查实例并手动关机':message});
        }
        return;
      }
      if(pathname.startsWith(API_PREFIX+'/api/') && Object.hasOwn(macroRoutes,routeKey)){
        const action=macroRoutes[routeKey as keyof typeof macroRoutes];
        if(method!==(action==='list_macros'?'GET':'POST')) {sendJson(res,405,{ok:false});return;}
        const body=method==='POST'?await readJsonBody(req):{};
        sendJson(res,200,{ok:true,...await runMacro({...body,action})});return;
      }
      const prefix=API_PREFIX+'/api/storyboard/';
      if(pathname.startsWith(prefix)){
        const route=pathname.slice(prefix.length);
        if (route === 'album-drafts/prepare' || route === 'album-drafts/confirm') {
          return await serveEpDraft(route, req, res, method, urlObj.searchParams);
        }
        if (route === 'recipe-pack/import/prepare' || route === 'recipe-pack/import/confirm') {
          return await cspackImport.serve(route.endsWith('/prepare') ? 'prepare' : 'confirm', req, res, method, urlObj.searchParams);
        }
        if (route === 'recipe-pack/prepare' || route === 'recipe-pack/confirm') {
          return await recipePack.serve(route.endsWith('/prepare') ? 'prepare' : 'confirm', req, res, method, urlObj.searchParams);
        }
        if (route === 'export-animatic') {
          return await serveStoryboardAnimatic(req, res, method, urlObj.searchParams, {
            workspace: () => ({
              workspaceId: state.activeWorkspace.workspaceId,
              workspaceRevision: state.workspaceRevision,
              board: state.storyboard?.snapshot(),
            }),
            gallery: scope => runtime.galleryLibrary.getVerifiedAnimaticFrames(scope),
          });
        }
        if(!Object.hasOwn(actions,route)||method!==(route==='list'?'GET':'POST')){
          sendJson(res,404,{ok:false});return;
        }
        const body=method==='POST'?await readJsonBody(req):{};
        const result=await state.storyboard!.execute({...body,action:actions[route as keyof typeof actions]},'http_ui');
        sendJson(res,200,result);return;
      }
      if (['/train/','/lora/', '/training/', '/media/', '/workflow/', '/models/'].some(prefix =>
        pathname.startsWith(API_PREFIX + '/api' + prefix))) {
        return await handleAssetRoute(req, res, method, urlObj, {
          runtime, runtimeDeps, settings, schedulePersistWorkspace, broadcastSse,
          get activeWorkspace() { return state.activeWorkspace; },
          get workspaceRevision() { return state.workspaceRevision; },
          forceReview() { state.authoritativeGateMode = 'review_first'; state.gateModeEpoch += 1; },
        });
      }

      if (method === 'GET' && pathname === `${API_PREFIX}/api/health`) {
        // Keep the existing authorization fence above this route. Federation callers
        // need availability only, never workspace IDs, file paths or remote configuration.
        if (urlObj.searchParams.get('federation') === '1') {
          const queueDepth = runtime.queueScheduler.getQueueDepth();
          const idleQueueDepth = runtime.queueScheduler.getIdleQueueDepth();
          sendJson(res, 200, {
            ok: true, service: 'comfy-scratch-studio', version: PLUGIN_VERSION,
            backendState: runtime.processManager.state,
            busy: queueDepth + idleQueueDepth > 0,
            queueDepth, idleQueueDepth,
          });
          return;
        }
        sendJson(res, 200, buildHealthSnapshot());
        return;
      }

      if (method === 'GET' && pathname === `${API_PREFIX}/api/settings`) {
        sendJson(res, 200, {
          ok: true,
          settings: getPublicSettings(),
        });
        return;
      }

      if ((method === 'POST' || method === 'PUT') && pathname === `${API_PREFIX}/api/settings`) {
        const body = await readJsonBody(req);
        const normalized = validateAndNormalizeSettingsPatch(body);
        if (normalized.storagePatch.githubMirrorPrefix) {
          try {
            await assertOutboundUrlAllowed(normalized.storagePatch.githubMirrorPrefix, undefined, { deadlineMs: Date.now() + 5000 });
          } catch {
            throw new SettingsValidationError('E_SETTINGS_INVALID_MIRROR', 'GitHub 加速前缀必须解析到可用的公网地址。');
          }
        }

        await withEnvApplyLock(async () => {
          const previous = { ...adapter.storage.readSettings() };
          const commit = () => commitStoragePatch(normalized.storagePatch, previous);
          const change = normalized.comfyBaseUrlChange;
          if (change && change.comfyBaseUrl !== settings.comfyBaseUrl.trim().replace(/\/+$/, '')) {
            // Hide the provisional URL from GET and incidental snapshots during backend probes.
            session.pendingPublicSnapshot = getPublicSettings();
            let applied: AppliedEnvOverrideOutcome;
            try {
              applied = await applyEnvOverridesUnlocked(change, commit);
            } finally {
              session.pendingPublicSnapshot = undefined;
            }
            broadcastSse('env_updated', applied.report);
          } else {
            await commit();
          }
          await runtime.processManager.syncPriorityPolicy().catch(() => {});
          runtime.queueScheduler.rescheduleAutoPurge();
          const publicSettings = getPublicSettings();
          broadcastSse('settings_updated', { settings: publicSettings });
          broadcastSse('snapshot', buildSnapshotPayload());
          sendJson(res, 200, {
            ok: true,
            settings: publicSettings,
            health: buildHealthSnapshot(),
            updatedSecretKeys: normalized.updatedSecretKeys,
            clearedSecretKeys: normalized.clearedSecretKeys,
          });
        });
        return;
      }

      if (method === 'GET' && pathname === `${API_PREFIX}/api/stage/popout-info`) {
        const resolved = adapter.buildPopoutStageUrl(req);
        if (resolved.payload) {
          sendJson(res, 200, resolved.payload);
          return;
        }
        sendJson(res, 200, {
          ok: true,
          mode: resolved.url ? 'same_origin' : 'native_float_only',
          browserAccessEnabled: Boolean(resolved.url),
          relativeStagePath: 'comfy-scratch/stage',
          ...(resolved.url ? { stageUrl: resolved.url } : {}),
          hintZh:
            resolved.reason ??
            (resolved.url ? '已就绪独立预览窗。' : '当前宿主环境仅支持窗口内画中画悬浮舞台。'),
        } satisfies StagePopoutInfoPayload);
        return;
      }

          if (method === 'GET' && (pathname === `${API_PREFIX}/stage` || pathname === `${API_PREFIX}/stage/`)) {
            const themeParam = urlObj.searchParams.get('theme');
            const initialTheme = themeParam === 'dark' ? 'dark' : 'light';
            const scriptNonce = randomUUID().replaceAll('-', '');
            const html = renderStandaloneStageHtml({ initialTheme, scriptNonce, bridgeAuth: auth.tokenAuthenticated });
            res.statusCode = 200;
            res.setHeader('content-type', 'text/html; charset=utf-8');
            res.setHeader('cache-control', 'no-store');
            res.setHeader('referrer-policy', 'no-referrer');
            res.setHeader('x-content-type-options', 'nosniff');
            res.setHeader('x-frame-options', 'DENY');
            res.setHeader('content-security-policy', [
              "default-src 'none'", `script-src 'nonce-${scriptNonce}'`, "style-src 'unsafe-inline'",
              "connect-src 'self'", "img-src 'self' data: blob:", "base-uri 'none'", "frame-ancestors 'none'",
            ].join('; '));
            res.end(html);
            return;
          }

      if (workspacePaths.has(pathname)) {
        return await serveWorkspaceRoutes(session, req, res, method, urlObj);
      }
      if (galleryPaths.has(pathname)) {
        return await serveGalleryRoutes(session, req, res, method, urlObj);
      }
      if (environmentPaths.has(pathname)) {
        return await serveEnvironmentRoutes(session, req, res, method, urlObj);
      }
      if (queuePaths.has(pathname)) {
        return await serveQueueRoutes(session, req, res, method, urlObj);
      }
      sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof PathBoundaryViolationError) {
        sendJson(res, 403, {
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      if (err instanceof SameSeedForbiddenError) {
        sendJson(res, 409, {
          ok: false,
          code: err.code,
          forbiddenSeed: err.forbiddenSeed,
          error: err.message,
        });
        return;
      }
      if (err instanceof LoraHubError) {
        sendJson(res, err.status, {
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      if (err instanceof PresetLibraryError) {
        sendJson(res, err.status, {
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      if (err instanceof Error && 'code' in err && err.code==='E_POSTPROCESS_UNSUPPORTED_FORMAT') {
        sendJson(res,415,{ok:false,code:err.code,error:err.message});
        return;
      }
      if (err instanceof GalleryLibraryError) {
        sendJson(res, err.status, {
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      if (err instanceof TrainerHubError) {
        sendJson(res, err.status, {
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      if (err instanceof EnvSecurityError) {
        sendJson(res, err.httpStatus, {
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      if (err instanceof BootstrapError) {
        sendJson(res, err.httpStatus, {
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      if (err instanceof CustomNodeError) {
        sendJson(res, err.httpStatus, {
          ok: false,
          code: err.code,
          error: err.message,
          ...(err.rollbackRecovery ? { rollbackRecovery: err.rollbackRecovery } : {}),
        });
        return;
      }
      if (err instanceof WorkflowInspectError) {
        sendJson(res, err.httpStatus, {
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      if (err instanceof GgufSecurityError) {
        sendJson(res, err.httpStatus, {
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      if (err instanceof SweepPlanError) {
        sendJson(res, err.httpStatus, {
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      if (err instanceof BatchSweepError) {
        sendJson(res, err.httpStatus, {
          ok: false,
          code: err.code,
          ...(err.preview ? { preview: err.preview } : {}),
          error: err.message,
        });
        return;
      }
      if (err instanceof SettingsValidationError) {
        sendJson(res, err.httpStatus, {
          ok: false,
          code: err.code,
          error: err.message,
        });
        return;
      }
      const status =
        typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number'
          ? err.status
          : 400;
      sendJson(res, status, {
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid request payload',
      });
    }
  };

  const unregisterRoute = adapter.registerHttpPrefix(API_PREFIX, routeHandler);

  let disposed = false;
  const dispose = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    disposed = true;
    unregisterRoute();
    recipePack.dispose();
    cspackImport.dispose();
    unregisterTools();
    const drain=state.storyboard?.dispose();
    unsubscribeExternalSettings?.();
    for (const clientRes of sseClients) {
      if (!clientRes.writableEnded) {
        clientRes.end();
      }
    }
    sseClients.clear();
    return batchSweepManager.dispose().finally(() => runtime.dispose()).finally(async()=>{await storyboardReady;await drain});
  };

  adapter.onDispose(dispose);

  return {
    capabilities: adapter.capabilities,
    settings,
    runtime,
    tools: toolDefinitions,
    getPublicSettings,
    getHealthSnapshot: buildHealthSnapshot,
    getActiveSweep: () => batchSweepManager.getActiveSweep(),
    dispose,
  };
}

export function apply(
  ctx: Context,
  config?: HostPluginRawConfig,
  runtimeDeps?: HostRuntimeDeps,
): void {
  const resolvedDshHome =
    runtimeDeps?.dshHome ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const isIsolatedTestSandbox =
    Boolean(process.env.VITEST) && !runtimeDeps?.dshHome && !process.env.DSH_HOME;
  const effectiveHostDshHome =
    runtimeDeps?.dshHome ?? (!isIsolatedTestSandbox ? resolvedDshHome : undefined);
  const rawStaticInstallDir = liveValue(config?.comfyInstallDir);
  const rawStaticPythonPath = liveValue(config?.pythonExecPath);
  const rawStaticBaseUrl = liveValue(config?.comfyBaseUrl);

  const adapter = createDshHostAdapter(ctx, config, runtimeDeps);

  const dshExecutionTrustContext: ExecutionTrustContext = {
    ...(effectiveHostDshHome ? { dshHome: effectiveHostDshHome } : {}),
    hostStateDir: adapter.storage.stateDir,
    ...(typeof rawStaticInstallDir === 'string' && rawStaticInstallDir.trim()
      ? { hostConfiguredInstallDir: rawStaticInstallDir.trim() }
      : {}),
    ...(typeof rawStaticPythonPath === 'string' && rawStaticPythonPath.trim()
      ? { hostConfiguredPythonPath: rawStaticPythonPath.trim() }
      : {}),
    ...runtimeDeps?.executionTrustContext,
  };

  mountComfyScratchHost(adapter, {
    ...runtimeDeps,
    ...(effectiveHostDshHome ? { dshHome: effectiveHostDshHome } : {}),
    executionTrustContext: dshExecutionTrustContext,
    ...(typeof rawStaticBaseUrl === 'string' && rawStaticBaseUrl.trim()
      ? { trustedStaticComfyBaseUrl: rawStaticBaseUrl.trim() }
      : {}),
  });
}
