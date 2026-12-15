import { exportCloudComfyBundle } from './cloud-compute-hub.js';
export * from './cloud-compute-hub.js';
import { createDirectorHandler, StaleDirectorEdit } from './director-route.js';
import { expandCustomMacroGroups } from '../compiler/macro-expander.js';
import { macroRoutes, macroActions } from './macro-library.js';
export * from './macro-library.js';
export * from '../compiler/csrecipe-codec.js';
import { renderMotionRequest } from './motion-route.js';
import { referenceInputs } from '../compiler/creative-guards.js';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, statSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import {
  buildPresetWorkspaceAst,
  exportAnnotatedLiteGraphJson,
  collectActiveWorkflowTopology,
  compileWorkspaceAst,
  isHardwareTierId,
  QUICK_STYLE_PRESETS,
  SweepPlanError,
  WorkflowInspectError,
} from '../compiler/index.js';
import {
  findTwinGpuProfileById,
  isBootstrapModelPackId,
  isGpuArchitectureFamily,
  resolveTwinProfileDetectedGpu,
  type BootstrapModelPackId,
  type ComfyScratchPublicSettings,
  type DetectedGpuHardwareInfo,
  type ExecutionGateMode,
  type HealthSnapshotPayload,
  type QuickStylePresetId,
  type ScratchWorkspaceAst,
  type SseEventEnvelope,
  type SseEventType,
  type StagePopoutInfoPayload,
  type TwinGpuProfileId,
  type TwinGpuProfileSpec,
} from '../shared/index.js';
import {
  redactHostSettingsForPublic,
  SettingsValidationError,
  validateAndNormalizeSettingsPatch,
  type ComfyAgentToolDefinition,
  type ComfyHostAdapter,
  type ComfyScratchSettings,
} from '../core/index.js';
import { BatchSweepError, BatchSweepManager } from './batch-sweep-manager.js';
import { assertOutboundUrlAllowed } from './network-security.js';
import { BootstrapError, resolveSmartOutboundProxyUrl } from './bootstrap-provisioner.js';
import { CustomNodeError } from './custom-node-manager.js';
import { formatShortGpuBadgeLabel, getDistroKindLabelZh, resolveDistroLayout } from './distro-detector.js';
import { GgufSecurityError } from './gguf-security.js';
import {
  EnvSecurityError,
  type ExecutionTrustContext,
  resolveAndValidateComfyDestination,
  validateComfyBaseUrl,
  validateLocalFilesystemPath,
  validateLocalFilesystemPathSync,
  verifyTrustedComfyLayout,
  verifyTrustedPythonInterpreter,
} from './env-security.js';
import { GalleryLibraryError } from './gallery-library.js';
import { LoraHubError } from './lora-hub.js';
import { measureWorkspaceInpaintMasks, measureWorkspaceInputImages } from './mask-inspector.js';
import {
  isAllowedWriteRequestHeaders,
  PathBoundaryViolationError,
  withFileCommitLock,
  writeFileAtomicallyWithinRealRoot,
} from './network-security.js';
import { PresetLibraryError } from './preset-library.js';
import { SameSeedForbiddenError, type QueueLane } from './queue-scheduler.js';
import { renderStandaloneStageHtml } from './stage-page.js';
import { createComfyAgentTools } from './tools.js';
import { TrainerHubError } from './trainer-hub.js';
import {
  PLUGIN_VERSION,
  API_PREFIX,
  name,
  type RuntimeEnvOverrides,
  type AppliedEnvOverrideOutcome,
  type HostPluginRawConfig,
  type HostRuntimeDeps,
  type MountedComfyScratchHost,
  type HostRuntimeInstance,
  liveValue,
  createHostSettingsReader,
} from './host-settings.js';
import { createHostRuntime } from './host-runtime.js';
import {
  WRITE_METHODS,
  SSE_REPLAY_BUFFER_LIMIT,
  MAX_SSE_CLIENTS,
  REPLAYABLE_ALERT_EVENTS,
  sendJson,
  readJsonBody,
  parseUrl,
  isScratchWorkspaceCandidate,
  parseBatchSweepRequestBody,
  hydrateWorkspaceForInstalledKreaWeights,
  formatDetectedNvidiaGpuLabel,
} from './http-helpers.js';
import { createDshHostAdapter } from './dsh-host-adapter.js';
import { handleAssetRoute } from './asset-routes.js';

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

/**
 * Host-agnostic Comfy Scratch Studio runtime & HTTP/SSE/Tools mountpoint (T021-A).
 * Zero dependency on `@deepseek-ai/cordis` or `@deepseek-ai/schemastery`: works identically
 * across DSH, Antigravity MCP App, generic MCP hosts, and standalone desktop hosts.
 */
export function mountComfyScratchHost(
  adapter: ComfyHostAdapter,
  runtimeDeps?: HostRuntimeDeps,
): MountedComfyScratchHost & { getActiveSweep: BatchSweepManager['getActiveSweep'] } {
  const stateStorageDir = adapter.storage.stateDir;
  const autoPersistentSharedDir = adapter.storage.fallbackSharedDir.trim()
    ? adapter.storage.fallbackSharedDir.trim()
    : undefined;
  const persistState = adapter.storage.persistState !== false;
  const overridesFilePath = path.join(stateStorageDir, 'env-overrides.json');

  let envOverrides: RuntimeEnvOverrides = {};
  if (existsSync(overridesFilePath)) {
    try {
      const parsed = JSON.parse(readFileSync(overridesFilePath, 'utf8')) as Partial<RuntimeEnvOverrides>;
      if (parsed && typeof parsed === 'object') {
        const sanitized: RuntimeEnvOverrides = {};
        if (parsed.simulatorMode === 'disabled' || parsed.simulatorMode === 'rx9070xt_twin') {
          sanitized.simulatorMode = parsed.simulatorMode;
        }
        if (
          parsed.hardwareProfile === 'auto' ||
          parsed.hardwareProfile === 'cuda_nvidia' ||
          parsed.hardwareProfile === 'rocm_rx9070xt'
        ) {
          sanitized.hardwareProfile = parsed.hardwareProfile;
        }
        if (typeof parsed.comfyInstallDir === 'string' && parsed.comfyInstallDir.trim()) {
          try {
            sanitized.comfyInstallDir = validateLocalFilesystemPathSync(parsed.comfyInstallDir, {
              labelZh: 'ComfyUI 安装目录',
              requireExists: false,
            }).realPath;
          } catch {
            // ignore corrupted persisted path
          }
        }
        if (typeof parsed.comfySharedDir === 'string' && parsed.comfySharedDir.trim()) {
          try {
            sanitized.comfySharedDir = validateLocalFilesystemPathSync(parsed.comfySharedDir, {
              labelZh: '共享模型目录',
              requireExists: false,
            }).realPath;
          } catch {
            // ignore corrupted persisted path
          }
        }
        if (typeof parsed.pythonExecPath === 'string' && parsed.pythonExecPath.trim()) {
          try {
            const validatedPy = validateLocalFilesystemPathSync(parsed.pythonExecPath, {
              labelZh: 'Python 解释器',
              requireExists: false,
              allowLeafSymlinkOnPosix: true,
            });
            sanitized.pythonExecPath =
              process.platform === 'win32' ? validatedPy.realPath : validatedPy.resolvedPath;
          } catch {
            // ignore corrupted persisted python path
          }
        }
        let persistedApprovedRemote: string | undefined;
        if (typeof parsed.approvedRemoteComfyOrigin === 'string' && parsed.approvedRemoteComfyOrigin.trim()) {
          try {
            persistedApprovedRemote = validateComfyBaseUrl(parsed.approvedRemoteComfyOrigin, {
              allowRemote: true,
            }).origin;
            sanitized.approvedRemoteComfyOrigin = persistedApprovedRemote;
          } catch {
            // ignore malformed remote origin
          }
        }
        if (typeof parsed.comfyBaseUrl === 'string' && parsed.comfyBaseUrl.trim()) {
          try {
            sanitized.comfyBaseUrl = validateComfyBaseUrl(parsed.comfyBaseUrl, {
              ...(persistedApprovedRemote
                ? { trustedRemoteOrigins: new Set([persistedApprovedRemote]) }
                : {}),
            }).normalizedUrl;
          } catch {
            // ignore corrupted or unapproved remote URL
          }
        }
        envOverrides = sanitized;
      }
    } catch {
      envOverrides = {};
    }
  }

  let detectedGpuSnapshot: DetectedGpuHardwareInfo | null = null;
  let detectedCudaGpuLabel: string | null = null;
  let cachedHasLocalDistro = false;

  const settings = createHostSettingsReader(undefined, {
    getOverrides: () => envOverrides,
    getDetectedGpu: () => detectedGpuSnapshot,
    readStorageSettings: () => adapter.storage.readSettings(),
    ...(runtimeDeps?.dshHome ? { dshHome: runtimeDeps.dshHome } : {}),
    ...(runtimeDeps?.trustedStaticComfyBaseUrl
      ? { trustedStaticComfyBaseUrl: runtimeDeps.trustedStaticComfyBaseUrl }
      : {}),
  });

  // T017: When installed without `E:\Comfy-Desktop`, eagerly initialize fallback persistent shared dir
  // so Gallery & Templates work out-of-the-box across DSH, AGY, and Standalone hosts.
  if (autoPersistentSharedDir && settings.simulatorMode === 'rx9070xt_twin') {
    const rawConfigured = settings.comfySharedDir.trim().replace(/\//g, '\\').toLowerCase();
    if (rawConfigured === 'e:\\comfy-desktop\\comfyui-shared' && !existsSync(settings.comfySharedDir)) {
      try {
        mkdirSync(autoPersistentSharedDir, { recursive: true });
      } catch {
        // best-effort; individual stores handle read/write errors gracefully
      }
    }
  }

  const workspaceFile = path.join(stateStorageDir, 'last-workspace.json');
  let restoredWorkspace: ScratchWorkspaceAst | undefined;
  try {
    if (persistState && statSync(workspaceFile).size <= 2 * 1024 * 1024) {
      const parsed: unknown = JSON.parse(readFileSync(workspaceFile, 'utf8'));
      if (isScratchWorkspaceCandidate(parsed)) restoredWorkspace = parsed;
    }
  } catch { /* missing or malformed previous session */ }
  let activeWorkspace: ScratchWorkspaceAst = hydrateWorkspaceForInstalledKreaWeights(
    restoredWorkspace ?? buildPresetWorkspaceAst('break_dimension_cinema_lighting', {
      gateMode: settings.defaultGateMode,
      tier: settings.defaultTier,
    }),
    settings.comfySharedDir,
    settings.simulatorMode,
  );
  let workspaceRevision = 1;
  let authoritativeGateMode: ExecutionGateMode = activeWorkspace.gateMode;
  let gateModeEpoch = 0;

  const setGateModeOnAst = (
    ws: ScratchWorkspaceAst,
    mode: ExecutionGateMode,
  ): ScratchWorkspaceAst => {
    const rootBlock = ws.blocks[ws.rootHatId];
    const nextBlocks = rootBlock
      ? {
          ...ws.blocks,
          [ws.rootHatId]: {
            ...rootBlock,
            params: { ...rootBlock.params, gateMode: mode },
          },
        }
      : ws.blocks;
    return {
      ...ws,
      gateMode: mode,
      blocks: nextBlocks,
      updatedAt: new Date(runtimeDeps?.now ? runtimeDeps.now() : Date.now()).toISOString(),
    };
  };

  let pendingWorkspace: ScratchWorkspaceAst | undefined;
  let pendingWorkspaceSeq = 0;
  let lastWorkspacePersistError: Error | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let persistChain = Promise.resolve();
  const wsWriteFile = runtimeDeps?.workspacePersistOps?.writeFile ?? writeFile;
  const wsRename = runtimeDeps?.workspacePersistOps?.rename ?? rename;
  const wsRm = runtimeDeps?.workspacePersistOps?.rm ?? rm;
  const wsMkdir = runtimeDeps?.workspacePersistOps?.mkdir ?? mkdir;

  const isRetryableFsLockError = (err: unknown): boolean => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
  };

  async function writeWorkspaceAtomicallyWithRetry(ws: ScratchWorkspaceAst): Promise<void> {
    const payload = JSON.stringify(ws);
    const maxAttempts = 3;
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const temp = workspaceFile + '.tmp-' + process.pid + '-' + randomUUID();
      try {
        await wsMkdir(stateStorageDir, { recursive: true });
        await wsWriteFile(temp, payload, 'utf8');
        await wsRename(temp, workspaceFile);
        return;
      } catch (err) {
        lastErr = err;
        await wsRm(temp, { force: true }).catch(() => {});
        if (attempt < maxAttempts && isRetryableFsLockError(err)) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 25));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async function flushWorkspacePersistence(
    options?: { readonly throwOnError?: boolean },
  ): Promise<void> {
    clearTimeout(persistTimer);
    persistTimer = undefined;
    const runFlush = persistChain.then(async () => {
      while (pendingWorkspace) {
        const ws = pendingWorkspace;
        const seq = pendingWorkspaceSeq;
        try {
          await storyboard?.saveBoundWorkspace();
          await writeWorkspaceAtomicallyWithRetry(ws);
          lastWorkspacePersistError = null;
          if (pendingWorkspaceSeq === seq) {
            pendingWorkspace = undefined;
          }
        } catch (err) {
          // W3-18: Keep the unsaved latest workspace in `pendingWorkspace` and record the error!
          lastWorkspacePersistError = err instanceof Error ? err : new Error(String(err));
          return;
        }
      }
    });
    persistChain = runFlush;
    await runFlush;
    if (options?.throwOnError === true && lastWorkspacePersistError) {
      throw lastWorkspacePersistError;
    }
  }
  function schedulePersistWorkspace(ws: ScratchWorkspaceAst): number {
    const alignedWs =
      ws.gateMode === authoritativeGateMode ? ws : setGateModeOnAst(ws, authoritativeGateMode);
    activeWorkspace = alignedWs;
    workspaceRevision += 1;
    if (!persistState) return workspaceRevision;
    pendingWorkspace = alignedWs;
    pendingWorkspaceSeq += 1;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => void flushWorkspacePersistence(), 150);
    return workspaceRevision;
  }

  function refreshActiveWorkspaceAtCurrentRevision(ws: ScratchWorkspaceAst): ScratchWorkspaceAst {
    const alignedWs =
      ws.gateMode === authoritativeGateMode ? ws : setGateModeOnAst(ws, authoritativeGateMode);
    activeWorkspace = alignedWs;
    if (persistState) {
      pendingWorkspace = alignedWs;
      pendingWorkspaceSeq += 1;
      clearTimeout(persistTimer);
      persistTimer = setTimeout(() => void flushWorkspacePersistence(), 150);
    }
    return alignedWs;
  }

  let eventSeq = 0;
  const sseClients = new Set<ServerResponse>();
  const recentAlertFrames: Array<{ readonly seq: number; readonly frame: string }> = [];

  const formatSseFrame = <T,>(type: SseEventType, payload: T): { seq: number; frame: string } => {
    eventSeq += 1;
    const envelope: SseEventEnvelope<T> = {
      seq: eventSeq,
      type,
      timestamp: new Date().toISOString(),
      payload,
    };
    const frame = `id: ${eventSeq}\nevent: ${type}\ndata: ${JSON.stringify(envelope)}\n\n`;
    if (REPLAYABLE_ALERT_EVENTS.has(type)) {
      recentAlertFrames.push({ seq: eventSeq, frame });
      if (recentAlertFrames.length > SSE_REPLAY_BUFFER_LIMIT) {
        recentAlertFrames.shift();
      }
    }
    return { seq: eventSeq, frame };
  };

  let storyboard:StoryboardManager|undefined;
  const broadcastSse = <T,>(type: SseEventType, payload: T): void => {
    if(type==='gallery_updated')storyboard?.refresh();
    if (sseClients.size === 0 && !REPLAYABLE_ALERT_EVENTS.has(type)) return;
    const { frame } = formatSseFrame(type, payload);
    for (const clientRes of sseClients) {
      if (!clientRes.writableEnded) {
        clientRes.write(frame);
      }
    }
  };

  const effectiveHostDshHome = runtimeDeps?.dshHome;
  const effectiveExecutionTrustContext: ExecutionTrustContext = {
    ...(effectiveHostDshHome ? { dshHome: effectiveHostDshHome } : {}),
    hostStateDir: stateStorageDir,
    ...runtimeDeps?.executionTrustContext,
  };

  let buildSnapshotPayloadRef = null as (() => Record<string, unknown>) | null;
  let envSwitchInProgress = false;

  const runtime = createHostRuntime(
    settings,
    {
      ...runtimeDeps,
      ...(effectiveHostDshHome ? { dshHome: effectiveHostDshHome } : {}),
      hostStateDir: stateStorageDir,
      executionTrustContext: effectiveExecutionTrustContext,
      flushWorkspacePersistence,
      ...(persistState ? { trendingCacheFilePath: path.join(stateStorageDir, 'lora-trending-cache.json') } : {}),
      ...(autoPersistentSharedDir ? { autoPersistentSharedDir } : {}),
      getCurrentGateMode: runtimeDeps?.getCurrentGateMode ?? (() => authoritativeGateMode),
      isEnvSwitchInProgress: () => envSwitchInProgress,
    },
    {
      onSseBroadcast: broadcastSse,
      onStateSnapshotChange: () => {
        if (buildSnapshotPayloadRef && sseClients.size > 0) {
          broadcastSse('snapshot', buildSnapshotPayloadRef());
        }
      },
    },
  );

  let envApplySerialChain: Promise<void> = Promise.resolve();
  const envWriteFile = runtimeDeps?.envPersistOps?.writeFile ?? writeFile;
  const envRename = runtimeDeps?.envPersistOps?.rename ?? rename;
  const envRm = runtimeDeps?.envPersistOps?.rm ?? rm;
  const envMkdir = runtimeDeps?.envPersistOps?.mkdir ?? mkdir;

  const writeEnvOverridesAtomically = async (content: string | Buffer | null): Promise<void> => {
    if (content === null) {
      await envRm(overridesFilePath, { force: true });
      return;
    }
    const tempPath = `${overridesFilePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await envMkdir(stateStorageDir, { recursive: true });
      await envWriteFile(tempPath, content);
      await envRename(tempPath, overridesFilePath);
    } catch (err) {
      await envRm(tempPath, { force: true }).catch(() => {});
      throw new EnvSecurityError(
        'E_ENV_PERSIST_FAILED',
        500,
        `原子写入环境配置失败，原配置未变更：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  let batchSweepManagerRef: BatchSweepManager | null = null;

  const withEnvApplyLock = async <T,>(action: () => Promise<T>): Promise<T> => {
    let releaseLock!: () => void;
    const prevLock = envApplySerialChain;
    envApplySerialChain = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await prevLock;
    try {
      return await action();
    } finally {
      releaseLock();
    }
  };

  const applyEnvOverridesUnlocked = async (
    patch: RuntimeEnvOverrides,
    commitSettings?: () => Promise<void>,
  ): Promise<AppliedEnvOverrideOutcome> => {
    try {
      const prevOverrides: RuntimeEnvOverrides = { ...envOverrides };
      const prevSim = settings.simulatorMode;
      const prevInstall = settings.comfyInstallDir;
      const prevShared = settings.comfySharedDir;
      const prevPython = settings.pythonExecPath;
      const prevBaseUrl = settings.comfyBaseUrl;
      const prevHw = settings.configuredHardwareProfile;
      const prevHasLocalDistro = cachedHasLocalDistro;

      const candidateOverrides: RuntimeEnvOverrides = {
        ...prevOverrides,
        ...(patch.simulatorMode !== undefined ? { simulatorMode: patch.simulatorMode } : {}),
        ...(patch.hardwareProfile !== undefined ? { hardwareProfile: patch.hardwareProfile } : {}),
      };

      const nextSim = patch.simulatorMode ?? prevSim;
      const nextHw = patch.hardwareProfile ?? prevHw;

      // 1. Validate `comfyBaseUrl` destination policy + DNS target IPs BEFORE mutating runtime state (W3-03 / W3R-05)
      const trustedRemoteOrigins = new Set<string>(settings.trustedRemoteComfyOrigins);
      if (prevOverrides.approvedRemoteComfyOrigin) {
        trustedRemoteOrigins.add(prevOverrides.approvedRemoteComfyOrigin);
      }

      if (patch.comfyBaseUrl !== undefined) {
        const validatedUrl = await resolveAndValidateComfyDestination(patch.comfyBaseUrl, {
          allowRemote: patch.allowRemoteComfyBaseUrl === true,
          trustedRemoteOrigins,
          ...(runtimeDeps?.dnsLookup ? { dnsLookup: runtimeDeps.dnsLookup } : {}),
        });
        candidateOverrides.comfyBaseUrl = validatedUrl.normalizedUrl;
        if (!validatedUrl.isLoopback && patch.allowRemoteComfyBaseUrl === true) {
          candidateOverrides.approvedRemoteComfyOrigin = validatedUrl.origin;
        }
      } else if (nextSim === 'disabled') {
        await resolveAndValidateComfyDestination(prevBaseUrl, {
          trustedRemoteOrigins,
          ...(runtimeDeps?.dnsLookup ? { dnsLookup: runtimeDeps.dnsLookup } : {}),
        });
      }

      // 2. Validate & canonicalize `comfyInstallDir`, `comfySharedDir`, `pythonExecPath` (W3-01 / W3R-01)
      let effectiveNextInstall = prevInstall;
      if (patch.comfyInstallDir !== undefined) {
        const trimmedInstall = patch.comfyInstallDir.trim();
        if (trimmedInstall) {
          const verifiedLayout = await verifyTrustedComfyLayout(
            trimmedInstall,
            process.platform,
            effectiveExecutionTrustContext,
          );
          candidateOverrides.comfyInstallDir = verifiedLayout.comfyCodeDir;
          effectiveNextInstall = verifiedLayout.comfyCodeDir;
        } else {
          delete candidateOverrides.comfyInstallDir;
          effectiveNextInstall = adapter.storage.readSettings().comfyInstallDir || prevInstall;
        }
      }

      let effectiveNextShared = prevShared;
      if (patch.comfySharedDir !== undefined) {
        const trimmedShared = patch.comfySharedDir.trim();
        if (trimmedShared) {
          const validatedShared = await validateLocalFilesystemPath(trimmedShared, {
            labelZh: '共享模型目录',
            requireExists: true,
            expectKind: 'dir',
          });
          candidateOverrides.comfySharedDir = validatedShared.realPath;
          effectiveNextShared = validatedShared.realPath;
        } else {
          delete candidateOverrides.comfySharedDir;
          effectiveNextShared = adapter.storage.readSettings().comfySharedDir || prevShared;
        }
      }

      let effectiveNextPython = prevPython;
      if (patch.pythonExecPath !== undefined) {
        const trimmedPy = patch.pythonExecPath.trim();
        if (trimmedPy) {
          const verifiedPy = await verifyTrustedPythonInterpreter({
            pythonExecPath: trimmedPy,
            comfyInstallDir: effectiveNextInstall,
            ...(effectiveHostDshHome ? { dshHome: effectiveHostDshHome } : {}),
            trustContext: effectiveExecutionTrustContext,
          });
          candidateOverrides.pythonExecPath = verifiedPy.pythonExecPath;
          effectiveNextPython = verifiedPy.pythonExecPath;
        } else {
          candidateOverrides.pythonExecPath = '';
          effectiveNextPython = '';
        }
      }

      const effectiveNextBaseUrl = candidateOverrides.comfyBaseUrl ?? prevBaseUrl;

      // 3. Detect backend changes across ALL backend-affecting fields (W3-02)
      const backendChanged =
        prevSim !== nextSim ||
        prevInstall !== effectiveNextInstall ||
        prevShared !== effectiveNextShared ||
        prevPython !== effectiveNextPython ||
        prevBaseUrl !== effectiveNextBaseUrl ||
        prevHw !== nextHw;

      // 4. Reject backend switches while any queue / idle queue / active sweep / execution is in flight (W3-02 / W3R-04)
      const activeSweep = batchSweepManagerRef?.getActiveSweep() ?? null;
      const sweepActive = Boolean(activeSweep && activeSweep.status === 'running');
      const queueBusy =
        runtime.queueScheduler.getQueueDepth() > 0 ||
        runtime.queueScheduler.getIdleQueueDepth() > 0 ||
        runtime.processManager.state === 'executing' ||
        sweepActive;
      if (backendChanged && (queueBusy || envSwitchInProgress || runtime.cloud.remoteCompute)) {
        throw new EnvSecurityError(
          'E_ENV_BUSY_QUEUE',
          409,
          '当前仍有运行中或排队中的出图/批次任务，拒绝切换 ComfyUI 环境或路径；请先等待完成或取消队列。',
        );
      }

      // W3R-04: Synchronously engage shared admission gate BEFORE any async persist/stop/inspect work
      // so concurrent queue/sweep submissions cannot slip in during the transaction window!
      if (backendChanged) {
        envSwitchInProgress = true;
      }

      const prevOwnershipMode = runtime.processManager.ownershipMode;
      const prevProcessState = runtime.processManager.state;
      const prevWasRunning =
        prevProcessState === 'ready_idle' ||
        prevProcessState === 'executing' ||
        prevProcessState === 'starting';
      let backendStopped = false;
      let txWorkspaceHydrationRevision: number | null = null;
      let preHydrationWorkspace: ScratchWorkspaceAst | null = null;
      let prevOverridesFileRaw: Buffer | null = null;
      let overridesPersisted = false;

      try {
        await runtimeDeps?.beforeEnvPersistWriteHook?.(candidateOverrides);

        // 5. Snapshot existing file for rollback & atomically write new overrides (W3-02)
        prevOverridesFileRaw = existsSync(overridesFilePath)
          ? readFileSync(overridesFilePath)
          : null;
        const serializedOverrides = JSON.stringify(candidateOverrides, null, 2);
        await writeEnvOverridesAtomically(Buffer.from(serializedOverrides, 'utf8'));
        overridesPersisted = true;

        // 6. Apply unified backend switch + diagnostics + catalog refresh with full transactional rollback
        await runtimeDeps?.envApplyAfterPersistHook?.(candidateOverrides);

        if (backendChanged) {
          await runtime.processManager.stop();
          backendStopped = true;
        }
        envOverrides = candidateOverrides;

        await runtimeDeps?.afterEnvBackendStopHook?.(candidateOverrides);

        if (backendChanged && settings.simulatorMode === 'disabled') {
          await runtime.processManager.probeExternalAttach(700).catch(() => false);
        }

        const report = await runtime.inspectEnvironment();
        const { packs } = await runtime.bootstrapProvisioner.getHydratedCatalog({
          targetAssetRoot: report.primaryAssetRoot,
        });
        await Promise.all([
          runtime.presetLibrary.listPresets().catch(() => []),
          runtime.galleryLibrary.listEntries().catch(() => []),
        ]);

        const effShared = runtime.queueScheduler.resolveEffectiveSharedDirSync();
        const workspaceBeforeHydration = activeWorkspace;
        const hydratedWorkspace = hydrateWorkspaceForInstalledKreaWeights(
          workspaceBeforeHydration,
          effShared,
          settings.simulatorMode,
        );
        const hydratedChanged = hydratedWorkspace !== workspaceBeforeHydration;
        if (hydratedChanged) {
          // W3R-04: Capture the exact pre-hydration canvas and increment revision ONCE via schedulePersistWorkspace!
          preHydrationWorkspace = workspaceBeforeHydration;
          txWorkspaceHydrationRevision = schedulePersistWorkspace(hydratedWorkspace);
        }
        await runtimeDeps?.afterEnvWorkspaceHydrationHook?.({
          hydratedWorkspace: activeWorkspace,
          workspaceRevision,
          hydratedChanged,
        });
        cachedHasLocalDistro = report.discoveredDistrosCount > 0;
        // Last fallible commit. A failed settings write uses the same disk, runtime and
        // workspace rollback as a failed environment switch, before any success event.
        await commitSettings?.();
        return { report, curatedPacks: packs };
      } catch (applyErr) {
        envOverrides = prevOverrides;
        cachedHasLocalDistro = prevHasLocalDistro;

        // W3R-04: Version-aware single-increment workspace rollback — rollback ONLY when no newer
        // concurrent edit advanced workspaceRevision past the exact revision returned by schedulePersistWorkspace!
        if (
          txWorkspaceHydrationRevision !== null &&
          preHydrationWorkspace !== null &&
          workspaceRevision === txWorkspaceHydrationRevision
        ) {
          const rolledBackRev = schedulePersistWorkspace(preHydrationWorkspace);
          const restoredWs = activeWorkspace;
          broadcastSse('workspace_updated', {
            workspace: restoredWs,
            workspaceRevision: rolledBackRev,
            gateMode: restoredWs.gateMode,
            source: 'http_api',
          });
        }

        const rollbackFailures: string[] = [];
        if (overridesPersisted) {
          try {
            await writeEnvOverridesAtomically(prevOverridesFileRaw);
          } catch (rbErr) {
            rollbackFailures.push(
              `磁盘配置回写失败：${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
            );
          }
        }

        if (backendStopped && prevWasRunning) {
          try {
            if (prevOwnershipMode === 'simulator_twin') {
              await runtime.processManager.ensureReady();
              if (
                runtime.processManager.ownershipMode !== 'simulator_twin' ||
                runtime.processManager.state !== 'ready_idle'
              ) {
                throw new Error(
                  `期望恢复 simulator_twin (ready_idle)，实际归属为 ${runtime.processManager.ownershipMode} (${runtime.processManager.state})`,
                );
              }
            } else if (prevOwnershipMode === 'managed_child') {
              await runtime.processManager.ensureReady({ requireManagedChild: true });
              if (
                runtime.processManager.ownershipMode !== 'managed_child' ||
                runtime.processManager.state !== 'ready_idle'
              ) {
                throw new Error(
                  `期望恢复 managed_child (ready_idle)，实际归属为 ${runtime.processManager.ownershipMode} (${runtime.processManager.state})`,
                );
              }
            } else if (prevOwnershipMode === 'external_attached') {
              const attached = await runtime.processManager.probeExternalAttach(700);
              if (!attached || runtime.processManager.ownershipMode !== 'external_attached') {
                throw new Error(
                  `外部 ComfyUI 实例（${prevBaseUrl}）未能重新附着（当前归属：${runtime.processManager.ownershipMode}）`,
                );
              }
            }
          } catch (restoreErr) {
            rollbackFailures.push(
              `后端进程（${prevOwnershipMode}）恢复失败：${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
            );
          }
        } else if (prevSim === 'disabled' && prevOwnershipMode === 'external_attached') {
          await runtime.processManager.probeExternalAttach(400).catch(() => false);
        }

        broadcastSse('snapshot', buildSnapshotPayload());
        if (rollbackFailures.length > 0) {
          const origMsg = applyErr instanceof Error ? applyErr.message : String(applyErr);
          throw new EnvSecurityError(
            'E_ENV_ROLLBACK_INCOMPLETE',
            500,
            `环境切换失败（${origMsg}），且回滚未完全成功（${rollbackFailures.join('；')}）。`,
          );
        }
        throw applyErr;
      }
    } finally {
      envSwitchInProgress = false;
    }
  };

  const persistAndApplyEnvOverrides = (patch: RuntimeEnvOverrides) =>
    withEnvApplyLock(async () => {
      const applied = await applyEnvOverridesUnlocked(patch);
      broadcastSse('env_updated', applied.report);
      broadcastSse('snapshot', buildSnapshotPayload());
      return applied;
    });

  (
    runtime.bootstrapProvisioner as unknown as {
      __bindRuntimeOverrides?: (
        cb: (patch: RuntimeEnvOverrides) => Promise<AppliedEnvOverrideOutcome | void>,
      ) => void;
    }
  ).__bindRuntimeOverrides?.(persistAndApplyEnvOverrides);

  // R2-19: Parse existing Twin GPU Profiles tolerantly, ALWAYS register serialized atomic `onPersist`!
  const twinStateFilePath = path.join(stateStorageDir, 'twin-profiles-state.json');
  let restoredTwinProfileId: TwinGpuProfileId | undefined;
  let restoredCustomTwinProfiles: TwinGpuProfileSpec[] | undefined;
  if (existsSync(twinStateFilePath)) {
    try {
      const parsedTwin = JSON.parse(readFileSync(twinStateFilePath, 'utf8')) as {
        activeProfileId?: TwinGpuProfileId;
        customProfiles?: TwinGpuProfileSpec[];
      };
      if (parsedTwin && typeof parsedTwin === 'object') {
        if (typeof parsedTwin.activeProfileId === 'string' && parsedTwin.activeProfileId.trim()) {
          restoredTwinProfileId = parsedTwin.activeProfileId;
        }
        if (Array.isArray(parsedTwin.customProfiles)) {
          restoredCustomTwinProfiles = parsedTwin.customProfiles;
        }
      }
    } catch {
      // Corrupt state file: fall back to defaults while keeping onPersist active so subsequent saves recover disk state!
    }
  }
  const persistTwinStateAtomic = async (nextState: {
    activeProfileId: TwinGpuProfileId;
    customProfiles: readonly TwinGpuProfileSpec[];
  }): Promise<void> => {
    await withFileCommitLock(twinStateFilePath, async () => {
      await writeFileAtomicallyWithinRealRoot({
        rootDir: stateStorageDir,
        targetPath: twinStateFilePath,
        data: `${JSON.stringify(nextState, null, 2)}\n`,
        encoding: 'utf8',
      });
    });
  };
  (
    runtime as HostRuntimeInstance & {
      __hydrateTwinState?: (s: {
        activeProfileId?: TwinGpuProfileId;
        customProfiles?: readonly TwinGpuProfileSpec[];
        onPersist?: (next: {
          activeProfileId: TwinGpuProfileId;
          customProfiles: readonly TwinGpuProfileSpec[];
        }) => Promise<void>;
      }) => void;
    }
  ).__hydrateTwinState?.({
    ...(restoredTwinProfileId ? { activeProfileId: restoredTwinProfileId } : {}),
    ...(restoredCustomTwinProfiles ? { customProfiles: restoredCustomTwinProfiles } : {}),
    onPersist: persistTwinStateAtomic,
  });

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
    let measuredMasks: Readonly<Record<string, import('../shared/index.js').MeasuredInpaintMaskInfo>> | undefined;
    let measuredInputImages: Readonly<Record<string, import('../shared/index.js').MeasuredInputImageInfo>> | undefined;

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
        detectedGpuSnapshot ?? undefined,
      );
      return `${formatShortGpuBadgeLabel(effGpu)} · 零显存沙盒`;
    }
    if (detectedGpuSnapshot && detectedGpuSnapshot.vendor !== 'unknown') {
      return formatShortGpuBadgeLabel(detectedGpuSnapshot);
    }
    if (settings.hardwareProfile === 'cuda_nvidia') {
      return detectedCudaGpuLabel ?? 'NVIDIA CUDA';
    }
    return 'RX 9070 XT 16G';
  };

  // Non-blocking startup hardware & local distro / external `:8188` attach discovery (0 downloads, 0 spawns)
  if (!runtimeDeps?.simulator && (process.platform === 'win32' || runtimeDeps?.gpuDetector)) {
    void (async () => {
      try {
        const report = await runtime.inspectEnvironment();
        detectedGpuSnapshot = report.detectedGpu;
        cachedHasLocalDistro = report.discoveredDistrosCount > 0;
        if (
          report.detectedGpu.vendor === 'nvidia' &&
          !detectedCudaGpuLabel
        ) {
          detectedCudaGpuLabel = formatShortGpuBadgeLabel(report.detectedGpu);
        }
        if (buildSnapshotPayloadRef && sseClients.size > 0) {
          broadcastSse('snapshot', buildSnapshotPayloadRef());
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
        if (parsedLabel && parsedLabel !== detectedCudaGpuLabel) {
          detectedCudaGpuLabel = parsedLabel;
          if (buildSnapshotPayloadRef && sseClients.size > 0) {
            broadcastSse('snapshot', buildSnapshotPayloadRef());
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
      hasExistingLocalDistro: cachedHasLocalDistro,
      canBootstrapLocalGpu: Boolean(detectedGpuSnapshot?.canBootstrapLocal),
      gpuLabel: runtime.cloud.remoteCompute?.gpuName ?? resolveActiveGpuLabel(),
      backendState: runtime.processManager.state,
      defaultGateMode: settings.defaultGateMode,
      defaultTier: settings.defaultTier,
      activeWorkspaceId: activeWorkspace.workspaceId,
      queueDepth: runtime.queueScheduler.getQueueDepth(),
      idleQueueDepth: runtime.queueScheduler.getIdleQueueDepth(),
      hostCapabilities: { ...adapter.capabilities },
      ...(lastWorkspacePersistError
        ? { lastWorkspacePersistError: lastWorkspacePersistError.message }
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
    getCurrentGateMode: () => authoritativeGateMode,
    isEnvSwitchInProgress: () => envSwitchInProgress,
    onSweepUpdated: (sweep, origin) => {
      broadcastSse('sweep_updated', { sweep, origin });
    },
    onGalleryUpdated: (payload) => {
      broadcastSse('gallery_updated', payload);
    },
  });
  batchSweepManagerRef = batchSweepManager;

  let pendingPublicSnapshot: ComfyScratchPublicSettings | undefined;
  const getPublicSettings = (): ComfyScratchPublicSettings =>
    pendingPublicSnapshot ?? {
      ...redactHostSettingsForPublic(settings, adapter.capabilities),
      systemProxyDetected: Boolean(resolveSmartOutboundProxyUrl('https://huggingface.co/')),
    };

  const buildSnapshotPayload = (): Record<string, unknown> => ({
    health: buildHealthSnapshot(),
    publicSettings: getPublicSettings(),
    workspace: activeWorkspace,
    workspaceRevision,
    customPresets: runtime.presetLibrary.getCachedList(),
    storyboard:storyboard?.snapshot(),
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
  buildSnapshotPayloadRef = buildSnapshotPayload;

  storyboard=new StoryboardManager({
    root:persistState?stateStorageDir:path.join(runtime.queueScheduler.resolveEffectiveSharedDirSync(),'plugin-state'),queueScheduler:runtime.queueScheduler,galleryLibrary:runtime.galleryLibrary,compileWorkspaceOnHost,
    current:()=>activeWorkspace,gate:()=>authoritativeGateMode,revision:()=>workspaceRevision,
    publish:s=>broadcastSse('storyboard_updated',s),
    galleryUpdated:payload=>broadcastSse('gallery_updated',payload),
    alignGate:setGateModeOnAst,
    restore(ws) {
      activeWorkspace = hydrateWorkspaceForInstalledKreaWeights(ws, settings.comfySharedDir, settings.simulatorMode);
      authoritativeGateMode = activeWorkspace.gateMode;
      workspaceRevision++;
      gateModeEpoch++;
      broadcastSse('workspace_updated', {workspace:activeWorkspace,workspaceRevision,
        gateMode:authoritativeGateMode,compiled:compileWorkspaceAst(activeWorkspace)});
    },
    activate(ws,review){
      if(review){authoritativeGateMode='review_first';gateModeEpoch++}
      const revision=schedulePersistWorkspace(ws);
      broadcastSse('workspace_updated',{workspace:activeWorkspace,workspaceRevision:revision,
        gateMode:authoritativeGateMode,compiled:compileWorkspaceAst(activeWorkspace)});
    },
  });
  const storyboardReady=persistState && existsSync(path.join(stateStorageDir,'storyboard-tabs.json')) && storyboard.execute({action:'list_tabs'},'http_ui').catch(e=>console.error('分镜初始化失败',e));
  const remoteAction = async (args:Record<string,unknown>, ui=false, signal?:AbortSignal) => {
    signal?.throwIfAborted();
    if (args.action==='export_cloud_comfy_bundle') {
      const cloudBundle = await exportCloudComfyBundle(runtime.queueScheduler.resolveEffectiveSharedDirSync(),
        (ui && args.workspace ? args.workspace as ScratchWorkspaceAst : activeWorkspace),args.cloudProvider,signal);
      return {cloudBundle,started:false,autoRunExemptBlocked:false,summaryZh:'已导出云端启动包'};
    }
    return withEnvApplyLock(async()=>{
      if(envSwitchInProgress || runtime.queueScheduler.getQueueDepth() || runtime.queueScheduler.getIdleQueueDepth() ||
         runtime.processManager.state==='executing' || batchSweepManager.getActiveSweep()?.status==='running')
        throw Error('请等待队列和环境切换完成');
      envSwitchInProgress=true;
      try {
        await runtime.waitForGalleryArchiveIdle();
        if (args.action==='connect_remote_comfy') return await runtime.cloud.connectRemoteComfy(args,ui,signal);
        return await runtime.cloud.teardownRemoteComfy(runtime.comfyClient,args.shutdownCloudInstance===true,signal);
      } finally {
        envSwitchInProgress=false;
        broadcastSse('snapshot',buildSnapshotPayload());
      }
    });
  };
  const runMacro = macroActions({
    root:()=>runtime.queueScheduler.resolveEffectiveSharedDirSync(), current:()=>activeWorkspace,
    nodes:()=>runtime.customNodeManager.getEnabledNodeIds(),
    publish:customMacros=>broadcastSse('macros_updated',{customMacros}),
    apply(ws) {
      authoritativeGateMode='review_first';
      gateModeEpoch++;
      const revision=schedulePersistWorkspace(setGateModeOnAst(ws,authoritativeGateMode));
      broadcastSse('workspace_updated',{workspace:activeWorkspace,workspaceRevision:revision,
        gateMode:authoritativeGateMode,compiled:compileWorkspaceAst(activeWorkspace)});
    },
  });
  const applyDirector = createDirectorHandler({
    current:()=>activeWorkspace,gated:ws=>setGateModeOnAst(ws,authoritativeGateMode),
    revision:()=>workspaceRevision,epoch:()=>gateModeEpoch,input:()=>runtime.processManager.activeInputDir,
    compile:ws=>compileWorkspaceOnHost(ws,{route:'director'}),
    commit(workspace,compiled,changedBlockIds) {
      const revision=schedulePersistWorkspace(workspace);
      broadcastSse('workspace_updated',{workspace:activeWorkspace,workspaceRevision:revision,
        gateMode:authoritativeGateMode,compiled,changedBlockIds,actionSummaryZh:'更新构图导演板'});
      return revision;
    },
  });
  const toolDefinitions: readonly ComfyAgentToolDefinition[] = createComfyAgentTools({
    applyDirector,
    storyboard,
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
      activeWorkspace.gateMode === authoritativeGateMode
        ? activeWorkspace
        : setGateModeOnAst(activeWorkspace, authoritativeGateMode),
    setWorkspace: (nextWorkspace, meta) => {
      if (meta?.source === 'agent_approval_request') {
        const snapshotAst =
          activeWorkspace.gateMode === authoritativeGateMode
            ? activeWorkspace
            : setGateModeOnAst(activeWorkspace, authoritativeGateMode);
        const snapshotRev = workspaceRevision;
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
        authoritativeGateMode = 'review_first';
        gateModeEpoch += 1;
      }
      const gatedNext = setGateModeOnAst(nextWorkspace, authoritativeGateMode);
      const nextRev = schedulePersistWorkspace(
        hydrateWorkspaceForInstalledKreaWeights(gatedNext, effShared, settings.simulatorMode),
      );
      const committedAst = activeWorkspace;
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
  }).map(tool => storyboardReady ? {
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
        if(!Object.hasOwn(actions,route)||method!==(route==='list'?'GET':'POST')){
          sendJson(res,404,{ok:false});return;
        }
        const body=method==='POST'?await readJsonBody(req):{};
        const result=await storyboard!.execute({...body,action:actions[route as keyof typeof actions]},'http_ui');
        sendJson(res,200,result);return;
      }
      if (['/train/','/lora/', '/training/', '/media/', '/workflow/', '/models/'].some(prefix =>
        pathname.startsWith(API_PREFIX + '/api' + prefix))) {
        return await handleAssetRoute(req, res, method, urlObj, {
          runtime, runtimeDeps, settings, schedulePersistWorkspace, broadcastSse,
          get activeWorkspace() { return activeWorkspace; },
          get workspaceRevision() { return workspaceRevision; },
          forceReview() { authoritativeGateMode = 'review_first'; gateModeEpoch += 1; },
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
            pendingPublicSnapshot = getPublicSettings();
            let applied: AppliedEnvOverrideOutcome;
            try {
              applied = await applyEnvOverridesUnlocked(change, commit);
            } finally {
              pendingPublicSnapshot = undefined;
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

          if (method === 'GET' && pathname === `${API_PREFIX}/api/workspace`) {
            const snapshotAst =
              activeWorkspace.gateMode === authoritativeGateMode
                ? activeWorkspace
                : setGateModeOnAst(activeWorkspace, authoritativeGateMode);
            const snapshotRev = workspaceRevision;
            const hostCompiled = await compileWorkspaceOnHost(snapshotAst, { route: 'get_workspace' });
            sendJson(res, 200, {
              ok: true,
              workspace: hostCompiled.workspace,
              workspaceRevision: snapshotRev,
              gateMode: hostCompiled.workspace.gateMode,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/workspace/gate-mode`) {
            const body = await readJsonBody(req);
            const rawMode = body.gateMode;
            if (rawMode !== 'review_first' && rawMode !== 'auto_run') {
              sendJson(res, 400, {
                ok: false,
                error: 'gateMode must be review_first or auto_run',
              });
              return;
            }
            const baseRevision =
              typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
                ? body.baseRevision
                : undefined;
            const candidateWs = isScratchWorkspaceCandidate(body.workspace)
              ? body.workspace
              : undefined;

            // W3R-02 [P0]: Conditional commit for protection-downgrading `auto_run` requests!
            // MUST validate baseline revision BEFORE mutating `authoritativeGateMode`, `gateModeEpoch`,
            // or `activeWorkspace`, AND re-validate after async compilation so stale `auto_run` can NEVER
            // revoke a confirmed `review_first` gate or emit any revoking SSE!
            if (rawMode === 'auto_run') {
              const staleBaseline =
                (baseRevision !== undefined && baseRevision !== workspaceRevision) ||
                (baseRevision === undefined && authoritativeGateMode === 'review_first');
              if (staleBaseline) {
                sendJson(res, 409, {
                  ok: false,
                  code: 'E_WORKSPACE_STALE_REVISION',
                  error:
                    baseRevision === undefined
                      ? '降级为自动直出模式必须提供当前画布基线版本，已保留「先审积木再跑」安全门禁'
                      : '安全门禁基线版本已过期，已拒绝降级为自动直出并保留当前门禁与画布',
                  workspaceRevision,
                  gateMode: authoritativeGateMode,
                  workspace: activeWorkspace,
                });
                return;
              }
              const startRev = workspaceRevision;
              const startEpoch = gateModeEpoch;
              const preparedAutoAst = setGateModeOnAst(candidateWs ?? activeWorkspace, 'auto_run');
              const hostCompiled = await compileWorkspaceOnHost(preparedAutoAst, {
                route: 'gate_mode',
              });
              if (workspaceRevision !== startRev || gateModeEpoch !== startEpoch) {
                sendJson(res, 409, {
                  ok: false,
                  code: 'E_WORKSPACE_STALE_REVISION',
                  error: '自动直出请求编译期间工作区或安全门禁已变更，已拒绝降级覆盖',
                  workspaceRevision,
                  gateMode: authoritativeGateMode,
                  workspace: activeWorkspace,
                });
                return;
              }
              const gateChanged = authoritativeGateMode !== 'auto_run';
              authoritativeGateMode = 'auto_run';
              if (gateChanged) {
                gateModeEpoch += 1;
              }
              const committedRevision = schedulePersistWorkspace(
                setGateModeOnAst(hostCompiled.workspace, 'auto_run'),
              );
              const consistentAst = activeWorkspace;
              broadcastSse('workspace_updated', {
                workspace: consistentAst,
                workspaceRevision: committedRevision,
                gateMode: consistentAst.gateMode,
                compiled: hostCompiled.compiled,
                source: 'http_api',
              });
              sendJson(res, 200, {
                ok: true,
                workspace: consistentAst,
                workspaceRevision: committedRevision,
                gateMode: consistentAst.gateMode,
                workspaceConflict: false,
                compiled: hostCompiled.compiled,
              });
              return;
            }

            // W3-04 / W3R-02: Protection-upgrading `review_first` synchronously locks authoritative Host
            // gate & commits BEFORE any await so concurrent Agent generate requests immediately observe
            // review_first and any in-flight preset/auto_run compile detects the revision/gateEpoch bump!
            authoritativeGateMode = 'review_first';
            gateModeEpoch += 1;

            let workspaceConflict = false;
            let baseAstForGate = activeWorkspace;
            if (candidateWs) {
              if (baseRevision === undefined || baseRevision === workspaceRevision) {
                baseAstForGate = candidateWs;
              } else {
                workspaceConflict = true;
              }
            }
            const updatedAst = setGateModeOnAst(baseAstForGate, 'review_first');
            const committedRevision = schedulePersistWorkspace(updatedAst);
            const committedSnapshot = activeWorkspace;

            const hostCompiled = await compileWorkspaceOnHost(committedSnapshot, {
              route: 'gate_mode',
            });
            const compiledAst = setGateModeOnAst(hostCompiled.workspace, 'review_first');

            // Never pair `committedRevision` with a newer post-await `activeWorkspace`!
            if (workspaceRevision === committedRevision) {
              const consistentAst = refreshActiveWorkspaceAtCurrentRevision(compiledAst);
              broadcastSse('workspace_updated', {
                workspace: consistentAst,
                workspaceRevision: committedRevision,
                gateMode: consistentAst.gateMode,
                compiled: hostCompiled.compiled,
                source: 'http_api',
              });
              sendJson(res, 200, {
                ok: true,
                workspace: consistentAst,
                workspaceRevision: committedRevision,
                gateMode: consistentAst.gateMode,
                workspaceConflict,
                compiled: hostCompiled.compiled,
              });
              return;
            }

            // A newer commit superseded `committedRevision` during async compile:
            // return this transition's exact consistent snapshot without emitting an out-of-order SSE.
            sendJson(res, 200, {
              ok: true,
              workspace: compiledAst,
              workspaceRevision: committedRevision,
              gateMode: compiledAst.gateMode,
              workspaceConflict,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'PUT' && pathname === `${API_PREFIX}/api/workspace`) {
            const body = await readJsonBody(req);
            const candidate = body.workspace;
            if (!isScratchWorkspaceCandidate(candidate)) {
              sendJson(res, 400, { ok: false, error: 'Invalid ScratchWorkspaceAst payload' });
              return;
            }
            const baseRevision =
              typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
                ? body.baseRevision
                : undefined;
            if (baseRevision !== undefined && baseRevision !== workspaceRevision) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '工作区版本已过期，已拒绝旧写入覆盖当前画布',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            const revBeforeCompile = workspaceRevision;
            const gateEpochBeforeCompile = gateModeEpoch;
            // W3R-03: Unversioned legacy PUTs may NEVER change authoritative Host gateMode!
            const preparedCandidate =
              baseRevision === undefined
                ? setGateModeOnAst(candidate, authoritativeGateMode)
                : candidate;
            const hostCompiled = await compileWorkspaceOnHost(preparedCandidate, {
              route: 'put_workspace',
            });
            if (
              workspaceRevision !== revBeforeCompile ||
              gateModeEpoch !== gateEpochBeforeCompile
            ) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '写入期间工作区或门禁已被更新，已拒绝过期写入',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            if (
              baseRevision !== undefined &&
              hostCompiled.workspace.gateMode !== authoritativeGateMode
            ) {
              authoritativeGateMode = hostCompiled.workspace.gateMode;
              gateModeEpoch += 1;
            }
            const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
            const committedAst = activeWorkspace;
            broadcastSse('workspace_updated', {
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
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

          if (method === 'POST' && pathname === `${API_PREFIX}/api/workspace/preset`) {
            const body = await readJsonBody(req);
            const rawPresetId = typeof body.presetId === 'string' ? body.presetId.trim() : '';
            const explicitTier = isHardwareTierId(body.tier) ? body.tier : undefined;
            const baseRevision =
              typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
                ? body.baseRevision
                : undefined;

            if (baseRevision !== undefined && baseRevision !== workspaceRevision) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '预设切换基线版本已过期，已保留当前工作区与门禁',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }

            const startRev = workspaceRevision;
            const startGateEpoch = gateModeEpoch;

            if (rawPresetId && Object.prototype.hasOwnProperty.call(QUICK_STYLE_PRESETS, rawPresetId)) {
              const builtInId = rawPresetId as QuickStylePresetId;
              const tier = explicitTier ?? QUICK_STYLE_PRESETS[builtInId].defaultTier ?? settings.defaultTier;
              const expanded = hydrateWorkspaceForInstalledKreaWeights(
                buildPresetWorkspaceAst(builtInId, {
                  gateMode: authoritativeGateMode,
                  tier,
                }),
                runtime.queueScheduler.resolveEffectiveSharedDirSync(),
                settings.simulatorMode,
              );
              const hostCompiled = await compileWorkspaceOnHost(expanded, {
                route: 'preset_builtin',
                presetId: builtInId,
              });
              if (workspaceRevision !== startRev || gateModeEpoch !== startGateEpoch) {
                sendJson(res, 409, {
                  ok: false,
                  code: 'E_WORKSPACE_STALE_REVISION',
                  error: '预设展开期间工作区或安全门禁已变更，已拒绝过期预设覆盖',
                  workspaceRevision,
                  gateMode: authoritativeGateMode,
                  workspace: activeWorkspace,
                });
                return;
              }
              const nextRev = schedulePersistWorkspace(
                setGateModeOnAst(hostCompiled.workspace, authoritativeGateMode),
              );
              const committedAst = activeWorkspace;
              broadcastSse('workspace_updated', {
                workspace: committedAst,
                workspaceRevision: nextRev,
                gateMode: committedAst.gateMode,
                compiled: hostCompiled.compiled,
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

            if (rawPresetId) {
              const customRecord = await runtime.presetLibrary.findPreset(rawPresetId);
              if (customRecord) {
                if (workspaceRevision !== startRev || gateModeEpoch !== startGateEpoch) {
                  sendJson(res, 409, {
                    ok: false,
                    code: 'E_WORKSPACE_STALE_REVISION',
                    error: '自定义预设加载期间工作区或安全门禁已变更，已拒绝过期预设覆盖',
                    workspaceRevision,
                    gateMode: authoritativeGateMode,
                    workspace: activeWorkspace,
                  });
                  return;
                }
                const instantiated = hydrateWorkspaceForInstalledKreaWeights(
                  runtime.presetLibrary.instantiateWorkspace(customRecord, {
                    currentGateMode: authoritativeGateMode,
                    ...(explicitTier ? { tierOverride: explicitTier } : {}),
                  }),
                  runtime.queueScheduler.resolveEffectiveSharedDirSync(),
                  settings.simulatorMode,
                );
                const hostCompiled = await compileWorkspaceOnHost(instantiated, {
                  route: 'preset_custom',
                  presetId: rawPresetId,
                });
                if (workspaceRevision !== startRev || gateModeEpoch !== startGateEpoch) {
                  sendJson(res, 409, {
                    ok: false,
                    code: 'E_WORKSPACE_STALE_REVISION',
                    error: '自定义预设展开期间工作区或安全门禁已变更，已拒绝过期预设覆盖',
                    workspaceRevision,
                    gateMode: authoritativeGateMode,
                    workspace: activeWorkspace,
                  });
                  return;
                }
                const nextRev = schedulePersistWorkspace(
                  setGateModeOnAst(hostCompiled.workspace, authoritativeGateMode),
                );
                const committedAst = activeWorkspace;
                broadcastSse('workspace_updated', {
                  workspace: committedAst,
                  workspaceRevision: nextRev,
                  gateMode: committedAst.gateMode,
                  compiled: hostCompiled.compiled,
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
            }

            sendJson(res, 400, { ok: false, error: 'Unknown quick or custom style presetId' });
            return;
          }

          if (method === 'GET' && pathname === `${API_PREFIX}/api/presets`) {
            const customPresets = await runtime.presetLibrary.listPresets();
            sendJson(res, 200, {
              ok: true,
              customPresets,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/presets/save`) {
            const body = await readJsonBody(req);
            const labelZh = typeof body.labelZh === 'string' ? body.labelZh : '';
            const summaryZh = typeof body.summaryZh === 'string' ? body.summaryZh : undefined;
            const presetId = typeof body.presetId === 'string' ? body.presetId : undefined;
            const baseRevision =
              typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
                ? body.baseRevision
                : undefined;
            const revAtStart = workspaceRevision;
            const epochAtStart = gateModeEpoch;
            const candidateWs = isScratchWorkspaceCandidate(body.workspace)
              ? body.workspace
              : activeWorkspace;

            const saved = await runtime.presetLibrary.savePreset({
              workspace: candidateWs,
              labelZh,
              ...(summaryZh !== undefined ? { summaryZh } : {}),
              ...(presetId !== undefined ? { presetId } : {}),
            });

            broadcastSse('presets_updated', {
              customPresets: saved.allPresets,
            });

            // W3R-03: Check workspace revision & gateEpoch BEFORE stamping AND again right BEFORE final commit!
            // If another edit/gate change arrived while saving or compiling, keep the saved preset library entry
            // WITHOUT clobbering the newer activeWorkspace!
            const baselineMatchedBeforeStamp =
              (baseRevision === undefined || baseRevision === workspaceRevision) &&
              workspaceRevision === revAtStart &&
              gateModeEpoch === epochAtStart;

            if (!baselineMatchedBeforeStamp) {
              sendJson(res, 200, {
                ok: true,
                created: saved.created,
                preset: saved.preset,
                customPresets: saved.allPresets,
                workspace: activeWorkspace,
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspaceStampSkipped: true,
              });
              return;
            }

            const revBeforeCompile = workspaceRevision;
            const epochBeforeCompile = gateModeEpoch;
            const rootHat = activeWorkspace.blocks[activeWorkspace.rootHatId];
            const stampedWorkspace: ScratchWorkspaceAst = rootHat
              ? {
                  ...activeWorkspace,
                  title: saved.preset.labelZh,
                  blocks: {
                    ...activeWorkspace.blocks,
                    [activeWorkspace.rootHatId]: {
                      ...rootHat,
                      params: {
                        ...rootHat.params,
                        presetId: saved.preset.presetId,
                      },
                    },
                  },
                  updatedAt: new Date().toISOString(),
                }
              : activeWorkspace;
            const hostCompiled = await compileWorkspaceOnHost(stampedWorkspace, {
              route: 'presets_save',
            });
            if (workspaceRevision !== revBeforeCompile || gateModeEpoch !== epochBeforeCompile) {
              sendJson(res, 200, {
                ok: true,
                created: saved.created,
                preset: saved.preset,
                customPresets: saved.allPresets,
                workspace: activeWorkspace,
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspaceStampSkipped: true,
              });
              return;
            }

            const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
            const committedAst = activeWorkspace;
            broadcastSse('workspace_updated', {
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
            });
            sendJson(res, 200, {
              ok: true,
              created: saved.created,
              preset: saved.preset,
              customPresets: saved.allPresets,
              workspace: committedAst,
              workspaceRevision: nextRev,
              gateMode: committedAst.gateMode,
              compiled: hostCompiled.compiled,
            });
            return;
          }

          if (method === 'POST' && pathname === `${API_PREFIX}/api/presets/delete`) {
            const body = await readJsonBody(req);
            const presetId = typeof body.presetId === 'string' ? body.presetId : '';
            const removed = await runtime.presetLibrary.deletePreset(presetId);
            const revBeforeCompile = workspaceRevision;
            const epochBeforeCompile = gateModeEpoch;
            const rootHat = activeWorkspace.blocks[activeWorkspace.rootHatId];
            let updatedWorkspaceOnDelete: ScratchWorkspaceAst | undefined;
            let updatedRevisionOnDelete: number | undefined;
            if (rootHat && rootHat.params.presetId === removed.deleted.presetId) {
              const clearedWs: ScratchWorkspaceAst = {
                ...activeWorkspace,
                blocks: {
                  ...activeWorkspace.blocks,
                  [activeWorkspace.rootHatId]: {
                    ...rootHat,
                    params: {
                      ...rootHat.params,
                      presetId: '',
                    },
                  },
                },
                updatedAt: new Date().toISOString(),
              };
              const hostCompiled = await compileWorkspaceOnHost(clearedWs, {
                route: 'presets_delete',
              });
              if (workspaceRevision === revBeforeCompile && gateModeEpoch === epochBeforeCompile) {
                updatedRevisionOnDelete = schedulePersistWorkspace(hostCompiled.workspace);
                updatedWorkspaceOnDelete = activeWorkspace;
                broadcastSse('workspace_updated', {
                  workspace: updatedWorkspaceOnDelete,
                  workspaceRevision: updatedRevisionOnDelete,
                  gateMode: updatedWorkspaceOnDelete.gateMode,
                  compiled: hostCompiled.compiled,
                });
              }
            }
            broadcastSse('presets_updated', {
              customPresets: removed.allPresets,
            });
            sendJson(res, 200, {
              ok: true,
              deletedPresetId: removed.deleted.presetId,
              customPresets: removed.allPresets,
              ...(updatedWorkspaceOnDelete ? { workspace: updatedWorkspaceOnDelete } : {}),
              ...(updatedRevisionOnDelete !== undefined
                ? { workspaceRevision: updatedRevisionOnDelete }
                : {}),
            });
            return;
          }

          if (method === 'POST' && pathname === API_PREFIX + '/api/workspace/export-native') {
            const body = await readJsonBody(req);
            const workspace = body.workspace === undefined ? activeWorkspace : body.workspace;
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
              runtime.processManager.activeInputDir, runtime.galleryLibrary, activeWorkspace);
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
            authoritativeGateMode = 'review_first';
            gateModeEpoch += 1;
            const revBeforeCompile = workspaceRevision;
            const epochBeforeCompile = gateModeEpoch;
            const hostCompiled = await compileWorkspaceOnHost(restoredAst, {
              route: 'gallery_restore',
            });
            if (workspaceRevision !== revBeforeCompile || gateModeEpoch !== epochBeforeCompile) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '恢复画廊配方期间工作区已被更新，已保留最新画布',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            const nextRev = schedulePersistWorkspace(
              setGateModeOnAst(hostCompiled.workspace, 'review_first'),
            );
            const committedAst = activeWorkspace;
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
            const revBeforeSend = workspaceRevision;
            const epochBeforeSend = gateModeEpoch;
            const baseWorkspace = isScratchWorkspaceCandidate(body.workspace)
              ? body.workspace
              : activeWorkspace;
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
            if (workspaceRevision !== revBeforeSend || gateModeEpoch !== epochBeforeSend) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '送入输入积木期间工作区或门禁已更新，已拒绝旧画布覆盖',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
            const committedAst = activeWorkspace;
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
              : activeWorkspace;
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

          if (method === 'GET' && pathname === `${API_PREFIX}/api/env/inspect`) {
            const report = await runtime.inspectEnvironment();
            detectedGpuSnapshot = report.detectedGpu;
            cachedHasLocalDistro = report.discoveredDistrosCount > 0;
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
            cachedHasLocalDistro = candidates.length > 0;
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
              workspace: activeWorkspace,
              workspaceRevision,
              gateMode: activeWorkspace.gateMode,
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
            const revBeforePack = workspaceRevision;
            const epochBeforePack = gateModeEpoch;
            const packCandidate = runtime.bootstrapProvisioner.applyInstalledPackToWorkspace(
              activeWorkspace,
              body.packId,
            );
            const hostCompiled = await compileWorkspaceOnHost(packCandidate, {
              route: 'bootstrap_use_pack',
            });
            if (workspaceRevision !== revBeforePack || gateModeEpoch !== epochBeforePack) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '切换底座期间工作区或门禁已更新，已拒绝旧画布覆盖',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
            const committedAst = activeWorkspace;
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
            const revBeforeNodeCompile = workspaceRevision;
            const epochBeforeNodeCompile = gateModeEpoch;
            const hostCompiled = await compileWorkspaceOnHost(activeWorkspace, {
              route: 'nodes_install',
            });
            if (
              workspaceRevision === revBeforeNodeCompile &&
              gateModeEpoch === epochBeforeNodeCompile
            ) {
              const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
              const committedAst = activeWorkspace;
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
              workspace: activeWorkspace,
              workspaceRevision,
              compiled: compileWorkspaceAst(activeWorkspace),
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
            const revBeforeToggleCompile = workspaceRevision;
            const epochBeforeToggleCompile = gateModeEpoch;
            const hostCompiled = await compileWorkspaceOnHost(activeWorkspace, {
              route: 'nodes_toggle',
            });
            if (
              workspaceRevision === revBeforeToggleCompile &&
              gateModeEpoch === epochBeforeToggleCompile
            ) {
              const nextRev = schedulePersistWorkspace(hostCompiled.workspace);
              const committedAst = activeWorkspace;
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
              workspace: activeWorkspace,
              workspaceRevision,
              compiled: compileWorkspaceAst(activeWorkspace),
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
            detectedGpuSnapshot = report.detectedGpu;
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
            detectedGpuSnapshot = saved.report.detectedGpu;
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
            detectedGpuSnapshot = deleted.report.detectedGpu;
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
            if (envSwitchInProgress) {
              throw new EnvSecurityError(
                'E_ENV_BUSY_QUEUE',
                409,
                'ComfyUI 环境配置正在切换中，暂时拒绝新出图入队；请等待环境切换完成后再试。',
              );
            }
            const body = await readJsonBody(req);
            const workspace = isScratchWorkspaceCandidate(body.workspace)
              ? body.workspace
              : activeWorkspace;
            const targetQueue: QueueLane = body.targetQueue === 'idle' ? 'idle' : 'normal';
            const seedOverride =
              typeof body.seedOverride === 'number' && Number.isFinite(body.seedOverride)
                ? body.seedOverride
                : undefined;
            const userApproved = body.userApproved === true;

            const hostPrepared = await compileWorkspaceOnHost(workspace, {
              ...(seedOverride !== undefined ? { seedOverride } : {}),
            });
            const result = runtime.queueScheduler.submitWorkspace({
              workspace: hostPrepared.workspace,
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
              currentGateMode: activeWorkspace.gateMode,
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
            const targetWorkspace = planReq.workspace ?? activeWorkspace;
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
              baseWorkspace: planReq?.workspace ?? activeWorkspace,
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
            authoritativeGateMode = 'review_first';
            gateModeEpoch += 1;
            const revBeforeCell = workspaceRevision;
            const epochBeforeCell = gateModeEpoch;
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
            if (workspaceRevision !== revBeforeCell || gateModeEpoch !== epochBeforeCell) {
              sendJson(res, 409, {
                ok: false,
                code: 'E_WORKSPACE_STALE_REVISION',
                error: '采纳批次单格期间工作区已被更新，已保留最新画布',
                workspaceRevision,
                gateMode: authoritativeGateMode,
                workspace: activeWorkspace,
              });
              return;
            }
            const nextRev = schedulePersistWorkspace(
              setGateModeOnAst(hostCompiled.workspace, 'review_first'),
            );
            const committedAst = activeWorkspace;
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
            const removeClient = () => sseClients.delete(res);
            if (res.once) res.once('close', removeClient);
            else req.on('close', removeClient);
            const lastEventIdHeader = req.headers['last-event-id'];
            const lastSeq = Number.parseInt(
              Array.isArray(lastEventIdHeader) ? (lastEventIdHeader[0] ?? '') : (lastEventIdHeader ?? ''),
              10,
            );

            const { frame: snapshotFrame } = formatSseFrame('snapshot', buildSnapshotPayload());
            res.write(snapshotFrame);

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
    unregisterTools();
    const drain=storyboard?.dispose();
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

import { StoryboardManager } from './storyboard-manager.js';
import { actions } from './tools/storyboard.js';
export * from './storyboard-manager.js';
export * from './ecosystem-bridge.js';
export * from './lora-inspector.js';
