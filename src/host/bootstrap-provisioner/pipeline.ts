import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  computeDeduplicatedSelectionPlan,
  type BootstrapApprovalTicket,
  type BootstrapJobSnapshot,
} from '../../shared/index.js';
import {
  assertExecutableManifestExactMatch,
  buildVerifiedEntrypointTrustRecord,
  buildVerifiedInterpreterTrustRecord,
  collectComfyExecutableSourceManifest,
  computeExecutableSourceManifestFromZipBuffer,
  computeReleaseDependencyManifestFromZipBuffer,
  loadManagedInstallTrustRecords,
  OFFICIAL_COMFY_RELEASE_SHA256,
  OFFICIAL_COMFY_RELEASE_VERSION,
  type ReleaseDependencyManifest,
  type VerifiedEntrypointTrustRecord,
  upsertVerifiedEntrypointTrustRecord,
  upsertVerifiedInterpreterTrustRecord,
  validateLocalFilesystemPath,
  readVerifiedDependencyFiles,
  verifyAndStageTrustedReleaseDependencyFiles,
  verifyTrustedBasePythonForBootstrap,
  verifyTrustedBootstrapVenvInterpreter,
  verifyTrustedComfyLayout,
} from '../env-security.js';
import { canonicalTmpdir } from '../network-security.js';
import {
  MAX_LOG_TAIL_LINES,
  PIP_FLAGS,
  pipEnvironment,
  AMD_WINDOWS_ROCM_CP312_WHEELS,
  BootstrapError,
} from './contract.js';
import {
  SIMULATOR_VENV_STUB_CONTENT,
  defaultAutoHealReadFile,
  inspectSimulatorVenvDirOwnership,
  inspectSimulatorComfyDirOwnership,
  isSimulatorTorchStub,
} from './simulator-ownership.js';
import { extractZipBufferSafe } from './archive.js';
import type { BootstrapRuntime } from './runtime.js';

/** Runs only with a consumed ticket; no approval secret reaches this module. */
export async function executePipeline(
  this: BootstrapRuntime,
  ticket: Omit<BootstrapApprovalTicket, 'confirmationToken'>,
  signal: AbortSignal,
): Promise<BootstrapJobSnapshot> {
  const sim = await this.resolveActiveSimulator();
  const simOrigin = sim?.baseUrl || undefined;
  const policy = this.buildOutboundPolicy(simOrigin);
  const proxyUrl = simOrigin ? '' : this.opts.getProxyUrl().trim();

  try {
    // Stage 1: Preflight
    this.updateStage('preflight', 'running', 5, { detailZh: '核验目录写入权限与磁盘余量' });
    await mkdir(ticket.primaryAssetRoot, { recursive: true });
    for (const sub of ['checkpoints', 'unet', 'diffusion_models', 'clip', 'text_encoders', 'vae', 'loras', 'controlnet', 'upscale_models']) {
      await mkdir(path.join(ticket.primaryAssetRoot, 'models', sub), { recursive: true });
    }
    await mkdir(path.join(ticket.primaryAssetRoot, 'output'), { recursive: true });
    await mkdir(path.join(ticket.primaryAssetRoot, 'input'), { recursive: true });
    this.updateStage('preflight', 'completed', 10, { detailZh: '目录初始化就绪' });

    const venvPythonPath =
      process.platform === 'win32'
        ? path.join(ticket.targetRootDir, '.venv', 'Scripts', 'python.exe')
        : path.join(ticket.targetRootDir, '.venv', 'bin', 'python');

    let stagedReleaseArchiveSha256: string | null = null;
    let stagedReleaseVerificationKind:
      | 'pinned_official_release'
      | 'independent_release_manifest' = 'pinned_official_release';

    if (ticket.mode === 'full_engine_and_models') {
      let cp = await this.readCheckpoint(ticket.targetRootDir);
      const mainPyTarget = path.join(ticket.comfyCodeDir, 'main.py');

      if (!sim) {
        const readStubFile = this.opts.autoHealReadFile ?? defaultAutoHealReadFile;
        const [venvInspect, comfyInspect] = await Promise.all([
          inspectSimulatorVenvDirOwnership(
            ticket.targetRootDir,
            venvPythonPath,
            process.platform,
            readStubFile,
          ),
          inspectSimulatorComfyDirOwnership(
            ticket.targetRootDir,
            ticket.comfyCodeDir,
            process.platform,
            readStubFile,
          ),
        ]);
        const hasAnySimArtifact =
          cp?.simulated === true ||
          venvInspect.status === 'pure_sim_stub' ||
          comfyInspect.status === 'pure_sim_stub';

        // W3-08: Never infer simulator stub from IO errors or stale simulated checkpoints!
        if (
          venvInspect.status === 'read_error' ||
          venvInspect.status === 'reparse_point' ||
          comfyInspect.status === 'read_error' ||
          comfyInspect.status === 'reparse_point'
        ) {
          const reasons = [
            venvInspect.status === 'read_error' || venvInspect.status === 'reparse_point'
              ? venvInspect.detailZh
              : null,
            comfyInspect.status === 'read_error' || comfyInspect.status === 'reparse_point'
              ? comfyInspect.detailZh
              : null,
          ].filter(Boolean);
          throw new BootstrapError(
            'E_BOOTSTRAP_INVALID_TARGET',
            409,
            `目标部署目录存在不可读或重解析点目录，已拒绝自动清理并完整保留现有文件：${reasons.join('；')}。请修复权限或改选新目录。`,
          );
        }

        if (hasAnySimArtifact) {
          const unsafeRealDirs = [
            venvInspect.status === 'real_or_mixed' ? venvInspect.detailZh : null,
            comfyInspect.status === 'real_or_mixed' ? comfyInspect.detailZh : null,
          ].filter(Boolean);
          if (unsafeRealDirs.length > 0) {
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              409,
              `检测到历史沙盒标记，但目标目录已存在真实或混合环境文件，已中止自动清理并完整保留目录：${unsafeRealDirs.join('；')}。请改选全新部署目录，或手动确认后再处理。`,
            );
          }

          this.pushLog('已正向核验目录仅含旧版沙盒演练占位文件，正在自动清理并重建真实本地环境…');
          if (venvInspect.status === 'pure_sim_stub') {
            await rm(path.join(ticket.targetRootDir, '.venv'), { recursive: true, force: true });
          }
          if (comfyInspect.status === 'pure_sim_stub') {
            await rm(ticket.comfyCodeDir, { recursive: true, force: true });
          }
          await rm(path.join(ticket.targetRootDir, '.bootstrap-checkpoint.json'), {
            force: true,
          });
          cp = null;
        }
      }

      // Stage 2: Create isolated `.venv` using independently verified DSH/CPython base interpreter
      const trustCtx = this.resolveExecutionTrustContext();
      let venvReusable = false;
      if (Boolean(cp?.venvCreated)) {
        if (sim) {
          venvReusable = cp?.simulated !== false && existsSync(venvPythonPath);
        } else if (existsSync(venvPythonPath)) {
          await verifyTrustedBootstrapVenvInterpreter({
            venvPythonPath,
            targetRootDir: ticket.targetRootDir,
            trustContext: trustCtx,
          });
          venvReusable = true;
        }
      } else if (!sim && existsSync(venvPythonPath)) {
        // Existing non-checkpointed .venv in real mode: refuse executing unverified binary!
        await verifyTrustedBootstrapVenvInterpreter({
          venvPythonPath,
          targetRootDir: ticket.targetRootDir,
          trustContext: trustCtx,
        });
      }
      if (venvReusable) {
        this.updateStage('create_venv', 'skipped', 22, {
          detailZh: '检测到已完成断点：复用已有受管隔离 .venv',
        });
        this.pushLog('✓ 跳过 .venv 创建（已通过独立信任校验的断点检查点）');
      } else {
        this.updateStage('create_venv', 'running', 15, {
          detailZh: '基于 DSH Python 3.12 创建隔离虚拟环境',
        });
        if (sim) {
          await new Promise((r) => setTimeout(r, sim.stepTickMs));
          await mkdir(path.dirname(venvPythonPath), { recursive: true });
          await writeFile(venvPythonPath, SIMULATOR_VENV_STUB_CONTENT, 'utf8');
          const siteTorchDir =
            process.platform === 'win32'
              ? path.join(ticket.targetRootDir, '.venv', 'Lib', 'site-packages', 'torch')
              : path.join(ticket.targetRootDir, '.venv', 'lib', 'python3.12', 'site-packages', 'torch');
          await mkdir(siteTorchDir, { recursive: true });
          const verContent =
            ticket.effectiveHardwareProfile === 'cuda_nvidia'
              ? "__version__ = '2.11.0+cu128'\ncuda = '12.8'\nhip = None\n"
              : "__version__ = '2.9.1+rocm7.2.1'\ncuda = None\nhip = '7.2.1'\n";
          await writeFile(path.join(siteTorchDir, 'version.py'), verContent, 'utf8');
          this.pushLog('✓ [仿真器] 已初始化隔离 .venv 与 PyTorch 运行时标记');
        } else {
          const basePythonCandidate = this.resolveBootstrapBasePythonCandidate();
          if (!basePythonCandidate) {
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              400,
              '未找到受信任的基础 Python 解释器（DSH 内置 Python 3.12 或系统签名 CPython），拒绝创建虚拟环境。',
            );
          }
          const verifiedBase = await verifyTrustedBasePythonForBootstrap({
            pythonExecPath: basePythonCandidate,
            trustContext: trustCtx,
          });
          this.pushLog(`正在调用已验签/受管基础解释器创建隔离虚拟环境：${verifiedBase.pythonExecPath}`);
          await this.subprocessRunner({
            command: verifiedBase.pythonExecPath,
            args: ['-m', 'venv', path.join(ticket.targetRootDir, '.venv')],
            cwd: ticket.targetRootDir,
            signal,
            onLine: (l) => this.pushLog(l),
          });
          const verifiedCreatedVenv = await verifyTrustedBootstrapVenvInterpreter({
            venvPythonPath,
            targetRootDir: ticket.targetRootDir,
            trustContext: trustCtx,
          });
          // W3R-01: At `.venv` creation stage, issue ONLY an `interpreter` credential!
          // NEVER create `comfyCodeDir` or collect/trust any `main.py` bytes before verified release install!
          if (trustCtx.hostStateDir) {
            const venvInterpreterRecord = await buildVerifiedInterpreterTrustRecord({
              sourceKind: 'bootstrap_managed',
              installRootDir: ticket.targetRootDir,
              comfyCodeDir: ticket.comfyCodeDir,
              pythonExecPath: verifiedCreatedVenv.pythonExecPath,
              basePythonExecPath: verifiedBase.pythonRealPath,
            });
            await upsertVerifiedInterpreterTrustRecord(trustCtx.hostStateDir, venvInterpreterRecord);
          }
          await this.subprocessRunner({
            command: verifiedCreatedVenv.pythonExecPath,
            args: ['-m', 'pip', 'install', '--upgrade', 'pip', '-i', ticket.mirrorStatus.pypiIndexUrl, ...PIP_FLAGS],
            env: pipEnvironment(ticket.mirrorStatus.pypiIndexUrl, { proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader }),
            cwd: ticket.targetRootDir,
            signal,
            onLine: (l) => this.pushLog(l),
          });
        }
        cp = await this.saveCheckpoint(ticket.targetRootDir, {
          hardwareProfile: ticket.effectiveHardwareProfile,
          simulated: Boolean(sim),
          venvCreated: true,
          torchDepsInstalled: false,
        });
        this.updateStage('create_venv', 'completed', 22, {
          resumableCheckpointExists: true,
          detailZh: '隔离 .venv 创建完成',
        });
      }

      // Stage 3: Fetch & Independently Verify Official ComfyUI Release ZIP (Zip-Slip Guarded + Split Entrypoint Credential)
      let stagedDependencyManifest: ReleaseDependencyManifest | null = null;
      let comfyReusable = false;
      if (Boolean(cp?.comfyExtracted) && existsSync(mainPyTarget)) {
        if (sim) {
          comfyReusable = cp?.simulated !== false;
        } else {
          const verifiedComfy = await verifyTrustedComfyLayout(
            ticket.comfyCodeDir,
            process.platform,
            trustCtx,
            { allowStagedExtract: true },
          );
          if (verifiedComfy.entrypointTrustAnchor !== 'host_trust_record') {
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              403,
              '检测到 ComfyUI 断点文件，但宿主受管入口凭据中缺少对应独立核验摘要，拒绝复用未验证代码树。',
            );
          }
          const persistedNow = [
            ...(trustCtx.trustRecords ?? []),
            ...(trustCtx.hostStateDir
              ? await loadManagedInstallTrustRecords(trustCtx.hostStateDir, process.platform)
              : []),
          ];
          const normCodeDir =
            process.platform === 'win32'
              ? path.normalize(verifiedComfy.comfyCodeDir).toLowerCase()
              : path.normalize(verifiedComfy.comfyCodeDir);
          const matchedEntryRec = persistedNow.find(
            (r): r is VerifiedEntrypointTrustRecord =>
              r.schemaVersion === 2 &&
              r.credentialKind === 'entrypoint' &&
              r.sourceKind === 'bootstrap_managed' &&
              (process.platform === 'win32'
                ? path.normalize(r.comfyCodeDir).toLowerCase() === normCodeDir
                : path.normalize(r.comfyCodeDir) === normCodeDir),
          );
          const allowedDigests = new Set<string>([OFFICIAL_COMFY_RELEASE_SHA256.toLowerCase()]);
          for (const d of trustCtx.trustedReleaseDigests ?? []) {
            const norm = d.trim().toLowerCase();
            if (/^[a-f0-9]{64}$/.test(norm)) allowedDigests.add(norm);
          }
          const originalArchiveSha = matchedEntryRec?.releaseArchiveSha256?.trim().toLowerCase();
          if (!originalArchiveSha || !/^[a-f0-9]{64}$/.test(originalArchiveSha) || !allowedDigests.has(originalArchiveSha)) {
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              403,
              '受管断点入口凭据缺少在宿主受信白名单内的发行归档摘要，拒绝复用或续跑。',
            );
          }
          stagedReleaseArchiveSha256 = originalArchiveSha;
          stagedReleaseVerificationKind =
            matchedEntryRec?.releaseVerificationKind === 'pinned_official_release' ||
            matchedEntryRec?.releaseVerificationKind === 'independent_release_manifest'
              ? matchedEntryRec.releaseVerificationKind
              : originalArchiveSha === OFFICIAL_COMFY_RELEASE_SHA256.toLowerCase()
                ? 'pinned_official_release'
                : 'independent_release_manifest';

          if (
            matchedEntryRec?.dependencyFileDigests &&
            matchedEntryRec.dependencyManifestSha256
          ) {
            stagedDependencyManifest = {
              dependencyFileDigests: matchedEntryRec.dependencyFileDigests,
              dependencyManifestSha256: matchedEntryRec.dependencyManifestSha256,
            };
          } else {
            // W3R6-04: Legacy baseline (`ae0c30f`) `staged_extract` credential already pins the full
            // executable source manifest & trusted `releaseArchiveSha256` without `dependencyFileDigests`.
            // Backfill the dependency manifest strictly from the verified release archive matching
            // the ORIGINAL credential's `releaseArchiveSha256` before Stage 4 disk verification!
            let backfillArchiveBuf: Buffer | null = null;
            for (const buf of trustCtx.verifiedReleaseArchives ?? []) {
              const sha = createHash('sha256').update(buf).digest('hex').toLowerCase();
              if (sha === originalArchiveSha) {
                backfillArchiveBuf = buf;
                break;
              }
            }
            if (!backfillArchiveBuf) {
              for (const zipPath of trustCtx.verifiedReleaseArchivePaths ?? []) {
                try {
                  const validZip = await validateLocalFilesystemPath(zipPath, {
                    labelZh: 'ComfyUI 发行归档文件',
                    requireExists: true,
                    expectKind: 'file',
                    platform: process.platform,
                  });
                  const buf = await readFile(validZip.realPath);
                  const sha = createHash('sha256').update(buf).digest('hex').toLowerCase();
                  if (sha === originalArchiveSha) {
                    backfillArchiveBuf = buf;
                    break;
                  }
                } catch {
                  // Try next candidate path
                }
              }
            }
            if (ticket.localReleaseZipPath) {
              backfillArchiveBuf = await this.readLocalRelease(ticket.localReleaseZipPath, signal);
              if (originalArchiveSha !== OFFICIAL_COMFY_RELEASE_SHA256) {
                throw new BootstrapError('E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH', 422, '原断点发行归档与离线包不一致。');
              }
            }
            if (!backfillArchiveBuf && typeof trustCtx.resolveVerifiedReleaseArchive === 'function') {
              try {
                const resolvedBuf = await trustCtx.resolveVerifiedReleaseArchive(originalArchiveSha);
                if (resolvedBuf) {
                  const sha = createHash('sha256').update(resolvedBuf).digest('hex').toLowerCase();
                  if (sha === originalArchiveSha) {
                    backfillArchiveBuf = resolvedBuf;
                  }
                }
              } catch {
                backfillArchiveBuf = null;
              }
            }
            if (!backfillArchiveBuf) {
              const backfillUrls = this.archiveUrls(ticket.mirrorStatus.domesticPreferred);
              try {
                backfillArchiveBuf = await this.downloadSmallBufferWithFallback(
                  backfillUrls,
                  policy,
                  proxyUrl,
                  signal,
                  originalArchiveSha,
                );
              } catch {
                backfillArchiveBuf = null;
              }
            }
            if (!backfillArchiveBuf) {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                403,
                `检测到旧版解压断点缺少依赖清单摘要，且未能取得与原凭据发行摘要（${originalArchiveSha.slice(0, 12)}…）匹配的受信发行归档，已拒绝执行 pip 安装器。`,
              );
            }
            const archiveExecManifest = computeExecutableSourceManifestFromZipBuffer(backfillArchiveBuf);
            if (
              !matchedEntryRec?.executableManifestSha256 ||
              archiveExecManifest.executableManifestSha256 !== matchedEntryRec.executableManifestSha256
            ) {
              throw new BootstrapError(
                'E_BOOTSTRAP_INVALID_TARGET',
                403,
                '补齐依赖清单时发行归档可执行源码清单与原断点凭据不一致，已拒绝续跑。',
              );
            }
            stagedDependencyManifest = computeReleaseDependencyManifestFromZipBuffer(backfillArchiveBuf);
            await readVerifiedDependencyFiles({
              comfyCodeDir: ticket.comfyCodeDir,
              expectedDependencyFileDigests: stagedDependencyManifest.dependencyFileDigests,
              expectedDependencyManifestSha256: stagedDependencyManifest.dependencyManifestSha256,
            });
            if (trustCtx.hostStateDir && matchedEntryRec) {
              const upgradedStagedRecord: VerifiedEntrypointTrustRecord = {
                ...matchedEntryRec,
                dependencyFileDigests: stagedDependencyManifest.dependencyFileDigests,
                dependencyManifestSha256: stagedDependencyManifest.dependencyManifestSha256,
              };
              await upsertVerifiedEntrypointTrustRecord(trustCtx.hostStateDir, upgradedStagedRecord);
            }
            this.pushLog('✓ 已按原断点凭据的受信发行归档摘要补齐 pip 依赖清单绑定');
          }
          comfyReusable = true;
        }
      }
      if (comfyReusable) {
        this.updateStage('fetch_comfy', 'skipped', 36, {
          detailZh: '检测到已完成断点：复用已校验摘要的 ComfyUI 源码',
        });
        this.pushLog('✓ 跳过源码下载（ComfyUI 入口摘要已通过宿主受管记录复核）');
      } else {
        this.updateStage('fetch_comfy', 'running', 28, {
          detailZh: '正在下载并核验官方稳定版 ComfyUI 源码归档摘要',
        });
        const releaseUrls = simOrigin
          ? [`${simOrigin}/releases/comfyui-stable.zip`]
          : this.archiveUrls(ticket.mirrorStatus.domesticPreferred);
        const expectedReleaseSha = simOrigin
          ? null
          : (this.opts.expectedComfyReleaseSha256?.trim() || OFFICIAL_COMFY_RELEASE_SHA256).toLowerCase();
        if (expectedReleaseSha && !/^[a-f0-9]{64}$/.test(expectedReleaseSha)) {
          throw new BootstrapError(
            'E_BOOTSTRAP_ARCHIVE_HASH_MISMATCH',
            422,
            '独立 ComfyUI 发行摘要配置无效，拒绝继续下载或安装。',
          );
        }
        const zipBytes = ticket.localReleaseZipPath
          ? await this.readLocalRelease(ticket.localReleaseZipPath, signal)
          : await this.downloadSmallBufferWithFallback(
              releaseUrls,
              policy,
              proxyUrl,
              signal,
              expectedReleaseSha ?? undefined,
            );
        const releaseArchiveSha256 = createHash('sha256').update(zipBytes).digest('hex');

        // Refuse extracting into a pre-existing non-empty untrusted ComfyUI directory in real mode!
        if (!sim && existsSync(ticket.comfyCodeDir)) {
          const existingEntries = await readdir(ticket.comfyCodeDir).catch(() => ['__unreadable__']);
          if (existingEntries.length > 0) {
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              409,
              `目标目录已存在非空且未经独立核验的 ComfyUI 代码目录（${ticket.comfyCodeDir}），拒绝覆盖或复用既有源码，请清空或改选全新目录。`,
            );
          }
          await rm(ticket.comfyCodeDir, { recursive: true, force: true });
        }

        let extractedCount = 0;
        let expectedArchiveManifest:
          | ReturnType<typeof computeExecutableSourceManifestFromZipBuffer>
          | null = null;
        if (!sim) {
          expectedArchiveManifest = computeExecutableSourceManifestFromZipBuffer(zipBytes);
          stagedDependencyManifest = computeReleaseDependencyManifestFromZipBuffer(zipBytes);
          const stageCodeDir = path.join(
            ticket.targetRootDir,
            `.comfy-stage-${process.pid}-${randomBytes(4).toString('hex')}`,
          );
          try {
            const extracted = await extractZipBufferSafe(zipBytes, stageCodeDir, {
              stripSingleTopFolder: true,
              trustedRootDir: ticket.targetRootDir,
            });
            extractedCount = extracted.extractedFilesCount;
            // Cross-check extracted executable Python files against the verified release archive manifest before publish!
            const stagedDiskManifest = await collectComfyExecutableSourceManifest(
              stageCodeDir,
              process.platform,
            );
            assertExecutableManifestExactMatch(
              stagedDiskManifest,
              expectedArchiveManifest.executableFileDigests,
              expectedArchiveManifest.executableManifestSha256,
              process.platform,
              'ComfyUI 发行解压暂存目录',
            );
            await rename(stageCodeDir, ticket.comfyCodeDir);
          } catch (extractErr) {
            await rm(stageCodeDir, { recursive: true, force: true }).catch(() => {});
            throw extractErr;
          }
        } else {
          const extracted = await extractZipBufferSafe(zipBytes, ticket.comfyCodeDir, {
            stripSingleTopFolder: true,
            trustedRootDir: ticket.targetRootDir,
          });
          extractedCount = extracted.extractedFilesCount;
        }

        stagedReleaseArchiveSha256 = releaseArchiveSha256;
        stagedReleaseVerificationKind =
          expectedReleaseSha === OFFICIAL_COMFY_RELEASE_SHA256.toLowerCase()
            ? 'pinned_official_release'
            : 'independent_release_manifest';

        // W3R-01: Record ONLY `installState: 'staged_extract'` right after verified release extraction
        // with the full executable source manifest (supports secure resume if Stage 4/5 interrupts,
        // while NOT granting runnable cold-start/custom-node trust until Stage 6 promotion finishes!).
        if (!sim && trustCtx.hostStateDir) {
          const stagedEntryRecord = await buildVerifiedEntrypointTrustRecord({
            sourceKind: 'bootstrap_managed',
            installRootDir: ticket.targetRootDir,
            comfyCodeDir: ticket.comfyCodeDir,
            releaseVersion: OFFICIAL_COMFY_RELEASE_VERSION,
            releaseArchiveSha256,
            releaseVerificationKind: stagedReleaseVerificationKind,
            ...(stagedDependencyManifest ? { dependencyManifest: stagedDependencyManifest } : {}),
            installState: 'staged_extract',
          });
          if (
            expectedArchiveManifest &&
            stagedEntryRecord.executableManifestSha256 !==
              expectedArchiveManifest.executableManifestSha256
          ) {
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              403,
              '解压后的 ComfyUI 可执行源码清单与已核验发行归档不一致，已拒绝签发暂存入口凭据。',
            );
          }
          await upsertVerifiedEntrypointTrustRecord(trustCtx.hostStateDir, stagedEntryRecord);
        }
        this.pushLog(`✓ 已独立核验发行摘要并安全解压 ComfyUI 源码（${extractedCount} 个文件，零路径穿越）`);
        cp = await this.saveCheckpoint(ticket.targetRootDir, {
          hardwareProfile: ticket.effectiveHardwareProfile,
          simulated: Boolean(sim),
          comfyExtracted: true,
        });
        this.updateStage('fetch_comfy', 'completed', 38, {
          resumableCheckpointExists: true,
          detailZh: `已校验并解压 ${extractedCount} 个源码文件`,
        });
      }

      // Stage 4: Install GPU-matched PyTorch (CUDA cu128 vs AMD Windows ROCm cp312) + requirements.txt
      const torchReusable =
        Boolean(cp?.torchDepsInstalled) &&
        cp?.hardwareProfile === ticket.effectiveHardwareProfile &&
        (sim ? cp?.simulated !== false : !(await isSimulatorTorchStub(ticket.targetRootDir)));
      if (torchReusable) {
        this.updateStage('install_torch_deps', 'skipped', 58, {
          detailZh: '检测到已完成断点：复用已安装的 GPU PyTorch 与依赖',
        });
        this.pushLog('✓ 跳过依赖安装（GPU PyTorch 与 requirements 已完成）');
      } else {
        this.updateStage('install_torch_deps', 'running', 45, {
          detailZh:
            ticket.effectiveHardwareProfile === 'cuda_nvidia'
              ? '正在安装 PyTorch CUDA 12.8 (兼容 RTX 30/40/50 系) 与依赖'
              : '正在安装 AMD 官方 Windows ROCm cp312 轮子与依赖',
        });
        if (sim) {
          await new Promise((r) => setTimeout(r, sim.stepTickMs));
          this.pushLog(
            ticket.effectiveHardwareProfile === 'cuda_nvidia'
              ? '✓ [仿真器] 已安装 torch+cu128 与 ComfyUI 核心依赖'
              : '✓ [仿真器] 已安装 AMD Windows ROCm 7.2.1 cp312 轮子与核心依赖',
          );
        } else {
          // W3R5-02: Bind pip's actual dependency inputs (`requirements.txt` + local `-r`/`-c` includes)
          // to the verified release archive manifest BEFORE invoking ANY pip installer command, and stage
          // a private Host-controlled copy so mutable disk edits cannot alter what pip installs!
          if (!stagedDependencyManifest) {
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              403,
              '受管部署入口凭据缺少绑定到受信发行归档的依赖清单摘要（requirements.txt），已拒绝执行 pip 安装器。',
            );
          }
          const reqStageDir = await mkdtemp(path.join(canonicalTmpdir(), 'dsh-comfy-reqs-'));
          try {
            const { controlledRequirementsPath } = await verifyAndStageTrustedReleaseDependencyFiles({
              comfyCodeDir: ticket.comfyCodeDir,
              expectedDependencyFileDigests: stagedDependencyManifest.dependencyFileDigests,
              expectedDependencyManifestSha256: stagedDependencyManifest.dependencyManifestSha256,
              stagingDir: reqStageDir,
              platform: process.platform,
            });
            const verifiedPipPy = await verifyTrustedBootstrapVenvInterpreter({
              venvPythonPath,
              targetRootDir: ticket.targetRootDir,
              trustContext: trustCtx,
            });
            const install = (python: string, index: string, args: string[]) => this.subprocessRunner({
              command: python,
              args: ['-m', 'pip', 'install', ...args, ...PIP_FLAGS],
              env: pipEnvironment(index, { proxyUrl, windowsSystemProxyReader: this.opts.windowsSystemProxyReader }),
              cwd: ticket.comfyCodeDir,
              signal,
              onLine: (line) => this.pushLog(line),
            });
            if (ticket.effectiveHardwareProfile === 'cuda_nvidia') {
              const domestic = ['https://mirror.nju.edu.cn/pytorch/whl/cu128', 'https://mirror.sjtu.edu.cn/pytorch-wheels/cu128'];
              const official = 'https://download.pytorch.org/whl/cu128';
              const indexes = ticket.mirrorStatus.domesticPreferred ? [...domestic, official] : [official, ...domestic];
              for (const index of indexes) {
                this.throwIfAborted(signal);
                try {
                  await install(verifiedPipPy.pythonExecPath, index, ['torch', 'torchvision', 'torchaudio', '--index-url', index]);
                  break;
                } catch (err) {
                  // Retry an exited pip process only. Interruptions and launch errors must preserve staged trust.
                  const code = (err as { exitCode?: number } | null)?.exitCode;
                  if (!code || !Number.isInteger(code) || signal.aborted || index === indexes.at(-1)) throw err;
                  this.pushLog('PyTorch 安装失败，正在从 ' + index + ' 切换至下一下载源。');
                }
              }
            } else {
              await install(verifiedPipPy.pythonExecPath, '', ['--no-cache-dir', ...AMD_WINDOWS_ROCM_CP312_WHEELS]);
            }
            const verifiedReqPy = await verifyTrustedBootstrapVenvInterpreter({
              venvPythonPath,
              targetRootDir: ticket.targetRootDir,
              trustContext: trustCtx,
            });
            const index = ticket.mirrorStatus.pypiIndexUrl;
            await install(verifiedReqPy.pythonExecPath, index, ['-r', controlledRequirementsPath, '-i', index]);
          } finally {
            await rm(reqStageDir, { recursive: true, force: true }).catch(() => {});
          }
        }
        await this.saveCheckpoint(ticket.targetRootDir, {
          hardwareProfile: ticket.effectiveHardwareProfile,
          simulated: Boolean(sim),
          torchDepsInstalled: true,
        });
        this.updateStage('install_torch_deps', 'completed', 58, {
          resumableCheckpointExists: true,
          detailZh: 'GPU PyTorch 与核心依赖安装完成',
        });
      }
    }

    // Stage 5: Resumable `.safetensors` Base Model Downloads (HTTP Range 206 + Header & SHA-256 Verify)
    if (!sim && ticket.selectedPacks.length > 0) {
      const purgedStubs = await this.purgeSimulatorStubWeightsForPacks(
        ticket.primaryAssetRoot,
        ticket.selectedPacks,
      );
      if (purgedStubs > 0) {
        this.pushLog(`检测到 ${purgedStubs} 个沙盒演练虚拟模型占位文件，已清理并准备拉取真实权重…`);
      }
    }
    const rawInstalledNow = await this.opts.getInstalledModelFiles(ticket.primaryAssetRoot);
    const installedNow = await this.filterOutSimulatorStubInstalledFiles(
      ticket.primaryAssetRoot,
      rawInstalledNow,
      Boolean(sim),
    );
    const dedupPlan = computeDeduplicatedSelectionPlan({
      selectedPackIds: ticket.selectedPacks,
      installedFiles: installedNow,
    });

    if (dedupPlan.orderedUniqueFiles.length === 0) {
      this.updateStage('download_models', 'skipped', 92, {
        detailZh:
          ticket.selectedPacks.length === 0
            ? '未勾选额外底座模型（仅部署引擎）'
            : '所选底座与共享组件均已在本地就绪，无需重复下载',
      });
    } else {
      this.updateStage('download_models', 'running', 60, {
        totalDownloadBytes: dedupPlan.modelsDownloadBytes,
        downloadedBytes: 0,
        detailZh: `准备下载 ${dedupPlan.orderedUniqueFiles.length} 个去重后的 .safetensors 权重文件`,
      });

      let completedFilesBytes = 0;
      for (const file of dedupPlan.orderedUniqueFiles) {
        if (signal.aborted) {
          throw new Error('部署任务已被用户取消');
        }
        const destPath = path.join(ticket.primaryAssetRoot, 'models', file.subfolder, file.filename);
        await mkdir(path.dirname(destPath), { recursive: true });

        const candidateUrls = simOrigin
          ? [`${simOrigin}/models/${file.subfolder}/${file.filename}`]
          : [...new Set((ticket.mirrorStatus.domesticPreferred
              ? [file.modelscopeUrl, file.domesticUrl, file.fallbackUrl]
              : [file.fallbackUrl, file.modelscopeUrl, file.domesticUrl]).filter((url): url is string => Boolean(url)))];

        this.pushLog(`开始下载权重：${file.subfolder}/${file.filename}（支持 HTTP Range 断点续传）`);
        const actualBytes = await this.downloadSafetensorsWithResume({
          file,
          destPath,
          candidateUrls,
          policy,
          proxyUrl,
          signal,
          skipCatalogSha256: Boolean(simOrigin),
          onBytesProgress: (currentFileBytes, speedBps) => {
            const aggregate = completedFilesBytes + currentFileBytes;
            const ratio =
              dedupPlan.modelsDownloadBytes > 0
                ? Math.min(1, aggregate / dedupPlan.modelsDownloadBytes)
                : 1;
            this.updateStage('download_models', 'running', 60 + ratio * 32, {
              downloadedBytes: aggregate,
              totalDownloadBytes: dedupPlan.modelsDownloadBytes,
              speedBytesPerSec: speedBps,
              activeFileLabel: file.filename,
              detailZh: `正在下载 ${file.filename}`,
            });
          },
        });

        completedFilesBytes += simOrigin ? file.sizeBytes : actualBytes;
        this.pushLog(`✓ 权重校验落盘完成：${file.filename}（.safetensors 头部与张量区间核验通过）`);
      }

      this.updateStage('download_models', 'completed', 92, {
        downloadedBytes: dedupPlan.modelsDownloadBytes,
        totalDownloadBytes: dedupPlan.modelsDownloadBytes,
        speedBytesPerSec: 0,
        activeFileLabel: null,
        detailZh: `已完成 ${dedupPlan.orderedUniqueFiles.length} 个权重文件校验落盘`,
      });
    }

    // Stage 6: Smoke Verify & Persist/Activate Environment
    this.updateStage('smoke_verify', 'running', 96, {
      detailZh: '写入部署清单并同步工作台可用模型',
    });

    if (ticket.mode === 'full_engine_and_models') {
      await writeFile(
        path.join(ticket.targetRootDir, '.dsh-bootstrap-manifest.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            deployedAt: new Date(this.now()).toISOString(),
            hardwareProfile: ticket.effectiveHardwareProfile,
            comfyCodeDir: ticket.comfyCodeDir,
            primaryAssetRoot: ticket.primaryAssetRoot,
            pythonExecPath: venvPythonPath,
            installedPacks: ticket.selectedPacks,
          },
          null,
          2,
        ),
        'utf8',
      );

      if (!sim) {
        const finalTrustCtx = this.resolveExecutionTrustContext();
        // W3R-01: Verify staged ComfyUI full executable source manifest BEFORE running ANY Python smoke command in `comfyCodeDir`!
        if (finalTrustCtx.hostStateDir) {
          const preSmokeVerified = await verifyTrustedComfyLayout(
            ticket.comfyCodeDir,
            process.platform,
            finalTrustCtx,
            { allowStagedExtract: true },
          );
          if (preSmokeVerified.entrypointTrustAnchor !== 'host_trust_record') {
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              403,
              '自检前复核 ComfyUI 源码清单失败，拒绝执行验证命令。',
            );
          }
        }
        const verifiedSmokePy = await verifyTrustedBootstrapVenvInterpreter({
          venvPythonPath,
          targetRootDir: ticket.targetRootDir,
          trustContext: finalTrustCtx,
        });
        await this.subprocessRunner({
          command: verifiedSmokePy.pythonExecPath,
          args: [
            '-c',
            'import torch; print("PyTorch:", torch.__version__, "GPU_Available:", torch.cuda.is_available())',
          ],
          cwd: ticket.comfyCodeDir,
          signal,
          onLine: (l) => this.pushLog(l),
        });
        // W3R-01: Re-verify staged ComfyUI FULL executable source manifest right before final completion,
        // and confirm the promoted `completed` manifest matches the `staged_extract` manifest identically!
        if (finalTrustCtx.hostStateDir) {
          const stagedVerified = await verifyTrustedComfyLayout(
            ticket.comfyCodeDir,
            process.platform,
            finalTrustCtx,
            { allowStagedExtract: true },
          );
          if (stagedVerified.entrypointTrustAnchor !== 'host_trust_record') {
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              403,
              '完成阶段复核 ComfyUI 源码摘要失败，拒绝签发正式入口凭据。',
            );
          }
          const persistedRecords = await loadManagedInstallTrustRecords(
            finalTrustCtx.hostStateDir,
            process.platform,
          );
          const normCodeDir =
            process.platform === 'win32'
              ? path.normalize(stagedVerified.comfyCodeDir).toLowerCase()
              : path.normalize(stagedVerified.comfyCodeDir);
          const matchedStagedRec = persistedRecords.find(
            (r): r is VerifiedEntrypointTrustRecord =>
              r.schemaVersion === 2 &&
              r.credentialKind === 'entrypoint' &&
              r.sourceKind === 'bootstrap_managed' &&
              Boolean(r.executableFileDigests) &&
              Boolean(r.executableManifestSha256) &&
              (process.platform === 'win32'
                ? path.normalize(r.comfyCodeDir).toLowerCase() === normCodeDir
                : path.normalize(r.comfyCodeDir) === normCodeDir),
          );
          if (!matchedStagedRec?.executableFileDigests || !matchedStagedRec.executableManifestSha256) {
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              403,
              '完成阶段未找到带完整可执行源码清单的暂存入口凭据，拒绝晋升为 completed。',
            );
          }
          const completedReleaseSha =
            stagedReleaseArchiveSha256 ??
            matchedStagedRec.releaseArchiveSha256 ??
            (
              this.opts.expectedComfyReleaseSha256?.trim() || OFFICIAL_COMFY_RELEASE_SHA256
            ).toLowerCase();
          const completedVerificationKind =
            stagedReleaseArchiveSha256 !== null
              ? stagedReleaseVerificationKind
              : matchedStagedRec.releaseVerificationKind;
          const completedDependencyManifest: ReleaseDependencyManifest | undefined =
            matchedStagedRec.dependencyFileDigests && matchedStagedRec.dependencyManifestSha256
              ? {
                  dependencyFileDigests: matchedStagedRec.dependencyFileDigests,
                  dependencyManifestSha256: matchedStagedRec.dependencyManifestSha256,
                }
              : undefined;
          const completedEntryRecord = await buildVerifiedEntrypointTrustRecord({
            sourceKind: 'bootstrap_managed',
            installRootDir: ticket.targetRootDir,
            comfyCodeDir: ticket.comfyCodeDir,
            releaseVersion: OFFICIAL_COMFY_RELEASE_VERSION,
            releaseArchiveSha256: completedReleaseSha,
            releaseVerificationKind: completedVerificationKind,
            ...(completedDependencyManifest ? { dependencyManifest: completedDependencyManifest } : {}),
            installState: 'completed',
            installCompletedAt: new Date(this.now()).toISOString(),
          });
          if (
            completedEntryRecord.executableManifestSha256 !==
              matchedStagedRec.executableManifestSha256 ||
            (matchedStagedRec.releaseArchiveSha256 &&
              completedEntryRecord.releaseArchiveSha256 !== matchedStagedRec.releaseArchiveSha256)
          ) {
            throw new BootstrapError(
              'E_BOOTSTRAP_INVALID_TARGET',
              403,
              '完成阶段复核的 ComfyUI 可执行源码清单与暂存阶段不一致（疑似并发篡改），拒绝晋升。',
            );
          }
          await upsertVerifiedEntrypointTrustRecord(finalTrustCtx.hostStateDir, completedEntryRecord);
        }
      }

      if (this.opts.onActivateProvisionedEnv) {
        await this.opts.onActivateProvisionedEnv({
          comfyCodeDir: ticket.comfyCodeDir,
          primaryAssetRoot: ticket.primaryAssetRoot,
          pythonExecPath: venvPythonPath,
          hardwareProfile: ticket.effectiveHardwareProfile,
          selectedPacks: ticket.selectedPacks,
          simulated: Boolean(sim),
        });
      }
    } else if (this.opts.onActivateProvisionedEnv && ticket.selectedPacks.length > 0) {
      // Refresh workspace defaults when installing new packs in `models_only` mode
      await this.opts.onActivateProvisionedEnv({
        comfyCodeDir: ticket.comfyCodeDir,
        primaryAssetRoot: ticket.primaryAssetRoot,
        pythonExecPath: '',
        hardwareProfile: ticket.effectiveHardwareProfile,
        selectedPacks: ticket.selectedPacks,
        simulated: Boolean(sim),
      });
    }

    this.updateStage('smoke_verify', 'completed', 100, {
      detailZh: '自检通过 · 已就绪（0MB 待命）',
    });
    this.pushLog('全部阶段完成！已就绪并保持空闲 0MB 显存待命。');

    const doneSnapshot: BootstrapJobSnapshot = {
      ...this.currentJob!,
      status: 'completed',
      currentStage: 'smoke_verify',
      overallPercent: 100,
      speedBytesPerSec: 0,
      activeFileLabel: null,
      errorZh: null,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.currentJob = doneSnapshot;
    this.opts.onProgress?.(doneSnapshot);
    return doneSnapshot;
  } catch (err) {
    const isCancelled = signal.aborted;
    const errMsg = err instanceof Error ? err.message : String(err);
    if (this.currentJob) {
      const failedStage = this.currentJob.currentStage;
      const stages = this.currentJob.stages.map((s) =>
        s.stageId === failedStage && s.status === 'running'
          ? { ...s, status: isCancelled ? ('pending' as const) : ('failed' as const) }
          : s,
      );
      const cpNow = await this.readCheckpoint(ticket.targetRootDir);
      const finalSnap: BootstrapJobSnapshot = {
        ...this.currentJob,
        status: isCancelled ? 'cancelled' : 'failed',
        stages,
        speedBytesPerSec: 0,
        activeFileLabel: null,
        resumableCheckpointExists: Boolean(cpNow),
        errorZh: isCancelled ? '已暂停/取消（已完成的阶段与断点文件已安全保留，可随时继续）' : errMsg,
        logTail: [...this.currentJob.logTail, `✗ ${errMsg}`].slice(-MAX_LOG_TAIL_LINES),
        updatedAt: new Date(this.now()).toISOString(),
      };
      this.currentJob = finalSnap;
      this.opts.onProgress?.(finalSnap);
      return finalSnap;
    }
    throw err;
  }
}
