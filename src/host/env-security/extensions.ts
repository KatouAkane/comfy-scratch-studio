import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isPathInsideRoot } from '../network-security.js';
import {
  EXECUTABLE_PYTHON_FILE_RE,
  EXECUTABLE_MANIFEST_VERSION,
  EnvSecurityError,
  type ExtensionTrustSourceKind,
  type VerifiedExtensionTrustRecord,
  type ManagedInstallTrustRecord,
  type ApprovedExtensionAuthorization,
  type ExecutionTrustContext,
} from './contracts.js';
import {
  validateLocalFilesystemPath,
} from './local-paths.js';
import {
  computeFileSha256Hex,
  sha256Equal,
  normalizePathCmp,
  isValidSha256Hex,
  upsertVerifiedExtensionTrustRecord,
  collectAllowedReleaseDigests,
} from './trust-store.js';
import {
  type ExecutableSourceManifest,
  computeExecutableManifestSha256,
  normalizeManifestRelKey,
  collectExecutableSourceManifestForDirectory,
  computeExecutableSourceManifestFromZipBuffer,
  assertExecutableManifestExactMatch,
} from './manifest.js';

export async function buildVerifiedExtensionTrustRecord(params: {
  readonly recordId?: string;
  readonly sourceKind: ExtensionTrustSourceKind;
  readonly installRootDir: string;
  readonly comfyCodeDir: string;
  readonly extensionDirName: string;
  readonly extensionEntryKind?: 'dir' | 'file';
  readonly nodeId?: string;
  readonly pinnedTag?: string;
  readonly archiveSha256?: string;
  readonly expectedManifest?: ExecutableSourceManifest;
  readonly platform?: NodeJS.Platform;
}): Promise<VerifiedExtensionTrustRecord> {
  const platform = params.platform ?? process.platform;
  const entryKind = params.extensionEntryKind ?? 'dir';
  const trimmedName = params.extensionDirName.trim();
  if (!trimmedName || trimmedName.includes('/') || trimmedName.includes('\\') || trimmedName === '.' || trimmedName === '..') {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `扩展名称非法：${params.extensionDirName}`);
  }
  if (params.sourceKind === 'custom_node_managed' && !isValidSha256Hex(params.archiveSha256)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `受管扩展「${trimmedName}」缺少独立核验的归档 SHA-256 摘要，拒绝签发扩展信任凭据。`,
    );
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
  const extTargetPath = path.join(validCode.realPath, 'custom_nodes', trimmedName);
  const validExt = await validateLocalFilesystemPath(extTargetPath, {
    labelZh: entryKind === 'file' ? `ComfyUI 单文件扩展 ${trimmedName}` : `ComfyUI 扩展目录 ${trimmedName}`,
    requireExists: true,
    expectKind: entryKind === 'file' ? 'file' : 'dir',
    platform,
  });
  if (!isPathInsideRoot(validCode.realPath, validExt.realPath)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `扩展「${trimmedName}」越出 ComfyUI 代码目录边界，已拒绝。`,
    );
  }
  let manifest: ExecutableSourceManifest;
  if (entryKind === 'file') {
    const fileSha = await computeFileSha256Hex(validExt.realPath);
    const digests: Record<string, string> = { [trimmedName]: fileSha };
    manifest = {
      executableFileDigests: digests,
      executableManifestSha256: computeExecutableManifestSha256(digests),
    };
  } else {
    manifest = await collectExecutableSourceManifestForDirectory(validExt.realPath, {
      platform,
      excludeCustomNodeSubdirs: false,
      labelZh: `ComfyUI 扩展「${trimmedName}」`,
    });
  }
  if (params.expectedManifest) {
    assertExecutableManifestExactMatch(
      manifest,
      params.expectedManifest.executableFileDigests,
      params.expectedManifest.executableManifestSha256,
      platform,
      `ComfyUI 扩展「${trimmedName}」`,
    );
  }
  return {
    schemaVersion: 2,
    credentialKind: 'extension',
    recordId: params.recordId ?? `ext_${randomUUID()}`,
    sourceKind: params.sourceKind,
    recordedAt: new Date().toISOString(),
    installRootReal: validInstall.realPath,
    comfyCodeDir: validCode.realPath,
    extensionDirName: trimmedName,
    ...(entryKind === 'file' ? { extensionEntryKind: 'file' as const } : {}),
    ...(params.nodeId ? { nodeId: params.nodeId } : {}),
    ...(params.pinnedTag ? { pinnedTag: params.pinnedTag } : {}),
    ...(params.archiveSha256 ? { archiveSha256: params.archiveSha256.trim().toLowerCase() } : {}),
    executableManifestVersion: EXECUTABLE_MANIFEST_VERSION,
    executableFileDigests: manifest.executableFileDigests,
    executableManifestSha256: manifest.executableManifestSha256,
  };
}

async function resolveApprovedExtensionExpectedManifest(
  auth: ApprovedExtensionAuthorization,
  platform: NodeJS.Platform,
): Promise<{ readonly manifest: ExecutableSourceManifest; readonly verifiedArchiveSha256?: string }> {
  const label = `扩展「${auth.extensionDirName}」独立授权依据`;
  if (auth.verifiedArchiveBytes || auth.verifiedArchivePath) {
    if (!isValidSha256Hex(auth.archiveSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${label}提供了归档但缺少合法的预期 archiveSha256，已拒绝。`,
      );
    }
    let zipBuf: Buffer;
    if (auth.verifiedArchiveBytes) {
      zipBuf = auth.verifiedArchiveBytes;
    } else {
      const validZip = await validateLocalFilesystemPath(auth.verifiedArchivePath!, {
        labelZh: `${label}归档文件`,
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      zipBuf = await readFile(validZip.realPath);
    }
    const actualZipSha = createHash('sha256').update(zipBuf).digest('hex');
    if (!sha256Equal(actualZipSha, auth.archiveSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${label}归档 SHA-256 摘要不匹配，已拒绝。`,
      );
    }
    const manifest = computeExecutableSourceManifestFromZipBuffer(zipBuf, {
      stripSingleTopFolder: true,
      excludeCustomNodeSubdirs: false,
    });
    return { manifest, verifiedArchiveSha256: actualZipSha };
  }

  if (auth.executableFileDigests && typeof auth.executableFileDigests === 'object') {
    const sortedDigests: Record<string, string> = {};
    for (const k of Object.keys(auth.executableFileDigests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const v = auth.executableFileDigests[k];
      if (!isValidSha256Hex(v)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${label}包含非法文件摘要项「${k}」，已拒绝。`,
        );
      }
      sortedDigests[k] = v.trim().toLowerCase();
    }
    const computedSha = computeExecutableManifestSha256(sortedDigests);
    if (auth.executableManifestSha256 && !sha256Equal(computedSha, auth.executableManifestSha256)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${label}的清单总摘要与文件摘要表不一致，已拒绝。`,
      );
    }
    return {
      manifest: {
        executableFileDigests: sortedDigests,
        executableManifestSha256: computedSha,
      },
      ...(isValidSha256Hex(auth.archiveSha256) ? { verifiedArchiveSha256: auth.archiveSha256.trim().toLowerCase() } : {}),
    };
  }

  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_ENTRYPOINT',
    400,
    `${label}缺少可核验的归档或预期可执行源码摘要清单，不能凭当前磁盘内容自行授权。`,
  );
}

async function loadReleaseFileVerifier(
  trustContext: ExecutionTrustContext | undefined,
  platform: NodeJS.Platform,
): Promise<(name: string, digest: string) => Promise<boolean>> {
  const allowedByRelKey = new Map<string, Set<string>>();
  if (!trustContext) return async () => false;
  const trustedReleases = collectAllowedReleaseDigests(trustContext);

  const ingestDigests = (digests: Readonly<Record<string, string>>): void => {
    for (const [rel, sha] of Object.entries(digests)) {
      if (!rel.startsWith('custom_nodes/') || !isValidSha256Hex(sha)) continue;
      const tail = rel.slice('custom_nodes/'.length);
      if (!tail || tail.includes('/')) continue;
      const key = normalizeManifestRelKey(tail, platform);
      let set = allowedByRelKey.get(key);
      if (!set) {
        set = new Set<string>();
        allowedByRelKey.set(key, set);
      }
      set.add(sha.trim().toLowerCase());
    }
  };

  const registerZipIfTrusted = (zipBuf: Buffer): boolean => {
    const archiveSha = createHash('sha256').update(zipBuf).digest('hex').toLowerCase();
    if (!trustedReleases.has(archiveSha)) return false;
    try {
      const manifest = computeExecutableSourceManifestFromZipBuffer(zipBuf);
      ingestDigests(manifest.executableFileDigests);
      loadedDigests.add(archiveSha);
      return true;
    } catch {
      return false;
    }
  };

  const loadedDigests = new Set<string>();
  for (const zipBuf of trustContext.verifiedReleaseArchives ?? []) {
    registerZipIfTrusted(zipBuf);
  }
  for (const zipPath of trustContext.verifiedReleaseArchivePaths ?? []) {
    try {
      const validZip = await validateLocalFilesystemPath(zipPath, {
        labelZh: 'ComfyUI 发行归档文件',
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      const zipBuf = await readFile(validZip.realPath);
      registerZipIfTrusted(zipBuf);
    } catch {
      // Ignore unreadable or untrusted archive path
    }
  }
  for (const [rawSha, digests] of Object.entries(trustContext.verifiedReleaseManifests ?? {})) {
    const normSha = rawSha.trim().toLowerCase();
    if (!isValidSha256Hex(normSha) || !trustedReleases.has(normSha)) continue;
    ingestDigests(digests);
    loadedDigests.add(normSha);
  }
  const resolver = trustContext.resolveVerifiedReleaseArchive;
  const remaining = new Set([...trustedReleases].filter(sha => !loadedDigests.has(sha)));
  return async (name, digest) => {
    const key = normalizeManifestRelKey(name, platform);
    if (allowedByRelKey.get(key)?.has(digest)) return true;
    if (!resolver) return false;
    for (const sha of remaining) {
      remaining.delete(sha);
      try {
        const archive = await resolver(sha);
        if (archive && sha256Equal(createHash('sha256').update(archive).digest('hex'), sha)) {
          registerZipIfTrusted(archive);
          if (allowedByRelKey.get(key)?.has(digest)) return true;
        }
      } catch {
        // Other trusted releases may still provide the file.
      }
    }
    return false;
  };
}

/**
 * Verifies every loadable entry under `<comfyCodeDir>/custom_nodes/` — BOTH subdirectories AND
 * top-level loadable single-file nodes (e.g. `*.py` / `EXECUTABLE_PYTHON_FILE_RE`) — against an
 * INDEPENDENT authorization basis before any entrypoint or extension credential is minted/persisted!
 *
 * - Directory extensions MUST match an existing `VerifiedExtensionTrustRecord` or an explicit
 *   `ApprovedExtensionAuthorization` (verified archive or expected digest manifest).
 * - Single-file loadable nodes MUST match either:
 *   1) an existing single-file `VerifiedExtensionTrustRecord`,
 *   2) an explicit `ApprovedExtensionAuthorization` (verified archive or expected digest manifest), OR
 *   3) an independently verified official ComfyUI release file digest (whose archive SHA-256 is in
 *      `trustedReleaseDigests`).
 *
 * Pre-existing third-party directories or single-file nodes without independent material are strictly
 * rejected BEFORE any credential is minted or persisted!
 */
interface ExtensionEnrollmentInput {
  readonly sourceKind: Exclude<ExtensionTrustSourceKind, 'custom_node_managed'>;
  readonly installRootDir: string;
  readonly comfyCodeDir: string;
  readonly hostStateDir?: string;
  readonly existingTrustRecords?: readonly ManagedInstallTrustRecord[];
  readonly authorizedExtensions?: readonly ApprovedExtensionAuthorization[];
  readonly trustContext?: ExecutionTrustContext;
  readonly platform?: NodeJS.Platform;
}

export async function enrollExistingExtensionsForComfyCodeDir(params: ExtensionEnrollmentInput): Promise<readonly VerifiedExtensionTrustRecord[]> {
  return (await inspectExtensionEnrollment(params)).records;
}

export async function inspectExtensionEnrollment(params: ExtensionEnrollmentInput) {
  const approvedBundled: Record<string, string> = Object.create(null);
  const platform = params.platform ?? process.platform;
  const customNodesDir = path.join(params.comfyCodeDir, 'custom_nodes');
  if (!existsSync(customNodesDir)) return { records: [], approvedBundled };
  const validCode = await validateLocalFilesystemPath(params.comfyCodeDir, {
    labelZh: 'ComfyUI 代码目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const validCn = await validateLocalFilesystemPath(customNodesDir, {
    labelZh: 'ComfyUI custom_nodes 目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  if (!isPathInsideRoot(validCode.realPath, validCn.realPath)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      'custom_nodes 目录越出 ComfyUI 代码目录边界，已拒绝登记。',
    );
  }
  const existingAuthorized = (params.existingTrustRecords ?? []).filter(
    (r): r is VerifiedExtensionTrustRecord =>
      r.schemaVersion === 2 &&
      r.credentialKind === 'extension' &&
      normalizePathCmp(r.comfyCodeDir, platform) === normalizePathCmp(validCode.realPath, platform),
  );
  const approvedList = params.authorizedExtensions ?? [];

  const entries = await readdir(validCn.realPath, { withFileTypes: true });
  const recordsToPersist: VerifiedExtensionTrustRecord[] = [];
  const allVerifiedRecords: VerifiedExtensionTrustRecord[] = [];
  let verifyReleaseFile: Awaited<ReturnType<typeof loadReleaseFileVerifier>> | undefined;

  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `custom_nodes 目录包含符号链接/联接「${entry.name}」，已拒绝登记。`,
      );
    }
    if (entry.isDirectory()) {
      if (entry.name === '__pycache__' || entry.name.endsWith('.disabled')) continue;

      // 1. Already independently authorized in host trust records -> verify exact live match
      const existingRec = existingAuthorized.find(
        (r) =>
          (r.extensionEntryKind ?? 'dir') === 'dir' &&
          normalizePathCmp(r.extensionDirName, platform) === normalizePathCmp(entry.name, platform),
      );
      if (existingRec) {
        if (existingRec.sourceKind === 'custom_node_managed' && !isValidSha256Hex(existingRec.archiveSha256)) {
          throw new EnvSecurityError(
            'E_ENV_UNTRUSTED_ENTRYPOINT',
            400,
            `受管扩展「custom_nodes/${entry.name}」的独立授权凭据缺少归档摘要，已拒绝登记。`,
          );
        }
        const liveExtManifest = await collectExecutableSourceManifestForDirectory(
          path.join(validCn.realPath, entry.name),
          {
            platform,
            excludeCustomNodeSubdirs: false,
            labelZh: `ComfyUI 扩展「custom_nodes/${entry.name}」`,
          },
        );
        assertExecutableManifestExactMatch(
          liveExtManifest,
          existingRec.executableFileDigests,
          existingRec.executableManifestSha256,
          platform,
          `ComfyUI 扩展「custom_nodes/${entry.name}」`,
        );
        allVerifiedRecords.push(existingRec);
        continue;
      }

      // 2. Must match an explicit independent authorization specification (NEVER auto-trust arbitrary disk contents!)
      const matchedApproval = approvedList.find(
        (a) => normalizePathCmp(a.extensionDirName.trim(), platform) === normalizePathCmp(entry.name, platform),
      );
      if (!matchedApproval) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `首次登记检测到缺少独立授权依据的已有第三方扩展「custom_nodes/${entry.name}」，禁止将磁盘现存扩展直接纳入可信集合；请通过独立授权清单核验或先将其停用（.disabled）后再登记。`,
        );
      }

      const { manifest: expectedManifest, verifiedArchiveSha256 } =
        await resolveApprovedExtensionExpectedManifest(matchedApproval, platform);
      const extRec = await buildVerifiedExtensionTrustRecord({
        sourceKind: matchedApproval.sourceKind ?? params.sourceKind,
        installRootDir: params.installRootDir,
        comfyCodeDir: validCode.realPath,
        extensionDirName: entry.name,
        extensionEntryKind: 'dir',
        ...(matchedApproval.nodeId ? { nodeId: matchedApproval.nodeId } : {}),
        ...(matchedApproval.pinnedTag ? { pinnedTag: matchedApproval.pinnedTag } : {}),
        ...(verifiedArchiveSha256 ? { archiveSha256: verifiedArchiveSha256 } : {}),
        expectedManifest,
        platform,
      });
      recordsToPersist.push(extRec);
      allVerifiedRecords.push(extRec);
      continue;
    }

    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.disabled')) continue;
    if (!EXECUTABLE_PYTHON_FILE_RE.test(entry.name)) continue;

    // W3R6-01: Top-level loadable single-file node under `custom_nodes/` (e.g., `foo.py`, `websocket_image_save.py`).
    // ComfyUI `nodes.py` loads top-level `.py` files directly; NEVER auto-trust them into the entrypoint manifest!
    const singleFilePath = path.join(validCn.realPath, entry.name);
    const validSingleFile = await validateLocalFilesystemPath(singleFilePath, {
      labelZh: `ComfyUI 单文件扩展 custom_nodes/${entry.name}`,
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validCn.realPath, validSingleFile.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `单文件扩展「custom_nodes/${entry.name}」越出 custom_nodes 目录边界，已拒绝登记。`,
      );
    }
    const actualFileSha = await computeFileSha256Hex(validSingleFile.realPath);
    const liveSingleManifest: ExecutableSourceManifest = {
      executableFileDigests: { [entry.name]: actualFileSha },
      executableManifestSha256: computeExecutableManifestSha256({ [entry.name]: actualFileSha }),
    };

    // 1. Existing persisted single-file extension credential
    const existingFileRec = existingAuthorized.find(
      (r) =>
        r.extensionEntryKind === 'file' &&
        normalizePathCmp(r.extensionDirName, platform) === normalizePathCmp(entry.name, platform),
    );
    if (existingFileRec) {
      assertExecutableManifestExactMatch(
        liveSingleManifest,
        existingFileRec.executableFileDigests,
        existingFileRec.executableManifestSha256,
        platform,
        `ComfyUI 单文件扩展「custom_nodes/${entry.name}」`,
      );
      allVerifiedRecords.push(existingFileRec);
      continue;
    }

    // 2. Explicit independent authorization for third-party single-file extension
    const matchedSingleApproval = approvedList.find(
      (a) => normalizePathCmp(a.extensionDirName.trim(), platform) === normalizePathCmp(entry.name, platform),
    );
    if (matchedSingleApproval) {
      const { manifest: expectedManifest, verifiedArchiveSha256 } =
        await resolveApprovedExtensionExpectedManifest(matchedSingleApproval, platform);
      const extFileRec = await buildVerifiedExtensionTrustRecord({
        sourceKind: matchedSingleApproval.sourceKind ?? params.sourceKind,
        installRootDir: params.installRootDir,
        comfyCodeDir: validCode.realPath,
        extensionDirName: entry.name,
        extensionEntryKind: 'file',
        ...(matchedSingleApproval.nodeId ? { nodeId: matchedSingleApproval.nodeId } : {}),
        ...(matchedSingleApproval.pinnedTag ? { pinnedTag: matchedSingleApproval.pinnedTag } : {}),
        ...(verifiedArchiveSha256 ? { archiveSha256: verifiedArchiveSha256 } : {}),
        expectedManifest,
        platform,
      });
      recordsToPersist.push(extFileRec);
      allVerifiedRecords.push(extFileRec);
      continue;
    }

    // 3. Official release-bundled single-file node matched against trusted release material (e.g. `websocket_image_save.py`)
    verifyReleaseFile ??= await loadReleaseFileVerifier(params.trustContext, platform);
    if (await verifyReleaseFile(entry.name, actualFileSha)) {
      approvedBundled['custom_nodes/' + entry.name] = actualFileSha;
      continue;
    }

    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `首次登记检测到缺少独立授权依据的单文件扩展「custom_nodes/${entry.name}」（既无独立扩展授权清单/归档，也未匹配受信发行版摘要），禁止将其直接纳入入口可信清单；请提供受信发行材料、独立扩展授权清单或先停用（.disabled）后再登记。`,
    );
  }

  // Persist ONLY after EVERY loadable directory and single-file node in `custom_nodes/` has passed independent verification!
  if (params.hostStateDir) {
    for (const extRec of recordsToPersist) {
      await upsertVerifiedExtensionTrustRecord(params.hostStateDir, extRec, platform);
    }
  }
  return { records: allVerifiedRecords, approvedBundled };
}

export async function verifyAuthorizedCustomNodes(
  comfyCodeDirReal: string,
  allTrustRecords: readonly ManagedInstallTrustRecord[],
  platform: NodeJS.Platform,
  options?: { readonly officialCustomNodeFiles?: ReadonlySet<string> },
): Promise<void> {
  const customNodesDir = path.join(comfyCodeDirReal, 'custom_nodes');
  if (!existsSync(customNodesDir)) return;
  const validCn = await validateLocalFilesystemPath(customNodesDir, {
    labelZh: 'ComfyUI custom_nodes 目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  if (!isPathInsideRoot(comfyCodeDirReal, validCn.realPath)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      'custom_nodes 目录越出 ComfyUI 代码目录边界，已拒绝执行。',
    );
  }

  const authorizedExts = allTrustRecords.filter(
    (r): r is VerifiedExtensionTrustRecord =>
      r.schemaVersion === 2 &&
      r.credentialKind === 'extension' &&
      normalizePathCmp(r.comfyCodeDir, platform) === normalizePathCmp(comfyCodeDirReal, platform),
  );
  const officialFiles = options?.officialCustomNodeFiles;

  const entries = await readdir(validCn.realPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `custom_nodes 包含符号链接/目录联接「${entry.name}」，已拒绝执行。`,
      );
    }
    if (entry.isDirectory()) {
      if (entry.name === '__pycache__' || entry.name.endsWith('.disabled')) {
        continue;
      }

      const matchedExt = authorizedExts.find(
        (r) =>
          (r.extensionEntryKind ?? 'dir') === 'dir' &&
          normalizePathCmp(r.extensionDirName, platform) === normalizePathCmp(entry.name, platform),
      );
      if (!matchedExt) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `检测到未经独立授权的扩展目录「custom_nodes/${entry.name}」，已拒绝执行。`,
        );
      }
      if (matchedExt.sourceKind === 'custom_node_managed' && !isValidSha256Hex(matchedExt.archiveSha256)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `受管扩展「custom_nodes/${entry.name}」的独立授权凭据缺少归档摘要，已拒绝执行。`,
        );
      }
      const extDirPath = path.join(validCn.realPath, entry.name);
      const liveExtManifest = await collectExecutableSourceManifestForDirectory(extDirPath, {
        platform,
        excludeCustomNodeSubdirs: false,
        labelZh: `ComfyUI 扩展「custom_nodes/${entry.name}」`,
      });
      assertExecutableManifestExactMatch(
        liveExtManifest,
        matchedExt.executableFileDigests,
        matchedExt.executableManifestSha256,
        platform,
        `ComfyUI 扩展「custom_nodes/${entry.name}」`,
      );
      continue;
    }

    if (!entry.isFile() || entry.name.endsWith('.disabled') || !EXECUTABLE_PYTHON_FILE_RE.test(entry.name)) {
      continue;
    }

    // Release-bundled top-level files already pinned in the entrypoint manifest were strictly verified there.
    if (officialFiles?.has(normalizeManifestRelKey(entry.name, platform))) {
      continue;
    }

    const matchedFileExt = authorizedExts.find(
      (r) =>
        r.extensionEntryKind === 'file' &&
        normalizePathCmp(r.extensionDirName, platform) === normalizePathCmp(entry.name, platform),
    );
    if (!matchedFileExt) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `检测到未经独立授权的单文件扩展「custom_nodes/${entry.name}」，已拒绝执行。`,
      );
    }
    const singleFilePath = path.join(validCn.realPath, entry.name);
    const validSingle = await validateLocalFilesystemPath(singleFilePath, {
      labelZh: `ComfyUI 单文件扩展 custom_nodes/${entry.name}`,
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validCn.realPath, validSingle.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `单文件扩展「custom_nodes/${entry.name}」越出 custom_nodes 目录边界，已拒绝执行。`,
      );
    }
    const actualSha = await computeFileSha256Hex(validSingle.realPath);
    const liveSingleManifest: ExecutableSourceManifest = {
      executableFileDigests: { [entry.name]: actualSha },
      executableManifestSha256: computeExecutableManifestSha256({ [entry.name]: actualSha }),
    };
    assertExecutableManifestExactMatch(
      liveSingleManifest,
      matchedFileExt.executableFileDigests,
      matchedFileExt.executableManifestSha256,
      platform,
      `ComfyUI 单文件扩展「custom_nodes/${entry.name}」`,
    );
  }
}
