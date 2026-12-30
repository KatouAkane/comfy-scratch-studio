import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { isPathInsideRoot } from '../network-security.js';
import {
  MAX_MAIN_PY_BYTES,
  SIMULATOR_COMFY_MAIN_PREFIX,
  COMFY_MAIN_MARKERS,
  COMFY_REQUIRED_CORE_FILES,
  COMFY_REQUIRED_CORE_DIRS,
  EXECUTABLE_MANIFEST_VERSION,
  EnvSecurityError,
  type EntrypointTrustAnchorKind,
  type TrustRecordSourceKind,
  type EntrypointReleaseVerificationKind,
  type VerifiedInterpreterTrustRecord,
  type VerifiedEntrypointTrustRecord,
  type ManagedInstallTrustRecord,
  type ExecutionTrustContext,
} from './contracts.js';
import {
  validateLocalFilesystemPath,
  resolveSafeLocalRealDirSync,
  readBoundedFilePrefix,
  verifyWindowsBasePythonHomeSync,
  parsePyvenvHomeSync,
} from './local-paths.js';
import {
  computeFileSha256Hex,
  normalizePathCmp,
  isValidSha256Hex,
  upsertTrustRecords,
  collectAllowedReleaseDigests,
  resolveAllTrustRecords,
  collectOsRegisteredDistroCodeDirs,
  assertNoPythonHijackShadowFiles,
} from './trust-store.js';
import {
  computeExecutableManifestSha256,
  normalizeManifestRelKey,
  collectComfyExecutableSourceManifest,
  assertExecutableManifestExactMatch,
} from './manifest.js';
import {
  type ReleaseDependencyManifest,
} from './dependencies.js';
import {
  inspectExtensionEnrollment,
  verifyAuthorizedCustomNodes,
} from './extensions.js';
import {
  migrateLegacyTrustRecords,
  verifyEntrypointAgainstTrustRecord,
} from './trust-validation.js';

export async function collectCoreComfyFileDigests(
  comfyCodeDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{
  readonly mainPyRealPath: string;
  readonly mainPySha256: string;
  readonly coreFileDigests: Readonly<Record<string, string>>;
}> {
  const validatedCode = await validateLocalFilesystemPath(comfyCodeDir, {
    labelZh: 'ComfyUI 代码目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const validatedMain = await validateLocalFilesystemPath(
    path.join(validatedCode.realPath, 'main.py'),
    {
      labelZh: 'ComfyUI main.py',
      requireExists: true,
      expectKind: 'file',
      platform,
    },
  );
  if (!isPathInsideRoot(validatedCode.realPath, validatedMain.realPath)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      'ComfyUI main.py 越出代码目录边界，已拒绝采集摘要。',
    );
  }
  const mainPySha256 = await computeFileSha256Hex(validatedMain.realPath);
  const digests: Record<string, string> = {};
  for (const rel of COMFY_REQUIRED_CORE_FILES) {
    const candidate = path.join(validatedCode.realPath, rel);
    const validCore = await validateLocalFilesystemPath(candidate, {
      labelZh: `ComfyUI 核心模块 ${rel}`,
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validatedCode.realPath, validCore.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `ComfyUI 核心模块 ${rel} 越出代码目录边界，已拒绝采集摘要。`,
      );
    }
    digests[rel] = await computeFileSha256Hex(validCore.realPath);
  }
  const comfyInit = path.join(validatedCode.realPath, 'comfy', '__init__.py');
  if (existsSync(comfyInit)) {
    const validInit = await validateLocalFilesystemPath(comfyInit, {
      labelZh: 'ComfyUI comfy/__init__.py',
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validatedCode.realPath, validInit.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        'ComfyUI comfy/__init__.py 越出代码目录边界，已拒绝采集摘要。',
      );
    }
    digests['comfy/__init__.py'] = await computeFileSha256Hex(validInit.realPath);
  }
  return {
    mainPyRealPath: validatedMain.realPath,
    mainPySha256,
    coreFileDigests: digests,
  };
}

/**
 * Builds Split Credential #1 (`credentialKind: 'interpreter'`).
 * Strictly inspects ONLY the Python interpreter, its base Python home, and Python DLL.
 * NEVER reads, hashes, or trusts `main.py` or any ComfyUI code directory!
 */
export async function buildVerifiedInterpreterTrustRecord(params: {
  readonly recordId?: string;
  readonly sourceKind: TrustRecordSourceKind;
  readonly installRootDir: string;
  readonly comfyCodeDir?: string;
  readonly pythonExecPath: string;
  readonly basePythonExecPath?: string;
  readonly platform?: NodeJS.Platform;
}): Promise<VerifiedInterpreterTrustRecord> {
  const platform = params.platform ?? process.platform;
  const validInstall = await validateLocalFilesystemPath(params.installRootDir, {
    labelZh: 'ComfyUI 安装根目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });

  let comfyCodeDirResolved: string | undefined;
  if (params.comfyCodeDir?.trim()) {
    const validCodePath = await validateLocalFilesystemPath(params.comfyCodeDir.trim(), {
      labelZh: 'ComfyUI 代码目录',
      requireExists: false,
      platform,
    });
    comfyCodeDirResolved = validCodePath.realPath;
  }

  const validPy = await validateLocalFilesystemPath(params.pythonExecPath.trim(), {
    labelZh: 'Python 解释器',
    requireExists: true,
    expectKind: 'file',
    allowLeafSymlinkOnPosix: true,
    platform,
  });
  const pythonRealPath = validPy.realPath;
  const pythonAliasPath = validPy.resolvedPath;
  const pythonSha256 = await computeFileSha256Hex(validPy.realPath);

  let basePythonRealPath: string | undefined;
  let basePythonSha256: string | undefined;
  let pythonDllName: string | undefined;
  let pythonDllSha256: string | undefined;

  if (platform === 'win32') {
    const baseDirect = verifyWindowsBasePythonHomeSync(validPy.realPath);
    if (baseDirect.ok && baseDirect.pythonDllPath && baseDirect.pythonDllName) {
      pythonDllName = baseDirect.pythonDllName;
      pythonDllSha256 = await computeFileSha256Hex(baseDirect.pythonDllPath);
    } else {
      const venvRoot = path.dirname(path.dirname(validPy.realPath));
      const homeDirRaw = parsePyvenvHomeSync(path.join(venvRoot, 'pyvenv.cfg'));
      const basePathCand =
        params.basePythonExecPath?.trim() ||
        (homeDirRaw ? path.join(homeDirRaw, 'python.exe') : '');
      if (basePathCand && existsSync(basePathCand)) {
        const baseInfo = verifyWindowsBasePythonHomeSync(basePathCand);
        if (baseInfo.ok && baseInfo.realPath) {
          basePythonRealPath = baseInfo.realPath;
          basePythonSha256 = await computeFileSha256Hex(baseInfo.realPath);
          if (baseInfo.pythonDllPath && baseInfo.pythonDllName) {
            pythonDllName = baseInfo.pythonDllName;
            pythonDllSha256 = await computeFileSha256Hex(baseInfo.pythonDllPath);
          }
        }
      }
    }
  } else if (params.basePythonExecPath?.trim() && existsSync(params.basePythonExecPath.trim())) {
    const validBase = await validateLocalFilesystemPath(params.basePythonExecPath.trim(), {
      labelZh: '基础 Python 解释器',
      requireExists: true,
      expectKind: 'file',
      allowLeafSymlinkOnPosix: true,
      platform,
    });
    basePythonRealPath = validBase.realPath;
    basePythonSha256 = await computeFileSha256Hex(validBase.realPath);
  }

  return {
    schemaVersion: 2,
    credentialKind: 'interpreter',
    recordId: params.recordId ?? `interp_${randomUUID()}`,
    sourceKind: params.sourceKind,
    recordedAt: new Date().toISOString(),
    installRootReal: validInstall.realPath,
    ...(comfyCodeDirResolved ? { comfyCodeDir: comfyCodeDirResolved } : {}),
    pythonRealPath,
    pythonAliasPath,
    pythonSha256,
    ...(basePythonRealPath ? { basePythonRealPath } : {}),
    ...(basePythonSha256 ? { basePythonSha256 } : {}),
    ...(pythonDllName ? { pythonDllName } : {}),
    ...(pythonDllSha256 ? { pythonDllSha256 } : {}),
  };
}

/**
 * Builds Split Credential #2 (`credentialKind: 'entrypoint'`).
 * For `bootstrap_managed`, REQUIRES an independently verified release archive SHA-256
 * (`pinned_official_release` or `independent_release_manifest`).
 */
export async function buildVerifiedEntrypointTrustRecord(params: {
  readonly recordId?: string;
  readonly sourceKind: TrustRecordSourceKind;
  readonly installRootDir: string;
  readonly comfyCodeDir: string;
  readonly releaseVersion?: string;
  readonly releaseArchiveSha256?: string;
  readonly releaseVerificationKind: EntrypointReleaseVerificationKind;
  readonly dependencyManifest?: ReleaseDependencyManifest;
  readonly excludeCustomNodeSingleFiles?: readonly string[];
  readonly installState?: 'staged_extract' | 'completed';
  readonly installCompletedAt?: string;
  readonly platform?: NodeJS.Platform;
}): Promise<VerifiedEntrypointTrustRecord> {
  const platform = params.platform ?? process.platform;
  const installState = params.installState ?? 'completed';
  if (params.sourceKind === 'bootstrap_managed') {
    if (!isValidSha256Hex(params.releaseArchiveSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '受管 ComfyUI 入口凭据必须绑定经独立核验的发行归档 SHA-256 摘要，拒绝提前签发。',
      );
    }
    if (
      params.releaseVerificationKind !== 'pinned_official_release' &&
      params.releaseVerificationKind !== 'independent_release_manifest'
    ) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '受管 ComfyUI 入口凭据必须来自独立发行摘要或官方固定清单校验。',
      );
    }
  }

  const validInstall = await validateLocalFilesystemPath(params.installRootDir, {
    labelZh: 'ComfyUI 安装根目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const validCode = await validateLocalFilesystemPath(params.comfyCodeDir, {
    labelZh: 'ComfyUI 代码目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });

  assertNoPythonHijackShadowFiles(validCode.realPath, 'ComfyUI 代码目录');
  const core = await collectCoreComfyFileDigests(validCode.realPath, platform);
  const fullManifest = await collectComfyExecutableSourceManifest(validCode.realPath, platform, {
    ...(params.excludeCustomNodeSingleFiles?.length
      ? { excludeCustomNodeSingleFiles: params.excludeCustomNodeSingleFiles }
      : {}),
  });
  const nowIso = new Date().toISOString();

  return {
    schemaVersion: 2,
    credentialKind: 'entrypoint',
    recordId: params.recordId ?? `entry_${randomUUID()}`,
    sourceKind: params.sourceKind,
    recordedAt: nowIso,
    installRootReal: validInstall.realPath,
    comfyCodeDir: validCode.realPath,
    mainPyRealPath: core.mainPyRealPath,
    mainPySha256: core.mainPySha256,
    coreFileDigests: core.coreFileDigests,
    executableManifestVersion: EXECUTABLE_MANIFEST_VERSION,
    executableFileDigests: fullManifest.executableFileDigests,
    executableManifestSha256: fullManifest.executableManifestSha256,
    ...(params.dependencyManifest
      ? {
          dependencyFileDigests: params.dependencyManifest.dependencyFileDigests,
          dependencyManifestSha256: params.dependencyManifest.dependencyManifestSha256,
        }
      : {}),
    ...(params.releaseVersion ? { releaseVersion: params.releaseVersion } : {}),
    ...(params.releaseArchiveSha256
      ? { releaseArchiveSha256: params.releaseArchiveSha256.trim().toLowerCase() }
      : {}),
    releaseVerificationKind: params.releaseVerificationKind,
    installState,
    ...(installState === 'completed'
      ? { installCompletedAt: params.installCompletedAt ?? nowIso }
      : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* W3-01 / W3R-01: Trusted ComfyUI Layout & Interpreter Provenance            */
/* -------------------------------------------------------------------------- */

export interface VerifiedComfyLayout {
  readonly installRootReal: string;
  readonly comfyCodeDir: string;
  readonly packageRoot: string;
  readonly mainPyPath: string;
  readonly entrypointTrustAnchor: EntrypointTrustAnchorKind;
}

export async function verifyTrustedComfyLayout(
  comfyInstallDir: string,
  platform: NodeJS.Platform = process.platform,
  trustContext?: ExecutionTrustContext,
  options?: { readonly allowStagedExtract?: boolean },
): Promise<VerifiedComfyLayout> {
  const validatedInstall = await validateLocalFilesystemPath(comfyInstallDir, {
    labelZh: 'ComfyUI 安装目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });

  const candidateSubPaths: readonly { readonly codeRel: readonly string[]; readonly isPackageRoot: boolean }[] = [
    { codeRel: [], isPackageRoot: false },
    { codeRel: ['ComfyUI'], isPackageRoot: true },
    { codeRel: ['ComfyUI-Installs', 'ComfyUI', 'ComfyUI'], isPackageRoot: true },
  ];

  for (const cand of candidateSubPaths) {
    const codeDirCandidate =
      cand.codeRel.length === 0
        ? validatedInstall.realPath
        : path.join(validatedInstall.realPath, ...cand.codeRel);
    const mainCandidate = path.join(codeDirCandidate, 'main.py');
    if (!existsSync(mainCandidate)) continue;

    const validatedCodeDir = await validateLocalFilesystemPath(codeDirCandidate, {
      labelZh: 'ComfyUI 代码目录',
      requireExists: true,
      expectKind: 'dir',
      platform,
    });
    const validatedMainPy = await validateLocalFilesystemPath(mainCandidate, {
      labelZh: 'ComfyUI main.py',
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validatedInstall.realPath, validatedMainPy.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        'ComfyUI main.py 越出了安装目录边界，已拒绝。',
      );
    }

    const st = await stat(validatedMainPy.realPath);
    if (st.size <= 0 || st.size > MAX_MAIN_PY_BYTES) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_LAYOUT',
        400,
        `ComfyUI main.py 体积异常（${st.size} bytes），拒绝信任该安装目录。`,
      );
    }
    const rawHead = await readBoundedFilePrefix(validatedMainPy.realPath, 65_536);
    if (rawHead.includes(0)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_LAYOUT',
        400,
        'ComfyUI main.py 包含二进制空字节，不是合法 Python 源码。',
      );
    }
    const text = rawHead.toString('utf8');
    if (text.startsWith(SIMULATOR_COMFY_MAIN_PREFIX)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_LAYOUT',
        400,
        '检测到沙盒占位 main.py，不能作为真实 ComfyUI 安装目录启用。',
      );
    }

    // W3R-01: Require BOTH genuine ComfyUI entrypoint markers AND complete non-symlink core module tree!
    const matchedMarkers = COMFY_MAIN_MARKERS.filter((marker) => text.includes(marker));
    if (matchedMarkers.length < 2) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_LAYOUT',
        400,
        `目录「${validatedCodeDir.realPath}」中的 main.py 缺少完整 ComfyUI 入口结构特征，拒绝作为可信 ComfyUI 安装布局。`,
      );
    }
    for (const coreFile of COMFY_REQUIRED_CORE_FILES) {
      const cfPath = path.join(validatedCodeDir.realPath, coreFile);
      let ok = false;
      try {
        const lst = lstatSync(cfPath);
        ok = !lst.isSymbolicLink() && lst.isFile() && lst.size > 0 && lst.size <= MAX_MAIN_PY_BYTES;
        if (ok) {
          const coreHead = await readBoundedFilePrefix(cfPath, 4096);
          if (coreHead.includes(0)) ok = false;
        }
      } catch {
        ok = false;
      }
      if (!ok) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_LAYOUT',
          400,
          `目录「${validatedCodeDir.realPath}」缺少受信任的 ComfyUI 核心模块「${coreFile}」（或为符号链接/空文件/二进制污染），已拒绝。`,
        );
      }
    }
    for (const coreDir of COMFY_REQUIRED_CORE_DIRS) {
      const cdPath = path.join(validatedCodeDir.realPath, coreDir);
      let ok = false;
      try {
        const lst = lstatSync(cdPath);
        ok = !lst.isSymbolicLink() && lst.isDirectory();
      } catch {
        ok = false;
      }
      if (!ok) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_LAYOUT',
          400,
          `目录「${validatedCodeDir.realPath}」缺少受信任的 ComfyUI 核心目录「${coreDir}/」（或为符号链接），已拒绝。`,
        );
      }
    }
    assertNoPythonHijackShadowFiles(validatedCodeDir.realPath, 'ComfyUI 代码目录');

    // W3R-01: Independent Entrypoint Trust Anchor OUTSIDE the inspected directory tree!
    // Selecting an arbitrary directory via HTTP API cannot confer execution publisher identity on main.py.
    let entrypointTrustAnchor: EntrypointTrustAnchorKind | null = null;
    const trustedReleaseDigests = collectAllowedReleaseDigests(trustContext);

    // Anchor E1: Host-private entrypoint credential with live SHA-256 verification of COMPLETE executable source manifest & authorized extensions
    // W3R5-03: If a legacy v1 or manifest-less v2 record blocks verification AND Host `trustContext` supplies
    // independently verified release material, run `migrateLegacyTrustRecords` once and retry verification!
    const hasConfiguredReleaseMaterial = Boolean(
      trustContext?.hostStateDir &&
        ((trustContext.verifiedReleaseArchives?.length ?? 0) > 0 ||
          (trustContext.verifiedReleaseArchivePaths?.length ?? 0) > 0 ||
          (trustContext.verifiedReleaseManifests &&
            Object.keys(trustContext.verifiedReleaseManifests).length > 0) ||
          typeof trustContext.resolveVerifiedReleaseArchive === 'function'),
    );
    let trustRecords = await resolveAllTrustRecords(trustContext, platform);
    const enrollLocalEntrypoint = async (
      sourceKind: 'host_static_config' | 'os_registered_distro',
      existingTrustRecords: readonly ManagedInstallTrustRecord[],
      previous?: VerifiedEntrypointTrustRecord,
    ) => {
      const installRootDir = previous?.installRootReal ?? validatedInstall.realPath;
      const comfyCodeDir = validatedCodeDir.realPath;
      const { records, approvedBundled } = await inspectExtensionEnrollment({
        sourceKind, installRootDir, comfyCodeDir, existingTrustRecords, platform,
        ...(trustContext ? { trustContext } : {}),
        ...(trustContext?.authorizedExtensions ? { authorizedExtensions: trustContext.authorizedExtensions } : {}),
      });
      const independent = records.filter(r => r.extensionEntryKind === 'file').map(r => r.extensionDirName);
      const candidate = await buildVerifiedEntrypointTrustRecord({
        sourceKind, installRootDir, comfyCodeDir, platform,
        releaseVerificationKind: sourceKind === 'host_static_config' ? 'host_static_enrolled' : 'os_distro_enrolled',
        excludeCustomNodeSingleFiles: independent,
      });
      const files = candidate.executableFileDigests!;
      const bundled = Object.fromEntries(Object.entries(files).filter(([name]) => /^custom_nodes\/[^/]+$/i.test(name)));
      assertExecutableManifestExactMatch(
        { executableFileDigests: bundled, executableManifestSha256: computeExecutableManifestSha256(bundled) },
        approvedBundled, computeExecutableManifestSha256(approvedBundled), platform, '单文件发行材料',
      );
      const officialCustomNodeFiles = new Set(Object.keys(approvedBundled).map(
        rel => normalizeManifestRelKey(rel.slice('custom_nodes/'.length), platform),
      ));
      await verifyAuthorizedCustomNodes(comfyCodeDir, records, platform, { officialCustomNodeFiles });
      if (previous) {
        const old = { ...previous.executableFileDigests };
        const independentKeys = new Set(independent.map(name => normalizeManifestRelKey('custom_nodes/' + name, platform)));
        for (const rel of Object.keys(old)) {
          if (independentKeys.has(normalizeManifestRelKey(rel, platform))) delete old[rel];
        }
        assertExecutableManifestExactMatch({
          executableFileDigests: files, executableManifestSha256: candidate.executableManifestSha256!,
        }, old, computeExecutableManifestSha256(old), platform, '原入口凭据');
      }
      if (trustContext?.hostStateDir) {
        await upsertTrustRecords(trustContext.hostStateDir, [
          ...records, { ...candidate, singleFileAuthorizationVersion: 1 },
        ], platform);
      }
    };
    const tryMatchPersistedEntrypoint = async (
      recordsToCheck: readonly ManagedInstallTrustRecord[],
    ): Promise<boolean> => {
      for (const rec of recordsToCheck) {
        if (
          await verifyEntrypointAgainstTrustRecord(
            rec,
            validatedCodeDir.realPath,
            validatedMainPy.realPath,
            platform,
            recordsToCheck,
            {
              ...(options?.allowStagedExtract ? { allowStagedExtract: true } : {}),
              trustedReleaseDigests,
            },
          )
        ) {
          if (rec.schemaVersion === 2 && rec.credentialKind === 'entrypoint' &&
              (rec.sourceKind === 'host_static_config' || rec.sourceKind === 'os_registered_distro') &&
              rec.singleFileAuthorizationVersion !== 1) {
            await enrollLocalEntrypoint(rec.sourceKind, recordsToCheck, rec);
          }
          return true;
        }
      }
      return false;
    };

    try {
      if (await tryMatchPersistedEntrypoint(trustRecords)) {
        entrypointTrustAnchor = 'host_trust_record';
      }
    } catch (entryErr) {
      const isLegacyUpgradeError =
        entryErr instanceof EnvSecurityError &&
        entryErr.code === 'E_ENV_UNTRUSTED_ENTRYPOINT' &&
        /旧版.*缺少完整可执行源码清单/.test(entryErr.message);
      if (isLegacyUpgradeError && hasConfiguredReleaseMaterial && trustContext?.hostStateDir) {
        const migReport = await migrateLegacyTrustRecords(trustContext.hostStateDir, {
          platform,
          trustContext,
        });
        if (migReport.migratedEntrypoints > 0) {
          trustRecords = await resolveAllTrustRecords(trustContext, platform);
          if (await tryMatchPersistedEntrypoint(trustRecords)) {
            entrypointTrustAnchor = 'host_trust_record';
          }
        }
      }
      if (!entrypointTrustAnchor) {
        throw entryErr;
      }
    }

    // Anchor E2: Host-configured static install directory (cordis.patch.yml / Host startup config)
    // Independently verifies pre-existing custom_nodes BEFORE enrolling entrypoint & extension credentials!
    if (!entrypointTrustAnchor && trustContext?.hostConfiguredInstallDir?.trim()) {
      const staticRoot = resolveSafeLocalRealDirSync(
        trustContext.hostConfiguredInstallDir.trim(),
        platform,
      );
      if (staticRoot) {
        const staticCandidates = [
          staticRoot,
          resolveSafeLocalRealDirSync(path.join(staticRoot, 'ComfyUI'), platform),
          resolveSafeLocalRealDirSync(
            path.join(staticRoot, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI'),
            platform,
          ),
        ].filter((p): p is string => Boolean(p));
        if (
          staticCandidates.some(
            (c) =>
              normalizePathCmp(c, platform) === normalizePathCmp(validatedCodeDir.realPath, platform),
          )
        ) {
          // Verify all enabled third-party custom_nodes (directories & single-file nodes) have independent authorization BEFORE enrolling!
          await enrollLocalEntrypoint('host_static_config', trustRecords);
          entrypointTrustAnchor = 'host_static_config';
        }
      }
    }

    // Anchor E3: OS-registered supported distro (ComfyUI Desktop / Stability Matrix)
    // Independently verifies pre-existing custom_nodes (directories & single-file nodes) BEFORE enrolling entrypoint & extension credentials!
    if (!entrypointTrustAnchor) {
      const osCodeDirs = await collectOsRegisteredDistroCodeDirs(trustContext, platform);
      if (
        osCodeDirs.some(
          (c) =>
            normalizePathCmp(c, platform) === normalizePathCmp(validatedCodeDir.realPath, platform),
        )
      ) {
        // Verify all enabled third-party custom_nodes (directories & single-file nodes) have independent authorization BEFORE enrolling!
        await enrollLocalEntrypoint('os_registered_distro', trustRecords);
        entrypointTrustAnchor = 'os_registered_distro';
      }
    }

    if (!entrypointTrustAnchor) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `ComfyUI 安装目录「${validatedCodeDir.realPath}」缺少独立于待验证目录树的执行信任依据` +
          `（既无宿主受管安装记录摘要，也非宿主静态配置目录或系统登记的 ComfyUI Desktop/Stability Matrix），` +
          `手工选择目录不能授予本地脚本执行权限；如需连接外部整合包请使用外部附着模式，或通过一键受管部署/宿主配置建立信任记录。`,
      );
    }

    const packageRoot = cand.isPackageRoot
      ? validatedInstall.realPath
      : path.dirname(validatedCodeDir.realPath);
    return {
      installRootReal: validatedInstall.realPath,
      comfyCodeDir: validatedCodeDir.realPath,
      packageRoot,
      mainPyPath: validatedMainPy.realPath,
      entrypointTrustAnchor,
    };
  }

  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_LAYOUT',
    400,
    `在「${validatedInstall.realPath}」下未找到可信的 ComfyUI main.py 布局。`,
  );
}
