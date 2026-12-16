import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  CURATED_CUSTOM_NODE_PACK_MAP,
  CURATED_CUSTOM_NODE_PACKS,
  isCuratedCustomNodeId,
  type CuratedCustomNodeId,
  type CustomNodeInstallTicket,
  type CustomNodeJobSnapshot,
  type CustomNodePinnedArchiveBinding,
  type CustomNodeRollbackBackupEntry,
  type CustomNodeRollbackRecoveryInfo,
  type InstalledCustomNodeStatus,
} from '../shared/index.js';
import { type CustomNodeSimulator } from '../simulator/index.js';
import { buildArchivePolicy, resolveSmartOutboundProxyUrl, type BootstrapSubprocessRunner } from './bootstrap-provisioner.js';
import { isPathInsideRoot, performSafeHttpRequest, readSafeStreamToBuffer, type OutboundPolicy } from './network-security.js';
import { validateLocalFilesystemPath } from './env-security.js';
import {
  TICKET_TTL_MS,
  MAX_ZIP_BYTES,
  MAX_LOG_LINES,
  CustomNodeError,
  type CustomNodeManagerOptions,
  type PendingNodeRollback,
  directoryId,
} from './custom-node-manager/contract.js';
import {
  verifyImpactPackObjectInfoSchema,
  verifyImpactPackPinnedReceipt,
  hasPinnedImpactModuleOrigin,
} from './custom-node-manager/impact-verification.js';
import { defaultSubprocessRunner } from './custom-node-manager/pip-policy.js';
import { executeInstallPipeline } from './custom-node-manager/install-pipeline.js';

export {
  VERIFIED_PACK_RECEIPT_FILENAME,
  type CustomNodeErrorCode,
  CustomNodeError,
  type CustomNodeManagerOptions,
} from './custom-node-manager/contract.js';
export {
  type ImpactPackCapabilityResult,
  verifyImpactPackObjectInfoSchema,
  verifyImpactPackPinnedReceipt,
  verifyImpactPackDecodeCapability,
} from './custom-node-manager/impact-verification.js';
export {
  type ApprovedPipArtifact,
  buildTorchPinConstraintAndFilteredReqs,
  validatePipInstallPlanJson,
} from './custom-node-manager/pip-policy.js';

export {
  CURATED_CUSTOM_NODE_PACK_MAP,
  CURATED_CUSTOM_NODE_PACKS,
  isCuratedCustomNodeId,
};

interface StoredCustomNodeTicket {
  readonly ticket: CustomNodeInstallTicket;
  readonly tokenBytes: Buffer;
  readonly expiresAtMs: number;
}

export class CustomNodeManager {
  private pendingRollback: PendingNodeRollback | null = null;
  private recovering = false;
  private readonly opts: CustomNodeManagerOptions;
  private readonly now: () => number;
  private readonly subprocessRunner: BootstrapSubprocessRunner;
  private readonly tickets = new Map<string, StoredCustomNodeTicket>();
  private currentJob: CustomNodeJobSnapshot | null = null;
  private activeRunPromise: Promise<CustomNodeJobSnapshot> | null = null;

  constructor(options: CustomNodeManagerOptions) {
    this.opts = options;
    this.now = options.now ?? (() => Date.now());
    this.subprocessRunner = options.subprocessRunner ?? defaultSubprocessRunner;
  }

  getActiveJob(): CustomNodeJobSnapshot | null {
    return this.sanitizeJobForPublic(this.currentJob);
  }

  /** R2-01: Strips `confirmationToken` from any snapshot broadcast over SSE, initial snapshots, or Agent Tools. */
  sanitizeJobForPublic(job: CustomNodeJobSnapshot | null): CustomNodeJobSnapshot | null {
    if (!job) return null;
    if (!job.ticket) return job;
    const { confirmationToken: _stripped, ...safeTicket } = job.ticket;
    void _stripped;
    return {
      ...job,
      ticket: safeTicket,
    };
  }

  sanitizeJobForAgent(job: CustomNodeJobSnapshot | null): CustomNodeJobSnapshot | null {
    return this.sanitizeJobForPublic(job);
  }

  /** R2-01: Dedicated human-UI credential claim for an active awaiting_confirmation custom-node install ticket. */
  claimConfirmationToken(ticketId: string): {
    readonly ticketId: string;
    readonly confirmationToken: string;
    readonly expiresAt: string;
  } {
    const stored = this.tickets.get(ticketId.trim());
    if (!stored || this.now() > stored.expiresAtMs) {
      this.tickets.delete(ticketId.trim());
      throw new CustomNodeError(
        'E_NODE_CONFIRMATION_REQUIRED',
        404,
        '未找到有效的扩展安装确认单或已过期，请重新生成确认单。',
      );
    }
    return {
      ticketId: stored.ticket.ticketId,
      confirmationToken: stored.tokenBytes.toString('utf8'),
      expiresAt: stored.ticket.expiresAt,
    };
  }

  async waitForIdle(): Promise<CustomNodeJobSnapshot | null> {
    if (this.activeRunPromise) {
      await this.activeRunPromise.catch(() => {});
    }
    return this.currentJob;
  }

  async listNodes(): Promise<readonly InstalledCustomNodeStatus[]> {
    const env = this.opts.getTargetEnvironment();
    const objectInfo = this.opts.queryRuntimeObjectInfo
      ? await this.opts.queryRuntimeObjectInfo().catch(() => null)
      : null;

    return CURATED_CUSTOM_NODE_PACKS.map((spec) => {
      const enabledDir = path.join(env.customNodesDir, spec.dirName);
      const disabledDir = path.join(env.customNodesDir, `${spec.dirName}.disabled`);
      let state: InstalledCustomNodeStatus['state'] = 'not_installed';
      let installedPath: string | null = null;

      if (existsSync(enabledDir)) {
        state = 'installed_enabled';
        installedPath = enabledDir;
      } else if (existsSync(disabledDir)) {
        state = 'installed_disabled';
        installedPath = disabledDir;
      }

      const runtimeLoaded =
        objectInfo !== null
          ? spec.nodeId === 'comfyui_impact_pack'
            ? verifyImpactPackObjectInfoSchema(objectInfo) && (env.simulatorMode === 'rx9070xt_twin' ||
              (env.pinnedImpactAtStart === true && hasPinnedImpactModuleOrigin(objectInfo)))
            : spec.verifyNodeClasses.every((cls) =>
                Object.prototype.hasOwnProperty.call(objectInfo, cls),
              )
          : null;

      return {
        ...spec,
        state,
        installedPath,
        runtimeLoaded,
      };
    });
  }

  async getEnabledNodeIds(): Promise<readonly CuratedCustomNodeId[]> {
    const env = this.opts.getTargetEnvironment();
    const all = await this.listNodes();
    const enabled: CuratedCustomNodeId[] = [];
    for (const node of all) {
      if (node.state !== 'installed_enabled') continue;
      if (node.nodeId === 'comfyui_impact_pack') {
        // R2-25: Distinguish directory existence from verified Impact-Pack 512/64 decode capability!
        // Unknown version (missing/mismatched receipt), unconfirmed node schema, OR unavailable probe
        // (`runtimeLoaded !== true`) MUST NOT be reported as verified enabled!
        if (node.runtimeLoaded !== true) {
          continue;
        }
        if (env.simulatorMode !== 'rx9070xt_twin') {
          const receiptOk = await verifyImpactPackPinnedReceipt(
            env.customNodesDir,
            this.opts.trustedArchiveSha256Overrides?.comfyui_impact_pack,
          );
          if (!receiptOk) {
            continue;
          }
        }
        enabled.push(node.nodeId);
        continue;
      }
      if (node.runtimeLoaded !== false) {
        enabled.push(node.nodeId);
      }
    }
    return enabled;
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const reason = signal.reason;
    if (reason instanceof Error) {
      if (reason.name !== 'AbortError') {
        const wrapped = new Error(reason.message || 'Custom node operation aborted');
        wrapped.name = 'AbortError';
        throw wrapped;
      }
      throw reason;
    }
    const err = new Error(typeof reason === 'string' && reason ? reason : 'Custom node operation aborted');
    err.name = 'AbortError';
    throw err;
  }

  async prepareInstall(params: {
    readonly selectedNodes: readonly unknown[];
    readonly origin?: 'ui' | 'agent_tool';
    readonly signal?: AbortSignal;
  }): Promise<CustomNodeJobSnapshot> {
    this.throwIfAborted(params.signal);
    if (this.pendingRollback || this.currentJob?.status === 'running') {
      throw new CustomNodeError(
        'E_NODE_BUSY',
        409,
        '当前已有扩展节点安装任务正在执行，请等待完成后再试。',
      );
    }

    const selectedNodes: CuratedCustomNodeId[] = [];
    for (const raw of params.selectedNodes ?? []) {
      if (!isCuratedCustomNodeId(raw)) {
        throw new CustomNodeError(
          'E_NODE_NOT_WHITELISTED',
          400,
          `安全白名单拦截：禁止安装非受控扩展节点「${String(raw)}」（仅允许四大锁定版本开源扩展包）。`,
        );
      }
      if (!selectedNodes.includes(raw)) {
        selectedNodes.push(raw);
      }
    }

    if (selectedNodes.length === 0) {
      throw new CustomNodeError('E_NODE_NOT_WHITELISTED', 400, '请至少勾选 1 个要安装的扩展节点包。');
    }

    const env = this.opts.getTargetEnvironment();
    const sim = await this.resolveActiveSimulator();
    this.throwIfAborted(params.signal);
    const nowMs = this.now();
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + TICKET_TTL_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const ticketId = `cnode_${randomBytes(8).toString('hex')}`;
    const confirmationToken = randomBytes(24).toString('hex');

    // R2-08: Bind each selected node's pinned version/commit & verified SHA-256 digest into the approval ticket!
    const pinnedArchives: Partial<Record<CuratedCustomNodeId, CustomNodePinnedArchiveBinding>> = {};
    for (const id of selectedNodes) {
      const spec = CURATED_CUSTOM_NODE_PACK_MAP[id];
      const overrideSha = this.opts.trustedArchiveSha256Overrides?.[id];
      const simSha =
        sim && typeof (sim as { getExpectedArchiveSha256?: (nid: CuratedCustomNodeId) => string }).getExpectedArchiveSha256 === 'function'
          ? (sim as { getExpectedArchiveSha256: (nid: CuratedCustomNodeId) => string }).getExpectedArchiveSha256(id)
          : null;
      const rawSha = (overrideSha ?? simSha ?? spec.trustedArchiveSha256 ?? '').trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(rawSha)) {
        throw new CustomNodeError(
          'E_NODE_UNVERIFIED_DIGEST',
          422,
          `安全拦截（E_NODE_UNVERIFIED_DIGEST）：扩展节点「${spec.titleZh}」(${spec.pinnedTag}) 缺少已核验的可信 SHA-256 摘要，禁止签发可执行代码安装单。`,
        );
      }
      pinnedArchives[id] = {
        nodeId: id,
        pinnedTag: spec.pinnedTag,
        pinnedCommit: spec.pinnedCommit,
        archiveSha256: rawSha,
      };
    }

    const estimatedTotalBytes = selectedNodes.reduce(
      (sum, id) => sum + CURATED_CUSTOM_NODE_PACK_MAP[id].estimatedSizeBytes,
      0,
    );

    const ticket: CustomNodeInstallTicket = {
      ticketId,
      comfyCodeDir: env.comfyCodeDir,
      customNodesDir: env.customNodesDir,
      pythonExecPath: env.pythonExecPath,
      detectedTorchVersion: env.detectedTorchVersion,
      torchPinProtected: true,
      selectedNodes,
      pinnedArchives,
      estimatedTotalBytes,
      confirmationRequired: true,
      confirmationToken,
      issuedAt,
      expiresAt,
    };

    this.throwIfAborted(params.signal);
    this.tickets.set(ticketId, {
      ticket,
      tokenBytes: Buffer.from(confirmationToken, 'utf8'),
      expiresAtMs,
    });

    const origin = params.origin ?? 'ui';
    const snapshot: CustomNodeJobSnapshot = {
      jobId: ticketId,
      status: 'awaiting_confirmation',
      selectedNodes,
      activeNodeId: null,
      overallPercent: 0,
      stepDetailZh: '等待人工核对扩展包清单与 Torch 版本保护锁后点击确认安装',
      torchPinSummaryZh: env.detectedTorchVersion
        ? `已开启 PyTorch 版本防覆盖锁（锁定 torch==${env.detectedTorchVersion}，自动剔除第三方裸 torch 依赖）`
        : '已开启 PyTorch 防覆盖过滤（自动剥离第三方 requirements.txt 中的裸 torch/torchvision/torchaudio）',
      logTail: [],
      ticket,
      errorZh: null,
      origin,
      updatedAt: issuedAt,
    };

    const publicSnapshot = this.sanitizeJobForPublic(snapshot)!;
    this.currentJob = publicSnapshot;
    this.emitProgress(publicSnapshot);
    return snapshot;
  }

  async startApprovedInstall(params: {
    readonly ticketId: string;
    readonly confirmationToken: string;
    readonly userConfirmed: boolean;
  }): Promise<CustomNodeJobSnapshot> {
    if (this.pendingRollback || this.currentJob?.status === 'running') {
      throw new CustomNodeError('E_NODE_BUSY', 409, '已有扩展节点安装任务正在运行中。');
    }

    if (params.userConfirmed !== true || !params.ticketId || !params.confirmationToken) {
      throw new CustomNodeError(
        'E_NODE_CONFIRMATION_REQUIRED',
        403,
        '扩展节点安装必须经用户在界面点击确认并携带有效单会话 confirmationToken。',
      );
    }

    const stored = this.tickets.get(params.ticketId);
    if (!stored) {
      throw new CustomNodeError(
        'E_NODE_CONFIRMATION_REQUIRED',
        403,
        '安装确认单不存在或已使用失效，请重新生成确认单。',
      );
    }

    if (this.now() > stored.expiresAtMs) {
      this.tickets.delete(params.ticketId);
      throw new CustomNodeError(
        'E_NODE_CONFIRMATION_REQUIRED',
        403,
        '安装确认单已过期（30 分钟有效），请重新发起。',
      );
    }

    const candidateBytes = Buffer.from(params.confirmationToken, 'utf8');
    if (
      candidateBytes.length !== stored.tokenBytes.length ||
      !timingSafeEqual(candidateBytes, stored.tokenBytes)
    ) {
      throw new CustomNodeError(
        'E_NODE_CONFIRMATION_REQUIRED',
        403,
        'confirmationToken 校验失败，拒绝安装扩展节点。',
      );
    }

    // Consume single-use ticket immediately
    this.tickets.delete(params.ticketId);
    const { confirmationToken: _used, ...safeTicket } = stored.ticket;

    const runningSnap: CustomNodeJobSnapshot = {
      jobId: safeTicket.ticketId,
      status: 'running',
      selectedNodes: safeTicket.selectedNodes,
      activeNodeId: safeTicket.selectedNodes[0] ?? null,
      overallPercent: 5,
      stepDetailZh: '正在初始化受控扩展节点安装管线…',
      torchPinSummaryZh: this.currentJob?.torchPinSummaryZh ?? null,
      logTail: ['✓ 人工确认单校验通过，启动免 Git 安全归档安装与 Torch 版本保护锁'],
      ticket: safeTicket,
      errorZh: null,
      origin: this.currentJob?.origin ?? 'ui',
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.currentJob = runningSnap;
    this.emitProgress(runningSnap);

    const runPromise = this.executeInstallPipeline(safeTicket).finally(() => {
      if (this.activeRunPromise === runPromise) {
        this.activeRunPromise = null;
      }
    });
    this.activeRunPromise = runPromise;
    return await runPromise;
  }

  /** Simulated uninstall keeps a recoverable, disabled copy outside the catalog names. */
  async uninstallSimulatedNode(nodeId: CuratedCustomNodeId): Promise<readonly InstalledCustomNodeStatus[]> {
    const env = this.opts.getTargetEnvironment();
    if (env.simulatorMode !== 'rx9070xt_twin' || !isCuratedCustomNodeId(nodeId))
      throw new CustomNodeError('E_NODE_NOT_WHITELISTED', 400, '仅允许卸载仿真沙盒内的白名单节点。');
    if (this.pendingRollback || this.currentJob?.status === 'running')
      throw new CustomNodeError('E_NODE_BUSY', 409, '请先完成扩展安装或回滚恢复。');
    const dir = path.resolve(env.customNodesDir, CURATED_CUSTOM_NODE_PACK_MAP[nodeId].dirName);
    for (const target of [dir, dir + '.disabled']) {
      if (existsSync(target)) await rename(target, dir + '.removed-' + randomBytes(6).toString('hex') + '.disabled');
    }
    await this.opts.onInstalledNodesChanged?.(await this.getEnabledNodeIds());
    return this.listNodes();
  }

  async toggleNode(params: {
    readonly nodeId: unknown;
    readonly enabled: boolean;
  }): Promise<readonly InstalledCustomNodeStatus[]> {
    if (this.pendingRollback || this.currentJob?.status === 'running') {
      throw new CustomNodeError('E_NODE_BUSY', 409, '请先完成扩展安装或回滚恢复。');
    }
    if (!isCuratedCustomNodeId(params.nodeId)) {
      throw new CustomNodeError(
        'E_NODE_NOT_WHITELISTED',
        400,
        `非白名单扩展节点 ID：${String(params.nodeId)}`,
      );
    }
    const spec = CURATED_CUSTOM_NODE_PACK_MAP[params.nodeId];
    const env = this.opts.getTargetEnvironment();
    const baseRoot = path.resolve(env.customNodesDir);
    const enabledPath = path.join(baseRoot, spec.dirName);
    const disabledPath = path.join(baseRoot, `${spec.dirName}.disabled`);

    if (!isPathInsideRoot(baseRoot, enabledPath) || !isPathInsideRoot(baseRoot, disabledPath)) {
      throw new CustomNodeError('E_NODE_ZIP_SLIP', 422, '扩展节点目录路径越界。');
    }

    if (params.enabled) {
      if (existsSync(enabledPath)) {
        // Already enabled
      } else if (existsSync(disabledPath)) {
        await rename(disabledPath, enabledPath);
      } else {
        throw new CustomNodeError(
          'E_NODE_NOT_INSTALLED',
          404,
          `扩展节点「${spec.titleZh}」尚未安装，无法启用。`,
        );
      }
    } else {
      if (existsSync(disabledPath)) {
        // Already disabled
      } else if (existsSync(enabledPath)) {
        await rename(enabledPath, disabledPath);
      } else {
        throw new CustomNodeError(
          'E_NODE_NOT_INSTALLED',
          404,
          `扩展节点「${spec.titleZh}」尚未安装，无法停用。`,
        );
      }
    }

    const enabledIds = await this.getEnabledNodeIds();
    await this.opts.onInstalledNodesChanged?.(enabledIds);
    return await this.listNodes();
  }

  /**
   * W3R6-02: Retryable recovery for an incomplete publish rollback (`E_NODE_ROLLBACK_INCOMPLETE`).
   * Once transient file locks / permissions are cleared, removes any uncommitted failed destination
   * and restores every retained backup back to its original path inside `custom_nodes`.
   */
  async retryRollbackRecovery(
    recovery: Pick<CustomNodeRollbackRecoveryInfo, 'jobId'>,
  ): Promise<{ readonly restoredPaths: readonly string[]; readonly cleanedPaths: readonly string[] }> {
    const pending = this.pendingRollback;
    if (!pending || pending.info.jobId !== recovery.jobId || this.recovering ||
        this.currentJob?.jobId !== recovery.jobId) {
      throw new CustomNodeError('E_NODE_BUSY', 409, '恢复记录已失效或正在处理。');
    }
    this.recovering = true;
    try {
      return await this.restorePendingRollback(pending);
    } finally {
      this.recovering = false;
    }
  }

  private async restorePendingRollback(pending: PendingNodeRollback) {
    const { root, info } = pending;
    const rollbackRm = this.opts.publishOps?.rollbackRm ?? rm;
    const rollbackRename = this.opts.publishOps?.rollbackRename ?? rename;
    const checkRoot = async () => {
      const envRoot = path.resolve(this.opts.getTargetEnvironment().customNodesDir);
      const valid = await validateLocalFilesystemPath(envRoot, {
        labelZh: '扩展恢复根目录', requireExists: true, expectKind: 'dir',
      });
      if (path.relative(root, valid.realPath) !== '' || await directoryId(root) !== pending.rootId) {
        throw new Error('恢复根目录身份已改变');
      }
    };

    const restoredPaths: string[] = [];
    const cleanedPaths: string[] = [];
    const unrestoredPaths: string[] = [];
    const retainedBackups: CustomNodeRollbackBackupEntry[] = [];
    const failures: string[] = [];
    for (const target of info.unrestoredPaths) {
      const backup = info.retainedBackups.find(b => b.targetPath === target);
      try {
        await checkRoot();
        if (path.dirname(target) !== root || (backup && path.dirname(backup.backupPath) !== root)) {
          throw new Error('恢复目标超出当前作业目录');
        }
        const targetId = await directoryId(target);
        const originalId = backup && pending.backupIds.get(backup.backupPath);
        if (backup) {
          const backupId = await directoryId(backup.backupPath);
          if (!backupId && originalId && targetId === originalId) {
            restoredPaths.push(target);
            continue;
          }
          if (!originalId || backupId !== originalId) throw new Error('原安装备份缺失或身份已改变');
        }
        if (targetId) {
          if (targetId !== pending.newDirectoryId) throw new Error('目标目录不属于本次失败的发布');
          await checkRoot();
          if (await directoryId(target) !== targetId) throw new Error('恢复目标已改变');
          await rollbackRm(target, { recursive: true, force: true });
          if (await directoryId(target) !== null) throw new Error('未提交目录仍存在');
          cleanedPaths.push(target);
        }
        if (backup) {
          await checkRoot();
          if (await directoryId(backup.backupPath) !== originalId || await directoryId(target) !== null) {
            throw new Error('备份或目标目录已改变');
          }
          await rollbackRename(backup.backupPath, target);
          if (await directoryId(target) !== originalId || await directoryId(backup.backupPath) !== null) {
            throw new Error('原安装目录未恢复');
          }
          restoredPaths.push(target);
        }
      } catch (err) {
        failures.push(target + '：' + (err instanceof Error ? err.message : String(err)));
        unrestoredPaths.push(target);
        if (backup) retainedBackups.push(backup);
      }
    }
    if (!failures.length && pending.verifyRestored) {
      try {
        await checkRoot();
        await pending.verifyRestored();
      } catch (err) {
        failures.push('原安装信任核验失败：' + (err instanceof Error ? err.message : String(err)));
        unrestoredPaths.push(...info.unrestoredPaths);
        retainedBackups.push(...info.retainedBackups);
      }
    }
    if (failures.length) {
      pending.info = { ...info, unrestoredPaths, retainedBackups, failures };
      const recovery = structuredClone(pending.info);
      const detail = '扩展回滚未完成（原始错误：' + info.originalError + '）：' + failures.join('；') +
        '；保留备份：' + retainedBackups.map(b => b.backupPath).join(', ');
      this.currentJob = { ...this.currentJob!, rollbackRecovery: recovery, errorZh: detail };
      this.emitProgress(this.currentJob);
      throw new CustomNodeError('E_NODE_ROLLBACK_INCOMPLETE', 500, detail, recovery);
    }
    this.pendingRollback = null;
    this.currentJob = {
      ...this.currentJob!, rollbackRecovery: null, stepDetailZh: '扩展安装失败，已恢复原安装',
      errorZh: info.originalError, updatedAt: new Date(this.now()).toISOString(),
    };
    this.emitProgress(this.currentJob);
    await this.opts.onInstalledNodesChanged?.(await this.getEnabledNodeIds());
    return { restoredPaths, cleanedPaths };
  }

  private emitProgress(snap: CustomNodeJobSnapshot): void {
    const safeSnap = this.sanitizeJobForPublic(snap);
    if (safeSnap) {
      this.opts.onProgress?.(safeSnap);
    }
  }

  private pushLog(line: string, patch?: Partial<CustomNodeJobSnapshot>): void {
    if (!this.currentJob) return;
    const nextLogs = [...this.currentJob.logTail, line].slice(-MAX_LOG_LINES);
    const next: CustomNodeJobSnapshot = {
      ...this.currentJob,
      ...patch,
      logTail: nextLogs,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.currentJob = next;
    this.emitProgress(next);
  }

  private async resolveActiveSimulator(): Promise<CustomNodeSimulator | null> {
    if (this.opts.simulator) {
      await this.opts.simulator.start();
      return this.opts.simulator;
    }
    if (this.opts.resolveSimulator) {
      return await this.opts.resolveSimulator();
    }
    return null;
  }

  private buildOutboundPolicy(simOrigin?: string): OutboundPolicy {
    return buildArchivePolicy(this.opts, simOrigin);
  }

  private verifyArchiveSha256OrThrow(
    zipBytes: Buffer,
    expectedSha256: string,
    nodeLabel: string,
    sourceUrl: string,
  ): void {
    const normalizedExpected = expectedSha256.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(normalizedExpected)) {
      throw new CustomNodeError(
        'E_NODE_UNVERIFIED_DIGEST',
        422,
        `安全拦截（E_NODE_UNVERIFIED_DIGEST）：审批单缺少有效的 SHA-256 绑定摘要（${nodeLabel}）。`,
      );
    }
    const actualSha256 = createHash('sha256').update(zipBytes).digest('hex');
    const expBuf = Buffer.from(normalizedExpected, 'utf8');
    const actBuf = Buffer.from(actualSha256, 'utf8');
    if (expBuf.length !== actBuf.length || !timingSafeEqual(expBuf, actBuf)) {
      throw new CustomNodeError(
        'E_NODE_ARCHIVE_HASH_MISMATCH',
        422,
        `安全阻断（E_NODE_ARCHIVE_HASH_MISMATCH）：扩展归档「${nodeLabel}」来源（${sourceUrl}）的 SHA-256 摘要校验失败（期望 ${normalizedExpected.slice(0, 16)}…，实际 ${actualSha256.slice(0, 16)}…），已在解压前拒绝安装。`,
      );
    }
  }

  private async downloadArchiveBuffer(params: {
    readonly urls: readonly string[];
    readonly policy: OutboundPolicy;
    readonly proxyUrl: string;
    readonly signal: AbortSignal;
    readonly expectedSha256: string;
    readonly nodeLabel: string;
  }): Promise<Buffer> {
    let lastErr: unknown = null;
    for (const url of params.urls) {
      try {
        const resp = await performSafeHttpRequest({
          url,
          method: 'GET',
          policy: params.policy,
          timeoutMs: 120_000,
          connectTimeoutMs: this.opts.archiveConnectTimeoutMs ?? this.opts.connectTimeoutMs ?? 10_000,
          signal: params.signal,
          resolveProxyUrl: (target) => resolveSmartOutboundProxyUrl(target, {
            proxyUrl: params.proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader,
          }),
          ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
        });
        if (resp.status < 200 || resp.status >= 300) {
          resp.bodyStream.destroy();
          resp.dispose();
          throw new Error(`HTTP ${resp.status} when fetching ${url}`);
        }
        const archiveBytes = await readSafeStreamToBuffer(resp, MAX_ZIP_BYTES, {
          signal: params.signal, idleReadTimeoutMs: this.opts.archiveIdleTimeoutMs ?? this.opts.idleChunkTimeoutMs ?? 15_000,
        });
        // R2-08: Verify SHA-256 against the ticket-bound digest for EVERY mirror & upstream response BEFORE extraction!
        this.verifyArchiveSha256OrThrow(
          archiveBytes,
          params.expectedSha256,
          params.nodeLabel,
          url,
        );
        return archiveBytes;
      } catch (err) {
        if (params.signal.aborted || err instanceof CustomNodeError) {
          throw err;
        }
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('下载扩展节点归档包失败');
  }

  private executeInstallPipeline(
    ticket: Omit<CustomNodeInstallTicket, 'confirmationToken'>,
  ): Promise<CustomNodeJobSnapshot> {
    const owner = this;
    return executeInstallPipeline.call({
      opts: this.opts,
      now: this.now.bind(this),
      subprocessRunner: this.subprocessRunner.bind(this),
      get currentJob() { return owner.currentJob; },
      set currentJob(value: CustomNodeJobSnapshot | null) { owner.currentJob = value; },
      get pendingRollback() { return owner.pendingRollback; },
      set pendingRollback(value: PendingNodeRollback | null) { owner.pendingRollback = value; },
      resolveActiveSimulator: this.resolveActiveSimulator.bind(this),
      buildOutboundPolicy: this.buildOutboundPolicy.bind(this),
      pushLog: this.pushLog.bind(this),
      emitProgress: this.emitProgress.bind(this),
      throwIfAborted: this.throwIfAborted.bind(this),
      getEnabledNodeIds: this.getEnabledNodeIds.bind(this),
      verifyArchiveSha256OrThrow: this.verifyArchiveSha256OrThrow.bind(this),
      downloadArchiveBuffer: this.downloadArchiveBuffer.bind(this),
    }, ticket);
  }
}
