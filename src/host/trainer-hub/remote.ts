import { randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { TrainingSessionSnapshot } from '../../shared/index.js';
import { assertSafetensorsFilename, verifySafetensorsFile } from '../lora-hub.js';
import {
  atomicReplaceFileWithBackup,
  DownloadSizeLimitError,
  DownloadTimeoutError,
  OutboundAddressBlockedError,
  performSafeHttpRequest,
  readSafeStreamToBuffer,
  recordCommittedWeightFile,
  resolveRealPathWithinRoot,
  streamDownloadToPartFile,
} from '../network-security.js';
import {
  DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
  TrainerHubError,
  type InternalTrainingSession,
} from './contracts.js';
import { asRecord } from './planning.js';
import { TrainingDataset } from './dataset.js';

/** One lifecycle for remote polling, cancellation and verified artifact promotion. */
export abstract class TrainingRemote extends TrainingDataset {
  protected schedulePoll(sessionId: string): void {
    if (this.disposed) return;
    const existing = this.pollTimers.get(sessionId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.pollTimers.delete(sessionId);
      void this.pollCloudJobOnce(sessionId);
    }, this.pollIntervalMs);
    this.pollTimers.set(sessionId, timer);
  }

  private async pollCloudJobOnce(sessionId: string): Promise<void> {
    if (this.disposed) return;
    const session = this.sessions.get(sessionId);
    if (
      !session ||
      (session.status !== 'training_running' &&
        session.status !== 'cancelling' &&
        !session.jobOutcomeUncertain) ||
      !session.remoteWorkerBaseUrl ||
      (!session.remoteJobId && !session.clientJobKey)
    ) {
      return;
    }

    const pollGeneration = session.lockGeneration;
    let remoteCompleted = false;
    const wasCancelling = session.status === 'cancelling' || session.cancelRequested;

    try {
      const pollUrl = session.remoteJobId
        ? `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/${encodeURIComponent(session.remoteJobId)}`
        : `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/by-key/${encodeURIComponent(session.clientJobKey!)}`;

      const resp = await performSafeHttpRequest({
        url: pollUrl,
        method: 'GET',
        resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
        timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        allowCrossOriginRedirect: false,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy: this.buildOutboundPolicy(),
      });

      // R1-15: If polling by `clientJobKey` returned 404 and the create request already finished,
      // send a by-key cancel tombstone to guarantee late creation cannot start billing!
      if (!session.remoteJobId && session.clientJobKey && resp.status === 404) {
        resp.bodyStream.destroy();
        resp.dispose();
        if (session.jobCreateInFlight) {
          this.schedulePoll(sessionId);
          return;
        }
        if (wasCancelling) {
          await this.cancelByClientJobKey(session);
          return;
        }
        // R1-15 P1: Uncertain failed submit returned 404 on `GET /by-key/:key` -> plant tombstone via
        // `POST /by-key/:key/cancel`, and ONLY clear `jobOutcomeUncertain` / stop polling AFTER Worker
        // affirmatively confirms tombstone/cancellation registration (`status === 'cancelled'`) or terminal state!
        try {
          const cancelResp = await performSafeHttpRequest({
            url: `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/by-key/${encodeURIComponent(session.clientJobKey)}/cancel`,
            method: 'POST',
            resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
            timeoutMs: this.cancelTimeoutMs,
            allowCrossOriginRedirect: false,
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
            policy: this.buildOutboundPolicy(),
          });
          const cancelBuf = await readSafeStreamToBuffer(cancelResp, 512 * 1024, {
            totalTimeoutMs: this.cancelTimeoutMs,
          }).catch(() => Buffer.alloc(0));

          if (this.isDefinitivelyTerminal(session)) {
            return;
          }

          if (cancelResp.status < 200 || cancelResp.status >= 300 || cancelBuf.length === 0) {
            this.schedulePoll(sessionId);
            return;
          }

          const parsedCancel = asRecord(JSON.parse(cancelBuf.toString('utf8')) as unknown);
          if (typeof parsedCancel.remoteJobId === 'string' && parsedCancel.remoteJobId.trim()) {
            session.remoteJobId = parsedCancel.remoteJobId.trim();
          }
          const confirmedStatus =
            typeof parsedCancel.status === 'string' ? parsedCancel.status.trim().toLowerCase() : '';

          if (confirmedStatus === 'cancelled') {
            session.jobOutcomeUncertain = false;
            session.cancelRequested = false;
            if ((session.status as string) === 'cancelling' || wasCancelling) {
              session.status = 'cancelled';
              session.etaSeconds = 0;
              session.errorZh = null;
            }
            this.emitSession(session);
            return;
          }

          if (confirmedStatus === 'failed') {
            session.jobOutcomeUncertain = false;
            session.cancelRequested = false;
            session.status = 'failed';
            this.emitSession(session);
            return;
          }

          if (confirmedStatus === 'completed') {
            await this.recoverCompletedJobFromCancelReceipt(session, parsedCancel);
            return;
          }

          // R1-15 P1: Worker created the job right before `/cancel` arrived and returned `cancelling` / `running`:
          // transition session into `cancelling` (NEVER leave `status === 'failed'`) and keep `jobOutcomeUncertain = true` + polling!
          session.cancelRequested = true;
          session.status = 'cancelling';
          session.jobOutcomeUncertain = true;
          this.emitSession(session);
          this.schedulePoll(sessionId);
          return;
        } catch {
          // Transport/timeout/parse failure on `/by-key/:key/cancel` -> NEVER clear `jobOutcomeUncertain`!
          if (!this.isDefinitivelyTerminal(session)) {
            this.schedulePoll(sessionId);
          }
          return;
        }
      }

      if (resp.status < 200 || resp.status >= 300) {
        resp.bodyStream.destroy();
        resp.dispose();
        throw new Error(`轮询云端训练状态失败 (HTTP ${resp.status})`);
      }
      const rawBuf = await readSafeStreamToBuffer(resp, 2 * 1024 * 1024, {
        totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
      });
      if (session.lockGeneration !== pollGeneration || this.isDefinitivelyTerminal(session)) return;
      const data = asRecord(JSON.parse(rawBuf.toString('utf8')) as unknown);
      if (
        !session.remoteJobId &&
        typeof data.remoteJobId === 'string' &&
        data.remoteJobId.trim()
      ) {
        session.remoteJobId = data.remoteJobId.trim();
      }
      const remoteStatus = data.status;
      if (typeof remoteStatus !== 'string' ||
          !['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled'].includes(remoteStatus)) {
        throw new Error('云端训练状态响应缺少有效的作业状态');
      }
      if (typeof data.progressStep === 'number' && Number.isFinite(data.progressStep)) {
        session.progressStep = data.progressStep;
      }
      if (typeof data.totalSteps === 'number' && Number.isFinite(data.totalSteps)) {
        session.totalSteps = data.totalSteps;
      }
      if (typeof data.currentLoss === 'number' && Number.isFinite(data.currentLoss)) {
        session.currentLoss = data.currentLoss;
      }
      if (typeof data.etaSeconds === 'number' && Number.isFinite(data.etaSeconds)) {
        session.etaSeconds = data.etaSeconds;
      }
      if (Array.isArray(data.logTail)) {
        session.logTail = data.logTail
          .filter((line): line is string => typeof line === 'string')
          .slice(-24);
      }

      if (remoteStatus === 'cancelled') {
        if (session.jobCreateInFlight) {
          this.schedulePoll(sessionId);
          return;
        }
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.errorZh = null;
        session.logTail.push('[trainer-hub] 远端已确认训练任务中止，停止计费。');
        this.emitSession(session);
        return;
      }

      if (remoteStatus === 'failed') {
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'failed';
        session.errorZh =
          typeof data.error === 'string' && data.error.trim()
            ? `云端训练失败：${data.error}`
            : '云端 ai-toolkit 训练任务执行失败。';
        this.emitSession(session);
        return;
      }

      const nowCancelling =
        wasCancelling || session.cancelRequested || session.status === 'cancelling';

      if (remoteStatus === 'completed') {
        remoteCompleted = true;
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        if (nowCancelling) {
          session.errorZh = null;
          session.logTail.push(
            '[trainer-hub] 注意：取消请求与远端完成并发，远端在中止生效前已完成训练，正在校验并回收产物权重。',
          );
        }
        const artifactObj = asRecord(data.artifact);
        await this.downloadVerifyAndInstallArtifact(session, {
          filename: typeof artifactObj.filename === 'string' ? artifactObj.filename : '',
          downloadUrl: typeof artifactObj.downloadUrl === 'string' ? artifactObj.downloadUrl : '',
          expectedSha256:
            typeof artifactObj.sha256 === 'string' ? artifactObj.sha256.trim().toLowerCase() : undefined,
        });
        return;
      }

      // Recovered a live remote job after uncertain create response:
      // transition `failed -> cancelling` when cancelling, or `failed -> training_running` otherwise,
      // BEFORE clearing `jobOutcomeUncertain` so `cancelTraining` can NEVER hit an early `failed` guard!
      if (session.status === 'failed') {
        if (nowCancelling) {
          session.status = 'cancelling';
        } else {
          session.status = 'training_running';
          session.errorZh = null;
          session.logTail.push(
            `[trainer-hub] 已按幂等键（${session.clientJobKey ?? ''}）恢复远端运行态作业跟踪（remoteJobId=${session.remoteJobId ?? 'pending'}）。`,
          );
        }
      }
      session.jobOutcomeUncertain = false;
      session.errorZh = null;

      if (
        nowCancelling &&
        (remoteStatus === 'running' || remoteStatus === 'queued' || remoteStatus === 'cancelling')
      ) {
        session.status = 'cancelling';
        if (remoteStatus === 'cancelling') {
          this.emitSession(session);
          this.schedulePoll(sessionId);
          return;
        }
        if (session.remoteJobId) {
          await this.cancelTraining(session.sessionId).catch(() => {});
          if (!this.isDefinitivelyTerminal(session)) {
            this.schedulePoll(sessionId);
          }
          return;
        }
        if (session.clientJobKey) {
          session.jobOutcomeUncertain = true;
          await this.cancelByClientJobKey(session).catch(() => {});
          if (!this.isDefinitivelyTerminal(session)) {
            this.schedulePoll(sessionId);
          }
          return;
        }
      }

      this.emitSession(session);
      this.schedulePoll(sessionId);
    } catch (err) {
      if (session.lockGeneration !== pollGeneration || this.isDefinitivelyTerminal(session)) return;
      if (!remoteCompleted && (session.remoteJobId !== null || session.clientJobKey !== null || session.jobSubmitEntered)) {
        session.jobOutcomeUncertain = true;
        const msg = err instanceof Error ? err.message : '远端状态轮询异常';
        session.errorZh = `轮询异常（${msg}），正在按原作业身份重试。`;
        session.logTail = [...session.logTail, `[WARN] ${session.errorZh}`].slice(-24);
        this.emitSession(session);
        this.schedulePoll(sessionId);
        return;
      }
      session.status = 'failed';
      session.errorZh =
        err instanceof Error ? err.message : '云端训练进度轮询中断';
      session.logTail.push(`[ERROR] ${session.errorZh}`);
      this.emitSession(session);
    }
  }

  /**
   * Downloads trained artifact from cloud worker or third-party object storage with:
   * - Per-hop origin-scoped credential isolation (R1-01: third-party storage NEVER receives cloudTrainerApiKey!)
   * - Outbound SSRF/IP isolation across direct & redirects (R1-03)
   * - Streaming write to exclusive per-session random `.part` with byte cap & total/idle timeouts (R1-16, R1-17)
   * - Same-stream SHA-256 + strict shared `verifySafetensorsFile` (R1-17, R1-20)
   * - Serialized `.bak` transactional commit with rollback on failure (R1-17, R1-18)
   */
  private async downloadVerifyAndInstallArtifact(
    session: InternalTrainingSession,
    remoteArtifact: {
      readonly filename: string;
      readonly downloadUrl: string;
      readonly expectedSha256?: string;
    },
  ): Promise<void> {
    let partPath: string | null = null;
    try {
      session.status = 'downloading_artifact';
      session.logTail.push(`[trainer-hub] 云端训练完成，开始流式拉取产物并执行 .safetensors 安全校验…`);
      this.emitSession(session);

      // 1. Strict `.safetensors` extension & filename whitelist (rejects .ckpt/.pt/.pickle/traversal)
      let safeFilename: string;
      try {
        safeFilename = assertSafetensorsFilename(
          remoteArtifact.filename || `${session.loraSlug}.safetensors`,
          '云端训练产物文件名',
        );
      } catch (err) {
        throw new TrainerHubError(
          'UNSUPPORTED_ARTIFACT_FORMAT',
          err instanceof Error ? err.message : '仅允许落盘 .safetensors 格式训练产物',
          422,
        );
      }

      if (!remoteArtifact.downloadUrl) {
        throw new TrainerHubError('ARTIFACT_NOT_READY', '云端未提供训练产物下载链接。', 502);
      }

      const sharedDir = await this.resolveSharedDir();
      const lorasBaseDir = path.resolve(sharedDir, 'models', 'loras');
      const targetArchDir = path.resolve(lorasBaseDir, session.baseArch);
      const safeFinalPath = path.resolve(targetArchDir, safeFilename);
      const relCheck = path.relative(targetArchDir, safeFinalPath);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw new TrainerHubError('PATH_TRAVERSAL', '检测到非法产物落盘路径，已拒绝写入。', 403);
      }

      await mkdir(targetArchDir, { recursive: true });
      await resolveRealPathWithinRoot(lorasBaseDir, targetArchDir, {
        requireFile: false,
        allowRootDir: true,
      });

      // R1-01, R1-03 & R1-16: Single shared absolute deadline spanning DNS, connect, redirects & streaming!
      const downloadDeadlineMs = Date.now() + this.downloadTimeoutMs;
      let resp;
      try {
        resp = await performSafeHttpRequest({
          url: remoteArtifact.downloadUrl,
          method: 'GET',
          resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
          timeoutMs: this.downloadTimeoutMs,
          deadlineMs: downloadDeadlineMs,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          policy: this.buildOutboundPolicy(),
        });
      } catch (err) {
        if (err instanceof OutboundAddressBlockedError) {
          throw new TrainerHubError('OUTBOUND_BLOCKED', err.message, 403);
        }
        if (err instanceof DownloadTimeoutError) {
          throw new TrainerHubError('CLOUD_ENDPOINT_UNAVAILABLE', err.message, 504);
        }
        throw err;
      }

      if (resp.status < 200 || resp.status >= 300) {
        resp.bodyStream.destroy();
        resp.dispose();
        throw new TrainerHubError(
          'CLOUD_ENDPOINT_UNAVAILABLE',
          `下载训练产物失败 (HTTP ${resp.status})`,
          502,
        );
      }

      // R1-16 & R1-17: Exclusive per-session random `.part` file + streaming byte limit + same-stream SHA-256!
      const safeSessionTag = session.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
      partPath = `${safeFinalPath}.part.${safeSessionTag}.${randomBytes(8).toString('hex')}`;

      let streamed: { readonly receivedBytes: number; readonly sha256: string };
      try {
        streamed = await streamDownloadToPartFile({
          response: resp,
          partPath,
          maxBytes: this.maxArtifactBytes,
          totalTimeoutMs: this.downloadTimeoutMs,
          deadlineMs: downloadDeadlineMs,
          idleReadTimeoutMs: this.readTimeoutMs,
        });
      } catch (err) {
        if (err instanceof DownloadSizeLimitError) {
          throw new TrainerHubError('ARTIFACT_SIZE_LIMIT', err.message, 413);
        }
        if (err instanceof DownloadTimeoutError) {
          throw new TrainerHubError('CLOUD_ENDPOINT_UNAVAILABLE', err.message, 504);
        }
        throw err;
      }

      // 2. Binary `.safetensors` header structure & same-stream SHA-256 verification (R1-17, R1-20)
      session.status = 'verifying_safetensors';
      session.logTail.push(`[trainer-hub] 正在校验 .safetensors 二进制张量头与同流 SHA-256 完整性…`);
      this.emitSession(session);

      let verified: { readonly headerBytes: number; readonly tensorCount: number; readonly sizeBytes: number };
      try {
        verified = await verifySafetensorsFile(partPath);
      } catch (err) {
        throw new TrainerHubError(
          'INVALID_SAFETENSORS_BINARY',
          err instanceof Error ? err.message : '训练产物不是合法的 .safetensors 二进制文件',
          422,
        );
      }

      const actualSha256 = streamed.sha256;
      if (remoteArtifact.expectedSha256 && remoteArtifact.expectedSha256 !== actualSha256) {
        throw new TrainerHubError(
          'CHECKSUM_MISMATCH',
          `训练产物 SHA-256 校验失败（期望 ${remoteArtifact.expectedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…），已清理临时文件。`,
          422,
        );
      }

      // 3. R1-17 & R1-18: Per-path serialized transactional `.bak` replace + atomic superseded marking
      // inside the SAME commit critical section so an overwritten older session can NEVER mount wrong weights!
      const relativeLoraPath = `${session.baseArch}/${safeFilename}`;
      const installedAt = new Date(this.now()).toISOString();
      const normPathKey = this.normalizeArtifactPathKey(safeFinalPath);

      await atomicReplaceFileWithBackup(partPath, safeFinalPath, {
        ...(this.fileOps ?? {}),
        onCommitted: async () => {
          if (this.fileOps?.onCommitted) {
            await this.fileOps.onCommitted();
          }
          this.installedSha256ByPath.set(normPathKey, {
            sessionId: session.sessionId,
            sha256: actualSha256,
          });
          session.artifact = {
            filename: safeFilename,
            relativeLoraPath,
            absolutePath: safeFinalPath,
            sizeBytes: verified.sizeBytes,
            sha256: actualSha256,
            verifiedHeader: true,
            installedAt,
            triggerWord: session.triggerWord,
            baseArch: session.baseArch,
            verificationCanvasBuilt: false,
            superseded: false,
          };
          // R1-17 P1: Broadcast to the process-wide shared weight registry (informing all TrainerHub/QueueScheduler instances!)
          recordCommittedWeightFile({
            absolutePath: safeFinalPath,
            sha256: actualSha256,
            ownerId: session.sessionId,
            source: 'trainer_hub',
            committedAt: installedAt,
          });

          // Mark every other session that previously claimed this exact disk path as `superseded`!
          for (const other of this.sessions.values()) {
            if (other.sessionId === session.sessionId || !other.artifact) continue;
            if (this.normalizeArtifactPathKey(other.artifact.absolutePath) !== normPathKey) continue;
            if (other.artifact.sha256 === actualSha256 && !other.artifact.superseded) continue;
            other.artifact = {
              ...other.artifact,
              superseded: true,
              supersededBySessionId: session.sessionId,
              supersededAt: installedAt,
            };
            other.logTail.push(
              `[WARN] 同名权重路径 ${relativeLoraPath} 已被新会话（${session.sessionId}，sha256=${actualSha256.slice(0, 12)}…）替换，本会话旧摘要产物已标记为 superseded，禁止错挂验收画布。`,
            );
            this.emitSession(other);
          }
        },
      });
      partPath = null;

      // Refresh local ComfyUI-Shared model index if client available
      if (this.comfyClient) {
        await this.comfyClient
          .discoverModels(sharedDir, { queryObjectInfo: this.isBackendWarm?.() === true })
          .catch(() => {});
      }

      session.jobOutcomeUncertain = false;
      session.cancelRequested = false;
      session.status = 'completed';
      session.etaSeconds = 0;
      session.errorZh = null;
      session.progressStep = session.totalSteps;
      session.logTail.push(
        `[trainer-hub] ✓ .safetensors 校验通过（${verified.tensorCount} 个张量，sha256=${actualSha256.slice(0, 12)}…），已原子落盘 ComfyUI-Shared/models/loras/${relativeLoraPath}`,
      );
      this.emitSession(session);
    } catch (err) {
      if (partPath) {
        await rm(partPath, { force: true }).catch(() => {});
      }
      session.jobOutcomeUncertain = false;
      session.cancelRequested = false;
      session.status = 'failed';
      session.errorZh =
        err instanceof Error ? err.message : '训练产物校验与落盘失败';
      session.logTail.push(`[ERROR] ${session.errorZh}`);
      this.emitSession(session);
    }
  }

  /**
   * R1-15 helper: Cancels or plants a cancellation tombstone via idempotent `clientJobKey`
   * when cancellation occurs during or after `POST /ai-toolkit/jobs` before `remoteJobId` is known.
   */
  private async cancelByClientJobKey(
    session: InternalTrainingSession,
  ): Promise<TrainingSessionSnapshot> {
    if (!session.clientJobKey || !session.remoteWorkerBaseUrl) {
      return this.buildSnapshot(session);
    }
    session.status = 'cancelling';
    session.logTail.push(
      `[trainer-hub] 正在按幂等键（${session.clientJobKey}）向远端确认中止状态…`,
    );
    this.emitSession(session);

    try {
      const resp = await performSafeHttpRequest({
        url: `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/by-key/${encodeURIComponent(session.clientJobKey)}/cancel`,
        method: 'POST',
        resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
        timeoutMs: this.cancelTimeoutMs,
        allowCrossOriginRedirect: false,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy: this.buildOutboundPolicy(),
      });
      const bodyBuf = await readSafeStreamToBuffer(resp, 512 * 1024, {
        totalTimeoutMs: this.cancelTimeoutMs,
      }).catch(() => Buffer.alloc(0));

      if (this.isDefinitivelyTerminal(session)) {
        return this.buildSnapshot(session);
      }

      if (resp.status < 200 || resp.status >= 300) {
        const detail = bodyBuf.toString('utf8').slice(0, 140);
        session.status = 'cancelling';
        session.errorZh = `按幂等键取消远端任务失败（HTTP ${resp.status}${detail ? `: ${detail}` : ''}），远端 GPU 可能仍在运行计费！系统将继续轮询确认远端终态。`;
        session.logTail.push(`[WARN] ${session.errorZh}`);
        this.schedulePoll(session.sessionId);
        return this.emitSession(session);
      }

      let remoteStatus = 'cancelling';
      let parsedByKeyCancel: Record<string, unknown> = {};
      if (bodyBuf.length > 0) {
        try {
          parsedByKeyCancel = asRecord(JSON.parse(bodyBuf.toString('utf8')) as unknown);
          if (
            typeof parsedByKeyCancel.remoteJobId === 'string' &&
            parsedByKeyCancel.remoteJobId.trim()
          ) {
            session.remoteJobId = parsedByKeyCancel.remoteJobId.trim();
          }
          if (typeof parsedByKeyCancel.status === 'string' && parsedByKeyCancel.status.trim()) {
            remoteStatus = parsedByKeyCancel.status.trim().toLowerCase();
          }
        } catch {
          // treat non-JSON as pending confirmation
        }
      }

      if (remoteStatus === 'cancelled' && !session.jobCreateInFlight) {
        const timer = this.pollTimers.get(session.sessionId);
        if (timer) {
          clearTimeout(timer);
          this.pollTimers.delete(session.sessionId);
        }
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.errorZh = null;
        session.logTail.push('[trainer-hub] 远端已按幂等键确认中止训练任务。');
        return this.emitSession(session);
      }

      if (remoteStatus === 'completed') {
        await this.recoverCompletedJobFromCancelReceipt(session, parsedByKeyCancel);
        return this.buildSnapshot(session);
      }

      if (remoteStatus === 'failed') {
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'failed';
        session.errorZh = '远端任务已处于失败终态。';
        return this.emitSession(session);
      }

      session.status = 'cancelling';
      this.schedulePoll(session.sessionId);
      return this.emitSession(session);
    } catch (err) {
      if (this.isDefinitivelyTerminal(session)) {
        return this.buildSnapshot(session);
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      session.status = 'cancelling';
      session.errorZh = `按幂等键查询/取消远端任务超时或失败（${errMsg}），远端 GPU 可能仍在计费！系统将继续轮询直至远端确认终态。`;
      session.logTail.push(`[WARN] ${session.errorZh}`);
      this.schedulePoll(session.sessionId);
      return this.emitSession(session);
    }
  }

  /**
   * R1-15 P1: Recovers & installs the trained `.safetensors` artifact when `POST .../cancel` reports
   * `status === 'completed'` (cancel raced with remote completion), NEVER clearing `jobOutcomeUncertain`
   * while `session.status === 'failed'` before the completed record & artifact are actually retrieved!
   */
  private async recoverCompletedJobFromCancelReceipt(
    session: InternalTrainingSession,
    parsedCancel: Record<string, unknown>,
  ): Promise<void> {
    session.errorZh = null;
    session.logTail.push(
      '[trainer-hub] 远端报告任务已在取消到达前完成，正在拉取并校验最终训练产物…',
    );
    const inlineArtifact = asRecord(parsedCancel.artifact);
    const inlineDownloadUrl =
      typeof inlineArtifact.downloadUrl === 'string' ? inlineArtifact.downloadUrl.trim() : '';
    if (inlineDownloadUrl) {
      session.jobOutcomeUncertain = false;
      session.cancelRequested = false;
      await this.downloadVerifyAndInstallArtifact(session, {
        filename: typeof inlineArtifact.filename === 'string' ? inlineArtifact.filename : '',
        downloadUrl: inlineDownloadUrl,
        expectedSha256:
          typeof inlineArtifact.sha256 === 'string'
            ? inlineArtifact.sha256.trim().toLowerCase()
            : undefined,
      });
      return;
    }

    // Keep session in a pollable state (`training_running` / `cancelling` + `jobOutcomeUncertain = true`)
    // until `GET /jobs/:id` or `GET /by-key/:key` fetches the completed record and installs the artifact!
    session.jobOutcomeUncertain = true;
    session.status = session.cancelRequested ? 'cancelling' : 'training_running';
    this.emitSession(session);

    if (session.remoteJobId) {
      await this.pollCloudJobOnce(session.sessionId);
      return;
    }

    if (session.clientJobKey && session.remoteWorkerBaseUrl) {
      try {
        const getResp = await performSafeHttpRequest({
          url: `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/by-key/${encodeURIComponent(session.clientJobKey)}`,
          method: 'GET',
          resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
          timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
          allowCrossOriginRedirect: false,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          policy: this.buildOutboundPolicy(),
        });
        if (getResp.status >= 200 && getResp.status < 300) {
          const buf = await readSafeStreamToBuffer(getResp, 2 * 1024 * 1024, {
            totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
          });
          const rec = asRecord(JSON.parse(buf.toString('utf8')) as unknown);
          if (typeof rec.remoteJobId === 'string' && rec.remoteJobId.trim()) {
            session.remoteJobId = rec.remoteJobId.trim();
          }
          const recArtifact = asRecord(rec.artifact);
          const recDownloadUrl =
            typeof recArtifact.downloadUrl === 'string' ? recArtifact.downloadUrl.trim() : '';
          if (recDownloadUrl) {
            session.jobOutcomeUncertain = false;
            session.cancelRequested = false;
            await this.downloadVerifyAndInstallArtifact(session, {
              filename: typeof recArtifact.filename === 'string' ? recArtifact.filename : '',
              downloadUrl: recDownloadUrl,
              expectedSha256:
                typeof recArtifact.sha256 === 'string'
                  ? recArtifact.sha256.trim().toLowerCase()
                  : undefined,
            });
            return;
          }
        } else {
          getResp.bodyStream.destroy();
          getResp.dispose();
        }
      } catch {
        // Fall through to scheduled poll while preserving `jobOutcomeUncertain = true`
      }
    }

    if (!this.isDefinitivelyTerminal(session)) {
      this.schedulePoll(session.sessionId);
    }
  }

  /**
   * R1-15: Honest remote cancellation — NEVER fakes `cancelled` on HTTP 500/timeout/network failure
   * OR while `POST /ai-toolkit/jobs` creation is in flight/ambiguous (`jobOutcomeUncertain`).
   */
  async cancelTraining(sessionId?: string): Promise<TrainingSessionSnapshot> {
    const session = this.ensureSession(sessionId);

    // R1-15 P1: ONLY treat `failed` as terminal when BOTH `jobOutcomeUncertain === false` AND `!session.cancelRequested`!
    if (this.isDefinitivelyTerminal(session)) {
      return this.buildSnapshot(session);
    }

    session.cancelRequested = true;

    // Uploading dataset BEFORE entering job creation -> safe to abort upload locally
    if (session.status === 'uploading_dataset' && !session.jobSubmitEntered && !session.remoteJobId) {
      session.status = 'cancelling';
      session.activeUploadAbort?.abort(new Error('用户取消上传'));
      session.logTail.push('[trainer-hub] 已发送中断上传信号，等待上传协程退出…');
      return this.emitSession(session);
    }

    // R1-15: Entered `POST /ai-toolkit/jobs` creation phase (or uncertain create response) before `remoteJobId` returned!
    if (
      (session.jobSubmitEntered || session.jobOutcomeUncertain) &&
      !session.remoteJobId &&
      session.clientJobKey &&
      session.remoteWorkerBaseUrl
    ) {
      return await this.cancelByClientJobKey(session);
    }

    // Not yet submitted to any remote worker (draft/grid/awaiting_manual_approval) -> safe local cancel
    if (!session.remoteJobId || !session.remoteWorkerBaseUrl) {
      const timer = this.pollTimers.get(session.sessionId);
      if (timer) {
        clearTimeout(timer);
        this.pollTimers.delete(session.sessionId);
      }
      session.jobOutcomeUncertain = false;
      session.cancelRequested = false;
      session.status = 'cancelled';
      session.etaSeconds = 0;
      session.errorZh = null;
      session.logTail.push('[trainer-hub] 已取消本地炼丹草稿会话（未启动远端任务）。');
      return this.emitSession(session);
    }

    // Remote job exists -> enter `cancelling` while KEEPING poll loop alive until remote confirms terminal state!
    session.status = 'cancelling';
    session.logTail.push(
      `[trainer-hub] 正在向远端 Worker 发送中止请求（remoteJobId=${session.remoteJobId}），等待远端确认终态…`,
    );
    this.emitSession(session);

    try {
      const resp = await performSafeHttpRequest({
        url: `${session.remoteWorkerBaseUrl}/ai-toolkit/jobs/${encodeURIComponent(session.remoteJobId)}/cancel`,
        method: 'POST',
        resolveHeaders: (hopUrl) => this.buildSafeHeadersForHop(hopUrl),
        timeoutMs: this.cancelTimeoutMs,
        allowCrossOriginRedirect: false,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy: this.buildOutboundPolicy(),
      });

      const bodyBuf = await readSafeStreamToBuffer(resp, 512 * 1024, {
        totalTimeoutMs: this.cancelTimeoutMs,
      }).catch(() => Buffer.alloc(0));

      // Check if concurrent poll already settled the session to a real terminal state
      if (this.isDefinitivelyTerminal(session)) {
        return this.buildSnapshot(session);
      }

      if (resp.status < 200 || resp.status >= 300) {
        const detail = bodyBuf.toString('utf8').slice(0, 140);
        session.status = 'cancelling';
        session.errorZh = `远端取消请求失败（HTTP ${resp.status}${detail ? `: ${detail}` : ''}），远端 GPU 任务可能仍在运行计费！系统将继续轮询直至远端确认终态，请重试中止或检查云端控制台。`;
        session.logTail.push(`[WARN] ${session.errorZh}`);
        this.schedulePoll(session.sessionId);
        return this.emitSession(session);
      }

      let remoteStatus = 'cancelling';
      let parsedDirectCancel: Record<string, unknown> = {};
      if (bodyBuf.length > 0) {
        try {
          parsedDirectCancel = asRecord(JSON.parse(bodyBuf.toString('utf8')) as unknown);
          if (typeof parsedDirectCancel.status === 'string' && parsedDirectCancel.status.trim()) {
            remoteStatus = parsedDirectCancel.status.trim().toLowerCase();
          }
        } catch {
          // treat non-JSON 2xx as async cancelling pending poll confirmation
        }
      }

      if (remoteStatus === 'cancelled') {
        const timer = this.pollTimers.get(session.sessionId);
        if (timer) {
          clearTimeout(timer);
          this.pollTimers.delete(session.sessionId);
        }
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.errorZh = null;
        session.logTail.push('[trainer-hub] 远端已确认中止训练任务。');
        return this.emitSession(session);
      }

      if (remoteStatus === 'completed') {
        await this.recoverCompletedJobFromCancelReceipt(session, parsedDirectCancel);
        return this.buildSnapshot(session);
      }

      if (remoteStatus === 'failed') {
        const timer = this.pollTimers.get(session.sessionId);
        if (timer) {
          clearTimeout(timer);
          this.pollTimers.delete(session.sessionId);
        }
        session.jobOutcomeUncertain = false;
        session.cancelRequested = false;
        session.status = 'failed';
        session.errorZh = '远端任务已处于失败终态。';
        return this.emitSession(session);
      }

      // Async cancellation accepted (`cancelling` / `running`) -> keep polling until confirmed
      session.status = 'cancelling';
      session.errorZh = null;
      session.logTail.push('[trainer-hub] 远端已受理取消信号，持续轮询直至确认停止计费…');
      this.schedulePoll(session.sessionId);
      return this.emitSession(session);
    } catch (err) {
      if (this.isDefinitivelyTerminal(session)) {
        return this.buildSnapshot(session);
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      session.status = 'cancelling';
      session.errorZh = `远端取消请求超时或网络失败（${errMsg}），远端 GPU 可能仍在运行计费！系统将继续轮询直至远端确认终态，请重试中止或检查云端控制台。`;
      session.logTail.push(`[WARN] ${session.errorZh}`);
      this.schedulePoll(session.sessionId);
      return this.emitSession(session);
    }
  }
}
