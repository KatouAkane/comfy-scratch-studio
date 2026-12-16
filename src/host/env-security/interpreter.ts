import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import {
  WINDOWS_PYTHON_BASENAME_RE,
  POSIX_PYTHON_BASENAME_RE,
  DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS,
  EnvSecurityError,
  type PythonTrustAnchorKind,
  type ExecutionTrustContext,
} from './contracts.js';
import {
  isWindowsStorePythonAlias,
  validateLocalFilesystemPath,
  validateLocalFilesystemPathSync,
  resolveSafeLocalRealDirSync,
  resolveSafeLocalRealFileSync,
  inspectPeBinaryBuffer,
  readBoundedFilePrefix,
  isSimulatorStubBuffer,
  parsePyvenvHomeSync,
  verifyPosixPythonBinarySync,
} from './local-paths.js';
import {
  computeFileSha256Hex,
  sha256Equal,
  normalizePathCmp,
  isTrustedAuthenticodeSubject,
  verifyWindowsAuthenticodeSignature,
  resolveAllTrustRecords,
  collectTrustedDshPythonHomesSync,
  isPosixSystemPythonRoot,
  assertNoPythonHijackShadowFiles,
} from './trust-store.js';
import {
  verifyWindowsBasePythonTrustAnchor,
  verifyPythonAgainstTrustRecord,
} from './trust-validation.js';
import {
  type VerifiedComfyLayout,
  verifyTrustedComfyLayout,
} from './layout.js';

/**
 * Verifies a base Python executable before invoking `python -m venv` in BootstrapProvisioner.
 * Requires independent trust (Host-owned DSH runtime, OS Authenticode signature on exe + DLL,
 * Host trust record, or POSIX OS system root).
 */
export async function verifyTrustedBasePythonForBootstrap(params: {
  readonly pythonExecPath: string;
  readonly trustContext?: ExecutionTrustContext;
  readonly platform?: NodeJS.Platform;
}): Promise<{
  readonly pythonExecPath: string;
  readonly pythonRealPath: string;
  readonly trustAnchor: PythonTrustAnchorKind;
}> {
  const platform = params.platform ?? process.platform;
  const raw = params.pythonExecPath.trim();
  if (!raw || isWindowsStorePythonAlias(raw)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '基础 Python 解释器为空或指向 WindowsApps 假别名，拒绝用于创建虚拟环境。',
    );
  }
  const validated = await validateLocalFilesystemPath(raw, {
    labelZh: '基础 Python 解释器',
    requireExists: true,
    expectKind: 'file',
    allowLeafSymlinkOnPosix: true,
    platform,
  });
  const baseName = path.basename(validated.resolvedPath);
  const nameValid =
    platform === 'win32'
      ? WINDOWS_PYTHON_BASENAME_RE.test(baseName)
      : POSIX_PYTHON_BASENAME_RE.test(baseName);
  if (!nameValid) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `基础解释器文件名「${baseName}」不是合法 Python 可执行文件名。`,
    );
  }

  if (platform === 'win32') {
    const baseTrust = await verifyWindowsBasePythonTrustAnchor(
      validated.realPath,
      params.trustContext,
    );
    if (baseTrust.trusted && baseTrust.anchor) {
      return {
        pythonExecPath: validated.realPath,
        pythonRealPath: validated.realPath,
        trustAnchor: baseTrust.anchor,
      };
    }
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `拒绝调用未通过独立信任校验的基础 Python 解释器：${baseTrust.reasonZh ?? validated.realPath}`,
    );
  }

  const posixCheck = verifyPosixPythonBinarySync(validated.realPath);
  if (!posixCheck.ok) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `POSIX 基础 Python 校验未通过：${posixCheck.reasonZh ?? '无效二进制'}`,
    );
  }
  const pyDir = path.dirname(validated.realPath);
  const dshHomes = collectTrustedDshPythonHomesSync(params.trustContext?.dshHome, platform);
  if (dshHomes.some((h) => normalizePathCmp(h, platform) === normalizePathCmp(pyDir, platform))) {
    return {
      pythonExecPath: validated.resolvedPath,
      pythonRealPath: validated.realPath,
      trustAnchor: 'dsh_host_runtime',
    };
  }
  if (isPosixSystemPythonRoot(pyDir)) {
    return {
      pythonExecPath: validated.resolvedPath,
      pythonRealPath: validated.realPath,
      trustAnchor: 'posix_system_runtime',
    };
  }
  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_PYTHON',
    400,
    `POSIX 基础 Python「${validated.realPath}」不在系统目录或 DSH 宿主运行时目录内，已拒绝。`,
  );
}

/**
 * Verifies a bootstrap-managed `.venv` Python interpreter BEFORE reusing a checkpoint or running pip/smoke commands.
 * Never relies solely on MZ magic or files inside `targetRootDir`; requires independent trust via
 * Host-private trust record, DSH host runtime template SHA-256, OS Authenticode, or POSIX system base.
 */
export async function verifyTrustedBootstrapVenvInterpreter(params: {
  readonly venvPythonPath: string;
  readonly targetRootDir: string;
  readonly trustContext?: ExecutionTrustContext;
  readonly platform?: NodeJS.Platform;
}): Promise<{
  readonly pythonExecPath: string;
  readonly pythonRealPath: string;
  readonly trustAnchor: PythonTrustAnchorKind;
  readonly basePythonRealPath?: string;
}> {
  const platform = params.platform ?? process.platform;
  const raw = params.venvPythonPath.trim();
  if (!raw || isWindowsStorePythonAlias(raw)) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_PYTHON', 400, '部署虚拟环境解释器路径非法。');
  }
  const validatedRoot = await validateLocalFilesystemPath(params.targetRootDir, {
    labelZh: '部署根目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });
  const validatedPy = await validateLocalFilesystemPath(raw, {
    labelZh: '部署虚拟环境 Python',
    requireExists: true,
    expectKind: 'file',
    allowLeafSymlinkOnPosix: true,
    platform,
  });
  const baseName = path.basename(validatedPy.resolvedPath);
  const nameValid =
    platform === 'win32'
      ? WINDOWS_PYTHON_BASENAME_RE.test(baseName)
      : POSIX_PYTHON_BASENAME_RE.test(baseName);
  if (!nameValid) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `部署虚拟环境解释器文件名非法：${baseName}`,
    );
  }
  const expectedVenvDir =
    platform === 'win32'
      ? path.join(validatedRoot.realPath, '.venv', 'Scripts')
      : path.join(validatedRoot.realPath, '.venv', 'bin');
  const actualPyDir = resolveSafeLocalRealDirSync(path.dirname(validatedPy.resolvedPath), platform);
  const expectedVenvDirReal = resolveSafeLocalRealDirSync(expectedVenvDir, platform);
  if (
    !actualPyDir ||
    !expectedVenvDirReal ||
    normalizePathCmp(actualPyDir, platform) !== normalizePathCmp(expectedVenvDirReal, platform)
  ) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '部署虚拟环境解释器不在目标 .venv 目录内，已拒绝执行。',
    );
  }
  assertNoPythonHijackShadowFiles(actualPyDir, '虚拟环境目录');

  const records = await resolveAllTrustRecords(params.trustContext, platform);
  for (const rec of records) {
    if (await verifyPythonAgainstTrustRecord(rec, validatedPy, platform)) {
      const basePy =
        rec.schemaVersion === 2
          ? rec.credentialKind === 'interpreter'
            ? rec.basePythonRealPath
            : undefined
          : rec.basePythonRealPath;
      return {
        pythonExecPath: validatedPy.resolvedPath,
        pythonRealPath: validatedPy.realPath,
        trustAnchor: 'host_trust_record',
        ...(basePy ? { basePythonRealPath: basePy } : {}),
      };
    }
  }

  const venvRoot = path.join(validatedRoot.realPath, '.venv');
  const pyvenvCfgPath = path.join(venvRoot, 'pyvenv.cfg');
  const homeDirRaw = parsePyvenvHomeSync(pyvenvCfgPath);

  if (platform !== 'win32') {
    const posixCheck = verifyPosixPythonBinarySync(validatedPy.realPath);
    if (!posixCheck.ok) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `POSIX 虚拟环境 Python 校验失败：${posixCheck.reasonZh ?? '无效二进制'}`,
      );
    }
    const targetDir = path.dirname(validatedPy.realPath);
    const dshHomes = collectTrustedDshPythonHomesSync(params.trustContext?.dshHome, platform);
    if (dshHomes.some((h) => normalizePathCmp(h, platform) === normalizePathCmp(targetDir, platform))) {
      return {
        pythonExecPath: validatedPy.resolvedPath,
        pythonRealPath: validatedPy.realPath,
        trustAnchor: 'dsh_host_runtime_venv',
        basePythonRealPath: validatedPy.realPath,
      };
    }
    if (isPosixSystemPythonRoot(targetDir)) {
      return {
        pythonExecPath: validatedPy.resolvedPath,
        pythonRealPath: validatedPy.realPath,
        trustAnchor: 'posix_system_runtime',
        basePythonRealPath: validatedPy.realPath,
      };
    }
    if (homeDirRaw) {
      const homeValid = validateLocalFilesystemPathSync(homeDirRaw, {
        labelZh: 'pyvenv.cfg home 目录',
        requireExists: true,
        expectKind: 'dir',
        platform,
      });
      const homeTrusted =
        isPosixSystemPythonRoot(homeValid.realPath) ||
        dshHomes.some(
          (h) => normalizePathCmp(h, platform) === normalizePathCmp(homeValid.realPath, platform),
        );
      if (homeTrusted) {
        const pySha = await computeFileSha256Hex(validatedPy.realPath);
        for (const candName of ['python3', 'python']) {
          const baseCand = resolveSafeLocalRealFileSync(path.join(homeValid.realPath, candName), platform);
          if (baseCand && sha256Equal(pySha, await computeFileSha256Hex(baseCand))) {
            return {
              pythonExecPath: validatedPy.resolvedPath,
              pythonRealPath: validatedPy.realPath,
              trustAnchor: isPosixSystemPythonRoot(homeValid.realPath)
                ? 'posix_system_runtime'
                : 'dsh_host_runtime_venv',
              basePythonRealPath: baseCand,
            };
          }
        }
      }
    }
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      'POSIX 虚拟环境解释器缺少独立信任依据（非宿主受管记录、非 DSH 宿主运行时且非系统 Python 链接/副本）。',
    );
  }

  // Windows: structural PE check + independent trust anchor on BOTH launcher AND base Python home!
  const st = await stat(validatedPy.realPath);
  if (st.size < 256 || st.size > 64 * 1024 * 1024) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_PYTHON', 400, `虚拟环境解释器体积异常（${st.size} bytes）。`);
  }
  const buf = await readBoundedFilePrefix(validatedPy.realPath);
  if (isSimulatorStubBuffer(buf, st.size)) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_PYTHON', 400, '检测到沙盒占位 python 桩文件，拒绝执行。');
  }
  const pe = inspectPeBinaryBuffer(buf);
  if (!pe.isValidPe || !pe.isExecutable || pe.isDll) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_PYTHON', 400, '虚拟环境解释器不是合法 PE 可执行镜像。');
  }

  if (!homeDirRaw || (!pe.hasCpythonVenvLauncherMarkers && pe.importedPythonDlls.length === 0)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '虚拟环境缺少合法 pyvenv.cfg 或 CPython 启动器结构，拒绝作为受管虚拟环境复用或执行。',
    );
  }

  const homeValidated = validateLocalFilesystemPathSync(homeDirRaw, {
    labelZh: 'pyvenv.cfg home 目录',
    requireExists: true,
    expectKind: 'dir',
    platform: 'win32',
  });
  let verifiedBase: {
    readonly anchor: 'dsh_host_runtime' | 'os_authenticode';
    readonly baseRealPath: string;
  } | null = null;
  let lastBaseReason = '';
  for (const baseNameCand of ['python.exe', 'python3.exe']) {
    const baseCand = path.join(homeValidated.realPath, baseNameCand);
    if (!existsSync(baseCand)) continue;
    const baseTrust = await verifyWindowsBasePythonTrustAnchor(baseCand, params.trustContext);
    if (baseTrust.trusted && baseTrust.anchor && baseTrust.baseRealPath) {
      verifiedBase = { anchor: baseTrust.anchor, baseRealPath: baseTrust.baseRealPath };
      break;
    }
    if (baseTrust.reasonZh) lastBaseReason = baseTrust.reasonZh;
  }
  if (!verifiedBase) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `虚拟环境 pyvenv.cfg 指向的基础 Python 未通过独立信任校验：${lastBaseReason || homeValidated.realPath}`,
    );
  }

  // Launcher binary ITSELF must be independently trusted:
  // Either valid OS Authenticode signature from a trusted publisher OR exact byte-for-byte SHA-256 match
  // against the trusted base Python home's `Lib/venv/scripts/nt/python.exe` or `python.exe`!
  const verifySig = params.trustContext?.verifyAuthenticode ?? verifyWindowsAuthenticodeSignature;
  const publishers = params.trustContext?.trustedPublishers ?? DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS;
  const launcherSig = await verifySig(validatedPy.realPath);
  if (launcherSig.status === 'Valid' && isTrustedAuthenticodeSubject(launcherSig.subject, publishers)) {
    return {
      pythonExecPath: validatedPy.realPath,
      pythonRealPath: validatedPy.realPath,
      trustAnchor:
        verifiedBase.anchor === 'dsh_host_runtime'
          ? 'dsh_host_runtime_venv'
          : 'os_authenticode_venv',
      basePythonRealPath: verifiedBase.baseRealPath,
    };
  }

  const launcherSha = await computeFileSha256Hex(validatedPy.realPath);
  const templateCandidates = [
    path.join(homeValidated.realPath, 'Lib', 'venv', 'scripts', 'nt', 'python.exe'),
    verifiedBase.baseRealPath,
  ];
  for (const tpl of templateCandidates) {
    const realTpl = resolveSafeLocalRealFileSync(tpl, 'win32');
    if (!realTpl) continue;
    const tplSha = await computeFileSha256Hex(realTpl);
    if (sha256Equal(launcherSha, tplSha)) {
      return {
        pythonExecPath: validatedPy.realPath,
        pythonRealPath: validatedPy.realPath,
        trustAnchor:
          verifiedBase.anchor === 'dsh_host_runtime'
            ? 'dsh_host_runtime_venv'
            : 'os_authenticode_venv',
        basePythonRealPath: verifiedBase.baseRealPath,
      };
    }
  }

  if (launcherSig.status === 'VerifierError') {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `Windows Authenticode 验签器故障（${launcherSig.verifierError ?? '子进程异常'}），无法验证虚拟环境启动器「${validatedPy.realPath}」且与基础模板摘要不匹配。`,
    );
  }

  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_PYTHON',
    400,
    `虚拟环境启动器「${validatedPy.realPath}」既缺少受信任数字签名（${launcherSig.status}），也与受信任基础 Python 启动模板摘要不匹配，严禁执行。`,
  );
}

/**
 * Computes the canonical allowlist of trusted Python interpreter directories belonging
 * to a verified ComfyUI installation layout or DSH-managed runtime.
 */
export function collectTrustedPythonDirectories(params: {
  readonly comfyCodeDir: string;
  readonly packageRoot: string;
  readonly dshHome?: string;
  readonly platform?: NodeJS.Platform;
}): readonly string[] {
  const platform = params.platform ?? process.platform;
  const dirs = new Set<string>();
  const add = (dirPath: string) => {
    const resolved = resolveSafeLocalRealDirSync(dirPath, platform);
    if (resolved) dirs.add(resolved);
  };

  const { comfyCodeDir, packageRoot } = params;
  add(path.join(packageRoot, 'python'));
  add(path.join(packageRoot, 'python', 'bin'));
  add(path.join(packageRoot, 'python_embeded'));
  add(path.resolve(comfyCodeDir, '..', '..', 'python_embeded'));
  add(path.resolve(comfyCodeDir, '..', '.venv', 'Scripts'));
  add(path.resolve(comfyCodeDir, '..', '.venv', 'bin'));
  add(path.resolve(comfyCodeDir, '..', 'venv', 'Scripts'));
  add(path.resolve(comfyCodeDir, '..', 'venv', 'bin'));
  add(path.join(comfyCodeDir, '.venv', 'Scripts'));
  add(path.join(comfyCodeDir, '.venv', 'bin'));
  add(path.join(comfyCodeDir, 'venv', 'Scripts'));
  add(path.join(comfyCodeDir, 'venv', 'bin'));
  add(path.join(packageRoot, '.venv', 'Scripts'));
  add(path.join(packageRoot, '.venv', 'bin'));
  add(path.join(packageRoot, 'venv', 'Scripts'));
  add(path.join(packageRoot, 'venv', 'bin'));

  if (params.dshHome?.trim()) {
    const dshReal = resolveSafeLocalRealDirSync(params.dshHome, platform);
    if (dshReal) {
      add(path.join(dshReal, 'comfy-cuda-venv', 'Scripts'));
      add(path.join(dshReal, 'comfy-cuda-venv', 'bin'));
      for (const rt of ['dsh-next-primary-runtime', 'dsh-primary-runtime']) {
        add(path.join(dshReal, 'dsh-runtimes', rt, 'dependencies', 'python'));
        add(path.join(dshReal, 'dsh-runtimes', rt, 'dependencies', 'python', 'bin'));
      }
    }
  }

  return [...dirs];
}

export async function verifyTrustedPythonInterpreter(params: {
  readonly pythonExecPath: string;
  readonly comfyInstallDir: string;
  readonly dshHome?: string;
  readonly platform?: NodeJS.Platform;
  readonly trustContext?: ExecutionTrustContext;
}): Promise<{
  readonly pythonExecPath: string;
  readonly pythonRealPath: string;
  readonly layout: VerifiedComfyLayout;
  readonly interpreterKind: 'base_cpython' | 'venv_cpython' | 'posix_cpython';
  readonly trustAnchor: PythonTrustAnchorKind;
}> {
  const platform = params.platform ?? process.platform;
  const mergedTrustContext: ExecutionTrustContext | undefined =
    params.trustContext || params.dshHome
      ? {
          ...params.trustContext,
          ...(params.dshHome && !params.trustContext?.dshHome ? { dshHome: params.dshHome } : {}),
        }
      : undefined;

  const layout = await verifyTrustedComfyLayout(
    params.comfyInstallDir,
    platform,
    mergedTrustContext,
  );

  const rawPy = params.pythonExecPath.trim();
  if (isWindowsStorePythonAlias(rawPy)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '拒绝使用 Microsoft Store WindowsApps 假别名作为 Python 解释器。',
    );
  }

  const validatedPy = await validateLocalFilesystemPath(rawPy, {
    labelZh: 'Python 解释器',
    requireExists: true,
    expectKind: 'file',
    allowLeafSymlinkOnPosix: true,
    platform,
  });

  const baseName = path.basename(validatedPy.resolvedPath);
  const nameValid =
    platform === 'win32'
      ? WINDOWS_PYTHON_BASENAME_RE.test(baseName)
      : POSIX_PYTHON_BASENAME_RE.test(baseName);
  if (!nameValid) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `解释器文件名「${baseName}」不是受信任的 Python 可执行文件名（仅允许 python.exe / python3.x.exe）。`,
    );
  }

  // Provenance check: must reside directly in a trusted ComfyUI / DSH installation layout directory
  const pyDir = path.dirname(validatedPy.resolvedPath);
  const pyDirReal = resolveSafeLocalRealDirSync(pyDir, platform);
  const effectiveDshHome = mergedTrustContext?.dshHome ?? params.dshHome;
  const trustedDirs = collectTrustedPythonDirectories({
    comfyCodeDir: layout.comfyCodeDir,
    packageRoot: layout.packageRoot,
    ...(effectiveDshHome ? { dshHome: effectiveDshHome } : {}),
    platform,
  });
  const inTrustedLayout =
    pyDirReal !== null &&
    trustedDirs.some(
      (dir) => normalizePathCmp(dir, platform) === normalizePathCmp(pyDirReal, platform),
    );
  if (!inTrustedLayout) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `Python 解释器「${validatedPy.resolvedPath}」不在当前 ComfyUI 可信安装布局或 DSH 受管虚拟环境目录内，已拒绝。`,
    );
  }
  assertNoPythonHijackShadowFiles(pyDirReal, 'Python 解释器目录');

  // Trust Anchor P1: Host-private interpreter credential (with live SHA-256 verification)
  const trustRecords = await resolveAllTrustRecords(mergedTrustContext, platform);
  for (const rec of trustRecords) {
    if (await verifyPythonAgainstTrustRecord(rec, validatedPy, platform, layout.comfyCodeDir)) {
      const hasBasePy =
        rec.schemaVersion === 2
          ? rec.credentialKind === 'interpreter' && Boolean(rec.basePythonRealPath)
          : Boolean(rec.basePythonRealPath);
      const kind: 'base_cpython' | 'venv_cpython' | 'posix_cpython' =
        platform !== 'win32'
          ? 'posix_cpython'
          : hasBasePy
            ? 'venv_cpython'
            : 'base_cpython';
      return {
        pythonExecPath: platform !== 'win32' ? validatedPy.resolvedPath : validatedPy.realPath,
        pythonRealPath: validatedPy.realPath,
        layout,
        interpreterKind: kind,
        trustAnchor: 'host_trust_record',
      };
    }
  }

  if (platform !== 'win32') {
    const posixCheck = verifyPosixPythonBinarySync(validatedPy.realPath);
    if (!posixCheck.ok) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `Python 解释器身份核验未通过：${posixCheck.reasonZh ?? '无效二进制'}`,
      );
    }
    const targetDir = path.dirname(validatedPy.realPath);
    const dshHomes = collectTrustedDshPythonHomesSync(effectiveDshHome, platform);
    if (dshHomes.some((h) => normalizePathCmp(h, platform) === normalizePathCmp(targetDir, platform))) {
      return {
        pythonExecPath: validatedPy.resolvedPath,
        pythonRealPath: validatedPy.realPath,
        layout,
        interpreterKind: 'posix_cpython',
        trustAnchor: 'dsh_host_runtime',
      };
    }
    if (isPosixSystemPythonRoot(targetDir)) {
      return {
        pythonExecPath: validatedPy.resolvedPath,
        pythonRealPath: validatedPy.realPath,
        layout,
        interpreterKind: 'posix_cpython',
        trustAnchor: 'posix_system_runtime',
      };
    }
    // Check copied POSIX venv binary whose pyvenv.cfg home is an OS system or DSH runtime root
    const venvRoot = path.dirname(pyDirReal);
    const homeRaw = parsePyvenvHomeSync(path.join(venvRoot, 'pyvenv.cfg'));
    if (homeRaw) {
      const homeValid = validateLocalFilesystemPathSync(homeRaw, {
        labelZh: 'pyvenv.cfg home 目录',
        requireExists: true,
        expectKind: 'dir',
        platform,
      });
      const homeIsSystem = isPosixSystemPythonRoot(homeValid.realPath);
      const homeIsDsh = dshHomes.some(
        (h) => normalizePathCmp(h, platform) === normalizePathCmp(homeValid.realPath, platform),
      );
      if (homeIsSystem || homeIsDsh) {
        const pySha = await computeFileSha256Hex(validatedPy.realPath);
        for (const candName of ['python3', 'python']) {
          const baseCand = resolveSafeLocalRealFileSync(
            path.join(homeValid.realPath, candName),
            platform,
          );
          if (baseCand && sha256Equal(pySha, await computeFileSha256Hex(baseCand))) {
            return {
              pythonExecPath: validatedPy.resolvedPath,
              pythonRealPath: validatedPy.realPath,
              layout,
              interpreterKind: 'posix_cpython',
              trustAnchor: homeIsDsh ? 'dsh_host_runtime_venv' : 'posix_system_runtime',
            };
          }
        }
      }
    }
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `POSIX Python 解释器「${validatedPy.resolvedPath}」缺少独立信任依据（非宿主受管记录、非 DSH 宿主运行时且非系统 Python 链接/副本），已拒绝。`,
    );
  }

  // Windows: deep PE + INDEPENDENT publisher/runtime identity verification
  // (NEVER trusts self-attested PE structure, sibling DLL name, or pyvenv.cfg alone!)
  const st = await stat(validatedPy.realPath);
  if (st.size < 256 || st.size > 64 * 1024 * 1024) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `Python 解释器文件体积异常（${st.size} bytes），已拒绝。`,
    );
  }
  const buf = await readBoundedFilePrefix(validatedPy.realPath);
  if (isSimulatorStubBuffer(buf, st.size)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '检测到沙盒占位 python 桩文件，不能在真实模式下执行。',
    );
  }

  const pe = inspectPeBinaryBuffer(buf);
  if (!pe.isValidPe || !pe.isExecutable || pe.isDll) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      '目标 Python 解释器不是合法的 Windows PE 可执行镜像，已拒绝。',
    );
  }

  // Form A: Standalone / Embedded CPython importing python3*.dll with INDEPENDENT trust anchor
  // (DSH Host Runtime OR valid OS Authenticode signature on BOTH python.exe AND python3*.dll)
  let baseFailureReason = '';
  if (pe.importedPythonDlls.length > 0) {
    const baseTrust = await verifyWindowsBasePythonTrustAnchor(
      validatedPy.realPath,
      mergedTrustContext,
    );
    if (baseTrust.trusted && baseTrust.anchor) {
      return {
        pythonExecPath: validatedPy.realPath,
        pythonRealPath: validatedPy.realPath,
        layout,
        interpreterKind: 'base_cpython',
        trustAnchor: baseTrust.anchor,
      };
    }
    baseFailureReason = baseTrust.reasonZh ?? '';
    // Fall through to Form B in case venv copied python.exe next to ../pyvenv.cfg
  }

  // Form B: CPython venv launcher (`Scripts/python.exe` + `../pyvenv.cfg` -> independently trusted base home)
  const venvRoot = path.dirname(path.dirname(validatedPy.realPath));
  const pyvenvCfgPath = path.join(venvRoot, 'pyvenv.cfg');
  const homeDirRaw = parsePyvenvHomeSync(pyvenvCfgPath);
  if (homeDirRaw && (pe.hasCpythonVenvLauncherMarkers || pe.importedPythonDlls.length > 0)) {
    let homeDirReal: string;
    try {
      const homeValidated = validateLocalFilesystemPathSync(homeDirRaw, {
        labelZh: 'pyvenv.cfg home 目录',
        requireExists: true,
        expectKind: 'dir',
        platform: 'win32',
      });
      homeDirReal = homeValidated.realPath;
    } catch (err) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `虚拟环境 pyvenv.cfg 的基础 Python 目录非法：${err instanceof Error ? err.message : homeDirRaw}`,
      );
    }

    let verifiedBase: {
      readonly anchor: 'dsh_host_runtime' | 'os_authenticode';
      readonly baseRealPath: string;
    } | null = null;
    let venvBaseReason = '';
    for (const baseCand of [path.join(homeDirReal, 'python.exe'), path.join(homeDirReal, 'python3.exe')]) {
      if (!existsSync(baseCand)) continue;
      const baseTrust = await verifyWindowsBasePythonTrustAnchor(baseCand, mergedTrustContext);
      if (baseTrust.trusted && baseTrust.anchor && baseTrust.baseRealPath) {
        verifiedBase = { anchor: baseTrust.anchor, baseRealPath: baseTrust.baseRealPath };
        break;
      }
      if (baseTrust.reasonZh) venvBaseReason = baseTrust.reasonZh;
    }
    if (!verifiedBase) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `虚拟环境 pyvenv.cfg 指向的基础 Python 未通过独立信任核验：${venvBaseReason || homeDirReal}`,
      );
    }

    // Launcher binary ITSELF must pass OS Authenticode OR exact SHA-256 match against trusted base home template
    const verifySig = mergedTrustContext?.verifyAuthenticode ?? verifyWindowsAuthenticodeSignature;
    const publishers = mergedTrustContext?.trustedPublishers ?? DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS;
    const launcherSig = await verifySig(validatedPy.realPath);
    if (launcherSig.status === 'Valid' && isTrustedAuthenticodeSubject(launcherSig.subject, publishers)) {
      return {
        pythonExecPath: validatedPy.realPath,
        pythonRealPath: validatedPy.realPath,
        layout,
        interpreterKind: 'venv_cpython',
        trustAnchor:
          verifiedBase.anchor === 'dsh_host_runtime'
            ? 'dsh_host_runtime_venv'
            : 'os_authenticode_venv',
      };
    }

    const launcherSha = await computeFileSha256Hex(validatedPy.realPath);
    for (const tpl of [
      path.join(homeDirReal, 'Lib', 'venv', 'scripts', 'nt', 'python.exe'),
      verifiedBase.baseRealPath,
    ]) {
      const realTpl = resolveSafeLocalRealFileSync(tpl, 'win32');
      if (!realTpl) continue;
      if (sha256Equal(launcherSha, await computeFileSha256Hex(realTpl))) {
        return {
          pythonExecPath: validatedPy.realPath,
          pythonRealPath: validatedPy.realPath,
          layout,
          interpreterKind: 'venv_cpython',
          trustAnchor:
            verifiedBase.anchor === 'dsh_host_runtime'
              ? 'dsh_host_runtime_venv'
              : 'os_authenticode_venv',
        };
      }
    }

    if (launcherSig.status === 'VerifierError') {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_PYTHON',
        400,
        `Windows Authenticode 验签器故障（${launcherSig.verifierError ?? '子进程异常'}），无法验证虚拟环境启动器「${validatedPy.realPath}」且与基础模板摘要不匹配。`,
      );
    }

    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_PYTHON',
      400,
      `虚拟环境启动器「${validatedPy.realPath}」缺少受信任数字签名（${launcherSig.status}）且与基础 Python 启动模板摘要不匹配，严禁执行。`,
    );
  }

  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_PYTHON',
    400,
    baseFailureReason ||
      '目标文件未通过独立的 CPython 信任核验（既无受管信任记录、非 DSH 宿主运行时，也无受信任数字签名），严禁作为受管解释器执行。',
  );
}

/**
 * Lightweight sync check used during layout discovery (`resolveDistroLayout`) to avoid
 * flagging blatantly non-local / non-Python / WindowsApps / symlinked paths as `pythonExists=true`.
 */
export function isPlausibleLocalPythonPathSync(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || isWindowsStorePythonAlias(trimmed)) return false;
  const base = path.basename(trimmed);
  const nameValid =
    platform === 'win32'
      ? WINDOWS_PYTHON_BASENAME_RE.test(base)
      : POSIX_PYTHON_BASENAME_RE.test(base);
  if (!nameValid) return false;
  return resolveSafeLocalRealFileSync(trimmed) !== null;
}
