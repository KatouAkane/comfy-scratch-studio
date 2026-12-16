import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { buildPresetWorkspaceAst } from '../../compiler/index.js';
import {
  type DetectedGpuHardwareInfo,
  type ExecutionGateMode,
  type ScratchWorkspaceAst,
  type SseEventEnvelope,
  type SseEventType,
  type TwinGpuProfileId,
  type TwinGpuProfileSpec,
} from '../../shared/index.js';
import { type ComfyHostAdapter } from '../../core/index.js';
import { BatchSweepManager } from '../batch-sweep-manager.js';
import {
  EnvSecurityError,
  type ExecutionTrustContext,
  resolveAndValidateComfyDestination,
  validateComfyBaseUrl,
  validateLocalFilesystemPath,
  validateLocalFilesystemPathSync,
  verifyTrustedComfyLayout,
  verifyTrustedPythonInterpreter,
} from '../env-security.js';
import { withFileCommitLock, writeFileAtomicallyWithinRealRoot } from '../network-security.js';
import {
  type RuntimeEnvOverrides,
  type AppliedEnvOverrideOutcome,
  type HostRuntimeDeps,
  type HostRuntimeInstance,
  createHostSettingsReader,
} from '../host-settings.js';
import { createHostRuntime } from '../host-runtime.js';
import {
  SSE_REPLAY_BUFFER_LIMIT,
  REPLAYABLE_ALERT_EVENTS,
  isScratchWorkspaceCandidate,
  hydrateWorkspaceForInstalledKreaWeights,
} from '../http-helpers.js';
import { StoryboardManager } from '../storyboard-manager.js';

/** Per-mount trust, state, persistence and serialized environment transitions.
 * Mutable properties remain live across requests, including after async compilation.
 */
export function createHostFoundation(adapter: ComfyHostAdapter, runtimeDeps?: HostRuntimeDeps) {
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
  const sketchSseClients = new Set<ServerResponse>();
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
    const recipients = type === 'sketch_state' ? sketchSseClients : sseClients;
    if (recipients.size === 0 && !REPLAYABLE_ALERT_EVENTS.has(type)) return;
    const { frame } = formatSseFrame(type, payload);
    for (const clientRes of recipients) {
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
      if (backendChanged && runtime.queueScheduler.hasSketchEnvironmentHold()) {
        throw new EnvSecurityError('E_ENV_BUSY_QUEUE', 409, '请先关闭草图预览并等待临时会话释放。');
      }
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

        broadcastSse('snapshot', buildSnapshotPayloadRef!());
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
      broadcastSse('snapshot', buildSnapshotPayloadRef!());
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

  return {
    adapter,
    runtimeDeps,
    stateStorageDir,
    persistState,
    settings,
    setGateModeOnAst,
    schedulePersistWorkspace,
    refreshActiveWorkspaceAtCurrentRevision,
    sseClients,
    sketchSseClients,
    recentAlertFrames,
    formatSseFrame,
    broadcastSse,
    runtime,
    withEnvApplyLock,
    applyEnvOverridesUnlocked,
    get detectedGpuSnapshot(): DetectedGpuHardwareInfo | null { return detectedGpuSnapshot; },
    set detectedGpuSnapshot(value: DetectedGpuHardwareInfo | null) { detectedGpuSnapshot = value; },
    get detectedCudaGpuLabel(): string | null { return detectedCudaGpuLabel; },
    set detectedCudaGpuLabel(value: string | null) { detectedCudaGpuLabel = value; },
    get cachedHasLocalDistro(): boolean { return cachedHasLocalDistro; },
    set cachedHasLocalDistro(value: boolean) { cachedHasLocalDistro = value; },
    get activeWorkspace(): ScratchWorkspaceAst { return activeWorkspace; },
    set activeWorkspace(value: ScratchWorkspaceAst) { activeWorkspace = value; },
    get workspaceRevision(): number { return workspaceRevision; },
    set workspaceRevision(value: number) { workspaceRevision = value; },
    get authoritativeGateMode(): ExecutionGateMode { return authoritativeGateMode; },
    set authoritativeGateMode(value: ExecutionGateMode) { authoritativeGateMode = value; },
    get gateModeEpoch(): number { return gateModeEpoch; },
    set gateModeEpoch(value: number) { gateModeEpoch = value; },
    get lastWorkspacePersistError(): Error | null { return lastWorkspacePersistError; },
    get storyboard(): StoryboardManager | undefined { return storyboard; },
    set storyboard(value: StoryboardManager | undefined) { storyboard = value; },
    get buildSnapshotPayloadRef(): (() => Record<string, unknown>) | null { return buildSnapshotPayloadRef; },
    set buildSnapshotPayloadRef(value: (() => Record<string, unknown>) | null) { buildSnapshotPayloadRef = value; },
    get envSwitchInProgress(): boolean { return envSwitchInProgress; },
    set envSwitchInProgress(value: boolean) { envSwitchInProgress = value; },
    get batchSweepManagerRef(): BatchSweepManager | null { return batchSweepManagerRef; },
    set batchSweepManagerRef(value: BatchSweepManager | null) { batchSweepManagerRef = value; },
  };
}

export type HostFoundation = ReturnType<typeof createHostFoundation>;
