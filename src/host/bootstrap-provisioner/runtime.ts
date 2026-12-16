import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CURATED_BASE_MODEL_PACK_MAP,
  type BootstrapJobSnapshot,
  type BootstrapModelPackId,
  type BootstrapStageId,
  type BootstrapStageProgress,
  type CuratedModelArtifactFile,
  type HardwareBackendProfile,
} from '../../shared/index.js';
import { type BootstrapSimulator } from '../../simulator/index.js';
import { resolveDshBundledPython312 } from '../distro-detector.js';
import {
  type ExecutionTrustContext,
  OFFICIAL_COMFY_RELEASE_SHA256,
  validateLocalFilesystemPath,
  verifyTrustedBootstrapVenvInterpreter,
  verifyTrustedComfyLayout,
} from '../env-security.js';
import { verifyGgufFile } from '../gguf-security.js';
import { verifySafetensorsFile } from '../lora-hub.js';
import {
  readActiveChunks,
  readSafeStreamToBuffer,
  atomicReplaceFileWithBackup,
  performSafeHttpRequest,
  recordCommittedWeightFile,
  type OutboundPolicy,
} from '../network-security.js';
import {
  GB,
  MB,
  MAX_LOG_TAIL_LINES,
  officialGithub,
  buildGithubArchiveCandidateUrls,
  canonicalizeFinalObjectEndpoint,
  resolveSmartOutboundProxyUrl,
  buildArchivePolicy,
  BootstrapError,
  type PersistedBootstrapCheckpoint,
  type BootstrapSubprocessRunner,
  type BootstrapProvisionerOptions,
} from './contract.js';
import { isSimulatorModelWeightStub } from './simulator-ownership.js';

async function computeFileSha256(filePath: string): Promise<string> {
  const fh = await open(filePath, 'r');
  try {
    const hash = createHash('sha256');
    const buf = Buffer.alloc(256 * 1024);
    let pos = 0;
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

/** Per-provisioner support; holds no approval tickets and cannot launch the pipeline. */
export class BootstrapRuntime {
  constructor(
    readonly opts: BootstrapProvisionerOptions,
    readonly now: () => number,
    readonly subprocessRunner: BootstrapSubprocessRunner,
    private readonly state: { currentJob: BootstrapJobSnapshot | null },
  ) {}

  get currentJob(): BootstrapJobSnapshot | null { return this.state.currentJob; }
  set currentJob(value: BootstrapJobSnapshot | null) { this.state.currentJob = value; }

  resolveExecutionTrustContext(): ExecutionTrustContext {
    const extraReleaseSha = this.opts.expectedComfyReleaseSha256?.trim().toLowerCase();
    const existingDigests = this.opts.trustContext?.trustedReleaseDigests ?? [];
    const mergedDigests =
      extraReleaseSha && /^[a-f0-9]{64}$/.test(extraReleaseSha) && !existingDigests.includes(extraReleaseSha)
        ? [...existingDigests, extraReleaseSha]
        : existingDigests;
    return {
      ...this.opts.trustContext,
      ...(this.opts.dshHome && !this.opts.trustContext?.dshHome
        ? { dshHome: this.opts.dshHome }
        : {}),
      ...(this.opts.hostStateDir && !this.opts.trustContext?.hostStateDir
        ? { hostStateDir: this.opts.hostStateDir }
        : {}),
      ...(mergedDigests.length > 0 ? { trustedReleaseDigests: mergedDigests } : {}),
    };
  }

  resolveBootstrapBasePythonCandidate(): string | null {
    if (this.opts.basePythonExecPath?.trim()) {
      return this.opts.basePythonExecPath.trim();
    }
    const bundled = resolveDshBundledPython312(this.opts.dshHome);
    if (bundled) return bundled;
    if (process.platform === 'win32') {
      const localAppData =
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      for (const ver of ['Python313', 'Python312', 'Python311']) {
        const cand = path.join(localAppData, 'Programs', 'Python', ver, 'python.exe');
        if (existsSync(cand)) return cand;
      }
      return null;
    }
    for (const cand of ['/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3']) {
      if (existsSync(cand)) return cand;
    }
    return null;
  }

  async isTrustedBootstrapVenvReusable(
    venvPythonPath: string,
    targetRootDir: string,
  ): Promise<boolean> {
    try {
      await verifyTrustedBootstrapVenvInterpreter({
        venvPythonPath,
        targetRootDir,
        trustContext: this.resolveExecutionTrustContext(),
      });
      return true;
    } catch {
      return false;
    }
  }

  async isTrustedBootstrapComfyReusable(comfyCodeDir: string): Promise<boolean> {
    try {
      const layout = await verifyTrustedComfyLayout(
        comfyCodeDir,
        process.platform,
        this.resolveExecutionTrustContext(),
        { allowStagedExtract: true },
      );
      return layout.entrypointTrustAnchor === 'host_trust_record';
    } catch {
      return false;
    }
  }

  throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const reason = signal.reason;
    if (reason instanceof Error) {
      if (reason.name !== 'AbortError') {
        const wrapped = new Error(reason.message || 'Bootstrap operation aborted');
        wrapped.name = 'AbortError';
        throw wrapped;
      }
      throw reason;
    }
    const err = new Error(typeof reason === 'string' && reason ? reason : 'Bootstrap operation aborted');
    err.name = 'AbortError';
    throw err;
  }

  async resolveActiveSimulator(): Promise<BootstrapSimulator | null> {
    if (this.opts.simulator) {
      await this.opts.simulator.start();
      return this.opts.simulator;
    }
    if (this.opts.resolveSimulator) {
      return await this.opts.resolveSimulator();
    }
    return null;
  }

  buildOutboundPolicy(simOrigin?: string): OutboundPolicy {
    return buildArchivePolicy(this.opts, simOrigin);
  }

  archiveUrls(domesticPreferred: boolean) {
    return buildGithubArchiveCandidateUrls(officialGithub, {
      domesticPreferred, customMirrorPrefix: this.opts.getGithubMirrorPrefix?.(),
    });
  }

  proxyFor(url: string, proxyUrl: string) {
    return resolveSmartOutboundProxyUrl(url, { proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader });
  }

  async readLocalRelease(file: string, signal?: AbortSignal): Promise<Buffer> {
    const { realPath } = await validateLocalFilesystemPath(file, {
      labelZh: '离线 ComfyUI 归档', requireExists: true, expectKind: 'file',
    });
    const handle = await open(realPath, 'r');
    try {
      const { size } = await handle.stat();
      if (size > 250 * MB) throw new BootstrapError('E_BOOTSTRAP_ZIP_BUDGET_EXCEEDED', 422, '离线归档超过 250 MB。');
      const data = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        this.throwIfAborted(signal);
        const { bytesRead } = await handle.read(data, offset, size - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== size || (await handle.stat()).size !== size ||
          !timingSafeEqual(createHash('sha256').update(data).digest(), Buffer.from(OFFICIAL_COMFY_RELEASE_SHA256, 'hex'))) {
        throw new BootstrapError('E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH', 422, '离线归档与 ComfyUI 0.3.27 官方 SHA-256 不匹配。');
      }
      return data;
    } finally {
      await handle.close();
    }
  }

  pushLog(line: string): void {
    if (!this.currentJob) return;
    const nextLogs = [...this.currentJob.logTail, line].slice(-MAX_LOG_TAIL_LINES);
    this.currentJob = {
      ...this.currentJob,
      logTail: nextLogs,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.opts.onProgress?.(this.currentJob);
  }

  updateStage(
    stageId: BootstrapStageId,
    status: BootstrapStageProgress['status'],
    overallPercent: number,
    extra?: Partial<
      Pick<
        BootstrapJobSnapshot,
        'downloadedBytes' | 'totalDownloadBytes' | 'speedBytesPerSec' | 'activeFileLabel' | 'resumableCheckpointExists'
      >
    > & { readonly detailZh?: string },
  ): void {
    if (!this.currentJob) return;
    const stages = this.currentJob.stages.map((s) =>
      s.stageId === stageId
        ? {
            ...s,
            status,
            ...(extra?.detailZh !== undefined ? { detailZh: extra.detailZh } : {}),
          }
        : s,
    );
    this.currentJob = {
      ...this.currentJob,
      currentStage: stageId,
      overallPercent: Math.max(0, Math.min(100, Math.round(overallPercent))),
      stages,
      ...(extra?.downloadedBytes !== undefined ? { downloadedBytes: extra.downloadedBytes } : {}),
      ...(extra?.totalDownloadBytes !== undefined
        ? { totalDownloadBytes: extra.totalDownloadBytes }
        : {}),
      ...(extra?.speedBytesPerSec !== undefined
        ? { speedBytesPerSec: extra.speedBytesPerSec }
        : {}),
      ...(extra?.activeFileLabel !== undefined ? { activeFileLabel: extra.activeFileLabel } : {}),
      ...(extra?.resumableCheckpointExists !== undefined
        ? { resumableCheckpointExists: extra.resumableCheckpointExists }
        : {}),
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.opts.onProgress?.(this.currentJob);
  }

  async filterOutSimulatorStubInstalledFiles(
    assetRootDir: string,
    installed: Awaited<ReturnType<BootstrapProvisionerOptions['getInstalledModelFiles']>>,
    simActive: boolean,
  ): Promise<Awaited<ReturnType<BootstrapProvisionerOptions['getInstalledModelFiles']>>> {
    if (simActive) {
      return installed;
    }
    const filterList = async (
      subfolders: readonly string[],
      names: readonly string[],
    ): Promise<readonly string[]> => {
      const kept: string[] = [];
      for (const name of names) {
        let isStub = false;
        for (const sub of subfolders) {
          if (await isSimulatorModelWeightStub(path.join(assetRootDir, 'models', sub, name))) {
            isStub = true;
            break;
          }
        }
        if (!isStub) {
          kept.push(name);
        }
      }
      return kept;
    };

    const [checkpoints, unetModels, clipModels, vaeModels, upscaleModels, controlnetModels] =
      await Promise.all([
        filterList(['checkpoints'], installed.checkpoints),
        filterList(['unet', 'diffusion_models'], installed.unetModels),
        filterList(['clip', 'text_encoders'], installed.clipModels),
        filterList(['vae'], installed.vaeModels),
        filterList(['upscale_models'], installed.upscaleModels),
        installed.controlnetModels
          ? filterList(['controlnet'], installed.controlnetModels)
          : Promise.resolve(undefined),
      ]);

    return {
      checkpoints,
      unetModels,
      clipModels,
      vaeModels,
      upscaleModels,
      clipVisionModels: await filterList(['clip_vision'], installed.clipVisionModels ?? []),
      ipadapterModels: await filterList(['ipadapter'], installed.ipadapterModels ?? []),
      ...(controlnetModels ? { controlnetModels } : {}),
    };
  }

  async purgeSimulatorStubWeightsForPacks(
    assetRootDir: string,
    packIds: readonly BootstrapModelPackId[],
  ): Promise<number> {
    let removedCount = 0;
    const seen = new Set<string>();
    for (const packId of packIds) {
      const pack = CURATED_BASE_MODEL_PACK_MAP[packId];
      if (!pack) continue;
      for (const file of pack.files) {
        const destPath = path.join(assetRootDir, 'models', file.subfolder, file.filename);
        if (seen.has(destPath)) continue;
        seen.add(destPath);
        if (await isSimulatorModelWeightStub(destPath)) {
          await rm(destPath, { force: true });
          await rm(`${destPath}.part`, { force: true });
          await rm(`${destPath}.part.meta.json`, { force: true });
          await rm(`${destPath}.resume`, { force: true });
          await rm(`${destPath}.resume.meta.json`, { force: true });
          await rm(`${destPath}.resume.json`, { force: true });
          removedCount += 1;
        }
      }
    }
    return removedCount;
  }

  async readCheckpoint(
    targetRootDir: string,
  ): Promise<PersistedBootstrapCheckpoint | null> {
    const cpPath = path.join(targetRootDir, '.bootstrap-checkpoint.json');
    if (!existsSync(cpPath)) return null;
    try {
      const raw = JSON.parse(await readFile(cpPath, 'utf8')) as Partial<PersistedBootstrapCheckpoint>;
      if (raw && raw.schemaVersion === 1) {
        return {
          schemaVersion: 1,
          targetRootDir,
          hardwareProfile: raw.hardwareProfile ?? 'cuda_nvidia',
          ...(typeof raw.simulated === 'boolean' ? { simulated: raw.simulated } : {}),
          venvCreated: Boolean(raw.venvCreated),
          comfyExtracted: Boolean(raw.comfyExtracted),
          torchDepsInstalled: Boolean(raw.torchDepsInstalled),
          updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
        };
      }
    } catch {
      // ignore
    }
    return null;
  }

  async saveCheckpoint(
    targetRootDir: string,
    patch: Partial<Omit<PersistedBootstrapCheckpoint, 'schemaVersion' | 'targetRootDir' | 'updatedAt'>> & {
      readonly hardwareProfile: HardwareBackendProfile;
    },
  ): Promise<PersistedBootstrapCheckpoint> {
    const prev = await this.readCheckpoint(targetRootDir);
    const nextSimulated = patch.simulated ?? prev?.simulated ?? false;
    const sameModeAndArch =
      prev !== null &&
      (prev.simulated ?? false) === nextSimulated &&
      prev.hardwareProfile === patch.hardwareProfile;
    const next: PersistedBootstrapCheckpoint = {
      schemaVersion: 1,
      targetRootDir,
      hardwareProfile: patch.hardwareProfile,
      simulated: nextSimulated,
      venvCreated: patch.venvCreated ?? (sameModeAndArch ? prev.venvCreated : false),
      comfyExtracted: patch.comfyExtracted ?? (sameModeAndArch ? prev.comfyExtracted : false),
      torchDepsInstalled: patch.torchDepsInstalled ?? (sameModeAndArch ? prev.torchDepsInstalled : false),
      updatedAt: new Date(this.now()).toISOString(),
    };
    await mkdir(targetRootDir, { recursive: true });
    await writeFile(
      path.join(targetRootDir, '.bootstrap-checkpoint.json'),
      JSON.stringify(next, null, 2),
      'utf8',
    );
    return next;
  }

  async downloadSmallBufferWithFallback(
    urls: readonly string[],
    policy: OutboundPolicy,
    proxyUrl: string,
    signal: AbortSignal,
    expectedSha256?: string,
  ): Promise<Buffer> {
    let lastError: unknown = null;
    const normExpected = expectedSha256?.trim().toLowerCase() || null;
    for (const url of urls) {
      try {
        const resp = await performSafeHttpRequest({
          url,
          method: 'GET',
          policy,
          timeoutMs: 120_000,
          connectTimeoutMs: this.opts.archiveConnectTimeoutMs ?? this.opts.connectTimeoutMs ?? 10_000,
          signal,
          resolveProxyUrl: (target) => this.proxyFor(target, proxyUrl),
          ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
        });
        if (resp.status < 200 || resp.status >= 300) {
          resp.bodyStream.destroy();
          resp.dispose();
          throw new Error(`HTTP ${resp.status} from ${url}`);
        }
        const payload = await readSafeStreamToBuffer(resp, 250 * MB, {
          signal, idleReadTimeoutMs: this.opts.archiveIdleTimeoutMs ?? this.opts.idleChunkTimeoutMs ?? 15_000,
        });
        if (normExpected) {
          const actualSha = createHash('sha256').update(payload).digest('hex');
          const expBuf = Buffer.from(normExpected, 'utf8');
          const actBuf = Buffer.from(actualSha, 'utf8');
          if (expBuf.length !== actBuf.length || !timingSafeEqual(expBuf, actBuf)) {
            throw new BootstrapError(
              'E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH',
              422,
              `源码归档（${url}）SHA-256 校验失败（期望 ${normExpected.slice(0, 16)}…，实测 ${actualSha.slice(0, 16)}…），已拒绝镜像篡改包。`,
            );
          }
        }
        return payload;
      } catch (err) {
        if (signal.aborted || err instanceof BootstrapError) throw err;
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('下载源码压缩包失败');
  }

  async downloadSafetensorsWithResume(params: {
    readonly file: CuratedModelArtifactFile;
    readonly destPath: string;
    readonly candidateUrls: readonly string[];
    readonly policy: OutboundPolicy;
    readonly proxyUrl: string;
    readonly signal: AbortSignal;
    readonly skipCatalogSha256?: boolean;
    readonly onBytesProgress: (receivedBytes: number, speedBps: number) => void;
  }): Promise<number> {
    const lowerFilename = params.file.filename.toLowerCase();
    const isAllowedGguf =
      lowerFilename.endsWith('.gguf') &&
      (params.file.subfolder === 'unet' || params.file.subfolder === 'clip');
    if (!lowerFilename.endsWith('.safetensors') && !isAllowedGguf) {
      throw new BootstrapError(
        'E_BOOTSTRAP_MODEL_VERIFY',
        422,
        `严禁下载非 .safetensors / .gguf (仅限 UNet/CLIP) 权重格式：${params.file.filename}`,
      );
    }

    const resumePath = `${params.destPath}.resume`;
    const metaPath = resumePath + '.json';
    const legacyMetaPath = resumePath + '.meta.json';
    const expectedSha256 =
      !params.skipCatalogSha256 && params.file.sha256?.trim()
        ? params.file.sha256.trim().toLowerCase()
        : null;
    const maxRetries = Math.max(1, this.opts.maxResumeRetriesPerFile ?? 3);
    let lastErr: unknown = null;

    interface ResumeMetaSidecar {
      readonly url: string;
      readonly finalUrl: string | null;
      readonly etag: string | null;
      readonly lastModified: string | null;
      readonly totalLength: number | null;
      readonly expectedSha256: string | null;
    }

    const readResumeMeta = async (): Promise<ResumeMetaSidecar | null> => {
      try {
        const raw = await readFile(existsSync(metaPath) ? metaPath : legacyMetaPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<ResumeMetaSidecar>;
        if (!parsed || typeof parsed !== 'object' || typeof parsed.url !== 'string') {
          return null;
        }
        return {
          url: parsed.url,
          finalUrl: typeof parsed.finalUrl === 'string' ? parsed.finalUrl : null,
          etag: typeof parsed.etag === 'string' && parsed.etag.trim() ? parsed.etag.trim() : null,
          lastModified:
            typeof parsed.lastModified === 'string' && parsed.lastModified.trim()
              ? parsed.lastModified.trim()
              : null,
          totalLength:
            typeof parsed.totalLength === 'number' && Number.isFinite(parsed.totalLength) && parsed.totalLength > 0
              ? parsed.totalLength
              : null,
          expectedSha256:
            typeof parsed.expectedSha256 === 'string' && parsed.expectedSha256.trim()
              ? parsed.expectedSha256.trim().toLowerCase()
              : null,
        };
      } catch {
        return null;
      }
    };

    const writeResumeMeta = async (meta: ResumeMetaSidecar): Promise<void> => {
      await writeFile(metaPath, JSON.stringify(meta), 'utf8');
    };

    const clearResumeState = async (): Promise<void> => {
      await rm(resumePath, { force: true }).catch(() => {});
      await rm(metaPath, { force: true }).catch(() => {});
      await rm(legacyMetaPath, { force: true }).catch(() => {});
    };

    // RFC 9110 entity-tag: one quoted opaque tag with no embedded quotes or spaces.
    const isStrongEtag = (value: string | null): boolean =>
      value !== null && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value);

    const hasTrustedFullDigest = Boolean(
      expectedSha256 && /^[a-f0-9]{64}$/.test(expectedSha256),
    );

    const parseContentRangeHeader = (
      headerVal: string | undefined,
    ): { readonly start: number; readonly end: number; readonly total: number } | null => {
      if (!headerVal) return null;
      const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(headerVal.trim());
      if (!m) return null;
      const start = Number.parseInt(m[1]!, 10);
      const end = Number.parseInt(m[2]!, 10);
      const total = Number.parseInt(m[3]!, 10);
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        !Number.isSafeInteger(total) ||
        start < 0 ||
        end < start ||
        end >= total
      ) {
        return null;
      }
      return { start, end, total };
    };

    for (const url of params.candidateUrls) {
      for (let attempt = 0; attempt < maxRetries; attempt += 1) {
        if (params.signal.aborted) {
          throw new Error('下载已取消');
        }

        let existingOffset = 0;
        let savedMeta: ResumeMetaSidecar | null = null;
        try {
          const st = await stat(resumePath);
          if (st.isFile() && st.size > 0) {
            existingOffset = st.size;
            savedMeta = await readResumeMeta();
            // R2-11: Discard resume state unless bound by EITHER a trusted full SHA-256 digest
            // OR a same-origin strong ETag validator! Without either, restart cleanly from byte 0.
            const validDigestResume =
              hasTrustedFullDigest &&
              savedMeta !== null &&
              savedMeta.expectedSha256 === expectedSha256;
            const validSameOriginStrongEtagResume =
              !hasTrustedFullDigest &&
              savedMeta !== null &&
              savedMeta.url === url &&
              savedMeta.finalUrl !== null &&
              isStrongEtag(savedMeta.etag);

            if (!savedMeta || (!validDigestResume && !validSameOriginStrongEtagResume)) {
              await clearResumeState();
              existingOffset = 0;
              savedMeta = null;
            } else if (
              savedMeta.totalLength !== null &&
              existingOffset >= savedMeta.totalLength
            ) {
              // Stale or oversized partial file -> let 416 or reset clear it cleanly
              await clearResumeState();
              existingOffset = 0;
              savedMeta = null;
            }
          }
        } catch {
          existingOffset = 0;
          savedMeta = null;
        }

        const startedAtMs = this.now();

        try {
          const headers: Record<string, string> = {};
          if (existingOffset > 0) {
            headers.Range = `bytes=${existingOffset}-`;
            if (savedMeta?.etag && isStrongEtag(savedMeta.etag)) {
              headers['If-Range'] = savedMeta.etag;
            }
          }

          const resp = await performSafeHttpRequest({
            url,
            method: 'GET',
            headers,
            policy: params.policy,
            timeoutMs: 3_600_000,
            signal: params.signal,
            connectTimeoutMs: this.opts.connectTimeoutMs ?? 15_000,
            resolveProxyUrl: (target) => this.proxyFor(target, params.proxyUrl),
            ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
          });

          // R2-11: On 416 Range Not Satisfiable, immediately wipe stale .resume & sidecar and retry from offset 0
          if (resp.status === 416) {
            resp.bodyStream.destroy();
            resp.dispose();
            await clearResumeState();
            throw new Error('HTTP 416 Range Not Satisfiable（已重置断点准备从 0 重新下载）');
          }

          if (resp.status !== 200 && resp.status !== 206) {
            resp.bodyStream.destroy();
            resp.dispose();
            throw new Error(`HTTP ${resp.status} 下载失败`);
          }

          const respEtag =
            typeof resp.headers.etag === 'string' && resp.headers.etag.trim()
              ? resp.headers.etag.trim()
              : null;
          const respLastMod =
            typeof resp.headers['last-modified'] === 'string' &&
            resp.headers['last-modified'].trim()
              ? resp.headers['last-modified'].trim()
              : null;
          const contentLen = Number.parseInt(resp.headers['content-length'] ?? '', 10);
          const expectedBodyLen =
            Number.isFinite(contentLen) && contentLen >= 0 ? contentLen : null;

          let isPartial206 = false;
          let expectedFullTotalLength: number | null = expectedBodyLen;
          let expectedSliceBytes: number | null = expectedBodyLen;

          if (resp.status === 206) {
            if (existingOffset <= 0 || !savedMeta) {
              resp.bodyStream.destroy();
              resp.dispose();
              await clearResumeState();
              throw new Error('收到非预期的 HTTP 206 响应（缺少本地断点上下文），准备从 0 重新下载');
            }
            const parsedRange = parseContentRangeHeader(resp.headers['content-range']);
            if (!parsedRange || parsedRange.start !== existingOffset) {
              resp.bodyStream.destroy();
              resp.dispose();
              await clearResumeState();
              throw new Error(
                `HTTP 206 Content-Range 校验失败（期望起点 ${existingOffset}，实际 ${resp.headers['content-range'] ?? '缺失'}），已重置断点`,
              );
            }
            if (
              savedMeta.totalLength !== null &&
              parsedRange.total !== savedMeta.totalLength
            ) {
              resp.bodyStream.destroy();
              resp.dispose();
              await clearResumeState();
              throw new Error(
                `远端文件总长度发生变更（旧=${savedMeta.totalLength}，新=${parsedRange.total}），已重置断点`,
              );
            }
            const rangeSliceLen = parsedRange.end - parsedRange.start + 1;
            if (expectedBodyLen !== null && expectedBodyLen !== rangeSliceLen) {
              resp.bodyStream.destroy();
              resp.dispose();
              await clearResumeState();
              throw new Error(
                `HTTP 206 Content-Length(${expectedBodyLen}) 与 Content-Range 区间长度(${rangeSliceLen}) 不一致，已重置断点`,
              );
            }

            // R2-11: Strict remote entity validator binding across retries and mirrors!
            // Without a trusted full SHA-256 digest, 206 resume REQUIRES matching same-origin strong ETag!
            const etagChanged =
              (savedMeta.etag !== null && respEtag !== savedMeta.etag) ||
              (savedMeta.etag === null && respEtag !== null);
            const lastModChanged =
              (savedMeta.lastModified !== null && respLastMod !== savedMeta.lastModified) ||
              (savedMeta.lastModified === null && respLastMod !== null);
            const missingRequiredStrongEtag =
              !hasTrustedFullDigest &&
              (savedMeta.url !== url ||
                canonicalizeFinalObjectEndpoint(savedMeta.finalUrl) === null ||
                canonicalizeFinalObjectEndpoint(savedMeta.finalUrl) !== canonicalizeFinalObjectEndpoint(resp.finalUrl) ||
                !isStrongEtag(savedMeta.etag) ||
                !isStrongEtag(respEtag) ||
                respEtag !== savedMeta.etag);

            if (etagChanged || lastModChanged || missingRequiredStrongEtag) {
              resp.bodyStream.destroy();
              resp.dispose();
              await clearResumeState();
              throw new Error('检测到远端实体标识缺失或发生变化，已丢弃旧断点并从 0 重下');
            }

            isPartial206 = true;
            expectedFullTotalLength = parsedRange.total;
            expectedSliceBytes = rangeSliceLen;
          } else {
            // HTTP 200 OK: full replacement from byte 0
            if (existingOffset > 0) {
              await clearResumeState();
            }
            expectedFullTotalLength = expectedBodyLen;
            expectedSliceBytes = expectedBodyLen;
          }

          const baseOffset = isPartial206 ? existingOffset : 0;
          let receivedInAttempt = 0;
          const maxModelBytes = 25 * GB;
          // Attach the bounded reader before disk I/O. A short-lived connection can
          // otherwise close while the sidecar is being persisted, losing its prefix.
          const openResumeFile = async () => {
            if (!isPartial206) {
              await writeResumeMeta({
                url,
                finalUrl: resp.finalUrl,
                etag: respEtag,
                lastModified: respLastMod,
                totalLength: expectedFullTotalLength,
                expectedSha256,
              });
            }
            return open(resumePath, isPartial206 ? 'a' : 'w');
          };
          let fh: Awaited<ReturnType<typeof open>> | undefined;
          try {
            for await (const chunk of readActiveChunks(resp, this.opts.idleChunkTimeoutMs ?? 25_000, params.signal)) {
              this.throwIfAborted(params.signal);
              receivedInAttempt += chunk.length;
              if (baseOffset + receivedInAttempt > maxModelBytes) {
                throw new Error('权重文件超出 25GB 安全上限');
              }
              fh ??= await openResumeFile();
              this.throwIfAborted(params.signal);
              await fh.writeFile(chunk);
              const elapsedSec = Math.max(0.05, (this.now() - startedAtMs) / 1_000);
              const speedBps = Math.round(receivedInAttempt / elapsedSec);
              params.onBytesProgress(baseOffset + receivedInAttempt, speedBps);
            }
            // Preserve the same length and binary validation for an empty body.
            fh ??= await openResumeFile();
          } finally {
            await fh?.close().catch(() => {});
            resp.dispose();
          }

          if (expectedSliceBytes !== null && receivedInAttempt !== expectedSliceBytes) {
            if (receivedInAttempt > expectedSliceBytes) {
              await clearResumeState();
              throw new Error(
                `接收字节数（${receivedInAttempt}）超过声明区间长度（${expectedSliceBytes}），已丢弃损坏断点`,
              );
            }
            throw new Error(
              `连接中途断开（已保存断点 ${baseOffset + receivedInAttempt} bytes，准备断点续传）`,
            );
          }

          const finalStat = await stat(resumePath);
          if (
            expectedFullTotalLength !== null &&
            finalStat.size !== expectedFullTotalLength
          ) {
            await clearResumeState();
            throw new Error(
              `落盘总字节数（${finalStat.size}）与远端完整长度（${expectedFullTotalLength}）不匹配，已重置断点`,
            );
          }

          // Strict binary `.safetensors` OR `.gguf` magic/header/bounds verification BEFORE atomic replace!
          let verifiedSizeBytes = 0;
          try {
            if (isAllowedGguf) {
              const ggufMeta = await verifyGgufFile(resumePath);
              verifiedSizeBytes = ggufMeta.sizeBytes;
            } else {
              const stMeta = await verifySafetensorsFile(resumePath);
              verifiedSizeBytes = stMeta.sizeBytes;
            }
          } catch (verifyErr) {
            await clearResumeState();
            throw new BootstrapError(
              'E_BOOTSTRAP_MODEL_VERIFY',
              422,
              verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
            );
          }

          const sha256 = await computeFileSha256(resumePath);
          if (expectedSha256 && sha256.toLowerCase() !== expectedSha256) {
            await clearResumeState();
            throw new BootstrapError(
              'E_BOOTSTRAP_MODEL_VERIFY',
              422,
              `权重 SHA-256 校验不一致：${params.file.filename}`,
            );
          }

          await atomicReplaceFileWithBackup(resumePath, params.destPath);
          await rm(metaPath, { force: true }).catch(() => {});
          await rm(legacyMetaPath, { force: true }).catch(() => {});
          recordCommittedWeightFile({
            absolutePath: params.destPath,
            sha256,
            ownerId: params.file.artifactKey,
            source: 'bootstrap_provisioner',
          });
          return verifiedSizeBytes;
        } catch (err) {
          if (err instanceof BootstrapError && err.code === 'E_BOOTSTRAP_MODEL_VERIFY') {
            throw err;
          }
          lastErr = err;
          if (params.signal.aborted) {
            throw err;
          }
        }
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(`下载模型 ${params.file.filename} 失败`);
  }
}
