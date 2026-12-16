import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CURATED_CUSTOM_NODE_PACK_MAP,
  type CuratedCustomNodeId,
  type CustomNodeInstallTicket,
  type CustomNodeJobSnapshot,
  type CustomNodeRollbackBackupEntry,
  type CustomNodeRollbackRecoveryInfo,
} from '../../shared/index.js';
import { type CustomNodeSimulator } from '../../simulator/index.js';
import {
  BootstrapError,
  buildGithubArchiveCandidateUrls,
  pipEnvironment,
  PIP_FLAGS,
  resolveSmartOutboundProxyUrl,
  extractZipBufferSafe,
  type BootstrapSubprocessRunner,
} from '../bootstrap-provisioner.js';
import { canonicalTmpdir, isPathInsideRoot, performSafeHttpRequest, type OutboundPolicy } from '../network-security.js';
import {
  assertExecutableManifestExactMatch,
  buildVerifiedExtensionTrustRecord,
  collectExecutableSourceManifestForDirectory,
  computeExecutableSourceManifestFromZipBuffer,
  type ExecutionTrustContext,
  type VerifiedExtensionTrustRecord,
  upsertVerifiedExtensionTrustRecord,
  validateLocalFilesystemPath,
  verifyTrustedComfyLayout,
  verifyTrustedPythonInterpreter,
} from '../env-security.js';
import {
  MAX_PIP_ARTIFACT_BYTES,
  MAX_LOG_LINES,
  VERIFIED_PACK_RECEIPT_FILENAME,
  CustomNodeError,
  type CustomNodeManagerOptions,
  type PendingNodeRollback,
  directoryId,
} from './contract.js';
import {
  isGpuStackPackage,
  normalizePipPackageName,
  buildTorchPinConstraintAndFilteredReqs,
  validatePipInstallPlanJson,
  defaultSubprocessRunner,
} from './pip-policy.js';

const MB = 1024 * 1024;

interface InstallContext {
  readonly opts: CustomNodeManagerOptions;
  readonly now: () => number;
  readonly subprocessRunner: BootstrapSubprocessRunner;
  currentJob: CustomNodeJobSnapshot | null;
  pendingRollback: PendingNodeRollback | null;
  resolveActiveSimulator(): Promise<CustomNodeSimulator | null>;
  buildOutboundPolicy(simOrigin?: string): OutboundPolicy;
  pushLog(line: string, patch?: Partial<CustomNodeJobSnapshot>): void;
  emitProgress(snap: CustomNodeJobSnapshot): void;
  throwIfAborted(signal?: AbortSignal): void;
  getEnabledNodeIds(): Promise<readonly CuratedCustomNodeId[]>;
  verifyArchiveSha256OrThrow(zipBytes: Buffer, expectedSha256: string, nodeLabel: string, sourceUrl: string): void;
  downloadArchiveBuffer(params: {
    readonly urls: readonly string[];
    readonly policy: OutboundPolicy;
    readonly proxyUrl: string;
    readonly signal: AbortSignal;
    readonly expectedSha256: string;
    readonly nodeLabel: string;
  }): Promise<Buffer>;
}

/** Private installation path: reached only after the manager consumes its single-use ticket. */
export async function executeInstallPipeline(
  this: InstallContext,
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
  const stagingParent = path.join(canonicalTmpdir(), `dsh-cnode-stage-${ticket.ticketId}`);

  try {
    await mkdir(baseCustomNodesDir, { recursive: true });
    await mkdir(stagingParent, { recursive: true });

    const sessionAuthorizedExtensions: VerifiedExtensionTrustRecord[] = [];
    const buildMergedNodeTrustContext = (): ExecutionTrustContext | undefined => {
      if (!this.opts.trustContext && !this.opts.dshHome && sessionAuthorizedExtensions.length === 0) {
        return undefined;
      }
      return {
        ...this.opts.trustContext,
        ...(this.opts.dshHome && !this.opts.trustContext?.dshHome
          ? { dshHome: this.opts.dshHome }
          : {}),
        ...(sessionAuthorizedExtensions.length > 0
          ? {
              trustRecords: [
                ...(this.opts.trustContext?.trustRecords ?? []),
                ...sessionAuthorizedExtensions,
              ],
            }
          : {}),
      };
    };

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

      const expectedBinding = ticket.pinnedArchives?.[nodeId];
      if (!expectedBinding || !/^[a-f0-9]{64}$/i.test(expectedBinding.archiveSha256)) {
        throw new CustomNodeError(
          'E_NODE_UNVERIFIED_DIGEST',
          422,
          `安全拦截（E_NODE_UNVERIFIED_DIGEST）：审批单缺少扩展「${spec.titleZh}」的可信 SHA-256 摘要绑定，拒绝下载与解压。`,
        );
      }

      const candidateUrls = simUrlMap
        ? [simUrlMap[nodeId]]
        : buildGithubArchiveCandidateUrls(spec.fallbackZipUrl, {
            domesticPreferred: true, customMirrorPrefix: this.opts.getGithubMirrorPrefix?.(),
          });
      const zipBytes = await this.downloadArchiveBuffer({
        urls: candidateUrls,
        policy,
        proxyUrl,
        signal: abortCtrl.signal,
        expectedSha256: expectedBinding.archiveSha256,
        nodeLabel: `${spec.dirName}@${expectedBinding.pinnedTag}`,
      });

      // Defense-in-depth re-check right before safe extraction
      this.verifyArchiveSha256OrThrow(
        zipBytes,
        expectedBinding.archiveSha256,
        `${spec.dirName}@${expectedBinding.pinnedTag}`,
        candidateUrls[0] ?? spec.fallbackZipUrl,
      );

      // W3R5-01: Derive the expected executable source manifest directly from the verified archive in memory!
      const expectedArchiveExtManifest =
        env.simulatorMode !== 'rx9070xt_twin'
          ? computeExecutableSourceManifestFromZipBuffer(zipBytes, {
              stripSingleTopFolder: true,
              excludeCustomNodeSubdirs: false,
            })
          : null;

      const nodeStageDir = path.join(stagingParent, spec.dirName);

      try {
        await extractZipBufferSafe(zipBytes, nodeStageDir, {
          stripSingleTopFolder: true,
          trustedRootDir: stagingParent,
        });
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

      // Inspect requirements.txt & enforce PEP 508 source safety + mandatory GPU Torch Lock + dry-run plan verification (R2-20)!
      const reqFilePath = path.join(nodeStageDir, 'requirements.txt');
      if (existsSync(reqFilePath)) {
        const rawReqTxt = await readFile(reqFilePath, 'utf8');
        const pyCmd =
          ticket.pythonExecPath || (process.platform === 'win32' ? 'python.exe' : 'python3');
        const mergedNodeTrustCtx = buildMergedNodeTrustContext();
        let verifiedPyCmd = pyCmd;
        if (env.simulatorMode !== 'rx9070xt_twin') {
          const verifiedPy = await verifyTrustedPythonInterpreter({
            pythonExecPath: pyCmd,
            comfyInstallDir: ticket.comfyCodeDir,
            ...(this.opts.dshHome ? { dshHome: this.opts.dshHome } : {}),
            ...(mergedNodeTrustCtx ? { trustContext: mergedNodeTrustCtx } : {}),
          });
          verifiedPyCmd = verifiedPy.pythonExecPath;
        }

        // Resolve existing GPU stack versions before validating requirements & install plan
        const lockedGpuStack: Record<string, string> = {};
        if (ticket.detectedTorchVersion?.trim()) {
          lockedGpuStack.torch = ticket.detectedTorchVersion.trim();
        }
        if (this.opts.gpuStackProbe) {
          const probed = await this.opts.gpuStackProbe(verifiedPyCmd).catch(() => ({}));
          for (const [k, v] of Object.entries(probed)) {
            const norm = normalizePipPackageName(k);
            if (isGpuStackPackage(norm) && typeof v === 'string' && v.trim()) {
              lockedGpuStack[norm] = v.trim();
            }
          }
        } else if (
          !lockedGpuStack.torch &&
          env.simulatorMode !== 'rx9070xt_twin' &&
          !this.opts.subprocessRunner
        ) {
          // Probe live Python environment for installed GPU stack versions
          const probeLines: string[] = [];
          await defaultSubprocessRunner({
            command: verifiedPyCmd,
            args: [
              '-c',
              'import importlib.metadata as m, json; pkgs=["torch","torchvision","torchaudio","rocm-sdk-core","rocm-sdk-devel","rocm-sdk-libraries-custom"]; out={}; [out.__setitem__(p, m.version(p)) for p in pkgs if any(d.metadata.get("Name","").lower().replace("_","-")==p for d in m.distributions())]; print(json.dumps(out))',
            ],
            cwd: nodeStageDir,
            signal: abortCtrl.signal,
            onLine: (l) => probeLines.push(l),
          }).catch(() => {});
          try {
            const lastJson = probeLines[probeLines.length - 1] ?? '{}';
            const parsedStack = JSON.parse(lastJson) as Record<string, unknown>;
            for (const [k, v] of Object.entries(parsedStack)) {
              const norm = normalizePipPackageName(k);
              if (isGpuStackPackage(norm) && typeof v === 'string' && v.trim()) {
                lockedGpuStack[norm] = v.trim();
              }
            }
          } catch {
            // treat unparseable probe output as unconfirmed
          }
        }

        const torchGuarded = buildTorchPinConstraintAndFilteredReqs(
          rawReqTxt,
          lockedGpuStack.torch ?? null,
          lockedGpuStack,
        );
        if (torchGuarded.rejectedDirectSources.length > 0) {
          throw new CustomNodeError(
            'E_NODE_UNSAFE_REQUIREMENT_SOURCE',
            422,
            `安全阻断（E_NODE_UNSAFE_REQUIREMENT_SOURCE）：扩展「${spec.dirName}」的 requirements.txt 包含未批准的直接 URL/VCS/本地来源依赖 [${torchGuarded.rejectedDirectSources.join(', ')}]，已终止安装。`,
          );
        }
        if (torchGuarded.strippedPackages.length > 0) {
          this.pushLog(
            `Torch 防覆盖锁已剥离危险重装项 [${torchGuarded.strippedPackages.join(', ')}]（保护本机 GPU 版 PyTorch）`,
          );
        }

        if (torchGuarded.hasRemainingRequirements) {
          const shouldExecutePip =
            env.simulatorMode !== 'rx9070xt_twin' || Boolean(this.opts.subprocessRunner);
          if (shouldExecutePip && (!lockedGpuStack.torch || !torchGuarded.constraintContent)) {
            throw new CustomNodeError(
              'E_NODE_TORCH_LOCK_REQUIRED',
              422,
              `安全阻断（E_NODE_TORCH_LOCK_REQUIRED）：无法确认本机 GPU 版 PyTorch 版本（detectedTorchVersion 为空且探测失败），禁止在无 Torch 锁保护下执行 pip 依赖安装。`,
            );
          }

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
            ...PIP_FLAGS,
          ];

          if (torchGuarded.constraintContent) {
            const constraintPath = path.join(stagingParent, `${spec.dirName}.torch-lock.txt`);
            await writeFile(constraintPath, torchGuarded.constraintContent, 'utf8');
            pipArgs.push('-c', constraintPath);
          }

          if (shouldExecutePip) {
            // R2-20: ALWAYS execute dry-run plan review (for BOTH default AND injected subprocessRunner!),
            // bind the complete approved artifact set to exact versions & SHA-256 digests, download & hash-verify
            // every artifact locally, and execute real install strictly offline (`--no-index --no-deps --require-hashes`)!
            const planReportPath = path.join(stagingParent, `${spec.dirName}.pip-plan.json`);
            const dryRunArgs = [
              '-m',
              'pip',
              'install',
              '--dry-run',
              '--only-binary=:all:',
              '--report',
              planReportPath,
              ...pipArgs.slice(3),
            ];
            if (this.opts.pipDryRunPlanRunner) {
              await this.opts.pipDryRunPlanRunner({
                command: verifiedPyCmd,
                env: pipEnvironment(pypiIndex, { proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader }),
                args: dryRunArgs,
                reportPath: planReportPath,
                cwd: nodeStageDir,
                signal: abortCtrl.signal,
              });
            } else {
              await this.subprocessRunner({
                command: verifiedPyCmd,
                env: pipEnvironment(pypiIndex, { proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader }),
                args: dryRunArgs,
                cwd: nodeStageDir,
                signal: abortCtrl.signal,
                onLine: (l) => this.pushLog(l),
              });
            }
            if (!existsSync(planReportPath)) {
              throw new CustomNodeError(
                'E_NODE_TORCH_PLAN_CONFLICT',
                422,
                `安全阻断（E_NODE_TORCH_PLAN_CONFLICT）：pip dry-run 未生成安装计划报告，无法证实 GPU 版 Torch 保持原版本与制品摘要，已终止安装。`,
              );
            }
            const planJsonText = await readFile(planReportPath, 'utf8');
            const approvedArtifacts = validatePipInstallPlanJson({
              reportJsonText: planJsonText,
              lockedGpuStack,
              allowedIndexUrl: pypiIndex,
              ...(this.opts.allowedOutboundOrigins
                ? { allowedOrigins: this.opts.allowedOutboundOrigins }
                : {}),
            });

            if (approvedArtifacts.length > 0) {
              const localArtifactsDir = path.join(
                stagingParent,
                `${spec.dirName}.verified-artifacts`,
              );
              await mkdir(localArtifactsDir, { recursive: true });

              const pipAllowedOrigins = new Set<string>([
                'https://pypi.org',
                'https://files.pythonhosted.org',
                ...(this.opts.allowedOutboundOrigins ?? []),
              ]);
              try {
                pipAllowedOrigins.add(new URL(pypiIndex).origin);
              } catch {
                // ignore malformed index URL
              }
              const pipDownloadPolicy: OutboundPolicy = {
                allowedOrigins: pipAllowedOrigins,
                ...(this.opts.dnsLookup ? { dnsLookup: this.opts.dnsLookup } : {}),
              };

              const lockLines: string[] = [];
              for (const artifact of approvedArtifacts) {
                this.throwIfAborted(abortCtrl.signal);
                const resp = await performSafeHttpRequest({
                  url: artifact.url,
                  method: 'GET',
                  policy: pipDownloadPolicy,
                  timeoutMs: 300_000,
                  signal: abortCtrl.signal,
                  resolveProxyUrl: (target) => resolveSmartOutboundProxyUrl(target, {
                    proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader,
                  }),
                  ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
                });
                let artifactBytes: Buffer;
                try {
                  if (resp.status !== 200) {
                    throw new CustomNodeError(
                      'E_NODE_INSTALL_FAILED',
                      502,
                      `下载已批准依赖制品「${artifact.filename}」失败（HTTP ${resp.status}），已终止真实安装。`,
                    );
                  }
                  const chunks: Buffer[] = [];
                  let totalBytes = 0;
                  for await (const rawChunk of resp.bodyStream) {
                    this.throwIfAborted(abortCtrl.signal);
                    const buf = Buffer.isBuffer(rawChunk)
                      ? rawChunk
                      : Buffer.from(rawChunk as Uint8Array);
                    totalBytes += buf.length;
                    if (totalBytes > MAX_PIP_ARTIFACT_BYTES) {
                      throw new CustomNodeError(
                        'E_NODE_INSTALL_FAILED',
                        413,
                        `依赖制品「${artifact.filename}」超过 ${Math.round(MAX_PIP_ARTIFACT_BYTES / MB)}MB 安全上限，已终止安装。`,
                      );
                    }
                    chunks.push(buf);
                  }
                  artifactBytes = Buffer.concat(chunks);
                } finally {
                  resp.bodyStream.destroy();
                  resp.dispose();
                }

                const actualSha = createHash('sha256').update(artifactBytes).digest('hex');
                const expBuf = Buffer.from(artifact.sha256, 'utf8');
                const actBuf = Buffer.from(actualSha, 'utf8');
                if (expBuf.length !== actBuf.length || !timingSafeEqual(expBuf, actBuf)) {
                  throw new CustomNodeError(
                    'E_NODE_ARCHIVE_HASH_MISMATCH',
                    422,
                    `安全阻断（E_NODE_ARCHIVE_HASH_MISMATCH）：依赖制品「${artifact.name}==${artifact.version}」（${artifact.filename}）在计划审查后来源内容发生变化，SHA-256 摘要不一致（期望 ${artifact.sha256.slice(0, 16)}…，实际 ${actualSha.slice(0, 16)}…），已中止安装（零真实安装）。`,
                  );
                }

                const stagedArtifactPath = path.join(localArtifactsDir, artifact.filename);
                if (!isPathInsideRoot(localArtifactsDir, stagedArtifactPath, { allowEqual: false })) {
                  throw new CustomNodeError(
                    'E_NODE_ZIP_SLIP',
                    422,
                    `依赖制品路径越界（${artifact.filename}），已终止安装。`,
                  );
                }
                await writeFile(stagedArtifactPath, artifactBytes);
                lockLines.push(`${artifact.name}==${artifact.version} --hash=sha256:${artifact.sha256}`);
              }

              const verifiedLockPath = path.join(
                stagingParent,
                `${spec.dirName}.verified-lock.txt`,
              );
              await writeFile(verifiedLockPath, `${lockLines.join('\n')}\n`, 'utf8');

              const offlineInstallArgs: string[] = [
                '-m',
                'pip',
                'install',
                '--only-binary=:all:',
                '--no-index',
                '--no-deps',
                '--find-links',
                localArtifactsDir,
                '--require-hashes',
                '-r',
                verifiedLockPath,
                ...PIP_FLAGS,
              ];

              this.pushLog(`正在从本地已核验摘要制品离线安装 ${spec.dirName} 依赖（禁止联网重解析）…`, {
                overallPercent: basePct + Math.round(40 / totalCount),
                stepDetailZh: `正在为 ${spec.dirName} 离线安装已核验依赖…`,
              });
              if (env.simulatorMode !== 'rx9070xt_twin') {
                const reVerifiedPy = await verifyTrustedPythonInterpreter({
                  pythonExecPath: verifiedPyCmd,
                  comfyInstallDir: ticket.comfyCodeDir,
                  ...(this.opts.dshHome ? { dshHome: this.opts.dshHome } : {}),
                  ...(mergedNodeTrustCtx ? { trustContext: mergedNodeTrustCtx } : {}),
                });
                verifiedPyCmd = reVerifiedPy.pythonExecPath;
              }
              await this.subprocessRunner({
                command: verifiedPyCmd,
                env: pipEnvironment('', {}),
                args: offlineInstallArgs,
                cwd: nodeStageDir,
                signal: abortCtrl.signal,
                onLine: (l) => this.pushLog(l),
              });
            }
          } else {
            this.pushLog(`✓ [零显存沙盒] 已核验 ${spec.dirName} 依赖与 Torch 约束锁`);
          }
        }
      }

      // Atomically replace into `<customNodesDir>/<dirName>` after rejecting any symlink/junction at destination
      const baseSt = await lstat(baseCustomNodesDir);
      if (baseSt.isSymbolicLink() || !baseSt.isDirectory()) {
        throw new CustomNodeError(
          'E_NODE_ZIP_SLIP',
          422,
          '目标 custom_nodes 目录为符号链接或目录联接，已拒绝写入。',
        );
      }
      const finalDest = path.join(baseCustomNodesDir, spec.dirName);
      const disabledSibling = path.join(baseCustomNodesDir, `${spec.dirName}.disabled`);
      if (!isPathInsideRoot(baseCustomNodesDir, finalDest)) {
        throw new CustomNodeError('E_NODE_ZIP_SLIP', 422, '目标扩展目录越界，已拒绝写入。');
      }
      for (const checkTarget of [finalDest, disabledSibling]) {
        try {
          const st = await lstat(checkTarget);
          if (st.isSymbolicLink()) {
            throw new CustomNodeError(
              'E_NODE_ZIP_SLIP',
              422,
              `目标扩展目录路径为符号链接或目录联接（${checkTarget}），已拒绝写入。`,
            );
          }
        } catch (err) {
          if (err instanceof CustomNodeError) throw err;
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        }
      }
      // R2-25: Persist verified pinned installation receipt inside staged dir before atomic publish
      await writeFile(
        path.join(nodeStageDir, VERIFIED_PACK_RECEIPT_FILENAME),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            nodeId: spec.nodeId,
            pinnedTag: expectedBinding.pinnedTag,
            pinnedCommit: spec.pinnedCommit,
            trustedArchiveSha256: expectedBinding.archiveSha256.trim().toLowerCase(),
            installedAt: new Date(this.now()).toISOString(),
          },
          null,
          2,
        )}\n`,
        'utf8',
      );

      // W3R-01 / W3R5-01:
      // 1) Cross-check staged executable source tree against the expected manifest derived from the verified archive BEFORE publish!
      // 2) Re-verify official executable source manifest & existing authorized extensions right BEFORE touching `finalDest`!
      // 3) Back up any existing `finalDest` / `disabledSibling` so publish or credential-write failures atomically restore the previous installation!
      const publishRename = this.opts.publishOps?.rename ?? rename;
      const rollbackRm = this.opts.publishOps?.rollbackRm ?? rm;
      const rollbackRename = this.opts.publishOps?.rollbackRename ?? rename;
      const persistExtRecord =
        this.opts.publishOps?.upsertExtensionTrustRecord ?? upsertVerifiedExtensionTrustRecord;

      const publishWithBackupRollback = async (
        afterPublish?: () => Promise<void>,
        verifyRestored?: () => Promise<void>,
      ): Promise<void> => {
        const bakSuffix = `bak-${randomBytes(4).toString('hex')}.disabled`;
        const backupFinalDest = path.join(baseCustomNodesDir, `.${spec.dirName}.${bakSuffix}`);
        const backupDisabledSibling = path.join(baseCustomNodesDir, `.${spec.dirName}.dis.${bakSuffix}`);
        await validateLocalFilesystemPath(baseCustomNodesDir, {
          labelZh: '扩展安装目录', requireExists: true, expectKind: 'dir',
        });
        const rootId = await directoryId(baseCustomNodesDir);
        const newDirectoryId = await directoryId(nodeStageDir);
        if (!rootId || !newDirectoryId) throw new Error('扩展发布目录已改变');
        const backupIds = new Map<string, string>();
        let backedUpFinal = false;
        let backedUpDisabled = false;
        let publishedNewIntoPlace = false;

        try {
          const disabledSiblingId = await directoryId(disabledSibling);
          if (disabledSiblingId) {
            backupIds.set(backupDisabledSibling, disabledSiblingId);
            await rename(disabledSibling, backupDisabledSibling);
            backedUpDisabled = true;
          }
          const finalDestId = await directoryId(finalDest);
          if (finalDestId) {
            backupIds.set(backupFinalDest, finalDestId);
            await rename(finalDest, backupFinalDest);
            backedUpFinal = true;
          }
          await publishRename(nodeStageDir, finalDest);
          publishedNewIntoPlace = true;

          if (afterPublish) {
            await afterPublish();
          }

          // Commit succeeded -> clean up backup snapshots (log warning if cleanup is delayed)
          if (backedUpFinal) {
            await rm(backupFinalDest, { recursive: true, force: true }).catch((cleanErr) => {
              this.pushLog(
                `! 新版已提交，清理旧备份目录「${backupFinalDest}」失败：${cleanErr instanceof Error ? cleanErr.message : String(cleanErr)}`,
              );
            });
          }
          if (backedUpDisabled) {
            await rm(backupDisabledSibling, { recursive: true, force: true }).catch((cleanErr) => {
              this.pushLog(
                `! 新版已提交，清理停用备份目录「${backupDisabledSibling}」失败：${cleanErr instanceof Error ? cleanErr.message : String(cleanErr)}`,
              );
            });
          }
        } catch (pubErr) {
          // W3R6-02: Never swallow rollback errors — verify every cleanup & restore step and
          // explicitly report unrestored directories and retained backups so failures are retryable!
          const originalError = pubErr instanceof Error ? pubErr.message : String(pubErr);
          const unrestoredPaths: string[] = [];
          const retainedBackups: CustomNodeRollbackBackupEntry[] = [];
          const rollbackFailures: string[] = [];

          let finalDestStillOccupied = false;
          if (publishedNewIntoPlace && existsSync(finalDest)) {
            try {
              await rollbackRm(finalDest, { recursive: true, force: true });
              if (existsSync(finalDest)) {
                throw new Error('目录清理后仍存在于磁盘');
              }
            } catch (rmErr) {
              finalDestStillOccupied = true;
              const msg = rmErr instanceof Error ? rmErr.message : String(rmErr);
              rollbackFailures.push(`清理未提交新目录「${finalDest}」失败（${msg}）`);
              if (!backedUpFinal) {
                unrestoredPaths.push(finalDest);
              }
            }
          }

          if (backedUpFinal) {
            if (finalDestStillOccupied || existsSync(finalDest)) {
              unrestoredPaths.push(finalDest);
              retainedBackups.push({ backupPath: backupFinalDest, targetPath: finalDest });
              rollbackFailures.push(
                `目标目录「${finalDest}」仍被占用，未能恢复旧安装，旧安装已保留于备份目录「${backupFinalDest}」`,
              );
            } else {
              try {
                await rollbackRename(backupFinalDest, finalDest);
                if (!existsSync(finalDest) || existsSync(backupFinalDest)) {
                  throw new Error('恢复重命名后目录状态异常');
                }
              } catch (renErr) {
                const msg = renErr instanceof Error ? renErr.message : String(renErr);
                unrestoredPaths.push(finalDest);
                retainedBackups.push({ backupPath: backupFinalDest, targetPath: finalDest });
                rollbackFailures.push(
                  `恢复旧安装目录「${finalDest}」失败（${msg}），备份保留于「${backupFinalDest}」`,
                );
              }
            }
          }

          if (backedUpDisabled) {
            if (existsSync(disabledSibling)) {
              unrestoredPaths.push(disabledSibling);
              retainedBackups.push({ backupPath: backupDisabledSibling, targetPath: disabledSibling });
              rollbackFailures.push(
                `停用兄弟目录「${disabledSibling}」已被占用，备份保留于「${backupDisabledSibling}」`,
              );
            } else {
              try {
                await rollbackRename(backupDisabledSibling, disabledSibling);
                if (!existsSync(disabledSibling) || existsSync(backupDisabledSibling)) {
                  throw new Error('停用目录恢复后状态异常');
                }
              } catch (renErr) {
                const msg = renErr instanceof Error ? renErr.message : String(renErr);
                unrestoredPaths.push(disabledSibling);
                retainedBackups.push({ backupPath: backupDisabledSibling, targetPath: disabledSibling });
                rollbackFailures.push(
                  `恢复停用兄弟目录「${disabledSibling}」失败（${msg}），备份保留于「${backupDisabledSibling}」`,
                );
              }
            }
          }

          if (rollbackFailures.length > 0 || unrestoredPaths.length > 0 || retainedBackups.length > 0) {
            const recoveryInfo: CustomNodeRollbackRecoveryInfo = {
              jobId: ticket.ticketId,
              nodeId: spec.nodeId,
              dirName: spec.dirName,
              originalError,
              unrestoredPaths,
              retainedBackups,
              failures: rollbackFailures,
            };
            const detailMsg =
              `扩展「${spec.dirName}」发布失败且回滚未完成（原始错误：${originalError}）；` +
              `未恢复目录=[${unrestoredPaths.join(', ') || '无'}]，` +
              `保留备份=[${retainedBackups.map((b) => `${b.backupPath} -> ${b.targetPath}`).join('; ') || '无'}]。` +
              `回滚异常：${rollbackFailures.join('；')}。请解除目录占用后调用恢复重试或将保留备份移回原路径。`;
            this.pendingRollback = {
              info: structuredClone(recoveryInfo), root: baseCustomNodesDir, rootId, newDirectoryId,
              backupIds, ...(verifyRestored ? { verifyRestored } : {}),
            };
            this.pushLog(`✗ ${detailMsg}`);
            throw new CustomNodeError('E_NODE_ROLLBACK_INCOMPLETE', 500, detailMsg, recoveryInfo);
          }

          throw pubErr;
        }
      };

      if (env.simulatorMode !== 'rx9070xt_twin') {
        if (expectedArchiveExtManifest) {
          const stagedExtManifest = await collectExecutableSourceManifestForDirectory(nodeStageDir, {
            platform: process.platform,
            excludeCustomNodeSubdirs: false,
            labelZh: `受管扩展暂存目录「${spec.dirName}」`,
          });
          assertExecutableManifestExactMatch(
            stagedExtManifest,
            expectedArchiveExtManifest.executableFileDigests,
            expectedArchiveExtManifest.executableManifestSha256,
            process.platform,
            `受管扩展暂存目录「${spec.dirName}」`,
          );
        }
        const extTrustCtx = buildMergedNodeTrustContext();
        await verifyTrustedComfyLayout(ticket.comfyCodeDir, process.platform, extTrustCtx);

        await publishWithBackupRollback(async () => {
          const extRecord = await buildVerifiedExtensionTrustRecord({
            sourceKind: 'custom_node_managed',
            installRootDir: path.dirname(ticket.comfyCodeDir),
            comfyCodeDir: ticket.comfyCodeDir,
            extensionDirName: spec.dirName,
            nodeId: spec.nodeId,
            pinnedTag: expectedBinding.pinnedTag,
            archiveSha256: expectedBinding.archiveSha256,
            ...(expectedArchiveExtManifest ? { expectedManifest: expectedArchiveExtManifest } : {}),
          });
          if (extTrustCtx?.hostStateDir) {
            await persistExtRecord(extTrustCtx.hostStateDir, extRecord);
          } else {
            sessionAuthorizedExtensions.push(extRecord);
          }
        }, async () => {
          await verifyTrustedComfyLayout(ticket.comfyCodeDir, process.platform, extTrustCtx);
        });
      } else {
        await publishWithBackupRollback();
      }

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
    const rollbackRecovery = err instanceof CustomNodeError ? (err.rollbackRecovery ?? null) : null;
    const failedSnap: CustomNodeJobSnapshot = {
      ...this.currentJob!,
      status: 'failed',
      activeNodeId: null,
      stepDetailZh: rollbackRecovery ? '扩展节点安装中止（回滚未完成，可重试恢复）' : '扩展节点安装中止',
      errorZh: errMsg,
      rollbackRecovery,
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
