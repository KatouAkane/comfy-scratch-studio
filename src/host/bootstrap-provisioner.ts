import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rm, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildPresetWorkspaceAst, resolveHardwareTierId } from '../compiler/index.js';
import {
  computeDeduplicatedSelectionPlan,
  CURATED_BASE_MODEL_PACKS,
  CURATED_BASE_MODEL_PACK_MAP,
  hydrateCuratedModelPacks,
  isBootstrapModelPackId,
  type BootstrapApprovalTicket,
  type BootstrapJobMode,
  type BootstrapJobSnapshot,
  type BootstrapMirrorStatus,
  type BootstrapModelPackId,
  type CuratedModelArtifactFile,
  type DetectedGpuHardwareInfo,
  type HardwareBackendProfile,
  type HydratedModelPackCard,
  type ScratchBlockNode,
  type ScratchWorkspaceAst,
} from '../shared/index.js';
import { OFFICIAL_COMFY_RELEASE_SHA256, validateLocalFilesystemPath } from './env-security.js';
import { verifyGgufFile } from './gguf-security.js';
import { verifySafetensorsFile } from './lora-hub.js';
import { atomicReplaceFileWithBackup, performSafeHttpRequest, recordCommittedWeightFile } from './network-security.js';
import {
  GB,
  MB,
  ENGINE_ESTIMATED_BYTES_CUDA,
  ENGINE_ESTIMATED_BYTES_ROCM,
  FULL_ENGINE_SAFETY_MARGIN_BYTES,
  MODELS_ONLY_SAFETY_MARGIN_BYTES,
  TICKET_TTL_MS,
  BootstrapError,
  type StoredBootstrapTicket,
  type BootstrapSubprocessRunner,
  resolveExistingAncestorForStatfs,
  defaultRunSubprocess,
  buildInitialStages,
  type BootstrapProvisionerOptions,
} from './bootstrap-provisioner/contract.js';
import { isSimulatorTorchStub, isSimulatorModelWeightStub } from './bootstrap-provisioner/simulator-ownership.js';
import { BootstrapRuntime } from './bootstrap-provisioner/runtime.js';
import { executePipeline } from './bootstrap-provisioner/pipeline.js';

export {
  ENGINE_ESTIMATED_BYTES_CUDA,
  ENGINE_ESTIMATED_BYTES_ROCM,
  FULL_ENGINE_SAFETY_MARGIN_BYTES,
  MODELS_ONLY_SAFETY_MARGIN_BYTES,
  buildGithubArchiveCandidateUrls,
  OFFICIAL_COMFY_RELEASE_ZIP_URLS,
  canonicalizeFinalObjectEndpoint,
  type ProxyOptions,
  resolveSmartOutboundProxyUrl,
  PIP_FLAGS,
  pipEnvironment,
  buildArchivePolicy,
  DEFAULT_BOOTSTRAP_ALLOWED_ORIGINS,
  AMD_WINDOWS_ROCM_CP312_WHEELS,
  type BootstrapErrorCode,
  BootstrapError,
  type BootstrapSubprocessRunnerParams,
  BootstrapProcessExitError,
  type BootstrapSubprocessRunner,
  type BootstrapProvisionerOptions,
} from './bootstrap-provisioner/contract.js';
export {
  isValidRealVenvPythonExecutable,
  inspectSimulatorVenvDirOwnership,
  inspectSimulatorComfyDirOwnership,
} from './bootstrap-provisioner/simulator-ownership.js';
export {
  DEFAULT_ZIP_MAX_ENTRIES,
  DEFAULT_ZIP_MAX_SINGLE_FILE_BYTES,
  DEFAULT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES,
  type ExtractZipBufferSafeOptions,
  extractZipBufferSafe,
} from './bootstrap-provisioner/archive.js';

export class BootstrapProvisioner {
  private readonly opts: BootstrapProvisionerOptions;
  private readonly now: () => number;
  private readonly subprocessRunner: BootstrapSubprocessRunner;
  private readonly runtime: BootstrapRuntime;
  private readonly statfsFn: (targetPath: string) => Promise<{ bavail: number; blocks: number; bsize: number }>;
  private readonly tickets = new Map<string, StoredBootstrapTicket>();
  private currentJob: BootstrapJobSnapshot | null = null;
  private activeAbortController: AbortController | null = null;
  private activeRunPromise: Promise<BootstrapJobSnapshot> | null = null;

  constructor(options: BootstrapProvisionerOptions) {
    this.opts = options;
    this.now = options.now ?? (() => Date.now());
    this.subprocessRunner = options.subprocessRunner ?? defaultRunSubprocess;
    this.statfsFn = options.statfsImpl ?? ((p: string) => statfs(p));
    const owner = this;
    this.runtime = new BootstrapRuntime(options, this.now.bind(this), this.subprocessRunner.bind(this), {
      get currentJob() { return owner.currentJob; },
      set currentJob(value: BootstrapJobSnapshot | null) { owner.currentJob = value; },
    });
  }

  /**
   * W3R5-03: Downloads and SHA-256-verifies the pinned ComfyUI release archive using the Host's
   * outbound security policy so user-reachable legacy credential re-verification can obtain
   * independently trusted release material without trusting current disk contents.
   */
  async fetchVerifiedOfficialReleaseArchive(options?: {
    readonly domesticPreferred?: boolean;
    readonly expectedSha256?: string;
    readonly signal?: AbortSignal;
  }): Promise<Buffer> {
    const trustCtx = this.resolveExecutionTrustContext();
    const allowedDigests = new Set<string>([OFFICIAL_COMFY_RELEASE_SHA256.toLowerCase()]);
    for (const d of trustCtx.trustedReleaseDigests ?? []) {
      const norm = d.trim().toLowerCase();
      if (/^[a-f0-9]{64}$/.test(norm)) allowedDigests.add(norm);
    }
    const targetSha = (
      options?.expectedSha256?.trim() ||
      this.opts.expectedComfyReleaseSha256?.trim() ||
      OFFICIAL_COMFY_RELEASE_SHA256
    ).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(targetSha) || !allowedDigests.has(targetSha)) {
      throw new BootstrapError(
        'E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH',
        403,
        '请求的 ComfyUI 发行归档摘要不在宿主受信发行白名单中，拒绝下载或作为旧凭据升级依据。',
      );
    }
    const policy = this.buildOutboundPolicy();
    const proxyUrl = this.opts.getProxyUrl().trim();
    const preferred = options?.domesticPreferred ?? true;
    const abortCtrl = new AbortController();
    const signal = options?.signal ?? abortCtrl.signal;
    return await this.downloadSmallBufferWithFallback(
      this.archiveUrls(preferred),
      policy,
      proxyUrl,
      signal,
      targetSha,
    );
  }

  getActiveJob(): BootstrapJobSnapshot | null {
    return this.sanitizeJobForPublic(this.currentJob);
  }

  /** R2-01: Strips `confirmationToken` from any snapshot serialized for SSE progress, initial snapshots, or Agent Tools. */
  sanitizeJobForPublic(snapshot: BootstrapJobSnapshot | null): BootstrapJobSnapshot | null {
    if (!snapshot) return null;
    if (!snapshot.ticket) return snapshot;
    const { confirmationToken: _stripped, ...safeTicket } = snapshot.ticket;
    void _stripped;
    return {
      ...snapshot,
      ticket: safeTicket,
    };
  }

  /** Strips `confirmationToken` so LLM Agent Tools can NEVER auto-confirm bootstrap downloads. */
  sanitizeJobForAgent(snapshot: BootstrapJobSnapshot | null): BootstrapJobSnapshot | null {
    return this.sanitizeJobForPublic(snapshot);
  }

  /** R2-01: Dedicated human-UI credential claim for an active awaiting_confirmation bootstrap plan. */
  claimConfirmationToken(planId: string): {
    readonly planId: string;
    readonly confirmationToken: string;
    readonly expiresAt: string;
  } {
    const stored = this.tickets.get(planId.trim());
    if (!stored || this.now() > stored.expiresAtMs) {
      this.tickets.delete(planId.trim());
      throw new BootstrapError(
        'E_BOOTSTRAP_CONFIRMATION_REQUIRED',
        404,
        '未找到有效的待确认部署单或确认单已过期，请重新生成确认单。',
      );
    }
    return {
      planId: stored.ticket.planId,
      confirmationToken: stored.tokenSecret,
      expiresAt: stored.ticket.expiresAt,
    };
  }

  async getHydratedCatalog(params?: {
    readonly selectedPackIds?: readonly BootstrapModelPackId[];
    readonly targetAssetRoot?: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly gpu: DetectedGpuHardwareInfo;
    readonly packs: readonly HydratedModelPackCard[];
  }> {
    this.throwIfAborted(params?.signal);
    const gpu = await this.opts.detectGpu();
    this.throwIfAborted(params?.signal);
    const assetRoot = params?.targetAssetRoot?.trim() || this.opts.getCurrentActiveAssetRoot();
    const installedFiles = assetRoot
      ? await this.opts.getInstalledModelFiles(assetRoot)
      : { checkpoints: [], unetModels: [], clipModels: [], vaeModels: [], upscaleModels: [] };
    this.throwIfAborted(params?.signal);

    const packs = hydrateCuratedModelPacks({
      gpu,
      installedFiles,
      ...(params?.selectedPackIds ? { selectedPackIds: params.selectedPackIds } : {}),
    });
    return { gpu, packs };
  }

  async probeMirrors(signal?: AbortSignal, pending: readonly CuratedModelArtifactFile[] = []): Promise<BootstrapMirrorStatus> {
    this.throwIfAborted(signal);
    const sim = await this.resolveActiveSimulator();
    this.throwIfAborted(signal);
    if (sim) {
      return {
        pypiSourceLabelZh: '清华 TUNA 镜像源（仿真器高速通道）',
        pypiIndexUrl: 'https://pypi.tuna.tsinghua.edu.cn/simple',
        modelMirrorLabelZh: '国内高速镜像源（HF-Mirror / 魔搭）',
        domesticPreferred: true,
        requiresProxyWarning: false,
        noticeZh: '镜像探测正常：优先走国内高速源并支持 HTTP Range 断点续传',
      };
    }

    const proxyUrl = this.opts.getProxyUrl().trim();
    const policy = this.buildOutboundPolicy();

    const quickCheck = async (url: string): Promise<boolean> => {
      if (signal?.aborted) return false;
      try {
        const resp = await performSafeHttpRequest({
          url,
          method: 'HEAD',
          policy,
          timeoutMs: 1_500,
          signal,
          resolveProxyUrl: (target) => this.proxyFor(target, proxyUrl),
          ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
        });
        resp.bodyStream.destroy();
        resp.dispose();
        return resp.status >= 200 && resp.status < 500;
      } catch {
        return false;
      }
    };

    const [modelscopeOk, tunaOk, hfMirrorOk, officialHfOk] = await Promise.all([
      quickCheck('https://www.modelscope.cn/'),
      quickCheck('https://pypi.tuna.tsinghua.edu.cn/simple/'),
      quickCheck('https://hf-mirror.com/'),
      quickCheck('https://huggingface.co/'),
    ]);
    this.throwIfAborted(signal);

    const domesticPreferred = modelscopeOk || tunaOk || hfMirrorOk || !officialHfOk;
    const crossBorder = pending.some((file) => !file.modelscopeUrl);
    const direct = pending.length > 0 && !crossBorder && modelscopeOk;
    const requiresProxyWarning = !direct && (crossBorder || !hfMirrorOk) && !officialHfOk &&
      !this.proxyFor('https://huggingface.co/', proxyUrl);

    return {
      pypiSourceLabelZh: tunaOk ? '清华大学 TUNA PyPI 镜像' : '官方 PyPI 源',
      pypiIndexUrl: tunaOk
        ? 'https://pypi.tuna.tsinghua.edu.cn/simple'
        : 'https://pypi.org/simple',
      modelMirrorLabelZh: direct ? '魔搭 ModelScope 国内直连' : domesticPreferred ? '多源自动切换' : 'HuggingFace 官方源',
      domesticPreferred,
      requiresProxyWarning,
      noticeZh: direct
        ? '已锁定魔搭 ModelScope 国内直连源，支持断点续传'
        : requiresProxyWarning
          ? (crossBorder ? '所选列表含跨境源权重，' : '模型源连接受阻，') +
            '无代理可能较慢或超时，建议配置代理或使用卡片上的「导入本地已下载权重」'
          : '已启用多源自动切换，支持断点续传',
    };
  }

  async importLocalModelWeight(params: {
    readonly artifactKey?: unknown;
    readonly packId?: unknown;
    readonly filename?: unknown;
    readonly sourceFilePath?: unknown;
    readonly signal?: AbortSignal;
  }) {
    const { artifactKey, packId, filename, sourceFilePath, signal } = params;
    this.throwIfAborted(signal);
    const file = artifactKey !== undefined
      ? CURATED_BASE_MODEL_PACKS.flatMap((pack) => pack.files).find((entry) => entry.artifactKey === artifactKey)
      : isBootstrapModelPackId(packId)
        ? CURATED_BASE_MODEL_PACK_MAP[packId].files.find((entry) => entry.filename === filename)
        : undefined;
    if (!file) throw new BootstrapError('E_BOOTSTRAP_INVALID_PACK', 400, '请选择精选模型包中已登记的权重。');
    const invalid = (message: string) => new BootstrapError('E_BOOTSTRAP_MODEL_VERIFY', 422, message);
    const extension = path.extname(file.filename).toLowerCase();
    if (typeof sourceFilePath !== 'string' || path.extname(sourceFilePath).toLowerCase() !== extension ||
        !['.safetensors', '.gguf'].includes(extension)) throw invalid('本地权重格式与目标文件不一致。');
    const { realPath: source } = await validateLocalFilesystemPath(sourceFilePath, {
      labelZh: '本地权重', requireExists: true, expectKind: 'file',
    });
    const root = this.opts.getCurrentActiveAssetRoot().trim();
    if (!root || !path.isAbsolute(root)) throw new BootstrapError('E_BOOTSTRAP_INVALID_TARGET', 400, '请先设置本地共享资产目录。');
    const verify = async (filePath: string) => {
      try {
        if (await isSimulatorModelWeightStub(filePath, extension)) throw invalid('禁止导入沙盒占位权重。');
        return extension === '.gguf' ? await verifyGgufFile(filePath) : await verifySafetensorsFile(filePath);
      } catch (err) {
        throw invalid(err instanceof Error ? err.message : '本地权重校验失败。');
      }
    };
    const meta = await verify(source);
    if (meta.sizeBytes > 25 * GB) throw invalid('权重文件超出 25 GB 上限。');
    const parent = path.join(root, 'models', file.subfolder);
    const target = path.join(parent, file.filename);
    const validateTarget = () => validateLocalFilesystemPath(target, {
      labelZh: '模型入库位置', requireExists: false, expectKind: 'file',
    });
    await validateTarget();
    await mkdir(parent, { recursive: true });
    await validateTarget();
    const temp = target + '.import-' + randomBytes(12).toString('hex') + '.part';
    this.throwIfAborted(signal);
    const handle = await open(temp, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      try {
        for await (const chunk of createReadStream(source, { signal, end: meta.sizeBytes - 1, highWaterMark: MB })) {
          hash.update(chunk);
          await handle.writeFile(chunk);
        }
      } finally {
        await handle.close();
      }
      const sha256 = hash.digest('hex');
      if (file.sha256 && sha256 !== file.sha256.toLowerCase()) throw invalid('权重 SHA-256 校验不一致。');
      if ((await verify(temp)).sizeBytes !== meta.sizeBytes) throw invalid('复制时权重长度发生变化。');
      await validateTarget();
      this.throwIfAborted(signal);
      await atomicReplaceFileWithBackup(temp, target, {
        onCommitted: () => {
          recordCommittedWeightFile({ absolutePath: target, sha256, ownerId: file.artifactKey, source: 'bootstrap_provisioner' });
        },
      });
    } finally {
      await rm(temp, { force: true });
    }
    const { packs } = await this.getHydratedCatalog({ targetAssetRoot: root, signal });
    return { curatedPacks: packs };
  }

  async preparePlan(params: {
    readonly localReleaseZipPath?: string;
    readonly mode?: BootstrapJobMode;
    readonly targetRootDir?: string;
    readonly hardwareProfile?: HardwareBackendProfile;
    readonly selectedPacks?: readonly BootstrapModelPackId[];
    readonly origin?: 'ui' | 'agent_tool';
    readonly signal?: AbortSignal;
  }): Promise<BootstrapJobSnapshot> {
    this.throwIfAborted(params.signal);
    if (this.currentJob?.status === 'running') {
      throw new BootstrapError(
        'E_BOOTSTRAP_BUSY',
        409,
        '当前已有正在运行的本地部署/底座下载任务，请等待完成或先取消当前任务。',
      );
    }

    const mode: BootstrapJobMode = params.mode ?? 'full_engine_and_models';
    const localReleaseZipPath = params.localReleaseZipPath?.trim();
    if (localReleaseZipPath) await this.readLocalRelease(localReleaseZipPath, params.signal);
    const rawSelected = params.selectedPacks ?? [];
    const selectedPacks: BootstrapModelPackId[] = [];
    for (const id of rawSelected) {
      if (!isBootstrapModelPackId(id)) {
        throw new BootstrapError('E_BOOTSTRAP_INVALID_PACK', 400, `未知的底座模型包 ID：${String(id)}`);
      }
      if (!selectedPacks.includes(id)) {
        selectedPacks.push(id);
      }
    }

    if (mode === 'models_only' && selectedPacks.length === 0) {
      throw new BootstrapError(
        'E_BOOTSTRAP_INVALID_PACK',
        400,
        '仅下载底座模式下请至少勾选 1 款精选模型包。',
      );
    }

    const sim = await this.resolveActiveSimulator();
    this.throwIfAborted(params.signal);
    const gpu = await this.opts.detectGpu();
    this.throwIfAborted(params.signal);
    let effectiveGpu = gpu;
    if (
      !sim &&
      mode === 'full_engine_and_models' &&
      !params.hardwareProfile &&
      this.opts.detectHostGpu
    ) {
      const hostGpu = await this.opts.detectHostGpu();
      this.throwIfAborted(params.signal);
      if (hostGpu.vendor === 'nvidia' || hostGpu.vendor === 'amd') {
        effectiveGpu = hostGpu;
      }
    }
    const effectiveHardwareProfile: HardwareBackendProfile =
      params.hardwareProfile ?? effectiveGpu.recommendedProfile;

    let targetRootDir: string;
    let comfyCodeDir: string;
    let primaryAssetRoot: string;

    if (mode === 'models_only') {
      const currentAsset = this.opts.getCurrentActiveAssetRoot().trim();
      const rawCustom = params.targetRootDir?.trim();
      primaryAssetRoot = path.resolve(rawCustom || currentAsset || (await this.opts.getDefaultTargetRoot()));
      targetRootDir = primaryAssetRoot;
      comfyCodeDir = primaryAssetRoot;
    } else {
      const defaultRoot = await this.opts.getDefaultTargetRoot();
      const chosen = (params.targetRootDir ?? '').trim() || defaultRoot;
      if (chosen.startsWith('\\\\') || chosen.startsWith('//')) {
        throw new BootstrapError(
          'E_BOOTSTRAP_INVALID_TARGET',
          400,
          '禁止在远程 UNC 网络共享目录上部署本地 Python 虚拟环境，请选择本地磁盘路径。',
        );
      }
      targetRootDir = path.resolve(chosen);
      comfyCodeDir = path.join(targetRootDir, 'ComfyUI');
      primaryAssetRoot = path.join(targetRootDir, 'ComfyUI-Shared');
    }

    const rawInstalledFiles = await this.opts.getInstalledModelFiles(primaryAssetRoot);
    this.throwIfAborted(params.signal);
    const installedFiles = await this.filterOutSimulatorStubInstalledFiles(
      primaryAssetRoot,
      rawInstalledFiles,
      Boolean(sim),
    );
    this.throwIfAborted(params.signal);
    const dedupPlan = computeDeduplicatedSelectionPlan({
      selectedPackIds: selectedPacks,
      installedFiles,
    });

    const rawCheckpoint = await this.readCheckpoint(targetRootDir);
    this.throwIfAborted(params.signal);
    const venvPythonPath =
      process.platform === 'win32'
        ? path.join(targetRootDir, '.venv', 'Scripts', 'python.exe')
        : path.join(targetRootDir, '.venv', 'bin', 'python');
    const checkpointReusable =
      rawCheckpoint !== null &&
      (sim
        ? rawCheckpoint.simulated !== false
        : rawCheckpoint.simulated !== true &&
          rawCheckpoint.hardwareProfile === effectiveHardwareProfile &&
          (!rawCheckpoint.venvCreated ||
            (await this.isTrustedBootstrapVenvReusable(venvPythonPath, targetRootDir))) &&
          (!rawCheckpoint.comfyExtracted ||
            (await this.isTrustedBootstrapComfyReusable(comfyCodeDir))) &&
          (!rawCheckpoint.torchDepsInstalled || !(await isSimulatorTorchStub(targetRootDir))));
    const checkpoint = checkpointReusable ? rawCheckpoint : null;
    this.throwIfAborted(params.signal);
    const engineAlreadyReady =
      mode === 'models_only' ||
      Boolean(checkpoint?.venvCreated && checkpoint?.comfyExtracted && checkpoint?.torchDepsInstalled);

    const engineEstimatedBytes =
      mode === 'models_only' || engineAlreadyReady
        ? 0
        : effectiveHardwareProfile === 'cuda_nvidia'
          ? ENGINE_ESTIMATED_BYTES_CUDA
          : ENGINE_ESTIMATED_BYTES_ROCM;

    const safetyMarginBytes =
      mode === 'models_only' ? MODELS_ONLY_SAFETY_MARGIN_BYTES : FULL_ENGINE_SAFETY_MARGIN_BYTES;
    const totalRequiredBytes = engineEstimatedBytes + dedupPlan.modelsDownloadBytes;

    const statAnchor = await resolveExistingAncestorForStatfs(targetRootDir);
    let targetFreeBytes = 100 * GB;
    try {
      const fsInfo = await this.statfsFn(statAnchor);
      targetFreeBytes = Math.max(0, Number(fsInfo.bavail) * (Number(fsInfo.bsize) || 4096));
    } catch {
      // fallback if synthetic path in virtual environment
    }
    this.throwIfAborted(params.signal);

    const diskSpaceSufficient = targetFreeBytes >= totalRequiredBytes + safetyMarginBytes;
    const reqGb = ((totalRequiredBytes + safetyMarginBytes) / GB).toFixed(1);
    const freeGb = (targetFreeBytes / GB).toFixed(1);
    const diskCheckSummaryZh = diskSpaceSufficient
      ? `磁盘空间充足：可用 ${freeGb} GB ≥ 预计占用含安全余量 ${reqGb} GB`
      : `磁盘剩余空间不足：当前可用 ${freeGb} GB，至少需要 ${reqGb} GB（含安全余量），请切换其他盘符或减少勾选模型包`;

    const mirrorStatus = await this.probeMirrors(params.signal, dedupPlan.orderedUniqueFiles);
    // R2-22: Final abort guard IMMEDIATELY before issuing ticket or publishing SSE state!
    this.throwIfAborted(params.signal);
    const nowMs = this.now();
    const planId = 'bplan_' + randomBytes(8).toString('hex');
    const tokenSecret = randomBytes(24).toString('hex');
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + TICKET_TTL_MS).toISOString();

    const ticket: BootstrapApprovalTicket = {
      ...(localReleaseZipPath ? { localReleaseZipPath } : {}),
      planId,
      mode,
      targetRootDir,
      comfyCodeDir,
      primaryAssetRoot,
      effectiveHardwareProfile,
      gpuModelName: effectiveGpu.modelName,
      selectedPacks,
      deduplicatedFilesCount: dedupPlan.orderedUniqueFiles.length,
      engineEstimatedBytes,
      modelsDownloadBytes: dedupPlan.modelsDownloadBytes,
      deduplicatedSavedBytes: dedupPlan.deduplicatedSavedBytes,
      totalRequiredBytes,
      safetyMarginBytes,
      targetFreeBytes,
      diskSpaceSufficient,
      diskCheckSummaryZh,
      mirrorStatus,
      confirmationRequired: true,
      confirmationToken: tokenSecret,
      issuedAt,
      expiresAt,
    };

    this.tickets.set(planId, {
      ticket,
      tokenSecret,
      expiresAtMs: nowMs + TICKET_TTL_MS,
    });

    const snapshot: BootstrapJobSnapshot = {
      jobId: planId,
      mode,
      status: 'awaiting_confirmation',
      targetRootDir,
      effectiveHardwareProfile,
      selectedPacks,
      currentStage: null,
      overallPercent: 0,
      downloadedBytes: 0,
      totalDownloadBytes: dedupPlan.modelsDownloadBytes,
      speedBytesPerSec: 0,
      activeFileLabel: null,
      stages: buildInitialStages(mode),
      logTail: [
        `[${issuedAt}] 已生成${mode === 'models_only' ? '精选底座补装' : '本地全自动适配部署'}方案，等待人工确认后启动…`,
      ],
      ticket,
      resumableCheckpointExists: Boolean(checkpoint),
      errorZh: diskSpaceSufficient ? null : diskCheckSummaryZh,
      origin: params.origin ?? 'ui',
      updatedAt: issuedAt,
    };

    const publicSnapshot = this.sanitizeJobForPublic(snapshot)!;
    this.currentJob = publicSnapshot;
    this.opts.onProgress?.(publicSnapshot);
    return snapshot;
  }

  async startApprovedBootstrap(params: {
    readonly planId: string;
    readonly confirmationToken: string;
    readonly userConfirmed: boolean;
  }): Promise<BootstrapJobSnapshot> {
    if (params.userConfirmed !== true || !params.confirmationToken?.trim()) {
      throw new BootstrapError(
        'E_BOOTSTRAP_CONFIRMATION_REQUIRED',
        403,
        '安全拦截：启动本地环境部署或下载大型底座模型必须经过人工点击确认（缺少 confirmationToken）。',
      );
    }

    if (this.currentJob?.status === 'running') {
      throw new BootstrapError('E_BOOTSTRAP_BUSY', 409, '已有部署任务正在运行中。');
    }

    const stored = this.tickets.get(params.planId);
    if (!stored || this.now() > stored.expiresAtMs) {
      this.tickets.delete(params.planId);
      throw new BootstrapError(
        'E_BOOTSTRAP_CONFIRMATION_REQUIRED',
        403,
        '安全拦截：部署确认票据不存在或已过期，请重新生成确认单后再点击启动。',
      );
    }

    const expectedBuf = Buffer.from(stored.tokenSecret, 'utf8');
    const providedBuf = Buffer.from(params.confirmationToken.trim(), 'utf8');
    if (
      expectedBuf.length !== providedBuf.length ||
      !timingSafeEqual(expectedBuf, providedBuf)
    ) {
      throw new BootstrapError(
        'E_BOOTSTRAP_CONFIRMATION_REQUIRED',
        403,
        '安全拦截：部署确认票据签名不匹配，拒绝未授权自动下载。',
      );
    }

    if (!stored.ticket.diskSpaceSufficient) {
      throw new BootstrapError(
        'E_BOOTSTRAP_INSUFFICIENT_DISK',
        409,
        stored.ticket.diskCheckSummaryZh,
      );
    }

    // Consume single-use ticket immediately
    this.tickets.delete(params.planId);

    const ac = new AbortController();
    this.activeAbortController = ac;
    const { confirmationToken: _used, ...consumedTicket } = stored.ticket;
    void _used;

    const runningSnapshot: BootstrapJobSnapshot = {
      jobId: stored.ticket.planId,
      mode: stored.ticket.mode,
      status: 'running',
      targetRootDir: stored.ticket.targetRootDir,
      effectiveHardwareProfile: stored.ticket.effectiveHardwareProfile,
      selectedPacks: stored.ticket.selectedPacks,
      currentStage: 'preflight',
      overallPercent: 2,
      downloadedBytes: 0,
      totalDownloadBytes: stored.ticket.modelsDownloadBytes,
      speedBytesPerSec: 0,
      activeFileLabel: null,
      stages: buildInitialStages(stored.ticket.mode),
      logTail: [`[${new Date(this.now()).toISOString()}] 人工确认通过，开始执行本地自适应部署流水线…`],
      ticket: consumedTicket,
      resumableCheckpointExists: Boolean(await this.readCheckpoint(stored.ticket.targetRootDir)),
      errorZh: null,
      origin: 'ui',
      updatedAt: new Date(this.now()).toISOString(),
    };

    this.currentJob = runningSnapshot;
    this.opts.onProgress?.(runningSnapshot);

    const runPromise = this.executePipeline(consumedTicket, ac.signal).finally(() => {
      if (this.activeAbortController === ac) {
        this.activeAbortController = null;
      }
      if (this.activeRunPromise === runPromise) {
        this.activeRunPromise = null;
      }
    });
    this.activeRunPromise = runPromise;

    return runningSnapshot;
  }

  async waitForIdle(): Promise<BootstrapJobSnapshot | null> {
    if (this.activeRunPromise) {
      await this.activeRunPromise.catch(() => {});
    }
    return this.currentJob;
  }

  async cancelActiveBootstrap(): Promise<BootstrapJobSnapshot | null> {
    if (this.activeAbortController) {
      this.activeAbortController.abort(new Error('Cancelled by user'));
    }
    if (this.activeRunPromise) {
      await this.activeRunPromise.catch(() => {});
    }
    return this.currentJob;
  }

  /**
   * Binds an installed curated base model pack directly onto a `ScratchWorkspaceAst`,
   * preserving `gateMode` & `tier` while switching to the pack's architecture and optimal defaults.
   */
  applyInstalledPackToWorkspace(
    currentWorkspace: ScratchWorkspaceAst,
    packId: BootstrapModelPackId,
  ): ScratchWorkspaceAst {
    const spec = CURATED_BASE_MODEL_PACK_MAP[packId];
    if (
      spec &&
      (packId === 'controlnet_union_sdxl_promax' || packId === 'controlnet_union_krea_flux_fp8')
    ) {
      const cnFile = spec.files[0]!.filename;
      const nextBlocks: Record<string, ScratchBlockNode> = { ...currentWorkspace.blocks };
      const existingCn = Object.values(nextBlocks).find(
        (b) => b.kind === 'controlnet_guidance' && !b.disabled,
      );
      if (existingCn) {
        nextBlocks[existingCn.id] = {
          ...existingCn,
          params: {
            ...existingCn.params,
            controlNetName: cnFile,
          },
        };
        return {
          ...currentWorkspace,
          blocks: nextBlocks,
          updatedAt: new Date(this.now()).toISOString(),
        };
      }
      // Mount a new ControlNet block directly after positive prompt
      const posBlock = Object.values(nextBlocks).find(
        (b) => b.kind === 'prompt_positive' && !b.disabled,
      );
      const samplerBlock = Object.values(nextBlocks).find(
        (b) => b.kind === 'sampler_single_pass' && !b.disabled,
      );
      if (posBlock && samplerBlock) {
        let idx = 1;
        while (nextBlocks[`controlnet_${idx}`]) idx += 1;
        const cnId = `controlnet_${idx}`;
        nextBlocks[cnId] = {
          id: cnId,
          kind: 'controlnet_guidance',
          category: 'conditioning',
          arch: 'universal',
          params: {
            imagePath: '',
            controlNetName: cnFile,
            preprocessor: 'canny_native',
            strength: 0.85,
            startPercent: 0.0,
            endPercent: 0.85,
            cannyLowThreshold: 0.35,
            cannyHighThreshold: 0.75,
            auxResolution: 1024,
            imageFrozenPath: '',
            imageFingerprint: '',
          },
          inputs: {
            positive_in: posBlock.id,
          },
          ...(posBlock.nextId ? { nextId: posBlock.nextId } : {}),
        };
        nextBlocks[posBlock.id] = {
          ...posBlock,
          nextId: cnId,
        };
        nextBlocks[samplerBlock.id] = {
          ...samplerBlock,
          inputs: {
            ...samplerBlock.inputs,
            positive_in: cnId,
          },
        };
        return {
          ...currentWorkspace,
          blocks: nextBlocks,
          updatedAt: new Date(this.now()).toISOString(),
        };
      }
    }

    if (!spec || !spec.canvasBinding) {
      throw new BootstrapError(
        'E_BOOTSTRAP_INVALID_PACK',
        400,
        `组件包「${packId}」属于通用超分/VAE配套工具包，已自动供所有画布超分节点调用，无需单独设为画布主底座。`,
      );
    }

    const binding = spec.canvasBinding;
    const basePresetId =
      binding.arch === 'krea2'
        ? 'break_dimension_cinema_lighting'
        : 'delicate_brush_anime_wallpaper';

    const activeTier = resolveHardwareTierId(
      currentWorkspace.blocks[currentWorkspace.rootHatId]?.params.tier,
    );
    const freshAst = buildPresetWorkspaceAst(basePresetId, {
      gateMode: currentWorkspace.gateMode,
      tier: activeTier,
    });

    const nextBlocks: Record<string, ScratchBlockNode> = { ...freshAst.blocks };
    for (const [id, block] of Object.entries(nextBlocks)) {
      if (binding.arch === 'krea2' && block.kind === 'model_krea2_loader') {
        nextBlocks[id] = {
          ...block,
          params: {
            ...block.params,
            ...(binding.unetName ? { unetName: binding.unetName } : {}),
            ...(binding.weightDtype ? { weightDtype: binding.weightDtype } : {}),
            ...(binding.clipName ? { clipName: binding.clipName } : {}),
            ...(binding.vaeName ? { vaeName: binding.vaeName } : {}),
          },
        };
      } else if (binding.arch === 'illustrious' && block.kind === 'model_illustrious_loader') {
        nextBlocks[id] = {
          ...block,
          params: {
            ...block.params,
            ...(binding.ckptName ? { ckptName: binding.ckptName } : {}),
            ...(binding.externalVaeName !== undefined
              ? { externalVaeName: binding.externalVaeName }
              : {}),
          },
        };
      } else if (block.kind === 'sampler_single_pass') {
        nextBlocks[id] = {
          ...block,
          params: {
            ...block.params,
            ...(binding.recommendedSteps !== undefined ? { steps: binding.recommendedSteps } : {}),
            ...(binding.recommendedCfg !== undefined ? { cfg: binding.recommendedCfg } : {}),
          },
        };
      } else if (block.kind === 'prompt_positive') {
        nextBlocks[id] = {
          ...block,
          params: {
            ...block.params,
            text: binding.samplePromptZhOrTags,
            tags: binding.sampleTags ? [...binding.sampleTags] : [],
          },
        };
      }
    }

    return {
      ...freshAst,
      title: `${spec.titleZh.split('·')[0]!.trim()}`,
      blocks: nextBlocks,
    };
  }

  // Keep legacy method identities on the manager prototype, including the resume-test seam.
  private resolveExecutionTrustContext(...args: Parameters<BootstrapRuntime['resolveExecutionTrustContext']>) {
    return this.runtime.resolveExecutionTrustContext(...args);
  }

  private resolveBootstrapBasePythonCandidate(...args: Parameters<BootstrapRuntime['resolveBootstrapBasePythonCandidate']>) {
    return this.runtime.resolveBootstrapBasePythonCandidate(...args);
  }

  private isTrustedBootstrapVenvReusable(...args: Parameters<BootstrapRuntime['isTrustedBootstrapVenvReusable']>) {
    return this.runtime.isTrustedBootstrapVenvReusable(...args);
  }

  private isTrustedBootstrapComfyReusable(...args: Parameters<BootstrapRuntime['isTrustedBootstrapComfyReusable']>) {
    return this.runtime.isTrustedBootstrapComfyReusable(...args);
  }

  private throwIfAborted(...args: Parameters<BootstrapRuntime['throwIfAborted']>) {
    return this.runtime.throwIfAborted(...args);
  }

  private resolveActiveSimulator(...args: Parameters<BootstrapRuntime['resolveActiveSimulator']>) {
    return this.runtime.resolveActiveSimulator(...args);
  }

  private buildOutboundPolicy(...args: Parameters<BootstrapRuntime['buildOutboundPolicy']>) {
    return this.runtime.buildOutboundPolicy(...args);
  }

  private archiveUrls(...args: Parameters<BootstrapRuntime['archiveUrls']>) {
    return this.runtime.archiveUrls(...args);
  }

  private proxyFor(...args: Parameters<BootstrapRuntime['proxyFor']>) {
    return this.runtime.proxyFor(...args);
  }

  private readLocalRelease(...args: Parameters<BootstrapRuntime['readLocalRelease']>) {
    return this.runtime.readLocalRelease(...args);
  }

  private pushLog(...args: Parameters<BootstrapRuntime['pushLog']>) {
    return this.runtime.pushLog(...args);
  }

  private updateStage(...args: Parameters<BootstrapRuntime['updateStage']>) {
    return this.runtime.updateStage(...args);
  }

  private filterOutSimulatorStubInstalledFiles(...args: Parameters<BootstrapRuntime['filterOutSimulatorStubInstalledFiles']>) {
    return this.runtime.filterOutSimulatorStubInstalledFiles(...args);
  }

  private purgeSimulatorStubWeightsForPacks(...args: Parameters<BootstrapRuntime['purgeSimulatorStubWeightsForPacks']>) {
    return this.runtime.purgeSimulatorStubWeightsForPacks(...args);
  }

  private readCheckpoint(...args: Parameters<BootstrapRuntime['readCheckpoint']>) {
    return this.runtime.readCheckpoint(...args);
  }

  private saveCheckpoint(...args: Parameters<BootstrapRuntime['saveCheckpoint']>) {
    return this.runtime.saveCheckpoint(...args);
  }

  private downloadSmallBufferWithFallback(...args: Parameters<BootstrapRuntime['downloadSmallBufferWithFallback']>) {
    return this.runtime.downloadSmallBufferWithFallback(...args);
  }

  private downloadSafetensorsWithResume(...args: Parameters<BootstrapRuntime['downloadSafetensorsWithResume']>) {
    return this.runtime.downloadSafetensorsWithResume(...args);
  }

  private executePipeline(
    ticket: Omit<BootstrapApprovalTicket, 'confirmationToken'>,
    signal: AbortSignal,
  ): Promise<BootstrapJobSnapshot> {
    return executePipeline.call(this.runtime, ticket, signal);
  }
}
