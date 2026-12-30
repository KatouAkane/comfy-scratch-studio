import type { spawn } from 'node:child_process';

export const MAX_ENV_PATH_LENGTH = 512;
export const MAX_COMFY_BASE_URL_LENGTH = 256;
export const MAX_PE_INSPECT_BYTES = 2 * 1024 * 1024;
export const MAX_MAIN_PY_BYTES = 10 * 1024 * 1024;
export const MAX_PYVENV_CFG_BYTES = 64 * 1024;
export const SIMULATOR_COMFY_MAIN_PREFIX = '# Simulated ComfyUI entrypoint';
export const SIMULATOR_VENV_STUB_CONTENT = '#!/usr/bin/env python3\n';

export const WINDOWS_PYTHON_BASENAME_RE = /^python(?:3(?:\.\d{1,2})?)?\.exe$/i;
export const POSIX_PYTHON_BASENAME_RE = /^python(?:3(?:\.\d{1,2})?)?$/;
export const PYTHON_DLL_IMPORT_RE = /^python3(?:\d{1,2})?\.dll$/i;
export const WINDOWS_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
export const PARENT_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
export const WINDOWS_ILLEGAL_CHARS_RE = /["<>|?*]/;
export const COMFY_MAIN_MARKERS = [
  'folder_paths',
  'PromptServer',
  'comfy.options',
  'comfy.model_management',
  'import server',
  'import execution',
  'import nodes',
  'from comfy',
  'apply_custom_paths',
  'init_extra_nodes',
  'Real ComfyUI',
] as const;
export const COMFY_REQUIRED_CORE_FILES = [
  'folder_paths.py',
  'server.py',
  'execution.py',
  'nodes.py',
] as const;
export const COMFY_REQUIRED_CORE_DIRS = ['comfy'] as const;
export const PYTHON_HIJACK_SHADOW_FILES = ['sitecustomize.py', 'usercustomize.py'] as const;
export const EXECUTABLE_PYTHON_FILE_RE = /\.(?:py|pyw|pyc|pyo|pyd|so|dll|pth)$/i;
export const PYCACHE_BYTECODE_FILE_RE = /\.(?:pyc|pyo)$/i;
export const MAX_EXECUTABLE_MANIFEST_ENTRIES = 100_000;
export const EXECUTABLE_MANIFEST_VERSION = 2;
export const TRUSTED_EXECUTION_RECORDS_FILENAME = 'trusted-execution-records.json';
export const OFFICIAL_COMFY_RELEASE_VERSION = 'v0.3.27';
export const OFFICIAL_COMFY_RELEASE_SHA256 =
  'a855b6a96f00fd3a9504f886acfd29cba7d2dd46326c473c94b700d2d7e438e7';
export const MAX_TRUST_RECORDS_BYTES = 16 * 1024 * 1024;
export const AUTHENTICODE_CACHE_MAX = 256;

export const DEFAULT_TRUSTED_AUTHENTICODE_PUBLISHERS = [
  'Python Software Foundation',
  'Hangzhou DeepSeek Artificial Intelligence Co., Ltd.',
  'Astral Software Inc.',
  'Anaconda, Inc.',
  'Continuum Analytics, Inc.',
  'Comfy Org',
  'Comfy-Org',
  'Drizzle',
] as const;

export const COMFY_DESKTOP_PUBLISHERS = [
  'Comfy Org',
  'Comfy-Org',
  'Drizzle',
] as const;

export type EnvSecurityErrorCode =
  | 'E_ENV_INVALID_PATH'
  | 'E_ENV_PATH_REPARSE_REJECTED'
  | 'E_ENV_UNTRUSTED_LAYOUT'
  | 'E_ENV_UNTRUSTED_ENTRYPOINT'
  | 'E_ENV_UNTRUSTED_PYTHON'
  | 'E_ENV_UNSAFE_EXTRA_MODEL_PATHS'
  | 'E_ENV_INVALID_BASE_URL'
  | 'E_ENV_REMOTE_BASE_URL_NOT_APPROVED'
  | 'E_ENV_REDIRECT_BLOCKED'
  | 'E_ENV_UNPINNED_TRANSPORT'
  | 'E_ENV_BUSY_QUEUE'
  | 'E_ENV_PERSIST_FAILED'
  | 'E_ENV_ROLLBACK_INCOMPLETE';

export class EnvSecurityError extends Error {
  readonly code: EnvSecurityErrorCode;
  readonly httpStatus: number;

  constructor(code: EnvSecurityErrorCode, httpStatus: number, message: string) {
    super(message);
    this.name = 'EnvSecurityError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/* -------------------------------------------------------------------------- */
/* W3R-01: Independent Execution Trust Anchors & Host-Private Trust Store     */
/* -------------------------------------------------------------------------- */

export type AuthenticodeSignatureStatus =
  | 'Valid'
  | 'NotSigned'
  | 'HashMismatch'
  | 'NotTrusted'
  | 'NotSupportedFileFormat'
  | 'Incompatible'
  | 'VerifierError'
  | 'UnknownError';

export interface AuthenticodeSignatureInfo {
  readonly status: AuthenticodeSignatureStatus;
  readonly subject: string;
  readonly thumbprint?: string;
  readonly statusMessage?: string;
  readonly verifierError?: string;
}

export interface VerifyWindowsAuthenticodeOptions {
  readonly systemRoot?: string;
  readonly spawnImpl?: typeof spawn;
  readonly timeoutMs?: number;
  readonly bypassCache?: boolean;
}

export type AuthenticodeVerifier = (filePath: string) => Promise<AuthenticodeSignatureInfo>;

export type EntrypointTrustAnchorKind =
  | 'host_trust_record'
  | 'host_static_config'
  | 'os_registered_distro';

export type PythonTrustAnchorKind =
  | 'host_trust_record'
  | 'dsh_host_runtime'
  | 'dsh_host_runtime_venv'
  | 'os_authenticode'
  | 'os_authenticode_venv'
  | 'posix_system_runtime';

export type TrustRecordSourceKind =
  | 'bootstrap_managed'
  | 'host_static_config'
  | 'os_registered_distro'
  | 'operator_enrolled';

export type EntrypointReleaseVerificationKind =
  | 'pinned_official_release'
  | 'independent_release_manifest'
  | 'host_static_enrolled'
  | 'os_distro_enrolled'
  | 'operator_enrolled';

/**
 * W3R-01 Split Credential #1: Verified Python interpreter provenance only.
 * NEVER grants execution trust to `main.py` or any ComfyUI source tree.
 */
export interface VerifiedInterpreterTrustRecord {
  readonly schemaVersion: 2;
  readonly credentialKind: 'interpreter';
  readonly recordId: string;
  readonly sourceKind: TrustRecordSourceKind;
  readonly recordedAt: string;
  readonly installRootReal: string;
  readonly comfyCodeDir?: string;
  readonly pythonRealPath: string;
  readonly pythonAliasPath: string;
  readonly pythonSha256: string;
  readonly basePythonRealPath?: string;
  readonly basePythonSha256?: string;
  readonly pythonDllName?: string;
  readonly pythonDllSha256?: string;
}

/**
 * W3R-01 Split Credential #2: Verified ComfyUI entrypoint & full executable source manifest digests.
 * For `bootstrap_managed`, issued ONLY after verifying an independent release digest/signature.
 * Runnable cold-start / custom-node execution requires `installState === 'completed'` and a complete
 * `executableManifestVersion: 2` manifest covering all executable Python source in the release.
 */
export interface VerifiedEntrypointTrustRecord {
  readonly schemaVersion: 2;
  readonly credentialKind: 'entrypoint';
  readonly recordId: string;
  readonly sourceKind: TrustRecordSourceKind;
  readonly recordedAt: string;
  readonly installRootReal: string;
  readonly comfyCodeDir: string;
  readonly mainPyRealPath: string;
  readonly mainPySha256: string;
  readonly coreFileDigests: Readonly<Record<string, string>>;
  readonly singleFileAuthorizationVersion?: 1;
  readonly executableManifestVersion?: 2;
  readonly executableFileDigests?: Readonly<Record<string, string>>;
  readonly executableManifestSha256?: string;
  /** W3R5-02: Pip dependency manifest (`requirements.txt` + local `-r`/`-c` includes) derived from verified release archive. */
  readonly dependencyFileDigests?: Readonly<Record<string, string>>;
  readonly dependencyManifestSha256?: string;
  readonly releaseVersion?: string;
  readonly releaseArchiveSha256?: string;
  readonly releaseVerificationKind: EntrypointReleaseVerificationKind;
  readonly installState: 'staged_extract' | 'completed';
  readonly installCompletedAt?: string;
}

export type ExtensionTrustSourceKind =
  | 'custom_node_managed'
  | 'host_static_config'
  | 'os_registered_distro'
  | 'operator_enrolled';

/**
 * W3R-01 Split Credential #3: Independently authorized extension inside `<comfyCodeDir>/custom_nodes/<dirName>`.
 * Kept completely separate from the official ComfyUI release entrypoint manifest so authorized extensions
 * can be installed/toggled independently while unauthorized drops or tampering inside extensions are rejected.
 */
export interface VerifiedExtensionTrustRecord {
  readonly schemaVersion: 2;
  readonly credentialKind: 'extension';
  readonly recordId: string;
  readonly sourceKind: ExtensionTrustSourceKind;
  readonly recordedAt: string;
  readonly installRootReal: string;
  readonly comfyCodeDir: string;
  readonly extensionDirName: string;
  /** Whether the authorized extension under `custom_nodes/` is a directory package or a single loadable file. */
  readonly extensionEntryKind?: 'dir' | 'file';
  readonly nodeId?: string;
  readonly pinnedTag?: string;
  readonly archiveSha256?: string;
  readonly executableManifestVersion: 2;
  readonly executableFileDigests: Readonly<Record<string, string>>;
  readonly executableManifestSha256: string;
}

/**
 * Legacy v1 combined record format (from prior revisions that could prematurely issue
 * records during `.venv` creation). Never grants bootstrap entrypoint trust unless upgraded
 * after re-verifying the full release content against an independently trusted release archive/manifest.
 */
export interface LegacyManagedInstallTrustRecord {
  readonly schemaVersion: 1;
  readonly recordId: string;
  readonly sourceKind: TrustRecordSourceKind;
  readonly recordedAt: string;
  readonly installRootReal: string;
  readonly comfyCodeDir: string;
  readonly mainPyRealPath?: string;
  readonly mainPySha256?: string;
  readonly coreFileDigests?: Readonly<Record<string, string>>;
  readonly pythonRealPath?: string;
  readonly pythonAliasPath?: string;
  readonly pythonSha256?: string;
  readonly basePythonRealPath?: string;
  readonly basePythonSha256?: string;
  readonly pythonDllName?: string;
  readonly pythonDllSha256?: string;
  readonly releaseArchiveSha256?: string;
}

export type ManagedInstallTrustRecord =
  | VerifiedInterpreterTrustRecord
  | VerifiedEntrypointTrustRecord
  | VerifiedExtensionTrustRecord
  | LegacyManagedInstallTrustRecord;

export interface ApprovedExtensionAuthorization {
  readonly extensionDirName: string;
  readonly sourceKind?: Exclude<ExtensionTrustSourceKind, 'custom_node_managed'>;
  readonly nodeId?: string;
  readonly pinnedTag?: string;
  readonly archiveSha256?: string;
  /** Independently obtained expected executable source digest map (relPosix -> sha256). */
  readonly executableFileDigests?: Readonly<Record<string, string>>;
  /** Expected manifest digest corresponding to `executableFileDigests`. */
  readonly executableManifestSha256?: string;
  /** Independently verified extension archive bytes (must match `archiveSha256`). */
  readonly verifiedArchiveBytes?: Buffer;
  /** Independently verified extension archive file path (must match `archiveSha256`). */
  readonly verifiedArchivePath?: string;
}

export interface ExecutionTrustContext {
  /** Host-owned DSH home directory (never from HTTP env/apply). */
  readonly dshHome?: string;
  /** Host-private state directory holding `trusted-execution-records.json` (outside user install tree). */
  readonly hostStateDir?: string;
  /** Explicit Host-private trust records (in-memory or test fixture). */
  readonly trustRecords?: readonly ManagedInstallTrustRecord[];
  /** Independently obtained trusted ComfyUI release archive SHA-256 digests (always includes official pinned v0.3.27). */
  readonly trustedReleaseDigests?: readonly string[];
  /** Independently verified ComfyUI release ZIP buffers available for upgrading legacy v1 / manifest-less v2 credentials. */
  readonly verifiedReleaseArchives?: readonly Buffer[];
  /** Independently verified ComfyUI release ZIP file paths on disk available for upgrading legacy credentials. */
  readonly verifiedReleaseArchivePaths?: readonly string[];
  /** Independently verified expected executable file digest maps keyed by release archive SHA-256. */
  readonly verifiedReleaseManifests?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Optional Host resolver fetching an independently verified release archive buffer for a trusted SHA-256. */
  readonly resolveVerifiedReleaseArchive?: (releaseArchiveSha256: string) => Promise<Buffer | null>;
  /** Independently authorized third-party extensions allowed during first enrollment of static/OS installations. */
  readonly authorizedExtensions?: readonly ApprovedExtensionAuthorization[];
  /** Operator-configured static ComfyUI install path from Host config (`cordis.patch.yml`), never HTTP. */
  readonly hostConfiguredInstallDir?: string;
  /** Operator-configured static Python path from Host config (`cordis.patch.yml`), never HTTP. */
  readonly hostConfiguredPythonPath?: string;
  /** OS Authenticode signature verifier (defaults to real Windows Get-AuthenticodeSignature). */
  readonly verifyAuthenticode?: AuthenticodeVerifier;
  /** Explicit allowlist of trusted Authenticode publisher CN/O values. */
  readonly trustedPublishers?: readonly string[];
  /** OS-registered supported distro roots (ComfyUI Desktop / Stability Matrix) for isolated testing. */
  readonly osRegisteredDistroRoots?: readonly string[];
  /** Disable reading real OS %APPDATA%/%LOCALAPPDATA% distro registries (used in isolated unit tests). */
  readonly disableOsDistroDiscovery?: boolean;
}
