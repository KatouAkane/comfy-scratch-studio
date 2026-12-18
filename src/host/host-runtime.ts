import { extractCleanCutoutPng, renderMangaScreentonePng } from './postprocess-raster.js';
import { expandCustomMacroGroups } from '../compiler/macro-expander.js';
import { CloudComputeHub } from './cloud-compute-hub.js';
import { createHash } from 'node:crypto';
import { renderParallaxWebP } from './webp-motion-synthesizer.js';
import { collectActiveWorkflowTopology } from '../compiler/guardrails.js';
import { accessSync, existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildCustomTwinGpuProfile,
  buildTwinEnvSnapshotManifest,
  findTwinGpuProfileById,
  mergeTwinGpuProfiles,
  normalizeTwinGpuProfile,
  resolveTwinProfileDetectedGpu,
  SANDBOX_DISPLAY_NAME_ZH,
  type BootstrapJobSnapshot,
  type CustomTwinGpuProfileInput,
  type CustomNodeJobSnapshot,
  type DetectedGpuHardwareInfo,
  type DiscoveredDistroCandidate,
  type DiskVolumeSpaceInfo,
  type EnvironmentDiagnosticReport,
  type ScratchWorkspaceAst,
  type SseEventType,
  type TwinGpuProfileId,
  type TwinGpuProfileSpec,
} from '../shared/index.js';
import { redactHostUrlForPublic } from '../core/index.js';
import {
  BootstrapSimulator,
  CustomNodeSimulator,
  DEFAULT_RX9070XT_ENV_SNAPSHOT,
  LoraHubSimulator,
  TrainerCloudSimulator,
  type Rx9070XtSimulator,
} from '../simulator/index.js';
import { BootstrapProvisioner } from './bootstrap-provisioner.js';
import { CustomNodeManager } from './custom-node-manager.js';
import { ComfyClient, scanMergedModelsCatalog } from './comfy-client.js';
import {
  detectLocalGpuHardware,
  formatShortGpuBadgeLabel,
  getDistroKindLabelZh,
  resolveDistroLayout,
  mergeParsedExtraModelPaths,
  resolveDshBundledPython312,
  scanDiskVolumes,
  scanLocalComfyDistributions,
} from './distro-detector.js';
import {
  annotateDistroCandidatesTrust,
  EnvSecurityError,
  type LegacyTrustMigrationReport,
  migrateLegacyTrustRecords,
  OperatorColdStartEnrollmentManager,
  validateLocalFilesystemPath,
} from './env-security.js';
import { extractWorkspaceReferenceInputPath, GalleryLibrary } from './gallery-library.js';
import { LoraHub, resolveSystemEnvProxyUrl, type LoraSourceEndpoints } from './lora-hub.js';
import { canonicalTmpdir, readFileWithinRealRoot } from './network-security.js';
import { PresetLibrary } from './preset-library.js';
import { ProcessManager } from './process-manager.js';
import { QueueScheduler } from './queue-scheduler.js';
import { TrainerHub, WINDOWS_PAGEFILE_BYTES, type TrainerHardwareBaseline } from './trainer-hub.js';
import { SilentDeadlockWatchdog } from './watchdog.js';
import type {
  RuntimeEnvOverrides,
  AppliedEnvOverrideOutcome,
  ResolvedHostSettings,
  HostRuntimeDeps,
  HostRuntimeInstance,
} from './host-settings.js';

export function createHostRuntime(
  local: ResolvedHostSettings,
  deps: HostRuntimeDeps = {},
  callbacks?: {
    readonly onSseBroadcast?: <T>(type: SseEventType, payload: T) => void;
    readonly onStateSnapshotChange?: () => void;
  },
): HostRuntimeInstance {
  let processManagerRef: ProcessManager | null = null;

  const cloud:CloudComputeHub = new CloudComputeHub({
    stateDir:()=>deps.hostStateDir ?? path.join(resolveEffectiveSharedDir(),'plugin-state'),
    trust:()=>local.trustedRemoteComfyOrigins,
    transport:{dnsLookup:deps.dnsLookup,fetchImpl:deps.fetchImpl},
    attach:origin=>processManagerRef!.setRemote(origin,resolveEffectiveSharedDir()),
  });
  const settings:ResolvedHostSettings = Object.create(local,{
    hardwareProfile:{get:()=>cloud.remoteCompute?.backend==='cuda'?'cuda_nvidia':cloud.remoteCompute?.backend==='rocm'?'rocm_rx9070xt':local.hardwareProfile},
    simulatorMode:{get:()=>cloud.remoteCompute ? 'disabled' : local.simulatorMode},
  });
  const comfyClient = new ComfyClient({
    getAuthHeaders:()=>cloud.headers(),
    getBaseUrl: () => (processManagerRef ? processManagerRef.activeBaseUrl : settings.comfyBaseUrl),
    getTrustedRemoteOrigins: () => cloud.trustedRemoteOrigins,
    ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });

  let prepareSimulatorHook: ((sim: Rx9070XtSimulator) => Promise<void>) | null = null;
  let hardwareBaselineResolver: (() => TrainerHardwareBaseline | null) | null = null;

  const processManager = new ProcessManager({
    settings,
    probeReady: (timeoutMs) => comfyClient.probeReady(timeoutMs),
    ...(deps.simulator ? { simulator: deps.simulator } : {}),
    ...(deps.simulatorFactory ? { simulatorFactory: deps.simulatorFactory } : {}),
    prepareSimulatorBeforeStart: async (sim) => {
      await prepareSimulatorHook?.(sim);
    },
    ...(deps.spawner ? { spawner: deps.spawner } : {}),
    ...(deps.processTreeKiller ? { processTreeKiller: deps.processTreeKiller } : {}),
    ...(deps.isPidAlive ? { isPidAlive: deps.isPidAlive } : {}),
    ...(deps.killVerifyTimeoutMs !== undefined
      ? { killVerifyTimeoutMs: deps.killVerifyTimeoutMs }
      : {}),
    ...(deps.prioritySetter ? { prioritySetter: deps.prioritySetter } : {}),
    ...(deps.resolvePythonExecutable
      ? { resolvePythonExecutable: deps.resolvePythonExecutable }
      : {}),
    ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
    ...(deps.executionTrustContext ? { trustContext: deps.executionTrustContext } : {}),
    ...(deps.runtimeTempDir ? { runtimeTempDir: deps.runtimeTempDir } : {}),
    ...(deps.coldStartTimeoutMs !== undefined
      ? { coldStartTimeoutMs: deps.coldStartTimeoutMs }
      : {}),
    ...(deps.restartReadyTimeoutMs !== undefined
      ? { restartReadyTimeoutMs: deps.restartReadyTimeoutMs }
      : {}),
    ...(deps.pollIntervalMs !== undefined ? { pollIntervalMs: deps.pollIntervalMs } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    onStateChange: () => {
      callbacks?.onStateSnapshotChange?.();
    },
  });
  processManagerRef = processManager;

  let queueSchedulerRef: QueueScheduler | null = null;

  const watchdog = new SilentDeadlockWatchdog({
    getSilentThresholdMs: () => settings.watchdogSilentMs,
    forceKillAndRestart: () => processManager.forceKillAndRestart(),
    ...(deps.watchdogCheckIntervalMs !== undefined
      ? { checkIntervalMs: deps.watchdogCheckIntervalMs }
      : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.randomSeedGenerator ? { randomSeedGenerator: deps.randomSeedGenerator } : {}),
    onDeadlockDetected: (info) => {
      queueSchedulerRef?.notifyWatchdogDeadlockDetected(info.jobId);
    },
    onDeadlockRecovered: (info) => {
      queueSchedulerRef?.handleWatchdogDeadlockRecovered({
        jobId: info.jobId,
        offer: info.offer,
        ...(info.deadlockNodeId ? { deadlockNodeId: info.deadlockNodeId } : {}),
      });
    },
    onRecoveryError: (jobId, error) => {
      queueSchedulerRef?.handleWatchdogRecoveryFailed(jobId, error);
    },
  });

  const resolveCurrentDistroLayout = () =>
    resolveDistroLayout({
      comfyInstallDir: settings.comfyInstallDir,
      comfySharedDir: settings.comfySharedDir,
      pythonExecPath: settings.pythonExecPath,
      ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
    });

  const resolveScanPaths = async (layout: ReturnType<typeof resolveDistroLayout>) => {
    const warm = processManager.state === 'ready_idle' || processManager.state === 'executing'
      || processManager.ownershipMode === 'external_attached';
    const runtimePaths = !cloud.remoteCompute && settings.simulatorMode === 'disabled' && warm
      ? await comfyClient.getRuntimeModelPaths().catch(() => null) : null;
    return mergeParsedExtraModelPaths([layout.extraModelPaths, runtimePaths]);
  };

  const resolveEffectiveSharedDir = (): string => {
    const configured = settings.comfySharedDir.trim();
    if (local.simulatorMode !== 'rx9070xt_twin') {
      const layout = resolveCurrentDistroLayout();
      return layout.primaryAssetRoot || configured;
    }
    const isDefaultWindowsPath =
      configured.replace(/\//g, '\\').toLowerCase() === 'e:\\comfy-desktop\\comfyui-shared';
    if (!isDefaultWindowsPath) {
      return configured;
    }
    try {
      accessSync(configured);
      return configured;
    } catch {
      if (deps.autoPersistentSharedDir) {
        return deps.autoPersistentSharedDir;
      }
      return deps.runtimeTempDir
        ? path.join(deps.runtimeTempDir, 'ComfyUI-Shared-Twin')
        : path.join(
            canonicalTmpdir(),
            process.env.VITEST
              ? `dsh-comfy-scratch-shared-twin-${process.pid}`
              : 'dsh-comfy-scratch-shared-twin',
          );
    }
  };

  const galleryLibrary =
    deps.galleryLibrary ??
    new GalleryLibrary({
      resolveSharedDir: resolveEffectiveSharedDir,
      ...(deps.now ? { now: deps.now } : {}),
    });
  const pendingGalleryArchiveTasks = new Set<Promise<void>>();
  const waitForGalleryArchiveIdle = async (): Promise<void> => {
    while (pendingGalleryArchiveTasks.size > 0) {
      await Promise.allSettled([...pendingGalleryArchiveTasks]);
    }
  };

  const archiveSucceededJobToGallery = async (info: {
    readonly job: import('../shared/index.js').QueueJobRecord;
    readonly workspaceSnapshot: ScratchWorkspaceAst;
    readonly outputImages: readonly import('./comfy-client.js').ComfyOutputImageRef[];
    readonly measuredInputImages?: import('./queue-scheduler.js').SubmitWorkspaceParams['measuredInputImages'];
    readonly measuredMasks?: import('./queue-scheduler.js').SubmitWorkspaceParams['measuredMasks'];
  }): Promise<void> => {
    const effectiveShared = path.resolve(resolveEffectiveSharedDir());
    const twinFallbackRoot = deps.runtimeTempDir
      ? path.resolve(deps.runtimeTempDir, 'ComfyUI-Shared-Twin')
      : path.resolve(
          canonicalTmpdir(),
          process.env.VITEST
            ? `dsh-comfy-scratch-shared-twin-${process.pid}`
            : 'dsh-comfy-scratch-shared-twin',
        );
    const autoPersistentRoot = deps.autoPersistentSharedDir
      ? path.resolve(deps.autoPersistentSharedDir)
      : null;
    // Never silently mkdir an explicitly configured non-existent ComfyUI-Shared path on disk;
    // only auto-create the managed temp twin fallback root or DSH zero-config persistent storage root.
    if (
      effectiveShared !== twinFallbackRoot &&
      effectiveShared !== autoPersistentRoot &&
      !existsSync(effectiveShared)
    ) {
      return;
    }
    if (effectiveShared === autoPersistentRoot && !existsSync(effectiveShared)) {
      await mkdir(effectiveShared, { recursive: true });
    }

    const outBuffers: { readonly bytes: Buffer }[] = [];
    const outputDir = path.resolve(processManager.activeOutputDir);
    for (const img of info.outputImages) {
      if (!img.filename || img.filename.includes('..') || img.filename.includes('\0')) continue;
      let loadedBytes: Buffer | null = null;
      try {
        const localRead = !cloud.remoteCompute && await readFileWithinRealRoot(
          outputDir,
          path.resolve(outputDir, img.subfolder ?? '', img.filename),
        );
        if (localRead) loadedBytes = localRead.bytes;
      } catch {
        // Fallback to ComfyUI HTTP view endpoint below
      }
      if (!loadedBytes) {
        try {
          const fetched = await comfyClient.fetchOutputImage({
            filename: img.filename,
            ...(img.subfolder ? { subfolder: img.subfolder } : {}),
            type: img.type ?? 'output',
          });
          loadedBytes = fetched.bytes;
        } catch {
          // ignore unreadable image
        }
      }
      if (loadedBytes && loadedBytes.length > 0) {
        outBuffers.push({ bytes: loadedBytes });
      }
    }
    if (outBuffers.length === 0) return;
    const expandedWorkspace=expandCustomMacroGroups(info.workspaceSnapshot).workspace;
    const active = collectActiveWorkflowTopology(expandedWorkspace).activeBlocks;
    const stage = active.find(b => b.kind === 'image_output_stage')?.params;
    const frozenBytes = async (name?: string, digest?: string) => {
      const root = processManager.activeFrozenInputDir;
      const frozen = name && await readFileWithinRealRoot(root, path.resolve(root, name));
      if (!frozen || 'sha256:' + createHash('sha256').update(frozen.bytes).digest('hex') !== digest) {
        throw new Error('冻结底图缺失或指纹不一致');
      }
      return frozen.bytes;
    };
    const derive = async (label: string, render: () => Buffer | Promise<Buffer>, first = false) => {
      try {
        const bytes = await render();
        if (first) outBuffers.unshift({ bytes });
        else outBuffers.push({ bytes });
      } catch (error) {
        console.warn(label + '生成失败，保留主成图归档', error);
      }
    };
    const primary = outBuffers[0]!.bytes;
    for (const { bytes } of outBuffers.slice()) {
      if (bytes.toString('ascii',1,4) !== 'PNG') continue;
      if (stage?.exportCleanCutout === true) await derive('透明抠图', () => extractCleanCutoutPng(bytes));
      if (stage?.exportMangaScreentone === true) await derive('漫画网点', () =>
        renderMangaScreentonePng(bytes,{lpi:Number(stage.screentoneLpi ?? 45)}));
    }
    const motion = active.find(b => b.kind === 'video_motion_i2v' && b.params.engineMode !== 'wan_i2v');
    if (motion) await derive('视差动效', async () => {
      const ref = info.measuredInputImages?.[motion.id];
      const source = motion.params.sourceImagePath ? await frozenBytes(
        ref?.frozenRelPath ?? String(motion.params.imageFrozenPath ?? ''),
        ref?.fingerprint ?? String(motion.params.imageFingerprint ?? ''),
      ) : primary;
      return renderParallaxWebP(source, motion.params);
    }, true);

    let beforeReferenceImage: { readonly bytes: Buffer } | null = null;
    const refInputPath = extractWorkspaceReferenceInputPath(expandedWorkspace);
    if (refInputPath) {
      const ref = Object.values(info.measuredInputImages ?? {}).find(item => item.sourcePath === refInputPath);
      const mask = active.find(b => b.kind === 'image_load_inpaint_mask' &&
        (b.params.imagePath === refInputPath || b.params.maskPath === refInputPath));
      const measured = mask && info.measuredMasks?.[mask.id];
      try {
        if (measured) {
          beforeReferenceImage = { bytes: await frozenBytes(measured.frozenImageRelPath ?? measured.frozenRelPath,
            measured.imageFingerprint ?? measured.fingerprint) };
        } else if (ref) {
          beforeReferenceImage = { bytes: await frozenBytes(ref.frozenRelPath, ref.fingerprint) };
        } else {
          const inputDir = processManager.activeInputDir;
          const read = await readFileWithinRealRoot(inputDir,path.resolve(inputDir,refInputPath));
          if (read) beforeReferenceImage = { bytes: read.bytes };
        }
      } catch (error) {
        console.warn('对照图读取失败，保留主成图归档', error);
      }
    }

    const archived = await galleryLibrary.recordCompletedJob({
      job: info.job,
      workspaceSnapshot: info.workspaceSnapshot,
      outputImages: outBuffers,
      beforeReferenceImage,
      ...(info.job.beforeReferenceImageUrl
        ? { fallbackBeforeReferenceImageUrl: info.job.beforeReferenceImageUrl }
        : {}),
    });

    callbacks?.onSseBroadcast?.('gallery_updated', {
      entries: archived.allEntries,
      latestEntry: archived.allEntries[0] ?? null,
    });
  };

  const queueScheduler = new QueueScheduler({
    settings,
    comfyClient,
    processManager,
    watchdog,
    getRemoteBackend:()=>cloud.remoteCompute?.backend,
    getVramGb: () => (hardwareBaselineResolver?.()?.vramTotalBytes ?? 0) / 2 ** 30,
    getEnabledNodes: () => customNodeManager.getEnabledNodeIds(),
    resolveSharedDir: resolveEffectiveSharedDir,
    resolveExtraLoraDirs: () => resolveCurrentDistroLayout().extraModelPaths?.lorasDirs ?? [],
    resolveCustomNodesDir: () => {
      if (settings.simulatorMode === 'rx9070xt_twin') {
        return path.join(resolveEffectiveSharedDir(), 'custom_nodes');
      }
      const layout = resolveCurrentDistroLayout();
      const codeDir = layout.comfyCodeDir || settings.comfyInstallDir;
      return codeDir ? path.join(codeDir, 'custom_nodes') : null;
    },
    ...(deps.getCurrentGateMode ? { getCurrentGateMode: deps.getCurrentGateMode } : {}),
    ...(deps.isEnvSwitchInProgress ? { isEnvSwitchInProgress: deps.isEnvSwitchInProgress } : {}),
    ...(deps.cancelConfirmTimeoutMs !== undefined
      ? { cancelConfirmTimeoutMs: deps.cancelConfirmTimeoutMs }
      : {}),
    ...(deps.getSystemIdleMs ? { getSystemIdleMs: deps.getSystemIdleMs } : {}),
    ...(deps.idlePollIntervalMs !== undefined
      ? { idlePollIntervalMs: deps.idlePollIntervalMs }
      : {}),
    ...(deps.now ? { now: deps.now } : {}),
    onJobUpdated: (job) => {
      callbacks?.onSseBroadcast?.('job_progress', {
        job,
        backendState: processManager.state,
        queueDepth: queueScheduler.getQueueDepth(),
        idleQueueDepth: queueScheduler.getIdleQueueDepth(),
      });
    },
    onJobSucceeded: (info) => {
      const task = archiveSucceededJobToGallery(info)
        .catch(error => console.warn('画廊归档失败', error))
        .finally(() => {
          pendingGalleryArchiveTasks.delete(task);
        });
      pendingGalleryArchiveTasks.add(task);
      return task;
    },
    onPreviewFrame: (frame) => {
      callbacks?.onSseBroadcast?.('preview_frame', frame);
    },
    onDeadlockTerminated: (event) => {
      callbacks?.onSseBroadcast?.('watchdog_deadlock', event);
    },
    onVramPurged: (event) => {
      callbacks?.onSseBroadcast?.('vram_purged', event);
    },
    onIdleStateChanged: () => {
      callbacks?.onStateSnapshotChange?.();
    },
  });
  queueSchedulerRef = queueScheduler;

  let ownedLoraSimulator: LoraHubSimulator | null = null;
  let loraSimulatorStartPromise: Promise<LoraSourceEndpoints> | null = null;
  const injectedLoraSim = deps.loraSimulator;

  const resolveLoraEndpoints =
    deps.loraEndpoints || deps.loraFetchImpl
      ? undefined
      : async (): Promise<Partial<LoraSourceEndpoints>> => {
          if (injectedLoraSim) {
            await injectedLoraSim.start();
            return injectedLoraSim.getEndpoints();
          }
          if (settings.simulatorMode !== 'rx9070xt_twin') {
            return {};
          }
          if (!loraSimulatorStartPromise) {
            ownedLoraSimulator = new LoraHubSimulator({
              isOverseasBlocked: () => settings.proxyUrl.trim().length === 0,
              overseasTimeoutDelayMs: Math.max(200, (deps.loraProbeTimeoutMs ?? 1_500) + 250),
            });
            loraSimulatorStartPromise = ownedLoraSimulator
              .start()
              .then(() => ownedLoraSimulator!.getEndpoints());
          }
          return await loraSimulatorStartPromise;
        };

  const loraHub =
    deps.loraHub ??
    new LoraHub({
      extraRoots: () => resolveCurrentDistroLayout().extraModelPaths?.lorasDirs ?? [],
      ...(deps.trendingCacheFilePath ? { trendingCacheFilePath: deps.trendingCacheFilePath } : {}),
      settings,
      resolveSharedDir: resolveEffectiveSharedDir,
      comfyClient,
      isBackendWarm: () =>
        processManager.state === 'ready_idle' || processManager.state === 'executing',
      ...(deps.loraProbeTimeoutMs !== undefined
        ? { probeTimeoutMs: deps.loraProbeTimeoutMs }
        : {}),
      ...(deps.loraSearchTimeoutMs !== undefined
        ? { searchTimeoutMs: deps.loraSearchTimeoutMs }
        : {}),
      ...(deps.loraMaxDownloadBytes !== undefined
        ? { maxDownloadBytes: deps.loraMaxDownloadBytes }
        : {}),
      ...(deps.loraReadTimeoutMs !== undefined
        ? { readTimeoutMs: deps.loraReadTimeoutMs }
        : {}),
      ...(deps.loraEndpoints ? { endpoints: deps.loraEndpoints } : {}),
      ...(resolveLoraEndpoints ? { resolveEndpoints: resolveLoraEndpoints } : {}),
      ...(deps.loraFetchImpl ? { fetchImpl: deps.loraFetchImpl } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
      ...(deps.allowedOutboundOrigins ? { allowedOutboundOrigins: deps.allowedOutboundOrigins } : {}),
      ...(deps.loraFileOps ? { fileOps: deps.loraFileOps } : {}),
      ...(!deps.loraEndpoints && !deps.loraFetchImpl && !deps.dnsLookup && !injectedLoraSim
        ? {
            resolveEnvProxy: (targetUrl?: string) =>
              settings.simulatorMode === 'rx9070xt_twin'
                ? undefined
                : resolveSystemEnvProxyUrl(targetUrl),
          }
        : {}),
      ...(deps.now ? { now: deps.now } : {}),
      onDownloadProgress: (event) => {
        callbacks?.onSseBroadcast?.('lora_download_progress', event);
      },
    });

  let ownedTrainerSimulator: TrainerCloudSimulator | null = null;
  let trainerSimulatorStartPromise: Promise<string> | null = null;
  const injectedTrainerSim = deps.trainerSimulator;

  const resolveTrainerCloudEndpoint =
    deps.trainerCloudWorkerBaseUrl || deps.trainerFetchImpl
      ? undefined
      : async (): Promise<string | null> => {
          if (injectedTrainerSim) {
            const started = await injectedTrainerSim.start();
            return started.baseUrl;
          }
          if (settings.simulatorMode !== 'rx9070xt_twin') {
            return null;
          }
          if (!trainerSimulatorStartPromise) {
            ownedTrainerSimulator = new TrainerCloudSimulator({
              stepDelayMs: 180,
              totalSimTicks: 6,
            });
            trainerSimulatorStartPromise = ownedTrainerSimulator
              .start()
              .then((info) => info.baseUrl);
          }
          return await trainerSimulatorStartPromise;
        };

  const trainerHub =
    deps.trainerHub ??
    new TrainerHub({
      settings,
      resolveSharedDir: resolveEffectiveSharedDir,
      comfyClient,
      isBackendWarm: () =>
        processManager.state === 'ready_idle' || processManager.state === 'executing',
      getHardwareBaseline: () => hardwareBaselineResolver?.() ?? null,
      ...(deps.trainerCloudWorkerBaseUrl
        ? { cloudWorkerBaseUrl: deps.trainerCloudWorkerBaseUrl }
        : {}),
      ...(deps.trainerTrustedCredentialOrigins
        ? { trustedCredentialOrigins: deps.trainerTrustedCredentialOrigins }
        : {}),
      ...(resolveTrainerCloudEndpoint
        ? { resolveCloudWorkerBaseUrl: resolveTrainerCloudEndpoint }
        : {}),
      ...(deps.trainerFetchImpl ? { fetchImpl: deps.trainerFetchImpl } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
      ...(deps.allowedOutboundOrigins ? { allowedOutboundOrigins: deps.allowedOutboundOrigins } : {}),
      ...(deps.trainerFileOps ? { fileOps: deps.trainerFileOps } : {}),
      ...(deps.trainerPollIntervalMs !== undefined
        ? { pollIntervalMs: deps.trainerPollIntervalMs }
        : {}),
      ...(deps.trainerCancelTimeoutMs !== undefined
        ? { cancelTimeoutMs: deps.trainerCancelTimeoutMs }
        : {}),
      ...(deps.trainerMaxArtifactBytes !== undefined
        ? { maxArtifactBytes: deps.trainerMaxArtifactBytes }
        : {}),
      ...(deps.trainerReadTimeoutMs !== undefined
        ? { readTimeoutMs: deps.trainerReadTimeoutMs }
        : {}),
      ...(deps.now ? { now: deps.now } : {}),
      onSessionUpdated: (session) => {
        callbacks?.onSseBroadcast?.('training_status', {
          status: session.status,
          session,
          ticket: session.ticket,
          aiToolkitYaml: session.aiToolkitYaml,
        });
      },
    });

  const presetLibrary = new PresetLibrary({
    resolveSharedDir: resolveEffectiveSharedDir,
    ...(deps.now ? { now: deps.now } : {}),
  });

  let cachedGpuPromise: Promise<DetectedGpuHardwareInfo> | null = null;
  let cachedHostGpuSync: DetectedGpuHardwareInfo | null = null;
  const detectGpuCached = (): Promise<DetectedGpuHardwareInfo> => {
    if (deps.gpuDetector) {
      return deps.gpuDetector().then((gpu) => {
        cachedHostGpuSync = gpu;
        return gpu;
      });
    }
    if (!cachedGpuPromise) {
      const pending = detectLocalGpuHardware()
        .then((gpu) => {
          cachedHostGpuSync = gpu;
          // Never permanently latch `unknown` if a cold-boot CPU spike caused a probe timeout.
          if (gpu.vendor === 'unknown') {
            cachedGpuPromise = null;
          }
          return gpu;
        })
        .catch((err) => {
          cachedGpuPromise = null;
          throw err;
        });
      cachedGpuPromise = pending;
    }
    return cachedGpuPromise;
  };

  const scanDisksFn = (): Promise<readonly DiskVolumeSpaceInfo[]> =>
    deps.diskScanner
      ? deps.diskScanner()
      : scanDiskVolumes(deps.dshHome ? { dshHome: deps.dshHome } : undefined);

  const operatorEnrollmentManager = new OperatorColdStartEnrollmentManager({
    ...(deps.executionTrustContext ? { trustContext: deps.executionTrustContext } : {}),
    ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
  });

  const scanLocalDistros = async (
    customRootDir?: string,
  ): Promise<readonly DiscoveredDistroCandidate[]> => {
    const raw = deps.distroScanner
      ? await deps.distroScanner(customRootDir)
      : await scanLocalComfyDistributions({
          configuredInstallDir: settings.comfyInstallDir,
          configuredSharedDir: settings.comfySharedDir,
          ...(customRootDir ? { customRootDir } : {}),
          ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
        });
    return await annotateDistroCandidatesTrust(raw, deps.executionTrustContext);
  };

  let runtimeOverridesCallback:
    | ((patch: RuntimeEnvOverrides) => Promise<AppliedEnvOverrideOutcome | void>)
    | null = null;
  let ownedBootstrapSimulator: BootstrapSimulator | null = null;
  let bootstrapSimulatorStartPromise: Promise<BootstrapSimulator> | null = null;
  // Only auto-bind `BootstrapSimulator` in synthetic test harnesses (`deps.gpuDetector` / `diskScanner` / `distroScanner` / `simulator`);
  // in real DSH production, clicking "全新安装" from initial sandbox mode MUST deploy real ComfyUI rather than stub files!
  const hasSyntheticEnvDeps = Boolean(
    deps.gpuDetector || deps.diskScanner || deps.distroScanner || deps.simulator,
  );

  const resolveBootstrapSimulator =
    deps.bootstrapSimulator || deps.bootstrapSubprocessRunner || !hasSyntheticEnvDeps
      ? undefined
      : async (): Promise<BootstrapSimulator | null> => {
          if (settings.simulatorMode !== 'rx9070xt_twin') {
            return null;
          }
          if (!bootstrapSimulatorStartPromise) {
            ownedBootstrapSimulator = new BootstrapSimulator();
            bootstrapSimulatorStartPromise = ownedBootstrapSimulator
              .start()
              .then(() => ownedBootstrapSimulator!);
          }
          return await bootstrapSimulatorStartPromise;
        };

  let activeTwinProfileId: TwinGpuProfileId = 'mirror_host_gpu';
  let customTwinProfiles: TwinGpuProfileSpec[] = [];
  let twinProfilesPersistCallback:
    | ((state: {
        readonly activeProfileId: TwinGpuProfileId;
        readonly customProfiles: readonly TwinGpuProfileSpec[];
      }) => Promise<void>)
    | null = null;

  let ownedCustomNodeSimulator: CustomNodeSimulator | null = null;
  let customNodeSimulatorStartPromise: Promise<CustomNodeSimulator> | null = null;
  const resolveCustomNodeSimulator =
    deps.customNodeSimulator || deps.customNodeSubprocessRunner
      ? undefined
      : async (): Promise<CustomNodeSimulator | null> => {
          if (settings.simulatorMode !== 'rx9070xt_twin') {
            return null;
          }
          if (!customNodeSimulatorStartPromise) {
            ownedCustomNodeSimulator = new CustomNodeSimulator();
            customNodeSimulatorStartPromise = ownedCustomNodeSimulator
              .start()
              .then(() => ownedCustomNodeSimulator!);
          }
          return await customNodeSimulatorStartPromise;
        };

  const syncTwinSimulatorSnapshot = async (targetSim?: Rx9070XtSimulator): Promise<void> => {
    if (settings.simulatorMode !== 'rx9070xt_twin') return;
    const sim = targetSim ?? processManager.activeSimulator;
    if (!sim) return;
    const activeProfile = findTwinGpuProfileById(activeTwinProfileId, customTwinProfiles);
    const enabledNodes = await customNodeManager.getEnabledNodeIds().catch(() => []);
    if (
      deps.simulator &&
      activeTwinProfileId === 'mirror_host_gpu' &&
      enabledNodes.length === 0
    ) {
      return;
    }
    const hostGpu =
      activeProfile.profileId === 'mirror_host_gpu'
        ? await detectGpuCached().catch(() => undefined)
        : undefined;
    const nextManifest = buildTwinEnvSnapshotManifest({
      profile: activeProfile,
      baseSnapshot: deps.simulator ? sim.getEnvSnapshot() : DEFAULT_RX9070XT_ENV_SNAPSHOT,
      ...(hostGpu ? { hostDetectedGpu: hostGpu } : {}),
      enabledCustomNodeIds: enabledNodes,
    });
    await sim.loadEnvSnapshot(nextManifest);
    sim.injectHipTileCrash(activeProfile.hipTileCrashStrict);
  };

  prepareSimulatorHook = async (sim) => {
    await syncTwinSimulatorSnapshot(sim);
  };

  hardwareBaselineResolver = (): TrainerHardwareBaseline | null => {
    const remote = cloud.remoteCompute;
    if (remote) return {gpuName:remote.gpuName,vramTotalBytes:remote.vramTotalBytes,pagefileTotalBytes:0};
    if (settings.simulatorMode !== 'rx9070xt_twin') {
      if (cachedHostGpuSync && cachedHostGpuSync.vramTotalBytes > 0) {
        return {
          gpuName: cachedHostGpuSync.modelName,
          vramTotalBytes: cachedHostGpuSync.vramTotalBytes,
          pagefileTotalBytes:
            cachedHostGpuSync.pagefileTotalBytes ?? WINDOWS_PAGEFILE_BYTES,
        };
      }
      return null;
    }
    const activeProfile = findTwinGpuProfileById(activeTwinProfileId, customTwinProfiles);
    if (deps.simulator && activeTwinProfileId === 'mirror_host_gpu') {
      const snap = deps.simulator.getEnvSnapshot();
      return {
        gpuName: snap.gpuDeviceName,
        vramTotalBytes: snap.vramTotalBytes,
        pagefileTotalBytes: snap.pagefileTotalBytes,
      };
    }
    const effGpu = resolveTwinProfileDetectedGpu(
      activeProfile,
      cachedHostGpuSync ?? undefined,
    );
    return {
      gpuName: effGpu.modelName,
      vramTotalBytes: effGpu.vramTotalBytes,
      pagefileTotalBytes: effGpu.pagefileTotalBytes ?? activeProfile.pagefileTotalBytes,
    };
  };

  const customNodeManager =
    deps.customNodeManager ??
    new CustomNodeManager({
      getGithubMirrorPrefix: () => settings.githubMirrorPrefix ?? '',
      getTargetEnvironment: () => {
        const isSim = settings.simulatorMode === 'rx9070xt_twin';
        if (isSim) {
          const twinRoot = resolveEffectiveSharedDir();
          return {
            simulatorMode: 'rx9070xt_twin',
            comfyCodeDir: twinRoot,
            customNodesDir: path.join(twinRoot, 'custom_nodes'),
            pythonExecPath: '',
            pythonExists: true,
            detectedTorchVersion: findTwinGpuProfileById(
              activeTwinProfileId,
              customTwinProfiles,
            ).pytorchVersion,
            proxyUrl: settings.proxyUrl,
          };
        }
        const layout = resolveCurrentDistroLayout();
        const codeDir = layout.comfyCodeDir || settings.comfyInstallDir;
        return {
          simulatorMode: 'disabled',
          comfyCodeDir: codeDir,
          pinnedImpactAtStart: processManager.pinnedImpactAtStart,
          customNodesDir: path.join(codeDir, 'custom_nodes'),
          pythonExecPath: layout.pythonExecPath,
          pythonExists: layout.pythonExists,
          detectedTorchVersion: layout.detectedTorchVersion,
          proxyUrl: settings.proxyUrl,
        };
      },
      queryRuntimeObjectInfo: async () => {
        const warm =
          processManager.state === 'ready_idle' || processManager.state === 'executing';
        if (!warm) return null;
        return await comfyClient.getObjectInfo().catch(() => null);
      },
      onInstalledNodesChanged: async () => {
        await syncTwinSimulatorSnapshot();
        callbacks?.onStateSnapshotChange?.();
      },
      onProgress: (snap: CustomNodeJobSnapshot) => {
        callbacks?.onSseBroadcast?.(
          'custom_nodes_progress',
          customNodeManager.sanitizeJobForPublic(snap),
        );
      },
      ...(deps.customNodeSimulator ? { simulator: deps.customNodeSimulator } : {}),
      ...(resolveCustomNodeSimulator ? { resolveSimulator: resolveCustomNodeSimulator } : {}),
      ...(deps.customNodeSubprocessRunner
        ? { subprocessRunner: deps.customNodeSubprocessRunner }
        : {}),
      ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
      ...(deps.executionTrustContext ? { trustContext: deps.executionTrustContext } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
      ...(deps.allowedOutboundOrigins ? { allowedOutboundOrigins: deps.allowedOutboundOrigins } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });

  const resolveEffectiveGpuForCatalog = async (): Promise<DetectedGpuHardwareInfo> => {
    const hostGpu = await detectGpuCached();
    if (settings.simulatorMode !== 'rx9070xt_twin') {
      return hostGpu;
    }
    const profile = findTwinGpuProfileById(activeTwinProfileId, customTwinProfiles);
    return resolveTwinProfileDetectedGpu(profile, hostGpu);
  };

  const bootstrapProvisioner =
    deps.bootstrapProvisioner ??
    new BootstrapProvisioner({
      getGithubMirrorPrefix: () => settings.githubMirrorPrefix ?? '',
      getProxyUrl: () => settings.proxyUrl,
      detectGpu: resolveEffectiveGpuForCatalog,
      detectHostGpu: detectGpuCached,
      getDefaultTargetRoot: async () => {
        const vols = await scanDisksFn();
        const rec = vols.find((v) => v.recommended) ?? vols[0];
        if (rec) return rec.defaultInstallRoot;
        return deps.runtimeTempDir
          ? path.join(deps.runtimeTempDir, 'dsh-comfy-local')
          : path.join(os.homedir(), '.dsh', 'storages', 'comfy-local');
      },
      getCurrentActiveAssetRoot: resolveEffectiveSharedDir,
      getInstalledModelFiles: async (assetRootDir) => {
        const layout = resolveCurrentDistroLayout();
        const isSameAssetRoot =
          path.resolve(assetRootDir).toLowerCase() ===
          path.resolve(resolveEffectiveSharedDir()).toLowerCase();
        const cat = await scanMergedModelsCatalog(assetRootDir, {
          ...(isSameAssetRoot && settings.simulatorMode !== 'rx9070xt_twin'
            ? {
                comfyCodeDir: layout.comfyCodeDir,
                extraModelPaths: await resolveScanPaths(layout),
              }
            : {}),
        });
        return {
          checkpoints: cat.checkpoints,
          unetModels: cat.unetModels,
          clipModels: cat.clipModels,
          vaeModels: cat.vaeModels,
          upscaleModels: cat.upscaleModels,
          clipVisionModels: cat.clipVisionModels,
          ipadapterModels: cat.ipadapterModels,
          controlnetModels: cat.controlnetModels,
        };
      },
      onActivateProvisionedEnv: async (provisioned) => {
        if (
          provisioned.pythonExecPath &&
          !provisioned.simulated &&
          runtimeOverridesCallback
        ) {
          await runtimeOverridesCallback({
            simulatorMode: 'disabled',
            comfyInstallDir: provisioned.comfyCodeDir,
            comfySharedDir: provisioned.primaryAssetRoot,
            pythonExecPath: provisioned.pythonExecPath,
            hardwareProfile: provisioned.hardwareProfile,
          });
        } else {
          callbacks?.onStateSnapshotChange?.();
        }
      },
      onProgress: (snap: BootstrapJobSnapshot) => {
        callbacks?.onSseBroadcast?.(
          'bootstrap_progress',
          bootstrapProvisioner.sanitizeJobForPublic(snap),
        );
      },
      ...(deps.bootstrapSimulator ? { simulator: deps.bootstrapSimulator } : {}),
      ...(resolveBootstrapSimulator ? { resolveSimulator: resolveBootstrapSimulator } : {}),
      ...(deps.bootstrapSubprocessRunner
        ? { subprocessRunner: deps.bootstrapSubprocessRunner }
        : {}),
      ...(deps.dshHome ? { dshHome: deps.dshHome } : {}),
      ...(deps.hostStateDir ? { hostStateDir: deps.hostStateDir } : {}),
      ...(deps.executionTrustContext ? { trustContext: deps.executionTrustContext } : {}),
      ...(deps.dnsLookup ? { dnsLookup: deps.dnsLookup } : {}),
      ...(deps.allowedOutboundOrigins ? { allowedOutboundOrigins: deps.allowedOutboundOrigins } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });

  const inspectEnvironment = async (): Promise<EnvironmentDiagnosticReport> => {
    if (settings.simulatorMode === 'disabled') {
      await processManager.probeExternalAttach(700).catch(() => false);
    }

    const [hostGpu, diskVolumes, distros, installedCustomNodes] = await Promise.all([
      detectGpuCached(),
      scanDisksFn(),
      scanLocalDistros().catch(() => [] as readonly DiscoveredDistroCandidate[]),
      customNodeManager.listNodes().catch(() => []),
    ]);

    const layout = resolveCurrentDistroLayout();
    const isSim = settings.simulatorMode === 'rx9070xt_twin';
    const activeTwinProfile = findTwinGpuProfileById(activeTwinProfileId, customTwinProfiles);
    const gpu = isSim ? resolveTwinProfileDetectedGpu(activeTwinProfile, hostGpu) : hostGpu;
    if (isSim) {
      await syncTwinSimulatorSnapshot().catch(() => {});
    }
    const effectiveAssetRoot = resolveEffectiveSharedDir();
    const backendWarm =
      processManager.state === 'ready_idle' || processManager.state === 'executing';

    const extraModelPaths = isSim ? null : await resolveScanPaths(layout);
    const catalog = await comfyClient.discoverModels(effectiveAssetRoot, {
      queryObjectInfo: backendWarm,
      ...(!isSim
        ? {
            comfyCodeDir: layout.comfyCodeDir,
            extraModelPaths,
          }
        : {}),
    });

    const bundledPy = resolveDshBundledPython312(deps.dshHome);
    const effectiveHw = isSim ? gpu.recommendedProfile : settings.hardwareProfile;
    const ownershipMode = processManager.ownershipMode;
    const distroKind = isSim ? 'simulator_twin' : layout.distroKind;
    const distroLabelZh = getDistroKindLabelZh(distroKind);
    const gpuLabel = isSim
      ? `${formatShortGpuBadgeLabel(gpu)} · ${SANDBOX_DISPLAY_NAME_ZH}`
      : gpu.vendor !== 'unknown'
        ? formatShortGpuBadgeLabel(gpu)
        : effectiveHw === 'cuda_nvidia'
          ? 'NVIDIA CUDA'
          : 'AMD ROCm';

    const krea2Ready =
      isSim ||
      (catalog.unetModels.length > 0 &&
        catalog.clipModels.length > 0 &&
        catalog.vaeModels.length > 0);
    const illustriousReady = isSim || catalog.checkpoints.length > 0;

    const warningsZh: string[] = [];
    const tipsZh: string[] = [];

    if (!isSim && ownershipMode !== 'external_attached') {
      if (!layout.mainPyExists) {
        warningsZh.push(
          `当前配置的 ComfyUI 目录未找到 main.py（${settings.comfyInstallDir}），可在「接入已有整合包」或「一键自动部署」中修复。`,
        );
      } else if (!layout.pythonExists) {
        warningsZh.push(
          `未找到匹配的 Python 解释器（${layout.pythonExecPath}），请检查整合包完整性或使用一键自动部署。`,
        );
      }
    }

    if (ownershipMode === 'external_attached') {
      tipsZh.push(
        `已和平附着外部运行实例（${processManager.activeBaseUrl}）：空闲仅发送 POST /free 释放显存，退出 DSH 绝不关闭你的启动器。`,
      );
    } else if (isSim && distros.length > 0) {
      tipsZh.push(
        `检测到本机已有 ${distros.length} 个 ComfyUI 环境（含 ${distros[0]!.labelZh}），支持 0 流量一键无损接入。`,
      );
    } else if (isSim && gpu.canBootstrapLocal) {
      tipsZh.push(
        `检测到 ${gpu.modelName}，支持复用 DSH 内置 Python 3.12 一键部署本地真机环境并按需下载精选底座。`,
      );
    }

    if (extraModelPaths && extraModelPaths.allRoots.length > 0) {
      tipsZh.push(
        `已合并读取 extra_model_paths.yaml 中的 ${extraModelPaths.allRoots.length} 个外部共享模型目录。`,
      );
    }

    return {
      checkedAt: new Date(deps.now ? deps.now() : Date.now()).toISOString(),
      simulatorMode: settings.simulatorMode,
      configuredHardwareProfile: settings.configuredHardwareProfile,
      effectiveHardwareProfile: effectiveHw,
      ownershipMode,
      backendState: processManager.state,
      distroKind,
      distroLabelZh,
      gpuLabel,
      detectedGpu: gpu,
      hostPhysicalGpu: hostGpu,
      diskVolumes,
      dshBundledPythonPath: bundledPy,
      dshBundledPythonReady: Boolean(bundledPy),
      comfyBaseUrl: redactHostUrlForPublic(settings.comfyBaseUrl),
      externalEndpointReachable: ownershipMode === 'external_attached',
      comfyCodeDir: layout.comfyCodeDir,
      mainPyExists: layout.mainPyExists,
      pythonExecPath: layout.pythonExecPath,
      pythonExists: layout.pythonExists,
      primaryAssetRoot: effectiveAssetRoot,
      inPlaceAssetMode: !isSim && layout.inPlaceAssetMode,
      extraModelPathsFile: extraModelPaths?.configPath ?? null,
      mergedExtraRoots: extraModelPaths?.allRoots ?? [],
      detectedTorchBackend: layout.detectedTorchBackend,
      detectedTorchVersion: layout.detectedTorchVersion,
      modelCounts: {
        checkpoints: catalog.checkpoints.length,
        unet: catalog.unetModels.length,
        clip: catalog.clipModels.length,
        vae: catalog.vaeModels.length,
        loras: catalog.loras.length,
        upscaleModels: catalog.upscaleModels.length,
        controlnet: catalog.controlnetModels.length,
      },
      installedModelFiles: {
        checkpoints: catalog.checkpoints,
        unetModels: catalog.unetModels,
        clipModels: catalog.clipModels,
        vaeModels: catalog.vaeModels,
        loras: catalog.loras,
        upscaleModels: catalog.upscaleModels,
        controlnetModels: catalog.controlnetModels,
        clipVisionModels: catalog.clipVisionModels,
        ipadapterModels: catalog.ipadapterModels,
      },
      krea2Ready,
      illustriousReady,
      discoveredDistrosCount: distros.length,
      activeTwinProfileId: activeTwinProfile.profileId,
      activeTwinProfileLabelZh: activeTwinProfile.labelZh,
      installedCustomNodes,
      warningsZh,
      tipsZh,
    };
  };

  const applyEnvironmentOverridesWithCatalog = async (
    patch: RuntimeEnvOverrides,
  ): Promise<AppliedEnvOverrideOutcome> => {
    if (runtimeOverridesCallback) {
      const outcome = await runtimeOverridesCallback(patch);
      if (outcome && outcome.report) {
        return outcome;
      }
    }
    const report = await inspectEnvironment();
    const { packs } = await bootstrapProvisioner.getHydratedCatalog({
      targetAssetRoot: report.primaryAssetRoot,
    });
    return { report, curatedPacks: packs };
  };

  const applyEnvironmentOverrides = async (
    patch: RuntimeEnvOverrides,
  ): Promise<EnvironmentDiagnosticReport> => {
    const outcome = await applyEnvironmentOverridesWithCatalog(patch);
    return outcome.report;
  };

  const getTwinProfilesLive = () => {
    const current = findTwinGpuProfileById(activeTwinProfileId, customTwinProfiles);
    return {
      activeProfileId: current.profileId,
      profiles: mergeTwinGpuProfiles(customTwinProfiles),
    };
  };

  const selectTwinProfile = async (
    profileId: TwinGpuProfileId,
  ): Promise<EnvironmentDiagnosticReport> => {
    const matched = mergeTwinGpuProfiles(customTwinProfiles).find(
      (p) => p.profileId === profileId,
    );
    if (!matched) {
      throw Object.assign(new Error(`未知的仿真显卡画像 ID：${profileId}`), { status: 400 });
    }
    activeTwinProfileId = matched.profileId;
    await syncTwinSimulatorSnapshot();
    await twinProfilesPersistCallback?.({
      activeProfileId: activeTwinProfileId,
      customProfiles: customTwinProfiles,
    });
    const report = await inspectEnvironment();
    callbacks?.onSseBroadcast?.('env_updated', { report });
    callbacks?.onStateSnapshotChange?.();
    return report;
  };

  const saveCustomTwinProfile = async (input: CustomTwinGpuProfileInput) => {
    const created = buildCustomTwinGpuProfile(input);
    customTwinProfiles = [
      ...customTwinProfiles.filter((p) => p.profileId !== created.profileId),
      created,
    ];
    activeTwinProfileId = created.profileId;
    await syncTwinSimulatorSnapshot();
    await twinProfilesPersistCallback?.({
      activeProfileId: activeTwinProfileId,
      customProfiles: customTwinProfiles,
    });
    const report = await inspectEnvironment();
    callbacks?.onSseBroadcast?.('env_updated', { report });
    callbacks?.onStateSnapshotChange?.();
    return {
      created,
      profiles: mergeTwinGpuProfiles(customTwinProfiles),
      report,
    };
  };

  const deleteCustomTwinProfile = async (profileId: TwinGpuProfileId) => {
    const target = customTwinProfiles.find((p) => p.profileId === profileId);
    if (!target) {
      throw Object.assign(new Error('仅可删除用户自定义的仿真显卡画像（内置预设不可删除）。'), {
        status: 400,
      });
    }
    customTwinProfiles = customTwinProfiles.filter((p) => p.profileId !== profileId);
    if (activeTwinProfileId === profileId) {
      activeTwinProfileId = 'mirror_host_gpu';
    }
    await syncTwinSimulatorSnapshot();
    await twinProfilesPersistCallback?.({
      activeProfileId: activeTwinProfileId,
      customProfiles: customTwinProfiles,
    });
    const report = await inspectEnvironment();
    callbacks?.onSseBroadcast?.('env_updated', { report });
    callbacks?.onStateSnapshotChange?.();
    return {
      profiles: mergeTwinGpuProfiles(customTwinProfiles),
      activeProfileId: activeTwinProfileId,
      report,
    };
  };

  // Expose internal registration hook so `apply()` can bind persistent `env-overrides.json` & `twin-profiles-state.json`
  (
    bootstrapProvisioner as unknown as {
      __bindRuntimeOverrides?: (
        cb: (patch: RuntimeEnvOverrides) => Promise<AppliedEnvOverrideOutcome | void>,
      ) => void;
    }
  ).__bindRuntimeOverrides = (cb) => {
    runtimeOverridesCallback = cb;
  };

  const reverifyLegacyTrustCredentials = async (options?: {
    readonly releaseArchivePath?: string;
    readonly fetchOfficialRelease?: boolean;
    readonly expectedReleaseSha256?: string;
  }): Promise<LegacyTrustMigrationReport> => {
    const stateDir = deps.executionTrustContext?.hostStateDir ?? deps.hostStateDir;
    if (!stateDir?.trim()) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '宿主未配置可信凭据存储目录，无法执行旧版凭据升级核验。',
      );
    }
    const extraArchivePaths: string[] = [];
    const extraArchiveBuffers: Buffer[] = [];
    if (options?.releaseArchivePath?.trim()) {
      const validZip = await validateLocalFilesystemPath(options.releaseArchivePath.trim(), {
        labelZh: 'ComfyUI 发行归档文件',
        requireExists: true,
        expectKind: 'file',
      });
      extraArchivePaths.push(validZip.realPath);
    }
    if (options?.fetchOfficialRelease === true) {
      const verifiedZip = await bootstrapProvisioner.fetchVerifiedOfficialReleaseArchive({
        ...(options.expectedReleaseSha256?.trim()
          ? { expectedSha256: options.expectedReleaseSha256.trim() }
          : {}),
      });
      extraArchiveBuffers.push(verifiedZip);
    }
    return await migrateLegacyTrustRecords(stateDir, {
      ...(deps.executionTrustContext ? { trustContext: deps.executionTrustContext } : {}),
      ...(extraArchivePaths.length > 0 ? { verifiedReleaseArchivePaths: extraArchivePaths } : {}),
      ...(extraArchiveBuffers.length > 0 ? { verifiedReleaseArchives: extraArchiveBuffers } : {}),
    });
  };

  const instance: HostRuntimeInstance & {
    __hydrateTwinState?: (state: {
      readonly activeProfileId?: TwinGpuProfileId;
      readonly customProfiles?: readonly TwinGpuProfileSpec[];
      readonly onPersist?: (next: {
        readonly activeProfileId: TwinGpuProfileId;
        readonly customProfiles: readonly TwinGpuProfileSpec[];
      }) => Promise<void>;
    }) => void;
  } = {
    cloud,
    settings,
    comfyClient,
    processManager,
    watchdog,
    queueScheduler,
    loraHub,
    trainerHub,
    presetLibrary,
    galleryLibrary,
    bootstrapProvisioner,
    customNodeManager,
    operatorEnrollmentManager,
    waitForGalleryArchiveIdle,
    getTwinProfiles: getTwinProfilesLive,
    selectTwinProfile,
    saveCustomTwinProfile,
    deleteCustomTwinProfile,
    inspectEnvironment,
    scanLocalDistros,
    applyEnvironmentOverrides,
    applyEnvironmentOverridesWithCatalog,
    reverifyLegacyTrustCredentials,
    __hydrateTwinState(state) {
      if (Array.isArray(state.customProfiles)) {
        customTwinProfiles = state.customProfiles
          .filter((item) => Boolean(item && item.profileId && item.modelName))
          .map((item) => normalizeTwinGpuProfile({ ...item, builtin: false }));
      }
      if (state.activeProfileId) {
        activeTwinProfileId = findTwinGpuProfileById(
          state.activeProfileId,
          customTwinProfiles,
        ).profileId;
      }
      if (state.onPersist) {
        twinProfilesPersistCallback = state.onPersist;
      }
      if (processManager.activeSimulator) {
        void syncTwinSimulatorSnapshot().catch(() => {});
      }
    },
    async dispose(): Promise<void> {
      let workspacePersistError: unknown = null;
      try {
        await deps.flushWorkspacePersistence?.({ throwOnError: true });
      } catch (err) {
        workspacePersistError = err;
      }
      await waitForGalleryArchiveIdle().catch(() => {});
      await bootstrapProvisioner.cancelActiveBootstrap().catch(() => null);
      await customNodeManager.waitForIdle().catch(() => null);
      trainerHub.dispose();
      watchdog.dispose();
      await queueScheduler.dispose();
      await processManager.stop();
      if (ownedLoraSimulator) {
        await ownedLoraSimulator.stop();
        ownedLoraSimulator = null;
      }
      if (ownedTrainerSimulator) {
        await ownedTrainerSimulator.stop();
        ownedTrainerSimulator = null;
      }
      if (ownedBootstrapSimulator) {
        await ownedBootstrapSimulator.stop();
        ownedBootstrapSimulator = null;
      }
      if (ownedCustomNodeSimulator) {
        await ownedCustomNodeSimulator.stop();
        ownedCustomNodeSimulator = null;
      }
      if (workspacePersistError !== null) {
        throw workspacePersistError;
      }
    },
  };
  return instance;
}
