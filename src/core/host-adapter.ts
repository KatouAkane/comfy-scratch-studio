import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import path from 'node:path';
import {
  normalizeGithubMirrorPrefix,
  isPrivateOrRestrictedIp,
  writeFileAtomicallyWithinRealRoot,
} from '../host/network-security.js';
import {
  COMFY_SCRATCH_SECRET_KEYS,
  type ComfyScratchPublicSettings,
  type ComfyScratchSecretKey,
  type ExecutionGateMode,
  type HardwareProfileSetting,
  type HardwareTierId,
  type HostCapabilities,
  type SimulatorMode,
  type StagePopoutInfoPayload,
} from '../shared/index.js';

export interface ComfyScratchSettings {
  readonly comfyBaseUrl: string;
  readonly comfyInstallDir: string;
  readonly comfySharedDir: string;
  readonly simulatorMode: SimulatorMode;
  readonly hardwareProfile: HardwareProfileSetting;
  readonly pythonExecPath: string;
  readonly defaultGateMode: ExecutionGateMode;
  readonly defaultTier: HardwareTierId;
  readonly watchdogSilentMs: number;
  readonly autoPurgeIdleMs: number;
  readonly belowNormalPriority: boolean;
  readonly staticColdStartOnly?: boolean;
  readonly githubMirrorPrefix?: string;
  readonly proxyUrl: string;
  readonly civitaiApiKey: string;
  readonly hfToken: string;
  readonly cloudTrainerBaseUrl: string;
  readonly cloudTrainerApiKey: string;
}

export const DEFAULT_COMFY_SCRATCH_SETTINGS: ComfyScratchSettings = {
  comfyBaseUrl: 'http://127.0.0.1:8188',
  comfyInstallDir: 'E:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI',
  comfySharedDir: 'E:\\Comfy-Desktop\\ComfyUI-Shared',
  simulatorMode: 'rx9070xt_twin',
  hardwareProfile: 'rocm_rx9070xt',
  pythonExecPath: '',
  defaultGateMode: 'review_first',
  defaultTier: 'balanced_864p',
  watchdogSilentMs: 600_000,
  autoPurgeIdleMs: 15_000,
  belowNormalPriority: true,
  staticColdStartOnly: false,
  githubMirrorPrefix: '',
  proxyUrl: '',
  civitaiApiKey: '',
  hfToken: '',
  cloudTrainerBaseUrl: '',
  cloudTrainerApiKey: '',
};

export type ComfyAgentToolContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: string; readonly [key: string]: unknown };

export interface ComfyAgentToolRunContext {
  readonly signal: AbortSignal;
  readonly callId?: string;
}

export interface ComfyAgentToolOutputDefinition {
  readonly schema: Record<string, unknown>;
  render(args: unknown, value: unknown): ComfyAgentToolContentBlock[];
  presentationMeta?(args: unknown, value: unknown): unknown;
}

export interface ComfyAgentToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: ComfyAgentToolOutputDefinition;
  readonly timeoutMs?: number;
  readonly deferLoading?: true;
  isConcurrencySafe?(args: unknown): boolean;
  execute(args: unknown, exec: ComfyAgentToolRunContext): Promise<unknown>;
}

export interface HostStorageAdapter {
  /** Official host persistent state directory (DSH Profile / AGY ${PLUGIN_DATA} / Desktop %APPDATA%). */
  readonly stateDir: string;
  /** Zero-config fallback ComfyUI-Shared path when no real shared dir is configured. */
  readonly fallbackSharedDir: string;
  /** Whether state persistence to disk is active (can be false in isolated unit test sandboxes). */
  readonly persistState?: boolean;
  readSettings(): ComfyScratchSettings;
  writeSettingsPatch(patch: Partial<ComfyScratchSettings>): Promise<ComfyScratchSettings>;
}

export interface HostRequestAuthResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly reason?: string;
  /**
   * True when the adapter authenticated the request via a dedicated per-session non-cookie token
   * (e.g. AGY/Standalone loopback bridge `X-Comfy-Scratch-Token` / `?token=`), superseding
   * cookie-oriented `Sec-Fetch-Site` same-origin checks while preserving CORS isolation.
   */
  readonly tokenAuthenticated?: boolean;
}

export interface HostPopoutStageResolution {
  readonly url: string | null;
  readonly reason?: string;
  readonly payload?: StagePopoutInfoPayload;
}

export interface ComfyHostAdapter {
  readonly capabilities: HostCapabilities;
  readonly storage: HostStorageAdapter;
  registerHttpPrefix(
    prefix: string,
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  ): () => void;
  registerAgentTools(definitions: readonly ComfyAgentToolDefinition[]): () => void;
  authorizeRequest(req: IncomingMessage): HostRequestAuthResult;
  buildPopoutStageUrl(req: IncomingMessage): HostPopoutStageResolution;
  onExternalSettingsChange?(listener: () => void): () => void;
  onDispose(fn: () => void | Promise<void>): void;
}

export class SettingsValidationError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = 'SettingsValidationError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const MAX_SETTINGS_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
const MIN_WATCHDOG_SILENT_MS = 1_000;
const MAX_URL_LENGTH = 2_048;
const MAX_SECRET_LENGTH = 4_096;
const MAX_PERSISTED_SETTINGS_BYTES = 512 * 1024;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const SECRET_KEY_SET = new Set<string>(COMFY_SCRATCH_SECRET_KEYS);

// Live host configuration can predate or bypass the settings API.
export function redactHostUrlForPublic(value: string): string {
  if (!value || !URL.canParse(value)) return '';
  const url = new URL(value);
  return url.username || url.password ? '' : value;
}

export function redactHostSettingsForPublic(
  settings: Pick<
    ComfyScratchSettings,
    | 'comfyBaseUrl'
    | 'comfyInstallDir'
    | 'comfySharedDir'
    | 'simulatorMode'
    | 'hardwareProfile'
    | 'pythonExecPath'
    | 'defaultGateMode'
    | 'defaultTier'
    | 'watchdogSilentMs'
    | 'autoPurgeIdleMs'
    | 'belowNormalPriority'
    | 'staticColdStartOnly'
    | 'githubMirrorPrefix'
    | 'proxyUrl'
    | 'cloudTrainerBaseUrl'
    | 'civitaiApiKey'
    | 'hfToken'
    | 'cloudTrainerApiKey'
  >,
  hostCapabilities: HostCapabilities,
): ComfyScratchPublicSettings {
  return {
    comfyBaseUrl: redactHostUrlForPublic(settings.comfyBaseUrl),
    comfyInstallDir: settings.comfyInstallDir,
    comfySharedDir: settings.comfySharedDir,
    simulatorMode: settings.simulatorMode,
    hardwareProfile: settings.hardwareProfile,
    pythonExecPath: settings.pythonExecPath,
    defaultGateMode: settings.defaultGateMode,
    defaultTier: settings.defaultTier,
    watchdogSilentMs: settings.watchdogSilentMs,
    autoPurgeIdleMs: settings.autoPurgeIdleMs,
    belowNormalPriority: settings.belowNormalPriority,
    staticColdStartOnly: settings.staticColdStartOnly,
    githubMirrorPrefix: settings.githubMirrorPrefix ?? '',
    proxyUrl: redactHostUrlForPublic(settings.proxyUrl),
    cloudTrainerBaseUrl: redactHostUrlForPublic(settings.cloudTrainerBaseUrl),
    secretsConfigured: {
      civitaiApiKey: settings.civitaiApiKey.trim().length > 0,
      hfToken: settings.hfToken.trim().length > 0,
      cloudTrainerApiKey: settings.cloudTrainerApiKey.trim().length > 0,
    },
    hostCapabilities: { ...hostCapabilities },
  };
}

function validateHttpUrlSetting(raw: string, fieldLabelZh: string, code: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw new SettingsValidationError(code, `${fieldLabelZh} 包含非法控制字符或超过长度上限。`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SettingsValidationError(code, `${fieldLabelZh} 必须是合法的 http:// 或 https:// 地址。`);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new SettingsValidationError(code, `${fieldLabelZh} 仅支持 http:// 或 https:// 协议。`);
  }
  if (parsed.username || parsed.password) {
    throw new SettingsValidationError(code, `${fieldLabelZh} 不允许内嵌用户名或密码。`);
  }
  if (code === 'E_SETTINGS_INVALID_TRAINER_URL') {
    // URL canonicalizes alternate IPv4 forms. TrainerHub checks DNS again at connection time.
    const host = parsed.hostname.replace(/^\[|\]$|\.+$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') ||
        host === 'metadata.google.internal' || (isIP(host) && isPrivateOrRestrictedIp(host))) {
      throw new SettingsValidationError(code, '云端炼丹地址不允许使用回环、私网或保留地址。');
    }
  }
  return trimmed.replace(/\/+$/, '');
}

export interface NormalizedSettingsPatch {
  readonly storagePatch: Partial<ComfyScratchSettings>;
  readonly comfyBaseUrlChange?: {
    readonly comfyBaseUrl: string;
    readonly allowRemoteComfyBaseUrl: boolean;
  };
  readonly updatedSecretKeys: readonly ComfyScratchSecretKey[];
  readonly clearedSecretKeys: readonly ComfyScratchSecretKey[];
}

export function validateAndNormalizeSettingsPatch(
  rawBody: Readonly<Record<string, unknown>>,
): NormalizedSettingsPatch {
  const storagePatch: Record<string, unknown> = {};
  const updatedSecretKeys: ComfyScratchSecretKey[] = [];
  const clearedSecretKeys: ComfyScratchSecretKey[] = [];
  let comfyBaseUrlChange: NormalizedSettingsPatch['comfyBaseUrlChange'];

  if ('comfyBaseUrl' in rawBody && rawBody.comfyBaseUrl !== undefined) {
    if (typeof rawBody.comfyBaseUrl !== 'string') {
      throw new SettingsValidationError('E_SETTINGS_INVALID_COMFY_URL', 'ComfyUI 地址必须为字符串。');
    }
    const trimmed = rawBody.comfyBaseUrl.trim();
    if (!trimmed) {
      throw new SettingsValidationError(
        'E_SETTINGS_INVALID_COMFY_URL',
        'ComfyUI 地址不能为空；若无需修改请保持原值或省略该字段。',
      );
    }
    if (trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
      throw new SettingsValidationError('E_SETTINGS_INVALID_COMFY_URL', 'ComfyUI 地址包含非法字符或过长。');
    }
    comfyBaseUrlChange = {
      comfyBaseUrl: validateHttpUrlSetting(trimmed, 'ComfyUI 地址', 'E_ENV_INVALID_BASE_URL'),
      allowRemoteComfyBaseUrl: rawBody.allowRemoteComfyBaseUrl === true,
    };
  }

  if (rawBody.githubMirrorPrefix !== undefined) {
    if (typeof rawBody.githubMirrorPrefix !== 'string') {
      throw new SettingsValidationError('E_SETTINGS_INVALID_MIRROR', 'GitHub 加速前缀必须为字符串。');
    }
    try {
      storagePatch.githubMirrorPrefix = normalizeGithubMirrorPrefix(rawBody.githubMirrorPrefix);
    } catch (err) {
      throw new SettingsValidationError('E_SETTINGS_INVALID_MIRROR', (err as Error).message);
    }
  }

  if ('proxyUrl' in rawBody && rawBody.proxyUrl !== undefined) {
    if (typeof rawBody.proxyUrl !== 'string') {
      throw new SettingsValidationError('E_SETTINGS_INVALID_PROXY', '代理地址必须为字符串。');
    }
    storagePatch.proxyUrl = validateHttpUrlSetting(
      rawBody.proxyUrl,
      '代理地址',
      'E_SETTINGS_INVALID_PROXY',
    );
  }

  if ('cloudTrainerBaseUrl' in rawBody && rawBody.cloudTrainerBaseUrl !== undefined) {
    if (typeof rawBody.cloudTrainerBaseUrl !== 'string') {
      throw new SettingsValidationError(
        'E_SETTINGS_INVALID_TRAINER_URL',
        '云端炼丹地址必须为字符串。',
      );
    }
    storagePatch.cloudTrainerBaseUrl = validateHttpUrlSetting(
      rawBody.cloudTrainerBaseUrl,
      '云端炼丹 Worker 地址',
      'E_SETTINGS_INVALID_TRAINER_URL',
    );
  }

  if ('watchdogSilentMs' in rawBody && rawBody.watchdogSilentMs !== undefined) {
    if (
      typeof rawBody.watchdogSilentMs !== 'number' ||
      !Number.isFinite(rawBody.watchdogSilentMs) ||
      rawBody.watchdogSilentMs < MIN_WATCHDOG_SILENT_MS ||
      rawBody.watchdogSilentMs > MAX_SETTINGS_TIMEOUT_MS
    ) {
      throw new SettingsValidationError(
        'E_SETTINGS_INVALID_WATCHDOG',
        `死锁看门狗超时必须在 ${MIN_WATCHDOG_SILENT_MS}ms ~ ${MAX_SETTINGS_TIMEOUT_MS}ms 之间。`,
      );
    }
    storagePatch.watchdogSilentMs = Math.trunc(rawBody.watchdogSilentMs);
  }

  if ('autoPurgeIdleMs' in rawBody && rawBody.autoPurgeIdleMs !== undefined) {
    if (
      typeof rawBody.autoPurgeIdleMs !== 'number' ||
      !Number.isFinite(rawBody.autoPurgeIdleMs) ||
      rawBody.autoPurgeIdleMs < 0 ||
      rawBody.autoPurgeIdleMs > MAX_SETTINGS_TIMEOUT_MS
    ) {
      throw new SettingsValidationError(
        'E_SETTINGS_INVALID_AUTOPURGE',
        `自动释放显存延迟必须在 0ms ~ ${MAX_SETTINGS_TIMEOUT_MS}ms 之间。`,
      );
    }
    storagePatch.autoPurgeIdleMs = Math.trunc(rawBody.autoPurgeIdleMs);
  }

  if (rawBody.staticColdStartOnly !== undefined) {
    if (typeof rawBody.staticColdStartOnly !== 'boolean') {
      throw new SettingsValidationError('E_SETTINGS_INVALID_POLICY', '冷启隔离开关必须为布尔值。');
    }
    storagePatch.staticColdStartOnly = rawBody.staticColdStartOnly;
  }

  if ('belowNormalPriority' in rawBody && rawBody.belowNormalPriority !== undefined) {
    if (typeof rawBody.belowNormalPriority !== 'boolean') {
      throw new SettingsValidationError(
        'E_SETTINGS_INVALID_PRIORITY',
        '后台低优先级开关必须为布尔值。',
      );
    }
    storagePatch.belowNormalPriority = rawBody.belowNormalPriority;
  }

  if ('defaultGateMode' in rawBody && rawBody.defaultGateMode !== undefined) {
    if (rawBody.defaultGateMode !== 'review_first' && rawBody.defaultGateMode !== 'auto_run') {
      throw new SettingsValidationError(
        'E_SETTINGS_INVALID_GATE_MODE',
        '默认执行模式仅支持 review_first 或 auto_run。',
      );
    }
    storagePatch.defaultGateMode = rawBody.defaultGateMode;
  }

  if ('defaultTier' in rawBody && rawBody.defaultTier !== undefined) {
    if (
      rawBody.defaultTier !== 'safe_720p' &&
      rawBody.defaultTier !== 'balanced_864p' &&
      rawBody.defaultTier !== 'high_1080p'
    ) {
      throw new SettingsValidationError(
        'E_SETTINGS_INVALID_TIER',
        '默认画质档位仅支持 safe_720p、balanced_864p 或 high_1080p。',
      );
    }
    storagePatch.defaultTier = rawBody.defaultTier;
  }

  const clearSet = new Set<ComfyScratchSecretKey>();
  if ('clearSecrets' in rawBody && rawBody.clearSecrets !== undefined) {
    if (!Array.isArray(rawBody.clearSecrets)) {
      throw new SettingsValidationError('E_SETTINGS_INVALID_SECRET', 'clearSecrets 必须为密钥名数组。');
    }
    for (const item of rawBody.clearSecrets) {
      if (typeof item !== 'string' || !SECRET_KEY_SET.has(item)) {
        throw new SettingsValidationError(
          'E_SETTINGS_INVALID_SECRET',
          '不支持清空未知密钥字段。',
        );
      }
      clearSet.add(item as ComfyScratchSecretKey);
    }
  }

  if ('secrets' in rawBody && rawBody.secrets !== undefined) {
    if (
      rawBody.secrets === null ||
      typeof rawBody.secrets !== 'object' ||
      Array.isArray(rawBody.secrets)
    ) {
      throw new SettingsValidationError('E_SETTINGS_INVALID_SECRET', 'secrets 必须为键值对象。');
    }
    for (const [key, val] of Object.entries(rawBody.secrets as Record<string, unknown>)) {
      if (!SECRET_KEY_SET.has(key)) {
        throw new SettingsValidationError('E_SETTINGS_INVALID_SECRET', '不支持未知密钥字段。');
      }
      if (val === undefined || val === null) continue;
      if (typeof val !== 'string') {
        throw new SettingsValidationError('E_SETTINGS_INVALID_SECRET', `密钥 ${key} 必须为字符串。`);
      }
      const trimmed = val.trim();
      if (!trimmed) {
        // Write-only semantics: blank input preserves existing configured secret
        continue;
      }
      if (trimmed.length > MAX_SECRET_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
        throw new SettingsValidationError(
          'E_SETTINGS_INVALID_SECRET',
          `密钥 ${key} 包含非法换行/控制字符或超过长度限制。`,
        );
      }
      const secretKey = key as ComfyScratchSecretKey;
      if (clearSet.has(secretKey)) {
        throw new SettingsValidationError(
          'E_SETTINGS_CONFLICTING_SECRET',
          `密钥 ${key} 不能同时写入新值并清空。`,
        );
      }
      storagePatch[secretKey] = trimmed;
      updatedSecretKeys.push(secretKey);
    }
  }

  for (const key of clearSet) {
    storagePatch[key] = '';
    clearedSecretKeys.push(key);
  }

  return {
    storagePatch: storagePatch as Partial<ComfyScratchSettings>,
    ...(comfyBaseUrlChange ? { comfyBaseUrlChange } : {}),
    updatedSecretKeys,
    clearedSecretKeys,
  };
}

function sanitizePersistedSettingsObject(raw: unknown): Partial<ComfyScratchSettings> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (typeof obj.comfyBaseUrl === 'string' && redactHostUrlForPublic(obj.comfyBaseUrl)) {
    out.comfyBaseUrl = obj.comfyBaseUrl.trim();
  }
  if (typeof obj.comfyInstallDir === 'string' && obj.comfyInstallDir.trim()) {
    out.comfyInstallDir = obj.comfyInstallDir.trim();
  }
  if (typeof obj.comfySharedDir === 'string' && obj.comfySharedDir.trim()) {
    out.comfySharedDir = obj.comfySharedDir.trim();
  }
  if (obj.simulatorMode === 'disabled' || obj.simulatorMode === 'rx9070xt_twin') {
    out.simulatorMode = obj.simulatorMode;
  }
  if (
    obj.hardwareProfile === 'auto' ||
    obj.hardwareProfile === 'cuda_nvidia' ||
    obj.hardwareProfile === 'rocm_rx9070xt'
  ) {
    out.hardwareProfile = obj.hardwareProfile;
  }
  if (typeof obj.pythonExecPath === 'string') {
    out.pythonExecPath = obj.pythonExecPath.trim();
  }
  if (obj.defaultGateMode === 'review_first' || obj.defaultGateMode === 'auto_run') {
    out.defaultGateMode = obj.defaultGateMode;
  }
  if (
    obj.defaultTier === 'safe_720p' ||
    obj.defaultTier === 'balanced_864p' ||
    obj.defaultTier === 'high_1080p'
  ) {
    out.defaultTier = obj.defaultTier;
  }
  if (
    typeof obj.watchdogSilentMs === 'number' &&
    Number.isFinite(obj.watchdogSilentMs) &&
    obj.watchdogSilentMs >= MIN_WATCHDOG_SILENT_MS &&
    obj.watchdogSilentMs <= MAX_SETTINGS_TIMEOUT_MS
  ) {
    out.watchdogSilentMs = Math.trunc(obj.watchdogSilentMs);
  }
  if (
    typeof obj.autoPurgeIdleMs === 'number' &&
    Number.isFinite(obj.autoPurgeIdleMs) &&
    obj.autoPurgeIdleMs >= 0 &&
    obj.autoPurgeIdleMs <= MAX_SETTINGS_TIMEOUT_MS
  ) {
    out.autoPurgeIdleMs = Math.trunc(obj.autoPurgeIdleMs);
  }
  if (typeof obj.staticColdStartOnly === 'boolean') out.staticColdStartOnly = obj.staticColdStartOnly;
  if (typeof obj.belowNormalPriority === 'boolean') {
    out.belowNormalPriority = obj.belowNormalPriority;
  }
  if (typeof obj.githubMirrorPrefix === 'string') {
    try { out.githubMirrorPrefix = normalizeGithubMirrorPrefix(obj.githubMirrorPrefix); }
    catch { out.githubMirrorPrefix = ''; }
  }
  if (typeof obj.proxyUrl === 'string') {
    try {
      out.proxyUrl = validateHttpUrlSetting(obj.proxyUrl, '代理地址', 'E_SETTINGS_INVALID_PROXY');
    } catch {
      // ignore corrupted persisted proxy URL
    }
  }
  if (typeof obj.cloudTrainerBaseUrl === 'string') {
    try {
      out.cloudTrainerBaseUrl = validateHttpUrlSetting(
        obj.cloudTrainerBaseUrl,
        '云端炼丹地址',
        'E_SETTINGS_INVALID_TRAINER_URL',
      );
    } catch {
      // ignore corrupted persisted trainer URL
    }
  }
  for (const key of COMFY_SCRATCH_SECRET_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && !CONTROL_CHAR_RE.test(val) && val.length <= MAX_SECRET_LENGTH) {
      out[key] = val.trim();
    }
  }

  return out as Partial<ComfyScratchSettings>;
}

// The host reads settings synchronously at mount. Check the opened file identity before
// reading credentials, including on Windows where O_NOFOLLOW is unavailable.
function readInitialSettings(stateDir: string, filePath: string): Partial<ComfyScratchSettings> {
  try {
    const root = lstatSync(stateDir, { throwIfNoEntry: false });
    if (!root?.isDirectory() || root.isSymbolicLink()) return {};
    const realRoot = realpathSync(stateDir);
    const leaf = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!leaf?.isFile() || leaf.isSymbolicLink() || leaf.nlink !== 1n ||
        path.relative(realRoot, realpathSync(filePath)) !== path.basename(filePath)) return {};

    const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (opened.dev !== leaf.dev || opened.ino !== leaf.ino || opened.size > MAX_PERSISTED_SETTINGS_BYTES ||
          realpathSync(stateDir) !== realRoot || lstatSync(filePath).isSymbolicLink()) return {};
      return sanitizePersistedSettingsObject(JSON.parse(readFileSync(fd, 'utf8')));
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing, corrupt or inaccessible persisted overrides must not prevent host startup.
    return {};
  }
}

function isRetryableFsLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

export interface FileBackedHostStorageOptions {
  readonly stateDir: string;
  readonly fallbackSharedDir: string;
  readonly persistState?: boolean;
  readonly settingsFileName?: string;
  /** Optional live base-settings provider (e.g. DSH schemastery .volatile() config). */
  readonly readBaseSettings?: () => Partial<ComfyScratchSettings>;
}

/**
 * Host-agnostic atomic file-backed `HostStorageAdapter` (`host-settings.json`).
 * Stores sparse patches cleanly layered over `DEFAULT_COMFY_SCRATCH_SETTINGS` and
 * optional live host config (`readBaseSettings`), using temp-file + atomic rename
 * and restrictive `0o600` POSIX permissions for persisted credentials.
 */
export function createFileBackedHostStorageAdapter(
  options: FileBackedHostStorageOptions,
): HostStorageAdapter {
  const persistState = options.persistState !== false;
  const fileName = options.settingsFileName ?? 'host-settings.json';
  if (!fileName || fileName === '.' || fileName === '..' || /[\\/:\0]/.test(fileName)) {
    throw new SettingsValidationError('E_SETTINGS_INVALID_PATH', '设置文件名必须是宿主状态目录内的单个文件名。');
  }
  const settingsFilePath = path.join(options.stateDir, fileName);
  let persistedOverrides = persistState ? readInitialSettings(options.stateDir, settingsFilePath) : {};

  let writeChain = Promise.resolve();

  const readSettings = (): ComfyScratchSettings => {
    const base = options.readBaseSettings ? options.readBaseSettings() : {};
    const pick = <K extends keyof ComfyScratchSettings>(key: K): ComfyScratchSettings[K] => {
      if (persistedOverrides[key] !== undefined) {
        return persistedOverrides[key] as ComfyScratchSettings[K];
      }
      if (base[key] !== undefined) {
        return base[key] as ComfyScratchSettings[K];
      }
      return DEFAULT_COMFY_SCRATCH_SETTINGS[key];
    };

    return {
      comfyBaseUrl: pick('comfyBaseUrl'),
      comfyInstallDir: pick('comfyInstallDir'),
      comfySharedDir: pick('comfySharedDir'),
      simulatorMode: pick('simulatorMode'),
      hardwareProfile: pick('hardwareProfile'),
      pythonExecPath: pick('pythonExecPath'),
      defaultGateMode: pick('defaultGateMode'),
      defaultTier: pick('defaultTier'),
      watchdogSilentMs: pick('watchdogSilentMs'),
      autoPurgeIdleMs: pick('autoPurgeIdleMs'),
      belowNormalPriority: pick('belowNormalPriority'),
      staticColdStartOnly: base.staticColdStartOnly === true || pick('staticColdStartOnly') === true,
      githubMirrorPrefix: pick('githubMirrorPrefix'),
      proxyUrl: pick('proxyUrl'),
      civitaiApiKey: pick('civitaiApiKey'),
      hfToken: pick('hfToken'),
      cloudTrainerBaseUrl: pick('cloudTrainerBaseUrl'),
      cloudTrainerApiKey: pick('cloudTrainerApiKey'),
    };
  };

  const writeAtomically = async (nextOverrides: Partial<ComfyScratchSettings>): Promise<void> => {
    const payload = JSON.stringify(nextOverrides, null, 2);
    for (let attempt = 1; ; attempt += 1) {
      try {
        await writeFileAtomicallyWithinRealRoot({
          rootDir: options.stateDir,
          targetPath: settingsFilePath,
          data: payload,
        });
        return;
      } catch (err) {
        if (attempt >= 3 || !isRetryableFsLockError(err)) throw err;
        await new Promise((resolve) => setTimeout(resolve, attempt * 25));
      }
    }
  };

  return {
    stateDir: options.stateDir,
    fallbackSharedDir: options.fallbackSharedDir,
    persistState,
    readSettings,
    async writeSettingsPatch(patch: Partial<ComfyScratchSettings>): Promise<ComfyScratchSettings> {
      let releaseLock!: () => void;
      const prevLock = writeChain;
      writeChain = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      await prevLock;

      try {
        const sanitizedPatch = sanitizePersistedSettingsObject(patch);
        const nextOverrides: Partial<ComfyScratchSettings> = {
          ...persistedOverrides,
          ...sanitizedPatch,
        };
        if (persistState) {
          await writeAtomically(nextOverrides);
        }
        // R2-18: mutate in-memory cache ONLY after atomic disk commit succeeds
        persistedOverrides = nextOverrides;
        return readSettings();
      } finally {
        releaseLock();
      }
    },
  };
}
