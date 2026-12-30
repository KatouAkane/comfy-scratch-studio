import { ModelStorageLibrary } from './model-storage-library.js';
import type { HostFoundation } from './host-foundation.js';
import { exportCloudComfyBundle } from '../cloud-compute-hub.js';
import { createDirectorHandler } from '../director-route.js';
import { expandCustomMacroGroups } from '../../compiler/macro-expander.js';
import { macroActions } from '../macro-library.js';
import { referenceInputs } from '../../compiler/creative-guards.js';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { collectActiveWorkflowTopology, compileWorkspaceAst } from '../../compiler/index.js';
import {
  findTwinGpuProfileById,
  resolveTwinProfileDetectedGpu,
  type ComfyScratchPublicSettings,
  type HealthSnapshotPayload,
  type ScratchWorkspaceAst,
} from '../../shared/index.js';
import {
  redactHostSettingsForPublic,
  SettingsValidationError,
  type ComfyAgentToolDefinition,
  type ComfyScratchSettings,
} from '../../core/index.js';
import { BatchSweepManager } from '../batch-sweep-manager.js';
import { resolveSmartOutboundProxyUrl } from '../bootstrap-provisioner.js';
import { formatShortGpuBadgeLabel, getDistroKindLabelZh, resolveDistroLayout } from '../distro-detector.js';
import { measureWorkspaceInpaintMasks, measureWorkspaceInputImages } from '../mask-inspector.js';
import { PathBoundaryViolationError } from '../network-security.js';
import { createComfyAgentTools } from '../tools.js';
import { PLUGIN_VERSION, name } from '../host-settings.js';
import { hydrateWorkspaceForInstalledKreaWeights, formatDetectedNvidiaGpuLabel } from '../http-helpers.js';
import { StoryboardManager } from '../storyboard-manager.js';

/** Compile, expose snapshots and register tools for one host, never module-global state. */
export function createHostServices(state: HostFoundation) {
  const {
    adapter,
    runtimeDeps,
    stateStorageDir,
    persistState,
    settings,
    setGateModeOnAst,
    schedulePersistWorkspace,
    sseClients,
    broadcastSse,
    runtime,
    withEnvApplyLock,
  } = state;

  const compileWorkspaceOnHost = async (
    workspace: ScratchWorkspaceAst,
    options?: {
      readonly seedOverride?: number;
      readonly route?: string;
      readonly presetId?: string;
    },
  ) => {
    if (runtimeDeps?.beforeWorkspaceCompileHook) {
      await runtimeDeps.beforeWorkspaceCompileHook({
        route: options?.route ?? 'unknown',
        workspace,
        ...(options?.presetId ? { presetId: options.presetId } : {}),
      });
    }
    const expanded = expandCustomMacroGroups(workspace);
    const remote = runtime.cloud.remoteCompute;
    const hardware = remote ? {vramGb:remote.vramTotalBytes/2**30,backend:remote.backend} : {};
    const activeTopology = collectActiveWorkflowTopology(expanded.workspace);
    const hasInpaint = activeTopology.inpaintBlocks.length > 0;
    const hasRefInputs =
      referenceInputs(activeTopology.activeBlocks).length > 0;
    const installedCustomNodeIds = await runtime.customNodeManager
      .getEnabledNodeIds()
      .catch(() => undefined);

    if (!hasInpaint && !hasRefInputs) {
      return {
        workspace,
        compiled: compileWorkspaceAst(workspace, {
          ...options,...hardware,
          ...(installedCustomNodeIds ? { installedCustomNodeIds } : {}),
        }),
      };
    }
    const inputDir = runtime.processManager.activeInputDir;
    const frozenStagingDir = runtime.processManager.activeFrozenInputDir;
    let nextWorkspace = expanded.workspace;
    let measuredMasks: Readonly<Record<string, import('../../shared/index.js').MeasuredInpaintMaskInfo>> | undefined;
    let measuredInputImages: Readonly<Record<string, import('../../shared/index.js').MeasuredInputImageInfo>> | undefined;

    if (hasInpaint) {
      const m = await measureWorkspaceInpaintMasks(nextWorkspace, inputDir, frozenStagingDir);
      measuredMasks = m.measuredMasks;
      nextWorkspace = m.hydratedWorkspace;
    }
    if (hasRefInputs) {
      const r = await measureWorkspaceInputImages(nextWorkspace, inputDir, frozenStagingDir);
      measuredInputImages = r.measuredInputImages;
      nextWorkspace = r.hydratedWorkspace;
    }

    if (Object.keys(expanded.expandedBlockOwnerMap).length) nextWorkspace = workspace;
    const compiled = compileWorkspaceAst(nextWorkspace, {
      ...options,...hardware,
      ...(measuredMasks ? { measuredMasks } : {}),
      ...(measuredInputImages ? { measuredInputImages } : {}),
      ...(installedCustomNodeIds ? { installedCustomNodeIds } : {}),
      requireHostMaskMeasurement: true,
    });
    return {
      workspace: nextWorkspace,
      ...(measuredMasks ? { measuredMasks } : {}),
      ...(measuredInputImages ? { measuredInputImages } : {}),
      compiled,
    };
  };

  const resolveActiveGpuLabel = (): string => {
    if (settings.simulatorMode === 'rx9070xt_twin') {
      const twinState = runtime.getTwinProfiles();
      const activeProfile = findTwinGpuProfileById(
        twinState.activeProfileId,
        twinState.profiles.filter((p) => !p.builtin),
      );
      const effGpu = resolveTwinProfileDetectedGpu(
        activeProfile,
        state.detectedGpuSnapshot ?? undefined,
      );
      return `${formatShortGpuBadgeLabel(effGpu)} · 零显存沙盒`;
    }
    if (state.detectedGpuSnapshot && state.detectedGpuSnapshot.vendor !== 'unknown') {
      return formatShortGpuBadgeLabel(state.detectedGpuSnapshot);
    }
    if (settings.hardwareProfile === 'cuda_nvidia') {
      return state.detectedCudaGpuLabel ?? 'NVIDIA CUDA';
    }
    return 'RX 9070 XT 16G';
  };

  // Non-blocking startup hardware & local distro / external `:8188` attach discovery (0 downloads, 0 spawns)
  if (!runtimeDeps?.simulator && (process.platform === 'win32' || runtimeDeps?.gpuDetector)) {
    void (async () => {
      try {
        const report = await runtime.inspectEnvironment();
        state.detectedGpuSnapshot = report.detectedGpu;
        state.cachedHasLocalDistro = report.discoveredDistrosCount > 0;
        if (
          report.detectedGpu.vendor === 'nvidia' &&
          !state.detectedCudaGpuLabel
        ) {
          state.detectedCudaGpuLabel = formatShortGpuBadgeLabel(report.detectedGpu);
        }
        if (state.buildSnapshotPayloadRef && sseClients.size > 0) {
          broadcastSse('snapshot', state.buildSnapshotPayloadRef());
        }
      } catch {
        // ignore background probe errors
      }
    })();
  } else if (
    process.platform === 'win32' &&
    settings.simulatorMode === 'disabled' &&
    settings.hardwareProfile === 'cuda_nvidia'
  ) {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 2_500 },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') return;
        const parsedLabel = formatDetectedNvidiaGpuLabel(stdout);
        if (parsedLabel && parsedLabel !== state.detectedCudaGpuLabel) {
          state.detectedCudaGpuLabel = parsedLabel;
          if (state.buildSnapshotPayloadRef && sseClients.size > 0) {
            broadcastSse('snapshot', state.buildSnapshotPayloadRef());
          }
        }
      },
    );
  }

  const buildHealthSnapshot = (): HealthSnapshotPayload => {
    const isSim = runtime.settings.simulatorMode === 'rx9070xt_twin';
    const layout = isSim
      ? null
      : resolveDistroLayout({
          comfyInstallDir: settings.comfyInstallDir,
          comfySharedDir: settings.comfySharedDir,
          pythonExecPath: settings.pythonExecPath,
          ...(runtimeDeps?.dshHome ? { dshHome: runtimeDeps.dshHome } : {}),
        });
    const distroKind = isSim ? 'simulator_twin' : (layout?.distroKind ?? 'unconfigured');

    return {
      ok: true,
      plugin: name,
      version: PLUGIN_VERSION,
      ...runtime.cloud.status,
      simulatorMode: runtime.settings.simulatorMode,
      configuredHardwareProfile: settings.configuredHardwareProfile,
      hardwareProfile: runtime.cloud.remoteCompute?.backend==='cuda'?'cuda_nvidia':
        runtime.cloud.remoteCompute?.backend==='rocm'?'rocm_rx9070xt':settings.hardwareProfile,
      ownershipMode: runtime.processManager.ownershipMode,
      distroKind,
      distroLabelZh: getDistroKindLabelZh(distroKind),
      hasExistingLocalDistro: state.cachedHasLocalDistro,
      canBootstrapLocalGpu: Boolean(state.detectedGpuSnapshot?.canBootstrapLocal),
      gpuLabel: runtime.cloud.remoteCompute?.gpuName ?? resolveActiveGpuLabel(),
      backendState: runtime.processManager.state,
      defaultGateMode: settings.defaultGateMode,
      defaultTier: settings.defaultTier,
      activeWorkspaceId: state.activeWorkspace.workspaceId,
      queueDepth: runtime.queueScheduler.getQueueDepth(),
      idleQueueDepth: runtime.queueScheduler.getIdleQueueDepth(),
      hostCapabilities: { ...adapter.capabilities },
      ...(state.lastWorkspacePersistError
        ? { lastWorkspacePersistError: state.lastWorkspacePersistError.message }
        : {}),
    };
  };

  // Pre-warm custom presets & persistent gallery asynchronously on startup so SSE snapshot has them ready immediately
  void runtime.presetLibrary
    .listPresets()
    .then((loaded) => {
      if (loaded.length > 0 && sseClients.size > 0) {
        broadcastSse('presets_updated', { customPresets: loaded });
      }
    })
    .catch(() => {});

  void runtime.galleryLibrary
    .listEntries()
    .then((loaded) => {
      if (loaded.length > 0 && sseClients.size > 0) {
        broadcastSse('gallery_updated', { entries: loaded, latestEntry: loaded[0] ?? null });
      }
    })
    .catch(() => {});

  const batchSweepManager = new BatchSweepManager({
    queueScheduler: runtime.queueScheduler,
    comfyClient: runtime.comfyClient,
    processManager: runtime.processManager,
    galleryLibrary: runtime.galleryLibrary,
    compileWorkspaceOnHost,
    resolveSharedDir: () => runtime.queueScheduler.resolveEffectiveSharedDirSync(),
    getCurrentGateMode: () => state.authoritativeGateMode,
    isEnvSwitchInProgress: () => state.envSwitchInProgress,
    onSweepUpdated: (sweep, origin) => {
      broadcastSse('sweep_updated', { sweep, origin });
    },
    onGalleryUpdated: (payload) => {
      broadcastSse('gallery_updated', payload);
    },
  });
  state.batchSweepManagerRef = batchSweepManager;

  let pendingPublicSnapshot: ComfyScratchPublicSettings | undefined;
  const getPublicSettings = (): ComfyScratchPublicSettings =>
    pendingPublicSnapshot ?? {
      ...redactHostSettingsForPublic(settings, adapter.capabilities),
      systemProxyDetected: Boolean(resolveSmartOutboundProxyUrl('https://huggingface.co/')),
    };

  const buildSnapshotPayload = (): Record<string, unknown> => ({
    health: buildHealthSnapshot(),
    publicSettings: getPublicSettings(),
    workspace: state.activeWorkspace,
    workspaceRevision: state.workspaceRevision,
    customPresets: runtime.presetLibrary.getCachedList(),
    storyboard:state.storyboard?.snapshot(),
    galleryEntries: runtime.galleryLibrary.getCachedList(),
    activeSweep: batchSweepManager.getActiveSweep(),
    jobs: runtime.queueScheduler.getJobsSnapshot(),
    idleState: runtime.queueScheduler.getIdlePolicyState(),
    recoveryOffers: runtime.queueScheduler.getRecoveryOffersSnapshot(),
    loraProbe: runtime.loraHub.getLastProbe(),
    loraSearch: runtime.loraHub.getLastSearch(),
    trainingSession: runtime.trainerHub.getActiveSession(),
    bootstrapJob: runtime.bootstrapProvisioner.sanitizeJobForPublic(
      runtime.bootstrapProvisioner.getActiveJob(),
    ),
    customNodeJob: runtime.customNodeManager.sanitizeJobForPublic(
      runtime.customNodeManager.getActiveJob(),
    ),
    twinProfiles: runtime.getTwinProfiles(),
  });
  state.buildSnapshotPayloadRef = buildSnapshotPayload;

  state.storyboard=new StoryboardManager({
    root:persistState?stateStorageDir:path.join(runtime.queueScheduler.resolveEffectiveSharedDirSync(),'plugin-state'),queueScheduler:runtime.queueScheduler,galleryLibrary:runtime.galleryLibrary,compileWorkspaceOnHost,
    current:()=>state.activeWorkspace,gate:()=>state.authoritativeGateMode,revision:()=>state.workspaceRevision,
    publish:s=>broadcastSse('storyboard_updated',s),
    galleryUpdated:payload=>broadcastSse('gallery_updated',payload),
    alignGate:setGateModeOnAst,
    restore(ws) {
      state.activeWorkspace = hydrateWorkspaceForInstalledKreaWeights(ws, settings.comfySharedDir, settings.simulatorMode);
      state.authoritativeGateMode = state.activeWorkspace.gateMode;
      state.workspaceRevision++;
      state.gateModeEpoch++;
      broadcastSse('workspace_updated', {workspace:state.activeWorkspace,workspaceRevision: state.workspaceRevision,
        gateMode:state.authoritativeGateMode,compiled:compileWorkspaceAst(state.activeWorkspace)});
    },
    activate(ws,review){
      if(review){state.authoritativeGateMode='review_first';state.gateModeEpoch++}
      const revision=schedulePersistWorkspace(ws);
      broadcastSse('workspace_updated',{workspace:state.activeWorkspace,workspaceRevision:revision,
        gateMode:state.authoritativeGateMode,compiled:compileWorkspaceAst(state.activeWorkspace)});
    },
  });
  const storyboardReady=persistState && existsSync(path.join(stateStorageDir,'storyboard-tabs.json')) && state.storyboard.execute({action:'list_tabs'},'http_ui').catch(e=>console.error('分镜初始化失败',e));
  const remoteAction = async (args:Record<string,unknown>, ui=false, signal?:AbortSignal) => {
    signal?.throwIfAborted();
    if (args.action==='export_cloud_comfy_bundle') {
      const cloudBundle = await exportCloudComfyBundle(runtime.queueScheduler.resolveEffectiveSharedDirSync(),
        (ui && args.workspace ? args.workspace as ScratchWorkspaceAst : state.activeWorkspace),args.cloudProvider,signal);
      return {cloudBundle,started:false,autoRunExemptBlocked:false,summaryZh:'已导出云端启动包'};
    }
    return withEnvApplyLock(async()=>{
      if (runtime.queueScheduler.hasSketchEnvironmentHold())
        throw Error('请先关闭草图预览并等待临时会话释放');
      if(state.envSwitchInProgress || runtime.queueScheduler.getQueueDepth() || runtime.queueScheduler.getIdleQueueDepth() ||
         runtime.processManager.state==='executing' || batchSweepManager.getActiveSweep()?.status==='running')
        throw Error('请等待队列和环境切换完成');
      state.envSwitchInProgress=true;
      try {
        await runtime.waitForGalleryArchiveIdle();
        if (args.action==='connect_remote_comfy') return await runtime.cloud.connectRemoteComfy(args,ui,signal);
        return await runtime.cloud.teardownRemoteComfy(runtime.comfyClient,args.shutdownCloudInstance===true,signal);
      } finally {
        state.envSwitchInProgress=false;
        broadcastSse('snapshot',buildSnapshotPayload());
      }
    });
  };
  const runMacro = macroActions({
    root:()=>runtime.queueScheduler.resolveEffectiveSharedDirSync(), current:()=>state.activeWorkspace,
    nodes:()=>runtime.customNodeManager.getEnabledNodeIds(),
    publish:customMacros=>broadcastSse('macros_updated',{customMacros}),
    apply(ws) {
      state.authoritativeGateMode='review_first';
      state.gateModeEpoch++;
      const revision=schedulePersistWorkspace(setGateModeOnAst(ws,state.authoritativeGateMode));
      broadcastSse('workspace_updated',{workspace:state.activeWorkspace,workspaceRevision:revision,
        gateMode:state.authoritativeGateMode,compiled:compileWorkspaceAst(state.activeWorkspace)});
    },
  });
  const applyDirector = createDirectorHandler({
    current:()=>state.activeWorkspace,gated:ws=>setGateModeOnAst(ws,state.authoritativeGateMode),
    revision:()=>state.workspaceRevision,epoch:()=>state.gateModeEpoch,input:()=>runtime.processManager.activeInputDir,
    compile:ws=>compileWorkspaceOnHost(ws,{route:'director'}),
    commit(workspace,compiled,changedBlockIds) {
      const revision=schedulePersistWorkspace(workspace);
      broadcastSse('workspace_updated',{workspace:state.activeWorkspace,workspaceRevision:revision,
        gateMode:state.authoritativeGateMode,compiled,changedBlockIds,actionSummaryZh:'更新构图导演板'});
      return revision;
    },
  });
  const library = new ModelStorageLibrary(state);
  const toolDefinitions: readonly ComfyAgentToolDefinition[] = createComfyAgentTools({
    applyDirector,
    storyboard: state.storyboard,
    macroActions:runMacro,
    remoteAction,
    settings,
    comfyClient: runtime.comfyClient,
    processManager: runtime.processManager,
    queueScheduler: runtime.queueScheduler,
    loraHub: runtime.loraHub,
    trainerHub: runtime.trainerHub,
    presetLibrary: runtime.presetLibrary,
    galleryLibrary: runtime.galleryLibrary,
    batchSweepManager,
    bootstrapProvisioner: runtime.bootstrapProvisioner,
    customNodeManager: runtime.customNodeManager,
    inspectEnvironment: () => runtime.inspectEnvironment(),
    scanLocalDistros: (customRootDir) => runtime.scanLocalDistros(customRootDir),
    resolveSharedDir: () => runtime.queueScheduler.resolveEffectiveSharedDirSync(),
    ...(runtimeDeps?.maxWorkflowImportBytes !== undefined
      ? { maxWorkflowImportBytes: runtimeDeps.maxWorkflowImportBytes }
      : {}),
    ...(runtimeDeps?.inspectWorkflow ? { inspectWorkflow: runtimeDeps.inspectWorkflow } : {}),
    getWorkspace: () =>
      state.activeWorkspace.gateMode === state.authoritativeGateMode
        ? state.activeWorkspace
        : setGateModeOnAst(state.activeWorkspace, state.authoritativeGateMode),
    setWorkspace: (nextWorkspace, meta) => {
      if (meta?.source === 'agent_approval_request') {
        const snapshotAst =
          state.activeWorkspace.gateMode === state.authoritativeGateMode
            ? state.activeWorkspace
            : setGateModeOnAst(state.activeWorkspace, state.authoritativeGateMode);
        const snapshotRev = state.workspaceRevision;
        const compiled = compileWorkspaceAst(snapshotAst);
        broadcastSse('workspace_updated', {
          workspace: snapshotAst,
          workspaceRevision: snapshotRev,
          compiled,
          ...(meta?.source ? { source: meta.source } : {}),
          ...(meta?.changedBlockIds ? { changedBlockIds: meta.changedBlockIds } : {}),
          ...(meta?.actionSummaryZh ? { actionSummaryZh: meta.actionSummaryZh } : {}),
          awaitingUserApproval: true,
        });
        return compiled;
      }
      const effShared = runtime.queueScheduler.resolveEffectiveSharedDirSync();
      // Agent tools may NEVER relax an authoritative review_first gate back to auto_run!
      if (meta?.forceReviewFirst) {
        state.authoritativeGateMode = 'review_first';
        state.gateModeEpoch += 1;
      }
      const gatedNext = setGateModeOnAst(nextWorkspace, state.authoritativeGateMode);
      const nextRev = schedulePersistWorkspace(
        hydrateWorkspaceForInstalledKreaWeights(gatedNext, effShared, settings.simulatorMode),
      );
      const committedAst = state.activeWorkspace;
      const compiled = compileWorkspaceAst(committedAst);
      broadcastSse('workspace_updated', {
        workspace: committedAst,
        workspaceRevision: nextRev,
        gateMode: committedAst.gateMode,
        compiled,
        ...(meta?.source ? { source: meta.source } : {}),
        ...(meta?.changedBlockIds ? { changedBlockIds: meta.changedBlockIds } : {}),
        ...(meta?.actionSummaryZh ? { actionSummaryZh: meta.actionSummaryZh } : {}),
        ...(meta?.awaitingUserApproval !== undefined
          ? { awaitingUserApproval: meta.awaitingUserApproval }
          : {}),
      });
      return compiled;
    },
    broadcastSse,
  }).map(tool => library.extend(tool)).map(tool => storyboardReady ? {
    ...tool,
    execute: async (...args: Parameters<ComfyAgentToolDefinition['execute']>) => {
      await storyboardReady;
      return tool.execute(...args);
    },
  } : tool);
  const unregisterTools = adapter.registerAgentTools(toolDefinitions);

  const unsubscribeExternalSettings = adapter.onExternalSettingsChange?.(() => {
    void runtime.processManager.syncPriorityPolicy().catch(() => {});
    runtime.queueScheduler.rescheduleAutoPurge();
    broadcastSse('settings_updated', { settings: getPublicSettings() });
    broadcastSse('snapshot', buildSnapshotPayload());
  });

  const commitStoragePatch = async (
    patch: Partial<ComfyScratchSettings>,
    previous: ComfyScratchSettings,
  ): Promise<void> => {
    const keys = Object.keys(patch) as (keyof ComfyScratchSettings)[];
    if (!keys.length) return;
    try {
      await adapter.storage.writeSettingsPatch(patch);
    } catch (err) {
      // File-backed writes fail atomically. Compensate adapters that mutated before rejecting.
      const current = adapter.storage.readSettings();
      const changed = keys.filter((key) => current[key] !== previous[key]);
      if (changed.length) {
        try {
          await adapter.storage.writeSettingsPatch(Object.fromEntries(changed.map((key) => [key, previous[key]])));
        } catch {
          throw new SettingsValidationError('E_SETTINGS_ROLLBACK_FAILED', '宿主设置写入失败，恢复原设置失败。', 500);
        }
      }
      if (err instanceof PathBoundaryViolationError) throw err;
      throw new SettingsValidationError('E_SETTINGS_PERSIST_FAILED', '宿主设置写入失败，已保留原设置。', 500);
    }
  };

  return {
    state,
    compileWorkspaceOnHost,
    buildHealthSnapshot,
    batchSweepManager,
    getPublicSettings,
    buildSnapshotPayload,
    storyboardReady,
    remoteAction,
    runMacro,
    applyDirector,
    toolDefinitions,
    library,
    unregisterTools,
    unsubscribeExternalSettings,
    commitStoragePatch,
    set pendingPublicSnapshot(next: ComfyScratchPublicSettings | undefined) { pendingPublicSnapshot = next; },
  };
}

export type HostServices = ReturnType<typeof createHostServices>;
