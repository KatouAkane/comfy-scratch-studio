import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type {
  DiscoveredDistroCandidate,
  HardwareProfileSetting,
  OperatorEnrollmentTicket,
} from '../../shared/types.js';
import { isPathInsideRoot } from '../network-security.js';
import {
  EXECUTABLE_PYTHON_FILE_RE,
  POSIX_PYTHON_BASENAME_RE,
  WINDOWS_PYTHON_BASENAME_RE,
  EnvSecurityError,
  type ExecutionTrustContext,
  type ManagedInstallTrustRecord,
  type VerifiedEntrypointTrustRecord,
  type VerifiedExtensionTrustRecord,
  type VerifiedInterpreterTrustRecord,
} from './contracts.js';
import { buildVerifiedExtensionTrustRecord } from './extensions.js';
import { collectTrustedPythonDirectories } from './interpreter.js';
import {
  buildVerifiedEntrypointTrustRecord,
  buildVerifiedInterpreterTrustRecord,
} from './layout.js';
import {
  isWindowsStorePythonAlias,
  resolveSafeLocalRealDirSync,
  validateLocalFilesystemPath,
} from './local-paths.js';
import {
  assertNoPythonHijackShadowFiles,
  collectOsRegisteredDistroCodeDirs,
  computeFileSha256Hex,
  normalizePathCmp,
  resolveAllTrustRecords,
  sha256Equal,
  upsertTrustRecords,
} from './trust-store.js';

const ENROLL_TICKET_TTL_MS = 5 * 60_000;
const MAX_ACTIVE_ENROLL_TICKETS = 12;

interface InternalEnrollmentTicket {
  readonly publicTicket: OperatorEnrollmentTicket;
  readonly installRootDir: string;
  readonly comfyCodeDir: string;
  readonly mainPyPath: string;
  readonly pythonExecPath?: string;
  readonly comfySharedDir?: string;
  readonly hardwareProfile: HardwareProfileSetting;
  readonly customNodeDirs: readonly string[];
  readonly customNodeFiles: readonly string[];
  claimedToken: string | null;
  readonly expiresAtMs: number;
}

export interface PreparedEnrollmentInput {
  readonly comfyInstallDir: string;
  readonly pythonExecPath?: string;
  readonly comfySharedDir?: string;
  readonly hardwareProfile?: HardwareProfileSetting;
}

export interface ConfirmedEnrollmentResult {
  readonly comfyCodeDir: string;
  readonly pythonExecPath?: string;
  readonly comfySharedDir?: string;
  readonly hardwareProfile: HardwareProfileSetting;
  readonly enrolledRecordCount: number;
  readonly customNodeCount: number;
}

async function inspectCandidateTrustDrift(
  realCodeDir: string,
  trustRecords: readonly ManagedInstallTrustRecord[],
  trustContext: ExecutionTrustContext | undefined,
  entrypointRec: VerifiedEntrypointTrustRecord | undefined,
  platform: NodeJS.Platform,
): Promise<{
  readonly mainPyDrifted: boolean;
  readonly unverifiedCustomNodes: readonly string[];
  readonly hasCustomNodeSymlink: boolean;
}> {
  let mainPyDrifted = false;
  if (entrypointRec) {
    try {
      const mainPyPath = path.join(realCodeDir, 'main.py');
      const liveMainSha = await computeFileSha256Hex(mainPyPath);
      if (!sha256Equal(liveMainSha, entrypointRec.mainPySha256)) {
        mainPyDrifted = true;
      }
    } catch {
      mainPyDrifted = true;
    }
  }

  const cnDir = path.join(realCodeDir, 'custom_nodes');
  if (!existsSync(cnDir)) {
    return { mainPyDrifted, unverifiedCustomNodes: [], hasCustomNodeSymlink: false };
  }

  const normCode = normalizePathCmp(realCodeDir, platform);
  const authorizedDirNames = new Set<string>();
  const authorizedFileNames = new Set<string>();

  for (const r of trustRecords) {
    if (
      r.schemaVersion === 2 &&
      r.credentialKind === 'extension' &&
      normalizePathCmp(r.comfyCodeDir, platform) === normCode
    ) {
      const key = normalizePathCmp(r.extensionDirName, platform);
      if (r.extensionEntryKind === 'file') authorizedFileNames.add(key);
      else authorizedDirNames.add(key);
    }
  }
  for (const auth of trustContext?.authorizedExtensions ?? []) {
    const key = normalizePathCmp(auth.extensionDirName.trim(), platform);
    if (!key) continue;
    authorizedDirNames.add(key);
    authorizedFileNames.add(key);
  }
  if (entrypointRec?.executableFileDigests) {
    for (const rel of Object.keys(entrypointRec.executableFileDigests)) {
      if (rel.startsWith('custom_nodes/')) {
        const tail = rel.slice('custom_nodes/'.length);
        if (tail && !tail.includes('/')) {
          authorizedFileNames.add(normalizePathCmp(tail, platform));
        }
      }
    }
  }

  const unverified: string[] = [];
  let hasSymlink = false;
  try {
    const entries = await readdir(cnDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        hasSymlink = true;
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__' || entry.name.endsWith('.disabled')) continue;
        if (!authorizedDirNames.has(normalizePathCmp(entry.name, platform))) {
          unverified.push(entry.name);
        }
        continue;
      }
      if (
        entry.isFile() &&
        !entry.name.endsWith('.disabled') &&
        EXECUTABLE_PYTHON_FILE_RE.test(entry.name)
      ) {
        if (!authorizedFileNames.has(normalizePathCmp(entry.name, platform))) {
          unverified.push(entry.name);
        }
      }
    }
  } catch {
    // Non-fatal during read-only scan annotation
  }
  unverified.sort((a, b) => a.localeCompare(b));
  return { mainPyDrifted, unverifiedCustomNodes: unverified, hasCustomNodeSymlink: hasSymlink };
}

/**
 * Read-only annotation of scanned local ComfyUI distributions with their current
 * cold-start trust status (E1/E2/E3 vs untrusted portable/Akibanzu pack).
 * Never mutates disk trust records.
 */
export async function annotateDistroCandidatesTrust(
  candidates: readonly DiscoveredDistroCandidate[],
  trustContext: ExecutionTrustContext | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<readonly DiscoveredDistroCandidate[]> {
  if (candidates.length === 0) return candidates;
  const trustRecords = await resolveAllTrustRecords(trustContext, platform);
  const osCodeDirs = await collectOsRegisteredDistroCodeDirs(trustContext, platform);

  const staticCandidates: string[] = [];
  if (trustContext?.hostConfiguredInstallDir?.trim()) {
    const staticRoot = resolveSafeLocalRealDirSync(
      trustContext.hostConfiguredInstallDir.trim(),
      platform,
    );
    if (staticRoot) {
      for (const candidate of [
        staticRoot,
        resolveSafeLocalRealDirSync(path.join(staticRoot, 'ComfyUI'), platform),
        resolveSafeLocalRealDirSync(
          path.join(staticRoot, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI'),
          platform,
        ),
      ]) {
        if (candidate) staticCandidates.push(normalizePathCmp(candidate, platform));
      }
    }
  }

  const persistedEntrypointByCode = new Map<string, VerifiedEntrypointTrustRecord>();
  for (const r of trustRecords) {
    if (
      r.schemaVersion === 2 &&
      r.credentialKind === 'entrypoint' &&
      r.installState === 'completed'
    ) {
      persistedEntrypointByCode.set(normalizePathCmp(r.comfyCodeDir, platform), r);
    }
  }
  const osCodeSet = new Set(osCodeDirs.map((d) => normalizePathCmp(d, platform)));
  const staticSet = new Set(staticCandidates);

  return await Promise.all(
    candidates.map(async (cand) => {
      const realCodeDir = resolveSafeLocalRealDirSync(cand.comfyCodeDir, platform) ?? cand.comfyCodeDir;
      const normCode = normalizePathCmp(realCodeDir, platform);
      const persistedRec = persistedEntrypointByCode.get(normCode);

      if (persistedRec) {
        const drift = await inspectCandidateTrustDrift(
          realCodeDir,
          trustRecords,
          trustContext,
          persistedRec,
          platform,
        );
        if (!drift.mainPyDrifted && drift.unverifiedCustomNodes.length === 0 && !drift.hasCustomNodeSymlink) {
          return {
            ...cand,
            coldStartTrusted: true,
            coldStartTrustAnchor: 'host_trust_record' as const,
            coldStartNoticeZh: '已登记宿主 SHA-256 执行信任凭据，支持插件自动冷启。',
          };
        }
        const preview = drift.unverifiedCustomNodes.slice(0, 4).join('、');
        const reason = drift.mainPyDrifted
          ? '入口 main.py 已更新变动'
          : drift.hasCustomNodeSymlink
            ? 'custom_nodes 含符号链接'
            : `检测到新增未登记扩展（${preview}${drift.unverifiedCustomNodes.length > 4 ? ' 等' : ''}）`;
        return {
          ...cand,
          coldStartTrusted: false,
          coldStartTrustAnchor: 'host_trust_record' as const,
          coldStartNoticeZh: `${reason}，请点击「授权由插件自动冷启」重新核对并刷新本地 SHA-256 信任凭据（或改用外部附着模式）。`,
        };
      }

      const isStatic = staticSet.has(normCode);
      const isOsRegistered = !isStatic && osCodeSet.has(normCode);
      if (isStatic || isOsRegistered) {
        const anchor = isStatic ? ('host_static_config' as const) : ('os_registered_distro' as const);
        const drift = await inspectCandidateTrustDrift(
          realCodeDir,
          trustRecords,
          trustContext,
          undefined,
          platform,
        );
        if (drift.unverifiedCustomNodes.length === 0 && !drift.hasCustomNodeSymlink) {
          return {
            ...cand,
            coldStartTrusted: true,
            coldStartTrustAnchor: anchor,
            coldStartNoticeZh: isStatic
              ? '匹配宿主静态配置目录，支持插件自动冷启。'
              : '匹配系统登记发行版，支持插件自动冷启。',
          };
        }
        const preview = drift.unverifiedCustomNodes.slice(0, 4).join('、');
        return {
          ...cand,
          coldStartTrusted: false,
          coldStartTrustAnchor: anchor,
          coldStartNoticeZh: drift.hasCustomNodeSymlink
            ? '检测到 custom_nodes 含符号链接，请先移除后重新授权或使用外部附着模式。'
            : `检测到待人工核对的 custom_nodes（${preview}${drift.unverifiedCustomNodes.length > 4 ? ' 等' : ''}），首次冷启请点「授权由插件自动冷启」确认并写入本地 SHA-256 信任锚，或使用外部附着模式。`,
        };
      }

      return {
        ...cand,
        coldStartTrusted: false,
        coldStartTrustAnchor: 'untrusted_portable' as const,
        coldStartNoticeZh:
          '便携/秋叶等外部整合包默认走「外部附着模式」零报错共用模型并连 :8188；如需插件自动冷启，请点次按钮完成显式人工授权登记。',
      };
    }),
  );
}

async function resolveEnrollmentLayout(
  comfyInstallDir: string,
  platform: NodeJS.Platform,
): Promise<{
  readonly installRootDir: string;
  readonly comfyCodeDir: string;
  readonly packageRoot: string;
  readonly mainPyPath: string;
}> {
  const validatedInstall = await validateLocalFilesystemPath(comfyInstallDir.trim(), {
    labelZh: 'ComfyUI 安装目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const candidates = [
    { codeDir: validatedInstall.realPath, isPackageRoot: false },
    { codeDir: path.join(validatedInstall.realPath, 'ComfyUI'), isPackageRoot: true },
    {
      codeDir: path.join(validatedInstall.realPath, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI'),
      isPackageRoot: true,
    },
  ];
  for (const cand of candidates) {
    const mainPy = path.join(cand.codeDir, 'main.py');
    if (!existsSync(mainPy)) continue;
    const validCode = await validateLocalFilesystemPath(cand.codeDir, {
      labelZh: 'ComfyUI 代码目录',
      requireExists: true,
      expectKind: 'dir',
      platform,
    });
    const validMain = await validateLocalFilesystemPath(mainPy, {
      labelZh: 'ComfyUI 入口 main.py',
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validCode.realPath, validMain.realPath)) {
      continue;
    }
    assertNoPythonHijackShadowFiles(validCode.realPath, 'ComfyUI 代码目录');
    return {
      installRootDir: validatedInstall.realPath,
      comfyCodeDir: validCode.realPath,
      packageRoot: cand.isPackageRoot ? validatedInstall.realPath : path.dirname(validCode.realPath),
      mainPyPath: validMain.realPath,
    };
  }
  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_LAYOUT',
    400,
    `在「${validatedInstall.realPath}」下未找到可授权的 ComfyUI main.py 布局。`,
  );
}

async function scanCustomNodesForEnrollment(
  comfyCodeDir: string,
  platform: NodeJS.Platform,
): Promise<{ readonly customNodeDirs: readonly string[]; readonly customNodeFiles: readonly string[] }> {
  const cnDir = path.join(comfyCodeDir, 'custom_nodes');
  if (!existsSync(cnDir)) {
    return { customNodeDirs: [], customNodeFiles: [] };
  }
  const validCn = await validateLocalFilesystemPath(cnDir, {
    labelZh: 'ComfyUI custom_nodes 目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  if (!isPathInsideRoot(comfyCodeDir, validCn.realPath)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      'custom_nodes 目录越出 ComfyUI 代码目录边界，已拒绝授权。',
    );
  }
  const entries = await readdir(validCn.realPath, { withFileTypes: true });
  const customNodeDirs: string[] = [];
  const customNodeFiles: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `custom_nodes 包含符号链接或目录联接「${entry.name}」，拒绝自动授权，请先移除或改用外部附着模式。`,
      );
    }
    if (entry.isDirectory()) {
      if (entry.name === '__pycache__' || entry.name.endsWith('.disabled')) continue;
      customNodeDirs.push(entry.name);
      continue;
    }
    if (entry.isFile() && !entry.name.endsWith('.disabled') && EXECUTABLE_PYTHON_FILE_RE.test(entry.name)) {
      customNodeFiles.push(entry.name);
    }
  }
  customNodeDirs.sort((a, b) => a.localeCompare(b));
  customNodeFiles.sort((a, b) => a.localeCompare(b));
  return { customNodeDirs, customNodeFiles };
}

/**
 * Two-step explicit operator enrollment for local portable / Qiuye ComfyUI distributions.
 * Never weakens bare `POST /api/env/apply` (`E_ENV_UNTRUSTED_ENTRYPOINT`); requires
 * `prepare -> claim -> confirm` with explicit user review of real `main.py`, `python`,
 * and pre-existing `custom_nodes/*`, then persists v2 `operator_enrolled` SHA-256 trust records.
 */
export class OperatorColdStartEnrollmentManager {
  private readonly tickets = new Map<string, InternalEnrollmentTicket>();
  private readonly trustContext: ExecutionTrustContext | undefined;
  private readonly dshHome: string | undefined;
  private readonly platform: NodeJS.Platform;

  constructor(options?: {
    readonly trustContext?: ExecutionTrustContext;
    readonly dshHome?: string;
    readonly platform?: NodeJS.Platform;
  }) {
    this.trustContext = options?.trustContext;
    this.dshHome = options?.dshHome ?? options?.trustContext?.dshHome;
    this.platform = options?.platform ?? process.platform;
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, item] of this.tickets) {
      if (item.expiresAtMs <= now) {
        this.tickets.delete(id);
      }
    }
    while (this.tickets.size > MAX_ACTIVE_ENROLL_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (!oldest) break;
      this.tickets.delete(oldest);
    }
  }

  async prepareEnrollment(input: PreparedEnrollmentInput): Promise<OperatorEnrollmentTicket> {
    this.pruneExpired();
    if (!this.trustContext?.hostStateDir?.trim()) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '当前宿主未配置持久化信任状态目录，无法登记显式冷启授权，请改用外部附着模式。',
      );
    }
    const layout = await resolveEnrollmentLayout(input.comfyInstallDir, this.platform);

    let validatedPythonPath: string | undefined;
    const rawPy = input.pythonExecPath?.trim();
    if (rawPy) {
      if (isWindowsStorePythonAlias(rawPy)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_PYTHON',
          400,
          '拒绝将 Microsoft Store WindowsApps 假别名登记为冷启解释器。',
        );
      }
      const validPy = await validateLocalFilesystemPath(rawPy, {
        labelZh: 'Python 解释器',
        requireExists: true,
        expectKind: 'file',
        allowLeafSymlinkOnPosix: true,
        platform: this.platform,
      });
      const baseName = path.basename(validPy.resolvedPath);
      const validName =
        this.platform === 'win32'
          ? WINDOWS_PYTHON_BASENAME_RE.test(baseName)
          : POSIX_PYTHON_BASENAME_RE.test(baseName);
      if (!validName) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_PYTHON',
          400,
          `解释器文件名「${baseName}」不是受信任的 Python 可执行文件名。`,
        );
      }
      const pyDirReal = resolveSafeLocalRealDirSync(path.dirname(validPy.resolvedPath), this.platform);
      const trustedDirs = collectTrustedPythonDirectories({
        comfyCodeDir: layout.comfyCodeDir,
        packageRoot: layout.packageRoot,
        ...(this.dshHome ? { dshHome: this.dshHome } : {}),
        platform: this.platform,
      });
      const inTrustedLayout =
        pyDirReal !== null &&
        trustedDirs.some((d) => normalizePathCmp(d, this.platform) === normalizePathCmp(pyDirReal, this.platform));
      if (!inTrustedLayout) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_PYTHON',
          400,
          `Python 解释器「${validPy.resolvedPath}」不在该整合包的合法布局目录内，已拒绝登记。`,
        );
      }
      assertNoPythonHijackShadowFiles(pyDirReal, 'Python 解释器目录');
      validatedPythonPath = this.platform === 'win32' ? validPy.realPath : validPy.resolvedPath;
    }

    let validatedSharedDir: string | undefined;
    if (input.comfySharedDir?.trim()) {
      const validShared = await validateLocalFilesystemPath(input.comfySharedDir.trim(), {
        labelZh: '共享模型目录',
        requireExists: true,
        expectKind: 'dir',
        platform: this.platform,
      });
      validatedSharedDir = validShared.realPath;
    }

    const { customNodeDirs, customNodeFiles } = await scanCustomNodesForEnrollment(
      layout.comfyCodeDir,
      this.platform,
    );
    const totalCustomNodes = customNodeDirs.length + customNodeFiles.length;
    const riskWarningsZh: string[] = [
      `授权后插件将在需要出图时自动冷启「${layout.mainPyPath}」并持续校验源码 SHA-256，若文件事后被篡改将立即拦截。`,
    ];
    if (validatedPythonPath) {
      riskWarningsZh.push(`同时登记专用解释器「${validatedPythonPath}」的二进制摘要作为本地冷启信任锚。`);
    }
    if (totalCustomNodes > 0) {
      const preview = [...customNodeDirs, ...customNodeFiles].slice(0, 6).join('、');
      riskWarningsZh.push(
        `检测到 ${totalCustomNodes} 个既有第三方 custom_nodes（${preview}${totalCustomNodes > 6 ? ' 等' : ''}），启动时将由 ComfyUI 加载执行；请确认它们来自可信来源。`,
      );
    }

    const ticketId = `enroll_${randomUUID()}`;
    const expiresAtMs = Date.now() + ENROLL_TICKET_TTL_MS;
    const publicTicket: OperatorEnrollmentTicket = {
      ticketId,
      installRootDir: layout.installRootDir,
      comfyCodeDir: layout.comfyCodeDir,
      mainPyPath: layout.mainPyPath,
      pythonExecPath: validatedPythonPath ?? null,
      comfySharedDir: validatedSharedDir ?? null,
      customNodeDirs,
      customNodeFiles,
      riskWarningsZh,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    this.tickets.set(ticketId, {
      publicTicket,
      installRootDir: layout.installRootDir,
      comfyCodeDir: layout.comfyCodeDir,
      mainPyPath: layout.mainPyPath,
      ...(validatedPythonPath ? { pythonExecPath: validatedPythonPath } : {}),
      ...(validatedSharedDir ? { comfySharedDir: validatedSharedDir } : {}),
      hardwareProfile: input.hardwareProfile ?? 'auto',
      customNodeDirs,
      customNodeFiles,
      claimedToken: null,
      expiresAtMs,
    });
    return publicTicket;
  }

  claimConfirmationToken(ticketId: string): {
    readonly ticketId: string;
    readonly confirmationToken: string;
    readonly expiresAt: string;
  } {
    this.pruneExpired();
    const item = this.tickets.get(ticketId);
    if (!item) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '冷启授权确认单不存在或已过期，请重新生成确认单。',
      );
    }
    const confirmationToken = randomBytes(24).toString('hex');
    item.claimedToken = confirmationToken;
    return {
      ticketId,
      confirmationToken,
      expiresAt: item.publicTicket.expiresAt,
    };
  }

  async confirmAndEnroll(params: {
    readonly ticketId: string;
    readonly confirmationToken: string;
    readonly userConfirmed: boolean;
    readonly acknowledgeCustomNodes?: boolean;
  }): Promise<ConfirmedEnrollmentResult> {
    this.pruneExpired();
    if (!this.trustContext?.hostStateDir?.trim()) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '当前宿主未配置持久化信任状态目录，无法写入信任凭据。',
      );
    }
    if (params.userConfirmed !== true) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '冷启授权必须由用户显式勾选确认（userConfirmed=true）。',
      );
    }
    const item = this.tickets.get(params.ticketId);
    if (!item || !item.claimedToken) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '冷启授权确认单无效、未领取确认凭证或已过期。',
      );
    }
    const expectedBuf = Buffer.from(item.claimedToken, 'utf8');
    const actualBuf = Buffer.from(params.confirmationToken.trim(), 'utf8');
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '冷启授权确认凭证不匹配，已拒绝写入信任记录。',
      );
    }
    const totalCustomNodes = item.customNodeDirs.length + item.customNodeFiles.length;
    if (totalCustomNodes > 0 && params.acknowledgeCustomNodes !== true) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        '该整合包含第三方 custom_nodes，请勾选确认其执行风险后再完成授权。',
      );
    }
    // Single-use ticket: consume before disk writes
    this.tickets.delete(params.ticketId);

    const records: ManagedInstallTrustRecord[] = [];
    for (const dirName of item.customNodeDirs) {
      const extRec: VerifiedExtensionTrustRecord = await buildVerifiedExtensionTrustRecord({
        sourceKind: 'operator_enrolled',
        installRootDir: item.installRootDir,
        comfyCodeDir: item.comfyCodeDir,
        extensionDirName: dirName,
        extensionEntryKind: 'dir',
        platform: this.platform,
      });
      records.push(extRec);
    }
    for (const fileName of item.customNodeFiles) {
      const fileRec: VerifiedExtensionTrustRecord = await buildVerifiedExtensionTrustRecord({
        sourceKind: 'operator_enrolled',
        installRootDir: item.installRootDir,
        comfyCodeDir: item.comfyCodeDir,
        extensionDirName: fileName,
        extensionEntryKind: 'file',
        platform: this.platform,
      });
      records.push(fileRec);
    }

    const entrypointRecord: VerifiedEntrypointTrustRecord = {
      ...(await buildVerifiedEntrypointTrustRecord({
        sourceKind: 'operator_enrolled',
        installRootDir: item.installRootDir,
        comfyCodeDir: item.comfyCodeDir,
        releaseVerificationKind: 'operator_enrolled',
        excludeCustomNodeSingleFiles: item.customNodeFiles,
        installState: 'completed',
        platform: this.platform,
      })),
      singleFileAuthorizationVersion: 1,
    };
    records.push(entrypointRecord);

    if (item.pythonExecPath) {
      const interpRecord: VerifiedInterpreterTrustRecord = await buildVerifiedInterpreterTrustRecord({
        sourceKind: 'operator_enrolled',
        installRootDir: item.installRootDir,
        comfyCodeDir: item.comfyCodeDir,
        pythonExecPath: item.pythonExecPath,
        platform: this.platform,
      });
      records.push(interpRecord);
    }

    await upsertTrustRecords(this.trustContext.hostStateDir, records, this.platform);
    return {
      comfyCodeDir: item.comfyCodeDir,
      ...(item.pythonExecPath ? { pythonExecPath: item.pythonExecPath } : {}),
      ...(item.comfySharedDir ? { comfySharedDir: item.comfySharedDir } : {}),
      hardwareProfile: item.hardwareProfile,
      enrolledRecordCount: records.length,
      customNodeCount: totalCustomNodes,
    };
  }
}
