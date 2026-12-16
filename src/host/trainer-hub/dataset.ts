import { readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TrainingDatasetSourceKind, TrainingSessionSnapshot } from '../../shared/index.js';
import {
  OutboundAddressBlockedError,
  PathBoundaryViolationError,
  performSafeHttpRequest,
  readFileWithinRealRoot,
  readSafeStreamToBuffer,
  resolveRealPathWithinRoot,
  sniffSafeRasterImage,
} from '../network-security.js';
import {
  DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
  MAX_LOCAL_DROP_IMAGE_BYTES,
  MAX_SESSION_DATASET_IMAGES,
  TrainerHubError,
  type DatasetImportRequest,
  type DatasetCurateRequest,
  type InternalDatasetImage,
  type InternalTrainingSession,
} from './contracts.js';
import {
  asRecord,
  normalizeCaptionForArch,
  formatAspectRatioLabel,
  buildCropPreviewHint,
  parseImageDimensions,
} from './planning.js';
import { TrainingSessions } from './sessions.js';

const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

/** Bounded staging and curation obey the session's review and I/O locks. */
export abstract class TrainingDataset extends TrainingSessions {
  private async persistStagedImage(params: {
    readonly session: InternalTrainingSession;
    readonly buffer: Buffer;
    readonly originalFilename: string;
    readonly source: TrainingDatasetSourceKind;
    readonly sourceLabelZh: string;
    readonly caption: string;
    readonly reportedWidth?: number;
    readonly reportedHeight?: number;
    readonly qualityScore?: number;
  }): Promise<InternalDatasetImage> {
    if (params.buffer.length === 0 || params.buffer.length > MAX_LOCAL_DROP_IMAGE_BYTES) {
      throw new TrainerHubError(
        'INVALID_INPUT',
        `图片「${params.originalFilename}」体积无效或超过 16MB 限制。`,
        400,
      );
    }

    const parsed = parseImageDimensions(params.buffer);
    if (!parsed) {
      throw new TrainerHubError(
        'INVALID_INPUT',
        `文件「${params.originalFilename}」不是有效的 PNG / JPEG / WebP 图片。`,
        400,
      );
    }

    const stagingDir = await this.resolveDatasetStagingDir(params.session.sessionId);
    this.imageSeq += 1;
    const seqNum = this.imageSeq;
    params.session.nextImageOrdinal += 1;
    const imageOrdinal = params.session.nextImageOrdinal;
    const imageId = `img_${this.now().toString(36)}_${seqNum}`;
    const safeStem =
      path
        .basename(params.originalFilename, path.extname(params.originalFilename))
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 40) || imageId;
    // R1-12 P1: Use monotonic per-session `imageOrdinal` (`01_`, `02_`, ...) instead of un-updated
    // `session.images.length` so duplicate filenames within the same import batch NEVER collide on disk!
    const filename = `${String(imageOrdinal).padStart(2, '0')}_${safeStem}${parsed.ext}`;
    const diskPath = path.join(stagingDir, filename);
    const captionPath = path.join(stagingDir, `${path.basename(filename, parsed.ext)}.txt`);

    const normalizedCaption = normalizeCaptionForArch(
      params.caption,
      params.session.baseArch,
      params.session.triggerWord,
      true,
    );
    await writeFile(diskPath, params.buffer);
    await writeFile(captionPath, normalizedCaption, 'utf8');

    const width = params.reportedWidth && params.reportedWidth > 0 ? params.reportedWidth : parsed.width;
    const height =
      params.reportedHeight && params.reportedHeight > 0 ? params.reportedHeight : parsed.height;
    const minSide = Math.min(width, height);
    const qualityWarningZh =
      minSide < 512
        ? `分辨率偏低 (${width}×${height})，建议优先使用 >= 768px 清晰图或人工剔除`
        : undefined;
    const qualityScore =
      params.qualityScore ??
      (minSide >= 1024 ? 94 : minSide >= 768 ? 86 : minSide >= 512 ? 74 : 52);

    return {
      imageId,
      filename,
      source: params.source,
      sourceLabelZh: params.sourceLabelZh,
      width,
      height,
      sizeBytes: params.buffer.length,
      aspectLabel: formatAspectRatioLabel(width, height),
      cropPreviewHintZh: buildCropPreviewHint(width, height, params.session.baseArch),
      included: true,
      caption: normalizedCaption,
      captionVerified: false,
      qualityScore,
      ...(qualityWarningZh ? { qualityWarningZh } : {}),
      previewUrl: `comfy-scratch/api/training/image?sessionId=${encodeURIComponent(params.session.sessionId)}&imageId=${encodeURIComponent(imageId)}`,
      diskPath,
      mimeType: parsed.mime,
      captionRevision: 0,
    };
  }

  private async withImageIoLock<T>(
    sessionId: string,
    imageId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${sessionId}:${imageId}`;
    const prev = this.imageIoLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.imageIoLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.imageIoLocks.get(key) === chained) {
        this.imageIoLocks.delete(key);
      }
    }
  }

  /**
   * Multi-source dataset ingestion:
   * - `local_drop`: dragged/selected browser image files (data URL / base64)
   * - `local_folder`: scans local directory for PNG/JPG/WebP + optional `.txt` sidecar captions
   * - `ai_web_ref`: fetches AI-assisted web reference images from configured worker/twin
   * - `local_synth_multiview`: synthesizes complementary multi-angle reference images
   */
  async importDatasetImages(request: DatasetImportRequest): Promise<{
    readonly session: TrainingSessionSnapshot;
    readonly addedCount: number;
  }> {
    const session = this.ensureSession(request.sessionId);
    if (this.isSessionBusyOrUncertain(session)) {
      throw new TrainerHubError(
        'TRAINING_ALREADY_RUNNING',
        '训练运行中或远端终态尚待确认，不可修改图集，请等待终态确认或取消任务。',
        409,
      );
    }

    const remainingCapacity = Math.max(0, MAX_SESSION_DATASET_IMAGES - session.images.length);
    if (remainingCapacity === 0) {
      throw new TrainerHubError(
        'INVALID_INPUT',
        `单次会话图集已达上限（${MAX_SESSION_DATASET_IMAGES} 张），请先剔除多余图片。`,
        400,
      );
    }

    // R1-12: Bind session lock generation before any await so an in-flight async import
    // can NEVER mutate `session.images` or overwrite `session.status` back to `draft_curation`
    // after `approveAndStartTraining` has synchronously locked the session!
    const entryLockGen = session.lockGeneration;
    const newlyStaged: InternalDatasetImage[] = [];

    const cleanupStagedOrThrowIfLocked = async (): Promise<void> => {
      if (session.lockGeneration !== entryLockGen || this.isSessionBusyOrUncertain(session)) {
        for (const item of newlyStaged) {
          await rm(item.diskPath, { force: true }).catch(() => {});
          const txtPath = path.join(
            path.dirname(item.diskPath),
            `${path.basename(item.diskPath, path.extname(item.diskPath))}.txt`,
          );
          await rm(txtPath, { force: true }).catch(() => {});
        }
        throw new TrainerHubError(
          'TRAINING_ALREADY_RUNNING',
          '训练已获批锁定或正在运行中，过期的异步图集导入已自动拒绝以保护冻结图集。',
          409,
        );
      }
    };

    try {
      if (request.mode === 'local_drop') {
        const files = Array.isArray(request.files) ? request.files : [];
        if (files.length === 0) {
          throw new TrainerHubError('INVALID_INPUT', '请至少拖入或选择 1 张本地图片。', 400);
        }
        for (const file of files.slice(0, remainingCapacity)) {
          await cleanupStagedOrThrowIfLocked();
          const rawB64 = file.base64
            ? file.base64
            : typeof file.dataUrl === 'string' && file.dataUrl.includes(',')
              ? file.dataUrl.slice(file.dataUrl.indexOf(',') + 1)
              : '';
          if (!rawB64) {
            throw new TrainerHubError(
              'INVALID_INPUT',
              `图片「${file.filename}」缺少有效的二进制内容。`,
              400,
            );
          }
          const buffer = Buffer.from(rawB64, 'base64');
          const starterCaption =
            typeof file.caption === 'string' && file.caption.trim()
              ? file.caption
              : session.baseArch !== 'illustrious'
                ? `${session.triggerWord}, high-detail natural reference photograph, clean lighting`
                : `${session.triggerWord}, masterpiece, best quality, detailed subject`;
          const staged = await this.persistStagedImage({
            session,
            buffer,
            originalFilename: file.filename || 'local_drop.png',
            source: 'local_drop',
            sourceLabelZh: '本地拖入',
            caption: starterCaption,
          });
          newlyStaged.push(staged);
        }
      } else if (request.mode === 'local_folder') {
        const folderPath = typeof request.folderPath === 'string' ? request.folderPath.trim() : '';
        if (!folderPath) {
          throw new TrainerHubError('INVALID_INPUT', '请提供本地图集文件夹路径。', 400);
        }
        const resolvedFolder = path.resolve(folderPath);
        const folderStat = await stat(resolvedFolder).catch(() => null);
        if (!folderStat || !folderStat.isDirectory()) {
          throw new TrainerHubError('INVALID_INPUT', `本地图集目录不存在：${folderPath}`, 404);
        }
        const entries = (await readdir(resolvedFolder, { withFileTypes: true }))
          .filter(
            (entry) =>
              entry.isFile() &&
              ALLOWED_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()),
          )
          .sort((a, b) => a.name.localeCompare(b.name));

        if (entries.length === 0) {
          throw new TrainerHubError(
            'DATASET_EMPTY',
            `目录「${folderPath}」内未找到 PNG / JPG / WebP 图片。`,
            422,
          );
        }

        for (const entry of entries.slice(0, remainingCapacity)) {
          await cleanupStagedOrThrowIfLocked();
          const fullImagePath = path.join(resolvedFolder, entry.name);
          // R1-05: Enforce canonical realpath boundary inside the imported folder (blocks symlink/junction escape)
          let readImg;
          try {
            readImg = await readFileWithinRealRoot(resolvedFolder, fullImagePath);
          } catch (err) {
            if (err instanceof PathBoundaryViolationError) {
              throw new TrainerHubError('PATH_TRAVERSAL', err.message, 403);
            }
            throw err;
          }
          if (!readImg) continue;
          const buffer = readImg.bytes;
          const stem = path.basename(entry.name, path.extname(entry.name));
          const sidecarPath = path.join(resolvedFolder, `${stem}.txt`);
          const sidecarRead = await readFileWithinRealRoot(resolvedFolder, sidecarPath).catch(
            () => null,
          );
          const sidecarCaption = sidecarRead ? sidecarRead.bytes.toString('utf8') : '';
          const starterCaption = sidecarCaption.trim()
            ? sidecarCaption
            : session.baseArch !== 'illustrious'
              ? `${session.triggerWord}, local curated dataset frame ${stem}, crisp natural detail`
              : `${session.triggerWord}, masterpiece, best quality, ${stem.replace(/_/g, ' ')}`;
          const staged = await this.persistStagedImage({
            session,
            buffer,
            originalFilename: entry.name,
            source: 'local_folder',
            sourceLabelZh: '本地文件夹',
            caption: starterCaption,
          });
          newlyStaged.push(staged);
        }
      } else {
        // ai_web_ref | local_synth_multiview via configured worker or isolated TrainerCloudSimulator
        const endpoint = await this.resolveCloudEndpoint(session);
        await cleanupStagedOrThrowIfLocked();
        const requestedCount =
          typeof request.count === 'number' && Number.isFinite(request.count)
            ? Math.max(1, Math.min(remainingCapacity, Math.trunc(request.count)))
            : Math.min(remainingCapacity, request.mode === 'local_synth_multiview' ? 8 : 12);

        session.collectCounter += 1;
        let resp;
        try {
          resp = await performSafeHttpRequest({
            url: `${endpoint}/ai-toolkit/datasets/collect`,
            method: 'POST',
            resolveHeaders: (hopUrl) =>
              this.buildSafeHeadersForHop(hopUrl, { 'content-type': 'application/json' }),
            body: JSON.stringify({
              source: request.mode,
              baseArch: session.baseArch,
              triggerWord: session.triggerWord,
              query: request.query?.trim() || session.triggerWord,
              count: requestedCount,
              seedOffset: session.collectCounter,
            }),
            timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
            allowCrossOriginBodyRedirect: false,
            allowCrossOriginRedirect: false,
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
            policy: this.buildOutboundPolicy(),
          });
        } catch (err) {
          if (err instanceof OutboundAddressBlockedError) {
            throw new TrainerHubError('OUTBOUND_BLOCKED', err.message, 403);
          }
          throw new TrainerHubError(
            'CLOUD_ENDPOINT_UNAVAILABLE',
            err instanceof Error ? err.message : '图集采集服务连接失败',
            502,
          );
        }
        if (resp.status < 200 || resp.status >= 300) {
          resp.bodyStream.destroy();
          resp.dispose();
          throw new TrainerHubError(
            'CLOUD_ENDPOINT_UNAVAILABLE',
            `图集采集服务响应异常 (HTTP ${resp.status})`,
            502,
          );
        }
        const rawBuf = await readSafeStreamToBuffer(resp, 32 * 1024 * 1024, {
          totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        });
        await cleanupStagedOrThrowIfLocked();

        const data = asRecord(JSON.parse(rawBuf.toString('utf8')) as unknown);
        const items = Array.isArray(data.items) ? data.items : [];
        const sourceLabelZh =
          request.mode === 'local_synth_multiview' ? '多角度合成' : 'AI 联网参考';

        for (const rawItem of items.slice(0, remainingCapacity)) {
          await cleanupStagedOrThrowIfLocked();
          const item = asRecord(rawItem);
          const pngBase64 = typeof item.pngBase64 === 'string' ? item.pngBase64 : '';
          if (!pngBase64) continue;
          const buffer = Buffer.from(pngBase64, 'base64');
          const staged = await this.persistStagedImage({
            session,
            buffer,
            originalFilename:
              typeof item.filename === 'string' ? item.filename : `${request.mode}.png`,
            source: request.mode,
            sourceLabelZh,
            caption: typeof item.caption === 'string' ? item.caption : session.triggerWord,
            ...(typeof item.width === 'number' ? { reportedWidth: item.width } : {}),
            ...(typeof item.height === 'number' ? { reportedHeight: item.height } : {}),
            ...(typeof item.qualityScore === 'number' ? { qualityScore: item.qualityScore } : {}),
          });
          newlyStaged.push(staged);
        }
      }

      const removeStagedFilesWithCaptions = async (items: readonly InternalDatasetImage[]) => {
        for (const item of items) {
          await rm(item.diskPath, { force: true }).catch(() => {});
          const txtPath = path.join(
            path.dirname(item.diskPath),
            `${path.basename(item.diskPath, path.extname(item.diskPath))}.txt`,
          );
          await rm(txtPath, { force: true }).catch(() => {});
        }
      };

      // R1-12 P1: Execute final lockGeneration + capacity check & session mutation inside ONE
      // synchronous critical section (ZERO `await` between check and commit), cleaning up overflow AFTER!
      if (session.lockGeneration !== entryLockGen || this.isSessionBusyOrUncertain(session)) {
        await removeStagedFilesWithCaptions(newlyStaged);
        throw new TrainerHubError(
          'TRAINING_ALREADY_RUNNING',
          '训练已获批锁定或正在运行中，过期的异步图集导入已自动拒绝以保护冻结图集。',
          409,
        );
      }

      const commitCapacity = Math.max(0, MAX_SESSION_DATASET_IMAGES - session.images.length);
      const toCommit = newlyStaged.slice(0, commitCapacity);
      const overflow = newlyStaged.slice(commitCapacity);

      if (toCommit.length > 0) {
        session.images.push(...toCommit);
        session.datasetMutationSeq += 1;
        session.errorZh = null;
        this.invalidateGridApproval(session);
        session.status = 'draft_curation';
      }
      const snapshot = this.emitSession(session);

      if (overflow.length > 0) {
        await removeStagedFilesWithCaptions(overflow);
      }
      return { session: snapshot, addedCount: toCommit.length };
    } catch (err) {
      if (!(err instanceof TrainerHubError && err.code === 'TRAINING_ALREADY_RUNNING')) {
        for (const item of newlyStaged) {
          await rm(item.diskPath, { force: true }).catch(() => {});
          const txtPath = path.join(
            path.dirname(item.diskPath),
            `${path.basename(item.diskPath, path.extname(item.diskPath))}.txt`,
          );
          await rm(txtPath, { force: true }).catch(() => {});
        }
      }
      throw err;
    }
  }

  async curateDataset(request: DatasetCurateRequest): Promise<TrainingSessionSnapshot> {
    const session = this.ensureSession(request.sessionId);
    const writesFiles = request.action === 'update_caption' ||
      request.action === 'batch_sync_trigger' || request.action === 'remove_image';
    if (writesFiles) session.pendingDatasetIo += 1;
    try {
      return await this.applyDatasetEdit(session, request);
    } finally {
      if (writesFiles) session.pendingDatasetIo -= 1;
    }
  }

  private async applyDatasetEdit(
    session: InternalTrainingSession,
    request: DatasetCurateRequest,
  ): Promise<TrainingSessionSnapshot> {
    if (this.isSessionBusyOrUncertain(session)) {
      throw new TrainerHubError(
        'TRAINING_ALREADY_RUNNING',
        '训练运行中或远端终态尚待确认，不可更改筛选网格或打标内容。',
        409,
      );
    }
    const entryLockGen = session.lockGeneration;
    const assertStillEditable = () => {
      if (session.lockGeneration !== entryLockGen || this.isSessionBusyOrUncertain(session)) {
        throw new TrainerHubError(
          'TRAINING_ALREADY_RUNNING',
          '训练已获批锁定或正在运行中，过期的图集编辑已自动拒绝。',
          409,
        );
      }
    };

    if (request.action === 'include_all') {
      assertStillEditable();
      const targetIncluded = request.included !== false;
      session.images = session.images.map((img) =>
        img.pendingDelete ? { ...img, included: false } : { ...img, included: targetIncluded },
      );
      session.datasetMutationSeq += 1;
      this.invalidateGridApproval(session);
    } else if (request.action === 'batch_sync_trigger') {
      // R1-12 P1: Revoke any existing grid approval & bump `datasetMutationSeq` SYNCHRONOUSLY before first I/O await,
      // never replace `session.images` wholesale with a pre-await snapshot, and never swallow `.txt` write failures!
      assertStillEditable();
      session.datasetMutationSeq += 1;
      this.invalidateGridApproval(session);
      const snapshotTargets = session.images
        .filter((img) => !img.pendingDelete)
        .map((img) => ({
          imageId: img.imageId,
          diskPath: img.diskPath,
          baseRevision: img.captionRevision ?? 0,
        }));
      const syncedById = new Map<
        string,
        | { readonly ok: true; readonly caption: string; readonly baseRevision: number }
        | { readonly ok: false; readonly baseRevision: number }
      >();
      const writeFailures: Array<{ readonly imageId: string; readonly message: string }> = [];

      for (const item of snapshotTargets) {
        assertStillEditable();
        await this.withImageIoLock(session.sessionId, item.imageId, async () => {
          const live = session.images.find((cur) => cur.imageId === item.imageId);
          if (!live || live.pendingDelete) {
            return;
          }
          const observedRev = live.captionRevision ?? 0;
          const nextCaption = normalizeCaptionForArch(
            live.caption,
            session.baseArch,
            session.triggerWord,
            true,
          );
          const captionPath = path.join(
            path.dirname(live.diskPath),
            `${path.basename(live.diskPath, path.extname(live.diskPath))}.txt`,
          );
          try {
            await this.writeDatasetCaptionFile(captionPath, nextCaption);
          } catch (err) {
            syncedById.set(item.imageId, { ok: false, baseRevision: observedRev });
            writeFailures.push({
              imageId: item.imageId,
              message: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          const afterWrite = session.images.find((cur) => cur.imageId === item.imageId);
          if (!afterWrite || afterWrite.pendingDelete) {
            await this.removeDatasetFileStrict(captionPath).catch(() => {});
            return;
          }
          syncedById.set(item.imageId, {
            ok: true,
            caption: nextCaption,
            baseRevision: observedRev,
          });
        });
      }

      assertStillEditable();
      session.images = session.images.map((cur) => {
        const synced = syncedById.get(cur.imageId);
        if (!synced || cur.pendingDelete) {
          return cur;
        }
        if (!synced.ok) {
          return {
            ...cur,
            captionVerified: false,
          };
        }
        if ((cur.captionRevision ?? 0) !== synced.baseRevision) {
          return cur;
        }
        return {
          ...cur,
          caption: synced.caption,
          captionVerified: true,
          captionRevision: (cur.captionRevision ?? 0) + 1,
        };
      });
      session.datasetMutationSeq += 1;
      this.invalidateGridApproval(session);
      if (writeFailures.length > 0) {
        this.emitSession(session);
        const detail = writeFailures
          .map((f) => `${f.imageId} (${f.message})`)
          .join('; ');
        throw new TrainerHubError(
          'DATASET_IO_FAILED',
          `批量同步触发词写入标签文件失败：${detail}`,
          500,
        );
      }
    } else {
      const imageId = typeof request.imageId === 'string' ? request.imageId.trim() : '';
      const idx = session.images.findIndex((img) => img.imageId === imageId);
      if (idx === -1) {
        throw new TrainerHubError('INVALID_INPUT', `未找到指定图集图片：${imageId}`, 404);
      }
      const target = session.images[idx]!;

      if (request.action === 'remove_image') {
        // R1-12 P1: Synchronously mark `pendingDelete = true, included = false, captionVerified = false`,
        // bump `datasetMutationSeq`, and revoke any approval ticket BEFORE the very first `await`
        // (including `withImageIoLock` queue wait and disk unlink I/O) so `approveAndStartTraining` or
        // an in-flight `confirmDatasetGrid` can NEVER approve or freeze a half-deleted image!
        assertStillEditable();
        session.images[idx] = {
          ...target,
          included: false,
          captionVerified: false,
          pendingDelete: true,
          captionRevision: (target.captionRevision ?? 0) + 1,
        };
        session.datasetMutationSeq += 1;
        this.invalidateGridApproval(session);

        return await this.withImageIoLock(session.sessionId, target.imageId, async () => {
          assertStillEditable();
          const curIdx = session.images.findIndex((img) => img.imageId === target.imageId);
          if (curIdx === -1) {
            return this.buildSnapshot(session);
          }
          const liveTarget = session.images[curIdx]!;
          session.images[curIdx] = {
            ...liveTarget,
            included: false,
            captionVerified: false,
            pendingDelete: true,
          };
          session.datasetMutationSeq += 1;
          this.invalidateGridApproval(session);

          const captionPath = path.join(
            path.dirname(liveTarget.diskPath),
            `${path.basename(liveTarget.diskPath, path.extname(liveTarget.diskPath))}.txt`,
          );

          const [imgDel, txtDel] = await Promise.allSettled([
            this.removeDatasetFileStrict(liveTarget.diskPath),
            this.removeDatasetFileStrict(captionPath),
          ]);

          const postIdx = session.images.findIndex((img) => img.imageId === target.imageId);
          if (imgDel.status === 'rejected' || txtDel.status === 'rejected') {
            if (postIdx >= 0) {
              const cur = session.images[postIdx]!;
              session.images[postIdx] = {
                ...cur,
                included: false,
                captionVerified: false,
                pendingDelete: true,
                captionRevision: (cur.captionRevision ?? 0) + 1,
              };
            }
            session.datasetMutationSeq += 1;
            this.invalidateGridApproval(session);
            this.emitSession(session);
            const errs = [
              imgDel.status === 'rejected'
                ? `图片删除失败(${imgDel.reason instanceof Error ? imgDel.reason.message : String(imgDel.reason)})`
                : null,
              txtDel.status === 'rejected'
                ? `标签删除失败(${txtDel.reason instanceof Error ? txtDel.reason.message : String(txtDel.reason)})`
                : null,
            ]
              .filter(Boolean)
              .join('；');
            throw new TrainerHubError(
              'DATASET_IO_FAILED',
              `移除图集项 ${target.imageId} 时磁盘清理未完成（已保留记录供重试删除）：${errs}`,
              500,
            );
          }

          assertStillEditable();
          if (postIdx >= 0) {
            session.images.splice(postIdx, 1);
          }
          session.datasetMutationSeq += 1;
          this.invalidateGridApproval(session);
          return this.emitSession(session);
        });
      } else if (request.action === 'toggle_include') {
        assertStillEditable();
        if (target.pendingDelete) {
          throw new TrainerHubError(
            'DATASET_IO_FAILED',
            `图片 ${target.imageId} 处于删除未完成待清理状态，请先重试删除。`,
            409,
          );
        }
        const nextIncluded =
          typeof request.included === 'boolean' ? request.included : !target.included;
        session.images[idx] = { ...target, included: nextIncluded };
        session.datasetMutationSeq += 1;
        this.invalidateGridApproval(session);
      } else if (request.action === 'update_caption') {
        assertStillEditable();
        if (target.pendingDelete) {
          throw new TrainerHubError(
            'DATASET_IO_FAILED',
            `图片 ${target.imageId} 处于删除未完成待清理状态，不可更新标签，请先重试删除。`,
            409,
          );
        }
        const nextCaption =
          typeof request.caption === 'string'
            ? request.caption.replace(/\r\n/g, '\n').trim()
            : target.caption;
        session.datasetMutationSeq += 1;
        this.invalidateGridApproval(session);
        await this.withImageIoLock(session.sessionId, target.imageId, async () => {
          const preLive = session.images.find((cur) => cur.imageId === imageId);
          if (!preLive || preLive.pendingDelete) {
            return;
          }
          const captionPath = path.join(
            path.dirname(preLive.diskPath),
            `${path.basename(preLive.diskPath, path.extname(preLive.diskPath))}.txt`,
          );
          try {
            await this.writeDatasetCaptionFile(captionPath, nextCaption);
          } catch (err) {
            const failIdx = session.images.findIndex((img) => img.imageId === imageId);
            if (failIdx >= 0) {
              const cur = session.images[failIdx]!;
              session.images[failIdx] = {
                ...cur,
                captionVerified: false,
              };
            }
            session.datasetMutationSeq += 1;
            this.invalidateGridApproval(session);
            this.emitSession(session);
            throw new TrainerHubError(
              'DATASET_IO_FAILED',
              `写入图片 ${imageId} 的标签文件失败：${err instanceof Error ? err.message : String(err)}`,
              500,
            );
          }
          assertStillEditable();
          const curIdx = session.images.findIndex((img) => img.imageId === imageId);
          if (curIdx >= 0 && !session.images[curIdx]!.pendingDelete) {
            const current = session.images[curIdx]!;
            session.images[curIdx] = {
              ...current,
              caption: nextCaption,
              captionVerified: request.captionVerified ?? true,
              captionRevision: (current.captionRevision ?? 0) + 1,
            };
          } else {
            await this.removeDatasetFileStrict(captionPath).catch(() => {});
          }
          session.datasetMutationSeq += 1;
        });
        this.invalidateGridApproval(session);
      }
    }

    return this.emitSession(session);
  }

  private async writeDatasetCaptionFile(captionPath: string, content: string): Promise<void> {
    if (this.datasetFsOps?.writeCaption) {
      await this.datasetFsOps.writeCaption(captionPath, content);
      return;
    }
    await writeFile(captionPath, content, 'utf8');
  }

  private async removeDatasetFileStrict(filePath: string): Promise<void> {
    if (this.datasetFsOps?.removeFile) {
      await this.datasetFsOps.removeFile(filePath);
      return;
    }
    try {
      await unlink(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return;
      }
      throw err;
    }
  }

  /**
   * Explicitly marks the dataset curation grid as human-verified and mints a fresh
   * cryptographic approval ticket token required for manual training approval.
   */
  async confirmDatasetGrid(sessionId?: string): Promise<TrainingSessionSnapshot> {
    const session = this.ensureSession(sessionId);
    if (this.isSessionBusyOrUncertain(session)) {
      throw new TrainerHubError(
        'TRAINING_ALREADY_RUNNING',
        '当前会话存在运行中或远端终态尚待确认的炼丹任务，请等待终态确认或完成取消后再确认图集。',
        409,
      );
    }

    if (session.pendingDatasetIo > 0 || session.images.some((img) => img.pendingDelete)) {
      throw new TrainerHubError(
        'DATASET_IO_FAILED',
        '图集文件操作尚未完成，请在写入或删除完成后重新确认。',
        409,
      );
    }

    const included = session.images.filter((img) => img.included && !img.pendingDelete);
    if (included.length === 0) {
      throw new TrainerHubError(
        'DATASET_EMPTY',
        '筛选网格中至少需要保留 1 张有效图片（建议 20~40 张）后才可生成炼丹审批单。',
        422,
      );
    }

    const entryLockGen = session.lockGeneration;
    const entryMutationSeq = session.datasetMutationSeq;

    // Refresh hardware baseline if backend happens to be warm (never cold-starts ComfyUI!)
    const hw = await this.queryHardwareTelemetry();

    // R1-12 & R1-15 P1: Re-verify session state, dataset version, and `pendingDelete` AFTER awaiting
    // telemetry so concurrent deletions/edits or session locks during `queryHardwareTelemetry()` can
    // NEVER be overwritten by a stale `confirmDatasetGrid` call!
    if (session.lockGeneration !== entryLockGen || this.isSessionBusyOrUncertain(session)) {
      throw new TrainerHubError(
        'TRAINING_ALREADY_RUNNING',
        '确认网格期间训练会话已进入运行或终态待确认锁定状态，请勿重复签发票据。',
        409,
      );
    }
    if (session.pendingDatasetIo > 0 || session.images.some((img) => img.pendingDelete)) {
      throw new TrainerHubError(
        'DATASET_IO_FAILED',
        '确认期间图集文件操作尚未完成，请稍后重新确认。',
        409,
      );
    }
    if (session.datasetMutationSeq !== entryMutationSeq) {
      throw new TrainerHubError(
        'GRID_NOT_CONFIRMED',
        '确认网格期间图集内容发生并发变更，请重新核对最新筛选网格后再确认。',
        409,
      );
    }
    const postIncluded = session.images.filter((img) => img.included && !img.pendingDelete);
    if (postIncluded.length === 0) {
      throw new TrainerHubError(
        'DATASET_EMPTY',
        '筛选网格中至少需要保留 1 张有效图片（建议 20~40 张）后才可生成炼丹审批单。',
        422,
      );
    }

    if (hw.gpuName) {
      session.measuredGpuName = hw.gpuName;
    }
    session.measuredVramTotalBytes = hw.vramTotalBytes;
    session.measuredPagefileTotalBytes = hw.pagefileTotalBytes;

    session.gridConfirmed = true;
    session.gridConfirmedAt = new Date(this.now()).toISOString();
    session.status = 'awaiting_manual_approval';
    session.errorZh = null;
    this.issueConfirmationToken(session);

    return this.emitSession(session);
  }

  /**
   * R1-04 & R1-05: Reads a staged dataset image strictly within `realpath(datasets/<sessionId>)`
   * and verifies raster magic bytes so symlinks/junctions or active docs can never be served.
   */
  async readStagedImage(
    sessionId: string,
    imageId: string,
  ): Promise<{ readonly bytes: Buffer; readonly contentType: string } | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const item = session.images.find((img) => img.imageId === imageId);
    if (!item) return null;

    const sharedDir = await this.resolveSharedDir();
    const datasetsRoot = path.resolve(sharedDir, 'datasets');
    const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const stagingDir = path.resolve(datasetsRoot, safeSession);
    try {
      // Check canonical realpath against BOTH datasetsRoot (defeats replacing session dir with junction)
      // and session stagingDir (prevents cross-session access).
      await resolveRealPathWithinRoot(datasetsRoot, stagingDir, {
        requireFile: false,
        allowRootDir: false,
      });
      const read = await readFileWithinRealRoot(stagingDir, item.diskPath);
      if (!read) return null;
      const sniffed = sniffSafeRasterImage(read.bytes);
      if (!sniffed) {
        return null;
      }
      return { bytes: read.bytes, contentType: sniffed.mime };
    } catch (err) {
      if (err instanceof PathBoundaryViolationError) {
        throw new TrainerHubError('PATH_TRAVERSAL', err.message, 403);
      }
      return null;
    }
  }
}
