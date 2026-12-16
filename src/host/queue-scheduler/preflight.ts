import { compileLiveSketchPreviewOnHost } from '../../compiler/compile.js';
import { SKETCH_PREVIEW_COMPILATION } from './contracts.js';
import { requestLoopbackRelease } from '../loopback-federation.js';
import { expandCustomMacroGroups } from '../../compiler/macro-expander.js';
import { isVideo, videoDiagnostics } from '../../compiler/motion.js';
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
import { type QueueLane, type SubmitWorkspaceParams, type SubmitWorkspaceResult, type PinnedLoraArtifact, type PreparedSubmission, type InternalJobEntry } from "./contracts.js";
import { SameSeedForbiddenError, applySeedToWorkspace, computeTotalStepsFromPrompt } from "./runtime-helpers.js";
import { QueueSchedulerReconciliation } from "./reconciliation.js";

export abstract class QueueSchedulerPreflight extends QueueSchedulerReconciliation {
  override verifyPinnedLoraShaForWorkspace(workspace: ScratchWorkspaceAst): CompileDiagnostic | null {
    return this.verifyPinnedLoraShaSync(workspace);
  }

  protected override resolveFrozenStagingDir(): string {
    return this.getActiveFrozenInputDirFn
      ? this.getActiveFrozenInputDirFn()
      : this.processManager.activeFrozenInputDir;
  }

  override resolveEffectiveSharedDirSync(): string {
    if (this.resolveSharedDirFn) {
      const maybeSync = this.resolveSharedDirFn();
      if (typeof maybeSync === 'string') {
        const trimmed = maybeSync.trim();
        this.cachedResolvedSharedDir = trimmed;
        return trimmed;
      }
      void Promise.resolve(maybeSync)
        .then((resolved) => {
          if (typeof resolved === 'string' && resolved.trim()) {
            this.cachedResolvedSharedDir = resolved.trim();
          }
        })
        .catch(() => {});
      if (this.cachedResolvedSharedDir) {
        return this.cachedResolvedSharedDir;
      }
    }

    const configured = this.settings.comfySharedDir?.trim() ?? '';
    if (!configured) return '';
    if (
      this.settings.simulatorMode === 'rx9070xt_twin' &&
      configured.replace(/\//g, '\\').toLowerCase() === 'e:\\comfy-desktop\\comfyui-shared'
    ) {
      try {
        accessSync(configured);
        return configured;
      } catch {
        return path.join(
          canonicalTmpdir(),
          process.env.VITEST
            ? `dsh-comfy-scratch-shared-twin-${process.pid}`
            : 'dsh-comfy-scratch-shared-twin',
        );
      }
    }
    return configured;
  }

  protected override async resolveEffectiveSharedDirAsync(): Promise<string> {
    if (this.resolveSharedDirFn) {
      const resolved = (await this.resolveSharedDirFn()).trim();
      if (resolved) {
        this.cachedResolvedSharedDir = resolved;
      }
      return resolved;
    }
    return this.resolveEffectiveSharedDirSync();
  }

  protected override verifyPinnedLoraShaSync(workspace: ScratchWorkspaceAst): CompileDiagnostic | null {
    const sharedDir = this.resolveEffectiveSharedDirSync();
    const lorasBase = sharedDir ? path.resolve(sharedDir, 'models', 'loras') : null;

    for (const block of Object.values(workspace.blocks)) {
      if (block.kind !== 'lora_stack_item' || block.disabled) continue;
      const expectedSha =
        typeof block.params.expectedLoraSha256 === 'string'
          ? block.params.expectedLoraSha256.trim().toLowerCase()
          : '';
      if (!expectedSha) continue;
      const loraName =
        typeof block.params.loraName === 'string' ? block.params.loraName.trim() : '';
      if (!loraName) continue;

      if (lorasBase) {
        const candidatePath = path.resolve(lorasBase, loraName);
        if (!isPathInsideRoot(lorasBase, candidatePath, { allowEqual: false })) {
          return {
            code: 'E_LORA_ARTIFACT_SUPERSEDED',
            severity: 'BLOCK',
            blockId: block.id,
            messageZh: `验收画布绑定的 LoRA 路径「${loraName}」超出安全目录边界，已拦截提交。`,
            remediationZh: '请从最新炼丹会话重新生成验收画布。',
          };
        }
        const committed = getCommittedWeightRecord(candidatePath);
        if (committed && committed.sha256 !== expectedSha) {
          return {
            code: 'E_LORA_ARTIFACT_SUPERSEDED',
            severity: 'BLOCK',
            blockId: block.id,
            messageZh: `验收画布绑定的 LoRA 权重「${loraName}」已被新权重覆盖替换（期望 sha256=${expectedSha.slice(0, 12)}…，当前=${committed.sha256.slice(0, 12)}…），禁止错挂旧摘要出图。`,
            remediationZh: '请使用最新完成的炼丹会话重新生成验收画布。',
          };
        }
        try {
          const diskBytes = readFileSync(candidatePath);
          const actualSha = createHash('sha256').update(diskBytes).digest('hex');
          if (actualSha !== expectedSha) {
            return {
              code: 'E_LORA_ARTIFACT_SUPERSEDED',
              severity: 'BLOCK',
              blockId: block.id,
              messageZh: `验收画布绑定的磁盘 LoRA 权重「${loraName}」摘要不匹配（期望 sha256=${expectedSha.slice(0, 12)}…，实际=${actualSha.slice(0, 12)}…），已拦截错挂提交。`,
              remediationZh: '请使用最新完成的炼丹会话重新生成验收画布。',
            };
          }
        } catch {
          return {
            code: 'E_LORA_ARTIFACT_SUPERSEDED',
            severity: 'BLOCK',
            blockId: block.id,
            messageZh: `未找到验收画布绑定的 LoRA 权重文件「${loraName}」，已拦截提交。`,
            remediationZh: '请确认权重文件存在或重新安装后再试。',
          };
        }
      }
    }
    return null;
  }


  /**
   * R1-17 P1: Verifies LoRA weights under `runWithWeightCommitLock` AND materializes content-addressed
   * immutable `<arch>/_pinned/<sha256>.safetensors` (`0o444`) files so concurrent `LoraHub`/`TrainerHub`
   * overwrites between verification, mask inspection, WS handshake, `POST /prompt`, and ComfyUI's lazy
   * `LoraLoader` execution can NEVER swap the loaded bytes!
   */
  protected override async verifyAndPinLoraWeightsAsync(workspace: ScratchWorkspaceAst): Promise<{
    readonly error: string | null;
    readonly pinnedLoraPaths: Readonly<Record<string, string>>;
    readonly pinnedLoraArtifacts: readonly PinnedLoraArtifact[];
    readonly unpinnedLoraNames: readonly string[];
  }> {
    const activeLoraBlocks = Object.values(workspace.blocks).filter(
      (b) =>
        b.kind === 'lora_stack_item' &&
        !b.disabled &&
        typeof b.params.loraName === 'string' &&
        b.params.loraName.trim().length > 0,
    );
    const sharedDirRaw = await this.resolveEffectiveSharedDirAsync();
    if (!sharedDirRaw) {
      return {
        error: null,
        pinnedLoraPaths: {},
        pinnedLoraArtifacts: [],
        unpinnedLoraNames: activeLoraBlocks.map((b) => String(b.params.loraName).trim()),
      };
    }
    const lorasBase = path.resolve(sharedDirRaw, 'models', 'loras');
    const pinnedLoraPaths: Record<string, string> = {};
    const pinnedLoraArtifacts: PinnedLoraArtifact[] = [];
    const unpinnedLoraNames: string[] = [];

    for (const block of activeLoraBlocks) {
      const expectedSha =
        typeof block.params.expectedLoraSha256 === 'string'
          ? block.params.expectedLoraSha256.trim().toLowerCase()
          : '';
      const loraName =
        typeof block.params.loraName === 'string' ? block.params.loraName.trim() : '';
      if (!loraName) continue;

      const candidatePath = path.resolve(lorasBase, loraName);
      if (!isPathInsideRoot(lorasBase, candidatePath, { allowEqual: false })) {
        return {
          error: `提交后端前检测到 LoRA 路径「${loraName}」越出安全目录边界，已终止提交。`,
          pinnedLoraPaths: {},
          pinnedLoraArtifacts: [],
          unpinnedLoraNames: [],
        };
      }

      // R1-17 P1: Acquire `candidatePath` commit lock ONLY across source snapshot read & SHA check,
      // releasing it BEFORE calling `materializeImmutablePinnedFileWithinRealRoot` (which locks the
      // canonical `_pinned` target once), preventing nested-lock deadlocks when `candidatePath` is
      // ALREADY an immutable `_pinned/<sha256>.safetensors` artifact!
      const sourceOutcome = await runWithWeightCommitLock(
        candidatePath,
        async (): Promise<
          | { readonly error: string }
          | { readonly bytes: Buffer; readonly actualSha: string }
          | { readonly skipUnpinnedMissing: true }
        > => {
          if (expectedSha) {
            const committed = getCommittedWeightRecord(candidatePath);
            if (committed && committed.sha256 !== expectedSha) {
              return {
                error: `提交后端前检测到验收画布绑定的 LoRA 权重「${loraName}」已被替换（期望 sha256=${expectedSha.slice(0, 12)}…，当前=${committed.sha256.slice(0, 12)}…），已终止提交。`,
              };
            }
          }

          let read = await readFileWithinRealRoot(lorasBase, candidatePath).catch((err) => {
            if (err instanceof PathBoundaryViolationError) {
              throw err;
            }
            return null;
          });

          if (!read && this.resolveExtraLoraDirsFn) {
            for (const extraDir of this.resolveExtraLoraDirsFn()) {
              const resolvedExtraRoot = path.resolve(extraDir);
              const extraCandidate = path.resolve(resolvedExtraRoot, loraName);
              if (!isPathInsideRoot(resolvedExtraRoot, extraCandidate, { allowEqual: false })) {
                continue;
              }
              read = await readFileWithinRealRoot(resolvedExtraRoot, extraCandidate).catch(
                () => null,
              );
              if (read) {
                break;
              }
            }
          }

          if (!read) {
            if (expectedSha) {
              return {
                error: `提交后端前无法核验验收画布绑定的 LoRA 权重「${loraName}」，已终止提交。`,
              };
            }
            return { skipUnpinnedMissing: true };
          }

          const actualSha = createHash('sha256').update(read.bytes).digest('hex');
          if (expectedSha && actualSha !== expectedSha) {
            return {
              error: `提交后端前检测到磁盘 LoRA 权重「${loraName}」摘要变更（期望 sha256=${expectedSha.slice(0, 12)}…，实际=${actualSha.slice(0, 12)}…），禁止错挂旧摘要运行。`,
            };
          }

          return { bytes: read.bytes, actualSha };
        },
      ).catch((err: unknown) => ({
        error: `核验并固化不可变 LoRA 权重「${loraName}」失败：${err instanceof Error ? err.message : String(err)}`,
      }));

      if ('error' in sourceOutcome) {
        return {
          error: sourceOutcome.error,
          pinnedLoraPaths: {},
          pinnedLoraArtifacts: [],
          unpinnedLoraNames: [],
        };
      }
      if ('skipUnpinnedMissing' in sourceOutcome) {
        unpinnedLoraNames.push(loraName);
        continue;
      }

      const normalizedRel = loraName.replace(/\\/g, '/').replace(/^\/+/, '');
      const rawRelDir = path.posix.dirname(normalizedRel);
      const cleanRelDir =
        rawRelDir === '.' || rawRelDir === '_pinned'
          ? ''
          : rawRelDir.endsWith('/_pinned')
            ? rawRelDir.slice(0, -'/_pinned'.length)
            : rawRelDir;
      const pinnedRelPath = cleanRelDir
        ? `${cleanRelDir}/_pinned/${sourceOutcome.actualSha}.safetensors`
        : `_pinned/${sourceOutcome.actualSha}.safetensors`;

      let pinnedResult: { readonly pinnedAbsPath: string; readonly realPath: string };
      try {
        pinnedResult = await materializeImmutablePinnedFileWithinRealRoot({
          rootDir: lorasBase,
          pinnedRelPath,
          expectedBytes: sourceOutcome.bytes,
          expectedSha256: sourceOutcome.actualSha,
          ...(this.pinFsOps ? { fsOps: this.pinFsOps } : {}),
        });
      } catch (err) {
        return {
          error: `核验并固化不可变 LoRA 权重「${loraName}」失败：${err instanceof Error ? err.message : String(err)}`,
          pinnedLoraPaths: {},
          pinnedLoraArtifacts: [],
          unpinnedLoraNames: [],
        };
      }

      pinnedLoraPaths[block.id] = pinnedRelPath;
      pinnedLoraArtifacts.push({
        blockId: block.id,
        requestedLoraName: loraName,
        pinnedRelPath,
        expectedSha256: sourceOutcome.actualSha,
        pinnedAbsPath: pinnedResult.pinnedAbsPath,
        pinnedRealPath: pinnedResult.realPath,
        lorasBaseDir: lorasBase,
      });
    }

    return { error: null, pinnedLoraPaths, pinnedLoraArtifacts, unpinnedLoraNames };
  }


  /**
   * R2-06: For external unmanaged ComfyUI instances, provably verify BEFORE `submitPrompt` that:
   * 1. Host could pin every active LoRA to an immutable SHA-256 copy;
   * 2. External `/object_info` exposes the exact `_pinned/<sha256>.safetensors` path (never raw mutable name);
   * 3. External backend identity proof confirms the loaded entity matches our pinned copy's SHA-256 digest
   *    (fail closed when identity cannot be queried, lacks digest/entity proof, or mismatches!).
   */
  protected override async verifyExternalPinnedLoraEntitiesAsync(params: {
    readonly pinnedLoraArtifacts: readonly PinnedLoraArtifact[];
    readonly unpinnedLoraNames: readonly string[];
  }): Promise<string | null> {
    if (params.unpinnedLoraNames.length > 0) {
      return `安全阻断（E_LORA_EXTERNAL_PINNED_UNVERIFIED）：外部 ComfyUI 实例引用了本地未能摘要固化的 LoRA（${params.unpinnedLoraNames.join('、')}），无法核验后端加载实体摘要，已拒绝提交。`;
    }
    if (params.pinnedLoraArtifacts.length === 0) {
      return null;
    }

    if (typeof this.comfyClient.getObjectInfo !== 'function') {
      return '安全阻断（E_LORA_EXTERNAL_IDENTITY_UNAVAILABLE）：外部 ComfyUI 客户端缺少 /object_info 查询能力，无法核验已摘要固化 LoRA 固定副本身份，已拒绝提交。';
    }

    let remoteRawChoices: readonly string[];
    try {
      const objInfo = await this.comfyClient.getObjectInfo();
      remoteRawChoices = extractRawLoraChoicesFromObjectInfo(objInfo);
    } catch (err) {
      return `安全阻断（E_LORA_EXTERNAL_IDENTITY_UNAVAILABLE）：无法查询外部 ComfyUI /object_info 核验已摘要固化的 LoRA 固定副本（${err instanceof Error ? err.message : String(err)}）。请同步共享 loras/_pinned 目录后重试。`;
    }

    const normSet = new Set(remoteRawChoices.map((x) => x.replace(/\\/g, '/')));
    const normLowerSet = new Set(
      remoteRawChoices.map((x) => x.replace(/\\/g, '/').toLowerCase()),
    );
    const missingPinned: string[] = [];
    for (const artifact of params.pinnedLoraArtifacts) {
      const normalized = artifact.pinnedRelPath.replace(/\\/g, '/');
      const available =
        process.platform === 'win32'
          ? normLowerSet.has(normalized.toLowerCase())
          : normSet.has(normalized);
      if (!available) {
        missingPinned.push(normalized);
      }
    }
    if (missingPinned.length > 0) {
      return `安全阻断（E_LORA_EXTERNAL_PINNED_MISSING）：外部 ComfyUI 实例未列出已核验 SHA-256 摘要的 LoRA 固定副本（${missingPinned.join('、')}），禁止降级使用可变原名。请同步或通过 extra_model_paths.yaml 挂载共享 loras/_pinned 目录并刷新外部实例后重试。`;
    }

    const parseBigIntId = (val: string | number | bigint | undefined): bigint | null => {
      if (typeof val === 'bigint') return val;
      if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) return BigInt(val);
      if (typeof val === 'string' && /^\d+$/.test(val.trim())) return BigInt(val.trim());
      return null;
    };

    const sameNormalizedPath = (a: string, b: string): boolean => {
      const na = path.resolve(a);
      const nb = path.resolve(b);
      return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
    };

    for (const artifact of params.pinnedLoraArtifacts) {
      const normalizedRel = artifact.pinnedRelPath.replace(/\\/g, '/');
      let proof: ExternalLoraIdentityProof | null = null;
      try {
        if (this.verifyExternalLoraEntityFn) {
          proof = await this.verifyExternalLoraEntityFn(artifact);
        } else if (typeof this.comfyClient.getLoraEntityIdentity === 'function') {
          proof = await this.comfyClient.getLoraEntityIdentity(normalizedRel);
        } else {
          return `安全阻断（E_LORA_EXTERNAL_IDENTITY_UNAVAILABLE）：外部 ComfyUI 客户端未提供 LoRA 实体身份核验接口，无法证实「${normalizedRel}」与本地固定副本摘要一致，已拒绝提交。`;
        }
      } catch (err) {
        return `安全阻断（E_LORA_EXTERNAL_IDENTITY_UNAVAILABLE）：查询外部 ComfyUI LoRA 实体身份失败（${normalizedRel}：${err instanceof Error ? err.message : String(err)}），已拒绝提交。`;
      }

      if (!proof || typeof proof !== 'object') {
        return `安全阻断（E_LORA_EXTERNAL_IDENTITY_UNVERIFIED）：外部 ComfyUI 实例虽列出同名固定路径「${normalizedRel}」，但未能提供可证实的实体摘要或身份证明，禁止提交。`;
      }

      if (proof.loraName !== undefined) {
        const proofRel = proof.loraName.replace(/\\/g, '/');
        const matchesRel =
          process.platform === 'win32'
            ? proofRel.toLowerCase() === normalizedRel.toLowerCase()
            : proofRel === normalizedRel;
        if (!matchesRel) {
          return `安全阻断（E_LORA_EXTERNAL_IDENTITY_MISMATCH）：外部后端返回的 LoRA 名称（${proofRel}）与预期固定副本（${normalizedRel}）不一致，已拒绝提交。`;
        }
      }

      let pinnedStat;
      try {
        pinnedStat = await lstat(artifact.pinnedRealPath, { bigint: true });
      } catch (err) {
        return `安全阻断（E_LORA_EXTERNAL_IDENTITY_UNVERIFIED）：本地固定 LoRA 副本不可读取（${err instanceof Error ? err.message : String(err)}），已拒绝提交。`;
      }
      if (
        pinnedStat.isSymbolicLink() ||
        !pinnedStat.isFile() ||
        pinnedStat.nlink !== 1n ||
        (Number(pinnedStat.mode) & 0o222) !== 0
      ) {
        return `安全阻断（E_LORA_EXTERNAL_IDENTITY_UNVERIFIED）：本地固定 LoRA 副本不再满足只读不可变约束，已拒绝提交。`;
      }

      if (typeof proof.sha256 !== 'string' || proof.sha256.trim().toLowerCase() !== artifact.expectedSha256) {
        return '安全阻断（E_LORA_EXTERNAL_IDENTITY_MISMATCH）：外部后端未提供与固定副本一致的已加载实体 SHA-256，已拒绝提交。';
      }
      if (proof.dev !== undefined || proof.ino !== undefined) {
        const proofDev = parseBigIntId(proof.dev);
        const proofIno = parseBigIntId(proof.ino);
        if (
          proofDev === null ||
          proofIno === null ||
          proofDev !== pinnedStat.dev ||
          proofIno !== pinnedStat.ino
        ) {
          return `安全阻断（E_LORA_EXTERNAL_IDENTITY_MISMATCH）：外部后端报告的 LoRA 文件身份（dev/ino）与本地固定副本不一致，已拒绝提交。`;
        }
      }

      // An external path belongs to the backend's filesystem. Never open it on this host.
      if (proof.resolvedPath !== undefined &&
          (!path.isAbsolute(proof.resolvedPath) ||
           !sameNormalizedPath(proof.resolvedPath, artifact.pinnedRealPath))) {
        return '安全阻断（E_LORA_EXTERNAL_IDENTITY_MISMATCH）：后端报告的固定副本路径不匹配，已拒绝提交。';
      }
    }

    return null;
  }


  /**
   * R2-25: Verifies BOTH the static 512/64 FaceDetailer hook contract AND live backend Impact-Pack
   * decode capability (distinguishing directory existence from verified pinned version + confirmed
   * `/object_info` schema + live probe availability) BEFORE `POST /prompt`!
   */
  protected override async verifyPromptImpactPackCapabilityAsync(
    prompt: ComfyPromptGraph,
    arch: ModelArch,
    tier: HardwareTierId,
  ): Promise<void> {
    const hasFaceDetailer = Object.values(prompt).some((n) => n.class_type === 'FaceDetailer');
    if (!hasFaceDetailer) return;

    const concreteArch = arch === 'universal' ? 'krea2' : arch;
    const postDiags = validateComfyPromptGuardrails(prompt, {
      arch: concreteArch,
      tier,
      allowExpertSecondSampler: tier === 'high_1080p',
    });
    const blockingDiag = postDiags.find((d) => d.severity === 'BLOCK');
    if (blockingDiag) {
      throw new ComfyPromptRejectedError(blockingDiag.messageZh, 422);
    }

    let objectInfo: Readonly<Record<string, unknown>> | null = null;
    let probeAvailable = false;
    if (typeof this.comfyClient.getObjectInfo === 'function') {
      try {
        objectInfo = await this.comfyClient.getObjectInfo();
        probeAvailable = Boolean(objectInfo && typeof objectInfo === 'object');
      } catch {
        probeAvailable = false;
      }
    }

    const customNodesDir = this.resolveCustomNodesDirFn?.() ?? null;
    const capability = await verifyImpactPackDecodeCapability({
      objectInfo,
      probeAvailable,
      simulatorMode: this.settings.simulatorMode ?? 'disabled',
      customNodesDir,
      isExternalUnmanaged: this.processManager.isExternalUnmanagedInstance,
      pinnedAtManagedStart: this.processManager.pinnedImpactAtStart,
    });
    if (!capability.verified) {
      throw new ComfyPromptRejectedError(capability.reasonZh, 422);
    }
  }

  protected override async resolveMaskMetricsForWorkspaceAsync(
    workspace: ScratchWorkspaceAst,
  ): Promise<{
    readonly workspace: ScratchWorkspaceAst;
    readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
    readonly measuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
    readonly requireHostMaskMeasurement: boolean;
  }> {
    const topology = collectActiveWorkflowTopology(workspace);
    const hasInpaint = topology.inpaintBlocks.length > 0;
    const hasRefInputs = referenceInputs(topology.activeBlocks).length > 0;
    if (!hasInpaint && !hasRefInputs) {
      return { workspace, requireHostMaskMeasurement: false };
    }
    const inputDir = this.getActiveInputDirFn
      ? this.getActiveInputDirFn()
      : this.processManager.activeInputDir;
    const frozenDir = this.resolveFrozenStagingDir();

    let nextWorkspace = workspace;
    let measuredMasks: Readonly<Record<string, MeasuredInpaintMaskInfo>> | undefined;
    let measuredInputImages: Readonly<Record<string, MeasuredInputImageInfo>> | undefined;

    if (hasInpaint) {
      const m = await measureWorkspaceInpaintMasks(nextWorkspace, inputDir, frozenDir);
      measuredMasks = m.measuredMasks;
      nextWorkspace = m.hydratedWorkspace;
    }
    if (hasRefInputs) {
      const r = await measureWorkspaceInputImages(nextWorkspace, inputDir, frozenDir);
      measuredInputImages = r.measuredInputImages;
      nextWorkspace = r.hydratedWorkspace;
    }
    return {
      workspace: nextWorkspace,
      ...(measuredMasks ? { measuredMasks } : {}),
      ...(measuredInputImages ? { measuredInputImages } : {}),
      requireHostMaskMeasurement: true,
    };
  }

  protected override resolveMaskMetricsForWorkspace(
    workspace: ScratchWorkspaceAst,
    explicitMeasured?: Readonly<Record<string, MeasuredInpaintMaskInfo>>,
    explicitInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>,
  ): {
    readonly workspace: ScratchWorkspaceAst;
    readonly measuredMasks?: Readonly<Record<string, MeasuredInpaintMaskInfo>>;
    readonly measuredInputImages?: Readonly<Record<string, MeasuredInputImageInfo>>;
    readonly requireHostMaskMeasurement: boolean;
  } {
    const topology = collectActiveWorkflowTopology(workspace);
    const hasInpaint = topology.inpaintBlocks.length > 0;
    const hasRefInputs = referenceInputs(topology.activeBlocks).length > 0;
    if (!hasInpaint && !hasRefInputs) {
      return { workspace, requireHostMaskMeasurement: false };
    }
    if (
      (!hasInpaint || explicitMeasured !== undefined) &&
      (!hasRefInputs || explicitInputImages !== undefined)
    ) {
      return {
        workspace,
        ...(explicitMeasured ? { measuredMasks: explicitMeasured } : {}),
        ...(explicitInputImages ? { measuredInputImages: explicitInputImages } : {}),
        requireHostMaskMeasurement: true,
      };
    }
    const inputDir = this.getActiveInputDirFn
      ? this.getActiveInputDirFn()
      : this.processManager.activeInputDir;
    const frozenDir = this.resolveFrozenStagingDir();
    let nextWorkspace = workspace;
    let measuredMasks = explicitMeasured;
    let measuredInputImages = explicitInputImages;
    if (hasInpaint && !measuredMasks) {
      const m = measureWorkspaceInpaintMasksSync(nextWorkspace, inputDir, frozenDir);
      measuredMasks = m.measuredMasks;
      nextWorkspace = m.hydratedWorkspace;
    }
    if (hasRefInputs && !measuredInputImages) {
      const r = measureWorkspaceInputImagesSync(nextWorkspace, inputDir, frozenDir);
      measuredInputImages = r.measuredInputImages;
      nextWorkspace = r.hydratedWorkspace;
    }
    return {
      workspace: nextWorkspace,
      ...(measuredMasks ? { measuredMasks } : {}),
      ...(measuredInputImages ? { measuredInputImages } : {}),
      requireHostMaskMeasurement: true,
    };
  }

  override async verifyStoryboardInputs(p:SubmitWorkspaceParams){
    if(!p.measuredInputImages&&!p.measuredMasks)return;
    const root=resolveIsolatedFrozenStagingRoot(this.getActiveInputDirFn?.()??this.processManager.activeInputDir,this.resolveFrozenStagingDir());
    const verify=async(file?:string,digest?:string)=>{
      const read=file&&await readFileWithinRealRoot(root,file,{maxBytes:64*1024*1024});
      if(!read||'sha256:'+createHash('sha256').update(read.bytes).digest('hex')!==digest)
        throw Error('分镜冻结输入缺失或摘要不符');
    };
    for(const ref of Object.values(p.measuredInputImages??{}))await verify(ref.frozenAbsPath,ref.fingerprint);
    for(const mask of Object.values(p.measuredMasks??{})){
      await verify(mask.frozenMaskAbsPath,mask.fingerprint);
      if(mask.frozenImageRelPath)await verify(mask.frozenImageAbsPath,mask.imageFingerprint);
    }
  }

  override submitWorkspace(params: SubmitWorkspaceParams): SubmitWorkspaceResult {
    const result=this.prepareSubmission(params);
    if (!('entry' in result)) return result;
    this.publishPrepared([result]);
    return { accepted:true, status:'enqueued', job:result.entry.record, compiled:result.compiled };
  }

  override prepareSubmission(params: SubmitWorkspaceParams, preview?: typeof SKETCH_PREVIEW_COMPILATION):
    Exclude<SubmitWorkspaceResult,{accepted:true}> | PreparedSubmission {
    if (this.isEnvSwitchInProgressFn?.()) {
      throw new EnvSecurityError(
        'E_ENV_BUSY_QUEUE',
        409,
        'ComfyUI 环境配置正在切换中，暂时拒绝新出图入队；请等待环境切换完成后再试。',
      );
    }
    const targetQueue: QueueLane = params.targetQueue ?? 'normal';
    const expanded = expandCustomMacroGroups(params.workspace);
    const maskCheck = this.resolveMaskMetricsForWorkspace(
      expanded.workspace,
      params.measuredMasks,
      params.measuredInputImages,
    );
    const compile = preview === SKETCH_PREVIEW_COMPILATION ? compileLiveSketchPreviewOnHost : compileWorkspaceAst;
    const compiled = compile(Object.keys(expanded.expandedBlockOwnerMap).length ? params.workspace : maskCheck.workspace, {
      vramGb: this.getVramGb?.(), backend:this.getRemoteBackend?.(),
      ...(params.seedOverride !== undefined ? { seedOverride: params.seedOverride } : {}),
      ...(maskCheck.measuredMasks ? { measuredMasks: maskCheck.measuredMasks } : {}),
      ...(maskCheck.measuredInputImages
        ? { measuredInputImages: maskCheck.measuredInputImages }
        : {}),
      ...(params.requireHostMaskMeasurement ?? maskCheck.requireHostMaskMeasurement
        ? { requireHostMaskMeasurement: true }
        : {}),
    });

    if (!compiled.ok || !compiled.comfyPrompt) {
      return {
        accepted: false,
        status: 'blocked_by_guardrails',
        compiled,
      };
    }

    const loraSupersedeDiag = this.verifyPinnedLoraShaSync(maskCheck.workspace);
    if (loraSupersedeDiag) {
      return {
        accepted: false,
        status: 'blocked_by_guardrails',
        compiled: {
          ...compiled,
          ok: false,
          diagnostics: [...compiled.diagnostics, loraSupersedeDiag],
          summaryZh: loraSupersedeDiag.messageZh,
        },
      };
    }

    const authoritativeGate = this.getCurrentGateModeFn?.() ?? maskCheck.workspace.gateMode;
    if (
      (maskCheck.workspace.gateMode === 'review_first' || authoritativeGate === 'review_first') &&
      params.userApproved !== true
    ) {
      const gatedWorkspace =
        maskCheck.workspace.gateMode === 'review_first'
          ? maskCheck.workspace
          : { ...maskCheck.workspace, gateMode: 'review_first' as const };
      return {
        accepted: false,
        status: 'awaiting_user_approval',
        compiled,
        preparedWorkspace: applySeedToWorkspace(gatedWorkspace, compiled.seed),
      };
    }

    if (this.watchdog.isSeedForbidden(maskCheck.workspace.workspaceId, compiled.seed)) {
      throw new SameSeedForbiddenError(compiled.seed);
    }

    const prompt=compiled.comfyPrompt;
    const nowIso = new Date(this.now()).toISOString();
    const totalSteps = computeTotalStepsFromPrompt(
      prompt,
      compiled.arch,
      compiled.tier,
    );
    const refInputPath = extractWorkspaceReferenceInputPath(maskCheck.workspace);
    const beforeReferenceImageUrl = refInputPath
      ? `comfy-scratch/api/media/view?type=input&filename=${encodeURIComponent(refInputPath)}`
      : undefined;
    const jobRecord: QueueJobRecord = {
      jobId: `job_${randomUUID()}`,
      workspaceId: maskCheck.workspace.workspaceId,
      arch: compiled.arch,
      tier: compiled.tier,
      seed: compiled.seed,
      status: targetQueue === 'idle' ? 'idle_queued' : 'queued',
      progressStep: 0,
      totalSteps,
      outputImageUrls: [],
      ...(beforeReferenceImageUrl ? { beforeReferenceImageUrl } : {}),
      retryForbiddenSameSeed: false,
      createdAt: nowIso,
    };

    const entry: InternalJobEntry = {
      record: jobRecord,
      lane: targetQueue,
      workspaceSnapshot: applySeedToWorkspace(maskCheck.workspace, compiled.seed),
      ...(Object.keys(expanded.expandedBlockOwnerMap).length && {originalWorkspace:applySeedToWorkspace(params.workspace,compiled.seed)}),
      comfyPrompt: prompt,
      ...(maskCheck.measuredMasks ? { boundMeasuredMasks: maskCheck.measuredMasks } : {}),
      ...(maskCheck.measuredInputImages
        ? { boundMeasuredInputImages: maskCheck.measuredInputImages }
        : {}),
      deferAutoPurge: params.deferAutoPurge === true,
    };

    return { entry, compiled };
  }

  override canPublishIn(shared: string) {
    return !this.disposed && !this.isEnvSwitchInProgressFn?.() && shared === this.resolveEffectiveSharedDirSync();
  }


  // Publish the entire batch before notifying listeners or allowing pump to run.
  override publishPrepared(batch: readonly PreparedSubmission[]) {
    if (!batch.length) return;
    for (const {entry} of batch) {
      this.jobsById.set(entry.record.jobId, entry);
      this.modelLoadGeneration++;
      (entry.lane === 'idle' ? this.idleQueue : this.normalQueue).push(entry);
    }
    this.ensureIdlePollTimer();
    if (this.normalQueue.length) this.clearAutoPurgeTimer();
    for (const {entry} of batch) this.notifyJobUpdated(entry.record);
    void this.pump();
  }
}
