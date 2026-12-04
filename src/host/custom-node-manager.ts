import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  CURATED_CUSTOM_NODE_PACK_MAP,
  CURATED_CUSTOM_NODE_PACKS,
  isCuratedCustomNodeId,
  type CuratedCustomNodeId,
  type CuratedCustomNodePackSpec,
  type CustomNodeInstallTicket,
  type CustomNodeJobSnapshot,
  type InstalledCustomNodeStatus,
} from '../shared/index.js';

export {
  CURATED_CUSTOM_NODE_PACK_MAP,
  CURATED_CUSTOM_NODE_PACKS,
  isCuratedCustomNodeId,
};
import type { CustomNodeSimulator } from '../simulator/index.js';
import {
  BootstrapError,
  DEFAULT_BOOTSTRAP_ALLOWED_ORIGINS,
  extractZipBufferSafe,
  type BootstrapSubprocessRunner,
} from './bootstrap-provisioner.js';
import {
  isPathInsideRoot,
  performSafeHttpRequest,
  type DnsLookupFn,
  type OutboundPolicy,
} from './network-security.js';

const MB = 1024 * 1024;
const TICKET_TTL_MS = 30 * 60 * 1_000;
const MAX_ZIP_BYTES = 160 * MB;
const MAX_LOG_LINES = 80;

export type CustomNodeErrorCode =
  | 'E_NODE_NOT_WHITELISTED'
  | 'E_NODE_CONFIRMATION_REQUIRED'
  | 'E_NODE_BUSY'
  | 'E_NODE_ZIP_SLIP'
  | 'E_NODE_INSTALL_FAILED'
  | 'E_NODE_NOT_INSTALLED';

export class CustomNodeError extends Error {
  readonly code: CustomNodeErrorCode;
  readonly httpStatus: number;

  constructor(code: CustomNodeErrorCode, httpStatus: number, message: string) {
    super(message);
    this.name = 'CustomNodeError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const PROTECTED_TORCH_PACKAGES = new Set([
  'torch',
  'torchvision',
  'torchaudio',
  'rocm_sdk_core',
  'rocm_sdk_devel',
  'rocm_sdk_libraries_custom',
]);

/**
 * Strips bare `torch` / `torchvision` / `torchaudio` lines from third-party `requirements.txt`
 * and synthesizes a pip `--constraint` file locking the user's existing CUDA/ROCm PyTorch version
 * so installing community custom nodes can NEVER downgrade GPU PyTorch to CPU PyTorch!
 */
export function buildTorchPinConstraintAndFilteredReqs(
  rawRequirementsTxt: string,
  detectedTorchVersion: string | null,
): {
  readonly filteredRequirementsTxt: string;
  readonly hasRemainingRequirements: boolean;
  readonly strippedPackages: readonly string[];
  readonly constraintContent: string | null;
} {
  const keptLines: string[] = [];
  const strippedPackages: string[] = [];

  for (const rawLine of rawRequirementsTxt.split(/\r?\n/)) {
    const withoutComment = rawLine.replace(/#.*$/, '').trim();
    if (!withoutComment) continue;
    // Skip dangerous pip flags inside third-party requirements files (`--index-url`, `--extra-index-url`, `-f`, `git+`)
    if (withoutComment.startsWith('-') || /^git\+/i.test(withoutComment)) {
      strippedPackages.push(withoutComment);
      continue;
    }

    const pkgMatch = /^([a-zA-Z0-9_.-]+)/.exec(withoutComment);
    const pkgName = pkgMatch?.[1]?.toLowerCase().replace(/-/g, '_') ?? '';
    if (PROTECTED_TORCH_PACKAGES.has(pkgName)) {
      strippedPackages.push(pkgName);
      continue;
    }
    keptLines.push(withoutComment);
  }

  const cleanVer = detectedTorchVersion?.trim() ?? '';
  const constraintContent = cleanVer.length > 0 ? `torch==${cleanVer}\n` : null;

  return {
    filteredRequirementsTxt: keptLines.length > 0 ? `${keptLines.join('\n')}\n` : '',
    hasRemainingRequirements: keptLines.length > 0,
    strippedPackages,
    constraintContent,
  };
}

async function defaultSubprocessRunner(params: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly onLine?: (line: string) => void;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(params.command, [...params.args], {
      cwd: params.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const forward = (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) params.onLine?.(trimmed);
      }
    };
    child.stdout?.on('data', forward);
    child.stderr?.on('data', forward);
    const onAbort = () => {
      child.kill();
    };
    params.signal.addEventListener('abort', onAbort, { once: true });
    child.once('error', (err) => {
      params.signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.once('close', (code) => {
      params.signal.removeEventListener('abort', onAbort);
      if (code === 0) {
        resolve();
      } else {
        reject(
          new CustomNodeError(
            'E_NODE_INSTALL_FAILED',
            500,
            `扩展节点依赖安装失败（exit=${String(code)}）`,
          ),
        );
      }
    });
  });
}

interface StoredCustomNodeTicket {
  readonly ticket: CustomNodeInstallTicket;
  readonly tokenBytes: Buffer;
  readonly expiresAtMs: number;
}

export interface CustomNodeManagerOptions {
  readonly getTargetEnvironment: () => {
    readonly simulatorMode: 'disabled' | 'rx9070xt_twin';
    readonly comfyCodeDir: string;
    readonly customNodesDir: string;
    readonly pythonExecPath: string;
    readonly pythonExists: boolean;
    readonly detectedTorchVersion: string | null;
    readonly proxyUrl: string;
  };
  readonly queryRuntimeObjectInfo?: () => Promise<Readonly<Record<string, unknown>> | null>;
  readonly onInstalledNodesChanged?: (enabledIds: readonly CuratedCustomNodeId[]) => Promise<void> | void;
  readonly onProgress?: (snapshot: CustomNodeJobSnapshot) => void;
  readonly simulator?: CustomNodeSimulator;
  readonly resolveSimulator?: () => Promise<CustomNodeSimulator | null>;
  readonly subprocessRunner?: BootstrapSubprocessRunner;
  readonly dnsLookup?: DnsLookupFn;
  readonly allowedOutboundOrigins?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly pypiIndexUrl?: string;
  readonly now?: () => number;
}

export class CustomNodeManager {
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
    return this.currentJob;
  }

  sanitizeJobForAgent(job: CustomNodeJobSnapshot | null): CustomNodeJobSnapshot | null {
    if (!job) return null;
    if (!job.ticket) return job;
    const { confirmationToken: _stripped, ...safeTicket } = job.ticket;
    return {
      ...job,
      ticket: safeTicket,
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
          ? spec.verifyNodeClasses.every((cls) => Object.prototype.hasOwnProperty.call(objectInfo, cls))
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
    const all = await this.listNodes();
    return all.filter((n) => n.state === 'installed_enabled').map((n) => n.nodeId);
  }

  async prepareInstall(params: {
    readonly selectedNodes: readonly unknown[];
    readonly origin?: 'ui' | 'agent_tool';
  }): Promise<CustomNodeJobSnapshot> {
    if (this.currentJob?.status === 'running') {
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
    const nowMs = this.now();
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + TICKET_TTL_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const ticketId = `cnode_${randomBytes(8).toString('hex')}`;
    const confirmationToken = randomBytes(24).toString('hex');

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
      estimatedTotalBytes,
      confirmationRequired: true,
      confirmationToken,
      issuedAt,
      expiresAt,
    };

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

    this.currentJob = snapshot;
    this.emitProgress(origin === 'agent_tool' ? this.sanitizeJobForAgent(snapshot)! : snapshot);
    return snapshot;
  }

  async startApprovedInstall(params: {
    readonly ticketId: string;
    readonly confirmationToken: string;
    readonly userConfirmed: boolean;
  }): Promise<CustomNodeJobSnapshot> {
    if (this.currentJob?.status === 'running') {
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

  async toggleNode(params: {
    readonly nodeId: unknown;
    readonly enabled: boolean;
  }): Promise<readonly InstalledCustomNodeStatus[]> {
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

  private emitProgress(snap: CustomNodeJobSnapshot): void {
    this.opts.onProgress?.(snap);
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
    const origins = new Set<string>(
      this.opts.allowedOutboundOrigins ?? DEFAULT_BOOTSTRAP_ALLOWED_ORIGINS,
    );
    if (simOrigin) {
      origins.add(new URL(simOrigin).origin);
    }
    return {
      allowedOrigins: origins,
      ...(this.opts.dnsLookup ? { dnsLookup: this.opts.dnsLookup } : {}),
    };
  }

  private async downloadArchiveBuffer(params: {
    readonly urls: readonly string[];
    readonly policy: OutboundPolicy;
    readonly proxyUrl: string;
    readonly signal: AbortSignal;
  }): Promise<Buffer> {
    let lastErr: unknown = null;
    for (const url of params.urls) {
      try {
        const resp = await performSafeHttpRequest({
          url,
          method: 'GET',
          policy: params.policy,
          timeoutMs: 30_000,
          signal: params.signal,
          ...(params.proxyUrl ? { proxyUrl: params.proxyUrl } : {}),
          ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
        });
        if (resp.status < 200 || resp.status >= 300) {
          resp.bodyStream.destroy();
          resp.dispose();
          throw new Error(`HTTP ${resp.status} when fetching ${url}`);
        }
        const chunks: Buffer[] = [];
        let total = 0;
        try {
          for await (const chunk of resp.bodyStream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > MAX_ZIP_BYTES) {
              throw new Error(`Archive exceeds ${MAX_ZIP_BYTES} byte limit`);
            }
            chunks.push(buf);
          }
        } finally {
          resp.dispose();
        }
        return Buffer.concat(chunks);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('下载扩展节点归档包失败');
  }

  private async executeInstallPipeline(
    ticket: Omit<CustomNodeInstallTicket, 'confirmationToken'>,
  ): Promise<CustomNodeJobSnapshot> {
    const abortCtrl = new AbortController();
    const env = this.opts.getTargetEnvironment();
    const sim = await this.resolveActiveSimulator();
    const simOrigin = sim?.baseUrl || undefined;
    const simUrlMap = sim?.buildUrlMap();
    const policy = this.buildOutboundPolicy(simOrigin);
    const proxyUrl = simOrigin ? '' : env.proxyUrl.trim();
    const pypiIndex = this.opts.pypiIndexUrl ?? 'https://pypi.tuna.tsinghua.edu.cn/simple';

    const baseCustomNodesDir = path.resolve(ticket.customNodesDir);
    const stagingParent = path.join(os.tmpdir(), `dsh-cnode-stage-${ticket.ticketId}`);

    try {
      await mkdir(baseCustomNodesDir, { recursive: true });
      await mkdir(stagingParent, { recursive: true });

      const totalCount = ticket.selectedNodes.length;
      for (let i = 0; i < totalCount; i += 1) {
        const nodeId = ticket.selectedNodes[i]!;
        const spec = CURATED_CUSTOM_NODE_PACK_MAP[nodeId];
        const basePct = Math.round((i / totalCount) * 85) + 8;

        this.pushLog(`正在下载锁定版本归档：${spec.titleZh} (${spec.pinnedTag})`, {
          activeNodeId: nodeId,
          overallPercent: basePct,
          stepDetailZh: `正在下载 ${spec.dirName} (${spec.pinnedTag})…`,
        });

        const candidateUrls = simUrlMap
          ? [simUrlMap[nodeId]]
          : [spec.domesticZipUrl, spec.fallbackZipUrl];
        const zipBytes = await this.downloadArchiveBuffer({
          urls: candidateUrls,
          policy,
          proxyUrl,
          signal: abortCtrl.signal,
        });

        const nodeStageDir = path.join(stagingParent, spec.dirName);
        await mkdir(nodeStageDir, { recursive: true });

        try {
          await extractZipBufferSafe(zipBytes, nodeStageDir, { stripSingleTopFolder: true });
        } catch (zipErr) {
          if (zipErr instanceof BootstrapError && zipErr.code === 'E_BOOTSTRAP_ZIP_SLIP') {
            throw new CustomNodeError(
              'E_NODE_ZIP_SLIP',
              422,
              `Zip-Slip 路径穿越安全阻断（${spec.dirName}）：${zipErr.message}`,
            );
          }
          throw zipErr;
        }

        // Inspect requirements.txt & enforce Torch Pin Constraint Lock!
        const reqFilePath = path.join(nodeStageDir, 'requirements.txt');
        if (existsSync(reqFilePath)) {
          const rawReqTxt = await readFile(reqFilePath, 'utf8');
          const torchGuarded = buildTorchPinConstraintAndFilteredReqs(
            rawReqTxt,
            ticket.detectedTorchVersion,
          );
          if (torchGuarded.strippedPackages.length > 0) {
            this.pushLog(
              `🛡 Torch 防覆盖锁已剥离危险重装项 [${torchGuarded.strippedPackages.join(', ')}]（保护本机 GPU 版 PyTorch）`,
            );
          }

          if (torchGuarded.hasRemainingRequirements) {
            const filteredReqPath = path.join(stagingParent, `${spec.dirName}.filtered-reqs.txt`);
            await writeFile(filteredReqPath, torchGuarded.filteredRequirementsTxt, 'utf8');

            const pipArgs: string[] = [
              '-m',
              'pip',
              'install',
              '-r',
              filteredReqPath,
              '--upgrade-strategy',
              'only-if-needed',
              '-i',
              pypiIndex,
            ];

            if (torchGuarded.constraintContent) {
              const constraintPath = path.join(stagingParent, `${spec.dirName}.torch-lock.txt`);
              await writeFile(constraintPath, torchGuarded.constraintContent, 'utf8');
              pipArgs.push('-c', constraintPath);
            }

            if (env.simulatorMode !== 'rx9070xt_twin' || Boolean(this.opts.subprocessRunner)) {
              const pyCmd =
                ticket.pythonExecPath || (process.platform === 'win32' ? 'python.exe' : 'python3');
              this.pushLog(`正在安装 ${spec.dirName} 受限依赖（带 Torch 锁版本保护）…`, {
                overallPercent: basePct + Math.round(40 / totalCount),
                stepDetailZh: `正在为 ${spec.dirName} 安装受控 Python 依赖…`,
              });
              await this.subprocessRunner({
                command: pyCmd,
                args: pipArgs,
                cwd: nodeStageDir,
                signal: abortCtrl.signal,
                onLine: (l) => this.pushLog(l),
              });
            } else {
              this.pushLog(`✓ [零显存沙盒] 已核验 ${spec.dirName} 依赖与 Torch 约束锁`);
            }
          }
        }

        // Atomically replace into `<customNodesDir>/<dirName>`
        const finalDest = path.join(baseCustomNodesDir, spec.dirName);
        const disabledSibling = path.join(baseCustomNodesDir, `${spec.dirName}.disabled`);
        if (!isPathInsideRoot(baseCustomNodesDir, finalDest)) {
          throw new CustomNodeError('E_NODE_ZIP_SLIP', 422, '目标扩展目录越界，已拒绝写入。');
        }
        await rm(disabledSibling, { recursive: true, force: true }).catch(() => {});
        await rm(finalDest, { recursive: true, force: true }).catch(() => {});
        await rename(nodeStageDir, finalDest);

        this.pushLog(`✓ 扩展节点包安装就绪：${spec.titleZh}`);
      }

      const enabledIds = await this.getEnabledNodeIds();
      await this.opts.onInstalledNodesChanged?.(enabledIds);

      const doneSnap: CustomNodeJobSnapshot = {
        ...this.currentJob!,
        status: 'completed',
        activeNodeId: null,
        overallPercent: 100,
        stepDetailZh: `已完成 ${ticket.selectedNodes.length} 个扩展节点包安全安装`,
        errorZh: null,
        updatedAt: new Date(this.now()).toISOString(),
      };
      this.currentJob = doneSnap;
      this.emitProgress(doneSnap);
      return doneSnap;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const failedSnap: CustomNodeJobSnapshot = {
        ...this.currentJob!,
        status: 'failed',
        activeNodeId: null,
        stepDetailZh: '扩展节点安装中止',
        errorZh: errMsg,
        logTail: [...(this.currentJob?.logTail ?? []), `✗ ${errMsg}`].slice(-MAX_LOG_LINES),
        updatedAt: new Date(this.now()).toISOString(),
      };
      this.currentJob = failedSnap;
      this.emitProgress(failedSnap);
      if (err instanceof CustomNodeError) {
        throw err;
      }
      throw new CustomNodeError('E_NODE_INSTALL_FAILED', 500, errMsg);
    } finally {
      await rm(stagingParent, { recursive: true, force: true }).catch(() => {});
    }
  }
}
