import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  CompileOutput,
  ExecutionGateMode,
  ModelArch,
  ScratchWorkspaceAst,
  TrainingSessionSnapshot,
} from '../../shared/index.js';
import {
  getCommittedWeightRecord,
  OutboundAddressBlockedError,
  PathBoundaryViolationError,
  performSafeHttpRequest,
  readFileWithinRealRoot,
  readSafeStreamToBuffer,
  resolveRealPathWithinRoot,
  sniffSafeRasterImage,
} from '../network-security.js';
import { exportBundle } from '../colab-bundle-exporter.js';
import {
  DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
  TrainerHubError,
  type ApproveTrainingRequest,
} from './contracts.js';
import {
  asRecord,
  buildAiToolkitYamlConfig,
  buildVerificationCanvasWorkspace,
} from './planning.js';
import { TrainingRemote } from './remote.js';

function safeTokenCompare(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

/**
 * Cloud-first `ai-toolkit` LoRA training hub (PROJECT_RULES.md §4.3 & ARCHITECTURE.md §7):
 * - Multi-source dataset import (local drag-drop, local folder scan, AI web ref, local multiview synth)
 * - Human curation grid with resolution/crop bucket preview & Caption proofreading
 * - Authentic `ostris/ai-toolkit` YAML generator & itemized cloud cost estimator
 * - RX 9070 XT 15.92GB VRAM + 8.7GB pagefile local OOM risk precheck
 * - Mandatory manual approval gate with cryptographic token (NEVER exempted by `auto_run`)
 * - Post-training `.safetensors` filename + binary header + SHA-256 verification & atomic `.part -> rename` into `ComfyUI-Shared`
 * - One-click verification canvas builder with trigger word & balanced safe preset
 */
export class TrainerHub extends TrainingRemote {
  async exportColabBundle(sessionId:string,signal?:AbortSignal) {
    const s=this.sessions.get(sessionId);
    const selected=s?.images.filter(i=>i.included===true && !i.pendingDelete);
    if(s?.gridConfirmed!==true || !selected?.length)
      throw new TrainerHubError('GRID_NOT_CONFIRMED','请先人工确认训练图集',409);
    const snapshot=JSON.stringify(s.images);
    const entries=new Map<string,Buffer|string>();
    const root=await this.resolveSharedDir();
    let size=0;
    for(const [i,img] of selected.entries()){
      signal?.throwIfAborted();
      const read=await readFileWithinRealRoot(root,img.diskPath,{maxBytes:32*1024*1024});
      const type=read && sniffSafeRasterImage(read.bytes);
      if(!read||!type|| (size+=read.bytes.length)>512*1024*1024) throw Error('数据集图片无效或超限');
      const stem='dataset/'+String(i+1).padStart(3,'0')+'_'+path.parse(img.filename).name.replace(/[^\p{L}\p{N}_-]/gu,'_').slice(0,80);
      entries.set(stem+'.'+type.mime.slice(6).replace('jpeg','jpg'),read.bytes);
      entries.set(stem+'.txt',img.caption.split(',').map(t=>t.trim()).includes(s.triggerWord)?img.caption:s.triggerWord+', '+img.caption);
    }
    if(!s.gridConfirmed||snapshot!==JSON.stringify(s.images))throw new TrainerHubError('GRID_NOT_CONFIRMED','筛选已变化',409);
    if(/[\\/:]/.test(s.triggerWord)) throw Error('触发词不能包含路径');
    const yaml=buildAiToolkitYamlConfig({...s,datasetDir:'./dataset'}).replace(/training_folder: .*/,'training_folder: "./output"');
    signal?.throwIfAborted();
    return exportBundle(root,s.loraSlug+'-'+sessionId,entries,yaml);
  }

  /**
   * Mandatory manual approval gate (PROJECT_RULES.md §4.2 & §4.3, R1-12 & R1-14):
   * NEVER exempted by `auto_run` mode! Requires:
   * 1. `userApproved === true`
   * 2. Human-confirmed dataset grid (`gridConfirmed === true`, `includedCount >= 1`)
   * 3. Valid non-expired single-use `confirmationToken` + matching `ticketId` (bound to `customWorkerUrl` & params)
   * 4. For `local_rocm_reserved`, explicit `acknowledgedLocalRisk === true`
   * 5. Synchronously locks session (`uploading_dataset`) & freezes config/images BEFORE the very first `await`!
   */
  async approveAndStartTraining(request: ApproveTrainingRequest): Promise<TrainingSessionSnapshot> {
    const session = this.ensureSession(request.sessionId);

    if (this.isSessionBusyOrUncertain(session)) {
      throw new TrainerHubError(
        'TRAINING_ALREADY_RUNNING',
        '当前会话存在运行中或远端终态尚待确认的炼丹任务，在远端终态确认前严禁重复提交覆盖追踪键。',
        409,
      );
    }

    if (request.userApproved !== true) {
      const autoRunSuffix =
        request.workspaceGateMode === 'auto_run'
          ? '（即使顶栏处于「自动直出」模式，启动炼丹也不受豁免）'
          : '';
      throw new TrainerHubError(
        'MANUAL_APPROVAL_REQUIRED',
        `启动炼丹必须经用户亲自审阅费用与风险审批单并点击人工确认${autoRunSuffix}。`,
        403,
      );
    }

    if (session.pendingDatasetIo > 0 || session.images.some((img) => img.pendingDelete)) {
      throw new TrainerHubError(
        'DATASET_IO_FAILED',
        '图集文件操作尚未完成，请在写入或删除完成后再启动训练。',
        409,
      );
    }

    const includedImages = session.images.filter((img) => img.included && !img.pendingDelete);
    if (!session.gridConfirmed || includedImages.length === 0) {
      throw new TrainerHubError(
        'GRID_NOT_CONFIRMED',
        '请先在「1. 图集网格筛选台」确认保留图集与 Caption 打标，未确认网格前严禁提交训练。',
        422,
      );
    }

    if (!session.confirmationToken || request.ticketId !== session.ticketId) {
      throw new TrainerHubError(
        'INVALID_CONFIRMATION_TOKEN',
        '炼丹审批票据编号不匹配或已失效（修改参数或 Worker 地址后需使用最新票据），请重新核对审批单。',
        403,
      );
    }

    if (this.now() > session.ticketExpiresAtMs) {
      session.confirmationToken = null;
      throw new TrainerHubError(
        'TICKET_EXPIRED',
        '炼丹审批票据已过期，请重新核对费用与风险后确认审批。',
        403,
      );
    }

    if (!safeTokenCompare(session.confirmationToken, request.confirmationToken ?? '')) {
      throw new TrainerHubError(
        'INVALID_CONFIRMATION_TOKEN',
        '缺少有效的人工审批确认票据（confirmationToken），已拦截未经授权的静默开练。',
        403,
      );
    }

    if (session.targetMode === 'local_rocm_reserved' && request.acknowledgedLocalRisk !== true) {
      throw new TrainerHubError(
        'LOCAL_RISK_ACK_REQUIRED',
        '选择本机 ROCm 预留模式前，必须勾选确认已知晓 RX 9070 XT 15.92GB 显存与 8.7GB 页文件高危 OOM 风险（强烈建议改用云端 ai-toolkit）。',
        422,
      );
    }

    // R1-12: Consume single-use token, bump lockGeneration, lock session as `uploading_dataset`,
    // AND freeze ALL approved config/images/workerUrl SYNCHRONOUSLY BEFORE the very first `await`!
    session.lockGeneration += 1;
    session.confirmationToken = null;
    session.errorZh = null;
    session.artifact = null;
    session.remoteJobId = null;
    session.remoteDatasetId = null;
    session.clientJobKey = null;
    session.jobSubmitEntered = false;
    session.jobCreateInFlight = false;
    session.jobOutcomeUncertain = false;
    session.cancelRequested = false;
    session.progressStep = 0;
    session.totalSteps = session.steps;
    session.currentLoss = null;
    session.etaSeconds = null;
    session.status = 'uploading_dataset';
    const uploadAbort = new AbortController();
    session.activeUploadAbort = uploadAbort;

    const frozen = {
      sessionId: session.sessionId,
      ticketId: session.ticketId,
      baseArch: session.baseArch,
      triggerWord: session.triggerWord,
      loraSlug: session.loraSlug,
      targetMode: session.targetMode,
      cloudProviderId: session.cloudProviderId,
      customWorkerUrl: session.customWorkerUrl,
      steps: session.steps,
      loraRank: session.loraRank,
      learningRate: session.learningRate,
      images: includedImages.map((img) => ({
        imageId: img.imageId,
        filename: img.filename,
        diskPath: img.diskPath,
        mimeType: img.mimeType,
        width: img.width,
        height: img.height,
        caption: img.caption,
      })),
    } as const;

    session.logTail = [
      `[trainer-hub] 已通过人工审批并锁定配置（ticket=${frozen.ticketId}，保留图集=${frozen.images.length} 张）`,
      `[trainer-hub] 正在导出仅包含入选图片的不可变图集包…`,
    ];
    this.emitSession(session);

    try {
      // R1-14: Export an IMMUTABLE curated dataset bundle containing ONLY `included === true` images
      // WITHOUT accumulating Base64 strings in memory (streams 1 file at a time for upload!).
      const stagingDir = await this.resolveDatasetStagingDir(frozen.sessionId);
      const safeBundleName = frozen.ticketId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const bundleDir = path.join(stagingDir, 'bundles', safeBundleName);
      await mkdir(bundleDir, { recursive: true });
      await resolveRealPathWithinRoot(stagingDir, bundleDir, {
        requireFile: false,
        allowRootDir: true,
      });

      const bundleHash = createHash('sha256');
      const exportedFiles: Array<{
        readonly filename: string;
        readonly bundleImgPath: string;
        readonly mimeType: string;
        readonly width: number;
        readonly height: number;
        readonly caption: string;
        readonly sha256: string;
        readonly sizeBytes: number;
      }> = [];

      const usedNames = new Set<string>();
      for (let i = 0; i < frozen.images.length; i += 1) {
        const img = frozen.images[i]!;
        const read = await readFileWithinRealRoot(stagingDir, img.diskPath);
        if (!read) {
          throw new TrainerHubError(
            'DATASET_EMPTY',
            `已选图集文件缺失或无法读取：${img.filename}`,
            422,
          );
        }
        const sniffed = sniffSafeRasterImage(read.bytes);
        if (!sniffed) {
          throw new TrainerHubError(
            'INVALID_INPUT',
            `图集文件「${img.filename}」未通过栅格魔数校验，已中止导出。`,
            422,
          );
        }
        const fileSha = createHash('sha256').update(read.bytes).digest('hex');
        bundleHash.update(img.filename);
        bundleHash.update(fileSha);
        bundleHash.update(img.caption);

        const baseClean = path.basename(img.filename).replace(/[^a-zA-Z0-9._-]/g, '_') || `img_${i + 1}.png`;
        let safeFileName = baseClean;
        if (usedNames.has(safeFileName.toLowerCase())) {
          const ext = path.extname(baseClean) || '.png';
          const stem = path.basename(baseClean, ext);
          safeFileName = `${stem}_${i + 1}${ext}`;
        }
        usedNames.add(safeFileName.toLowerCase());

        const bundleImgPath = path.join(bundleDir, safeFileName);
        const bundleTxtPath = path.join(
          bundleDir,
          `${path.basename(safeFileName, path.extname(safeFileName))}.txt`,
        );
        await writeFile(bundleImgPath, read.bytes);
        await writeFile(bundleTxtPath, img.caption, 'utf8');

        exportedFiles.push({
          filename: safeFileName,
          bundleImgPath,
          mimeType: sniffed.mime,
          width: img.width,
          height: img.height,
          caption: img.caption,
          sha256: fileSha,
          sizeBytes: read.bytes.length,
        });
      }

      const bundleSha256 = bundleHash.digest('hex');
      const manifestFileEntries = exportedFiles.map((f) => ({
        filename: f.filename,
        mimeType: f.mimeType,
        width: f.width,
        height: f.height,
        caption: f.caption,
        sha256: f.sha256,
        sizeBytes: f.sizeBytes,
      }));
      await writeFile(
        path.join(bundleDir, 'manifest.json'),
        JSON.stringify(
          {
            sessionId: frozen.sessionId,
            ticketId: frozen.ticketId,
            bundleSha256,
            fileCount: manifestFileEntries.length,
            files: manifestFileEntries,
          },
          null,
          2,
        ),
        'utf8',
      );
      session.datasetDirHint = bundleDir;

      // Local ROCm reserved mode: honest hardware-safe export pointing STRICTLY to immutable bundleDir
      if (frozen.targetMode === 'local_rocm_reserved') {
        const localYaml = buildAiToolkitYamlConfig({
          baseArch: frozen.baseArch,
          triggerWord: frozen.triggerWord,
          loraSlug: frozen.loraSlug,
          datasetDir: bundleDir,
          steps: frozen.steps,
          loraRank: frozen.loraRank,
          learningRate: frozen.learningRate,
          providerId: frozen.cloudProviderId,
        });
        const yamlPath = path.join(bundleDir, 'train_config.yaml');
        await writeFile(yamlPath, localYaml, 'utf8');
        session.activeUploadAbort = null;
        session.status = 'failed';
        session.logTail = [
          `[local-precheck] RX 9070 XT 15.92GB VRAM / Windows 8.7GB pagefile risk acknowledged by user.`,
          `[local-reserved] 已将筛选后的不可变图集包 (${exportedFiles.length} 张，sha256=${bundleSha256.slice(0, 12)}…) 与 ai-toolkit 配置写入：${yamlPath}`,
          `[local-reserved] 本机未挂载独立 ROCm ai-toolkit 训练运行时；为避免 8.7GB 页文件 OOM，请切回「☁ 云端 ai-toolkit」一键启动，或使用导出配置在外部 ROCm 环境手动运行。`,
        ];
        session.errorZh = `本机 ROCm 训练为高级预留模式：已导出不可变图集与配置至 ${yamlPath}，请切回「云端 ai-toolkit」直接完成云端炼丹与自动落盘验收。`;
        return this.emitSession(session);
      }

      if (session.cancelRequested) {
        session.activeUploadAbort = null;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.logTail.push('[trainer-hub] 在上传云端前响应用户取消，未产生远端计费任务。');
        return this.emitSession(session);
      }

      // Cloud ai-toolkit priority execution
      const endpoint = await this.resolveCloudEndpoint({
        cloudProviderId: frozen.cloudProviderId,
        customWorkerUrl: frozen.customWorkerUrl,
      });
      session.remoteWorkerBaseUrl = endpoint;
      session.logTail.push(
        `[trainer-hub] 正在向 ${frozen.cloudProviderId.toUpperCase()} ai-toolkit Worker 分块流式上传 ${exportedFiles.length} 张不可变图集包（sha256=${bundleSha256.slice(0, 12)}…）…`,
      );
      this.emitSession(session);

      const uploadRequestTimeoutMs = Math.max(DEFAULT_TRAINER_REQUEST_TIMEOUT_MS, this.downloadTimeoutMs);

      // Step 1a: Initialize remote chunked dataset upload session (R1-14: strict origin lock across ALL hops!)
      const initResp = await performSafeHttpRequest({
        url: `${endpoint}/ai-toolkit/datasets/init`,
        method: 'POST',
        resolveHeaders: (hopUrl) =>
          this.buildSafeHeadersForHop(hopUrl, { 'content-type': 'application/json' }),
        body: JSON.stringify({
          sessionId: frozen.sessionId,
          ticketId: frozen.ticketId,
          baseArch: frozen.baseArch,
          triggerWord: frozen.triggerWord,
          expectedFileCount: exportedFiles.length,
        }),
        timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        allowCrossOriginBodyRedirect: false,
        allowCrossOriginRedirect: false,
        signal: uploadAbort.signal,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy: this.buildOutboundPolicy(),
      });
      if (initResp.status < 200 || initResp.status >= 300) {
        const errText = (
          await readSafeStreamToBuffer(initResp, 64 * 1024).catch(() => Buffer.alloc(0))
        ).toString('utf8');
        throw new TrainerHubError(
          'CLOUD_ENDPOINT_UNAVAILABLE',
          `初始化云端数据集上传会话失败 (HTTP ${initResp.status})${errText ? `: ${errText.slice(0, 140)}` : ''}`,
          502,
        );
      }
      const initBuf = await readSafeStreamToBuffer(initResp, 512 * 1024, {
        totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        signal: uploadAbort.signal,
      });
      const initData = asRecord(JSON.parse(initBuf.toString('utf8')) as unknown);
      const pendingDatasetId =
        typeof initData.datasetId === 'string' && initData.datasetId.trim()
          ? initData.datasetId.trim()
          : '';
      if (!pendingDatasetId) {
        throw new TrainerHubError(
          'CLOUD_ENDPOINT_UNAVAILABLE',
          '云端 ai-toolkit Worker 未返回有效的上传会话 datasetId。',
          502,
        );
      }

      // Step 1b: R1-14 P1 — Upload each image as raw binary chunks (`<= datasetUploadChunkBytes`)
      // with ZERO caption/digest metadata in HTTP headers (all captions & SHA-256 stay strictly inside
      // the origin-locked `finalize` JSON body, eliminating both header-size overflow and redirect header leaks)!
      const chunkBytes = this.datasetUploadChunkBytes;
      for (const fileMeta of exportedFiles) {
        if (session.cancelRequested) {
          throw new Error('用户取消上传');
        }
        const fileRead = await readFileWithinRealRoot(bundleDir, fileMeta.bundleImgPath);
        if (!fileRead) {
          throw new TrainerHubError(
            'DATASET_EMPTY',
            `不可变图集包文件缺失：${fileMeta.filename}`,
            422,
          );
        }
        const totalChunks = Math.max(1, Math.ceil(fileRead.bytes.length / chunkBytes));

        for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
          if (session.cancelRequested) {
            throw new Error('用户取消上传');
          }
          const start = chunkIndex * chunkBytes;
          const end = Math.min(fileRead.bytes.length, start + chunkBytes);
          const sliceBuf = fileRead.bytes.subarray(start, end);
          const putUrl = `${endpoint}/ai-toolkit/datasets/${encodeURIComponent(pendingDatasetId)}/files/${encodeURIComponent(fileMeta.filename)}?chunkIndex=${chunkIndex}&totalChunks=${totalChunks}`;

          const putResp = await performSafeHttpRequest({
            url: putUrl,
            method: 'PUT',
            resolveHeaders: (hopUrl) =>
              this.buildSafeHeadersForHop(hopUrl, {
                'content-type': 'application/octet-stream',
              }),
            body: sliceBuf,
            timeoutMs: uploadRequestTimeoutMs,
            allowCrossOriginBodyRedirect: false,
            allowCrossOriginRedirect: false,
            signal: uploadAbort.signal,
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
            policy: this.buildOutboundPolicy(),
          });
          if (putResp.status < 200 || putResp.status >= 300) {
            const errText = (
              await readSafeStreamToBuffer(putResp, 64 * 1024).catch(() => Buffer.alloc(0))
            ).toString('utf8');
            throw new TrainerHubError(
              'CLOUD_ENDPOINT_UNAVAILABLE',
              `上传图集文件 ${fileMeta.filename} 分块 ${chunkIndex + 1}/${totalChunks} 失败 (HTTP ${putResp.status})${errText ? `: ${errText.slice(0, 140)}` : ''}`,
              502,
            );
          }
          await readSafeStreamToBuffer(putResp, 256 * 1024, {
            totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
            signal: uploadAbort.signal,
          });
        }
      }

      // Step 1c: Finalize dataset manifest & bundle SHA-256 on worker (strict origin lock)
      const finalizeResp = await performSafeHttpRequest({
        url: `${endpoint}/ai-toolkit/datasets/${encodeURIComponent(pendingDatasetId)}/finalize`,
        method: 'POST',
        resolveHeaders: (hopUrl) =>
          this.buildSafeHeadersForHop(hopUrl, { 'content-type': 'application/json' }),
        body: JSON.stringify({
          sessionId: frozen.sessionId,
          ticketId: frozen.ticketId,
          bundleSha256,
          files: manifestFileEntries,
        }),
        timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        allowCrossOriginBodyRedirect: false,
        allowCrossOriginRedirect: false,
        signal: uploadAbort.signal,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        policy: this.buildOutboundPolicy(),
      });
      if (finalizeResp.status < 200 || finalizeResp.status >= 300) {
        const errText = (
          await readSafeStreamToBuffer(finalizeResp, 64 * 1024).catch(() => Buffer.alloc(0))
        ).toString('utf8');
        throw new TrainerHubError(
          'CLOUD_ENDPOINT_UNAVAILABLE',
          `校验并封存云端图集包失败 (HTTP ${finalizeResp.status})${errText ? `: ${errText.slice(0, 140)}` : ''}`,
          502,
        );
      }
      const uploadBodyBuf = await readSafeStreamToBuffer(finalizeResp, 1024 * 1024, {
        totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        signal: uploadAbort.signal,
      });
      const uploadData = asRecord(JSON.parse(uploadBodyBuf.toString('utf8')) as unknown);
      const remoteDatasetId =
        typeof uploadData.datasetId === 'string' && uploadData.datasetId.trim()
          ? uploadData.datasetId.trim()
          : pendingDatasetId;
      const remoteDatasetPath =
        typeof uploadData.datasetPath === 'string' && uploadData.datasetPath.trim()
          ? uploadData.datasetPath.trim()
          : `remote_datasets/${remoteDatasetId}`;
      session.remoteDatasetId = remoteDatasetId;

      if (session.cancelRequested) {
        session.activeUploadAbort = null;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.logTail.push('[trainer-hub] 图集上传后检测到取消请求，已中止启动远端训练任务。');
        return this.emitSession(session);
      }

      // Build remote YAML pointing strictly to remote dataset path (zero host local path!)
      const remoteYamlContent = buildAiToolkitYamlConfig({
        baseArch: frozen.baseArch,
        triggerWord: frozen.triggerWord,
        loraSlug: frozen.loraSlug,
        datasetDir: remoteDatasetPath,
        steps: frozen.steps,
        loraRank: frozen.loraRank,
        learningRate: frozen.learningRate,
        providerId: frozen.cloudProviderId,
      });
      await writeFile(path.join(bundleDir, 'train_config.yaml'), remoteYamlContent, 'utf8');

      // Step 2: R1-15 — Pre-allocate idempotent `clientJobKey` & enter job creation phase!
      const clientJobKey = `cjk_${frozen.sessionId}_${frozen.ticketId}_${randomBytes(6).toString('hex')}`;
      session.clientJobKey = clientJobKey;
      session.jobSubmitEntered = true;
      session.jobCreateInFlight = true;
      session.jobOutcomeUncertain = false;
      session.activeUploadAbort = null;

      let submitResp;
      let submitHttpStatus = 0;
      let submitted: Record<string, unknown>;
      try {
        submitResp = await performSafeHttpRequest({
          url: `${endpoint}/ai-toolkit/jobs`,
          method: 'POST',
          resolveHeaders: (hopUrl) =>
            this.buildSafeHeadersForHop(hopUrl, {
              'content-type': 'application/json',
              'x-idempotency-key': clientJobKey,
            }),
          body: JSON.stringify({
            clientJobKey,
            sessionId: frozen.sessionId,
            providerId: frozen.cloudProviderId,
            baseArch: frozen.baseArch,
            triggerWord: frozen.triggerWord,
            loraSlug: frozen.loraSlug,
            steps: frozen.steps,
            loraRank: frozen.loraRank,
            learningRate: frozen.learningRate,
            datasetId: remoteDatasetId,
            bundleSha256,
            aiToolkitYaml: remoteYamlContent,
            dataset: manifestFileEntries.map((img) => ({
              filename: img.filename,
              caption: img.caption,
              width: img.width,
              height: img.height,
              sha256: img.sha256,
            })),
          }),
          timeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
          allowCrossOriginBodyRedirect: false,
          allowCrossOriginRedirect: false,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          policy: this.buildOutboundPolicy(),
        });
        submitHttpStatus = submitResp.status;
        if (submitResp.status < 200 || submitResp.status >= 300) {
          const errBody = (
            await readSafeStreamToBuffer(submitResp, 64 * 1024).catch(() => Buffer.alloc(0))
          ).toString('utf8');
          throw new TrainerHubError(
            'CLOUD_ENDPOINT_UNAVAILABLE',
            `云端 ai-toolkit Worker 拒绝任务 (HTTP ${submitResp.status})${errBody ? `: ${errBody.slice(0, 140)}` : ''}`,
            502,
          );
        }
        const submitBuf = await readSafeStreamToBuffer(submitResp, 1024 * 1024, {
          totalTimeoutMs: DEFAULT_TRAINER_REQUEST_TIMEOUT_MS,
        });
        submitted = asRecord(JSON.parse(submitBuf.toString('utf8')) as unknown);
      } catch (submitPhaseErr) {
        // Store HTTP status on error object if definitive 4xx validation rejection
        if (submitPhaseErr instanceof Error && submitHttpStatus > 0) {
          (submitPhaseErr as Error & { _submitHttpStatus?: number })._submitHttpStatus =
            submitHttpStatus;
        }
        throw submitPhaseErr;
      } finally {
        session.jobCreateInFlight = false;
      }

      const submittedStatus =
        typeof submitted.status === 'string' ? submitted.status.trim().toLowerCase() : '';
      if (submittedStatus === 'cancelled') {
        session.jobOutcomeUncertain = false;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.errorZh = null;
        session.logTail.push(
          `[trainer-hub] 远端已按幂等键（${clientJobKey}）确认中止该训练任务，未产生计费。`,
        );
        return this.emitSession(session);
      }

      const remoteJobId =
        typeof submitted.remoteJobId === 'string' && submitted.remoteJobId.trim()
          ? submitted.remoteJobId.trim()
          : '';
      if (!remoteJobId) {
        throw new TrainerHubError(
          'CLOUD_ENDPOINT_UNAVAILABLE',
          '云端 ai-toolkit Worker 未返回有效的 remoteJobId。',
          502,
        );
      }

      session.remoteJobId = remoteJobId;
      session.jobOutcomeUncertain = false;
      if (session.cancelRequested) {
        session.status = 'cancelling';
        session.logTail.push(
          `[trainer-hub] 远端任务 ${remoteJobId} 创建期间收到取消指令，正在向远端发送中止确认…`,
        );
        this.emitSession(session);
        return await this.cancelTraining(session.sessionId);
      }

      session.status = 'training_running';
      session.logTail.push(
        `[trainer-hub] 云端训练任务已启动：remoteJobId=${remoteJobId}，datasetId=${remoteDatasetId}`,
      );
      const snapshot = this.emitSession(session);
      this.schedulePoll(session.sessionId);
      return snapshot;
    } catch (err) {
      session.activeUploadAbort = null;
      session.jobCreateInFlight = false;

      // R1-15: ONLY safe to report `cancelled` when cancellation happened BEFORE entering `POST /ai-toolkit/jobs`!
      if (session.cancelRequested && !session.jobSubmitEntered && !session.remoteJobId) {
        session.jobOutcomeUncertain = false;
        session.status = 'cancelled';
        session.etaSeconds = 0;
        session.errorZh = null;
        session.logTail.push('[trainer-hub] 用户已取消上传，未启动远端训练任务。');
        return this.emitSession(session);
      }

      // If cancellation happened AFTER entering job creation, NEVER fake cancelled!
      if (session.cancelRequested && session.jobSubmitEntered) {
        const msg = err instanceof Error ? err.message : String(err);
        session.jobOutcomeUncertain = true;
        session.status = 'cancelling';
        session.errorZh = `任务创建阶段收到取消请求且创建响应未明确完成（${msg}），远端 GPU 可能已创建并开始计费！系统将继续按幂等键（${session.clientJobKey ?? 'unknown'}）轮询确认远端终态，请勿假定已停止计费。`;
        session.logTail.push(`[WARN] ${session.errorZh}`);
        this.schedulePoll(session.sessionId);
        return this.emitSession(session);
      }

      const observedSubmitHttp =
        err instanceof Error && typeof (err as Error & { _submitHttpStatus?: number })._submitHttpStatus === 'number'
          ? (err as Error & { _submitHttpStatus?: number })._submitHttpStatus!
          : 0;
      const definitiveNotCreated =
        !session.jobSubmitEntered ||
        err instanceof OutboundAddressBlockedError ||
        err instanceof PathBoundaryViolationError ||
        (observedSubmitHttp >= 400 &&
          observedSubmitHttp < 500 &&
          observedSubmitHttp !== 408 &&
          observedSubmitHttp !== 429);

      // R1-15 P1: When `POST /ai-toolkit/jobs` response was lost/timed out/5xx BEFORE user clicked cancel,
      // the remote worker MAY have already started billing! Preserve `jobOutcomeUncertain = true`, keep
      // background `by-key` polling active, AND allow subsequent `cancelTraining()` to cancel via `clientJobKey`!
      session.jobOutcomeUncertain = !definitiveNotCreated;
      session.status = 'failed';
      const mapped =
        err instanceof OutboundAddressBlockedError
          ? new TrainerHubError('OUTBOUND_BLOCKED', err.message, 403)
          : err instanceof PathBoundaryViolationError
            ? new TrainerHubError('PATH_TRAVERSAL', err.message, 403)
            : err;
      const baseErrMsg =
        mapped instanceof Error ? mapped.message : '提交云端 ai-toolkit 训练任务失败';
      session.errorZh = session.jobOutcomeUncertain
        ? `${baseErrMsg}（创建请求响应不确定，远端作业可能已创建；后台将继续按幂等键 ${session.clientJobKey ?? 'unknown'} 追踪状态，您也可点击取消中止远端计费）`
        : baseErrMsg;
      session.logTail.push(`[ERROR] ${session.errorZh}`);
      this.emitSession(session);
      if (session.jobOutcomeUncertain) {
        this.schedulePoll(session.sessionId);
      }
      throw mapped;
    }
  }

  /**
   * One-click verification canvas builder after `.safetensors` lands in `ComfyUI-Shared`.
   * R1-17: Refuses to mount a superseded artifact whose disk path has been overwritten by a newer session!
   */
  buildVerificationCanvasForSession(params: {
    readonly sessionId?: string;
    readonly currentGateMode: ExecutionGateMode;
    readonly strengthModel?: number;
  }): {
    readonly session: TrainingSessionSnapshot;
    readonly workspace: ScratchWorkspaceAst;
    readonly compiled: CompileOutput;
    readonly mountedBlockId: string;
    readonly promptBlockId: string;
    readonly relativeLoraPath: string;
    readonly triggerWord: string;
    readonly baseArch: Exclude<ModelArch, 'universal'>;
    readonly summaryZh: string;
  } {
    const session = this.ensureSession(params.sessionId);
    if (!session.artifact || session.status !== 'completed') {
      throw new TrainerHubError(
        'ARTIFACT_NOT_READY',
        '训练产物尚未完成 .safetensors 校验落盘，暂不可生成验收画布。',
        409,
      );
    }

    const normPathKey = this.normalizeArtifactPathKey(session.artifact.absolutePath);
    const localOwner = this.installedSha256ByPath.get(normPathKey);
    const sharedOwner = getCommittedWeightRecord(session.artifact.absolutePath);
    const activeSha = sharedOwner?.sha256 ?? localOwner?.sha256;
    const activeOwnerId = sharedOwner?.ownerId ?? localOwner?.sessionId;
    let diskShaMismatch = false;
    try {
      const liveBytes = readFileSync(session.artifact.absolutePath);
      const liveSha = createHash('sha256').update(liveBytes).digest('hex');
      if (liveSha !== session.artifact.sha256) {
        diskShaMismatch = true;
      }
    } catch {
      diskShaMismatch = true;
    }
    const isStaleSha = Boolean((activeSha && activeSha !== session.artifact.sha256) || diskShaMismatch);

    if (session.artifact.superseded === true || isStaleSha) {
      if (!session.artifact.superseded) {
        session.artifact = {
          ...session.artifact,
          superseded: true,
          ...(activeOwnerId ? { supersededBySessionId: activeOwnerId } : {}),
          supersededAt: new Date(this.now()).toISOString(),
        };
        this.emitSession(session);
      }
      throw new TrainerHubError(
        'ARTIFACT_SUPERSEDED',
        `该会话产物（sha256=${session.artifact.sha256.slice(0, 12)}…）已被同名新权重覆盖替换（superseded），禁止错挂旧摘要验收画布；请改用最新权重产物。`,
        409,
      );
    }

    const built = buildVerificationCanvasWorkspace({
      baseArch: session.artifact.baseArch,
      relativeLoraPath: session.artifact.relativeLoraPath,
      triggerWord: session.artifact.triggerWord,
      gateMode: params.currentGateMode,
      expectedLoraSha256: session.artifact.sha256,
      sourceTrainingSessionId: session.sessionId,
      ...(params.strengthModel !== undefined ? { strengthModel: params.strengthModel } : {}),
    });

    session.artifact = {
      ...session.artifact,
      verificationCanvasBuilt: true,
    };
    const updatedSession = this.emitSession(session);

    return {
      session: updatedSession,
      workspace: built.workspace,
      compiled: built.compiled,
      mountedBlockId: built.mountedBlockId,
      promptBlockId: built.promptBlockId,
      relativeLoraPath: session.artifact.relativeLoraPath,
      triggerWord: session.artifact.triggerWord,
      baseArch: session.artifact.baseArch,
      summaryZh: built.summaryZh,
    };
  }
}
