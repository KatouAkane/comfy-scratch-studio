import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PYTHON_HIJACK_SHADOW_FILES,
  EXECUTABLE_MANIFEST_VERSION,
  TRUSTED_EXECUTION_RECORDS_FILENAME,
  OFFICIAL_COMFY_RELEASE_SHA256,
  MAX_TRUST_RECORDS_BYTES,
  AUTHENTICODE_CACHE_MAX,
  DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS,
  COMFY_DESKTOP_PUBLISHERS,
  EnvSecurityError,
  type AuthenticodeSignatureStatus,
  type AuthenticodeSignatureInfo,
  type VerifyWindowsAuthenticodeOptions,
  type ManagedInstallTrustRecord,
  type ExecutionTrustContext,
} from './contracts.js';
import {
  validateLocalFilesystemPath,
  resolveSafeLocalRealDirSync,
  resolveSafeLocalRealFileSync,
} from './local-paths.js';

const authenticodeCache = new Map<string, AuthenticodeSignatureInfo>();

export function clearAuthenticodeCacheForTest(): void {
  authenticodeCache.clear();
}

const CACHEABLE_AUTHENTICODE_STATUSES = new Set<AuthenticodeSignatureStatus>([
  'Valid',
  'NotSigned',
  'HashMismatch',
  'NotTrusted',
  'NotSupportedFileFormat',
  'Incompatible',
]);

export async function computeFileSha256Hex(filePath: string): Promise<string> {
  const fh = await open(filePath, 'r');
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let pos = 0;
    while (true) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
      if (bytesRead <= 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

export function sha256Equal(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b || a.length !== 64 || b.length !== 64) return false;
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function normalizePathCmp(p: string, platform: NodeJS.Platform): string {
  const norm = path.normalize(p);
  return platform === 'win32' ? norm.toLowerCase() : norm;
}

function parseX500SubjectValues(subject: string): readonly string[] {
  const values: string[] = [];
  const re = /(?:^|,\s*)(CN|O)\s*=\s*(?:"([^"]+)"|([^,]+))/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(subject)) !== null) {
    const val = (match[2] ?? match[3] ?? '').trim();
    if (val) values.push(val);
  }
  return values;
}

export function isTrustedAuthenticodeSubject(
  subject: string,
  trustedPublishers: readonly string[] = DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS,
): boolean {
  if (!subject.trim()) return false;
  const rdnValues = parseX500SubjectValues(subject);
  if (rdnValues.length === 0) return false;
  const allowed = new Set(trustedPublishers.map((p) => p.trim().toLowerCase()).filter(Boolean));
  return rdnValues.some((v) => allowed.has(v.toLowerCase()));
}

function buildPinnedWindowsPowerShellEnv(
  systemModulesDir: string,
  extra: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    // Strip any inherited PSModulePath (e.g., PowerShell 7 / VS Code / custom overrides)
    // so Windows PowerShell 5.1 resolves Microsoft.PowerShell.Security strictly from SystemRoot!
    if (k.toLowerCase() === 'psmodulepath') continue;
    if (v !== undefined) env[k] = v;
  }
  env.PSModulePath = systemModulesDir;
  for (const [k, v] of Object.entries(extra)) {
    env[k] = v;
  }
  return env;
}

export async function verifyWindowsAuthenticodeSignature(
  filePath: string,
  options?: VerifyWindowsAuthenticodeOptions,
): Promise<AuthenticodeSignatureInfo> {
  if (process.platform !== 'win32') {
    return {
      status: 'VerifierError',
      subject: '',
      verifierError: 'Authenticode signature verification is only available on Windows.',
    };
  }
  let realFile: string;
  let st: { size: number; mtimeMs: number };
  let digest: string;
  try {
    realFile = await realpath(filePath);
    const s = await stat(realFile);
    if (!s.isFile()) {
      return {
        status: 'VerifierError',
        subject: '',
        verifierError: `Target path is not a regular file: ${realFile}`,
      };
    }
    st = { size: s.size, mtimeMs: s.mtimeMs };
    digest = await computeFileSha256Hex(realFile);
  } catch (err) {
    return {
      status: 'VerifierError',
      subject: '',
      verifierError: `Unable to stat/hash target file: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const cacheKey = `${realFile.toLowerCase()}|${st.size}|${st.mtimeMs}|${digest}`;
  if (!options?.bypassCache && !options?.spawnImpl && !options?.systemRoot) {
    const cached = authenticodeCache.get(cacheKey);
    if (cached) return cached;
  }

  const systemRoot =
    options?.systemRoot?.trim() ||
    process.env.SystemRoot?.trim() ||
    process.env.windir?.trim() ||
    'C:\\Windows';
  const psDir = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const psExe = path.win32.join(psDir, 'powershell.exe');
  const systemModulesDir = path.win32.join(psDir, 'Modules');
  const secModuleManifest = path.win32.join(
    systemModulesDir,
    'Microsoft.PowerShell.Security',
    'Microsoft.PowerShell.Security.psd1',
  );
  const utilModuleManifest = path.win32.join(
    systemModulesDir,
    'Microsoft.PowerShell.Utility',
    'Microsoft.PowerShell.Utility.psd1',
  );

  // Verify the system PowerShell executable & module manifests exist when using default spawner
  if (!options?.spawnImpl) {
    if (!existsSync(psExe) || !existsSync(secModuleManifest)) {
      return {
        status: 'VerifierError',
        subject: '',
        verifierError: `Missing Windows system Authenticode verifier components under ${psDir}`,
      };
    }
  }

  const psScript =
    "$ErrorActionPreference='Stop';" +
    'Import-Module -Name $env:COMFY_VERIFY_SEC_MODULE -ErrorAction Stop;' +
    'Import-Module -Name $env:COMFY_VERIFY_UTIL_MODULE -ErrorAction Stop;' +
    '$s=Get-AuthenticodeSignature -LiteralPath $env:COMFY_VERIFY_TARGET -ErrorAction Stop;' +
    '[pscustomobject]@{status=[string]$s.Status;statusMessage=[string]$s.StatusMessage;subject=[string]$s.SignerCertificate.Subject;thumbprint=[string]$s.SignerCertificate.Thumbprint}|ConvertTo-Json -Compress';

  const spawnFn = options?.spawnImpl ?? spawn;
  const timeoutMs = Math.max(500, options?.timeoutMs ?? 10_000);

  const result = await new Promise<AuthenticodeSignatureInfo>((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let settled = false;
    const finish = (info: AuthenticodeSignatureInfo) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(info);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnFn(
        psExe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: buildPinnedWindowsPowerShellEnv(systemModulesDir, {
            COMFY_VERIFY_TARGET: realFile,
            COMFY_VERIFY_SEC_MODULE: secModuleManifest,
            COMFY_VERIFY_UTIL_MODULE: utilModuleManifest,
          }),
        },
      );
    } catch (err) {
      resolve({
        status: 'VerifierError',
        subject: '',
        verifierError: `Failed to spawn Windows Authenticode verifier: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish({
        status: 'VerifierError',
        subject: '',
        verifierError: `Windows Authenticode verifier timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => {
      stdoutChunks.push(d);
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderrBytes < 8192) {
        const take = d.subarray(0, 8192 - stderrBytes);
        stderrChunks.push(take);
        stderrBytes += take.length;
      }
    });
    child.on('error', (err) =>
      finish({
        status: 'VerifierError',
        subject: '',
        verifierError: `Windows Authenticode verifier process error: ${err.message}`,
      }),
    );
    child.on('close', (code) => {
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        finish({
          status: 'VerifierError',
          subject: '',
          verifierError: `Windows Authenticode verifier exited with code ${String(code)}${stderrText ? `: ${stderrText.slice(0, 500)}` : ''}`,
        });
        return;
      }
      try {
        const raw = Buffer.concat(stdoutChunks).toString('utf8').trim();
        const parsed = JSON.parse(raw) as {
          status?: string;
          statusMessage?: string;
          subject?: string;
          thumbprint?: string;
        };
        const statusMessage =
          typeof parsed.statusMessage === 'string' && parsed.statusMessage.trim()
            ? parsed.statusMessage.trim()
            : undefined;
        const subject = typeof parsed.subject === 'string' ? parsed.subject : '';
        const thumbprint =
          typeof parsed.thumbprint === 'string' && parsed.thumbprint ? parsed.thumbprint : undefined;
        if (
          parsed.status === 'Valid' ||
          parsed.status === 'NotSigned' ||
          parsed.status === 'HashMismatch' ||
          parsed.status === 'NotTrusted' ||
          parsed.status === 'NotSupportedFileFormat' ||
          parsed.status === 'Incompatible' ||
          parsed.status === 'UnknownError'
        ) {
          finish({
            status: parsed.status,
            subject,
            ...(thumbprint ? { thumbprint } : {}),
            ...(statusMessage ? { statusMessage } : {}),
          });
          return;
        }
        finish({
          status: 'VerifierError',
          subject: '',
          verifierError: `Unexpected Authenticode status from verifier: ${String(parsed.status ?? '')}`,
        });
      } catch (err) {
        finish({
          status: 'VerifierError',
          subject: '',
          verifierError: `Failed to parse Authenticode verifier JSON output: ${err instanceof Error ? err.message : String(err)}${stderrText ? ` (stderr: ${stderrText.slice(0, 300)})` : ''}`,
        });
      }
    });
  });

  // Never cache transient verifier faults or UnknownError so a momentary OS/module glitch
  // never poisons subsequent verifications!
  if (
    !options?.bypassCache &&
    !options?.spawnImpl &&
    !options?.systemRoot &&
    CACHEABLE_AUTHENTICODE_STATUSES.has(result.status)
  ) {
    if (authenticodeCache.size >= AUTHENTICODE_CACHE_MAX) {
      const firstKey = authenticodeCache.keys().next().value;
      if (firstKey !== undefined) authenticodeCache.delete(firstKey);
    }
    authenticodeCache.set(cacheKey, result);
  }
  return result;
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value.trim());
}

function isValidTrustRecordObject(r: unknown): r is ManagedInstallTrustRecord {
  if (!r || typeof r !== 'object') return false;
  const rec = r as Record<string, unknown>;
  if (typeof rec.recordId !== 'string' || !rec.recordId.trim()) return false;
  if (typeof rec.installRootReal !== 'string' || !rec.installRootReal.trim()) return false;
  if (rec.schemaVersion === 2) {
    if (rec.credentialKind === 'interpreter') {
      return (
        typeof rec.pythonRealPath === 'string' &&
        typeof rec.pythonAliasPath === 'string' &&
        isValidSha256Hex(rec.pythonSha256)
      );
    }
    if (rec.credentialKind === 'entrypoint') {
      return (
        typeof rec.comfyCodeDir === 'string' &&
        typeof rec.mainPyRealPath === 'string' &&
        isValidSha256Hex(rec.mainPySha256) &&
        Boolean(rec.coreFileDigests && typeof rec.coreFileDigests === 'object') &&
        (rec.installState === 'completed' || rec.installState === 'staged_extract')
      );
    }
    if (rec.credentialKind === 'extension') {
      return (
        typeof rec.comfyCodeDir === 'string' &&
        typeof rec.extensionDirName === 'string' &&
        rec.extensionDirName.trim().length > 0 &&
        rec.executableManifestVersion === EXECUTABLE_MANIFEST_VERSION &&
        Boolean(rec.executableFileDigests && typeof rec.executableFileDigests === 'object') &&
        isValidSha256Hex(rec.executableManifestSha256)
      );
    }
    return false;
  }
  if (rec.schemaVersion === 1) {
    return typeof rec.comfyCodeDir === 'string';
  }
  return false;
}

export async function loadManagedInstallTrustRecords(
  hostStateDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<readonly ManagedInstallTrustRecord[]> {
  if (!hostStateDir?.trim()) return [];
  let stateDirReal: string;
  try {
    const validated = await validateLocalFilesystemPath(hostStateDir, {
      labelZh: '宿主可信记录目录',
      requireExists: true,
      expectKind: 'dir',
      platform,
    });
    stateDirReal = validated.realPath;
  } catch {
    return [];
  }
  const filePath = path.join(stateDirReal, TRUSTED_EXECUTION_RECORDS_FILENAME);
  if (!existsSync(filePath)) return [];
  try {
    const validatedFile = await validateLocalFilesystemPath(filePath, {
      labelZh: '宿主执行信任记录',
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    const st = await stat(validatedFile.realPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_TRUST_RECORDS_BYTES) return [];
    const parsed = JSON.parse(await readFile(validatedFile.realPath, 'utf8')) as {
      schemaVersion?: number;
      records?: unknown[];
    };
    if (
      !parsed ||
      (parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2) ||
      !Array.isArray(parsed.records)
    ) {
      return [];
    }
    return parsed.records.filter(isValidTrustRecordObject);
  } catch {
    return [];
  }
}

export async function writeTrustRecordsFileAtomically(
  stateDirReal: string,
  records: readonly ManagedInstallTrustRecord[],
): Promise<void> {
  const destPath = path.join(stateDirReal, TRUSTED_EXECUTION_RECORDS_FILENAME);
  const tmpPath = `${destPath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(
      tmpPath,
      JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), records }, null, 2),
      'utf8',
    );
    await rename(tmpPath, destPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function upsertManagedInstallTrustRecord(
  hostStateDir: string,
  record: ManagedInstallTrustRecord,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  return upsertTrustRecords(hostStateDir, [record], platform);
}

export async function upsertTrustRecords(
  hostStateDir: string,
  records: readonly ManagedInstallTrustRecord[],
  platform: NodeJS.Platform,
): Promise<void> {
  const validatedDir = await validateLocalFilesystemPath(hostStateDir, {
    labelZh: '宿主可信记录目录',
    requireExists: false,
    platform,
  });
  await mkdir(validatedDir.realPath, { recursive: true, mode: 0o700 });
  let merged = await loadManagedInstallTrustRecords(validatedDir.realPath, platform);
  for (const record of records) {
    merged = [...merged.filter((r) => keepOtherTrustRecord(r, record, platform)), record];
  }
  await writeTrustRecordsFileAtomically(validatedDir.realPath, merged);
}

function keepOtherTrustRecord(r: ManagedInstallTrustRecord, record: ManagedInstallTrustRecord, platform: NodeJS.Platform): boolean {
  if (r.recordId === record.recordId) return false;
  if (record.schemaVersion === 2 && record.credentialKind === 'interpreter') {
    // Only replace matching interpreter credentials; NEVER touch entrypoint credentials!
    if (r.schemaVersion === 2 && r.credentialKind === 'interpreter') {
      const samePy =
        normalizePathCmp(r.pythonRealPath, platform) ===
        normalizePathCmp(record.pythonRealPath, platform);
      const sameRoot =
        normalizePathCmp(r.installRootReal, platform) ===
        normalizePathCmp(record.installRootReal, platform);
      return !(samePy && sameRoot);
    }
    return true;
  }
  if (record.schemaVersion === 2 && record.credentialKind === 'entrypoint') {
    // Replace matching entrypoint credentials (and obsolete v1 records) for the same comfyCodeDir; preserve interpreter & extension credentials!
    if (
      (r.schemaVersion === 2 && r.credentialKind === 'entrypoint') ||
      r.schemaVersion === 1
    ) {
      return (
        normalizePathCmp(r.comfyCodeDir, platform) !==
        normalizePathCmp(record.comfyCodeDir, platform)
      );
    }
    return true;
  }
  if (record.schemaVersion === 2 && record.credentialKind === 'extension') {
    // Replace matching extension credentials for the same (comfyCodeDir, extensionDirName); preserve all others!
    if (r.schemaVersion === 2 && r.credentialKind === 'extension') {
      const sameCode =
        normalizePathCmp(r.comfyCodeDir, platform) ===
        normalizePathCmp(record.comfyCodeDir, platform);
      const sameExt =
        normalizePathCmp(r.extensionDirName, platform) ===
        normalizePathCmp(record.extensionDirName, platform);
      return !(sameCode && sameExt);
    }
    return true;
  }
  // Legacy v1 fallback
  if (r.schemaVersion === 1 && record.schemaVersion === 1) {
    return (
      normalizePathCmp(r.comfyCodeDir, platform) !==
      normalizePathCmp(record.comfyCodeDir, platform)
    );
  }
  return true;
}

export const upsertVerifiedInterpreterTrustRecord = upsertManagedInstallTrustRecord;
export const upsertVerifiedEntrypointTrustRecord = upsertManagedInstallTrustRecord;
export const upsertVerifiedExtensionTrustRecord = upsertManagedInstallTrustRecord;

export function collectAllowedReleaseDigests(trustContext: ExecutionTrustContext | undefined): ReadonlySet<string> {
  const digests = new Set<string>([OFFICIAL_COMFY_RELEASE_SHA256.toLowerCase()]);
  for (const extra of trustContext?.trustedReleaseDigests ?? []) {
    if (isValidSha256Hex(extra)) {
      digests.add(extra.trim().toLowerCase());
    }
  }
  return digests;
}

export async function resolveAllTrustRecords(
  trustContext: ExecutionTrustContext | undefined,
  platform: NodeJS.Platform,
): Promise<readonly ManagedInstallTrustRecord[]> {
  const list: ManagedInstallTrustRecord[] = [];
  if (trustContext?.trustRecords) {
    list.push(...trustContext.trustRecords);
  }
  if (trustContext?.hostStateDir) {
    const persisted = await loadManagedInstallTrustRecords(trustContext.hostStateDir, platform);
    list.push(...persisted);
  }
  return list;
}

export function collectTrustedDshPythonHomesSync(
  dshHome: string | undefined,
  platform: NodeJS.Platform,
): readonly string[] {
  if (!dshHome?.trim()) return [];
  const dshReal = resolveSafeLocalRealDirSync(dshHome, platform);
  if (!dshReal) return [];
  const homes: string[] = [];
  for (const rt of ['dsh-next-primary-runtime', 'dsh-primary-runtime']) {
    for (const rel of [
      path.join('dsh-runtimes', rt, 'dependencies', 'python'),
      path.join('dsh-runtimes', rt, 'dependencies', 'python', 'bin'),
    ]) {
      const candidate = resolveSafeLocalRealDirSync(path.join(dshReal, rel), platform);
      if (candidate) homes.push(candidate);
    }
  }
  return homes;
}

export function isPosixSystemPythonRoot(dirPath: string): boolean {
  const normalized = path.posix.normalize(dirPath);
  if (
    normalized === '/usr/bin' ||
    normalized === '/usr/local/bin' ||
    normalized === '/opt/homebrew/bin'
  ) {
    return true;
  }
  if (
    /^\/Library\/Frameworks\/Python\.framework\/Versions\/[^/]+\/bin$/.test(normalized) ||
    /^\/usr\/lib\/python3(?:\.\d+)?$/.test(normalized)
  ) {
    return true;
  }
  return false;
}

export async function collectOsRegisteredDistroCodeDirs(
  trustContext: ExecutionTrustContext | undefined,
  platform: NodeJS.Platform,
): Promise<readonly string[]> {
  const roots: string[] = [];
  const addCandidateRoot = (rawRoot: string) => {
    const resolved = resolveSafeLocalRealDirSync(rawRoot, platform);
    if (!resolved) return;
    roots.push(resolved);
    for (const sub of [
      path.join(resolved, 'ComfyUI'),
      path.join(resolved, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI'),
      path.join(resolved, 'resources', 'ComfyUI'),
    ]) {
      const subReal = resolveSafeLocalRealDirSync(sub, platform);
      if (subReal) roots.push(subReal);
    }
  };

  if (trustContext?.osRegisteredDistroRoots) {
    for (const raw of trustContext.osRegisteredDistroRoots) {
      addCandidateRoot(raw);
    }
  }

  if (trustContext?.disableOsDistroDiscovery) {
    return roots;
  }

  const verifySig = trustContext?.verifyAuthenticode ?? verifyWindowsAuthenticodeSignature;

  // 1. ComfyUI Desktop OS config (`%APPDATA%\ComfyUI\config.json` / `%LOCALAPPDATA%\Programs\@comfyorgcomfyui-electron`)
  const appData =
    process.env.APPDATA ||
    (platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Roaming')
      : path.join(os.homedir(), '.config'));
  const localAppData =
    process.env.LOCALAPPDATA ||
    (platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Local')
      : path.join(os.homedir(), '.local', 'share'));

  let verifiedComfyDesktopExecutable = platform !== 'win32';
  if (platform === 'win32') {
    const electronAppDir = resolveSafeLocalRealDirSync(
      path.join(localAppData, 'Programs', '@comfyorgcomfyui-electron'),
      'win32',
    );
    if (electronAppDir) {
      const desktopExe = resolveSafeLocalRealFileSync(
        path.join(electronAppDir, 'ComfyUI.exe'),
        'win32',
      );
      if (desktopExe) {
        const sig = await verifySig(desktopExe);
        if (sig.status === 'Valid' && isTrustedAuthenticodeSubject(sig.subject, COMFY_DESKTOP_PUBLISHERS)) {
          verifiedComfyDesktopExecutable = true;
          addCandidateRoot(electronAppDir);
        }
      }
    }
  }

  // Only consume user-writable `%APPDATA%\ComfyUI\config.json` on Windows when a signed ComfyUI Desktop
  // executable is actually installed and verified via OS Authenticode!
  if (verifiedComfyDesktopExecutable) {
    const comfyDesktopCfg = resolveSafeLocalRealFileSync(
      path.join(appData, 'ComfyUI', 'config.json'),
      platform,
    );
    if (comfyDesktopCfg) {
      try {
        const parsed = JSON.parse(await readFile(comfyDesktopCfg, 'utf8')) as {
          basePath?: string;
          comfyPath?: string;
        };
        if (typeof parsed.basePath === 'string' && parsed.basePath.trim()) {
          addCandidateRoot(parsed.basePath.trim());
        }
        if (typeof parsed.comfyPath === 'string' && parsed.comfyPath.trim()) {
          addCandidateRoot(parsed.comfyPath.trim());
        }
      } catch {
        // ignore malformed desktop config
      }
    }
  }

  // 2. Stability Matrix OS config (`%APPDATA%\StabilityMatrix\settings.json`)
  const smCfg = resolveSafeLocalRealFileSync(
    path.join(appData, 'StabilityMatrix', 'settings.json'),
    platform,
  );
  if (smCfg) {
    try {
      const parsed = JSON.parse(await readFile(smCfg, 'utf8')) as { LibraryDir?: string };
      if (typeof parsed.LibraryDir === 'string' && parsed.LibraryDir.trim()) {
        const libReal = resolveSafeLocalRealDirSync(parsed.LibraryDir.trim(), platform);
        if (libReal) {
          addCandidateRoot(path.join(libReal, 'Packages', 'ComfyUI'));
          addCandidateRoot(path.join(libReal, 'Data', 'Packages', 'ComfyUI'));
        }
      }
    } catch {
      // ignore malformed Stability Matrix settings
    }
  }

  return roots;
}

export function assertNoPythonHijackShadowFiles(dirPath: string, labelZh: string): void {
  for (const shadow of PYTHON_HIJACK_SHADOW_FILES) {
    const p = path.join(dirPath, shadow);
    if (existsSync(p)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}中存在可劫持 Python 启动链的危险文件「${shadow}」，已拒绝执行。`,
      );
    }
  }
}
