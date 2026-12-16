import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isPathInsideRoot } from '../network-security.js';
import {
  COMFY_REQUIRED_CORE_FILES,
  EXECUTABLE_MANIFEST_VERSION,
  OFFICIAL_COMFY_RELEASE_SHA256,
  DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS,
  EnvSecurityError,
  type TrustRecordSourceKind,
  type VerifiedInterpreterTrustRecord,
  type VerifiedEntrypointTrustRecord,
  type VerifiedExtensionTrustRecord,
  type LegacyManagedInstallTrustRecord,
  type ManagedInstallTrustRecord,
  type ExecutionTrustContext,
} from './contracts.js';
import {
  validateLocalFilesystemPath,
  validateLocalFilesystemPathSync,
  verifyWindowsBasePythonHomeSync,
  parsePyvenvHomeSync,
} from './local-paths.js';
import {
  computeFileSha256Hex,
  sha256Equal,
  normalizePathCmp,
  isTrustedAuthenticodeSubject,
  verifyWindowsAuthenticodeSignature,
  isValidSha256Hex,
  loadManagedInstallTrustRecords,
  writeTrustRecordsFileAtomically,
  collectAllowedReleaseDigests,
  collectTrustedDshPythonHomesSync,
  assertNoPythonHijackShadowFiles,
} from './trust-store.js';
import {
  type ExecutableSourceManifest,
  computeExecutableManifestSha256,
  normalizeManifestRelKey,
  collectComfyExecutableSourceManifest,
  computeExecutableSourceManifestFromZipBuffer,
  assertExecutableManifestExactMatch,
} from './manifest.js';
import {
  type ReleaseDependencyManifest,
  computeReleaseDependencyManifestFromZipBuffer,
  readVerifiedDependencyFiles,
} from './dependencies.js';
import {
  verifyAuthorizedCustomNodes,
} from './extensions.js';

export async function verifyEntrypointAgainstTrustRecord(
  record: ManagedInstallTrustRecord,
  comfyCodeDirReal: string,
  mainPyRealPath: string,
  platform: NodeJS.Platform,
  allTrustRecords: readonly ManagedInstallTrustRecord[],
  options?: {
    readonly allowStagedExtract?: boolean;
    readonly trustedReleaseDigests?: ReadonlySet<string>;
  },
): Promise<boolean> {
  // Split Credential Law: `interpreter` and `extension` credentials NEVER grant entrypoint trust!
  if (record.schemaVersion !== 2) {
    // Legacy v1 record lacks a full executable source manifest; MUST be upgraded only after re-verifying release content!
    if (
      normalizePathCmp(record.comfyCodeDir, platform) === normalizePathCmp(comfyCodeDirReal, platform)
    ) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '检测到旧版 v1 入口凭据缺少完整可执行源码清单，必须重新核验发行内容并完成升级后才允许执行。',
      );
    }
    return false;
  }
  if (record.credentialKind !== 'entrypoint') {
    return false;
  }
  if (
    normalizePathCmp(record.comfyCodeDir, platform) !== normalizePathCmp(comfyCodeDirReal, platform) ||
    normalizePathCmp(record.mainPyRealPath, platform) !== normalizePathCmp(mainPyRealPath, platform)
  ) {
    return false;
  }
  if (record.installState !== 'completed' && options?.allowStagedExtract !== true) {
    return false;
  }
  if (record.sourceKind === 'bootstrap_managed') {
    if (
      !isValidSha256Hex(record.releaseArchiveSha256) ||
      (record.releaseVerificationKind !== 'pinned_official_release' &&
        record.releaseVerificationKind !== 'independent_release_manifest')
    ) {
      return false;
    }
    if (
      record.releaseVerificationKind === 'pinned_official_release' &&
      !sha256Equal(record.releaseArchiveSha256, OFFICIAL_COMFY_RELEASE_SHA256)
    ) {
      return false;
    }
  }
  // W3R-01: Require complete executable source manifest (old v2 records missing full manifest MUST re-verify release content!)
  if (
    record.executableManifestVersion !== EXECUTABLE_MANIFEST_VERSION ||
    !record.executableFileDigests ||
    !isValidSha256Hex(record.executableManifestSha256)
  ) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      '检测到旧版入口凭据缺少完整可执行源码清单，必须重新核验发行内容并升级凭据后才允许执行。',
    );
  }

  const actualMainSha = await computeFileSha256Hex(mainPyRealPath);
  if (!sha256Equal(actualMainSha, record.mainPySha256)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `ComfyUI 入口 main.py 摘要与宿主受管记录不一致（疑似安装后被篡改），已拒绝执行。`,
    );
  }
  if (record.coreFileDigests) {
    for (const [rel, expectedSha] of Object.entries(record.coreFileDigests)) {
      const target = path.join(comfyCodeDirReal, rel);
      const validCore = await validateLocalFilesystemPath(target, {
        labelZh: `ComfyUI 核心模块 ${rel}`,
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      if (!isPathInsideRoot(comfyCodeDirReal, validCore.realPath)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `ComfyUI 核心模块 ${rel} 越出安装目录边界，已拒绝执行。`,
        );
      }
      const actualSha = await computeFileSha256Hex(validCore.realPath);
      if (!sha256Equal(actualSha, expectedSha)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `ComfyUI 核心模块「${rel}」摘要与宿主受管记录不一致（疑似被篡改），已拒绝执行。`,
        );
      }
    }
  }

  // W3R-01 / W3R6-01: Verify COMPLETE official executable Python source manifest (detects additions,
  // deletions, and content edits), while routing independently authorized single-file extensions
  // (never shadowing release-pinned files) to `verifyAuthorizedCustomNodes`!
  const officialCustomNodeFiles = new Set<string>();
  for (const rel of Object.keys(record.executableFileDigests)) {
    if (rel.startsWith('custom_nodes/')) {
      const tail = rel.slice('custom_nodes/'.length);
      if (tail && !tail.includes('/')) {
        officialCustomNodeFiles.add(normalizeManifestRelKey(tail, platform));
      }
    }
  }
  const authorizedSingleFiles = allTrustRecords
    .filter(
      (r): r is VerifiedExtensionTrustRecord =>
        r.schemaVersion === 2 &&
        r.credentialKind === 'extension' &&
        r.extensionEntryKind === 'file' &&
        normalizePathCmp(r.comfyCodeDir, platform) === normalizePathCmp(comfyCodeDirReal, platform) &&
        !officialCustomNodeFiles.has(normalizeManifestRelKey(r.extensionDirName, platform)),
    )
    .map((r) => r.extensionDirName);

  const liveOfficialManifest = await collectComfyExecutableSourceManifest(comfyCodeDirReal, platform, {
    ...(authorizedSingleFiles.length > 0
      ? { excludeCustomNodeSingleFiles: authorizedSingleFiles }
      : {}),
  });
  assertExecutableManifestExactMatch(
    liveOfficialManifest,
    record.executableFileDigests,
    record.executableManifestSha256,
    platform,
    'ComfyUI 发行源码目录',
  );

  // W3R-01 / W3R6-01: Separately verify independently authorized directory & single-file extensions under `custom_nodes/`
  await verifyAuthorizedCustomNodes(comfyCodeDirReal, allTrustRecords, platform, {
    officialCustomNodeFiles,
  });

  return true;
}

export async function verifyWindowsBasePythonTrustAnchor(
  basePyPath: string,
  trustContext: ExecutionTrustContext | undefined,
): Promise<{
  readonly trusted: boolean;
  readonly anchor?: 'dsh_host_runtime' | 'os_authenticode';
  readonly baseRealPath?: string;
  readonly pythonDllPath?: string;
  readonly reasonZh?: string;
}> {
  const baseCheck = verifyWindowsBasePythonHomeSync(basePyPath);
  if (!baseCheck.ok || !baseCheck.realPath || !baseCheck.pythonDllPath) {
    return { trusted: false, reasonZh: baseCheck.reasonZh ?? '基础 Python 未通过结构校验。' };
  }

  const baseDir = path.dirname(baseCheck.realPath);
  assertNoPythonHijackShadowFiles(baseDir, 'Python 运行时目录');

  // Anchor P2: Host-owned DSH bundled runtime directory (independent of inspected install tree)
  const dshHomes = collectTrustedDshPythonHomesSync(trustContext?.dshHome, 'win32');
  if (dshHomes.some((h) => normalizePathCmp(h, 'win32') === normalizePathCmp(baseDir, 'win32'))) {
    return {
      trusted: true,
      anchor: 'dsh_host_runtime',
      baseRealPath: baseCheck.realPath,
      pythonDllPath: baseCheck.pythonDllPath,
    };
  }

  // Anchor P3: OS Authenticode valid signature from trusted publisher on BOTH python.exe AND python3*.dll
  const verifySig = trustContext?.verifyAuthenticode ?? verifyWindowsAuthenticodeSignature;
  const publishers = trustContext?.trustedPublishers ?? DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS;
  const [pySig, dllSig] = await Promise.all([
    verifySig(baseCheck.realPath),
    verifySig(baseCheck.pythonDllPath),
  ]);
  if (
    pySig.status === 'Valid' &&
    isTrustedAuthenticodeSubject(pySig.subject, publishers) &&
    dllSig.status === 'Valid' &&
    isTrustedAuthenticodeSubject(dllSig.subject, publishers)
  ) {
    return {
      trusted: true,
      anchor: 'os_authenticode',
      baseRealPath: baseCheck.realPath,
      pythonDllPath: baseCheck.pythonDllPath,
    };
  }

  if (pySig.status === 'VerifierError' || dllSig.status === 'VerifierError') {
    const detail = pySig.verifierError ?? dllSig.verifierError ?? '系统验签子进程异常';
    return {
      trusted: false,
      reasonZh: `Windows Authenticode 验签器故障（${detail}），未能完成基础 Python 数字签名校验。`,
    };
  }

  return {
    trusted: false,
    reasonZh:
      `基础 Python（${baseCheck.realPath}）或其运行库（${baseCheck.pythonDllName}）缺少受信任数字签名` +
      `（python=${pySig.status}, dll=${dllSig.status}），且不在 DSH 宿主内置运行时目录内。`,
  };
}

async function verifyLegacyV1PythonPortion(
  record: LegacyManagedInstallTrustRecord,
  validatedPy: { readonly resolvedPath: string; readonly realPath: string },
  platform: NodeJS.Platform,
  expectedComfyCodeDir?: string,
): Promise<boolean> {
  if (
    expectedComfyCodeDir &&
    normalizePathCmp(record.comfyCodeDir, platform) !==
      normalizePathCmp(expectedComfyCodeDir, platform)
  ) {
    return false;
  }
  if (!record.pythonRealPath || !record.pythonSha256) return false;
  if (
    normalizePathCmp(record.pythonRealPath, platform) !==
    normalizePathCmp(validatedPy.realPath, platform)
  ) {
    return false;
  }
  return await verifyCommonInterpreterDigests(record, validatedPy, platform);
}

async function verifyCommonInterpreterDigests(
  record: {
    readonly pythonSha256?: string;
    readonly basePythonRealPath?: string;
    readonly basePythonSha256?: string;
    readonly pythonDllName?: string;
    readonly pythonDllSha256?: string;
  },
  validatedPy: { readonly resolvedPath: string; readonly realPath: string },
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (!record.pythonSha256) return false;
  const actualPySha = await computeFileSha256Hex(validatedPy.realPath);
  if (!sha256Equal(actualPySha, record.pythonSha256)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      'Python 解释器 SHA-256 摘要与宿主受管记录不一致（疑似部署后被替换），已拒绝执行。',
    );
  }
  if (record.basePythonRealPath && record.basePythonSha256) {
    const validBase = await validateLocalFilesystemPath(record.basePythonRealPath, {
      labelZh: '受管基础 Python 解释器',
      requireExists: true,
      expectKind: 'file',
      allowLeafSymlinkOnPosix: true,
      platform,
    });
    const actualBaseSha = await computeFileSha256Hex(validBase.realPath);
    if (!sha256Equal(actualBaseSha, record.basePythonSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        '虚拟环境关联的基础 Python 摘要与宿主受管记录不一致，已拒绝执行。',
      );
    }
    const venvRoot = path.dirname(path.dirname(validatedPy.resolvedPath));
    const homeRaw = parsePyvenvHomeSync(path.join(venvRoot, 'pyvenv.cfg'));
    if (!homeRaw) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        '受管虚拟环境缺少有效 pyvenv.cfg，已拒绝执行。',
      );
    }
    const validHome = validateLocalFilesystemPathSync(homeRaw, {
      labelZh: 'pyvenv.cfg home 目录',
      requireExists: true,
      expectKind: 'dir',
      platform,
    });
    if (
      normalizePathCmp(validHome.realPath, platform) !==
      normalizePathCmp(path.dirname(validBase.realPath), platform)
    ) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        '虚拟环境 pyvenv.cfg home 与宿主受管基础 Python 记录不一致，已拒绝执行。',
      );
    }
  }
  if (record.pythonDllName && record.pythonDllSha256 && platform === 'win32') {
    const dllDir = record.basePythonRealPath
      ? path.dirname(record.basePythonRealPath)
      : path.dirname(validatedPy.realPath);
    const validDll = await validateLocalFilesystemPath(path.join(dllDir, record.pythonDllName), {
      labelZh: `Python 运行库 ${record.pythonDllName}`,
      requireExists: true,
      expectKind: 'file',
      platform: 'win32',
    });
    const actualDllSha = await computeFileSha256Hex(validDll.realPath);
    if (!sha256Equal(actualDllSha, record.pythonDllSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `Python 运行库「${record.pythonDllName}」摘要与宿主受管记录不一致，已拒绝执行。`,
      );
    }
  }
  return true;
}

export async function verifyPythonAgainstTrustRecord(
  record: ManagedInstallTrustRecord,
  validatedPy: { readonly resolvedPath: string; readonly realPath: string },
  platform: NodeJS.Platform,
  expectedComfyCodeDir?: string,
): Promise<boolean> {
  if (record.schemaVersion === 1) {
    return await verifyLegacyV1PythonPortion(record, validatedPy, platform, expectedComfyCodeDir);
  }
  // Split Credential Law: an `entrypoint` credential NEVER grants interpreter trust!
  if (record.credentialKind !== 'interpreter') return false;
  if (
    expectedComfyCodeDir &&
    record.comfyCodeDir &&
    normalizePathCmp(record.comfyCodeDir, platform) !==
      normalizePathCmp(expectedComfyCodeDir, platform)
  ) {
    return false;
  }
  if (
    expectedComfyCodeDir &&
    !record.comfyCodeDir &&
    !isPathInsideRoot(record.installRootReal, expectedComfyCodeDir, { allowEqual: true })
  ) {
    return false;
  }
  const realMatches =
    normalizePathCmp(record.pythonRealPath, platform) ===
    normalizePathCmp(validatedPy.realPath, platform);
  if (!realMatches) return false;
  return await verifyCommonInterpreterDigests(record, validatedPy, platform);
}

export interface LegacyTrustMigrationReport {
  readonly migratedEntrypoints: number;
  readonly migratedInterpreters: number;
  readonly droppedPrematureLegacyRecords: number;
  readonly skippedUnverifiedLegacyEntrypoints: number;
  readonly totalRecordsAfter: number;
}

export interface MigrateLegacyTrustRecordsOptions {
  readonly platform?: NodeJS.Platform;
  readonly trustContext?: ExecutionTrustContext;
  /** Independently verified ComfyUI release ZIP buffers for re-verifying full release content prior to upgrade. */
  readonly verifiedReleaseArchives?: readonly Buffer[];
  /** Independently verified ComfyUI release ZIP file paths on disk. */
  readonly verifiedReleaseArchivePaths?: readonly string[];
  /** Independently verified expected executable file digest maps keyed by release archive SHA-256. */
  readonly verifiedReleaseManifests?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Optional async resolver returning a release ZIP buffer whose SHA-256 is verified against `trustedReleaseDigests`. */
  readonly resolveVerifiedReleaseArchive?: (releaseArchiveSha256: string) => Promise<Buffer | null>;
}

/**
 * Upgrades legacy `schemaVersion: 1` records and older manifest-less `schemaVersion: 2` entrypoint
 * records in `trusted-execution-records.json` ONLY AFTER re-verifying the complete live executable
 * source tree against independently verified release content (archive buffer/path or manifest whose
 * release archive SHA-256 is in `trustedReleaseDigests`).
 *
 * - Premature v1 records (missing/untrusted `releaseArchiveSha256`) are dropped and NEVER upgraded.
 * - Old v1 or manifest-less v2 entrypoint records without verified release content (or whose live files
 *   diverge from the verified release content by even 1 file/byte) are NOT upgraded!
 */
export async function migrateLegacyTrustRecords(
  hostStateDir: string,
  options?: MigrateLegacyTrustRecordsOptions,
): Promise<LegacyTrustMigrationReport> {
  const platform = options?.platform ?? process.platform;
  const validatedDir = await validateLocalFilesystemPath(hostStateDir, {
    labelZh: '宿主可信记录目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const existing = await loadManagedInstallTrustRecords(validatedDir.realPath, platform);
  const trustedReleases = collectAllowedReleaseDigests(options?.trustContext);

  // Build map of archiveSha256 -> expected executable source manifest (+ optional dependency manifest)
  // strictly from caller/Host-supplied verified release content whose archive SHA-256 is in `trustedReleases`!
  const verifiedManifestByArchiveSha = new Map<
    string,
    { readonly executable: ExecutableSourceManifest; readonly dependency?: ReleaseDependencyManifest }
  >();

  const registerZipBufferIfTrusted = (zipBuf: Buffer): void => {
    const archiveSha = createHash('sha256').update(zipBuf).digest('hex').toLowerCase();
    if (!trustedReleases.has(archiveSha)) return;
    try {
      const executable = computeExecutableSourceManifestFromZipBuffer(zipBuf);
      let dependency: ReleaseDependencyManifest | undefined;
      try {
        dependency = computeReleaseDependencyManifestFromZipBuffer(zipBuf);
      } catch {
        dependency = undefined;
      }
      verifiedManifestByArchiveSha.set(archiveSha, {
        executable,
        ...(dependency ? { dependency } : {}),
      });
    } catch {
      // Ignore corrupt archive
    }
  };

  for (const zipBuf of [
    ...(options?.trustContext?.verifiedReleaseArchives ?? []),
    ...(options?.verifiedReleaseArchives ?? []),
  ]) {
    registerZipBufferIfTrusted(zipBuf);
  }
  for (const zipPath of [
    ...(options?.trustContext?.verifiedReleaseArchivePaths ?? []),
    ...(options?.verifiedReleaseArchivePaths ?? []),
  ]) {
    try {
      const validZip = await validateLocalFilesystemPath(zipPath, {
        labelZh: 'ComfyUI 发行归档文件',
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      const zipBuf = await readFile(validZip.realPath);
      registerZipBufferIfTrusted(zipBuf);
    } catch {
      // Ignore unreadable or untrusted archive path
    }
  }
  for (const manifestMap of [
    options?.trustContext?.verifiedReleaseManifests ?? {},
    options?.verifiedReleaseManifests ?? {},
  ]) {
    for (const [rawSha, digests] of Object.entries(manifestMap)) {
      const normSha = rawSha.trim().toLowerCase();
      if (!isValidSha256Hex(normSha) || !trustedReleases.has(normSha)) continue;
      verifiedManifestByArchiveSha.set(normSha, {
        executable: {
          executableFileDigests: { ...digests },
          executableManifestSha256: computeExecutableManifestSha256(digests),
        },
      });
    }
  }

  const archiveResolver =
    options?.resolveVerifiedReleaseArchive ?? options?.trustContext?.resolveVerifiedReleaseArchive;

  const nextRecords: ManagedInstallTrustRecord[] = [];
  const seenInterpRecordIds = new Set<string>(
    existing
      .filter((r): r is VerifiedInterpreterTrustRecord => r.schemaVersion === 2 && r.credentialKind === 'interpreter')
      .map((r) => r.recordId),
  );
  let migratedEntrypoints = 0;
  let migratedInterpreters = 0;
  let droppedPrematureLegacyRecords = 0;
  let skippedUnverifiedLegacyEntrypoints = 0;
  let mutated = false;

  const tryReverifyAndUpgradeEntrypoint = async (params: {
    readonly recordId: string;
    readonly sourceKind: TrustRecordSourceKind;
    readonly recordedAt: string;
    readonly installRootReal: string;
    readonly comfyCodeDir: string;
    readonly mainPyRealPath?: string;
    readonly mainPySha256?: string;
    readonly coreFileDigests?: Readonly<Record<string, string>>;
    readonly releaseVersion?: string;
    readonly releaseArchiveSha256?: string;
    readonly installState: 'staged_extract' | 'completed';
    readonly installCompletedAt?: string;
    readonly requireDependencyManifest?: boolean;
  }): Promise<VerifiedEntrypointTrustRecord | null> => {
    if (
      !params.mainPyRealPath ||
      !isValidSha256Hex(params.mainPySha256) ||
      !params.coreFileDigests ||
      !existsSync(params.mainPyRealPath)
    ) {
      return null;
    }
    const archiveSha = params.releaseArchiveSha256?.trim().toLowerCase();
    if (!isValidSha256Hex(archiveSha) || !trustedReleases.has(archiveSha)) {
      return null;
    }
    let expectedBundle = verifiedManifestByArchiveSha.get(archiveSha);
    if ((!expectedBundle || (params.requireDependencyManifest && !expectedBundle.dependency)) && archiveResolver) {
      try {
        const fetchedBuf = await archiveResolver(archiveSha);
        if (fetchedBuf) {
          const fetchedSha = createHash('sha256').update(fetchedBuf).digest('hex').toLowerCase();
          if (sha256Equal(fetchedSha, archiveSha)) {
            registerZipBufferIfTrusted(fetchedBuf);
            expectedBundle = verifiedManifestByArchiveSha.get(archiveSha);
          }
        }
      } catch {
        expectedBundle = undefined;
      }
    }
    if (!expectedBundle) {
      return null;
    }
    if (params.requireDependencyManifest && !expectedBundle.dependency) {
      return null;
    }
    const expectedReleaseManifest = expectedBundle.executable;
    try {
      const validCode = await validateLocalFilesystemPath(params.comfyCodeDir, {
        labelZh: 'ComfyUI 代码目录',
        requireExists: true,
        expectKind: 'dir',
        platform,
      });
      const validMain = await validateLocalFilesystemPath(params.mainPyRealPath, {
        labelZh: 'ComfyUI main.py',
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      assertNoPythonHijackShadowFiles(validCode.realPath, 'ComfyUI 代码目录');
      const hasAllCore = COMFY_REQUIRED_CORE_FILES.every((f) =>
        isValidSha256Hex(params.coreFileDigests?.[f]),
      );
      if (
        !hasAllCore ||
        !isPathInsideRoot(validCode.realPath, validMain.realPath) ||
        !sha256Equal(await computeFileSha256Hex(validMain.realPath), params.mainPySha256)
      ) {
        return null;
      }
      for (const [rel, expectedSha] of Object.entries(params.coreFileDigests)) {
        const target = path.join(validCode.realPath, rel);
        const validCore = await validateLocalFilesystemPath(target, {
          labelZh: `ComfyUI 核心模块 ${rel}`,
          requireExists: true,
          expectKind: 'file',
          platform,
        });
        if (
          !isPathInsideRoot(validCode.realPath, validCore.realPath) ||
          !sha256Equal(await computeFileSha256Hex(validCore.realPath), expectedSha)
        ) {
          return null;
        }
      }
      // Re-verify COMPLETE live executable source tree against the independently verified release content!
      const officialCustomNodeFiles = new Set<string>();
      for (const rel of Object.keys(expectedReleaseManifest.executableFileDigests)) {
        if (rel.startsWith('custom_nodes/')) {
          const tail = rel.slice('custom_nodes/'.length);
          if (tail && !tail.includes('/')) {
            officialCustomNodeFiles.add(normalizeManifestRelKey(tail, platform));
          }
        }
      }
      const authorizedSingleFilesForMigration = existing
        .filter(
          (r): r is VerifiedExtensionTrustRecord =>
            r.schemaVersion === 2 &&
            r.credentialKind === 'extension' &&
            r.extensionEntryKind === 'file' &&
            normalizePathCmp(r.comfyCodeDir, platform) === normalizePathCmp(validCode.realPath, platform) &&
            !officialCustomNodeFiles.has(normalizeManifestRelKey(r.extensionDirName, platform)),
        )
        .map((r) => r.extensionDirName);
      const liveManifest = await collectComfyExecutableSourceManifest(validCode.realPath, platform, {
        ...(authorizedSingleFilesForMigration.length > 0
          ? { excludeCustomNodeSingleFiles: authorizedSingleFilesForMigration }
          : {}),
      });
      assertExecutableManifestExactMatch(
        liveManifest,
        expectedReleaseManifest.executableFileDigests,
        expectedReleaseManifest.executableManifestSha256,
        platform,
        '旧版 ComfyUI 发行内容复核',
      );
      await verifyAuthorizedCustomNodes(validCode.realPath, existing, platform, {
        officialCustomNodeFiles,
      });

      if (params.requireDependencyManifest && expectedBundle.dependency) {
        await readVerifiedDependencyFiles({
          comfyCodeDir: validCode.realPath,
          expectedDependencyFileDigests: expectedBundle.dependency.dependencyFileDigests,
          expectedDependencyManifestSha256: expectedBundle.dependency.dependencyManifestSha256,
          platform,
        });
      }
      return {
        schemaVersion: 2,
        credentialKind: 'entrypoint',
        recordId: params.recordId.startsWith('entry_') ? params.recordId : `entry_mig_${params.recordId}`,
        sourceKind: params.sourceKind,
        recordedAt: params.recordedAt,
        installRootReal: params.installRootReal,
        comfyCodeDir: validCode.realPath,
        mainPyRealPath: validMain.realPath,
        mainPySha256: params.mainPySha256.toLowerCase(),
        coreFileDigests: { ...params.coreFileDigests },
        executableManifestVersion: EXECUTABLE_MANIFEST_VERSION,
        executableFileDigests: liveManifest.executableFileDigests,
        executableManifestSha256: liveManifest.executableManifestSha256,
        ...(expectedBundle.dependency
          ? {
              dependencyFileDigests: expectedBundle.dependency.dependencyFileDigests,
              dependencyManifestSha256: expectedBundle.dependency.dependencyManifestSha256,
            }
          : {}),
        ...(params.releaseVersion ? { releaseVersion: params.releaseVersion } : {}),
        releaseArchiveSha256: archiveSha,
        releaseVerificationKind:
          params.sourceKind === 'bootstrap_managed'
            ? sha256Equal(archiveSha, OFFICIAL_COMFY_RELEASE_SHA256)
              ? 'pinned_official_release'
              : 'independent_release_manifest'
            : params.sourceKind === 'host_static_config'
              ? 'host_static_enrolled'
              : params.sourceKind === 'os_registered_distro'
                ? 'os_distro_enrolled'
                : 'operator_enrolled',
        installState: params.installState,
        ...(params.installState === 'completed'
          ? { installCompletedAt: params.installCompletedAt ?? params.recordedAt }
          : {}),
      };
    } catch {
      return null;
    }
  };

  for (const rec of existing) {
    if (rec.schemaVersion === 2) {
      const missingExecutableManifest =
        rec.credentialKind === 'entrypoint' &&
        (rec.executableManifestVersion !== EXECUTABLE_MANIFEST_VERSION ||
          !rec.executableFileDigests ||
          !isValidSha256Hex(rec.executableManifestSha256));
      const missingStagedDependencyManifest =
        rec.credentialKind === 'entrypoint' &&
        rec.sourceKind === 'bootstrap_managed' &&
        rec.installState === 'staged_extract' &&
        (!rec.dependencyFileDigests || !isValidSha256Hex(rec.dependencyManifestSha256));
      if (rec.credentialKind === 'entrypoint' && (missingExecutableManifest || missingStagedDependencyManifest)) {
        const upgraded = await tryReverifyAndUpgradeEntrypoint({
          recordId: rec.recordId,
          sourceKind: rec.sourceKind,
          recordedAt: rec.recordedAt,
          installRootReal: rec.installRootReal,
          comfyCodeDir: rec.comfyCodeDir,
          mainPyRealPath: rec.mainPyRealPath,
          mainPySha256: rec.mainPySha256,
          coreFileDigests: rec.coreFileDigests,
          ...(rec.releaseVersion ? { releaseVersion: rec.releaseVersion } : {}),
          ...(rec.releaseArchiveSha256 ? { releaseArchiveSha256: rec.releaseArchiveSha256 } : {}),
          installState: rec.installState,
          ...(rec.installCompletedAt ? { installCompletedAt: rec.installCompletedAt } : {}),
          ...(missingStagedDependencyManifest ? { requireDependencyManifest: true } : {}),
        });
        if (upgraded) {
          nextRecords.push(upgraded);
          migratedEntrypoints += 1;
          mutated = true;
        } else {
          // Retain un-upgraded old record (which verifyEntrypointAgainstTrustRecord refuses) so re-verification can retry once archive is provided
          nextRecords.push(rec);
          skippedUnverifiedLegacyEntrypoints += 1;
        }
        continue;
      }
      nextRecords.push(rec);
      continue;
    }

    const isPrematureLegacy =
      rec.sourceKind === 'bootstrap_managed' &&
      (!isValidSha256Hex(rec.releaseArchiveSha256) ||
        !trustedReleases.has(rec.releaseArchiveSha256.trim().toLowerCase()));

    let entryVerified = false;
    if (!isPrematureLegacy) {
      const upgraded = await tryReverifyAndUpgradeEntrypoint({
        recordId: rec.recordId,
        sourceKind: rec.sourceKind,
        recordedAt: rec.recordedAt,
        installRootReal: rec.installRootReal,
        comfyCodeDir: rec.comfyCodeDir,
        ...(rec.mainPyRealPath ? { mainPyRealPath: rec.mainPyRealPath } : {}),
        ...(rec.mainPySha256 ? { mainPySha256: rec.mainPySha256 } : {}),
        ...(rec.coreFileDigests ? { coreFileDigests: rec.coreFileDigests } : {}),
        ...(rec.releaseArchiveSha256 ? { releaseArchiveSha256: rec.releaseArchiveSha256 } : {}),
        installState: 'completed',
        installCompletedAt: rec.recordedAt,
      });
      if (upgraded) {
        nextRecords.push(upgraded);
        migratedEntrypoints += 1;
        entryVerified = true;
        mutated = true;
      } else {
        // Keep legacy v1 record only if it had a trusted releaseArchiveSha256 awaiting release content verification;
        // verifyEntrypointAgainstTrustRecord strictly rejects v1 records until upgraded!
        skippedUnverifiedLegacyEntrypoints += 1;
        nextRecords.push(rec);
      }
    } else {
      mutated = true;
    }

    let interpMigrated = false;
    const candidateInterpId = `interp_mig_${rec.recordId}`;
    if (
      !seenInterpRecordIds.has(candidateInterpId) &&
      rec.pythonRealPath &&
      isValidSha256Hex(rec.pythonSha256) &&
      existsSync(rec.pythonRealPath)
    ) {
      try {
        const validPy = await validateLocalFilesystemPath(rec.pythonAliasPath || rec.pythonRealPath, {
          labelZh: 'Python 解释器',
          requireExists: true,
          expectKind: 'file',
          allowLeafSymlinkOnPosix: true,
          platform,
        });
        const pyMatch = await verifyLegacyV1PythonPortion(rec, validPy, platform);
        if (pyMatch) {
          const v2Interp: VerifiedInterpreterTrustRecord = {
            schemaVersion: 2,
            credentialKind: 'interpreter',
            recordId: candidateInterpId,
            sourceKind: rec.sourceKind,
            recordedAt: rec.recordedAt,
            installRootReal: rec.installRootReal,
            ...(rec.comfyCodeDir ? { comfyCodeDir: rec.comfyCodeDir } : {}),
            pythonRealPath: validPy.realPath,
            pythonAliasPath: validPy.resolvedPath,
            pythonSha256: rec.pythonSha256.toLowerCase(),
            ...(rec.basePythonRealPath ? { basePythonRealPath: rec.basePythonRealPath } : {}),
            ...(rec.basePythonSha256 ? { basePythonSha256: rec.basePythonSha256.toLowerCase() } : {}),
            ...(rec.pythonDllName ? { pythonDllName: rec.pythonDllName } : {}),
            ...(rec.pythonDllSha256 ? { pythonDllSha256: rec.pythonDllSha256.toLowerCase() } : {}),
          };
          nextRecords.push(v2Interp);
          seenInterpRecordIds.add(candidateInterpId);
          migratedInterpreters += 1;
          interpMigrated = true;
          mutated = true;
        }
      } catch {
        interpMigrated = false;
      }
    }

    if (isPrematureLegacy) {
      droppedPrematureLegacyRecords += 1;
      void interpMigrated;
    } else if (!entryVerified) {
      void interpMigrated;
    }
  }

  if (mutated) {
    await writeTrustRecordsFileAtomically(validatedDir.realPath, nextRecords);
  }
  return {
    migratedEntrypoints,
    migratedInterpreters,
    droppedPrematureLegacyRecords,
    skippedUnverifiedLegacyEntrypoints,
    totalRecordsAfter: nextRecords.length,
  };
}
