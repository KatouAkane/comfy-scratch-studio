import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type {
  ModelArch,
  TrainingApprovalTicket,
  TrainingCloudProviderId,
  TrainingDatasetImage,
  TrainingJobStatus,
  TrainingSessionSnapshot,
} from '../../shared/index.js';
import type { ComfyClient } from '../comfy-client.js';
import {
  assertOutboundUrlAllowed,
  DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS,
  DEFAULT_MAX_MODEL_DOWNLOAD_BYTES,
  OutboundAddressBlockedError,
  subscribeCommittedWeights,
  type AtomicReplaceFsOps,
  type DnsLookupFn,
  type OutboundPolicy,
} from '../network-security.js';
import {
  RX9070XT_VRAM_BYTES,
  WINDOWS_PAGEFILE_BYTES,
  RECOMMENDED_MIN_DATASET_IMAGES,
  RECOMMENDED_MAX_DATASET_IMAGES,
  DEFAULT_TRAINING_TICKET_TTL_MS,
  DEFAULT_CLOUD_POLL_INTERVAL_MS,
  DEFAULT_TRAINER_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_TRAINER_CANCEL_TIMEOUT_MS,
  DEFAULT_DATASET_UPLOAD_CHUNK_BYTES,
  TrainerHubError,
  type TrainerHubSettingsView,
  type DatasetFsOps,
  type TrainerHardwareBaseline,
  type TrainerHubOptions,
  type CreateOrUpdateTrainingSessionInput,
  type PrepareDraftFromToolInput,
  type InternalTrainingSession,
} from './contracts.js';
import {
  sanitizeLoraSlug,
  getCaptionStyleForArch,
  buildCropPreviewHint,
  buildAiToolkitYamlConfig,
  estimateCloudTrainingCost,
  evaluateLocalHardwareRiskPrecheck,
} from './planning.js';

function extractOriginSafe(rawUrl: string | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** Shared session identity, origin policy, snapshots and review tickets. */
export abstract class TrainingSessions {
  private readonly settings: TrainerHubSettingsView;
  private readonly resolveSharedDirFn?: () => Promise<string> | string;
  protected readonly comfyClient?: ComfyClient;
  protected readonly isBackendWarm?: () => boolean;
  private readonly getHardwareBaseline?: () => TrainerHardwareBaseline | null;
  private readonly cloudWorkerBaseUrl?: string;
  private readonly resolveCloudWorkerBaseUrlFn?: () => Promise<string | null> | string | null;
  protected readonly fetchImpl?: typeof fetch;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly explicitAllowedOrigins: ReadonlySet<string>;
  private readonly explicitTrustedCredentials: ReadonlySet<string> | null;
  protected readonly fileOps?: AtomicReplaceFsOps;
  protected readonly datasetFsOps?: DatasetFsOps;
  protected readonly pollIntervalMs: number;
  protected readonly downloadTimeoutMs: number;
  protected readonly readTimeoutMs: number;
  protected readonly cancelTimeoutMs: number;
  protected readonly maxArtifactBytes: number;
  protected readonly datasetUploadChunkBytes: number;
  private readonly ticketTtlMs: number;
  protected readonly now: () => number;
  private readonly onSessionUpdated?: (session: TrainingSessionSnapshot) => void;

  protected readonly sessions = new Map<string, InternalTrainingSession>();
  /** R1-17: Tracks the active committed artifact owner/SHA-256 per canonical disk path. */
  protected readonly installedSha256ByPath = new Map<
    string,
    { readonly sessionId: string; readonly sha256: string }
  >();
  protected readonly pollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  protected readonly imageIoLocks = new Map<string, Promise<void>>();
  private readonly settlementWaiters = new Map<
    string,
    Array<(session: TrainingSessionSnapshot) => void>
  >();
  private readonly injectedEndpointOrigins = new Set<string>();
  private activeSessionId: string | null = null;
  private sessionSeq = 0;
  protected imageSeq = 0;
  protected disposed = false;
  private readonly unsubscribeWeightRegistry: () => void;

  constructor(options: TrainerHubOptions) {
    this.settings = options.settings;
    if (options.resolveSharedDir) this.resolveSharedDirFn = options.resolveSharedDir;
    if (options.comfyClient) this.comfyClient = options.comfyClient;
    if (options.isBackendWarm) this.isBackendWarm = options.isBackendWarm;
    if (options.getHardwareBaseline) this.getHardwareBaseline = options.getHardwareBaseline;
    if (options.cloudWorkerBaseUrl) {
      this.cloudWorkerBaseUrl = options.cloudWorkerBaseUrl;
      const orig = extractOriginSafe(options.cloudWorkerBaseUrl);
      if (orig) this.injectedEndpointOrigins.add(orig);
    }
    if (options.resolveCloudWorkerBaseUrl) {
      this.resolveCloudWorkerBaseUrlFn = options.resolveCloudWorkerBaseUrl;
    }
    if (options.fetchImpl) this.fetchImpl = options.fetchImpl;
    if (options.dnsLookup) this.dnsLookup = options.dnsLookup;
    const allowedSet = new Set<string>();
    for (const raw of options.allowedOutboundOrigins ?? []) {
      const orig = extractOriginSafe(raw);
      if (orig) allowedSet.add(orig);
    }
    this.explicitAllowedOrigins = allowedSet;
    if (options.trustedCredentialOrigins) {
      const credSet = new Set<string>();
      for (const raw of options.trustedCredentialOrigins) {
        const orig = extractOriginSafe(raw);
        if (orig) credSet.add(orig);
      }
      this.explicitTrustedCredentials = credSet;
    } else {
      this.explicitTrustedCredentials = null;
    }
    if (options.fileOps) this.fileOps = options.fileOps;
    if (options.datasetFsOps) this.datasetFsOps = options.datasetFsOps;
    this.pollIntervalMs = Math.max(25, options.pollIntervalMs ?? DEFAULT_CLOUD_POLL_INTERVAL_MS);
    this.downloadTimeoutMs = Math.max(
      100,
      options.downloadTimeoutMs ?? DEFAULT_TRAINER_DOWNLOAD_TIMEOUT_MS,
    );
    this.readTimeoutMs = Math.max(
      50,
      options.readTimeoutMs ?? Math.min(DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT_MS, this.downloadTimeoutMs),
    );
    this.cancelTimeoutMs = Math.max(
      100,
      options.cancelTimeoutMs ?? DEFAULT_TRAINER_CANCEL_TIMEOUT_MS,
    );
    this.maxArtifactBytes = Math.max(
      1,
      options.maxArtifactBytes ?? DEFAULT_MAX_MODEL_DOWNLOAD_BYTES,
    );
    this.datasetUploadChunkBytes = Math.max(
      1024,
      options.datasetUploadChunkBytes ?? DEFAULT_DATASET_UPLOAD_CHUNK_BYTES,
    );
    this.ticketTtlMs = Math.max(5_000, options.ticketTtlMs ?? DEFAULT_TRAINING_TICKET_TTL_MS);
    this.now = options.now ?? (() => Date.now());
    if (options.onSessionUpdated) this.onSessionUpdated = options.onSessionUpdated;

    // R1-17 P1: Listen to ALL `.safetensors` installations across the process (including `LoraHub`)
    // so overwriting a weight path immediately invalidates any older training session claiming that path!
    this.unsubscribeWeightRegistry = subscribeCommittedWeights((record) => {
      this.installedSha256ByPath.set(record.normalizedPath, {
        sessionId: record.ownerId,
        sha256: record.sha256,
      });
      for (const sess of this.sessions.values()) {
        if (!sess.artifact) continue;
        if (this.normalizeArtifactPathKey(sess.artifact.absolutePath) !== record.normalizedPath) {
          continue;
        }
        if (sess.sessionId === record.ownerId && sess.artifact.sha256 === record.sha256) {
          continue;
        }
        if (sess.artifact.sha256 === record.sha256 && !sess.artifact.superseded) {
          continue;
        }
        sess.artifact = {
          ...sess.artifact,
          superseded: true,
          supersededBySessionId: record.ownerId,
          supersededAt: record.committedAt,
        };
        sess.logTail.push(
          `[WARN] 同名权重路径 ${sess.artifact.relativeLoraPath} 已被 ${record.ownerId}（sha256=${record.sha256.slice(0, 12)}…）替换，本会话旧摘要产物已标记为 superseded。`,
        );
        this.emitSession(sess);
      }
    });
  }

  protected async resolveSharedDir(): Promise<string> {
    if (this.resolveSharedDirFn) {
      return await this.resolveSharedDirFn();
    }
    return this.settings.comfySharedDir;
  }

  protected async resolveDatasetStagingDir(sessionId: string): Promise<string> {
    const sharedDir = await this.resolveSharedDir();
    const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(sharedDir, 'datasets', safeSession);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  protected buildOutboundPolicy(): OutboundPolicy {
    const allowedOrigins = new Set<string>([
      ...this.explicitAllowedOrigins,
      ...this.injectedEndpointOrigins,
    ]);
    return {
      allowedOrigins,
      ...(this.dnsLookup ? { dnsLookup: this.dnsLookup } : {}),
    };
  }

  /**
   * R1-01: Returns the strict origin whitelist allowed to receive `cloudTrainerApiKey`:
   * - Explicit `trustedCredentialOrigins` option if provided
   * - Otherwise: admin-configured HTTPS `settings.cloudTrainerBaseUrl` + explicitly injected worker/simulator origins
   * - NEVER automatically includes session `customWorkerUrl` or third-party object storage origins!
   */
  private getTrustedCredentialOrigins(): ReadonlySet<string> {
    if (this.explicitTrustedCredentials) {
      return this.explicitTrustedCredentials;
    }
    const set = new Set<string>(this.injectedEndpointOrigins);
    const adminBase = this.settings.cloudTrainerBaseUrl?.trim();
    if (adminBase) {
      try {
        const u = new URL(adminBase);
        if (u.protocol === 'https:') {
          set.add(u.origin);
        }
      } catch {
        // ignore invalid admin URL
      }
    }
    return set;
  }

  protected buildSafeHeadersForHop(
    hopUrl: URL,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      ...(extraHeaders ?? {}),
    };
    const key = this.settings.cloudTrainerApiKey.trim();
    if (key && this.getTrustedCredentialOrigins().has(hopUrl.origin)) {
      headers.authorization = `Bearer ${key}`;
    }
    return headers;
  }

  protected async resolveCloudEndpoint(target: {
    readonly cloudProviderId: TrainingCloudProviderId;
    readonly customWorkerUrl: string;
  }): Promise<string> {
    if (target.cloudProviderId === 'custom_worker' && target.customWorkerUrl.trim()) {
      const cleaned = target.customWorkerUrl.trim().replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(cleaned)) {
        throw new TrainerHubError(
          'INVALID_INPUT',
          '自定义 ai-toolkit Worker 地址必须以 http:// 或 https:// 开头。',
          400,
        );
      }
      // R1-03: Enforce outbound SSRF/IP policy on customWorkerUrl before any connection!
      try {
        await assertOutboundUrlAllowed(cleaned, this.buildOutboundPolicy());
      } catch (err) {
        if (err instanceof OutboundAddressBlockedError) {
          throw new TrainerHubError('OUTBOUND_BLOCKED', err.message, 403);
        }
        throw err;
      }
      return cleaned;
    }
    if (this.cloudWorkerBaseUrl?.trim()) {
      return this.cloudWorkerBaseUrl.trim().replace(/\/+$/, '');
    }
    if (this.resolveCloudWorkerBaseUrlFn) {
      const resolved = await this.resolveCloudWorkerBaseUrlFn();
      if (resolved && resolved.trim()) {
        const cleaned = resolved.trim().replace(/\/+$/, '');
        const orig = extractOriginSafe(cleaned);
        if (orig) this.injectedEndpointOrigins.add(orig);
        return cleaned;
      }
    }
    if (this.settings.cloudTrainerBaseUrl?.trim()) {
      const cleaned = this.settings.cloudTrainerBaseUrl.trim().replace(/\/+$/, '');
      try {
        await assertOutboundUrlAllowed(cleaned, this.buildOutboundPolicy());
      } catch (err) {
        if (err instanceof OutboundAddressBlockedError) {
          throw new TrainerHubError('OUTBOUND_BLOCKED', err.message, 403);
        }
        throw err;
      }
      return cleaned;
    }
    throw new TrainerHubError(
      'CLOUD_ENDPOINT_UNAVAILABLE',
      '尚未配置云端 ai-toolkit Worker 入口（请在仿真模式或自定义 Worker 地址中接入 RunPod / AutoDL / Modal 网关）。',
      503,
    );
  }

  protected async queryHardwareTelemetry(): Promise<{
    readonly gpuName?: string;
    readonly vramTotalBytes: number;
    readonly pagefileTotalBytes: number;
  }> {
    if (this.settings.simulatorMode === 'rx9070xt_twin' && this.getHardwareBaseline) {
      const twinBaseline = this.getHardwareBaseline();
      if (twinBaseline && twinBaseline.vramTotalBytes > 0 && twinBaseline.pagefileTotalBytes > 0) {
        return twinBaseline;
      }
    }
    if (this.comfyClient && this.isBackendWarm?.()) {
      try {
        const stats = await this.comfyClient.getSystemStats(AbortSignal.timeout(1_500));
        const primaryDevice = stats.devices[0];
        return {
          ...(primaryDevice?.name ? { gpuName: primaryDevice.name } : {}),
          vramTotalBytes:
            primaryDevice && primaryDevice.vram_total > 0
              ? primaryDevice.vram_total
              : RX9070XT_VRAM_BYTES,
          pagefileTotalBytes:
            typeof stats.system.pagefile_total === 'number' && stats.system.pagefile_total > 0
              ? stats.system.pagefile_total
              : WINDOWS_PAGEFILE_BYTES,
        };
      } catch {
        // Fallback to active baseline or reference 16GB VRAM + tight pagefile baseline
      }
    }
    const fallbackBaseline = this.getHardwareBaseline?.();
    if (
      fallbackBaseline &&
      fallbackBaseline.vramTotalBytes > 0 &&
      fallbackBaseline.pagefileTotalBytes > 0
    ) {
      return fallbackBaseline;
    }
    return {
      gpuName: 'AMD Radeon RX 9070 XT (gfx1201)',
      vramTotalBytes: RX9070XT_VRAM_BYTES,
      pagefileTotalBytes: WINDOWS_PAGEFILE_BYTES,
    };
  }

  protected invalidateGridApproval(session: InternalTrainingSession): void {
    session.gridConfirmed = false;
    session.gridConfirmedAt = null;
    session.confirmationToken = null;
    session.ticketIssuedAtMs = 0;
    session.ticketExpiresAtMs = 0;
    if (
      session.status === 'grid_confirmed' ||
      session.status === 'awaiting_manual_approval'
    ) {
      session.status = 'draft_curation';
    }
  }

  protected buildSnapshot(
    session: InternalTrainingSession,
    options?: { readonly redactToken?: boolean },
  ): TrainingSessionSnapshot {
    const includedImages = session.images.filter((img) => img.included);
    const effectiveImageCount =
      includedImages.length > 0
        ? includedImages.length
        : Math.max(1, session.plannedImageCountHint ?? 24);
    const { estimatedMinutes, cloudCostEstimate } = estimateCloudTrainingCost({
      baseArch: session.baseArch,
      providerId: session.cloudProviderId,
      approvedImageCount: effectiveImageCount,
      steps: session.steps,
      loraRank: session.loraRank,
    });
    const liveTwinBaseline =
      this.settings.simulatorMode === 'rx9070xt_twin' ? this.getHardwareBaseline?.() : null;
    const fallbackBaseline = liveTwinBaseline ?? this.getHardwareBaseline?.() ?? null;
    const effectiveGpuName =
      liveTwinBaseline?.gpuName ?? session.measuredGpuName ?? fallbackBaseline?.gpuName;
    const effectiveVramTotalBytes =
      liveTwinBaseline?.vramTotalBytes ??
      session.measuredVramTotalBytes ??
      fallbackBaseline?.vramTotalBytes;
    const effectivePagefileTotalBytes =
      liveTwinBaseline?.pagefileTotalBytes ??
      session.measuredPagefileTotalBytes ??
      fallbackBaseline?.pagefileTotalBytes;
    const localRiskPrecheck = evaluateLocalHardwareRiskPrecheck({
      baseArch: session.baseArch,
      loraRank: session.loraRank,
      ...(effectiveGpuName ? { gpuName: effectiveGpuName } : {}),
      ...(effectiveVramTotalBytes !== undefined
        ? { vramTotalBytes: effectiveVramTotalBytes }
        : {}),
      ...(effectivePagefileTotalBytes !== undefined
        ? { pagefileTotalBytes: effectivePagefileTotalBytes }
        : {}),
    });
    const datasetDir =
      session.datasetDirHint ??
      `${this.settings.comfySharedDir}\\datasets\\${session.sessionId}`;
    const aiToolkitYaml = buildAiToolkitYamlConfig({
      baseArch: session.baseArch,
      triggerWord: session.triggerWord,
      loraSlug: session.loraSlug,
      datasetDir,
      steps: session.steps,
      loraRank: session.loraRank,
      learningRate: session.learningRate,
      providerId: session.cloudProviderId,
    });

    const includeToken =
      !options?.redactToken &&
      session.gridConfirmed &&
      typeof session.confirmationToken === 'string' &&
      session.confirmationToken.length > 0;

    const ticket: TrainingApprovalTicket = {
      ticketId: session.ticketId,
      sessionId: session.sessionId,
      triggerWord: session.triggerWord,
      loraSlug: session.loraSlug,
      targetMode: session.targetMode,
      cloudProviderId: session.cloudProviderId,
      ...(session.customWorkerUrl ? { customWorkerUrl: session.customWorkerUrl } : {}),
      baseArch: session.baseArch,
      approvedImageCount: includedImages.length > 0 ? includedImages.length : effectiveImageCount,
      steps: session.steps,
      loraRank: session.loraRank,
      learningRate: session.learningRate,
      resolutionBuckets: session.baseArch !== 'illustrious' ? [768, 1024, 1536] : [1024],
      estimatedMinutes,
      cloudCostEstimate,
      localRiskPrecheck,
      requiresManualApproval: true,
      autoRunExemptBlocked: true,
      gridConfirmed: session.gridConfirmed,
      datasetTargetRange: [RECOMMENDED_MIN_DATASET_IMAGES, RECOMMENDED_MAX_DATASET_IMAGES],
      ...(includeToken
        ? {
            confirmationToken: session.confirmationToken!,
            issuedAt: new Date(session.ticketIssuedAtMs).toISOString(),
            expiresAt: new Date(session.ticketExpiresAtMs).toISOString(),
          }
        : {}),
    };

    const publicImages: TrainingDatasetImage[] = session.images.map((img) => ({
      imageId: img.imageId,
      filename: img.filename,
      source: img.source,
      sourceLabelZh: img.sourceLabelZh,
      width: img.width,
      height: img.height,
      sizeBytes: img.sizeBytes,
      aspectLabel: img.aspectLabel,
      cropPreviewHintZh: img.cropPreviewHintZh,
      included: img.included,
      caption: img.caption,
      captionVerified: img.captionVerified,
      qualityScore: img.qualityScore,
      ...(img.qualityWarningZh ? { qualityWarningZh: img.qualityWarningZh } : {}),
      previewUrl: img.previewUrl,
    }));

    return {
      sessionId: session.sessionId,
      title: session.title,
      baseArch: session.baseArch,
      captionStyle: getCaptionStyleForArch(session.baseArch),
      triggerWord: session.triggerWord,
      loraSlug: session.loraSlug,
      targetMode: session.targetMode,
      cloudProviderId: session.cloudProviderId,
      customWorkerUrl: session.customWorkerUrl,
      steps: session.steps,
      loraRank: session.loraRank,
      learningRate: session.learningRate,
      status: session.status,
      images: publicImages,
      includedCount: includedImages.length,
      recommendedMinImages: RECOMMENDED_MIN_DATASET_IMAGES,
      recommendedMaxImages: RECOMMENDED_MAX_DATASET_IMAGES,
      gridConfirmed: session.gridConfirmed,
      gridConfirmedAt: session.gridConfirmedAt,
      aiToolkitYaml,
      ticket,
      remoteJobId: session.remoteJobId,
      progressStep: session.progressStep,
      totalSteps: session.totalSteps,
      currentLoss: session.currentLoss,
      etaSeconds: session.etaSeconds,
      logTail: [...session.logTail],
      artifact: session.artifact ? { ...session.artifact } : null,
      errorZh: session.errorZh,
      origin: session.origin,
      updatedAt: session.updatedAt,
    };
  }

  protected emitSession(session: InternalTrainingSession): TrainingSessionSnapshot {
    session.updatedAt = new Date(this.now()).toISOString();
    const snapshot = this.buildSnapshot(session);
    this.onSessionUpdated?.(snapshot);
    if (this.isDefinitivelyTerminal(session)) {
      const waiters = this.settlementWaiters.get(session.sessionId);
      if (waiters && waiters.length > 0) {
        this.settlementWaiters.delete(session.sessionId);
        for (const resolve of waiters) {
          resolve(snapshot);
        }
      }
    }
    return snapshot;
  }

  private isSessionRunning(status: TrainingJobStatus): boolean {
    return (
      status === 'uploading_dataset' ||
      status === 'training_running' ||
      status === 'cancelling' ||
      status === 'downloading_artifact' ||
      status === 'verifying_safetensors'
    );
  }

  /**
   * R1-15 P1: Blocks session mutation, ticket re-issuance, and duplicate `approveAndStartTraining`
   * whenever a remote job is running OR its creation/cancellation outcome is still unconfirmed
   * (`jobCreateInFlight`, `jobOutcomeUncertain`, or `failed` with `cancelRequested`), preventing
   * a second run on the same session from wiping `clientJobKey` / `remoteJobId` of an unsettled job!
   */
  protected isSessionBusyOrUncertain(session: InternalTrainingSession): boolean {
    return (
      this.isSessionRunning(session.status) ||
      session.jobCreateInFlight ||
      session.jobOutcomeUncertain ||
      (session.status === 'failed' && session.cancelRequested)
    );
  }

  private isSessionTerminal(session: InternalTrainingSession): boolean {
    return (
      session.status === 'completed' ||
      session.status === 'failed' ||
      session.status === 'cancelled'
    );
  }

  protected ensureSession(sessionId?: string): InternalTrainingSession {
    if (sessionId) {
      const existing = this.sessions.get(sessionId);
      if (!existing) {
        throw new TrainerHubError('SESSION_NOT_FOUND', `未找到炼丹会话：${sessionId}`, 404);
      }
      return existing;
    }
    if (this.activeSessionId) {
      const active = this.sessions.get(this.activeSessionId);
      if (active) return active;
    }
    return this.createInternalSession({});
  }

  private createInternalSession(
    input: CreateOrUpdateTrainingSessionInput,
  ): InternalTrainingSession {
    this.sessionSeq += 1;
    const baseArch: Exclude<ModelArch, 'universal'> =
      input.baseArch === 'flux' ? 'flux' : input.baseArch === 'illustrious' ? 'illustrious' : 'krea2';
    const triggerWord =
      typeof input.triggerWord === 'string' && input.triggerWord.trim()
        ? input.triggerWord.trim()
        : baseArch !== 'illustrious'
          ? 'cinema_style_v1'
          : 'anime_brush_v1';
    const loraSlug = sanitizeLoraSlug(input.loraSlug ?? triggerWord, baseArch);
    const steps =
      typeof input.steps === 'number' && Number.isFinite(input.steps)
        ? Math.max(100, Math.min(10_000, Math.trunc(input.steps)))
        : baseArch !== 'illustrious'
          ? 1200
          : 1600;
    const loraRank =
      typeof input.loraRank === 'number' && Number.isFinite(input.loraRank)
        ? Math.max(4, Math.min(128, Math.trunc(input.loraRank)))
        : 16;
    const learningRate =
      typeof input.learningRate === 'number' &&
      Number.isFinite(input.learningRate) &&
      input.learningRate > 0
        ? Math.max(1e-6, Math.min(1e-2, input.learningRate))
        : baseArch !== 'illustrious'
          ? 0.0001
          : 0.00015;
    const sessionId = `tr_${this.now().toString(36)}_${this.sessionSeq}`;

    const session: InternalTrainingSession = {
      sessionId,
      title:
        typeof input.title === 'string' && input.title.trim()
          ? input.title.trim()
          : `${baseArch === 'flux' ? 'FLUX.1' : baseArch !== 'illustrious' ? 'Krea 2' : 'Illustrious'} LoRA · ${triggerWord}`,
      baseArch,
      triggerWord,
      loraSlug,
      targetMode:
        input.targetMode === 'local_rocm_reserved' ? 'local_rocm_reserved' : 'cloud_ai_toolkit',
      cloudProviderId:
        input.cloudProviderId === 'autodl' ||
        input.cloudProviderId === 'modal' ||
        input.cloudProviderId === 'custom_worker'
          ? input.cloudProviderId
          : 'runpod',
      customWorkerUrl: typeof input.customWorkerUrl === 'string' ? input.customWorkerUrl.trim() : '',
      steps,
      loraRank,
      learningRate,
      status: 'draft_curation',
      images: [],
      gridConfirmed: false,
      gridConfirmedAt: null,
      ticketId: `train-${this.now().toString(36)}-${this.sessionSeq}-1`,
      ticketSeq: 1,
      confirmationToken: null,
      ticketIssuedAtMs: 0,
      ticketExpiresAtMs: 0,
      remoteJobId: null,
      remoteWorkerBaseUrl: null,
      remoteDatasetId: null,
      clientJobKey: null,
      jobSubmitEntered: false,
      jobCreateInFlight: false,
      jobOutcomeUncertain: false,
      lockGeneration: 0,
      datasetMutationSeq: 0,
      pendingDatasetIo: 0,
      cancelRequested: false,
      activeUploadAbort: null,
      progressStep: 0,
      totalSteps: steps,
      currentLoss: null,
      etaSeconds: null,
      logTail: [],
      artifact: null,
      errorZh: null,
      origin: input.origin ?? 'ui',
      updatedAt: new Date(this.now()).toISOString(),
      collectCounter: 0,
      nextImageOrdinal: 0,
    };

    this.sessions.set(sessionId, session);
    this.activeSessionId = sessionId;
    return session;
  }

  getActiveSession(): TrainingSessionSnapshot | null {
    if (!this.activeSessionId) return null;
    const session = this.sessions.get(this.activeSessionId);
    return session ? this.buildSnapshot(session) : null;
  }

  getSession(sessionId: string): TrainingSessionSnapshot | null {
    const session = this.sessions.get(sessionId);
    return session ? this.buildSnapshot(session) : null;
  }

  createOrUpdateSession(input: CreateOrUpdateTrainingSessionInput): TrainingSessionSnapshot {
    let session: InternalTrainingSession;
    if (input.sessionId && this.sessions.has(input.sessionId)) {
      session = this.sessions.get(input.sessionId)!;
      if (this.isSessionBusyOrUncertain(session)) {
        throw new TrainerHubError(
          'TRAINING_ALREADY_RUNNING',
          '当前炼丹任务正在云端运行或远端终态尚待确认，请等待终态确认或完成取消后再修改参数。',
          409,
        );
      }
      let mutatedCritical = false;
      if (input.baseArch && input.baseArch !== session.baseArch) {
        session.baseArch = input.baseArch;
        session.steps = input.steps ?? (input.baseArch !== 'illustrious' ? 1200 : 1600);
        session.learningRate = input.learningRate ?? (input.baseArch !== 'illustrious' ? 0.0001 : 0.00015);
        session.loraSlug = sanitizeLoraSlug(input.loraSlug ?? session.triggerWord, session.baseArch);
        // Re-align crop hints when base architecture changes
        session.images = session.images.map((img) => ({
          ...img,
          cropPreviewHintZh: buildCropPreviewHint(img.width, img.height, session.baseArch),
        }));
        mutatedCritical = true;
      }
      if (typeof input.triggerWord === 'string' && input.triggerWord.trim()) {
        const nextTrigger = input.triggerWord.trim();
        if (nextTrigger !== session.triggerWord) {
          session.triggerWord = nextTrigger;
          if (!input.loraSlug) {
            session.loraSlug = sanitizeLoraSlug(nextTrigger, session.baseArch);
          }
          mutatedCritical = true;
        }
      }
      if (typeof input.loraSlug === 'string' && input.loraSlug.trim()) {
        session.loraSlug = sanitizeLoraSlug(input.loraSlug, session.baseArch);
        mutatedCritical = true;
      }
      if (typeof input.title === 'string' && input.title.trim()) {
        session.title = input.title.trim();
      }
      if (
        input.targetMode === 'cloud_ai_toolkit' ||
        input.targetMode === 'local_rocm_reserved'
      ) {
        if (input.targetMode !== session.targetMode) {
          session.targetMode = input.targetMode;
          mutatedCritical = true;
        }
      }
      if (
        input.cloudProviderId === 'runpod' ||
        input.cloudProviderId === 'autodl' ||
        input.cloudProviderId === 'modal' ||
        input.cloudProviderId === 'custom_worker'
      ) {
        if (input.cloudProviderId !== session.cloudProviderId) {
          session.cloudProviderId = input.cloudProviderId;
          mutatedCritical = true;
        }
      }
      if (typeof input.customWorkerUrl === 'string') {
        const nextCustomWorkerUrl = input.customWorkerUrl.trim();
        if (nextCustomWorkerUrl !== session.customWorkerUrl) {
          session.customWorkerUrl = nextCustomWorkerUrl;
          mutatedCritical = true;
        }
      }
      if (typeof input.steps === 'number' && Number.isFinite(input.steps)) {
        const nextSteps = Math.max(100, Math.min(10_000, Math.trunc(input.steps)));
        if (nextSteps !== session.steps) {
          session.steps = nextSteps;
          session.totalSteps = nextSteps;
          mutatedCritical = true;
        }
      }
      if (typeof input.loraRank === 'number' && Number.isFinite(input.loraRank)) {
        const nextRank = Math.max(4, Math.min(128, Math.trunc(input.loraRank)));
        if (nextRank !== session.loraRank) {
          session.loraRank = nextRank;
          mutatedCritical = true;
        }
      }
      if (
        typeof input.learningRate === 'number' &&
        Number.isFinite(input.learningRate) &&
        input.learningRate > 0
      ) {
        const nextLr = Math.max(1e-6, Math.min(1e-2, input.learningRate));
        if (nextLr !== session.learningRate) {
          session.learningRate = nextLr;
          mutatedCritical = true;
        }
      }
      if (input.origin) {
        session.origin = input.origin;
      }
      session.errorZh = null;
      if (mutatedCritical) {
        if (session.gridConfirmed) {
          this.issueConfirmationToken(session);
        } else {
          session.ticketSeq += 1;
          session.ticketId = `train-${this.now().toString(36)}-${this.sessionSeq}-${session.ticketSeq}`;
        }
      }
      this.activeSessionId = session.sessionId;
    } else if (!input.sessionId && this.activeSessionId && this.sessions.has(this.activeSessionId)) {
      const current = this.sessions.get(this.activeSessionId)!;
      if (this.isSessionBusyOrUncertain(current) || current.status === 'completed') {
        session = this.createInternalSession(input);
      } else {
        return this.createOrUpdateSession({ ...input, sessionId: current.sessionId });
      }
    } else {
      session = this.createInternalSession(input);
    }

    return this.emitSession(session);
  }

  /**
   * Called by `comfy_train_prepare` Agent Tool:
   * Prepares a cloud-first `ai-toolkit` draft, local RX 9070 XT risk precheck & itemized cost,
   * pushes to UI drawer via SSE, NEVER starts training, and NEVER exposes `confirmationToken` to the Agent!
   */
  prepareDraftFromTool(input: PrepareDraftFromToolInput): {
    readonly session: TrainingSessionSnapshot;
    readonly redactedTicket: TrainingApprovalTicket;
    readonly aiToolkitYaml: string;
    readonly messageZh: string;
  } {
    const session = this.createInternalSession({
      baseArch: input.baseArch,
      triggerWord: input.triggerWord,
      ...(input.targetMode ? { targetMode: input.targetMode } : {}),
      ...(input.cloudProviderId ? { cloudProviderId: input.cloudProviderId } : {}),
      ...(input.steps !== undefined ? { steps: input.steps } : {}),
      ...(input.loraRank !== undefined ? { loraRank: input.loraRank } : {}),
      origin: 'agent_tool',
    });
    if (typeof input.approvedImageCount === 'number' && Number.isFinite(input.approvedImageCount)) {
      session.plannedImageCountHint = Math.max(1, Math.min(200, Math.trunc(input.approvedImageCount)));
    }
    if (typeof input.datasetDir === 'string' && input.datasetDir.trim()) {
      session.datasetDirHint = input.datasetDir.trim();
    }
    session.status = 'awaiting_manual_approval';
    this.emitSession(session);

    const redactedSnapshot = this.buildSnapshot(session, { redactToken: true });
    const cost = redactedSnapshot.ticket.cloudCostEstimate;
    const costDisplay =
      cost.currency === 'CNY' ? `¥${cost.estimatedAmount}` : `${cost.estimatedAmount}`;

    return {
      session: redactedSnapshot,
      redactedTicket: redactedSnapshot.ticket,
      aiToolkitYaml: redactedSnapshot.aiToolkitYaml,
      messageZh: `已生成 ${session.baseArch === 'flux' ? 'FLUX.1' : session.baseArch !== 'illustrious' ? 'Krea 2' : 'Illustrious'} 云端 ai-toolkit 训练审批单（预计 ${redactedSnapshot.ticket.estimatedMinutes} 分钟 / ${costDisplay}），未自动启动，需用户在图集网格确认并点击人工审批（不受自动直出豁免）。`,
    };
  }

  protected issueConfirmationToken(session: InternalTrainingSession): void {
    const nowMs = this.now();
    session.ticketSeq += 1;
    session.ticketId = `train-${nowMs.toString(36)}-${this.sessionSeq}-${session.ticketSeq}`;
    session.confirmationToken = randomBytes(24).toString('hex');
    session.ticketIssuedAtMs = nowMs;
    session.ticketExpiresAtMs = nowMs + this.ticketTtlMs;
  }

  protected normalizeArtifactPathKey(filePath: string): string {
    const resolved = path.resolve(filePath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  protected isDefinitivelyTerminal(session: InternalTrainingSession): boolean {
    return (
      session.status === 'completed' ||
      session.status === 'cancelled' ||
      (session.status === 'failed' && !session.jobOutcomeUncertain && !session.cancelRequested)
    );
  }

  waitForSessionSettlement(
    sessionId: string,
    timeoutMs = 10_000,
  ): Promise<TrainingSessionSnapshot> {
    const internal = this.sessions.get(sessionId);
    if (!internal) {
      return Promise.reject(
        new TrainerHubError('SESSION_NOT_FOUND', `未找到炼丹会话：${sessionId}`, 404),
      );
    }
    if (this.isDefinitivelyTerminal(internal)) {
      return Promise.resolve(this.buildSnapshot(internal));
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.settlementWaiters.get(sessionId);
        if (list) {
          this.settlementWaiters.set(
            sessionId,
            list.filter((fn) => fn !== onSettled),
          );
        }
        reject(new Error(`Timed out waiting for training session ${sessionId} to settle`));
      }, timeoutMs);

      const onSettled = (snap: TrainingSessionSnapshot) => {
        clearTimeout(timer);
        resolve(snap);
      };

      const existing = this.settlementWaiters.get(sessionId) ?? [];
      existing.push(onSettled);
      this.settlementWaiters.set(sessionId, existing);
    });
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeWeightRegistry();
    for (const timer of this.pollTimers.values()) {
      clearTimeout(timer);
    }
    this.pollTimers.clear();
    this.settlementWaiters.clear();
  }
}
