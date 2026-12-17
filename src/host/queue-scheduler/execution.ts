import { compileLiveSketchPreviewOnHost } from '../../compiler/compile.js';
import { requestLoopbackRelease } from '../loopback-federation.js';
import { expandCustomMacroGroups } from '../../compiler/macro-expander.js';
import { firstLastNode, hasFirstLastVram, isFirstLast, isVideo, videoDiagnostics } from '../../compiler/motion.js';
import { safeWeight } from '../../compiler/creative-guards.js';
import { referenceInputs } from '../../compiler/creative-guards.js';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, readFileSync } from 'node:fs';
import { lstat, readFile, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyHardwareTierToWorkspace,
  collectActiveWorkflowTopology,
  compileWorkspaceAst,
  extractWorkspaceReferenceInputPath,
  resolveArchSamplingDefaults,
  validateComfyPromptGuardrails,
} from '../../compiler/index.js';
import type {
  CompileDiagnostic,
  CompileOutput,
  ComfyPromptGraph,
  DeadlockRecoveryOffer,
  ExecutionGateMode,
  HardwareTierId,
  MeasuredInpaintMaskInfo,
  MeasuredInputImageInfo,
  ModelArch,
  QueueJobRecord,
  ScratchBlockNode,
  ScratchWorkspaceAst,
  SimulatorMode,
} from '../../shared/index.js';
import {
  ComfyPromptRejectedError,
  extractModelsFromObjectInfo,
  extractRawLoraChoicesFromObjectInfo,
  isConfirmedTerminalHistoryEntry,
  isValidComfyQueueEntry,
  validateUploadedInputImageReceipt,
  type ComfyClient,
  type ComfyOutputImageRef,
  type ComfyPromptHistoryEntry,
  type ComfyWsMessageEvent,
  type ComfyWsSession,
  type ExternalLoraIdentityProof,
} from '../comfy-client.js';
import { EnvSecurityError } from '../env-security.js';
import {
  assertSafeGgufFilename,
  verifyGgufFileWithinRealRoot,
} from '../gguf-security.js';
import { verifyImpactPackDecodeCapability } from '../custom-node-manager.js';
import {
  measureWorkspaceInpaintMasks,
  measureWorkspaceInpaintMasksSync,
  measureWorkspaceInputImages,
  measureWorkspaceInputImagesSync,
  resolveIsolatedFrozenStagingRoot,
} from '../mask-inspector.js';
import {
  canonicalTmpdir,
  getCommittedWeightRecord,
  isPathInsideRoot,
  materializeImmutablePinnedFileWithinRealRoot,
  PathBoundaryViolationError,
  type PinImmutableFileFsOps,
  readFileWithinRealRoot,
  writeFileAtomicallyWithinRealRoot,
  resolveRealPathWithinRoot,
  runWithWeightCommitLock,
} from '../network-security.js';
import type { ProcessManager } from '../process-manager.js';
import type { SilentDeadlockWatchdog } from '../watchdog.js';
import { type InternalJobEntry, type ActiveRunControl } from "./contracts.js";
import { verifyPromptGgufAssetsOnDisk, verifyCreativeWeights, adaptComfyPromptForRealBackend } from "./runtime-helpers.js";
import { QueueSchedulerIdle } from "./idle-lifecycle.js";

/** Verify the trusted preview compiler's sink, without mutating or rewriting the graph. */
function hasOnlySketchPreviewOutput(prompt: ComfyPromptGraph): boolean {
  if (isVideo(prompt)) return false;
  const outputs = Object.values(prompt).filter((node) => /^(?:Save|Preview|VHS_VideoCombine)/.test(node.class_type));
  return outputs.length === 1 && outputs[0]?.class_type === 'PreviewImage';
}

export class QueueScheduler extends QueueSchedulerIdle {
  protected override async executeSingleJob(entry: InternalJobEntry): Promise<void> {
    const clientId = `dsh_cs_${randomUUID()}`;
    const promptId = randomUUID();
    const collectedImages: ComfyOutputImageRef[] = [];

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    let notifyReconcileBarrierEngaged!: () => void;
    const reconcileBarrierEngagedPromise = new Promise<void>((resolve) => {
      notifyReconcileBarrierEngaged = resolve;
    });

    const runControl: ActiveRunControl = {
      entry,
      clientId,
      promptId,
      collectedImages,
      donePromise,
      wsSession: null,
      wsClosedBeforeSubmit: false,
      lastStepTimestampMs: this.now(),
      submitPhase: 'not_submitted',
      submitPromise: null,
      reconcilePromise: null,
      reconcileBarrierEngagedPromise,
      notifyReconcileBarrierEngaged,
      cancelOperationPromise: null,
      cancelRequested: false,
      deadlockOwned: false,
      settled: false,
      finish: (outcome, errorMsg) => {
        if (runControl.settled) return;
        runControl.settled = true;
        runControl.wsSession?.close();
        runControl.wsSession = null;

        if (outcome !== 'deadlock') {
          this.watchdog.stopMonitoring(entry.record.jobId);
          this.processManager.markIdle();
        }

        const finishedAt = new Date(this.now()).toISOString();
        if (outcome === 'succeeded') {
          const urls = collectedImages.map((img) => this.mediaUrlBuilder(img));
          const succeededPatch: Partial<QueueJobRecord> = {
            status: 'succeeded',
            executingNodeId: null,
            executingClassType: null,
            progressStep: entry.record.totalSteps,
            outputImageUrls: urls.length > 0 ? urls : entry.record.outputImageUrls,
            finishedAt,
          };
          const finalizedRecord: QueueJobRecord = {
            ...entry.record,
            ...succeededPatch,
          };
          const finalizeSucceeded = () => {
            this.lastCompletedJobDeferredAutoPurge =
              entry.deferAutoPurge && !this.pausedByReturn && !this.pendingImmediatePurgeOnReturn;
            for (const listener of entry.ephemeralSketch ? [] : this.jobLifecycleListeners) {
              try {
                listener.onJobSucceeded?.({
                  job: finalizedRecord,
                  workspaceSnapshot: entry.workspaceSnapshot,
                  measuredInputImages: entry.boundMeasuredInputImages,
                  measuredMasks: entry.boundMeasuredMasks,
                  outputImages: [...collectedImages],
                });
              } catch {
                // isolate listener errors
              }
            }
            this.updateJobRecord(entry, succeededPatch);
            if (this.activeRun === runControl) {
              this.activeRun = null;
            }
            resolveDone();
          };
          if (!entry.ephemeralSketch && this.onJobSucceeded) {
            void Promise.resolve(
              this.onJobSucceeded({
                job: finalizedRecord,
                workspaceSnapshot: entry.originalWorkspace ?? entry.workspaceSnapshot,
                measuredInputImages: entry.boundMeasuredInputImages,
                measuredMasks: entry.boundMeasuredMasks,
                outputImages: [...collectedImages],
              }),
            )
              .catch(error => console.warn('成图归档失败', error))
              .finally(finalizeSucceeded);
            return;
          }
          finalizeSucceeded();
          return;
        } else if (outcome === 'failed') {
          this.lastCompletedJobDeferredAutoPurge = false;
          this.updateJobRecord(entry, {
            status: 'failed',
            finishedAt,
            errorMessage: errorMsg ?? '任务执行失败',
          });
        } else if (outcome === 'cancelled') {
          this.lastCompletedJobDeferredAutoPurge = false;
          this.updateJobRecord(entry, {
            status: 'cancelled',
            finishedAt,
          });
        } else if (outcome === 'deadlock') {
          this.lastCompletedJobDeferredAutoPurge = false;
        }

        if (this.activeRun === runControl) {
          this.activeRun = null;
        }
        resolveDone();
      },
    };

    this.lastCompletedJobDeferredAutoPurge = false;
    this.activeRun = runControl;
    this.updateJobRecord(entry, {
      promptId,
      status: 'submitting',
    });

    const firstLast = isFirstLast(entry.comfyPrompt);
    let firstLastVramGb: number | undefined;
    try {
      if (!this.canDispatchSketchEntry(entry)) {
        runControl.finish('cancelled');
        return;
      }
      const compileForEntry = entry.ephemeralSketch ? compileLiveSketchPreviewOnHost : compileWorkspaceAst;
      // On-demand cold start (0 VRAM/RAM used prior to this point)
      await this.processManager.ensureReady();
      if (entry.lane === 'idle' || this.settings.belowNormalPriority) {
        await this.processManager.syncPriorityPolicy(
          entry.lane === 'idle' ? true : this.settings.belowNormalPriority,
        );
      }

      if (runControl.settled || runControl.cancelRequested || this.disposed) {
        if (!runControl.settled) {
          runControl.finish('cancelled');
        }
        return;
      }

      if (firstLast) {
        // Do not use the cached or user-configured value for this 14B profile.
        // Check before uploading snapshots to a remote backend or posting the prompt.
        const device = (await this.comfyClient.getSystemStats()).devices?.[0];
        const bytes = device?.vram_total;
        const measured = typeof bytes === 'number' && device?.type && device.type !== 'cpu' ? bytes / 2 ** 30 : NaN;
        if (!hasFirstLastVram(measured)) {
          throw new ComfyPromptRejectedError('首尾帧要求实际 GPU 显存至少 24 GiB，无法确认时不派发。', 422);
        }
        firstLastVramGb = measured;
        const info = (await this.comfyClient.getObjectInfo(firstLastNode))[firstLastNode] as {
          input?: { required?: Record<string, unknown>; optional?: Record<string, unknown> };
          output?: unknown;
        } | undefined;
        const sockets = { ...info?.input?.required, ...info?.input?.optional };
        const expected = { start_image: 'IMAGE', end_image: 'IMAGE',
          clip_vision_start_image: 'CLIP_VISION_OUTPUT', clip_vision_end_image: 'CLIP_VISION_OUTPUT' };
        if (!Array.isArray(info?.output) || info.output.join(',') !== 'CONDITIONING,CONDITIONING,LATENT' ||
            !Object.entries(expected).every(([key, type]) => {
              const socket = sockets[key];
              return Array.isArray(socket) && socket[0] === type;
            })) {
          throw new ComfyPromptRejectedError('后端缺少兼容 WanFirstLastFrameToVideo 的双端点接口，不降级为普通首帧。', 422);
        }
      }

      // Second check for forbidden seed & live mask measurement + immutable `_frozen_masks/` snapshot right before submission (R1-07)
      const normalizedSeed = Math.trunc(entry.record.seed);
      if (this.watchdog.isSeedForbidden(entry.record.workspaceId, normalizedSeed)) {
        this.updateJobRecord(entry, { retryForbiddenSameSeed: true }, false);
        runControl.finish(
          'failed',
          `提交后端前二次核验拦截（E_WATCHDOG_SAME_SEED_FORBIDDEN）：Seed (${normalizedSeed}) 已被禁止重试。`,
        );
        return;
      }

      const pinPromise = this.verifyAndPinLoraWeightsAsync(entry.workspaceSnapshot);
      this.activePinWorkPromise = pinPromise;
      let pinnedLoras: Awaited<typeof pinPromise>;
      try {
        pinnedLoras = await pinPromise;
      } finally {
        if (this.activePinWorkPromise === pinPromise) {
          this.activePinWorkPromise = null;
        }
      }
      if (pinnedLoras.error) {
        runControl.finish('failed', pinnedLoras.error);
        return;
      }
      const effectivePinnedMap: Record<string, string> = { ...pinnedLoras.pinnedLoraPaths };
      if (this.processManager.isExternalUnmanagedInstance) {
        const externalLoraErr = await this.verifyExternalPinnedLoraEntitiesAsync({
          pinnedLoraArtifacts: pinnedLoras.pinnedLoraArtifacts,
          unpinnedLoraNames: pinnedLoras.unpinnedLoraNames,
        });
        if (externalLoraErr) {
          runControl.finish('failed', externalLoraErr);
          return;
        }
      }
      const hasPinnedLoras = Object.keys(effectivePinnedMap).length > 0;

      // R2-15: Verify enqueue-time immutable frozen snapshots directly (NEVER re-read mutable inputDir!)
      // Only active blocks reachable from `rootHatId` execute in ComfyUI; detached draft blocks (e.g. bunko `inpaint_dock_1`) are ignored.
      const activeTopology = collectActiveWorkflowTopology(entry.workspaceSnapshot);
      const installedCustomNodeIds = activeTopology.activeBlocks.some(b => b.kind === 'reference_character_lock')
        ? await this.getEnabledNodes?.() : undefined;
      const hasInpaintBlocks = activeTopology.inpaintBlocks.length > 0;
      const hasRefInputBlocks =
        referenceInputs(activeTopology.activeBlocks).length > 0;
      const needsFrozenVerification =
        hasInpaintBlocks ||
        hasRefInputBlocks ||
        Boolean(entry.boundMeasuredMasks) ||
        Boolean(entry.boundMeasuredInputImages);

      if (needsFrozenVerification) {
        const inputDirForStaging = this.getActiveInputDirFn
          ? this.getActiveInputDirFn()
          : this.processManager.activeInputDir;
        const isolatedStagingRoot = resolveIsolatedFrozenStagingRoot(
          inputDirForStaging,
          this.resolveFrozenStagingDir(),
        );

        const verifyFrozenSnapshotDigest = async (
          absPath: string | undefined,
          expectedFp: string | undefined,
          label: string,
        ): Promise<Buffer> => {
          if (!absPath || !expectedFp || !expectedFp.startsWith('sha256:')) {
            throw new Error(`${label} 缺少入队绑定的不可变快照路径或 SHA-256 指纹，已终止任务。`);
          }
          const readSnap = await readFileWithinRealRoot(isolatedStagingRoot, absPath);
          if (!readSnap) {
            throw new Error(`${label} 入队绑定的不可变输入快照已缺失，拒绝回退读取可变原图，已终止任务。`);
          }
          const actualFp = `sha256:${createHash('sha256').update(readSnap.bytes).digest('hex')}`;
          if (actualFp !== expectedFp) {
            throw new Error(
              `${label} 入队快照摘要不匹配（期望 ${expectedFp.slice(0, 19)}…，实际 ${actualFp.slice(0, 19)}…），已终止任务。`,
            );
          }
          return readSnap.bytes;
        };

        let boundMeasuredMasks = entry.boundMeasuredMasks;
        let boundMeasuredInputImages = entry.boundMeasuredInputImages;
        const verifiedMaskBytes = new Map<string, Buffer>();
        const verifiedMaskImageBytes = new Map<string, Buffer>();
        const verifiedInputBytes = new Map<string, Buffer>();

        if (hasInpaintBlocks && (!boundMeasuredMasks || Object.keys(boundMeasuredMasks).length === 0)) {
          runControl.finish('failed', '局部重绘任务缺少入队时固化的不可变遮罩快照，已终止任务。');
          return;
        }
        if (
          hasRefInputBlocks &&
          (!boundMeasuredInputImages || Object.keys(boundMeasuredInputImages).length === 0)
        ) {
          runControl.finish('failed', 'Img2Img/ControlNet 任务缺少入队时固化的不可变输入快照，已终止任务。');
          return;
        }

        try {
          if (boundMeasuredMasks) {
            for (const [blockId, info] of Object.entries(boundMeasuredMasks)) {
              if (!info.maskAreaKnown || !info.frozenRelPath) {
                throw new Error(`局部重绘遮罩（${blockId}）入队固化状态无效，已终止任务。`);
              }
              const mBytes = await verifyFrozenSnapshotDigest(
                info.frozenMaskAbsPath,
                info.fingerprint,
                `局部重绘遮罩（${blockId}）`,
              );
              verifiedMaskBytes.set(blockId, mBytes);
              if (info.frozenImageRelPath) {
                const expectedImgFp =
                  info.imageFingerprint ??
                  `sha256:${path.posix.basename(info.frozenImageRelPath, path.posix.extname(info.frozenImageRelPath))}`;
                const iBytes = await verifyFrozenSnapshotDigest(
                  info.frozenImageAbsPath,
                  expectedImgFp,
                  `局部重绘底图（${blockId}）`,
                );
                verifiedMaskImageBytes.set(blockId, iBytes);
              }
            }
          }
          if (boundMeasuredInputImages) {
            for (const [blockId, refInfo] of Object.entries(boundMeasuredInputImages)) {
              if (!refInfo.valid || !refInfo.frozenRelPath) {
                throw new Error(`参考输入图像（${blockId}）入队固化状态无效，已终止任务。`);
              }
              const rBytes = await verifyFrozenSnapshotDigest(
                refInfo.frozenAbsPath,
                refInfo.fingerprint,
                `参考输入图像（${blockId}）`,
              );
              verifiedInputBytes.set(blockId, rBytes);
            }
          }
        } catch (snapErr) {
          runControl.finish(
            'failed',
            snapErr instanceof Error ? snapErr.message : String(snapErr),
          );
          return;
        }

        const preSubmitMask = {
          workspace: entry.workspaceSnapshot,
          measuredMasks: boundMeasuredMasks,
          measuredInputImages: boundMeasuredInputImages,
        };

        const initialCompiled = compileForEntry(preSubmitMask.workspace, {
            installedCustomNodeIds, vramGb: firstLastVramGb ?? this.getVramGb?.(), backend:this.getRemoteBackend?.(),
          seedOverride: entry.record.seed,
          ...(boundMeasuredMasks ? { measuredMasks: boundMeasuredMasks } : {}),
          ...(boundMeasuredInputImages ? { measuredInputImages: boundMeasuredInputImages } : {}),
          requireHostMaskMeasurement: true,
          ...(hasPinnedLoras ? { pinnedLoraPaths: effectivePinnedMap } : {}),
        });
        if (!initialCompiled.ok || !initialCompiled.comfyPrompt) {
          runControl.finish('failed', initialCompiled.summaryZh);
          return;
        }

        // R1-07 P0: When targeting an external unmanaged ComfyUI instance, upload the verified immutable
        // snapshots via `POST /upload/image` (`overwrite: false`), strictly validate each returned receipt,
        // and re-compile `LoadImage` / `LoadImageMask` to bind the EXACT server-returned `subfolder/name`!
        if (this.processManager.isExternalUnmanagedInstance) {
          if (typeof this.comfyClient.uploadInputImage !== 'function') {
            runControl.finish(
              'failed',
              '外部非托管 ComfyUI 实例缺少 POST /upload/image 上传接口，拒绝提交未绑定的本地输入路径。',
            );
            return;
          }

          if (preSubmitMask.measuredMasks) {
            const remapped: Record<string, MeasuredInpaintMaskInfo> = {};
            for (const [blockId, info] of Object.entries(preSubmitMask.measuredMasks)) {
              let boundMaskRel = info.frozenRelPath;
              let boundImageRel = info.frozenImageRelPath;

              if (info.frozenRelPath) {
                if (!info.frozenMaskAbsPath) {
                  runControl.finish(
                    'failed',
                    `局部重绘遮罩（${blockId}）缺少本地固化快照句柄，已阻断外部上传。`,
                  );
                  return;
                }
                const maskBytes = verifiedMaskBytes.get(blockId) ?? (await readFile(info.frozenMaskAbsPath));
                const maskDir = path.posix.dirname(info.frozenRelPath);
                const rawMaskReceipt = await this.comfyClient.uploadInputImage({
                  filename: path.posix.basename(info.frozenRelPath),
                  subfolder: maskDir === '.' ? '' : maskDir,
                  bytes: maskBytes,
                  mimeType: 'image/png',
                  overwrite: false,
                });
                const validMaskReceipt = validateUploadedInputImageReceipt(rawMaskReceipt);
                boundMaskRel = validMaskReceipt.relativeInputPath;
              }

              if (info.frozenImageRelPath) {
                if (!info.frozenImageAbsPath) {
                  runControl.finish(
                    'failed',
                    `局部重绘参考底图（${blockId}）缺少本地固化快照句柄，已阻断外部上传。`,
                  );
                  return;
                }
                const imgBytes = verifiedMaskImageBytes.get(blockId) ?? (await readFile(info.frozenImageAbsPath));
                const imgDir = path.posix.dirname(info.frozenImageRelPath);
                const rawImgReceipt = await this.comfyClient.uploadInputImage({
                  filename: path.posix.basename(info.frozenImageRelPath),
                  subfolder: imgDir === '.' ? '' : imgDir,
                  bytes: imgBytes,
                  overwrite: false,
                });
                const validImgReceipt = validateUploadedInputImageReceipt(rawImgReceipt);
                boundImageRel = validImgReceipt.relativeInputPath;
              }

              remapped[blockId] = {
                ...info,
                ...(boundMaskRel ? { frozenRelPath: boundMaskRel } : {}),
                ...(boundImageRel ? { frozenImageRelPath: boundImageRel } : {}),
              };
            }
            boundMeasuredMasks = remapped;
          }

          if (preSubmitMask.measuredInputImages) {
            const remappedRefs: Record<string, MeasuredInputImageInfo> = {};
            for (const [blockId, refInfo] of Object.entries(preSubmitMask.measuredInputImages)) {
              if (!refInfo.valid || !refInfo.frozenRelPath || !refInfo.frozenAbsPath) {
                runControl.finish(
                  'failed',
                  `参考输入图像（${blockId}）缺少有效本地固化快照句柄，已阻断外部上传。`,
                );
                return;
              }
              const refBytes = verifiedInputBytes.get(blockId) ?? (await readFile(refInfo.frozenAbsPath));
              const refDir = path.posix.dirname(refInfo.frozenRelPath);
              const rawRefReceipt = await this.comfyClient.uploadInputImage({
                filename: path.posix.basename(refInfo.frozenRelPath),
                subfolder: refDir === '.' ? '' : refDir,
                bytes: refBytes,
                ...(refInfo.mime ? { mimeType: refInfo.mime } : {}),
                overwrite: false,
              });
              const validRefReceipt = validateUploadedInputImageReceipt(rawRefReceipt);
              remappedRefs[blockId] = {
                ...refInfo,
                frozenRelPath: validRefReceipt.relativeInputPath,
              };
            }
            boundMeasuredInputImages = remappedRefs;
          }

          const boundCompiled = compileForEntry(preSubmitMask.workspace, {
            installedCustomNodeIds, vramGb: firstLastVramGb ?? this.getVramGb?.(), backend:this.getRemoteBackend?.(),
            seedOverride: entry.record.seed,
            ...(boundMeasuredMasks ? { measuredMasks: boundMeasuredMasks } : {}),
            ...(boundMeasuredInputImages
              ? { measuredInputImages: boundMeasuredInputImages }
              : {}),
            requireHostMaskMeasurement: true,
            ...(hasPinnedLoras ? { pinnedLoraPaths: effectivePinnedMap } : {}),
          });
          if (!boundCompiled.ok || !boundCompiled.comfyPrompt) {
            runControl.finish('failed', boundCompiled.summaryZh);
            return;
          }
          entry.comfyPrompt = boundCompiled.comfyPrompt;
        } else {
          entry.comfyPrompt = initialCompiled.comfyPrompt;
        }
      } else if (hasPinnedLoras) {
        const loraPinnedCompiled = compileForEntry(entry.workspaceSnapshot, {
          seedOverride: entry.record.seed,
          pinnedLoraPaths: effectivePinnedMap,
        });
        if (!loraPinnedCompiled.ok || !loraPinnedCompiled.comfyPrompt) {
          runControl.finish('failed', loraPinnedCompiled.summaryZh);
          return;
        }
        entry.comfyPrompt = loraPinnedCompiled.comfyPrompt;
      }

      const handleWsEvent = (ev: ComfyWsMessageEvent): void => {
        if (runControl.settled || runControl.deadlockOwned) return;

        switch (ev.kind) {
          case 'execution_start': {
            if (ev.promptId === promptId) {
              runControl.submitPhase = 'accepted';
              runControl.lastStepTimestampMs = this.now();
              this.watchdog.recordHeartbeat({ source: 'ws_execution_start' });
            }
            break;
          }
          case 'executing': {
            if (ev.promptId && ev.promptId !== promptId) break;
            if (ev.promptId === promptId) {
              runControl.submitPhase = 'accepted';
            }
            if (ev.nodeId !== null) {
              this.watchdog.recordHeartbeat({ source: 'ws_executing', nodeId: ev.nodeId });
              this.updateJobRecord(entry, {
                executingNodeId: ev.nodeId,
                executingClassType: entry.comfyPrompt[ev.nodeId]?.class_type ?? null,
              });
            } else if (ev.promptId === promptId) {
              void this.finalizeSuccessWithHistoryFallback(
                entry,
                promptId,
                collectedImages,
                runControl,
              ).catch(() => {});
            }
            break;
          }
          case 'progress': {
            if (ev.promptId && ev.promptId !== promptId) break;
            if (ev.promptId === promptId) {
              runControl.submitPhase = 'accepted';
            }
            const nowMs = this.now();
            const elapsedSec = Math.max(0.001, (nowMs - runControl.lastStepTimestampMs) / 1_000);
            runControl.lastStepTimestampMs = nowMs;
            const secPerIter = Number(elapsedSec.toFixed(2));
            this.watchdog.recordHeartbeat({
              source: 'ws_progress',
              nodeId: ev.nodeId,
              step: ev.value,
              totalSteps: ev.max,
              secPerIter,
            });
            this.updateJobRecord(entry, {
              ...(ev.nodeId && {
                executingNodeId: ev.nodeId,
                executingClassType: entry.comfyPrompt[ev.nodeId]?.class_type ?? null,
              }),
              progressStep: ev.value,
              totalSteps: ev.max,
              secPerIter,
            });
            break;
          }
          case 'preview_binary': {
            this.watchdog.recordHeartbeat({ source: 'ws_preview_binary' });
            if (entry.ephemeralSketch) break; // The sketch only publishes a generation-tagged guarded result.
            this.updateJobRecord(
              entry,
              {
                previewDataUrl: ev.preview.dataUrl,
              },
              false,
            );
            this.onPreviewFrame?.({
              jobId: entry.record.jobId,
              promptId,
              step: entry.record.progressStep,
              totalSteps: entry.record.totalSteps,
              previewDataUrl: ev.preview.dataUrl,
            });
            break;
          }
          case 'executed': {
            if (ev.promptId && ev.promptId !== promptId) break;
            if (ev.promptId === promptId) {
              runControl.submitPhase = 'accepted';
            }
            this.watchdog.recordHeartbeat({ source: 'ws_executed', nodeId: ev.nodeId });
            for (const img of ev.images) {
              if (!collectedImages.some((existing) => existing.filename === img.filename)) {
                collectedImages.push(img);
              }
            }
            break;
          }
          case 'execution_success': {
            if (ev.promptId === promptId) {
              runControl.submitPhase = 'accepted';
              void this.finalizeSuccessWithHistoryFallback(
                entry,
                promptId,
                collectedImages,
                runControl,
              ).catch(() => {});
            }
            break;
          }
          case 'execution_error': {
            if (ev.promptId && ev.promptId !== promptId) break;
            runControl.finish('failed', ev.exceptionMessage);
            break;
          }
          case 'execution_interrupted': {
            if (ev.promptId && ev.promptId !== promptId) break;
            runControl.finish('cancelled');
            break;
          }
          case 'status':
          case 'unknown_json':
            break;
        }
      };

      // Open WS BEFORE POST /prompt so fast nodes never miss initial executing/progress frames
      const wsSession = await this.comfyClient.connectWs({
        clientId,
        onEvent: handleWsEvent,
        onClose: () => {
          if (runControl.settled || runControl.deadlockOwned) return;
          if (runControl.submitPhase === 'not_submitted') {
            runControl.wsClosedBeforeSubmit = true;
            return;
          }
          // R1-10 P0: NEVER settle `failed` or release the serial slot immediately on WS disconnect!
          // Reconcile `/queue` + `/history/{promptId}` (or force-restart on timeout) before freeing slot!
          void this.reconcileBackendRunUntilTerminal(
            runControl,
            'ComfyUI WebSocket 连接在任务运行期间意外断开',
          );
        },
      });
      runControl.wsSession = wsSession;

      if (runControl.settled || runControl.cancelRequested || this.disposed) {
        if (!runControl.settled) {
          runControl.finish('cancelled');
        }
        return;
      }
      if (runControl.wsClosedBeforeSubmit) {
        runControl.finish('failed', 'ComfyUI WebSocket 连接在提交任务前意外断开');
        return;
      }

      this.processManager.markExecuting();
      this.watchdog.startMonitoring({
        jobId: entry.record.jobId,
        workspaceId: entry.record.workspaceId,
        arch: entry.record.arch,
        tier: entry.record.tier,
        seed: entry.record.seed,
      });

      const activeSharedRoot = await this.resolveEffectiveSharedDirAsync();
      if (isVideo(entry.comfyPrompt)) {
        const total = firstLastVramGb === undefined ? (await this.comfyClient.getSystemStats()).devices?.[0]?.vram_total : undefined;
        const vramGb = firstLastVramGb ?? (total ? total / 2 ** 30 : this.getVramGb?.() || 8);
        const blocked = videoDiagnostics(entry.comfyPrompt, entry.record.tier, vramGb).find(d => d.severity === 'BLOCK');
        if (blocked) throw new ComfyPromptRejectedError(blocked.messageZh,422);
      }
      await verifyPromptGgufAssetsOnDisk(entry.comfyPrompt, activeSharedRoot);
      await this.verifyPromptImpactPackCapabilityAsync(entry.comfyPrompt, entry.record.arch, entry.record.tier);
      let effectivePrompt = entry.comfyPrompt;
      if (this.settings.simulatorMode === 'disabled') {
        if (firstLast || Object.values(entry.comfyPrompt).some(n => /^(DualCLIPLoader|WanImageToVideo|IPAdapter|TextEncodeQwenImageEdit)/.test(n.class_type)))
          await verifyCreativeWeights(entry.comfyPrompt,activeSharedRoot,
            this.processManager.remoteAttached ? await this.comfyClient.getObjectInfo() : undefined);
        let normalizeWindowsBackslash = false;
        if (process.platform === 'win32' && typeof this.comfyClient.getObjectInfo === 'function') {
          try {
            const loraInfo = await this.comfyClient.getObjectInfo('LoraLoader');
            const choices =
              ((loraInfo?.LoraLoader as Record<string, unknown> | undefined)?.input as
                | Record<string, unknown>
                | undefined)?.required;
            const loraList = (choices as Record<string, unknown> | undefined)?.lora_name;
            if (
              Array.isArray(loraList) &&
              Array.isArray(loraList[0]) &&
              (loraList[0] as unknown[]).some((x) => typeof x === 'string' && x.includes('\\'))
            ) {
              normalizeWindowsBackslash = true;
            }
          } catch {
            normalizeWindowsBackslash = false;
          }
        }
        effectivePrompt = adaptComfyPromptForRealBackend(
          entry.comfyPrompt,
          activeSharedRoot,
          { normalizeWindowsBackslash },
        );
      }
      entry.comfyPrompt = effectivePrompt;

      // No peer traffic for previews, simulators, remote sessions or other ports.
      // Check after local validation, before the first /prompt. Never auto-retry a busy peer.
      if (this.settings.simulatorMode === 'disabled' && !this.processManager.remoteAttached) {
        const courtesy = await requestLoopbackRelease({
          local: this.getRemoteBackend?.() === undefined,
          baseUrl: this.comfyClient.baseUrl,
          vramGb: this.getVramGb?.(),
          measureGb: async signal => {
            const stats = await this.comfyClient.getSystemStats(signal);
            return (stats.devices?.[0]?.vram_total ?? 0) / 2 ** 30;
          },
          cancelled: () => runControl.settled || runControl.cancelRequested || this.disposed
            || runControl.deadlockOwned || runControl.wsClosedBeforeSubmit,
        });
        if (runControl.deadlockOwned) {
          await donePromise;
          return;
        }
        if (runControl.settled || runControl.cancelRequested || this.disposed) {
          if (!runControl.settled) runControl.finish('cancelled');
          return;
        }
        if (runControl.wsClosedBeforeSubmit) {
          runControl.finish('failed', 'ComfyUI WebSocket 连接在提交任务前意外断开');
          return;
        }
        if (courtesy === 'busy') {
          runControl.finish('failed', 'MuseWish 正在使用显存，未向 ComfyUI 提交任务。请等音乐任务完成后重试。');
          return;
        }
      }

      if (entry.ephemeralSketch) {
        if (!hasOnlySketchPreviewOutput(effectivePrompt)) {
          runControl.finish('failed');
          return;
        }
        const backendIdle = await this.sketchBackendIsQuiescent();
        if (runControl.deadlockOwned) { await donePromise; return; }
        if (runControl.settled || runControl.cancelRequested || this.disposed ||
            runControl.wsClosedBeforeSubmit || !backendIdle || !this.claimSketchPost(entry)) {
          if (!runControl.settled) runControl.finish(backendIdle ? 'cancelled' : 'failed');
          return;
        }
      }
      this.modelsPotentiallyLoaded = true;
      this.modelLoadGeneration += 1;
      runControl.submitPhase = 'submitting';
      const submitReqPromise = this.comfyClient.submitPrompt({
        prompt: effectivePrompt,
        clientId,
        promptId,
      });
      const trackedSubmit = submitReqPromise.then(
        () => {
          runControl.submitPhase = 'accepted';
        },
        (submitErr: unknown) => {
          if (runControl.submitPhase === 'submitting') {
            // R1-10 P0: ONLY reset to `not_submitted` when ComfyUI explicitly rejected prompt validation;
            // transport/timeout/5xx errors transition to `unknown_submitted` so we reconcile before freeing slot!
            runControl.submitPhase =
              submitErr instanceof ComfyPromptRejectedError
                ? 'not_submitted'
                : 'unknown_submitted';
          }
        },
      );
      runControl.submitPromise = trackedSubmit;
      await submitReqPromise;
      runControl.submitPhase = 'accepted';

      if (!runControl.settled && !runControl.deadlockOwned) {
        this.watchdog.recordHeartbeat({ source: 'job_submitted' });
        this.updateJobRecord(entry, {
          status: 'running',
          startedAt: new Date(this.now()).toISOString(),
        });
      }

      await donePromise;
    } catch (err) {
      if (!runControl.deadlockOwned) {
        const errMsg = err instanceof Error ? err.message : '提交或执行 ComfyUI 任务失败';
        if (runControl.settled) {
          await donePromise;
        } else if (runControl.submitPhase === 'not_submitted') {
          if (runControl.cancelRequested) {
            runControl.finish('cancelled');
          } else {
            runControl.finish('failed', errMsg);
          }
        } else {
          // R1-10 P0: `submitPhase` is `unknown_submitted` or `accepted` — reconcile backend terminal state
          // (or complete managed recovery) BEFORE releasing the `concurrency = 1` serial slot!
          await this.reconcileBackendRunUntilTerminal(runControl, errMsg);
        }
      } else {
        await donePromise;
      }
    } finally {
      if (runControl.reconcilePromise) {
        await runControl.reconcilePromise.catch(() => {});
      }
      // R1-10: Cancel fence — NEVER release the serial slot to Job B while A's `/interrupt` or cancel confirmation is still in flight!
      if (runControl.cancelOperationPromise) {
        await runControl.cancelOperationPromise.catch(() => {});
      }
      if ((this.processManager.remoteAttached || isVideo(entry.comfyPrompt)) &&
          (!firstLast || runControl.submitPhase !== 'not_submitted')) {
        try {
          await this.comfyClient.freeMemory({ unloadModels: true, freeMemory: true });
          this.modelsPotentiallyLoaded = false;
          this.purgeCount++;
          this.autoPurgeCount++;
          this.lastPurgeAt = new Date(this.now()).toISOString();
          this.lastPurgeError = null;
        } catch (error) {
          this.lastPurgeError = String(error);
          console.warn('视频作业显存回收失败', error);
        }
      }
    }
  }

  protected override async finalizeSuccessWithHistoryFallback(
    entry: InternalJobEntry,
    promptId: string,
    collectedImages: ComfyOutputImageRef[],
    runControl: ActiveRunControl,
  ): Promise<void> {
    if (runControl.settled || runControl.deadlockOwned) return;
    if (collectedImages.length === 0) {
      const history = await this.comfyClient.getHistory(promptId).catch(() => null);
      if (isConfirmedTerminalHistoryEntry(history)) {
        for (const outVal of Object.values(history.outputs)) {
          for (const img of outVal.images ?? []) {
            if (!collectedImages.some((existing) => existing.filename === img.filename)) {
              collectedImages.push(img);
            }
          }
        }
      }
    }
    runControl.finish('succeeded');
  }
}
